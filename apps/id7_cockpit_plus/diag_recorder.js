'use strict';
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Hyperionism (ID7 Cockpit+ Contributors)
//
// On-demand ring trace recorder (with periodic visual thumbnail PNG captures)
// + Unix socket client for cockpit-logs.socket (phone QR log download).
// Strict Node 8.16.2 / ES2017, zero external dependencies.

const fs = require('fs');
const net = require('net');
const path = require('path');
const v8 = require('v8');
const zlib = require('zlib');
const perfSampler = require('./perf_sampler');
const { setCoverProbe } = require('./image_decode');
const { setCoverDiagProbe } = require('./media_tracker');
const { renderQrPng } = require('./qr_gen');

const DEFAULT_TRACE_PATH = '/tmp/cockpit-plus-trace.jsonl';
const DEFAULT_FRAMES_DIR = '/tmp/cockpit-plus-frames';
const DEFAULT_DIAG_DIR = '/tmp/cockpit-plus-diag';
const DEFAULT_SHM_DIR = '/dev/shm/cockpit-vision';
const DEFAULT_LOGS_SOCK = '/run/cockpit-logs.sock';

const MAX_TRACE_BYTES = 1024 * 1024; // 1 MiB (+ 1 MiB rotated .1 = 2 MiB max on /tmp)
const MAX_RECORD_MS = 30 * 60 * 1000; // Auto-stop after 30 minutes
const MAX_FRAME_SETS = 4;

// C047 low-overhead recording-only forensics constants (strictly inactive when recording is off)
const BREADCRUMB_NAME = 'crash_breadcrumb.json';
const BREADCRUMB_MAX_BYTES = 32 * 1024;
const BREADCRUMB_MAX_EVENTS = 12;
const BREADCRUMB_HB_MS = 15000;
const LAG_INTERVAL_MS = 250;
const MEM_RING_INTERVAL_MS = 1000;
const MEM_RING_MAX = 15;
const SPIKE_RSS_DELTA_MB = 20;
const SPIKE_HWM_DELTA_MB = 20;
const SPIKE_RSS_ABS_MB = 190;
const SPIKE_COOLDOWN_MS = 60000;
const SPIKE_SEVERE_DELTA_MB = 25;
const SPIKE_SEVERE_BYPASS_MIN_GAP_MS = 10000;
const SPIKE_MAX_DEEP = 6;
const O_NOFOLLOW_FLAG = (fs.constants && typeof fs.constants.O_NOFOLLOW === 'number') ? fs.constants.O_NOFOLLOW : 0;
const O_NONBLOCK_FLAG = (fs.constants && typeof fs.constants.O_NONBLOCK === 'number') ? fs.constants.O_NONBLOCK : 0;

function isSafeNonSymlinkDir(dirPath) {
    try {
        if (!dirPath) return false;
        const st = fs.lstatSync(dirPath);
        return Boolean(st.isDirectory() && !st.isSymbolicLink());
    } catch (e) {
        return false;
    }
}

function writeFileExclusiveAtomic(dstPath, content) {
    const tmpPath = dstPath + '.tmp.' + process.pid + '.' + Date.now();
    let fd = -1;
    try {
        const flags = ((fs.constants && fs.constants.O_WRONLY) || 1) |
            ((fs.constants && fs.constants.O_CREAT) || 64) |
            ((fs.constants && fs.constants.O_EXCL) || 128) |
            O_NOFOLLOW_FLAG;
        fd = fs.openSync(tmpPath, flags, 0o600);
        const buf = Buffer.from(content, 'utf8');
        let off = 0;
        while (off < buf.length) {
            const n = fs.writeSync(fd, buf, off, buf.length - off);
            if (n <= 0) break;
            off += n;
        }
        fs.closeSync(fd);
        fd = -1;
        fs.renameSync(tmpPath, dstPath);
        return true;
    } catch (e) {
        if (fd >= 0) { try { fs.closeSync(fd); } catch (e2) { /* ignore */ } }
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (e3) { /* ignore */ }
        return false;
    }
}

function readBoundedRegularJson(filePath, maxBytes) {
    let fd = -1;
    try {
        if (!isSafeNonSymlinkDir(path.dirname(filePath))) return null;
        const flags = ((fs.constants && fs.constants.O_RDONLY) || 0) | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG;
        fd = fs.openSync(filePath, flags);
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
        const buf = Buffer.allocUnsafe(st.size);
        let pos = 0;
        while (pos < st.size) {
            const n = fs.readSync(fd, buf, pos, st.size - pos, pos);
            if (n <= 0) break;
            pos += n;
        }
        return JSON.parse(buf.slice(0, pos).toString('utf8'));
    } catch (e) {
        return null;
    } finally {
        if (fd >= 0) {
            try { fs.closeSync(fd); } catch (e) { /* ignore */ }
        }
    }
}

function safeInt(v) {
    return (typeof v === 'number' && isFinite(v)) ? Math.round(v) : null;
}

function sanitizeCgroup(cg) {
    if (!cg || typeof cg !== 'object' || cg.status !== 'ok') return { status: 'unavailable' };
    const out = {
        status: 'ok',
        version: cg.version === 2 ? 2 : 1,
        usageMB: safeInt(cg.usageMB),
        limitMB: cg.limitMB === 'unlimited' ? 'unlimited' : safeInt(cg.limitMB),
    };
    if (cg.version === 1) {
        out.failcnt = safeInt(cg.failcnt);
        if (cg.failcntDelta !== undefined) out.failcntDelta = safeInt(cg.failcntDelta);
        out.memswLimitMB = cg.memswLimitMB === 'unlimited' ? 'unlimited' : safeInt(cg.memswLimitMB);
    } else if (cg.events && typeof cg.events === 'object') {
        const ev = {};
        const allow = ['low', 'high', 'max', 'oom', 'oom_kill'];
        for (let i = 0; i < allow.length; i++) {
            const k = allow[i];
            if (typeof cg.events[k] === 'number' && isFinite(cg.events[k])) ev[k] = Math.round(cg.events[k]);
        }
        if (Object.keys(ev).length) out.events = ev;
        if (cg.oomDelta !== undefined) out.oomDelta = safeInt(cg.oomDelta);
    }
    return out;
}

function sanitizeRwDiag(rw) {
    if (!rw || typeof rw !== 'object') return null;
    const allowPage = { media: 1, trip: 1, tpms: 1, charging: 1, junction3d: 1, off: 1, '': 1 };
    const allowAct = { switch: 1, hide: 1, coalesced_blocked: 1, delivered_after_block: 1, '': 1 };
    const tStr = String(rw.target || 'off');
    const dStr = String(rw.delivered || 'off');
    const rawH = Array.isArray(rw.history) ? rw.history.slice(-8) : [];
    const history = [];
    for (let i = 0; i < rawH.length; i++) {
        const h = rawH[i];
        if (!h || typeof h !== 'object') continue;
        const ht = String(h.target || 'off');
        const hd = String(h.delivered || 'off');
        const ha = String(h.action || '');
        history.push({
            ts: safeInt(h.ts),
            seq: safeInt(h.seq),
            target: allowPage[ht] ? ht : 'off',
            delivered: allowPage[hd] ? hd : 'off',
            blocked: Boolean(h.blocked),
            action: allowAct[ha] ? ha : '',
            switchMode: /^(visible_flip|first_paint|hide|)$/.test(String(h.switchMode || '')) ? String(h.switchMode || '') : '',
            drawMs: safeInt(h.drawMs),
            diffMs: safeInt(h.diffMs),
            uploadB: safeInt(h.uploadB),
            fgB: safeInt(h.fgB),
            backdropB: safeInt(h.backdropB),
            reentrant: Boolean(h.reentrant),
            backdrop: Boolean(h.backdrop),
            viaDrain: Boolean(h.viaDrain),
            unblockObs: /^(drain|observed|unknown|)$/.test(String(h.unblockObs || '')) ? String(h.unblockObs || '') : '',
            curBufB: safeInt(h.curBufB),
            pendingImgB: safeInt(h.pendingImgB),
        });
    }
    return {
        seq: safeInt(rw.seq),
        target: allowPage[tStr] ? tStr : 'off',
        delivered: allowPage[dStr] ? dStr : 'off',
        blockedPending: Boolean(rw.blockedPending),
        lastDrawMs: safeInt(rw.lastDrawMs),
        lastDiffMs: safeInt(rw.lastDiffMs),
        history,
    };
}

function sanitizeBreadcrumbSlot(slot) {
    if (!slot || typeof slot !== 'object') return null;
    const rawEv = Array.isArray(slot.events) ? slot.events.slice(-BREADCRUMB_MAX_EVENTS) : [];
    const events = [];
    for (let i = 0; i < rawEv.length; i++) {
        const e = rawEv[i];
        if (!e || typeof e !== 'object') continue;
        events.push({
            ts: safeInt(e.ts),
            ev: /^(start|hb|mem_spike|stop|sleep|shutdown)$/.test(String(e.ev || '')) ? String(e.ev) : 'hb',
            stopReason: /^[a-z0-9_]{0,24}$/.test(String(e.stopReason || '')) ? String(e.stopReason || '') : '',
            rssMB: safeInt(e.rssMB),
            anonMB: safeInt(e.anonMB),
            fileMB: safeInt(e.fileMB),
            hwmMB: safeInt(e.hwmMB),
            swapMB: safeInt(e.swapMB),
            heapTotalMB: safeInt(e.heapTotalMB),
            extMB: safeInt(e.extMB),
            availMB: safeInt(e.availMB),
            lagMaxMs: safeInt(e.lagMaxMs),
            ipcBufB: safeInt(e.ipcBufB),
            ipcBlocked: Boolean(e.ipcBlocked),
            visionRssMB: safeInt(e.visionRssMB),
            navActive: Boolean(e.navActive),
            mediaActive: Boolean(e.mediaActive),
        });
    }
    const rawBoot = String(slot.bootId || '').toLowerCase();
    const rawVer = String(slot.appVersion || '');
    const rawSess = String(slot.session || '');
    const rawSr = String(slot.stopReason || '');
    const rawRel = String(slot.bootRelation || 'unknown');
    const allowRel = { same_boot: 1, cross_boot: 1, unknown: 1 };
    const cleanSess = /^[a-f0-9]{16}$/.test(rawSess) ? rawSess : '';
    if (!cleanSess) return null;
    return {
        bootId: /^[0-9a-f-]{16,64}$/.test(rawBoot) ? rawBoot : 'unknown',
        uptimeSec: safeInt(slot.uptimeSec),
        pid: safeInt(slot.pid),
        startTicks: /^\d{1,20}$/.test(String(slot.startTicks || '')) ? String(slot.startTicks) : 'unknown',
        session: cleanSess,
        appVersion: /^[0-9A-Za-z._-]{0,24}$/.test(rawVer) ? rawVer : '',
        startedAt: safeInt(slot.startedAt),
        updatedAt: safeInt(slot.updatedAt),
        stoppedAt: safeInt(slot.stoppedAt),
        stopReason: /^(manual|ttl_30m|vehicle_sleep|shutdown|error|)?$/.test(rawSr) ? rawSr : '',
        shutdownRequested: Boolean(slot.shutdownRequested),
        bootRelation: allowRel[rawRel] ? rawRel : 'unknown',
        spikeTotal: safeInt(slot.spikeTotal),
        spikeMaxRssMB: safeInt(slot.spikeMaxRssMB),
        spikeMaxHwmMB: safeInt(slot.spikeMaxHwmMB),
        cgroup: sanitizeCgroup(slot.cgroup),
        rwDiag: sanitizeRwDiag(slot.rwDiag),
        events,
    };
}

