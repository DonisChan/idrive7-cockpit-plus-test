#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Hyperionism (ID7 Cockpit+ Contributors)
//
// Socket-activated diagnostic log collector, privacy scrubber, and hotspot
// QR download HTTP server (runs ONLY on demand; zero idle/sleep footprint).
// Strict Node 8.16.2 / ES2017, zero external dependencies.
'use strict';

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const childProcess = require('child_process');

const DEFAULT_LOGS_DIR = '/var/opt/cockpit-fullview/logs';
const DEFAULT_SHM_DIR = '/dev/shm/cockpit-vision';
const DEFAULT_PORT = 18778;
const NFT_COMMENT = 'cockpit-logs';
const TTL_MS = 15 * 60 * 1000;
const MAX_ARCHIVES = 5;
const TOTAL_MAX_BYTES = 16 * 1024 * 1024;
const MIN_FREE_BYTES = 16 * 1024 * 1024;

const WIRELESS_IFACE_RE = /^(?:wlan_bridge|ap0|wlan0|uap0|wlan\d+|p2p-[A-Za-z0-9_-]+)$/;
const FW_IFACE_RE = /^(?:wlan_bridge|ap0|wlan0|uap0|p2p-[A-Za-z0-9_-]+)$/;
const PRIVATE_IPV4_RE = /^(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}$/;

function _readNetText(filePath) {
    try { return fs.readFileSync(filePath, 'utf8'); } catch (e) { return ''; }
}

function _parseRouteIfaces(routeText) {
    const def = Object.create(null);
    const lines = String(routeText || '').split(/\r?\n/);
    for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].trim().split(/\s+/);
        if (cols.length >= 4 && cols[1] === '00000000' && (parseInt(cols[3], 16) & 0x2) !== 0) {
            def[cols[0]] = true;
        }
    }
    return def;
}

function _parseArpActiveIfaces(arpText) {
    const active = Object.create(null);
    const lines = String(arpText || '').split(/\r?\n/);
    for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].trim().split(/\s+/);
        if (cols.length >= 6 && (parseInt(cols[2], 16) & 0x2) !== 0 && cols[3] !== '00:00:00:00:00:00') {
            active[cols[5]] = true;
        }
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
        const st = _readNetText('/sys/class/net/' + name + '/operstate').trim().toLowerCase();
        return st || 'unknown';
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
            // Deterministic tie-breaker when no live activity signal is available: prefer AP bridge over unrouted client iface
            if (isBridge) score += 10;
            else if (name === 'wlan0') score += 5;
            cands.push({ ip, iface: name, score });
        }
    }
    if (!cands.length) return { ip: '', iface: '' };
    cands.sort((a, b) => (b.score - a.score) || (a.iface < b.iface ? -1 : a.iface > b.iface ? 1 : 0));
    return { ip: cands[0].ip, iface: cands[0].iface };
}

function buildNftInsertArgs(port, iface, family) {
    const fam = family || 'ip';
    const args = ['insert', 'rule', fam, 'filter', 'input'];
    if (iface && iface !== 'any') {
        args.push('iifname', String(iface));
    }
    args.push('tcp', 'dport', String(port), 'accept', 'comment', NFT_COMMENT);
    return args;
}

function manageFirewall(port, open, iface, runOverride) {
    const isCustomRunner = typeof runOverride === 'function';
    if (!isCustomRunner && process.platform !== 'linux') return false;
    const validIface = (typeof iface === 'string' && FW_IFACE_RE.test(iface)) ? iface : '';
    if (open && !validIface) return false;
    const run = isCustomRunner ? runOverride : (cmd, args, opts) => childProcess.spawnSync(cmd, args, opts);
    const deleteFamilyRules = (fam) => {
        try {
            const list = run('nft', ['-a', 'list', 'chain', fam, 'filter', 'input'], { encoding: 'utf8', timeout: 2000 });
            if (!list || list.status !== 0) return false;
            const lines = String(list.stdout || '').split('\n');
            let allDeleted = true;
            for (let i = 0; i < lines.length; i++) {
                if (lines[i].indexOf('comment "' + NFT_COMMENT + '"') >= 0) {
                    const m = /# handle (\d+)\s*$/.exec(lines[i]);
                    if (m) {
                        const del = run('nft', ['delete', 'rule', fam, 'filter', 'input', 'handle', m[1]], { timeout: 1500 });
                        if (!del || del.status !== 0) allDeleted = false;
                    }
                }
            }
            return allDeleted;
        } catch (e) {
            return false;
        }
    };
    let nftHandled = false;
    let ok = true;
    const insertedFamilies = [];
    const families = ['ip', 'inet'];
    for (let f = 0; f < families.length; f++) {
        const fam = families[f];
        try {
            const list = run('nft', ['-a', 'list', 'chain', fam, 'filter', 'input'], {
                encoding: 'utf8',
                timeout: 2000,
            });
            if (list && list.status === 0) {
                nftHandled = true;
                const lines = String(list.stdout || '').split('\n');
                for (let i = 0; i < lines.length; i++) {
                    if (lines[i].indexOf('comment "' + NFT_COMMENT + '"') >= 0) {
                        const m = /# handle (\d+)\s*$/.exec(lines[i]);
                        if (m) {
                            const del = run('nft', ['delete', 'rule', fam, 'filter', 'input', 'handle', m[1]], { timeout: 1500 });
                            if (!del || del.status !== 0) ok = false;
                        }
                    }
                }
                if (open) {
                    const ins = run('nft', buildNftInsertArgs(port, validIface, fam), { timeout: 1500 });
                    if (ins && ins.status === 0) {
                        insertedFamilies.push(fam);
                    } else {
                        ok = false;
                    }
                }
            }
        } catch (e) {
            if (open && nftHandled) ok = false;
        }
    }
    if (nftHandled) {
        if (open && !ok) {
            for (let i = 0; i < insertedFamilies.length; i++) {
                deleteFamilyRules(insertedFamilies[i]);
            }
        }
        return ok;
    }
    try {
        if (validIface) {
            const args = ['INPUT', '-i', validIface, '-p', 'tcp', '--dport', String(port), '-j', 'ACCEPT'];
            const r = run('iptables', [open ? '-I' : '-D'].concat(args), { timeout: 1500 });
            return !open || Boolean(r && r.status === 0);
        }
        if (!open) {
            const known = ['wlan_bridge', 'ap0', 'wlan0', 'uap0'];
            for (let i = 0; i < known.length; i++) {
                run('iptables', ['-D', 'INPUT', '-i', known[i], '-p', 'tcp', '--dport', String(port), '-j', 'ACCEPT'], { timeout: 1500 });
            }
            return true;
        }
        return false;
    } catch (e) {
        return false;
    }
}

