'use strict';
/**
 * main.js - Cluster+ entry point for BMW iDrive 7 (MGU OAP).
 *
 * Uses BMW's native full-screen-width RHMI list (`LT_State_Wide`):
 *   - MAIN: native switches, dropdowns, live status summary, and a button to open Diagnostics.
 *   - DIAG: native full-width Live Telemetry & Diagnostics view to inspect live sensors & UDS reads.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */

const fs = require('fs');
const mgu = require('./kit/mgu');
const fontsMod = require('./kit/fonts');
const { t: tr, getLanguage, setLanguage } = require('./kit/i18n');
const { installStockBmwFonts, warmupCjkAsync, getFontStatus, trimGlyphCache } = require('./bmw_font');
const { SignalHub } = require('./signals');
const { EfficiencyTracker } = require('./efficiency');
const { VehicleProfile } = require('./vehicle_profile');
const { OverlayRenderer } = require('./overlay_renderer');
const { CidVisionClient } = require('./cid_vision_client');
const { DriverProfileStore, migrateBootSettings } = require('./driver_profile');
const { BcStateStore } = require('./bc_state_store');
const { DiagRecorder } = require('./diag_recorder');
const { renderQrPng } = require('./qr_gen');
const { formatTemp, formatSpeed } = require('./units');
const DONATE_URL = 'https://hyperionism.github.io/cockpit-plus-donate/';

function asciiOnly(str) {
    const out = tr(String(str == null ? '' : str));
    if (getLanguage() === 'en') {
        return out.replace(/\u00B0/g, ' ').replace(/[^\x20-\x7e]/g, '');
    }
    return out.replace(/[\x00-\x1f\x7f]/g, '');
}

function fmtTempAscii(tempC, units) {
    return asciiOnly(formatTemp(tempC, units).text);
}

function normalizeMemoryLevel(raw) {
    if (raw === undefined || raw === null) return 'normal';
    let val = raw;
    if (val && typeof val === 'object') {
        val = val.memory !== undefined ? val.memory
            : (val.memoryLevel !== undefined ? val.memoryLevel
                : (val.level !== undefined ? val.level : val.value));
    }
    if (val && typeof val === 'object') {
        val = val.name !== undefined ? val.name : val.value;
    }
    if (typeof val === 'number' && isFinite(val)) {
        if (val >= 2) return 'out';
        if (val === 1) return 'low';
        return 'normal';
    }
    const s = String(val || '').trim().toUpperCase();
    if (/MEMORY_OUT|CRITICAL|OOM|^OUT$/.test(s)) return 'out';
    if (/MEMORY_LOW|WARNING|^LOW$/.test(s)) return 'low';
    return 'normal';
}

function parseProcVmRssKB(statusText) {
    if (typeof statusText !== 'string' || !statusText) return 0;
    const m = /^VmRSS:\s*(\d+)\s*kB/mi.exec(statusText);
    return m ? Number(m[1]) || 0 : 0;
}

// UW-001: bounded, non-blocking, privacy-sanitized OAP Node pool RSS summary on MEMORY_LOW/OUT.
function sampleOapPoolStats(procRoot, cb) {
    const root = procRoot || '/proc';
    const done = typeof cb === 'function' ? cb : function () {};
    let fsMod;
    let pathMod;
    try {
        fsMod = require('fs');
        pathMod = require('path');
    } catch (e) {
        done(null);
        return;
    }
    fsMod.readdir(root, (err, entries) => {
        if (err || !Array.isArray(entries)) {
            done(null);
            return;
        }
        const pids = [];
        for (let i = 0; i < entries.length && pids.length < 512; i++) {
            if (/^\d+$/.test(entries[i])) pids.push(entries[i]);
        }
        let idx = 0;
        let oapNodeCount = 0;
        let totalRssKB = 0;
        let topRssKB = 0;
        const step = () => {
            if (idx >= pids.length) {
                done({
                    oapNodeCount,
                    oapPoolRssMB: Math.round(totalRssKB / 1024),
                    oapTopRssMB: Math.round(topRssKB / 1024),
                });
                return;
            }
            const pid = pids[idx++];
            fsMod.readFile(pathMod.join(root, pid, 'cmdline'), 'utf8', (e1, cmdRaw) => {
                if (e1 || !cmdRaw) {
                    setImmediate(step);
                    return;
                }
                const cmdLow = cmdRaw.replace(/\0+/g, ' ').toLowerCase();
                if (!/(?:^|\/|\s)(?:node|oap[_-]?)/.test(cmdLow)) {
                    setImmediate(step);
                    return;
                }
                fsMod.readFile(pathMod.join(root, pid, 'status'), 'utf8', (e2, stRaw) => {
                    if (!e2 && stRaw) {
                        const kb = parseProcVmRssKB(stRaw);
                        if (kb > 0) {
                            oapNodeCount++;
                            totalRssKB += kb;
                            if (kb > topRssKB) topRssKB = kb;
                        }
                    }
                    setImmediate(step);
                });
            });
        };
        step();
    });
}

function bindMemoryLevelListener(bg, deps) {
    const log = (deps && deps.log) || { warn() {} };
    const renderer = deps && deps.renderer;
    const hub = deps && deps.hub;
    const diagRecorder = deps && deps.diagRecorder;
    const procRoot = deps && deps.procRoot;
    let lastMemLowAt = 0;
    let lastMemOutAt = 0;
    let lastMemShedAt = 0;
    let lastPoolScanAt = 0;
    let memCleanedUp = false;
    let memSub = undefined;
    let memEventObj = null;
    let memProxyBound = null;

    const releaseMemSub = (evObj, sub) => {
        if (sub === undefined || sub === null) return;
        if (typeof sub === 'object') {
            const fn = typeof sub.unsubscribe === 'function' ? 'unsubscribe'
                : typeof sub.shutdown === 'function' ? 'shutdown'
                : typeof sub.stop === 'function' ? 'stop'
                : typeof sub.close === 'function' ? 'close'
                : null;
            if (!fn) return;
            try { Promise.resolve(sub[fn]()).catch(() => {}); } catch (e) { /* non-fatal */ }
            return;
        }
        if (evObj && typeof evObj.unsubscribe === 'function') {
            try { Promise.resolve(evObj.unsubscribe(sub)).catch(() => {}); } catch (e) { /* non-fatal */ }
        }
    };

    const onMemoryLevelChanged = (rawLevel) => {
        if (memCleanedUp) return;
        const lvl = normalizeMemoryLevel(rawLevel);
        if (lvl === 'normal') return;
        const now = Date.now();
        if (lvl === 'low') {
            if (lastMemLowAt > 0 && now >= lastMemLowAt && now - lastMemLowAt < 10000) return;
            lastMemLowAt = now;
        } else {
            if (lastMemOutAt > 0 && now >= lastMemOutAt && now - lastMemOutAt < 10000) return;
            lastMemOutAt = now;
        }
        try {
            let clearedLayers = 0;
            let evictedCovers = 0;
            let trimmedGlyphs = 0;
            if (!(lastMemShedAt > 0 && now >= lastMemShedAt && now - lastMemShedAt < 10000)) {
                lastMemShedAt = now;
                clearedLayers = (renderer && typeof renderer.shedInactiveCaches === 'function') ? renderer.shedInactiveCaches() : 0;
                evictedCovers = (hub && hub.mediaTracker && typeof hub.mediaTracker.shedInactiveCaches === 'function')
                    ? hub.mediaTracker.shedInactiveCaches() : 0;
                trimmedGlyphs = typeof trimGlyphCache === 'function' ? trimGlyphCache(lvl === 'out' ? 0 : 512 * 1024) : 0;
            }
            const mem = process.memoryUsage();
            const rssMB = Math.round(mem.rss / 1048576);
            const heapMB = Math.round(mem.heapUsed / 1048576);
            const extMB = Math.round((mem.external || 0) / 1048576);
            log.warn('memoryLevelChanged=' + lvl + ' rss=' + rssMB + 'MB heap=' + heapMB + 'MB ext=' + extMB +
                'MB shedLayers=' + clearedLayers + ' shedCovers=' + evictedCovers + ' trimmedGlyphs=' + trimmedGlyphs);
            if (diagRecorder && diagRecorder.active) {
                diagRecorder.recordEvent('mem_pressure', {
                    level: lvl,
                    rssMB,
                    heapMB,
                    externalMB: extMB,
                    shedLayers: clearedLayers,
                    shedCovers: evictedCovers,
                }, now);
                if (lvl === 'out') diagRecorder.flush(now);
            }
            // UW-001: after synchronous shedding, run throttled non-blocking OAP pool RSS summary
            if ((procRoot || process.platform === 'linux') &&
                !(lastPoolScanAt > 0 && now >= lastPoolScanAt && now - lastPoolScanAt < 30000)) {
                lastPoolScanAt = now;
                sampleOapPoolStats(procRoot || '/proc', (pool) => {
                    if (memCleanedUp || !pool || pool.oapNodeCount <= 0) return;
                    try {
                        log.warn('oapPoolSummary level=' + lvl + ' nodes=' + pool.oapNodeCount +
                            ' poolRss=' + pool.oapPoolRssMB + 'MB topRss=' + pool.oapTopRssMB + 'MB');
                        if (diagRecorder && diagRecorder.active) {
                            diagRecorder.recordEvent('mem_pressure_pool', {
                                level: lvl,
                                oapNodeCount: pool.oapNodeCount,
                                oapPoolRssMB: pool.oapPoolRssMB,
                                oapTopRssMB: pool.oapTopRssMB,
                            }, Date.now());
                        }
                    } catch (e) { /* non-fatal */ }
                });
            }
        } catch (e) { /* non-fatal */ }
    };

    const ocl = bg && bg.app && (bg.app._oapControllerListener || bg.app.oapControllerListener);
    const memProxy = (ocl && ocl.oapControllerSomeipProxy) ||
        (bg && bg.app && (bg.app.oapControllerSomeipProxy || bg.app._oapControllerSomeipProxy));
    if (memProxy && memProxy.memoryLevelChanged && typeof memProxy.memoryLevelChanged.subscribe === 'function') {
        const boundEventObj = memProxy.memoryLevelChanged;
        memEventObj = boundEventObj;
        try {
            Promise.resolve(boundEventObj.subscribe(onMemoryLevelChanged)).then((sub) => {
                if (memCleanedUp) {
                    releaseMemSub(boundEventObj, sub);
                } else {
                    memSub = sub;
                }
            }).catch((e) => { log.warn('memoryLevelChanged subscribe: ' + (e && e.message || e)); });
        } catch (e) { log.warn('memoryLevelChanged subscribe: ' + (e && e.message || e)); }
    } else if (memProxy && typeof memProxy.on === 'function') {
        memProxyBound = memProxy;
        memProxy.on('memoryLevelChanged', onMemoryLevelChanged);
    } else if (bg && bg.app && typeof bg.app.on === 'function') {
        memProxyBound = bg.app;
        bg.app.on('memoryLevelChanged', onMemoryLevelChanged);
    }

    return {
        cleanup() {
            memCleanedUp = true;
            const subToRelease = memSub;
            const evToRelease = memEventObj;
            memSub = undefined;
            memEventObj = null;
            if (subToRelease !== undefined && subToRelease !== null) {
                releaseMemSub(evToRelease, subToRelease);
            }
            if (memProxyBound && typeof memProxyBound.removeListener === 'function') {
                memProxyBound.removeListener('memoryLevelChanged', onMemoryLevelChanged);
                memProxyBound = null;
            }
        },
    };
}

function buildPreviewTpms(liveTpms, overrideCorner, overrideVal) {
    const base = {
        FL: { pressureBar: 2.41, targetBar: 2.41, tempC: 24 },
        FR: { pressureBar: 2.41, targetBar: 2.41, tempC: 24 },
        RL: { pressureBar: 2.62, targetBar: 2.62, tempC: 23 },
        RR: { pressureBar: 2.62, targetBar: 2.62, tempC: 23 },
    };
    const src = liveTpms && typeof liveTpms === 'object' ? liveTpms : {};
    ['FL', 'FR', 'RL', 'RR'].forEach((k) => {
        if (src[k] && typeof src[k].pressureBar === 'number') {
            base[k] = Object.assign({}, base[k], src[k]);
        }
    });
    if (overrideCorner && base[overrideCorner]) {
        base[overrideCorner] = Object.assign({}, base[overrideCorner], overrideVal);
    }
    return base;
}