function sanitizeBreadcrumbDoc(doc) {
    if (!doc || typeof doc !== 'object' || doc.schema !== 1) return null;
    const current = sanitizeBreadcrumbSlot(doc.current);
    const prior = sanitizeBreadcrumbSlot(doc.prior);
    if (!current && !prior) return null;
    const rawKind = String(doc.prevExitKind || 'unknown');
    const allowKind = { none: 1, clean: 1, shutdown_requested: 1, same_boot_restart: 1, cross_boot_reboot: 1, unknown: 1 };
    return {
        schema: 1,
        prevExitKind: allowKind[rawKind] ? rawKind : 'unknown',
        priorInterrupted: Boolean(doc.priorInterrupted),
        current,
        prior,
    };
}

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c >>> 0;
    }
    return t;
})();

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const tb = Buffer.from(type, 'ascii');
    const body = Buffer.concat([tb, data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rawScanlines, colorType) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = colorType; // 2 = RGB, 6 = RGBA
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(rawScanlines, { level: 1 })),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}

function encodeRgb24HalfSizePng(rgbBuf, srcW, srcH) {
    const dw = Math.max(1, Math.floor(srcW / 2));
    const dh = Math.max(1, Math.floor(srcH / 2));
    if (!rgbBuf || rgbBuf.length < srcW * srcH * 3) return null;
    const stride = dw * 3 + 1;
    const raw = Buffer.allocUnsafe(stride * dh);
    for (let y = 0; y < dh; y++) {
        const dstRow = y * stride;
        raw[dstRow] = 0;
        const srcRow = (y * 2) * srcW;
        for (let x = 0; x < dw; x++) {
            const si = (srcRow + x * 2) * 3;
            const di = dstRow + 1 + x * 3;
            raw[di] = rgbBuf[si];
            raw[di + 1] = rgbBuf[si + 1];
            raw[di + 2] = rgbBuf[si + 2];
        }
    }
    return encodePng(dw, dh, raw, 2);
}

function encodeRgbaPng(rgbaBuf, w, h) {
    if (!rgbaBuf || w <= 0 || h <= 0 || rgbaBuf.length < w * h * 4) return null;
    const stride = w * 4 + 1;
    const raw = Buffer.allocUnsafe(stride * h);
    for (let y = 0; y < h; y++) {
        const dstRow = y * stride;
        raw[dstRow] = 0;
        rgbaBuf.copy(raw, dstRow + 1, y * w * 4, (y + 1) * w * 4);
    }
    return encodePng(w, h, raw, 6);
}

function ensureDir(dir) {
    try {
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o755 });
    } catch (e) {
        try {
            if (!fs.existsSync(dir)) fs.mkdirSync(dir);
        } catch (e2) { /* ignore */ }
    }
}

class DiagRecorder {
    constructor(opts) {
        const o = opts || {};
        this.tracePath = o.tracePath || DEFAULT_TRACE_PATH;
        this.framesDir = o.framesDir || DEFAULT_FRAMES_DIR;
        this.diagDir = o.diagDir || DEFAULT_DIAG_DIR;
        this.shmDir = o.shmDir || DEFAULT_SHM_DIR;
        this.logsSock = o.logsSock || DEFAULT_LOGS_SOCK;
        this.dataDir = o.dataDir || '';
        this.appVersion = o.appVersion || '';
        this.procRoot = o.procRoot || '';
        this.getIpcDiag = typeof o.getIpcDiag === 'function' ? o.getIpcDiag : null;
        this.getMediaDiag = typeof o.getMediaDiag === 'function' ? o.getMediaDiag : null;
        this.getRwDiag = typeof o.getRwDiag === 'function' ? o.getRwDiag : null;
        this.maxRecordMs = typeof o.maxRecordMs === 'number' ? o.maxRecordMs : MAX_RECORD_MS;
        this.active = false;
        this.startedAt = 0;
        this.expiresAt = 0;
        this.eventsWritten = 0;
        this.framesWritten = 0;
        this._recoveredFromCrash = false;
        this._priorStartTs = 0;
        this._priorSegments = 0;
        this._preCrashFrames = 0;
        this._preCrashSession = '';
        this.sessionStatePath = path.join(this.diagDir, 'session_state.json');
        this.breadcrumbPath = this.dataDir ? path.join(this.dataDir, BREADCRUMB_NAME) : '';
        this._breadcrumbDoc = null;
        this._breadcrumbState = this.breadcrumbPath ? 'ready' : 'unavailable';
        this._lastBreadcrumbHbMs = 0;
        this._lagTimer = null;
        this._lagLastHr = null;
        this._lagWin = { maxMs: 0, sumMs: 0, count: 0, over50: 0, over200: 0 };
        this._memTimer = null;
        this._memRing = [];
        this._ipcWin = { sampledPeakBufB: 0, sampledBlocked: false, pendingImgBMax: 0, pendingVidMax: 0 };
        this._sessionHwmBaseMB = 0;
        this._lastHwmTriggeredMB = 0;
        this._rssAbsTriggered = false;
        this._hwmAbsTriggered = false;
        this._lastSpikeDeepMs = 0;
        this._lastSpikeDeepSevere = false;
        this._spikeSeq = 0;
        this._spikeTotal = 0;
        this._spikeDeepCount = 0;
        this._spikeSuppressedCount = 0;
        this._spikeMaxRssMB = 0;
        this._spikeMaxHwmMB = 0;
        this._smapsInFlight = false;
        this._smapsGen = 0;
        this._cgroupStart = null;
        this._lastThumbDiag = null;
        this._lastSelfMeta = null;
        this._lastModelFlags = { navActive: false, mediaActive: false };
        this._queue = [];
        this._lastFlushMs = 0;
        this._lastSnapMs = 0;
        this._lastFrameMs = 0;
        this._lastPreviewMtime = 0;
        this._lastNavSig = '';
        this._exportState = {
            busy: false,
            active: false,
            url: '',
            qrPng: null,
            error: '',
            archiveName: '',
            archiveSize: 0,
            expiresAt: 0,
        };
        this._sock = null;
    }

    start(nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        if (this.active) return true;
        this.active = true;
        this.startedAt = now;
        const prior = this._inspectPriorTrace();
        this.session = require('crypto').randomBytes(8).toString('hex');
        if (prior.recovered) {
            this._recoveredFromCrash = true;
            this._priorStartTs = prior.startTs || now;
            this._priorSegments = prior.segments || 1;
            const existingPcSid = this._readSessionMarker(path.join(this.diagDir, 'frames_pre_crash'));
            // Always prefer the immediately interrupted prior.session over any older chain session.
            if (prior.session && existingPcSid === prior.session) {
                this._preCrashSession = prior.session;
            } else if (prior.session && this._readSessionMarker(this.framesDir) === prior.session) {
                const snapCount = this._snapshotPreCrashFrames(prior.session);
                if (snapCount > 0) {
                    this._preCrashSession = prior.session;
                } else if (prior.preCrashSession && existingPcSid === prior.preCrashSession) {
                    this._preCrashSession = prior.preCrashSession;
                } else {
                    this._clearPreCrashFrames();
                    this._preCrashSession = '';
                }
            } else if (prior.preCrashSession && existingPcSid === prior.preCrashSession) {
                this._preCrashSession = prior.preCrashSession;
            } else {
                this._clearPreCrashFrames();
                this._preCrashSession = '';
            }
            this._preCrashFrames = this._countPreCrashFrames(this._preCrashSession);
        } else {
            this._clearPreCrashFrames();
            this._recoveredFromCrash = false;
            this._priorStartTs = 0;
            this._priorSegments = 0;
            this._preCrashSession = '';
            this._preCrashFrames = 0;
        }
        this._junctionStart = 0; this._junctionEpoch = null;
        // Peak accepted decoded RGBA output size (convertedKB) during this recording; rejected decodes report 0.
        this._coverPeakKB = 0;
        setCoverProbe(data => {
            const ckb = Number(data && data.convertedKB) || 0;
            if (ckb > (this._coverPeakKB || 0)) this._coverPeakKB = ckb;
            this.recordEvent('cover_decode', data, Date.now());
        });
        this._lastCoverDiagSig = '';
        this._lastCoverDiagAt = 0;
        setCoverDiagProbe(data => {
            if (!this.active || !data) return;
            const nowDiag = Date.now();
            const sig = [
                data.ev, data.source, data.ownerInst, data.rawShape, data.sink,
                data.hasBuf ? 1 : 0, data.bufLen, data.magic, data.totalSize,
                data.offset, data.scheme, data.stage, data.result,
                data.cacheHit ? 1 : 0, data.rejectReason, data.coverRev, data.coverNull ? 1 : 0,
            ].join('|');
            if (sig === this._lastCoverDiagSig && (nowDiag - this._lastCoverDiagAt) < 10000) return;
            this._lastCoverDiagSig = sig;
            this._lastCoverDiagAt = nowDiag;
            this.recordEvent('cover_diag', data, nowDiag);
        });
        this._perf = null;
        this._nextPerf = now;
        this._lastNavSig = '';
        this._lastMediaSource = '';
        this.framesWritten = 0;
        this.eventsWritten = 0;
        this._hasTraceCache = false;
        this._hasTraceCheckedAt = 0;
        this.expiresAt = now + this.maxRecordMs;
        this._lastFlushMs = now;
        this._lastSnapMs = 0;
        this._lastFrameMs = 0;
        ensureDir(this.framesDir);
        ensureDir(this.diagDir);
        try {
            const marker = path.join(this.framesDir, 'session');
            fs.writeFileSync(marker + '.tmp', this.session);
            fs.renameSync(marker + '.tmp', marker);
        } catch (e) { this.session = ''; }
        this._writeSessionState({
            session: this.session,
            startedAt: this._recoveredFromCrash ? this._priorStartTs : now,
            segments: this._recoveredFromCrash ? (this._priorSegments + 1) : 1,
            active: true,
            stopReason: '',
            stoppedAt: 0,
            recovered: Boolean(this._recoveredFromCrash),
            preCrashSession: this._preCrashSession || '',
        });
        this._resetSessionDiagCounters();
        this._initBreadcrumbOnStart(now);
        this._startDiagMonitors(now);
        this.recordEvent('rec_start', {
            version: this.appVersion || '',
            session: this.session,
            prevExitKind: this._breadcrumbDoc ? this._breadcrumbDoc.prevExitKind : 'unavailable',
            breadcrumbState: this._breadcrumbState,
        }, now);
        this.flush(now);
        return true;
    }

