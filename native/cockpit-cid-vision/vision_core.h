// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Hyperionism (ID7 Cockpit+ Contributors)
//
// Clean-room native C++14 CID screen analysis core for BMW iDrive 7.
// Extracts transparent lane-guidance cutouts, structured BMW TurnDirection
// lane metadata (for Amap OEM native lane injection), and 3D photorealistic
// junction views from 1920x720 BGRA32 center display captures.

#ifndef COCKPIT_VISION_CORE_H
#define COCKPIT_VISION_CORE_H

#include <cstdint>
#include <string>
#include <vector>

namespace cockpit_vision {

struct RoiPct {
    float x = 0.0f;
    float y = 0.0f;
    float w = 0.0f;
    float h = 0.0f;
};

struct CardBox {
    bool valid = false;
    bool dashboard = false;
    int side = 0;  // 1 = LHD, 2 = RHD
    bool isDark = true;
    int x0 = 0;
    int y0 = 0;
    int x1 = 0;
    int y1 = 0;
    int cardBottomY = 0;
    uint8_t bgR = 0;
    uint8_t bgG = 0;
    uint8_t bgB = 0;
    RoiPct pct;
};

struct VisionConfig {
    // Calibrated defaults for 1920x720 (8:3) LHD CarPlay Amap/Baidu layouts (auto-mirrored for RHD!)
    RoiPct laneUpper = {9.5f, 32.0f, 31.5f, 10.8f};           // Regular turn card lane bar (below y=31% divider)
    RoiPct laneUpperShifted = {9.5f, 45.0f, 31.5f, 10.8f};    // +100px when top CarPlay button bar pops out
    RoiPct laneLower = {9.5f, 84.0f, 31.5f, 12.0f};           // Bottom lane bar inside Amap 3D/schematic junction card
    RoiPct laneLowerMid = {9.5f, 66.0f, 31.5f, 11.0f};        // Baidu / split lower lane fallback
    RoiPct laneDashboard = {65.0f, 37.5f, 32.0f, 11.0f};
    RoiPct junction3d = {8.2f, 25.5f, 33.8f, 58.5f};          // Full Amap 2D/3D junction graphic
    RoiPct junction3dShifted = {8.2f, 28.0f, 33.8f, 62.0f};   // When top CarPlay button bar pops out
    RoiPct junction3dDashboard = {68.5f, 11.5f, 30.5f, 48.0f}; // Legacy config only
    bool laneEnabled = true;
    bool junctionEnabled = true;
};

struct ImageRgba {
    uint32_t w = 0;
    uint32_t h = 0;
    std::vector<uint8_t> rgba;
    uint64_t hash = 0;
};

struct ParsedLane {
    bool hi = false;
    // Display-only strip in lane.rgba. Never a PMG direction or recommendation.
    int glyphX = 0, glyphW = 0;
    std::vector<std::string> follows; // BMW TurnDirection enums
    std::vector<std::string> others;
};

struct LaneResult {
    int backgroundPct = -1, searchOffset = 0;
    const char *detail = "";
    bool active = false;
    std::string appName;              // "amap", "baidu", or "unknown"
    std::string roiName;
    RoiPct box;                       // Frame-% bounding box of detected lane arrows
    ImageRgba img;
    std::vector<ParsedLane> lanes;
};

struct JunctionResult {
    bool media = false;
    float aspect = 0;
    bool active = false;
    std::string roiName;
    RoiPct box;                       // Frame-% bounding box of detected junction diagram
    ImageRgba img;
};

enum class PixelFormat {
    RGB24,
    BGRA32
};

uint64_t fnv1a_64(const uint8_t *data, size_t len);

// Identify foreground CarPlay navigation app ("amap", "google", "baidu", or "unknown").
std::string detectNavApp(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt,
                         const CardBox *cardPtr = nullptr);

// Dynamically locate the active CarPlay guidance card (exact left/right/bottom edges,
// automatically adapting to 10.25" & 12.3" screens, LHD & RHD, and CarPlay Dock width).
CardBox detectGuidanceCard(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt);

// Detect whether the CarPlay guidance header card sits on the left (1 = LHD), right (2 = RHD), or none (0).
int detectCardSide(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt);

// Detect whether the CarPlay guidance header card is present on either LHD or RHD side
// (supports Amap deep-navy, Baidu charcoal-black, and daylight light cards).
bool detectGuidanceHeader(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt);

// Segment transparent lane cutout into individual lanes and classify directions
// into BMW TurnDirection enum names for OEM native lane injection.
std::vector<ParsedLane> classifyLaneArrows(const ImageRgba &cutout, bool isDarkCard);

// Validate extracted lane cutout before restoring glyph columns onto the HUD.
bool isValidLaneCutout(const ImageRgba &cutout, const std::vector<ParsedLane> &lanes,
                       bool strictCardBottom);

// Extract transparent RGBA lane cutout + structured lane list (dynamic card/junction anchor + ROI fallback).
bool extractLaneCutout(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt,
                       const VisionConfig &cfg, LaneResult *out, int precomputedSide = -1,
                       const CardBox *card = nullptr, const JunctionResult *junc = nullptr);

// Detect and bilinearly downscale 2D/3D junction view (320x280 RGBA), supporting daylight green
// & nighttime teal/cyan diagrams, adaptive vertical search, excluding Dashboard.
bool extractJunction3d(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt,
                       const VisionConfig &cfg, JunctionResult *out, int precomputedSide = -1,
                       const CardBox *card = nullptr);

// Downscale full frame to 640x240 RGB24 for on-demand phone calibration preview.
void makePreviewRgb24(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt,
                      uint32_t pw, uint32_t ph, std::vector<uint8_t> *outRgb);

// Stateful temporal debouncer (2-frame confirm on/off to eliminate flicker).
class VisionPipeline {
public:
    void reset();
    void advanceTurn();
    int lockedSide() const { return lockedSide_; }
    int oppositeHits() const { return oppSideStreak_; }
    bool needsConfirmation() const {
        return laneHitStreak_ == 1 || juncHitStreak_ == 1 ||
               (laneCommitted_ && laneMissStreak_ == 1) ||
               (juncCommitted_ && juncMissStreak_ == 1);
    }
    void processFrame(const uint8_t *frame, uint32_t fw, uint32_t fh, PixelFormat fmt,
                      const VisionConfig &cfg, bool wantLane, bool wantJunction,
                      LaneResult *laneOut, JunctionResult *juncOut, int *sideOut = nullptr,
                      CardBox *cardOut = nullptr);

private:
    int pendingSide_ = 0;
    bool dashboard_ = false;
    bool freshJunction_ = false;
    RoiPct pendingLane_, pendingJunction_;
    std::string laneSignature_;
    int lockedSide_ = 0;
    int sideConfirmStreak_ = 0;
    int oppSideStreak_ = 0;

    int laneHitStreak_ = 0;
    int laneMissStreak_ = 0;
    bool laneCommitted_ = false;
    LaneResult lastLane_;

    int juncHitStreak_ = 0;
    int juncMissStreak_ = 0;
    bool juncCommitted_ = false;
    JunctionResult lastJunc_;
};

}  // namespace cockpit_vision

#endif
