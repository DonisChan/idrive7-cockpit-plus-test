'use strict';
/**
 * bmw_font.js - Runtime TrueType (glyf/loca/cmap) anti-aliased atlas builder for stock BMW MGU fonts.
 *
 * Reads BMW's on-unit HMI TrueType fonts directly from `/mnt/dataro/dataro2/hmi/common/font/`
 * (`BMWTARG.ttf` Regular + `BMWTALG.ttf` Light, or `BMW_FONT_DIR` in local dev/simulator),
 * rasterizes crisp 4x4-supersampled glyph atlases at startup, caches them in the app's data directory,
 * and hooks into `kit/fonts` so every cluster & HUD text element uses genuine BMW typography
 * without bundling proprietary font binaries in the public repository.
 *
 * Falls back transparently to the bundled open-source fonts whenever `/mnt/dataro/...` is absent.
 * Strict Node 8.16.2 (ES2017): zero external dependencies.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const DEFAULT_MGU_FONT_DIR = '/mnt/dataro/dataro2/hmi/common/font';
const MGU_FONT_CANDIDATES = [
    DEFAULT_MGU_FONT_DIR,
    '/mnt/dataro/dataro1/hmi/common/font',
    '/mnt/dataro/data/hmi/common/font',
    '/mnt/dataro/hddata/hmi/common/font',
    '/mnt/dataro/hmi/common/font',
    '/mnt/dataro2/hmi/common/font',
    '/opt/hmi/data/font',
    '/usr/share/fonts/bmw',
];
const SHARED_FONT_DIR = '/var/opt/cockpit-fullview/fonts';
const LATIN_PACK_FILENAME = 'latin_auto.pack';
const CJK_PACK_FILENAME = 'cjk_gothic.pack';
const LEGACY_CJK_INDEX_FILENAME = 'cjk_legacy_index.pack';
const LEGACY_CJK_HEADER_BYTES = 16;
const LEGACY_CJK_BMP_BYTES = 8192;
const LEGACY_CJK_MIN_BYTES = LEGACY_CJK_HEADER_BYTES + LEGACY_CJK_BMP_BYTES;
const GLYPH_CACHE_MAX = 700;
const GLYPH_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const EMPTY_ALPHA = new Uint8Array(0);
const PLAIN_FALLBACK = {
    0x2018: 0x27, 0x2019: 0x27, 0x201c: 0x22, 0x201d: 0x22,
    0x2013: 0x2d, 0x2014: 0x2d, 0x00a0: 0x20, 0x3000: 0x20,
    0xff08: 0x28, 0xff09: 0x29, 0xff5e: 0x7e, 0xff01: 0x21,
    0xff1f: 0x3f, 0xff1a: 0x3a,
};

const TEXT_CHARS = (function () {
    let s = '';
    for (let c = 32; c < 127; c++) s += String.fromCharCode(c);
    return s + '\u00b0\u00b1\u00b7\u2013\u2014\u2026';
})();
const DIGIT_CHARS = '0123456789.,:-+%\u00b0/ kmhKMHrpmbarpsiVNCFgsxRPDSWLOTAM';

function decodeContoursFromSlice(buf, off, end, decodeSub) {
    if (off + 10 > end || off + 10 > buf.length) return [];
    const nContours = buf.readInt16BE(off);
    if (nContours === 0) return [];

    if (nContours > 0) {
        let p = off + 10;
        const endPts = new Array(nContours);
        for (let i = 0; i < nContours; i++, p += 2) endPts[i] = buf.readUInt16BE(p);
        const numPts = endPts[nContours - 1] + 1;
        const insLen = buf.readUInt16BE(p);
        p += 2 + insLen;

        const flags = new Uint8Array(numPts);
        for (let i = 0; i < numPts; i++) {
            const fl = buf[p++];
            flags[i] = fl;
            if (fl & 0x08) {
                const rep = buf[p++];
                for (let r = 0; r < rep && i + 1 < numPts; r++) flags[++i] = fl;
            }
        }
        const xs = new Int16Array(numPts);
        let curX = 0;
        for (let i = 0; i < numPts; i++) {
            const fl = flags[i];
            if (fl & 0x02) {
                const dx = buf[p++];
                curX += (fl & 0x10) ? dx : -dx;
            } else if (!(fl & 0x10)) {
                curX += buf.readInt16BE(p);
                p += 2;
            }
            xs[i] = curX;
        }
        const ys = new Int16Array(numPts);
        let curY = 0;
        for (let i = 0; i < numPts; i++) {
            const fl = flags[i];
            if (fl & 0x04) {
                const dy = buf[p++];
                curY += (fl & 0x20) ? dy : -dy;
            } else if (!(fl & 0x20)) {
                curY += buf.readInt16BE(p);
                p += 2;
            }
            ys[i] = curY;
        }

        const contours = [];
        let start = 0;
        for (let c = 0; c < nContours; c++) {
            const endIdx = endPts[c];
            const pts = [];
            for (let i = start; i <= endIdx; i++) {
                pts.push({ x: xs[i], y: ys[i], on: Boolean(flags[i] & 0x01) });
            }
            contours.push(pts);
            start = endIdx + 1;
        }
        return contours;
    }

    // Composite glyph (nContours < 0)
    let p = off + 10;
    const out = [];
    let more = true;
    while (more && p + 4 <= end) {
        const cFlags = buf.readUInt16BE(p);
        const subGid = buf.readUInt16BE(p + 2);
        p += 4;
        let dx = 0, dy = 0;
        if (cFlags & 0x0001) {
            if (cFlags & 0x0002) { dx = buf.readInt16BE(p); dy = buf.readInt16BE(p + 2); }
            p += 4;
        } else {
            if (cFlags & 0x0002) { dx = buf.readInt8(p); dy = buf.readInt8(p + 1); }
            p += 2;
        }
        let a = 1, b = 0, c = 0, d = 1;
        if (cFlags & 0x0008) {
            a = d = buf.readInt16BE(p) / 16384; p += 2;
        } else if (cFlags & 0x0040) {
            a = buf.readInt16BE(p) / 16384; d = buf.readInt16BE(p + 2) / 16384; p += 4;
        } else if (cFlags & 0x0080) {
            a = buf.readInt16BE(p) / 16384; b = buf.readInt16BE(p + 2) / 16384;
            c = buf.readInt16BE(p + 4) / 16384; d = buf.readInt16BE(p + 6) / 16384; p += 8;
        }
        const sub = decodeSub(subGid);
        for (let i = 0; i < sub.length; i++) {
            out.push(sub[i].map((pt) => ({
                x: pt.x * a + pt.y * c + dx,
                y: pt.x * b + pt.y * d + dy,
                on: pt.on,
            })));
        }
        more = Boolean(cFlags & 0x0020);
    }
    return out;
}

function buildCmapLookup(cmapBuf) {
    if (!Buffer.isBuffer(cmapBuf) || cmapBuf.length < 4) return null;
    const cmapNum = cmapBuf.readUInt16BE(2);
    let fmt4Off = 0;
    let fmt12Off = 0;
    for (let i = 0; i < cmapNum; i++) {
        const rec = 4 + i * 8;
        if (rec + 8 > cmapBuf.length) break;
        const pid = cmapBuf.readUInt16BE(rec);
        const eid = cmapBuf.readUInt16BE(rec + 2);
        const subOff = cmapBuf.readUInt32BE(rec + 4);
        if (subOff + 4 > cmapBuf.length) continue;
        const fmt = cmapBuf.readUInt16BE(subOff);
        if (fmt === 12 && (pid === 3 || pid === 0)) fmt12Off = subOff;
        else if (fmt === 4 && (pid === 3 || pid === 0) && (!fmt4Off || (pid === 3 && eid === 1))) fmt4Off = subOff;
    }
    if (fmt12Off) {
        const nGroups = cmapBuf.readUInt32BE(fmt12Off + 12);
        const groupsOff = fmt12Off + 16;
        return function (cp) {
            let lo = 0, hi = nGroups - 1;
            while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                const gOff = groupsOff + mid * 12;
                const startCp = cmapBuf.readUInt32BE(gOff);
                if (cp < startCp) { hi = mid - 1; continue; }
                const endCp = cmapBuf.readUInt32BE(gOff + 4);
                if (cp > endCp) { lo = mid + 1; continue; }
                return (cmapBuf.readUInt32BE(gOff + 8) + (cp - startCp)) & 0xffff;
            }
            return 0;
        };
    }
    if (fmt4Off) {
        const segCount = cmapBuf.readUInt16BE(fmt4Off + 6) >> 1;
        const endCodeOff = fmt4Off + 14;
        const startCodeOff = endCodeOff + segCount * 2 + 2;
        const idDeltaOff = startCodeOff + segCount * 2;
        const idRangeOff = idDeltaOff + segCount * 2;
        return function (cp) {
            if (cp > 0xffff) return 0;
            let lo = 0, hi = segCount - 1;
            while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                const endCp = cmapBuf.readUInt16BE(endCodeOff + mid * 2);
                if (cp > endCp) { lo = mid + 1; continue; }
                const startCp = cmapBuf.readUInt16BE(startCodeOff + mid * 2);
                if (cp < startCp) { hi = mid - 1; continue; }
                const rangeOffset = cmapBuf.readUInt16BE(idRangeOff + mid * 2);
                const idDelta = cmapBuf.readInt16BE(idDeltaOff + mid * 2);
                if (rangeOffset === 0) return (cp + idDelta) & 0xffff;
                const glyphAddr = idRangeOff + mid * 2 + rangeOffset + (cp - startCp) * 2;
                if (glyphAddr + 2 > cmapBuf.length) return 0;
                const gid = cmapBuf.readUInt16BE(glyphAddr);
                return gid === 0 ? 0 : ((gid + idDelta) & 0xffff);
            }
            return 0;
        };
    }
    return null;
}

function parseTtf(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 64) return null;
    const numTables = buf.readUInt16BE(4);
    const tables = Object.create(null);
    for (let i = 0; i < numTables; i++) {
        const rec = 12 + i * 16;
        if (rec + 16 > buf.length) break;
        const tag = buf.toString('ascii', rec, rec + 4);
        tables[tag] = {
            off: buf.readUInt32BE(rec + 8),
            len: buf.readUInt32BE(rec + 12),
        };
    }
    if (!tables.head || !tables.hhea || !tables.hmtx || !tables.maxp || !tables.loca || !tables.glyf || !tables.cmap) {
        return null;
    }

    const headOff = tables.head.off;
    const unitsPerEm = buf.readUInt16BE(headOff + 18);
    const indexToLocFormat = buf.readInt16BE(headOff + 50);

    const hheaOff = tables.hhea.off;
    const ascent = buf.readInt16BE(hheaOff + 4);
    const descent = buf.readInt16BE(hheaOff + 6);
    const numHMetrics = buf.readUInt16BE(hheaOff + 34);
    const numGlyphs = buf.readUInt16BE(tables.maxp.off + 4);

    const cmapLookup = buildCmapLookup(buf.slice(tables.cmap.off, tables.cmap.off + tables.cmap.len));
    if (!cmapLookup) return null;

    const hmtxOff = tables.hmtx.off;
    function advanceUnits(gid) {
        const idx = gid < numHMetrics ? gid : (numHMetrics - 1);
        return buf.readUInt16BE(hmtxOff + idx * 4);
    }

    const locaOff = tables.loca.off;
    const glyfBase = tables.glyf.off;
    function glyphSlice(gid) {
        if (gid < 0 || gid >= numGlyphs) return null;
        let g0, g1;
        if (indexToLocFormat === 0) {
            g0 = buf.readUInt16BE(locaOff + gid * 2) * 2;
            g1 = buf.readUInt16BE(locaOff + (gid + 1) * 2) * 2;
        } else {
            g0 = buf.readUInt32BE(locaOff + gid * 4);
            g1 = buf.readUInt32BE(locaOff + (gid + 1) * 4);
        }
        if (g1 <= g0) return null;
        return { off: glyfBase + g0, end: glyfBase + g1 };
    }

    function decodeContours(gid, depth) {
        const d = depth || 0;
        if (d > 6) return [];
        const sl = glyphSlice(gid);
        if (!sl || sl.off + 10 > buf.length) return [];
        return decodeContoursFromSlice(buf, sl.off, sl.end, (subGid) => decodeContours(subGid, d + 1));
    }

    return {
        unitsPerEm,
        numGlyphs,
        ascent,
        descent,
        cmapLookup,
        advanceUnits,
        decodeContours,
        diskBacked: false,
        close() {},
    };
}

/**
 * Disk-Backed TrueType reader: keeps ONLY compact index tables (cmap/hmtx/loca, ~250-350 KB)
 * in RAM and reads individual glyph contours (100-300 B) on demand via fs.readSync(fd).
 * Produces bit-for-bit identical contour output to in-memory parseTtf(buf) at ~1/30th the memory.
 */
