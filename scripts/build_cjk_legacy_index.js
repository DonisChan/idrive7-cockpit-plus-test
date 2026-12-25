'use strict';
/**
 * build_cjk_legacy_index.js - Generates and verifies the compact 8 KB binary
 * existence index (`cjk_legacy_index.pack`) for the bundled legacy `cjk.json`
 * bitmap atlas.
 *
 * Format (Node 8.16.2 / ES2017 compatible):
 *   Bytes 0..3     : ASCII magic 'CLIX' (0x43 0x4c 0x49 0x58)
 *   Bytes 4..7     : uint32LE source cjk.json byte length
 *   Bytes 8..15    : first 8 bytes of SHA-256 of raw source cjk.json
 *   Bytes 16..8207 : 8,192-byte BMP bitset (U+0000..U+FFFF)
 *   Bytes 8208..   : sorted uint32LE non-BMP codepoints (0 bytes for current cjk.json)
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAGIC = Buffer.from('CLIX', 'ascii');
const HEADER_BYTES = 16;
const BMP_BYTES = 8192;
const MIN_PACK_BYTES = HEADER_BYTES + BMP_BYTES; // 8208

const DEFAULT_JSON_PATH = path.resolve(
    __dirname, '..', 'vendor', 'cauliflowermossgrape-idrive7-apps',
    'kit', 'runtime', 'fonts', 'cjk.json'
);
const DEFAULT_PACK_PATH = path.resolve(
    __dirname, '..', 'apps', 'id7_cockpit_plus', 'cjk_legacy_index.pack'
);

function buildPackBuffer(jsonPath) {
    const srcPath = jsonPath || DEFAULT_JSON_PATH;
    const rawBuf = fs.readFileSync(srcPath);
    const sha256 = crypto.createHash('sha256').update(rawBuf).digest();
    const parsed = JSON.parse(rawBuf.toString('utf8'));
    if (!parsed || !Array.isArray(parsed.sizes) || parsed.sizes.length === 0) {
        throw new Error('Invalid cjk.json: missing sizes array');
    }
    const lastSize = parsed.sizes[parsed.sizes.length - 1];
    if (!lastSize || !lastSize.glyphs || typeof lastSize.glyphs !== 'object') {
        throw new Error('Invalid cjk.json: missing glyphs map on last size');
    }

    const bmp = Buffer.alloc(BMP_BYTES);
    const extra = [];
    const keys = Object.keys(lastSize.glyphs);
    let bmpCount = 0;

    for (let i = 0; i < keys.length; i++) {
        const cp = Number(keys[i]);
        if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) continue;
        if (cp <= 0xffff) {
            const bit = 1 << (cp & 7);
            const idx = cp >> 3;
            if ((bmp[idx] & bit) === 0) {
                bmp[idx] |= bit;
                bmpCount++;
            }
        } else {
            extra.push(cp);
        }
    }

    extra.sort((a, b) => a - b);
    const dedupExtra = [];
    for (let i = 0; i < extra.length; i++) {
        if (i === 0 || extra[i] !== extra[i - 1]) dedupExtra.push(extra[i]);
    }

    const out = Buffer.alloc(MIN_PACK_BYTES + dedupExtra.length * 4);
    MAGIC.copy(out, 0);
    out.writeUInt32LE(rawBuf.length >>> 0, 4);
    sha256.copy(out, 8, 0, 8);
    bmp.copy(out, HEADER_BYTES);
    for (let i = 0; i < dedupExtra.length; i++) {
        out.writeUInt32LE(dedupExtra[i] >>> 0, MIN_PACK_BYTES + i * 4);
    }

    return {
        buffer: out,
        jsonBytes: rawBuf.length,
        jsonSha256: sha256.toString('hex'),
        packSha256: crypto.createHash('sha256').update(out).digest('hex'),
        bmpCount,
        extraCount: dedupExtra.length,
        glyphs: lastSize.glyphs,
    };
}

function verifyPackBuffer(packPath, jsonPath) {
    const pPath = packPath || DEFAULT_PACK_PATH;
    const jPath = jsonPath || DEFAULT_JSON_PATH;
    const expected = buildPackBuffer(jPath);
    if (!fs.existsSync(pPath)) {
        throw new Error('Missing legacy CJK pack file: ' + pPath);
    }
    const actual = fs.readFileSync(pPath);
    if (!Buffer.isBuffer(actual) || actual.length < MIN_PACK_BYTES) {
        throw new Error('Legacy CJK pack truncated: ' + actual.length + ' bytes');
    }
    if (!actual.equals(expected.buffer)) {
        throw new Error(
            'Legacy CJK pack mismatch with ' + jPath +
            ' (actual=' + actual.length + 'B, expected=' + expected.buffer.length + 'B). ' +
            'Run `node scripts/build_cjk_legacy_index.js` to regenerate.'
        );
    }
    // Exhaustive BMP verification (0..65535)
    let mismatches = 0;
    for (let cp = 0; cp <= 0xffff; cp++) {
        const bit = Boolean(actual[HEADER_BYTES + (cp >> 3)] & (1 << (cp & 7)));
        const has = Object.prototype.hasOwnProperty.call(expected.glyphs, cp);
        if (bit !== has) mismatches++;
    }
    if (mismatches !== 0) {
        throw new Error('Legacy CJK pack BMP bitset mismatch count: ' + mismatches);
    }
    return {
        ok: true,
        bytes: actual.length,
        bmpCount: expected.bmpCount,
        extraCount: expected.extraCount,
        jsonBytes: expected.jsonBytes,
        jsonSha256: expected.jsonSha256,
        packSha256: expected.packSha256,
    };
}

if (require.main === module) {
    const args = process.argv.slice(2);
    const checkOnly = args.indexOf('--check') >= 0;
    if (checkOnly) {
        const res = verifyPackBuffer(DEFAULT_PACK_PATH, DEFAULT_JSON_PATH);
        console.log(
            '[cjk_legacy_index] OK: ' + res.bytes + ' B, ' +
            res.bmpCount + ' BMP + ' + res.extraCount + ' extra, ' +
            'pack sha256=' + res.packSha256.slice(0, 16)
        );
    } else {
        const res = buildPackBuffer(DEFAULT_JSON_PATH);
        const tmpPath = DEFAULT_PACK_PATH + '.tmp';
        fs.writeFileSync(tmpPath, res.buffer);
        fs.renameSync(tmpPath, DEFAULT_PACK_PATH);
        verifyPackBuffer(DEFAULT_PACK_PATH, DEFAULT_JSON_PATH);
        console.log(
            '[cjk_legacy_index] Built ' + DEFAULT_PACK_PATH + ': ' +
            res.buffer.length + ' B (' + res.bmpCount + ' BMP + ' + res.extraCount + ' extra), ' +
            'json=' + res.jsonBytes + ' B, pack sha256=' + res.packSha256
        );
    }
}

module.exports = {
    MAGIC,
    HEADER_BYTES,
    BMP_BYTES,
    MIN_PACK_BYTES,
    DEFAULT_JSON_PATH,
    DEFAULT_PACK_PATH,
    buildPackBuffer,
    verifyPackBuffer,
};
