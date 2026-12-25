#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Hyperionism (ID7 Cockpit+ Contributors)
//
// Clean-room on-demand BMW OEM native lane injector for Amap (AutoNavi).
// Runs as User=cia_13002 (CarPlay UID) so BMW's ProjectedModeGuiding service
// accepts lane guidance updates when the user explicitly selects OEM lane mode.
// Explicit diagnostic sessions may also observe lane fields without injection.
// Strict Node 8.16.2 / ES2017, zero external dependencies, zero BMW schema shipped.
'use strict';

const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');

const DEFAULT_SHM_DIR = '/dev/shm/cockpit-vision';
const IFACES_PATH = '/etc/oap/someip/someip-interfaces.json';
const PMG_IFACE = 'de.bmw.infotainment.navigation.projectedmodeguiding.ProjectedModeGuiding';
const GUIDANCE_IFACE = 'de.bmw.infotainment.navigation.guiding.Guidance';

// Clean-room runtime schema converter from MGU's /etc/oap/someip/someip-interfaces.json
function buildInterfaceSchema(all, ifName) {
    if (!all || !all.interfaces || !all.interfaces[ifName]) return null;
    const dt = all.datatypes || {};
    function collectMembers(def) {
        let list = def.extends && dt[def.extends] ? collectMembers(dt[def.extends]) : [];
        (def.members || []).forEach((m) => {
            const s = resolveRef(m);
            list.push(Object.assign({ n: m.name }, s));
        });
        return list;
    }
    function resolveRef(m) {
        let s = resolveType(m.dataRef);
        if (m.stringEncoding && /16/.test(m.stringEncoding)) s = Object.assign({}, s, { t: 'Utf16D' });
        if (m.stringEncoding === 'utf16be') s = Object.assign({}, s, { bo: true });
        if (m.defaultValue !== undefined) s = Object.assign({}, s, { d: m.defaultValue });
        if (m.bitWidth !== undefined) s = Object.assign({}, s, { bw: m.bitWidth });
        if (m.dimension) {
            const a = { t: 'ArrayD', e: s };
            if (m.arrayMinLength !== undefined) a.nl = m.arrayMinLength;
            if (m.arrayMaxLength !== undefined) a.xl = m.arrayMaxLength;
            return a;
        }
        return s;
    }
    function resolveType(name) {
        const def = dt[name];
        if (!def) return { t: name };
        let s;
        if (def.type === 'struct') s = { t: 'Struct', e: collectMembers(def) };
        else if (def.type === 'union') s = { t: 'Union', e: (def.members || []).map((m) => Object.assign({ n: m.name }, resolveRef(m))) };
        else if (def.type === 'enum') {
            s = { t: 'Enum', e: def.items || {} };
            if (def.enumWidth !== undefined && def.enumWidth !== 4) s.w = def.enumWidth;
        } else if (def.type === 'map') s = { t: 'Map', k: resolveType(def.keyDataRef), v: resolveType(def.valueDataRef) };
        else if (def.type === 'array') s = resolveRef(Object.assign({}, def, { dataRef: def.dataRef, dimension: 1 }));
        else if (def.type === 'typedef') s = resolveRef(def);
        else s = { t: name };
        if (def.defaultValue !== undefined) s.d = def.defaultValue;
        if (def.bitWidth !== undefined) s.bw = def.bitWidth;
        return s;
    }
    function buildArgs(list) {
        return Array.isArray(list) && list.length ? { t: 'Struct', e: list.map((m) => Object.assign({ n: m.name }, resolveRef(m))) } : {};
    }
    const iface = all.interfaces[ifName];
    const out = {
        name: iface.name,
        serviceId: iface.serviceId,
        version: iface.version,
        instances: (all.instanceIDs && all.instanceIDs[ifName]) || {},
        methods: {},
        fields: {},
        events: {},
        eventGroups: { fields: {}, events: {} },
    };
    Object.keys(iface.methods || {}).forEach((k) => {
        const m = iface.methods[k];
        out.methods[k] = { id: m.methodId, schema: buildArgs(m.inputs), retSchema: buildArgs(m.outputs) };
        if (m.fireAndForget) out.methods[k].fireAndForget = true;
        if (m.reliable) out.methods[k].reliable = true;
    });
    Object.keys(iface.fields || {}).forEach((k) => {
        const f = iface.fields[k];
        const o = { schema: resolveRef(f) };
        if (f.getter) o.getter = { id: f.getter.id };
        if (f.setter) o.setter = { id: f.setter.id };
        if (f.notifier) {
            o.event = { id: f.notifier.id, groups: f.notifier.eventgroups };
            out.eventGroups.fields[f.notifier.id] = f.notifier.eventgroups;
        }
        out.fields[k] = o;
    });
    Object.keys(iface.events || {}).forEach((k) => {
        const e = iface.events[k];
        out.events[k] = { id: e.eventId, groups: e.eventgroups, schema: buildArgs(e.outputs) };
        if (e.selective) out.events[k].selective = true;
        out.eventGroups.events[e.eventId] = e.eventgroups;
    });
    return out;
}

function zeroValue(s) {
    if (!s || typeof s !== 'object') return 0;
    if (s.t === 'Struct') {
        const o = {};
        (s.e || []).forEach((m) => { o[m.n] = zeroValue(m); });
        return o;
    }
    if (s.t === 'Union') {
        const u = {};
        if (s.e && s.e.length) u[s.e[0].n] = zeroValue(s.e[0]);
        return u;
    }
    if (s.t === 'Enum') {
        const ks = Object.keys(s.e || {});
        const z = ks.filter((k) => s.e[k] === 0);
        return z.length ? z[0] : (ks[0] || 'NONE');
    }
    if (s.t === 'ArrayD') return [];
    if (s.t === 'Map') return {};
    if (s.t === 'Bool') return false;
    if (s.t === 'Utf8D' || s.t === 'Utf16D') return '';
    if (s.t === 'ByteBuffer') return [];
    if (s.t === 'UInt64' || s.t === 'Int64') return '0';
    return 0;
}