    stop(reason, nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        if (!this.active) return false;
        this._stopDiagMonitors();
        setCoverProbe(null);
        setCoverDiagProbe(null);
        this._lastCoverDiagSig = '';
        this._lastCoverDiagAt = 0;
        this._preview = this._perf = null;
        this._coverPeakKB = 0;
        const stopReason = reason || 'manual';
        const isCleanStop = (stopReason === 'manual' || stopReason === 'ttl_30m' || stopReason === 'vehicle_sleep');
        this._updateBreadcrumb(stopReason === 'vehicle_sleep' ? 'sleep' : (stopReason === 'shutdown' ? 'shutdown' : 'stop'), stopReason, now, true);
        this._durationSec = this._priorStartTs > 0
            ? Math.max(0, Math.round((now - this._priorStartTs) / 1000))
            : Math.max(0, Math.round((now - this.startedAt) / 1000));
        this.recordEvent('rec_stop', {
            reason: stopReason,
            events: this.eventsWritten,
            frames: this.framesWritten,
            recovered: Boolean(this._recoveredFromCrash),
            priorSegments: this._priorSegments || 0,
            totalElapsedSec: this._durationSec,
        }, now);
        this.flush(now);
        this.active = false;
        this.expiresAt = 0;
        if (isCleanStop) {
            // Preserve verified pre-crash frames strictly for exporting this just-ended recovered chain
            // (main.js exportLogs calls stop('manual') before packing). The next start() clears them.
            const keepExportPcSid = (this._recoveredFromCrash && this._preCrashSession &&
                this._readSessionMarker(path.join(this.diagDir, 'frames_pre_crash')) === this._preCrashSession)
                ? this._preCrashSession
                : '';
            if (!keepExportPcSid) this._clearPreCrashFrames();
            this._writeSessionState({
                session: this.session,
                startedAt: 0,
                segments: 0,
                active: false,
                stopReason,
                stoppedAt: now,
                recovered: false,
                preCrashSession: '',
                exportPreCrashSession: keepExportPcSid,
            });
            this._recoveredFromCrash = false;
            this._priorStartTs = 0;
            this._priorSegments = 0;
            this._preCrashSession = '';
        } else {
            const keepPcSid = this._preCrashSession || this.session || '';
            this._writeSessionState({
                session: this.session,
                startedAt: this._priorStartTs || this.startedAt,
                segments: Math.max(1, (this._priorSegments || 0) + 1),
                active: false,
                stopReason,
                stoppedAt: now,
                recovered: Boolean(this._recoveredFromCrash),
                preCrashSession: keepPcSid,
                exportPreCrashSession: '',
            });
        }
        this._hasTraceCheckedAt = 0;
        return true;
    }

    _readChunk(filePath, fromEnd, maxBytes) {
        try {
            if (!filePath || !fs.existsSync(filePath)) return '';
            const st = fs.statSync(filePath);
            if (!st.isFile() || st.size <= 0) return '';
            const len = Math.min(st.size, maxBytes);
            const off = fromEnd ? Math.max(0, st.size - len) : 0;
            const buf = Buffer.allocUnsafe(len);
            const fd = fs.openSync(filePath, 'r');
            try {
                const n = fs.readSync(fd, buf, 0, len, off);
                return buf.slice(0, n).toString('utf8');
            } finally {
                fs.closeSync(fd);
            }
        } catch (e) {
            return '';
        }
    }

    _isCleanStopReason(reason) {
        return reason === 'manual' || reason === 'ttl_30m' || reason === 'vehicle_sleep';
    }

    _readSessionMarker(dir) {
        try {
            if (!dir) return '';
            const id = fs.readFileSync(path.join(dir, 'session'), 'utf8').trim();
            return /^[a-f0-9]{16}$/.test(id) ? id : '';
        } catch (e) {
            return '';
        }
    }

    _resetLagWin() {
        this._lagWin = { maxMs: 0, sumMs: 0, count: 0, over50: 0, over200: 0 };
    }

    _resetIpcWin() {
        this._ipcWin = { sampledPeakBufB: 0, sampledBlocked: false, pendingImgBMax: 0, pendingVidMax: 0 };
    }

    _hrNowMs() {
        const hr = process.hrtime();
        return hr[0] * 1000 + hr[1] / 1e6;
    }

    _recordLagSample(elapsedMs) {
        const drift = Math.max(0, Math.round(elapsedMs - LAG_INTERVAL_MS));
        const w = this._lagWin;
        if (drift > w.maxMs) w.maxMs = drift;
        w.sumMs += drift;
        w.count++;
        if (drift >= 50) w.over50++;
        if (drift >= 200) w.over200++;
    }

    _readIpcSnapshot() {
        if (!this.getIpcDiag) return null;
        try {
            const d = this.getIpcDiag();
            if (!d || typeof d !== 'object') return null;
            const w = this._ipcWin;
            if (typeof d.curBufB === 'number' && d.curBufB > w.sampledPeakBufB) w.sampledPeakBufB = d.curBufB;
            if (d.blocked) w.sampledBlocked = true;
            if (typeof d.pendingImageBytes === 'number' && d.pendingImageBytes > w.pendingImgBMax) w.pendingImgBMax = d.pendingImageBytes;
            if (typeof d.pendingVideoFrames === 'number' && d.pendingVideoFrames > w.pendingVidMax) w.pendingVidMax = d.pendingVideoFrames;
            return d;
        } catch (e) {
            return null;
        }
    }

    _computePrevExitKind(prevSlot, curMeta) {
        if (!prevSlot) return 'none';
        const sr = prevSlot.stopReason || '';
        // Note: manual/ttl_30m/vehicle_sleep only proves the recording stopped cleanly, not OAP/MGU exit.
        if (sr === 'manual' || sr === 'ttl_30m' || sr === 'vehicle_sleep') return 'clean';
        if (prevSlot.shutdownRequested || sr === 'shutdown') return 'shutdown_requested';
        const pb = prevSlot.bootId || 'unknown';
        const cb = (curMeta && curMeta.bootId) || 'unknown';
        if (pb === 'unknown' || cb === 'unknown') return 'unknown';
        if (pb !== cb) return 'cross_boot_reboot';
        if (!prevSlot.startTicks || prevSlot.startTicks === 'unknown' || !curMeta.startTicks || curMeta.startTicks === 'unknown') {
            return 'unknown';
        }
        if (prevSlot.pid !== curMeta.pid || prevSlot.startTicks !== curMeta.startTicks) return 'same_boot_restart';
        return 'unknown';
    }

    _writeBreadcrumbFile(doc) {
        if (!this.breadcrumbPath || !doc) return false;
        try {
            ensureDir(this.dataDir);
            if (!isSafeNonSymlinkDir(this.dataDir)) {
                this._breadcrumbState = 'unavailable';
                return false;
            }
            let clean = sanitizeBreadcrumbDoc(doc);
            if (!clean) return false;
            let raw = JSON.stringify(clean) + '\n';
            while (Buffer.byteLength(raw, 'utf8') > BREADCRUMB_MAX_BYTES) {
                if (clean.prior && clean.prior.events.length > 2) clean.prior.events.shift();
                else if (clean.current && clean.current.events.length > 2) clean.current.events.shift();
                else if (clean.prior) clean.prior = null;
                else break;
                raw = JSON.stringify(clean) + '\n';
            }
            if (Buffer.byteLength(raw, 'utf8') > BREADCRUMB_MAX_BYTES) return false;
            if (!writeFileExclusiveAtomic(this.breadcrumbPath, raw)) {
                this._breadcrumbState = 'unavailable';
                return false;
            }
            this._breadcrumbState = 'ok';
            return true;
        } catch (e) {
            this._breadcrumbState = 'unavailable';
            return false;
        }
    }

    _refreshCgroupSnapshot() {
        const cg = sanitizeCgroup(perfSampler.readSelfCgroupMemory(this.procRoot));
        if (cg.status === 'ok' && this._cgroupStart && this._cgroupStart.status === 'ok') {
            if (cg.version === 1 && this._cgroupStart.version === 1 &&
                typeof cg.failcnt === 'number' && typeof this._cgroupStart.failcnt === 'number') {
                cg.failcntDelta = cg.failcnt - this._cgroupStart.failcnt;
            } else if (cg.version === 2 && this._cgroupStart.version === 2 &&
                cg.events && this._cgroupStart.events &&
                typeof cg.events.oom === 'number' && typeof this._cgroupStart.events.oom === 'number') {
                cg.oomDelta = cg.events.oom - this._cgroupStart.events.oom;
            }
        }
        return cg;
    }

