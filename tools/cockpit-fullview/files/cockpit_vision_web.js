#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Hyperionism (ID7 Cockpit+ Contributors)
//
// On-demand local Wi-Fi calibration server for ID7 Cockpit+ Vision & HUD.
// Binds ONLY to the vehicle Wi-Fi hotspot interface (or --host), requires a
// per-session random token, auto-expires after TTL seconds, and writes ROI &
// HUD layout changes atomically to vision_config.json.
// Strict Node 8.16.2 / ES2017, zero external dependencies.
'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const url = require('url');
const zlib = require('zlib');
const crypto = require('crypto');
const childProcess = require('child_process');

const DEFAULT_CONFIG = {
    laneEnabled: true,
    junctionEnabled: true,
    laneUpper: { x: 9.5, y: 32.0, w: 31.5, h: 10.8 },
    laneUpperShifted: { x: 9.5, y: 45.0, w: 31.5, h: 10.8 },
    laneLower: { x: 9.5, y: 84.0, w: 31.5, h: 12.0 },
    laneDashboard: { x: 65.0, y: 37.5, w: 32.0, h: 11.0 },
    junction3d: { x: 8.2, y: 25.5, w: 33.8, h: 58.5 },
    junction3dDashboard: { x: 68.5, y: 11.5, w: 30.5, h: 48.0 },
    carplayJunction: { x: 32.0, y: 22.0, w: 36.0, h: 56.0 },
    hudJunction: { x: 446, y: 142, w: 208, h: 160 },
    hudLane: { x: 426, y: 342, w: 248, h: 52 },
};

function cloneDefaults() {
    return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
}

function clampNum(v, lo, hi, def) {
    const n = Number(v);
    if (!isFinite(n)) return def;
    return Math.max(lo, Math.min(hi, n));
}

function sanitizeRoi(raw, def) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const x = Math.round(clampNum(r.x, 0, 95, def.x) * 10) / 10;
    const y = Math.round(clampNum(r.y, 0, 95, def.y) * 10) / 10;
    const w = Math.round(clampNum(r.w, 4, 100 - x, def.w) * 10) / 10;
    const h = Math.round(clampNum(r.h, 4, 100 - y, def.h) * 10) / 10;
    return { x, y, w, h };
}

function sanitizeHudRect(raw, def, minW, minH, maxW, maxH) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const w = Math.round(clampNum(r.w, minW, maxW, def.w) / 4) * 4;
    const h = Math.round(clampNum(r.h, minH, maxH, def.h) / 4) * 4;
    const x = Math.round(clampNum(r.x, 120, 800 - w, def.x));
    const y = Math.round(clampNum(r.y, 80, 460 - h, def.y));
    return { x, y, w, h };
}

function sanitizeConfig(raw) {
    const d = cloneDefaults();
    const s = raw && typeof raw === 'object' ? raw : {};
    const dash = sanitizeRoi(s.laneDashboard, d.laneDashboard);
    const legacyDash = dash.x === 71 && dash.y === 26 && dash.w === 22 && dash.h === 11;
    return {
        laneEnabled: s.laneEnabled !== false,
        junctionEnabled: s.junctionEnabled !== false,
        laneUpper: sanitizeRoi(s.laneUpper, d.laneUpper),
        laneUpperShifted: sanitizeRoi(s.laneUpperShifted, d.laneUpperShifted),
        laneLower: sanitizeRoi(s.laneLower, d.laneLower),
        laneDashboard: legacyDash ? d.laneDashboard : dash,
        junction3d: sanitizeRoi(s.junction3d, d.junction3d),
        junction3dDashboard: sanitizeRoi(s.junction3dDashboard, d.junction3dDashboard),
        carplayJunction: sanitizeRoi(s.carplayJunction, d.carplayJunction),
        hudJunction: sanitizeHudRect(s.hudJunction, d.hudJunction, 120, 100, 320, 240),
        hudLane: sanitizeHudRect(s.hudLane, d.hudLane, 140, 52, 320, 96),
    };
}

function loadConfig(cfgPath) {
    try {
        if (fs.existsSync(cfgPath)) {
            return sanitizeConfig(JSON.parse(fs.readFileSync(cfgPath, 'utf8')));
        }
    } catch (e) { /* fall back to defaults */ }
    return cloneDefaults();
}

