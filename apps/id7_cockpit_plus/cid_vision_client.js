'use strict';
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Hyperionism (ID7 Cockpit+ Contributors)
//
// Lightweight IPC & lifecycle client for:
//   1. On-demand C++ CID Vision Daemon (/dev/shm/cockpit-vision/)
//   2. Zero-extra-decode waze-on-cluster HUD junction crop (/dev/shm/cockpit-hud-junction)
//   3. 30s Offline Demo Replay (procedural lane cutout + 3D highway exit junction)
//   4. On-demand Phone QR Calibration HTTP Server (cockpit_vision_web.js)
// Strict Node 8.16.2 / ES2017.

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { renderQrPng } = require('./qr_gen');

const DEFAULT_SHM_DIR = '/dev/shm/cockpit-vision';
const DEFAULT_HUD_JUNC_PATH = '/dev/shm/cockpit-hud-junction';
const DEFAULT_CFG_PATHS = [
    '/var/opt/cockpit-fullview/vision_config.json',
    '/data/cockpit-vision-config.json',
];


const DEFAULT_LAYOUT = {
    carplayJunction: { x: 32.0, y: 22.0, w: 36.0, h: 56.0 },
    hudJunction: { x: 446, y: 142, w: 208, h: 160 },
    hudLane: { x: 426, y: 342, w: 248, h: 52 },
};

function writeAtomic(filePath, content) {
    try {
        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) {
            try { fs.mkdirSync(dir); } catch (e) { /* ignore */ }
        }
        const tmp = filePath + '.tmp';
        fs.writeFileSync(tmp, content, 'utf8');
        try { fs.chmodSync(tmp, 0o666); } catch (e) { /* ignore */ }
        fs.renameSync(tmp, filePath);
        return true;
    } catch (e) {
        return false;
    }
}

const WIRELESS_IFACE_RE = /^(?:wlan_bridge|ap0|wlan0|uap0|wlan\d+|p2p-[A-Za-z0-9_-]+)$/;
const PRIVATE_IPV4_RE = /^(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}$/;

function _readNetText(filePath) {
    try { return fs.readFileSync(filePath, 'utf8'); } catch (e) { return ''; }
}

function _parseRouteIfaces(routeText) {
    const def = Object.create(null);
    const lines = String(routeText || '').split(/\r?\n/);
    for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].trim().split(/\s+/);
        if (cols.length >= 4 && cols[1] === '00000000' && (parseInt(cols[3], 16) & 0x2) !== 0) def[cols[0]] = true;
    }
    return def;
}

function _parseArpActiveIfaces(arpText) {
    const active = Object.create(null);
    const lines = String(arpText || '').split(/\r?\n/);
    for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].trim().split(/\s+/);
        if (cols.length >= 6 && (parseInt(cols[2], 16) & 0x2) !== 0 && cols[3] !== '00:00:00:00:00:00') active[cols[5]] = true;
    }
    return active;
}

function _ipToProcHexLE(ip) {
    const p = String(ip || '').split('.');
    if (p.length !== 4) return '';
    let out = '';
    for (let i = 3; i >= 0; i--) {
        const n = Number(p[i]);
        if (!isFinite(n) || n < 0 || n > 255) return '';
        out += (n < 16 ? '0' : '') + n.toString(16).toUpperCase();
    }
    return out;
}

function _parseEstablishedLocalIps(tcpText) {
    const ips = Object.create(null);
    const lines = String(tcpText || '').split(/\r?\n/);
    for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].trim().split(/\s+/);
        if (cols.length >= 4 && cols[3] === '01') {
            const hexIp = String(cols[1]).split(':')[0];
            if (hexIp && hexIp !== '0100007F' && hexIp !== '00000000') ips[hexIp.toUpperCase()] = true;
        }
    }
    return ips;
}