function scrubText(text) {
    return String(text || '')
        // BMW 17-char VINs (Germany W**, China LBV, Mexico 3MW, USA 5UX/5YM, South Africa NC0)
        .replace(/\b(?:W[A-Z0-9]{2}|LBV|3MW|5UX|5YM|NC0)[A-HJ-NPR-Z0-9]{14}\b/g, '[VIN_REDACTED]')
        // MAC addresses
        .replace(/\b([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}\b/g, '[MAC_REDACTED]')
        // Private LAN / hotspot / carrier IPv4 (preserve 127.0.0.1 & 0.0.0.0 & 172.16.222.1)
        .replace(/\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g, (ip) => {
            return ip === '172.16.222.1' ? ip : '[IP_REDACTED]';
        })
        // Tokens / secrets in URLs, JSON, or CLI flags
        .replace(/([?&]t=|"token"\s*:\s*")[0-9a-f]{12,}/gi, '$1[TOKEN]')
        .replace(/(https?:\/\/[^/\s]+\/)[0-9a-f]{16,}(\/|\b)/gi, '$1[TOKEN]$2')
        .replace(/((?:--?(?:token|password|passwd|secret|auth|api[-_]?key)|(?:token|password|passwd|secret))\s*[=:]\s*|Bearer\s+)([^\s'"&,;]+)/gi, '$1[REDACTED]')
        .replace(/(--?(?:token|password|passwd|secret|auth|api[-_]?key)\s+)([^\s-][^\s'"&,;]*)/gi, '$1[REDACTED]');
}

const O_NOFOLLOW_FLAG = (fs.constants && typeof fs.constants.O_NOFOLLOW === 'number') ? fs.constants.O_NOFOLLOW : 0;
const O_NONBLOCK_FLAG = (fs.constants && typeof fs.constants.O_NONBLOCK === 'number') ? fs.constants.O_NONBLOCK : 0;
const BOOT_FORENSICS_BUDGET_MS = 3500;
const BOOT_FORENSICS_MAX_BUF = 256 * 1024;
const BOOT_FORENSICS_MAX_BYTES = 64 * 1024;
const PSTORE_MAX_FILES = 4;
const PSTORE_MAX_FILE_BYTES = 8 * 1024;
const EXPORT_TOTAL_BUDGET_MS = 30000;
const EXPORT_TAR_RESERVE_MS = 15000;

function isSafeNonSymlinkDir(dirPath, checkPerms) {
    try {
        if (!dirPath) return false;
        const resolved = path.resolve(dirPath);
        const st = fs.lstatSync(resolved);
        if (!st.isDirectory() || st.isSymbolicLink()) return false;
        // Reject ancestor symlinks (realpath must match resolved path on trusted staging dirs).
        if (fs.realpathSync(resolved) !== resolved) return false;
        // On POSIX, reject world-writable staging directory (prevents local unprivileged replacement).
        if (checkPerms && process.platform !== 'win32' && ((st.mode & 0o002) !== 0)) return false;
        return true;
    } catch (e) {
        return false;
    }
}

function readProcTextSmall(filePath, maxBytes) {
    // Dedicated reader for real Linux procfs pseudo-files whose st.size is 0.
    const cap = maxBytes || 1024;
    let fd = -1;
    try {
        const flags = ((fs.constants && fs.constants.O_RDONLY) || 0) | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG;
        fd = fs.openSync(filePath, flags);
        const st = fs.fstatSync(fd);
        if (!st.isFile()) return '';
        const chunks = [];
        let total = 0;
        const scratch = Buffer.allocUnsafe(Math.min(1024, cap));
        while (total < cap) {
            const want = Math.min(scratch.length, cap - total);
            const n = fs.readSync(fd, scratch, 0, want, null);
            if (n <= 0) break;
            chunks.push(Buffer.from(scratch.slice(0, n)));
            total += n;
        }
        return total > 0 ? Buffer.concat(chunks, total).toString('utf8').trim() : '';
    } catch (e) {
        return '';
    } finally {
        if (fd >= 0) {
            try { fs.closeSync(fd); } catch (e) { /* ignore */ }
        }
    }
}

function readBoundedRegularFile(filePath, maxBytes, checkPerms) {
    let fd = -1;
    try {
        if (!isSafeNonSymlinkDir(path.dirname(filePath), Boolean(checkPerms))) return { error: 'unsafe_parent', buf: null, stat: null };
        const flags = ((fs.constants && fs.constants.O_RDONLY) || 0) | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG;
        fd = fs.openSync(filePath, flags);
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size < 0 || st.size > maxBytes) return { error: 'invalid_file', buf: null, stat: st };
        if (checkPerms && process.platform !== 'win32' && ((st.mode & 0o002) !== 0)) return { error: 'unsafe_mode', buf: null, stat: st };
        if (st.size === 0) return { error: null, buf: Buffer.alloc(0), stat: st };
        const buf = Buffer.allocUnsafe(st.size);
        let pos = 0;
        while (pos < st.size) {
            const n = fs.readSync(fd, buf, pos, st.size - pos, pos);
            if (n <= 0) break;
            pos += n;
        }
        return { error: null, buf: buf.slice(0, pos), stat: st };
    } catch (e) {
        return { error: (e && e.code) ? String(e.code) : 'read_err', buf: null, stat: null };
    } finally {
        if (fd >= 0) {
            try { fs.closeSync(fd); } catch (e) { /* ignore */ }
        }
    }
}

function normalizeBootId(raw) {
    const s = String(raw || '').toLowerCase().replace(/-/g, '').trim();
    return /^[0-9a-f]{32}$/.test(s) ? s : '';
}

function safeIntVal(v) {
    return (typeof v === 'number' && isFinite(v)) ? Math.round(v) : null;
}

function sanitizeCgroupObj(cg) {
    if (!cg || typeof cg !== 'object' || cg.status !== 'ok') return { status: 'unavailable' };
    const out = {
        status: 'ok',
        version: cg.version === 2 ? 2 : 1,
        usageMB: safeIntVal(cg.usageMB),
        limitMB: cg.limitMB === 'unlimited' ? 'unlimited' : safeIntVal(cg.limitMB),
    };
    if (cg.version === 1) {
        out.failcnt = safeIntVal(cg.failcnt);
        if (cg.failcntDelta !== undefined) out.failcntDelta = safeIntVal(cg.failcntDelta);
        out.memswLimitMB = cg.memswLimitMB === 'unlimited' ? 'unlimited' : safeIntVal(cg.memswLimitMB);
    } else if (cg.events && typeof cg.events === 'object') {
        const ev = {};
        const allow = ['low', 'high', 'max', 'oom', 'oom_kill'];
        for (let i = 0; i < allow.length; i++) {
            const k = allow[i];
            if (typeof cg.events[k] === 'number' && isFinite(cg.events[k])) ev[k] = Math.round(cg.events[k]);
        }
        if (Object.keys(ev).length) out.events = ev;
        if (cg.oomDelta !== undefined) out.oomDelta = safeIntVal(cg.oomDelta);
    }
    return out;
}

function sanitizeBreadcrumbSlot(slot) {
    if (!slot || typeof slot !== 'object') return null;
    const rawEv = Array.isArray(slot.events) ? slot.events.slice(-12) : [];
    const events = [];
    for (let i = 0; i < rawEv.length; i++) {
        const e = rawEv[i];
        if (!e || typeof e !== 'object') continue;
        events.push({
            ts: safeIntVal(e.ts),
            ev: /^(start|hb|mem_spike|stop|sleep|shutdown)$/.test(String(e.ev || '')) ? String(e.ev) : 'hb',
            stopReason: /^[a-z0-9_]{0,24}$/.test(String(e.stopReason || '')) ? String(e.stopReason || '') : '',
            rssMB: safeIntVal(e.rssMB),
            anonMB: safeIntVal(e.anonMB),
            fileMB: safeIntVal(e.fileMB),
            hwmMB: safeIntVal(e.hwmMB),
            swapMB: safeIntVal(e.swapMB),
            heapTotalMB: safeIntVal(e.heapTotalMB),
            extMB: safeIntVal(e.extMB),
            availMB: safeIntVal(e.availMB),
            lagMaxMs: safeIntVal(e.lagMaxMs),
            ipcBufB: safeIntVal(e.ipcBufB),
            ipcBlocked: Boolean(e.ipcBlocked),
            visionRssMB: safeIntVal(e.visionRssMB),
            navActive: Boolean(e.navActive),
            mediaActive: Boolean(e.mediaActive),
        });
    }
    const rawBoot = String(slot.bootId || '').toLowerCase();
    const rawVer = String(slot.appVersion || '');
    const rawSess = String(slot.session || '');
    const rawSr = String(slot.stopReason || '');
    const rawRel = String(slot.bootRelation || 'unknown');
    const allowRel = { same_boot: 1, cross_boot: 1, unknown: 1 };
    const cleanSess = /^[a-f0-9]{16}$/.test(rawSess) ? rawSess : '';
    if (!cleanSess) return null;
    return {
        bootId: /^[0-9a-f-]{16,64}$/.test(rawBoot) ? rawBoot : 'unknown',
        uptimeSec: safeIntVal(slot.uptimeSec),
        pid: safeIntVal(slot.pid),
        startTicks: /^\d{1,20}$/.test(String(slot.startTicks || '')) ? String(slot.startTicks) : 'unknown',
        session: cleanSess,
        appVersion: /^[0-9A-Za-z._-]{0,24}$/.test(rawVer) ? rawVer : '',
        startedAt: safeIntVal(slot.startedAt),
        updatedAt: safeIntVal(slot.updatedAt),
        stoppedAt: safeIntVal(slot.stoppedAt),
        stopReason: /^(manual|ttl_30m|vehicle_sleep|shutdown|error|)?$/.test(rawSr) ? rawSr : '',
        shutdownRequested: Boolean(slot.shutdownRequested),
        bootRelation: allowRel[rawRel] ? rawRel : 'unknown',
        spikeTotal: safeIntVal(slot.spikeTotal),
        spikeMaxRssMB: safeIntVal(slot.spikeMaxRssMB),
        spikeMaxHwmMB: safeIntVal(slot.spikeMaxHwmMB),
        cgroup: sanitizeCgroupObj(slot.cgroup),
        events,
    };
}

function sanitizeBreadcrumbFile(srcPath, opts) {
    const o = opts || {};
    const checkPerms = o.checkPerms !== false;
    const r = readBoundedRegularFile(srcPath, 64 * 1024, checkPerms);
    if (r.error || !r.buf || !r.buf.length) return null;
    try {
        const doc = JSON.parse(r.buf.toString('utf8'));
        if (!doc || typeof doc !== 'object') return null;
        if (doc.status === 'unavailable') return { status: 'unavailable' };
        if (doc.schema !== 1) return null;
        const current = sanitizeBreadcrumbSlot(doc.current);
        const prior = sanitizeBreadcrumbSlot(doc.prior);
        if (!current && !prior) return null;
        // Reject stale staged breadcrumb if caller provides a newer expected session_state session id.
        if (o.expectedSession && /^[a-f0-9]{16}$/.test(String(o.expectedSession))) {
            const want = String(o.expectedSession);
            const matchCur = Boolean(current && current.session === want);
            const matchPri = Boolean(prior && prior.session === want);
            if (!matchCur && !matchPri) return null;
        }
        const rawKind = String(doc.prevExitKind || 'unknown');
        const allowKind = { none: 1, clean: 1, shutdown_requested: 1, same_boot_restart: 1, cross_boot_reboot: 1, unknown: 1 };
        return {
            schema: 1,
            prevExitKind: allowKind[rawKind] ? rawKind : 'unknown',
            priorInterrupted: Boolean(doc.priorInterrupted),
            current,
            prior,
        };
    } catch (e) {
        return null;
    }
}

function summarizeForensicKeywords(text) {
    // Strictly structured whitelist summary: NEVER returns raw log lines, addresses, paths, or coordinates.
    const counts = {
        oom: 0,
        watchdog: 0,
        reset: 0,
        thermal: 0,
        panic: 0,
        segfault: 0,
        mainapp_shutdown: 0,
        unit_start: 0,
        unit_stop: 0,
        unit_fail: 0,
    };
    const latest = {};
    if (!text || typeof text !== 'string') return { counts, latest };
    const rules = [
        ['oom', /\b(?:out of memory|oom[-_ ]?killer|killed process|memory cgroup out of memory)\b/i],
        ['watchdog', /\b(?:watchdog|wdt|soft lockup|hard lockup)\b/i],
        ['reset', /\b(?:reboot|system reset|cold reset|warm reset)\b/i],
        ['thermal', /\b(?:thermal|overheat|temperature critical)\b/i],
        ['panic', /\b(?:kernel panic|BUG:|Oops:|call trace)\b/i],
        ['segfault', /\b(?:segfault|SIGSEGV|SIGABRT|SIGBUS)\b/i],
        ['mainapp_shutdown', /shutdown requested by MainApp/i],
        ['unit_start', /\b(?:Started|Starting)\b/],
        ['unit_stop', /\b(?:Stopped|Stopping)\b/],
        ['unit_fail', /\b(?:Failed with result|Main process exited.*status=|Entered failed state)\b/i],
    ];
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const ln = lines[i];
        if (!ln) continue;
        const tm = /\b(\d{2}:\d{2}:\d{2})\b/.exec(ln);
        const tsStr = tm ? tm[1] : '';
        for (let j = 0; j < rules.length; j++) {
            const k = rules[j][0];
            if (rules[j][1].test(ln)) {
                counts[k]++;
                if (tsStr) latest[k] = tsStr;
            }
        }
    }
    return { counts, latest };
}

function matchJournalBootIndex(listBootsText, targetBootId) {
    const want = normalizeBootId(targetBootId);
    if (!want || !listBootsText || typeof listBootsText !== 'string') return null;
    const lines = listBootsText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const m = /^\s*(-?\d+)\s+([0-9a-fA-F]{32})\b/.exec(lines[i]);
        if (m && m[2].toLowerCase() === want) return m[1];
    }
    return null;
}

function buildBootForensics(opts) {
    const o = opts || {};
    const deadlineMs = Date.now() + (typeof o.budgetMs === 'number' ? o.budgetMs : BOOT_FORENSICS_BUDGET_MS);
    const procRoot = o.procRoot || '/proc';
    const pstoreDir = o.pstoreDir || '/sys/fs/pstore';
    const crumb = o.breadcrumb && o.breadcrumb.status !== 'unavailable' ? o.breadcrumb : null;
    const runProbe = typeof o.runProbe === 'function' ? o.runProbe : (cmd, args, timeout) => childProcess.spawnSync(cmd, args, {
        encoding: 'utf8',
        timeout,
        maxBuffer: BOOT_FORENSICS_MAX_BUF,
    });
    const out = [];
    const curBootRaw = readProcTextSmall(path.join(procRoot, 'sys/kernel/random/boot_id'), 128);
    const curBootNorm = normalizeBootId(curBootRaw);
    out.push('cur_boot_id: ' + (curBootNorm || 'unavailable'));
    const upRaw = readProcTextSmall(path.join(procRoot, 'uptime'), 128).split(/\s+/)[0];
    const upNum = Number(upRaw);
    out.push('uptime_sec: ' + (upRaw && isFinite(upNum) && upNum >= 0 ? Math.round(upNum) : 'unavailable'));

    if (crumb) {
        out.push('breadcrumb_prev_exit_kind: ' + String(crumb.prevExitKind || 'unknown'));
        out.push('breadcrumb_prior_interrupted: ' + (crumb.priorInterrupted ? '1' : '0'));
        if (crumb.current) {
            const cBoot = normalizeBootId(crumb.current.bootId);
            out.push('breadcrumb_current_boot_match: ' + (cBoot && curBootNorm ? (cBoot === curBootNorm ? 'same' : 'different') : 'unknown'));
            out.push('breadcrumb_current_boot_relation: ' + String(crumb.current.bootRelation || 'unknown'));
            out.push('breadcrumb_current_stop_reason: ' + (crumb.current.stopReason || 'active_or_interrupted'));
            out.push('breadcrumb_current_shutdown_requested: ' + (crumb.current.shutdownRequested ? '1' : '0'));
            out.push('breadcrumb_current_spikes: total=' + (crumb.current.spikeTotal || 0) + ' maxRss=' + (crumb.current.spikeMaxRssMB || 0) + ' maxHwm=' + (crumb.current.spikeMaxHwmMB || 0));
            out.push('breadcrumb_oap_cgroup: ' + JSON.stringify(sanitizeCgroupObj(crumb.current.cgroup)));
        }
        if (crumb.prior) {
            const pBoot = normalizeBootId(crumb.prior.bootId);
            out.push('breadcrumb_prior_boot_id: ' + (pBoot || 'unknown'));
            out.push('breadcrumb_prior_stop_reason: ' + (crumb.prior.stopReason || 'interrupted'));
            out.push('breadcrumb_prior_shutdown_requested: ' + (crumb.prior.shutdownRequested ? '1' : '0'));
            out.push('breadcrumb_prior_oap_cgroup: ' + JSON.stringify(sanitizeCgroupObj(crumb.prior.cgroup)));
        }
    } else {
        out.push('breadcrumb: unavailable');
    }

    const fmtSummary = (label, txt) => {
        const s = summarizeForensicKeywords(txt);
        const parts = [];
        const keys = Object.keys(s.counts);
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            if (s.counts[k] > 0) parts.push(k + '=' + s.counts[k] + (s.latest[k] ? '@' + s.latest[k] : ''));
        }
        return label + ': ' + (parts.length ? parts.join(' ') : 'no_match');
    };

    // Select the LATEST EXPLICITLY INTERRUPTED slot first so a later clean cross-boot recording stop
    // never hides a retained prior crash (e.g. A interrupted -> B manual stop -> C export).
    const isCleanSr = (sr) => sr === 'manual' || sr === 'ttl_30m' || sr === 'vehicle_sleep';
    let selectedSlotName = 'none';
    let selectedSlot = null;
    if (crumb && crumb.current && !isCleanSr(crumb.current.stopReason)) {
        selectedSlotName = 'current';
        selectedSlot = crumb.current;
    } else if (crumb && crumb.prior && (!isCleanSr(crumb.prior.stopReason) || crumb.priorInterrupted)) {
        selectedSlotName = 'prior';
        selectedSlot = crumb.prior;
    }
    const targetBootId = selectedSlot ? normalizeBootId(selectedSlot.bootId) : '';
    const selectedRel = (targetBootId && curBootNorm) ? (targetBootId === curBootNorm ? 'same_boot' : 'cross_boot') : 'unknown';
    out.push('selected_slot: ' + selectedSlotName);
    if (selectedSlot) {
        out.push('selected_session: ' + (selectedSlot.session || 'unknown'));
        out.push('selected_boot_id: ' + (targetBootId || 'unknown'));
        out.push('selected_relation: ' + selectedRel);
    }

    const remMs = () => deadlineMs - Date.now();
    if (!o.skipJournal && remMs() >= 400) {
        const rBoots = runProbe('journalctl', ['--list-boots', '--no-pager'], Math.min(1000, remMs()));
        if (!rBoots || rBoots.error || rBoots.status !== 0) {
            out.push('prev_boot_journal: unavailable:list_boots');
        } else if (!targetBootId) {
            out.push('prev_boot_journal: unavailable:no_target_boot_id');
        } else {
            const idx = matchJournalBootIndex(String(rBoots.stdout || ''), targetBootId);
            if (!idx) {
                out.push('prev_boot_journal: unavailable:boot_id_not_in_journal');
            } else {
                out.push('prev_boot_journal_idx: ' + idx);
                if (remMs() >= 400) {
                    const rk = runProbe('journalctl', ['-b', idx, '-k', '-n', '200', '--no-pager'], Math.min(1000, remMs()));
                    if (rk && !rk.error && rk.status === 0) {
                        out.push(fmtSummary('prev_boot_kernel_summary', String(rk.stdout || '')));
                    } else {
                        out.push('prev_boot_kernel_summary: unavailable:read_err');
                    }
                } else {
                    out.push('prev_boot_kernel_summary: unavailable:budget_exceeded');
                }
                if (remMs() >= 400) {
                    const ru = runProbe('journalctl', ['-b', idx, '-u', 'waze-on-cluster', '-u', 'cluster-render', '-u', 'cockpit-cid-vision', '-u', 'cockpit-lane-inject', '-n', '120', '--no-pager'], Math.min(900, remMs()));
                    if (ru && !ru.error && ru.status === 0) {
                        out.push(fmtSummary('prev_boot_units_summary', String(ru.stdout || '')));
                    } else {
                        out.push('prev_boot_units_summary: unavailable:read_err');
                    }
                } else {
                    out.push('prev_boot_units_summary: unavailable:budget_exceeded');
                }
                if (remMs() >= 400) {
                    const ro = runProbe('journalctl', ['-b', idx, '-t', 'OA7C', '-n', '120', '--no-pager'], Math.min(700, remMs()));
                    if (ro && !ro.error && ro.status === 0) {
                        out.push(fmtSummary('prev_boot_oa7c_summary', String(ro.stdout || '')));
                    } else {
                        out.push('prev_boot_oa7c_summary: unavailable:read_err');
                    }
                } else {
                    out.push('prev_boot_oa7c_summary: unavailable:budget_exceeded');
                }
            }
        }
    } else if (!o.skipJournal) {
        out.push('prev_boot_journal: unavailable:budget_exceeded');
    }

    // /sys/fs/pstore read-only bounded metadata & whitelist category summary (zero raw dumps, reject symlink dir)
    try {
        if (!fs.existsSync(pstoreDir)) {
            out.push('pstore: unavailable:missing');
        } else if (!isSafeNonSymlinkDir(pstoreDir)) {
            out.push('pstore: unavailable:unsafe_dir');
        } else {
            const entries = fs.readdirSync(pstoreDir).filter((n) => /^[A-Za-z0-9._-]{1,64}$/.test(n)).sort();
            const picked = entries.slice(0, PSTORE_MAX_FILES);
            if (!picked.length) {
                out.push('pstore: empty');
            } else {
                const items = [];
                for (let i = 0; i < picked.length; i++) {
                    if (remMs() <= 50) {
                        items.push('truncated=budget');
                        break;
                    }
                    const r = readBoundedRegularFile(path.join(pstoreDir, picked[i]), PSTORE_MAX_FILE_BYTES);
                    if (r.error || !r.buf) {
                        items.push('entry' + i + '=unavailable:' + (r.error || 'err'));
                        continue;
                    }
                    const s = summarizeForensicKeywords(r.buf.toString('utf8'));
                    const hits = Object.keys(s.counts).filter((k) => s.counts[k] > 0).map((k) => k + '=' + s.counts[k]);
                    items.push('entry' + i + '(B=' + r.buf.length + '):' + (hits.length ? hits.join(',') : 'no_match'));
                }
                if (entries.length > picked.length) items.push('omitted=' + (entries.length - picked.length));
                out.push('pstore: ' + items.join(' ; '));
            }
        }
    } catch (e) {
        out.push('pstore: unavailable:read_err');
    }

    let text = out.join('\n') + '\n';
    if (Buffer.byteLength(text, 'utf8') > BOOT_FORENSICS_MAX_BYTES) {
        text = text.slice(0, BOOT_FORENSICS_MAX_BYTES - 24) + '\n[truncated_cap]\n';
    }
    return text;
}

function mkdirp(dirPath) {
    if (!dirPath || fs.existsSync(dirPath)) return;
    const parent = path.dirname(dirPath);
    if (parent && parent !== dirPath) mkdirp(parent);
    try {
        fs.mkdirSync(dirPath, 0o755);
    } catch (e) {
        if (!e || e.code !== 'EEXIST') throw e;
    }
}

const ARCHIVE_RE = /^cockpit-logs-\d{8}-\d{6}(?:-v[0-9A-Za-z._-]+)?\.tar\.gz$/;
const META_FILENAME = 'archives_meta.json';

function readArchivesMeta(dir) {
    try {
        const raw = fs.readFileSync(path.join(dir, META_FILENAME), 'utf8');
        const parsed = JSON.parse(raw);
        return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (e) {
        return {};
    }
}

function writeArchivesMeta(dir, meta) {
    try {
        const tmp = path.join(dir, '.' + META_FILENAME + '.' + process.pid + '.tmp');
        fs.writeFileSync(tmp, JSON.stringify(meta, null, 2) + '\n', 'utf8');
        fs.renameSync(tmp, path.join(dir, META_FILENAME));
    } catch (e) { /* non-fatal metadata write */ }
}

function parseArchiveNameMeta(name) {
    const m = /^cockpit-logs-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-v([0-9A-Za-z._-]+))?\.tar\.gz$/.exec(String(name || ''));
    if (!m) return { localTime: '', version: '' };
    return {
        localTime: m[1] + '-' + m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5] + ':' + m[6],
        version: m[7] ? ('v' + m[7]) : '',
    };
}

function formatDurationZh(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (!s) return '';
    if (s < 60) return s + ' 秒';
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return rem ? (m + ' 分 ' + rem + ' 秒') : (m + ' 分钟');
}

function listArchives(dir) {
    try {
        const names = fs.readdirSync(dir).filter((n) => ARCHIVE_RE.test(n)).sort().reverse();
        const meta = readArchivesMeta(dir);
        const out = [];
        for (let i = 0; i < names.length; i++) {
            try {
                const st = fs.lstatSync(path.join(dir, names[i]));
                if (st.isFile()) {
                    const m = meta[names[i]] || {};
                    const parsed = parseArchiveNameMeta(names[i]);
                    out.push({
                        name: names[i],
                        size: st.size,
                        mtime: st.mtime.getTime(),
                        localTime: m.localTime || parsed.localTime,
                        durationSec: typeof m.durationSec === 'number' ? m.durationSec : 0,
                        version: m.version || parsed.version,
                    });
                }
            } catch (e) { /* ignore */ }
        }
        out.sort((a, b) => (b.mtime - a.mtime) || (a.name < b.name ? 1 : (a.name > b.name ? -1 : 0)));
        return out;
    } catch (e) {
        return [];
    }
}

function pruneArchives(dir, keepName) {
    const list = listArchives(dir);
    let total = 0;
    for (let i = 0; i < list.length; i++) total += list[i].size;
    let changed = false;
    const removed = [];
    while (list.length && (list.length > MAX_ARCHIVES || total > TOTAL_MAX_BYTES)) {
        const tail = list[list.length - 1];
        if (tail.name === keepName && list.length === 1) break;
        list.pop();
        if (tail.name === keepName) continue;
        total -= tail.size;
        try { fs.unlinkSync(path.join(dir, tail.name)); removed.push(tail.name); changed = true; } catch (e) { /* ignore */ }
    }
    if (changed) {
        const meta = readArchivesMeta(dir);
        for (let i = 0; i < removed.length; i++) delete meta[removed[i]];
        writeArchivesMeta(dir, meta);
    }
}

function checkFreeBytes(dir) {
    try {
        const res = childProcess.spawnSync('df', ['-kP', dir], { encoding: 'utf8', timeout: 3000 });
        if (res.status === 0) {
            const cols = String(res.stdout || '').trim().split('\n').pop().trim().split(/\s+/);
            const kb = cols && cols.length >= 4 ? Number(cols[3]) : NaN;
            if (isFinite(kb)) return kb * 1024;
        }
    } catch (e) { /* ignore */ }
    return null;
}

function safeCopyScrubbed(srcPath, destPath) {
    try {
        const st = fs.lstatSync(srcPath);
        if (!st.isFile() || st.size > 4 * 1024 * 1024) return;
        const data = fs.readFileSync(srcPath, 'utf8');
        fs.writeFileSync(destPath, scrubText(data), 'utf8');
    } catch (e) { /* ignore missing/unreadable */ }
}

function safeCopyBinary(srcPath, destPath, maxBytes) {
    try {
        const st = fs.lstatSync(srcPath);
        if (!st.isFile() || st.size > (maxBytes || 2 * 1024 * 1024)) return;
        fs.copyFileSync(srcPath, destPath);
    } catch (e) { /* ignore */ }
}

function rmDirSync(dirPath) {
    try {
        if (!fs.existsSync(dirPath)) return;
        const ents = fs.readdirSync(dirPath);
        for (let i = 0; i < ents.length; i++) {
            const fp = path.join(dirPath, ents[i]);
            if (fs.lstatSync(fp).isDirectory()) rmDirSync(fp);
            else fs.unlinkSync(fp);
        }
        fs.rmdirSync(dirPath);
    } catch (e) { /* ignore */ }
}

function sessionId(dir) {
    const marker = path.join(dir, 'session');
    try {
        if (!fs.lstatSync(marker).isFile() || fs.statSync(marker).size !== 16) return '';
        const id = fs.readFileSync(marker, 'utf8');
        return /^[a-f0-9]{16}$/.test(id) ? id : '';
    } catch (e) { return ''; }
}

function sessionImages(dir) {
    const id = sessionId(dir);
    if (!id) return [];
    return fs.readdirSync(dir).filter(n => /^(cid|junc|lane)_\d+_[0-9a-f]{16}\.png$/.test(n) &&
        n.endsWith('_' + id + '.png') && fs.lstatSync(path.join(dir, n)).isFile()).sort();
}

let _pmgSchemaCache = null;

function formatSchemaVersion(ver) {
    if (ver && typeof ver === 'object') {
        const maj = Number(ver.major);
        const min = Number(ver.minor);
        if (isFinite(maj) && isFinite(min)) return Math.floor(maj) + '.' + Math.floor(min);
        return '-';
    }
    if (typeof ver === 'number' && isFinite(ver)) return String(ver);
    if (typeof ver === 'string' && /^\d+(?:\.\d+)?$/.test(ver.trim())) return ver.trim();
    return '-';
}

function extractNumericInstances(rawInst) {
    const out = [];
    const seen = Object.create(null);
    const pushNum = (v) => {
        const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN);
        if (isFinite(n) && n === Math.floor(n) && n >= 0 && n <= 65535 && !seen[n]) {
            seen[n] = true;
            out.push(n);
        }
    };
    if (Array.isArray(rawInst)) {
        for (let i = 0; i < rawInst.length; i++) pushNum(rawInst[i]);
    } else if (rawInst && typeof rawInst === 'object') {
        const keys = Object.keys(rawInst);
        for (let i = 0; i < keys.length; i++) pushNum(rawInst[keys[i]]);
    } else {
        pushNum(rawInst);
    }
    return out;
}

function formatProbeError(cmd, r) {
    const safeCmd = /^[A-Za-z0-9._-]+$/.test(String(cmd || '')) ? String(cmd) : 'cmd';
    if (!r) return '[' + safeCmd + ' err]';
    const rawCode = r.error && r.error.code ? String(r.error.code) : String(r.status != null ? r.status : 'err');
    const safeCode = /^[A-Za-z0-9._-]+$/.test(rawCode) ? rawCode : 'err';
    return '[' + safeCmd + ' ' + safeCode + ']';
}

function formatUnitList(raw) {
    const lines = String(raw || '').split(/\r?\n/);
    const out = [];
    for (let i = 0; i < lines.length && out.length < 30; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        const cols = line.split(/\s+/);
        if (cols.length < 4 || !/\.service$/.test(cols[0])) continue;
        let ok = true;
        for (let j = 0; j < 4; j++) {
            if (!/^[A-Za-z0-9@._:-]+$/.test(cols[j])) { ok = false; break; }
        }
        if (ok) {
            const unitName = cols[0].replace(/@[^\s]+(\.service)$/, '@<inst>$1');
            out.push([unitName, cols[1], cols[2], cols[3]].join(' '));
        }
    }
    return out.join('\n');
}

function formatUnitProbeResult(r) {
    if (!r || r.error || r.status !== 0) return formatProbeError('systemctl', r);
    return formatUnitList(r.stdout);
}

const VALID_UNIT_STATES = /^(?:enabled|enabled-runtime|linked|linked-runtime|alias|masked|masked-runtime|static|indirect|disabled|generated|transient|active|reloading|inactive|failed|activating|deactivating|maintenance|not-found|unknown)$/;

function formatUnitStatesResult(r) {
    if (!r) return formatProbeError('systemctl', r);
    const lines = String(r.stdout || '').split(/\r?\n/);
    const out = [];
    for (let i = 0; i < lines.length && out.length < 20; i++) {
        const tok = lines[i].trim();
        if (VALID_UNIT_STATES.test(tok)) out.push(tok);
    }
    if (out.length) return out.join('\n');
    if (r.error || r.status !== 0) return formatProbeError('systemctl', r);
    return '';
}

function formatUptimeResult(r) {
    if (!r || r.error || r.status !== 0) return formatProbeError('uptime', r);
    const first = String(r.stdout || '').split(/\r?\n/)[0].trim();
    return scrubText(first.slice(0, 160));
}

function formatDfResult(r) {
    if (!r || r.error || r.status !== 0) return formatProbeError('df', r);
    const lines = String(r.stdout || '').split(/\r?\n/);
    const out = [];
    for (let i = 0; i < lines.length && out.length < 16; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        const cols = line.split(/\s+/);
        if (cols[0] === 'Filesystem' || /^(?:\/dev\/|tmpfs|overlay|none)/.test(cols[0])) {
            out.push(scrubText(cols.slice(0, 6).join(' ')));
        }
    }
    return out.join('\n');
}

function formatProcLinesResult(r) {
    if (!r || r.error || r.status !== 0) return formatProbeError('sh', r);
    const lines = String(r.stdout || '').split(/\r?\n/);
    const out = [];
    for (let i = 0; i < lines.length && out.length < 40; i++) {
        const line = lines[i].trim();
        if (/^\d+\s+[A-Za-z0-9._:+-]{1,32}$/.test(line)) out.push(line);
    }
    return out.join('\n');
}

function _readTextQuiet(filePath) {
    try { return fs.readFileSync(filePath, 'latin1'); } catch (e) { return ''; }
}

function _readSmallLatin1(filePath, buf) {
    let fd = -1;
    try {
        fd = fs.openSync(filePath, 'r');
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        return buf.toString('latin1', 0, n);
    } catch (e) {
        return '';
    } finally {
        if (fd >= 0) {
            try { fs.closeSync(fd); } catch (e2) { /* ignore */ }
        }
    }
}

const MAX_STATE_JSON_BYTES = 256 * 1024;

function _safeProcLabel(s, maxLen) {
    const cap = maxLen || 32;
    const cleaned = String(s || '').replace(/[^A-Za-z0-9._:@<>-]/g, '_');
    return cleaned.slice(0, cap);
}

function _generalizeUnitName(unit) {
    const raw = String(unit || '');
    const at = raw.indexOf('@');
    if (at >= 0) {
        return _safeProcLabel(raw.slice(0, at) + '@<inst>', 48);
    }
    return _safeProcLabel(raw, 48);
}

function _readTextBounded(filePath, maxBytes) {
    let fd = -1;
    try {
        fd = fs.openSync(filePath, 'r');
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return '';
        const buf = Buffer.alloc(st.size);
        const n = fs.readSync(fd, buf, 0, st.size, 0);
        return buf.toString('utf8', 0, n);
    } catch (e) {
        return '';
    } finally {
        if (fd >= 0) { try { fs.closeSync(fd); } catch (e2) { /* ignore */ } }
    }
}

function _padLeft(s, width) {
    const str = String(s);
    return str.length >= width ? str : (new Array(width - str.length + 1).join(' ') + str);
}

// Privacy-safe process snapshot (adapted from upstream PR #439 processes.js):
// NEVER reads /proc/<pid>/cmdline or environment variables; uses comm + uid/appId + systemd unit only.
function sampleProcesses(procDir) {
    const root = procDir || '/proc';
    const statText = _readTextQuiet(path.join(root, 'stat'));
    const cpuMatch = /^cpu\s+([^\n]+)/.exec(statText);
    let totalTicks = 0;
    let cores = 0;
    if (cpuMatch) {
        const counts = cpuMatch[1].trim().split(/\s+/).slice(0, 8).map(Number);
        if (counts.length >= 4 && counts.every((v) => isFinite(v))) {
            totalTicks = counts.reduce((a, b) => a + b, 0);
        }
        const coreMatches = statText.match(/^cpu\d+\s/gm);
        cores = coreMatches ? coreMatches.length : 0;
    }
    let names = [];
    try { names = fs.readdirSync(root); } catch (e) { return { error: (e && (e.code || e.message)) || 'readdir', totalTicks, cores, procs: {} }; }
    const buf = Buffer.alloc(1024);
    const procs = Object.create(null);
    let count = 0;
    const maxPids = 4096;
    for (let i = 0; i < names.length && count < maxPids; i++) {
        const pid = names[i];
        if (!/^\d+$/.test(pid)) continue;
        const s = _readSmallLatin1(path.join(root, pid, 'stat'), buf);
        if (!s) continue;
        const open = s.indexOf('(');
        const close = s.lastIndexOf(')');
        if (open < 0 || close < open) continue;
        const f = s.slice(close + 2).trim().split(/\s+/);
        if (f.length < 22) continue;
        const ticks = Number(f[11]) + Number(f[12]);
        if (!isFinite(ticks)) continue;
        const startTime = f[19];
        const rssPages = Number(f[21]) || 0;
        count++;
        procs[pid + '/' + startTime] = {
            pid,
            name: _safeProcLabel(s.slice(open + 1, close), 32),
            state: _safeProcLabel(f[0], 1) || '?',
            ticks,
            threads: _safeProcLabel(f[17], 6),
            rssBytes: rssPages * 4096,
        };
    }
    return { error: null, totalTicks, cores, procs };
}

function readAppNamesByUid(statePath) {
    const out = Object.create(null);
    try {
        const raw = _readTextBounded(statePath || '/var/opt/mgu-deploy/state.json', MAX_STATE_JSON_BYTES);
        if (!raw) return out;
        const parsed = JSON.parse(raw);
        const apps = parsed && parsed.apps;
        if (!apps || typeof apps !== 'object') return out;
        const ids = Object.keys(apps);
        for (let i = 0; i < ids.length; i++) {
            const id = ids[i];
            const entry = apps[id];
            if (entry && typeof entry.uid === 'number' && entry.uid > 0) {
                out[String(entry.uid)] = _safeProcLabel(id, 48);
            }
        }
    } catch (e) { /* optional state.json */ }
    return out;
}

function readProcessOwner(procDir, pid, appsByUid) {
    const statusText = _readTextQuiet(path.join(procDir, pid, 'status'));
    const uidMatch = /^Uid:\s+(\d+)/m.exec(statusText);
    const uid = uidMatch ? uidMatch[1] : '';
    const swapMatch = /^VmSwap:\s+(\d+)/m.exec(statusText);
    const swapMB = swapMatch ? (Number(swapMatch[1]) / 1024).toFixed(1) : '-';
    const cgroupText = _readTextQuiet(path.join(procDir, pid, 'cgroup'));
    const unitMatch = /^(?:\d+:name=systemd|0:):.*\/([^\/\n]+)\.(?:service|scope)(?:\/|$)/m.exec(cgroupText);
    const owner = (uid && appsByUid && appsByUid[uid]) ? appsByUid[uid] : (unitMatch ? _generalizeUnitName(unitMatch[1]) : '');
    return { uid, owner, swapMB };
}

function formatProcessesText(before, cur, secs, procDir, statePath) {
    const root = procDir || '/proc';
    if (!cur || cur.error) return '(unavailable: ' + _safeProcLabel(cur && cur.error ? cur.error : 'no sample', 32) + ')\n';
    const dtTotal = (before && !before.error && cur.totalTicks > before.totalTicks) ? (cur.totalTicks - before.totalTicks) : 0;
    const cores = cur.cores || (before && before.cores) || 1;
    const safeSecs = (typeof secs === 'number' && isFinite(secs) && secs > 0) ? secs : 1;
    const keys = Object.keys(cur.procs);
    const rows = [];
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const p = cur.procs[k];
        const was = before && before.procs ? before.procs[k] : null;
        const hasDelta = Boolean(was && p.ticks >= was.ticks);
        const dTicks = hasDelta ? (p.ticks - was.ticks) : 0;
        const cpu1 = hasDelta ? (dtTotal > 0 ? (dTicks * cores * 100 / dtTotal) : (dTicks / 100 / safeSecs * 100)) : null;
        const cpuAll = hasDelta ? (dtTotal > 0 ? (dTicks * 100 / dtTotal) : (cpu1 / Math.max(1, cores))) : null;
        rows.push({ pid: p.pid, name: p.name, state: p.state, threads: p.threads, rssBytes: p.rssBytes, cpu1, cpuAll });
    }
    rows.sort((a, b) => {
        const ca = a.cpu1 === null ? -1 : a.cpu1;
        const cb = b.cpu1 === null ? -1 : b.cpu1;
        return (cb - ca) || (b.rssBytes - a.rssBytes);
    });
    const appsByUid = readAppNamesByUid(statePath);
    const lines = [];
    const loadLine = _readTextQuiet(path.join(root, 'loadavg')).trim();
    if (loadLine) lines.push('load ' + loadLine);
    const memLines = _readTextQuiet(path.join(root, 'meminfo')).split('\n');
    for (let i = 0; i < memLines.length; i++) {
        if (/^(Mem(Total|Free|Available)|Swap(Total|Free)):/.test(memLines[i])) lines.push(memLines[i].trim());
    }
    lines.push('');
    lines.push('CPU snapshot over ' + safeSecs.toFixed(1) + ' s interval (sync scans; ' + cores + ' cores; CPU1%=1-core top, ALL%=machine; page=4096B, fallback=100Hz, no cmdline)');
    lines.push([
        _padLeft('CPU1%', 6),
        _padLeft('ALL%', 6),
        _padLeft('RSS_M', 7),
        _padLeft('SWAP_M', 7),
        _padLeft('THR', 4),
        'S',
        _padLeft('UID', 6),
        _padLeft('PID', 6),
        'OWNER: COMM',
    ].join(' '));
    const limit = Math.min(rows.length, 200);
    for (let i = 0; i < limit; i++) {
        const r = rows[i];
        const info = readProcessOwner(root, r.pid, appsByUid);
        lines.push([
            _padLeft(r.cpu1 === null ? 'unk' : r.cpu1.toFixed(1), 6),
            _padLeft(r.cpuAll === null ? 'unk' : r.cpuAll.toFixed(1), 6),
            _padLeft((r.rssBytes / (1024 * 1024)).toFixed(1), 7),
            _padLeft(info.swapMB, 7),
            _padLeft(r.threads, 4),
            r.state,
            _padLeft(info.uid, 6),
            _padLeft(r.pid, 6),
            (info.owner || '-') + ': ' + r.name,
        ].join(' '));
    }
    return scrubText(lines.join('\n') + '\n');
}

function collectProcessesTextAsync(opts, cb) {
    const o = opts || {};
    const procDir = o.procDir || '/proc';
    const statePath = o.statePath || '/var/opt/mgu-deploy/state.json';
    const sampleMs = (typeof o.sampleMs === 'number' && o.sampleMs >= 0) ? Math.min(5000, o.sampleMs) : 1000;
    const t0 = process.hrtime();
    let cancelled = false;
    let timer = null;
    const cancel = () => {
        cancelled = true;
        if (timer) { clearTimeout(timer); timer = null; }
    };
    const before = sampleProcesses(procDir);
    if (before.error) {
        cb(formatProcessesText(null, before, 1, procDir, statePath));
        return cancel;
    }
    timer = setTimeout(() => {
        timer = null;
        if (cancelled) return;
        const dt = process.hrtime(t0);
        const secs = dt[0] + dt[1] / 1e9;
        const cur = sampleProcesses(procDir);
        if (cancelled) return;
        cb(formatProcessesText(before, cur, secs, procDir, statePath));
    }, sampleMs);
    return cancel;
}

function formatFontPathsResult(r) {
    if (!r || r.error || r.status !== 0) return formatProbeError('sh', r);
    const lines = String(r.stdout || '').split(/\r?\n/);
    const out = [];
    for (let i = 0; i < lines.length && out.length < 40; i++) {
        const line = lines[i].trim();
        if (/^\/(?:mnt\/dataro|opt\/hmi|usr\/share\/fonts)\/[A-Za-z0-9._\/-]+\.(?:ttf|ttc)$/i.test(line)) out.push(line);
    }
    return out.join('\n');
}

function probePmgSchemaIds(ifacesPath) {
    try {
        const p = ifacesPath || '/etc/oap/someip/someip-interfaces.json';
        if (!fs.existsSync(p)) return 'missing';
        const st = fs.statSync(p);
        if (_pmgSchemaCache && _pmgSchemaCache.path === p &&
            _pmgSchemaCache.mtimeMs === st.mtimeMs && _pmgSchemaCache.size === st.size) {
            return _pmgSchemaCache.value;
        }
        const all = JSON.parse(fs.readFileSync(p, 'utf8'));
        const ifaces = (all && all.interfaces) || {};
        const targets = [
            ['de.bmw.infotainment.navigation.projectedmodeguiding.ProjectedModeGuiding', 'ProjectedModeGuiding'],
            ['de.bmw.infotainment.navigation.guiding.Guidance', 'Guidance'],
        ];
        const numOrDash = (v) => (typeof v === 'number' && isFinite(v) && v === Math.floor(v) ? v : '-');
        const parts = [];
        for (let i = 0; i < targets.length; i++) {
            const full = targets[i][0];
            const label = targets[i][1];
            const def = ifaces[full];
            if (!def) continue;
            const f = def.fields && def.fields.currentLaneGuiding;
            const gId = numOrDash(f && f.getter ? f.getter.id : null);
            const sId = numOrDash(f && f.setter ? f.setter.id : null);
            const nId = numOrDash(f && f.notifier ? f.notifier.id : null);
            const inst = extractNumericInstances(all.instanceIDs && all.instanceIDs[full]);
            parts.push(label + ' svc=' + numOrDash(def.serviceId) + ' ver=' + formatSchemaVersion(def.version) +
                ' inst=[' + inst.join(',') + '] clg(g=' + gId + ',s=' + sId + ',n=' + nId + ')');
        }
        const val = parts.length ? parts.join(' ; ') : 'not_found';
        _pmgSchemaCache = { path: p, mtimeMs: st.mtimeMs, size: st.size, value: val };
        return val;
    } catch (e) {
        return 'err:' + (e && e.code ? e.code : 'parse');
    }
}

function probeCarplayLibs(procDir) {
    try {
        const root = procDir || '/proc';
        const ents = fs.readdirSync(root);
        let cpPid = '';
        for (let i = 0; i < ents.length; i++) {
            if (!/^\d+$/.test(ents[i])) continue;
            try {
                const comm = fs.readFileSync(path.join(root, ents[i], 'comm'), 'utf8').trim();
                if (/^carplay$/i.test(comm)) { cpPid = ents[i]; break; }
            } catch (e) { /* ignore */ }
        }
        if (!cpPid) return 'no_carplay_pid';
        const maps = fs.readFileSync(path.join(root, cpPid, 'maps'), 'utf8').split('\n');
        const seen = Object.create(null);
        const libs = [];
        for (let i = 0; i < maps.length && libs.length < 25; i++) {
            const m = /\/([^\/\s]+\.so(?:\.[0-9]+)*)\s*$/.exec(maps[i]);
            if (!m) continue;
            const bn = m[1];
            if (/(vsomeip|commonapi|someip|projected|nav|carplay|iap)/i.test(bn) && !seen[bn]) {
                seen[bn] = true;
                libs.push(bn);
            }
        }
        return 'pid=' + cpPid + ' libs=' + (libs.length ? libs.join(',') : 'none');
    } catch (e) {
        return 'err:' + (e && e.code ? e.code : 'read');
    }
}

function collectAndPack(opts) {
    const o = opts || {};
    const logsDir = o.logsDir || DEFAULT_LOGS_DIR;
    const shmDir = o.shmDir || DEFAULT_SHM_DIR;
    const tracePath = o.tracePath || '/tmp/cockpit-plus-trace.jsonl';
    const framesDir = o.framesDir || '/tmp/cockpit-plus-frames';
    const diagDir = o.diagDir || '/tmp/cockpit-plus-diag';

    let targetLogsDir = logsDir;
    try { mkdirp(targetLogsDir); } catch (e) { /* ignore */ }

    let free = checkFreeBytes(targetLogsDir);
    if (free !== null && free < MIN_FREE_BYTES) {
        const fallbackDir = path.join(os.tmpdir(), 'cockpit-logs');
        if (fallbackDir !== targetLogsDir) {
            try { mkdirp(fallbackDir); } catch (e) { /* ignore */ }
            const fbFree = checkFreeBytes(fallbackDir);
            if (fbFree === null || fbFree >= MIN_FREE_BYTES) {
                targetLogsDir = fallbackDir;
                free = fbFree;
            }
        }
        if (free !== null && free < MIN_FREE_BYTES) {
            return { error: 'no-space', saved: null, savedSize: 0, archiveDir: targetLogsDir };
        }
    }

    const nowMs = Date.now();
    const hasOffset = typeof o.clockOffsetMin === 'number' && isFinite(o.clockOffsetMin) &&
        o.clockOffsetMin >= -840 && o.clockOffsetMin <= 840;
    const d = hasOffset ? new Date(nowMs + Math.round(o.clockOffsetMin) * 60000) : new Date(nowMs);
    const pad = (n) => (n < 10 ? '0' + n : String(n));
    const yr = hasOffset ? d.getUTCFullYear() : d.getFullYear();
    const mo = (hasOffset ? d.getUTCMonth() : d.getMonth()) + 1;
    const da = hasOffset ? d.getUTCDate() : d.getDate();
    const hr = hasOffset ? d.getUTCHours() : d.getHours();
    const mi = hasOffset ? d.getUTCMinutes() : d.getMinutes();
    const se = hasOffset ? d.getUTCSeconds() : d.getSeconds();
    const stamp = yr + pad(mo) + pad(da) + '-' + pad(hr) + pad(mi) + pad(se);
    const localTime = yr + '-' + pad(mo) + '-' + pad(da) + ' ' + pad(hr) + ':' + pad(mi) + ':' + pad(se);
    const cleanVer = String(o.version || '').replace(/^v/i, '').replace(/[^0-9A-Za-z._-]/g, '').slice(0, 24);
    const verLabel = cleanVer ? ('v' + cleanVer) : '';
    const bundleName = 'cockpit-logs-' + stamp + (cleanVer ? ('-v' + cleanVer) : '');
    const archiveName = bundleName + '.tar.gz';
    const durationSec = Math.max(0, Math.min(1800, Math.round(Number(o.durationSec) || 0)));
    const stageRoot = path.join(o.stageRoot || os.tmpdir(), '.cockpit-log-stage-' + process.pid + '-' + Date.now());
    const stageDir = path.join(stageRoot, bundleName);

    try {
        mkdirp(path.join(stageDir, 'frames'));

        safeCopyScrubbed(tracePath, path.join(stageDir, 'trace.jsonl'));
        safeCopyScrubbed(tracePath + '.1', path.join(stageDir, 'trace.1.jsonl'));
        safeCopyScrubbed(path.join(diagDir, 'app_snapshot.json'), path.join(stageDir, 'app_snapshot.json'));
        safeCopyScrubbed(path.join(diagDir, 'id7_cockpit_plus.log'), path.join(stageDir, 'id7_cockpit_plus.log'));
        safeCopyScrubbed(path.join(diagDir, 'id7_cockpit_plus.log.1'), path.join(stageDir, 'id7_cockpit_plus.log.1'));
        safeCopyScrubbed(path.join(diagDir, 'app_settings.json'), path.join(stageDir, 'app_settings.json'));
        safeCopyScrubbed(path.join(diagDir, 'driver_profiles.json'), path.join(stageDir, 'driver_profiles.json'));
        safeCopyScrubbed(path.join(shmDir, 'state.json'), path.join(stageDir, 'cid_vision_state.json'));
        safeCopyScrubbed(path.join(shmDir, 'control.json'), path.join(stageDir, 'cid_vision_control.json'));
        const id = sessionId(framesDir);
        if (id) for (const name of ['lane_protocol.jsonl', 'lane_protocol.jsonl.1']) {
            try {
                const src = path.join(shmDir, name);
                const st = fs.lstatSync(src);
                if (!st.isFile() || st.size > 1024 * 1024) continue;
                const rows = fs.readFileSync(src, 'utf8').split('\n').filter(line =>
                    line.indexOf('"session":"' + id + '"') >= 0);
                if (rows.length) fs.writeFileSync(path.join(stageDir, name), scrubText(rows.join('\n')) + '\n');
            } catch (e) { /* optional lane recording */ }
        }
        safeCopyScrubbed(path.join(shmDir, 'oem_lane_status.json'), path.join(stageDir, 'oem_lane_status.json'));
        safeCopyScrubbed('/var/opt/cockpit-fullview/vision_config.json', path.join(stageDir, 'vision_config.json'));
        safeCopyScrubbed('/run/cluster-render/status.txt', path.join(stageDir, 'cluster_render_status.txt'));
        safeCopyScrubbed('/run/cluster-render/counters.txt', path.join(stageDir, 'cluster_render_counters.txt'));
        safeCopyScrubbed('/run/cluster-render/stages.txt', path.join(stageDir, 'cluster_render_stages.txt'));
        safeCopyScrubbed('/run/waze-on-cluster/status.json', path.join(stageDir, 'waze_on_cluster_status.json'));
        if (typeof o.processesText === 'string' && o.processesText.length > 0) {
            try { fs.writeFileSync(path.join(stageDir, 'processes.txt'), scrubText(o.processesText), 'utf8'); } catch (e) { /* ignore */ }
        }

        // App settings & profile (scrubbed)
        const appDataCandidates = ['/var/opt/id7_cockpit_plus', '/data/id7_cockpit_plus', '/var/opt/oap/apps/id7_cockpit_plus'];
        for (let i = 0; i < appDataCandidates.length; i++) {
            safeCopyScrubbed(path.join(appDataCandidates[i], 'settings.json'), path.join(stageDir, 'app_settings_' + i + '.json'));
            safeCopyScrubbed(path.join(appDataCandidates[i], 'driver_profiles.json'), path.join(stageDir, 'driver_profiles_' + i + '.json'));
            safeCopyScrubbed(path.join(appDataCandidates[i], 'layout.json'), path.join(stageDir, 'layout_' + i + '.json'));
        }

        safeCopyScrubbed('/var/opt/cockpit-fullview/fonts/stock_fonts_status.json', path.join(stageDir, 'stock_fonts_status.json'));
        // Visual thumbnails
        try {
            if (fs.existsSync(framesDir)) {
                const imgs = sessionImages(framesDir);
                for (let i = 0; i < imgs.length; i++) {
                    safeCopyBinary(path.join(framesDir, imgs[i]), path.join(stageDir, 'frames', imgs[i]), 512 * 1024);
                }
            }
        } catch (e) { /* ignore */ }
        // Pre-crash snapshot frames preserved ONLY for an interrupted session matching session_state.json
        try {
            const preCrashDir = path.join(diagDir, 'frames_pre_crash');
            const statePath = path.join(diagDir, 'session_state.json');
            let allowPreCrash = false;
            let expectedSid = '';
            if (fs.existsSync(statePath)) {
                const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
                const sr = st && st.stopReason ? String(st.stopReason) : '';
                const clean = sr === 'manual' || sr === 'ttl_30m' || sr === 'vehicle_sleep';
                if (st && (st.recovered === true || st.active === true || (sr && !clean))) {
                    expectedSid = /^[a-f0-9]{16}$/.test(String(st.preCrashSession || ''))
                        ? String(st.preCrashSession)
                        : (/^[a-f0-9]{16}$/.test(String(st.session || '')) ? String(st.session) : '');
                    allowPreCrash = Boolean(expectedSid);
                } else if (st && clean && /^[a-f0-9]{16}$/.test(String(st.exportPreCrashSession || ''))) {
                    // Allow exporting the just-ended recovered chain (e.g. main.js exportLogs auto stop('manual'));
                    // the next independent start() clears both frames_pre_crash/ and exportPreCrashSession.
                    expectedSid = String(st.exportPreCrashSession);
                    allowPreCrash = true;
                }
            }
            if (allowPreCrash && fs.existsSync(preCrashDir) && sessionId(preCrashDir) === expectedSid) {
                const pcImgs = sessionImages(preCrashDir).slice(-12);
                if (pcImgs.length) {
                    mkdirp(path.join(stageDir, 'frames_pre_crash'));
                    for (let i = 0; i < pcImgs.length; i++) {
                        safeCopyBinary(path.join(preCrashDir, pcImgs[i]), path.join(stageDir, 'frames_pre_crash', pcImgs[i]), 512 * 1024);
                    }
                }
            }
        } catch (e) { /* ignore */ }

        // C047 staged crash_breadcrumb.json (validated, bounded <= 64 KiB, regular non-symlink, safe dir/mode, session-matched)
        let stagedBreadcrumb = null;
        try {
            let expectedSession = '';
            try {
                const stPath = path.join(diagDir, 'session_state.json');
                const sr = readBoundedRegularFile(stPath, 8192, false);
                if (!sr.error && sr.buf && sr.buf.length) {
                    const stObj = JSON.parse(sr.buf.toString('utf8'));
                    if (stObj && /^[a-f0-9]{16}$/.test(String(stObj.session || ''))) expectedSession = String(stObj.session);
                }
            } catch (e2) { /* optional session match */ }
            const crumbSrc = path.join(diagDir, 'crash_breadcrumb.json');
            stagedBreadcrumb = sanitizeBreadcrumbFile(crumbSrc, { checkPerms: true, expectedSession });
            if (stagedBreadcrumb) {
                fs.writeFileSync(path.join(stageDir, 'crash_breadcrumb.json'), JSON.stringify(stagedBreadcrumb) + '\n', 'utf8');
            }
        } catch (e) { /* optional breadcrumb */ }

        // System info + journalctl logs (Linux MGU only) under a single monotonic deadline reserving time for tar.
        if (process.platform === 'linux') {
            const exportDeadlineMs = Date.now() + EXPORT_TOTAL_BUDGET_MS;
            const probeRemMs = () => exportDeadlineMs - EXPORT_TAR_RESERVE_MS - Date.now();
            const spawnProbe = (cmd, args, timeout) => {
                const rem = probeRemMs();
                if (rem < 250) return { error: new Error('budget_exceeded'), status: null, stdout: '' };
                return childProcess.spawnSync(cmd, args, {
                    encoding: 'utf8',
                    timeout: Math.min(timeout || 2000, rem),
                    maxBuffer: 4 * 1024 * 1024,
                });
            };
            const runCmdOut = (cmd, args, timeout) => {
                const r = spawnProbe(cmd, args, timeout);
                if (r.error || r.status !== 0) return formatProbeError(cmd, r);
                return String(r.stdout || '').trim();
            };
            try {
                const sysInfo = [
                    'date: ' + new Date().toISOString(),
                    'uptime: ' + formatUptimeResult(spawnProbe('uptime', [], 2000)),
                    'df: ' + formatDfResult(spawnProbe('df', ['-h', '/var/opt', '/tmp', '/dev/shm'], 2000)),
                    'units_enabled: ' + formatUnitStatesResult(spawnProbe('systemctl', ['is-enabled', 'cockpit-cid-vision.service', 'cockpit-lane-inject.service', 'cockpit-logs.socket'], 2000)),
                    'units_active: ' + formatUnitStatesResult(spawnProbe('systemctl', ['is-active', 'cockpit-cid-vision.service', 'cockpit-lane-inject.service', 'cockpit-logs.socket'], 2000)),
                    'carplay_procs: ' + formatProcLinesResult(spawnProbe('sh', ['-c', 'n=0; for p in /proc/[0-9]*/comm; do [ -r "$p" ] || continue; read -r comm < "$p" 2>/dev/null || continue; case "$comm" in *[Cc]ar[Pp]lay*|*[Ii][Aa][Pp]*|*[Pp]roj*|*[Gg]uid*|*[Oo][Aa][Pp]*|*[Dd][Ii][Oo]*|*[Aa]pple*|*[Cc]onn*|*[Hh][Mm][Ii]*|*[Nn]av*|*[Ww]aze*|*[Cc]luster*|*[Nn]ode*) pid=${p#/proc/}; pid=${pid%/comm}; printf "%s %s\\n" "$pid" "$comm"; n=$((n+1)); [ "$n" -ge 40 ] && break;; esac; done'], 2000)),
                    'carplay_unit: ' + formatUnitProbeResult(spawnProbe('systemctl', ['list-units', '--type=service', '--no-legend', '*carplay*', '*nav*'], 2000)),
                    'carplay_libs: ' + probeCarplayLibs('/proc'),
                    'pmg_schema_ids: ' + probePmgSchemaIds('/etc/oap/someip/someip-interfaces.json'),
                    'font_dirs: ' + formatFontPathsResult(spawnProbe('sh', ['-c', 'find /mnt/dataro /opt/hmi /usr/share/fonts -maxdepth 5 \\( -iname "*.ttf" -o -iname "*.ttc" \\) 2>/dev/null | head -n 40'], 2000)),
                ].join('\n\n');
                fs.writeFileSync(path.join(stageDir, 'system.txt'), scrubText(sysInfo), 'utf8');
            } catch (e) { /* ignore */ }

            try {
                const svcOut = runCmdOut('journalctl', [
                    '--since', '-45 minutes', '-r', '-n', '2000', '--no-pager',
                    '-u', 'cockpit-cid-vision',
                    '-u', 'cockpit-lane-inject',
                    '-u', 'cockpit-logs',
                    '-u', 'waze-on-cluster',
                    '-u', 'cluster-render',
                ], 4000);
                if (svcOut) {
                    fs.writeFileSync(path.join(stageDir, 'journal_services.txt'), scrubText(svcOut), 'utf8');
                }
            } catch (e) { /* ignore */ }
            try {
                const oa7cOut = runCmdOut('journalctl', ['--since', '-45 minutes', '-r', '-n', '800', '--no-pager', '-t', 'OA7C'], 3000);
                if (oa7cOut) {
                    fs.writeFileSync(path.join(stageDir, 'journal_OA7C.txt'), scrubText(oa7cOut), 'utf8');
                }
            } catch (e) { /* ignore */ }
            try {
                const fBudget = Math.max(0, Math.min(BOOT_FORENSICS_BUDGET_MS, probeRemMs()));
                const forensics = buildBootForensics({ breadcrumb: stagedBreadcrumb, budgetMs: fBudget });
                fs.writeFileSync(path.join(stageDir, 'boot_forensics.txt'), forensics, 'utf8');
            } catch (e) { /* optional forensics must never block export */ }
        }

        const outPath = path.join(targetLogsDir, archiveName);
        const partPath = path.join(targetLogsDir, '.' + archiveName + '.part');
        const tarRes = childProcess.spawnSync('tar', ['-czf', partPath, '-C', stageRoot, bundleName], { encoding: 'utf8', timeout: 15000 });
        if (tarRes.status !== 0 || !fs.existsSync(partPath)) {
            return { error: 'failed', saved: null, savedSize: 0, archiveDir: targetLogsDir };
        }
        fs.chmodSync(partPath, 0o644);
        fs.renameSync(partPath, outPath);
        const size = fs.statSync(outPath).size;
        const meta = readArchivesMeta(targetLogsDir);
        meta[archiveName] = { localTime, durationSec, version: verLabel, size };
        writeArchivesMeta(targetLogsDir, meta);
        pruneArchives(targetLogsDir, archiveName);
        return { error: null, saved: archiveName, savedSize: size, archiveDir: targetLogsDir, localTime, durationSec, version: verLabel };
    } catch (e) {
        return { error: 'failed', saved: null, savedSize: 0, archiveDir: targetLogsDir };
    } finally {
        rmDirSync(stageRoot);
    }
}

function escHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
}

function createLogExportServer(opts) {
    const o = opts || {};
    const logsDir = o.logsDir || DEFAULT_LOGS_DIR;
    const shmDir = o.shmDir || DEFAULT_SHM_DIR;
    const hs = detectHotspotInfo();
    const host = o.host || hs.ip;
    const iface = o.iface || hs.iface;
    const port = typeof o.port === 'number' ? o.port : DEFAULT_PORT;
    const token = o.token || crypto.randomBytes(12).toString('hex');
    const tokenBuf = Buffer.from(token, 'utf8');
    const manageFw = o.manageFirewall === true;
    const onStop = typeof o.onStop === 'function' ? o.onStop : null;
    const sockets = new Set();
    let stopped = false;
    let openedIface = '';

    function closeFw() {
        if (manageFw && openedIface) {
            const old = openedIface;
            openedIface = '';
            manageFirewall(port, false, old);
        }
    }

    function isAuthed(parsed) {
        const parts = String(parsed.pathname || '/').split('/').filter(Boolean);
        const seg = parts[0] || '';
        const qTok = parsed.query && parsed.query.t;
        const cand = seg.length === token.length ? seg : (typeof qTok === 'string' ? qTok : '');
        if (!cand) return false;
        const pBuf = Buffer.from(cand, 'utf8');
        if (pBuf.length !== tokenBuf.length) return false;
        return crypto.timingSafeEqual(pBuf, tokenBuf);
    }

    const server = http.createServer((req, res) => {
        const parsed = require('url').parse(req.url, true);
        if (!isAuthed(parsed)) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Not found');
            return;
        }
        const parts = String(parsed.pathname || '/').split('/').filter(Boolean);
        const sub = parts[0] === token ? parts.slice(1) : parts;

        if (req.method === 'GET' && sub.length === 0) {
            const list = listArchives(logsDir);
            let diagSummary = '';
            try {
                const vst = JSON.parse(fs.readFileSync(path.join(shmDir, 'state.json'), 'utf8'));
                diagSummary = 'CID视觉: ' + (vst.grabberAlive ? '正常' : '离线') +
                    ' | 帧数=' + (vst.frames || 0) +
                    ' | 应用=' + (vst.app || '?') +
                    ' | 方向=' + (vst.side || '?') +
                    (vst.lastError ? (' | 错误=' + vst.lastError) : '');
            } catch (e) { diagSummary = 'CID视觉状态未启动'; }

            let totalBytes = 0;
            for (let i = 0; i < list.length; i++) totalBytes += list[i].size || 0;
            const totalStr = totalBytes >= 1024 * 1024 ? ((totalBytes / (1024 * 1024)).toFixed(2) + ' MB') : (Math.round(totalBytes / 1024) + ' KB');
            const capMb = Math.round(TOTAL_MAX_BYTES / (1024 * 1024));
            const quotaInfo = '自动清理：车机最多保留最近 ' + MAX_ARCHIVES + ' 份日志，总空间以 ' + capMb + ' MB 为清理目标（当前已用 ' +
                list.length + ' / ' + MAX_ARCHIVES + ' 份，共 ' + totalStr + '，至少保留最新 1 份，超出自动清理旧归档）；共享页将在最近一次车机导出后约 15 分钟自动关闭（手机访问不续期）。';

            const rows = list.map((a) => {
                const szStr = a.size >= 1024 * 1024 ? ((a.size / (1024 * 1024)).toFixed(2) + ' MB') : (Math.max(1, Math.round(a.size / 1024)) + ' KB');
                const dur = a.durationSec || (o.recent && o.recent.name === a.name ? o.recent.seconds : 0);
                const durStr = formatDurationZh(dur);
                const metaParts = [];
                if (durStr) metaParts.push('录制 ' + durStr);
                if (a.version) metaParts.push(a.version);
                metaParts.push(szStr);
                const href = '/' + escHtml(token) + '/' + escHtml(a.name);
                return '<li><div class="info"><a href="' + href + '" download>' + escHtml(a.localTime || a.name) + '</a>' +
                    '<div class="sub">' + escHtml(a.name) + '</div>' +
                    '<div class="meta">' + escHtml(metaParts.join(' · ')) + '</div></div>' +
                    '<a class="dl" href="' + href + '" download>下载</a></li>';
            }).join('');
            const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
                '<meta name="viewport" content="width=device-width,initial-scale=1">' +
                '<title>Cockpit+ 诊断日志下载</title>' +
                '<style>body{margin:0;padding:18px;font:15px/1.5 -apple-system,sans-serif;background:#0b111b;color:#e6eef8}' +
                'h1{font-size:18px;color:#7cc4ff;margin:0 0 8px}.st{background:#111c2d;border:1px solid #243854;border-radius:8px;padding:10px;font-size:13px;margin-bottom:10px}' +
                '.note{background:#0e1a28;border:1px solid #1e354d;border-radius:8px;padding:10px 12px;font-size:12.5px;color:#9bb3cc;margin-bottom:14px;line-height:1.55}' +
                'ul{list-style:none;padding:0;margin:0}li{display:flex;justify-content:space-between;align-items:center;padding:12px 0;border-bottom:1px solid #1e2d42;gap:12px}' +
                '.info{min-width:0;flex:1}.sub{color:#788fa8;font-size:12px;word-break:break-all}.meta{color:#92a6be;font-size:12.5px;margin-top:2px}' +
                'a{color:#5cb3ff;text-decoration:none;font-weight:600}' +
                '.dl{display:inline-block;padding:7px 14px;border-radius:7px;background:#1b5fa8;border:1px solid #3c8be0;color:#fff;font-size:13.5px;font-weight:600;white-space:nowrap}' +
                'button{margin-top:16px;padding:10px 16px;border-radius:8px;border:1px solid #8c3434;background:#541e1e;color:#fff;font-size:14px}</style>' +
                '</head><body><h1>Cockpit+ 诊断日志导出</h1>' +
                '<div class="st">' + escHtml(diagSummary) + '</div>' +
                '<div class="note">' + escHtml(quotaInfo) + '</div>' +
                '<p><a href="">刷新列表 / Refresh</a> · 录制后请在车机上更新下载包</p>' +
                (rows ? '<ul>' + rows + '</ul>' : '<p>暂无可下载的日志归档</p>') +
                '<form method="POST" action="/' + escHtml(token) + '/stop"><button type="submit">下载完成，关闭共享</button></form>' +
                '</body></html>';
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(html);
            return;
        }

        if (req.method === 'POST' && sub[0] === 'stop') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<html><body style="background:#0b111b;color:#e6eef8;font-family:sans-serif;padding:24px"><h3>日志共享已关闭</h3></body></html>');
            setTimeout(() => stop(), 50);
            return;
        }

        if (req.method === 'GET' && sub.length === 1 && ARCHIVE_RE.test(sub[0])) {
            const fp = path.join(logsDir, sub[0]);
            if (fs.existsSync(fp)) {
                const st = fs.statSync(fp);
                res.writeHead(200, {
                    'Content-Type': 'application/gzip',
                    'Content-Length': st.size,
                    'Content-Disposition': 'attachment; filename="' + sub[0] + '"',
                    'Cache-Control': 'no-store',
                });
                fs.createReadStream(fp).pipe(res);
                return;
            }
        }

        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
    });

    server.on('connection', (s) => {
        sockets.add(s);
        s.on('close', () => sockets.delete(s));
    });

    function start(cb) {
        let cbDone = false;
        const done = (err, info) => {
            if (cbDone) return;
            cbDone = true;
            if (typeof cb === 'function') cb(err, info);
        };
        if (stopped) { done(new Error('stopped'), null); return; }
        if (!host) {
            stopped = true;
            done(Object.assign(new Error('NO_HOTSPOT'), { code: 'NO_HOTSPOT' }), null);
            return;
        }
        if (manageFw) {
            if (!manageFirewall(port, true, iface)) {
                stopped = true;
                done(Object.assign(new Error('firewall'), { code: 'FIREWALL' }), null);
                return;
            }
            openedIface = iface;
        }
        const listenHost = o.listenHost || host;
        let started = false;
        let retriedAny = false;
        server.on('error', (err) => {
            if (!started && !retriedAny && err && err.code === 'EADDRNOTAVAIL' && listenHost !== '0.0.0.0') {
                retriedAny = true;
                try { server.listen(port, '0.0.0.0'); } catch (e) {
                    closeFw();
                    stopped = true;
                    done(e, null);
                }
                return;
            }
            if (!started) {
                closeFw();
                stopped = true;
                done(err, null);
            }
        });
        server.listen(port, listenHost, () => {
            if (stopped) {
                closeFw();
                try { server.close(); } catch (e) { /* ignore */ }
                done(new Error('stopped'), null);
                return;
            }
            started = true;
            const addr = server.address();
            const actualPort = addr && addr.port ? addr.port : port;
            done(null, { url: 'http://' + host + ':' + actualPort + '/' + token + '/', port: actualPort, host, iface });
        });
    }

    function stop() {
        if (stopped) return;
        stopped = true;
        closeFw();
        for (const s of sockets) {
            try { s.destroy(); } catch (e) { /* ignore */ }
        }
        sockets.clear();
        try { server.close(); } catch (e) { /* ignore */ }
        if (onStop) onStop();
    }

    return { start, stop, url: () => 'http://' + host + ':' + port + '/' + token + '/' };
}

