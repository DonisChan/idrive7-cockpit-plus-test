'use strict';
/**
 * media_tracker.js - Live head-unit media metadata, playback position, full-color album art
 * (`HmiMediaState` + `MediaPlayer`), and left-stalk BC button page cycling (`KombiIF` + `Light`).
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no native image codecs.
 */

const fs = require('fs');
const { decodeCoverThumb, decodeCoverThumbAsync, MAX_BYTES } = require('./image_decode');
const { foldAscii } = require('./hud_nav_renderer');

const COVER_SIDE = 176;
const MAX_TOTAL_MP_RAW_COVER_BYTES = 1024 * 1024;
const META_KEYS = { 3: 'TITLE', 5: 'ARTIST', 7: 'ALBUM', 9: 'ALBUM_ARTIST', 16: 'COVER_FILE', 17: 'COVER_FILE', 18: 'COVER_ART', 32: 'PERFORMER', 40: 'EPISODE', 47: 'SERIES' };
const ITEM_TYPES = { 0: 'UNDEFINED', 1: 'ARTIST', 2: 'ALBUM', 3: 'TITLE', ARTIST: 'ARTIST', ALBUM: 'ALBUM', TITLE: 'TITLE', TRACK: 'TITLE', SONG: 'TITLE', UNDEFINED: 'UNDEFINED' };
const PAGES = ['media', 'trip', 'tpms', 'off'];
const BOLD_OPTS = { font: 'bold' };

let _coverDiagProbe = null;
function setCoverDiagProbe(fn) {
    _coverDiagProbe = (typeof fn === 'function') ? fn : null;
}

const ALLOWED_INST_RE = /^(?:CarPlayMedia|ExternalDeviceBt[A-Z]|ExternalDeviceUsb[A-Z]|AndroidAuto|InternalMusic|OnlineMusic|Tuner)$/;
function diagInst(inst) {
    const s = String(inst || '');
    if (!s) return '';
    return ALLOWED_INST_RE.test(s) ? s : 'other';
}

function diagSource(src) {
    const s = String(src || '');
    if (s === 'HMI' || s === 'CarPlay' || s === 'Android Auto' || s === 'Bluetooth' || s === 'USB' || s === 'Tuner' || s === 'Music' || s === 'Online') return s;
    return 'unknown';
}

function diagSink(sink) {
    if (sink === 0 || sink === 1 || sink === 2) return sink;
    if (sink === 'CID' || sink === 'FOND_LEFT' || sink === 'FOND_RIGHT') return sink;
    return (sink === undefined || sink === null) ? 'none' : 'other';
}

function diagScheme(uriStr) {
    const s = String(uriStr || '').trim();
    if (!s) return 'none';
    const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(s);
    const sch = m ? m[1].toLowerCase() : (s[0] === '/' ? 'file' : 'other');
    if (sch === 'file' || sch === 'content' || sch === 'http' || sch === 'https' || sch === 'data') return sch;
    return 'other';
}

function diagMagic(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 4) return 'none';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'gif';
    if (buf[0] === 0x42 && buf[1] === 0x4d) return 'bmp';
    if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
        buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'webp';
    return 'unknown';
}

function diagRawShape(meta) {
    if (!meta) return 'NONE';
    const parts = [];
    if (meta.firstType === 'ARTIST' || meta.firstType === 'ALBUM' || meta.firstType === 'TITLE') parts.push(meta.firstType);
    if (meta.explicitTitle) parts.push('EXPLICIT_TITLE');
    else if (meta.title) parts.push('TITLE');
    if (meta.artist) parts.push('ARTIST');
    if (meta.album) parts.push('ALBUM');
    if (meta.coverFile) parts.push('COVER_FILE');
    if (meta.coverBytes && meta.coverBytes.length > 0) parts.push('COVER_BYTES');
    return parts.length ? parts.slice(0, 6).join('/') : 'OTHER';
}

function isObj(v) { return Boolean(v && typeof v === 'object' && !Array.isArray(v)); }

function normId(v) {
    if (v === undefined || v === null) return '';
    if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return String(v);
    if (typeof v === 'object') {
        if (typeof v.value === 'number' || typeof v.value === 'string') return String(v.value);
        if (v.high !== undefined || v.low !== undefined) return String(v.high || 0) + ':' + String(v.low || 0);
        try { return JSON.stringify(v); } catch (e) { return ''; }
    }
    return String(v);
}

function sourceLabelForInstance(inst) {
    const s = String(inst || '');
    if (/carplay/i.test(s)) return 'CarPlay';
    if (/androidauto|android|aap|projected/i.test(s)) return 'Android Auto';
    if (/bt|bluetooth|a2dp/i.test(s)) return 'Bluetooth';
    if (/usb|ipod|mtp/i.test(s)) return 'USB';
    if (/music|internal|hdd/i.test(s)) return 'Music';
    if (/online/i.test(s)) return 'Online';
    return 'Media';
}

function discoverMediaPlayerInstances(signalsApi) {
    const list = [];
    if (signalsApi && typeof signalsApi.loadConfig === 'function') {
        try {
            const cfg = signalsApi.loadConfig('de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer');
            const ins = cfg && cfg.instances;
            let raw = [];
            if (Array.isArray(ins)) {
                raw = ins.map((x) => (x && typeof x === 'object' ? (x.name || x.instance || x.id) : x));
            } else if (ins && typeof ins === 'object') {
                raw = Object.keys(ins);
            } else if (typeof ins === 'string' && ins !== '*') {
                raw = [ins];
            }
            for (let i = 0; i < raw.length; i++) {
                const name = typeof raw[i] === 'string' || typeof raw[i] === 'number' ? String(raw[i]).trim() : '';
                if (!name || name === '*') continue;
                if (/overlay|chime|speech|tts|nav/i.test(name)) continue;
                if (list.indexOf(name) < 0) list.push(name);
            }
        } catch (e) { /* fallback below */ }
    }
    if (!list.length) return ['CarPlayMedia'];
    const rank = (x) => {
        if (/carplay/i.test(x)) return 0;
        if (/bt|bluetooth|a2dp/i.test(x)) return 1;
        if (/usb|ipod|mtp/i.test(x)) return 2;
        if (/androidauto|android|aap|projected/i.test(x)) return 3;
        if (/music|internal|hdd/i.test(x)) return 4;
        return 5;
    };
    list.sort((a, b) => rank(a) - rank(b));
    return list.slice(0, 10);
}

function fnv1aHex(buf) {
    if (!buf || !buf.length) return 'empty';
    let h = 2166136261;
    for (let i = 0; i < buf.length; i++) {
        h ^= buf[i];
        h = Math.imul(h, 16777619) >>> 0;
    }
    return 'b:' + buf.length + ':' + h.toString(16);
}

function hasImageMagic(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 16) return false;
    if (buf[0] === 0xff && buf[1] === 0xd8) return true;
    if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
    return false;
}

function isRenderableMediaCp(cp) {
    if (cp >= 0x20 && cp <= 0x7e) return true;
    if (cp >= 0x00a1 && cp <= 0x024f) return true; // Latin-1 & Latin-Extended (Spanish/French/German/Portuguese)
    if (cp >= 0x0370 && cp <= 0x04ff) return true; // Greek & Cyrillic
    if (cp === 0x2014 || cp === 0x2022 || cp === 0x2026) return true;
    if (cp >= 0x1100 && cp <= 0x11ff) return true; // Hangul Jamo
    if (cp >= 0x3000 && cp <= 0x30ff) return true; // CJK symbols, Hiragana, Katakana
    if (cp >= 0x3130 && cp <= 0x318f) return true; // Hangul Compatibility Jamo
    if (cp >= 0x31f0 && cp <= 0x31ff) return true; // Katakana phonetic extensions
    if (cp >= 0x3400 && cp <= 0x4dbf) return true; // CJK Extension A
    if (cp >= 0x4e00 && cp <= 0x9fff) return true; // CJK Unified Ideographs
    if (cp >= 0xf900 && cp <= 0xfaff) return true; // CJK Compatibility Ideographs
    if (cp >= 0xff00 && cp <= 0xffef) return true; // Halfwidth/Fullwidth forms
    if (cp >= 0xac00 && cp <= 0xd7af) return true; // Hangul syllables
    return false;
}

function isCjkBreakCp(cp) {
    return (cp >= 0x2e80 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xffef) || (cp >= 0xac00 && cp <= 0xd7af);
}

function cleanMediaText(raw, maxLen) {
    if (typeof raw !== 'string') return '';
    const rawTrim = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!rawTrim) return '';
    // Normalize punctuation while keeping Spanish/European Latin-1, CJK, Japanese & Korean NFC intact
    let mapped = rawTrim
        .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
        .replace(/[\u201C\u201D\u201E]/g, '"')
        .replace(/[\u2012\u2013\u2014\u2212]/g, '-')
        .replace(/\u2026/g, '...')
        .replace(/[\u00A0\u3000]/g, ' ')
        .replace(/\uFF08/g, '(')
        .replace(/\uFF09/g, ')')
        .replace(/\uFF01/g, '!')
        .replace(/\uFF1F/g, '?')
        .replace(/\uFF1A/g, ':')
        .replace(/\uFF5E/g, '~');
    if (typeof mapped.normalize === 'function') {
        mapped = mapped.normalize('NFC');
    }
    let kept = '';
    for (const ch of mapped) {
        const cp = ch.codePointAt(0);
        if (isRenderableMediaCp(cp)) {
            kept += ch;
        } else if (cp > 0x7e && cp < 0x0250) {
            // Remaining Latin-extended glyph: run through ASCII folder if transliterable
            const asc = foldAscii(ch);
            if (asc) kept += asc;
        }
    }
    kept = kept.replace(/\s+/g, ' ').trim();
    if (!kept) return rawTrim.length > 0 ? '[Track]' : '';
    const lim = maxLen || 160;
    return kept.length > lim ? (kept.slice(0, lim - 3).trim() + '...') : kept;
}

function extractMetaValue(v, depth) {
    if (typeof v === 'string') return v.replace(/\0/g, '').trim();
    if (!isObj(v) || depth > 3) return '';
    if (typeof v.stringValue === 'string') return v.stringValue.replace(/\0/g, '').trim();
    const keys = Object.keys(v);
    for (let i = 0; i < keys.length; i++) {
        const s = extractMetaValue(v[keys[i]], depth + 1);
        if (s) return s;
    }
    return '';
}

function isNoSourcePlaceholder(s) {
    if (!s || typeof s !== 'string') return false;
    return /^(no active entertainment source|no entertainment source|no media( playing| source)?|no device connected|no source|entertainment|无启动的娱乐源|无可用娱乐源|未连接设备|未播放媒体|無啟動的娛樂源|無可用娛樂源)$/i.test(s.trim());
}

function parseMediaPlayerMetadata(meta) {
    const list = Array.isArray(meta) ? meta : (isObj(meta) && Array.isArray(meta.metadata) ? meta.metadata : null);
    if (list) {
        const map = {};
        let coverFile = '';
        let coverBytes = null;
        for (let i = 0; i < list.length; i++) {
            const e = list[i];
            if (!isObj(e) || e.key === undefined) continue;
            let k = e.key;
            if (isObj(k)) k = k.name !== undefined ? k.name : k.value;
            k = typeof k === 'number' ? META_KEYS[k] : String(k).toUpperCase();
            if (k && /COVER|ARTWORK|THUMB|IMAGE/i.test(k)) {
                const rawBytes = toBytesBuffer(e.value) ||
                    (isObj(e.value) ? toBytesBuffer(e.value.byteBufferValue || e.value.binaryValue || e.value.bytes || e.value.data) : null);
                if (rawBytes && hasImageMagic(rawBytes) && !coverBytes) coverBytes = rawBytes;
                const valStr = extractMetaValue(e.value, 0);
                if (valStr && !coverFile) coverFile = valStr.replace(/\0/g, '').trim();
                continue;
            }
            const val = extractMetaValue(e.value, 0);
            if (k && val && !map[k]) map[k] = val;
        }
        const title = cleanMediaText(map.TITLE || map.EPISODE || '', 160);
        const artist = cleanMediaText(map.ARTIST || map.SERIES || map.ALBUM_ARTIST || map.PERFORMER || '', 80);
        const album = cleanMediaText(map.ALBUM || '', 80);
        if (!title && !artist) return null;
        if (!artist && isNoSourcePlaceholder(title)) return null;
        return { title: title || artist, artist: title ? artist : album, album, coverFile, coverBytes, explicitTitle: Boolean(title), explicitAlbum: Boolean(album) };
    }
    if (!isObj(meta)) return null;
    const t = cleanMediaText(meta.title || meta.track || meta.episode || '', 160);
    const a = cleanMediaText(meta.artist || meta.series || meta.performer || '', 80);
    if (!t && !a) return null;
    if (!a && isNoSourcePlaceholder(t)) return null;
    const al = cleanMediaText(meta.album || '', 80);
    return { title: t || a, artist: t ? a : '', album: al, coverFile: '', coverBytes: null, explicitTitle: Boolean(t), explicitAlbum: Boolean(al) };
}

function parseHmiPlayerMetadata(v) {
    if (!isObj(v)) return null;
    const rawLine = (s) => (typeof s === 'string' ? s.replace(/[\0\r]+/g, '').trim() : '');
    const l1 = rawLine(v.firstLineText);
    const l2 = rawLine(v.secondLineText);
    const l3Raw = typeof v.threeRowText === 'string' ? v.threeRowText.replace(/\0/g, '').trim() : '';
    const t1 = ITEM_TYPES[v.firstLineType] || '';
    const t2 = ITEM_TYPES[v.secondLineType] || '';
    const uiType = v.uiType;
    const isThreeRow = uiType === 2 || uiType === 'THREE_ROWS_TEXT' || l3Raw.length > 0;
    const trackId = typeof v.trackId === 'number' && isFinite(v.trackId) ? v.trackId : null;
    const l3Parts = l3Raw ? l3Raw.split(/\n+/).map((s) => s.trim()).filter(Boolean) : [];
    const shape = (t1 || String(v.firstLineType !== undefined ? v.firstLineType : '?')) + '/' +
        (t2 || String(v.secondLineType !== undefined ? v.secondLineType : '?')) +
        (l3Raw ? ('/3R(' + l3Parts.length + ')') : '');

    if ((!l1 || isNoSourcePlaceholder(l1)) && (!l2 || isNoSourcePlaceholder(l2)) && (!l3Parts.length || l3Parts.every(isNoSourcePlaceholder))) {
        return { empty: true, trackId, shape };
    }

    // Extract any unique line inside threeRowText (Podcast sends Show/Date in l1/l2 + Episode in l3;
    // Android Auto / BT often sends Title/Artist in l1/l2 + Album in l3).
    const l3Unique = [];
    for (let i = 0; i < l3Parts.length; i++) {
        const s = l3Parts[i];
        if (s !== l1 && s !== l2 && l3Unique.indexOf(s) < 0) l3Unique.push(s);
    }

    const l1l2AreMetaOnly = (t1 === 'ARTIST' && t2 === 'ALBUM') ||
        (t1 === 'ALBUM' && t2 === 'ARTIST') ||
        (t1 === 'ARTIST' && !l2) ||
        (t1 === 'ALBUM' && !l2);

    let rawTitle = '';
    let explicitTitle = false;
    if (t1 === 'TITLE' && l1) {
        rawTitle = l1;
        explicitTitle = true;
    } else if (t2 === 'TITLE' && l2) {
        rawTitle = l2;
        explicitTitle = true;
    } else if (l1l2AreMetaOnly && l3Unique.length > 0) {
        rawTitle = l3Unique[0];
        explicitTitle = true;
    } else if (l1 && t1 !== 'ARTIST' && t1 !== 'ALBUM') {
        rawTitle = l1;
        explicitTitle = Boolean(l3Unique.length > 0);
    } else if (l3Unique.length > 0) {
        rawTitle = l3Unique[0];
        explicitTitle = true;
    } else if (isThreeRow && l3Parts.length > 0) {
        rawTitle = l3Parts[l3Parts.length - 1];
        explicitTitle = Boolean(rawTitle);
    } else {
        rawTitle = l1 || l2 || '';
        explicitTitle = false;
    }

    // Choose artist / show name (never concatenate album/date onto artist like "Artist - Album")
    let rawArtist = '';
    if (t1 === 'ARTIST' && l1 && l1 !== rawTitle) rawArtist = l1;
    else if (t2 === 'ARTIST' && l2 && l2 !== rawTitle) rawArtist = l2;
    else if (l1 && l1 !== rawTitle && t1 !== 'ALBUM') rawArtist = l1;
    else if (l2 && l2 !== rawTitle && t2 !== 'ALBUM') rawArtist = l2;
    else if (l1 && l1 !== rawTitle) rawArtist = l1;
    else if (l2 && l2 !== rawTitle) rawArtist = l2;

    let rawAlbum = (t1 === 'ALBUM' && l1) ? l1 : ((t2 === 'ALBUM' && l2) ? l2 : '');
    const explicitAlbum = Boolean(rawAlbum);
    if (!rawAlbum && l3Unique.length > 0) {
        for (let i = 0; i < l3Unique.length; i++) {
            const cand = l3Unique[i];
            if (cand && cand !== rawTitle && cand !== rawArtist && !isNoSourcePlaceholder(cand)) {
                rawAlbum = cand;
                break;
            }
        }
    }
    const title = cleanMediaText(rawTitle, 160);
    const artist = cleanMediaText(rawArtist, 80);
    const album = cleanMediaText(rawAlbum, 80);

    if (!title && !artist) return { empty: true, trackId, shape };
    return {
        empty: false,
        title: title || artist,
        artist: title ? artist : album,
        album,
        explicitTitle,
        explicitAlbum,
        firstType: t1,
        secondType: t2,
        trackId,
        shape,
    };
}

/**
 * Resize long titles (Latin & CJK) down across `sizes` until `minSize`; if still wider than `maxW`,
 * split cleanly between words (Latin) or characters (CJK) and paginate across segments over time.
 */
function paginateTitle(cv, title, maxW, sizes, minSize, elapsedMs) {
    const szList = Array.isArray(sizes) && sizes.length ? sizes : [30, 27, 24, 22];
    const minSz = minSize || szList[szList.length - 1] || 22;
    const clean = cleanMediaText(String(title || ''), 220);
    if (!clean) return { text: '', size: szList[0], page: 0, pages: 1 };

    for (let i = 0; i < szList.length; i++) {
        const sz = szList[i];
        if (cv.textWidth(clean, sz, BOLD_OPTS) <= maxW) {
            return { text: clean, size: sz, page: 0, pages: 1 };
        }
    }

    // Tokenize into words (Latin runs) & single characters (CJK) so CJK wraps without inserting extra spaces
    const tokens = [];
    let curWord = '';
    let pendingSpace = false;
    for (const ch of clean) {
        if (/\s/.test(ch)) {
            if (curWord) {
                tokens.push({ str: curWord, spaceBefore: pendingSpace });
                curWord = '';
                pendingSpace = false;
            }
            if (tokens.length > 0) pendingSpace = true;
            continue;
        }
        const cp = ch.codePointAt(0);
        if (isCjkBreakCp(cp)) {
            if (curWord) {
                tokens.push({ str: curWord, spaceBefore: pendingSpace });
                curWord = '';
                pendingSpace = false;
            }
            tokens.push({ str: ch, spaceBefore: pendingSpace });
            pendingSpace = false;
        } else {
            curWord += ch;
        }
    }
    if (curWord) tokens.push({ str: curWord, spaceBefore: pendingSpace });

    const segs = [];
    const contW = cv.textWidth('..', minSz, BOLD_OPTS);
    let idx = 0;

    while (idx < tokens.length && segs.length < 6) {
        const firstTok = tokens[idx++];
        let line = firstTok.str;
        if (cv.textWidth(line, minSz, BOLD_OPTS) > maxW - contW && line.length > 3) {
            // Very long single non-CJK token without spaces: slice cleanly to fit
            let part = line;
            while (part.length > 3 && cv.textWidth(part + '..', minSz, BOLD_OPTS) > maxW) {
                part = part.slice(0, -1);
            }
            const rest = line.slice(part.length);
            if (rest) tokens.splice(idx, 0, { str: rest, spaceBefore: false });
            segs.push({ text: part, truncated: idx < tokens.length });
            continue;
        }
        while (idx < tokens.length) {
            const nxt = tokens[idx];
            const cand = line + (nxt.spaceBefore ? ' ' : '') + nxt.str;
            const isFinal = (idx === tokens.length - 1);
            const limitW = isFinal ? maxW : (maxW - contW);
            if (cv.textWidth(cand, minSz, BOLD_OPTS) <= limitW) {
                line = cand;
                idx++;
            } else {
                break;
            }
        }
        segs.push({ text: line, truncated: idx < tokens.length });
    }

    if (segs.length <= 1) {
        return { text: (segs[0] && segs[0].text) || clean, size: minSz, page: 0, pages: 1 };
    }

    const formatted = [];
    for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        formatted.push(s.truncated ? (s.text + (i === segs.length - 1 && segs.length === 6 ? '...' : '..')) : s.text);
    }

    const FIRST_HOLD_MS = 3500;
    const NEXT_HOLD_MS = 2800;
    const totalCycle = FIRST_HOLD_MS + (formatted.length - 1) * NEXT_HOLD_MS;
    const tIn = Math.max(0, typeof elapsedMs === 'number' && isFinite(elapsedMs) ? elapsedMs : 0) % totalCycle;
    const page = tIn < FIRST_HOLD_MS ? 0 : (1 + Math.floor((tIn - FIRST_HOLD_MS) / NEXT_HOLD_MS));
    const safePage = Math.max(0, Math.min(formatted.length - 1, page));
    return { text: formatted[safePage], size: minSz, page: safePage, pages: formatted.length };
}

/**
 * Smooth back-and-forth horizontal marquee for long titles and lyrics:
 * fits cleanly inside `maxW` across `sizes` if possible; otherwise slides smoothly
 * from start -> end -> start with ease-in-out pauses at both ends.
 */
function computeTitleMarquee(cv, title, maxW, sizes, minSize, elapsedMs) {
    const szList = Array.isArray(sizes) && sizes.length ? sizes : [38, 35, 32];
    const minSz = minSize || szList[szList.length - 1] || 32;
    const clean = cleanMediaText(String(title || ''), 220);
    if (!clean) return { text: '', size: szList[0], scrolling: false, offsetPx: 0, overflow: 0, textW: 0 };

    for (let i = 0; i < szList.length; i++) {
        const sz = szList[i];
        const w = cv.textWidth(clean, sz, BOLD_OPTS);
        if (w <= maxW) {
            return { text: clean, size: sz, scrolling: false, offsetPx: 0, overflow: 0, textW: w };
        }
    }

    const textW = cv.textWidth(clean, minSz, BOLD_OPTS);
    const overflow = Math.max(0, Math.ceil(textW - maxW));
    if (overflow <= 2) {
        return { text: clean, size: minSz, scrolling: false, offsetPx: 0, overflow: 0, textW };
    }

    const START_HOLD_MS = 750;
    const END_HOLD_MS = 950;
    const fwdMs = Math.max(900, Math.round((overflow / 75) * 1000));
    const backMs = Math.max(700, Math.round((overflow / 95) * 1000));
    const totalCycle = START_HOLD_MS + fwdMs + END_HOLD_MS + backMs;
    const tIn = Math.max(0, typeof elapsedMs === 'number' && isFinite(elapsedMs) ? elapsedMs : 0) % totalCycle;

    let rawOff = 0;
    if (tIn < START_HOLD_MS) {
        rawOff = 0;
    } else if (tIn < START_HOLD_MS + fwdMs) {
        const p = (tIn - START_HOLD_MS) / fwdMs;
        rawOff = overflow * (0.5 - 0.5 * Math.cos(Math.PI * p));
    } else if (tIn < START_HOLD_MS + fwdMs + END_HOLD_MS) {
        rawOff = overflow;
    } else {
        const p = (tIn - START_HOLD_MS - fwdMs - END_HOLD_MS) / backMs;
        rawOff = overflow * (0.5 + 0.5 * Math.cos(Math.PI * p));
    }
    const offsetPx = Math.max(0, Math.min(overflow, Math.round(rawOff)));
    return { text: clean, size: minSz, scrolling: true, offsetPx, overflow, textW };
}