function findLaneEndpoint(schema) {
    if (!schema) return null;
    if (schema.fields && schema.fields.currentLaneGuiding && schema.fields.currentLaneGuiding.setter) {
        return { kind: 'setter', name: 'currentLaneGuiding', argSchema: schema.fields.currentLaneGuiding.schema };
    }
    const methods = schema.methods || {};
    const names = Object.keys(methods);
    const preferred = ['updateCurrentLaneGuiding', 'updateLaneGuiding', 'setCurrentLaneGuiding', 'setLaneGuiding'];
    for (let i = 0; i < preferred.length; i++) {
        if (methods[preferred[i]]) {
            return { kind: 'method', name: preferred[i], argSchema: methods[preferred[i]].schema };
        }
    }
    for (let i = 0; i < names.length; i++) {
        if (/lane/i.test(names[i])) {
            return { kind: 'method', name: names[i], argSchema: methods[names[i]].schema };
        }
    }
    const fields = schema.fields || {};
    const fNames = Object.keys(fields);
    for (let i = 0; i < fNames.length; i++) {
        if (/lane/i.test(fNames[i]) && fields[fNames[i]] && fields[fNames[i]].setter) {
            return { kind: 'setter', name: fNames[i], argSchema: fields[fNames[i]].schema };
        }
    }
    return null;
}

function summarizeLaneSchema(schema) {
    if (!schema) return '';
    const parts = [];
    const fields = schema.fields || {};
    Object.keys(fields).forEach((k) => {
        if (/lane|guid|event/i.test(k)) {
            const f = fields[k] || {};
            const fl = (f.getter ? 'G' : '') + (f.setter ? 'S' : '') + (f.event ? 'N' : '');
            parts.push('f:' + k + '[' + fl + ']');
        }
    });
    const methods = schema.methods || {};
    Object.keys(methods).forEach((k) => {
        if (/lane|guid|event/i.test(k)) {
            parts.push('m:' + k);
        }
    });
    return parts.slice(0, 16).join(',');
}

function pickEnumVal(enumSchema, candidate) {
    if (!enumSchema || enumSchema.t !== 'Enum' || !enumSchema.e) return candidate;
    if (enumSchema.e[candidate] !== undefined) return candidate;
    const ks = Object.keys(enumSchema.e);
    return ks.length ? ks[0] : candidate;
}

function supportsEnum(field, name) {
    return Boolean(field && field.t === 'Enum' && field.e && Object.prototype.hasOwnProperty.call(field.e, name));
}

function blankLane(lane) {
    return !lane.follows.length && !lane.others.length;
}

function buildLaneStruct(laneSchema, parsedLanes, uid) {
    const base = zeroValue(laneSchema);
    if (!laneSchema || laneSchema.t !== 'Struct' || !Array.isArray(laneSchema.e)) return null;
    // No ego localization in the visual lane row. Test unknown (0xff)
    // only on byte indices, including the empty row sent on shutdown.
    if (laneSchema.e.some(m => m.n === 'carPositionLaneIndex' && m.t === 'UInt8')) base.carPositionLaneIndex = 255;
    const rowsField = laneSchema.e.filter((m) => m.n === 'rows')[0];
    if (!rowsField || rowsField.t !== 'ArrayD' || !rowsField.e) return null;
    if (!Array.isArray(parsedLanes) || !parsedLanes.length) {
        base.rows = [];
        return base;
    }
    const rowSchema = rowsField.e;
    const row = zeroValue(rowSchema);
    const rowFields = Array.isArray(rowSchema.e) ? rowSchema.e : [];
    const uidField = rowFields.filter((m) => m.n === 'uid')[0];
    if (uidField) row.uid = (uidField.t === 'UInt64' || uidField.t === 'Int64' || uidField.t === 'Utf8D') ? String(uid) : Number(uid);

    const lanesField = rowFields.filter((m) => m.n === 'lanes')[0];
    if (!lanesField || lanesField.t !== 'ArrayD' || !lanesField.e) return null;
    if (parsedLanes.some(l => !l || !Array.isArray(l.follows) || !Array.isArray(l.others))) return null;
    {
        const itemSchema = lanesField.e;
        const itemFields = Array.isArray(itemSchema.e) ? itemSchema.e : [];
        const fDir = itemFields.filter((m) => m.n === 'directionToFollow')[0];
        const fDirs = itemFields.filter((m) => m.n === 'directionsToFollow')[0];
        const fOthers = itemFields.filter((m) => m.n === 'otherDirections')[0];
        const fHi = itemFields.filter((m) => m.n === 'isHighlighted' || m.n === 'highlight')[0];
        const fInfo = itemFields.filter((m) => m.n === 'additionalLaneInfo')[0];

        // A placeholder is a physical lane. Never truncate the row or let
        // pickEnumVal silently substitute the first (possibly directional) value.
        if (parsedLanes.length > 8 || parsedLanes.length < lanesField.nl ||
            (lanesField.xl && parsedLanes.length > lanesField.xl)) return null;
        const hasBlank = parsedLanes.some(blankLane);
        if (!fDir && !fDirs) return null;
        if (hasBlank && !parsedLanes.some(pl => pl.hi && pl.follows.length)) return null;
        function fits(field, dirs) {
            return field && field.t === 'ArrayD' && !(dirs.length < field.nl) &&
                (!field.xl || dirs.length <= field.xl) && dirs.every(d => supportsEnum(field.e, d));
        }
        for (const pl of parsedLanes) {
            if (fDir && !supportsEnum(fDir, pl.follows[0] || 'NONE')) return null;
            // A single-direction schema cannot preserve two recommended branches.
            if (!fDirs && pl.follows.length > 1) return null;
            if (fDirs && !fits(fDirs, pl.follows)) return null;
            if (fOthers ? !fits(fOthers, pl.others) : pl.others.length) return null;
        }
        if (fInfo && !supportsEnum(fInfo, 'NONE')) return null;
        row.lanes = parsedLanes.map((pl) => {
            const it = zeroValue(itemSchema);
            const follows = pl.follows;
            if (fDir) it[fDir.n] = follows[0] || 'NONE';
            if (fDirs) it[fDirs.n] = follows.slice();
            if (fOthers) it[fOthers.n] = pl.others.slice();
            if (fHi) it[fHi.n] = Boolean(pl.hi && follows.length);
            if (fInfo) it[fInfo.n] = 'NONE';
            return it;
        });
    }

    const recField = rowFields.filter((m) => m.n === 'recommendedCarPositionLaneIndex' || m.n === 'recommendedLaneIndex')[0];
    if (recField && recField.t === 'UInt8') row[recField.n] = 255;
    else if (recField) {
        let recIdx = -1;
        for (let i = 0; i < parsedLanes.length; i++) {
            if (parsedLanes[i].hi && parsedLanes[i].follows.length) { recIdx = i; break; }
        }
        if (recIdx >= 0) row[recField.n] = recIdx;
    }

    const mkField = rowFields.filter((m) => m.n === 'laneMarkers')[0];
    if (mkField && mkField.t === 'ArrayD' && mkField.e) {
        const count = parsedLanes.length + 1;
        if (count < mkField.nl || (mkField.xl && count > mkField.xl)) return null;
        const markers = [];
        for (let i = 0; i < count; i++) {
            markers.push(pickEnumVal(mkField.e, (i === 0 || i === count - 1) ? 'SOLID' : 'DASHED'));
        }
        row.laneMarkers = markers;
    }

    base.rows = [row];
    return base;
}