// TTC table offsets are absolute, only the SFNT directory is face-relative.
function parseTtfFile(filePath, accept) {
    let fd;
    let offsets = [0];
    try {
        fd = fs.openSync(filePath, 'r');
        const header = Buffer.alloc(12);
        if (fs.readSync(fd, header, 0, 12, 0) !== 12) return null;
        if (header.toString('ascii', 0, 4) === 'ttcf') {
            const count = header.readUInt32BE(8);
            if (!count || count > 64) return null;
            const bytes = Buffer.alloc(count * 4);
            if (fs.readSync(fd, bytes, 0, bytes.length, 12) !== bytes.length) return null;
            offsets = [];
            for (let i = 0; i < count; i++) offsets.push(bytes.readUInt32BE(i * 4));
        }
    } catch (e) { return null; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
    for (const off of offsets) {
        const font = parseFace(filePath, off);
        if (!font) continue;
        try {
            if (!accept || accept(font)) return font;
        } catch (e) { font.close(); throw e; }
        font.close();
    }
    return null;
}

function parseFace(filePath, offset) {
    let fd = -1;
    try {
        fd = fs.openSync(filePath, 'r');
        const st = fs.fstatSync(fd);
        if (!st || !st.isFile() || st.size < 64) {
            fs.closeSync(fd);
            return null;
        }
        const sfntHdr = Buffer.allocUnsafe(12);
        if (fs.readSync(fd, sfntHdr, 0, 12, offset) !== 12) {
            fs.closeSync(fd);
            return null;
        }
        const numTables = sfntHdr.readUInt16BE(4);
        if (numTables <= 0 || numTables > 128) {
            fs.closeSync(fd);
            return null;
        }
        const dirLen = numTables * 16;
        const dirBuf = Buffer.allocUnsafe(dirLen);
        if (fs.readSync(fd, dirBuf, 0, dirLen, offset + 12) !== dirLen) {
            fs.closeSync(fd);
            return null;
        }
        const tables = Object.create(null);
        for (let i = 0; i < numTables; i++) {
            const rec = i * 16;
            const tag = dirBuf.toString('ascii', rec, rec + 4);
            tables[tag] = {
                off: dirBuf.readUInt32BE(rec + 8),
                len: dirBuf.readUInt32BE(rec + 12),
            };
        }
        if (!tables.head || !tables.hhea || !tables.hmtx || !tables.maxp || !tables.loca || !tables.glyf || !tables.cmap) {
            fs.closeSync(fd);
            return null;
        }
        const readTbl = (t) => {
            if (!t || t.len <= 0 || t.len > 4 * 1024 * 1024 || t.off + t.len > st.size) return null;
            const b = Buffer.allocUnsafe(t.len);
            const n = fs.readSync(fd, b, 0, t.len, t.off);
            return n === t.len ? b : null;
        };
        const headBuf = readTbl(tables.head);
        const hheaBuf = readTbl(tables.hhea);
        const maxpBuf = readTbl(tables.maxp);
        const cmapBuf = readTbl(tables.cmap);
        const hmtxBuf = readTbl(tables.hmtx);
        const locaBuf = readTbl(tables.loca);
        if (!headBuf || !hheaBuf || !maxpBuf || !cmapBuf || !hmtxBuf || !locaBuf) {
            fs.closeSync(fd);
            return null;
        }

        const unitsPerEm = headBuf.readUInt16BE(18);
        const indexToLocFormat = headBuf.readInt16BE(50);
        const ascent = hheaBuf.readInt16BE(4);
        const descent = hheaBuf.readInt16BE(6);
        const numHMetrics = hheaBuf.readUInt16BE(34);
        const numGlyphs = maxpBuf.readUInt16BE(4);
        const cmapLookup = buildCmapLookup(cmapBuf);
        if (!cmapLookup) {
            fs.closeSync(fd);
            return null;
        }

        const glyfBase = tables.glyf.off;
        const fileSize = st.size;
        let closed = false;

        function advanceUnits(gid) {
            const idx = gid < numHMetrics ? gid : (numHMetrics - 1);
            const off = idx * 4;
            if (off + 2 > hmtxBuf.length) return 0;
            return hmtxBuf.readUInt16BE(off);
        }

        function decodeContours(gid, depth) {
            const d = depth || 0;
            if (closed || d > 6 || gid < 0 || gid >= numGlyphs) return [];
            let g0, g1;
            if (indexToLocFormat === 0) {
                if ((gid + 2) * 2 > locaBuf.length) return [];
                g0 = locaBuf.readUInt16BE(gid * 2) * 2;
                g1 = locaBuf.readUInt16BE((gid + 1) * 2) * 2;
            } else {
                if ((gid + 2) * 4 > locaBuf.length) return [];
                g0 = locaBuf.readUInt32BE(gid * 4);
                g1 = locaBuf.readUInt32BE((gid + 1) * 4);
            }
            const len = g1 - g0;
            if (len < 10 || len > 65536 || glyfBase + g1 > fileSize) return [];
            const slice = Buffer.allocUnsafe(len);
            try {
                const n = fs.readSync(fd, slice, 0, len, glyfBase + g0);
                if (n < 10) return [];
                return decodeContoursFromSlice(slice, 0, n, (subGid) => decodeContours(subGid, d + 1));
            } catch (e) {
                return [];
            }
        }

        return {
            unitsPerEm,
            numGlyphs,
            ascent,
            descent,
            cmapLookup,
            advanceUnits,
            decodeContours,
            diskBacked: true,
            filePath,
            close() {
                if (!closed && fd >= 0) {
                    closed = true;
                    try { fs.closeSync(fd); } catch (e) { /* ignore */ }
                    fd = -1;
                }
            },
        };
    } catch (e) {
        if (fd >= 0) {
            try { fs.closeSync(fd); } catch (e2) { /* ignore */ }
        }
        return null;
    }
}

function flattenContourToEdges(rawPts, scale, emboldenHalfPx, skewRatio, xStretch) {
    const n = rawPts.length;
    if (n < 2) return [];
    const skew = typeof skewRatio === 'number' && isFinite(skewRatio) ? skewRatio : 0;
    const xSc = typeof xStretch === 'number' && isFinite(xStretch) && xStretch > 0 ? xStretch : 1;
    // Expand implicit on-curve midpoints between consecutive off-curve control points
    const closed = [];
    for (let i = 0; i < n; i++) {
        const cur = rawPts[i];
        const nxt = rawPts[(i + 1) % n];
        closed.push(cur);
        if (!cur.on && !nxt.on) {
            closed.push({ x: (cur.x + nxt.x) * 0.5, y: (cur.y + nxt.y) * 0.5, on: true });
        }
    }
    // Ensure contour starts at an on-curve point
    let firstOn = 0;
    while (firstOn < closed.length && !closed[firstOn].on) firstOn++;
    let ordered;
    if (firstOn === closed.length) {
        const mid = { x: (closed[0].x + closed[1].x) * 0.5, y: (closed[0].y + closed[1].y) * 0.5, on: true };
        ordered = [mid].concat(closed);
    } else if (firstOn > 0) {
        ordered = closed.slice(firstOn).concat(closed.slice(0, firstOn));
    } else {
        ordered = closed;
    }

    // Screen space: x right, y down (baseline at y = 0); positive uy is higher up -> skew > 0 slants top right!
    const poly = [];
    const pushPt = (ux, uy) => {
        poly.push([ux * scale * xSc + uy * scale * skew + emboldenHalfPx, -uy * scale]);
    };

    let idx = 0;
    const len = ordered.length;
    pushPt(ordered[0].x, ordered[0].y);
    while (idx < len) {
        const p0 = ordered[idx];
        const p1 = ordered[(idx + 1) % len];
        if (p1.on) {
            pushPt(p1.x, p1.y);
            idx += 1;
        } else {
            const p2 = ordered[(idx + 2) % len];
            const x0 = p0.x * scale * xSc + p0.y * scale * skew + emboldenHalfPx, y0 = -p0.y * scale;
            const cx = p1.x * scale * xSc + p1.y * scale * skew + emboldenHalfPx, cy = -p1.y * scale;
            const x2 = p2.x * scale * xSc + p2.y * scale * skew + emboldenHalfPx, y2 = -p2.y * scale;
            const chord = Math.hypot(x2 - x0, y2 - y0) + Math.hypot(cx - x0, cy - y0);
            const steps = Math.max(2, Math.min(12, Math.ceil(chord / 2.5)));
            for (let s = 1; s <= steps; s++) {
                const t = s / steps;
                const mt = 1 - t;
                poly.push([
                    mt * mt * x0 + 2 * mt * t * cx + t * t * x2,
                    mt * mt * y0 + 2 * mt * t * cy + t * t * y2,
                ]);
            }
            idx += 2;
        }
    }

    const edges = [];
    for (let i = 0; i < poly.length - 1; i++) {
        const a = poly[i], b = poly[i + 1];
        if (Math.abs(a[1] - b[1]) < 1e-6) continue;
        edges.push([a[0], a[1], b[0], b[1]]);
    }
    return edges;
}

function rasterizeGlyph(ttf, cp, pxSize, emboldenRatio, skewRatio, xStretch) {
    const gid = ttf.cmapLookup(cp);
    const scale = pxSize / ttf.unitsPerEm;
    const embPx = emboldenRatio ? (pxSize * emboldenRatio) : 0;
    const xSc = typeof xStretch === 'number' && isFinite(xStretch) && xStretch > 0 ? xStretch : 1;
    const skewPad = (skewRatio && skewRatio > 0) ? (pxSize * skewRatio * 0.45) : 0;
    const adv = ttf.advanceUnits(gid) * scale * xSc + embPx + (skewRatio ? pxSize * 0.04 : 0);
    const contours = gid ? ttf.decodeContours(gid, 0) : [];
    if (!contours.length) {
        return { w: 0, h: 0, ox: 0, oy: 0, adv, bmp: null };
    }

    const allEdges = [];
    for (let i = 0; i < contours.length; i++) {
        const es = flattenContourToEdges(contours[i], scale, 0, skewRatio, xSc);
        for (let j = 0; j < es.length; j++) allEdges.push(es[j]);
    }
    if (!allEdges.length) {
        return { w: 0, h: 0, ox: 0, oy: 0, adv, bmp: null };
    }

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < allEdges.length; i++) {
        const e = allEdges[i];
        if (e[0] < minX) minX = e[0];
        if (e[2] < minX) minX = e[2];
        if (e[0] > maxX) maxX = e[0];
        if (e[2] > maxX) maxX = e[2];
        if (e[1] < minY) minY = e[1];
        if (e[3] < minY) minY = e[3];
        if (e[1] > maxY) maxY = e[1];
        if (e[3] > maxY) maxY = e[3];
    }

    const ox = Math.floor(minX);
    const oy = Math.floor(minY);
    const extraW = (embPx > 0 ? Math.ceil(embPx) + 1 : 0) + (skewPad > 0 ? 1 : 0);
    const w = Math.max(1, Math.ceil(maxX) - ox + extraW);
    const h = Math.max(1, Math.ceil(maxY) - oy);
    const SUB_Y = 4;
    const SUB_X = 4;
    const covBuf = new Float32Array(w * h);

    for (let py = 0; py < h; py++) {
        for (let sy = 0; sy < SUB_Y; sy++) {
            const scanY = oy + py + (sy + 0.5) / SUB_Y;
            const xings = [];
            for (let i = 0; i < allEdges.length; i++) {
                const e = allEdges[i];
                const y0 = e[1], y1 = e[3];
                if ((y0 <= scanY && y1 > scanY) || (y1 <= scanY && y0 > scanY)) {
                    const dir = y1 > y0 ? 1 : -1;
                    const ix = e[0] + ((scanY - y0) / (y1 - y0)) * (e[2] - e[0]);
                    xings.push({ x: ix, dir });
                }
            }
            if (!xings.length) continue;
            xings.sort((a, b) => a.x - b.x);

            // Non-zero winding intervals
            let wind = 0;
            let spanStart = 0;
            for (let i = 0; i < xings.length; i++) {
                const prev = wind;
                wind += xings[i].dir;
                if (prev === 0 && wind !== 0) {
                    spanStart = xings[i].x;
                } else if (prev !== 0 && wind === 0) {
                    const xA = spanStart - ox;
                    const xB = xings[i].x - ox + embPx;
                    const p0 = Math.max(0, Math.floor(xA));
                    const p1 = Math.min(w - 1, Math.floor(xB));
                    for (let px = p0; px <= p1; px++) {
                        let hit = 0;
                        for (let sx = 0; sx < SUB_X; sx++) {
                            const sampleX = px + (sx + 0.5) / SUB_X;
                            if (sampleX >= xA && sampleX <= xB) hit++;
                        }
                        if (hit > 0) covBuf[py * w + px] += hit / (SUB_X * SUB_Y);
                    }
                }
            }
        }
    }

    const bmp = new Uint8Array(w * h);
    for (let i = 0; i < bmp.length; i++) {
        bmp[i] = Math.min(255, Math.round(covBuf[i] * 255));
    }
    return { w, h, ox, oy, adv, bmp };
}