function saveConfig(cfgPath, cfg) {
    const clean = sanitizeConfig(cfg);
    const dir = path.dirname(cfgPath);
    if (!fs.existsSync(dir)) {
        try { fs.mkdirSync(dir); } catch (e) { /* ignore */ }
    }
    const tmp = cfgPath + '.' + crypto.randomBytes(8).toString('hex');
    fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n', { flag: 'wx', mode: 0o644 });
    try { fs.chmodSync(tmp, 0o644); } catch (e) { /* ignore */ }
    fs.renameSync(tmp, cfgPath);
    return clean;
}

// Pure-JS CRC32 + minimal RGB24 -> PNG encoder (zero native deps)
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

function encodeRgb24ToPng(rgbBuf, w, h) {
    const stride = w * 3;
    const raw = Buffer.alloc((stride + 1) * h);
    for (let y = 0; y < h; y++) {
        const dst = y * (stride + 1);
        raw[dst] = 0; // filter None
        rgbBuf.copy(raw, dst + 1, y * stride, (y + 1) * stride);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB color type
    const idat = zlib.deflateSync(raw, { level: 3 });
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', idat),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}

function makePlaceholderRgb(w, h, mode) {
    const buf = Buffer.alloc(w * h * 3);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const o = (y * w + x) * 3;
            const grid = ((x % 32 === 0) || (y % 32 === 0)) ? 14 : 0;
            buf[o] = 16 + grid;
            buf[o + 1] = (mode === 'carplay' ? 28 : 22) + grid;
            buf[o + 2] = (mode === 'carplay' ? 42 : 34) + grid;
        }
    }
    return buf;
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

const NFT_COMMENT = 'cockpit-vision-calib';

function buildNftInsertArgs(port, iface, family) {
    return [
        'insert', 'rule', family || 'ip', 'filter', 'input',
        'iifname', '"' + (iface || 'wlan_bridge') + '"',
        'tcp', 'dport', String(port),
        'accept', 'comment', '"' + NFT_COMMENT + '"',
    ];
}

function manageFirewall(port, open, iface, runOverride) {
    if (!/^(wlan_bridge|ap0|wlan0|uap0)$/.test(iface)) return false;
    const run = typeof runOverride === 'function'
        ? runOverride
        : (cmd, args) => childProcess.spawnSync(cmd, args, { encoding: 'utf8', timeout: 1800 });
    const deleteFamilyRules = (family) => {
        try {
            const list = run('nft', ['-a', 'list', 'chain', family, 'filter', 'input']);
            if (!list || list.status !== 0) return false;
            let allDeleted = true;
            const lines = String(list.stdout || '').split('\n');
            for (let i = 0; i < lines.length; i++) {
                if (lines[i].indexOf('comment "' + NFT_COMMENT + '"') < 0) continue;
                const id = /# handle (\d+)\s*$/.exec(lines[i]);
                if (id) {
                    const del = run('nft', ['delete', 'rule', family, 'filter', 'input', 'handle', id[1]]);
                    if (!del || del.status !== 0) allDeleted = false;
                }
            }
            return allDeleted;
        } catch (e) {
            return false;
        }
    };
    let handled = false;
    let ok = true;
    const insertedFamilies = [];
    for (const family of ['ip', 'inet']) {
        try {
            const list = run('nft', ['-a', 'list', 'chain', family, 'filter', 'input']);
            if (!list || list.status !== 0) continue;
            handled = true;
            for (const line of String(list.stdout || '').split('\n')) {
                if (line.indexOf('comment "' + NFT_COMMENT + '"') < 0) continue;
                const id = /# handle (\d+)\s*$/.exec(line);
                if (id) {
                    const del = run('nft', ['delete', 'rule', family, 'filter', 'input', 'handle', id[1]]);
                    if (!del || del.status !== 0) ok = false;
                }
            }
            if (open) {
                const ins = run('nft', buildNftInsertArgs(port, iface, family));
                if (ins && ins.status === 0) insertedFamilies.push(family);
                else ok = false;
            }
        } catch (e) {
            if (open && handled) ok = false;
        }
    }
    if (handled) {
        if (open && !ok) {
            for (let i = 0; i < insertedFamilies.length; i++) deleteFamilyRules(insertedFamilies[i]);
        }
        return ok;
    }
    const args = ['INPUT', '-i', iface, '-p', 'tcp', '--dport', String(port), '-j', 'ACCEPT'];
    try {
        run('iptables', ['-D'].concat(args));
        return !open || Boolean((run('iptables', ['-I'].concat(args)) || {}).status === 0);
    } catch (e) {
        return false;
    }
}

function readSnapshot(file, limit) {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > limit) throw new Error('invalid snapshot');
        return fs.readFileSync(fd);
    } finally { fs.closeSync(fd); }
}