function detectHotspotInfo(opts) {
    const o = opts || {};
    const platform = o.platform || process.platform;
    const ifaces = o.interfaces || os.networkInterfaces();
    const isLinux = platform === 'linux';
    const hasCustomNet = o.routeText !== undefined || o.arpText !== undefined || o.tcpText !== undefined || o.operstates !== undefined;
    const routeText = o.routeText !== undefined ? o.routeText : (isLinux ? _readNetText('/proc/net/route') : '');
    const arpText = o.arpText !== undefined ? o.arpText : (isLinux ? _readNetText('/proc/net/arp') : '');
    const tcpText = o.tcpText !== undefined ? o.tcpText : (isLinux ? _readNetText('/proc/net/tcp') : '');
    const defRoutes = _parseRouteIfaces(routeText);
    const arpActive = _parseArpActiveIfaces(arpText);
    const estIps = _parseEstablishedLocalIps(tcpText);
    const getOper = (name) => {
        if (o.operstates && typeof o.operstates[name] === 'string') return o.operstates[name].trim().toLowerCase();
        if (!isLinux) return 'up';
        return _readNetText('/sys/class/net/' + name + '/operstate').trim().toLowerCase() || 'unknown';
    };
    const keys = Object.keys(ifaces || {});
    const cands = [];
    for (let i = 0; i < keys.length; i++) {
        const name = keys[i];
        const isWifi = WIRELESS_IFACE_RE.test(name);
        if (isLinux && !isWifi) continue;
        if (!isLinux && /^(?:lo|loopback|veth|docker|br-)/i.test(name)) continue;
        const list = ifaces[name];
        if (!Array.isArray(list)) continue;
        const oper = getOper(name);
        for (let j = 0; j < list.length; j++) {
            const addr = list[j];
            if (!addr || (addr.family !== 'IPv4' && addr.family !== 4) || addr.internal) continue;
            const ip = String(addr.address || '');
            if (!PRIVATE_IPV4_RE.test(ip)) continue;
            const isBridge = /^(?:wlan_bridge|ap0|uap0|p2p-)/.test(name);
            const isIphone = /^172\.20\.10\./.test(ip);
            const isUp = oper === 'up';
            const isDown = oper === 'down';
            const hasDefRoute = Boolean(defRoutes[name]);
            const hasArp = Boolean(arpActive[name]);
            const hex = _ipToProcHexLE(ip);
            const hasEstTcp = Boolean(hex && estIps[hex]);
            let score = 0;
            if (isWifi) score += 20;
            if (isUp) score += 40;
            else if (isDown) score -= 80;
            if (isIphone && !isDown && !isBridge) score += 120;
            if (hasDefRoute && !isDown && !isBridge) score += 100;
            if (!isBridge && hasArp && !isDown) score += 50;
            if (isBridge && !isDown && (hasArp || hasEstTcp)) score += 110;
            if (hasEstTcp && !isDown && !isBridge) score += 40;
            if (!hasCustomNet && !isLinux && isWifi) score += 30;
            if (isBridge) score += 10;
            else if (name === 'wlan0') score += 5;
            cands.push({ ip, iface: name, score });
        }
    }
    if (!cands.length) return { ip: '', iface: '' };
    cands.sort((a, b) => (b.score - a.score) || (a.iface < b.iface ? -1 : a.iface > b.iface ? 1 : 0));
    return { ip: cands[0].ip, iface: cands[0].iface };
}

function detectHotspotIp() {
    return detectHotspotInfo().ip;
}

