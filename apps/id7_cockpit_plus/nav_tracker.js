'use strict';
/**
 * nav_tracker.js - Read-only navigation & G30 HUD mini-map state tracker.
 *
 * Uses Redline's GuidanceEventList / Guidance maneuver decoders (`redline_nav`) and layers
 * G30-specific capabilities on top:
 *   1. Highway exit badge extraction from `DescriptionElement.icon.text` ("14B") or leading "Exit ...".
 *   2. Highway `passiveManeuver` promotion when a real maneuver follows within 300 m.
 *   3. Exact intersection Mini-Map (Junction View) auto-yield detection without distance hacks:
 *        a) GuidanceRenderedContent HUD view (`HIGH_GUIDING`, `JUNCTION_VIEW`, `CITY_HIGHWAY_MAP`, `TUNNEL`)
 *        b) Live DCSM2 slot table (/run/cluster-render/status.txt, mapped `0x01000200`/`0x01000201`)
 *        c) Lane-guidance-to-minimap clearing on BMW built-in nav + Waze-on-Cluster HUD status
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */

const fs = require('fs');
const {
    decodeEvent: baseDecodeEvent,
    metres,
    straightOn,
    staleThen,
    thenOf,
    enumOf,
    unionOf,
    distOf,
} = require('./redline_nav');

const STALE_MS = 6000;
const QUERY_MS = 1000;
const QUERY_TIMEOUT_MS = 1800;
const PROXY_RETRY_MS = 30000;
const CALL_BACKOFF_MS = 2000;
const FAILS_RECONNECT = 5;
const LANES_MINIMAP_MAX_MS = 18000;
const NO_TURN_FALLBACK_MS = 5000;
const LANE_PROMO_MS = 420;
const MAX_REMAIN_S = 7 * 86400;
const MAX_DIST_M = 10000000;
const DEST_UNIT_M = {
    KM: 1000, KILOMETER: 1000, KILOMETRE: 1000, KILOMETERS: 1000,
    METER: 1, METRE: 1, M: 1, METERS: 1,
    MILE_US: 1609.344, MILE_UK: 1609.344, MILE: 1609.344, MILES: 1609.344, MI: 1609.344,
    YARD: 0.9144, YARDS: 0.9144, YD: 0.9144,
    FEET: 0.3048, FOOT: 0.3048, FT: 0.3048,
};

const DEFAULT_CR_STATUS = '/run/cluster-render/status.txt';
const DEFAULT_WAZE_STATUS = '/run/waze-on-cluster/status.json';
const DEFAULT_BRIDGE_SHM = '/dev/shm/cockpit-carplay-nav.json';
const BRIDGE_STALE_MS = 8000;

function formatBridgeDist(meters) {
    if (typeof meters !== 'number' || !isFinite(meters) || meters < 0) {
        return { dist: '', unit: '', uk: '' };
    }
    if (meters >= 1000) {
        const km = meters / 1000;
        return { dist: km >= 10 ? km.toFixed(0) : km.toFixed(1), unit: 'km', uk: 'km' };
    }
    const rounded = meters < 20 ? Math.max(0, Math.round(meters)) : Math.round(meters / 10) * 10;
    return { dist: String(rounded), unit: 'm', uk: 'm' };
}

const RENDERED_CONTENT_TYPES = [
    'NONE', 'HIGH_GUIDING', 'JUNCTION_VIEW', 'CITY_HIGHWAY_MAP',
    'SIGN_POST_INFO', 'SAPA', 'TUNNEL', 'SCREENSHOT', 'NOTIFY',
];
const DISPLAY_TYPES = ['NONE', 'CID', 'IC', 'HUD'];

const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
function mono() { const t = process.hrtime(); return t[0] * 1000 + t[1] / 1e6; }

function enumName(list, v) {
    if (typeof v === 'string') return list.indexOf(v) >= 0 ? v : null;
    if (typeof v === 'number' && v >= 0 && v < list.length && v === Math.floor(v)) return list[v];
    return null;
}

