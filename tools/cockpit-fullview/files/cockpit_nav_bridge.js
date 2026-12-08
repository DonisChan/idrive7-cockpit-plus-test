#!/usr/bin/env node
/*
 * cockpit_nav_bridge.js — Root CarPlay navigation telemetry bridge for Cockpit+
 * (Strict Node 8.16.2 / ES2017, zero external dependencies).
 *
 * Bridges turn-by-turn maneuver & ETA JSON from jailbroken iOS < 17.4 CarPlay
 * apps (e.g. Baidu Maps / AMap on iOS 16.5) over wlan_bridge (172.16.222.0/24)
 * into /dev/shm/cockpit-carplay-nav.json so unprivileged OAP apps (id7_cockpit_plus)
 * can render native cluster & HUD cards without network-namespace/UID routing errors.
 */
'use strict';

var fs = require('fs');
var dgram = require('dgram');
var http = require('http');
var cp = require('child_process');

var PORT = Number(process.env.COCKPIT_NAV_BRIDGE_PORT) || 39123;
var SHM_PATH = process.env.COCKPIT_NAV_SHM || '/dev/shm/cockpit-carplay-nav.json';
var FW_COMMENT = 'cockpit-nav-bridge';
var SUBNET_CIDR = '172.16.222.0/24';
var CARPLAY_UID = 13002;
var FW_CHECK_MS = 25000;
var HTTP_POLL_MS = 2000;

var INPUT_RULE = ['ip', 'saddr', SUBNET_CIDR, 'udp', 'dport', String(PORT), 'accept', 'comment', '"' + FW_COMMENT + '"'];
var OUTPUT_RULE = ['ip', 'daddr', SUBNET_CIDR, 'tcp', 'dport', String(PORT), 'accept', 'comment', '"' + FW_COMMENT + '"'];

function log(msg) {
  console.log('[cockpit-nav-bridge] ' + msg);
}