const CALIB_HTML = [
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">',
    '<title>ID7 Cockpit+ Vision Calibration</title>',
    '<style>',
    'body{margin:0;background:#0b111b;color:#e6eef8;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:12px}',
    'h1{font-size:18px;margin:0 0 8px;color:#7cc4ff} .sub{font-size:12px;color:#8fa3bc;margin-bottom:12px}',
    '.tabs{display:flex;gap:8px;margin-bottom:10px}.tab{flex:1;padding:10px;border:1px solid #263850;background:#131d2d;color:#cfe2f8;border-radius:8px;font-weight:600;cursor:pointer}',
    '.tab.on{background:#1b4f8a;border-color:#53a8ff;color:#fff}',
    '.stage{position:relative;width:100%;max-width:720px;background:#05090f;border:1px solid #2a3e5a;border-radius:10px;overflow:hidden;touch-action:none}',
    'canvas{display:block;width:100%;height:auto}',
    '.bar{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0}',
    'button{padding:9px 14px;border-radius:8px;border:1px solid #2b4464;background:#16253a;color:#e6eef8;font-size:13px;cursor:pointer}',
    'button.pri{background:#1a73e8;border-color:#4ea0ff;color:#fff;font-weight:600}',
    'button.warn{background:#5c2222;border-color:#b84a4a}',
    '.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px;margin-top:10px;max-width:720px}',
    '.card{background:#121b29;border:1px solid #223249;border-radius:8px;padding:10px;font-size:12px}',
    '.card label{display:block;margin:6px 0 2px;color:#9ab0c8}.card input[type=range]{width:100%}',
    '.pill{display:inline-block;padding:3px 8px;border-radius:99px;font-size:11px;margin-right:6px;cursor:pointer;border:1px solid #355070}',
    '.pill.sel{background:#235a99;border-color:#6cb6ff;color:#fff}',
    '#msg{font-size:12px;color:#7ee0a2;min-height:18px;margin:6px 0}',
    '</style></head><body>',
    '<h1>Cockpit+ 视觉与 HUD 标定</h1>',
    '<div class="sub">拖动框体或右下角圆点调整高德车道条 / 3D 路口图 / CarPlay 路口裁剪区域</div>',
    '<div id="stat" style="font-size:12px;color:#9ed0ff;background:#101a28;border:1px solid #22354f;border-radius:8px;padding:7px 10px;margin-bottom:8px;max-width:700px">状态加载中...</div>',
    '<div class="tabs"><button class="tab on" id="tCid">中控屏 CID (1920×720)</button><button class="tab" id="tCp">CarPlay 地图 (1632×720)</button></div>',
    '<div class="bar" id="roiPills"></div>',
    '<div class="stage"><canvas id="cv" width="640" height="240"></canvas></div>',
    '<div id="msg"></div>',
    '<div class="bar">',
    '<button class="pri" id="bSave">保存并立即生效</button>',
    '<button id="bRefresh">刷新实时画面</button>',
    '<button id="bReset">恢复默认</button>',
    '<button class="warn" id="bStop">结束标定</button>',
    '</div>',
    '<div class="grid">',
    '<div class="card"><b>HUD 路口图位置 (800×480)</b>',
    '<label>X: <span id="vJx"></span></label><input type="range" id="rJx" min="140" max="580" step="2">',
    '<label>Y: <span id="vJy"></span></label><input type="range" id="rJy" min="90" max="260" step="2">',
    '<label>宽 W: <span id="vJw"></span></label><input type="range" id="rJw" min="140" max="300" step="4">',
    '<label>高 H: <span id="vJh"></span></label><input type="range" id="rJh" min="112" max="232" step="4">',
    '</div>',
    '<div class="card"><b>HUD 车道抠图位置</b>',
    '<label>X: <span id="vLx"></span></label><input type="range" id="rLx" min="140" max="580" step="2">',
    '<label>Y: <span id="vLy"></span></label><input type="range" id="rLy" min="240" max="400" step="2">',
    '<label>最大宽 W: <span id="vLw"></span></label><input type="range" id="rLw" min="160" max="300" step="4">',
    '<label>最大高 H: <span id="vLh"></span></label><input type="range" id="rLh" min="52" max="96" step="4">',
    '</div></div>',
    '<script>',
    'var tok=(new URLSearchParams(location.search)).get("t")||"";',
    'if(tok&&history.replaceState){try{history.replaceState(null,"",location.pathname);}catch(e){}}',
    'var cfg=null, liveSt=null, tab="cid", sel="laneUpper", drag=null, img=new Image(), imgOk=false, pollTimer=null;',
    'var ROIS_CID=[["laneUpper","上车道条","#39e68c"],["laneUpperShifted","下移车道","#7ee0a2"],["laneLower","下车道条","#ffd166"],["laneDashboard","分屏车道","#c792ea"],["junction3d","全屏3D路口","#4ea8ff"]];',
    'var ROIS_CP=[["carplayJunction","CarPlay 路口裁剪","#ff8a4c"]];',
    'var cv=document.getElementById("cv"), ctx=cv.getContext("2d");',
    'function api(p,opt){opt=opt||{};opt.headers=Object.assign({"X-Cockpit-Token":tok,"Content-Type":"application/json"},opt.headers||{});return fetch(p,opt);}',
    'function msg(s){document.getElementById("msg").textContent=s;}',
    'function activeList(){return tab==="cid"?ROIS_CID:ROIS_CP;}',
    'function renderPills(){var el=document.getElementById("roiPills");el.innerHTML="";activeList().forEach(function(it){var s=document.createElement("span");s.className="pill"+(sel===it[0]?" sel":"");s.textContent=it[1];s.style.borderColor=it[2];s.onclick=function(){sel=it[0];renderPills();draw();};el.appendChild(s);});}',
    'function draw(){ctx.clearRect(0,0,cv.width,cv.height);if(imgOk)ctx.drawImage(img,0,0,cv.width,cv.height);else{ctx.fillStyle="#0d1724";ctx.fillRect(0,0,cv.width,cv.height);}if(!cfg)return;activeList().forEach(function(it){var k=it[0],col=it[2],r=cfg[k];var x=r.x/100*cv.width,y=r.y/100*cv.height,w=r.w/100*cv.width,h=r.h/100*cv.height;ctx.strokeStyle=col;ctx.lineWidth=(sel===k)?3:1.5;ctx.strokeRect(x,y,w,h);ctx.fillStyle=col+"28";ctx.fillRect(x,y,w,h);ctx.fillStyle=col;ctx.font="bold 12px sans-serif";ctx.fillText(it[1]+" ("+r.x+"%,"+r.y+"% "+r.w+"×"+r.h+"%)",x+4,y>16?y-4:y+14);if(sel===k){ctx.beginPath();ctx.arc(x+w,y+h,7,0,Math.PI*2);ctx.fill();}});if(tab==="cid"&&liveSt&&liveSt.state&&liveSt.state.detected){var det=liveSt.state.detected;[["card","检出卡片","#00e5ff"],["junction","检出路口","#ff9f43"],["lane","检出车道","#7bed9f"]].forEach(function(d){var b=det[d[0]];if(!b||!(b.w>0))return;ctx.save();ctx.setLineDash([5,4]);ctx.strokeStyle=d[2];ctx.lineWidth=2;var x=b.x/100*cv.width,y=b.y/100*cv.height,w=b.w/100*cv.width,h=b.h/100*cv.height;ctx.strokeRect(x,y,w,h);ctx.fillStyle=d[2];ctx.font="bold 11px sans-serif";ctx.fillText(d[1],x+3,y+12);ctx.restore();});}}',
    'function syncSliders(){if(!cfg)return;[["Jx","hudJunction","x"],["Jy","hudJunction","y"],["Jw","hudJunction","w"],["Jh","hudJunction","h"],["Lx","hudLane","x"],["Ly","hudLane","y"],["Lw","hudLane","w"],["Lh","hudLane","h"]].forEach(function(a){var r=document.getElementById("r"+a[0]);var v=document.getElementById("v"+a[0]);r.value=cfg[a[1]][a[2]];v.textContent=cfg[a[1]][a[2]];r.oninput=function(){cfg[a[1]][a[2]]=Number(r.value);v.textContent=r.value;};});}',
    'function loadStatus(){api("/api/status").then(function(r){return r.json();}).then(function(d){liveSt=d;var st=(d&&d.state)||{},om=(d&&d.oem)||{};var txt="帧数: "+(st.frames||0)+" | 方向: "+(st.side||"?")+" | 应用: "+(st.app||"?")+" | 格式: "+(st.pixelFormat||"-")+" | 车道: "+(st.lane&&st.lane.active?st.lane.roi:"无")+" | 路口: "+(st.junction&&st.junction.active?st.junction.roi:"无");if(om.mode&&om.mode!=="idle")txt+=" | OEM: "+om.mode+(om.lastError?("("+om.lastError+")"):"");if(st.lastError)txt+=" | 错误: "+st.lastError;var el=document.getElementById("stat");if(el){el.textContent=txt;el.style.color=st.lastError?"#ff8080":"#9ed0ff";}draw();}).catch(function(){});}',
    'function loadImg(){var u=(tab==="cid"?"/api/preview/cid.png":"/api/preview/carplay.png")+"?t="+encodeURIComponent(tok)+"&ts="+Date.now();img.onload=function(){imgOk=true;draw();};img.onerror=function(){imgOk=false;draw();};img.src=u;loadStatus();}',
    'function pt(e){var b=cv.getBoundingClientRect();var t=e.touches?e.touches[0]:e;return {x:(t.clientX-b.left)/b.width*100,y:(t.clientY-b.top)/b.height*100};}',
    'cv.addEventListener("pointerdown",function(e){if(!cfg)return;cv.setPointerCapture(e.pointerId);var p=pt(e),r=cfg[sel];var corner=Math.abs(p.x-(r.x+r.w))<5&&Math.abs(p.y-(r.y+r.h))<7;drag={mode:corner?"resize":"move",sx:p.x,sy:p.y,ox:r.x,oy:r.y,ow:r.w,oh:r.h};});',
    'cv.addEventListener("pointermove",function(e){if(!drag||!cfg)return;var p=pt(e),r=cfg[sel];if(drag.mode==="resize"){r.w=Math.round(Math.max(4,Math.min(100-r.x,drag.ow+(p.x-drag.sx)))*10)/10;r.h=Math.round(Math.max(4,Math.min(100-r.y,drag.oh+(p.y-drag.sy)))*10)/10;}else{r.x=Math.round(Math.max(0,Math.min(100-r.w,drag.ox+(p.x-drag.sx)))*10)/10;r.y=Math.round(Math.max(0,Math.min(100-r.h,drag.oy+(p.y-drag.sy)))*10)/10;}draw();});',
    'cv.addEventListener("pointerup",function(){drag=null;});',
    'document.getElementById("tCid").onclick=function(){tab="cid";sel="laneUpper";this.className="tab on";document.getElementById("tCp").className="tab";cv.width=640;cv.height=240;renderPills();loadImg();};',
    'document.getElementById("tCp").onclick=function(){tab="cp";sel="carplayJunction";this.className="tab on";document.getElementById("tCid").className="tab";cv.width=408;cv.height=180;renderPills();loadImg();};',
    'document.getElementById("bRefresh").onclick=loadImg;',
    'document.getElementById("bSave").onclick=function(){api("/api/config",{method:"POST",body:JSON.stringify(cfg)}).then(function(r){return r.json();}).then(function(d){cfg=d;syncSliders();draw();msg("已保存并同步到车机！");}).catch(function(){msg("保存失败");});};',
    'document.getElementById("bReset").onclick=function(){api("/api/reset",{method:"POST"}).then(function(r){return r.json();}).then(function(d){cfg=d;syncSliders();draw();msg("已恢复默认标定");});};',
    'document.getElementById("bStop").onclick=function(){if(pollTimer){clearInterval(pollTimer);pollTimer=null;}api("/api/stop",{method:"POST"}).then(function(){msg("标定服务已关闭");});};',
    'document.addEventListener("visibilitychange",function(){if(!document.hidden&&pollTimer)loadImg();});',
    'api("/api/config").then(function(r){return r.json();}).then(function(d){cfg=d;renderPills();syncSliders();loadImg();pollTimer=setInterval(function(){if(!document.hidden)loadImg();},2500);}).catch(function(){msg("鉴权失败，请重新扫码");});',
    '</script></body></html>',
].join('');