function bakeSizeAtlas(ttf, pxSize, charset, emboldenRatio) {
    const scale = pxSize / ttf.unitsPerEm;
    const ascent = Math.round(ttf.ascent * scale);
    const descent = Math.round(-ttf.descent * scale);
    const W = 1024;
    let x = 0, y = 0, rowH = 0;
    const placed = [];

    for (let i = 0; i < charset.length; i++) {
        const cp = charset.charCodeAt(i);
        const g = rasterizeGlyph(ttf, cp, pxSize, emboldenRatio);
        if (!g.bmp) {
            placed.push({ cp, px: 0, py: 0, g });
            continue;
        }
        if (x + g.w > W) {
            x = 0;
            y += rowH + 1;
            rowH = 0;
        }
        placed.push({ cp, px: x, py: y, g });
        x += g.w + 1;
        if (g.h > rowH) rowH = g.h;
    }

    const H = Math.max(1, y + rowH + 1);
    const atlas = Buffer.alloc(W * H);
    const glyphs = Object.create(null);

    for (let i = 0; i < placed.length; i++) {
        const it = placed[i];
        const g = it.g;
        if (g.bmp) {
            for (let ry = 0; ry < g.h; ry++) {
                const srcOff = ry * g.w;
                const dstOff = (it.py + ry) * W + it.px;
                for (let rx = 0; rx < g.w; rx++) {
                    atlas[dstOff + rx] = g.bmp[srcOff + rx];
                }
            }
        }
        glyphs[it.cp] = [it.px, it.py, g.w, g.h, g.ox, g.oy, Math.round(g.adv * 100) / 100];
    }

    return {
        size: pxSize,
        ascent,
        descent,
        atlasW: W,
        atlasH: H,
        alpha: atlas,
        glyphs,
    };
}