    _initBreadcrumbOnStart(now) {
        const meta = perfSampler.readSelfMeta(this.procRoot);
        this._lastSelfMeta = meta;
        const cg = sanitizeCgroup(perfSampler.readSelfCgroupMemory(this.procRoot));
        this._cgroupStart = cg;
        const existing = this.breadcrumbPath ? sanitizeBreadcrumbDoc(readBoundedRegularJson(this.breadcrumbPath, BREADCRUMB_MAX_BYTES)) : null;
        const prevCur = existing ? existing.current : null;
        const prevKind = this._computePrevExitKind(prevCur, meta);
        // Preserve an un-exported interrupted session in `prior` across a reboot + new start().
        let priorSlot = existing ? existing.prior : null;
        let priorInterrupted = Boolean(existing && existing.priorInterrupted);
        if (prevCur) {
            const prevClean = this._isCleanStopReason(prevCur.stopReason);
            if (!prevClean) {
                priorSlot = prevCur;
                priorInterrupted = true;
            } else if (!priorSlot) {
                priorSlot = prevCur;
                priorInterrupted = false;
            }
        }
        const curBootRel = (prevCur && prevCur.bootId !== 'unknown' && meta.bootId !== 'unknown')
            ? (prevCur.bootId === meta.bootId ? 'same_boot' : 'cross_boot')
            : 'unknown';
        const curSlot = {
            bootId: meta.bootId,
            uptimeSec: meta.uptimeSec,
            pid: meta.pid,
            startTicks: meta.startTicks,
            session: this.session || '',
            appVersion: this.appVersion || '',
            startedAt: now,
            updatedAt: now,
            stoppedAt: 0,
            stopReason: '',
            shutdownRequested: false,
            bootRelation: curBootRel,
            spikeTotal: 0,
            spikeMaxRssMB: 0,
            spikeMaxHwmMB: 0,
            cgroup: cg,
            events: [],
        };
        this._breadcrumbDoc = { schema: 1, prevExitKind: prevKind, priorInterrupted, current: curSlot, prior: priorSlot };
        this._lastBreadcrumbHbMs = now;
        this._updateBreadcrumb('start', '', now, true);
    }

    _buildBreadcrumbEvent(evType, stopReason, now) {
        const mem = process.memoryUsage();
        const res = perfSampler.resident(this.procRoot) || {};
        const availMB = perfSampler.readMemAvailableMB(this.procRoot);
        const ipc = this._readIpcSnapshot();
        const wm = (this._perf && this._perf.tasks) ? perfSampler.workerMem(this._perf.tasks, this.procRoot) : {};
        return {
            ts: now,
            ev: evType,
            stopReason: stopReason || '',
            rssMB: Math.round(mem.rss / 1048576),
            anonMB: safeInt(res.RssAnonMB),
            fileMB: safeInt(res.RssFileMB),
            hwmMB: safeInt(res.VmHWMMB),
            swapMB: safeInt(res.VmSwapMB),
            heapTotalMB: Math.round(mem.heapTotal / 1048576),
            extMB: Math.round((mem.external || 0) / 1048576),
            availMB: safeInt(availMB),
            lagMaxMs: this._lagWin.maxMs,
            ipcBufB: ipc && typeof ipc.curBufB === 'number' ? ipc.curBufB : null,
            ipcBlocked: Boolean(ipc && ipc.blocked),
            visionRssMB: wm && wm.vision ? safeInt(wm.vision.rssMB) : null,
            navActive: Boolean(this._lastModelFlags && this._lastModelFlags.navActive),
            mediaActive: Boolean(this._lastModelFlags && this._lastModelFlags.mediaActive),
        };
    }

    _updateBreadcrumb(evType, stopReason, now, forceWrite) {
        if (!this._breadcrumbDoc || !this._breadcrumbDoc.current) return;
        const cur = this._breadcrumbDoc.current;
        cur.updatedAt = now;
        cur.spikeTotal = this._spikeTotal || 0;
        cur.spikeMaxRssMB = this._spikeMaxRssMB || 0;
        cur.spikeMaxHwmMB = this._spikeMaxHwmMB || 0;
        if (evType === 'shutdown') cur.shutdownRequested = true;
        if (stopReason) {
            cur.stopReason = stopReason;
            cur.stoppedAt = now;
        }
        if (evType === 'hb' || evType === 'mem_spike' || evType === 'stop' || evType === 'sleep' || evType === 'shutdown') {
            cur.cgroup = this._refreshCgroupSnapshot();
            if (this.getRwDiag) {
                try { cur.rwDiag = sanitizeRwDiag(this.getRwDiag()); } catch (e) { /* ignore */ }
            }
        }
        cur.events.push(this._buildBreadcrumbEvent(evType, stopReason, now));
        while (cur.events.length > BREADCRUMB_MAX_EVENTS) cur.events.shift();
        if (forceWrite || (now - this._lastBreadcrumbHbMs >= BREADCRUMB_HB_MS)) {
            this._lastBreadcrumbHbMs = now;
            this._writeBreadcrumbFile(this._breadcrumbDoc);
        }
    }

    _stageBreadcrumbForExport() {
        const dst = path.join(this.diagDir, BREADCRUMB_NAME);
        const clearAndMarkUnavailable = () => {
            try { if (fs.existsSync(dst)) fs.unlinkSync(dst); } catch (e2) { /* ignore */ }
            try { writeFileExclusiveAtomic(dst, JSON.stringify({ status: 'unavailable' }) + '\n'); } catch (e3) { /* ignore */ }
        };
        try {
            ensureDir(this.diagDir);
            if (!isSafeNonSymlinkDir(this.diagDir)) return false;
            if (!this.breadcrumbPath) {
                clearAndMarkUnavailable();
                return false;
            }
            const clean = sanitizeBreadcrumbDoc(readBoundedRegularJson(this.breadcrumbPath, BREADCRUMB_MAX_BYTES));
            if (!clean) {
                clearAndMarkUnavailable();
                return false;
            }
            if (!writeFileExclusiveAtomic(dst, JSON.stringify(clean) + '\n')) {
                clearAndMarkUnavailable();
                return false;
            }
            return true;
        } catch (e) {
            // Clear any stale staged breadcrumb so an older export never masquerades as current.
            clearAndMarkUnavailable();
            return false;
        }
    }

    _sampleMemRingAndCheckSpike(now) {
        if (!this.active) return;
        const mem = process.memoryUsage();
        const res = perfSampler.resident(this.procRoot) || {};
        const ipc = this._readIpcSnapshot();
        const rssMB = Math.round(mem.rss / 1048576);
        const hwmMB = typeof res.VmHWMMB === 'number' ? res.VmHWMMB : 0;
        const entry = {
            ts: now,
            monoMs: Math.round(this._hrNowMs()),
            rssMB,
            anonMB: safeInt(res.RssAnonMB),
            fileMB: safeInt(res.RssFileMB),
            shmemMB: safeInt(res.RssShmemMB),
            hwmMB: safeInt(res.VmHWMMB),
            swapMB: safeInt(res.VmSwapMB),
            heapUsedMB: Math.round(mem.heapUsed / 1048576),
            heapTotalMB: Math.round(mem.heapTotal / 1048576),
            extMB: Math.round((mem.external || 0) / 1048576),
            lagMaxMs: this._lagWin.maxMs,
            ipcBufB: ipc && typeof ipc.curBufB === 'number' ? ipc.curBufB : null,
            ipcBlocked: Boolean(ipc && ipc.blocked),
            pendingImgB: ipc && typeof ipc.pendingImageBytes === 'number' ? ipc.pendingImageBytes : 0,
            pendingVid: ipc && typeof ipc.pendingVideoFrames === 'number' ? ipc.pendingVideoFrames : 0,
        };
        let minRecentRss = rssMB;
        for (let i = 0; i < this._memRing.length; i++) {
            const p = this._memRing[i];
            if (p && (entry.monoMs - p.monoMs) <= 3500 && p.rssMB < minRecentRss) {
                minRecentRss = p.rssMB;
            }
        }
        this._memRing.push(entry);
        while (this._memRing.length > MEM_RING_MAX) this._memRing.shift();

        const reasons = [];
        const rssDeltaMB = rssMB - minRecentRss;
        if (rssDeltaMB >= SPIKE_RSS_DELTA_MB) reasons.push('rss_jump');
        if (hwmMB > 0 && this._sessionHwmBaseMB > 0 && (hwmMB - Math.max(this._sessionHwmBaseMB, this._lastHwmTriggeredMB)) >= SPIKE_HWM_DELTA_MB) {
            this._lastHwmTriggeredMB = hwmMB;
            reasons.push('hwm_jump');
        }
        if (!this._rssAbsTriggered && rssMB >= SPIKE_RSS_ABS_MB) {
            this._rssAbsTriggered = true;
            reasons.push('rss_190');
        }
        if (!this._hwmAbsTriggered && this._sessionHwmBaseMB > 0 && this._sessionHwmBaseMB < SPIKE_RSS_ABS_MB && hwmMB >= SPIKE_RSS_ABS_MB) {
            this._hwmAbsTriggered = true;
            reasons.push('hwm_190');
        }
        if (reasons.length) {
            this._handleMemSpike(reasons, entry, now, rssDeltaMB);
        }
    }