function buildLanePayload(endpoint, parsedLanes, uid) {
    if (!endpoint || !endpoint.argSchema) return null;
    if (endpoint.kind === 'setter') {
        return buildLaneStruct(endpoint.argSchema, parsedLanes, uid);
    }
    const s = endpoint.argSchema;
    if (s.t === 'Struct' && Array.isArray(s.e)) {
        const hasRowsDirectly = s.e.some((m) => m.n === 'rows');
        if (hasRowsDirectly) return buildLaneStruct(s, parsedLanes, uid);
        const out = zeroValue(s);
        for (let i = 0; i < s.e.length; i++) {
            const m = s.e[i];
            if (m.t === 'Struct' && Array.isArray(m.e) && m.e.some((sub) => sub.n === 'rows')) {
                out[m.n] = buildLaneStruct(m, parsedLanes, uid);
                if (!out[m.n]) return null;
                return out;
            }
        }
        return null;
    }
    return buildLaneStruct(s, parsedLanes, uid);
}

// Coalesce gateway clears. A stream of empty rows cannot flood the bus.
// The PMG setter completion and its field notification are independent.
// Only a matching, nonempty notification proves the row was echoed.
function applyLaneRange(value, ctrl, now) {
    const r = ctrl && ctrl.laneRange;
    const row = value && value.rows && value.rows.length === 1 && value.rows[0];
    if (!row || !r || !Number.isFinite(ctrl.ts) || now < ctrl.ts || now - ctrl.ts > 1500 ||
        r.epoch !== ctrl.laneEpoch || typeof row.distanceToDestination !== 'number' ||
        typeof row.length !== 'number' || !Number.isSafeInteger(r.total) || !Number.isSafeInteger(r.span) ||
        r.span <= 0 || r.total < r.span || r.total > 1000000 || r.span > 65535) return;
    row.distanceToDestination = r.total;
    row.length = r.span;
}

function laneRecovery() {
    const WINDOW_MS = 10000;
    const WINDOW_BACKOFF = 24;
    const WINDOW_LIMIT = 32;
    let sentAt = null, echoedAt = null, emptyAt = null, previousClear = null;
    let failures = 0, retry = false, writeErrors = 0, repairAt = null;
    let fast = false, fastAt = null, burst = 0;
    let repairTimes = [], windowExhausted = false;
    const stats = { fastRepairs: 0, backoffs: 0, windowBackoffs: 0, readClears: 0, clears: 0, echoes: 0, restores: 0, missed: 0, writesFailed: 0 };
    function pruneWindow(now) {
        if (!repairTimes.length) return;
        const cutoff = now - WINDOW_MS;
        let keep = 0;
        while (keep < repairTimes.length && repairTimes[keep] <= cutoff) keep++;
        if (keep > 0) repairTimes = repairTimes.slice(keep);
    }
    return {
        stats,
        sent(now, restoring) {
            repairAt = restoring ? emptyAt : null;
            if (restoring) {
                pruneWindow(now);
                repairTimes.push(now);
                if (repairTimes.length >= WINDOW_LIMIT) windowExhausted = true;
            }
            if (restoring && fast) {
                if (!burst) fastAt = now;
                burst++; stats.fastRepairs++;
            }
            if (!restoring) { failures = 0; fastAt = null; burst = 0; repairTimes = []; windowExhausted = false; }
            fast = false;
            delete stats.echoMs;
            if (restoring && emptyAt !== null) {
                stats.restores++;
                stats.dispatchMs = Math.max(0, now - emptyAt);
            }
            sentAt = now;
            echoedAt = emptyAt = null;
            retry = restoring;
        },
        result(ok, now) {
            if (sentAt === null) return;
            stats.setterMs = Math.max(0, now - sentAt);
            if (ok) writeErrors = 0;
            else { stats.writesFailed++; writeErrors++; }
        },
        empty(now, readback) {
            if (sentAt === null || emptyAt !== null) return false;
            stats.clears++;
            if (readback) stats.readClears++;
            const clearGap = previousClear !== null ? Math.max(0, now - previousClear) : null;
            if (clearGap !== null) stats.periodMs = clearGap;
            previousClear = emptyAt = now;
            if (fastAt !== null && now - fastAt >= 500) burst = 0;
            pruneWindow(now);
            const windowHot = repairTimes.length >= WINDOW_BACKOFF;
            if (repairTimes.length >= WINDOW_LIMIT) windowExhausted = true;
            // CarPlay iAP2 gateway emits paired clears (17-80ms apart) every ~1s, and a slow
            // setter can leave holdMs around 150-180ms. Reset failures once echoed >= 120ms,
            // and do not let a confirmed paired clear exhaust into permanent gateway_fallback,
            // while still bounding continuous high-frequency loops via the 10s sliding window.
            const pairedEchoed = !readback && echoedAt !== null && clearGap !== null && clearGap <= 90 && burst < 3;
            if (echoedAt !== null && now - echoedAt >= 120) failures = 0;
            else if (pairedEchoed) { failures = Math.min(failures + 1, 2); stats.missed++; }
            else if (retry) { failures++; stats.missed++; }
            fast = !windowHot && (retry || pairedEchoed) && failures > 0 && failures <= 2 && echoedAt !== null &&
                !readback && burst < 3;
            if (windowHot) stats.windowBackoffs++;
            else if (failures && !fast) stats.backoffs++;
            stats.holdMs = echoedAt === null ? null : Math.max(0, now - echoedAt);
            return true;
        },
        echo(now) {
            if (sentAt === null) return;
            if (emptyAt !== null) failures = 0; // late echo cancelled a pending repair
            if (echoedAt === null || emptyAt !== null) {
                echoedAt = now;
                stats.echoes++;
                stats.echoMs = Math.max(0, now - sentAt);
                if (repairAt !== null) stats.repairMs = Math.max(0, now - repairAt);
            }
            emptyAt = null;
        },
        unconfirmed(now) {
            return sentAt !== null && echoedAt === null && emptyAt === null && now - sentAt >= 300;
        },
        delay(now) {
            if (emptyAt === null) return null;
            pruneWindow(now);
            // Restore normal spaced clears immediately.
            // Bound rapid clear/write loops, including callbacks inside setValue.
            const floor = repairTimes.length >= WINDOW_BACKOFF
                ? 480
                : (fast ? (failures === 1 ? 32 : 64) : Math.min(480, 120 * (1 << Math.min(failures, 2))));
            return Math.max(0, floor - Math.max(0, now - sentAt));
        },
        exhausted() { return failures >= 3 || writeErrors >= 3 || windowExhausted; },
        forget() { fast = false; burst = 0; fastAt = null; sentAt = echoedAt = emptyAt = previousClear = null; failures = 0; retry = false; repairTimes = []; windowExhausted = false; },
    };
}