function buildPreviewAlertByKey(key, units, seq, liveTpms) {
    const isBar = units && units.pressUnit === 'bar';
    const isF = units && units.tempUnit === 'F';
    if (key === 'tpms_low') {
        return {
            id: 'tpms', severity: 'amber', corner: 'FL', seq,
            label: isBar ? 'FL 1.9b' : 'FL 28psi',
            hudText: 'Tire Pressure Low',
            title: 'TIRE PRESSURE LOW',
            heroVal: isBar ? '1.9 bar' : '28 psi',
            detail: isBar ? 'Front Left: 1.9 bar (Target 2.4 bar)' : 'Front Left: 28 psi (Target 35 psi)',
            advice: 'Inflate tire when safe',
            previewTpms: buildPreviewTpms(liveTpms, 'FL', { pressureBar: 1.93, targetBar: 2.41 }),
            desc: 'TPMS Low Pressure (Amber)',
        };
    }
    if (key === 'tpms_crit') {
        return {
            id: 'tpms', severity: 'red', corner: 'FL', seq,
            label: isBar ? 'FL 1.4b' : 'FL 21psi',
            hudText: 'Tire Pressure Critical',
            title: 'TIRE FLAT - CRITICAL',
            heroVal: isBar ? '1.4 bar' : '21 psi',
            detail: isBar ? 'Front Left: 1.4 bar (Target 2.4 bar)' : 'Front Left: 21 psi (Target 35 psi)',
            advice: 'Stop safely & inspect tire',
            previewTpms: buildPreviewTpms(liveTpms, 'FL', { pressureBar: 1.44, targetBar: 2.41 }),
            desc: 'TPMS Critical Flat (Red)',
        };
    }
    if (key === 'tpms_hot') {
        return {
            id: 'tpms_temp', severity: 'amber', corner: 'FR', seq,
            label: isF ? 'FR 187\u00B0F' : 'FR 86\u00B0C',
            hudText: 'Tire Temp High',
            title: 'TIRE TEMP HIGH',
            heroVal: isF ? '187\u00B0F' : '86\u00B0C',
            detail: isF ? 'Front Right: 187\u00B0F (Limit 185\u00B0F)' : 'Front Right: 86\u00B0C (Limit 85\u00B0C)',
            advice: 'Reduce speed & let tire cool',
            previewTpms: buildPreviewTpms(liveTpms, 'FR', { tempC: 86 }),
            desc: 'TPMS Hot Tire (Amber)',
        };
    }
    if (key === 'gbx_warn') {
        return {
            id: 'gbox', severity: 'amber', seq,
            label: isF ? 'GBX 226\u00B0F' : 'GBX 108\u00B0C',
            hudText: 'Gearbox Hot',
            title: 'GEARBOX OIL HOT',
            heroVal: isF ? '226\u00B0F' : '108\u00B0C',
            detail: isF ? 'Transmission oil > 221\u00B0F' : 'Transmission oil > 105\u00B0C',
            advice: 'Reduce load & allow cooling',
            desc: 'Gearbox Hot (Amber)',
        };
    }
    if (key === 'gbx_crit') {
        return {
            id: 'gbox', severity: 'red', seq,
            label: isF ? 'GBX 244\u00B0F' : 'GBX 118\u00B0C',
            hudText: 'Gearbox Critical',
            title: 'GEARBOX TEMP CRITICAL',
            heroVal: isF ? '244\u00B0F' : '118\u00B0C',
            detail: isF ? 'Transmission oil > 239\u00B0F' : 'Transmission oil > 115\u00B0C',
            advice: 'Pull over safely & cool down',
            desc: 'Gearbox Critical (Red)',
        };
    }
    if (key === 'soc12') {
        return {
            id: 'soc12', severity: 'amber', seq,
            label: '12V 52%',
            hudText: '12V Battery Low',
            title: '12V BATTERY LOW',
            heroVal: '52%',
            detail: '12V Aux State of Charge < 55%',
            advice: 'Drive or charge to replenish 12V',
            desc: '12V Battery Low % (Amber)',
        };
    }
    if (key === 'v12') {
        return {
            id: 'v12', severity: 'red', seq,
            label: '12V 11.5V',
            hudText: '12V Battery Critical',
            title: '12V VOLTAGE CRITICAL',
            heroVal: '11.5 V',
            detail: '12V Aux Voltage < 11.7 V',
            advice: 'Check charging system / battery',
            desc: '12V Battery Critical V (Red)',
        };
    }
    return null;
}

