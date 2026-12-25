// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Hyperionism (ID7 Cockpit+ Contributors)
//
// On-demand CID screen vision daemon for BMW iDrive 7.
// Captures single raw 1920x720 frames on demand via winston-grabber (-s center -n 1)
// to tmpfs, auto-detecting BGRA32 vs RGB24 by byte length, capturing stderr diagnostics,
// and sleeping with 0% CPU / 0 wakeups (Linux inotify) whenever dormant.

#include "vision_core.h"
#include "cover_decode.h"

#include <cerrno>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <fcntl.h>
#include <grp.h>
#include <poll.h>
#include <spawn.h>
#include <string>
#include <sys/inotify.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>
#include <vector>

extern char **environ;

namespace {

constexpr int64_t kDeadmanMs = 15000;
constexpr int64_t kGrabChangingMs = 350;
constexpr int64_t kGrabStaticMs = 700;
constexpr int64_t kGrabNoCardMs = 700;
constexpr int64_t kGrabGoogleMs = 3000;
constexpr int64_t kGrabTimeoutMs = 2500;

uint64_t computeRegionFingerprint(const uint8_t *frame, uint32_t fw, uint32_t fh,
                                  cockpit_vision::PixelFormat fmt) {
    if (!frame || fw < 160 || fh < 90) return 0;
    const size_t bpp = (fmt == cockpit_vision::PixelFormat::RGB24) ? 3 : 4;
    uint64_t h = 14695981039346656037ULL;
    const int y0 = (int)(fh * 0.02f);
    const int y1 = (int)(fh * 0.96f);
    const int bands[2][2] = {
        {(int)(fw * 0.06f), (int)(fw * 0.44f)},
        {(int)(fw * 0.56f), (int)(fw * 0.94f)},
    };
    for (int b = 0; b < 2; b++) {
        for (int y = y0; y < y1; y += 16) {
            for (int x = bands[b][0]; x < bands[b][1]; x += 16) {
                const size_t o = ((size_t)y * fw + (size_t)x) * bpp;
                h ^= (uint64_t)frame[o];     h *= 1099511628211ULL;
                h ^= (uint64_t)frame[o + 1]; h *= 1099511628211ULL;
                h ^= (uint64_t)frame[o + 2]; h *= 1099511628211ULL;
            }
        }
    }
    return h;
}

bool matchFrameDims(size_t fsize, uint32_t *fwOut, uint32_t *fhOut,
                    cockpit_vision::PixelFormat *fmtOut, std::string *fmtNameOut) {
    struct Mode { uint32_t w; uint32_t h; size_t bpp; cockpit_vision::PixelFormat fmt; const char *name; };
    static const Mode kModes[] = {
        {1920, 720, 4, cockpit_vision::PixelFormat::BGRA32, "bgra32"},
        {1920, 720, 3, cockpit_vision::PixelFormat::RGB24,  "rgb24"},
        {1440, 540, 4, cockpit_vision::PixelFormat::BGRA32, "bgra32"},
        {1440, 540, 3, cockpit_vision::PixelFormat::RGB24,  "rgb24"},
        {1280, 480, 4, cockpit_vision::PixelFormat::BGRA32, "bgra32"},
        {1280, 480, 3, cockpit_vision::PixelFormat::RGB24,  "rgb24"},
    };
    for (size_t i = 0; i < sizeof(kModes) / sizeof(kModes[0]); i++) {
        if (fsize == (size_t)kModes[i].w * (size_t)kModes[i].h * kModes[i].bpp) {
            if (fwOut) *fwOut = kModes[i].w;
            if (fhOut) *fhOut = kModes[i].h;
            if (fmtOut) *fmtOut = kModes[i].fmt;
            if (fmtNameOut) *fmtNameOut = kModes[i].name;
            return true;
        }
    }
    return false;
}

volatile sig_atomic_t gStop = 0;

void onSignal(int) {
    gStop = 1;
}

int64_t nowMs() {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

int64_t wallMs() {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

bool readFileStr(const std::string &path, std::string *out, time_t *mtimeOut = nullptr) {
    struct stat st;
    if (::stat(path.c_str(), &st) != 0) return false;
    if (mtimeOut) *mtimeOut = st.st_mtime;
    FILE *fp = std::fopen(path.c_str(), "rb");
    if (!fp) return false;
    out->clear();
    char buf[4096];
    size_t n;
    while ((n = std::fread(buf, 1, sizeof(buf), fp)) > 0) {
        out->append(buf, n);
        if (out->size() > 65536) break;
    }
    std::fclose(fp);
    return true;
}

bool writeAtomic(const std::string &path, const void *data, size_t len) {
    const std::string tmp = path + ".tmp";
    FILE *fp = std::fopen(tmp.c_str(), "wb");
    if (!fp) return false;
    const size_t w = len > 0 ? std::fwrite(data, 1, len, fp) : 0;
    std::fclose(fp);
    if (w != len) {
        ::unlink(tmp.c_str());
        return false;
    }
    ::chmod(tmp.c_str(), 0644);
    return ::rename(tmp.c_str(), path.c_str()) == 0;
}

bool jsonBool(const std::string &s, const char *key, bool defVal) {
    const std::string pat = std::string("\"") + key + "\"";
    size_t p = s.find(pat);
    if (p == std::string::npos) return defVal;
    p = s.find(':', p + pat.size());
    if (p == std::string::npos) return defVal;
    p++;
    while (p < s.size() && (s[p] == ' ' || s[p] == '\t' || s[p] == '\n' || s[p] == '\r')) p++;
    if (s.compare(p, 4, "true") == 0) return true;
    if (s.compare(p, 5, "false") == 0) return false;
    return defVal;
}

bool parseRoiObj(const std::string &s, const char *key, cockpit_vision::RoiPct *roi) {
    const std::string pat = std::string("\"") + key + "\"";
    size_t p = s.find(pat);
    if (p == std::string::npos) return false;
    size_t b0 = s.find('{', p + pat.size());
    size_t b1 = b0 != std::string::npos ? s.find('}', b0) : std::string::npos;
    if (b0 == std::string::npos || b1 == std::string::npos) return false;
    const std::string sub = s.substr(b0, b1 - b0 + 1);
    auto readNum = [&](const char *k, float &dst) {
        const std::string kp = std::string("\"") + k + "\"";
        size_t q = sub.find(kp);
        if (q == std::string::npos) return;
        q = sub.find(':', q + kp.size());
        if (q == std::string::npos) return;
        dst = (float)std::strtod(sub.c_str() + q + 1, nullptr);
    };
    readNum("x", roi->x);
    readNum("y", roi->y);
    readNum("w", roi->w);
    readNum("h", roi->h);
    return true;
}

struct ControlState {
    unsigned screenSeq = 0;
    bool screenProjected = false;
    unsigned laneEpoch = 0;
    bool active = false;
    bool needLane = true;
    bool needJunction = true;
    bool calibrate = false;
    bool recordFrames = false;
};

struct ControlTracker {
    time_t lastMtime = 0;
    std::string lastBody;
    int64_t lastSeenMonoMs = 0;
    bool everSeen = false;
};

ControlState readControl(const std::string &shmDir, int64_t monoNowMs, ControlTracker *tracker) {
    ControlState c;
    std::string body;
    time_t mt = 0;
    if (!readFileStr(shmDir + "/control.json", &body, &mt)) {
        if (tracker) tracker->everSeen = false;
        return c;
    }
    // Use CLOCK_MONOTONIC for dead-man's switch so GPS/NTP wall-clock jumps never kill or stick grabber!
    if (tracker) {
        if (!tracker->everSeen || mt != tracker->lastMtime || body != tracker->lastBody) {
            tracker->everSeen = true;
            tracker->lastMtime = mt;
            tracker->lastBody = body;
            tracker->lastSeenMonoMs = monoNowMs;
        } else if (monoNowMs - tracker->lastSeenMonoMs > kDeadmanMs) {
            return c;  // dead-man's switch expired (monotonic)
        }
    }
    const size_t epoch = body.find("\"laneEpoch\"");
    if (epoch != std::string::npos) {
        const size_t colon = body.find(':', epoch + 11);
        if (colon != std::string::npos)
            c.laneEpoch = (unsigned)std::strtoul(body.c_str() + colon + 1, nullptr, 10);
    }
    const size_t screen = body.find("\"screenSeq\"");
    if (screen != std::string::npos) {
        const size_t colon = body.find(':', screen + 11);
        if (colon != std::string::npos)
            c.screenSeq = (unsigned)std::strtoul(body.c_str() + colon + 1, nullptr, 10);
    }
    c.screenProjected = jsonBool(body, "screenProjected", false);
    c.active = jsonBool(body, "active", false);
    c.needLane = jsonBool(body, "needLane", true);
    c.needJunction = jsonBool(body, "needJunction", true);
    c.calibrate = jsonBool(body, "calibrate", false);
    c.recordFrames = jsonBool(body, "recordFrames", false);
    return c;
}

void reloadConfigIfChanged(cockpit_vision::VisionConfig *cfg, time_t *lastMtime) {
    static const char *const kCfgPaths[] = {
        "/var/opt/cockpit-fullview/vision_config.json",
        "/data/cockpit-vision-config.json"
    };
    for (size_t i = 0; i < 2; i++) {
        struct stat st;
        if (::stat(kCfgPaths[i], &st) != 0) continue;
        if (st.st_mtime == *lastMtime) return;
        std::string body;
        if (!readFileStr(kCfgPaths[i], &body)) continue;
        *lastMtime = st.st_mtime;
        parseRoiObj(body, "laneUpper", &cfg->laneUpper);
        parseRoiObj(body, "laneUpperShifted", &cfg->laneUpperShifted);
        parseRoiObj(body, "laneLower", &cfg->laneLower);
        parseRoiObj(body, "laneDashboard", &cfg->laneDashboard);
        parseRoiObj(body, "junction3d", &cfg->junction3d);
        parseRoiObj(body, "junction3dDashboard", &cfg->junction3dDashboard);
        cfg->laneEnabled = jsonBool(body, "laneEnabled", true);
        cfg->junctionEnabled = jsonBool(body, "junctionEnabled", true);
        return;
    }
}

std::string serializeLanesJson(const std::vector<cockpit_vision::ParsedLane> &lanes) {
    std::string out = "[";
    for (size_t i = 0; i < lanes.size(); i++) {
        if (i > 0) out += ",";
        out += "{\"hi\":";
        out += lanes[i].hi ? "true" : "false";
        if (lanes[i].glyphW > 0) {
            out += ",\"glyphX\":" + std::to_string(lanes[i].glyphX) +
                   ",\"glyphW\":" + std::to_string(lanes[i].glyphW);
        }
        out += ",\"follows\":[";
        for (size_t j = 0; j < lanes[i].follows.size(); j++) {
            if (j > 0) out += ",";
            out += "\"" + lanes[i].follows[j] + "\"";
        }
        out += "],\"others\":[";
        for (size_t j = 0; j < lanes[i].others.size(); j++) {
            if (j > 0) out += ",";
            out += "\"" + lanes[i].others[j] + "\"";
        }
        out += "]}";
    }
    out += "]";
    return out;
}

std::string jsonEscape(const std::string &s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (size_t i = 0; i < s.size() && out.size() < 240; i++) {
        const unsigned char c = (unsigned char)s[i];
        if (c == '"' || c == '\\') { out.push_back('\\'); out.push_back((char)c); }
        else if (c == '\n' || c == '\r' || c == '\t') { out.push_back(' '); }
        else if (c >= 0x20 && c < 0x7f) { out.push_back((char)c); }
    }
    return out;
}

std::string serializeBoxJson(const cockpit_vision::RoiPct &b, bool valid) {
    if (!valid || b.w <= 0.0f || b.h <= 0.0f) return "null";
    char buf[128];
    std::snprintf(buf, sizeof(buf), "{\"x\":%.1f,\"y\":%.1f,\"w\":%.1f,\"h\":%.1f}",
                  (double)b.x, (double)b.y, (double)b.w, (double)b.h);
    return std::string(buf);
}

struct GrabDiag {
    unsigned screenSeq = 0;
    int captureMs = 0, failStreak = 0, backoffMs = 0, lockedSide = 0, oppositeHits = 0, returnMs = -1;
    std::string lastError;
    std::string pixelFormat;
    int exitCode = 0;
    size_t frameBytes = 0;
};

void writeStateJson(const std::string &shmDir, uint64_t rev, bool grabberAlive,
                    const cockpit_vision::LaneResult &lane,
                    const cockpit_vision::JunctionResult &junc,
                    const cockpit_vision::CardBox &card,
                    const GrabDiag &diag,
                    int64_t previewTs, uint64_t framesRead, const char *sideName, unsigned laneEpoch = 0, bool laneHeld = false) {
    const std::string appName = lane.appName.empty() ? "unknown" : lane.appName;
    const std::string lanesJson = lane.active ? serializeLanesJson(lane.lanes) : "[]";
    const std::string escErr = jsonEscape(diag.lastError);
    const std::string escFmt = jsonEscape(diag.pixelFormat);
    const std::string detJson = std::string("{\"card\":") + serializeBoxJson(card.pct, card.valid) +
                                ",\"junction\":" + serializeBoxJson(junc.box, junc.active) +
                                ",\"lane\":" + serializeBoxJson(lane.box, lane.active) + "}";
    char head[2048];
    std::snprintf(
        head, sizeof(head),
        "{\"rev\":%llu,\"ts\":%lld,\"grabberAlive\":%s,\"frames\":%llu,\"side\":\"%s\",\"app\":\"%s\","
        "\"pixelFormat\":\"%s\",\"frameBytes\":%llu,\"exitCode\":%d,\"lastError\":\"%s\","
        "\"screenSeq\":%u,\"captureStats\":{\"captureMs\":%d,\"captureFailStreak\":%d,\"captureBackoffMs\":%d,"
        "\"laneBgPct\":%d,\"laneDy\":%d,\"laneReject\":\"%s\",\"mediaPanel\":%d,\"junctionAspect\":%.3f,"
        "\"lockedSide\":%d,\"oppSideStreak\":%d,\"screenReturnMs\":%d},"
        "\"laneEpoch\":%u,\"laneHeld\":%s,\"detected\":%s,"
        "\"lane\":{\"active\":%s,\"w\":%u,\"h\":%u,\"hash\":\"%016llx\",\"roi\":\"%s\",\"lanes\":",
        (unsigned long long)rev,
        (long long)wallMs(),
        grabberAlive ? "true" : "false",
        (unsigned long long)framesRead,
        sideName ? sideName : "unknown",
        appName.c_str(),
        escFmt.c_str(),
        (unsigned long long)diag.frameBytes,
        diag.exitCode,
        escErr.c_str(),
        diag.screenSeq, diag.captureMs, diag.failStreak, diag.backoffMs, lane.backgroundPct, lane.searchOffset, lane.detail, int(junc.media), junc.aspect, diag.lockedSide, diag.oppositeHits, diag.returnMs,
        laneEpoch, laneHeld ? "true" : "false", detJson.c_str(),
        lane.active ? "true" : "false",
        lane.img.w, lane.img.h,
        (unsigned long long)lane.img.hash,
        lane.roiName.c_str()
    );
    char tail[512];
    std::snprintf(
        tail, sizeof(tail),
        "},\"junction\":{\"active\":%s,\"w\":%u,\"h\":%u,\"hash\":\"%016llx\",\"roi\":\"%s\"},"
        "\"previewTs\":%lld}\n",
        junc.active ? "true" : "false",
        junc.img.w, junc.img.h,
        (unsigned long long)junc.img.hash,
        junc.roiName.c_str(),
        (long long)previewTs
    );
    const std::string payload = std::string(head) + lanesJson + std::string(tail);
    writeAtomic(shmDir + "/state.json", payload.data(), payload.size());
}

bool runGrabberOnce(char *const argv[], int *exitCodeOut, std::string *stderrOut) {
    int errPipe[2] = {-1, -1};
    const bool hasPipe = (::pipe(errPipe) == 0);
    if (hasPipe) {
        ::fcntl(errPipe[0], F_SETFL, O_NONBLOCK);
        ::fcntl(errPipe[0], F_SETFD, FD_CLOEXEC);
        ::fcntl(errPipe[1], F_SETFD, FD_CLOEXEC);
    }

    std::string xdg = "XDG_RUNTIME_DIR=/run/wayland";
    std::string wdisp = "WAYLAND_DISPLAY=wayland-0";
    std::vector<char *> envp;
    for (char **e = environ; e && *e; e++) {
        if (std::strncmp(*e, "XDG_RUNTIME_DIR=", 16) != 0 &&
            std::strncmp(*e, "WAYLAND_DISPLAY=", 16) != 0) {
            envp.push_back(*e);
        }
    }
    envp.push_back(const_cast<char *>(xdg.c_str()));
    envp.push_back(const_cast<char *>(wdisp.c_str()));
    envp.push_back(nullptr);

    posix_spawn_file_actions_t fa;
    posix_spawnattr_t at;
    posix_spawn_file_actions_init(&fa);
    posix_spawnattr_init(&at);
    posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0);
    posix_spawn_file_actions_addopen(&fa, 1, "/dev/null", O_WRONLY, 0);
    if (hasPipe) {
        posix_spawn_file_actions_adddup2(&fa, errPipe[1], 2);
        posix_spawn_file_actions_addclose(&fa, errPipe[0]);
        posix_spawn_file_actions_addclose(&fa, errPipe[1]);
    } else {
        posix_spawn_file_actions_addopen(&fa, 2, "/dev/null", O_WRONLY, 0);
    }
    sigset_t emptyMask;
    sigemptyset(&emptyMask);
    posix_spawnattr_setsigmask(&at, &emptyMask);
    posix_spawnattr_setflags(&at, POSIX_SPAWN_SETSIGMASK);

    pid_t pid = -1;
    const int spErr = ::posix_spawn(&pid, argv[0], &fa, &at, argv, envp.data());
    posix_spawn_file_actions_destroy(&fa);
    posix_spawnattr_destroy(&at);
    if (hasPipe) ::close(errPipe[1]);

    if (spErr != 0 || pid <= 0) {
        if (hasPipe) ::close(errPipe[0]);
        if (exitCodeOut) *exitCodeOut = -1;
        if (stderrOut) *stderrOut = std::string("posix_spawn failed: ") + std::strerror(spErr);
        return false;
    }

    std::string stderrText;
    auto drainErr = [&]() {
        if (!hasPipe) return;
        char buf[256];
        for (;;) {
            const ssize_t n = ::read(errPipe[0], buf, sizeof(buf));
            if (n > 0) {
                if (stderrText.size() < 240) stderrText.append(buf, (size_t)n);
            } else {
                break;
            }
        }
    };

    const int64_t t0 = nowMs();
    int st = 0;
    bool exited = false;
    while (!gStop) {
        drainErr();
        const pid_t r = ::waitpid(pid, &st, WNOHANG);
        if (r == pid) {
            exited = true;
            break;
        }
        if (nowMs() - t0 >= kGrabTimeoutMs) {
            ::kill(pid, SIGKILL);
            ::waitpid(pid, &st, 0);
            break;
        }
        if (hasPipe) {
            struct pollfd pfd{errPipe[0], POLLIN, 0};
            ::poll(&pfd, 1, 25);
        } else {
            ::usleep(25000);
        }
    }
    drainErr();
    if (hasPipe) ::close(errPipe[0]);

    if (!exited) {
        if (exitCodeOut) *exitCodeOut = -2;
        if (stderrOut) *stderrOut = stderrText.empty() ? "winston-grabber timeout" : ("timeout: " + stderrText);
        return false;
    }

    const int code = WIFEXITED(st) ? WEXITSTATUS(st) : (WIFSIGNALED(st) ? (128 + WTERMSIG(st)) : -1);
    if (exitCodeOut) *exitCodeOut = code;
    if (stderrOut) *stderrOut = stderrText;
    return true;
}

bool captureSingleFrame(const std::string &shmDir, std::vector<uint8_t> *frameBuf,
                        uint32_t *fwOut, uint32_t *fhOut,
                        cockpit_vision::PixelFormat *fmtOut, GrabDiag *diagOut) {
    const std::string rawPath = shmDir + "/center.rgb";
    const char *bin = "/usr/bin/winston-grabber";

    char *primaryArgv[] = {
        const_cast<char *>(bin),
        const_cast<char *>("-s"),
        const_cast<char *>("center"),
        const_cast<char *>("-n"),
        const_cast<char *>("1"),
        const_cast<char *>(rawPath.c_str()),
        nullptr
    };
    char *fallbackArgv[] = {
        const_cast<char *>(bin),
        const_cast<char *>("--screen=center"),
        const_cast<char *>("--geometry=1920x720"),
        const_cast<char *>("--num-frames=1"),
        const_cast<char *>("--pipeline=rgb,file"),
        const_cast<char *>(rawPath.c_str()),
        nullptr
    };
    char *const *attempts[2] = {primaryArgv, fallbackArgv};

    std::string combinedErr;
    size_t matchedSize = 0;
    for (int a = 0; a < 2; a++) {
        ::unlink(rawPath.c_str());
        int code = 0;
        std::string stderrText;
        const bool okRun = runGrabberOnce(attempts[a], &code, &stderrText);
        diagOut->exitCode = code;
        if (!okRun) {
            if (!combinedErr.empty()) combinedErr += " | ";
            combinedErr += stderrText;
            continue;
        }
        struct stat fst;
        if (::stat(rawPath.c_str(), &fst) != 0 || fst.st_size <= 0) {
            ::unlink(rawPath.c_str());
            diagOut->frameBytes = 0;
            char msg[64];
            std::snprintf(msg, sizeof(msg), "exit=%d no center.rgb", code);
            if (!combinedErr.empty()) combinedErr += " | ";
            combinedErr += stderrText.empty() ? std::string(msg) : (std::string(msg) + ": " + stderrText);
            continue;
        }
        const size_t fsize = (size_t)fst.st_size;
        diagOut->frameBytes = fsize;
        if (matchFrameDims(fsize, fwOut, fhOut, fmtOut, &diagOut->pixelFormat)) {
            matchedSize = fsize;
            break;
        }
        ::unlink(rawPath.c_str());
        char msg[96];
        std::snprintf(msg, sizeof(msg), "exit=%d unexpected size=%llu", code, (unsigned long long)fsize);
        if (!combinedErr.empty()) combinedErr += " | ";
        combinedErr += stderrText.empty() ? std::string(msg) : (std::string(msg) + ": " + stderrText);
    }

    if (matchedSize == 0) {
        diagOut->lastError = combinedErr.empty() ? "capture failed" : combinedErr;
        return false;
    }

    FILE *fp = std::fopen(rawPath.c_str(), "rb");
    if (!fp) {
        ::unlink(rawPath.c_str());
        diagOut->lastError = "open center.rgb failed";
        return false;
    }
    if (frameBuf->size() != matchedSize) frameBuf->resize(matchedSize);
    const size_t nread = std::fread(frameBuf->data(), 1, matchedSize, fp);
    std::fclose(fp);
    ::unlink(rawPath.c_str());
    if (nread != matchedSize) {
        diagOut->lastError = "short read on center.rgb";
        return false;
    }

    diagOut->lastError.clear();
    return true;
}

class CoverSocketServer {
public:
    explicit CoverSocketServer(const std::string &sockPath) : path_(sockPath) {
        listenFd_ = ::socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
        if (listenFd_ < 0) return;
        struct sockaddr_un addr;
        std::memset(&addr, 0, sizeof(addr));
        if (path_.size() >= sizeof(addr.sun_path)) {
            ::close(listenFd_);
            listenFd_ = -1;
            return;
        }
        addr.sun_family = AF_UNIX;
        std::strncpy(addr.sun_path, path_.c_str(), sizeof(addr.sun_path) - 1);
        ::unlink(path_.c_str());
        if (::bind(listenFd_, reinterpret_cast<struct sockaddr *>(&addr), sizeof(addr)) != 0 ||
            ::listen(listenFd_, 8) != 0) {
            ::close(listenFd_);
            listenFd_ = -1;
            return;
        }
        // Scope cover.sock to tm_oap_app (0660) when the group exists on MGU; keep 0666 fallback for dev hosts.
        struct group *oapGrp = ::getgrnam("tm_oap_app");
        if (oapGrp && ::chown(path_.c_str(), (uid_t)-1, oapGrp->gr_gid) == 0) {
            ::chmod(path_.c_str(), 0660);
        } else {
            ::chmod(path_.c_str(), 0666);
        }
    }

    ~CoverSocketServer() {
        if (listenFd_ >= 0) {
            ::close(listenFd_);
            ::unlink(path_.c_str());
        }
    }

    int fd() const { return listenFd_; }

    // Accepts and services all queued cover decode requests (bounded per-connection timeout).
    void servicePending() {
        if (listenFd_ < 0) return;
        for (int served = 0; served < 4 && !gStop; ++served) {
            const int cfd = ::accept4(listenFd_, nullptr, nullptr, SOCK_NONBLOCK | SOCK_CLOEXEC);
            if (cfd < 0) break;
            handleClient(cfd);
            ::close(cfd);
        }
    }

    // Waits up to timeoutMs while immediately servicing any incoming cover decode request.
    void waitOrService(int64_t timeoutMs) {
        if (listenFd_ < 0) {
            if (timeoutMs > 0) ::usleep((useconds_t)(timeoutMs * 1000));
            return;
        }
        const int64_t deadline = nowMs() + std::max<int64_t>(0, timeoutMs);
        while (!gStop) {
            const int64_t rem = deadline - nowMs();
            if (rem <= 0) break;
            struct pollfd pfd{listenFd_, POLLIN, 0};
            const int pr = ::poll(&pfd, 1, (int)std::min<int64_t>(rem, 1000));
            if (pr > 0 && (pfd.revents & POLLIN)) {
                servicePending();
            } else if (pr <= 0) {
                break;
            }
        }
    }

private:
    static bool readExact(int fd, uint8_t *dst, size_t len, int64_t deadlineMs) {
        size_t got = 0;
        while (got < len && !gStop) {
            const int64_t rem = deadlineMs - nowMs();
            if (rem <= 0) return false;
            struct pollfd pfd{fd, POLLIN, 0};
            const int pr = ::poll(&pfd, 1, (int)std::min<int64_t>(rem, 1000));
            if (pr <= 0) {
                if (pr < 0 && errno == EINTR) continue;
                return false;
            }
            const ssize_t n = ::read(fd, dst + got, len - got);
            if (n > 0) {
                got += (size_t)n;
            } else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) {
                continue;
            } else {
                return false;
            }
        }
        return got == len;
    }

    static bool writeAll(int fd, const uint8_t *src, size_t len, int64_t deadlineMs) {
        size_t sent = 0;
        while (sent < len && !gStop) {
            const int64_t rem = deadlineMs - nowMs();
            if (rem <= 0) return false;
            struct pollfd pfd{fd, POLLOUT, 0};
            const int pr = ::poll(&pfd, 1, (int)std::min<int64_t>(rem, 1000));
            if (pr <= 0) {
                if (pr < 0 && errno == EINTR) continue;
                return false;
            }
            const ssize_t n = ::write(fd, src + sent, len - sent);
            if (n > 0) {
                sent += (size_t)n;
            } else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) {
                continue;
            } else {
                return false;
            }
        }
        return sent == len;
    }