function decideLaneAction(state, ctrl, visionState, foreignActive, opts) {
    const epoch = ctrl && ctrl.laneEpoch || 0;
    const changed = state.laneEpoch !== undefined && state.laneEpoch !== epoch;
    state.laneEpoch = epoch;
    const screenSeq = (ctrl && ctrl.screenSeq) || 0;
    if (state.screenSeq !== screenSeq) {
        state.pendingKey = '';
        state.pendingCount = 0;
        state.recovering = false;
        state.screenSeq = screenSeq;
    }
    const now = (opts && typeof opts.now === 'number') ? opts.now : Date.now();
    const oemWanted = Boolean(ctrl && ctrl.active && ctrl.needLane !== false && ctrl.laneOutputMode === 'oem');
    if (!ctrl || !ctrl.active || ctrl.laneOutputMode !== 'oem') {
        state.cutoutOnly = false;
        state.fallbackUntilMs = 0;
        state.pendingKey = '';
        state.recovering = false;
    } else if (changed) {
        // Hold gateway_fallback for 15s across transient epoch bumps to prevent OEM <-> cutout flapping
        if (!state.fallbackUntilMs || now >= state.fallbackUntilMs) {
            state.cutoutOnly = false;
            state.fallbackUntilMs = 0;
        }
        state.pendingKey = '';
        state.recovering = false;
    } else if (state.cutoutOnly && state.fallbackUntilMs && now >= state.fallbackUntilMs) {
        state.cutoutOnly = false;
        state.fallbackUntilMs = 0;
    }
    if (foreignActive) {
        state.cutoutOnly = false;
        state.fallbackUntilMs = 0;
        state.recovering = false;
        state.pendingKey = '';
        state.pendingCount = 0;
        if (state.injected) {
            state.injected = false;
            state.lastKey = '';
        }
        return { action: 'yield' };
    }
    const isAmap = Boolean(visionState && visionState.grabberAlive !== false && visionState.app === 'amap');
    const vLane = visionState && visionState.lane ? visionState.lane : null;
    const hasLanes = Boolean(vLane && vLane.active && Array.isArray(vLane.lanes) && vLane.lanes.length > 0);
    const forceReassert = Boolean(opts && opts.forceReassert);

    const sameTurn = Boolean(visionState && (visionState.laneEpoch || 0) === epoch &&
        (visionState.screenSeq === undefined || visionState.screenSeq === screenSeq));
    if (!changed && sameTurn && oemWanted && opts && opts.exhausted) {
        if (!state.cutoutOnly) state.fallbackUntilMs = now + 15000;
        state.cutoutOnly = true;
    }
    const current = !state.cutoutOnly && oemWanted && sameTurn && isAmap && vLane && vLane.active;
    if (!current) state.recovering = false;
    else if (!hasLanes) state.recovering = true;
    if (current && hasLanes && !(changed && state.injected)) {
        const key = (opts && opts.wireKey) || JSON.stringify(vLane.lanes);
        if (state.injected && key === state.lastKey) {
            state.pendingKey = '';
            state.pendingCount = 0;
            if (forceReassert) {
                // A reassertion restores the same physical row, not a new maneuver.
                return { action: 'send', lanes: vLane.lanes, uid: state.uid, reassert: true };
            }
            return { action: 'noop' };
        }
        // Require two distinct frames on acquisition, three after cutout fallback.
        const frame = visionState.frames;
        if (!Number.isSafeInteger(frame) || frame < 1) {
            state.pendingKey = '';
            return { action: 'noop' };
        }
        if (frame === state.pendingFrame && key === state.pendingKey) return { action: 'noop' };
        if (key !== state.pendingKey || frame < state.pendingFrame) {
            state.pendingFrame = frame;
            state.pendingKey = key;
            state.pendingCount = 1;
            return { action: 'noop' };
        }
        state.pendingFrame = frame;
        if (++state.pendingCount < (state.recovering ? 3 : 2)) return { action: 'noop' };
        state.recovering = false;
        state.pendingKey = '';
        state.pendingCount = 0;
        state.injected = true;
        state.lastKey = key;
        state.uid = (state.uid || 0) + 1;
        return { action: 'send', lanes: vLane.lanes, uid: state.uid };
    }
    state.pendingKey = '';
    state.pendingCount = 0;
    if (state.injected) {
        state.injected = false;
        state.lastKey = '';
        state.uid = (state.uid || 0) + 1;
        return { action: 'clear', uid: state.uid };
    }
    return { action: 'noop' };
}

function writeStatusAtomic(shmDir, statusObj) {
    try {
        const p = path.join(shmDir, 'oem_lane_status.json');
        const tmp = p + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(statusObj) + '\n', 'utf8');
        try { fs.chmodSync(tmp, 0o644); } catch (e) { /* ignore */ }
        fs.renameSync(tmp, p);
    } catch (e) { /* ignore */ }
}

function readJsonSafe(filePath, maxAgeMs) {
    try {
        const st = fs.statSync(filePath);
        if (maxAgeMs && (Date.now() - st.mtimeMs > maxAgeMs)) return null;
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
        return null;
    }
}

function connectSomeipProxy(someipMod, schema, instanceName) {
    if (!someipMod || typeof someipMod.buildProxy !== 'function' || !schema) {
        return Promise.reject(new Error('invalid_someip_mod'));
    }
    return Promise.resolve(someipMod.buildProxy(schema, String(instanceName || 'Main_Instance'))).then((proxy) => {
        if (!proxy) throw new Error('empty_proxy');
        if (typeof proxy.init === 'function') {
            return Promise.resolve(proxy.init()).then(() => proxy);
        }
        return proxy;
    });
}

