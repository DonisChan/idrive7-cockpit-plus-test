// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Hyperionism (ID7 Cockpit+ Contributors)

#include "vision_core.h"

#include <algorithm>
#include <cassert>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <vector>

using namespace cockpit_vision;

namespace {

void fillRectBgra(std::vector<uint8_t> &img, int fw, int fh,
                  int x0, int y0, int x1, int y1,
                  uint8_t r, uint8_t g, uint8_t b) {
    x0 = std::max(0, x0); y0 = std::max(0, y0);
    x1 = std::min(fw, x1); y1 = std::min(fh, y1);
    for (int y = y0; y < y1; y++) {
        for (int x = x0; x < x1; x++) {
            const size_t o = ((size_t)y * fw + x) * 4;
            img[o] = b; img[o + 1] = g; img[o + 2] = r; img[o + 3] = 255;
        }
    }
}

void drawUpArrowBgra(std::vector<uint8_t> &img, int fw, int fh, int cx, int y0,
                     uint8_t r, uint8_t g, uint8_t b) {
    fillRectBgra(img, fw, fh, cx - 4, y0 + 14, cx + 4, y0 + 48, r, g, b);
    for (int row = 0; row < 14; row++) {
        const int hw = row + 2;
        fillRectBgra(img, fw, fh, cx - hw, y0 + row, cx + hw + 1, y0 + row + 1, r, g, b);
    }
}

void drawRightArrowBgra(std::vector<uint8_t> &img, int fw, int fh, int cx, int y0,
                        uint8_t r, uint8_t g, uint8_t b) {
    fillRectBgra(img, fw, fh, cx - 10, y0 + 14, cx - 2, y0 + 48, r, g, b);
    fillRectBgra(img, fw, fh, cx - 10, y0 + 10, cx + 14, y0 + 18, r, g, b);
    for (int col = 0; col < 10; col++) {
        const int hh = std::max(1, 10 - col);
        fillRectBgra(img, fw, fh, cx + 10 + col, y0 + 14 - hh, cx + 11 + col, y0 + 14 + hh, r, g, b);
    }
}

std::vector<uint8_t> makeNightAmapBgra(bool withLanes, bool withJunction3d, int yShift = 0) {
    const int fw = 1920, fh = 720;
    std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
    fillRectBgra(img, fw, fh, 0, 0, fw, fh, 18, 34, 46);
    fillRectBgra(img, fw, fh, 0, 0, 144, fh, 42, 46, 52);

    // Top-left Amap deep navy-black turn card
    fillRectBgra(img, fw, fh, 158, 14 + yShift, 810, 310 + yShift, 6, 10, 18);
    fillRectBgra(img, fw, fh, 200, 42 + yShift, 260, 130 + yShift, 250, 250, 250);
    fillRectBgra(img, fw, fh, 300, 56 + yShift, 520, 100 + yShift, 245, 245, 245);
    fillRectBgra(img, fw, fh, 200, 145 + yShift, 640, 178 + yShift, 230, 235, 240);

    // Thin horizontal separator highlight line (must be filtered out!)
    fillRectBgra(img, fw, fh, 195, 229 + yShift, 770, 230 + yShift, 120, 130, 145);

    if (withLanes) {
        // 4 centered lane arrows: 2 gray straight + 2 bright white right turns
        drawUpArrowBgra(img, fw, fh, 395, 240 + yShift, 96, 100, 108);
        drawUpArrowBgra(img, fw, fh, 455, 240 + yShift, 96, 100, 108);
        drawRightArrowBgra(img, fw, fh, 515, 240 + yShift, 255, 255, 255);
        drawRightArrowBgra(img, fw, fh, 575, 240 + yShift, 255, 255, 255);
    }

    if (withJunction3d) {
        for (int y = 184; y < 605; y++) {
            for (int x = 158; x < 806; x++) {
                uint8_t r, g, b;
                if (y < 300) {
                    r = (uint8_t)(24 + ((x * 3) & 31));
                    g = (uint8_t)(112 + ((y - 184) / 2));
                    b = (uint8_t)(205 - ((x / 8) & 31));
                    if (x > 260 && x < 700 && y > 210 && y < 275) {
                        r = 14; g = 148; b = 82;
                        if (((x + y) % 13) < 4) { r = 245; g = 248; b = 245; }
                    }
                } else {
                    const int dx = (x - 480);
                    r = (uint8_t)(52 + ((x * 7 + y * 3) % 45));
                    g = (uint8_t)(58 + ((y - 300) / 4));
                    b = (uint8_t)(72 + ((std::abs(dx) / 5) % 40));
                    if (std::abs(dx) < 35) { r = 20; g = 165; b = 235; }
                }
                const size_t o = ((size_t)y * fw + x) * 4;
                img[o] = b; img[o + 1] = g; img[o + 2] = r; img[o + 3] = 255;
            }
        }
    }
    return img;
}

std::vector<uint8_t> makeRhdSchematicAmapBgra() {
    const int fw = 1920, fh = 720;
    std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
    fillRectBgra(img, fw, fh, 0, 0, fw, fh, 226, 232, 236); // daylight map
    fillRectBgra(img, fw, fh, 1776, 0, fw, fh, 238, 240, 244); // RHD right CarPlay dock
    // RHD top-right Amap deep navy header (x=1112..1762, y=14..184)
    fillRectBgra(img, fw, fh, 1112, 14, 1762, 184, 12, 16, 28);
    fillRectBgra(img, fw, fh, 1150, 40, 1210, 120, 250, 250, 250);
    fillRectBgra(img, fw, fh, 1250, 50, 1500, 96, 248, 248, 248);
    fillRectBgra(img, fw, fh, 1180, 120, 1620, 158, 235, 240, 245);
    // Vector schematic junction: flat green grass + dark road + white lane borders + bright yellow arrow
    fillRectBgra(img, fw, fh, 1112, 184, 1762, 605, 108, 196, 115);
    fillRectBgra(img, fw, fh, 1370, 184, 1510, 605, 32, 34, 38);
    fillRectBgra(img, fw, fh, 1364, 184, 1370, 605, 245, 245, 245);
    fillRectBgra(img, fw, fh, 1510, 184, 1516, 605, 245, 245, 245);
    fillRectBgra(img, fw, fh, 1425, 195, 1455, 600, 252, 208, 20);
    // Bottom 1-lane bar inside the 3D junction card (y=605..696)
    fillRectBgra(img, fw, fh, 1112, 605, 1762, 696, 12, 16, 28);
    drawUpArrowBgra(img, fw, fh, 1437, 624, 255, 255, 255);
    return img;
}

}  // namespace

