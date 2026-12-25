'use strict';
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Hyperionism (ID7 Cockpit+ Contributors)
//
// Clean-room pure-JS ISO/IEC 18004 QR Code (Byte mode, ECC Level M, Versions 2..6)
// + PNG Buffer generator for BMW ID7 RHMI LT_Label_1Graphic_Scalable display.
// Strict Node 8.16.2 / ES2017, zero external dependencies.

const zlib = require('zlib');

// Version specs for ECC Level M: { ver, size, dataBytes, ecPerBlock, blocks: [[count, dataCw], ...], align: [...] }
const QR_SPECS_M = [
    { ver: 2, size: 25, dataBytes: 28, ecPerBlock: 16, blocks: [[1, 28]], align: [6, 18] },
    { ver: 3, size: 29, dataBytes: 44, ecPerBlock: 26, blocks: [[1, 44]], align: [6, 22] },
    { ver: 4, size: 33, dataBytes: 64, ecPerBlock: 18, blocks: [[2, 32]], align: [6, 26] },
    { ver: 5, size: 37, dataBytes: 86, ecPerBlock: 24, blocks: [[2, 43]], align: [6, 30] },
    { ver: 6, size: 41, dataBytes: 108, ecPerBlock: 16, blocks: [[4, 27]], align: [6, 34] },
];

// GF(256) with primitive polynomial 0x11D
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(function initGf() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
        GF_EXP[i] = x;
        GF_LOG[x] = i;
        x <<= 1;
        if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i++) {
        const next = new Array(poly.length + 1).fill(0);
        const factor = GF_EXP[i];
        for (let j = 0; j < poly.length; j++) {
            next[j] ^= poly[j];
            next[j + 1] ^= gfMul(poly[j], factor);
        }
        poly = next;
    }
    return poly;
}

function rsEncode(data, ecCount) {
    const gen = rsGeneratorPoly(ecCount);
    const out = new Array(ecCount).fill(0);
    for (let i = 0; i < data.length; i++) {
        const coef = data[i] ^ out[0];
        out.shift();
        out.push(0);
        if (coef !== 0) {
            for (let j = 0; j < ecCount; j++) {
                out[j] ^= gfMul(gen[j + 1], coef);
            }
        }
    }
    return out;
}

function chooseSpec(byteLen) {
    // Byte mode header: 4 bits mode (0100) + 8 bits len + 4 bits terminator = 2 bytes overhead
    for (let i = 0; i < QR_SPECS_M.length; i++) {
        if (byteLen + 2 <= QR_SPECS_M[i].dataBytes) return QR_SPECS_M[i];
    }
    throw new Error('QR payload too long (' + byteLen + ' bytes)');
}

function buildCodewords(bytes, spec) {
    const bits = [];
    const pushBits = (val, n) => {
        for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };
    pushBits(0x4, 4); // Byte mode
    pushBits(bytes.length, 8);
    for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);
    const capBits = spec.dataBytes * 8;
    const term = Math.min(4, capBits - bits.length);
    pushBits(0, term);
    while (bits.length % 8 !== 0) bits.push(0);

    const dataCw = [];
    for (let i = 0; i < bits.length; i += 8) {
        let b = 0;
        for (let k = 0; k < 8; k++) b = (b << 1) | bits[i + k];
        dataCw.push(b);
    }
    const padBytes = [0xec, 0x11];
    let pi = 0;
    while (dataCw.length < spec.dataBytes) {
        dataCw.push(padBytes[pi & 1]);
        pi++;
    }

    const dBlocks = [];
    const eBlocks = [];
    let off = 0;
    for (let g = 0; g < spec.blocks.length; g++) {
        const count = spec.blocks[g][0];
        const len = spec.blocks[g][1];
        for (let b = 0; b < count; b++) {
            const slice = dataCw.slice(off, off + len);
            off += len;
            dBlocks.push(slice);
            eBlocks.push(rsEncode(slice, spec.ecPerBlock));
        }
    }

    const interleaved = [];
    let maxD = 0;
    for (let i = 0; i < dBlocks.length; i++) if (dBlocks[i].length > maxD) maxD = dBlocks[i].length;
    for (let i = 0; i < maxD; i++) {
        for (let b = 0; b < dBlocks.length; b++) {
            if (i < dBlocks[b].length) interleaved.push(dBlocks[b][i]);
        }
    }
    for (let i = 0; i < spec.ecPerBlock; i++) {
        for (let b = 0; b < eBlocks.length; b++) {
            interleaved.push(eBlocks[b][i]);
        }
    }
    return interleaved;
}