function createBackgroundRuntime(bg) {
    const { settings, log, dataDir } = bg;
    setLanguage(settings.get('uiLanguage') || 'auto');
    installStockBmwFonts(fontsMod, { cacheDir: dataDir, log });

    migrateBootSettings(settings, fs);

    // Migrate legacy v0.6/v0.7.0 rightWidgetMode dropdown into widgetMedia + widgetTrip checkboxes once
    if (settings.values && settings.values.rightWidgetMode !== undefined) {
        const leg = settings.values.rightWidgetMode;
        delete settings.values.rightWidgetMode;
        if (leg === 'media') {
            settings.set('widgetMedia', true);
            settings.set('widgetTrip', false);
        } else if (leg === 'trip') {
            settings.set('widgetMedia', false);
            settings.set('widgetTrip', true);
        } else if (leg === 'off') {
            settings.set('widgetMedia', false);
            settings.set('widgetTrip', false);
        } else {
            settings.set('widgetMedia', true);
            settings.set('widgetTrip', true);
        }
    }

    const cjkWarmupTimer = setTimeout(() => {
        try { warmupCjkAsync(log); } catch (e) { /* non-fatal */ }
    }, 800);
    if (cjkWarmupTimer && typeof cjkWarmupTimer.unref === 'function') cjkWarmupTimer.unref();

    const hub = new SignalHub(bg);
    const effTracker = new EfficiencyTracker();
    const profileEval = new VehicleProfile();
    const renderer = new OverlayRenderer({ log, dataDir });
    const bcStateStore = new BcStateStore({ dataDir, log });
    let driverProfiles = null;
    const syncBcLastPageFromStore = () => {
        const pid = (driverProfiles && driverProfiles.activeProfileId) || '';
        const own = Boolean(driverProfiles && typeof driverProfiles.isOwnActive === 'function' && driverProfiles.isOwnActive(pid));
        const stored = bcStateStore.getPage(pid, own);
        if (stored) {
            settings.values.bcLastPage = stored;
        }
    };
    renderer.onStableBcPage = (page) => {
        if (page === 'media' || page === 'trip' || page === 'tpms') {
            settings.values.bcLastPage = page;
            const pid = (driverProfiles && driverProfiles.activeProfileId) || '';
            const own = Boolean(driverProfiles && typeof driverProfiles.isOwnActive === 'function' && driverProfiles.isOwnActive(pid));
            bcStateStore.setPage(pid, own, page);
        }
    };
    const visionClient = new CidVisionClient();
    const visiblePages = Object.create(null);
    if (hub && hub.navTracker) {
        hub.navTracker.isSelfInjectingLanes = () => {
            const st = visionClient.state;
            const lOut = settings.get('amapLaneOutput') === 'oem' ? 'oem' : 'cutout';
            return Boolean(
                (st && st.oemLane && st.oemLane.active) ||
                (lOut === 'oem' && st && st.app === 'amap' && st.lane && st.lane.active)
            );
        };
    }
    const diagRecorder = new DiagRecorder({
        log,
        dataDir,
        appVersion: (bg && bg.spec && bg.spec.version) || '',
        getIpcDiag: () => renderer.getIpcDiag(),
        getRwDiag: () => (renderer.lastSummary && renderer.lastSummary.rwDiag) ? renderer.lastSummary.rwDiag : null,
        getMediaDiag: () => {
            const mt = hub && hub.mediaTracker;
            if (!mt) return null;
            return Object.assign({}, mt.coverDecodeStats || {}, {
                queryStats: mt.coverQueryStats ? Object.assign({}, mt.coverQueryStats) : undefined,
                rpcStats: mt.rpcStats ? Object.assign({}, mt.rpcStats) : undefined,
                trackGenReasons: mt.trackGenReasons ? Object.assign({}, mt.trackGenReasons) : undefined,
                bcDiag: typeof mt.getBcDiag === 'function' ? mt.getBcDiag().slice(-12) : undefined,
            });
        },
    });
    const sanitizeShutdownReason = (raw) => {
        if (raw === undefined || raw === null) return '';
        const val = (typeof raw === 'object' && raw.reason !== undefined) ? raw.reason : raw;
        const s = String(val).trim();
        return /^[A-Za-z0-9_.:-]{1,48}$/.test(s) ? s : 'unknown';
    };
    const memListener = bindMemoryLevelListener(bg, { log, renderer, hub, diagRecorder });
    let shutdownFlushed = false;
    const flushOnShutdown = (reason) => {
        if (shutdownFlushed) return;
        shutdownFlushed = true;
        try {
            const safeReason = sanitizeShutdownReason(reason);
            diagRecorder.recordShutdownSnapshot(renderer.lastSummary, hub && hub.mediaTracker, Date.now(), safeReason || undefined);
        } catch (e) { /* non-fatal */ }
    };
    if (bg && bg.app && typeof bg.app.on === 'function') {
        bg.app.on('shutdown', flushOnShutdown);
    }
    let onProfileApplied = null;
    const VALID_POS_TARGETS = { turn_card: 1, eta_pill: 1, cluster_cid_lane: 1, speed_overlay: 1, gear_d: 1, hud_all: 1 };
    const normalizePosTarget = (raw) => {
        const k = String(raw || '');
        return VALID_POS_TARGETS[k] ? k : 'turn_card';
    };
    const ensureValidPosTarget = () => {
        const cur = settings.get('posTarget');
        const norm = normalizePosTarget(cur);
        if (cur !== norm) settings.set('posTarget', norm);
        return norm;
    };
    driverProfiles = new DriverProfileStore({
        settings,
        dataDir,
        log,
        onApplied: (st) => {
            ensureValidPosTarget();
            syncBcLastPageFromStore();
            setLanguage(settings.get('uiLanguage') || 'auto');
            if (typeof renderer.resetBcProfileAnchor === 'function') renderer.resetBcProfileAnchor();
            else renderer._bcInitPage = undefined;
            state.syncDiagDemand();
            state.tick(Date.now(), true);
            if (typeof onProfileApplied === 'function') onProfileApplied(st);
        },
    });
    syncBcLastPageFromStore();
    ensureValidPosTarget();
    if (bg && bg.signals) driverProfiles.attach(bg.signals, log);
    let prevEnabled = settings.get('enabled') !== false;

function isStationaryForDemo(tel) {
    return Boolean(tel && typeof tel.speedKmh === 'number' && isFinite(tel.speedKmh) &&
        tel.speedKmh === 0 && !tel.demo && !tel.carLocked && !tel.huPowerOff);
}

    const state = {
        hub,
        effTracker,
        profileEval,
        renderer,
        visionClient,
        driverProfiles,
        diagRecorder,
        setOnProfileApplied(fn) { onProfileApplied = fn; },
        setPageVisible(name, shown) { visiblePages[String(name || '')] = Boolean(shown); },
        diagVisible: false,
        studioDiagVisible: false,
        lastModel: null,
        syncDiagDemand() {
            hub.syncDemand(settings.values, { diagVisible: Boolean(state.diagVisible || state.studioDiagVisible) });
        },
        alertPreviewKey: null,
        alertPreviewSeq: 0,
        alertPreviewUntilMs: 0,
        hudCalibUntilMs: 0,
        hudReplayUntilMs: 0,
        onUiTick: null,
        setHudCalib(sec, nowMs) {
            const now = typeof nowMs === 'number' ? nowMs : Date.now();
            state.hudCalibUntilMs = sec > 0 ? (now + sec * 1000) : 0;
            return state.hudCalibUntilMs > now;
        },
        setHudReplay(sec, nowMs) {
            const now = typeof nowMs === 'number' ? nowMs : Date.now();
            if (!(sec > 0)) {
                state.hudReplayUntilMs = 0;
                return false;
            }
            const tel = hub.snapshot(now);
            if (!isStationaryForDemo(tel)) {
                state.hudReplayUntilMs = 0;
                return false;
            }
            state.hudReplayUntilMs = now + sec * 1000;
            return true;
        },
        setAlertPreview(key, nowMs) {
            const now = typeof nowMs === 'number' ? nowMs : Date.now();
            if (!key) {
                state.alertPreviewKey = null;
                state.alertPreviewUntilMs = 0;
                return false;
            }
            state.alertPreviewKey = key;
            state.alertPreviewSeq = (state.alertPreviewSeq + 1) % 1000000;
            state.alertPreviewUntilMs = now + 30000;
            return true;
        },
        computeModel(nowMs) {
            const now = typeof nowMs === 'number' ? nowMs : Date.now();
            const telemetry = hub.snapshot(now);
            const units = hub.resolvedUnits();
            const profile = profileEval.evaluate(telemetry, settings.values, units, now);
            const efficiency = effTracker.update({
                speedKmh: telemetry.speedKmh,
                rpm: telemetry.rpm,
                engineOn: profile.engineOn,
                hvKw: telemetry.hvKw,
                dmeFuelLh: telemetry.dmeFuelLh,
                injVolumeRaw: telemetry.injVolumeRaw,
                bcFuelLPer100km: telemetry.bcFuelLPer100km,
            }, now);
            let previewAlert = null;
            let alertPreviewRemSec = 0;
            if (state.alertPreviewKey && state.alertPreviewUntilMs > now) {
                previewAlert = buildPreviewAlertByKey(state.alertPreviewKey, units, state.alertPreviewSeq, telemetry.tpms);
                alertPreviewRemSec = Math.ceil((state.alertPreviewUntilMs - now) / 1000);
            } else if (state.alertPreviewUntilMs > 0) {
                state.alertPreviewKey = null;
                state.alertPreviewUntilMs = 0;
            }
            const hudCalibActive = state.hudCalibUntilMs > now;
            if (!hudCalibActive && state.hudCalibUntilMs > 0) state.hudCalibUntilMs = 0;
            const hudReplayActive = isStationaryForDemo(telemetry) && state.hudReplayUntilMs > now;
            if (!hudReplayActive && state.hudReplayUntilMs > 0) state.hudReplayUntilMs = 0;

            const hn = telemetry.hudNav || null;
            const isProjNav = Boolean(hn && hn.routeActive && hn.guide !== 'BMW' && hn.guide !== 'NONE');
            const appOn = settings.get('enabled') !== false;
            const jMode = settings.get('hudJunctionMode') || 'auto';
            const cluster = settings.get('displayTarget') !== 'hud';
            const hudModeNow = settings.get('hudNavMode') || 'own_nav_minimap';
            const hudNeedsJunc = settings.get('displayTarget') !== 'cluster' && hudModeNow !== 'yield_route' && hudModeNow !== 'map_projection';
            const hudNeedsLane = settings.get('displayTarget') !== 'cluster' && hudModeNow !== 'yield_route' &&
                (hudModeNow !== 'map_projection' || settings.get('hudMapNavOverlay') !== false);
            const clusterLane = cluster && settings.get('amapLaneOutput') !== 'off';
            const laneOutputMode = clusterLane && settings.get('amapLaneOutput') === 'oem' ? 'oem' : 'cutout';
            const wantCidJunc = (hudNeedsJunc && (jMode === 'auto' || jMode === 'cid_only')) ||
                (cluster && settings.get('cidJunctionCluster') !== false);
            // In OEM lane mode keep wantCidLane active so our own injected lanes don't feedback-disable capture.
            // Recheck the visible app after returning from a menu. The native
            // detector only accepts Amap, and live native lanes still win.
            const nativeLaneLocked = Boolean(hn && hn.routeEverHadNativeLanes && hn.hasLanes &&
                !(hub.navTracker && hub.navTracker.isSelfInjectingLanes()));
            const wantCidLane = (clusterLane || (hudNeedsLane && settings.get('hudShowLanes') !== false)) && !nativeLaneLocked && (!(hn && hn.hasLanes) || laneOutputMode === 'oem');
            const sleeping = Boolean(telemetry && (telemetry.carLocked || telemetry.huPowerOff));
            if (hub && hub.mediaTracker && typeof hub.mediaTracker.setVehicleSleeping === 'function') {
                hub.mediaTracker.setVehicleSleeping(sleeping);
            }
            const cockpitMenuForeground = Object.keys(visiblePages).some((k) => k !== 'HUD_CALIB' && visiblePages[k]);
            if (sleeping) {
                const ph = visionClient.getPhoneCalibrationStatus(now);
                if (ph && (ph.active || ph.pending)) visionClient.stopPhoneCalibration();
                if (diagRecorder.active) diagRecorder.stop('vehicle_sleep', now);
                const expSt = diagRecorder.getStatus(now).exportState;
                if (expSt && (expSt.active || expSt.busy)) diagRecorder.stopExportServer();
            }
            // Allow active CarPlay/AA route capture even while parked in P (0% CPU whenever no route is active or car is sleeping)
            const wantDaemon = Boolean(appOn && isProjNav && !sleeping && !cockpitMenuForeground && (wantCidJunc || wantCidLane));
            visionClient.updateControl({
                active: wantDaemon,
                screenOwner: hn && hn.screenOwner,
                screenSeq: hn && hn.screenSeq,
                laneEpoch: isProjNav ? hn.laneEpoch : 0, laneRange: hn && hn.laneRange,
                needLane: wantDaemon && wantCidLane,
                needJunction: wantDaemon && wantCidJunc,
                calibrate: false, // active phone sessions are merged by updateControl
                laneOutputMode: sleeping ? 'cutout' : laneOutputMode,
                recordFrames: Boolean(wantDaemon && diagRecorder.active),
                laneTrace: !sleeping && appOn && diagRecorder.active ? diagRecorder.session : '',
            }, now);
            const liveVision = visionClient.pollState(now);
            const cidVision = hudReplayActive
                ? {
                    daemonAlive: liveVision.daemonAlive,
                    grabberAlive: liveVision.grabberAlive,
                    capture: 'demo',
                    frames: liveVision.frames || 0,
                    imagePoolKB: liveVision.imagePoolKB || 0,
                    side: liveVision.side || 'unknown',
                    app: 'amap',
                    pixelFormat: liveVision.pixelFormat || '',
                    lastError: liveVision.lastError || '',
                    oemLane: { active: false, mode: 'demo', endpoint: 'none', laneCount: 0, lastError: '' },
                    lane: Object.assign({ active: true, roi: 'demo', lanes: [] }, visionClient.getDemoState().lane),
                    junction: Object.assign({ active: true }, visionClient.getDemoState().junction),
                    carplayJunction: { active: false, w: 0, h: 0, hash: '', rgba: null },
                    layout: visionClient.layout,
                }
                : {
                    daemonAlive: liveVision.daemonAlive,
                    grabberAlive: liveVision.grabberAlive,
                    frames: liveVision.frames || 0,
                    imagePoolKB: liveVision.imagePoolKB || 0,
                    side: liveVision.side || 'unknown',
                    capture: sleeping ? 'sleep' : !appOn ? 'off' : !isProjNav ? 'no_projection' :
                        cockpitMenuForeground ? 'menu' : !wantDaemon ? 'disabled' :
                        !liveVision.grabberAlive ? 'waiting' : 'active',
                    needLane: wantDaemon && wantCidLane,
                    needJunction: wantDaemon && wantCidJunc,
                    detected: liveVision.detected,
                    laneHeld: liveVision.laneHeld,
                    screenOwner: hn && hn.screenOwner,
                    captureStats: liveVision.captureStats,
                    app: liveVision.app,
                    pixelFormat: liveVision.pixelFormat || '',
                    lastError: liveVision.lastError || '',
                    oemLane: liveVision.oemLane,
                    lane: liveVision.lane,
                    junction: liveVision.junction,
                    carplayJunction: liveVision.carplayJunction,
                    layout: visionClient.layout,
                };
            return {
                telemetry,
                units,
                profile,
                efficiency,
                layoutTarget: (visiblePages.LAYOUT_POS || (visiblePages.STUDIO && state.studioEditing)) && !sleeping && appOn && !settings.get('demoMode') ?
                    normalizePosTarget(settings.get('posTarget')) : null,
                previewAlert,
                alertPreviewRemSec,
                hudCalibActive,
                hudReplayActive,
                cidVision,
                syncHudJunctionCrop: (spec) => visionClient.syncHudJunctionCrop(spec),
            };
        },
        tick(nowMs, forceUi) {
            const now = typeof nowMs === 'number' ? nowMs : Date.now();
            const model = state.computeModel(now);
            state.lastModel = model;
            const huOff = Boolean(model.telemetry && model.telemetry.huPowerOff);
            if (state.updateStudio) state.updateStudio(model);
            if (huOff) {
                if (!state._huPowerOffSent) {
                    state._huPowerOffSent = true;
                    bcStateStore.flushSync();
                    renderer.render(model, Object.assign({}, settings.values, { enabled: false }), now);
                }
                syncLaneAnimTimer(false);
                syncMediaMarqueeTimer(false, false);
                syncTripSmoothTimer(false);
                return model;
            }
            state._huPowerOffSent = false;
            renderer.render(model, settings.values, now);
            try { diagRecorder.tick(model, renderer.lastSummary, now); } catch (e) { /* non-fatal */ }
            const animating = Boolean(
                model.telemetry && model.telemetry.hudNav && model.telemetry.hudNav.laneAnimating &&
                !(renderer.lastSummary && renderer.lastSummary.wocHudCoexist) &&
                settings.get('hudNavMode') !== 'map_projection'
            );
            syncLaneAnimTimer(animating);
            syncMediaMarqueeTimer(Boolean(renderer.mediaMarqueeActive), Boolean(renderer.mediaMarqueeGpuActive));
            syncTripSmoothTimer(typeof renderer.needsTripSmooth === 'function' && renderer.needsTripSmooth());
            if (typeof state.onUiTick === 'function') {
                state.onUiTick(model, now, Boolean(forceUi));
            }
            return model;
        },
        cleanup() {
            clearInterval(timer);
            clearTimeout(cjkWarmupTimer);
            if (speedFastTimer) {
                clearTimeout(speedFastTimer);
                speedFastTimer = null;
            }
            if (mediaFastTimer) {
                clearTimeout(mediaFastTimer);
                mediaFastTimer = null;
            }
            syncLaneAnimTimer(false);
            syncMediaMarqueeTimer(false, false);
            syncTripSmoothTimer(false);
            flushOnShutdown('cleanup');
            if (bg && bg.app && typeof bg.app.removeListener === 'function') {
                bg.app.removeListener('shutdown', flushOnShutdown);
            }
            memListener.cleanup();
            bcStateStore.stop();
            diagRecorder.shutdown();
            visionClient.shutdown();
            hub.stop();
            renderer.close();
        },
    };

    let laneAnimTimer = null;
    function syncLaneAnimTimer(active) {
        if (active && !laneAnimTimer) {
            laneAnimTimer = setInterval(() => {
                try {
                    const now = Date.now();
                    if (hub.navTracker && typeof renderer.renderHudNavFast === 'function') {
                        const navSnap = hub.navTracker.snapshot(now);
                        const stillAnim = Boolean(navSnap && navSnap.laneAnimating);
                        if (renderer.renderHudNavFast(navSnap, settings.values, now)) {
                            if (!stillAnim) syncLaneAnimTimer(false);
                            return;
                        }
                    }
                    state.tick(now, false);
                } catch (e) { log.warn('anim tick: ' + (e.message || e)); }
            }, 50);
            if (laneAnimTimer && typeof laneAnimTimer.unref === 'function') laneAnimTimer.unref();
        } else if (!active && laneAnimTimer) {
            clearInterval(laneAnimTimer);
            laneAnimTimer = null;
        }
    }

    let lastTrimGcMs = 0;
    let trimGcTimer = null;
    function maybeTrimMemory(nowMs) {
        if (typeof global.gc !== 'function') return;
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        if (trimGcTimer || (now - lastTrimGcMs) < 30000) return;
        trimGcTimer = setTimeout(() => {
            trimGcTimer = null;
            try {
                if (process.memoryUsage().rss >= 150 * 1048576) {
                    lastTrimGcMs = Date.now();
                    global.gc();
                }
            } catch (e) { /* ignore */ }
        }, 150);
        if (trimGcTimer && typeof trimGcTimer.unref === 'function') trimGcTimer.unref();
    }

    let mediaMarqueeTimer = null;
    let mediaMarqueeIntervalMs = 0;
    function syncMediaMarqueeTimer(active, gpuMode) {
        const wantMs = gpuMode ? 66 : 100;
        if (active) {
            if (mediaMarqueeTimer && mediaMarqueeIntervalMs === wantMs) return;
            if (mediaMarqueeTimer) clearInterval(mediaMarqueeTimer);
            mediaMarqueeIntervalMs = wantMs;
            mediaMarqueeTimer = setInterval(() => {
                try { flushMediaFast(); } catch (e) { log.warn('marquee tick: ' + (e.message || e)); }
            }, wantMs);
            if (mediaMarqueeTimer && typeof mediaMarqueeTimer.unref === 'function') mediaMarqueeTimer.unref();
        } else if (mediaMarqueeTimer) {
            clearInterval(mediaMarqueeTimer);
            mediaMarqueeTimer = null;
            mediaMarqueeIntervalMs = 0;
        }
    }

    let tripSmoothTimer = null;
    function syncTripSmoothTimer(active) {
        if (active) {
            if (tripSmoothTimer) return;
            tripSmoothTimer = setInterval(() => {
                try {
                    const keep = typeof renderer.tickTripBoomerangSmooth === 'function'
                        ? renderer.tickTripBoomerangSmooth(Date.now())
                        : false;
                    if (!keep) syncTripSmoothTimer(false);
                } catch (e) { log.warn('trip smooth: ' + (e.message || e)); }
            }, 33);
            if (tripSmoothTimer && typeof tripSmoothTimer.unref === 'function') tripSmoothTimer.unref();
        } else if (tripSmoothTimer) {
            clearInterval(tripSmoothTimer);
            tripSmoothTimer = null;
        }
    }

    let lastSpeedFastAt = 0;
    let speedFastTimer = null;
    let pendingSpeedKmh = null;
    const flushSpeedFast = () => {
        speedFastTimer = null;
        if (pendingSpeedKmh === null) return;
        const spd = pendingSpeedKmh;
        pendingSpeedKmh = null;
        lastSpeedFastAt = Date.now();
        try {
            if (settings.get('enabled') !== false && typeof renderer.renderSpeedFast === 'function') {
                renderer.renderSpeedFast(spd, hub.resolvedUnits(), settings.values, lastSpeedFastAt);
            }
        } catch (e) { log.warn('speed fast: ' + (e.message || e)); }
    };
    hub.onSpeedChange = (val, nowMs) => {
        if (val !== 0) renderer.clearStudio();
        pendingSpeedKmh = val;
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const elapsed = now - lastSpeedFastAt;
        if (elapsed >= 33 && !speedFastTimer) {
            flushSpeedFast();
        } else if (!speedFastTimer) {
            speedFastTimer = setTimeout(flushSpeedFast, Math.max(5, 33 - elapsed));
            if (speedFastTimer && typeof speedFastTimer.unref === 'function') speedFastTimer.unref();
        }
    };

    let mediaFastTimer = null;
    let lastTrimCoverRev = null;
    const flushMediaFast = () => {
        mediaFastTimer = null;
        const now = Date.now();
        try {
            if (settings.get('enabled') === false) return;
            if (hub.mediaTracker && typeof renderer.renderMediaFast === 'function') {
                const snap = hub.mediaTracker.snapshot(now, Boolean(settings.get('demoMode')));
                if (snap && snap.coverRev !== undefined && snap.coverRev !== null && snap.coverRev !== lastTrimCoverRev) {
                    const hadPrev = lastTrimCoverRev !== null;
                    lastTrimCoverRev = snap.coverRev;
                    if (hadPrev) maybeTrimMemory(now);
                }
                const handled = renderer.renderMediaFast(snap, settings.values, now);
                syncMediaMarqueeTimer(Boolean(renderer.mediaMarqueeActive), Boolean(renderer.mediaMarqueeGpuActive));
            syncTripSmoothTimer(typeof renderer.needsTripSmooth === 'function' && renderer.needsTripSmooth());
                if (!handled && renderer._lastMediaCtx && renderer._lastMediaCtx.panelAllowed &&
                    renderer._lastMediaCtx.page === 'media') {
                    return;
                }
            }
        } catch (e) { log.warn('media fast: ' + (e.message || e)); }
    };

    let callRecoverTimer = null;
    hub.onCallStateChange = (st, prev) => {
        if (callRecoverTimer) {
            clearTimeout(callRecoverTimer);
            callRecoverTimer = null;
        }
        try { state.tick(Date.now(), false); } catch (e) { log.warn('call tick: ' + (e.message || e)); }
        if (st === 0 && prev > 0) {
            callRecoverTimer = setTimeout(() => {
                callRecoverTimer = null;
                try { state.tick(Date.now(), false); } catch (e) { log.warn('call recover tick: ' + (e.message || e)); }
            }, 2100);
            if (callRecoverTimer && typeof callRecoverTimer.unref === 'function') callRecoverTimer.unref();
        }
    };
    hub.start();
    if (hub.mediaTracker) {
        hub.mediaTracker.onBcClick = () => {
            try { state.tick(Date.now(), false); } catch (e) { log.warn('bc tick: ' + (e.message || e)); }
        };
        hub.mediaTracker.onMediaChange = () => {
            if (!mediaFastTimer) {
                mediaFastTimer = setTimeout(flushMediaFast, 25);
                if (mediaFastTimer && typeof mediaFastTimer.unref === 'function') mediaFastTimer.unref();
            }
        };
    }
    renderer.onHostStateChange = () => {
        try { state.tick(Date.now(), false); } catch (e) { log.warn('host tick: ' + (e.message || e)); }
    };
    renderer.connect();
    hub.syncDemand(settings.values, { diagVisible: false });

    settings.onChange((key) => {
        if (key === 'bcLastPage') return;
        setLanguage(settings.get('uiLanguage') || 'auto');
        state.syncDiagDemand();
        const nowEnabled = settings.get('enabled') !== false;
        if (!prevEnabled && nowEnabled) {
            if (hub.mediaTracker && typeof hub.mediaTracker.refresh === 'function') {
                hub.mediaTracker.refresh();
            }
            hub.pollNow().then(() => state.tick(Date.now(), true)).catch(() => {});
        }
        prevEnabled = nowEnabled;
        state.tick(Date.now(), true);
    });
    if (bg && typeof bg.onSystemLanguageChange === 'function') {
        bg.onSystemLanguageChange(() => {
            if ((settings.get('uiLanguage') || 'auto') === 'auto') {
                setLanguage('auto');
                state.tick(Date.now(), true);
            }
        });
    }

    const timer = setInterval(() => {
        try { state.tick(Date.now(), false); } catch (e) { log.warn('tick: ' + (e.message || e)); }
    }, 250);
    state.tick(Date.now(), false);

    state.maybeTrimMemory = maybeTrimMemory;
    return state;
}

