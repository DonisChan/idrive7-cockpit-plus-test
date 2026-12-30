'use strict';
/**
 * image_decode.js - Pure-JS JPEG & PNG cover-art decoder and anti-aliased square thumbnailer
 * for Node 8.16.2 (zero native dependencies; uses vendored Apache-2.0 jpeg_decoder.js + builtin zlib).
 *
 * Strict ES2017: no optional chaining, no ??.
 */

const net = require('net');
const zlib = require('zlib');
let JpegMod = null;
try { JpegMod = require('./jpeg_decoder'); } catch (e) { JpegMod = null; }

const DEFAULT_COVER_SOCK = '/dev/shm/cockpit-vision/cover.sock';
const COVER_REQ_MAGIC = 0x31525643;  // "CVR1" LE
const COVER_RESP_MAGIC = 0x314F5643; // "CVO1" LE
const COVER_REQ_HDR_BYTES = 16;
const COVER_RESP_HDR_BYTES = 20;
const COVER_MIN_SIDE = 16;
const COVER_MAX_SIDE = 256;
const COVER_NATIVE_BACKOFF_MS = 10000;
const COVER_NATIVE_TIMEOUT_MS = 3000;
let _nativeBackoffUntil = 0;

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_SIDE = 1600;
const MAX_PNG_RAW_BYTES = 12 * 1024 * 1024;
const JPEG_MAX_MEMORY_MB = 32;
const PROBE_ZLIB_A = Buffer.from([0x78, 0x9c, 0x73, 0x04, 0x00, 0x00, 0x42, 0x00, 0x42]); // deflate('A')
let _cachedInflateMode = null;

function detectInflateMode(zmod) {
    const zm = zmod || zlib;
    if (zm === zlib && _cachedInflateMode !== null) return _cachedInflateMode;
    const Z_FINISH = (zm.constants && zm.constants.Z_FINISH !== undefined) ? zm.constants.Z_FINISH : (zm.Z_FINISH || 4);
    let mode = 'unsupported';
    let inf = null;
    try {
        if (typeof zm.Inflate === 'function') {
            inf = new zm.Inflate({ chunkSize: 256 });
            const h = inf._handle || inf._binding;
            if (h && typeof h.writeSync === 'function') {
                let failed = false;
                h.onerror = () => { failed = true; };
                const outBuf = Buffer.allocUnsafe(16);
                const res = h.writeSync(Z_FINISH, PROBE_ZLIB_A, 0, PROBE_ZLIB_A.length, outBuf, 0, outBuf.length);
                if (!failed && outBuf[0] === 0x41) {
                    const ws = inf._writeState;
                    if (ws && ws.length >= 2 && ws[0] === 15 && ws[1] === 0) {
                        mode = 'writeState_out_in';
                    } else if (res && res.length >= 2 && res[0] === 0 && res[1] === 15) {
                        mode = 'ret_in_out';
                    } else if (res && res.length >= 2 && res[0] === 15 && res[1] === 0) {
                        mode = 'ret_out_in';
                    }
                }
            }
        }
    } catch (e) {
        mode = 'unsupported';
    } finally {
        if (inf && typeof inf.close === 'function') {
            try { inf.close(); } catch (e) { /* ignore */ }
        }
    }
    if (mode === 'unsupported' && zm === zlib) {
        const major = parseInt(String(process.versions && process.versions.node || '0').split('.')[0], 10) || 0;
        if (major >= 15 && typeof zm.inflateSync === 'function') {
            mode = 'inflateSync_bounded';
        }
    }
    if (zm === zlib) _cachedInflateMode = mode;
    return mode;
}

function inflateBoundedSync(buf, maxBytes, expectedBytes, zmod) {
    if (!Buffer.isBuffer(buf) || !buf.length) return null;
    const limit = (typeof maxBytes === 'number' && maxBytes > 0) ? Math.floor(maxBytes) : MAX_PNG_RAW_BYTES;
    const zm = zmod || zlib;
    const mode = detectInflateMode(zm);
    if (mode === 'unsupported') return null;
    if (mode === 'inflateSync_bounded') {
        try {
            const raw = zm.inflateSync(buf, { maxOutputLength: limit });
            return (raw && raw.length <= limit) ? raw : null;
        } catch (e) {
            return null;
        }
    }
    const Z_FINISH = (zm.constants && zm.constants.Z_FINISH !== undefined) ? zm.constants.Z_FINISH : (zm.Z_FINISH || 4);
    let inf = null;
    try {
        inf = new zm.Inflate({ chunkSize: 16384 });
        const h = inf._handle || inf._binding;
        if (!h || typeof h.writeSync !== 'function') return null;
        const ws = mode === 'writeState_out_in' ? inf._writeState : null;
        let failed = false;
        h.onerror = () => { failed = true; };

        // Allocate +1 byte headroom (up to limit + 1) so an exact-at-limit stream finishes cleanly with availOut === 1,
        // while any stream producing >= limit + 1 bytes trips total > limit and aborts immediately.
        const maxCap = limit + 1;
        const initCap = (typeof expectedBytes === 'number' && expectedBytes > 0 && expectedBytes <= limit)
            ? (Math.floor(expectedBytes) + 1)
            : Math.min(maxCap, Math.max(16384, buf.length * 4));
        let out = Buffer.allocUnsafe(initCap);
        let total = 0;
        let inOff = 0;

        while (!failed) {
            if (total === out.length) {
                if (out.length >= maxCap) return null;
                const nextCap = Math.min(maxCap, Math.max(out.length + 16384, out.length * 2));
                const grown = Buffer.allocUnsafe(nextCap);
                out.copy(grown, 0, 0, total);
                out = grown;
            }
            const dstLen = out.length - total;
            const res = h.writeSync(Z_FINISH, buf, inOff, buf.length - inOff, out, total, dstLen);
            if (failed) return null;

            let availOut = 0;
            let availIn = 0;
            if (mode === 'writeState_out_in') {
                availOut = ws[0];
                availIn = ws[1];
            } else if (mode === 'ret_in_out') {
                if (!res || res.length < 2) return null;
                availIn = res[0];
                availOut = res[1];
            } else {
                if (!res || res.length < 2) return null;
                availOut = res[0];
                availIn = res[1];
            }

            const have = dstLen - availOut;
            if (have < 0 || availIn > (buf.length - inOff)) return null;
            total += have;
            if (total > limit) return null;
            const nextInOff = buf.length - availIn;
            if (availIn === 0 && availOut > 0) {
                return total === out.length ? out : out.slice(0, total);
            }
            if (have === 0 && nextInOff === inOff) return null;
            inOff = nextInOff;
        }
        return null;
    } catch (e) {
        return null;
    } finally {
        if (inf && typeof inf.close === 'function') {
            try { inf.close(); } catch (e) { /* ignore */ }
        }
    }
}

