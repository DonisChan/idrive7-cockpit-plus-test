// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Hyperionism (ID7 Cockpit+ Contributors)
//
// Bounded in-memory JPEG/PNG cover-art decoder & square thumbnailer backed by
// stb_image.h v2.34 (Public Domain / MIT). Frees full-resolution decode buffers
// immediately after downsampling so OAP Node.js never holds transient decode heaps.

#ifndef COCKPIT_COVER_DECODE_H
#define COCKPIT_COVER_DECODE_H

#include <cstddef>
#include <cstdint>
#include <vector>

namespace cockpit_cover {

constexpr uint32_t kCoverReqMagic = 0x31525643u;   // "CVR1" LE
constexpr uint32_t kCoverRespMagic = 0x314F5643u;  // "CVO1" LE
constexpr size_t kCoverReqHeaderSize = 16;
constexpr size_t kCoverRespHeaderSize = 20;
constexpr size_t kCoverMaxInputBytes = 2u * 1024u * 1024u;
constexpr int kCoverMaxSrcSide = 1600;
constexpr uint16_t kCoverMinSide = 16;
constexpr uint16_t kCoverMaxSide = 256;

enum CoverStatus : uint16_t {
    kCoverOk = 0,
    kCoverBadRequest = 1,
    kCoverUnsupportedOrLarge = 2,
    kCoverDecodeFailed = 3,
};

enum CoverFormat : uint8_t {
    kCoverFmtUnknown = 0,
    kCoverFmtJpeg = 1,
    kCoverFmtPng = 2,
};

struct CoverResult {
    uint16_t status = kCoverDecodeFailed;
    uint16_t side = 0;
    uint8_t accent[3] = {56, 165, 245};
    uint8_t format = kCoverFmtUnknown;
    uint16_t srcW = 0;
    uint16_t srcH = 0;
    std::vector<uint8_t> rgba;
};

// Detects JPEG/PNG magic strictly (0 = unknown, 1 = jpeg, 2 = png).
uint8_t detectFormat(const uint8_t *data, size_t len);

// Decodes a bounded JPEG/PNG in memory, center-crops to square, box-averages to
// side x side RGBA (alpha=255), computes the ambient glow accent RGB, and frees
// the source buffer before returning.
bool decodeCoverThumb(const uint8_t *data, size_t len, uint16_t targetSide, CoverResult *out);

// Handles a complete wire-framed request body (after reading the 16-byte header
// and dataLen payload bytes) and serializes the 20-byte header + optional RGBA.
void encodeCoverResponse(const CoverResult &res, std::vector<uint8_t> *respOut);

// Parses a 16-byte CVR1 request header into side/dataLen. Returns false on bad magic or bounds.
bool parseCoverRequestHeader(const uint8_t *hdr, size_t hdrLen, uint16_t *sideOut, uint32_t *dataLenOut);

}  // namespace cockpit_cover

#endif  // COCKPIT_COVER_DECODE_H