function serializeFamilies(fams) {
    const out = {};
    const names = Object.keys(fams);
    for (let i = 0; i < names.length; i++) {
        const k = names[i];
        out[k] = fams[k].map((s) => ({
            size: s.size,
            ascent: s.ascent,
            descent: s.descent,
            atlasW: s.atlasW,
            atlasH: s.atlasH,
            glyphs: s.glyphs,
            alphaB64: zlib.deflateSync(s.alpha, { level: 6 }).toString('base64'),
        }));
    }
    return JSON.stringify({ v: 1, families: out });
}

function deserializeFamilies(jsonStr) {
    const parsed = JSON.parse(jsonStr);
    if (!parsed || parsed.v !== 1 || !parsed.families) return null;
    const out = Object.create(null);
    const names = Object.keys(parsed.families);
    for (let i = 0; i < names.length; i++) {
        const k = names[i];
        out[k] = parsed.families[k].map((s) => ({
            size: s.size,
            ascent: s.ascent,
            descent: s.descent,
            atlasW: s.atlasW,
            atlasH: s.atlasH,
            glyphs: s.glyphs,
            alpha: zlib.inflateSync(Buffer.from(s.alphaB64, 'base64')),
            family: k,
            cacheKey: 'bmw_' + k,
        }));
    }
    return out;
}

let hookedFontsMod = null;
let origGetFn = null;
let origResolveFn = null;
let bmwTtfRg = null;
let bmwTtfLg = null;
let latinPackTried = false;
let cjkTtf = null;
let cjkTried = false;
let cjkSource = '';
let sysFallbackTtfs = [];
let sysFallbackTried = false;
let stockDir = '';
let stockCjk = null;
let extraCjk = null;
let extraTried = false;
let legacyCjkState = 0; // 0=unloaded, 1=ready, -1=unavailable/fail-open
let legacyCjkBmpBits = null;
let legacyCjkExtra = null;
let legacyCjkPackPathOverride = null;
let legacyCjkJsonPathOverride = null;

function findPairedLegacyCjkJson() {
    if (legacyCjkJsonPathOverride) {
        try {
            if (fs.statSync(legacyCjkJsonPathOverride).isFile()) return legacyCjkJsonPathOverride;
        } catch (e) { /* ignore */ }
        return null;
    }
    const candidates = [
        path.join(__dirname, 'kit', 'fonts', 'cjk.json'),
        path.join(__dirname, '..', '..', 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'fonts', 'cjk.json'),
    ];
    for (let i = 0; i < candidates.length; i++) {
        try {
            if (fs.statSync(candidates[i]).isFile()) return candidates[i];
        } catch (e) { /* ignore */ }
    }
    return null;
}

function ensureLegacyCjkIndexLoaded() {
    if (legacyCjkState !== 0) return legacyCjkState === 1;
    legacyCjkState = -1;
    legacyCjkBmpBits = null;
    legacyCjkExtra = null;
    try {
        const packPath = legacyCjkPackPathOverride || path.join(__dirname, LEGACY_CJK_INDEX_FILENAME);
        const buf = fs.readFileSync(packPath);
        if (!Buffer.isBuffer(buf) || buf.length < LEGACY_CJK_MIN_BYTES) return false;
        if (((buf.length - LEGACY_CJK_MIN_BYTES) % 4) !== 0) return false;
        if (buf[0] !== 0x43 || buf[1] !== 0x4c || buf[2] !== 0x49 || buf[3] !== 0x58) return false;
        const expectedJsonSize = buf.readUInt32LE(4);
        if (!(expectedJsonSize > 0)) return false;
        const jsonPath = findPairedLegacyCjkJson();
        if (!jsonPath) return false;
        if (fs.statSync(jsonPath).size !== expectedJsonSize) return false;
        legacyCjkBmpBits = buf.slice(LEGACY_CJK_HEADER_BYTES, LEGACY_CJK_MIN_BYTES);
        if (buf.length > LEGACY_CJK_MIN_BYTES) {
            const extra = new Set();
            for (let off = LEGACY_CJK_MIN_BYTES; off < buf.length; off += 4) {
                extra.add(buf.readUInt32LE(off));
            }
            legacyCjkExtra = extra;
        }
        legacyCjkState = 1;
        return true;
    } catch (e) {
        return false;
    }
}

function hasLegacyCjkGlyph(cp) {
    if (typeof cp !== 'number' || cp < 0) return false;
    if (!ensureLegacyCjkIndexLoaded()) return true; // fail-open to origResolveFn
    if (cp <= 0xffff) {
        return Boolean(legacyCjkBmpBits[cp >> 3] & (1 << (cp & 7)));
    }
    return Boolean(legacyCjkExtra && legacyCjkExtra.has(cp));
}

function _resetLegacyCjkIndexForTest(opts) {
    const o = opts || {};
    legacyCjkState = 0;
    legacyCjkBmpBits = null;
    legacyCjkExtra = null;
    legacyCjkPackPathOverride = o.packPath || null;
    legacyCjkJsonPathOverride = o.jsonPath || null;
}

function _getLegacyCjkIndexState() {
    return legacyCjkState;
}

function supportsCjk(font) {
    return font && [0x4e2d, 0x8def, 0x8f66, 0x5bfc].every(cp => font.cmapLookup(cp));
}

// Keep the packaged font cold until a missing CJK/kana glyph actually needs it.
function cjkForGlyph(cp, log) {
    const primary = loadCjkVectorTtf(log);
    if (!stockCjk || primary.cmapLookup(cp)) return primary;
    if (loadSystemFallbackTtfs(log).some(f => f.ttf.cmapLookup(cp))) return null;
    if (cp >= 0xac00 && cp <= 0xd7a3) return null;
    if (!extraTried) {
        extraTried = true;
        try {
            const pack = path.join(__dirname, CJK_PACK_FILENAME);
            const size = fs.statSync(pack).size;
            extraCjk = openCachedCjkTtf(size) ||
                saveAndOpenDiskCjkTtf(zlib.inflateSync(fs.readFileSync(pack).slice(12)), size, log);
            if (extraCjk) cjkSource += '+bundled_missing_glyph';
        } catch (e) { if (log && log.info) log.info('bmw_font: missing glyph fallback ' + e.message); }
    }
    return extraCjk;
}
let fontCacheDir = '';
let activeSource = 'bundled_ubuntu';
let activeFontDir = '';
let lastFontError = '';