function isJpeg(buf) {
    return Boolean(Buffer.isBuffer(buf) && buf.length >= 4 && buf[0] === 0xFF && buf[1] === 0xD8);
}

function isPng(buf) {
    return Boolean(Buffer.isBuffer(buf) && buf.length >= 24 &&
        buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47);
}

/**
 * Inspect JPEG SOF or PNG IHDR dimensions without decoding pixel data.
 */
function imageSize(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
    if (isPng(buf)) {
        const w = buf.readUInt32BE(16);
        const h = buf.readUInt32BE(20);
        return (w > 0 && h > 0) ? { w, h, kind: 'png' } : null;
    }
    if (isJpeg(buf)) {
        let i = 2;
        while (i + 9 < buf.length) {
            if (buf[i] !== 0xFF) { i++; continue; }
            const marker = buf[i + 1];
            if (marker === 0xFF) { i++; continue; }
            if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { i += 2; continue; }
            const len = buf.readUInt16BE(i + 2);
            if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
                const h = buf.readUInt16BE(i + 5);
                const w = buf.readUInt16BE(i + 7);
                return (w > 0 && h > 0) ? { w, h, kind: 'jpeg' } : null;
            }
            if (marker === 0xDA || len < 2) return null;
            i += 2 + len;
        }
    }
    return null;
}

function paeth(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    return pb <= pc ? b : c;
}

function decodePng8(buf) {
    if (!isPng(buf)) return null;
    let w = 0, h = 0, depth = 0, colorType = 0, interlace = 0;
    let palette = null;
    const idat = [];
    let idatTotalLen = 0;
    let off = 8;
    while (off + 8 <= buf.length) {
        const len = buf.readUInt32BE(off);
        const type = buf.toString('ascii', off + 4, off + 8);
        const dataStart = off + 8;
        const dataEnd = dataStart + len;
        if (dataEnd + 4 > buf.length) break;
        if (type === 'IHDR' && len >= 13) {
            w = buf.readUInt32BE(dataStart);
            h = buf.readUInt32BE(dataStart + 4);
            depth = buf[dataStart + 8];
            colorType = buf[dataStart + 9];
            interlace = buf[dataStart + 12];
        } else if (type === 'PLTE') {
            palette = buf.slice(dataStart, dataEnd);
        } else if (type === 'IDAT') {
            idatTotalLen += len;
            if (idatTotalLen > MAX_BYTES) return null;
            idat.push(buf.slice(dataStart, dataEnd));
        } else if (type === 'IEND') {
            break;
        }
        off = dataEnd + 4;
    }
    if (!w || !h || w > MAX_SIDE || h > MAX_SIDE || depth !== 8 || interlace !== 0 || !idat.length) return null;
    const ch = colorType === 6 ? 4 : (colorType === 2 ? 3 : (colorType === 4 ? 2 : (colorType === 0 || colorType === 3 ? 1 : 0)));
    if (!ch || (colorType === 3 && !palette)) return null;

    const rowBytes = w * ch;
    const expectedRaw = h * (1 + rowBytes);
    if (expectedRaw <= 0 || expectedRaw > MAX_PNG_RAW_BYTES) return null;

    const raw = inflateBoundedSync(Buffer.concat(idat, idatTotalLen), expectedRaw, expectedRaw);
    if (!raw || raw.length < expectedRaw) return null;

    // In-place unfiltering: read offset y*(1+rowBytes)+1+i always leads write offset y*rowBytes+i by y+1 bytes.
    const recon = raw.slice(0, h * rowBytes);
    for (let y = 0; y < h; y++) {
        const fType = raw[y * (1 + rowBytes)];
        if (fType > 4) return null;
        const srcOff = y * (1 + rowBytes) + 1;
        const dstOff = y * rowBytes;
        const prevOff = (y - 1) * rowBytes;
        for (let i = 0; i < rowBytes; i++) {
            const x = raw[srcOff + i];
            const a = i >= ch ? recon[dstOff + i - ch] : 0;
            const b = y > 0 ? recon[prevOff + i] : 0;
            const c = (y > 0 && i >= ch) ? recon[prevOff + i - ch] : 0;
            let val = x;
            if (fType === 1) val = (x + a) & 0xFF;
            else if (fType === 2) val = (x + b) & 0xFF;
            else if (fType === 3) val = (x + ((a + b) >> 1)) & 0xFF;
            else if (fType === 4) val = (x + paeth(a, b, c)) & 0xFF;
            recon[dstOff + i] = val;
        }
    }

    if (colorType === 6) return { w, h, rgba: recon };
    const out = Buffer.allocUnsafe(w * h * 4);
    const nPx = w * h;
    if (colorType === 2) {
        for (let p = 0; p < nPx; p++) {
            out[p * 4] = recon[p * 3];
            out[p * 4 + 1] = recon[p * 3 + 1];
            out[p * 4 + 2] = recon[p * 3 + 2];
            out[p * 4 + 3] = 255;
        }
    } else if (colorType === 0) {
        for (let p = 0; p < nPx; p++) {
            const g = recon[p];
            out[p * 4] = g; out[p * 4 + 1] = g; out[p * 4 + 2] = g; out[p * 4 + 3] = 255;
        }
    } else if (colorType === 4) {
        for (let p = 0; p < nPx; p++) {
            const g = recon[p * 2];
            out[p * 4] = g; out[p * 4 + 1] = g; out[p * 4 + 2] = g; out[p * 4 + 3] = recon[p * 2 + 1];
        }
    } else if (colorType === 3) {
        for (let p = 0; p < nPx; p++) {
            const idx = recon[p] * 3;
            out[p * 4] = palette[idx] || 0;
            out[p * 4 + 1] = palette[idx + 1] || 0;
            out[p * 4 + 2] = palette[idx + 2] || 0;
            out[p * 4 + 3] = 255;
        }
    }
    return { w, h, rgba: out };
}