function safeStr(t) {
    return String(t || '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\s\u00a0\u2000-\u200b\u202f\u205f\u3000]+/g, ' ').trim();
}

const US_STATE_CODES = 'CA|SR|WA|OR|NV|AZ|TX|NY|FL|IL|PA|OH|MI|GA|NC|VA|MA|NJ|CO|UT|MD|MN|WI|IN|MO|TN|SC|AL|LA|KY|OK|CT|IA|KS|AR|MS|NE|NM|ID|HI|NH|ME|RI|MT|DE|SD|ND|AK|VT|WY|WV|DC';

function iconMetaStr(icon) {
    if (!isObj(icon)) return '';
    return [icon.type, icon.iconType, icon.category, icon.style, icon.shieldType, icon.roadClass]
        .filter((v) => v !== null && v !== undefined)
        .map((v) => String(v).toUpperCase())
        .join(' ');
}

function classifyShieldToken(rawText, meta, fromIcon) {
    const s = safeStr(rawText);
    if (!s) return null;
    const mInt = /^(?:INTERSTATE|I)[-\s]?(\d{1,3}[A-Z]?)$/i.exec(s);
    if (mInt) return { kind: 'interstate', num: mInt[1].toUpperCase() };
    const mUs = /^(?:U\.?S\.?(?:\s*(?:HWY|HIGHWAY|ROUTE|RTE))?)[-\s]?(\d{1,3}[A-Z]?)$/i.exec(s);
    if (mUs) return { kind: 'us', num: mUs[1].toUpperCase() };
    const stRe = new RegExp('^(?:' + US_STATE_CODES + '|STATE\\s+ROUTE|HWY|HIGHWAY)[\\-\\s](\\d{1,3}[A-Z]?)$', 'i');
    const mSt = stRe.exec(s);
    if (mSt) return { kind: 'state', num: mSt[1].toUpperCase() };
    const mCnG = /^G(\d{1,4})(?:高速)?$/.exec(s);
    if (mCnG) return { kind: 'cn_g', num: 'G' + mCnG[1] };
    const mCnS = /^S(\d{1,4})(?:高速)?$/.exec(s);
    if (mCnS) return { kind: 'cn_s', num: 'S' + mCnS[1] };
    if (fromIcon) {
        const mEuE = /^E[-\s]?(\d{1,3})$/i.exec(s);
        if (mEuE) return { kind: 'eu_green', num: 'E' + mEuE[1] };
        const mEuA = /^([AM])[-\s]?(\d{1,3})$/i.exec(s);
        if (mEuA) return { kind: 'eu_blue', num: mEuA[1].toUpperCase() + mEuA[2] };
        if (/^\d{1,3}[A-Z]?$/i.test(s)) {
            if (/INTERSTATE/.test(meta)) return { kind: 'interstate', num: s.toUpperCase() };
            if (/STATE/.test(meta)) return { kind: 'state', num: s.toUpperCase() };
            if (/AUTOBAHN|MOTORWAY|FREEWAY/.test(meta)) return { kind: 'eu_blue', num: s.toUpperCase() };
            return { kind: 'us', num: s.toUpperCase() };
        }
    }
    return null;
}

function pushShieldUnique(list, sh) {
    if (!sh || !sh.num || list.length >= 2) return;
    for (let i = 0; i < list.length; i++) {
        if (list[i].kind === sh.kind && list[i].num === sh.num) return;
    }
    list.push(sh);
}

function extractInlineShields(roadStr, shields) {
    if (!roadStr) return '';
    let s = roadStr;
    const patterns = [
        { kind: 'interstate', re: /\b(?:Interstate|I)[-\s](\d{1,3}[A-Z]?)\b/gi },
        { kind: 'us', re: /\bU\.?S\.?(?:\s*(?:Hwy|Highway|Route|Rte))?[-\s](\d{1,3}[A-Z]?)\b/gi },
        { kind: 'state', re: new RegExp('\\b(?:' + US_STATE_CODES + '|State\\s+Route|Hwy)[\\-\\s](\\d{1,3}[A-Z]?)\\b', 'gi') },
    ];
    const hasCjk = /[\u4e00-\u9fff]/.test(s);
    // Collect matches with their string positions so left-to-right highway order is preserved
    const hits = [];
    for (let p = 0; p < patterns.length; p++) {
        const pat = patterns[p];
        pat.re.lastIndex = 0;
        let m;
        while ((m = pat.re.exec(s)) !== null) {
            hits.push({ idx: m.index, end: m.index + m[0].length, kind: pat.kind, num: m[1].toUpperCase() });
        }
    }
    if (hasCjk) {
        const cnPats = [
            { kind: 'cn_g', re: /(^|[^A-Za-z0-9])(G\d{1,4})(?=$|[^A-Za-z0-9])/g },
            { kind: 'cn_s', re: /(^|[^A-Za-z0-9])(S\d{1,4})(?=$|[^A-Za-z0-9])/g },
        ];
        for (let p = 0; p < cnPats.length; p++) {
            const pat = cnPats[p];
            pat.re.lastIndex = 0;
            let m;
            while ((m = pat.re.exec(s)) !== null) {
                const start = m.index + m[1].length;
                hits.push({ idx: start, end: start + m[2].length, kind: pat.kind, num: m[2] });
            }
        }
    }
    if (!hits.length) return s;
    hits.sort((a, b) => a.idx - b.idx);
    const chosen = [];
    let lastEnd = -1;
    for (let i = 0; i < hits.length; i++) {
        if (hits[i].idx < lastEnd) continue;
        const prevLen = shields.length;
        pushShieldUnique(shields, { kind: hits[i].kind, num: hits[i].num });
        if (shields.length > prevLen || shields.some((x) => x.kind === hits[i].kind && x.num === hits[i].num)) {
            chosen.push(hits[i]);
            lastEnd = hits[i].end;
        }
    }
    if (!chosen.length) return s;
    let rebuilt = '';
    let cursor = 0;
    for (let i = 0; i < chosen.length; i++) {
        rebuilt += s.slice(cursor, chosen[i].idx);
        cursor = chosen[i].end;
    }
    rebuilt += s.slice(cursor);
    return rebuilt
        .replace(/\s*([\/,&\-])\s*\1+/g, ' $1 ')
        .replace(/^[\s\/,&\-:]+|[\s\/,&\-:]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function decodeDescription(b, isHighwayExit) {
    const els = b && b.description && Array.isArray(b.description.elements) ? b.description.elements : [];
    let exitBadge = null;
    const shields = [];
    const parts = [];

    for (let i = 0; i < els.length; i++) {
        const el = els[i];
        if (!isObj(el)) continue;
        if (isObj(el.icon) && typeof el.icon.text === 'string') {
            const ic = safeStr(el.icon.text);
            if (!ic) continue;
            const meta = iconMetaStr(el.icon);
            const exMatch = /^(?:EXIT|AUSFAHRT|SORTIE)\s+([0-9]{1,4}[A-Z]?)$/i.exec(ic);
            const cnExMatch1 = /^(?:出口|驶出|駛出)\s*([0-9]{1,4}[A-Z]?|[A-Z][0-9]{0,2})?(?:号|號)?$/i.exec(ic);
            const cnExMatch2 = /^([0-9]{1,4}[A-Z]?|[A-Z])(?:号|號)?出口$/i.exec(ic);
            const isExplicitExit = Boolean(exMatch || cnExMatch1 || cnExMatch2 || /EXIT|AUSFAHRT/.test(meta));
            if (!exitBadge && isExplicitExit) {
                if (cnExMatch1) {
                    exitBadge = cnExMatch1[1] ? ('出口 ' + cnExMatch1[1].toUpperCase()) : '出口';
                } else if (cnExMatch2) {
                    exitBadge = '出口 ' + cnExMatch2[1].toUpperCase();
                } else {
                    exitBadge = (exMatch ? exMatch[1] : ic).toUpperCase();
                }
            } else if (!exitBadge && i === 0 && !/INTERSTATE|HIGHWAY|ROUTE|SHIELD|AUTOBAHN|MOTORWAY/.test(meta) && (
                (isHighwayExit && /^[0-9]{1,4}[A-Z]?$/i.test(ic)) ||
                /^[0-9]{1,4}[A-Z]$/i.test(ic)
            )) {
                exitBadge = ic.toUpperCase();
            } else {
                const sh = classifyShieldToken(ic, meta, true);
                if (sh) {
                    pushShieldUnique(shields, sh);
                } else if (parts[parts.length - 1] !== ic) {
                    parts.push(ic);
                }
            }
        } else if (typeof el.text === 'string') {
            const tx = safeStr(el.text);
            if (tx && parts[parts.length - 1] !== tx) parts.push(tx);
        }
    }

    let road = parts.join(' ').replace(/\s+/g, ' ').trim();
    if (!exitBadge && road) {
        const leadExit = /^(?:EXIT|AUSFAHRT|SORTIE)\s+([0-9]{1,4}[A-Z]?)\b[\s:,\-\/]*(.*)$/i.exec(road);
        if (leadExit) {
            exitBadge = leadExit[1].toUpperCase();
            road = leadExit[2].trim();
        } else {
            const cnLead1 = /^出口\s*([0-9]{1,4}[A-Z]?|[A-Z](?![a-z]))?(?:号|號)?[\s:：,\-\/]*(.*)$/.exec(road);
            const cnLead2 = /^(?:从|從|走)?\s*([0-9]{1,4}[A-Z]?|[A-Z])(?:号|號)?出口(?:驶出|駛出|方向)?[\s:：,\-\/]*(.*)$/.exec(road);
            const cnEmb = /(^|[\s,，\/\-])([0-9]{1,4}[A-Z]?|[A-Z])(?:号|號)?出口(?=$|[\s,，\/\-])/.exec(road);
            if (cnLead1) {
                exitBadge = cnLead1[1] ? ('出口 ' + cnLead1[1].toUpperCase()) : '出口';
                road = cnLead1[2].trim();
            } else if (cnLead2) {
                exitBadge = '出口 ' + cnLead2[1].toUpperCase();
                road = cnLead2[2].trim();
            } else if (cnEmb) {
                exitBadge = '出口 ' + cnEmb[2].toUpperCase();
                road = (road.slice(0, cnEmb.index) + ' ' + road.slice(cnEmb.index + cnEmb[0].length))
                    .replace(/\s+/g, ' ').trim();
            }
        }
    }
    if (road) {
        road = extractInlineShields(road, shields);
    }
    if (!exitBadge && isHighwayExit && /[\u4e00-\u9fff]/.test(road)) {
        exitBadge = '出口';
    }
    return { road, exitBadge, shields };
}

function sanitizeRawMeters(rawD, fmtM) {
    if (!isFinite(rawD) || rawD <= 0 || rawD >= 1000000) return null;
    const m = Math.round(rawD);
    if (typeof fmtM === 'number' && isFinite(fmtM) && fmtM >= 50 && m < 5) return null;
    return m;
}

function nextIntSig(ni) {
    if (!ni) return '';
    return [ni.road || '', ni.dist || '', ni.unit || '', ni.rawMeters != null ? ni.rawMeters : ''].join('|');
}

function decodeEvent(e) {
    const u = unionOf(e);
    if (!u) return null;
    const b = u.body;

    const fd = b && b.formattedDistance;
    const rawD = isObj(fd) ? Number(fd.rawDistance) : NaN;

    if (u.kind === 'passiveManeuver') {
        const d = distOf(b);
        const fmtM = d.dist ? metres(d) : null;
        const rawMeters = sanitizeRawMeters(rawD, fmtM);
        if (!d.dist && rawMeters === null) return null;
        const dtd = Number(b.distanceToDestination);
        const desc = decodeDescription(b, false);
        return {
            kind: 'turn',
            dir: 'STRAIGHT_ON',
            geom: null,
            exit: null,
            exitAngle: null,
            side: null,
            flag: null,
            stop: null,
            passive: true,
            dist: d.dist,
            unit: d.unit,
            uk: d.uk,
            rawMeters,
            road: desc.road,
            exitBadge: desc.exitBadge,
            shields: desc.shields,
            unreliable: b.unreliable === true,
            dtd: isFinite(dtd) && dtd >= 0 ? dtd : null,
        };
    }

    const base = baseDecodeEvent(e);
    if (!base) return null;
    const rawMeters = sanitizeRawMeters(rawD, metres(base));
    if (u.kind === 'intersection' && base.dir === 'NONE' && b && b.turnDirection !== undefined) {
        const altDir = enumOf('TurnDirection', b.turnDirection);
        if (altDir) base.dir = altDir;
    }
    const isHwyExit = base.kind === 'branch' || /^EXIT_/.test(base.geom || '');
    const desc = decodeDescription(b, isHwyExit);
    base.passive = false;
    base.rawMeters = rawMeters;
    base.road = desc.road;
    base.exitBadge = desc.exitBadge;
    base.shields = desc.shields;
    return base;
}

function eventDistMeters(ev) {
    if (!ev) return null;
    const dm = metres(ev);
    if (typeof dm === 'number' && isFinite(dm) && dm >= 0) return dm;
    if (!ev.unreliable && typeof ev.rawMeters === 'number' && isFinite(ev.rawMeters) && ev.rawMeters > 0) {
        return ev.rawMeters;
    }
    return null;
}

function decodeEvents(reply) {
    const out = { ok: false, error: null, events: [], raw: 0, uids: [] };
    if (!isObj(reply)) { out.error = 'no reply'; return out; }
    const err = reply.GuidanceEventListError;
    if (err !== undefined && err !== 'NO_ERROR' && err !== 0) { out.error = String(err); return out; }
    const v = Array.isArray(reply.viewContent) ? reply.viewContent[0] : null;
    const evs = v && Array.isArray(v.eventsInView) ? v.eventsInView : null;
    if (!evs) { out.error = 'no view'; return out; }
    out.ok = true;
    out.raw = evs.length;
    for (let i = 0; i < evs.length; i++) {
        const e = evs[i];
        const body = e && isObj(e.maneuver) ? e.maneuver : e;
        const m = decodeEvent(body);
        if (!m) continue;
        const u = unionOf(body);
        const uid = u && u.body ? Number(u.body.uid) : NaN;
        out.events.push(m);
        out.uids.push(isFinite(uid) ? uid : null);
    }
    if (out.events.length >= 2 && out.events[0].passive && !out.events[1].passive) {
        const d1 = eventDistMeters(out.events[1]);
        if (d1 !== null && d1 <= 300) {
            out.events.shift();
            out.uids.shift();
        }
    }
    return out;
}

function decodeNextIntersection(v) {
    if (!isObj(v)) return null;
    const d = distOf({ formattedDistance: v.distance });
    const desc = decodeDescription({ description: v.intersection }, false);
    const rawD = isObj(v.distance) ? Number(v.distance.rawDistance) : NaN;
    const fmtM = d.dist ? metres(d) : null;
    const rawMeters = sanitizeRawMeters(rawD, fmtM);
    if (!d.dist && !desc.road && rawMeters === null) return null;
    return {
        kind: 'turn',
        dir: 'STRAIGHT_ON',
        geom: null,
        exit: null,
        exitAngle: null,
        side: null,
        flag: null,
        stop: null,
        dist: d.dist,
        unit: d.unit,
        uk: d.uk,
        rawMeters,
        road: desc.road,
        exitBadge: desc.exitBadge,
        shields: desc.shields,
        unreliable: false,
        dtd: null,
    };
}

// A formatted turn label can lag a maneuver by one intersection. Require
// two distinct pairs of fresh distances from the same source & maneuver epoch
// with strictly increasing timestamps and consistent downstream offset.
// Supports both Guidance.nextIntersection (1.8s window) and GuidanceEventList fallback (3.5s window, e.g. Amap CarPlay).
function laneRange(tracker, now, projected) {
    if (!projected) { tracker.rangeSample = null; return null; }
    let span = null, turnAt = -Infinity, maxAge = 1800, turnSrc = '';
    const ni = tracker.nextInt;
    if (ni && !ni.unreliable && Number.isFinite(ni.rawMeters) && ni.rawMeters > 0 &&
        (tracker.nextIntEpoch === undefined || tracker.nextIntEpoch === tracker.laneEpoch) &&
        Number.isFinite(tracker.nextIntAt) &&
        now >= tracker.nextIntAt && now - tracker.nextIntAt <= 1800) {
        span = ni.rawMeters;
        turnAt = tracker.nextIntAt;
        maxAge = 1800;
        turnSrc = 'nextInt';
    } else if (tracker.turn && !tracker.turn.unreliable &&
        (tracker.turnEpoch === undefined || tracker.turnEpoch === tracker.laneEpoch) &&
        Number.isFinite(tracker.turnAt) && now >= tracker.turnAt && now - tracker.turnAt <= 3500) {
        let rawM = null;
        if (Number.isFinite(tracker.turn.rawMeters) && tracker.turn.rawMeters > 0) {
            rawM = tracker.turn.rawMeters;
        } else if (tracker.turn.unit === 'm') {
            rawM = Math.round(metres(tracker.turn) || 0);
        }
        if (Number.isFinite(rawM) && rawM > 0) {
            span = rawM;
            turnAt = tracker.turnAt;
            maxAge = 3500;
            turnSrc = 'events';
        }
    }
    let total = null, destAt = -Infinity, destSrc = '';
    const rf = tracker.rawFinal;
    if (rf && rf.epoch === tracker.laneEpoch && Number.isFinite(rf.total) && rf.total > 0 &&
        now >= rf.at && now - rf.at <= maxAge) {
        total = rf.total;
        destAt = rf.at;
        destSrc = 'rawFinal:' + (rf.src || 'default');
    } else if (turnSrc === 'events' && tracker.finalDest && tracker.finalDest.epoch === tracker.laneEpoch &&
        Number.isFinite(tracker.finalDest.total) && tracker.finalDest.total > 0 &&
        now >= tracker.finalDest.at && now - tracker.finalDest.at <= maxAge) {
        total = tracker.finalDest.total;
        destAt = tracker.finalDest.at;
        destSrc = 'finalDest:' + tracker.finalDest.src;
    }
    const maxSkew = maxAge > 1800 ? 2200 : 1100;
    const maxStep = maxAge > 1800 ? 4500 : 3000;
    const maxDrift = maxAge > 1800 ? 25 : 12;
    if (!turnSrc || !destSrc || !Number.isFinite(span) || span <= 0 || !Number.isFinite(total) || total <= 0 ||
        Math.abs(destAt - turnAt) > maxSkew || span > total || span > 65535) {
        tracker.rangeSample = null;
        return null;
    }
    const pairSrc = turnSrc + '|' + destSrc;
    const prev = tracker.rangeSample;
    // The destination and next turn arrive independently. Wait for both
    // members of the next pair instead of consuming a fresh total too soon;
    // reset confirmation whenever the data source changes.
    if (!prev || prev.src !== pairSrc || (prev.at !== destAt && prev.turnAt !== turnAt)) {
        const offset = total - span;
        const ok = Boolean(prev && prev.src === pairSrc && prev.epoch === tracker.laneEpoch &&
            destAt > prev.at && turnAt > prev.turnAt &&
            destAt - prev.at < maxStep && turnAt - prev.turnAt < maxStep &&
            Math.abs(prev.offset - offset) <= maxDrift &&
            total <= prev.total && span <= prev.span);
        tracker.rangeSample = { src: pairSrc, epoch: tracker.laneEpoch, at: destAt, turnAt, total, span, offset, ok };
    }
    const sample = tracker.rangeSample;
    return sample.ok && sample.src === pairSrc && sample.at === destAt && sample.turnAt === turnAt
        ? { epoch: sample.epoch, total: sample.total, span: sample.span } : null;
}

function decodeDestinationInfo(v) {
    if (!v || typeof v !== 'object') return null;
    const list = Array.isArray(v) ? v : [v];
    let hour = null;
    let min = null;
    let remainSec = null;
    let remainMeters = null;
    for (let i = 0; i < list.length; i++) {
        const w = list[i];
        if (!isObj(w)) continue;
        const at = isObj(w.estimatedArrivalTime) ? w.estimatedArrivalTime : (isObj(w.arrivalTime) ? w.arrivalTime : null);
        const tm = at && isObj(at.time) ? at.time : at;
        if (tm && !tm.invalid && typeof tm.hour === 'number' && isFinite(tm.hour) &&
            typeof tm.minute === 'number' && isFinite(tm.minute) &&
            tm.hour >= 0 && tm.hour <= 23 && tm.minute >= 0 && tm.minute <= 59) {
            hour = Math.floor(tm.hour);
            min = Math.floor(tm.minute);
        }
        const tt = (typeof w.travelTime === 'number' && isFinite(w.travelTime)) ? w.travelTime
            : ((typeof w.timeToDestination === 'number' && isFinite(w.timeToDestination)) ? w.timeToDestination : null);
        if (tt !== null && tt >= 0 && tt < MAX_REMAIN_S) {
            if (tt > 0 || remainSec === null) remainSec = Math.round(tt);
        }
        const fd = isObj(w.formattedDistance) ? w.formattedDistance : (isObj(w.distanceToDestination) ? w.distanceToDestination : null);
        if (fd) {
            if (typeof fd.rawDistance === 'number' && isFinite(fd.rawDistance) && fd.rawDistance >= 0 && fd.rawDistance < MAX_DIST_M) {
                if (fd.rawDistance > 0 || remainMeters === null) remainMeters = Math.round(fd.rawDistance);
            } else if (fd.distance !== undefined && fd.distance !== null) {
                const t = String(fd.distance).trim();
                const num = parseFloat(/^\d{1,3}([, ]\d{3})+$/.test(t) ? t.replace(/[, ]/g, '') : t.replace(',', '.'));
                const mul = DEST_UNIT_M[String(fd.unit || '').toUpperCase()];
                if (isFinite(num) && num >= 0 && mul) {
                    const rm = Math.round(num * mul);
                    if (rm >= 0 && rm < MAX_DIST_M && (rm > 0 || remainMeters === null)) remainMeters = rm;
                }
            }
        }
    }
    if (hour === null && (remainSec === null || remainSec === 0) && (remainMeters === null || remainMeters === 0)) return null;
    return { hour, min, remainSec, remainMeters };
}

function decodeLaneRow(row) {
    if (!isObj(row) || !Array.isArray(row.lanes) || !row.lanes.length) return null;
    const list = (a) => (Array.isArray(a) ? a : []).map((x) => enumOf('TurnDirection', x)).filter((s) => s && s !== 'NONE');
    const lanes = row.lanes.slice(0, 16).map((l) => {
        const lane = isObj(l) ? l : {};
        let follows = list(lane.directionsToFollow);
        const one = enumOf('TurnDirection', lane.directionToFollow) || 'NONE';
        if (one !== 'NONE' && follows.indexOf(one) < 0) follows = [one].concat(follows);
        const others = list(lane.otherDirections).filter((s) => follows.indexOf(s) < 0);
        const rawHi = lane.isHighlighted !== undefined ? lane.isHighlighted : lane.highlight;
        const hi = rawHi === true || Boolean(follows.length && rawHi !== false && rawHi !== 0);
        return {
            follow: follows[0] || 'NONE',
            follows,
            others,
            hi,
            info: enumOf('AdditionalLaneInfo', lane.additionalLaneInfo) || 'NONE',
        };
    });
    const rawRec = row.recommendedCarPositionLaneIndex !== undefined ? row.recommendedCarPositionLaneIndex : row.recommendedLaneIndex;
    const rec = Number(rawRec);
    const validRec = isFinite(rec) && rec >= 0 && rec < lanes.length ? rec : null;
    if (validRec !== null && lanes[validRec] && !lanes[validRec].hi && lanes[validRec].follows.length > 0) {
        lanes[validRec].hi = true;
    }
    const dtd = Number(row.distanceToDestination);
    const len = Number(row.length);
    const uid = (row.uid !== undefined && row.uid !== null && String(row.uid) !== '') ? String(row.uid) : null;
    return {
        uid,
        lanes,
        rec: validRec,
        markers: Array.isArray(row.laneMarkers) ? row.laneMarkers.map((x) => enumOf('LaneMarker', x)) : [],
        dtd: isFinite(dtd) && dtd >= 0 ? dtd : null,
        len: isFinite(len) && len >= 0 ? len : null,
    };
}

function laneRowSig(row) {
    if (!row || !Array.isArray(row.lanes)) return '';
    return row.lanes.map((l) => (l.hi ? '*' : '') + (l.follows || [l.follow]).join('+') + '/' + (l.others || []).join('+') + '/' + l.info).join(',');
}

function isSameLaneRow(a, b, ignoreUid) {
    if (!a || !b) return false;
    if (!ignoreUid && a.uid !== null && b.uid !== null && a.uid === b.uid) return true;
    const sa = laneRowSig(a);
    return Boolean(sa && sa === laneRowSig(b));
}

/**
 * Multi-row currentLaneGuiding decoder:
 *   - Supports both single-row (CarPlay/standard) and BMW's 2-level stacked lane guidance (`rows[0]` immediate
 *     lower row + `rows[1]` upcoming upper tucked row).
 *   - Self-orders by `distanceToDestination` when both rows report distinct valid `dtd` (larger dtd = nearer to car).
 */
function decodeLanes(v) {
    if (!isObj(v) || !Array.isArray(v.rows) || !v.rows.length) return null;
    const rows = [];
    for (let i = 0; i < v.rows.length && rows.length < 2; i++) {
        const dec = decodeLaneRow(v.rows[i]);
        if (dec) rows.push(dec);
    }
    if (!rows.length) return null;
    let primary = rows[0];
    let nextRow = rows.length >= 2 ? rows[1] : null;
    if (nextRow && typeof primary.dtd === 'number' && typeof nextRow.dtd === 'number' && nextRow.dtd > primary.dtd) {
        const tmp = primary;
        primary = nextRow;
        nextRow = tmp;
    }
    return {
        uid: primary.uid,
        lanes: primary.lanes,
        rec: primary.rec,
        markers: primary.markers,
        dtd: primary.dtd,
        len: primary.len,
        next: nextRow,
    };
}

function decodeDart(v) {
    return isObj(v) && isObj(v.maneuver) ? decodeEvent(v.maneuver) : null;
}

function parseHudStatusText(txt) {
    const out = { miniMapScene: false, stockGuidanceScene: false, hudSlots: '', popupSlot: '' };
    if (!txt || typeof txt !== 'string') return out;
    const lines = txt.split(/\r?\n/);
    const slots = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        const hdr = /^slot\s+(0x3[0-9a-f]+)\s+(?:status\s+)?(\d+)\s*:\s*(.*)$/i.exec(line);
        if (!hdr) continue;
        const slotHex = hdr[1].toLowerCase();
        const slotSt = parseInt(hdr[2], 10);
        const entries = hdr[3].split(',');
        const shortEnts = [];
        for (let k = 0; k < entries.length; k++) {
            const em = /0x([0-9a-f]+)\s+class\s+\d+\s+map\s+(\d+)/i.exec(entries[k]);
            if (!em) continue;
            const contentHex = em[1].toLowerCase();
            const contentId = parseInt(contentHex, 16);
            const mapSt = parseInt(em[2], 10);
            const shortContent = contentHex.replace(/^0+/, '') || '0';
            shortEnts.push(shortContent + '@m' + mapSt);
            // Match cluster-render popup_blocks. Cached/parked rows (map 0/3)
            // and stock guidance are not a phone/media list.
            if (/^0x3[27][12]$/.test(slotHex) && contentId && (mapSt === 1 || mapSt === 2) &&
                contentId !== 0x01000200 && contentId !== 0x01000201 &&
                contentId !== 0x01000210 && contentId !== 0x01000211 &&
                contentId !== 0x01000300 && contentId !== 0x01000301 &&
                !(contentId >= 0x01000310 && contentId <= 0x01000314)) out.popupSlot = slotHex;
            if (contentId === 0x01000200 || contentId === 0x01000201) {
                out.stockGuidanceScene = true;
                if (mapSt >= 1 && mapSt <= 3 && (slotSt === 1 || slotSt === 2)) {
                    out.miniMapScene = true;
                }
            } else if (contentId === 0x01000210 || contentId === 0x01000211) {
                out.stockGuidanceScene = true;
            }
        }
        slots.push(slotHex + ' s' + slotSt + ':' + (shortEnts.join(',') || 'empty'));
    }
    out.hudSlots = slots.join(' | ');
    return out;
}

function parseWazeHudShowing(txt) {
    if (!txt || typeof txt !== 'string') return false;
    try {
        const st = JSON.parse(txt);
        if (!st || typeof st !== 'object') return false;
        if (typeof st.hud_state === 'string') return st.hud_state === 'showing';
        if (typeof st.hudState === 'string') return st.hudState === 'showing';
        if (st.state === 'showing' && (st.target === 'hud' || st.target === 'both')) return true;
    } catch (e) { /* ignore */ }
    return false;
}

function decodeRenderedContent(rawContent) {
    const vc = isObj(rawContent) && isObj(rawContent.viewContent) ? rawContent.viewContent : rawContent;
    if (!isObj(vc)) return null;
    const sceneId = typeof vc.ramsesSceneId === 'number' && isFinite(vc.ramsesSceneId) ? vc.ramsesSceneId : 0;
    const rawCt = isObj(vc.type) ? vc.type.contentType : vc.contentType;
    const ct = enumName(RENDERED_CONTENT_TYPES, rawCt) || (typeof rawCt === 'string' && rawCt ? rawCt : 'NONE');
    const isMapType = ct === 'HIGH_GUIDING' || ct === 'JUNCTION_VIEW' || ct === 'CITY_HIGHWAY_MAP' || ct === 'TUNNEL' ||
        (ct !== 'NONE' && (sceneId === 0x01000200 || sceneId === 0x01000201));
    const assoc = isObj(vc.associatedEvent) ? decodeEvent(vc.associatedEvent) : null;
    return { contentType: ct, ramsesSceneId: sceneId, isMapType, assoc };
}

function eventQuery() {
    return {
        viewConfigs: [{
            viewport: {
                startPoint: { anchorPoint: { standardReferencePoint: 'CCP' }, offsets: [] },
                maxElementCount: 10,
                endPoints: [],
                includedTypes: ['INCLUDE_ACTIVE_MANEUVERS', 'INCLUDE_ALONG_MAIN_ROAD', 'INCLUDE_DESTINATIONS', 'INCLUDE_PASSIVE_MANEUVER_JCT'],
            },
            options: [],
            minimumUpdateIntervalMs: 1000,
            segmentItemRasterLength: 100,
        }],
    };
}

class NavTracker {
    constructor(opts) {
        const o = opts || {};
        this.crStatusPath = o.crStatusPath || process.env.CLUSTER_RENDER_STATUS_PATH || DEFAULT_CR_STATUS;
        this.wazeStatusPath = o.wazeStatusPath || process.env.WAZE_STATUS_PATH || DEFAULT_WAZE_STATUS;
        this.bridgeShmPath = o.bridgeShmPath || process.env.COCKPIT_NAV_SHM || DEFAULT_BRIDGE_SHM;
        this.bridgeState = null;
        this.lastBridgePoll = -Infinity;
        this.route = { state: null, provider: null, carplay: false, aa: false, sureSeen: false, resetAt: -Infinity };
        this.turn = null;
        this.turnAt = -Infinity;
        this.turnEpoch = 0;
        this.dart = null;
        this.dartAt = -Infinity;
        this.renderedTurn = null;
        this.renderedTurnAt = -Infinity;
        this.nextInt = null;
        this.nextIntAt = -Infinity;
        this.nextIntEpoch = 0;
        this.nextIntMeters = null;
        this.nextIntMetersAt = -Infinity;
        this.dest = null;
        this.destAt = -Infinity;
        this.finalDest = null;
        this.emptyEventPolls = 0;
        this.zeroRemainSince = 0;
        this._zeroFinalSince = 0;
        this._hadValidFinalDest = false;
        this._destClearedAt = -Infinity;
        this._emptyPollsAfterDestClear = 0;
        this._arrivedSuppressedKey = '';
        this.lanes = null;
        this.lanesAt = -Infinity;
        this.lanePromo = null;
        this.routeEverHadNativeLanes = false;
        this.isSelfInjectingLanes = null;
        this.laneEpoch = 1;
        this.turnKey = '';
        this.lanesSeenForTurn = false;
        this.lanesSwitchedToMiniMap = false;
        this.lanesMiniMapSince = 0;
        this.junctionHoldUntilMs = 0;
        this.lastTurnDistForJunc = null;
        this.lastTurnKeyForJunc = '';
        this.routeActiveSince = 0;
        this.lastValidShowAt = -Infinity;
        this.viewTargets = Object.create(null);
        this.viewStates = Object.create(null);
        this.hudViewSeen = false;
        this.hudRenderedMiniMap = false;
        this.hudRenderedReason = '';
        this.rawNextIntersection = null;
        this.lastStatusPoll = -Infinity;
        this.popupSlot = '';
        this.popupUntil = 0;
        this.dcsmMiniMap = false;
        this.hudSlots = '';
        this.wocHudShowing = false;
        this.lastErr = null;
        this.lastEventRaw = 0;
        this.lastEventCount = 0;
        this.lastEventKinds = [];
        this._subs = [];
        this._elTimer = null;
        this._stopped = false;
    }

    routeSure() {
        const r = this.route;
        return r.state === 'ACTIVE' || r.state === 2 || r.carplay === true || r.aa === true;
    }

    routing() {
        const r = this.route;
        if (r.sureSeen) return this.routeSure();
        return this.routeSure() || (r.provider !== null && r.provider !== undefined && r.provider !== 'NONE' && r.provider !== 0);
    }

    guideSource() {
        const r = this.route;
        if (r.carplay) return 'CAR_PLAY';
        if (r.aa) return 'ANDROID_AUTO';
        const p = r.provider && r.provider !== 'NONE' && r.provider !== 0 ? String(r.provider) : 'BMW';
        if (r.sureSeen && ((p === 'CAR_PLAY' && !r.carplay) || (p === 'ANDROID_AUTO' && !r.aa))) return 'BMW';
        return p;
    }

    phonesMismatch() {
        const r = this.route;
        if (r.carplay === true && r.aa === true) return true;
        return (r.provider === 'CAR_PLAY' && r.aa === true && r.carplay !== true) ||
            (r.provider === 'ANDROID_AUTO' && r.carplay === true && r.aa !== true);
    }

    _keyOf(m) {
        return m ? [m.kind, m.dir, m.geom, m.exit, m.exitAngle, m.road].join('|') : '';
    }

    _noteManeuver(m, nowMs) {
        if (!m) return;
        const k = this._keyOf(m);
        if (k !== this.turnKey) {
            if (this.turnKey !== '' && this.lanesAt <= nowMs - 200) {
                this.lanes = null;
            }
            this.turnKey = k;
            this.lanesSeenForTurn = Boolean(this.lanes);
            this.lanesSwitchedToMiniMap = false;
        }
    }

    _reset(nowMs, keepBmwDart) {
        ++this.laneEpoch;
        this.rawFinal = this.rangeSample = null;
        this.displayLaneKey = '';
        this.turn = null;
        if (!keepBmwDart) {
            this.dart = null;
            this.renderedTurn = null;
            this.nextInt = null;
            this.nextIntEpoch = 0;
            this.nextIntMeters = null;
        }
        this.turnEpoch = 0;
        this.dest = null;
        this.destAt = -Infinity;
        this.finalDest = null;
        this.rawFinal = null;
        this.rangeSample = null;
        this.emptyEventPolls = 0;
        this.zeroRemainSince = 0;
        this._zeroFinalSince = 0;
        this._hadValidFinalDest = false;
        this._destClearedAt = -Infinity;
        this._emptyPollsAfterDestClear = 0;
        this._arrivedSuppressedKey = '';
        this.lanes = null;
        this.lanePromo = null;
        this.routeEverHadNativeLanes = false;
        this.turnKey = '';
        this.lanesSeenForTurn = false;
        this.lanesSwitchedToMiniMap = false;
        this.lanesMiniMapSince = 0;
        this.junctionHoldUntilMs = 0;
        this.lastTurnDistForJunc = null;
        this.lastTurnKeyForJunc = '';
        this.hudRenderedMiniMap = false;
        this.hudRenderedReason = '';
        const vkeys = Object.keys(this.viewStates);
        for (let i = 0; i < vkeys.length; i++) {
            this.viewStates[vkeys[i]] = { contentType: 'NONE', ramsesSceneId: 0, isMapType: false };
        }
        this.route.resetAt = nowMs;
    }

    _isHudView(viewId, st) {
        const tgt = this.viewTargets[viewId];
        if (tgt === 'HUD') return true;
        if (tgt && tgt !== 'HUD') return false;
        if (st && st.ramsesSceneId >= 0x01000200 && st.ramsesSceneId <= 0x010002FF) return true;
        if (st && st.ramsesSceneId >= 0x01000300 && st.ramsesSceneId <= 0x010003FF) return false;
        const vid = String(viewId || '');
        if (/cid|kombi|\bic\b|cluster/i.test(vid)) return false;
        return /hud/i.test(vid);
    }

    _recomputeRenderedHud() {
        let seenHud = false;
        let mapOn = false;
        let reason = '';
        const tKeys = Object.keys(this.viewTargets);
        for (let i = 0; i < tKeys.length; i++) {
            if (this.viewTargets[tKeys[i]] === 'HUD') seenHud = true;
        }
        const sKeys = Object.keys(this.viewStates);
        for (let i = 0; i < sKeys.length; i++) {
            const vid = sKeys[i];
            const st = this.viewStates[vid];
            if (!this._isHudView(vid, st)) continue;
            seenHud = true;
            if (st && st.isMapType) {
                mapOn = true;
                reason = 'bmw_' + String(st.contentType || 'minimap').toLowerCase();
            }
        }
        this.hudViewSeen = seenHud;
        this.hudRenderedMiniMap = mapOn;
        this.hudRenderedReason = reason;
    }

    feedRenderedConfig(viewId, reply) {
        if (!viewId) return;
        const vc = isObj(reply) && isObj(reply.viewConfig) ? reply.viewConfig : reply;
        const rawTgt = isObj(vc) ? vc.targetUI : null;
        let tgt = enumName(DISPLAY_TYPES, rawTgt);
        if ((!tgt || tgt === 'NONE') && isObj(vc) && Array.isArray(vc.options)) {
            for (let i = 0; i < vc.options.length && (!tgt || tgt === 'NONE'); i++) {
                const sc = vc.options[i] && vc.options[i].sceneConfig;
                const ids = sc && Array.isArray(sc.possibleSceneIds) ? sc.possibleSceneIds : [];
                for (let j = 0; j < ids.length; j++) {
                    const id = Number(ids[j]);
                    if (id >= 0x01000200 && id <= 0x010002FF) { tgt = 'HUD'; break; }
                    if (id >= 0x01000300 && id <= 0x010003FF) { tgt = 'IC'; break; }
                }
            }
        }
        if (tgt && tgt !== 'NONE') {
            this.viewTargets[String(viewId)] = tgt;
            this._recomputeRenderedHud();
        }
    }

    feedRenderedContent(viewId, rawContent, nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : mono();
        const vid = String(viewId || 'default');
        const dec = decodeRenderedContent(rawContent);
        if (!dec) return null;
        this.viewStates[vid] = dec;
        if (this._isHudView(vid, dec) && dec.assoc) {
            this.renderedTurn = dec.assoc;
            this.renderedTurnAt = now;
            this._noteManeuver(this.renderedTurn, now);
        } else if (this._isHudView(vid, dec) && dec.contentType === 'NONE') {
            this.renderedTurn = null;
        }
        this._recomputeRenderedHud();
        return dec;
    }

    feedField(src, name, v, nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : mono();
        if (src === 'carplay' && name === 'onScreenChange') {
            const owner = isObj(v) ? v.screenOwner : v;
            const next = owner === 0 || owner === 'PROJECTED' ? 'PROJECTED' :
                owner === 1 || owner === 'NATIVE' ? 'NATIVE' : '';
            if (next && next !== this.screenOwner) {
                this.screenOwner = next;
                this.screenSeq = (this.screenSeq || 0) + 1;
            }
            return;
        }
        const was = this.routing();
        const wasSure = this.routeSure();
        const oldGuide = this.guideSource();

        if (name === 'available') {
            if (v !== false) return;
            if (src === 'carplay') this.route.carplay = false;
            else if (src === 'androidauto') this.route.aa = false;
            else if (src === 'guidance') { this.route.state = null; this.route.provider = null; this.dart = null; this.nextInt = null; }
        } else if (src === 'guidance' && name === 'guidanceState') {
            this.route.state = v;
        } else if (src === 'guidance' && name === 'guidingProvider') {
            this.route.provider = (v === null || v === undefined) ? null : (enumOf('ProjectedModeGuidingProvider', v) || String(v));
        } else if (name === 'projectedGuidanceActive') {
            const act = (isObj(v) && 'projectedGuidanceActive' in v) ? v.projectedGuidanceActive : v;
            if (typeof act === 'boolean') this.route[src === 'carplay' ? 'carplay' : 'aa'] = act;
        } else if (name === 'conclusiveDart') {
            this.dart = decodeDart(v);
            this.dartAt = this.dart ? now : -Infinity;
            if (this.dart) {
                this._arrivedSuppressedKey = '';
                this._noteManeuver(this.dart, now);
            }
        } else if (name === 'currentLaneGuiding') {
            const g = this.guideSource();
            if ((src === 'phone' && g === 'BMW') || (src === 'guidance' && (g === 'CAR_PLAY' || g === 'ANDROID_AUTO') && this.lanes && !decodeLanes(v))) {
                return;
            }
            const decoded = decodeLanes(v);
            if (decoded) {
                const prev = this.lanes;
                if (prev && prev.next) {
                    const genericUid = prev.uid !== null && prev.next.uid !== null && prev.uid === prev.next.uid;
                    const sameAsOldPrimary = isSameLaneRow(prev, decoded, genericUid);
                    const promotedFromUpper = isSameLaneRow(prev.next, decoded, genericUid);
                    if (promotedFromUpper && !sameAsOldPrimary) {
                        this.lanePromo = {
                            startMono: now,
                            durationMs: LANE_PROMO_MS,
                            droppedRow: {
                                lanes: prev.lanes,
                                rec: prev.rec,
                                markers: prev.markers,
                            },
                        };
                    }
                }
                this.lanes = decoded;
                this.lanesAt = now;
                if (!(typeof this.isSelfInjectingLanes === 'function' && this.isSelfInjectingLanes())) {
                    this.routeEverHadNativeLanes = true;
                }
                if (this.turnKey !== '') this.lanesSeenForTurn = true;
                this.lanesSwitchedToMiniMap = false;
                this.lanesMiniMapSince = 0;
            } else {
                if (this.lanes && this.lanesSeenForTurn && this.turnKey !== '' && g === 'BMW' && this.routing()) {
                    const cur = this.currentManeuver(now);
                    const sameSegment = !(typeof this.lanes.dtd === 'number' && cur && typeof cur.dtd === 'number') ||
                        Math.abs(this.lanes.dtd - cur.dtd) <= 350;
                    if (cur && this._keyOf(cur) === this.turnKey && !straightOn(cur) && sameSegment) {
                        this.lanesSwitchedToMiniMap = true;
                        this.lanesMiniMapSince = now;
                    }
                }
                this.lanes = null;
                this.lanePromo = null;
                this.lanesAt = now;
            }
        } else if (name === 'nextIntersection') {
            this.rawNextIntersection = v;
            const prevSig = nextIntSig(this.nextInt);
            const ni = decodeNextIntersection(v);
            this.nextInt = ni;
            if (ni) {
                const sig = nextIntSig(ni);
                if (this._arrivedSuppressedKey && sig !== this._arrivedSuppressedKey) {
                    this._arrivedSuppressedKey = '';
                    this._zeroFinalSince = 0;
                } else if (this._zeroFinalSince > 0 && (now - this._zeroFinalSince >= 8000)) {
                    if (prevSig && sig === prevSig) {
                        if (!this._arrivedSuppressedKey) this._arrivedSuppressedKey = sig;
                    } else {
                        this._arrivedSuppressedKey = '';
                        this._zeroFinalSince = 0;
                    }
                }
                if (this._destClearedAt > -Infinity && now > this._destClearedAt) {
                    this._emptyPollsAfterDestClear = 0;
                }
                this.nextIntAt = now;
                this.nextIntEpoch = this.laneEpoch;
                if (typeof ni.rawMeters === 'number') {
                    this.nextIntMeters = ni.rawMeters;
                    this.nextIntMetersAt = now;
                } else if (ni.dist && ni.unit) {
                    const nm = metres(ni);
                    if (typeof nm === 'number' && isFinite(nm) && nm > 0) {
                        this.nextIntMeters = Math.round(nm);
                        this.nextIntMetersAt = now;
                    } else {
                        this.nextIntMeters = null;
                        this.nextIntMetersAt = -Infinity;
                    }
                } else {
                    this.nextIntMeters = null;
                    this.nextIntMetersAt = -Infinity;
                }
            } else {
                this.nextIntAt = -Infinity;
                this.nextIntEpoch = 0;
                this.nextIntMeters = null;
                this.nextIntMetersAt = -Infinity;
            }
        } else if (name === 'waypoints' || name === 'finalDestinationInfo' || name === 'nextDestinationInfo') {
            if (!this.routing() || this.phonesMismatch()) return;
            const isFinalSrc = name === 'waypoints' || name === 'finalDestinationInfo';
            const last = isFinalSrc ? (Array.isArray(v) ? v[v.length - 1] : v) : null;
            if (isFinalSrc) {
                const dist = last && (last.formattedDistance || last.distanceToDestination);
                const metresLeft = dist && dist.rawDistance;
                this.rawFinal = Number.isFinite(metresLeft) && metresLeft>0 && metresLeft<=1000000 ?
                    {at:now,epoch:this.laneEpoch,total:Math.round(metresLeft),src:name} : null;
                const lastDi = last ? decodeDestinationInfo(last) : null;
                this.finalDest = (lastDi && Number.isFinite(lastDi.remainMeters) && lastDi.remainMeters > 0)
                    ? { at: now, epoch: this.laneEpoch, total: Math.round(lastDi.remainMeters), src: name }
                    : null;
            }
            const di = decodeDestinationInfo(v);
            if (di) {
                if (src === 'guidance' && name === 'nextDestinationInfo' && this.dest && (now - this.destAt < 3000)) {
                    // Prefer ProjectedModeGuiding.waypoints or Guidance.finalDestinationInfo when fresh
                } else {
                    this.dest = di;
                    this.destAt = now;
                    if (di.remainMeters === 0 && (di.remainSec === null || di.remainSec <= 0)) {
                        if (!this.zeroRemainSince) this.zeroRemainSince = now;
                        if (isFinalSrc && !this._zeroFinalSince) this._zeroFinalSince = now;
                    } else {
                        this.zeroRemainSince = 0;
                        this._zeroFinalSince = 0;
                        this._destClearedAt = -Infinity;
                        this._emptyPollsAfterDestClear = 0;
                        this._arrivedSuppressedKey = '';
                        if (isFinalSrc) this._hadValidFinalDest = true;
                    }
                }
            } else if (isFinalSrc) {
                // Explicit empty destination list on arrival -> clear stale ETA immediately
                this.dest = null;
                this.destAt = -Infinity;
                this.finalDest = null;
                this.zeroRemainSince = 0;
                this._zeroFinalSince = 0;
                if (this._hadValidFinalDest) {
                    this._destClearedAt = now;
                    this._emptyPollsAfterDestClear = 0;
                    this._hadValidFinalDest = false;
                }
            }
        }

        if (this.routeSure()) this.route.sureSeen = true;
        if (name === 'projectedGuidanceActive') {
            const act = (isObj(v) && 'projectedGuidanceActive' in v) ? v.projectedGuidanceActive : v;
            if (act === false && this.route.provider === (src === 'carplay' ? 'CAR_PLAY' : 'ANDROID_AUTO')) {
                this.route.sureSeen = true;
            }
        }

        const is = this.routing();
        if (is && !was) this.routeActiveSince = now;
        const keepBmwDart = Boolean(is && this.guideSource() === 'BMW' && (this.route.state === 'ACTIVE' || this.route.state === 2));
        if ((was && !is) || (wasSure && !this.routeSure()) || this.guideSource() !== oldGuide) {
            this._reset(now, keepBmwDart);
        }
    }

    feedEvents(reply, nowMs, askedAt) {
        const now = typeof nowMs === 'number' ? nowMs : mono();
        if (typeof askedAt === 'number' && askedAt < this.route.resetAt) return { ok: false, stale: true };
        const r = decodeEvents(reply);
        const v0 = isObj(reply) && Array.isArray(reply.viewContent) ? reply.viewContent[0] : null;
        const rawEvs = v0 && Array.isArray(v0.eventsInView) ? v0.eventsInView : [];
        this.lastEventRaw = rawEvs.length;
        this.lastEventCount = r.events.length;
        this.lastEventKinds = rawEvs.slice(0, 4).map((e) => {
            const body = e && isObj(e.maneuver) ? e.maneuver : e;
            const u = unionOf(body);
            return u ? u.kind : '?';
        });
        if (!r.ok) { this.lastErr = r.error; return r; }
        this.lastErr = null;
        if (r.events[0]) {
            this.emptyEventPolls = 0;
            this._arrivedSuppressedKey = '';
            this.turn = Object.assign({}, r.events[0], {
                then: staleThen(r.uids) ? null : thenOf(r.events[0], r.events[1]),
            });
            this.turnAt = now;
            this._noteManeuver(this.turn, now);
            this.turnEpoch = this.laneEpoch;
        } else {
            this.emptyEventPolls++;
            if (this._destClearedAt > -Infinity) this._emptyPollsAfterDestClear++;
            this.turn = null;
            this.turnAt = now;
            this.turnEpoch = 0;
            const niExpired = (now - this.nextIntAt > STALE_MS);
            const arrivedAfterNi = (this._emptyPollsAfterDestClear >= 3 && this._destClearedAt >= this.nextIntAt);
            if ((niExpired || arrivedAfterNi) && (now - this.dartAt > STALE_MS) && (now - this.renderedTurnAt > STALE_MS)) {
                this.nextInt = null;
                this.nextIntEpoch = 0;
                this.nextIntMeters = null;
                this.nextIntMetersAt = -Infinity;
                this.nextIntAt = -Infinity;
            }
        }
        return r;
    }

    _withLanePromo(lanesIn, nowMs) {
        if (!lanesIn) return null;
        let lanesOut = lanesIn;
        if (this.lanePromo) {
            const elapsed = nowMs - this.lanePromo.startMono;
            if (elapsed >= 0 && elapsed < this.lanePromo.durationMs) {
                lanesOut = Object.assign({}, lanesOut, {
                    anim: {
                        t: elapsed / this.lanePromo.durationMs,
                        droppedRow: this.lanePromo.droppedRow,
                    },
                });
            } else if (elapsed >= this.lanePromo.durationMs) {
                this.lanePromo = null;
            }
        }
        return lanesOut;
    }

    currentLanes(nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : mono();
        if (!this.lanes) return null;
        const routeAlive = this.route.state === 'ACTIVE' || this.route.state === 2 || this.route.carplay === true || this.route.aa === true;
        if (!routeAlive && (now - this.lanesAt > STALE_MS)) return null;
        if (now - this.lanesAt > LANES_MINIMAP_MAX_MS) return null;
        return this._withLanePromo(this.lanes, now);
    }

    currentManeuver(nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : mono();
        const bmwActive = this.route.state === 'ACTIVE' || this.route.state === 2;
        const routeAlive = bmwActive || this.route.carplay === true || this.route.aa === true;
        const dartOk = this.dart && (now - this.dartAt <= STALE_MS || bmwActive);
        const renOk = this.renderedTurn && (now - this.renderedTurnAt <= STALE_MS || bmwActive);
        const confirmedArrived = Boolean(this._zeroFinalSince > 0 && (now - this._zeroFinalSince >= 8000));
        let niSuppressed = false;
        if (confirmedArrived && !(this.turn && now - this.turnAt <= STALE_MS) && !dartOk && !renOk) {
            if (!this._arrivedSuppressedKey && this.nextInt) {
                this._arrivedSuppressedKey = nextIntSig(this.nextInt);
            }
            if (this.nextInt && this._arrivedSuppressedKey && nextIntSig(this.nextInt) === this._arrivedSuppressedKey) {
                niSuppressed = true;
            }
        }
        const niOk = this.nextInt && routeAlive && !niSuppressed && (now - this.nextIntAt <= 30000);
        let src = '';
        let m = null;
        if (this.turn && now - this.turnAt <= STALE_MS) {
            m = this.turn;
            src = 'events';
        } else if (dartOk) {
            m = this.dart;
            src = 'dart';
        } else if (renOk) {
            m = this.renderedTurn;
            src = 'rendered';
        } else if (niOk) {
            m = this.nextInt;
            src = 'next_int';
        }
        if (!m) return null;
        const lanesOut = this._withLanePromo(this.lanes, now);
        return Object.assign({}, m, { lanes: lanesOut, src });
    }

    _pollStatusFiles(nowWallMs) {
        if (nowWallMs >= this.lastStatusPoll && nowWallMs - this.lastStatusPoll < 250) return;
        if (nowWallMs < this.lastStatusPoll) this.popupUntil = 0;
        this.lastStatusPoll = nowWallMs;
        try {
            const crTxt = fs.readFileSync(this.crStatusPath, 'utf8');
            const parsed = parseHudStatusText(crTxt);
            this.dcsmMiniMap = parsed.miniMapScene;
            this.hudSlots = parsed.hudSlots;
            if (parsed.popupSlot) {
                this.popupSlot = parsed.popupSlot;
                this.popupUntil = nowWallMs + 600;
            }
        } catch (e) {
            this.dcsmMiniMap = false;
            this.hudSlots = '';
        }
        try {
            const wTxt = fs.readFileSync(this.wazeStatusPath, 'utf8');
            this.wocHudShowing = parseWazeHudShowing(wTxt);
        } catch (e) {
            this.wocHudShowing = false;
        }
    }

    _pollBridgeShm(nowWallMs) {
        if (nowWallMs - this.lastBridgePoll < 200) return;
        this.lastBridgePoll = nowWallMs;
        try {
            const raw = fs.readFileSync(this.bridgeShmPath, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && typeof parsed.rxWallMs === 'number' &&
                isFinite(parsed.rxWallMs) && Math.abs(nowWallMs - parsed.rxWallMs) <= BRIDGE_STALE_MS) {
                this.bridgeState = parsed;
            } else {
                this.bridgeState = null;
            }
        } catch (e) {
            this.bridgeState = null;
        }
    }

    snapshot(nowWallMs, nowMonoMs, localClockOffsetMin, junctionTriggerM) {
        const wall = typeof nowWallMs === 'number' ? nowWallMs : Date.now();
        const mNow = typeof nowMonoMs === 'number' ? nowMonoMs : mono();
        this._pollStatusFiles(wall);
        this._pollBridgeShm(wall);

        let routeActive = this.routing() && !this.phonesMismatch();
        let show = routeActive ? this.currentManeuver(mNow) : null;
        const brActive = (this.bridgeState && this.bridgeState.active === true && !this.phonesMismatch()) ? this.bridgeState : null;
        let usedBridge = false;

        // When iOS <17.4 CarPlay phone bridge is actively navigating (and BMW native nav is not actively guiding),
        // give the phone bridge priority so sporadic OEM BMW cruise/intersection hints cannot flicker over it.
        // On iOS 17.4+ without the phone bridge, brActive is null so upstream native behavior is 100% preserved.
        const bmwNativeGuiding = Boolean(
            (this.route.state === 'ACTIVE' || this.route.state === 2) &&
            this.guideSource() === 'BMW' &&
            !this.route.carplay
        );
        if (brActive && !bmwNativeGuiding) {
            routeActive = true;
            usedBridge = true;
            show = null;
            const hasTurnData = Boolean(brActive.road || brActive.dir || brActive.iconPng || brActive.lanePng || typeof brActive.turnMeters === 'number');
            if (hasTurnData) {
                const dFmt = formatBridgeDist(brActive.turnMeters);
                let thenObj = null;
                if (brActive.then && typeof brActive.then === 'object') {
                    const tdFmt = formatBridgeDist(brActive.then.meters);
                    thenObj = {
                        kind: brActive.then.kind || 'turn',
                        dir: brActive.then.dir || 'STRAIGHT_ON',
                        dist: tdFmt.dist,
                        unit: tdFmt.unit,
                    };
                }
                let brLanes = null;
                if (Array.isArray(brActive.lanes) && brActive.lanes.length > 0) {
                    brLanes = { lanes: brActive.lanes };
                }
                show = {
                    kind: brActive.kind || 'turn',
                    dir: brActive.dir || 'STRAIGHT_ON',
                    geom: null,
                    exit: typeof brActive.exit === 'number' ? brActive.exit : null,
                    exitAngle: null,
                    side: 'right',
                    flag: brActive.kind === 'destination' ? true : null,
                    stop: null,
                    passive: false,
                    dist: dFmt.dist,
                    unit: dFmt.unit,
                    uk: dFmt.uk,
                    rawMeters: typeof brActive.turnMeters === 'number' ? brActive.turnMeters : null,
                    road: brActive.road || '',
                    exitBadge: brActive.exitBadge || '',
                    shields: [],
                    unreliable: false,
                    dtd: typeof brActive.remainMeters === 'number' ? brActive.remainMeters : null,
                    then: thenObj,
                    lanes: brLanes,
                    iconPng: typeof brActive.iconPng === 'string' ? brActive.iconPng : '',
                    iconHash: typeof brActive.iconHash === 'string' ? brActive.iconHash : '',
                    lanePng: typeof brActive.lanePng === 'string' ? brActive.lanePng : '',
                    laneHash: typeof brActive.laneHash === 'string' ? brActive.laneHash : '',
                    laneW: typeof brActive.laneW === 'number' ? brActive.laneW : 0,
                    laneH: typeof brActive.laneH === 'number' ? brActive.laneH : 0,
                    src: 'bridge',
                };
            }
        }
        if (show) this.lastValidShowAt = mNow;
        if (this.lanesSwitchedToMiniMap && this.lanesMiniMapSince > 0 && mNow - this.lanesMiniMapSince > LANES_MINIMAP_MAX_MS) {
            this.lanesSwitchedToMiniMap = false;
            this.lanesMiniMapSince = 0;
        }
        const lanes = routeActive ? ((show && show.lanes) || this.currentLanes(mNow)) : null;
        const hasLanes = Boolean(lanes && lanes.lanes && lanes.lanes.length > 0);
        const hasStackedLanes = Boolean(hasLanes && lanes.next && lanes.next.lanes && lanes.next.lanes.length > 0);
        const laneAnimating = Boolean(hasLanes && lanes.anim && lanes.anim.t >= 0 && lanes.anim.t < 1);
        const guide = routeActive ? (usedBridge ? 'CAR_PLAY' : this.guideSource()) : 'NONE';

        const showMeters = show ? eventDistMeters(show) : null;
        const arrivedNoShow = Boolean(this._zeroFinalSince > 0 && (mNow - this._zeroFinalSince >= 8000) && !show);
        const nxFresh = routeActive && !usedBridge && !arrivedNoShow && this.nextIntMeters !== null && (mNow - this.nextIntMetersAt <= 3000);
        let turnDistMeters = null;
        if (routeActive) {
            if (usedBridge && brActive && typeof brActive.turnMeters === 'number' && isFinite(brActive.turnMeters)) {
                turnDistMeters = Math.round(brActive.turnMeters);
            } else if (nxFresh && (showMeters === null || Math.abs(showMeters - this.nextIntMeters) <= 250 || showMeters < 1000)) {
                turnDistMeters = this.nextIntMeters;
            } else if (typeof showMeters === 'number' && isFinite(showMeters)) {
                turnDistMeters = Math.round(showMeters);
            } else if (nxFresh) {
                turnDistMeters = this.nextIntMeters;
            }
        }

        let eta = null;
        const arrivedStale = Boolean(this.zeroRemainSince > 0 && (mNow - this.zeroRemainSince >= 8000) && !show);
        if (routeActive && !arrivedStale) {
            const destFresh = this.dest && (mNow - this.destAt <= 15000);
            let dObj = destFresh ? this.dest : null;
            if ((!dObj || (dObj.remainSec === null && dObj.remainMeters === null)) && brActive &&
                (typeof brActive.remainSec === 'number' || typeof brActive.remainMeters === 'number')) {
                dObj = {
                    remainSec: typeof brActive.remainSec === 'number' ? brActive.remainSec : null,
                    remainMeters: typeof brActive.remainMeters === 'number' ? brActive.remainMeters : null,
                    hour: typeof brActive.etaHour === 'number' ? brActive.etaHour : null,
                    min: typeof brActive.etaMin === 'number' ? brActive.etaMin : null,
                };
            }
            const dtdFallback = (show && typeof show.dtd === 'number' && isFinite(show.dtd) && show.dtd > 0) ? Math.round(show.dtd) : null;
            const remainMeters = (dObj && typeof dObj.remainMeters === 'number') ? dObj.remainMeters : dtdFallback;
            const remainSec = (dObj && typeof dObj.remainSec === 'number') ? dObj.remainSec : null;
            let hour = (dObj && typeof dObj.hour === 'number') ? dObj.hour : null;
            let min = (dObj && typeof dObj.min === 'number') ? dObj.min : null;
            if ((hour === null || min === null) && remainSec !== null) {
                const targetMs = wall + remainSec * 1000;
                if (typeof localClockOffsetMin === 'number' && isFinite(localClockOffsetMin)) {
                    const dt = new Date(targetMs + localClockOffsetMin * 60000);
                    hour = dt.getUTCHours();
                    min = dt.getUTCMinutes();
                } else {
                    const dt = new Date(targetMs);
                    hour = dt.getHours();
                    min = dt.getMinutes();
                }
            }
            const etaText = (hour !== null && min !== null)
                ? ((hour < 10 ? '0' : '') + hour + ':' + (min < 10 ? '0' : '') + min)
                : '';
            if (etaText || remainMeters !== null) {
                eta = { hour, min, text: etaText, remainSec, remainMeters };
            }
        }

        let miniMapActive = false;
        let miniMapReason = '';
        if (!this.wocHudShowing && routeActive && this.hudRenderedMiniMap) {
            miniMapActive = true;
            miniMapReason = this.hudRenderedReason || 'bmw_minimap';
        } else if (!this.wocHudShowing && routeActive && this.dcsmMiniMap) {
            miniMapActive = true;
            miniMapReason = 'dcsm_0x1000200';
        } else if (!this.wocHudShowing && routeActive && guide === 'BMW' && !this.hudViewSeen && this.lanesSwitchedToMiniMap) {
            miniMapActive = true;
            miniMapReason = 'lanes_to_minimap';
        }

        const noTurnFallback = Boolean(
            !this.wocHudShowing && routeActive && !show && !miniMapActive &&
            guide === 'BMW' && this.routeActiveSince > 0 &&
            (mNow - Math.max(this.routeActiveSince, this.lastValidShowAt) >= NO_TURN_FALLBACK_MS)
        );

        // Priority-2 HUD CarPlay junction trigger: <= 150 m before a non-straight turn/branch/roundabout,
        // with a ~6s (~50m) post-turn hold when transitioning through the intersection.
        const isProjected = routeActive && guide !== 'BMW' && guide !== 'NONE';
        const maneuverNeedsJunction = Boolean(
            show && !show.passive && (
                !straightOn(show) ||
                show.kind === 'roundabout' ||
                show.kind === 'branch' ||
                show.kind === 'exit'
            )
        );
        const curJuncKey = show ? this._keyOf(show) : '';
        // Several maneuver feeds may alternate between events. Invalidate
        // the lane strip only when the selected projected maneuver changes.
        if (isProjected && curJuncKey) {
            if (this.displayLaneKey && curJuncKey !== this.displayLaneKey) ++this.laneEpoch;
            this.displayLaneKey = curJuncKey;
        }
        if (!isProjected) {
            this.junctionHoldUntilMs = 0;
            this.lastTurnDistForJunc = null;
            this.lastTurnKeyForJunc = '';
        } else {
            const jumpedPostTurn = this.lastTurnDistForJunc !== null && this.lastTurnDistForJunc <= 45 && (
                (curJuncKey && this.lastTurnKeyForJunc && curJuncKey !== this.lastTurnKeyForJunc) ||
                (turnDistMeters !== null && turnDistMeters > this.lastTurnDistForJunc + 80)
            );
            if (jumpedPostTurn) {
                this.junctionHoldUntilMs = mNow + 6000;
            }
            if (maneuverNeedsJunction && turnDistMeters !== null) {
                this.lastTurnDistForJunc = turnDistMeters;
                this.lastTurnKeyForJunc = curJuncKey;
            } else if (curJuncKey !== this.lastTurnKeyForJunc) {
                this.lastTurnDistForJunc = null;
                this.lastTurnKeyForJunc = curJuncKey;
            }
        }
        const rawTrigM = typeof junctionTriggerM === 'number' && isFinite(junctionTriggerM) ? junctionTriggerM : 350;
        const triggerM = Math.max(50, Math.min(1500, rawTrigM));
        const junctionTrigger = Boolean(
            isProjected && (
                (maneuverNeedsJunction && turnDistMeters !== null && turnDistMeters <= triggerM) ||
                (this.junctionHoldUntilMs > 0 && mNow < this.junctionHoldUntilMs)
            )
        );

        let summary = 'No active route';
        if (this.wocHudShowing) {
            summary = 'Waze HUD map (overlaying metrics)';
        } else if (routeActive) {
            const laneTag = hasStackedLanes
                ? (' [' + lanes.lanes.length + '+' + lanes.next.lanes.length + ' lanes]')
                : (hasLanes ? ' [' + lanes.lanes.length + ' lanes]' : '');
            const guideLabel = usedBridge ? ('CAR_PLAY(bridge:' + (brActive.via || 'udp') + ')') : guide;
            if (show) {
                summary = guideLabel + ': ' + show.kind + ' ' + (show.dir || (show.exit ? 'exit ' + show.exit : '')) +
                    (show.dist ? ' ' + show.dist + (show.unit || '') : '') + laneTag;
            } else {
                summary = guideLabel + ': route active (' + (this.lastErr ? ('err: ' + this.lastErr) : 'waiting for turn') + ')' + laneTag;
            }
            if (miniMapActive) summary += ' -> MINI-MAP (' + miniMapReason + ')';
            else if (noTurnFallback) summary += ' -> YIELD (bmw_nav_fallback)';
        }

        return {
            routeActive,
            guide,
            show,
            lanes,
            hasLanes,
            laneEpoch: this.laneEpoch,
            screenOwner: this.screenOwner, screenSeq: this.screenSeq,
            routeEverHadNativeLanes: Boolean(routeActive && this.routeEverHadNativeLanes),
            hasStackedLanes,
            laneAnimating,
            turnDistMeters,
            laneRange: laneRange(this,mNow,isProjected),
            needsJunction: maneuverNeedsJunction,
            junctionTrigger,
            junctionDistMeters: junctionTrigger ? turnDistMeters : null,
            eta,
            miniMapActive,
            miniMapReason,
            noTurnFallback,
            hudViewSeen: this.hudViewSeen,
            wocHudShowing: this.wocHudShowing,
            hudSlots: this.hudSlots,
            popupSlot: wall < this.popupUntil ? this.popupSlot : '',
            rawNextIntersection: this.rawNextIntersection,
            lastErr: this.lastErr,
            lastEventRaw: this.lastEventRaw,
            lastEventCount: this.lastEventCount,
            lastEventKinds: this.lastEventKinds,
            summary,
        };
    }

    start(ctx, log, wantedFn) {
        this._stopped = false;
        if (!ctx || !ctx.signals || typeof ctx.signals.watch !== 'function') return;
        const sources = [
            {
                name: 'guidance',
                iface: 'de.bmw.infotainment.navigation.guiding.Guidance',
                inst: 'Main_Instance',
                fields: ['guidanceState', 'guidingProvider', 'conclusiveDart', 'currentLaneGuiding', 'nextIntersection', 'finalDestinationInfo', 'nextDestinationInfo'],
            },
            {
                name: 'phone',
                iface: 'de.bmw.infotainment.navigation.projectedmodeguiding.ProjectedModeGuiding',
                inst: 'Main_Instance',
                fields: ['currentLaneGuiding', 'waypoints'],
            },
            {
                name: 'carplay',
                iface: 'de.bmw.infotainment.a4a.carplay.CarPlayManager',
                inst: 'CarPlayManagerInst1',
                fields: ['projectedGuidanceActive', 'onScreenChange'],
            },
            {
                name: 'androidauto',
                iface: 'de.bmw.infotainment.sdi.aap.androidautoprojectedmanager.AndroidAutoProjectedManager',
                inst: 'AndroidAutoProjectedManagerInst1',
                fields: ['projectedGuidanceActive'],
            },
        ];

        for (let i = 0; i < sources.length; i++) {
            const S = sources[i];
            const handlers = {};
            for (let j = 0; j < S.fields.length; j++) {
                const f = S.fields[j];
                handlers[f] = (v) => this.feedField(S.name, f, v, mono());
            }
            const watchOpts = S.name === 'guidance' ? { pollMs: 3000 } : undefined;
            try {
                const p = ctx.signals.watch(S.iface, S.inst, handlers, log, watchOpts);
                if (p && typeof p.then === 'function') {
                    p.then((res) => {
                        if (!res) return;
                        if (this._stopped) {
                            try { if (res.shutdown) res.shutdown(); } catch (e) { /* ignore */ }
                            return;
                        }
                        this._subs.push(res);
                    }).catch(() => {});
                } else if (p) {
                    this._subs.push(p);
                }
            } catch (e) { /* optional signal */ }
        }

        let rcProxy = null;
        let rcPolling = false;
        const knownViewIds = Object.create(null);
        const queriedConfigs = Object.create(null);
        const pollHudViewContent = (id) => {
            if (!id || !rcProxy || !ctx.signals.call) return Promise.resolve();
            return ctx.signals.call(rcProxy, 'getViewContent', { viewId: id }, 900)
                .then((cntReply) => { this.feedRenderedContent(id, cntReply, mono()); })
                .catch(() => {});
        };
        const inspectViewId = (vid) => {
            const id = typeof vid === 'string' ? vid : '';
            if (!id) return;
            knownViewIds[id] = true;
            if (!rcProxy || !ctx.signals.call || queriedConfigs[id]) return;
            queriedConfigs[id] = true;
            ctx.signals.call(rcProxy, 'getViewConfig', { viewId: id }, 1500)
                .then((cfgReply) => {
                    this.feedRenderedConfig(id, cfgReply);
                    if (this._isHudView(id, this.viewStates[id])) {
                        return pollHudViewContent(id);
                    }
                    return null;
                })
                .catch(() => { queriedConfigs[id] = false; });
        };

        try {
            const rcWatch = ctx.signals.watch(
                'de.bmw.infotainment.navigation.guiding.GuidanceRenderedContent',
                'Main_Instance',
                {
                    registeredViews: (v) => {
                        const list = Array.isArray(v) ? v : (isObj(v) && Array.isArray(v.registeredViews) ? v.registeredViews : []);
                        for (let i = 0; i < list.length; i++) inspectViewId(list[i]);
                    },
                },
                log
            );
            Promise.resolve(rcWatch).then((res) => {
                if (!res) return;
                if (this._stopped) {
                    try { if (res.shutdown) res.shutdown(); } catch (e) { /* ignore */ }
                    return;
                }
                this._subs.push(res);
                if (res.proxy) {
                    rcProxy = res.proxy;
                    Object.keys(knownViewIds).forEach((id) => inspectViewId(id));
                    if (typeof ctx.signals.on === 'function') {
                        ctx.signals.on(rcProxy, 'viewContentChanged', (arg0, arg1) => {
                            let vid = '';
                            let payload = arg0;
                            if (typeof arg0 === 'string') {
                                vid = arg0;
                                payload = arg1 !== undefined ? arg1 : arg0;
                            } else if (isObj(arg0)) {
                                vid = typeof arg0.viewId === 'string' ? arg0.viewId : '';
                                payload = arg0.viewContent !== undefined ? arg0.viewContent : arg0;
                            }
                            if (vid) inspectViewId(vid);
                            this.feedRenderedContent(vid || 'hud', payload, mono());
                        }, log);
                    }
                }
            }).catch(() => {});
        } catch (e) { /* optional */ }

        let elProxy = null;
        let proxyFailedAt = -Infinity;
        let callFailedAt = -Infinity;
        let callFails = 0;
        let asking = false;
        const want = typeof wantedFn === 'function' ? wantedFn : () => true;

        const ask = () => {
            const now = mono();
            if (this._stopped || !this.routing() || !want()) return;
            if (rcProxy && !rcPolling && ctx.signals.call) {
                const vIds = Object.keys(knownViewIds);
                const hudIds = vIds.filter((id) => !queriedConfigs[id] || this._isHudView(id, this.viewStates[id]));
                if (hudIds.length) {
                    rcPolling = true;
                    Promise.all(hudIds.map((id) => {
                        if (!queriedConfigs[id]) { inspectViewId(id); return Promise.resolve(); }
                        return pollHudViewContent(id);
                    })).then(() => { rcPolling = false; }, () => { rcPolling = false; });
                }
            }
            if (asking) return;
            if (!ctx.signals.proxy || !ctx.signals.call) return;
            if (callFails >= 2 && now - callFailedAt < CALL_BACKOFF_MS) return;
            if (!elProxy && now - proxyFailedAt < PROXY_RETRY_MS) return;
            asking = true;
            const askedAt = now;
            Promise.resolve().then(() => {
                if (elProxy) return elProxy;
                return ctx.signals.proxy('de.bmw.infotainment.navigation.guiding.GuidanceEventList', 'Main_Instance')
                    .then((px) => { elProxy = px; return px; }, (err) => { proxyFailedAt = mono(); throw err; });
            }).then((px) => ctx.signals.call(px, 'queryContent', eventQuery(), QUERY_TIMEOUT_MS))
                .then((reply) => {
                    callFails = 0;
                    this.feedEvents(reply, mono(), askedAt);
                }).catch((err) => {
                    this.lastErr = String((err && err.message) || err).slice(0, 160);
                    if (elProxy) {
                        callFailedAt = mono();
                        callFails++;
                        if (callFails >= FAILS_RECONNECT) {
                            elProxy = null;
                            callFails = 0;
                            proxyFailedAt = mono();
                        }
                    }
                }).then(() => { asking = false; });
        };

        this._elTimer = setInterval(ask, QUERY_MS);
        if (this._elTimer && typeof this._elTimer.unref === 'function') this._elTimer.unref();
    }

    stop() {
        this._stopped = true;
        if (this._elTimer) {
            clearInterval(this._elTimer);
            this._elTimer = null;
        }
        for (let i = 0; i < this._subs.length; i++) {
            const s = this._subs[i];
            try {
                if (s && typeof s.stop === 'function') s.stop();
                else if (s && typeof s.shutdown === 'function') s.shutdown();
            } catch (e) { /* ignore */ }
        }
        this._subs = [];
    }
}

module.exports = {
    NavTracker,
    decodeDescription,
    decodeEvent,
    decodeEvents,
    decodeLanes,
    decodeDart,
    decodeNextIntersection,
    laneRange, decodeDestinationInfo,
    decodeRenderedContent,
    parseHudStatusText,
    parseWazeHudShowing,
    metres,
};