function buildDemoLaneRgba() {
    // 220x52 transparent RGBA with 4 crisp lanes: 2 gray straight arrows + 2 bright white right-branch arrows
    const w = 220, h = 52;
    const buf = Buffer.alloc(w * h * 4, 0);
    const setPx = (x, y, r, g, b, a) => {
        if (x < 0 || x >= w || y < 0 || y >= h) return;
        const o = (y * w + x) * 4;
        buf[o] = r; buf[o + 1] = g; buf[o + 2] = b; buf[o + 3] = a;
    };
    const fillRect = (x0, y0, x1, y1, r, g, b, a) => {
        for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) setPx(x, y, r, g, b, a);
        }
    };
    const drawUpArrow = (cx, r, g, b) => {
        fillRect(cx - 4, 16, cx + 4, 46, r, g, b, 255);
        for (let row = 0; row < 14; row++) {
            const hw = Math.round((row + 1) * 0.95);
            fillRect(cx - hw, 5 + row, cx + hw + 1, 6 + row, r, g, b, 255);
        }
    };
    const drawRightArrow = (cx, r, g, b) => {
        fillRect(cx - 8, 18, cx, 46, r, g, b, 255);
        fillRect(cx - 8, 14, cx + 10, 22, r, g, b, 255);
        for (let col = 0; col < 11; col++) {
            const hh = Math.max(1, 10 - col);
            fillRect(cx + 8 + col, 18 - hh, cx + 9 + col, 18 + hh, r, g, b, 255);
        }
    };
    drawUpArrow(34, 115, 122, 134);
    drawUpArrow(84, 115, 122, 134);
    drawRightArrow(134, 255, 255, 255);
    drawRightArrow(184, 255, 255, 255);
    return { w, h, rgba: buf, hash: 'demo-lane-4' };
}

function buildDemoJunctionRgba() {
    // 320x280 procedural 3D highway exit junction preview (sky, green gantry signboard, perspective lanes & exit arrow)
    const w = 320, h = 280;
    const buf = Buffer.alloc(w * h * 4, 255);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const o = (y * w + x) * 4;
            let r, g, b;
            if (y < 112) {
                // Night/twilight highway sky gradient
                const t = y / 112;
                r = Math.round(14 + 26 * t);
                g = Math.round(28 + 52 * t);
                b = Math.round(62 + 78 * t);
                // Green highway overhead gantry sign
                if (x >= 44 && x <= 276 && y >= 24 && y <= 84) {
                    const border = x <= 47 || x >= 273 || y <= 27 || y >= 81;
                    if (border) { r = 235; g = 242; b = 240; }
                    else { r = 14; g = 132; b = 74; }
                    // Stylized white sign text bars
                    if (y >= 38 && y <= 46 && ((x >= 68 && x <= 140) || (x >= 165 && x <= 250))) {
                        r = 246; g = 250; b = 248;
                    }
                    if (y >= 56 && y <= 64 && ((x >= 80 && x <= 130) || (x >= 180 && x <= 240))) {
                        r = 220; g = 244; b = 232;
                    }
                }
                // Gantry pillars
                if ((x >= 34 && x <= 42) || (x >= 278 && x <= 286)) {
                    if (y >= 20) { r = 90; g = 100; b = 114; }
                }
            } else {
                // Perspective 3D road deck
                const p = (y - 112) / (h - 112); // 0 at horizon -> 1 at bottom
                const roadHalf = 36 + p * 140;
                const dx = x - 160;
                if (Math.abs(dx) > roadHalf) {
                    // Roadside embankment
                    r = 18; g = Math.round(36 + 18 * p); b = 34;
                } else {
                    // Asphalt
                    r = Math.round(44 + 18 * p);
                    g = Math.round(50 + 18 * p);
                    b = Math.round(60 + 20 * p);
                    // Lane dividers
                    const laneX = dx / roadHalf;
                    if (Math.abs(laneX + 0.35) < 0.025 || Math.abs(laneX - 0.15) < 0.025) {
                        if ((Math.floor(y / 14) % 2) === 0) { r = 225; g = 230; b = 238; }
                    }
                    // Highlighted cyan/blue exit ramp ribbon on right lanes
                    const exitCenter = 0.25 + p * 0.28;
                    if (Math.abs(laneX - exitCenter) < 0.16) {
                        r = 26; g = 176; b = 246;
                        if (Math.abs(laneX - exitCenter) < 0.04 && y > 135 && y < 255) {
                            r = 240; g = 252; b = 255;
                        }
                    }
                }
            }
            buf[o] = r; buf[o + 1] = g; buf[o + 2] = b; buf[o + 3] = 255;
        }
    }
    return { w, h, rgba: buf, hash: 'demo-junc-3d' };
}