function parseTimeStruct(v) {
    if (!isObj(v)) return null;
    if (v.hasProgress === false) return null;
    const e = Number(v.elapsed);
    const t = Number(v.total);
    if (!isFinite(e) || !isFinite(t) || !(t > 0) || e < 0) return null;
    if (t >= 0xFFFFFFF0 || e >= 0xFFFFFFF0) return null;
    const scale = (t > 21600 || e > 21600) ? 1000 : 1;
    const totalSec = t / scale;
    const elapsedSec = e / scale;
    if (totalSec <= 0 || totalSec > 6 * 3600 || elapsedSec > totalSec + 2) return null;
    return {
        elapsedSec: Math.min(totalSec, Math.max(0, elapsedSec)),
        totalSec,
    };
}

function toBytesBuffer(raw) {
    if (!raw) return null;
    if (Buffer.isBuffer(raw)) return raw;
    if (raw instanceof Uint8Array) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    if (typeof ArrayBuffer !== 'undefined') {
        if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
        if (raw instanceof ArrayBuffer) return Buffer.from(raw);
    }
    if (Array.isArray(raw) && raw.length > 0) return Buffer.from(raw);
    if (typeof raw === 'string' && raw.length > 64) {
        const s = raw.trim();
        if (/^(?:\/9j\/|iVBOR)/.test(s)) {
            try { return Buffer.from(s, 'base64'); } catch (e) { return null; }
        }
        return null;
    }
    if (isObj(raw)) {
        if (raw.type === 'Buffer' && Array.isArray(raw.data) && raw.data.length > 0) return Buffer.from(raw.data);
        const nested = raw.data || raw.bytes || raw.byteBufferValue || raw.binaryValue;
        if (nested && nested !== raw) return toBytesBuffer(nested);
    }
    return null;
}

let cachedDemoCover = null;
function getDemoCover() {
    if (cachedDemoCover) return cachedDemoCover;
    const n = COVER_SIDE;
    const d = Buffer.allocUnsafe(n * n * 4);
    for (let y = 0; y < n; y++) {
        const fy = y / (n - 1);
        for (let x = 0; x < n; x++) {
            const fx = x / (n - 1);
            const dx = fx - 0.5, dy = fy - 0.44;
            const dist = Math.sqrt(dx * dx + dy * dy);
            let r = Math.round(18 + 42 * (1 - fy) + 60 * fx);
            let g = Math.round(52 + 115 * (1 - dist * 1.4));
            let b = Math.round(118 + 125 * (1 - fy * 0.6));
            if (dist < 0.23) {
                r = 235; g = 188; b = 96;
            } else if (fy > 0.68 && ((y % 5) === 0)) {
                r = Math.round(r * 0.55); g = Math.round(g * 0.7); b = Math.min(255, Math.round(b * 1.15));
            }
            const o = (y * n + x) * 4;
            d[o] = Math.max(0, Math.min(255, r));
            d[o + 1] = Math.max(0, Math.min(255, g));
            d[o + 2] = Math.max(0, Math.min(255, b));
            d[o + 3] = 255;
        }
    }
    cachedDemoCover = { w: n, h: n, d, accent: [56, 178, 246], id: 'demo' };
    return cachedDemoCover;
}

class MediaTracker {
    constructor(opts) {
        const o = opts || {};
        this.hmiMeta = null;
        this._hmiMetaAt = 0;
        this.hmiMainThird = '';
        this.hmiMain = null;
        this._hmiMainAt = 0;
        this.mpMeta = null;
        this.mpPlaying = false;
        this.mpUpdatedAt = 0;
        this._mpInstances = Object.create(null);
        this._mpSubs = [];
        this._activeMpInst = '';
        this.time = null; // { elapsedSec, totalSec, atMs }
        this.playing = false;
        this.source = '';
        this.trackKey = '';
        this.trackSinceMs = 0;
        this.titleKey = '';
        this.titleSinceMs = 0;
        this._lastHmiProg = null;
        this._hmiProgAdvAt = 0;
        this._hmiProgAdvCount = 0;
        this._mpTimeAdvCount = 0;
        this._hmiProgStallSince = 0;
        this.cover = null; // { w, h, d, accent, id }
        this.coverRev = 0;
        this.coverCache = []; // [{ key, cover }] (keyed strictly by image byte FNV-1a hash!)
        this._coverUpdatedAt = 0;
        this._coverClearAt = 0;
        this._coverPending = true;
        this._lastTrackChangeAt = 0;
        this._lastEmptyCoverAt = 0;
        this._hmiEmptySince = 0;
        this._hmiEmptyTimer = null;
        this._everActive = false;
        this._chunkState = null; // { id, totalSize, buf, written }
        this._decodeTimer = null;
        this._pendingDecode = null; // { inst, key, trackSig, buf }
        this._coverRefetchTimer = null;
        this._coverRefetchTimer2 = null;
        this._coverRefetchTimer3 = null;
        this._coverRefetchTimer4 = null;
        this._coverFileRetryTimer = null;
        this._hmiEmptyRefetchTimer = null;
        this._refetchActiveKey = '';
        this._refetchDoneKey = '';
        this._hmiQueryInFlight = false;
        this._mpQueryInFlight = Object.create(null);
        this._coverFileInFlight = false;
        this._coverFileOwner = '';
        this._decodeSeq = 0;
        this._sourceEpoch = 0;
        this._activeDecode = null;
        this._nextDecode = null;
        this._nextDecodeWaitTimer = null;
        this.coverDecodeStats = { aborted: 0, staleSkipped: 0, coalesced: 0, jsFallback: 0 };
        this.coverQueryStats = { ok: 0, empty: 0, skipped: 0, aborted: 0, staleGen: 0, jsFallback: 0, emptyLockHits: 0, streamDriftSuppressed: 0 };
        this.rpcStats = { hmiCoverArt: 0, mpMetadata: 0, mpNometa: 0 };
        this.trackGenReasons = { hmi_meta: 0, hmi_main: 0, hmi_prog: 0, mp_meta: 0, mp_state: 0, mp_prog: 0, track_id: 0, other: 0 };
        this._staleCoverGuard = null;
        this._vehicleSleeping = false;
        this._sleepEpoch = 0;
        this._sleepResumeGuard = null;
        this._sleepDeferredCover = null;
        this._stableTitle = '';
        this._stableArtist = '';
        this._emptyCoverLock = null;
        this._refetchCooldown = null;
        this._refetchCycle = null;
        this._querySeq = 0;
        this._hmiDriftState = { count: 0, lastAt: 0 };
        this._lastReliableTrackId = null;
        this._lastReliableTrackEpoch = -1;
        this._refreshBatchSeq = 0;
        this._boundToken = null;
        this._coverFileSeq = 0;
        this._hmiSub = null;
        this._mpSub = null;
        this._hmiSourceKind = '';
        this._hmiMenuAt = 0;
        this._tunerCoverBuf = null;
        this._tunerCoverKey = '';
        this._tunerStationName = '';

        // Right-wing BC page cycling state (checkbox-driven; isolated per-channel stalk tracking)
        this.bcStep = 0;
        this.pageIndex = 0;
        this.bcClicks = 0;
        this.lastBcAt = 0;
        this.lastBcSource = '';
        this.onBcClick = typeof o.onBcClick === 'function' ? o.onBcClick : null;
        this.onMediaChange = typeof o.onMediaChange === 'function' ? o.onMediaChange : null;
        this._kombiSelBase = null;
        this._kombiBcBase = null;
        this._kombiBcSeen = false;
        this._stalkRest = null;
        this._stalkChannels = Object.create(null);
        this._bcPrimaryChannel = '';
        this._bcPrimaryLastAt = 0;
        this._bcDiag = [];
        this._lastTurnSignalAt = 0;
        this.rawStalk = null;
        this.rawKombiSel = null;

        this._subs = [];
        this._stopped = false;
    }

    _notifyMediaChange(reason) {
        if (typeof this.onMediaChange === 'function') {
            try { this.onMediaChange(reason || 'meta'); } catch (e) { /* ignore listener errors */ }
        }
    }

    _cacheGet(key) {
        for (let i = 0; i < this.coverCache.length; i++) {
            if (this.coverCache[i].key === key) return this.coverCache[i].cover;
        }
        return null;
    }

    _activeSlotCoverKeys() {
        const pinned = Object.create(null);
        if (this.cover && this.cover.id) pinned[this.cover.id] = true;
        if (this._mpInstances) {
            const keys = Object.keys(this._mpInstances);
            for (let i = 0; i < keys.length; i++) {
                const slot = this._mpInstances[keys[i]];
                if (slot && slot.meta && slot.meta.coverKey) {
                    pinned[slot.meta.coverKey] = true;
                }
            }
        }
        return pinned;
    }

    _cachePut(key, cover) {
        for (let i = this.coverCache.length - 1; i >= 0; i--) {
            if (this.coverCache[i].key === key) this.coverCache.splice(i, 1);
        }
        this.coverCache.unshift({ key, cover });
        if (this.coverCache.length > 4) {
            const pinned = this._activeSlotCoverKeys();
            while (this.coverCache.length > 4) {
                let evictIdx = -1;
                for (let i = this.coverCache.length - 1; i >= 1; i--) {
                    if (!pinned[this.coverCache[i].key]) {
                        evictIdx = i;
                        break;
                    }
                }
                this.coverCache.splice(evictIdx >= 0 ? evictIdx : (this.coverCache.length - 1), 1);
            }
        }
    }

    shedInactiveCaches() {
        const pinned = this._activeSlotCoverKeys();
        let evicted = 0;
        for (let i = this.coverCache.length - 1; i >= 0; i--) {
            if (!pinned[this.coverCache[i].key]) {
                this.coverCache.splice(i, 1);
                evicted++;
            }
        }
        return evicted;
    }

    _notifyDoneCbs(cbs, ok, reason) {
        if (!Array.isArray(cbs) || !cbs.length) return;
        for (let i = 0; i < cbs.length; i++) {
            const fn = cbs[i];
            if (typeof fn === 'function') fn(ok, reason);
        }
    }

    _clearNextDecode(reason) {
        if (this._nextDecodeWaitTimer) {
            clearTimeout(this._nextDecodeWaitTimer);
            this._nextDecodeWaitTimer = null;
        }
        const next = this._nextDecode;
        this._nextDecode = null;
        if (next) {
            if (reason === 'stale_gen') this.coverDecodeStats.staleSkipped++;
            this._notifyDoneCbs(next.doneCbs, false, reason || 'stale_gen');
        }
    }

    _cancelActiveDecode(reason, forceDestroy) {
        const cur = this._activeDecode;
        if (!cur) return;
        if (!cur.cancelled) {
            cur.cancelled = true;
            this.coverDecodeStats.aborted++;
            if (this.coverQueryStats) this.coverQueryStats.aborted++;
        }
        // If payload was already sent to the single-threaded C++ daemon and we are merely
        // superseding it with a newer request (not shutting down/disconnecting), keep `cur`
        // as the physical active slot until its response/deadline settles so we truly enforce
        // at most 1 active + 1 latest pending native request without flooding the daemon.
        if (cur.payloadSent && !forceDestroy) {
            return;
        }
        if (cur.handle && typeof cur.handle.cancel === 'function') {
            cur.handle.cancel();
        }
        // Identity-safe cleanup: handle.cancel() may invoke the callback synchronously.
        if (this._activeDecode === cur) {
            this._activeDecode = null;
            this._notifyDoneCbs(cur.doneCbs, false, reason || 'stale_gen');
        }
    }

    _flushNextDecodeSoon(delayMs) {
        if (this._stopped || !this._nextDecode || this._nextDecodeWaitTimer) return;
        const ms = (typeof delayMs === 'number' && delayMs >= 0) ? delayMs : 0;
        this._nextDecodeWaitTimer = setTimeout(() => {
            this._nextDecodeWaitTimer = null;
            if (this._stopped || !this._nextDecode) return;
            if (this._activeDecode) return;
            const job = this._nextDecode;
            this._nextDecode = null;
            this._launchDecodeJob(job);
        }, ms);
        if (this._nextDecodeWaitTimer && typeof this._nextDecodeWaitTimer.unref === 'function') {
            this._nextDecodeWaitTimer.unref();
        }
    }

    _isDecodeJobCurrent(job) {
        if (!job || this._stopped || job.cancelled || job.seq !== this._decodeSeq) return false;
        if (job.owner) {
            const curSlot = this._mpInstances && this._mpInstances[job.owner];
            const curMeta = curSlot && curSlot.meta;
            const sameOwnedMeta = Boolean(
                curMeta && (
                    (job.expectedCoverFile && curMeta.coverFile === job.expectedCoverFile) ||
                    (curMeta.coverKey && curMeta.coverKey === job.key)
                )
            );
            return (sameOwnedMeta || job.reqGen === (this._trackGen || 0)) && this._canMpOwnCover(job.owner, null);
        }
        return job.sourceEpoch === (this._sourceEpoch || 0);
    }

    _launchDecodeJob(job) {
        if (!job || !this._isDecodeJobCurrent(job)) {
            if (job && this._pendingDecode && this._pendingDecode.seq === job.seq) {
                this._pendingDecode = null;
            }
            if (job) {
                this.coverDecodeStats.staleSkipped++;
                this._notifyDoneCbs(job.doneCbs, false, 'stale_gen');
            }
            return;
        }
        this._activeDecode = job;
        job.startedAt = Date.now();
        job.deadlineAt = job.startedAt + 3000;
        const opts = this._coverSockPath ? { sockPath: this._coverSockPath } : {};
        opts.isCurrent = () => this._isDecodeJobCurrent(job);
        opts.onSent = () => { job.payloadSent = true; };
        const handle = decodeCoverThumbAsync(job.buf, COVER_SIDE, opts, (thumb, reason) => {
            const wasActive = (this._activeDecode === job);
            if (wasActive) this._activeDecode = null;
            if (reason === 'js_fallback') {
                this.coverDecodeStats.jsFallback++;
                if (this.coverQueryStats) this.coverQueryStats.jsFallback++;
            }
            if (reason === 'stale_gen') {
                this.coverDecodeStats.staleSkipped++;
                if (this.coverQueryStats) this.coverQueryStats.staleGen++;
            }
            const ok = (reason !== 'stale_gen') ? job.commitThumb(thumb) : false;
            if (!ok && this._pendingDecode && this._pendingDecode.seq === job.seq) {
                this._pendingDecode = null;
            }
            const outReason = ok ? 'none' : (reason === 'stale_gen' || !this._isDecodeJobCurrent(job) ? 'stale_gen' : 'bad_magic');
            this._notifyDoneCbs(job.doneCbs, ok, outReason);
            if (this._nextDecode && !this._activeDecode) {
                this._flushNextDecodeSoon(0);
            }
        });
        // Register handle only if callback did not already settle synchronously.
        if (this._activeDecode === job) {
            job.handle = handle;
        }
    }

    _flushAndCancelPendingDecode(forNewInst) {
        if (this._decodeTimer) {
            clearTimeout(this._decodeTimer);
            this._decodeTimer = null;
        }
        const pend = this._pendingDecode;
        this._pendingDecode = null;
        if (!pend || !pend.inst || pend.inst === forNewInst) return;
        const slot = this._mpInstances && this._mpInstances[pend.inst];
        if (!slot || !slot.meta) return;
        const curSig = (slot.meta.title || '') + '|' + (slot.meta.artist || '');
        if (slot.meta.coverKey === pend.key &&
            (!pend.trackSig || pend.trackSig === curSig) &&
            (!slot.meta.coverTrackSig || slot.meta.coverTrackSig === curSig) &&
            !slot.meta.coverFile &&
            !slot.meta.coverBytes &&
            !this._cacheGet(pend.key)) {
            this._stashCoverThumb(slot.meta, pend.buf);
        }
    }

    _cancelPendingDecodeForInst(inst) {
        if (!inst) return;
        let touched = false;
        if (this._pendingDecode && this._pendingDecode.inst === inst) {
            this._pendingDecode = null;
            if (this._decodeTimer) {
                clearTimeout(this._decodeTimer);
                this._decodeTimer = null;
            }
            touched = true;
        }
        if (this._activeDecode && this._activeDecode.owner === inst) {
            touched = true;
            this._cancelActiveDecode('stale_gen', true);
        }
        if (this._nextDecode && this._nextDecode.owner === inst) {
            touched = true;
            this._clearNextDecode('stale_gen');
        }
        // Only invalidate global _decodeSeq if no OTHER owner holds a newer active/next job.
        if (touched && (!this._activeDecode || this._activeDecode.owner === inst) && (!this._nextDecode || this._nextDecode.owner === inst)) {
            this._decodeSeq++;
        }
    }

    _isReliableTrackId(id) {
        return typeof id === 'number' && isFinite(id) && id > 0;
    }

    _cleanStablePart(s) {
        if (typeof s !== 'string') return '';
        const t = s.trim();
        if (!t || isNoSourcePlaceholder(t) || /^(Android Auto|Apple CarPlay)$/i.test(t)) return '';
        return t;
    }

    _updateStableIdentity(title, artist) {
        const ct = this._cleanStablePart(title);
        const ca = this._cleanStablePart(artist);
        if (ct) this._stableTitle = ct;
        if (ca) this._stableArtist = ca;
    }

    _computeAuthoritativeTrackIdentity(inst) {
        const epoch = this._sourceEpoch || 0;
        const activeInst = inst || this._activeMpInst || 'hmi';
        const relId = (this._lastReliableTrackEpoch === epoch && this._isReliableTrackId(this._lastReliableTrackId))
            ? String(this._lastReliableTrackId) : '';
        const hmiInfo = this._resolveHmiTrack();
        const curSlot = (this._mpInstances && activeInst && activeInst !== 'hmi') ? this._mpInstances[activeInst] : null;
        const mpMeta = (curSlot && curSlot.meta) ? curSlot.meta : null;
        const resolvedTitle = this._cleanStablePart(this._stableTitle) ||
            this._cleanStablePart(hmiInfo && hmiInfo.hmiTitle) ||
            this._cleanStablePart(mpMeta && mpMeta.title) || '';
        const resolvedArtist = this._cleanStablePart(this._stableArtist) ||
            this._cleanStablePart(hmiInfo && (hmiInfo.hArtistNorm || (hmiInfo.h && hmiInfo.h.artist))) ||
            this._cleanStablePart(mpMeta && mpMeta.artist) || '';
        return epoch + '|' + activeInst + '|' + relId + '|' + resolvedTitle + '|' + resolvedArtist;
    }

    _isEmptyCoverLocked(inst) {
        if (!this._emptyCoverLock) return false;
        return this._emptyCoverLock.identKey === this._computeAuthoritativeTrackIdentity(inst);
    }

    _clearEmptyCoverLock() {
        this._emptyCoverLock = null;
        this._refetchCooldown = null;
        this._failedRefetchCycles = null;
    }

    _isStreamingDurationDrift(prev, t, now, driftState) {
        if (!prev || !t) return false;
        const dElap = t.elapsedSec - prev.elapsedSec;
        const dTot = t.totalSec - prev.totalSec;
        const dtSec = Math.max(0, (now - prev.atMs) / 1000);
        const trackRestarted = prev.elapsedSec > 8 && t.elapsedSec < 4;
        if (trackRestarted || Math.abs(dTot) <= 1.5) return false;
        // 1. Live stream / buffered podcast: elapsed and total grow together smoothly
        const syncedGrowth = dElap >= 0.3 && dTot > 0 &&
            Math.abs(dTot - dElap) <= Math.max(2.0, 0.35 * dElap) &&
            dTot <= Math.max(12, dtSec * 3.0);
        if (syncedGrowth) {
            if (driftState) {
                driftState.count = (driftState.count || 0) + 1;
                driftState.lastAt = now;
            }
            return true;
        }
        // 2. Repeated small totalSec jitter on a stable track without restart
        const smallJitter = dElap >= -0.25 && Math.abs(dTot) <= 8 && dtSec <= 15;
        if (smallJitter && driftState) {
            if (driftState.lastAt > 0 && (now - driftState.lastAt) <= 15000 && driftState.count >= 1) {
                driftState.count++;
                driftState.lastAt = now;
                return true;
            }
            driftState.count = 1;
            driftState.lastAt = now;
            return false;
        }
        if (driftState) {
            driftState.count = 0;
            driftState.lastAt = 0;
        }
        return false;
    }

    _finishRefetchCycleCheck(cyc) {
        if (!cyc || cyc !== this._refetchCycle) return;
        if (!cyc.finalFired || cyc.activeQueries > 0) return;
        if (cyc.gotCover || (this.cover && !this._coverPending)) return;
        if (cyc.gen !== (this._trackGen || 0) || cyc.epoch !== (this._sourceEpoch || 0)) return;
        const curIdent = this._computeAuthoritativeTrackIdentity(cyc.targetInst);
        if (curIdent !== cyc.identKey) return;
        if (cyc.completedEmptyStages >= 4 && cyc.incompleteStages === 0 && cyc.lastStageOutcome === 'empty') {
            this._emptyCoverLock = { identKey: cyc.identKey, lockedAt: Date.now() };
            this._refetchCooldown = null;
            this._failedRefetchCycles = null;
        } else if (cyc.staleStages >= 4 && cyc.incompleteStages === 0 && cyc.completedEmptyStages === 0 && cyc.lastStageOutcome === 'stale') {
            // All 4 refetch stages saw unchanged cover bytes with zero errors: stop intensive polling
            // while keeping a bounded late-arrival fs.stat guard for delayed disk overwrites (>7s).
            this._enterStaleCoverGuard(cyc.targetInst, Date.now(), '');
        } else {
            // Incomplete / error cycle: do NOT permanently lock or leave cycle_done blocking post-cooldown retry
            this._refetchDoneKey = '';
            const prevF = this._failedRefetchCycles;
            const nextCount = (prevF && prevF.identKey === cyc.identKey) ? (prevF.count + 1) : 1;
            this._failedRefetchCycles = { identKey: cyc.identKey, count: nextCount };
            this._refetchCooldown = { identKey: cyc.identKey, untilMs: Date.now() + 8000 };
        }
    }

    _clearStaleCoverGuard() {
        const g = this._staleCoverGuard;
        if (g && g.timer) {
            clearTimeout(g.timer);
            g.timer = null;
        }
        this._staleCoverGuard = null;
    }

