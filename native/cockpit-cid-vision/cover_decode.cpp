// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Hyperionism (ID7 Cockpit+ Contributors)

#include "cover_decode.h"

#include <algorithm>
#include <cmath>
#include <cstring>

#if defined(__GLIBC__)
#include <malloc.h>
#endif

#define STB_IMAGE_IMPLEMENTATION
#define STBI_NO_STDIO
#define STBI_ONLY_JPEG
#define STBI_ONLY_PNG
#define STBI_NO_LINEAR
#define STBI_NO_HDR
#define STBI_MAX_DIMENSIONS 1600

#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wunused-function"
#pragma GCC diagnostic ignored "-Wsign-compare"
#if defined(__GNUC__) && __GNUC__ >= 7
#pragma GCC diagnostic ignored "-Wimplicit-fallthrough"
#endif
#include "stb_image.h"
#pragma GCC diagnostic pop

namespace cockpit_cover {

namespace {

inline uint16_t readU16Le(const uint8_t *p) {
    return (uint16_t)((uint16_t)p[0] | ((uint16_t)p[1] << 8));
}

inline uint32_t readU32Le(const uint8_t *p) {
    return (uint32_t)p[0] |
           ((uint32_t)p[1] << 8) |
           ((uint32_t)p[2] << 16) |
           ((uint32_t)p[3] << 24);
}

inline void writeU16Le(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)(v & 0xFFu);
    p[1] = (uint8_t)((v >> 8) & 0xFFu);
}

inline void writeU32Le(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xFFu);
    p[1] = (uint8_t)((v >> 8) & 0xFFu);
    p[2] = (uint8_t)((v >> 16) & 0xFFu);
    p[3] = (uint8_t)((v >> 24) & 0xFFu);
}

inline uint8_t clampByte(int v) {
    if (v < 0) return 0;
    if (v > 255) return 255;
    return (uint8_t)v;
}

// Exact parity with image_decode.js shrinkSquare(): center-crop square, box-average
// downsample to side x side opaque RGBA, and compute saturated ambient glow accent.
void shrinkSquare(const uint8_t *rgba, int sw, int sh, uint16_t side, CoverResult *out) {
    const int s = std::min(sw, sh);
    const int ox = (sw - s) >> 1;
    const int oy = (sh - s) >> 1;
    const double k = (double)s / (double)side;

    out->side = side;
    out->rgba.resize((size_t)side * (size_t)side * 4u);
    uint8_t *dst = out->rgba.data();

    double sumR = 0.0, sumG = 0.0, sumB = 0.0, sumW = 0.0;
    for (int y = 0; y < (int)side; ++y) {
        const int y0 = (int)std::floor((double)y * k);
        const int y1 = std::max(y0 + 1, std::min(s, (int)std::floor((double)(y + 1) * k)));
        for (int x = 0; x < (int)side; ++x) {
            const int x0 = (int)std::floor((double)x * k);
            const int x1 = std::max(x0 + 1, std::min(s, (int)std::floor((double)(x + 1) * k)));
            uint32_t r = 0, g = 0, b = 0, c = 0;
            for (int yy = y0; yy < y1; ++yy) {
                const uint8_t *row = rgba + (((size_t)(oy + yy) * (size_t)sw) + (size_t)(ox + x0)) * 4u;
                for (int xx = x0; xx < x1; ++xx, row += 4) {
                    r += row[0];
                    g += row[1];
                    b += row[2];
                    ++c;
                }
            }
            const size_t o = ((size_t)y * (size_t)side + (size_t)x) * 4u;
            const int pr = c ? (int)std::llround((double)r / (double)c) : 0;
            const int pg = c ? (int)std::llround((double)g / (double)c) : 0;
            const int pb = c ? (int)std::llround((double)b / (double)c) : 0;
            dst[o] = clampByte(pr);
            dst[o + 1] = clampByte(pg);
            dst[o + 2] = clampByte(pb);
            dst[o + 3] = 255;

            const int mx = std::max(pr, std::max(pg, pb));
            const int mn = std::min(pr, std::min(pg, pb));
            const double wt = 0.25 + (double)(mx - mn) / 255.0;
            sumR += (double)pr * wt;
            sumG += (double)pg * wt;
            sumB += (double)pb * wt;
            sumW += wt;
        }
    }

    int ar = sumW > 0.0 ? (int)std::llround(sumR / sumW) : 56;
    int ag = sumW > 0.0 ? (int)std::llround(sumG / sumW) : 165;
    int ab = sumW > 0.0 ? (int)std::llround(sumB / sumW) : 245;
    const int lum = std::max(ar, std::max(ag, ab));
    if (lum < 75) {
        const double boost = 75.0 / (double)std::max(12, lum);
        ar = std::min(255, (int)std::llround((double)ar * boost + 18.0));
        ag = std::min(255, (int)std::llround((double)ag * boost + 28.0));
        ab = std::min(255, (int)std::llround((double)ab * boost + 42.0));
    }
    out->accent[0] = clampByte(ar);
    out->accent[1] = clampByte(ag);
    out->accent[2] = clampByte(ab);
}

}  // namespace