class CidVisionClient {
    constructor(opts) {
        const o = opts || {};
        this.shmDir = o.shmDir || DEFAULT_SHM_DIR;
        this.hudJunctionPath = o.hudJunctionPath || DEFAULT_HUD_JUNC_PATH;
        this.cfgPaths = Array.isArray(o.cfgPaths) ? o.cfgPaths : DEFAULT_CFG_PATHS;
        this.logsSock = o.logsSock || '/run/cockpit-logs.sock';

        this.lastCtrlWriteMs = 0;
        this.lastCtrlKey = '';
        this.lastStateReadMs = 0;
        this.lastCfgCheckMs = 0;
        this.lastCfgMtime = 0;
        this.lastHudJuncLine = '';

        this.layout = JSON.parse(JSON.stringify(DEFAULT_LAYOUT));
        this.state = {
            daemonAlive: false,
            grabberAlive: false,
            frames: 0,
            side: 'unknown',
            app: 'unknown',
            pixelFormat: '',
            frameBytes: 0,
            exitCode: 0,
            lastError: '',
            detected: null,
            rev: 0,
            lane: { active: false, w: 0, h: 0, hash: '', roi: '', lanes: [], rgba: null },
            junction: { active: false, w: 0, h: 0, hash: '', roi: '', rgba: null },
            carplayJunction: { active: false, w: 0, h: 0, hash: '', rgba: null },
            oemLane: { active: false, mode: 'idle', endpoint: 'none', laneCount: 0, lastError: '' },
        };
        this._lastCpPrevMtime = 0;

        this._demoCache = null;
        this._webSock = null;
        this._webInfo = null;
    }

    getDemoState() {
        if (!this._demoCache) {
            this._demoCache = {
                lane: buildDemoLaneRgba(),
                junction: buildDemoJunctionRgba(),
            };
        }
        return this._demoCache;
    }

    _reloadLayout(nowMs) {
        if (nowMs - this.lastCfgCheckMs < 1500) return;
        this.lastCfgCheckMs = nowMs;
        for (let i = 0; i < this.cfgPaths.length; i++) {
            const p = this.cfgPaths[i];
            try {
                const st = fs.statSync(p);
                if (st.mtimeMs === this.lastCfgMtime) return;
                const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
                this.lastCfgMtime = st.mtimeMs;
                if (raw && raw.carplayJunction) this.layout.carplayJunction = raw.carplayJunction;
                if (raw && raw.hudJunction) this.layout.hudJunction = raw.hudJunction;
                if (raw && raw.hudLane) this.layout.hudLane = raw.hudLane;
                return;
            } catch (e) { /* ignore missing */ }
        }
    }