    setVehicleSleeping(sleeping) {
        const next = Boolean(sleeping);
        if (next === this._vehicleSleeping) return;
        this._vehicleSleeping = next;
        if (next) {
            // Snapshot any active late-cover watch/pending intent before cancelling timers so a
            // same-process, same-track wake-up can perform a single bounded recheck.
            let resume = null;
            if (this._staleCoverGuard) {
                const g = this._staleCoverGuard;
                resume = {
                    epoch: g.epoch,
                    gen: g.gen,
                    inst: g.inst,
                    filePath: g.filePath,
                    oldKey: g.oldKey,
                    lastStat: g.lastStat ? Object.assign({}, g.lastStat) : null,
                };
            } else if (this._coverPending && this._prevCoverIdBeforeTrackChange && this._activeMpInst) {
                const owner = this._activeMpInst;
                const slot = this._mpInstances && this._mpInstances[owner];
                const filePath = slot && slot.meta && slot.meta.coverFile;
                if (filePath) {
                    const lastFs = this._lastCoverFileStat;
                    const baseStat = (lastFs && lastFs.inst === owner && lastFs.filePath === filePath)
                        ? { size: lastFs.size, mtimeMs: lastFs.mtimeMs, ino: lastFs.ino } : null;
                    resume = {
                        epoch: this._sourceEpoch || 0,
                        gen: this._trackGen || 0,
                        inst: owner,
                        filePath,
                        oldKey: this._prevCoverIdBeforeTrackChange,
                        lastStat: baseStat,
                    };
                }
            }
            this._sleepResumeGuard = resume;
            this._sleepDeferredCover = null;
            this._sleepEpoch = (this._sleepEpoch || 0) + 1;
            this._refreshBatchSeq = (this._refreshBatchSeq || 0) + 1;
            this._coverFileSeq = (this._coverFileSeq || 0) + 1;
            this._decodeSeq = (this._decodeSeq || 0) + 1;
            this._coverFileInFlight = false;
            this._coverFileOwner = '';
            this._coverFilePath = '';
            this._refetchCycle = null;
            this._refetchActiveKey = '';
            this._clearNextDecode('vehicle_sleep');
            this._cancelActiveDecode('vehicle_sleep');
            this._clearCoverFileWatch();
            this._clearStaleCoverGuard();
            this._cancelCoverTimers();
        } else {
            this._reconcileCoverOnWake(Date.now());
        }
    }

    _reconcileCoverOnWake(nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const dc = this._sleepDeferredCover;
        this._sleepDeferredCover = null;
        const rg = this._sleepResumeGuard;
        this._sleepResumeGuard = null;
        if (this._stopped || this._vehicleSleeping) return;

        const curEpoch = this._sourceEpoch || 0;
        const curGen = this._trackGen || 0;
        const activeSlot = this._pickActiveMp();
        const targetSlot = activeSlot || (this._activeMpInst && this._mpInstances ? this._mpInstances[this._activeMpInst] : null);
        const hmiDcMatch = Boolean(dc && !dc.owner && dc.epoch === curEpoch && dc.gen === curGen);

        // If the currently selected player has no metadata yet (e.g. switched CarPlay -> no-meta USB),
        // discard any stale deferred cover from the previous MP source instead of launching an unused decode.
        if (targetSlot && !targetSlot.meta) {
            if (hmiDcMatch && this.hmiMeta) {
                this._applyCoverBytes(dc.hintKey, dc.buf, false, '', null, false, dc.expectedCoverFile, dc.epoch);
            }
            return;
        }

        if (targetSlot && targetSlot.meta && this._canMpOwnCover(targetSlot.inst, targetSlot.meta)) {
            const meta = targetSlot.meta;
            const ownerMatches = this._coverOwnerInst === targetSlot.inst;
            const rgMatch = Boolean(rg && rg.epoch === curEpoch && rg.gen === curGen && rg.inst === targetSlot.inst);
            const oldKey = (rgMatch && rg.oldKey) ? rg.oldKey : (this._prevCoverIdBeforeTrackChange || '');
            const dcMatch = Boolean(dc && dc.epoch === curEpoch && dc.gen === curGen && dc.owner === targetSlot.inst);
            const hmiMatchesMp = Boolean(hmiDcMatch && this._mpMatchesHmiTrack(meta, false, this._resolveHmiTrack()));
            const needCover = Boolean(
                !this.cover || !ownerMatches || this._coverPending ||
                (oldKey && this.cover.id === oldKey) || dcMatch || hmiMatchesMp
            );
            if (!needCover) return;

            // 1. Valid cache hit for current track (must not be stale oldKey)
            const slotSig = (meta.title || '') + '|' + (meta.artist || '');
            const cachedThumb = (meta.coverKey && meta.coverKey !== oldKey && (!meta.coverTrackSig || meta.coverTrackSig === slotSig))
                ? this._cacheGet(meta.coverKey)
                : null;
            if (cachedThumb) {
                this._commitCoverThumb(cachedThumb, { key: meta.coverKey, owner: targetSlot.inst, now });
                return;
            }

            // 2. Deferred inline cover captured during sleep for this exact target/track
            if (dcMatch) {
                this._applyCoverBytes(dc.hintKey, dc.buf, false, dc.owner, null, false, dc.expectedCoverFile, dc.epoch);
                return;
            }

            // 3. Inline coverBytes already present on targetSlot.meta
            if (meta.coverBytes && hasImageMagic(meta.coverBytes)) {
                this._applyCoverBytes('mp:' + targetSlot.inst, meta.coverBytes, false, targetSlot.inst);
                return;
            }

            // 4. File path on current targetSlot.meta (covers pre-sleep AND during-sleep track/source changes)
            if (meta.coverFile) {
                const lastFs = this._lastCoverFileStat;
                const baseStat = (rgMatch && rg.filePath === meta.coverFile && rg.lastStat)
                    ? Object.assign({}, rg.lastStat)
                    : ((lastFs && lastFs.inst === targetSlot.inst && lastFs.filePath === meta.coverFile)
                        ? { size: lastFs.size, mtimeMs: lastFs.mtimeMs, ino: lastFs.ino }
                        : null);
                const staleOldKey = (this.cover && oldKey && this.cover.id === oldKey)
                    ? oldKey
                    : ((this.cover && ownerMatches && this._coverPending) ? this.cover.id : '');
                if (staleOldKey) {
                    // Hand off pending state completely to the bounded wake-up guard (maxChecks=3, maxLateReads=2)
                    // and perform 1 immediate bounded read so overwrite-before-wake resolves immediately while
                    // overwrite-after-wake is caught by the bounded timer without per-lyric read storms.
                    this._coverPending = false;
                    this._prevCoverIdBeforeTrackChange = '';
                    const g = {
                        epoch: curEpoch,
                        gen: curGen,
                        inst: targetSlot.inst,
                        filePath: meta.coverFile,
                        oldKey: staleOldKey,
                        armedAt: now,
                        lastStatAt: now,
                        lastStat: baseStat,
                        checksDone: 1,
                        maxChecks: 3,
                        lateReadsDone: 1,
                        maxLateReads: 2,
                        minIntervalMs: 3000,
                        statInFlight: false,
                        timer: null,
                    };
                    this._staleCoverGuard = g;
                    this._loadCoverFile(meta.coverFile, false, targetSlot.inst, (ok) => {
                        if (this._staleCoverGuard !== g) return;
                        if (ok && this.cover && this.cover.id !== g.oldKey) {
                            this._clearStaleCoverGuard();
                        } else {
                            this._scheduleStaleCoverGuardTimer(g);
                        }
                    });
                } else {
                    const instName = targetSlot.inst;
                    const fp = meta.coverFile;
                    this._loadCoverFile(fp, false, instName, (ok) => {
                        if (ok || this._stopped || this._vehicleSleeping || this.cover || this._staleCoverGuard) return;
                        if ((this._sourceEpoch || 0) !== curEpoch || (this._trackGen || 0) !== curGen) return;
                        const curSlot = this._mpInstances && this._mpInstances[instName];
                        if (!curSlot || !curSlot.meta || curSlot.meta.coverFile !== fp || !this._canMpOwnCover(instName, null)) return;
                        const g = {
                            epoch: curEpoch,
                            gen: curGen,
                            inst: instName,
                            filePath: fp,
                            oldKey: '',
                            armedAt: now,
                            lastStatAt: now,
                            lastStat: null,
                            checksDone: 1,
                            maxChecks: 3,
                            lateReadsDone: 1,
                            maxLateReads: 2,
                            minIntervalMs: 3000,
                            statInFlight: false,
                            timer: null,
                        };
                        this._staleCoverGuard = g;
                        this._scheduleStaleCoverGuardTimer(g);
                    });
                }
                return;
            }

            // 5. MP slot provided text only (no cache/inline/file) while matching HMI cover arrived during sleep
            if (hmiMatchesMp) {
                this._applyCoverBytes(dc.hintKey, dc.buf, false, '', null, false, dc.expectedCoverFile, dc.epoch);
            }
            return;
        }

        // Pure HMI or HMI-takeover (e.g. CarPlay paused while HMI took over) deferred cover
        if (hmiDcMatch && !(targetSlot && targetSlot.playing === true && targetSlot.meta && !this._mpMatchesHmiTrack(targetSlot.meta, false, this._resolveHmiTrack()))) {
            this._applyCoverBytes(dc.hintKey, dc.buf, false, '', null, false, dc.expectedCoverFile, dc.epoch);
        }
    }

    onVehicleSleep() {
        this.setVehicleSleeping(true);
    }

    _scheduleStaleCoverGuardTimer(g) {
        if (!g || this._stopped || this._vehicleSleeping || this._staleCoverGuard !== g) return;
        if (g.timer) {
            clearTimeout(g.timer);
            g.timer = null;
        }
        if (g.checksDone >= g.maxChecks) {
            this._clearStaleCoverGuard();
            return;
        }
        const waitMs = g.checksDone === 0 ? 1200 : g.minIntervalMs;
        g.timer = setTimeout(() => {
            g.timer = null;
            if (this._stopped || this._staleCoverGuard !== g) return;
            this._checkStaleCoverGuard(g.inst, g.filePath, Date.now(), true);
        }, waitMs);
        if (g.timer && typeof g.timer.unref === 'function') {
            g.timer.unref();
        }
    }

    _enterStaleCoverGuard(inst, nowMs, explicitFilePath) {
        if (this._vehicleSleeping || this._stopped) return;
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const owner = inst || this._activeMpInst || '';
        const slot = owner && this._mpInstances ? this._mpInstances[owner] : null;
        const filePath = explicitFilePath || (slot && slot.meta && slot.meta.coverFile) || '';
        const oldKey = this._prevCoverIdBeforeTrackChange || (this.cover && this.cover.id) || '';
        const fw = this._coverFileWatch;
        const lastFs = this._lastCoverFileStat;
        const baseStat = (fw && fw.inst === owner && fw.filePath === filePath && fw.baseStat)
            ? Object.assign({}, fw.baseStat)
            : ((lastFs && lastFs.inst === owner && lastFs.filePath === filePath)
                ? { size: lastFs.size, mtimeMs: lastFs.mtimeMs, ino: lastFs.ino }
                : null);
        this._clearStaleCoverGuard();
        this._coverPending = false;
        this._prevCoverIdBeforeTrackChange = '';
        this._cancelCoverTimers();
        this._refetchActiveKey = '';
        if (filePath && owner) {
            const g = {
                epoch: this._sourceEpoch || 0,
                gen: this._trackGen || 0,
                inst: owner,
                filePath,
                oldKey,
                armedAt: now,
                lastStatAt: 0,
                lastStat: baseStat,
                checksDone: 0,
                maxChecks: 8,
                lateReadsDone: 0,
                maxLateReads: 3,
                minIntervalMs: 3000,
                statInFlight: false,
                timer: null,
            };
            this._staleCoverGuard = g;
            this._scheduleStaleCoverGuardTimer(g);
        }
    }

    _checkStaleCoverGuard(inst, rawPath, nowMs, fromTimer) {
        const g = this._staleCoverGuard;
        if (!g || this._stopped || this._vehicleSleeping) return false;
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        if (g.epoch !== (this._sourceEpoch || 0) || g.gen !== (this._trackGen || 0) ||
            g.inst !== inst || g.filePath !== rawPath) {
            return false;
        }
        if (g.checksDone >= g.maxChecks) {
            this._clearStaleCoverGuard();
            return false;
        }
        if (g.statInFlight || this._coverFileInFlight || this._pendingDecode || this._activeDecode) {
            if (fromTimer) this._scheduleStaleCoverGuardTimer(g);
            return false;
        }
        const minGap = g.checksDone === 0 ? 1000 : g.minIntervalMs;
        if (g.lastStatAt > 0 && now >= g.lastStatAt && (now - g.lastStatAt) < minGap) return false;
        if (g.checksDone === 0 && now >= g.armedAt && (now - g.armedAt) < 1000) return false;
        const localPath = String(rawPath || '').replace(/^file:\/\/(?:localhost)?/i, '').trim();
        if (!localPath || localPath.length > 360 || localPath.indexOf('..') >= 0) return false;
        if (g.timer) {
            clearTimeout(g.timer);
            g.timer = null;
        }
        g.lastStatAt = now;
        g.checksDone++;
        g.statInFlight = true;
        fs.stat(localPath, (err, st) => {
            g.statInFlight = false;
            if (this._stopped || this._staleCoverGuard !== g) return;
            if (g.epoch !== (this._sourceEpoch || 0) || g.gen !== (this._trackGen || 0)) {
                this._clearStaleCoverGuard();
                return;
            }
            if (err || !st || !st.isFile() || st.size <= 0 || st.size > MAX_BYTES) {
                this._scheduleStaleCoverGuardTimer(g);
                return;
            }
            const mt = typeof st.mtimeMs === 'number' ? st.mtimeMs : (st.mtime ? st.mtime.getTime() : 0);
            const changed = Boolean(!g.lastStat || (
                st.size !== g.lastStat.size || mt !== g.lastStat.mtimeMs || st.ino !== g.lastStat.ino
            ));
            g.lastStat = { size: st.size, mtimeMs: mt, ino: st.ino };
            const elapsedSinceArm = Math.max(0, now - g.armedAt);
            const nextLateThresh = g.lateReadsDone === 0 ? 1000 : (g.lateReadsDone * 3000);
            const doBoundedLateRead = !changed && g.lateReadsDone < g.maxLateReads && elapsedSinceArm >= nextLateThresh;
            if ((changed || doBoundedLateRead) && !this._coverFileInFlight) {
                if (doBoundedLateRead) g.lateReadsDone++;
                this._loadCoverFile(rawPath, false, inst, (ok) => {
                    if (this._staleCoverGuard !== g) return;
                    if (ok && this.cover && (!g.oldKey || this.cover.id !== g.oldKey)) {
                        this._clearStaleCoverGuard();
                    } else {
                        this._scheduleStaleCoverGuardTimer(g);
                    }
                });
            } else {
                this._scheduleStaleCoverGuardTimer(g);
            }
        });
        return true;
    }

    _tryCoalesceTrackBound(kind, now, relTrackId, mainSig, preTrackId) {
        const curEpoch = this._sourceEpoch || 0;
        const curGen = this._trackGen || 0;
        const tok = this._boundToken;
        const hasRel = this._isReliableTrackId(relTrackId);
        if (tok && !tok.settled && tok.epoch === curEpoch && tok.gen === curGen && (now - tok.atMs) >= 0 && (now - tok.atMs) <= 600) {
            const idConflict = Boolean(hasRel && this._isReliableTrackId(tok.trackId) && relTrackId !== tok.trackId);
            const matchesPreOnly = Boolean(kind === 'meta' && hasRel && this._isReliableTrackId(tok.preTrackId) && relTrackId === tok.preTrackId);
            const alreadySeen = Boolean(tok.kinds[kind]);
            if (!idConflict && !matchesPreOnly && !alreadySeen) {
                tok.kinds[kind] = true;
                if (hasRel && !this._isReliableTrackId(tok.trackId)) tok.trackId = relTrackId;
                if (mainSig && !tok.mainSig) tok.mainSig = mainSig;
                return { coalesced: true, hadProg: Boolean(tok.kinds.prog && kind !== 'prog') };
            }
        }
        const kinds = Object.create(null);
        kinds[kind] = true;
        this._boundToken = {
            epoch: curEpoch,
            gen: curGen,
            atMs: now,
            kinds,
            trackId: hasRel ? relTrackId : null,
            preTrackId: this._isReliableTrackId(preTrackId) ? preTrackId : null,
            mainSig: mainSig || '',
            settled: false,
        };
        return { coalesced: false, hadProg: false };
    }

    _syncBoundTokenGen() {
        if (this._boundToken && this._boundToken.epoch === (this._sourceEpoch || 0)) {
            this._boundToken.gen = this._trackGen || 0;
        }
    }

    _emitCoverDiag(fields) {
        const f = fields || {};
        if (this.coverQueryStats && (f.ev === 'query' || f.ev === 'refetch_skip' || f.ev === 'file')) {
            if (f.result === 'ok') this.coverQueryStats.ok++;
            else if (f.result === 'empty') this.coverQueryStats.empty++;
            else if (f.result === 'skipped') this.coverQueryStats.skipped++;
            if (f.rejectReason === 'stale_gen') this.coverQueryStats.staleGen++;
        }
        if (!_coverDiagProbe) return;
        const instKeys = Object.keys(this._mpInstances || {});
        const mpInsts = [];
        for (let i = 0; i < instKeys.length && i < 8; i++) mpInsts.push(diagInst(instKeys[i]));
        const meta = this.hmiMeta || this.mpMeta;
        const payload = {
            ev: String(f.ev || 'query').slice(0, 24),
            mpInsts,
            source: diagSource(f.source || this.source),
            ownerInst: diagInst(f.ownerInst !== undefined ? f.ownerInst : this._coverOwnerInst),
            rawShape: f.rawShape || diagRawShape(meta),
            sink: diagSink(f.sink),
            hasBuf: Boolean(f.hasBuf),
            bufLen: typeof f.bufLen === 'number' && isFinite(f.bufLen) ? Math.max(0, Math.round(f.bufLen)) : 0,
            magic: f.magic || 'none',
            totalSize: typeof f.totalSize === 'number' && isFinite(f.totalSize) ? Math.max(0, Math.round(f.totalSize)) : 0,
            offset: typeof f.offset === 'number' && isFinite(f.offset) ? Math.max(0, Math.round(f.offset)) : 0,
            scheme: f.scheme || 'none',
            stage: f.stage || 'none',
            result: f.result || 'pending',
            ms: typeof f.ms === 'number' && isFinite(f.ms) ? Math.max(0, Math.round(f.ms)) : 0,
            cacheHit: Boolean(f.cacheHit),
            rejectReason: f.rejectReason || 'none',
            coverRev: this.coverRev || 0,
            coverNull: !this.cover,
        };
        try { _coverDiagProbe(payload); } catch (e) { /* ignore probe error */ }
    }

    _findMpSub(inst) {
        if (!inst) return null;
        const list = this._mpSubs.length
            ? this._mpSubs
            : (this._mpSub ? [{ inst: 'CarPlayMedia', sub: this._mpSub }] : []);
        for (let i = 0; i < list.length; i++) {
            const e = list[i];
            if (e && e.inst === inst && e.sub && e.sub.proxy && typeof e.sub.proxy.getValue === 'function') {
                return e;
            }
        }
        return null;
    }

    _refetchKeyFor(inst, mode) {
        const instPart = inst || this._activeMpInst || 'hmi';
        return instPart + '#' + (this._trackGen || 0) + (mode === 'nometa' ? ':nometa' : '');
    }

    _hasRefetchCycleFor(inst) {
        const key = this._refetchKeyFor(inst, '');
        return this._refetchActiveKey === key || this._refetchDoneKey === key;
    }

    _cancelCoverTimers() {
        if (this._coverRefetchTimer) {
            clearTimeout(this._coverRefetchTimer);
            this._coverRefetchTimer = null;
        }
        if (this._coverRefetchTimer2) {
            clearTimeout(this._coverRefetchTimer2);
            this._coverRefetchTimer2 = null;
        }
        if (this._coverRefetchTimer3) {
            clearTimeout(this._coverRefetchTimer3);
            this._coverRefetchTimer3 = null;
        }
        if (this._coverRefetchTimer4) {
            clearTimeout(this._coverRefetchTimer4);
            this._coverRefetchTimer4 = null;
        }
        if (this._coverFileRetryTimer) {
            clearTimeout(this._coverFileRetryTimer);
            this._coverFileRetryTimer = null;
        }
        if (this._hmiEmptyRefetchTimer) {
            clearTimeout(this._hmiEmptyRefetchTimer);
            this._hmiEmptyRefetchTimer = null;
        }
    }

    _mpRawCoverBytes() {
        let total = 0;
        const keys = Object.keys(this._mpInstances);
        for (let i = 0; i < keys.length; i++) {
            const slot = this._mpInstances[keys[i]];
            if (slot && slot.meta && Buffer.isBuffer(slot.meta.coverBytes)) {
                total += slot.meta.coverBytes.length;
            }
        }
        return total;
    }

    _stashCoverThumb(meta, buf) {
        if (!meta || !Buffer.isBuffer(buf) || buf.length < 16 || buf.length > MAX_BYTES || !hasImageMagic(buf)) return false;
        const key = meta.coverKey || fnv1aHex(buf);
        meta.coverKey = key;
        if (this._cacheGet(key)) return true;
        const thumb = decodeCoverThumb(buf, COVER_SIDE);
        if (!thumb) return false;
        thumb.id = key;
        this._cachePut(key, thumb);
        return true;
    }

    _clearRawCoverForKey(key) {
        if (!key || !this._mpInstances) return;
        const keys = Object.keys(this._mpInstances);
        for (let i = 0; i < keys.length; i++) {
            const slot = this._mpInstances[keys[i]];
            if (slot && slot.meta && slot.meta.coverKey === key && slot.meta.coverBytes) {
                slot.meta.coverBytes = null;
            }
        }
    }

    _pruneMpRawCovers(preferInst, activeDecodeInst) {
        const keys = Object.keys(this._mpInstances);
        // 1. Drop raw bytes already backed by coverCache, or single-slot covers exceeding the global 1 MiB budget.
        for (let i = 0; i < keys.length; i++) {
            const slot = this._mpInstances[keys[i]];
            if (!slot || !slot.meta || !Buffer.isBuffer(slot.meta.coverBytes)) continue;
            const key = slot.meta.coverKey || fnv1aHex(slot.meta.coverBytes);
            slot.meta.coverKey = key;
            if (this._cacheGet(key)) {
                slot.meta.coverBytes = null;
                continue;
            }
            if (slot.meta.coverBytes.length > MAX_TOTAL_MP_RAW_COVER_BYTES) {
                if (!slot.meta.coverFile && slot.inst !== activeDecodeInst) {
                    this._stashCoverThumb(slot.meta, slot.meta.coverBytes);
                }
                slot.meta.coverBytes = null;
            }
        }
        let total = this._mpRawCoverBytes();
        if (total <= MAX_TOTAL_MP_RAW_COVER_BYTES) return;
        const candidates = [];
        for (let i = 0; i < keys.length; i++) {
            const slot = this._mpInstances[keys[i]];
            if (!slot || !slot.meta || !Buffer.isBuffer(slot.meta.coverBytes)) continue;
            candidates.push(slot);
        }
        // 2. Evict non-playing & non-preferred slots first; before releasing raw bytes without a coverFile,
        // stash a bounded 176x176 thumbnail (~121 KiB) in coverCache so bidirectional PLAYING resume never loses art.
        candidates.sort((a, b) => {
            const ap = a.playing === true ? 2 : (a.inst === preferInst ? 1 : 0);
            const bp = b.playing === true ? 2 : (b.inst === preferInst ? 1 : 0);
            if (ap !== bp) return ap - bp;
            return (a.metaAt || a.updatedAt || 0) - (b.metaAt || b.updatedAt || 0);
        });
        for (let i = 0; i < candidates.length && total > MAX_TOTAL_MP_RAW_COVER_BYTES; i++) {
            const slot = candidates[i];
            const raw = slot.meta.coverBytes;
            if (!raw) continue;
            if (!slot.meta.coverFile && slot.inst !== activeDecodeInst) {
                this._stashCoverThumb(slot.meta, raw);
            }
            total -= raw.length;
            slot.meta.coverBytes = null;
        }
    }