    static void handleClient(int cfd) {
        const int64_t deadline = nowMs() + 1500;
        uint8_t hdr[cockpit_cover::kCoverReqHeaderSize];
        cockpit_cover::CoverResult res;
        std::vector<uint8_t> resp;
        if (!readExact(cfd, hdr, sizeof(hdr), deadline)) return;

        uint16_t side = 0;
        uint32_t dataLen = 0;
        if (!cockpit_cover::parseCoverRequestHeader(hdr, sizeof(hdr), &side, &dataLen)) {
            res.status = cockpit_cover::kCoverBadRequest;
            cockpit_cover::encodeCoverResponse(res, &resp);
            writeAll(cfd, resp.data(), resp.size(), deadline);
            return;
        }

        std::vector<uint8_t> payload(dataLen);
        if (!readExact(cfd, payload.data(), payload.size(), deadline)) return;
        cockpit_cover::decodeCoverThumb(payload.data(), payload.size(), side, &res);
        std::vector<uint8_t>().swap(payload);
        cockpit_cover::encodeCoverResponse(res, &resp);
        writeAll(cfd, resp.data(), resp.size(), deadline);
    }

    std::string path_;
    int listenFd_ = -1;
};

class DormantWatcher {
public:
    explicit DormantWatcher(const std::string &dir) {
        inFd_ = ::inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
        if (inFd_ >= 0) {
            wd_ = ::inotify_add_watch(inFd_, dir.c_str(), IN_MOVED_TO | IN_CLOSE_WRITE | IN_CREATE);
        }
    }
    ~DormantWatcher() {
        if (inFd_ >= 0) ::close(inFd_);
    }