    updateControl(req, nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        const active = Boolean(req && req.active);
        const needLane = Boolean(req && req.needLane);
        const needJunction = Boolean(req && req.needJunction);
        const laneOutputMode = (req && req.laneOutputMode === 'oem') ? 'oem' : 'cutout';
        const calibrate = Boolean((req && req.calibrate) || (this._webInfo && this._webInfo.active));
        const recordFrames = Boolean(req && req.recordFrames);
        const laneTrace = (req && req.laneTrace) || '';
        const epoch = (req && req.laneEpoch) || 0;
        if (epoch !== this._laneEpoch) {
            this._laneEpoch = epoch;
            // Keep active 3D junction decoupled from laneEpoch bumps (matches pollState)
            // so minor turn-distance/lane transitions never flash-clear or delay the card.
            this.lastStateReadMs = 0;
            this.state.lane.active = false;
            this.state.oemLane.active = false;
        }
        const screenSeq = (req && req.screenSeq) || 0;
        if (screenSeq !== this._screenSeq && screenSeq) {
            this._resumeAfter = now;
            this.lastStateReadMs = 0;
            this._clearImages();
        }
        this._screenSeq = screenSeq;
        const range = active && needLane && laneOutputMode === 'oem' && req.laneRange || null;
        const key = (active ? '1' : '0') + (needLane ? '1' : '0') + (needJunction ? '1' : '0') + (calibrate ? '1' : '0') + (recordFrames ? '1' : '0') + ':' + laneOutputMode + ':' + epoch + ':' + screenSeq + ':' + laneTrace + (range ? ':' + range.total + '/' + range.span : '');
        // Write immediately on state transition, or heartbeat every 3s while active/calibrating
        const due = key !== this.lastCtrlKey || ((active || calibrate || laneTrace) && now - this.lastCtrlWriteMs >= 3000);
        if (!due) return;
        const requested = Boolean(active || calibrate);
        if (this._lastCtrlActive !== false && !requested) {
            this._resumeAfter = now;
            this._clearImages();
        }
        if (requested && this._lastCtrlActive === false) {
            this.lastStateReadMs = 0;
            this._resumeAfter = now;
        }
        this._lastCtrlActive = requested;
        if (key === this._failedKey && now < this._retryAt) return;
        const payload = JSON.stringify({
            active,
            needLane,
            needJunction,
            laneOutputMode, laneEpoch: epoch, screenSeq, laneRange: range,
            screenProjected: !!(req && req.screenOwner === 'PROJECTED'),
            calibrate,
            recordFrames, laneTrace,
            ts: now,
        }) + '\n';
        if (!writeAtomic(path.join(this.shmDir, 'control.json'), payload)) {
            this._failedKey = key;
            this._retryAt = now + 500;
            this.lastCtrlKey = '';
            return;
        }
        this._failedKey = '';
        this.lastCtrlKey = key;
        this.lastCtrlWriteMs = now;
    }

    // Two bounded slots per image. Publish the back slot only after a complete read.
    _image(name, meta, capacity) {
        const size = meta.w * meta.h * 4;
        if (!Number.isSafeInteger(size) || size <= 0 || size > capacity) throw new Error('image size');
        const pools = this._pools || (this._pools = {});
        const pool = pools[name] || (pools[name] = { slots: [], index: 0 });
        const i = 1 - pool.index;
        const fd = fs.openSync(path.join(this.shmDir, name + '.rgba'), 'r');
        try {
            if (fs.fstatSync(fd).size !== size) throw new Error('frame changed');
            if (!pool.slots[i]) {
                pool.slots[i] = Buffer.allocUnsafe(capacity);
                this.state.imagePoolKB = (this.state.imagePoolKB || 0) + capacity / 1024;
            }
            const buf = pool.slots[i].slice(0, size);
            if (fs.readSync(fd, buf, 0, size, 0) !== size) throw new Error('short frame');
            pool.index = i;
            return buf;
        } finally { fs.closeSync(fd); }
    }

    _clearImages() {
        this._pools = null;
        this.state.imagePoolKB = 0;
        this.state.laneHeld = false;
        this.state.grabberAlive = false;
        this.state.detected = null;
        this.state.oemLane.active = false;
        for (const image of [this.state.lane, this.state.junction]) {
            image.active = false;
            image.hash = '';
            image.rgba = null;
            image.w = image.h = 0;
            image.roi = '';
        }
        if (this.state.lane.lanes.length) this.state.lane.lanes = [];
        return this.state;
    }