    _getMpSlot(instName) {
        const inst = instName || 'CarPlayMedia';
        let slot = this._mpInstances[inst];
        if (!slot) {
            slot = {
                inst,
                source: sourceLabelForInstance(inst),
                meta: null,
                metaAt: 0,
                time: null,
                timeAt: 0,
                playing: null,
                stateAt: 0,
                updatedAt: 0,
            };
            this._mpInstances[inst] = slot;
        }
        return slot;
    }

    _slotMatchesHmiSourceKind(slot) {
        const hk = this._hmiSourceKind || '';
        const src = String((slot && slot.source) || '').toUpperCase();
        if (!hk || !src) return null;
        if (/CARPLAY/.test(hk)) return src === 'CARPLAY';
        if (/^(BT|BLUETOOTH|A2DP)/.test(hk)) return src === 'BLUETOOTH';
        if (/^(USB|IPOD|MTP)/.test(hk)) return src === 'USB';
        if (/^(ANDROID|AAP|PROJECTED)/.test(hk)) return src === 'ANDROID AUTO';
        if (/^(FM|AM|DAB|TUNER|RADIO|HD_RADIO|FM_DAB|SDARS|SXM)/.test(hk)) return false;
        return null;
    }

    _pickActiveMp() {
        const keys = Object.keys(this._mpInstances);
        const hmiInfo = this._resolveHmiTrack();
        let best = null;
        for (let i = 0; i < keys.length; i++) {
            const e = this._mpInstances[keys[i]];
            if (!e) continue;
            if (!e.meta && !e.time && e.playing === null) continue;
            if (e.playing !== true && e.meta && /^(Android Auto|Apple CarPlay)$/i.test(e.meta.title) && !e.meta.artist) continue;
            if (!best) {
                best = e;
                continue;
            }
            const ePlay = e.playing === true ? 1 : 0;
            const bPlay = best.playing === true ? 1 : 0;
            if (ePlay !== bPlay) {
                if (ePlay > bPlay) best = e;
                continue;
            }
            if (ePlay === 1 && bPlay === 1) {
                if (this._hmiMenuAt > 0) {
                    const eKind = this._slotMatchesHmiSourceKind(e);
                    const bKind = this._slotMatchesHmiSourceKind(best);
                    if (eKind === true && bKind === false && (best.stateAt || 0) <= this._hmiMenuAt) {
                        best = e;
                        continue;
                    }
                    if (bKind === true && eKind === false && (e.stateAt || 0) <= this._hmiMenuAt) {
                        continue;
                    }
                }
                if (this._hmiMetaAt > 0 && hmiInfo.h) {
                    const eMatch = Boolean(e.meta && this._mpMatchesHmiTrack(e.meta, false, hmiInfo));
                    const bMatch = Boolean(best.meta && this._mpMatchesHmiTrack(best.meta, false, hmiInfo));
                    if (eMatch && !bMatch && Math.max(best.stateAt || 0, best.metaAt || 0) <= this._hmiMetaAt) {
                        best = e;
                        continue;
                    }
                    if (bMatch && !eMatch && Math.max(e.stateAt || 0, e.metaAt || 0) <= this._hmiMetaAt) {
                        continue;
                    }
                }
            }
            const eHasMeta = e.meta && e.meta.title ? 1 : 0;
            const bHasMeta = best.meta && best.meta.title ? 1 : 0;
            if (eHasMeta !== bHasMeta && !(ePlay && e.time && !best.time)) {
                if (eHasMeta > bHasMeta) best = e;
                continue;
            }
            if (e.updatedAt !== best.updatedAt) {
                if (e.updatedAt > best.updatedAt) best = e;
                continue;
            }
            if (e.inst === 'CarPlayMedia' && best.inst !== 'CarPlayMedia') best = e;
        }
        return best;
    }

    _hasTrustedActiveMpOwner() {
        const slot = this._pickActiveMp();
        if (!slot || slot.playing !== true || !slot.meta) return false;
        if (!slot.meta.coverFile && !slot.meta.coverKey) return false;
        const hk = this._hmiSourceKind || '';
        const src = String(slot.source || '').toUpperCase();
        if (hk) {
            // Do not trust a lagging CarPlay/BT MP slot when HMI menu explicitly selected a different source.
            if (/CARPLAY/.test(hk) && src !== 'CARPLAY') return false;
            if (/^(BT|BLUETOOTH|A2DP)/.test(hk) && src !== 'BLUETOOTH') return false;
            if (/^(USB|IPOD|MTP)/.test(hk) && src !== 'USB') return false;
            if (/^(ANDROID|AAP|PROJECTED)/.test(hk) && src !== 'ANDROID AUTO') return false;
            if (/^(FM|AM|DAB|TUNER|RADIO|HD_RADIO|FM_DAB|SDARS|SXM)/.test(hk)) return false;
        }
        return true;
    }

    _markTrackChanged(reason) {
        if (this.trackGenReasons) {
            const rk = (reason && Object.prototype.hasOwnProperty.call(this.trackGenReasons, reason)) ? reason : 'other';
            this.trackGenReasons[rk]++;
        }
        const wallNow = Date.now();
        const coverJustArrived = (reason === 'track_id' || (reason === 'mp_meta' && Boolean(this._coverOwnerInst))) ? false : Boolean(
            this.cover &&
            this._coverUpdatedAt > 0 &&
            (wallNow - this._coverUpdatedAt) <= 1200 &&
            (this._coverUpdatedAt >= this._lastTrackChangeAt ||
                (!this._coverPending && (wallNow - this._lastTrackChangeAt) <= 1200))
        );
        this._lastTrackChangeAt = wallNow;
        this._trackGen = (this._trackGen || 0) + 1;
        this._clearStaleCoverGuard();
        this._sleepResumeGuard = null;
        this._sleepDeferredCover = null;
        if (this.cover && this.cover.id && !this._coverPending) {
            this._prevCoverIdBeforeTrackChange = this.cover.id;
        }
        this._coverPending = !coverJustArrived;
        if (this._hmiDriftState) { this._hmiDriftState.count = 0; this._hmiDriftState.lastAt = 0; }
        if (this._emptyCoverLock && this._emptyCoverLock.identKey !== this._computeAuthoritativeTrackIdentity('')) {
            this._clearEmptyCoverLock();
        }
        if (this._coverPending && this.cover && this._lastEmptyCoverAt > 0 &&
            (wallNow - this._lastEmptyCoverAt) <= 1500 &&
            this._coverUpdatedAt < this._lastEmptyCoverAt && !this._coverClearAt) {
            this._coverClearAt = wallNow + 5000;
        }
    }

    _resolveHmiTrack() {
        const h = this.hmiMeta;
        const hArtistNorm = h ? (h.firstType === 'ARTIST' ? h.title : h.artist) : '';
        const hNeedsMainTitle = Boolean(h && !h.explicitTitle && (h.firstType === 'ARTIST' || h.firstType === 'ALBUM' || !h.title));
        let mainTitleCand = '';
        let hmiMainMatchesH = false;
        if (hNeedsMainTitle && this.hmiMain) {
            const cands = [this.hmiMain.l1, this.hmiMain.l2, this.hmiMain.l3];
            hmiMainMatchesH = Boolean(
                cands.some((c) => c && (
                    (hArtistNorm && c === hArtistNorm) ||
                    (h.artist && c === h.artist) ||
                    (h.album && c === h.album)
                ))
            );
            if (hmiMainMatchesH) {
                for (let i = 0; i < cands.length; i++) {
                    const c = cands[i];
                    if (!c || isNoSourcePlaceholder(c)) continue;
                    if (c === hArtistNorm || c === h.artist || c === h.album) continue;
                    mainTitleCand = c;
                    break;
                }
            }
        }
        const hmiTitle = (h && h.explicitTitle) ? h.title
            : (mainTitleCand || (h && this.hmiMainThird && hmiMainMatchesH && h.firstType === 'ARTIST' && this.hmiMainThird !== h.album ? this.hmiMainThird : ''));
        return { h, hArtistNorm, hNeedsMainTitle, hmiMainMatchesH, mainTitleCand, hmiTitle };
    }

    _mpMatchesHmiTrack(mpMeta, isPlaying, hmiInfo) {
        const info = hmiInfo || this._resolveHmiTrack();
        const h = info.h;
        if (!h) return true;
        if (isPlaying) return true;
        if (!mpMeta) return false;
        if (info.hmiTitle) {
            if (mpMeta.explicitTitle && mpMeta.title && mpMeta.title !== info.hmiTitle) return false;
            if (mpMeta.title !== info.hmiTitle) return false;
            const hArt = info.hArtistNorm || h.artist || '';
            if (hArt && mpMeta.artist && mpMeta.artist !== hArt) return false;
            return true;
        }
        return Boolean(
            mpMeta.title === h.title ||
            mpMeta.artist === h.title ||
            mpMeta.artist === h.artist ||
            (info.hArtistNorm && mpMeta.artist === info.hArtistNorm) ||
            (h.artist && mpMeta.album === h.artist) ||
            (h.album && mpMeta.album === h.album)
        );
    }

    _commitCoverThumb(thumb, opts) {
        if (!thumb || this._stopped || this._vehicleSleeping) {
            return { ok: false, reason: this._vehicleSleeping ? 'vehicle_sleep' : 'stale_gen' };
        }
        const o = opts || {};
        const owner = o.owner || '';
        const key = o.key || thumb.id || '';
        const changed = this.cover !== thumb || this._coverOwnerInst !== owner;
        this.cover = thumb;
        this._coverOwnerInst = owner;
        if (owner && key && this._mpInstances && this._mpInstances[owner] && this._mpInstances[owner].meta) {
            const curMeta = this._mpInstances[owner].meta;
            if (!o.slotMeta || curMeta === o.slotMeta || (o.expectedCoverFile && curMeta.coverFile === o.expectedCoverFile)) {
                curMeta.coverKey = key;
            }
        }
        this._coverClearAt = 0;
        this._coverPending = false;
        this._prevCoverIdBeforeTrackChange = '';
        this._clearStaleCoverGuard();
        this._clearEmptyCoverLock();
        if (this._refetchCycle) this._refetchCycle.gotCover = true;
        this._cancelCoverTimers();
        this._coverUpdatedAt = typeof o.now === 'number' ? o.now : Date.now();
        const fw = this._coverFileWatch;
        if (fw && fw.inst === owner && fw.oldKey && key !== fw.oldKey) {
            this._clearCoverFileWatch();
        }
        if (changed || o.forceRev) {
            this.coverRev++;
            this._notifyMediaChange('cover');
        }
        return { ok: true, changed };
    }

    _canMpOwnCover(inst, parsedMeta) {
        if (!inst) return true;
        const slot = this._mpInstances && this._mpInstances[inst];
        const isPlaying = Boolean(slot && slot.playing === true);
        const hmiInfo = this._resolveHmiTrack();
        if (!hmiInfo.h || isPlaying) return true;
        const meta = parsedMeta || (slot && slot.meta);
        if (!meta) return false;
        return this._mpMatchesHmiTrack(meta, false, hmiInfo);
    }

    _applyCoverBytes(_hintKey, buf, syncDecode, ownerInst, doneCb, immediateAsync, expectedCoverFile, expectedSourceEpoch) {
        if (!buf || buf.length < 16 || buf.length > MAX_BYTES || !hasImageMagic(buf)) {
            if (typeof doneCb === 'function') doneCb(false);
            return false;
        }
        const owner = ownerInst || '';
        const reqGen = this._trackGen || 0;
        const curSourceEpoch = (typeof expectedSourceEpoch === 'number') ? expectedSourceEpoch : (this._sourceEpoch || 0);
        if (!owner && curSourceEpoch !== (this._sourceEpoch || 0)) {
            if (typeof doneCb === 'function') doneCb(false, 'stale_gen');
            return false;
        }
        if (owner && !this._canMpOwnCover(owner, null)) {
            if (typeof doneCb === 'function') doneCb(false);
            return false;
        }
        if (this._stopped) {
            if (typeof doneCb === 'function') doneCb(false, 'stale_gen');
            return false;
        }
        if (this._vehicleSleeping) {
            // Do NOT commit from cache or launch new decodes while sleeping; retain only the single latest
            // inline cover buffer so waking on the same track restores the right image without new pushes.
            this._sleepDeferredCover = {
                epoch: this._sourceEpoch || 0,
                gen: this._trackGen || 0,
                owner,
                hintKey: _hintKey || '',
                buf: Buffer.from(buf),
                expectedCoverFile: expectedCoverFile || '',
            };
            if (typeof doneCb === 'function') doneCb(false, 'vehicle_sleep');
            return false;
        }
        // Key by FNV-1a byte hash + length so Int64 coverArtId objects or reused IDs NEVER collide!
        const key = fnv1aHex(buf);
        // Coalesce duplicate in-flight async requests for the same owner/source epoch/key so
        // rapid HMI CoverArt repeats do not cancel and starve the single-threaded native decoder.
        if (!syncDecode) {
            const expFile = expectedCoverFile || '';
            const matchJob = (j) => Boolean(
                j && !j.cancelled && j.key === key && j.owner === owner &&
                (owner ? (j.reqGen === reqGen || (expFile && j.expectedCoverFile === expFile)) : (j.sourceEpoch === curSourceEpoch))
            );
            if (matchJob(this._activeDecode)) {
                if (typeof doneCb === 'function' && this._activeDecode.doneCbs.length < 12) {
                    this._activeDecode.doneCbs.push(doneCb);
                }
                this.coverDecodeStats.coalesced++;
                return true;
            }
            if (matchJob(this._nextDecode)) {
                if (typeof doneCb === 'function' && this._nextDecode.doneCbs.length < 12) {
                    this._nextDecode.doneCbs.push(doneCb);
                }
                this.coverDecodeStats.coalesced++;
                return true;
            }
        }
        const cached = this._cacheGet(key);
        const sg = this._staleCoverGuard;
        const matchesGuardStale = Boolean(
            expectedCoverFile && sg &&
            sg.epoch === (this._sourceEpoch || 0) &&
            sg.gen === (this._trackGen || 0) &&
            sg.inst === owner &&
            sg.filePath === expectedCoverFile &&
            sg.oldKey && key === sg.oldKey
        );
        if (expectedCoverFile && cached && cached === this.cover && this._coverPending &&
            this._prevCoverIdBeforeTrackChange && key === this._prevCoverIdBeforeTrackChange) {
            // Reused coverFile on disk still holds the previous track's unchanged bytes:
            // keep _coverPending active during the bounded wait window; after >=7s with no in-flight query,
            // transition to the low-rate late-arrival stat guard instead of polling on every lyric tick.
            const wallNow = Date.now();
            const hasActiveQ = Boolean(this._refetchCycle && this._refetchCycle.activeQueries > 0);
            if (this._lastTrackChangeAt > 0 && (wallNow - this._lastTrackChangeAt) >= 7000 && !hasActiveQ) {
                this._enterStaleCoverGuard(owner, wallNow, expectedCoverFile);
            }
            if (typeof doneCb === 'function') doneCb(false, 'unchanged_stale');
            return false;
        }
        if (matchesGuardStale && cached && cached === this.cover) {
            // Low-rate guard read hit the still-unchanged old cover bytes:
            // do NOT clear _staleCoverGuard — keep watching for a later overwrite.
            if (typeof doneCb === 'function') doneCb(false, 'unchanged_stale');
            return false;
        }
        this._flushAndCancelPendingDecode(owner);
        if (cached) {
            this._decodeSeq++;
            this._clearNextDecode('stale_gen');
            this._cancelActiveDecode('stale_gen');
            const res = this._commitCoverThumb(cached, { key, owner });
            if (typeof doneCb === 'function') doneCb(res.ok, res.reason);
            return res.ok;
        }
        const seq = ++this._decodeSeq;
        const reqSleepEpoch = this._sleepEpoch || 0;
        if (syncDecode) {
            this._clearNextDecode('stale_gen');
            this._cancelActiveDecode('stale_gen');
        }
        const slotMeta = owner && this._mpInstances && this._mpInstances[owner] ? this._mpInstances[owner].meta : null;
        const trackSig = slotMeta ? (slotMeta.coverTrackSig || ((slotMeta.title || '') + '|' + (slotMeta.artist || ''))) : '';
        const commitThumb = (thumb) => {
            if (this._pendingDecode && this._pendingDecode.seq === seq) {
                this._pendingDecode = null;
            }
            if (this._stopped || this._vehicleSleeping || reqSleepEpoch !== (this._sleepEpoch || 0) || seq !== this._decodeSeq) return false;
            if (owner) {
                const curSlotMeta = this._mpInstances && this._mpInstances[owner] ? this._mpInstances[owner].meta : null;
                const sameOwnedMeta = Boolean(
                    curSlotMeta && (
                        (expectedCoverFile && curSlotMeta.coverFile === expectedCoverFile) ||
                        (curSlotMeta.coverKey && curSlotMeta.coverKey === key)
                    )
                );
                if ((!sameOwnedMeta && reqGen !== (this._trackGen || 0)) || !this._canMpOwnCover(owner, null)) return false;
            } else if (curSourceEpoch !== (this._sourceEpoch || 0)) {
                return false;
            }
            if (!thumb) return false;
            const sgCommit = this._staleCoverGuard;
            if (expectedCoverFile && sgCommit &&
                sgCommit.epoch === (this._sourceEpoch || 0) &&
                sgCommit.gen === (this._trackGen || 0) &&
                sgCommit.inst === owner &&
                sgCommit.filePath === expectedCoverFile &&
                sgCommit.oldKey && key === sgCommit.oldKey &&
                this.cover && this.cover.id === key) {
                // Re-decoded old cover bytes (after LRU eviction) during stale-cover guard: keep guard armed.
                return false;
            }
            thumb.id = key;
            this._cachePut(key, thumb);
            this._clearRawCoverForKey(key);
            const res = this._commitCoverThumb(thumb, {
                key, owner, slotMeta, expectedCoverFile, forceRev: true,
            });
            return res.ok;
        };
        if (syncDecode) {
            const ok = commitThumb(decodeCoverThumb(buf, COVER_SIDE));
            if (typeof doneCb === 'function') doneCb(ok);
            return ok;
        }
        const job = {
            seq,
            owner,
            key,
            reqGen,
            sourceEpoch: curSourceEpoch,
            expectedCoverFile: expectedCoverFile || '',
            buf,
            handle: null,
            payloadSent: false,
            cancelled: false,
            startedAt: 0,
            deadlineAt: 0,
            doneCbs: typeof doneCb === 'function' ? [doneCb] : [],
            commitThumb,
        };
        this._pendingDecode = owner ? { inst: owner, key, trackSig, buf, seq } : null;
        const scheduleJob = () => {
            this._decodeTimer = null;
            if (!this._isDecodeJobCurrent(job)) {
                if (this._pendingDecode && this._pendingDecode.seq === seq) this._pendingDecode = null;
                this.coverDecodeStats.staleSkipped++;
                this._notifyDoneCbs(job.doneCbs, false, 'stale_gen');
                return;
            }
            if (this._activeDecode) {
                this._clearNextDecode('stale_gen');
                this._nextDecode = job;
                this._cancelActiveDecode('stale_gen', false);
                // If _activeDecode was NOT payloadSent, cancel settled it synchronously and cleared it.
                if (!this._activeDecode) {
                    this._flushNextDecodeSoon(0);
                }
                return;
            }
            this._clearNextDecode('stale_gen');
            this._launchDecodeJob(job);
        };
        if (immediateAsync) {
            scheduleJob();
            return true;
        }
        this._decodeTimer = setTimeout(scheduleJob, 60);
        if (this._decodeTimer && typeof this._decodeTimer.unref === 'function') this._decodeTimer.unref();
        return true;
    }

    _scheduleCoverRefetch(opts) {
        if (this._stopped || this._vehicleSleeping) return;
        const o = (opts && typeof opts === 'object') ? opts : {};
        const mode = o.mode === 'nometa' ? 'nometa' : '';
        const targetInst = o.inst || this._activeMpInst || '';
        const key = this._refetchKeyFor(targetInst, mode);
        const identKey = this._computeAuthoritativeTrackIdentity(targetInst);
        if (!o.force && mode !== 'nometa') {
            if (this._emptyCoverLock && this._emptyCoverLock.identKey === identKey) {
                if (this.coverQueryStats) this.coverQueryStats.emptyLockHits++;
                this._emitCoverDiag({
                    ev: 'refetch_skip',
                    ownerInst: targetInst,
                    stage: 'none',
                    result: 'skipped',
                    rejectReason: 'empty_locked',
                });
                return;
            }
            if (this._refetchCooldown && this._refetchCooldown.identKey === identKey && Date.now() < this._refetchCooldown.untilMs) {
                this._emitCoverDiag({
                    ev: 'refetch_skip',
                    ownerInst: targetInst,
                    stage: 'none',
                    result: 'skipped',
                    rejectReason: 'cooldown',
                });
                return;
            }
            if (this._failedRefetchCycles && this._failedRefetchCycles.identKey === identKey && this._failedRefetchCycles.count >= 3) {
                this._emitCoverDiag({
                    ev: 'refetch_skip',
                    ownerInst: targetInst,
                    stage: 'none',
                    result: 'skipped',
                    rejectReason: 'max_retries',
                });
                return;
            }
        }
        if (!o.force && (this._refetchActiveKey === key || this._refetchDoneKey === key)) {
            this._emitCoverDiag({
                ev: 'refetch_skip',
                ownerInst: targetInst,
                stage: mode === 'nometa' ? 'nometa' : 'none',
                result: 'skipped',
                rejectReason: this._refetchDoneKey === key ? 'cycle_done' : 'inflight',
            });
            return;
        }
        if (mode !== 'nometa' && (this._pendingDecode || this._activeDecode || this._decodeTimer || this._coverFileInFlight)) {
            this._emitCoverDiag({
                ev: 'refetch_skip',
                ownerInst: targetInst,
                stage: 'none',
                result: 'skipped',
                rejectReason: 'inflight',
            });
            return;
        }
        this._cancelCoverTimers();
        this._refetchActiveKey = key;
        this._refetchDoneKey = '';
        const cycle = (mode === 'nometa') ? null : {
            id: ++this._querySeq,
            identKey,
            targetInst,
            gen: this._trackGen || 0,
            epoch: this._sourceEpoch || 0,
            completedEmptyStages: 0,
            staleStages: 0,
            incompleteStages: 0,
            lastStageOutcome: '',
            activeQueries: 0,
            finalFired: false,
            gotCover: false,
        };
        if (cycle) this._refetchCycle = cycle;
        const changedAt = Date.now();
        const scheduleStage = (delayMs, stageName, isFinal) => {
            const timer = setTimeout(() => {
                if (this._stopped || this._refetchActiveKey !== key) return;
                if (mode === 'nometa') {
                    const curSlot = this._mpInstances && this._mpInstances[targetInst];
                    if (curSlot && curSlot.meta) {
                        this._cancelCoverTimers();
                        this._refetchActiveKey = '';
                        this._refetchDoneKey = key;
                        return;
                    }
                    if (isFinal) {
                        this._refetchActiveKey = '';
                        this._refetchDoneKey = key;
                    }
                    this._queryCoverArtNow('nometa', targetInst, null);
                    return;
                }
                if (this.cover && this._coverUpdatedAt >= changedAt) {
                    this._cancelCoverTimers();
                    this._refetchActiveKey = '';
                    this._refetchDoneKey = key;
                    if (cycle) cycle.gotCover = true;
                    return;
                }
                if (isFinal) {
                    this._refetchActiveKey = '';
                    this._refetchDoneKey = key;
                    if (cycle) cycle.finalFired = true;
                }
                if (this._pendingDecode || this._activeDecode || this._decodeTimer || this._coverFileInFlight) {
                    this._emitCoverDiag({
                        ev: 'refetch_skip',
                        ownerInst: targetInst,
                        stage: stageName,
                        result: 'skipped',
                        rejectReason: 'inflight',
                    });
                    if (cycle) {
                        cycle.incompleteStages++;
                        cycle.lastStageOutcome = 'incomplete';
                        this._finishRefetchCycleCheck(cycle);
                    }
                    return;
                }
                if (this._coverPending || !this.cover) {
                    this._queryCoverArtNow(stageName, '', cycle);
                } else if (cycle && isFinal) {
                    this._finishRefetchCycleCheck(cycle);
                }
            }, delayMs);
            if (timer && typeof timer.unref === 'function') timer.unref();
            return timer;
        };
        this._coverRefetchTimer = scheduleStage(450, 's1_450', false);
        // Second stage for slower Bluetooth AVRCP BIP / USB / Android Auto album-art transfers
        this._coverRefetchTimer2 = scheduleStage(1800, 's2_1800', false);
        // Third stage for slow Bluetooth AVRCP BIP / Android Auto cover deliveries (2-3s)
        this._coverRefetchTimer3 = scheduleStage(3200, 's3_3200', false);
        // Fourth stage for slow Bluetooth AVRCP BIP / Android Auto cover transfers (5s)
        this._coverRefetchTimer4 = scheduleStage(5000, 's4_5000', true);
    }