    // Blocks with 0% CPU / 0 wakeups until control.json changes, a cover request arrives, or SIGTERM fires.
    // Returns true if inotify fired (control state may have changed), false if only cover socket was serviced.
    bool waitForChange(CoverSocketServer *coverServer) {
        const int coverFd = coverServer ? coverServer->fd() : -1;
        if (inFd_ < 0 || wd_ < 0) {
            if (coverServer) coverServer->waitOrService(2000);
            else ::usleep(2000000);
            return true;
        }
        struct pollfd pfds[2];
        int nfds = 0;
        pfds[nfds++] = {inFd_, POLLIN, 0};
        if (coverFd >= 0) pfds[nfds++] = {coverFd, POLLIN, 0};
        const int pr = ::poll(pfds, nfds, -1);
        if (pr <= 0) return false;
        bool fsChanged = false;
        if (pfds[0].revents & POLLIN) {
            char buf[512];
            while (::read(inFd_, buf, sizeof(buf)) > 0) { /* drain events */ }
            fsChanged = true;
        }
        if (coverServer && nfds > 1 && (pfds[1].revents & POLLIN)) {
            coverServer->servicePending();
        }
        return fsChanged;
    }

private:
    int inFd_ = -1;
    int wd_ = -1;
};

}  // namespace