function sendLanesToProxy(pmgProxy, endpoint, parsedLanes, uid, onPayload) {
    if (!pmgProxy || !endpoint) return Promise.resolve({ ok: false, error: 'not_ready' });
    try {
        const payload = buildLanePayload(endpoint, parsedLanes, uid);
        if (!payload) return Promise.resolve({ ok: false, error: 'unsupported_lane_schema' });
        if (onPayload) onPayload(payload);
        if (endpoint.kind === 'setter') {
            if (typeof pmgProxy.setValue === 'function') {
                return Promise.resolve(pmgProxy.setValue(endpoint.name, payload, 2000))
                    .then(() => ({ ok: true, error: '' }))
                    .catch((e) => ({ ok: false, error: String((e && e.message) || e).slice(0, 120) }));
            }
            if (typeof pmgProxy.setField === 'function') {
                return Promise.resolve(pmgProxy.setField(endpoint.name, payload, 2000))
                    .then(() => ({ ok: true, error: '' }))
                    .catch((e) => ({ ok: false, error: String((e && e.message) || e).slice(0, 120) }));
            }
        }
        if (endpoint.kind === 'method' && typeof pmgProxy.callMethod === 'function') {
            return Promise.resolve(pmgProxy.callMethod(endpoint.name, payload, 2000))
                .then(() => ({ ok: true, error: '' }))
                .catch((e) => ({ ok: false, error: String((e && e.message) || e).slice(0, 120) }));
        }
    } catch (e) {
        return Promise.resolve({ ok: false, error: String((e && e.message) || e).slice(0, 120) });
    }
    return Promise.resolve({ ok: false, error: 'no_transport_fn' });
}

function wantsInjection(c) {
    return Boolean(c && c.active && c.needLane !== false && c.laneOutputMode === 'oem');
}

function traceSession(c) {
    return c && /^[a-f0-9]{16}$/.test(c.laneTrace) ? c.laneTrace : '';
}

// One bounded journal shared across worker restarts. Only decoded lane structures
// and numeric/enum guidance metadata are recorded, never routes or descriptions.
function laneJournal(dir) {
    const file = path.join(dir, 'lane_protocol.jsonl');
    let session = '', mode = '', epoch = 0, pending = '', index = 0;
    function flush() {
        if (!pending) return;
        const lines = pending;
        pending = '';
        try {
            if (fs.existsSync(file) && fs.lstatSync(file).size + Buffer.byteLength(lines) > 1024 * 1024)
                fs.renameSync(file, file + '.1');
            fs.appendFileSync(file, lines, { mode: 0o644, flag: fs.constants.O_WRONLY |
                fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW });
        } catch (e) { /* diagnostics must not interfere with writes */ }
    }
    function event(kind, data) {
        if (!session) return;
        try {
            const t = process.hrtime();
            const entry = { ts: Date.now(), monoUs: t[0] * 1e6 + Math.floor(t[1] / 1000),
                session, mode, epoch, index: ++index, kind, data };
            let line = JSON.stringify(entry);
            if (line.length > 32768) {
                entry.data = { oversized: true };
                line = JSON.stringify(entry);
            }
            pending += line + '\n';
            if (pending.length >= 16384) flush();
        } catch (e) { /* malformed optional field */ }
    }
    function sync(ctrl) {
        flush();
        const next = traceSession(ctrl);
        const nextMode = wantsInjection(ctrl) ? 'inject' : 'observe';
        const changed = session !== next || mode !== nextMode;
        session = next;
        mode = nextMode;
        epoch = ctrl && ctrl.laneEpoch || 0;
        if (changed) event('start', { output: ctrl && ctrl.laneOutputMode });
        return changed;
    }
    return { sync, event, flush, active: () => !!session };
}