    _queryCoverArtNow(stage, nometaInst, cycleRef) {
        if (this._stopped || this._vehicleSleeping) return;
        const reqGen = this._trackGen || 0;
        const reqSleepEpoch = this._sleepEpoch || 0;
        const stageName = stage || 'manual';
        const cyc = cycleRef || null;
        if (stageName === 'nometa') {
            const entry = this._findMpSub(nometaInst);
            const mpx = entry && entry.sub && entry.sub.proxy;
            if (!mpx) {
                this._emitCoverDiag({ ev: 'query', ownerInst: nometaInst, stage: 'nometa', result: 'skipped', rejectReason: 'no_proxy' });
                return;
            }
            const reqInst = entry.inst;
            if (this._mpQueryInFlight[reqInst]) {
                this._emitCoverDiag({ ev: 'query', ownerInst: reqInst, stage: 'nometa', result: 'skipped', rejectReason: 'inflight' });
                return;
            }
            this._mpQueryInFlight[reqInst] = true;
            if (this.rpcStats) this.rpcStats.mpNometa++;
            const t0 = Date.now();
            mpx.getValue('currentItemMetadata', 2500).then((v) => {
                this._mpQueryInFlight[reqInst] = false;
                const ms = Date.now() - t0;
                if (this._stopped || this._vehicleSleeping || reqSleepEpoch !== (this._sleepEpoch || 0) || reqGen !== (this._trackGen || 0)) {
                    this._emitCoverDiag({ ev: 'query', ownerInst: reqInst, stage: 'nometa', result: 'rejected', rejectReason: 'stale_gen', ms });
                    return;
                }
                const curActive = this._pickActiveMp();
                if (curActive && curActive.inst !== reqInst) {
                    this._emitCoverDiag({ ev: 'query', ownerInst: reqInst, stage: 'nometa', result: 'rejected', rejectReason: 'foreign_owner', ms });
                    return;
                }
                if (!v) {
                    this._emitCoverDiag({ ev: 'query', ownerInst: reqInst, stage: 'nometa', result: 'empty', rejectReason: 'no_buf', ms });
                    return;
                }
                const parsed = parseMediaPlayerMetadata(v);
                this._emitCoverDiag({
                    ev: 'query',
                    ownerInst: reqInst,
                    rawShape: diagRawShape(parsed),
                    hasBuf: Boolean(parsed && parsed.coverBytes && parsed.coverBytes.length > 0),
                    bufLen: parsed && parsed.coverBytes ? parsed.coverBytes.length : 0,
                    magic: parsed && parsed.coverBytes ? diagMagic(parsed.coverBytes) : 'none',
                    scheme: parsed && parsed.coverFile ? diagScheme(parsed.coverFile) : 'none',
                    stage: 'nometa',
                    result: parsed ? 'ok' : 'empty',
                    ms,
                });
                if (parsed) this.feedMediaPlayerMetadata(v, Date.now(), reqInst);
            }).catch(() => {
                this._mpQueryInFlight[reqInst] = false;
                this._emitCoverDiag({ ev: 'query', ownerInst: reqInst, stage: 'nometa', result: 'err', ms: Date.now() - t0 });
            });
            return;
        }
        const stageState = cyc ? { pending: 0, anyOk: false, anyIncomplete: false, anyStale: false, channelsCompletedEmpty: 0, settled: false } : null;
        const settleStageChannel = (outcome) => {
            if (!cyc || !stageState || stageState.settled) return;
            if (outcome === 'ok') stageState.anyOk = true;
            else if (outcome === 'empty') stageState.channelsCompletedEmpty++;
            else if (outcome === 'stale') stageState.anyStale = true;
            else stageState.anyIncomplete = true;
            stageState.pending--;
            cyc.activeQueries = Math.max(0, cyc.activeQueries - 1);
            if (stageState.pending <= 0) {
                stageState.settled = true;
                if (stageState.anyOk) {
                    cyc.gotCover = true;
                    cyc.lastStageOutcome = 'ok';
                } else if (stageState.anyStale && !stageState.anyIncomplete) {
                    cyc.staleStages = (cyc.staleStages || 0) + 1;
                    cyc.lastStageOutcome = 'stale';
                } else if (!stageState.anyIncomplete && stageState.channelsCompletedEmpty > 0) {
                    cyc.completedEmptyStages++;
                    cyc.lastStageOutcome = 'empty';
                } else {
                    cyc.incompleteStages++;
                    cyc.lastStageOutcome = 'incomplete';
                }
                this._finishRefetchCycleCheck(cyc);
            }
        };
        const px = this._hmiSub && this._hmiSub.proxy;
        if (px && typeof px.getValue === 'function') {
            if (this._hmiQueryInFlight) {
                if (stageState) stageState.anyIncomplete = true;
            } else {
                this._hmiQueryInFlight = true;
                if (this.rpcStats) this.rpcStats.hmiCoverArt++;
                if (stageState) { stageState.pending++; cyc.activeQueries++; }
                const reqSourceEpoch = this._sourceEpoch || 0;
                const h0 = Date.now();
                px.getValue('coverArt', 2500).then((v) => {
                    this._hmiQueryInFlight = false;
                    const ms = Date.now() - h0;
                    if (this._stopped || this._vehicleSleeping || reqSleepEpoch !== (this._sleepEpoch || 0) || reqGen !== (this._trackGen || 0) || reqSourceEpoch !== (this._sourceEpoch || 0)) {
                        this._emitCoverDiag({ ev: 'query', ownerInst: '', stage: stageName, result: 'rejected', rejectReason: 'stale_gen', ms });
                        if (!this._vehicleSleeping && reqSleepEpoch === (this._sleepEpoch || 0)) settleStageChannel('incomplete');
                        return;
                    }
                    if (!v) {
                        this._emitCoverDiag({ ev: 'query', ownerInst: '', stage: stageName, result: 'empty', rejectReason: 'no_buf', ms });
                        settleStageChannel('empty');
                        return;
                    }
                    const ok = this.feedHmiCoverArt(v, false, true);
                    if (ok && this._boundToken && this._boundToken.epoch === reqSourceEpoch && this._boundToken.gen === reqGen) {
                        this._boundToken.settled = true;
                    }
                    this._emitCoverDiag({ ev: 'query', ownerInst: '', stage: stageName, result: ok ? 'ok' : 'empty', ms });
                    settleStageChannel(ok ? 'ok' : 'empty');
                }).catch(() => {
                    this._hmiQueryInFlight = false;
                    this._emitCoverDiag({ ev: 'query', ownerInst: '', stage: stageName, result: 'err', ms: Date.now() - h0 });
                    settleStageChannel('incomplete');
                });
            }
        }
        if (!this.cover || this._coverPending) {
            const activeSlot = this._pickActiveMp();
            const entry = activeSlot && this._canMpOwnCover(activeSlot.inst, activeSlot.meta) &&
                this._findMpSub(activeSlot.inst);
            const mpx = entry && entry.sub && entry.sub.proxy;
            if (mpx && typeof mpx.getValue === 'function') {
                if (this._mpQueryInFlight[entry.inst]) {
                    if (stageState) stageState.anyIncomplete = true;
                } else {
                    const reqInst = entry.inst;
                    this._mpQueryInFlight[reqInst] = true;
                    if (this.rpcStats) this.rpcStats.mpMetadata++;
                    if (stageState) { stageState.pending++; cyc.activeQueries++; }
                    const m0 = Date.now();
                    mpx.getValue('currentItemMetadata', 2500).then((v) => {
                        this._mpQueryInFlight[reqInst] = false;
                        const ms = Date.now() - m0;
                        if (this._stopped || this._vehicleSleeping || reqSleepEpoch !== (this._sleepEpoch || 0) || reqGen !== (this._trackGen || 0) || (this.cover && !this._coverPending) || !v) {
                            this._emitCoverDiag({
                                ev: 'query', ownerInst: reqInst, stage: stageName,
                                result: !v ? 'empty' : 'rejected',
                                rejectReason: !v ? 'no_buf' : (reqGen !== (this._trackGen || 0) ? 'stale_gen' : 'none'),
                                ms,
                            });
                            if (!this._vehicleSleeping && reqSleepEpoch === (this._sleepEpoch || 0)) {
                                settleStageChannel(!v ? 'empty' : ((this.cover && !this._coverPending) ? 'ok' : 'incomplete'));
                            }
                            return;
                        }
                        const parsed = parseMediaPlayerMetadata(v);
                        if (!parsed) { settleStageChannel('empty'); return; }
                        const curActive = this._pickActiveMp();
                        if (curActive && curActive.inst !== reqInst) { settleStageChannel('incomplete'); return; }
                        if (!this._canMpOwnCover(reqInst, parsed)) {
                            this._emitCoverDiag({ ev: 'query', ownerInst: reqInst, stage: stageName, result: 'rejected', rejectReason: 'foreign_owner', ms });
                            settleStageChannel('incomplete');
                            return;
                        }
                        const curSlot = this._mpInstances && this._mpInstances[reqInst];
                        const curMeta = curSlot && curSlot.meta;
                        const h = this.hmiMeta;
                        const hArt = h ? (h.firstType === 'ARTIST' ? h.title : h.artist) : '';
                        if (!curMeta && !h) { settleStageChannel('incomplete'); return; }
                        let matchesCur = false;
                        if (curMeta) {
                            if (curMeta.title && parsed.title && parsed.title !== curMeta.title) { settleStageChannel('incomplete'); return; }
                            if (curMeta.artist && parsed.artist && parsed.artist !== curMeta.artist) { settleStageChannel('incomplete'); return; }
                            matchesCur = Boolean(
                                (curMeta.title && parsed.title === curMeta.title) ||
                                (!curMeta.title && curMeta.artist && parsed.artist === curMeta.artist)
                            );
                        } else if (h) {
                            if (h.explicitTitle && parsed.title && parsed.title !== h.title) { settleStageChannel('incomplete'); return; }
                            matchesCur = Boolean(
                                (h.explicitTitle && parsed.title === h.title) ||
                                (!h.explicitTitle && hArt && parsed.artist === hArt && (!h.album || !parsed.album || parsed.album === h.album))
                            );
                        }
                        if (!matchesCur) { settleStageChannel('incomplete'); return; }
                        if (parsed.coverBytes && hasImageMagic(parsed.coverBytes)) {
                            this._emitCoverDiag({
                                ev: 'query', ownerInst: reqInst, rawShape: diagRawShape(parsed),
                                hasBuf: true, bufLen: parsed.coverBytes.length, magic: diagMagic(parsed.coverBytes),
                                stage: stageName, result: 'ok', ms,
                            });
                            this._applyCoverBytes('mp:' + reqInst, parsed.coverBytes, false, reqInst);
                            settleStageChannel('ok');
                        } else if (parsed.coverFile) {
                            this._emitCoverDiag({
                                ev: 'query', ownerInst: reqInst, rawShape: diagRawShape(parsed),
                                scheme: diagScheme(parsed.coverFile), stage: stageName, result: 'ok', ms,
                            });
                            this._loadCoverFile(parsed.coverFile, false, reqInst, (ok, reason) => {
                                settleStageChannel(ok ? 'ok' : (reason === 'unchanged_stale' ? 'stale' : 'incomplete'));
                            });
                        } else {
                            this._emitCoverDiag({
                                ev: 'query', ownerInst: reqInst, rawShape: diagRawShape(parsed),
                                stage: stageName, result: 'empty', rejectReason: 'no_buf', ms,
                            });
                            settleStageChannel('empty');
                        }
                    }).catch(() => {
                        this._mpQueryInFlight[reqInst] = false;
                        this._emitCoverDiag({ ev: 'query', ownerInst: reqInst, stage: stageName, result: 'err', ms: Date.now() - m0 });
                        settleStageChannel('incomplete');
                    });
                }
            }
        }
        if (cyc && stageState && stageState.pending === 0) {
            cyc.incompleteStages++;
            cyc.lastStageOutcome = 'incomplete';
            this._finishRefetchCycleCheck(cyc);
        }
    }

    refresh() {
        if (this._stopped || this._vehicleSleeping) return;
        const myBatchId = ++this._refreshBatchSeq;
        const reqSleepEpoch = this._sleepEpoch || 0;
        const batch = {
            epoch: this._sourceEpoch || 0,
            gen: this._trackGen || 0,
            metaGen: -1,
            mainGen: -1,
            metaDone: false,
            metaTrackId: null,
            pendingCover: null,
            pendingCoverTid: null,
        };
        const isBatchAlive = () => (
            !this._stopped &&
            !this._vehicleSleeping &&
            reqSleepEpoch === (this._sleepEpoch || 0) &&
            myBatchId === this._refreshBatchSeq &&
            batch.epoch === (this._sourceEpoch || 0)
        );
        const isAllowedGen = (g) => (
            g === batch.gen ||
            (batch.metaGen >= 0 && g === batch.metaGen) ||
            (batch.mainGen >= 0 && g === batch.mainGen)
        );
        const px = this._hmiSub && this._hmiSub.proxy;
        if (px && typeof px.getValue === 'function') {
            px.getValue('playerMetadata', 2500).then((v) => {
                if (!isBatchAlive()) return;
                if (!v) {
                    batch.metaDone = true;
                    batch.pendingCover = null;
                    batch.pendingCoverTid = null;
                    return;
                }
                // Allow either unchanged initial gen or this batch's own mainMenuMetadata gen;
                // still strictly reject if an external track change advanced _trackGen.
                const curGen = this._trackGen || 0;
                if (curGen !== batch.gen && !(batch.mainGen >= 0 && curGen === batch.mainGen)) return;
                this.feedHmiMetadata(v, Date.now());
                batch.metaDone = true;
                if (!isBatchAlive()) {
                    batch.pendingCover = null;
                    batch.pendingCoverTid = null;
                    return;
                }
                batch.metaGen = this._trackGen || 0;
                const tid = this.hmiMeta ? this.hmiMeta.trackId : null;
                batch.metaTrackId = this._isReliableTrackId(tid) ? tid : null;
                const pc = batch.pendingCover;
                const pTid = batch.pendingCoverTid;
                batch.pendingCover = null;
                batch.pendingCoverTid = null;
                if (pc && batch.metaTrackId !== null && pTid === batch.metaTrackId) {
                    this.feedHmiCoverArt(pc, false, true);
                }
            }).catch(() => {
                batch.metaDone = true;
                batch.pendingCover = null;
                batch.pendingCoverTid = null;
            });
            px.getValue('mainMenuMetadata', 2500).then((v) => {
                if (!isBatchAlive() || !v) return;
                const beforeGen = this._trackGen || 0;
                if (!isAllowedGen(beforeGen)) return;
                this.feedHmiMainMenuMetadata(v);
                const afterGen = this._trackGen || 0;
                if (afterGen === beforeGen + 1 && isBatchAlive()) {
                    batch.mainGen = afterGen;
                }
            }).catch(() => {});
            px.getValue('coverArt', 2500).then((v) => {
                if (!isBatchAlive() || !v) return;
                const curGen = this._trackGen || 0;
                if (!isAllowedGen(curGen)) return;
                const vTid = (v && typeof v === 'object' && v.trackId !== undefined && v.trackId !== null) ? Number(v.trackId) : null;
                const curRelId = (this._lastReliableTrackEpoch === batch.epoch && this._isReliableTrackId(this._lastReliableTrackId))
                    ? this._lastReliableTrackId : null;
                if (this._isReliableTrackId(vTid) && curRelId !== null && vTid !== curRelId) {
                    // Hold at most one candidate for cover-first warm refresh until playerMetadata settles.
                    if (!batch.metaDone) {
                        batch.pendingCover = v;
                        batch.pendingCoverTid = vTid;
                    }
                    return;
                }
                this.feedHmiCoverArt(v, false, true);
            }).catch(() => {});
        }
        const mpList = this._mpSubs.length
            ? this._mpSubs
            : (this._mpSub ? [{ inst: 'CarPlayMedia', sub: this._mpSub }] : []);
        for (let i = 0; i < mpList.length; i++) {
            const entry = mpList[i];
            const mpx = entry && entry.sub && entry.sub.proxy;
            if (!mpx || typeof mpx.getValue !== 'function') continue;
            const inst = entry.inst;
            mpx.getValue('currentItemMetadata', 2500).then((v) => {
                if (isBatchAlive() && v) this.feedMediaPlayerMetadata(v, Date.now(), inst);
            }).catch(() => {});
            mpx.getValue('currentItemTime', 2500).then((v) => {
                if (isBatchAlive() && v) this.feedMediaPlayerTime(v, Date.now(), inst);
            }).catch(() => {});
            mpx.getValue('playerState', 2500).then((v) => {
                if (isBatchAlive() && v !== undefined && v !== null) this.feedMediaPlayerState(v, Date.now(), inst);
            }).catch(() => {});
        }
    }

    _clearCoverFileWatch() {
        const w = this._coverFileWatch;
        if (w && w.timer) {
            clearTimeout(w.timer);
            w.timer = null;
        }
        this._coverFileWatch = null;
    }

    _startCoverFileWatch(inst, filePath, oldKey) {
        this._clearCoverFileWatch();
        if (!inst || !filePath || this._stopped || this._vehicleSleeping) return;
        this._coverFileWatch = {
            inst,
            filePath,
            oldKey: oldKey || '',
            reqGen: this._trackGen || 0,
            sourceEpoch: this._sourceEpoch || 0,
            untilMs: Date.now() + 4000,
            baseStat: null,
            timer: null,
            step: 0,
            readsDone: 0,
            statInFlight: false,
        };
        this._scheduleCoverFileWatch();
    }

    _scheduleCoverFileWatch() {
        const w = this._coverFileWatch;
        if (!w || this._stopped) return;
        const delays = [250, 250, 400, 700];
        if (w.step >= delays.length || Date.now() > w.untilMs) {
            this._clearCoverFileWatch();
            return;
        }
        const waitMs = delays[w.step++];
        w.timer = setTimeout(() => {
            w.timer = null;
            if (this._stopped || this._coverFileWatch !== w) return;
            const curSlotW = this._mpInstances && this._mpInstances[w.inst];
            const sameFileW = Boolean(curSlotW && curSlotW.meta && curSlotW.meta.coverFile === w.filePath);
            if (!sameFileW || Date.now() > w.untilMs || !this._canMpOwnCover(w.inst, null)) {
                this._clearCoverFileWatch();
                return;
            }
            if (this._coverFileInFlight || w.statInFlight) {
                this._scheduleCoverFileWatch();
                return;
            }
            const localPath = w.resolvedPath || String(w.filePath).replace(/^file:\/\/(?:localhost)?/i, '').trim();
            if (!localPath || localPath.length > 360 || localPath.indexOf('..') >= 0) {
                this._clearCoverFileWatch();
                return;
            }
            w.statInFlight = true;
            fs.stat(localPath, (err, st) => {
                w.statInFlight = false;
                if (this._stopped || this._coverFileWatch !== w) return;
                const curSlotW2 = this._mpInstances && this._mpInstances[w.inst];
                const sameFileW2 = Boolean(curSlotW2 && curSlotW2.meta && curSlotW2.meta.coverFile === w.filePath);
                if (!sameFileW2 || Date.now() > w.untilMs || !this._canMpOwnCover(w.inst, null)) {
                    this._clearCoverFileWatch();
                    return;
                }
                if (err || !st || !st.isFile() || st.size <= 0 || st.size > MAX_BYTES) {
                    this._scheduleCoverFileWatch();
                    return;
                }
                const mt = typeof st.mtimeMs === 'number' ? st.mtimeMs : (st.mtime ? st.mtime.getTime() : 0);
                const changed = Boolean(w.baseStat && (
                    st.size !== w.baseStat.size || mt !== w.baseStat.mtimeMs || st.ino !== w.baseStat.ino
                ));
                if ((changed || !w.baseStat || w.readsDone < 3) && !this._coverFileInFlight) {
                    w.readsDone++;
                    this._loadCoverFile(w.filePath, false, w.inst);
                }
                this._scheduleCoverFileWatch();
            });
        }, waitMs);
        if (w.timer && typeof w.timer.unref === 'function') w.timer.unref();
    }