uint8_t detectFormat(const uint8_t *data, size_t len) {
    if (!data || len < 16) return kCoverFmtUnknown;
    if (data[0] == 0xFF && data[1] == 0xD8) return kCoverFmtJpeg;
    if (len >= 24 && data[0] == 0x89 && data[1] == 0x50 && data[2] == 0x4E && data[3] == 0x47) {
        return kCoverFmtPng;
    }
    return kCoverFmtUnknown;
}

bool decodeCoverThumb(const uint8_t *data, size_t len, uint16_t targetSide, CoverResult *out) {
    if (!out) return false;
    *out = CoverResult();
    if (!data || len < 16 || len > kCoverMaxInputBytes) {
        out->status = kCoverBadRequest;
        return false;
    }
    if (targetSide < kCoverMinSide || targetSide > kCoverMaxSide) {
        out->status = kCoverBadRequest;
        return false;
    }
    const uint8_t fmt = detectFormat(data, len);
    out->format = fmt;
    if (fmt == kCoverFmtUnknown) {
        out->status = kCoverUnsupportedOrLarge;
        return false;
    }

    int w = 0, h = 0, comp = 0;
    if (!stbi_info_from_memory(data, (int)len, &w, &h, &comp)) {
        out->status = kCoverDecodeFailed;
        return false;
    }
    if (w <= 0 || h <= 0 || w > kCoverMaxSrcSide || h > kCoverMaxSrcSide) {
        out->srcW = (uint16_t)std::min(std::max(w, 0), 65535);
        out->srcH = (uint16_t)std::min(std::max(h, 0), 65535);
        out->status = kCoverUnsupportedOrLarge;
        return false;
    }
    out->srcW = (uint16_t)w;
    out->srcH = (uint16_t)h;

    int dw = 0, dh = 0, dcomp = 0;
    stbi_uc *pixels = stbi_load_from_memory(data, (int)len, &dw, &dh, &dcomp, 4);
    if (!pixels || dw <= 0 || dh <= 0 || dw > kCoverMaxSrcSide || dh > kCoverMaxSrcSide) {
        if (pixels) stbi_image_free(pixels);
        out->status = kCoverDecodeFailed;
        return false;
    }

    out->srcW = (uint16_t)dw;
    out->srcH = (uint16_t)dh;
    const size_t srcBytes = (size_t)dw * (size_t)dh * 4u;
    shrinkSquare(pixels, dw, dh, targetSide, out);
    stbi_image_free(pixels);

#if defined(__GLIBC__)
    if (srcBytes >= 512u * 1024u) {
        malloc_trim(0);
    }
#else
    (void)srcBytes;
#endif

    out->status = kCoverOk;
    return true;
}

bool parseCoverRequestHeader(const uint8_t *hdr, size_t hdrLen, uint16_t *sideOut, uint32_t *dataLenOut) {
    if (!hdr || hdrLen < kCoverReqHeaderSize) return false;
    if (readU32Le(hdr) != kCoverReqMagic) return false;
    const uint16_t side = readU16Le(hdr + 4);
    const uint32_t dataLen = readU32Le(hdr + 8);
    if (side < kCoverMinSide || side > kCoverMaxSide) return false;
    if (dataLen < 16 || dataLen > kCoverMaxInputBytes) return false;
    if (sideOut) *sideOut = side;
    if (dataLenOut) *dataLenOut = dataLen;
    return true;
}

void encodeCoverResponse(const CoverResult &res, std::vector<uint8_t> *respOut) {
    if (!respOut) return;
    const uint32_t rgbaLen = (res.status == kCoverOk) ? (uint32_t)res.rgba.size() : 0u;
    respOut->resize(kCoverRespHeaderSize + rgbaLen);
    uint8_t *p = respOut->data();
    writeU32Le(p, kCoverRespMagic);
    writeU16Le(p + 4, res.status);
    writeU16Le(p + 6, res.status == kCoverOk ? res.side : 0u);
    p[8] = res.accent[0];
    p[9] = res.accent[1];
    p[10] = res.accent[2];
    p[11] = res.format;
    writeU16Le(p + 12, res.srcW);
    writeU16Le(p + 14, res.srcH);
    writeU32Le(p + 16, rgbaLen);
    if (rgbaLen > 0) {
        std::memcpy(p + kCoverRespHeaderSize, res.rgba.data(), rgbaLen);
    }
}

}  // namespace cockpit_cover