function decodeJpeg(buf, thumbEdge) {
    if (!JpegMod || !isJpeg(buf)) return null;
    try {
        const fn = JpegMod.decode || JpegMod;
        const out = fn(buf, {
            thumbEdge: thumbEdge,
            useTArray: true,
            formatAsRGBA: true,
            tolerantDecoding: true,
            maxMemoryUsageInMB: JPEG_MAX_MEMORY_MB,
        });
        if (!out || !out.width || !out.height || !out.data) return null;
        const rgba = Buffer.isBuffer(out.data)
            ? out.data
            : Buffer.from(out.data.buffer || out.data, out.data.byteOffset || 0, out.data.length);
        if (rgba.length < out.width * out.height * 4) return null;
        return { w: out.width, h: out.height, rgba };
    } catch (e) {
        return null;
    }
}

function decodeImage(buf, thumbEdge) {
    if (!Buffer.isBuffer(buf) || buf.length < 16 || buf.length > MAX_BYTES) return null;
    const dim = imageSize(buf);
    if (!dim || dim.w > MAX_SIDE || dim.h > MAX_SIDE) return null;
    return dim.kind === 'png' ? decodePng8(buf) : decodeJpeg(buf, thumbEdge);
}

/**
 * Center-crop to square and box-average downsample to side x side RGBA,
 * while computing a saturated accent RGB color for the right-wing ambient glow.
 */
function shrinkSquare(rgba, sw, sh, side) {
    const s = Math.min(sw, sh);
    const ox = (sw - s) >> 1;
    const oy = (sh - s) >> 1;
    const k = s / side;
    const d = Buffer.allocUnsafe(side * side * 4);
    let sumR = 0, sumG = 0, sumB = 0, sumW = 0;

    for (let y = 0; y < side; y++) {
        const y0 = Math.floor(y * k);
        const y1 = Math.max(y0 + 1, Math.min(s, Math.floor((y + 1) * k)));
        for (let x = 0; x < side; x++) {
            const x0 = Math.floor(x * k);
            const x1 = Math.max(x0 + 1, Math.min(s, Math.floor((x + 1) * k)));
            let r = 0, g = 0, b = 0, c = 0;
            for (let yy = y0; yy < y1; yy++) {
                let off = ((oy + yy) * sw + ox + x0) * 4;
                for (let xx = x0; xx < x1; xx++, off += 4) {
                    r += rgba[off];
                    g += rgba[off + 1];
                    b += rgba[off + 2];
                    c++;
                }
            }
            const o = (y * side + x) * 4;
            const pr = c ? Math.round(r / c) : 0;
            const pg = c ? Math.round(g / c) : 0;
            const pb = c ? Math.round(b / c) : 0;
            d[o] = pr; d[o + 1] = pg; d[o + 2] = pb; d[o + 3] = 255;

            const mx = Math.max(pr, pg, pb), mn = Math.min(pr, pg, pb);
            const wt = 0.25 + (mx - mn) / 255;
            sumR += pr * wt; sumG += pg * wt; sumB += pb * wt; sumW += wt;
        }
    }

    let ar = sumW > 0 ? Math.round(sumR / sumW) : 56;
    let ag = sumW > 0 ? Math.round(sumG / sumW) : 165;
    let ab = sumW > 0 ? Math.round(sumB / sumW) : 245;
    // Ensure glow has pleasant visibility even for dark covers
    const lum = Math.max(ar, ag, ab);
    if (lum < 75) {
        const boost = 75 / Math.max(12, lum);
        ar = Math.min(255, Math.round(ar * boost + 18));
        ag = Math.min(255, Math.round(ag * boost + 28));
        ab = Math.min(255, Math.round(ab * boost + 42));
    }
    return { w: side, h: side, d, accent: [ar, ag, ab] };
}

let coverProbe = null;
function setCoverProbe(callback) { coverProbe = callback; }

function decodeCoverThumb(buf, side, backendTag) {
    const probe = coverProbe;
    const start = probe ? Date.now() : 0;
    const before = probe ? process.memoryUsage() : null;
    const size = side || 176;
    const img = decodeImage(buf, size * 2);
    const thumb = img ? shrinkSquare(img.rgba, img.w, img.h, size) : null;
    if (probe) {
        const dim = Buffer.isBuffer(buf) && imageSize(buf);
        const after = process.memoryUsage();
        probe({ ms: Date.now() - start, format: dim && dim.kind, w: dim && dim.w, h: dim && dim.h,
            backend: backendTag || 'js',
            convertedKB: img ? Math.round(img.rgba.length / 1024) : 0,
            rssBefore: Math.round(before.rss / 1048576), rssAfter: Math.round(after.rss / 1048576),
            externalDeltaKB: Math.round(((after.external || 0) - (before.external || 0)) / 1024) });
    }
    return thumb;
}

function resetNativeCoverBackoff() {
    _nativeBackoffUntil = 0;
}

function _makeCodedError(msg, code) {
    const e = new Error(msg);
    e.code = code;
    return e;
}

