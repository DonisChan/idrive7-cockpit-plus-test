// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Hyperionism (ID7 Cockpit+ Contributors)

#include "vision_core.h"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>

namespace cockpit_vision {

namespace {

struct RectPx {
    int x0, y0, x1, y1;
    int w() const { return x1 > x0 ? x1 - x0 : 0; }
    int h() const { return y1 > y0 ? y1 - y0 : 0; }
};

inline void readRgb(const uint8_t *frame, uint32_t fw, PixelFormat fmt,
                    int x, int y, uint8_t &r, uint8_t &g, uint8_t &b) {
    if (fmt == PixelFormat::RGB24) {
        const size_t o = ((size_t)y * fw + (size_t)x) * 3;
        r = frame[o];
        g = frame[o + 1];
        b = frame[o + 2];
    } else {
        const size_t o = ((size_t)y * fw + (size_t)x) * 4;
        b = frame[o];
        g = frame[o + 1];
        r = frame[o + 2];
    }
}

inline int lumaOf(uint8_t r, uint8_t g, uint8_t b) {
    return (77 * (int)r + 150 * (int)g + 29 * (int)b) >> 8;
}

inline int chromaOf(uint8_t r, uint8_t g, uint8_t b) {
    const int mx = std::max(r, std::max(g, b));
    const int mn = std::min(r, std::min(g, b));
    return mx - mn;
}

inline int colorDistL1(uint8_t r1, uint8_t g1, uint8_t b1,
                       uint8_t r2, uint8_t g2, uint8_t b2) {
    return std::abs((int)r1 - (int)r2) + std::abs((int)g1 - (int)g2) + std::abs((int)b1 - (int)b2);
}

inline bool isGoogleMapsTeal(uint8_t r, uint8_t g, uint8_t b) {
    // Google Maps CarPlay header (day & night identical: RGB(0..1, 96..99, 98..99); sub-bar RGB(0..1, 63..70, 66..70))
    return r <= 24 && g >= 58 && g <= 120 && b >= 58 && b <= 120 &&
           ((int)g - (int)r >= 44) && ((int)b - (int)r >= 44) &&
           std::abs((int)g - (int)b) <= 22;
}

inline bool isBaiduExpresswayGreen(uint8_t r, uint8_t g, uint8_t b) {
    // Baidu expressway/ramp green header (clearly separated from Google Maps teal where |g - b| <= 22)
    return r <= 70 && g >= 115 && g <= 215 && b <= 135 &&
           ((int)g - (int)r >= 55) && ((int)g - (int)b >= 28);
}

bool hasCarplayDock(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt, int side) {
    if (!frame || fw < 320 || fh < 180 || (side != 1 && side != 2)) return false;
    const int dx0 = (side == 1) ? 2 : (int)(fw * 0.928f);
    const int dx1 = (side == 1) ? (int)(fw * 0.072f) : ((int)fw - 2);
    if (dx1 <= dx0 + 4) return false;
    int lumSum = 0, brightPx = 0, tot = 0;
    for (int y = (int)(fh * 0.06f); y < (int)(fh * 0.94f); y += 8) {
        for (int x = dx0; x < dx1; x += 6) {
            uint8_t r, g, b;
            readRgb(frame, fw, fmt, x, y, r, g, b);
            const int l = lumaOf(r, g, b);
            lumSum += l;
            if (l >= 145) brightPx++;
            tot++;
        }
    }
    if (tot < 20) return false;
    const float meanLum = (float)lumSum / (float)tot;
    const float brightRatio = (float)brightPx / (float)tot;
    if (brightRatio >= 0.04f || meanLum >= 125.0f) return true;

    // Dark-mode CarPlay dock check: verify distinct vertical border separation at narrow (7.5%) or wide (14%) dock edge
    const int edgeXs[2] = {
        (side == 1) ? (int)(fw * 0.075f) : (int)(fw * 0.925f),
        (side == 1) ? (int)(fw * 0.140f) : (int)(fw * 0.860f),
    };
    float bestEdge = 0.0f;
    for (int e = 0; e < 2; e++) {
        const int ex = edgeXs[e];
        if (ex - 5 < 0 || ex + 5 >= (int)fw) continue;
        int hits = 0, samples = 0;
        for (int y = (int)(fh * 0.10f); y < (int)(fh * 0.90f); y += 10) {
            uint8_t rA, gA, bA, rB, gB, bB;
            readRgb(frame, fw, fmt, ex - 5, y, rA, gA, bA);
            readRgb(frame, fw, fmt, ex + 5, y, rB, gB, bB);
            if (colorDistL1(rA, gA, bA, rB, gB, bB) >= 24) hits++;
            samples++;
        }
        const float ratio = samples > 0 ? (float)hits / (float)samples : 0.0f;
        if (ratio > bestEdge) bestEdge = ratio;
    }
    return meanLum >= 32.0f && bestEdge >= 0.45f;
}

inline bool isJunctionDiagramColor(uint8_t r, uint8_t g, uint8_t b) {
    // Reject daylight pastel parks (R~173) and pastel water (R~170) by requiring R < 145.
    // Accepts both daylight grass-green AND nighttime bright/dark teal/cyan junction diagrams.
    return r < 145 && (
        ((int)g > 95 && (int)g > (int)r + 15 && (int)g > (int)b + 8) ||
        ((int)b > 95 && (int)b > (int)r + 20 && (int)g > (int)r + 15)
    );
}

inline bool isDeepJunctionAccent(uint8_t r, uint8_t g, uint8_t b) {
    return isJunctionDiagramColor(r, g, b);
}

inline bool isSchematicArrowAccent(uint8_t r, uint8_t g, uint8_t b) {
    // Bright yellow route arrow (R>190, G>155, B<105) or crisp white lane border (luma>215)
    return (r > 190 && g > 155 && b < 105) || (r > 215 && g > 215 && b > 215);
}

inline bool isNightBlueGuideAccent(uint8_t r, uint8_t g, uint8_t b) {
    // Glowing blue elevated-road / overpass guidance ribbon in nighttime 3D diagrams
    return b >= 145 && ((int)b - (int)r >= 70) && ((int)b - (int)g >= 20) && r <= 115;
}

inline RoiPct mirrorRoiX(const RoiPct &roi) {
    return {std::max(0.0f, 100.0f - roi.x - roi.w), roi.y, roi.w, roi.h};
}

RectPx roiToPx(const RoiPct &roi, uint32_t fw, uint32_t fh) {
    const float rx = std::max(0.0f, std::min(100.0f, roi.x));
    const float ry = std::max(0.0f, std::min(100.0f, roi.y));
    const float rw = std::max(0.0f, std::min(100.0f - rx, roi.w));
    const float rh = std::max(0.0f, std::min(100.0f - ry, roi.h));
    RectPx p;
    p.x0 = std::max(0, std::min((int)fw - 1, (int)std::lround(rx * (float)fw / 100.0f)));
    p.y0 = std::max(0, std::min((int)fh - 1, (int)std::lround(ry * (float)fh / 100.0f)));
    p.x1 = std::max(p.x0, std::min((int)fw, (int)std::lround((rx + rw) * (float)fw / 100.0f)));
    p.y1 = std::max(p.y0, std::min((int)fh, (int)std::lround((ry + rh) * (float)fh / 100.0f)));
    return p;
}

void bilinearScaleRgba(const uint8_t *src, int sw, int sh,
                       int dw, int dh, std::vector<uint8_t> *dst,
                       size_t stride = 0, int channels = 4, bool bgra = false) {
    const bool opaque = stride != 0;
    if (!stride) stride = size_t(sw) * 4;
    dst->assign((size_t)dw * (size_t)dh * 4, 0);
    if (sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0) return;
    const float sxScale = (float)sw / (float)dw;
    const float syScale = (float)sh / (float)dh;
    for (int dy = 0; dy < dh; dy++) {
        const float fy = (dy + 0.5f) * syScale - 0.5f;
        const int y0 = std::max(0, std::min(sh - 1, (int)std::floor(fy)));
        const int y1 = std::min(sh - 1, y0 + 1);
        const float wy = std::max(0.0f, std::min(1.0f, fy - (float)y0));
        for (int dx = 0; dx < dw; dx++) {
            const float fx = (dx + 0.5f) * sxScale - 0.5f;
            const int x0 = std::max(0, std::min(sw - 1, (int)std::floor(fx)));
            const int x1 = std::min(sw - 1, x0 + 1);
            const float wx = std::max(0.0f, std::min(1.0f, fx - (float)x0));
            const size_t o00 = y0*stride + x0*channels;
            const size_t o10 = y0*stride + x1*channels;
            const size_t o01 = y1*stride + x0*channels;
            const size_t o11 = y1*stride + x1*channels;
            const size_t od = ((size_t)dy * dw + dx) * 4;
            if (opaque) (*dst)[od+3] = 255;
            for (int k=0; k<(opaque ? 3 : 4); ++k) {
                const int c = bgra ? 2-k : k;
                const float top = src[o00 + c] * (1.0f - wx) + src[o10 + c] * wx;
                const float bot = src[o01 + c] * (1.0f - wx) + src[o11 + c] * wx;
                const int v = (int)std::lround(top * (1.0f - wy) + bot * wy);
                (*dst)[od + k] = (uint8_t)std::max(0, std::min(255, v));
            }
        }
    }
}

bool hasBlueMapBadge(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt,
                     int x0, int y0, int w, int h) {
    if (x0 < 0 || y0 < 0 || x0 + w > (int)fw || y0 + h > (int)fh) return false;
    int blueHits = 0, brightHits = 0, total = 0;
    for (int y = y0; y < y0 + h; y += 2) {
        for (int x = x0; x < x0 + w; x += 2) {
            uint8_t r, g, b;
            readRgb(frame, fw, fmt, x, y, r, g, b);
            if ((int)b > (int)r + 24 && (int)g > (int)r + 12 && r < 145) blueHits++;
            if (std::min(r, std::min(g, b)) > 160 && chromaOf(r, g, b) < 58) brightHits++;
            total++;
        }
    }
    if (total < 16) return false;
    return ((float)blueHits / (float)total > 0.14f) && ((float)brightHits / (float)total > 0.10f);
}

// Preserve physical columns before removing labels and separators from the HUD.
struct LaneColumns {
    std::vector<int> separators, arrows, labels;
    struct Glyph { int x, w; };
    std::vector<Glyph> glyphs;
    std::vector<uint8_t> display;
    // Keep the source strip out of direction classification and brightness
    // voting. Only commit it when restore() validates every cell boundary.
    void isolate(ImageRgba &image, int cropX, int cropW) {
        if (glyphs.empty() || separators.size() < 2) return;
        display = image.rgba; // bounded by the existing 264 x 64 cutout
        for (auto &g : glyphs) {
            int left = (g.x - cropX) * image.w / cropW;
            int right = ((g.x + g.w - cropX) * image.w + cropW - 1) / cropW;
            g.x = left;
            g.w = right - left;
            for (unsigned y = 0; y < image.h; ++y) {
                auto start = image.rgba.begin() + (y * image.w + left) * 4;
                std::fill(start, start + g.w * 4, 0);
            }
        }
    }
    bool restore(std::vector<ParsedLane> &lanes) const {
        if (lanes.size() != arrows.size() || arrows.empty()) return false;
        for (size_t i = 0; i < lanes.size(); ++i) {
            if (!lanes[i].follows.empty() || !lanes[i].others.empty()) continue;
            // An unreadable glyph only counts when enclosed by two reliable dividers.
            auto right = std::upper_bound(separators.begin(), separators.end(), arrows[i]);
            if (right == separators.begin() || right == separators.end() ||
                *right - *(right-1) > height * 1.32f) return false;
        }
        if (separators.empty()) return labels.empty();
        if (!labels.empty() && (labels.front() < separators.front() || labels.back() > separators.back()))
            return false;
        std::vector<ParsedLane> row;
        size_t arrow = 0, label = 0;
        for (size_t i = 0; i < separators.size(); ++i) {
            const int right = separators[i];
            const size_t first = arrow;
            while (arrow < arrows.size() && arrows[arrow] < right) row.push_back(lanes[arrow++]);
            if (!i) continue;
            const int width = right - separators[i-1];
            const size_t startLabel = label;
            while (label < labels.size() && labels[label] < right) ++label;
            if (arrow == first) {
                // Adjacent Amap "未划线" cells each carry their own left/right dashed dividers,
                // leaving a narrow empty inter-box gap with no arrow and no label. Skip that gap.
                if (label == startLabel && width < height * 0.45f) continue;
                // Two adjacent dashed boundaries at one lane pitch are positive
                // evidence for one lane, even if its contents have no arrow.
                if (width < height * 0.45f || width > height * 1.32f) return false;
                if (label > startLabel + 1) return false;
                row.emplace_back(); // NONE, no highlighted or other directions
                if (label != startLabel && !display.empty()) {
                    row.back().glyphX = glyphs[startLabel].x;
                    row.back().glyphW = glyphs[startLabel].w;
                }
            } else if (label != startLabel || width < (arrow-first)*height*0.45f ||
                       width > (arrow-first)*height*1.55f) return false;
        }
        while (arrow < lanes.size()) row.push_back(lanes[arrow++]);
        if (row.size() > 8) return false;
        lanes.swap(row);
        return true;
    }
    int height = 0;
};

bool tryExtractLaneRoi(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt,
                       const RoiPct &roi, ImageRgba *out, bool *isDarkCardOut, RoiPct *boxOut = nullptr,
                       const CardBox *refCard = nullptr, bool requireCardBgMatch = false, bool dashboard = false,
                       LaneColumns *columns = nullptr, LaneResult *diag = nullptr,
                       int dashPolarityOverride = 0, int *bgLumaOut = nullptr) {
    const RectPx r = roiToPx(roi, fw, fh);
    const int rw = r.w();
    const int rh = r.h();
    if (rw < 32 || rh < 20) return false;

    // 1. Sample 2px-inset perimeter pixels to establish card background color & uniformity
    //    (avoids 1-2px cyan junction seams or rounded bottom corners falsely failing uniformity)
    const int px0 = (rw >= 36) ? (r.x0 + 2) : r.x0;
    const int px1 = (rw >= 36) ? (r.x1 - 3) : (r.x1 - 1);
    const int py0 = (rh >= 24) ? (r.y0 + 2) : r.y0;
    const int py1 = (rh >= 24) ? (r.y1 - 3) : (r.y1 - 1);
    std::vector<int> br, bg, bb;
    br.reserve((size_t)(rw + rh) * 2);
    bg.reserve((size_t)(rw + rh) * 2);
    bb.reserve((size_t)(rw + rh) * 2);
    for (int x = px0; x <= px1; x += 2) {
        uint8_t cR, cG, cB;
        readRgb(frame, fw, fmt, x, py0, cR, cG, cB);
        br.push_back(cR); bg.push_back(cG); bb.push_back(cB);
        readRgb(frame, fw, fmt, x, py1, cR, cG, cB);
        br.push_back(cR); bg.push_back(cG); bb.push_back(cB);
    }
    for (int y = py0 + 1; y < py1; y += 2) {
        uint8_t cR, cG, cB;
        readRgb(frame, fw, fmt, px0, y, cR, cG, cB);
        br.push_back(cR); bg.push_back(cG); bb.push_back(cB);
        readRgb(frame, fw, fmt, px1, y, cR, cG, cB);
        br.push_back(cR); bg.push_back(cG); bb.push_back(cB);
    }
    if (br.size() < 16) return false;
    std::sort(br.begin(), br.end());
    std::sort(bg.begin(), bg.end());
    std::sort(bb.begin(), bb.end());
    const uint8_t medR = (uint8_t)br[br.size() / 2];
    const uint8_t medG = (uint8_t)bg[bg.size() / 2];
    const uint8_t medB = (uint8_t)bb[bb.size() / 2];
    const int bgLuma = lumaOf(medR, medG, medB);
    if (bgLumaOut) *bgLumaOut = bgLuma;

    // Support Amap deep navy (<28), Baidu charcoal (<=58), daylight light cards (>=176),
    // and both dark & daytime light CarPlay Dashboard split-screen cards.
    const bool isLightCard = dashboard
        ? ((dashPolarityOverride < 0) || (dashPolarityOverride == 0 && bgLuma >= 145))
        : (bgLuma >= 176);
    const bool isDarkCard = dashboard ? !isLightCard : (bgLuma <= 62);
    if (!isDarkCard && !isLightCard) return false;
    if (requireCardBgMatch && refCard && refCard->valid) {
        if (colorDistL1(medR, medG, medB, refCard->bgR, refCard->bgG, refCard->bgB) > 42) return false;
    }
    if (isDarkCardOut) *isDarkCardOut = isDarkCard;

    int perimMatch = 0;
    for (size_t i = 0; i < br.size(); i++) {
        if (colorDistL1((uint8_t)br[i], (uint8_t)bg[i], (uint8_t)bb[i], medR, medG, medB) <= 38)
            perimMatch++;
    }
    if (diag) {
        diag->backgroundPct = int(100 * perimMatch / br.size());
        diag->detail = "perimeter";
    }
    if (!dashboard && (float)perimMatch / br.size() < 0.58f) return false;
    if (diag) diag->detail = "card_edge";

    // 2. Top-down row median check: stop scanning if we cross >=4 consecutive rows outside card
    //    (prevents bleeding across card bottom seam into CarPlay media/lyric tiles!)
    int validRows = rh;
    int offStreak = 0;
    std::vector<int> rowLumas;
    rowLumas.reserve((size_t)(rw / 3 + 2));
    for (int y = 0; y < rh; y++) {
        rowLumas.clear();
        for (int x = 0; x < rw; x += 3) {
            uint8_t cR, cG, cB;
            readRgb(frame, fw, fmt, r.x0 + x, r.y0 + y, cR, cG, cB);
            rowLumas.push_back(lumaOf(cR, cG, cB));
        }
        std::sort(rowLumas.begin(), rowLumas.end());
        const int rowMed = rowLumas[rowLumas.size() / 2];
        const bool leftCard = std::abs(rowMed - bgLuma) > 34;
        if (leftCard) {
            offStreak++;
            if (offStreak >= 4) {
                validRows = std::max(0, y - offStreak + 1);
                break;
            }
        } else {
            offStreak = 0;
        }
    }
    if (validRows < 18) return false;

    // 3. Build foreground distance map with polarity-aware tolerance (preserving daylight gray arrows)
    // A translucent Dashboard can have a different wallpaper tint at each end.
    // Estimate the background luminance AND RGB in each column, ignoring narrow stems.
    std::vector<int> local, localR, localG, localB;
    if (dashboard) {
        if (diag) diag->detail = "dashboard_texture";
        struct ColSample { int l; uint8_t r, g, b; };
        std::vector<ColSample> colSamples;
        colSamples.reserve((size_t)(validRows / 3 + 2));
        std::vector<int> refCol(rw), refR(rw), refG(rw), refB(rw);
        local.resize(rw);
        localR.resize(rw);
        localG.resize(rw);
        localB.resize(rw);
        int noisy = 0;
        for (int x = 0; x < rw; ++x) {
            colSamples.clear();
            for (int y = 0; y < validRows; y += 3) {
                uint8_t a,b,c;
                readRgb(frame,fw,fmt,r.x0+x,r.y0+y,a,b,c);
                const int lv = lumaOf(a,b,c);
                if (isLightCard ? (lv <= bgLuma + 45) : (lv >= bgLuma - 45))
                    colSamples.push_back({lv, a, b, c});
            }
            if (colSamples.empty()) {
                refCol[x] = bgLuma; refR[x] = medR; refG[x] = medG; refB[x] = medB;
                continue;
            }
            std::sort(colSamples.begin(), colSamples.end(),
                      [](const ColSample &p, const ColSample &q) { return p.l < q.l; });
            if (isLightCard) {
                const size_t idx = colSamples.size() * 5 / 6;
                refCol[x] = colSamples[idx].l;
                refR[x] = colSamples[idx].r;
                refG[x] = colSamples[idx].g;
                refB[x] = colSamples[idx].b;
                if (refCol[x] - colSamples[colSamples.size() / 3].l > 32) ++noisy;
            } else {
                const size_t idx = colSamples.size() / 6;
                refCol[x] = colSamples[idx].l;
                refR[x] = colSamples[idx].r;
                refG[x] = colSamples[idx].g;
                refB[x] = colSamples[idx].b;
                if (colSamples[colSamples.size() * 2 / 3].l - refCol[x] > 32) ++noisy;
            }
        }
        if (noisy * 2 > rw) return false;
        const int radius = std::max(5,rh*18/100);
        for (int x = 0; x < rw; ++x) {
            const int i0 = std::max(0, x - radius);
            const int i1 = std::min(rw, x + radius + 1);
            int best = i0;
            for (int k = i0 + 1; k < i1; ++k) {
                if (isLightCard ? (refCol[k] > refCol[best]) : (refCol[k] < refCol[best]))
                    best = k;
            }
            local[x] = refCol[best];
            localR[x] = refR[best];
            localG[x] = refG[best];
            localB[x] = refB[best];
        }
    }
    if (diag) diag->detail = "foreground";
    const int nPix = rw * validRows;
    std::vector<uint8_t> bgMask((size_t)nPix, 0);
    std::vector<uint8_t> distMap((size_t)nPix, 0);
    for (int y = 0; y < validRows; y++) {
        for (int x = 0; x < rw; x++) {
            uint8_t cR, cG, cB;
            readRgb(frame, fw, fmt, r.x0 + x, r.y0 + y, cR, cG, cB);
            int d;
            if (isLightCard) {
                // Daylight light card: arrows are darker than card median (gray arrow ~ -18..-45 luma)
                const int lumDrop = bgLuma - lumaOf(cR, cG, cB);
                const int l1 = colorDistL1(cR, cG, cB, medR, medG, medB);
                d = std::max(lumDrop * 2, l1 / 2);
            } else {
                d = colorDistL1(cR, cG, cB, medR, medG, medB);
            }
            // Dashboard glass takes its tint from the wallpaper. Ignore its
            // horizontal colour gradient but retain dim, non-recommended arrows.
            if (dashboard) {
                const int l = lumaOf(cR, cG, cB);
                d = std::max(0, isLightCard ? (local[x] - l) : (l - local[x])) * 3;
            }
            distMap[(size_t)y * rw + x] = (uint8_t)std::max(0, std::min(255, d));
        }
    }

    const int bgTol = isDarkCard ? 42 : 28;
    std::vector<int> q;
    q.reserve((size_t)nPix / 2);
    auto pushSeed = [&](int x, int y) {
        const int idx = y * rw + x;
        if (!bgMask[(size_t)idx] && distMap[(size_t)idx] <= bgTol) {
            bgMask[(size_t)idx] = 1;
            q.push_back(idx);
        }
    };
    for (int x = 0; x < rw; x++) {
        pushSeed(x, 0);
        pushSeed(x, validRows - 1);
    }
    for (int y = 1; y < validRows - 1; y++) {
        pushSeed(0, y);
        pushSeed(rw - 1, y);
    }

    size_t head = 0;
    while (head < q.size()) {
        const int idx = q[head++];
        const int x = idx % rw;
        const int y = idx / rw;
        const int dirs[4][2] = {{-1, 0}, {1, 0}, {0, -1}, {0, 1}};
        for (int k = 0; k < 4; k++) {
            const int nx = x + dirs[k][0];
            const int ny = y + dirs[k][1];
            if (nx < 0 || nx >= rw || ny < 0 || ny >= validRows) continue;
            const int nidx = ny * rw + nx;
            if (!bgMask[(size_t)nidx] && distMap[(size_t)nidx] <= bgTol) {
                bgMask[(size_t)nidx] = 1;
                q.push_back(nidx);
            }
        }
    }

    // 4. Glass-bar horizontal rim highlight filter:
    //    Skip thin 1-2px rows where foreground spans > 32% of ROI width (separator / rim highlight)
    std::vector<uint8_t> skipRow((size_t)validRows, 0);
    const int rimWidthThresh = (int)(rw * 0.32f);
    int fgRows = 0;
    int skippedFgRows = 0;
    for (int y = 0; y < validRows; y++) {
        int rowFg = 0, run = 0, longestRun = 0;
        for (int x = 0; x < rw; x++) {
            const size_t idx = (size_t)y * rw + x;
            if (!bgMask[idx] && distMap[idx] > bgTol) {
                ++rowFg;
                longestRun = std::max(longestRun, ++run);
            } else run = 0;
        }
        if (rowFg > 0) {
            fgRows++;
            if (longestRun > rimWidthThresh) {
                skipRow[(size_t)y] = 1;
                skippedFgRows++;
            }
        }
    }
    // Reject text/menu rows where horizontal strokes caused >= 30% of foreground rows to be stripped
    if (fgRows > 0 && (float)skippedFgRows / (float)fgRows >= 0.30f) return false;

    // 5. Find tight bounding box of foreground arrows + horizontal centering check (anti-lyric!)
    int minX = rw, minY = validRows, maxX = -1, maxY = -1;
    int fgCount = 0;
    int brightFgCount = 0, saturated = 0;
    const int strongThresh = isDarkCard ? 140 : 75;
    for (int y = 0; y < validRows; y++) {
        if (skipRow[(size_t)y]) continue;
        for (int x = 0; x < rw; x++) {
            const size_t idx = (size_t)y * rw + x;
            if (bgMask[idx] || distMap[idx] <= bgTol) continue;
            fgCount++;
            uint8_t red, green, blue;
            readRgb(frame, fw, fmt, r.x0+x, r.y0+y, red, green, blue);
            if (chromaOf(red,green,blue) > 100) ++saturated;
            if (distMap[idx] >= strongThresh) brightFgCount++;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }
    }

    const float fgRatio = (float)fgCount / (float)nPix;
    if (maxX <= minX || maxY <= minY) return false;
    // Allow 1-lane & 2-lane bars (single straight arrow is ~0.5% of ROI pixels!)
    if (fgRatio < 0.0025f || fgRatio > 0.55f) return false;
    if (saturated > fgCount / 6 || fgCount < 80 || brightFgCount < 20) return false;

    // Anti-lyric check: lane bars are centered inside the guidance card; reject left-aligned text/lyrics
    const float fgCenterX = 0.5f * (float)(minX + maxX);
    const float roiCenterX = 0.5f * (float)rw;
    const float maxCenterOffset = std::max(72.0f, (float)rw * 0.22f);
    if (std::fabs(fgCenterX - roiCenterX) > maxCenterOffset) return false;

    const int pad = 4;
    const int cx0 = std::max(0, minX - pad);
    const int cy0 = std::max(0, minY - pad);
    const int cx1 = std::min(rw, maxX + 1 + pad);
    const int cy1 = std::min(validRows, maxY + 1 + pad);
    const int cw = cx1 - cx0;
    const int ch = cy1 - cy0;
    if (cw < 10 || ch < 14) return false;
    if ((float)cw / (float)ch > 7.5f) return false;

    // 5b. Geometric arrow-vs-text whitelist: vertical-projection spans + per-span horizontal run complexity
    const int fgW = maxX - minX + 1;
    const int fgH = maxY - minY + 1;
    std::vector<int> colFg((size_t)fgW, 0);
    for (int y = minY; y <= maxY; y++) {
        if (skipRow[(size_t)y]) continue;
        for (int x = minX; x <= maxX; x++) {
            const size_t idx = (size_t)y * rw + x;
            if (!bgMask[idx] && distMap[idx] > bgTol) colFg[(size_t)(x - minX)]++;
        }
    }
    struct FgSpan { int x0, x1; };
    std::vector<FgSpan> fgSpans;
    int sStart = -1, sGap = 0;
    for (int x = 0; x < fgW; x++) {
        if (colFg[(size_t)x] >= 2) {
            if (sStart < 0) sStart = x;
            sGap = 0;
        } else if (sStart >= 0) {
            sGap++;
            if (sGap >= 3) {
                const int sx1 = x - sGap;
                if (sx1 >= sStart) fgSpans.push_back({minX + sStart, minX + sx1});
                sStart = -1;
                sGap = 0;
            }
        }
    }
    if (sStart >= 0) fgSpans.push_back({minX + sStart, minX + fgW - 1});
    if (diag) diag->detail = "arrow_shape";
    if (fgSpans.empty() || fgSpans.size() > 17) return false;

    if (columns) columns->height = fgH;
    std::vector<uint8_t> arrowCol(rw, 0);
    std::vector<int> trimY0((size_t)rw, 0);
    std::vector<int> trimY1((size_t)rw, rh - 1);
    int totalRuns = 0, validArrows = 0, anchors = 0, squareSpans = 0;
    int activeSpanRows = 0;
    const int minSpanH = std::max(8, (int)(fgH * 0.55f));
    for (size_t si = 0; si < fgSpans.size(); si++) {
        const int spanW = fgSpans[si].x1 - fgSpans[si].x0 + 1;
        // Gather per-row foreground counts so detached 1-2px specks or card-seam fragments
        // cannot blow up span height, inflate band counts, or break stem continuity.
        std::vector<int> rowCnt((size_t)(maxY - minY + 1), 0);
        int syMin = maxY + 1, syMax = -1;
        int bands = 0, inkRows = 0;
        for (int y = minY; y <= maxY; y++) {
            if (skipRow[(size_t)y]) continue;
            int cnt = 0;
            for (int x = fgSpans[si].x0; x <= fgSpans[si].x1; x++) {
                const size_t idx = (size_t)y * rw + x;
                if (!bgMask[idx] && distMap[idx] > bgTol) ++cnt;
            }
            rowCnt[(size_t)(y - minY)] = cnt;
            if (cnt > 0) {
                if (syMax < 0 || y > syMax + 1) ++bands;
                ++inkRows;
                if (y < syMin) syMin = y;
                if (y > syMax) syMax = y;
            }
        }
        // Dashed dividers are position evidence, never arrow pixels.
        int height = syMax - syMin + 1;
        const int width = spanW;
        const int center = (fgSpans[si].x0 + fgSpans[si].x1) / 2;
        if (width <= std::max(3, fgH / 8) && height >= fgH * 0.65f &&
            bands >= 3 && inkRows >= height * 0.28f && inkRows <= height * 0.86f) {
            if (columns) columns->separators.push_back(center);
            continue;
        }
        // If a span contains a dominant contiguous body (>= 55% of fgH, e.g. a real arrow
        // with detached 1px noise or seam pixels above/below), trim outliers before scoring.
        int bestB0 = -1, bestB1 = -1, curB0 = -1, curBlank = 0;
        for (int y = syMin; y <= syMax; ++y) {
            const bool active = rowCnt[(size_t)(y - minY)] >= 2;
            if (active) {
                if (curB0 < 0) curB0 = y;
                curBlank = 0;
            } else if (curB0 >= 0) {
                ++curBlank;
                if (curBlank >= 2) {
                    const int b1 = y - curBlank;
                    if (b1 - curB0 > bestB1 - bestB0) { bestB0 = curB0; bestB1 = b1; }
                    curB0 = -1; curBlank = 0;
                }
            }
        }
        if (curB0 >= 0) {
            const int b1 = syMax - curBlank;
            if (b1 - curB0 > bestB1 - bestB0) { bestB0 = curB0; bestB1 = b1; }
        }
        if (bestB0 >= 0 && (bestB1 - bestB0 + 1) >= (int)(fgH * 0.55f)) {
            syMin = bestB0;
            syMax = bestB1;
            height = syMax - syMin + 1;
            bands = 1;
            for (int x = fgSpans[si].x0; x <= fgSpans[si].x1; ++x) {
                trimY0[(size_t)x] = bestB0;
                trimY1[(size_t)x] = bestB1;
            }
        }
        // Measure the longest continuous vertical stroke anywhere inside [syMin, syMax]
        // (not strictly anchored at syMax, so a single bottom AA speck cannot break it).
        int longest = 0;
        for (int x = fgSpans[si].x0; x <= fgSpans[si].x1; ++x) {
            int run = 0;
            for (int y = syMin; y <= syMax; ++y) {
                const size_t idx = (size_t)y * rw + x;
                if (!bgMask[idx] && distMap[idx] > bgTol) {
                    ++run;
                    if (run > longest) longest = run;
                } else {
                    run = 0;
                }
            }
        }
        if (height < minSpanH || width < height * 0.20f || longest < height * 0.32f ||
            (bands >= 3 && width < height * 0.48f)) {
            if (columns && width >= 6 && height >= minSpanH) {
                columns->labels.push_back(center);
                columns->glyphs.push_back({fgSpans[si].x0, width});
            }
            continue;
        }
        std::fill(arrowCol.begin()+fgSpans[si].x0, arrowCol.begin()+fgSpans[si].x1+1, 1);
        if (columns) columns->arrows.push_back(center);
        ++validArrows;
        // Road names can contain long vertical strokes. Require an arrow
        // head over a narrow, single stem somewhere in the same row.
        int stemRows = 0, headWidth = 0;
        if (width >= height * 0.80f) ++squareSpans;
        for (int y = syMin; y <= syMax; y++) {
            if (skipRow[(size_t)y]) continue;
            int runs = 0, inkWidth = 0;
            bool inRun = false;
            for (int x = fgSpans[si].x0; x <= fgSpans[si].x1; x++) {
                const size_t idx = (size_t)y * rw + x;
                const bool on = (!bgMask[idx] && distMap[idx] > bgTol);
                if (on) ++inkWidth;
                if (on && !inRun) { runs++; inRun = true; }
                else if (!on) { inRun = false; }
            }
            if (y >= syMax - height / 4 && runs == 1 && inkWidth <= height * 0.36f)
                ++stemRows;
            if (y <= syMin + height * 0.66f) headWidth = std::max(headWidth, inkWidth);
            if (runs > 0) {
                totalRuns += runs;
                activeSpanRows++;
            }
        }
        if (stemRows >= height * 0.16f && headWidth >= height * 0.36f) ++anchors;
    }
    if (!validArrows || validArrows > 8) return false;
    if (columns && columns->separators.empty()) {
        // A compact turn card ends at its road-name baseline. CJK glyphs
        // there are nearly square and shorter than a lane arrow. Use the
        // card-relative offset so this also covers the shifted toolbar.
        if (refCard && refCard->valid && !dashboard && validArrows >= 2 &&
            squareSpans * 2 >= validArrows && fgH < fh * 0.075f &&
            r.y0 + maxY < refCard->y0 + fh * 0.30f) return false;
        if (!anchors && validArrows >= 2) return false;
        if (validArrows >= 3 && squareSpans * 4 >= validArrows * 3 &&
            anchors * 2 < validArrows) return false;
    }
    if (columns && columns->separators.size() >= 2) {
        for (const auto &g : columns->glyphs)
            std::fill(arrowCol.begin() + g.x, arrowCol.begin() + g.x + g.w, 1);
    }
    // Isolated speed discs have a wide base, unlike a narrow lane stem.
    if (fgSpans.size() == 1 && fgW > fgH * 0.8f) {
        int base = 0;
        const int y = maxY - fgH / 7;
        for (int x = minX; x <= maxX; ++x)
            if (distMap[(size_t)y * rw + x] > bgTol) ++base;
        if (base > fgH * 0.42f) return false;
    }
    if (activeSpanRows > 0 && ((float)totalRuns / (float)activeSpanRows) > 2.05f) return false;

    // 6. Build cropped transparent RGBA with 1px soft anti-aliased edge feathering
    std::vector<uint8_t> raw((size_t)cw * (size_t)ch * 4, 0);
    for (int y = 0; y < ch; y++) {
        const int sy = cy0 + y;
        if (skipRow[(size_t)sy]) continue;
        for (int x = 0; x < cw; x++) {
            const int sx = cx0 + x;
            const size_t sidx = (size_t)sy * rw + sx;
            const size_t didx = ((size_t)y * cw + x) * 4;
            if (!arrowCol[sx] || sy < trimY0[(size_t)sx] || sy > trimY1[(size_t)sx] || bgMask[sidx] || distMap[sidx] <= bgTol) {
                raw[didx + 3] = 0;
                continue;
            }
            const int d = distMap[sidx];
            uint8_t cR, cG, cB;
            readRgb(frame, fw, fmt, r.x0 + sx, r.y0 + sy, cR, cG, cB);
            const int ramp = isDarkCard ? 38 : 26;
            int alpha = (d < bgTol + ramp) ? ((d - bgTol) * 255 / ramp) : 255;
            if (isLightCard) {
                const int lum = lumaOf(cR, cG, cB);
                const int refBg = (dashboard && !local.empty()) ? local[(size_t)sx] : bgLuma;
                const int bgR0 = (dashboard && !localR.empty()) ? localR[(size_t)sx] : medR;
                const int bgG0 = (dashboard && !localG.empty()) ? localG[(size_t)sx] : medG;
                const int bgB0 = (dashboard && !localB.empty()) ? localB[(size_t)sx] : medB;
                const int dR = (int)cR - bgR0;
                const int dG = (int)cG - bgG0;
                const int dB = (int)cB - bgB0;
                const int relChroma = std::max(dR, std::max(dG, dB)) - std::min(dR, std::min(dG, dB));
                const bool neutralFg = (chromaOf(cR, cG, cB) < 40) || (relChroma < 40);
                if (neutralFg && lum < refBg) {
                    // Map foreground contrast proportionally against local background so wallpaper-tinted
                    // glass cards (chroma >= 40), dim mid-tone cards, and AA edge pixels never leak raw
                    // high luminance or trip cutout_guard.
                    const int drop = refBg - lum;
                    const int denom = std::max(96, refBg);
                    const int v = std::max(0, std::min(255, (drop * 255) / denom));
                    cR = cG = cB = (uint8_t)v;
                }
            }
            raw[didx] = cR;
            raw[didx + 1] = cG;
            raw[didx + 2] = cB;
            raw[didx + 3] = (uint8_t)std::max(0, std::min(255, alpha));
        }
    }

    int outW = cw;
    int outH = ch;
    if (outW > 264 || outH > 64) {
        const float sc = std::min(264.0f / (float)outW, 64.0f / (float)outH);
        outW = std::max(16, (int)std::lround((float)outW * sc));
        outH = std::max(16, (int)std::lround((float)outH * sc));
        bilinearScaleRgba(raw.data(), cw, ch, outW, outH, &out->rgba);
    } else {
        out->rgba.swap(raw);
    }
    out->w = (uint32_t)outW;
    out->h = (uint32_t)outH;
    if (columns) columns->isolate(*out, cx0, cw);
    out->hash = fnv1a_64(out->rgba.data(), out->rgba.size());
    if (boxOut && fw > 0 && fh > 0) {
        boxOut->x = (float)(r.x0 + cx0) * 100.0f / (float)fw;
        boxOut->y = (float)(r.y0 + cy0) * 100.0f / (float)fh;
        boxOut->w = (float)cw * 100.0f / (float)fw;
        boxOut->h = (float)ch * 100.0f / (float)fh;
    }
    return true;
}

bool tryExtractJunctionRect(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt,
                            const RectPx &r, bool mirroredRhd, bool requireTopSeam,
                            ImageRgba *out, RoiPct *boxOut = nullptr) {
    const int rw = r.w();
    const int rh = r.h();
    if (rw < 80 || rh < 80) return false;

    // 1. Optional horizontal seam contrast at top of 3D/schematic junction diagram
    int topSeamHits = 0;
    int topSeamSamples = 0;
    if (requireTopSeam && r.y0 >= 6 && r.y0 + 6 < (int)fh) {
        for (int i = 0; i < 12; i++) {
            const int x = r.x0 + 16 + (i * (rw - 32)) / 11;
            uint8_t rA, gA, bA, rB, gB, bB;
            readRgb(frame, fw, fmt, x, r.y0 - 5, rA, gA, bA);
            readRgb(frame, fw, fmt, x, r.y0 + 5, rB, gB, bB);
            if (colorDistL1(rA, gA, bA, rB, gB, bB) > 65) topSeamHits++;
            topSeamSamples++;
        }
    }

    // 2. 4x4 grid richness + Amap vector schematic (day grass or night teal/cyan + dark asphalt + yellow/white arrow) + photorealistic 3D gate
    const int gridN = 4;
    const int cellW = rw / gridN;
    const int cellH = rh / gridN;
    int richCells = 0;
    int sumChroma = 0;
    int deepAccentPixels = 0;
    int darkRoadPixels = 0;
    int arrowAccentPixels = 0;
    int blueGuidePixels = 0;
    int totalSamples = 0;
    int upperLumaSum = 0, upperCount = 0;
    int lowerLumaSum = 0, lowerCount = 0;
    int texEdgeHits = 0, texEdgeSamples = 0;

    for (int gy = 0; gy < gridN; gy++) {
        for (int gx = 0; gx < gridN; gx++) {
            const int x0 = r.x0 + gx * cellW;
            const int y0 = r.y0 + gy * cellH;
            int minL = 255, maxL = 0;
            int cellSamples = 0;
            int gradSum = 0;
            uint8_t prevR = 0, prevG = 0, prevB = 0;
            bool hasPrevRgb = false;
            for (int y = y0; y < y0 + cellH; y += 4) {
                int prevL = -1;
                hasPrevRgb = false;
                for (int x = x0; x < x0 + cellW; x += 4) {
                    uint8_t cR, cG, cB;
                    readRgb(frame, fw, fmt, x, y, cR, cG, cB);
                    const int l = lumaOf(cR, cG, cB);
                    const int ch = chromaOf(cR, cG, cB);
                    if (l < minL) minL = l;
                    if (l > maxL) maxL = l;
                    if (prevL >= 0) gradSum += std::abs(l - prevL);
                    if (hasPrevRgb) {
                        if (colorDistL1(cR, cG, cB, prevR, prevG, prevB) > 22) texEdgeHits++;
                        texEdgeSamples++;
                    }
                    prevL = l;
                    prevR = cR; prevG = cG; prevB = cB;
                    hasPrevRgb = true;
                    sumChroma += ch;
                    if (isJunctionDiagramColor(cR, cG, cB)) deepAccentPixels++;
                    if (l < 75 && ch < 35) darkRoadPixels++;
                    if (isSchematicArrowAccent(cR, cG, cB)) arrowAccentPixels++;
                    if (isNightBlueGuideAccent(cR, cG, cB)) blueGuidePixels++;
                    if (gy < 2) { upperLumaSum += l; upperCount++; }
                    else { lowerLumaSum += l; lowerCount++; }
                    cellSamples++;
                    totalSamples++;
                }
            }
            const float meanGrad = cellSamples > 0 ? (float)gradSum / (float)cellSamples : 0.0f;
            if ((maxL - minL) >= 38 && meanGrad >= 5.5f) {
                richCells++;
            }
        }
    }

    if (totalSamples < 100) return false;
    const float meanChroma = (float)sumChroma / (float)totalSamples;
    const float deepAccentRatio = (float)deepAccentPixels / (float)totalSamples;
    const float roadRatio = (float)darkRoadPixels / (float)totalSamples;
    const float arrowRatio = (float)arrowAccentPixels / (float)totalSamples;
    const float blueGuideRatio = (float)blueGuidePixels / (float)totalSamples;
    const float texRatio = texEdgeSamples > 0 ? (float)texEdgeHits / (float)texEdgeSamples : 0.0f;
    const float upperMean = upperCount > 0 ? (float)upperLumaSum / (float)upperCount : 0.0f;
    const float lowerMean = lowerCount > 0 ? (float)lowerLumaSum / (float)lowerCount : 0.0f;

    (void)mirroredRhd;
    auto edgeContrastRange = [&](int edgeX, int yStart, int yEnd) -> float {
        if (edgeX - 5 < 0 || edgeX + 5 >= (int)fw) return 0.0f;
        const int y0 = std::max(0, yStart);
        const int y1 = std::min((int)fh, yEnd);
        int contrast = 0, samples = 0;
        for (int y = y0; y < y1; y += 6) {
            uint8_t rIn, gIn, bIn, rOut, gOut, bOut;
            readRgb(frame, fw, fmt, edgeX - 5, y, rIn, gIn, bIn);
            readRgb(frame, fw, fmt, edgeX + 5, y, rOut, gOut, bOut);
            if (std::abs(lumaOf(rIn, gIn, bIn) - lumaOf(rOut, gOut, bOut)) > 20 ||
                colorDistL1(rIn, gIn, bIn, rOut, gOut, bOut) >= 36) {
                contrast++;
            }
            samples++;
        }
        return samples > 0 ? (float)contrast / (float)samples : 0.0f;
    };
    auto edgeContrastRatio = [&](int edgeX) -> float {
        return edgeContrastRange(edgeX, r.y0 + 12, r.y1 - 12);
    };
    const float leftBorder = edgeContrastRatio(r.x0);
    const float rightBorder = edgeContrastRatio(r.x1);
    const float borderRatio = std::max(leftBorder, rightBorder);
    const float minSideBorder = std::min(leftBorder, rightBorder);
    const float innerBorder = mirroredRhd ? leftBorder : rightBorder;
    const int innerX = mirroredRhd ? r.x0 : r.x1;
    const int midY = r.y0 + (rh * 40) / 100;
    const float upperInnerBorder = edgeContrastRange(innerX, r.y0 + 8, midY);
    const float lowerInnerBorder = edgeContrastRange(innerX, midY, r.y1 - 8);
    auto horizContrastRatio = [&](int edgeY) -> float {
        if (edgeY - 3 < 0 || edgeY + 3 >= (int)fh) return 0.0f;
        int contrast = 0, samples = 0;
        for (int x = r.x0 + 8; x < r.x1 - 8; x += 6) {
            uint8_t rA, gA, bA, rB, gB, bB;
            readRgb(frame, fw, fmt, x, edgeY - 3, rA, gA, bA);
            readRgb(frame, fw, fmt, x, edgeY + 3, rB, gB, bB);
            if (std::abs(lumaOf(rA, gA, bA) - lumaOf(rB, gB, bB)) > 20 || colorDistL1(rA, gA, bA, rB, gB, bB) > 36) contrast++;
            samples++;
        }
        return samples > 0 ? (float)contrast / (float)samples : 0.0f;
    };
    const float topEdgeRatio = horizContrastRatio(r.y0);
    const bool hasSeam = !requireTopSeam || (topSeamSamples == 0) || (topSeamHits >= 6);

    // Path A: Amap 2D/2.5D schematic junction (day grass green OR night teal/cyan + dark asphalt + yellow/white arrow)
    const bool isSchematicJunction = hasSeam && deepAccentRatio >= 0.14f && roadRatio >= 0.08f &&
                                     arrowRatio >= 0.008f && borderRatio >= 0.30f && innerBorder >= 0.50f;
    // Path B: Photorealistic 3D / real-view junction (expressway gantry / blue sky / night street-view bridge photo)
    const bool isChromatic3d = richCells >= 6 && meanChroma >= 20.0f && hasSeam &&
                               innerBorder >= 0.50f && borderRatio >= 0.30f &&
                               (deepAccentRatio >= 0.06f ||
                                (std::fabs(upperMean - lowerMean) >= 22.0f && borderRatio >= 0.35f && deepAccentRatio >= 0.02f));
    const bool isRealViewPhoto = !requireTopSeam && richCells >= 6 && texRatio >= 0.12f &&
                                 minSideBorder >= 0.40f && innerBorder >= 0.42f && borderRatio >= 0.35f &&
                                 upperInnerBorder >= 0.35f && lowerInnerBorder >= 0.42f &&
                                 r.y0 <= (int)(fh * 0.36f) &&
                                 topEdgeRatio >= 0.25f &&
                                 (roadRatio >= 0.04f || std::fabs(upperMean - lowerMean) >= 14.0f || meanChroma >= 12.0f);
    // Path D: Nighttime deep-blue glowing overpass / ramp 3D diagram (no green grass or yellow arrow)
    const bool isNightBlueOverpass3d = !requireTopSeam && blueGuideRatio >= 0.03f &&
                                       roadRatio >= 0.12f && (richCells >= 2 || blueGuideRatio >= 0.04f) &&
                                       borderRatio >= 0.35f &&
                                       r.y0 <= (int)(fh * 0.36f) && topEdgeRatio >= 0.25f;
    if (!isSchematicJunction && !isChromatic3d && !isRealViewPhoto && !isNightBlueOverpass3d) return false;
    // Reject Baidu/CarPlay top muted lane-bar sitting directly over open map (no framed 3D photo below).
    {
        int bestSeamY = -1;
        float bestSeamRatio = 0.0f;
        const int seamMinY = r.y0 + (rh * 14) / 100;
        const int seamMaxY = r.y0 + (rh * 38) / 100;
        for (int sy = seamMinY; sy <= seamMaxY; sy += 2) {
            const float hr = horizContrastRatio(sy);
            if (hr > bestSeamRatio) {
                bestSeamRatio = hr;
                bestSeamY = sy;
            }
        }
        if (bestSeamY > r.y0 + 12 && bestSeamRatio >= 0.60f) {
            const int bandY0 = r.y0 + 4;
            const int bandY1 = bestSeamY - 4;
            const int marginW = std::max(16, (rw * 20) / 100);
            int flatHits = 0, flatTotal = 0, chromaSum = 0, chromaTotal = 0;
            for (int sideIdx = 0; sideIdx < 2; ++sideIdx) {
                const int sx0 = sideIdx == 0 ? (r.x0 + 4) : std::max(r.x0 + 4, r.x1 - marginW);
                const int sx1 = sideIdx == 0 ? std::min(r.x1 - 4, r.x0 + marginW) : (r.x1 - 4);
                for (int y = bandY0; y < bandY1; y += 4) {
                    uint8_t prevR = 0, prevG = 0, prevB = 0;
                    bool hasPrev = false;
                    for (int x = sx0; x < sx1; x += 4) {
                        uint8_t cR, cG, cB;
                        readRgb(frame, fw, fmt, x, y, cR, cG, cB);
                        chromaSum += chromaOf(cR, cG, cB);
                        chromaTotal++;
                        if (hasPrev) {
                            if (colorDistL1(cR, cG, cB, prevR, prevG, prevB) <= 18) flatHits++;
                            flatTotal++;
                        }
                        prevR = cR; prevG = cG; prevB = cB;
                        hasPrev = true;
                    }
                }
            }
            const float flatRatio = flatTotal > 0 ? (float)flatHits / (float)flatTotal : 0.0f;
            const float sideChroma = chromaTotal > 0 ? (float)chromaSum / (float)chromaTotal : 99.0f;
            const float belowInner = edgeContrastRange(innerX, bestSeamY + 8, r.y1 - 8);
            if (flatRatio >= 0.80f && sideChroma <= 22.0f && belowInner < 0.55f) {
                return false;
            }
        }
    }
    // A road or ETA pill can give one strong vertical edge on an open map.
    // Require independent horizontal seams and both sides of the inset.
    float bottom = 0, top = topEdgeRatio;
    for (int d = -6; d <= 6; d += 2) {
        bottom = std::max(bottom, horizContrastRatio(r.y1 + d));
        top = std::max(top, horizContrastRatio(r.y0 + d));
    }
    if (top < 0.32f || (!isNightBlueOverpass3d && (bottom < 0.32f || minSideBorder < 0.24f))) return false;

    // Read the capture directly. Avoid a second full resolution RGBA crop.
    const int dstW = 320, dstH = 280;
    const int channels = fmt == PixelFormat::RGB24 ? 3 : 4;
    const auto *first = frame + (size_t(r.y0)*fw+r.x0)*channels;
    bilinearScaleRgba(first,rw,rh,dstW,dstH,&out->rgba,size_t(fw)*channels,channels,channels==4);
    out->w = (uint32_t)dstW;
    out->h = (uint32_t)dstH;
    out->hash = fnv1a_64(out->rgba.data(), out->rgba.size());
    if (boxOut && fw > 0 && fh > 0) {
        boxOut->x = (float)r.x0 * 100.0f / (float)fw;
        boxOut->y = (float)r.y0 * 100.0f / (float)fh;
        boxOut->w = (float)rw * 100.0f / (float)fw;
        boxOut->h = (float)rh * 100.0f / (float)fh;
    }
    return true;
}

bool tryExtractJunctionRoi(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt,
                           const RoiPct &roi, bool mirroredRhd, ImageRgba *out, RoiPct *boxOut = nullptr) {
    const RectPx r = roiToPx(roi, fw, fh);
    return tryExtractJunctionRect(frame, fw, fh, fmt, r, mirroredRhd, true, out, boxOut);
}

bool findAdaptiveJunctionInCard(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt,
                                const CardBox &card, ImageRgba *out, RoiPct *boxOut) {
    if (!card.valid || card.x1 - card.x0 < (int)(fw * 0.14f)) return false;
    const int x0 = std::max(0, card.x0 + 4);
    const int x1 = std::min((int)fw, card.x1 - 4);
    const int cw = x1 - x0;
    if (cw < 80) return false;

    const int scanY0 = std::max(card.y1 - 2, std::max(card.y0 + (int)(fh * 0.08f), (int)(fh * 0.11f)));
    const int scanY1 = std::min((int)fh - 4, (int)(fh * 0.93f));
    if (scanY1 - scanY0 < (int)(fh * 0.22f)) return false;

    const int innerEdgeX = (card.side == 2) ? card.x0 : card.x1;
    auto rowHasInnerEdge = [&](int y) -> bool {
        if (y < 0 || y >= (int)fh) return false;
        const int offs[2] = {6, 10};
        for (int oi = 0; oi < 2; ++oi) {
            const int d = offs[oi];
            if (innerEdgeX - d < 0 || innerEdgeX + d >= (int)fw) continue;
            uint8_t rA, gA, bA, rB, gB, bB;
            readRgb(frame, fw, fmt, innerEdgeX - d, y, rA, gA, bA);
            readRgb(frame, fw, fmt, innerEdgeX + d, y, rB, gB, bB);
            if (colorDistL1(rA, gA, bA, rB, gB, bB) >= 28 ||
                std::abs(lumaOf(rA, gA, bA) - lumaOf(rB, gB, bB)) >= 18) {
                return true;
            }
        }
        return false;
    };

    std::vector<uint8_t> rowActive((size_t)(scanY1 - scanY0), 0);
    int blueGuideActiveRows = 0;
    for (int y = scanY0; y < scanY1; y += 2) {
        int diagPx = 0, hiChromaPx = 0, nonBgPx = 0, blueGuidePx = 0, texPx = 0, texTot = 0, tot = 0;
        uint8_t pR = 0, pG = 0, pB = 0;
        bool hasP = false;
        for (int x = x0; x < x1; x += 4) {
            uint8_t r, g, b;
            readRgb(frame, fw, fmt, x, y, r, g, b);
            if (isJunctionDiagramColor(r, g, b)) diagPx++;
            if (isNightBlueGuideAccent(r, g, b)) blueGuidePx++;
            if (chromaOf(r, g, b) >= 28) hiChromaPx++;
            if (colorDistL1(r, g, b, card.bgR, card.bgG, card.bgB) > 44) nonBgPx++;
            if (hasP) {
                if (colorDistL1(r, g, b, pR, pG, pB) > 24) texPx++;
                texTot++;
            }
            pR = r; pG = g; pB = b;
            hasP = true;
            tot++;
        }
        if (tot < 12) continue;
        const float diagR = (float)diagPx / (float)tot;
        const float blueGuideR = (float)blueGuidePx / (float)tot;
        const float hiChR = (float)hiChromaPx / (float)tot;
        const float nonBgR = (float)nonBgPx / (float)tot;
        const float texR = texTot > 0 ? (float)texPx / (float)texTot : 0.0f;
        if (blueGuideR >= 0.04f) blueGuideActiveRows++;
        // Require >=22% diagram color per row so the small ~10%-wide green [出口] exit badge in the header never triggers!
        if (diagR >= 0.22f || blueGuideR >= 0.08f || (((hiChR >= 0.22f && nonBgR >= 0.50f) || (nonBgR >= 0.54f && texR >= 0.14f)) && rowHasInnerEdge(y))) {
            rowActive[(size_t)(y - scanY0)] = 1;
            if (y + 1 < scanY1) rowActive[(size_t)(y + 1 - scanY0)] = 1;
        }
    }

    // Merge contiguous active bands allowing internal dark asphalt / lane-stripe gaps up to 16% of frame height
    const int maxGap = std::max(24, (int)(fh * 0.16f));
    int bestY0 = -1, bestY1 = -1;
    int curY0 = -1, lastActive = -1;
    for (int i = 0; i < (int)rowActive.size(); i++) {
        if (rowActive[(size_t)i]) {
            if (curY0 < 0) curY0 = i;
            lastActive = i;
        } else if (curY0 >= 0 && (i - lastActive) > maxGap) {
            if (lastActive - curY0 > bestY1 - bestY0) {
                bestY0 = curY0;
                bestY1 = lastActive;
            }
            curY0 = -1;
            lastActive = -1;
        }
    }
    if (curY0 >= 0 && (lastActive - curY0 > bestY1 - bestY0)) {
        bestY0 = curY0;
        bestY1 = lastActive;
    }
    if (bestY0 < 0 || (bestY1 - bestY0) < (int)(fh * 0.22f)) return false;

    int jy0 = scanY0 + bestY0;
    int jy1 = scanY0 + bestY1 + 1;
    // Expand slightly across road/sky edge rows while still distinct from header background
    // (require strong color delta or junction diagram/texture so dark bottom lane strips are never swallowed)
    auto rowNonBg = [&](int y) -> bool {
        if (y < scanY0 || y >= scanY1) return false;
        const bool hasEdge = rowHasInnerEdge(y);
        int nb = 0, bgHits = 0, diagCnt = 0, tot = 0;
        for (int x = x0; x < x1; x += 6) {
            uint8_t r, g, b;
            readRgb(frame, fw, fmt, x, y, r, g, b);
            const int dBg = colorDistL1(r, g, b, card.bgR, card.bgG, card.bgB);
            const bool isDiag = isJunctionDiagramColor(r, g, b);
            if (isDiag) diagCnt++;
            if (dBg <= 28) bgHits++;
            if (isDiag || dBg > 58 || (hasEdge && dBg > 28)) nb++;
            tot++;
        }
        if (tot == 0 || ((float)bgHits / (float)tot >= 0.40f)) return false;
        if ((float)diagCnt / (float)tot < 0.18f && !hasEdge) return false;
        return ((float)nb / (float)tot >= 0.48f);
    };
    auto isMutedBottomLaneStripStart = [&](int y) -> bool {
        if (y - 3 < 0 || y + 6 >= (int)fh) return false;
        int seamHits = 0, seamTot = 0;
        for (int x = x0 + 8; x < x1 - 8; x += 6) {
            uint8_t rA, gA, bA, rB, gB, bB;
            readRgb(frame, fw, fmt, x, y - 3, rA, gA, bA);
            readRgb(frame, fw, fmt, x, y + 4, rB, gB, bB);
            if (colorDistL1(rA, gA, bA, rB, gB, bB) > 48) seamHits++;
            seamTot++;
        }
        if (seamTot == 0 || ((float)seamHits / (float)seamTot < 0.60f)) return false;
        const int marginW = std::max(16, (cw * 20) / 100);
        const int probeY = y + 6;
        int flatHits = 0, flatTot = 0, chromaSum = 0, lumaSum = 0, chromaTot = 0, diagCnt = 0;
        for (int sideIdx = 0; sideIdx < 2; ++sideIdx) {
            const int sx0 = sideIdx == 0 ? x0 : std::max(x0, x1 - marginW);
            const int sx1 = sideIdx == 0 ? std::min(x1, x0 + marginW) : x1;
            uint8_t prevR = 0, prevG = 0, prevB = 0;
            bool hasPrev = false;
            for (int x = sx0; x < sx1; x += 4) {
                uint8_t r, g, b;
                readRgb(frame, fw, fmt, x, probeY, r, g, b);
                if (isJunctionDiagramColor(r, g, b)) diagCnt++;
                chromaSum += chromaOf(r, g, b);
                lumaSum += lumaOf(r, g, b);
                chromaTot++;
                if (hasPrev) {
                    if (colorDistL1(r, g, b, prevR, prevG, prevB) <= 18) flatHits++;
                    flatTot++;
                }
                prevR = r; prevG = g; prevB = b;
                hasPrev = true;
            }
        }
        if (diagCnt > 0 || chromaTot == 0 || flatTot == 0) return false;
        const float meanLuma = (float)lumaSum / (float)chromaTot;
        if (meanLuma < 68.0f || meanLuma > 145.0f) return false;
        return ((float)flatHits / (float)flatTot >= 0.80f) && ((float)chromaSum / (float)chromaTot <= 24.0f);
    };
    while (jy0 > scanY0 && rowNonBg(jy0 - 1)) jy0--;
    if (jy0 > card.y1 && jy0 - card.y1 <= (int)(fh * 0.12f)) {
        int nb = 0, bgHits = 0, tot = 0;
        for (int y = card.y1; y < jy0; y += 4) {
            for (int x = x0; x < x1; x += 8) {
                uint8_t r, g, b;
                readRgb(frame, fw, fmt, x, y, r, g, b);
                const int dBg = colorDistL1(r, g, b, card.bgR, card.bgG, card.bgB);
                if (dBg <= 28) bgHits++;
                else nb++;
                tot++;
            }
        }
        if (tot > 0 && ((float)bgHits / (float)tot < 0.40f) && ((float)nb / (float)tot >= 0.55f)) {
            jy0 = std::max(scanY0, card.y1);
        }
    }
    while (jy1 < scanY1 && rowNonBg(jy1)) {
        if ((jy1 - jy0) >= (int)(fh * 0.24f) && isMutedBottomLaneStripStart(jy1)) break;
        jy1++;
    }
    // Also trim back if the initial active band already swallowed a muted gray-brown lane bar at its bottom.
    if ((jy1 - jy0) >= (int)(fh * 0.30f)) {
        const int trimMinY = jy0 + (int)(fh * 0.24f);
        const int trimMaxY = jy1 - (int)(fh * 0.04f);
        for (int y = trimMinY; y < trimMaxY; ++y) {
            if (isMutedBottomLaneStripStart(y)) {
                jy1 = y;
                break;
            }
        }
    }

    // Trim horizontal bounds tightly to diagram/photo columns inside [card.x0 .. card.x1]
    int jx0 = card.x0 + 2;
    int jx1 = card.x1 - 2;
    auto colIsDiagram = [&](int x) -> bool {
        int hits = 0, tot = 0;
        for (int y = jy0 + 8; y < jy1 - 8; y += 6) {
            uint8_t r, g, b;
            readRgb(frame, fw, fmt, x, y, r, g, b);
            if (isJunctionDiagramColor(r, g, b) || colorDistL1(r, g, b, card.bgR, card.bgG, card.bgB) > 48) hits++;
            tot++;
        }
        return tot > 0 && ((float)hits / (float)tot >= 0.35f);
    };
    if (blueGuideActiveRows < 12) {
        while (jx0 < jx1 - 80 && !colIsDiagram(jx0)) jx0 += 2;
        while (jx1 > jx0 + 80 && !colIsDiagram(jx1 - 1)) jx1 -= 2;
    }

    // Require junction band to start in upper 42% of frame and attach near the guidance header
    if (jy0 > (int)(fh * 0.42f)) return false;
    if (jy0 > card.y1 + std::max(10, (int)(fh * 0.04f))) return false;
    // The map may continue past a rounded card. Anchor the lower edge to
    // the strongest wide horizontal seam near the scan limit.
    if (jy1 >= scanY1 - 2) {
        int bestHits = 0;
        for (int y = scanY1 - fh / 16; y <= scanY1; y += 2) {
            int hits = 0;
            for (int x = jx0 + 12; x < jx1 - 12; x += 6) {
                uint8_t a,b,c,d,e,f;
                readRgb(frame,fw,fmt,x,y-3,a,b,c);
                readRgb(frame,fw,fmt,x,y+3,d,e,f);
                if (colorDistL1(a,b,c,d,e,f) > 50) ++hits;
            }
            if (hits > bestHits && hits * 12 > jx1 - jx0) {
                bestHits = hits;
                jy1 = y;
            }
        }
    }
    // A large maneuver glyph can truncate the detected header. Recover
    // the inner edge only along a continuous diagram-colour band.
    const int step = card.side == 2 ? -1 : 1;
    int &inner = card.side == 2 ? jx0 : jx1;
    const int limit = fw / 16;
    for (int delta = 0; delta < limit; ++delta) {
        const int x = inner + (step < 0 ? -1 : 0);
        if (x < 0 || x >= (int)fw) break;
        int count = 0, diagram = 0;
        for (int y = jy0+12; y < jy1-12; y += 10) {
            uint8_t a,b,c;
            readRgb(frame,fw,fmt,x,y,a,b,c);
            if (isJunctionDiagramColor(a,b,c)) ++diagram;
            ++count;
        }
        if (!count || diagram * 4 < count * 3) break;
        inner += step;
    }
    RectPx cand{jx0, jy0, jx1, jy1};
    return tryExtractJunctionRect(frame, fw, fh, fmt, cand, card.side == 2, false, out, boxOut);
}

bool checkHeaderRoiWithBg(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt,
                          const RoiPct &roi, uint8_t *medROut, uint8_t *medGOut, uint8_t *medBOut,
                          bool *isDarkOut) {
    const RectPx r = roiToPx(roi, fw, fh);
    if (r.w() < 40 || r.h() < 30) return false;
    int lumaHist[32] = {0};
    int total = 0;
    for (int y = r.y0; y < r.y1; y += 3) {
        for (int x = r.x0; x < r.x1; x += 4) {
            uint8_t cR, cG, cB;
            readRgb(frame, fw, fmt, x, y, cR, cG, cB);
            lumaHist[lumaOf(cR, cG, cB) >> 3]++;
            total++;
        }
    }
    if (total < 64) return false;
    int modalBin = 0;
    for (int i = 1; i < 32; i++) if (lumaHist[i] > lumaHist[modalBin]) modalBin = i;
    const int bgLuma = modalBin * 8 + 4;
    const bool darkMode = bgLuma <= 76;
    const bool lightMode = bgLuma >= 176;

    int nearBg = 0, highContrast = 0;
    int sumR = 0, sumG = 0, sumB = 0;
    for (int y = r.y0; y < r.y1; y += 3) {
        for (int x = r.x0; x < r.x1; x += 4) {
            uint8_t cR, cG, cB;
            readRgb(frame, fw, fmt, x, y, cR, cG, cB);
            const int dl = std::abs(lumaOf(cR, cG, cB) - bgLuma);
            if (dl <= 30) {
                nearBg++;
                sumR += cR; sumG += cG; sumB += cB;
            } else if (dl >= 70) {
                highContrast++;
            }
        }
    }
    const float bgRatio = (float)nearBg / (float)total;
    const float fgRatio = (float)highContrast / (float)total;
    if (!(bgRatio >= 0.36f && fgRatio >= 0.020f && fgRatio <= 0.62f) || nearBg == 0) return false;
    const uint8_t mR = (uint8_t)(sumR / nearBg);
    const uint8_t mG = (uint8_t)(sumG / nearBg);
    const uint8_t mB = (uint8_t)(sumB / nearBg);
    // Allow mid-range luminance ONLY for Google Maps teal-green or Baidu expressway bright-green headers.
    const bool isTeal = isGoogleMapsTeal(mR, mG, mB);
    const bool isBaiduGreen = isBaiduExpresswayGreen(mR, mG, mB);
    if (!darkMode && !lightMode && !isTeal && !isBaiduGreen) return false;
    if (bgLuma > 62 && bgLuma < 176 && !isTeal && !isBaiduGreen) return false;
    if (medROut) *medROut = mR;
    if (medGOut) *medGOut = mG;
    if (medBOut) *medBOut = mB;
    if (isDarkOut) *isDarkOut = isBaiduGreen ? true : darkMode;
    return true;
}

}  // namespace

uint64_t fnv1a_64(const uint8_t *data, size_t len) {
    uint64_t h = 14695981039346656037ULL;
    for (size_t i = 0; i < len; i++) {
        h ^= (uint64_t)data[i];
        h *= 1099511628211ULL;
    }
    return h;
}

CardBox detectGuidanceCard(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt) {
    CardBox out;
    if (!frame || fw < 320 || fh < 180) return out;

    // Evaluate BOTH LHD and RHD probes (normal top AND UI-shifted y=20%..36% when top CarPlay toolbar pops out).
    // Require CarPlay Dock presence on the candidate side so BMW Home screen music tiles are NEVER mistaken for cards!
    struct Probe { int side; RoiPct roi; };
    const Probe probes[6] = {
        {1, {12.0f, 4.0f, 22.0f, 18.0f}},
        {1, {12.0f, 20.0f, 22.0f, 12.0f}},
        {1, {12.0f, 2.5f, 22.0f, 9.0f}},
        {2, {66.0f, 4.0f, 22.0f, 18.0f}},
        {2, {66.0f, 20.0f, 22.0f, 12.0f}},
        {2, {66.0f, 2.5f, 22.0f, 9.0f}},
    };

    const bool dockLeft = hasCarplayDock(frame, fw, fh, fmt, 1);
    const bool dockRight = hasCarplayDock(frame, fw, fh, fmt, 2);

    // Dashboard places the guidance/media stack opposite the Dock. The Amap
    // badge stays at the lower LEFT of the map tile on both steering sides.
    for (int side : {1, 2}) {
        if (!(side == 1 ? dockLeft : dockRight)) continue;
        const int x = (int)(fw * (side == 1 ? 0.092f : 0.395f));
        if (!hasBlueMapBadge(frame,fw,fh,fmt,x,(int)(fh*0.754f),fw/50,fh/18)) continue;
        const int seam = (int)(fw * (side == 1 ? 0.618f : 0.382f));
        int hits = 0, samples = 0, softHits = 0;
        for (int y = fh/10; y < (int)fh*9/10; y += 8) {
            uint8_t a,b,c,d,e,f,mR,mG,mB;
            readRgb(frame,fw,fmt,seam-fw/100,y,a,b,c);
            readRgb(frame,fw,fmt,seam+fw/100,y,d,e,f);
            const int dWide = colorDistL1(a,b,c,d,e,f);
            if (dWide > 50) ++hits;
            readRgb(frame,fw,fmt,seam,y,mR,mG,mB);
            uint8_t pR,pG,pB,qR,qG,qB;
            const int offG = std::max(2, (int)(fw / 60));
            readRgb(frame,fw,fmt,std::min((int)fw-1, seam+offG),y,pR,pG,pB);
            readRgb(frame,fw,fmt,std::max(0, seam-offG),y,qR,qG,qB);
            if (dWide >= 24 || colorDistL1(mR,mG,mB,pR,pG,pB) >= 18 || colorDistL1(mR,mG,mB,qR,qG,qB) >= 18) ++softHits;
            ++samples;
        }
        bool seamOk = (hits * 4 >= samples * 3);
        if (!seamOk && softHits * 2 >= samples) {
            // Dual-light Dashboard (daytime light map + daytime light card): confirm BOTH regions are bright
            // AND the horizontal split gap between top guidance card and bottom media card is present.
            auto regionMedLuma = [&](int rx0, int ry0, int rx1, int ry1) -> int {
                std::vector<int> ls;
                for (int y = ry0; y < ry1; y += 12)
                    for (int x = rx0; x < rx1; x += 16) {
                        uint8_t r,g,b; readRgb(frame,fw,fmt,x,y,r,g,b);
                        ls.push_back(lumaOf(r,g,b));
                    }
                if (ls.empty()) return 0;
                std::sort(ls.begin(), ls.end());
                return ls[ls.size()/2];
            };
            const int mapLum = regionMedLuma(
                (int)(fw * (side == 1 ? 0.22f : 0.56f)), (int)(fh * 0.25f),
                (int)(fw * (side == 1 ? 0.52f : 0.86f)), (int)(fh * 0.65f));
            const int cardX0 = (int)(fw * (side == 1 ? 0.64f : 0.04f));
            const int cardX1 = (int)(fw * (side == 1 ? 0.96f : 0.36f));
            const int cardLum = regionMedLuma(cardX0, (int)(fh * 0.12f), cardX1, (int)(fh * 0.44f));
            if (mapLum >= 170 && cardLum >= 170) {
                bool horizSeam = false;
                const int hy0 = std::max(8, (int)(fh * 0.485f));
                const int hy1 = std::min((int)fh - 8, (int)(fh * 0.525f));
                for (int y = hy0; y <= hy1; y += 3) {
                    int hHits = 0, hTot = 0;
                    for (int x = cardX0 + 16; x < cardX1 - 16; x += 10) {
                        uint8_t rA,gA,bA,rB,gB,bB;
                        readRgb(frame,fw,fmt,x,y-6,rA,gA,bA);
                        readRgb(frame,fw,fmt,x,y+6,rB,gB,bB);
                        if (colorDistL1(rA,gA,bA,rB,gB,bB) >= 22) ++hHits;
                        ++hTot;
                    }
                    if (hTot >= 12 && hHits * 5 >= hTot * 3) { horizSeam = true; break; }
                }
                seamOk = horizSeam;
            }
        }
        if (!seamOk) continue;
        out.dashboard = out.valid = true;
        out.side = side;
        out.pct = RoiPct{side == 1 ? 62.5f : 0.5f,1.5f,37.0f,48.0f};
        const RectPx bounds = roiToPx(out.pct,fw,fh);
        out.x0 = bounds.x0; out.x1 = bounds.x1;
        out.y0 = bounds.y0; out.y1 = out.cardBottomY = bounds.y1;
        return out;
    }

    float bestScore = -1.0f;
    for (int i = 0; i < 6; i++) {
        if (probes[i].side == 1 && !dockLeft) continue;
        if (probes[i].side == 2 && !dockRight) continue;
        uint8_t bgR = 0, bgG = 0, bgB = 0;
        bool isDark = true;
        if (!checkHeaderRoiWithBg(frame, fw, fh, fmt, probes[i].roi, &bgR, &bgG, &bgB, &isDark)) {
            continue;
        }

        const RectPx pr = roiToPx(probes[i].roi, fw, fh);
        const int side = probes[i].side;
        const int centerX = (pr.x0 + pr.x1) / 2;

        // First locate top edge cardY0 above the probe so we can sample the clean top card padding strip
        // (above the big white turn arrow and text!) when tracing exact horizontal edges [cardX0, cardX1].
        auto probeRowMatchesBg = [&](int y) -> bool {
            if (y < 0 || y >= (int)fh) return false;
            int hits = 0, tot = 0;
            for (int x = pr.x0; x < pr.x1; x += 6) {
                uint8_t r, g, b;
                readRgb(frame, fw, fmt, x, y, r, g, b);
                if (colorDistL1(r, g, b, bgR, bgG, bgB) <= 22) hits++;
                tot++;
            }
            return tot > 0 && ((float)hits / (float)tot >= 0.45f);
        };
        int cardY0 = pr.y0;
        int miss = 0;
        for (int y = pr.y0; y >= 0; y--) {
            if (probeRowMatchesBg(y)) {
                cardY0 = y;
                miss = 0;
            } else if (++miss >= 3) {
                break;
            }
        }

        // Sample 5 rows including the clean top card padding (cardY0+4, cardY0+10) so scanning left
        // across the big white turn arrow never stops early, while tight L1<=22 stops cleanly at dark night maps!
        const int sampleYs[5] = {
            std::min((int)fh - 1, cardY0 + 4),
            std::min((int)fh - 1, cardY0 + 10),
            std::min((int)fh - 1, pr.y0 + pr.h() / 2),
            std::min((int)fh - 1, pr.y1 - 12),
            std::min((int)fh - 1, pr.y1 - 4),
        };
        auto colOnCard = [&](int x) -> bool {
            if (x < 0 || x >= (int)fw) return false;
            int hits = 0;
            for (int k = 0; k < 5; k++) {
                uint8_t r, g, b;
                readRgb(frame, fw, fmt, x, sampleYs[k], r, g, b);
                if (colorDistL1(r, g, b, bgR, bgG, bgB) <= 20) hits++;
            }
            return hits >= 2;
        };

        // Expanded search limits allow full-width dark BMW menus to walk past 44% and be cleanly rejected
        const int minX = (side == 1) ? 0 : (int)(fw * 0.44f);
        const int maxX = (side == 1) ? (int)(fw * 0.56f) : (int)fw;
        int cardX0 = centerX;
        miss = 0;
        for (int x = centerX; x >= minX; x--) {
            if (colOnCard(x)) {
                cardX0 = x;
                miss = 0;
            } else if (++miss >= 5) {
                break;
            }
        }
        int cardX1 = centerX;
        miss = 0;
        for (int x = centerX; x < maxX; x++) {
            if (colOnCard(x)) {
                cardX1 = x + 1;
                miss = 0;
            } else if (++miss >= 5) {
                break;
            }
        }
        const int cardW = cardX1 - cardX0;
        if (cardW < (int)(fw * 0.16f) || cardW > (int)(fw * 0.44f)) {
            continue;
        }

        auto rowMatchesBg = [&](int y) -> bool {
            if (y < 0 || y >= (int)fh) return false;
            int mHits = 0, mTot = 0;
            const int ml0 = std::min((int)fw - 1, cardX0 + 3);
            const int ml1 = std::min(cardX1, cardX0 + 15);
            const int mr0 = std::max(cardX0, cardX1 - 15);
            const int mr1 = std::max(cardX0, cardX1 - 3);
            for (int x = ml0; x < ml1; x += 2) {
                uint8_t r, g, b;
                readRgb(frame, fw, fmt, x, y, r, g, b);
                if (colorDistL1(r, g, b, bgR, bgG, bgB) <= 24) mHits++;
                mTot++;
            }
            for (int x = mr0; x < mr1; x += 2) {
                uint8_t r, g, b;
                readRgb(frame, fw, fmt, x, y, r, g, b);
                if (colorDistL1(r, g, b, bgR, bgG, bgB) <= 24) mHits++;
                mTot++;
            }
            if (mTot >= 6 && ((float)mHits / (float)mTot >= 0.65f)) return true;

            const int ix0 = cardX0 + std::min(12, (cardX1 - cardX0) / 6);
            const int ix1 = cardX1 - std::min(12, (cardX1 - cardX0) / 6);
            int bgHits = 0, tot = 0;
            for (int x = ix0; x < ix1; x += 4) {
                uint8_t r, g, b;
                readRgb(frame, fw, fmt, x, y, r, g, b);
                if (colorDistL1(r, g, b, bgR, bgG, bgB) <= 24) bgHits++;
                tot++;
            }
            return tot > 0 && ((float)bgHits / (float)tot >= 0.45f);
        };

        int cardBot = pr.y1;
        miss = 0;
        const int botLimit = (int)(fh * 0.96f);
        for (int y = pr.y0 + 8; y < botLimit; y++) {
            if (rowMatchesBg(y)) {
                cardBot = y + 1;
                miss = 0;
            } else if (y >= pr.y1 && ++miss >= 4) {
                break;
            }
        }
        const int cardH = cardBot - cardY0;
        if (cardH < (int)(fh * 0.08f)) continue;

        // Full-width dark menu guard: if the exact same menu background continues across screen center [45%..55%], reject!
        const int midX0 = (int)(fw * 0.45f);
        const int midX1 = (int)(fw * 0.55f);
        const int midY0 = std::min((int)fh - 1, cardY0 + 8);
        const int midY1 = std::min(cardBot, cardY0 + (int)(fh * 0.22f));
        int midHits = 0, midTot = 0;
        for (int y = midY0; y < midY1; y += 6) {
            for (int x = midX0; x < midX1; x += 8) {
                uint8_t r, g, b;
                readRgb(frame, fw, fmt, x, y, r, g, b);
                if (colorDistL1(r, g, b, bgR, bgG, bgB) <= 14) midHits++;
                midTot++;
            }
        }
        if (midTot >= 12 && ((float)midHits / (float)midTot >= 0.65f)) continue;

        // Score candidate card: tight flatness + crisp inner/outer vertical card edges + CarPlay geometry
        const int flatY0 = std::min((int)fh - 1, cardY0 + 4);
        const int flatY1 = std::min(cardBot, cardY0 + (int)(fh * 0.24f));
        const int flatX0 = std::min(cardX1 - 1, cardX0 + 8);
        const int flatX1 = std::max(flatX0 + 1, cardX1 - 8);
        int flatHits = 0, flatTot = 0;
        for (int y = flatY0; y < flatY1; y += 4) {
            for (int x = flatX0; x < flatX1; x += 6) {
                uint8_t r, g, b;
                readRgb(frame, fw, fmt, x, y, r, g, b);
                if (colorDistL1(r, g, b, bgR, bgG, bgB) <= 22) flatHits++;
                flatTot++;
            }
        }
        const float tightBgRatio = flatTot > 0 ? (float)flatHits / (float)flatTot : 0.0f;
        if (tightBgRatio < 0.44f) continue;

        auto verticalEdgeContrast = [&](int edgeX) -> float {
            if (edgeX - 4 < 0 || edgeX + 4 >= (int)fw) return 0.0f;
            const int ey0 = std::min((int)fh - 1, cardY0 + 8);
            const int ey1 = std::min(cardBot - 8, cardY0 + (int)(fh * 0.28f));
            if (ey1 <= ey0 + 8) return 0.0f;
            int hits = 0, tot = 0;
            for (int y = ey0; y < ey1; y += 4) {
                uint8_t rA, gA, bA, rB, gB, bB;
                readRgb(frame, fw, fmt, edgeX - 4, y, rA, gA, bA);
                readRgb(frame, fw, fmt, edgeX + 4, y, rB, gB, bB);
                if (colorDistL1(rA, gA, bA, rB, gB, bB) >= 26) hits++;
                tot++;
            }
            return tot > 0 ? (float)hits / (float)tot : 0.0f;
        };
        const float innerEdge = verticalEdgeContrast(side == 1 ? cardX1 : cardX0);
        const float outerEdge = verticalEdgeContrast(side == 1 ? cardX0 : cardX1);

        float score = tightBgRatio * 100.0f + innerEdge * 45.0f;
        if (outerEdge >= 0.40f) score += 25.0f;
        if (cardW >= (int)(fw * 0.24f) && cardW <= (int)(fw * 0.39f) && cardY0 <= (int)(fh * 0.18f)) score += 15.0f;
        if (isDark && (int)bgB >= (int)bgR + 8 && bgR <= 38) score += 12.0f;
        if (i == 0 || i == 3) score += 8.0f;

        // Probe edges can include the bright Dock. Score a featureless interior
        // below a competing header containing actual glyphs.
        if (tightBgRatio > 0.995f) score *= 0.25f;
        if (score > bestScore) {
            bestScore = score;
            out.valid = true;
            out.side = side;
            out.isDark = isDark;
            out.x0 = cardX0;
            out.y0 = cardY0;
            out.x1 = cardX1;
            out.y1 = cardBot;
            out.cardBottomY = cardBot;
            out.bgR = bgR;
            out.bgG = bgG;
            out.bgB = bgB;
            out.pct.x = (float)cardX0 * 100.0f / (float)fw;
            out.pct.y = (float)cardY0 * 100.0f / (float)fh;
            out.pct.w = (float)(cardX1 - cardX0) * 100.0f / (float)fw;
            out.pct.h = (float)(cardBot - cardY0) * 100.0f / (float)fh;
        }
    }
    return out;
}

int detectCardSide(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt) {
    return detectGuidanceCard(frame, fw, fh, fmt).side;
}

std::string detectNavApp(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt,
                         const CardBox *cardPtr) {
    if (!frame || fw < 640 || fh < 360) return "unknown";
    CardBox localCard;
    const CardBox *card = cardPtr;
    if (!card) {
        localCard = detectGuidanceCard(frame, fw, fh, fmt);
        if (localCard.valid) card = &localCard;
    }

    if (card && card->dashboard) return "amap";
    // 1. Google Maps: pure teal-green card header day & night
    if (card && card->valid) {
        if (isGoogleMapsTeal(card->bgR, card->bgG, card->bgB)) return "google";
        const RectPx hr{card->x0 + 8, card->y0 + 4, std::max(card->x0 + 16, card->x1 - 8),
                        std::min(card->y1, card->y0 + (int)(fh * 0.22f))};
        int tealHits = 0, tot = 0;
        for (int y = hr.y0; y < hr.y1; y += 6) {
            for (int x = hr.x0; x < hr.x1; x += 8) {
                uint8_t r, g, b;
                readRgb(frame, fw, fmt, x, y, r, g, b);
                if (isGoogleMapsTeal(r, g, b)) tealHits++;
                tot++;
            }
        }
        if (tot >= 16 && ((float)tealHits / (float)tot >= 0.38f)) return "google";
    }

    // 2. Amap blue watermark badge in full-screen (LHD & RHD) or split-screen Dashboard
    const int fsX = (int)((uint64_t)686 * fw / 1920);
    const int fsY = (int)((uint64_t)663 * fh / 720);
    const int rhdX = (int)((uint64_t)136 * fw / 1920);
    const int rhdY = (int)((uint64_t)663 * fh / 720);
    const int spX = (int)((uint64_t)151 * fw / 1920);
    const int spY = (int)((uint64_t)569 * fh / 720);
    const int badgeW = std::max(24, (int)((uint64_t)36 * fw / 1920));
    const int badgeH = std::max(24, (int)((uint64_t)34 * fh / 720));
    const bool allowLhdBadge = (!card || !card->valid || card->side == 1);
    const bool allowRhdBadge = (!card || !card->valid || card->side == 2);
    if ((allowLhdBadge && hasBlueMapBadge(frame, fw, fh, fmt, fsX, fsY, 32, 34)) ||
        (allowRhdBadge && hasBlueMapBadge(frame, fw, fh, fmt, rhdX, rhdY, badgeW, badgeH)) ||
        (allowLhdBadge && hasBlueMapBadge(frame, fw, fh, fmt, spX, spY, 38, 36))) {
        return "amap";
    }
    if (allowRhdBadge) {
        const int rhdScanY1 = (int)((uint64_t)656 * fh / 720);
        const int rhdScanY2 = (int)((uint64_t)663 * fh / 720);
        for (int sx1920 = 84; sx1920 <= 180; sx1920 += 18) {
            const int sx = (int)((uint64_t)sx1920 * fw / 1920);
            if (hasBlueMapBadge(frame, fw, fh, fmt, sx, rhdScanY1, badgeW, badgeH) ||
                hasBlueMapBadge(frame, fw, fh, fmt, sx, rhdScanY2, badgeW, badgeH)) {
                return "amap";
            }
        }
    }

    // 3. Distinguish Amap deep navy vs Baidu/Apple neutral charcoal, Baidu expressway bright green, or daylight light card
    if (!card || !card->valid) return "unknown";
    if (isBaiduExpresswayGreen(card->bgR, card->bgG, card->bgB)) return "baidu";
    const RectPx r{card->x0, card->y0, card->x1, std::min(card->y1, card->y0 + (int)(fh * 0.24f))};
    int amapDark = 0, baiduNeutral = 0, baiduGreen = 0, samples = 0;
    for (int y = r.y0; y < r.y1; y += 4) {
        for (int x = r.x0; x < r.x1; x += 6) {
            uint8_t cR, cG, cB;
            readRgb(frame, fw, fmt, x, y, cR, cG, cB);
            const int mx = std::max(cR, std::max(cG, cB));
            const int ch = chromaOf(cR, cG, cB);
            if (isBaiduExpresswayGreen(cR, cG, cB)) {
                baiduGreen++;
            } else if ((cB <= 60 && (int)cB >= (int)cR + 6 && (int)cB > (int)cG + 3) ||
                (mx < 28 && (int)cB >= (int)cR + 3 && (int)cB >= (int)cG + 2)) {
                amapDark++;
            } else if (mx >= 22 && ((mx <= 60 && ch <= 14) || lumaOf(cR, cG, cB) >= 176)) {
                baiduNeutral++;
            }
            // Neutral very dark pixels (mx < 28 without blue bias) stay in `samples` as unknown,
            // preventing Waze/Baidu pure-black cards from opening either amap or baidu paths.
            samples++;
        }
    }
    if (samples > 30) {
        if ((float)baiduGreen / (float)samples >= 0.45f) return "baidu";
        if ((float)amapDark / (float)samples >= 0.45f) return "amap";
        if ((float)baiduNeutral / (float)samples >= 0.45f) return "baidu";
    }
    return "unknown";
}

bool detectGuidanceHeader(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt) {
    return detectCardSide(frame, fw, fh, fmt) != 0;
}

static std::vector<ParsedLane> classifyLaneSpans(const ImageRgba &cutout, bool keepPositions) {
    std::vector<ParsedLane> out;
    if (!cutout.w || !cutout.h || cutout.rgba.size() != (size_t)cutout.w * cutout.h * 4) return out;
    const int w = (int)cutout.w;
    const int h = (int)cutout.h;

    // 1. Vertical projection to segment individual lane columns (1..8 lanes)
    std::vector<int> colHits((size_t)w, 0);
    for (int x = 0; x < w; x++) {
        int hits = 0;
        for (int y = 0; y < h; y++) {
            const size_t o = ((size_t)y * w + x) * 4;
            if (cutout.rgba[o + 3] >= 64) hits++;
        }
        colHits[(size_t)x] = hits;
    }

    struct Span { int x0, x1; int maxLum; };
    std::vector<Span> spans;
    int curStart = -1;
    int gapLen = 0;
    for (int x = 0; x < w; x++) {
        if (colHits[(size_t)x] >= 2) {
            if (curStart < 0) curStart = x;
            gapLen = 0;
        } else if (curStart >= 0) {
            gapLen++;
            if (gapLen >= 3) {
                const int x1 = x - gapLen;
                if (x1 - curStart + 1 >= 6) spans.push_back({curStart, x1, 0});
                curStart = -1;
                gapLen = 0;
            }
        }
    }
    if (curStart >= 0 && (w - 1 - curStart + 1) >= 6) spans.push_back({curStart, w - 1, 0});
    if (spans.empty() || spans.size() > 10) return out;

    // 2. Measure vertical height & peak luminance per span (filter out small text labels like "未划线")
    std::vector<int> spanYMin(spans.size(), h);
    std::vector<int> spanYMax(spans.size(), -1);
    int maxSpanH = 0;
    int globalMaxLum = 1;
    for (size_t i = 0; i < spans.size(); i++) {
        int hist[256] = {};
        for (int y = 0; y < h; y++) {
            for (int x = spans[i].x0; x <= spans[i].x1; x++) {
                const size_t o = ((size_t)y * w + x) * 4;
                if (cutout.rgba[o + 3] >= 80) {
                    if (y < spanYMin[i]) spanYMin[i] = y;
                    if (y > spanYMax[i]) spanYMax[i] = y;
                }
                if (cutout.rgba[o + 3] < 100) continue;
                // Unconfirmed high-chroma pixels must not vote as bright recommended luminance.
                if (chromaOf(cutout.rgba[o], cutout.rgba[o + 1], cutout.rgba[o + 2]) >= 40) continue;
                const int lum = lumaOf(cutout.rgba[o], cutout.rgba[o + 1], cutout.rgba[o + 2]);
                ++hist[lum];
            }
        }
        // Ignore isolated compression highlights in both local and row references.
        int peak = 255, remaining = 4;
        while (peak && (remaining -= hist[peak]) > 0) --peak;
        spans[i].maxLum = peak;
        const int sh = (spanYMax[i] >= spanYMin[i]) ? (spanYMax[i] - spanYMin[i] + 1) : 0;
        if (sh > maxSpanH) maxSpanH = sh;
        if (peak > globalMaxLum) globalMaxLum = peak;
    }

    // For dim light cards where a washed-out active arrow maps slightly below 145 (120..144),
    // allow bounded relative thresholding ONLY when the row shows clear bright-vs-dim separation.
    float absLumFloor = 145.0f;
    if (globalMaxLum >= 120 && globalMaxLum < 145) {
        bool bimodal = false;
        int validPeaks = 0, minPeak = 255;
        for (size_t i = 0; i < spans.size(); ++i) {
            const int sh = (spanYMax[i] >= spanYMin[i]) ? (spanYMax[i] - spanYMin[i] + 1) : 0;
            if (maxSpanH >= 16 && sh < (int)(maxSpanH * 0.55f)) continue;
            if (spans[i].maxLum >= 35) {
                ++validPeaks;
                if (spans[i].maxLum < minPeak) minPeak = spans[i].maxLum;
            }
        }
        if (validPeaks >= 2 && minPeak * 10 <= globalMaxLum * 6) {
            bimodal = true;
        } else {
            int coreTotal = 0, coreLow = 0;
            const int lowCut = globalMaxLum * 6 / 10;
            for (size_t i = 0; i < spans.size(); ++i) {
                for (int y = spanYMin[i]; y <= spanYMax[i]; ++y) {
                    for (int x = spans[i].x0; x <= spans[i].x1; ++x) {
                        const size_t o = ((size_t)y * w + x) * 4;
                        if (cutout.rgba[o + 3] < 200) continue;
                        if (chromaOf(cutout.rgba[o], cutout.rgba[o + 1], cutout.rgba[o + 2]) >= 40) continue;
                        const int lum = lumaOf(cutout.rgba[o], cutout.rgba[o + 1], cutout.rgba[o + 2]);
                        if (lum < 40) continue;
                        ++coreTotal;
                        if (lum <= lowCut) ++coreLow;
                    }
                }
            }
            if (coreTotal >= 20 && coreLow * 5 >= coreTotal) bimodal = true;
        }
        if (bimodal) absLumFloor = std::max(108.0f, globalMaxLum * 0.75f);
    }

    // 3. Classify each lane glyph's geometry into BMW TurnDirection enum(s)
    size_t recognized = 0;
    if (keepPositions && spans.size() > 8) return out;
    for (size_t i = 0; i < spans.size() && out.size() < 8; i++) {
        if (keepPositions) out.emplace_back();
        const int x0 = spans[i].x0;
        const int x1 = spans[i].x1;
        const int sw = std::max(1, x1 - x0 + 1);
        const int yMin = spanYMin[i];
        const int yMax = spanYMax[i];
        if (yMax <= yMin) continue;
        const int sh = std::max(1, yMax - yMin + 1);
        if (sw < 6 || (maxSpanH >= 16 && sh < (int)(maxSpanH * 0.55f))) continue;

        // The stem, not the bounding-box centre, defines the turn direction.
        // A standalone right arrow has most of its ink on the LEFT.
        auto ink = [&](int x, int y) {
            return cutout.rgba[((size_t)y * w + x) * 4 + 3] >= 80;
        };
        // Ignore dashed separators and stacked text such as the unmarked
        // lane annotation: a stem must continue through the lower quarter.
        int stemSum = 0, stemCount = 0;
        for (int y = yMax - sh / 6; y <= yMax; ++y) {
            for (int x = x0; x <= x1; ++x) {
                if (ink(x, y)) { stemSum += x; ++stemCount; }
            }
        }
        if (!stemCount || sw < sh * 0.22f) continue;
        float stem = (float)stemSum / stemCount;
        // Prefer a continuous bottom stem when a second lobe biases the mean.
        int best = 0, run = 0, bestEnd = x0, second = 0;
        for (int x = x0; x <= x1; ++x) {
            int hits = 0;
            for (int y = yMax - sh / 4; y <= yMax; ++y) hits += ink(x,y);
            if (hits >= sh * 0.21f) { ++run; continue; }
            if (run > best) { second = best; best = run; bestEnd = x - 1; }
            else second = std::max(second, run);
            run = 0;
        }
        if (run > best) { second = best; best = run; bestEnd = x1; }
        else second = std::max(second, run);
        // Two comparable full-length stems are ambiguous (e.g. a text glyph).
        if (second && second * 3 >= best * 2) continue;
        if (best && (stem < bestEnd - best || stem > bestEnd + 1))
            stem = bestEnd - (best - 1) * 0.5f;
        int stemRows = 0;
        for (int y = yMax - sh / 4; y <= yMax; ++y) {
            if (ink((int)std::lround(stem), y)) ++stemRows;
        }
        if (stemRows < sh * 0.20f) continue;
        // Limit the influence of unusually tall labels in a neighbouring column.
        const int normH = std::max(sh, std::min(sh * 4 / 3, (int)std::lround(maxSpanH * 0.92f)));
        const float arm = std::max(3.0f, sh * 0.32f);
        int brightCount = 0, inkCount = 0, headCount = 0, wings = 0;
        int gaps[2] = {}, solid[2] = {}, diagonal[2] = {}, highOuter[2] = {};
        int left = 0, right = 0, tip = 0, hiL = 0, hiC = 0, hiR = 0;
        int returnL = 0, returnR = 0, crownL = 0, crownR = 0;
        bool legLowL = false, legLowR = false;
        for (int y = yMin; y <= yMax; ++y) {
            const float ny = (float)(y - yMin) / normH;
            int middle[2] = {}, outer[2] = {}, shoulder[2] = {};
            for (int x = x0; x <= x1; ++x) {
                if (!ink(x,y)) continue;
                ++inkCount;
                const size_t o = ((size_t)y * w + x) * 4;
                const int lum = lumaOf(cutout.rgba[o], cutout.rgba[o+1], cutout.rgba[o+2]);
                const bool neutralPx = chromaOf(cutout.rgba[o], cutout.rgba[o+1], cutout.rgba[o+2]) < 40;
                const bool bright = neutralPx && lum >= std::max(absLumFloor, globalMaxLum * 0.75f);
                if (neutralPx && lum >= std::max(absLumFloor * 0.96f, globalMaxLum * 0.72f)) ++brightCount;
                const float dx = x - stem;
                if (ny < 0.08f && std::fabs(dx) <= sh * 0.10f) ++tip;
                // Read the colour inside the arrowhead; a few antialiased
                // pixels at the very tip alone may be too dim.
                const int side = dx > 0;
                const float ax = std::fabs(dx) / normH;
                if (ny < 0.20f && std::fabs(dx) <= sh * 0.10f) {
                    ++headCount;
                    if (bright) ++hiC;
                }
                if (ax > 0.13f && ax < 0.31f) ++middle[side];
                if (ax >= 0.32f) ++outer[side];
                if (ax > 0.10f && ax < 0.24f) ++shoulder[side];
                if (ny < 0.13f && ax > 0.39f) ++highOuter[side];
                if (ny > 0.28f && ny < 0.52f && ax > 0.12f && ax < 0.33f &&
                    std::fabs(ax + ny - 0.55f) < 0.10f) ++diagonal[side];
                if (ny < 0.75f && dx < -arm) { ++left; if (bright) ++hiL; }
                if (ny < 0.75f && dx > arm) { ++right; if (bright) ++hiR; }
                if (ny < 0.20f && dx < -arm) ++crownL;
                if (ny < 0.20f && dx > arm) ++crownR;
                if (ny > 0.51f && ny < 0.76f && dx < -arm) { ++returnL; if (ny >= 0.68f) legLowL = true; }
                if (ny > 0.51f && ny < 0.76f && dx > arm) { ++returnR; if (ny >= 0.68f) legLowR = true; }
            }
            if (ny < 0.30f && shoulder[0] && shoulder[1]) ++wings;
            for (int side = 0; side < 2; ++side) {
                if (ny >= 0.22f && ny <= 0.54f && outer[side] && middle[side] <= normH / 16)
                    ++gaps[side];
                if (ny < 0.50f && outer[side] && middle[side] >= normH * 0.14f)
                    ++solid[side];
            }
        }
        const int minArm = std::max(5, sh * sh / 105);
        const bool hasLeft = left >= minArm;
        const bool hasRight = right >= minArm;
        // A U-turn crown can cover the stem tip, but its outer leg
        // reaches both the top and lower half. A compound branch does not.
        const bool upTip = tip >= std::max(3, sh / 7);
        const bool upHead = upTip && wings >= std::max(2, sh / 13);
        auto hook = [&](int side, int crown, int back, bool legLow) {
            return legLow && back >= minArm && gaps[side] >= std::max(2, normH / 9) &&
                (crown >= minArm || (upHead && solid[side] >= 2));
        };
        const bool uLeft = hook(0, crownL, returnL, legLowL);
        const bool uRight = hook(1, crownR, returnR, legLowR);
        const bool straight = upTip && ((!uLeft && !uRight) || upHead);
        // Reject flat-top T-shaped tags masquerading as pure STRAIGHT_ON arrows:
        // a real upward arrow widens from a narrow pointed/rounded tip, whereas a T is widest at yMin.
        if (straight && !hasLeft && !hasRight && sh >= 12 && sw >= 10) {
            auto rowSpanWidth = [&](int y) -> int {
                int lx = -1, rx = -1;
                for (int x = x0; x <= x1; ++x) {
                    if (ink(x, y)) { if (lx < 0) lx = x; rx = x; }
                }
                return lx >= 0 ? (rx - lx + 1) : 0;
            };
            const int topW = std::max(rowSpanWidth(yMin), rowSpanWidth(std::min(yMax, yMin + 1)));
            int subBarMaxW = 0;
            const int sy0 = yMin + std::max(2, sh * 22 / 100);
            const int sy1 = std::min(yMax, yMin + std::max(3, sh * 38 / 100));
            for (int y = sy0; y <= sy1; ++y) {
                subBarMaxW = std::max(subBarMaxW, rowSpanWidth(y));
            }
            if (topW * 100 >= sw * 85 && subBarMaxW * 100 <= topW * 65) continue;
        }
        auto slight = [&](int side) {
            return highOuter[side] >= minArm && diagonal[side] >= minArm &&
                solid[side] <= normH / 5 && diagonal[side] > solid[side] * 6;
        };
        ParsedLane pl;
        std::vector<std::string> dirs;
        if (straight) dirs.push_back("STRAIGHT_ON");
        if (hasLeft) dirs.push_back(uLeft ? "UTURN_LEFT" : slight(0) ? "SLIGHT_LEFT" : "LEFT");
        if (hasRight) dirs.push_back(uRight ? "UTURN_RIGHT" : slight(1) ? "SLIGHT_RIGHT" : "RIGHT");
        if (dirs.empty()) continue;

        if (dirs.size() >= 2) {
            // Evaluate compound branches independently before any whole-lane bright ratio gate,
            // so a slim recommended side branch inside a 3-way lane is never dropped.
            for (size_t d = 0; d < dirs.size(); d++) {
                const std::string &dn = dirs[d];
                const int minBright = std::max(4, normH * normH / 220);
                const bool branchHi = dn == "STRAIGHT_ON"
                    ? hiC >= std::max(3, minBright / 2) && hiC * 3 >= headCount
                    : dn.find("LEFT") != std::string::npos
                        ? hiL >= minBright && hiL * 3 >= left
                        : hiR >= minBright && hiR * 3 >= right;
                if (branchHi) pl.follows.push_back(dn);
                else pl.others.push_back(dn);
            }
            pl.hi = !pl.follows.empty();
        } else {
            pl.hi = brightCount >= std::max(4, normH * normH / 150) && brightCount * 8 >= inkCount;
            if (pl.hi) pl.follows = dirs;
            else pl.others = dirs;
        }
        if (keepPositions) out.back() = pl;
        else out.push_back(pl);
        ++recognized;
    }
    if (!recognized) out.clear();
    return out;
}

static bool isValidLaneCutoutImpl(const ImageRgba &cutout, const std::vector<ParsedLane> &lanes,
                                  bool strictCardBottom, bool checkSpan) {
    if (!cutout.w || !cutout.h || cutout.rgba.size() != (size_t)cutout.w * cutout.h * 4) return false;
    bool hasRealArrow = false;
    for (size_t i = 0; i < lanes.size(); ++i) {
        if (!lanes[i].follows.empty() || !lanes[i].others.empty()) { hasRealArrow = true; break; }
    }
    if (!hasRealArrow) return false;
    const int w = (int)cutout.w;
    const int h = (int)cutout.h;
    const size_t total = (size_t)w * (size_t)h;
    size_t op = 0, midChroma = 0, flatWhite = 0;
    int minX = w, maxX = -1, denseCols = 0;
    for (int x = 0; x < w; ++x) {
        int colOp = 0;
        for (int y = 0; y < h; ++y) {
            const size_t o = ((size_t)y * (size_t)w + (size_t)x) * 4;
            if (cutout.rgba[o + 3] < 64) continue;
            const uint8_t cr = cutout.rgba[o], cg = cutout.rgba[o + 1], cb = cutout.rgba[o + 2];
            const int ch = chromaOf(cr, cg, cb);
            const int mn = std::min(cr, std::min(cg, cb));
            ++op;
            ++colOp;
            if (ch >= 40) ++midChroma;
            if (mn >= 235 && ch <= 20) ++flatWhite;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
        }
        if (colOp * 100 >= h * 85) ++denseCols;
    }
    if (op < 16 || maxX < minX) return false;
    // Reject colored POI / map polygon slices (real Amap arrows are neutral white/gray).
    if (midChroma * 100 >= op * 35) return false;
    // Reject giant opaque flat slabs / solid white map regions.
    if (op * 100 > total * 72) return false;
    if (op * 100 > total * 55 && flatWhite * 100 >= op * 55) return false;
    if (denseCols * 100 > w * 40) return false;
    const int spanW = maxX - minX + 1;
    // Clipped one-sided POI artifacts leave the majority of the strip empty; wide multi-lane bars stay balanced.
    if (checkSpan && strictCardBottom && w >= 64 && spanW * 100 < w * 55) return false;
    if ((float)w > (float)h * 5.2f && ((checkSpan && spanW * 100 < w * 70) || midChroma * 100 >= op * 25)) return false;
    return true;
}

bool isValidLaneCutout(const ImageRgba &cutout, const std::vector<ParsedLane> &lanes,
                       bool strictCardBottom) {
    return isValidLaneCutoutImpl(cutout, lanes, strictCardBottom, true);
}

std::vector<ParsedLane> classifyLaneArrows(const ImageRgba &cutout, bool /*isDarkCard*/) {
    return classifyLaneSpans(cutout, false);
}

bool extractLaneCutout(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt,
                       const VisionConfig &cfg, LaneResult *out, int precomputedSide,
                       const CardBox *cardPtr, const JunctionResult *juncPtr) {
    out->active = false;
    out->appName = detectNavApp(frame, fw, fh, fmt, cardPtr);
    out->roiName.clear();
    out->box = RoiPct();
    out->img = ImageRgba();
    out->lanes.clear();
    if (!frame || !cfg.laneEnabled) return false;

    CardBox localCard;
    const CardBox *card = cardPtr;
    if (!card && precomputedSide != 0) {
        localCard = detectGuidanceCard(frame, fw, fh, fmt);
        if (localCard.valid) card = &localCard;
    }
    const int side = precomputedSide >= 0 ? precomputedSide : (card ? card->side : 0);
    const bool rhd = (side == 2);
    auto adj = [&](const RoiPct &r) -> RoiPct { return rhd ? mirrorRoiX(r) : r; };
    bool isDark = true;

    auto acceptLane = [&](const RoiPct &roi, const char *tag, bool matchCardBg = false,
                          int dashPol = 0, int *bgLumaOut = nullptr) -> bool {
        if (roi.w < 6.0f || roi.h < 4.0f || roi.y >= 96.0f) return false;
        const bool strictCardBottom = (std::string(tag) == "laneCardBottom" || std::string(tag) == "laneCardBottom_rhd");
        LaneColumns columns;
        if (tryExtractLaneRoi(frame, fw, fh, fmt, roi, &out->img, &isDark, &out->box, card, matchCardBg, card && card->dashboard, &columns, card && card->dashboard ? out : nullptr, dashPol, bgLumaOut)) {
            out->detail = "classify";
            out->lanes = classifyLaneSpans(out->img, true);
            if (out->lanes.empty()) return false;
            const bool hasDisplay = !columns.display.empty();
            if (!isValidLaneCutoutImpl(out->img, out->lanes, hasDisplay ? false : strictCardBottom, !hasDisplay)) {
                out->detail = "cutout_guard";
                out->lanes.clear();
                return false;
            }
            if (!columns.display.empty()) {
                ImageRgba displayImg;
                displayImg.w = out->img.w;
                displayImg.h = out->img.h;
                displayImg.rgba = columns.display;
                if (!isValidLaneCutout(displayImg, out->lanes, strictCardBottom)) {
                    out->detail = "cutout_guard";
                    out->lanes.clear();
                    return false;
                }
            }
            if (!columns.restore(out->lanes)) out->lanes.clear();
            else if (!columns.display.empty()) {
                out->img.rgba.swap(columns.display);
                out->img.hash = fnv1a_64(out->img.rgba.data(), out->img.rgba.size());
            }
            out->detail = "";
            out->active = true;
            out->roiName = tag;
            return true;
        }
        return false;
    };

    if (card && card->dashboard) {
        // Old web calibrations stored the previous default, above the lane strip.
        const RoiPct &r = cfg.laneDashboard;
        const bool legacy = r.x == 71 && r.y == 26 && r.w == 22 && r.h == 11;
        RoiPct base = adj(legacy ? VisionConfig().laneDashboard : r);
        const char *tag = rhd ? "laneDashboard_rhd" : "laneDashboard";
        int baseBgLuma = -1;
        if (acceptLane(base, tag, false, 0, &baseBgLuma)) return true;
        // Stay inside the tile. Never widen the search into the lyrics row.
        const auto reason = out->detail;
        const int match = out->backgroundPct;
        for (int offset : {-8,8,-16}) {
            RoiPct probe = base;
            probe.y += offset / 7.2f;
            if (probe.y < 32 || probe.y + probe.h > 50) continue;
            if (acceptLane(probe,tag)) {
                if (!out->lanes.empty() && out->box.h >= 6.0f) {
                    out->searchOffset = int(std::lround(offset*int(fh)/720.0));
                    return true;
                }
                out->active = false;
                out->roiName.clear();
                out->lanes.clear();
            }
        }
        // Bounded opposite-polarity retry ONLY for borderline translucent mid-tone cards (125..165).
        if (baseBgLuma >= 125 && baseBgLuma <= 165) {
            const int altPol = (baseBgLuma >= 145) ? 1 : -1;
            if (acceptLane(base, tag, false, altPol)) return true;
        }
        out->detail = reason;
        out->backgroundPct = match;
        return false;
    }

    // 1. Dynamic anchor below detected 2D/3D junction diagram (handles normal AND UI-shifted bottom lane bars)
    if (juncPtr && juncPtr->active && juncPtr->box.w >= 10.0f) {
        const float jBot = juncPtr->box.y + juncPtr->box.h;
        if (jBot < 95.5f) {
            // When UI is shifted down by top toolbar (jBot >= 86%), allow scanning down to 99.2% for bottom lane bar
            const float botCap = (jBot >= 86.0f) ? 99.2f : 95.6f;
            const float sjTop = jBot + (jBot >= 86.0f ? 0.6f : 1.4f);
            const float sjH = std::min(11.5f, botCap - sjTop);
            if (sjH >= 4.2f) {
                RoiPct subJClean{juncPtr->box.x + 2.0f, sjTop, std::max(8.0f, juncPtr->box.w - 4.0f), sjH};
                if (acceptLane(subJClean, rhd ? "laneSubJunction_rhd" : "laneSubJunction", true)) return true;
            }
            RoiPct subJ{juncPtr->box.x + 1.0f, jBot + 0.6f, std::max(8.0f, juncPtr->box.w - 2.0f), std::min(12.0f, std::max(96.2f, botCap) - (jBot + 0.6f))};
            if (acceptLane(subJ, rhd ? "laneSubJunction_rhd" : "laneSubJunction", true)) return true;
            RoiPct subJWide{juncPtr->box.x, jBot + 0.2f, juncPtr->box.w, std::min(11.5f, std::max(96.2f, botCap) - (jBot + 0.2f))};
            if (acceptLane(subJWide, rhd ? "laneSubJunction_rhd" : "laneSubJunction", false)) return true;
        }
        if (card && card->valid) {
            const float cY = std::min(89.0f, jBot + 0.6f);
            RoiPct cardBotJ{card->pct.x + 1.8f, cY, std::max(14.0f, card->pct.w - 3.6f), std::min(12.5f, 99.0f - cY)};
            if (acceptLane(cardBotJ, rhd ? "laneBelowJunction_rhd" : "laneBelowJunction", true)) return true;
        }
    }

    // 2. Dynamic anchor to detected guidance card bottom (adapts to 10.25" & 12.3", LHD & RHD, normal & shifted cards)
    if (card && card->valid && card->pct.w >= 14.0f) {
        // The toolbar moves the whole card by 18% of screen height.
        // On highways the service banner can truncate the detected card.
        if (card->pct.y >= 16 && card->pct.y <= 23 &&
            card->pct.y + card->pct.h < 60 && (!juncPtr || !juncPtr->active) &&
            acceptLane(adj(RoiPct{10.5f,49.7f,29.0f,10.8f}),
                       rhd ? "laneUpperShifted_rhd" : "laneUpperShifted", true)) return true;
        const float botPct = card->pct.y + card->pct.h;
        // Inset x by 2.0% and bottom by 1.2% so rounded bottom corners never touch bright daytime map!
        const float safeBot = botPct - 1.2f;
        const float innerTopTight = std::max(card->pct.y + 14.0f, botPct - 10.4f);
        if (safeBot - innerTopTight >= 4.5f) {
            RoiPct innerBotTight{card->pct.x + 2.0f, innerTopTight, std::max(12.0f, card->pct.w - 4.0f), safeBot - innerTopTight};
            if (acceptLane(innerBotTight, rhd ? "laneCardBottom_rhd" : "laneCardBottom", false)) return true;
        }
        const float innerTop = std::max(card->pct.y + 14.0f, botPct - 13.0f);
        if (safeBot - innerTop >= 5.0f) {
            RoiPct innerBot{card->pct.x + 2.0f, innerTop, std::max(12.0f, card->pct.w - 4.0f), safeBot - innerTop};
            if (acceptLane(innerBot, rhd ? "laneCardBottom_rhd" : "laneCardBottom", false)) return true;
        }
        if (botPct + 0.5f < 94.0f) {
            RoiPct subCard{card->pct.x + 2.0f, botPct + 0.5f, std::max(12.0f, card->pct.w - 4.0f), std::min(11.5f, 96.0f - (botPct + 0.5f))};
            if (acceptLane(subCard, rhd ? "laneSubCard_rhd" : "laneSubCard", true)) return true;
        }
    }

    // 3. Fallback to configured ROIs (supports manual Web calibration overrides)
    if (side != 0) {
        // Narrow inset avoids the rounded lower corners and adjacent map.
        if (card && card->valid && card->pct.y < 10.0f &&
            acceptLane(adj(RoiPct{10.5f,32.8f,29.0f,9.0f}), rhd ? "laneUpper_rhd" : "laneUpper", true)) return true;
        if (acceptLane(adj(cfg.laneUpper), rhd ? "laneUpper_rhd" : "laneUpper", true)) return true;
        // Respect explicit custom crops, but expand the old default past the arrow stems.
        RoiPct shifted = cfg.laneUpperShifted;
        if (shifted.y == 45 && shifted.h == 10.8f) shifted.y = 49.7f;
        if (acceptLane(adj(shifted), rhd ? "laneUpperShifted_rhd" : "laneUpperShifted", true)) return true;
        if (acceptLane(adj(cfg.laneLower), rhd ? "laneLower_rhd" : "laneLower", true)) return true;
        if (acceptLane(adj(cfg.laneLowerMid), rhd ? "laneLowerMid_rhd" : "laneLowerMid", true)) return true;
    }
    return false;
}

// Test the opposite panel only for near-square candidates. Music playing
// in the background, a square map or a lone horizontal line is insufficient.
static bool playerPanel(const uint8_t *frame,int w,int h,PixelFormat fmt,int side) {
    const int x0 = side==1 ? w/2 : w/7, x1 = side==1 ? w*6/7 : w/2;
    const int gap = std::max(4,h/90), step = std::max(2,w/480);
    auto lum = [&](int x,int y) {
        uint8_t r,g,b;
        readRgb(frame,w,fmt,x,y,r,g,b);
        return lumaOf(r,g,b);
    };
    int peak = 0, bar = 0;
    for (int y=h/4; y<h*4/5; y+=2) {
        int run = 0;
        for (int x=x0; x<x1; x+=step) {
            const int mid = lum(x,y);
            if (mid>lum(x,y-gap)+30 && mid>lum(x,y+gap)+30) run+=step;
            else run=0;
            if (run>peak) { peak=run; bar=y; }
        }
    }
    if (peak<w/6) return false;
    int hits=0;
    for (int y=std::max(0,bar-h/4); y<std::min(h,bar+h/4); y+=2) {
        if (std::abs(y-bar)<h/24) continue;
        int n=0, len=0, prev=-w;
        for (int x=x0; x<x1; x+=step) {
            if (lum(x,y)>185) len+=step;
            else {
                if (len>=w/175 && len<=w/20 && x-prev>w/24) { ++n; prev=x; }
                len=0;
            }
        }
        if (n>=3 && n<=5 && ++hits>=3) return true;
    }
    return false;
}

bool extractJunction3d(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt,
                       const VisionConfig &cfg, JunctionResult *out, int precomputedSide,
                       const CardBox *cardPtr) {
    out->active = false;
    out->roiName.clear();
    out->box = RoiPct();
    out->img = ImageRgba();
    out->media = false;
    out->aspect = 0;
    if (!frame || !cfg.junctionEnabled) return false;

    CardBox localCard;
    const CardBox *card = cardPtr;
    if (!card && precomputedSide != 0) {
        localCard = detectGuidanceCard(frame, fw, fh, fmt);
        if (localCard.valid) card = &localCard;
    }
    const int side = precomputedSide >= 0 ? precomputedSide : (card ? card->side : 0);
    const bool rhd = (side == 2);
    auto adj = [&](const RoiPct &r) -> RoiPct { return rhd ? mirrorRoiX(r) : r; };

    if (card && card->dashboard) return false;
    auto accept = [&]() {
        const auto &b = out->box;
        out->aspect = b.w*fw/std::max(1.f,b.h*fh);
        if (std::fabs(out->aspect-1.f)<0.16f && playerPanel(frame,fw,fh,fmt,side)) {
            out->media = true;
            out->active = false;
            out->roiName.clear();
            out->img = ImageRgba();
            return false;
        }
        return true;
    };
    // 1. Adaptive connected-band search inside dynamically anchored guidance card (handles night teal/cyan & shifted headers)
    if (card && card->valid) {
        if (findAdaptiveJunctionInCard(frame, fw, fh, fmt, *card, &out->img, &out->box)) {
            out->active = true;
            out->roiName = rhd ? "junctionAdaptive_rhd" : "junctionAdaptive";
            return accept();
        }
    }

    // 2. Fallback to configured ROIs (supports manual Web calibration overrides)
    if (card && card->valid) {
        if (tryExtractJunctionRoi(frame, fw, fh, fmt, adj(cfg.junction3d), rhd, &out->img, &out->box)) {
            out->active = true;
            out->roiName = rhd ? "junction3d_rhd" : "junction3d";
            return accept();
        }
        if (tryExtractJunctionRoi(frame, fw, fh, fmt, adj(cfg.junction3dShifted), rhd, &out->img, &out->box)) {
            out->active = true;
            out->roiName = rhd ? "junction3dShifted_rhd" : "junction3dShifted";
            return accept();
        }
    }
    return false;
}

void makePreviewRgb24(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt,
                      uint32_t pw, uint32_t ph, std::vector<uint8_t> *outRgb) {
    outRgb->assign((size_t)pw * (size_t)ph * 3, 0);
    if (!frame || !fw || !fh || !pw || !ph) return;
    for (uint32_t dy = 0; dy < ph; dy++) {
        const int sy = (int)((uint64_t)dy * fh / ph);
        for (uint32_t dx = 0; dx < pw; dx++) {
            const int sx = (int)((uint64_t)dx * fw / pw);
            uint8_t r, g, b;
            readRgb(frame, fw, fmt, sx, sy, r, g, b);
            const size_t o = ((size_t)dy * pw + dx) * 3;
            (*outRgb)[o] = r;
            (*outRgb)[o + 1] = g;
            (*outRgb)[o + 2] = b;
        }
    }
}

// Retain card side and confirmed geometry across turns, never the old pixels.
void VisionPipeline::advanceTurn() {
    laneHitStreak_ = laneMissStreak_ = 0;
    laneCommitted_ = false;
    laneSignature_.clear();
    lastLane_ = LaneResult();
    freshJunction_ = juncCommitted_;
    juncCommitted_ = false;
    juncHitStreak_ = juncMissStreak_ = 0;
    lastJunc_ = JunctionResult();
}

void VisionPipeline::reset() {
    freshJunction_ = false;
    pendingSide_ = 0;
    dashboard_ = false;
    laneSignature_.clear();
    lockedSide_ = 0;
    sideConfirmStreak_ = 0;
    oppSideStreak_ = 0;
    laneHitStreak_ = 0;
    laneMissStreak_ = 0;
    laneCommitted_ = false;
    lastLane_ = LaneResult();
    juncHitStreak_ = 0;
    juncMissStreak_ = 0;
    juncCommitted_ = false;
    lastJunc_ = JunctionResult();
}

// A toolbar can move an already confirmed diagram vertically. Match the
// normalized crops before carrying confirmation over to the new position.
static bool sameMovedJunction(const JunctionResult &prev, const JunctionResult &cur) {
    const auto &a = prev.img, &b = cur.img;
    const float dy = std::fabs(prev.box.y - cur.box.y);
    if (!prev.active || dy < 2 || dy > 22 ||
        std::fabs(prev.box.x - cur.box.x) >= 2 || std::fabs(prev.box.w - cur.box.w) >= 3 ||
        std::fabs(prev.box.h - cur.box.h) >= 4 ||
        a.w != b.w || a.h != b.h || a.rgba.empty() || a.rgba.size() != b.rgba.size()) return false;
    int matches = 0, total = 0;
    for (uint32_t y = 4; y < a.h; y += 8) {
        for (uint32_t x = 4; x < a.w; x += 8) {
            const size_t i = (size_t(y) * a.w + x) * 4;
            const int diff = std::abs(a.rgba[i] - b.rgba[i]) +
                std::abs(a.rgba[i+1] - b.rgba[i+1]) + std::abs(a.rgba[i+2] - b.rgba[i+2]);
            if (diff <= 60) ++matches;
            ++total;
        }
    }
    return total && matches * 4 >= total * 3;
}

void VisionPipeline::processFrame(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt,
                                  const VisionConfig &cfg, bool wantLane, bool wantJunction,
                                  LaneResult *laneOut, JunctionResult *juncOut, int *sideOut,
                                  CardBox *cardOut) {
    const bool needLane = wantLane && cfg.laneEnabled;
    const bool needJunc = wantJunction && cfg.junctionEnabled;
    CardBox card = (needLane || needJunc) ? detectGuidanceCard(frame, fw, fh, fmt) : CardBox();

    // A volume popup can cover the badge or the tile seam. Revalidate the
    // current frame against the confirmed tile instead of freezing old pixels.
    if (dashboard_ && !card.dashboard && needLane && laneCommitted_ && frame) {
        CardBox tile;
        tile.side = lastLane_.roiName == "laneDashboard_rhd" ? 2 : 1;
        tile.dashboard = tile.valid = true;
        LaneResult check;
        if (hasCarplayDock(frame, fw, fh, fmt, tile.side) &&
            extractLaneCutout(frame, fw, fh, fmt, cfg, &check, tile.side, &tile) &&
            check.roiName == lastLane_.roiName &&
            (!check.lanes.empty() || check.img.hash == lastLane_.img.hash))
            card = tile;
    }
    if (card.dashboard != dashboard_) {
        // Reacquire the card without invalidating a verified row or junction.
        lockedSide_ = pendingSide_ = sideConfirmStreak_ = oppSideStreak_ = 0;
        dashboard_ = card.dashboard;
    }
    if (!card.valid) sideConfirmStreak_ = 0;
    if (card.valid && (card.side == 1 || card.side == 2)) {
        if (lockedSide_ == 0) {
            if (pendingSide_ != card.side) sideConfirmStreak_ = 0;
            pendingSide_ = card.side;
            if (++sideConfirmStreak_ >= 3) lockedSide_ = card.side;
        } else if (card.side == lockedSide_) {
            oppSideStreak_ = 0;
        } else {
            oppSideStreak_++;
            if (oppSideStreak_ >= 12) {
                lockedSide_ = card.side;
                oppSideStreak_ = 0;
            } else {
                card = CardBox(); // reject opposite-side false hit while locked
            }
        }
    }

    const int side = card.valid ? card.side : 0;
    const std::string appName = (needLane || needJunc)
        ? detectNavApp(frame, fw, fh, fmt, card.valid ? &card : nullptr)
        : std::string("unknown");
    if (sideOut) *sideOut = side;
    if (cardOut) *cardOut = card;

    // 4-App routing:
    //   amap    -> junction + lane cutout
    //   baidu   -> junction only (Baidu & Apple Maps have native SOME/IP lanes)
    //   google  -> skip both (native lanes, no real-view junction)
    //   unknown -> skip both (blocks BMW Home music covers & non-nav menus)
    const bool allowJunc = needJunc && (appName == "amap" || appName == "baidu");
    const bool allowLane = needLane && (appName == "amap");

    auto sameBox = [](const RoiPct &a, const RoiPct &b) {
        return std::fabs(a.x-b.x) < 2.5f && std::fabs(a.y-b.y) < 3.5f &&
               std::fabs(a.w-b.w) < 3.5f && std::fabs(a.h-b.h) < 6.0f;
    };
    // Run junction detection FIRST so its real bottom edge anchors sub-junction lane bar search!
    JunctionResult curJunc;
    if (allowJunc) {
        if (extractJunction3d(frame, fw, fh, fmt, cfg, &curJunc, side, card.valid ? &card : nullptr)) {
            if (freshJunction_ && sameBox(curJunc.box, pendingJunction_)) juncHitStreak_ = 1;
            if (!sameBox(curJunc.box,pendingJunction_)) {
                const bool expanding = !juncCommitted_ && juncHitStreak_ == 1 &&
                    std::fabs(curJunc.box.x - pendingJunction_.x) < 2.5f &&
                    std::fabs(curJunc.box.y - pendingJunction_.y) < 4.0f &&
                    std::fabs(curJunc.box.w - pendingJunction_.w) < 3.5f &&
                    curJunc.box.h >= pendingJunction_.h - 4.0f &&
                    curJunc.box.h <= pendingJunction_.h + 22.0f;
                juncHitStreak_ = (expanding || (juncCommitted_ && sameMovedJunction(lastJunc_, curJunc))) ? 1 : 0;
                juncCommitted_ = false;
            }
            pendingJunction_ = curJunc.box;
            juncHitStreak_++;
            juncMissStreak_ = 0;
            if (juncHitStreak_ >= 2) {
                juncCommitted_ = true;
                lastJunc_ = curJunc;
            }
        } else {
            juncMissStreak_++;
            juncHitStreak_ = 0;
            if (curJunc.media || juncMissStreak_ >= 4) {
                juncCommitted_ = false;
                lastJunc_ = JunctionResult();
            }
        }
    } else {
        juncHitStreak_ = 0;
        juncMissStreak_++;
        if (!needJunc || juncMissStreak_ >= 4) {
            juncCommitted_ = false;
            lastJunc_ = JunctionResult();
        }
    }

    freshJunction_ = false;
    LaneResult sample;
    if (allowLane && !curJunc.media) {
        LaneResult &cur = sample;
        const JunctionResult *jRef = curJunc.active ? &curJunc : (juncCommitted_ ? &lastJunc_ : nullptr);
        if (extractLaneCutout(frame, fw, fh, fmt, cfg, &cur, side, card.valid ? &card : nullptr, jRef)) {
            cur.appName = appName;
            auto rowKey = [](const LaneResult &result) {
                std::string key;
                for (const auto &lane : result.lanes) {
                    key += lane.glyphW ? '#' : '|';
                    for (const auto &d : lane.follows) key += "+" + d;
                    for (const auto &d : lane.others) key += "-" + d;
                }
                return key;
            };
            const std::string signature = rowKey(cur);
            if (!sameBox(cur.box,pendingLane_) || signature != laneSignature_) {
                const bool shifted = laneCommitted_ && !signature.empty() &&
                    signature == rowKey(lastLane_);
                // A missing divider may make only the OEM row ambiguous.
                // Bridge one sample at the same location, never a new turn
                // or a sustained sequence of inconsistent detections.
                const bool bridge = laneCommitted_ && laneHitStreak_ >= 2 &&
                    std::fabs(cur.box.x - lastLane_.box.x) < 2 &&
                    (cur.lanes.empty() || lastLane_.lanes.empty() ||
                     std::fabs(cur.box.y - lastLane_.box.y) > 10);
                const bool restored = laneCommitted_ && laneHitStreak_ == 1 &&
                    sameBox(cur.box, lastLane_.box) && signature == rowKey(lastLane_);
                laneHitStreak_ = (shifted || restored) ? 1 : 0;
                laneCommitted_ = bridge || shifted || restored;
            }
            pendingLane_ = cur.box;
            laneSignature_ = signature;
            laneHitStreak_++;
            laneMissStreak_ = 0;
            if (laneHitStreak_ >= 2) {
                // Preserve the best full-height strip for the same maneuver.
                // JPEG noise, distance changes and shorter fallback crops must
                // not resize or rewrite the HUD texture on every capture.
                if (laneCommitted_ && !signature.empty() && signature.find('#') == std::string::npos &&
                    signature == rowKey(lastLane_) &&
                    lastLane_.img.h > 0)
                    cur.img = lastLane_.img;
                laneCommitted_ = true;
                lastLane_ = cur;
            }
        } else {
            laneMissStreak_++;
            laneHitStreak_ = 0;
            if (laneMissStreak_ >= 2) {
                laneCommitted_ = false;
                lastLane_ = LaneResult();
            }
        }
    } else {
        laneHitStreak_ = 0;
        laneMissStreak_++;
        if (curJunc.media || !needLane || appName != "unknown" || laneMissStreak_ >= 2) {
            laneCommitted_ = false;
            lastLane_ = LaneResult();
        }
    }

    if (laneOut) {
        *laneOut = laneCommitted_ ? lastLane_ : LaneResult();
        if (card.dashboard) {
            laneOut->backgroundPct = sample.backgroundPct;
            laneOut->searchOffset = sample.searchOffset;
            laneOut->detail = sample.detail;
        }
        if (laneOut->appName.empty() || laneOut->appName == "unknown") laneOut->appName = appName;
    }
    if (juncOut) {
        *juncOut = juncCommitted_ ? lastJunc_ : JunctionResult();
        juncOut->media = curJunc.media;
    }
}

}  // namespace cockpit_vision