function runWorker(shmDir) {
    const dir = shmDir || DEFAULT_SHM_DIR;
    const state = { injected: false, lastKey: '', pendingKey: '', pendingCount: 0, uid: 100 };
    const journal = laneJournal(dir);
    let pmgProxy = null, guideProxy = null, guideBound = false;
    let snapshotDue = false, activeSession = '';
    function observeGuidance() {
        if (!guideProxy || guideBound || !journal.active()) return;
        guideBound = true;
        ['currentLaneGuiding', 'nextIntersection', 'conclusiveDart', 'guidingProvider'].forEach(name => {
            if (!cachedGSchema.fields[name]) return;
            const receive = value => {
                if (!journal.active()) return;
                let data = value;
                if (name === 'nextIntersection') {
                    const d = value && value.distance;
                    data = { rawDistance: d && d.rawDistance, unit: d && d.unit };
                } else if (name === 'conclusiveDart') {
                    // Keep maneuver changes without street names, coordinates or icon URLs.
                    const values = [];
                    function visit(obj, depth) {
                        if (!obj || typeof obj !== 'object' || depth > 5 || values.length >= 12) return;
                        Object.keys(obj).forEach(key => {
                            const v = obj[key];
                            if (/^(direction|rawDistance|distanceToDestination|combinedManeuverType)$/.test(key) &&
                                (typeof v === 'number' || (typeof v === 'string' && /^[A-Z0-9_]{1,48}$/.test(v))))
                                values.push([key,v]);
                            else if (depth < 5 && !Array.isArray(v)) visit(v,depth+1);
                        });
                    }
                    visit(value,0);
                    data = values;
                }
                journal.event('guidance.' + name, data);
            };
            try {
                const sub = guideProxy.subscribe ? guideProxy.subscribe({ name, onReceive: receive }) :
                    guideProxy.subscribeField(name, receive);
                Promise.resolve(sub).catch(() => journal.event('subscribe_error', name));
            } catch (e) { journal.event('subscribe_error', name); }
        });
    }
    let endpoint = null;
    let someipReady = false;
    let initPending = false;
    let oemConfirmed = false;
    let foreignBmw = false;
    let foreignLanes = false;
    let recovery = laneRecovery();
    let writing = false;
    let lastReason = 'startup';
    let lastSentUid = 0;
    let laneIndices = null;
    let verifyField = null, verifiedSeq = -1, reading = false, fieldRevision = 0;
    let lastError = '';
    let schemaHints = '';

    let lastPublished = '';
    function publishStatus(mode, laneCount) {
        lastPublished = mode;
        writeStatusAtomic(dir, {
            active: Boolean(oemConfirmed && state.injected && someipReady && endpoint),
            mode: mode || 'idle',
            endpoint: endpoint ? (endpoint.kind + ':' + endpoint.name) : 'none',
            laneCount: laneCount || 0,
            lastError,
            indices: state.injected ? laneIndices : null,
            recovery: recovery.stats, fallback: Boolean(state.cutoutOnly),
            schemaHints, reason: lastReason, uid: state.uid, sequence: sendSeq, laneEpoch: state.laneEpoch || 0, screenSeq: state.screenSeq || 0,
            ts: Date.now(),
        });
    }

    let cachedPmgSchema = null;
    let cachedGSchema = null;
    let schemaLoaded = false;
    let initRetryAt = 0;
    let initBackoffMs = 2000;

    function initSomeipIfNeeded() {
        if (someipReady || initPending || lastError === 'unsupported_schema') return;
        const now = Date.now();
        if (now < initRetryAt) return;
        try {
            if (!schemaLoaded) {
                const all = JSON.parse(fs.readFileSync(IFACES_PATH, 'utf8'));
                cachedPmgSchema = buildInterfaceSchema(all, PMG_IFACE);
                cachedGSchema = buildInterfaceSchema(all, GUIDANCE_IFACE);
                schemaHints = summarizeLaneSchema(cachedPmgSchema);
                schemaLoaded = true;
            }
            endpoint = findLaneEndpoint(cachedPmgSchema);
            if (!endpoint && !(cachedPmgSchema && cachedPmgSchema.fields.currentLaneGuiding && journal.active())) {
                lastError = 'unsupported_schema';
                publishStatus('unsupported', 0);
                return;
            }
            const someipPaths = ['/usr/lib/someip.node', '/usr/lib/node_modules/someip.node', '/opt/oap/lib/someip.node'];
            let someip = null;
            for (let si = 0; si < someipPaths.length; si++) {
                if (fs.existsSync(someipPaths[si])) {
                    someip = require(someipPaths[si]);
                    break;
                }
            }
            if (!someip) someip = require('/usr/lib/someip.node');
            const pmgInstKeys = cachedPmgSchema && cachedPmgSchema.instances && typeof cachedPmgSchema.instances === 'object'
                ? Object.keys(cachedPmgSchema.instances) : [];
            const pmgInst = pmgInstKeys.length ? pmgInstKeys[0] : 'Main_Instance';
            initPending = true;
            connectSomeipProxy(someip, cachedPmgSchema, pmgInst).then((p) => {
                if (stopped) return null;
                pmgProxy = p;
                const onLaneEv = (v, readback) => {
                    if (!v || !Array.isArray(v.rows)) return;
                    if (readback !== true) journal.event('pmg.notify', v);
                    if (stopped) {
                        // A foreign takeover during shutdown cancels the queued clear.
                        if (v.rows.length !== 1 || !v.rows[0] || Number(v.rows[0].uid) !== lastSentUid) foreignLanes = true;
                        return;
                    }
                    fieldRevision++;
                    const nowEv = Date.now();
                    if (!v.rows.length) {
                        foreignLanes = false;
                        if (!state.injected || foreignBmw) return;
                        if (!recovery.empty(nowEv, readback === true) || writing) return;
                        const wait = recovery.delay(nowEv);
                        if (wait > 0) scheduleTick(wait);
                        else {
                            // Recheck live epoch, ownership and vision before restoring.
                            if (timer) clearTimeout(timer);
                            pollOnce();
                        }
                        return;
                    }
                    const row = v.rows[0];
                    foreignLanes = !state.injected || v.rows.length !== 1 || !row ||
                        Number(row.uid) !== lastSentUid;
                    if (foreignLanes) {
                        recovery.forget();
                        scheduleTick(0);
                    } else {
                        recovery.echo(nowEv);
                    }
                };
                try {
                    const sub = typeof pmgProxy.subscribe === 'function' ?
                        pmgProxy.subscribe({ name: 'currentLaneGuiding', onReceive: onLaneEv }) :
                        pmgProxy.subscribeField('currentLaneGuiding', onLaneEv);
                    Promise.resolve(sub).catch(() => journal.event('subscribe_error', 'pmg'));
                } catch (e) { journal.event('subscribe_error', 'pmg'); }
                // Some PMG variants do not notify the writer. A single readback
                // after silence replaces periodic speculative setter calls.
                const field = cachedPmgSchema.fields && cachedPmgSchema.fields.currentLaneGuiding;
                if (field && field.getter && endpoint && endpoint.name === 'currentLaneGuiding' &&
                    typeof pmgProxy.getValue === 'function') {
                    verifyField = () => {
                        const revision = fieldRevision, seq = sendSeq, current = recovery;
                        verifiedSeq = seq;
                        reading = true;
                        current.stats.reads = (current.stats.reads || 0) + 1;
                        Promise.resolve().then(() => pmgProxy.getValue('currentLaneGuiding', 1000)).then(v => {
                            reading = false;
                            journal.event('pmg.verify', { seq, value: v });
                            if (stopped || seq !== sendSeq || current !== recovery ||
                                revision !== fieldRevision || foreignBmw || foreignLanes) return;
                            onLaneEv(v, true);
                        }, () => {
                            reading = false;
                            journal.event('pmg.verify_error', { seq });
                            current.stats.readErrors = (current.stats.readErrors || 0) + 1;
                        });
                    };
                }
                if (cachedGSchema) {
                    const gInstKeys = cachedGSchema.instances && typeof cachedGSchema.instances === 'object'
                        ? Object.keys(cachedGSchema.instances) : [];
                    const gInst = gInstKeys.length ? gInstKeys[0] : 'Main_Instance';
                    return connectSomeipProxy(someip, cachedGSchema, gInst).then((gp) => {
                        if (stopped || !gp) return;
                        guideProxy = gp;
                        observeGuidance();
                        const onGuideEv = (v) => {
                            journal.event('guidance.state', v);
                            foreignBmw = (v === 'ACTIVE' || v === 'CALCULATING_ROUTE' || v === 2);
                            if (foreignBmw) { recovery.forget(); scheduleTick(0); }
                        };
                        const subscription = typeof gp.subscribe === 'function' ?
                            gp.subscribe({ name: 'guidanceState', onReceive: onGuideEv }) :
                            gp.subscribeField('guidanceState', onGuideEv);
                        Promise.resolve(subscription).catch(() => journal.event('subscribe_error', 'guidanceState'));
                    }).catch(() => { journal.event('subscribe_error', 'guidance'); });
                }
                return null;
            }).then(() => {
                initPending = false;
                if (stopped) return;
                someipReady = true;
                lastError = '';
                initBackoffMs = 2000;
                initRetryAt = 0;
                publishStatus('ready', 0);
            }).catch((e) => {
                initPending = false;
                if (stopped) return;
                pmgProxy = null;
                someipReady = false;
                lastError = String((e && e.message) || e).slice(0, 120);
                initRetryAt = Date.now() + initBackoffMs;
                initBackoffMs = Math.min(30000, Math.round(initBackoffMs * 2.5));
                publishStatus('error', 0);
            });
        } catch (e) {
            initPending = false;
            lastError = String((e && e.message) || e).slice(0, 120);
            initRetryAt = Date.now() + initBackoffMs;
            initBackoffMs = Math.min(30000, Math.round(initBackoffMs * 2.5));
            publishStatus('error', 0);
        }
    }

    function sendLanes(lanes, uid, ctrl) {
        if (!someipReady || !pmgProxy || !endpoint) return Promise.resolve({ ok: false, error: 'not_ready' });
        const seq = sendSeq, session = activeSession, trace = journal.active();
        return sendLanesToProxy(pmgProxy, endpoint, lanes, uid, value => {
            // Attach live distances only at dispatch. Never churn the UID or
            // wireKey on every metre, or apply a range to an empty setter.
            applyLaneRange(value, ctrl, Date.now());
            if (trace) journal.event('pmg.write', { seq, reason: stopped ? 'shutdown' : lastReason, value });
        }).then(result => {
            if (trace && session === activeSession) journal.event('pmg.result', { seq, ok: result.ok });
            return result;
        });
    }

    let lastStatusWriteAt = 0;
    let lastLaneCount = 0;
    let sendSeq = 0;
    let stopped = false;
    let timer = null, timerDue = 0;
    let pendingWrite = Promise.resolve();
    publishStatus('idle', 0);

    function scheduleTick(ms) {
        if (stopped) return;
        const due = Date.now() + ms;
        if (timer && timerDue <= due) return;
        if (timer) clearTimeout(timer);
        timerDue = due;
        timer = setTimeout(pollOnce, ms);
    }

    function pollOnce() {
        timer = null;
        if (stopped) return;
        const ctrl = readJsonSafe(path.join(dir, 'control.json'), 15000);
        const inject = wantsInjection(ctrl);
        if (!inject && (!traceSession(ctrl) || state.injected || writing || state.pendingKey)) {
            shutdown();
            return;
        }
        activeSession = ctrl.laneTrace;
        if (journal.sync(ctrl)) snapshotDue = journal.active();
        initSomeipIfNeeded();
        if (someipReady && journal.active()) {
            observeGuidance();
            if (snapshotDue) {
                snapshotDue = false;
                const field = cachedPmgSchema.fields.currentLaneGuiding;
                if (field && field.getter && typeof pmgProxy.getValue === 'function') {
                    // Diagnostic snapshots never feed recovery or alter ownership.
                    const session = ctrl.laneTrace;
                    Promise.resolve().then(() => pmgProxy.getValue('currentLaneGuiding', 1000))
                        .then(value => { if (!stopped && session === activeSession) journal.event('pmg.snapshot', value); },
                            () => journal.event('pmg.snapshot_error'));
                }
            }
        }
        if (!inject || !someipReady || !endpoint) {
            scheduleTick(500);
            return;
        }
        const vst = readJsonSafe(path.join(dir, 'state.json'), 3000);
        const foreign = foreignBmw || foreignLanes;
        const now = Date.now();
        // Keep active writes serialized. A foreign owner always takes priority.
        if (writing && !foreign) { scheduleTick(100); return; }
        if (state.laneEpoch !== (ctrl.laneEpoch || 0)) recovery = laneRecovery();
        const delay = recovery.delay(now);
        // If a vehicle cannot represent a blank, retract any previous row
        // and leave the independently verified CID cutout visible.
        let wireKey, body;
        if (lastError === 'unsupported_lane_schema') lastError = '';
        if (vst && vst.lane && vst.lane.active && Array.isArray(vst.lane.lanes) && vst.lane.lanes.length) {
            // Ignore vision-only metadata when comparing the actual PMG row.
            body = buildLanePayload(endpoint, vst.lane.lanes, 0);
            if (body) wireKey = JSON.stringify(body);
            else {
                vst.lane.lanes = [];
                lastError = 'unsupported_lane_schema';
            }
        }
        const dec = decideLaneAction(state, ctrl, vst, foreign, {
            now: Date.now(), wireKey, forceReassert: delay === 0, exhausted: delay === 0 && recovery.exhausted(),
        });
        const waiting = !state.injected && state.pendingKey;
        const diagnostic = foreign ? 'native_owner' : state.cutoutOnly ?
            (lastReason === 'write_fallback' ? 'write_fallback' : 'gateway_fallback') :
            vst && vst.lane && vst.lane.active && !wireKey ?
                (lastError === 'unsupported_lane_schema' ? 'unsupported_lane_schema' : 'cutout_only') :
                waiting ? 'confirming' : '';
        if (dec.action !== 'noop') {
            lastReason = state.cutoutOnly && dec.action === 'clear' ? 'gateway_fallback' :
                dec.reassert ? 'gateway_clear' :
                (dec.action === 'clear' ? (vst ? 'lane_absent' : 'vision_stale') : dec.action);
        }
        if (diagnostic) lastReason = diagnostic;
        if (dec.action === 'send') {
            lastSentUid = dec.uid;
            const row = body.rows && body.rows[0];
            laneIndices = row ? {
                carPositionLaneIndex: body.carPositionLaneIndex,
                recommendedLaneIndex: row.recommendedCarPositionLaneIndex === undefined ?
                    row.recommendedLaneIndex : row.recommendedCarPositionLaneIndex,
            } : null;
            const seq = ++sendSeq;
            const laneCount = dec.lanes.length;
            writing = true;
            recovery.sent(Date.now(), !!dec.reassert);
            // A PMG empty or echo may arrive before this promise resolves.
            pendingWrite = sendLanes(dec.lanes, dec.uid, ctrl).then((res) => {
                writing = false;
                if (stopped || seq !== sendSeq || foreignBmw || foreignLanes) return;
                recovery.result(res && res.ok, Date.now());
                if (res && res.ok) {
                    oemConfirmed = true;
                    lastError = '';
                    lastLaneCount = laneCount;
                    publishStatus('active', lastLaneCount);
                } else {
                    oemConfirmed = false;
                    recovery.forget();
                    state.cutoutOnly = recovery.exhausted();
                    if (state.cutoutOnly) lastReason = 'write_fallback';
                    state.injected = false;
                    state.lastKey = '';
                    lastLaneCount = 0;
                    lastError = (res && res.error) ? res.error : 'write_failed';
                    publishStatus('error', 0);
                }
                lastStatusWriteAt = Date.now();
                const due = recovery.delay(lastStatusWriteAt);
                if (due !== null) scheduleTick(due);
            });
        } else if (dec.action === 'clear') {
            sendSeq++;
            oemConfirmed = false;
            // No redundant empty setter when PMG already cleared the row.
            if (delay === null && !state.cutoutOnly) {
                writing = true;
                pendingWrite = sendLanes([], dec.uid).then(() => { writing = false; });
            }
            recovery.forget();
            lastLaneCount = 0;
            publishStatus('idle', 0);
            lastStatusWriteAt = now;
        } else if (dec.action === 'yield') {
            recovery.forget();
            if (!oemConfirmed && !writing && lastPublished === 'yielded' && now - lastStatusWriteAt < 3000) {
                scheduleTick(300);
                return;
            }
            sendSeq++;
            oemConfirmed = false;
            publishStatus('yielded', 0);
            lastStatusWriteAt = now;
        } else if (!state.injected && !state.cutoutOnly && (diagnostic || lastPublished === 'confirming' ||
            lastPublished === 'unsupported_lane_schema' || lastPublished === 'cutout_only') &&
            lastPublished !== (diagnostic || 'idle')) {
            if (!diagnostic) lastReason = 'lane_absent';
            publishStatus(diagnostic || 'idle', 0);
            lastStatusWriteAt = now;
        } else if (oemConfirmed && state.injected && (now - lastStatusWriteAt >= 3000)) {
            publishStatus('active', lastLaneCount);
            lastStatusWriteAt = now;
        }
        if (dec.action === 'noop' && state.injected && oemConfirmed && verifyField &&
            verifiedSeq !== sendSeq && !reading && recovery.unconfirmed(now)) verifyField();
        scheduleTick(delay !== null && delay > 0 ? Math.min(300, delay) : 300);
    }
    scheduleTick(100);

    function shutdown() {
        if (stopped) return;
        stopped = true;
        if (timer) { clearTimeout(timer); timer = null; }
        oemConfirmed = false;
        let clearPromise = pendingWrite;
        if (state.injected && !foreignBmw && !foreignLanes) {
            state.injected = false;
            clearPromise = pendingWrite.then(() => {
                if (!foreignBmw && !foreignLanes) { ++sendSeq; return sendLanes([], ++state.uid); }
            });
        }
        publishStatus('idle', 0);
        journal.flush();
        const guard = setTimeout(() => { journal.flush(); process.exit(0); }, 500);
        if (guard && typeof guard.unref === 'function') guard.unref();
        const finish = () => { journal.flush(); clearTimeout(guard); process.exit(0); };
        clearPromise.then(finish, finish);
    }
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
}