function safeUnlink(p) {
  try {
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch (e) { /* ignore */ }
}

function execNft(args, cb) {
  cp.execFile(process.env.WOC_NFT || 'nft', args, { timeout: 10000, maxBuffer: 2 << 20 }, function (err, out, stderr) {
    if (!err) {
      cb(null, String(out || ''));
      return;
    }
    var msg = String(stderr || '').trim() || err.message;
    var e = new Error('nft ' + args.join(' ') + ': ' + msg);
    e.absent = /No such file or directory|does not exist/i.test(msg);
    cb(e, '');
  });
}

function removeTaggedChainRules(chain, done) {
  execNft(['-a', 'list', 'chain', 'ip', 'filter', chain], function (err, out) {
    if (err) {
      done(err.absent ? null : err);
      return;
    }
    var handles = out.split('\n')
      .filter(function (l) { return l.indexOf('comment "' + FW_COMMENT + '"') >= 0; })
      .map(function (l) { var m = /# handle (\d+)\s*$/.exec(l); return m ? m[1] : null; })
      .filter(Boolean);
    var idx = 0;
    function next() {
      if (idx >= handles.length) {
        done(null);
        return;
      }
      var h = handles[idx++];
      execNft(['delete', 'rule', 'ip', 'filter', chain, 'handle', h], function () {
        next();
      });
    }
    next();
  });
}

function ensureChainRule(chain, ruleTokens, done) {
  execNft(['-a', 'list', 'chain', 'ip', 'filter', chain], function (err, out) {
    if (err) {
      done(err.absent ? null : err, 'absent');
      return;
    }
    var rules = out.split('\n').filter(function (l) {
      return /# handle \d+\s*$/.test(l) && !/^\s*(chain|table)\b/.test(l);
    });
    var mine = rules.filter(function (l) {
      return l.indexOf('comment "' + FW_COMMENT + '"') >= 0;
    });
    if (mine.length === 1 && rules[0] === mine[0]) {
      done(null, 'kept');
      return;
    }
    removeTaggedChainRules(chain, function () {
      execNft(['insert', 'rule', 'ip', 'filter', chain].concat(ruleTokens), function (insErr) {
        done(insErr || null, insErr ? 'error' : 'added');
      });
    });
  });
}

function ensureAllFirewallRules(cb) {
  ensureChainRule('input', INPUT_RULE, function () {
    ensureChainRule('output', OUTPUT_RULE, function () {
      if (cb) cb();
    });
  });
}

function closeAllFirewallRules(cb) {
  removeTaggedChainRules('input', function () {
    removeTaggedChainRules('output', function () {
      safeUnlink(SHM_PATH);
      safeUnlink(SHM_PATH + '.tmp');
      if (cb) cb();
    });
  });
}

/* Decode little-endian 8-hex-char IPv4 from /proc/net/tcp or IPv4-mapped /proc/net/tcp6 */
function decodeProcIpv4(hexAddr) {
  var h = String(hexAddr || '').split(':')[0].toUpperCase();
  var v4Hex = null;
  if (h.length === 8) {
    v4Hex = h;
  } else if (h.length === 32 && h.slice(0, 24) === '0000000000000000FFFF0000') {
    v4Hex = h.slice(24);
  }
  if (!v4Hex) return null;
  var b0 = parseInt(v4Hex.slice(6, 8), 16);
  var b1 = parseInt(v4Hex.slice(4, 6), 16);
  var b2 = parseInt(v4Hex.slice(2, 4), 16);
  var b3 = parseInt(v4Hex.slice(0, 2), 16);
  if (!isFinite(b0) || !isFinite(b1) || !isFinite(b2) || !isFinite(b3)) return null;
  return b0 + '.' + b1 + '.' + b2 + '.' + b3;
}

function findCarPlayPeerIps() {
  var found = [];
  var files = ['/proc/net/tcp', '/proc/net/tcp6'];
  for (var i = 0; i < files.length; i++) {
    var txt = '';
    try { txt = fs.readFileSync(files[i], 'utf8'); } catch (e) { continue; }
    var lines = txt.split('\n');
    for (var j = 1; j < lines.length; j++) {
      var f = lines[j].trim().split(/\s+/);
      if (f.length < 8 || f[3] !== '01') continue; // 01 = TCP_ESTABLISHED
      var ip = decodeProcIpv4(f[2]);
      if (!ip || ip === '172.16.222.97' || ip.indexOf('172.16.222.') !== 0) continue;
      var uid = Number(f[7]);
      if (uid === CARPLAY_UID) {
        if (found.indexOf(ip) < 0) found.unshift(ip);
      } else if (found.indexOf(ip) < 0) {
        found.push(ip);
      }
    }
  }
  return found;
}

function sanitizePayload(rawObj, via, peer) {
  if (!rawObj || typeof rawObj !== 'object' || typeof rawObj.active !== 'boolean') return null;
  var out = {
    v: Number(rawObj.v) || 2,
    active: Boolean(rawObj.active),
    rxWallMs: Date.now(),
    via: via || 'udp',
    peer: peer || ''
  };
  if (out.active) {
    out.kind = typeof rawObj.kind === 'string' ? rawObj.kind : 'turn';
    out.dir = typeof rawObj.dir === 'string' ? rawObj.dir : 'STRAIGHT_ON';
    out.road = typeof rawObj.road === 'string' ? rawObj.road.slice(0, 120) : '';
    if (typeof rawObj.exit === 'number' && isFinite(rawObj.exit) && rawObj.exit > 0) {
      out.exit = Math.round(rawObj.exit);
    }
    if (typeof rawObj.exitBadge === 'string' && rawObj.exitBadge) {
      out.exitBadge = rawObj.exitBadge.slice(0, 16);
    }
    if (typeof rawObj.turnMeters === 'number' && isFinite(rawObj.turnMeters) && rawObj.turnMeters >= 0) {
      out.turnMeters = Math.round(rawObj.turnMeters);
    }
    if (typeof rawObj.remainMeters === 'number' && isFinite(rawObj.remainMeters) && rawObj.remainMeters >= 0) {
      out.remainMeters = Math.round(rawObj.remainMeters);
    }
    if (typeof rawObj.remainSec === 'number' && isFinite(rawObj.remainSec) && rawObj.remainSec >= 0) {
      out.remainSec = Math.round(rawObj.remainSec);
    }
    if (typeof rawObj.etaHour === 'number' && isFinite(rawObj.etaHour) && rawObj.etaHour >= 0 && rawObj.etaHour <= 23 &&
        typeof rawObj.etaMin === 'number' && isFinite(rawObj.etaMin) && rawObj.etaMin >= 0 && rawObj.etaMin <= 59) {
      out.etaHour = Math.floor(rawObj.etaHour);
      out.etaMin = Math.floor(rawObj.etaMin);
    }
    if (rawObj.then && typeof rawObj.then === 'object') {
      out.then = {
        kind: typeof rawObj.then.kind === 'string' ? rawObj.then.kind : 'turn',
        dir: typeof rawObj.then.dir === 'string' ? rawObj.then.dir : 'STRAIGHT_ON',
        meters: typeof rawObj.then.meters === 'number' && isFinite(rawObj.then.meters) ? Math.round(rawObj.then.meters) : null
      };
    }
    if (Array.isArray(rawObj.lanes) && rawObj.lanes.length > 0 && rawObj.lanes.length <= 12) {
      out.lanes = rawObj.lanes;
    }
    if (typeof rawObj.iconPng === 'string' && rawObj.iconPng.length >= 24 && rawObj.iconPng.length <= 6000) {
      out.iconPng = rawObj.iconPng;
    }
    if (typeof rawObj.iconHash === 'string' && rawObj.iconHash.length > 0) {
      out.iconHash = rawObj.iconHash.slice(0, 32);
    }
    if (typeof rawObj.lanePng === 'string' && rawObj.lanePng.length >= 24 && rawObj.lanePng.length <= 10000) {
      out.lanePng = rawObj.lanePng;
      if (typeof rawObj.laneW === 'number' && isFinite(rawObj.laneW) && rawObj.laneW > 0) {
        out.laneW = Math.round(rawObj.laneW);
      }
      if (typeof rawObj.laneH === 'number' && isFinite(rawObj.laneH) && rawObj.laneH > 0) {
        out.laneH = Math.round(rawObj.laneH);
      }
    }
    if (typeof rawObj.laneHash === 'string' && rawObj.laneHash.length > 0) {
      out.laneHash = rawObj.laneHash.slice(0, 32);
    }
  }
  return out;
}

function runDaemon() {
  var lastSig = '';
  var lastWriteMs = 0;
  var lastUdpRxMs = 0;
  var httpBusy = false;
  var stopping = false;

  function commitPayload(clean) {
    if (!clean) return;
    var sig = JSON.stringify([
      clean.active, clean.kind, clean.dir, clean.road, clean.exit,
      clean.turnMeters, clean.remainMeters, clean.remainSec, clean.etaHour, clean.etaMin,
      clean.iconHash || '', clean.laneHash || ''
    ]);
    var now = Date.now();
    if (sig === lastSig && now - lastWriteMs < 800) return;
    lastSig = sig;
    lastWriteMs = now;
    var tmp = SHM_PATH + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(clean) + '\n', { mode: 0o644 });
      fs.chmodSync(tmp, 0o644);
      fs.renameSync(tmp, SHM_PATH);
    } catch (e) { /* ignore transient fs errors */ }
  }

  var sock = dgram.createSocket('udp4');
  sock.on('error', function (err) {
    log('UDP socket error: ' + err.message);
  });
  sock.on('message', function (msg, rinfo) {
    if (msg.length > 16384) return;
    var parsed = null;
    try { parsed = JSON.parse(msg.toString('utf8')); } catch (e) { return; }
    var clean = sanitizePayload(parsed, 'udp', rinfo && rinfo.address);
    if (clean) {
      lastUdpRxMs = Date.now();
      commitPayload(clean);
    }
  });
  sock.bind(PORT, '0.0.0.0', function () {
    log('listening UDP 0.0.0.0:' + PORT + ' -> ' + SHM_PATH);
  });

  ensureAllFirewallRules();
  var fwTimer = setInterval(function () {
    if (!stopping) ensureAllFirewallRules();
  }, FW_CHECK_MS);

  var httpTimer = setInterval(function () {
    if (stopping || httpBusy) return;
    if (Date.now() - lastUdpRxMs < 2500) return;
    var peers = findCarPlayPeerIps();
    if (!peers.length) return;
    var targetIp = peers[0];
    httpBusy = true;
    var req = http.get({
      host: targetIp,
      port: PORT,
      path: '/nav',
      timeout: 1200
    }, function (res) {
      var chunks = '';
      res.setEncoding('utf8');
      res.on('data', function (d) {
        if (chunks.length < 16384) chunks += d;
      });
      res.on('end', function () {
        httpBusy = false;
        if (res.statusCode !== 200) return;
        try {
          var parsed = JSON.parse(chunks);
          var clean = sanitizePayload(parsed, 'http', targetIp);
          if (clean) commitPayload(clean);
        } catch (e) { /* ignore */ }
      });
    });
    req.on('timeout', function () { req.abort(); httpBusy = false; });
    req.on('error', function () { httpBusy = false; });
  }, HTTP_POLL_MS);

  function shutdown() {
    if (stopping) return;
    stopping = true;
    clearInterval(fwTimer);
    clearInterval(httpTimer);
    try { sock.close(); } catch (e) { /* ignore */ }
    closeAllFirewallRules(function () {
      process.exit(0);
    });
  }

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) {
  var cmd = process.argv[2] || 'run';
  if (cmd === 'close') {
    closeAllFirewallRules(function () { process.exit(0); });
  } else {
    runDaemon();
  }
}

module.exports = {
  PORT: PORT,
  SHM_PATH: SHM_PATH,
  decodeProcIpv4: decodeProcIpv4,
  sanitizePayload: sanitizePayload
};