    pollState(nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        this._reloadLayout(now);
        if (this._webInfo && this._webInfo.active && now >= this._webInfo.expiresAt) {
            this.stopPhoneCalibration();
        }
        if (now >= this.lastStateReadMs && now - this.lastStateReadMs < 150) return this.state;
        this.lastStateReadMs = now;

        const stPath = path.join(this.shmDir, 'state.json');
        let raw = null;
        try {
            const stat = fs.statSync(stPath);
            // Active grabbing requires fresh heartbeat (<10s); dormant daemon keeps rev>=1 liveness up to 1h
            raw = JSON.parse(fs.readFileSync(stPath, 'utf8'));
            if (!raw || typeof raw !== 'object') throw new Error('invalid state');
            if (this._resumeAfter) {
                if (stat.mtimeMs <= this._resumeAfter) raw.grabberAlive = false;
                else this._resumeAfter = 0;
            }
            const maxAgeMs = this._lastCtrlActive ? 10000 : 3600000;
            this.state.daemonAlive = Boolean(raw && typeof raw.rev === 'number' && (now - stat.mtimeMs < maxAgeMs));
        } catch (e) {
            this.state.daemonAlive = false;
            return this._clearImages();
        }

        this.state.rev = Number(raw.rev) || 0;
        if (this._screenSeq && raw.screenSeq !== undefined && raw.screenSeq !== this._screenSeq) raw.grabberAlive = false;
        this.state.grabberAlive = Boolean(raw.grabberAlive);
        this.state.captureStats = raw.captureStats;
        this.state.laneHeld = Boolean(raw.laneHeld);
        this.state.frames = Number(raw.frames) || 0;
        this.state.side = typeof raw.side === 'string' && raw.side ? raw.side : 'unknown';
        this.state.app = typeof raw.app === 'string' && raw.app ? raw.app : 'unknown';
        this.state.pixelFormat = typeof raw.pixelFormat === 'string' ? raw.pixelFormat : '';
        this.state.frameBytes = Number(raw.frameBytes) || 0;
        this.state.exitCode = typeof raw.exitCode === 'number' ? raw.exitCode : 0;
        this.state.lastError = typeof raw.lastError === 'string' ? raw.lastError : '';
        this.state.detected = (raw.detected && typeof raw.detected === 'object') ? raw.detected : null;

        if (!this._lastCtrlActive || !this.state.daemonAlive || !raw.grabberAlive) return this._clearImages();

        // Read optional OEM lane injector status written by cockpit-lane-inject.service
        try {
            const oPath = path.join(this.shmDir, 'oem_lane_status.json');
            const oStat = fs.statSync(oPath);
            if (now - oStat.mtimeMs < 15000) {
                const oj = JSON.parse(fs.readFileSync(oPath, 'utf8'));
                const recovery = {};
                if (oj.recovery) {
                    for (const key of ['clears', 'echoes', 'restores', 'missed', 'writesFailed', 'fastRepairs', 'backoffs', 'readClears',
                        'dispatchMs', 'setterMs', 'echoMs', 'periodMs', 'holdMs', 'repairMs', 'reads', 'readErrors']) {
                        const n = oj.recovery[key];
                        if (Number.isSafeInteger(n) && n >= 0) recovery[key] = n;
                    }
                }
                this.state.oemLane = {
                    active: Boolean(oj && oj.active && (oj.laneEpoch === undefined || oj.laneEpoch === this._laneEpoch) &&
                        (oj.screenSeq === undefined || oj.screenSeq === this._screenSeq)),
                    mode: String((oj && oj.mode) || 'idle'),
                    endpoint: String((oj && oj.endpoint) || 'none'),
                    laneCount: Number((oj && oj.laneCount) || 0),
                    carPositionLaneIndex: oj.indices && oj.indices.carPositionLaneIndex,
                    recommendedLaneIndex: oj.indices && oj.indices.recommendedLaneIndex,
                    recovery, fallback: Boolean(oj.fallback),
                    sequence: Number(oj.sequence || 0), reason: String(oj.reason || ''),
                    lastError: String((oj && oj.lastError) || ''),
                };
            } else {
                this.state.oemLane.active = false;
            }
        } catch (e) {
            this.state.oemLane.active = false;
        }

        const rLane = raw.laneEpoch !== undefined && raw.laneEpoch !== this._laneEpoch ? {} : (raw.lane || {});
        if (rLane.active && rLane.w > 0 && rLane.h > 0 && rLane.hash) {
            const parsedLanes = Array.isArray(rLane.lanes) ? rLane.lanes : [];
            if (rLane.hash !== this.state.lane.hash || !this.state.lane.rgba) {
                try {
                    const buf = this._image('lane', rLane, 264 * 64 * 4);
                    if (buf.length === rLane.w * rLane.h * 4) {
                        this.state.lane = {
                            active: true,
                            w: rLane.w,
                            h: rLane.h,
                            hash: String(rLane.hash),
                            roi: String(rLane.roi || ''),
                            lanes: parsedLanes,
                            rgba: buf,
                        };
                    } else {
                        this.state.lane.active = false;
                    }
                } catch (e) {
                    this.state.lane.active = false;
                }
            } else {
                this.state.lane.active = true;
                this.state.lane.lanes = parsedLanes;
                this.state.lane.roi = String(rLane.roi || '');
            }
        } else {
            this.state.lane.active = false;
            this.state.lane.lanes = [];
            this.state.lane.rgba = null;
            this.state.lane.hash = '';
        }

        if (!this.state.lane.active) {
            this.state.lane.hash = '';
            this.state.lane.rgba = null;
            this.state.lane.lanes = [];
        }
        // Keep active real-view junction decoupled from transient laneEpoch bumps
        // so minor distance/road updates never flash-clear the right BC junction card.
        const rJunc = raw.junction || {};
        const image = this.state.junction;
        if (rJunc.active && rJunc.w > 0 && rJunc.h > 0 && rJunc.hash) {
            if (String(rJunc.hash) !== image.hash || !image.rgba) {
                try {
                    const rgba = this._image('junction', rJunc, 320 * 280 * 4);
                    this.state.junction = { active: true, w: rJunc.w, h: rJunc.h, hash: String(rJunc.hash), rgba };
                    this._juncReadAt = now;
                } catch (e) {
                    // A short read during atomic replacement may bridge one poll
                    // only on this turn. Never show an old maneuver after reset.
                    if (!this._juncReadAt || now < this._juncReadAt || now - this._juncReadAt > 500)
                        image.active = false;
                }
            } else {
                image.active = true;
                this._juncReadAt = now;
            }
        } else {
            image.active = false;
            image.rgba = null;
            image.hash = '';
            this._juncReadAt = 0;
        }

        // A toolbar can change the ROI without changing the normalized image hash.
        this.state.junction.roi = this.state.junction.active ? String(rJunc.roi || '') : '';

        // CarPlay preview crop polling removed to eliminate OAP Node 8 external Buffer churn
        this.state.carplayJunction = { active: false, w: 0, h: 0, hash: '', rgba: null };

        return this.state;
    }

