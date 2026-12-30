'use strict';
// SPDX-License-Identifier: GPL-3.0-only

// All CPU percentages use the entire machine as 100%. Read only counters,
// never command lines. A new PID/start time always requires a fresh baseline.
const fs = require('fs');
function read(file) {
    try { return fs.readFileSync(file, 'utf8'); } catch (e) { return ''; }
}
function task(stat) {
    const end = stat.lastIndexOf(')');
    if (end < 0) return null;
    const f = stat.slice(end + 2).trim().split(/\s+/);
    const ticks = Number(f[11]) + Number(f[12]);
    if (!f[19] || !Number.isFinite(ticks)) return null;
    return { name: stat.slice(stat.indexOf('(') + 1, end), id: stat.split(' ')[0] + ':' + f[19], ticks };
}
function sample(prev, now, root) {
    const dir = root || '/proc';
    const stat = read(dir + '/stat');
    const cpu = /^cpu\s+([^\n]+)/.exec(stat);
    if (!cpu) return null;
    const counts = cpu[1].trim().split(/\s+/).slice(0, 8).map(Number);
    if (counts.length < 5 || !counts.every(Number.isFinite)) return null;
    const cores = (stat.match(/^cpu\d+\s/gm) || []).length;
    const next = { now, cores, total: counts.reduce((a,b) => a+b, 0), idle: counts[3], wait: counts[4], tasks: {} };
    const data = { cores, cpuBasis: 'machine', cpuPct: {}, intervalMs: prev ? now - prev.now : null };
    const mem = /^MemAvailable:\s+(\d+)/m.exec(read(dir + '/meminfo'));
    if (mem) data.availableMB = Math.round(Number(mem[1]) / 1024);
    const load = read(dir + '/loadavg').trim().split(/\s+/).slice(0,3).map(Number);
    if (load.length === 3 && load.every(Number.isFinite)) data.loadAvg = load;
    next.tasks.oap = task(read(dir + '/self/stat'));
    const names = { vision: 'cockpit-cid-vis', map: 'waze-on-cluster', render: 'cluster-render' };
    // The launcher execs cluster-render-idrive7. Linux comm is 15 bytes.
    const matches = (key, name) => name === names[key] || (key === 'render' && name === 'cluster-render-');
    // Reuse verified PIDs on normal ticks and rediscover only missing workers.
    let scan = !prev || now < prev.scan || now - prev.scan >= 30000;
    next.scan = scan ? now : prev.scan;
    for (const key of Object.keys(names)) {
        const old = prev && prev.tasks[key];
        if (!old) continue;
        const p = task(read(dir + '/' + old.id.split(':')[0] + '/stat'));
        if (p && matches(key, p.name)) next.tasks[key] = p;
        else scan = true;
    }
    if (scan && Object.keys(names).some(key => !next.tasks[key])) {
        next.scan = now;
        let ids = [];
        try { ids = fs.readdirSync(dir); } catch (e) { /* restricted proc */ }
        for (const id of ids) {
            if (!/^\d+$/.test(id)) continue;
            if (next.tasks.map && next.tasks.render && next.tasks.vision) break;
            const name = read(dir + '/' + id + '/comm').trim();
            for (const key of Object.keys(names)) {
                if (!matches(key, name)) continue;
                const p = task(read(dir + '/' + id + '/stat'));
                if (p && p.name === name) next.tasks[key] = p;
            }
        }
    }
    const dt = prev && next.total - prev.total;
    if (dt > 0 && prev.cores === cores && now > prev.now) {
        const pct = n => Math.round(n * 1000 / dt) / 10;
        const wait = next.wait - prev.wait, idle = next.idle - prev.idle;
        if (wait >= 0 && idle >= 0 && wait + idle <= dt) {
            data.busyPct = pct(dt - idle - wait);
            data.ioWaitPct = pct(wait);
        }
        for (const key of Object.keys(next.tasks)) {
            const p = next.tasks[key], old = prev.tasks[key];
            if (p && old && p.id === old.id && p.ticks >= old.ticks)
                data.cpuPct[key] = pct(p.ticks - old.ticks);
        }
    }
    return { next, data };
}
function resident(root) {
    const dir = root || '/proc';
    const s = read(dir + '/self/status');
    const result = {};
    s.replace(/^(VmHWM|VmRSS|VmSwap|RssAnon|RssFile|RssShmem):\s+(\d+) kB/gm, (line, k, v) => {
        result[k + 'MB'] = Math.round(Number(v) / 1024);
        return line;
    });
    return result;
}
function workerMem(tasks, root) {
    const dir = root || '/proc';
    const out = {};
    if (!tasks || typeof tasks !== 'object') return out;
    const keys = Object.keys(tasks);
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k === 'oap') continue;
        const old = tasks[k];
        if (!old || !old.id) continue;
        const pid = String(old.id).split(':')[0];
        if (!/^\d+$/.test(pid)) continue;
        const cur = task(read(dir + '/' + pid + '/stat'));
        if (!cur || cur.id !== old.id) continue;
        const st = read(dir + '/' + pid + '/status');
        if (!st) continue;
        const rec = {};
        st.replace(/^(VmRSS|VmSwap):\s+(\d+) kB/gm, (line, nm, v) => {
            rec[nm === 'VmRSS' ? 'rssMB' : 'swapMB'] = Math.round(Number(v) / 1024);
            return line;
        });
        if (rec.rssMB !== undefined || rec.swapMB !== undefined) out[k] = rec;
    }
    return out;
}
function readSelfMeta(root) {
    const dir = root || '/proc';
    const rawBoot = read(dir + '/sys/kernel/random/boot_id').trim().toLowerCase();
    const bootId = /^[0-9a-f-]{16,64}$/.test(rawBoot) ? rawBoot : 'unknown';
    const upRaw = read(dir + '/uptime').trim().split(/\s+/)[0];
    const upNum = Number(upRaw);
    const uptimeSec = (upRaw !== '' && Number.isFinite(upNum) && upNum >= 0) ? Math.round(upNum) : null;
    const selfTask = task(read(dir + '/self/stat'));
    const startTicks = selfTask && selfTask.id ? String(selfTask.id).split(':')[1] : 'unknown';
    return { bootId, uptimeSec, pid: process.pid, startTicks };
}
function parseSmapsRollup(text) {
    if (!text || typeof text !== 'string') return { status: 'unavailable' };
    const out = {};
    let hits = 0;
    text.replace(/^(Rss|Pss|Anonymous|Private_Dirty|Private_Clean|Swap):\s+(\d+) kB/gm, (line, k, v) => {
        out[k + 'MB'] = Math.round(Number(v) / 1024);
        hits++;
        return line;
    });
    if (!hits) return { status: 'unavailable' };
    out.status = 'ok';
    return out;
}
function readSmapsRollupAsync(cb, root) {
    if (typeof cb !== 'function') return;
    const dir = root || '/proc';
    const file = dir + '/self/smaps_rollup';
    try {
        fs.readFile(file, 'utf8', (err, text) => {
            if (err || !text) {
                cb({ status: 'unavailable' });
                return;
            }
            cb(parseSmapsRollup(text));
        });
    } catch (e) {
        cb({ status: 'unavailable' });
    }
}
function readMemAvailableMB(root) {
    const dir = root || '/proc';
    const mem = /^MemAvailable:\s+(\d+)/m.exec(read(dir + '/meminfo'));
    return mem ? Math.round(Number(mem[1]) / 1024) : null;
}
function _unescapeMount(s) {
    return String(s || '').replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
}
function _parseCgroupLimitMB(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    if (s === 'max') return 'unlimited';
    if (!/^\d+$/.test(s)) return null;
    // Handle cgroup v1 huge sentinel values safely in Node 8 without BigInt.
    if (s.length >= 16) return 'unlimited';
    const n = Number(s);
    if (!Number.isFinite(n) || n < 0 || n >= 1125899906842624) return 'unlimited';
    return Math.round(n / 1048576);
}
function _parseCgroupInt(raw) {
    const s = String(raw || '').trim();
    if (!/^\d+$/.test(s) || s.length >= 16) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
}
function readSelfCgroupMemory(root) {
    const dir = root || '/proc';
    const cgText = read(dir + '/self/cgroup');
    const mountText = read(dir + '/self/mountinfo');
    if (!cgText || !mountText) return { status: 'unavailable' };
    const cgLines = cgText.split(/\r?\n/);
    let v1Rel = '';
    let v2Rel = '';
    for (let i = 0; i < cgLines.length; i++) {
        const parts = cgLines[i].split(':');
        if (parts.length < 3) continue;
        const ctrls = parts[1];
        const rel = parts.slice(2).join(':').trim();
        if (!rel || rel.indexOf('..') >= 0) continue;
        if (ctrls === '') v2Rel = rel;
        else if (ctrls.split(',').indexOf('memory') >= 0) v1Rel = rel;
    }
    const mLines = mountText.split(/\r?\n/);
    const fsRootPrefix = root ? dir : '';
    const joinSafe = (mRoot, mp, rel) => {
        if (!mp || mp.indexOf('..') >= 0) return '';
        let r = rel || '/';
        const mr = mRoot || '/';
        // Strip bind-mount root prefix so nested mounts map to the real filesystem path.
        if (mr !== '/') {
            if (r === mr) r = '';
            else if (r.indexOf(mr + '/') === 0) r = r.slice(mr.length);
            else return '';
        }
        const cleanRel = (r === '/' ? '' : r.replace(/^\/+/, ''));
        const base = fsRootPrefix ? (fsRootPrefix + mp) : mp;
        if (!cleanRel) return base;
        return base.replace(/\/+$/, '') + '/' + cleanRel;
    };
    const v1Candidates = [];
    const v2Candidates = [];
    for (let i = 0; i < mLines.length; i++) {
        const ln = mLines[i];
        const sep = ln.indexOf(' - ');
        if (sep < 0) continue;
        const left = ln.slice(0, sep).split(' ');
        const right = ln.slice(sep + 3).split(' ');
        if (left.length < 5 || right.length < 3) continue;
        const mRoot = _unescapeMount(left[3]);
        const mp = _unescapeMount(left[4]);
        const fsType = right[0];
        const superOpts = right[2] || '';
        if (fsType === 'cgroup2') v2Candidates.push({ mRoot, mp });
        else if (fsType === 'cgroup' && superOpts.split(',').indexOf('memory') >= 0) v1Candidates.push({ mRoot, mp });
    }
    const pickBase = (cands, rel) => {
        // Prefer longest matching mountinfo root prefix for nested mounts.
        const sorted = cands.slice().sort((a, b) => b.mRoot.length - a.mRoot.length);
        for (let i = 0; i < sorted.length; i++) {
            const p = joinSafe(sorted[i].mRoot, sorted[i].mp, rel);
            if (p) return p;
        }
        return '';
    };
    if (v2Candidates.length && v2Rel) {
        const base = pickBase(v2Candidates, v2Rel);
        if (base) {
            const curRaw = read(base + '/memory.current').trim();
            const maxRaw = read(base + '/memory.max').trim();
            if (curRaw || maxRaw) {
                const curNum = _parseCgroupInt(curRaw);
                const evText = read(base + '/memory.events');
                const ev = {};
                evText.replace(/^(low|high|max|oom|oom_kill)\s+(\d+)/gm, (line, k, v) => {
                    const n = _parseCgroupInt(v);
                    if (n !== null) ev[k] = n;
                    return line;
                });
                return {
                    status: 'ok',
                    version: 2,
                    usageMB: curNum !== null ? Math.round(curNum / 1048576) : null,
                    limitMB: _parseCgroupLimitMB(maxRaw),
                    events: Object.keys(ev).length ? ev : undefined,
                };
            }
        }
    }
    if (v1Candidates.length && v1Rel) {
        const base = pickBase(v1Candidates, v1Rel);
        if (base) {
            const curRaw = read(base + '/memory.usage_in_bytes').trim();
            const limRaw = read(base + '/memory.limit_in_bytes').trim();
            if (curRaw || limRaw) {
                const curNum = _parseCgroupInt(curRaw);
                const failCnt = _parseCgroupInt(read(base + '/memory.failcnt').trim());
                const memswLim = _parseCgroupLimitMB(read(base + '/memory.memsw.limit_in_bytes').trim());
                return {
                    status: 'ok',
                    version: 1,
                    usageMB: curNum !== null ? Math.round(curNum / 1048576) : null,
                    limitMB: _parseCgroupLimitMB(limRaw),
                    failcnt: failCnt,
                    memswLimitMB: memswLim,
                };
            }
        }
    }
    return { status: 'unavailable' };
}
function sanitizeVmaLabel(rawPath) {
    const s = String(rawPath || '').trim();
    if (!s || s === '[anon]') return '[anon]';
    if (s === '[heap]' || s === '[stack]') return s;
    const base = s.split('/').pop();
    if (base && /^[A-Za-z0-9._+-]+\.so(?:\.[0-9]+)*$/.test(base)) return base;
    return '[file]';
}
function parseTopVmas(text, opts) {
    if (!text || typeof text !== 'string') return { status: 'unavailable' };
    const maxLines = (opts && opts.maxLines) || 4000;
    const lines = text.split('\n');
    const limit = Math.min(lines.length, maxLines);
    const entries = [];
    let cur = null;
    const flush = () => {
        if (!cur) return;
        const privKB = cur.privDirty + cur.privClean;
        const rankKB = privKB > 0 ? privKB : cur.anon;
        if (rankKB > 0 || cur.rss > 0) {
            entries.push({
                label: cur.label,
                rssMB: Math.round(cur.rss / 1024),
                privMB: Math.round(privKB / 1024),
                anonMB: Math.round(cur.anon / 1024),
                _rankKB: rankKB,
            });
        }
        cur = null;
    };
    for (let i = 0; i < limit; i++) {
        const ln = lines[i];
        if (!ln) continue;
        if (/^[0-9a-fA-F]+-[0-9a-fA-F]+\s/.test(ln)) {
            flush();
            const parts = ln.trim().split(/\s+/);
            const rawPath = parts.length >= 6 ? parts.slice(5).join(' ') : '';
            cur = { label: sanitizeVmaLabel(rawPath), rss: 0, privDirty: 0, privClean: 0, anon: 0 };
            continue;
        }
        if (!cur) continue;
        const m = /^(Rss|Private_Dirty|Private_Clean|Anonymous):\s+(\d+)\s+kB/.exec(ln);
        if (!m) continue;
        const kb = Number(m[2]) || 0;
        if (m[1] === 'Rss') cur.rss = kb;
        else if (m[1] === 'Private_Dirty') cur.privDirty = kb;
        else if (m[1] === 'Private_Clean') cur.privClean = kb;
        else if (m[1] === 'Anonymous') cur.anon = kb;
    }
    flush();
    if (!entries.length) return { status: 'unavailable' };
    entries.sort((a, b) => (b._rankKB - a._rankKB) || (b.rssMB - a.rssMB));
    const top = entries.slice(0, 3).map((e) => ({
        label: e.label,
        rssMB: e.rssMB,
        privMB: e.privMB,
        anonMB: e.anonMB,
    }));
    return { status: 'ok', top, truncated: lines.length > maxLines };
}
function readTopVmasAsync(cb, root, opts) {
    if (typeof cb !== 'function') return;
    const dir = root || '/proc';
    const file = dir + '/self/smaps';
    const maxBytes = (opts && opts.maxBytes) || 262144;
    const timeoutMs = (opts && opts.timeoutMs) || 500;
    let settled = false;
    let fd = null;
    let timer = null;
    const finish = (res) => {
        if (settled) return;
        settled = true;
        if (timer) { clearTimeout(timer); timer = null; }
        if (fd !== null) {
            const toClose = fd;
            fd = null;
            try { fs.close(toClose, () => {}); } catch (e) { /* ignore */ }
        }
        cb(res);
    };
    timer = setTimeout(() => finish({ status: 'unavailable' }), timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    try {
        fs.open(file, 'r', (openErr, openedFd) => {
            if (settled) {
                if (!openErr && openedFd !== undefined) { try { fs.close(openedFd, () => {}); } catch (e) {} }
                return;
            }
            if (openErr) { finish({ status: 'unavailable' }); return; }
            fd = openedFd;
            const chunks = [];
            let total = 0;
            const chunkBuf = Buffer.alloc(16384);
            const readNext = () => {
                if (settled || fd === null) return;
                const want = Math.min(chunkBuf.length, maxBytes - total);
                if (want <= 0) {
                    finish(parseTopVmas(Buffer.concat(chunks, total).toString('utf8'), opts));
                    return;
                }
                fs.read(fd, chunkBuf, 0, want, null, (rErr, bytesRead) => {
                    if (settled) return;
                    if (rErr) { finish({ status: 'unavailable' }); return; }
                    if (!bytesRead) {
                        finish(parseTopVmas(Buffer.concat(chunks, total).toString('utf8'), opts));
                        return;
                    }
                    chunks.push(Buffer.from(chunkBuf.slice(0, bytesRead)));
                    total += bytesRead;
                    if (total >= maxBytes) {
                        finish(parseTopVmas(Buffer.concat(chunks, total).toString('utf8'), opts));
                    } else {
                        setImmediate(readNext);
                    }
                });
            };
            readNext();
        });
    } catch (e) {
        finish({ status: 'unavailable' });
    }
}
module.exports = {
    sample,
    resident,
    workerMem,
    readMemAvailableMB,
    readSelfMeta,
    parseSmapsRollup,
    readSmapsRollupAsync,
    sanitizeVmaLabel,
    parseTopVmas,
    readTopVmasAsync,
    readSelfCgroupMemory,
};
