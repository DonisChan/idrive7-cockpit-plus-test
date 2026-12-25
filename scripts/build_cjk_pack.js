#!/usr/bin/env node
'use strict';
// Builds apps/id7_cockpit_plus/cjk_gothic.pack (CGOT1 format) from a STATIC
// Regular/Medium-weight open-source TrueType CJK font (e.g. SIL OFL 1.1 NotoSansSC
// instantiated at wght=500) by keeping ONLY the 7 TrueType tables required by
// bmw_font.js (cmap, glyf, head, hhea, hmtx, loca, maxp).
// Rejects un-instantiated variable fonts (gvar/fvar) and Thin (<65 inkAvg) masters.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const bmwFont = require('../apps/id7_cockpit_plus/bmw_font');

const KEEP_TABLES = ['cmap', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp'];

function calcChecksum(buf) {
    let sum = 0;
    const len = buf.length;
    for (let i = 0; i < len; i += 4) {
        const b0 = buf[i] || 0;
        const b1 = buf[i + 1] || 0;
        const b2 = buf[i + 2] || 0;
        const b3 = buf[i + 3] || 0;
        sum = (sum + (((b0 << 24) >>> 0) + (b1 << 16) + (b2 << 8) + b3)) >>> 0;
    }
    return sum >>> 0;
}

function stripTtfTo7Tables(srcBuf) {
    const numTables = srcBuf.readUInt16BE(4);
    const found = {};
    for (let i = 0; i < numTables; i++) {
        const rec = 12 + i * 16;
        const tag = srcBuf.toString('ascii', rec, rec + 4);
        if (KEEP_TABLES.indexOf(tag) >= 0) {
            const off = srcBuf.readUInt32BE(rec + 8);
            const len = srcBuf.readUInt32BE(rec + 12);
            found[tag] = Buffer.from(srcBuf.slice(off, off + len));
        }
    }
    for (let i = 0; i < KEEP_TABLES.length; i++) {
        if (!found[KEEP_TABLES[i]]) {
            throw new Error('Missing required TrueType table: ' + KEEP_TABLES[i]);
        }
    }
    // Zero head.checkSumAdjustment before computing checksums
    found.head.writeUInt32BE(0, 8);

    const tags = KEEP_TABLES.slice().sort();
    const n = tags.length;
    let entrySelector = 0;
    let searchRange = 16;
    while (searchRange * 2 <= n * 16) {
        searchRange *= 2;
        entrySelector++;
    }
    const rangeShift = n * 16 - searchRange;

    const headerLen = 12 + n * 16;
    let curOff = headerLen;
    const records = [];
    const chunks = [];
    for (let i = 0; i < n; i++) {
        const tag = tags[i];
        const data = found[tag];
        const pad = (4 - (data.length % 4)) % 4;
        const padded = pad ? Buffer.concat([data, Buffer.alloc(pad, 0)]) : data;
        records.push({
            tag,
            checksum: calcChecksum(padded),
            offset: curOff,
            length: data.length,
        });
        chunks.push(padded);
        curOff += padded.length;
    }

    const header = Buffer.alloc(headerLen, 0);
    header.writeUInt32BE(0x00010000, 0);
    header.writeUInt16BE(n, 4);
    header.writeUInt16BE(searchRange, 6);
    header.writeUInt16BE(entrySelector, 8);
    header.writeUInt16BE(rangeShift, 10);
    for (let i = 0; i < n; i++) {
        const r = records[i];
        const off = 12 + i * 16;
        header.write(r.tag, off, 4, 'ascii');
        header.writeUInt32BE(r.checksum, off + 4);
        header.writeUInt32BE(r.offset, off + 8);
        header.writeUInt32BE(r.length, off + 12);
    }

    const out = Buffer.concat([header].concat(chunks));
    const headRec = records.find((r) => r.tag === 'head');
    const adj = (0xB1B0AFBA - calcChecksum(out)) >>> 0;
    out.writeUInt32BE(adj, headRec.offset + 8);
    return out;
}

function main() {
    const srcPath = process.argv[2] || 'C:\\Windows\\Fonts\\NotoSansSC-VF.ttf';
    const dstPath = process.argv[3] || path.join(__dirname, '..', 'apps', 'id7_cockpit_plus', 'cjk_gothic.pack');
    if (!fs.existsSync(srcPath)) {
        console.error('Source TTF not found:', srcPath);
        process.exit(1);
    }
    const src = fs.readFileSync(srcPath);
    const stripped = stripTtfTo7Tables(src);
    const parsed = bmwFont.parseTtf(stripped);
    if (!parsed) {
        throw new Error('Failed to parse stripped TTF with bmw_font.parseTtf');
    }
    const sample = ['深', '水', '埗', '紅', '磡', '鰂', '魚', '涌', '鲗', '滘', '邨', '匯', '灣', '鄉', '會', '輔', '匝', '橋', '隧'];
    for (let i = 0; i < sample.length; i++) {
        const cp = sample[i].codePointAt(0);
        const gid = parsed.cmapLookup(cp);
        if (!gid) throw new Error('Missing expected CJK glyph: ' + sample[i]);
    }
    // Guard against accidentally stripping a Variable Font whose default glyf master is Thin 100
    const probeG = bmwFont.rasterizeGlyph(parsed, '机'.codePointAt(0), 32, 0);
    let inkSum = 0;
    for (let i = 0; i < probeG.bmp.length; i++) inkSum += probeG.bmp[i];
    const inkAvg = inkSum / Math.max(1, probeG.w * probeG.h);
    if (inkAvg < 65) {
        throw new Error('Source font stroke weight is too thin (inkAvg=' + inkAvg.toFixed(1) + ' < 65); instantiate variable font to static wght=500 first!');
    }
    const compressed = zlib.deflateSync(stripped, { level: 9 });
    const magic = Buffer.alloc(12, 0);
    magic.write('CGOT1', 0, 5, 'ascii');
    magic.writeUInt32BE(stripped.length, 8);
    const pack = Buffer.concat([magic, compressed]);
    fs.writeFileSync(dstPath, pack);
    console.log('Wrote ' + dstPath + ': ' + parsed.numGlyphs + ' glyphs, inkAvg=' + inkAvg.toFixed(1) + ', ascent=' + parsed.ascent + ', descent=' + parsed.descent + ', raw=' + stripped.length + 'B, pack=' + pack.length + 'B');
}

main();