    syncHudJunctionCrop(spec) {
        const s = spec || {};
        const on = s.on ? 1 : 0;
        const preview = (s.preview || (this._webInfo && this._webInfo.active)) ? 1 : 0;
        const hj = this.layout.hudJunction || DEFAULT_LAYOUT.hudJunction;
        const cp = this.layout.carplayJunction || DEFAULT_LAYOUT.carplayJunction;
        const x = Math.round(typeof s.x === 'number' ? s.x : hj.x);
        const y = Math.round(typeof s.y === 'number' ? s.y : hj.y);
        const w = Math.round(typeof s.w === 'number' ? s.w : hj.w);
        const h = Math.round(typeof s.h === 'number' ? s.h : hj.h);
        const pct = (v, fallback, max) => Math.round((Number.isFinite(v) && v >= 0 && v <= max ? v : fallback) * 10);
        const cw = pct(cp.w > 0 ? cp.w : null, 36, 100);
        const ch = pct(cp.h > 0 ? cp.h : null, 56, 100);
        const cx = Math.min(1000 - cw, pct(cp.x, 32, 100));
        const cy = Math.min(1000 - ch, pct(cp.y, 22, 100));
        const line = 'on=' + on + ' x=' + x + ' y=' + y + ' w=' + w + ' h=' + h +
            ' cx=' + cx + ' cy=' + cy + ' cw=' + cw + ' ch=' + ch + ' preview=' + preview + '\n';
        if (line === this.lastHudJuncLine) return false;
        if (!writeAtomic(this.hudJunctionPath, line)) return false;
        this.lastHudJuncLine = line;
        return true;
    }