const dynHandleCache = Object.create(null);
const glyphCache = new Map();
let glyphCacheBytes = 0;

function loadBundledLatinTtf(log) {
    if (latinPackTried) return null;
    latinPackTried = true;
    const packPath = path.join(__dirname, LATIN_PACK_FILENAME);
    try {
        if (!fs.existsSync(packPath)) return null;
        const raw = fs.readFileSync(packPath);
        if (raw.length < 16 || raw.toString('ascii', 0, 5) !== 'LAUT1') return null;
        const t0 = Date.now();
        const ttf = parseTtf(zlib.inflateSync(raw.slice(12)));
        if (ttf && log && typeof log.info === 'function') {
            log.info('bmw_font: loaded bundled vector Latin (' + ttf.numGlyphs + ' glyphs, ' + (Date.now() - t0) + 'ms)');
        }
        return ttf;
    } catch (e) {
        return null;
    }
}

const COMMON_CJK_WARMUP_TEXT = '请检查车辆行驶后更新胎压温度偏低偏高偏热偏冷机油波箱高压电池平均车速本次行程行驶时间瞬时油耗纯电驱动动能回收滑行断油燃油驱动无启用的媒体源已暂停請檢查車輛行駛後更新胎壓溫度偏熱冷卻液變速箱機油高壓電池平均車速行駛時間瞬時油耗純電驅動動能回收滑行斷油無啟用的媒體源已暫停';
let cjkGlyphPrewarmStarted = false;

function warmupCommonCjkGlyphs(log) {
    if (cjkGlyphPrewarmStarted || !cjkTtf) return;
    cjkGlyphPrewarmStarted = true;
    const cps = [];
    const seen = Object.create(null);
    for (const ch of COMMON_CJK_WARMUP_TEXT) {
        const cp = ch.codePointAt(0);
        if (cp > 0x7f && !seen[cp] && cjkTtf.cmapLookup(cp) !== 0) {
            seen[cp] = true;
            cps.push(cp);
        }
    }
    const boldSizes = [17, 19, 22];
    const regSizes = [14];
    const tasks = [];
    for (let i = 0; i < cps.length; i++) {
        for (let j = 0; j < boldSizes.length; j++) {
            tasks.push(['cjk_b', boldSizes[j], 0.005, cps[i]]);
        }
        for (let j = 0; j < regSizes.length; j++) {
            tasks.push(['cjk', regSizes[j], 0, cps[i]]);
        }
    }
    let idx = 0;
    const step = () => {
        if (!cjkTtf) return;
        const end = Math.min(tasks.length, idx + 4);
        for (; idx < end; idx++) {
            const tk = tasks[idx];
            getOrRasterizeGlyph(cjkTtf, tk[0], tk[1], tk[2], tk[3]);
        }
        if (idx < tasks.length) {
            const t = setTimeout(step, 60);
            if (t && typeof t.unref === 'function') t.unref();
        } else if (log && typeof log.info === 'function') {
            log.info('bmw_font: prewarmed ' + tasks.length + ' common CJK glyphs');
        }
    };
    const t0 = setTimeout(step, 60);
    if (t0 && typeof t0.unref === 'function') t0.unref();
}

let cjkWarmupStarted = false;

function openCachedCjkTtf(packSize) {
    return openCachedIn(path.join(SHARED_FONT_DIR, 'cache'), packSize) || openCachedIn(fontCacheDir, packSize);
}

function openCachedIn(dir, packSize) {
    if (!dir) return null;
    const ttfPath = path.join(dir, 'cjk_gothic_v1.ttf');
    const metaPath = path.join(dir, 'cjk_gothic_v1.meta');
    try {
        if (!fs.existsSync(ttfPath) || !fs.existsSync(metaPath)) return null;
        const meta = fs.readFileSync(metaPath, 'utf8').trim();
        if (meta !== String(packSize)) return null;
        return parseTtfFile(ttfPath);
    } catch (e) {
        return null;
    }
}

// Use an exclusive private temporary file. Once parsed, the open descriptor
// remains readable after unlink on Linux, with no stale files across restarts.
function openTemporaryFont(buf, log) {
    let tmp;
    try {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-font-'));
        const file = path.join(tmp, 'glyphs.ttf');
        fs.writeFileSync(file, buf, { flag: 'wx', mode: 0o600 });
        const disk = parseTtfFile(file);
        if (!disk) throw new Error('temporary TTF parse failed');
        return disk;
    } catch (err) {
        if (log && log.info) log.info('bmw_font: temporary font failed: ' + (err.code || err.message));
        return parseTtf(buf);
    } finally {
        if (tmp) {
            try { fs.unlinkSync(path.join(tmp, 'glyphs.ttf')); } catch (err) { /* already gone */ }
            try { fs.rmdirSync(tmp); } catch (err) { /* best effort */ }
        }
    }
}

function saveAndOpenDiskCjkTtf(ttfBuf, packSize, log) {
    const dir = fontCacheDir;
    if (!dir) return openTemporaryFont(ttfBuf, log);
    const ttfPath = path.join(dir, 'cjk_gothic_v1.ttf');
    const tmpPath = ttfPath + '.' + process.pid + '.tmp';
    const metaPath = path.join(dir, 'cjk_gothic_v1.meta');
    try {
        if (!fs.existsSync(dir)) fs.mkdirSync(dir);
        fs.writeFileSync(tmpPath, ttfBuf);
        fs.renameSync(tmpPath, ttfPath);
        fs.writeFileSync(metaPath, String(packSize), 'utf8');
        const disk = parseTtfFile(ttfPath);
        if (!disk) throw new Error('cached TTF parse failed');
        return disk;
    } catch (err) {
        try { fs.unlinkSync(tmpPath); } catch (e2) { /* ignore */ }
        if (log && log.info) log.info('bmw_font: cache unavailable, trying temporary font: ' + (err.code || err.message));
        return openTemporaryFont(ttfBuf, log);
    }
}

let hangulTtf = null;
let triedHangul = false;
function fallbackFonts(cp, log) {
    const fonts = loadSystemFallbackTtfs(log);
    if (!((cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0x3131 && cp <= 0x318e) ||
          (cp >= 0x1100 && cp <= 0x11ff))) return fonts;
    if (fonts.some(entry => entry.ttf.cmapLookup(cp))) return fonts;
    if (!triedHangul) {
        triedHangul = true;
        try {
            // Renamed OFL subset, including all 11,172 precomposed syllables.
            const raw = fs.readFileSync(path.join(__dirname, 'hangul.pack'));
            if (raw.toString('ascii', 0, 5) !== 'CGOT1') throw new Error('invalid Hangul pack');
            const ttf = openTemporaryFont(zlib.inflateSync(raw.slice(12)), log);
            if (ttf) {
                hangulTtf = { ttf, tag: 'hangul' };
                cjkSource += ttf.diskBacked ? '+disk_hangul' : '+vector_hangul';
                if (log && log.info) log.info('bmw_font: loaded ' + cjkSource);
            }
        } catch (err) {
            if (log && log.info) log.info('bmw_font: Hangul unavailable: ' + (err.code || err.message));
        }
    }
    return hangulTtf ? fonts.concat(hangulTtf) : fonts;
}

function warmupCjkAsync(log, cb) {
    if (stockCjk) loadCjkVectorTtf(log);
    if (cjkTtf || cjkTried || cjkWarmupStarted) {
        if (cjkTtf) warmupCommonCjkGlyphs(log);
        if (typeof cb === 'function') cb(cjkTtf);
        return;
    }
    cjkWarmupStarted = true;
    const packPath = path.join(__dirname, CJK_PACK_FILENAME);
    const t0 = Date.now();
    try {
        const pst = fs.statSync(packPath);
        const cached = openCachedCjkTtf(pst.size);
        if (cached) {
            cjkTtf = cached;
            cjkTried = true;
            cjkSource = 'disk_cjk';
            if (log && typeof log.info === 'function') {
                log.info('bmw_font: opened disk-backed CJK (' + cjkTtf.numGlyphs + ' glyphs, ' + (Date.now() - t0) + 'ms)');
            }
            warmupCommonCjkGlyphs(log);
            if (typeof cb === 'function') cb(cjkTtf);
            return;
        }
    } catch (e) { /* fall through to async inflate */ }

    fs.readFile(packPath, (err, raw) => {
        if (err || !raw || raw.length < 16 || raw.toString('ascii', 0, 5) !== 'CGOT1') {
            if (typeof cb === 'function') cb(null);
            return;
        }
        zlib.inflate(raw.slice(12), (zErr, ttfBuf) => {
            if (zErr || !ttfBuf) {
                if (typeof cb === 'function') cb(null);
                return;
            }
            if (!cjkTtf) {
                const parsed = saveAndOpenDiskCjkTtf(ttfBuf, raw.length, log);
                if (parsed) {
                    cjkTtf = parsed;
                    cjkTried = true;
                    cjkSource = parsed.diskBacked ? 'disk_cjk' : 'vector_cjk';
                    if (log && typeof log.info === 'function') {
                        log.info('bmw_font: async prewarmed ' + cjkSource + ' (' + cjkTtf.numGlyphs + ' glyphs, ' + (Date.now() - t0) + 'ms)');
                    }
                    warmupCommonCjkGlyphs(log);
                }
            }
            if (typeof cb === 'function') cb(cjkTtf);
        });
    });
}