function _decodeCoverNative(buf, size, opts, cb) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const sockPath = o.sockPath || DEFAULT_COVER_SOCK;
    const timeoutMs = (typeof o.timeoutMs === 'number' && o.timeoutMs > 0) ? o.timeoutMs : COVER_NATIVE_TIMEOUT_MS;
    const isCustomSock = Boolean(o.sockPath);
    const maxAllowedBytes = COVER_RESP_HDR_BYTES + size * size * 4;
    if (!isCustomSock && Date.now() < _nativeBackoffUntil) {
        cb(_makeCodedError('backoff', 'BACKOFF'), null);
        return () => {};
    }
    const hdr = Buffer.alloc(COVER_REQ_HDR_BYTES);
    hdr.writeUInt32LE(COVER_REQ_MAGIC, 0);
    hdr.writeUInt16LE(size, 4);
    hdr.writeUInt16LE(0, 6);
    hdr.writeUInt32LE(buf.length, 8);
    hdr.writeUInt32LE(0, 12);

    let done = false;
    let sock = null;
    let deadlineTimer = null;
    const chunks = [];
    let totalBytes = 0;
    let expectedTotal = 0;
    const finish = (err, thumb, meta) => {
        if (done) return;
        done = true;
        if (deadlineTimer) {
            clearTimeout(deadlineTimer);
            deadlineTimer = null;
        }
        chunks.length = 0;
        if (sock) {
            const s = sock;
            sock = null;
            try {
                s.removeAllListeners('data');
                s.removeAllListeners('end');
                s.removeAllListeners('timeout');
                s.removeAllListeners('connect');
                s.removeAllListeners('error');
                s.on('error', () => { /* swallow late teardown errors */ });
                s.destroy();
            } catch (e) { /* ignore */ }
        }
        cb(err, thumb, meta);
    };

    const cancel = () => {
        finish(_makeCodedError('cancelled', 'CANCELLED'), null);
    };

    deadlineTimer = setTimeout(() => {
        finish(_makeCodedError('timeout', 'ETIMEDOUT'), null);
    }, timeoutMs);
    if (deadlineTimer && typeof deadlineTimer.unref === 'function') deadlineTimer.unref();

    try {
        sock = net.createConnection(sockPath);
    } catch (e) {
        if (!isCustomSock) _nativeBackoffUntil = Date.now() + COVER_NATIVE_BACKOFF_MS;
        finish(e, null);
        return cancel;
    }
    sock.setTimeout(timeoutMs);
    sock.once('timeout', () => {
        finish(_makeCodedError('timeout', 'ETIMEDOUT'), null);
    });
    sock.once('error', (err) => {
        const code = err && err.code;
        if (!isCustomSock && (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'EACCES' || code === 'ENOTSOCK')) {
            _nativeBackoffUntil = Date.now() + COVER_NATIVE_BACKOFF_MS;
        }
        finish(err || new Error('sock_err'), null);
    });
    sock.once('connect', () => {
        if (done || !sock) return;
        try {
            sock.write(hdr);
            sock.end(buf);
            if (typeof o.onSent === 'function') o.onSent();
        } catch (e) {
            finish(e, null);
        }
    });
    sock.on('data', (chunk) => {
        if (done || !chunk || !chunk.length) return;
        totalBytes += chunk.length;
        if (totalBytes > maxAllowedBytes) {
            finish(_makeCodedError('resp_overflow', 'OVERFLOW'), null);
            return;
        }
        chunks.push(chunk);
        if (expectedTotal === 0 && totalBytes >= COVER_RESP_HDR_BYTES) {
            const head = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
            if (head.readUInt32LE(0) !== COVER_RESP_MAGIC) {
                finish(new Error('bad_magic'), null);
                return;
            }
            const status = head.readUInt16LE(4);
            const rgbaLen = head.readUInt32LE(16);
            if (status !== 0 || rgbaLen !== size * size * 4) {
                finish(new Error('decode_status_' + status), null);
                return;
            }
            expectedTotal = COVER_RESP_HDR_BYTES + rgbaLen;
        }
        if (expectedTotal > 0 && totalBytes > expectedTotal) {
            finish(_makeCodedError('resp_overflow', 'OVERFLOW'), null);
            return;
        }
        if (expectedTotal > 0 && totalBytes === expectedTotal) {
            const full = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, expectedTotal);
            const outSide = full.readUInt16LE(6);
            if (outSide !== size) {
                finish(new Error('bad_side'), null);
                return;
            }
            const accent = [full[8], full[9], full[10]];
            const fmtCode = full[11];
            const srcW = full.readUInt16LE(12);
            const srcH = full.readUInt16LE(14);
            const d = Buffer.allocUnsafe(size * size * 4);
            full.copy(d, 0, COVER_RESP_HDR_BYTES, COVER_RESP_HDR_BYTES + size * size * 4);
            finish(null, { w: size, h: size, d, accent }, {
                format: fmtCode === 1 ? 'jpeg' : (fmtCode === 2 ? 'png' : null),
                w: srcW || null,
                h: srcH || null,
            });
        }
    });
    sock.once('end', () => {
        if (!done) finish(new Error('truncated'), null);
    });
    return cancel;
}

function decodeCoverThumbAsync(buf, side, opts, cb) {
    const callback = typeof opts === 'function' ? opts : cb;
    const o = (opts && typeof opts === 'object') ? opts : {};
    const size = side || 176;
    const isCurrent = typeof o.isCurrent === 'function' ? o.isCurrent : null;
    const handle = {
        cancelled: false,
        payloadSent: false,
        _cancelNative: null,
        cancel: () => {
            if (handle.cancelled) return;
            handle.cancelled = true;
            if (typeof handle._cancelNative === 'function') {
                const fn = handle._cancelNative;
                handle._cancelNative = null;
                fn();
            }
        },
    };
    if (typeof callback !== 'function') return handle;
    const checkStale = () => handle.cancelled || (isCurrent !== null && !isCurrent());
    if (checkStale()) {
        callback(null, 'stale_gen');
        return handle;
    }
    if (!Buffer.isBuffer(buf) || buf.length < 16 || buf.length > MAX_BYTES || size < COVER_MIN_SIDE || size > COVER_MAX_SIDE) {
        callback(null, 'invalid');
        return handle;
    }
    const dim = imageSize(buf);
    if (!dim || dim.w > MAX_SIDE || dim.h > MAX_SIDE || (dim.kind !== 'jpeg' && dim.kind !== 'png')) {
        callback(null, 'invalid');
        return handle;
    }
    const probe = coverProbe;
    const start = probe ? Date.now() : 0;
    const before = probe ? process.memoryUsage() : null;
    if (o.allowNative === false) {
        if (checkStale()) {
            callback(null, 'stale_gen');
            return handle;
        }
        callback(decodeCoverThumb(buf, size, 'js'), 'js');
        return handle;
    }
    const nativeOpts = {
        sockPath: o.sockPath,
        timeoutMs: o.timeoutMs,
        onSent: () => {
            handle.payloadSent = true;
            if (typeof o.onSent === 'function') o.onSent();
        },
    };
    let settled = false;
    const cancelFn = _decodeCoverNative(buf, size, nativeOpts, (err, thumb, meta) => {
        if (settled) return;
        settled = true;
        handle._cancelNative = null;
        if (checkStale() || (err && err.code === 'CANCELLED')) {
            callback(null, 'stale_gen');
            return;
        }
        if (!err && thumb) {
            if (probe) {
                const after = process.memoryUsage();
                probe({
                    ms: Date.now() - start,
                    format: (meta && meta.format) || dim.kind,
                    w: (meta && meta.w) || dim.w,
                    h: (meta && meta.h) || dim.h,
                    backend: 'cpp',
                    convertedKB: 0,
                    rssBefore: Math.round(before.rss / 1048576),
                    rssAfter: Math.round(after.rss / 1048576),
                    externalDeltaKB: Math.round(((after.external || 0) - (before.external || 0)) / 1024),
                });
            }
            callback(thumb, 'none');
            return;
        }
        // Seamless fallback to pure-JS decoder ONLY for requests that are still current.
        callback(decodeCoverThumb(buf, size, 'js_fallback'), 'js_fallback');
    });
    if (!settled) {
        if (handle.cancelled && typeof cancelFn === 'function') cancelFn();
        else handle._cancelNative = cancelFn;
    }
    return handle;
}