    _loadCoverFile(rawPath, allowRetry, ownerInst, doneHook) {
        let doneNotified = false;
        const notifyDone = (ok, reason) => {
            if (doneNotified) return;
            doneNotified = true;
            if (typeof doneHook === 'function') doneHook(ok, reason);
        };
        const scheme = diagScheme(rawPath);
        const filePath = typeof rawPath === 'string' ? rawPath.replace(/^file:\/\/(?:localhost)?/i, '').trim() : '';
        if (!filePath || filePath.length > 360 || filePath.indexOf('..') >= 0) {
            this._emitCoverDiag({ ev: 'file', ownerInst: ownerInst || '', scheme, result: 'rejected', rejectReason: 'bad_path' });
            notifyDone(false, 'bad_path');
            return;
        }
        const owner = ownerInst || '';
        const reqSourceEpoch = this._sourceEpoch || 0;
        if (owner && !this._canMpOwnCover(owner, null)) {
            this._emitCoverDiag({ ev: 'file', ownerInst: owner, scheme, result: 'rejected', rejectReason: 'foreign_owner' });
            notifyDone(false, 'foreign_owner');
            return;
        }
        if (this._vehicleSleeping || this._stopped) {
            notifyDone(false, 'stale_gen');
            return;
        }
        const fseq = ++this._coverFileSeq;
        const reqSleepEpoch = this._sleepEpoch || 0;
        this._coverFileInFlight = true;
        this._coverFileOwner = owner;
        this._coverFilePath = rawPath;
        if (this._coverFileRetryTimer) {
            clearTimeout(this._coverFileRetryTimer);
            this._coverFileRetryTimer = null;
        }
        const t0 = Date.now();
        const isFileReqStale = () => {
            if (this._stopped || this._vehicleSleeping || reqSleepEpoch !== (this._sleepEpoch || 0) || fseq !== this._coverFileSeq) return true;
            if (owner) {
                const curSlotF = this._mpInstances && this._mpInstances[owner];
                const stillHasFile = Boolean(curSlotF && curSlotF.meta && curSlotF.meta.coverFile === rawPath);
                return !stillHasFile || !this._canMpOwnCover(owner, null);
            }
            return reqSourceEpoch !== (this._sourceEpoch || 0);
        };
        const onFail = (reason) => {
            if (fseq === this._coverFileSeq) { this._coverFileInFlight = false; this._coverFileOwner = ''; this._coverFilePath = ''; }
            this._emitCoverDiag({ ev: 'file', ownerInst: owner, scheme, result: 'err', rejectReason: reason || 'read_err', ms: Date.now() - t0 });
            notifyDone(false, reason || 'read_err');
            if (!allowRetry || isFileReqStale()) return;
            this._scheduleCoverRefetch({ inst: owner });
            this._coverFileRetryTimer = setTimeout(() => {
                this._coverFileRetryTimer = null;
                if (!isFileReqStale()) {
                    this._loadCoverFile(filePath, false, owner);
                }
            }, 700);
            if (this._coverFileRetryTimer && typeof this._coverFileRetryTimer.unref === 'function') {
                this._coverFileRetryTimer.unref();
            }
        };
        const tryReadPath = (candidate, canDecodeFallback) => {
            fs.stat(candidate, (err, st) => {
                if (err || !st || !st.isFile() || st.size <= 0 || st.size > MAX_BYTES || isFileReqStale()) {
                    if (isFileReqStale()) {
                        if (fseq === this._coverFileSeq) { this._coverFileInFlight = false; this._coverFileOwner = ''; this._coverFilePath = ''; }
                        this._emitCoverDiag({ ev: 'file', ownerInst: owner, scheme, result: 'rejected', rejectReason: 'stale_gen', ms: Date.now() - t0 });
                        notifyDone(false, 'stale_gen');
                        return;
                    }
                    if (canDecodeFallback && candidate.indexOf('%') >= 0) {
                        let decoded = '';
                        try { decoded = decodeURIComponent(candidate); } catch (e) { decoded = ''; }
                        if (decoded && decoded !== candidate && decoded.indexOf('..') < 0) {
                            tryReadPath(decoded, false);
                            return;
                        }
                    }
                    onFail(st && st.size > MAX_BYTES ? 'too_large' : 'read_err');
                    return;
                }
                const mtStat = typeof st.mtimeMs === 'number' ? st.mtimeMs : (st.mtime ? st.mtime.getTime() : 0);
                this._lastCoverFileStat = { inst: owner, filePath: rawPath, size: st.size, mtimeMs: mtStat, ino: st.ino };
                const fw = this._coverFileWatch;
                if (fw && fw.inst === owner && fw.filePath === rawPath) {
                    if (!fw.resolvedPath) fw.resolvedPath = candidate;
                    if (!fw.baseStat) {
                        fw.baseStat = { size: st.size, mtimeMs: mtStat, ino: st.ino };
                    }
                }
                fs.readFile(candidate, (err2, buf) => {
                    if (err2 || !buf || fseq !== this._coverFileSeq || this._stopped) {
                        if (fseq === this._coverFileSeq) { this._coverFileInFlight = false; this._coverFileOwner = ''; this._coverFilePath = ''; }
                        if (!isFileReqStale()) onFail('read_err');
                        else notifyDone(false, 'stale_gen');
                        return;
                    }
                    if (isFileReqStale()) {
                        if (fseq === this._coverFileSeq) { this._coverFileInFlight = false; this._coverFileOwner = ''; this._coverFilePath = ''; }
                        this._emitCoverDiag({ ev: 'file', ownerInst: owner, scheme, hasBuf: true, bufLen: buf.length, magic: diagMagic(buf), result: 'rejected', rejectReason: 'stale_gen', ms: Date.now() - t0 });
                        notifyDone(false, 'stale_gen');
                        return;
                    }
                    this._applyCoverBytes('file:' + candidate, buf, false, owner, (ok, reason) => {
                        if (fseq === this._coverFileSeq) { this._coverFileInFlight = false; this._coverFileOwner = ''; this._coverFilePath = ''; }
                        this._emitCoverDiag({
                            ev: 'file', ownerInst: owner, scheme, hasBuf: true, bufLen: buf.length, magic: diagMagic(buf),
                            result: ok ? 'ok' : 'rejected', rejectReason: ok ? 'none' : (reason || 'bad_magic'), ms: Date.now() - t0,
                        });
                        if (!ok && reason !== 'stale_gen' && reason !== 'unchanged_stale') {
                            onFail(reason || 'bad_magic');
                        } else {
                            notifyDone(ok, reason);
                            if (!ok && reason === 'unchanged_stale' && this._coverPending && !this._hasRefetchCycleFor(owner)) {
                                this._scheduleCoverRefetch({ inst: owner });
                            }
                        }
                    }, true, rawPath, reqSourceEpoch);
                });
            });
        };
        tryReadPath(filePath, true);
    }

    _clearDisconnectedMedia(now) {
        if (this._hmiEmptyTimer) {
            clearTimeout(this._hmiEmptyTimer);
            this._hmiEmptyTimer = null;
        }
        const emptySince = this._hmiEmptySince || now;
        const keys = Object.keys(this._mpInstances);
        let anyActiveMp = false;
        for (let i = 0; i < keys.length; i++) {
            const slot = this._mpInstances[keys[i]];
            if (!slot) continue;
            if (slot.playing === true || (slot.meta && slot.metaAt > emptySince)) {
                anyActiveMp = true;
            }
        }
        this.hmiMeta = null;
        this._hmiEmptySince = 0;
        if (anyActiveMp) return;

        this.hmiMain = null;
        this.hmiMainThird = '';
        for (let i = 0; i < keys.length; i++) {
            const slot = this._mpInstances[keys[i]];
            if (!slot) continue;
            if (slot.playing !== true) {
                slot.meta = null;
                slot.time = null;
            }
        }
        this.mpMeta = null;
        this.mpPlaying = false;
        this._activeMpInst = '';
        this.time = null;
        this._lastHmiProg = null;
        this._hmiProgAdvCount = 0;
        this._mpTimeAdvCount = 0;
        this._hmiProgStallSince = 0;
        this.playing = false;
        this._coverClearAt = 0;
        this._sourceEpoch = (this._sourceEpoch || 0) + 1;
        this._refreshBatchSeq++;
        this._boundToken = null;
        this._lastReliableTrackId = null;
        this._lastReliableTrackEpoch = -1;
        this._stableTitle = '';
        this._stableArtist = '';
        this._clearEmptyCoverLock();
        this._refetchCycle = null;
        this._hmiDriftState = { count: 0, lastAt: 0 };
        this._chunkState = null;
        this._coverFileSeq++;
        this._coverFileInFlight = false;
        this._coverFileOwner = '';
        this._coverFilePath = '';
        this._decodeSeq++;
        this._clearNextDecode('stale_gen');
        this._cancelActiveDecode('stale_gen', true);
        this._clearCoverFileWatch();
        this._clearStaleCoverGuard();
        this._sleepResumeGuard = null;
        this._sleepDeferredCover = null;
        this._cancelCoverTimers();
        if (this.cover) {
            this.cover = null;
            this._coverUpdatedAt = 0;
            this.coverRev++;
        }
        this._notifyMediaChange('disconnect');
    }

    feedHmiMenu(v) {
        if (!isObj(v)) return;
        const sel = normId(v.selectedEntryId);
        const list = Array.isArray(v.menuEntries) ? v.menuEntries : [];
        if (!sel || !list.length) return;
        let hit = null;
        for (let i = 0; i < list.length; i++) {
            const it = list[i];
            if (it && typeof it === 'object' && normId(it.id) === sel) {
                if (hit) return; // ambiguous
                hit = it;
            }
        }
        if (!hit) return;
        this._hmiMenuAt = Date.now();
        const rawKind = hit.iconKind !== undefined ? String(hit.iconKind) : '';
        const nextKind = rawKind.toUpperCase();
        const prevKind = this._hmiSourceKind || '';
        this._hmiSourceKind = nextKind;
        if (prevKind && nextKind && prevKind !== nextKind) {
            this._sourceEpoch = (this._sourceEpoch || 0) + 1;
            this._refreshBatchSeq++;
            this._boundToken = null;
            this._lastReliableTrackId = null;
            this._lastReliableTrackEpoch = -1;
            this._chunkState = null;
            // Only cancel ownerless file reads or reads whose owner lost cover rights;
            // preserve valid MediaPlayer-owned coverFile reads that arrived ahead of HMI menu!
            if (this._coverFileInFlight && (!this._coverFileOwner || !this._canMpOwnCover(this._coverFileOwner, null))) {
                this._coverFileSeq++;
                this._coverFileInFlight = false;
                this._coverFileOwner = '';
                this._coverFilePath = '';
            }
            if (this._activeDecode && !this._activeDecode.owner) {
                this._cancelActiveDecode('stale_gen', false);
            }
            if (this._nextDecode && !this._nextDecode.owner) {
                this._clearNextDecode('stale_gen');
            }
        }
        if (this._isTunerSource() && this._tunerCoverBuf && !this.mpPlaying) {
            this._applyCoverBytes('tuner:' + this._tunerCoverKey, this._tunerCoverBuf, false);
        }
    }

    _isTunerSource() {
        const k = this._hmiSourceKind || '';
        if (/^(FM|AM|DAB|TUNER|RADIO|HD_RADIO|FM_DAB|SDARS|SXM)/.test(k)) return true;
        if (this._tunerStationName && this.hmiMeta && !this.mpPlaying) {
            const t = (this.hmiMeta.title || '').toLowerCase();
            const a = (this.hmiMeta.artist || '').toLowerCase();
            const st = this._tunerStationName.toLowerCase();
            if (st && (t.indexOf(st) >= 0 || a.indexOf(st) >= 0 || st.indexOf(t) >= 0)) return true;
        }
        return false;
    }

    feedTunerStation(v, syncDecode) {
        if (!isObj(v)) return false;
        const pickStr = (obj, keys) => {
            if (!isObj(obj)) return '';
            for (let i = 0; i < keys.length; i++) {
                const val = obj[keys[i]];
                if (typeof val === 'string' && val.trim()) return val.trim();
            }
            return '';
        };
        const entry = isObj(v.stationListEntry) ? v.stationListEntry : v;
        const stName = pickStr(entry, ['stationLongName', 'stationShortName', 'stationName', 'name']);
        if (stName) this._tunerStationName = stName;

        const picCandidates = [
            entry.albumCoverPicture,
            v.albumCoverPicture,
            v.pictureSlideShow,
            entry.pictureSlideShow,
            entry.stationIconPicture,
            v.stationIconPicture,
            entry.stationLogo,
            v.stationLogo,
        ];
        let buf = null;
        let uriStr = '';
        for (let i = 0; i < picCandidates.length; i++) {
            const c = picCandidates[i];
            if (!c) continue;
            if (isObj(c)) {
                const b = toBytesBuffer(c.data || c.bytes || c.image || c.imageData || c.picture || c.coverArt);
                if (b && b.length >= 16) { buf = b; break; }
                const u = pickStr(c, ['filePath', 'uri', 'path', 'url']);
                if (u && /^(?:file:\/\/(?:localhost)?)?\//i.test(u)) { uriStr = u; break; }
            } else {
                const b = toBytesBuffer(c);
                if (b && b.length >= 16) { buf = b; break; }
                if (typeof c === 'string' && /^(?:file:\/\/(?:localhost)?)?\//i.test(c.trim())) {
                    uriStr = c.trim();
                    break;
                }
            }
        }

        if (buf && buf.length <= MAX_BYTES) {
            const key = this._tunerStationName + ':' + buf.length + ':' + fnv1aHex(buf);
            this._tunerCoverBuf = buf;
            this._tunerCoverKey = key;
            const shouldApply = !this.mpPlaying && (this._isTunerSource() || !this.cover || this._coverPending);
            if (shouldApply) {
                if (!this.source || this.source === 'HMI') this.source = 'FM/Radio';
                return this._applyCoverBytes('tuner:' + key, buf, Boolean(syncDecode));
            }
            return true;
        }
        if (uriStr && !this.mpPlaying && (this._isTunerSource() || !this.cover || this._coverPending)) {
            this._loadCoverFile(uriStr, true);
            return true;
        }
        return false;
    }

    feedHmiMainMenuMetadata(v, nowMs) {
        if (!isObj(v)) return;
        const l1 = typeof v.firstLineText === 'string' ? v.firstLineText.replace(/\0/g, '').trim() : '';
        const l2 = typeof v.secondLineText === 'string' ? v.secondLineText.replace(/\0/g, '').trim() : '';
        const l3 = typeof v.thirdLineText === 'string' ? v.thirdLineText.replace(/\0/g, '').trim() : '';
        const prevThird = this.hmiMainThird;
        const prevMainSig = this.hmiMain ? (this.hmiMain.l1 + '|' + this.hmiMain.l2 + '|' + this.hmiMain.l3) : '';
        this.hmiMain = (l1 || l2 || l3) ? {
            l1: cleanMediaText(l1, 160),
            l2: cleanMediaText(l2, 80),
            l3: cleanMediaText(l3, 160),
        } : null;
        if (this.hmiMain) this._everActive = true;
        if (l3 && l3 !== l1 && l3 !== l2) {
            this.hmiMainThird = cleanMediaText(l3, 160);
        } else if (!l3) {
            this.hmiMainThird = '';
        }
        const nextMainSig = this.hmiMain ? (this.hmiMain.l1 + '|' + this.hmiMain.l2 + '|' + this.hmiMain.l3) : '';
        if (this.hmiMainThird !== prevThird || nextMainSig !== prevMainSig) {
            const wallNow = typeof nowMs === 'number' ? nowMs : Date.now();
            this._hmiMainAt = wallNow;
            const hMetaOnly = Boolean(this.hmiMeta && !this.hmiMeta.explicitTitle &&
                (this.hmiMeta.firstType === 'ARTIST' || this.hmiMeta.firstType === 'ALBUM' || !this.hmiMeta.title));
            const liveMpSameArtist = Boolean(
                this._activeMpInst && this._mpInstances && this._mpInstances[this._activeMpInst] &&
                this._mpInstances[this._activeMpInst].meta && this._mpInstances[this._activeMpInst].meta.coverFile &&
                this.hmiMeta && this._mpInstances[this._activeMpInst].meta.artist &&
                (this._mpInstances[this._activeMpInst].meta.artist === this.hmiMeta.artist ||
                 this._mpInstances[this._activeMpInst].meta.artist === this.hmiMeta.title)
            );
            if (hMetaOnly && nextMainSig && nextMainSig !== prevMainSig && !this._hasTrustedActiveMpOwner() && !liveMpSameArtist) {
                const hmiInfo = this._resolveHmiTrack();
                this._updateStableIdentity(hmiInfo.hmiTitle, hmiInfo.hArtistNorm || (this.hmiMeta && this.hmiMeta.artist) || '');
                const preId = (this._lastReliableTrackEpoch === (this._sourceEpoch || 0)) ? this._lastReliableTrackId : null;
                const coal = this._tryCoalesceTrackBound('main', wallNow, null, nextMainSig, preId);
                if (!coal.coalesced) {
                    this._markTrackChanged('hmi_main');
                    this._syncBoundTokenGen();
                    this._scheduleCoverRefetch();
                }
            }
            this._notifyMediaChange('hmi_main');
        }
    }

    feedHmiMetadata(v, nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const parsed = parseHmiPlayerMetadata(v);
        if (!parsed) return;
        if (parsed.empty) {
            if (!this._hmiEmptySince) this._hmiEmptySince = now;
            if (now - this._hmiEmptySince >= 5000) {
                this._clearDisconnectedMedia(now);
            } else if (!this._hmiEmptyTimer && !this._stopped) {
                this._hmiEmptyTimer = setTimeout(() => {
                    this._hmiEmptyTimer = null;
                    if (!this._stopped && this._hmiEmptySince && (Date.now() - this._hmiEmptySince >= 5000)) {
                        this._clearDisconnectedMedia(Date.now());
                    }
                }, 5100);
                if (this._hmiEmptyTimer && typeof this._hmiEmptyTimer.unref === 'function') {
                    this._hmiEmptyTimer.unref();
                }
            }
            return;
        }
        this._hmiEmptySince = 0;
        if (this._hmiEmptyTimer) {
            clearTimeout(this._hmiEmptyTimer);
            this._hmiEmptyTimer = null;
        }
        this._everActive = true;
        const prevMeta = this.hmiMeta;
        const prevKey = prevMeta ? (prevMeta.title + '|' + prevMeta.artist) : '';
        const prevArtist = prevMeta ? (prevMeta.artist || '') : '';
        const prevAlbum = prevMeta ? (prevMeta.album || '') : '';
        const prevTrackId = prevMeta ? prevMeta.trackId : null;
        const nextKey = parsed.title + '|' + parsed.artist;
        this.hmiMeta = parsed;
        this._hmiMetaAt = now;
        if (!this.source) this.source = 'HMI';
        // Drop stale non-playing MediaPlayer metadata when user switched HMI to a different source/show
        if (this.mpMeta && !this.mpPlaying &&
            this.mpMeta.artist !== parsed.title && this.mpMeta.artist !== parsed.artist &&
            this.mpMeta.title !== parsed.title) {
            this.mpMeta = null;
        }
        const curEpoch = this._sourceEpoch || 0;
        const curRelId = this._isReliableTrackId(parsed.trackId) ? parsed.trackId : null;
        const prevRelId = (this._lastReliableTrackEpoch === curEpoch && this._isReliableTrackId(this._lastReliableTrackId))
            ? this._lastReliableTrackId : null;
        const trackIdChanged = Boolean(curRelId !== null && prevRelId !== null && curRelId !== prevRelId);
        if (curRelId !== null) {
            this._lastReliableTrackId = curRelId;
            this._lastReliableTrackEpoch = curEpoch;
        }
        // Only treat albumChanged as authoritative when BOTH old and new came from an explicit ALBUM field
        // (threeRowText lyrics can otherwise land in parsed.album and trigger false storms).
        const albumChanged = Boolean(
            parsed.explicitAlbum && prevMeta && prevMeta.explicitAlbum &&
            prevAlbum && parsed.album && parsed.album !== prevAlbum
        );
        const authoritativeBoundary = Boolean(trackIdChanged || albumChanged);
        const hasTrustedMp = this._hasTrustedActiveMpOwner();
        const isMetaOnlyShape = parsed.firstType === 'ARTIST' || parsed.firstType === 'ALBUM';
        const isSameTrackIdLyric = Boolean(
            prevMeta && curRelId !== null && prevRelId !== null && curRelId === prevRelId &&
            !albumChanged && prevArtist && parsed.artist === prevArtist && parsed.explicitTitle
        );
        const isLyricOnlyUpdate = !authoritativeBoundary && (
            isSameTrackIdLyric ||
            (!isMetaOnlyShape && Boolean(prevArtist && parsed.artist === prevArtist)) ||
            (hasTrustedMp && isMetaOnlyShape)
        );
        if (!prevKey || authoritativeBoundary || (prevKey !== nextKey && !isLyricOnlyUpdate)) {
            const hmiInfo = this._resolveHmiTrack();
            const stTitle = hmiInfo.hmiTitle || (parsed.explicitTitle ? parsed.title : '');
            const stArtist = hmiInfo.hArtistNorm || parsed.artist || '';
            this._updateStableIdentity(stTitle, stArtist);
            const coal = prevKey
                ? this._tryCoalesceTrackBound('meta', now, curRelId, '', prevRelId)
                : { coalesced: false, hadProg: false };
            // Preserve newly received progress when coalescing meta into an earlier progress reset.
            if (prevKey && !coal.hadProg) {
                this.time = null;
                this._lastHmiProg = null;
                this._hmiProgAdvCount = 0;
                this._hmiProgStallSince = 0;
            }
            this.trackSinceMs = now;
            if (!coal.coalesced) {
                this._markTrackChanged(trackIdChanged ? 'track_id' : 'hmi_meta');
                this._syncBoundTokenGen();
                this._scheduleCoverRefetch();
            }
        } else if (!this.trackSinceMs) {
            this.trackSinceMs = now;
        }
        if (prevKey !== nextKey || prevAlbum !== parsed.album || authoritativeBoundary) {
            this._notifyMediaChange('hmi_meta');
        }
    }

    feedHmiProgress(v, nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const t = parseTimeStruct(v);
        if (!t) {
            if (isObj(v) && v.hasProgress === false) {
                this.time = null;
                this._lastHmiProg = null;
                this._hmiProgAdvCount = 0;
                this._hmiProgStallSince = 0;
                this._hmiDriftState = { count: 0, lastAt: 0 };
            }
            return;
        }
        const prev = this._lastHmiProg;
        if (prev) {
            const dtMs = now - prev.atMs;
            const dElap = t.elapsedSec - prev.elapsedSec;
            const durationChanged = Math.abs(t.totalSec - prev.totalSec) > 1.5;
            const trackRestarted = prev.elapsedSec > 8 && t.elapsedSec < 4;
            const isStreamDrift = durationChanged && !trackRestarted && this._isStreamingDurationDrift(prev, t, now, this._hmiDriftState);
            if (isStreamDrift) {
                if (this.coverQueryStats) this.coverQueryStats.streamDriftSuppressed++;
            } else if (durationChanged || trackRestarted) {
                this._hmiProgAdvCount = 0;
                this._hmiProgStallSince = 0;
                if (trackRestarted) this._clearEmptyCoverLock();
                const preId = (this._lastReliableTrackEpoch === (this._sourceEpoch || 0)) ? this._lastReliableTrackId : null;
                const coal = this._tryCoalesceTrackBound('prog', now, null, '', preId);
                if (!coal.coalesced) {
                    this._markTrackChanged('hmi_prog');
                    this._syncBoundTokenGen();
                    this._scheduleCoverRefetch();
                }
            }
            if ((dElap > 0.15 && dtMs >= 0 && dtMs < 15000) || (durationChanged && t.elapsedSec > 0)) {
                this._hmiProgAdvAt = now;
                this._hmiProgAdvCount++;
                this._hmiProgStallSince = 0;
                if (!this.playing) {
                    this.playing = true;
                    this._notifyMediaChange('hmi_play');
                }
            } else if (Math.abs(dElap) <= 0.15 && !durationChanged) {
                if (!this._hmiProgStallSince) this._hmiProgStallSince = prev.atMs;
                const activeMpStall = this._pickActiveMp();
                const mpStalePlay = Boolean(activeMpStall && activeMpStall.stateAt < this._hmiProgStallSince && (now - this._hmiProgStallSince >= 3000));
                if (this.playing && ((!this.mpPlaying && (now - this._hmiProgStallSince >= 2500)) || mpStalePlay)) {
                    this.playing = false;
                    this._notifyMediaChange('hmi_pause');
                }
            } else if (dElap < -0.5) {
                // Track restarted or seeked backward
                this._hmiProgStallSince = 0;
            }
        }
        this._lastHmiProg = { elapsedSec: t.elapsedSec, totalSec: t.totalSec, atMs: now };
        const activeMp = this._pickActiveMp();
        const mpHasFreshTime = Boolean(activeMp && activeMp.playing === true && activeMp.time && (now - activeMp.timeAt) < 2500);
        if (!mpHasFreshTime) {
            this.time = { elapsedSec: t.elapsedSec, totalSec: t.totalSec, atMs: now };
        }
    }

    feedHmiCoverArt(v, syncDecode, fromPoll) {
        if (!isObj(v)) return false;
        const sink = diagSink(v.sink);
        if (v.sink === 1 || v.sink === 2 || v.sink === 'FOND_LEFT' || v.sink === 'FOND_RIGHT') {
            this._emitCoverDiag({ ev: 'hmi_cover', sink, result: 'rejected', rejectReason: 'sink' });
            return false;
        }
        const chunk = toBytesBuffer(v.coverArt || v.data || v.image || v.bytes || v.imageData || v.binaryData || v.picture);
        const uriStr = (typeof v.filePath === 'string' && v.filePath.trim()) ||
            (typeof v.coverArtUri === 'string' && v.coverArtUri.trim()) ||
            (typeof v.uri === 'string' && v.uri.trim()) ||
            (typeof v.path === 'string' && v.path.trim()) ||
            (typeof v.coverPath === 'string' && v.coverPath.trim()) ||
            (typeof v.artworkUri === 'string' && v.artworkUri.trim()) ||
            (typeof v.imageUri === 'string' && v.imageUri.trim()) || '';
        const scheme = diagScheme(uriStr);
        if ((!chunk || chunk.length === 0) && uriStr && /^(?:file:\/\/(?:localhost)?)?\//i.test(uriStr)) {
            this._emitCoverDiag({ ev: 'hmi_cover', sink, scheme, result: 'pending', rejectReason: 'none' });
            this._loadCoverFile(uriStr, true);
            return true;
        }
        const cidRaw = normId(v.coverArtId);
        const trkRaw = normId(v.trackId);
        const cid = (cidRaw ? cidRaw : 'noid') + ':' + trkRaw;
        const rawTotal = typeof v.totalSize === 'number' && isFinite(v.totalSize) ? v.totalSize : -1;
        const totalSize = rawTotal > 0 ? rawTotal : (chunk && chunk.length > 0 ? chunk.length : 0);
        const offset = typeof v.offset === 'number' && isFinite(v.offset) && v.offset >= 0 ? v.offset : 0;

        if (!chunk || chunk.length === 0 || totalSize <= 0) {
            this._emitCoverDiag({
                ev: 'hmi_cover', sink, hasBuf: Boolean(chunk && chunk.length > 0),
                bufLen: chunk ? chunk.length : 0, magic: chunk ? diagMagic(chunk) : 'none',
                totalSize: Math.max(0, totalSize), offset, scheme,
                result: 'empty', rejectReason: 'no_buf',
            });
            if (fromPoll) return false;
            if (totalSize === 0) {
                this._chunkState = null;
                const wallNow = Date.now();
                this._lastEmptyCoverAt = wallNow;
                if (this._coverPending || !this.cover) {
                    if (!this._coverClearAt) {
                        this._coverClearAt = wallNow + 5000;
                    }
                    if (this.hmiMeta && !this._stopped && !this._hmiEmptyRefetchTimer && !this._hmiQueryInFlight && !this._pendingDecode && !this._coverFileInFlight && !this._isEmptyCoverLocked('')) {
                        this._hmiEmptyRefetchTimer = setTimeout(() => {
                            this._hmiEmptyRefetchTimer = null;
                            if (!this._stopped && this.hmiMeta && this._coverPending && !this._pendingDecode && !this._coverFileInFlight && !this._isEmptyCoverLocked('')) {
                                this._queryCoverArtNow('empty_retry', '');
                            }
                        }, 1500);
                        if (this._hmiEmptyRefetchTimer && typeof this._hmiEmptyRefetchTimer.unref === 'function') {
                            this._hmiEmptyRefetchTimer.unref();
                        }
                    }
                }
            }
            return false;
        }
        this._coverClearAt = 0;
        if (this._hmiEmptyRefetchTimer) {
            clearTimeout(this._hmiEmptyRefetchTimer);
            this._hmiEmptyRefetchTimer = null;
        }
        if (totalSize > MAX_BYTES) {
            this._emitCoverDiag({
                ev: 'hmi_cover', sink, hasBuf: true, bufLen: chunk.length, magic: diagMagic(chunk),
                totalSize, offset, scheme, result: 'rejected', rejectReason: 'too_large',
            });
            return false;
        }

        if (offset === 0 && chunk.length >= totalSize) {
            this._chunkState = null;
            const full = chunk.length === totalSize ? chunk : chunk.slice(0, totalSize);
            return this._applyCoverBytes(cid, full, Boolean(syncDecode));
        }

        // Multi-chunk CoverArt reassembly: require chunk 0 to start, bind to sourceEpoch, reject orphaned/cross-source chunks
        const chunkEpoch = this._sourceEpoch || 0;
        if (offset === 0) {
            this._chunkState = {
                id: cid,
                sourceEpoch: chunkEpoch,
                totalSize,
                buf: Buffer.alloc(totalSize),
                written: 0,
            };
        } else if (!this._chunkState || this._chunkState.sourceEpoch !== chunkEpoch || this._chunkState.id !== cid || this._chunkState.totalSize !== totalSize || offset > this._chunkState.written) {
            return false;
        }
        const st = this._chunkState;
        const copyLen = Math.max(0, Math.min(chunk.length, st.totalSize - offset));
        if (copyLen > 0) {
            chunk.copy(st.buf, offset, 0, copyLen);
            st.written = Math.max(st.written, offset + copyLen);
        }
        if (st.written >= st.totalSize) {
            const doneBuf = st.buf;
            this._chunkState = null;
            return this._applyCoverBytes(cid, doneBuf, Boolean(syncDecode));
        }
        return false;
    }

    feedMediaPlayerState(v, nowMs, instName) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        let raw = isObj(v)
            ? (v.playerState !== undefined ? v.playerState
                : (v.playState !== undefined ? v.playState
                    : (v.state !== undefined ? v.state
                        : (v.name !== undefined ? v.name : v.value))))
            : v;
        if (isObj(raw)) raw = raw.name !== undefined ? raw.name : raw.value;
        let playing = null;
        let explicitStop = false;
        if (typeof raw === 'number') {
            if (raw === 1) playing = true;
            else if (raw === 0 || raw === 2 || raw === 3 || raw === 4) {
                playing = false;
                if (raw === 0 || raw === 3 || raw === 4) explicitStop = true;
            }
        } else if (typeof raw === 'string') {
            if (/(^|_)PLAY(ING)?$/i.test(raw)) playing = true;
            else if (/PAUSE|STOP|IDLE|NONE|NOT_PLAY|INACTIVE/i.test(raw)) {
                playing = false;
                if (/STOP|IDLE|NONE|INACTIVE/i.test(raw)) explicitStop = true;
            }
        }
        if (playing === null) return;

        const slot = this._getMpSlot(instName);
        const prevSlotPlaying = slot.playing === true;
        const prevActiveInst = this._activeMpInst;
        slot.playing = playing;
        slot.stateAt = now;
        slot.updatedAt = Math.max(slot.updatedAt, now);
        if (explicitStop && !this.hmiMeta) {
            this._cancelPendingDecodeForInst(slot.inst);
            slot.meta = null;
            slot.time = null;
        }

        const activeMp = this._pickActiveMp();
        this.mpPlaying = Boolean(activeMp && activeMp.playing === true);

        if (playing === true) {
            if (activeMp && activeMp.playing === true && activeMp.inst !== slot.inst &&
                this._hmiMenuAt > 0 && this._slotMatchesHmiSourceKind(activeMp) === true &&
                this._slotMatchesHmiSourceKind(slot) === false && slot.stateAt <= this._hmiMenuAt) {
                return;
            }
            if (this._pendingDecode && this._pendingDecode.inst && this._pendingDecode.inst !== slot.inst) {
                this._flushAndCancelPendingDecode(slot.inst);
                this._decodeSeq++;
            }
            const switchedToSlot = !prevSlotPlaying || prevActiveInst !== slot.inst || this._coverOwnerInst !== slot.inst;
            this._activeMpInst = slot.inst;
            this.source = slot.source;
            this._hmiProgStallSince = 0;
            if (slot.meta) {
                this.mpMeta = slot.meta;
                this.mpUpdatedAt = slot.metaAt || now;
            }
            if (slot.time) {
                this.time = slot.time;
            }
            if (switchedToSlot && slot.meta) {
                const conflictsCurrentCover = Boolean(
                    this._coverOwnerInst !== slot.inst &&
                    (this._coverOwnerInst !== '' || !this._mpMatchesHmiTrack(slot.meta, false, this._resolveHmiTrack()))
                );
                const slotSig = (slot.meta.title || '') + '|' + (slot.meta.artist || '');
                const cachedThumb = (slot.meta.coverKey && (!slot.meta.coverTrackSig || slot.meta.coverTrackSig === slotSig))
                    ? this._cacheGet(slot.meta.coverKey)
                    : null;
                if (cachedThumb) {
                    if (this._vehicleSleeping) {
                        // Do NOT publish cached cover while sleeping; only withdraw conflicting old-source cover.
                        if (conflictsCurrentCover && this.cover) {
                            this.cover = null;
                            this._coverOwnerInst = '';
                            this.coverRev++;
                        }
                    } else {
                        this._flushAndCancelPendingDecode(slot.inst);
                        this._decodeSeq++;
                        const res = this._commitCoverThumb(cachedThumb, { key: slot.meta.coverKey, owner: slot.inst, now });
                        if (res.ok) {
                            this._emitCoverDiag({ ev: 'mp_state', ownerInst: slot.inst, cacheHit: true, result: 'ok' });
                        }
                    }
                } else if (slot.meta.coverBytes && hasImageMagic(slot.meta.coverBytes)) {
                    if (conflictsCurrentCover && this.cover) {
                        this.cover = null;
                        this._coverOwnerInst = '';
                        this.coverRev++;
                    }
                    this._applyCoverBytes('mp:' + slot.inst, slot.meta.coverBytes, false, slot.inst);
                } else if (slot.meta.coverFile) {
                    if (conflictsCurrentCover && this.cover) {
                        this.cover = null;
                        this._coverOwnerInst = '';
                        this.coverRev++;
                    }
                    // Repeat PLAYING heartbeats for an already-loaded coverFile must NOT bump
                    // _trackGen or re-read JPEG from disk (which caused stale_gen + query storms).
                    const needFileLoad = Boolean(
                        conflictsCurrentCover || !this.cover || this._coverOwnerInst !== slot.inst ||
                        !prevSlotPlaying || prevActiveInst !== slot.inst || this._coverPending
                    );
                    if (needFileLoad && !this._coverFileInFlight) {
                        this._markTrackChanged('mp_state');
                        this._loadCoverFile(slot.meta.coverFile, true, slot.inst);
                    }
                } else if (conflictsCurrentCover && (this.cover || !prevSlotPlaying || prevActiveInst !== slot.inst)) {
                    if (this.cover) {
                        this.cover = null;
                        this._coverOwnerInst = '';
                        this.coverRev++;
                    }
                    this._markTrackChanged('mp_state');
                    this._scheduleCoverRefetch({ inst: slot.inst });
                } else if (!this.cover && !this._pendingDecode && !this._coverFileInFlight) {
                    this._scheduleCoverRefetch({ inst: slot.inst });
                }
            } else if (switchedToSlot && !slot.meta) {
                if (this._coverFileInFlight && this._coverFileOwner !== slot.inst) {
                    this._coverFileSeq++;
                    this._coverFileInFlight = false;
                    this._coverFileOwner = '';
                    if (this._coverFileRetryTimer) {
                        clearTimeout(this._coverFileRetryTimer);
                        this._coverFileRetryTimer = null;
                    }
                }
                if (this._coverOwnerInst && this._coverOwnerInst !== slot.inst) {
                    this._flushAndCancelPendingDecode(slot.inst);
                    this._decodeSeq++;
                    this._sleepDeferredCover = null;
                    this._sleepResumeGuard = null;
                    this.cover = null;
                    this._coverOwnerInst = '';
                    this._coverClearAt = 0;
                    this._coverPending = true;
                    this.coverRev++;
                    this._notifyMediaChange('cover');
                }
                if (this._findMpSub(slot.inst)) {
                    this._emitCoverDiag({ ev: 'mp_state', ownerInst: slot.inst, stage: 'nometa', result: 'pending', rejectReason: 'no_buf' });
                    this._scheduleCoverRefetch({ inst: slot.inst, mode: 'nometa' });
                }
            }
            if (!this.playing) {
                this.playing = true;
                this._notifyMediaChange('mp_play');
            }
            return;
        }

        // Another MediaPlayer instance (e.g. BT or USB) is actively playing -> ignore this idle instance's PAUSE
        if (activeMp && activeMp.playing === true && activeMp.inst !== slot.inst) {
            return;
        }

        const h = this.hmiMeta;
        const m = slot.meta;
        const owns = slot.inst === this._activeMpInst || !h || Boolean(m && (
            m.title === h.title || m.artist === h.artist || m.artist === h.title || m.album === h.artist
        )) || (slot.timeAt > 0 && now - slot.timeAt < 10000);
        if (!owns || (this._hmiProgAdvAt && (now - this._hmiProgAdvAt < 3500) && !m && slot.inst !== this._activeMpInst)) {
            return;
        }
        if (this.playing) {
            if (this.time) {
                const prog = this._computeProgress(now, true);
                if (prog) this.time = { elapsedSec: prog.elapsedSec, totalSec: prog.totalSec, atMs: now };
            }
            this.playing = false;
            this._notifyMediaChange('mp_pause');
        }
    }