function loadCjkVectorTtf(log) {
    if (cjkTried) return cjkTtf;
    cjkTried = true;
    if (stockCjk) {
        cjkTtf = stockCjk;
        cjkSource = 'stock_disk_cjk+' + path.basename(stockCjk.filePath);
        if (log && log.info) log.info('bmw_font: ' + cjkSource);
        return cjkTtf;
    }
    const packPath = path.join(__dirname, CJK_PACK_FILENAME);
    try {
        if (!fs.existsSync(packPath)) return null;
        const pst = fs.statSync(packPath);
        const t0 = Date.now();
        const cached = openCachedCjkTtf(pst.size);
        if (cached) {
            cjkTtf = cached;
            cjkSource = 'disk_cjk';
            if (log && typeof log.info === 'function') {
                log.info('bmw_font: opened disk-backed CJK (' + cjkTtf.numGlyphs + ' glyphs, ' + (Date.now() - t0) + 'ms)');
            }
            return cjkTtf;
        }
        const raw = fs.readFileSync(packPath);
        if (raw.length < 16 || raw.toString('ascii', 0, 5) !== 'CGOT1') return null;
        const ttfBuf = zlib.inflateSync(raw.slice(12));
        cjkTtf = saveAndOpenDiskCjkTtf(ttfBuf, raw.length, log);
        if (cjkTtf) {
            cjkSource = cjkTtf.diskBacked ? 'disk_cjk' : 'vector_cjk';
            if (log && typeof log.info === 'function') {
                log.info('bmw_font: loaded ' + cjkSource + ' (' + cjkTtf.numGlyphs + ' glyphs, ' + (Date.now() - t0) + 'ms)');
            }
        }
    } catch (e) {
        cjkTtf = null;
        if (log && typeof log.warn === 'function') {
            log.warn('bmw_font: cjk pack load failed: ' + (e && e.message || e));
        }
    }
    return cjkTtf;
}

function loadSystemFallbackTtfs(log) {
    if (sysFallbackTried) return sysFallbackTtfs;
    sysFallbackTried = true;
    const dirs = [stockDir, process.env.BMW_FONT_DIR, SHARED_FONT_DIR].concat(MGU_FONT_CANDIDATES, ['/usr/share/fonts', '/usr/share/fonts/truetype']);
    const seen = Object.create(null);
    for (let i = 0; i < dirs.length && sysFallbackTtfs.length < 4; i++) {
        const dir = dirs[i];
        if (!dir || typeof dir !== 'string') continue;
        let entries;
        try { entries = fs.readdirSync(dir); } catch (e) { continue; }
        for (let j = 0; j < entries.length && sysFallbackTtfs.length < 4; j++) {
            const fn = entries[j];
            if (!/\.tt[fc]$/i.test(fn) || /^BMWTARG\.ttf$|^BMWTALG\.ttf$/i.test(fn)) continue;
            const full = path.join(dir, fn);
            if (seen[fn]) continue;
            try {
                const st = fs.statSync(full);
                if (!st.isFile() || st.size < 100 * 1024 || st.size > 40 * 1024 * 1024) continue;
                const parsed = parseTtfFile(full, face => {
                    const has = cp => face.cmapLookup(cp) !== 0;
                    return (has(0xac00) && has(0xd55c)) || supportsCjk(face) || has(0x3042) || has(0x041f);
                });
                if (parsed) {
                    seen[fn] = true;
                    sysFallbackTtfs.push({ ttf: parsed, tag: 'sfb' + sysFallbackTtfs.length, fn });
                    cjkSource = (cjkSource ? cjkSource + '+' : '') + fn;
                    if (log && typeof log.info === 'function') {
                        log.info('bmw_font: mounted disk-backed system fallback ' + full + ' (' + parsed.numGlyphs + ' glyphs)');
                    }
                }
            } catch (e) { /* skip unreadable font */ }
        }
    }
    return sysFallbackTtfs;
}

const SPORT_FONT_B64 = 'nZbLqiQ3DIZfJdRah1hXy/0qRS8GAgmEQDZZDfPuQb5INZyBkNl9NCr716+L++v1z/XC1hpcXw78dr0+OOD36/X1atfr7jzgvm9EBTUEfMONOEBHgxZsAkZj8eDJEWNDikkAyRfjgLHCtSvYOkXFAiNAdNEb7psbgbLO30kcUBcL9+KBO+b9fsOF1+tmt5BMqudQSwod2pYWbSCjV8DKjtnAeJwDaXqAcaA4l5zxkOYMoivXUYjYwXgLcCtmB/IlgXgUE2ZW6pRspBDWTm5pFLZMqtsxUui4K5aeOwH7+l4MN8/kOJJrOpMjBW7LDefEYSCNtuterD3T74WjVdGtWH2kGHXNBpCWDYBUeR2KtjlVbrx56pbrddtoszGp5z0czbOZBIFs/+4jWVhBx86iUenlh95e8aZaLATYZcWYFWtqZivsFRH+bBTP81AGWMustMbtuw43AibLUm5EaqC7LTw86I/B2+yYpflullxBCHedHkz+6LqfGNqwMXt12LNkVnNk/TlHUtwHyBkS9eLW/3/Tz+k7tY3pmxxbhcyAc6u0x1Z5sOqOmeJ79Bv5FN+0PKWRwiTrLlhOcwVHrU9C6Jvn6R7WSPu0ZmeBz5rV+UWu2XPS0OJnxaj95JqNXXaGvD849920sLfcEN8v5gfbiZlJjln/tWqkxqu3mgZ6bI/nJsHx6MTaHr22h+T2qDKEjJSV2yPEj/5oOQK2PZjGxd6fr8rH9bpFpvjYniTbFEpUB5b9bWub57d/Ru+0+SJx1N1lG91Amu0vFGTvJENLZunAeNLxXCyS80CKgL5z4R+4gGRg24Zxbp+6/oqCrB3a4yX0fX90176SykxziGf1vLjJktE0avPxyAgKVw8jf1Y4HESXJ923jCnw1/mUz6HjuGaniX3AnpBo4kXUxg6Yn/4RnnP/5PmoPHX0Yh4/8JaHlnJvxf/lM8a+KqP/DjE213q0dF7qCLgXdTw4iLSa2Rjc84Hs54GsKW6Sntcfm1D1gZq6kjHuVN7K8Dgcc49UScVjJX0nTslCfcfMXH6Zzdzgfr+/ffsX';
let sportTtf = null;
let sportTried = false;

function loadSportVectorTtf() {
    if (sportTried) return sportTtf;
    sportTried = true;
    try {
        const raw = zlib.inflateRawSync(Buffer.from(SPORT_FONT_B64, 'base64')).toString('utf8');
        const obj = JSON.parse(raw);
        if (!obj || !obj.g) return null;
        const map = Object.create(null);
        const keys = Object.keys(obj.g);
        for (let i = 0; i < keys.length; i++) {
            const ch = keys[i];
            const cp = ch.charCodeAt(0);
            const entry = obj.g[ch];
            const adv = Number(entry[0]) || 0;
            const rawCs = Array.isArray(entry[1]) ? entry[1] : [];
            const contours = rawCs.map((c) => c.map((p) => ({ x: p[0], y: p[1], on: Boolean(p[2]) })));
            map[cp] = { adv, contours };
        }
        sportTtf = {
            unitsPerEm: Number(obj.u) || 1000,
            numGlyphs: keys.length,
            ascent: Number(obj.a) || 1000,
            descent: typeof obj.d === 'number' ? obj.d : -300,
            cmapLookup(cp) {
                return Object.prototype.hasOwnProperty.call(map, cp) ? cp : 0;
            },
            advanceUnits(gid) {
                return map[gid] ? map[gid].adv : 0;
            },
            decodeContours(gid) {
                return map[gid] ? map[gid].contours : [];
            },
        };
    } catch (e) {
        sportTtf = null;
    }
    return sportTtf;
}