function smoothstep(e0, e1, x) {
    const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
}

function pwl(pts, x) {
    if (x <= pts[0][0]) return pts[0][1];
    const last = pts[pts.length - 1];
    if (x >= last[0]) return last[1];
    for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        if (x <= b[0]) return a[1] + (b[1] - a[1]) * ((x - a[0]) / (b[0] - a[0]));
    }
    return last[1];
}

// Homography-calibrated 1920x720 G30 right-wing gauge face (112-intersection calibration grid):
const WING_TOP_Y = [
    [1246, 92], [1295, 95], [1345, 98], [1395, 103], [1445, 108],
];
const WING_HANDLE_BOTTOM_Y = [
    [1246, 92], [1249, 100], [1256, 107], [1304, 111], [1364, 116], [1384, 122],
];
const WING_OUTER_X = [
    [108, 1445], [115, 1495], [124, 1535], [136, 1568], [150, 1595],
    [172, 1626], [198, 1658], [226, 1688], [255, 1716], [285, 1741],
    [315, 1760], [348, 1770], [364, 1768], [395, 1754], [425, 1739],
    [455, 1722], [485, 1704], [515, 1684], [545, 1662], [568, 1641],
    [583, 1622], [593, 1602], [599, 1576],
];
const WING_INNER_X = [
    [122, 1384], [130, 1396], [142, 1404], [170, 1419], [205, 1440],
    [245, 1468], [285, 1497], [320, 1520], [342, 1530], [358, 1533],
    [375, 1528], [400, 1516], [435, 1501], [480, 1482], [525, 1462],
    [565, 1444], [599, 1429],
];
const WING_BOTTOM_Y = 599;
const DEFAULT_WING_GEOM = {
    top: WING_TOP_Y,
    handleBottom: WING_HANDLE_BOTTOM_Y,
    outer: WING_OUTER_X,
    inner: WING_INNER_X,
    bottomY: WING_BOTTOM_Y,
};

// M Cluster Normal Mode right-wing circular tachometer pocket (1920x720 world coordinates;
// calibrated against real-car M Normal cluster photo: clears outer 8..0 tach arc & inner map bezel, bottom <= 592).
const M_NORMAL_WING_GEOM = {
    top: [
        [1270, 114], [1330, 110], [1400, 112], [1468, 122], [1525, 138],
    ],
    handleBottom: [
        [1270, 114], [1276, 126], [1310, 134], [1364, 144], [1388, 156],
    ],
    outer: [
        [138, 1525], [160, 1572], [190, 1618], [225, 1656], [265, 1690],
        [305, 1716], [348, 1732], [385, 1734], [425, 1722], [465, 1700],
        [505, 1672], [545, 1638], [575, 1606], [592, 1574],
    ],
    inner: [
        [156, 1388], [185, 1408], [225, 1438], [268, 1468], [312, 1494],
        [356, 1508], [398, 1496], [448, 1476], [500, 1452], [550, 1430], [592, 1412],
    ],
    bottomY: 592,
};

// M Cluster Sport/Track Bracket Mode right info pocket (1920x720 world coordinates;
// calibrated against real-car M Bracket photo: right of slanted tach bar, encloses TOTAL/RANGE/TANK/FUEL pocket).
const M_BRACKET_WING_GEOM = {
    top: [
        [1410, 118], [1480, 124], [1560, 136], [1645, 154], [1725, 178],
    ],
    handleBottom: [
        [1410, 118], [1416, 132], [1430, 148], [1448, 168], [1464, 188],
    ],
    outer: [
        [178, 1725], [210, 1775], [250, 1815], [295, 1842], [345, 1852],
        [395, 1844], [445, 1824], [495, 1794], [540, 1756], [575, 1716], [592, 1678],
    ],
    inner: [
        [188, 1464], [230, 1484], [275, 1502], [320, 1514], [368, 1516],
        [420, 1506], [472, 1488], [525, 1466], [570, 1446], [592, 1436],
    ],
    bottomY: 592,
};

const M_BRACKET_DEFAULT_OFFSET = { dx: 116, dy: 0 };

let _lastBackdropCache = { coverRef: null, key: '', buf: null };

function clearBackdropModuleCache() {
    _lastBackdropCache = { coverRef: null, key: '', buf: null };
}