function formatBitsM(maskId) {
    // ECC Level M = 00
    const data = (0 << 3) | (maskId & 7);
    let rem = data << 10;
    const poly = 0x537;
    for (let i = 14; i >= 10; i--) {
        if ((rem >>> i) & 1) rem ^= poly << (i - 10);
    }
    return ((data << 10) | rem) ^ 0x5412;
}

function maskCond(maskId, r, c) {
    switch (maskId) {
        case 0: return ((r + c) % 2) === 0;
        case 1: return (r % 2) === 0;
        case 2: return (c % 3) === 0;
        case 3: return ((r + c) % 3) === 0;
        case 4: return ((Math.floor(r / 2) + Math.floor(c / 3)) % 2) === 0;
        case 5: return (((r * c) % 2) + ((r * c) % 3)) === 0;
        case 6: return ((((r * c) % 2) + ((r * c) % 3)) % 2) === 0;
        default: return ((((r + c) % 2) + ((r * c) % 3)) % 2) === 0;
    }
}

function makeMatrix(text) {
    const bytes = Buffer.from(String(text || ''), 'utf8');
    const spec = chooseSpec(bytes.length);
    const n = spec.size;
    const cw = buildCodewords(bytes, spec);

    const mod = new Uint8Array(n * n);
    const isFn = new Uint8Array(n * n);
    const setFn = (r, c, v) => {
        if (r < 0 || r >= n || c < 0 || c >= n) return;
        mod[r * n + c] = v ? 1 : 0;
        isFn[r * n + c] = 1;
    };

    // Finder patterns + separators
    const finder = (r0, c0) => {
        for (let dr = -1; dr <= 7; dr++) {
            for (let dc = -1; dc <= 7; dc++) {
                const r = r0 + dr, c = c0 + dc;
                if (r < 0 || r >= n || c < 0 || c >= n) continue;
                const inBox = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
                const dark = inBox && (
                    dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
                    (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
                );
                setFn(r, c, dark ? 1 : 0);
            }
        }
    };
    finder(0, 0);
    finder(0, n - 7);
    finder(n - 7, 0);

    // Alignment patterns
    for (let i = 0; i < spec.align.length; i++) {
        for (let j = 0; j < spec.align.length; j++) {
            const ar = spec.align[i], ac = spec.align[j];
            if (isFn[ar * n + ac]) continue;
            for (let dr = -2; dr <= 2; dr++) {
                for (let dc = -2; dc <= 2; dc++) {
                    const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
                    setFn(ar + dr, ac + dc, dark ? 1 : 0);
                }
            }
        }
    }

    // Timing patterns
    for (let i = 8; i < n - 8; i++) {
        setFn(6, i, (i % 2) === 0 ? 1 : 0);
        setFn(i, 6, (i % 2) === 0 ? 1 : 0);
    }
    // Dark module + reserve format info
    setFn(4 * spec.ver + 9, 8, 1);
    for (let i = 0; i < 9; i++) {
        if (!isFn[8 * n + i]) setFn(8, i, 0);
        if (!isFn[i * n + 8]) setFn(i, 8, 0);
    }
    for (let i = 0; i < 8; i++) {
        if (!isFn[8 * n + (n - 1 - i)]) setFn(8, n - 1 - i, 0);
        if (!isFn[(n - 1 - i) * n + 8]) setFn(n - 1 - i, 8, 0);
    }

    // Place data bits in upward/downward 2-column zig-zag
    let bitIdx = 0;
    const totalBits = cw.length * 8;
    let upward = true;
    for (let col = n - 1; col >= 1; col -= 2) {
        if (col === 6) col = 5;
        for (let step = 0; step < n; step++) {
            const r = upward ? (n - 1 - step) : step;
            for (let dx = 0; dx < 2; dx++) {
                const c = col - dx;
                if (isFn[r * n + c]) continue;
                let bit = 0;
                if (bitIdx < totalBits) {
                    bit = (cw[bitIdx >> 3] >>> (7 - (bitIdx & 7))) & 1;
                    bitIdx++;
                }
                mod[r * n + c] = bit;
            }
        }
        upward = !upward;
    }

    // Pick lowest-penalty mask (0..7)
    let bestMask = 0;
    let bestScore = Infinity;
    let bestGrid = null;
    for (let m = 0; m < 8; m++) {
        const g = new Uint8Array(mod);
        for (let r = 0; r < n; r++) {
            for (let c = 0; c < n; c++) {
                if (!isFn[r * n + c] && maskCond(m, r, c)) {
                    g[r * n + c] ^= 1;
                }
            }
        }
        // Write format info
        const fmt = formatBitsM(m);
        for (let i = 0; i < 6; i++) {
            g[8 * n + i] = (fmt >>> (14 - i)) & 1;
            g[(n - 1 - i) * n + 8] = (fmt >>> i) & 1;
        }
        g[8 * n + 7] = (fmt >>> 8) & 1;
        g[8 * n + 8] = (fmt >>> 7) & 1;
        g[7 * n + 8] = (fmt >>> 6) & 1;
        for (let i = 0; i < 6; i++) g[(5 - i) * n + 8] = (fmt >>> (5 - i)) & 1;
        for (let i = 0; i < 8; i++) g[8 * n + (n - 8 + i)] = (fmt >>> (7 - i)) & 1;
        g[(n - 7) * n + 8] = (fmt >>> 6) & 1;
        g[(4 * spec.ver + 9) * n + 8] = 1;

        // Simple run-length + balance penalty
        let score = 0;
        let dark = 0;
        for (let r = 0; r < n; r++) {
            let run = 1;
            for (let c = 0; c < n; c++) {
                const v = g[r * n + c];
                dark += v;
                if (c > 0 && v === g[r * n + c - 1]) {
                    run++;
                    if (run === 5) score += 3;
                    else if (run > 5) score += 1;
                } else {
                    run = 1;
                }
            }
        }
        const pct = Math.abs(dark * 100 / (n * n) - 50);
        score += Math.floor(pct / 5) * 10;
        if (score < bestScore) {
            bestScore = score;
            bestMask = m;
            bestGrid = g;
        }
    }
    return { size: n, version: spec.ver, mask: bestMask, modules: bestGrid };
}

const CRC_TABLE = (function () {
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
    const tBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([tBuf, data])), 0);
    return Buffer.concat([lenBuf, tBuf, data, crcBuf]);
}