    _handleMemSpike(reasons, entry, now, rssDeltaMB) {
        this._spikeTotal++;
        const isNewHighRss = entry.rssMB > this._spikeMaxRssMB;
        const isNewHighHwm = (entry.hwmMB || 0) > this._spikeMaxHwmMB;
        if (isNewHighRss) this._spikeMaxRssMB = entry.rssMB;
        if (isNewHighHwm) this._spikeMaxHwmMB = entry.hwmMB || 0;

        const deltaMB = typeof rssDeltaMB === 'number' ? rssDeltaMB : 0;
        const isSevere = Boolean(
            (reasons && (reasons.indexOf('rss_190') >= 0 || reasons.indexOf('hwm_190') >= 0)) ||
            deltaMB >= SPIKE_SEVERE_DELTA_MB
        );
        const sinceDeep = this._lastSpikeDeepMs === 0 ? Infinity : (now - this._lastSpikeDeepMs);
        const cooldownReady = this._lastSpikeDeepMs === 0 || sinceDeep >= SPIKE_COOLDOWN_MS;
        const severeEscalation = !cooldownReady && isSevere && !this._lastSpikeDeepSevere && sinceDeep >= SPIKE_SEVERE_BYPASS_MIN_GAP_MS;
        const canDeep = (this._spikeDeepCount < SPIKE_MAX_DEEP) &&
            (cooldownReady || severeEscalation) &&
            !this._smapsInFlight;
        const isNotableNewHigh = Boolean(isNewHighHwm || isNewHighRss);
        if (!canDeep) {
            this._spikeSuppressedCount++;
            // Always capture lightweight evidence immediately for any NEW higher peak even during deep cooldown.
            if (isNotableNewHigh) {
                this.recordEvent('mem_spike', {
                    id: ++this._spikeSeq,
                    deep: false,
                    suppressedDeep: true,
                    reasons,
                    rssMB: entry.rssMB,
                    hwmMB: entry.hwmMB,
                    hwmBaseMB: this._sessionHwmBaseMB,
                    spikeTotal: this._spikeTotal,
                    suppressed: this._spikeSuppressedCount,
                    ring: this._memRing.slice(-6),
                }, now);
                this.flush(now);
                this._updateBreadcrumb('mem_spike', '', now, true);
            }
            return;
        }
        const spikeId = ++this._spikeSeq;
        this._spikeDeepCount++;
        this._lastSpikeDeepMs = now;
        this._lastSpikeDeepSevere = isSevere;
        const sid = this.session;
        const smapsGen = ++this._smapsGen;
        let mediaStats = null;
        if (this.getMediaDiag) {
            try { mediaStats = this.getMediaDiag(); } catch (e) { mediaStats = null; }
        }
        this.recordEvent('mem_spike', {
            id: spikeId,
            deep: true,
            severeEscalation: severeEscalation || undefined,
            reasons,
            rssMB: entry.rssMB,
            hwmMB: entry.hwmMB,
            hwmBaseMB: this._sessionHwmBaseMB,
            spikeTotal: this._spikeTotal,
            suppressed: this._spikeSuppressedCount,
            ring: this._memRing.slice(-10),
            lastThumb: this._lastThumbDiag || undefined,
            coverDecodeStats: mediaStats || undefined,
            navActive: Boolean(this._lastModelFlags && this._lastModelFlags.navActive),
            mediaActive: Boolean(this._lastModelFlags && this._lastModelFlags.mediaActive),
        }, now);
        // Immediately persist light evidence so a sudden crash right after the spike still keeps it.
        this.flush(now);
        this._updateBreadcrumb('mem_spike', '', now, true);
        this._smapsInFlight = true;
        perfSampler.readSmapsRollupAsync((rollup) => {
            const emitDetail = (topVmas) => {
                if (smapsGen === this._smapsGen) this._smapsInFlight = false;
                if (!this.active || this.session !== sid || smapsGen !== this._smapsGen) return;
                let heapSpaces = null;
                if (typeof v8.getHeapSpaceStatistics === 'function') {
                    try {
                        const raw = v8.getHeapSpaceStatistics();
                        heapSpaces = [];
                        for (let i = 0; i < raw.length; i++) {
                            const s = raw[i];
                            heapSpaces.push({
                                space: s.space_name,
                                usedMB: Math.round((s.space_used_size || 0) / 1048576),
                                sizeMB: Math.round((s.space_size || 0) / 1048576),
                            });
                        }
                    } catch (e) { heapSpaces = null; }
                }
                const payload = {
                    id: spikeId,
                    smapsRollup: rollup,
                    heapSpaces: heapSpaces || 'unavailable',
                };
                if (topVmas && topVmas.status === 'ok' && Array.isArray(topVmas.top) && topVmas.top.length) {
                    payload.topVmas = topVmas.top;
                }
                this.recordEvent('mem_spike_detail', payload, Date.now());
                this.flush(Date.now());
            };
            if (!this.active || this.session !== sid || smapsGen !== this._smapsGen) {
                if (smapsGen === this._smapsGen) this._smapsInFlight = false;
                return;
            }
            if (typeof perfSampler.readTopVmasAsync === 'function') {
                perfSampler.readTopVmasAsync((vmas) => emitDetail(vmas), this.procRoot);
            } else {
                emitDetail(null);
            }
        }, this.procRoot);
    }

    _resetSessionDiagCounters() {
        const initRes = perfSampler.resident(this.procRoot) || {};
        this._sessionHwmBaseMB = typeof initRes.VmHWMMB === 'number' ? initRes.VmHWMMB : 0;
        this._lastHwmTriggeredMB = 0;
        this._rssAbsTriggered = false;
        this._hwmAbsTriggered = false;
        this._lastSpikeDeepMs = 0;
        this._lastSpikeDeepSevere = false;
        this._spikeSeq = 0;
        this._spikeTotal = 0;
        this._spikeDeepCount = 0;
        this._spikeSuppressedCount = 0;
        this._spikeMaxRssMB = 0;
        this._spikeMaxHwmMB = 0;
        this._smapsInFlight = false;
        this._smapsGen++;
        this._memRing = [];
        this._lastThumbDiag = null;
        this._lastModelFlags = { navActive: false, mediaActive: false };
        this._resetLagWin();
        this._resetIpcWin();
    }

    _startDiagMonitors(now) {
        this._stopDiagMonitors();
        this._lagLastHr = this._hrNowMs();
        this._lagTimer = setInterval(() => {
            if (!this.active) return;
            const cur = this._hrNowMs();
            const elapsed = cur - this._lagLastHr;
            this._lagLastHr = cur;
            this._recordLagSample(elapsed);
        }, LAG_INTERVAL_MS);
        if (this._lagTimer && typeof this._lagTimer.unref === 'function') this._lagTimer.unref();
        this._memTimer = setInterval(() => {
            if (!this.active) return;
            this._sampleMemRingAndCheckSpike(Date.now());
        }, MEM_RING_INTERVAL_MS);
        if (this._memTimer && typeof this._memTimer.unref === 'function') this._memTimer.unref();
        void now;
    }

    _stopDiagMonitors() {
        if (this._lagTimer) {
            clearInterval(this._lagTimer);
            this._lagTimer = null;
        }
        if (this._memTimer) {
            clearInterval(this._memTimer);
            this._memTimer = null;
        }
        this._smapsGen++;
        this._smapsInFlight = false;
        this._lagLastHr = null;
        this._memRing = [];
        this._lastThumbDiag = null;
    }

    _startPerfTickExtra(perf, now) {
        perf.data.resident = perfSampler.resident(this.procRoot);
        const wm = perfSampler.workerMem(perf.next.tasks, this.procRoot);
        if (Object.keys(wm).length) perf.data.workerMem = wm;
        if (this._spikeTotal > 0 || this._spikeSuppressedCount > 0) {
            perf.data.memSpikeStats = {
                total: this._spikeTotal,
                deep: this._spikeDeepCount,
                suppressed: this._spikeSuppressedCount,
                maxRssMB: this._spikeMaxRssMB,
                maxHwmMB: this._spikeMaxHwmMB,
            };
        }
        const lw = this._lagWin;
        perf.data.eventLoopLag = {
            maxMs: lw.maxMs,
            avgMs: lw.count > 0 ? Math.round(lw.sumMs / lw.count) : 0,
            over50: lw.over50,
            over200: lw.over200,
        };
        this._resetLagWin();
        const ipcSnap = this._readIpcSnapshot();
        perf.data.ipcBacklog = Object.assign({
            status: ipcSnap ? ipcSnap.status : 'unavailable',
            sampledBlocked: this._ipcWin.sampledBlocked,
            sampledPeakBufB: this._ipcWin.sampledPeakBufB,
            pendingImgBMax: this._ipcWin.pendingImgBMax,
            pendingVidMax: this._ipcWin.pendingVidMax,
        }, ipcSnap ? {
            curBufB: ipcSnap.curBufB,
            blocked: ipcSnap.blocked,
            pendingImageCount: ipcSnap.pendingImageCount,
            pendingImageBytes: ipcSnap.pendingImageBytes,
            pendingVideoFrames: ipcSnap.pendingVideoFrames,
        } : {});
        this._resetIpcWin();
        if (this._lastThumbDiag) perf.data.lastThumb = this._lastThumbDiag;
        if (this.getMediaDiag) {
            try {
                const md = this.getMediaDiag();
                if (md) perf.data.coverDecodeStats = md;
            } catch (e) { /* ignore */ }
        }
        void now;
    }

    _readSessionState() {
        try {
            if (!this.sessionStatePath || !fs.existsSync(this.sessionStatePath)) return null;
            const st = fs.statSync(this.sessionStatePath);
            if (!st.isFile() || st.size <= 0 || st.size > 16384) return null;
            const obj = JSON.parse(fs.readFileSync(this.sessionStatePath, 'utf8'));
            return (obj && typeof obj === 'object') ? obj : null;
        } catch (e) {
            return null;
        }
    }