function buildWingMaskMeta(g) {
    let minTopY = g.outer[0][0];
    for (let i = 0; i < g.top.length; i++) {
        if (g.top[i][1] < minTopY) minTopY = g.top[i][1];
    }
    const hb = g.handleBottom;
    const hx0 = hb[0][0];
    const hxE = hb[hb.length - 1][0];
    const hyE = hb[hb.length - 1][1];
    let hyMax = hyE;
    for (let i = 0; i < hb.length; i++) {
        if (hb[i][1] > hyMax) hyMax = hb[i][1];
    }
    const iy0 = g.inner[0][0];
    const ix0 = g.inner[0][1];
    return {
        minY: minTopY,
        botY: g.bottomY,
        topEndX: g.top[g.top.length - 1][0],
        topEndY: g.top[g.top.length - 1][1],
        outerTopY: g.outer[0][0],
        outerTopX: g.outer[0][1],
        hx0: hx0,
        hxE: hxE,
        hyE: hyE,
        hyMax: hyMax,
        iy0: iy0,
        ix0: ix0,
        seamX: Math.max(hxE, ix0),
    };
}

function evalWingTopY(g, m, wx) {
    if (wx <= m.topEndX) return pwl(g.top, wx);
    if (m.outerTopX > m.topEndX && wx < m.outerTopX) {
        return m.topEndY + (m.outerTopY - m.topEndY) * ((wx - m.topEndX) / (m.outerTopX - m.topEndX));
    }
    return m.outerTopY;
}

function evalWingLeftMask(g, m, wx, wy, innerX) {
    // Fast path for pixels well inside the main wing body (right of pan-handle seam)
    if (wx > m.seamX + 2.0) {
        if (wy < m.iy0) return 1.0;
        return smoothstep(innerX - 1.5, innerX + 2.0, wx);
    }
    // Pan-handle underside + left tip region
    let handleVal = 0;
    if (wx >= m.hx0 - 1.5 && wy <= Math.max(m.hyMax, m.iy0) + 2.5) {
        const tipAa = smoothstep(m.hx0 - 1.5, m.hx0 + 2.0, wx);
        let hBotY;
        if (wx <= m.hxE) {
            hBotY = pwl(g.handleBottom, wx);
        } else if (m.ix0 > m.hxE) {
            hBotY = m.hyE + (m.iy0 - m.hyE) * ((wx - m.hxE) / (m.ix0 - m.hxE));
        } else {
            hBotY = m.hyE;
        }
        handleVal = tipAa * smoothstep(hBotY + 1.5, hBotY - 2.0, wy);
    }
    const t = smoothstep(m.seamX - 1.5, m.seamX + 2.0, wx);
    if (wy < m.iy0) {
        return (1 - t) * handleVal + t;
    }
    const wingLeftVal = smoothstep(innerX - 1.5, innerX + 2.0, wx);
    return Math.max((1 - t) * handleVal, wingLeftVal);
}

/**
 * Full-wing gauge-edge translucent album-art backdrop matching BMW's stock Media widget:
 *   - 1-pass smoothed zoomed artwork extends cleanly to the top, outer-right & bottom gauge edges
 *     at uniform opacity (zero darkened border or outer circular falloff).
 *   - Crisp 3px AA cut along the inner boomerang seam and pointed top-left eyebrow tip.
 *   - Compact local dark shadow only directly behind foreground cover & text for crisp readability.
 */