    feedMediaPlayerMetadata(v, nowMs, instName) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const parsed = parseMediaPlayerMetadata(v);
        const slot = this._getMpSlot(instName);
        if (!parsed) {
            this._cancelPendingDecodeForInst(slot.inst);
            slot.meta = null;
            slot.time = null;
            if (slot.inst === this._activeMpInst) {
                const nextActive = this._pickActiveMp();
                this.mpMeta = nextActive ? nextActive.meta : null;
                if (!nextActive && !this.hmiMeta) {
                    this._activeMpInst = '';
                    this.time = null;
                    this.playing = false;
                    if (this.cover) {
                        this.cover = null;
                        this._coverUpdatedAt = 0;
                        this.coverRev++;
                    }
                    this._notifyMediaChange('disconnect');
                }
            }
            return;
        }
        if (slot.playing !== true && /^(Android Auto|Apple CarPlay)$/i.test(parsed.title) && !parsed.artist) {
            return;
        }

        const prev = slot.meta;
        const prevTrack = prev ? (prev.title + '|' + prev.artist) : '';
        const prevArtist = prev ? (prev.artist || '') : '';
        const prevAlbum = prev ? (prev.album || '') : '';
        const nextTrack = parsed.title + '|' + parsed.artist;
        const artistChanged = Boolean(prev && prevArtist && parsed.artist && prevArtist !== parsed.artist);
        const albumChanged = Boolean(
            parsed.explicitAlbum && prev && prev.explicitAlbum &&
            prevAlbum && parsed.album && prevAlbum !== parsed.album
        );
        const coverFileChanged = Boolean(parsed.coverFile && (!prev || parsed.coverFile !== prev.coverFile));
        const trackChanged = Boolean(!prev || artistChanged || albumChanged || coverFileChanged || (prevTrack !== nextTrack && !prevArtist));
        const isLyricOnlyUpdate = Boolean(prev && !artistChanged && !albumChanged && !coverFileChanged && prevArtist && parsed.artist === prevArtist && prev.title !== parsed.title);

        const rawCover = (parsed.coverBytes && hasImageMagic(parsed.coverBytes)) ? parsed.coverBytes : null;
        const explicitTrackChange = Boolean(trackChanged && !isLyricOnlyUpdate);
        const preserveFileKey = Boolean(
            !rawCover && parsed.coverFile && prev && !explicitTrackChange && !coverFileChanged &&
            prev.coverFile === parsed.coverFile && prev.coverKey
        );
        parsed.coverKey = rawCover ? fnv1aHex(rawCover) : (preserveFileKey ? prev.coverKey : '');
        parsed.coverTrackSig = (parsed.title || '') + '|' + (parsed.artist || '');

        slot.meta = parsed;
        slot.metaAt = now;
        slot.updatedAt = Math.max(slot.updatedAt, now);

        const activeMp = this._pickActiveMp();
        const preferInst = (activeMp && activeMp.playing === true) ? activeMp.inst : slot.inst;
        const canOwnNow = Boolean(
            !(activeMp && activeMp.playing === true && activeMp.inst !== slot.inst) &&
            this._canMpOwnCover(slot.inst, parsed)
        );
        this._pruneMpRawCovers(preferInst, canOwnNow && rawCover ? slot.inst : '');

        if (!canOwnNow) {
            return;
        }
        if (this._pendingDecode && this._pendingDecode.inst && this._pendingDecode.inst !== slot.inst) {
            this._flushAndCancelPendingDecode(slot.inst);
            this._decodeSeq++;
        }
        if (this._coverFileInFlight && this._coverFileOwner !== slot.inst) {
            this._coverFileSeq++;
            this._coverFileInFlight = false;
            this._coverFileOwner = '';
            this._coverFilePath = '';
            if (this._coverFileRetryTimer) {
                clearTimeout(this._coverFileRetryTimer);
                this._coverFileRetryTimer = null;
            }
        }

        this._activeMpInst = slot.inst;
        this.mpMeta = parsed;
        this.mpUpdatedAt = now;
        this._everActive = true;
        this.source = slot.source;