function getOrRasterizeGlyph(ttf, fontTag, pxSize, emb, cp, skewRatio, xStretch) {
    const key = fontTag + ':' + pxSize + ':' + cp;
    const hit = glyphCache.get(key);
    if (hit !== undefined) {
        // True LRU promotion: move recently accessed glyph to most-recent tail
        glyphCache.delete(key);
        glyphCache.set(key, hit);
        return hit;
    }

    const g = rasterizeGlyph(ttf, cp, pxSize, emb, skewRatio || 0, xStretch || 1);
    const scale = pxSize / ttf.unitsPerEm;
    const alphaBytes = (g.bmp ? g.bmp.length : 0) + 128;
    const entry = {
        font: {
            size: pxSize,
            ascent: Math.round(ttf.ascent * scale),
            descent: Math.round(-ttf.descent * scale),
            atlasW: g.w,
            atlasH: g.h,
            alpha: g.bmp || EMPTY_ALPHA,
        },
        g: [0, 0, g.w, g.h, g.ox, g.oy, Math.round(g.adv * 100) / 100],
        bytes: alphaBytes,
    };
    glyphCache.set(key, entry);
    glyphCacheBytes += alphaBytes;
    while (glyphCache.size > GLYPH_CACHE_MAX || glyphCacheBytes > GLYPH_CACHE_MAX_BYTES) {
        const oldestKey = glyphCache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldEntry = glyphCache.get(oldestKey);
        glyphCache.delete(oldestKey);
        if (oldEntry && oldEntry.bytes) glyphCacheBytes = Math.max(0, glyphCacheBytes - oldEntry.bytes);
    }
    return entry;
}

function trimGlyphCache(maxBytes) {
    const budget = (typeof maxBytes === 'number' && isFinite(maxBytes) && maxBytes >= 0) ? maxBytes : 0;
    let evicted = 0;
    if (budget === 0) {
        evicted = glyphCache.size;
        glyphCache.clear();
        glyphCacheBytes = 0;
        return evicted;
    }
    while (glyphCache.size > 0 && glyphCacheBytes > budget) {
        const oldestKey = glyphCache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldEntry = glyphCache.get(oldestKey);
        glyphCache.delete(oldestKey);
        if (oldEntry && oldEntry.bytes) glyphCacheBytes = Math.max(0, glyphCacheBytes - oldEntry.bytes);
        evicted++;
    }
    return evicted;
}

function getGlyphCacheStats() {
    return {
        entries: glyphCache.size,
        bytes: glyphCacheBytes,
        maxEntries: GLYPH_CACHE_MAX,
        maxBytes: GLYPH_CACHE_MAX_BYTES,
    };
}

function getDynamicHandle(familyName, pxSize) {
    const canonFam = (familyName === 'sport' || familyName === 'sport_italic' || familyName === 'sport_bold')
        ? 'sport' : familyName;
    const sz = Math.max(8, Math.round(pxSize));
    const key = canonFam + ':' + sz;
    if (dynHandleCache[key]) return dynHandleCache[key];

    const isSport = canonFam === 'sport';
    const isLight = canonFam === 'light';
    const isCjk = canonFam === 'cjk';
    const ttf = isSport
        ? loadSportVectorTtf()
        : (isCjk ? loadCjkVectorTtf(null) : (isLight ? (bmwTtfLg || bmwTtfRg) : bmwTtfRg));
    if (!ttf) return null;

    const emb = isSport ? 0
        : (canonFam === 'bold' ? 0.011
            : (canonFam === 'num' ? 0.008 : 0));
    const skewRatio = 0;
    const xStretch = 1;
    const scale = sz / ttf.unitsPerEm;
    const handle = {
        _vec: canonFam,
        _ttf: ttf,
        _emb: emb,
        _skew: skewRatio,
        _xStretch: xStretch,
        size: sz,
        ascent: Math.round(ttf.ascent * scale),
        descent: Math.round(-ttf.descent * scale),
        atlasW: 0,
        atlasH: 0,
        alpha: EMPTY_ALPHA,
        glyphs: Object.create(null),
        family: canonFam,
        cacheKey: 'vec_' + canonFam + '_' + sz,
    };
    dynHandleCache[key] = handle;
    return handle;
}

function ensureFontsHooked(fontsMod, log) {
    if (!fontsMod || typeof fontsMod.get !== 'function') return;
    if (hookedFontsMod === fontsMod) return;
    hookedFontsMod = fontsMod;
    origGetFn = fontsMod.get;
    origResolveFn = fontsMod.resolveGlyph;

    fontsMod.get = function (name, size, text) {
        if (name !== 'cjk' && text && /[\u0400-\u04ff]/.test(text)) {
            return origGetFn.call(fontsMod, 'cyrillic', size, text);
        }
        if (name === 'cyrillic' || name === 'gear') {
            return origGetFn.call(fontsMod, name, size, text);
        }
        if (name === 'sport' || name === 'sport_italic' || name === 'sport_bold') {
            const sh = getDynamicHandle('sport', size);
            if (sh) return sh;
        }
        if (name === 'cjk') {
            const ch = getDynamicHandle('cjk', size);
            return ch || origGetFn.call(fontsMod, 'cjk', size, text);
        }
        if (bmwTtfRg) {
            const fam = (name === 'bold' || name === 'num' || name === 'light') ? name : 'label';
            const h = getDynamicHandle(fam, size);
            if (h) return h;
        }
        return origGetFn.call(fontsMod, name, size, text);
    };

    fontsMod.resolveGlyph = function (primaryFont, cp) {
        if (!primaryFont) return null;

        // 1. Dynamic 1:1 native-pixel vector font handle (YouSheBiaoTiHei / BMWTARG / BMWTALG / Vector CJK)
        if (primaryFont._vec && primaryFont._ttf) {
            const ttf = primaryFont._ttf;
            const sz = primaryFont.size;
            let gid = ttf.cmapLookup(cp);
            if (gid !== 0 || cp === 0x20) {
                return getOrRasterizeGlyph(ttf, primaryFont._vec, sz, primaryFont._emb, cp, primaryFont._skew, primaryFont._xStretch);
            }
            const plain = PLAIN_FALLBACK[cp];
            if (plain && ttf.cmapLookup(plain) !== 0) {
                return getOrRasterizeGlyph(ttf, primaryFont._vec, sz, primaryFont._emb, plain, primaryFont._skew, primaryFont._xStretch);
            }
            if (primaryFont._vec === 'sport' && bmwTtfRg && bmwTtfRg.cmapLookup(cp) !== 0) {
                return getOrRasterizeGlyph(bmwTtfRg, 'num', sz, 0.008, cp, 0, 1);
            }
            if (cp > 0x7e) {
                const ct = cjkForGlyph(cp, log);
                if (ct && ct.cmapLookup(cp) !== 0) {
                    const cjkEmb = primaryFont._vec === 'bold' ? 0.005 : 0;
                    const cjkTag = primaryFont._vec === 'bold' ? 'cjk_b' : 'cjk';
                    return getOrRasterizeGlyph(ct, cjkTag, sz, cjkEmb, cp, 0, 1);
                }
                const sfbs = fallbackFonts(cp, log);
                for (let fi = 0; fi < sfbs.length; fi++) {
                    if (sfbs[fi].ttf.cmapLookup(cp) !== 0) {
                        const isBold = primaryFont._vec === 'bold';
                        const cjkEmb = sfbs[fi].tag === 'hangul' ? (isBold ? 0.042 : 0.026) : (isBold ? 0.005 : 0);
                        const cjkTag = sfbs[fi].tag + (isBold ? '_b' : '');
                        return getOrRasterizeGlyph(sfbs[fi].ttf, cjkTag, sz, cjkEmb, cp, 0, 1);
                    }
                }
                if (origResolveFn && hasLegacyCjkGlyph(cp)) {
                    const legacy = origResolveFn.call(fontsMod, primaryFont, cp);
                    if (legacy && legacy.g) return legacy;
                }
                // Graceful Latin-Extended diacritic fallback (e.g. á->a, ñ->n) if primary & fallbacks lack glyph
                if (cp >= 0x00c0 && cp <= 0x024f && typeof String.prototype.normalize === 'function') {
                    const base = String.fromCodePoint(cp).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
                    if (base.length > 0) {
                        const bcp = base.codePointAt(0);
                        if (bcp !== cp && ttf.cmapLookup(bcp) !== 0) {
                            return getOrRasterizeGlyph(ttf, primaryFont._vec, sz, primaryFont._emb, bcp, primaryFont._skew, primaryFont._xStretch);
                        }
                    }
                }
            }
            if (ttf.cmapLookup(63) !== 0) {
                return getOrRasterizeGlyph(ttf, primaryFont._vec, sz, primaryFont._emb, 63, primaryFont._skew, primaryFont._xStretch);
            }
            return null;
        }

        // 2. Bundled Ubuntu primary font -> still upgrade non-ASCII CJK glyphs to crisp vector Gothic!
        if (primaryFont.glyphs && Object.prototype.hasOwnProperty.call(primaryFont.glyphs, cp)) {
            return { font: primaryFont, g: primaryFont.glyphs[cp] };
        }
        const plain = PLAIN_FALLBACK[cp];
        if (plain && primaryFont.glyphs && Object.prototype.hasOwnProperty.call(primaryFont.glyphs, plain)) {
            return { font: primaryFont, g: primaryFont.glyphs[plain] };
        }
        if (cp > 0x7e) {
            const ct = cjkForGlyph(cp, log);
            if (ct && ct.cmapLookup(cp) !== 0) {
                const sz = Math.max(12, Math.round(primaryFont.size || 28));
                const cjkEmb = primaryFont.family === 'bold' ? 0.005 : 0;
                const cjkTag = primaryFont.family === 'bold' ? 'cjk_b' : 'cjk';
                return getOrRasterizeGlyph(ct, cjkTag, sz, cjkEmb, cp);
            }
            const sfbs = fallbackFonts(cp, log);
            for (let fi = 0; fi < sfbs.length; fi++) {
                if (sfbs[fi].ttf.cmapLookup(cp) !== 0) {
                    const sz = Math.max(12, Math.round(primaryFont.size || 28));
                    const isBold = primaryFont.family === 'bold';
                    const cjkEmb = sfbs[fi].tag === 'hangul' ? (isBold ? 0.042 : 0.026) : (isBold ? 0.005 : 0);
                    const cjkTag = sfbs[fi].tag + (isBold ? '_b' : '');
                    return getOrRasterizeGlyph(sfbs[fi].ttf, cjkTag, sz, cjkEmb, cp);
                }
            }
            if (cp >= 0x00c0 && cp <= 0x024f && typeof String.prototype.normalize === 'function') {
                const base = String.fromCodePoint(cp).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
                if (base.length > 0) {
                    const bcp = base.codePointAt(0);
                    if (primaryFont.glyphs && Object.prototype.hasOwnProperty.call(primaryFont.glyphs, bcp)) {
                        return { font: primaryFont, g: primaryFont.glyphs[bcp] };
                    }
                }
            }
        }
        if (cp > 0x7e && !hasLegacyCjkGlyph(cp)) {
            if (primaryFont.glyphs && Object.prototype.hasOwnProperty.call(primaryFont.glyphs, 63)) {
                return { font: primaryFont, g: primaryFont.glyphs[63] };
            }
            return null;
        }
        return origResolveFn ? origResolveFn.call(fontsMod, primaryFont, cp) : null;
    };

    fontsMod.measureMixed = function (f, size, s, spacing) {
        if (!f || s === undefined || s === null) return 0;
        const str = String(s);
        const sp = spacing || 0;
        let w = 0;
        let count = 0;
        for (const ch of str) {
            const rg = fontsMod.resolveGlyph(f, ch.codePointAt(0));
            if (rg && rg.g) {
                w += rg.g[6] * (size / rg.font.size);
            }
            count++;
        }
        return w + sp * Math.max(0, count - 1);
    };

    fontsMod.measure = function (f, s) {
        if (!f) return 0;
        return fontsMod.measureMixed(f, f.size, s, 0);
    };
}