int main() {
    VisionConfig cfg;
    const int fw = 1920, fh = 720;

    // 1. Night Amap BGRA32 4-lane frame -> transparent cutout + structured 4 lanes (2 gray straight + 2 bright right)
    {
        auto img = makeNightAmapBgra(true, false, 0);
        assert(detectNavApp(img.data(), fw, fh, PixelFormat::BGRA32) == "amap");
        assert(detectGuidanceHeader(img.data(), fw, fh, PixelFormat::BGRA32));
        LaneResult lr;
        assert(extractLaneCutout(img.data(), fw, fh, PixelFormat::BGRA32, cfg, &lr));
        assert(lr.active && (lr.roiName == "laneCardBottom" || lr.roiName == "laneUpper") && lr.appName == "amap");
        assert(lr.img.rgba[3] == 0);
        assert(lr.lanes.size() == 4);
        assert(!lr.lanes[0].hi && !lr.lanes[1].hi);
        assert(lr.lanes[2].hi && lr.lanes[3].hi);
        JunctionResult jr;
        assert(!extractJunction3d(img.data(), fw, fh, PixelFormat::BGRA32, cfg, &jr));
    }

    // 2. Button-bar pushed-down (+108px) Amap lane bar detected via laneUpperShifted
    {
        auto shifted = makeNightAmapBgra(true, false, 108);
        LaneResult lr;
        assert(extractLaneCutout(shifted.data(), fw, fh, PixelFormat::BGRA32, cfg, &lr));
        assert(lr.active && (lr.roiName == "laneCardBottom" || lr.roiName == "laneUpperShifted"));
        auto regular = makeNightAmapBgra(true,false);
        VisionPipeline p;
        auto observe = [&](const std::vector<uint8_t> &frame) {
            p.processFrame(frame.data(),fw,fh,PixelFormat::BGRA32,cfg,true,false,&lr,nullptr,nullptr);
        };
        observe(regular); observe(regular);
        assert(lr.active);
        const float y = lr.box.y;
        observe(shifted);
        assert(lr.active && lr.box.y > y + 8);
        observe(regular);
        assert(lr.active && lr.box.y == y);
    }

    // 3. Left-aligned music lyric line inside lane ROI -> rejected by horizontal center check!
    {
        auto lyric = makeNightAmapBgra(false, false, 0);
        fillRectBgra(lyric, fw, fh, 200, 255, 340, 282, 230, 235, 240);
        LaneResult lr;
        assert(!extractLaneCutout(lyric.data(), fw, fh, PixelFormat::BGRA32, cfg, &lr));
    }

    // 4. Daylight flat map with pastel green park (R=173) & pastel blue water (R=170) -> NO 3D junction false positive!
    {
        std::vector<uint8_t> dayMap((size_t)fw * fh * 4, 255);
        fillRectBgra(dayMap, fw, fh, 0, 0, fw, fh, 238, 240, 242);
        fillRectBgra(dayMap, fw, fh, 160, 170, 500, 540, 173, 218, 168); // pastel park
        fillRectBgra(dayMap, fw, fh, 500, 170, 820, 540, 170, 208, 238); // pastel lake
        JunctionResult jr;
        assert(!extractJunction3d(dayMap.data(), fw, fh, PixelFormat::BGRA32, cfg, &jr));
    }

    // 5. 3D junction view + 4-frame disappear debounce pipeline on BGRA32
    {
        auto jImg = makeNightAmapBgra(false, true, 0);
        auto plainImg = makeNightAmapBgra(true, false, 0);
        VisionPipeline pipe;
        LaneResult lr;
        JunctionResult jr;
        pipe.processFrame(jImg.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr, &jr);
        assert(!jr.active);
        pipe.processFrame(jImg.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr, &jr);
        assert(jr.active && (jr.roiName == "junctionAdaptive" || jr.roiName == "junction3d"));
        assert(jr.img.w == 320 && jr.img.h == 280);
        pipe.processFrame(plainImg.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr, &jr);
        assert(jr.active);
        pipe.processFrame(plainImg.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr, &jr);
        assert(jr.active);
        pipe.processFrame(plainImg.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr, &jr);
        assert(jr.active);
        pipe.processFrame(plainImg.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr, &jr);
        assert(!jr.active && lr.active);
    }

    // 6. Hong Kong RHD Amap schematic green-grass/yellow-arrow junction + bottom 1-lane bar
    {
        auto rhdImg = makeRhdSchematicAmapBgra();
        assert(detectCardSide(rhdImg.data(), fw, fh, PixelFormat::BGRA32) == 2);
        assert(detectNavApp(rhdImg.data(), fw, fh, PixelFormat::BGRA32) == "amap");
        JunctionResult jr;
        assert(extractJunction3d(rhdImg.data(), fw, fh, PixelFormat::BGRA32, cfg, &jr));
        assert(jr.active && (jr.roiName == "junctionAdaptive_rhd" || jr.roiName == "junction3d_rhd"));
        LaneResult lr;
        assert(extractLaneCutout(rhdImg.data(), fw, fh, PixelFormat::BGRA32, cfg, &lr, 2, nullptr, &jr));
        assert(lr.active && (lr.roiName == "laneSubJunction_rhd" || lr.roiName == "laneLower_rhd"));
        assert(lr.lanes.size() == 1 && lr.lanes[0].hi);
    }

    // 7. RHD 10.25" G20 night Amap regular guidance card (wide right Dock 86%..100%, card 57%..85%, 2 lanes at y=47%..55%)
    {
        std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
        fillRectBgra(img, fw, fh, 0, 0, fw, fh, 18, 34, 46);
        fillRectBgra(img, fw, fh, 1650, 0, fw, fh, 232, 236, 240); // wide bright RHD CarPlay Dock (86%..100%)
        // RHD card: x=1094..1632 (57%..85%), y=16..406 (2.2%..56.4%)
        fillRectBgra(img, fw, fh, 1094, 16, 1632, 406, 10, 14, 24);
        fillRectBgra(img, fw, fh, 1130, 44, 1190, 128, 250, 250, 250);
        fillRectBgra(img, fw, fh, 1220, 56, 1520, 98, 245, 245, 245);
        fillRectBgra(img, fw, fh, 1140, 146, 1560, 182, 230, 235, 240);
        // 2 centered lane arrows inside card bottom (y=340..392)
        drawUpArrowBgra(img, fw, fh, 1326, 342, 255, 255, 255);
        drawRightArrowBgra(img, fw, fh, 1398, 342, 255, 255, 255);

        CardBox card = detectGuidanceCard(img.data(), fw, fh, PixelFormat::BGRA32);
        assert(card.valid && card.side == 2);
        assert(card.x1 <= 1648 && card.x0 >= 1080); // Must NOT clip into right Dock!
        LaneResult lr;
        assert(extractLaneCutout(img.data(), fw, fh, PixelFormat::BGRA32, cfg, &lr, card.side, &card, nullptr));
        assert(lr.active && lr.lanes.size() == 2);
    }

    // 8. RHD 10.25" night Amap 2D junction (wide right Dock 86%..100%, double-row dark header + green exit badge,
    //    nighttime TEAL/CYAN junction diagram + bottom single white lane arrow) in BOTH BGRA32 and RGB24!
    {
        std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
        fillRectBgra(img, fw, fh, 0, 0, fw, fh, 14, 24, 34);
        fillRectBgra(img, fw, fh, 1650, 0, fw, fh, 230, 234, 238); // wide bright RHD Dock
        // Double-row dark header (y=16..230, shifted lower than 25.5%!) with green exit badge
        fillRectBgra(img, fw, fh, 1094, 16, 1632, 230, 10, 14, 24);
        fillRectBgra(img, fw, fh, 1130, 42, 1190, 120, 250, 250, 250);
        fillRectBgra(img, fw, fh, 1220, 50, 1460, 95, 245, 245, 245);
        fillRectBgra(img, fw, fh, 1130, 145, 1230, 195, 18, 152, 74); // green exit badge
        fillRectBgra(img, fw, fh, 1250, 152, 1580, 192, 235, 240, 245);
        // Nighttime TEAL/CYAN 2D junction diagram (y=230..608): RGB(28, 158, 152) where B ~ G!
        fillRectBgra(img, fw, fh, 1094, 230, 1632, 608, 28, 158, 152);
        fillRectBgra(img, fw, fh, 1295, 230, 1435, 608, 30, 34, 40);   // dark asphalt
        fillRectBgra(img, fw, fh, 1289, 230, 1295, 608, 245, 245, 245);
        fillRectBgra(img, fw, fh, 1435, 230, 1441, 608, 245, 245, 245);
        fillRectBgra(img, fw, fh, 1352, 242, 1378, 598, 252, 208, 20); // yellow route arrow
        // Bottom 1-lane bar (y=608..694)
        fillRectBgra(img, fw, fh, 1094, 608, 1632, 694, 10, 14, 24);
        drawUpArrowBgra(img, fw, fh, 1363, 626, 255, 255, 255);

        VisionPipeline pipe;
        LaneResult lr;
        JunctionResult jr;
        int side = 0;
        CardBox card;
        pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr, &jr, &side, &card);
        pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr, &jr, &side, &card);
        assert(side == 2 && card.valid);
        assert(jr.active && jr.img.w == 320 && jr.img.h == 280);
        assert(lr.active && lr.lanes.size() == 1 && lr.lanes[0].hi);

        // Convert to RGB24 and verify identical detection
        std::vector<uint8_t> rgb24((size_t)fw * fh * 3, 0);
        for (size_t i = 0; i < (size_t)fw * fh; i++) {
            rgb24[i * 3 + 0] = img[i * 4 + 2];
            rgb24[i * 3 + 1] = img[i * 4 + 1];
            rgb24[i * 3 + 2] = img[i * 4 + 0];
        }
        VisionPipeline pipeRgb;
        LaneResult lr2;
        JunctionResult jr2;
        int side2 = 0;
        pipeRgb.processFrame(rgb24.data(), fw, fh, PixelFormat::RGB24, cfg, true, true, &lr2, &jr2, &side2);
        pipeRgb.processFrame(rgb24.data(), fw, fh, PixelFormat::RGB24, cfg, true, true, &lr2, &jr2, &side2);
        assert(side2 == 2 && jr2.active && lr2.active && lr2.lanes.size() == 1);
    }

    // 9. 1440x540 RHD night Amap 2D junction with darker teal RGB(18, 114, 110) + 2px cyan seam at top of bottom 1-lane bar
    {
        const uint32_t fw9 = 1440, fh9 = 540;
        std::vector<uint8_t> img((size_t)fw9 * fh9 * 4, 255);
        fillRectBgra(img, fw9, fh9, 0, 0, fw9, fh9, 14, 24, 34);
        fillRectBgra(img, fw9, fh9, 1238, 0, fw9, fh9, 230, 234, 238); // wide bright RHD Dock
        // Double-row dark header (x=820..1224, y=12..172) with green exit badge
        fillRectBgra(img, fw9, fh9, 820, 12, 1224, 172, 10, 14, 24);
        fillRectBgra(img, fw9, fh9, 848, 32, 892, 90, 250, 250, 250);
        fillRectBgra(img, fw9, fh9, 915, 38, 1095, 72, 245, 245, 245);
        fillRectBgra(img, fw9, fh9, 848, 108, 922, 146, 18, 152, 74); // green exit badge
        fillRectBgra(img, fw9, fh9, 938, 114, 1185, 144, 235, 240, 245);
        // Darker night TEAL 2D junction diagram (y=172..456): RGB(18, 114, 110) where G~B < 120!
        fillRectBgra(img, fw9, fh9, 820, 172, 1224, 456, 18, 114, 110);
        fillRectBgra(img, fw9, fh9, 972, 172, 1076, 456, 30, 34, 40);   // dark asphalt
        fillRectBgra(img, fw9, fh9, 968, 172, 972, 456, 245, 245, 245);
        fillRectBgra(img, fw9, fh9, 1076, 172, 1080, 456, 245, 245, 245);
        fillRectBgra(img, fw9, fh9, 1014, 182, 1034, 448, 252, 208, 20); // yellow route arrow
        // Bottom 1-lane bar (y=456..522) with 2px teal seam at top (y=456..458)
        fillRectBgra(img, fw9, fh9, 820, 456, 1224, 522, 10, 14, 24);
        fillRectBgra(img, fw9, fh9, 820, 456, 1224, 458, 18, 114, 110);
        drawUpArrowBgra(img, fw9, fh9, 1022, 466, 255, 255, 255);

        VisionPipeline pipe9;
        LaneResult lr9;
        JunctionResult jr9;
        int side9 = 0;
        CardBox card9;
        pipe9.processFrame(img.data(), fw9, fh9, PixelFormat::BGRA32, cfg, true, true, &lr9, &jr9, &side9, &card9);
        pipe9.processFrame(img.data(), fw9, fh9, PixelFormat::BGRA32, cfg, true, true, &lr9, &jr9, &side9, &card9);
        assert(side9 == 2 && card9.valid);
        assert(jr9.active && jr9.img.w == 320 && jr9.img.h == 280);
        assert(lr9.active && lr9.lanes.size() == 1 && lr9.lanes[0].hi);
    }

    // 10. RHD 10.25" photorealistic nighttime 3D street-view junction WITHOUT any green/cyan cartoon grass
    //     (gray concrete overpass, streetlights, dark asphalt, white lane lines + bottom single lane bar)
    {
        std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
        fillRectBgra(img, fw, fh, 0, 0, fw, fh, 14, 22, 34);        // flat night map background
        fillRectBgra(img, fw, fh, 1650, 0, fw, fh, 230, 234, 238); // wide bright RHD Dock
        // Header bar (x=1094..1632, y=16..180)
        fillRectBgra(img, fw, fh, 1094, 16, 1632, 180, 10, 14, 24);
        fillRectBgra(img, fw, fh, 1130, 42, 1190, 116, 250, 250, 250);
        fillRectBgra(img, fw, fh, 1220, 50, 1520, 96, 240, 244, 250);
        // Photorealistic neutral-gray / textured night street-view box (y=182..598, ZERO green/cyan pixels!)
        for (int y = 182; y < 598; y++) {
            for (int x = 1094; x < 1632; x++) {
                const bool upper = y < 340;
                const uint8_t stripe = (uint8_t)(((x / 8) % 2 == 0) ? 26 : 0);
                const uint8_t base = (uint8_t)(upper ? 72 : 44);
                const uint8_t lum = (uint8_t)(base + stripe + ((y / 12) % 3) * 14);
                const size_t o = ((size_t)y * fw + x) * 4;
                img[o + 0] = (uint8_t)(lum + 6);
                img[o + 1] = (uint8_t)(lum + 2);
                img[o + 2] = lum;
                img[o + 3] = 255;
            }
        }
        // Bridge deck & concrete pillars (neutral warm/cool grays, still zero cartoon green/cyan)
        fillRectBgra(img, fw, fh, 1160, 270, 1560, 320, 128, 124, 118);
        fillRectBgra(img, fw, fh, 1280, 320, 1440, 598, 56, 58, 62);
        fillRectBgra(img, fw, fh, 1348, 320, 1368, 598, 224, 212, 168);
        // Bottom 1-lane bar (y=600..692)
        fillRectBgra(img, fw, fh, 1094, 600, 1632, 692, 10, 14, 24);
        drawUpArrowBgra(img, fw, fh, 1363, 620, 255, 255, 255);

        VisionPipeline pipe10;
        LaneResult lr10;
        JunctionResult jr10;
        int side10 = 0;
        CardBox card10;
        pipe10.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr10, &jr10, &side10, &card10);
        pipe10.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr10, &jr10, &side10, &card10);
        assert(side10 == 2 && card10.valid);
        assert(jr10.active && jr10.img.w == 320 && jr10.img.h == 280);
        assert(lr10.active && lr10.lanes.size() == 1 && lr10.lanes[0].hi);

        // The toolbar pushes the same validated night junction down by 72px.
        auto shifted = img;
        fillRectBgra(shifted, fw, fh, 1094, 0, 1632, 144, 32, 40, 50);
        fillRectBgra(shifted, fw, fh, 1094, 144, 1632, 254, 10, 14, 24);
        fillRectBgra(shifted, fw, fh, 1130, 160, 1190, 218, 250, 250, 250);
        fillRectBgra(shifted, fw, fh, 1220, 168, 1520, 214, 240, 244, 250);
        for (int y = 254; y < fh; ++y)
            std::copy_n(img.data() + ((y-72)*fw+1094)*4, (1632-1094)*4,
                        shifted.data() + (y*fw+1094)*4);
        const float originalY = jr10.box.y;
        pipe10.processFrame(shifted.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr10, &jr10, &side10, &card10);
        assert(jr10.active && jr10.box.y > originalY + 5);
        pipe10.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr10, &jr10, &side10, &card10);
        assert(jr10.active && jr10.box.y == originalY);

        // A different diagram appearing below the toolbar still needs confirmation.
        for (int y = 254; y < 670; ++y)
            for (int x = 1094; x < 1632; ++x)
                for (int c = 0; c < 3; ++c)
                    shifted[(y * fw + x) * 4 + c] = 255 - shifted[(y * fw + x) * 4 + c];
        pipe10.processFrame(shifted.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr10, &jr10, &side10, &card10);
        assert(!jr10.active);
        pipe10.processFrame(shifted.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr10, &jr10, &side10, &card10);
        assert(jr10.active && jr10.box.y > originalY + 5);
    }

    // 11. RHD 10.25" daytime light-mode Amap turn card with short road text above lanes + bottom-left badge
    {
        std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
        fillRectBgra(img, fw, fh, 0, 0, fw, fh, 232, 236, 240); // daylight map
        fillRectBgra(img, fw, fh, 1650, 0, fw, fh, 244, 246, 248); // bright RHD Dock
        // Daylight white turn card (x=1094..1632, y=16..270) with road text y=110..150 and dark gray/black lanes y=195..255
        fillRectBgra(img, fw, fh, 1094, 16, 1632, 270, 248, 250, 252);
        fillRectBgra(img, fw, fh, 1130, 38, 1190, 102, 24, 30, 38);   // dark arrow
        fillRectBgra(img, fw, fh, 1215, 44, 1420, 88, 20, 24, 32);    // distance
        fillRectBgra(img, fw, fh, 1130, 118, 1340, 152, 32, 36, 44);  // short road name above lane bar
        drawUpArrowBgra(img, fw, fh, 1332, 198, 24, 28, 36);          // dark straight lane arrow
        drawUpArrowBgra(img, fw, fh, 1398, 198, 178, 184, 192);       // gray inactive lane arrow
        // Realistic 26x26 daytime RHD Amap blue badge with inner white arrow cutout at x=104..130, y=658..684
        fillRectBgra(img, fw, fh, 104, 658, 130, 684, 28, 132, 245);
        fillRectBgra(img, fw, fh, 112, 665, 122, 677, 248, 250, 252);

        VisionPipeline pipe11;
        LaneResult lr11;
        JunctionResult jr11;
        int side11 = 0;
        pipe11.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr11, &jr11, &side11);
        pipe11.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr11, &jr11, &side11);
        assert(side11 == 2);
        assert(!jr11.active);
        assert(lr11.active && lr11.appName == "amap" && lr11.lanes.size() == 2);
    }

    // 12. Negative test: RHD normal turn card over textured live city map (NO 3D junction popup) must NOT false-trigger junction
    {
        std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
        // Textured live city map across entire screen (diagonal streets, blocks, green parks, blue water)
        for (int y = 0; y < fh; y++) {
            for (int x = 0; x < fw; x++) {
                const bool road = ((x + y) % 72 < 8) || ((x - y + 2048) % 96 < 6);
                const int cell = (x / 36 + y / 28) % 3;
                const uint8_t bR = road ? 205 : (cell == 0 ? 18 : (cell == 1 ? 132 : 34));
                const uint8_t bG = road ? 210 : (cell == 0 ? 26 : (cell == 1 ? 138 : 118));
                const uint8_t bB = road ? 216 : (cell == 0 ? 38 : (cell == 1 ? 148 : 158));
                const size_t o = ((size_t)y * fw + x) * 4;
                img[o + 0] = bB;
                img[o + 1] = bG;
                img[o + 2] = bR;
                img[o + 3] = 255;
            }
        }
        fillRectBgra(img, fw, fh, 1650, 0, fw, fh, 232, 236, 240); // RHD Dock
        // Normal dark turn card at top (y=16..270), NO junction box below
        fillRectBgra(img, fw, fh, 1094, 16, 1632, 270, 12, 16, 26);
        fillRectBgra(img, fw, fh, 1130, 40, 1190, 108, 250, 250, 250);
        fillRectBgra(img, fw, fh, 1220, 48, 1500, 92, 240, 244, 248);
        drawUpArrowBgra(img, fw, fh, 1340, 200, 255, 255, 255);

        VisionPipeline pipe12;
        LaneResult lr12;
        JunctionResult jr12;
        int side12 = 0;
        pipe12.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr12, &jr12, &side12);
        pipe12.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr12, &jr12, &side12);
        assert(side12 == 2);
        assert(!jr12.active);
    }

    // 13. RHD nighttime Amap with dark-blue night map + bright white labels on LEFT half -> MUST pick side=2 (RHD), NOT side=1!
    {
        std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
        fillRectBgra(img, fw, fh, 0, 0, fw, fh, 22, 46, 72); // realistic dark-blue night map across entire screen
        // Bright white road/speed pill & labels on LEFT half (previously fooled left-first break!)
        fillRectBgra(img, fw, fh, 240, 60, 420, 102, 242, 246, 250);
        fillRectBgra(img, fw, fh, 260, 140, 480, 168, 220, 232, 242);
        // Bright RHD CarPlay Dock on far right (x=1774..1920)
        fillRectBgra(img, fw, fh, 1774, 0, fw, fh, 210, 216, 224);
        // Genuine RHD Amap deep-navy card (x=1110..1762, y=16..200) + green 2D junction + 1 bottom lane arrow
        fillRectBgra(img, fw, fh, 1110, 16, 1762, 190, 14, 26, 46);
        fillRectBgra(img, fw, fh, 1148, 42, 1205, 115, 252, 252, 252);
        fillRectBgra(img, fw, fh, 1240, 50, 1510, 96, 248, 248, 248);
        fillRectBgra(img, fw, fh, 1148, 130, 1245, 172, 22, 160, 78);
        fillRectBgra(img, fw, fh, 1260, 136, 1620, 170, 238, 242, 248);
        fillRectBgra(img, fw, fh, 1110, 190, 1762, 605, 108, 196, 115);
        fillRectBgra(img, fw, fh, 1365, 190, 1505, 605, 30, 32, 36);
        fillRectBgra(img, fw, fh, 1359, 190, 1365, 605, 245, 245, 245);
        fillRectBgra(img, fw, fh, 1505, 190, 1511, 605, 245, 245, 245);
        fillRectBgra(img, fw, fh, 1420, 200, 1450, 598, 252, 208, 20);
        fillRectBgra(img, fw, fh, 1110, 605, 1762, 694, 14, 26, 46);
        drawUpArrowBgra(img, fw, fh, 1436, 622, 255, 255, 255);

        VisionPipeline pipe13;
        LaneResult lr13;
        JunctionResult jr13;
        int side13 = 0;
        CardBox card13;
        pipe13.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr13, &jr13, &side13, &card13);
        pipe13.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr13, &jr13, &side13, &card13);
        assert(side13 == 2 && card13.valid);
        assert(jr13.active && jr13.img.w == 320 && jr13.img.h == 280);
        assert(lr13.active && lr13.lanes.size() == 1 && lr13.lanes[0].hi);
        pipe13.advanceTurn();
        pipe13.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr13, &jr13);
        assert(jr13.active && !lr13.active);
        pipe13.advanceTurn();
        std::fill(img.begin(), img.end(), 0);
        pipe13.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr13, &jr13);
        assert(!jr13.active && !lr13.active);
    }

    // 14. Negative test: Full-width dark BMW iDrive menu with multi-stroke text rows -> MUST reject card, lane & junction!
    {
        std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
        fillRectBgra(img, fw, fh, 0, 0, fw, fh, 16, 18, 24);
        // Simulate 6 full-width menu rows with multi-stroke character blocks
        for (int row = 0; row < 6; row++) {
            const int y0 = 64 + row * 96;
            for (int ch = 0; ch < 12; ch++) {
                const int cx = 220 + ch * 34;
                fillRectBgra(img, fw, fh, cx, y0, cx + 22, y0 + 4, 232, 236, 240);
                fillRectBgra(img, fw, fh, cx, y0 + 12, cx + 22, y0 + 16, 232, 236, 240);
                fillRectBgra(img, fw, fh, cx, y0 + 24, cx + 22, y0 + 28, 232, 236, 240);
                fillRectBgra(img, fw, fh, cx, y0, cx + 4, y0 + 28, 232, 236, 240);
                fillRectBgra(img, fw, fh, cx + 9, y0, cx + 13, y0 + 28, 232, 236, 240);
                fillRectBgra(img, fw, fh, cx + 18, y0, cx + 22, y0 + 28, 232, 236, 240);
            }
        }
        CardBox card14 = detectGuidanceCard(img.data(), fw, fh, PixelFormat::BGRA32);
        assert(!card14.valid);
        LaneResult lr14;
        JunctionResult jr14;
        assert(!extractLaneCutout(img.data(), fw, fh, PixelFormat::BGRA32, cfg, &lr14, 0, nullptr, nullptr));
        assert(!extractJunction3d(img.data(), fw, fh, PixelFormat::BGRA32, cfg, &jr14, 0, nullptr));
    }

    // 15. Negative test: Centered multi-stroke Chinese text row inside dark card bottom -> MUST reject via run-complexity/skipRow!
    {
        auto txt = makeNightAmapBgra(false, false, 0);
        // Draw 10 dense character-like boxes centered in lane band (x=320..650, y=242..276)
        for (int ch = 0; ch < 10; ch++) {
            const int cx = 325 + ch * 32;
            fillRectBgra(txt, fw, fh, cx, 244, cx + 22, 248, 235, 240, 245);
            fillRectBgra(txt, fw, fh, cx, 256, cx + 22, 260, 235, 240, 245);
            fillRectBgra(txt, fw, fh, cx, 268, cx + 22, 272, 235, 240, 245);
            fillRectBgra(txt, fw, fh, cx, 244, cx + 3, 272, 235, 240, 245);
            fillRectBgra(txt, fw, fh, cx + 6, 244, cx + 9, 272, 235, 240, 245);
            fillRectBgra(txt, fw, fh, cx + 12, 244, cx + 15, 272, 235, 240, 245);
            fillRectBgra(txt, fw, fh, cx + 19, 244, cx + 22, 272, 235, 240, 245);
        }
        LaneResult lr15;
        assert(!extractLaneCutout(txt.data(), fw, fh, PixelFormat::BGRA32, cfg, &lr15));
    }

    // Sparse square road-name fragments can pass the old run-count check.
    {
        auto txt = makeNightAmapBgra(false, false, 0);
        for (int x=376; x<590; x+=45) {
            fillRectBgra(txt,fw,fh,x,242,x+32,246,240,240,240);
            for (int d : {0,28}) fillRectBgra(txt,fw,fh,x+d,242,x+d+4,278,240,240,240);
        }
        LaneResult result;
        assert(!extractLaneCutout(txt.data(),fw,fh,PixelFormat::BGRA32,cfg,&result));
    }

    // 16. Google Maps teal-green card RGB(1,97,99) + sub-bar RGB(1,67,69) -> MUST identify app="google" & skip both junction & lane!
    {
        std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
        fillRectBgra(img, fw, fh, 0, 0, fw, fh, 224, 232, 236); // daytime map
        fillRectBgra(img, fw, fh, 1774, 0, fw, fh, 170, 178, 182); // RHD CarPlay Dock
        fillRectBgra(img, fw, fh, 1110, 14, 1762, 210, 1, 97, 99); // Google Maps teal-green top card
        fillRectBgra(img, fw, fh, 1150, 40, 1210, 110, 252, 252, 252);
        fillRectBgra(img, fw, fh, 1245, 48, 1480, 96, 252, 252, 252);
        fillRectBgra(img, fw, fh, 1110, 210, 1762, 294, 1, 67, 69); // Google Maps darker teal sub-bar
        drawUpArrowBgra(img, fw, fh, 1400, 224, 255, 255, 255);
        drawRightArrowBgra(img, fw, fh, 1470, 224, 160, 180, 180);

        VisionPipeline pipe16;
        LaneResult lr16;
        JunctionResult jr16;
        int side16 = 0;
        pipe16.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr16, &jr16, &side16);
        pipe16.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr16, &jr16, &side16);
        assert(side16 == 2);
        assert(lr16.appName == "google");
        assert(!jr16.active && !lr16.active);
    }

    // 17. Negative test: BMW iDrive Home screen with dark music tile + bright blue album cover on LEFT (NO CarPlay Dock!)
    {
        std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
        fillRectBgra(img, fw, fh, 0, 0, fw, fh, 14, 18, 26); // dark BMW Home background (no CarPlay Dock)
        // Left music card tile with title + bright blue album cover
        fillRectBgra(img, fw, fh, 160, 40, 740, 200, 22, 26, 36);
        fillRectBgra(img, fw, fh, 200, 70, 560, 110, 240, 244, 248);
        fillRectBgra(img, fw, fh, 160, 200, 740, 600, 20, 130, 225); // bright blue album art
        fillRectBgra(img, fw, fh, 320, 260, 580, 520, 235, 245, 255);
        CardBox card17 = detectGuidanceCard(img.data(), fw, fh, PixelFormat::BGRA32);
        assert(!card17.valid);
        VisionPipeline pipe17;
        LaneResult lr17;
        JunctionResult jr17;
        pipe17.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr17, &jr17);
        pipe17.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr17, &jr17);
        assert(!jr17.active && !lr17.active);
    }

    // A CarPlay player (unlike BMW Home) still has the Dock. The textured
    // square itself passes the night-photo test. Require playback controls.
    for (bool mirror : {false,true}) {
        std::vector<uint8_t> img(fw*fh*4,255);
        auto block = [&](int x,int y,int w,int h,int r,int g,int b) {
            if (mirror) x=fw-x-w;
            fillRectBgra(img,fw,fh,x,y,x+w,y+h,r,g,b);
        };
        block(0,0,fw,fh,36,28,41);
        block(0,0,144,720,235,236,240);
        block(220,16,420,148,10,14,24);
        for (int q=0;q<8;q++) block(258+q*31,50,24,24,238,237,236);
        for (int x=0;x<420;x+=8) for (int y=0;y<420;y+=8) {
            const int l=65+((x/8+y/8)%4)*26;
            block(220+x,164+y,8,8,l,l+3,l+7);
        }
        VisionPipeline p; LaneResult l; JunctionResult j;
        auto feed=[&]() {p.processFrame(img.data(),fw,fh,PixelFormat::BGRA32,cfg,true,true,&l,&j);};
        feed(); feed(); assert(j.active);
        block(960,392,640,6,180,180,180);
        for(int k=0;k<3;++k) block(1110+145*k,468,46,44,239,239,239);
        feed(); assert(!j.active && j.media);
        feed(); assert(!j.active && !l.active);
    }

    // 18. UI-shifted RHD Amap 2D junction (top toolbar y=0..20%, header 20..32%, green junction 32..91%, bottom 1-lane 91..99%)
    {
        std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
        fillRectBgra(img, fw, fh, 0, 0, fw, fh, 226, 232, 238); // daytime map
        fillRectBgra(img, fw, fh, 1774, 0, fw, fh, 232, 236, 240); // RHD CarPlay Dock
        fillRectBgra(img, fw, fh, 1110, 144, 1762, 232, 14, 24, 44); // shifted header (20%..32.2%)
        fillRectBgra(img, fw, fh, 1148, 162, 1200, 214, 250, 250, 250);
        fillRectBgra(img, fw, fh, 1230, 168, 1520, 206, 245, 245, 245);
        // Shifted 2D green junction (y=232..654 -> 32.2%..90.8%)
        fillRectBgra(img, fw, fh, 1110, 232, 1762, 654, 108, 196, 115);
        fillRectBgra(img, fw, fh, 1365, 232, 1505, 654, 30, 32, 36);
        fillRectBgra(img, fw, fh, 1359, 232, 1365, 654, 245, 245, 245);
        fillRectBgra(img, fw, fh, 1505, 232, 1511, 654, 245, 245, 245);
        fillRectBgra(img, fw, fh, 1420, 242, 1450, 646, 252, 208, 20);
        // Shifted bottom 1-lane bar (y=654..714 -> 90.8%..99.2%)
        fillRectBgra(img, fw, fh, 1110, 654, 1762, 714, 12, 18, 34);
        drawUpArrowBgra(img, fw, fh, 1436, 660, 255, 255, 255);

        VisionPipeline pipe18;
        LaneResult lr18;
        JunctionResult jr18;
        int side18 = 0;
        pipe18.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr18, &jr18, &side18);
        pipe18.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &lr18, &jr18, &side18);
        assert(side18 == 2);
        assert(jr18.active && jr18.img.w == 320 && jr18.img.h == 280);
        assert(lr18.active && lr18.lanes.size() == 1);
    }

    // 19. The two grey right turns on the real four-lane display must
    // not acquire an extra straight branch. Exercise compound arrows too.
    {
        auto img = makeNightAmapBgra(false,false);
        for (int x : {395,455}) drawUpArrowBgra(img,fw,fh,x,240,255,255,255);
        for (int x : {515,575}) drawRightArrowBgra(img,fw,fh,x,240,85,90,96);
        LaneResult lanes;
        assert(extractLaneCutout(img.data(),fw,fh,PixelFormat::BGRA32,cfg,&lanes));
        assert(lanes.lanes.size() == 4);
        for (int i = 0; i < 2; ++i) {
            assert(lanes.lanes[i].follows == std::vector<std::string>{"STRAIGHT_ON"});
            assert(lanes.lanes[i+2].others == std::vector<std::string>{"RIGHT"});
            assert(lanes.lanes[i+2].follows.empty());
        }
        for (int dir : {-1,1}) {
            for (bool compound : {false,true}) {
                ImageRgba glyph;
                glyph.w = 80; glyph.h = 60;
                glyph.rgba.assign(80*60*4,0);
                drawRightArrowBgra(glyph.rgba,80,60,40,4,255,255,255);
                if (compound) drawUpArrowBgra(glyph.rgba,80,60,34,0,255,255,255);
                if (dir < 0) for (int y=0;y<60;++y) for (int x=0;x<40;++x)
                    for (int k=0;k<4;++k) std::swap(glyph.rgba[(y*80+x)*4+k],glyph.rgba[(y*80+79-x)*4+k]);
                auto parsed = classifyLaneArrows(glyph,true);
                assert(parsed.size() == 1);
                assert(parsed[0].follows.size() == (compound ? 2u : 1u));
                assert(parsed[0].follows.back() == (dir < 0 ? "LEFT" : "RIGHT"));
                if (compound) assert(parsed[0].follows.front() == "STRAIGHT_ON");
            }
        }
    }

    // White straight tip, grey turn branch. The brightest pixels on the
    // shared stem must not mark the whole compound arrow as recommended.
    {
        ImageRgba glyph;
        glyph.w=80; glyph.h=60;
        glyph.rgba.assign(80*60*4,0);
        drawRightArrowBgra(glyph.rgba,80,60,40,14,75,80,90);
        drawUpArrowBgra(glyph.rgba,80,60,34,0,255,255,255);
        const auto parsed = classifyLaneArrows(glyph,true);
        assert(parsed.size()==1);
        assert(parsed[0].follows == std::vector<std::string>{"STRAIGHT_ON"});
        assert(parsed[0].others == std::vector<std::string>{"RIGHT"});
    }

    // A turn-back has a second, downward-facing stem, unlike a normal turn.
    for (int dir : {-1, 1}) {
        ImageRgba glyph;
        glyph.w = 80; glyph.h = 60;
        glyph.rgba.assign(80*60*4,0);
        const int x = 40 + 24*dir;
        fillRectBgra(glyph.rgba,80,60,36,6,44,56,255,255,255);
        fillRectBgra(glyph.rgba,80,60,std::min(x,40),5,std::max(x,40),12,255,255,255);
        fillRectBgra(glyph.rgba,80,60,x-4,6,x+4,34,255,255,255);
        for (int k=0;k<10;++k)
            fillRectBgra(glyph.rgba,80,60,x-10+k,31+k,x+10-k,32+k,255,255,255);
        const auto turns = classifyLaneArrows(glyph,true);
        assert(turns.size()==1 && turns[0].follows.size()==1);
        assert(turns[0].follows[0] == (dir < 0 ? "UTURN_LEFT" : "UTURN_RIGHT"));
    }

    // Mirror each case. Keep a full-height reference arrow next to the grey turn.
    for (int dir : {-1, 1}) {
        const std::string turn = dir < 0 ? "LEFT" : "RIGHT";
        ImageRgba g;
        g.w = 144; g.h = 64;
        auto reset = [&]() {
            g.rgba.assign(144*64*4, 0);
            drawUpArrowBgra(g.rgba,144,64,120,4,255,255,255);
        };
        auto box = [&](int x, int y, int end, int bottom, int level) {
            const int a = 45 + dir*x, b = 45 + dir*end;
            fillRectBgra(g.rgba,144,64,std::min(a,b),y,std::max(a,b)+1,bottom,level,level,level);
        };
        for (int cut : {0, 8, 10, 12}) {
            reset();
            box(-4,14,4,52-cut,82);
            box(0,12,16,20,82);
            for (int k=0;k<13;++k) box(14+k,4+k,14+k,29-k,82);
            box(-1,32,1,33,255);
            auto lanes = classifyLaneArrows(g,true);
            assert(lanes.size()==2 && !lanes[0].hi && lanes[0].others==std::vector<std::string>{turn});
        }
        for (bool diagonal : {false,true}) for (int light=0;light<4;++light) {
            reset();
            const int side = (light & 1) ? 255 : 82, up = (light & 2) ? 255 : 82;
            if (diagonal) {
                for (int k=0;k<25;++k) box(k-3,28-k,k+3,34-k,side);
                for (int k=0;k<14;++k) box(13+k,4+k,27,5+k,side);
                box(-4,30,4,52,side);
                const auto simple = classifyLaneArrows(g,true);
                assert(simple.size()==2 && (simple[0].hi ? simple[0].follows : simple[0].others)
                    == std::vector<std::string>{"SLIGHT_"+turn});
            } else {
                box(0,14,26,20,side);
                box(22,15,30,34,side);
                for(int k=0;k<10;++k) box(16+k,33+k,36-k,34+k,side);
            }
            drawUpArrowBgra(g.rgba,144,64,45,4,up,up,up);
            const auto lanes = classifyLaneArrows(g,true);
            assert(lanes.size()==2 && lanes[0].hi==(light!=0));
            std::vector<std::string> yes,no;
            ((light & 2) ? yes : no).push_back("STRAIGHT_ON");
            ((light & 1) ? yes : no).push_back((diagonal ? "SLIGHT_" : "UTURN_")+turn);
            assert(lanes[0].follows==yes && lanes[0].others==no);
        }
    }

    // 20. Dashboard: the badge stays on the left of the map. Only the
    // card position mirrors, and a bright half-map never becomes a junction.
    for (bool rhd : {false,true}) {
        std::vector<uint8_t> img((size_t)fw*fh*4,255);
        const int tile = rhd ? 0 : 1200;
        const int badge = rhd ? 760 : 178;
        fillRectBgra(img,fw,fh,tile,0,tile+720,fh,116,76,60);
        fillRectBgra(img,fw,fh,badge,544,badge+34,578,10,120,230);
        fillRectBgra(img,fw,fh,badge+8,548,badge+22,570,255,255,255);
        VisionPipeline pipe;
        LaneResult l; JunctionResult j; int side = 0;
        auto step = [&]() {
            pipe.processFrame(img.data(),fw,fh,PixelFormat::BGRA32,cfg,true,true,&l,&j,&side);
            assert(!j.active && side == (rhd ? 2 : 1));
        };
        step(); step(); assert(!l.active);
        drawUpArrowBgra(img,fw,fh,tile+360,280,255,255,255);
        step(); assert(!l.active && pipe.needsConfirmation());
        step(); assert(l.active && l.lanes.size()==1 && !pipe.needsConfirmation());
        const auto plain = img;
        for (int type : {0,1}) {
            img = plain;
            for (int x=0; x<720; ++x) {
                const int k=(x-360)/64;
                const int g=type ? k*6 : 0;
                fillRectBgra(img,fw,fh,tile+x,270,tile+x+1,349,
                             116+g+(type?0:11*k),76+g-(type?0:7*k),60+g+(type?0:7*k));
            }
            drawUpArrowBgra(img,fw,fh,tile+360,280,255,255,255);
            step(); step(); step();
            assert(l.active && l.lanes.size()==1 && l.lanes[0].hi);
        }
        img = plain;
        drawRightArrowBgra(img,fw,fh,tile+424,280,255,255,255);
        step(); assert(!l.active);
        step(); assert(l.active && l.lanes.size()==2);
        // Occlude the map badge as a volume toast would. Only current verified
        // arrows can keep the dashboard active during the occlusion.
        fillRectBgra(img,fw,fh,badge,544,badge+34,578,64,64,64);
        drawUpArrowBgra(img,fw,fh,tile+360,280,245,245,245);
        step(); assert(l.active && l.lanes.size()==2);
        step(); assert(l.active && l.lanes.size()==2);
        fillRectBgra(img,fw,fh,badge,544,badge+34,578,10,120,230);
        fillRectBgra(img,fw,fh,badge+8,548,badge+22,570,255,255,255);
        // Seven arrowheads together exceed the old rim threshold. Every
        // centreline must remain connected from head to stem.
        fillRectBgra(img,fw,fh,tile,270,tile+720,350,116,76,60);
        for (int i=-3;i<=3;++i) drawUpArrowBgra(img,fw,fh,tile+360+i*52,280,255,255,255);
        step(); step(); assert(l.active && l.lanes.size()==7);
        for (unsigned y=5;y+5<l.img.h;++y)
            assert(l.img.rgba[(y*l.img.w+l.img.w/2)*4+3]);
        fillRectBgra(img,fw,fh,tile,270,tile+720,350,116,76,60);
        drawUpArrowBgra(img,fw,fh,tile+360,280,255,255,255);
        drawRightArrowBgra(img,fw,fh,tile+424,280,255,255,255);
        // Three vertically stacked short glyphs between dashed separators.
        for (int y=280; y<328; y+=16) {
            fillRectBgra(img,fw,fh,tile+254,y,tile+257,y+8,210,208,210);
            fillRectBgra(img,fw,fh,tile+273,y,tile+287,y+9,210,208,210);
            fillRectBgra(img,fw,fh,tile+303,y,tile+306,y+8,210,208,210);
        }
        step(); step(); assert(l.active && l.lanes.size()==3);
        assert(!l.lanes[0].hi && l.lanes[0].follows.empty() && l.lanes[0].others.empty());
        assert(l.lanes[1].follows[0]=="STRAIGHT_ON" && l.lanes[2].follows[0]=="RIGHT");
        const auto glyph = l.lanes[0];
        assert(glyph.glyphW > 0 && glyph.glyphX + glyph.glyphW < (int)l.img.w/3);
        int visibleRows = 0;
        for (unsigned y=0; y<l.img.h; ++y) {
            const auto offset = (y*l.img.w+glyph.glyphX+glyph.glyphW/2)*4;
            if (l.img.rgba[offset+3]) ++visibleRows;
        }
        assert(visibleRows >= 20);
        const auto oldHash = l.img.hash;
        fillRectBgra(img,fw,fh,tile+273,280,tile+287,289,240,240,240);
        step(); assert(l.img.hash != oldHash && l.lanes.size()==3 && !l.lanes[0].hi);
        // A single lost separator must not switch to cutout or drop the row.
        fillRectBgra(img,fw,fh,tile+254,270,tile+257,350,116,76,60);
        step(); assert(l.active && l.lanes.size()==3 && pipe.needsConfirmation());
        for (int y=280; y<328; y+=16)
            fillRectBgra(img,fw,fh,tile+254,y,tile+257,y+8,210,208,210);
        step(); assert(l.active && l.lanes.size()==3 && !pipe.needsConfirmation());
        fillRectBgra(img,fw,fh,tile+254,270,tile+257,350,116,76,60);
        step(); assert(l.active && l.lanes.size()==3);
        step(); assert(l.active && l.lanes.empty());
        for (int y=280; y<328; y+=16)
            fillRectBgra(img,fw,fh,tile+254,y,tile+257,y+8,210,208,210);
        step(); assert(l.active && l.lanes.empty());
        step(); assert(l.active && l.lanes.size()==3);
        // Two successive empty lanes between real arrows retain both indices.
        fillRectBgra(img,fw,fh,tile,270,tile+720,350,116,76,60);
        drawUpArrowBgra(img,fw,fh,tile+270,280,255,255,255);
        drawRightArrowBgra(img,fw,fh,tile+442,280,255,255,255);
        for (int x : {330,366,402}) for (int y=280; y<328; y+=16)
            fillRectBgra(img,fw,fh,tile+x,y,tile+x+3,y+8,210,208,210);
        step(); step(); assert(l.active && l.lanes.size()==4);
        for (int i : {1,2}) assert(!l.lanes[i].hi && l.lanes[i].follows.empty() && l.lanes[i].others.empty());
        assert(l.lanes[0].follows[0]=="STRAIGHT_ON" && l.lanes[3].follows[0]=="RIGHT");
        // A non-directional glyph with two stems is not an extra turn.
        for (int x : {340,352})
            fillRectBgra(img,fw,fh,tile+x,280,tile+x+5,320,210,208,210);
        fillRectBgra(img,fw,fh,tile+340,280,tile+357,284,210,208,210);
        step(); step(); assert(l.active && l.lanes.size()==4);
        assert(l.lanes[1].follows.empty() && l.lanes[1].others.empty() && !l.lanes[1].hi);
        assert(l.lanes[3].follows[0]=="RIGHT");
        fillRectBgra(img,fw,fh,tile,270,tile+720,350,116,76,60);
        step(); assert(pipe.needsConfirmation());
        step(); assert(!l.active && !pipe.needsConfirmation());
    }

    // 21. Speed sign and night ETA glass on an open map.
    {
        auto img = makeNightAmapBgra(false,false);
        for (int y=-27;y<=27;++y) for (int x=-27;x<=27;++x) {
            const int d=x*x+y*y;
            if (d<=729) fillRectBgra(img,fw,fh,480+x,264+y,481+x,265+y,255,d<420?255:12,d<420?255:12);
        }
        LaneResult l;
        assert(!extractLaneCutout(img.data(),fw,fh,PixelFormat::BGRA32,cfg,&l));
        fillRectBgra(img,fw,fh,170,540,788,686,39,61,75);
        fillRectBgra(img,fw,fh,203,561,510,592,235,240,245);
        fillRectBgra(img,fw,fh,420,312,431,540,16,180,105);
        JunctionResult j;
        assert(!extractJunction3d(img.data(),fw,fh,PixelFormat::BGRA32,cfg,&j));
    }

    // 22. Daytime light CarPlay Dashboard (dark Amap + light card, dual-light LHD/RHD,
    //     horizontal gradient wallpaper, borderline mid-tone polarity, and negative guards).
    for (bool rhd : {false, true}) {
        const int tile = rhd ? 0 : 1200;
        const int badge = rhd ? 760 : 178;
        const int dockX0 = rhd ? 1785 : 0;
        const int dockX1 = rhd ? fw : 135;

        // 22a. Dark Amap map + Daytime light CarPlay Dashboard with horizontal gradient wallpaper
        //      and black recommended straight + gray (luma ~168) non-recommended side arrows.
        std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
        fillRectBgra(img, fw, fh, 0, 0, fw, fh, 26, 36, 48); // dark Amap map
        fillRectBgra(img, fw, fh, dockX0, 0, dockX1, fh, 224, 218, 212); // light CarPlay dock
        fillRectBgra(img, fw, fh, badge, 544, badge + 34, 578, 10, 120, 230); // Amap blue badge
        fillRectBgra(img, fw, fh, badge + 8, 548, badge + 22, 570, 255, 255, 255);
        for (int x = 0; x < 720; ++x) {
            const int g = 194 + (x * 26) / 720; // 194..220 frosted gradient
            fillRectBgra(img, fw, fh, tile + x, 0, tile + x + 1, 354, (uint8_t)g, (uint8_t)(g - 4), (uint8_t)(g - 6));
            fillRectBgra(img, fw, fh, tile + x, 364, tile + x + 1, fh, 234, 230, 228);
        }
        fillRectBgra(img, fw, fh, tile, 354, tile + 720, 364, 155, 152, 158); // horizontal card gap
        // Negative 1: empty light Dashboard card -> no lanes
        {
            VisionPipeline pipe;
            LaneResult l; JunctionResult j; int side = 0;
            pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
            pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
            assert(side == (rhd ? 2 : 1) && !l.active && !j.active);
        }
        // Negative 2: left-aligned dark text/lyrics inside light card -> rejected
        {
            auto txtImg = img;
            for (int i = 0; i < 6; ++i)
                fillRectBgra(txtImg, fw, fh, tile + 60 + i * 24, 290, tile + 74 + i * 24, 316, 15, 15, 15);
            VisionPipeline pipe;
            LaneResult l; JunctionResult j; int side = 0;
            pipe.processFrame(txtImg.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
            pipe.processFrame(txtImg.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
            assert(!l.active);
        }
        // Positive: two compound lanes (black recommended STRAIGHT_ON + gray non-recommended LEFT / RIGHT)
        {
            auto laneImg = img;
            // Lane 1: gray left branch + black straight stem & head
            fillRectBgra(laneImg, fw, fh, tile + 306, 292, tile + 324, 300, 168, 168, 168);
            fillRectBgra(laneImg, fw, fh, tile + 302, 296, tile + 314, 306, 168, 168, 168);
            drawUpArrowBgra(laneImg, fw, fh, tile + 332, 280, 0, 0, 0);
            // Lane 2: black straight stem & head + gray right branch
            drawUpArrowBgra(laneImg, fw, fh, tile + 388, 280, 0, 0, 0);
            fillRectBgra(laneImg, fw, fh, tile + 394, 292, tile + 412, 300, 168, 168, 168);
            fillRectBgra(laneImg, fw, fh, tile + 404, 296, tile + 416, 306, 168, 168, 168);
            VisionPipeline pipe;
            LaneResult l; JunctionResult j; int side = 0;
            pipe.processFrame(laneImg.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
            pipe.processFrame(laneImg.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
            assert(side == (rhd ? 2 : 1) && l.active && !j.active);
            assert(l.roiName == (rhd ? "laneDashboard_rhd" : "laneDashboard"));
            assert(l.lanes.size() == 2);
            assert(l.lanes[0].hi && l.lanes[0].follows.size() == 1 && l.lanes[0].follows[0] == "STRAIGHT_ON");
            assert(l.lanes[1].hi && l.lanes[1].follows.size() == 1 && l.lanes[1].follows[0] == "STRAIGHT_ON");
            assert(l.lanes[0].others.size() == 1 && l.lanes[0].others[0] == "LEFT");
            assert(l.lanes[1].others.size() == 1 && l.lanes[1].others[0] == "RIGHT");
        }

        // 22b. Dual-light Dashboard (daytime light Amap map + daytime light CarPlay Dashboard)
        {
            std::vector<uint8_t> dual((size_t)fw * fh * 4, 255);
            fillRectBgra(dual, fw, fh, 0, 0, fw, fh, 232, 229, 222); // daytime light map
            fillRectBgra(dual, fw, fh, dockX0, 0, dockX1, fh, 236, 232, 228);
            fillRectBgra(dual, fw, fh, badge, 544, badge + 34, 578, 10, 120, 230);
            fillRectBgra(dual, fw, fh, badge + 8, 548, badge + 22, 570, 255, 255, 255);
            const int seamX = (int)(fw * (rhd ? 0.382f : 0.618f));
            fillRectBgra(dual, fw, fh, seamX - 8, 0, seamX + 8, fh, 180, 176, 174); // subtle wallpaper gap
            fillRectBgra(dual, fw, fh, tile, 0, tile + 720, 354, 212, 208, 206); // light guidance card
            fillRectBgra(dual, fw, fh, tile, 354, tile + 720, 366, 162, 158, 160); // horizontal card gap
            fillRectBgra(dual, fw, fh, tile, 366, tile + 720, fh, 226, 222, 220); // light media card
            drawUpArrowBgra(dual, fw, fh, tile + 360, 280, 5, 5, 5);
            VisionPipeline pipe;
            LaneResult l; JunctionResult j; int side = 0;
            pipe.processFrame(dual.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
            pipe.processFrame(dual.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
            assert(side == (rhd ? 2 : 1) && l.active && !j.active);
            assert(l.lanes.size() == 1 && l.lanes[0].hi && l.lanes[0].follows.size() == 1 && l.lanes[0].follows[0] == "STRAIGHT_ON");
        }

        // 22c. Borderline translucent Dashboard polarity retry (bgLuma ~148 with white arrow, bgLuma ~142 with black arrow)
        for (int mode : {0, 1}) {
            std::vector<uint8_t> mid((size_t)fw * fh * 4, 255);
            fillRectBgra(mid, fw, fh, 0, 0, fw, fh, 26, 36, 48);
            fillRectBgra(mid, fw, fh, dockX0, 0, dockX1, fh, 224, 218, 212);
            fillRectBgra(mid, fw, fh, badge, 544, badge + 34, 578, 10, 120, 230);
            fillRectBgra(mid, fw, fh, badge + 8, 548, badge + 22, 570, 255, 255, 255);
            const uint8_t bg = (mode == 0) ? 148 : 142;
            const uint8_t fg = (mode == 0) ? 255 : 0;
            fillRectBgra(mid, fw, fh, tile, 0, tile + 720, fh, bg, bg, bg);
            drawUpArrowBgra(mid, fw, fh, tile + 360, 280, fg, fg, fg);
            VisionPipeline pipe;
            LaneResult l; JunctionResult j; int side = 0;
            pipe.processFrame(mid.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
            pipe.processFrame(mid.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
            assert(side == (rhd ? 2 : 1) && l.active && l.lanes.size() == 1 &&
                   l.lanes[0].follows.size() == 1 && l.lanes[0].follows[0] == "STRAIGHT_ON");
        }
    }

    // 23. C044: Neutral pure-black Waze/Baidu cards MUST stay "unknown" (blocking BOTH amap & baidu),
    //     very dark blue-biased Amap night cards MUST remain "amap" (LHD & RHD), and wide multi-lane
    //     bars stay accepted while skewed colored POI/half-empty cutouts are rejected.
    for (bool rhd : {false, true}) {
        const int dockX0 = rhd ? 1776 : 0;
        const int dockX1 = rhd ? fw : 144;
        const int cx0 = rhd ? 1112 : 158;
        const int cx1 = rhd ? 1762 : 810;

        auto makeCardFrame = [&](uint8_t cr, uint8_t cg, uint8_t cb, uint8_t mapR, uint8_t mapG, uint8_t mapB, bool withJunction) {
            std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
            fillRectBgra(img, fw, fh, 0, 0, fw, fh, mapR, mapG, mapB);
            fillRectBgra(img, fw, fh, dockX0, 0, dockX1, fh, 42, 46, 52);
            fillRectBgra(img, fw, fh, cx0, 14, cx1, 310, cr, cg, cb);
            fillRectBgra(img, fw, fh, cx0 + 42, 42, cx0 + 102, 130, 250, 250, 250);
            fillRectBgra(img, fw, fh, cx0 + 142, 56, cx0 + 362, 100, 245, 245, 245);
            fillRectBgra(img, fw, fh, cx0 + 42, 145, cx0 + 482, 178, 230, 235, 240);
            if (withJunction) {
                fillRectBgra(img, fw, fh, cx0, 184, cx1, 605, 108, 196, 115);
                fillRectBgra(img, fw, fh, cx0 + 258, 184, cx0 + 398, 605, 32, 34, 38);
                fillRectBgra(img, fw, fh, cx0 + 313, 195, cx0 + 343, 600, 252, 208, 20);
            } else {
                drawUpArrowBgra(img, fw, fh, cx0 + 240, 240, 255, 255, 255);
                drawRightArrowBgra(img, fw, fh, cx0 + 310, 240, 255, 255, 255);
            }
            return img;
        };

        // 23a. Negative: Waze night pure-black neutral card (11,11,12) -> unknown, blocks BOTH lane & junction
        {
            auto waze = makeCardFrame(11, 11, 12, 18, 34, 46, true);
            CardBox card = detectGuidanceCard(waze.data(), fw, fh, PixelFormat::BGRA32);
            assert(card.valid && detectNavApp(waze.data(), fw, fh, PixelFormat::BGRA32, &card) == "unknown");
            VisionPipeline pipe;
            LaneResult l; JunctionResult j;
            pipe.processFrame(waze.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j);
            pipe.processFrame(waze.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j);
            assert(!l.active && !j.active);
        }

        // 23b. Negative: Baidu pure-black neutral card (0,0,0 and 20,20,21) -> unknown; dark-gray card (24,24,24) -> baidu
        {
            auto baidu0 = makeCardFrame(0, 0, 0, 18, 34, 46, true);
            auto baidu20 = makeCardFrame(20, 20, 21, 18, 34, 46, true);
            auto baidu24 = makeCardFrame(24, 24, 24, 18, 34, 46, true);
            CardBox c0 = detectGuidanceCard(baidu0.data(), fw, fh, PixelFormat::BGRA32);
            CardBox c20 = detectGuidanceCard(baidu20.data(), fw, fh, PixelFormat::BGRA32);
            CardBox c24 = detectGuidanceCard(baidu24.data(), fw, fh, PixelFormat::BGRA32);
            assert(c0.valid && detectNavApp(baidu0.data(), fw, fh, PixelFormat::BGRA32, &c0) == "unknown");
            assert(c20.valid && detectNavApp(baidu20.data(), fw, fh, PixelFormat::BGRA32, &c20) == "unknown");
            assert(c24.valid && detectNavApp(baidu24.data(), fw, fh, PixelFormat::BGRA32, &c24) == "baidu");
        }

        // 23c. Negative: music cover / BMW home screen (no CarPlay dock) -> unknown
        {
            std::vector<uint8_t> music((size_t)fw * fh * 4, 255);
            fillRectBgra(music, fw, fh, 0, 0, fw, fh, 24, 24, 28);
            fillRectBgra(music, fw, fh, cx0, 14, cx1, 560, 180, 60, 80);
            assert(detectNavApp(music.data(), fw, fh, PixelFormat::BGRA32) == "unknown");
        }

        // 23d. Positive: very dark blue-biased Amap card (4,6,8) -> still "amap" and extracts 2 lanes
        {
            auto amapVeryDark = makeCardFrame(4, 6, 8, 18, 34, 46, false);
            assert(detectNavApp(amapVeryDark.data(), fw, fh, PixelFormat::BGRA32) == "amap");
            LaneResult l;
            assert(extractLaneCutout(amapVeryDark.data(), fw, fh, PixelFormat::BGRA32, cfg, &l));
            assert(l.active && l.lanes.size() == 2);
        }

        // 23e. Positive: wide balanced 6-lane neutral bar (> 5.2 aspect) stays accepted
        {
            ImageRgba wide;
            wide.w = 264; wide.h = 40;
            wide.rgba.assign((size_t)wide.w * wide.h * 4, 0);
            std::vector<ParsedLane> lanes(6);
            for (int i = 0; i < 6; ++i) {
                lanes[i].hi = true;
                lanes[i].follows.push_back("STRAIGHT_ON");
                const int lx = 16 + i * 42;
                for (int y = 6; y < 34; ++y) {
                    for (int x = lx; x < lx + 6; ++x) {
                        const size_t o = ((size_t)y * wide.w + x) * 4;
                        wide.rgba[o] = 240; wide.rgba[o + 1] = 242; wide.rgba[o + 2] = 245; wide.rgba[o + 3] = 255;
                    }
                }
            }
            assert(isValidLaneCutout(wide, lanes, true));
        }

        // 23g. Positive: wide balanced 6-lane bar with small colored bus-lane marker (< 25% chroma>=40) stays accepted
        {
            ImageRgba wideBadge;
            wideBadge.w = 264; wideBadge.h = 40;
            wideBadge.rgba.assign((size_t)wideBadge.w * wideBadge.h * 4, 0);
            std::vector<ParsedLane> lanes(6);
            for (int i = 0; i < 6; ++i) {
                lanes[i].hi = true;
                lanes[i].follows.push_back("STRAIGHT_ON");
                const int lx = 16 + i * 42;
                for (int y = 6; y < 34; ++y) {
                    for (int x = lx; x < lx + 6; ++x) {
                        const size_t o = ((size_t)y * wideBadge.w + x) * 4;
                        if (i == 0 && y < 22) { // ~10.7% colored marker on lane 0 (< 25% ceiling)
                            wideBadge.rgba[o] = 50; wideBadge.rgba[o + 1] = 165; wideBadge.rgba[o + 2] = 220; wideBadge.rgba[o + 3] = 255;
                        } else {
                            wideBadge.rgba[o] = 240; wideBadge.rgba[o + 1] = 242; wideBadge.rgba[o + 2] = 245; wideBadge.rgba[o + 3] = 255;
                        }
                    }
                }
            }
            assert(isValidLaneCutout(wideBadge, lanes, true));
        }

        // 23f. Negative: POI-tinted left-clustered 264x40 cutout (modeled on lane_1798032141563) rejected
        {
            ImageRgba poi;
            poi.w = 264; poi.h = 40;
            poi.rgba.assign((size_t)poi.w * poi.h * 4, 0);
            std::vector<ParsedLane> lanes(1);
            lanes[0].hi = true;
            lanes[0].follows.push_back("STRAIGHT_ON");
            for (int y = 4; y < 36; ++y) {
                for (int x = 0; x < 108; ++x) {
                    const size_t o = ((size_t)y * poi.w + x) * 4;
                    if (x < 36) { poi.rgba[o] = 40; poi.rgba[o + 1] = 175; poi.rgba[o + 2] = 85; } // green POI
                    else { poi.rgba[o] = 65; poi.rgba[o + 1] = 140; poi.rgba[o + 2] = 215; } // blue road polygon
                    poi.rgba[o + 3] = 255;
                }
            }
            assert(!isValidLaneCutout(poi, lanes, true));
            assert(!isValidLaneCutout(poi, lanes, false));
        }
    }

    // Group 24: Color / Tint / Brightness / Contrast / Anti-Aliasing matrix for lane highlight classification
    {
        auto blendOver = [](uint8_t bgR, uint8_t bgG, uint8_t bgB,
                            uint8_t fgR, uint8_t fgG, uint8_t fgB, float a,
                            uint8_t &oR, uint8_t &oG, uint8_t &oB) {
            oR = (uint8_t)std::max(0, std::min(255, (int)std::lround(bgR * (1.0f - a) + fgR * a)));
            oG = (uint8_t)std::max(0, std::min(255, (int)std::lround(bgG * (1.0f - a) + fgG * a)));
            oB = (uint8_t)std::max(0, std::min(255, (int)std::lround(bgB * (1.0f - a) + fgB * a)));
        };
        auto drawRectBlend = [&](std::vector<uint8_t> &img, int fw, int fh,
                                 int x0, int y0, int x1, int y1,
                                 uint8_t fgR, uint8_t fgG, uint8_t fgB, float a) {
            x0 = std::max(0, x0); y0 = std::max(0, y0);
            x1 = std::min(fw, x1); y1 = std::min(fh, y1);
            for (int y = y0; y < y1; y++) {
                for (int x = x0; x < x1; x++) {
                    const size_t o = ((size_t)y * fw + x) * 4;
                    uint8_t nr, ng, nb;
                    blendOver(img[o + 2], img[o + 1], img[o], fgR, fgG, fgB, a, nr, ng, nb);
                    img[o] = nb; img[o + 1] = ng; img[o + 2] = nr; img[o + 3] = 255;
                }
            }
        };
        auto drawUpArrowAlpha = [&](std::vector<uint8_t> &img, int fw, int fh, int cx, int y0,
                                    uint8_t fgR, uint8_t fgG, uint8_t fgB, float a, float aaHalo) {
            if (aaHalo > 0.0f) {
                drawRectBlend(img, fw, fh, cx - 6, y0 + 12, cx + 6, y0 + 50, fgR, fgG, fgB, aaHalo);
                for (int row = 0; row < 16; row++) {
                    const int hw = row + 3;
                    drawRectBlend(img, fw, fh, cx - hw, y0 - 1 + row, cx + hw + 1, y0 + row, fgR, fgG, fgB, aaHalo);
                }
            }
            drawRectBlend(img, fw, fh, cx - 4, y0 + 14, cx + 4, y0 + 48, fgR, fgG, fgB, a);
            for (int row = 0; row < 14; row++) {
                const int hw = row + 2;
                drawRectBlend(img, fw, fh, cx - hw, y0 + row, cx + hw + 1, y0 + row + 1, fgR, fgG, fgB, a);
            }
        };
        auto drawRightArrowAlpha = [&](std::vector<uint8_t> &img, int fw, int fh, int cx, int y0,
                                       uint8_t fgR, uint8_t fgG, uint8_t fgB, float a, float aaHalo) {
            if (aaHalo > 0.0f) {
                drawRectBlend(img, fw, fh, cx - 12, y0 + 12, cx, y0 + 50, fgR, fgG, fgB, aaHalo);
                drawRectBlend(img, fw, fh, cx - 12, y0 + 8, cx + 16, y0 + 20, fgR, fgG, fgB, aaHalo);
                for (int col = 0; col < 12; col++) {
                    const int hh = std::max(1, 12 - col);
                    drawRectBlend(img, fw, fh, cx + 10 + col, y0 + 14 - hh, cx + 11 + col, y0 + 14 + hh, fgR, fgG, fgB, aaHalo);
                }
            }
            drawRectBlend(img, fw, fh, cx - 10, y0 + 14, cx - 2, y0 + 48, fgR, fgG, fgB, a);
            drawRectBlend(img, fw, fh, cx - 10, y0 + 10, cx + 14, y0 + 18, fgR, fgG, fgB, a);
            for (int col = 0; col < 10; col++) {
                const int hh = std::max(1, 10 - col);
                drawRectBlend(img, fw, fh, cx + 10 + col, y0 + 14 - hh, cx + 11 + col, y0 + 14 + hh, fgR, fgG, fgB, a);
            }
        };
        auto drawLeftArrowAlpha = [&](std::vector<uint8_t> &img, int fw, int fh, int cx, int y0,
                                      uint8_t fgR, uint8_t fgG, uint8_t fgB, float a, float aaHalo) {
            if (aaHalo > 0.0f) {
                drawRectBlend(img, fw, fh, cx, y0 + 12, cx + 12, y0 + 50, fgR, fgG, fgB, aaHalo);
                drawRectBlend(img, fw, fh, cx - 16, y0 + 8, cx + 12, y0 + 20, fgR, fgG, fgB, aaHalo);
            }
            drawRectBlend(img, fw, fh, cx + 2, y0 + 14, cx + 10, y0 + 48, fgR, fgG, fgB, a);
            drawRectBlend(img, fw, fh, cx - 14, y0 + 10, cx + 10, y0 + 18, fgR, fgG, fgB, a);
            for (int col = 0; col < 10; col++) {
                const int hh = std::max(1, 10 - col);
                drawRectBlend(img, fw, fh, cx - 10 - col, y0 + 14 - hh, cx - 9 - col, y0 + 14 + hh, fgR, fgG, fgB, a);
            }
        };

        auto makeDashFrame = [&](int rhd, uint8_t bgR, uint8_t bgG, uint8_t bgB,
                                 uint8_t mapR, uint8_t mapG, uint8_t mapB,
                                 uint8_t dockR, uint8_t dockG, uint8_t dockB,
                                 bool lightStrip, uint8_t sR, uint8_t sG, uint8_t sB) {
            const int fw = 1920, fh = 720;
            std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
            const int tile = rhd ? 0 : 1200;
            const int dockX0 = rhd ? 1785 : 0;
            const int dockX1 = rhd ? fw : 135;
            const int badge = rhd ? 760 : 178;
            const int seamX = (int)(fw * (rhd ? 0.382f : 0.618f));
            fillRectBgra(img, fw, fh, 0, 0, fw, fh, mapR, mapG, mapB);
            fillRectBgra(img, fw, fh, dockX0, 0, dockX1, fh, dockR, dockG, dockB);
            fillRectBgra(img, fw, fh, badge, 544, badge + 34, 578, 10, 120, 230);
            fillRectBgra(img, fw, fh, badge + 8, 548, badge + 22, 570, 255, 255, 255);
            fillRectBgra(img, fw, fh, seamX - 8, 0, seamX + 8, fh,
                         (uint8_t)(bgR > 30 ? bgR - 30 : 0),
                         (uint8_t)(bgG > 30 ? bgG - 30 : 0),
                         (uint8_t)(bgB > 30 ? bgB - 30 : 0));
            fillRectBgra(img, fw, fh, tile, 0, tile + 720, 354, bgR, bgG, bgB);
            if (lightStrip) {
                fillRectBgra(img, fw, fh, tile, 252, tile + 720, 354, sR, sG, sB);
            }
            fillRectBgra(img, fw, fh, tile, 354, tile + 720, 366,
                         (uint8_t)(bgR > 45 ? bgR - 45 : 0),
                         (uint8_t)(bgG > 45 ? bgG - 45 : 0),
                         (uint8_t)(bgB > 45 ? bgB - 45 : 0));
            fillRectBgra(img, fw, fh, tile, 366, tile + 720, fh, bgR, bgG, bgB);
            return img;
        };

        auto makeFullCardFrame = [&](int rhd, uint8_t mapR, uint8_t mapG, uint8_t mapB,
                                     uint8_t bgR, uint8_t bgG, uint8_t bgB, bool darkDock) {
            const int fw = 1920, fh = 720;
            std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
            fillRectBgra(img, fw, fh, 0, 0, fw, fh, mapR, mapG, mapB);
            const int dx0 = rhd ? fw - 144 : 0;
            const int dx1 = rhd ? fw : 144;
            if (darkDock) fillRectBgra(img, fw, fh, dx0, 0, dx1, fh, 58, 62, 68);
            else fillRectBgra(img, fw, fh, dx0, 0, dx1, fh, 232, 234, 238);
            const int cx0 = rhd ? (fw - 720) : 158;
            const int cx1 = rhd ? (fw - 158) : 720;
            // Subtle card border + header text bar matching real Amap full-screen turn card
            fillRectBgra(img, fw, fh, cx0 - 2, 12, cx1 + 2, 272,
                         darkDock ? 42 : 160, darkDock ? 48 : 166, darkDock ? 56 : 174);
            fillRectBgra(img, fw, fh, cx0, 14, cx1, 270, bgR, bgG, bgB);
            const uint8_t fg = darkDock ? 245 : 22;
            fillRectBgra(img, fw, fh, cx0 + 40, 42, cx0 + 96, 120, fg, fg, fg);
            fillRectBgra(img, fw, fh, cx0 + 130, 56, cx0 + 360, 98, fg, fg, fg);
            // Amap bottom-left blue badge with white inner arrow (matching detectNavApp LHD fsX=686 / RHD rhdX=136)
            const int bx = rhd ? 123 : 673;
            fillRectBgra(img, fw, fh, bx, 650, bx + 26, 676, 28, 132, 245);
            fillRectBgra(img, fw, fh, bx + 8, 657, bx + 18, 669, 248, 250, 252);
            return img;
        };

        auto runCheck = [&](const char *name, const std::vector<uint8_t> &img,
                            const std::vector<bool> &expectHi, int &failCount) {
            const int fw = 1920, fh = 720;
            VisionConfig cfg;
            VisionPipeline pipe;
            LaneResult l; JunctionResult j; int side = 0;
            pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
            pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
            bool ok = l.active && l.lanes.size() == expectHi.size();
            if (ok) {
                for (size_t i = 0; i < expectHi.size(); ++i) {
                    if (l.lanes[i].hi != expectHi[i]) { ok = false; break; }
                }
            }
            if (!ok) {
                ++failCount;
                std::printf("  [FAIL] %s active=%d side=%d app=%s roi=%s lanes=%zu (expect %zu):",
                            name, (int)l.active, side, l.appName.c_str(), l.roiName.c_str(), l.lanes.size(), expectHi.size());
                for (size_t i = 0; i < l.lanes.size(); ++i) std::printf(" %d", (int)l.lanes[i].hi);
                std::printf(" (expect");
                for (size_t i = 0; i < expectHi.size(); ++i) std::printf(" %d", (int)expectHi[i]);
                std::printf(") detail=%s\n", l.detail ? l.detail : "");
            } else {
                std::printf("  [PASS] %s\n", name);
            }
        };

        int g24Fails = 0;
        std::printf("--- Group 24: Color/Tint/Brightness/AA Lane Highlight Matrix ---\n");
        for (int rhd : {0, 1}) {
            const int tile = rhd ? 0 : 1200;
            const char *sd = rhd ? "RHD" : "LHD";
            char label[96];

            // 24a. Cool blue-tinted translucent glass (chroma=66), blended gray inactive right arrow (chroma~45)
            {
                auto img = makeDashFrame(rhd, 192, 214, 240, 232, 229, 222, 226, 224, 220, true, 174, 204, 240);
                drawUpArrowAlpha(img, 1920, 720, tile + 320, 276, 12, 18, 22, 1.0f, 0.0f);
                drawRightArrowAlpha(img, 1920, 720, tile + 400, 276, 20, 24, 28, 0.32f, 0.0f);
                std::snprintf(label, sizeof(label), "24a_%s_dash_blue_tint_a32", sd);
                runCheck(label, img, {true, false}, g24Fails);
            }

            // 24b. Cool blue-tinted glass, fainter inactive right arrow (alpha=0.25, chroma~49)
            {
                auto img = makeDashFrame(rhd, 190, 212, 238, 232, 229, 222, 226, 224, 220, true, 170, 200, 236);
                drawUpArrowAlpha(img, 1920, 720, tile + 320, 276, 12, 18, 22, 1.0f, 0.0f);
                drawRightArrowAlpha(img, 1920, 720, tile + 400, 276, 20, 24, 28, 0.25f, 0.0f);
                std::snprintf(label, sizeof(label), "24b_%s_dash_blue_tint_a25", sd);
                runCheck(label, img, {true, false}, g24Fails);
            }

            // 24c. Neutral white light card, pale gray inactive arrow with AA dead-zone halo
            {
                auto img = makeDashFrame(rhd, 228, 228, 228, 232, 229, 222, 232, 230, 228, false, 0, 0, 0);
                drawUpArrowAlpha(img, 1920, 720, tile + 320, 276, 30, 30, 30, 1.0f, 0.0f);
                drawRightArrowAlpha(img, 1920, 720, tile + 400, 276, 182, 182, 182, 1.0f, 0.30f); // halo lum ~214 (drop 14, dead zone!)
                std::snprintf(label, sizeof(label), "24c_%s_dash_neutral_pale_aa", sd);
                runCheck(label, img, {true, false}, g24Fails);
            }

            // 24d. Warm sunset/beige wallpaper-tinted glass (chroma=58)
            {
                auto img = makeDashFrame(rhd, 240, 218, 194, 232, 229, 222, 234, 224, 214, true, 236, 208, 178);
                drawUpArrowAlpha(img, 1920, 720, tile + 320, 276, 20, 18, 16, 1.0f, 0.0f);
                drawRightArrowAlpha(img, 1920, 720, tile + 400, 276, 30, 26, 22, 0.32f, 0.0f);
                std::snprintf(label, sizeof(label), "24d_%s_dash_warm_tint", sd);
                runCheck(label, img, {true, false}, g24Fails);
            }

            // 24e. Green/teal daytime wallpaper-tinted glass (chroma=42)
            {
                auto img = makeDashFrame(rhd, 196, 228, 216, 232, 229, 222, 222, 232, 228, true, 182, 224, 208);
                drawUpArrowAlpha(img, 1920, 720, tile + 320, 276, 18, 24, 22, 1.0f, 0.0f);
                drawRightArrowAlpha(img, 1920, 720, tile + 400, 276, 24, 30, 28, 0.32f, 0.0f);
                std::snprintf(label, sizeof(label), "24e_%s_dash_teal_tint", sd);
                runCheck(label, img, {true, false}, g24Fails);
            }

            // 24f. Dim translucent light card near 145 polarity boundary (bgLuma ~159, inactive ratio 0.72)
            {
                auto img = makeDashFrame(rhd, 152, 160, 172, 26, 36, 48, 224, 220, 214, false, 0, 0, 0);
                drawUpArrowAlpha(img, 1920, 720, tile + 320, 276, 35, 38, 42, 1.0f, 0.0f);
                drawRightArrowAlpha(img, 1920, 720, tile + 400, 276, 112, 118, 126, 1.0f, 0.0f);
                std::snprintf(label, sizeof(label), "24f_%s_dash_dim_light_card", sd);
                runCheck(label, img, {true, false}, g24Fails);
            }

            // 24g. Low-contrast dark-gray active + mid-gray inactive arrow on neutral light card
            {
                auto img = makeDashFrame(rhd, 214, 218, 224, 232, 229, 222, 228, 228, 232, false, 0, 0, 0);
                drawUpArrowAlpha(img, 1920, 720, tile + 320, 276, 62, 66, 72, 1.0f, 0.0f);
                drawRightArrowAlpha(img, 1920, 720, tile + 400, 276, 154, 158, 164, 1.0f, 0.0f);
                std::snprintf(label, sizeof(label), "24g_%s_dash_low_contrast", sd);
                runCheck(label, img, {true, false}, g24Fails);
            }

            // 24h. Soft AA dead-zone halo on inactive arrow (core 148, 2px halo drop 14)
            {
                auto img = makeDashFrame(rhd, 215, 220, 226, 232, 229, 222, 228, 228, 232, false, 0, 0, 0);
                drawUpArrowAlpha(img, 1920, 720, tile + 320, 276, 10, 12, 14, 1.0f, 0.0f);
                drawRightArrowAlpha(img, 1920, 720, tile + 400, 276, 148, 152, 158, 1.0f, 0.22f); // halo lum ~204 (drop 15!)
                std::snprintf(label, sizeof(label), "24h_%s_dash_aa_deadzone_halo", sd);
                runCheck(label, img, {true, false}, g24Fails);
            }

            // 24i. Positive: BOTH lanes recommended on blue-tinted glass
            {
                auto img = makeDashFrame(rhd, 192, 214, 240, 232, 229, 222, 226, 224, 220, true, 174, 204, 240);
                drawUpArrowAlpha(img, 1920, 720, tile + 320, 276, 12, 18, 22, 1.0f, 0.0f);
                drawRightArrowAlpha(img, 1920, 720, tile + 400, 276, 12, 18, 22, 1.0f, 0.0f);
                std::snprintf(label, sizeof(label), "24i_%s_dash_blue_both_hi", sd);
                runCheck(label, img, {true, true}, g24Fails);
            }

            // 24j. Positive: ONLY right lane recommended on blue-tinted glass
            {
                auto img = makeDashFrame(rhd, 192, 214, 240, 232, 229, 222, 226, 224, 220, true, 174, 204, 240);
                drawUpArrowAlpha(img, 1920, 720, tile + 320, 276, 20, 24, 28, 0.30f, 0.0f);
                drawRightArrowAlpha(img, 1920, 720, tile + 400, 276, 12, 18, 22, 1.0f, 0.0f);
                std::snprintf(label, sizeof(label), "24j_%s_dash_blue_right_hi", sd);
                runCheck(label, img, {false, true}, g24Fails);
            }

            // 24k. Positive: 6-lane balanced bar on blue-tinted light glass (modeled on cluster_oem_lane)
            {
                auto img = makeDashFrame(rhd, 192, 214, 240, 232, 229, 222, 226, 224, 220, true, 176, 206, 238);
                const int xs[6] = {200, 260, 320, 380, 440, 500};
                drawLeftArrowAlpha(img, 1920, 720, tile + xs[0], 276, 20, 24, 28, 0.32f, 0.0f);
                drawLeftArrowAlpha(img, 1920, 720, tile + xs[1], 276, 20, 24, 28, 0.32f, 0.0f);
                drawUpArrowAlpha(img, 1920, 720, tile + xs[2], 276, 12, 18, 22, 1.0f, 0.0f);
                drawUpArrowAlpha(img, 1920, 720, tile + xs[3], 276, 12, 18, 22, 1.0f, 0.0f);
                drawUpArrowAlpha(img, 1920, 720, tile + xs[4], 276, 12, 18, 22, 1.0f, 0.0f);
                drawRightArrowAlpha(img, 1920, 720, tile + xs[5], 276, 20, 24, 28, 0.32f, 0.0f);
                std::snprintf(label, sizeof(label), "24k_%s_dash_blue_6lane", sd);
                runCheck(label, img, {false, false, true, true, true, false}, g24Fails);
            }

            // 24l. Dark Dashboard with tinted wallpaper glass (blue-navy & warm-brown)
            {
                auto imgB = makeDashFrame(rhd, 22, 34, 52, 8, 14, 22, 220, 218, 214, false, 0, 0, 0);
                drawUpArrowAlpha(imgB, 1920, 720, tile + 320, 276, 245, 245, 248, 1.0f, 0.0f);
                drawRightArrowAlpha(imgB, 1920, 720, tile + 400, 276, 128, 134, 142, 1.0f, 0.0f);
                std::snprintf(label, sizeof(label), "24l_%s_dash_dark_blue", sd);
                runCheck(label, imgB, {true, false}, g24Fails);
                auto imgW = makeDashFrame(rhd, 56, 38, 28, 8, 14, 22, 220, 218, 214, false, 0, 0, 0);
                drawUpArrowAlpha(imgW, 1920, 720, tile + 320, 276, 245, 245, 248, 1.0f, 0.0f);
                drawRightArrowAlpha(imgW, 1920, 720, tile + 400, 276, 128, 134, 142, 1.0f, 0.0f);
                std::snprintf(label, sizeof(label), "24l_%s_dash_dark_warm", sd);
                runCheck(label, imgW, {true, false}, g24Fails);
            }

            // 24m. Full-screen daytime light card, inactive gray above old fixed 140 threshold
            {
                const int cx0 = rhd ? (1920 - 720) : 158;
                auto img = makeFullCardFrame(rhd, 194, 202, 210, 244, 246, 250, false);
                drawUpArrowAlpha(img, 1920, 720, cx0 + 230, 198, 20, 24, 28, 1.0f, 0.0f);
                drawRightArrowAlpha(img, 1920, 720, cx0 + 330, 198, 156, 160, 166, 1.0f, 0.0f);
                std::snprintf(label, sizeof(label), "24m_%s_full_light_gray156", sd);
                runCheck(label, img, {true, false}, g24Fails);
            }

            // 24n. Full-screen daytime light blue-tinted card (chroma=46)
            {
                const int cx0 = rhd ? (1920 - 720) : 158;
                auto img = makeFullCardFrame(rhd, 238, 242, 246, 190, 212, 236, false);
                drawUpArrowAlpha(img, 1920, 720, cx0 + 230, 198, 18, 22, 28, 1.0f, 0.0f);
                drawRightArrowAlpha(img, 1920, 720, cx0 + 330, 198, 20, 24, 28, 0.30f, 0.0f);
                std::snprintf(label, sizeof(label), "24n_%s_full_light_blue_tint", sd);
                runCheck(label, img, {true, false}, g24Fails);
            }

            // 24o. Full-screen dark card (regression)
            {
                const int cx0 = rhd ? (1920 - 720) : 158;
                auto img = makeFullCardFrame(rhd, 18, 34, 46, 6, 10, 18, true);
                drawUpArrowAlpha(img, 1920, 720, cx0 + 230, 198, 248, 248, 250, 1.0f, 0.0f);
                drawRightArrowAlpha(img, 1920, 720, cx0 + 330, 198, 110, 118, 130, 1.0f, 0.0f);
                std::snprintf(label, sizeof(label), "24o_%s_full_dark", sd);
                runCheck(label, img, {true, false}, g24Fails);
            }

            // 24p. Full-screen light card compound lane: black straight + gray right branch w/ AA halo
            {
                const int cx0 = rhd ? (1920 - 720) : 158;
                auto img = makeFullCardFrame(rhd, 238, 242, 246, 214, 220, 228, false);
                drawUpArrowAlpha(img, 1920, 720, cx0 + 280, 198, 16, 18, 22, 1.0f, 0.0f);
                drawRectBlend(img, 1920, 720, cx0 + 285, 212, cx0 + 308, 222, 152, 158, 166, 1.0f);
                drawRectBlend(img, 1920, 720, cx0 + 298, 214, cx0 + 310, 228, 152, 158, 166, 0.40f);
                VisionConfig cfg;
                VisionPipeline pipe;
                LaneResult l; JunctionResult j; int side = 0;
                pipe.processFrame(img.data(), 1920, 720, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
                pipe.processFrame(img.data(), 1920, 720, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
                const bool ok = l.active && l.lanes.size() == 1 && l.lanes[0].hi &&
                                l.lanes[0].follows.size() == 1 && l.lanes[0].follows[0] == "STRAIGHT_ON" &&
                                l.lanes[0].others.size() == 1 && l.lanes[0].others[0] == "RIGHT";
                std::snprintf(label, sizeof(label), "24p_%s_full_light_compound", sd);
                if (!ok) {
                    ++g24Fails;
                    std::printf("  [FAIL] %s active=%d lanes=%zu detail=%s", label, (int)l.active, l.lanes.size(), l.detail ? l.detail : "");
                    if (!l.lanes.empty()) {
                        std::printf(" hi=%d f=%zu o=%zu", (int)l.lanes[0].hi, l.lanes[0].follows.size(), l.lanes[0].others.size());
                    }
                    std::printf("\n");
                } else {
                    std::printf("  [PASS] %s\n", label);
                }
            }

            // 24q. Negative: ALL-inactive gray arrows (no recommended lane) must stay all-dim, never auto-promoted
            {
                auto imgDash = makeDashFrame(rhd, 192, 214, 240, 232, 229, 222, 226, 224, 220, true, 174, 204, 240);
                drawUpArrowAlpha(imgDash, 1920, 720, tile + 320, 276, 20, 24, 28, 0.32f, 0.0f);
                drawRightArrowAlpha(imgDash, 1920, 720, tile + 400, 276, 20, 24, 28, 0.32f, 0.0f);
                std::snprintf(label, sizeof(label), "24q_%s_dash_blue_all_inactive", sd);
                runCheck(label, imgDash, {false, false}, g24Fails);

                const int cx0 = rhd ? (1920 - 720) : 158;
                auto imgFull = makeFullCardFrame(rhd, 194, 202, 210, 244, 246, 250, false);
                drawUpArrowAlpha(imgFull, 1920, 720, cx0 + 200, 198, 156, 160, 166, 1.0f, 0.0f);
                drawUpArrowAlpha(imgFull, 1920, 720, cx0 + 290, 198, 156, 160, 166, 1.0f, 0.0f);
                drawRightArrowAlpha(imgFull, 1920, 720, cx0 + 380, 198, 156, 160, 166, 1.0f, 0.0f);
                std::snprintf(label, sizeof(label), "24q_%s_full_light_all_inactive", sd);
                runCheck(label, imgFull, {false, false, false}, g24Fails);
            }

            // 24r. Negative: colored POI / warning blocks on blue-tinted light glass must stay rejected (cutout_guard)
            {
                auto img = makeDashFrame(rhd, 192, 214, 240, 232, 229, 222, 226, 224, 220, true, 174, 204, 240);
                // Green POI pill + orange/red tag (not neutral gray relative to blue glass!)
                drawRectBlend(img, 1920, 720, tile + 300, 276, tile + 340, 316, 40, 175, 85, 1.0f);
                drawRectBlend(img, 1920, 720, tile + 370, 276, tile + 412, 316, 225, 75, 50, 1.0f);
                VisionConfig cfg;
                VisionPipeline pipe;
                LaneResult l; JunctionResult j; int side = 0;
                pipe.processFrame(img.data(), 1920, 720, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
                pipe.processFrame(img.data(), 1920, 720, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
                std::snprintf(label, sizeof(label), "24r_%s_dash_blue_colored_poi_reject", sd);
                if (l.active) {
                    ++g24Fails;
                    std::printf("  [FAIL] %s active=1 roi=%s lanes=%zu\n", label, l.roiName.c_str(), l.lanes.size());
                } else {
                    std::printf("  [PASS] %s\n", label);
                }
            }

            // 24s. Dual-tone horizontal gradient wallpaper (warm peach left -> cool sky blue right)
            {
                auto mkGrad = [&]() {
                    auto img = makeDashFrame(rhd, 210, 206, 208, 232, 229, 222, 228, 224, 222, false, 0, 0, 0);
                    for (int x = 0; x < 720; ++x) {
                        const float t = (float)x / 719.0f;
                        const uint8_t cr = (uint8_t)std::lround(238 * (1.0f - t) + 174 * t);
                        const uint8_t cg = (uint8_t)std::lround(202 * (1.0f - t) + 206 * t);
                        const uint8_t cb = (uint8_t)std::lround(176 * (1.0f - t) + 240 * t);
                        fillRectBgra(img, 1920, 720, tile + x, 0, tile + x + 1, 354, cr, cg, cb);
                    }
                    return img;
                };
                auto img1 = mkGrad();
                drawUpArrowAlpha(img1, 1920, 720, tile + 260, 276, 14, 18, 22, 1.0f, 0.0f);
                drawRightArrowAlpha(img1, 1920, 720, tile + 440, 276, 20, 24, 28, 0.32f, 0.0f);
                std::snprintf(label, sizeof(label), "24s_%s_dash_warm2cool_left_hi", sd);
                runCheck(label, img1, {true, false}, g24Fails);

                auto img2 = mkGrad();
                drawUpArrowAlpha(img2, 1920, 720, tile + 260, 276, 20, 24, 28, 0.32f, 0.0f);
                drawRightArrowAlpha(img2, 1920, 720, tile + 440, 276, 14, 18, 22, 1.0f, 0.0f);
                std::snprintf(label, sizeof(label), "24s_%s_dash_warm2cool_right_hi", sd);
                runCheck(label, img2, {false, true}, g24Fails);
            }

            // 24t. High-chroma purple/lavender & saturated sky-cyan glass cards (chroma=46 and chroma=96!)
            {
                auto imgP = makeDashFrame(rhd, 224, 202, 240, 232, 229, 222, 228, 224, 232, true, 218, 192, 238);
                drawUpArrowAlpha(imgP, 1920, 720, tile + 320, 276, 14, 16, 20, 1.0f, 0.0f);
                drawRightArrowAlpha(imgP, 1920, 720, tile + 400, 276, 22, 24, 28, 0.32f, 0.0f);
                std::snprintf(label, sizeof(label), "24t_%s_dash_purple_tint", sd);
                runCheck(label, imgP, {true, false}, g24Fails);

                auto imgC = makeDashFrame(rhd, 168, 208, 246, 232, 229, 222, 224, 228, 232, true, 148, 198, 244);
                drawUpArrowAlpha(imgC, 1920, 720, tile + 320, 276, 12, 18, 24, 1.0f, 0.0f);
                drawRightArrowAlpha(imgC, 1920, 720, tile + 400, 276, 18, 24, 30, 0.32f, 0.0f);
                std::snprintf(label, sizeof(label), "24t_%s_dash_cyan_chroma96", sd);
                runCheck(label, imgC, {true, false}, g24Fails);
            }

            // 24u. 3-way compound lane (LEFT + STRAIGHT_ON + RIGHT), ONLY STRAIGHT_ON recommended on blue glass
            {
                auto img = makeDashFrame(rhd, 192, 214, 240, 232, 229, 222, 226, 224, 220, true, 174, 204, 240);
                drawRectBlend(img, 1920, 720, tile + 332, 290, tile + 354, 298, 20, 24, 28, 0.32f);
                drawRectBlend(img, 1920, 720, tile + 326, 286, tile + 334, 302, 20, 24, 28, 0.32f);
                drawRectBlend(img, 1920, 720, tile + 362, 290, tile + 384, 298, 20, 24, 28, 0.32f);
                drawRectBlend(img, 1920, 720, tile + 382, 286, tile + 390, 302, 20, 24, 28, 0.32f);
                drawUpArrowAlpha(img, 1920, 720, tile + 358, 276, 12, 18, 22, 1.0f, 0.0f);
                VisionConfig cfg;
                VisionPipeline pipe;
                LaneResult l; JunctionResult j; int side = 0;
                pipe.processFrame(img.data(), 1920, 720, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
                pipe.processFrame(img.data(), 1920, 720, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
                const bool ok = l.active && l.lanes.size() == 1 && l.lanes[0].hi &&
                                l.lanes[0].follows.size() == 1 && l.lanes[0].follows[0] == "STRAIGHT_ON" &&
                                l.lanes[0].others.size() == 2;
                std::snprintf(label, sizeof(label), "24u_%s_dash_blue_3way_center_hi", sd);
                if (!ok) {
                    ++g24Fails;
                    std::printf("  [FAIL] %s active=%d lanes=%zu detail=%s", label, (int)l.active, l.lanes.size(), l.detail ? l.detail : "");
                    if (!l.lanes.empty()) {
                        std::printf(" hi=%d f=%zu o=%zu", (int)l.lanes[0].hi, l.lanes[0].follows.size(), l.lanes[0].others.size());
                    }
                    std::printf("\n");
                } else {
                    std::printf("  [PASS] %s\n", label);
                }
            }

            // 24v. Washed-out glare active arrow (lum=85) + faint inactive arrow (alpha=0.22) on blue glass
            {
                auto img = makeDashFrame(rhd, 192, 214, 240, 232, 229, 222, 226, 224, 220, true, 174, 204, 240);
                drawUpArrowAlpha(img, 1920, 720, tile + 320, 276, 82, 86, 90, 1.0f, 0.0f);
                drawRightArrowAlpha(img, 1920, 720, tile + 400, 276, 24, 28, 32, 0.22f, 0.0f);
                std::snprintf(label, sizeof(label), "24v_%s_dash_blue_glare_active", sd);
                runCheck(label, img, {true, false}, g24Fails);
            }

            // 24w. Multi-ring H.264-style blurred halo around inactive arrow (core 140, inner 175, outer 204 on 218 BG)
            {
                auto img = makeDashFrame(rhd, 216, 218, 222, 232, 229, 222, 228, 228, 232, false, 0, 0, 0);
                drawUpArrowAlpha(img, 1920, 720, tile + 320, 276, 12, 14, 16, 1.0f, 0.0f);
                drawRightArrowAlpha(img, 1920, 720, tile + 400, 276, 175, 175, 175, 1.0f, 0.18f);
                drawRightArrowAlpha(img, 1920, 720, tile + 400, 276, 140, 140, 140, 1.0f, 0.0f);
                std::snprintf(label, sizeof(label), "24w_%s_dash_multiring_blur_halo", sd);
                runCheck(label, img, {true, false}, g24Fails);
            }

            // 24x. Extreme warm-to-cool gradient (orange chroma=86 -> sky blue chroma=90) stress test
            {
                auto img = makeDashFrame(rhd, 200, 197, 202, 232, 229, 222, 228, 224, 222, false, 0, 0, 0);
                for (int x = 0; x < 720; ++x) {
                    const float t = (float)x / 719.0f;
                    const uint8_t cr = (uint8_t)std::lround(244 * (1.0f - t) + 156 * t);
                    const uint8_t cg = (uint8_t)std::lround(194 * (1.0f - t) + 200 * t);
                    const uint8_t cb = (uint8_t)std::lround(158 * (1.0f - t) + 246 * t);
                    fillRectBgra(img, 1920, 720, tile + x, 0, tile + x + 1, 354, cr, cg, cb);
                }
                drawUpArrowAlpha(img, 1920, 720, tile + 220, 276, 14, 18, 22, 1.0f, 0.0f);
                drawRightArrowAlpha(img, 1920, 720, tile + 500, 276, 20, 24, 28, 0.30f, 0.0f);
                std::snprintf(label, sizeof(label), "24x_%s_dash_extreme_warm2cool", sd);
                runCheck(label, img, {true, false}, g24Fails);
            }

            // 24y. T043 P1: Steeper warm->cool gradient (s=260), 6 lanes with ONLY lane 2 recommended (001000)
            {
                auto img = makeDashFrame(rhd, 200, 197, 202, 232, 229, 222, 228, 224, 222, false, 0, 0, 0);
                for (int x = 0; x < 720; ++x) {
                    const float t = std::max(0.0f, std::min(1.0f, 0.5f + (float)(x - 360) / (2.0f * 260.0f)));
                    const uint8_t cr = (uint8_t)std::lround(244 * (1.0f - t) + 156 * t);
                    const uint8_t cg = (uint8_t)std::lround(194 * (1.0f - t) + 200 * t);
                    const uint8_t cb = (uint8_t)std::lround(158 * (1.0f - t) + 246 * t);
                    fillRectBgra(img, 1920, 720, tile + x, 0, tile + x + 1, 354, cr, cg, cb);
                }
                const int xs[6] = {210, 270, 330, 390, 450, 510};
                for (int i = 0; i < 6; ++i) {
                    drawUpArrowAlpha(img, 1920, 720, tile + xs[i], 276, 14, 18, 22, (i == 2) ? 1.0f : 0.18f, 0.0f);
                }
                std::snprintf(label, sizeof(label), "24y_%s_dash_grad_s260_6lane", sd);
                runCheck(label, img, {false, false, true, false, false, false}, g24Fails);
            }

            // 24z. T043 P1: 3-way compound lane with slim bright right or left branch (day & night, w=6/8/10/12)
            for (int night : {0, 1}) {
                for (int sideBranch : {0, 1}) { // 0=right, 1=left
                    for (int bw : {6, 8, 10, 12}) {
                        auto img = night
                            ? makeDashFrame(rhd, 22, 34, 52, 8, 14, 22, 220, 218, 214, false, 0, 0, 0)
                            : makeDashFrame(rhd, 192, 214, 240, 232, 229, 222, 226, 224, 220, true, 210, 210, 210);
                        const uint8_t dimC = night ? 105 : 154;
                        const uint8_t hiC = night ? 245 : 10;
                        const int ox = tile + 358;
                        drawUpArrowAlpha(img, 1920, 720, ox, 276, dimC, dimC, dimC, 1.0f, 0.0f);
                        if (sideBranch == 0) {
                            // Dim left branch + slim bright right branch
                            fillRectBgra(img, 1920, 720, ox - 30, 290, ox - 4, 298, dimC, dimC, dimC);
                            fillRectBgra(img, 1920, 720, ox - 34, 286, ox - 26, 302, dimC, dimC, dimC);
                            fillRectBgra(img, 1920, 720, ox + 4, 292, ox + 26, 296, hiC, hiC, hiC);
                            for (int k = 0; k < bw / 2; ++k) {
                                fillRectBgra(img, 1920, 720, ox + 26 + k, 294 - bw / 2 + k, ox + 27 + k, 294 + bw / 2 - k, hiC, hiC, hiC);
                            }
                        } else {
                            // Dim right branch + slim bright left branch
                            fillRectBgra(img, 1920, 720, ox + 4, 290, ox + 30, 298, dimC, dimC, dimC);
                            fillRectBgra(img, 1920, 720, ox + 26, 286, ox + 34, 302, dimC, dimC, dimC);
                            fillRectBgra(img, 1920, 720, ox - 26, 292, ox - 4, 296, hiC, hiC, hiC);
                            for (int k = 0; k < bw / 2; ++k) {
                                fillRectBgra(img, 1920, 720, ox - 27 - k, 294 - bw / 2 + k, ox - 26 - k, 294 + bw / 2 - k, hiC, hiC, hiC);
                            }
                        }
                        const char *expectDir = sideBranch == 0 ? "RIGHT" : "LEFT";
                        VisionConfig cfg;
                        VisionPipeline pipe;
                        LaneResult l; JunctionResult j; int side = 0;
                        pipe.processFrame(img.data(), 1920, 720, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
                        pipe.processFrame(img.data(), 1920, 720, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
                        const bool ok = l.active && l.lanes.size() == 1 && l.lanes[0].hi &&
                                        l.lanes[0].follows.size() == 1 && l.lanes[0].follows[0] == expectDir &&
                                        l.lanes[0].others.size() == 2;
                        std::snprintf(label, sizeof(label), "24z_%s_%s_%s_w%d",
                                      sd, night ? "night" : "day", sideBranch == 0 ? "R" : "L", bw);
                        if (!ok) {
                            ++g24Fails;
                            std::printf("  [FAIL] %s active=%d lanes=%zu", label, (int)l.active, l.lanes.size());
                            if (!l.lanes.empty()) {
                                std::printf(" hi=%d f=%zu o=%zu", (int)l.lanes[0].hi, l.lanes[0].follows.size(), l.lanes[0].others.size());
                            }
                            std::printf("\n");
                        } else {
                            std::printf("  [PASS] %s\n", label);
                        }
                    }
                }
            }

            // 24aa. T043 P2: Same-color flat-top T tags on blue-tinted glass (delta -130 and -50, relChroma=0)
            for (int delta : {130, 50}) {
                auto img = makeDashFrame(rhd, 192, 214, 240, 232, 229, 222, 226, 224, 220, true, 174, 204, 240);
                const uint8_t tr = (uint8_t)(174 - delta);
                const uint8_t tg = (uint8_t)(204 - delta);
                const uint8_t tb = (uint8_t)(240 - delta);
                for (int cx : {tile + 320, tile + 400}) {
                    fillRectBgra(img, 1920, 720, cx - 10, 276, cx + 10, 283, tr, tg, tb);
                    fillRectBgra(img, 1920, 720, cx - 4, 283, cx + 4, 316, tr, tg, tb);
                }
                VisionConfig cfg;
                VisionPipeline pipe;
                LaneResult l; JunctionResult j; int side = 0;
                pipe.processFrame(img.data(), 1920, 720, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
                pipe.processFrame(img.data(), 1920, 720, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
                std::snprintf(label, sizeof(label), "24aa_%s_flat_T_d%d", sd, delta);
                if (l.active) {
                    ++g24Fails;
                    std::printf("  [FAIL] %s active=1 lanes=%zu\n", label, l.lanes.size());
                } else {
                    std::printf("  [PASS] %s\n", label);
                }
            }

            // 24ab. T043 P2: Dim light cards with washed-out active arrow (148/65/111, 176/85/132) + full-screen compound + near-uniform negative
            {
                auto img1 = makeDashFrame(rhd, 192, 214, 240, 232, 229, 222, 226, 224, 220, true, 148, 148, 148);
                drawUpArrowAlpha(img1, 1920, 720, tile + 320, 276, 65, 65, 65, 1.0f, 0.0f);
                drawRightArrowAlpha(img1, 1920, 720, tile + 400, 276, 111, 111, 111, 1.0f, 0.0f);
                std::snprintf(label, sizeof(label), "24ab_%s_dash_148_65_111", sd);
                runCheck(label, img1, {true, false}, g24Fails);

                auto img2 = makeDashFrame(rhd, 192, 214, 240, 232, 229, 222, 226, 224, 220, true, 176, 176, 176);
                drawUpArrowAlpha(img2, 1920, 720, tile + 320, 276, 85, 85, 85, 1.0f, 0.0f);
                drawRightArrowAlpha(img2, 1920, 720, tile + 400, 276, 132, 132, 132, 1.0f, 0.0f);
                std::snprintf(label, sizeof(label), "24ab_%s_dash_176_85_132", sd);
                runCheck(label, img2, {true, false}, g24Fails);

                // Near-uniform gray pair (no bimodal separation!) -> must stay all-dim
                auto imgNeg = makeDashFrame(rhd, 192, 214, 240, 232, 229, 222, 226, 224, 220, true, 176, 176, 176);
                drawUpArrowAlpha(imgNeg, 1920, 720, tile + 320, 276, 88, 88, 88, 1.0f, 0.0f);
                drawRightArrowAlpha(imgNeg, 1920, 720, tile + 400, 276, 94, 94, 94, 1.0f, 0.0f);
                std::snprintf(label, sizeof(label), "24ab_%s_dash_near_uniform_neg", sd);
                runCheck(label, imgNeg, {false, false}, g24Fails);

                // Full-screen 176/85/132 compound lane
                const int cx0 = rhd ? (1920 - 720) : 158;
                auto imgC = makeFullCardFrame(rhd, 238, 242, 246, 176, 176, 176, false);
                drawUpArrowAlpha(imgC, 1920, 720, cx0 + 280, 198, 85, 85, 85, 1.0f, 0.0f);
                drawRectBlend(imgC, 1920, 720, cx0 + 285, 212, cx0 + 308, 222, 132, 132, 132, 1.0f);
                drawRectBlend(imgC, 1920, 720, cx0 + 298, 214, cx0 + 310, 228, 132, 132, 132, 1.0f);
                VisionConfig cfg;
                VisionPipeline pipe;
                LaneResult l; JunctionResult j; int side = 0;
                pipe.processFrame(imgC.data(), 1920, 720, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
                pipe.processFrame(imgC.data(), 1920, 720, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
                const bool ok = l.active && l.lanes.size() == 1 && l.lanes[0].hi &&
                                l.lanes[0].follows.size() == 1 && l.lanes[0].follows[0] == "STRAIGHT_ON" &&
                                l.lanes[0].others.size() == 1 && l.lanes[0].others[0] == "RIGHT";
                std::snprintf(label, sizeof(label), "24ab_%s_full_compound_176_85_132", sd);
                if (!ok) {
                    ++g24Fails;
                    std::printf("  [FAIL] %s active=%d lanes=%zu detail=%s", label, (int)l.active, l.lanes.size(), l.detail ? l.detail : "");
                    if (!l.lanes.empty()) {
                        std::printf(" hi=%d f=%zu o=%zu", (int)l.lanes[0].hi, l.lanes[0].follows.size(), l.lanes[0].others.size());
                    }
                    std::printf("\n");
                } else {
                    std::printf("  [PASS] %s\n", label);
                }
            }
        }
        std::printf("Group 24 summary: %d failures\n", g24Fails);
        std::fflush(stdout);
        assert(g24Fails == 0);
    }

    // Group 25: Real v0.10.3 road-test regression shapes (LHD & RHD)
    {
        for (bool rhd : {false, true}) {
            const int fw = 1920, fh = 720;
            const int dx0 = rhd ? fw - 144 : 0;
            const int dx1 = rhd ? fw : 144;
            const int cx0 = rhd ? (fw - 720) : 158;
            const int cx1 = rhd ? (fw - 158) : 720;
            const int bx = rhd ? 123 : 673;

            // 25a. Adjacent boxed "未划线" lanes (per-cell L+R dashed dividers with 16px empty inter-box gap) + 2 arrows
            {
                std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
                fillRectBgra(img, fw, fh, 0, 0, fw, fh, 18, 34, 46);
                fillRectBgra(img, fw, fh, dx0, 0, dx1, fh, 42, 46, 52);
                fillRectBgra(img, fw, fh, cx0 - 2, 12, cx1 + 2, 310, 42, 48, 56);
                fillRectBgra(img, fw, fh, cx0, 14, cx1, 308, 10, 16, 26);
                fillRectBgra(img, fw, fh, cx0 + 40, 42, cx0 + 96, 120, 245, 245, 245);
                fillRectBgra(img, fw, fh, cx0 + 130, 56, cx0 + 360, 98, 245, 245, 245);
                fillRectBgra(img, fw, fh, bx, 650, bx + 26, 676, 28, 132, 245);
                fillRectBgra(img, fw, fh, bx + 8, 657, bx + 18, 669, 248, 250, 252);
                const int startX = cx0 + 110;
                for (int i = 0; i < 4; ++i) {
                    const int lx = startX + i * 54; // 38px cell + 16px inter-box gap
                    for (int dy = 0; dy < 52; dy += 14) {
                        fillRectBgra(img, fw, fh, lx, 240 + dy, lx + 3, 248 + dy, 138, 146, 158);
                        fillRectBgra(img, fw, fh, lx + 38, 240 + dy, lx + 41, 248 + dy, 138, 146, 158);
                    }
                    for (int dy = 0; dy < 3; ++dy) {
                        fillRectBgra(img, fw, fh, lx + 12, 244 + dy * 17, lx + 28, 252 + dy * 17, 138, 146, 158);
                    }
                }
                drawUpArrowBgra(img, fw, fh, startX + 236, 240, 248, 250, 252);
                drawUpArrowBgra(img, fw, fh, startX + 290, 240, 248, 250, 252);
                VisionConfig cfg;
                VisionPipeline pipe;
                LaneResult l; JunctionResult j; int side = 0;
                pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
                pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
                assert(l.active && l.lanes.size() == 6);
                for (int i = 0; i < 4; ++i) {
                    assert(!l.lanes[i].hi && l.lanes[i].follows.empty() && l.lanes[i].others.empty() && l.lanes[i].glyphW > 0);
                }
                assert(l.lanes[4].hi && l.lanes[4].follows.size() == 1 && l.lanes[4].follows[0] == "STRAIGHT_ON");
                assert(l.lanes[5].hi && l.lanes[5].follows.size() == 1 && l.lanes[5].follows[0] == "STRAIGHT_ON");
            }

            // 25b. Solid arrows with detached 1px top/bottom specks & bottom seam noise (modeled on 1551 & 1557)
            {
                std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
                const int dockX0 = rhd ? 1785 : 0;
                const int dockX1 = rhd ? fw : 135;
                const int badge = rhd ? 760 : 178;
                const int seamX = (int)(fw * (rhd ? 0.382f : 0.618f));
                const int tile = rhd ? 0 : 1200;
                fillRectBgra(img, fw, fh, 0, 0, fw, fh, 232, 229, 222);
                fillRectBgra(img, fw, fh, dockX0, 0, dockX1, fh, 226, 224, 220);
                fillRectBgra(img, fw, fh, badge, 544, badge + 34, 578, 10, 120, 230);
                fillRectBgra(img, fw, fh, badge + 8, 548, badge + 22, 570, 255, 255, 255);
                fillRectBgra(img, fw, fh, seamX - 8, 0, seamX + 8, fh, 162, 184, 210);
                fillRectBgra(img, fw, fh, tile, 0, tile + 720, 354, 192, 214, 240);
                fillRectBgra(img, fw, fh, tile, 252, tile + 720, 354, 174, 204, 240);
                fillRectBgra(img, fw, fh, tile, 354, tile + 720, 366, 147, 169, 195);
                fillRectBgra(img, fw, fh, tile, 366, tile + 720, fh, 192, 214, 240);
                drawUpArrowBgra(img, fw, fh, tile + 260, 272, 12, 18, 22);
                drawUpArrowBgra(img, fw, fh, tile + 320, 272, 12, 18, 22);
                drawUpArrowBgra(img, fw, fh, tile + 380, 272, 12, 18, 22);
                // Detached 1px specks above/below lane 1 and detached bottom seam below lane 2
                fillRectBgra(img, fw, fh, tile + 318, 268, tile + 322, 269, 12, 18, 22);
                fillRectBgra(img, fw, fh, tile + 319, 323, tile + 321, 324, 12, 18, 22);
                fillRectBgra(img, fw, fh, tile + 370, 332, tile + 390, 335, 12, 18, 22);
                drawRightArrowBgra(img, fw, fh, tile + 440, 272, 12, 18, 22);
                VisionConfig cfg;
                VisionPipeline pipe;
                LaneResult l; JunctionResult j; int side = 0;
                pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
                pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j, &side);
                assert(l.active && l.lanes.size() == 4);
                assert(l.lanes[0].hi && l.lanes[1].hi && l.lanes[2].hi && l.lanes[3].hi);
                assert(l.lanes[3].follows.size() == 1 && l.lanes[3].follows[0] == "RIGHT");
            }

            // 25c. Rounded/short RIGHT arrow must NOT trigger UTURN_RIGHT without a real lower outer leg (ny >= 0.68),
            //      while a true U-turn with an outer leg reaching ny >= 0.72 MUST remain UTURN_RIGHT.
            {
                auto makeHookCut = [&](int legEndY) {
                    ImageRgba cut;
                    cut.w = 60; cut.h = 56;
                    cut.rgba.assign((size_t)cut.w * cut.h * 4, 0);
                    auto put = [&](int x, int y) {
                        if (x < 0 || x >= (int)cut.w || y < 0 || y >= (int)cut.h) return;
                        const size_t o = ((size_t)y * cut.w + x) * 4;
                        cut.rgba[o] = 248; cut.rgba[o + 1] = 248; cut.rgba[o + 2] = 250; cut.rgba[o + 3] = 255;
                    };
                    for (int y = 12; y < 48; ++y) for (int x = 14; x < 22; ++x) put(x, y); // stem
                    for (int y = 10; y < 18; ++y) for (int x = 14; x < 42; ++x) put(x, y); // top arm
                    // Small upward peak on the right side (keeps stem tip ny < 0.08 empty)
                    for (int y = 6; y < 10; ++y) for (int x = 35; x < 41; ++x) put(x, y);
                    // Outer descending leg down to legEndY
                    for (int y = 18; y < legEndY; ++y) for (int x = 36; x < 44; ++x) put(x, y);
                    return cut;
                };
                auto resRight = classifyLaneArrows(makeHookCut(31), true); // ny <= 0.59
                assert(resRight.size() == 1 && resRight[0].hi && resRight[0].follows.size() == 1 && resRight[0].follows[0] == "RIGHT");
                auto resUturn = classifyLaneArrows(makeHookCut(39), true); // ny >= 0.78
                assert(resUturn.size() == 1 && resUturn[0].hi && resUturn[0].follows.size() == 1 && resUturn[0].follows[0] == "UTURN_RIGHT");
            }
        }
    }

    // 26. Baidu real-car regression:
    //     26a. Negative: dark Baidu header (24,24,24) + muted gray-brown lane bar (92,86,80) + open night map below
    //          (with diagonal roads, POI blocks & blue route bubble) MUST NOT trigger a false 3D junction!
    //     26b. Positive: dark Baidu header (24,24,24) + fully framed 3D junction photo (y=160..540)
    //          + gray-brown lane bar at bottom (y=542..610) MUST trigger 3D junction.
    {
        VisionConfig cfg;
        // 26a. Negative
        {
            std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
            // Open night map background
            fillRectBgra(img, fw, fh, 0, 0, fw, fh, 34, 46, 66);
            // Diagonal bright roads & POI text blocks across open map (crossing x=810 seamlessly)
            for (int y = 260; y < 640; ++y) {
                const int rx = 180 + (y - 260) * 2;
                fillRectBgra(img, fw, fh, rx, y, std::min((int)fw, rx + 26), y + 2, 138, 148, 162);
            }
            for (int row = 0; row < 4; ++row) {
                fillRectBgra(img, fw, fh, 200 + row * 110, 310 + row * 50, 290 + row * 110, 336 + row * 50, 205, 212, 220);
            }
            // Blue route bubble right below candidate zone
            fillRectBgra(img, fw, fh, 220, 560, 680, 636, 46, 118, 228);
            // Bright CarPlay dock on left
            fillRectBgra(img, fw, fh, 0, 0, 144, fh, 220, 224, 228);
            // Baidu dark neutral header card (x=158..810, y=14..158)
            fillRectBgra(img, fw, fh, 158, 14, 810, 158, 24, 24, 24);
            fillRectBgra(img, fw, fh, 196, 46, 256, 116, 248, 248, 248);
            fillRectBgra(img, fw, fh, 290, 50, 580, 96, 240, 240, 240);
            // Muted gray-brown 4-lane bar attached directly under header (y=160..248)
            fillRectBgra(img, fw, fh, 158, 160, 810, 248, 92, 86, 80);
            for (int i = 0; i < 4; ++i) {
                drawUpArrowBgra(img, fw, fh, 390 + i * 56, 174, 242, 242, 242);
            }
            CardBox c = detectGuidanceCard(img.data(), fw, fh, PixelFormat::BGRA32);
            assert(c.valid && detectNavApp(img.data(), fw, fh, PixelFormat::BGRA32, &c) == "baidu");
            VisionPipeline pipe;
            LaneResult l; JunctionResult j;
            pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j);
            pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j);
            assert(!j.active);
        }

        // 26b. Positive: real Baidu 3D junction framed between header and bottom lane bar
        {
            std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
            fillRectBgra(img, fw, fh, 0, 0, fw, fh, 34, 46, 66);
            fillRectBgra(img, fw, fh, 0, 0, 144, fh, 220, 224, 228);
            // Baidu dark neutral header card
            fillRectBgra(img, fw, fh, 158, 14, 810, 158, 24, 24, 24);
            fillRectBgra(img, fw, fh, 196, 46, 256, 116, 248, 248, 248);
            fillRectBgra(img, fw, fh, 290, 50, 580, 96, 240, 240, 240);
            // Framed 3D junction diagram (blue sky + green grass + dark road + yellow lane stripes)
            fillRectBgra(img, fw, fh, 158, 160, 810, 250, 38, 108, 212);
            fillRectBgra(img, fw, fh, 158, 250, 810, 540, 52, 168, 86);
            for (int y = 250; y < 540; ++y) {
                const int halfW = 36 + (y - 250) * 180 / 290;
                fillRectBgra(img, fw, fh, 484 - halfW, y, 484 + halfW, y + 1, 36, 38, 42);
                fillRectBgra(img, fw, fh, 484 - halfW / 3, y, 484 - halfW / 3 + 10, y + 1, 248, 204, 34);
                fillRectBgra(img, fw, fh, 484 + halfW / 3 - 10, y, 484 + halfW / 3, y + 1, 248, 204, 34);
            }
            // Muted gray-brown lane bar at BOTTOM of 3D junction
            fillRectBgra(img, fw, fh, 158, 542, 810, 610, 92, 86, 80);
            for (int i = 0; i < 4; ++i) {
                drawUpArrowBgra(img, fw, fh, 390 + i * 56, 550, 242, 242, 242);
            }
            CardBox c = detectGuidanceCard(img.data(), fw, fh, PixelFormat::BGRA32);
            assert(c.valid && detectNavApp(img.data(), fw, fh, PixelFormat::BGRA32, &c) == "baidu");
            VisionPipeline pipe;
            LaneResult l; JunctionResult j;
            pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j);
            pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j);
            assert(j.active);
        }
    }

    // 27. Real-car 2026-12-31 photo regressions (all compatible with Amap/Google/Waze)
    {
        VisionConfig cfg;
        // 27a. Single-line slim dark Baidu header (y=14..94) + bright sky/overpass/narrow grass 3D + bottom lane bar
        {
            std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
            fillRectBgra(img, fw, fh, 0, 0, fw, fh, 30, 40, 56);
            fillRectBgra(img, fw, fh, 0, 0, 144, fh, 224, 228, 232);
            // Slim single-line header (80px tall = 11.1% of 720p)
            fillRectBgra(img, fw, fh, 158, 14, 810, 94, 24, 24, 24);
            fillRectBgra(img, fw, fh, 190, 28, 236, 80, 248, 248, 248);
            fillRectBgra(img, fw, fh, 260, 34, 420, 74, 244, 244, 244);
            // Framed 3D sky + green grass + dark road + yellow lane lines
            fillRectBgra(img, fw, fh, 158, 96, 810, 230, 150, 198, 244);
            fillRectBgra(img, fw, fh, 158, 230, 810, 540, 56, 162, 82);
            for (int y = 230; y < 540; ++y) {
                const int halfW = 36 + (y - 230) * 180 / 310;
                fillRectBgra(img, fw, fh, 484 - halfW, y, 484 + halfW, y + 1, 36, 38, 42);
                fillRectBgra(img, fw, fh, 484 - halfW / 3, y, 484 - halfW / 3 + 10, y + 1, 248, 204, 34);
                fillRectBgra(img, fw, fh, 484 + halfW / 3 - 10, y, 484 + halfW / 3, y + 1, 248, 204, 34);
            }
            fillRectBgra(img, fw, fh, 158, 542, 810, 610, 92, 86, 80);
            for (int i = 0; i < 4; ++i) drawUpArrowBgra(img, fw, fh, 390 + i * 56, 550, 242, 242, 242);
            CardBox c = detectGuidanceCard(img.data(), fw, fh, PixelFormat::BGRA32);
            assert(c.valid && detectNavApp(img.data(), fw, fh, PixelFormat::BGRA32, &c) == "baidu");
            VisionPipeline pipe;
            LaneResult l; JunctionResult j;
            pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j);
            pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j);
            assert(j.active);
        }

        // 27b. Baidu expressway bright-green single-line header (RGB 14,158,76) -> "baidu" & j.active,
        //      while Google Maps teal header (RGB 1,98,99) remains "google".
        {
            std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
            fillRectBgra(img, fw, fh, 0, 0, fw, fh, 30, 40, 56);
            fillRectBgra(img, fw, fh, 0, 0, 144, fh, 224, 228, 232);
            fillRectBgra(img, fw, fh, 158, 14, 810, 98, 14, 158, 76);
            fillRectBgra(img, fw, fh, 190, 30, 236, 82, 248, 248, 248);
            fillRectBgra(img, fw, fh, 260, 34, 420, 76, 244, 244, 244);
            fillRectBgra(img, fw, fh, 158, 100, 810, 230, 145, 196, 242);
            fillRectBgra(img, fw, fh, 158, 230, 810, 540, 48, 156, 78);
            for (int y = 230; y < 540; ++y) {
                const int halfW = 36 + (y - 230) * 180 / 310;
                fillRectBgra(img, fw, fh, 484 - halfW, y, 484 + halfW, y + 1, 36, 38, 42);
                fillRectBgra(img, fw, fh, 484 - 6, y, 484 + 6, y + 1, 248, 204, 34);
            }
            fillRectBgra(img, fw, fh, 158, 542, 810, 610, 18, 132, 68);
            CardBox c = detectGuidanceCard(img.data(), fw, fh, PixelFormat::BGRA32);
            assert(c.valid && detectNavApp(img.data(), fw, fh, PixelFormat::BGRA32, &c) == "baidu");
            VisionPipeline pipe;
            LaneResult l; JunctionResult j;
            pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j);
            pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j);
            assert(j.active);

            std::vector<uint8_t> gImg((size_t)fw * fh * 4, 255);
            fillRectBgra(gImg, fw, fh, 0, 0, fw, fh, 26, 34, 46);
            fillRectBgra(gImg, fw, fh, 0, 0, 144, fh, 224, 228, 232);
            fillRectBgra(gImg, fw, fh, 158, 14, 810, 158, 1, 98, 99);
            fillRectBgra(gImg, fw, fh, 190, 44, 246, 114, 248, 248, 248);
            fillRectBgra(gImg, fw, fh, 270, 52, 520, 96, 244, 244, 244);
            CardBox gc = detectGuidanceCard(gImg.data(), fw, fh, PixelFormat::BGRA32);
            assert(gc.valid && detectNavApp(gImg.data(), fw, fh, PixelFormat::BGRA32, &gc) == "google");
        }

        // 27c. Nighttime deep-blue glowing overpass 3D diagram (no green grass, no yellow arrow)
        {
            std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
            fillRectBgra(img, fw, fh, 0, 0, fw, fh, 24, 38, 58);
            fillRectBgra(img, fw, fh, 0, 0, 144, fh, 224, 228, 232);
            fillRectBgra(img, fw, fh, 158, 14, 810, 158, 24, 24, 24);
            fillRectBgra(img, fw, fh, 196, 46, 256, 116, 248, 248, 248);
            fillRectBgra(img, fw, fh, 290, 50, 580, 96, 240, 240, 240);
            // Deep blue night sky & asphalt card with glowing blue overpass ribbon
            fillRectBgra(img, fw, fh, 158, 160, 810, 540, 18, 32, 58);
            for (int y = 220; y < 540; ++y) {
                const int halfW = 30 + (y - 220) * 160 / 320;
                fillRectBgra(img, fw, fh, 484 - halfW, y, 484 + halfW, y + 1, 34, 38, 46);
                // Glowing blue overpass path
                fillRectBgra(img, fw, fh, 484 - halfW / 2, y, 484 - halfW / 2 + 32, y + 1, 20, 115, 245);
                // Subtle textured white dashed lane dividers
                if ((y / 12) % 2 == 0) {
                    fillRectBgra(img, fw, fh, 484 - 3, y, 484 + 3, y + 1, 210, 220, 235);
                }
            }
            // High-contrast vertical ramp signpost on right edge of card
            fillRectBgra(img, fw, fh, 796, 160, 810, 540, 82, 112, 156);
            CardBox c = detectGuidanceCard(img.data(), fw, fh, PixelFormat::BGRA32);
            assert(c.valid && detectNavApp(img.data(), fw, fh, PixelFormat::BGRA32, &c) == "baidu");
            VisionPipeline pipe;
            LaneResult l; JunctionResult j;
            pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j);
            pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j);
            assert(j.active);
        }

        // 27d. 2D green-grass + dark asphalt crosswalk (38,40,44) + bottom yellow arrow MUST NOT be prematurely clipped
        {
            std::vector<uint8_t> img((size_t)fw * fh * 4, 255);
            fillRectBgra(img, fw, fh, 0, 0, fw, fh, 72, 86, 108);
            fillRectBgra(img, fw, fh, 0, 0, 144, fh, 224, 228, 232);
            fillRectBgra(img, fw, fh, 158, 14, 810, 158, 24, 24, 24);
            fillRectBgra(img, fw, fh, 196, 46, 256, 116, 248, 248, 248);
            fillRectBgra(img, fw, fh, 290, 50, 580, 96, 240, 240, 240);
            // Green grass top + dark asphalt road bottom with white crosswalk & yellow turn arrow
            fillRectBgra(img, fw, fh, 158, 160, 810, 320, 40, 186, 86);
            fillRectBgra(img, fw, fh, 158, 320, 810, 540, 38, 40, 44);
            for (int x = 180; x < 780; x += 48) {
                fillRectBgra(img, fw, fh, x, 324, x + 24, 340, 230, 232, 236);
            }
            fillRectBgra(img, fw, fh, 420, 420, 560, 495, 252, 206, 36);
            CardBox c = detectGuidanceCard(img.data(), fw, fh, PixelFormat::BGRA32);
            assert(c.valid && detectNavApp(img.data(), fw, fh, PixelFormat::BGRA32, &c) == "baidu");
            VisionPipeline pipe;
            LaneResult l; JunctionResult j;
            pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j);
            pipe.processFrame(img.data(), fw, fh, PixelFormat::BGRA32, cfg, true, true, &l, &j);
            assert(j.active && j.box.h >= 42.0f);
        }
    }

    std::printf("cockpit-cid-vision BGRA32 & Amap/Baidu LHD/RHD tests: ALL PASSED\n");
    return 0;
}