        if (trackChanged && !isLyricOnlyUpdate) {
            this._updateStableIdentity(parsed.title, parsed.artist);
            if (slot._mpDriftState) { slot._mpDriftState.count = 0; slot._mpDriftState.lastAt = 0; }
            if (prev && (!slot.timeAt || now - slot.timeAt > 1500)) {
                this.time = null;
            }
            this._hmiProgAdvCount = 0;
            this.trackSinceMs = now;
            this._markTrackChanged('mp_meta');
            if (!rawCover && !parsed.coverFile && this.cover &&
                ((this._coverOwnerInst && this._coverOwnerInst !== slot.inst) ||
                 (this._coverOwnerInst === '' && !this._mpMatchesHmiTrack(parsed, false, this._resolveHmiTrack())))) {
                this.cover = null;
                this._coverOwnerInst = '';
                this.coverRev++;
            }
        } else if (!this.trackSinceMs) {
            this.trackSinceMs = now;
        }
        if (rawCover) {
            this._clearCoverFileWatch();
            this._applyCoverBytes('mp:' + slot.inst, rawCover, false, slot.inst);
        } else if (parsed.coverFile) {
            const sameFileInFlight = Boolean(
                this._coverFileInFlight && this._coverFileOwner === slot.inst &&
                this._coverFilePath === parsed.coverFile
            );
            if (explicitTrackChange || coverFileChanged) {
                // Re-read on explicit track change; if the player reuses the same coverFile path,
                // start a bounded watcher so delayed disk overwrite after metadata still updates the cover.
                if (prev && prev.coverFile === parsed.coverFile) {
                    const prevKey = (prev && prev.coverKey) || (this.cover && this.cover.id) || '';
                    this._startCoverFileWatch(slot.inst, parsed.coverFile, prevKey);
                } else {
                    this._clearCoverFileWatch();
                }
                this._loadCoverFile(parsed.coverFile, true, slot.inst);
            } else if ((!this.cover || this._coverPending) && !sameFileInFlight) {
                // Share a single in-flight read/decode across rapid lyric updates for the same track & file.
                this._loadCoverFile(parsed.coverFile, true, slot.inst);
            } else if (this._staleCoverGuard && !sameFileInFlight) {
                // Low-rate fs.stat late-arrival check (catches >7s delayed cover overwrites without readFile storm).
                this._checkStaleCoverGuard(slot.inst, parsed.coverFile, now);
            }
        } else if (explicitTrackChange) {
            this._scheduleCoverRefetch({ inst: slot.inst });
        } else if (!this.cover && !this._pendingDecode && !this._coverFileInFlight && !this._hasRefetchCycleFor(slot.inst)) {
            this._scheduleCoverRefetch({ inst: slot.inst });
        }
        if (prevTrack !== nextTrack || !prev) {
            this._notifyMediaChange('mp_meta');
        }
    }

    feedMediaPlayerTime(v, nowMs, instName) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const t = parseTimeStruct(v);
        if (!t) return;
        const slot = this._getMpSlot(instName);
        const prevTime = slot.time;
        const durationChanged = Boolean(prevTime && Math.abs(t.totalSec - prevTime.totalSec) > 1.5);
        const trackRestarted = Boolean(prevTime && prevTime.elapsedSec > 8 && t.elapsedSec < 4);
        if (!slot._mpDriftState) slot._mpDriftState = { count: 0, lastAt: 0 };
        const isStreamDrift = Boolean(durationChanged && !trackRestarted && this._isStreamingDurationDrift(prevTime, t, now, slot._mpDriftState));
        slot.time = { elapsedSec: t.elapsedSec, totalSec: t.totalSec, atMs: now };
        slot.timeAt = now;
        slot.updatedAt = Math.max(slot.updatedAt, now);

        const activeMp = this._pickActiveMp();
        if (activeMp && activeMp.playing === true && activeMp.inst !== slot.inst) {
            return;
        }
        if (!this._canMpOwnCover(slot.inst, slot.meta)) {
            return;
        }
        this.time = slot.time;
        if (!this._activeMpInst) this._activeMpInst = slot.inst;
        if (prevTime && (t.elapsedSec - prevTime.elapsedSec) > 0.15 && (now - prevTime.atMs) < 15000) {
            this._mpTimeAdvCount++;
            if (slot.playing !== false && !this.playing) {
                this.playing = true;
                this._notifyMediaChange('mp_play');
            }
        } else if (prevTime && Math.abs(t.elapsedSec - prevTime.elapsedSec) <= 0.15 && !durationChanged && (now - prevTime.atMs) >= 2500 && slot.playing !== true && this.playing) {
            this.playing = false;
            this._notifyMediaChange('mp_pause');
        }
        if (isStreamDrift) {
            if (this.coverQueryStats) this.coverQueryStats.streamDriftSuppressed++;
        } else if (durationChanged || trackRestarted) {
            if (trackRestarted) this._clearEmptyCoverLock();
            const prevKey = (slot.meta && slot.meta.coverKey) || (this.cover && this.cover.id) || '';
            this._markTrackChanged('mp_prog');
            if (slot.meta && slot.meta.coverFile) {
                // Open a bounded post-reset watch (4 ticks over ~1.6s) so any arrival order of
                // new title / old last lyric / delayed file overwrite updates the cover once.
                this._startCoverFileWatch(slot.inst, slot.meta.coverFile, prevKey);
                this._loadCoverFile(slot.meta.coverFile, true, slot.inst);
            } else {
                this._clearCoverFileWatch();
                this._scheduleCoverRefetch();
            }
        }
    }

    _recordBcDiag(entry) {
        if (!this._bcDiag) this._bcDiag = [];
        this._bcDiag.push(entry);
        if (this._bcDiag.length > 40) this._bcDiag.shift();
    }

    getBcDiag() {
        return Array.isArray(this._bcDiag) ? this._bcDiag.slice() : [];
    }

    triggerBcClick(reason, nowMs, meta) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const src = reason || 'bc';
        const m = meta || {};
        const isStalk = src.indexOf('stalk_') === 0;
        const isKombi = src === 'kombi_sel';
        const diagBase = {
            ts: now,
            src,
            edge: 'click',
            downAt: typeof m.downAt === 'number' ? m.downAt : 0,
            upAt: typeof m.upAt === 'number' ? m.upAt : now,
            heldMs: typeof m.heldMs === 'number' ? m.heldMs : -1,
            raw: typeof m.raw === 'number' ? m.raw : -1,
        };
        if (isKombi && this._bcPrimaryChannel && this._bcPrimaryClickAt > 0 && now >= this._bcPrimaryClickAt && (now - this._bcPrimaryClickAt) < 1200) {
            this._recordBcDiag(Object.assign({}, diagBase, { accepted: false, reason: 'kombi_suppressed_by_stalk', pageIndex: this.pageIndex, bcStep: this.bcStep }));
            return false;
        }
        const minGapMs = (this.lastBcSource && this.lastBcSource !== src) ? 1200 : 160;
        if (this.lastBcAt > 0 && now >= this.lastBcAt && (now - this.lastBcAt) < minGapMs) {
            this._recordBcDiag(Object.assign({}, diagBase, { accepted: false, reason: (this.lastBcSource !== src ? 'cross_source_debounce' : 'same_source_debounce'), pageIndex: this.pageIndex, bcStep: this.bcStep }));
            return false;
        }
        if (isStalk) {
            const chKey = src.slice(6);
            if (!this._bcPrimaryChannel) {
                this._bcPrimaryChannel = chKey;
            }
            if (chKey === this._bcPrimaryChannel) {
                this._bcPrimaryClickAt = now;
            }
        }
        this.lastBcAt = now;
        this.bcClicks++;
        this.bcStep++;
        this.lastBcSource = src;
        this.pageIndex = (this.pageIndex + 1) % PAGES.length;
        this._recordBcDiag(Object.assign({}, diagBase, { accepted: true, reason: 'accepted', pageIndex: this.pageIndex, bcStep: this.bcStep }));
        if (typeof this.onBcClick === 'function') {
            try { this.onBcClick(this.bcStep, src); } catch (e) { /* ignore listener errors */ }
        }
        return true;
    }

    feedKombiSelection(v, nowMs) {
        if (!isObj(v)) return false;
        const c1 = typeof v.statusActivationInstrumentPackContent === 'number' && v.statusActivationInstrumentPackContent < 65535
            ? v.statusActivationInstrumentPackContent : null;
        const c2 = typeof v.statusActivationInstrumentPackBC === 'number' && v.statusActivationInstrumentPackBC < 2147483647
            ? v.statusActivationInstrumentPackBC : null;
        if (c1 === null && c2 === null) return false;
        this.rawKombiSel = String(c1) + ':' + String(c2);
        // Track statusActivationInstrumentPackBC (c2) exclusively whenever available:
        // statusActivationInstrumentPackContent (c1) changes automatically while driving
        // (drive mode banners, ACC, nav popups, Check Control) without pressing the BC button!
        if (c2 !== null) {
            this._kombiBcSeen = true;
            if (this._kombiBcBase === null) {
                this._kombiBcBase = c2;
                return false;
            }
            if (c2 !== this._kombiBcBase) {
                this._kombiBcBase = c2;
                return this.triggerBcClick('kombi_sel', nowMs);
            }
            return false;
        }
        if (this._kombiBcSeen) return false;
        const sig = String(c1);
        if (this._kombiSelBase === null) {
            this._kombiSelBase = sig;
            return false;
        }
        if (sig !== this._kombiSelBase) {
            this._kombiSelBase = sig;
            return this.triggerBcClick('kombi_sel', nowMs);
        }
        return false;
    }

    feedTurnSignal(v, nowMs) {
        if (!isObj(v)) return;
        this._lastTurnSignalAt = typeof nowMs === 'number' ? nowMs : Date.now();
    }

    feedStalk(v, nowMs, channel) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const raw = isObj(v) ? v.operationColumnStalks : v;
        if (typeof raw !== 'number' || !isFinite(raw) || raw < 0 || raw >= 255) return false;
        this.rawStalk = raw;
        const chKey = channel || 'default';
        // Real BMW iDrive 7 (KOMBI4) hardware-verified bitmask on de.bmw.body.Light.IndicatorSteeringColumn:
        //   0x01 (1) = turn left, 0x02 (2) = turn right, 0x04 (4) = high-beam flash (Lichthupe),
        //   0x08 (8) = steady high beam, 0x40 (64) = BC button!
        const bcPressed = (raw & 0x40) !== 0;
        let st = this._stalkChannels[chKey];
        if (!st) {
            st = { bcDown: bcPressed, downAt: bcPressed ? now : 0, lastRecvAt: now };
            this._stalkChannels[chKey] = st;
            this._stalkRest = raw;
            return false;
        }
        st.lastRecvAt = now;
        // Ignore if HBA button is actively pressed on the same event object
        if (isObj(v)) {
            const hba = String(v.statusPushButtonMainBeamAssistant || '').toUpperCase();
            if (hba && /GEDRUECKT|PRESSED|ACTIVE|ON/.test(hba) && !/KEINE|NOT|INACTIVE|OFF/.test(hba)) {
                st.bcDown = false;
                return false;
            }
        }
        // Stable primary channel selection: primary is confirmed ONLY on an actual valid BC edge.
        // While primary is actively alive (<=10s), secondary channel updates its own edge state but
        // never triggers a duplicate click regardless of delay; if primary is silent >10s, promote
        // secondary and rebuild its baseline without firing on the transition packet.
        if (this._bcPrimaryChannel && this._bcPrimaryChannel !== chKey) {
            const prim = this._stalkChannels[this._bcPrimaryChannel];
            const primSilent = !prim || (now - (prim.lastRecvAt || 0)) > 10000;
            if (primSilent) {
                const prevDownAt = st.bcDown ? st.downAt : 0;
                this._bcPrimaryChannel = chKey;
                this._bcPrimaryLastAt = now;
                st.bcDown = bcPressed;
                st.downAt = bcPressed ? now : 0;
                this._recordBcDiag({ ts: now, src: 'stalk_' + chKey, edge: 'takeover_rebaseline', downAt: prevDownAt, upAt: bcPressed ? 0 : now, heldMs: prevDownAt ? (now - prevDownAt) : -1, raw, accepted: false, reason: 'primary_silent', pageIndex: this.pageIndex, bcStep: this.bcStep });
                return false;
            }
            if (bcPressed) {
                if (!st.bcDown) {
                    st.bcDown = true;
                    st.downAt = now;
                    this._recordBcDiag({ ts: now, src: 'stalk_' + chKey, edge: 'press', downAt: now, upAt: 0, heldMs: -1, raw, accepted: false, reason: 'secondary_shadow', pageIndex: this.pageIndex, bcStep: this.bcStep });
                }
                return false;
            }
            if (st.bcDown) {
                const downAt = st.downAt;
                const heldMs = now - downAt;
                st.bcDown = false;
                this._recordBcDiag({ ts: now, src: 'stalk_' + chKey, edge: 'release', downAt, upAt: now, heldMs, raw, accepted: false, reason: 'secondary_suppressed_by_primary', pageIndex: this.pageIndex, bcStep: this.bcStep });
            }
            return false;
        }
        if (this._bcPrimaryChannel === chKey) {
            this._bcPrimaryLastAt = now;
        }
        if (bcPressed) {
            if (!st.bcDown) {
                st.bcDown = true;
                st.downAt = now;
                this._recordBcDiag({ ts: now, src: 'stalk_' + chKey, edge: 'press', downAt: now, upAt: 0, heldMs: -1, raw, accepted: false, reason: 'down', pageIndex: this.pageIndex, bcStep: this.bcStep });
            }
            return false;
        }
        // BC bit (0x40) released: short tap (<= 1200ms) counts as BC click; long press (> 1200ms trip reset) ignored
        if (st.bcDown) {
            const downAt = st.downAt;
            const heldMs = now - downAt;
            st.bcDown = false;
            if (heldMs >= 0 && heldMs <= 1200) {
                if (!this._bcPrimaryChannel) {
                    this._bcPrimaryChannel = chKey;
                    this._bcPrimaryLastAt = now;
                }
                return this.triggerBcClick('stalk_' + chKey, now, { downAt, upAt: now, heldMs, raw });
            }
            this._recordBcDiag({ ts: now, src: 'stalk_' + chKey, edge: 'release', downAt, upAt: now, heldMs, raw, accepted: false, reason: 'long_or_stale_release', pageIndex: this.pageIndex, bcStep: this.bcStep });
        }
        return false;
    }

    _computeProgress(nowMs, effectivePlaying) {
        if (!this.time || !(this.time.totalSec > 0)) return null;
        const isPlay = effectivePlaying !== undefined ? Boolean(effectivePlaying) : this.playing;
        const addSec = isPlay ? Math.max(0, (nowMs - this.time.atMs) / 1000) : 0;
        const elapsedSec = Math.min(this.time.totalSec, Math.max(0, this.time.elapsedSec + addSec));
        const totalSec = this.time.totalSec;
        return {
            elapsedSec,
            totalSec,
            remainSec: Math.max(0, totalSec - elapsedSec),
            frac: totalSec > 0 ? Math.min(1, Math.max(0, elapsedSec / totalSec)) : 0,
        };
    }

    demoSnapshot(nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const totalSec = 208;
        const elapsedSec = ((now / 1000) % totalSec);
        return {
            active: true,
            everActive: true,
            playing: true,
            source: 'CarPlay',
            title: 'Midnight City',
            artist: 'M83',
            album: "Hurry Up, We're Dreaming",
            elapsedSec,
            totalSec,
            remainSec: totalSec - elapsedSec,
            frac: elapsedSec / totalSec,
            cover: getDemoCover(),
            coverRev: 1,
            trackSinceMs: 0,
            titleSinceMs: 0,
            rawShape: 'DEMO',
            page: PAGES[this.pageIndex] || 'media',
            bcStep: this.bcStep,
            bcClicks: this.bcClicks,
            lastBcSource: this.lastBcSource,
            rawStalk: this.rawStalk,
            rawKombiSel: this.rawKombiSel,
        };
    }

    snapshot(nowMs, isDemo) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        if (isDemo) return this.demoSnapshot(now);
        if (this._hmiEmptySince && now - this._hmiEmptySince >= 5000) {
            this._clearDisconnectedMedia(now);
        }
        if (this._coverClearAt && now >= this._coverClearAt) {
            this._coverClearAt = 0;
            this.cover = null;
            this.coverRev++;
            this._coverUpdatedAt = 0;
        }

        let title = '';
        let artist = '';
        const hmiInfo = this._resolveHmiTrack();
        const h = hmiInfo.h;
        const hArtistNorm = hmiInfo.hArtistNorm;
        const hmiMainMatchesH = hmiInfo.hmiMainMatchesH;
        const mainTitleCand = hmiInfo.mainTitleCand;
        const activeMp = this._pickActiveMp();
        const m = activeMp ? activeMp.meta : this.mpMeta;
        const mAt = activeMp ? (activeMp.metaAt || 0) : (this.mpUpdatedAt || 0);
        const mPlaying = Boolean(activeMp && activeMp.playing === true);
        const mPaused = Boolean(activeMp && activeMp.playing === false);
        const hAt = this._hmiMetaAt || 0;
        const mpMatchesHmi = Boolean(h && m && m.explicitTitle && this._mpMatchesHmiTrack(m, mPlaying, hmiInfo));
        const mpFresherThanHmi = Boolean(m && m.title && (
            !h ||
            (mPlaying && (!h.explicitTitle || mAt >= hAt)) ||
            (mAt > hAt && mpMatchesHmi) ||
            (mAt > hAt && !h.explicitTitle && !mainTitleCand && !mPaused)
        ));
        let usedMp = false;
        if (mpFresherThanHmi) {
            usedMp = true;
            title = m.title;
            artist = m.artist || (h ? (hArtistNorm || h.artist || (!h.explicitTitle ? h.title : '')) : '') || m.album || '';
        } else if (h && h.explicitTitle) {
            title = h.title;
            artist = h.artist || (mpMatchesHmi ? m.artist : '');
        } else if (m && m.explicitTitle && m.title && (!h || mpMatchesHmi || mPlaying) && (!h || m.title !== h.album)) {
            usedMp = true;
            title = m.title;
            artist = m.artist || hArtistNorm || (h ? h.artist : '') || '';
        } else if (m && m.title && (!h || mpMatchesHmi)) {
            usedMp = true;
            title = m.title;
            artist = m.artist || hArtistNorm || (h ? h.title : '') || '';
        } else if (h && mainTitleCand) {
            title = mainTitleCand;
            artist = hArtistNorm || h.artist || '';
        } else if (h && this.hmiMainThird && hmiMainMatchesH && h.firstType === 'ARTIST' && this.hmiMainThird !== h.album) {
            title = this.hmiMainThird;
            artist = h.title || h.artist || '';
        } else if (h) {
            title = h.title;
            artist = h.artist || '';
        } else if (m) {
            usedMp = true;
            title = m.title;
            artist = m.artist || m.album || '';
        } else if (this.hmiMain && (this.hmiMain.l1 || this.hmiMain.l3)) {
            title = this.hmiMain.l3 || this.hmiMain.l1;
            artist = this.hmiMain.l3 ? (this.hmiMain.l1 || this.hmiMain.l2 || '') : (this.hmiMain.l2 || '');
        }

        const trackIdent = (h && h.trackId !== null && h.trackId !== undefined)
            ? ('ID:' + h.trackId)
            : (artist ? ('A:' + artist) : ('T:' + title));
        if (title && trackIdent !== this.trackKey) {
            if (this.trackKey || !this.trackSinceMs) {
                this.trackSinceMs = now;
            }
            this.trackKey = trackIdent;
        } else if (!title) {
            this.trackKey = '';
        }

        if (title && title !== this.titleKey) {
            this.titleKey = title;
            this.titleSinceMs = now;
        } else if (!title) {
            this.titleKey = '';
            this.titleSinceMs = 0;
        }

        const active = Boolean(title);
        const explicitMpPaused = Boolean(
            activeMp &&
            activeMp.playing === false &&
            activeMp.inst === this._activeMpInst &&
            !(this._hmiProgAdvAt > activeMp.stateAt + 300)
        );
        const hmiSilentPause = Boolean(
            this.playing &&
            !mPlaying &&
            this.time &&
            (now - this.time.atMs) >= 3500
        );
        const effectivePlaying = this.playing && !explicitMpPaused && !hmiSilentPause;
        const prog = active ? this._computeProgress(now, effectivePlaying) : null;

        let rawAlbum = '';
        if (mpFresherThanHmi) {
            rawAlbum = (m && m.album) || (mpMatchesHmi && h ? h.album : '') || '';
        } else if (h) {
            rawAlbum = h.album || (mpMatchesHmi && m ? m.album : '') || '';
        } else if (m) {
            rawAlbum = m.album || '';
        }
        const album = (rawAlbum && rawAlbum !== title && rawAlbum !== artist) ? rawAlbum : '';

        const mpOwnsTrack = Boolean(activeMp && (usedMp || mpMatchesHmi || mPlaying || !h));
        const resolvedSource = mpOwnsTrack
            ? activeMp.source
            : ((this.source && (!activeMp || this.source !== activeMp.source)) ? this.source : 'HMI');
        const foreignHmiCoverOnMp = Boolean(
            mpOwnsTrack && mPlaying && activeMp && this._coverOwnerInst === '' &&
            h && m && !this._mpMatchesHmiTrack(m, false, hmiInfo)
        );
        const resolvedCover = !active ? null : (((this._coverOwnerInst && !mpOwnsTrack) || foreignHmiCoverOnMp) ? null : this.cover);

        return {
            active,
            coverCacheBytes: this.coverCache.reduce((n, c) => n + (c.cover && c.cover.d ? c.cover.d.byteLength : 0), 0),
            mpRawCoverBytes: this._mpRawCoverBytes(),
            everActive: Boolean(this._everActive || active),
            playing: effectivePlaying,
            source: resolvedSource,
            title,
            artist,
            album,
            elapsedSec: prog ? prog.elapsedSec : null,
            totalSec: prog ? prog.totalSec : null,
            remainSec: prog ? prog.remainSec : null,
            frac: prog ? prog.frac : null,
            cover: resolvedCover,
            coverRev: this.coverRev,
            trackSinceMs: this.trackSinceMs || now,
            titleSinceMs: this.titleSinceMs || this.trackSinceMs || now,
            trackBoundaryKey: [this._trackGen || 0, resolvedSource, activeMp ? activeMp.inst : '', artist, (m && m.explicitAlbum) ? m.album : ((h && h.explicitAlbum) ? h.album : ''), prog ? Math.floor(prog.totalSec) : -1].join('|'),
            rawShape: h ? h.shape : (m ? (activeMp ? activeMp.source : 'CarPlayMeta') : '--'),
            page: PAGES[this.pageIndex] || 'media',
            bcStep: this.bcStep,
            bcClicks: this.bcClicks,
            lastBcSource: this.lastBcSource,
            bcDiag: this.getBcDiag(),
            rpcStats: Object.assign({}, this.rpcStats),
            rawStalk: this.rawStalk,
            rawKombiSel: this.rawKombiSel,
        };
    }

    start(ctx, log, opts) {
        this._stopped = false;
        const o = opts || {};
        if (!ctx || !ctx.signals || typeof ctx.signals.watch !== 'function') return;

        const addSub = (p, onReady) => {
            if (p && typeof p.then === 'function') {
                p.then((r) => {
                    if (!r) return;
                    if (this._stopped) {
                        try { if (r.shutdown) r.shutdown(); } catch (e) { /* ignore */ }
                        return;
                    }
                    this._subs.push(r);
                    if (onReady) onReady(r);
                }).catch(() => {});
            } else if (p) {
                this._subs.push(p);
                if (onReady) onReady(p);
            }
        };

        try {
            addSub(ctx.signals.watch(
                'de.bmw.infotainment.hmi.hmimediastate.HmiMediaState',
                'HMI_CID',
                {
                    playerMetadata: (v) => this.feedHmiMetadata(v, Date.now()),
                    mainMenuMetadata: (v) => this.feedHmiMainMenuMetadata(v),
                    trackProgress: (v) => this.feedHmiProgress(v, Date.now()),
                    coverArt: (v) => this.feedHmiCoverArt(v, false),
                    menu: (v) => this.feedHmiMenu(v),
                },
                log
            ), (r) => { this._hmiSub = r; });
        } catch (e) { /* optional */ }

        try {
            let tunerInst = '1';
            if (ctx.signals && typeof ctx.signals.loadConfig === 'function') {
                const tCfg = ctx.signals.loadConfig('de.bmw.infotainment.tuner.fmamdab.tunerfmamdab.TunerFmAmDab');
                if (tCfg && tCfg.instances && typeof tCfg.instances === 'object') {
                    const tKeys = Object.keys(tCfg.instances);
                    if (tKeys.length) tunerInst = tKeys[0];
                }
            }
            addSub(ctx.signals.watch(
                'de.bmw.infotainment.tuner.fmamdab.tunerfmamdab.TunerFmAmDab',
                tunerInst,
                {
                    currentStationFmDabAm: (v) => this.feedTunerStation(v, false),
                },
                log
            ), (r) => {
                if (r && r.proxy && typeof r.proxy.getValue === 'function') {
                    r.proxy.getValue('currentStationFmDabAm', 2500).then((v) => {
                        if (!this._stopped && v) this.feedTunerStation(v, false);
                    }).catch(() => {});
                }
            });
        } catch (e) { /* optional */ }

        const mpInsts = discoverMediaPlayerInstances(ctx.signals);
        for (let i = 0; i < mpInsts.length; i++) {
            const inst = mpInsts[i];
            try {
                addSub(ctx.signals.watch(
                    'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer',
                    inst,
                    {
                        currentItemMetadata: (v) => this.feedMediaPlayerMetadata(v, Date.now(), inst),
                        currentItemTime: (v) => this.feedMediaPlayerTime(v, Date.now(), inst),
                        playerState: (v) => this.feedMediaPlayerState(v, Date.now(), inst),
                    },
                    log
                ), (r) => {
                    this._mpSubs.push({ inst, sub: r });
                    if (inst === 'CarPlayMedia' || !this._mpSub) this._mpSub = r;
                });
            } catch (e) { /* optional */ }
        }

        if (!o.skipStalk) {
            try {
                addSub(ctx.signals.watch(
                    'de.bmw.body.Light',
                    '1',
                    {
                        StatusFunctionsIndicators: (v) => this.feedTurnSignal(v, Date.now()),
                        IndicatorSteeringColumn: (v) => this.feedStalk(v, Date.now(), 'isc'),
                        IndicatorSteeringColumnComplete: (v) => this.feedStalk(v, Date.now(), 'isc_complete'),
                    },
                    log
                ));
            } catch (e) { /* optional */ }
        }
    }

    stop() {
        this._stopped = true;
        this._sourceEpoch = (this._sourceEpoch || 0) + 1;
        this._refreshBatchSeq++;
        this._boundToken = null;
        this._lastReliableTrackId = null;
        this._lastReliableTrackEpoch = -1;
        this._stableTitle = '';
        this._stableArtist = '';
        this._clearEmptyCoverLock();
        this._refetchCycle = null;
        this._hmiDriftState = { count: 0, lastAt: 0 };
        this._chunkState = null;
        this._decodeSeq++;
        this._pendingDecode = null;
        if (this._decodeTimer) {
            clearTimeout(this._decodeTimer);
            this._decodeTimer = null;
        }
        this._clearNextDecode('stale_gen');
        this._cancelActiveDecode('stale_gen', true);
        if (this._hmiEmptyTimer) {
            clearTimeout(this._hmiEmptyTimer);
            this._hmiEmptyTimer = null;
        }
        this._clearCoverFileWatch();
        this._clearStaleCoverGuard();
        this._sleepResumeGuard = null;
        this._sleepDeferredCover = null;
        this._cancelCoverTimers();
        for (let i = 0; i < this._subs.length; i++) {
            const s = this._subs[i];
            try {
                if (s && typeof s.stop === 'function') s.stop();
                else if (s && typeof s.shutdown === 'function') s.shutdown();
            } catch (e) { /* ignore */ }
        }
        this._subs = [];
        this._mpSubs = [];
        this._hmiSub = null;
        this._mpSub = null;
    }
}

function resolveRightWidgetPage(settingsObj, media, isCharging, bcBase, initPage) {
    const s = settingsObj || {};
    if (!isCharging && s.rightWidgetMode && s.widgetMedia === undefined && s.widgetTrip === undefined && s.widgetTpms === undefined) {
        const legacyMode = s.rightWidgetMode;
        if (legacyMode === 'off') return 'off';
        if (legacyMode === 'media') return 'media';
        if (legacyMode === 'trip') return 'trip';
        if (legacyMode === 'tpms') return 'tpms';
    }
    const allowMedia = s.widgetMedia !== false;
    const allowTrip = s.widgetTrip !== false;
    const allowTpms = Boolean(s.widgetTpms);
    const enabled = [];
    if (isCharging) enabled.push('charging');
    if (allowMedia) enabled.push('media');
    if (allowTrip) enabled.push('trip');
    if (allowTpms) enabled.push('tpms');
    if (!enabled.length) return 'off';

    const activeEnabled = (!isCharging && allowMedia && !(media && (media.active || media.everActive)) && enabled.length > 1)
        ? enabled.filter((p) => p !== 'media')
        : enabled;
    const cycle = activeEnabled.concat(['off']);
    let startOffset = 0;
    if (!isCharging) {
        const pref = s.bcDefaultPage || 'last';
        const wantPage = initPage !== undefined ? initPage : (pref === 'last' ? s.bcLastPage : pref);
        if (wantPage === 'media' || wantPage === 'trip' || wantPage === 'tpms') {
            const wi = cycle.indexOf(wantPage);
            if (wi >= 0) startOffset = wi;
        }
    }
    const stepRaw = (media && typeof media.bcStep === 'number') ? media.bcStep
        : (media && typeof media.bcClicks === 'number' ? media.bcClicks
            : (media && media.page ? Math.max(0, PAGES.indexOf(media.page)) : 0));
    const base = (typeof bcBase === 'number' && isFinite(bcBase)) ? bcBase : 0;
    const relStep = stepRaw - base + startOffset;
    const idx = ((relStep % cycle.length) + cycle.length) % cycle.length;
    return cycle[idx];
}

module.exports = {
    COVER_SIDE,
    PAGES,
    MediaTracker,
    parseHmiPlayerMetadata,
    parseMediaPlayerMetadata,
    parseTimeStruct,
    paginateTitle,
    computeTitleMarquee,
    resolveRightWidgetPage,
    cleanMediaText,
    fnv1aHex,
    normId,
    getDemoCover,
    discoverMediaPlayerInstances,
    sourceLabelForInstance,
    setCoverDiagProbe,
};