/**
 * Load BMW's stock `BMWTARG.ttf` & `BMWTALG.ttf` (plus bundled SIL OFL 1.1 vector CJK Gothic)
 * using exact 1:1 native-pixel on-demand rasterization (zero startup bake lag, zero bilinear blur).
 */
function installStockBmwFonts(fontsMod, opts) {
    const o = opts || {};
    const log = o.log || null;
    const cacheDir = o.cacheDir || process.env.CLUSTER_METRICS_DATA_DIR || null;
    if (cacheDir) fontCacheDir = cacheDir;

    // Always install hooks so vector CJK Gothic is active even when BMW TTF is unavailable!
    ensureFontsHooked(fontsMod, log);

    if (bmwTtfRg && activeSource === 'bmw_stock_ttf') return activeSource;

    const dirs = [];
    const addDir = (d) => {
        if (d && typeof d === 'string' && dirs.indexOf(d) < 0) dirs.push(d);
    };
    addDir(o.fontDir);
    addDir(process.env.BMW_FONT_DIR);
    addDir(SHARED_FONT_DIR);
    if (cacheDir) {
        addDir(path.join(cacheDir, 'fonts'));
        addDir(cacheDir);
    }
    for (let i = 0; i < MGU_FONT_CANDIDATES.length; i++) addDir(MGU_FONT_CANDIDATES[i]);

    stockDir = o.fontDir || '';
    let ttfRg = null;
    let ttfLg = null;
    let foundDir = '';
    let firstErr = '';

    for (let i = 0; i < dirs.length; i++) {
        const dir = dirs[i];
        const rgPath = path.join(dir, 'BMWTARG.ttf');
        try {
            fs.accessSync(rgPath, fs.constants.R_OK);
            ttfRg = parseTtfFile(rgPath, f => f.cmapLookup(65) && f.cmapLookup(48));
            if (!ttfRg) { firstErr = 'PARSE'; continue; }
            foundDir = dir;
            ttfLg = parseTtfFile(path.join(dir, 'BMWTALG.ttf'), f => f.cmapLookup(65) && f.cmapLookup(48));
            break;
        } catch (e) {
            const code = (e && e.code) ? String(e.code) : String(e && e.message || e);
            if (!firstErr || (firstErr === 'ENOENT' && code !== 'ENOENT')) {
                firstErr = code;
            }
        }
    }

    if (!cjkTried && !cjkWarmupStarted) {
        const fallback = loadSystemFallbackTtfs(log).find(f => supportsCjk(f.ttf));
        stockCjk = supportsCjk(ttfRg) ? ttfRg : (fallback && fallback.ttf);
    }
    if (!ttfRg) {
        lastFontError = firstErr || 'ENOENT';
        const bundledLat = loadBundledLatinTtf(log);
        if (bundledLat) {
            bmwTtfRg = bundledLat;
            bmwTtfLg = bundledLat;
            activeSource = 'bundled_vector_sans';
            activeFontDir = LATIN_PACK_FILENAME;
            return activeSource;
        }
        if (log && typeof log.info === 'function') {
            log.info('bmw_font: stock BMWTARG.ttf unavailable (' + lastFontError + '); using bundled Ubuntu + vector CJK');
        }
        return activeSource;
    }

    try {
        const t0 = Date.now();
        bmwTtfRg = ttfRg;
        bmwTtfLg = ttfLg || ttfRg;
        Object.keys(dynHandleCache).forEach((k) => { delete dynHandleCache[k]; });
        glyphCache.clear();
        glyphCacheBytes = 0;
        activeSource = 'bmw_stock_ttf';
        activeFontDir = foundDir;
        lastFontError = '';
        if (log && typeof log.info === 'function') {
            log.info('bmw_font: active disk-backed 1:1 vector (source=' + foundDir + ', ' + (Date.now() - t0) + 'ms)');
        }
    } catch (e) {
        lastFontError = String((e && e.code) || (e && e.message) || e).slice(0, 24);
        if (log && typeof log.warn === 'function') {
            log.warn('bmw_font: parse failed: ' + (e && e.stack || e));
        }
    }
    return activeSource;
}

function getFontSource() {
    return activeSource;
}

function getFontStatus() {
    return { source: activeSource, dir: activeFontDir, error: lastFontError, cjk: cjkSource };
}

module.exports = {
    SHARED_FONT_DIR,
    openCachedIn,
    DEFAULT_MGU_FONT_DIR,
    LATIN_PACK_FILENAME,
    CJK_PACK_FILENAME,
    parseTtf,
    parseTtfFile,
    rasterizeGlyph,
    bakeSizeAtlas,
    installStockBmwFonts,
    warmupCjkAsync,
    warmupCommonCjkGlyphs,
    getFontSource,
    getFontStatus,
    trimGlyphCache,
    getGlyphCacheStats,
    _resetLegacyCjkIndexForTest,
    _getLegacyCjkIndexState,
};