mgu.run({
    async background(bg) {
        return createBackgroundRuntime(bg);
    },
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const runtime = ctx.background || createBackgroundRuntime(ctx);
        const { hub, renderer, visionClient, driverProfiles, diagRecorder, computeModel, tick } = runtime;

        let mainVisible = Boolean(ui && typeof ui.isVisible === 'function' && ui.isVisible('MAIN'));
        let alertsVisible = false;
        let layoutPosVisible = false;
        let hudCalibVisible = false;
        let diagVisible = false;
        let lastMainUpdate = 0;
        let lastHudCalibUpdate = 0;
        let lastDiagUpdate = 0;
        const lastRowCache = Object.create(null);

        let lastAppliedLangPref = null;
        const syncUiLanguage = (force) => {
            const pref = settings.get('uiLanguage') || 'auto';
            if (!force && pref === lastAppliedLangPref) return;
            lastAppliedLangPref = pref;
            Object.keys(lastRowCache).forEach((k) => { delete lastRowCache[k]; });
            if (ui && typeof ui.applyLanguage === 'function') {
                ui.applyLanguage(pref).catch(() => {});
            } else {
                setLanguage(pref);
            }
            try { ui.text('BTN_READ_NOW', tr('Read UDS Sensors Now')); } catch (e) { /* ignore */ }
            try { syncDiagRecordStatus(Date.now()); } catch (e) { /* ignore */ }
        };
        function syncHudControls() {
            if (!ui.visible) return;
            const rawMode = settings.get('hudNavMode') || 'own_nav_minimap';
            const mode = (rawMode === 'oem_nav_vision' || rawMode === 'yield_lanes') ? 'yield_route' : rawMode;
            const isMap = mode === 'map_projection';
            const isYield = mode === 'yield_route';
            ['hudMapMode', 'hudMapSize', 'hudMapZoom', 'hudMapPureFilter', 'hudMapNavOverlay'].forEach((k) => {
                ui.visible('SET_' + k.toUpperCase(), isMap);
            });
            ['hudLayoutProfile', 'hudJunctionMode', 'hudJunctionTriggerM'].forEach((k) => {
                ui.visible('SET_' + k.toUpperCase(), !isYield && !isMap);
            });
            ui.visible('SET_HUDSHOWLANES', !isYield);
            ['hudShowTurn', 'hudShowRoad'].forEach((k) => {
                ui.visible('SET_' + k.toUpperCase(), !isYield);
            });
        }
        syncUiLanguage(true);
        syncHudControls();
        settings.onChange((key, value) => {
            if (key === 'bcLastPage') return;
            if (key === 'mClusterSportPolicy' && settings.values) {
                settings.values._mClusterPolicyV = 1;
            }
            driverProfiles.onSettingChanged(key, value);
            if (key==='hudNavMode') syncHudControls();
            if (key === 'uiLanguage') {
                syncUiLanguage(true);
                tick(Date.now(), true);
            }
        });
        runtime.setOnProfileApplied(() => {
            syncHudControls();
            syncUiLanguage(true);
            tick(Date.now(), true);
        });
        if (typeof ctx.onSystemLanguageChange === 'function') {
            ctx.onSystemLanguageChange(() => {
                if ((settings.get('uiLanguage') || 'auto') === 'auto') {
                    syncUiLanguage(true);
                    tick(Date.now(), true);
                }
            });
        }

        function setTwoRow(name, row1, row2) {
            const r1 = asciiOnly(row1);
            const r2 = asciiOnly(row2);
            const key = r1 + '\n' + r2;
            if (lastRowCache[name] === key) return;
            lastRowCache[name] = key;
            ui.cells(name, 0, { Text1stRow: r1, Text2ndRow: r2 });
        }

        function getFeatherAlpha() {
            const n = Math.round(Number(settings.get('mapBezelFeatherAlpha')));
            return (isFinite(n) && n >= 1 && n <= 100) ? n : 50;
        }

        function syncFeatherAlphaRow() {
            const val = getFeatherAlpha();
            setTwoRow(
                'BTN_FEATHER_ALPHA',
                tr('Bezel fade opacity') + ': ' + val + '%',
                tr('Use -/+ below (1%-100%) | Click to reset 50%')
            );
        }

        function stepFeatherAlpha(delta) {
            const cur = getFeatherAlpha();
            const next = (cur === 1 && delta > 0)
                ? Math.min(100, delta)
                : Math.max(1, Math.min(100, cur + delta));
            if (next !== cur) {
                settings.set('mapBezelFeatherAlpha', next);
            }
            syncFeatherAlphaRow();
        }

        const POS_TARGETS = {
            turn_card:        { label: 'Turn card',             xKey: 'turnCardNudgeX',       yKey: 'turnCardNudgeY',      minX: -520, maxX: 520,  minY: -12,  maxY: 500 },
            eta_pill:         { label: 'ETA capsule',           xKey: 'etaPillNudgeX',        yKey: 'etaPillNudgeY',       minX: -520, maxX: 520,  minY: -560, maxY: 60  },
            cluster_cid_lane: { label: 'Cluster lane bar',      xKey: 'clusterCidLaneNudgeX', yKey: 'clusterCidLaneNudgeY',minX: -520, maxX: 520,  minY: -500, maxY: 120 },
            speed_overlay:    { label: 'Digital speed',         xKey: 'speedOverlayNudgeX',   yKey: 'speedOverlayNudgeY',  minX: -300, maxX: 960,  minY: -300, maxY: 220 },
            gear_d:           { label: 'Gear display',          xKey: 'gearNudgeX',           yKey: 'gearNudgeY',          minX: -300, maxX: 1220, minY: -360, maxY: 230 },
            hud_all:          { label: 'Cockpit+ HUD guidance', xKey: 'hudNudgeX',            yKey: 'hudNudgeY',           minX: -40,  maxX: 40,   minY: -40,  maxY: 80  },
        };

        function currentPosTarget() {
            const k = String(settings.get('posTarget') || '');
            return POS_TARGETS[k] || POS_TARGETS.turn_card;
        }

        function currentPosStep() {
            const n = Number(settings.get('posStep'));
            return (n === 2 || n === 10 || n === 30) ? n : 10;
        }

        function syncLayoutPosStatus() {
            const cfg = currentPosTarget();
            const step = currentPosStep();
            const vx = cfg.xKey ? Math.round(Number(settings.get(cfg.xKey)) || 0) : 0;
            const vy = cfg.yKey ? Math.round(Number(settings.get(cfg.yKey)) || 0) : 0;
            const fmtSigned = (n) => (n > 0 ? ('+' + n) : String(n));
            const row1 = cfg.yKey
                ? (tr(cfg.label) + '  |  X ' + fmtSigned(vx) + ' px, Y ' + fmtSigned(vy) + ' px')
                : (tr(cfg.label) + '  |  X ' + fmtSigned(vx) + ' px');
            const row2 = cfg.yKey
                ? (tr('Step') + ': ' + step + ' px  |  X [' + cfg.minX + '..+' + cfg.maxX + '], Y [' + cfg.minY + '..+' + cfg.maxY + ']')
                : (tr('Step') + ': ' + step + ' px  |  X [' + cfg.minX + '..+' + cfg.maxX + ']');
            setTwoRow('POS_STATUS', row1, (renderer._studioCount ? tr('Preview') + '  |  ' : '') + row2);
        }

        function nudgeSelectedPos(dx, dy) {
            const cfg = currentPosTarget();
            const step = currentPosStep();
            if (dx && cfg.xKey) {
                const curX = Math.round(Number(settings.get(cfg.xKey)) || 0);
                const nextX = Math.max(cfg.minX, Math.min(cfg.maxX, curX + dx * step));
                settings.set(cfg.xKey, nextX);
            }
            if (dy && cfg.yKey) {
                const curY = Math.round(Number(settings.get(cfg.yKey)) || 0);
                const nextY = Math.max(cfg.minY, Math.min(cfg.maxY, curY + dy * step));
                settings.set(cfg.yKey, nextY);
            }
            syncLayoutPosStatus();
        }

        function syncAlertPreviewStatus(model) {
            const pa = model && model.previewAlert;
            const rem = model && model.alertPreviewRemSec ? model.alertPreviewRemSec : 0;
            const dismissed = Boolean(renderer.lastSummary && renderer.lastSummary.alertDismissed);
            if (pa && rem > 0) {
                setTwoRow(
                    'ALERT_PREVIEW_STATUS',
                    tr(dismissed ? 'Dismissed via BC: ' : 'Showing: ') + tr(pa.hudText || pa.label) + ' (' + rem + 's)',
                    tr(pa.desc || 'Preview active') + (dismissed ? (' - ' + tr('Tap any alert to re-trigger')) : (' - ' + tr('Press BC to dismiss')))
                );
            } else {
                setTwoRow(
                    'ALERT_PREVIEW_STATUS',
                    tr('No Alert Preview Active'),
                    tr('Tap any alert below to auto-switch Right Widget & HUD for 30s')
                );
            }
        }

        function updateMainSummary(model) {
            const t = model.telemetry;
            const units = model.units;
            const sum = renderer.lastSummary || {};
            const hero = sum.hero || { value: '--', unit: '' };
            const enabled = settings.get('enabled') !== false;

            if (renderer.slotStatus && (renderer.slotStatus.conflictSlot || renderer.slotStatus.conflictScene)) {
                const isScene = Boolean(renderer.slotStatus.conflictScene && !renderer.slotStatus.conflictSlot);
                setTwoRow(
                    'STATUS_SUMMARY',
                    isScene
                        ? (tr('Action Needed: Stale cluster-render.local.conf') + ' (' + renderer.slotStatus.sceneId + ')')
                        : (tr('Action Needed: Revert cluster-render.local.conf') + ' (' + renderer.slotStatus.panelSlot + ')'),
                    isScene
                        ? tr('panel_scene_id 0x010004f0 conflicts with map; reinstall cockpit-fullview or set 0x010004f8')
                        : tr('Slot 0x202 hides Power Gauge; reinstall cockpit-fullview to restore 0x203')
                );
                return;
            }

            const clusterNote = (sum.showMapOverlay || sum.nativePanelReleased) ? ('  |  ' + tr('Map 0x100 (BC OK)'))
                : (sum.isCharging ? ('  |  ' + tr('Charging (auto)'))
                    : (sum.hudYieldedToNav ? ('  |  ' + tr('HUD yielded') + ' (' + (sum.hudYieldReason || 'mini-map') + ')')
                        : (sum.wocHudOverlay ? ('  |  ' + tr('HUD over Waze'))
                            : (sum.showOwnHudNav ? ('  |  ' + tr('HUD + Nav')) : ''))));
            const verPrefix = (ctx.spec && ctx.spec.version) ? ('v' + ctx.spec.version + '  |  ') : '';
            const stateTag = verPrefix + (!enabled ? tr('Metrics Paused')
                : (renderer.ready ? tr('Metrics Active') : tr('Waiting for cluster-render')) +
                  '  |  ' + (t.demo ? tr('Demo') : tr('Live')) + ' ' + model.profile.mode.toUpperCase().replace('_', ' ') +
                  clusterNote);

            const socPart = (typeof t.soc === 'number' && isFinite(t.soc)) ? ('SOC ' + Math.round(t.soc) + '%')
                : (tr('OIL') + ' ' + fmtTempAscii(t.oilTempC, units));
            const gearPart = sum.isCharging ? (tr('Stage') + ' P') : (sum.inNormalD ? (tr('Gear') + ' D' + Math.round(t.gear)) : (tr('Stage') + ' ' + (t.stage || '--')));
            const detailLine = hero.value + ' ' + hero.unit +
                '  |  ' + asciiOnly(sum.subText || '--') +
                '  |  ' + socPart +
                '  |  ' + gearPart;

            setTwoRow('STATUS_SUMMARY', stateTag, detailLine);

            const targetNames = { both: tr('Cluster + HUD'), cluster: tr('Cluster only'), hud: tr('HUD only') };
            const genLine = (enabled ? tr('Enabled') : tr('Paused')) + '  |  ' +
                (targetNames[settings.get('displayTarget') || 'both'] || tr('Cluster + HUD')) +
                '  |  ' + tr('Units') + ': ' + units.system.toUpperCase();
            setTwoRow('TAB_GENERAL', tr('General'), genLine);

            const rwParts = [];
            if (settings.get('widgetMedia') !== false) rwParts.push(tr('Media'));
            if (settings.get('widgetTrip') !== false) rwParts.push(tr('Trip'));
            if (settings.get('widgetTpms') !== false) rwParts.push(tr('Tires'));
            if (sum.isCharging) rwParts.push(tr('Charging'));
            const clusExtras = [];
            if (settings.get('clusterTurnCard') !== false) clusExtras.push(tr('Turn'));
            if (settings.get('clusterEtaPill') !== false) clusExtras.push('ETA');
            if (sum.showClusterSpeed) clusExtras.push(tr('Spd'));
            if (settings.get('cabinTempDisplay') !== false) clusExtras.push(tr('Cabin'));
            if (settings.get('hvSocGauge') !== false && (model.profile.vehicleType === 'phev' || model.profile.vehicleType === 'bev')) clusExtras.push('HV%');
            const mapModeVal = String(settings.get('mapHostMode') || 'fullview_dials');
            const mapModeLbl = mapModeVal === 'center_panel' ? tr('Center Map')
                : (mapModeVal === 'native' ? tr('Native Map') : tr('FullView'));
            const clusLine = mapModeLbl +
                '  |  ' + tr('Widgets') + ': ' + (rwParts.length ? rwParts.join('+') : tr('Off')) +
                (clusExtras.length ? ('  |  +' + clusExtras.join('/')) : '') +
                '  |  ' + tr('Gear') + ': ' + (settings.get('gearDisplay') || 'off');
            setTwoRow('TAB_CLUSTER', tr('Cluster'), clusLine);

            const hwMode = settings.get('hudHeadway') || 'full';
            const hudLine = tr('Nav') + ': ' + (settings.get('hudNavMode') || 'own_nav_minimap') +
                '  |  ' + tr('Headway') + ': ' + hwMode +
                '  |  ' + (settings.get('hudLine1') || 'efficiency_gear') +
                '/' + (settings.get('hudLine2') || 'power') +
                '/' + (settings.get('hudLine3') || 'brake');
            setTwoRow('TAB_HUD', tr('HUD'), hudLine);
        }

        function syncDiagRecordStatus(nowMs) {
            const now = typeof nowMs === 'number' ? nowMs : Date.now();
            const st = diagRecorder.getStatus(now);
            const exp = st.exportState || {};
            try {
                if (st.active) {
                    ui.text('BTN_REC_LOGS', tr('Stop Log Recording') + ' (' + st.events + '/' + st.frames + ')');
                } else {
                    ui.text('BTN_REC_LOGS', tr('Record Debug Logs (30 min)'));
                }
            } catch (e) { /* ignore */ }
            try {
                if (exp.busy) {
                    ui.text('BTN_EXPORT_LOGS', tr('Packing & Starting Log Server...'));
                } else if (st.active || exp.active) {
                    ui.text('BTN_EXPORT_LOGS', tr(st.active ? 'Stop recording and export' : 'Update download archive'));
                } else {
                    ui.text('BTN_EXPORT_LOGS', tr('Export Logs via Phone QR'));
                }
            } catch (e) { /* ignore */ }
            if (ui.visible) {
                ui.visible('BTN_STOP_EXPORT', Boolean(exp.active || exp.busy));
                ui.visible('DIAG_LOG_QR', Boolean(!st.active && exp.active && !exp.busy && !exp.error && exp.qrPng));
            }
            const recCrashTag = getLanguage() === 'zh-CN'
                ? ' [含崩溃前记录] '
                : (getLanguage() === 'zh-TW' ? ' [含崩潰前記錄] ' : ' [includes pre-crash trace] ');
            const recDesc = st.active
                ? (tr('Recording') + (st.recovered ? recCrashTag : ' ') +
                    '(' + (st.totalElapsedSec > 0 ? (Math.ceil(st.totalElapsedSec / 60) + 'm total / ') : '') +
                    Math.ceil(st.remainSec / 60) + 'm left | ' + st.events + ' ev / ' + st.frames + ' img)')
                : tr('Recording Idle');
            let expDesc = tr('Phone QR idle');
            if (exp.busy) expDesc = tr('Packing logs...');
            else if (exp.error) expDesc = tr('Export Error') + ' ' + exp.error;
            else if (exp.active && st.active) expDesc = tr('Stop recording and export');
            else if (exp.active) {
                const parts = [];
                if (exp.localTime) parts.push(exp.localTime);
                else if (exp.archiveName) parts.push(exp.archiveName);
                if (exp.durationSec > 0) {
                    parts.push(exp.durationSec < 60 ? (exp.durationSec + 's') : (Math.ceil(exp.durationSec / 60) + 'm'));
                }
                parts.push(Math.max(1, Math.round((exp.archiveSize || 0) / 1024)) + ' KB');
                expDesc = parts.join(' | ');
            }
            setTwoRow('DIAG_LOG_STATUS', tr('Diagnostic Log Recording & Export'), recDesc + ' | ' + expDesc);
        }

        function updateDiagRows(model) {
            const t = model.telemetry;
            const units = model.units;
            const profile = model.profile;
            const sum = renderer.lastSummary || {};
            const hero = sum.hero || { value: '--', unit: '' };
            const spd = formatSpeed(t.speedKmh, units);
            const diagStats = (hub.uds && hub.uds.stats) || {};

            const connState = renderer.ready ? tr('Connected') : (renderer.connected ? tr('Handshake') : tr('Disconnected'));
            const clusterModeNote = renderer.slotStatus.conflictSlot
                ? (renderer.slotStatus.panelSlot + ' (BLOCKS POWER GAUGE - revert local.conf!)')
                : (renderer.slotStatus.conflictScene
                    ? (renderer.slotStatus.sceneId + ' (CONFLICTS WITH MAP - set 0x010004f8!)')
                    : (sum.nativePanelReleased ? 'native 0x100 (0x203 off -> stock BC 0x200)'
                        : (sum.showMapOverlay ? 'map 0x100 (BC widget OK)'
                            : (sum.panelAllowed ? ('panel ' + renderer.slotStatus.panelSlot + ' [RW:' + (sum.rightWidgetPage || 'off') + ']') : 'cluster idle'))));
            const hudNote = sum.hudYieldedToNav ? ('HUD yielded (' + (sum.hudYieldReason || 'nav') + ')')
                : (sum.wocHudOverlay ? 'HUD 3-line over Waze'
                    : (sum.showOwnHudNav ? ('HUD ' + (sum.showHudRoad ? 'RoadBanner+Nav' : 'FullNav')) : (sum.showHud ? 'HUD 3-line' : 'HUD off')));
            const fSt = getFontStatus();
            const fontTag = fSt.source === 'bmw_stock_ttf'
                ? 'BMW TTF'
                : (fSt.source === 'bundled_vector_sans'
                    ? 'Vector Sans'
                    : ('Ubuntu' + (fSt.error ? ' (' + fSt.error + ')' : '')));
            const refusedNote = renderer.refused.length ? (' | Refused: ' + renderer.refused[renderer.refused.length - 1]) : '';
            const hostStateWord = sum.hostingState === 'live' ? 'active' : sum.hostingState;
            const hostTag = !sum.crHostLayers
                ? 'host=no-host-layers'
                : (hostStateWord
                    ? ('host=' + hostStateWord + (sum.hostingReason ? '(' + sum.hostingReason + ')' : ''))
                    : ('host=' + (sum.hostModeActive || 'native')));
            const maskTag = (sum.crHostLayers && sum.bezelMaskMode && sum.bezelMaskMode !== 'off')
                ? (' mask=' + sum.bezelMaskMode + (sum.crHostMask ? '(shader)' : '(hm=0)'))
                : '';
            const wocTag = sum.wazeStatus
                ? ('woc=' + (sum.wazeStatus.state || '?') + '@' + (sum.wazeStatus.target || '?') + (sum.wazeStatus.error ? '(' + sum.wazeStatus.error + ')' : ''))
                : 'woc=absent';
            setTwoRow(
                'DIAG_RENDER',
                'Cluster & HUD Renderer (' + connState + ' - Font: ' + fontTag + ')',
                clusterModeNote + ' | ' + hostTag + (sum.mapHostedInto ? '->' + sum.mapHostedInto : '') + maskTag + ' | ' + wocTag + ' | ' + hudNote + ' | Layers: ' + renderer.layerCount() + '/64 (' +
                    (renderer.pixelBytesTotal() / 1048576).toFixed(2) + ' MiB)' + refusedNote
            );

            const hn = t.hudNav || {};
            const navModeLabel = settings.get('hudNavMode') || 'own_nav_minimap';
            const cockpitNavNote = (sum.standbyRescue ? ' | Standby:On' : '') +
                (sum.showClusterTurnCard ? ' | Card:On' : '') +
                (sum.showClusterEtaPill ? ' | ETA:On' : '') +
                (typeof sum.turnDistMeters === 'number' ? (' | Turn:' + sum.turnDistMeters + 'm') : '') +
                (hn.show && hn.show.src ? (' | Src:' + hn.show.src) : '') +
                (hn.routeActive ? (' | ev=' + (hn.lastEventCount || 0) + '/' + (hn.lastEventRaw || 0) + (hn.lastEventKinds && hn.lastEventKinds.length ? '(' + hn.lastEventKinds.join(',') + ')' : '')) : '');
            const vObj = model.cidVision || {};
            const oemTag = (vObj.oemLane && vObj.oemLane.active)
                ? (' | Lane:OEM(' + (vObj.oemLane.laneCount || 0) + ')')
                : (sum.hudCidLaneActive ? ' | Lane:Cutout' : '');
            const dpSt = driverProfiles.getStatus();
            const dpTag = dpSt.profileId ? (' | Key:' + dpSt.shortId + (dpSt.own ? '(Own)' : '(Shared)')) : '';
            const visionTag = ' | CID:' + (vObj.daemonAlive
                ? ('OK(' + (vObj.app || '?') + '/' + (vObj.side || '?') + ' f=' + (vObj.frames || 0) + (vObj.pixelFormat ? ' ' + vObj.pixelFormat : '') + ')')
                : 'Standby') +
                (vObj.lastError ? (' err=' + String(vObj.lastError).slice(0, 48)) : '') +
                oemTag + dpTag +
                (sum.hudCidJuncActive ? ' [P1-3D]' : (sum.hudCarplayJuncActive ? ' [P2-CarPlay]' : ''));
            const navDetail = (hn.summary || 'No active route') +
                cockpitNavNote +
                visionTag +
                (hn.hudSlots ? (' | DCSM: ' + hn.hudSlots) : '') +
                ' | Mode: ' + navModeLabel;
            setTwoRow(
                'DIAG_NAV',
                'HUD Navigation & Mini-Map Detector',
                navDetail
            );

            const lv = t.leadVehicle || {};
            const hwSetting = settings.get('hudHeadway') || 'full';
            let lvDetail;
            if (hwSetting === 'off' && !hub.activeWatchers().gapAhead) {
                lvDetail = 'Disabled in HUD settings (GapVehicleAhead unsubscribed)';
            } else if (lv.active && typeof lv.gapM === 'number') {
                const distTxt = units.distUnit === 'mi'
                    ? (Math.round(lv.gapM * 3.28084) + ' ft')
                    : (lv.gapM.toFixed(1) + ' m');
                const hwTxt = typeof lv.headwaySec === 'number' ? (lv.headwaySec.toFixed(2) + 's') : 'low-spd';
                const relTxt = typeof lv.relSpeedKmh === 'number'
                    ? ((lv.relSpeedKmh >= 0 ? '+' : '') + (units.speedUnit === 'mph' ? (lv.relSpeedKmh * 0.621371).toFixed(1) + ' mph' : lv.relSpeedKmh.toFixed(1) + ' km/h'))
                    : '--';
                lvDetail = 'Headway: ' + hwTxt + ' | Dist: ' + distTxt + ' | Rel: ' + relTxt +
                    (lv.rawGapX !== null && lv.rawGapX !== undefined ? (' | gapX=' + lv.rawGapX) : '');
            } else {
                lvDetail = 'No lead vehicle (st=' + (lv.status || 'idle') +
                    (lv.rawGap8 !== null && lv.rawGap8 !== undefined ? ', g8=' + lv.rawGap8 : '') + ')';
            }
            setTwoRow(
                'DIAG_HEADWAY',
                'HUD Lead-Car Headway (' + (lv.active ? 'TRACKING' : 'Clear') + ' - mode: ' + hwSetting + ')',
                lvDetail
            );

            const md = t.media || {};
            const rwPage = sum.rightWidgetPage || 'off';
            const mdTrack = md.active
                ? (md.title + (md.artist ? (' - ' + md.artist) : '') + (md.cover ? ' [Art OK]' : ' [No Art]'))
                : 'No active media';
            const bcInfo = 'Page: ' + rwPage.toUpperCase() + ' (BC clicks: ' + (md.bcClicks || 0) +
                (md.lastBcSource ? ' via ' + md.lastBcSource : '') +
                ', meta=' + (md.rawShape || '--') +
                ', stalk=' + (md.rawStalk !== null && md.rawStalk !== undefined ? md.rawStalk : '--') +
                ', sel=' + (md.rawKombiSel || '--') + ')';
            setTwoRow(
                'DIAG_MEDIA',
                'Right Widget (' + bcInfo + ')',
                mdTrack
            );

            const chg = t.charging || {};
            const chgKw = (typeof chg.chargeKw === 'number' && isFinite(chg.chargeKw)) ? (chg.chargeKw.toFixed(1) + ' kW') : '-- kW';
            const chgAmps = chg.maxAmps ? (' (' + Math.round(chg.maxAmps) + 'A)') : '';
            const chgRem = chg.remainText ? (' (' + chg.remainText + ' left)') : '';
            const chgHvV = (typeof t.hvVolts === 'number' && isFinite(t.hvVolts)) ? (' | Pack: ' + Math.round(t.hvVolts) + 'V') : '';
            const tzOff = typeof t.localClockOffsetMin === 'number'
                ? (' | TZ: UTC' + (t.localClockOffsetMin >= 0 ? '+' : '') + (t.localClockOffsetMin / 60).toFixed(t.localClockOffsetMin % 60 === 0 ? 0 : 1) +
                    (t.carClockSource ? ' (' + t.carClockSource + ')' : ''))
                : '';
            const chgDetail = chg.active
                ? ('Finish: ' + (chg.finishTimeText || '--:--') + chgRem + chgHvV + ' | ' + chgKw + chgAmps + tzOff)
                : ('Plug: ' + (chg.plugConnected ? 'Connected (' + (chg.source || 'idle') + ')' : 'Unplugged') + tzOff);
            setTwoRow(
                'DIAG_CHARGING',
                'Plug-In Charging (' + (chg.active ? 'ACTIVE - ' + (chg.source || 'charging') : 'Inactive') + ')',
                chgDetail
            );

            const dsc = t.dscBrake || {};
            const fmtBar = (v) => (typeof v === 'number' && isFinite(v) ? v.toFixed(1) + 'b' : '--');
            const dscTitle = 'Brake ECU (DSC 0x29' + (dsc.sgbd ? ' SGBD ' + dsc.sgbd : '') + (dsc.did ? ' DID 0x' + dsc.did : '') + ')';
            const pedPart = (typeof dsc.wegIstMm === 'number')
                ? (' | Pedal: ' + dsc.wegIstMm.toFixed(1) + '/' + (typeof dsc.wegLeerMm === 'number' ? dsc.wegLeerMm.toFixed(1) : '--') + 'mm')
                : '';
            const regPart = (typeof dsc.regenIstNm === 'number')
                ? (' | Regen: ' + dsc.regenIstNm + 'Nm')
                : '';
            const dscLine = t.demo
                ? 'Demo mode (connect to car for live DSC 0x29 hydraulic pressure & 30s probe)'
                : ('Caliper: ' + fmtBar(dsc.caliperBar) + ' | K1/K2: ' + fmtBar(dsc.k1Bar) + '/' + fmtBar(dsc.k2Bar) +
                    ' | VA/HA: ' + fmtBar(dsc.ch4Bar) + '/' + fmtBar(dsc.ch8Bar) + pedPart + regPart +
                    (dsc.nrc ? (' | NRC ' + dsc.nrc) : ''));
            setTwoRow('DIAG_BRAKE_ECU', dscTitle, dscLine);

            const tripDiag = (typeof t.tripDistKm === 'number' && isFinite(t.tripDistKm))
                ? (' | Trip: ' + (units.distUnit === 'mi' ? (t.tripDistKm * 0.621371).toFixed(1) + ' mi' : t.tripDistKm.toFixed(1) + ' km') +
                    (typeof t.rawWayPassed === 'number' ? ' (raw=' + t.rawWayPassed + ')' : ''))
                : '';
            setTwoRow(
                'DIAG_POWERTRAIN',
                'Powertrain (' + profile.vehicleType.toUpperCase() + (t.demo ? ' DEMO' : ' LIVE') + ' - ' + profile.mode.toUpperCase() + ')',
                'Efficiency: ' + hero.value + ' ' + hero.unit + ' | Secondary: ' + (sum.subText || '--') +
                    ' | Speed: ' + spd.value + ' ' + spd.unit + ' @ ' + Math.round(t.rpm || 0) + ' rpm' + tripDiag
            );

            const socStr = (typeof t.soc === 'number' && isFinite(t.soc)) ? (t.soc.toFixed(1) + '%') : '--';
            const kwStr = (typeof t.hvKw === 'number' && isFinite(t.hvKw))
                ? (t.hvKw < -0.05 ? ('+' + Math.abs(t.hvKw).toFixed(1) + ' kW CHG') : (Math.abs(t.hvKw).toFixed(1) + ' kW'))
                : '--';
            const erangeStr = (typeof t.erangeKm === 'number' && isFinite(t.erangeKm))
                ? (units.distUnit === 'mi' ? Math.round(t.erangeKm * 0.621371) + ' mi' : Math.round(t.erangeKm) + ' km')
                : '--';
            const hybExtra = (t.opModeHybrid !== null && t.opModeHybrid !== undefined ? ' | Op:' + t.opModeHybrid : '') +
                (t.iceStartReason && t.iceStartReason !== 'NONE' ? ' | ICE:' + t.iceStartReason : '');
            setTwoRow(
                'DIAG_BATTERY',
                'HV Battery (Charge / Power / Temp)',
                'SoC: ' + socStr + ' | Power: ' + kwStr + ' | Temp: ' + fmtTempAscii(t.battTempC, units) + ' | EV Range: ' + erangeStr + hybExtra
            );

            const hvacTag = t.cabinHvacMode === 'cooling' ? ' [AC]'
                : (t.cabinHvacMode === 'heating' ? ' [HEAT]'
                    : (t.cabinHvacMode === 'fan' ? ' [FAN]'
                        : (t.cabinHvacMode === 'off' ? ' [OFF]' : '')));
            const rawCabinTag = typeof t.rawCabinTemp === 'number' ? (' (raw=' + t.rawCabinTemp + ')') : '';
            setTwoRow(
                'DIAG_TEMPS',
                'Engine, Gearbox & Cabin Temperatures',
                'Oil: ' + fmtTempAscii(t.oilTempC, units) +
                    ' | Cool: ' + fmtTempAscii(t.coolantTempC, units) +
                    ' | GBX: ' + fmtTempAscii(t.gearboxOilC, units) +
                    ' | Cabin: ' + fmtTempAscii(t.cabinTempC, units) + rawCabinTag + hvacTag +
                    ' | IAT: ' + fmtTempAscii(t.iatC, units)
            );

            const gearDesc = sum.inNormalD
                ? ('D' + Math.round(t.gear) + ' (white digit shown next to D)')
                : ((t.stage || '--') + ' / prog=' + (t.program || 'D') + ' / gear=' + (t.gear !== null ? t.gear : '--') + ' (hidden)');
            const swTag = t.driverBraking === true ? 'ON' : (t.driverBraking === false ? 'OFF' : '--');
            const barTag = (typeof t.brakeBar === 'number' && isFinite(t.brakeBar)) ? (t.brakeBar.toFixed(1) + ' bar, ') : '';
            const brakeDesc = sum.brakeMode === 'off'
                ? 'Off'
                : (sum.isParked ? 'Hidden in Park'
                    : (sum.brakeHold ? ('Pedal hold 1/20 (' + barTag + 'sw=' + swTag + ')')
                        : (t.frictionG > 0.02
                            ? (barTag + t.frictionG.toFixed(2) + 'g (' + sum.brakeLit + '/20, sw=' + swTag + ')' + (t.absActive ? ' ABS' : ''))
                            : (sum.iceChargeActive
                                ? ('ICE Chg +' + sum.iceChargeKw.toFixed(1) + ' kW (' + sum.iceChargeLit + '/20)')
                                : ('0.00g idle (' + barTag + 'sw=' + swTag + ')')))));
            setTwoRow(
                'DIAG_CHASSIS',
                'Gearbox & Friction Brake',
                'Gear: ' + gearDesc + ' | Brake: ' + brakeDesc
            );

            const v12Parts = [];
            if (typeof t.v12 === 'number' && isFinite(t.v12)) v12Parts.push(t.v12.toFixed(2) + 'V');
            if (typeof t.soc12 === 'number' && isFinite(t.soc12)) v12Parts.push(Math.round(t.soc12) + '%');
            const v12Str = v12Parts.length ? v12Parts.join(' ') : '--';
            const alertStr = profile.alert ? profile.alert.label : 'Nominal';
            const srcTag = t.ipcActive ? 'IPC+UDS' : ((hub.uds && hub.uds.smeSilentSince) ? 'UDS(auto-wake)' : 'UDS');
            setTwoRow(
                'DIAG_UDS',
                'Read-Only UDS & Aux Telemetry (Units: ' + units.system.toUpperCase() + ')',
                srcTag + ' sent=' + (diagStats.sent || 0) + ' ok=' + (diagStats.replies || 0) +
                    ' miss=' + (diagStats.missed || 0) + ' blk=' + (diagStats.blocked || 0) +
                    ' | 12V: ' + v12Str + ' | Alerts: ' + alertStr
            );
        }

        const studio = require('./cockpit_menu').createMenu(ctx, {
            targets: POS_TARGETS, nudge: nudgeSelectedPos, reset: resetSelectedPos,
            preset: presetTurnCard,
            recording: () => diagRecorder.getStatus(Date.now()),
            record: toggleRecording, read: readSensors, details: openDiagnostics,
            alerts: openAlerts,
            classicMenu() { ui.open('MAIN'); },
            diagActive(on) {
                runtime.studioDiagVisible = Boolean(on);
                runtime.syncDiagDemand();
            },
            sensors() {
                const m = runtime.lastModel || computeModel(Date.now());
                const t = m.telemetry || {};
                const u = m.units || {};
                const p = m.profile || {};
                const sum = renderer.lastSummary || {};
                const ds = (hub.uds && hub.uds.stats) || {};
                const mem = process.memoryUsage();
                const mb = (b) => Math.round(b / 1048576) + 'MB';
                const fT = (c) => (typeof c === 'number' && isFinite(c))
                    ? (u.tempUnit === 'F' ? (Math.round(c * 9 / 5 + 32) + ' F') : (Math.round(c) + ' C')) : '--';
                const tp = t.tpms || {};
                const fTp = (c) => {
                    const it = tp[c];
                    if (!it || typeof it.pressureBar !== 'number') return '--';
                    const pv = u.pressUnit === 'psi' ? (it.pressureBar * 14.5038).toFixed(0) + 'psi' : it.pressureBar.toFixed(2) + 'b';
                    const tv = (typeof it.tempC === 'number' && isFinite(it.tempC)) ? (' ' + fT(it.tempC)) : '';
                    return pv + tv;
                };
                const cv = m.cidVision || {};
                const oem = cv.oemLane || {};
                const rec = oem.recovery || {};
                const dsc = t.dscBrake || {};
                const hero = sum.hero ? (sum.hero.value + ' ' + sum.hero.unit) : '--';
                const spdStr = (typeof t.speedKmh === 'number' && isFinite(t.speedKmh))
                    ? (function () { const s = formatSpeed(t.speedKmh, u); return s.value + ' ' + s.unit; })()
                    : '--';
                const rpmStr = (typeof t.rpm === 'number' && isFinite(t.rpm)) ? (Math.round(t.rpm) + ' rpm') : '--';
                return {
                    power: [
                        [tr('Vehicle'), String(p.vehicleType || '--').toUpperCase() + (t.demo ? ' DEMO' : ' LIVE') + ' / ' + String(p.mode || '--').toUpperCase()],
                        [tr('Efficiency'), hero + ' | ' + (sum.subText || '--')],
                        [tr('Speed / RPM'), spdStr + ' @ ' + rpmStr],
                        [tr('HV Battery'), (typeof t.soc === 'number' ? t.soc.toFixed(1) + '%' : '--') + ' | ' + (typeof t.hvKw === 'number' ? t.hvKw.toFixed(1) + 'kW' : '--') + ' | ' + (typeof t.hvVolts === 'number' ? Math.round(t.hvVolts) + 'V' : '--')],
                        [tr('Range'), 'EV ' + (typeof t.erangeKm === 'number' ? Math.round(t.erangeKm) + 'km' : '--') + ' | Fuel ' + (typeof t.frangeKm === 'number' ? Math.round(t.frangeKm) + 'km' : '--')],
                    ],
                    temps: [
                        [tr('Oil Temp'), fT(t.oilTempC)],
                        [tr('Coolant Temp'), fT(t.coolantTempC)],
                        [tr('Gearbox Oil'), fT(t.gearboxOilC)],
                        [tr('Intake Air (IAT)'), fT(t.iatC)],
                        [tr('Cabin Temp'), fT(t.cabinTempC) + (t.cabinHvacMode ? (' [' + String(t.cabinHvacMode).toUpperCase() + ']') : '')],
                        [tr('HV Batt Temp'), fT(t.battTempC)],
                    ],
                    chassis: [
                        [tr('Gear / Stage'), (t.stage || '--') + ' / ' + (t.program || 'D') + ' / G' + (t.gear != null ? Math.round(t.gear) : '-')],
                        [tr('Brake Pressure'), (typeof dsc.caliperBar === 'number' ? dsc.caliperBar.toFixed(1) + ' bar' : (typeof t.brakeBar === 'number' ? t.brakeBar.toFixed(1) + ' bar' : '--')) + (typeof t.frictionG === 'number' ? (' / ' + t.frictionG.toFixed(2) + 'g') : '')],
                        ['FL / FR', fTp('FL') + '  |  ' + fTp('FR')],
                        ['RL / RR', fTp('RL') + '  |  ' + fTp('RR')],
                    ],
                    aux: [
                        ['12V Battery', (typeof t.v12 === 'number' ? t.v12.toFixed(2) + ' V' : '--') + '  |  ' + (typeof t.soc12 === 'number' ? Math.round(t.soc12) + '%' : '--')],
                        ['UDS Traffic', 'sent=' + (ds.sent || 0) + ' ok=' + (ds.replies || 0) + ' miss=' + (ds.missed || 0)],
                        ['OAP Memory', 'RSS ' + mb(mem.rss) + ' | Heap ' + mb(mem.heapUsed) + ' | Ext ' + mb(mem.external)],
                        ['Alert', p.alert ? p.alert.label : 'Nominal'],
                        ['Font', String(sum.fontSource || (typeof getFontSource === 'function' ? getFontSource() : '--'))],
                    ],
                    nav: [
                        ['Map Host', String(settings.get('mapHostMode') || '--') + ' (' + String(renderer.hostingState || '--') + ')'],
                        ['CID Vision', (cv.daemonAlive ? 'OK' : 'Standby') + ' | ' + (cv.frames || 0) + 'f | ' + (cv.app || '?') + ' | ' + (cv.side || '?')],
                        ['OEM Lanes', (oem.active ? 'ACTIVE' : String(oem.mode || 'idle')) + ' | clr=' + (rec.clears || 0) + ' rst=' + (rec.restores || 0) + (oem.fallback ? ' [FB]' : '')],
                        ['HUD Mode', String(settings.get('hudNavMode') || '--') + ' / ' + String(settings.get('hudLayoutProfile') || '--')],
                    ],
                };
            },
            exportLogs, stopExport,
            hudCalib() {
                const now = Date.now();
                return {
                    boxSec: runtime.hudCalibUntilMs > now ? Math.ceil((runtime.hudCalibUntilMs - now) / 1000) : 0,
                    demoSec: runtime.hudReplayUntilMs > now ? Math.ceil((runtime.hudReplayUntilMs - now) / 1000) : 0,
                    phone: visionClient.getPhoneCalibrationStatus(now),
                };
            },
            calibBox() {
                const now = Date.now();
                runtime.setHudCalib(runtime.hudCalibUntilMs > now ? 0 : 30, now);
                tick(now, true);
            },
            calibDemo() {
                const now = Date.now();
                runtime.setHudReplay(runtime.hudReplayUntilMs > now ? 0 : 30, now);
                tick(now, true);
            },
            calibPhoneQr() {
                const now = Date.now();
                const cur = visionClient.getPhoneCalibrationStatus(now);
                if (cur.active || cur.pending) visionClient.stopPhoneCalibration();
                else visionClient.startPhoneCalibration();
                tick(now, true);
            },
            editing(active) { runtime.studioEditing = active; },
        });

        runtime.updateStudio = studio.update;
        runtime.onUiTick = (model, now, forceUi) => {
            const sum = renderer.lastSummary || {};
            const heroStr = sum.hero ? (sum.hero.value + ' ' + sum.hero.unit) : '--';
            if (process.env.COCKPIT_PLUS_BENCH === '1' || process.env.CLUSTER_METRICS_BENCH === '1') {
                const statusLine = (settings.get('enabled') === false ? 'OFF' : model.profile.mode.toUpperCase()) +
                    '  |  ' + heroStr +
                    '  |  ' + (renderer.canUsePanel() ? 'Cluster+HUD' : 'HUD only');
                try { ui.text('STATUS', asciiOnly(statusLine)); } catch (e) { /* optional bench hook */ }
            }

            if (alertsVisible || forceUi) syncAlertPreviewStatus(model);
            if (layoutPosVisible || forceUi) syncLayoutPosStatus();
            if (runtime.clusterMenuShown || forceUi) {
                syncFeatherAlphaRow();
                const mode = renderer.wazeStatus && renderer.wazeStatus.turnCard;
                const active = mode === 'top' || mode === 'bottom';
                const detail = active && settings.get('clusterTurnCard') !== false ?
                    tr('Two turn cards enabled') : tr('Map turn card');
                setTwoRow('WOC_CARD_STATUS', detail, renderer.cardRequestStatus(now) ||
                    tr(active ? (mode === 'top' ? 'At the top' : 'Below the arrow') :
                        (mode === 'off' ? 'Off' : 'Status unavailable')));
            }
            if (hudCalibVisible && (forceUi || now - lastHudCalibUpdate >= 1000)) {
                lastHudCalibUpdate = now;
                try { syncHudCalibStatus(model, now); } catch (e) { /* ignore */ }
            }

            if ((mainVisible || forceUi) && (forceUi || now - lastMainUpdate >= 1000)) {
                lastMainUpdate = now;
                try { updateMainSummary(model); } catch (e) { log.warn('main summary: ' + (e.message || e)); }
            }
            if ((diagVisible || forceUi) && (forceUi || now - lastDiagUpdate >= 240)) {
                lastDiagUpdate = now;
                try {
                    updateDiagRows(model);
                    syncDiagRecordStatus(now);
                } catch (e) { log.warn('diag update: ' + (e.message || e)); }
            }
        };

        ui.onClick('TAB_GENERAL', () => {
            ui.open('GENERAL');
        });

        ui.onClick('BTN_UNITS_MENU', () => {
            ui.open('UNITS');
        });

        let cachedDonateQrPng = null;
        function syncSupportScreen() {
            const ver = (ctx.spec && ctx.spec.version) ? ('v' + ctx.spec.version) : '';
            const lc = getLanguage();
            const isTw = lc === 'zh-TW' || lc === 'zh-Hant';
            const isCn = lc === 'zh-CN' || lc === 'zh-Hans' || (typeof lc === 'string' && lc.indexOf('zh') === 0 && !isTw);
            const supTitle = isCn ? '支持项目 · 自愿捐赠' : (isTw ? '支持專案 · 自願捐贈' : (tr('Support the project') + ' · ' + tr('Voluntary donation')));
            const supDesc = isCn
                ? '本项目完全免费开源，自愿捐赠不影响功能；第三方收费与售后由其自行处理，作者不提供额外商业售后承诺。'
                : (isTw
                    ? '本專案完全免費開源，自願捐贈不影響功能；第三方收費與售後由其自行處理，作者不提供額外商業售後承諾。'
                    : '100% free & open source; voluntary donations never restrict features. 3rd-party fees/support are handled by the seller; author offers no commercial warranty.');
            const authorLine = isCn
                ? ('ID7 Cockpit+ ' + ver + ' · 版权所有 (C) 2026 Hyperionism / 国境线')
                : (isTw
                    ? ('ID7 Cockpit+ ' + ver + ' · 版權所有 (C) 2026 Hyperionism / 國境線')
                    : ('ID7 Cockpit+ ' + ver + ' · Copyright (C) 2026 Hyperionism'));
            const legalLine = isCn
                ? 'GPL-3.0-only · 按现状无担保（Sec. 15-16）· 再分发或修改版本须保留作者署名、LICENSE / NOTICE 及车机内法定声明（Sec. 5/7），显著标注改动并按 GPL-3.0 Section 6 提供对应源码。'
                : (isTw
                    ? 'GPL-3.0-only · 按現狀無擔保（Sec. 15-16）· 再分發或修改版本須保留作者署名、LICENSE / NOTICE 及車機內法定聲明（Sec. 5/7），顯著標註改動並按 GPL-3.0 Section 6 提供對應原始碼。'
                    : 'GPL-3.0-only · AS IS, no warranty (Sec. 15-16) · Redistributions or edits must keep author credit, LICENSE / NOTICE & in-car legal notice (Sec. 5/7), mark changes, and offer source per GPL-3.0 Section 6.');
            setTwoRow('SUPPORT_INFO', supTitle, supDesc + ' | ' + DONATE_URL);
            setTwoRow('SUPPORT_NOTICE', authorLine, legalLine + ' | github.com/Hyperionism/idrive7-cockpit-plus');
            if (!cachedDonateQrPng) {
                try { cachedDonateQrPng = renderQrPng(DONATE_URL, { size: 260 }); } catch (e) { /* ignore */ }
            }
            if (cachedDonateQrPng && typeof ui.image === 'function') {
                ui.image('SUPPORT_QR', cachedDonateQrPng);
            }
        }
        ui.onClick('BTN_SUPPORT', () => {
            syncSupportScreen();
            ui.open('SUPPORT');
        });

        ui.onClick('BTN_ALERTS_MENU', openAlerts);
        function openAlerts() {
            alertsVisible = true;
            syncAlertPreviewStatus(computeModel(Date.now()));
            ui.open('ALERTS');
        }

        const alertButtons = [
            ['ALERT_TPMS_LOW', 'tpms_low'],
            ['ALERT_TPMS_CRIT', 'tpms_crit'],
            ['ALERT_TPMS_HOT', 'tpms_hot'],
            ['ALERT_GBX_WARN', 'gbx_warn'],
            ['ALERT_GBX_CRIT', 'gbx_crit'],
            ['ALERT_12V_SOC', 'soc12'],
            ['ALERT_12V_VOLT', 'v12'],
            ['ALERT_CLEAR', null],
        ];
        alertButtons.forEach((pair) => {
            ui.onClick(pair[0], () => {
                runtime.setAlertPreview(pair[1], Date.now());
                tick(Date.now(), true);
            });
        });

        ui.onClick('TAB_CLUSTER', () => {
            ui.open('CLUSTER');
        });

        ui.onClick('BTN_COCKPIT_NAV', () => {
            syncFeatherAlphaRow();
            ui.open('COCKPIT_NAV');
        });

        ui.onClick('BTN_FEATHER_ALPHA', () => {
            settings.set('mapBezelFeatherAlpha', 50);
            syncFeatherAlphaRow();
        });

        ui.onClick('BTN_FEATHER_ALPHA_DEC', () => {
            stepFeatherAlpha(-5);
        });

        ui.onClick('BTN_FEATHER_ALPHA_INC', () => {
            stepFeatherAlpha(5);
        });

        function openLayoutPos(targetKey) {
            if (targetKey && POS_TARGETS[targetKey] && settings.get('posTarget') !== targetKey) {
                settings.set('posTarget', targetKey);
            }
            layoutPosVisible = true;
            syncLayoutPosStatus();
            ui.open('LAYOUT_POS');
        }

        ui.onClick('BTN_LAYOUT_POS', () => {
            openLayoutPos(null);
        });

        let lastCalibrationQr = null;
        function syncHudCalibStatus(model, nowMs) {
            const now = typeof nowMs === 'number' ? nowMs : Date.now();
            const phone = visionClient.getPhoneCalibrationStatus(now);
            const parts = [];
            if (lastCalibrationQr !== phone.qrPng && typeof ui.image === 'function') {
                ui.image('HUD_CALIB_QR', phone.qrPng || Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
                lastCalibrationQr = phone.qrPng;
            }
            if (phone.pending) {
                parts.push(tr('Starting calibration...'));
            } else if (phone.error) {
                parts.push(tr('Calibration unavailable') + ' (' + phone.error + ')');
            } else if (phone.active) {
                parts.push(phone.url.split('?')[0] + ' (' + phone.remainSec + 's)');
            } else {
                parts.push(tr('Phone QR calibration idle'));
            }
            if (model && model.hudCalibActive) {
                parts.push(tr('Crosshair') + ' ' + Math.ceil((runtime.hudCalibUntilMs - now) / 1000) + 's');
            }
            if (model && model.hudReplayActive) {
                parts.push(tr('Demo Replay') + ' ' + Math.ceil((runtime.hudReplayUntilMs - now) / 1000) + 's');
            }
            const cv = model && model.cidVision ? model.cidVision : null;
            const vAlive = Boolean(cv && cv.daemonAlive);
            let vTag = 'CID: ' + (vAlive ? ('OK(' + (cv.frames || 0) + 'f ' + (cv.side || '?') + (cv.pixelFormat ? ' ' + cv.pixelFormat : '') + ')') : 'Standby');
            if (cv && cv.lastError) vTag += ' [' + String(cv.lastError).slice(0, 36) + ']';
            parts.push(vTag);
            setTwoRow('HUD_CALIB_INFO', tr('Calibration Status'), parts.join(' | '));
            try {
                ui.text('BTN_HUD_PHONE_QR', (phone.active || phone.pending) ? tr('Stop Phone QR Calibration') : tr('Start Phone QR Calibration (10 min)'));
            } catch (e) { /* ignore */ }
        }

        ui.onClick('BTN_HUD_TO_POS', () => {
            openLayoutPos('hud_all');
        });

        ui.onClick('BTN_HUD_TO_CALIB', () => {
            hudCalibVisible = true;
            syncHudCalibStatus(computeModel(Date.now()), Date.now());
            ui.open('HUD_CALIB');
        });

        ui.onClick('BTN_HUD_CALIB_BOX', () => {
            const now = Date.now();
            runtime.setHudCalib(runtime.hudCalibUntilMs > now ? 0 : 30, now);
            const m = tick(now, true);
            syncHudCalibStatus(m, now);
        });

        ui.onClick('BTN_HUD_DEMO_REPLAY', () => {
            const now = Date.now();
            runtime.setHudReplay(runtime.hudReplayUntilMs > now ? 0 : 30, now);
            const m = tick(now, true);
            syncHudCalibStatus(m, now);
        });

        ui.onClick('BTN_HUD_PHONE_QR', () => {
            const now = Date.now();
            const cur = visionClient.getPhoneCalibrationStatus(now);
            if (cur.active || cur.pending) visionClient.stopPhoneCalibration();
            else visionClient.startPhoneCalibration();
            const m = tick(now, true);
            syncHudCalibStatus(m, now);
        });

        ui.onClick('BTN_WOC_OFF', () => {
            renderer.requestMapCardOff(Date.now());
            tick(Date.now(), true);
        });
        function presetTurnCard(y) {
            settings.set('posTarget', 'turn_card');
            settings.set('turnCardNudgeX', 0);
            settings.set('turnCardNudgeY', y);
            syncLayoutPosStatus();
        }
        ui.onClick('BTN_POS_CAMERA', () => presetTurnCard(100));
        ui.onClick('BTN_POS_TOP', () => presetTurnCard(0));
        const defaultY = key => key === 'turnCardNudgeY' ? 100 :
            (key === 'etaPillNudgeY' || key === 'clusterCidLaneNudgeY' ? 20 : 0);
        ui.onClick('BTN_POS_LEFT', () => { nudgeSelectedPos(-1, 0); });
        ui.onClick('BTN_POS_RIGHT', () => { nudgeSelectedPos(1, 0); });
        ui.onClick('BTN_POS_UP', () => { nudgeSelectedPos(0, -1); });
        ui.onClick('BTN_POS_DOWN', () => { nudgeSelectedPos(0, 1); });
        ui.onClick('BTN_POS_RESET_ONE', resetSelectedPos);
        function resetSelectedPos() {
            const cfg = currentPosTarget();
            if (cfg.xKey) settings.set(cfg.xKey, 0);
            if (cfg.yKey) settings.set(cfg.yKey, defaultY(cfg.yKey));
            syncLayoutPosStatus();
        }
        ui.onClick('BTN_POS_RESET_ALL', () => {
            const seen = Object.create(null);
            Object.keys(POS_TARGETS).forEach((k) => {
                const xk = POS_TARGETS[k].xKey;
                const yk = POS_TARGETS[k].yKey;
                if (xk && !seen[xk]) { seen[xk] = true; settings.set(xk, 0); }
                if (yk && !seen[yk]) { seen[yk] = true; settings.set(yk, defaultY(yk)); }
            });
            syncLayoutPosStatus();
        });

        ui.onClick('TAB_HUD', () => {
            ui.open('HUD');
        });

        ui.onClick('BTN_DIAG', openDiagnostics);
        function openDiagnostics() {
            diagVisible = true;
            runtime.diagVisible = true;
            runtime.syncDiagDemand();
            tick(Date.now(), true);
            syncDiagRecordStatus(Date.now());
            ui.open('DIAG');
        }

        ui.onClick('BTN_READ_NOW', readSensors);
        function readSensors() {
            ui.text('BTN_READ_NOW', tr('Reading UDS...'));
            return hub.pollNow().then(() => {
                ui.text('BTN_READ_NOW', tr('Read UDS Sensors Now'));
                tick(Date.now(), true);
            }).catch(() => {
                ui.text('BTN_READ_NOW', tr('Read UDS Sensors Now'));
            });
        }

        ui.onClick('BTN_REC_LOGS', toggleRecording);
        function toggleRecording() {
            const now = Date.now();
            if (diagRecorder.active) {
                diagRecorder.stop('manual', now);
            } else {
                diagRecorder.start(now);
            }
            syncDiagRecordStatus(now);
            tick(now, true);
        }

        ui.onClick('BTN_EXPORT_LOGS', exportLogs);
        ui.onClick('BTN_STOP_EXPORT', stopExport);
        function stopExport() {
            diagRecorder.stopExportServer();
            syncDiagRecordStatus(Date.now());
        }
        function exportLogs() {
            const now = Date.now();
            const cur = diagRecorder.getStatus(now).exportState;
            if (cur.busy) return;
            if (diagRecorder.active) diagRecorder.stop('manual', now);
            const m = computeModel(now);
            const snap = {
                version: (ctx.spec && ctx.spec.version) || '',
                driverProfile: driverProfiles.getStatus(),
                settings: settings.values,
                summary: renderer.lastSummary || null,
                cidVision: m ? m.cidVision : null,
                telemetry: m ? m.telemetry : null,
            };
            diagRecorder.requestExport(snap, (expSt) => {
                if (expSt && expSt.qrPng && typeof ui.image === 'function') {
                    ui.image('DIAG_LOG_QR', expSt.qrPng);
                }
                syncDiagRecordStatus(Date.now());
            });
            syncDiagRecordStatus(now);
        }

        ui.onVisible((name, shown) => {
            runtime.setPageVisible(name, shown);
            if (name === 'STUDIO') {
                studio.visible(shown);
                if (!shown && typeof runtime.maybeTrimMemory === 'function') runtime.maybeTrimMemory();
            }
            if (name === 'COCKPIT_NAV') {
                runtime.clusterMenuShown = shown;
                if (shown) {
                    syncFeatherAlphaRow();
                    tick(Date.now(), true);
                }
            }
            if (name === 'MAIN') {
                mainVisible = shown;
                if (shown) tick(Date.now(), true);
            } else if (name === 'SUPPORT') {
                if (shown) syncSupportScreen();
                else cachedDonateQrPng = null;
            } else if (name === 'ALERTS') {
                alertsVisible = shown;
                if (shown) syncAlertPreviewStatus(computeModel(Date.now()));
            } else if (name === 'LAYOUT_POS') {
                layoutPosVisible = shown;
                tick(Date.now(), true);
                if (shown) syncLayoutPosStatus();
            } else if (name === 'HUD_CALIB') {
                hudCalibVisible = shown;
                if (shown) {
                    const now = Date.now();
                    syncHudCalibStatus(computeModel(now), now);
                    const st = visionClient.getPhoneCalibrationStatus(now);
                    if (st.active && st.qrPng && typeof ui.image === 'function') {
                        ui.image('HUD_CALIB_QR', st.qrPng);
                    }
                }
            } else if (name === 'DIAG') {
                diagVisible = shown;
                runtime.diagVisible = shown;
                runtime.syncDiagDemand();
                if (shown) {
                    const now = Date.now();
                    tick(now, true);
                    syncDiagRecordStatus(now);
                    const st = diagRecorder.getStatus(now).exportState;
                    if (st && st.active && st.qrPng && typeof ui.image === 'function') {
                        ui.image('DIAG_LOG_QR', st.qrPng);
                    }
                }
            }
        });

        tick(Date.now(), true);

        ctx.stop = () => {
            cachedDonateQrPng = null;
            studio.visible(false);
            driverProfiles.stop();
            runtime.cleanup();
        };
        return ctx.stop;
    },
});