function buildStockBackdrop(cover, cw, ch, opts) {
    if (!cover || !cover.d || !cover.w || !cover.h) return null;
    const o = opts || {};
    const g = (o.geom && o.geom.top && o.geom.outer && o.geom.inner) ? o.geom : DEFAULT_WING_GEOM;
    const geomId = o.geomId ? String(o.geomId) : 'std';
    const ox = typeof o.ox === 'number' ? o.ox : 1244;
    const oy = typeof o.oy === 'number' ? o.oy : 88;
    const dispW = (typeof o.dispW === 'number' && o.dispW > 0) ? o.dispW : cw;
    const dispH = (typeof o.dispH === 'number' && o.dispH > 0) ? o.dispH : ch;
    const vx = typeof o.vx === 'number' ? o.vx : 220; // foreground cover & text local center in dispW coords
    const vy = typeof o.vy === 'number' ? o.vy : 252; // foreground local vertical center in dispH coords
    const peakArtAlpha = (typeof o.peakAlpha === 'number' && isFinite(o.peakAlpha))
        ? Math.max(10, Math.min(255, Math.round(o.peakAlpha)))
        : 98;
    const solidBaseAlpha = (typeof o.solidBaseAlpha === 'number' && isFinite(o.solidBaseAlpha) && o.solidBaseAlpha > 0)
        ? Math.max(0, Math.min(255, Math.round(o.solidBaseAlpha)))
        : 0;
    const artCenterX = (typeof o.artCenterX === 'number' && isFinite(o.artCenterX)) ? o.artCenterX : 1552;
    const artCenterY = (typeof o.artCenterY === 'number' && isFinite(o.artCenterY)) ? o.artCenterY : 344;
    const noVignette = Boolean(o.noVignette);
    const cacheKey = [cw, ch, dispW, dispH, ox, oy, vx, vy, peakArtAlpha, solidBaseAlpha, artCenterX, artCenterY, noVignette ? 1 : 0, geomId].join(':');
    if (_lastBackdropCache.coverRef === cover && _lastBackdropCache.key === cacheKey && _lastBackdropCache.buf) {
        return _lastBackdropCache.buf;
    }

    const s = cover.w;
    const sh = cover.h;
    const srcRgba = cover.d;
    const blurred = Buffer.allocUnsafe(s * sh * 3);

    // 1-pass 3x3 smoothing keeps bold shapes & colors recognizable like BMW's stock wing backdrop
    for (let y = 0; y < sh; y++) {
        const ym = y > 0 ? y - 1 : 0;
        const yp = y + 1 < sh ? y + 1 : sh - 1;
        const rows = [ym, y, yp];
        for (let x = 0; x < s; x++) {
            const xm = x > 0 ? x - 1 : 0;
            const xp = x + 1 < s ? x + 1 : s - 1;
            const cols = [xm, x, xp];
            let r = 0, gr = 0, b = 0;
            for (let ry = 0; ry < 3; ry++) {
                const rowOff = rows[ry] * s;
                for (let cx0 = 0; cx0 < 3; cx0++) {
                    const so = (rowOff + cols[cx0]) * 4;
                    r += srcRgba[so];
                    gr += srcRgba[so + 1];
                    b += srcRgba[so + 2];
                }
            }
            const dstOff = (y * s + x) * 3;
            blurred[dstOff] = Math.round(r / 9);
            blurred[dstOff + 1] = Math.round(gr / 9);
            blurred[dstOff + 2] = Math.round(b / 9);
        }
    }

    const out = Buffer.alloc(cw * ch * 4);
    const artW = 524;
    const artH = 524;
    const artX0World = artCenterX - Math.round(artW / 2);
    const artY0World = artCenterY - Math.round(artH / 2);
    const srcSpanX = (s - 1) / artW;
    const srcSpanY = (sh - 1) / artH;
    const rxVig = 124;
    const ryVig = 148;
    const scaleX = dispW / cw;
    const scaleY = dispH / ch;
    const aaPad = Math.max(3, Math.round(3 * Math.max(scaleX, scaleY)));
    const m = buildWingMaskMeta(g);
    const vigMinWx = (typeof o.vigMinWx === 'number' && isFinite(o.vigMinWx)) ? o.vigMinWx : 1276;

    for (let y = 0; y < ch; y++) {
        const ly = (scaleY === 1) ? y : ((y + 0.5) * scaleY);
        const wy = oy + ly;
        const rowOut = y * cw;
        const vdy = (ly - vy) / ryVig;

        const inYBand = wy >= m.minY && wy <= m.botY;
        const botAa = inYBand ? smoothstep(m.botY, m.botY - aaPad, wy) : 0;
        const innerX = inYBand ? pwl(g.inner, wy) : 9999;
        const outerX = inYBand ? pwl(g.outer, wy) : -1;

        for (let x = 0; x < cw; x++) {
            const lx = (scaleX === 1) ? x : ((x + 0.5) * scaleX);
            const wx = ox + lx;

            let artR = 0, artG = 0, artB = 0, artA = 0, wingMask = 0;
            if (inYBand && wx <= outerX) {
                const topY = evalWingTopY(g, m, wx);
                if (wy >= topY) {
                    const leftMask = evalWingLeftMask(g, m, wx, wy, innerX);
                    if (leftMask > 0.005) {
                        const topAa = smoothstep(topY, topY + aaPad, wy);
                        const rightAa = smoothstep(outerX, outerX - aaPad, wx);
                        wingMask = topAa * botAa * rightAa * leftMask;
                        if (wingMask > 0.005) {
                            const sx = Math.max(0, Math.min(s - 1, (wx - artX0World) * srcSpanX));
                            const sy = Math.max(0, Math.min(sh - 1, (wy - artY0World) * srcSpanY));
                            const ix0 = Math.floor(sx);
                            const iy0 = Math.floor(sy);
                            const ix1 = Math.min(s - 1, ix0 + 1);
                            const iy1 = Math.min(sh - 1, iy0 + 1);
                            const fx = sx - ix0;
                            const fy = sy - iy0;

                            const o00 = (iy0 * s + ix0) * 3;
                            const o10 = (iy0 * s + ix1) * 3;
                            const o01 = (iy1 * s + ix0) * 3;
                            const o11 = (iy1 * s + ix1) * 3;

                            const w00 = (1 - fx) * (1 - fy);
                            const w10 = fx * (1 - fy);
                            const w01 = (1 - fx) * fy;
                            const w11 = fx * fy;

                            artR = blurred[o00] * w00 + blurred[o10] * w10 + blurred[o01] * w01 + blurred[o11] * w11;
                            artG = blurred[o00 + 1] * w00 + blurred[o10 + 1] * w10 + blurred[o01 + 1] * w01 + blurred[o11 + 1] * w11;
                            artB = blurred[o00 + 2] * w00 + blurred[o10 + 2] * w10 + blurred[o01 + 2] * w01 + blurred[o11 + 2] * w11;
                            artA = peakArtAlpha * wingMask;
                        }
                    }
                }
            }

            // Compact local dark shadow behind foreground cover, title, artist, and bar ONLY (never darkens outer wing edges!)
            const vdx = (lx - vx) / rxVig;
            const vDist = Math.sqrt(vdx * vdx + vdy * vdy);
            const vigFade = (!noVignette && vDist < 1 && wx >= vigMinWx) ? smoothstep(1.0, 0.25, vDist) : 0;
            const baseA = (solidBaseAlpha > 0 && wingMask > 0.005) ? ((solidBaseAlpha / 255) * wingMask) : 0;

            if (artA <= 0.5 && vigFade <= 0.005 && baseA <= 0.004) continue;

            const artDim = 1 - 0.72 * vigFade;
            const dArtA = (artA / 255) * artDim;
            const darkA = Math.max(0.46 * vigFade, baseA);
            const outA = darkA + dArtA * (1 - darkA);
            if (outA <= 0.002) continue;

            const sr = Math.round((7 * darkA + artR * dArtA * (1 - darkA)) / outA);
            const sg = Math.round((12 * darkA + artG * dArtA * (1 - darkA)) / outA);
            const sb = Math.round((20 * darkA + artB * dArtA * (1 - darkA)) / outA);

            const oo = (rowOut + x) * 4;
            out[oo] = sr;
            out[oo + 1] = sg;
            out[oo + 2] = sb;
            out[oo + 3] = Math.min(255, Math.round(outA * 255));
        }
    }

    _lastBackdropCache = { coverRef: cover, key: cacheKey, buf: out };
    return out;
}

/**
 * Render a feathered solid dark wing backing (e.g. M Bracket pocket occlusion over BMW's native card)
 * without requiring album art.
 */