    _writeSessionState(state) {
        if (!this.sessionStatePath || !this.diagDir) return;
        try {
            ensureDir(this.diagDir);
            const tmp = this.sessionStatePath + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(state), 'utf8');
            fs.renameSync(tmp, this.sessionStatePath);
        } catch (e) { /* ignore */ }
    }

    _clearPreCrashFrames() {
        const dstDir = path.join(this.diagDir, 'frames_pre_crash');
        try {
            if (!fs.existsSync(dstDir)) {
                this._preCrashFrames = 0;
                return;
            }
            const oldFiles = fs.readdirSync(dstDir);
            for (let i = 0; i < oldFiles.length; i++) {
                try { fs.unlinkSync(path.join(dstDir, oldFiles[i])); } catch (e) { /* ignore */ }
            }
        } catch (e) { /* ignore */ }
        this._preCrashFrames = 0;
    }

    _inspectTraceSegment(filePath) {
        const out = { hasAny: false, lastKind: '', lastReason: '', startTsAfterClean: 0, segmentsAfterClean: 0, sawCleanStop: false };
        const text = this._readChunk(filePath, true, 16384);
        if (!text) return out;
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
            const ln = lines[i].trim();
            if (!ln || ln.charAt(0) !== '{') continue;
            let obj = null;
            try { obj = JSON.parse(ln); } catch (e) { continue; }
            if (!obj || typeof obj.k !== 'string') continue;
            out.hasAny = true;
            out.lastKind = obj.k;
            if (obj.k === 'rec_stop') {
                const r = (obj.d && obj.d.reason) ? String(obj.d.reason) : '';
                out.lastReason = r;
                if (this._isCleanStopReason(r)) {
                    out.sawCleanStop = true;
                    out.startTsAfterClean = 0;
                    out.segmentsAfterClean = 0;
                }
            } else if (obj.k === 'rec_start' && typeof obj.ts === 'number') {
                if (!out.startTsAfterClean) out.startTsAfterClean = obj.ts;
                out.segmentsAfterClean++;
            }
        }
        return out;
    }

    _inspectPriorTrace() {
        const res = { recovered: false, startTs: 0, segments: 0, session: '', preCrashSession: '' };
        // Prefer authoritative persisted session state (never confuses clean sleep/stop or crosses sessions).
        const saved = this._readSessionState();
        if (saved) {
            const cleanStopped = saved.active === false && this._isCleanStopReason(String(saved.stopReason || ''));
            if (cleanStopped) return res;
            if (saved.active === true || (saved.active === false && saved.stopReason)) {
                res.recovered = true;
                res.startTs = (typeof saved.startedAt === 'number' && saved.startedAt > 0) ? saved.startedAt : 0;
                res.segments = (typeof saved.segments === 'number' && saved.segments >= 1) ? saved.segments : 1;
                res.session = /^[a-f0-9]{16}$/.test(String(saved.session || '')) ? String(saved.session) : '';
                res.preCrashSession = /^[a-f0-9]{16}$/.test(String(saved.preCrashSession || '')) ? String(saved.preCrashSession) : '';
                return res;
            }
            return res;
        }
        // Fallback when upgrading from an older version without session_state.json:
        // inspect ONLY tail lines since the last clean stop (manual / ttl_30m / vehicle_sleep).
        if (!this.tracePath) return res;
        const cur = this._inspectTraceSegment(this.tracePath);
        if (!cur.hasAny) return res;
        if (cur.lastKind === 'rec_stop' && this._isCleanStopReason(cur.lastReason)) return res;
        res.recovered = true;
        res.startTs = cur.startTsAfterClean;
        res.segments = cur.segmentsAfterClean;
        if (!res.startTs && !cur.sawCleanStop && fs.existsSync(this.tracePath + '.1')) {
            const prev = this._inspectTraceSegment(this.tracePath + '.1');
            res.startTs = prev.startTsAfterClean;
            res.segments += prev.segmentsAfterClean;
        }
        if (res.segments < 1) res.segments = 1;
        return res;
    }

    _countPreCrashFrames(expectedSession) {
        const dstDir = path.join(this.diagDir, 'frames_pre_crash');
        try {
            const sid = /^[a-f0-9]{16}$/.test(String(expectedSession || ''))
                ? String(expectedSession)
                : this._readSessionMarker(dstDir);
            if (!sid || !fs.existsSync(dstDir)) return 0;
            if (this._readSessionMarker(dstDir) !== sid) return 0;
            const re = new RegExp('^(?:cid|junc|lane)_\\d+_' + sid + '\\.png$');
            return fs.readdirSync(dstDir).filter((n) => re.test(n)).length;
        } catch (e) {
            return 0;
        }
    }

    _snapshotPreCrashFrames(targetSession) {
        const sid = /^[a-f0-9]{16}$/.test(String(targetSession || '')) ? String(targetSession) : '';
        if (!sid || !this.framesDir || !this.diagDir) return 0;
        const dstDir = path.join(this.diagDir, 'frames_pre_crash');
        const stagedNames = [];
        try {
            if (!fs.existsSync(this.framesDir)) return 0;
            const re = new RegExp('^(?:cid|junc|lane)_\\d+_' + sid + '\\.png$');
            // 1. Validate candidate files BEFORE touching any existing snapshot directory contents.
            const validFiles = [];
            const candidates = fs.readdirSync(this.framesDir).filter((n) => re.test(n)).sort();
            for (let i = 0; i < candidates.length; i++) {
                const name = candidates[i];
                try {
                    const st = fs.lstatSync(path.join(this.framesDir, name));
                    if (st.isFile() && st.size > 0 && st.size <= 512 * 1024) validFiles.push(name);
                } catch (e) { /* skip unreadable */ }
            }
            if (!validFiles.length) return 0;
            const keep = validFiles.slice(Math.max(0, validFiles.length - 12));
            // 2. Stage new files as *.new so a read/write failure never wipes an older verified snapshot.
            ensureDir(dstDir);
            for (let i = 0; i < keep.length; i++) {
                const name = keep[i];
                try {
                    const data = fs.readFileSync(path.join(this.framesDir, name));
                    if (!data || data.length <= 0 || data.length > 512 * 1024) continue;
                    fs.writeFileSync(path.join(dstDir, name + '.new'), data);
                    stagedNames.push(name);
                } catch (e) { /* skip failed copy */ }
            }
            if (!stagedNames.length) return 0;
            // 3. Commit staged files, write new marker atomically, then prune superseded files.
            const committedSet = Object.create(null);
            let committed = 0;
            for (let i = 0; i < stagedNames.length; i++) {
                const name = stagedNames[i];
                try {
                    fs.renameSync(path.join(dstDir, name + '.new'), path.join(dstDir, name));
                    committedSet[name] = true;
                    committed++;
                } catch (e) {
                    try { fs.unlinkSync(path.join(dstDir, name + '.new')); } catch (e2) { /* ignore */ }
                }
            }
            if (!committed) return 0;
            const marker = path.join(dstDir, 'session');
            fs.writeFileSync(marker + '.tmp', sid);
            fs.renameSync(marker + '.tmp', marker);
            committedSet.session = true;
            const allFiles = fs.readdirSync(dstDir);
            for (let i = 0; i < allFiles.length; i++) {
                const fn = allFiles[i];
                if (!committedSet[fn]) {
                    try { fs.unlinkSync(path.join(dstDir, fn)); } catch (e) { /* ignore */ }
                }
            }
            this._preCrashSession = sid;
            this._preCrashFrames = committed;
            return committed;
        } catch (e) {
            for (let i = 0; i < stagedNames.length; i++) {
                try { fs.unlinkSync(path.join(dstDir, stagedNames[i] + '.new')); } catch (e2) { /* ignore */ }
            }
            return 0;
        }
    }

    _probeTraceFilesOnDisk() {
        if (!this.tracePath) return false;
        const paths = [this.tracePath, this.tracePath + '.1'];
        for (let i = 0; i < paths.length; i++) {
            try {
                if (fs.existsSync(paths[i]) && fs.statSync(paths[i]).size > 0) return true;
            } catch (e) { /* ignore */ }
        }
        return false;
    }

    getStatus(nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        if (this.active && this.expiresAt > 0 && now >= this.expiresAt) {
            this.stop('ttl_30m', now);
        }
        const remainSec = this.active ? Math.max(0, Math.ceil((this.expiresAt - now) / 1000)) : 0;
        let hasTrace = Boolean(this.eventsWritten > 0);
        if (!hasTrace) {
            if (!this._hasTraceCheckedAt || (now - this._hasTraceCheckedAt) >= 5000 || now < this._hasTraceCheckedAt) {
                this._hasTraceCache = this._probeTraceFilesOnDisk();
                this._hasTraceCheckedAt = now;
            }
            hasTrace = Boolean(this._hasTraceCache);
        }
        return {
            active: this.active,
            hasTrace,
            remainSec,
            events: this.eventsWritten,
            frames: this.framesWritten,
            recovered: Boolean(this._recoveredFromCrash),
            priorStartTs: this._priorStartTs || 0,
            priorSegments: this._priorSegments || 0,
            totalElapsedSec: this.active
                ? Math.max(0, Math.round((now - (this._priorStartTs || this.startedAt || now)) / 1000))
                : (this._durationSec || 0),
            preCrashFrames: this._preCrashFrames || 0,
            exportState: this._exportState,
        };
    }

    recordEvent(kind, data, nowMs) {
        if (!this.active) return;
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        this._queue.push(JSON.stringify({ ts: now, k: kind, d: data || {} }));
        if (this._queue.length >= 24) {
            this.flush(now);
        }
    }

    tick(model, sum, nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        if (!this.active) return;
        if (model && model.telemetry && (model.telemetry.carLocked || model.telemetry.huPowerOff)) {
            this.stop('vehicle_sleep', now);
            return;
        }
        if (this.expiresAt > 0 && now >= this.expiresAt) {
            this.stop('ttl_30m', now);
            return;
        }

        const t = (model && model.telemetry) || {};
        const hn = t.hudNav || {};
        this._lastModelFlags = {
            navActive: Boolean(hn.routeActive),
            mediaActive: Boolean(t.media && t.media.playing),
        };
        if (now >= this._nextPerf) {
            this._nextPerf = now + 5000;
            const perf = perfSampler.sample(this._perf, now, this.procRoot || undefined);
            this._perf = perf && perf.next;
            if (perf) {
                this._startPerfTickExtra(perf, now);
                perf.data.uploadKB = sum && sum.uploadKB;
                perf.data.layerKB = sum && sum.layerKB;
                perf.data.marquee = sum && sum.marqueeStats;
                perf.data.packets = sum && sum.imageStats;
                perf.data.coverPeakKB = this._coverPeakKB || 0;
                perf.data.mpRawCoverKB = Math.round(((t.media && t.media.mpRawCoverBytes) || 0) / 1024);
                perf.data.renderSampled = Boolean(perf.next.tasks.render);
                this.recordEvent('perf', perf.data, now);
            }
        }
        if (now - this._lastBreadcrumbHbMs >= BREADCRUMB_HB_MS) {
            this._updateBreadcrumb('hb', '', now, true);
        }
        const cv = (model && model.cidVision) || {};
        // Only record the transition, never the media source label or metadata.
        const source = (t.media && t.media.source) || '';
        const mediaSourceChanged = Boolean(source && this._lastMediaSource && source !== this._lastMediaSource);
        if (source) this._lastMediaSource = source;
        const hudSlots = typeof hn.hudSlots === 'string' ? hn.hudSlots.slice(0, 256) : '';
        const hudJunction = sum && sum.hudCidJuncActive ? 'cid' :
            (sum && sum.hudCarplayJuncActive ? 'carplay_requested' : 'none');
        const hud = sum || {};
        if (!hn.junctionTrigger || this._junctionEpoch !== hn.laneEpoch) {
            this._junctionStart = 0;
            this._junctionEpoch = hn.laneEpoch;
        }
        if (hn.junctionTrigger && !this._junctionStart) this._junctionStart=now;
        const navSig = [
            hud.hudJunctionMode, hud.hudNavMode, hud.coverRejected,
            hudSlots, hud.hudLayoutProfile, hud.hudYieldReason, hud.hudLaneSource, hudJunction,
            hud.showHudMain, hud.showOwnHudNav, hud.turnCardReason, hud.mapHeld, hud.mapSlotLocked,
            hud.hostingState, hud.wazeStatus && hud.wazeStatus.state, hud.independentPanel, cv.capture,
            cv.oemLane && cv.oemLane.sequence, hn.laneEpoch, cv.laneHeld, hud.sportPaused, hud.phoneCallYield,
            hn.routeActive ? 1 : 0,
            hn.guide || '',
            hn.hasLanes ? 1 : 0,
            hn.junctionTrigger ? 1 : 0,
            cv.daemonAlive ? 1 : 0,
            cv.app || '',
            cv.side || '',
            cv.lane && cv.lane.active ? cv.lane.roi : '-',
            cv.junction && cv.junction.active ? cv.junction.roi : '-',
            cv.oemLane && cv.oemLane.active ? ('oem:' + cv.oemLane.laneCount) : '-',
            sum && sum.rightWidgetPage ? sum.rightWidgetPage : '-',
        ].join('|');

        if (mediaSourceChanged || navSig !== this._lastNavSig || (now - this._lastSnapMs >= 2000)) {
            this._lastNavSig = navSig;
            this._lastSnapMs = now;
            const mem = process.memoryUsage();
            this.recordEvent('snap', {
                spd: typeof t.speedKmh === 'number' ? Math.round(t.speedKmh) : null,
                stage: t.stage || null,
                gear: t.gear !== undefined ? t.gear : null,
                guide: hn.guide || null,
                route: Boolean(hn.routeActive),
                turnM: typeof hn.turnDistMeters === 'number' ? hn.turnDistMeters : null,
                jTrig: Boolean(hn.junctionTrigger),
                hasLanes: Boolean(hn.hasLanes),
                hudSlots, mediaSourceChanged, hudJunction,
                hudNavMode:hud.hudNavMode, hudLaneRect:hud.hudLaneRect,
                junctionMode:hud.hudJunctionMode, cidCandidate:!!(cv.junction && cv.junction.active),
                coverRejected:hud.coverRejected, junctionElapsedMs:this._junctionStart ? now-this._junctionStart : null,
                junctionSubmitted:!!hud.junctionSubmitted, laneRangeValid:!!hn.laneRange,
                hudProfile: hud.hudLayoutProfile || null,
                hudYield: hud.hudYieldReason || '',
                hudLane: hud.hudLaneSource || null,
                hudMain: Boolean(hud.showHudMain),
                hudNav: Boolean(hud.showOwnHudNav),
                cidAlive: Boolean(cv.daemonAlive),
                cidFrames: cv.frames || 0,
                capture: cv.capture, needLane: cv.needLane, needJunc: cv.needJunction,
                cardBox: cv.detected && cv.detected.card,
                independentPanel: hud.independentPanel, hostReason: hud.hostingReason,
                mapReason: hud.wazeStatus && hud.wazeStatus.reason,
                app: cv.app || 'unknown',
                side: cv.side || 'unknown',
                laneRoi: cv.lane && cv.lane.active ? cv.lane.roi : null,
                juncRoi: cv.junction && cv.junction.active ? (cv.junction.roi || 'unknown') : null,
                screenOwner: cv.screenOwner, captureStats: cv.captureStats,
                laneHeld: cv.laneHeld || undefined, laneGrid: hud.laneGrid || undefined,
                laneEpoch: hn.laneEpoch, sportPaused: hud.sportPaused,
                imagePoolKB: cv.imagePoolKB, callYield: hud.phoneCallYield,
                oem: cv.oemLane || null,
                err: cv.lastError || '',
                rw: sum ? sum.rightWidgetPage : 'off',
                peakDetail: mem.rss >= 175 * 1048576 ? Object.assign(perfSampler.resident() || {}, {
                    heapTotalMB: Math.round(mem.heapTotal / 1048576),
                    packets: hud.imageStats,
                    layerKB: hud.layerKB,
                    marquee: hud.marqueeStats,
                    coverPeakKB: this._coverPeakKB || 0,
                    mpRawCoverKB: Math.round(((t.media && t.media.mpRawCoverBytes) || 0) / 1024),
                }) : undefined,
                rssMB: Math.round(mem.rss / 1048576), heapMB: Math.round(mem.heapUsed / 1048576),
                externalMB: Math.round((mem.external || 0) / 1048576),
                coverKB: Math.round((t.media && t.media.coverCacheBytes || 0) / 1024),
                host: hud.hostingState, mapState: hud.wazeStatus && hud.wazeStatus.state,
                mapVisible: hud.mapVisible, mapHeld: hud.mapHeld, locked: hud.mapSlotLocked,
                card: hud.turnCardReason, font: hud.fontSource,
            }, now);
        }

        // Capture visual thumbnail PNGs every ~4s while CID vision is active
        if (cv.daemonAlive && (now - this._lastFrameMs >= 4000)) {
            this._captureThumbnails(cv, now);
        }

        if (now - this._lastFlushMs >= 2000) {
            this.flush(now);
        }
    }

    _captureThumbnails(cv, now) {
        this._lastFrameMs = now;
        const t0 = Date.now();
        const rssBefore = Math.round(process.memoryUsage().rss / 1048576);
        let cidBytes = 0, laneBytes = 0, juncBytes = 0;
        try {
            const pPath = path.join(this.shmDir, 'cid_preview.rgb');
            if (!fs.existsSync(pPath)) return;
            const st = fs.statSync(pPath);
            if (st.mtimeMs === this._lastPreviewMtime || st.size !== 640 * 240 * 3) return;
            this._lastPreviewMtime = st.mtimeMs;
            ensureDir(this.framesDir);

            const stamp = String(now) + '_' + this.session;
            if (!this._preview) this._preview = Buffer.allocUnsafe(st.size);
            const rgb = this._preview;
            const fd = fs.openSync(pPath, 'r');
            try {
                if (fs.readSync(fd, rgb, 0, rgb.length, 0) !== rgb.length) return;
            } finally { fs.closeSync(fd); }
            const png = encodeRgb24HalfSizePng(rgb, 640, 240);
            if (png) {
                cidBytes = png.length;
                fs.writeFileSync(path.join(this.framesDir, 'cid_' + stamp + '.png'), png);
                this.framesWritten++;
            }
            if (cv && cv.junction && cv.junction.active && Buffer.isBuffer(cv.junction.rgba)) {
                const jPng = encodeRgbaPng(cv.junction.rgba, cv.junction.w, cv.junction.h);
                if (jPng) {
                    juncBytes = jPng.length;
                    fs.writeFileSync(path.join(this.framesDir, 'junc_' + stamp + '.png'), jPng);
                }
            }
            if (cv && cv.lane && cv.lane.active && Buffer.isBuffer(cv.lane.rgba)) {
                const lPng = encodeRgbaPng(cv.lane.rgba, cv.lane.w, cv.lane.h);
                if (lPng) {
                    laneBytes = lPng.length;
                    fs.writeFileSync(path.join(this.framesDir, 'lane_' + stamp + '.png'), lPng);
                }
            }
            const rssAfter = Math.round(process.memoryUsage().rss / 1048576);
            this._lastThumbDiag = {
                ms: Date.now() - t0,
                rssBeforeMB: rssBefore,
                rssAfterMB: rssAfter,
                rssDeltaMB: rssAfter - rssBefore,
                cidBytes,
                laneBytes,
                juncBytes,
            };

            // Prune oldest frames so disk use stays bounded
            for (const pfx of ['cid_', 'junc_', 'lane_']) {
                const list = fs.readdirSync(this.framesDir).filter((n) => n.indexOf(pfx) === 0).sort();
                while (list.length > MAX_FRAME_SETS) {
                    const old = list.shift();
                    try { fs.unlinkSync(path.join(this.framesDir, old)); } catch (e) { /* ignore */ }
                }
            }
        } catch (e) { /* non-fatal thumbnail capture */ }
    }

    flush(nowMs) {
        if (!this._queue.length) return;
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        this._lastFlushMs = now;
        const lines = this._queue.splice(0, this._queue.length);
        try {
            if (fs.existsSync(this.tracePath)) {
                const st = fs.statSync(this.tracePath);
                if (st.size >= MAX_TRACE_BYTES) {
                    try { fs.renameSync(this.tracePath, this.tracePath + '.1'); } catch (e) { /* ignore */ }
                }
            }
            fs.appendFileSync(this.tracePath, lines.join('\n') + '\n', 'utf8');
            this.eventsWritten += lines.length;
            this._hasTraceCache = true;
            this._hasTraceCheckedAt = now;
        } catch (e) { /* ignore write failure */ }
    }

    prepareSnapshot(info) {
        ensureDir(this.diagDir);
        try {
            const payload = JSON.stringify(info || {}, (k, v) => {
                if (Buffer.isBuffer(v)) return '[Binary ' + v.length + 'B]';
                if (ArrayBuffer.isView(v)) return '[Binary ' + v.byteLength + 'B]';
                if (v && typeof v === 'object' && v.type === 'Buffer' && Array.isArray(v.data)) {
                    return '[Binary ' + v.data.length + 'B]';
                }
                return v;
            }, 2) + '\n';
            fs.writeFileSync(path.join(this.diagDir, 'app_snapshot.json'), payload, 'utf8');
        } catch (e) { /* ignore */ }

        if (this.dataDir) {
            const stageCopies = [
                ['id7_cockpit_plus.log', 'id7_cockpit_plus.log'],
                ['id7_cockpit_plus.log.1', 'id7_cockpit_plus.log.1'],
                ['settings.json', 'app_settings.json'],
                ['driver_profiles.json', 'driver_profiles.json'],
            ];
            for (let i = 0; i < stageCopies.length; i++) {
                const src = path.join(this.dataDir, stageCopies[i][0]);
                const dst = path.join(this.diagDir, stageCopies[i][1]);
                try {
                    if (!fs.existsSync(src)) continue;
                    const st = fs.statSync(src);
                    if (!st.isFile()) continue;
                    const maxBytes = 512 * 1024;
                    if (st.size <= maxBytes) {
                        fs.writeFileSync(dst, fs.readFileSync(src, 'utf8'), 'utf8');
                    } else {
                        const fd = fs.openSync(src, 'r');
                        try {
                            const tail = Buffer.allocUnsafe(maxBytes);
                            fs.readSync(fd, tail, 0, maxBytes, st.size - maxBytes);
                            fs.writeFileSync(dst, tail.toString('utf8'), 'utf8');
                        } finally {
                            fs.closeSync(fd);
                        }
                    }
                } catch (e) { /* ignore unreadable app file */ }
            }
        }
        this._stageBreadcrumbForExport();
    }

    requestExport(snapshotInfo, onUpdate) {
        if (this._exportState.busy) return Promise.resolve(this._exportState);
        this._disconnectExport();
        this.flush(Date.now());
        this.prepareSnapshot(snapshotInfo);
        this._exportState.busy = true;
        this._exportState.error = '';
        if (typeof onUpdate === 'function') onUpdate(this._exportState);

        return new Promise((resolve) => {
            let done = false;
            let sawExportStart = false;
            const finish = (st) => {
                if (done) return;
                done = true;
                this._cancelExport = null;
                resolve(st);
            };
            try {
                const sock = this._sock = net.createConnection(this.logsSock);
                sock.on('close', () => {
                    if (this._sock !== sock) return;
                    this._sock=null;
                    clearTimeout(timer);
                    this._applyRemoteState({error:this._exportState.error || (done ? '' : 'disconnected')});
                    finish(this._exportState);
                    if (typeof onUpdate==='function') onUpdate(this._exportState);
                });
                let buf = '';
                const timer = setTimeout(() => {
                    try { sock.destroy(); } catch (e) { /* ignore */ }
                    if (this._exportState.busy) {
                        this._exportState.busy = false;
                        this._exportState.error = 'timeout';
                    }
                    if (typeof onUpdate === 'function') onUpdate(this._exportState);
                    finish(this._exportState);
                }, 40000);

                this._cancelExport = () => {
                    clearTimeout(timer);
                    sock.destroy();
                    finish(this._exportState);
                };
                sock.on('connect', () => {
                    if (done) return;
                    const tel = snapshotInfo && snapshotInfo.telemetry ? snapshotInfo.telemetry : null;
                    const rawOffset = tel && typeof tel.localClockOffsetMin === 'number'
                        ? tel.localClockOffsetMin
                        : (tel && typeof tel.carClockOffsetMin === 'number' ? tel.carClockOffsetMin : null);
                    const clockOffsetMin = (typeof rawOffset === 'number' && isFinite(rawOffset))
                        ? Math.round(rawOffset) : null;
                    const version = (snapshotInfo && snapshotInfo.version) ? String(snapshotInfo.version) : '';
                    sock.write(JSON.stringify({
                        cmd: 'export',
                        durationSec: this._durationSec,
                        clockOffsetMin,
                        version,
                    }) + '\n');
                });
                sock.on('data', (chunk) => {
                    if (this._sock!==sock) return;
                    buf += chunk.toString('utf8');
                    let nl;
                    while ((nl = buf.indexOf('\n')) >= 0) {
                        const line = buf.slice(0, nl).trim();
                        buf = buf.slice(nl + 1);
                        if (!line) continue;
                        try {
                            const msg = JSON.parse(line);
                            if (msg && msg.ev === 'state') {
                                if (msg.reason === 'connect') continue;
                                if (done) {
                                    if (msg.reason==='stopped') sock.destroy();
                                    continue;
                                }
                                if (msg.saving || msg.reason === 'export_start') {
                                    sawExportStart = true;
                                    this._applyRemoteState(msg);
                                    if (typeof onUpdate === 'function') onUpdate(this._exportState);
                                    continue;
                                }
                                if (msg.reason === 'export_done' || sawExportStart) {
                                    this._applyRemoteState(msg);
                                    clearTimeout(timer);
                                    // Keep one idle subscription so a phone-side stop or TTL
                                    // immediately hides the code. Repacking replaces it.
                                    if (!this._exportState.active) sock.end();
                                    if (typeof onUpdate === 'function') onUpdate(this._exportState);
                                    finish(this._exportState);
                                }
                            }
                        } catch (e) { /* ignore malformed line */ }
                    }
                });
                sock.on('error', (err) => {
                    if (done) return;
                    clearTimeout(timer);
                    this._exportState.busy = false;
                    this._exportState.error = (err && err.code) ? String(err.code) : 'sock_error';
                    if (typeof onUpdate === 'function') onUpdate(this._exportState);
                    finish(this._exportState);
                });
            } catch (e) {
                this._exportState.busy = false;
                this._exportState.error = String((e && e.message) || e);
                if (typeof onUpdate === 'function') onUpdate(this._exportState);
                finish(this._exportState);
            }
        });
    }

    _disconnectExport() {
        if (this._cancelExport) this._cancelExport();
        if (this._sock) this._sock.destroy();
        this._sock=null;
    }

    stopExportServer() {
        this._disconnectExport();
        this._exportState.busy = false;
        this._exportState.active = false;
        this._exportState.error = '';
        this._exportState.url = '';
        this._exportState.qrPng = null;
        this._exportState.expiresAt = 0;
        try {
            const sock = net.createConnection(this.logsSock);
            sock.on('connect', () => {
                sock.write(JSON.stringify({ cmd: 'stop' }) + '\n');
                setTimeout(() => { try { sock.end(); } catch (e) { /* ignore */ } }, 100);
            });
            sock.on('error', () => { /* ignore */ });
        } catch (e) { /* ignore */ }
    }

    _applyRemoteState(msg) {
        const url = typeof msg.url === 'string' ? msg.url : '';
        const prevUrl = this._exportState.url;
        this._exportState.busy = Boolean(msg.saving);
        this._exportState.active = Boolean(url);
        this._exportState.url = url;
        this._exportState.error = msg.error ? String(msg.error) : '';
        this._exportState.archiveName = msg.saved ? String(msg.saved) : '';
        this._exportState.archiveSize = typeof msg.savedSize === 'number' ? msg.savedSize : 0;
        this._exportState.expiresAt = typeof msg.expiresAt === 'number' ? msg.expiresAt : 0;
        this._exportState.localTime = msg.localTime ? String(msg.localTime) : '';
        this._exportState.durationSec = typeof msg.durationSec === 'number' ? msg.durationSec : 0;
        this._exportState.version = msg.version ? String(msg.version) : '';
        if (url && url !== prevUrl) {
            this._exportState.qrPng = renderQrPng(url, { size: 280 });
        } else if (!url) {
            this._exportState.qrPng = null;
        }
    }

    recordShutdownSnapshot(summary, mediaTracker, nowMs, reason) {
        if (!this.active) return false;
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const mem = process.memoryUsage();
        const sum = summary || {};
        const safeReason = (typeof reason === 'string' && /^[A-Za-z0-9_.:-]{1,48}$/.test(reason)) ? reason : undefined;
        const coverCacheBytes = (mediaTracker && Array.isArray(mediaTracker.coverCache))
            ? mediaTracker.coverCache.reduce((n, c) => n + (c && c.cover && c.cover.d ? c.cover.d.byteLength : 0), 0)
            : 0;
        const mpRawCoverBytes = (mediaTracker && typeof mediaTracker._mpRawCoverBytes === 'function')
            ? mediaTracker._mpRawCoverBytes()
            : 0;
        this.recordEvent('shutdown', {
            reason: safeReason,
            rssMB: Math.round(mem.rss / 1048576),
            heapMB: Math.round(mem.heapUsed / 1048576),
            heapTotalMB: Math.round(mem.heapTotal / 1048576),
            externalMB: Math.round((mem.external || 0) / 1048576),
            uploadKB: sum.uploadKB || 0,
            layerKB: sum.layerKB || undefined,
            marquee: sum.marqueeStats || undefined,
            packets: sum.imageStats || undefined,
            rwDiag: sum.rwDiag || undefined,
            coverCacheKB: Math.round(coverCacheBytes / 1024),
            coverPeakKB: this._coverPeakKB || 0,
            mpRawCoverKB: Math.round(mpRawCoverBytes / 1024),
        }, now);
        this.flush(now);
        this._updateBreadcrumb('shutdown', 'shutdown', now, true);
        this._snapshotPreCrashFrames(this.session);
        return true;
    }

    shutdown() {
        if (this.active) this._snapshotPreCrashFrames(this.session);
        this.stop('shutdown', Date.now());
        if (this._exportState.active || this._exportState.busy) {
            this.stopExportServer();
        }
    }
}

module.exports = {
    DiagRecorder,
    encodeRgb24HalfSizePng,
    encodeRgbaPng,
    DEFAULT_TRACE_PATH,
    DEFAULT_FRAMES_DIR,
    DEFAULT_DIAG_DIR,
    DEFAULT_LOGS_SOCK,
};