function runDaemon(opts) {
    const o = opts || {};
    const logsDir = o.logsDir || DEFAULT_LOGS_DIR;
    const shmDir = o.shmDir || DEFAULT_SHM_DIR;
    const diagDir = o.diagDir || '/tmp/cockpit-plus-diag';
    const framesDir = o.framesDir || '/tmp/cockpit-plus-frames';
    const tracePath = o.tracePath || '/tmp/cockpit-plus-trace.jsonl';
    const ttlMs = typeof o.ttlMs === 'number' ? o.ttlMs : TTL_MS;
    const manageFw = o.manageFirewall !== false;
    const httpHost = o.httpHost || undefined;
    const httpPort = typeof o.httpPort === 'number' ? o.httpPort : DEFAULT_PORT;
    const noProcessExit = o.noProcessExit === true;
    let web = null;
    const recent = {name:'', seconds:0};
    let calibration = null;
    function startCalibration(sock) {
        // Only this connection owns the session. Never accept paths, ports or
        // commands from the app and never broadcast the calibration token.
        const reply = data => { if (!sock.destroyed) sock.write(JSON.stringify(data) + '\n'); };
        if (calibration) { reply({ error: 'BUSY' }); return; }
        const hs = o.calibrationHost || detectHotspotInfo();
        if (!hs || !hs.ip || (manageFw && !FW_IFACE_RE.test(hs.iface))) {
            reply({ error: 'NO_HOTSPOT' }); return;
        }
        resetTimer();
        const srv = require('./cockpit_vision_web').createCalibrationServer({
            host: hs.ip, iface: hs.iface, port: o.calibrationPort === 0 ? 0 : 18777,
            manageFirewall: manageFw, ttlSec: 600, shmDir,
            onStop: () => {
                if (calibration === srv) calibration = null;
                if (!sock.destroyed) sock.end();
            },
        });
        calibration = srv;
        sock.once('close', () => srv.stop());
        srv.start((err, info) => {
            if (calibration !== srv) return;
            if (err) { reply({ error: err.code || 'LISTEN' }); srv.stop(); return; }
            reply({ ev: 'calibration', ip: info.host, port: info.port, token: info.token });
        });
    }
    let idleTimer = null;
    let activeUrl = null;
    let activeLogsDir = logsDir;
    let lastSaved = null;
    let lastSavedSize = 0;
    let lastLocalTime = '';
    let lastDurationSec = 0;
    let lastVersion = '';
    let lastErr = null;
    let expiresAt = 0;
    let shuttingDown = false;
    let exportBusy = false;
    let exportSeq = 0;
    let activeExportSeq = 0;
    let procSampleCancel = null;
    let pendingExportReq = null;
    const sampleProcessesFn = typeof o.sampleProcessesAsync === 'function'
        ? o.sampleProcessesAsync
        : (cb) => (process.platform === 'linux' ? collectProcessesTextAsync({ sampleMs: 1000 }, cb) : (cb(''), null));
    const packFn = typeof o.packFn === 'function' ? o.packFn : collectAndPack;
    const createExportServerFn = typeof o.createExportServerFn === 'function' ? o.createExportServerFn : createLogExportServer;
    const clients = new Set();

    function cancelPendingExport(clearQueued) {
        exportSeq++;
        activeExportSeq = exportSeq;
        if (procSampleCancel) {
            const c = procSampleCancel;
            procSampleCancel = null;
            try { c(); } catch (e) { /* ignore */ }
        }
        if (clearQueued) pendingExportReq = null;
        exportBusy = false;
    }

    function startExport(req) {
        const seq = ++exportSeq;
        activeExportSeq = seq;
        exportBusy = true;
        resetTimer();
        broadcastState(true, 'export_start');

        const isCurrent = () => !shuttingDown && seq === activeExportSeq;
        const finishCycle = (reason) => {
            if (!isCurrent()) return;
            exportBusy = false;
            const nextReq = pendingExportReq;
            pendingExportReq = null;
            broadcastState(Boolean(nextReq), reason || 'export_done');
            if (nextReq && !shuttingDown) {
                startExport(nextReq);
            }
        };

        const finishExport = (processesText) => {
            procSampleCancel = null;
            if (!isCurrent()) return;
            try {
                const pk = packFn({
                    logsDir, shmDir, diagDir, framesDir, tracePath,
                    clockOffsetMin: req.clockOffsetMin,
                    version: req.version,
                    durationSec: req.durationSec,
                    processesText,
                });
                if (!isCurrent()) return;
                if (pk.archiveDir) activeLogsDir = pk.archiveDir;
                lastErr = pk.error;
                lastSaved = pk.saved;
                lastLocalTime = pk.localTime || '';
                lastDurationSec = pk.durationSec || 0;
                lastVersion = pk.version || '';
                if (pk.saved) {
                    recent.name = pk.saved;
                    recent.seconds = lastDurationSec;
                }
                lastSavedSize = pk.savedSize;
                if (!web && !pk.error) {
                    const hs = o.exportHost || detectHotspotInfo();
                    const srvHost = httpHost || hs.ip;
                    const srvIface = o.exportIface || hs.iface;
                    const srv = createExportServerFn({
                        logsDir: activeLogsDir, recent,
                        shmDir,
                        host: srvHost,
                        listenHost: httpHost || srvHost,
                        iface: srvIface,
                        port: httpPort,
                        manageFirewall: manageFw,
                        onStop: () => {
                            if (web === srv) {
                                web = null;
                                activeUrl = null;
                                cancelPendingExport(true);
                                broadcastState(false, 'stopped');
                                if (!shuttingDown && !noProcessExit && !calibration) {
                                    shutdown();
                                }
                            }
                        },
                    });
                    web = srv;
                    srv.start((err, info) => {
                        if (!isCurrent() || web !== srv) {
                            try { srv.stop(); } catch (e) { /* ignore */ }
                            return;
                        }
                        if (err) {
                            lastErr = (err && err.code) ? String(err.code) : 'listen_error';
                            web = null;
                            activeUrl = null;
                            try { srv.stop(); } catch (e) { /* ignore */ }
                        } else if (info) {
                            activeUrl = info.url;
                        }
                        finishCycle('export_done');
                    });
                } else {
                    finishCycle('export_done');
                }
            } catch (err) {
                lastErr = (err && err.code) ? String(err.code) : 'export_error';
                if (web) {
                    const w = web;
                    web = null;
                    activeUrl = null;
                    try { w.stop(); } catch (e) { /* ignore */ }
                }
                finishCycle('export_done');
            }
        };

        try {
            const cancel = sampleProcessesFn(finishExport);
            if (isCurrent() && typeof cancel === 'function') procSampleCancel = cancel;
            else if (!isCurrent() && typeof cancel === 'function') cancel();
        } catch (err) {
            finishExport('');
        }
    }

    function resetTimer() {
        if (idleTimer) clearTimeout(idleTimer);
        expiresAt = Date.now() + ttlMs;
        idleTimer = setTimeout(() => shutdown(), ttlMs);
        if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref();
    }

    function buildStateMsg(saving, reason) {
        return JSON.stringify({
            ev: 'state',
            reason: reason || '',
            url: activeUrl,
            saving: Boolean(saving),
            error: lastErr,
            saved: lastSaved,
            savedSize: lastSavedSize,
            localTime: lastLocalTime,
            durationSec: lastDurationSec,
            version: lastVersion,
            archives: listArchives(activeLogsDir),
            expiresAt,
        }) + '\n';
    }

    function broadcastState(saving, reason) {
        const msg = buildStateMsg(saving, reason);
        for (const c of clients) {
            try { c.write(msg); } catch (e) { /* ignore */ }
        }
    }

    function shutdown() {
        if (shuttingDown) return;
        shuttingDown = true;
        cancelPendingExport(true);
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
        activeUrl = null;
        if (calibration) calibration.stop();
        if (web) { const w = web; web = null; w.stop(); }
        for (const c of clients) {
            try { c.end(); } catch (e) { /* ignore */ }
        }
        clients.clear();
        try { ipcServer.close(); } catch (e) { /* ignore */ }
        if (!noProcessExit) {
            setTimeout(() => process.exit(0), 80);
        }
    }

    const ipcServer = net.createServer((sock) => {
        clients.add(sock);
        let buf = '';
        sock.on('close', () => clients.delete(sock));
        sock.on('error', () => clients.delete(sock));
        sock.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            if (buf.length > 4096) { sock.destroy(); return; }
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!line) continue;
                try {
                    const req = JSON.parse(line);
                    if (req.cmd === 'calibrate') {
                        clients.delete(sock);
                        startCalibration(sock);
                    } else if (req.cmd === 'state') {
                        try { sock.write(buildStateMsg(exportBusy, 'state')); } catch (e) { /* ignore */ }
                    } else if (req.cmd === 'stop') {
                        cancelPendingExport(true);
                        if (web) { const w = web; web = null; w.stop(); }
                        activeUrl = null;
                        broadcastState(false, 'stopped');
                        if (!calibration) shutdown();
                    } else if (req.cmd === 'export') {
                        if (exportBusy) {
                            pendingExportReq = req;
                            broadcastState(true, 'export_busy');
                            continue;
                        }
                        startExport(req);
                    }
                } catch (e) { /* ignore malformed command */ }
            }
        });
        try { sock.write(buildStateMsg(exportBusy, 'connect')); } catch (e) { /* ignore */ }
    });

    resetTimer();
    if (process.env.LISTEN_FDS === '1' && !o.listenPath) {
        ipcServer.listen({ fd: 3 });
    } else {
        const sockPath = o.listenPath || '/run/cockpit-logs.sock';
        try { if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath); } catch (e) { /* ignore */ }
        ipcServer.listen(sockPath, () => {
            if (process.platform !== 'win32') {
                try { fs.chmodSync(sockPath, 0o666); } catch (e) { /* ignore */ }
            }
        });
    }
    if (!noProcessExit) {
        process.on('SIGTERM', shutdown);
        process.on('SIGINT', shutdown);
    }
    ipcServer.shutdownDaemon = shutdown;
    return ipcServer;
}

