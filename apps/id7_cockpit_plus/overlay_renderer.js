'use strict';
/**
 * overlay_renderer.js - manages ClusterRender layers across:
 *   - hud (800x480 on 0x323):
 *       * hud_road (132, 100, 544x38) : Full-width top-row road name + green highway exit square [14B],
 *         matching stock BMW HUD's full-width top street banner so long road names never clip.
 *       * hud_main (136, 100, 260x100): 3-line configurable upper-left telemetry (y=100..200, strictly above ACC y=202);
 *         automatically shifts into compact Row-2 layout (y=140..198) whenever `hud_road` occupies Row 1,
 *         and overlays cleanly on top of waze-on-cluster's HUD projection.
 *       * hud_nav  (412, 140, 264x232): Right-side vector turn-by-turn & 6-lane guidance
 *         (auto-yielding 0x323 ONLY when BMW HUD switches to an intersection mini-map, or hiding hud_nav over Waze HUD).
 *   - panel (1920x720 on slot 0x203, scene 0x010004f8): 5 outer zones + Right-Wing Media / Trip Widget
 *       1. below_speed  (392, 429, 214x84)  : Aligned under speed digits, clear of center map
 *       2. gear_d       (1463, 650, 74x56)  : White shift position 1..8 strictly right of GEAR_WIN (1380..1460)
 *       3. brake_rail   (1280, 609, 296x31) : 20-segment right-to-left DSC hydraulic brake bar (hidden in Park)
 *       4. corner_left  (8, 643, 116x66)    : Large Oil + Coolant temperatures (always visible)
 *       5. corner_right (1816, 643, 98x66)  : Large HV Battery % SoC (or Batt Temp / IAT / GBX / 12V)
 *       6. right_widget (1244, 214, 312x266): Re-implemented Right-Wing Widget (Full-color Album Art + Song +
 *          Progress Bar & Trip/Powertrain view, cycled with the left-stalk BC button).
 *   - map (1088x480 on 0x100, contend: 0): optional Map-Slot-Only mode over waze-on-cluster when user prefers
 *       KOMBI4's stock right-side BC widget.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */

const fs = require('fs');
const path = require('path');
const { ClusterRender, DEFAULT_PATH } = require('./cluster_render_client');
const { Canvas } = require('./kit/canvas');
const fontsMod = require('./kit/fonts');
const { t: tr, getLanguage } = require('./kit/i18n');
const { installStockBmwFonts, getFontSource } = require('./bmw_font');
const {
    formatTemp, formatSpeed, formatEvEff, formatFuelEff, formatPress, formatPowerKw, formatOdometer,
} = require('./units');
const {
    NW: HUD_NAV_W, NH: HUD_NAV_H, ROAD_W: HUD_ROAD_W, ROAD_H: HUD_ROAD_H,
    drawHudNav, drawHudRoadBanner, drawExitBadge, measureExitBadge, canDrawCidRow, drawHudLaneLayer, hudNavKey, hudRoadKey,
} = require('./hud_nav_renderer');
const { drawArrow } = require('./redline_hud_nav');
const { metres } = require('./redline_nav');
const {
    buildStockBackdrop, buildSolidWingBacking, clearBackdropModuleCache, decodeImage,
    DEFAULT_WING_GEOM, M_NORMAL_WING_GEOM, M_BRACKET_WING_GEOM, M_BRACKET_DEFAULT_OFFSET,
} = require('./image_decode');
const { getCarTopSchematic } = require('./car_schematic');
const { COVER_SIDE, computeTitleMarquee, resolveRightWidgetPage } = require('./media_tracker');
const { computeIceBatteryCharge, isComfortPlusDriveMode } = require('./signals');
const { LayoutStore, resolveWidgetRect } = require('./layout_config');

const DEFAULT_CONF_DIR = '/var/opt/cluster-render';
const DEFAULT_CR_STATUS = '/run/cluster-render/status.txt';
const DEFAULT_WAZE_STATUS = '/run/waze-on-cluster/status.json';
const ICE_CHARGE_MAX_KW = 15.0;
const BOLT_ROWS = [
    [4, 3], [3, 4], [3, 3], [2, 4], [1, 4],
    [0, 8], [0, 8],
    [3, 4], [3, 3], [2, 4], [2, 3], [1, 3], [1, 2],
];

function boltWidth(heightPx) {
    const h = typeof heightPx === 'number' && heightPx > 0 ? heightPx : 13;
    return h <= 14 ? 8 : Math.max(8, Math.round(h * 0.60));
}

const SPEED_GLYPH_CHARS = ['-', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

function buildSpeedGlyphAtlas(fontFamily, pxSize) {
    const sz = clamp(Math.round(Number(pxSize) || 84), 32, 128);
    const f = fontsMod.get(fontFamily, sz, '0123456789-');
    if (!f) return null;

    const items = [];
    let minOy = 0;
    let maxBot = 8;
    let widest = 2;
    let sumW = 2;

    for (let i = 0; i < SPEED_GLYPH_CHARS.length; i++) {
        const ch = SPEED_GLYPH_CHARS[i];
        const cp = ch.charCodeAt(0);
        const rg = fontsMod.resolveGlyph(f, cp);
        if (!rg || !rg.g || !rg.font || !rg.font.alpha) return null;
        const rf = rg.font;
        const sc = sz / rf.size;
        const [gx, gy, gw, gh, ox, oy, adv] = rg.g;
        const w = Math.max(1, Math.ceil(gw * sc));
        const h = Math.max(1, Math.ceil(gh * sc));
        const oxScaled = Math.round(ox * sc);
        const oyScaled = Math.round(oy * sc);
        const advScaled = Math.max(1, Math.round(adv * sc));
        if (oyScaled < minOy) minOy = oyScaled;
        if (oyScaled + h > maxBot) maxBot = oyScaled + h;
        if (w + 4 > widest) widest = w + 4;
        sumW += w + 2;
        items.push({ cp, rf, gx, gy, gw, gh, sc, w, h, ox: oxScaled, oy: oyScaled, adv: advScaled, x: 0, y: 0 });
    }

    const baselineY = Math.max(2, -Math.floor(minOy) + 2);
    const line = Math.max(16, baselineY + Math.ceil(maxBot) + 2);
    // Shelf-pack glyphs with 4px empty padding so 2px shadow dilation & bilinear filtering never bleed
    const pad = 4;
    const targetW = Math.min(1024, Math.max(widest + pad * 2, sumW + items.length * pad));
    let atlasW = 64;
    while (atlasW < targetW && atlasW < 1024) atlasW *= 2;
    if (widest + pad * 2 > atlasW && atlasW < 2048) {
        while (atlasW < widest + pad * 2 && atlasW < 2048) atlasW *= 2;
    }

    let curX = pad;
    let curY = pad;
    let shelfH = 0;
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const cellW = it.w + 4;
        const cellH = it.h + 4;
        if (curX + cellW + pad > atlasW) {
            curX = pad;
            curY += shelfH + pad;
            shelfH = 0;
        }
        it.cellX = curX;
        it.cellY = curY;
        it.cellW = cellW;
        it.cellH = cellH;
        it.x = curX + 2;
        it.y = curY + 2;
        curX += cellW + pad;
        if (cellH > shelfH) shelfH = cellH;
    }
    const rawH = Math.max(16, curY + shelfH + pad);
    const atlasH = (rawH + 3) & ~3;
    if (atlasW > 2048 || atlasH > 2048) return null;

    const pixels = Buffer.alloc(atlasW * atlasH);
    const shadowPixels = Buffer.alloc(atlasW * atlasH);
    const glyphSpecs = [];
    const shadowSpecs = [];
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const lineTop = baselineY + it.oy;
        const src = it.rf.alpha;
        const srcAtlasW = it.rf.atlasW || it.gw;
        if (it.gw > 0 && it.gh > 0 && it.y >= 0 && it.y + it.h <= atlasH && it.x >= 0 && it.x + it.w <= atlasW) {
            for (let y = 0; y < it.h; y++) {
                const sy = it.gy + Math.min(it.gh - 1, Math.floor(y / it.sc));
                const dstOff = (it.y + y) * atlasW + it.x;
                const srcRow = sy * srcAtlasW;
                for (let x = 0; x < it.w; x++) {
                    const sx = it.gx + Math.min(it.gw - 1, Math.floor(x / it.sc));
                    pixels[dstOff + x] = src[srcRow + sx] || 0;
                }
            }
            // Build 2px dilated bold shadow glyph inside [cellX..cellX+cellW, cellY..cellY+cellH]
            for (let cy = 0; cy < it.cellH; cy++) {
                const gyOut = it.cellY + cy;
                const dstRow = gyOut * atlasW;
                for (let cx = 0; cx < it.cellW; cx++) {
                    const gxOut = it.cellX + cx;
                    let mx = 0;
                    for (let dy = -2; dy <= 2; dy++) {
                        const py = gyOut + dy;
                        if (py < it.y || py >= it.y + it.h) continue;
                        const pRow = py * atlasW;
                        for (let dx = -2; dx <= 2; dx++) {
                            if (dx * dx + dy * dy > 5) continue;
                            const px = gxOut + dx;
                            if (px < it.x || px >= it.x + it.w) continue;
                            const v = pixels[pRow + px];
                            if (v > mx) mx = v;
                        }
                    }
                    shadowPixels[dstRow + gxOut] = mx;
                }
            }
        }
        glyphSpecs.push(
            it.cp + ':' + it.x + ',' + it.y + ',' + it.w + ',' + it.h + ',' + it.ox + ',' + lineTop + ',' + it.adv
        );
        shadowSpecs.push(
            it.cp + ':' + it.cellX + ',' + it.cellY + ',' + it.cellW + ',' + it.cellH + ',' + (it.ox - 2) + ',' + (lineTop - 2) + ',' + it.adv
        );
    }

    return {
        w: atlasW,
        h: atlasH,
        pixels,
        shadowPixels,
        line,
        baselineY,
        glyphs: glyphSpecs.join(' '),
        shadowGlyphs: shadowSpecs ? shadowSpecs.join(' ') : '',
    };
}

const ASCII_GPU_CHARS = (function () {
    let s = '';
    for (let cp = 0x20; cp <= 0x7e; cp++) s += String.fromCharCode(cp);
    s += '\u00b0\u00d8'; // ° and Ø
    return s;
})();

function isGpuAsciiText(str) {
    if (typeof str !== 'string' || !str.length) return false;
    for (let i = 0; i < str.length; i++) {
        const cp = str.charCodeAt(i);
        if ((cp >= 0x20 && cp <= 0x7e) || cp === 0x00b0 || cp === 0x00d8) continue;
        return false;
    }
    return true;
}

function buildAsciiGlyphAtlas(fontFamily, pxSize, skipShadow) {
    const sz = clamp(Math.round(Number(pxSize) || 24), 14, 64);
    const f = fontsMod.get(fontFamily, sz, ASCII_GPU_CHARS);
    if (!f) return null;

    const items = [];
    let minOy = 0;
    let maxBot = 6;
    let widest = 2;
    let sumW = 2;
    const supported = Object.create(null);

    for (let i = 0; i < ASCII_GPU_CHARS.length; i++) {
        const cp = ASCII_GPU_CHARS.charCodeAt(i);
        const rg = fontsMod.resolveGlyph(f, cp);
        if (!rg || !rg.g || !rg.font || !rg.font.alpha) {
            if (cp === 0x20) {
                items.push({ cp, rf: null, gx: 0, gy: 0, gw: 0, gh: 0, sc: 1, w: 1, h: 1, ox: 0, oy: 0, adv: Math.max(4, Math.round(sz * 0.28)), x: 0, y: 0 });
                supported[cp] = true;
            }
            continue;
        }
        const rf = rg.font;
        const sc = sz / rf.size;
        const [gx, gy, gw, gh, ox, oy, adv] = rg.g;
        const w = Math.max(1, Math.ceil(gw * sc));
        const h = Math.max(1, Math.ceil(gh * sc));
        const oxScaled = Math.round(ox * sc);
        const oyScaled = Math.round(oy * sc);
        const advScaled = Math.max(1, Math.round(adv * sc));
        if (oyScaled < minOy) minOy = oyScaled;
        if (oyScaled + h > maxBot) maxBot = oyScaled + h;
        if (w + 4 > widest) widest = w + 4;
        sumW += w + 2;
        supported[cp] = true;
        items.push({ cp, rf, gx, gy, gw, gh, sc, w, h, ox: oxScaled, oy: oyScaled, adv: advScaled, x: 0, y: 0 });
    }
    if (!items.length) return null;

    const baselineY = Math.max(2, -Math.floor(minOy) + 2);
    const line = Math.max(14, baselineY + Math.ceil(maxBot) + 2);
    const pad = 4;
    let atlasW = 128;
    const areaEst = Math.max(widest * line, sumW * (line + pad));
    while (atlasW < 1024 && atlasW * atlasW < areaEst * 1.4) atlasW *= 2;
    if (widest + pad * 2 > atlasW && atlasW < 2048) {
        while (atlasW < widest + pad * 2 && atlasW < 2048) atlasW *= 2;
    }

    let curX = pad;
    let curY = pad;
    let shelfH = 0;
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const cellW = it.w + 4;
        const cellH = it.h + 4;
        if (curX + cellW + pad > atlasW) {
            curX = pad;
            curY += shelfH + pad;
            shelfH = 0;
        }
        it.cellX = curX;
        it.cellY = curY;
        it.cellW = cellW;
        it.cellH = cellH;
        it.x = curX + 2;
        it.y = curY + 2;
        curX += cellW + pad;
        if (cellH > shelfH) shelfH = cellH;
    }
    const rawH = Math.max(16, curY + shelfH + pad);
    const atlasH = (rawH + 3) & ~3;
    if (atlasW > 2048 || atlasH > 2048) return null;

    const pixels = Buffer.alloc(atlasW * atlasH);
    const shadowPixels = skipShadow ? null : Buffer.alloc(atlasW * atlasH);
    const glyphSpecs = [];
    const shadowSpecs = skipShadow ? null : [];
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const lineTop = baselineY + it.oy;
        if (it.rf && it.gw > 0 && it.gh > 0 && it.y >= 0 && it.y + it.h <= atlasH && it.x >= 0 && it.x + it.w <= atlasW) {
            const src = it.rf.alpha;
            const srcAtlasW = it.rf.atlasW || it.gw;
            for (let y = 0; y < it.h; y++) {
                const sy = it.gy + Math.min(it.gh - 1, Math.floor(y / it.sc));
                const dstOff = (it.y + y) * atlasW + it.x;
                const srcRow = sy * srcAtlasW;
                for (let x = 0; x < it.w; x++) {
                    const sx = it.gx + Math.min(it.gw - 1, Math.floor(x / it.sc));
                    pixels[dstOff + x] = src[srcRow + sx] || 0;
                }
            }
            if (!skipShadow && shadowPixels) {
                for (let cy = 0; cy < it.cellH; cy++) {
                    const gyOut = it.cellY + cy;
                    const dstRow = gyOut * atlasW;
                    for (let cx = 0; cx < it.cellW; cx++) {
                        const gxOut = it.cellX + cx;
                        let mx = 0;
                        for (let dy = -2; dy <= 2; dy++) {
                            const py = gyOut + dy;
                            if (py < it.y || py >= it.y + it.h) continue;
                            const pRow = py * atlasW;
                            for (let dx = -2; dx <= 2; dx++) {
                                if (dx * dx + dy * dy > 5) continue;
                                const px = gxOut + dx;
                                if (px < it.x || px >= it.x + it.w) continue;
                                const v = pixels[pRow + px];
                                if (v > mx) mx = v;
                            }
                        }
                        shadowPixels[dstRow + gxOut] = mx;
                    }
                }
            }
        }
        glyphSpecs.push(
            it.cp + ':' + it.x + ',' + it.y + ',' + it.w + ',' + it.h + ',' + it.ox + ',' + lineTop + ',' + it.adv
        );
        if (!skipShadow && shadowSpecs) {
            shadowSpecs.push(
                it.cp + ':' + it.cellX + ',' + it.cellY + ',' + it.cellW + ',' + it.cellH + ',' + (it.ox - 2) + ',' + (lineTop - 2) + ',' + it.adv
            );
        }
    }
    return {
        w: atlasW,
        h: atlasH,
        pixels,
        shadowPixels,
        line,
        baselineY,
        glyphs: glyphSpecs.join(' '),
        shadowGlyphs: shadowSpecs ? shadowSpecs.join(' ') : '',
        supported,
    };
}

function drawLightningBolt(cv, x0, y0, col, heightPx) {
    const h = typeof heightPx === 'number' && heightPx > 0 ? heightPx : 13;
    if (h <= 14) {
        cv.fillRect(x0 + 3, y0 - 1, 5, 1, COL.outline);
        for (let r = 0; r < BOLT_ROWS.length; r++) {
            const dx = BOLT_ROWS[r][0];
            const w = BOLT_ROWS[r][1];
            cv.fillRect(x0 + dx - 1, y0 + r, w + 2, 1, COL.outline);
        }
        cv.fillRect(x0, y0 + BOLT_ROWS.length, 4, 1, COL.outline);
        for (let r = 0; r < BOLT_ROWS.length; r++) {
            cv.fillRect(x0 + BOLT_ROWS[r][0], y0 + r, BOLT_ROWS[r][1], 1, col);
        }
        return 8;
    }
    const w = boltWidth(h);
    const drawPair = (ox, oy, c) => {
        const x = x0 + ox;
        const y = y0 + oy;
        cv.triangle([
            [x + w * 0.66, y],
            [x, y + h * 0.55],
            [x + w * 0.54, y + h * 0.55],
        ], c);
        cv.triangle([
            [x + w, y + h * 0.45],
            [x + w * 0.34, y + h],
            [x + w * 0.46, y + h * 0.45],
        ], c);
    };
    const r = h >= 24 ? 1.5 : 1;
    drawPair(-r, 0, COL.outline);
    drawPair(r, 0, COL.outline);
    drawPair(0, -r, COL.outline);
    drawPair(0, r, COL.outline);
    drawPair(-1, -1, COL.outline);
    drawPair(1, 1, COL.outline);
    drawPair(0, 0, col);
    return w;
}

// Shifted +16px down so there is generous breathing room under the main digital speed digits while clearing the traffic light sign (>=536)
const BELOW_SPEED_BASE = { x: 392, y: 445, w: 214, h: 84 };
// Strictly x >= 1461 so we NEVER overlap KOMBI4's GEAR_WIN (1380..1460), which both clips digits
// and latches BMW's safety BLACK_BOX over the Right Wing (1406..1597, 342..419).
const M_SAFE_BOTTOM = 644;
const GEAR_D_BASE = { x: 1461, y: 650, w: 26, h: 56 };
// Compact stacked OEM 'CABIN' micro-header + HVAC-colored interior temp between gear_d (1461..1487) and stock ambient (+57°F at 1540+)
const CABIN_TEMP_BASE = { x: 1488, y: 654, w: 51, h: 50 };
const BRAKE_RAIL_BASE = { x: 1280, y: 609, w: 296, h: 31 };
const CORNER_LEFT_BASE = { x: 8, y: 643, w: 116, h: 66 };
// Bottom-right corner readout below battery icon (12V SoC % by default now that PHEV HV SoC overlays the HV battery gauge)
const CORNER_RIGHT_BASE = { x: 1816, y: 646, w: 98, h: 66 };
// PHEV-only HV Battery SoC % overlay centered inside the upper dark pocket of the bottom-right HV battery sub-gauge (well above the 50 mark)
const HV_SOC_GAUGE_BASE = { x: 1796, y: 452, w: 92, h: 56 };
// Right-Wing Gauge & Widget pocket (1244..1780, 88..608): full-wing calibrated gauge-face artwork backdrop
// (including pointed top-left eyebrow handle & full outer-right bezel curve down to y=601) with cover top-left at world (1376, 164)
const RIGHT_WIDGET_BASE = { x: 1244, y: 88, w: 536, h: 520 };
// Frameless motorsport speedometer digits + right-aligned OEM-style unit
const SPEED_BASE = { x: 334, y: 318, w: 296, h: 108 };
// Freely movable gear badge when gearDisplay='below_speed' is nudged or lines 1&2 are off
const GEAR_BADGE_BASE = { x: 460, y: 472, w: 76, h: 40 };
// Top-center 5AU camera pocket iOS turn card strictly inside upper black bar (y=12..96 or 12..106 covering ///M, never intruding into map area y>=108)
const TURN_CARD_BASE = { x: 760, y: 12, w: 400, h: 84 };
// Bottom-center iOS arrival ETA capsule (lifted +20px to clear parked 'Total ... km' odometer row)
const ETA_PILL_BASE = { x: 760, y: 628, w: 400, h: 46 };

// Strictly y=100..200 (<= 202 Assisted Driving / ACC set-speed & green car keep-out)
const HUD_BASE = { x: 136, y: 100, w: 268, h: 100 };
// Dedicated Lead-Car Headway badge right above BMW's green ACC car (x=284..404 < 405 nav, y=139..180 > 138 road & well above Row 3 brake)
const HUD_HEADWAY_BASE = { x: 284, y: 139, w: 120, h: 41 };
// Full-width top-row street & highway exit badge banner (x=132..676 <= 680, y=100..138)
const HUD_ROAD_BASE = { x: 132, y: 100, w: HUD_ROAD_W, h: HUD_ROAD_H };
// Right-side HUD turn-by-turn arrow & lane guidance below road banner (x=412..676 <= 680, y=140..372 <= 380)
const HUD_NAV_BASE = { x: 412, y: 140, w: HUD_NAV_W, h: HUD_NAV_H };
// Option C HUD 3D Junction Box (above lane bar) & Transparent CID Lane Cutout (below junction box)
const HUD_JUNCTION_BASE = { x: 446, y: 142, w: 208, h: 160 };
const HUD_CID_LANE_BASE = { x: 426, y: 342, w: 248, h: 52 };
const HUD_OPTICAL_BOTTOM = 394;

function normalizeHudFilterMode(v) {
    if (v === false || v === 'off') return 'off';
    if (v === 'pure') return 'pure';
    if (v === true || v === 'soft' || v === 'auto') return 'auto';
    return 'auto';
}

function normalizeHudMapZoom(v) {
    const n = Number(v);
    if (n === 100 || n === 120 || n === 133 || n === 140 || n === 150) return n;
    return 133;
}

// HUD v2 OEM-safe WOC HUD map placement presets on BMW ID7 800x480 HUD
// Standard (no left vitals): 1:1 cropped 288x288 (or compact 240x240) at right x=408..696, y=100..388 (clear of OEM ACC/speed <=395)
// Compat (with left vitals/headway): 288x240 at y=148..388 (or compact 240x200 at y=168..368), minX=408 clear of hud_headway
function resolveWocHudPreset(sizeKey, hx, hy, compatMode, zoomVal) {
    const key = sizeKey === 'compact' ? 'compact' : 'standard';
    const compat = Boolean(compatMode);
    const base = key === 'compact'
        ? (compat
            ? { pct: 30, w: 240, h: 200, x: 456, y: 168, minX: 408, minY: 146, crop: 1 }
            : { pct: 30, w: 240, h: 240, x: 456, y: 124, minX: 406, minY: 96, crop: 1 })
        : (compat
            ? { pct: 36, w: 288, h: 240, x: 408, y: 148, minX: 408, minY: 146, crop: 1 }
            : { pct: 36, w: 288, h: 288, x: 408, y: 100, minX: 406, minY: 96, crop: 1 });
    const nx = typeof hx === 'number' && isFinite(hx) ? hx : 0;
    const ny = typeof hy === 'number' && isFinite(hy) ? hy : 0;
    const x = clamp(Math.round(base.x + nx), base.minX, 704 - base.w);
    const y = clamp(Math.round(base.y + ny), base.minY, 388 - base.h);
    const dx = Math.round(x - (800 - base.w) / 2);
    const dy = Math.round(y - (480 - base.h) / 2);
    const zoom = normalizeHudMapZoom(zoomVal);
    return { pct: base.pct, w: base.w, h: base.h, crop: base.crop, zoom, x, y, dx, dy };
}

const RW_FG_OX = 8;
const RW_FG_OY = 56;
const RW_FG_W = 432;
const RW_FG_H = 408;
const RW_BG_TEX_W = 134;
const RW_BG_TEX_H = 130;
const RW_FG_LAYERS = ['rw_media', 'rw_trip', 'rw_tpms', 'rw_aux'];
const RW_ALL_LAYERS = ['rw_backdrop', 'rw_media', 'rw_trip', 'rw_tpms', 'rw_aux'];
const RW_LAYER_SET = { rw_backdrop: true, rw_media: true, rw_trip: true, rw_tpms: true, rw_aux: true };

const RECLAIMABLE_CANVAS_LAYERS = {
    rw_aux: true,
    hud_junction: true,
    hud_calib: true,
    hud_cid_lane: true,
    cluster_cid_lane: true,
    hud_nav: true,
    hud_road: true,
    hud_headway: true,
    guidance_turn_card: true,
    eta_pill: true,
    hv_soc_gauge: true,
    map_speed: true,
    map_left: true,
    map_right: true,
    map_turn_card: true,
    map_eta_pill: true,
};

function unionRects(a, b, maxW, maxH) {
    if (!a && !b) return null;
    if (!a) return { x: Math.max(0, b.x), y: Math.max(0, b.y), w: Math.min(maxW - Math.max(0, b.x), b.w), h: Math.min(maxH - Math.max(0, b.y), b.h) };
    if (!b) return { x: Math.max(0, a.x), y: Math.max(0, a.y), w: Math.min(maxW - Math.max(0, a.x), a.w), h: Math.min(maxH - Math.max(0, a.y), a.h) };
    const x0 = Math.max(0, Math.min(a.x, b.x));
    const y0 = Math.max(0, Math.min(a.y, b.y));
    const x1 = Math.min(maxW, Math.max(a.x + a.w, b.x + b.w));
    const y1 = Math.min(maxH, Math.max(a.y + a.h, b.y + b.h));
    if (x1 <= x0 || y1 <= y0) return null;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
// Optional Cluster transparent CID lane bar (bottom center OEM lane slot, above ETA pill)
const CLUSTER_CID_LANE_BASE = { x: 804, y: 546, w: 312, h: 72 };

// Slot 0x100 (1088x480 at world 416,120): borderless side-bottom readouts leaving center route x=368..680 100% clear
const MAP_SPEED_RECT = { x: 16, y: 325, w: 204, h: 84 };
const MAP_LEFT_RECT = { x: 186, y: 380, w: 182, h: 68 };
const MAP_RIGHT_RECT = { x: 680, y: 374, w: 228, h: 74 };
// Slot 0x100 (1088x480) Pure Native mode navigation cards (centered at x=544, contend: false)
const MAP_TURN_CARD_BASE = { x: 354, y: 12, w: 380, h: 90 };
const MAP_ETA_PILL_BASE = { x: 364, y: 422, w: 360, h: 44 };

const CLUSTER_LAYER_NAMES = ['below_speed', 'gear_d', 'brake_rail', 'corner_left', 'corner_right'];
const PANEL_ALL_LAYERS = [
    'below_speed', 'gear_d', 'gear_badge', 'cabin_temp', 'brake_rail', 'corner_left', 'corner_right',
    'hv_soc_gauge', 'rw_backdrop', 'rw_media', 'rw_trip', 'rw_tpms', 'rw_aux',
    'speed', 'guidance_turn_card', 'eta_pill', 'cluster_cid_lane',
    'fullview_anchor',
];
const MAP_LAYER_NAMES = ['map_speed', 'map_left', 'map_right'];
const MAP_NAV_LAYER_NAMES = ['map_turn_card', 'map_eta_pill'];

const COL = {
    clear: [0, 0, 0, 0],
    outline: [2, 6, 12, 242],
    shadow: [4, 8, 14, 224],
    white: '#f2f5fa',
    cyan: '#38c7ff',
    mediaCyan: '#45d6ff',
    icyBlue: '#5bc8ff',
    softBlue: '#9ec5eb',
    tagBlue: '#7fb8f0',
    tagGray: '#b4bcc6',
    mediaSub: '#cbd2dc',
    mediaTime: '#d4dbe4',
    amber: '#ffb347',
    amberOrange: '#ff8c2e',
    orange: '#f97316',
    red: '#ef4444',
    dim: '#9ec5eb',
    label: '#7fb8f0',
    railDim: [48, 66, 90, 125],
    mapRailDim: [38, 62, 92, 185],
    progTrack: [36, 56, 78, 175],
    tileBg: [16, 28, 46, 235],
    tileRim: [68, 112, 160, 180],
    divider: [80, 125, 175, 105],
};

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function resolvePlateStyle(val, defStyle) {
    if (val === 'none' || val === false) return 'none';
    if (val === 'glass' || val === 'glass_light' || val === 'glass_frost' || val === 'glass_solid' || val === 'frost_solid' || val === 'blackbar_clean' || val === 'outline_only') return val;
    if (val === true) return defStyle || 'glass_light';
    return defStyle || 'glass_light';
}

function scaleFactorOf(v) {
    if (v === 'compact') return 0.85;
    if (v === 'large') return 1.15;
    if (v === 'xlarge') return 1.30;
    return 1.0;
}

function cabinHvacPalette(hvacMode) {
    if (hvacMode === 'cooling') {
        return { val: '#5bc8ff', unit: '#7fb8e6' };
    }
    if (hvacMode === 'heating') {
        return { val: '#ff9f43', unit: '#d9924e' };
    }
    return { val: '#f2f5fa', unit: '#9aa6b6' };
}

function formatDuration(sec) {
    if (typeof sec !== 'number' || !isFinite(sec) || sec < 0) return '--:--';
    const s = Math.floor(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const rs = r < 10 ? '0' + r : String(r);
    if (h > 0) return h + ':' + (m < 10 ? '0' + m : String(m)) + ':' + rs;
    return m + ':' + rs;
}

/**
 * Inspect /var/opt/cluster-render/cluster-render.conf + cluster-render.local.conf.
 */
function inspectClusterSlotConfig(confDir) {
    const dir = confDir || process.env.CLUSTER_RENDER_CONF_DIR || DEFAULT_CONF_DIR;
    const files = ['cluster-render.conf', 'cluster-render.local.conf'];
    let panelSlot = null;
    let sceneId = null;
    let foundLocal = false;

    for (let i = 0; i < files.length; i++) {
        const p = path.join(dir, files[i]);
        let txt = '';
        try { txt = fs.readFileSync(p, 'utf8'); } catch (e) { continue; }
        if (i === 1) foundLocal = true;
        const lines = txt.split(/\r?\n/);
        for (let k = 0; k < lines.length; k++) {
            const line = lines[k].replace(/#.*/, '').trim();
            if (!line) continue;
            const m = line.match(/^([a-zA-Z0-9_]+)\s*=\s*(\S+)/);
            if (!m) continue;
            if (m[1] === 'panel_slot') panelSlot = m[2].toLowerCase();
            else if (m[1] === 'panel_scene_id') sceneId = m[2].toLowerCase();
        }
    }

    const resolvedSlot = panelSlot || '0x203';
    const resolvedScene = sceneId || '0x010004f8';
    const conflictSlot = resolvedSlot === '0x202' || resolvedSlot === '0x201';
    const conflictScene = resolvedScene === '0x010004f0';
    const safe = resolvedSlot === '0x203' && !conflictSlot && !conflictScene;
    return {
        safe,
        conflictSlot,
        conflictScene,
        foundLocal,
        panelSlot: panelSlot || '0x203 (default)',
        sceneId: resolvedScene,
    };
}

/**
 * Compute single bounding dirty rectangle between two equal-sized RGBA buffers.
 * Returns null if identical.
 */
function changes(was, now, w, h) {
    if (!was || was.length !== now.length) return { x: 0, y: 0, w, h };
    const row = w * 4;
    let top = 0;
    while (top < h && Buffer.compare(now.subarray(top * row, (top + 1) * row), was.subarray(top * row, (top + 1) * row)) === 0) top++;
    if (top === h) return null;
    let bot = h - 1;
    while (bot > top && Buffer.compare(now.subarray(bot * row, (bot + 1) * row), was.subarray(bot * row, (bot + 1) * row)) === 0) bot--;
    let left = w, right = -1;
    for (let y = top; y <= bot; y++) {
        const rStart = y * row;
        for (let x = 0; x < left; x++) {
            const o = rStart + x * 4;
            if (now[o] !== was[o] || now[o + 1] !== was[o + 1] || now[o + 2] !== was[o + 2] || now[o + 3] !== was[o + 3]) {
                left = x;
                break;
            }
        }
        for (let x = w - 1; x > right && x >= left; x--) {
            const o = rStart + x * 4;
            if (now[o] !== was[o] || now[o + 1] !== was[o + 1] || now[o + 2] !== was[o + 2] || now[o + 3] !== was[o + 3]) {
                right = x;
                break;
            }
        }
        if (left === 0 && right === w - 1) break;
    }
    if (right < left) return null;
    return { x: left, y: top, w: right - left + 1, h: bot - top + 1 };
}

function diffDirtyRects(was, now, w, h, maxRects) {
    const cap = maxRects > 0 ? maxRects : 16;
    if (!was || was.length !== now.length) return null;
    const row = w * 4;
    const rects = [];
    const active = [];
    const GAP_X = 12;
    for (let y = 0; y < h; y++) {
        const rOff = y * row;
        if (now.compare(was, rOff, rOff + row, rOff, rOff + row) === 0) {
            for (let i = 0; i < active.length; i++) rects.push(active[i]);
            active.length = 0;
            if (rects.length > 64) return null;
            continue;
        }
        const spans = [];
        let x = 0;
        while (x < w) {
            const o = rOff + x * 4;
            if (now[o] !== was[o] || now[o + 1] !== was[o + 1] || now[o + 2] !== was[o + 2] || now[o + 3] !== was[o + 3]) {
                const sx = x;
                x++;
                while (x < w) {
                    const o2 = rOff + x * 4;
                    if (now[o2] === was[o2] && now[o2 + 1] === was[o2 + 1] && now[o2 + 2] === was[o2 + 2] && now[o2 + 3] === was[o2 + 3]) break;
                    x++;
                }
                if (spans.length && sx - spans[spans.length - 1].x2 <= GAP_X) {
                    spans[spans.length - 1].x2 = x;
                } else {
                    spans.push({ x1: sx, x2: x });
                }
            } else {
                x++;
            }
        }
        const nextActive = [];
        const used = new Uint8Array(active.length);
        for (let s = 0; s < spans.length; s++) {
            const sp = spans[s];
            let merged = false;
            for (let a = 0; a < active.length; a++) {
                if (used[a]) continue;
                const ar = active[a];
                if (ar.x <= sp.x2 + GAP_X && (ar.x + ar.w) >= sp.x1 - GAP_X) {
                    const nx1 = Math.min(ar.x, sp.x1);
                    const nx2 = Math.max(ar.x + ar.w, sp.x2);
                    ar.x = nx1;
                    ar.w = nx2 - nx1;
                    ar.h++;
                    used[a] = 1;
                    nextActive.push(ar);
                    merged = true;
                    break;
                }
            }
            if (!merged) nextActive.push({ x: sp.x1, y, w: sp.x2 - sp.x1, h: 1 });
        }
        for (let a = 0; a < active.length; a++) {
            if (!used[a]) {
                rects.push(active[a]);
                if (rects.length > 64) return null;
            }
        }
        active.length = 0;
        for (let i = 0; i < nextActive.length; i++) active.push(nextActive[i]);
    }
    for (let i = 0; i < active.length; i++) {
        rects.push(active[i]);
        if (rects.length > 64) return null;
    }
    if (!rects.length) return [];
    while (rects.length > cap) {
        let bestI = 0, bestJ = 1, bestCost = Infinity;
        for (let i = 0; i < rects.length; i++) {
            const a = rects[i];
            const aArea = a.w * a.h;
            for (let j = i + 1; j < rects.length; j++) {
                const b = rects[j];
                const ux1 = Math.min(a.x, b.x);
                const uy1 = Math.min(a.y, b.y);
                const ux2 = Math.max(a.x + a.w, b.x + b.w);
                const uy2 = Math.max(a.y + a.h, b.y + b.h);
                const cost = ((ux2 - ux1) * (uy2 - uy1) - aArea - b.w * b.h) * 4 - 8;
                if (cost < bestCost) {
                    bestCost = cost;
                    bestI = i;
                    bestJ = j;
                }
            }
        }
        const a = rects[bestI], b = rects[bestJ];
        const ux1 = Math.min(a.x, b.x);
        const uy1 = Math.min(a.y, b.y);
        const ux2 = Math.max(a.x + a.w, b.x + b.w);
        const uy2 = Math.max(a.y + a.h, b.y + b.h);
        rects[bestI] = { x: ux1, y: uy1, w: ux2 - ux1, h: uy2 - uy1 };
        rects.splice(bestJ, 1);
    }
    let totalBytes = rects.length * 8;
    for (let i = 0; i < rects.length; i++) totalBytes += rects[i].w * rects[i].h * 4;
    if (totalBytes >= w * h * 4 * 0.78) return null;
    return rects;
}

function packRects(buf, iw, rects, owner) {
    if (rects.length === 1) return packRect(buf, iw, rects[0], owner);
    let total = 0;
    for (let i = 0; i < rects.length; i++) total += rects[i].w * rects[i].h * 4;
    const out = Buffer.allocUnsafe(total);
    let off = 0;
    for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        const rw = r.w * 4;
        for (let y = 0; y < r.h; y++) {
            const srcOff = ((r.y + y) * iw + r.x) * 4;
            buf.copy(out, off, srcOff, srcOff + rw);
            off += rw;
        }
    }
    return out;
}

function copyDirtyRects(src, dst, iw, rects) {
    const stride = iw * 4;
    for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        const rw = r.w * 4;
        for (let y = 0; y < r.h; y++) {
            const off = (r.y + y) * stride + r.x * 4;
            src.copy(dst, off, off, off + rw);
        }
    }
}

function packRect(buf, iw, r, owner) {
    const size = r.w * r.h * 4;
    // pixels() consumes the input synchronously. Bound scratch retention to 128 KiB
    // so both the 400x56 (89.6 KB) media marquee strip and 376x54 (81.2 KB) footer strip reuse scratch.
    if (r.w === iw) return buf.slice(r.y * iw * 4, r.y * iw * 4 + size);
    if (size <= 131072 && (!owner._rectScratch || owner._rectScratch.length < size))
        owner._rectScratch = Buffer.allocUnsafe(Math.min(131072, Math.ceil(size / 4096) * 4096));
    const out = size <= 131072 ? owner._rectScratch.slice(0, size) : Buffer.allocUnsafe(size);
    for (let y = 0; y < r.h; y++) {
        const srcOff = ((r.y + y) * iw + r.x) * 4;
        buf.copy(out, y * r.w * 4, srcOff, srcOff + r.w * 4);
    }
    return out;
}

function drawTextOutline(cv, str, x, y, size, color, opts) {
    const o = Object.assign({ literal: true }, opts || {});
    const r = size >= 26 ? 2 : 1;
    cv.text(str, x - r, y, size, COL.outline, o);
    cv.text(str, x + r, y, size, COL.outline, o);
    cv.text(str, x, y - r, size, COL.outline, o);
    cv.text(str, x, y + r, size, COL.outline, o);
    cv.text(str, x - 1, y - 1, size, COL.outline, o);
    cv.text(str, x + 1, y - 1, size, COL.outline, o);
    cv.text(str, x - 1, y + 1, size, COL.outline, o);
    cv.text(str, x + 1, y + 1, size, COL.outline, o);
    return cv.text(str, x, y, size, color, o);
}

/**
 * Uniform, subtle OEM text shadow for BC cards: consistent weight across all standard sizes (14..42px)
 * so 24px fields (TRIP AVG, EFFICIENCY, 12V AUX) match 28px fields (GEARBOX, TRIP DIST, FUEL RANGE).
 */
function drawTextBoldShadow(cv, str, x, y, size, color, opts) {
    const o = Object.assign({ literal: true }, opts || {});
    const shFar = [0, 2, 6, 115];
    const shNear = [0, 2, 6, 165];
    const shHalo = [0, 2, 6, 130];
    if (size >= 52) {
        cv.text(str, x + 2, y + 3, size, [0, 2, 6, 105], o);
    }
    cv.text(str, x + 2, y + 2, size, shFar, o);
    cv.text(str, x + 1, y + 1, size, shNear, o);
    cv.text(str, x - 1, y, size, shHalo, o);
    cv.text(str, x + 1, y, size, shHalo, o);
    cv.text(str, x, y - 1, size, shHalo, o);
    cv.text(str, x, y + 1, size, shHalo, o);
    return cv.text(str, x, y, size, color, o);
}

function drawTextClean(cv, str, x, y, size, color, opts) {
    const o = Object.assign({ literal: true }, opts || {});
    cv.text(str, x + 1, y + 2, size, [2, 5, 10, 185], o);
    cv.text(str, x, y + 1, size, [2, 5, 10, 135], o);
    return cv.text(str, x, y, size, color, o);
}

function fitTextLine(cv, str, maxW, sizes, fontName) {
    const clean = String(str || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return { text: '', size: sizes[0] };
    const fOpt = { font: fontName || 'bold' };
    for (let i = 0; i < sizes.length; i++) {
        const sz = sizes[i];
        if (cv.textWidth(clean, sz, fOpt) <= maxW) {
            return { text: clean, size: sz };
        }
    }
    const minSz = sizes[sizes.length - 1];
    const cps = Array.from(clean);
    while (cps.length > 3 && cv.textWidth(cps.join('').trim() + '...', minSz, fOpt) > maxW) {
        cps.pop();
    }
    return { text: cps.join('').trim() + '...', size: minSz };
}

function paintRadialGlow(cv, cx, cy, radius, rgb, peakAlpha) {
    const r0 = rgb && typeof rgb[0] === 'number' ? rgb[0] : 56;
    const g0 = rgb && typeof rgb[1] === 'number' ? rgb[1] : 178;
    const b0 = rgb && typeof rgb[2] === 'number' ? rgb[2] : 246;
    const x0 = Math.max(0, Math.floor(cx - radius));
    const x1 = Math.min(cv.w - 1, Math.ceil(cx + radius));
    const y0 = Math.max(0, Math.floor(cy - radius));
    const y1 = Math.min(cv.h - 1, Math.ceil(cy + radius));
    const invR = 1 / Math.max(1, radius);
    const d = cv.d;
    for (let y = y0; y <= y1; y++) {
        const dy = (y - cy) * invR;
        const dy2 = dy * dy;
        if (dy2 >= 1) continue;
        const rowOff = y * cv.w;
        for (let x = x0; x <= x1; x++) {
            const dx = (x - cx) * invR;
            const d2 = dx * dx + dy2;
            if (d2 >= 1) continue;
            const fall = 1 - d2;
            const a = Math.round(peakAlpha * fall * fall);
            if (a <= 0) continue;
            const o = (rowOff + x) * 4;
            d[o] = r0;
            d[o + 1] = g0;
            d[o + 2] = b0;
            d[o + 3] = a;
        }
    }
}

/**
 * Multi-style OEM glass/frosted/outline background plate:
 *   - 'glass_light'  : light smoked neutral glass (translucent, shows map softly)
 *   - 'glass_frost'  : cool BMW frosted blue-tinted translucent glass
 *   - 'glass'        : dark smoked glass (highest text contrast)
 *   - 'outline_only' : ultra-clear tint + crisp 1.5px hairline border
 *   - 'none'         : frameless (zero plate drawn)
 */
function paintNaturalGlassPlate(cv, radius, opts) {
    const o = opts || {};
    const style = o.style === 'none' ? 'none' : (o.style || 'glass');
    if (style === 'none') return;
    const box = o.box || o;
    const bx = typeof box.x === 'number' ? Math.round(box.x) : 0;
    const by = typeof box.y === 'number' ? Math.round(box.y) : 0;
    const bw = typeof box.w === 'number' ? Math.round(box.w) : cv.w;
    const bh = typeof box.h === 'number' ? Math.round(box.h) : cv.h;
    const inset = 3;
    const w = bw - inset * 2;
    const h = bh - inset * 2;
    if (w <= 4 || h <= 4) return;
    const r = Math.min(Math.max(4, radius || 16), Math.floor(Math.min(w, h) / 2));

    if (style === 'blackbar_clean') {
        // Pure frameless black backing seamlessly blending into KOMBI4 top black bar & covering stock ///M badge (zero border, zero shadow)
        cv.fillRect(bx, by, bw, bh, [0, 0, 0, 255]);
        return;
    }
    let fillRgb = [10, 12, 16];
    let alpha = typeof o.alpha === 'number' ? o.alpha : 168;
    let shadows = [24, 48, 76];
    let rimCol = [255, 255, 255, 36];
    let rimWidth = 1;
    let sheenPeak = 14;
    if (style === 'glass_light') {
        fillRgb = [18, 22, 28];
        alpha = 72;
        shadows = [6, 12, 20];
        rimCol = [255, 255, 255, 58];
        sheenPeak = 16;
    } else if (style === 'glass_frost') {
        fillRgb = [28, 40, 56];
        alpha = 92;
        shadows = [8, 16, 26];
        rimCol = [160, 210, 255, 82];
        sheenPeak = 20;
    } else if (style === 'glass_solid') {
        fillRgb = [10, 12, 16];
        alpha = 248;
        shadows = [18, 36, 58];
        rimCol = [255, 255, 255, 64];
        sheenPeak = 18;
    } else if (style === 'frost_solid') {
        fillRgb = [20, 30, 44];
        alpha = 248;
        shadows = [18, 36, 58];
        rimCol = [160, 210, 255, 88];
        sheenPeak = 20;
    } else if (style === 'outline_only') {
        fillRgb = [12, 16, 22];
        alpha = 16;
        shadows = [0, 0, 0];
        rimCol = [235, 244, 255, 132];
        rimWidth = 1.5;
        sheenPeak = 0;
    }

    if (shadows[0] > 0) cv.roundRect(bx, by, bw, bh, r + 3, [0, 0, 0, shadows[0]]);
    if (shadows[1] > 0) cv.roundRect(bx + 1, by + 1, bw - 2, bh - 2, r + 2, [0, 0, 0, shadows[1]]);
    if (shadows[2] > 0) cv.roundRect(bx + 2, by + 2, bw - 4, bh - 4, r + 1, [0, 0, 0, shadows[2]]);
    cv.roundRect(bx + inset, by + inset, w, h, r, [fillRgb[0], fillRgb[1], fillRgb[2], alpha]);

    if (sheenPeak > 0) {
        const sheenRows = Math.max(1, Math.round(h * 0.38));
        const minBodyA = Math.max(24, alpha - 20);
        const d = cv.d;
        for (let row = 0; row < sheenRows; row++) {
            const py = by + inset + row;
            if (py < 0 || py >= cv.h) continue;
            const t = row / sheenRows;
            const lift = Math.round(sheenPeak * (1 - t) * (1 - t));
            if (lift <= 0) break;
            const rowOff = py * cv.w;
            const pxEnd = Math.min(cv.w, bx + inset + w);
            for (let px = Math.max(0, bx + inset); px < pxEnd; px++) {
                const p = (rowOff + px) * 4;
                if (d[p + 3] >= minBodyA) {
                    d[p] = Math.min(255, d[p] + lift);
                    d[p + 1] = Math.min(255, d[p + 1] + lift);
                    d[p + 2] = Math.min(255, d[p + 2] + lift);
                }
            }
        }
    }

    cv.strokeRoundRect(bx + inset, by + inset, w, h, r, rimWidth, rimCol);
}

function fillSlantBar(cv, x0, y, w, h, fillW, col) {
    if (fillW <= 0) return;
    const rgba = Array.isArray(col) ? col : [69, 214, 255, 255];
    const [r, g, b, a] = [rgba[0], rgba[1], rgba[2], rgba[3] !== undefined ? rgba[3] : 255];
    const maxW = Math.min(w, Math.max(1, fillW));
    const d = cv.d;
    for (let row = 0; row < h; row++) {
        const py = y + row;
        if (py < 0 || py >= cv.h) continue;
        // BMW '/' forward-slash slant on right end: top row (row=0) extends furthest right; lower rows step left
        const slant = Math.min(Math.max(0, row), w - 1);
        const rowEnd = Math.min(x0 + w, Math.max(x0 + 1, x0 + maxW - row));
        for (let px = x0; px < rowEnd; px++) {
            if (px < 0 || px >= cv.w) continue;
            const o = (py * cv.w + px) * 4;
            d[o] = r; d[o + 1] = g; d[o + 2] = b; d[o + 3] = a;
        }
        // Subtle 1px dark outline at slant edge
        if (slant >= 0 && rowEnd >= x0 && rowEnd < cv.w) {
            const o = (py * cv.w + rowEnd) * 4;
            if (d[o + 3] < 220) {
                d[o] = 2; d[o + 1] = 6; d[o + 2] = 12; d[o + 3] = 220;
            }
        }
    }
}

function blitCoverArt(cv, ox, oy, cover, radius) {
    const side = cover.w;
    const src = cover.d;
    const dst = cv.d;
    const rad = radius || 10;
    for (let y = 0; y < side; y++) {
        const dy = y < rad ? (rad - 0.5 - y) : (y >= side - rad ? (y - (side - rad - 0.5)) : 0);
        const py = oy + y;
        if (py < 0 || py >= cv.h) continue;
        for (let x = 0; x < side; x++) {
            const dx = x < rad ? (rad - 0.5 - x) : (x >= side - rad ? (x - (side - rad - 0.5)) : 0);
            let cov = 1;
            if (dx > 0 && dy > 0) {
                const dist = Math.sqrt(dx * dx + dy * dy);
                if (dist >= rad + 0.5) continue;
                if (dist > rad - 0.5) cov = rad + 0.5 - dist;
            }
            const px = ox + x;
            if (px < 0 || px >= cv.w) continue;
            const so = (y * side + x) * 4;
            const sa = Math.round(src[so + 3] * cov);
            if (sa <= 0) continue;
            const doff = (py * cv.w + px) * 4;
            if (sa >= 254) {
                dst[doff] = src[so];
                dst[doff + 1] = src[so + 1];
                dst[doff + 2] = src[so + 2];
                dst[doff + 3] = 255;
            } else {
                const inv = 255 - sa;
                const da = dst[doff + 3];
                const outA = sa + Math.round((da * inv) / 255);
                if (outA > 0) {
                    dst[doff] = Math.round((src[so] * sa + ((dst[doff] * da * inv) / 255)) / outA);
                    dst[doff + 1] = Math.round((src[so + 1] * sa + ((dst[doff + 1] * da * inv) / 255)) / outA);
                    dst[doff + 2] = Math.round((src[so + 2] * sa + ((dst[doff + 2] * da * inv) / 255)) / outA);
                    dst[doff + 3] = outA;
                }
            }
        }
    }
    cv.strokeRoundRect(ox, oy, side, side, rad, 1, [255, 255, 255, 52]);
}

function paintEllipticalGlow(cv, cx, cy, rx, ry, rgb, peakAlpha) {
    if (!rgb || peakAlpha <= 0 || rx <= 0 || ry <= 0) return;
    const r0 = rgb[0];
    const g0 = rgb[1];
    const b0 = rgb[2];
    const x0 = Math.max(0, Math.floor(cx - rx));
    const x1 = Math.min(cv.w - 1, Math.ceil(cx + rx));
    const y0 = Math.max(0, Math.floor(cy - ry));
    const y1 = Math.min(cv.h - 1, Math.ceil(cy + ry));
    const invRx = 1 / rx;
    const invRy = 1 / ry;
    const d = cv.d;
    for (let y = y0; y <= y1; y++) {
        const dy = (y - cy) * invRy;
        const dy2 = dy * dy;
        if (dy2 >= 1) continue;
        const rowOff = y * cv.w;
        for (let x = x0; x <= x1; x++) {
            const dx = (x - cx) * invRx;
            const d2 = dx * dx + dy2;
            if (d2 >= 1) continue;
            const fall = 1 - d2;
            const sa = Math.round(peakAlpha * fall * fall);
            if (sa <= 0) continue;
            const doff = (rowOff + x) * 4;
            const da = d[doff + 3];
            if (da === 0) {
                d[doff] = r0;
                d[doff + 1] = g0;
                d[doff + 2] = b0;
                d[doff + 3] = sa;
            } else {
                const inv = 255 - sa;
                const outA = sa + Math.round((da * inv) / 255);
                if (outA > 0) {
                    d[doff] = Math.round((r0 * sa + ((d[doff] * da * inv) / 255)) / outA);
                    d[doff + 1] = Math.round((g0 * sa + ((d[doff + 1] * da * inv) / 255)) / outA);
                    d[doff + 2] = Math.round((b0 * sa + ((d[doff + 2] * da * inv) / 255)) / outA);
                    d[doff + 3] = outA;
                }
            }
        }
    }
}

const WING_BG_CACHE = new Map();
const WING_BG_CACHE_MAX = 2;

function getWingContrastTemplate(w, h, cx, cy, glowRgb, glowAlpha, o) {
    const rx = typeof o.rx === 'number' ? o.rx : 204;
    const ry = typeof o.ry === 'number' ? o.ry : 196;
    const scrimMax = typeof o.scrimAlpha === 'number' ? o.scrimAlpha : 146;
    const glowR = typeof o.glowR === 'number' ? o.glowR : 192;
    const minX = typeof o.minX === 'number' ? o.minX : 6;
    const maxX = typeof o.maxX === 'number' ? o.maxX : 420;
    const minY = typeof o.minY === 'number' ? o.minY : 52;
    const maxY = typeof o.maxY === 'number' ? o.maxY : 454;
    const r0 = glowRgb && typeof glowRgb[0] === 'number' ? glowRgb[0] : 56;
    const g0 = glowRgb && typeof glowRgb[1] === 'number' ? glowRgb[1] : 178;
    const b0 = glowRgb && typeof glowRgb[2] === 'number' ? glowRgb[2] : 246;
    const key = [w, h, cx, cy, r0, g0, b0, glowAlpha, rx, ry, scrimMax, glowR, minX, maxX, minY, maxY].join('|');
    const hit = WING_BG_CACHE.get(key);
    if (hit) {
        WING_BG_CACHE.delete(key);
        WING_BG_CACHE.set(key, hit);
        return hit;
    }
    const tpl = Buffer.alloc(w * h * 4);
    const x0 = Math.max(minX, Math.floor(Math.min(cx - rx, cx - glowR)));
    const x1 = Math.min(Math.min(w - 1, maxX), Math.ceil(Math.max(cx + rx, cx + glowR)));
    const y0 = Math.max(minY, Math.floor(Math.min(cy - ry, cy - glowR)));
    const y1 = Math.min(Math.min(h - 1, maxY), Math.ceil(Math.max(cy + ry, cy + glowR)));
    const invRx = 1 / Math.max(1, rx);
    const invRy = 1 / Math.max(1, ry);
    const invGr = 1 / Math.max(1, glowR);
    for (let y = y0; y <= y1; y++) {
        const sy = (y - cy) * invRy;
        const sy2 = sy * sy;
        const gy = (y - cy) * invGr;
        const gy2 = gy * gy;
        const rowOff = y * w;
        const botFade = (maxY - y) < 14 ? clamp((maxY - y) / 14, 0, 1) : 1;
        for (let x = x0; x <= x1; x++) {
            const sx = (x - cx) * invRx;
            const s2 = sx * sx + sy2;
            const da = s2 < 1 ? ((1 - s2) * (1 - s2) * scrimMax * botFade) / 255 : 0;
            const gx = (x - cx) * invGr;
            const g2 = gx * gx + gy2;
            const sa = g2 < 1 ? ((1 - g2) * (1 - g2) * glowAlpha * botFade) / 255 : 0;
            if (da <= 0.004 && sa <= 0.004) continue;
            const oa = sa + da * (1 - sa);
            if (oa <= 0.004) continue;
            const idx = (rowOff + x) * 4;
            tpl[idx] = Math.round((r0 * sa + 6 * da * (1 - sa)) / oa);
            tpl[idx + 1] = Math.round((g0 * sa + 11 * da * (1 - sa)) / oa);
            tpl[idx + 2] = Math.round((b0 * sa + 19 * da * (1 - sa)) / oa);
            tpl[idx + 3] = Math.round(oa * 255);
        }
    }
    WING_BG_CACHE.set(key, tpl);
    if (WING_BG_CACHE.size > WING_BG_CACHE_MAX) {
        WING_BG_CACHE.delete(WING_BG_CACHE.keys().next().value);
    }
    return tpl;
}

function paintWingContrastBackdrop(cv, cx, cy, glowRgb, glowAlpha, opts) {
    const o = opts || {};
    const tpl = getWingContrastTemplate(cv.w, cv.h, cx, cy, glowRgb, glowAlpha, o);
    const dst = Buffer.from(cv.d.buffer, cv.d.byteOffset, cv.d.byteLength);
    tpl.copy(dst);
}

function blitRgbaSprite(cv, ox, oy, sprite) {
    if (!sprite || !sprite.d || !sprite.w || !sprite.h) return;
    const sw = sprite.w;
    const sh = sprite.h;
    const src = sprite.d;
    const dst = cv.d;
    const xStart = Math.max(0, -ox);
    const xEnd = Math.min(sw, cv.w - ox);
    const yStart = Math.max(0, -oy);
    const yEnd = Math.min(sh, cv.h - oy);
    for (let y = yStart; y < yEnd; y++) {
        const dstRow = (oy + y) * cv.w;
        const srcRow = y * sw;
        for (let x = xStart; x < xEnd; x++) {
            const so = (srcRow + x) * 4;
            const sa = src[so + 3];
            if (sa === 0) continue;
            const doff = (dstRow + ox + x) * 4;
            if (sa >= 254) {
                dst[doff] = src[so];
                dst[doff + 1] = src[so + 1];
                dst[doff + 2] = src[so + 2];
                dst[doff + 3] = 255;
            } else {
                const inv = 255 - sa;
                const da = dst[doff + 3];
                const outA = sa + Math.round((da * inv) / 255);
                if (outA > 0) {
                    dst[doff] = Math.round((src[so] * sa + ((dst[doff] * da * inv) / 255)) / outA);
                    dst[doff + 1] = Math.round((src[so + 1] * sa + ((dst[doff + 1] * da * inv) / 255)) / outA);
                    dst[doff + 2] = Math.round((src[so + 2] * sa + ((dst[doff + 2] * da * inv) / 255)) / outA);
                    dst[doff + 3] = outA;
                }
            }
        }
    }
}

function drawValueWithUnitCentered(cv, valStr, unitStr, cx, baselineY, valSize, unitSize, valCol, unitCol) {
    if (!unitStr) {
        drawTextOutline(cv, valStr, cx, baselineY, valSize, valCol, { font: 'num', align: 'center' });
        return;
    }
    const gap = 5;
    const vw = cv.textWidth(valStr, valSize, { font: 'num' });
    const uw = cv.textWidth(unitStr, unitSize, { font: 'bold' });
    const x0 = Math.round(cx - (vw + gap + uw) / 2);
    drawTextOutline(cv, valStr, x0, baselineY, valSize, valCol, { font: 'num', align: 'left' });
    drawTextOutline(cv, unitStr, x0 + vw + gap, baselineY - 1, unitSize, unitCol, { font: 'bold', align: 'left' });
}

function resolveTempThresholds(settingsObj) {
    const s = settingsObj || {};
    const coldOilC = clamp(Math.round(Number(s.coldOilC !== undefined && s.coldOilC !== '' ? s.coldOilC : 75) || 75), 50, 100);
    const oilWarnC = clamp(Math.round(Number(s.oilWarnC !== undefined && s.oilWarnC !== '' ? s.oilWarnC : 118) || 118), 90, 150);
    const coolantWarnC = clamp(Math.round(Number(s.coolantWarnC !== undefined && s.coolantWarnC !== '' ? s.coolantWarnC : 108) || 108), 85, 130);
    const gearboxWarnC = clamp(Math.round(Number(s.gearboxWarnC !== undefined && s.gearboxWarnC !== '' ? s.gearboxWarnC : 105) || 105), 85, 140);
    return { coldOilC, oilWarnC, coolantWarnC, gearboxWarnC };
}

function drawTopDownCarTpms(cv, opts) {
    const midX = opts.midX;
    const topCarY = opts.topCarY;
    const tpMap = opts.tpMap || {};
    const units = opts.units;
    const severityFn = opts.severityFn;
    const isTempOnlyFn = opts.isTempOnlyFn || null;
    const isBar = Boolean(units && units.pressUnit === 'bar');
    const unitStr = isBar ? 'bar' : 'psi';

    const schematic = getCarTopSchematic();
    const carW = schematic ? schematic.w : 108;
    const carH = schematic ? schematic.h : 216;
    const carX = midX - Math.round(carW / 2);

    const frontCy = topCarY + (schematic ? schematic.frontAxleY : 47);
    const rearCy = topCarY + (schematic ? schematic.rearAxleY : 167);
    const barW = 11;
    const barH = 34;
    const leftBarX = carX + 7;
    const rightBarX = carX + carW - 7 - barW;
    const leftTickX0 = leftBarX - 18;
    const rightTickX0 = rightBarX + barW + 4;
    const leftTextX = leftTickX0 - 7;
    const rightTextX = rightTickX0 + 14 + 7;

    const corners = [
        { key: 'FL', side: 'left', wx: leftBarX, cy: frontCy, tickX: leftTickX0, tx: leftTextX, align: 'right' },
        { key: 'FR', side: 'right', wx: rightBarX, cy: frontCy, tickX: rightTickX0, tx: rightTextX, align: 'left' },
        { key: 'RL', side: 'left', wx: leftBarX, cy: rearCy, tickX: leftTickX0, tx: leftTextX, align: 'right' },
        { key: 'RR', side: 'right', wx: rightBarX, cy: rearCy, tickX: rightTickX0, tx: rightTextX, align: 'left' },
    ];

    const cornerStates = [];
    let anyLive = false;
    for (let i = 0; i < corners.length; i++) {
        const c = corners[i];
        const it = tpMap[c.key] || null;
        const sev = severityFn(c.key, it);
        if (sev !== 'none') anyLive = true;
        cornerStates.push({ c, it, sev });
    }

    paintEllipticalGlow(cv, midX, topCarY + Math.round(carH * 0.52), 56, Math.round(carH * 0.54), [2, 5, 10], 145);

    for (let i = 0; i < cornerStates.length; i++) {
        const st = cornerStates[i];
        if (st.sev === 'red' || st.sev === 'amber') {
            const gcx = st.c.wx + Math.round(barW / 2);
            const gRgb = st.sev === 'red' ? [239, 68, 68] : [255, 179, 71];
            paintEllipticalGlow(cv, gcx, st.c.cy, 34, 42, gRgb, st.sev === 'red' ? 105 : 88);
        }
    }

    for (let i = 0; i < cornerStates.length; i++) {
        const st = cornerStates[i];
        const c = st.c;
        const sev = st.sev;
        const wy = c.cy - Math.round(barH / 2);

        if (sev === 'red' || sev === 'amber') {
            const haloCol = sev === 'red' ? [239, 68, 68, 110] : [255, 179, 71, 95];
            const fillCol = sev === 'red' ? [239, 68, 68, 255] : [255, 179, 71, 255];
            cv.roundRect(c.wx - 2, wy - 2, barW + 4, barH + 4, 6, haloCol);
            cv.roundRect(c.wx, wy, barW, barH, 4, fillCol);
        } else if (sev === 'ok') {
            cv.roundRect(c.wx, wy, barW, barH, 4, [38, 46, 58, 245]);
            cv.strokeRoundRect(c.wx, wy, barW, barH, 4, 1.5, [196, 210, 226, 225]);
        } else {
            cv.roundRect(c.wx, wy, barW, barH, 4, [16, 22, 32, 165]);
            cv.strokeRoundRect(c.wx, wy, barW, barH, 4, 1.2, [86, 102, 122, 140]);
        }
    }

    if (schematic) {
        blitRgbaSprite(cv, carX, topCarY, schematic);
    }

    for (let i = 0; i < cornerStates.length; i++) {
        const st = cornerStates[i];
        const c = st.c;
        const it = st.it;
        const sev = st.sev;

        const tickCol = sev === 'red' ? [239, 68, 68, 215]
            : (sev === 'amber' ? [255, 179, 71, 205]
                : (sev === 'ok' ? [142, 160, 182, 105] : [84, 100, 120, 75]));
        cv.fillRect(c.tickX, c.cy - 1, 14, 2, tickCol);

        const hasPress = Boolean(it && typeof it.pressureBar === 'number' && isFinite(it.pressureBar) && it.pressureBar > 0.1 && it.pressureBar <= 7);
        const hasTemp = Boolean(it && typeof it.tempC === 'number' && isFinite(it.tempC) && it.tempC >= -45 && it.tempC <= 160);
        const isTempOnly = Boolean(isTempOnlyFn && isTempOnlyFn(c.key, it));
        const pLow = hasPress && (
            (typeof it.targetBar === 'number' && it.targetBar > 0.5 && (it.targetBar - it.pressureBar) >= 0.28) ||
            it.pressureBar < 1.72
        );
        const pCol = (isTempOnly && !pLow)
            ? COL.white
            : (sev === 'red' ? COL.red : (sev === 'amber' ? COL.amber : (hasPress ? COL.white : '#6e849c')));
        const uCol = (isTempOnly && !pLow)
            ? '#8aa3be'
            : (sev === 'red' ? '#f87171' : (sev === 'amber' ? '#f6ba67' : '#8aa3be'));
        const tCol = isTempOnly
            ? (sev === 'red' ? COL.red : COL.amber)
            : ((hasTemp && it.tempC >= 85) ? (it.tempC >= 98 ? COL.red : COL.amber) : '#84a9ce');

        const line1Y = c.cy + 8;
        const line2Y = c.cy + 32;
        if (hasPress) {
            const numStr = isBar ? it.pressureBar.toFixed(1) : String(Math.round(it.pressureBar * 14.5038));
            const numSz = 38;
            const unitSz = 16;
            const gap = 4;
            if (c.align === 'right') {
                const uw = cv.textWidth(unitStr, unitSz, { font: 'bold' });
                drawTextOutline(cv, unitStr, c.tx, line1Y - 1, unitSz, uCol, { font: 'bold', align: 'right' });
                drawTextOutline(cv, numStr, c.tx - uw - gap, line1Y, numSz, pCol, { font: 'num', align: 'right' });
            } else {
                const vw = cv.textWidth(numStr, numSz, { font: 'num' });
                drawTextOutline(cv, numStr, c.tx, line1Y, numSz, pCol, { font: 'num', align: 'left' });
                drawTextOutline(cv, unitStr, c.tx + vw + gap, line1Y - 1, unitSz, uCol, { font: 'bold', align: 'left' });
            }
        } else {
            drawTextOutline(cv, '--', c.tx, line1Y - 2, 34, '#6e849c', { font: 'num', align: c.align });
        }

        if (hasTemp) {
            drawTextOutline(cv, formatTemp(it.tempC, units).text, c.tx, line2Y, isTempOnly ? 23 : 20, tCol, { font: 'bold', align: c.align });
        }
    }

    return { anyLive, carBottomY: topCarY + carH };
}

function resolveCornerRightMode(settingVal, profile, t, hvSocGaugeOn) {
    const mode = settingVal || 'auto';
    if (mode === 'off') return 'off';
    if (mode !== 'auto') return mode;
    const isPhev = Boolean((profile && profile.vehicleType === 'phev') ||
        typeof (t && t.soc) === 'number' ||
        typeof (t && t.battTempC) === 'number');
    // Now that PHEV HV Battery % overlays the HV battery gauge by default, bottom-right auto-selects 12V % (or 12V V)
    if (t && typeof t.soc12 === 'number' && isFinite(t.soc12)) return 'soc12';
    if (t && typeof t.v12 === 'number' && isFinite(t.v12)) return 'v12';
    if (isPhev) {
        if (hvSocGaugeOn === false) return 'soc';
        if (t && typeof t.battTempC === 'number' && isFinite(t.battTempC)) return 'batt';
        return 'soc12';
    }
    return 'iat';
}

function formatCornerRightMetric(t, units, mode, thresholds) {
    let tag = '12V';
    let valText = '--';
    let col = COL.dim;
    const gbxWarnC = thresholds && typeof thresholds.gearboxWarnC === 'number' ? thresholds.gearboxWarnC : 105;

    if (mode === 'soc12') {
        tag = '12V';
        if (typeof t.soc12 === 'number' && isFinite(t.soc12)) {
            const pct12 = clamp(Math.round(t.soc12), 0, 100);
            valText = pct12 + '%';
            col = pct12 < 40 ? COL.red : (pct12 < 55 ? COL.amber : COL.white);
        } else {
            valText = '--%';
        }
    } else if (mode === 'soc') {
        tag = 'SOC';
        if (typeof t.soc === 'number' && isFinite(t.soc)) {
            const pct = clamp(Math.round(t.soc), 0, 100);
            valText = pct + '%';
            col = pct <= 10 ? COL.red : (pct <= 20 ? COL.amber : COL.white);
        } else {
            valText = '--%';
        }
    } else if (mode === 'batt') {
        tag = 'BAT';
        valText = formatTemp(t.battTempC, units).text;
        if (typeof t.battTempC === 'number') {
            col = t.battTempC < 18 ? COL.icyBlue
                : t.battTempC > 32 ? (t.battTempC >= 40 ? COL.red : COL.amber)
                : COL.white;
        }
    } else if (mode === 'gbx') {
        tag = 'GBX';
        valText = formatTemp(t.gearboxOilC, units).text;
        col = (typeof t.gearboxOilC === 'number' && t.gearboxOilC >= gbxWarnC) ? COL.red : COL.white;
    } else if (mode === 'v12') {
        tag = '12V';
        valText = (typeof t.v12 === 'number' && isFinite(t.v12)) ? (t.v12.toFixed(1) + 'V') : '--';
        col = (typeof t.v12 === 'number' && t.v12 < 12.1) ? COL.amber : COL.white;
    } else {
        tag = 'IAT';
        valText = formatTemp(t.iatC, units).text;
        col = COL.white;
    }
    return { tag, valText, col };
}

function formatLeadHeadwayParts(lead, units, mode) {
    if (!lead || !lead.active || typeof lead.gapM !== 'number' || !isFinite(lead.gapM)) return null;
    const isMi = units && units.distUnit === 'mi';
    const isMph = units && units.speedUnit === 'mph';
    let distStr;
    if (isMi) {
        const ft = Math.round(lead.gapM * 3.28084);
        distStr = ft >= 528 ? ((lead.gapM * 0.000621371).toFixed(1) + ' mi') : (ft + ' ft');
    } else {
        distStr = lead.gapM < 10 ? (lead.gapM.toFixed(1) + ' m') : (Math.round(lead.gapM) + ' m');
    }

    const hasHw = typeof lead.headwaySec === 'number' && isFinite(lead.headwaySec);
    const primaryStr = hasHw ? (lead.headwaySec.toFixed(1) + 's') : distStr;
    const primaryCol = hasHw
        ? (lead.headwaySec < 1.0 ? COL.red : (lead.headwaySec < 1.5 ? COL.amber : COL.cyan))
        : (lead.gapM < 3.0 ? COL.amber : COL.cyan);
    const secDistStr = hasHw ? distStr : '';

    let deltaStr = '';
    let deltaCol = COL.softBlue;
    if (mode === 'full' && typeof lead.relSpeedKmh === 'number' && isFinite(lead.relSpeedKmh)) {
        const rv = Math.round(isMph ? lead.relSpeedKmh * 0.621371 : lead.relSpeedKmh);
        const dead = isMph ? 2 : 3;
        if (Math.abs(rv) >= dead) {
            deltaStr = (rv > 0 ? '+' : '') + rv + (isMph ? ' mph' : ' km/h');
            deltaCol = rv <= (isMph ? -10 : -16) ? COL.red : (rv < 0 ? COL.amber : COL.softBlue);
        }
    }
    return { primaryStr, primaryCol, secDistStr, deltaStr, deltaCol, distStr };
}

// Compare only the inner area of a nearly square source crop. The vision image
// has already been scaled. No crop copies or long-lived cover references.
function matchesAlbum(j,cover) {
    if (!cover || !cover.d || !j || !j.rgba || cover.w<12 || cover.h<12 || j.w<12 || j.h<12) return false;
    let diff=0, low=255, high=0;
    for (let y=1;y<=12;y++) for (let x=1;x<=12;x++) {
        const i=4*(Math.floor(y*j.h/13)*j.w+Math.floor(x*j.w/13));
        const b=4*(Math.floor(y*cover.h/13)*cover.w+Math.floor(x*cover.w/13));
        for (let c=0;c<3;c++) diff+=Math.abs(j.rgba[i+c]-cover.d[b+c]);
        high=Math.max(high,cover.d[b+1]); low=Math.min(low,cover.d[b+1]);
        if (diff>144*3*14) return false;
    }
    return high-low>=54 && diff<=144*3*14;
}

const MARQUEE_ASSET_W = 2048;
const MARQUEE_ASSET_H = 56;
const MEDIA_MARQUEE_FS = [
    '#version 100',
    'precision mediump float;',
    'varying vec2 v_uv;',
    'uniform sampler2D u_tex;',
    'uniform vec4 u_scroll;',
    'uniform vec4 u_fade;',
    'void main() {',
    '    float px = v_uv.x * u_scroll.y;',
    '    float srcX = u_scroll.x + px;',
    '    if (srcX < 0.0 || srcX >= u_scroll.w) {',
    '        gl_FragColor = vec4(0.0);',
    '        return;',
    '    }',
    '    float u = (floor(srcX) + 0.5) / u_scroll.z;',
    '    float v = (floor(v_uv.y * 56.0) + 0.5) / 56.0;',
    '    vec4 col = texture2D(u_tex, vec2(u, v));',
    '    float fade = 1.0;',
    '    if (u_fade.x > 0.5 && px < u_fade.z) fade *= clamp(px / u_fade.z, 0.0, 1.0);',
    '    if (u_fade.y > 0.5 && px > (u_scroll.y - u_fade.z)) fade *= clamp((u_scroll.y - 1.0 - px) / u_fade.z, 0.0, 1.0);',
    '    col.a *= fade * u_fade.w;',
    '    gl_FragColor = col;',
    '}',
].join('\n');

const MEDIA_PROG_FS = [
    '#version 100',
    'precision mediump float;',
    'varying vec2 v_uv;',
    'uniform vec4 u_prog;',
    'void main() {',
    '    float frac = clamp(u_prog.x, 0.0, 1.0);',
    '    vec4 trackCol = vec4(0.16, 0.21, 0.28, 0.78);',
    '    vec4 fillCol = u_prog.y > 0.5 ? vec4(1.0, 0.70, 0.28, 1.0) : (u_prog.z > 0.5 ? vec4(1.0, 0.46, 0.11, 1.0) : vec4(0.27, 0.84, 1.0, 1.0));',
    '    float slant = (1.0 - v_uv.y) * 0.02;',
    '    float x = v_uv.x - slant;',
    '    if (x < 0.0 || x > 0.98) { gl_FragColor = vec4(0.0); return; }',
    '    float normX = x / 0.98;',
    '    vec4 col = normX <= max(0.035, frac) ? fillCol : trackCol;',
    '    col.a *= u_prog.w;',
    '    gl_FragColor = col;',
    '}',
].join('\n');

const BRAKE_RAIL_FS = [
    '#version 100',
    'precision mediump float;',
    'varying vec2 v_uv;',
    'uniform vec4 u_brake;',
    'void main() {',
    '    float n = max(1.0, u_brake.z);',
    '    float pos = v_uv.x * n;',
    '    float idx = floor(pos);',
    '    float f = fract(pos);',
    '    if (f < 0.14 || f > 0.88) { gl_FragColor = vec4(0.0); return; }',
    '    float fromRight = (n - 1.0) - idx;',
    '    vec4 col = vec4(0.18, 0.22, 0.28, 0.55);',
    '    if (u_brake.x > 0.5 && fromRight < u_brake.x) {',
    '        col = fromRight >= 13.0 ? vec4(0.95, 0.22, 0.22, 1.0) : (fromRight >= 6.0 ? vec4(1.0, 0.50, 0.14, 1.0) : vec4(1.0, 0.72, 0.22, 1.0));',
    '    } else if (u_brake.x < 0.5 && u_brake.y > 0.5 && idx < u_brake.y) {',
    '        col = vec4(0.27, 0.84, 1.0, 1.0);',
    '    }',
    '    col.a *= u_brake.w;',
    '    gl_FragColor = col;',
    '}',
].join('\n');

const TRIP_BOOMERANG_FS = [
    '#version 100',
    'precision mediump float;',
    'varying vec2 v_uv;',
    'uniform vec4 u_trip;',
    'uniform vec4 u_box;',
    'void main() {',
    '    float px = u_box.x + v_uv.x * u_box.z;',
    '    float py = u_box.y + v_uv.y * u_box.w;',
    '    float dy = py - 220.0;',
    '    float lTop = 342.0 + 0.84 * dy;',
    '    float lBot = 342.0 - 0.58 * dy;',
    '    float dL = lTop - lBot;',
    '    float ox = 0.5 * (lTop + lBot) - 0.5 * sqrt(dL * dL + 1600.0);',
    '    float ix = ox - 32.0;',
    '    if (px < ix || px > ox) { gl_FragColor = vec4(0.0); return; }',
    '    float depth = clamp((px - ix) / 32.0, 0.0, 1.0);',
    '    if (py >= 98.0 && py <= 324.0) {',
    '        float yFill = 324.0 - clamp(u_trip.x, 0.0, 1.0) * 226.0;',
    '        bool isLit = (u_trip.w > 0.5) && (py >= yFill);',
    '        bool isCap = (u_trip.w > 0.5) && (u_trip.x > 0.01) && (abs(py - yFill) <= 1.2);',
    '        if (px >= ox - 2.0) {',
    '            gl_FragColor = isLit ? vec4(0.965, 0.988, 1.0, 0.988) : vec4(0.824, 0.878, 1.0, 0.902);',
    '            return;',
    '        }',
    '        if (px <= ix + 1.0) {',
    '            gl_FragColor = vec4(0.337, 0.424, 0.525, 0.569);',
    '            return;',
    '        }',
    '        vec3 capRgb = vec3(0.973, 0.988, 1.0);',
    '        vec3 f0 = vec3(0.643, 0.675, 0.722);',
    '        vec3 fd = vec3(0.235, 0.227, 0.220);',
    '        if (u_trip.z > 0.5 && u_trip.z < 1.5) {',
    '            capRgb = vec3(0.843, 0.980, 1.0);',
    '            f0 = vec3(0.110, 0.635, 0.918);',
    '            fd = vec3(0.165, 0.243, 0.082);',
    '        } else if (u_trip.z >= 1.5 && u_trip.z < 2.5) {',
    '            capRgb = vec3(1.0, 0.839, 0.698);',
    '            f0 = vec3(0.753, 0.212, 0.016);',
    '            fd = vec3(0.247, 0.204, 0.024);',
    '        } else if (u_trip.z >= 2.5) {',
    '            capRgb = vec3(1.0, 0.816, 0.824);',
    '            f0 = vec3(0.690, 0.086, 0.118);',
    '            fd = vec3(0.298, 0.141, 0.141);',
    '        }',
    '        if (isCap) { gl_FragColor = vec4(capRgb, 1.0); return; }',
    '        if (isLit) { gl_FragColor = vec4(f0 + depth * fd, 0.925); return; }',
    '        gl_FragColor = vec4(0.071 + depth * 0.055, 0.110 + depth * 0.071, 0.165 + depth * 0.086, 0.808);',
    '        return;',
    '    }',
    '    if (py >= 330.0 && py <= 362.0) {',
    '        float yRegFill = 330.0 + clamp(u_trip.y, 0.0, 1.0) * 32.0;',
    '        bool isRegLit = (u_trip.y > 0.01) && (py <= yRegFill);',
    '        if (px >= ox - 2.0) {',
    '            gl_FragColor = isRegLit ? vec4(0.333, 0.855, 1.0, 0.973) : vec4(0.463, 0.557, 0.667, 0.725);',
    '            return;',
    '        }',
    '        if (px <= ix + 1.0) {',
    '            gl_FragColor = vec4(0.282, 0.376, 0.494, 0.569);',
    '            return;',
    '        }',
    '        if (isRegLit) {',
    '            gl_FragColor = vec4(0.110 + depth * 0.157, 0.580 + depth * 0.267, 1.0, 0.941);',
    '            return;',
    '        }',
    '        gl_FragColor = vec4(0.055, 0.094, 0.149, 0.776);',
    '        return;',
    '    }',
    '    gl_FragColor = vec4(0.0);',
    '}',
].join('\n');

class OverlayRenderer {
    constructor(opts) {
        const o = opts || {};
        this.log = o.log || { info: () => {}, warn: () => {}, error: () => {} };
        installStockBmwFonts(fontsMod, { cacheDir: o.dataDir, fontDir: o.fontDir, log: this.log });
        this.socketPath = o.socketPath || process.env.COCKPIT_PLUS_SOCKET || process.env.CLUSTER_METRICS_SOCKET || process.env.HUD_CLUSTER_SOCKET || DEFAULT_PATH;
        this.confDir = o.confDir || process.env.CLUSTER_RENDER_CONF_DIR || DEFAULT_CONF_DIR;
        this.crStatusPath = o.crStatusPath || process.env.CLUSTER_RENDER_STATUS_PATH || DEFAULT_CR_STATUS;
        this.wazeStatusPath = o.wazeStatusPath || process.env.WAZE_STATUS_PATH || DEFAULT_WAZE_STATUS;
        this._hudFilterCtlPath = o.wazeCtlPath || '/dev/shm/waze-on-cluster/ctl.sock';
        this._wocHudOwned = false;
        this._wocCtlSendAt = 0;
        this._wocHudSig = '';
        this._wocHudTries = 0;
        this._wocFilterSig = '';
        this._wocFilterTries = 0;
        this.nativeZoomPath = o.nativeZoomPath || process.env.COCKPIT_NATIVE_ZOOM_PATH ||
            (fs.existsSync('/dev/shm') ? '/dev/shm/cockpit-native-zoom' : '/tmp/cockpit-native-zoom');
        this.nativeMapZoomPct = 140;
        this._writtenNativeZoom = null;
        this.mediaMarqueeActive = false;
        this.mediaMarqueeGpuActive = false;
        this._marqueeCv = null;
        this._marqueeGpu = null;
        this._marqueeGpuFailed = false;
        this._marqueeDeferred = null;
        this._mediaTitleThrottle = { trackKey: '', dispTitle: '', dispSinceMs: 0, lastChangeAt: 0, pendingTitle: '' };
        this._mediaThrottleTimer = null;
        this._crDrainCount = 0;
        this._crDrainSock = null;
        this._crDrainHandler = null;
        this._rwSawDrainSinceBlock = false;
        this._mediaTitleBgBuf = null;
        this._mediaFooterBgBuf = null;
        this.layerBytes = Object.create(null);
        this.marqueeStats = { gpu: false, texUploads: 0, uniformShifts: 0, cpuFallbacks: 0 };
        this.effectStats = { progFallbacks: 0, brakeFallbacks: 0, tripFallbacks: 0, preloadActivations: 0, preloadRevocations: 0 };
        this._mediaProgGpu = null;
        this._mediaProgGpuFailed = false;
        this._brakeGpu = null;
        this._brakeGpuFailed = false;
        this._tripBoomerangGpu = null;
        this._tripBoomerangGpuFailed = false;
        this._gpuFonts = Object.create(null);
        this._gpuFontFailedKeys = Object.create(null);
        this._gpuTexts = Object.create(null);
        this._gpuTextFailedSlots = Object.create(null);
        this._speedGpuFailed = false;
        this._wocPreTakeover = null;
        this._bsSmooth = { l1At: 0, l2At: 0, l1Mode: '', l2Mode: '', hero: null, subText: '' };
        this._lastPrevBufReclaimAt = 0;
        this._rwTargetPage = '';
        this._rwDeliveredPage = '';
        this._rwSeq = 0;
        this._rwBlockedPending = false;
        this._rwLastDrawMs = 0;
        this._rwLastDiffMs = 0;
        this._rwHistory = [];
        this._rwPageKeys = Object.create(null);
        this._rwBackdropKey = '';
        this._rwSharedCv = null;
        this._crConnEpoch = 1;
        this._renderDepth = 0;
        this._mLayoutMode = 'standard';
        this._panelPreloadActive = false;
        this._panelPreloadExpired = false;
        this._panelPreloadUntilMs = 0;
        this._panelPreloadRefs = [];
        this._bcReanchorOnNextRender = false;
        this.ClusterRenderCtor = o.ClusterRender || ClusterRender;
        this.layoutStore = new LayoutStore(o.layoutPath);
        this.isBench = Boolean(o.allowPanel || process.env.COCKPIT_PLUS_BENCH === '1' || process.env.CLUSTER_METRICS_BENCH === '1');
        this.cr = null;
        this.connected = false;
        this.ready = false;
        this.targets = '';
        this.layers = {}; // name -> { ref, target, rect, cv, prevBuf, visible }
        this.refused = [];
        this.wazeShowing = false;
        this.lastWazeCheck = 0;
        this.lastCrStatusCheck = 0;
        this.slotStatus = inspectClusterSlotConfig(this.confDir);
        this._lastSlotCheck = Date.now();
        this._lastHudNavCtx = null;
        this._mediaTitleBg = null;
        this._mediaFooterBg = null;
        this._lastMediaStaticKey = '';
        this._lastMediaFooterKey = '';
        this._lastMediaOffKey = '';
        this.bytesSent = 0;
        this.lastHudNavKey = '';
        this.lastHudRoadKey = '';
        this.lastRightWidgetKey = '';
        this.lastTurnCardKey = '';
        this.lastEtaPillKey = '';
        this.lastSpeedKey = '';
        this._turnCardHold = null;
        this._wasCharging = false;
        this._bcBase = 0;
        this._activeAlertKey = '';
        this._alertBcBase = 0;
        this._alertDismissed = false;
        this._activeJunctionKey = '';
        this._junctionBcBase = 0;
        this._junctionDismissed = false;
        this.lastHudCidLaneKey = '';
        this.lastHudJuncKey = '';
        this.lastClusterCidLaneKey = '';
        this._iceChgState = {};
        this._effDisplay = { numAtMs: 0, barFuelL100: null, barEvKmKwh: null, numFuelL100: null, numEvKmKwh: null, mode: '' };
        this._backdropCache = null;
        this.hostConfigKey = '';
        this._hostLostSince = 0;
        this._lastHostRetryAt = 0;
        this.userMapMode = 'fullview_dials';
        this.hostModeActive = 'native';
        this.crHostLayers = false;
        this.crHostMask = false;
        this.crRenderState = false;
        this.crTexts = false;
        this._speedGpu = null;
        this._lastSpeedCtx = null;
        this.hostingState = '';
        this.hostingReason = '';
        this.mapHostedInto = '';
        this.mapTargetState = '';
        this.mapTargetReason = '';
        this.mapSlotLocked = false;
        this._standbyRescueActive = false;
        this.standbyRescue = false;
        this.wazeStatus = null;
        this.bezelMaskMode = 'off';
        this.lastSummary = {};
    }

    isMapHostedLive() {
        return (this.hostModeActive === 'fullview_dials' || this.hostModeActive === 'center_masked' || this.hostModeActive === 'standby_center') &&
            (this.hostingState === 'live' || this.mapHostedInto === 'panel');
    }

    _parseMapTargetSize() {
        const m = /(?:^|,)\s*map\s*:\s*(\d+)x(\d+)/i.exec(String(this.targets || ''));
        if (m) {
            const w = parseInt(m[1], 10);
            const h = parseInt(m[2], 10);
            if (w >= 64 && h >= 32) return { w, h };
        }
        return { w: 1088, h: 480 };
    }

    _fullviewHostRect() {
        // Crop hosted map vertically to the visible contour band (y=76..616, matching topY=86..112 & botY=598..606)
        // with 1:1 aspect ratio so VPP/packed upload drops 25% invisible rows and GPU shading drops 19% at zero visual cost.
        const ms = this._parseMapTargetSize();
        const dstY = 76;
        const dstH = 540;
        const srcY = Math.max(0, Math.min(ms.h - 32, Math.floor((ms.h * dstY) / 720) & ~1));
        const srcH = Math.max(32, Math.min(ms.h - srcY, Math.floor((ms.h * dstH) / 720) & ~1));
        return {
            target: 'map',
            x: 144,
            y: dstY,
            w: 1632,
            h: dstH,
            src_x: 0,
            src_y: srcY,
            src_w: ms.w,
            src_h: srcH,
            shown: 1,
        };
    }

    // Expiring lease releases the projection even in native 0x100 mode.
    _syncSportPause(on, now) {
        if (!on && !this._sportLeaseAt) return;
        if (on && this._sportLeaseAt && now >= this._sportLeaseAt && now - this._sportLeaseAt < 2000) return;
        try {
            const p = this.nativeZoomPath + '-sport';
            if (on) fs.writeFileSync(p, '1');
            else if (fs.existsSync(p)) fs.unlinkSync(p);
            this._sportLeaseAt = on ? now : 0;
        } catch (e) { this._sportLeaseAt = on ? now : 0; }
    }

    _syncNativeMapZoom(rawVal) {
        const parsed = Math.round(Number(rawVal));
        const pct = (isFinite(parsed) && parsed >= 100 && parsed <= 150) ? parsed : 140;
        this.nativeMapZoomPct = pct;
        if (this._writtenNativeZoom === pct || !this.nativeZoomPath) return;
        this._writtenNativeZoom = pct;
        try {
            const tmpPath = this.nativeZoomPath + '.tmp';
            fs.writeFileSync(tmpPath, String(pct) + '\n', 'utf8');
            try { fs.chmodSync(tmpPath, 0o644); } catch (e) { /* windows / non-posix */ }
            fs.renameSync(tmpPath, this.nativeZoomPath);
        } catch (e) { /* non-fatal on read-only / Windows test paths */ }
    }

    _syncMapHost(mode, featherMode, standbyCenter, panelAllowed, customFeatherPx, nowMs, sleeping, featherAlphaOpt) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const cleanMode = (mode === 'native' || mode === 'off')
            ? 'native'
            : ((mode === 'center_panel' || mode === 'center') ? 'center_panel' : 'fullview_dials');
        this.userMapMode = cleanMode;
        // ClusterRender replays queued hosts before emitting ready. A host
        // queued before hello would cover the dials without a shader mask.
        const canShaderHost = Boolean(panelAllowed) &&
            (!this.cr || (this.ready && this.crHostLayers && this.crHostMask));
        let effectiveMode = 'native';
        let maskModeNum = 0;
        if (canShaderHost && cleanMode === 'fullview_dials') {
            effectiveMode = 'fullview_dials';
            if (this.crHostMask) {
                if (featherMode === 'smart_digits' || featherMode === 'asymmetric_digits' || featherMode === 'tight_digits') {
                    maskModeNum = 3;
                } else {
                    maskModeNum = 1;
                }
            } else {
                maskModeNum = 0;
            }
        }
        this.hostModeActive = effectiveMode;

        const wantsHost = effectiveMode !== 'native';
        const featherPx = (featherMode === 'smart_digits' || featherMode === 'asymmetric_digits' || featherMode === 'tight_digits') ? 26
            : (featherMode === 'tight' ? 36
                : (featherMode === 'wide' ? 84
                    : (featherMode === 'custom' ? clamp(Math.round(Number(customFeatherPx) || 52), 20, 160) : 52)));
        const parsedAlpha = Number(featherAlphaOpt);
        const alphaPct = (isFinite(parsedAlpha) && parsedAlpha >= 1) ? clamp(Math.round(parsedAlpha), 1, 100) : 50;
        this.mapFeatherPx = featherPx;
        this.mapFeatherAlpha = alphaPct;
        this.bezelMaskMode = (maskModeNum === 1 || maskModeNum === 3)
            ? 'dials'
            : (maskModeNum === 2 ? 'center' : 'off');
        if (!this.cr) return;

        const key = effectiveMode + '|' + maskModeNum + '|' + featherPx + '|' + alphaPct + '|' + (this.crHostMask ? '1' : '0');
        let needReconcile = false;
        if (wantsHost && !sleeping) {
            if (this.ready && this.wazeShowing && !this.isMapHostedLive()) {
                if (!this._hostLostSince) this._hostLostSince = now;
                if (now - this._hostLostSince >= 2000 && now - this._lastHostRetryAt >= 3000) {
                    needReconcile = true;
                }
            } else {
                this._hostLostSince = 0;
            }
        } else {
            this._hostLostSince = 0;
        }
        if (key === this.hostConfigKey && !needReconcile) return;
        this.hostConfigKey = key;

        if (wantsHost) {
            if (typeof this.cr.host === 'function') {
                const hostOpts = maskModeNum > 0
                    ? Object.assign(this._fullviewHostRect(), { mask_mode: maskModeNum, mask_feather: featherPx, mask_alpha: alphaPct })
                    : this._fullviewHostRect();
                this.cr.host('panel', hostOpts);
                if (needReconcile) this._lastHostRetryAt = now;
            }
        } else if (typeof this.cr.unhost === 'function') {
            this.cr.unhost('map');
        }
    }

    canUsePanel() {
        return this.isBench || this.slotStatus.safe;
    }

    pixelBytesTotal() {
        let sum = 0;
        const keys = Object.keys(this.layers);
        for (let i = 0; i < keys.length; i++) {
            const r = this.layers[keys[i]].rect;
            sum += r.w * r.h * 8; // Compositor counts image layers 2x RGBA
        }
        return sum;
    }

    layerCount() {
        return Object.keys(this.layers).length;
    }

    // One user-initiated command on the upstream render socket. Only the
    // renderer status can confirm the change, never a successful socket write.
    requestMapCardOff(now) {
        if (this._cardPendingUntil > now || (this.wazeStatus && this.wazeStatus.turnCard === 'off')) return;
        this._cardPendingUntil = now + 3000;
        const failure = () => { this._cardPendingUntil = 0; this._cardFailedUntil = Date.now() + 5000; };
        try {
            const sock = require('net').createConnection('/dev/shm/waze-on-cluster/ctl.sock');
            sock.once('error', failure);
            sock.setTimeout(1500, () => sock.destroy());
            sock.once('connect', () => sock.end('{"cmd":"turn_card","mode":"off"}\n'));
        } catch (e) { failure(); }
    }

    cardRequestStatus(now) {
        if (this.wazeStatus && this.wazeStatus.turnCard === 'off') {
            this._cardPendingUntil = this._cardFailedUntil = 0;
            return '';
        }
        if (now < this._cardPendingUntil) return tr('Waiting for map confirmation');
        if (this._cardPendingUntil) {
            this._cardFailedUntil = now + 5000;
            this._cardPendingUntil = 0;
        }
        return now < this._cardFailedUntil ? tr('Change not confirmed') : '';
    }

    resetBcProfileAnchor() {
        this._bcInitPage = undefined;
        this._bcReanchorOnNextRender = true;
    }

    _syncWocControl(opts) {
        const { wantHud, preset, filterMode, sleeping, now } = opts;
        if (sleeping || !this.wazeStatus) return;
        const st = this.wazeStatus;
        if (wantHud && !this._wocHudOwned) {
            this._wocHudOwned = true;
            // Snapshot any pre-existing external WOC HUD configuration so teardown restores it cleanly.
            if (st.hud === 1) {
                this._wocPreTakeover = {
                    hud: 1,
                    pct: st.hudWidthPct !== null ? st.hudWidthPct : 36,
                    dx: st.hudX !== null ? st.hudX : 0,
                    dy: st.hudY !== null ? st.hudY : 0,
                    w: st.hudW !== null ? st.hudW : 0,
                    h: st.hudH !== null ? st.hudH : 0,
                    crop: st.hudCrop !== null ? st.hudCrop : 0,
                    zoom: st.hudZoom !== null ? st.hudZoom : 100,
                    keep: st.hudKeepShown !== null ? st.hudKeepShown : 0,
                    filter: st.hudFilter || 'off',
                };
            } else {
                this._wocPreTakeover = null;
            }
        }
        // Never touch an externally-enabled WOC HUD or filter unless Cockpit+ is actively requesting projection or tearing down its own session.
        if (!wantHud && !this._wocHudOwned) return;

        const cmds = [];
        let hudNextSig = null;
        let filterNextSig = null;
        const hudSupported = st.hud !== null && st.hud !== undefined;
        const filterSupported = st.hudFilter !== null && st.hudFilter !== undefined;
        let hudDone = !hudSupported;
        let filterDone = !filterSupported;
        const saved = (!wantHud && this._wocPreTakeover) ? this._wocPreTakeover : null;

        if (hudSupported) {
            if (wantHud) {
                const hasV2Geom = st.hudW !== null && st.hudW !== undefined;
                const hasZoomField = st.hudZoom !== null && st.hudZoom !== undefined;
                const wantZoom = normalizeHudMapZoom(preset.zoom);
                const geomMatched = !hasV2Geom || (
                    st.hudW === preset.w &&
                    st.hudH === preset.h &&
                    st.hudCrop === preset.crop &&
                    (!hasZoomField || st.hudZoom === wantZoom)
                );
                const matched = st.hud === 1 &&
                    st.hudWidthPct === preset.pct &&
                    st.hudX === preset.dx &&
                    st.hudY === preset.dy &&
                    st.hudKeepShown === 0 &&
                    geomMatched;
                if (matched) {
                    this._wocHudSig = '';
                    this._wocHudTries = 0;
                } else {
                    const sig = [1, preset.pct, preset.w, preset.h, preset.crop, wantZoom, preset.dx, preset.dy, 0].join('|');
                    if (sig !== this._wocHudSig || this._wocHudTries < 2) {
                        hudNextSig = sig;
                        cmds.push(JSON.stringify({
                            cmd: 'hud',
                            on: '1',
                            hud_width_pct: String(preset.pct),
                            hud_w: String(preset.w),
                            hud_h: String(preset.h),
                            hud_crop: String(preset.crop),
                            hud_zoom: String(wantZoom),
                            hud_x: String(preset.dx),
                            hud_y: String(preset.dy),
                            hud_keep_shown: '0',
                        }));
                    }
                }
            } else if (saved) {
                const hasV2Geom = st.hudW !== null && st.hudW !== undefined;
                const hasZoomField = st.hudZoom !== null && st.hudZoom !== undefined;
                const savedZoom = (typeof saved.zoom === 'number' && saved.zoom >= 100 && saved.zoom <= 150) ? saved.zoom : 100;
                const geomMatched = !hasV2Geom || (
                    st.hudW === saved.w &&
                    st.hudH === saved.h &&
                    st.hudCrop === saved.crop &&
                    (!hasZoomField || st.hudZoom === savedZoom)
                );
                const restored = st.hud === 1 &&
                    st.hudWidthPct === saved.pct &&
                    st.hudX === saved.dx &&
                    st.hudY === saved.dy &&
                    st.hudKeepShown === saved.keep &&
                    geomMatched;
                const sig = 'restore|' + [saved.pct, saved.w, saved.h, saved.crop, savedZoom, saved.dx, saved.dy, saved.keep].join('|');
                if (restored) {
                    this._wocHudSig = '';
                    this._wocHudTries = 0;
                    hudDone = true;
                } else if (this._wocHudSig === sig && this._wocHudTries >= 2) {
                    hudDone = true;
                } else {
                    hudNextSig = sig;
                    cmds.push(JSON.stringify({
                        cmd: 'hud',
                        on: '1',
                        hud_width_pct: String(saved.pct),
                        hud_w: String(saved.w),
                        hud_h: String(saved.h),
                        hud_crop: String(saved.crop),
                        hud_zoom: String(savedZoom),
                        hud_x: String(saved.dx),
                        hud_y: String(saved.dy),
                        hud_keep_shown: String(saved.keep),
                    }));
                }
            } else {
                if (st.hud === 0) {
                    this._wocHudSig = '';
                    this._wocHudTries = 0;
                    hudDone = true;
                } else if (this._wocHudSig === '0' && this._wocHudTries >= 2) {
                    hudDone = true;
                } else {
                    hudNextSig = '0';
                    cmds.push('{"cmd":"hud","on":"0","hud_w":"0","hud_h":"0","hud_crop":"0","hud_zoom":"100"}');
                }
            }
        }

        if (filterSupported) {
            const desiredFilter = wantHud ? normalizeHudFilterMode(filterMode) : (saved ? saved.filter : 'off');
            if (st.hudFilter === desiredFilter) {
                this._wocFilterSig = '';
                this._wocFilterTries = 0;
                filterDone = true;
            } else if (desiredFilter === this._wocFilterSig && this._wocFilterTries >= 2) {
                filterDone = true;
            } else {
                filterNextSig = desiredFilter;
                cmds.push('{"cmd":"hud_filter","mode":"' + desiredFilter + '"}');
            }
        }

        if (!wantHud && hudDone && filterDone) {
            this._wocHudOwned = false;
            this._wocPreTakeover = null;
        }

        if (!cmds.length) return;
        if (this._wocCtlSendAt > 0 && now >= this._wocCtlSendAt && now - this._wocCtlSendAt < 3000) return;
        this._wocCtlSendAt = now;
        if (hudNextSig !== null) {
            if (hudNextSig === this._wocHudSig) this._wocHudTries++;
            else { this._wocHudSig = hudNextSig; this._wocHudTries = 1; }
        }
        if (filterNextSig !== null) {
            if (filterNextSig === this._wocFilterSig) this._wocFilterTries++;
            else { this._wocFilterSig = filterNextSig; this._wocFilterTries = 1; }
        }
        const payload = cmds.join('\n') + '\n';
        try {
            const sock = require('net').createConnection(this._hudFilterCtlPath);
            sock.once('error', () => {});
            sock.setTimeout(1500, () => sock.destroy());
            sock.once('connect', () => sock.end(payload));
        } catch (e) { /* non-fatal */ }
    }

    _readWazeStatus(nowMs) {
        if (nowMs - this.lastWazeCheck < 500) return this.wazeShowing;
        this.lastWazeCheck = nowMs;
        try {
            const st = JSON.parse(fs.readFileSync(this.wazeStatusPath, 'utf8'));
            this.wazeStatus = st && typeof st === 'object' ? {
                turnCard: ['off', 'bottom', 'top'].indexOf(st.turn_card) >= 0 ? st.turn_card : null,
                hudFilter: ['off', 'auto', 'soft', 'pure'].indexOf(st.hud_filter) >= 0 ? st.hud_filter : null,
                hud: (st.hud === 0 || st.hud === 1 || typeof st.hud === 'boolean') ? (st.hud ? 1 : 0) : null,
                hudState: typeof st.hud_state === 'string' ? st.hud_state : '',
                hudWidthPct: (typeof st.hud_width_pct === 'number' && isFinite(st.hud_width_pct)) ? st.hud_width_pct : null,
                hudW: (typeof st.hud_w === 'number' && isFinite(st.hud_w)) ? st.hud_w : null,
                hudH: (typeof st.hud_h === 'number' && isFinite(st.hud_h)) ? st.hud_h : null,
                hudCrop: (st.hud_crop === 0 || st.hud_crop === 1 || typeof st.hud_crop === 'boolean') ? (st.hud_crop ? 1 : 0) : null,
                hudZoom: (typeof st.hud_zoom === 'number' && isFinite(st.hud_zoom)) ? st.hud_zoom : null,
                hudX: (typeof st.hud_x === 'number' && isFinite(st.hud_x)) ? st.hud_x : null,
                hudY: (typeof st.hud_y === 'number' && isFinite(st.hud_y)) ? st.hud_y : null,
                hudKeepShown: (st.hud_keep_shown === 0 || st.hud_keep_shown === 1 || typeof st.hud_keep_shown === 'boolean') ? (st.hud_keep_shown ? 1 : 0) : null,
                state: String(st.state || ''),
                target: String(st.target || ''),
                reason: st.reason ? String(st.reason) : '',
                error: st.error ? String(st.error) : '',
            } : null;
            if (this.wazeStatus) this._hadWazeStatus = true;
            this.wazeShowing = Boolean(st && st.state === 'showing' && (st.target === 'map' || st.target === 'panel'));
        } catch (e) {
            this.wazeStatus = null;
            this.wazeShowing = false;
        }
        return this.wazeShowing;
    }

    _readClusterRenderStatus(nowMs) {
        if (nowMs - this.lastCrStatusCheck < 1000) return this.mapSlotLocked;
        this.lastCrStatusCheck = nowMs;
        try {
            const txt = fs.readFileSync(this.crStatusPath, 'utf8');
            const lines = txt.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                if (/\bslot\s+0x220\b/i.test(line)) {
                    const sm = /\bstatus\s+(\d+)/i.exec(line);
                    if (sm) this.slot0x220Status = Number(sm[1]);
                }
                if (!/\btarget\s+map\b/i.test(line) && !/\bslot\s+0x100\b/i.test(line)) continue;
                if (/locked/i.test(line)) {
                    this.mapSlotLocked = true;
                } else if (/\bshown\b/i.test(line) || /\bstatus\s+2\b/i.test(line)) {
                    this.mapSlotLocked = false;
                }
            }
        } catch (e) { /* keep cr.on('target') state when status.txt is absent */ }
        return this.mapSlotLocked;
    }

    _getRwSharedCanvas() {
        if (!this._rwSharedCv) {
            this._rwSharedCv = new Canvas(RW_FG_W, RW_FG_H);
        }
        return this._rwSharedCv;
    }

    activeRightWidgetLayer() {
        for (let i = 0; i < RW_FG_LAYERS.length; i++) {
            const l = this.layers[RW_FG_LAYERS[i]];
            if (l && l.visible) return l;
        }
        return null;
    }

    _hideOtherRwFgLayers(keepName) {
        for (let i = 0; i < RW_FG_LAYERS.length; i++) {
            const n = RW_FG_LAYERS[i];
            if (n !== keepName && this.layers[n]) {
                this._setVisible(n, false);
            }
        }
    }

    _hideAllRwLayers() {
        for (let i = 0; i < RW_ALL_LAYERS.length; i++) {
            if (this.layers[RW_ALL_LAYERS[i]]) {
                this._setVisible(RW_ALL_LAYERS[i], false);
            }
        }
    }

    _ensureLayer(name, opts) {
        const iw = (opts.iw > 0) ? opts.iw : opts.w;
        const ih = (opts.ih > 0) ? opts.ih : opts.h;
        const useShared = Boolean(opts.sharedCanvas && iw === RW_FG_W && ih === RW_FG_H);
        const existing = this.layers[name];
        if (existing) {
            if (existing.rect.w !== opts.w || existing.rect.h !== opts.h ||
                (existing.texW || existing.rect.w) !== iw || (existing.texH || existing.rect.h) !== ih) {
                if (this.cr && typeof this.cr.drop === 'function') {
                    this.cr.drop(existing.ref);
                }
                delete this.layers[name];
            } else {
                if (existing.rect.x !== opts.x || existing.rect.y !== opts.y) {
                    existing.rect.x = opts.x;
                    existing.rect.y = opts.y;
                    if (this.cr) this.cr.set(existing.ref, { x: opts.x, y: opts.y });
                }
                if (useShared) {
                    existing.sharedCanvas = true;
                    existing.cv = this._getRwSharedCanvas();
                } else if (opts.visible !== false && !existing.cv) {
                    this._ensureLayerCanvas(existing);
                }
                return existing;
            }
        }
        if (!this.cr) return null;
        const ref = this.cr.image({
            showAfterPixels: Boolean(RW_LAYER_SET[name]),
            target: opts.target,
            klass: opts.klass || 'overlay',
            z: opts.z || 10,
            x: opts.x,
            y: opts.y,
            w: opts.w,
            h: opts.h,
            iw,
            ih,
            visible: opts.visible !== false,
            contend: opts.contend !== undefined ? opts.contend : false,
        });
        if (!ref) return null;
        const entry = {
            ref,
            target: opts.target,
            rect: { x: opts.x, y: opts.y, w: opts.w, h: opts.h },
            texW: iw,
            texH: ih,
            sharedCanvas: useShared,
            cv: useShared ? this._getRwSharedCanvas() : new Canvas(iw, ih),
            prevBuf: null,
            visible: opts.visible !== false,
            _hasPixels: false,
            _connEpoch: this._crConnEpoch,
            _layoutSig: '',
            _profileSig: '',
        };
        this.layers[name] = entry;
        return entry;
    }

    _dropLayer(name) {
        const l = this.layers[name];
        if (!l) return;
        if (this.cr && typeof this.cr.drop === 'function') {
            this.cr.drop(l.ref);
        }
        delete this.layers[name];
    }

    _clearMediaCaches(keepBackdrop) {
        this._mediaTitleBg = null;
        this._mediaFooterBg = null;
        this._lastMediaStaticKey = '';
        this._lastMediaFooterKey = '';
        this._lastMediaOffKey = '';
        if (!keepBackdrop) {
            this._backdropCache = null;
            this._rwBackdropKey = '';
            clearBackdropModuleCache();
        }
    }

    _ensureLayerCanvas(l) {
        if (!l) return null;
        if (l.sharedCanvas) {
            l.cv = this._getRwSharedCanvas();
            return l.cv;
        }
        const tw = l.texW || (l.rect && l.rect.w) || 0;
        const th = l.texH || (l.rect && l.rect.h) || 0;
        if (!l.cv && tw > 0 && th > 0) {
            l.cv = new Canvas(tw, th);
            l.prevBuf = null;
            l._renderedKey = '';
            l._lastContentRect = null;
        }
        return l.cv;
    }

    _isLayerQueued(l) {
        if (!l || !this.cr || !this.cr.layers || typeof this.cr.layers.get !== 'function') return false;
        const cl = this.cr.layers.get(l.ref);
        return Boolean(cl && (cl.whole || cl.pendingShow || (cl.dirty && cl.dirty.length > 0)));
    }

    shedInactiveCaches() {
        this._clearMediaCaches(false);
        this._mediaTitleBgBuf = null;
        this._mediaFooterBgBuf = null;
        this._marqueeDeferred = null;
        this._lastMediaCtx = null;
        this.lastRightWidgetKey = '';
        this._rwSawDrainSinceBlock = false;
        const keys = Object.keys(this.layers);
        let cleared = 0;
        for (let i = 0; i < keys.length; i++) {
            const name = keys[i];
            const l = this.layers[name];
            if (!l || l.visible || this._isLayerQueued(l)) continue;
            if (name === 'rw_aux') {
                this._dropLayer('rw_aux');
                delete this._rwPageKeys.rw_aux;
                cleared++;
                continue;
            }
            let did = false;
            if (l.prevBuf) {
                l.prevBuf = null;
                l._renderedKey = '';
                l._lastContentRect = null;
                did = true;
            }
            if (RECLAIMABLE_CANVAS_LAYERS[name] && l.cv && !l.sharedCanvas) {
                l.cv = null;
                l._renderedKey = '';
                l._lastContentRect = null;
                if (name === 'hud_nav') this.lastHudNavKey = '';
                else if (name === 'hud_road') this.lastHudRoadKey = '';
                else if (name === 'guidance_turn_card') this.lastTurnCardKey = '';
                else if (name === 'eta_pill') this.lastEtaPillKey = '';
                did = true;
            }
            if (did) cleared++;
        }
        return cleared;
    }

    _setVisible(name, vis) {
        const l = this.layers[name];
        if (!l) return;
        if (l.visible !== vis) {
            l.visible = vis;
            l._hiddenSinceMs = vis ? 0 : Date.now();
            if (this.cr) this.cr.set(l.ref, { visible: vis });
        }
    }

    _reclaimHiddenPrevBufs(now) {
        const t = typeof now === 'number' && isFinite(now) ? now : Date.now();
        if (this._lastPrevBufReclaimAt > 0 && t >= this._lastPrevBufReclaimAt && (t - this._lastPrevBufReclaimAt) < 10000) return 0;
        this._lastPrevBufReclaimAt = t;
        const keys = Object.keys(this.layers);
        let reclaimed = 0;
        for (let i = 0; i < keys.length; i++) {
            const name = keys[i];
            const l = this.layers[name];
            if (!l || l.visible) continue;
            const hiddenSince = l._hiddenSinceMs || 0;
            if (!(hiddenSince > 0 && t >= hiddenSince)) continue;
            const hiddenMs = t - hiddenSince;
            if (hiddenMs < 30000) continue;
            if (this._isLayerQueued(l)) continue;
            if (name === 'rw_aux' && hiddenMs >= 60000) {
                this._dropLayer('rw_aux');
                delete this._rwPageKeys.rw_aux;
                reclaimed++;
                continue;
            }
            // Keep prevBuf on hot rw_media/rw_trip/rw_tpms layers so instant return delta diff stays small;
            // memory pressure shedInactiveCaches() still reclaims them on demand.
            if (name === 'rw_media' || name === 'rw_trip' || name === 'rw_tpms' || name === 'rw_backdrop') {
                continue;
            }
            let did = false;
            if (l.prevBuf) {
                l.prevBuf = null;
                l._renderedKey = '';
                l._lastContentRect = null;
                did = true;
            }
            if (hiddenMs >= 60000 && RECLAIMABLE_CANVAS_LAYERS[name] && l.cv && !l.sharedCanvas) {
                l.cv = null;
                l._renderedKey = '';
                l._lastContentRect = null;
                if (name === 'hud_nav') {
                    this.lastHudNavKey = '';
                    this._lastHudNavCtx = null;
                } else if (name === 'hud_road') {
                    this.lastHudRoadKey = '';
                } else if (name === 'guidance_turn_card') {
                    this.lastTurnCardKey = '';
                } else if (name === 'eta_pill') {
                    this.lastEtaPillKey = '';
                }
                did = true;
            }
            if (did) reclaimed++;
        }
        return reclaimed;
    }

    // Cumulative pixel bytes submitted by the app per layer (excludes ClusterRender client _replay packets on reconnect).
    _recordLayerBytes(name, n) {
        if (!(n > 0)) return;
        this.bytesSent += n;
        const k = String(name || 'unknown');
        this.layerBytes[k] = (this.layerBytes[k] || 0) + n;
    }

    _layerKBSummary() {
        const out = Object.create(null);
        const keys = Object.keys(this.layerBytes);
        let rwAgg = 0;
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            const kb = Math.round(this.layerBytes[k] / 1024);
            if (RW_LAYER_SET[k]) rwAgg += this.layerBytes[k];
            if (kb > 0) out[k] = kb;
        }
        const rwAggKb = Math.round(rwAgg / 1024);
        if (rwAggKb > 0 && !out.right_widget) out.right_widget = rwAggKb;
        return out;
    }

    getIpcDiag() {
        const cr = this.cr;
        if (!cr) return { status: 'unavailable' };
        const sock = cr.sock;
        const curBufB = (sock && typeof sock.bufferSize === 'number' && isFinite(sock.bufferSize)) ? sock.bufferSize : null;
        let pendingImageCount = 0;
        let pendingImageBytes = 0;
        if (cr.layers && typeof cr.layers.forEach === 'function') {
            cr.layers.forEach((l) => {
                if (!l || (l.kind !== 'image' && l.kind !== 'asset')) return;
                if (l.whole) {
                    pendingImageCount++;
                    pendingImageBytes += (l.image && typeof l.image.length === 'number') ? l.image.length : 0;
                } else if (l.dirty && l.dirty.length > 0) {
                    pendingImageCount += l.dirty.length;
                    pendingImageBytes += (typeof l.dirtyBytes === 'number' && isFinite(l.dirtyBytes)) ? l.dirtyBytes : 0;
                }
            });
        }
        const pendingVideoFrames = (cr.pendingFrames && typeof cr.pendingFrames.size === 'number') ? cr.pendingFrames.size : 0;
        return {
            status: sock ? 'ok' : 'no_sock',
            connected: Boolean(cr.connected),
            ready: Boolean(cr.ready),
            blocked: Boolean(cr.blocked),
            curBufB,
            pendingImageCount,
            pendingImageBytes,
            pendingVideoFrames,
        };
    }

    _canUseMarqueeGpu() {
        return Boolean(
            this.cr && this.ready && !this._marqueeGpuFailed &&
            typeof this.cr.asset === 'function' &&
            typeof this.cr.effect === 'function' &&
            typeof this.cr.bind === 'function' &&
            typeof this.cr.uniform === 'function' &&
            typeof this.cr.pixels === 'function' &&
            typeof this.cr.set === 'function'
        );
    }

    _ensureMarqueeGpu(rect) {
        if (!this._canUseMarqueeGpu() || !rect) return null;
        if (this._marqueeGpu) return this._marqueeGpu;
        const assetRef = this.cr.asset({
            target: 'panel',
            format: 'rgba8',
            w: MARQUEE_ASSET_W,
            h: MARQUEE_ASSET_H,
            sampling: 'nearest',
            wrap: 'clamp',
        });
        if (!assetRef) {
            this._marqueeGpuFailed = true;
            this.marqueeStats.cpuFallbacks++;
            return null;
        }
        const effOpts = {
            target: 'panel',
            klass: 'overlay',
            z: 12,
            x: rect.x,
            y: rect.y,
            w: rect.w,
            h: rect.h,
            visible: false,
            contend: false,
            fs: MEDIA_MARQUEE_FS,
        };
        if (this.crRenderState) effOpts.blend = 'alpha';
        const effectRef = this.cr.effect(effOpts);
        if (!effectRef) {
            if (typeof this.cr.drop === 'function') this.cr.drop(assetRef);
            this._marqueeGpuFailed = true;
            this.marqueeStats.cpuFallbacks++;
            return null;
        }
        this.cr.bind(effectRef, 'u_tex', assetRef);
        this._marqueeGpu = {
            assetRef,
            effectRef,
            rect: { x: rect.x, y: rect.y, w: rect.w, h: rect.h },
            cv: new Canvas(MARQUEE_ASSET_W, MARQUEE_ASSET_H),
            titleTexKey: '',
            activeW: 0,
            visible: false,
            pendingReveal: false,
            lastScrollKey: '',
            lastFadeKey: '',
        };
        return this._marqueeGpu;
    }

    _hideMarqueeGpu() {
        this.mediaMarqueeGpuActive = false;
        const g = this._marqueeGpu;
        if (!g) return;
        g.pendingReveal = false;
        if (g.visible) {
            g.visible = false;
            if (this.cr) this.cr.set(g.effectRef, { visible: false });
        }
    }

    _dropMarqueeGpu() {
        this.mediaMarqueeGpuActive = false;
        const g = this._marqueeGpu;
        if (!g) return;
        this._marqueeGpu = null;
        if (this.cr) {
            if (g.visible && typeof this.cr.set === 'function') {
                this.cr.set(g.effectRef, { visible: false });
            }
            if (typeof this.cr.drop === 'function') {
                this.cr.drop(g.effectRef);
                this.cr.drop(g.assetRef);
            }
        }
    }

    _failoverMarqueeGpu(reason) {
        if (this._marqueeGpuFailed && !this._marqueeGpu) return;
        this._marqueeGpuFailed = true;
        this.marqueeStats.cpuFallbacks++;
        this._dropMarqueeGpu();
        this.lastRightWidgetKey = '';
        this._lastMediaStaticKey = '';
        this._mediaTitleBg = null;
        this.log.warn('media marquee GPU fallback to CPU (' + reason + ')');
    }

    _isMarqueeAssetQueued(g, lRw) {
        if (!this.cr || !this.cr.layers || typeof this.cr.layers.get !== 'function') return false;
        const al = this.cr.layers.get(g.assetRef);
        if (al && (al.whole || (al.dirty && al.dirty.length > 0))) return true;
        if (lRw && (!g.visible || g.pendingReveal)) {
            const rl = this.cr.layers.get(lRw.ref);
            if (rl && (rl.pendingShow || rl.whole || (rl.dirty && rl.dirty.length > 0))) return true;
        }
        return false;
    }

    _syncMarqueeGpu(rect, titleInfo, titleTexKey, lRw) {
        const effRect = (this._mClusterModeActive && rect && (rect.y + rect.h) > M_SAFE_BOTTOM)
            ? Object.assign({}, rect, { y: Math.max(0, M_SAFE_BOTTOM - rect.h) })
            : rect;
        const g = this._ensureMarqueeGpu(effRect);
        if (!g) return false;
        if (g.rect.x !== effRect.x || g.rect.y !== effRect.y || g.rect.w !== effRect.w || g.rect.h !== effRect.h) {
            g.rect = { x: effRect.x, y: effRect.y, w: effRect.w, h: effRect.h };
            this.cr.set(g.effectRef, { x: effRect.x, y: effRect.y, w: effRect.w, h: effRect.h });
            g.lastScrollKey = '';
        }
        const activeW = Math.min(MARQUEE_ASSET_W, Math.max(rect.w, Math.ceil(titleInfo.textW || rect.w) + 12));
        if (titleTexKey !== g.titleTexKey) {
            if (g.visible) {
                g.visible = false;
                this.cr.set(g.effectRef, { visible: false });
            }
            g.cv.clear(COL.clear);
            drawTextBoldShadow(g.cv, titleInfo.text, 4, 42, titleInfo.size, COL.white, { font: 'bold', align: 'left' });
            const nowBuf = Buffer.from(g.cv.d.buffer, g.cv.d.byteOffset, g.cv.d.length);
            const subRect = { x: 0, y: 0, w: activeW, h: MARQUEE_ASSET_H };
            const packed = packRect(nowBuf, MARQUEE_ASSET_W, subRect, this);
            const pxOk = this.cr.pixels(g.assetRef, [subRect], packed) !== false;
            if (!pxOk) {
                g.visible = false;
                g.pendingReveal = false;
                this.mediaMarqueeGpuActive = false;
                return false;
            }
            this._recordLayerBytes('media_marquee', packed.length);
            this.marqueeStats.texUploads++;
            g.titleTexKey = titleTexKey;
            g.activeW = activeW;
            g.lastScrollKey = '';
            g.lastFadeKey = '';
            g.pendingReveal = true;
        }
        if (this._isMarqueeAssetQueued(g, lRw)) {
            g.pendingReveal = true;
            this.mediaMarqueeGpuActive = true;
            return true;
        }
        const fadeLeft = titleInfo.offsetPx > 2 ? 1 : 0;
        const fadeRight = titleInfo.offsetPx < (titleInfo.overflow - 2) ? 1 : 0;
        const scrollKey = titleInfo.offsetPx + '|' + rect.w + '|' + g.activeW;
        const fadeKey = fadeLeft + '|' + fadeRight;
        if (scrollKey !== g.lastScrollKey) {
            this.cr.uniform(g.effectRef, 'u_scroll', [titleInfo.offsetPx, rect.w, MARQUEE_ASSET_W, g.activeW]);
            g.lastScrollKey = scrollKey;
            this.marqueeStats.uniformShifts++;
        }
        if (fadeKey !== g.lastFadeKey) {
            this.cr.uniform(g.effectRef, 'u_fade', [fadeLeft, fadeRight, 14, 1]);
            g.lastFadeKey = fadeKey;
        }
        if (!g.visible || g.pendingReveal) {
            g.visible = true;
            g.pendingReveal = false;
            this.cr.set(g.effectRef, { visible: true });
        }
        this.mediaMarqueeGpuActive = true;
        return true;
    }

    _canUseEffectGpu() {
        return Boolean(
            this.cr && this.ready && this.crRenderState &&
            typeof this.cr.effect === 'function' && typeof this.cr.uniform === 'function'
        );
    }

    _clampEffectRect(rect) {
        if (!this._mClusterModeActive || !rect || (rect.y + rect.h) <= M_SAFE_BOTTOM) return rect;
        return Object.assign({}, rect, { y: Math.max(0, M_SAFE_BOTTOM - rect.h) });
    }

    _syncMediaProgGpu(rect, frac, paused, isIce) {
        if (this._mediaProgGpuFailed || !this._canUseEffectGpu()) return false;
        const r = this._clampEffectRect(rect);
        if (!this._mediaProgGpu) {
            const ref = this.cr.effect({
                target: 'panel', klass: 'overlay', z: 12,
                x: r.x, y: r.y, w: r.w, h: r.h, visible: false, contend: false,
                blend: 'alpha', fs: MEDIA_PROG_FS,
            });
            if (!ref) {
                this._mediaProgGpuFailed = true;
                this.effectStats.progFallbacks++;
                return false;
            }
            this._mediaProgGpu = { ref, rect: { x: r.x, y: r.y, w: r.w, h: r.h }, visible: false, lastKey: '' };
        }
        const g = this._mediaProgGpu;
        if (g.rect.x !== r.x || g.rect.y !== r.y || g.rect.w !== r.w || g.rect.h !== r.h) {
            g.rect = { x: r.x, y: r.y, w: r.w, h: r.h };
            this.cr.set(g.ref, { x: r.x, y: r.y, w: r.w, h: r.h });
        }
        const qFrac = Math.round(clamp(frac || 0, 0, 1) * 500) / 500;
        const uKey = qFrac + '|' + (paused ? 1 : 0) + '|' + (isIce ? 1 : 0);
        if (uKey !== g.lastKey) {
            this.cr.uniform(g.ref, 'u_prog', [qFrac, paused ? 1 : 0, isIce ? 1 : 0, 1]);
            g.lastKey = uKey;
        }
        if (!g.visible) {
            g.visible = true;
            this.cr.set(g.ref, { visible: true });
        }
        return true;
    }

    _hideMediaProgGpu() {
        const g = this._mediaProgGpu;
        if (g && g.visible) {
            g.visible = false;
            if (this.cr) this.cr.set(g.ref, { visible: false });
        }
    }

    _dropMediaProgGpu() {
        const g = this._mediaProgGpu;
        this._mediaProgGpu = null;
        if (g && this.cr) {
            if (g.visible && typeof this.cr.set === 'function') this.cr.set(g.ref, { visible: false });
            if (typeof this.cr.drop === 'function') this.cr.drop(g.ref);
        }
    }

    _syncBrakeGpu(rect, litCount, chgLit) {
        if (this._brakeGpuFailed || !this._canUseEffectGpu()) return false;
        const r = this._clampEffectRect(rect);
        if (!this._brakeGpu) {
            const ref = this.cr.effect({
                target: 'panel', klass: 'overlay', z: 13,
                x: r.x, y: r.y, w: r.w, h: r.h, visible: false, contend: false,
                blend: 'alpha', fs: BRAKE_RAIL_FS,
            });
            if (!ref) {
                this._brakeGpuFailed = true;
                this.effectStats.brakeFallbacks++;
                return false;
            }
            this._brakeGpu = { ref, rect: { x: r.x, y: r.y, w: r.w, h: r.h }, visible: false, lastKey: '' };
        }
        const g = this._brakeGpu;
        if (g.rect.x !== r.x || g.rect.y !== r.y || g.rect.w !== r.w || g.rect.h !== r.h) {
            g.rect = { x: r.x, y: r.y, w: r.w, h: r.h };
            this.cr.set(g.ref, { x: r.x, y: r.y, w: r.w, h: r.h });
        }
        const uKey = litCount + '|' + chgLit;
        if (uKey !== g.lastKey) {
            this.cr.uniform(g.ref, 'u_brake', [litCount, chgLit, 20, 1]);
            g.lastKey = uKey;
        }
        if (!g.visible) {
            g.visible = true;
            this.cr.set(g.ref, { visible: true });
        }
        return true;
    }

    _hideBrakeGpu() {
        const g = this._brakeGpu;
        if (g && g.visible) {
            g.visible = false;
            if (this.cr) this.cr.set(g.ref, { visible: false });
        }
    }

    _dropBrakeGpu() {
        const g = this._brakeGpu;
        this._brakeGpu = null;
        if (g && this.cr) {
            if (g.visible && typeof this.cr.set === 'function') this.cr.set(g.ref, { visible: false });
            if (typeof this.cr.drop === 'function') this.cr.drop(g.ref);
        }
    }

    _syncTripBoomerangGpu(rwRect, fillFrac, regenFrac, themeName, hasInst) {
        if (this._tripBoomerangGpuFailed || !this._canUseEffectGpu()) return false;
        const boxLeft = 186;
        const boxTop = 98;
        const boxW = 160;
        const boxH = 266;
        const r = this._clampEffectRect({ x: rwRect.x + boxLeft, y: rwRect.y + boxTop, w: boxW, h: boxH });
        if (!this._tripBoomerangGpu) {
            const ref = this.cr.effect({
                target: 'panel', klass: 'overlay', z: 11,
                x: r.x, y: r.y, w: r.w, h: r.h, visible: false, contend: false,
                blend: 'alpha', fs: TRIP_BOOMERANG_FS,
            });
            if (!ref) {
                this._tripBoomerangGpuFailed = true;
                this.effectStats.tripFallbacks++;
                return false;
            }
            this._tripBoomerangGpu = { ref, rect: { x: r.x, y: r.y, w: r.w, h: r.h }, visible: false, lastKey: '', boxSent: false };
        }
        const g = this._tripBoomerangGpu;
        if (g.rect.x !== r.x || g.rect.y !== r.y || g.rect.w !== r.w || g.rect.h !== r.h) {
            g.rect = { x: r.x, y: r.y, w: r.w, h: r.h };
            this.cr.set(g.ref, { x: r.x, y: r.y, w: r.w, h: r.h });
            g.boxSent = false;
        }
        if (!g.boxSent) {
            this.cr.uniform(g.ref, 'u_box', [boxLeft, boxTop, boxW, boxH]);
            g.boxSent = true;
        }
        const tIdx = themeName === 'blue' ? 1 : (themeName === 'orange' ? 2 : (themeName === 'red' ? 3 : 0));
        const qFill = Math.round(clamp(fillFrac || 0, 0, 1) * 500) / 500;
        const qRegen = Math.round(clamp(regenFrac || 0, 0, 1) * 200) / 200;
        const hInst = hasInst ? 1 : 0;
        const uKey = qFill + '|' + qRegen + '|' + tIdx + '|' + hInst;
        if (uKey !== g.lastKey) {
            this.cr.uniform(g.ref, 'u_trip', [qFill, qRegen, tIdx, hInst]);
            g.lastKey = uKey;
        }
        if (!g.visible) {
            g.visible = true;
            this.cr.set(g.ref, { visible: true });
        }
        return true;
    }

    needsTripSmooth() {
        const ts = this._tripSmooth;
        if (!ts || !ts.active) return false;
        return Math.abs(ts.targetFill - ts.curFill) > 0.0015 || Math.abs(ts.targetRegen - ts.curRegen) > 0.0015;
    }

    tickTripBoomerangSmooth(nowMs) {
        const ts = this._tripSmooth;
        if (!ts || !ts.active) return false;
        if (this.cr && this.cr.blocked) return true;
        const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
        const dt = clamp(now - ts.lastMs, 8, 80);
        ts.lastMs = now;
        const k = 1 - Math.exp(-dt / 95);
        ts.curFill += (ts.targetFill - ts.curFill) * k;
        ts.curRegen += (ts.targetRegen - ts.curRegen) * k;
        const df = Math.abs(ts.targetFill - ts.curFill);
        const dr = Math.abs(ts.targetRegen - ts.curRegen);
        if (df <= 0.0015) ts.curFill = ts.targetFill;
        if (dr <= 0.0015) ts.curRegen = ts.targetRegen;
        this._syncTripBoomerangGpu(ts.rwRect, ts.curFill, ts.curRegen, ts.theme, ts.hasInst);
        return this.needsTripSmooth();
    }

    _hideTripBoomerangGpu() {
        if (this._tripSmooth) this._tripSmooth.active = false;
        const g = this._tripBoomerangGpu;
        if (g && g.visible) {
            g.visible = false;
            if (this.cr) this.cr.set(g.ref, { visible: false });
        }
    }

    _dropTripBoomerangGpu() {
        const g = this._tripBoomerangGpu;
        this._tripBoomerangGpu = null;
        if (g && this.cr) {
            if (g.visible && typeof this.cr.set === 'function') this.cr.set(g.ref, { visible: false });
            if (typeof this.cr.drop === 'function') this.cr.drop(g.ref);
        }
    }

    _canUseGpuText() {
        return Boolean(
            this.cr && this.ready && this.crTexts &&
            typeof this.cr.font === 'function' &&
            typeof this.cr.text === 'function' &&
            typeof this.cr.setText === 'function'
        );
    }

    _getFontAtlasRef(fontRef) {
        if (!fontRef || !this.cr || !this.cr.layers || typeof this.cr.layers.get !== 'function') return 0;
        const l = this.cr.layers.get(fontRef);
        return (l && l.opts && l.opts.font) ? l.opts.font : 0;
    }

    _activeGpuFontCount() {
        let n = this._speedGpu ? 2 : 0;
        const fKeys = Object.keys(this._gpuFonts);
        for (let i = 0; i < fKeys.length; i++) {
            const f = this._gpuFonts[fKeys[i]];
            if (f) n += (f.slotCount === 1 ? 1 : 2);
        }
        return n;
    }

    _invalidateCpuLayerForSlot(slotKey) {
        if (slotKey === 'media_remain') {
            this.lastRightWidgetKey = '';
            delete this._rwPageKeys.rw_media;
            this._lastMediaFooterKey = '';
            this._lastMediaStaticKey = '';
            if (this.layers.rw_media) this.layers.rw_media._renderedKey = '';
            return;
        }
        if (slotKey === 'corner_right_tag' || slotKey === 'corner_right_val') {
            if (this.layers.corner_right) this.layers.corner_right._renderedKey = '';
            return;
        }
        const cpuName = (slotKey === 'below_speed_hero' || slotKey === 'below_speed_unit' || slotKey === 'below_speed_sub')
            ? 'below_speed'
            : (slotKey === 'brake_rail_num' ? 'brake_rail' : slotKey);
        if (this.layers[cpuName]) this.layers[cpuName]._renderedKey = '';
    }

    _reclaimUnusedGpuFonts(forceEvictNonSpeed, needSlots) {
        const MAX_CLIENT_FONTS = 8;
        const need = typeof needSlots === 'number' && needSlots > 0 ? needSlots : 2;
        const tKeys = Object.keys(this._gpuTexts);
        for (let i = 0; i < tKeys.length; i++) {
            const sk = tKeys[i];
            const t = this._gpuTexts[sk];
            if (t && !t.visible) this._dropGpuText(sk);
        }
        const fKeys = Object.keys(this._gpuFonts);
        for (let i = 0; i < fKeys.length; i++) {
            const fk = fKeys[i];
            const f = this._gpuFonts[fk];
            if (f && Object.keys(f.deps || {}).length === 0) {
                this._dropGpuFont(fk);
            }
        }
        if (forceEvictNonSpeed && this._activeGpuFontCount() + need > MAX_CLIENT_FONTS) {
            const remKeys = Object.keys(this._gpuFonts);
            for (let i = 0; i < remKeys.length && this._activeGpuFontCount() + need > MAX_CLIENT_FONTS; i++) {
                const fk = remKeys[i];
                const f = this._gpuFonts[fk];
                const depKeys = f ? Object.keys(f.deps || {}) : [];
                this._dropGpuFont(fk);
                for (let j = 0; j < depKeys.length; j++) this._invalidateCpuLayerForSlot(depKeys[j]);
            }
        }
    }

    _ensureGpuFont(target, family, size, singleFont) {
        if (!this._canUseGpuText()) return null;
        const isSingle = Boolean(singleFont);
        const needSlots = isSingle ? 1 : 2;
        const fk = target + '|' + family + '|' + size + '|' + (isSingle ? '1' : '2');
        if (this._gpuFontFailedKeys[fk]) return null;
        if (this._gpuFonts[fk]) return this._gpuFonts[fk];
        // Enforce cluster-render hard per-client 8-font limit (compositor.h:322)
        this._reclaimUnusedGpuFonts(false, needSlots);
        if (this._activeGpuFontCount() + needSlots > 8) return null;
        const atlas = buildAsciiGlyphAtlas(family, size, isSingle);
        if (!atlas) {
            this._gpuFontFailedKeys[fk] = true;
            return null;
        }
        const fontRef = this.cr.font({
            target,
            w: atlas.w,
            h: atlas.h,
            pixels: atlas.pixels,
            line: atlas.line,
            glyphs: atlas.glyphs,
        });
        if (!fontRef) {
            this._gpuFontFailedKeys[fk] = true;
            return null;
        }
        let shadowFontRef = fontRef;
        if (!isSingle) {
            shadowFontRef = this.cr.font({
                target,
                w: atlas.w,
                h: atlas.h,
                pixels: atlas.shadowPixels || atlas.pixels,
                line: atlas.line,
                glyphs: atlas.shadowGlyphs || atlas.glyphs,
            });
            if (!shadowFontRef) {
                if (typeof this.cr.drop === 'function') this.cr.drop(fontRef);
                this._gpuFontFailedKeys[fk] = true;
                return null;
            }
        }
        const entry = {
            key: fk, target, family, size,
            singleFont: isSingle,
            slotCount: needSlots,
            fontRef, shadowFontRef,
            fontAtlasRef: this._getFontAtlasRef(fontRef),
            shadowFontAtlasRef: isSingle ? 0 : this._getFontAtlasRef(shadowFontRef),
            atlas, deps: Object.create(null),
        };
        this._gpuFonts[fk] = entry;
        return entry;
    }

    _dropGpuText(slotKey) {
        const t = this._gpuTexts[slotKey];
        if (!t) return;
        delete this._gpuTexts[slotKey];
        if (this.cr && typeof this.cr.drop === 'function') {
            if (t.textRef) this.cr.drop(t.textRef);
            if (t.shadowRef) this.cr.drop(t.shadowRef);
        }
        const f = this._gpuFonts[t.fontKey];
        if (f && f.deps) delete f.deps[slotKey];
    }

    _dropGpuFont(fontKey) {
        const f = this._gpuFonts[fontKey];
        if (!f) return;
        // Strict drop ordering: ALWAYS drop dependent text layers BEFORE dropping their font.
        const depKeys = Object.keys(f.deps || {});
        for (let i = 0; i < depKeys.length; i++) {
            this._dropGpuText(depKeys[i]);
        }
        delete this._gpuFonts[fontKey];
        if (this.cr && typeof this.cr.drop === 'function') {
            if (f.fontRef) this.cr.drop(f.fontRef);
            if (f.shadowFontRef && f.shadowFontRef !== f.fontRef) this.cr.drop(f.shadowFontRef);
        }
    }

    _dropAllGpuTextResources() {
        const tKeys = Object.keys(this._gpuTexts);
        for (let i = 0; i < tKeys.length; i++) this._dropGpuText(tKeys[i]);
        const fKeys = Object.keys(this._gpuFonts);
        for (let i = 0; i < fKeys.length; i++) this._dropGpuFont(fKeys[i]);
    }

    _hideGpuText(slotKey) {
        const t = this._gpuTexts[slotKey];
        if (!t || !t.visible) return;
        t.visible = false;
        if (this.cr && typeof this.cr.set === 'function') {
            if (t.shadowRef) this.cr.set(t.shadowRef, { visible: false });
            if (t.textRef) this.cr.set(t.textRef, { visible: false });
        }
    }

    _hideAllPanelGpuTexts() {
        const keys = Object.keys(this._gpuTexts);
        for (let i = 0; i < keys.length; i++) {
            const t = this._gpuTexts[keys[i]];
            if (t && t.target === 'panel') this._hideGpuText(keys[i]);
        }
    }

    _syncGpuText(slotKey, opts) {
        if (this._gpuTextFailedSlots[slotKey] || !this._canUseGpuText()) {
            this._hideGpuText(slotKey);
            return false;
        }
        const txt = String(opts.text !== undefined ? opts.text : '');
        if (!isGpuAsciiText(txt)) {
            this._hideGpuText(slotKey);
            return false;
        }
        const f = this._ensureGpuFont(opts.target, opts.family, opts.size, Boolean(opts.singleFont));
        if (!f) {
            this._hideGpuText(slotKey);
            return false;
        }
        for (let i = 0; i < txt.length; i++) {
            if (!f.atlas.supported[txt.charCodeAt(i)]) {
                this._hideGpuText(slotKey);
                return false;
            }
        }
        let rawRect = opts.rect;
        if (typeof opts.baselineY === 'number' && isFinite(opts.baselineY)) {
            const fullH = Math.max(opts.rect.h || 0, f.atlas.line + 4);
            const minVisH = opts.noDescenders ? (f.atlas.baselineY + 4) : fullH;
            const maxH = opts.target === 'hud' ? 480 : 720;
            const alignedY = clamp(Math.round(opts.baselineY - f.atlas.baselineY), 0, Math.max(0, maxH - minVisH));
            const alignedH = Math.min(fullH, Math.max(minVisH, maxH - alignedY));
            rawRect = { x: opts.rect.x, y: alignedY, w: opts.rect.w, h: alignedH };
        }
        const r = opts.target === 'panel' ? this._clampEffectRect(rawRect) : rawRect;
        const align = opts.align || 'left';
        const col = Array.isArray(opts.color) ? opts.color : [1, 1, 1, 1];
        const colKey = col.join(',');
        const cur = this._gpuTexts[slotKey];
        if (!cur || cur.fontKey !== f.key || cur.align !== align) {
            if (cur) this._dropGpuText(slotKey);
            const zBase = typeof opts.z === 'number' ? opts.z : 13;
            const maxChars = typeof opts.max === 'number' ? opts.max : Math.max(8, txt.length + 4);
            const shadowRef = this.cr.text({
                target: opts.target, klass: 'overlay', z: zBase,
                x: r.x + 1, y: r.y + 2, w: r.w, h: r.h,
                font: f.shadowFontRef, max: maxChars, align,
                size: f.atlas.line, color: [0, 0, 0, 0.94],
                visible: true, contend: false, text: txt,
            });
            const textRef = this.cr.text({
                target: opts.target, klass: 'overlay', z: zBase + 1,
                x: r.x, y: r.y, w: r.w, h: r.h,
                font: f.fontRef, max: maxChars, align,
                size: f.atlas.line, color: col,
                visible: true, contend: false, text: txt,
            });
            if (!shadowRef || !textRef) {
                if (textRef && typeof this.cr.drop === 'function') this.cr.drop(textRef);
                if (shadowRef && typeof this.cr.drop === 'function') this.cr.drop(shadowRef);
                this._gpuTextFailedSlots[slotKey] = true;
                return false;
            }
            f.deps[slotKey] = true;
            this._gpuTexts[slotKey] = {
                target: opts.target, fontKey: f.key, align,
                shadowRef, textRef,
                rect: { x: r.x, y: r.y, w: r.w, h: r.h },
                colorKey: colKey, text: txt, visible: true,
            };
            return true;
        }
        if (cur.rect.x !== r.x || cur.rect.y !== r.y || cur.rect.w !== r.w || cur.rect.h !== r.h) {
            cur.rect = { x: r.x, y: r.y, w: r.w, h: r.h };
            this.cr.set(cur.shadowRef, { x: r.x + 1, y: r.y + 2, w: r.w, h: r.h });
            this.cr.set(cur.textRef, { x: r.x, y: r.y, w: r.w, h: r.h });
        }
        if (cur.colorKey !== colKey) {
            cur.colorKey = colKey;
            this.cr.set(cur.textRef, { color: col });
        }
        if (!cur.visible) {
            cur.visible = true;
            this.cr.set(cur.shadowRef, { visible: true });
            this.cr.set(cur.textRef, { visible: true });
        }
        if (cur.text !== txt) {
            cur.text = txt;
            this.cr.setText(cur.shadowRef, txt);
            this.cr.setText(cur.textRef, txt);
        }
        return true;
    }

    _rgbaNormOf(c) {
        if (Array.isArray(c) && c.length >= 3) {
            const scale = (c[0] > 1 || c[1] > 1 || c[2] > 1) ? 255 : 1;
            const a = c.length >= 4 ? (c[3] > 1 ? c[3] / 255 : c[3]) : 1;
            return [c[0] / scale, c[1] / scale, c[2] / scale, a];
        }
        if (typeof c === 'string' && c.charAt(0) === '#' && (c.length === 7 || c.length === 9)) {
            const r = parseInt(c.slice(1, 3), 16) / 255;
            const g = parseInt(c.slice(3, 5), 16) / 255;
            const b = parseInt(c.slice(5, 7), 16) / 255;
            const a = c.length === 9 ? parseInt(c.slice(7, 9), 16) / 255 : 1;
            return [r, g, b, a];
        }
        return [1, 1, 1, 1];
    }

    _smoothBelowSpeed(hero, subText, line1Mode, line2Mode, now) {
        const isCont = (m) => m === 'efficiency' || m === 'hv_power' || m === 'fuel_eff' || m === 'ev_eff' || m === 'power';
        const st = this._bsSmooth || (this._bsSmooth = { l1At: 0, l2At: 0, l1Mode: '', l2Mode: '', hero: null, subText: '' });
        const t = typeof now === 'number' && isFinite(now) ? now : Date.now();
        let outHero = hero;
        if (isCont(line1Mode)) {
            const refresh = !st.hero || st.l1Mode !== line1Mode || t < st.l1At || (t - st.l1At) >= 500 ||
                Boolean(hero && hero.bolt) !== Boolean(st.hero && st.hero.bolt);
            if (refresh) {
                st.hero = hero ? Object.assign({}, hero) : hero;
                st.l1Mode = line1Mode;
                st.l1At = t;
            }
            outHero = st.hero;
        } else {
            st.hero = hero;
            st.l1Mode = line1Mode;
            st.l1At = t;
        }
        let outSub = subText;
        if (isCont(line2Mode)) {
            const refresh = !st.subText || st.l2Mode !== line2Mode || t < st.l2At || (t - st.l2At) >= 500;
            if (refresh) {
                st.subText = subText;
                st.l2Mode = line2Mode;
                st.l2At = t;
            }
            outSub = st.subText;
        } else {
            st.subText = subText;
            st.l2Mode = line2Mode;
            st.l2At = t;
        }
        return { hero: outHero, subText: outSub };
    }

    _handleGpuFailure(ref, why) {
        if (this._marqueeGpu && (ref === this._marqueeGpu.assetRef || ref === this._marqueeGpu.effectRef)) {
            this._failoverMarqueeGpu(why);
            return true;
        }
        if (this._mediaProgGpu && ref === this._mediaProgGpu.ref) {
            this._mediaProgGpuFailed = true;
            this.effectStats.progFallbacks++;
            this._dropMediaProgGpu();
            this.lastRightWidgetKey = '';
            this._lastMediaStaticKey = '';
            return true;
        }
        if (this._brakeGpu && ref === this._brakeGpu.ref) {
            this._brakeGpuFailed = true;
            this.effectStats.brakeFallbacks++;
            this._dropBrakeGpu();
            return true;
        }
        if (this._tripBoomerangGpu && ref === this._tripBoomerangGpu.ref) {
            this._tripBoomerangGpuFailed = true;
            this.effectStats.tripFallbacks++;
            this._dropTripBoomerangGpu();
            this.lastRightWidgetKey = '';
            return true;
        }
        // Check _speedGpu (text, shadow, font, shadowFont, and owned r8 atlas assets)
        if (this._speedGpu) {
            const sg = this._speedGpu;
            if (ref === sg.textRef || ref === sg.shadowRef || ref === sg.fontRef || ref === sg.shadowFontRef ||
                (sg.fontAtlasRef && ref === sg.fontAtlasRef) || (sg.shadowFontAtlasRef && ref === sg.shadowFontAtlasRef)) {
                this._speedGpuFailed = true;
                this._dropSpeedGpu();
                this.lastSpeedKey = '';
                if (this.layers.speed) this.layers.speed._renderedKey = '';
                if (this._lastSpeedCtx) this._lastSpeedCtx.gpuTextOn = false;
                return true;
            }
        }
        // Check shared GPU text slots (single-slot isolation)
        const tKeys = Object.keys(this._gpuTexts);
        for (let i = 0; i < tKeys.length; i++) {
            const sk = tKeys[i];
            const t = this._gpuTexts[sk];
            if (t && (ref === t.textRef || ref === t.shadowRef)) {
                this._gpuTextFailedSlots[sk] = true;
                this._dropGpuText(sk);
                this._invalidateCpuLayerForSlot(sk);
                return true;
            }
        }
        // Check shared GPU fonts & owned r8 atlas assets (drop all dependent texts BEFORE dropping font)
        const fKeys = Object.keys(this._gpuFonts);
        for (let i = 0; i < fKeys.length; i++) {
            const fk = fKeys[i];
            const f = this._gpuFonts[fk];
            if (f && (ref === f.fontRef || ref === f.shadowFontRef ||
                (f.fontAtlasRef && ref === f.fontAtlasRef) || (f.shadowFontAtlasRef && ref === f.shadowFontAtlasRef))) {
                this._gpuFontFailedKeys[fk] = true;
                const depKeys = Object.keys(f.deps || {});
                this._dropGpuFont(fk);
                for (let j = 0; j < depKeys.length; j++) {
                    this._invalidateCpuLayerForSlot(depKeys[j]);
                }
                if (depKeys.length === 0 && fk.indexOf('panel|label|') === 0) {
                    this._invalidateCpuLayerForSlot('media_remain');
                }
                return true;
            }
        }
        return false;
    }

    _recordRwHistory(now, action, info) {
        const ipc = this.getIpcDiag();
        const extra = info || {};
        // Note: uploadB/curBufB reflect cluster-render client writes, not KOMBI presentation confirmation.
        this._rwHistory.push({
            ts: now,
            seq: this._rwSeq,
            target: this._rwTargetPage || 'off',
            delivered: this._rwDeliveredPage || 'off',
            blocked: Boolean(ipc && ipc.blocked),
            action: String(action || ''),
            switchMode: String(extra.switchMode || ''),
            drawMs: typeof extra.drawMs === 'number' ? extra.drawMs : 0,
            diffMs: typeof extra.diffMs === 'number' ? extra.diffMs : 0,
            uploadB: typeof extra.uploadB === 'number' ? extra.uploadB : 0,
            fgB: typeof extra.fgB === 'number' ? extra.fgB : 0,
            backdropB: typeof extra.backdropB === 'number' ? extra.backdropB : 0,
            reentrant: Boolean(this._renderDepth > 1),
            backdrop: Boolean(extra.backdrop),
            viaDrain: Boolean(extra.viaDrain),
            unblockObs: String(extra.unblockObs || ''),
            curBufB: (ipc && typeof ipc.curBufB === 'number') ? ipc.curBufB : null,
            pendingImgB: (ipc && typeof ipc.pendingImageBytes === 'number') ? ipc.pendingImageBytes : 0,
        });
        while (this._rwHistory.length > 24) this._rwHistory.shift();
    }

    _syncPanelPreload(wantPreload, now) {
        const canPreload = Boolean(this.cr && this.ready && this.cr.preload && typeof this.cr.set === 'function');
        if (!wantPreload) {
            this._panelPreloadExpired = false;
            if (this._panelPreloadActive) this._revokePanelPreload();
            return;
        }
        if (canPreload) {
            if (this._panelPreloadExpired) return;
            if (!this._panelPreloadActive) {
                this._panelPreloadActive = true;
                this._panelPreloadUntilMs = now + 15000;
                this._panelPreloadRefs = [];
                const targets = ['rw_backdrop', 'rw_media', 'rw_trip', 'rw_tpms', 'guidance_turn_card', 'eta_pill'];
                for (let i = 0; i < targets.length; i++) {
                    const l = this.layers[targets[i]];
                    if (l && l.ref) {
                        this.cr.set(l.ref, { visible: false, preload: true });
                        l.visible = false;
                        this._panelPreloadRefs.push(l.ref);
                    }
                }
                if (this._panelPreloadRefs.length) this.effectStats.preloadActivations++;
            } else if (now >= this._panelPreloadUntilMs) {
                this._revokePanelPreload();
                this._panelPreloadExpired = true;
            }
            return;
        }
        if (this._panelPreloadActive) {
            this._revokePanelPreload();
        }
    }

    _revokePanelPreload() {
        if (!this._panelPreloadActive && !this._panelPreloadRefs.length) return;
        this._panelPreloadActive = false;
        this._panelPreloadUntilMs = 0;
        const refs = this._panelPreloadRefs;
        this._panelPreloadRefs = [];
        if (this.cr && typeof this.cr.set === 'function') {
            for (let i = 0; i < refs.length; i++) {
                this.cr.set(refs[i], { preload: false });
            }
        }
        if (refs.length) this.effectStats.preloadRevocations++;
    }

    _upload(name, forceWhole) {
        const l = this.layers[name];
        if (!l) return { ok: true, bytes: 0, whole: false, diffMs: 0 };
        if (!this.cr) {
            l._hasPixels = true;
            l._connEpoch = this._crConnEpoch;
            return { ok: true, bytes: 0, whole: false, diffMs: 0 };
        }
        if (!l.cv) this._ensureLayerCanvas(l);
        const tw = l.texW || l.rect.w;
        const th = l.texH || l.rect.h;
        const nowBuf = Buffer.from(l.cv.d.buffer, l.cv.d.byteOffset, l.cv.d.length);
        if (forceWhole || !l.prevBuf) {
            const ok = this.cr.pixels(l.ref, null, nowBuf) !== false;
            if (ok) {
                if (l.prevBuf && l.prevBuf.length === nowBuf.length) nowBuf.copy(l.prevBuf);
                else l.prevBuf = Buffer.from(nowBuf);
                l._hasPixels = true;
                l._connEpoch = this._crConnEpoch;
                this._recordLayerBytes(name, nowBuf.length);
            }
            return { ok, bytes: ok ? nowBuf.length : 0, whole: true, diffMs: 0 };
        }
        if (l.prevBuf.equals(nowBuf)) return { ok: true, bytes: 0, whole: false, diffMs: 0 };
        const tDiff0 = Date.now();
        const rects = diffDirtyRects(l.prevBuf, nowBuf, tw, th, 16);
        const diffMs = Math.max(0, Date.now() - tDiff0);
        if (rects && !rects.length) return { ok: true, bytes: 0, whole: false, diffMs };
        if (!rects) {
            const ok = this.cr.pixels(l.ref, null, nowBuf) !== false;
            if (ok) {
                nowBuf.copy(l.prevBuf);
                l._hasPixels = true;
                l._connEpoch = this._crConnEpoch;
                this._recordLayerBytes(name, nowBuf.length);
            }
            return { ok, bytes: ok ? nowBuf.length : 0, whole: true, diffMs };
        }
        const packed = packRects(nowBuf, tw, rects, this);
        const ok = this.cr.pixels(l.ref, rects, packed) !== false;
        if (ok) {
            copyDirtyRects(nowBuf, l.prevBuf, tw, rects);
            l._hasPixels = true;
            l._connEpoch = this._crConnEpoch;
            this._recordLayerBytes(name, packed.length);
        }
        return { ok, bytes: ok ? packed.length : 0, whole: false, diffMs };
    }

    _uploadRectDirect(name, rect) {
        const l = this.layers[name];
        if (!l || !this.cr) return { ok: true, bytes: 0, whole: false, diffMs: 0 };
        if (!l.cv) this._ensureLayerCanvas(l);
        const tw = l.texW || l.rect.w;
        const th = l.texH || l.rect.h;
        const nowBuf = Buffer.from(l.cv.d.buffer, l.cv.d.byteOffset, l.cv.d.length);
        if (!l.prevBuf || !rect || rect.w <= 0 || rect.h <= 0) {
            const ok = this.cr.pixels(l.ref, null, nowBuf) !== false;
            if (ok) {
                if (l.prevBuf && l.prevBuf.length === nowBuf.length) nowBuf.copy(l.prevBuf);
                else l.prevBuf = Buffer.from(nowBuf);
                l._hasPixels = true;
                l._connEpoch = this._crConnEpoch;
                this._recordLayerBytes(name, nowBuf.length);
            }
            return { ok, bytes: ok ? nowBuf.length : 0, whole: true, diffMs: 0 };
        }
        const x0 = Math.max(0, Math.floor(rect.x));
        const y0 = Math.max(0, Math.floor(rect.y));
        const x1 = Math.min(tw, Math.ceil(rect.x + rect.w));
        const y1 = Math.min(th, Math.ceil(rect.y + rect.h));
        if (x1 <= x0 || y1 <= y0) return { ok: true, bytes: 0, whole: false, diffMs: 0 };
        const clamped = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
        const packed = packRect(nowBuf, tw, clamped, this);
        const ok = this.cr.pixels(l.ref, [clamped], packed) !== false;
        if (!ok) return { ok: false, bytes: 0, whole: false, diffMs: 0 };
        l._hasPixels = true;
        l._connEpoch = this._crConnEpoch;
        this._recordLayerBytes(name, packed.length);
        const stride = tw * 4;
        const rowBytes = clamped.w * 4;
        for (let y = clamped.y; y < clamped.y + clamped.h; y++) {
            const off = y * stride + clamped.x * 4;
            nowBuf.copy(l.prevBuf, off, off, off + rowBytes);
        }
        return { ok: true, bytes: packed.length, whole: false, diffMs: 0 };
    }

    _uploadRect(name, rect) {
        const l = this.layers[name];
        if (!l || !this.cr || !rect || rect.w <= 0 || rect.h <= 0) return;
        if (!l.cv) this._ensureLayerCanvas(l);
        const tw = l.texW || l.rect.w;
        const th = l.texH || l.rect.h;
        const nowBuf = Buffer.from(l.cv.d.buffer, l.cv.d.byteOffset, l.cv.d.length);
        if (!l.prevBuf) {
            if (this.cr.pixels(l.ref, null, nowBuf) !== false) {
                l.prevBuf = Buffer.from(nowBuf);
                l._hasPixels = true;
                l._connEpoch = this._crConnEpoch;
                this._recordLayerBytes(name, nowBuf.length);
            }
            return;
        }
        // Tight-crop to the exact changed pixel bounding box inside rect (avoids sending unchanged margins).
        const stride = tw * 4;
        const x0 = Math.max(0, rect.x);
        const y0 = Math.max(0, rect.y);
        const xEnd = Math.min(tw, rect.x + rect.w);
        const yEnd = Math.min(th, rect.y + rect.h);
        if (xEnd <= x0 || yEnd <= y0) return;
        let top = y0;
        while (top < yEnd && nowBuf.compare(l.prevBuf, top * stride + x0 * 4, top * stride + xEnd * 4, top * stride + x0 * 4, top * stride + xEnd * 4) === 0) top++;
        if (top === yEnd) return;
        let bot = yEnd - 1;
        while (bot > top && nowBuf.compare(l.prevBuf, bot * stride + x0 * 4, bot * stride + xEnd * 4, bot * stride + x0 * 4, bot * stride + xEnd * 4) === 0) bot--;
        let left = xEnd;
        let right = x0 - 1;
        for (let y = top; y <= bot; y++) {
            const rStart = y * stride;
            for (let x = x0; x < left; x++) {
                const o = rStart + x * 4;
                if (nowBuf[o] !== l.prevBuf[o] || nowBuf[o + 1] !== l.prevBuf[o + 1] || nowBuf[o + 2] !== l.prevBuf[o + 2] || nowBuf[o + 3] !== l.prevBuf[o + 3]) {
                    left = x;
                    break;
                }
            }
            for (let x = xEnd - 1; x > right && x >= left; x--) {
                const o = rStart + x * 4;
                if (nowBuf[o] !== l.prevBuf[o] || nowBuf[o + 1] !== l.prevBuf[o + 1] || nowBuf[o + 2] !== l.prevBuf[o + 2] || nowBuf[o + 3] !== l.prevBuf[o + 3]) {
                    right = x;
                    break;
                }
            }
        }
        if (right < left) return;
        const tight = { x: left, y: top, w: right - left + 1, h: bot - top + 1 };
        const packed = packRect(nowBuf, tw, tight, this);
        const ok = this.cr.pixels(l.ref, [tight], packed) !== false;
        if (!ok) return;
        l._hasPixels = true;
        l._connEpoch = this._crConnEpoch;
        this._recordLayerBytes(name, packed.length);
        const tightRowBytes = tight.w * 4;
        for (let y = tight.y; y < tight.y + tight.h; y++) {
            const off = y * stride + tight.x * 4;
            nowBuf.copy(l.prevBuf, off, off, off + tightRowBytes);
        }
    }

    _detachCrSockDrain() {
        const sock = this._crDrainSock;
        const fn = this._crDrainHandler;
        this._crDrainSock = null;
        this._crDrainHandler = null;
        if (sock && fn) {
            if (typeof sock.removeListener === 'function') sock.removeListener('drain', fn);
            else if (typeof sock.off === 'function') sock.off('drain', fn);
        }
    }

    _attachCrSockDrain() {
        const sock = this.cr && this.cr.sock;
        if (sock === this._crDrainSock) return;
        this._detachCrSockDrain();
        if (sock && typeof sock.on === 'function') {
            const fn = () => {
                if (!this.cr || this.cr.sock !== sock) return;
                this._crDrainCount++;
                this._rwSawDrainSinceBlock = true;
            };
            this._crDrainSock = sock;
            this._crDrainHandler = fn;
            sock.on('drain', fn);
        }
    }

    connect() {
        if (this.cr) return;
        const cr = new this.ClusterRenderCtor('id7_cockpit_plus', this.socketPath);
        this.cr = cr;
        cr.on('ready', () => {
            this._attachCrSockDrain();
            this.ready = true;
            this.connected = true;
            this.targets = cr.targets || '';
            this.crHostLayers = Boolean(cr.hostLayers);
            this.crHostMask = Boolean(cr.hostMask);
            this.crRenderState = Boolean(cr.renderState);
            this.crTexts = Boolean(cr.texts);
            if (!this.crTexts && this._speedGpu) {
                this._dropSpeedGpu();
            }
            if (!this.crTexts) {
                this._dropAllGpuTextResources();
            }
            this._marqueeGpuFailed = false;
            this._mediaProgGpuFailed = false;
            this._brakeGpuFailed = false;
            this._tripBoomerangGpuFailed = false;
            this._speedGpuFailed = false;
            this._gpuFontFailedKeys = Object.create(null);
            this._gpuTextFailedSlots = Object.create(null);
            if (this._mediaProgGpu) this._mediaProgGpu.lastKey = '';
            if (this._brakeGpu) this._brakeGpu.lastKey = '';
            if (this._tripBoomerangGpu) {
                this._tripBoomerangGpu.lastKey = '';
                this._tripBoomerangGpu.boxSent = false;
            }
            if (this._marqueeGpu) {
                // Preserve titleTexKey when the client asset still exists with pixels (ClusterRender._replay already
                // queued the whole asset frame), avoiding a redundant sub-rect upload if the title did not change.
                const al = (cr.layers && typeof cr.layers.get === 'function') ? cr.layers.get(this._marqueeGpu.assetRef) : null;
                if (!al || !al.have) {
                    this._marqueeGpu.titleTexKey = '';
                }
                this._marqueeGpu.lastScrollKey = '';
                this._marqueeGpu.lastFadeKey = '';
                this._marqueeGpu.pendingReveal = true;
                this._marqueeGpu.visible = false;
            }
            this.mediaMarqueeGpuActive = false;
            this.hostConfigKey = '';
            this._hostLostSince = 0;
            this._lastHostRetryAt = 0;
            this._lastSlotCheck = 0;
            const keys = Object.keys(this.layers);
            for (let i = 0; i < keys.length; i++) {
                const k = keys[i];
                const l = this.layers[k];
                const crL = (cr.layers && typeof cr.layers.get === 'function') ? cr.layers.get(l.ref) : null;
                if (RW_LAYER_SET[k] && l.visible && l.prevBuf && crL && crL.have) {
                    // ClusterRender._replay() has already queued these exact pixels on the new connection.
                    l._hasPixels = true;
                    l._connEpoch = this._crConnEpoch;
                } else {
                    l.prevBuf = null;
                    if (RW_LAYER_SET[k]) {
                        l._hasPixels = false;
                        l._connEpoch = 0;
                    }
                }
            }
            this.log.info('cluster-render ready (panelSlot=' + this.slotStatus.panelSlot + ', canPanel=' + this.canUsePanel() + ', hostLayers=' + this.crHostLayers + ', hostMask=' + this.crHostMask + ', texts=' + this.crTexts + ')');
        });
        cr.on('hosting', (target, ev) => {
            if (target !== 'map') return;
            const prev = this.hostingState;
            this.hostingState = (ev && ev.state) ? String(ev.state) : '';
            this.hostingReason = (ev && ev.reason) ? String(ev.reason) : '';
            if (this.hostingState !== prev && typeof this.onHostStateChange === 'function') {
                try { this.onHostStateChange(); } catch (e) { /* ignore */ }
            }
        });
        cr.on('host', (target, ev) => {
            if (target !== 'map') return;
            const prev = this.mapHostedInto;
            this.mapHostedInto = (ev && ev.into) ? String(ev.into) : '';
            if (this.mapHostedInto !== prev && typeof this.onHostStateChange === 'function') {
                try { this.onHostStateChange(); } catch (e) { /* ignore */ }
            }
        });
        cr.on('target', (target, state, holder, reason) => {
            if (target !== 'map') return;
            this.mapTargetState = String(state || '');
            this.mapTargetReason = String(reason || '');
            if (this.mapTargetState === 'waiting' && /locked/i.test(this.mapTargetReason)) {
                this.mapSlotLocked = true;
            } else if (this.mapTargetState === 'shown' || this.mapTargetState === 'parked') {
                this.mapSlotLocked = false;
            }
        });
        cr.on('disconnected', () => {
            this._detachCrSockDrain();
            this._crConnEpoch++;
            // Drop hidden rw_* layers before reconnect so ClusterRender._replay ONLY replays
            // the active visible page + backdrop (avoiding multi-MB reconnect socket stalls).
            for (let i = 0; i < RW_ALL_LAYERS.length; i++) {
                const rwn = RW_ALL_LAYERS[i];
                const rwl = this.layers[rwn];
                if (rwl) {
                    if (!rwl.visible) {
                        this._dropLayer(rwn);
                        delete this._rwPageKeys[rwn];
                        if (rwn === 'rw_backdrop') this._rwBackdropKey = '';
                    } else {
                        rwl._hasPixels = false;
                        rwl._connEpoch = 0;
                    }
                }
            }
            // Forget the previous peer's host before reconnect negotiates capabilities.
            if (typeof cr.unhost === 'function') cr.unhost('map');
            this._revokePanelPreload();
            this._hideMediaProgGpu();
            this._hideBrakeGpu();
            this._rwDeliveredPage = '';
            this._rwBlockedPending = false;
            this._lastMediaCtx = null;
            if (this._marqueeGpu) {
                if (this._marqueeGpu.visible && typeof cr.set === 'function') {
                    this._marqueeGpu.visible = false;
                    cr.set(this._marqueeGpu.effectRef, { visible: false });
                }
                this._marqueeGpu.pendingReveal = true;
                this._marqueeGpu.lastScrollKey = '';
                this._marqueeGpu.lastFadeKey = '';
            }
            this.mediaMarqueeGpuActive = false;
            this.ready = false;
            this.connected = false;
            this.crHostLayers = false;
            this.crHostMask = false;
            this.crRenderState = false;
            this.crTexts = false;
            this.hostingState = '';
            this.hostingReason = '';
            this.mapHostedInto = '';
            this.mapTargetState = '';
            this.mapTargetReason = '';
            this.mapSlotLocked = false;
            this._standbyRescueActive = false;
            this.standbyRescue = false;
            this.bezelMaskMode = 'off';
        });
        cr.on('refused', (op, ref, reason) => {
            const msg = op + ' ref=' + ref + ': ' + reason;
            if (this.refused.length < 16) this.refused.push(msg);
            this.log.warn('cluster-render refused ' + msg);
            this._handleGpuFailure(ref, 'refused:' + op + ':' + reason);
        });
        cr.on('layer', (ref, state, reason) => {
            if (state === 'error') {
                this._handleGpuFailure(ref, 'layer_error:' + (reason || 'error'));
            }
        });
        cr.on('drain', () => {
            if (!this._crDrainSock) {
                this._crDrainCount++;
                this._rwSawDrainSinceBlock = true;
            }
        });
        cr.connect();
        this._attachCrSockDrain();
    }

    /**
     * Draw all enabled zones offscreen into Canvases and upload changed regions to cluster-render.
     * Safe to invoke headlessly in unit tests (when connect() hasn't been called).
     */
    render(model, settingsObj, nowMs) {
        this._renderDepth++;
        try {
            return this._renderBody(model, settingsObj, nowMs);
        } finally {
            this._renderDepth--;
        }
    }

    _renderBody(model, settingsObj, nowMs) {
        const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
        const s = settingsObj || {};
        if (this._lastSlotCheck === 0 || (now - this._lastSlotCheck >= 15000)) {
            this.slotStatus = inspectClusterSlotConfig(this.confDir);
            this._lastSlotCheck = now;
        }
        const enabled = s.enabled !== false;
        const targetPref = s.displayTarget || 'both';
        const wantHud = enabled && (targetPref === 'both' || targetPref === 'hud');
        const mClusterMode = Boolean(s.mClusterMode === true);
        this._mClusterModeActive = mClusterMode;
        const mClusterSportPolicy = s.mClusterSportPolicy === 'yield_panel'
            ? 'yield_panel'
            : (s.mClusterSportPolicy === 'bracket_comfort_plus'
                ? 'bracket_comfort_plus'
                : (s.mClusterSportPolicy === 'bracket_sport'
                    ? 'bracket_sport'
                    : (s.mClusterYieldSM === true ? 'yield_panel' : 'bracket_sport')));
        const sportPaused = Boolean(enabled && s.clusterPauseInSport && model.telemetry &&
            model.telemetry.driveMode === 'sport' && !model.telemetry.huPowerOff && !model.telemetry.carLocked);
        this._syncSportPause(sportPaused, now);
        const mSportTrigger = Boolean(
            model.telemetry && (model.telemetry.driveMode === 'sport' || model.telemetry.mSportBracketActive || model.telemetry.mdriveActive)
        );
        const comfortPlusActive = Boolean(
            model.telemetry && (model.telemetry.comfortPlusActive || isComfortPlusDriveMode(model.telemetry.driveModeRaw))
        );
        const mPanelYield = Boolean(
            enabled && mClusterMode && !sportPaused && mClusterSportPolicy === 'yield_panel' &&
            model.telemetry && !model.telemetry.huPowerOff && !model.telemetry.carLocked && mSportTrigger
        );
        const mLayoutMode = !mClusterMode
            ? 'standard'
            : ((!mPanelYield && (mSportTrigger || (mClusterSportPolicy === 'bracket_comfort_plus' && comfortPlusActive)))
                ? 'm_bracket'
                : 'm_normal');
        this._mLayoutMode = mLayoutMode;
        const wantCluster = enabled && !sportPaused && (targetPref === 'both' || targetPref === 'cluster');
        const wazeOn = this._readWazeStatus(now);

        const units = model.units;
        const profile = model.profile;
        const t = model.telemetry || {};
        const eff = model.efficiency || {};

        // Consistent Cluster Map Display Modes:
        //   - 'fullview_dials' (default): FullView Map on 0x203 (mask_mode=1) + all outer vitals, nav cards & right BC widget.
        //   - 'center_panel': Unhosts map to BMW native 0x100 trapezoid slot (OEM speed) while keeping 0x203 right BC & overlays.
        //   - 'native': Pure Stock Mode on 0x100 — completely releases panel 0x203 in both driving and engine-off
        //     so KOMBI4 displays genuine stock 0x100 map + stock 0x200 right BC card while HUD (0x323) stays active.
        const clusterSlotMode = 'panel_only';
        const isOuterOnlyMode = false;
        const canPanel = this.canUsePanel();
        const basePanelAvailable = Boolean(wantCluster && canPanel);

        // HUD navigation & route state (needed before standby map check):
        const rawHudNavMode = s.hudNavMode || 'own_nav_minimap';
        const hudNavMode = (rawHudNavMode === 'oem_nav_vision' || rawHudNavMode === 'yield_lanes') ? 'yield_route' : rawHudNavMode;
        const hn = t.hudNav || null;
        const wocHudOn = Boolean(hn && hn.wocHudShowing);
        const miniMapOn = Boolean(hn && hn.miniMapActive);
        const fallbackNavOn = Boolean(hn && hn.noTurnFallback);
        const routeOn = Boolean((hn && hn.routeActive) || t.navRouteActive);
        const lanesOn = Boolean((hn && hn.hasLanes) || t.navHasLanes);

        this._readClusterRenderStatus(now);
        const rawMapMode = (s.mapHostMode === 'native' || s.mapHostMode === 'off')
            ? 'native'
            : ((s.mapHostMode === 'center_panel' || s.mapHostMode === 'center') ? 'center_panel' : 'fullview_dials');
        const isPureNativeMode = rawMapMode === 'native';
        const isCenterPanelMode = rawMapMode === 'center_panel';
        const isNativeMapMode = isPureNativeMode || isCenterPanelMode;
        this._standbyRescueActive = false;
        this.standbyRescue = false;
        const nativePanelReleased = Boolean(basePanelAvailable && !isOuterOnlyMode && isPureNativeMode);
        const phoneCallYield = !s.callsHudOnly && Boolean(t.callHoldActive || t.callActive);
        const hudCallYield = Boolean(
            t.callRinging ||
            (typeof t.callEndedAt === 'number' && t.callEndedAt > 0 && now >= t.callEndedAt && (now - t.callEndedAt) < 2000)
        );
        let panelAllowed = false;
        let showMapOverlay = false;
        if (wantCluster) {
            panelAllowed = canPanel && !nativePanelReleased && !phoneCallYield && !mPanelYield;
            showMapOverlay = !canPanel && s.fallbackMapBar !== false && wazeOn && !phoneCallYield;
        }
        const wantHostMode = (panelAllowed && !isOuterOnlyMode) ? rawMapMode : 'native';
        const sleeping = Boolean(t.carLocked || t.huPowerOff);
        this._syncMapHost(wantHostMode, s.mapBezelFeather || 'standard', false, panelAllowed && !isOuterOnlyMode, s.mapBezelFeatherCustomPx, now, sleeping, s.mapBezelFeatherAlpha);
        this._syncNativeMapZoom(s.nativeMapZoom);

        const hudCalibActive = Boolean(model.hudCalibActive);
        const hudReplayActive = Boolean(model.hudReplayActive);
        const hudPauseInSport = Boolean(s.hudPauseInSport === true && t.driveMode === 'sport' && !hudCalibActive && !hudReplayActive);
        const hudMapProjection = hudNavMode === 'map_projection';
        const hudMapTiming = s.hudMapMode === 'nav_only' ? 'nav_only' : 'always';
        const hudMapMode = hudMapProjection ? hudMapTiming : 'off';
        const hudMapSize = s.hudMapSize === 'compact' ? 'compact' : 'standard';
        const hudMapFilterMode = normalizeHudFilterMode(s.hudMapPureFilter);
        const hudMapActiveMode = hudMapProjection && (hudMapTiming === 'always' || routeOn);
        const wantWocHud = Boolean(enabled && wantHud && !sleeping && !hudPauseInSport && hudMapActiveMode);
        // Static compat-mode selection from user settings only (never driven by transient telemetry).
        // hudHeadway renders independently of hudShowVitals (default 'full'), so check it outside hudShowVitals!
        const hudHeadwayCfg = s.hudHeadway !== undefined ? s.hudHeadway : 'full';
        const wocHudCompat = Boolean(
            (s.hudShowVitals !== false && (
                (s.hudLine1 !== undefined ? s.hudLine1 !== 'off' : true) ||
                (s.hudLine2 && s.hudLine2 !== 'off') ||
                (s.hudLine3 && s.hudLine3 !== 'off')
            )) ||
            hudHeadwayCfg !== 'off'
        );
        const wocHudPreset = resolveWocHudPreset(
            hudMapSize,
            clamp(Number(s.hudNudgeX) || 0, -40, 40),
            clamp(Number(s.hudNudgeY) || 0, -40, 80),
            wocHudCompat,
            s.hudMapZoom
        );
        this._syncWocControl({
            hudMapProjection,
            wantHud: wantWocHud,
            preset: wocHudPreset,
            filterMode: enabled ? hudMapFilterMode : 'off',
            sleeping,
            now,
        });
        const cidVision = model.cidVision || null;
        const cidLaneObj = (cidVision && cidVision.lane && cidVision.lane.active && cidVision.lane.rgba) ? cidVision.lane : null;
        const candidate = (cidVision && cidVision.junction && cidVision.junction.active && cidVision.junction.rgba) ? cidVision.junction : null;
        const aspect = candidate && cidVision.captureStats && cidVision.captureStats.junctionAspect;
        const cover = t.media && t.media.cover;
        let coverRejected = false;
        if (aspect>=0.84 && aspect<=1.16 && cover && cover.d) {
            const key = candidate.hash && cover.id ? candidate.hash+'|'+cover.id : '';
            if (!key || key!==this._coverCheckKey) {
                this._coverCheckKey = key;
                this._matchesCover = matchesAlbum(candidate,cover);
            }
            coverRejected = this._matchesCover;
        }
        const cidJuncObj = coverRejected ? null : candidate;
        const cpJuncObj = (cidVision && cidVision.carplayJunction && cidVision.carplayJunction.active && cidVision.carplayJunction.rgba) ? cidVision.carplayJunction : null;
        const hudJunctionMode = s.hudJunctionMode || 'auto';
        const cidLaneMode = s.cidLaneMode || 'both';
        const amapLaneOutput = s.amapLaneOutput === 'oem' ? 'oem' : 'cutout';
        const oemAmapLaneActive = Boolean(
            amapLaneOutput === 'oem' &&
            cidVision && cidVision.app === 'amap' &&
            cidVision.oemLane && cidVision.oemLane.active === true
        );
        const visionLayout = (cidVision && cidVision.layout) ? cidVision.layout : null;

        const hudNativeLaneStyle = hudNavMode === 'yield_route' ? 'oem' : 'redraw';
        const hudLanesEnabled = s.hudShowLanes !== false;
        let hudYieldedToNav = false;
        let hudYieldReason = '';
        const hudPopup = Boolean(hn && hn.popupSlot);
        if (hudPopup) {
            hudYieldedToNav = true;
            hudYieldReason = 'stock_popup_' + hn.popupSlot;
        } else if (hudCallYield) {
            hudYieldedToNav = true;
            hudYieldReason = 'phone_call';
        } else if (hudPauseInSport) {
            hudYieldedToNav = true;
            hudYieldReason = 'sport_mode';
        } else if (hudNavMode === 'yield_route') {
            hudYieldedToNav = routeOn || wocHudOn;
            hudYieldReason = wocHudOn ? 'waze_hud' : (routeOn ? 'route' : '');
        } else if (!wocHudOn && hudNavMode === 'own_nav_minimap') {
            hudYieldedToNav = miniMapOn || fallbackNavOn;
            hudYieldReason = miniMapOn ? (hn.miniMapReason || 'minimap') : (fallbackNavOn ? 'bmw_nav_fallback' : '');
        } else if (!wocHudOn && hudNavMode === 'yield_lanes') {
            hudYieldedToNav = anyOemLanes || miniMapOn || fallbackNavOn;
            hudYieldReason = miniMapOn ? (hn.miniMapReason || 'minimap') : (anyOemLanes ? 'lanes' : (fallbackNavOn ? 'bmw_nav_fallback' : ''));
        }
        const showHud = !hudPopup && ((wantHud && !hudYieldedToNav) || hudCalibActive || hudReplayActive);
        const wocHudCoexist = Boolean(
            wocHudOn && hudMapProjection && s.hudMapNavOverlay !== false
        );
        const showHudCidJunc = Boolean(
            showHud && !hudPauseInSport && !wocHudOn && !hudMapProjection && hudJunctionMode !== 'off' && hudJunctionMode !== 'carplay_only' && cidJuncObj
        );
        const wantCarplayHudJunc = Boolean(
            showHud && !hudPauseInSport && !showHudCidJunc && !wocHudOn && !hudMapProjection &&
            (hudJunctionMode === 'auto' || hudJunctionMode === 'carplay_only') &&
            Boolean(hn && hn.junctionTrigger)
        );
        const hudJunctionActive = showHudCidJunc || wantCarplayHudJunc;
        const amapVisionActive = Boolean(cidVision && cidVision.app === 'amap');
        const selfEchoedOemLanes = Boolean(oemAmapLaneActive || (amapVisionActive && cidLaneObj && s.amapLaneOutput === 'oem'));
        const showHudNativeLane = Boolean(
            showHud && hudLanesEnabled && !hudPauseInSport && ((!wocHudOn && !hudMapProjection) || wocHudCoexist) && !selfEchoedOemLanes && lanesOn &&
            hn && hn.show && hn.show.lanes && Array.isArray(hn.show.lanes.lanes) && hn.show.lanes.lanes.length > 0
        );
        // Decoupled HUD & Cluster: Cluster uses BMW OEM when oemAmapLaneActive, while HUD stays locked on
        // crisp Amap CID cutout lanes (ignoring self-echoed SOME/IP lanes so HUD never flip-flops between 2 styles!).
        const nativeLaneLocked = Boolean(hn && hn.routeEverHadNativeLanes && !selfEchoedOemLanes && (lanesOn || !amapVisionActive));
        const showHudCidLane = Boolean(
            showHud && hudLanesEnabled && !hudPauseInSport && ((!wocHudOn && !hudMapProjection) || wocHudCoexist) && cidLaneMode !== 'off' && (!lanesOn || selfEchoedOemLanes) && !nativeLaneLocked && cidLaneObj
        );
        const showAnyHudLane = showHudNativeLane || showHudCidLane;
        const laneGrid = Boolean(showHudCidLane && canDrawCidRow(cidLaneObj.lanes, cidLaneObj, wocHudCoexist ? 8 : 6));
        // 300ms single-frame dropout hold for WOC HUD coexist compact lane row (never renews lastRealMs on cache hit).
        const rawWocLanes = wocHudCoexist
            ? (showHudNativeLane
                ? hn.show.lanes
                : (showHudCidLane && cidLaneObj && laneGrid
                    ? { lanes: cidLaneObj.lanes, cid: cidLaneObj.lanes.some((l) => l.glyphW > 0) ? cidLaneObj : null, hash: cidLaneObj.hash }
                    : null))
            : null;
        const laneEpochVal = (hn && hn.laneEpoch !== undefined && hn.laneEpoch !== null)
            ? String(hn.laneEpoch)
            : ((cidVision && cidVision.laneEpoch !== undefined && cidVision.laneEpoch !== null) ? String(cidVision.laneEpoch) : '');
        const wocLaneCtxKey = [
            hn ? (hn.guide || '') : '',
            cidVision ? (cidVision.app || '') : '',
            cidVision ? (cidVision.screenOwner || '') : '',
            laneEpochVal,
            (hn && hn.show) ? [hn.show.kind || '', hn.show.dir || '', hn.show.road || '', hn.show.exitBadge || ''].join('/') : '',
        ].join('|');
        let wocLanes = null;
        if (!wocHudCoexist || !hudLanesEnabled || !routeOn || sleeping || hudYieldedToNav || hudPauseInSport) {
            this._wocLaneHold = null;
        } else if (rawWocLanes) {
            this._wocLaneHold = { lanes: rawWocLanes, ctxKey: wocLaneCtxKey, lastRealMs: now };
            wocLanes = rawWocLanes;
        } else if (this._wocLaneHold && this._wocLaneHold.ctxKey === wocLaneCtxKey &&
            now >= this._wocLaneHold.lastRealMs && (now - this._wocLaneHold.lastRealMs) <= 300) {
            wocLanes = this._wocLaneHold.lanes;
        } else {
            this._wocLaneHold = null;
        }
        const hudLayoutProfile = s.hudLayoutProfile === 'reduced' ? 'reduced' : 'standard';
        const smallTurn = hudLayoutProfile === 'reduced';
        const isReducedHud = smallTurn && !hudJunctionActive;
        const hudShowVitals = s.hudShowVitals !== false;
        const hudShowRoadOpt = s.hudShowRoad !== false;
        const hudShowTurnOpt = s.hudShowTurn !== false;
        // Keep turn arrow + distance (or CID-only compact lane row) visible during HUD junction view OR WOC HUD map coexist mode
        const hasNavShow = Boolean(hn && hn.show);
        const cidOnlyWocNav = Boolean(wocHudCoexist && routeOn && Boolean(wocLanes) && !hasNavShow);
        const showOwnHudNav = Boolean(
            showHud && (hudShowTurnOpt || (wocHudCoexist && Boolean(wocLanes))) && (!wocHudOn || wocHudCoexist) &&
            hudNavMode !== 'yield_route' && hudNavMode !== 'keep' && hudNavMode !== 'oem_nav_vision' &&
            (hasNavShow || cidOnlyWocNav)
        );
        const hudNavStripMode = Boolean(showOwnHudNav && (hudJunctionActive || wocHudCoexist));
        const hasHudRoadContent = Boolean(hn && hn.show && (
            (hn.show.road && hn.show.road.length > 0) ||
            (hn.show.exitBadge && hn.show.exitBadge.length > 0) ||
            (Array.isArray(hn.show.shields) && hn.show.shields.length > 0)
        ));
        // When the HUD junction turn strip is active and road display is enabled, fold road/exit/shields
        // directly into the turn strip (arrow + distance + road name) so all info stays intact without duplicating hud_road.
        const stripWithRoad = Boolean(hudNavStripMode && hudShowRoadOpt && hasHudRoadContent);
        // Full-width top-row street, highway shield & exit badge banner (respects hudShowRoad toggle & avoids duplicating stripWithRoad)
        const showHudRoad = Boolean(
            showHud && hudShowRoadOpt && !stripWithRoad && !wocHudOn &&
            hudNavMode !== 'yield_route' && hudNavMode !== 'keep' && hudNavMode !== 'oem_nav_vision' &&
            (showOwnHudNav || hudJunctionActive) && hasHudRoadContent
        );
        const wocHudOverlay = Boolean(showHud && wocHudOn);

        const hx = clamp(Number(s.hudNudgeX) || 0, -40, 40);
        const hy = clamp(Number(s.hudNudgeY) || 0, -40, 80);
        const cx = clamp(Number(s.clusterNudgeX) || 0, -12, 12);
        const cy = clamp(Number(s.clusterNudgeY) || 0, -12, 12);
        const layoutState = this.layoutStore.get(now);

        const legacyProfileCompat = s.clusterProfile === 'm_compat' || s.clusterProfile === 'safe_minimal';
        const safeMinimal = s.clusterProfile === 'safe_minimal';
        const isBevCar = Boolean(profile && profile.vehicleType === 'bev');
        const isPhevCar = Boolean(profile && profile.vehicleType === 'phev');
        const autoSafeBottom = Boolean(mClusterMode || isBevCar || t.mdriveActive || legacyProfileCompat);
        const rawClusterProfile = safeMinimal ? 'safe_minimal' : (autoSafeBottom ? 'm_compat' : 'standard');
        const rawGearDisplay = s.gearDisplay === 'left_of_speed' ? 'below_speed' : (s.gearDisplay || 'off');
        const gearDisplay = isBevCar ? 'off' : ((autoSafeBottom && rawGearDisplay === 'next_to_d') ? 'below_speed' : rawGearDisplay);
        const belowSpeedLine1 = s.belowSpeedLine1 || 'off';
        const belowSpeedLine2 = s.belowSpeedLine2 || 'off';
        const showBsLine1 = belowSpeedLine1 !== 'off';
        const showBsLine2 = belowSpeedLine2 !== 'off';
        const brakeMode = s.brakeIndicator || 'off';
        const cornerLeftMode = s.cornerLeftDisplay || 'oil_cool';
        const hvSocGaugeEnabled = !safeMinimal && s.hvSocGauge !== false;
        const cabinTempEnabled = !safeMinimal && s.cabinTempDisplay !== false;
        const speedMode = s.clusterSpeedOverlay;
        const wazeStatusPresent = Boolean(this.wazeStatus);
        const fullviewMapLive = this.hostModeActive === 'fullview_dials' && (
            !this.cr
                ? (!wazeStatusPresent || wazeOn)
                : (wazeStatusPresent
                    ? (wazeOn && this.hostingState !== 'waiting' && this.hostingState !== 'stopped')
                    : (this.hostingState === 'live'))
        );
        const autoSpeedEligible = fullviewMapLive;
        const speedSettingOn = isPureNativeMode ? false
            : ((speedMode === false || speedMode === 'off') ? false
                : ((speedMode === true || speedMode === 'on') ? true : autoSpeedEligible));
        const clusterSpeedEnabled = speedSettingOn && layoutState.widgets.speed.enabled !== false;
        const clusterTurnCardEnabled = s.clusterTurnCard !== false && layoutState.widgets.guidance_turn_card.enabled !== false;
        const clusterEtaEnabled = s.clusterEtaPill !== false && layoutState.widgets.eta_pill.enabled !== false;
        const speedScale = scaleFactorOf(s.speedScale);
        const speedFontStyle = (s.speedFontStyle === 'oem' || s.speedFontStyle === 'num') ? 'oem' : 'sport';
        const showMediaBackdrop = s.mediaBackdrop !== false;
        const showMediaAlbum = s.mediaShowAlbum === true;
        const tempThresh = resolveTempThresholds(s);
        const isIceCar = Boolean(profile && profile.vehicleType === 'ice');
        const turnCardScale = scaleFactorOf(s.turnCardScale);
        const turnCardAlign = (s.turnCardAlign === 'center' || s.turnCardAlign === 'left') ? s.turnCardAlign : 'auto_fit';
        const turnCardTextOffsetX = clamp(Math.round(Number(s.turnCardTextOffsetX) || 0), -80, 80);
        const etaPillScale = scaleFactorOf(s.etaPillScale);
        const clusterCidLaneScale = scaleFactorOf(s.clusterCidLaneScale);
        const speedPlate = resolvePlateStyle(s.speedPlate, 'none');
        const belowSpeedPlate = resolvePlateStyle(s.belowSpeedPlate, 'none');
        const turnCardPlate = resolvePlateStyle(s.turnCardPlate, 'glass_light');
        const etaPillPlate = resolvePlateStyle(s.etaPillPlate, 'glass_light');
        const cornerRightMode = resolveCornerRightMode(s.cornerRightDisplay, profile, t, hvSocGaugeEnabled);
        const rightWidgetMode = s.rightWidgetMode || (((s.widgetMedia !== false ? 'M' : '') + (s.widgetTrip !== false ? 'T' : '') + (s.widgetTpms ? 'P' : '')) || 'off');
        const hudHeadwayMode = s.hudHeadway || 'full';
        const hudLine1 = s.hudLine1 || 'off';
        const hudLine2 = s.hudLine2 || 'off';
        const hudLine3 = s.hudLine3 || 'off';

        const chg = t.charging || null;
        const isCharging = Boolean(chg && chg.active);

        // Smart Anomaly Alert auto-switch & left-stalk BC dismissal:
        //   - New alert (or new preview trigger) auto-switches Right-Wing Widget to `'tpms'` (Tire & Alerts)
        //     and displays a readable plain-English alert message on HUD Line 3.
        //   - Pressing BC dismisses the HUD alert AND immediately switches the Right-Wing Widget to the next enabled page.
        const media = t.media || null;
        const curBcStep = (media && typeof media.bcStep === 'number') ? media.bcStep
            : (media && typeof media.bcClicks === 'number' ? media.bcClicks : 0);
        if (this._bcReanchorOnNextRender) {
            this._bcReanchorOnNextRender = false;
            this._bcBase = curBcStep;
            this._lastStableBcStep = curBcStep;
            this._bcInitPage = undefined;
        }
        if (isCharging && !this._wasCharging) {
            this._bcBase = curBcStep;
        } else if (!isCharging && this._wasCharging) {
            this._bcBase = 0;
        }
        this._wasCharging = isCharging;

        const rawAlert = model.previewAlert || (s.smartAlerts !== false ? (profile && profile.alert) : null);
        const alertKey = rawAlert
            ? (rawAlert.seq !== undefined ? ('P:' + rawAlert.seq) : ((rawAlert.id || 'a') + ':' + (rawAlert.severity || 'amber') + ':' + (rawAlert.corner || '')))
            : '';
        if (!alertKey) {
            this._activeAlertKey = '';
            this._alertDismissed = false;
        } else if (alertKey !== this._activeAlertKey) {
            this._activeAlertKey = alertKey;
            this._alertBcBase = curBcStep;
            this._alertDismissed = false;
        } else if (!this._alertDismissed && curBcStep !== this._alertBcBase) {
            this._alertDismissed = true;
            this._bcBase = curBcStep;
        }
        const activeAlert = (rawAlert && !this._alertDismissed) ? rawAlert : null;
        // Right-BC Junction: show genuine CID 2D/3D real-view junction only (never duplicate ordinary CarPlay map crop)
        const bcJuncObj = cidJuncObj || null;
        const juncKey = (s.cidJunctionCluster !== false && bcJuncObj) ? String(bcJuncObj.hash || 'junc') : '';
        if (!juncKey) {
            this._activeJunctionKey = '';
            this._junctionDismissed = false;
        } else if (!this._activeJunctionKey) {
            this._activeJunctionKey = juncKey;
            this._junctionBcBase = curBcStep;
            this._junctionDismissed = false;
        } else if (!this._junctionDismissed && curBcStep !== this._junctionBcBase) {
            this._junctionDismissed = true;
            this._bcBase = curBcStep;
        }
        const showRightBcJunction = Boolean(juncKey && !this._junctionDismissed && !activeAlert);
        const bcPref = s.bcDefaultPage || 'last';
        if (this._bcInitPage === undefined || this._lastBcDefaultPref !== bcPref) {
            this._lastBcDefaultPref = bcPref;
            this._bcInitPage = (bcPref === 'last') ? (s.bcLastPage || '') : bcPref;
        }
        const rightWidgetPage = (!panelAllowed || isOuterOnlyMode || isPureNativeMode) ? 'off'
            : (activeAlert ? 'tpms'
                : (showRightBcJunction ? 'junction3d'
                    : resolveRightWidgetPage(s, media, isCharging, this._bcBase, this._bcInitPage)));

        // Persist ONLY stable user-selected BC pages when the user explicitly steps BC (never temporary alert/charging/junction3d/off).
        // Deferred until AFTER right-widget rendering so any downstream listener can never re-enter render() before the switch commits.
        let stableBcPageToNotify = '';
        if (this._lastStableBcStep === undefined) {
            this._lastStableBcStep = curBcStep;
        } else if (curBcStep !== this._lastStableBcStep) {
            this._lastStableBcStep = curBcStep;
            if (!activeAlert && !showRightBcJunction && !isCharging &&
                (rightWidgetPage === 'media' || rightWidgetPage === 'trip' || rightWidgetPage === 'tpms')) {
                stableBcPageToNotify = rightWidgetPage;
            }
        }

        let hero;
        let heroCol;
        let heroUnitCol = COL.softBlue;
        let subText = '';
        let subCol = COL.softBlue;
        let subBolt = false;

        if (isCharging) {
            const hasChgKw = typeof chg.chargeKw === 'number' && isFinite(chg.chargeKw);
            hero = {
                value: hasChgKw ? ('+' + chg.chargeKw.toFixed(1)) : '--',
                unit: 'kW',
                bolt: hasChgKw,
            };
            heroCol = COL.cyan;
            subText = chg.maxAmps ? (tr('CHARGING') + ' ' + Math.round(chg.maxAmps) + 'A') : tr('CHARGING');
            subCol = COL.softBlue;
        } else {
            hero = profile.isEv
                ? formatEvEff(eff.evKmPerKwh, units, { isRegen: Boolean(eff.evIsRegen) })
                : formatFuelEff(eff.fuelLPer100km, eff.isDfco, units);
            heroCol = profile.mode === 'ev_regen' ? COL.cyan : COL.white;
            heroUnitCol = profile.isEv ? COL.softBlue : COL.white;

            if (profile.isEv) {
                const pFmt = formatPowerKw(t.hvKw);
                subText = pFmt.text;
                subBolt = Boolean(pFmt.charging);
                subCol = (t.hvKw !== null && t.hvKw > 55) ? COL.amber : COL.cyan;
            } else {
                const rpmLive = (typeof t.rpm === 'number' && isFinite(t.rpm) && t.rpm > 0)
                    ? Math.round(t.rpm)
                    : null;
                const rpmStr = rpmLive !== null ? String(rpmLive) : '--';
                if (profile.isCold && profile.coldCeilingRpm) {
                    const ceilRpm = Math.round(profile.coldCeilingRpm);
                    subText = rpmStr + ' / ' + ceilRpm + ' RPM';
                    subCol = (rpmLive !== null && rpmLive >= ceilRpm) ? COL.amber : COL.white;
                } else if (typeof t.boostBar === 'number' && isFinite(t.boostBar)) {
                    const bFmt = formatPress(t.boostBar, true, units);
                    subText = rpmStr + ' RPM  ' + bFmt.value + ' ' + String(bFmt.unit || 'psi').toUpperCase();
                    subCol = COL.white;
                } else {
                    subText = rpmStr + ' RPM';
                    subCol = COL.white;
                }
            }
        }

        const inNormalD = t.stage === 'D' && t.program !== 'S' && t.program !== 'M' &&
            typeof t.gear === 'number' && t.gear >= 1 && t.gear <= 8;
        const dGearText = inNormalD ? ('D' + Math.round(t.gear)) : '';
        const isParked = t.stage === 'P' || (
            !t.stage &&
            (t.speedKmh === null || t.speedKmh === undefined || t.speedKmh < 0.5) &&
            !(typeof t.gear === 'number' && t.gear !== 0)
        );
        const fg = typeof t.frictionG === 'number' && isFinite(t.frictionG) ? Math.max(0, t.frictionG) : 0;
        const brakeHold = !isParked && Boolean(t.brakeHold) && fg <= 0.02;
        const brakeLit = (!isParked && fg > 0.02) ? clamp(Math.round((fg / 0.55) * 20), 1, 20) : (brakeHold ? 1 : 0);
        const showBrakeRail = !safeMinimal && brakeMode !== 'off' && !isParked;

        const iceChargeBarEnabled = s.iceChargeBar !== false;
        const isPhevForIceChg = Boolean(profile && profile.vehicleType === 'phev');
        const iceChgEval = (iceChargeBarEnabled && isPhevForIceChg && !isCharging && !isParked && brakeLit === 0)
            ? computeIceBatteryCharge({
                rpm: t.rpm,
                engineOn: Boolean(profile && profile.engineOn),
                speedKmh: t.speedKmh,
                hvKw: t.hvKw,
                pedalPct: t.pedalPct,
                torqueNm: t.torqueNm,
                recupPct: t.recupPct,
                gLong: t.gLong,
                driverBraking: t.driverBraking,
                absActive: t.absActive,
                frictionG: fg,
                brakeBar: t.brakeBar,
                isDfco: Boolean(eff.isDfco),
                pureRegen: Boolean(t.pureRegen),
                plugConnected: Boolean(chg && chg.plugConnected),
                chargingActive: isCharging,
            }, this._iceChgState, now)
            : computeIceBatteryCharge({ chargingActive: true }, this._iceChgState, now);
        const iceChargeActive = Boolean(iceChgEval && iceChgEval.active && brakeLit === 0);
        const iceChargeKw = iceChargeActive ? iceChgEval.chargeKw : 0;
        const iceChargeLit = iceChargeActive ? clamp(Math.round((iceChargeKw / ICE_CHARGE_MAX_KW) * 20), 1, 20) : 0;

        const showHvSocGauge = Boolean(
            panelAllowed &&
            hvSocGaugeEnabled &&
            (isPhevCar || isBevCar) &&
            typeof t.soc === 'number' && isFinite(t.soc)
        );
        const showCabinTemp = Boolean(
            panelAllowed &&
            cabinTempEnabled &&
            typeof t.cabinTempC === 'number' && isFinite(t.cabinTempC)
        );
        const showHudHeadway = Boolean(
            showHud &&
            hudHeadwayMode !== 'off' &&
            t.leadVehicle && t.leadVehicle.active
        );

        const gearNudgeX = Math.round(Number(s.gearNudgeX) || 0);
        const gearNudgeY = Math.round(Number(s.gearNudgeY) || 0);
        const useStandaloneGearBadge = Boolean(
            gearDisplay === 'below_speed' && inNormalD &&
            (gearNudgeX !== 0 || gearNudgeY !== 0 || (!showBsLine1 && !showBsLine2))
        );
        const bsGearStr = (gearDisplay === 'below_speed' && !useStandaloneGearBadge) ? dGearText : '';
        const showBelowSpeed = showBsLine1 || showBsLine2 || Boolean(bsGearStr);

        const turnCardCfg = (layoutState.widgets && layoutState.widgets.guidance_turn_card) || {};
        const trigRaw = s.turnCardTriggerM !== undefined ? s.turnCardTriggerM
            : (turnCardCfg.autoTriggerDistanceMeters !== undefined ? turnCardCfg.autoTriggerDistanceMeters : 350);
        const turnAlwaysOn = s.clusterTurnCard === 'always' || trigRaw === 'always' || Number(trigRaw) >= 99999;
        const turnTriggerM = turnAlwaysOn ? 999999 : clamp(Number(trigRaw) || 350, 50, 5000);
        const turnHoldMs = Math.round(clamp(Number(turnCardCfg.dismissDelaySeconds) || 2.5, 0, 15) * 1000);
        const turnDistMeters = (hn && typeof hn.turnDistMeters === 'number' && isFinite(hn.turnDistMeters)) ? hn.turnDistMeters : null;
        // NavTracker.snapshot() stores the maneuver object in `hn.show` (`hn.guide` is the provider string like 'CAR_PLAY').
        const rawGuideObj = (routeOn && hn && hn.show && typeof hn.show === 'object') ? hn.show : null;
        let activeGuide = rawGuideObj;
        if (rawGuideObj && turnDistMeters !== null && turnDistMeters >= 0) {
            const existingM = metres(rawGuideObj);
            if (!rawGuideObj.dist || (existingM !== null && Math.abs(existingM - turnDistMeters) >= 20 && turnDistMeters < 1000)) {
                let dTxt;
                let uTxt;
                if (units && units.distUnit === 'mi') {
                    const ft = Math.round(turnDistMeters * 3.28084);
                    if (ft >= 528) {
                        const mi = turnDistMeters / 1609.344;
                        dTxt = mi >= 10 ? mi.toFixed(0) : mi.toFixed(1);
                        uTxt = 'mi';
                    } else {
                        dTxt = String(Math.max(10, Math.round(ft / 10) * 10));
                        uTxt = 'ft';
                    }
                } else if (turnDistMeters >= 1000) {
                    const km = turnDistMeters / 1000;
                    dTxt = km >= 10 ? km.toFixed(0) : km.toFixed(1);
                    uTxt = 'km';
                } else {
                    dTxt = String(Math.max(10, Math.round(turnDistMeters / 10) * 10));
                    uTxt = 'm';
                }
                activeGuide = Object.assign({}, rawGuideObj, { dist: dTxt, unit: uTxt });
            }
        }
        // A phone can keep sending guidance while the vehicle has no map.
        // A live host can stand in for missing status, never for explicit idle.
        const mapLive = rawMapMode === 'fullview_dials'
            ? fullviewMapLive
            : (wazeStatusPresent ? wazeOn : (!this._hadWazeStatus && (!this.cr || this.hostingState === 'live')));
        // Cover brief missing status / host handovers only while driving.
        // Explicit idle, power-off, mode changes and route end revoke the hold.
        const drivingRoute = routeOn && t.speedKmh > 1 && !t.huPowerOff && !t.carLocked && !phoneCallYield;
        if (!drivingRoute || (wazeStatusPresent && !wazeOn) || this._mapHoldMode !== rawMapMode) this._mapHoldUntil = 0;
        this._mapHoldMode = rawMapMode;
        if (drivingRoute && mapLive && wazeOn) this._mapHoldUntil = now + 2000;
        const mapHeld = Boolean(!mapLive && drivingRoute && now < this._mapHoldUntil);
        const mapVisible = !t.huPowerOff && !t.carLocked && (mapLive || mapHeld);
        // In center mode 0x203 is independent of the locked 0x100 map.
        // Require a live maneuver and movement, never a parked stale route.
        const independentPanel = Boolean(isCenterPanelMode && drivingRoute && activeGuide &&
            wazeStatusPresent && this.wazeStatus.state === 'starting' && this.wazeStatus.target === 'map' &&
            /slot locked/i.test(this.wazeStatus.reason));
        const allowPanelNav = panelAllowed && (mapVisible || independentPanel);
        const allowNativeMapNav = Boolean(mapVisible && !panelAllowed && wantCluster && isPureNativeMode && !phoneCallYield);
        const allowClusterNavCards = Boolean(allowPanelNav || allowNativeMapNav);
        let turnCardGuide = null;
        if (!routeOn || !clusterTurnCardEnabled || !allowClusterNavCards) {
            this._turnCardHold = null;
        } else if (activeGuide && (turnAlwaysOn || (turnDistMeters !== null && turnDistMeters <= turnTriggerM))) {
            this._turnCardHold = { untilMs: now + turnHoldMs, guide: activeGuide };
            turnCardGuide = activeGuide;
        } else if (this._turnCardHold && now < this._turnCardHold.untilMs) {
            turnCardGuide = activeGuide || this._turnCardHold.guide;
        } else {
            this._turnCardHold = null;
        }

        const showClusterSpeed = Boolean(panelAllowed && clusterSpeedEnabled);
        const showPanelTurnCard = Boolean(allowPanelNav && clusterTurnCardEnabled && turnCardGuide);
        const clusterEtaObj = (routeOn && hn && hn.eta && (hn.eta.text || typeof hn.eta.remainMeters === 'number')) ? hn.eta : null;
        const showPanelEtaPill = Boolean(allowPanelNav && clusterEtaEnabled && clusterEtaObj);
        const showNativeMapTurnCard = Boolean(allowNativeMapNav && clusterTurnCardEnabled && turnCardGuide);
        const showNativeMapEtaPill = Boolean(allowNativeMapNav && clusterEtaEnabled && clusterEtaObj);
        const showClusterTurnCard = Boolean(showPanelTurnCard || showNativeMapTurnCard);
        const showClusterEtaPill = Boolean(showPanelEtaPill || showNativeMapEtaPill);
        const showHudMain = Boolean(
            showHud && hudShowVitals && (
                hudLine1 !== 'off' ||
                hudLine2 !== 'off' ||
                hudLine3 !== 'off' ||
                Boolean(activeAlert && (activeAlert.hudText || activeAlert.label))
            )
        );

        this.lastSummary = {
            hero, heroCol, heroUnitCol, subText, subCol, subBolt, inNormalD, dGearText,
            isParked, isCharging, showBrakeRail, brakeHold,
            belowSpeedLine1, belowSpeedLine2, showBelowSpeed,
            iceChargeActive, iceChargeKw, iceChargeLit,
            panelAllowed, phoneCallYield, hudCallYield, sportPaused, mClusterMode, mPanelYield,
            mLayoutMode, mClusterSportPolicy,
            driveModeRaw: t.driveModeRaw !== undefined ? t.driveModeRaw : null,
            slot0x220Status: this.slot0x220Status !== undefined ? this.slot0x220Status : null,
            uploadKB: Math.round(this.bytesSent / 1024),
            layerKB: this._layerKBSummary(),
            marqueeStats: Object.assign({}, this.marqueeStats, { gpu: Boolean(this.mediaMarqueeGpuActive) }),
            imageStats: this.cr && this.cr.imageStats,
            laneGrid,
            showHud, showHudMain, showOwnHudNav, showHudRoad, showHudHeadway, hudHeadwayMode,
            showHvSocGauge, showCabinTemp,
            showClusterSpeed, showClusterTurnCard, showClusterEtaPill, showNativeMapTurnCard, showNativeMapEtaPill,
            mapVisible, mapHeld, independentPanel, mapSlotLocked: this.mapSlotLocked,
            turnCardReason: showClusterTurnCard ? 'shown' : !routeOn ? 'no_route' :
                !clusterTurnCardEnabled ? 'disabled' : !mapVisible ? 'no_map' :
                !allowClusterNavCards ? 'panel_unavailable' : !activeGuide ? 'no_guide' : 'distance',
            nativeMapZoomPct: this.nativeMapZoomPct, turnDistMeters,
            hostModeActive: this.hostModeActive,
            userMapMode: this.userMapMode,
            isNativeMapMode,
            isPureNativeMode,
            isCenterPanelMode,
            isOuterOnlyMode,
            nativePanelReleased,
            standbyRescue: this.standbyRescue,
            crHostLayers: this.crHostLayers,
            crHostMask: this.crHostMask,
            crRenderState: this.crRenderState,
            bezelMaskMode: this.bezelMaskMode,
            clusterProfile: rawClusterProfile,
            mapFeatherPx: this.mapFeatherPx || 52,
            hostingState: this.hostingState,
            hostingReason: this.hostingReason,
            mapHostedInto: this.mapHostedInto,
            wazeStatus: this.wazeStatus,
            wocHudOverlay, wocHudCoexist, wocHudCompat, hudMapMode, hudMapSize, hudMapFilterMode,
            wocHudTargetRect: wantWocHud ? wocHudPreset : null,
            hudYieldedToNav, hudYieldReason, hudNativeLaneStyle, showHudNativeLane,
            showFallbackMap: showMapOverlay, showMapOverlay, clusterSlotMode,
            rightWidgetMode, rightWidgetPage,
            rightBcJunctionActive: rightWidgetPage === 'junction3d',
            coverRejected, hudCidJuncActive: showHudCidJunc,
            hudCarplayJuncActive: wantCarplayHudJunc,
            hudCidLaneActive: showHudCidLane,
            hudLaneSource: showHudNativeLane ? 'native_layer' : showHudCidLane ? 'cid' : 'none',
            oemAmapLaneActive,
            hudLayoutProfile,
            hudCalibActive,
            hudReplayActive,
            hudPauseInSport,
            activeAlert, alertDismissed: this._alertDismissed, fontSource: getFontSource(),
            brakeMode, brakeLit, frictionG: fg, brakeBar: t.brakeBar,
            cornerLeftMode, cornerRightMode,
            hudLine1, hudLine2, hudLine3,
        };

        // Keep preview data local to the selected widget. No fake navigation
        // or gear information may reach the telemetry, injector or fast paths.
        const preview = enabled && t.speedKmh === 0 && !t.carLocked && !t.huPowerOff &&
            !activeAlert && !hudPopup && !phoneCallYield && !hudCallYield && !t.callActive &&
            !t.callHoldActive && !hudCalibActive && !hudReplayActive ? model.layoutTarget : null;
        const previewTurn = preview === 'turn_card' || preview === 'turn_card_text';
        const previewGear = preview === 'gear_d' && !isBevCar;
        const previewMap = !panelAllowed && isPureNativeMode && wantCluster;
        const parkLift = t.stage === 'P' && !preview && s.etaPillNudgeY === 20 &&
            s.clusterCidLaneNudgeY === 20 && !(layoutState.customKeys && layoutState.customKeys.eta_pill) ? 20 : 0;
        const samples = preview ? [] : null;
        const mark = (target, rect, kind, live) => samples.push({ target, rect, kind, live });

        // 1. CLUSTER PANEL LAYERS (slot 0x203)
        if (panelAllowed) {
            // 1a. Zone 1: Below Speed Indicator (392..606, 445..529; clear gap under speed & above traffic light sign)
            if (belowSpeedLine1 === 'odometer') {
                const odo = formatOdometer(t.odoKm, units);
                hero = { value: odo.value, unit: odo.unit, bolt: false };
                heroCol = COL.white;
                heroUnitCol = COL.softBlue;
            }
            if (belowSpeedLine2 === 'odometer') {
                const odo = formatOdometer(t.odoKm, units);
                subText = odo.text;
                subBolt = false;
                subCol = COL.softBlue;
            }
            if (showBelowSpeed) {
                const bsRect = resolveWidgetRect(layoutState, 'below_speed', BELOW_SPEED_BASE, cx, cy, {
                    minX: 387, maxX: 412, minY: 433, maxY: 452,
                });
                const bsSm = this._smoothBelowSpeed(hero, subText, belowSpeedLine1, belowSpeedLine2, now);
                const bsHero = bsSm.hero;
                const bsSub = bsSm.subText;
                const reserveGear = gearDisplay === 'below_speed' && !useStandaloneGearBadge;
                const canGpuBs = Boolean(
                    belowSpeedPlate === 'none' &&
                    !(bsHero && bsHero.bolt) &&
                    !subBolt &&
                    !reserveGear &&
                    (!showBsLine1 || (bsHero && isGpuAsciiText(String(bsHero.value || '')) && (!bsHero.unit || isGpuAsciiText(String(bsHero.unit))))) &&
                    (!showBsLine2 || !bsSub || isGpuAsciiText(String(bsSub)))
                );
                let gpuBsOk = false;
                if (canGpuBs && this._canUseGpuText()) {
                    let l1Ok = true;
                    let uOk = true;
                    let l2Ok = true;
                    if (showBsLine1 && bsHero) {
                        l1Ok = this._syncGpuText('below_speed_hero', {
                            target: 'panel', family: 'num', size: 44,
                            rect: { x: bsRect.x, y: bsRect.y + 2, w: 108, h: 48 },
                            baselineY: bsRect.y + 43,
                            text: String(bsHero.value || ''), align: 'right',
                            color: this._rgbaNormOf(heroCol), z: 12, max: 10,
                        });
                        if (bsHero.unit) {
                            uOk = this._syncGpuText('below_speed_unit', {
                                target: 'panel', family: 'bold', size: 22,
                                rect: { x: bsRect.x + 114, y: bsRect.y + 18, w: Math.max(40, bsRect.w - 116), h: 28 },
                                baselineY: bsRect.y + 39,
                                text: String(bsHero.unit), align: 'left',
                                color: this._rgbaNormOf(heroUnitCol || COL.softBlue), z: 12, max: 14,
                            });
                        } else {
                            this._hideGpuText('below_speed_unit');
                        }
                    } else {
                        this._hideGpuText('below_speed_hero');
                        this._hideGpuText('below_speed_unit');
                    }
                    if (showBsLine2 && bsSub) {
                        l2Ok = this._syncGpuText('below_speed_sub', {
                            target: 'panel', family: 'bold', size: 22,
                            rect: { x: bsRect.x + 4, y: bsRect.y + (showBsLine1 ? 52 : 20), w: bsRect.w - 8, h: 28 },
                            baselineY: bsRect.y + (showBsLine1 ? 75 : 44),
                            text: String(bsSub), align: 'center',
                            color: this._rgbaNormOf(subCol), z: 12, max: 20,
                        });
                    } else {
                        this._hideGpuText('below_speed_sub');
                    }
                    gpuBsOk = Boolean(l1Ok && uOk && l2Ok);
                }
                if (gpuBsOk) {
                    if (this.layers.below_speed) this._setVisible('below_speed', false);
                } else {
                    this._hideGpuText('below_speed_hero');
                    this._hideGpuText('below_speed_unit');
                    this._hideGpuText('below_speed_sub');
                    const lBs = this._ensureOrLocal('below_speed', Object.assign({ target: 'panel', visible: true, z: 12 }, bsRect));
                    this._paintBelowSpeed(lBs.cv, bsHero, heroCol, heroUnitCol, bsSub, subCol, subBolt, bsGearStr, reserveGear, 108, showBsLine1, showBsLine2, belowSpeedPlate);
                    this._setVisible('below_speed', true);
                    this._upload('below_speed');
                }
            } else {
                this._hideGpuText('below_speed_hero');
                this._hideGpuText('below_speed_unit');
                this._hideGpuText('below_speed_sub');
                this._setVisible('below_speed', false);
            }

            // 1a2. Motorsport Digital Speed Overlay (334..630, 318..426 by default; OEM-style right unit + GPU text layer)
            if (showClusterSpeed || (preview === 'speed_overlay')) {
                const spNx = clamp(Number(s.speedOverlayNudgeX) || 0, -300, 960);
                const spNy = clamp(Number(s.speedOverlayNudgeY) || 0, -300, 220);
                const spCustom = Boolean(layoutState && layoutState.customKeys && layoutState.customKeys.speed);
                const spW = Math.round(SPEED_BASE.w * speedScale);
                const spH = Math.round(SPEED_BASE.h * speedScale);
                const spScaledBase = {
                    x: (SPEED_BASE.x + Math.round(SPEED_BASE.w / 2)) - Math.round(spW / 2),
                    y: (SPEED_BASE.y + Math.round(SPEED_BASE.h / 2)) - Math.round(spH / 2),
                    w: spW,
                    h: spH,
                };
                const spRect = resolveWidgetRect(layoutState, 'speed', spCustom ? SPEED_BASE : spScaledBase, cx + spNx, cy + spNy, {
                    minX: 140, maxX: 1780 - spScaledBase.w, minY: 40, maxY: 580 - spScaledBase.h,
                });
                if (mClusterMode && spRect.y + spRect.h > M_SAFE_BOTTOM) {
                    spRect.y = Math.max(40, M_SAFE_BOTTOM - spRect.h);
                }
                const spdFmt = formatSpeed(t.speedKmh, units, s.speedDisplayOffset);
                const spCfg = layoutState.widgets.speed || SPEED_BASE;
                const showSpdUnit = spCfg.showUnit !== false;
                const effFontSz = spCustom ? (spCfg.fontSize || 84) : clamp(Math.round((spCfg.fontSize || 84) * speedScale), 48, 112);
                if (preview === 'speed_overlay') mark('panel', spRect, 'speed', showClusterSpeed);
                if (showClusterSpeed) {
                    const plateOnSpd = speedPlate !== 'none' && speedPlate !== 'outline_only';
                    const unitStrSpd = (showSpdUnit && spdFmt.unit) ? String(spdFmt.unit) : '';
                    const unitSzSpd = clamp(Math.round(effFontSz * 0.29), 18, 30);
                    const padXSpd = plateOnSpd ? 16 : 10;
                    const gapSpd = Math.max(8, Math.round(effFontSz * 0.11));
                    const tmpCv = (this.layers.speed && this.layers.speed.cv) || new Canvas(16, 16);
                    const unitWSpd = unitStrSpd ? Math.ceil(tmpCv.textWidth(unitStrSpd, unitSzSpd, { font: 'bold' })) : 0;
                    const digitRightX = unitStrSpd ? Math.max(48, spRect.w - padXSpd - unitWSpd - gapSpd) : spRect.w;
                    const digitAlignSpd = unitStrSpd ? 'right' : 'center';
                    const digitY = Math.round(spRect.h * 0.77);
                    const gpuTextOn = this._syncSpeedGpu(spRect, spdFmt.value, effFontSz, speedFontStyle, digitY, digitAlignSpd, digitRightX);

                    if (gpuTextOn) {
                        if (speedPlate !== 'none' || showSpdUnit) {
                            const lSpd = this._ensureOrLocal('speed', Object.assign({ target: 'panel', visible: true, z: 11 }, spRect));
                            const spKey = ['GPU', spdFmt.unit, effFontSz, speedFontStyle, showSpdUnit ? 1 : 0, speedPlate, spRect.w, spRect.h].join('|');
                            if (spKey !== lSpd._renderedKey || (this.cr && !lSpd.prevBuf)) {
                                this._paintClusterSpeed(lSpd.cv, spdFmt, showSpdUnit, effFontSz, speedPlate, speedFontStyle, true);
                                lSpd._renderedKey = spKey;
                            }
                            this._setVisible('speed', true);
                            this._upload('speed');
                        } else {
                            this._setVisible('speed', false);
                        }
                    } else {
                        this._setSpeedGpuVisible(false);
                        const lSpd = this._ensureOrLocal('speed', Object.assign({ target: 'panel', visible: true, z: 12 }, spRect));
                        const spKey = [spdFmt.value, spdFmt.unit, effFontSz, speedFontStyle, showSpdUnit ? 1 : 0, speedPlate, spRect.w, spRect.h].join('|');
                        if (spKey !== lSpd._renderedKey || (this.cr && !lSpd.prevBuf)) {
                            this._paintClusterSpeed(lSpd.cv, spdFmt, showSpdUnit, effFontSz, speedPlate, speedFontStyle, false);
                            lSpd._renderedKey = spKey;
                        }
                        this._setVisible('speed', true);
                        this._upload('speed');
                    }
                    this._lastSpeedCtx = {
                        show: true,
                        spRect,
                        showUnit: showSpdUnit,
                        effFontSz,
                        speedPlate,
                        speedFontStyle,
                        gpuTextOn,
                        valStr: spdFmt.value,
                    };
                }
            }
            if (!showClusterSpeed) {
                this._setVisible('speed', false);
                this._setSpeedGpuVisible(false);
                if (this._lastSpeedCtx) this._lastSpeedCtx.show = false;
            }
            this.lastSummary.speedGpuText = Boolean(this._speedGpu && this._speedGpu.visible);

            // 1a3. Top-Center 5AU Pocket iOS Turn Card (strictly inside top black bar y=12..96 or y=12..106 covering ///M; never overlaps map y>=108)
            const laneDisplayPos = (s.laneDisplayPosition === 'in_turn_card') ? 'in_turn_card' : 'above_eta';
            const bridgeHasLaneImg = Boolean(showPanelTurnCard && turnCardGuide && typeof turnCardGuide.lanePng === 'string' && turnCardGuide.lanePng.length >= 24);
            const showLaneInTurnCard = Boolean(bridgeHasLaneImg && laneDisplayPos === 'in_turn_card');
            const showBridgeLaneAboveEta = Boolean(bridgeHasLaneImg && laneDisplayPos === 'above_eta');
            const tcGuideEff = (turnCardGuide && !showLaneInTurnCard && turnCardGuide.lanePng)
                ? Object.assign({}, turnCardGuide, { lanePng: '', laneHash: '' })
                : turnCardGuide;
            if (showPanelTurnCard || previewTurn) {
                const tcNx = clamp(Number(s.turnCardNudgeX) || 0, -520, 520);
                const tcNy = clamp(Number(s.turnCardNudgeY) || 0, -12, 500);
                const tcCustom = Boolean(layoutState && layoutState.customKeys && layoutState.customKeys.guidance_turn_card);
                const isBlackbarClean = turnCardPlate === 'blackbar_clean';
                const hideStockMBadge = Boolean(!isBlackbarClean && ((turnCardGuide && turnCardGuide.src === 'bridge' && turnCardPlate !== 'none' && turnCardPlate !== 'outline_only') || turnCardPlate === 'glass_solid'));
                const effTurnPlate = isBlackbarClean
                    ? 'blackbar_clean'
                    : (hideStockMBadge
                        ? (turnCardPlate === 'glass_frost' ? 'frost_solid' : 'glass_solid')
                        : turnCardPlate);
                // Keep width strictly inside top black recess (<=454px with inline lanes, <=380px clean frameless, <=400px standard)
                const baseCardW = showLaneInTurnCard ? Math.min(454, Math.max(TURN_CARD_BASE.w, 454)) : (isBlackbarClean ? 380 : TURN_CARD_BASE.w);
                const baseCardH = (hideStockMBadge || isBlackbarClean) ? 94 : TURN_CARD_BASE.h;
                const tcW = Math.round(baseCardW * turnCardScale);
                const tcH = Math.round(baseCardH * turnCardScale);
                const tcScaledBase = {
                    x: 960 - Math.round(tcW / 2),
                    y: TURN_CARD_BASE.y,
                    w: tcW,
                    h: tcH,
                };
                const tcRect = resolveWidgetRect(layoutState, 'guidance_turn_card', tcCustom ? TURN_CARD_BASE : tcScaledBase, cx + tcNx, cy + tcNy, {
                    minX: 220, maxX: 1740 - tcScaledBase.w, minY: 0, maxY: 540,
                });
                if (previewTurn) mark('panel', tcRect, 'turn', showPanelTurnCard);
                if (showPanelTurnCard) {
                    const lTc = this._ensureOrLocal('guidance_turn_card', Object.assign({ target: 'panel', visible: true, z: 15 }, tcRect));
                    const tk = [
                        hudNavKey(tcGuideEff),
                        (tcGuideEff && tcGuideEff.iconHash) || '',
                        (tcGuideEff && tcGuideEff.laneHash) || '',
                        effTurnPlate, hideStockMBadge ? 1 : 0, laneDisplayPos, turnCardAlign, turnCardTextOffsetX, tcRect.w + 'x' + tcRect.h, getLanguage()
                    ].join('|');
                    if (tk !== lTc._renderedKey || (this.cr && !lTc.prevBuf)) {
                        this._paintClusterTurnCard(lTc.cv, tcGuideEff, units, effTurnPlate, turnCardScale, turnCardAlign, turnCardTextOffsetX);
                        lTc._renderedKey = tk;
                    }
                    this._setVisible('guidance_turn_card', true);
                    this._upload('guidance_turn_card');
                }
            }
            if (!showPanelTurnCard) {
                this._setVisible('guidance_turn_card', false);
            }

            // Helper: enforce M-cluster hard keep-out gate (y + h <= 644) on any panel rectangle.
            const clampPanelM = (rect, minY) => {
                if (!mClusterMode || !rect) return rect;
                const floorY = typeof minY === 'number' ? minY : 30;
                if (rect.y + rect.h > M_SAFE_BOTTOM) {
                    rect.y = Math.max(floorY, M_SAFE_BOTTOM - rect.h);
                }
                return rect;
            };

            // Pre-compute linked lower center group (eta_pill + cluster_cid_lane) so M-mode lifts them together
            // preserving >= 10px gap (preventing overlap on +20 nudge / center_panel configs).
            // When laneDisplayPosition === 'above_eta' and bridge sends lanePng, display it right above the ETA capsule!
            const showClusterLane = Boolean(
                showBridgeLaneAboveEta ||
                (!showLaneInTurnCard && s.amapLaneOutput !== 'off' && cidLaneMode === 'both' && !lanesOn && !nativeLaneLocked && !oemAmapLaneActive && cidLaneObj)
            );
            const wantEtaLayout = Boolean(showPanelEtaPill || preview === 'eta_pill');
            const wantLaneLayout = Boolean(showClusterLane || (preview === 'cluster_cid_lane' && !oemAmapLaneActive && !lanesOn));
            let resolvedEpRect = null;
            let resolvedClRect = null;
            let showPanelEtaEff = showPanelEtaPill;
            if (wantEtaLayout) {
                const epNx = clamp(Number(s.etaPillNudgeX) || 0, -520, 520);
                const epNy = clamp(Number(s.etaPillNudgeY) || 0, -560, 60) - parkLift;
                const epCustom = Boolean(layoutState && layoutState.customKeys && layoutState.customKeys.eta_pill);
                const epW = Math.round(ETA_PILL_BASE.w * etaPillScale);
                const epH = Math.round(ETA_PILL_BASE.h * etaPillScale);
                const epScaledBase = {
                    x: 960 - Math.round(epW / 2),
                    y: ETA_PILL_BASE.y - Math.round((epH - ETA_PILL_BASE.h) / 2),
                    w: epW,
                    h: epH,
                };
                resolvedEpRect = resolveWidgetRect(layoutState, 'eta_pill', epCustom ? ETA_PILL_BASE : epScaledBase, cx + epNx, cy + epNy, {
                    minX: 220, maxX: 1740 - epScaledBase.w, minY: 60, maxY: 716 - epScaledBase.h,
                });
                if (autoSafeBottom) {
                    if (resolvedEpRect.y + resolvedEpRect.h > 642 && resolvedEpRect.x + resolvedEpRect.w > 1258) {
                        resolvedEpRect.x = Math.max(220, 1258 - resolvedEpRect.w);
                    }
                } else if (resolvedEpRect.y + resolvedEpRect.h > 646 && resolvedEpRect.x + resolvedEpRect.w > 1378) {
                    resolvedEpRect.x = Math.max(220, 1378 - resolvedEpRect.w);
                }
            }
            if (wantLaneLayout) {
                const clNx = clamp(Number(s.clusterCidLaneNudgeX) || 0, -520, 520);
                const clNy = clamp(Number(s.clusterCidLaneNudgeY) || 0, -500, 120) - parkLift;
                const clW = Math.round(CLUSTER_CID_LANE_BASE.w * clusterCidLaneScale);
                const clH = Math.round(CLUSTER_CID_LANE_BASE.h * clusterCidLaneScale);
                resolvedClRect = {
                    x: clamp(960 - Math.round(clW / 2) + cx + clNx, 220, 1740 - clW),
                    y: clamp(CLUSTER_CID_LANE_BASE.y - Math.round((clH - CLUSTER_CID_LANE_BASE.h) / 2) + cy + clNy, 30, 716 - clH),
                    w: clW,
                    h: clH,
                };
                if (autoSafeBottom) {
                    if (resolvedClRect.y + resolvedClRect.h > 642 && resolvedClRect.x + resolvedClRect.w > 1258) {
                        resolvedClRect.y = Math.max(30, 642 - clH);
                    }
                } else if (resolvedClRect.y + resolvedClRect.h > 646 && resolvedClRect.x + resolvedClRect.w > 1378) {
                    resolvedClRect.y = Math.max(30, 646 - clH);
                }
            }
            if (mClusterMode) {
                let mGroupMinY = 60;
                const lTcCur = showPanelTurnCard ? this.layers.guidance_turn_card : null;
                if (lTcCur && lTcCur.visible && resolvedClRect) {
                    const tcOv = resolvedClRect.x < (lTcCur.rect.x + lTcCur.rect.w) &&
                        (resolvedClRect.x + resolvedClRect.w) > lTcCur.rect.x;
                    if (tcOv) mGroupMinY = Math.max(mGroupMinY, lTcCur.rect.y + lTcCur.rect.h + 8);
                }
                if (resolvedEpRect && resolvedEpRect.y + resolvedEpRect.h > M_SAFE_BOTTOM) {
                    resolvedEpRect.y = Math.max(mGroupMinY, M_SAFE_BOTTOM - resolvedEpRect.h);
                }
                if (resolvedClRect && resolvedClRect.y + resolvedClRect.h > M_SAFE_BOTTOM) {
                    resolvedClRect.y = Math.max(mGroupMinY, M_SAFE_BOTTOM - resolvedClRect.h);
                }
                if (resolvedEpRect && resolvedClRect) {
                    const horizOverlap = resolvedClRect.x < (resolvedEpRect.x + resolvedEpRect.w) &&
                        (resolvedClRect.x + resolvedClRect.w) > resolvedEpRect.x;
                    if (horizOverlap && resolvedClRect.y + resolvedClRect.h + 10 > resolvedEpRect.y) {
                        const liftedLaneY = resolvedEpRect.y - 10 - resolvedClRect.h;
                        if (liftedLaneY >= mGroupMinY) {
                            resolvedClRect.y = liftedLaneY;
                        } else {
                            // Extreme scale collision: prioritize lane bar and hide lower-priority ETA pill.
                            resolvedClRect.y = Math.max(mGroupMinY, Math.min(resolvedClRect.y, M_SAFE_BOTTOM - resolvedClRect.h));
                            showPanelEtaEff = false;
                        }
                    }
                }
                if (resolvedEpRect && resolvedEpRect.y + resolvedEpRect.h > M_SAFE_BOTTOM) {
                    showPanelEtaEff = false;
                }
            }

            // 1a5. Bottom-Center iOS Arrival ETA Capsule (760..1160, 648..694 by default; scalable with GEAR_WIN guard)
            if ((showPanelEtaEff || preview === 'eta_pill') && resolvedEpRect) {
                const epRect = resolvedEpRect;
                if (preview === 'eta_pill') mark('panel', epRect, 'eta', showPanelEtaEff);
                if (showPanelEtaEff) {
                    const lEp = this._ensureOrLocal('eta_pill', Object.assign({ target: 'panel', visible: true, z: 14 }, epRect));
                    const remMinKey = typeof clusterEtaObj.remainSec === 'number' ? Math.round(clusterEtaObj.remainSec / 60) : -1;
                    const remKmKey = typeof clusterEtaObj.remainMeters === 'number' ? Math.round(clusterEtaObj.remainMeters / 100) : -1;
                    const epKey = [clusterEtaObj.text || '', remMinKey, remKmKey, units.distUnit, etaPillPlate, epRect.w, epRect.h, getLanguage()].join('|');
                    if (epKey !== lEp._renderedKey || (this.cr && !lEp.prevBuf)) {
                        this._paintClusterEtaPill(lEp.cv, clusterEtaObj, units, etaPillPlate, etaPillScale);
                        lEp._renderedKey = epKey;
                    }
                    this._setVisible('eta_pill', true);
                    this._upload('eta_pill');
                }
            }
            if (!showPanelEtaEff) {
                this._setVisible('eta_pill', false);
            }

            // 1b. Zone 2: Shift Position — freely movable gear_badge in below_speed mode, or GEAR_WIN-safe next_to_d
            const showGearDigit = !autoSafeBottom && gearDisplay === 'next_to_d' && inNormalD;
            if (showGearDigit || (previewGear && gearDisplay === 'next_to_d')) {
                const gdNx = clamp(gearNudgeX, 0, 240);
                const gdNy = clamp(gearNudgeY, -160, 20);
                const gdRect = resolveWidgetRect(layoutState, 'gear_d', GEAR_D_BASE, cx + gdNx, cy + gdNy, {
                    minX: 1461,
                    maxX: gdNx > 0 ? 1700 : 1464,
                    minY: gdNy !== 0 ? 490 : 648,
                    maxY: gdNy !== 0 ? 670 : 654,
                });
                gdRect.x = Math.max(1461, gdRect.x);
                if (gdRect.y + gdRect.h > 720) gdRect.h = Math.max(48, 720 - gdRect.y);
                if (previewGear && gearDisplay === 'next_to_d') mark('panel', gdRect, 'digit', showGearDigit);
                if (showGearDigit) {
                    const gStr = String(Math.round(t.gear));
                    const gpuGdOk = this._syncGpuText('gear_d', {
                        target: 'panel', family: 'bold', size: 38,
                        rect: { x: gdRect.x, y: gdRect.y, w: gdRect.w, h: Math.min(gdRect.h, 44) },
                        baselineY: gdRect.y + 46,
                        noDescenders: true,
                        text: gStr, align: 'left',
                        color: [1, 1, 1, 1], z: 14, max: 4,
                    });
                    if (gpuGdOk) {
                        if (this.layers.gear_d) this._setVisible('gear_d', false);
                    } else {
                        const lGd = this._ensureOrLocal('gear_d', Object.assign({ target: 'panel', visible: true, z: 14 }, gdRect));
                        this._paintGearNextToD(lGd.cv, gStr);
                        this._setVisible('gear_d', true);
                        this._upload('gear_d');
                    }
                }
            }
            if (!showGearDigit) {
                this._hideGpuText('gear_d');
                this._setVisible('gear_d', false);
            }

            if (useStandaloneGearBadge || (previewGear && gearDisplay !== 'next_to_d')) {
                const gbNx = clamp(gearNudgeX, -300, 1220);
                const gbNy = clamp(gearNudgeY, -360, 230);
                const gbRect = resolveWidgetRect(layoutState, 'gear_badge', GEAR_BADGE_BASE, cx + gbNx, cy + gbNy, {
                    minX: 140, maxX: 1760 - GEAR_BADGE_BASE.w, minY: 40, maxY: 710 - GEAR_BADGE_BASE.h,
                });
                // Never allow gear badge into KOMBI4 GEAR_WIN (x=1380..1460, y=646..720) or M-cluster bottom-right safe zone
                if (autoSafeBottom) {
                    if (gbRect.y + gbRect.h > 642 && gbRect.x + gbRect.w > 1258) {
                        gbRect.y = 642 - gbRect.h;
                    }
                } else if (gbRect.y + gbRect.h > 646 && gbRect.x < 1461 && gbRect.x + gbRect.w > 1378) {
                    if (gbRect.x + Math.round(gbRect.w / 2) >= 1418) {
                        gbRect.x = 1461;
                    } else {
                        gbRect.y = 646 - gbRect.h;
                    }
                }
                if (mClusterMode) clampPanelM(gbRect, 40);
                if (previewGear && gearDisplay !== 'next_to_d') mark('panel', gbRect, 'gear', useStandaloneGearBadge || Boolean(bsGearStr));
                if (useStandaloneGearBadge) {
                    const gpuGbOk = this._syncGpuText('gear_badge', {
                        target: 'panel', family: 'bold', size: 26,
                        rect: gbRect, baselineY: gbRect.y + 30,
                        text: dGearText, align: 'center',
                        color: [1, 1, 1, 1], z: 14, max: 6,
                    });
                    if (gpuGbOk) {
                        if (this.layers.gear_badge) this._setVisible('gear_badge', false);
                    } else {
                        const lGb = this._ensureOrLocal('gear_badge', Object.assign({ target: 'panel', visible: true, z: 14 }, gbRect));
                        const gbKey = dGearText + '|' + gbRect.w + 'x' + gbRect.h;
                        if (gbKey !== lGb._renderedKey || (this.cr && !lGb.prevBuf)) {
                            lGb.cv.clear(COL.clear);
                            drawTextBoldShadow(lGb.cv, dGearText, Math.round(lGb.cv.w / 2), 30, 26, COL.white, { font: 'bold', align: 'center' });
                            lGb._renderedKey = gbKey;
                        }
                        this._setVisible('gear_badge', true);
                        this._upload('gear_badge');
                    }
                }
            }
            if (!useStandaloneGearBadge) {
                this._hideGpuText('gear_badge');
                this._setVisible('gear_badge', false);
            }

            // 1b2. Stacked 'CABIN' Interior Temperature (HVAC-mode colored):
            //   - ICE cars: x=1712..1763 (empty black pocket right of stock ambient +14.5°C [1510..1674] & left of 12V [1816+])
            //   - Metric / autoSafeBottom PHEV / BEV cars: x=1170..1221 (left of COMFORT [1230+], clear of ETA pill, +14.5°C & EV_RANGE)
            //   - US PHEV cars: x=1488..1539 (between gear_d [1461..1487] and shorter stock +57°F [1540+])
            if (showCabinTemp) {
                const isMetricTemp = Boolean(units && units.tempUnit === 'C');
                const defaultCabinX = autoSafeBottom
                    ? ((isPhevCar || isBevCar) ? 1170 : 1712)
                    : (!isPhevCar ? 1712 : (isMetricTemp ? 1170 : 1488));
                const cabinCustom = Boolean(layoutState && layoutState.customKeys && layoutState.customKeys.cabin_temp);
                const cabinBase = Object.assign({}, CABIN_TEMP_BASE, { x: defaultCabinX });
                const minCabinX = defaultCabinX === 1488 ? 1487 : defaultCabinX - 12;
                const maxCabinX = defaultCabinX === 1488 ? 1489 : defaultCabinX + 12;
                const ctRect = cabinCustom
                    ? resolveWidgetRect(layoutState, 'cabin_temp', cabinBase, cx, cy, null)
                    : {
                        x: clamp(defaultCabinX + cx, minCabinX, maxCabinX),
                        y: clamp(CABIN_TEMP_BASE.y + cy, 650, 658),
                        w: CABIN_TEMP_BASE.w,
                        h: CABIN_TEMP_BASE.h,
                    };
                if (mClusterMode) clampPanelM(ctRect, 40);
                const lCt = this._ensureOrLocal('cabin_temp', Object.assign({ target: 'panel', visible: true, z: 14 }, ctRect));
                this._paintCabinTemp(lCt.cv, t.cabinTempC, units, t.cabinHvacMode);
                this._setVisible('cabin_temp', true);
                this._upload('cabin_temp');
            } else {
                this._setVisible('cabin_temp', false);
            }

            // 1c. Zone 3: Slim Friction Brake Force Rail (1280..1576, 609..640; hidden in Park; alerts now live in right_widget!)
            const brRect = resolveWidgetRect(layoutState, 'brake_rail', BRAKE_RAIL_BASE, cx, cy, {
                minX: 1276, maxX: 1288, minY: 599, maxY: 617,
            });
            const chgLitVal = (brakeLit === 0 && typeof iceChargeLit === 'number' && iceChargeLit > 0) ? iceChargeLit : 0;
            const showBrakeNum = brakeMode === 'bar_num' && (brakeLit === 0 || !brakeHold);
            const hasBrakeText = Boolean((brakeLit > 0 && showBrakeNum) || (chgLitVal > 0 && showBrakeNum && typeof iceChargeKw === 'number' && isFinite(iceChargeKw)));
            const gpuBrakeOn = Boolean(showBrakeRail && this._syncBrakeGpu({ x: brRect.x + 2, y: brRect.y + 21, w: 292, h: 7 }, brakeLit, chgLitVal));
            if (!gpuBrakeOn) this._hideBrakeGpu();
            let gpuBrakeTextOn = false;
            if (gpuBrakeOn && hasBrakeText) {
                const brTxt = brakeLit > 0
                    ? ((typeof fg === 'number' && isFinite(fg) ? fg.toFixed(2) : '0.00') + 'g')
                    : (Math.round(iceChargeKw) + ' kW');
                const brCol = brakeLit > 0 ? this._rgbaNormOf(COL.amber) : this._rgbaNormOf(COL.cyan);
                gpuBrakeTextOn = this._syncGpuText('brake_rail_num', {
                    target: 'panel', family: 'bold', size: 22,
                    rect: { x: brRect.x + brRect.w - 110, y: brRect.y, w: 108, h: 22 },
                    text: brTxt, align: 'right', color: brCol, z: 14, max: 10,
                });
            } else {
                this._hideGpuText('brake_rail_num');
            }
            const showBrakeImage = Boolean(showBrakeRail && (!gpuBrakeOn || (hasBrakeText && !gpuBrakeTextOn)));
            if (showBrakeImage) {
                const lBr = this._ensureOrLocal('brake_rail', Object.assign({ target: 'panel', visible: true, z: 13 }, brRect));
                if (lBr) {
                    this._paintBrakeRail(
                        lBr.cv, fg, brakeLit, Boolean(t.absActive),
                        showBrakeNum,
                        t.brakeBar, iceChargeKw, iceChargeLit, gpuBrakeOn
                    );
                    this._setVisible('brake_rail', true);
                    this._upload('brake_rail');
                }
            } else if (!gpuBrakeOn) {
                this._ensureOrLocal('brake_rail', Object.assign({ target: 'panel', visible: false, z: 13 }, brRect));
                this._setVisible('brake_rail', false);
            } else if (this.layers.brake_rail) {
                this._setVisible('brake_rail', false);
            }

            // 1d. Zone 4: Bottom-Left Oil + Coolant Temperatures (8..124, 643..709)
            const clRect = clampPanelM(resolveWidgetRect(layoutState, 'corner_left', CORNER_LEFT_BASE, cx, cy, {
                minX: 6, maxX: 9, minY: 643, maxY: 648,
            }), 40);
            const lCl = this._ensureOrLocal('corner_left', Object.assign({ target: 'panel', visible: cornerLeftMode !== 'off', z: 12 }, clRect));
            if (cornerLeftMode !== 'off') {
                this._paintCornerLeft(lCl.cv, t, units, cornerLeftMode, tempThresh, isBevCar);
                this._setVisible('corner_left', true);
                this._upload('corner_left');
            } else {
                this._setVisible('corner_left', false);
            }

            // 1e. Zone 5: Bottom-Right 12V Battery % / Vital (1816..1914, 646..712; separated from battery icon)
            const crRect = clampPanelM(resolveWidgetRect(layoutState, 'corner_right', CORNER_RIGHT_BASE, cx, cy, {
                minX: 1815, maxX: 1820, minY: 644, maxY: 651,
            }), 40);
            let crGpuOn = false;
            if (cornerRightMode !== 'off' && this._canUseGpuText()) {
                const crMetric = formatCornerRightMetric(t, units, cornerRightMode, tempThresh);
                if (crMetric && isGpuAsciiText(crMetric.tag) && isGpuAsciiText(crMetric.valText)) {
                    const valSz = crMetric.valText.length <= 4 ? 22 : (crMetric.valText.length <= 5 ? 18 : 16);
                    const tagSz = 14;
                    const valW = Math.min(crRect.w - 30, Math.max(32, Math.ceil(crMetric.valText.length * valSz * 0.62) + 4));
                    const tagW = Math.max(24, crRect.w - valW - 6);
                    const valOk = this._syncGpuText('corner_right_val', {
                        target: 'panel', family: 'num', size: valSz, singleFont: true,
                        text: crMetric.valText,
                        rect: { x: crRect.x + crRect.w - 3 - valW, y: crRect.y + 34, w: valW, h: 28 },
                        baselineY: crRect.y + 56,
                        align: 'right', color: this._rgbaNormOf(crMetric.col), z: 12, max: 10,
                    });
                    const tagOk = valOk && this._syncGpuText('corner_right_tag', {
                        target: 'panel', family: 'bold', size: tagSz, singleFont: true,
                        text: crMetric.tag,
                        rect: { x: crRect.x + 2, y: crRect.y + 40, w: tagW, h: 22 },
                        baselineY: crRect.y + 55,
                        align: 'right', color: this._rgbaNormOf(COL.tagGray), z: 12, max: 6,
                    });
                    if (valOk && tagOk) {
                        crGpuOn = true;
                        if (this.layers.corner_right) this._setVisible('corner_right', false);
                    } else {
                        this._hideGpuText('corner_right_val');
                        this._hideGpuText('corner_right_tag');
                    }
                } else {
                    this._hideGpuText('corner_right_val');
                    this._hideGpuText('corner_right_tag');
                }
            } else {
                this._hideGpuText('corner_right_val');
                this._hideGpuText('corner_right_tag');
            }
            if (!crGpuOn) {
                if (cornerRightMode !== 'off') {
                    const lCr = this._ensureOrLocal('corner_right', Object.assign({ target: 'panel', visible: true, z: 12 }, crRect));
                    this._ensureLayerCanvas(lCr);
                    this._paintCornerRight(lCr.cv, t, units, cornerRightMode, tempThresh);
                    this._setVisible('corner_right', true);
                    this._upload('corner_right');
                } else if (this.layers.corner_right) {
                    this._setVisible('corner_right', false);
                }
            }

            // 1e2. PHEV HV Battery SoC % Overlay Inside HV Battery Sub-Gauge (1796..1888, 452..508; well above 50 mark)
            if (showHvSocGauge) {
                const hgRect = resolveWidgetRect(layoutState, 'hv_soc_gauge', HV_SOC_GAUGE_BASE, cx, cy, {
                    minX: 1788, maxX: 1804, minY: 446, maxY: 458,
                });
                const lHg = this._ensureOrLocal('hv_soc_gauge', Object.assign({ target: 'panel', visible: true, z: 15 }, hgRect));
                this._paintHvSocGauge(lHg.cv, t.soc);
                this._setVisible('hv_soc_gauge', true);
                this._upload('hv_soc_gauge');
            } else {
                this._setVisible('hv_soc_gauge', false);
            }

            // 1f. Zone 6: Right-Wing Charging / Media / Trip / TPMS Widget
            // Layer split (C058-R1): rw_backdrop (z=10, 134x130 = 68 KB, GPU-upscaled to 536x520)
            // + per-page foreground layers rw_media / rw_trip / rw_tpms (z=11, 432x408 sharing 1 Canvas)
            // + rw_aux (z=11, 536x520 for charging / junction3d / alert views).
            // Hot BC switches become pure `visible_flip` (0 B pixels uploaded).
            if (rightWidgetPage !== 'off') {
                const mOv = (layoutState && layoutState.mCluster) || null;
                const mBracketDx = (mOv && typeof mOv.mBracketOffsetX === 'number') ? mOv.mBracketOffsetX : M_BRACKET_DEFAULT_OFFSET.dx;
                const mBracketDy = (mOv && typeof mOv.mBracketOffsetY === 'number') ? mOv.mBracketOffsetY : M_BRACKET_DEFAULT_OFFSET.dy;
                let rwX = clamp(RIGHT_WIDGET_BASE.x + cx, 1232, 1256);
                let rwY = clamp(RIGHT_WIDGET_BASE.y + cy, 86, 96);
                if (mLayoutMode === 'm_bracket') {
                    rwX = clamp(rwX + mBracketDx, 1200, 1900 - RIGHT_WIDGET_BASE.w);
                    rwY = clamp(rwY + mBracketDy, 60, M_SAFE_BOTTOM - (RW_FG_OY + RW_FG_H));
                }
                const rwRect = {
                    x: rwX,
                    y: rwY,
                    w: RIGHT_WIDGET_BASE.w,
                    h: RIGHT_WIDGET_BASE.h,
                };
                const wingGeom = mLayoutMode === 'm_bracket'
                    ? ((mOv && mOv.mBracketWingGeom) || M_BRACKET_WING_GEOM)
                    : (mLayoutMode === 'm_normal'
                        ? ((mOv && mOv.mNormalWingGeom) || M_NORMAL_WING_GEOM)
                        : DEFAULT_WING_GEOM);
                const wingGeomId = mLayoutMode === 'm_bracket'
                    ? (mOv && mOv.mBracketWingGeom ? ('m_bracket_ov:' + (mOv.mBracketWingGeom._sig || '1')) : 'm_bracket')
                    : (mLayoutMode === 'm_normal'
                        ? (mOv && mOv.mNormalWingGeom ? ('m_normal_ov:' + (mOv.mNormalWingGeom._sig || '1')) : 'm_normal')
                        : 'standard');
                const wingSolidAlpha = mLayoutMode === 'm_bracket' ? 240 : 0;
                const wingArtCx = mLayoutMode === 'm_bracket' ? (rwRect.x + 290) : undefined;
                const wantSolidBracketBg = mLayoutMode === 'm_bracket';
                const targetLayerName = rightWidgetPage === 'media'
                    ? 'rw_media'
                    : (rightWidgetPage === 'trip'
                        ? 'rw_trip'
                        : (rightWidgetPage === 'tpms'
                            ? (rawAlert ? 'rw_aux' : 'rw_tpms')
                            : 'rw_aux'));
                const isAuxLayer = targetLayerName === 'rw_aux';
                const rwFgRect = isAuxLayer
                    ? rwRect
                    : { x: rwRect.x + RW_FG_OX, y: rwRect.y + RW_FG_OY, w: RW_FG_W, h: RW_FG_H };
                const lRw = this._ensureOrLocal(
                    targetLayerName,
                    Object.assign({ target: 'panel', visible: false, z: targetLayerName === 'rw_trip' ? 12 : 11, sharedCanvas: !isAuxLayer }, rwFgRect)
                );
                this._ensureLayerCanvas(lRw);
                const targetChanged = rightWidgetPage !== this._rwTargetPage;
                if (targetChanged) {
                    this._rwSeq++;
                    this._rwTargetPage = rightWidgetPage;
                    this._lastMediaCtx = null;
                    this._marqueeDeferred = null;
                }
                const isRealPageSwitch = rightWidgetPage !== this._rwDeliveredPage;
                if (this.cr && this.cr.blocked && (isRealPageSwitch || this._rwBlockedPending)) {
                    // Coalesce rapid page switches before drawing while socket is backpressured;
                    // existing main-loop render() will deliver only the latest page once unblocked.
                    this._attachCrSockDrain();
                    if (!this._rwBlockedPending) this._rwSawDrainSinceBlock = false;
                    this._rwBlockedPending = true;
                    if (rightWidgetPage !== 'media') {
                        this.mediaMarqueeActive = false;
                        this._marqueeDeferred = null;
                        this._hideMarqueeGpu();
                        this._hideMediaProgGpu();
                        this._hideGpuText('media_remain');
                    }
                    if (rightWidgetPage !== 'trip') {
                        this._hideTripBoomerangGpu();
                    }
                    if (targetChanged) this._recordRwHistory(now, 'coalesced_blocked', { reentrant: this._renderDepth > 1 });
                } else {
                const tRw0 = Date.now();
                let rwUploaded = false;
                let upRes = null;
                let bgBytes = 0;
                let bgCommitOk = true;
                let switchMode = 'first_paint';
                const fgHasResidentPixels = Boolean(lRw._hasPixels && lRw._connEpoch === this._crConnEpoch);

                if (rightWidgetPage === 'junction3d' && bcJuncObj) {
                    this.mediaMarqueeActive = false;
                    this._marqueeDeferred = null;
                    this._hideMarqueeGpu();
                    this._hideGpuText('media_remain');
                    this._clearMediaCaches(true);
                    const rwKey = 'J|' + rwRect.x + ',' + rwRect.y + '|' + (bcJuncObj.hash || '') + '|' + (turnDistMeters || '');
                    const canHotFlip = Boolean(rwKey === this._rwPageKeys[targetLayerName] && fgHasResidentPixels);
                    if (canHotFlip) {
                        rwUploaded = true;
                        switchMode = 'visible_flip';
                    } else {
                        this._paintRightJunction(lRw.cv, bcJuncObj, rwRect.x, rwRect.y, turnDistMeters);
                        upRes = this._upload(targetLayerName, Boolean(!lRw.visible || isRealPageSwitch));
                        rwUploaded = true;
                        if (!this.cr || !upRes || upRes.ok !== false) {
                            this._rwPageKeys[targetLayerName] = rwKey;
                            this.lastRightWidgetKey = rwKey;
                        }
                    }
                    const bgRes = this._syncRwBackdrop(false, null, rwRect);
                    bgBytes = bgRes.bytes;
                    bgCommitOk = bgRes.ok;
                } else if (rightWidgetPage === 'charging') {
                    this.mediaMarqueeActive = false;
                    this._marqueeDeferred = null;
                    this._hideMarqueeGpu();
                    this._hideGpuText('media_remain');
                    this._clearMediaCaches(true);
                    const hvVKey = (typeof t.hvVolts === 'number' && isFinite(t.hvVolts)) ? Math.round(t.hvVolts) : -1;
                    const battTKey = (typeof t.battTempC === 'number' && isFinite(t.battTempC)) ? Math.round(t.battTempC) : -99;
                    const rwKey = 'C|' + getLanguage() + '|' + [
                        chg ? chg.finishTimeText : '--:--',
                        chg ? chg.remainText : '',
                        chg && chg.plugLocked ? 1 : 0,
                        chg && chg.preconActive ? 1 : 0,
                        hvVKey,
                        battTKey,
                        units.tempUnit,
                    ].join('|');
                    const canHotFlip = Boolean(rwKey === this._rwPageKeys[targetLayerName] && fgHasResidentPixels);
                    if (canHotFlip) {
                        rwUploaded = true;
                        switchMode = 'visible_flip';
                    } else {
                        this._paintRightCharging(lRw.cv, chg, t, units);
                        upRes = this._upload(targetLayerName, Boolean(!lRw.visible || isRealPageSwitch));
                        rwUploaded = true;
                        if (!this.cr || !upRes || upRes.ok !== false) {
                            this._rwPageKeys[targetLayerName] = rwKey;
                            this.lastRightWidgetKey = rwKey;
                        }
                    }
                    const bgRes = this._syncRwBackdrop(false, null, rwRect);
                    bgBytes = bgRes.bytes;
                    bgCommitOk = bgRes.ok;
                } else if (rightWidgetPage === 'media') {
                    const hasAlbumLine = Boolean(showMediaAlbum && media && media.active && media.title && media.album);
                    const dispMedia = this._resolveMediaDisplayTitle(media, now);
                    const tElapsed = dispMedia ? Math.max(0, now - (dispMedia.dispSinceMs || dispMedia.titleSinceMs || dispMedia.trackSinceMs || 0)) : 0;
                    const titleMaxW = hasAlbumLine ? 390 : 392;
                    const titleBaseY = hasAlbumLine ? 316 : 324;
                    const titleInfo = (dispMedia && dispMedia.active && dispMedia.title)
                        ? computeTitleMarquee(lRw.cv, dispMedia.title, titleMaxW, hasAlbumLine ? [33, 30, 28] : [38, 35, 32], hasAlbumLine ? 28 : 32, tElapsed)
                        : null;
                    this.mediaMarqueeActive = Boolean(titleInfo && titleInfo.scrolling && dispMedia.playing !== false);
                    const titleRect = {
                        x: rwRect.x + Math.max(0, 220 - Math.round((titleMaxW + 8) / 2)),
                        y: rwRect.y + Math.max(0, titleBaseY - 42),
                        w: titleMaxW + 8,
                        h: MARQUEE_ASSET_H,
                    };
                    const wantGpuMarquee = Boolean(titleInfo && titleInfo.scrolling && this._canUseMarqueeGpu() && (Math.ceil(titleInfo.textW || 0) + 12) <= MARQUEE_ASSET_W);
                    const titleTexKeyPre = titleInfo ? (getLanguage() + '|' + titleInfo.size + '|' + titleInfo.text) : '';
                    const needMarqueeTexUpload = Boolean(!this._marqueeGpu || this._marqueeGpu.titleTexKey !== titleTexKeyPre);
                    const deferMarqueeFrame1 = Boolean(isRealPageSwitch && this._rwDeliveredPage && wantGpuMarquee && needMarqueeTexUpload);
                    const deferHold = Boolean(deferMarqueeFrame1 || (this._marqueeDeferred && (this._isLayerQueued(lRw) || (this.cr && this.cr.blocked))));
                    const useGpuMarquee = Boolean(wantGpuMarquee && !deferHold && this._ensureMarqueeGpu(titleRect));
                    const hasTimedMedia = Boolean(dispMedia && dispMedia.active && dispMedia.title && typeof dispMedia.totalSec === 'number' && dispMedia.totalSec > 0 && typeof dispMedia.elapsedSec === 'number');
                    const progRect = { x: rwRect.x + 42, y: rwRect.y + 424, w: 356, h: 12 };
                    const canProgGpu = Boolean(hasTimedMedia && !this._mediaProgGpuFailed && this._canUseEffectGpu());
                    const canRemainGpu = this._canUseMediaRemainGpu(dispMedia, hasAlbumLine);
                    const subQueuedPre = Boolean(isRealPageSwitch && (this._isLayerQueued(lRw) || (this.cr && this.cr.blocked)));
                    const planGpuProg = Boolean(canProgGpu && !subQueuedPre);
                    const planGpuRemain = Boolean(canRemainGpu && !subQueuedPre);
                    const mKeys = this._buildMediaKeys(dispMedia, rwRect, showMediaBackdrop, isIceCar, hasAlbumLine, titleInfo, useGpuMarquee, planGpuProg, planGpuRemain);

                    const bgSpec = {
                        kind: showMediaBackdrop ? 'media' : 'solid',
                        cover: (dispMedia && dispMedia.active && dispMedia.title) ? dispMedia.cover : null,
                        coverRev: dispMedia ? dispMedia.coverRev : 0,
                        hasMedia: Boolean(dispMedia && dispMedia.active && dispMedia.title),
                        isIce: isIceCar,
                        geom: wingGeom,
                        geomId: wingGeomId,
                        solidBaseAlpha: wingSolidAlpha,
                        artCenterX: wingArtCx,
                    };
                    const bgRes = this._syncRwBackdrop(showMediaBackdrop || wantSolidBracketBg, bgSpec, rwRect);
                    bgBytes = bgRes.bytes;
                    bgCommitOk = bgRes.ok;

                    const canHotFlip = Boolean(mKeys.rwKey === this._rwPageKeys.rw_media && fgHasResidentPixels);
                    if (canHotFlip) {
                        rwUploaded = true;
                        switchMode = 'visible_flip';
                    } else {
                        if (!isRealPageSwitch && lRw.visible && this._rwSharedCvOwner === 'rw_media' &&
                            (!this.cr || lRw.prevBuf) && mKeys.mediaStaticKey === this._lastMediaStaticKey) {
                            const res = this._applyMediaPartial(lRw, dispMedia, titleInfo, mKeys, true, planGpuProg, planGpuRemain);
                            if (res === 'partial' || res === 'skipped') {
                                rwUploaded = true;
                                switchMode = 'partial';
                            }
                        }
                        if (!rwUploaded) {
                            this._paintRightMedia(lRw.cv, dispMedia, titleInfo, rwRect.x, rwRect.y, showMediaBackdrop, {
                                isIce: isIceCar, showAlbum: hasAlbumLine, staticKey: mKeys.mediaStaticKey,
                                skipTitle: useGpuMarquee, skipProgBar: planGpuProg, skipRemainText: planGpuRemain,
                                offX: RW_FG_OX, offY: RW_FG_OY,
                            });
                            this._rwSharedCvOwner = 'rw_media';
                            const needWholeMedia = !fgHasResidentPixels || !lRw.prevBuf;
                            upRes = this._upload('rw_media', needWholeMedia);
                            rwUploaded = true;
                            if (!needWholeMedia && upRes && !upRes.whole) switchMode = 'dirty_diff';
                            if (!this.cr || !upRes || upRes.ok !== false) {
                                this._rwPageKeys.rw_media = mKeys.rwKey;
                                this.lastRightWidgetKey = mKeys.rwKey;
                                this._lastMediaStaticKey = mKeys.mediaStaticKey;
                                this._lastMediaFooterKey = mKeys.footerKey;
                                this._lastMediaOffKey = mKeys.offKey;
                            }
                        }
                    }
                    const rwCommitOk = Boolean(!this.cr || !upRes || upRes.ok !== false);
                    const rwReadyForSub = Boolean(rwCommitOk && (!isRealPageSwitch || (!this._isLayerQueued(lRw) && !(this.cr && this.cr.blocked))));
                    if (!rwCommitOk) {
                        this._rwPageKeys.rw_media = '';
                        this.lastRightWidgetKey = '';
                        this._lastMediaStaticKey = '';
                        this._hideMarqueeGpu();
                        this._hideMediaProgGpu();
                        this._hideGpuText('media_remain');
                    } else {
                        this._hideOtherRwFgLayers('rw_media');
                        this._setVisible('rw_media', true);
                        let actGpuProg = false;
                        let actGpuRemain = false;
                        if (rwReadyForSub) {
                            actGpuProg = Boolean(planGpuProg && this._syncMediaProgGpu(progRect, dispMedia.frac || 0, dispMedia.playing === false, isIceCar));
                            if (!actGpuProg) this._hideMediaProgGpu();
                            actGpuRemain = Boolean(planGpuRemain && this._trySyncMediaRemainGpu(dispMedia, rwRect, hasAlbumLine));
                            if (!actGpuRemain) this._hideGpuText('media_remain');
                            if ((planGpuProg && !actGpuProg) || (planGpuRemain && !actGpuRemain)) {
                                const mKeysSubFb = this._buildMediaKeys(dispMedia, rwRect, showMediaBackdrop, isIceCar, hasAlbumLine, titleInfo, useGpuMarquee, actGpuProg, actGpuRemain);
                                this._paintRightMedia(lRw.cv, dispMedia, titleInfo, rwRect.x, rwRect.y, showMediaBackdrop, {
                                    isIce: isIceCar, showAlbum: hasAlbumLine, staticKey: mKeysSubFb.mediaStaticKey,
                                    skipTitle: useGpuMarquee, skipProgBar: actGpuProg, skipRemainText: actGpuRemain,
                                    offX: RW_FG_OX, offY: RW_FG_OY,
                                });
                                this._rwSharedCvOwner = 'rw_media';
                                const subFbUp = this._upload('rw_media');
                                if (subFbUp && subFbUp.ok === false) {
                                    this._rwPageKeys.rw_media = '';
                                    this.lastRightWidgetKey = '';
                                    this._lastMediaStaticKey = '';
                                } else {
                                    this._rwPageKeys.rw_media = mKeysSubFb.rwKey;
                                    this.lastRightWidgetKey = mKeysSubFb.rwKey;
                                    this._lastMediaStaticKey = mKeysSubFb.mediaStaticKey;
                                    this._lastMediaFooterKey = mKeysSubFb.footerKey;
                                    this._lastMediaOffKey = mKeysSubFb.offKey;
                                }
                            }
                            if (deferMarqueeFrame1) {
                                this._hideMarqueeGpu();
                                this._marqueeDeferred = {
                                    page: 'media',
                                    trackKey: dispMedia.trackBoundaryKey || '',
                                    titleTexKey: mKeys.titleTexKey,
                                    titleRect,
                                };
                            } else if (deferHold) {
                                this._hideMarqueeGpu();
                            } else if (useGpuMarquee) {
                                this._marqueeDeferred = null;
                                const mgOk = this._syncMarqueeGpu(titleRect, titleInfo, mKeys.titleTexKey, lRw);
                                if (!mgOk) {
                                    const mKeysFb = this._buildMediaKeys(dispMedia, rwRect, showMediaBackdrop, isIceCar, hasAlbumLine, titleInfo, false, actGpuProg, actGpuRemain);
                                    this._paintRightMedia(lRw.cv, dispMedia, titleInfo, rwRect.x, rwRect.y, showMediaBackdrop, {
                                        isIce: isIceCar, showAlbum: hasAlbumLine, staticKey: mKeysFb.mediaStaticKey,
                                        skipTitle: false, skipProgBar: actGpuProg, skipRemainText: actGpuRemain,
                                        offX: RW_FG_OX, offY: RW_FG_OY,
                                    });
                                    this._rwSharedCvOwner = 'rw_media';
                                    const fbUp = this._upload('rw_media');
                                    if (fbUp && fbUp.ok === false) {
                                        this._rwPageKeys.rw_media = '';
                                        this.lastRightWidgetKey = '';
                                        this._lastMediaStaticKey = '';
                                    } else {
                                        this._rwPageKeys.rw_media = mKeysFb.rwKey;
                                        this.lastRightWidgetKey = mKeysFb.rwKey;
                                        this._lastMediaStaticKey = mKeysFb.mediaStaticKey;
                                        this._lastMediaFooterKey = mKeysFb.footerKey;
                                        this._lastMediaOffKey = mKeysFb.offKey;
                                    }
                                }
                            } else {
                                this._marqueeDeferred = null;
                                this._hideMarqueeGpu();
                            }
                        } else {
                            this._hideMarqueeGpu();
                            this._hideMediaProgGpu();
                            this._hideGpuText('media_remain');
                            if (planGpuProg || planGpuRemain || useGpuMarquee) {
                                this._rwPageKeys.rw_media = '';
                                this.lastRightWidgetKey = '';
                                this._lastMediaStaticKey = '';
                            }
                        }
                    }
                    this._lastMediaCtx = {
                        rwRect, showMediaBackdrop, showMediaAlbum, isIce: isIceCar,
                        page: rightWidgetPage, panelAllowed: true,
                        mLayoutMode, wingGeom, wingGeomId, wingSolidAlpha, wingArtCx, wantSolidBracketBg,
                    };
                } else if (rightWidgetPage === 'tpms') {
                    this.mediaMarqueeActive = false;
                    this._marqueeDeferred = null;
                    this._hideMarqueeGpu();
                    this._hideGpuText('media_remain');
                    this._clearMediaCaches(true);
                    const tp = (rawAlert && rawAlert.previewTpms) || t.tpms || {};
                    const cKey = ['FL', 'FR', 'RL', 'RR'].map((c) => {
                        const it = tp[c];
                        if (!it) return '-';
                        const pb = typeof it.pressureBar === 'number' ? Math.round(it.pressureBar * 20) : -1;
                        const tc = typeof it.tempC === 'number' ? Math.round(it.tempC) : -99;
                        return pb + ':' + tc;
                    }).join(',');
                    const rwKey = 'P|' + getLanguage() + '|' + (profile ? profile.vehicleType : '') + '|' + [
                        units.pressUnit, units.tempUnit, cKey,
                        rawAlert ? [rawAlert.id, rawAlert.severity, rawAlert.title || rawAlert.label, rawAlert.heroVal || '', rawAlert.detail || ''].join(':') : 'ok',
                        Math.round(t.oilTempC || -99), Math.round(t.coolantTempC || -99),
                        Math.round(t.gearboxOilC || -99), Math.round(t.battTempC || -99),
                        typeof t.hvVolts === 'number' ? Math.round(t.hvVolts) : -1,
                        typeof t.hvSocPct === 'number' ? Math.round(t.hvSocPct) : -1,
                        typeof t.v12 === 'number' ? t.v12.toFixed(1) : '--',
                        typeof t.soc12 === 'number' ? Math.round(t.soc12) : -1,
                        tempThresh.coldOilC, tempThresh.oilWarnC, tempThresh.gearboxWarnC,
                    ].join('|');
                    const canHotFlip = Boolean(rwKey === this._rwPageKeys[targetLayerName] && fgHasResidentPixels);
                    if (canHotFlip) {
                        rwUploaded = true;
                        switchMode = 'visible_flip';
                    } else {
                        this._paintRightTpmsAlerts(lRw.cv, t, rawAlert, units, {
                            profile, thresholds: tempThresh,
                            offX: isAuxLayer ? 0 : RW_FG_OX,
                            offY: isAuxLayer ? 0 : RW_FG_OY,
                        });
                        if (!isAuxLayer) this._rwSharedCvOwner = targetLayerName;
                        const needWholeTpms = isAuxLayer ? Boolean(!fgHasResidentPixels || !lRw.prevBuf || isRealPageSwitch) : (!fgHasResidentPixels || !lRw.prevBuf);
                        upRes = this._upload(targetLayerName, needWholeTpms);
                        rwUploaded = true;
                        if (!needWholeTpms && upRes && !upRes.whole) switchMode = 'dirty_diff';
                        if (!this.cr || !upRes || upRes.ok !== false) {
                            this._rwPageKeys[targetLayerName] = rwKey;
                            this.lastRightWidgetKey = rwKey;
                        }
                    }
                    const bgRes = this._syncRwBackdrop(
                        wantSolidBracketBg && !isAuxLayer,
                        wantSolidBracketBg && !isAuxLayer ? { kind: 'solid', geom: wingGeom, geomId: wingGeomId, solidBaseAlpha: wingSolidAlpha } : null,
                        rwRect
                    );
                    bgBytes = bgRes.bytes;
                    bgCommitOk = bgRes.ok;
                } else {
                    this.mediaMarqueeActive = false;
                    this._hideMarqueeGpu();
                    this._clearMediaCaches(true);
                    const isEvNow = Boolean(profile && profile.isEv);
                    const dispEff = this._smoothTripEfficiency(eff, profile, now);
                    const dispHero = isEvNow
                        ? formatEvEff(dispEff.evKmPerKwh, units, { isRegen: Boolean(dispEff.evIsRegen) })
                        : formatFuelEff(dispEff.fuelLPer100km, dispEff.isDfco, units);
                    const isRegenNow = isEvNow
                        ? Boolean(dispEff.evIsRegen || (profile && profile.mode === 'ev_regen') || (typeof t.hvKw === 'number' && t.hvKw <= -0.5))
                        : Boolean(dispEff.isDfco || (typeof t.hvKw === 'number' && t.hvKw <= -1.0));
                    const tripAvgL100 = (typeof t.avgFuelL100 === 'number' && isFinite(t.avgFuelL100) && t.avgFuelL100 > 0)
                        ? t.avgFuelL100
                        : ((typeof t.bcFuelLPer100km === 'number' && isFinite(t.bcFuelLPer100km) && t.bcFuelLPer100km > 0)
                            ? t.bcFuelLPer100km
                            : (dispEff && typeof dispEff.tripAvgFuelL100 === 'number' && isFinite(dispEff.tripAvgFuelL100) && dispEff.tripAvgFuelL100 > 0
                                ? dispEff.tripAvgFuelL100 : -1));
                    const tripArcTheme = (s.tripArcTheme === 'gray' || s.tripArcTheme === 'orange' || s.tripArcTheme === 'blue' || s.tripArcTheme === 'red')
                        ? s.tripArcTheme : 'auto';
                    const resolvedTripTheme = tripArcTheme !== 'auto'
                        ? tripArcTheme
                        : (isEvNow ? 'blue' : (isIceCar ? 'orange' : 'gray'));
                    // Compute boomerang fill/regen fractions for lazy GPU TRIP_BOOMERANG_FS
                    let tripFillFrac = 0;
                    let tripHasInst = false;
                    if (isEvNow) {
                        const evM = (units && units.evEffUnit) || 'mi_kwh';
                        const maxS = evM === 'kwh_100km' ? 40 : (evM === 'kwh_100mi' ? 60 : (evM === 'wh_km' ? 400 : (evM === 'wh_mi' ? 600 : 20)));
                        const higherB = evM === 'km_kwh' || evM === 'mi_kwh';
                        const barEv = (dispEff && typeof dispEff.evBarKmPerKwh === 'number' && isFinite(dispEff.evBarKmPerKwh)) ? dispEff.evBarKmPerKwh : (dispEff && dispEff.evKmPerKwh);
                        if (dispEff && dispEff.evIsRegen) {
                            tripHasInst = true;
                            tripFillFrac = higherB ? 1 : 0;
                        } else if (typeof barEv === 'number' && isFinite(barEv) && barEv > 0) {
                            const instN = evM === 'kwh_100km' ? (100 / barEv) : (evM === 'kwh_100mi' ? (160.9344 / barEv) : (evM === 'wh_km' ? (1000 / barEv) : (evM === 'wh_mi' ? (1000 / (barEv * 0.6213711922)) : (evM === 'km_kwh' ? barEv : barEv * 0.6213711922))));
                            tripHasInst = true;
                            tripFillFrac = clamp(instN / maxS, 0, 1);
                        }
                    } else {
                        const fuelM = (units && units.fuelEffUnit) || 'mpg_us';
                        const maxS = fuelM === 'l_100km' ? 30 : (fuelM === 'km_l' ? 30 : 90);
                        const higherB = fuelM !== 'l_100km';
                        const barFuel = (dispEff && typeof dispEff.fuelBarLPer100km === 'number' && isFinite(dispEff.fuelBarLPer100km)) ? dispEff.fuelBarLPer100km : (dispEff && dispEff.fuelLPer100km);
                        if (dispEff && dispEff.isDfco) {
                            tripHasInst = true;
                            tripFillFrac = higherB ? 1 : 0;
                        } else if (typeof barFuel === 'number' && isFinite(barFuel) && barFuel > 0) {
                            const instN = fuelM === 'l_100km' ? barFuel : (fuelM === 'km_l' ? (100 / barFuel) : (fuelM === 'mpg_uk' ? (282.480936 / barFuel) : (235.214583 / barFuel)));
                            tripHasInst = true;
                            tripFillFrac = clamp(instN / maxS, 0, 1);
                        }
                    }
                    const tripRegenFrac = isRegenNow
                        ? (typeof t.hvKw === 'number' && isFinite(t.hvKw) && t.hvKw < -0.3 ? clamp(Math.abs(t.hvKw) / 35, 0.35, 1) : 0.74)
                        : 0;
                    const prevTs = this._tripSmooth;
                    const sameMode = Boolean(prevTs && prevTs.active && prevTs.theme === resolvedTripTheme && prevTs.hasInst === tripHasInst);
                    const startFill = sameMode ? prevTs.curFill : tripFillFrac;
                    const startRegen = sameMode ? prevTs.curRegen : tripRegenFrac;
                    const useGpuTrip = this._syncTripBoomerangGpu(rwRect, startFill, startRegen, resolvedTripTheme, tripHasInst);
                    if (useGpuTrip) {
                        this._tripSmooth = {
                            active: true,
                            rwRect: { x: rwRect.x, y: rwRect.y, w: rwRect.w, h: rwRect.h },
                            targetFill: tripFillFrac,
                            targetRegen: tripRegenFrac,
                            curFill: startFill,
                            curRegen: startRegen,
                            theme: resolvedTripTheme,
                            hasInst: tripHasInst,
                            lastMs: now,
                        };
                    } else {
                        this._hideTripBoomerangGpu();
                    }
                    const rwKey = 'T|' + (useGpuTrip ? 'G' : 'C') + '|' + getLanguage() + '|' + (profile ? profile.vehicleType : '') + '|' + tripArcTheme + '|' + [
                        isEvNow ? 'E' : 'F', isRegenNow ? 1 : 0, t.sailing ? 1 : 0, t.iceStartReason || '',
                        typeof t.regenRecoveryPct === 'number' ? t.regenRecoveryPct : '-',
                        units.system, units.tempUnit, units.distUnit, units.speedUnit, units.evEffUnit, units.fuelEffUnit,
                        Math.round(t.erangeKm || -1), Math.round(t.frangeKm || -1),
                        Math.round((t.tripDistKm || -1) * 10), t.tripMinutes || -1,
                        typeof t.bcEdriveKm === 'number' ? t.bcEdriveKm.toFixed(1) : '-',
                        typeof t.bcCoastingKm === 'number' ? t.bcCoastingKm.toFixed(1) : '-',
                        typeof t.bcAvgSpeedKmh === 'number' ? Math.round(t.bcAvgSpeedKmh) : '-',
                        t.bcResetLabel || '',
                        Math.round(tripAvgL100 * 10),
                        typeof t.avgEvKmPerKwh === 'number' ? t.avgEvKmPerKwh.toFixed(2) : '-',
                        isRegenNow && typeof t.hvKw === 'number' ? Math.round(t.hvKw) : 0,
                        useGpuTrip ? 'gpu' : (isEvNow
                            ? (typeof dispEff.evBarKmPerKwh === 'number' ? Math.round(dispEff.evBarKmPerKwh * 4) : '-')
                            : (typeof dispEff.fuelBarLPer100km === 'number' ? Math.round(dispEff.fuelBarLPer100km * 4) : '-')),
                        dispHero.value, dispHero.unit,
                    ].join('|');
                    const canHotFlip = Boolean(rwKey === this._rwPageKeys.rw_trip && fgHasResidentPixels);
                    if (canHotFlip) {
                        rwUploaded = true;
                        switchMode = 'visible_flip';
                    } else {
                        this._paintRightTrip(lRw.cv, t, dispHero, profile, units, dispEff, tripArcTheme, {
                            skipBoomerang: useGpuTrip,
                            offX: RW_FG_OX,
                            offY: RW_FG_OY,
                        });
                        this._rwSharedCvOwner = 'rw_trip';
                        const needWholeTrip = !fgHasResidentPixels || !lRw.prevBuf;
                        upRes = this._upload('rw_trip', needWholeTrip);
                        rwUploaded = true;
                        if (!needWholeTrip && upRes && !upRes.whole) switchMode = 'dirty_diff';
                        if (!this.cr || !upRes || upRes.ok !== false) {
                            this._rwPageKeys.rw_trip = rwKey;
                            this.lastRightWidgetKey = rwKey;
                        }
                    }
                    const bgRes = this._syncRwBackdrop(
                        wantSolidBracketBg,
                        wantSolidBracketBg ? { kind: 'solid', geom: wingGeom, geomId: wingGeomId, solidBaseAlpha: wingSolidAlpha } : null,
                        rwRect
                    );
                    bgBytes = bgRes.bytes;
                    bgCommitOk = bgRes.ok;
                }
                const fgOk = Boolean(!this.cr || !upRes || upRes.ok !== false);
                if (fgOk && bgCommitOk) {
                    if (rightWidgetPage !== 'media') {
                        this._hideOtherRwFgLayers(targetLayerName);
                        this._setVisible(targetLayerName, true);
                    }
                }
                if (rightWidgetPage !== 'media') {
                    this._hideMediaProgGpu();
                    this._hideGpuText('media_remain');
                }
                if (rightWidgetPage !== 'trip') this._hideTripBoomerangGpu();
                this._rwLastDrawMs = Math.max(0, Date.now() - tRw0);
                this._rwLastDiffMs = (upRes && typeof upRes.diffMs === 'number') ? upRes.diffMs : 0;
                if (fgOk && bgCommitOk) {
                    const wasPending = this._rwBlockedPending;
                    const viaDrain = Boolean(wasPending && this._rwSawDrainSinceBlock);
                    const unblockObs = wasPending ? (viaDrain ? 'drain' : (this._crDrainSock ? 'observed' : 'unknown')) : '';
                    const fgBytes = upRes ? (upRes.bytes || 0) : 0;
                    this._rwDeliveredPage = rightWidgetPage;
                    this._rwBlockedPending = false;
                    this._rwSawDrainSinceBlock = false;
                    if (isRealPageSwitch || wasPending) {
                        this._recordRwHistory(now, wasPending ? 'delivered_after_block' : 'switch', {
                            drawMs: this._rwLastDrawMs,
                            diffMs: this._rwLastDiffMs,
                            uploadB: fgBytes + bgBytes,
                            fgB: fgBytes,
                            backdropB: bgBytes,
                            switchMode,
                            reentrant: this._renderDepth > 1,
                            backdrop: rightWidgetPage === 'media' ? showMediaBackdrop : false,
                            viaDrain,
                            unblockObs,
                        });
                    }
                }
                }
            } else {
                this._rwBlockedPending = false;
                this._lastMediaCtx = null;
                this._marqueeDeferred = null;
                this.mediaMarqueeActive = false;
                this._hideMarqueeGpu();
                this._hideMediaProgGpu();
                this._hideGpuText('media_remain');
                this._hideTripBoomerangGpu();
                this._clearMediaCaches(false);
                this._hideAllRwLayers();
                if (this._rwTargetPage !== 'off') {
                    this._rwSeq++;
                    this._rwTargetPage = 'off';
                    this._rwDeliveredPage = 'off';
                    this._recordRwHistory(now, 'hide', { switchMode: 'hide', reentrant: this._renderDepth > 1 });
                }
            }

            if (stableBcPageToNotify && typeof this.onStableBcPage === 'function') {
                try { this.onStableBcPage(stableBcPageToNotify); } catch (e) { /* non-fatal */ }
            }

            // 1g. Optional Cluster Lane Bar above ETA capsule (supports BOTH bridge high-res lanePng & Amap CID cutout)
            if (wantLaneLayout && resolvedClRect) {
                const clRect = resolvedClRect;
                const clW = clRect.w;
                const clH = clRect.h;
                if (preview === 'cluster_cid_lane' && !oemAmapLaneActive && !lanesOn) mark('panel', clRect, 'lane', showClusterLane);
                if (showClusterLane) {
                    const lCl = this._ensureOrLocal('cluster_cid_lane', Object.assign({ target: 'panel', visible: true, z: 16 }, clRect));
                    if (showBridgeLaneAboveEta && turnCardGuide && turnCardGuide.lanePng) {
                        const brKey = 'bridge|' + String(turnCardGuide.laneHash || turnCardGuide.lanePng.slice(0, 32)) + '|' + clW + 'x' + clH;
                        if (brKey !== this.lastClusterCidLaneKey || (this.cr && !lCl.prevBuf)) {
                            this._paintBridgeLaneBar(lCl.cv, turnCardGuide.lanePng, turnCardGuide.laneHash);
                            this.lastClusterCidLaneKey = brKey;
                        }
                    } else {
                        const clGrid = canDrawCidRow(cidLaneObj.lanes, cidLaneObj);
                        const clMixed = clGrid && cidLaneObj.lanes.some((l) => l && l.glyphW > 0);
                        const clRow = clGrid ? { lanes: cidLaneObj.lanes, cid: clMixed ? cidLaneObj : null } : null;
                        const clk = (clGrid ? ('grid|' + hudNavKey({ lanes: clRow }) + (clMixed ? '|' + cidLaneObj.hash : '')) : (String(cidLaneObj.hash || '') + '|' + cidLaneObj.w + 'x' + cidLaneObj.h)) + '|' + clW + 'x' + clH;
                        if (clk !== this.lastClusterCidLaneKey || (this.cr && !lCl.prevBuf)) {
                            if (clGrid) {
                                drawHudLaneLayer(lCl.cv, clRow, { pillBg: true });
                            } else {
                                this._paintCidLaneBar(lCl.cv, cidLaneObj.rgba, cidLaneObj.w, cidLaneObj.h, { mode: 'cluster' });
                            }
                            this.lastClusterCidLaneKey = clk;
                        }
                    }
                    this._setVisible('cluster_cid_lane', true);
                    this._upload('cluster_cid_lane');
                }
            }
            if (!showClusterLane) {
                this._setVisible('cluster_cid_lane', false);
            }

            // 1h. Pure FullView 4x4 transparent panel anchor (Prod #34):
            // compositor.cpp requires a visible panel layer from this client that actually INTERSECTS _fullviewHostRect()
            // (widgets like cabin_temp at (1712,654) or corner_left at (8,643) lie outside the host rect!).
            const hr = this._fullviewHostRect();
            const rectsIntersect = (r) => Boolean(r && r.w > 0 && r.h > 0 &&
                r.x < hr.x + hr.w && r.x + r.w > hr.x && r.y < hr.y + hr.h && r.y + r.h > hr.y);
            let anyIntersectingPanelVisible = Boolean(this._speedGpu && this._speedGpu.visible && rectsIntersect(this._speedGpu.rect));
            if (!anyIntersectingPanelVisible) {
                const gtKeys = Object.keys(this._gpuTexts);
                for (let i = 0; i < gtKeys.length; i++) {
                    const gt = this._gpuTexts[gtKeys[i]];
                    if (gt && gt.visible && gt.target === 'panel' && rectsIntersect(gt.rect)) {
                        anyIntersectingPanelVisible = true;
                        break;
                    }
                }
            }
            if (!anyIntersectingPanelVisible) {
                for (let i = 0; i < PANEL_ALL_LAYERS.length; i++) {
                    const ln = PANEL_ALL_LAYERS[i];
                    if (ln === 'fullview_anchor') continue;
                    const ly = this.layers[ln];
                    if (ly && ly.visible && rectsIntersect(ly.rect)) {
                        anyIntersectingPanelVisible = true;
                        break;
                    }
                }
            }
            const wantFullviewAnchor = Boolean(this.hostModeActive === 'fullview_dials' && !anyIntersectingPanelVisible);
            if (wantFullviewAnchor) {
                const lAnc = this._ensureOrLocal('fullview_anchor', {
                    target: 'panel', visible: true, z: 1, x: 960, y: 340, w: 4, h: 4,
                });
                if (lAnc) {
                    if (!lAnc._anchorCleared) {
                        lAnc.cv.clear(COL.clear);
                        lAnc._anchorCleared = true;
                    }
                    this._setVisible('fullview_anchor', true);
                    this._upload('fullview_anchor', !lAnc.prevBuf);
                }
            } else {
                this._setVisible('fullview_anchor', false);
            }
            this._syncPanelPreload(false, now);
            this.lastSummary.fullviewAnchorActive = wantFullviewAnchor;
        } else {
            this.mediaMarqueeActive = false;
            this._hideMarqueeGpu();
            this._hideMediaProgGpu();
            this._hideBrakeGpu();
            this._hideTripBoomerangGpu();
            this._hideAllPanelGpuTexts();
            this._rwBlockedPending = false;
            this._lastMediaCtx = null;
            if (this._rwTargetPage && this._rwTargetPage !== 'off') {
                this._rwSeq++;
                this._rwTargetPage = 'off';
                this._rwDeliveredPage = 'off';
                this._recordRwHistory(now, 'hide', {});
            }
            this._clearMediaCaches(false);
            const wantShortPreload = Boolean(
                phoneCallYield && wantCluster && canPanel && !sleeping && !isPureNativeMode && !mPanelYield && !sportPaused
            );
            this._syncPanelPreload(wantShortPreload, now);
            PANEL_ALL_LAYERS.forEach((n) => this._setVisible(n, false));
            this._setSpeedGpuVisible(false);
            if (this._lastSpeedCtx) this._lastSpeedCtx.show = false;
            this.lastSummary.fullviewAnchorActive = false;
        }
        this._reclaimHiddenPrevBufs(now);
        this.lastSummary.effectStats = Object.assign({}, this.effectStats, { preloadActive: this._panelPreloadActive });
        this.lastSummary.rwDiag = {
            seq: this._rwSeq,
            target: this._rwTargetPage || 'off',
            delivered: this._rwDeliveredPage || 'off',
            blockedPending: Boolean(this._rwBlockedPending),
            lastDrawMs: this._rwLastDrawMs,
            lastDiffMs: this._rwLastDiffMs,
            history: this._rwHistory.slice(-12),
        };
        this.lastSummary.speedGpuText = Boolean(this._speedGpu && this._speedGpu.visible);
        this.lastSummary.uploadKB = Math.round(this.bytesSent / 1024);
        this.lastSummary.layerKB = this._layerKBSummary();
        this.lastSummary.marqueeStats = Object.assign({}, this.marqueeStats, { gpu: Boolean(this.mediaMarqueeGpuActive) });

        // 2a. HUD GEOMETRY PRE-COMPUTATION (0-pixel overlap, unified optical bottom y=394, rigid junction size & zero lane jump)
        const hudTopY = clamp(HUD_BASE.y + hy, 100, 102);
        const lCfg = (visionLayout && visionLayout.hudLane) || HUD_CID_LANE_BASE;
        const hudLaneW = clamp(Math.round(lCfg.w) & ~3, 140, 320);
        const stackedNative = showHudNativeLane && !hudJunctionActive && (hn.show.lanes.next || hn.show.lanes.anim);
        const hudLaneH = stackedNative ? 96 : clamp(Math.round(lCfg.h) & ~3, 52, 96);
        const minRightTopY = (!isReducedHud || showHudMain) ? (hudTopY + HUD_ROAD_H + 2) : 92;
        const leftHudBusy = Boolean(showHudMain || showHudHeadway);
        const navCompact = !hudNavStripMode;
        const navW = wocHudCoexist
            ? (wocHudCompat ? wocHudPreset.w : 268)
            : (hudNavStripMode ? 268 : (isReducedHud ? 224 : HUD_NAV_W));
        const navH = wocHudCoexist
            ? (wocHudCompat ? 44 : 100)
            : (hudNavStripMode
                ? 72
                : (isReducedHud
                    ? 90
                    : 136));
        const navX = wocHudCoexist
            ? (wocHudCompat
                ? wocHudPreset.x
                : clamp(136 + hx, 120, Math.max(120, wocHudPreset.x - 4 - navW)))
            : clamp((hudNavStripMode ? 412 : (isReducedHud ? 436 : HUD_NAV_BASE.x)) + hx, 406, 680 - navW);
        const minNavY = wocHudCoexist ? 96 : (hudNavStripMode ? 100 : (hudTopY + HUD_ROAD_H + 1));
        // Protect full 144px junction height against negative hudNudgeY ("sandwich squeeze"), shrinking only if oversized lane bar cannot fit
        const minJuncH = hudNavStripMode
            ? Math.max(96, Math.min(144, (HUD_OPTICAL_BOTTOM - hudLaneH - 8 - (minNavY + navH + 4)) & ~3))
            : 96;
        const singleRowRigidLaneFloor = 100 + 72 + 4 + 144 + 8; // 328: keeps 0px jump between normal turn and junction even at hy=-40
        const minLaneY = hudNavStripMode
            ? (minNavY + navH + 4 + minJuncH + 8)
            : (hudJunctionActive
                ? (minRightTopY + 96 + 8)
                : (showOwnHudNav
                    ? (stackedNative ? (minNavY + navH + 8) : Math.max(minNavY + navH + 8, singleRowRigidLaneFloor))
                    : 220));
        const maxLaneY = HUD_OPTICAL_BOTTOM - hudLaneH;
        const laneFloorY = Math.max(220, Math.min(minLaneY, maxLaneY));
        const baseLaneY = stackedNative
            ? maxLaneY
            : Math.min(Math.round(lCfg.y), maxLaneY);
        const hudLaneRect = {
            x: clamp(Math.round(lCfg.x) + hx, 120, 800 - hudLaneW),
            y: clamp(baseLaneY + hy, laneFloorY, maxLaneY),
            w: hudLaneW,
            h: hudLaneH,
        };

        const jCfg = (visionLayout && visionLayout.hudJunction) || HUD_JUNCTION_BASE;
        const hudJuncW = clamp(Math.round(hudNavStripMode ? 204 : jCfg.w) & ~3, 120, 320);
        const maxJuncHAvail = Math.max(minJuncH, hudLaneRect.y - 8 - (hudNavStripMode ? (minNavY + navH + 4) : minRightTopY));
        const rawJuncH = hudNavStripMode
            ? 144
            : jCfg.h;
        const hudJuncH = clamp(Math.round(rawJuncH) & ~3, minJuncH, Math.max(minJuncH, maxJuncHAvail & ~3));

        // Rigid group shift in junction mode: nav + junction + lane translate together so junction never flattens.
        // In WOC HUD map coexist mode, pin top nav strip strictly to y<=174 (clear of OEM ACC y>=202 and WOC map y>=180).
        const baseNavY = wocHudCoexist
            ? (wocHudCompat ? (wocHudPreset.y - 48) : (100 + hy))
            : (hudNavStripMode
                ? (hudLaneRect.y - 8 - hudJuncH - 4 - navH)
                : (isReducedHud
                    ? (stackedNative ? 186 : 232)
                    : HUD_NAV_BASE.y));
        const maxNavY = wocHudCoexist
            ? (wocHudCompat ? Math.max(minNavY, wocHudPreset.y - navH - 2) : 100)
            : (hudNavStripMode
                ? Math.max(minNavY, hudLaneRect.y - 8 - hudJuncH - 4 - navH)
                : Math.max(minNavY, hudLaneRect.y - 8 - navH));
        const navY = wocHudCoexist
            ? clamp(baseNavY, minNavY, maxNavY)
            : (hudNavStripMode
                ? clamp(baseNavY, minNavY, maxNavY)
                : clamp(baseNavY + hy, minNavY, maxNavY));

        const juncMinY = hudNavStripMode ? (navY + navH + 4) : minRightTopY;
        const maxJuncY = Math.max(juncMinY, hudLaneRect.y - 8 - hudJuncH);
        const baseJuncY = hudNavStripMode ? juncMinY : (Math.round(jCfg.y) + hy);
        const hudJuncRect = {
            x: clamp(Math.round(jCfg.x) + hx, 120, 800 - hudJuncW),
            y: clamp(baseJuncY, juncMinY, maxJuncY),
            w: hudJuncW,
            h: hudJuncH,
        };

        this.lastSummary.hudLaneRect = showAnyHudLane ? hudLaneRect : null;
        this.lastSummary.hudJunctionMode = hudJunctionMode;
        this.lastSummary.hudNavMode = hudNavMode;
        // 2a2. HUD FULL-WIDTH ROAD + HIGHWAY EXIT BADGE BANNER (544x38; tucks snugly above active right card in Reduced-Height when left telemetry is off)
        const roadX = clamp(HUD_ROAD_BASE.x + hx, 120, 680 - HUD_ROAD_W);
        const roadY = isReducedHud && !showHudMain ? clamp(navY - HUD_ROAD_H - 2, 92, 200) : hudTopY;
        if (showHudRoad) {
            const lHudRoad = this._ensureOrLocal('hud_road', {
                target: 'hud', klass: 'overlay', x: roadX, y: roadY, w: HUD_ROAD_W, h: HUD_ROAD_H, visible: true, z: 14,
            });
            const rk = hudRoadKey(hn.show);
            if (rk !== this.lastHudRoadKey || !lHudRoad.prevBuf) {
                drawHudRoadBanner(lHudRoad.cv, hn.show);
                this.lastHudRoadKey = rk;
            }
            this._setVisible('hud_road', true);
            this._upload('hud_road');
        } else {
            this._setVisible('hud_road', false);
        }

        // 2b. HUD TELEMETRY LAYER (268x100 at y=100..200 <= 202 ACC by default; follows explicit hy nudge)
        const hudX = clamp(HUD_BASE.x + hx, 120, 140);
        if (showHudMain) {
            const lHud = this._ensureOrLocal('hud_main', {
                target: 'hud', klass: 'overlay', x: hudX, y: hudTopY, w: HUD_BASE.w, h: HUD_BASE.h, visible: true, z: 12,
            });
            this._paintHud(
                lHud.cv,
                [hudLine1, hudLine2, hudLine3],
                hero, heroCol, heroUnitCol, subText, subCol, subBolt,
                gearDisplay !== 'off' ? dGearText : '',
                t, profile, units, fg, brakeLit, brakeHold, activeAlert,
                showHudRoad, showHudHeadway, iceChargeKw
            );
            this._setVisible('hud_main', true);
            this._upload('hud_main');
        } else {
            if (this.layers.hud_main && this.layers.hud_main.cv) {
                this.layers.hud_main.cv.clear(COL.clear);
            }
            this._setVisible('hud_main', false);
        }

        // 2b2. HUD LEAD-CAR HEADWAY BADGE (120x41 at x=284..404 < 405 nav)
        if (showHudHeadway) {
            const hwX = clamp(HUD_HEADWAY_BASE.x + hx, 268, 404 - HUD_HEADWAY_BASE.w);
            const hwMinY = hudTopY + HUD_ROAD_H + 1;
            const hwY = clamp(HUD_HEADWAY_BASE.y + hy, hwMinY, 201 - HUD_HEADWAY_BASE.h);
            const lHudHw = this._ensureOrLocal('hud_headway', {
                target: 'hud', klass: 'overlay', x: hwX, y: hwY, w: HUD_HEADWAY_BASE.w, h: HUD_HEADWAY_BASE.h, visible: true, z: 13,
            });
            this._paintHudHeadway(lHudHw.cv, t.leadVehicle, units, hudHeadwayMode);
            this._setVisible('hud_headway', true);
            this._upload('hud_headway');
        } else {
            this._setVisible('hud_headway', false);
        }

        // 2c. HUD NAVIGATION LAYER (zero-overlap with hud_road & hud_cid_lane; sleek compact mode in Reduced-Height)
        const etaHud = wocHudCoexist ? clusterEtaObj : null;
        this._lastHudNavCtx = showOwnHudNav
            ? {
                navX, navY, navW, navH, showHudRoad, stripWithRoad, smallTurn, navCompact,
                hudNavStripMode, showHudNativeLane, hudLaneRect, wocHudCoexist, wocHudCompat,
                wocLanes, hudShowTurnOpt,
                etaHud, distUnit: units.distUnit,
            }
            : null;
        if (showOwnHudNav) {
            const lHudNav = this._ensureOrLocal('hud_nav', {
                target: 'hud', klass: 'overlay', x: navX, y: navY, w: navW, h: navH, visible: true, z: 13,
            });
            const etaHudKey = etaHud
                ? [etaHud.text || '', typeof etaHud.remainSec === 'number' ? Math.round(etaHud.remainSec / 60) : -1, typeof etaHud.remainMeters === 'number' ? Math.round(etaHud.remainMeters / 100) : -1, units.distUnit].join(',')
                : '';
            const wocLanesKey = wocLanes
                ? (hudNavKey({ lanes: wocLanes }) + (wocLanes.hash ? ('#' + wocLanes.hash) : ''))
                : '';
            const navShowObj = (hn && hn.show) ? hn.show : {};
            const navShowTurnEff = Boolean(hasNavShow && hudShowTurnOpt);
            const nk = hudNavKey(navShowObj) + '|hr=' + (showHudRoad ? 1 : 0) + '|sr=' + (stripWithRoad ? 1 : 0) + '|sm=' + Number(smallTurn) + '|c=' + (navCompact ? 1 : 0) + '|st=' + (hudNavStripMode ? 1 : 0) + '|wm=' + (wocHudCoexist ? 1 : 0) + '|sturn=' + (navShowTurnEff ? 1 : 0) + '|wl=' + wocLanesKey + '|et=' + etaHudKey + '|s=' + navW + 'x' + navH;
            if (nk !== this.lastHudNavKey || !lHudNav.prevBuf) {
                drawHudNav(lHudNav.cv, navShowObj, {
                    hideRoad: !hasNavShow || !hudNavStripMode || !stripWithRoad,
                    smallTurn,
                    compact: navCompact,
                    strip: hudNavStripMode,
                    wocMapBar: wocHudCoexist,
                    showTurn: navShowTurnEff,
                    wocLanes,
                    eta: etaHud,
                    distUnit: units.distUnit,
                });
                this.lastHudNavKey = nk;
            }
            this._setVisible('hud_nav', true);
            this._upload('hud_nav');
        } else {
            this._setVisible('hud_nav', false);
        }

        // 2d. HUD PRIORITY-1 CID 3D JUNCTION VIEW (above lane bar) + PRIORITY-2 CARPLAY JUNCTION CROP SYNC
        if (showHudCidJunc && cidJuncObj) {
            const lHudJ = this._ensureOrLocal('hud_junction', Object.assign({
                target: 'hud', klass: 'overlay', contend: false, visible: true, z: 14,
            }, hudJuncRect));
            const jk = String(cidJuncObj.hash || '') + '|' + hudJuncRect.w + 'x' + hudJuncRect.h;
            const changed = jk !== this.lastHudJuncKey || !lHudJ.prevBuf;
            if (changed) {
                this._paintHudJunction(lHudJ.cv, cidJuncObj);
                this.lastHudJuncKey = jk;
            }
            // Stable hash and a live backing layer need no full-buffer comparison.
            if (changed || !lHudJ.visible) {
                const before = this.bytesSent;
                this._upload('hud_junction', !lHudJ.visible);
                this.lastSummary.junctionSubmitted = this.bytesSent > before;
            }
            this._setVisible('hud_junction', true);
        } else {
            this._setVisible('hud_junction', false);
        }
        if (typeof model.syncHudJunctionCrop === 'function') {
            model.syncHudJunctionCrop({
                on: wantCarplayHudJunc,
                preview: false,
                x: hudJuncRect.x,
                y: hudJuncRect.y,
                w: hudJuncRect.w,
                h: hudJuncRect.h,
            });
        }

        // Native and recognized CID rows share the same grid. Uncertain rows keep the cutout.
        // In WOC HUD coexist mode, lanes are folded inside hud_nav so standalone hud_cid_lane stays hidden.
        if (showHudNativeLane && !wocHudCoexist) {
            const lHudL = this._ensureOrLocal('hud_cid_lane', Object.assign({
                target: 'hud', klass: 'overlay', contend: false, visible: true, z: 15,
            }, hudLaneRect));
            const lk = 'nat|' + hudNavKey({ lanes: hn.show.lanes }) + '|' + hudLaneRect.w + 'x' + hudLaneRect.h;
            if (lk !== this.lastHudCidLaneKey || !lHudL.prevBuf) {
                drawHudLaneLayer(lHudL.cv, hn.show.lanes);
                this.lastHudCidLaneKey = lk;
            }
            this._setVisible('hud_cid_lane', true);
            this._upload('hud_cid_lane');
        } else if (showHudCidLane && cidLaneObj && !wocHudCoexist) {
            const lHudL = this._ensureOrLocal('hud_cid_lane', Object.assign({
                target: 'hud', klass: 'overlay', contend: false, visible: true, z: 15,
            }, hudLaneRect));
            const fixed = laneGrid;
            const mixed = fixed && cidLaneObj.lanes.some(l => l.glyphW > 0);
            const row = fixed ? { lanes: cidLaneObj.lanes, cid: mixed ? cidLaneObj : null } : null;
            const lk = (fixed ? 'grid|' + hudNavKey({ lanes: row }) + (mixed ? '|' + cidLaneObj.hash : '') : String(cidLaneObj.hash || '')) +
                '|' + hudLaneRect.w + 'x' + hudLaneRect.h;
            if (lk !== this.lastHudCidLaneKey || !lHudL.prevBuf) {
                if (fixed) drawHudLaneLayer(lHudL.cv, row);
                else this._paintCidLaneBar(lHudL.cv, cidLaneObj.rgba, cidLaneObj.w, cidLaneObj.h, { mode: 'hud' });
                this.lastHudCidLaneKey = lk;
            }
            this._setVisible('hud_cid_lane', true);
            this._upload('hud_cid_lane');
        } else {
            this._setVisible('hud_cid_lane', false);
        }

        // 2f. 30s IN-CAR HUD ALIGNMENT CROSSHAIR OVERLAY
        if (hudCalibActive && !hudPopup) {
            const lCal = this._ensureOrLocal('hud_calib', {
                target: 'hud', klass: 'overlay', contend: false,
                x: 120, y: 92, w: 568, h: 300, visible: true, z: 16,
            });
            this._paintHudCalibration(lCal.cv, 120, 92, hudX, hudTopY, hudJuncRect, hudLaneRect);
            this._setVisible('hud_calib', true);
            this._upload('hud_calib');
        } else {
            this._dropLayer('hud_calib');
        }

        // 3. MAP SLOT SIDE-BOTTOM OVERLAYS (0x100, contend: false — optional Map-Slot-Only mode)
        if (showMapOverlay) {
            if (showBelowSpeed) {
                const msRect = {
                    x: clamp(MAP_SPEED_RECT.x + cx, 8, 32),
                    y: clamp(MAP_SPEED_RECT.y + cy, 313, 335),
                    w: MAP_SPEED_RECT.w,
                    h: MAP_SPEED_RECT.h,
                };
                const lMapSpd = this._ensureOrLocal('map_speed', {
                    target: 'map', klass: 'overlay', contend: false,
                    x: msRect.x, y: msRect.y, w: msRect.w, h: msRect.h,
                    visible: true, z: 20,
                });
                this._paintBelowSpeed(lMapSpd.cv, hero, heroCol, heroUnitCol, subText, subCol, subBolt, bsGearStr, gearDisplay === 'below_speed', 84, showBsLine1, showBsLine2);
                this._setVisible('map_speed', true);
                this._upload('map_speed');
            } else {
                this._setVisible('map_speed', false);
            }

            const mlRect = {
                x: clamp(MAP_LEFT_RECT.x + cx, 176, 204),
                y: clamp(MAP_LEFT_RECT.y + cy, 368, 392),
                w: MAP_LEFT_RECT.w,
                h: MAP_LEFT_RECT.h,
            };
            const lMapLeft = this._ensureOrLocal('map_left', {
                target: 'map', klass: 'overlay', contend: false,
                x: mlRect.x, y: mlRect.y, w: mlRect.w, h: mlRect.h,
                visible: cornerLeftMode !== 'off', z: 20,
            });
            if (cornerLeftMode !== 'off') {
                this._paintMapLeft(lMapLeft.cv, t, units, cornerLeftMode, tempThresh);
                this._setVisible('map_left', true);
                this._upload('map_left');
            } else {
                this._setVisible('map_left', false);
            }

            const mrRect = {
                x: clamp(MAP_RIGHT_RECT.x + cx, 664, 696),
                y: clamp(MAP_RIGHT_RECT.y + cy, 362, 386),
                w: MAP_RIGHT_RECT.w,
                h: MAP_RIGHT_RECT.h,
            };
            const alertMap = activeAlert;
            const gearOnMapRight = gearDisplay === 'next_to_d' ? dGearText : '';
            const showMapRight = Boolean(showBrakeRail || cornerRightMode !== 'off' || gearOnMapRight || alertMap);
            const lMapRight = this._ensureOrLocal('map_right', {
                target: 'map', klass: 'overlay', contend: false,
                x: mrRect.x, y: mrRect.y, w: mrRect.w, h: mrRect.h,
                visible: showMapRight, z: 20,
            });
            if (showMapRight) {
                this._paintMapRight(
                    lMapRight.cv, gearOnMapRight, t, units, cornerRightMode,
                    showBrakeRail, brakeMode === 'bar_num' && (brakeLit === 0 || !brakeHold),
                    fg, brakeLit, Boolean(t.absActive), alertMap, iceChargeKw
                );
                this._setVisible('map_right', true);
                this._upload('map_right');
            } else {
                this._setVisible('map_right', false);
            }
        } else {
            MAP_LAYER_NAMES.forEach((n) => this._setVisible(n, false));
        }

        // 3b. PURE NATIVE MODE (0x100, 1088x480, contend: false) TURN CARD & ETA PILL
        if (showNativeMapTurnCard || (previewMap && previewTurn)) {
            const tcNx = clamp(Number(s.turnCardNudgeX) || 0, -520, 520);
            const tcNy = clamp(Number(s.turnCardNudgeY) || 0, -18, 500);
            const tcW = Math.min(1080, Math.round(MAP_TURN_CARD_BASE.w * turnCardScale));
            const tcH = Math.min(220, Math.round(MAP_TURN_CARD_BASE.h * turnCardScale));
            const tcX = clamp(544 - Math.round(tcW / 2) + cx + tcNx, 4, 1084 - tcW);
            const tcY = clamp(MAP_TURN_CARD_BASE.y + cy + tcNy, 0, 480 - tcH);
            if (previewMap && previewTurn) mark('map', { x: tcX, y: tcY, w: tcW, h: tcH }, 'turn', showNativeMapTurnCard);
            if (showNativeMapTurnCard) {
                const lMtc = this._ensureOrLocal('map_turn_card', {
                    target: 'map', klass: 'overlay', contend: false,
                    x: tcX, y: tcY, w: tcW, h: tcH, visible: true, z: 22,
                });
                const mtk = [hudNavKey(turnCardGuide), turnCardPlate, turnCardAlign, turnCardTextOffsetX, tcW + 'x' + tcH, getLanguage()].join('|');
                if (mtk !== lMtc._renderedKey || (this.cr && !lMtc.prevBuf)) {
                    this._paintClusterTurnCard(lMtc.cv, turnCardGuide, units, turnCardPlate, turnCardScale, turnCardAlign, turnCardTextOffsetX);
                    lMtc._renderedKey = mtk;
                }
                this._setVisible('map_turn_card', true);
                this._upload('map_turn_card');
            }
        }
        if (!showNativeMapTurnCard) {
            this._setVisible('map_turn_card', false);
        }

        if (showNativeMapEtaPill || (previewMap && preview === 'eta_pill')) {
            const epNx = clamp(Number(s.etaPillNudgeX) || 0, -520, 520);
            const epNy = clamp(Number(s.etaPillNudgeY) || 0, -560, 60);
            const epW = Math.min(1080, Math.round(MAP_ETA_PILL_BASE.w * etaPillScale));
            const epH = Math.min(120, Math.round(MAP_ETA_PILL_BASE.h * etaPillScale));
            const epX = clamp(544 - Math.round(epW / 2) + cx + epNx, 4, 1084 - epW);
            const epY = clamp(MAP_ETA_PILL_BASE.y - Math.round((epH - MAP_ETA_PILL_BASE.h) / 2) + cy + epNy, 0, 480 - epH);
            if (previewMap && preview === 'eta_pill') mark('map', { x: epX, y: epY, w: epW, h: epH }, 'eta', showNativeMapEtaPill);
            if (showNativeMapEtaPill) {
                const lMep = this._ensureOrLocal('map_eta_pill', {
                    target: 'map', klass: 'overlay', contend: false,
                    x: epX, y: epY, w: epW, h: epH, visible: true, z: 21,
                });
                const remMinKey = typeof clusterEtaObj.remainSec === 'number' ? Math.round(clusterEtaObj.remainSec / 60) : -1;
                const remKmKey = typeof clusterEtaObj.remainMeters === 'number' ? Math.round(clusterEtaObj.remainMeters / 100) : -1;
                const mepk = [clusterEtaObj.text || '', remMinKey, remKmKey, units.distUnit, etaPillPlate, epW, epH, getLanguage()].join('|');
                if (mepk !== lMep._renderedKey || (this.cr && !lMep.prevBuf)) {
                    this._paintClusterEtaPill(lMep.cv, clusterEtaObj, units, etaPillPlate, etaPillScale);
                    lMep._renderedKey = mepk;
                }
                this._setVisible('map_eta_pill', true);
                this._upload('map_eta_pill');
            }
        }
        if (!showNativeMapEtaPill) {
            this._setVisible('map_eta_pill', false);
        }
        if (preview === 'cluster_all' && panelAllowed) {
            for (const x of [394, 1406]) mark('panel', { x: x + cx, y: 432 + cy, w: 120, h: 48 }, 'guide', false);
        }
        if (preview === 'hud_all' && !hudYieldedToNav && !wocHudOn && !hudPauseInSport && !hudJunctionActive) {
            mark('hud', { x: roadX, y: roadY, w: HUD_ROAD_W, h: HUD_ROAD_H }, 'road', showHudRoad);
            mark('hud', { x: navX, y: navY, w: navW, h: navH }, 'nav', showOwnHudNav);
            // Match the exact live single-row lane geometry. Never move a live lane for the preview.
            const previewMinLaneY = Math.max(minNavY + navH + 8, singleRowRigidLaneFloor);
            const previewFloorY = Math.max(220, Math.min(previewMinLaneY, maxLaneY));
            const sampleLane = showAnyHudLane ? hudLaneRect : Object.assign({}, hudLaneRect, {
                y: clamp(baseLaneY + hy, previewFloorY, maxLaneY),
            });
            mark('hud', sampleLane, 'lane', showAnyHudLane);
        }
        if (preview) this._drawStudio(samples, s, units);
        else this.clearStudio();
    }

    clearStudio() {
        if (this._studioCount) this._drawStudio([], {}, {});
    }

    _drawStudio(samples, s, units) {
        const guide = { kind: 'turn', dir: 'RIGHT', road: tr('Example road'), dist: '300', unit: 'm' };
        const count = samples.length;
        for (let i = 0; i < Math.max(count, this._studioCount || 0); i++) {
            const name = 'studio_' + i, item = samples[i], old = this.layers[name];
            if (old && (!item || old.target !== item.target)) {
                this._setVisible(name, false);
                if (this.cr && this.cr.drop) this.cr.drop(old.ref);
                delete this.layers[name];
            }
            if (!item) continue;
            const layer = this._ensureOrLocal(name, Object.assign({ target: item.target, z: 24, visible: true }, item.rect));
            if (!layer) continue;
            const cv = layer.cv, kind = item.kind;
            const key = [kind, item.live, s.turnCardTextOffsetX, s.turnCardAlign, s.turnCardScale,
                s.turnCardPlate, s.etaPillPlate, s.etaPillScale, s.speedPlate, s.speedFontStyle,
                units.distUnit, getLanguage()].join('|');
            if (layer._studioKey === key) continue;
            cv.clear(COL.clear);
            if (!item.live) {
                if (kind === 'turn') this._paintClusterTurnCard(cv, guide, units, s.turnCardPlate || 'glass_light',
                    scaleFactorOf(s.turnCardScale), s.turnCardAlign, s.turnCardTextOffsetX);
                if (kind === 'eta') this._paintClusterEtaPill(cv, { text: '18:36', remainSec: 1560, remainMeters: 18500 },
                    units, s.etaPillPlate || 'glass_light', scaleFactorOf(s.etaPillScale));
                if (kind === 'speed') this._paintClusterSpeed(cv, formatSpeed(0, units, 0), true,
                    Math.round(84 * scaleFactorOf(s.speedScale)), s.speedPlate, s.speedFontStyle, false);
                if (kind === 'digit') this._paintGearNextToD(cv, '8');
                if (kind === 'gear') drawTextBoldShadow(cv, 'D8', cv.w / 2, 30, 26, COL.white, { font: 'bold', align: 'center' });
                if (kind === 'road') drawHudRoadBanner(cv, guide);
                if (kind === 'nav') drawHudNav(cv, guide, { hideRoad: true, compact: true });
                if (kind === 'lane') drawHudLaneLayer(cv, {
                    lanes: ['LEFT','STRAIGHT_ON','STRAIGHT_ON','STRAIGHT_ON','RIGHT'].map((dir, j) =>
                        ({ follow: dir, follows: [dir], others: [], hi: j > 0 && j < 4 }))
                });
            }
            const blue = [62,192,255,235];
            for (let x = 0; x < cv.w; x += 10) {
                cv.fillRect(x, 0, 6, 2, blue);
                cv.fillRect(x, cv.h - 2, 6, 2, blue);
            }
            for (let y = 0; y < cv.h; y += 10) {
                cv.fillRect(0, y, 2, 6, blue);
                cv.fillRect(cv.w - 2, y, 2, 6, blue);
            }
            if (!item.live && cv.w >= 64) {
                cv.fillRect(1, 1, 58, 16, [4,38,70,245]);
                drawTextClean(cv, tr('Preview'), 30, 14, 12, blue, { font: 'bold', align: 'center' });
            }
            this._upload(name);
            layer._studioKey = key;
        }
        this._studioCount = count;
    }

    _ensureOrLocal(name, opts) {
        let finalOpts = opts;
        if (this._mClusterModeActive && opts && opts.target === 'panel' && (opts.y + opts.h) > M_SAFE_BOTTOM) {
            finalOpts = Object.assign({}, opts, { y: Math.max(0, M_SAFE_BOTTOM - opts.h) });
        }
        if (this.cr) return this._ensureLayer(name, finalOpts);
        const iw = (finalOpts.iw > 0) ? finalOpts.iw : finalOpts.w;
        const ih = (finalOpts.ih > 0) ? finalOpts.ih : finalOpts.h;
        const useShared = Boolean(finalOpts.sharedCanvas && iw === RW_FG_W && ih === RW_FG_H);
        const existing = this.layers[name];
        if (!existing || existing.rect.w !== finalOpts.w || existing.rect.h !== finalOpts.h ||
            (existing.texW || existing.rect.w) !== iw || (existing.texH || existing.rect.h) !== ih) {
            this.layers[name] = {
                ref: existing ? existing.ref : (Object.keys(this.layers).length + 1),
                target: finalOpts.target,
                rect: { x: finalOpts.x, y: finalOpts.y, w: finalOpts.w, h: finalOpts.h },
                texW: iw,
                texH: ih,
                sharedCanvas: useShared,
                cv: useShared ? this._getRwSharedCanvas() : new Canvas(iw, ih),
                prevBuf: null,
                visible: finalOpts.visible !== false,
                _hasPixels: false,
                _connEpoch: this._crConnEpoch,
                _layoutSig: '',
                _profileSig: '',
            };
        } else {
            existing.rect.x = finalOpts.x;
            existing.rect.y = finalOpts.y;
            if (useShared) {
                existing.sharedCanvas = true;
                existing.cv = this._getRwSharedCanvas();
            } else if (finalOpts.visible !== false && !existing.cv) {
                this._ensureLayerCanvas(existing);
            }
        }
        return this.layers[name];
    }

    _paintBelowSpeed(cv, hero, heroCol, heroUnitCol, subText, subCol, subBolt, gearStr, reserveGearSlot, heroRightX, showLine1, showLine2, plateStyle) {
        cv.clear(COL.clear);
        const style = resolvePlateStyle(plateStyle, 'none');
        if (style !== 'none') {
            paintNaturalGlassPlate(cv, 14, { style });
        }
        const drawL1 = showLine1 !== false;
        const drawL2 = showLine2 !== false;
        const baseRx = typeof heroRightX === 'number' ? heroRightX : 108;
        const heroValStr = String(hero.value || '');
        const heroValW = cv.textWidth(heroValStr, 44, { font: 'num' });
        const heroBoltH = 28;
        const heroBoltW = hero.bolt ? (boltWidth(heroBoltH) + 5) : 0;
        const rx = drawL1 ? Math.max(baseRx, 6 + heroBoltW + Math.ceil(heroValW)) : baseRx;
        if (drawL1) {
            if (hero.bolt) {
                const bx = Math.max(4, Math.round(rx - heroValW - heroBoltW));
                drawLightningBolt(cv, bx, 13, heroCol, heroBoltH);
            }
            drawTextOutline(cv, heroValStr, rx, 43, 44, heroCol, { font: 'num', align: 'right' });
            const unitSize = String(hero.unit || '').length > 6 ? 17 : 21;
            drawTextOutline(cv, hero.unit, rx + 7, 39, unitSize, heroUnitCol || COL.softBlue, { font: 'bold', align: 'left' });
        }

        const line2Y = drawL1 ? 75 : 44;
        if (drawL2) {
            const subBoltH = 17;
            const subBoltPad = subBolt ? (boltWidth(subBoltH) + 4) : 0;
            if (reserveGearSlot) {
                const sFit = fitTextLine(cv, subText, Math.max(40, rx + 16 - subBoltPad), [21, 19, 17, 15], 'bold');
                const sw = drawTextOutline(cv, sFit.text, rx + 22, line2Y, sFit.size, subCol, { font: 'bold', align: 'right' });
                if (subBolt) {
                    const bx = Math.max(2, Math.round(rx + 22 - sw - subBoltPad));
                    drawLightningBolt(cv, bx, line2Y - subBoltH + 1, subCol, subBoltH);
                }
                if (gearStr) {
                    drawTextOutline(cv, gearStr, rx + 32, line2Y, 22, COL.white, { font: 'bold', align: 'left' });
                }
            } else {
                const sFit = fitTextLine(cv, subText, Math.max(40, cv.w - 12 - subBoltPad), [22, 20, 18, 16], 'bold');
                if (subBolt) {
                    const tw = cv.textWidth(sFit.text, sFit.size, { font: 'bold' });
                    const totalW = subBoltPad + tw;
                    const x0 = Math.max(4, Math.round((cv.w - totalW) / 2));
                    drawLightningBolt(cv, x0, line2Y - subBoltH + 1, subCol, subBoltH);
                    drawTextOutline(cv, sFit.text, x0 + subBoltPad, line2Y, sFit.size, subCol, { font: 'bold', align: 'left' });
                } else {
                    drawTextOutline(cv, sFit.text, Math.round(cv.w / 2), line2Y, sFit.size, subCol, { font: 'bold', align: 'center' });
                }
            }
        } else if (gearStr) {
            drawTextOutline(cv, gearStr, Math.round(cv.w / 2), line2Y, 24, COL.white, { font: 'bold', align: 'center' });
        }
    }

    _paintGearNextToD(cv, digitStr) {
        cv.clear(COL.clear);
        if (!digitStr) return;
        drawTextOutline(cv, digitStr, 0, 46, 38, COL.white, { font: 'bold', align: 'left' });
        // Trim left glyph side-bearing so the first visible ink pixel sits flush at x=0
        // (panel x=1461, literally 1px outside KOMBI4 GEAR_WIN 1380..1460) for tightest safe spacing to 'D'.
        const d = cv.d;
        const w = cv.w;
        const h = cv.h;
        let minX = w;
        for (let y = 0; y < h; y++) {
            const row = y * w * 4;
            for (let x = 0; x < minX; x++) {
                if (d[row + x * 4 + 3] > 0) {
                    minX = x;
                    break;
                }
            }
        }
        if (minX > 0 && minX < w) {
            for (let y = 0; y < h; y++) {
                const row = y * w * 4;
                for (let x = 0; x < w; x++) {
                    const dst = row + x * 4;
                    if (x + minX < w) {
                        const src = row + (x + minX) * 4;
                        d[dst] = d[src];
                        d[dst + 1] = d[src + 1];
                        d[dst + 2] = d[src + 2];
                        d[dst + 3] = d[src + 3];
                    } else {
                        d[dst] = 0;
                        d[dst + 1] = 0;
                        d[dst + 2] = 0;
                        d[dst + 3] = 0;
                    }
                }
            }
        }
    }

    /**
     * Option A: Unboxed OEM two-row stacked interior cabin temperature (`51x50` at 1488..1539),
     * matching `12V` and `SOC` micro-header hierarchy, with HVAC thermal color coding:
     *   - `'cooling'` (AC cooling) -> Blue (`#5bc8ff`)
     *   - `'heating'` (Heating/Defrost) -> Orange (`#ff9f43`)
     *   - `'fan'` / `'off'` / `null` -> White (`#f2f5fa`)
     */
    _paintCabinTemp(cv, cabinTempC, units, hvacMode) {
        cv.clear(COL.clear);
        const tf = formatTemp(cabinTempC, units);
        const numPart = String(tf.value);
        const unitPart = tf.unit;
        const pal = cabinHvacPalette(hvacMode);
        const cx = Math.round(cv.w / 2);

        drawTextOutline(cv, tr('CABIN'), cx, 17, 11, '#9ab0c9', { font: 'bold', align: 'center' });

        let numSz = 20;
        let unitSz = 14;
        let nw = cv.textWidth(numPart, numSz, { font: 'bold' });
        let uw = cv.textWidth(unitPart, unitSz, { font: 'bold' });
        if (nw + uw + 1 > cv.w - 3) {
            numSz = 18;
            unitSz = 13;
            nw = cv.textWidth(numPart, numSz, { font: 'bold' });
            uw = cv.textWidth(unitPart, unitSz, { font: 'bold' });
        }
        const total = nw + uw + 1;
        const x0 = Math.max(1, Math.round(cx - total / 2));
        drawTextOutline(cv, numPart, x0, 42, numSz, pal.val, { font: 'bold', align: 'left' });
        drawTextOutline(cv, unitPart, x0 + nw + 1, 42, unitSz, pal.unit, { font: 'bold', align: 'left' });
    }

    /**
     * PHEV-only HV Battery State of Charge (%) centered in the upper dark pocket of the bottom-right HV battery gauge,
     * with the 'SOC' micro-label tucked tightly above the digits and ample clearance above the '50' mark.
     */
    _paintHvSocGauge(cv, soc) {
        cv.clear(COL.clear);
        const pct = clamp(Math.round(soc), 0, 100);
        const col = pct <= 10 ? COL.red : (pct <= 20 ? COL.amber : COL.white);
        drawTextOutline(cv, 'SOC', 46, 20, 13, COL.tagBlue, { font: 'bold', align: 'center' });
        drawTextOutline(cv, pct + '%', 46, 47, 29, col, { font: 'num', align: 'center' });
    }

    _paintBrakeRail(cv, fg, litCount, absActive, showNum, brakeBar, iceChargeKw, iceChargeLit, skipSegments) {
        cv.clear(COL.clear);
        const SEG_N = 20;
        const barX0 = 2;
        const barX1 = 294;
        const segW = (barX1 - barX0) / SEG_N;
        const chgLit = (litCount === 0 && typeof iceChargeLit === 'number' && iceChargeLit > 0) ? iceChargeLit : 0;

        if (!skipSegments) {
            for (let i = 0; i < SEG_N; i++) {
                const sx1 = Math.round(barX1 - i * segW) - 1;
                const sx0 = Math.round(barX1 - (i + 1) * segW) + 2;
                let col = COL.railDim;
                if (litCount > 0 && i < litCount) {
                    col = i >= 13 ? COL.red : (i >= 6 ? COL.orange : COL.amber);
                } else if (chgLit > 0 && (SEG_N - 1 - i) < chgLit) {
                    col = COL.cyan;
                }
                cv.fillRect(sx0, 21, Math.max(2, sx1 - sx0), 7, col);
            }
        }

        if (litCount > 0 && showNum) {
            const hasBar = typeof brakeBar === 'number' && isFinite(brakeBar) && brakeBar >= 1.5;
            const valStr = hasBar ? (Math.round(brakeBar) + ' bar') : (fg.toFixed(2) + 'g');
            const lbl = (absActive ? 'ABS ' : '') + valStr;
            const col = (fg >= 0.36 || absActive) ? COL.red : COL.amber;
            drawTextOutline(cv, lbl, 3, 15, 15, col, { font: 'bold', align: 'left' });
        } else if (chgLit > 0 && showNum && typeof iceChargeKw === 'number' && isFinite(iceChargeKw)) {
            drawLightningBolt(cv, 3, 2, COL.cyan);
            drawTextOutline(cv, 'CHG +' + iceChargeKw.toFixed(1) + ' kW', 14, 15, 15, COL.cyan, { font: 'bold', align: 'left' });
        }
    }

    _paintCornerLeft(cv, t, units, mode, coldOilOrThresh, isBev) {
        cv.clear(COL.clear);
        const maxW = Math.max(40, cv.w - 6);
        const thresh = (typeof coldOilOrThresh === 'object' && coldOilOrThresh)
            ? coldOilOrThresh
            : { coldOilC: Number(coldOilOrThresh) || 75, oilWarnC: 118, coolantWarnC: 108, gearboxWarnC: 105 };
        if (isBev && typeof t.oilTempC !== 'number' && typeof t.coolantTempC !== 'number') {
            const bt = formatTemp(t.battTempC, units);
            const btFit = fitTextLine(cv, tr('BAT') + ' ' + bt.text, maxW, [22, 20, 18, 16], 'bold');
            drawTextOutline(cv, btFit.text, 3, 24, btFit.size, COL.cyan, { font: 'bold', align: 'left' });

            const socStr = (typeof t.hvSocPct === 'number' && isFinite(t.hvSocPct))
                ? (Math.round(t.hvSocPct) + '%') : '--%';
            const socFit = fitTextLine(cv, tr('SOC') + ' ' + socStr, maxW, [22, 20, 18, 16], 'bold');
            drawTextOutline(cv, socFit.text, 3, 53, socFit.size, COL.softBlue, { font: 'bold', align: 'left' });
            return;
        }
        const oil = formatTemp(t.oilTempC, units);
        const isColdOil = typeof t.oilTempC === 'number' && t.oilTempC < thresh.coldOilC;
        const isHotOil = typeof t.oilTempC === 'number' && t.oilTempC >= thresh.oilWarnC;
        const colOil = isColdOil ? COL.icyBlue : (isHotOil ? COL.red : COL.white);
        const oilFit = fitTextLine(cv, tr('OIL') + ' ' + oil.text, maxW, [22, 20, 18, 16], 'bold');
        drawTextOutline(cv, oilFit.text, 3, 24, oilFit.size, colOil, { font: 'bold', align: 'left' });

        if (mode === 'oil_gbx') {
            const gbx = formatTemp(t.gearboxOilC, units);
            const colGbx = (typeof t.gearboxOilC === 'number' && t.gearboxOilC >= thresh.gearboxWarnC) ? COL.red : COL.softBlue;
            const gbxFit = fitTextLine(cv, tr('GBX') + ' ' + gbx.text, maxW, [21, 19, 17, 15], 'bold');
            drawTextOutline(cv, gbxFit.text, 3, 53, gbxFit.size, colGbx, { font: 'bold', align: 'left' });
        } else {
            const cool = formatTemp(t.coolantTempC, units);
            const colCool = (typeof t.coolantTempC === 'number' && t.coolantTempC >= thresh.coolantWarnC) ? COL.red : COL.softBlue;
            const coolFit = fitTextLine(cv, tr('CL') + ' ' + cool.text, maxW, [22, 20, 18, 16], 'bold');
            drawTextOutline(cv, coolFit.text, 3, 53, coolFit.size, colCool, { font: 'bold', align: 'left' });
        }
    }

    _paintCornerRight(cv, t, units, mode, thresholds) {
        cv.clear(COL.clear);
        const m = formatCornerRightMetric(t, units, mode, thresholds);
        // Unified horizontal single-row bottom layout for ALL bottom-right modes (12V %, HV SoC %, BAT, GBX, 12V V, IAT)
        // inside KOMBI4's safe pocket (x=1816..1914, y=646..712): keeps upper half (py<33, world y=646..678) 100% transparent
        // so BMW's cold-start "cold" label never overlaps, and stays strictly clear of EV_RANGE (<=1814) & SOC_GAUGE (<=642).
        const rightX = cv.w - 3;
        const gap = 4;
        let tagSz = 14;
        let tagW = cv.textWidth(m.tag, tagSz, { font: 'bold' });
        const maxValW = Math.max(34, rightX - 2 - tagW - gap);
        const valFit = fitTextLine(cv, m.valText, maxValW, [22, 20, 18, 16, 14], 'num');
        const valW = cv.textWidth(valFit.text, valFit.size, { font: 'num' });
        if (rightX - valW - gap - tagW < 2) {
            tagSz = 12;
            tagW = cv.textWidth(m.tag, tagSz, { font: 'bold' });
        }
        drawTextOutline(cv, valFit.text, rightX, 56, valFit.size, m.col, { font: 'num', align: 'right' });
        drawTextOutline(cv, m.tag, rightX - valW - gap, 55, tagSz, COL.tagGray, { font: 'bold', align: 'right' });
    }

    /**
     * Re-implemented OEM-scale Right-Wing Media Playback Widget (536x520 at 1244,88):
     *   - Gauge-edge translucent album-art backdrop filling the right-wing face cleanly (y=91..599, out to x=1772)
     *   - Enlarged 176x176 album artwork centered vertically at world (1376, 186) -> (1552, 362) for balanced margins
     *   - Track title (38 -> 35 -> 32px bold) + artist (31 -> 28 -> 25px) below artwork
     *   - Compact right-aligned remaining/PAUSED time (22px) above a '/' forward-slash cyan progress bar (356x12)
     */
    _drawMarqueeTitle(cv, tInfo, centerX, baselineY, maxW) {
        if (!tInfo || !tInfo.text) return;
        if (!tInfo.scrolling) {
            drawTextBoldShadow(cv, tInfo.text, centerX, baselineY, tInfo.size, COL.white, { font: 'bold', align: 'center' });
            return;
        }
        const stripW = maxW + 8;
        const stripH = 56;
        if (!this._marqueeCv || this._marqueeCv.w !== stripW || this._marqueeCv.h !== stripH) {
            this._marqueeCv = new Canvas(stripW, stripH);
        }
        const strip = this._marqueeCv;
        strip.clear(COL.clear);
        const stripBaseY = 42;
        drawTextBoldShadow(strip, tInfo.text, 4 - tInfo.offsetPx, stripBaseY, tInfo.size, COL.white, { font: 'bold', align: 'left' });

        // Soft 14px horizontal alpha fade on clipped edges
        const fadeW = 14;
        const fadeLeft = tInfo.offsetPx > 2;
        const fadeRight = tInfo.offsetPx < (tInfo.overflow - 2);
        const sd = strip.d;
        if (fadeLeft || fadeRight) {
            for (let y = 0; y < stripH; y++) {
                const rowOff = y * stripW * 4;
                if (fadeLeft) {
                    for (let x = 0; x < fadeW; x++) {
                        const aIdx = rowOff + x * 4 + 3;
                        if (sd[aIdx] > 0) sd[aIdx] = Math.round(sd[aIdx] * (x / fadeW));
                    }
                }
                if (fadeRight) {
                    for (let x = stripW - fadeW; x < stripW; x++) {
                        const aIdx = rowOff + x * 4 + 3;
                        if (sd[aIdx] > 0) sd[aIdx] = Math.round(sd[aIdx] * ((stripW - 1 - x) / fadeW));
                    }
                }
            }
        }

        const dstX0 = centerX - Math.round(stripW / 2);
        const dstY0 = baselineY - stripBaseY;
        const dd = cv.d;
        for (let y = 0; y < stripH; y++) {
            const dy = dstY0 + y;
            if (dy < 0 || dy >= cv.h) continue;
            const sRow = y * stripW * 4;
            const dRow = dy * cv.w * 4;
            for (let x = 0; x < stripW; x++) {
                const dx = dstX0 + x;
                if (dx < 0 || dx >= cv.w) continue;
                const si = sRow + x * 4;
                const sa = sd[si + 3];
                if (sa === 0) continue;
                const di = dRow + dx * 4;
                if (sa === 255 || dd[di + 3] === 0) {
                    dd[di] = sd[si];
                    dd[di + 1] = sd[si + 1];
                    dd[di + 2] = sd[si + 2];
                    dd[di + 3] = sa;
                } else {
                    const a = sa / 255;
                    const da = dd[di + 3] / 255;
                    const outA = a + da * (1 - a);
                    if (outA > 0) {
                        dd[di] = Math.round((sd[si] * a + dd[di] * da * (1 - a)) / outA);
                        dd[di + 1] = Math.round((sd[si + 1] * a + dd[di + 1] * da * (1 - a)) / outA);
                        dd[di + 2] = Math.round((sd[si + 2] * a + dd[di + 2] * da * (1 - a)) / outA);
                        dd[di + 3] = Math.round(outA * 255);
                    }
                }
            }
        }
    }

    _syncRwBackdrop(wantBg, spec, rwRect) {
        if (!wantBg || !spec) {
            this._setVisible('rw_backdrop', false);
            return { ok: true, bytes: 0, visible: false };
        }
        const lBg = this._ensureOrLocal('rw_backdrop', Object.assign({
            target: 'panel',
            visible: false,
            z: 10,
            iw: RW_BG_TEX_W,
            ih: RW_BG_TEX_H,
        }, rwRect));
        this._ensureLayerCanvas(lBg);
        const geom = spec.geom || DEFAULT_WING_GEOM;
        const geomId = spec.geomId || 'standard';
        const solidBaseAlpha = typeof spec.solidBaseAlpha === 'number' ? spec.solidBaseAlpha : 0;
        const cover = spec.cover && spec.cover.d && spec.cover.w === COVER_SIDE && spec.cover.h === COVER_SIDE ? spec.cover : null;
        let bgKey = '';
        if (spec.kind === 'solid') {
            bgKey = 'S|' + geomId + '|' + rwRect.x + ',' + rwRect.y + '|' + rwRect.w + 'x' + rwRect.h + '|' + solidBaseAlpha;
        } else if (cover) {
            const coverId = (cover.id !== undefined && cover.id !== null) ? String(cover.id) : '';
            const coverRevKey = (spec.coverRev !== undefined && spec.coverRev !== null) ? String(spec.coverRev) : '';
            bgKey = 'M|' + geomId + '|' + solidBaseAlpha + '|' + coverId + '|' + coverRevKey + '|' +
                rwRect.x + ',' + rwRect.y + '|' + rwRect.w + 'x' + rwRect.h;
        } else {
            bgKey = 'G|' + geomId + '|' + solidBaseAlpha + '|' + (spec.isIce ? 1 : 0) + '|' + (spec.hasMedia ? 1 : 0) + '|' +
                rwRect.x + ',' + rwRect.y + '|' + rwRect.w + 'x' + rwRect.h;
        }
        const bgResident = Boolean(lBg._hasPixels && lBg._connEpoch === this._crConnEpoch);
        if (bgKey === this._rwBackdropKey && bgResident) {
            this._setVisible('rw_backdrop', true);
            return { ok: true, bytes: 0, visible: true };
        }
        if (spec.kind === 'solid') {
            const buf = buildSolidWingBacking(RW_BG_TEX_W, RW_BG_TEX_H, {
                ox: rwRect.x, oy: rwRect.y, dispW: rwRect.w, dispH: rwRect.h,
                geom, geomId, alpha: solidBaseAlpha || 240,
            });
            if (buf && buf.length === lBg.cv.d.length) buf.copy(lBg.cv.d);
            else lBg.cv.clear(COL.clear);
        } else if (cover) {
            let bgBuf = null;
            if (this._backdropCache && this._backdropCache.sig === bgKey &&
                this._backdropCache.coverRef === cover.d &&
                this._backdropCache.buf && this._backdropCache.buf.length === lBg.cv.d.length) {
                bgBuf = this._backdropCache.buf;
            } else {
                bgBuf = buildStockBackdrop(cover, RW_BG_TEX_W, RW_BG_TEX_H, {
                    ox: rwRect.x,
                    oy: rwRect.y,
                    dispW: rwRect.w,
                    dispH: rwRect.h,
                    vx: 220,
                    vy: 274,
                    geom,
                    geomId,
                    solidBaseAlpha,
                    artCenterX: typeof spec.artCenterX === 'number' ? spec.artCenterX : undefined,
                    artCenterY: typeof spec.artCenterY === 'number' ? spec.artCenterY : undefined,
                });
                if (bgBuf && bgBuf.length === lBg.cv.d.length) {
                    this._backdropCache = { sig: bgKey, coverRef: cover.d, buf: bgBuf };
                }
            }
            if (bgBuf && bgBuf.length === lBg.cv.d.length) bgBuf.copy(lBg.cv.d);
            else lBg.cv.clear(COL.clear);
        } else {
            if (solidBaseAlpha > 0) {
                const buf = buildSolidWingBacking(RW_BG_TEX_W, RW_BG_TEX_H, {
                    ox: rwRect.x, oy: rwRect.y, dispW: rwRect.w, dispH: rwRect.h,
                    geom, geomId, alpha: solidBaseAlpha,
                });
                if (buf && buf.length === lBg.cv.d.length) buf.copy(lBg.cv.d);
                else lBg.cv.clear(COL.clear);
            } else {
                lBg.cv.clear(COL.clear);
            }
            const sx = RW_BG_TEX_W / rwRect.w;
            const sy = RW_BG_TEX_H / rwRect.h;
            paintRadialGlow(
                lBg.cv,
                Math.round(220 * sx),
                Math.round((98 + Math.round(COVER_SIDE / 2)) * sy),
                Math.round(138 * sx),
                spec.isIce ? [255, 130, 38] : [56, 178, 246],
                spec.hasMedia ? 38 : 24
            );
        }
        const up = this._upload('rw_backdrop', !lBg.visible);
        const ok = Boolean(!this.cr || !up || up.ok !== false);
        if (ok) {
            this._rwBackdropKey = bgKey;
            this._setVisible('rw_backdrop', true);
        }
        return { ok, bytes: up ? (up.bytes || 0) : 0, visible: ok };
    }

    _paintRightMedia(cv, media, titleInfoPre, ox, oy, showBackdropOpt, opts) {
        cv.clear(COL.clear);
        const o = opts || {};
        const isIce = Boolean(o.isIce);
        const offX = typeof o.offX === 'number' ? o.offX : 0;
        const offY = typeof o.offY === 'number' ? o.offY : 0;
        const drawMediaTxt = drawTextBoldShadow;
        const coverSide = COVER_SIDE; // 176
        const coverX = 132 - offX; // world x = rwRect.x + 132
        const coverY = 98 - offY;  // world y = rwRect.y + 98
        const fgCx = coverX + Math.round(coverSide / 2); // 220 - offX

        const hasMedia = Boolean(media && media.active && media.title);
        const showAlbum = Boolean(o.showAlbum && hasMedia && media.album);
        const cover = hasMedia ? media.cover : null;

        if (cover && cover.d && cover.w === coverSide && cover.h === coverSide) {
            blitCoverArt(cv, coverX, coverY, cover, 4);
        } else {
            const eqAccent = isIce ? COL.amberOrange : COL.icyBlue;
            const eqDim = [42, 54, 70, 175];
            cv.roundRect(coverX, coverY, coverSide, coverSide, 4, COL.tileBg);
            cv.strokeRoundRect(coverX, coverY, coverSide, coverSide, 4, 2, COL.tileRim);
            // BMW 6x6 equalizer vector placeholder (zero extra resident bitmap cache)
            const eqHeights = [3, 5, 6, 4, 5, 2];
            const eqCols = 6;
            const eqRows = 6;
            const cellW = 16;
            const cellH = 12;
            const gapX = 6;
            const gapY = 6;
            const gridW = eqCols * cellW + (eqCols - 1) * gapX;
            const gridH = eqRows * cellH + (eqRows - 1) * gapY;
            const gx0 = coverX + Math.round((coverSide - gridW) / 2);
            const gy0 = coverY + Math.round((coverSide - gridH) / 2);
            for (let col = 0; col < eqCols; col++) {
                const lit = eqHeights[col];
                for (let row = 0; row < eqRows; row++) {
                    const fromBottom = eqRows - 1 - row;
                    const cx0 = gx0 + col * (cellW + gapX);
                    const cy0 = gy0 + row * (cellH + gapY);
                    const isLit = fromBottom < lit;
                    cv.roundRect(cx0, cy0, cellW, cellH, 3, isLit ? eqAccent : eqDim);
                }
            }
        }

        if (!hasMedia) {
            this._mediaTitleBg = null;
            this._mediaFooterBg = null;
            drawMediaTxt(cv, tr('No Media Playing'), fgCx, 338 - offY, 30, COL.mediaSub, { font: 'bold', align: 'center' });
            drawMediaTxt(cv, tr('Press BC for Trip Info'), fgCx, 376 - offY, 21, COL.tagGray, { font: 'label', align: 'center' });
            return;
        }

        const titleSizes = showAlbum ? [33, 30, 28] : [38, 35, 32];
        const titleMaxW = showAlbum ? 390 : 392;
        const titleBaseY = (showAlbum ? 316 : 324) - offY;
        const tInfo = titleInfoPre || computeTitleMarquee(cv, media.title, titleMaxW, titleSizes, titleSizes[titleSizes.length - 1], 0);
        if (!o.skipTitle && o.staticKey && tInfo && tInfo.scrolling) {
            const bx0 = Math.max(0, fgCx - Math.round((titleMaxW + 8) / 2));
            const by0 = Math.max(0, titleBaseY - 42);
            const bw = Math.min(cv.w - bx0, titleMaxW + 8);
            const bh = Math.min(cv.h - by0, 56);
            const needBytes = bw * bh * 4;
            if (!this._mediaTitleBgBuf || this._mediaTitleBgBuf.length !== needBytes) {
                this._mediaTitleBgBuf = new Uint8Array(needBytes);
            }
            const stripBuf = this._mediaTitleBgBuf;
            const stride = cv.w * 4;
            const rowBytes = bw * 4;
            for (let y = 0; y < bh; y++) {
                const srcOff = (by0 + y) * stride + bx0 * 4;
                stripBuf.set(cv.d.subarray(srcOff, srcOff + rowBytes), y * rowBytes);
            }
            this._mediaTitleBg = { staticKey: o.staticKey, x0: bx0, y0: by0, w: bw, h: bh, fgCx, baseY: titleBaseY, maxW: titleMaxW, buf: stripBuf };
        } else {
            this._mediaTitleBg = null;
        }
        if (!o.skipTitle && tInfo && tInfo.text) {
            this._drawMarqueeTitle(cv, tInfo, fgCx, titleBaseY, titleMaxW);
        }

        const subRaw = media.artist || media.source || '';
        if (subRaw) {
            const aFit = fitTextLine(cv, subRaw, showAlbum ? 384 : 388, showAlbum ? [25, 23, 21] : [30, 27, 24], 'label');
            drawMediaTxt(cv, aFit.text, fgCx, (showAlbum ? 350 : 366) - offY, aFit.size, '#dde3ec', { font: 'label', align: 'center' });
        }

        if (showAlbum) {
            const alFit = fitTextLine(cv, media.album, 376, [21, 19, 18], 'label');
            if (alFit.text) {
                drawMediaTxt(cv, alFit.text, fgCx, 380 - offY, alFit.size, '#a6b9cf', { font: 'label', align: 'center' });
            }
        }

        const barW = 356;
        const barX0 = fgCx - Math.round(barW / 2); // 42 - offX
        const barX1 = barX0 + barW;
        const barY = 424 - offY;
        const barH = 12;
        const remY = 412 - offY;
        const liveY = 416 - offY;

        if (o.staticKey) {
            const fx0 = Math.max(0, barX0 - 10);
            const fy0 = Math.max(0, 388 - offY);
            const fw = Math.min(cv.w - fx0, barW + 20);
            const fh = Math.min(cv.h - fy0, 54);
            const needBytes = fw * fh * 4;
            if (!this._mediaFooterBgBuf || this._mediaFooterBgBuf.length !== needBytes) {
                this._mediaFooterBgBuf = new Uint8Array(needBytes);
            }
            const footerBuf = this._mediaFooterBgBuf;
            const stride = cv.w * 4;
            const rowBytes = fw * 4;
            for (let y = 0; y < fh; y++) {
                const srcOff = (fy0 + y) * stride + fx0 * 4;
                footerBuf.set(cv.d.subarray(srcOff, srcOff + rowBytes), y * rowBytes);
            }
            this._mediaFooterBg = {
                staticKey: o.staticKey, x0: fx0, y0: fy0, w: fw, h: fh,
                barX0, barX1, barW, barY, barH, remY, liveY, showAlbum, isIce, buf: footerBuf,
            };
        } else {
            this._mediaFooterBg = null;
        }
        this._drawMediaFooter(cv, media, { barX0, barX1, barW, barY, barH, remY, liveY, showAlbum, isIce, skipProgBar: Boolean(o.skipProgBar), skipRemainText: Boolean(o.skipRemainText) });
    }

    _rwPageContentRect(page, opts) {
        const o = opts || {};
        if (page === 'media') {
            if (o.showBackdrop) return { x: 0, y: 0, w: RIGHT_WIDGET_BASE.w, h: RIGHT_WIDGET_BASE.h };
            return { x: 20, y: 76, w: 416, h: 376 };
        }
        if (page === 'trip') return { x: 10, y: 64, w: 432, h: 400 };
        if (page === 'tpms') return o.hasAlert ? { x: 0, y: 0, w: RIGHT_WIDGET_BASE.w, h: RIGHT_WIDGET_BASE.h } : { x: 12, y: 68, w: 428, h: 392 };
        if (page === 'charging') return { x: 12, y: 64, w: 428, h: 396 };
        if (page === 'junction3d') return { x: 12, y: 64, w: 428, h: 396 };
        return { x: 0, y: 0, w: RIGHT_WIDGET_BASE.w, h: RIGHT_WIDGET_BASE.h };
    }

    _resolveMediaDisplayTitle(media, now) {
        if (!media || !media.active || !media.title) {
            if (this._mediaThrottleTimer) { clearTimeout(this._mediaThrottleTimer); this._mediaThrottleTimer = null; }
            this._mediaTitleThrottle = { trackKey: '', dispTitle: '', dispSinceMs: 0, lastChangeAt: 0, pendingTitle: '' };
            return media;
        }
        const st = this._mediaTitleThrottle;
        const trackKey = media.trackBoundaryKey || [media.trackSinceMs || 0, media.artist || '', media.album || '', Math.floor(media.totalSec || -1)].join('|');
        const rawTitle = String(media.title || '');
        if (!st.dispTitle || st.trackKey !== trackKey) {
            if (this._mediaThrottleTimer) { clearTimeout(this._mediaThrottleTimer); this._mediaThrottleTimer = null; }
            st.trackKey = trackKey;
            st.dispTitle = rawTitle;
            st.dispSinceMs = media.titleSinceMs || media.trackSinceMs || now;
            st.lastChangeAt = now;
            st.pendingTitle = '';
            return Object.assign({}, media, { dispSinceMs: st.dispSinceMs });
        }
        if (rawTitle === st.dispTitle) {
            st.pendingTitle = '';
            return Object.assign({}, media, { dispSinceMs: st.dispSinceMs });
        }
        const elapsed = now >= st.lastChangeAt ? (now - st.lastChangeAt) : 1500;
        if (elapsed >= 1500) {
            if (this._mediaThrottleTimer) { clearTimeout(this._mediaThrottleTimer); this._mediaThrottleTimer = null; }
            st.dispTitle = rawTitle;
            st.dispSinceMs = now;
            st.lastChangeAt = now;
            st.pendingTitle = '';
            return Object.assign({}, media, { dispSinceMs: st.dispSinceMs });
        }
        st.pendingTitle = rawTitle;
        if (!this._mediaThrottleTimer) {
            const waitMs = Math.max(20, 1500 - elapsed);
            this._mediaThrottleTimer = setTimeout(() => {
                this._mediaThrottleTimer = null;
                if (st.pendingTitle && st.trackKey === trackKey) {
                    st.dispTitle = st.pendingTitle;
                    st.dispSinceMs = Date.now();
                    st.lastChangeAt = st.dispSinceMs;
                    st.pendingTitle = '';
                    if (typeof this.onMediaThrottleFlush === 'function') {
                        try { this.onMediaThrottleFlush(); } catch (e) { /* ignore */ }
                    }
                }
            }, waitMs);
            if (this._mediaThrottleTimer && typeof this._mediaThrottleTimer.unref === 'function') {
                this._mediaThrottleTimer.unref();
            }
        }
        return Object.assign({}, media, { title: st.dispTitle, dispSinceMs: st.dispSinceMs });
    }

    _canUseMediaRemainGpu(media, showAlbum) {
        const hasTimed = Boolean(media && media.active && media.title && typeof media.totalSec === 'number' && media.totalSec > 0 && typeof media.elapsedSec === 'number');
        if (!hasTimed || media.playing === false || !this._canUseGpuText()) return false;
        if (this._gpuTextFailedSlots.media_remain) return false;
        const rem = typeof media.remainSec === 'number' ? Math.max(0, media.remainSec) : Math.max(0, media.totalSec - media.elapsedSec);
        const remLabel = '-' + formatDuration(rem);
        if (!isGpuAsciiText(remLabel) || remLabel.length > 10) return false;
        const sz = showAlbum ? 20 : 21;
        const fk = 'panel|label|' + sz + '|1';
        if (this._gpuFontFailedKeys[fk]) return false;
        if (this._gpuFonts[fk]) return true;
        this._reclaimUnusedGpuFonts(false, 1);
        if (this._activeGpuFontCount() + 1 > 8) return false;
        // Pre-allocate invisible font resource only (no text layer shown until main card commits).
        return Boolean(this._ensureGpuFont('panel', 'label', sz, true));
    }

    _trySyncMediaRemainGpu(media, rwRect, showAlbum) {
        const hasTimed = Boolean(media && media.active && media.title && typeof media.totalSec === 'number' && media.totalSec > 0 && typeof media.elapsedSec === 'number');
        if (!hasTimed || media.playing === false || !this._canUseGpuText()) {
            this._hideGpuText('media_remain');
            return false;
        }
        const rem = typeof media.remainSec === 'number' ? Math.max(0, media.remainSec) : Math.max(0, media.totalSec - media.elapsedSec);
        const remLabel = '-' + formatDuration(rem);
        if (!isGpuAsciiText(remLabel) || remLabel.length > 10) {
            this._hideGpuText('media_remain');
            return false;
        }
        const sz = showAlbum ? 20 : 21;
        const ok = this._syncGpuText('media_remain', {
            target: 'panel', family: 'label', size: sz, singleFont: true,
            text: remLabel,
            rect: { x: rwRect.x + 258, y: rwRect.y + 390, w: 140, h: 28 },
            baselineY: rwRect.y + 412,
            align: 'right', color: this._rgbaNormOf('#e4eaf2'), z: 12, max: 12,
        });
        if (!ok) this._hideGpuText('media_remain');
        return ok;
    }

    _drawMediaFooter(cv, media, fbg) {
        const drawMediaTxt = drawTextBoldShadow;
        const remY = typeof fbg.remY === 'number' ? fbg.remY : 412;
        const liveY = typeof fbg.liveY === 'number' ? fbg.liveY : 416;
        if (typeof media.totalSec === 'number' && media.totalSec > 0 && typeof media.elapsedSec === 'number') {
            const frac = clamp(media.frac || 0, 0, 1);
            const fillW = Math.max(fbg.barH + 2, Math.round(fbg.barW * frac));
            if (!fbg.skipRemainText) {
                const rem = typeof media.remainSec === 'number' ? Math.max(0, media.remainSec) : Math.max(0, media.totalSec - media.elapsedSec);
                const remLabel = media.playing === false ? (tr('PAUSED') + '  -' + formatDuration(rem)) : ('-' + formatDuration(rem));
                drawMediaTxt(cv, remLabel, fbg.barX1, remY, fbg.showAlbum ? 20 : 21, media.playing === false ? COL.amber : '#e4eaf2', { font: 'label', align: 'right' });
            }

            if (!fbg.skipProgBar) {
                const playBarRgba = fbg.isIce ? [255, 118, 28, 255] : [69, 214, 255, 255];
                fillSlantBar(cv, fbg.barX0, fbg.barY, fbg.barW, fbg.barH, fbg.barW, COL.progTrack);
                fillSlantBar(cv, fbg.barX0, fbg.barY, fbg.barW, fbg.barH, fillW, media.playing === false ? [255, 179, 71, 255] : playBarRgba);
            }
        } else {
            const liveTag = media.playing === false ? tr('PAUSED') : (media.source || tr('LIVE AUDIO'));
            drawMediaTxt(cv, liveTag, fbg.barX1, liveY, 20, media.playing === false ? COL.amber : COL.mediaTime, { font: 'label', align: 'right' });
        }
    }

    _buildMediaKeys(media, rwRect, showMediaBackdrop, isIce, hasAlbumLine, titleInfo, useGpuMarquee, useGpuProg, useGpuRemain) {
        const hasTimed = Boolean(media && media.active && media.title && typeof media.totalSec === 'number' && media.totalSec > 0 && typeof media.elapsedSec === 'number');
        const remVal = hasTimed
            ? (typeof media.remainSec === 'number' ? Math.max(0, media.remainSec) : Math.max(0, media.totalSec - media.elapsedSec))
            : -1;
        const remKey = hasTimed ? Math.floor(remVal) : -1;
        const totKey = media && typeof media.totalSec === 'number' ? Math.floor(media.totalSec) : -1;
        const offKey = useGpuMarquee ? 'gpu' : (titleInfo ? (titleInfo.scrolling ? Math.round(titleInfo.offsetPx / 2) : 0) : 0);
        const titleTexKey = titleInfo ? (getLanguage() + '|' + titleInfo.size + '|' + titleInfo.text) : '';
        const mediaStaticKey = 'M|' + getLanguage() + '|' + rwRect.x + ',' + rwRect.y + '|' +
            (showMediaBackdrop ? 1 : 0) + '|' + (isIce ? 1 : 0) + '|' +
            (hasAlbumLine ? media.album : '') + '|' +
            (media
                ? [media.active ? 1 : 0, media.playing ? 1 : 0, media.title, media.artist,
                    media.source || '', media.coverRev,
                    media.cover && media.cover.id ? media.cover.id : '',
                    hasTimed ? 1 : 0, totKey].join('|')
                : 'none') + '|gm=' + (useGpuMarquee ? 1 : 0) + '|gp=' + (useGpuProg ? 1 : 0) + '|gr=' + (useGpuRemain ? 1 : 0);
        const footerKey = hasTimed ? (useGpuRemain ? 'gpu' : String(remKey)) : 'live';
        const rwKey = mediaStaticKey + '|f=' + footerKey + '|o=' + offKey;
        return { mediaStaticKey, footerKey, offKey, rwKey, hasTimed, titleTexKey };
    }

    _applyMediaPartial(lRw, media, titleInfo, keys, allowBlockSkip, skipProgBar, skipRemainText) {
        const offChanged = keys.offKey !== this._lastMediaOffKey;
        const footerChanged = keys.footerKey !== this._lastMediaFooterKey;
        if (!offChanged && !footerChanged) return 'partial';
        // Under socket backpressure, skip marquee ticks (keeping dirty state so latest frame sends on drain).
        const blockMarquee = Boolean(allowBlockSkip && this.cr && this.cr.blocked && offChanged);
        if (blockMarquee && !footerChanged) {
            return 'skipped';
        }
        const bg = this._mediaTitleBg;
        const fbg = this._mediaFooterBg;
        const titleOk = !offChanged || blockMarquee || Boolean(bg && bg.staticKey === keys.mediaStaticKey && titleInfo && titleInfo.scrolling);
        const footerOk = !footerChanged || Boolean(fbg && fbg.staticKey === keys.mediaStaticKey);
        if (!titleOk || !footerOk) return 'full';

        const stride = lRw.cv.w * 4;
        if (offChanged && !blockMarquee) {
            const rowBytes = bg.w * 4;
            for (let y = 0; y < bg.h; y++) {
                const dstOff = (bg.y0 + y) * stride + bg.x0 * 4;
                lRw.cv.d.set(bg.buf.subarray(y * rowBytes, (y + 1) * rowBytes), dstOff);
            }
            this._drawMarqueeTitle(lRw.cv, titleInfo, bg.fgCx, bg.baseY, bg.maxW);
            this._lastMediaOffKey = keys.offKey;
            this._uploadRect('rw_media', { x: bg.x0, y: bg.y0, w: bg.w, h: bg.h });
        }
        if (footerChanged) {
            const rowBytes = fbg.w * 4;
            for (let y = 0; y < fbg.h; y++) {
                const dstOff = (fbg.y0 + y) * stride + fbg.x0 * 4;
                lRw.cv.d.set(fbg.buf.subarray(y * rowBytes, (y + 1) * rowBytes), dstOff);
            }
            this._drawMediaFooter(lRw.cv, media, Object.assign({}, fbg, { skipProgBar: Boolean(skipProgBar), skipRemainText: Boolean(skipRemainText) }));
            this._lastMediaFooterKey = keys.footerKey;
            // Upload countdown text band and progress bar band independently,
            // each tight-cropped by _uploadRect so short titles send only changed digits/slivers.
            const textH = Math.min(fbg.h, 34);
            if (!skipRemainText) {
                this._uploadRect('rw_media', { x: fbg.x0, y: fbg.y0, w: fbg.w, h: textH });
            }
            if (!skipProgBar && fbg.h > textH) {
                this._uploadRect('rw_media', { x: fbg.x0, y: fbg.y0 + textH, w: fbg.w, h: fbg.h - textH });
            }
        }
        if (!blockMarquee) {
            this._rwPageKeys.rw_media = keys.rwKey;
            this.lastRightWidgetKey = keys.rwKey;
        }
        return 'partial';
    }

    renderMediaFast(mediaSnap, settingsObj, nowMs) {
        const ctx = this._lastMediaCtx;
        if (this._rwBlockedPending || (this._rwTargetPage && this._rwTargetPage !== 'media') ||
            (this._rwDeliveredPage && this._rwDeliveredPage !== 'media')) {
            this._marqueeDeferred = null;
            this._hideMarqueeGpu();
            this._hideGpuText('media_remain');
            return false;
        }
        if (!ctx || !ctx.panelAllowed || ctx.page !== 'media' || !this.lastSummary || !this.lastSummary.panelAllowed) {
            this._marqueeDeferred = null;
            this._hideMarqueeGpu();
            this._hideGpuText('media_remain');
            return false;
        }
        if (this.lastSummary.rightWidgetPage !== 'media') {
            this._marqueeDeferred = null;
            this._hideMarqueeGpu();
            this._hideGpuText('media_remain');
            return false;
        }
        const s = settingsObj || {};
        if (s.enabled === false) {
            this._marqueeDeferred = null;
            this._hideMarqueeGpu();
            this._hideGpuText('media_remain');
            return false;
        }
        const lRw = this.layers.rw_media;
        if (!lRw || !lRw.visible) {
            this._marqueeDeferred = null;
            this._hideMarqueeGpu();
            this._hideGpuText('media_remain');
            return false;
        }
        this._ensureLayerCanvas(lRw);
        const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
        const media = this._resolveMediaDisplayTitle(mediaSnap || null, now);
        const showMediaBackdrop = s.mediaBackdrop !== false;
        const showMediaAlbum = s.mediaShowAlbum === true;
        const hasAlbumLine = Boolean(showMediaAlbum && media && media.active && media.title && media.album);
        const isIce = Boolean(ctx.isIce);
        const tElapsed = media ? Math.max(0, now - (media.dispSinceMs || media.titleSinceMs || media.trackSinceMs || 0)) : 0;
        const titleMaxW = hasAlbumLine ? 390 : 392;
        const titleBaseY = hasAlbumLine ? 316 : 324;
        const titleInfo = (media && media.active && media.title)
            ? computeTitleMarquee(lRw.cv, media.title, titleMaxW, hasAlbumLine ? [33, 30, 28] : [38, 35, 32], hasAlbumLine ? 28 : 32, tElapsed)
            : null;
        this.mediaMarqueeActive = Boolean(titleInfo && titleInfo.scrolling && media.playing !== false);
        const titleRect = {
            x: ctx.rwRect.x + Math.max(0, 220 - Math.round((titleMaxW + 8) / 2)),
            y: ctx.rwRect.y + Math.max(0, titleBaseY - 42),
            w: titleMaxW + 8,
            h: MARQUEE_ASSET_H,
        };
        const wantGpuMarquee = Boolean(titleInfo && titleInfo.scrolling && this._canUseMarqueeGpu() && (Math.ceil(titleInfo.textW || 0) + 12) <= MARQUEE_ASSET_W);
        const deferHold = Boolean(this._marqueeDeferred && (this._isLayerQueued(lRw) || (this.cr && this.cr.blocked)));
        const useGpuMarquee = Boolean(wantGpuMarquee && !deferHold && this._ensureMarqueeGpu(titleRect));
        const hasTimedFast = Boolean(media && media.active && media.title && typeof media.totalSec === 'number' && media.totalSec > 0 && typeof media.elapsedSec === 'number');
        const progRectFast = { x: ctx.rwRect.x + 42, y: ctx.rwRect.y + 424, w: 356, h: 12 };
        const backdropChanged = Boolean(ctx.showMediaBackdrop) !== showMediaBackdrop;
        const canProgFast = Boolean(hasTimedFast && !this._mediaProgGpuFailed && this._canUseEffectGpu());
        const canRemainFast = this._canUseMediaRemainGpu(media, hasAlbumLine);
        const mKeys = this._buildMediaKeys(media, ctx.rwRect, showMediaBackdrop, isIce, hasAlbumLine, titleInfo, useGpuMarquee, canProgFast, canRemainFast);

        const bgSpec = {
            kind: showMediaBackdrop ? 'media' : 'solid',
            cover: (media && media.active && media.title) ? media.cover : null,
            coverRev: media ? media.coverRev : 0,
            hasMedia: Boolean(media && media.active && media.title),
            isIce,
            geom: ctx.wingGeom || DEFAULT_WING_GEOM,
            geomId: ctx.wingGeomId || 'standard',
            solidBaseAlpha: ctx.wingSolidAlpha || 0,
            artCenterX: ctx.wingArtCx,
        };
        const bgRes = this._syncRwBackdrop(showMediaBackdrop || Boolean(ctx.wantSolidBracketBg), bgSpec, ctx.rwRect);
        if (backdropChanged && bgRes.ok) ctx.showMediaBackdrop = showMediaBackdrop;

        let rwChanged = bgRes.bytes > 0;
        let upFast = null;
        const fgResident = Boolean(lRw._hasPixels && lRw._connEpoch === this._crConnEpoch);
        if (mKeys.rwKey !== this._rwPageKeys.rw_media || !fgResident || (this.cr && !lRw.prevBuf)) {
            let handledPartial = false;
            if (this._rwSharedCvOwner === 'rw_media' && (!this.cr || lRw.prevBuf) && mKeys.mediaStaticKey === this._lastMediaStaticKey) {
                const res = this._applyMediaPartial(lRw, media, titleInfo, mKeys, true, canProgFast, canRemainFast);
                if (res === 'skipped' || res === 'partial') {
                    handledPartial = true;
                    rwChanged = true;
                }
            }
            if (!handledPartial) {
                this._paintRightMedia(lRw.cv, media, titleInfo, ctx.rwRect.x, ctx.rwRect.y, showMediaBackdrop, {
                    isIce, showAlbum: hasAlbumLine, staticKey: mKeys.mediaStaticKey,
                    skipTitle: useGpuMarquee, skipProgBar: canProgFast, skipRemainText: canRemainFast,
                    offX: RW_FG_OX, offY: RW_FG_OY,
                });
                this._rwSharedCvOwner = 'rw_media';
                upFast = this._upload('rw_media', false);
                if (upFast && upFast.ok === false) {
                    this._rwPageKeys.rw_media = '';
                    this.lastRightWidgetKey = '';
                    this._lastMediaStaticKey = '';
                } else {
                    this._rwPageKeys.rw_media = mKeys.rwKey;
                    this.lastRightWidgetKey = mKeys.rwKey;
                    this._lastMediaStaticKey = mKeys.mediaStaticKey;
                    this._lastMediaFooterKey = mKeys.footerKey;
                    this._lastMediaOffKey = mKeys.offKey;
                }
                rwChanged = true;
            }
        }

        const fastCommitOk = Boolean(!upFast || upFast.ok !== false);
        const fastReadyForSub = Boolean(fastCommitOk);
        let gpuChanged = false;
        if (!fastCommitOk) {
            this._hideMarqueeGpu();
            this._hideMediaProgGpu();
            this._hideGpuText('media_remain');
        } else if (fastReadyForSub) {
            const actProgFast = Boolean(canProgFast && this._syncMediaProgGpu(progRectFast, media.frac || 0, media.playing === false, isIce));
            if (!actProgFast) this._hideMediaProgGpu();
            const actRemainFast = Boolean(canRemainFast && this._trySyncMediaRemainGpu(media, ctx.rwRect, hasAlbumLine));
            if (!actRemainFast) this._hideGpuText('media_remain');
            if ((canProgFast && !actProgFast) || (canRemainFast && !actRemainFast)) {
                const mKeysSubFb = this._buildMediaKeys(media, ctx.rwRect, showMediaBackdrop, isIce, hasAlbumLine, titleInfo, useGpuMarquee, actProgFast, actRemainFast);
                this._paintRightMedia(lRw.cv, media, titleInfo, ctx.rwRect.x, ctx.rwRect.y, showMediaBackdrop, {
                    isIce, showAlbum: hasAlbumLine, staticKey: mKeysSubFb.mediaStaticKey,
                    skipTitle: useGpuMarquee, skipProgBar: actProgFast, skipRemainText: actRemainFast,
                    offX: RW_FG_OX, offY: RW_FG_OY,
                });
                this._rwSharedCvOwner = 'rw_media';
                const subFbUp = this._upload('rw_media');
                if (subFbUp && subFbUp.ok === false) {
                    this._rwPageKeys.rw_media = '';
                    this.lastRightWidgetKey = '';
                    this._lastMediaStaticKey = '';
                } else {
                    this._rwPageKeys.rw_media = mKeysSubFb.rwKey;
                    this.lastRightWidgetKey = mKeysSubFb.rwKey;
                    this._lastMediaStaticKey = mKeysSubFb.mediaStaticKey;
                    this._lastMediaFooterKey = mKeysSubFb.footerKey;
                    this._lastMediaOffKey = mKeysSubFb.offKey;
                }
                rwChanged = true;
            }
            if (useGpuMarquee) {
                this._marqueeDeferred = null;
                gpuChanged = this._syncMarqueeGpu(titleRect, titleInfo, mKeys.titleTexKey, lRw);
                if (!gpuChanged && this._marqueeGpu && !this._marqueeGpu.visible) {
                    const mKeysFb = this._buildMediaKeys(media, ctx.rwRect, showMediaBackdrop, isIce, hasAlbumLine, titleInfo, false, actProgFast, actRemainFast);
                    this._paintRightMedia(lRw.cv, media, titleInfo, ctx.rwRect.x, ctx.rwRect.y, showMediaBackdrop, {
                        isIce, showAlbum: hasAlbumLine, staticKey: mKeysFb.mediaStaticKey,
                        skipTitle: false, skipProgBar: actProgFast, skipRemainText: actRemainFast,
                        offX: RW_FG_OX, offY: RW_FG_OY,
                    });
                    this._rwSharedCvOwner = 'rw_media';
                    const fbUp = this._upload('rw_media');
                    if (fbUp && fbUp.ok === false) {
                        this._rwPageKeys.rw_media = '';
                        this.lastRightWidgetKey = '';
                        this._lastMediaStaticKey = '';
                    } else {
                        this._rwPageKeys.rw_media = mKeysFb.rwKey;
                        this.lastRightWidgetKey = mKeysFb.rwKey;
                        this._lastMediaStaticKey = mKeysFb.mediaStaticKey;
                        this._lastMediaFooterKey = mKeysFb.footerKey;
                        this._lastMediaOffKey = mKeysFb.offKey;
                    }
                    rwChanged = true;
                }
            } else if (!deferHold) {
                this._marqueeDeferred = null;
                this._hideMarqueeGpu();
            }
        } else {
            this._hideMarqueeGpu();
            this._hideMediaProgGpu();
            this._hideGpuText('media_remain');
            if (canProgFast || canRemainFast || useGpuMarquee) {
                this._rwPageKeys.rw_media = '';
                this.lastRightWidgetKey = '';
                this._lastMediaStaticKey = '';
            }
        }
        if (this.lastSummary) {
            this.lastSummary.uploadKB = Math.round(this.bytesSent / 1024);
            this.lastSummary.layerKB = this._layerKBSummary();
            this.lastSummary.marqueeStats = Object.assign({}, this.marqueeStats, { gpu: Boolean(this.mediaMarqueeGpuActive) });
        }
        return Boolean(rwChanged || gpuChanged);
    }

    renderHudNavFast(hudNavSnap, settingsObj) {
        const ctx = this._lastHudNavCtx;
        if (!ctx || !hudNavSnap || !hudNavSnap.show) return false;
        const s = settingsObj || {};
        if (s.enabled === false) return false;
        const lHudNav = this.layers.hud_nav;
        if (!lHudNav || !lHudNav.visible) return false;
        const fastEta = ctx.wocHudCoexist
            ? ((hudNavSnap.eta && (hudNavSnap.eta.text || typeof hudNavSnap.eta.remainMeters === 'number')) ? hudNavSnap.eta : (ctx.etaHud || null))
            : null;
        const fastEtaKey = fastEta
            ? [fastEta.text || '', typeof fastEta.remainSec === 'number' ? Math.round(fastEta.remainSec / 60) : -1, typeof fastEta.remainMeters === 'number' ? Math.round(fastEta.remainMeters / 100) : -1, ctx.distUnit || 'km'].join(',')
            : '';
        const fastWocLanes = ctx.wocHudCoexist
            ? ((ctx.showHudNativeLane && hudNavSnap.show.lanes && Array.isArray(hudNavSnap.show.lanes.lanes) && hudNavSnap.show.lanes.lanes.length > 0)
                ? hudNavSnap.show.lanes
                : (ctx.wocLanes || null))
            : null;
        const fastWocLanesKey = fastWocLanes
            ? (hudNavKey({ lanes: fastWocLanes }) + (fastWocLanes.hash ? ('#' + fastWocLanes.hash) : ''))
            : '';
        const nk = hudNavKey(hudNavSnap.show) + '|hr=' + (ctx.showHudRoad ? 1 : 0) + '|sr=' + (ctx.stripWithRoad ? 1 : 0) +
            '|sm=' + Number(ctx.smallTurn) + '|c=' + (ctx.navCompact ? 1 : 0) + '|st=' + (ctx.hudNavStripMode ? 1 : 0) +
            '|wm=' + (ctx.wocHudCoexist ? 1 : 0) + '|sturn=' + (ctx.hudShowTurnOpt !== false ? 1 : 0) + '|wl=' + fastWocLanesKey + '|et=' + fastEtaKey + '|s=' + ctx.navW + 'x' + ctx.navH;
        if (nk !== this.lastHudNavKey || (this.cr && !lHudNav.prevBuf)) {
            drawHudNav(lHudNav.cv, hudNavSnap.show, {
                hideRoad: !ctx.hudNavStripMode || !ctx.stripWithRoad,
                smallTurn: ctx.smallTurn,
                compact: ctx.navCompact,
                strip: ctx.hudNavStripMode,
                wocMapBar: Boolean(ctx.wocHudCoexist),
                showTurn: ctx.hudShowTurnOpt !== false,
                wocLanes: fastWocLanes,
                eta: fastEta,
                distUnit: ctx.distUnit || 'km',
            });
            this.lastHudNavKey = nk;
            this._upload('hud_nav');
        }
        if (ctx.showHudNativeLane && !ctx.wocHudCoexist && ctx.hudLaneRect && hudNavSnap.show.lanes &&
            Array.isArray(hudNavSnap.show.lanes.lanes) && hudNavSnap.show.lanes.lanes.length > 0) {
            const lHudL = this.layers.hud_cid_lane;
            if (lHudL && lHudL.visible) {
                const lr = ctx.hudLaneRect;
                const lk = 'nat|' + hudNavKey({ lanes: hudNavSnap.show.lanes }) + '|' + lr.w + 'x' + lr.h;
                if (lk !== this.lastHudCidLaneKey || (this.cr && !lHudL.prevBuf)) {
                    drawHudLaneLayer(lHudL.cv, hudNavSnap.show.lanes);
                    this.lastHudCidLaneKey = lk;
                    this._upload('hud_cid_lane');
                }
            }
        }
        return true;
    }

    _smoothTripEfficiency(eff, profile, nowMs) {
        const e = eff || {};
        const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
        const st = this._effDisplay || (this._effDisplay = { numAtMs: 0, barFuelL100: null, barEvKmKwh: null, numFuelL100: null, numEvKmKwh: null, mode: '' });
        const modeKey = (profile && profile.isEv ? 'E' : 'F') + ':' + (e.isDfco ? 'D' : (e.evIsRegen ? 'R' : 'N'));
        const rawFuel = (typeof e.fuelLPer100km === 'number' && isFinite(e.fuelLPer100km) && e.fuelLPer100km > 0) ? e.fuelLPer100km : null;
        const rawEv = (typeof e.evKmPerKwh === 'number' && isFinite(e.evKmPerKwh) && e.evKmPerKwh > 0) ? e.evKmPerKwh : null;
        const immediate = (st.numAtMs === 0) || (now < st.numAtMs) || (modeKey !== st.mode) ||
            ((rawFuel === null) !== (st.barFuelL100 === null)) ||
            ((rawEv === null) !== (st.barEvKmKwh === null));
        if (immediate) {
            st.mode = modeKey;
            st.barFuelL100 = rawFuel;
            st.barEvKmKwh = rawEv;
            st.numFuelL100 = rawFuel;
            st.numEvKmKwh = rawEv;
            st.numAtMs = now;
        } else {
            // Responsive 250ms curved bar with light EMA (alpha=0.38)
            st.barFuelL100 = rawFuel !== null ? (st.barFuelL100 !== null ? (st.barFuelL100 * 0.62 + rawFuel * 0.38) : rawFuel) : null;
            st.barEvKmKwh = rawEv !== null ? (st.barEvKmKwh !== null ? (st.barEvKmKwh * 0.62 + rawEv * 0.38) : rawEv) : null;
            // Crisp 250ms numeric readout sampled from smoothed bar value (paired with 30FPS GPU arc interpolation)
            if ((now - st.numAtMs) >= 250) {
                st.numFuelL100 = st.barFuelL100;
                st.numEvKmKwh = st.barEvKmKwh;
                st.numAtMs = now;
            }
        }
        return Object.assign({}, e, {
            fuelLPer100km: st.numFuelL100,
            evKmPerKwh: st.numEvKmKwh,
            fuelBarLPer100km: st.barFuelL100,
            evBarKmPerKwh: st.barEvKmKwh,
        });
    }

    /**
     * Right-Wing Curved BMW Boomerang Efficiency Widget (chyiz-aligned + BEV/PHEV/ICE adaptive):
     */
    _paintRightTrip(cv, t, hero, profile, units, eff, tripArcTheme, opts) {
        cv.clear(COL.clear);
        const o = opts || {};
        const offX = typeof o.offX === 'number' ? o.offX : 0;
        const offY = typeof o.offY === 'number' ? o.offY : 0;
        const tel = t || {};
        const leftX = 26 - offX;
        const botLeft = 30 - offX;
        const botRight = 396 - offX;
        const midX = 212 - offX;
        const botCx = 213 - offX;
        const isBev = Boolean(profile && profile.vehicleType === 'bev');
        const isIce = Boolean(profile && profile.vehicleType === 'ice');
        const isPhev = Boolean(profile && profile.vehicleType === 'phev');
        const isEv = Boolean(profile && profile.isEv);
        const evMode = (units && units.evEffUnit) || 'mi_kwh';
        const fuelMode = (units && units.fuelEffUnit) || 'mpg_us';
        const isMiDist = units && units.distUnit === 'mi';
        const dScale = isMiDist ? 0.6213711922 : 1;
        const dUnit = isMiDist ? ' mi' : ' km';
        const isDfco = Boolean(!isEv && eff && eff.isDfco);
        const hvKw = (typeof tel.hvKw === 'number' && isFinite(tel.hvKw)) ? tel.hvKw : null;
        const isRegen = isEv
            ? Boolean((profile && profile.mode === 'ev_regen') || (hvKw !== null && hvKw <= -0.5))
            : Boolean(isDfco || (hvKw !== null && hvKw <= -1.0));

        // 1. Scale & unit config matching BMW's stock wide instrument-cluster ranges
        let scale;
        if (isEv) {
            if (evMode === 'kwh_100km') scale = { max: 40, mid: '20', top: '40', unit: 'kWh/100km', higherBetter: false };
            else if (evMode === 'kwh_100mi') scale = { max: 60, mid: '30', top: '60', unit: 'kWh/100mi', higherBetter: false };
            else if (evMode === 'wh_km') scale = { max: 400, mid: '200', top: '400', unit: 'Wh/km', higherBetter: false };
            else if (evMode === 'wh_mi') scale = { max: 600, mid: '300', top: '600', unit: 'Wh/mi', higherBetter: false };
            else if (evMode === 'km_kwh') scale = { max: 20, mid: '10', top: '20', unit: 'km/kWh', higherBetter: true };
            else scale = { max: 20, mid: '10', top: '20', unit: 'mi/kWh', higherBetter: true };
        } else {
            if (fuelMode === 'l_100km') scale = { max: 30, mid: '15', top: '30', unit: 'l/100km', higherBetter: false };
            else if (fuelMode === 'km_l') scale = { max: 30, mid: '15', top: '30', unit: 'km/L', higherBetter: true };
            else if (fuelMode === 'mpg_uk') scale = { max: 90, mid: '45', top: '90', unit: 'MPG UK', higherBetter: true };
            else scale = { max: 90, mid: '45', top: '90', unit: 'MPG', higherBetter: true };
        }

        // 2. Instantaneous value (responsive curved bar) + formatted display text (calm numeric readout)
        let instNum = null;
        let instText = '---';
        const evRegenNow = Boolean(isEv && eff && eff.evIsRegen);
        if (isEv) {
            const ef = formatEvEff(eff && eff.evKmPerKwh, units, { isRegen: evRegenNow });
            instText = ef.value;
            const barEv = (eff && typeof eff.evBarKmPerKwh === 'number' && isFinite(eff.evBarKmPerKwh)) ? eff.evBarKmPerKwh : (eff && eff.evKmPerKwh);
            if (evRegenNow) {
                instNum = scale.higherBetter ? scale.max : 0;
            } else if (typeof barEv === 'number' && isFinite(barEv) && barEv > 0) {
                if (evMode === 'kwh_100km') instNum = 100 / barEv;
                else if (evMode === 'kwh_100mi') instNum = 160.9344 / barEv;
                else if (evMode === 'wh_km') instNum = 1000 / barEv;
                else if (evMode === 'wh_mi') instNum = 1000 / (barEv * 0.6213711922);
                else if (evMode === 'km_kwh') instNum = barEv;
                else instNum = barEv * 0.6213711922;
            }
        } else {
            const ff = formatFuelEff(eff && eff.fuelLPer100km, isDfco, units);
            instText = ff.value;
            const barFuel = (eff && typeof eff.fuelBarLPer100km === 'number' && isFinite(eff.fuelBarLPer100km)) ? eff.fuelBarLPer100km : (eff && eff.fuelLPer100km);
            if (isDfco) {
                instNum = scale.higherBetter ? scale.max : 0;
            } else if (typeof barFuel === 'number' && isFinite(barFuel) && barFuel > 0) {
                if (fuelMode === 'l_100km') instNum = barFuel;
                else if (fuelMode === 'km_l') instNum = 100 / barFuel;
                else if (fuelMode === 'mpg_uk') instNum = 282.480936 / barFuel;
                else instNum = 235.214583 / barFuel;
            }
        }

        // 3. Trip / Car-Status average value for Ø pointer (distinguish OEM BC/ResetLogic avg vs local trip estimate)
        let avgNum = null;
        let avgText = '';
        let avgIsTripEst = false;
        const rawAvgFuel = (typeof tel.avgFuelL100 === 'number' && isFinite(tel.avgFuelL100) && tel.avgFuelL100 > 0)
            ? tel.avgFuelL100
            : ((typeof tel.bcFuelLPer100km === 'number' && isFinite(tel.bcFuelLPer100km) && tel.bcFuelLPer100km > 0)
                ? tel.bcFuelLPer100km
                : (eff && typeof eff.tripAvgFuelL100 === 'number' && isFinite(eff.tripAvgFuelL100) && eff.tripAvgFuelL100 > 0
                    ? eff.tripAvgFuelL100 : null));
        const oemAvgEv = (typeof tel.avgEvKmPerKwh === 'number' && isFinite(tel.avgEvKmPerKwh) && tel.avgEvKmPerKwh > 0)
            ? tel.avgEvKmPerKwh
            : ((typeof tel.bcEvKmPerKwh === 'number' && isFinite(tel.bcEvKmPerKwh) && tel.bcEvKmPerKwh > 0) ? tel.bcEvKmPerKwh : null);
        const rawAvgEv = oemAvgEv !== null
            ? oemAvgEv
            : (eff && typeof eff.tripAvgEvKmPerKwh === 'number' && isFinite(eff.tripAvgEvKmPerKwh) && eff.tripAvgEvKmPerKwh > 0
                ? eff.tripAvgEvKmPerKwh : null);
        if (isEv && rawAvgEv !== null) {
            avgIsTripEst = (oemAvgEv === null);
            if (evMode === 'kwh_100km') { avgNum = 100 / rawAvgEv; avgText = avgNum.toFixed(1); }
            else if (evMode === 'kwh_100mi') { avgNum = 160.9344 / rawAvgEv; avgText = avgNum.toFixed(1); }
            else if (evMode === 'wh_km') { avgNum = 1000 / rawAvgEv; avgText = String(Math.round(avgNum)); }
            else if (evMode === 'wh_mi') { avgNum = 1000 / (rawAvgEv * 0.6213711922); avgText = String(Math.round(avgNum)); }
            else if (evMode === 'km_kwh') { avgNum = rawAvgEv; avgText = avgNum.toFixed(1); }
            else { avgNum = rawAvgEv * 0.6213711922; avgText = avgNum.toFixed(1); }
        } else if (!isEv && rawAvgFuel !== null) {
            if (fuelMode === 'l_100km') { avgNum = rawAvgFuel; avgText = avgNum.toFixed(1); }
            else if (fuelMode === 'km_l') { avgNum = 100 / rawAvgFuel; avgText = avgNum.toFixed(1); }
            else if (fuelMode === 'mpg_uk') { avgNum = 282.480936 / rawAvgFuel; avgText = avgNum.toFixed(1); }
            else { avgNum = 235.214583 / rawAvgFuel; avgText = avgNum.toFixed(1); }
        }

        const resolvedArcTheme = (tripArcTheme === 'gray' || tripArcTheme === 'orange' || tripArcTheme === 'blue' || tripArcTheme === 'red')
            ? tripArcTheme
            : (isEv ? 'blue' : (isIce ? 'orange' : 'gray'));
        const arcPalette = resolvedArcTheme === 'blue'
            ? { glow: [56, 199, 255], glowAlpha: 28, cap: [215, 250, 255], fill0: [28, 162, 234], fillD: [42, 62, 21] }
            : (resolvedArcTheme === 'orange'
                ? { glow: [242, 96, 20], glowAlpha: 22, cap: [255, 214, 178], fill0: [192, 54, 4], fillD: [63, 52, 6] }
                : (resolvedArcTheme === 'red'
                    ? { glow: [236, 46, 54], glowAlpha: 24, cap: [255, 208, 210], fill0: [176, 22, 30], fillD: [76, 36, 36] }
                    : { glow: [182, 198, 220], glowAlpha: 20, cap: [248, 252, 255], fill0: [164, 172, 184], fillD: [60, 58, 56] }));
        paintWingContrastBackdrop(cv, 210 - offX, 260 - offY, arcPalette.glow, arcPalette.glowAlpha);

        const rangeLbl = (tel && tel.bcResetLabel) ? String(tel.bcResetLabel).trim() : '';
        if (rangeLbl) {
            const rngFit = fitTextLine(cv, tr(rangeLbl), 148, [16, 15, 14], 'bold');
            drawTextOutline(cv, rngFit.text, leftX, 92 - offY, rngFit.size, COL.tagBlue, { font: 'bold', align: 'left' });
        }

        // 4. Stock-Matched Asymmetric BMW Boomerang Efficiency Gauge
        const yTop = 98 - offY;
        const yBot = 324 - offY;
        const yMid = Math.round((yTop + yBot) / 2);
        const yRegTop = 330 - offY;
        const yRegBot = 362 - offY;
        const bandW = 32;
        const outerXAt = (py) => {
            const dy = (py + offY) - 220;
            const lTop = 342 + 0.84 * dy;
            const lBot = 342 - 0.58 * dy;
            const dL = lTop - lBot;
            return Math.round(0.5 * (lTop + lBot) - 0.5 * Math.sqrt(dL * dL + 1600)) - offX;
        };

        const fillFrac = (instNum !== null && isFinite(instNum)) ? clamp(instNum / scale.max, 0, 1) : 0;
        const yFill = instNum !== null ? Math.round(yBot - fillFrac * (yBot - yTop)) : (yBot + 1);
        const regenFrac = isRegen
            ? (hvKw !== null && hvKw < -0.3 ? clamp(Math.abs(hvKw) / 35, 0.35, 1) : 0.74)
            : 0;
        const yRegFill = yRegTop + Math.round(regenFrac * (yRegBot - yRegTop));

        const d = cv.d;
        const setPx = (px, py, r, g, b, a) => {
            if (px < 0 || px >= cv.w || py < 0 || py >= cv.h) return;
            const o = (py * cv.w + px) * 4;
            d[o] = r; d[o + 1] = g; d[o + 2] = b; d[o + 3] = a;
        };

        if (!(opts && opts.skipBoomerang)) {
        for (let py = yTop; py <= yBot; py++) {
            const ox = outerXAt(py);
            const ix = ox - bandW;
            const fRow = (yBot - py) / (yBot - yTop);
            const isSubTick = (py > yTop + 4 && py < yBot - 4) && (Math.abs((fRow * 4) - Math.round(fRow * 4)) < 0.014);
            const isLit = instNum !== null && py >= yFill;
            const isCap = instNum !== null && fillFrac > 0.01 && (py === yFill || py === yFill + 1);

            for (let px = ix; px <= ox; px++) {
                const edgeOut = px >= ox - 2;
                const edgeIn = px === ix;
                if (edgeOut) {
                    setPx(px, py, isLit ? 246 : 210, isLit ? 252 : 224, 255, isLit ? 252 : 230);
                } else if (edgeIn) {
                    setPx(px, py, 86, 108, 134, 145);
                } else if (isCap) {
                    setPx(px, py, arcPalette.cap[0], arcPalette.cap[1], arcPalette.cap[2], 255);
                } else if (isSubTick && px >= ox - 9) {
                    setPx(px, py, 232, 240, 252, 235);
                } else if (isLit) {
                    const depth = (px - ix) / bandW;
                    setPx(
                        px,
                        py,
                        Math.round(arcPalette.fill0[0] + depth * arcPalette.fillD[0]),
                        Math.round(arcPalette.fill0[1] + depth * arcPalette.fillD[1]),
                        Math.round(arcPalette.fill0[2] + depth * arcPalette.fillD[2]),
                        236
                    );
                } else {
                    const depth = (px - ix) / bandW;
                    setPx(px, py, Math.round(18 + depth * 14), Math.round(28 + depth * 18), Math.round(42 + depth * 22), 206);
                }
            }
        }
        }
        const oxTop = outerXAt(yTop);
        cv.fillRect(oxTop - bandW - 14, yTop, bandW + 16, 2, [226, 236, 248, 242]);
        const oxMid = outerXAt(yMid);
        cv.fillRect(oxMid - 12, yMid - 1, 13, 3, [236, 244, 255, 245]);
        const oxBot = outerXAt(yBot);
        cv.fillRect(oxBot - bandW - 14, yBot, bandW + 16, 2, [226, 236, 248, 242]);

        if (!(opts && opts.skipBoomerang)) {
        for (let py = yRegTop; py <= yRegBot; py++) {
            const ox = outerXAt(py);
            const ix = ox - bandW;
            const isLit = isRegen && py <= yRegFill;
            for (let px = ix; px <= ox; px++) {
                if (px >= ox - 2) {
                    setPx(px, py, isLit ? 85 : 118, isLit ? 218 : 142, isLit ? 255 : 170, isLit ? 248 : 185);
                } else if (px === ix) {
                    setPx(px, py, 72, 96, 126, 145);
                } else if (isLit) {
                    const depth = (px - ix) / bandW;
                    setPx(px, py, Math.round(28 + depth * 40), Math.round(148 + depth * 68), 255, 240);
                } else {
                    setPx(px, py, 14, 24, 38, 198);
                }
            }
        }
        }
        const oxRegBot = outerXAt(yRegBot);
        cv.fillRect(oxRegBot - bandW, yRegBot, bandW + 1, 1, [118, 142, 170, 185]);

        const batX = oxRegBot + 26;
        const batY = 338 - offY;
        const batCol = isRegen ? [56, 199, 255, 255] : [86, 124, 162, 195];
        cv.strokeRoundRect(batX, batY + 4, 26, 15, 2, 1.8, batCol);
        cv.fillRect(batX + 5, batY, 4, 4, batCol);
        cv.fillRect(batX + 17, batY, 4, 4, batCol);
        cv.fillRect(batX + 5, batY + 10, 5, 2, batCol);
        cv.fillRect(batX + 15, batY + 10, 6, 2, batCol);
        cv.fillRect(batX + 17, batY + 8, 2, 6, batCol);

        drawTextOutline(cv, scale.top, oxTop - bandW - 19, yTop + 7, 19, '#d0dced', { font: 'bold', align: 'right' });
        drawTextOutline(cv, scale.mid, oxMid - bandW - 11, yMid + 7, 19, '#b8cae0', { font: 'bold', align: 'right' });
        drawTextOutline(cv, '0', oxBot - bandW - 19, yBot + 7, 19, '#d0dced', { font: 'bold', align: 'right' });

        if (avgNum !== null && isFinite(avgNum)) {
            const avgFrac = clamp(avgNum / scale.max, 0, 1);
            const yAvg = Math.round(yBot - avgFrac * (yBot - yTop));
            const oxA = outerXAt(yAvg);
            const ixA = oxA - bandW;
            cv.fillRect(ixA - 7, yAvg + 2, bandW + 17, 2, [2, 6, 12, 225]);
            cv.fillRect(ixA - 7, yAvg - 2, bandW + 17, 4, [248, 252, 255, 255]);

            const avgLabelY = clamp(yAvg + 10, yTop + 26, yBot + 4);
            const phiCx = oxA + 17;
            const phiCy = avgLabelY - 9;
            if (!avgIsTripEst) {
                cv.arc(phiCx, phiCy, 5.2, 7.1, 0, 360, [236, 244, 252, 250]);
                cv.line(phiCx - 6.5, phiCy + 6.5, phiCx + 6.5, phiCy - 6.5, 1.8, [236, 244, 252, 250]);
            }
            const avgMaxW = Math.max(44, (398 - offX) - (phiCx + 11));
            const avgFit = fitTextLine(cv, avgText, avgMaxW, [30, 26, 22], 'num');
            drawTextOutline(cv, avgFit.text, avgIsTripEst ? (oxA + 10) : (phiCx + 11), avgLabelY, avgFit.size, avgIsTripEst ? COL.softBlue : COL.white, { font: 'num', align: 'left' });
            if (avgIsTripEst) {
                drawTextOutline(cv, tr('TRIP EST'), oxA + 10, avgLabelY - 22, 11, COL.tagBlue, { font: 'bold', align: 'left' });
            }
        }

        const heroX = 214 - offX;
        const heroCol = isRegen ? COL.cyan : COL.white;
        const heroFit = fitTextLine(cv, instText, 188, instText.length >= 4 ? [48, 44, 38] : [54, 48, 42], 'num');
        drawTextOutline(cv, heroFit.text, heroX, 210 - offY, heroFit.size, heroCol, { font: 'num', align: 'right' });
        const unitFit = fitTextLine(cv, scale.unit, 188, [21, 19, 17], 'bold');
        drawTextOutline(cv, unitFit.text, heroX, 242 - offY, unitFit.size, isEv ? COL.softBlue : '#d6e0ec', { font: 'bold', align: 'right' });
        const pwrTag = isEv ? (isRegen ? tr('EV REGEN') : tr('EV DRIVE')) : (isDfco ? tr('COASTING') : tr('GAS ENGINE'));
        const pwrCol = isEv ? COL.cyan : (isDfco ? COL.cyan : (isIce ? '#f6ba67' : '#b6c6d8'));
        drawTextOutline(cv, pwrTag, heroX, 270 - offY, 16, pwrCol, { font: 'bold', align: 'right' });

        const stInfo = formatEfficiencyStatus(tel, eff, profile, units);
        let divY = 378 - offY;
        let lblY = 397 - offY;
        let valY = 423 - offY;
        if (stInfo && stInfo.text) {
            const stFit = fitTextLine(cv, stInfo.text, 354, [18, 17, 16, 15], 'bold');
            const stW = cv.textWidth(stFit.text, stFit.size, { font: 'bold' });
            const dotX = Math.max(leftX + 2, Math.round(midX - (stW + 16) / 2) + 5);
            cv.circle(dotX, 373 - offY, 4.6, stInfo.dotRgb);
            drawTextOutline(cv, stFit.text, dotX + 12, 379 - offY, stFit.size, stInfo.color, { font: 'bold', align: 'left' });
            divY = 392 - offY;
            lblY = 410 - offY;
            valY = 435 - offY;
        }

        cv.fillRect(botLeft, divY, botRight - botLeft, 1, COL.divider);
        const fmtDist = (km) => (typeof km === 'number' && isFinite(km) && km >= 0)
            ? ((km * dScale).toFixed(1) + dUnit) : '--';
        const fmtTime = (mins) => {
            if (typeof mins !== 'number' || !isFinite(mins) || mins < 0) return '--';
            const m = Math.round(mins);
            const h = Math.floor(m / 60);
            const lang = getLanguage();
            if (lang === 'zh-CN') return h > 0 ? (h + '时' + (m % 60) + '分') : (m + '分钟');
            if (lang === 'zh-TW') return h > 0 ? (h + '時' + (m % 60) + '分') : (m + '分鐘');
            return h > 0 ? (h + 'h ' + (m % 60) + 'm') : (m + ' min');
        };
        const avgSpdStr = (typeof tel.bcAvgSpeedKmh === 'number' && isFinite(tel.bcAvgSpeedKmh) && tel.bcAvgSpeedKmh > 0.5)
            ? (formatSpeed(tel.bcAvgSpeedKmh, units).value + ' ' + formatSpeed(tel.bcAvgSpeedKmh, units).unit) : '--';
        const hasCoast = Boolean(typeof tel.bcCoastingKm === 'number' && isFinite(tel.bcCoastingKm) && tel.bcCoastingKm >= 0);
        const tripVal = (typeof tel.tripDistKm === 'number' && isFinite(tel.tripDistKm) && tel.tripDistKm >= 0)
            ? fmtDist(tel.tripDistKm) : fmtTime(tel.tripMinutes);

        let cols;
        if (isPhev) {
            cols = [
                { lbl: tr('eDRIVE'), val: fmtDist(tel.bcEdriveKm), col: COL.cyan },
                hasCoast
                    ? { lbl: tr('COAST'), val: fmtDist(tel.bcCoastingKm), col: COL.white }
                    : { lbl: tr('AVG SPD'), val: avgSpdStr, col: COL.white },
                { lbl: tr('TRIP'), val: tripVal, col: COL.white },
            ];
        } else if (isBev) {
            const evRStr = (typeof tel.erangeKm === 'number' && isFinite(tel.erangeKm))
                ? (Math.round(tel.erangeKm * dScale) + dUnit) : ('--' + dUnit);
            cols = [
                hasCoast
                    ? { lbl: tr('COAST'), val: fmtDist(tel.bcCoastingKm), col: COL.cyan }
                    : { lbl: tr('EV RANGE'), val: evRStr, col: COL.cyan },
                { lbl: tr('AVG SPD'), val: avgSpdStr, col: COL.white },
                { lbl: tr('TRIP'), val: tripVal, col: COL.white },
            ];
        } else {
            cols = [
                hasCoast
                    ? { lbl: tr('COAST'), val: fmtDist(tel.bcCoastingKm), col: COL.white }
                    : { lbl: tr('TIME'), val: fmtTime(tel.tripMinutes), col: COL.white },
                { lbl: tr('AVG SPD'), val: avgSpdStr, col: COL.white },
                { lbl: tr('TRIP'), val: tripVal, col: COL.white },
            ];
        }
        const xs = [botLeft, botCx, botRight];
        const aligns = ['left', 'center', 'right'];
        for (let i = 0; i < 3; i++) {
            drawTextOutline(cv, cols[i].lbl, xs[i], lblY, 14, COL.tagBlue, { font: 'bold', align: aligns[i] });
            const vFit = fitTextLine(cv, cols[i].val, 118, [24, 22, 20], 'num');
            drawTextOutline(cv, vFit.text, xs[i], valY, vFit.size, cols[i].col, { font: 'num', align: aligns[i] });
        }
    }

    _paintRightAlertBanner(cv, alertObj, opts) {
        const o = opts || {};
        const midX = 212;
        const bannerX0 = 26;
        const bannerW = 372;
        const baselineY = typeof o.baselineY === 'number' ? o.baselineY : 242;
        const isRed = alertObj && alertObj.severity === 'red';
        const bannerFill = isRed ? [92, 16, 22, 232] : [80, 48, 10, 232];
        const bannerRim = isRed ? [239, 68, 68, 245] : [255, 179, 71, 245];
        const triStroke = isRed ? [255, 118, 118, 255] : [255, 206, 98, 255];
        const triFill = isRed ? [168, 24, 34, 250] : [148, 88, 12, 250];
        const textCol = isRed ? '#ffd6d6' : '#ffefbf';

        const boxY = baselineY - 31;
        cv.roundRect(bannerX0, boxY, bannerW, 42, 9, bannerFill);
        cv.strokeRoundRect(bannerX0, boxY, bannerW, 42, 9, 1.8, bannerRim);

        const rawTitle = String((alertObj && (alertObj.title || alertObj.hudText || alertObj.label)) || 'VEHICLE ALERT')
            .replace(/^!\s*/, '');
        const cleanTitle = tr(rawTitle).toUpperCase();
        const iconW = 26;
        const iconGap = 10;
        const bFit = fitTextLine(cv, cleanTitle, bannerW - 24 - iconW - iconGap, [25, 23, 21, 19], 'bold');
        const tw = cv.textWidth(bFit.text, bFit.size, { font: 'bold' });
        const totalW = iconW + iconGap + tw;
        const startX = Math.max(bannerX0 + 12, Math.round(midX - totalW / 2));

        const triCx = startX + Math.round(iconW / 2);
        const triTop = baselineY - 22;
        const triBot = baselineY + 2;
        const triHalf = 12;
        const triPts = [
            [triCx, triTop],
            [triCx + triHalf, triBot],
            [triCx - triHalf, triBot],
        ];
        cv.convex(triPts, triFill);
        cv.polyline([triPts[0], triPts[1], triPts[2], triPts[0]], 2.1, triStroke);
        cv.fillRect(triCx - 1, triTop + 7, 2, 9, '#fff5e6');
        cv.fillRect(triCx - 1, triBot - 5, 2, 2, '#fff5e6');

        drawTextOutline(cv, bFit.text, startX + iconW + iconGap, baselineY - 2, bFit.size, textCol, { font: 'bold', align: 'left' });
    }

    /**
     * Right-Wing Vehicle Health & Smart Alerts Widget (`'tpms'`):
     *   - Normal view: studio-lit universal top-down car schematic (`topCarY=104`) with integrated tires +
     *     3 clean centered vitals columns (`12V / HV|OIL / GBX|SOC`).
     *   - Alert view (auto-switched on anomaly or preview): illuminated wheel + alert banner (TPMS alerts)
     *     or large hero metric + warning banner + context vitals (Gearbox / 12V alerts).
     */
    _paintRightTpmsAlerts(cv, t, alertObj, units, opts) {
        cv.clear(COL.clear);
        const o = opts || {};
        const offX = typeof o.offX === 'number' ? o.offX : 0;
        const offY = typeof o.offY === 'number' ? o.offY : 0;
        const tel = t || {};
        const profile = o.profile || null;
        const thresh = o.thresholds || resolveTempThresholds(null);
        const isBev = Boolean(profile && profile.vehicleType === 'bev');
        const isPhev = Boolean(profile && profile.vehicleType === 'phev');
        const hasHvSignal = isPhev || isBev || typeof tel.hvVolts === 'number' || typeof tel.battTempC === 'number';
        const midX = 212 - offX;
        const leftX = 26 - offX;

        const cornerSeverity = (cornerKey, item) => {
            if (alertObj && (alertObj.id === 'tpms' || alertObj.id === 'tpms_temp' || alertObj.id === 'tpms_leak' || alertObj.id === 'tpms_imbalance') && alertObj.corner === cornerKey) {
                return alertObj.severity === 'red' ? 'red' : 'amber';
            }
            if (!item) return 'none';
            const p = item.pressureBar;
            const tgt = item.targetBar;
            const tc = item.tempC;
            if (typeof p === 'number' && isFinite(p) && p > 0.2 && p <= 6.5) {
                const hasTgt = typeof tgt === 'number' && isFinite(tgt) && tgt > 0.5 && tgt <= 6.5;
                const def = hasTgt ? (tgt - p) : (p < 1.72 ? 1.72 - p : 0);
                if (def >= 0.50 || p < 1.50) return 'red';
                if (def >= 0.28) return 'amber';
            }
            if (typeof tc === 'number' && isFinite(tc) && tc >= 85) {
                return tc >= 98 ? 'red' : 'amber';
            }
            return (typeof p === 'number' && isFinite(p) && p > 0.2) ? 'ok' : 'none';
        };
        const isTempOnlyFn = (cornerKey) => Boolean(alertObj && alertObj.id === 'tpms_temp' && alertObj.corner === cornerKey);

        // 1. NORMAL VEHICLE HEALTH VIEW (no active alert)
        if (!alertObj) {
            const tpMap = tel.tpms || {};
            const hasV12 = typeof tel.v12 === 'number' && isFinite(tel.v12);
            const hasSoc12 = typeof tel.soc12 === 'number' && isFinite(tel.soc12);
            const hasHvV = typeof tel.hvVolts === 'number' && isFinite(tel.hvVolts);
            const v12Crit = (hasV12 && tel.v12 < 11.7) || (hasSoc12 && tel.soc12 < 40);
            const v12Warn = (hasV12 && tel.v12 < 12.1) || (hasSoc12 && tel.soc12 < 55);
            const gbxWarn = typeof tel.gearboxOilC === 'number' && tel.gearboxOilC >= thresh.gearboxWarnC;
            const gbxCrit = typeof tel.gearboxOilC === 'number' && tel.gearboxOilC >= (thresh.gearboxWarnC + 10);
            const oilWarn = typeof tel.oilTempC === 'number' && tel.oilTempC >= thresh.oilWarnC;
            const hvHot = hasHvSignal && typeof tel.battTempC === 'number' && tel.battTempC >= 42;
            let anyTireCrit = false;
            let anyTireWarn = false;
            const cKeys = ['FL', 'FR', 'RL', 'RR'];
            for (let i = 0; i < cKeys.length; i++) {
                const sv = cornerSeverity(cKeys[i], tpMap[cKeys[i]]);
                if (sv === 'red') anyTireCrit = true;
                if (sv === 'amber' || sv === 'red') anyTireWarn = true;
            }
            const anyCrit = anyTireCrit || v12Crit || gbxCrit;
            const anyCheck = anyTireWarn || v12Crit || v12Warn || gbxWarn || oilWarn || hvHot;

            paintWingContrastBackdrop(
                cv,
                midX,
                260 - offY,
                anyCrit ? [239, 68, 68] : (anyCheck ? [255, 179, 71] : [56, 178, 246]),
                anyCrit ? 28 : (anyCheck ? 24 : 20)
            );

            if (anyCheck) {
                const badgeRgb = anyCrit ? [239, 68, 68, 255] : [255, 179, 71, 255];
                cv.circle(leftX + 6, 86 - offY, 5, badgeRgb);
                drawTextOutline(cv, tr('CHECK'), leftX + 18, 92 - offY, 17, anyCrit ? COL.red : COL.amber, { font: 'bold', align: 'left' });
            }

            const carRes = drawTopDownCarTpms(cv, {
                midX,
                topCarY: 104 - offY,
                tpMap,
                units,
                severityFn: cornerSeverity,
            });
            if (!carRes.anyLive) {
                drawTextOutline(cv, tr('Updates when driving'), midX, 328 - offY, 14, COL.tagGray, { font: 'label', align: 'center' });
            }

            cv.fillRect(36 - offX, 338 - offY, 352, 1, COL.divider);
            cv.fillRect(152 - offX, 354 - offY, 1, 84, [68, 102, 142, 75]);
            cv.fillRect(272 - offX, 354 - offY, 1, 84, [68, 102, 142, 75]);

            const v12Val = hasV12 ? tel.v12.toFixed(1) : (hasSoc12 ? (Math.round(tel.soc12) + '%') : '--');
            const v12Unit = hasV12 ? 'V' : '';
            const v12Sub = hasV12 && hasSoc12
                ? (Math.round(tel.soc12) + '%' + (v12Crit || v12Warn ? (' ' + tr('LOW')) : ''))
                : ((v12Crit || v12Warn) ? tr('LOW') : '');
            const v12Col = v12Crit ? COL.red : (v12Warn ? COL.amber : COL.white);
            const v12SubCol = v12Crit ? COL.red : (v12Warn ? COL.amber : '#88acc9');

            let midVital;
            if (hasHvSignal) {
                const hvVal = hasHvV ? String(Math.round(tel.hvVolts)) : '--';
                const btOk = typeof tel.battTempC === 'number' && isFinite(tel.battTempC);
                const hvCold = btOk && tel.battTempC <= 0 && tel.battTempC > -45;
                const btTxt = btOk ? formatTemp(tel.battTempC, units).text : '';
                const hvSub = btOk ? (btTxt + (hvHot ? (' ' + tr('HOT')) : (hvCold ? (' ' + tr('COLD')) : ''))) : '';
                midVital = {
                    lbl: tr('HV'),
                    val: hvVal,
                    unit: hasHvV ? 'V' : '',
                    sub: hvSub,
                    col: hvHot ? COL.amber : COL.cyan,
                    unitCol: hvHot ? '#f6ba67' : '#65b7db',
                    subCol: hvHot ? COL.amber : (hvCold ? COL.icyBlue : '#88acc9'),
                };
            } else {
                const hasOil = typeof tel.oilTempC === 'number' && isFinite(tel.oilTempC);
                const oCold = hasOil && tel.oilTempC < thresh.coldOilC;
                midVital = {
                    lbl: tr('OIL'),
                    val: hasOil ? formatTemp(tel.oilTempC, units).text : '--',
                    unit: '',
                    sub: hasOil ? (oilWarn ? tr('HOT') : (oCold ? tr('COLD') : '')) : '',
                    col: oilWarn ? COL.red : (oCold ? COL.icyBlue : COL.white),
                    unitCol: '#7fa3c7',
                    subCol: oilWarn ? COL.red : (oCold ? COL.icyBlue : '#88acc9'),
                };
            }

            let rightVital;
            const hasGbx = typeof tel.gearboxOilC === 'number' && isFinite(tel.gearboxOilC);
            if (isBev && !hasGbx && typeof tel.hvSocPct === 'number' && isFinite(tel.hvSocPct)) {
                const socPct = clamp(Math.round(tel.hvSocPct), 0, 100);
                const isMi = units && units.distUnit === 'mi';
                const rngSub = (typeof tel.erangeKm === 'number' && isFinite(tel.erangeKm))
                    ? (Math.round(tel.erangeKm * (isMi ? 0.621371 : 1)) + (isMi ? ' mi' : ' km'))
                    : '';
                rightVital = {
                    lbl: tr('SOC'),
                    val: socPct + '%',
                    unit: '',
                    sub: rngSub,
                    col: socPct <= 10 ? COL.red : (socPct <= 20 ? COL.amber : COL.cyan),
                    unitCol: '#65b7db',
                    subCol: '#88acc9',
                };
            } else {
                const gCold = hasGbx && tel.gearboxOilC < 40;
                rightVital = {
                    lbl: tr('GBX'),
                    val: hasGbx ? formatTemp(tel.gearboxOilC, units).text : '--',
                    unit: '',
                    sub: hasGbx ? (gbxCrit ? tr('HOT') : (gbxWarn ? tr('WARM') : (gCold ? tr('COLD') : ''))) : '',
                    col: gbxCrit ? COL.red : (gbxWarn ? COL.red : (gCold ? COL.icyBlue : COL.white)),
                    unitCol: '#7fa3c7',
                    subCol: gbxCrit ? COL.red : (gbxWarn ? COL.red : (gCold ? COL.icyBlue : '#88acc9')),
                };
            }

            const vitals = [
                { lbl: tr('12V'), val: v12Val, unit: v12Unit, sub: v12Sub, col: v12Col, unitCol: v12Crit ? '#f87171' : (v12Warn ? '#f6ba67' : '#7fa3c7'), subCol: v12SubCol },
                midVital,
                rightVital,
            ];
            const colXs = [90 - offX, 212 - offX, 334 - offX];
            for (let i = 0; i < 3; i++) {
                const v = vitals[i];
                drawTextOutline(cv, v.lbl, colXs[i], 362 - offY, 15, '#8eb0d4', { font: 'bold', align: 'center' });
                if (v.unit) {
                    drawValueWithUnitCentered(cv, v.val, v.unit, colXs[i], 406 - offY, 34, 16, v.col, v.unitCol);
                } else {
                    const mFit = fitTextLine(cv, v.val, 110, [34, 30, 26], 'num');
                    drawTextOutline(cv, mFit.text, colXs[i], 406 - offY, mFit.size, v.col, { font: 'num', align: 'center' });
                }
                if (v.sub) {
                    const sFit = fitTextLine(cv, v.sub, 110, [19, 17, 15], 'bold');
                    drawTextOutline(cv, sFit.text, colXs[i], 436 - offY, sFit.size, v.subCol, { font: 'bold', align: 'center' });
                }
            }
            return;
        }

        // 2. DETAILED ANOMALY ALERT VIEW (auto-switched on alert or preview)
        const isRed = alertObj.severity === 'red';
        const aCol = isRed ? COL.red : COL.amber;
        const isTireAlert = alertObj.id === 'tpms' || alertObj.id === 'tpms_temp' ||
            alertObj.id === 'tpms_leak' || alertObj.id === 'tpms_imbalance';

        if (isTireAlert) {
            paintWingContrastBackdrop(cv, midX, 250, isRed ? [239, 68, 68] : [255, 179, 71], 38);
            const tpMap = alertObj.previewTpms || tel.tpms || {};
            drawTopDownCarTpms(cv, {
                midX,
                topCarY: 104,
                tpMap,
                units,
                severityFn: cornerSeverity,
                isTempOnlyFn,
            });
            this._paintRightAlertBanner(cv, alertObj, { baselineY: 366 });
            if (alertObj.detail) {
                const dFit = fitTextLine(cv, tr(alertObj.detail), 372, [22, 20, 18], 'bold');
                drawTextOutline(cv, dFit.text, midX, 412, dFit.size, COL.white, { font: 'bold', align: 'center' });
            }
            drawTextOutline(cv, tr('Press BC to dismiss'), midX, 447, 17, COL.tagGray, { font: 'label', align: 'center' });
            return;
        }

        // Non-TPMS Detailed Alert (Gearbox Oil Hot/Critical, 12V Battery Low/Critical)
        paintWingContrastBackdrop(cv, midX, 255, isRed ? [239, 68, 68] : [255, 179, 71], 44);
        this._paintRightAlertBanner(cv, alertObj, { baselineY: 118 });
        const heroTxt = alertObj.heroVal || tr(alertObj.label) || '--';
        const heroFit = fitTextLine(cv, heroTxt, 340, [82, 70, 58], 'num');
        drawTextOutline(cv, heroFit.text, midX, 224, heroFit.size, aCol, { font: 'num', align: 'center' });

        if (alertObj.detail) {
            const dFit = fitTextLine(cv, tr(alertObj.detail), 360, [22, 20, 18], 'bold');
            drawTextOutline(cv, dFit.text, midX, 272, dFit.size, COL.white, { font: 'bold', align: 'center' });
        }
        if (alertObj.advice) {
            const advFit = fitTextLine(cv, tr(alertObj.advice), 360, [20, 18, 16], 'label');
            drawTextOutline(cv, advFit.text, midX, 304, advFit.size, COL.softBlue, { font: 'label', align: 'center' });
        }

        cv.fillRect(36, 325, 352, 1, [0, 2, 6, 195]);
        cv.fillRect(36, 324, 352, 1, COL.divider);

        if (alertObj.id === 'gbox') {
            drawTextOutline(cv, tr('ENGINE OIL'), 46, 350, 15, COL.tagBlue, { font: 'bold', align: 'left' });
            drawTextOutline(cv, formatTemp(tel.oilTempC, units).text, 46, 382, 26, COL.white, { font: 'num', align: 'left' });
            drawTextOutline(cv, tr('COOLANT'), 378, 350, 15, COL.tagBlue, { font: 'bold', align: 'right' });
            drawTextOutline(cv, formatTemp(tel.coolantTempC, units).text, 378, 382, 26, COL.white, { font: 'num', align: 'right' });
        } else {
            const vTxt = (typeof tel.v12 === 'number' && isFinite(tel.v12)) ? (tel.v12.toFixed(1) + ' V')
                : (alertObj.id === 'v12' && alertObj.heroVal ? alertObj.heroVal : '-- V');
            const sTxt = (typeof tel.soc12 === 'number' && isFinite(tel.soc12)) ? (Math.round(tel.soc12) + '%')
                : (alertObj.id === 'soc12' && alertObj.heroVal ? alertObj.heroVal : '--%');
            drawTextOutline(cv, tr('12V VOLTS'), 46, 350, 15, COL.tagBlue, { font: 'bold', align: 'left' });
            drawTextOutline(cv, vTxt, 46, 382, 26, COL.white, { font: 'num', align: 'left' });
            drawTextOutline(cv, tr('12V CHARGE'), 378, 350, 15, COL.tagBlue, { font: 'bold', align: 'right' });
            drawTextOutline(cv, sTxt, 378, 382, 26, COL.white, { font: 'num', align: 'right' });
        }

        drawTextOutline(cv, tr('Press BC to dismiss'), midX, 424, 17, COL.tagGray, { font: 'label', align: 'center' });
    }

    /**
     * Right-Wing Plug-In Charging Widget (auto-opens on charge, BC-cyclable to Media/Trip):
     *   - Drops all redundant items (progress bar, kW/A speed, current SoC/range, charging target, partial session kWh)
     *   - Ultra-legible enlarged EST. FINISH clock (`92px` / `104px`) + remaining duration (`32px` / `36px`)
     *   - Keeps only live non-redundant HV sensors (`HV PACK` V + `BATT TEMP`) below a subtle divider (`ry <= 402`,
     *     world `y <= 490`, leaving 60px clearance above BMW's stock `19 mi  21 mi` range text at `world y = 550`).
     */
    _paintRightCharging(cv, chg, t, units) {
        cv.clear(COL.clear);
        const c = chg || {};
        const midX = 206;
        const leftX = 52;
        const rightX = 360;

        paintRadialGlow(cv, midX, 232, 172, [56, 178, 246], 38);
        const hdr = c.preconActive
            ? tr('CHARGING  -  PRECOND')
            : (c.plugLocked ? tr('CHARGING  -  LOCKED') : tr('CHARGING'));
        drawTextBoldShadow(cv, hdr, midX, 108, 20, COL.cyan, { font: 'bold', align: 'center' });
        cv.fillRect(62, 124, 288, 2, [0, 2, 6, 195]);
        cv.fillRect(62, 122, 288, 2, COL.divider);

        const cards = [];
        if (t && typeof t.hvVolts === 'number' && isFinite(t.hvVolts)) {
            cards.push({
                label: tr('HV PACK'),
                val: Math.round(t.hvVolts) + ' V',
                col: COL.white,
            });
        }
        if (t && typeof t.battTempC === 'number' && isFinite(t.battTempC)) {
            const btCol = t.battTempC < 10 ? COL.icyBlue : (t.battTempC >= 42 ? COL.amber : COL.white);
            cards.push({
                label: tr('BATT TEMP'),
                val: formatTemp(t.battTempC, units).text,
                col: btCol,
            });
        }

        const finStr = c.finishTimeText || '--:--';
        const remLabel = c.remainText
            ? (getLanguage() === 'zh-CN' ? ('\u5269\u4f59 ' + c.remainText) : (c.remainText + ' ' + tr('remaining')))
            : tr('Plugged in');

        if (!cards.length) {
            drawTextBoldShadow(cv, tr('EST. FINISH'), midX, 178, 20, COL.tagGray, { font: 'bold', align: 'center' });
            drawTextBoldShadow(cv, finStr, midX, 280, 104, COL.white, { font: 'num', align: 'center' });
            drawTextBoldShadow(cv, remLabel, midX, 334, 36, COL.icyBlue, { font: 'bold', align: 'center' });
            return;
        }

        drawTextBoldShadow(cv, tr('EST. FINISH'), midX, 156, 18, COL.tagGray, { font: 'bold', align: 'center' });
        drawTextBoldShadow(cv, finStr, midX, 248, 92, COL.white, { font: 'num', align: 'center' });
        drawTextBoldShadow(cv, remLabel, midX, 294, 32, COL.icyBlue, { font: 'bold', align: 'center' });

        cv.fillRect(leftX + 12, 319, rightX - leftX - 24, 1, [0, 2, 6, 195]);
        cv.fillRect(leftX + 12, 318, rightX - leftX - 24, 1, COL.divider);

        if (cards.length === 1) {
            drawTextBoldShadow(cv, cards[0].label, midX, 356, 17, COL.tagBlue, { font: 'bold', align: 'center' });
            drawTextBoldShadow(cv, cards[0].val, midX, 398, 36, cards[0].col, { font: 'num', align: 'center' });
        } else {
            drawTextBoldShadow(cv, cards[0].label, leftX, 356, 17, COL.tagBlue, { font: 'bold', align: 'left' });
            drawTextBoldShadow(cv, cards[0].val, leftX, 398, 34, cards[0].col, { font: 'num', align: 'left' });
            drawTextBoldShadow(cv, cards[1].label, rightX, 356, 17, COL.tagBlue, { font: 'bold', align: 'right' });
            drawTextBoldShadow(cv, cards[1].val, rightX, 398, 34, cards[1].col, { font: 'num', align: 'right' });
        }
    }

    /**
     * Dedicated HUD Lead-Car Headway badge (`120x41`) right above BMW's green ACC car:
     *   - Row 1: crisp rear-car outline + perspective headway bars + headway timer (`1.8s`, or distance below 12 km/h)
     *   - Row 2: physical following distance (`118 ft` / `36 m`) + optional closing/opening delta (`-6 mph`)
     */
    _paintHudHeadway(cv, lead, units, mode) {
        cv.clear(COL.clear);
        const p = formatLeadHeadwayParts(lead, units, mode);
        if (!p) return;

        const rx = cv.w - 3;
        const mainW = drawTextOutline(cv, p.primaryStr, rx, 20, 22, p.primaryCol, { font: 'num', align: 'right' });

        // Crisp rear-car outline (hollow rear window + tires) + 2 tapered perspective headway bars
        const icX = Math.max(2, Math.round(rx - mainW - 24));
        const carRoof = [[icX + 4, 2], [icX + 14, 2], [icX + 17, 7], [icX + 1, 7], [icX + 4, 2]];
        cv.polyline(carRoof, 3.0, COL.outline);
        cv.fillRect(icX, 6, 18, 6, COL.outline);
        cv.polyline(carRoof, 1.5, p.primaryCol);
        cv.fillRect(icX + 1, 7, 16, 4, p.primaryCol);
        // Rear window dark cutout + two tire ticks
        cv.convex([[icX + 5, 3.5], [icX + 13, 3.5], [icX + 14.5, 6.5], [icX + 3.5, 6.5]], COL.outline);
        cv.fillRect(icX + 1, 11, 3, 2, p.primaryCol);
        cv.fillRect(icX + 14, 11, 3, 2, p.primaryCol);
        // Perspective headway range bars below rear bumper
        cv.fillRect(icX + 2, 14, 14, 3, COL.outline);
        cv.fillRect(icX + 3, 15, 12, 1.6, p.primaryCol);
        cv.fillRect(icX, 18, 18, 3, COL.outline);
        cv.fillRect(icX + 1, 19, 16, 1.6, p.primaryCol);

        if (p.deltaStr && p.secDistStr) {
            const dW = drawTextOutline(cv, p.deltaStr, rx, 36, 13, p.deltaCol, { font: 'bold', align: 'right' });
            drawTextOutline(cv, p.secDistStr, rx - dW - 6, 36, 13, COL.softBlue, { font: 'bold', align: 'right' });
        } else if (p.secDistStr) {
            drawTextOutline(cv, p.secDistStr, rx, 36, 13, COL.softBlue, { font: 'bold', align: 'right' });
        } else if (p.deltaStr) {
            drawTextOutline(cv, p.deltaStr, rx, 36, 13, p.deltaCol, { font: 'bold', align: 'right' });
        }
    }

    _paintHud(cv, lineModes, hero, heroCol, heroUnitCol, subText, subCol, subBolt, gearStr, t, profile, units, fg, brakeLit, brakeHold, alertObj, compactBelowRoad, headwayShown, iceChargeKw) {
        cv.clear(COL.clear); // Borderless 3-line black-outlined text (strictly y=100..200 <= 202 ACC)
        const modes = Array.isArray(lineModes) ? lineModes.slice(0, 3) : ['efficiency_gear', 'power', 'brake'];
        // Always use one uniform, non-jumping layout below hud_road (py >= 38) and strictly left of hud_headway
        // (local x <= 144 < 148 on Rows 1-2; Row 3 sits cleanly below hud_headway at py=82..97).
        const baselines = [56, 72, 95];
        const socStr = (typeof t.soc === 'number' && isFinite(t.soc)) ? ('SOC ' + Math.round(t.soc) + '%') : 'SOC --%';
        const socCol = (typeof t.soc === 'number' && t.soc <= 10) ? COL.red : ((typeof t.soc === 'number' && t.soc <= 20) ? COL.amber : COL.white);
        const oilStr = tr('OIL') + ' ' + formatTemp(t.oilTempC, units).text;
        const coolStr = tr('CL') + ' ' + formatTemp(t.coolantTempC, units).text;
        const tempCol = profile.isCold ? COL.icyBlue : COL.softBlue;

        for (let idx = 0; idx < 3; idx++) {
            const by = baselines[idx];
            const m = modes[idx] || 'off';
            const rowMaxW = idx <= 1 ? 138 : (cv.w - 12);
            // Never let a passive alert overwrite Line 3 while the driver is actively pressing the brake!
            const rawHudAlert = alertObj && (alertObj.hudText || alertObj.label);
            const hudAlertTxt = rawHudAlert ? tr(rawHudAlert) : '';
            if (idx === 2 && hudAlertTxt && !(m === 'brake' && brakeLit > 0)) {
                const aCol = alertObj.severity === 'red' ? COL.red : COL.amber;
                const hFit = fitTextLine(cv, hudAlertTxt, cv.w - 10, [16, 15, 14], 'bold');
                drawTextOutline(cv, hFit.text, 6, by, hFit.size, aCol, { font: 'bold', align: 'left' });
                continue;
            }
            if (m === 'off') continue;
            if (m === 'efficiency_gear' || m === 'efficiency') {
                const nSize = idx === 0 ? 23 : 17;
                const uLen = String(hero.unit || '').length;
                const uSize = uLen >= 8 ? 10 : (uLen >= 6 ? 12 : 14);
                if (hero.bolt) {
                    const bH = idx === 0 ? 17 : 13;
                    const bPad = boltWidth(bH) + 3;
                    const vW = cv.textWidth(String(hero.value || ''), nSize, { font: 'num' });
                    const rx = Math.max(55, 6 + bPad + Math.ceil(vW));
                    drawLightningBolt(cv, Math.max(4, Math.round(rx - vW - bPad)), by - bH + 1, heroCol, bH);
                    drawTextOutline(cv, hero.value, rx, by, nSize, heroCol, { font: 'num', align: 'right' });
                    drawTextOutline(cv, hero.unit, rx + 5, by - 1, uSize, heroUnitCol || COL.softBlue, { font: 'bold', align: 'left' });
                } else {
                    // Fixed non-shifting horizontal anchors wide enough for 2-digit '34.6' and strictly clear of hud_headway (x < 148)
                    const valRightX = 55;
                    const unitX = 59;
                    const gearX = 113;
                    drawTextOutline(cv, hero.value, valRightX, by, nSize, heroCol, { font: 'num', align: 'right' });
                    drawTextOutline(cv, hero.unit, unitX, by - 1, uSize, heroUnitCol || COL.softBlue, { font: 'bold', align: 'left' });
                    if (m === 'efficiency_gear' && gearStr) {
                        const gSize = idx === 0 ? 21 : 16;
                        drawTextOutline(cv, gearStr, gearX, by, gSize, COL.white, { font: 'bold', align: 'left' });
                    }
                }
            } else if (m === 'power_gear') {
                const sz = idx === 0 ? 18 : 15;
                const gx = 113;
                const bH = 13;
                const bPad = subBolt ? (boltWidth(bH) + 3) : 0;
                const sFit = fitTextLine(cv, subText, Math.max(40, gx - 10 - bPad), [sz, Math.max(13, sz - 2), Math.max(11, sz - 4)], 'bold');
                if (subBolt) {
                    drawLightningBolt(cv, 6, by - bH + 1, subCol, bH);
                    drawTextOutline(cv, sFit.text, 6 + bPad, by, sFit.size, subCol, { font: 'bold', align: 'left' });
                } else {
                    drawTextOutline(cv, sFit.text, 6, by, sFit.size, subCol, { font: 'bold', align: 'left' });
                }
                if (gearStr) {
                    drawTextOutline(cv, gearStr, gx, by, idx === 0 ? 20 : 16, COL.white, { font: 'bold', align: 'left' });
                }
            } else if (m === 'power') {
                const sz = idx === 0 ? 18 : 15;
                const bH = 13;
                const bPad = subBolt ? (boltWidth(bH) + 3) : 0;
                const sFit = fitTextLine(cv, subText, Math.max(40, rowMaxW - bPad), [sz, Math.max(13, sz - 1), Math.max(12, sz - 2), Math.max(11, sz - 3)], 'bold');
                if (subBolt) {
                    drawLightningBolt(cv, 6, by - bH + 1, subCol, bH);
                    drawTextOutline(cv, sFit.text, 6 + bPad, by, sFit.size, subCol, { font: 'bold', align: 'left' });
                } else {
                    drawTextOutline(cv, sFit.text, 6, by, sFit.size, subCol, { font: 'bold', align: 'left' });
                }
            } else if (m === 'gear') {
                if (gearStr) {
                    const sz = idx === 0 ? 21 : 16;
                    drawTextOutline(cv, gearStr, 6, by, sz, COL.white, { font: 'bold', align: 'left' });
                }
            } else if (m === 'soc') {
                const sz = idx === 0 ? 19 : 16;
                drawTextOutline(cv, socStr, 6, by, sz, socCol, { font: 'bold', align: 'left' });
            } else if (m === 'soc12') {
                const s12Str = (typeof t.soc12 === 'number' && isFinite(t.soc12)) ? ('12V ' + Math.round(t.soc12) + '%') : '12V --%';
                const s12Col = (typeof t.soc12 === 'number' && t.soc12 < 40) ? COL.red : ((typeof t.soc12 === 'number' && t.soc12 < 55) ? COL.amber : COL.white);
                const sz = idx === 0 ? 19 : 16;
                drawTextOutline(cv, s12Str, 6, by, sz, s12Col, { font: 'bold', align: 'left' });
            } else if (m === 'headway') {
                const hp = formatLeadHeadwayParts(t.leadVehicle, units, 'full');
                if (hp) {
                    const hwTxt = hp.primaryStr + (hp.secDistStr ? ('  ' + hp.secDistStr) : '') + (hp.deltaStr ? ('  ' + hp.deltaStr) : '');
                    const hFit = fitTextLine(cv, hwTxt, rowMaxW, [16, 14, 13], 'bold');
                    drawTextOutline(cv, hFit.text, 6, by, hFit.size, hp.primaryCol, { font: 'bold', align: 'left' });
                }
            } else if (m === 'soc_oil') {
                const f = fitTextLine(cv, socStr + '  ' + oilStr, rowMaxW, [16, 14, 13], 'bold');
                drawTextOutline(cv, f.text, 6, by, f.size, COL.softBlue, { font: 'bold', align: 'left' });
            } else if (m === 'temps') {
                const f = fitTextLine(cv, oilStr + '  ' + coolStr, rowMaxW, [16, 14, 13], 'bold');
                drawTextOutline(cv, f.text, 6, by, f.size, tempCol, { font: 'bold', align: 'left' });
            } else if (m === 'odometer') {
                const odo = formatOdometer(t.odoKm, units);
                const f = fitTextLine(cv, tr('ODO') + ' ' + odo.text, rowMaxW, [16, 14, 13], 'bold');
                drawTextOutline(cv, f.text, 6, by, f.size, COL.softBlue, { font: 'bold', align: 'left' });
            } else if (m === 'brake') {
                const hSegs = 12;
                const stepX = 14;
                const segH = 6;
                const segY = by - 9;
                if (brakeLit > 0) {
                    const hLit = brakeHold ? 1 : clamp(Math.round((fg / 0.55) * hSegs), 1, hSegs);
                    // Grow RIGHT-to-LEFT (amber -> orange -> red), matching instrument cluster _paintBrakeRail
                    for (let i = 0; i < hSegs; i++) {
                        const sx = 6 + i * stepX;
                        const fromRight = hSegs - 1 - i;
                        const sc = fromRight < hLit
                            ? (fromRight >= 8 ? COL.red : (fromRight >= 4 ? COL.orange : COL.amber))
                            : COL.mapRailDim;
                        cv.fillRect(sx - 1, segY - 1, stepX - 1, segH + 2, COL.outline);
                        cv.fillRect(sx, segY, stepX - 3, segH, sc);
                    }
                    if (!brakeHold && fg > 0.02) {
                        const hasBar = typeof t.brakeBar === 'number' && isFinite(t.brakeBar) && t.brakeBar >= 1.5;
                        const bStr = hasBar ? (Math.round(t.brakeBar) + ' bar') : (fg.toFixed(2) + 'g');
                        drawTextOutline(cv, bStr, 6 + hSegs * stepX + 4, by, 14, fg >= 0.36 ? COL.red : COL.amber, { font: 'bold', align: 'left' });
                    }
                } else if (typeof iceChargeKw === 'number' && isFinite(iceChargeKw) && iceChargeKw > 0) {
                    const hChgLit = clamp(Math.round((iceChargeKw / ICE_CHARGE_MAX_KW) * hSegs), 1, hSegs);
                    // Grow LEFT-to-RIGHT in cyan, matching instrument cluster _paintBrakeRail
                    for (let i = 0; i < hSegs; i++) {
                        const sx = 6 + i * stepX;
                        const sc = i < hChgLit ? COL.cyan : COL.mapRailDim;
                        cv.fillRect(sx - 1, segY - 1, stepX - 1, segH + 2, COL.outline);
                        cv.fillRect(sx, segY, stepX - 3, segH, sc);
                    }
                    const boltX = 6 + hSegs * stepX + 3;
                    drawLightningBolt(cv, boltX, by - 12, COL.cyan, 13);
                    drawTextOutline(cv, '+' + iceChargeKw.toFixed(1) + ' kW', boltX + 11, by, 14, COL.cyan, { font: 'bold', align: 'left' });
                }
            }
        }
    }

    _paintMapLeft(cv, t, units, mode, coldOilOrThresh) {
        cv.clear(COL.clear);
        const thresh = (typeof coldOilOrThresh === 'object' && coldOilOrThresh)
            ? coldOilOrThresh
            : { coldOilC: Number(coldOilOrThresh) || 75, oilWarnC: 118, coolantWarnC: 108, gearboxWarnC: 105 };
        const oil = formatTemp(t.oilTempC, units);
        const isColdOil = typeof t.oilTempC === 'number' && t.oilTempC < thresh.coldOilC;
        const isHotOil = typeof t.oilTempC === 'number' && t.oilTempC >= thresh.oilWarnC;
        const colOil = isColdOil ? COL.icyBlue : (isHotOil ? COL.red : COL.white);
        const oilTag = tr('OIL');
        const oilTagW = drawTextOutline(cv, oilTag, 4, 27, 18, COL.tagBlue, { font: 'bold', align: 'left' });
        drawTextOutline(cv, oil.text, Math.max(50, Math.ceil(4 + oilTagW + 6)), 28, 24, colOil, { font: 'bold', align: 'left' });

        if (mode === 'oil_gbx') {
            const gbx = formatTemp(t.gearboxOilC, units);
            const colGbx = (typeof t.gearboxOilC === 'number' && t.gearboxOilC >= thresh.gearboxWarnC) ? COL.red : COL.white;
            const gbxTag = tr('GBX');
            const gbxTagW = drawTextOutline(cv, gbxTag, 4, 58, 18, COL.tagBlue, { font: 'bold', align: 'left' });
            drawTextOutline(cv, gbx.text, Math.max(50, Math.ceil(4 + gbxTagW + 6)), 59, 24, colGbx, { font: 'bold', align: 'left' });
        } else {
            const cool = formatTemp(t.coolantTempC, units);
            const colCool = (typeof t.coolantTempC === 'number' && t.coolantTempC >= thresh.coolantWarnC) ? COL.red : COL.white;
            const clTag = tr('CL');
            const clTagW = drawTextOutline(cv, clTag, 4, 58, 18, COL.tagBlue, { font: 'bold', align: 'left' });
            drawTextOutline(cv, cool.text, Math.max(50, Math.ceil(4 + clTagW + 6)), 59, 24, colCool, { font: 'bold', align: 'left' });
        }
    }

    _paintMapRight(cv, gearStr, t, units, cornerRightMode, showBrakeRail, showBrakeNum, fg, litCount, absActive, alertObj, iceChargeKw) {
        cv.clear(COL.clear);

        const rawMapAlert = alertObj && (alertObj.hudText || alertObj.label);
        const mapAlertTxt = rawMapAlert ? tr(rawMapAlert) : '';
        if (mapAlertTxt && !(showBrakeRail && litCount > 0)) {
            const aCol = alertObj.severity === 'red' ? COL.red : COL.amber;
            const mFit = fitTextLine(cv, mapAlertTxt, cv.w - 10, [18, 16, 14], 'bold');
            drawTextOutline(cv, mFit.text, cv.w - 6, 21, mFit.size, aCol, { font: 'bold', align: 'right' });
        } else if (showBrakeRail) {
            const segN = 14;
            const mLit = litCount > 0
                ? (litCount === 1 && fg <= 0.02 ? 1 : clamp(Math.round((fg / 0.55) * segN), 1, segN))
                : 0;
            const mChgLit = (mLit === 0 && typeof iceChargeKw === 'number' && isFinite(iceChargeKw) && iceChargeKw > 0)
                ? clamp(Math.round((iceChargeKw / ICE_CHARGE_MAX_KW) * segN), 1, segN)
                : 0;
            const rightX = cv.w - 6;
            for (let i = 0; i < segN; i++) {
                const sx = rightX - (i + 1) * 10 + 3;
                let sc = COL.mapRailDim;
                if (i < mLit) {
                    sc = i >= 9 ? COL.red : (i >= 4 ? COL.orange : COL.amber);
                } else if (mChgLit > 0 && (segN - 1 - i) < mChgLit) {
                    sc = COL.cyan;
                }
                cv.fillRect(sx - 1, 9, 9, 10, COL.outline);
                cv.fillRect(sx, 10, 7, 8, sc);
            }
            if (litCount > 0 && showBrakeNum) {
                const hasBar = typeof t.brakeBar === 'number' && isFinite(t.brakeBar) && t.brakeBar >= 1.5;
                const valStr = hasBar ? (Math.round(t.brakeBar) + ' bar') : (fg.toFixed(2) + 'g');
                const lbl = (absActive ? 'ABS ' : '') + valStr;
                const bCol = (fg >= 0.36 || absActive) ? COL.red : COL.amber;
                drawTextOutline(cv, lbl, rightX - segN * 10 - 6, 20, 16, bCol, { font: 'bold', align: 'right' });
            } else if (mChgLit > 0 && showBrakeNum) {
                const chgStr = '+' + iceChargeKw.toFixed(1) + ' kW';
                const txRight = rightX - segN * 10 - 6;
                const tw = drawTextOutline(cv, chgStr, txRight, 20, 15, COL.cyan, { font: 'bold', align: 'right' });
                drawLightningBolt(cv, Math.max(2, Math.round(txRight - tw - 11)), 8, COL.cyan, 13);
            }
        }

        if (gearStr) {
            drawTextOutline(cv, gearStr, 84, 60, 28, COL.white, { font: 'bold', align: 'right' });
        }

        if (cornerRightMode !== 'off') {
            const m = formatCornerRightMetric(t, units, cornerRightMode);
            const valX = cv.w - 6;
            const valW = drawTextOutline(cv, m.valText, valX, 60, 28, m.col, { font: 'num', align: 'right' });
            drawTextOutline(cv, m.tag, valX - valW - 6, 58, 18, COL.tagGray, { font: 'bold', align: 'right' });
        }
    }

    _dropSpeedGpu() {
        const g = this._speedGpu;
        if (!g) return;
        this._speedGpu = null;
        if (this.cr && typeof this.cr.drop === 'function') {
            if (g.textRef) this.cr.drop(g.textRef);
            if (g.shadowRef) this.cr.drop(g.shadowRef);
            if (g.fontRef) this.cr.drop(g.fontRef);
            if (g.shadowFontRef) this.cr.drop(g.shadowFontRef);
        }
    }

    _setSpeedGpuVisible(vis) {
        const g = this._speedGpu;
        if (!g || g.visible === Boolean(vis)) return;
        g.visible = Boolean(vis);
        if (this.cr && typeof this.cr.set === 'function') {
            if (g.shadowRef) this.cr.set(g.shadowRef, { visible: g.visible });
            if (g.textRef) this.cr.set(g.textRef, { visible: g.visible });
        }
    }

    _syncSpeedGpu(spRect, valStr, effFontSz, fontStyleOpt, digitY, alignOpt, digitBoxW) {
        if (this._speedGpuFailed || !this.cr || !this.crTexts ||
            typeof this.cr.font !== 'function' ||
            typeof this.cr.text !== 'function' ||
            typeof this.cr.setText !== 'function') {
            return false;
        }
        const fKey = (fontStyleOpt === 'oem' || fontStyleOpt === 'num') ? 'num' : 'sport';
        const alignMode = alignOpt === 'right' ? 'right' : 'center';
        const fontKey = fKey + '|' + effFontSz + '|' + alignMode;
        const txt = String(valStr !== undefined ? valStr : '--');
        const tw = (typeof digitBoxW === 'number' && digitBoxW >= 32) ? digitBoxW : spRect.w;

        if (!this._speedGpu || this._speedGpu.fontKey !== fontKey) {
            this._dropSpeedGpu();
            this._reclaimUnusedGpuFonts(true);
            if (this._activeGpuFontCount() + 2 > 8) return false;
            const atlas = buildSpeedGlyphAtlas(fKey, effFontSz);
            if (!atlas) return false;
            const fontRef = this.cr.font({
                target: 'panel',
                w: atlas.w,
                h: atlas.h,
                pixels: atlas.pixels,
                line: atlas.line,
                glyphs: atlas.glyphs,
            });
            if (!fontRef) return false;
            const shadowFontRef = this.cr.font({
                target: 'panel',
                w: atlas.w,
                h: atlas.h,
                pixels: atlas.shadowPixels || atlas.pixels,
                line: atlas.line,
                glyphs: atlas.shadowGlyphs || atlas.glyphs,
            });
            if (!shadowFontRef) {
                if (typeof this.cr.drop === 'function') this.cr.drop(fontRef);
                return false;
            }
            const tx = spRect.x;
            const ty = spRect.y + (digitY - atlas.baselineY);
            const th = atlas.line + 4;
            const shadowRef = this.cr.text({
                target: 'panel',
                klass: 'overlay',
                z: 12,
                x: tx + 2,
                y: ty + 3,
                w: tw,
                h: th,
                font: shadowFontRef,
                max: 6,
                align: alignMode,
                size: atlas.line,
                color: [0, 0, 0, 0.96],
                visible: true,
                contend: false,
                text: txt,
            });
            const textRef = this.cr.text({
                target: 'panel',
                klass: 'overlay',
                z: 13,
                x: tx,
                y: ty,
                w: tw,
                h: th,
                font: fontRef,
                max: 6,
                align: alignMode,
                size: atlas.line,
                color: [1, 1, 1, 1],
                visible: true,
                contend: false,
                text: txt,
            });
            if (!shadowRef || !textRef) {
                if (textRef && typeof this.cr.drop === 'function') this.cr.drop(textRef);
                if (shadowRef && typeof this.cr.drop === 'function') this.cr.drop(shadowRef);
                if (typeof this.cr.drop === 'function') this.cr.drop(fontRef);
                if (typeof this.cr.drop === 'function') this.cr.drop(shadowFontRef);
                return false;
            }
            this._speedGpu = {
                fontKey,
                fontRef,
                shadowFontRef,
                fontAtlasRef: this._getFontAtlasRef(fontRef),
                shadowFontAtlasRef: this._getFontAtlasRef(shadowFontRef),
                shadowRef,
                textRef,
                atlas,
                x: tx,
                y: ty,
                w: tw,
                h: th,
                text: txt,
                visible: true,
            };
            return true;
        }

        const g = this._speedGpu;
        const tx = spRect.x;
        const ty = spRect.y + (digitY - g.atlas.baselineY);
        const th = g.atlas.line + 4;
        if (g.x !== tx || g.y !== ty || g.w !== tw || g.h !== th) {
            g.x = tx;
            g.y = ty;
            g.w = tw;
            g.h = th;
            this.cr.set(g.shadowRef, { x: tx + 2, y: ty + 3, w: tw, h: th });
            this.cr.set(g.textRef, { x: tx, y: ty, w: tw, h: th });
        }
        this._setSpeedGpuVisible(true);
        if (g.text !== txt) {
            g.text = txt;
            this.cr.setText(g.shadowRef, txt);
            this.cr.setText(g.textRef, txt);
        }
        return true;
    }

    renderSpeedFast(speedKmh, units, settingsObj) {
        const ctx = this._lastSpeedCtx;
        if (!ctx || !ctx.show || !this.lastSummary || !this.lastSummary.panelAllowed) return false;
        const s = settingsObj || {};
        if (s.enabled === false) return false;
        const spdFmt = formatSpeed(speedKmh, units, s.speedDisplayOffset);
        if (spdFmt.value === ctx.valStr) return false;
        ctx.valStr = spdFmt.value;

        if (ctx.gpuTextOn && this._speedGpu && this.cr && typeof this.cr.setText === 'function') {
            this._speedGpu.text = spdFmt.value;
            this.cr.setText(this._speedGpu.shadowRef, spdFmt.value);
            this.cr.setText(this._speedGpu.textRef, spdFmt.value);
            return true;
        }

        const lSpd = this.layers.speed;
        if (!lSpd) return false;
        this._paintClusterSpeed(
            lSpd.cv, spdFmt, ctx.showUnit, ctx.effFontSz,
            ctx.speedPlate, ctx.speedFontStyle, false
        );
        lSpd._renderedKey = [
            spdFmt.value, spdFmt.unit, ctx.effFontSz, ctx.speedFontStyle,
            ctx.showUnit ? 1 : 0, ctx.speedPlate, lSpd.rect.w, lSpd.rect.h,
        ].join('|');
        this._upload('speed');
        return true;
    }

    _paintClusterSpeed(cv, spd, showUnit, fontSizeOpt, plateOpt, fontStyleOpt, skipDigits) {
        cv.clear(COL.clear);
        const plateStyle = resolvePlateStyle(plateOpt, 'none');
        if (plateStyle !== 'none') {
            paintNaturalGlassPlate(cv, 18, { style: plateStyle });
        }
        const plateOn = plateStyle !== 'none' && plateStyle !== 'outline_only';
        const isOem = (fontStyleOpt === 'oem' || fontStyleOpt === 'num');
        const fKey = isOem ? 'num' : 'sport';
        const valStr = String(spd && spd.value !== undefined ? spd.value : '--');
        const unitStr = (showUnit !== false && spd && spd.unit) ? String(spd.unit) : '';
        const sz = clamp(Number(fontSizeOpt) || 84, 48, 112);
        const unitSz = clamp(Math.round(sz * 0.29), 18, 30);
        const digitY = Math.round(cv.h * 0.77);

        if (unitStr) {
            const padX = plateOn ? 16 : 10;
            const gap = Math.max(8, Math.round(sz * 0.11));
            const unitW = Math.ceil(cv.textWidth(unitStr, unitSz, { font: 'bold' }));
            const digitRightX = Math.max(48, cv.w - padX - unitW - gap);
            if (!skipDigits) {
                drawTextBoldShadow(cv, valStr, digitRightX, digitY, sz, COL.white, { font: fKey, align: 'right' });
            }
            const unitY = digitY - (isOem ? 0 : Math.round(sz * 0.05));
            drawTextBoldShadow(cv, unitStr, digitRightX + gap, unitY, unitSz, '#eef3f9', { font: 'bold', align: 'left' });
        } else if (!skipDigits) {
            drawTextBoldShadow(cv, valStr, Math.round(cv.w / 2), digitY, sz, COL.white, { font: fKey, align: 'center' });
        }
    }

    _blitRgbaBilinear(cv, img, dstX0, dstY0, dstW, dstH) {
        const x0i = Math.round(dstX0);
        const y0i = Math.round(dstY0);
        const dwi = Math.round(dstW);
        const dhi = Math.round(dstH);
        if (!cv || !img || !img.rgba || img.w <= 0 || img.h <= 0 || dwi <= 0 || dhi <= 0) return;
        const sw = img.w, sh = img.h, sbuf = img.rgba;
        const dbuf = cv.d, cw = cv.w, ch = cv.h;
        for (let dy = 0; dy < dhi; dy++) {
            const py = y0i + dy;
            if (py < 0 || py >= ch) continue;
            const sy = ((dy + 0.5) * sh) / dhi - 0.5;
            const y0 = clamp(Math.floor(sy), 0, sh - 1);
            const y1 = Math.min(sh - 1, y0 + 1);
            const fy = clamp(sy - y0, 0, 1);
            for (let dx = 0; dx < dwi; dx++) {
                const px = x0i + dx;
                if (px < 0 || px >= cw) continue;
                const sx = ((dx + 0.5) * sw) / dwi - 0.5;
                const x0 = clamp(Math.floor(sx), 0, sw - 1);
                const x1 = Math.min(sw - 1, x0 + 1);
                const fx = clamp(sx - x0, 0, 1);
                const o00 = (y0 * sw + x0) * 4, o10 = (y0 * sw + x1) * 4;
                const o01 = (y1 * sw + x0) * 4, o11 = (y1 * sw + x1) * 4;
                const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy);
                const w01 = (1 - fx) * fy, w11 = fx * fy;
                const sa = (sbuf[o00 + 3] * w00 + sbuf[o10 + 3] * w10 + sbuf[o01 + 3] * w01 + sbuf[o11 + 3] * w11) / 255;
                if (sa <= 0.01) continue;
                const sr = sbuf[o00] * w00 + sbuf[o10] * w10 + sbuf[o01] * w01 + sbuf[o11] * w11;
                const sg = sbuf[o00 + 1] * w00 + sbuf[o10 + 1] * w10 + sbuf[o01 + 1] * w01 + sbuf[o11 + 1] * w11;
                const sb = sbuf[o00 + 2] * w00 + sbuf[o10 + 2] * w10 + sbuf[o01 + 2] * w01 + sbuf[o11 + 2] * w11;
                const di = (py * cw + px) * 4;
                const da = dbuf[di + 3] / 255;
                const outA = sa + da * (1 - sa);
                if (outA > 0.002) {
                    dbuf[di] = Math.round((sr * sa + dbuf[di] * da * (1 - sa)) / outA);
                    dbuf[di + 1] = Math.round((sg * sa + dbuf[di + 1] * da * (1 - sa)) / outA);
                    dbuf[di + 2] = Math.round((sb * sa + dbuf[di + 2] * da * (1 - sa)) / outA);
                    dbuf[di + 3] = Math.min(255, Math.round(outA * 255));
                }
            }
        }
    }

    _decodeBridgeLanePng(lanePng, laneHash) {
        if (!lanePng || typeof lanePng !== 'string' || lanePng.length < 24) return null;
        try {
            const laneKey = laneHash || lanePng.slice(0, 32);
            if (!this._turnLaneCache || this._turnLaneCache.key !== laneKey) {
                const dec = decodeImage(Buffer.from(lanePng, 'base64'));
                this._turnLaneCache = { key: laneKey, img: dec || null };
            }
            const cand = this._turnLaneCache && this._turnLaneCache.img;
            if (cand && cand.w > 0 && cand.h > 0 && cand.rgba) {
                if (!cand._checkedBright) {
                    cand._checkedBright = true;
                    let maxL = 0;
                    const sbuf = cand.rgba;
                    const nPx = cand.w * cand.h;
                    for (let i = 0; i < nPx; i++) {
                        const a = sbuf[i * 4 + 3];
                        if (a > 24) {
                            const l = 0.299 * sbuf[i * 4] + 0.587 * sbuf[i * 4 + 1] + 0.114 * sbuf[i * 4 + 2];
                            if (l > maxL) maxL = l;
                        }
                    }
                    if (maxL < 140) {
                        for (let i = 0; i < nPx; i++) {
                            const a = sbuf[i * 4 + 3];
                            if (a > 0) {
                                sbuf[i * 4] = 244;
                                sbuf[i * 4 + 1] = 248;
                                sbuf[i * 4 + 2] = 255;
                            }
                        }
                    }
                }
                return cand;
            }
        } catch (e) { /* ignore corrupt png */ }
        return null;
    }

    _paintBridgeLaneBar(cv, lanePng, laneHash) {
        cv.clear(COL.clear);
        const img = this._decodeBridgeLanePng(lanePng, laneHash);
        if (!img) return false;
        const padX = 16;
        const padY = 8;
        const maxW = Math.max(24, cv.w - padX * 2);
        const maxH = Math.max(20, cv.h - padY * 2);
        const ls = Math.min(maxW / img.w, maxH / img.h, 2.4);
        const drawW = Math.max(16, Math.round(img.w * ls));
        const drawH = Math.max(16, Math.round(img.h * ls));
        const plateW = Math.min(cv.w, drawW + padX * 2);
        const plateH = Math.min(cv.h, drawH + padY * 2);
        const px = Math.round((cv.w - plateW) / 2);
        const py = Math.round((cv.h - plateH) / 2);
        paintNaturalGlassPlate(cv, Math.max(10, Math.round(plateH * 0.28)), {
            style: 'glass_solid',
            box: { x: px, y: py, w: plateW, h: plateH },
        });
        this._blitRgbaBilinear(cv, img, Math.round((cv.w - drawW) / 2), Math.round((cv.h - drawH) / 2), drawW, drawH);
        return true;
    }

    _paintClusterTurnCard(cv, guide, units, plateOpt, scaleOpt, alignOpt, textOffsetXOpt) {
        cv.clear(COL.clear);
        if (!guide) return false;

        const plateStyle = resolvePlateStyle(plateOpt, 'glass_light');
        const plateOn = plateStyle !== 'none' && plateStyle !== 'outline_only';
        const drawTxt = plateOn ? drawTextClean : drawTextOutline;
        const sc = clamp(Number(scaleOpt) || 1.0, 0.75, 1.45);
        const hFit = Math.min(sc, cv.h / 92);
        const alignMode = (alignOpt === 'center' || alignOpt === 'left') ? alignOpt : 'auto_fit';
        const txtOff = clamp(Math.round(Number(textOffsetXOpt) || 0), -80, 80);

        const padX = Math.max(10, Math.round(13 * sc));
        const arrowSlotW = Math.round(48 * hFit);
        const innerGap = Math.max(6, Math.round(9 * sc));

        let laneImg = null;
        let laneDrawW = 0;
        let laneDrawH = 0;
        let laneReserveW = 0;
        const laneGap = Math.max(10, Math.round(12 * sc));
        if (guide.lanePng && typeof guide.lanePng === 'string' && guide.lanePng.length >= 24) {
            const cand = this._decodeBridgeLanePng(guide.lanePng, guide.laneHash);
            if (cand) {
                const maxLaneW = Math.min(Math.round(180 * sc), Math.round(cv.w * 0.41));
                const maxLaneH = Math.min(Math.round(44 * hFit), Math.max(24, cv.h - Math.round(34 * hFit)));
                const ls = Math.min(maxLaneW / cand.w, maxLaneH / cand.h, 2.2);
                laneDrawW = Math.max(16, Math.round(cand.w * ls));
                laneDrawH = Math.max(16, Math.round(cand.h * ls));
                laneImg = cand;
                laneReserveW = laneGap + laneDrawW;
            }
        }

        const badge = guide.exitBadge ? String(guide.exitBadge).trim() : '';
        const badgeFont = Math.max(12, Math.round(15 * hFit));
        const badgeH = Math.max(18, Math.round(24 * hFit));
        const bw = badge ? measureExitBadge(cv, badge, badgeFont) : 0;
        const badgeGap = bw ? Math.max(6, Math.round(9 * sc)) : 0;

        const distStr = guide.dist ? String(guide.dist) : '--';
        const unitStr = guide.unit ? String(guide.unit) : '';
        const unitFont = Math.max(13, Math.round(19 * hFit));
        const unitW = unitStr ? cv.textWidth(unitStr, unitFont, { font: 'bold' }) : 0;
        const unitGap = Math.max(4, Math.round(5 * sc));
        const unitReserve = unitStr ? (unitW + unitGap) : 0;

        const distSizes = [33, 28, 24, 20].map((v) => Math.max(14, Math.round(v * hFit)));
        const roadSizes = [21, 18, 16, 14].map((v) => Math.max(12, Math.round(v * hFit)));
        const maxFullTextW = Math.max(60, cv.w - padX * 2 - arrowSlotW - innerGap - laneReserveW);
        const maxDistW = Math.max(40, maxFullTextW - (bw + badgeGap) - unitReserve);
        const dFit = fitTextLine(cv, distStr, maxDistW, distSizes, 'bold');

        const fallbackRoad = guide.kind === 'destination'
            ? tr('Destination')
            : ((guide.kind === 'turn' && guide.dir === 'STRAIGHT_ON') ? tr('Continue straight') : tr('Ahead'));
        const roadRaw = (guide.road && String(guide.road).trim()) ? String(guide.road).trim() : fallbackRoad;
        const rFit = fitTextLine(cv, roadRaw, maxFullTextW, roadSizes, 'bold');

        const dwEst = cv.textWidth(dFit.text, dFit.size, { font: 'bold' });
        const topRowW = dwEst + unitReserve + bw + badgeGap;
        const roadW = cv.textWidth(rFit.text, rFit.size, { font: 'bold' });
        const contentTextW = Math.max(topRowW, roadW);

        const minBoxW = (plateStyle === 'glass_solid' || plateStyle === 'frost_solid' || plateStyle === 'blackbar_clean') ? Math.round(216 * sc) : Math.round(184 * sc);
        const boxW = alignMode === 'auto_fit'
            ? Math.round(clamp(padX * 2 + arrowSlotW + innerGap + contentTextW + laneReserveW + 8, Math.min(cv.w, minBoxW), cv.w))
            : cv.w;
        const boxX = Math.round((cv.w - boxW) / 2);

        if (plateStyle !== 'none') {
            paintNaturalGlassPlate(cv, Math.max(11, Math.round(16 * hFit)), {
                style: plateStyle,
                box: { x: boxX, y: 0, w: boxW, h: cv.h },
            });
        }

        const arrowCx = boxX + padX + Math.round(arrowSlotW * 0.44);
        const arrowCy = Math.round(cv.h / 2);
        const arrowScale = Math.min(1.15, Math.max(0.58, (cv.h - Math.round(12 * hFit)) / 92));
        let drewBridgeIcon = false;
        if (guide.iconPng && typeof guide.iconPng === 'string' && guide.iconPng.length >= 24) {
            try {
                const iconKey = guide.iconHash || guide.iconPng.slice(0, 32);
                if (!this._turnIconCache || this._turnIconCache.key !== iconKey) {
                    const dec = decodeImage(Buffer.from(guide.iconPng, 'base64'));
                    this._turnIconCache = { key: iconKey, img: dec || null };
                }
                const img = this._turnIconCache && this._turnIconCache.img;
                if (img && img.w > 0 && img.h > 0 && img.rgba) {
                    const targetSz = clamp(Math.round(Math.min(arrowSlotW - 2, cv.h - Math.round(18 * hFit))), 24, 60);
                    this._blitRgbaBilinear(cv, img, Math.round(arrowCx - targetSz / 2), Math.round(arrowCy - targetSz / 2), targetSz, targetSz);
                    drewBridgeIcon = true;
                }
            } catch (e) { drewBridgeIcon = false; }
        }
        if (!drewBridgeIcon) {
            drawArrow(cv, guide, arrowCx, arrowCy, arrowScale, [244, 248, 255, 255], [108, 126, 150, 225]);
        }

        const rxBase = boxX + padX + arrowSlotW + innerGap;
        const cardRightEdge = boxX + boxW - padX;
        const rightEdge = laneImg ? (cardRightEdge - laneReserveW) : cardRightEdge;

        if (laneImg) {
            const divX = Math.round(rightEdge + laneGap * 0.42);
            const divTop = Math.round(cv.h * 0.20);
            const divH = Math.max(16, cv.h - divTop * 2);
            cv.fillRect(divX, divTop, 1, divH, COL.divider);
            const laneX0 = Math.round(cardRightEdge - laneDrawW);
            const laneY0 = Math.round((cv.h - laneDrawH) / 2);
            this._blitRgbaBilinear(cv, laneImg, laneX0, laneY0, laneDrawW, laneDrawH);
        }

        if (badge) {
            drawExitBadge(cv, badge, rightEdge - bw, Math.max(5, Math.round(11 * hFit)), badgeH, badgeFont);
        }

        const distY = Math.round(cv.h * 0.45);
        const roadY = Math.round(cv.h * 0.81);

        if (alignMode === 'center') {
            const availEnd = rightEdge - (bw ? (bw + badgeGap) : 0);
            const zoneMid = Math.round((rxBase + rightEdge) / 2) + txtOff;
            const distBlockW = dwEst + unitReserve;
            const distStartX = clamp(
                Math.round((rxBase + availEnd) / 2 - distBlockW / 2) + txtOff,
                Math.max(4, boxX + 6),
                Math.max(4, availEnd - distBlockW)
            );
            const dw = drawTxt(cv, dFit.text, distStartX, distY, dFit.size, COL.white, { font: 'bold', align: 'left' });
            if (unitStr) {
                drawTxt(cv, unitStr, distStartX + dw + unitGap, distY - Math.max(1, Math.round(2 * sc)), unitFont, '#7dc4ff', { font: 'bold', align: 'left' });
            }
            const halfRoad = Math.round(roadW / 2);
            const roadCx = clamp(zoneMid, Math.max(4, rxBase - 16) + halfRoad, Math.max(Math.max(4, rxBase - 16) + halfRoad, rightEdge - halfRoad));
            drawTxt(cv, rFit.text, roadCx, roadY, rFit.size, '#dbe7f5', { font: 'bold', align: 'center' });
        } else {
            const rx = clamp(rxBase + txtOff, Math.max(4, boxX + arrowSlotW + 2), Math.max(Math.max(4, boxX + arrowSlotW + 2), rightEdge - 48));
            const dw = drawTxt(cv, dFit.text, rx, distY, dFit.size, COL.white, { font: 'bold', align: 'left' });
            if (unitStr) {
                drawTxt(cv, unitStr, rx + dw + unitGap, distY - Math.max(1, Math.round(2 * sc)), unitFont, '#7dc4ff', { font: 'bold', align: 'left' });
            }
            drawTxt(cv, rFit.text, rx, roadY, rFit.size, '#dbe7f5', { font: 'bold', align: 'left' });
        }
        return true;
    }

    _paintClusterEtaPill(cv, eta, units, plateOpt, scaleOpt) {
        cv.clear(COL.clear);
        if (!eta || (!eta.text && typeof eta.remainMeters !== 'number')) return false;

        const plateStyle = resolvePlateStyle(plateOpt, 'glass_light');
        const plateOn = plateStyle !== 'none' && plateStyle !== 'outline_only';
        if (plateStyle !== 'none') {
            const rad = Math.floor((cv.h - 6) / 2);
            paintNaturalGlassPlate(cv, rad, { style: plateStyle });
        }
        const drawTxt = plateOn ? drawTextClean : drawTextOutline;
        const sc = clamp(Number(scaleOpt) || 1.0, 0.75, 1.45);

        const lang = getLanguage();
        const isTw = lang === 'zh-TW';
        const isZh = lang === 'zh-CN' || isTw;
        const arriveWord = isTw ? '\u5230\u9054' : '\u5230\u8fbe';
        const hourWord = isTw ? '\u5c0f\u6642' : '\u5c0f\u65f6';
        const minLongWord = isTw ? '\u5206\u9418' : '\u5206\u949f';
        const etaPrefix = eta.text ? (isZh ? (eta.text + ' ' + arriveWord) : ('ETA ' + eta.text)) : '';
        const parts = [];
        if (typeof eta.remainSec === 'number' && isFinite(eta.remainSec) && eta.remainSec > 0) {
            const mins = Math.max(1, Math.round(eta.remainSec / 60));
            if (mins >= 60) {
                const h = Math.floor(mins / 60);
                const m = mins % 60;
                parts.push(isZh ? (h + hourWord + (m > 0 ? (m + '\u5206') : '')) : (h + 'h' + (m > 0 ? (' ' + m + 'm') : '')));
            } else {
                parts.push(isZh ? (mins + minLongWord) : (mins + ' min'));
            }
        }
        if (typeof eta.remainMeters === 'number' && isFinite(eta.remainMeters) && eta.remainMeters > 0) {
            if (units && units.distUnit === 'mi') {
                const mi = eta.remainMeters / 1609.344;
                parts.push((mi >= 10 ? mi.toFixed(0) : mi.toFixed(1)) + ' mi');
            } else if (eta.remainMeters >= 1000) {
                const km = eta.remainMeters / 1000;
                parts.push((km >= 10 ? km.toFixed(0) : km.toFixed(1)) + ' km');
            } else {
                parts.push(Math.round(eta.remainMeters) + ' m');
            }
        }
        const tailStr = parts.length ? ((etaPrefix ? '  |  ' : '') + parts.join('  |  ')) : '';
        const rawFull = etaPrefix + tailStr;
        if (!rawFull) return false;

        const etaSizes = [22, 20, 18, 16].map((v) => Math.max(12, Math.round(v * sc)));
        const fit = fitTextLine(cv, rawFull, Math.max(80, cv.w - Math.round(28 * sc)), etaSizes, 'bold');
        const baseY = Math.round(cv.h / 2 + fit.size * 0.35);
        if (etaPrefix && fit.text.indexOf(etaPrefix) === 0) {
            const fullW = cv.textWidth(fit.text, fit.size, { font: 'bold' });
            const startX = Math.max(10, Math.round((cv.w - fullW) / 2));
            const pw = drawTxt(cv, etaPrefix, startX, baseY, fit.size, '#5bc8ff', { font: 'bold', align: 'left' });
            const rem = fit.text.slice(etaPrefix.length);
            if (rem) drawTxt(cv, rem, startX + pw, baseY, fit.size, COL.white, { font: 'bold', align: 'left' });
        } else {
            drawTxt(cv, fit.text, Math.round(cv.w / 2), baseY, fit.size, COL.white, { font: 'bold', align: 'center' });
        }
        return true;
    }

    close() {
        this._detachCrSockDrain();
        this._syncSportPause(false, Date.now());
        this._revokePanelPreload();
        this._dropMediaProgGpu();
        this._dropBrakeGpu();
        this._dropTripBoomerangGpu();
        this._dropAllGpuTextResources();
        this._rwTargetPage = '';
        this._rwDeliveredPage = '';
        this._rwBlockedPending = false;
        this._lastMediaCtx = null;
        this._wocLaneHold = null;
        if (this.cr) {
            this.cr.close();
            this.cr = null;
        }
        this.connected = false;
        this.ready = false;
        this.hostConfigKey = '';
        this.userMapMode = 'fullview_dials';
        this.hostModeActive = 'native';
        this.crHostLayers = false;
        this.crHostMask = false;
        this.crRenderState = false;
        this.crTexts = false;
        this._speedGpu = null;
        this._speedGpuFailed = false;
        this._wocPreTakeover = null;
        this._lastSpeedCtx = null;
        this._marqueeGpu = null;
        this._marqueeGpuFailed = false;
        this.mediaMarqueeGpuActive = false;
        this.hostingState = '';
        this.hostingReason = '';
        this.mapHostedInto = '';
        this.mapTargetState = '';
        this.mapTargetReason = '';
        this.mapSlotLocked = false;
        this._standbyRescueActive = false;
        this.standbyRescue = false;
        this.wazeStatus = null;
        this.bezelMaskMode = 'off';
        this.lastHudNavKey = '';
        this.lastHudRoadKey = '';
        this.lastRightWidgetKey = '';
        this.lastTurnCardKey = '';
        this.lastEtaPillKey = '';
        this.lastSpeedKey = '';
        this._turnCardHold = null;
        this._iceChgState = {};
        this._backdropCache = null;
        this.layers = {};
    }

    _blitRgbaCentered(cv, rgba, sw, sh, allowUpscale) {
        this._paintCidLaneBar(cv, rgba, sw, sh, { mode: allowUpscale ? 'cluster' : 'hud' });
    }

    _paintCidLaneBar(cv, rgba, sw, sh, opts) {
        cv.clear(COL.clear);
        if (!rgba || !sw || !sh) return;
        const mode = (opts && opts.mode === 'cluster') ? 'cluster' : 'hud';
        const dw = cv.w, dh = cv.h;
        // Measure tight opaque foreground bounds + peak luminance for optical normalization
        let minX = sw, maxX = -1, minY = sh, maxY = -1, peakLum = 1;
        for (let y = 0; y < sh; y++) {
            for (let x = 0; x < sw; x++) {
                const o = (y * sw + x) * 4;
                const a = rgba[o + 3];
                if (a < 28) continue;
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
                if (a >= 96) {
                    const lum = (77 * rgba[o] + 150 * rgba[o + 1] + 29 * rgba[o + 2]) >> 8;
                    if (lum > peakLum) peakLum = lum;
                }
            }
        }
        if (maxX < minX || maxY < minY) return;
        const srcW = Math.max(1, maxX - minX + 1);
        const srcH = Math.max(1, maxY - minY + 1);

        // Normalize every cutout (1-lane .. 5-lane) to a consistent crisp optical arrow height.
        // Cap upscaling so transiently bottom-clipped cutouts never stretch into short fat arrows.
        const targetH = mode === 'cluster'
            ? clamp(38, 24, dh - 16)
            : clamp(34, 22, dh - 10);
        const maxW = mode === 'cluster' ? Math.max(24, dw - 28) : Math.max(24, dw - 16);
        const scale = Math.min(1.10, targetH / srcH, maxW / srcW);
        const tw = Math.max(1, Math.round(srcW * scale));
        const th = Math.max(1, Math.round(srcH * scale));
        const ox = Math.floor((dw - tw) / 2);
        const oy = mode === 'hud'
            ? Math.max(2, Math.floor((dh - th - 6) / 2))
            : Math.floor((dh - th) / 2);

        // Cluster mode: sleek adaptive frosted dark glass pill matching eta_pill & guidance_turn_card
        if (mode === 'cluster') {
            const pillW = clamp(tw + 28, Math.min(dw, 76), dw);
            const pillH = clamp(th + 16, Math.min(dh, 40), dh);
            const px = Math.floor((dw - pillW) / 2);
            const py = Math.floor((dh - pillH) / 2);
            const r = Math.min(12, Math.floor(pillH / 2));
            cv.roundRect(px, py, pillW, pillH, r, [255, 255, 255, 42]);
            cv.roundRect(px + 1, py + 1, pillW - 2, pillH - 2, Math.max(2, r - 1), [8, 12, 22, 188]);
        }

        // Bilinear anti-aliased blit + pixel purity normalization (removes muddy H.264 dark-navy fringes)
        const hiCut = Math.max(135, Math.round(peakLum * 0.74));
        const colHits = new Uint16Array(tw);
        const colHi = new Uint16Array(tw);
        for (let y = 0; y < th; y++) {
            const dy = oy + y;
            if (dy < 0 || dy >= dh) continue;
            const syF = minY + (y + 0.5) * (srcH / th) - 0.5;
            const sy0 = clamp(Math.floor(syF), minY, maxY);
            const sy1 = Math.min(maxY, sy0 + 1);
            const fy = syF - sy0;
            for (let x = 0; x < tw; x++) {
                const dx = ox + x;
                if (dx < 0 || dx >= dw) continue;
                const sxF = minX + (x + 0.5) * (srcW / tw) - 0.5;
                const sx0 = clamp(Math.floor(sxF), minX, maxX);
                const sx1 = Math.min(maxX, sx0 + 1);
                const fx = sxF - sx0;
                const o00 = (sy0 * sw + sx0) * 4;
                const o10 = (sy0 * sw + sx1) * 4;
                const o01 = (sy1 * sw + sx0) * 4;
                const o11 = (sy1 * sw + sx1) * 4;
                const w00 = (1 - fx) * (1 - fy);
                const w10 = fx * (1 - fy);
                const w01 = (1 - fx) * fy;
                const w11 = fx * fy;
                const a = Math.round(rgba[o00 + 3] * w00 + rgba[o10 + 3] * w10 + rgba[o01 + 3] * w01 + rgba[o11 + 3] * w11);
                if (a <= 6) continue;
                const rRaw = rgba[o00] * w00 + rgba[o10] * w10 + rgba[o01] * w01 + rgba[o11] * w11;
                const gRaw = rgba[o00 + 1] * w00 + rgba[o10 + 1] * w10 + rgba[o01 + 1] * w01 + rgba[o11 + 1] * w11;
                const bRaw = rgba[o00 + 2] * w00 + rgba[o10 + 2] * w10 + rgba[o01 + 2] * w01 + rgba[o11 + 2] * w11;
                const lum = (77 * rRaw + 150 * gRaw + 29 * bRaw) / 256;
                const isBright = lum >= hiCut;
                const doff = (dy * dw + dx) * 4;
                const outR = isBright ? 245 : 138;
                const outG = isBright ? 248 : 150;
                const outB = isBright ? 255 : 168;
                const outA = isBright ? a : Math.round(a * 0.84);
                if (mode === 'cluster' && cv.d[doff + 3] > 0) {
                    const fa = outA / 255;
                    cv.d[doff] = Math.round(cv.d[doff] * (1 - fa) + outR * fa);
                    cv.d[doff + 1] = Math.round(cv.d[doff + 1] * (1 - fa) + outG * fa);
                    cv.d[doff + 2] = Math.round(cv.d[doff + 2] * (1 - fa) + outB * fa);
                    cv.d[doff + 3] = Math.min(255, Math.max(cv.d[doff + 3], outA));
                } else {
                    cv.d[doff] = outR;
                    cv.d[doff + 1] = outG;
                    cv.d[doff + 2] = outB;
                    cv.d[doff + 3] = outA;
                }
                if (a >= 72) {
                    colHits[x]++;
                    if (isBright) colHi[x]++;
                }
            }
        }

        // HUD mode: subtle BMW-style vertical lane separators '|' + crisp cyan underline beneath active arrow(s)
        if (mode === 'hud') {
            const spans = [];
            let s0 = -1, gap = 0;
            for (let x = 0; x < tw; x++) {
                if (colHits[x] >= 2) {
                    if (s0 < 0) s0 = x;
                    gap = 0;
                } else if (s0 >= 0) {
                    gap++;
                    if (gap >= 3) {
                        const s1 = x - gap;
                        if (s1 - s0 + 1 >= 5) spans.push({ x0: s0, x1: s1 });
                        s0 = -1;
                        gap = 0;
                    }
                }
            }
            if (s0 >= 0 && (tw - 1 - s0 + 1) >= 5) spans.push({ x0: s0, x1: tw - 1 });
            if (spans.length >= 1 && spans.length <= 8) {
                const sepY0 = Math.max(1, oy + 2);
                const sepH = Math.max(12, th - 4);
                for (let i = 0; i + 1 < spans.length; i++) {
                    const mx = ox + Math.round((spans[i].x1 + spans[i + 1].x0) / 2);
                    if (mx >= 1 && mx < dw - 1) cv.roundRect(mx, sepY0, 1, sepH, 0, [255, 255, 255, 85]);
                }
                const ulY = Math.min(dh - 3, oy + th + 2);
                for (let i = 0; i < spans.length; i++) {
                    let hiSum = 0, totSum = 0;
                    for (let x = spans[i].x0; x <= spans[i].x1; x++) {
                        hiSum += colHi[x];
                        totSum += colHits[x];
                    }
                    if (totSum > 0 && (hiSum / totSum >= 0.35)) {
                        const ux = ox + spans[i].x0;
                        const uw = Math.max(10, spans[i].x1 - spans[i].x0 + 1);
                        cv.roundRect(ux, ulY, uw, 3, 1, [56, 199, 255, 235]);
                    }
                }
            }
        }
    }

    _paintRightJunction(cv, junc, ox, oy, turnDistMeters) {
        cv.clear(COL.clear);
        if (!junc || !junc.rgba || !junc.w || !junc.h) return;
        // Minimalist OEM full-bleed 4:3 rounded card inside KOMBI4 right-wing safe pocket
        // (world x=1300..1644, y=204..468: >=14px clear of right tach bezel ticks & >=22px above GEAR_WIN)
        const cardX = 56, cardY = 116, cardW = 344, cardH = 264;
        cv.roundRect(cardX - 2, cardY - 2, cardW + 4, cardH + 4, 16, [0, 0, 0, 110]);
        const imgX = cardX;
        const imgY = cardY;
        const imgW = cardW;
        const imgH = cardH;
        const sw = junc.w, sh = junc.h, rgba = junc.rgba;
        const scaleX = sw / imgW;
        const scaleY = sh / imgH;
        const rad = 14;
        for (let py = 0; py < imgH; py++) {
            const dy = imgY + py;
            if (dy < 0 || dy >= cv.h) continue;
            const syF = py * scaleY;
            const sy0 = Math.min(sh - 1, Math.floor(syF));
            const sy1 = Math.min(sh - 1, sy0 + 1);
            const fy = syF - sy0;
            const rowOff = dy * cv.w;
            for (let px = 0; px < imgW; px++) {
                let dEdge = Math.min(Math.min(px, imgW - 1 - px), Math.min(py, imgH - 1 - py));
                if (px < rad && py < rad) {
                    const ux = rad - px, uy = rad - py;
                    const dist = Math.sqrt(ux * ux + uy * uy);
                    if (dist > rad) continue;
                    dEdge = Math.min(dEdge, rad - dist);
                } else if (px >= imgW - rad && py < rad) {
                    const ux = px - (imgW - rad - 1), uy = rad - py;
                    const dist = Math.sqrt(ux * ux + uy * uy);
                    if (dist > rad) continue;
                    dEdge = Math.min(dEdge, rad - dist);
                } else if (px < rad && py >= imgH - rad) {
                    const ux = rad - px, uy = py - (imgH - rad - 1);
                    const dist = Math.sqrt(ux * ux + uy * uy);
                    if (dist > rad) continue;
                    dEdge = Math.min(dEdge, rad - dist);
                } else if (px >= imgW - rad && py >= imgH - rad) {
                    const ux = px - (imgW - rad - 1), uy = py - (imgH - rad - 1);
                    const dist = Math.sqrt(ux * ux + uy * uy);
                    if (dist > rad) continue;
                    dEdge = Math.min(dEdge, rad - dist);
                }
                const dx = imgX + px;
                if (dx < 0 || dx >= cv.w) continue;
                const sxF = px * scaleX;
                const sx0 = Math.min(sw - 1, Math.floor(sxF));
                const sx1 = Math.min(sw - 1, sx0 + 1);
                const fx = sxF - sx0;
                const o00 = (sy0 * sw + sx0) * 4;
                const o10 = (sy0 * sw + sx1) * 4;
                const o01 = (sy1 * sw + sx0) * 4;
                const o11 = (sy1 * sw + sx1) * 4;
                const w00 = (1 - fx) * (1 - fy);
                const w10 = fx * (1 - fy);
                const w01 = (1 - fx) * fy;
                const w11 = fx * fy;
                let r = Math.round(rgba[o00] * w00 + rgba[o10] * w10 + rgba[o01] * w01 + rgba[o11] * w11);
                let g = Math.round(rgba[o00 + 1] * w00 + rgba[o10 + 1] * w10 + rgba[o01 + 1] * w01 + rgba[o11 + 1] * w11);
                let b = Math.round(rgba[o00 + 2] * w00 + rgba[o10 + 2] * w10 + rgba[o01 + 2] * w01 + rgba[o11 + 2] * w11);
                let a = dEdge < 1.0 ? Math.round(252 * dEdge) : 252;
                // Subtle 1px titanium-white inner highlight rim ([255,255,255,45] blended)
                if (dEdge >= 0.5 && dEdge < 1.6) {
                    const blend = 45 / 255;
                    r = Math.round(r * (1 - blend) + 255 * blend);
                    g = Math.round(g * (1 - blend) + 255 * blend);
                    b = Math.round(b * (1 - blend) + 255 * blend);
                }
                const doff = (rowOff + dx) * 4;
                cv.d[doff] = r;
                cv.d[doff + 1] = g;
                cv.d[doff + 2] = b;
                cv.d[doff + 3] = a;
            }
        }
    }

    _paintHudJunction(cv, junc) {
        cv.clear(COL.clear);
        if (!junc || !junc.rgba || !junc.w || !junc.h) return;
        const dw = cv.w, dh = cv.h;
        const sw = junc.w, sh = junc.h;
        const rad = 12;
        for (let y = 0; y < dh; y++) {
            const sy = Math.min(sh - 1, Math.floor(y * sh / dh));
            for (let x = 0; x < dw; x++) {
                // Clean borderless anti-aliased rounded corners (no harsh colored frame)
                let dEdge = Math.min(Math.min(x, dw - 1 - x), Math.min(y, dh - 1 - y));
                if (x < rad && y < rad) {
                    const dx = rad - x, dy = rad - y;
                    const dist = Math.sqrt(dx * dx + dy * dy);
                    if (dist > rad) continue;
                    dEdge = Math.min(dEdge, rad - dist);
                } else if (x >= dw - rad && y < rad) {
                    const dx = x - (dw - rad - 1), dy = rad - y;
                    const dist = Math.sqrt(dx * dx + dy * dy);
                    if (dist > rad) continue;
                    dEdge = Math.min(dEdge, rad - dist);
                } else if (x < rad && y >= dh - rad) {
                    const dx = rad - x, dy = y - (dh - rad - 1);
                    const dist = Math.sqrt(dx * dx + dy * dy);
                    if (dist > rad) continue;
                    dEdge = Math.min(dEdge, rad - dist);
                } else if (x >= dw - rad && y >= dh - rad) {
                    const dx = x - (dw - rad - 1), dy = y - (dh - rad - 1);
                    const dist = Math.sqrt(dx * dx + dy * dy);
                    if (dist > rad) continue;
                    dEdge = Math.min(dEdge, rad - dist);
                }
                const doff = (y * dw + x) * 4;
                const sx = Math.min(sw - 1, Math.floor(x * sw / dw));
                const so = (sy * sw + sx) * 4;
                cv.d[doff] = junc.rgba[so];
                cv.d[doff + 1] = junc.rgba[so + 1];
                cv.d[doff + 2] = junc.rgba[so + 2];
                cv.d[doff + 3] = dEdge < 1.0 ? Math.max(0, Math.round(248 * dEdge)) : 248;
            }
        }
    }

    _paintHudCalibration(cv, ox, oy, hudX, hudTopY, juncRect, laneRect) {
        cv.clear(COL.clear);
        const drawBox = (rx, ry, rw, rh, col, tag) => {
            const x = clamp(rx - ox, 1, cv.w - 4);
            const y = clamp(ry - oy, 1, cv.h - 4);
            const w = clamp(rw, 16, cv.w - x - 1);
            const h = clamp(rh, 16, cv.h - y - 1);
            cv.roundRect(x, y, w, h, 4, [255, 255, 255, 16]);
            cv.polyline([[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]], 2, col);
            const mx = Math.round(x + w / 2);
            const my = Math.round(y + h / 2);
            cv.line(mx - 10, my, mx + 10, my, 1.5, col);
            cv.line(mx, my - 10, mx, my + 10, 1.5, col);
            if (tag) drawTextOutline(cv, tag, x + 6, y + 4, 13, '#ffffff', { font: 'label' });
        };
        drawBox(hudX, hudTopY, HUD_BASE.w, HUD_BASE.h, [255, 255, 255, 225], 'HUD');
        drawBox(juncRect.x, juncRect.y, juncRect.w, juncRect.h, [96, 195, 255, 240], 'JUNCTION');
        drawBox(laneRect.x, laneRect.y, laneRect.w, laneRect.h, [74, 240, 148, 240], 'LANES');
        const botLineY = clamp(HUD_OPTICAL_BOTTOM - oy, 4, cv.h - 4);
        cv.line(4, botLineY, cv.w - 4, botLineY, 2, [255, 196, 80, 220]);
        drawTextOutline(cv, 'SAFE BOTTOM 384', 8, Math.max(4, botLineY - 16), 12, '#ffc450', { font: 'label' });
    }
}

function formatEfficiencyStatus(t, eff, profile, units) {
    const tel = t || {};
    const isEv = Boolean(profile && profile.isEv);
    const isPhev = Boolean(profile && profile.vehicleType === 'phev');
    const isDfco = Boolean(!isEv && eff && eff.isDfco);
    const hvKw = (typeof tel.hvKw === 'number' && isFinite(tel.hvKw)) ? tel.hvKw : null;
    const isRegen = isEv
        ? Boolean((profile && profile.mode === 'ev_regen') || (hvKw !== null && hvKw <= -0.5))
        : Boolean(isDfco || (hvKw !== null && hvKw <= -1.0));

    if (tel.sailing === true) {
        return { text: tr('SAILING  -  COASTING FREE'), color: COL.cyan, dotRgb: [56, 199, 255, 255] };
    }
    if (isEv) {
        if (typeof tel.regenRecoveryPct === 'number' && isFinite(tel.regenRecoveryPct)) {
            return {
                text: tr('eDRIVE') + '  -  ' + Math.round(tel.regenRecoveryPct) + '% ' + tr('REGEN RECOVERY'),
                color: COL.cyan,
                dotRgb: [56, 199, 255, 255],
            };
        }
        return {
            text: isRegen ? tr('eDRIVE  -  REGEN ACTIVE') : tr('eDRIVE ACTIVE'),
            color: COL.cyan,
            dotRgb: [56, 199, 255, 255],
        };
    }
    if (isPhev) {
        const r = String(tel.iceStartReason || '').toUpperCase();
        const reasonMap = {
            LOW_SOC: 'ENGINE ON  -  LOW BATTERY',
            COLD_ENG: 'ENGINE ON  -  WARM-UP',
            COLD_HV: 'ENGINE ON  -  COLD BATTERY',
            HVAC: 'ENGINE ON  -  CLIMATE CONTROL',
            DRIVER: 'ENGINE ON  -  POWER DEMAND',
            SYSTEM: 'ENGINE ON  -  SYSTEM REQUEST',
        };
        if (reasonMap[r]) {
            return { text: tr(reasonMap[r]), color: COL.amber, dotRgb: [255, 179, 71, 255] };
        }
        if (isDfco) {
            return { text: tr('COASTING  -  FUEL CUT'), color: COL.cyan, dotRgb: [56, 199, 255, 255] };
        }
        if (hvKw !== null && hvKw <= -1.0) {
            return { text: tr('HYBRID  -  BATTERY CHARGING'), color: COL.cyan, dotRgb: [56, 199, 255, 255] };
        }
        return { text: tr('HYBRID DRIVE'), color: '#cbd5e1', dotRgb: [165, 185, 210, 235] };
    }
    if (isDfco) {
        return { text: tr('COASTING  -  FUEL CUT'), color: COL.cyan, dotRgb: [56, 199, 255, 255] };
    }
    return null;
}

module.exports = {
    OverlayRenderer,
    inspectClusterSlotConfig,
    changes,
    resolveCornerRightMode,
    formatCornerRightMetric,
    resolveTempThresholds,
    formatEfficiencyStatus,
    formatLeadHeadwayParts,
    cabinHvacPalette,
    BELOW_SPEED_BASE,
    GEAR_D_BASE,
    CABIN_TEMP_BASE,
    BRAKE_RAIL_BASE,
    CORNER_LEFT_BASE,
    CORNER_RIGHT_BASE,
    HV_SOC_GAUGE_BASE,
    RIGHT_WIDGET_BASE,
    SPEED_BASE,
    TURN_CARD_BASE,
    ETA_PILL_BASE,
    CLUSTER_CID_LANE_BASE,
    HUD_BASE,
    resolveWocHudPreset,
    normalizeHudMapZoom,
    normalizeHudFilterMode,
    HUD_HEADWAY_BASE,
    HUD_ROAD_BASE,
    HUD_NAV_BASE,
    MAP_SPEED_RECT,
    MAP_LEFT_RECT,
    MAP_RIGHT_RECT,
    MAP_FALLBACK_RECT: MAP_RIGHT_RECT,
    CLUSTER_LAYER_NAMES,
    PANEL_ALL_LAYERS,
    MAP_LAYER_NAMES,
    diffDirtyRects,
    isGpuAsciiText,
    buildAsciiGlyphAtlas,
};