    startPhoneCalibration() {
        this.stopPhoneCalibration();
        const state = this._webInfo = { pending: true, active: false, error: '' };
        let sock;
        try { sock = this._webSock = net.createConnection(this.logsSock); }
        catch (e) { state.pending = false; state.error = e.code || 'IPC'; return state; }
        const fail = code => {
            if (sock !== this._webSock) return;
            this._webSock = null;
            this._webInfo = { active: false, pending: false, error: code };
            sock.destroy();
        };
        let buf = '';
        sock.setTimeout(12000, () => fail('TIMEOUT'));
        sock.once('connect', () => sock.write('{"cmd":"calibrate"}\n'));
        sock.on('error', err => fail(err.code || 'IPC'));
        sock.once('close', () => fail(state.active ? '' : 'DISCONNECTED'));
        sock.on('data', chunk => {
            if (!state.pending || this._webSock !== sock) return;
            buf += chunk.toString('utf8');
            if (buf.length > 16384) return fail('BAD_REPLY');
            try {
                let msg;
                do {
                    const end = buf.indexOf('\n');
                    if (end < 0) return;
                    msg = JSON.parse(buf.slice(0, end));
                    buf = buf.slice(end + 1);
                } while (msg.ev === 'state');
                if (msg.error) return fail(String(msg.error).slice(0, 32));
                if (msg.ev !== 'calibration' || !net.isIPv4(msg.ip) || !/^[a-f0-9]{24}$/.test(msg.token) ||
                    !Number.isInteger(msg.port) || msg.port < 1 || msg.port > 65535) return fail('BAD_REPLY');
                sock.setTimeout(0);
                const url = 'http://' + msg.ip + ':' + msg.port + '/?t=' + msg.token;
                Object.assign(state, { url, token: msg.token, active: true, pending: false,
                    expiresAt: Date.now() + 600000, qrPng: renderQrPng(url, { size: 280 }) });
            } catch (e) { fail('BAD_REPLY'); }
        });
        return this.getPhoneCalibrationStatus();
    }

    stopPhoneCalibration() {
        if (this._webSock) this._webSock.destroy();
        this._webSock = null;
        this._webInfo = null;
        this.syncHudJunctionCrop({ on: false, preview: false });
    }

    getPhoneCalibrationStatus(nowMs) {
        const now = typeof nowMs === 'number' ? nowMs : Date.now();
        if (this._webInfo && this._webInfo.active && now >= this._webInfo.expiresAt) this.stopPhoneCalibration();
        const st = this._webInfo || {};
        return { active: Boolean(st.active), pending: Boolean(st.pending), error: st.error || '',
            url: st.url || '', token: st.token || '', qrPng: st.qrPng || null,
            remainSec: st.active ? Math.ceil((st.expiresAt - now) / 1000) : 0 };
    }

    shutdown() {
        this.stopPhoneCalibration();
        this.updateControl({ active: false, needLane: false, needJunction: false, calibrate: false }, Date.now());
        this.syncHudJunctionCrop({ on: false, preview: false });
    }
}

module.exports = {
    CidVisionClient,
    DEFAULT_LAYOUT,
    detectHotspotInfo,
    detectHotspotIp,
    buildDemoLaneRgba,
    buildDemoJunctionRgba,
};