int main(int argc, char **argv) {
    std::signal(SIGINT, onSignal);
    std::signal(SIGTERM, onSignal);
    std::signal(SIGPIPE, SIG_IGN);
    ::umask(0);

    std::string shmDir = "/dev/shm/cockpit-vision";
    for (int i = 1; i + 1 < argc; i++) {
        if (std::strcmp(argv[i], "--shm") == 0) shmDir = argv[++i];
    }
    ::mkdir(shmDir.c_str(), 0777);

    cockpit_vision::VisionConfig cfg;
    time_t cfgMtime = 0;
    reloadConfigIfChanged(&cfg, &cfgMtime);

    cockpit_vision::VisionPipeline pipeline;
    ControlTracker ctrlTracker;
    DormantWatcher dormantWatcher(shmDir);
    CoverSocketServer coverServer(shmDir + "/cover.sock");

    // On-demand frame buffer: allocated only while actively grabbing, freed (0 B) when dormant
    std::vector<uint8_t> frameBuf;
    std::vector<uint8_t> previewBuf;
    GrabDiag diag;

    uint64_t rev = 0;
    uint64_t framesRead = 0;
    uint64_t lastLaneHash = 0;
    uint64_t lastJuncHash = 0;
    uint64_t lastFrameFp = 0;
    int lastRequest = -1;
    unsigned lastLaneEpoch = 0;
    int staticStreak = 0;
    bool lastCardValid = false;
    bool bridging = false;
    int64_t laneDeadline = 0;
    bool lastLaneActive = false;
    bool lastJuncActive = false;
    bool wasActive = false;
    int64_t lastStateWriteMs = 0;
    int64_t returnStart = 0, burstUntil = 0, slowUntil = 0;
    int missingCards = 0;
    int64_t lastPreviewMs = 0;
    int64_t lastPreviewTs = 0;
    int64_t nextGrabAtMs = 0;
    int failStreak = 0;
    cockpit_vision::LaneResult cachedLane;
    cockpit_vision::JunctionResult cachedJunc;
    cockpit_vision::CardBox cachedCard;
    int cachedSide = 0;

    writeStateJson(shmDir, ++rev, false, cockpit_vision::LaneResult(), cockpit_vision::JunctionResult(),
                   cockpit_vision::CardBox(), diag, 0, framesRead, "unknown");

    while (!gStop) {
        const int64_t now = nowMs();
        const ControlState ctrl = readControl(shmDir, now, &ctrlTracker);
        const time_t prevConfig = cfgMtime;
        reloadConfigIfChanged(&cfg, &cfgMtime);
        const int request = ctrl.active ? (ctrl.needLane ? 1 : 0) | (ctrl.needJunction ? 2 : 0) : 0;
        if (ctrl.screenSeq != diag.screenSeq) {
            // Screen handoff invalidates geometry, not the navigation maneuver.
            diag.screenSeq = ctrl.screenSeq;
            pipeline.reset();
            cachedLane = cockpit_vision::LaneResult();
            cachedJunc = cockpit_vision::JunctionResult();
            lastFrameFp = lastLaneHash = lastJuncHash = 0;
            lastCardValid = bridging = false;
            nextGrabAtMs = lastStateWriteMs = laneDeadline = 0;
            failStreak = missingCards = staticStreak = 0;
            diag.returnMs = -1;
            returnStart = ctrl.screenProjected ? now : 0;
            burstUntil = returnStart ? now + 2000 : 0;
            // Never depend on the next notification to resume capture.
            slowUntil = ctrl.active && ctrl.screenSeq && !ctrl.screenProjected ? now + 2000 : 0;
        }
        if (ctrl.laneEpoch != lastLaneEpoch) {
            pipeline.advanceTurn();
            lastStateWriteMs = 0;
            bridging = false;
            laneDeadline = 0;
            lastLaneEpoch = ctrl.laneEpoch;
            lastFrameFp = 0;
            nextGrabAtMs = 0;
        }
        if (prevConfig != cfgMtime || lastRequest != request) {
            lastFrameFp = 0;
            laneDeadline = 0;
            bridging = false;
            lastRequest = request;
            nextGrabAtMs = 0;
            staticStreak = 0;
        }

        const bool wantGrab = ctrl.active || ctrl.calibrate;
        if (!wantGrab) {
            if (wasActive || !frameBuf.empty()) {
                wasActive = false;
                failStreak = 0;
                nextGrabAtMs = 0;
                pipeline.reset();
                std::vector<uint8_t>().swap(frameBuf);
                std::vector<uint8_t>().swap(previewBuf);
                lastLaneActive = false;
                lastJuncActive = false;
                lastLaneHash = 0;
                lastJuncHash = 0;
                lastFrameFp = 0;
                staticStreak = 0;
                lastCardValid = false;
                cachedLane = cockpit_vision::LaneResult();
                cachedJunc = cockpit_vision::JunctionResult();
                cachedCard = cockpit_vision::CardBox();
                cachedSide = 0;
                writeStateJson(shmDir, ++rev, false, cockpit_vision::LaneResult(), cockpit_vision::JunctionResult(),
                               cockpit_vision::CardBox(), diag, lastPreviewTs, framesRead, "unknown");
                lastStateWriteMs = now;
            }
            // Zero-polling kernel inotify + cover.sock sleep: 0 wakeups/hour, 0% CPU, never blocks MGU deep sleep!
            dormantWatcher.waitForChange(&coverServer);
            continue;
        }

        coverServer.servicePending();
        wasActive = true;
        if (now < nextGrabAtMs) {
            const int64_t waitMs = std::min<int64_t>(200, nextGrabAtMs - now);
            coverServer.waitOrService(waitMs);
            continue;
        }

        cockpit_vision::PixelFormat pixFmt = cockpit_vision::PixelFormat::BGRA32;
        uint32_t frameW = 1920;
        uint32_t frameH = 720;
        if (!captureSingleFrame(shmDir, &frameBuf, &frameW, &frameH, &pixFmt, &diag)) {
            lastFrameFp = 0;
            pipeline.reset();
            laneDeadline = 0;
            diag.captureMs = int(nowMs() - now);
            diag.failStreak = ++failStreak;
            diag.lockedSide = diag.oppositeHits = 0;
            static const int64_t kBackoffsMs[4] = {3000, 10000, 30000, 60000};
            const int64_t delay = kBackoffsMs[std::min(3, failStreak - 1)];
            diag.backoffMs = ctrl.active && ctrl.needLane && nowMs() < burstUntil && failStreak == 1 ? 200 : int(delay);
            nextGrabAtMs = nowMs() + diag.backoffMs;
            writeStateJson(shmDir, ++rev, false, cockpit_vision::LaneResult(), cockpit_vision::JunctionResult(),
                           cockpit_vision::CardBox(), diag, lastPreviewTs, framesRead, "unknown", ctrl.laneEpoch);
            lastStateWriteMs = nowMs();
            continue;
        }

        failStreak = 0;
        framesRead++;
        const int64_t afterGrab = nowMs();

        diag.captureMs = int(afterGrab - now);
        diag.failStreak = diag.backoffMs = 0;
        const uint64_t frameFp = computeRegionFingerprint(frameBuf.data(), frameW, frameH, pixFmt);
        const bool fpUnchanged = (framesRead > 1 && frameFp != 0 && frameFp == lastFrameFp);
        lastFrameFp = frameFp;

        bool stateDirty = false;
        // Static images still need a second sample to confirm a transition.
        if (fpUnchanged && lastCardValid && !pipeline.needsConfirmation() && !bridging &&
            (cachedLane.active || !ctrl.needLane || staticStreak < 1)) {
            if (cachedLane.active) laneDeadline = afterGrab + 1500;
            staticStreak++;
        } else {
            staticStreak = 0;
            cockpit_vision::LaneResult lane;
            cockpit_vision::JunctionResult junc;
            cockpit_vision::CardBox card;
            int detectedSide = 0;
            pipeline.processFrame(frameBuf.data(), frameW, frameH, pixFmt,
                                  cfg, ctrl.active && ctrl.needLane, ctrl.active && ctrl.needJunction,
                                  &lane, &junc, &detectedSide, &card);
            // During a layout transition the intermediate animation can be
            // classified as unknown or Baidu. Never refresh a held row's TTL.
            const bool wasBridging = bridging;
            bridging = false;
            if (lane.active && !pipeline.needsConfirmation()) {
                laneDeadline = afterGrab + 1500;
            } else if (!lane.active && !junc.media && cachedLane.active && ctrl.needLane &&
                       afterGrab < laneDeadline && lane.appName != "google" &&
                       (wasBridging || !card.valid || card.dashboard != cachedCard.dashboard ||
                        pipeline.needsConfirmation() || lane.appName == "unknown")) {
                bridging = true;
                lane = cachedLane;
            } else if (!lane.active) {
                laneDeadline = 0;
            }
            cachedLane = lane;
            cachedJunc = junc;
            cachedCard = card;
            cachedSide = detectedSide;
            lastCardValid = card.valid || lane.active || junc.active;
            // On firmware without screen events, forget a stale side after
            // sustained non-navigation frames. Keep opposite-side filtering in navigation.
            if (lastCardValid || lane.appName != "unknown" || pipeline.needsConfirmation()) missingCards = 0;
            else if (++missingCards == 3) pipeline.reset();

            if (lane.active != lastLaneActive || (lane.active && lane.img.hash != lastLaneHash)) {
                if (lane.active) {
                    writeAtomic(shmDir + "/lane.rgba", lane.img.rgba.data(), lane.img.rgba.size());
                    lastLaneHash = lane.img.hash;
                } else {
                    lastLaneHash = 0;
                }
                lastLaneActive = lane.active;
                stateDirty = true;
            }
            if (junc.active != lastJuncActive || (junc.active && junc.img.hash != lastJuncHash)) {
                if (junc.active) {
                    writeAtomic(shmDir + "/junction.rgba", junc.img.rgba.data(), junc.img.rgba.size());
                    lastJuncHash = junc.img.hash;
                } else {
                    lastJuncHash = 0;
                }
                lastJuncActive = junc.active;
                stateDirty = true;
            }
        }

        const int64_t grabIntervalMs = (bridging || pipeline.needsConfirmation()) ? 150 : (cachedLane.appName == "google")
            ? kGrabGoogleMs
            : (!lastCardValid
                ? kGrabNoCardMs
                : (staticStreak >= 1 ? kGrabStaticMs : kGrabChangingMs));
        diag.lockedSide = pipeline.lockedSide();
        diag.oppositeHits = pipeline.oppositeHits();
        if (returnStart && (cachedLane.active || afterGrab - returnStart > 15000)) {
            if (cachedLane.active && afterGrab - returnStart <= 15000) diag.returnMs = int(afterGrab - returnStart);
            returnStart = burstUntil = 0;
        }
        nextGrabAtMs = afterGrab + (ctrl.active && ctrl.needLane && afterGrab < burstUntil ? 150 :
            (afterGrab < slowUntil && !lastCardValid ? 1000 : grabIntervalMs));
        const char *sideName = cachedSide == 2 ? "right" : (cachedSide == 1 ? "left" : "unknown");

        const int64_t previewIntervalMs = ctrl.calibrate ? 1000 : 4000;
        if ((ctrl.calibrate || ctrl.recordFrames) && afterGrab - lastPreviewMs >= previewIntervalMs) {
            lastPreviewMs = afterGrab;
            cockpit_vision::makePreviewRgb24(frameBuf.data(), frameW, frameH, pixFmt,
                                             640, 240, &previewBuf);
            if (writeAtomic(shmDir + "/cid_preview.rgb", previewBuf.data(), previewBuf.size())) {
                lastPreviewTs = wallMs();
                stateDirty = true;
            }
        }

        // Write immediately on change, or heartbeat every 3s while active
        if (stateDirty || cachedLane.active || (afterGrab - lastStateWriteMs >= 3000)) {
            writeStateJson(shmDir, ++rev, true, cachedLane, cachedJunc, cachedCard, diag, lastPreviewTs, framesRead, sideName, ctrl.laneEpoch, bridging);
            lastStateWriteMs = afterGrab;
        }
    }

    ::unlink((shmDir + "/center.rgb").c_str());
    return 0;
}