function buildSolidWingBacking(cw, ch, opts) {
    const o = opts || {};
    const g = (o.geom && o.geom.top && o.geom.outer && o.geom.inner) ? o.geom : DEFAULT_WING_GEOM;
    const ox = typeof o.ox === 'number' ? o.ox : 1244;
    const oy = typeof o.oy === 'number' ? o.oy : 88;
    const dispW = (typeof o.dispW === 'number' && o.dispW > 0) ? o.dispW : cw;
    const dispH = (typeof o.dispH === 'number' && o.dispH > 0) ? o.dispH : ch;
    const peakAlpha = (typeof o.solidBaseAlpha === 'number' && isFinite(o.solidBaseAlpha))
        ? Math.max(0, Math.min(255, Math.round(o.solidBaseAlpha)))
        : 240;
    const rgb = Array.isArray(o.rgb) && o.rgb.length >= 3 ? o.rgb : [7, 12, 20];
    const out = Buffer.alloc(cw * ch * 4);
    if (peakAlpha <= 0) return out;
    const scaleX = dispW / cw;
    const scaleY = dispH / ch;
    const aaPad = Math.max(4, Math.round(4 * Math.max(scaleX, scaleY)));
    const m = buildWingMaskMeta(g);
    for (let y = 0; y < ch; y++) {
        const wy = oy + ((scaleY === 1) ? y : ((y + 0.5) * scaleY));
        if (wy < m.minY || wy > m.botY) continue;
        const botAa = smoothstep(m.botY, m.botY - aaPad, wy);
        const innerX = pwl(g.inner, wy);
        const outerX = pwl(g.outer, wy);
        const rowOut = y * cw;
        for (let x = 0; x < cw; x++) {
            const wx = ox + ((scaleX === 1) ? x : ((x + 0.5) * scaleX));
            if (wx > outerX) continue;
            const topY = evalWingTopY(g, m, wx);
            if (wy < topY) continue;
            const leftMask = evalWingLeftMask(g, m, wx, wy, innerX);
            if (leftMask <= 0.005) continue;
            const mask = smoothstep(topY, topY + aaPad, wy) * botAa * smoothstep(outerX, outerX - aaPad, wx) * leftMask;
            if (mask <= 0.005) continue;
            const oo = (rowOut + x) * 4;
            out[oo] = rgb[0];
            out[oo + 1] = rgb[1];
            out[oo + 2] = rgb[2];
            out[oo + 3] = Math.min(255, Math.round(peakAlpha * mask));
        }
    }
    return out;
}

/**
 * Scales & masks a 3D junction RGBA image cleanly inside the calibrated 112-point
 * KOMBI4 right-wing gauge face so it never bleeds over BMW's outer tach/power ticks.
 */
function buildWingJunctionImage(rgba, sw, sh, dstW, dstH, ox, oy) {
    const out = new Uint8Array(dstW * dstH * 4);
    if (!rgba || !sw || !sh || !dstW || !dstH) return out;
    const g = DEFAULT_WING_GEOM;
    const m = buildWingMaskMeta(g);
    const originX = typeof ox === 'number' ? ox : 1244;
    const originY = typeof oy === 'number' ? oy : 88;

    // Fit junction image comfortably inside the main right-wing visual pocket
    // (x: 1384..1762, y: 120..566 in cluster coordinates -> ~378x446)
    const boxX0 = 1384 - originX;
    const boxY0 = 116 - originY;
    const boxW = 382;
    const boxH = 468;

    const scaleX = sw / boxW;
    const scaleY = sh / boxH;

    for (let y = 0; y < dstH; y++) {
        const wy = originY + y;
        if (wy < m.minY - 2 || wy > m.botY + 2) continue;
        const outerX = pwl(g.outer, wy);
        const innerX = pwl(g.inner, wy);
        const botMask = smoothstep(m.botY + 1.5, m.botY - 2.5, wy);
        if (botMask <= 0.002) continue;
        const rowOff = y * dstW;

        const syF = (y - boxY0) * scaleY;
        const sy0 = Math.max(0, Math.min(sh - 1, Math.floor(syF)));
        const sy1 = Math.min(sh - 1, sy0 + 1);
        const fy = Math.max(0, Math.min(1, syF - sy0));

        for (let x = 0; x < dstW; x++) {
            const wx = originX + x;
            if (wx > outerX + 1.5) continue;
            const topY = evalWingTopY(g, m, wx);
            if (wy < topY - 2.0) continue;
            const topMask = smoothstep(topY - 1.5, topY + 2.5, wy);
            const rightMask = smoothstep(outerX + 1.0, outerX - 3.0, wx);
            const leftMask = evalWingLeftMask(g, m, wx, wy, innerX);
            const mask = topMask * botMask * rightMask * leftMask;
            if (mask <= 0.003) continue;

            const sxF = (x - boxX0) * scaleX;
            const sx0 = Math.max(0, Math.min(sw - 1, Math.floor(sxF)));
            const sx1 = Math.min(sw - 1, sx0 + 1);
            const fx = Math.max(0, Math.min(1, sxF - sx0));

            const o00 = (sy0 * sw + sx0) * 4;
            const o10 = (sy0 * sw + sx1) * 4;
            const o01 = (sy1 * sw + sx0) * 4;
            const o11 = (sy1 * sw + sx1) * 4;
            const w00 = (1 - fx) * (1 - fy);
            const w10 = fx * (1 - fy);
            const w01 = (1 - fx) * fy;
            const w11 = fx * fy;

            const r = Math.round(rgba[o00] * w00 + rgba[o10] * w10 + rgba[o01] * w01 + rgba[o11] * w11);
            const gg = Math.round(rgba[o00 + 1] * w00 + rgba[o10 + 1] * w10 + rgba[o01 + 1] * w01 + rgba[o11 + 1] * w11);
            const b = Math.round(rgba[o00 + 2] * w00 + rgba[o10 + 2] * w10 + rgba[o01 + 2] * w01 + rgba[o11 + 2] * w11);

            const oo = (rowOff + x) * 4;
            out[oo] = r;
            out[oo + 1] = gg;
            out[oo + 2] = b;
            out[oo + 3] = Math.min(255, Math.round(244 * mask));
        }
    }
    return out;
}

module.exports = {
    MAX_BYTES,
    MAX_SIDE,
    MAX_PNG_RAW_BYTES,
    JPEG_MAX_MEMORY_MB,
    inflateBoundedSync,
    imageSize,
    decodeImage,
    shrinkSquare,
    decodeCoverThumb,
    decodeCoverThumbAsync,
    resetNativeCoverBackoff,
    DEFAULT_COVER_SOCK,
    setCoverProbe,
    buildStockBackdrop,
    buildSolidWingBacking,
    clearBackdropModuleCache,
    DEFAULT_WING_GEOM,
    M_NORMAL_WING_GEOM,
    M_BRACKET_WING_GEOM,
    M_BRACKET_DEFAULT_OFFSET,
    buildWingJunctionImage,
};