if (require.main === module) {
    if (process.argv[2] === '--cleanup-fw') {
        manageFirewall(DEFAULT_PORT, false, '');
        const calibWeb = require('./cockpit_vision_web');
        const knownIfaces = ['wlan_bridge', 'ap0', 'wlan0', 'uap0'];
        for (let i = 0; i < knownIfaces.length; i++) {
            calibWeb.manageFirewall(18777, false, knownIfaces[i]);
        }
        process.exit(0);
    } else {
        runDaemon();
    }
}

module.exports = {
    sessionImages,
    mkdirp,
    scrubText,
    detectHotspotInfo,
    buildNftInsertArgs,
    manageFirewall,
    probePmgSchemaIds,
    probeCarplayLibs,
    formatProbeError,
    formatUnitList,
    formatUnitProbeResult,
    formatUnitStatesResult,
    formatUptimeResult,
    formatDfResult,
    formatProcLinesResult,
    sampleProcesses,
    readAppNamesByUid,
    formatProcessesText,
    collectProcessesTextAsync,
    formatFontPathsResult,
    readProcTextSmall,
    sanitizeBreadcrumbFile,
    summarizeForensicKeywords,
    matchJournalBootIndex,
    buildBootForensics,
    collectAndPack,
    createLogExportServer,
    runDaemon,
    listArchives,
    pruneArchives,
    MAX_ARCHIVES,
    TOTAL_MAX_BYTES,
};