function renderQrPng(text, opts) {
    const o = opts || {};
    const q = makeMatrix(text);
    const quiet = typeof o.quiet === 'number' ? o.quiet : 4;
    const targetPx = typeof o.size === 'number' ? o.size : 280;
    const totalMod = q.size + quiet * 2;
    const scale = Math.max(2, Math.floor(targetPx / totalMod));
    const dim = totalMod * scale;

    // 8-bit grayscale PNG (color type 0) for ultra-compact fast RHMI upload
    const stride = dim + 1;
    const raw = Buffer.alloc(stride * dim, 255);
    for (let y = 0; y < dim; y++) {
        raw[y * stride] = 0; // filter None
        const mr = Math.floor(y / scale) - quiet;
        if (mr < 0 || mr >= q.size) continue;
        for (let x = 0; x < dim; x++) {
            const mc = Math.floor(x / scale) - quiet;
            if (mc >= 0 && mc < q.size && q.modules[mr * q.size + mc]) {
                raw[y * stride + 1 + x] = 0;
            }
        }
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(dim, 0);
    ihdr.writeUInt32BE(dim, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 0; // grayscale
    const idat = zlib.deflateSync(raw, { level: 6 });
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', idat),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}

module.exports = {
    makeMatrix,
    renderQrPng,
};