function createCalibrationServer(opts) {
    const o = opts || {};
    const hs = detectHotspotInfo();
    const host = o.host || hs.ip;
    const iface = o.iface || hs.iface;
    const port = typeof o.port === 'number' ? o.port : 18777;
    const token = o.token || crypto.randomBytes(12).toString('hex');
    const tokenBuf = Buffer.from(token, 'utf8');
    const ttlSec = typeof o.ttlSec === 'number' ? o.ttlSec : 600;
    const configPath = o.configPath || '/var/opt/cockpit-fullview/vision_config.json';
    const shmDir = o.shmDir || '/dev/shm/cockpit-vision';
    const manageFw = o.manageFirewall === true;

    let stopped = false;
    let expiryTimer = null;
    const sockets = new Set();

    function isAuthed(req, parsedUrl) {
        const hdr = req.headers['x-cockpit-token'];
        const qTok = parsedUrl.query && parsedUrl.query.t;
        const provided = typeof hdr === 'string' ? hdr : (typeof qTok === 'string' ? qTok : '');
        if (!provided) return false;
        const pBuf = Buffer.from(provided, 'utf8');
        if (pBuf.length !== tokenBuf.length) return false;
        return crypto.timingSafeEqual(pBuf, tokenBuf);
    }

    const server = http.createServer((req, res) => {
        const parsed = url.parse(req.url, true);
        const pathname = parsed.pathname || '/';

        if (req.method === 'GET' && pathname === '/') {
            if (!isAuthed(req, parsed)) {
                res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('Unauthorized: scan QR code on ID7 screen');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(CALIB_HTML);
            return;
        }

        if (!isAuthed(req, parsed)) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'unauthorized' }));
            return;
        }

        if (req.method === 'GET' && pathname === '/api/status') {
            let stObj = null;
            let oemObj = null;
            try { stObj = JSON.parse(readSnapshot(path.join(shmDir, 'state.json'), 65536)); } catch (e) { /* ignore */ }
            try { oemObj = JSON.parse(readSnapshot(path.join(shmDir, 'oem_lane_status.json'), 65536)); } catch (e) { /* ignore */ }
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ state: stObj, oem: oemObj }));
            return;
        }

        if (req.method === 'GET' && pathname === '/api/config') {
            const cfg = loadConfig(configPath);
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(cfg));
            return;
        }

        if (req.method === 'POST' && pathname === '/api/config') {
            let body = '';
            req.on('data', (chunk) => {
                body += chunk;
                if (body.length > 65536) req.destroy();
            });
            req.on('end', () => {
                try {
                    const parsedBody = JSON.parse(body || '{}');
                    const saved = saveConfig(configPath, parsedBody);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(saved));
                } catch (e) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'invalid_json' }));
                }
            });
            return;
        }

        if (req.method === 'POST' && pathname === '/api/reset') {
            let saved;
            try { saved = saveConfig(configPath, cloneDefaults()); }
            catch (e) { res.writeHead(500); res.end('config_write_failed'); return; }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(saved));
            return;
        }

        if (req.method === 'POST' && pathname === '/api/stop') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            setTimeout(() => stop(), 50);
            return;
        }

        if (req.method === 'GET' && (pathname === '/api/preview/cid.png' || pathname === '/api/preview/carplay.png')) {
            const isCp = pathname.indexOf('carplay') >= 0;
            const w = isCp ? 408 : 640;
            const h = isCp ? 180 : 240;
            const file = path.join(shmDir, isCp ? 'carplay_preview.rgb' : 'cid_preview.rgb');
            let rgb = null;
            try {
                if (fs.existsSync(file)) {
                    const buf = readSnapshot(file, w * h * 3);
                    if (buf.length === w * h * 3) rgb = buf;
                }
            } catch (e) { /* use placeholder */ }
            if (!rgb) rgb = makePlaceholderRgb(w, h, isCp ? 'carplay' : 'cid');
            const png = encodeRgb24ToPng(rgb, w, h);
            res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
            res.end(png);
            return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
    });

    server.on('connection', (sock) => {
        sockets.add(sock);
        sock.on('close', () => { sockets.delete(sock); });
    });

    function stop(cb) {
        if (stopped) { if (cb) cb(); return; }
        stopped = true;
        if (expiryTimer) { clearTimeout(expiryTimer); expiryTimer = null; }
        if (openedIface) {
            const old = openedIface;
            openedIface = '';
            manageFirewall(port, false, old);
        }
        if (o.onStop) o.onStop();
        sockets.forEach((s) => { try { s.destroy(); } catch (e) { /* ignore */ } });
        sockets.clear();
        try {
            server.close(() => { if (cb) cb(); });
        } catch (e) {
            if (cb) cb();
        }
    }

    let openedIface = '';
    function start(cb) {
        if (!host) {
            if (cb) cb(Object.assign(new Error('NO_HOTSPOT'), { code: 'NO_HOTSPOT' }));
            stop();
            return;
        }
        server.once('error', err => { if (cb) cb(err); stop(); });
        server.listen(port, host, () => {
            if (stopped) { server.close(); return; }
            if (manageFw && !manageFirewall(port, true, iface)) {
                if (cb) cb(Object.assign(new Error('firewall'), { code: 'FIREWALL' }));
                stop();
                return;
            }
            if (manageFw) openedIface = iface;
            const addr = server.address();
            const actualPort = addr && typeof addr.port === 'number' ? addr.port : port;
            if (ttlSec > 0) {
                expiryTimer = setTimeout(() => stop(), ttlSec * 1000);
                if (expiryTimer && typeof expiryTimer.unref === 'function') expiryTimer.unref();
            }
            if (cb) cb(null, { host, iface, port: actualPort, token });
        });

    }

    return { server, start, stop, token, host, iface, port };
}