// Zero-polling dormant supervisor: uses kernel fs.watch (0 timers, 0 SOME/IP connections when idle/parked)
// A manual diagnostic session can also request a read-only observer.
function runService(shmDir) {
    const dir = shmDir || DEFAULT_SHM_DIR;
    try { if (!fs.existsSync(dir)) fs.mkdirSync(dir); } catch (e) { /* ignore */ }
    let worker = null;
    let watcher = null;
    let stopped = false;
    let checkScheduled = false;

    writeStatusAtomic(dir, { active: false, mode: 'idle', endpoint: 'none', laneCount: 0, lastError: '', ts: Date.now() });

    function stopWorker() {
        if (!worker) return;
        const w = worker;
        worker = null;
        try { w.kill('SIGTERM'); } catch (e) { /* ignore */ }
    }

    function reconcile() {
        checkScheduled = false;
        if (stopped) return;
        const ctrl = readJsonSafe(path.join(dir, 'control.json'), 15000);
        const wantWorker = wantsInjection(ctrl) || !!traceSession(ctrl);
        if (wantWorker && !worker) {
            try {
                const child = childProcess.fork(__filename, ['--worker', dir], { stdio: 'ignore' });
                worker = child;
                child.on('exit', () => {
                    if (worker === child) worker = null;
                });
            } catch (e) {
                worker = null;
            }
        } else if (!wantWorker && worker) {
            stopWorker();
        }
    }

    function scheduleReconcile() {
        if (stopped || checkScheduled) return;
        checkScheduled = true;
        setTimeout(reconcile, 60);
    }

    reconcile();
    try {
        watcher = fs.watch(dir, (evt, fname) => {
            if (!fname || String(fname).indexOf('control.json') === 0) {
                scheduleReconcile();
            }
        });
        watcher.on('error', () => { /* ignore transient shm errors */ });
    } catch (e) {
        // Fallback only if fs.watch unsupported
        const fb = setInterval(reconcile, 5000);
        if (fb && typeof fb.unref === 'function') fb.unref();
    }

    function shutdown() {
        if (stopped) return;
        stopped = true;
        if (watcher) { try { watcher.close(); } catch (e) { /* ignore */ } watcher = null; }
        stopWorker();
        writeStatusAtomic(dir, { active: false, mode: 'stopped', endpoint: 'none', laneCount: 0, lastError: '', ts: Date.now() });
        setTimeout(() => { process.exit(0); }, 150);
    }
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
}

if (require.main === module) {
    if (process.argv[2] === '--worker') {
        runWorker(process.argv[3] || DEFAULT_SHM_DIR);
    } else {
        runService(process.argv[2] || DEFAULT_SHM_DIR);
    }
}

module.exports = {
    laneJournal, wantsInjection, traceSession,
    buildInterfaceSchema,
    zeroValue,
    findLaneEndpoint,
    summarizeLaneSchema,
    applyLaneRange, buildLanePayload,
    decideLaneAction,
    laneRecovery,
    connectSomeipProxy,
    sendLanesToProxy,
};