function parseCli(argv) {
    const out = { port: 18777, ttlSec: 600, manageFirewall: true };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--host' && argv[i + 1]) out.host = argv[++i];
        else if (a === '--iface' && argv[i + 1]) out.iface = argv[++i];
        else if (a === '--port' && argv[i + 1]) out.port = parseInt(argv[++i], 10);
        else if (a === '--token' && argv[i + 1]) out.token = argv[++i];
        else if (a === '--ttl' && argv[i + 1]) out.ttlSec = parseInt(argv[++i], 10);
        else if (a === '--config' && argv[i + 1]) out.configPath = argv[++i];
        else if (a === '--shm' && argv[i + 1]) out.shmDir = argv[++i];
        else if (a === '--no-firewall') out.manageFirewall = false;
    }
    return out;
}

if (require.main === module) {
    const opts = parseCli(process.argv.slice(2));
    const srv = createCalibrationServer(opts);
    srv.start((err, info) => {
        if (err) {
            process.stderr.write('[cockpit-vision-web] failed: ' + err.message + '\n');
            process.exit(1);
        }
        process.stdout.write(JSON.stringify({ ok: true, host: info.host, port: info.port }) + '\n');
    });
    process.on('SIGTERM', () => srv.stop(() => process.exit(0)));
    process.on('SIGINT', () => srv.stop(() => process.exit(0)));
}

module.exports = {
    DEFAULT_CONFIG,
    cloneDefaults,
    sanitizeConfig,
    loadConfig,
    saveConfig,
    encodeRgb24ToPng,
    detectHotspotInfo,
    detectHotspotIp,
    buildNftInsertArgs,
    manageFirewall,
    createCalibrationServer,
};
