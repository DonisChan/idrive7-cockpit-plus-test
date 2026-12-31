'use strict';
/**
 * test/run_tests.js - Automated verification suite for idrive7-cluster-plus (Cluster+).
 */

const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const Module = require('module');
const net = require('net');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const APP_DIR = path.join(ROOT, 'apps', 'id7_cockpit_plus');
const VENDOR = path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps');
const KIT_RT = path.join(VENDOR, 'kit', 'runtime');
const VENDOR_FILES = {
    './cluster_render_client': path.join(VENDOR, 'apps', 'redline', 'cluster_render_client.js'),
    './redline_hud_nav': path.join(VENDOR, 'apps', 'redline', 'hud-nav.js'),
    './redline_nav': path.join(VENDOR, 'apps', 'redline', 'nav.js'),
    './jpeg_decoder': path.join(APP_DIR, 'jpeg_decoder.js'),
};

// Map ./kit/* and build-time vendor/npm modules just as kit/tools/build.py packages them
const origLoad = Module._load;
Module._load = function (req, parent, isMain) {
    if (req.startsWith('./kit/')) {
        return origLoad.call(this, path.join(KIT_RT, req.slice(6)), parent, isMain);
    }
    if (Object.prototype.hasOwnProperty.call(VENDOR_FILES, req)) {
        return origLoad.call(this, VENDOR_FILES[req], parent, isMain);
    }
    return origLoad.call(this, req, parent, isMain);
};

const visible = require(path.join(ROOT, 'shared', 'visible'));
const unitsMod = require(path.join(APP_DIR, 'units'));
const { EfficiencyTracker } = require(path.join(APP_DIR, 'efficiency'));
const { VehicleProfile, coldRevCeilingRpm, detectAnomaly } = require(path.join(APP_DIR, 'vehicle_profile'));
const {
    OverlayRenderer, inspectClusterSlotConfig, resolveCornerRightMode, formatLeadHeadwayParts, cabinHvacPalette, CLUSTER_LAYER_NAMES,
    RIGHT_WIDGET_BASE, SPEED_BASE, TURN_CARD_BASE, ETA_PILL_BASE,
} = require(path.join(APP_DIR, 'overlay_renderer'));
const { ClusterRender } = require(VENDOR_FILES['./cluster_render_client']);
const {
    LayoutStore, DEFAULT_LAYOUT, LOCKED_WIDGETS, mergeExternalLayout,
} = require(path.join(APP_DIR, 'layout_config'));
const {
    SignalHub, FastKw, LeadVehicleTracker, decodeStatusBattery2, decodeCabinTemp,
    createHvacState, feedHvacClimate2, feedHvacClimateMaster, resolveHvacMode,
    calcCarClockOffsetMin,
    computeFrictionBrake, computeChargingState, computeIceBatteryCharge, decodeIceStartReason,
    decodeDscPressure, decodeDscPedal, decodeDscRegen, flagActive,
} = require(path.join(APP_DIR, 'signals'));
const { NavTracker, parseHudStatusText, parseWazeHudShowing, decodeDestinationInfo } = require(path.join(APP_DIR, 'nav_tracker'));
const {
    NW: HUD_NAV_W, NH: HUD_NAV_H, ROAD_W: HUD_ROAD_W, ROAD_H: HUD_ROAD_H,
    drawHudNav, drawHudRoadBanner, hudNavKey, hudRoadKey,
} = require(path.join(APP_DIR, 'hud_nav_renderer'));
const { MediaTracker, parseHmiPlayerMetadata, paginateTitle } = require(path.join(APP_DIR, 'media_tracker'));
const { decodeCoverThumb, buildStockBackdrop } = require(path.join(APP_DIR, 'image_decode'));
const { Canvas } = require(path.join(KIT_RT, 'canvas'));
const { check: diagCheck } = require(path.join(KIT_RT, 'readonly-diag'));
const { headUnit } = require(path.join(VENDOR, 'kit', 'tools', 'hu-stub.js'));

let passed = 0;
async function test(name, fn) {
    await fn();
    passed++;
    console.log('PASS ' + name);
}

function stripCommentsAndStrings(src) {
    return src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '')
        .replace(/'([^'\\]|\\.)*'/g, "''")
        .replace(/"([^"\\]|\\.)*"/g, '""');
}

function inBox(x, y, box) {
    return x >= box[0] && x < box[2] && y >= box[1] && y < box[3];
}

(async () => {
    await test('BC image follows the latest page pixels on drain and reconnect', () => {
        const cr = new ClusterRender('bc-order'), sent = [];
        const ref = cr.image({ target:'panel', w:4, h:4, visible:false, showAfterPixels:true });
        cr.sock = { write(m) {
            const body = m.slice(5);
            sent.push(body[0] === 123 ? JSON.parse(body.toString()).visible : 'pixels-' + body[14]);
            return true;
        } };
        cr.ready = cr.connected = true;
        const page = n => { cr.pixels(ref, null, Buffer.alloc(64,n)); cr.set(ref,{visible:true}); };
        page(1);
        cr.set(ref,{visible:false});
        assert.deepStrictEqual(sent, ['pixels-1',1,0]);
        sent.length = 0;
        cr.blocked = true;
        page(2); page(3);
        assert.deepStrictEqual(sent, []);
        cr.blocked = false; cr._pump();
        assert.deepStrictEqual(sent, ['pixels-3',1]);
        sent.length = 0;
        cr._replay(false); cr._pump();
        assert.deepStrictEqual(sent, [0,'pixels-3',1]);
        sent.length = 0;
        cr.blocked = true; page(4); cr.set(ref,{visible:false});
        cr.blocked = false; cr._pump();
        assert.deepStrictEqual(sent, [0,'pixels-4']);
        cr.blocked = true; page(5); cr.drop(ref);
        cr.blocked = false; cr._pump();
        assert.strictEqual(sent.indexOf('pixels-5'), -1);
    });
    await test('Image packet framing, queued dirty rectangles and immutable writes', () => {
        const cr = new ClusterRender('image-test'), frames = [];
        const ref = cr.image({target:'panel',w:8,h:8});
        cr.sock = {write(buf) { frames.push(buf); return true; }};
        cr.ready = cr.connected = true;
        cr.pixels(ref,null,Buffer.alloc(256,7));
        cr.blocked = true;
        const rect = {x:1,y:1,w:2,h:2};
        cr.pixels(ref,[rect],Buffer.alloc(16,5));
        cr.pixels(ref,[{x:2,y:2,w:1,h:1}],Buffer.alloc(4,3));
        cr.blocked = false; cr._pump();
        assert(frames[0].slice(19).equals(Buffer.alloc(256,7)));
        const pkt = frames[1];
        assert.strictEqual(pkt.readUInt32LE(0),pkt.length-4);
        assert.strictEqual(pkt.readUInt32LE(5),ref);
        assert.strictEqual(pkt.readUInt16LE(17),2);
        assert(pkt.slice(35).equals(Buffer.concat([Buffer.alloc(12,5),Buffer.alloc(8,3)])));
        assert.strictEqual(cr.imageStats.bytes,frames[0].length+pkt.length);
        assert.strictEqual(cr.imageStats.partial,1);
    });
    /* 1. ES2017 / Node 8.16.2 Syntax & Font Charset Check */
    await test('Node 8.16.2 (ES2017) syntax & baked font ASCII+degree check', () => {
        const files = fs.readdirSync(APP_DIR).filter((f) => f.endsWith('.js'));
        assert(files.length >= 6);
        assert(!files.includes('shoulder_graphs.js'), 'shoulder_graphs.js must be retired');
        for (let i = 0; i < files.length; i++) {
            const p = path.join(APP_DIR, files[i]);
            const code = fs.readFileSync(p, 'utf8');
            new vm.Script(code, { filename: files[i] });
            const stripped = stripCommentsAndStrings(code);
            assert(!/\?\./.test(stripped), files[i] + ': forbidden optional chaining ?.');
            assert(!/\?\?/.test(stripped), files[i] + ': forbidden nullish coalescing ??');
            assert(!/Object\.fromEntries/.test(stripped), files[i] + ': forbidden Object.fromEntries');
            assert(!/\.flat\s*\(/.test(stripped), files[i] + ': forbidden Array.prototype.flat');
            const reText = /\.text\([^;\n]+\)/g;
            let m;
            while ((m = reText.exec(code)) !== null) {
                for (let j = 0; j < m[0].length; j++) {
                    const cp = m[0].codePointAt(j);
                    assert(cp <= 0x7e || cp === 0x00b0, files[i] + ' unsupported glyph codepoint in: ' + m[0]);
                }
            }
        }
        const toolDir = path.join(ROOT, 'tools', 'cockpit-fullview', 'files');
        const toolFiles = fs.readdirSync(toolDir).filter((f) => f.endsWith('.js'));
        for (let i = 0; i < toolFiles.length; i++) {
            const p = path.join(toolDir, toolFiles[i]);
            const code = fs.readFileSync(p, 'utf8');
            new vm.Script(code.replace(/^#![^\n]*\n/, '\n'), { filename: toolFiles[i] });
            const stripped = stripCommentsAndStrings(code);
            assert(!/\?\./.test(stripped), toolFiles[i] + ': forbidden optional chaining ?.');
            assert(!/\?\?/.test(stripped), toolFiles[i] + ': forbidden nullish coalescing ??');
            assert(!/Object\.fromEntries/.test(stripped), toolFiles[i] + ': forbidden Object.fromEntries');
            assert(!/\.flat\s*\(/.test(stripped), toolFiles[i] + ': forbidden Array.prototype.flat');
            assert(!/mkdirSync\s*\([^)]*recursive\s*:/.test(stripped), toolFiles[i] + ': forbidden Node 10+ mkdirSync({ recursive: true })');
            assert(!/\brmSync\s*\(/.test(stripped), toolFiles[i] + ': forbidden Node 14+ fs.rmSync');
        }
    });

    /* 2. ReadOnlyDiag Enforcement */
    await test('ReadOnlyDiag security audit (no raw diag import, write UDS blocked)', () => {
        const files = fs.readdirSync(APP_DIR).filter((f) => f.endsWith('.js'));
        for (let i = 0; i < files.length; i++) {
            const code = fs.readFileSync(path.join(APP_DIR, files[i]), 'utf8');
            assert(!/require\(['"]\.\/kit\/diag['"]\)/.test(code), files[i] + ' must not require raw ./kit/diag');
        }
        diagCheck(0x12, 0x22, [0xF4, 0x0C], false);
        diagCheck(0x12, 0x01, [0x5E], false);
        diagCheck(0x12, 0x09, [0x02], false);
        diagCheck(0xDF, 0x22, [0xF1, 0x50], true);
        [0x10, 0x11, 0x14, 0x27, 0x28, 0x2C, 0x2E, 0x2F, 0x31, 0x34, 0x3E, 0x85].forEach((sid) => {
            assert.throws(() => diagCheck(0x12, sid, [0x01], false), /not allowed/);
        });
        assert.throws(() => diagCheck(0xDF, 0x22, [0x56, 0x56], true), /22 F1 50/);
    });

    /* 3. Units Decoding, Auto Sync & Overrides */
    await test('Units decode BMW signals + support Auto/US/Metric/UK overrides', () => {
        const metricDet = unitsMod.decodeCarUnits({
            unitOfMeasurementTemperature: 1,
            unitOfMeasurementAirPressure: 1,
            unitOfMeasurementDistance: 1,
            unitOfMeasurementConsumptionFuel: 1,
            unitOfMeasurementConsumptionElectric: 'KWH_100KM',
        });
        const autoMetric = unitsMod.resolveUnits({ unitSystem: 'auto' }, metricDet);
        assert.strictEqual(autoMetric.tempUnit, 'C');
        assert.strictEqual(autoMetric.pressUnit, 'bar');
        assert.strictEqual(autoMetric.fuelEffUnit, 'l_100km');
        assert.strictEqual(autoMetric.evEffUnit, 'kwh_100km');

        const usOverride = unitsMod.resolveUnits({ unitSystem: 'us' }, metricDet);
        assert.strictEqual(usOverride.tempUnit, 'F');
        assert.strictEqual(usOverride.fuelEffUnit, 'mpg_us');
        assert.strictEqual(usOverride.evEffUnit, 'mi_kwh');
        assert.strictEqual(usOverride.pressUnit, 'psi');

        assert.strictEqual(unitsMod.formatEvEff(6.11, unitsMod.US_PRESET).value, '3.8');
        assert.strictEqual(unitsMod.formatEvEff(6.11, unitsMod.METRIC_PRESET).value, '16.4');
        assert.strictEqual(unitsMod.formatFuelEff(7.0, false, unitsMod.US_PRESET).value, '33.6');
        assert.strictEqual(unitsMod.formatFuelEff(7.0, true, unitsMod.US_PRESET).value, '99+');
        assert.strictEqual(unitsMod.formatFuelEff(7.0, true, unitsMod.METRIC_PRESET).value, '0.0');
        assert.strictEqual(unitsMod.formatTemp(23.5, unitsMod.US_PRESET).text, '74\u00B0F');
    });

    /* 4. Efficiency Raw Instantaneous (Shows '---' at 0 mph) & DFCO */
    await test('Efficiency reports raw instant mi/kWh when moving, returns null (---) at 0 mph & handles DFCO', () => {
        const eff = new EfficiencyTracker();
        let t = 100000;
        const cruising = eff.update({ speedKmh: 72, rpm: 0, engineOn: false, hvKw: 12.0 }, t + 1000);
        assert(Math.abs(cruising.evKmPerKwh - 6.0) < 0.05, 'expected 6.0 km/kWh, got ' + cruising.evKmPerKwh);

        const stopped = eff.update({ speedKmh: 0, rpm: 0, engineOn: false, hvKw: 1.6 }, t + 2000);
        assert.strictEqual(stopped.evKmPerKwh, null, 'stopped at 0 mph must return null so UI shows --- mi/kWh');

        const renderer = new OverlayRenderer({ allowPanel: true });
        const profile = { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null };
        renderer.render({
            telemetry: { speedKmh: 0, rpm: 0, hvKw: 1.6, soc: 68, battTempC: 23.5, stage: 'D', program: 'D', gear: 1 },
            units: unitsMod.US_PRESET,
            profile,
            efficiency: stopped,
        }, { enabled: true, gearDisplay: 'next_to_d' }, t + 2000);
        assert.strictEqual(renderer.lastSummary.hero.value, '---');
        assert.strictEqual(renderer.lastSummary.hero.unit, 'mi/kWh');
        assert.strictEqual(renderer.lastSummary.subText, '1.6 kW');
        assert.strictEqual(renderer.lastSummary.subBolt, false);

        const gasRes = eff.update({ speedKmh: 95, rpm: 1800, engineOn: true, dmeFuelLh: 0.0 }, t + 3000);
        assert.strictEqual(gasRes.isDfco, true);
    });

    /* 5. VehicleProfile Hysteresis, Cold Ceiling & Smart Alerts */
    await test('VehicleProfile auto PHEV/ICE detection, 1.5s hysteresis, cold ceiling & alerts', () => {
        const vp = new VehicleProfile();
        let t = 50000;
        let p = vp.evaluate({ speedKmh: 60, rpm: 0, hvKw: 14, soc: 70, oilTempC: 45 }, { vehicle: 'auto', coldOilC: 75 }, unitsMod.US_PRESET, t);
        assert.strictEqual(p.isEv, true);
        assert.strictEqual(p.mode, 'ev_drive');
        p = vp.evaluate({ speedKmh: 85, rpm: 2200, hvKw: 2, soc: 70, oilTempC: 48 }, { vehicle: 'auto', coldOilC: 75 }, unitsMod.US_PRESET, t + 500);
        assert.strictEqual(p.engineOn, true);
        assert.strictEqual(p.mode, 'gas_cold');
        assert.strictEqual(coldRevCeilingRpm(48, 75), 3900);
        p = vp.evaluate({ speedKmh: 80, rpm: 0, hvKw: 10, soc: 70, oilTempC: 48 }, { vehicle: 'auto', coldOilC: 75 }, unitsMod.US_PRESET, t + 1000);
        assert.strictEqual(p.engineOn, true);
        p = vp.evaluate({ speedKmh: 80, rpm: 0, hvKw: 10, soc: 70, oilTempC: 48 }, { vehicle: 'auto', coldOilC: 75 }, unitsMod.US_PRESET, t + 2600);
        assert.strictEqual(p.engineOn, false);
        assert.strictEqual(p.mode, 'ev_drive');

        const ast = { _v12LowSince: 0, _soc12LowSince: 0 };
        assert.strictEqual(detectAnomaly({ tpms: { FL: { pressureBar: 2.4, targetBar: 2.4 } }, gearboxOilC: 85, v12: 14.1, soc12: 84 }, unitsMod.US_PRESET, ast, 1000), null);
        const lowTire = detectAnomaly({ tpms: { FL: { pressureBar: 1.9, targetBar: 2.4 } } }, unitsMod.US_PRESET, ast, 2000);
        assert(lowTire && lowTire.id === 'tpms' && lowTire.label.indexOf('FL') === 0);
        const hotGbx = detectAnomaly({ gearboxOilC: 110 }, unitsMod.US_PRESET, ast, 3000);
        assert(hotGbx && hotGbx.id === 'gbox');
        assert.strictEqual(detectAnomaly({ soc12: 48 }, unitsMod.US_PRESET, ast, 3200), null);
        const lowSoc12 = detectAnomaly({ soc12: 48 }, unitsMod.US_PRESET, ast, 8500);
        assert(lowSoc12 && lowSoc12.id === 'soc12' && lowSoc12.severity === 'amber' && lowSoc12.label === '12V 48%');
        const critSoc12 = detectAnomaly({ soc12: 35 }, unitsMod.US_PRESET, ast, 9000);
        assert(critSoc12 && critSoc12.id === 'soc12' && critSoc12.severity === 'red');
        assert.strictEqual(detectAnomaly({ soc12: 82, v12: 11.9 }, unitsMod.US_PRESET, ast, 10000), null);
        const lowV12 = detectAnomaly({ soc12: 82, v12: 11.9 }, unitsMod.US_PRESET, ast, 16000);
        assert(lowV12 && lowV12.id === 'v12');
    });

    /* 6. Gear Digit Strictly Clear of KOMBI4 GEAR_WIN (1380..1460) & Baseline Aligned (664..698) */
    await test('Gear digit stays strictly clear of GEAR_WIN (x >= 1461), left of cabin_temp (1488..1539), and hides in S/M/P/R/N', () => {
        const r = new OverlayRenderer({ allowPanel: true });
        const modelBase = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 72, rpm: 0, hvKw: 14.2, soc: 68, soc12: 86, cabinTempC: 22.0, battTempC: 23.5, oilTempC: 48, coolantTempC: 73, stage: 'D', program: 'D', gear: 2 },
        };

        [-12, 0, 12].forEach((nudgeX) => {
            r.render(modelBase, { enabled: true, gearDisplay: 'next_to_d', clusterNudgeX: nudgeX }, 1000);
            assert.strictEqual(r.layers.gear_d.visible, true);
            const gd = r.layers.gear_d;
            assert(gd.rect.x >= 1461 && gd.rect.x <= 1464, 'gear_d layer rect must stay strictly clear of GEAR_WIN (1461..1464), got x=' + gd.rect.x);
            assert(r.layers.cabin_temp.rect.x >= gd.rect.x + gd.rect.w - 3 && r.layers.cabin_temp.rect.x + r.layers.cabin_temp.rect.w <= 1540,
                'cabin_temp must sit cleanly between gear_d and AMBIENT_TEMP (1540), got ' + JSON.stringify(r.layers.cabin_temp.rect));
            const gdd = gd.cv.d;
            let maxR = 0, maxG = 0, maxB = 0, minWx = 9999, minWy = 999, maxWy = 0;
            for (let py = 0; py < gd.rect.h; py++) {
                for (let px = 0; px < gd.rect.w; px++) {
                    const off = (py * gd.rect.w + px) * 4;
                    const a = gdd[off + 3];
                    if (a === 0) continue;
                    const rr = gdd[off], gg = gdd[off + 1], bb = gdd[off + 2];
                    if (a >= 80) assert(bb - rr <= 30, 'gear_d must stay white in EV mode');
                    if (rr > maxR) maxR = rr;
                    if (gg > maxG) maxG = gg;
                    if (bb > maxB) maxB = bb;
                    const wx = gd.rect.x + px, wy = gd.rect.y + py;
                    assert(wx >= 1461 && wx < 1490, 'gear_d pixel must stay clear of GEAR_WIN (<=1460) at wx=' + wx);
                    if (wx < minWx) minWx = wx;
                    if (wy < minWy) minWy = wy;
                    if (wy > maxWy) maxWy = wy;
                }
            }
            assert(maxR > 200 && maxG > 200 && maxB > 200, 'gear_d expected bright white text pixels');
            if (nudgeX <= 0) assert.strictEqual(minWx, 1461, 'gear_d first ink pixel must sit flush at x=1461 (right outside GEAR_WIN)');
            assert(minWy >= 660 && minWy <= 674, 'gear_d top should align with BMW D (~666), got minWy=' + minWy);
            assert(maxWy >= 690 && maxWy <= 700, 'gear_d bottom should align with BMW D (~696), got maxWy=' + maxWy);
        });

        modelBase.telemetry.program = 'S';
        r.render(modelBase, { enabled: true, gearDisplay: 'next_to_d' }, 1200);
        assert.strictEqual(r.layers.gear_d.visible, false);

        modelBase.telemetry.program = 'M';
        r.render(modelBase, { enabled: true, gearDisplay: 'next_to_d' }, 1400);
        assert.strictEqual(r.layers.gear_d.visible, false);

        modelBase.telemetry.program = 'D';
        ['P', 'R', 'N'].forEach((st) => {
            modelBase.telemetry.stage = st;
            r.render(modelBase, { enabled: true, gearDisplay: 'next_to_d', brakeIndicator: 'bar_num' }, 1600);
            assert.strictEqual(r.layers.gear_d.visible, false);
            assert.strictEqual(r.layers.brake_rail.visible, st !== 'P', 'brake_rail must hide in Park (P) and stay visible in ' + st);
        });

        // Stationary / charging state before EGS emits stage (stage=null, speed=0, gear=null) must also hide brake_rail
        modelBase.telemetry.stage = null;
        modelBase.telemetry.gear = null;
        modelBase.telemetry.speedKmh = 0;
        r.render(modelBase, { enabled: true, gearDisplay: 'next_to_d', brakeIndicator: 'bar_num' }, 1800);
        assert.strictEqual(r.layers.brake_rail.visible, false, 'brake_rail must hide when parked/charging with stage=null');

        // Stopped at traffic light in D (stage='D', speed=0) must keep brake_rail visible
        modelBase.telemetry.stage = 'D';
        modelBase.telemetry.gear = 1;
        modelBase.telemetry.speedKmh = 0;
        r.render(modelBase, { enabled: true, gearDisplay: 'next_to_d', brakeIndicator: 'bar_num' }, 1900);
        assert.strictEqual(r.layers.brake_rail.visible, true, 'brake_rail must remain visible when stopped in D');
    });

    /* 7. Pixel-Level Hardware Clearance Audit (5 Cluster Zones + 800x480 HUD) */
    await test('Pixel-level hardware clearance check against HOOD, GEAR_WIN, BLACK_BOX, telltales, sub-gauges & full album art', () => {
        const scenarios = [
            {
                name: 'EV drive D5 (idle dim brake rail + large OIL/CL + HV gauge SoC + 12V % + Cabin Temp)',
                profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
                telemetry: { speedKmh: 108, rpm: 0, hvKw: 14.2, soc: 72, soc12: 86, cabinTempC: 22.0, battTempC: 24, oilTempC: 48, coolantTempC: 73, stage: 'D', program: 'D', gear: 5, frictionG: 0, pureRegen: false },
                efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            },
            {
                name: 'EV pure regen D4 (100% SoC width check + dim brake rail)',
                profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_regen', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
                telemetry: { speedKmh: 54, rpm: 0, hvKw: -26, soc: 100, soc12: 100, cabinTempC: 20.0, battTempC: 3, oilTempC: 46, coolantTempC: 70, stage: 'D', program: 'D', gear: 4, frictionG: 0, pureRegen: true },
                efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            },
            {
                name: 'EV blended brake D3 + ABS (low SoC amber + active friction brake segments + g)',
                profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
                telemetry: { speedKmh: 36, rpm: 0, hvKw: -22, soc: 15, soc12: 49, cabinTempC: 24.5, battTempC: 42, oilTempC: 54, coolantTempC: 76, stage: 'D', program: 'D', gear: 3, frictionG: 0.42, pureRegen: false, absActive: true },
                efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            },
            {
                name: 'Gas cold D6 + TPMS alert (triple-digit °F OIL/CL + 12V %)',
                profile: { vehicleType: 'phev', engineOn: true, mode: 'gas_cold', isEv: false, isCold: true, coldCeilingRpm: 3800, alert: { id: 'tpms', severity: 'amber', label: 'FL 28psi' } },
                telemetry: { speedKmh: 98, rpm: 2400, soc: 8, soc12: 78, cabinTempC: -8.0, oilTempC: 98, coolantTempC: 96, battTempC: 25, boostBar: 0.4, stage: 'D', program: 'D', gear: 6, frictionG: 0.18, pureRegen: false },
                efficiency: { evKmPerKwh: 6.1, fuelLPer100km: 7.2, isDfco: false },
            },
        ];

        const keepoutBoxes = [
            ['LANE_CENTERING', visible.LANE_CENTERING],
            ['BRAKE_ABS_DSC', visible.BRAKE_ABS_DSC],
            ['AUTO_HOLD_PARK', visible.AUTO_HOLD_PARK],
            ['STEERING_FAULT', visible.STEERING_FAULT],
            ['MIDDLE_RIGHT_ICONS', visible.MIDDLE_RIGHT_ICONS],
            ['SPEED_NEEDLE_FAN', visible.SPEED_NEEDLE_FAN],
            ['MAIN_SPEED_DIGITS', visible.MAIN_SPEED_DIGITS],
            ['TRAFFIC_LIGHT_SIGN', visible.TRAFFIC_LIGHT_SIGN],
            ['CENTER_MAP', visible.CENTER_MAP],
            ['MEDIA_WIDGET', visible.MEDIA_WIDGET],
            ['BLACK_BOX', visible.BLACK_BOX],
            ['MASTER_WARN_TRIANGLE', visible.MASTER_WARN_TRIANGLE],
            ['POWER_PCT_LABEL', visible.POWER_PCT_LABEL],
            ['BOTTOM_BRACKET_LINE', visible.BOTTOM_BRACKET_LINE],
            ['FUEL_GAUGE_LOWER_LEFT', visible.FUEL_GAUGE_LOWER_LEFT],
            ['FUEL_RANGE_CLOCK', visible.FUEL_RANGE_CLOCK],
            ['BELT', visible.BELT],
            ['REAR_BELTS_AIRBAG', visible.REAR_BELTS_AIRBAG],
            ['DRIVE_MODE_STOCK_D', visible.DRIVE_MODE_STOCK_D],
            ['GEAR_WIN', visible.GEAR_WIN],
            ['AMBIENT_TEMP', visible.AMBIENT_TEMP],
            ['SOC_GAUGE_LOWER_RIGHT', visible.SOC_GAUGE_LOWER_RIGHT],
            ['EV_RANGE', visible.EV_RANGE],
        ];

        for (let si = 0; si < scenarios.length; si++) {
            const r = new OverlayRenderer({ allowPanel: true });
            r.render({
                units: unitsMod.US_PRESET,
                profile: scenarios[si].profile,
                telemetry: scenarios[si].telemetry,
                efficiency: scenarios[si].efficiency,
            }, {
                enabled: true, gearDisplay: 'next_to_d', brakeIndicator: 'bar_num',
                belowSpeedLine1: 'efficiency', belowSpeedLine2: 'power',
                hudLine1: 'efficiency_gear', hudLine2: 'power', hudLine3: 'brake',
            }, 3000);

            assert.strictEqual(r.lastSummary.cornerRightMode, 'soc12', 'corner_right must auto-select 12V % now that PHEV HV SoC overlays the HV battery gauge');
            assert.strictEqual(r.layers.hv_soc_gauge.visible, true, 'PHEV must display hv_soc_gauge over the bottom-right HV battery gauge');
            assert.strictEqual(r.layers.cabin_temp.visible, true, 'cabin_temp car-box badge must render left of ambient temp');
            // Verify cabin_temp clears every keepout box (GEAR_WIN, AMBIENT_TEMP, BOTTOM_BRACKET_LINE)
            const ctL = r.layers.cabin_temp;
            let ctPainted = 0;
            for (let py = 0; py < ctL.rect.h; py++) {
                const wy = ctL.rect.y + py;
                for (let px = 0; px < ctL.rect.w; px++) {
                    if (ctL.cv.d[(py * ctL.rect.w + px) * 4 + 3] === 0) continue;
                    ctPainted++;
                    const wx = ctL.rect.x + px;
                    for (let ki = 0; ki < keepoutBoxes.length; ki++) {
                        assert(!inBox(wx, wy, keepoutBoxes[ki][1]),
                            scenarios[si].name + ' cabin_temp hits ' + keepoutBoxes[ki][0] + ' at (' + wx + ',' + wy + ')');
                    }
                }
            }
            assert(ctPainted > 250, 'cabin_temp car-silhouette badge must paint frame + digits');
            assert.strictEqual(r.layers.below_speed.rect.x, 392, 'below_speed must sit shifted left at x=392 under main speed digits');
            assert.strictEqual(r.layers.below_speed.rect.y, 445, 'below_speed must sit shifted down at y=445 for balanced clearance under speed & above traffic light sign');
            assert.strictEqual(r.layers.corner_right.rect.y, 646, 'corner_right must sit shifted 3px down at y=646 away from battery icon');
            assert.strictEqual(CLUSTER_LAYER_NAMES.length, 5);
            CLUSTER_LAYER_NAMES.forEach((name) => {
                const l = r.layers[name];
                assert(l && l.visible, scenarios[si].name + ' missing ' + name);
                const { x: ox, y: oy, w, h } = l.rect;
                const d = l.cv.d;
                let paintedCount = 0;
                let topHalfPixels = 0;
                let bottomHalfPixels = 0;
                let maxTagBlueness = -1;
                for (let py = 0; py < h; py++) {
                    const wy = oy + py;
                    for (let px = 0; px < w; px++) {
                        const off = (py * w + px) * 4;
                        const a = d[off + 3];
                        if (a === 0) continue;
                        paintedCount++;
                        if (py < h / 2) topHalfPixels++; else bottomHalfPixels++;
                        if (name === 'corner_right' && py >= 33 && px < 38 && a > 180) {
                            const blueness = d[off + 2] - d[off];
                            if (blueness > maxTagBlueness) maxTagBlueness = blueness;
                        }
                        const wx = ox + px;
                        assert(wy > visible.hoodY(wx) + 4, scenarios[si].name + ' ' + name + ' pixel under HOOD at (' + wx + ',' + wy + ')');
                        for (let ki = 0; ki < keepoutBoxes.length; ki++) {
                            assert(!inBox(wx, wy, keepoutBoxes[ki][1]),
                                scenarios[si].name + ' ' + name + ' hits ' + keepoutBoxes[ki][0] + ' at (' + wx + ',' + wy + ')');
                        }
                    }
                }
                if (name === 'corner_right') {
                    assert(maxTagBlueness <= 22, 'corner_right SOC label must stay neutral gray matching battery icon (not blue), got B-R=' + maxTagBlueness);
                }
                assert(paintedCount > 30, scenarios[si].name + ' ' + name + ' expected painted pixels');
                if (name === 'corner_left') {
                    assert(topHalfPixels > 25 && bottomHalfPixels > 40,
                        scenarios[si].name + ' ' + name + ' must render large two-line readout');
                } else if (name === 'corner_right') {
                    assert.strictEqual(topHalfPixels, 0,
                        scenarios[si].name + ' corner_right must keep upper half (py<33, OEM cold label) 100% transparent');
                    assert(bottomHalfPixels > 50,
                        scenarios[si].name + ' corner_right must render horizontal single-row bottom readout');
                }
                if (name === 'brake_rail' && scenarios[si].telemetry.frictionG === 0) {
                    assert.strictEqual(topHalfPixels, 0, scenarios[si].name + ' idle brake_rail must omit text above segments');
                    assert(bottomHalfPixels >= 1000, scenarios[si].name + ' idle brake_rail must keep 20 dim segments visible');
                }
            });

            // Also verify active right-widget layer stays inside KOMBI4's right-wing pocket, clear of HOOD, CENTER_MAP, telltales & gauges
            const rwL = r.activeRightWidgetLayer();
            assert(rwL && rwL.visible, scenarios[si].name + ' expected active right-widget layer visible');
            const rwKeepouts = keepoutBoxes.filter((kb) => kb[0] !== 'MEDIA_WIDGET' && kb[0] !== 'BLACK_BOX');
            let rwPainted = 0;
            for (let py = 0; py < rwL.rect.h; py++) {
                const wy = rwL.rect.y + py;
                for (let px = 0; px < rwL.rect.w; px++) {
                    if (rwL.cv.d[(py * rwL.rect.w + px) * 4 + 3] === 0) continue;
                    rwPainted++;
                    const wx = rwL.rect.x + px;
                    assert(wy > visible.hoodY(wx) + 4, 'right_widget pixel under HOOD at (' + wx + ',' + wy + ')');
                    for (let ki = 0; ki < rwKeepouts.length; ki++) {
                        assert(!inBox(wx, wy, rwKeepouts[ki][1]),
                            'right_widget hits ' + rwKeepouts[ki][0] + ' at (' + wx + ',' + wy + ')');
                    }
                }
            }
            assert(rwPainted > 500, 'right_widget must paint rich content');

            const hudL = r.layers.hud_main;
            const win = visible.HUD_WINDOW;
            assert(hudL.rect.x >= win.x && hudL.rect.y >= win.y &&
                hudL.rect.x + hudL.rect.w <= win.x + win.w &&
                hudL.rect.y + hudL.rect.h <= win.y + win.h, 'hud_main outside HUD_WINDOW');
            assert(hudL.rect.x + hudL.rect.w <= visible.HUD_STOCK_NAV[0], 'hud_main hits HUD nav');
            assert(hudL.rect.y + hudL.rect.h <= visible.HUD_ACC_ASSIST[1], 'hud_main hits Assisted Driving / ACC display (y>=202)');
            assert(hudL.rect.y + hudL.rect.h <= visible.HUD_BMW[1], 'hud_main hits HUD_BMW speed/Sport rev band');
        }

        // Metric KOMBI4 cabin_temp non-overlapping placement check (+14.5°C spans 1495..1674 on real G20/G30 clusters)
        const rIce = new OverlayRenderer({ allowPanel: true });
        rIce.render({
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            telemetry: { speedKmh: 60, rpm: 1800, oilTempC: 92, coolantTempC: 90, cabinTempC: 22.0, stage: 'D', program: 'D', gear: 4, frictionG: 0 },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 7.5, isDfco: false },
        }, { enabled: true, gearDisplay: 'next_to_d' }, 3500);
        assert.strictEqual(rIce.layers.cabin_temp.rect.x, 1712, 'Metric ICE cabin_temp must sit right of stock +14.5C at x=1712');
        assert(rIce.layers.cabin_temp.rect.x >= 1678 && rIce.layers.cabin_temp.rect.x + rIce.layers.cabin_temp.rect.w <= 1810,
            'Metric ICE cabin_temp must clear both stock +14.5C (<=1674) and corner_right (>=1816)');

        const rPhevMetric = new OverlayRenderer({ allowPanel: true });
        rPhevMetric.render({
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            telemetry: { speedKmh: 60, rpm: 0, hvKw: 12, soc: 65, oilTempC: 50, coolantTempC: 72, cabinTempC: 22.0, stage: 'D', program: 'D', gear: 5, frictionG: 0 },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
        }, { enabled: true, gearDisplay: 'next_to_d' }, 3600);
        assert.strictEqual(rPhevMetric.layers.cabin_temp.rect.x, 1170, 'Metric PHEV cabin_temp must sit left of COMFORT at x=1170');
        assert(rPhevMetric.layers.cabin_temp.rect.x >= 1164 && rPhevMetric.layers.cabin_temp.rect.x + rPhevMetric.layers.cabin_temp.rect.w <= 1228,
            'Metric PHEV cabin_temp must clear ETA pill (<=1160) and DRIVE_MODE_STOCK_D (>=1230)');
    });

    /* 8. Friction Brake Physics, Lift-Throttle Regen Gate, Brake Hold & Corner-Right Mode */
    await test('Friction brake longitudinal force balance, lift-throttle regen gate, stationary hold & corner_right SoC %', () => {
        // BN2020 brake flag variants (German enum strings + resting numeric code)
        assert.strictEqual(flagActive('FAHRER_BREMST_NICHT'), false);
        assert.strictEqual(flagActive('FAHRER_BREMST'), true);
        assert.strictEqual(flagActive(1, 1), false, 'learned resting value 1 must map to false');
        assert.strictEqual(flagActive(2, 1), true, 'active value 2 must map to true');
        assert.strictEqual(flagActive(3, 1), null, '2-bit BN2020 invalid 3 must map to null');

        // Pure lift-off throttle regen (foot OFF brake pedal, even if UDS hvKw is temporarily null!) must NEVER light friction bar
        const liftOffNoUds = computeFrictionBrake({ speedKmh: 58, rpm: 0, gear: 5, hvKw: null, recupPct: 28, gLong: -0.14, pedalPct: 0, driverBraking: false, massKg: 2100 });
        assert.strictEqual(liftOffNoUds.frictionG, 0, 'lift-off throttle regen must never show friction brake');
        assert.strictEqual(liftOffNoUds.pureRegen, true);

        const pure = computeFrictionBrake({ speedKmh: 54, rpm: 0, gear: 4, hvKw: -26.0, gLong: -0.11, pedalPct: 0, driverBraking: true, massKg: 2100 });
        assert.strictEqual(pure.frictionG, 0);
        assert.strictEqual(pure.pureRegen, true);

        const blend = computeFrictionBrake({ speedKmh: 36, rpm: 0, gear: 3, hvKw: -22.0, gLong: -0.34, pedalPct: 0, driverBraking: true, massKg: 2100 });
        assert(blend.frictionG > 0.14 && blend.frictionG < 0.28, 'expected ~0.20g friction, got ' + blend.frictionG);
        assert(blend.frictionKw > 30);

        // Stationary brake hold (stopped at 0 mph in D with foot on brake): brakeHold=true, frictionG=0
        const holdStop = computeFrictionBrake({ speedKmh: 0, rpm: 0, gear: 1, hvKw: 0.8, gLong: 0.0, pedalPct: 0, driverBraking: true, massKg: 2100 });
        assert.strictEqual(holdStop.frictionG, 0);
        assert.strictEqual(holdStop.brakeHold, true);

        const r = new OverlayRenderer({ allowPanel: true });
        const model = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPerKwh: null, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 45, rpm: 0, hvKw: -20, soc: 65, battTempC: 24, oilTempC: 50, coolantTempC: 75, stage: 'D', program: 'D', gear: 4, frictionG: 0.22 },
        };
        r.render(model, { enabled: true, brakeIndicator: 'bar_num' }, 4000);
        const br = r.layers.brake_rail;
        assert.strictEqual(br.visible, true);
        assert.strictEqual(br.rect.y + 21, 630, 'brake_rail segments must sit lowered at world y=630..637');
        assert(br.rect.x + 294 <= 1576, 'brake_rail right edge must clear CHARGE needle arc');
        const rightOff = (24 * br.rect.w + (br.rect.w - 8)) * 4;
        const leftOff = (24 * br.rect.w + 10) * 4;
        assert(br.cv.d[rightOff] > 200 && br.cv.d[rightOff + 3] === 255, 'rightmost segment must light up first');
        assert(br.cv.d[leftOff] < 80 && br.cv.d[leftOff + 3] === 125, 'leftmost unlit segment must stay dim visible');

        r.render(model, { enabled: true, brakeIndicator: 'bar_only' }, 4100);
        let topPx = 0;
        for (let py = 0; py < 18; py++) {
            for (let px = 0; px < br.rect.w; px++) {
                if (br.cv.d[(py * br.rect.w + px) * 4 + 3] > 0) topPx++;
            }
        }
        assert.strictEqual(topPx, 0, 'bar_only must omit numeric g text');

        // Stationary brakeHold renders 1 lit segment and zero fake g text even in bar_num mode
        model.telemetry.speedKmh = 0;
        model.telemetry.frictionG = 0;
        model.telemetry.brakeHold = true;
        r.render(model, { enabled: true, brakeIndicator: 'bar_num' }, 4200);
        assert.strictEqual(r.lastSummary.brakeLit, 1);
        let holdTopPx = 0;
        for (let py = 0; py < 18; py++) {
            for (let px = 0; px < br.rect.w; px++) {
                if (br.cv.d[(py * br.rect.w + px) * 4 + 3] > 0) holdTopPx++;
            }
        }
        assert.strictEqual(holdTopPx, 0, 'stationary brakeHold must not show fake g text');

        assert.strictEqual(resolveCornerRightMode('auto', { vehicleType: 'phev' }, { soc12: 86, soc: 68 }, true), 'soc12');
        assert.strictEqual(resolveCornerRightMode('auto', { vehicleType: 'phev' }, { v12: 14.1, soc: 68 }, true), 'v12');
        assert.strictEqual(resolveCornerRightMode('auto', { vehicleType: 'phev' }, { soc: 68 }, false), 'soc');
        assert.strictEqual(resolveCornerRightMode('soc12', { vehicleType: 'ice' }, {}), 'soc12');
        assert.strictEqual(resolveCornerRightMode('soc', { vehicleType: 'phev' }, {}), 'soc');
        assert.strictEqual(resolveCornerRightMode('batt', { vehicleType: 'phev' }, {}), 'batt');
        assert.strictEqual(resolveCornerRightMode('auto', { vehicleType: 'ice' }, { iatC: 28 }), 'iat');
        assert.strictEqual(resolveCornerRightMode('auto', { vehicleType: 'ice' }, { soc12: 82, iatC: 28 }), 'soc12');
    });

    /* 9. Real DidReader + SignalHub UDS Byte-Frame + FastKw + Self-Healing SME Wake Test */
    await test('SignalHub + DidReader + FastKw decode UDS bytes, write eDrive wanted IPC & auto-recover from silent SME', async () => {
        // Verify FastKw RLS needle-to-kW interpolation bridges UDS gaps smoothly
        const fkw = new FastKw();
        fkw.needle(20, 0, 1000);
        fkw.reading(15.6, 1250);
        fkw.needle(0, 40, 1500);
        fkw.reading(-21.4, 1750);
        fkw.needle(10, 0, 2000);
        fkw.reading(8.1, 2250);
        fkw.needle(20, 0, 2600);
        const estKw = fkw.now(2700);
        assert(typeof estKw === 'number' && estKw > 12 && estKw < 19, 'FastKw expected ~15.6 kW, got ' + estKw);

        const tmpWanted = path.join(os.tmpdir(), 'edrive-wanted-' + process.pid + '.json');
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        let smeSilent = false;
        let wokeCount = 0;
        const fakeDiag = {
            available: true,
            busy: 0,
            stats: { sent: 0, replies: 0, missed: 0, blocked: 0 },
            silent: (ecu) => (ecu === 7 ? smeSilent : false),
            wake: (ecu) => { if (ecu === undefined || ecu === 7) { smeSilent = false; wokeCount++; } },
            cancel: () => {},
            async physical(ecu, sid, payload) {
                if (ecu === 7 && smeSilent) return null;
                fakeDiag.stats.sent++;
                fakeDiag.stats.replies++;
                if (sid === 0x22) {
                    const did = ((payload[0] << 8) | payload[1]).toString(16).toUpperCase().padStart(4, '0');
                    // SME 0x07: DDBC = 73.5% (735 = 0x02DF), DDB4 = 355.00V (35500 = 0x8AAC), DD69 = -40.00A (-4000 = 0xFFFFF060) => +14.20 kW
                    if (ecu === 7 && did === 'DDBC') return [0x62, 0xDD, 0xBC, 0x02, 0xDF];
                    if (ecu === 7 && did === 'DDB4') return [0x62, 0xDD, 0xB4, 0x8A, 0xAC];
                    if (ecu === 7 && did === 'DD69') return [0x62, 0xDD, 0x69, 0xFF, 0xFF, 0xF0, 0x60];
                    if (ecu === 7 && did === 'DDC0') return [0x62, 0xDD, 0xC0, 0x09, 0x60, 0x09, 0xC4, 0x09, 0x92]; // avg = 24.50C
                    if (ecu === 18 && did === 'F442') return [0x62, 0xF4, 0x42, 0x37, 0x14]; // 14.100V
                    if (ecu === 24 && did === '6000') return [0x62, 0x60, 0x00, 122]; // 82C
                    if (ecu === 18 && did === 'F40F') return [0x62, 0xF4, 0x0F, 68]; // 28C
                }
                return null;
            },
        };

        const ctxStub = {
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: appSpec,
            settings: { values: { demo: 'off', vehicle: 'auto' }, get: (k) => (k === 'demo' ? 'off' : (k === 'enabled' ? true : 'auto')) },
            signals: null,
        };
        const hub = new SignalHub(ctxStub, {
            diagLink: fakeDiag,
            ipcDir: path.join(os.tmpdir(), 'nonexistent-ipc-' + process.pid),
            edriveWantedPath: tmpWanted,
        });
        hub.start();
        await hub.pollNow();
        const snap = hub.snapshot(Date.now());

        // Simulate transient gateway contention muting SME, then verify pollNow() / wakeUds() un-silences SME
        smeSilent = true;
        await hub.pollNow();
        assert.strictEqual(smeSilent, false, 'pollNow/wakeUds must clear silent SME state');
        assert(wokeCount >= 2);
        const wantedJson = JSON.parse(fs.readFileSync(tmpWanted, 'utf8'));
        assert.strictEqual(wantedJson.power, true);
        assert.strictEqual(wantedJson.soc, true);

        hub.stop();
        try { fs.unlinkSync(tmpWanted); } catch (e) { /* ignore */ }

        assert.strictEqual(snap.demo, false);
        assert.strictEqual(snap.smeAnswered, true);
        assert(Math.abs(snap.soc - 73.5) < 0.05, 'expected UDS SoC 73.5%, got ' + snap.soc);
        assert(Math.abs(snap.hvKw - 14.2) < 0.05, 'expected UDS HV power +14.2 kW, got ' + snap.hvKw);
        assert(Math.abs(snap.battTempC - 24.5) < 0.05, 'expected UDS cellT avg 24.5C, got ' + snap.battTempC);
        assert(Math.abs(snap.v12 - 14.1) < 0.05, 'expected UDS 12V 14.1V, got ' + snap.v12);
        assert.strictEqual(snap.gearboxOilC, 82);
        assert.strictEqual(snap.iatC, 28);
    });

    /* 10. Live Binary Socket Protocol: Default 0x203 Active + Legacy 0x202 Power-Gauge Conflict Guard */
    await test('Live cluster-render socket protocol: default 0x203 works out-of-the-box & legacy 0x202 is blocked', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'status-ov-test-'));
        const confDir = path.join(tmpDir, 'conf');
        fs.mkdirSync(confDir);
        const wazeFile = path.join(tmpDir, 'waze-status.json');
        const sockPath = path.join(tmpDir, 'cr.sock');

        const recorded = { layers: [], frames: [], ops: [] };
        function attachServerWireHandler(sock) {
            let buf = Buffer.alloc(0);
            sock.on('data', (chunk) => {
                buf = Buffer.concat([buf, chunk]);
                while (buf.length >= 5) {
                    const len = buf.readUInt32LE(0);
                    if (buf.length < 4 + len) break;
                    const type = buf[4];
                    const body = buf.slice(5, 4 + len);
                    buf = buf.slice(4 + len);
                    if (type === 0x4a) {
                        const m = JSON.parse(body.toString('utf8'));
                        recorded.ops.push(m);
                        if (m.op === 'hello') {
                            const ev = Buffer.from(JSON.stringify({ ev: 'hello', backend: 'test', targets: 'hud panel map', proto: 1 }), 'utf8');
                            const msg = Buffer.alloc(5 + ev.length);
                            msg.writeUInt32LE(ev.length + 1, 0);
                            msg[4] = 0x4a;
                            ev.copy(msg, 5);
                            sock.write(msg);
                        } else if (m.op === 'layer') {
                            recorded.layers.push(m);
                        }
                    } else if (type === 0x46) {
                        recorded.frames.push({ ref: body.readUInt32LE(0), rects: body.readUInt16LE(12), bytes: body.length });
                    }
                }
            });
        }

        const server = net.createServer(attachServerWireHandler);
        const serverBound = await new Promise((resolve) => {
            server.once('error', () => resolve(false));
            server.listen(sockPath, () => resolve(true));
        });
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));

        const canConnectUnix = !serverBound ? false : await new Promise((resolve) => {
            const c = net.connect(sockPath, () => { c.destroy(); resolve(true); });
            c.on('error', () => resolve(false));
        });

        let CustomCR = ClusterRender;
        if (!canConnectUnix) {
            CustomCR = class InMemoryClusterRender extends ClusterRender {
                _open() {
                    if (this.closed || this.sock) return;
                    const clientEnd = new EventEmitter();
                    const serverEnd = new EventEmitter();
                    clientEnd.write = (buf) => { setImmediate(() => serverEnd.emit('data', Buffer.from(buf))); return true; };
                    serverEnd.write = (buf) => { setImmediate(() => clientEnd.emit('data', Buffer.from(buf))); return true; };
                    clientEnd.destroy = () => {
                        setImmediate(() => {
                            clientEnd.emit('close');
                            serverEnd.emit('close');
                        });
                    };
                    serverEnd.destroy = clientEnd.destroy;
                    attachServerWireHandler(serverEnd);
                    this.sock = clientEnd;
                    this.blocked = false;
                    this.connected = false;
                    this.inbuf = Buffer.alloc(0);
                    clientEnd.on('connect', () => {
                        this.connected = true;
                        this._send({ op: 'hello', app: this.app, proto: 1 });
                    });
                    clientEnd.on('data', (d) => { if (this.sock === clientEnd) this._data(d); });
                    clientEnd.on('close', () => { if (this.sock === clientEnd) { this.sock = null; this.ready = false; this.connected = false; } });
                    setImmediate(() => clientEnd.emit('connect'));
                }
            };
        }

        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'idle', target: 'map' }));
        const prevBench = process.env.CLUSTER_METRICS_BENCH;
        delete process.env.CLUSTER_METRICS_BENCH;

        const modelA = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 70, rpm: 0, hvKw: 14.2, soc: 68, battTempC: 23, stage: 'D', program: 'D', gear: 5, navRouteActive: false, navHasLanes: false },
        };

        // Phase A1: Default 'panel_only' activates all 5 outer zones + right_widget (6 panel layers) + 3-line HUD!
        assert.strictEqual(inspectClusterSlotConfig(confDir).safe, true);
        assert.strictEqual(inspectClusterSlotConfig(confDir).conflictSlot, false);
        const rDefault = new OverlayRenderer({ ClusterRender: CustomCR, socketPath: sockPath, confDir, wazeStatusPath: wazeFile, allowPanel: false });
        rDefault.connect();
        await wait(60);
        const fullCfg = {
            enabled: true, gearDisplay: 'next_to_d',
            belowSpeedLine1: 'efficiency', belowSpeedLine2: 'power',
            hudLine1: 'efficiency_gear', hudLine2: 'power', hudLine3: 'brake',
        };
        rDefault.render(modelA, fullCfg, 5000);
        await wait(60);

        assert.strictEqual(recorded.layers.filter((l) => l.target === 'panel' && (!l.kind || l.kind === 'image')).length, 7, 'when crHostMask is absent, fullview_dials falls back to native and activates 5 outer zones + hv_soc_gauge + right_widget (auto-hiding speed)');
        assert.strictEqual(recorded.layers.some((l) => l.target === 'panel' && l.kind === 'effect'), false, 'must never create blackening overlay effect layers');
        assert(rDefault.layerCount() <= 16);
        assert(rDefault.pixelBytesTotal() < 3.5 * 1024 * 1024);

        // On macOS, default 8KB Unix socket sendspace can trigger transient backpressure coalescing rw_trip on the first render burst
        if (rDefault._rwBlockedPending) {
            rDefault.render(modelA, fullCfg, 5060);
            await wait(60);
        }
        const firstFrames = recorded.frames.length;
        rDefault.render(modelA, fullCfg, 5250);
        await wait(40);
        assert.strictEqual(recorded.frames.length, firstFrames, 'identical render must send zero frames');

        modelA.telemetry.gear = 6;
        rDefault.render(modelA, fullCfg, 5500);
        await wait(40);
        assert.strictEqual(recorded.frames.length, firstFrames + 2);

        // Retired clusterSlotMode ('auto'/'map_only') always keeps full panel & right_widget enabled
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'showing', target: 'map' }));
        rDefault.render(modelA, Object.assign({}, fullCfg, { clusterSlotMode: 'map_only' }), 5800);
        await wait(30);
        assert.strictEqual(rDefault.lastSummary.clusterSlotMode, 'panel_only');
        assert.strictEqual(rDefault.lastSummary.panelAllowed, true, 'retired clusterSlotMode must keep full panel 0x203 active');
        assert.strictEqual(rDefault.layers.below_speed.visible, true);
        assert.strictEqual(rDefault.layers.corner_left.visible, true);
        assert.strictEqual(rDefault.layers.corner_right.visible, true);
        assert.strictEqual(Boolean(rDefault.activeRightWidgetLayer() && rDefault.activeRightWidgetLayer().visible), true);
        assert(!rDefault.layers.map_speed || !rDefault.layers.map_speed.visible);
        assert(!rDefault.layers.map_left || !rDefault.layers.map_left.visible);
        assert(!rDefault.layers.map_right || !rDefault.layers.map_right.visible);
        assert.strictEqual(rDefault.layers.corner_left.rect.x, 8, 'outer corner_left stays in original rim position');

        // Phase A3: HUD navigation auto-yield -> active route unmaps hud_main (0x323) so KOMBI4 restores BMW HUD directions (0x300)
        modelA.telemetry.navRouteActive = true;
        rDefault.render(modelA, Object.assign({}, fullCfg, { hudNavMode: 'yield_route' }), 6300);
        await wait(30);
        assert.strictEqual(rDefault.lastSummary.hudYieldedToNav, true);
        assert.strictEqual(rDefault.layers.hud_main.visible, false, 'HUD must yield 0x323 during active navigation route');
        rDefault.render(modelA, { enabled: true, hudNavMode: 'keep', hudLine1: 'efficiency', hudLine2: 'soc', hudLine3: 'temps' }, 6400);
        await wait(30);
        assert.strictEqual(rDefault.layers.hud_main.visible, true, 'hudNavMode=keep must keep HUD visible');
        modelA.telemetry.navRouteActive = false;
        rDefault.close();

        // Phase B: Legacy local.conf with panel_slot = 0x202 -> blocked to protect BMW Power Gauge & Media!
        recorded.layers.length = 0;
        recorded.frames.length = 0;
        fs.writeFileSync(path.join(confDir, 'cluster-render.local.conf'), 'panel_slot = 0x202\n');
        const stConflict = inspectClusterSlotConfig(confDir);
        assert.strictEqual(stConflict.safe, false);
        assert.strictEqual(stConflict.conflictSlot, true);

        const rConflict = new OverlayRenderer({ ClusterRender: CustomCR, socketPath: sockPath, confDir, wazeStatusPath: wazeFile, allowPanel: false });
        rConflict.connect();
        await wait(60);
        rConflict.render(modelA, Object.assign({}, fullCfg, { clusterSlotMode: 'panel_only' }), 7000);
        await wait(60);
        assert.strictEqual(recorded.layers.some((l) => l.target === 'panel'), false, 'must NOT map panel onto slot 0x202');
        assert.strictEqual(recorded.layers.some((l) => l.target === 'hud'), true);
        const mapLayer = recorded.layers.find((l) => l.target === 'map');
        assert(mapLayer && mapLayer.contend === 0);
        rConflict.close();

        if (prevBench !== undefined) process.env.CLUSTER_METRICS_BENCH = prevBench;
        if (serverBound) await new Promise((resolve) => server.close(resolve));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /* 11. End-to-End Built App Runtime in hu-stub.js (3-Tab Native Settings + Widget Checkboxes + DIAG) */
    await test('End-to-end built app runtime in hu-stub.js (3-tab General/Cluster/HUD + DIAG screen)', async () => {
        const stageDir = path.join(ROOT, 'dist', 'id7_cockpit_plus');
        if (!fs.existsSync(path.join(stageDir, 'source', 'package.json'))) {
            if (process.env.CI || process.env.REQUIRE_DIST === '1') {
                throw new Error('Missing built bundle dist/id7_cockpit_plus (run build.py --stub-sdk id7_cockpit_plus first)');
            }
            console.log('  SKIP built RHMI/hu-stub runtime verification (dist/id7_cockpit_plus not built locally without Python 3)');
            return;
        }
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-plus-hu-'));
        const dataDir = path.join(tmpDir, 'data');
        const ipcDir = path.join(tmpDir, 'ipc');
        fs.mkdirSync(dataDir, { recursive: true });
        fs.mkdirSync(ipcDir, { recursive: true });

        // Verify built uiDescription.json uses BMW's native full-width LT_State_Wide across all screens
        const uiXml = fs.readFileSync(path.join(stageDir, 'rhmiData', 'uiDescription', 'application.xml'), 'utf8');
        const wideMatches = uiXml.match(/widget="LT_State_Wide"/g) || [];
        assert(wideMatches.length >= 6, 'MAIN, GENERAL, CLUSTER, COCKPIT_NAV, HUD, and DIAG must all use native LT_State_Wide');
        assert(uiXml.indexOf('widget="LT_CheckBox_1Row"') >= 0, 'CLUSTER/GENERAL must include native BMW checkbox switches');
        const uiDesc = JSON.parse(fs.readFileSync(path.join(stageDir, 'rhmiData', 'uiDescription', 'uiDescription.json'), 'utf8'));
        assert(uiDesc.containers && Object.values(uiDesc.containers).some((c) => c.name === 'GENERAL'));
        assert(uiDesc.containers && Object.values(uiDesc.containers).some((c) => c.name === 'CLUSTER'));
        assert(uiDesc.containers && Object.values(uiDesc.containers).some((c) => c.name === 'COCKPIT_NAV'));
        assert(uiDesc.containers && Object.values(uiDesc.containers).some((c) => c.name === 'HUD'));
        const clusterCont = Object.values(uiDesc.containers).find((c) => c.name === 'CLUSTER');
        const arcThemeComp = Object.values(clusterCont.components).find((c) => c.name === 'SET_TRIPARCTHEME');
        const cidJuncComp = Object.values(clusterCont.components).find((c) => c.name === 'SET_CIDJUNCTIONCLUSTER');
        assert(arcThemeComp && arcThemeComp.type === 'dropDownMenu', 'CLUSTER must include SET_TRIPARCTHEME dropdown');
        assert(cidJuncComp && cidJuncComp.type === 'checkBox', 'CLUSTER must include SET_CIDJUNCTIONCLUSTER checkbox');
        assert(!Object.values(clusterCont.components).some((c) => c.name === 'WIDGET_CHARGING'), 'WIDGET_CHARGING read-only checkbox must be removed');

        const enStrings = fs.readFileSync(path.join(stageDir, 'rhmiData', 'strings', 'en_GB.json'), 'utf8');
        assert(enStrings.indexOf('github.com/') >= 0, 'Settings footer must link to GitHub repository');
        assert.strictEqual(enStrings.toLowerCase().indexOf('cauliflowermossgrape'), -1, 'No cauliflowermossgrape link in UI strings');

        const prevIpc = process.env.CLUSTER_INFO_DIR;
        const prevSock = process.env.COCKPIT_PLUS_SOCKET;
        const prevBench = process.env.COCKPIT_PLUS_BENCH;
        process.env.CLUSTER_INFO_DIR = ipcDir;
        process.env.COCKPIT_PLUS_SOCKET = path.join(tmpDir, 'unused.sock');
        process.env.COCKPIT_PLUS_BENCH = '1';

        const errors = [];
        const cellsUpdated = {};
        const log = { info: () => {}, warn: () => {}, error: (...a) => errors.push(a.join(' ')), debug: () => {} };
        const hu = headUnit(stageDir, { live: true, dataDir, log });
        const origCells = hu.ui.cells;
        hu.ui.cells = (name, row, obj) => {
            cellsUpdated[name] = obj;
            return origCells(name, row, obj);
        };

        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        try {
            hu.start();
            await wait(120);
            assert.strictEqual(errors.length, 0, 'startup must produce zero errors: ' + errors.join('; '));
            assert(cellsUpdated.STATUS_SUMMARY, 'STATUS_SUMMARY native row must populate on MAIN');
            assert(cellsUpdated.TAB_GENERAL && cellsUpdated.TAB_CLUSTER && cellsUpdated.TAB_HUD, 'MAIN 3 setting category tabs must populate');

            // Navigate across General, Cluster, and HUD screens and exercise switches/checkboxes/dropdowns
            hu.ui.comp('TAB_GENERAL').emit('action', {});
            await wait(20);
            assert(hu.stack.includes('GENERAL'), 'TAB_GENERAL must open GENERAL page');
            hu.ui.comp('SET_ENABLED').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('enabled'), false);
            hu.ui.comp('SET_ENABLED').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('enabled'), true);

            hu.ui.comp('TAB_GENERAL').emit('action', {});
            await wait(15);
            hu.ui.comp('SET_UILANGUAGE').emit('action', { row: 2 }); // 'zh-TW'
            await wait(15);
            assert.strictEqual(hu.settings.get('uiLanguage'), 'zh-TW');
            hu.ui.comp('SET_UILANGUAGE').emit('action', { row: 0 }); // 'auto'
            await wait(15);
            assert.strictEqual(hu.settings.get('uiLanguage'), 'auto');
            hu.ui.comp('TAB_CLUSTER').emit('action', {});
            await wait(20);
            assert(hu.stack.includes('CLUSTER'), 'TAB_CLUSTER must open CLUSTER page');
            assert(!Object.values(clusterCont.components).some((c) => c.name === 'SET_CLUSTERSLOTMODE'), 'clusterSlotMode must be removed from UI');
            assert(!Object.values(clusterCont.components).some((c) => c.name === 'SET_CLUSTERPROFILE'), 'clusterProfile must be removed from UI');
            hu.ui.comp('SET_CORNERRIGHTDISPLAY').emit('action', { row: 2 }); // 'batt'
            await wait(15);
            assert.strictEqual(hu.settings.get('cornerRightDisplay'), 'batt');
            hu.ui.comp('SET_CORNERRIGHTDISPLAY').emit('action', { row: 0 }); // 'auto' -> soc
            await wait(15);
            assert.strictEqual(hu.settings.get('cornerRightDisplay'), 'auto');
            hu.ui.comp('SET_WIDGETTRIP').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('widgetTrip'), false);
            hu.ui.comp('SET_WIDGETTRIP').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('widgetTrip'), true);
            hu.ui.comp('SET_WIDGETMEDIA').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('widgetMedia'), false);
            hu.ui.comp('SET_WIDGETMEDIA').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('widgetMedia'), true);

            // Interactive free-positioning studio (LAYOUT_POS) & zero duplicated setting keys across menus
            const seenMenuKeys = new Set();
            const rawAppSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
            (rawAppSpec.screens || []).forEach((sc) => {
                (sc.settings || []).forEach((ent) => {
                    if (typeof ent === 'string') {
                        assert(!seenMenuKeys.has(ent), 'Setting key duplicated across menus: ' + ent + ' (in ' + sc.name + ')');
                        seenMenuKeys.add(ent);
                    }
                });
            });
            hu.ui.comp('BTN_LAYOUT_POS').emit('action', {});
            await wait(20);
            assert(hu.stack.includes('LAYOUT_POS'), 'BTN_LAYOUT_POS must open LAYOUT_POS studio');
            hu.ui.comp('SET_POSSTEP').emit('action', { row: 0 }); // Fine 2 px
            await wait(15);
            hu.ui.comp('BTN_POS_RIGHT').emit('action', {});
            hu.ui.comp('BTN_POS_UP').emit('action', {});
            await wait(20);
            assert.strictEqual(hu.settings.get('turnCardNudgeX'), 2);
            assert.strictEqual(hu.settings.get('turnCardNudgeY'), 98);
            hu.ui.comp('SET_POSSTEP').emit('action', { row: 2 }); // Fast 30 px
            await wait(15);
            hu.ui.comp('BTN_POS_RIGHT').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('turnCardNudgeX'), 32);
            hu.ui.comp('BTN_POS_RESET_ONE').emit('action', {});
            await wait(15);
            assert.strictEqual(hu.settings.get('turnCardNudgeX'), 0);
            assert.strictEqual(hu.settings.get('turnCardNudgeY'), 100);
            hu.ui.comp('BTN_POS_TOP').emit('action', {});
            await wait(20);
            assert.strictEqual(hu.settings.get('turnCardNudgeY'), 0);
            hu.ui.comp('BTN_POS_CAMERA').emit('action', {});
            await wait(20);
            assert.strictEqual(hu.settings.get('turnCardNudgeY'), 100);
            hu.ui.comp('SET_POSSTEP').emit('action', { row: 1 }); // Standard 10 px
            await wait(15);

            hu.ui.comp('TAB_HUD').emit('action', {});
            await wait(20);
            assert(hu.stack.includes('HUD'), 'TAB_HUD must open HUD page');
            hu.ui.comp('SET_HUDNAVMODE').emit('action', { row: 1 }); // 'map_projection'
            await wait(15);
            assert.strictEqual(hu.settings.get('hudNavMode'), 'map_projection');
            hu.ui.comp('SET_HUDNAVMODE').emit('action', { row: 2 }); // 'yield_route'
            await wait(15);
            assert.strictEqual(hu.settings.get('hudNavMode'), 'yield_route');
            hu.ui.comp('SET_HUDNAVMODE').emit('action', { row: 0 }); // 'own_nav_minimap'
            await wait(15);
            assert.strictEqual(hu.settings.get('hudNavMode'), 'own_nav_minimap');
            hu.ui.comp('SET_HUDLINE3').emit('action', { row: 1 }); // 'soc'
            await wait(15);
            assert.strictEqual(hu.settings.get('hudLine3'), 'soc');

            // Open native DIAG screen via BTN_DIAG and verify all diagnostic rows populate including DIAG_HEADWAY & DIAG_CHARGING
            hu.ui.comp('BTN_DIAG').emit('action', {});
            await wait(80);
            assert(hu.stack.includes('DIAG'), 'BTN_DIAG must open native DIAG screen');
            ['DIAG_LOG_STATUS', 'DIAG_RENDER', 'DIAG_NAV', 'DIAG_HEADWAY', 'DIAG_MEDIA', 'DIAG_CHARGING', 'DIAG_BRAKE_ECU', 'DIAG_POWERTRAIN', 'DIAG_BATTERY', 'DIAG_TEMPS', 'DIAG_CHASSIS', 'DIAG_UDS'].forEach((k) => {
                assert(cellsUpdated[k] && cellsUpdated[k].Text2ndRow, 'DIAG must populate ' + k);
            });

            // Trigger on-demand UDS read button & debug log recording toggle
            hu.ui.comp('BTN_READ_NOW').emit('action', {});
            await wait(60);
            hu.ui.comp('BTN_REC_LOGS').emit('action', {});
            await wait(40);
            assert(cellsUpdated.DIAG_LOG_STATUS.Text2ndRow.indexOf('Recording') >= 0, 'BTN_REC_LOGS must start recording');
            hu.ui.comp('BTN_REC_LOGS').emit('action', {});
            await wait(40);
            assert(cellsUpdated.DIAG_LOG_STATUS.Text2ndRow.indexOf('Idle') >= 0, 'Second BTN_REC_LOGS click must stop recording');

            // Feed live SOME/IP + IPC data
            fs.writeFileSync(path.join(ipcDir, 'edrive.json'), JSON.stringify({
                t: Date.now(), app: 'edrive_test', power: { kw: 15.5, old: false }, values: { soc: { pct: 74 } },
            }));
            hu.feed('de.bmw.infotainment.vehicle.Vehicle2', 'statusCarSpeed2', { speedVehicleCentreOfGravity: Math.round(72 / 0.015625) });
            hu.feed('de.bmw.infotainment.vehicle.CDS', 'statusEngineSpeed2', { actualValueRPMEngineCrankshaft: 0 });
            hu.feed('de.bmw.infrastructure.VehicleInformation', 'statusGearboxDrive', { statusActualGearDrive: 'G5', statusActualStageDrive: 'D' });
            hu.feed('de.bmw.infotainment.vehicle.CDS', 'statusEngineTemperature', { temperatureEngineDrive: 74 + 48, temperatureEngineOilDrive: 52 + 48 });
            await wait(620);
            assert(cellsUpdated.DIAG_BATTERY.Text2ndRow.indexOf('74.0%') >= 0, 'DIAG_BATTERY must show live 74.0% SoC');
            assert.strictEqual(errors.length, 0, 'runtime interactions must produce zero errors: ' + errors.join('; '));
        } finally {
            if (hu.ctx && typeof hu.ctx.stop === 'function') hu.ctx.stop();
            if (prevIpc !== undefined) process.env.CLUSTER_INFO_DIR = prevIpc; else delete process.env.CLUSTER_INFO_DIR;
            if (prevSock !== undefined) process.env.COCKPIT_PLUS_SOCKET = prevSock; else delete process.env.COCKPIT_PLUS_SOCKET;
            if (prevBench !== undefined) process.env.COCKPIT_PLUS_BENCH = prevBench; else delete process.env.COCKPIT_PLUS_BENCH;
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    /* 12. SOME/IP Signal Flag Compatibility Audit */
    await test('SOME/IP signal flags match MGU /etc/oap/someip/someip-interfaces.json (no getter requested on event-only fields)', () => {
        const appJson = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const sigs = appJson.signals || {};
        const EVENT_ONLY = {
            'de.bmw.chassis.VehicleStabilizationManagement': ['StabilizationManagement'],
            'de.bmw.powertrain.AcceleratorPedal': ['AngleAcceleratorPedal'],
            'de.bmw.infotainment.vehicle.Vehicle2': ['highVoltageStorageInfoToExternal'],
            'de.bmw.infrastructure.VehicleInformation': ['statusGearboxDrive', 'DataPowerTrain2'],
            'de.bmw.infotainment.misc.MDrive': ['dataDisplayGearbox'],
            'de.bmw.infrastructure.analytics.BasicDataSet': ['basicDataSet'],
            'de.bmw.infrastructure.EnvironmentalInformation': ['ExteriorTemperature'],
            'de.bmw.infotainment.lsc.LSCDataSink': ['statusHighVoltageStorage'],
            'de.bmw.infrastructure.VehicleCondition': ['VehicleCondition'],
            'de.bmw.body.Light': ['IndicatorSteeringColumn', 'IndicatorSteeringColumnComplete', 'StatusFunctionsIndicators'],
            'de.bmw.dass.GapVehicleAhead': ['GapVehicleDrivingAhead', 'DataFrontVehicle', 'DataFrontVehicleExtended'],
        };
        Object.keys(EVENT_ONLY).forEach((iface) => {
            const group = sigs[iface] || {};
            EVENT_ONLY[iface].forEach((field) => {
                if (field in group) {
                    assert.strictEqual(group[field], 's', iface + '.' + field + ' has no getter on MGU and must be "s"');
                }
            });
        });

        // Verify ConsumptionHistory3 declares BMW's real field name "resetOption" and new v0.9.27 signal subscriptions match app.json
        const ch3Spec = sigs['de.bmw.infotainment.ConsumptionHistory3'] || {};
        assert.strictEqual(ch3Spec.resetOption, 'rs', 'ConsumptionHistory3 must declare resetOption (not preferredResetOption)');
        assert.strictEqual('preferredResetOption' in ch3Spec, false, 'ConsumptionHistory3 must not declare nonexistent preferredResetOption field');
        const EXPECTED_SUB_FIELDS = {
            'de.bmw.infrastructure.VehicleCondition': ['VehicleCondition', 'vehicleConditionNoCrc'],
            'de.bmw.infotainment.resetlogic.ResetLogic3': ['bcDataAll'],
            'de.bmw.infotainment.resetlogic.ResetLogic': ['bcDataAll', 'averageConsumption'],
            'de.bmw.infotainment.ConsumptionHistory3': ['resetOption'],
            'de.bmw.infotainment.KombiIF': ['statusConsumptionAverageElectricVehicle'],
            'de.bmw.infotainment.hmi.hmicontext.HMIContext': ['currentTimeZone', 'currentDisplayLanguage'],
        };
        const sigSrc = fs.readFileSync(path.join(APP_DIR, 'signals.js'), 'utf8');
        Object.keys(EXPECTED_SUB_FIELDS).forEach((iface) => {
            const spec = sigs[iface] || {};
            EXPECTED_SUB_FIELDS[iface].forEach((f) => {
                assert(f in spec, iface + '.' + f + ' must be declared in app.json.signals');
                assert(sigSrc.indexOf(f) >= 0, 'signals.js must reference subscribed field ' + iface + '.' + f);
            });
        });

        // When the local G30 master SOME/IP catalog dump is present (gitignored), audit every single
        // interface, instance, attribute (r/w/s), method, and broadcast in app.json against it!
        const g30CatPath = path.join(ROOT, 'design', 'resources', 'g30-someip-interfaces.json');
        if (fs.existsSync(g30CatPath)) {
            const rawLines = fs.readFileSync(g30CatPath, 'utf8').split(/\r?\n/);
            const jsonLine = rawLines.find((l) => l.trim().indexOf('{') === 0);
            const cat = JSON.parse(jsonLine);
            const ifaces = cat.interfaces || {};
            const instMap = cat.instanceIDs || {};
            Object.keys(sigs).forEach((iname) => {
                const inf = ifaces[iname];
                assert(inf, 'G30 catalog missing interface ' + iname);
                const spec = sigs[iname];
                const wantInst = spec._instances || '1';
                const availInsts = instMap[iname] || {};
                if (wantInst !== '*') {
                    assert(wantInst in availInsts, iname + ' instance "' + wantInst + '" missing in G30 catalog: ' + JSON.stringify(availInsts));
                }
                const catFields = inf.fields || {};
                const catMethods = inf.methods || {};
                const catEvents = inf.events || {};
                Object.keys(spec).forEach((k) => {
                    if (k === '_optional' || k === '_instances') return;
                    if (k === '_methods') {
                        spec._methods.forEach((m) => {
                            const md = catMethods[m];
                            assert(md && (md.id || md.methodId), iname + ' missing or zero-ID method ' + m);
                        });
                        return;
                    }
                    if (k === '_broadcasts') {
                        spec._broadcasts.forEach((b) => {
                            const ev = catEvents[b];
                            assert(ev && (ev.id || ev.eventId), iname + ' missing or zero-ID broadcast ' + b);
                        });
                        return;
                    }
                    const cf = catFields[k];
                    assert(cf, iname + ' missing field ' + k);
                    const flags = String(spec[k]);
                    // CRITICAL: MainApp's generateSomeipInterfaces treats { id: 0 } as NO getter/notifier/setter!
                    if (flags.indexOf('r') >= 0) {
                        assert(cf.getter && cf.getter.id, iname + '.' + k + ' requested "r" but getter.id is 0/missing on G30: ' + JSON.stringify(cf));
                    }
                    if (flags.indexOf('s') >= 0) {
                        assert(cf.notifier && cf.notifier.id, iname + '.' + k + ' requested "s" but notifier.id is 0/missing on G30: ' + JSON.stringify(cf));
                    }
                    if (flags.indexOf('w') >= 0) {
                        assert(cf.setter && cf.setter.id, iname + '.' + k + ' requested "w" but setter.id is 0/missing on G30: ' + JSON.stringify(cf));
                    }
                });
            });

            // Also audit the built source/manifest.json (with ${userId} -> 12252) exactly as MainApp's generateSomeipInterfaces does
            const builtManPath = path.join(ROOT, 'dist', 'id7_cockpit_plus', 'source', 'manifest.json');
            if (fs.existsSync(builtManPath)) {
                const rawMan = fs.readFileSync(builtManPath, 'utf8').split('${userId}').join('12252');
                const builtMan = JSON.parse(rawMan);
                ['proxies', 'services'].forEach((sec) => {
                    const map = builtMan[sec] || {};
                    Object.keys(map).forEach((iname) => {
                        const inf = ifaces[iname];
                        assert(inf, 'built manifest ' + sec + ' missing interface in G30 catalog: ' + iname);
                        const spec = map[iname];
                        if (spec === '*') return;
                        const insts = Array.isArray(spec.instances) ? spec.instances : (spec.instances ? [spec.instances] : []);
                        insts.forEach((inst) => {
                            if (inst === '*') return;
                            assert(instMap[iname] && (inst in instMap[iname]), 'built manifest bad instance ' + iname + '[' + inst + ']');
                        });
                        Object.keys(spec.attributes || {}).forEach((attr) => {
                            const f = inf.fields && inf.fields[attr];
                            assert(f, 'built manifest missing field ' + iname + '.' + attr);
                            const fl = String(spec.attributes[attr]);
                            if (fl.indexOf('r') >= 0) assert(f.getter && f.getter.id, 'built manifest zero/missing getter.id on ' + iname + '.' + attr);
                            if (fl.indexOf('s') >= 0) assert(f.notifier && f.notifier.id, 'built manifest zero/missing notifier.id on ' + iname + '.' + attr);
                            if (fl.indexOf('w') >= 0) assert(f.setter && f.setter.id, 'built manifest zero/missing setter.id on ' + iname + '.' + attr);
                        });
                    });
                });
            }
        }
    });

    /* 13. HUD Navigation Re-Renderer + Non-Distance Intersection Mini-Map Auto-Yield */
    await test('HUD navigation re-renderer draws maneuvers/lanes in HUD_WINDOW and yields ONLY on mini-map (never distance)', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-nav-test-'));
        const crFile = path.join(tmpDir, 'status.txt');
        const wazeFile = path.join(tmpDir, 'waze.json');
        fs.writeFileSync(crFile, 'slot 0x300 status 2: 0x1000210 class 0 map 1\n'); // standard arrow scene, NOT mini-map
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'idle', target: 'map' }));

        assert.strictEqual(parseHudStatusText('slot 0x300 status 2: 0x1000210 class 0 map 1\n').miniMapScene, false);
        // Critical real-car fix #1: cached unmapped `0x1000200 ... map 0` beside active arrow `0x1000210 ... map 1` must NEVER trigger yield!
        assert.strictEqual(parseHudStatusText('slot 0x300 status 2: 0x1000210 class 1024 map 1, 0x1000200 class 1024 map 0\n').miniMapScene, false,
            'unmapped map 0 0x1000200 row alongside active arrow must NOT false-trigger dcsm_0x1000200');
        assert.strictEqual(parseHudStatusText('slot 0x300 status 0: 0x1000211 class 1024 map 0, 0x1000200 class 1024 map 0\n').miniMapScene, false);
        assert.strictEqual(parseHudStatusText('slot 0x300 status 2: 0x1000200 class 0 map 1\n').miniMapScene, true);
        // While 0x323 is shown on KOMBI4, parked mini-map scene with `map 3` (parked/invisible) DOES trigger yield!
        assert.strictEqual(parseHudStatusText('slot 0x300 status 1: 0x01000200 class 0 map 3\nslot 0x323 status 2: 0x010004f9 class 1 map 1\n').miniMapScene, true,
            'parked map 3 mini-map scene behind 0x323 must yield immediately');
        assert.strictEqual(parseHudStatusText('slot 0x330 status 2: 0x01000201 class 0 map 3\n').miniMapScene, true);

        const popupTracker = new NavTracker({ crStatusPath: crFile, wazeStatusPath: wazeFile });
        const list = 'slot 0x322 status 2: 0x1000251 class 512 map 1';
        for (const [entry, expected] of [[list, '0x322'], [list.replace('322', '321'), '0x321'],
            [list.replace('map 1','map 0'), ''], [list.replace('map 1','map 3'), ''],
            [list.replace('1000251','1000210'), ''], [list.replace('322','323'), '']]) {
            assert.strictEqual(parseHudStatusText(entry).popupSlot, expected);
        }
        fs.writeFileSync(crFile, list);
        assert.strictEqual(popupTracker.snapshot(1000).popupSlot, '0x322');
        fs.writeFileSync(crFile, 'slot 0x300 status 2: 0x1000210 class 0 map 1\n');
        assert(popupTracker.snapshot(1300).popupSlot);
        assert(!popupTracker.snapshot(1800).popupSlot);

        // Verify startup order where conclusiveDart arrives before guidingProvider settles into 'BMW' preserves dart (no "waiting for turn")
        // AND passiveManeuver/nextIntersection decode cleanly, plus 5s noTurnFallback triggers if a BMW route truly lacks maneuver data!
        const ntBmw = new NavTracker({ crStatusPath: crFile, wazeStatusPath: wazeFile });
        ntBmw.feedField('guidance', 'guidanceState', 'ACTIVE', 1000);
        ntBmw.feedField('guidance', 'conclusiveDart', { maneuver: { intersection: { direction: 'SLIGHT_RIGHT', formattedDistance: { distance: '500', unit: 'FEET' } } } }, 1050);
        ntBmw.feedField('guidance', 'guidingProvider', 'CAR_PLAY', 1100);
        ntBmw.feedField('guidance', 'guidingProvider', 'NONE', 1150);
        const snapPreserved = ntBmw.snapshot(20000, 1200);
        assert(snapPreserved.show && snapPreserved.show.dir === 'SLIGHT_RIGHT', 'conclusiveDart must survive guidingProvider settling to BMW');

        const ntFallback = new NavTracker({ crStatusPath: crFile, wazeStatusPath: wazeFile });
        ntFallback.feedField('guidance', 'guidanceState', 'ACTIVE', 1000);
        ntFallback.feedField('guidance', 'guidingProvider', 'NONE', 1050);
        ntFallback.feedEvents({
            GuidanceEventListError: 'NO_ERROR',
            viewContent: [{ eventsInView: [{ passiveManeuver: { passiveManeuverType: 'JUNCTION', formattedDistance: { distance: '1.4', unit: 'MILE_US' }, description: { elements: [{ text: 'I-280 South' }] } } }] }],
        }, 1200, 1180);
        const snapPassive = ntFallback.snapshot(20000, 1250);
        assert(snapPassive.show && snapPassive.show.dir === 'STRAIGHT_ON' && snapPassive.show.road === 'South' &&
            Array.isArray(snapPassive.show.shields) && snapPassive.show.shields[0] &&
            snapPassive.show.shields[0].kind === 'interstate' && snapPassive.show.shields[0].num === '280',
            'passiveManeuver on highway must extract Interstate shield and draw straight guidance instead of waiting');

        // Empty route on BMW for >=5s triggers bmw_nav_fallback so stock HUD arrow takes over cleanly
        ntFallback.feedEvents({ GuidanceEventListError: 'NO_ERROR', viewContent: [{ eventsInView: [] }] }, 1500, 1480);
        assert.strictEqual(ntFallback.snapshot(25000, 7000).noTurnFallback, true, 'empty BMW turn list after 5s must trigger bmw_nav_fallback');
        assert.strictEqual(parseWazeHudShowing(JSON.stringify({ state: 'showing', target: 'hud' })), true);
        assert.strictEqual(parseWazeHudShowing(JSON.stringify({ state: 'showing', target: 'map', hud: 1, hud_state: 'showing' })), true);
        assert.strictEqual(parseWazeHudShowing(JSON.stringify({ state: 'idle', target: 'map', hud: 1, hud_state: 'idle' })), false);
        assert.strictEqual(parseWazeHudShowing(JSON.stringify({ state: 'showing', target: 'map' })), false);
        assert.strictEqual(HUD_NAV_W, 264);
        assert.strictEqual(HUD_NAV_H, 232);
        assert.strictEqual(HUD_ROAD_W, 544);
        assert.strictEqual(HUD_ROAD_H, 38);

        // Verify 544x38 full-width top road banner + Highway Green [14B] exit square + 264x232 maneuver/lane card
        const roadCv = new Canvas(HUD_ROAD_W, HUD_ROAD_H);
        assert.strictEqual(drawHudRoadBanner(roadCv, { exitBadge: '14B', road: 'San Tomas Expressway Northbound toward US-101' }), true);
        let greenExitPixels = 0, rightHalfRoadPixels = 0;
        for (let py = 0; py < HUD_ROAD_H; py++) {
            for (let px = 0; px < HUD_ROAD_W; px++) {
                const o = (py * HUD_ROAD_W + px) * 4;
                if (roadCv.d[o + 3] === 0) continue;
                if (px < 80 && roadCv.d[o + 1] > 110 && roadCv.d[o + 1] > roadCv.d[o] + 50 && roadCv.d[o + 1] > roadCv.d[o + 2] + 35) {
                    greenExitPixels++;
                }
                if (px > 300) rightHalfRoadPixels++;
            }
        }
        assert(greenExitPixels > 250, 'highway exit badge must paint authentic green square (#15803d), got ' + greenExitPixels);
        assert(rightHalfRoadPixels > 200, 'long road name must span across full 544px top row');

        const navCv = new Canvas(HUD_NAV_W, HUD_NAV_H);
        const samples = [
            { kind: 'turn', dir: 'LEFT', dist: '350', unit: 'ft', road: 'El Camino Real', lanes: { lanes: [{ follow: 'LEFT', follows: ['LEFT'], others: [], hi: true, info: 'NONE' }, { follow: 'NONE', follows: [], others: ['STRAIGHT_ON'], hi: false, info: 'NONE' }], rec: 0, markers: ['SOLID', 'DASHED', 'SOLID'] } },
            { kind: 'branch', dir: 'HIGHWAY_OUT_RIGHT', exitBadge: '14B', geom: 'EXIT_RIGHT_TWO_WAY_FORK_TAKE_RIGHT_LEFT', dist: '0.4', unit: 'mi', road: 'CA-85 North', then: { kind: 'turn', dir: 'RIGHT', gap: 90 } },
            { kind: 'roundabout', exit: 3, exitAngle: 270, side: 'right', dist: '120', unit: 'm', road: 'Civic Ring' },
            { kind: 'destination', dir: 'RIGHT', flag: true, dist: '50', unit: 'ft', road: 'Destination' },
        ];
        samples.forEach((m) => {
            assert.strictEqual(drawHudNav(navCv, m, { hideRoad: true }), true);
            assert(hudNavKey(m).length > 5 && hudRoadKey(m).length >= 3);
            let midBand = 0, botBand = 0;
            for (let py = 0; py < HUD_NAV_H; py++) {
                for (let px = 0; px < HUD_NAV_W; px++) {
                    if (navCv.d[(py * HUD_NAV_W + px) * 4 + 3] > 0) {
                        if (py < 145) midBand++;
                        else botBand++;
                    }
                }
            }
            assert(midBand > 400 && botBand > 200,
                'HUD nav card must paint hero glyph and bottom distance/lanes for ' + m.kind);
        });

        // Trace NavTracker lifecycle (including DescriptionIcon highway exit extraction):
        const nt = new NavTracker({ crStatusPath: crFile, wazeStatusPath: wazeFile });
        let mNow = 10000, wNow = 50000;
        nt.feedField('guidance', 'guidanceState', 'ACTIVE', mNow);
        nt.feedField('guidance', 'guidingProvider', 'NONE', mNow);
        nt.feedEvents({
            GuidanceEventListError: 'NO_ERROR',
            viewContent: [{
                eventsInView: [{
                    branch: {
                        uid: '10',
                        distanceToDestination: 1200,
                        branchType: 'HIGHWAY_OUT_RIGHT',
                        formattedDistance: { distance: '40', unit: 'FEET' }, // Very close distance alone must NOT trigger hide!
                        description: { elements: [{ icon: { text: '14B', iconHandle: 1 } }, { text: 'De Anza Blvd / Sunnyvale Saratoga Rd' }] },
                    },
                }],
            }],
        }, mNow, mNow - 20);

        const r = new OverlayRenderer({ allowPanel: true, wazeStatusPath: wazeFile });
        const baseModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 45, rpm: 0, hvKw: 10.2, soc: 70, stage: 'D', program: 'D', gear: 4, hudNav: nt.snapshot(wNow, mNow) },
        };
        assert.strictEqual(baseModel.telemetry.hudNav.show.exitBadge, '14B', 'DescriptionElement.icon.text must extract highway exit number 14B');
        const hudNavCfg = { enabled: true, hudNavMode: 'own_nav_minimap', hudNativeLaneStyle: 'redraw', hudLine1: 'efficiency_gear', hudLine2: 'power', hudLine3: 'brake' };
        r.render(baseModel, hudNavCfg, wNow);
        assert.strictEqual(r.lastSummary.hudYieldedToNav, false, '40 ft turn without mini-map must NOT hide HUD');
        assert.strictEqual(r.lastSummary.showHudRoad, true, 'active road + exitBadge must enable full-width top hud_road banner');
        assert.strictEqual(r.layers.hud_road.visible, true);
        assert.strictEqual(r.layers.hud_main.visible, true);
        assert.strictEqual(r.layers.hud_nav.visible, true);
        assert.strictEqual(r.layers.hud_road.rect.w, 544);
        // Verify hud_main shifts compact metrics strictly into Row 2 (py >= 38) below hud_road AND strictly <= 202 ACC!
        let hudMainRow1Pixels = 0, hudMainRow2Pixels = 0;
        for (let py = 0; py < r.layers.hud_main.rect.h; py++) {
            for (let px = 0; px < r.layers.hud_main.rect.w; px++) {
                if (r.layers.hud_main.cv.d[(py * r.layers.hud_main.rect.w + px) * 4 + 3] > 0) {
                    if (py < 38) hudMainRow1Pixels++;
                    else hudMainRow2Pixels++;
                }
            }
        }
        assert.strictEqual(hudMainRow1Pixels, 0, 'hud_main top 38px must stay clear for full-width hud_road banner');
        assert(hudMainRow2Pixels > 250, 'hud_main Row 2 must render compact telemetry metrics');
        assert(r.layers.hud_main.rect.y + r.layers.hud_main.rect.h <= visible.HUD_ACC_ASSIST[1], 'hud_main must stay above Assisted Driving / ACC');
        assert(r.layers.hud_nav.rect.y > r.layers.hud_road.rect.y + r.layers.hud_road.rect.h - 1, 'hud_nav sits cleanly below hud_road');
        assert(r.layers.hud_nav.rect.x >= visible.HUD_WINDOW.x &&
            r.layers.hud_nav.rect.y >= visible.HUD_WINDOW.y &&
            r.layers.hud_nav.rect.x + r.layers.hud_nav.rect.w <= visible.HUD_WINDOW.x + visible.HUD_WINDOW.w &&
            r.layers.hud_nav.rect.y + r.layers.hud_nav.rect.h <= visible.HUD_WINDOW.y + visible.HUD_WINDOW.h,
            'hud_nav inside HUD_WINDOW');
        assert.strictEqual(visible.overlaps(r.layers.hud_nav.rect, visible.HUD_ACC_ASSIST), false, 'hud_nav clear of left-side ACC');
        assert.strictEqual(visible.overlaps(r.layers.hud_nav.rect, visible.HUD_BMW), false, 'hud_nav clear of left-side HUD_BMW');
        assert(r.layers.hud_main.rect.x + r.layers.hud_main.rect.w < r.layers.hud_nav.rect.x, 'hud_main and hud_nav must not overlap');

        // Feed active BMW lane guidance for this intersection (dtd=1210 ~ 1200) -> still draws our HUD + 6-lane box!
        mNow += 500; wNow += 600;
        nt.feedField('guidance', 'currentLaneGuiding', {
            rows: [{
                distanceToDestination: 1210,
                lanes: [
                    { directionToFollow: 'NONE', otherDirections: ['STRAIGHT_ON'], isHighlighted: false },
                    { directionToFollow: 'RIGHT', directionsToFollow: ['RIGHT'], otherDirections: [], isHighlighted: true },
                ],
                laneMarkers: ['SOLID', 'DASHED', 'SOLID'],
                recommendedCarPositionLaneIndex: 1,
            }],
        }, mNow);
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.hasLanes, true);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, false);
        r.render(baseModel, hudNavCfg, wNow);
        assert.strictEqual(r.layers.hud_main.visible, true);
        assert.strictEqual(r.layers.hud_nav.visible, true);

        // Now BMW swaps lane guidance to empty while the exact same RIGHT turn is active -> mini-map detected!
        mNow += 500; wNow += 600;
        nt.feedField('guidance', 'currentLaneGuiding', { rows: [] }, mNow);
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, true);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapReason, 'lanes_to_minimap');
        r.render(baseModel, hudNavCfg, wNow);
        assert.strictEqual(r.lastSummary.hudYieldedToNav, true);
        assert.strictEqual(r.layers.hud_main.visible, false, 'HUD metrics must yield for intersection mini-map');
        assert.strictEqual(r.layers.hud_nav.visible, false, 'HUD nav must yield for intersection mini-map');

        // Turn completes (next maneuver arrives) -> HUD metrics + own HUD nav immediately return!
        mNow += 500; wNow += 600;
        nt.feedEvents({
            GuidanceEventListError: 'NO_ERROR',
            viewContent: [{
                eventsInView: [{
                    intersection: {
                        uid: '11',
                        distanceToDestination: 400,
                        direction: 'LEFT',
                        formattedDistance: { distance: '0.8', unit: 'MILE_US' },
                        description: { elements: [{ text: 'Homestead Rd' }] },
                    },
                }],
            }],
        }, mNow, mNow - 20);
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, false, 'mini-map state must clear after turn completes');
        r.render(baseModel, hudNavCfg, wNow);
        assert.strictEqual(r.layers.hud_main.visible, true);
        assert.strictEqual(r.layers.hud_nav.visible, true);

        // Live DCSM2 HUD mini-map scene 0x1000200 in status.txt -> yields immediately even without prior lane guidance!
        wNow += 600;
        fs.writeFileSync(crFile, 'slot 0x300 status 2: 0x1000200 class 0 map 1\n');
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, true);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapReason, 'dcsm_0x1000200');
        r.render(baseModel, hudNavCfg, wNow);
        assert.strictEqual(r.layers.hud_main.visible, false);

        // First-party BMW GuidanceRenderedContent (service 64284):
        //   - IC/Cluster mini-map (targetUI: 'IC' / 2) must NOT hide HUD!
        //   - HUD HIGH_GUIDING / JUNCTION_VIEW (targetUI: 'HUD' / 3) MUST yield HUD immediately!
        //   - HUD NONE (0) restores HUD immediately and suppresses false lane-drop triggers!
        wNow += 600;
        fs.writeFileSync(crFile, 'slot 0x300 status 2: 0x1000210 class 0 map 1\n');
        nt.feedRenderedConfig('view_ic', { viewConfig: { targetUI: 'IC' } });
        nt.feedRenderedConfig('view_hud', { viewConfig: { targetUI: 3 } }); // 3 = HUD
        nt.feedRenderedContent('view_ic', { ramsesSceneId: 0x01000300, type: { contentType: 'HIGH_GUIDING' } });
        nt.feedRenderedContent('view_hud', { ramsesSceneId: 0x01000210, type: { contentType: 'NONE' } });
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, false, 'IC mini-map must not hide HUD when HUD contentType=NONE');

        nt.feedRenderedContent('view_hud', { ramsesSceneId: 0x01000200, type: { contentType: 1 } }); // 1 = HIGH_GUIDING
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, true);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapReason, 'bmw_high_guiding');
        r.render(baseModel, hudNavCfg, wNow);
        assert.strictEqual(r.layers.hud_main.visible, false, 'GuidanceRenderedContent HIGH_GUIDING must yield HUD');

        nt.feedRenderedContent('view_hud', { ramsesSceneId: 0x01000201, type: { contentType: 'JUNCTION_VIEW' } });
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, true);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapReason, 'bmw_junction_view');

        nt.feedRenderedContent('view_hud', { ramsesSceneId: 0, type: { contentType: 'NONE' } });
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, false, 'contentType=NONE must immediately restore HUD');
        r.render(baseModel, hudNavCfg, wNow);
        assert.strictEqual(r.layers.hud_main.visible, true);

        // Waze-on-Cluster HUD projection active -> overlays hud_main on top of Waze's 0x323 HUD map and hides only hud_nav!
        wNow += 600;
        fs.writeFileSync(crFile, 'slot 0x300 status 2: 0x1000210 class 0 map 1\n');
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'showing', target: 'map', hud: 1, hud_state: 'showing' }));
        baseModel.telemetry.hudNav = nt.snapshot(wNow, mNow);
        assert.strictEqual(baseModel.telemetry.hudNav.wocHudShowing, true);
        assert.strictEqual(baseModel.telemetry.hudNav.miniMapActive, false, 'Waze HUD shares 0x323 and must not trigger 0x300 mini-map yield');
        r.render(baseModel, hudNavCfg, wNow);
        assert.strictEqual(r.lastSummary.hudYieldedToNav, false);
        assert.strictEqual(r.lastSummary.wocHudOverlay, true);
        assert.strictEqual(r.layers.hud_main.visible, true, 'hud_main must stay visible overlaid on Waze HUD projection');
        assert.strictEqual(r.layers.hud_nav.visible, false, 'hud_nav must hide when Waze HUD map already shows turns');

        // Explicit yield_route mode still hides HUD metrics during Waze HUD if user asked to hide during route
        r.render(baseModel, Object.assign({}, hudNavCfg, { hudNavMode: 'yield_route' }), wNow);
        assert.strictEqual(r.layers.hud_main.visible, false);

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /* 14. DSC 0x29 Hydraulic Brake Pressure UDS (DBE5 / DB29 / DBF5 / DBF6), 0 mph Floor Pedal & 30s Probe Log */
    await test('DSC 0x29 hydraulic brake UDS separates pedal EV regen from caliper friction, fills 20/20 at 0 mph & writes probe log', async () => {
        // Unit-check SGBD DSC_G30N 0xDBE5 (6x s16 * 0.1 bar), 0xDBF5 (pedal mm), and 0xDBF6 (regen Nm)
        // K1 = 12.0 bar (120 = 0x0078), K2 = 11.8 bar (0x0076), VA(@4) = 0.0 bar (0xFFFF = -0.1 noise -> 0), HA(@8) = 0.0 bar
        const regenOnlyFrame = [0x62, 0xDB, 0xE5, 0x00, 0x78, 0x00, 0x76, 0xFF, 0xFF, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];
        const decRegen = decodeDscPressure(0xDBE5, regenOnlyFrame);
        assert.strictEqual(decRegen.k1, 12.0);
        assert.strictEqual(decRegen.wheelMax, 0, 'negative zero-offset noise 0xFFFF (-0.1 bar) must clamp to 0 bar');

        // Hard stop / floor pedal: K1 = 52.0 bar (520 = 0x0208), VA(@4) = 50.0 bar (500 = 0x01F4), HA(@8) = 38.0 bar (380 = 0x017C)
        const hardClampFrame = [0x62, 0xDB, 0xE5, 0x02, 0x08, 0x02, 0x08, 0x01, 0xF4, 0x00, 0x00, 0x01, 0x7C, 0x00, 0x00];
        const decClamp = decodeDscPressure(0xDBE5, hardClampFrame);
        assert.strictEqual(decClamp.wheelMax, 50.0);

        const pedDec = decodeDscPedal([0x62, 0xDB, 0xF5, 0x09, 0xC4, 0x00, 0x00, 0x00, 0x32, 0x03, 0xE8]); // 25.00mm, null=0.50mm, leer=10.00mm
        assert(Math.abs(pedDec.wegIstMm - 25.0) < 0.01 && Math.abs(pedDec.wegLeerMm - 10.0) < 0.01);
        const regDec = decodeDscRegen([0x62, 0xDB, 0xF6, 0xFE, 0x70, 0xFE, 0x7A]); // -400 Nm, -390 Nm
        assert.strictEqual(regDec.regenSollNm, -400);
        assert.strictEqual(regDec.regenIstNm, -390);

        // Live SignalHub + OverlayRenderer test:
        //   Step 1: Stopped at 0 mph pressing brake to floor (50 bar) -> fills 20/20 segments and renders "50 bar"
        //   Step 2: Moving at 55 km/h pressing brake lightly in Eco Pro (K1=12 bar simulator, VA=0 bar, EV regen -18 kW) -> 0/20 segments!
        //   Step 3: Pressing deeper past regen limit (VA=18 bar) -> lights 8/20 segments + "18 bar"!
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-probe-test-'));
        const probeFile = path.join(tmpDir, 'probe.log');
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        let currentDbe5 = hardClampFrame;

        const fakeDiag = {
            available: true,
            busy: 0,
            stats: { sent: 0, replies: 0, missed: 0, blocked: 0 },
            silent: () => false,
            wake: () => {},
            cancel: () => {},
            async physical(ecu, sid, payload) {
                fakeDiag.stats.sent++;
                fakeDiag.stats.replies++;
                if (sid !== 0x22) return null;
                const did = ((payload[0] << 8) | payload[1]);
                if (ecu === 0x29 && did === 0xF150) return [0x62, 0xF1, 0x50, 0x0F, 0x28, 0x50]; // DSC_G30N = 0F2850
                if (ecu === 0x29 && did === 0xDBE5) return currentDbe5;
                if (ecu === 0x29 && did === 0xDBF5) return [0x62, 0xDB, 0xF5, 0x09, 0xC4, 0x00, 0x00, 0x00, 0x00, 0x03, 0xE8];
                if (ecu === 0x29 && did === 0xDBF6) return [0x62, 0xDB, 0xF6, 0xFE, 0x70, 0xFE, 0x7A];
                if (ecu === 0x07 && did === 0xDDBC) return [0x62, 0xDD, 0xBC, 0x02, 0xBC]; // 70.0%
                if (ecu === 0x07 && did === 0xDDB4) return [0x62, 0xDD, 0xB4, 0x8C, 0xA0]; // 360.0V
                if (ecu === 0x07 && did === 0xDD69) return [0x62, 0xDD, 0x69, 0x00, 0x00, 0x13, 0x88]; // +50.0A => -18.0 kW regen
                return null;
            },
        };

        const ctxStub = {
            dataDir: tmpDir,
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: appSpec,
            settings: { values: { demo: 'off', vehicle: 'phev' }, get: (k) => (k === 'demo' ? 'off' : (k === 'enabled' ? true : 'phev')) },
            signals: null,
        };
        const hub = new SignalHub(ctxStub, {
            diagLink: fakeDiag,
            ipcDir: path.join(tmpDir, 'no-ipc'),
            edriveWantedPath: path.join(tmpDir, 'wanted.json'),
            probeLogPath: probeFile,
        });
        hub.live.stage = 'D';
        hub.live.gear = 1;
        hub.live.speedKmh = 0;
        hub.live.driverBraking = true;
        hub.start();
        await hub.pollNow();

        const r = new OverlayRenderer({ allowPanel: true });
        const prof = { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null };
        const eff = { evKmPerKwh: 6.0, fuelLPer100km: null, isDfco: false };

        // Step 1: 0 mph stopped in D, pedal to floor (50 bar) -> 20/20 segments lit!
        const snapFloor = hub.snapshot(Date.now());
        assert.strictEqual(snapFloor.dscBrake.sgbd, '0F2850');
        assert.strictEqual(snapFloor.brakeBar, 50.0);
        assert.strictEqual(snapFloor.brakeHold, false, '50 bar floor press must show full hydraulic bar, not 1-seg hold');
        r.render({ units: unitsMod.US_PRESET, profile: prof, efficiency: eff, telemetry: snapFloor }, { enabled: true, brakeIndicator: 'bar_num' }, Date.now());
        assert.strictEqual(r.lastSummary.brakeLit, 20, 'depressing brake to floor at 0 mph (50 bar) must fill all 20/20 segments');

        // Step 2: Moving at 55 km/h, pure brake-pedal EV regen (K1=12 bar simulator, wheel VA=0 bar, -18 kW) -> 0/20 segments!
        hub.live.speedKmh = 55;
        hub.live.gear = 4;
        currentDbe5 = regenOnlyFrame;
        await hub.startProbe(180);
        await new Promise((res) => setTimeout(res, 220));
        const snapPurePedalRegen = hub.snapshot(Date.now());
        assert.strictEqual(snapPurePedalRegen.probeRemainingSec, 0, 'probe must be finished before Step 3');
        assert.strictEqual(snapPurePedalRegen.brakeBar, 0, 'decoupled wheel caliper 0 bar during pedal EV regen must report 0 bar');
        assert.strictEqual(snapPurePedalRegen.frictionG, 0, 'pure brake-pedal EV regen must keep frictionG = 0');
        assert.strictEqual(snapPurePedalRegen.pureRegen, true);
        r.render({ units: unitsMod.US_PRESET, profile: prof, efficiency: eff, telemetry: snapPurePedalRegen }, { enabled: true, brakeIndicator: 'bar_num' }, Date.now());
        assert.strictEqual(r.lastSummary.brakeLit, 0, 'pure brake-pedal EV regen must light 0 friction segments');

        // Step 3: Pressing deeper past regen limit at 55 km/h WITH driverBraking=false & NO probe running ->
        // dedicated 260ms dscTimer reads VA = 18.0 bar = 0x00B4 automatically and lights friction segments!
        hub.live.driverBraking = false;
        hub.live.pedalPct = 0;
        currentDbe5 = [0x62, 0xDB, 0xE5, 0x00, 0xDC, 0x00, 0xDC, 0x00, 0xB4, 0x00, 0x00, 0x00, 0x78, 0x00, 0x00];
        await new Promise((res) => setTimeout(res, 380));
        const snapBlend = hub.snapshot(Date.now());
        assert.strictEqual(snapBlend.brakeBar, 18.0, 'dedicated 260ms dscTimer must update brakeBar at 55 km/h even when driverBraking=false');
        r.render({ units: unitsMod.US_PRESET, profile: prof, efficiency: eff, telemetry: snapBlend }, { enabled: true, brakeIndicator: 'bar_num' }, Date.now());
        assert(r.lastSummary.brakeLit >= 7 && r.lastSummary.brakeLit <= 9, '18 bar blended braking expected ~8/20 segments, got ' + r.lastSummary.brakeLit);

        // Step 4: Stepping back onto accelerator pedal (pedalPct = 12%) immediately clears caliperBar to 0!
        hub.live.pedalPct = 12;
        await new Promise((res) => setTimeout(res, 300));
        assert.strictEqual(hub.snapshot(Date.now()).brakeBar, 0, 'accelerating must zero caliperBar immediately');

        // Verify probe log file was written to both /tmp path and dataDir/brake-probe.log
        const logTxt = fs.readFileSync(probeFile, 'utf8');
        assert(logTxt.indexOf('0F2850') >= 0 && logTxt.indexOf('"regenIstNm":-390') >= 0, 'probe log must contain SGBD + DSC channels');
        assert(fs.existsSync(path.join(tmpDir, 'brake-probe.log')), 'probe log must also mirror to dataDir/brake-probe.log');

        hub.stop();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /* 15. TPMS Display-Unit Scaling (No "FL 479psi"), Pure-JS PNG Cover Art, Right-Wing Media Widget & BC Stalk Cycling */
    await test('TPMS PSI raw 330/360 decodes to ~2.28/2.48 bar (never 479psi), PNG cover art decodes, and BC stalk cycles right_widget', async () => {
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const hub = new SignalHub({
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: appSpec,
            settings: { values: { demo: 'off', unitSystem: 'us' }, get: (k) => (k === 'demo' ? 'off' : 'us') },
            signals: null,
        }, { diagLink: { available: false, stats: {} }, ipcDir: path.join(os.tmpdir(), 'no-ipc-' + process.pid) });

        // Simulate G30 US car reporting TPMS raw 330 (33.0 psi) & target 360 (36.0 psi)
        hub._updateTpms('pressure', {
            actualValuePressureTyreFLH: 330, actualValuePressureTyreFRH: 340,
            actualValuePressureTyreRLH: 350, actualValuePressureTyreRRH: 350,
        });
        hub._updateTpms('target', {
            targetPressureTyreFLH: 360, targetPressureTyreFRH: 360,
            targetPressureTyreRLH: 380, targetPressureTyreRRH: 380,
        });
        hub._updateTpms('temp', { actualValueTemperatureTyreFLH: 78 + 40 }); // 78F -> ~25.6C
        const fl = hub.live.tpms.FL;
        assert(fl.pressureBar > 2.20 && fl.pressureBar < 2.35, '330 raw in PSI mode must decode to ~2.28 bar, got ' + fl.pressureBar);
        assert(fl.targetBar > 2.42 && fl.targetBar < 2.55, '360 raw in PSI mode must decode to ~2.48 bar, got ' + fl.targetBar);
        assert(fl.tempC > 22 && fl.tempC < 29, '78F tire temp must convert to ~25.6C, got ' + fl.tempC);
        const ast = { _v12LowSince: 0 };
        assert.strictEqual(detectAnomaly({ tpms: hub.live.tpms }, unitsMod.US_PRESET, ast, 1000), null,
            '33 psi vs 36 psi target (3 psi diff) must NEVER trigger false "FL 479psi" red alert');

        // Verify pure-JS PNG decoder + full-wing gauge-edge backdrop + multi-chunk HmiMediaState.coverArt + 3-row title + pagination
        const iconPng = fs.readFileSync(path.join(APP_DIR, 'icon.png'));
        const images = require(path.join(APP_DIR, 'image_decode'));
        const events = [];
        images.setCoverProbe(e => events.push(e));
        const thumb = decodeCoverThumb(iconPng, 144);
        images.setCoverProbe(null);
        assert.strictEqual(events.length, 1);
        assert(events[0].format === 'png' && events[0].convertedKB > 0 && events[0].rssAfter > 0);
        assert(thumb && thumb.w === 144 && thumb.h === 144 && thumb.d.length === 144 * 144 * 4, 'PNG cover must decode to 144x144 RGBA');
        const bg = buildStockBackdrop(thumb, 536, 516, { ox: 1252, oy: 88, vx: 186, vy: 224 });
        assert(bg && bg.length === 536 * 516 * 4, 'stock gauge-edge backdrop must render across 536x516 widget canvas');
        assert.strictEqual(buildStockBackdrop(thumb, 536, 516, { ox: 1252, oy: 88, vx: 186, vy: 224 }), bg, 'backdrop must be cached per track');
        // Verify backdrop reaches right-wing outer bezel (world 1700, 355 -> local 448, 267) at uniform translucency without darkened border!
        const wingSampleOff = (267 * 536 + 448) * 4;
        assert(bg[wingSampleOff + 3] >= 65, 'right-wing cover backdrop must extend smoothly to outer gauge edge, got alpha=' + bg[wingSampleOff + 3]);

        // BMW 3-row podcast/song PlayerMetadata: firstLineType=ARTIST, secondLineType=ALBUM, threeRowText=Episode Title
        const parsedPodcast = parseHmiPlayerMetadata({
            firstLineText: 'Freakonomics Radio',
            firstLineType: 1, // ARTIST
            secondLineText: 'October 16',
            secondLineType: 2, // ALBUM
            threeRowText: 'Freakonomics Radio\nOctober 16\n691. Is This What a Healthy Economy Looks Like?',
            uiType: 2,
        });
        assert.strictEqual(parsedPodcast.title, '691. Is This What a Healthy Economy Looks Like?');
        assert.strictEqual(parsedPodcast.artist, 'Freakonomics Radio');
        assert.strictEqual(parsedPodcast.explicitTitle, true);

        const mt = new MediaTracker();
        // When HmiMediaState omits threeRowText (ARTIST + ALBUM only) while CarPlayMedia has TITLE, snapshot must pick CarPlay TITLE!
        mt.feedMediaPlayerState('PLAYER_STATE_PLAY', 9900);
        mt.feedMediaPlayerMetadata([
            { key: 3, value: { stringValue: '691. Is This What a Healthy Economy Looks Like?' } },
            { key: 5, value: { stringValue: 'Freakonomics Radio' } },
        ], 9950);
        mt.feedHmiMetadata({ firstLineText: 'Freakonomics Radio', secondLineText: 'October 16', firstLineType: 1, secondLineType: 2 }, 10000);
        mt.feedHmiProgress({ elapsed: 84000, total: 230000, hasProgress: true }, 10000);
        // Split PNG into 2 chunks to exercise multi-chunk CoverArt reassembly
        const half = Math.floor(iconPng.length / 2);
        assert.strictEqual(mt.feedHmiCoverArt({ coverArtId: 77, totalSize: iconPng.length, offset: 0, coverArt: iconPng.slice(0, half) }, true), false);
        assert.strictEqual(mt.feedHmiCoverArt({ coverArtId: 77, totalSize: iconPng.length, offset: half, coverArt: iconPng.slice(half) }, true), true);

        let mSnap = mt.snapshot(12000, false);
        assert.strictEqual(mSnap.active, true);
        assert.strictEqual(mSnap.title, '691. Is This What a Healthy Economy Looks Like?');
        assert.strictEqual(mSnap.artist, 'Freakonomics Radio');
        assert(mSnap.cover && mSnap.cover.w === 176);
        assert.strictEqual(mSnap.page, 'media');

        // Verify long title shrinks to 22px min and paginates smoothly over time (never truncating permanently)
        const testCv = new Canvas(456, 396);
        const pg0 = paginateTitle(testCv, mSnap.title, 336, [30, 27, 24, 22], 22, 500);
        const pg1 = paginateTitle(testCv, mSnap.title, 336, [30, 27, 24, 22], 22, 4200);
        assert.strictEqual(pg0.size, 22);
        assert(pg0.pages >= 2 && pg0.page === 0 && pg1.page === 1, 'long title must paginate cleanly across segments');
        assert(pg0.text !== pg1.text && pg1.text.indexOf('Looks') >= 0);

        const r = new OverlayRenderer({ allowPanel: true });
        const model = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 60, rpm: 0, hvKw: 12.4, soc: 76, erangeKm: 28, frangeKm: 310, tripDistKm: 19.4, gearboxOilC: 84, battTempC: 25, v12: 14.1, stage: 'D', program: 'D', gear: 5, frictionG: 0.24, brakeBar: 20, media: mSnap },
        };
        r.render(model, { enabled: true, rightWidgetMode: 'cycle', hudLine1: 'efficiency_gear', hudLine2: 'power', hudLine3: 'brake' }, 12000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media');
        assert.strictEqual(r.layers.rw_media.visible, true);

        // Verify non-shifting HUD Line 1 Efficiency + Gear alignment (uniform Row-2 band y=38..62):
        //   - Changing efficiency value ("3.8" -> "12.0" -> "--") keeps Gear "D5" pixel slice (x=110..146) identical!
        //   - Changing Stage P (no gear) <-> D5 keeps Efficiency pixel slice (x=0..108) identical!
        const grabHudSlice = (cv, x0, x1) => {
            const chunks = [];
            for (let y = 38; y < 62; y++) chunks.push(Buffer.from(cv.d.slice((y * cv.w + x0) * 4, (y * cv.w + x1) * 4)));
            return Buffer.concat(chunks);
        };
        const gearSliceA = grabHudSlice(r.layers.hud_main.cv, 110, 146);
        const effSliceA = grabHudSlice(r.layers.hud_main.cv, 0, 108);

        model.efficiency.evKmPerKwh = 21.5; // "12.0 mi/kWh" (wider digits)
        r.render(model, { enabled: true, hudLine1: 'efficiency_gear', hudLine2: 'power', hudLine3: 'brake' }, 12050);
        assert.strictEqual(Buffer.compare(gearSliceA, grabHudSlice(r.layers.hud_main.cv, 110, 146)), 0,
            'Gear D5 on HUD Row 1 must NOT shift when efficiency changes width');

        model.efficiency.evKmPerKwh = 6.1;
        model.telemetry.stage = 'P';
        model.telemetry.gear = null;
        r.render(model, { enabled: true, hudLine1: 'efficiency_gear', hudLine2: 'power', hudLine3: 'brake' }, 12100);
        assert.strictEqual(Buffer.compare(effSliceA, grabHudSlice(r.layers.hud_main.cv, 0, 108)), 0,
            'Efficiency on HUD Row 1 must NOT shift when Gear disappears in Park');
        model.telemetry.stage = 'D';
        model.telemetry.gear = 5;

        // Cycle 1: KombiIF.statusKombiSelection change -> flips page 'media' -> 'trip'
        mt.feedKombiSelection({ statusActivationInstrumentPackContent: 1, statusActivationInstrumentPackBC: 10 }, 12000); // baseline
        assert.strictEqual(mt.feedKombiSelection({ statusActivationInstrumentPackContent: 2, statusActivationInstrumentPackBC: 11 }, 12500), true);
        mSnap = mt.snapshot(12500, false);
        assert.strictEqual(mSnap.page, 'trip');
        model.telemetry.media = mSnap;
        r.render(model, { enabled: true, rightWidgetMode: 'cycle' }, 12500);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'trip');
        assert.strictEqual(r.layers.rw_trip.visible, true);

        // Cycle 2: Left-stalk momentary BC button pulse (operationColumnStalks 0 -> 64 -> 0, bit 0x40) -> flips 'trip' -> 'off' (when widgetTpms not enabled)
        mt.feedStalk({ operationColumnStalks: 0 }, 13500); // baseline rest
        mt.feedStalk({ operationColumnStalks: 64 }, 13700); // press BC (0x40)
        assert.strictEqual(mt.feedStalk({ operationColumnStalks: 0 }, 13820), true); // release (>1200ms after kombi_sel)
        mSnap = mt.snapshot(13820, false);
        assert.strictEqual(mSnap.page, 'tpms');
        model.telemetry.media = mSnap;
        r.render(model, { enabled: true, rightWidgetMode: 'cycle' }, 13220);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'off');
        assert.strictEqual(r.activeRightWidgetLayer(), null);

        // Cycle 3: Quick double-tap of left-stalk HBA button must NOT cycle right_widget; genuine BC click cycles back to 'media'
        mt.feedStalk({ operationColumnStalks: 0, statusPushButtonMainBeamAssistant: 'TASTER_GEDRUECKT' }, 14000);
        mt.feedStalk({ operationColumnStalks: 0, statusPushButtonMainBeamAssistant: 'KEINE_BETAETIGUNG' }, 14080);
        mt.feedStalk({ operationColumnStalks: 0, statusPushButtonMainBeamAssistant: 'TASTER_GEDRUECKT' }, 14200);
        mt.feedStalk({ operationColumnStalks: 0, statusPushButtonMainBeamAssistant: 'KEINE_BETAETIGUNG' }, 14280);
        await new Promise((res) => setTimeout(res, 700));
        mSnap = mt.snapshot(15100, false);
        assert.strictEqual(mSnap.bcStep, 2, 'double-tap HBA button fallback must be removed');
        assert.strictEqual(mt.feedKombiSelection({ statusActivationInstrumentPackContent: 3, statusActivationInstrumentPackBC: 12 }, 15150), true);
        mSnap = mt.snapshot(15150, false);
        model.telemetry.media = mSnap;
        r.render(model, { enabled: true, rightWidgetMode: 'cycle' }, 15150);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media', '3rd genuine BC click must cycle right_widget back to media');

        // Fallback rendering when audio source has no cover art or is inactive
        model.telemetry.media = { active: true, title: 'FM 88.5 KQED', artist: 'Live Radio', cover: null, playing: true, page: 'media', bcStep: 0 };
        r.render(model, { enabled: true, rightWidgetMode: 'media' }, 15200);
        assert.strictEqual(r.layers.rw_media.visible, true, 'rw_media visible for no-cover active media');
        model.telemetry.media = { active: false, page: 'media', bcStep: 0 };
        r.render(model, { enabled: true, rightWidgetMode: 'media' }, 15300);
        assert.strictEqual(r.layers.rw_media.visible, true, 'rw_media visible for inactive media standby');
        // Cycle 4: When media is paused/inactive (active: false), resolveRightWidgetPage must exclude 'media'
        // from the cycle (trip -> off -> trip) with ZERO duplicate consecutive pages!
        const { resolveRightWidgetPage } = require(path.join(APP_DIR, 'media_tracker'));
        const idleSettings = { widgetMedia: true, widgetTrip: true, widgetTpms: false };
        const p0 = resolveRightWidgetPage(idleSettings, { active: false, playing: false, bcStep: 0 }, false, 0);
        const p1 = resolveRightWidgetPage(idleSettings, { active: false, playing: false, bcStep: 1 }, false, 0);
        const p2 = resolveRightWidgetPage(idleSettings, { active: false, playing: false, bcStep: 2 }, false, 0);
        assert.deepStrictEqual([p0, p1, p2], ['trip', 'off', 'trip'], 'inactive media must cycle trip -> off -> trip without duplicate consecutive pages');

        // Cycle 5: Per-channel stalk isolation ('isc' vs 'isc_complete'), instant tap (heldMs >= 0),
        // cross-channel dedup (< 420ms), and immediate onBcClick listener!
        let bcCbCount = 0;
        const mtCh = new MediaTracker({ onBcClick: () => { bcCbCount++; } });
        mtCh.feedStalk({ operationColumnStalks: 0 }, 1000, 'isc');
        mtCh.feedStalk({ operationColumnStalks: 16 }, 1005, 'isc_complete'); // different baseline on complete channel!
        mtCh.feedStalk({ operationColumnStalks: 64 }, 1100, 'isc');
        mtCh.feedStalk({ operationColumnStalks: 0 }, 1105, 'isc'); // 5ms quick tap must still trigger!
        assert.strictEqual(mtCh.bcClicks, 1, 'isolated stalk channel must trigger even on fast 5ms pulse');
        assert.strictEqual(bcCbCount, 1, 'onBcClick listener must fire immediately on BC click');
        // Matching kombi_sel arriving 120ms later (< 420ms cross-source dedup) must NOT double-skip!
        mtCh.feedKombiSelection({ statusActivationInstrumentPackContent: 1, statusActivationInstrumentPackBC: 1 }, 900);
        assert.strictEqual(mtCh.feedKombiSelection({ statusActivationInstrumentPackContent: 2, statusActivationInstrumentPackBC: 2 }, 1220), false,
            'kombi_sel within 420ms of stalk_bc must dedup instead of double-cycling');
        // Genuine next press after >=1200ms cross-source window advances cleanly:
        assert.strictEqual(mtCh.feedKombiSelection({ statusActivationInstrumentPackContent: 3, statusActivationInstrumentPackBC: 3 }, 2400), true);
        assert.strictEqual(bcCbCount, 2);
        mtCh.stop();

        mt.stop();
    });

    /* 16. v0.7.1: Int64 CoverArt Update (Never Stuck), CJK Title/Artist Rendering, Widget Checkboxes & Charging Finish Time + Power Meter */
    await test('v0.7.1: Int64 coverArt updates across tracks, Chinese/Japanese titles render cleanly, and Charging locks finish-time + kW meter', () => {
        // A. Cover art must NEVER stick when BMW sends Int64 object coverArtId ({ high: 0, low: 1 }) or reuses IDs!
        const mt = new MediaTracker();
        const cvBlue = new Canvas(64, 64);
        cvBlue.clear('#1d4ed8');
        const pngBlue = cvBlue.png();
        const cvRed = new Canvas(64, 64);
        cvRed.clear('#dc2626');
        const pngRed = cvRed.png();

        mt.feedHmiMetadata({ firstLineText: 'Blue Track', firstLineType: 3, secondLineText: 'Artist A', secondLineType: 1 }, 1000);
        assert.strictEqual(mt.feedHmiCoverArt({ coverArtId: { high: 0, low: 1 }, totalSize: pngBlue.length, offset: 0, coverArt: pngBlue }, true), true);
        let snap1 = mt.snapshot(1050, false);
        assert(snap1.cover && snap1.cover.d[2] > snap1.cover.d[0], 'first cover must be blue');

        mt.feedHmiMetadata({ firstLineText: 'Red Track', firstLineType: 3, secondLineText: 'Artist B', secondLineType: 1 }, 2000);
        assert.strictEqual(mt.feedHmiCoverArt({ coverArtId: { high: 0, low: 1 }, totalSize: pngRed.length, offset: 0, coverArt: pngRed }, true), true);
        let snap2 = mt.snapshot(2050, false);
        assert(snap2.coverRev > snap1.coverRev && snap2.cover.id !== snap1.cover.id, 'second track cover must invalidate Int64 collision cache');
        assert(snap2.cover.d[0] > snap2.cover.d[2], 'second cover must update to red artwork');

        // B. Chinese & Japanese title/artist preservation (never "[Track]") + Canvas glyph rendering + CJK pagination
        const jpTitle = '\u591c\u306b\u99c6\u3051\u308b'; // "Yoru ni Kakeru"
        const cnTitle = '\u4e03\u91cc\u9999'; // "Qilixiang"
        const cnArtist = '\u5468\u6770\u502b'; // "Jay Chou" (TC)
        mt.feedHmiMetadata({ firstLineText: jpTitle, firstLineType: 3, secondLineText: 'YOASOBI', secondLineType: 1 }, 3000);
        const jpSnap = mt.snapshot(3050, false);
        assert.strictEqual(jpSnap.title, jpTitle, 'Japanese Hiragana/Kanji title must be preserved');
        assert.strictEqual(jpSnap.artist, 'YOASOBI');

        mt.feedHmiMetadata({ firstLineText: cnTitle + ' - ' + cnArtist, firstLineType: 3, secondLineText: cnArtist, secondLineType: 1 }, 4000);
        const cnSnap = mt.snapshot(4050, false);
        assert(cnSnap.title.indexOf(cnTitle) >= 0 && cnSnap.title.indexOf('[Track]') === -1, 'Chinese SC+TC title must never degrade to [Track]');
        assert.strictEqual(cnSnap.artist, cnArtist);

        const cjkTestCv = new Canvas(536, 516);
        const longJp = '\u3053\u308c\u306f\u3068\u3066\u3082\u9577\u3044\u65e5\u672c\u8a9e\u306e\u66f2\u540d\u30c6\u30b9\u30c8\u3067\u3059\u5168\u90e8\u8868\u793a\u3055\u308c\u307e\u3059';
        const cjkPg0 = paginateTitle(cjkTestCv, longJp, 332, [30, 27, 24, 22], 22, 500);
        const cjkPg1 = paginateTitle(cjkTestCv, longJp, 332, [30, 27, 24, 22], 22, 4200);
        assert(cjkPg0.pages >= 2 && cjkPg0.text !== cjkPg1.text, 'long CJK title must paginate cleanly across character boundaries');

        // Render Chinese/Japanese track onto right_widget and verify non-empty painted glyph pixels in title & artist rows!
        const r = new OverlayRenderer({ allowPanel: true });
        const model = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 0, rpm: 0, hvKw: 0.4, soc: 68, erangeKm: 26, frangeKm: 390,
                stage: 'P', program: 'D', gear: 0, frictionG: 0, brakeBar: 0,
                media: Object.assign({}, snap2, { title: jpTitle + ' (' + cnTitle + ')', artist: cnArtist + ' / YOASOBI' }),
                charging: { active: false, plugConnected: false },
            },
        };
        r.render(model, { enabled: true, widgetMedia: true, widgetTrip: true }, 4100);
        assert.strictEqual(r.layers.rw_backdrop.rect.x, 1244, 'rw_backdrop anchored at x=1244');
        assert.strictEqual(r.layers.rw_media.rect.x, 1252, 'rw_media anchored at x=1244+8=1252 (cover top-left at world 1376,186)');
        let titleGlyphPixels = 0;
        let artistGlyphPixels = 0;
        const rwCv = r.layers.rw_media.cv;
        for (let y = 290 - 56; y <= 330 - 56; y++) {
            for (let x = 90 - 8; x <= 340 - 8; x++) {
                const o = (y * rwCv.w + x) * 4;
                if (rwCv.d[o] > 210 && rwCv.d[o + 1] > 210 && rwCv.d[o + 2] > 210 && rwCv.d[o + 3] > 200) titleGlyphPixels++;
            }
        }
        for (let y = 338 - 56; y <= 374 - 56; y++) {
            for (let x = 90 - 8; x <= 340 - 8; x++) {
                const o = (y * rwCv.w + x) * 4;
                if (rwCv.d[o] > 165 && rwCv.d[o + 1] > 170 && rwCv.d[o + 3] > 200) artistGlyphPixels++;
            }
        }
        assert(titleGlyphPixels > 120 && artistGlyphPixels > 80,
            'Chinese & Japanese glyphs must draw crisp bright pixels (title=' + titleGlyphPixels + ', artist=' + artistGlyphPixels + ')');

        // C. Checkbox cycling + Charge detection + Charging widget lock + Charging speed hero meter
        r.render(model, { enabled: true, widgetMedia: false, widgetTrip: false }, 4200);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'off', 'both checkboxes unchecked -> right_widget off when not charging');
        assert.strictEqual(r.activeRightWidgetLayer(), null);

        const chgRaw = {
            wirePlugged: true, lscStatus: 'active',
            endHour: 23, endMin: 45, residualMin: 95, maxAmps: 16, targetSoc: 100, _shorePowerSince: 0,
        };
        const chgOn = computeChargingState(chgRaw, { speedKmh: 0, rpm: 0, hvKw: -3.5, soc: 68, stage: 'P' }, 5000);
        assert.strictEqual(chgOn.active, true);
        assert.strictEqual(chgOn.finishTimeText, '23:45');
        assert.strictEqual(chgOn.remainText, '1h 35m');
        assert.strictEqual(chgOn.chargeKw, 3.5);

        model.telemetry.hvKw = -3.5;
        model.telemetry.charging = chgOn;
        // Even with BOTH widgetMedia=false and widgetTrip=false, charging forces rightWidgetPage='charging'!
        r.render(model, { enabled: true, widgetMedia: false, widgetTrip: false }, 5100);
        assert.strictEqual(r.lastSummary.isCharging, true);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'charging', 'charging widget must auto-activate and cannot be turned off while charging');
        assert.strictEqual(r.layers.rw_aux.visible, true);
        assert.strictEqual(r.lastSummary.hero.value, '+3.5', 'below_speed must replace -- mi/kWh with charging speed +kW');
        assert.strictEqual(r.lastSummary.hero.bolt, true, 'charging speed hero must display lightning bolt');
        assert.strictEqual(r.lastSummary.hero.unit, 'kW');
        assert.strictEqual(r.lastSummary.subText, 'CHARGING 16A');

        // When car finishes/unplugs (not charging), charging widget automatically disables
        const chgOff = computeChargingState({ wirePlugged: false, lscStatus: 'done', _shorePowerSince: 0 }, { speedKmh: 0, rpm: 0, hvKw: 0.1, soc: 100, stage: 'P' }, 6000);
        assert.strictEqual(chgOff.active, false);
        model.telemetry.charging = chgOff;
        model.telemetry.hvKw = 0.2;
        r.render(model, { enabled: true, widgetMedia: false, widgetTrip: false }, 6100);
        assert.strictEqual(r.lastSummary.isCharging, false);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'off', 'charging widget must disable automatically when not charging');
        // Cycle 4: When media is paused/inactive (active: false), resolveRightWidgetPage must exclude 'media'
        // from the cycle (trip -> off -> trip) with ZERO duplicate consecutive pages!
        const { resolveRightWidgetPage } = require(path.join(APP_DIR, 'media_tracker'));
        const idleSettings = { widgetMedia: true, widgetTrip: true, widgetTpms: false };
        const p0 = resolveRightWidgetPage(idleSettings, { active: false, playing: false, bcStep: 0 }, false, 0);
        const p1 = resolveRightWidgetPage(idleSettings, { active: false, playing: false, bcStep: 1 }, false, 0);
        const p2 = resolveRightWidgetPage(idleSettings, { active: false, playing: false, bcStep: 2 }, false, 0);
        assert.deepStrictEqual([p0, p1, p2], ['trip', 'off', 'trip'], 'inactive media must cycle trip -> off -> trip without duplicate consecutive pages');

        // Cycle 5: Per-channel stalk isolation ('isc' vs 'isc_complete'), instant tap (heldMs >= 0),
        // cross-channel dedup (< 420ms), and immediate onBcClick listener!
        let bcCbCount = 0;
        const mtCh = new MediaTracker({ onBcClick: () => { bcCbCount++; } });
        mtCh.feedStalk({ operationColumnStalks: 0 }, 1000, 'isc');
        mtCh.feedStalk({ operationColumnStalks: 16 }, 1005, 'isc_complete'); // different baseline on complete channel!
        mtCh.feedStalk({ operationColumnStalks: 64 }, 1100, 'isc');
        mtCh.feedStalk({ operationColumnStalks: 0 }, 1105, 'isc'); // 5ms quick tap must still trigger!
        assert.strictEqual(mtCh.bcClicks, 1, 'isolated stalk channel must trigger even on fast 5ms pulse');
        assert.strictEqual(bcCbCount, 1, 'onBcClick listener must fire immediately on BC click');
        // Matching kombi_sel arriving 120ms later (< 420ms cross-source dedup) must NOT double-skip!
        mtCh.feedKombiSelection({ statusActivationInstrumentPackContent: 1, statusActivationInstrumentPackBC: 1 }, 900);
        assert.strictEqual(mtCh.feedKombiSelection({ statusActivationInstrumentPackContent: 2, statusActivationInstrumentPackBC: 2 }, 1220), false,
            'kombi_sel within 420ms of stalk_bc must dedup instead of double-cycling');
        // Genuine next press after >=1200ms cross-source window advances cleanly:
        assert.strictEqual(mtCh.feedKombiSelection({ statusActivationInstrumentPackContent: 3, statusActivationInstrumentPackBC: 3 }, 2400), true);
        assert.strictEqual(bcCbCount, 2);
        mtCh.stop();

        mt.stop();
    });

    /* 17. Lead-Car Headway HUD, 12V Battery SoC %, PHEV-Only HV Gauge SoC, Cabin Temp Car-Box & On-Demand Signal Gating */
    await test('Lead-car headway HUD, 12V SoC %, PHEV-only HV gauge SoC, cabin temp car-box, and dynamic on-demand signal teardown', async () => {
        // A. Pure signal decoders: 12V SoC %, Cabin Temp, and LeadVehicleTracker
        assert.strictEqual(decodeStatusBattery2({ conditionBatteryChargingCondition: 86 }), 86);
        assert.strictEqual(decodeStatusBattery2({ conditionBatteryChargingCondition: 0 }), 0);
        assert.strictEqual(decodeStatusBattery2({ conditionBatteryChargingCondition: 255 }), null, '255 invalid must return null');

        assert.strictEqual(decodeCabinTemp({ temperatureInside: 160 }), 22.0); // 160 * 0.1 + 6.0 = 22.0C (72F)
        assert.strictEqual(decodeCabinTemp({ temperatureInside: 146 }), 20.6); // Real G30 road-test raw=146 -> 20.6C (69F)
        assert.strictEqual(decodeCabinTemp({ temperatureInside: 154 }), 21.4); // Real G30 road-test raw=154 -> 21.4C (71F)
        assert.strictEqual(decodeCabinTemp({ temperatureInside: 0 }), 6.0);
        assert.strictEqual(decodeCabinTemp({ temperatureInside: 255 }), null, '255 invalid must return null');

        const lt = new LeadVehicleTracker();
        assert.strictEqual(lt.snapshot(100, 1000).active, false);
        // Feed DataFrontVehicle: 576 * 0.0625 = 36.0m at 72 km/h (20 m/s) -> 1.80s headway
        lt.feedDataFront({ frontVehicleObjectID: 7, frontVehicleGapX: 576, qualifierEventDataFunctionFrontVehicle: 0 }, 1000);
        let lSnap = lt.snapshot(72, 1050);
        assert.strictEqual(lSnap.active, true);
        assert(Math.abs(lSnap.gapM - 36.0) < 0.01);
        assert(Math.abs(lSnap.headwaySec - 1.8) < 0.02);

        // 500ms later, gap closes from 36.0m -> 31.0m (-5.0m in 0.5s = -10 m/s = -36 km/h closing)
        lt.feedDataFront({ frontVehicleObjectID: 7, frontVehicleGapX: 496, qualifierEventDataFunctionFrontVehicle: 0 }, 1500);
        lSnap = lt.snapshot(72, 1520);
        assert(lSnap.relSpeedKmh < -20, 'closing gap must yield negative relSpeedKmh, got ' + lSnap.relSpeedKmh);
        const hwFmt = formatLeadHeadwayParts(lSnap, unitsMod.US_PRESET, 'full');
        assert.strictEqual(hwFmt.primaryStr, '1.6s');
        assert(hwFmt.secDistStr.indexOf('ft') > 0);
        assert(hwFmt.deltaStr.indexOf('-') === 0 && hwFmt.deltaStr.indexOf('mph') > 0, 'closing speed must format in mph');

        // Below 12 km/h creep: headwaySec is null so primary readout shows distance cleanly instead of 9.9s noise
        const creepSnap = lt.snapshot(5, 1600);
        assert.strictEqual(creepSnap.headwaySec, null);
        const creepFmt = formatLeadHeadwayParts(creepSnap, unitsMod.METRIC_PRESET, 'compact');
        assert.strictEqual(creepFmt.primaryStr, '31 m');
        assert.strictEqual(creepFmt.secDistStr, '');
        assert.strictEqual(creepFmt.deltaStr, '');

        // Staleness > 2.5s or explicit EVENT_DATA_NOT_AVAILABLE clears lead vehicle immediately
        assert.strictEqual(lt.snapshot(72, 4200).active, false, 'stale radar data >2.5s must auto-hide');
        lt.feedDataFront({ frontVehicleObjectID: 7, frontVehicleGapX: 400, qualifierEventDataFunctionFrontVehicle: 0 }, 4500);
        assert.strictEqual(lt.snapshot(72, 4550).active, true);
        lt.feedDataFront({ frontVehicleObjectID: 255, frontVehicleGapX: 4095, qualifierEventDataFunctionFrontVehicle: 2 }, 4600);
        assert.strictEqual(lt.snapshot(72, 4620).active, false, 'EVENT_DATA_NOT_AVAILABLE must clear lead vehicle immediately');

        // B. OverlayRenderer: PHEV-only hv_soc_gauge, cabin_temp toggle, and hud_headway geometry across nudges
        const r = new OverlayRenderer({ allowPanel: true });
        const phevModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 96, rpm: 0, hvKw: 14.0, soc: 68, soc12: 86, v12: 14.0, cabinTempC: 22.0,
                stage: 'D', program: 'D', gear: 6,
                leadVehicle: { active: true, gapM: 32.0, headwaySec: 1.2, relSpeedKmh: -11.0, status: 'ok' },
            },
        };

        [-40, 0, 40].forEach((nudge) => {
            r.render(phevModel, { enabled: true, hudHeadway: 'full', hudNudgeX: nudge, hudNudgeY: nudge }, 5000);
            const hwL = r.layers.hud_headway;
            assert(hwL && hwL.visible, 'hud_headway must be visible when leadVehicle.active=true');
            const hudIssues = visible.check([{ id: 'hud_headway', x: hwL.rect.x, y: hwL.rect.y, w: hwL.rect.w, h: hwL.rect.h }], 'hud');
            assert.strictEqual(hudIssues.length, 0, 'hud_headway must pass visible.check at nudge=' + nudge + ': ' + hudIssues.join(', '));
            assert(hwL.rect.y + hwL.rect.h <= visible.HUD_ACC_ASSIST[1], 'hud_headway must stay strictly above ACC y=202');
            assert(hwL.rect.x + hwL.rect.w < visible.HUD_STOCK_NAV[0], 'hud_headway must stay strictly left of HUD nav x=405');
        });

        // Turning off hudHeadway or having no lead car hides hud_headway
        r.render(phevModel, { enabled: true, hudHeadway: 'off' }, 5100);
        assert.strictEqual(r.layers.hud_headway.visible, false, 'hudHeadway=off must hide hud_headway');

        // PHEV vs ICE: hv_soc_gauge MUST be hidden on ICE cars even if soc were present!
        assert.strictEqual(r.layers.hv_soc_gauge.visible, true, 'PHEV must show hv_soc_gauge');
        const iceModel = Object.assign({}, phevModel, {
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
        });
        r.render(iceModel, { enabled: true, hvSocGauge: true }, 5200);
        assert.strictEqual(r.layers.hv_soc_gauge.visible, false, 'ICE cars must NEVER render hv_soc_gauge over their oil-temp gauge');

        // Turning off cabinTempDisplay hides cabin_temp
        r.render(phevModel, { enabled: true, cabinTempDisplay: false, hvSocGauge: false }, 5300);
        assert.strictEqual(r.layers.cabin_temp.visible, false, 'cabinTempDisplay=false must hide cabin_temp');
        assert.strictEqual(r.layers.hv_soc_gauge.visible, false, 'hvSocGauge=false must hide hv_soc_gauge');

        // C. Strict On-Demand Subscription Gating (`SignalHub.syncDemand` tears down disabled SOME/IP watchers)
        const watched = {};
        const shutdownCounts = {};
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const fakeSignals = {
            watch(iface) {
                watched[iface] = (watched[iface] || 0) + 1;
                return Promise.resolve({
                    iface,
                    available: true,
                    shutdown() {
                        shutdownCounts[iface] = (shutdownCounts[iface] || 0) + 1;
                        return Promise.resolve();
                    },
                });
            },
        };
        const settingsValues = {
            enabled: true,
            demo: 'off',
            displayTarget: 'both',
            hudHeadway: 'full',
            cabinTempDisplay: true,
            widgetMedia: true,
            widgetTrip: true,
        };
        const demandHub = new SignalHub({
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: appSpec,
            settings: { values: settingsValues, get: (k) => settingsValues[k] },
            signals: fakeSignals,
        }, { noDiag: true, ipcDir: path.join(os.tmpdir(), 'no-ipc-demand-' + process.pid) });

        demandHub.start();
        await new Promise((res) => setTimeout(res, 25));
        assert.strictEqual(demandHub.activeWatchers().gapAhead, true);
        assert.strictEqual(demandHub.activeWatchers().climate, true);
        assert.strictEqual(demandHub.activeWatchers().climateMaster, true);
        assert.strictEqual(demandHub.activeWatchers().media, true);
        assert.strictEqual(watched['de.bmw.dass.GapVehicleAhead'], 1);
        assert.strictEqual(watched['de.bmw.infotainment.climate.Climate2'], 1);
        assert.strictEqual(watched['de.bmw.infotainment.climate.climatemaster.ClimateMaster'], 1);

        // Turn OFF hudHeadway, cabinTempDisplay, and right-wing widgets -> proxies MUST shut down!
        settingsValues.hudHeadway = 'off';
        settingsValues.cabinTempDisplay = false;
        settingsValues.widgetMedia = false;
        settingsValues.widgetTrip = false;
        demandHub.syncDemand(settingsValues, { diagVisible: false });
        await new Promise((res) => setTimeout(res, 25));
        assert.strictEqual(demandHub.activeWatchers().gapAhead, false);
        assert.strictEqual(demandHub.activeWatchers().climate, false);
        assert.strictEqual(demandHub.activeWatchers().climateMaster, false);
        assert.strictEqual(demandHub.activeWatchers().media, false);
        assert.strictEqual(shutdownCounts['de.bmw.dass.GapVehicleAhead'], 1, 'GapVehicleAhead proxy must be shut down when hudHeadway=off');
        assert.strictEqual(shutdownCounts['de.bmw.infotainment.climate.Climate2'], 1, 'Climate2 proxy must be shut down when cabinTempDisplay=false');
        assert.strictEqual(shutdownCounts['de.bmw.infotainment.climate.climatemaster.ClimateMaster'], 1, 'ClimateMaster proxy must be shut down when cabinTempDisplay=false');
        assert.strictEqual(shutdownCounts['de.bmw.infotainment.hmi.hmimediastate.HmiMediaState'], 1, 'HmiMediaState proxy must be shut down when right widgets are off');

        // Re-enabling hudHeadway & cabinTempDisplay cleanly re-subscribes
        settingsValues.hudHeadway = 'compact';
        settingsValues.cabinTempDisplay = true;
        demandHub.syncDemand(settingsValues, { diagVisible: false });
        await new Promise((res) => setTimeout(res, 25));
        assert.strictEqual(demandHub.activeWatchers().gapAhead, true);
        assert.strictEqual(demandHub.activeWatchers().climate, true);
        assert.strictEqual(demandHub.activeWatchers().climateMaster, true);
        assert.strictEqual(watched['de.bmw.dass.GapVehicleAhead'], 2);
        assert.strictEqual(watched['de.bmw.infotainment.climate.Climate2'], 2);
        assert.strictEqual(watched['de.bmw.infotainment.climate.climatemaster.ClimateMaster'], 2);

        demandHub.stop();
    });

    /* 18. BMW MainApp & MGU Store OAP Package Manifest + JS Entry Validation */
    await test('OAP package manifest, RHMI XML/JSON parity, and JS entry validation (MainApp installer rules)', () => {
        const srcDir = path.join(ROOT, 'dist', 'id7_cockpit_plus', 'source');
        if (!fs.existsSync(srcDir)) {
            if (process.env.CI || process.env.REQUIRE_DIST === '1') {
                throw new Error('dist/id7_cockpit_plus/source must exist (run build.py --stub-sdk id7_cockpit_plus first)');
            }
            console.log('  SKIP built OAP package manifest validation (dist/id7_cockpit_plus not built locally without Python 3)');
            return;
        }

        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const pkg = JSON.parse(fs.readFileSync(path.join(srcDir, 'package.json'), 'utf8'));

        // MainApp package.json manifest schema & JS entry point requirements
        assert.strictEqual(pkg.name, 'id7_cockpit_plus');
        assert.strictEqual(pkg.version, appSpec.version);
        assert(/^\d+\.\d+\.\d+$/.test(pkg.version), 'package.json version must be strict x.y.z semver');
        assert.strictEqual(pkg.main, 'javascript/app.js', 'package.json MUST declare main: "javascript/app.js" for MainApp');
        assert(fs.statSync(path.join(srcDir, pkg.main)).isFile(), 'package.json main entry file must exist in package');
        assert.strictEqual(pkg.private, false, 'package.json must set private: false');
        assert(typeof pkg.author === 'string' && pkg.author.length > 0, 'package.json must carry string author');
        assert(typeof pkg.license === 'string' && pkg.license.length > 0, 'package.json must carry string license');
        assert(pkg.engines && typeof pkg.engines.node === 'string', 'package.json must carry engines.node');
        assert.strictEqual(pkg.mguAppStartType, 'autostart', 'id7_cockpit_plus must declare mguAppStartType: "autostart"');
        assert.deepStrictEqual(pkg.mguHmi, ['ID7']);

        const oap = pkg.oapAppSettings;
        assert(oap && typeof oap === 'object', 'oapAppSettings must be present');
        assert.strictEqual(oap.someipManifest, 'manifest.json');
        assert(/^[A-Z0-9]{4}$/.test(oap.loggingId), 'oapAppSettings.loggingId must be 4 uppercase chars');

        // permissions.json & npm-shrinkwrap.json
        const perms = JSON.parse(fs.readFileSync(path.join(srcDir, 'permissions.json'), 'utf8'));
        assert(Array.isArray(perms.masterAccessTable) && Array.isArray(perms.masterRegistrationTable),
            'permissions.json must define masterAccessTable and masterRegistrationTable');
        const shrink = JSON.parse(fs.readFileSync(path.join(srcDir, 'npm-shrinkwrap.json'), 'utf8'));
        assert.strictEqual(shrink.name, pkg.name);
        assert.strictEqual(shrink.version, pkg.version);

        // SOME/IP manifest.json (+ local G30 interface catalog check when available)
        const manifest = JSON.parse(fs.readFileSync(path.join(srcDir, 'manifest.json'), 'utf8'));
        assert(manifest.proxies && typeof manifest.proxies === 'object');
        assert(manifest.services && typeof manifest.services === 'object');

        const g30CatalogPath = path.join(ROOT, 'design', 'resources', 'g30-someip-interfaces.json');
        if (fs.existsSync(g30CatalogPath)) {
            const rawCat = fs.readFileSync(g30CatalogPath, 'utf8');
            const db = JSON.parse(rawCat.slice(rawCat.indexOf('{')));
            const problems = [];
            const members = (ifData, key, depth) => {
                const base = ifData.extends && depth < 20 ? db.interfaces[ifData.extends] : null;
                return Object.assign({}, base ? members(base, key, depth + 1) : {}, ifData[key]);
            };
            Object.keys(manifest.proxies).forEach((id) => {
                const ifData = db.interfaces[id];
                if (!ifData) { problems.push(id + ': missing interface'); return; }
                const cfg = manifest.proxies[id];
                if (cfg === '*') return;
                const inst = cfg.instances;
                if (inst && inst !== '*') {
                    (Array.isArray(inst) ? inst : [inst]).forEach((n) => {
                        if (!/\$\{userId\}/.test(n) && !(db.instanceIDs[id] && db.instanceIDs[id][n])) {
                            problems.push(id + ': missing instance ' + n);
                        }
                    });
                }
                const fields = members(ifData, 'fields', 0);
                Object.keys(cfg.attributes || {}).forEach((fn) => {
                    const fd = fields[fn];
                    if (!fd) { problems.push(id + ': missing field ' + fn); return; }
                    const mode = String(cfg.attributes[fn]);
                    [['r', 'getter'], ['w', 'setter'], ['s', 'notifier']].forEach((pair) => {
                        if (mode.indexOf(pair[0]) >= 0 && !fd[pair[1]]) {
                            problems.push(id + '.' + fn + ': missing ' + pair[1]);
                        }
                    });
                });
                const methods = members(ifData, 'methods', 0);
                (cfg.methods || []).forEach((mn) => { if (!methods[mn]) problems.push(id + ': missing method ' + mn); });
                const events = members(ifData, 'events', 0);
                (cfg.broadcasts || []).forEach((bn) => { if (!events[bn]) problems.push(id + ': missing broadcast ' + bn); });
            });
            assert.deepStrictEqual(problems, [], 'SOME/IP manifest problems against G30 catalog: ' + problems.join('; '));
        }

        // RHMI application.xml <-> uiDescription.json parity
        const id7Dir = path.join(srcDir, 'rhmiData', 'uiDescriptions', 'ID7');
        const xml = fs.readFileSync(path.join(id7Dir, 'application.xml'), 'utf8');
        const uiDesc = JSON.parse(fs.readFileSync(path.join(id7Dir, 'uiDescription.json'), 'utf8'));
        assert.strictEqual(uiDesc.schemaVersion, '1.3.0');
        assert(xml.indexOf('<property id="1"') < 0, 'application.xml should not emit custom property id="1" on stock widgets');

        // Compile-check every packaged .js file as a CommonJS module (as oap_link.nodeCheck does)
        const walkJs = (dir, acc) => {
            fs.readdirSync(dir).forEach((n) => {
                const p = path.join(dir, n);
                if (fs.statSync(p).isDirectory()) walkJs(p, acc);
                else if (n.endsWith('.js')) acc.push(p);
            });
            return acc;
        };
        const packagedJs = walkJs(srcDir, []);
        assert(packagedJs.length >= 20);
        packagedJs.forEach((f) => {
            const text = fs.readFileSync(f, 'utf8');
            new vm.Script(Module.wrap(text), { filename: f });
        });
    });

    /* 19. v0.8.2: Cabin Temp Option A + HVAC Mode Color Coding & Non-Redundant Charging Widget */
    await test('v0.8.2: Cabin Temp Option A + HVAC color coding (AC blue, Fan white, Heating orange) & de-duplicated Charging widget', () => {
        // A. HVAC thermal mode classifier (Climate2 + ClimateMaster)
        let hs = createHvacState();
        assert.strictEqual(resolveHvacMode(hs, 22.0), null, 'empty HVAC state must return null (white fallback)');

        // Summer AC cooling: ClimateMaster ON + AC ON + target 20C while cabin is 25C
        feedHvacClimateMaster(hs, 'statusClimateSystemOn', [{ operationZone: 'DRIVER', airConditioningOn: true }]);
        feedHvacClimateMaster(hs, 'statusAirCondAC', [{ operationZone: 'DRIVER', acButton: true }]);
        feedHvacClimateMaster(hs, 'statusTemperature', [{ operationZone: 'DRIVER', targetTemperature: 20.0 }]);
        assert.strictEqual(resolveHvacMode(hs, 25.0), 'cooling');

        // Winter AUTO cabin warming: AC dehumidifier button stays ON, but cabin is 15.5C and target is 21.5C -> MUST be 'heating' (orange)!
        feedHvacClimateMaster(hs, 'statusTemperature', [{ operationZone: 'DRIVER', targetTemperature: 21.5 }]);
        assert.strictEqual(resolveHvacMode(hs, 15.5), 'heating', 'winter AUTO heating with AC dehumidifier on must classify as heating');

        // Fan-only ventilation: AC button OFF, target near cabin temp -> 'fan' (white)
        feedHvacClimateMaster(hs, 'statusAirCondAC', [{ operationZone: 'DRIVER', acButton: false }]);
        feedHvacClimate2(hs, 'statusAirConditionDRStatus', { statusBlowerSettingDR: 4, statusAirInjectionManifoldProgramDR: 'VENT' });
        assert.strictEqual(resolveHvacMode(hs, 21.2), 'fan');

        // Front Defrost / HI override -> 'heating'; MAX AC override -> 'cooling'; System OFF -> 'off'
        feedHvacClimate2(hs, 'statusACFrontFunctions', { statusDefrost: 'DEFROST_EIN' });
        assert.strictEqual(resolveHvacMode(hs, 21.2), 'heating');
        feedHvacClimate2(hs, 'statusACFrontFunctions', { statusDefrost: 'DEFROST_AUS' });
        feedHvacClimateMaster(hs, 'statusAirCondMaxAC', [{ operationZone: 'DRIVER', maxAirConditioning: true }]);
        assert.strictEqual(resolveHvacMode(hs, 21.2), 'cooling');
        feedHvacClimateMaster(hs, 'statusClimateSystemOn', [{ operationZone: 'DRIVER', airConditioningOn: false }]);
        assert.strictEqual(resolveHvacMode(hs, 21.2), 'off');

        // B. Cabin Temp Option A pixel colors (Blue for cooling, White for fan/unknown, Orange for heating)
        assert.strictEqual(cabinHvacPalette('cooling').val, '#5bc8ff');
        assert.strictEqual(cabinHvacPalette('heating').val, '#ff9f43');
        assert.strictEqual(cabinHvacPalette('fan').val, '#f2f5fa');
        assert.strictEqual(cabinHvacPalette(null).val, '#f2f5fa');

        const r = new OverlayRenderer({ allowPanel: true });
        const countValuePixels = (cv) => {
            let blue = 0, orange = 0, white = 0;
            for (let y = 24; y <= 45; y++) {
                for (let x = 4; x < cv.w - 2; x++) {
                    const o = (y * cv.w + x) * 4;
                    const pr = cv.d[o], pg = cv.d[o + 1], pb = cv.d[o + 2], pa = cv.d[o + 3];
                    if (pa < 200) continue;
                    if (pb > pr + 60 && pg > 140) blue++;
                    else if (pr > pb + 90 && pg > 110) orange++;
                    else if (pr > 220 && pg > 220 && pb > 220) white++;
                }
            }
            return { blue, orange, white };
        };

        const baseModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 72, rpm: 0, hvKw: 12.0, hvVolts: 364, soc: 68, soc12: 86, v12: 14.0,
                cabinTempC: 22.0, cabinHvacMode: 'cooling', stage: 'D', program: 'D', gear: 6,
            },
        };

        r.render(baseModel, { enabled: true }, 7000);
        const pxCool = countValuePixels(r.layers.cabin_temp.cv);
        assert(pxCool.blue > 40 && pxCool.orange === 0, 'AC cooling must render blue cabin temp value pixels, got ' + JSON.stringify(pxCool));

        baseModel.telemetry.cabinHvacMode = 'heating';
        r.render(baseModel, { enabled: true }, 7100);
        const pxHeat = countValuePixels(r.layers.cabin_temp.cv);
        assert(pxHeat.orange > 40 && pxHeat.blue === 0, 'Heating must render orange cabin temp value pixels, got ' + JSON.stringify(pxHeat));

        baseModel.telemetry.cabinHvacMode = 'fan';
        r.render(baseModel, { enabled: true }, 7200);
        const pxFan = countValuePixels(r.layers.cabin_temp.cv);
        assert(pxFan.white > 40 && pxFan.blue === 0 && pxFan.orange === 0, 'Fan-only must render white cabin temp value pixels, got ' + JSON.stringify(pxFan));

        // C. Session addedKwh integration & Non-Redundant Charging Widget clearance above world y = 550
        const chgRaw = { wirePlugged: true, plugLocked: true, phases: 1, lscStatus: 'active', endHour: 16, endMin: 35, residualMin: 129, targetSoc: 100 };
        let cState = computeChargingState(chgRaw, { speedKmh: 0, rpm: 0, hvKw: -3.6, soc: 70, stage: 'P' }, 10000);
        assert.strictEqual(cState.active, true);
        assert.strictEqual(cState.plugLocked, true);
        assert.strictEqual(cState.phases, 1);
        // 10 seconds later at 3.6 kW = +0.01 kWh; plus SoC rising 70 -> 80% (~1.08 kWh)
        cState = computeChargingState(chgRaw, { speedKmh: 0, rpm: 0, hvKw: -3.6, soc: 80, stage: 'P' }, 20000);
        assert(cState.addedKwh > 1.0, 'session addedKwh must track charging energy, got ' + cState.addedKwh);

        const chgModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: null, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 0, rpm: 0, hvKw: -3.6, hvVolts: 396, battTempC: 24.5, soc: 80, soc12: 91,
                cabinTempC: 21.0, cabinHvacMode: null, stage: 'P', program: 'D', gear: 0,
                charging: cState,
            },
        };
        r.render(chgModel, { enabled: true }, 20100);
        const rwCv = r.layers.rw_aux.cv;
        let heroClockPixels = 0;
        let lowerGridPixels = 0;
        let belowSafeZonePixels = 0;
        for (let y = 170; y <= 232; y++) {
            for (let x = 60; x <= 312; x++) {
                if (rwCv.d[(y * rwCv.w + x) * 4 + 3] > 200) heroClockPixels++;
            }
        }
        for (let y = 298; y <= 416; y++) {
            for (let x = 28; x <= 346; x++) {
                if (rwCv.d[(y * rwCv.w + x) * 4 + 3] > 200) lowerGridPixels++;
            }
        }
        // World y = 550 corresponds to ry = 550 - 88 = 462; verify ry >= 428 has ZERO pixels!
        for (let y = 428; y < rwCv.h; y++) {
            for (let x = 0; x < rwCv.w; x++) {
                if (rwCv.d[(y * rwCv.w + x) * 4 + 3] > 0) belowSafeZonePixels++;
            }
        }
        assert(heroClockPixels > 800, 'enlarged 68px finish clock must paint substantial hero pixels, got ' + heroClockPixels);
        assert(lowerGridPixels > 500, 'non-redundant 2x2 charging grid must populate lower deck, got ' + lowerGridPixels);
        assert.strictEqual(belowSafeZonePixels, 0, 'charging widget must leave ry >= 428 (world y >= 516) 100% clear of stock range labels');

        // Unplugging resets session addedKwh cleanly
        chgRaw.wirePlugged = false;
        chgRaw.plugLocked = false;
        chgRaw.lscStatus = 'done';
        const cUnplugged = computeChargingState(chgRaw, { speedKmh: 0, rpm: 0, hvKw: 0, soc: 80, stage: 'P' }, 25000);
        assert.strictEqual(cUnplugged.active, false);
        assert.strictEqual(cUnplugged.addedKwh, null);
    });

    /* 20. v0.8.3: Local Timezone Finish Clock, Smoothed Charging ETA, BC Cycling While Charging, Larger Media & Alert Preview */
    await test('v0.8.3: Local timezone Est. Finish (PST vs UTC), smoothed ETA, BC cycling while charging & alert preview', () => {
        // A. Timezone offset from car clock (13:44 PST when UTC is 21:44 -> -480 min)
        const utc2144 = Date.UTC(2026, 10, 19, 21, 44, 0); // Nov 19, 2026 21:44 UTC = 13:44 PST
        assert.strictEqual(calcCarClockOffsetMin(13, 44, utc2144), -480);
        assert.strictEqual(calcCarClockOffsetMin(22, 44, utc2144), 60);

        // With 85 min remaining at 13:44 PST (21:44 UTC), Est. Finish MUST be 15:09 (NEVER 23:09 UTC!)
        const tzRaw = { wirePlugged: true, plugLocked: true, lscStatus: 'active', residualMin: 85, targetSoc: 100 };
        const tzState = computeChargingState(tzRaw, { speedKmh: 0, rpm: 0, hvKw: -2.8, soc: 63, stage: 'P', localOffsetMin: -480 }, utc2144);
        assert.strictEqual(tzState.remainText, '1h 25m');
        assert.strictEqual(tzState.finishTimeText, '15:09', 'Est. Finish must use car local timezone (15:09 PST, not 23:09 UTC)');

        // B. Fallback ETA smoothing: brief 1-second dip from 2.8 kW -> 1.4 kW must NOT double remainMin!
        const smRaw = { wirePlugged: true, lscStatus: 'active', targetSoc: 100 };
        const s0 = computeChargingState(smRaw, { speedKmh: 0, rpm: 0, hvKw: -2.8, soc: 63, stage: 'P', localOffsetMin: -480 }, utc2144);
        const s1 = computeChargingState(smRaw, { speedKmh: 0, rpm: 0, hvKw: -1.4, soc: 63, stage: 'P', localOffsetMin: -480 }, utc2144 + 1000);
        assert(Math.abs(s1.remainMin - s0.remainMin) <= 4,
            'brief 1s kW dip must be smoothed in ETA (s0=' + s0.remainMin + ', s1=' + s1.remainMin + ')');

        // C. BC button cycles Charging -> Media -> Trip -> Off -> Charging while plugged in!
        const r = new OverlayRenderer({ allowPanel: true });
        const model = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: null, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 0, rpm: 0, hvKw: -2.8, hvVolts: 396, battTempC: 24.0, soc: 72, soc12: 91,
                cabinTempC: 20.0, stage: 'P', program: 'D', gear: 0,
                media: { active: true, playing: true, title: 'Finally, a Vaccine for...', artist: 'The Daily - Subscriber Feed', elapsedSec: 120, totalSec: 723, remainSec: 603, frac: 0.17, bcStep: 5 },
                charging: tzState,
            },
        };
        const opts = { enabled: true, widgetMedia: true, widgetTrip: true };
        r.render(model, opts, 1000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'charging', 'charging must auto-open on charging widget');
        model.telemetry.media.bcStep = 6;
        r.render(model, opts, 1200);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media', '1st BC click while charging must switch to media');
        model.telemetry.media.bcStep = 7;
        r.render(model, opts, 1400);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'trip', '2nd BC click while charging must switch to trip');
        model.telemetry.media.bcStep = 8;
        r.render(model, opts, 1600);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'off', '3rd BC click while charging must hide right widget');
        model.telemetry.media.bcStep = 9;
        r.render(model, opts, 1800);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'charging', '4th BC click must cycle back to charging');

        // D. Smart alert preview auto-switches right_widget to 'tpms' & HUD (and NEVER draws tiny text on brake_rail)
        model.previewAlert = {
            id: 'tpms', severity: 'red', corner: 'FL', seq: 1,
            label: 'FL 21psi', hudText: 'Tire Pressure Critical', title: 'TIRE FLAT - CRITICAL',
            detail: 'Front Left: 21 psi (Target 35 psi)',
        };
        r.render(model, opts, 2000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'tpms', 'previewAlert must auto-switch right_widget to tpms alert view');
        assert.strictEqual(r.layers.brake_rail.visible, false, 'brake_rail must stay hidden in Park without tiny alert text');
    });

    /* 21. v0.8.5: Highway Shields (US-101, I-880, CA-85) in HUD Nav + Calibrated Right-Wing Gauge Backdrop */
    await test('v0.8.5: HUD highway shield extraction (US-101, I-880, CA-85), vector shield rendering & calibrated gauge backdrop', () => {
        const { decodeDescription } = require(path.join(APP_DIR, 'nav_tracker'));
        const { drawHudRoadBanner, ROAD_W, ROAD_H } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const { buildStockBackdrop } = require(path.join(APP_DIR, 'image_decode'));
        const { Canvas } = require('./kit/canvas');

        // A. Text extraction: Exit + US-101
        const d1 = decodeDescription({ description: { elements: [{ text: 'Exit 399A US-101 N Bayshore Fwy' }] } }, true);
        assert.strictEqual(d1.exitBadge, '399A');
        assert.deepStrictEqual(d1.shields, [{ kind: 'us', num: '101' }]);
        assert.strictEqual(d1.road, 'N Bayshore Fwy');

        // B. Text extraction: Interstate + State Route interchange
        const d2 = decodeDescription({ description: { elements: [{ text: 'I-880 N / CA-237 W' }] } }, false);
        assert.deepStrictEqual(d2.shields, [{ kind: 'interstate', num: '880' }, { kind: 'state', num: '237' }]);

        // C. Native BMW el.icon objects (Exit icon + Interstate icon + street text)
        const d3 = decodeDescription({
            description: {
                elements: [
                    { icon: { text: '12B' } },
                    { icon: { type: 'INTERSTATE', text: '280' } },
                    { text: 'North / Wolfe Rd' },
                ],
            },
        }, true);
        assert.strictEqual(d3.exitBadge, '12B');
        assert.deepStrictEqual(d3.shields, [{ kind: 'interstate', num: '280' }]);
        assert.strictEqual(d3.road, 'North / Wolfe Rd');

        // D. Must NOT false-trigger on plain street addresses
        const d4 = decodeDescription({ description: { elements: [{ text: '101 Main St' }] } }, false);
        assert.deepStrictEqual(d4.shields, []);
        assert.strictEqual(d4.road, '101 Main St');

        // E. Vector shield rendering produces red/blue Interstate pixels + white US shield pixels + green State pixels
        const cv = new Canvas(ROAD_W, ROAD_H);
        const ok = drawHudRoadBanner(cv, {
            exitBadge: '399A',
            shields: [{ kind: 'interstate', num: '880' }, { kind: 'us', num: '101' }],
            road: 'N Bayshore Fwy',
        });
        assert.strictEqual(ok, true);
        let redPx = 0, bluePx = 0, greenPx = 0, whitePx = 0;
        for (let i = 0; i < cv.d.length; i += 4) {
            if (cv.d[i + 3] < 200) continue;
            const r0 = cv.d[i], g0 = cv.d[i + 1], b0 = cv.d[i + 2];
            if (r0 > 180 && g0 < 80 && b0 < 80) redPx++;
            else if (b0 > 180 && r0 < 70 && g0 < 120) bluePx++;
            else if (g0 > 110 && r0 < 60 && b0 < 90) greenPx++;
            else if (r0 > 220 && g0 > 220 && b0 > 220) whitePx++;
        }
        assert(redPx > 40 && bluePx > 120, 'Interstate shield must paint red crown + royal blue body (red=' + redPx + ', blue=' + bluePx + ')');
        assert(greenPx > 120, 'Exit badge must paint green body');
        assert(whitePx > 200, 'US shield + road text must paint bright white pixels');

        // F. Homography-calibrated G30 right-wing backdrop covers pointed top-left eyebrow tip (1248, 96),
        //    trims top-right bezel purple zone (1560, 122), fills mid-right cyan bezel (1755, 355),
        //    and trims bottom '100 %' / 'Power %' strip (1560, 610 === 0 while 1560, 592 > 20).
        const cov = { w: 176, h: 176, d: Buffer.alloc(176 * 176 * 4, 220) };
        const bg = buildStockBackdrop(cov, 536, 520, { ox: 1244, oy: 88, vx: 220, vy: 252 });
        const alphaAt = (wx, wy) => bg[((wy - 88) * 536 + (wx - 1244)) * 4 + 3];
        assert(alphaAt(1248, 96) > 20, 'backdrop must fill pointed top-left eyebrow tip at (1248, 96)');
        assert.strictEqual(alphaAt(1560, 122), 0, 'backdrop must NOT exceed top-right bezel at (1560, 122)');
        assert(alphaAt(1768, 355) > 20, 'backdrop must fill mid-right bezel curve out to (1768, 355)');
        assert.strictEqual(alphaAt(1776, 355), 0, 'backdrop must NOT spill past outer-right bezel at (1776, 355)');
        assert.strictEqual(alphaAt(1400, 600), 0, 'backdrop must NOT spill onto bottom-left map at (1400, 600)');
        assert(alphaAt(1560, 592) > 20, 'backdrop must reach bottom-right gauge curve at (1560, 592)');
        assert.strictEqual(alphaAt(1560, 606), 0, 'backdrop must stop cleanly above Power % / 100% strip at y>=604');
    });

    /* 22. v0.8.6: Two-Level Stacked HUD Lane Guidance & Promotion Slide-Down Animation */
    await test('v0.8.6: Two-level stacked HUD lane guidance (rows[0]+rows[1]), dtd ordering & promotion animation', () => {
        const { NavTracker, decodeLanes } = require(path.join(APP_DIR, 'nav_tracker'));
        const { drawHudNav, hudNavKey, NW, NH } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const { Canvas } = require('./kit/canvas');

        const rowImmediate = {
            uid: '10',
            distanceToDestination: 5200,
            lanes: [
                { directionToFollow: 'NONE', otherDirections: [], isHighlighted: false, additionalLaneInfo: 'HOV' },
                { directionToFollow: 'STRAIGHT_ON', otherDirections: [], isHighlighted: true, additionalLaneInfo: 'NONE' },
                { directionToFollow: 'STRAIGHT_ON', otherDirections: [], isHighlighted: true, additionalLaneInfo: 'NONE' },
                { directionToFollow: 'STRAIGHT_ON', otherDirections: ['RIGHT'], isHighlighted: true, additionalLaneInfo: 'NONE' },
            ],
            laneMarkers: ['SOLID', 'SOLID', 'DASHED', 'DASHED', 'SOLID'],
            recommendedCarPositionLaneIndex: 2,
        };
        const rowUpcoming = {
            uid: '11',
            distanceToDestination: 4700,
            lanes: [
                { directionToFollow: 'NONE', otherDirections: ['STRAIGHT_ON'], isHighlighted: false, additionalLaneInfo: 'NONE' },
                { directionToFollow: 'NONE', otherDirections: ['STRAIGHT_ON'], isHighlighted: false, additionalLaneInfo: 'NONE' },
                { directionToFollow: 'SLIGHT_RIGHT', otherDirections: [], isHighlighted: true, additionalLaneInfo: 'NONE' },
                { directionToFollow: 'RIGHT', otherDirections: [], isHighlighted: true, additionalLaneInfo: 'NONE' },
            ],
            laneMarkers: ['SOLID', 'DASHED', 'DASHED', 'DASHED', 'SOLID'],
            recommendedCarPositionLaneIndex: 3,
        };

        // A. Multi-row decoding self-orders by distanceToDestination (larger dtd = immediate lower row)
        const decReversed = decodeLanes({ rows: [rowUpcoming, rowImmediate] });
        assert(decReversed && decReversed.uid === '10' && decReversed.next && decReversed.next.uid === '11',
            'decodeLanes must place larger dtd row in primary lower slot and smaller dtd row in upper next slot');

        // B. NavTracker tracks 2 stacked rows and fires promotion animation when upper row promotes into lower row
        const nt = new NavTracker({ crStatusPath: '/nonexistent/cr', wazeStatusPath: '/nonexistent/woc' });
        nt.feedField('guidance', 'guidanceState', 'ACTIVE', 1000);
        nt.feedField('guidance', 'conclusiveDart', {
            maneuver: {
                branch: {
                    branchType: 'HIGHWAY_OUT_RIGHT',
                    formattedDistance: { distance: '0.4', unit: 'MILE_US' },
                    description: { elements: [{ text: 'Exit 399A US-101 N Bayshore Fwy' }] },
                },
            },
        }, 1050);
        nt.feedField('guidance', 'currentLaneGuiding', { rows: [rowImmediate, rowUpcoming] }, 1100);
        const snapStacked = nt.snapshot(20000, 1150);
        assert.strictEqual(snapStacked.hasStackedLanes, true);
        assert.strictEqual(snapStacked.laneAnimating, false);
        assert(snapStacked.summary.indexOf('[4+4 lanes]') >= 0, 'summary should note stacked lane counts, got ' + snapStacked.summary);

        // Drive past first split: rowImmediate disappears, rowUpcoming promotes to rows[0]!
        nt.feedField('guidance', 'currentLaneGuiding', { rows: [rowUpcoming] }, 2000);
        const snapAnimMid = nt.snapshot(20200, 2210);
        assert.strictEqual(snapAnimMid.laneAnimating, true, 'promotion must trigger laneAnimating=true');
        assert(snapAnimMid.show.lanes.anim && snapAnimMid.show.lanes.anim.t > 0.4 && snapAnimMid.show.lanes.anim.t < 0.6);
        assert(snapAnimMid.show.lanes.anim.droppedRow && snapAnimMid.show.lanes.anim.droppedRow.lanes.length === 4);

        // After 420 ms, promotion animation finishes cleanly
        const snapAnimDone = nt.snapshot(20600, 2500);
        assert.strictEqual(snapAnimDone.laneAnimating, false, 'promotion animation must finish cleanly after 420ms');
        assert.strictEqual(snapAnimDone.hasStackedLanes, false);

        // C. Stacked renderer paints both upper tucked tier (y=137..167) and lower primary tier (y=175..225)
        const cvStacked = new Canvas(NW, NH);
        drawHudNav(cvStacked, snapStacked.show, { hideRoad: true });
        let upperLit = 0, lowerLit = 0;
        for (let py = 136; py <= 167; py++) {
            for (let px = 20; px < NW - 20; px++) {
                if (cvStacked.d[(py * NW + px) * 4 + 3] > 80) upperLit++;
            }
        }
        for (let py = 175; py <= 226; py++) {
            for (let px = 20; px < NW - 20; px++) {
                if (cvStacked.d[(py * NW + px) * 4 + 3] > 140) lowerLit++;
            }
        }
        assert(upperLit > 80, 'upper tucked lane row must render visible pixels (got ' + upperLit + ')');
        assert(lowerLit > 200, 'lower primary lane row must render visible pixels (got ' + lowerLit + ')');

        // D. Animation frames produce distinct hudNavKey values & render cleanly
        const kMid = hudNavKey(snapAnimMid.show);
        const kDone = hudNavKey(snapAnimDone.show);
        assert.notStrictEqual(kMid, kDone, 'mid-animation and steady-state must produce distinct hudNavKey');
        const cvAnim = new Canvas(NW, NH);
        drawHudNav(cvAnim, snapAnimMid.show, { hideRoad: true });
        assert(cvAnim.d.some((v, idx) => idx % 4 === 3 && v > 120), 'mid-animation frame must render visible pixels');
    });

    /* 23. Timezone UTC-1.5 Fix (KombiIF/AutoTime/HMIContext), Right-Wing TPMS+Alert Auto-Switch & BC Dismiss, and Stock BMW TTF */
    await test('Timezone UTC-1.5 fix (17:36 PST + 2h 3m = 19:39), Right-Wing TPMS/Alert widget + BC HUD dismiss & BMW TTF rasterizer', () => {
        const {
            calcAutoTimeOffsetMin, calcKombiShowTimeOffsetMin, parseHmiTimeZoneOffsetMin, computeChargingState,
        } = require(path.join(APP_DIR, 'signals'));
        const { detectAnomaly } = require(path.join(APP_DIR, 'vehicle_profile'));
        const { parseTtf, bakeSizeAtlas } = require(path.join(APP_DIR, 'bmw_font'));

        // A. Exact reproduction & fix of user's 17:36 PST (01:36 UTC) + 2h 03m remaining bug:
        //    - Uninitialized AutoTime.current { year: 0, month: 0, day: 0, hour: 0, minute: 0 } MUST return null (NEVER -90 / UTC-1.5!)
        const utc0136 = Date.UTC(2026, 10, 22, 1, 36, 10); // Nov 21, 2026 17:36:10 PST = Nov 22, 2026 01:36:10 UTC
        assert.strictEqual(
            calcAutoTimeOffsetMin({ time: { hour: 0, minute: 0, second: 0 }, date: { year: 0, month: 0, day: 0 } }, utc0136),
            null,
            'uninitialized zero AutoTime.current struct must NEVER produce UTC-1.5 (-90 min)'
        );
        assert.strictEqual(
            calcKombiShowTimeOffsetMin({ displayHour: 255, displayMinute: 255, displayDateYear: 65535, statusDisplayClockTimeDate: 15 }, utc0136),
            null,
            'uninitialized 0xFF KombiIF.statusShowTimeDate struct must return null'
        );

        // Valid KombiIF.statusShowTimeDate (17:36 on 2026-11-21) -> -480 min (UTC-8)
        assert.strictEqual(
            calcKombiShowTimeOffsetMin({
                displayDateYear: 2026, displayDateMonth: 11, displayDateDay: 21,
                displayHour: 17, displayMinute: 36, displaySecond: 10, statusDisplayClockTimeDate: 1,
            }, utc0136),
            -480
        );
        // Valid AutoTime.current (17:36 on 2026-11-21) -> -480 min (UTC-8)
        assert.strictEqual(
            calcAutoTimeOffsetMin({
                date: { year: 2026, month: 11, day: 21 },
                time: { hour: 17, minute: 36, second: 10 },
            }, utc0136),
            -480
        );
        // Valid HMIContext.currentTimeZone (string & numeric enum)
        assert.strictEqual(parseHmiTimeZoneOffsetMin('UTC_MINUS_0800_1'), -480);
        assert.strictEqual(parseHmiTimeZoneOffsetMin(4), -480);
        assert.strictEqual(parseHmiTimeZoneOffsetMin('UTC_PLUS_0530'), 330);
        assert.strictEqual(parseHmiTimeZoneOffsetMin(64), 330);
        assert.strictEqual(parseHmiTimeZoneOffsetMin('UNKNOWN'), null);
        assert.strictEqual(parseHmiTimeZoneOffsetMin(0), null);

        // Verify 17:36 PST + 123 min (2h 3m) = 19:39!
        const chg1736 = computeChargingState(
            { wirePlugged: true, plugLocked: true, lscStatus: 'active', residualMin: 123, targetSoc: 100 },
            { speedKmh: 0, rpm: 0, hvKw: -3.5, soc: 44, stage: 'P', localOffsetMin: -480 },
            utc0136
        );
        assert.strictEqual(chg1736.remainText, '2h 3m');
        assert.strictEqual(chg1736.finishTimeText, '19:39', '17:36 PST + 2h 3m must equal 19:39');

        // B. Readable HUD alert strings & detailed Right-Wing TPMS / Alert auto-switch + BC dismissal
        const aState = { _v12LowSince: 0, _soc12LowSince: 0 };
        const aTpms = detectAnomaly({
            tpms: { FL: { pressureBar: 2.05, targetBar: 2.41, tempC: 24 }, FR: { pressureBar: 2.41, targetBar: 2.41, tempC: 24 } },
        }, unitsMod.US_PRESET, aState, 1000);
        assert.strictEqual(aTpms.hudText, 'Tire Pressure Low');
        assert.strictEqual(aTpms.title, 'TIRE PRESSURE LOW');
        assert(aTpms.detail.indexOf('Front Left') >= 0 && aTpms.detail.indexOf('Target 35 psi') >= 0);

        const aGbx = detectAnomaly({ gearboxOilC: 118 }, unitsMod.US_PRESET, aState, 1000);
        assert.strictEqual(aGbx.hudText, 'Gearbox Critical');
        assert.strictEqual(aGbx.severity, 'red');

        detectAnomaly({ v12: 11.5 }, unitsMod.US_PRESET, aState, 1000);
        const aV12 = detectAnomaly({ v12: 11.5 }, unitsMod.US_PRESET, aState, 6500);
        assert.strictEqual(aV12.hudText, '12V Battery Critical');

        // Verify normal 4-wheel TPMS widget + alert auto-switch + BC dismiss (even when bcStep starts at 1!)
        const r = new OverlayRenderer({ allowPanel: true });
        const settingsObj = { enabled: true, widgetMedia: true, widgetTrip: true, widgetTpms: true };
        const m = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.2, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 72, rpm: 0, hvKw: 12.0, soc: 74, stage: 'D', program: 'D', gear: 5, frictionG: 0,
                oilTempC: 90, coolantTempC: 88, v12: 14.1, soc12: 88,
                tpms: {
                    FL: { pressureBar: 2.41, targetBar: 2.41, tempC: 26 },
                    FR: { pressureBar: 2.41, targetBar: 2.41, tempC: 27 },
                    RL: { pressureBar: 2.62, targetBar: 2.62, tempC: 25 },
                    RR: { pressureBar: 2.62, targetBar: 2.62, tempC: 26 },
                },
                media: { active: true, playing: true, title: 'The Daily', artist: 'NYT', bcStep: 2 },
            },
        };
        // Step 2 in ['media', 'trip', 'tpms', 'off'] -> normal 4-wheel 'tpms' view!
        r.render(m, settingsObj, 3000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'tpms');
        // Upgraded Vehicle Health + 4-wheel TPMS widget keeps ry >= 455 (world y >= 543 -> local y >= 399 on rw_tpms) clear of stock range labels!
        let belowSafe = 0;
        for (let y = 455 - 56; y < r.layers.rw_tpms.cv.h; y++) {
            for (let x = 0; x < r.layers.rw_tpms.cv.w; x++) {
                if (r.layers.rw_tpms.cv.d[(y * r.layers.rw_tpms.cv.w + x) * 4 + 3] > 0) belowSafe++;
            }
        }
        assert.strictEqual(belowSafe, 0, 'Vehicle Health TPMS widget must keep ry >= 455 (world y >= 543) clear of stock labels');

        // Driver is on 'trip' (bcStep = 1), then TPMS Low Alert fires -> auto-switches to 'tpms' + shows HUD alert!
        m.telemetry.media.bcStep = 1;
        r.render(m, settingsObj, 3200);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'trip');

        m.profile.alert = aTpms;
        r.render(m, settingsObj, 3400);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'tpms', 'alert must auto-switch right_widget to tpms alert view');
        assert(r.lastSummary.activeAlert && r.lastSummary.activeAlert.hudText === 'Tire Pressure Low');
        let hudRow3Lit = 0;
        for (let y = 74; y < 99; y++) {
            for (let x = 4; x < 240; x++) {
                if (r.layers.hud_main.cv.d[(y * r.layers.hud_main.cv.w + x) * 4 + 3] > 180) hudRow3Lit++;
            }
        }
        assert(hudRow3Lit > 120, 'HUD Row 3 must render readable "Tire Pressure Low" message');

        // Driver presses BC once (bcStep 1 -> 2): HUD alert MUST dismiss AND right_widget MUST switch to 'media' (NOT stay on 'tpms'!)
        m.telemetry.media.bcStep = 2;
        r.render(m, settingsObj, 3600);
        assert.strictEqual(r.lastSummary.alertDismissed, true, 'BC press must dismiss active alert');
        assert.strictEqual(r.lastSummary.activeAlert, null, 'HUD activeAlert must clear on BC press');
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media', 'BC dismiss must switch right_widget away from tpms to media');
        let hudRow3AfterDismiss = 0;
        for (let y = 74; y < 99; y++) {
            for (let x = 4; x < 240; x++) {
                if (r.layers.hud_main.cv.d[(y * r.layers.hud_main.cv.w + x) * 4 + 3] > 180) hudRow3AfterDismiss++;
            }
        }
        assert.strictEqual(hudRow3AfterDismiss, 0, 'HUD Row 3 alert text must clear immediately after BC dismiss');

        // C. Stock BMW TrueType rasterizer + CJK NFC & 1:1 vector Gothic check (incl. '季節は次々死んでいく', SC/TC/KR)
        const { cleanMediaText } = require(path.join(APP_DIR, 'media_tracker'));
        const jpFixed = cleanMediaText('季節は次々死んでいく');
        assert.strictEqual(jpFixed, '季節は次々死んでいく', 'cleanMediaText must keep voiced kana (で U+3067) NFC-composed');
        assert.strictEqual(jpFixed.indexOf('\u3099'), -1, 'cleanMediaText must never leave dangling NFD combining dakuten U+3099');
        assert.strictEqual(cleanMediaText('밤편지 - 아이유'), '밤편지 - 아이유', 'cleanMediaText must preserve NFC Korean Hangul');
        assert.strictEqual(cleanMediaText('Caf\u00E9 R\u00E9sum\u00E9'), 'Caf\u00E9 R\u00E9sum\u00E9', 'cleanMediaText must preserve NFC Spanish/European Latin accents');
        assert.strictEqual(cleanMediaText('\u00BFC\u00F3mo est\u00E1s? Ni\u00F1o'), '\u00BFC\u00F3mo est\u00E1s? Ni\u00F1o', 'cleanMediaText must preserve Spanish inverted punctuation and tilde');

        const fontsMod = require('./kit/fonts');
        const { getFontStatus } = require(path.join(APP_DIR, 'bmw_font'));
        const fSt = getFontStatus();
        assert(fSt.source === 'bmw_stock_ttf' || fSt.source === 'bundled_vector_sans',
            'font engine must activate 1:1 vector Latin (BMW TTF or bundled Vector Sans), got ' + fSt.source);
        const f42 = fontsMod.get('bold', 42, jpFixed);
        assert.strictEqual(f42.size, 42, 'vector font handle must match exact requested pixel size (1:1 scale, zero bilinear blur)');
        for (const ch of '季節は次々死んでいく七里香周杰伦밤편지') {
            const rg = fontsMod.resolveGlyph(f42, ch.codePointAt(0));
            assert(rg && rg.g && rg.g[2] >= 12 && rg.g[3] >= 12 && rg.font.size === 42, 'vector CJK must rasterize exact 1:1 glyph for ' + ch);
        }

        const localFontRg = path.resolve(ROOT, '..', 'mgu-fonts', 'mnt-dataro-dataro2-hmi-common-font', 'BMWTARG.ttf');
        if (fs.existsSync(localFontRg)) {
            const parsedRg = parseTtf(fs.readFileSync(localFontRg));
            assert(parsedRg && parsedRg.numGlyphs > 200, 'BMWTARG.ttf must parse cleanly');
            const atlas = bakeSizeAtlas(parsedRg, 36, '19:39 Tire Pressure Low', 0.016);
            assert(atlas.atlasW > 64 && atlas.glyphs[57] && atlas.glyphs[57][2] > 10, 'BMWTARG.ttf must rasterize crisp glyphs');
        }
    });

    /* 24. DME 0x5656 SGBD fuel factor, 16-bit injection counter wraparound, '/' slant bar & white HUD gas mode */
    await test('DME 0x5656 SGBD fuel factor (0.00429153), 16-bit injection wrap, "/" slant bar & white HUD gas mode', () => {
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const did5656 = appSpec.config.dids.dme.fuelRate.find((c) => c.did === '5656');
        assert(did5656 && Math.abs(did5656.factor - 0.00429153) < 1e-6,
            'DME DID 5656 must use SGBD factor 0.00119209 * 3.6 = 0.00429153 L/h (never 2.33x inflated 0.01)');

        const { bcToL100 } = require(path.join(APP_DIR, 'signals'));
        assert(Math.abs(bcToL100(35.0, 3) - (235.214583 / 35.0)) < 0.01, 'bcToL100 must decode numeric enum 3 as MPG_US');
        assert(Math.abs(bcToL100(42.0, 2) - (282.480936 / 42.0)) < 0.01, 'bcToL100 must decode numeric enum 2 as MPG_UK');
        assert.strictEqual(bcToL100(35.0, 7), null, 'bcToL100 must reject SIGNAL_UNGUELTIG = 7');

        // 16-bit statusInjectionVolume wraparound (65400 -> 136 = +272 counts over 0.5s = 544 counts/s)
        // must calibrate cleanly against DME L/h and NOT decay toward 0 on unchanged 100ms render ticks!
        const et = new EfficiencyTracker();
        et.update({ speedKmh: 64.37, rpm: 1800, engineOn: true, dmeFuelLh: 4.30, injVolumeRaw: 65400 }, 1000);
        et.update({ speedKmh: 64.37, rpm: 1800, engineOn: true, dmeFuelLh: 4.30, injVolumeRaw: 65400 }, 1100);
        et.update({ speedKmh: 64.37, rpm: 1800, engineOn: true, dmeFuelLh: 4.30, injVolumeRaw: 136 }, 1500);
        const rWrap = et.update({ speedKmh: 64.37, rpm: 1800, engineOn: true, dmeFuelLh: 4.30, injVolumeRaw: 136 }, 1600);
        assert(et.injCalibrated && Math.abs(rWrap.lPerHour - 4.30) < 0.15,
            'calibrated 16-bit wrapped injection counter must match 4.30 L/h (~35 MPG at 40 mph), got ' + rWrap.lPerHour);

        // Verify '/' forward-slash media progress bar (top row extends further right than bottom row) & white HUD gas mode
        const r = new OverlayRenderer({ allowPanel: true });
        const cov176 = { w: 176, h: 176, d: Buffer.alloc(176 * 176 * 4, 180) };
        r.render({
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: true, mode: 'gas_cold', isEv: false, isCold: true, coldCeilingRpm: 3800, alert: null },
            efficiency: { evKmPerKwh: 5.5, fuelLPer100km: 6.72, isDfco: false },
            telemetry: {
                speedKmh: 72, rpm: 1850, boostBar: 0.35, soc: 14, soc12: 88, oilTempC: 58, coolantTempC: 65,
                stage: 'D', program: 'D', gear: 6, frictionG: 0,
                media: {
                    active: true, playing: true, title: '季節は次々死んでいく', artist: 'amazarashi',
                    cover: cov176, coverRev: 1, totalSec: 240, elapsedSec: 120, remainSec: 120, frac: 0.5, bcStep: 0,
                },
            },
        }, { enabled: true, widgetMedia: true }, 5000);

        assert.strictEqual(r.lastSummary.heroCol, '#f2f5fa', 'Gas mode MPG hero value must be white (never blue)');
        assert.strictEqual(r.lastSummary.heroUnitCol, '#f2f5fa', 'Gas mode MPG unit must be white (never blue)');
        assert.strictEqual(r.lastSummary.subCol, '#f2f5fa', 'Gas mode Line 2 must be white (never blue)');
        assert.strictEqual(r.lastSummary.subText, '1850 / 3800 RPM', 'Cold gas mode must show Live RPM / Cold Rev Ceiling');

        // Warm gas mode switches Line 2 to Live RPM + Turbo Boost Pressure in white
        r.render({
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 5.5, fuelLPer100km: 6.72, isDfco: false },
            telemetry: {
                speedKmh: 88, rpm: 2143, boostBar: 0.35, soc: 14, soc12: 88, oilTempC: 92, coolantTempC: 89,
                stage: 'D', program: 'D', gear: 7, frictionG: 0,
                media: {
                    active: true, playing: true, title: '季節は次々死んでいく', artist: 'amazarashi',
                    cover: cov176, coverRev: 1, totalSec: 240, elapsedSec: 120, remainSec: 120, frac: 0.5, bcStep: 0,
                },
            },
        }, { enabled: true, widgetMedia: true }, 5200);
        assert.strictEqual(r.lastSummary.subText, '2143 RPM  +5.1 PSI', 'Warm gas mode must show raw Live RPM + Turbo Boost PSI');
        assert.strictEqual(r.lastSummary.subCol, '#f2f5fa', 'Warm gas mode Line 2 must stay white');

        // Check '/' forward-slash right end of cyan progress fill bar at barY=424-56=368 (top row y=368 vs bottom row y=379)
        const rw = r.layers.rw_media.cv;
        const maxCyanX = (py) => {
            let mx = -1;
            for (let x = 44; x < 387; x++) {
                const o = (py * rw.w + x) * 4;
                if (rw.d[o + 1] > 190 && rw.d[o + 2] > 235 && rw.d[o + 3] === 255) mx = x;
            }
            return mx;
        };
        const topBarRight = maxCyanX(424 - 56);
        const botBarRight = maxCyanX(435 - 56);
        assert(topBarRight > botBarRight + 8,
            'Media progress bar must slant "/" (top-right > bottom-right), got top=' + topBarRight + ' vs bot=' + botBarRight);
    });

    /* 25. Option D: Idle Brake-Rail Engine Battery-Charge Bar (PHEV), FastKw ICE Gate & Instant Brake Yield */
    await test('Option D: Idle brake_rail shows ICE -> HV battery charging, rejects DFCO/regen, keeps RPM+Boost & Media intact, and yields 0ms on brake', async () => {
        // 1. decodeIceStartReason handles numeric codes and BMW enum strings
        assert.strictEqual(decodeIceStartReason({ displaySwitchOffPreventionCombustionEngineReason: 3 }), 'LOW_SOC');
        assert.strictEqual(decodeIceStartReason({ displaySwitchOffPreventionCombustionEngineReason: 'VM_LAEUFT_WEGEN_BATTERIELADEZUSTAND' }), 'LOW_SOC');
        assert.strictEqual(decodeIceStartReason({ displaySwitchOffPreventionCombustionEngineReason: 'KEIN_ENGOFFPROHIBITOR' }), 'NONE');
        assert.strictEqual(decodeIceStartReason({ displaySwitchOffPreventionCombustionEngineReason: 255 }), null);

        // 2. computeIceBatteryCharge unit matrix
        const st = {};
        // Pure EV regen (rpm=0) -> rejected
        let c = computeIceBatteryCharge({ speedKmh: 65, rpm: 0, engineOn: false, hvKw: -18.0, pedalPct: 0, torqueNm: 0 }, st, 1000);
        assert.strictEqual(c.active, false);

        // Manual-throttle low-SoC cruise charging -> active!
        c = computeIceBatteryCharge({ speedKmh: 102, rpm: 1780, engineOn: true, hvKw: -6.0, pedalPct: 24, torqueNm: 138, isDfco: false }, st, 2000);
        assert.strictEqual(c.active, true);
        assert(Math.abs(c.chargeKw - 6.0) < 0.05);

        // Brief 400ms 8HP upshift dip while still running & unbraked -> held smoothly without blinking
        c = computeIceBatteryCharge({ speedKmh: 103, rpm: 1420, engineOn: true, hvKw: -0.1, pedalPct: 22, torqueNm: 60, isDfco: false }, st, 2400);
        assert.strictEqual(c.active, true);
        assert(Math.abs(c.chargeKw - 6.0) < 0.05);

        // Highway lift-off DFCO wheel regen with spinning ICE (rpm=1750, hvKw=-16.5, torqueNm=-24, isDfco=true) -> immediately rejected!
        c = computeIceBatteryCharge({ speedKmh: 98, rpm: 1750, engineOn: true, hvKw: -16.5, pedalPct: 0, torqueNm: -24, isDfco: true }, st, 2500);
        assert.strictEqual(c.active, false);

        // Off-throttle coasting without torque proof (pedalPct=0, torqueNm=null) -> rejected!
        c = computeIceBatteryCharge({ speedKmh: 90, rpm: 1600, engineOn: true, hvKw: -11.0, pedalPct: 0, torqueNm: null, isDfco: false }, st, 3000);
        assert.strictEqual(c.active, false);

        // Hands-free ACC highway cruise (pedalPct=0, positive DME torqueNm=132, recupPct=0, gLong=0.0) -> active!
        c = computeIceBatteryCharge({ speedKmh: 108, rpm: 1680, engineOn: true, hvKw: -5.8, pedalPct: 0, torqueNm: 132, recupPct: 0, gLong: 0.0, isDfco: false }, st, 4000);
        assert.strictEqual(c.active, true);
        assert(Math.abs(c.chargeKw - 5.8) < 0.05);

        // Stationary red-light idle generation (speedKmh=0, rpm=1050, hvKw=-3.2, unplugged) -> active!
        const stIdle = {};
        c = computeIceBatteryCharge({ speedKmh: 0, rpm: 1050, engineOn: true, hvKw: -3.2, pedalPct: 0, torqueNm: 38, plugConnected: false }, stIdle, 5000);
        assert.strictEqual(c.active, true);
        assert(Math.abs(c.chargeKw - 3.2) < 0.05);

        // Plug-in shore charging -> rejected!
        c = computeIceBatteryCharge({ speedKmh: 0, rpm: 1050, engineOn: true, hvKw: -3.5, plugConnected: true }, stIdle, 5200);
        assert.strictEqual(c.active, false);

        // 3. FastKw ICE gate in SignalHub: steady-throttle ICE charging (needle 0/0, udsKw=-6.4) must NOT be masked by FastKw!
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const hub = new SignalHub({
            spec: appSpec,
            settings: { values: { enabled: true, demo: 'off', vehicle: 'phev', iceChargeBar: true }, get(k) { return this.values[k]; } },
            signals: null,
            log: { info() {}, warn() {}, error() {} },
        }, { noDiag: true, ipcDir: path.join(os.tmpdir(), 'cm-no-ipc-' + process.pid), edriveSharedPath: '' });
        const now0 = Date.now();
        hub.lastRealSignalT = now0;
        // Pre-train FastKw in pure EV mode so fastKw.now() would return ~+0.6 kW at needle [0, 0]
        for (let k = 0; k < 6; k++) {
            hub.fastKw.needle(20, 0, now0 - 1500 + k * 100);
            hub.fastKw.reading(17.6, now0 - 1480 + k * 100);
        }
        hub.fastKw.needle(0, 0, now0);
        const thetaRestBefore = hub.fastKw.theta[2];
        assert(hub.fastKw.now(now0) !== null, 'FastKw must be primed in EV mode');

        // Switch to ICE running (rpm=1780) with SME udsKw = -6.4 kW
        hub.live.stage = 'D';
        hub.live.speedKmh = 102;
        hub.live.rpm = 1780;
        hub.live.udsKw = -6.4;
        hub.live.udsKwT = now0;
        const snapIce = hub.snapshot(now0);
        assert.strictEqual(snapIce.hvKw, -6.4, 'snapshot() must report raw SME udsKw (-6.4 kW) instead of FastKw when ICE is running');
        assert.strictEqual(hub.fastKw.theta[2], thetaRestBefore, 'EV resting offset theta[2] must stay uncorrupted');

        // Demand gating of Efficiencytainment (effReason) when iceChargeBar is toggled off
        hub._started = true;
        hub.ctx.signals = {
            watch() {
                let closed = false;
                return Promise.resolve({ shutdown() { closed = true; }, get closed() { return closed; } });
            },
        };
        hub.syncDemand({ enabled: true, vehicle: 'phev', brakeIndicator: 'bar_num', iceChargeBar: true, widgetTrip: false }, {});
        assert.strictEqual(hub.activeWatchers().effReason, true, 'effReason must watch when iceChargeBar is enabled on PHEV');
        hub.syncDemand({ enabled: true, vehicle: 'phev', iceChargeBar: false, widgetTrip: true }, {});
        assert.strictEqual(hub.activeWatchers().effReason, true, 'effReason must watch when Efficiency widget (widgetTrip) is enabled on PHEV');
        hub.syncDemand({ enabled: true, vehicle: 'phev', iceChargeBar: false, widgetTrip: false }, {});
        assert.strictEqual(hub.activeWatchers().effReason, false, 'effReason must tear down when both iceChargeBar and widgetTrip are disabled');
        hub.stop();

        // 4. OverlayRenderer Option D visual rendering, layout isolation & 0ms brake priority
        const r = new OverlayRenderer({ allowPanel: true });
        const baseModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 5.8, fuelLPer100km: 10.8, isDfco: false },
            telemetry: {
                speedKmh: 102, rpm: 1780, boostBar: 0.14, hvKw: -6.0, soc: 11, soc12: 88,
                oilTempC: 92, coolantTempC: 90, pedalPct: 24, torqueNm: 140, gLong: 0.02,
                stage: 'D', program: 'D', gear: 7, frictionG: 0, driverBraking: false,
                media: { active: true, playing: true, title: 'Night Drive', artist: 'amazarashi', totalSec: 200, elapsedSec: 80, remainSec: 120, frac: 0.4, bcStep: 0 },
            },
        };
        r.render(baseModel, { enabled: true, widgetMedia: true, brakeIndicator: 'bar_num', iceChargeBar: true, hudLine3: 'brake' }, 10000);

        assert.strictEqual(r.lastSummary.iceChargeActive, true);
        assert.strictEqual(r.lastSummary.iceChargeLit, 8, '6.0 / 15.0 kW must light 8/20 left-to-right segments');
        assert.strictEqual(r.lastSummary.subText, '1780 RPM  +2.0 PSI', 'Line 2 RPM + Boost must stay 100% untouched');
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'media', 'Now Playing media card must remain active on right wing');

        const brCv = r.layers.brake_rail.cv;
        // Leftmost segment (x=6, y=24) must be bright cyan (#38c7ff -> R=56, G=199, B=255), while rightmost (x=288, y=24) stays dim
        const leftOff = (24 * brCv.w + 6) * 4;
        const rightOff = (24 * brCv.w + 288) * 4;
        assert(brCv.d[leftOff + 1] > 180 && brCv.d[leftOff + 2] > 240 && brCv.d[leftOff + 3] === 255, 'Leftmost brake_rail segment must be lit cyan');
        assert(brCv.d[rightOff + 3] < 160, 'Rightmost brake_rail segment must stay dim at 8/20');

        // Top half (y=0..18): 'CHG +6.0 kW' text + bolt sits strictly on left (x < 160), leaving KOMBI4 'Power %' (x >= 195) 100% clear!
        let leftLabelPx = 0;
        let powerPctZonePx = 0;
        for (let py = 0; py < 19; py++) {
            for (let px = 0; px < brCv.w; px++) {
                if (brCv.d[(py * brCv.w + px) * 4 + 3] > 0) {
                    if (px < 165) leftLabelPx++;
                    if (px >= 195) powerPctZonePx++;
                }
            }
        }
        assert(leftLabelPx > 80, 'expected bolt + CHG +6.0 kW label in left half of brake_rail');
        assert.strictEqual(powerPctZonePx, 0, 'CHG label must stay 100% clear of stock Power % label on right');

        // HUD Line 3 ('brake') must also render cyan charge bar + '+6.0 kW'
        const hudCv = r.layers.hud_main.cv;
        let hudRow3Cyan = 0;
        for (let py = 74; py < 98; py++) {
            for (let px = 4; px < hudCv.w; px++) {
                const o = (py * hudCv.w + px) * 4;
                if (hudCv.d[o + 1] > 180 && hudCv.d[o + 2] > 240 && hudCv.d[o + 3] > 200) hudRow3Cyan++;
            }
        }
        assert(hudRow3Cyan > 60, 'HUD Line 3 brake slot must render cyan ICE charge bar & kW');

        // bar_only mode hides text above segments while keeping cyan segments lit
        r.render(baseModel, { enabled: true, brakeIndicator: 'bar_only', iceChargeBar: true }, 10200);
        let barOnlyTopPx = 0;
        for (let py = 0; py < 19; py++) {
            for (let px = 0; px < brCv.w; px++) {
                if (brCv.d[(py * brCv.w + px) * 4 + 3] > 0) barOnlyTopPx++;
            }
        }
        assert.strictEqual(barOnlyTopPx, 0, 'bar_only must omit CHG +kW text above segments');

        // Touching the brake yields in 0 ms to right-to-left Amber/Orange/Red friction brake!
        const brakedModel = Object.assign({}, baseModel, {
            telemetry: Object.assign({}, baseModel.telemetry, { pedalPct: 0, driverBraking: true, frictionG: 0.24, brakeBar: 18 }),
        });
        r.render(brakedModel, { enabled: true, brakeIndicator: 'bar_num', iceChargeBar: true }, 10250);
        assert.strictEqual(r.lastSummary.iceChargeActive, false, 'ICE charge bar must yield in 0ms when braking');
        assert(r.lastSummary.brakeLit >= 8, 'Friction brake segments must light immediately');
        assert(brCv.d[rightOff + 0] > 220 && brCv.d[rightOff + 3] === 255, 'Rightmost segment must immediately switch to amber/orange brake color');

        // Disabling iceChargeBar turns Option D off completely
        r.render(baseModel, { enabled: true, brakeIndicator: 'bar_num', iceChargeBar: false }, 11000);
        assert.strictEqual(r.lastSummary.iceChargeActive, false);
        assert.strictEqual(r.lastSummary.iceChargeLit, 0);
    });

    /* 26. Road-Test Feedback Fixes: Raw Telemetry (No Smoothing), Uniform HUD & Zero Headway Overlap, Right-to-Left HUD Brake, Bolt/+ Consistency, Cabin Temp & Bold/Tall Lane Arrows */
    await test('Road-test fixes: zero telemetry smoothing, uniform non-overlapping HUD, R->L HUD brake, bolt/+ power, IHKA cabin temp & bold tall lane arrows', () => {
        // 1. Zero smoothing: immediate step response for EV eff, fuel eff, injection flow, and ICE charging kW
        const et = new EfficiencyTracker();
        let res = et.update({ speedKmh: 72, rpm: 0, engineOn: false, hvKw: 12.0 }, 1000);
        assert(Math.abs(res.evKmPerKwh - 6.0) < 0.01, 'instant EV eff must read 6.0 km/kWh on first moving sample');
        res = et.update({ speedKmh: 72, rpm: 0, engineOn: false, hvKw: 24.0 }, 1200);
        assert(Math.abs(res.evKmPerKwh - 3.0) < 0.01, 'step change 12->24 kW must jump immediately to 3.0 km/kWh with zero smoothing');
        res = et.update({ speedKmh: 0, rpm: 0, engineOn: false, hvKw: 1.2 }, 1500);
        assert.strictEqual(res.evKmPerKwh, null, 'stopping at 0 mph must return null so UI displays --- mi/kWh');
        res = et.update({ speedKmh: 0, rpm: 750, engineOn: true, dmeFuelLh: 0.9 }, 1600);
        assert.strictEqual(res.fuelLPer100km, null, 'stopping at 0 mph in gas mode must return null so UI displays --- MPG');

        res = et.update({ speedKmh: 64.37, rpm: 1800, engineOn: true, dmeFuelLh: 4.30 }, 2000);
        const l100A = (4.30 / 64.37) * 100;
        assert(Math.abs(res.fuelLPer100km - l100A) < 0.05, 'instant fuel eff must match raw DME L/h immediately');
        res = et.update({ speedKmh: 64.37, rpm: 2400, engineOn: true, dmeFuelLh: 8.60 }, 2200);
        assert(Math.abs(res.fuelLPer100km - l100A * 2) < 0.05, 'step change in fuel rate must respond 100% immediately with zero lag');

        const iceSt = {};
        let c1 = computeIceBatteryCharge({ speedKmh: 90, rpm: 1800, engineOn: true, hvKw: -4.2, pedalPct: 20, torqueNm: 120 }, iceSt, 1000);
        assert(Math.abs(c1.chargeKw - 4.2) < 0.01);
        let c2 = computeIceBatteryCharge({ speedKmh: 90, rpm: 2100, engineOn: true, hvKw: -11.4, pedalPct: 35, torqueNm: 180 }, iceSt, 1200);
        assert(Math.abs(c2.chargeKw - 11.4) < 0.01, 'ICE charging kW must jump immediately from 4.2 to raw 11.4 kW (zero EMA lag), got ' + c2.chargeKw);

        // 2. Uniform HUD font/layout across nav & headway states + ZERO overlap with hud_headway
        const r = new OverlayRenderer({ allowPanel: true });
        const navRoad = {
            routeActive: true, guide: 'BMW', hasLanes: false, miniMapActive: false, wocHudShowing: false,
            show: { kind: 'turn', dir: 'RIGHT', dist: '0.4', unit: 'mi', exitBadge: '14B', road: 'I-280 North' },
        };
        const leadOn = { active: true, gapM: 32.0, headwaySec: 1.3, relSpeedKmh: -9.0, status: 'ok' };
        const makeHudModel = (withRoad, withLead, isEv, hvKw, frictionG, brakeBar) => ({
            units: unitsMod.US_PRESET,
            profile: isEv
                ? { vehicleType: 'phev', engineOn: false, mode: hvKw < -0.5 ? 'ev_regen' : 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null }
                : { vehicleType: 'phev', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: 7.4, isDfco: false },
            telemetry: {
                speedKmh: 96, rpm: isEv ? 0 : 2143, boostBar: 0.35, hvKw, soc: 45, soc12: 88,
                oilTempC: 92, coolantTempC: 90, pedalPct: 22, torqueNm: 140,
                stage: 'D', program: 'D', gear: 7, frictionG: frictionG || 0, brakeBar: brakeBar || 0,
                leadVehicle: withLead ? leadOn : { active: false },
                hudNav: withRoad ? navRoad : { routeActive: false, show: null },
            },
        });
        const hudOpts = { enabled: true, hudNavMode: 'own_nav_minimap', hudHeadway: 'full', hudLine1: 'efficiency_gear', hudLine2: 'power', hudLine3: 'brake' };

        r.render(makeHudModel(false, false, false, 0, 0, 0), hudOpts, 1000);
        const hudBufNoNavNoLead = Buffer.from(r.layers.hud_main.cv.d);
        r.render(makeHudModel(false, true, false, 0, 0, 0), hudOpts, 1100);
        const hudBufNoNavWithLead = Buffer.from(r.layers.hud_main.cv.d);
        const hwRect = r.layers.hud_headway.rect;
        r.render(makeHudModel(true, false, false, 0, 0, 0), hudOpts, 1200);
        const hudBufNavNoLead = Buffer.from(r.layers.hud_main.cv.d);
        r.render(makeHudModel(true, true, false, 0, 0, 0), hudOpts, 1300);
        const hudBufNavWithLead = Buffer.from(r.layers.hud_main.cv.d);

        assert.strictEqual(Buffer.compare(hudBufNoNavNoLead, hudBufNoNavWithLead), 0, 'hud_main must stay pixel-identical when lead vehicle appears (zero font jump)');
        assert.strictEqual(Buffer.compare(hudBufNoNavNoLead, hudBufNavNoLead), 0, 'hud_main must stay pixel-identical when hud_road appears (zero font jump)');
        assert.strictEqual(Buffer.compare(hudBufNoNavNoLead, hudBufNavWithLead), 0, 'hud_main must stay pixel-identical with both hud_road and hud_headway');

        // Verify ZERO painted hud_main pixels fall inside hud_headway bounding box in world space!
        const hudRect = r.layers.hud_main.rect;
        let hwOverlapPx = 0;
        for (let py = 0; py < hudRect.h; py++) {
            const wy = hudRect.y + py;
            if (wy < hwRect.y || wy >= hwRect.y + hwRect.h) continue;
            for (let px = 0; px < hudRect.w; px++) {
                const wx = hudRect.x + px;
                if (wx < hwRect.x || wx >= hwRect.x + hwRect.w) continue;
                if (hudBufNavWithLead[(py * hudRect.w + px) * 4 + 3] > 0) hwOverlapPx++;
            }
        }
        assert.strictEqual(hwOverlapPx, 0, 'hud_main must have 0 pixels overlapping hud_headway, got ' + hwOverlapPx);

        // 3. HUD brake meter grows RIGHT-to-LEFT while HUD ICE charging grows LEFT-to-RIGHT
        r.render(makeHudModel(false, false, false, 0, 0.14, 12), hudOpts, 2000); // ~3/12 brake segments
        const hCv = r.layers.hud_main.cv;
        const leftSegX = 10;                  // i=0 (leftmost segment center)
        const rightSegX = 6 + 11 * 14 + 4;    // i=11 (rightmost segment center)
        const segMidY = 89;
        const leftOff = (segMidY * hCv.w + leftSegX) * 4;
        const rightOff = (segMidY * hCv.w + rightSegX) * 4;
        assert(hCv.d[rightOff] > 220 && hCv.d[rightOff + 3] === 255, 'HUD brake light pressure must light RIGHTMOST segment amber');
        assert(hCv.d[leftOff] < 80 && hCv.d[leftOff + 1] < 90, 'HUD brake light pressure must leave LEFTMOST segment dim (right-to-left growth)');

        r.render(makeHudModel(false, false, false, -5.0, 0, 0), hudOpts, 2200); // ~4/12 ICE charge segments
        assert(hCv.d[leftOff + 1] > 180 && hCv.d[leftOff + 2] > 240 && hCv.d[leftOff + 3] === 255, 'HUD ICE charge must light LEFTMOST segment cyan');
        assert(hCv.d[rightOff + 1] < 90 && hCv.d[rightOff + 2] < 130, 'HUD ICE charge must leave RIGHTMOST segment dim (left-to-right growth)');

        // 4. Consumption has NO '+' sign; Charging/Regen consistently shows bolt + '+' everywhere
        assert.strictEqual(unitsMod.formatPowerKw(12.4).text, '12.4 kW');
        assert.strictEqual(unitsMod.formatPowerKw(12.4).charging, false);
        assert.strictEqual(unitsMod.formatPowerKw(0.0).text, '0.0 kW');
        assert.strictEqual(unitsMod.formatPowerKw(-18.5).text, '+18.5 kW');
        assert.strictEqual(unitsMod.formatPowerKw(-18.5).charging, true);

        r.render(makeHudModel(false, false, true, 12.4, 0, 0), hudOpts, 2400);
        assert.strictEqual(r.lastSummary.subText, '12.4 kW');
        assert.strictEqual(r.lastSummary.subBolt, false);

        r.render(makeHudModel(false, false, true, -18.5, 0, 0), hudOpts, 2600);
        assert.strictEqual(r.lastSummary.subText, '+18.5 kW');
        assert.strictEqual(r.lastSummary.subBolt, true);
        // Verify cyan bolt pixels exist left of '+18.5 kW' on HUD Line 2 (x=6..14, y=60..72)
        let hudRegenBoltPx = 0;
        for (let py = 60; py <= 72; py++) {
            for (let px = 6; px <= 14; px++) {
                const o = (py * hCv.w + px) * 4;
                if (hCv.d[o + 1] > 180 && hCv.d[o + 2] > 240 && hCv.d[o + 3] === 255) hudRegenBoltPx++;
            }
        }
        assert(hudRegenBoltPx >= 20, 'EV regen on HUD Line 2 must draw cyan lightning bolt before +18.5 kW, got ' + hudRegenBoltPx);

        // 5. Bold, full-height HUD lane guidance arrows (turning height matches straight; straight stem >= 7px wide)
        const { drawHudNav, NW, NH } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const { Canvas } = require('./kit/canvas');
        const laneCv = new Canvas(NW, NH);
        drawHudNav(laneCv, {
            kind: 'turn', dir: 'RIGHT', dist: '500', unit: 'ft', road: '',
            lanes: {
                lanes: [
                    { follows: ['LEFT'], others: [], hi: true, info: 'NONE' },
                    { follows: ['STRAIGHT_ON'], others: [], hi: true, info: 'NONE' },
                    { follows: ['STRAIGHT_ON', 'RIGHT'], others: [], hi: true, info: 'NONE' },
                    { follows: ['RIGHT'], others: [], hi: true, info: 'NONE' },
                ],
                markers: ['SOLID', 'DASHED', 'DASHED', 'DASHED', 'SOLID'],
                rec: 3,
            },
        }, { hideRoad: true });
        // 4 lanes * 40px = 160px centered in 264px -> x = 52..212 (Lane 0: 52..92, Lane 1: 92..132, Lane 3: 172..212), cy = 194 (y = 169..219)
        const spanY = (x0, x1) => {
            let lo = 999, hi = -1;
            for (let y = 166; y <= 220; y++) {
                for (let x = x0; x <= x1; x++) {
                    const o = (y * NW + x) * 4;
                    if (laneCv.d[o] > 200 && laneCv.d[o + 1] > 200 && laneCv.d[o + 2] > 200 && laneCv.d[o + 3] > 200) {
                        if (y < lo) lo = y;
                        if (y > hi) hi = y;
                    }
                }
            }
            return hi - lo + 1;
        };
        const leftTurnH = spanY(56, 88);
        const straightH = spanY(96, 128);
        const rightTurnH = spanY(176, 208);
        assert(leftTurnH >= 36 && rightTurnH >= 36,
            'Turning lane arrows must be tall (>=36px, not stubby 14px), got left=' + leftTurnH + ', right=' + rightTurnH + ', straight=' + straightH);

        // Straight arrow stem thickness at y = 204 (mid-stem well below arrowhead) in Lane 1 (x = 96..128)
        let stemWidthPx = 0;
        for (let x = 96; x <= 128; x++) {
            const o = (204 * NW + x) * 4;
            if (laneCv.d[o] > 200 && laneCv.d[o + 3] > 200) stemWidthPx++;
        }
        assert(stemWidthPx >= 7, 'Straight lane arrow stem must be bold (>=7px wide), got ' + stemWidthPx + 'px');
    });

    /* 27. Stopped '---' Efficiency, KombiIF Trip km->mi Fix, Media Wing Calibration (+22px & Middle-Right Curve), and Cluster Below-Speed Per-Line Off */
    await test('Stopped --- MPG/mi/kWh, KombiIF trip km decoding, calibrated media backdrop & per-line belowSpeed Off toggles', async () => {
        // 1. Stopped at red light: '--- MPG' (Gas) and '--- mi/kWh' (EV)
        assert.strictEqual(unitsMod.formatEvEff(null, unitsMod.US_PRESET).value, '---');
        assert.strictEqual(unitsMod.formatFuelEff(null, false, unitsMod.US_PRESET).value, '---');

        const et = new EfficiencyTracker();
        assert(Math.abs(et.update({ speedKmh: 60, rpm: 1800, engineOn: true, dmeFuelLh: 5.0, bcFuelLPer100km: 8.5 }, 1000).fuelLPer100km - 8.333) < 0.05);
        const gasStopped = et.update({ speedKmh: 0, rpm: 750, engineOn: true, dmeFuelLh: 0.8, bcFuelLPer100km: 8.5 }, 1500);
        assert.strictEqual(gasStopped.fuelLPer100km, null, 'stopped gas engine must NOT fall back to bcFuelLPer100km');
        assert.strictEqual(gasStopped.isDfco, false);

        // 2. KombiIF.statusBordcomputerTravelData.wayPassed is ALWAYS in km (never double-scaled on US cars!)
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const watchHandlers = {};
        const fakeSigs = {
            watch(iface, inst, handlers) {
                watchHandlers[iface] = handlers;
                return Promise.resolve({ shutdown() {} });
            },
        };
        const hub = new SignalHub({
            spec: appSpec,
            settings: { values: { enabled: true, demo: 'off', unitSystem: 'us' }, get(k) { return this.values[k]; } },
            signals: fakeSigs,
            log: { info() {}, warn() {}, error() {} },
        }, { noDiag: true, ipcDir: path.join(os.tmpdir(), 'cm-trip-test-' + process.pid), edriveSharedPath: '' });
        hub.start();
        await new Promise((res) => setTimeout(res, 20));
        watchHandlers['de.bmw.infotainment.KombiIF'].statusBordcomputerTravelData({
            wayPassed: 100, rideDurationHours: 1, rideDurationMinutes: 25,
        });
        const snapTrip = hub.snapshot(Date.now());
        assert.strictEqual(snapTrip.tripDistKm, 100, 'wayPassed=100 must stay 100 km (62.1 mi), never 160.9 km on US cars');
        assert.strictEqual(snapTrip.rawWayPassed, 100);
        assert.strictEqual(snapTrip.tripMinutes, 85);
        hub.stop();

        // 3. Media wing backdrop calibration (top inset y>=91, bottom inset y<=599, middle-right reaches x=1768 at y=358)
        const { buildStockBackdrop } = require(path.join(APP_DIR, 'image_decode'));
        const cov = { w: 176, h: 176, d: Buffer.alloc(176 * 176 * 4, 210) };
        const bg = buildStockBackdrop(cov, 536, 520, { ox: 1244, oy: 88, vx: 220, vy: 274 });
        const alphaAt = (wx, wy) => bg[((wy - 88) * 536 + (wx - 1244)) * 4 + 3];
        assert.strictEqual(alphaAt(1300, 90), 0, 'top edge must stay inset cleanly below y=90');
        assert.strictEqual(alphaAt(1520, 600), 0, 'bottom edge must stay inset cleanly above y=600');
        assert(alphaAt(1766, 358) > 35, 'middle-right backdrop must reach cyan arc around x=1766 at y=358, got alpha=' + alphaAt(1766, 358));
        assert(alphaAt(1768, 358) > 10, 'middle-right backdrop AA edge must reach x=1768 at y=358, got alpha=' + alphaAt(1768, 358));
        const bgNoVig = buildStockBackdrop(cov, 536, 520, { ox: 1244, oy: 88, vx: 220, vy: 274, noVignette: true });
        const alphaNoVig = (wx, wy) => bgNoVig[((wy - 88) * 536 + (wx - 1244)) * 4 + 3];
        assert.strictEqual(alphaNoVig(1520, 358), 0, 'tightened inner elbow must exclude x=1520 at y=358');
        assert(alphaNoVig(1545, 358) > 60, 'tightened inner elbow must fill x=1545 at y=358, got alpha=' + alphaNoVig(1545, 358));
        assert.strictEqual(alphaNoVig(1595, 599), 0, 'tightened lower-right outer edge must exclude x=1595 at y=599');
        assert(alphaNoVig(1300, 102) > 60, 'calibrated pan-handle must fill (1300, 102), got alpha=' + alphaNoVig(1300, 102));
        assert.strictEqual(alphaNoVig(1300, 118), 0, 'calibrated pan-handle underside must exclude (1300, 118)');

        // 4. Cluster below_speed & map_speed per-line Off settings
        const r = new OverlayRenderer({ allowPanel: true });
        const m = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.0, fuelLPer100km: null, isDfco: false },
            telemetry: { speedKmh: 72, rpm: 0, hvKw: 12.4, soc: 68, soc12: 88, stage: 'D', program: 'D', gear: 5, frictionG: 0 },
        };
        const countBandPx = (cv, y0, y1) => {
            let n = 0;
            for (let y = y0; y < y1; y++) {
                for (let x = 0; x < cv.w; x++) if (cv.d[(y * cv.w + x) * 4 + 3] > 180) n++;
            }
            return n;
        };

        // Line 1 ON, Line 2 OFF -> top band painted, bottom band empty
        r.render(m, { enabled: true, belowSpeedLine1: 'efficiency', belowSpeedLine2: 'off', gearDisplay: 'next_to_d' }, 5000);
        assert.strictEqual(r.layers.below_speed.visible, true);
        assert(countBandPx(r.layers.below_speed.cv, 4, 52) > 200, 'Line 1 ON must paint top band');
        assert.strictEqual(countBandPx(r.layers.below_speed.cv, 55, 84), 0, 'Line 2 OFF must leave bottom band completely empty');

        // Line 1 OFF, Line 2 ON -> Line 2 shifts cleanly up to y=44
        r.render(m, { enabled: true, belowSpeedLine1: 'off', belowSpeedLine2: 'power', gearDisplay: 'next_to_d' }, 5100);
        assert.strictEqual(r.layers.below_speed.visible, true);
        assert(countBandPx(r.layers.below_speed.cv, 20, 52) > 100, 'Line 1 OFF + Line 2 ON must draw power line cleanly up at y=44');
        assert.strictEqual(countBandPx(r.layers.below_speed.cv, 56, 84), 0, 'bottom band must stay clean when Line 2 shifts up');

        // BOTH OFF -> below_speed hidden completely (and HUD stays visible!)
        r.render(m, { enabled: true, belowSpeedLine1: 'off', belowSpeedLine2: 'off', gearDisplay: 'next_to_d', hudLine1: 'efficiency_gear' }, 5200);
        assert.strictEqual(r.layers.below_speed.visible, false, 'both lines OFF must hide below_speed layer completely');
        assert.strictEqual(r.lastSummary.showBelowSpeed, false);
        assert.strictEqual(r.layers.hud_main.visible, true, 'disabling cluster below_speed must not hide HUD');

        // Also hides map_speed in legacy 0x202 conflict fallback mode
        const tmpConf27 = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-conf27-'));
        fs.writeFileSync(path.join(tmpConf27, 'cluster-render.local.conf'), 'panel_slot = 0x202\n');
        const tmpWaze = path.join(os.tmpdir(), 'cm-waze-test27-' + process.pid + '.json');
        fs.writeFileSync(tmpWaze, JSON.stringify({ state: 'showing', target: 'map' }));
        const rMap = new OverlayRenderer({ allowPanel: false, confDir: tmpConf27, wazeStatusPath: tmpWaze });
        rMap.render(m, { enabled: true, belowSpeedLine1: 'efficiency', belowSpeedLine2: 'power', gearDisplay: 'next_to_d' }, 5300);
        assert.strictEqual(rMap.layers.map_speed.visible, true);
        rMap.render(m, { enabled: true, belowSpeedLine1: 'off', belowSpeedLine2: 'off', gearDisplay: 'next_to_d' }, 5350);
        assert.strictEqual(rMap.layers.map_speed.visible, false, 'both lines OFF must also hide map_speed in 0x202 fallback mode');
        fs.unlinkSync(tmpWaze);
        fs.rmSync(tmpConf27, { recursive: true, force: true });
    });

    /* 28. Cockpit+ 5AU-Pocket iOS Turn Card, Bottom ETA Pill, Frameless Speed, HUD Lanes Kept & Locked Right Wing */
    await test('Cockpit+ 5AU-pocket iOS turn card (<=350m trigger + clearance), bottom ETA pill, HUD lanes kept & locked right_widget', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-plus-ui-'));
        const layoutPath = path.join(tmpDir, 'cockpit_layout.json');
        const crFile = path.join(tmpDir, 'cr_status.txt');
        const wazeFile = path.join(tmpDir, 'waze_status.json');
        fs.writeFileSync(crFile, '');
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'showing', target: 'map' }));

        const nt = new NavTracker({ crStatusPath: crFile, wazeStatusPath: wazeFile });
        // 1. Active CarPlay route with standalone 5AU lanes + waypoints (even BEFORE any maneuver arrives!)
        nt.feedField('carplay', 'projectedGuidanceActive', true, 1000);
        nt.feedField('phone', 'currentLaneGuiding', {
            rows: [{
                lanes: [
                    { directionToFollow: 'STRAIGHT_ON', otherDirections: [], isHighlighted: true, additionalLaneInfo: 'NONE' },
                    { directionToFollow: 'STRAIGHT_ON', otherDirections: ['RIGHT'], isHighlighted: true, additionalLaneInfo: 'NONE' },
                    { directionToFollow: 'NONE', otherDirections: ['RIGHT'], isHighlighted: false, additionalLaneInfo: 'NONE' },
                ],
                laneMarkers: ['SOLID', 'DASHED', 'DASHED', 'SOLID'],
                recommendedCarPositionLaneIndex: 1,
            }],
        }, 1050);
        nt.feedField('phone', 'waypoints', [{
            estimatedArrivalTime: { time: { hour: 14, minute: 38 } },
            travelTime: 720,
            formattedDistance: { rawDistance: 4200 },
        }], 1100);

        const wallNow = Date.UTC(2026, 10, 25, 6, 26, 0);
        let hn = nt.snapshot(wallNow, 1150, 480);
        assert.strictEqual(hn.routeActive, true);
        assert.strictEqual(hn.show, null);
        assert.strictEqual(hn.hasLanes, true);
        assert.strictEqual(hn.eta && hn.eta.text, '14:38');
        assert.strictEqual(hn.eta && hn.eta.remainSec, 720);
        assert.strictEqual(hn.eta && hn.eta.remainMeters, 4200);

        const r = new OverlayRenderer({ allowPanel: true, layoutPath, crStatusPath: crFile, wazeStatusPath: wazeFile });
        const model = {
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 7.4, isDfco: false },
            telemetry: {
                speedKmh: 72, rpm: 1850, stage: 'D', program: 'D', gear: 6,
                media: { active: true, title: 'Midnight City', artist: 'M83', cover: null, playing: true, page: 'media', bcStep: 0 },
                hudNav: hn,
            },
        };
        const settings = { enabled: true, hudNavMode: 'own_nav_minimap', hudNativeLaneStyle: 'redraw', turnCardTriggerM: '350', clusterSpeedOverlay: 'on' };
        r.render(model, settings, 1200);

        // Verify cluster lane_guidance is removed (stock OEM cluster lanes used) while ETA pill & speed work cleanly
        assert.strictEqual(r.layers.lane_guidance, undefined, 'cluster lane_guidance must not be created');
        assert.strictEqual(r.layers.eta_pill.visible, true);
        assert.strictEqual(r.layers.eta_pill.rect.x, 760);
        assert.strictEqual(r.layers.eta_pill.rect.y, 628);
        assert(!r.layers.guidance_turn_card || !r.layers.guidance_turn_card.visible, 'turn card must wait until within trigger distance');
        assert.strictEqual(r.layers.speed.visible, true);
        assert.strictEqual(r.layers.speed.rect.x, 334);
        assert.strictEqual(r.layers.speed.cv.d[3], 0, 'frameless digital speed corners must remain transparent');

        // Verify scalable speed / turn card / ETA pill + sporty italic speed + turnCardAlign & turnCardTextOffsetX
        const sportRes = Object.assign({}, settings, {
            speedScale: 'large', speedFontStyle: 'sport_italic',
            turnCardScale: 'large', turnCardAlign: 'auto_fit', turnCardTextOffsetX: 20, turnCardTriggerM: 'always',
            etaPillScale: 'large',
        });
        r.render(model, sportRes, 1300);
        assert(r.layers.speed.rect.w > SPEED_BASE.w, 'speedScale=large must enlarge speed canvas');
        assert(r.layers.eta_pill.rect.w > ETA_PILL_BASE.w, 'etaPillScale=large must enlarge ETA capsule');
        r.render(model, settings, 1400);

        const countOpaque = (cv) => {
            let n = 0;
            for (let i = 3; i < cv.d.length; i += 4) if (cv.d[i] > 140) n++;
            return n;
        };
        assert(countOpaque(r.layers.eta_pill.cv) > 200, 'eta_pill must render CJK arrival ETA');
        assert(countOpaque(r.layers.speed.cv) > 150, 'speed overlay must render digits');

        // 2. Feed maneuver at 600m -> still > 350m threshold -> turn card stays hidden; HUD lanes + nav still render cleanly!
        nt.feedEvents({
            GuidanceEventListError: 'NO_ERROR',
            viewContent: [{ eventsInView: [{ intersection: { direction: 'LEFT', formattedDistance: { distance: '600', unit: 'METER' }, description: { elements: [{ text: '\u4e2d\u5c71\u4e1c\u4e00\u8def' }] } } }] }],
        }, 1500, 1480);
        nt.feedField('guidance', 'nextIntersection', { distance: { distance: '600', unit: 'METER' } }, 1500);
        model.telemetry.hudNav = nt.snapshot(wallNow + 300, 1550, 480);
        assert.strictEqual(model.telemetry.hudNav.guide, 'CAR_PLAY');
        assert.strictEqual(model.telemetry.hudNav.show.dir, 'LEFT');
        assert.strictEqual(model.telemetry.hudNav.show.road, '\u4e2d\u5c71\u4e1c\u4e00\u8def');
        r.render(model, settings, 1550);
        assert(!r.layers.guidance_turn_card || !r.layers.guidance_turn_card.visible, 'turn card at 600m must not appear before 350m trigger');
        assert.strictEqual(r.layers.hud_nav.visible, true, 'HUD vector nav & lanes must stay active');

        // 3. Distance drops to 220m <= 350m -> iOS turn card triggers cleanly in 5AU top-center pocket (760, 18)!
        nt.feedField('guidance', 'nextIntersection', { distance: { distance: '220', unit: 'METER' } }, 2000);
        model.telemetry.hudNav = nt.snapshot(wallNow + 800, 2050, 480);
        r.render(model, settings, 2050);
        assert.strictEqual(r.layers.guidance_turn_card.visible, true, 'turn card must trigger at 220m <= 350m');
        const tc = r.layers.guidance_turn_card;
        const rw = r.activeRightWidgetLayer();
        assert.strictEqual(tc.rect.x, 760);
        assert.strictEqual(tc.rect.y, 12);
        assert.strictEqual(tc.rect.w, 400);
        assert.strictEqual(tc.rect.h, 84);
        assert(tc.rect.x > 722 && (tc.rect.x + tc.rect.w) < 1198, '5AU turn card must sit cleanly between left ring (<=722) and right redline (>=1198)');
        assert(tc.rect.x + tc.rect.w + 80 <= rw.rect.x, 'turn card must leave >=80px gap left of right_widget (x=1244)');
        assert(countOpaque(tc.cv) > 300, 'turn card must draw vector arrow + distance + CJK street name');
        // Verify real maneuver arrow + live distance ('220 m') rendered rather than fallback dot/'--'
        let brightTextPx = 0;
        for (let py = 20; py < 62; py++) {
            for (let px = 104; px < 260; px++) {
                const o = (py * tc.cv.w + px) * 4;
                if (tc.cv.d[o + 3] > 200 && tc.cv.d[o] > 180) brightTextPx++;
            }
        }
        assert(brightTextPx > 120, 'turn card must render bright distance digits (not "--"), got px=' + brightTextPx);

        // 4. Hysteresis (2.5s hold) and clean hide on route cancel (never stuck on '--:--'!)
        nt.feedField('guidance', 'nextIntersection', { distance: { distance: '520', unit: 'METER' } }, 2400);
        model.telemetry.hudNav = nt.snapshot(wallNow + 1200, 2450, 480);
        r.render(model, settings, 2450);
        assert.strictEqual(r.layers.guidance_turn_card.visible, true, 'turn card must hold inside 2.5s dismiss hysteresis');

        nt.feedField('carplay', 'projectedGuidanceActive', false, 6000);
        nt.feedField('guidance', 'guidanceState', 'INACTIVE', 6000);
        model.telemetry.hudNav = nt.snapshot(wallNow + 4800, 6050, 480);
        assert.strictEqual(model.telemetry.hudNav.routeActive, false);
        assert.strictEqual(model.telemetry.hudNav.eta, null);
        r.render(model, settings, 6050);
        assert.strictEqual(r.layers.guidance_turn_card.visible, false, 'turn card must hide immediately on route end');
        assert.strictEqual(r.layers.eta_pill.visible, false, 'eta_pill must hide immediately on route end');

        // 5. Adjustable layout config moves custom widgets while locking right_widget and protecting GEAR_WIN (>=1461)
        nt.feedField('carplay', 'projectedGuidanceActive', true, 7000);
        nt.feedField('guidance', 'nextIntersection', { distance: { distance: '150', unit: 'METER' } }, 7000);
        nt.feedField('phone', 'currentLaneGuiding', {
            rows: [{
                lanes: [{ directionToFollow: 'STRAIGHT_ON', otherDirections: [], isHighlighted: true, additionalLaneInfo: 'NONE' }],
                laneMarkers: ['SOLID', 'SOLID'],
            }],
        }, 7000);
        nt.feedField('phone', 'waypoints', [{ travelTime: 300, formattedDistance: { rawDistance: 1500 } }], 7000);
        fs.writeFileSync(layoutPath, JSON.stringify({
            widgets: {
                right_widget: { x: 100, y: 100, w: 200, h: 200 },
                guidance_turn_card: { x: 730, y: 140 },
                eta_pill: { x: 745, y: 632 },
                speed: { x: 380, y: 315 },
                gear_d: { x: 1200, y: 650 },
            },
        }));
        model.telemetry.hudNav = nt.snapshot(wallNow + 6000, 7050, 480);
        r.render(model, Object.assign({}, settings, { gearDisplay: 'next_to_d' }), 8200);
        const rwLock = r.activeRightWidgetLayer();
        assert(rwLock, 'active right-widget layer must exist');
        assert.strictEqual(rwLock.rect.x, RIGHT_WIDGET_BASE.x + 8, 'right_widget MUST stay locked against layout overrides');
        assert.strictEqual(rwLock.rect.y, RIGHT_WIDGET_BASE.y + 56);
        assert.strictEqual(rwLock.rect.w, 432);
        assert.strictEqual(r.layers.guidance_turn_card.rect.x, 730);
        assert.strictEqual(r.layers.guidance_turn_card.rect.y, 140);
        assert.strictEqual(r.layers.eta_pill.rect.x, 745);
        assert.strictEqual(r.layers.speed.rect.x, 380);
        assert.strictEqual(r.layers.gear_d.rect.x, 1461, 'gear_d custom override must never breach KOMBI4 GEAR_WIN x>=1461 floor');

        // 6. clusterSpeedOverlay=false disables frameless speed overlay cleanly
        r.render(model, Object.assign({}, settings, { clusterSpeedOverlay: false }), 8300);
        assert.strictEqual(r.layers.speed.visible, false);

        nt.stop();
        r.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /* 29. Cockpit+ Manifest, Genuine WOC Icon, and MGU Store Repo Integrity */
    await test('Cockpit+ app.json, mgu-repo.json, package.json, icon.png & build_catalog.js offline validation', () => {
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        assert.strictEqual(appSpec.id, 'id7_cockpit_plus');
        assert.strictEqual(appSpec.title, 'Cockpit+');
        assert.strictEqual(appSpec.loggingId, 'OA7C');
        const { UPSTREAM_PINS: pinsReq } = require(path.join(ROOT, 'native', 'fullview-patch'));
        const compReq = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools', 'cockpit-fullview', 'component.json'), 'utf8'));
        assert.strictEqual(appSpec.requires && appSpec.requires['cluster-render'], pinsReq.clusterRenderVersion);
        assert.strictEqual(appSpec.requires && appSpec.requires['waze-on-cluster'], pinsReq.wazeOnClusterVersion);
        assert.strictEqual(appSpec.requires && appSpec.requires['cockpit-fullview'], compReq.version);
        assert(!appSpec.npmFiles, 'jpeg_decoder.js must be bundled directly without npmFiles');
        assert(fs.existsSync(path.join(APP_DIR, 'jpeg_decoder.js')));

        const iconBuf = fs.readFileSync(path.join(APP_DIR, 'icon.png'));
        assert.strictEqual(iconBuf.slice(0, 8).toString('hex'), '89504e470d0a1a0a', 'icon.png must be valid PNG');

        const mguRepo = JSON.parse(fs.readFileSync(path.join(ROOT, 'mgu-repo.json'), 'utf8'));
        assert.strictEqual(mguRepo.schema, 1);
        assert(Array.isArray(mguRepo.components) && mguRepo.components.length === 2);
        const repoTool = mguRepo.components.find((c) => c.id === 'cockpit-fullview');
        const repoApp = mguRepo.components.find((c) => c.id === 'id7_cockpit_plus');
        assert(repoTool && repoTool.kind === 'tool' && fs.existsSync(path.join(ROOT, repoTool.path, 'component.json')));
        assert(repoApp && repoApp.version === appSpec.version);
        assert(fs.existsSync(path.join(ROOT, repoApp.icon)));
        assert(fs.existsSync(path.join(ROOT, repoApp.build.python)));

        const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
        assert.strictEqual(pkgJson.name, 'idrive7-cockpit-plus');
        assert.strictEqual(pkgJson.version, appSpec.version);

        // Verify DestinationInfo decoder handles BMW minute/hour & meter formatting safely
        const dInfo = decodeDestinationInfo({
            arrivalTime: { hour: 9, minute: 5 },
            distanceToDestination: { distance: '12.4', unit: 'KM' },
            timeToDestination: 2100,
        });
        assert(dInfo && dInfo.hour === 9 && dInfo.min === 5 && dInfo.remainMeters === 12400 && dInfo.remainSec === 2100);

        // Verify release/build_catalog.js matches build.py's dist/<id>/source + package/*.tgz layout
        const { execFileSync } = require('child_process');
        const { verifyPackage } = require(path.join(ROOT, 'release', 'build_catalog'));
        const mockBase = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-pkg-test-'));
        const mockStage = path.join(mockBase, appSpec.id);
        const mockSrc = path.join(mockStage, 'source');
        const pkgLink = path.join(mockBase, 'package');
        const writeMockPkg = (dir) => {
            fs.mkdirSync(path.join(dir, 'javascript'), { recursive: true });
            fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
                name: appSpec.id,
                version: appSpec.version,
                private: false,
                main: 'javascript/app.js',
                oapAppSettings: { someipManifest: 'manifest.json' },
            }));
            fs.writeFileSync(path.join(dir, 'manifest.json'), '{}');
            fs.writeFileSync(path.join(dir, 'javascript', 'app.js'), "'use strict';\n");
        };
        writeMockPkg(mockSrc);
        writeMockPkg(pkgLink);
        const mockTgz = path.join(mockBase, appSpec.id + '@' + appSpec.version + '.tgz');
        const tarCmd = process.platform === 'win32' ? 'tar.exe' : 'tar';
        execFileSync(tarCmd, ['-czf', mockTgz, '-C', mockBase, 'package']);
        const vRes = verifyPackage(mockStage, mockTgz, appSpec);
        assert(vRes && vRes.size > 0 && vRes.entryCount >= 3);
        try { fs.rmSync(mockBase, { recursive: true, force: true }); } catch (e) { /* Windows Defender transient lock */ }
    });

    /* 30. FullView Host, Native 0x100 Unhost, and Shader-Level Alpha Cutout Contract */
    await test('FullView host uses native video-shader mask_mode cutout (zero blackening effects), auto-hides double speed, and falls back without host_mask', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fullview-shader-mask-test-'));
        const confDir = path.join(tmpDir, 'conf');
        fs.mkdirSync(confDir);
        const wazeFile = path.join(tmpDir, 'waze-status.json');
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'showing', target: 'map' }));

        function makeMockCR(helloCaps) {
            const ops = [];
            let serverSock = null;
            class MockCR extends ClusterRender {
                _open() {
                    if (this.closed || this.sock) return;
                    const clientEnd = new EventEmitter();
                    const serverEnd = new EventEmitter();
                    serverSock = serverEnd;
                    let buf = Buffer.alloc(0);
                    const sendEv = (obj) => {
                        const ev = Buffer.from(JSON.stringify(obj), 'utf8');
                        const msg = Buffer.alloc(5 + ev.length);
                        msg.writeUInt32LE(ev.length + 1, 0);
                        msg[4] = 0x4a;
                        ev.copy(msg, 5);
                        setImmediate(() => clientEnd.emit('data', msg));
                    };
                    serverEnd.on('data', (chunk) => {
                        buf = Buffer.concat([buf, chunk]);
                        while (buf.length >= 5) {
                            const len = buf.readUInt32LE(0);
                            if (buf.length < 4 + len) break;
                            const type = buf[4];
                            const body = buf.slice(5, 4 + len);
                            buf = buf.slice(4 + len);
                            if (type === 0x4a) {
                                const m = JSON.parse(body.toString('utf8'));
                                ops.push(m);
                                if (m.op === 'hello') {
                                    sendEv(Object.assign({
                                        ev: 'hello',
                                        backend: 'id7',
                                        targets: 'map:1632x720,panel:1920x720,hud:800x480',
                                        proto: 1,
                                    }, helloCaps));
                                } else if (m.op === 'host') {
                                    sendEv({ ev: 'hosting', target: m.target, into: m.into, state: 'live', reason: '' });
                                    sendEv({ ev: 'host', target: m.target, into: m.into, shown: 1, x: m.x, y: m.y, w: m.w, h: m.h });
                                } else if (m.op === 'unhost') {
                                    sendEv({ ev: 'host', target: m.target, into: '', shown: 0 });
                                }
                            }
                        }
                    });
                    clientEnd.write = (b) => { setImmediate(() => serverEnd.emit('data', Buffer.from(b))); return true; };
                    clientEnd.destroy = () => {
                        setImmediate(() => {
                            clientEnd.emit('close');
                            serverEnd.emit('close');
                        });
                    };
                    this.sock = clientEnd;
                    this.blocked = false;
                    this.connected = false;
                    this.inbuf = Buffer.alloc(0);
                    clientEnd.on('data', (d) => { if (this.sock === clientEnd) this._data(d); });
                    clientEnd.on('close', () => { if (this.sock === clientEnd) { this.sock = null; this.ready = false; this.connected = false; } });
                    setImmediate(() => {
                        this.connected = true;
                        this._send({ op: 'hello', app: this.app, proto: 1 });
                    });
                }
            }
            return { MockCR, ops, closeServer: () => { if (serverSock) serverSock.removeAllListeners(); } };
        }

        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const model = {
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'cruise', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 7.4, isDfco: false },
            telemetry: { speedKmh: 62, rpm: 1650, stage: 'D', program: 'D', gear: 5, navRouteActive: false, navHasLanes: false },
        };

        // 1. Modern cluster-render 2.9.1+ (host_layers: 1, host_mask: 1)
        const env1 = makeMockCR({ host_layers: 1, host_mask: 1, render_state: 1 });
        const crStatFile = path.join(tmpDir, 'cr-status.txt');
        fs.writeFileSync(crStatFile, '');
        const r1 = new OverlayRenderer({ ClusterRender: env1.MockCR, confDir, crStatusPath: crStatFile, wazeStatusPath: wazeFile, allowPanel: true });
        r1.connect();
        // A render tick can precede the asynchronous hello. The client replays
        // any queued layer hosts before the renderer sees its ready event.
        r1.render(model, { enabled: true }, 900);
        await wait(50);
        assert(!env1.ops.some((o) => o.op === 'host'), 'must not replay an unmasked rectangle at hello');

        // 1a. Default fullview_dials -> hosts 1632x540 (y=76..616) with mask_mode=1, mask_feather=52, ZERO effect layers, speed ON (auto)
        r1.render(model, { enabled: true }, 1000);
        await wait(50);

        const hostOps1 = env1.ops.filter((o) => o.op === 'host');
        assert(hostOps1.length >= 1, 'fullview_dials must host map on panel');
        const lastHost1 = hostOps1[hostOps1.length - 1];
        assert.deepStrictEqual({ into: lastHost1.into, x: lastHost1.x, y: lastHost1.y, w: lastHost1.w, h: lastHost1.h, mask_mode: lastHost1.mask_mode, mask_feather: lastHost1.mask_feather, mask_alpha: lastHost1.mask_alpha }, {
            into: 'panel', x: 144, y: 76, w: 1632, h: 540, mask_mode: 1, mask_feather: 52, mask_alpha: 50,
        });
        assert.strictEqual(env1.ops.some((o) => o.op === 'layer' && o.kind === 'effect' && o.w >= 1000), false, 'must NEVER create separate effect mask layer');
        assert.strictEqual(r1.lastSummary.bezelMaskMode, 'dials');
        assert.strictEqual(r1.lastSummary.showClusterSpeed, true, 'speed overlay auto-enables in calibrated fullview_dials mode');

        // 1b. Legacy fullview normalizes to fullview_dials (mask_mode = 1, feather tight = 36)
        r1.render(model, { enabled: true, mapHostMode: 'fullview', mapBezelFeather: 'tight' }, 1600);
        await wait(50);
        const hostOps2 = env1.ops.filter((o) => o.op === 'host');
        const lastHost2 = hostOps2[hostOps2.length - 1];
        assert.strictEqual(lastHost2.mask_mode, 1);
        assert.strictEqual(lastHost2.mask_feather, 36);
        assert.strictEqual(r1.lastSummary.hostModeActive, 'fullview_dials');
        assert.strictEqual(r1.lastSummary.showClusterSpeed, true);

        // 1c. Feather wide = 84
        r1.render(model, { enabled: true, mapHostMode: 'fullview_dials', mapBezelFeather: 'wide' }, 1900);
        await wait(50);
        const hostOps3 = env1.ops.filter((o) => o.op === 'host');
        const lastHost3 = hostOps3[hostOps3.length - 1];
        assert.strictEqual(lastHost3.mask_mode, 1);
        assert.strictEqual(lastHost3.mask_feather, 84);

        // 1c2. Custom feather width ('custom' + mapBezelFeatherCustomPx = 44 -> sends mask_feather: 44)
        r1.render(model, { enabled: true, mapHostMode: 'fullview_dials', mapBezelFeather: 'custom', mapBezelFeatherCustomPx: 44 }, 2000);
        await wait(50);
        const hostCustom = env1.ops.filter((o) => o.op === 'host').pop();
        assert.strictEqual(hostCustom.mask_mode, 1);
        assert.strictEqual(hostCustom.mask_feather, 44);
        assert.strictEqual(r1.lastSummary.mapFeatherPx, 44);

        // 1d. Center Small Map ('center_panel' / legacy 'center'):
        // Unhosts map back to native BMW 0x100 slot (preserving OEM cutout + OEM speed box) while keeping
        // 0x203 overlay active for self-drawn right_widget BC cards, turn card, ETA pill, and outer vitals!
        for (const cMode of ['center_panel', 'center']) {
            const unhostsBefore = env1.ops.filter((o) => o.op === 'unhost' && o.target === 'map').length;
            r1.render(model, { enabled: true, mapHostMode: cMode, mapBezelFeather: 'custom', mapBezelFeatherCustomPx: 52 }, 2200);
            await wait(30);
            assert.strictEqual(r1.lastSummary.isCenterPanelMode, true);
            assert.strictEqual(r1.lastSummary.panelAllowed, true);
            assert.strictEqual(r1.lastSummary.hostModeActive, 'native');
            assert.strictEqual(r1.lastSummary.bezelMaskMode, 'off');
            assert.strictEqual(r1.lastSummary.showClusterSpeed, false, 'center_panel uses native OEM speed under default auto');
            assert.notStrictEqual(r1.lastSummary.rightWidgetPage, 'off', 'center_panel keeps Cockpit+ right_widget active');
            if (cMode === 'center_panel') {
                assert(env1.ops.filter((o) => o.op === 'unhost' && o.target === 'map').length > unhostsBefore, 'center_panel must unhost map to OEM 0x100');
            }
        }
        const standbyModel = Object.assign({}, model, {
            telemetry: { speedKmh: 0, rpm: 0, stage: null, program: 'D', gear: 0, navRouteActive: true, navHasLanes: false },
        });
        r1.render(standbyModel, { enabled: true, mapHostMode: 'center_panel', mapBezelFeather: 'standard' }, 2500);
        await wait(40);
        assert.strictEqual(r1.lastSummary.isCenterPanelMode, true);
        assert.strictEqual(r1.lastSummary.panelAllowed, true);
        assert.strictEqual(r1.lastSummary.hostModeActive, 'native');
        assert.strictEqual(r1.lastSummary.bezelMaskMode, 'off');
        assert.strictEqual(r1.lastSummary.showClusterSpeed, false);
        assert.notStrictEqual(r1.lastSummary.rightWidgetPage, 'off');

        // Engine restarts -> stays in native 0x100 + 0x203 widgets cleanly without forced redrawn speed
        const drivingModel = Object.assign({}, model, {
            telemetry: { speedKmh: 0, rpm: 850, stage: 'D', program: 'D', gear: 1, navRouteActive: true, navHasLanes: false },
        });
        r1.render(drivingModel, { enabled: true, mapHostMode: 'center_panel' }, 2700);
        await wait(40);
        assert.strictEqual(r1.lastSummary.isCenterPanelMode, true);
        assert.strictEqual(r1.lastSummary.hostModeActive, 'native');
        assert.strictEqual(r1.lastSummary.showClusterSpeed, false);
        assert.notStrictEqual(r1.lastSummary.rightWidgetPage, 'off');

        // 1e. Pure Stock Mode ('native' / legacy 'off') releases panel 0x203 and unhosts to native 0x100
        // in BOTH driving and engine-off so BMW KOMBI4 displays genuine stock map + stock 0x200 BC card while HUD stays active!
        for (const mMode of ['native', 'off']) {
            for (const testMod of [drivingModel, standbyModel]) {
                const unhostsBefore = env1.ops.filter((o) => o.op === 'unhost' && o.target === 'map').length;
                r1.render(testMod, { enabled: true, mapHostMode: mMode, clusterSpeedOverlay: 'on' }, 3100);
                await wait(30);
                assert.strictEqual(r1.lastSummary.isPureNativeMode, true);
                assert.strictEqual(r1.lastSummary.nativePanelReleased, true, 'pure stock mode must release panel 0x203');
                assert.strictEqual(r1.lastSummary.panelAllowed, false);
                assert.strictEqual(r1.lastSummary.hostModeActive, 'native');
                assert.strictEqual(r1.lastSummary.bezelMaskMode, 'off');
                assert.strictEqual(r1.lastSummary.showClusterSpeed, false);
                assert.strictEqual(r1.lastSummary.rightWidgetPage, 'off');
                assert.strictEqual(r1.lastSummary.showHud, true, 'HUD stays active in pure stock mode');
                Object.keys(r1.layers).forEach((lname) => {
                    if (r1.layers[lname].target === 'panel') {
                        assert.strictEqual(r1.layers[lname].visible, false, 'panel layer ' + lname + ' must hide in pure stock mode');
                    }
                });
                const unhostsAfter = env1.ops.filter((o) => o.op === 'unhost' && o.target === 'map').length;
                assert(unhostsAfter >= 1, 'unhost("map") must run in pure stock mode (' + unhostsBefore + ' -> ' + unhostsAfter + ')');
            }
        }

        // Disabling Cockpit+ unhosts back to native 0x100
        r1.render(drivingModel, { enabled: false, mapHostMode: 'native' }, 3900);
        await wait(30);
        assert.strictEqual(r1.lastSummary.hostModeActive, 'native');
        assert(env1.ops.some((o) => o.op === 'unhost' && o.target === 'map'), 'disabling must call unhost("map")');

        // A new peer may lack mask support. Drop the old host even if no
        // render tick occurs between disconnect and the next hello.
        r1.render(drivingModel, { enabled: true, mapHostMode: 'fullview_dials' }, 4000);
        assert(r1.cr.layerHosts.has('map'));
        r1.cr.ready = false;
        r1.cr.emit('disconnected');
        assert(!r1.cr.layerHosts.has('map'), 'disconnect must clear the replayable FullView host');
        r1.close();
        env1.closeServer();

        // 2. Older cluster-render <= 2.9.0 without host_mask: fullview_dials safely falls back to native 0x100
        const env2 = makeMockCR({ host_layers: 1, host_mask: 0, render_state: 1 });
        const r2 = new OverlayRenderer({ ClusterRender: env2.MockCR, confDir, wazeStatusPath: wazeFile, allowPanel: true });
        r2.connect();
        r2.render(model, { enabled: true, mapHostMode: 'fullview_dials' }, 2900);
        await wait(50);
        r2.render(model, { enabled: true, mapHostMode: 'fullview_dials' }, 3000);
        await wait(50);
        assert.strictEqual(r2.lastSummary.hostModeActive, 'native', 'missing host_mask must safely fall back from fullview_dials to native');
        assert.strictEqual(env2.ops.some((o) => o.op === 'layer' && o.kind === 'effect' && o.w >= 1000), false);
        assert.strictEqual(env2.ops.some((o) => o.op === 'host'), false, 'fallback must not host over dials');
        assert(env2.ops.some((o) => o.op === 'unhost' && o.target === 'map'));
        r2.close();
        env2.closeServer();

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /* 31. Auto Vehicle Detection (BEV / PHEV / ICE) + Adaptive M-Cluster Anti-Blackbox + Independent gearNudgeX */
    await test('Auto BEV/PHEV/ICE detection & adaptive MDrive anti-blackbox protect GEAR_WIN across variants', () => {
        const vp = new VehicleProfile();
        // BEV detection: zero ICE combustion, valid HV SoC, explicit frangeKm === 0 (no wait needed) or 3s sustained BEV telemetry
        const bevProf = vp.evaluate({ rpm: 0, hvSocPct: 82, erangeKm: 340, frangeKm: 0, speedKmh: 45 }, { vehicle: 'auto' }, unitsMod.METRIC_PRESET, 1000);
        assert.strictEqual(bevProf.vehicleType, 'bev', 'Zero fuel range + HV SoC must auto-detect BEV');

        const vpIce = new VehicleProfile();
        const iceProf = vpIce.evaluate({ rpm: 1400, oilTempC: 92, coolantTempC: 90, frangeKm: 410, speedKmh: 60 }, { vehicle: 'auto' }, unitsMod.METRIC_PRESET, 1000);
        assert.strictEqual(iceProf.vehicleType, 'ice');

        const vpPhev = new VehicleProfile();
        const phevProf = vpPhev.evaluate({ rpm: 1400, hvSocPct: 55, erangeKm: 32, frangeKm: 380, speedKmh: 60 }, { vehicle: 'auto' }, unitsMod.METRIC_PRESET, 1000);
        assert.strictEqual(phevProf.vehicleType, 'phev');

        const r = new OverlayRenderer({ allowPanel: true });
        const phevUsModel = {
            units: unitsMod.US_PRESET,
            profile: { vehicleType: 'phev', engineOn: false, mode: 'ev_drive', isEv: true, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: 6.1, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 72, rpm: 0, hvKw: 12.0, soc: 68, hvSocPct: 68, soc12: 86, cabinTempC: 22.0,
                oilTempC: 55, coolantTempC: 72, stage: 'D', program: 'D', gear: 5, frictionG: 0.12,
                hudNav: { routeActive: true, eta: { text: '14:20', remainSec: 600, remainMeters: 5400 } },
            },
        };

        // 1. Standard non-M ICE/PHEV with gearDisplay=next_to_d keeps [1461..1464] clamp; gearNudgeX=40 shifts past 1490
        r.render(phevUsModel, { enabled: true, gearDisplay: 'next_to_d', gearNudgeX: 0 }, 1000);
        assert.strictEqual(r.layers.gear_d.visible, true);
        assert.strictEqual(r.layers.gear_d.rect.x, 1461);
        assert.strictEqual(r.layers.cabin_temp.rect.x, 1488);

        r.render(phevUsModel, { enabled: true, gearDisplay: 'next_to_d', gearNudgeX: 40 }, 1100);
        assert.strictEqual(r.layers.gear_d.visible, true);
        assert.strictEqual(r.layers.gear_d.rect.x, 1501);

        // 1b. below_speed gear mode supports free X/Y nudging via independent gear_badge layer
        r.render(phevUsModel, { enabled: true, gearDisplay: 'below_speed', gearNudgeX: 50, gearNudgeY: -40 }, 1150);
        assert.strictEqual(r.layers.gear_badge.visible, true, 'below_speed nudged gear must render on standalone gear_badge layer');
        assert.strictEqual(r.layers.gear_badge.rect.x, 510);
        assert.strictEqual(r.layers.gear_badge.rect.y, 432);
        assert.strictEqual(r.layers.gear_d.visible, false);

        // 2. Adaptive M-cluster anti-blackbox (mdriveActive=true): automatically protects GEAR_WIN even if gearDisplay=next_to_d!
        const mClusterModel = Object.assign({}, phevUsModel, {
            telemetry: Object.assign({}, phevUsModel.telemetry, { mdriveActive: true }),
        });
        r.render(mClusterModel, {
            enabled: true, gearDisplay: 'next_to_d',
            belowSpeedLine1: 'efficiency', belowSpeedLine2: 'power',
            etaPillNudgeX: 520, etaPillNudgeY: 40,
        }, 1200);
        assert.strictEqual(r.layers.gear_d.visible, false, 'mdriveActive must auto-hide bottom-bar gear_d to prevent BLACK_BOX');
        assert.strictEqual(r.layers.below_speed.visible, true, 'mdriveActive must keep D5 readable under speed');
        assert.strictEqual(r.layers.cabin_temp.rect.x, 1170, 'mdriveActive must keep US PHEV cabin_temp clear of 1488..1539');
        assert(r.layers.eta_pill.rect.x + r.layers.eta_pill.rect.w <= 1258, 'mdriveActive must guard bottom-right bar before x=1258');

        // 3. BEV rendering: corner_left draws BAT/SOC & hv_soc_gauge stays active without ICE coolant/oil
        const bevModel = {
            units: unitsMod.METRIC_PRESET,
            profile: bevProf,
            efficiency: { evKmPerKwh: 5.8, fuelLPer100km: null, isDfco: false },
            telemetry: {
                speedKmh: 60, rpm: 0, hvKw: 18, soc: 82, hvSocPct: 82, erangeKm: 340, frangeKm: 0,
                battTempC: 24, v12: 14.1, soc12: 88, oilTempC: null, coolantTempC: null, stage: 'D', gear: 1,
            },
        };
        r.render(bevModel, { enabled: true }, 1300);
        assert.strictEqual(r.layers.gear_d.visible, false, 'BEV must keep GEAR_WIN protected');
        assert.strictEqual(r.layers.hv_soc_gauge.visible, true, 'BEV must show HV SOC gauge');
        r.close();
    });

    /* 32. MediaTracker Anti-Stutter, Lyric Continuity, BC Dedup & Backdrop Cache */
    await test('MediaTracker holds transient empty/cover drops, ignores lyric updates & deduplicates BC', () => {
        const mt = new MediaTracker({ enabled: true });
        let coverCalls = 0;
        mt._scheduleCoverRefetch = () => { coverCalls++; };

        // 1. Initial track becomes active & starts timer via HMI metadata
        mt.feedHmiMetadata({
            firstLineText: 'Song A',
            secondLineText: 'Singer X',
            firstLineType: 'TRACK',
            secondLineType: 'ARTIST',
            trackId: 101,
        }, 10000);
        const s1 = mt.snapshot(10100, false);
        assert.strictEqual(s1.active, true);
        assert.strictEqual(s1.everActive, true);
        assert.strictEqual(s1.title, 'Song A');
        const initialStartMs = s1.trackSinceMs;
        const callsAfterInitial = coverCalls;
        assert.strictEqual(callsAfterInitial, 1, 'Initial track with no cover must schedule cover refetch');

        // 2. CarPlay dynamic lyric changes `firstLineText` while `artist` & `trackId` stay identical -> preserves timer & skips cover refetch!
        mt.feedHmiMetadata({
            firstLineText: 'Lyric line 2...',
            secondLineText: 'Singer X',
            firstLineType: 'TRACK',
            secondLineType: 'ARTIST',
            trackId: 101,
        }, 12000);
        const sLyric = mt.snapshot(12050, false);
        assert.strictEqual(sLyric.title, 'Lyric line 2...');
        assert.strictEqual(sLyric.trackSinceMs, initialStartMs, 'Lyric updates must preserve trackSinceMs without resetting card');
        assert.strictEqual(coverCalls, callsAfterInitial, 'Lyric updates must not trigger redundant cover refetch');

        // 3. Transient empty metadata + totalSize:0 cover drop during CarPlay buffer glitch / voice ducking holds active media (5000ms) instead of flashing TPMS!
        mt.feedHmiMetadata({ firstLineText: '', secondLineText: '' }, 13000);
        mt.feedHmiCoverArt({ totalSize: 0, coverArt: [] }, true);
        const sHold = mt.snapshot(17000, false); // within 5000ms hold window
        assert.strictEqual(sHold.active, true, 'Transient empty HMI metadata must hold previous active media for 5s');
        assert.strictEqual(sHold.everActive, true);
        const { resolveRightWidgetPage } = require(path.join(APP_DIR, 'media_tracker'));
        assert.strictEqual(resolveRightWidgetPage({ rightWidget: true, widgetMedia: true, widgetTrip: true, widgetTpms: true }, sHold, false, 0), 'media', 'Must not flash TPMS on transient media packet drop');

        // 4. BC cross-channel dedup within 1200ms advances page only ONCE, while >= 1200ms advances cleanly!
        assert.strictEqual(mt.pageIndex, 0);
        assert.strictEqual(mt.triggerBcClick('stalk_isc', 20000), true);
        assert.strictEqual(mt.pageIndex, 1);
        assert.strictEqual(mt.triggerBcClick('kombi_sel', 20800), false, 'Cross-channel BC duplicate within 1200ms must be ignored');
        assert.strictEqual(mt.pageIndex, 1);
        assert.strictEqual(mt.triggerBcClick('kombi_sel', 21300), true, 'BC press after >= 1200ms gap must advance page');
        assert.strictEqual(mt.pageIndex, 2);

        // 5. BC false-trigger immunity while driving:
        // 5a. feedKombiSelection ignores statusActivationInstrumentPackContent (c1) popup noise when c2 (BC) is unchanged!
        const mt2 = new MediaTracker({ log: { info: () => {}, warn: () => {}, error: () => {} } });
        assert.strictEqual(mt2.feedKombiSelection({ statusActivationInstrumentPackContent: 1, statusActivationInstrumentPackBC: 0 }, 30000), false);
        assert.strictEqual(mt2.pageIndex, 0);
        assert.strictEqual(mt2.feedKombiSelection({ statusActivationInstrumentPackContent: 5, statusActivationInstrumentPackBC: 0 }, 31000), false, 'c1 drive-mode/nav popup open must NOT trigger BC');
        assert.strictEqual(mt2.feedKombiSelection({ statusActivationInstrumentPackContent: 1, statusActivationInstrumentPackBC: 0 }, 32000), false, 'c1 popup close must NOT trigger BC');
        assert.strictEqual(mt2.pageIndex, 0);
        assert.strictEqual(mt2.feedKombiSelection({ statusActivationInstrumentPackContent: 1, statusActivationInstrumentPackBC: 2 }, 33000), true, 'Real c2 BC change must trigger BC');
        assert.strictEqual(mt2.pageIndex, 1);

        // 5b. feedStalk uses hardware-verified BMW BC bit 0x40 (64):
        // ignores turn-left (1), turn-right (2), high-beam flash (4!), steady high-beam (8), latched stalk (16/32), HBA, and SNA (255);
        // genuine BC bit 0x40 (0 -> 64 -> 0) on isc triggers once (even with turn signal active: 1 -> 65 -> 1), and isc_complete (16 -> 80 -> 16) 200ms later is cross-deduped!
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 0 }, 40000, 'isc'), false);
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 16 }, 40000, 'isc_complete'), false);
        // Turn-left (1), turn-right (2), flash-to-pass high-beam (4), steady high-beam (8), other bits (16, 32), SNA (255) -> ALL ignored!
        for (const bogus of [1, 2, 3, 4, 8, 16, 32, 255]) {
            assert.strictEqual(mt2.feedStalk({ operationColumnStalks: bogus }, 41000 + bogus * 10, 'isc'), false);
            assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 0 }, 41005 + bogus * 10, 'isc'), false);
        }
        assert.strictEqual(mt2.pageIndex, 1, 'Turn signals & high-beam flash (0x04) must NEVER flip BC page');
        // HBA active -> ignored even if bit 0x40 toggles
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 64, statusPushButtonMainBeamAssistant: 'GEDRUECKT' }, 45000, 'isc'), false);
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 0, statusPushButtonMainBeamAssistant: 'KEINE_BETAETIGUNG' }, 45100, 'isc'), false);
        assert.strictEqual(mt2.pageIndex, 1);
        // Long-press BC (> 1200ms trip reset) -> ignored!
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 64 }, 46000, 'isc'), false);
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 0 }, 47500, 'isc'), false);
        assert.strictEqual(mt2.pageIndex, 1);
        // Genuine BC press (0 -> 64 -> 0) triggers ONCE, and isc_complete (16 -> 80 -> 16) 200ms later is cross-deduped!
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 64 }, 49000, 'isc'), false);
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 0 }, 49100, 'isc'), true);
        assert.strictEqual(mt2.pageIndex, 2);
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 80 }, 49200, 'isc_complete'), false);
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 16 }, 49300, 'isc_complete'), false, 'isc_complete duplicate 200ms after isc must be cross-deduped');
        assert.strictEqual(mt2.pageIndex, 2);
        // Genuine BC press while turn signal is active (1 -> 65 -> 1) ALSO works cleanly!
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 1 }, 50000, 'isc'), false);
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 65 }, 50100, 'isc'), false);
        assert.strictEqual(mt2.feedStalk({ operationColumnStalks: 1 }, 50200, 'isc'), true);
        assert.strictEqual(mt2.pageIndex, 3);

        // 6. Right-wing curved album-art backdrop MUST update when track cover art changes (must NOT stay stuck on song 1)
        const makeSolidCover = (id, r, g, b) => {
            const buf = Buffer.alloc(176 * 176 * 4);
            for (let i = 0; i < buf.length; i += 4) {
                buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = 255;
            }
            return { w: 176, h: 176, id, d: buf };
        };
        const rBg = new OverlayRenderer({ allowPanel: true });
        const bgCfg = { enabled: true, mapHostMode: 'fullview_dials', rightWidget: true, widgetMedia: true, widgetTrip: false, widgetTpms: false };
        const cov1 = makeSolidCover('blue-cover', 20, 80, 240);
        const cov2 = makeSolidCover('red-cover', 245, 70, 20);
        const makeMediaModel = (title, artist, cov, rev) => ({
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, alert: null },
            efficiency: { fuelLPer100km: 7.5 },
            telemetry: {
                speedKmh: 50, rpm: 1600, stage: 'D', program: 'D', gear: 4,
                media: { active: true, everActive: true, playing: true, title, artist, cover: cov, coverRev: rev, trackSinceMs: 1000, bcStep: 0 },
            },
        });
        const samplePx = (cv, x, y) => {
            const off = (y * cv.w + x) * 4;
            return { r: cv.d[off], g: cv.d[off + 1], b: cv.d[off + 2], a: cv.d[off + 3] };
        };
        rBg.render(makeMediaModel('Song 1', 'Artist 1', cov1, 1), bgCfg, 1000);
        const px1 = samplePx(rBg.layers.rw_backdrop.cv, 88, 65);
        assert(px1.a > 0 && px1.b > px1.r + 20, 'Curved wing backdrop for Song 1 must reflect blue album art, got ' + JSON.stringify(px1));

        rBg.render(makeMediaModel('Song 2', 'Artist 2', cov2, 2), bgCfg, 2000);
        const px2 = samplePx(rBg.layers.rw_backdrop.cv, 88, 65);
        assert(px2.a > 0 && px2.r > px2.b + 20, 'Curved wing backdrop for Song 2 must update to red/orange art, got ' + JSON.stringify(px2));
        const cachedRef2 = rBg._backdropCache && rBg._backdropCache.buf;
        assert(cachedRef2, 'Backdrop cache must be populated');

        // Re-rendering Song 2 with same cover object must reuse cached backdrop buffer
        rBg.render(makeMediaModel('Song 2', 'Artist 2', cov2, 2), bgCfg, 2200);
        assert.strictEqual(rBg._backdropCache.buf, cachedRef2, 'Unchanged song cover must hit _backdropCache');

        // 6. mediaBackdrop: false turns off curved ambient album backdrop while keeping cover/text visible
        rBg.render(makeMediaModel('Song 2', 'Artist 2', cov2, 2), Object.assign({}, bgCfg, { mediaBackdrop: false }), 2300);
        assert.strictEqual(rBg.layers.rw_backdrop.visible, false, 'mediaBackdrop=false must hide rw_backdrop');

        // 7. MediaTracker.onMediaChange + OverlayRenderer.renderMediaFast() pushes lyric updates immediately
        let mediaChangeCount = 0;
        mt.onMediaChange = () => { mediaChangeCount++; };
        mt.feedHmiMetadata({ firstLineText: 'Lyric line 3...', secondLineText: 'Singer X', firstLineType: 'TRACK', secondLineType: 'ARTIST', trackId: 101 }, 25000);
        assert.strictEqual(mediaChangeCount, 1, 'Lyric change must fire onMediaChange callback');
        const fastMedia = mt.snapshot(25010, false);
        assert.strictEqual(rBg.renderMediaFast(fastMedia, bgCfg, 25010), true, 'renderMediaFast must immediately repaint right_widget when lyric changes');
        assert.strictEqual(rBg.renderMediaFast(fastMedia, bgCfg, 25020), false, 'renderMediaFast must skip redundant repaint when media unchanged');
        rBg.close();

        // 8. NavTracker auto-arrival clearing: empty waypoints clears ETA, 3 empty event polls clear stale turn, 0m arrival auto-expires
        const nt = new NavTracker();
        const wall0 = Date.UTC(2026, 5, 1, 4, 0, 0);
        nt.feedField('carplay', 'projectedGuidanceActive', true, 1000);
        nt.feedField('guidance', 'guidingProvider', 'CAR_PLAY', 1000);
        nt.feedField('phone', 'waypoints', [{ travelTime: 60, formattedDistance: { rawDistance: 500 }, estimatedArrivalTime: { hour: 12, minute: 30 } }], 1000);
        nt.feedField('guidance', 'nextIntersection', { distance: { distance: '120', unit: 'METER' }, intersection: { elements: [{ text: 'Main St' }] } }, 1000);
        const snapInit = nt.snapshot(wall0, 1500, 480);
        assert(snapInit.eta !== null && snapInit.show !== null, 'Active route must show ETA and turn');
        nt.feedField('phone', 'waypoints', [], 2000);
        assert.strictEqual(nt.snapshot(wall0 + 1000, 2100, 480).eta, null, 'Empty waypoints on auto-arrival must clear ETA immediately');
        nt.feedEvents({ GuidanceEventListError: 'NO_ERROR', viewContent: [{ eventsInView: [] }] }, 2200, 2180);
        nt.feedEvents({ GuidanceEventListError: 'NO_ERROR', viewContent: [{ eventsInView: [] }] }, 2500, 2480);
        nt.feedEvents({ GuidanceEventListError: 'NO_ERROR', viewContent: [{ eventsInView: [] }] }, 2800, 2780);
        assert.strictEqual(nt.snapshot(wall0 + 2000, 2900, 480).show, null, 'Three consecutive empty event polls must clear stale turn card');
        nt.feedField('phone', 'waypoints', [{ travelTime: 0, formattedDistance: { rawDistance: 0 }, estimatedArrivalTime: { hour: 12, minute: 31 } }], 3000);
        assert(nt.snapshot(wall0 + 4000, 5000, 480).eta !== null, '0m arrival briefly stays visible within 8s');
        assert.strictEqual(nt.snapshot(wall0 + 10500, 11500, 480).eta, null, 'Stuck 0m arrival with no maneuver must auto-clear after 8s');
    });

    /* 33. High-Speedometer Responsiveness (Event Fast-Path + Native GPU Text Layer) & Speed Display Offset */
    await test('formatSpeed offset compensation, event-driven renderSpeedFast & cluster-render GPU text speedometer', () => {
        // 1. Speed display offset math & standstill guard
        assert.strictEqual(unitsMod.formatSpeed(0.3, unitsMod.METRIC_PRESET, 'oem').value, '0', 'Standstill must stay 0 even with oem offset');
        assert.strictEqual(unitsMod.formatSpeed(0.5, unitsMod.METRIC_PRESET, '3').value, '0', 'Standstill must stay 0 even with +3 offset');
        assert.strictEqual(unitsMod.formatSpeed(80, unitsMod.METRIC_PRESET, '0').value, '80');
        assert.strictEqual(unitsMod.formatSpeed(80, unitsMod.METRIC_PRESET, 'oem').value, '84');  // 80*1.025+1.5 = 83.5 -> 84
        assert.strictEqual(unitsMod.formatSpeed(120, unitsMod.METRIC_PRESET, 'oem').value, '124'); // 120*1.025+1.5 = 124.5 -> 125
        assert.strictEqual(unitsMod.formatSpeed(60, unitsMod.METRIC_PRESET, '3').value, '63');
        assert.strictEqual(unitsMod.formatSpeed(60, unitsMod.METRIC_PRESET, '-2').value, '58');
        assert.strictEqual(unitsMod.formatSpeed(100, unitsMod.US_PRESET, '2').value, '64'); // 62.14 + 2 = 64.14 -> 64

        // 2. Bitmap fallback renderSpeedFast(): skips unchanged integers, uploads minimal pixels when speed changes
        const bmpOps = { pixels: [] };
        class BmpCR extends EventEmitter {
            constructor() { super(); this._n = 1; this.targets = 'map:1088x480,panel:1920x720'; this.hostMask = true; this.hostLayers = true; this.texts = false; }
            connect() { this.emit('ready'); }
            close() {}
            image() { return this._n++; }
            pixels(ref, rects) { bmpOps.pixels.push({ ref, rects }); return true; }
            set() {}
            host() {}
            unhost() {}
        }
        const rBmp = new OverlayRenderer({ ClusterRender: BmpCR, allowPanel: true });
        rBmp.connect();
        const model = {
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, alert: null },
            efficiency: { fuelLPer100km: 7.2 },
            telemetry: { speedKmh: 80, rpm: 2100, stage: 'D', program: 'D', gear: 6 },
        };
        // Cold-boot guard: auto speed stays hidden until FullView map is actually live
        rBmp.render(model, { enabled: true, mapHostMode: 'fullview_dials', speedDisplayOffset: '3' }, 950);
        assert.strictEqual(rBmp.lastSummary.showClusterSpeed, false, 'Cold-boot guard must suppress auto redrawn speed before map is live');
        rBmp.cr.emit('hosting', 'map', { state: 'live' });
        rBmp.render(model, { enabled: true, mapHostMode: 'fullview_dials', speedDisplayOffset: '3' }, 1000);
        assert.strictEqual(rBmp.lastSummary.showClusterSpeed, true, 'Auto redrawn speed must enable once hosting state is live');
        assert.strictEqual(rBmp.lastSummary.speedGpuText, false);
        const pxBefore = bmpOps.pixels.length;
        // Same rounded displayed speed ('83') -> zero uploads!
        assert.strictEqual(rBmp.renderSpeedFast(80.2, unitsMod.METRIC_PRESET, { enabled: true, speedDisplayOffset: '3' }), false);
        assert.strictEqual(bmpOps.pixels.length, pxBefore);
        // Changed speed (85 + 3 = '88') -> uploads ONLY speed layer!
        assert.strictEqual(rBmp.renderSpeedFast(85, unitsMod.METRIC_PRESET, { enabled: true, speedDisplayOffset: '3' }), true);
        assert.strictEqual(bmpOps.pixels.length, pxBefore + 1);
        assert.strictEqual(bmpOps.pixels[bmpOps.pixels.length - 1].ref, rBmp.layers.speed.ref);
        rBmp.close();

        // 3. GPU native text layer mode (cr.texts = true) + SignalHub.onSpeedChange trigger
        const gpuOps = { fonts: [], texts: [], setTexts: [], sets: [], drops: [], pixels: [] };
        class GpuTextCR extends EventEmitter {
            constructor() { super(); this._n = 1; this.targets = 'map:1088x480,panel:1920x720'; this.hostMask = true; this.hostLayers = true; this.texts = true; }
            connect() { this.emit('ready'); }
            close() {}
            image() { return this._n++; }
            pixels(ref, rects) { gpuOps.pixels.push({ ref, rects }); return true; }
            set(ref, o) { gpuOps.sets.push({ ref, opts: o }); }
            drop(ref) { gpuOps.drops.push(ref); }
            host() {}
            unhost() {}
            font(o) { const ref = this._n++; gpuOps.fonts.push(Object.assign({ ref }, o)); return ref; }
            text(o) { const ref = this._n++; gpuOps.texts.push(Object.assign({ ref }, o)); return ref; }
            setText(ref, t) { gpuOps.setTexts.push({ ref, text: t }); return true; }
        }
        const rGpu = new OverlayRenderer({ ClusterRender: GpuTextCR, allowPanel: true });
        rGpu.connect();
        rGpu.cr.emit('hosting', 'map', { state: 'live' });
        const cfgGpu = { enabled: true, mapHostMode: 'fullview_dials', speedDisplayOffset: 'oem', speedFontStyle: 'sport', cornerRightDisplay: 'off' };
        rGpu.render(model, cfgGpu, 2000);
        assert.strictEqual(rGpu.lastSummary.speedGpuText, true, 'Must use GPU text layer when cluster-render announces texts:1');
        assert.strictEqual(gpuOps.fonts.length, 2, 'Must upload 2 R8 digit glyph atlases (main + dilated bold shadow)');
        assert.strictEqual(gpuOps.fonts[0].pixels.length, gpuOps.fonts[0].w * gpuOps.fonts[0].h);
        assert.strictEqual(gpuOps.fonts[1].pixels.length, gpuOps.fonts[1].w * gpuOps.fonts[1].h);
        ['45:', '48:', '49:', '57:'].forEach((prefix) => {
            assert(gpuOps.fonts[0].glyphs.indexOf(prefix) >= 0, 'Atlas must pack glyph code ' + prefix);
        });
        assert.strictEqual(gpuOps.texts.length, 2, 'Must create shadow + main GPU text layers');
        assert(gpuOps.texts.every((t) => t.contend === false), 'GPU speed text layers must set contend:false');
        assert.strictEqual(gpuOps.texts[1].text, '84', 'Initial GPU text must include oem speedDisplayOffset');
        assert.strictEqual(gpuOps.texts[1].align, 'right', 'GPU digits must right-align so unit stays anchored on the right');

        const pxAfterInit = gpuOps.pixels.length;
        // Fast speed update sends setText only -> ZERO pixel uploads!
        assert.strictEqual(rGpu.renderSpeedFast(90, unitsMod.METRIC_PRESET, cfgGpu), true); // 90*1.025+1.5 = 93.75 -> 94
        assert.strictEqual(gpuOps.pixels.length, pxAfterInit, 'GPU text speed update must transmit ZERO bitmap pixels');
        assert.strictEqual(gpuOps.setTexts.length, 2);
        assert.strictEqual(gpuOps.setTexts[1].text, '94');

        // Switching font style drops text layers BEFORE dropping font + shadowFont refs
        rGpu.render(model, Object.assign({}, cfgGpu, { speedFontStyle: 'oem' }), 2250);
        assert.strictEqual(gpuOps.fonts.length, 4);
        assert.strictEqual(gpuOps.drops.length, 4);
        assert.strictEqual(gpuOps.drops[2], gpuOps.fonts[0].ref, 'Font asset must be dropped AFTER its text layers');
        assert.strictEqual(gpuOps.drops[3], gpuOps.fonts[1].ref, 'Shadow font asset must be dropped AFTER its text layers');

        // All 4 speedScale x 2 speedFontStyle presets MUST produce power-of-two w, 4-byte aligned w & h (prevents GL_R8 GL_UNPACK_ALIGNMENT=4 shearing!)
        let tAtlas = 2300;
        for (const sc of ['compact', 'standard', 'large', 'xlarge']) {
            for (const fsName of ['sport', 'oem']) {
                tAtlas += 100;
                rGpu.render(model, Object.assign({}, cfgGpu, { speedScale: sc, speedFontStyle: fsName }), tAtlas);
                for (const latestFont of gpuOps.fonts.slice(-2)) {
                    assert.strictEqual(latestFont.w & (latestFont.w - 1), 0, 'GPU R8 atlas w must be power-of-two for ' + sc + '/' + fsName + ', got ' + latestFont.w);
                    assert.strictEqual(latestFont.w % 4, 0, 'GPU R8 atlas w must be 4-byte aligned for ' + sc + '/' + fsName);
                    assert.strictEqual(latestFont.h % 4, 0, 'GPU R8 atlas h must be 4-byte aligned for ' + sc + '/' + fsName);
                    assert.strictEqual(latestFont.pixels.length, latestFont.w * latestFont.h, 'Atlas buffer length must equal w*h');
                }
            }
        }

        // Hiding speed hides both GPU text layers cleanly
        rGpu.render(model, Object.assign({}, cfgGpu, { clusterSpeedOverlay: 'off' }), tAtlas + 200);
        assert.strictEqual(rGpu.lastSummary.speedGpuText, false);
        assert(gpuOps.sets.some((s) => s.opts.visible === false));
        rGpu.close();

        // 4. SignalHub fires onSpeedChange when statusCarSpeed2 arrives (and skips identical values)
        const watchHandlers = {};
        const mockHub = new SignalHub({
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8')),
            signals: {
                watch(iface, _inst, handlers) {
                    watchHandlers[iface] = handlers;
                    return Promise.resolve({ shutdown() {} });
                },
            },
        });
        const seen = [];
        mockHub.onSpeedChange = (val) => seen.push(val);
        mockHub.start();
        const spdCb = watchHandlers['de.bmw.infotainment.vehicle.Vehicle2'].statusCarSpeed2;
        spdCb({ speedVehicleCentreOfGravity: 5120 }); // 5120 * 0.015625 = 80 km/h
        spdCb({ speedVehicleCentreOfGravity: 5120 }); // duplicate -> no fire
        spdCb({ speedVehicleCentreOfGravity: 5248 }); // 82 km/h
        assert.deepStrictEqual(seen, [80, 82]);
        mockHub.stop();
    });

    /* 34. Walkthrough Polish: Clean Defaults, 3-Tier (38/35/32) BC Title, Trip Avg, Phone Call Yield & contend:false */
    await test('Walkthrough polish: off defaults, 3-tier 38/35/32 BC title, Trip Avg, phone call yield & contend=false', () => {
        const { decodeCallState } = require(path.join(APP_DIR, 'signals'));
        const { paginateTitle } = require(path.join(APP_DIR, 'media_tracker'));
        const { Canvas } = require(path.join(KIT_RT, 'canvas'));
        const { EfficiencyTracker } = require(path.join(APP_DIR, 'efficiency'));
        const { EventEmitter } = require('events');

        // 1. Clean minimal defaults: belowSpeedLine1/2, hudLine1/2/3 & gearDisplay default to 'off', HUD lanes default on
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const settingDefault = (k) => appSpec.settings.find((x) => x.key === k).default;
        assert.strictEqual(settingDefault('belowSpeedLine1'), 'off');
        assert.strictEqual(settingDefault('belowSpeedLine2'), 'off');
        assert.strictEqual(settingDefault('hudLine1'), 'off');
        assert.strictEqual(settingDefault('hudLine2'), 'off');
        assert.strictEqual(settingDefault('hudLine3'), 'off');
        assert.strictEqual(settingDefault('gearDisplay'), 'off');
        assert.strictEqual(settingDefault('hudShowLanes'), true);

        const createdLayers = [];
        class ContendCheckCR extends EventEmitter {
            constructor() { super(); this._n = 1; }
            connect() { this.emit('connect', { protocol: 3, targets: ['panel', 'hud', 'map'], host: ['map'] }); }
            close() {}
            image(o) { createdLayers.push(o); return this._n++; }
            pixels() { return true; }
            set() {}
            drop() {}
            host() {}
            unhost() {}
        }
        const rClean = new OverlayRenderer({ ClusterRender: ContendCheckCR, allowPanel: true });
        rClean.connect();
        const baseModel = {
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'ice_drive', isEv: false, isCold: false, coldCeilingRpm: null, alert: null },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 8.2, tripAvgFuelL100: 7.4, isDfco: false },
            telemetry: {
                speedKmh: 65, rpm: 2100, stage: 'D', program: 'D', gear: 5,
                oilTempC: 92, coolantTempC: 90, gearboxOilC: 78, v12: 14.1, soc12: 88,
                frangeKm: 420, tripDistKm: 18.5, bcFuelLPer100km: 7.6,
                media: { active: true, playing: true, title: 'A Very Long Chinese And English Song Title That Must Stay 42px', artist: 'Artist', elapsedSec: 30, totalSec: 210, remainSec: 180, frac: 0.14, trackSinceMs: 1000 },
                callState: 0, callActive: false, callRinging: false, callEndedAt: 0, callHoldActive: false,
            },
        };
        rClean.render(baseModel, { enabled: true }, 5000);
        assert.strictEqual(rClean.lastSummary.belowSpeedLine1, 'off');
        assert.strictEqual(rClean.lastSummary.belowSpeedLine2, 'off');
        assert.strictEqual(rClean.lastSummary.hudLine1, 'off');
        assert.strictEqual(rClean.lastSummary.hudLine2, 'off');
        assert.strictEqual(rClean.lastSummary.hudLine3, 'off');
        assert.strictEqual(rClean.lastSummary.showHudMain, false, 'hud_main must stay hidden when all 3 HUD lines are off and no alert');
        assert(!rClean.layers.hud_main || !rClean.layers.hud_main.visible);
        assert.strictEqual(Boolean(rClean.layers.gear_badge && rClean.layers.gear_badge.visible), false, 'default gearDisplay=off must keep gear_badge hidden');
        rClean.render(baseModel, { enabled: true, gearDisplay: 'below_speed' }, 5050);
        assert.strictEqual(rClean.layers.gear_badge.visible, true, 'D5 gear_badge must render cleanly when gearDisplay=below_speed');
        assert(createdLayers.length > 0 && createdLayers.every((l) => l.contend === false), 'All overlay layers must default to contend:false so stock Phone Menu is never evicted');

        // 2. BC Media title uses 3-tier sizing [38, 35, 32] (short -> 38px, long -> 32px)
        const cv = new Canvas(440, 520);
        const shortT = paginateTitle(cv, 'Short', 392, [38, 35, 32], 32, 0);
        const longT = paginateTitle(cv, 'A Very Long Song Title That Steps Down Smoothly To 32px', 392, [38, 35, 32], 32, 0);
        assert.strictEqual(shortT.size, 38);
        assert.strictEqual(longT.size, 32);

        // 3. EfficiencyTracker tripAvgFuelL100 integration & BC Trip card rendering with TRIP AVG (no IAT dependency)
        const et = new EfficiencyTracker();
        for (let i = 0; i <= 10; i++) {
            et.update({ speedKmh: 72, rpm: 2000, engineOn: true, dmeFuelLh: 5.76 }, 10000 + i * 1000);
        }
        const effSnap = et.update({ speedKmh: 72, rpm: 2000, engineOn: true, dmeFuelLh: 5.76 }, 21000);
        assert(typeof effSnap.tripAvgFuelL100 === 'number' && Math.abs(effSnap.tripAvgFuelL100 - 8.0) < 0.2, 'Expected ~8.0 L/100km tripAvgFuelL100, got ' + effSnap.tripAvgFuelL100);

        rClean.render(baseModel, { enabled: true, widgetMedia: false, widgetTrip: true }, 5200);
        assert.strictEqual(rClean.lastSummary.rightWidgetPage, 'trip');
        assert(rClean.lastRightWidgetKey.indexOf('|76|') >= 0, 'Trip rwKey must track bcFuelLPer100km (7.6 -> 76)');

        // 4. Phone call state decoding + SignalHub subscription + full-call panel yield & ringing HUD yield
        assert.strictEqual(decodeCallState(0), 0);
        assert.strictEqual(decodeCallState(1), 1);
        assert.strictEqual(decodeCallState(2), 2);
        assert.strictEqual(decodeCallState(3), 3);
        assert.strictEqual(decodeCallState(4), 4);
        assert.strictEqual(decodeCallState('INCOMING'), 1);
        assert.strictEqual(decodeCallState('ACTIVE'), 2);
        assert.strictEqual(decodeCallState('DIALING'), 3);
        assert.strictEqual(decodeCallState('HELD'), 4);
        assert.strictEqual(decodeCallState('DISCONNECTED'), 0);
        assert.strictEqual(decodeCallState({ aggregatedCallState: 2 }), 2);

        const watchMap = {};
        const callHub = new SignalHub({
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: appSpec,
            signals: {
                watch(iface, _inst, handlers) {
                    watchMap[iface] = handlers;
                    return Promise.resolve({ shutdown() {} });
                },
            },
        });
        const callTransitions = [];
        callHub.onCallStateChange = (st, prev) => callTransitions.push([prev, st]);
        callHub.start();
        const callCb = watchMap['de.bmw.infotainment.connectivity.telephony.ConnectivityAggregator'].aggregatedCallState;
        assert(typeof callCb === 'function', 'SignalHub must watch ConnectivityAggregator.aggregatedCallState');
        callCb(1); // INCOMING
        const snapRing = callHub.snapshot(Date.now());
        assert.strictEqual(snapRing.callState, 1);
        assert.strictEqual(snapRing.callActive, true);
        assert.strictEqual(snapRing.callRinging, true);
        assert.strictEqual(snapRing.callHoldActive, true);

        callCb(2); // ACTIVE
        const snapAct = callHub.snapshot(Date.now());
        assert.strictEqual(snapAct.callActive, true);
        assert.strictEqual(snapAct.callRinging, false);
        assert.strictEqual(snapAct.callHoldActive, true);

        callCb(0); // DISCONNECTED -> 2s grace hold
        const tHangup = callHub.callEndedAt;
        assert.strictEqual(callHub.snapshot(tHangup + 500).callHoldActive, true, 'Must hold panel yield for 2s after hangup');
        assert.strictEqual(callHub.snapshot(tHangup + 2500).callHoldActive, false, 'Must restore panel after 2s hangup grace');
        assert.deepStrictEqual(callTransitions, [[0, 1], [1, 2], [2, 0]]);
        callHub.stop();

        // Renderer behavior during ringing (yields panel + HUD) vs active call (yields panel, keeps HUD)
        const hudOnCfg = { enabled: true, hudLine1: 'efficiency_gear' };
        const ringModel = Object.assign({}, baseModel, {
            telemetry: Object.assign({}, baseModel.telemetry, { callState: 1, callActive: true, callRinging: true, callHoldActive: true }),
        });
        rClean.render(ringModel, hudOnCfg, 6000);
        assert.strictEqual(rClean.lastSummary.phoneCallYield, true);
        assert.strictEqual(rClean.lastSummary.panelAllowed, false, 'Incoming call must yield panel 0x203 to BMW Call Card');
        assert.strictEqual(rClean.lastSummary.hudYieldedToNav, true, 'Incoming/dialing call must yield HUD 0x323');
        assert.strictEqual(rClean.lastSummary.hudYieldReason, 'phone_call');

        rClean.render(ringModel, Object.assign({}, hudOnCfg, { callsHudOnly: true }), 6100);
        assert(rClean.lastSummary.panelAllowed && rClean.lastSummary.hudCallYield);
        const leaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sport-map-'));
        rClean.nativeZoomPath = path.join(leaseDir, 'zoom');
        const sportCfg = Object.assign({}, hudOnCfg, { clusterPauseInSport: true });
        const withMode = driveMode => Object.assign({}, baseModel, {
            telemetry: Object.assign({}, baseModel.telemetry, { driveMode }),
        });
        rClean.render(withMode('sport'), sportCfg, 6200);
        assert(!rClean.lastSummary.panelAllowed && rClean.lastSummary.sportPaused);
        assert(!rClean.lastSummary.hudPauseInSport && fs.existsSync(rClean.nativeZoomPath + '-sport'));
        rClean.render(withMode('comfort'), sportCfg, 6300);
        assert(rClean.lastSummary.panelAllowed && !fs.existsSync(rClean.nativeZoomPath + '-sport'));
        fs.rmSync(leaseDir, { recursive: true, force: true });
        const activeCallModel = Object.assign({}, baseModel, {
            telemetry: Object.assign({}, baseModel.telemetry, { callState: 2, callActive: true, callRinging: false, callHoldActive: true }),
        });
        rClean.render(activeCallModel, hudOnCfg, 7000);
        assert.strictEqual(rClean.lastSummary.phoneCallYield, true);
        assert.strictEqual(rClean.lastSummary.panelAllowed, false, 'Active call must keep panel 0x203 yielded so Call Card stays visible instead of BC Music');
        assert.strictEqual(rClean.lastSummary.hudYieldedToNav, false, 'Active call allows HUD telemetry back');
        rClean.close();
    });

    /* 35. v0.9.23 Regression Suite: Zoom, Native 0x100 Nav, i18n, Marquee, BC Shadows, Gearbox UDS, BT/USB Media, Disconnected FullView Speed */
    await test('v0.9.23 regressions: native zoom, 0x100 turn/ETA, multi-lang RHMI, marquee, BC shadows, EGS polling, BT/USB media, CarPlay speed guard', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v0923-reg-'));
        const zoomFile = path.join(tmpDir, 'native-zoom');
        const wazeFile = path.join(tmpDir, 'waze-status.json');
        const crFile = path.join(tmpDir, 'cr-status.txt');
        fs.writeFileSync(crFile, '');
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'idle', target: 'panel', reason: "Waiting for the phone's map" }));

        const modelBase = {
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false, isCold: false, alert: null },
            efficiency: { fuelLPer100km: 7.4, tripAvgFuelL100: 7.9 },
            telemetry: {
                speedKmh: 68, rpm: 1950, stage: 'D', program: 'D', gear: 5,
                oilTempC: 92, coolantTempC: 90, gearboxOilC: 76, tripDistKm: 24.5, frangeKm: 420,
                v12: 14.2, soc12: 88, navRouteActive: true,
                hudNav: {
                    routeActive: true,
                    turnDistMeters: 180,
                    show: { arrow: 'right', dist: '180', unit: 'm', road: 'Main St', src: 'carplay' },
                    eta: { text: '19:45', remainSec: 900, remainMeters: 11200 },
                },
            },
        };

        // 1. Disconnected CarPlay FullView speed guard (Item 9) & nativeMapZoom writer (Item 1)
        class GuardCR extends EventEmitter {
            constructor() { super(); this._n = 1; this.targets = 'map:1088x480,panel:1920x720'; this.hostMask = true; this.hostLayers = true; this.texts = false; this.created = []; }
            connect() { this.emit('ready'); }
            close() {}
            image(opts) { const ref = this._n++; this.created.push(Object.assign({ ref }, opts)); return ref; }
            pixels() { return true; }
            set() {}
            host() {}
            unhost() {}
        }
        const rGuard = new OverlayRenderer({ ClusterRender: GuardCR, allowPanel: true, wazeStatusPath: wazeFile, crStatusPath: crFile, nativeZoomPath: zoomFile });
        rGuard.connect();
        rGuard.cr.emit('host', 'map', { into: 'panel' });
        rGuard.cr.emit('hosting', 'map', { state: 'live' });
        rGuard.render(modelBase, { enabled: true, mapHostMode: 'fullview_dials', nativeMapZoom: '120' }, 1000);
        assert.strictEqual(rGuard.lastSummary.showClusterSpeed, false, 'FullView auto speed MUST stay hidden when CarPlay is not connected (wazeStatus=idle)');
        assert.strictEqual(fs.readFileSync(zoomFile, 'utf8').trim(), '120', 'nativeMapZoom setting must write atomically to nativeZoomPath');

        // #36: projected guidance can remain live when the map stream stops.
        for (const mode of ['native', 'center_panel', 'fullview_dials']) {
            rGuard.render(modelBase, { enabled: true, mapHostMode: mode, clusterTurnCard: true, clusterEtaPill: true }, 1050);
            assert.strictEqual(rGuard.lastSummary.showClusterTurnCard, false, mode);
            assert.strictEqual(rGuard.lastSummary.showClusterEtaPill, false, mode);
            assert.strictEqual(rGuard._turnCardHold, null);
        }

        const rStop = new OverlayRenderer({ allowPanel: true, wazeStatusPath: wazeFile });
        const stopSettings = { enabled: true, mapHostMode: 'center_panel', clusterTurnCard: true, clusterEtaPill: true };
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'showing', target: 'map' }));
        rStop.render(modelBase, stopSettings, 1000);
        assert(rStop.lastSummary.showClusterTurnCard && rStop.lastSummary.showClusterEtaPill);
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'idle', target: 'map' }));
        rStop.render(modelBase, stopSettings, 1600);
        assert(!rStop.lastSummary.showClusterTurnCard && !rStop.lastSummary.showClusterEtaPill);
        assert(!rStop.layers.guidance_turn_card.visible && !rStop.layers.eta_pill.visible);

        fs.unlinkSync(wazeFile);
        rStop.render(modelBase, stopSettings, 2200);
        assert(!rStop.lastSummary.showClusterTurnCard && !rStop.lastSummary.showClusterEtaPill);
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'showing', target: 'map' }));
        rStop.render(modelBase, stopSettings, 2800);
        assert(rStop.lastSummary.showClusterTurnCard && rStop.lastSummary.showClusterEtaPill);

        fs.unlinkSync(wazeFile);
        rStop.render(modelBase, stopSettings, 3400);
        assert(rStop.lastSummary.mapHeld && rStop.lastSummary.showClusterTurnCard);
        rStop.render(modelBase, stopSettings, 4900);
        assert(!rStop.lastSummary.mapHeld && !rStop.lastSummary.showClusterTurnCard);

        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'starting', target: 'map', reason: 'target waiting: slot locked', turn_card: 'off' }));
        rStop.render(modelBase, stopSettings, 5500);
        assert(rStop.lastSummary.independentPanel && rStop.lastSummary.showClusterTurnCard);
        const parked = Object.assign({}, modelBase, { telemetry: Object.assign({}, modelBase.telemetry, { speedKmh: 0, stage: 'P' }) });
        rStop.render(parked, stopSettings, 6100);
        assert(!rStop.lastSummary.showClusterTurnCard && !rStop.lastSummary.showClusterEtaPill);

        // Once CarPlay stream is actually showing, FullView auto speed enables cleanly
        fs.writeFileSync(wazeFile, JSON.stringify({ state: 'showing', target: 'panel' }));
        rGuard.render(modelBase, { enabled: true, mapHostMode: 'fullview_dials', nativeMapZoom: '100' }, 1600);
        assert.strictEqual(rGuard.lastSummary.showClusterSpeed, true, 'FullView auto speed must show once waze-on-cluster is actively showing');
        assert.strictEqual(fs.readFileSync(zoomFile, 'utf8').trim(), '100', 'nativeMapZoom update to 1.0x must write 100');

        for (const state of ['waiting', 'stopped', 'live']) {
            rGuard.cr.emit('hosting', 'map', { state });
            rGuard.render(modelBase, { enabled: true, mapHostMode: 'fullview_dials', clusterTurnCard: true, clusterEtaPill: true }, 1650);
            assert.strictEqual(rGuard.lastSummary.mapHeld, state !== 'live', state);
            assert(rGuard.lastSummary.showClusterTurnCard && rGuard.lastSummary.showClusterEtaPill);
            if (state !== 'live') {
                const cold = new OverlayRenderer({ ClusterRender: GuardCR, allowPanel: true, wazeStatusPath: wazeFile, crStatusPath: crFile, nativeZoomPath: zoomFile });
                cold.connect();
                cold.cr.emit('host', 'map', { into: 'panel' });
                cold.cr.emit('hosting', 'map', { state });
                cold.render(modelBase, { enabled: true, mapHostMode: 'fullview_dials' }, 1650);
                assert(!cold.lastSummary.showClusterTurnCard && !cold.lastSummary.showClusterEtaPill);
            }
        }

        // BC: no formerly visible TPMS pixels may be presented before music.
        const bc = new OverlayRenderer({ ClusterRender: GuardCR, allowPanel: true, wazeStatusPath: wazeFile, crStatusPath: crFile, nativeZoomPath: zoomFile });
        bc.connect();
        const page = mode => bc.render(modelBase, { enabled: true, mapHostMode: 'center_panel', rightWidgetMode: mode }, 2100);
        page('tpms');
        const tpmsL = bc.layers.rw_tpms;
        page('off');
        assert(tpmsL && !tpmsL.visible);
        const order = [];
        bc.cr.pixels = ref => { if (bc.layers.rw_media && ref === bc.layers.rw_media.ref) order.push('pixels'); };
        bc.cr.set = (ref, options) => { if (bc.layers.rw_media && ref === bc.layers.rw_media.ref && options.visible) order.push('show'); };
        page('media');
        assert.deepStrictEqual(order, ['pixels', 'show']);

        // 2. Pure Native mode (0x100) Turn Card & ETA Pill with toggles and position nudges (Item 2)
        rGuard.render(modelBase, {
            enabled: true, mapHostMode: 'native', clusterTurnCard: true, clusterEtaPill: true,
            turnCardNudgeX: 40, turnCardNudgeY: 20, etaPillNudgeX: -30, etaPillNudgeY: -25,
        }, 2200);
        assert.strictEqual(rGuard.lastSummary.panelAllowed, false, 'Pure Native mode releases panel 0x203');
        assert.strictEqual(rGuard.lastSummary.showNativeMapTurnCard, true, 'Pure Native mode renders turn card on 0x100');
        assert.strictEqual(rGuard.lastSummary.showNativeMapEtaPill, true, 'Pure Native mode renders ETA pill on 0x100');
        assert.strictEqual(rGuard.layers.map_turn_card.target, 'map');
        assert.strictEqual(rGuard.layers.map_turn_card.visible, true);
        assert.strictEqual(rGuard.layers.map_eta_pill.target, 'map');
        assert.strictEqual(rGuard.layers.map_eta_pill.visible, true);
        const mtcCreated = rGuard.cr.created.find((c) => c.target === 'map' && c.z === 22);
        const mepCreated = rGuard.cr.created.find((c) => c.target === 'map' && c.z === 21);
        assert(mtcCreated && mtcCreated.contend === false, 'map_turn_card must use contend: false');
        assert(mepCreated && mepCreated.contend === false, 'map_eta_pill must use contend: false');
        assert(rGuard.layers.map_turn_card.rect.x > 354, 'turnCardNudgeX must shift map_turn_card right');
        assert(rGuard.layers.map_turn_card.rect.y > 12, 'turnCardNudgeY must shift map_turn_card down');
        assert(rGuard.layers.map_eta_pill.rect.x < 364, 'etaPillNudgeX must shift map_eta_pill left');
        assert(rGuard.layers.map_eta_pill.rect.y < 422, 'etaPillNudgeY must shift map_eta_pill up');

        // Toggling turn card & ETA off in Pure Native mode hides both 0x100 layers
        rGuard.render(modelBase, { enabled: true, mapHostMode: 'native', clusterTurnCard: false, clusterEtaPill: false }, 2800);
        assert.strictEqual(rGuard.lastSummary.showNativeMapTurnCard, false);
        assert.strictEqual(rGuard.lastSummary.showNativeMapEtaPill, false);
        assert.strictEqual(rGuard.layers.map_turn_card.visible, false);
        assert.strictEqual(rGuard.layers.map_eta_pill.visible, false);
        rGuard.close();

        // 3. Multi-language RHMI bundle & runtime i18n auto-follow (Item 4)
        const i18nMod = require(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'i18n'));
        assert.strictEqual(i18nMod.normalizeLanguage('en_US.UTF-8'), 'en');
        assert.strictEqual(i18nMod.normalizeLanguage('de_DE'), 'en');
        assert.strictEqual(i18nMod.normalizeLanguage('zh_CN'), 'zh-CN');
        assert.strictEqual(i18nMod.normalizeLanguage('zh_TW'), 'zh-TW');
        i18nMod.setSystemLanguage('zh_CN');
        assert.strictEqual(i18nMod.setLanguage('auto'), 'zh-CN');
        i18nMod.setSystemLanguage('en_GB');
        assert.strictEqual(i18nMod.setLanguage('auto'), 'en');
        i18nMod.setSystemLanguage(null);
        i18nMod.setLanguage('en');

        const distAppDir = path.join(ROOT, 'dist', 'id7_cockpit_plus');
        if (fs.existsSync(path.join(distAppDir, 'rhmiData', 'strings', 'en_US.json'))) {
            const enStr = JSON.parse(fs.readFileSync(path.join(distAppDir, 'rhmiData', 'strings', 'en_US.json'), 'utf8'));
            const deStr = JSON.parse(fs.readFileSync(path.join(distAppDir, 'rhmiData', 'strings', 'de_DE.json'), 'utf8'));
            const cnStr = JSON.parse(fs.readFileSync(path.join(distAppDir, 'rhmiData', 'strings', 'zh_CN.json'), 'utf8'));
            const twStr = JSON.parse(fs.readFileSync(path.join(distAppDir, 'rhmiData', 'strings', 'zh_TW.json'), 'utf8'));
            assert.strictEqual(enStr.SID_APP_LANG_DETECT, 'en');
            assert.strictEqual(deStr.SID_APP_LANG_DETECT, 'en');
            assert.strictEqual(cnStr.SID_APP_LANG_DETECT, 'zh-CN');
            assert.strictEqual(twStr.SID_APP_LANG_DETECT, 'zh-TW');
            assert.strictEqual(enStr.SID_ID7_COCKPIT_PLUS_CLUSTER_TITLE, 'Cluster', 'en_US.json must have English submenu titles');
            assert.strictEqual(deStr.SID_ID7_COCKPIT_PLUS_CLUSTER_TITLE, 'Cluster', 'de_DE.json must fall back to English, not Chinese');
            assert.notStrictEqual(cnStr.SID_ID7_COCKPIT_PLUS_CLUSTER_TITLE, 'Cluster', 'zh_CN.json must have Chinese submenu titles');
            assert(fs.existsSync(path.join(distAppDir, 'source', 'javascript', 'kit', 'rhmi-strings.json')), 'rhmi-strings.json must be emitted for runtime submenu switching');
            const rtSpec = JSON.parse(fs.readFileSync(path.join(distAppDir, 'source', 'javascript', 'kit', 'app-spec.json'), 'utf8'));
            const wmSetting = rtSpec.settings.find((x) => x.key === 'widgetMedia');
            assert.strictEqual(wmSetting.label, 'Right widget: Media playback', 'app-spec.json must retain canonical English keys');
        }

        // 4. Smooth Lyrics Marquee + titleSinceMs reset on lyric change (Item 5)
        const { computeTitleMarquee } = require(path.join(APP_DIR, 'media_tracker'));
        const { Canvas } = require(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'canvas'));
        const mqCv = new Canvas(420, 60);
        const shortMq = computeTitleMarquee(mqCv, 'Midnight City', 392, [38, 35, 32], 32, 2000);
        assert.strictEqual(shortMq.scrolling, false);
        assert.strictEqual(shortMq.offsetPx, 0);
        const longLyric = 'When the streetlights shimmer across the midnight boulevard we keep driving forward together';
        const mq0 = computeTitleMarquee(mqCv, longLyric, 392, [38, 35, 32], 32, 0);
        const mqMid = computeTitleMarquee(mqCv, longLyric, 392, [38, 35, 32], 32, 1800);
        assert.strictEqual(mq0.scrolling, true);
        assert.strictEqual(mq0.offsetPx, 0, 'Marquee must start at left edge (0px)');
        assert(mqMid.offsetPx > 0 && mqMid.offsetPx <= mq0.overflow, 'Marquee must advance smoothly right');

        // 5. BT/USB playback: stale CarPlayMedia PAUSED must not pause advancing BT/USB; lyrics preserved; cover refetch on 1st track (Item 8)
        const mt = new MediaTracker();
        let coverQueries = 0;
        mt._hmiSub = { proxy: { getValue: (k) => { if (k === 'coverArt') coverQueries++; return Promise.resolve(null); } } };
        mt.feedMediaPlayerState('PAUSED', 1000);
        mt.feedHmiMainMenuMetadata({ firstLineText: 'Artist Name', secondLineText: 'Album Name', thirdLineText: 'Static Album Tag' });
        mt.feedHmiMetadata({ firstLineText: 'First Lyric Line Over Bluetooth', firstLineType: 0, secondLineText: 'Artist Name', secondLineType: 1, trackId: 42 }, 1500);
        mt.feedHmiProgress({ elapsed: 10, total: 240, hasProgress: true }, 2000);
        mt.feedHmiProgress({ elapsed: 12, total: 240, hasProgress: true }, 4000);
        mt.feedMediaPlayerState('PAUSED', 4200); // stale CarPlayMedia pause must NOT override active BT/USB!
        const btSnap1 = mt.snapshot(4300, false);
        assert.strictEqual(btSnap1.playing, true, 'Advancing BT/USB progress must stay playing=true despite stale CarPlayMedia PAUSED');
        assert.strictEqual(btSnap1.title, 'First Lyric Line Over Bluetooth', 'BT/USB UNDEFINED-type lyrics must not be overwritten by hmiMainThird');
        const ts1 = btSnap1.titleSinceMs;
        // Next lyric line within same trackId resets titleSinceMs so marquee starts from left!
        mt.feedHmiMetadata({ firstLineText: 'Second Lyric Line Over Bluetooth', firstLineType: 0, secondLineText: 'Artist Name', secondLineType: 1, trackId: 42 }, 7000);
        const btSnap2 = mt.snapshot(7100, false);
        assert.strictEqual(btSnap2.title, 'Second Lyric Line Over Bluetooth');
        assert(btSnap2.titleSinceMs > ts1, 'titleSinceMs must reset on every lyric change within the same track');
        assert(mt._coverRefetchTimer && mt._coverRefetchTimer2, 'First BT/USB track must arm 2-stage cover refetch timers');
        mt.stop();

        // 6. Gearbox oil temp: DA12 fallback DID + BasicDataSet raw-48 fallback without overriding fresh EGS (Item 7)
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const egsDids = appSpec.config && appSpec.config.dids && appSpec.config.dids.egs && appSpec.config.dids.egs.gearboxOil;
        assert(Array.isArray(egsDids) && egsDids.some((d) => d.did === '6000') && egsDids.some((d) => d.did === 'DA12'), 'app.json must include both 6000 and DA12 EGS DIDs');
        const gbxWatch = {};
        const gbxHub = new SignalHub({
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: appSpec,
            settings: { get: (k) => (k === 'demo' ? 'off' : undefined) },
            signals: {
                watch(iface, _inst, handlers) { gbxWatch[iface] = handlers; return Promise.resolve({ shutdown() {} }); },
            },
        });
        gbxHub.start();
        const bdsCb = gbxWatch['de.bmw.infrastructure.analytics.BasicDataSet'].basicDataSet;
        bdsCb({ valueTemperatureTransmissionOil: 118 }); // 118 - 48 = 70 C
        assert.strictEqual(gbxHub.snapshot(Date.now()).gearboxOilC, 70, 'BasicDataSet raw 118 must decode to 70C (raw - 48)');
        gbxHub.live.gearboxOilEgsC = 84;
        gbxHub.live.gearboxOilEgsT = Date.now();
        bdsCb({ valueTemperatureTransmissionOil: 120 }); // 72 C stale BasicDataSet must NOT override fresh EGS 84 C
        assert.strictEqual(gbxHub.snapshot(Date.now()).gearboxOilC, 84, 'Fresh EGS UDS temp must take priority over BasicDataSet');
        gbxHub.stop();

        // 7. BC card shadow uniformity check (Item 6): _paintRightTrip renders cleanly with lighter uniform shadows
        const tripCv = new Canvas(536, 520);
        const rSh = new OverlayRenderer({ allowPanel: true, wazeStatusPath: wazeFile, nativeZoomPath: zoomFile });
        rSh._paintRightTrip(tripCv, modelBase.telemetry, { value: '7.4', unit: 'L/100' }, modelBase.profile, unitsMod.METRIC_PRESET, modelBase.efficiency);
        let nonZeroPx = 0;
        for (let i = 3; i < tripCv.d.length; i += 4) if (tripCv.d[i] > 0) nonZeroPx++;
        assert(nonZeroPx > 1000, 'BC trip card must render visible text with uniform lighter shadow');
        rSh.close();

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /* 36. v0.9.24 Cover Art Stability Regressions */
    await test('v0.9.24 cover art stability: poll immunity, timer cancel, same-track protection, inline-over-uri, strict chunking', () => {
        const iconPng = fs.readFileSync(path.join(APP_DIR, 'icon.png'));

        // 1. Transition { totalSize: 0 } followed by valid cover cancels _hmiEmptyRefetchTimer & never clears cover after +6s
        const mt1 = new MediaTracker();
        mt1.feedHmiMetadata({ firstLineText: 'Song 1', firstLineType: 3, secondLineText: 'Artist 1', secondLineType: 1, trackId: 1 }, Date.now());
        mt1.feedHmiCoverArt({ totalSize: 0, coverArt: [] }, true, false);
        assert(mt1._hmiEmptyRefetchTimer, 'Empty transition cover should arm _hmiEmptyRefetchTimer while pending');
        assert(mt1._coverClearAt > 0, 'Empty transition cover should arm 5s grace clear while pending');
        assert.strictEqual(mt1.feedHmiCoverArt({ coverArtId: 1, totalSize: iconPng.length, offset: 0, coverArt: iconPng }, true, false), true);
        assert.strictEqual(mt1._hmiEmptyRefetchTimer, null, 'Valid cover arrival must cancel _hmiEmptyRefetchTimer');
        assert.strictEqual(mt1._coverClearAt, 0, 'Valid cover arrival must clear _coverClearAt');
        assert.strictEqual(mt1._coverPending, false, 'Valid cover arrival must mark _coverPending=false');
        const snap1 = mt1.snapshot(Date.now() + 6000, false);
        assert(snap1.cover && snap1.cover.d, 'Cover must remain present past 5s window after valid arrival');
        mt1.stop();

        // 2. Cover arrives BEFORE playerMetadata and CarPlayMedia arrives after; poll { totalSize: 0 } never clears cover or _chunkState
        const mt2 = new MediaTracker();
        assert.strictEqual(mt2.feedHmiCoverArt({ coverArtId: 2, totalSize: iconPng.length, offset: 0, coverArt: iconPng }, true, false), true);
        mt2.feedHmiMetadata({ firstLineText: 'Song 2', firstLineType: 3, secondLineText: 'Artist 2', secondLineType: 1, trackId: 2 }, Date.now());
        mt2.feedMediaPlayerMetadata([{ key: 'TITLE', value: 'Song 2' }, { key: 'ARTIST', value: 'Artist 2' }], Date.now());
        assert.strictEqual(mt2._coverPending, false, 'Cover received just before metadata must keep _coverPending=false');
        const half = Math.floor(iconPng.length / 2);
        assert.strictEqual(mt2.feedHmiCoverArt({ coverArtId: 99, totalSize: iconPng.length, offset: 0, coverArt: iconPng.slice(0, half) }, true, false), false);
        assert(mt2._chunkState, 'Chunk 0 should start multi-chunk state');
        assert.strictEqual(mt2.feedHmiCoverArt({ totalSize: 0, coverArt: [] }, false, true), false, 'Poll empty response must return false');
        assert.strictEqual(mt2._coverClearAt, 0, 'fromPoll=true empty response must NEVER arm _coverClearAt');
        assert(mt2._chunkState, 'fromPoll=true empty response must NEVER abort active _chunkState');
        assert.strictEqual(mt2.snapshot(Date.now() + 6000, false).cover.id, mt2.cover.id, 'Poll empty response must NEVER clear cover');
        mt2.stop();

        // 3. Mid-song stray { totalSize: 0 } broadcast on same track after cover is shown must NOT wipe cover
        const mt3 = new MediaTracker();
        mt3.feedHmiMetadata({ firstLineText: 'Song 3', firstLineType: 3, secondLineText: 'Artist 3', secondLineType: 1, trackId: 3 }, Date.now());
        assert.strictEqual(mt3.feedHmiCoverArt({ coverArtId: 3, totalSize: iconPng.length, offset: 0, coverArt: iconPng }, true, false), true);
        mt3.feedHmiCoverArt({ totalSize: 0, coverArt: [] }, true, false);
        assert.strictEqual(mt3._coverClearAt, 0, 'Mid-song stray totalSize:0 broadcast must NOT arm _coverClearAt');
        assert(mt3.snapshot(Date.now() + 6000, false).cover, 'Cover must remain intact on mid-song stray totalSize:0');
        mt3.stop();

        // 4a. Track A (with cover) -> Track B (no cover): meta -> empty clears stale Cover A after 5s
        const mt4a = new MediaTracker();
        mt4a.feedHmiMetadata({ firstLineText: 'Track A', firstLineType: 3, secondLineText: 'Artist A', secondLineType: 1, trackId: 10 }, Date.now());
        assert.strictEqual(mt4a.feedHmiCoverArt({ coverArtId: 10, totalSize: iconPng.length, offset: 0, coverArt: iconPng }, true, false), true);
        mt4a._coverUpdatedAt = Date.now() - 3000;
        mt4a._lastTrackChangeAt = Date.now() - 3000;
        mt4a.feedHmiMetadata({ firstLineText: 'Track B', firstLineType: 3, secondLineText: 'Artist B', secondLineType: 1, trackId: 11 }, Date.now());
        assert.strictEqual(mt4a._coverPending, true, 'Switching to new track after >1.2s must set _coverPending=true');
        mt4a.feedHmiCoverArt({ totalSize: 0, coverArt: [] }, true, false);
        assert(mt4a._coverClearAt > 0, 'New track without cover must arm 5s clear on empty broadcast');
        assert.strictEqual(mt4a.snapshot(Date.now() + 6000, false).cover, null, 'Stale Cover A must clear after 5s grace on Track B');
        mt4a.stop();

        // 4b. Track A (with cover) -> Track B (no cover): empty -> meta clears stale Cover A after 5s
        const mt4b = new MediaTracker();
        mt4b.feedHmiMetadata({ firstLineText: 'Track A', firstLineType: 3, secondLineText: 'Artist A', secondLineType: 1, trackId: 20 }, Date.now());
        assert.strictEqual(mt4b.feedHmiCoverArt({ coverArtId: 20, totalSize: iconPng.length, offset: 0, coverArt: iconPng }, true, false), true);
        mt4b._coverUpdatedAt = Date.now() - 3000;
        mt4b._lastTrackChangeAt = Date.now() - 3000;
        mt4b.feedHmiCoverArt({ totalSize: 0, coverArt: [] }, true, false);
        assert.strictEqual(mt4b._coverClearAt, 0, 'Empty before metadata must not clear Track A before switch');
        mt4b.feedHmiMetadata({ firstLineText: 'Track B', firstLineType: 3, secondLineText: 'Artist B', secondLineType: 1, trackId: 21 }, Date.now());
        assert(mt4b._coverClearAt > 0, 'Track switch immediately after empty broadcast must arm 5s clear');
        assert.strictEqual(mt4b.snapshot(Date.now() + 6000, false).cover, null, 'Stale Cover A must clear after 5s grace (empty->meta order)');
        mt4b.stop();

        // 5. Inline coverArt bytes take priority over unreadable uri/filePath
        const mt5 = new MediaTracker();
        mt5.feedHmiMetadata({ firstLineText: 'Song 5', firstLineType: 3, secondLineText: 'Artist 5', secondLineType: 1, trackId: 5 }, Date.now());
        assert.strictEqual(mt5.feedHmiCoverArt({
            coverArtId: 5,
            uri: '/nonexistent/path/cover.png',
            totalSize: iconPng.length,
            offset: 0,
            coverArt: iconPng,
        }, true, false), true, 'Inline coverArt bytes must take priority over unreadable uri');
        assert(mt5.cover && mt5.cover.d, 'Inline cover must decode cleanly despite unreadable uri');
        mt5.stop();

        // 6. Orphaned trailing chunk (offset > 0 without chunk 0) and non-image garbage do not clobber cover or _decodeSeq
        const mt6 = new MediaTracker();
        mt6.feedHmiMetadata({ firstLineText: 'Song 6', firstLineType: 3, secondLineText: 'Artist 6', secondLineType: 1, trackId: 6 }, Date.now());
        assert.strictEqual(mt6.feedHmiCoverArt({ coverArtId: 6, totalSize: iconPng.length, offset: 0, coverArt: iconPng }, true, false), true);
        const seqBefore = mt6._decodeSeq;
        const coverIdBefore = mt6.cover.id;
        assert.strictEqual(mt6.feedHmiCoverArt({ coverArtId: 60, totalSize: iconPng.length, offset: 16, coverArt: iconPng.slice(16) }, true, false), false, 'Orphaned trailing chunk must be rejected');
        assert.strictEqual(mt6.feedHmiCoverArt({ coverArtId: 61, totalSize: 64, offset: 0, coverArt: Buffer.alloc(64, 0x00) }, true, false), false, 'Non-JPEG/PNG garbage buffer must be rejected');
        assert.strictEqual(mt6._decodeSeq, seqBefore, 'Rejected orphan/garbage packets must not bump _decodeSeq');
        assert.strictEqual(mt6.cover.id, coverIdBefore, 'Existing cover must remain intact after orphan/garbage packets');
        mt6.stop();
    });

    /* 37. v0.9.25 Bluetooth & USB Multi-Instance MediaPlayer Regressions */
    await test('v0.9.25 BT/USB multi-instance MediaPlayer: discovery, live lyrics, pause freeze, silence fallback, COVER_FILE & same-artist cover refresh', async () => {
        const { discoverMediaPlayerInstances, sourceLabelForInstance } = require(path.join(APP_DIR, 'media_tracker'));
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const mpSig = appSpec.signals['de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer'];
        assert.strictEqual(mpSig._instances, '*', 'app.json MediaPlayer must declare wildcard _instances for BT/USB/CarPlay/AA');

        // 1. Instance discovery filters out overlay/chime and prioritizes CarPlay, BT, USB, AA
        const mockSigApi = {
            loadConfig: () => ({
                instances: {
                    OapGenericOverlay: 42,
                    UsbFrontA: 2,
                    ExternalDeviceBtA: 4,
                    ExternalDeviceBtB: 5,
                    CarPlayMedia: 10,
                    AndroidAutoProjected: 41,
                    UsbFrontB: 3,
                },
            }),
        };
        const discovered = discoverMediaPlayerInstances(mockSigApi);
        assert(discovered.indexOf('OapGenericOverlay') < 0, 'Overlay sink must be excluded from MediaPlayer discovery');
        assert(discovered.indexOf('CarPlayMedia') === 0, 'CarPlayMedia should rank first');
        assert(discovered.indexOf('ExternalDeviceBtA') >= 0 && discovered.indexOf('UsbFrontA') >= 0, 'BT and USB instances must be discovered');
        assert.strictEqual(sourceLabelForInstance('ExternalDeviceBtA'), 'Bluetooth');
        assert.strictEqual(sourceLabelForInstance('UsbFrontA'), 'USB');

        const watchedInsts = [];
        let shutCount = 0;
        const mtDisc = new MediaTracker();
        mtDisc.start({
            signals: {
                loadConfig: mockSigApi.loadConfig,
                watch: (iface, inst) => {
                    if (iface === 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer') watchedInsts.push(inst);
                    return Promise.resolve({ shutdown: () => { shutCount++; } });
                },
            },
        }, { info: () => {}, warn: () => {}, error: () => {} }, { skipStalk: true });
        await new Promise((res) => setTimeout(res, 15));
        assert.strictEqual(watchedInsts.length, 6, 'start() must subscribe to all 6 discovered MediaPlayer instances');
        mtDisc.stop();
        assert(shutCount >= 7, 'stop() must shut down HmiMediaState + all MediaPlayer subscriptions');

        // 2. Bluetooth (ExternalDeviceBtA) live lyrics override stale HmiMediaState line 1 + fire onMediaChange
        const changes = [];
        const mtBt = new MediaTracker({ onMediaChange: (r) => changes.push(r) });
        mtBt.feedHmiMetadata({ firstLineText: 'First Lyric Line', firstLineType: 3, secondLineText: 'Jay Chou', secondLineType: 1, trackId: 1 }, 1000);
        mtBt.feedMediaPlayerState('PLAYER_STATE_PLAY', 1000, 'ExternalDeviceBtA');
        mtBt.feedMediaPlayerMetadata([{ key: 3, value: 'First Lyric Line' }, { key: 5, value: 'Jay Chou' }], 1000, 'ExternalDeviceBtA');
        // Stale CarPlayMedia PAUSE must NOT pause active Bluetooth!
        mtBt.feedMediaPlayerState('PLAYER_STATE_PAUSE', 1500, 'CarPlayMedia');
        // Next lyric arrives ONLY on ExternalDeviceBtA while HmiMediaState stays stuck on line 1
        mtBt.feedMediaPlayerMetadata([{ key: 3, value: 'Second Lyric Line BT' }, { key: 5, value: 'Jay Chou' }], 4000, 'ExternalDeviceBtA');
        mtBt.feedMediaPlayerTime({ elapsed: 30000, total: 240000 }, 4000, 'ExternalDeviceBtA');
        const btSnap = mtBt.snapshot(5000, false);
        assert.strictEqual(btSnap.title, 'Second Lyric Line BT', 'Live BT lyric from ExternalDeviceBtA must override stale HmiMediaState line 1');
        assert.strictEqual(btSnap.playing, true, 'Idle CarPlayMedia PAUSE must not pause active BT playback');
        assert.strictEqual(btSnap.source, 'Bluetooth');
        assert(Math.abs(btSnap.elapsedSec - 31) < 0.2, 'Active BT progress should advance while playing');

        // 3. Manual Pause on BT/USB immediately freezes progress bar; Resume immediately resumes
        mtBt.feedMediaPlayerState('PLAYER_STATE_PAUSE', 5000, 'ExternalDeviceBtA');
        const pausedSnap1 = mtBt.snapshot(5000, false);
        const pausedSnap2 = mtBt.snapshot(12000, false);
        assert.strictEqual(pausedSnap1.playing, false, 'BT PAUSE must immediately set playing=false');
        assert.strictEqual(pausedSnap2.playing, false, 'BT PAUSE must remain playing=false');
        assert(Math.abs(pausedSnap2.elapsedSec - pausedSnap1.elapsedSec) < 0.01, 'Progress bar must freeze while BT is paused');
        assert(changes.indexOf('mp_pause') >= 0, 'BT PAUSE must notify onMediaChange immediately');
        mtBt.feedMediaPlayerState('PLAYER_STATE_PLAY', 13000, 'ExternalDeviceBtA');
        const resumedSnap = mtBt.snapshot(15000, false);
        assert.strictEqual(resumedSnap.playing, true, 'BT PLAY must immediately resume');
        assert(resumedSnap.elapsedSec > pausedSnap2.elapsedSec + 1.5, 'Progress bar must advance again after BT resume');
        mtBt.stop();

        // 4. Pure HmiMediaState.trackProgress silence fallback freezes after >= 3.5s silence with no MediaPlayer PLAY
        const mtSil = new MediaTracker();
        mtSil.feedHmiMetadata({ firstLineText: 'USB Track', firstLineType: 3, secondLineText: 'Artist U', secondLineType: 1, trackId: 9 }, 1000);
        mtSil.feedHmiProgress({ elapsed: 10, total: 200, hasProgress: true }, 1000);
        mtSil.feedHmiProgress({ elapsed: 11, total: 200, hasProgress: true }, 2000);
        mtSil.feedHmiProgress({ elapsed: 12, total: 200, hasProgress: true }, 3000);
        assert.strictEqual(mtSil.snapshot(4500, false).playing, true, 'Within 3.5s of last tick, pure HMI remains playing');
        const silSnap = mtSil.snapshot(7000, false);
        assert.strictEqual(silSnap.playing, false, 'After >= 3.5s of trackProgress silence without MediaPlayer PLAY, must freeze as paused');
        assert(Math.abs(silSnap.elapsedSec - 12) < 0.01, 'Frozen elapsedSec must not run away during silence');
        mtSil.feedHmiProgress({ elapsed: 13, total: 200, hasProgress: true }, 8000);
        assert.strictEqual(mtSil.snapshot(8500, false).playing, true, 'New advancing trackProgress tick must resume playing');
        mtSil.stop();

        // 5. USB/BT COVER_FILE (including file:// prefix) + same-artist track switch detected by album/duration change
        const tmpCovDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-cov-'));
        const covA = path.join(tmpCovDir, 'cover_a.png');
        const covB = path.join(tmpCovDir, 'cover_b.png');
        const iconBuf = fs.readFileSync(path.join(APP_DIR, 'icon.png'));
        // Make two distinct valid PNGs by tweaking a tEXt/comment or using solid PNG generator -> append benign trailing bytes after IEND? Better: copy icon + modify 1 byte? No, generate two distinct tiny valid PNGs!
        const zlibMod = require('zlib');
        function makeTinyPng(r, g, b) {
            const crcTbl = new Uint32Array(256);
            for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); crcTbl[n] = c >>> 0; }
            const crc32 = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = crcTbl[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
            const chunk = (type, data) => {
                const b = Buffer.alloc(12 + data.length);
                b.writeUInt32BE(data.length, 0);
                b.write(type, 4, 4, 'ascii');
                data.copy(b, 8);
                b.writeUInt32BE(crc32(b.slice(4, 8 + data.length)), 8 + data.length);
                return b;
            };
            const ihdr = Buffer.alloc(13);
            ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 2;
            const raw = Buffer.from([0, r, g, b, r, g, b, 0, r, g, b, r, g, b]);
            return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlibMod.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
        }
        fs.writeFileSync(covA, makeTinyPng(220, 40, 40));
        fs.writeFileSync(covB, makeTinyPng(40, 120, 240));
        const mtUsb = new MediaTracker();
        mtUsb.feedMediaPlayerState('PLAYER_STATE_PLAY', 1000, 'UsbFrontA');
        mtUsb.feedMediaPlayerMetadata([
            { key: 3, value: 'USB Song 1' },
            { key: 5, value: 'Same Artist' },
            { key: 7, value: 'Album One' },
            { key: 17, value: 'file://' + covA },
        ], 1000, 'UsbFrontA');
        mtUsb.feedMediaPlayerTime({ elapsed: 1000, total: 180000 }, 1000, 'UsbFrontA');
        await new Promise((res) => setTimeout(res, 60));
        assert(mtUsb.cover && mtUsb.cover.id, 'USB file:// COVER_FILE must load and decode');
        const usbCov1 = mtUsb.cover.id;
        // Switch to Track 2 by SAME artist with new COVER_FILE & duration
        mtUsb.feedMediaPlayerMetadata([
            { key: 3, value: 'USB Song 2' },
            { key: 5, value: 'Same Artist' },
            { key: 7, value: 'Album Two' },
            { key: 17, value: covB },
        ], 5000, 'UsbFrontA');
        mtUsb.feedMediaPlayerTime({ elapsed: 1000, total: 240000 }, 5000, 'UsbFrontA');
        await new Promise((res) => setTimeout(res, 60));
        assert(mtUsb.cover && mtUsb.cover.id !== usbCov1, 'Switching USB track by same artist must update cover art to new COVER_FILE');
        assert.strictEqual(mtUsb.snapshot(5200, false).source, 'USB');
        mtUsb.stop();
        fs.rmSync(tmpCovDir, { recursive: true, force: true });
    });

    /* 37. v0.9.27 BDC Sleep Guard & ReadOnlyDiag parked protection */
    await test('v0.9.27 BDC sleep guard & ReadOnlyDiag parked protection (no false silent lockout)', async () => {
        const cond = require(path.join(KIT_RT, 'condition'));
        const { ReadOnlyDiag } = require(path.join(KIT_RT, 'readonly-diag'));

        assert.strictEqual(cond.isParked(cond.fromValue({ statusConditionVehicle: 'FAHREN' })), false);
        assert.strictEqual(cond.isParked(cond.fromValue({ statusConditionVehicle: 'WOHNEN' })), false);
        assert.strictEqual(cond.isParked(cond.fromValue({ statusConditionVehicle: 'PARKEN_BN_IO' })), true);
        assert.strictEqual(cond.isParked(cond.fromValue({ statusConditionVehicle: 'PARKEN_BN_NIO' })), true);
        assert.strictEqual(cond.powerOn('FULL_ON_USER_ON'), true);
        assert.strictEqual(cond.powerOn('POWERDOWN_MODE_USER_OFF'), false);

        const origNow = Date.now;
        let fakeNow = 1000000;
        Date.now = () => fakeNow;
        try {
            const watches = {};
            const mockSignals = {
                watch(iface, _inst, h) { watches[iface] = h; return Promise.resolve({ shutdown() {} }); },
                proxy() { return Promise.resolve(null); },
                on() { return Promise.resolve(); },
                onAvailable() { return Promise.resolve(); },
            };
            const noopLog = { info() {}, warn() {}, error() {}, debug() {} };
            const rod = new ReadOnlyDiag(mockSignals, noopLog, { silentAfter: 2 });
            await rod.init();
            watches[cond.IFACE].VehicleCondition({ statusConditionVehicle: 'PARKEN_BN_IO' });
            assert.strictEqual(rod.parked, false, 'before 60s grace elapses, parked must be false');
            fakeNow += 65000;
            assert.strictEqual(rod.parked, true, 'after 60s grace while PARKEN_BN_IO, parked must be true');

            const r1 = await rod.physical(0x18, 0x22, [0xF1, 0x90]);
            assert.strictEqual(r1, null, 'parked physical() must resolve null without sending');
            assert.strictEqual(rod.stats.sent, 0, 'parked physical() must not send on TASU');
            assert.strictEqual(rod.stats.missed, 0, 'parked physical() must not increment missed');
            assert.strictEqual(rod.misses[0x18] || 0, 0, 'parked physical() must not increment per-ECU misses');
            assert.strictEqual(rod.silent(0x18), false, 'parked physical() must not mark ECU silent');

            const disc = await rod.discover();
            assert.strictEqual(disc.size, 0, 'parked discover() must return empty map');
            assert.strictEqual(rod.stats.sent, 0);

            watches[cond.IFACE].VehicleCondition({ statusConditionVehicle: 'FAHREN' });
            assert.strictEqual(rod.parked, false, 'FAHREN must exit parked immediately');
        } finally {
            Date.now = origNow;
        }
    });

    /* 38. v0.9.27 Language normalization, detection priority & locale catalogs */
    await test('v0.9.27 i18n language auto-detection, BMW enum mapping & locale coverage', () => {
        const distKitDir = path.join(ROOT, 'dist', 'id7_cockpit_plus', 'source', 'javascript', 'kit');
        const i18n = require(path.join(fs.existsSync(path.join(distKitDir, 'locale.json')) ? distKitDir : KIT_RT, 'i18n'));
        assert.strictEqual(i18n.normalizeLanguage('CHINESISCH_SIMPLE'), 'zh-CN');
        assert.strictEqual(i18n.normalizeLanguage('KANTONESISCH_SIMPLE'), 'zh-CN');
        assert.strictEqual(i18n.normalizeLanguage('CHINESISCH_TRADITIONELL'), 'zh-TW');
        assert.strictEqual(i18n.normalizeLanguage('ENGLISCH_UK'), 'en');
        assert.strictEqual(i18n.normalizeLanguage({ currentDisplayLanguage: 'CHINESISCH_SIMPLE' }), 'zh-CN');
        assert.strictEqual(i18n.normalizeLanguage('auto'), null);

        // Ensure mgu.js checks screen _TITLE StringBundle & ignores POSIX LANG=en_US.UTF-8 false-positive
        const mguSrc = fs.readFileSync(path.join(KIT_RT, 'mgu.js'), 'utf8');
        assert.ok(mguSrc.includes("'_TITLE'") && mguSrc.includes('SID_APP_LANG_DETECT'), 'mgu.js must probe screen _TITLE StringBundle');
        assert.ok(mguSrc.includes('_lastDetectedLang') && mguSrc.includes("norm === 'zh-CN' || norm === 'zh-TW'"), 'mgu.js must persist _lastDetectedLang and not let LANG=en overwrite car language');

        const cn = JSON.parse(fs.readFileSync(path.join(KIT_RT, 'locales', 'zh-CN.json'), 'utf8'));
        const tw = JSON.parse(fs.readFileSync(path.join(KIT_RT, 'locales', 'zh-TW.json'), 'utf8'));
        ['Oil red warning temp', 'Coolant red warning temp', 'Gearbox red warning temp', 'Media card show album line',
            'EV REGEN', 'GAS ENGINE', 'SAILING  -  COASTING FREE', 'CHECK', 'Since start'].forEach((k) => {
            assert.ok(Object.prototype.hasOwnProperty.call(cn, k) && cn[k], 'zh-CN missing key: ' + k);
            assert.ok(Object.prototype.hasOwnProperty.call(tw, k) && tw[k], 'zh-TW missing key: ' + k);
        });
    });

    /* 39. v0.9.27 Right Media progress bar (ICE orange vs EV cyan) & album line */
    await test('v0.9.27 Right Media bar color adapts to ICE orange vs EV/PHEV cyan + 3-line album', () => {
        const tmpD = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-media-col-'));
        const rMed = new OverlayRenderer({
            allowPanel: true,
            wazeStatusPath: path.join(tmpD, 'w.json'),
            nativeZoomPath: path.join(tmpD, 'z'),
        });
        const cvIce = new Canvas(536, 520);
        const cvEv = new Canvas(536, 520);
        const mediaObj = {
            active: true, playing: true, title: 'Midnight City', artist: 'M83', album: 'Hurry Up, We\'re Dreaming',
            totalSec: 240, elapsedSec: 120, remainSec: 120, frac: 0.5, source: 'CarPlay',
        };
        rMed._paintRightMedia(cvIce, mediaObj, null, 1244, 88, false, { isIce: true, showAlbum: true });
        rMed._paintRightMedia(cvEv, mediaObj, null, 1244, 88, false, { isIce: false, showAlbum: false });

        // Sample progress bar filled region (barX0=42..220 at y=428, shifted UP 16px from 444)
        let iceOrangePx = 0;
        let evCyanPx = 0;
        let oldZonePx = 0;
        for (let x = 60; x < 180; x++) {
            const oi = (428 * 536 + x) * 4;
            if (cvIce.d[oi + 3] > 200 && cvIce.d[oi] > 220 && cvIce.d[oi + 1] >= 90 && cvIce.d[oi + 1] <= 150 && cvIce.d[oi + 2] < 60) iceOrangePx++;
            if (cvEv.d[oi + 3] > 200 && cvEv.d[oi] < 100 && cvEv.d[oi + 1] > 180 && cvEv.d[oi + 2] > 220) evCyanPx++;
            if (cvIce.d[(444 * 536 + x) * 4 + 3] > 0) oldZonePx++;
        }
        assert(iceOrangePx > 80, 'ICE Media progress bar must render BMW orange pixels, got ' + iceOrangePx);
        assert(evCyanPx > 80, 'EV/PHEV Media progress bar must render cyan pixels, got ' + evCyanPx);
        assert.strictEqual(oldZonePx, 0, 'Raised progress bar must leave old y=444 zone clear');

        // Verify 3-line mode leaves clean transparent gap between OEM cover bottom (y=274) and title top (y>=288)
        let gapPx = 0;
        for (let y = 276; y <= 283; y++) {
            for (let x = 100; x < 340; x++) {
                if (cvIce.d[(y * 536 + x) * 4 + 3] > 0) gapPx++;
            }
        }
        assert.strictEqual(gapPx, 0, '3-line Media title must not overlap OEM cover bottom (gap y=276..283 must be empty), got ' + gapPx);
        rMed.close();
        fs.rmSync(tmpD, { recursive: true, force: true });
    });

    /* 40. v0.9.27 Curved Efficiency widget (BEV / PHEV / ICE) & ResetLogic3 decoding */
    await test('v0.9.27 Curved Efficiency boomerang widget (BEV/PHEV/ICE) & ResetLogic3', () => {
        const unitsMod = require(path.join(APP_DIR, 'units'));
        const { decodeResetLogicData, RegenTracker } = require(path.join(APP_DIR, 'signals'));
        const { formatEfficiencyStatus } = require(path.join(APP_DIR, 'overlay_renderer'));

        const rl = decodeResetLogicData({
            activeResetLogic: 4,
            bcUnits: { averageConsumptionCombustion: 1, averageConsumptionElectric: 1, tachoDigital: 1 },
            bcData3: [{
                resetOption: 4,
                consumptionCombustionAverageDigit: 72,
                consumptionElectricAverageDigit: 168,
                counterDistanceEDrive: 245,
                counterDistanceCoasting: 42,
                counterDistance: 342,
                speedAverage: 480,
            }],
        }, unitsMod.METRIC_PRESET);
        assert.strictEqual(rl.resetLabel, 'SINCE START');
        assert(Math.abs(rl.avgFuelL100 - 7.2) < 0.05);
        assert(Math.abs(rl.avgEvKmPerKwh - (100 / 16.8)) < 0.05);
        assert(Math.abs(rl.edriveDistKm - 24.5) < 0.05);
        assert(Math.abs(rl.coastingDistKm - 4.2) < 0.05);

        const rt = new RegenTracker();
        rt.update(-18, 6, 60, 'D', 1000);
        rt.update(-18, 6, 55, 'D', 3000);
        assert.strictEqual(rt.pct(), 75);

        const tmpD = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-eff-'));
        const rEff = new OverlayRenderer({
            allowPanel: true,
            wazeStatusPath: path.join(tmpD, 'w.json'),
            nativeZoomPath: path.join(tmpD, 'z'),
        });
        const baseTel = {
            frangeKm: 420, erangeKm: 65, tripDistKm: 34.2, tripMinutes: 42,
            bcEdriveKm: 18.4, bcCoastingKm: 3.1, bcAvgSpeedKmh: 52, bcResetLabel: 'Since start',
            avgFuelL100: 7.4, avgEvKmPerKwh: 5.8, hvKw: -12, regenRecoveryPct: 38,
        };
        const cvIceEff = new Canvas(536, 520);
        const cvPhevEff = new Canvas(536, 520);
        const cvBevEff = new Canvas(536, 520);
        rEff._paintRightTrip(cvIceEff, Object.assign({}, baseTel, { hvKw: null }), { value: '6.8', unit: 'L/100' }, { vehicleType: 'ice', isEv: false, mode: 'gas_warm' }, unitsMod.METRIC_PRESET, { fuelLPer100km: 6.8, isDfco: false, tripAvgFuelL100: 7.4 });
        rEff._paintRightTrip(cvPhevEff, baseTel, { value: '6.2', unit: 'km/kWh' }, { vehicleType: 'phev', isEv: true, mode: 'ev_regen' }, unitsMod.METRIC_PRESET, { evKmPerKwh: 6.2, isDfco: false });
        rEff._paintRightTrip(cvBevEff, baseTel, { value: '6.4', unit: 'km/kWh' }, { vehicleType: 'bev', isEv: true, mode: 'ev_drive' }, unitsMod.METRIC_PRESET, { evKmPerKwh: 6.4, isDfco: false });

        const countNz = (cv) => { let n = 0; for (let i = 3; i < cv.d.length; i += 4) if (cv.d[i] > 0) n++; return n; };
        assert(countNz(cvIceEff) > 15000 && countNz(cvPhevEff) > 15000 && countNz(cvBevEff) > 15000, 'Curved Efficiency gauge must paint across ICE/PHEV/BEV');
        assert.ok(formatEfficiencyStatus({ sailing: true }, {}, { vehicleType: 'ice', isEv: false }, unitsMod.METRIC_PRESET).text.length > 0);
        rEff.close();
        fs.rmSync(tmpD, { recursive: true, force: true });
    });

    /* 41. v0.9.27 Vehicle Health schematic & custom red warning temps */
    await test('v0.9.27 Vehicle Health top-down schematic & custom bottom-left red warning thresholds', () => {
        const unitsMod = require(path.join(APP_DIR, 'units'));
        const { getCarTopSchematic } = require(path.join(APP_DIR, 'car_schematic'));
        const { detectAnomaly } = require(path.join(APP_DIR, 'vehicle_profile'));
        const { formatCornerRightMetric, resolveTempThresholds } = require(path.join(APP_DIR, 'overlay_renderer'));

        const schem = getCarTopSchematic();
        assert(schem && schem.w === 108 && schem.h === 216 && schem.d.length === 108 * 216 * 4, 'Car schematic must render 108x216 RGBA sprite');

        const customThresh = resolveTempThresholds({ coldOilC: 70, oilWarnC: 110, coolantWarnC: 100, gearboxWarnC: 95 });
        assert.strictEqual(customThresh.oilWarnC, 110);
        assert.strictEqual(customThresh.coolantWarnC, 100);
        assert.strictEqual(customThresh.gearboxWarnC, 95);

        const gbxRight = formatCornerRightMetric({ gearboxOilC: 96 }, unitsMod.METRIC_PRESET, 'gbx', customThresh);
        assert.strictEqual(gbxRight.col, '#ef4444', 'GBX corner_right must turn red at custom gearboxWarnC=95');
        const gbxAlert = detectAnomaly({ gearboxOilC: 96 }, unitsMod.METRIC_PRESET, {}, 5000, { gearboxWarnC: 95 });
        assert(gbxAlert && gbxAlert.id === 'gbox', 'detectAnomaly must respect custom gearboxWarnC=95');

        const tmpD = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-health-'));
        const rH = new OverlayRenderer({
            allowPanel: true,
            wazeStatusPath: path.join(tmpD, 'w.json'),
            nativeZoomPath: path.join(tmpD, 'z'),
        });

        // Bottom-left & map-left red pixel check at custom thresholds
        const cvCl = new Canvas(132, 68);
        const cvMl = new Canvas(148, 70);
        rH._paintCornerLeft(cvCl, { oilTempC: 112, coolantTempC: 102, gearboxOilC: 97 }, unitsMod.METRIC_PRESET, 'oil_cool', customThresh, false);
        rH._paintMapLeft(cvMl, { oilTempC: 112, coolantTempC: 102, gearboxOilC: 97 }, unitsMod.METRIC_PRESET, 'oil_gbx', customThresh);
        const countRedPx = (cv) => {
            let n = 0;
            for (let i = 0; i < cv.d.length; i += 4) if (cv.d[i + 3] > 180 && cv.d[i] > 210 && cv.d[i + 1] < 100 && cv.d[i + 2] < 100) n++;
            return n;
        };
        assert(countRedPx(cvCl) > 40, 'corner_left must render red digits when oil/coolant exceed custom warn thresholds');
        assert(countRedPx(cvMl) > 40, 'map_left must render red digits when oil/gbx exceed custom warn thresholds');

        // Vehicle Health normal views (PHEV / ICE / BEV) + TPMS alert view
        const cvHealthPhev = new Canvas(536, 520);
        const cvHealthIce = new Canvas(536, 520);
        const cvHealthBev = new Canvas(536, 520);
        const tpmsSample = {
            FL: { pressureBar: 2.5, targetBar: 2.5, tempC: 32 },
            FR: { pressureBar: 2.5, targetBar: 2.5, tempC: 33 },
            RL: { pressureBar: 2.7, targetBar: 2.7, tempC: 34 },
            RR: { pressureBar: 2.7, targetBar: 2.7, tempC: 34 },
        };
        rH._paintRightTpmsAlerts(cvHealthPhev, { tpms: tpmsSample, v12: 14.1, soc12: 88, hvVolts: 356, battTempC: 24, gearboxOilC: 68 }, null, unitsMod.METRIC_PRESET, { profile: { vehicleType: 'phev' }, thresholds: customThresh });
        rH._paintRightTpmsAlerts(cvHealthIce, { tpms: tpmsSample, v12: 14.2, soc12: 91, oilTempC: 98, gearboxOilC: 82 }, null, unitsMod.METRIC_PRESET, { profile: { vehicleType: 'ice' }, thresholds: customThresh });
        rH._paintRightTpmsAlerts(cvHealthBev, { tpms: tpmsSample, v12: 14.0, soc12: 90, hvVolts: 398, battTempC: 26, hvSocPct: 78, erangeKm: 320 }, null, unitsMod.METRIC_PRESET, { profile: { vehicleType: 'bev' }, thresholds: customThresh });
        const countNz = (cv) => { let n = 0; for (let i = 3; i < cv.d.length; i += 4) if (cv.d[i] > 0) n++; return n; };
        assert(countNz(cvHealthPhev) > 15000 && countNz(cvHealthIce) > 15000 && countNz(cvHealthBev) > 15000, 'Vehicle Health must render schematic + vitals cleanly across PHEV/ICE/BEV');

        rH.close();
        fs.rmSync(tmpD, { recursive: true, force: true });
    });

    /* 42. v0.9.28 Media pause/disconnect/Android Auto & Efficiency card polish */
    await test('v0.9.28 media pause freeze, disconnect reset, Android Auto metadata/cover & Efficiency polish', async () => {
        const unitsMod = require(path.join(APP_DIR, 'units'));
        const { imageSize } = require(path.join(APP_DIR, 'image_decode'));
        const { decodeResetLogicData } = require(path.join(APP_DIR, 'signals'));
        const { formatEfficiencyStatus } = require(path.join(APP_DIR, 'overlay_renderer'));

        // 1. Pause-at-boot stays frozen; play advances; pause + re-emitted HmiMediaState metadata stays frozen; numeric 0 / IDLE pauses; silent pause works without >=2 ticks
        const mtP = new MediaTracker();
        mtP.feedHmiMetadata({ firstLineText: 'Song P', firstLineType: 3, secondLineText: 'Artist P', secondLineType: 1, trackId: 10 }, 1000);
        mtP.feedHmiProgress({ elapsed: 40, total: 200, hasProgress: true }, 1000);
        const bootPaused1 = mtP.snapshot(1000, false);
        const bootPaused2 = mtP.snapshot(6000, false);
        assert.strictEqual(bootPaused1.playing, false, 'Fresh MediaTracker must start paused until playback confirmed');
        assert(Math.abs(bootPaused2.elapsedSec - 40) < 0.01, 'Boot-paused progress bar must NOT advance');

        mtP.feedMediaPlayerState('PLAYER_STATE_PLAY', 7000, 'CarPlayMedia');
        mtP.feedMediaPlayerMetadata([{ key: 3, value: 'Song P' }, { key: 5, value: 'Artist P' }], 7000, 'CarPlayMedia');
        mtP.feedMediaPlayerTime({ elapsed: 40000, total: 200000 }, 7000, 'CarPlayMedia');
        const playingSnap = mtP.snapshot(10000, false);
        assert.strictEqual(playingSnap.playing, true);
        assert(playingSnap.elapsedSec > 42.5, 'Playing track must advance progress');

        mtP.feedMediaPlayerState('PLAYER_STATE_PAUSE', 10000, 'CarPlayMedia');
        // Re-emitted HmiMediaState metadata on pause must NOT flip playing back to true!
        mtP.feedHmiMetadata({ firstLineText: 'Song P', firstLineType: 3, secondLineText: 'Artist P', secondLineType: 1, trackId: 10 }, 10200);
        const pAfter1 = mtP.snapshot(10500, false);
        const pAfter2 = mtP.snapshot(18000, false);
        assert.strictEqual(pAfter1.playing, false, 'Re-emitted HMI metadata after PAUSE must stay paused');
        assert(Math.abs(pAfter2.elapsedSec - pAfter1.elapsedSec) < 0.01, 'Progress bar must remain frozen after pause + HMI metadata re-emit');

        mtP.feedMediaPlayerState(1, 19000, 'CarPlayMedia');
        assert.strictEqual(mtP.snapshot(19500, false).playing, true);
        mtP.feedMediaPlayerState({ playerState: 0 }, 20000, 'CarPlayMedia');
        assert.strictEqual(mtP.snapshot(20500, false).playing, false, 'Numeric 0 (STOPPED/IDLE) playerState must set playing=false');
        mtP.feedMediaPlayerState('PLAYER_STATE_PLAY', 21000, 'CarPlayMedia');
        mtP.feedMediaPlayerState('IDLE', 21500, 'CarPlayMedia');
        assert.strictEqual(mtP.snapshot(22000, false).playing, false, 'String IDLE playerState must set playing=false');
        mtP.stop();

        // Silent pause freezes even when _hmiProgAdvCount === 1 (single advancing pair after track switch)
        const mtSil1 = new MediaTracker();
        mtSil1.feedHmiMetadata({ firstLineText: 'OneTick', firstLineType: 3, secondLineText: 'Art', secondLineType: 1, trackId: 2 }, 1000);
        mtSil1.feedHmiProgress({ elapsed: 5, total: 180, hasProgress: true }, 1000);
        mtSil1.feedHmiProgress({ elapsed: 6, total: 180, hasProgress: true }, 2000);
        assert.strictEqual(mtSil1.snapshot(3000, false).playing, true);
        assert.strictEqual(mtSil1.snapshot(6000, false).playing, false, 'Silent pause must freeze after >=3.5s even with _hmiProgAdvCount=1');
        mtSil1.stop();

        // 2. Full disconnect resets active=false after 5s hold even if stale MediaPlayer & hmiMain exist
        const mtDisc = new MediaTracker();
        mtDisc.feedMediaPlayerState('PLAYER_STATE_PLAY', 1000, 'CarPlayMedia');
        mtDisc.feedMediaPlayerMetadata([{ key: 3, value: 'Last Song' }, { key: 5, value: 'Last Artist' }, { key: 7, value: 'Last Album' }], 1000, 'CarPlayMedia');
        mtDisc.feedHmiMainMenuMetadata({ firstLineText: 'Last Artist', secondLineText: 'Last Album', thirdLineText: 'Last Song' });
        mtDisc.feedHmiMetadata({ firstLineText: 'Last Song', firstLineType: 3, secondLineText: 'Last Artist', secondLineType: 1, trackId: 5 }, 1000);
        mtDisc.feedMediaPlayerState('PLAYER_STATE_PAUSE', 2000, 'CarPlayMedia');
        mtDisc.feedHmiMetadata({ firstLineText: '', secondLineText: '' }, 2000);
        assert.strictEqual(mtDisc.snapshot(5500, false).active, true, 'Within 5s disconnect hold, keep previous track');
        const discSnap = mtDisc.snapshot(7500, false);
        assert.strictEqual(discSnap.active, false, 'After >=5s empty HMI with no playing MediaPlayer, must reset to No Media Playing');
        assert.strictEqual(discSnap.title, '');
        assert.strictEqual(discSnap.cover, null);
        mtDisc.stop();

        // 3. Android Auto: 3-row Title/Artist/Album keeps title != album, refreshes album without stale m.album, accepts totalSize:0 & file:/// cover & FF FF JPEG
        const aaParsed = parseHmiPlayerMetadata({
            firstLineText: 'Song AA',
            firstLineType: 0,
            secondLineText: 'Artist AA',
            secondLineType: 1,
            threeRowText: 'Song AA\nArtist AA\nAlbum AA',
            uiType: 2,
            trackId: 1,
        });
        assert.strictEqual(aaParsed.title, 'Song AA', 'Android Auto 3-row title must NOT become album');
        assert.strictEqual(aaParsed.artist, 'Artist AA');
        assert.strictEqual(aaParsed.album, 'Album AA', 'Android Auto 3-row album must be extracted from 3rd line');

        const mtAa = new MediaTracker();
        // Stale non-playing CarPlayMedia with an old album must NOT stick onto Android Auto tracks!
        mtAa.feedMediaPlayerState('PLAYER_STATE_PAUSE', 500, 'CarPlayMedia');
        mtAa.feedMediaPlayerMetadata([{ key: 3, value: 'Old CarPlay' }, { key: 5, value: 'Old Artist' }, { key: 7, value: 'Stuck Album' }], 500, 'CarPlayMedia');
        mtAa.feedHmiMetadata({ firstLineText: 'AA Track 1', firstLineType: 0, secondLineText: 'AA Singer 1', secondLineType: 1, threeRowText: 'AA Track 1\nAA Singer 1\nAA Album 1', trackId: 1 }, 2000);
        assert.strictEqual(mtAa.snapshot(2100, false).album, 'AA Album 1', 'Album must come from active AA track, not stale CarPlayMedia');
        mtAa.feedHmiMetadata({ firstLineText: 'AA Track 2', firstLineType: 0, secondLineText: 'AA Singer 2', secondLineType: 1, threeRowText: 'AA Track 2\nAA Singer 2\nAA Album 2', trackId: 2 }, 4000);
        assert.strictEqual(mtAa.snapshot(4100, false).album, 'AA Album 2', 'Album must refresh cleanly on track change');

        // Cover with totalSize:0 & valid PNG bytes must decode (not be dropped!)
        const iconPng = fs.readFileSync(path.join(APP_DIR, 'icon.png'));
        assert.strictEqual(mtAa.feedHmiCoverArt({ totalSize: 0, offset: 0, coverArt: iconPng }, true), true, 'Valid single-shot cover with totalSize:0 must decode');
        assert(mtAa.cover && mtAa.cover.w === 176);

        // Cover with file:/// URI must load
        const tmpAaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-aa-cov-'));
        const aaCovPath = path.join(tmpAaDir, 'aa_cover.png');
        fs.writeFileSync(aaCovPath, iconPng);
        const mtAaUri = new MediaTracker();
        assert.strictEqual(mtAaUri.feedHmiCoverArt({ coverArtUri: 'file:///' + aaCovPath.replace(/\\/g, '/').replace(/^\//, '') }, true), true);
        await new Promise((res) => setTimeout(res, 60));
        if (process.platform !== 'win32') {
            assert(mtAaUri.cover && mtAaUri.cover.w === 176);
        }
        mtAaUri.stop();
        fs.rmSync(tmpAaDir, { recursive: true, force: true });
        mtAa.stop();

        // JPEG with 0xFF 0xFF padding bytes before SOF0 must parse dimensions cleanly
        const jpegPad = Buffer.from([0xFF, 0xD8, 0xFF, 0xFF, 0xC0, 0x00, 0x11, 0x08, 0x01, 0x00, 0x01, 0x00, 0x03, 0x01, 0x11, 0x00, 0x00, 0x00]);
        const jDim = imageSize(jpegPad);
        assert(jDim && jDim.kind === 'jpeg' && jDim.w === 256 && jDim.h === 256, 'JPEG with 0xFF fill bytes must parse SOF dimensions');

        // 4. Efficiency card: ResetLogic3 dateTimeTrip:{hour:0,minute:0} ignored; ICE status returns null (no duplicate AVG SPEED); display damper throttles to 750ms
        const rlZero = decodeResetLogicData({
            activeResetLogic: 4,
            bcUnits: { averageConsumptionCombustion: 1, tachoDigital: 1 },
            bcData3: [{
                resetOption: 4,
                consumptionCombustionAverageDigit: 85,
                counterDistance: 342,
                speedAverage: 520,
                dateTimeTrip: { hour: 0, minute: 0 },
            }],
        }, unitsMod.METRIC_PRESET);
        assert.strictEqual(rlZero.tripMinutes, null, 'ResetLogic3 dateTimeTrip (reset timestamp) must NOT set tripMinutes=0');

        const effHub = new SignalHub({
            log: { info: () => {}, warn: () => {}, error: () => {} },
            spec: JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8')),
            settings: { get: (k) => (k === 'demo' ? 'off' : undefined) },
            signals: { watch: () => Promise.resolve({ shutdown() {} }) },
        });
        effHub.live.bcTripDistKm = 34.2;
        effHub.live.rlAvgSpeedKmh = 52;
        effHub.live.tripMinutes = 0; // stale 0 from KombiIF
        const effSnap = effHub.snapshot(Date.now());
        assert.strictEqual(effSnap.tripMinutes, 39, 'tripMinutes must fall back to tripDistKm/avgSpeedKmh*60 (39 min) when KombiIF is 0');
        effHub.stop();

        assert.strictEqual(formatEfficiencyStatus({ bcAvgSpeedKmh: 52 }, { isDfco: false }, { vehicleType: 'ice', isEv: false }, unitsMod.METRIC_PRESET), null,
            'ICE normal driving must return null status (no duplicate upper AVG SPEED)');
        assert.ok(formatEfficiencyStatus({ bcAvgSpeedKmh: 52 }, { isDfco: true }, { vehicleType: 'ice', isEv: false }, unitsMod.METRIC_PRESET).text.length > 0,
            'ICE DFCO coasting must still show status');

        const tmpEffD = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-eff-damp-'));
        const rDamp = new OverlayRenderer({ allowPanel: true, wazeStatusPath: path.join(tmpEffD, 'w.json'), nativeZoomPath: path.join(tmpEffD, 'z') });
        const iceProf = { vehicleType: 'ice', isEv: false };
        const d0 = rDamp._smoothTripEfficiency({ fuelLPer100km: 8.0, isDfco: false }, iceProf, 1000);
        const d1 = rDamp._smoothTripEfficiency({ fuelLPer100km: 14.0, isDfco: false }, iceProf, 1100); // +100ms: bar moves smoothly (10.28), number holds (8.0)
        const d2 = rDamp._smoothTripEfficiency({ fuelLPer100km: 14.0, isDfco: false }, iceProf, 1260); // +260ms >= 250ms: number updates to smoothed bar
        const dStop = rDamp._smoothTripEfficiency({ fuelLPer100km: null, isDfco: false }, iceProf, 1400); // stopped -> both immediate
        assert(Math.abs(d0.fuelLPer100km - 8.0) < 0.01 && Math.abs(d0.fuelBarLPer100km - 8.0) < 0.01);
        assert(d1.fuelBarLPer100km > 9.5 && d1.fuelBarLPer100km < 11.0, 'Curved bar must respond smoothly at 100ms, got ' + d1.fuelBarLPer100km);
        assert(Math.abs(d1.fuelLPer100km - 8.0) < 0.01, 'Within 250ms window, numeric readout must hold steady');
        assert(d2.fuelLPer100km > 11.0 && Math.abs(d2.fuelLPer100km - d2.fuelBarLPer100km) < 0.01, 'After 250ms, numeric readout must sync to smoothed bar value, got ' + d2.fuelLPer100km);
        assert.strictEqual(dStop.fuelLPer100km, null, 'Stopped (---) transition must update numeric immediately');
        assert.strictEqual(dStop.fuelBarLPer100km, null, 'Stopped (---) transition must update curved bar immediately');
        rDamp.close();
        fs.rmSync(tmpEffD, { recursive: true, force: true });
    });

    /* 44. Option C: nav_tracker 150m junction trigger, QR PNG, CidVisionClient IPC, 112-pt wing junction mask, HUD Priority 1/2, Sport pause & Calibration */
    await test('Option C: HUD junction priority 1/2, Right-BC 3D junction wing mask & BC dismiss, protocol-first lane cutout, Sport pause & QR calibration', async () => {
        const { renderQrPng } = require(path.join(APP_DIR, 'qr_gen'));
        const { CidVisionClient, buildDemoLaneRgba, buildDemoJunctionRgba } = require(path.join(APP_DIR, 'cid_vision_client'));
        const { buildWingJunctionImage } = require(path.join(APP_DIR, 'image_decode'));

        // 1. Pure-JS QR code PNG generator
        const qrBuf = renderQrPng('http://172.16.222.1:18777/?t=0123456789abcdef', { size: 280 });
        assert(Buffer.isBuffer(qrBuf) && qrBuf.length > 200, 'QR PNG must be non-empty buffer');
        assert.strictEqual(qrBuf.slice(0, 8).toString('hex'), '89504e470d0a1a0a', 'QR PNG must have valid PNG signature');
        const qrW = qrBuf.readUInt32BE(16);
        const qrH = qrBuf.readUInt32BE(20);
        assert(qrW === qrH && qrW >= 200 && qrW <= 280, 'QR PNG must be square ~280px, got ' + qrW + 'x' + qrH);

        // 2. nav_tracker <= 150m trigger + post-turn hold + straight-on / BMW non-trigger
        const nt = new NavTracker();
        nt.feedField('carplay', 'projectedGuidanceActive', { projectedGuidanceActive: true }, 1000);
        nt.feedField('guidance', 'guidingProvider', 'CAR_PLAY', 1000);
        nt.feedEvents({
            viewContent: [{
                eventsInView: [{
                    maneuver: {
                        intersection: {
                            uid: 101,
                            turnDirection: 'RIGHT',
                            formattedDistance: { distance: '120', unit: 'METER', rawDistance: 120 },
                            description: { elements: [{ text: 'Main St' }] },
                        },
                    },
                }],
            }],
        }, 1200, 1100);
        const sn1 = nt.snapshot(1200, 1200);
        assert.strictEqual(sn1.needsJunction, true);
        assert.strictEqual(sn1.junctionTrigger, true, 'CarPlay right turn at 120m must trigger Priority-2 junction');

        // Transition from 30m -> new maneuver 600m away must hold junctionTrigger briefly (~6s)
        nt.feedEvents({
            viewContent: [{
                eventsInView: [{
                    maneuver: {
                        intersection: {
                            uid: 101,
                            turnDirection: 'RIGHT',
                            formattedDistance: { distance: '30', unit: 'METER', rawDistance: 30 },
                            description: { elements: [{ text: 'Main St' }] },
                        },
                    },
                }],
            }],
        }, 2000, 1900);
        nt.snapshot(2000, 2000);
        nt.feedEvents({
            viewContent: [{
                eventsInView: [{
                    maneuver: {
                        intersection: {
                            uid: 102,
                            turnDirection: 'STRAIGHT_ON',
                            formattedDistance: { distance: '600', unit: 'METER', rawDistance: 600 },
                            description: { elements: [{ text: 'Oak Ave' }] },
                        },
                    },
                }],
            }],
        }, 3000, 2900);
        assert.strictEqual(nt.snapshot(3000, 3000).junctionTrigger, true, 'Post-turn transition must hold junctionTrigger for ~6s');
        assert.strictEqual(nt.snapshot(10000, 10000).junctionTrigger, false, 'After hold expires, straight-on 600m must clear junctionTrigger');

        // 3. 112-point Right-Wing 3D Junction masking
        const demoJunc = buildDemoJunctionRgba();
        const demoLane = buildDemoLaneRgba();
        const wingJunc = buildWingJunctionImage(demoJunc.rgba, demoJunc.w, demoJunc.h, 536, 520, 1244, 88);
        assert.strictEqual(wingJunc[((90 - 88) * 536 + (1300 - 1244)) * 4 + 3], 0, 'Wing junction mask must clip top outside y=90');
        assert.strictEqual(wingJunc[((358 - 88) * 536 + (1778 - 1244)) * 4 + 3], 0, 'Wing junction mask must clip outside right bezel ticks');
        assert(wingJunc[((358 - 88) * 536 + (1620 - 1244)) * 4 + 3] > 200, 'Wing junction mask must keep interior visible');

        // 4. CidVisionClient IPC control + state/RGBA hash dedup + /dev/shm/cockpit-hud-junction
        const tmpV = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-vision-test-'));
        const hudJuncFile = path.join(tmpV, 'cockpit-hud-junction');
        const vc = new CidVisionClient({ shmDir: tmpV, hudJunctionPath: hudJuncFile, cfgPaths: [path.join(tmpV, 'cfg.json')] });
        vc.updateControl({ active: true, needLane: true, needJunction: true }, 1000);
        const ctrlJson = JSON.parse(fs.readFileSync(path.join(tmpV, 'control.json'), 'utf8'));
        assert.strictEqual(ctrlJson.active, true);
        vc.updateControl({active:false,laneTrace:'0123456789abcdef'}, 1001);
        const observeControl = JSON.parse(fs.readFileSync(path.join(tmpV,'control.json')));
        assert(!observeControl.active && !observeControl.needLane && observeControl.laneTrace==='0123456789abcdef');
        vc.updateControl({active:true,needLane:true,needJunction:true},1002);
        fs.writeFileSync(path.join(tmpV, 'lane.rgba'), demoLane.rgba);
        fs.writeFileSync(path.join(tmpV, 'junction.rgba'), demoJunc.rgba);
        fs.writeFileSync(path.join(tmpV, 'state.json'), JSON.stringify({
            rev: 2, ts: 2000, grabberAlive: true,
            lane: { active: true, w: demoLane.w, h: demoLane.h, hash: 'h-lane-1', roi: 'laneUpper' },
            junction: { active: true, w: demoJunc.w, h: demoJunc.h, hash: 'h-junc-1' },
        }));
        const stV = vc.pollState(2000);
        assert.strictEqual(stV.daemonAlive, true);
        assert.strictEqual(stV.lane.active, true);
        assert.strictEqual(stV.junction.active, true);
        assert.strictEqual(stV.junction.rgba.length, demoJunc.rgba.length);

        const framePath = path.join(tmpV, 'state.json');
        const frame = JSON.parse(fs.readFileSync(framePath, 'utf8'));
        vc.updateControl({ active: true, needLane: true, needJunction: true,
            screenSeq: 2, screenOwner: 'PROJECTED' }, 2100);
        assert.strictEqual(vc.state.lane.active, false);
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(tmpV, 'control.json'), 'utf8')).screenProjected, true);
        frame.screenSeq = 1;
        fs.writeFileSync(framePath, JSON.stringify(frame));
        assert.strictEqual(vc.pollState(2450).lane.active, false);
        frame.screenSeq = 2;
        fs.writeFileSync(framePath, JSON.stringify(frame));
        assert.strictEqual(vc.pollState(2750).lane.active, true);

        // 5. OverlayRenderer Option C arbitration:
        //    - Right-BC 3D junction takeover + BC dismiss + auto-fallback
        //    - HUD Priority 1 (CID 3D) beats Priority 2 (CarPlay 150m)
        //    - HUD Priority 2 (CarPlay 150m) writes on=1 when CID 3D absent
        //    - Protocol-first lane rule (hasLanes=true hides hud_cid_lane; hasLanes=false shows it)
        //    - hudPauseInSport hides all HUD overlays and sets on=0
        const r = new OverlayRenderer({ allowPanel: true, wazeStatusPath: path.join(tmpV, 'w.json'), nativeZoomPath: path.join(tmpV, 'z') });
        const baseSettings = {
            enabled: true, displayTarget: 'both', hudNavMode: 'own_nav_minimap',
            hudJunctionMode: 'auto', cidJunctionCluster: true, cidLaneMode: 'hud',
            hudPauseInSport: false, widgetMedia: true, widgetTrip: true,
        };
        const mkModel = (overrides) => Object.assign({
            telemetry: Object.assign({
                speedKmh: 55, stage: 'D', driveMode: 'comfort',
                media: { bcStep: 0, active: false },
                hudNav: {
                    routeActive: true, guide: 'CAR_PLAY', hasLanes: false,
                    junctionTrigger: true, turnDistMeters: 110,
                    show: { kind: 'turn', dir: 'RIGHT', dist: '110', unit: 'm', road: 'Main St' },
                },
            }, overrides && overrides.telemetry),
            units: unitsMod.METRIC_PRESET,
            profile: { isEv: false, vehicleType: 'ice', engineOn: true },
            efficiency: { fuelLPer100km: 8.5, isDfco: false },
            cidVision: {
                daemonAlive: true,
                lane: Object.assign({ active: true }, demoLane),
                junction: Object.assign({ active: true }, demoJunc),
                layout: vc.layout,
            },
            syncHudJunctionCrop: (spec) => vc.syncHudJunctionCrop(spec),
        }, overrides);

        const migrate=require(path.join(APP_DIR,'driver_profile')).migrateLaneSettings;
        const legacy={cidLaneMode:'hud',amapLaneOutput:'oem',hudNativeLaneStyle:'oem',hudNavMode:'own_nav_minimap'};
        assert(migrate(legacy));
        assert.deepStrictEqual(legacy,{hudShowLanes:true,amapLaneOutput:'off',hudNavMode:'own_nav_minimap'});
        assert(!migrate(legacy));
        const rangeOf = require('../apps/id7_cockpit_plus/nav_tracker').laneRange;
        const tracker = {laneEpoch:1,nextInt:{rawMeters:300},nextIntAt:0,rawFinal:{epoch:1,at:0,total:4200}};
        assert.strictEqual(rangeOf(tracker,0,true),null);
        tracker.rawFinal={epoch:1,at:900,total:4190};
        tracker.nextIntAt=900; tracker.nextInt.rawMeters=290;
        assert.deepStrictEqual(rangeOf(tracker,1000,true),{epoch:1,total:4190,span:290});
        assert.strictEqual(rangeOf(tracker,2900,true),null);
        const player=mkModel();
        const coverPixels=Buffer.alloc(32*32*4);
        for(let i=0;i<coverPixels.length;i++) coverPixels[i]=(i*43)&255;
        player.telemetry.media.cover={id:'demo',w:32,h:32,d:coverPixels};
        player.cidVision.junction={w:32,h:32,rgba:coverPixels,hash:'cover',active:true};
        player.cidVision.captureStats={junctionAspect:1};
        r.render(player,baseSettings,1800);
        assert(r.lastSummary.coverRejected && !r.lastSummary.hudCidJuncActive && !r.lastSummary.rightBcJunctionActive);
        player.cidVision.junction=Object.assign({active:true},demoJunc);
        r.render(player,baseSettings,1900);
        assert(!r.lastSummary.coverRejected && r.lastSummary.hudCidJuncActive);
        const popupModel = mkModel();
        popupModel.telemetry.hudNav.popupSlot = '0x322';
        popupModel.hudCalibActive = true;
        let crop;
        popupModel.syncHudJunctionCrop = spec => { crop = spec; };
        r.render(mkModel(), baseSettings, 2100);
        r.render(popupModel, baseSettings, 2400);
        assert.strictEqual(r.lastSummary.hudYieldReason, 'stock_popup_0x322');
        assert(!r.lastSummary.showHud && !crop.on && r.lastSummary.rightBcJunctionActive);
        assert(!Object.values(r.layers).some(l => l.target === 'hud' && l.visible));
        popupModel.hudCalibActive = false;
        popupModel.cidVision = {};
        r.render(popupModel, baseSettings, 2600);
        assert(!crop.on);
        popupModel.telemetry.hudNav.popupSlot = '';
        r.render(popupModel, baseSettings, 2800);
        assert(crop.on && r.lastSummary.showHud);

        // Priority 1 active: CID 3D junction wins on HUD & Right-BC, CarPlay HUD crop stays on=0, hud_cid_lane shows below
        r.render(mkModel(), baseSettings, 3000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'junction3d', 'Right-BC must auto-switch to 3D junction');
        const rwCv = r.layers.rw_aux.cv;
        const rwAlpha = (x, y) => rwCv.d[(y * rwCv.w + x) * 4 + 3];
        assert(rwAlpha(70, 130) >= 230 && rwAlpha(386, 130) >= 230 && rwAlpha(70, 366) >= 230 && rwAlpha(386, 366) >= 230,
            'Right-BC 3D junction must render as a clean 4:3 rectangle with all 4 corners unclipped');
        assert.strictEqual(rwAlpha(1778 - 1244, 358 - 88), 0, 'Right-BC 3D junction must stay strictly clear of right tach bezel');
        assert.strictEqual(rwAlpha(20, 150), 0, 'Right-BC 3D junction must stay transparent outside the rectangular card');
        assert.strictEqual(r.lastSummary.hudCidJuncActive, true, 'HUD Priority 1 CID 3D junction must be active');
        assert.strictEqual(r.lastSummary.hudCarplayJuncActive, false, 'HUD Priority 2 must yield when Priority 1 is active');
        assert.strictEqual(r.lastSummary.hudCidLaneActive, true, 'HUD CID lane cutout must show when protocol lanes absent');
        assert.strictEqual(r.lastSummary.showHudRoad, false, 'hud_road yields while the integrated 72px turn strip displays road name inline above HUD 3D junction');
        assert.strictEqual(r.layers.hud_nav.visible, true, 'Standard mode: integrated turn strip must stay visible above HUD 3D junction');
        assert.strictEqual(r.layers.hud_nav.rect.h, 72, 'Standard mode: integrated turn strip (arrow + distance + road) must be 72px tall');
        assert.strictEqual(
            !(r.layers.hud_nav.rect.y + r.layers.hud_nav.rect.h > r.layers.hud_junction.rect.y),
            true,
            'Standard mode: hud_nav strip must sit cleanly above hud_junction with 0 overlap'
        );
        assert.strictEqual(
            !(r.layers.hud_junction.rect.y + r.layers.hud_junction.rect.h > r.layers.hud_cid_lane.rect.y),
            true,
            'Standard mode: hud_junction must sit cleanly above hud_cid_lane with 0 overlap'
        );
        assert(fs.readFileSync(hudJuncFile, 'utf8').indexOf('on=0 ') === 0, 'Priority 2 control file must be on=0 when Priority 1 active');

        // Driver presses BC button (bcStep 0 -> 1) -> dismisses Right-BC junction cleanly
        r.render(mkModel({ telemetry: { speedKmh: 55, stage: 'D', driveMode: 'comfort', media: { bcStep: 1, active: false }, hudNav: { routeActive: true, guide: 'CAR_PLAY', hasLanes: false, junctionTrigger: true, turnDistMeters: 110, show: { kind: 'turn', dir: 'RIGHT', dist: '110', unit: 'm', road: 'Main St' } } } }), baseSettings, 3200);
        assert.notStrictEqual(r.lastSummary.rightWidgetPage, 'junction3d', 'BC button must dismiss Right-BC 3D junction');

        // Priority 2 fallback: CID 3D junction absent + protocol lanes present (in redraw mode) -> CarPlay crop on=1, hud_cid_lane hidden (protocol-first!)
        r.render(mkModel({
            telemetry: {
                speedKmh: 55, stage: 'D', driveMode: 'comfort', media: { bcStep: 1, active: false },
                hudNav: {
                    routeActive: true, guide: 'CAR_PLAY', hasLanes: true,
                    junctionTrigger: true, turnDistMeters: 95,
                    show: { kind: 'turn', dir: 'RIGHT', dist: '95', unit: 'm', road: 'Main St' },
                },
            },
            cidVision: {
                daemonAlive: true,
                lane: Object.assign({ active: true }, demoLane),
                junction: { active: false, rgba: null },
                layout: vc.layout,
            },
        }), Object.assign({}, baseSettings, { hudNativeLaneStyle: 'redraw' }), 3500);
        assert.strictEqual(r.lastSummary.hudCidJuncActive, false);
        assert.strictEqual(r.lastSummary.hudCarplayJuncActive, true, 'HUD Priority 2 must activate when CID 3D absent & <=150m');
        assert.strictEqual(r.lastSummary.hudCidLaneActive, false, 'Protocol-first: hud_cid_lane must stay hidden when hasLanes=true');
        assert(fs.readFileSync(hudJuncFile, 'utf8').indexOf('on=1 ') === 0, 'Priority 2 control file must write on=1');

        // Sport mode auto-pause: hides all HUD overlays & resets CarPlay HUD crop to on=0
        r.render(mkModel({
            telemetry: {
                speedKmh: 85, stage: 'D', driveMode: 'sport', media: { bcStep: 1, active: false },
                hudNav: { routeActive: true, guide: 'CAR_PLAY', hasLanes: false, junctionTrigger: true, turnDistMeters: 95, show: { kind: 'turn', dir: 'RIGHT', dist: '95', unit: 'm', road: 'Main St' } },
            },
            cidVision: { daemonAlive: true, lane: Object.assign({ active: true }, demoLane), junction: { active: false, rgba: null }, layout: vc.layout },
        }), Object.assign({}, baseSettings, { hudPauseInSport: true }), 4000);
        assert.strictEqual(r.lastSummary.hudYieldReason, 'sport_mode');
        assert.strictEqual(r.lastSummary.hudCarplayJuncActive, false);
        assert.strictEqual(r.lastSummary.hudCidLaneActive, false);
        assert(fs.readFileSync(hudJuncFile, 'utf8').indexOf('on=0 ') === 0, 'Sport pause must turn off /dev/shm/cockpit-hud-junction');

        // 30s HUD Alignment Crosshair
        r.render(mkModel({ hudCalibActive: true }), baseSettings, 4500);
        assert.strictEqual(r.lastSummary.hudCalibActive, true);
        assert(r.layers.hud_calib && r.layers.hud_calib.visible === true, 'hud_calib crosshair layer must be visible');

        // 6. Dual Lane Mode (amapLaneOutput === 'oem', decoupled Cluster + HUD):
        //    - Amap + OEM active + default hudNativeLaneStyle='redraw' -> Cluster uses BMW OEM (hides cluster_cid_lane), HUD keeps Cockpit+ lane bar!
        //    - Amap + OEM active + hudNavMode='yield_route' -> HUD yields cleanly to BMW OEM too
        //    - Baidu + OEM active -> Amap-only rule keeps oemAmapLaneActive=false
        //    - Amap + OEM inactive -> fallback cleanly to cutout on Cluster & HUD
        const oemSettings = Object.assign({}, baseSettings, { amapLaneOutput: 'oem', cidLaneMode: 'both' });
        r.render(mkModel({
            cidVision: {
                daemonAlive: true, app: 'amap',
                oemLane: { active: true, mode: 'active', endpoint: 'setter:currentLaneGuiding', laneCount: 4 },
                lane: Object.assign({ active: true }, demoLane),
                junction: { active: false, rgba: null },
                layout: vc.layout,
            },
        }), oemSettings, 4700);
        assert.strictEqual(r.lastSummary.oemAmapLaneActive, true, 'OEM Amap lane mode must be active');
        assert.strictEqual(Boolean(r.layers.cluster_cid_lane && r.layers.cluster_cid_lane.visible), false, 'When OEM Amap lane injection is active, Cluster cutout must hide so BMW OEM lane bar shows');
        assert.strictEqual(r.lastSummary.hudYieldedToNav, false, 'Default hudNativeLaneStyle=redraw must keep Cockpit+ HUD active even when Cluster uses OEM lanes');
        assert.strictEqual(r.lastSummary.hudCidLaneActive, true, 'HUD must keep Cockpit+ lane bar under default hudNativeLaneStyle=redraw');

        const oemBothSettings = Object.assign({}, oemSettings, { hudNavMode: 'yield_route' });
        r.render(mkModel({
            cidVision: {
                daemonAlive: true, app: 'amap',
                oemLane: { active: true, mode: 'active', endpoint: 'setter:currentLaneGuiding', laneCount: 4 },
                lane: Object.assign({ active: true }, demoLane),
                junction: { active: false, rgba: null },
                layout: vc.layout,
            },
        }), oemBothSettings, 4800);
        assert.strictEqual(r.lastSummary.oemAmapLaneActive, true);
        assert.strictEqual(r.lastSummary.hudYieldedToNav, true, 'When BMW navigation is selected and OEM Amap lanes active, HUD must yield cleanly to BMW OEM');
        assert.strictEqual(r.lastSummary.hudCidLaneActive, false, 'When HUD yields to BMW OEM, HUD cutout must hide');

        r.render(mkModel({
            cidVision: {
                daemonAlive: true, app: 'baidu',
                oemLane: { active: true, mode: 'active', endpoint: 'setter:currentLaneGuiding', laneCount: 4 },
                lane: Object.assign({ active: true }, demoLane),
                junction: { active: false, rgba: null },
                layout: vc.layout,
            },
        }), oemSettings, 4900);
        assert.strictEqual(r.lastSummary.oemAmapLaneActive, false, 'OEM lane mode must apply ONLY to Amap (not Baidu)');
        assert.strictEqual(r.lastSummary.hudCidLaneActive, true, 'Baidu must still use cutout lane overlay');

        r.render(mkModel({
            cidVision: {
                daemonAlive: true, app: 'amap',
                oemLane: { active: false, mode: 'unsupported', endpoint: 'none', laneCount: 0 },
                lane: Object.assign({ active: true }, demoLane),
                junction: { active: false, rgba: null },
                layout: vc.layout,
            },
        }), oemSettings, 5100);
        assert.strictEqual(r.lastSummary.oemAmapLaneActive, false);
        assert.strictEqual(r.lastSummary.hudCidLaneActive, true, 'If OEM injector is unavailable, must fall back to cutout lane overlay');

        // 7. HUD Non-Overlap, Reduced-Height graceful expansion, oem_nav_vision & unlocked hudNudgeY
        const rectsOverlap = (a, b) => !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);

        // 7a. Standard mode: hud_nav + hud_cid_lane active simultaneously (no 3D junction) -> 0 overlap!
        r.render(mkModel({
            telemetry: {
                speedKmh: 55, stage: 'D', driveMode: 'comfort', media: { bcStep: 1, active: false },
                hudNav: {
                    routeActive: true, guide: 'CAR_PLAY', hasLanes: false,
                    junctionTrigger: false, turnDistMeters: 420,
                    show: { kind: 'turn', dir: 'RIGHT', dist: '420', unit: 'm', road: 'Main St' },
                },
            },
            cidVision: {
                daemonAlive: true, app: 'amap',
                lane: Object.assign({ active: true }, demoLane),
                junction: { active: false, rgba: null },
                layout: vc.layout,
            },
        }), Object.assign({}, baseSettings, { hudLayoutProfile: 'standard', hudLine1: 'efficiency_gear' }), 5300);
        assert.strictEqual(r.layers.hud_nav.visible, true);
        assert.strictEqual(r.layers.hud_cid_lane.visible, true);
        assert.strictEqual(rectsOverlap(r.layers.hud_nav.rect, r.layers.hud_cid_lane.rect), false, 'Standard mode: hud_nav and hud_cid_lane must have 0 overlap');
        assert(r.layers.hud_nav.rect.y + r.layers.hud_nav.rect.h <= r.layers.hud_cid_lane.rect.y - 4, 'Standard mode: hud_nav must end cleanly above hud_cid_lane');
        assert.strictEqual(rectsOverlap(r.layers.hud_main.rect, r.layers.hud_nav.rect), false, 'hud_main and hud_nav must not overlap');

        // 7b. Reduced-Height mode: regular turn (no lane/junction) -> hud_road stays visible snugly above compact hud_nav with 0 overlap
        r.render(mkModel({
            telemetry: {
                speedKmh: 55, stage: 'D', driveMode: 'comfort', media: { bcStep: 1, active: false },
                hudNav: {
                    routeActive: true, guide: 'CAR_PLAY', hasLanes: false,
                    junctionTrigger: false, turnDistMeters: 420,
                    show: { kind: 'turn', dir: 'RIGHT', dist: '420', unit: 'm', road: 'Main St' },
                },
            },
            cidVision: { daemonAlive: true, app: 'amap', lane: { active: false, rgba: null }, junction: { active: false, rgba: null }, layout: vc.layout },
        }), Object.assign({}, baseSettings, { hudLayoutProfile: 'reduced' }), 5500);
        assert.strictEqual(r.layers.hud_road.visible, true, 'Reduced-Height mode must keep road/junction name hud_road visible');
        assert.strictEqual(r.layers.hud_nav.visible, true);
        assert(r.layers.hud_nav.rect.y >= 200 && r.layers.hud_nav.rect.h <= 128, 'Reduced-Height regular turn must stay compact in lower half-height band');
        assert.strictEqual(rectsOverlap(r.layers.hud_road.rect, r.layers.hud_nav.rect), false, 'Reduced-Height: hud_road and hud_nav must have 0 overlap');

        const reducedRect = Object.assign({}, r.layers.hud_nav.rect);
        const { canDrawCidRow } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const arrows = ['STRAIGHT_ON','STRAIGHT_ON','STRAIGHT_ON'].map((d, i) =>
            ({ hi: true, follows: [d], others: i === 2 ? ['RIGHT'] : [] }));
        assert(canDrawCidRow(arrows));
        assert(!canDrawCidRow(arrows.concat({hi:false, follows:[], others:[]})));
        const source = mkModel();
        source.telemetry.hudNav.hasLanes = false;
        source.telemetry.hudNav.junctionTrigger = false;
        source.cidVision = { app:'amap', lane:Object.assign({}, demoLane, { active:true, lanes:arrows }) };
        const cfg = Object.assign({}, baseSettings, {hudLayoutProfile:'reduced'});
        r.render(source, cfg, 5501);
        assert(r.lastSummary.laneGrid);
        const pixels = Buffer.from(r.layers.hud_cid_lane.cv.d);
        const turnPixels = Buffer.from(r.layers.hud_nav.cv.d);
        source.cidVision.lane.w += 20;
        source.cidVision.lane.hash = 'changed-aspect';
        r.lastHudCidLaneKey = '';
        r.render(source, Object.assign({}, cfg, {hudShowRoad:false}), 5502);
        assert(pixels.some(Boolean) && pixels.equals(Buffer.from(r.layers.hud_cid_lane.cv.d)));
        assert(turnPixels.equals(Buffer.from(r.layers.hud_nav.cv.d)));
        assert(!r.layers.hud_road.visible);
        const glyph = {hi:false, follows:[], others:[], glyphX:2, glyphW:10};
        const mixed = {active:true, w:120, h:40, hash:'glyph1', rgba:Buffer.alloc(120*40*4),
            lanes:[glyph].concat(arrows)};
        for (let y=2; y<38; y++) {
            if (y%12 < 9) mixed.rgba.fill(255, (y*120+2)*4, (y*120+12)*4);
            for (let x=32;x<110;x+=30) mixed.rgba.fill(255, (y*120+x)*4, (y*120+x+6)*4);
        }
        assert(canDrawCidRow(mixed.lanes, mixed));
        assert(!canDrawCidRow([glyph], mixed));
        assert(!canDrawCidRow([Object.assign({},glyph,{glyphX:119})].concat(arrows), mixed));
        source.cidVision.lane = mixed;
        const both = Object.assign({}, cfg, {cidLaneMode:'both', amapLaneOutput:'redraw'});
        r.render(source, both, 5503);
        assert(r.lastSummary.laneGrid && r.layers.cluster_cid_lane.visible);
        const hudMixed = Buffer.from(r.layers.hud_cid_lane.cv.d);
        const panelMixed = Buffer.from(r.layers.cluster_cid_lane.cv.d);
        assert(hudMixed.some((n,i) => !(i%4) && n===205 && hudMixed[i+1]===216));
        mixed.hash = 'glyph2';
        for (let y=2;y<12;++y) mixed.rgba.fill(0,(y*120+2)*4,(y*120+12)*4);
        r.render(source,both,5504);
        assert(!hudMixed.equals(Buffer.from(r.layers.hud_cid_lane.cv.d)));
        assert(!panelMixed.equals(Buffer.from(r.layers.cluster_cid_lane.cv.d)));
        // Native single and stacked rows now use their own canvas.
        const nativeModel = mkModel();
        nativeModel.cidVision = { app: 'unknown' };
        const nav = nativeModel.telemetry.hudNav;
        nav.hasLanes = true;
        nav.junctionTrigger = false;
        nav.show.dist = '6.7';
        nav.show.unit = 'km';
        const row = { lanes: [{ follows: ['STRAIGHT_ON'], others: [], hi: true },
            { follows: [], others: ['RIGHT'], hi: false }], rec: 0, markers: ['SOLID','DASHED','SOLID'] };
        const nativeSettings = Object.assign({}, baseSettings, { hudNativeLaneStyle: 'redraw', hudLayoutProfile: 'reduced' });
        for (const stacked of [false, true]) {
            nav.show.lanes = stacked ? Object.assign({}, row, { next: row }) : row;
            r.render(nativeModel, nativeSettings, 5520);
            const expectedNav = stacked ? Object.assign({}, reducedRect, { y: 186 }) : reducedRect;
            assert.deepStrictEqual(r.layers.hud_nav.rect, expectedNav);
            const lanes = r.layers.hud_cid_lane;
            assert(lanes.visible && lanes.cv.d.some(Boolean));
            assert.strictEqual(lanes.rect.y + lanes.rect.h, 394, 'HUD lane bottom must anchor at optical boundary y=394');
            if (stacked) {
                const half = lanes.cv.d.length / 2;
                assert(lanes.cv.d.slice(0, half).some(Boolean) && lanes.cv.d.slice(half).some(Boolean));
            }
            assert(!rectsOverlap(lanes.rect, r.layers.hud_nav.rect));
            assert.strictEqual(r.lastSummary.hudLaneSource, 'native_layer');
        }
        nav.junctionTrigger = true;
        r.render(nativeModel, nativeSettings, 5540);
        assert(r.lastSummary.showHudNativeLane && r.layers.hud_cid_lane.visible);
        nav.junctionTrigger = false;
        r.render(nativeModel, nativeSettings, 5550);
        assert(r.layers.hud_cid_lane.visible && r.layers.hud_cid_lane.cv.d.some(Boolean));

        // 7c. Adding CID lanes must preserve the compact card.
        r.render(mkModel({
            telemetry: {
                speedKmh: 55, stage: 'D', driveMode: 'comfort', media: { bcStep: 1, active: false },
                hudNav: {
                    routeActive: true, guide: 'CAR_PLAY', hasLanes: false,
                    junctionTrigger: false, turnDistMeters: 300,
                    show: { kind: 'turn', dir: 'RIGHT', dist: '300', unit: 'm', road: 'Main St' },
                },
            },
            cidVision: { daemonAlive: true, app: 'amap', lane: Object.assign({ active: true }, demoLane), junction: { active: false, rgba: null }, layout: vc.layout },
        }), Object.assign({}, baseSettings, { hudLayoutProfile: 'reduced' }), 5700);
        assert.deepStrictEqual(r.layers.hud_nav.rect, reducedRect);
        assert.strictEqual(r.layers.hud_road.visible, true, 'Reduced-Height turn+lane must keep hud_road visible');
        assert.strictEqual(rectsOverlap(r.layers.hud_road.rect, r.layers.hud_nav.rect), false, 'Reduced-Height turn+lane: hud_road and hud_nav must have 0 overlap');
        assert.strictEqual(rectsOverlap(r.layers.hud_nav.rect, r.layers.hud_cid_lane.rect), false, 'Reduced-Height: hud_nav and hud_cid_lane must have 0 overlap');

        r.render(mkModel(), Object.assign({}, baseSettings, { hudLayoutProfile: 'standard' }), 5850);
        const standardJunctionRect = Object.assign({}, r.layers.hud_junction.rect);
        const standardLaneRect = Object.assign({}, r.layers.hud_cid_lane.rect);
        // 7d. Reduced-Height mode: 3D junction + hud_cid_lane -> integrated 64px hud_nav strip (arrow + distance + road name) above junction with 0 overlap & no duplicate hud_road!
        r.render(mkModel(), Object.assign({}, baseSettings, { hudLayoutProfile: 'reduced' }), 5900);
        assert.strictEqual(r.layers.hud_road.visible, false, 'When turn strip renders road name inline above junction, hud_road yields to avoid duplicate road name');
        assert.strictEqual(r.layers.hud_nav.visible, true, 'HUD junction view must keep complete turn arrow + distance + road strip visible');
        assert.strictEqual(r.layers.hud_nav.rect.h, 72, 'HUD junction complete turn strip (arrow + distance + road) must be 72px tall');
        assert.deepStrictEqual(r.layers.hud_junction.rect, standardJunctionRect);
        assert.deepStrictEqual(r.layers.hud_cid_lane.rect, standardLaneRect);
        let stArrowPx = 0, stDistPx = 0, stRoadPx = 0;
        const stCv = r.layers.hud_nav.cv;
        for (let py = 0; py < stCv.h; py++) {
            for (let px = 0; px < stCv.w; px++) {
                if (stCv.d[(py * stCv.w + px) * 4 + 3] > 0) {
                    if (px < 52) stArrowPx++;
                    else if (py < 32) stDistPx++;
                    else if (py >= 34) stRoadPx++;
                }
            }
        }
        assert(stArrowPx > 40 && stDistPx > 40 && stRoadPx > 40, 'HUD junction turn strip must render arrow (' + stArrowPx + '), distance (' + stDistPx + '), and road name (' + stRoadPx + ')');
        assert.strictEqual(r.layers.hud_junction.visible, true);
        assert.strictEqual(r.layers.hud_cid_lane.visible, true);
        assert.strictEqual(rectsOverlap(r.layers.hud_nav.rect, r.layers.hud_junction.rect), false, 'Reduced-Height: hud_nav strip and hud_junction must have 0 overlap');
        assert.strictEqual(rectsOverlap(r.layers.hud_junction.rect, r.layers.hud_cid_lane.rect), false, 'Reduced-Height: hud_junction and hud_cid_lane must have 0 overlap');

        // 7d2. Reduced-Height mode with left telemetry (showHudMain=true): hud_main (left) and hud_nav strip (right) + hud_junction have 0 overlap
        r.render(mkModel(), Object.assign({}, baseSettings, { hudLayoutProfile: 'reduced', hudLine1: 'efficiency_gear' }), 5950);
        assert.strictEqual(r.layers.hud_main.visible, true);
        assert.strictEqual(r.layers.hud_nav.visible, true);
        assert.strictEqual(rectsOverlap(r.layers.hud_main.rect, r.layers.hud_nav.rect), false, 'Reduced-Height + hud_main: hud_main and hud_nav strip must have 0 overlap');
        assert.strictEqual(rectsOverlap(r.layers.hud_nav.rect, r.layers.hud_junction.rect), false, 'Reduced-Height + hud_main: hud_nav strip and hud_junction must have 0 overlap');

        // 7e. Legacy hudNavMode === 'oem_nav_vision' normalizes to yield_route and yields all 0x323 HUD layers during active route
        r.render(mkModel({
            telemetry: {
                speedKmh: 55, stage: 'D', driveMode: 'comfort', media: { bcStep: 1, active: false },
                hudNav: {
                    routeActive: true, guide: 'CAR_PLAY', hasLanes: false,
                    junctionTrigger: false, turnDistMeters: 300,
                    show: { kind: 'turn', dir: 'RIGHT', dist: '300', unit: 'm', road: 'Main St' },
                },
            },
            cidVision: { daemonAlive: true, app: 'amap', lane: Object.assign({ active: true }, demoLane), junction: { active: false, rgba: null }, layout: vc.layout },
        }), Object.assign({}, baseSettings, { hudNavMode: 'oem_nav_vision' }), 6100);
        assert.strictEqual(r.layers.hud_nav.visible, false, 'migrated oem_nav_vision -> yield_route must yield hud_nav');
        assert.strictEqual(r.layers.hud_road.visible, false, 'migrated oem_nav_vision -> yield_route must yield hud_road');
        assert.strictEqual(r.layers.hud_cid_lane.visible, false, 'migrated oem_nav_vision -> yield_route must yield hud_cid_lane on active route');

        // 7f. Unlocked hudNudgeY shifts right-side HUD nav/junction/lane layers freely while keeping left telemetry above ACC (y<=201)
        r.render(mkModel(), Object.assign({}, baseSettings, { hudLayoutProfile: 'reduced', hudLine1: 'efficiency_gear', hudNudgeY: 28 }), 6300);
        assert(r.layers.hud_junction.rect.y >= 176, 'hudNudgeY=28 must shift Reduced-Height hud_junction downward cleanly, got y=' + r.layers.hud_junction.rect.y);
        assert.strictEqual(rectsOverlap(r.layers.hud_nav.rect, r.layers.hud_junction.rect), false, 'hudNudgeY=28: hud_nav strip and hud_junction must have 0 overlap');
        assert(r.layers.hud_main.rect.y + r.layers.hud_main.rect.h <= 202, 'hud_main must still stay safely above BMW ACC (y<=202)');

        vc.shutdown();
        r.close();
        fs.rmSync(tmpV, { recursive: true, force: true });
    });

    await test('v0.9.31 fixes: FM radio artwork, driver profiles, horizontal IAT, full CJK font, HUD toggles & CarPlay BC fallback', () => {
        const { MediaTracker } = require(path.join(APP_DIR, 'media_tracker'));
        const { DriverProfileStore } = require(path.join(APP_DIR, 'driver_profile'));
        const { CidVisionClient, buildDemoJunctionRgba } = require(path.join(APP_DIR, 'cid_vision_client'));
        const bmwFont = require(path.join(APP_DIR, 'bmw_font'));
        const zlib = require('zlib');

        // 1. FM/HD/DAB radio station artwork from TunerFmAmDab (Issue #21)
        const mt = new MediaTracker();
        const tinyPng = fs.readFileSync(path.join(APP_DIR, 'icon.png'));
        mt.feedHmiMenu({ selectedEntryId: '42', menuEntries: [{ id: '42', iconKind: 'FM' }] });
        mt.feedHmiMetadata({ firstLineText: 'BBC Radio 1', secondLineText: '98.8 FM' }, 1000);
        const applied = mt.feedTunerStation({
            stationListEntry: {
                stationLongName: 'BBC Radio 1',
                stationIconPicture: { format: 'PNG', data: tinyPng },
            },
        }, true);
        assert.strictEqual(applied, true, 'TunerFmAmDab stationIconPicture must decode and apply for FM radio');
        assert(mt.cover && mt.cover.w === 176 && mt.cover.h === 176, 'FM radio station artwork must produce 176x176 cover');
        // CarPlay playback must NOT be overwritten by background tuner updates
        mt.feedMediaPlayerState({ playerState: 'PLAYING' }, 2000, 'CarPlayMedia');
        mt.feedMediaPlayerMetadata([
            { key: 'TITLE', value: { stringValue: 'CarPlay Song' } },
            { key: 'ARTIST', value: { stringValue: 'CarPlay Artist' } },
        ], 2000, 'CarPlayMedia');
        const prevRev = mt.coverRev;
        mt.feedTunerStation({ stationListEntry: { stationLongName: 'FM 99', stationIconPicture: { format: 'PNG', data: Buffer.concat([tinyPng, Buffer.from([0])]) } } }, true);
        assert.strictEqual(mt.coverRev, prevRev, 'Active CarPlay playback must not be overwritten by background FM tuner updates');
        mt.stop();

        // 2. BMW Driver Profile (car key) per-driver settings memory (Issue #2)
        const tmpDp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-dp-test-'));
        const mockSettings = {
            file: path.join(tmpDp, 'settings.json'),
            schema: [
                { key: 'enabled', default: true },
                { key: 'displayTarget', default: 'both' },
                { key: 'mapHostMode', default: 'fullview_dials' },
                { key: 'driverProfileOwn', default: false },
            ],
            values: { enabled: true, displayTarget: 'both', mapHostMode: 'fullview_dials', driverProfileOwn: false },
        };
        const dp = new DriverProfileStore({ settings: mockSettings, dataDir: tmpDp });
        dp.feedProfileEvent({ currentUserAccountReference: 'driver_key_A' });
        assert.strictEqual(dp.getStatus().profileId, 'driver_key_A');
        assert.strictEqual(dp.isOwnActive(), false);
        // Key A enables own settings and sets cluster-only + center_panel
        dp.onSettingChanged('driverProfileOwn', true);
        mockSettings.values.displayTarget = 'cluster';
        mockSettings.values.mapHostMode = 'center_panel';
        dp.onSettingChanged('displayTarget', 'cluster');
        // Switch to Key B (uses shared -> both + fullview_dials)
        dp.feedProfileEvent({ currentUserAccountReference: 'driver_key_B' });
        assert.strictEqual(mockSettings.values.driverProfileOwn, false);
        assert.strictEqual(mockSettings.values.displayTarget, 'both');
        assert.strictEqual(mockSettings.values.mapHostMode, 'fullview_dials');
        // Switch back to Key A -> restores Key A's own settings!
        dp.feedProfileEvent({ currentUserAccountReference: 'driver_key_A' });
        assert.strictEqual(mockSettings.values.driverProfileOwn, true);
        assert.strictEqual(mockSettings.values.displayTarget, 'cluster');
        assert.strictEqual(mockSettings.values.mapHostMode, 'center_panel');
        dp.stop();
        fs.rmSync(tmpDp, { recursive: true, force: true });

        // 3. ALL bottom-right corner modes (soc12, soc, batt, gbx, v12, iat) use horizontal bottom layout,
        // leaving upper half (py<33, OEM "cold" zone) 100% transparent and staying strictly inside KOMBI4 safe pocket
        const rIat = new OverlayRenderer({ allowPanel: true });
        const crKeepouts = [
            ['EV_RANGE', visible.EV_RANGE],
            ['SOC_GAUGE_LOWER_RIGHT', visible.SOC_GAUGE_LOWER_RIGHT],
            ['AMBIENT_TEMP', visible.AMBIENT_TEMP],
            ['GEAR_WIN', visible.GEAR_WIN],
            ['BLACK_BOX', visible.BLACK_BOX],
        ];
        const crModes = ['soc12', 'soc', 'batt', 'gbx', 'v12', 'iat'];
        const crUnitPresets = [unitsMod.METRIC_PRESET, unitsMod.US_PRESET];
        for (let ui = 0; ui < crUnitPresets.length; ui++) {
            for (let mi = 0; mi < crModes.length; mi++) {
                const cmode = crModes[mi];
                rIat.render({
                    units: crUnitPresets[ui],
                    profile: { vehicleType: 'phev', engineOn: true, mode: 'gas_cold', isEv: false, isCold: true },
                    telemetry: {
                        speedKmh: 0, rpm: 800, stage: 'P',
                        soc12: 100, soc: 100, v12: 14.4, battTempC: -15, gearboxOilC: 105, iatC: 24, oilTempC: 35, coolantTempC: 32,
                    },
                    efficiency: { evKmPerKwh: null, fuelLPer100km: null },
                }, { enabled: true, cornerRightDisplay: cmode }, 1000 + ui * 10 + mi);
                const crL = rIat.layers.corner_right;
                assert(crL.rect.x >= 1816 && crL.rect.y >= 646 && (crL.rect.x + crL.rect.w) <= 1920 && (crL.rect.y + crL.rect.h) <= 720,
                    'corner_right (' + cmode + ') rect must stay inside safe pocket, got ' + JSON.stringify(crL.rect));
                const crCv = crL.cv;
                let topPx = 0, botPx = 0, leftEdgeClip = 0;
                for (let py = 0; py < crCv.h; py++) {
                    const wy = crL.rect.y + py;
                    for (let px = 0; px < crCv.w; px++) {
                        const a = crCv.d[(py * crCv.w + px) * 4 + 3];
                        if (a === 0) continue;
                        const wx = crL.rect.x + px;
                        if (py < 33) topPx++; else botPx++;
                        if (px === 0 && a > 120) leftEdgeClip++;
                        for (let ki = 0; ki < crKeepouts.length; ki++) {
                            const kb = crKeepouts[ki][1];
                            assert(!(wx >= kb[0] && wx <= kb[2] && wy >= kb[1] && wy <= kb[3]),
                                'corner_right (' + cmode + ') pixel hits ' + crKeepouts[ki][0] + ' at (' + wx + ',' + wy + ')');
                        }
                    }
                }
                assert.strictEqual(topPx, 0, 'Horizontal corner_right (' + cmode + ') must leave py<33 transparent, got ' + topPx);
                assert(botPx > 50, 'Horizontal corner_right (' + cmode + ') must paint value+tag cleanly, got ' + botPx);
                assert.strictEqual(leftEdgeClip, 0, 'Horizontal corner_right (' + cmode + ') must not clip at left edge px=0, got ' + leftEdgeClip);
            }
        }

        // 4. Individual HUD component toggles (hudShowRoad, hudShowTurn, hudShowVitals)
        const hudModel = {
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false },
            telemetry: {
                speedKmh: 60, rpm: 2000, stage: 'D', driveMode: 'comfort',
                hudNav: {
                    routeActive: true, guide: 'CAR_PLAY', hasLanes: false, junctionTrigger: true, turnDistMeters: 120,
                    show: { kind: 'turn', dir: 'LEFT', dist: '120', unit: 'm', road: '青衣鄉事會路' },
                },
            },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 7.5 },
            cidVision: { daemonAlive: true, app: 'amap', junction: Object.assign({ active: true }, buildDemoJunctionRgba()) },
        };
        rIat.render(hudModel, {
            enabled: true, hudNavMode: 'own_nav_minimap', hudLine1: 'efficiency_gear',
            hudShowRoad: true, hudShowTurn: true, hudShowVitals: true, hudJunctionMode: 'auto',
        }, 1500);
        assert.strictEqual(Boolean(rIat.layers.hud_nav && rIat.layers.hud_nav.visible), true, 'hudShowTurn=true must show integrated hud_nav strip');
        assert.strictEqual(rIat.layers.hud_nav.rect.h, 72, 'hudShowRoad=true + hudShowTurn=true during junction must use 72px strip with road name');
        assert.strictEqual(Boolean(rIat.layers.hud_road && rIat.layers.hud_road.visible), false, 'hud_road yields while turn strip already shows road name');
        assert.strictEqual(Boolean(rIat.layers.hud_main && rIat.layers.hud_main.visible), true, 'hudShowVitals=true must show hud_main');
        rIat.render(hudModel, {
            enabled: true, hudNavMode: 'own_nav_minimap', hudLine1: 'efficiency_gear',
            hudShowRoad: true, hudShowTurn: false, hudShowVitals: true, hudJunctionMode: 'auto',
        }, 1700);
        assert.strictEqual(Boolean(rIat.layers.hud_road && rIat.layers.hud_road.visible), true, 'hudShowRoad=true with hudShowTurn=false must show standalone hud_road');
        assert.strictEqual(Boolean(rIat.layers.hud_nav && rIat.layers.hud_nav.visible), false, 'hudShowTurn=false must hide hud_nav');
        rIat.render(hudModel, {
            enabled: true, hudNavMode: 'own_nav_minimap', hudLine1: 'efficiency_gear',
            hudShowRoad: false, hudShowTurn: true, hudShowVitals: true, hudJunctionMode: 'auto',
        }, 1850);
        assert.strictEqual(Boolean(rIat.layers.hud_nav && rIat.layers.hud_nav.visible), true, 'hudShowRoad=false with hudShowTurn=true must keep hud_nav strip visible');
        assert.strictEqual(rIat.layers.hud_nav.rect.h, 72, 'Hiding the road must preserve strip geometry');
        assert.strictEqual(Boolean(rIat.layers.hud_road && rIat.layers.hud_road.visible), false, 'hudShowRoad=false must hide hud_road');
        rIat.render(hudModel, {
            enabled: true, hudNavMode: 'own_nav_minimap', hudLine1: 'efficiency_gear',
            hudShowRoad: false, hudShowTurn: false, hudShowVitals: false, hudJunctionMode: 'auto',
        }, 2000);
        assert.strictEqual(Boolean(rIat.layers.hud_road && rIat.layers.hud_road.visible), false, 'hudShowRoad=false must hide hud_road');
        assert.strictEqual(Boolean(rIat.layers.hud_nav && rIat.layers.hud_nav.visible), false, 'hudShowTurn=false must hide hud_nav');
        assert.strictEqual(Boolean(rIat.layers.hud_main && rIat.layers.hud_main.visible), false, 'hudShowVitals=false must hide hud_main');
        assert.strictEqual(Boolean(rIat.layers.hud_junction && rIat.layers.hud_junction.visible), true, 'hud_junction stays independent of hudShowRoad/Turn/Vitals');

        // 5. OAP RSS slimming: carplay_preview.rgb polling removed + lane/junction rgba released on inactive
        const tmpCp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-cp-prev-'));
        const vcCp = new CidVisionClient({ shmDir: tmpCp, hudJunctionPath: path.join(tmpCp, 'hj'), cfgPaths: [path.join(tmpCp, 'c.json')] });
        fs.writeFileSync(path.join(tmpCp, 'lane.rgba'), Buffer.alloc(64 * 32 * 4, 255));
        fs.writeFileSync(path.join(tmpCp, 'junction.rgba'), Buffer.alloc(320 * 280 * 4, 255));
        fs.writeFileSync(path.join(tmpCp, 'state.json'), JSON.stringify({
            rev: 1, ts: Date.now(), grabberAlive: true,
            lane: { active: true, w: 64, h: 32, hash: 'h1', lanes: [] },
            junction: { active: true, w: 320, h: 280, hash: 'j1', roi: 'junctionAdaptive' },
        }));
        fs.writeFileSync(path.join(tmpCp, 'carplay_preview.rgb'), Buffer.alloc(408 * 180 * 3, 128));
        vcCp.updateControl({ active: true, needLane: true, needJunction: true });
        const cpSt = vcCp.pollState(Date.now());
        assert.strictEqual(cpSt.carplayJunction.active, false, 'carplay_preview.rgb polling must stay disabled to avoid OAP Buffer churn');
        assert(cpSt.lane.rgba && cpSt.junction.rgba, 'Active lane & junction buffers must load');
        assert.strictEqual(cpSt.junction.roi, 'junctionAdaptive');
        const sharedPixels = cpSt.junction.rgba;
        fs.writeFileSync(path.join(tmpCp, 'state.json'), JSON.stringify({
            rev: 2, ts: Date.now(), grabberAlive: true,
            lane: { active: false },
            junction: { active: true, w: 320, h: 280, hash: 'j1', roi: 'junction3dShifted' },
        }));
        const moved = vcCp.pollState(Date.now() + 500);
        assert.strictEqual(moved.junction.roi, 'junction3dShifted');
        assert.strictEqual(moved.junction.rgba, sharedPixels);
        fs.writeFileSync(path.join(tmpCp, 'state.json'), JSON.stringify({
            rev: 2, ts: Date.now(), grabberAlive: true,
            lane: { active: false }, junction: { active: false },
        }));
        const cpStOff = vcCp.pollState(Date.now() + 1000);
        assert.strictEqual(cpStOff.lane.rgba, null, 'Inactive lane must release rgba Buffer for GC');
        assert(!cpStOff.junction.roi);
        assert.strictEqual(cpStOff.junction.rgba, null, 'Inactive junction must release rgba Buffer for GC');
        vcCp.shutdown();
        const ctrl = { active: true, needLane: true, laneOutputMode: 'oem', laneEpoch: 12 };
        vcCp.updateControl(ctrl);
        let pollTime = Date.now() + 1200;
        function observeEpoch(epoch) {
            const stPath = path.join(tmpCp, 'state.json');
            fs.writeFileSync(stPath, JSON.stringify({
                rev: epoch, laneEpoch: epoch, ts: Date.now(), grabberAlive: true,
                lane: { active: true, w: 64, h: 32, hash: 'same', lanes: [] },
            }));
            const future = new Date(Date.now() + 50);
            fs.utimesSync(stPath, future, future);
            pollTime += 300;
            return vcCp.pollState(pollTime);
        }
        assert(observeEpoch(12).lane.active);
        vcCp.updateControl(Object.assign({}, ctrl, { laneEpoch: 13 }));
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(tmpCp, 'control.json'))).laneEpoch, 13);
        assert(!observeEpoch(12).lane.active, 'Stale lane must not survive a maneuver change');
        assert(observeEpoch(13).lane.active);
        fs.rmSync(tmpCp, { recursive: true, force: true });
        rIat.close();

        // 6. Expanded cjk_gothic.pack covers rare HK/Mainland road-name characters (zero '?' fallback)
        const packRaw = fs.readFileSync(path.join(APP_DIR, 'cjk_gothic.pack'));
        const cjkTtf = bmwFont.parseTtf(zlib.inflateSync(packRaw.slice(12)));
        assert(cjkTtf && cjkTtf.numGlyphs >= 25000, 'cjk_gothic.pack must contain full BMP+ExtA CJK glyphs');
        ['深', '水', '埗', '紅', '磡', '鰂', '魚', '涌', '鲗', '滘', '邨', '匯', '灣', '鄉', '會'].forEach((ch) => {
            const gid = cjkTtf.cmapLookup(ch.codePointAt(0));
            assert(gid !== 0, 'Expanded cjk_gothic.pack must cover rare CJK character: ' + ch);
        });
        const probeJi = bmwFont.rasterizeGlyph(cjkTtf, '机'.codePointAt(0), 32, 0);
        let jiInk = 0;
        for (let i = 0; i < probeJi.bmp.length; i++) jiInk += probeJi.bmp[i];
        const jiInkAvg = jiInk / Math.max(1, probeJi.w * probeJi.h);
        assert(jiInkAvg >= 68 && jiInkAvg <= 115, 'cjk_gothic.pack must use static Regular/Medium weight (not Thin 100 VF master), got inkAvg=' + jiInkAvg.toFixed(1));

        // 7. cockpit-cid-vision.service ensures world-writable /dev/shm/cockpit-vision owned by hmi_5000:tm_oap_app (fixes EACCES/EPERM!)
        const svcText = fs.readFileSync(path.join(ROOT, 'tools', 'cockpit-fullview', 'units', 'cockpit-cid-vision.service'), 'utf8');
        assert(svcText.indexOf('chmod 0777 /dev/shm/cockpit-vision') >= 0 && svcText.indexOf('chown hmi_5000:tm_oap_app /dev/shm/cockpit-vision') >= 0,
            'cockpit-cid-vision.service must chown hmi_5000:tm_oap_app and chmod 0777 /dev/shm/cockpit-vision');

        // 8. Chinese green exit badge & China G/S expressway shield extraction + rendering
        const { decodeDescription } = require(path.join(APP_DIR, 'nav_tracker'));
        const { drawHudRoadBanner, drawHudNav, drawRoadShield } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const cnEx1 = decodeDescription({ description: { elements: [{ text: '出口 去往 青衣(北) 荃灣' }] } }, false);
        assert.strictEqual(cnEx1.exitBadge, '出口');
        assert.strictEqual(cnEx1.road, '去往 青衣(北) 荃灣');
        const cnEx2 = decodeDescription({ description: { elements: [{ text: '12A号出口 G42沪蓉高速' }] } }, false);
        assert.strictEqual(cnEx2.exitBadge, '出口 12A');
        assert.deepStrictEqual(cnEx2.shields, [{ kind: 'cn_g', num: 'G42' }]);
        assert.strictEqual(cnEx2.road, '沪蓉高速');
        const cnS = decodeDescription({ description: { elements: [{ text: '进入S20外环高速' }] } }, false);
        assert.deepStrictEqual(cnS.shields, [{ kind: 'cn_s', num: 'S20' }]);
        assert.strictEqual(cnS.road, '进入外环高速');
        const cn5g = decodeDescription({ description: { elements: [{ text: '5G通信路' }] } }, false);
        assert.strictEqual(cn5g.shields.length, 0, '5G must not falsely match China G expressway shield');
        const cnAutoEx = decodeDescription({ description: { elements: [{ text: '去往 三环路成渝立交' }] } }, true);
        assert.strictEqual(cnAutoEx.exitBadge, '出口', 'Chinese highway exit maneuver must auto-tag green 出口 badge');

        const { Canvas } = require(path.join(KIT_RT, 'canvas'));
        const cnBannerCv = new Canvas(544, 38);
        drawHudRoadBanner(cnBannerCv, { exitBadge: '出口 3A', shields: [{ kind: 'cn_g', num: 'G1503' }, { kind: 'cn_s', num: 'S20' }], road: '沪蓉高速' });
        let cnGreenPx = 0, cnRedPx = 0, cnYellowPx = 0;
        for (let i = 0; i < cnBannerCv.d.length; i += 4) {
            const r = cnBannerCv.d[i], g = cnBannerCv.d[i + 1], b = cnBannerCv.d[i + 2], a = cnBannerCv.d[i + 3];
            if (a < 200) continue;
            if (g > 100 && g > r + 40 && g > b + 30) cnGreenPx++;
            if (r > 180 && g < 80 && b < 80) cnRedPx++;
            if (r > 200 && g > 150 && b < 40) cnYellowPx++;
        }
        assert(cnGreenPx > 200, 'Chinese green exit badge & G/S shield body must paint green pixels, got ' + cnGreenPx);
        assert(cnRedPx > 40, 'China G expressway shield must paint red top header bar, got ' + cnRedPx);
        assert(cnYellowPx > 30, 'China S expressway shield must paint yellow top header bar, got ' + cnYellowPx);

        const cnStripCv = new Canvas(268, 64);
        drawHudNav(cnStripCv, { kind: 'turn', dir: 'RIGHT', dist: '611', unit: 'm', exitBadge: '出口', shields: [{ kind: 'cn_g', num: 'G42' }], road: '去往 青衣(北) 荃灣' }, { strip: true });
        let stripGreenPx = 0;
        for (let i = 0; i < cnStripCv.d.length; i += 4) {
            if (cnStripCv.d[i + 3] >= 200 && cnStripCv.d[i + 1] > 100 && cnStripCv.d[i + 1] > cnStripCv.d[i] + 40) stripGreenPx++;
        }
        assert(stripGreenPx > 120, 'HUD turn strip must render Chinese green exit badge & G shield cleanly, got ' + stripGreenPx);
    });

    await test('v0.9.32 P0+P1 perf, bugfixes & hardening', async () => {
        const bmwFont = require(path.join(APP_DIR, 'bmw_font'));
        const { DriverProfileStore } = require(path.join(APP_DIR, 'driver_profile'));
        const { CidVisionClient, DEFAULT_LAYOUT, detectHotspotInfo } = require(path.join(APP_DIR, 'cid_vision_client'));
        const visionWeb = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_vision_web'));
        const laneInject = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_lane_inject'));
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));

        // 1. Default HUD layout parity between cid_vision_client.js and cockpit_vision_web.js
        assert.deepStrictEqual(visionWeb.DEFAULT_CONFIG.hudJunction, DEFAULT_LAYOUT.hudJunction, 'hudJunction defaults must match');
        assert.strictEqual(visionWeb.DEFAULT_CONFIG.hudLane.h,52);
        assert.deepStrictEqual(visionWeb.DEFAULT_CONFIG.hudLane, DEFAULT_LAYOUT.hudLane, 'hudLane defaults must match');

        // 2. detectHotspotInfo returns deterministic { ip, iface } on Linux wireless and empty without Wi-Fi (CI-safe)
        const hs = detectHotspotInfo({
            platform: 'linux',
            interfaces: {
                wlan_bridge: [{ family: 'IPv4', internal: false, address: '172.16.222.1' }],
                wlan0: [{ family: 'IPv4', internal: false, address: '192.168.43.88' }],
            },
            operstates: { wlan_bridge: 'up', wlan0: 'up' },
            routeText: 'Iface\tDestination\tGateway\tFlags\nwlan0\t00000000\t012BA8C0\t0003\n',
            arpText: '',
            tcpText: '',
        });
        assert.deepStrictEqual(hs, { ip: '192.168.43.88', iface: 'wlan0' }, 'detectHotspotInfo must select active Linux wireless iface');
        const hsNone = detectHotspotInfo({
            platform: 'linux',
            interfaces: {
                lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
                eth0: [{ family: 'IPv4', internal: false, address: '10.1.0.5' }],
            },
            operstates: { eth0: 'up' },
            routeText: 'Iface\tDestination\tGateway\tFlags\neth0\t00000000\t0100010A\t0003\n',
            arpText: '',
            tcpText: '',
        });
        assert.deepStrictEqual(hsNone, { ip: '', iface: '' }, 'detectHotspotInfo must return empty on Linux without wireless iface');

        // 3. Async CJK warmup + LRU glyphCache
        assert.strictEqual(typeof bmwFont.warmupCjkAsync, 'function');
        await new Promise((resolve, reject) => {
            bmwFont.warmupCjkAsync(null, (ttf) => {
                try {
                    assert(ttf && ttf.numGlyphs >= 25000, 'warmupCjkAsync must resolve loaded CJK TTF');
                    resolve();
                } catch (e) { reject(e); }
            });
        });

        // 4. DriverProfileStore debounced save + flushDisk() + atomic settings.json write
        const tmpDp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-dp32-'));
        const settingsFile = path.join(tmpDp, 'settings.json');
        const profileFile = path.join(tmpDp, 'profiles.json');
        fs.writeFileSync(settingsFile, JSON.stringify({ mapDisplayMode: 'fullview_dials' }));
        const fakeSettings = { file: settingsFile, values: { mapDisplayMode: 'fullview_dials' }, get(k) { return this.values[k]; } };
        const dp = new DriverProfileStore({ settings: fakeSettings, filePath: profileFile, log: null });
        dp.onSettingChanged('mapDisplayMode', 'native');
        assert.strictEqual(fs.existsSync(profileFile), false, 'onSettingChanged must debounce disk write');
        dp.flushDisk();
        assert.strictEqual(fs.existsSync(profileFile), true, 'flushDisk must persist profile immediately');
        const good = fs.readFileSync(profileFile, 'utf8');
        fs.mkdirSync(profileFile + '.tmp');
        dp.onSettingChanged('mapDisplayMode', 'center_panel');
        dp.flushDisk();
        assert(dp._saveDirty && dp._saveTimer);
        assert.strictEqual(fs.readFileSync(profileFile, 'utf8'), good);
        fs.rmdirSync(profileFile + '.tmp');
        dp.flushDisk();
        assert(!dp._saveDirty && !dp._saveTimer);
        dp.stop();
        fs.rmSync(tmpDp, { recursive: true, force: true });

        // 5. CidVisionClient active daemonAlive tightens to <10s
        const tmpVc = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-vc32-'));
        const vc = new CidVisionClient({ shmDir: tmpVc, hudJunctionPath: path.join(tmpVc, 'hj'), cfgPaths: [path.join(tmpVc, 'c.json')] });
        const stPath = path.join(tmpVc, 'state.json');
        fs.writeFileSync(stPath, JSON.stringify({ rev: 1, ts: Date.now() - 25000, grabberAlive: false, lane: { active: false }, junction: { active: false } }));
        const staleDate = new Date(Date.now() - 25000);
        fs.utimesSync(stPath, staleDate, staleDate);
        vc._lastCtrlActive = true;
        const stActive = vc.pollState(Date.now());
        assert.strictEqual(stActive.daemonAlive, false, 'Active CID daemon with >10s stale state.json must report daemonAlive=false');
        vc._lastCtrlActive = false;
        const stDormant = vc.pollState(Date.now() + 300);
        assert.strictEqual(stDormant.daemonAlive, true, 'Dormant CID daemon with 25s old state.json remains daemonAlive=true');
        vc.shutdown();
        fs.rmSync(tmpVc, { recursive: true, force: true });

        // 6. OverlayRenderer cached slotStatus, renderHudNavFast & partial marquee strip
        assert.strictEqual(typeof OverlayRenderer.prototype.renderHudNavFast, 'function');
        const mainSrc = fs.readFileSync(path.join(APP_DIR, 'main.js'), 'utf8');
        assert(mainSrc.indexOf("hud_all:") >= 0 && mainSrc.indexOf("Cockpit+ HUD guidance") >= 0, 'hud_all must be renamed to Cockpit+ HUD guidance');
        assert(mainSrc.indexOf('lastHudCalibUpdate') >= 0, 'HUD_CALIB must use dedicated lastHudCalibUpdate throttle');
        assert(mainSrc.indexOf('renderer.renderHudNavFast(') >= 0, 'laneAnimTimer must use lightweight renderHudNavFast');
        assert(mainSrc.indexOf('warmupCjkAsync') >= 0, 'main.js must schedule async CJK warmup');

        // 7. cockpit_lane_inject.js zero-polling fs.watch supervisor, backoff & async shutdown
        const laneSrc = fs.readFileSync(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_lane_inject.js'), 'utf8');
        assert(laneSrc.indexOf('fs.watch(dir') >= 0, 'cockpit_lane_inject must use zero-polling fs.watch when dormant');
        assert(laneSrc.indexOf('cachedPmgSchema') >= 0 && laneSrc.indexOf('initBackoffMs') >= 0, 'cockpit_lane_inject must cache schema and backoff on error');
        assert(laneSrc.includes('clearPromise = pendingWrite.then(') && laneSrc.includes('return sendLanes([], ++state.uid)') && laneSrc.includes('clearPromise.then('), 'cockpit_lane_inject shutdown must await lane clear promise');
        assert.strictEqual(typeof laneInject.buildLanePayload, 'function');

        // 8. cockpit_vision_web.js timingSafeEqual, dynamic iface & clean socket close
        const webSrc = fs.readFileSync(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_vision_web.js'), 'utf8');
        assert(webSrc.indexOf('timingSafeEqual') >= 0, 'cockpit_vision_web must use timingSafeEqual for token auth');
        assert(webSrc.indexOf('history.replaceState') >= 0, 'CALIB_HTML must scrub token from URL');
        assert(webSrc.indexOf('document.hidden') >= 0, 'CALIB_HTML must pause polling when hidden');

        // 9. C++ cockpit-cid-vision hardening: 0777 shm dir, CLOCK_MONOTONIC, dormant buffer release, single detectGuidanceCard
        const cppMain = fs.readFileSync(path.join(ROOT, 'native', 'cockpit-cid-vision', 'main.cpp'), 'utf8');
        const cppCore = fs.readFileSync(path.join(ROOT, 'native', 'cockpit-cid-vision', 'vision_core.cpp'), 'utf8');
        assert(cppMain.indexOf('::mkdir(shmDir.c_str(), 0777)') >= 0, 'main.cpp must create /dev/shm/cockpit-vision with 0777 (no sticky bit)');
        assert(cppMain.indexOf('CLOCK_MONOTONIC') >= 0 && cppMain.indexOf('dead-man') >= 0, 'ControlTracker must use CLOCK_MONOTONIC');
        assert(cppMain.indexOf('std::vector<uint8_t>().swap(frameBuf)') >= 0, 'main.cpp must release 5.53MiB frameBuf when dormant');
        assert(cppCore.indexOf('detectGuidanceCard(frame, fw, fh, fmt)') >= 0, 'VisionPipeline::processFrame must compute detectGuidanceCard once');
    });

    await test('v0.9.33 upstream 0.9.7/0.16.6 FullView MapUpload + PR #315 sleep guard', async () => {
        const { UPSTREAM_PINS } = require(path.join(ROOT, 'native', 'fullview-patch'));
        assert.strictEqual(UPSTREAM_PINS.idriveAppsCommit, '2cafdd61153b2b285aa34c2ba6c79347f2b53926');
        assert(/^\d+\.\d+\.\d+$/.test(UPSTREAM_PINS.clusterRenderVersion), 'clusterRenderVersion must be semver');
        assert(/^\d+\.\d+\.\d+$/.test(UPSTREAM_PINS.wazeOnClusterVersion), 'wazeOnClusterVersion must be semver');

        // PR #315: unavailable VehicleCondition (15 / SIGNAL_UNBEFUELLT) expires ignition exception after 3001ms
        const { Diag } = require(path.join(KIT_RT, 'diag'));
        const handlers = {};
        let powerCb = null;
        const fakeSignals = {
            watch(iface, inst, map) {
                if (iface.indexOf('VehicleCondition') >= 0) Object.assign(handlers, map);
                if (iface.indexOf('Lifecycle') >= 0) powerCb = map.powerStateDetailed;
                return Promise.resolve({ stop() {} });
            },
            proxy() { return Promise.resolve(null); },
            on() { return Promise.resolve(); },
            onAvailable() { return Promise.resolve(); },
        };
        const fakeLog = { info() {}, warn() {}, error() {} };
        const realNow = Date.now;
        let now = 1000000;
        Date.now = () => now;
        try {
            const d = new Diag(fakeSignals, fakeLog);
            await d.init();
            powerCb('COMMUNICATION_MODE_USER_OFF');
            now += 65000;
            handlers.VehicleCondition({ statusConditionVehicle: 12 });
            handlers.vehicleConditionNoCrc({ statusConditionVehicle: 12 });
            assert.strictEqual(d.parked(), false, 'Ignition state 12 keeps diagnostics awake during plain screen-off (50)');
            handlers.VehicleCondition({ statusConditionVehicle: 15 });
            now += 5000;
            assert.strictEqual(d.parked(), false, 'Other copy still reporting 12 keeps diagnostics awake');
            handlers.vehicleConditionNoCrc({ statusConditionVehicle: 'SIGNAL_UNBEFUELLT' });
            now += 2000;
            assert.strictEqual(d.parked(), false, 'Within 3001ms invalid grace stays awake');
            handlers.vehicleConditionNoCrc({ statusConditionVehicle: 15 });
            now += 1100;
            assert.strictEqual(d.parked(), true, 'Repeated unavailable signals must NOT extend ignition grace (PR #315)');
            handlers.VehicleCondition({ statusConditionVehicle: 2 });
            now += 65000;
            handlers.VehicleCondition({ statusConditionVehicle: 15 });
            assert.strictEqual(d.parked(), true, 'Unavailable signal must NOT clear parked state');
        } finally {
            Date.now = realNow;
        }

        // Bottom-center cluster CID lane default placement (above ETA pill, clear of top 5AU camera/turn card) + free size & X/Y
        const { OverlayRenderer, CLUSTER_CID_LANE_BASE, ETA_PILL_BASE } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { buildDemoLaneRgba } = require(path.join(APP_DIR, 'cid_vision_client'));
        assert.deepStrictEqual(CLUSTER_CID_LANE_BASE, { x: 804, y: 546, w: 312, h: 72 }, 'Cluster CID lane must default to bottom-center OEM lane slot');
        assert(CLUSTER_CID_LANE_BASE.y + CLUSTER_CID_LANE_BASE.h <= ETA_PILL_BASE.y - 8, 'Default cluster CID lane must clear ETA pill');
        const rLane = new OverlayRenderer({ allowPanel: true });
        const laneModel = {
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false },
            telemetry: { speedKmh: 55, rpm: 1800, stage: 'D', driveMode: 'comfort' },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 7.2 },
            cidVision: { daemonAlive: true, app: 'amap', lane: Object.assign({ active: true }, buildDemoLaneRgba()) },
        };
        rLane.render(laneModel, { enabled: true, cidLaneMode: 'both' }, 1000);
        assert.strictEqual(rLane.layers.cluster_cid_lane.visible, true);
        assert.deepStrictEqual(rLane.layers.cluster_cid_lane.rect, { x: 804, y: 546, w: 312, h: 72 });
        rLane.render(laneModel, { enabled: true, cidLaneMode: 'both', clusterCidLaneScale: 'xlarge', clusterCidLaneNudgeX: -30, clusterCidLaneNudgeY: -40 }, 1300);
        assert.strictEqual(rLane.layers.cluster_cid_lane.rect.w, Math.round(312 * 1.3));
        assert.strictEqual(rLane.layers.cluster_cid_lane.rect.h, Math.round(72 * 1.3));
        assert.strictEqual(rLane.layers.cluster_cid_lane.rect.x, 960 - Math.round((312 * 1.3) / 2) - 30);
        assert.strictEqual(rLane.layers.cluster_cid_lane.rect.y, 546 - Math.round((Math.round(72 * 1.3) - 72) / 2) - 40);
        rLane.close();
        const mainCode = fs.readFileSync(path.join(APP_DIR, 'main.js'), 'utf8');
        assert(mainCode.indexOf('cluster_cid_lane:') >= 0 && mainCode.indexOf('clusterCidLaneNudgeX') >= 0, 'Position Studio must include cluster_cid_lane');
    });

    await test('v0.9.35 fixes: native HUD lanes under junction, 350m trigger, Issue #31 callState, 65533 sentinels, MGU sleep guard & OEM confirm', async () => {
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { NavTracker } = require(path.join(APP_DIR, 'nav_tracker'));
        const {
            SignalHub, decodeCallState, decodeHuPowerOff, decodeVehicleLocked,
            isValidU12, isValidU16,
        } = require(path.join(APP_DIR, 'signals'));
        const { buildDemoJunctionRgba } = require(path.join(APP_DIR, 'cid_vision_client'));
        const laneInject = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_lane_inject'));

        // 1. Native SOME/IP lane bar persists below HUD junction view (Google/Baidu) with 0 overlap against hud_junction
        const r = new OverlayRenderer({ allowPanel: true });
        const nativeLanes = {
            lanes: [
                { hi: false, follow: 'STRAIGHT_ON', follows: ['STRAIGHT_ON'], others: [], info: 'NONE' },
                { hi: true, follow: 'RIGHT', follows: ['RIGHT'], others: [], info: 'NONE' },
                { hi: true, follow: 'RIGHT', follows: ['RIGHT'], others: [], info: 'NONE' },
            ],
            markers: ['SOLID', 'DASHED', 'DASHED', 'SOLID'],
            rec: 1,
        };
        const juncWithNativeLanesModel = {
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false },
            telemetry: {
                speedKmh: 58, rpm: 1900, stage: 'D', driveMode: 'comfort',
                hudNav: {
                    routeActive: true, guide: 'CAR_PLAY', hasLanes: true, junctionTrigger: true, turnDistMeters: 140,
                    show: { kind: 'turn', dir: 'RIGHT', dist: '140', unit: 'm', road: '青衣鄉事會路', lanes: nativeLanes },
                },
            },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 7.4 },
            cidVision: { daemonAlive: true, app: 'unknown', junction: Object.assign({ active: true }, buildDemoJunctionRgba()) },
        };
        r.render(juncWithNativeLanesModel, {
            enabled: true, hudNavMode: 'own_nav_minimap', hudJunctionMode: 'auto',
            hudShowRoad: true, hudShowTurn: true, hudShowVitals: true, cidLaneMode: 'hud',
        }, 2000);
        const rect=r.lastSummary.hudLaneRect;
        assert(rect.h>=52 && rect.y+rect.h<=440);
        assert.strictEqual(r.lastSummary.hudNativeLaneStyle, 'redraw', 'Default hudNativeLaneStyle must be redraw');
        assert.strictEqual(r.lastSummary.hudYieldedToNav, false, 'Default hudNativeLaneStyle=redraw must keep HUD active');
        assert.strictEqual(Boolean(r.layers.hud_nav && r.layers.hud_nav.visible), true, 'HUD turn strip must stay visible during junction');
        assert.strictEqual(Boolean(r.layers.hud_junction && r.layers.hud_junction.visible), true, 'HUD junction must be visible');
        assert.strictEqual(Boolean(r.layers.hud_cid_lane && r.layers.hud_cid_lane.visible), true, 'Native SOME/IP lanes must render in hud_cid_lane below junction');
        assert(r.layers.hud_junction.rect.y + r.layers.hud_junction.rect.h <= r.layers.hud_cid_lane.rect.y,
            'hud_junction must not overlap native lane bar below it');
        let laneInk = 0, brightWhiteInk = 0, blueUnderlineInk = 0;
        const lCv = r.layers.hud_cid_lane.cv;
        for (let i = 0; i < lCv.d.length; i += 4) {
            const rr = lCv.d[i], gg = lCv.d[i + 1], bb = lCv.d[i + 2], aa = lCv.d[i + 3];
            if (aa > 80) laneInk++;
            if (aa > 200 && rr > 220 && gg > 220 && bb > 220) brightWhiteInk++;
            if (aa > 200 && bb > 220 && gg > 170 && rr < 90) blueUnderlineInk++;
        }
        assert(laneInk > 80, 'Native lane bar canvas must contain rendered lane arrows, got ' + laneInk);
        assert(brightWhiteInk >= 40, 'Recommended (hi=true) lane arrow must render in bright white, got ' + brightWhiteInk);
        assert(blueUnderlineInk >= 20, 'Recommended (hi=true) lane must render cyan/blue highlight underline, got ' + blueUnderlineInk);

        // 1b. A retired lane preference cannot change the selected HUD navigation style.
        r.render(juncWithNativeLanesModel, {
            enabled: true, hudNavMode: 'own_nav_minimap', hudNativeLaneStyle: 'oem', hudJunctionMode: 'auto',
            hudShowRoad: true, hudShowTurn: true, hudShowVitals: true, cidLaneMode: 'hud',
        }, 2100);
        assert.strictEqual(r.lastSummary.hudNativeLaneStyle, 'redraw');
        assert.strictEqual(r.lastSummary.hudYieldedToNav, false);
        r.render(juncWithNativeLanesModel, { enabled:true, hudShowLanes:false }, 2150);
        assert.strictEqual(r.lastSummary.hudLaneSource, 'none');

        const amapNoNativeLanesModel = Object.assign({}, juncWithNativeLanesModel, {
            telemetry: Object.assign({}, juncWithNativeLanesModel.telemetry, {
                hudNav: {
                    routeActive: true, guide: 'CAR_PLAY', hasLanes: false, junctionTrigger: true, turnDistMeters: 140,
                    show: { kind: 'turn', dir: 'RIGHT', dist: '140', unit: 'm', road: '青衣鄉事會路', lanes: null },
                },
            }),
        });
        r.render(amapNoNativeLanesModel, {
            enabled: true, hudNavMode: 'own_nav_minimap', hudNativeLaneStyle: 'oem', hudJunctionMode: 'auto',
            hudShowRoad: true, hudShowTurn: true, hudShowVitals: true, cidLaneMode: 'hud',
        }, 2200);
        assert.strictEqual(r.lastSummary.hudYieldedToNav, false, 'Amap (hasLanes=false) must NOT yield HUD under hudNativeLaneStyle=oem');

        // Verify all-highlighted lane row & hex string color safety in drawLaneRow
        const { drawLaneRow: drawLaneRowFn } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const allHiCv = new Canvas(240, 56);
        drawLaneRowFn(allHiCv, {
            lanes: [
                { hi: true, follow: 'LEFT', follows: ['LEFT'], others: [], info: 'NONE' },
                { hi: true, follow: 'LEFT', follows: ['LEFT'], others: [], info: 'NONE' },
            ],
            markers: ['DASHED', 'DASHED', 'DASHED'],
            rec: 0,
        }, 120, 28, '#f2f5fa', [130, 142, 158, 210], '#38c7ff', { maxW: 220, cellMaxW: 36, h: 40 });
        let hexWhitePx = 0, hexBluePx = 0;
        for (let i = 0; i < allHiCv.d.length; i += 4) {
            if (allHiCv.d[i + 3] > 200 && allHiCv.d[i] > 220 && allHiCv.d[i + 1] > 220 && allHiCv.d[i + 2] > 220) hexWhitePx++;
            if (allHiCv.d[i + 3] > 200 && allHiCv.d[i + 2] > 220 && allHiCv.d[i + 1] > 170 && allHiCv.d[i] < 90) hexBluePx++;
        }
        assert(hexWhitePx >= 60 && hexBluePx >= 20, 'drawLaneRow must safely parse hex colors without NaN alpha');
        r.close();

        // 2. Configurable junction trigger distance (default 350m, custom 150m / 500m)
        const nt = new NavTracker();
        nt.feedField('carplay', 'projectedGuidanceActive', { projectedGuidanceActive: true }, 1000);
        nt.feedField('guidance', 'guidingProvider', 'CAR_PLAY', 1000);
        nt.feedEvents({
            viewContent: [{
                eventsInView: [{
                    maneuver: {
                        intersection: {
                            direction: 'RIGHT',
                            formattedDistance: { distance: '340', unit: 'METER' },
                            description: { elements: [{ text: 'Test Rd' }] },
                        },
                    },
                }],
            }],
        }, 10000, 1000);
        const sDefIn = nt.snapshot(10000, 1000, null);
        assert.strictEqual(sDefIn.junctionTrigger, true, 'Default 350m threshold must trigger at 340m');
        const s150Out = nt.snapshot(10000, 1000, null, 150);
        assert.strictEqual(s150Out.junctionTrigger, false, 'Custom 150m threshold must NOT trigger at 340m');
        nt.feedEvents({
            viewContent: [{
                eventsInView: [{
                    maneuver: {
                        intersection: {
                            direction: 'RIGHT',
                            formattedDistance: { distance: '420', unit: 'METER' },
                            description: { elements: [{ text: 'Test Rd' }] },
                        },
                    },
                }],
            }],
        }, 10200, 1200);
        const sDefOut = nt.snapshot(10200, 1200, null);
        assert.strictEqual(sDefOut.junctionTrigger, false, 'Default 350m threshold must NOT trigger at 420m');
        const s500In = nt.snapshot(10200, 1200, null, 500);
        assert.strictEqual(s500In.junctionTrigger, true, 'Custom 500m threshold must trigger at 420m');

        // 3. Issue #31: decodeCallState must never stay stuck on NO_ACTIVE_CALL / INACTIVE / NOT_CONNECTED / ENDED / 5 / 255
        ['NO_ACTIVE_CALL', 'INACTIVE', 'NOT_ACTIVE', 'NOT_CONNECTED', 'CALL_STATE_IDLE', 'ENDED', 'TERMINATED', 'DISCONNECTED', 'OFF', 'INVALID', 0, 5, 255, false, {}, []].forEach((v) => {
            assert.strictEqual(decodeCallState(v), 0, 'decodeCallState(' + JSON.stringify(v) + ') must return 0 (idle)');
        });
        assert.strictEqual(decodeCallState('INCOMING'), 1);
        assert.strictEqual(decodeCallState('CALL_ACTIVE'), 2);
        assert.strictEqual(decodeCallState('DIALING'), 3);
        assert.strictEqual(decodeCallState('HELD'), 4);

        // 4. Startup 65533.0 km / 409.3 / 409 km/h / 160h 7m BMW sentinel rejection
        assert.strictEqual(isValidU12(4093), false);
        assert.strictEqual(isValidU12(4095), false);
        assert.strictEqual(isValidU12(4089), true);
        assert.strictEqual(isValidU16(65533), false);
        assert.strictEqual(isValidU16(65535), false);
        assert.strictEqual(isValidU16(65529), true);
        const watchMap = {};
        const mockHub = new SignalHub({
            log: { info() {}, warn() {}, error() {} },
            settings: { values: { demo: 'off' }, get(k) { return this.values[k]; } },
            signals: {
                watch(iface, inst, map) {
                    watchMap[iface] = Object.assign(watchMap[iface] || {}, map);
                    return Promise.resolve({ stop() {} });
                },
            },
        }, { noDiag: true });
        mockHub.start();
        mockHub.lastRealSignalT = Date.now();
        watchMap['de.bmw.infotainment.KombiIF'].statusBordcomputerTravelData({ wayPassed: 65533, rideDurationHours: 4093, rideDurationMinutes: 0 });
        watchMap['de.bmw.infotainment.KombiIF'].statusBordcomputerAverage({ consumptionAverage1BC1: 4093, speedAverage1BC1: 4093 });
        const snapSent = mockHub.snapshot(Date.now());
        assert.strictEqual(snapSent.tripDistKm, null, 'wayPassed=65533 (0xFFFD) must be rejected');
        assert.strictEqual(snapSent.bcFuelLPer100km, null, 'consumptionAverage1BC1=4093 (0xFFD) must be rejected');
        assert.strictEqual(snapSent.bcAvgSpeedKmh, null, 'speedAverage1BC1=4093 (0xFFD) must be rejected');
        assert.strictEqual(snapSent.tripMinutes, null, 'Sentinel trip data must not derive bogus 160h 7m');

        // 5. MGU deep-sleep guard: STANDFUNKTIONEN_KUNDE_NICHT_IM_FZG + Lifecycle POWERDOWN_MODE_USER_OFF
        assert.strictEqual(decodeVehicleLocked({ statusConditionVehicle: 'STANDFUNKTIONEN_KUNDE_NICHT_IM_FZG' }, false, 0), true);
        assert.strictEqual(decodeVehicleLocked({ statusConditionVehicle: 'FAHREN' }, true, 900), false);
        assert.strictEqual(decodeHuPowerOff('POWERDOWN_MODE_USER_OFF'), true);
        assert.strictEqual(decodeHuPowerOff('SLEEPDELAY_MODE_USER_OFF'), true);
        assert.strictEqual(decodeHuPowerOff('FULL_ON_USER_ON'), false);
        watchMap['de.bmw.infrastructure.VehicleCondition'].VehicleCondition({ statusConditionVehicle: 'STANDFUNKTIONEN_KUNDE_NICHT_IM_FZG' });
        assert.strictEqual(mockHub.isSleeping(), true, 'STANDFUNKTIONEN_KUNDE_NICHT_IM_FZG must put SignalHub into sleep');
        watchMap['de.bmw.infrastructure.VehicleCondition'].VehicleCondition({ statusConditionVehicle: 'FAHREN' });
        assert.strictEqual(mockHub.isSleeping(), false);
        watchMap['de.bmw.infotainment.lifecycle.lifecycle.Lifecycle'].powerStateDetailed('POWERDOWN_MODE_USER_OFF');
        assert.strictEqual(mockHub.isSleeping(), true, 'Lifecycle POWERDOWN_MODE_USER_OFF must put SignalHub into sleep');
        mockHub.stop();

        // 6. cockpit_lane_inject.js sendLanesToProxy must return ok=false when setField rejects (never hides HUD!)
        const item = { t: 'Struct', e: [{ n: 'directionToFollow', t: 'Enum', e: { NONE: 0, STRAIGHT_ON: 1 } }] };
        const laneRow = { t: 'Struct', e: [{ n: 'lanes', t: 'ArrayD', e: item }] };
        const ep = { kind: 'setter', name: 'currentLaneGuiding', argSchema: { t: 'Struct', e: [{ n: 'rows', t: 'ArrayD', e: laneRow }] } };
        const badProxy = { setField() { return Promise.reject(new Error('read_only_field')); } };
        const resBad = await laneInject.sendLanesToProxy(badProxy, ep, [{ hi: true, follows: ['STRAIGHT_ON'], others: [] }], 1);
        assert.strictEqual(resBad.ok, false, 'Rejected setField must resolve ok=false');
        assert(resBad.error.indexOf('read_only_field') >= 0);
        const goodProxy = { setField() { return Promise.resolve(); } };
        const resGood = await laneInject.sendLanesToProxy(goodProxy, ep, [{ hi: true, follows: ['STRAIGHT_ON'], others: [] }], 2);
        assert.strictEqual(resGood.ok, true, 'Resolved setField must resolve ok=true');

        // 7. cockpit-cid-vision single-frame .rgb grabber + fallback + multi-res + inotify sleep + valid MGU groups
        const cppMain2 = fs.readFileSync(path.join(ROOT, 'native', 'cockpit-cid-vision', 'main.cpp'), 'utf8');
        assert(cppMain2.indexOf('inotify_init1') >= 0, 'cockpit-cid-vision must use inotify when dormant');
        assert(cppMain2.indexOf('center.rgb') >= 0 && cppMain2.indexOf('"-n"') >= 0 && cppMain2.indexOf('--pipeline=rgb,file') >= 0,
            'cockpit-cid-vision must use single-frame center.rgb capture with --pipeline=rgb,file fallback');
        assert(cppMain2.indexOf('1440, 540') >= 0 && cppMain2.indexOf('1920, 720') >= 0,
            'cockpit-cid-vision must support 1920x720 and 1440x540 CID resolutions');
        const svc2 = fs.readFileSync(path.join(ROOT, 'tools', 'cockpit-fullview', 'units', 'cockpit-cid-vision.service'), 'utf8');
        assert(svc2.indexOf('User=hmi_5000') >= 0 && svc2.indexOf('PermissionsStartOnly=true') >= 0, 'cockpit-cid-vision.service must run as hmi_5000 with PermissionsStartOnly=true');
        assert(svc2.indexOf('mgu_wayland') < 0 && /^SupplementaryGroups=tm_oap_app\r?$/m.test(svc2),
            'cockpit-cid-vision.service must use SupplementaryGroups=tm_oap_app only (no video/mgu_wayland)');
        const cidMake = fs.readFileSync(path.join(ROOT, 'native', 'cockpit-cid-vision', 'Makefile'), 'utf8');
        assert(cidMake.indexOf('-Wl,--dynamic-linker=/lib/ld-linux-x86-64.so.2') >= 0,
            'cockpit-cid-vision Makefile must set MGU PT_INTERP to /lib/ld-linux-x86-64.so.2');
    });

    await test('v0.9.38 optimizations: fast car_schematic, G20 MDrive gear unlock, tripArcTheme palettes & QR log export', async () => {
        const http = require('http');
        const { getCarTopSchematic, CAR_SCHEMATIC_W, CAR_SCHEMATIC_H } = require(path.join(APP_DIR, 'car_schematic'));
        const { DiagRecorder } = require(path.join(APP_DIR, 'diag_recorder'));
        const cockpitLogs = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_logs'));

        // 1. Pre-baked car_schematic inflates fast (<100ms) with exact dimensions & cached reuse
        const t0 = Date.now();
        const car1 = getCarTopSchematic();
        const dt = Date.now() - t0;
        const car2 = getCarTopSchematic();
        assert.strictEqual(car1, car2, 'getCarTopSchematic must return cached singleton');
        assert.strictEqual(car1.w, CAR_SCHEMATIC_W);
        assert.strictEqual(car1.h, CAR_SCHEMATIC_H);
        assert.strictEqual(car1.d.length, CAR_SCHEMATIC_W * CAR_SCHEMATIC_H * 4);
        assert(dt < 100, 'Pre-baked car_schematic inflate took too long: ' + dt + 'ms');
        const midO = (Math.floor(CAR_SCHEMATIC_H / 2) * CAR_SCHEMATIC_W + Math.floor(CAR_SCHEMATIC_W / 2)) * 4;
        assert(car1.d[midO + 3] > 200, 'Vehicle center body pixel must be opaque');

        // 2. G20/non-M MDrive.dataDisplayGearbox guard: empty/0/D must NOT lock out next_to_d, while M/S still activates
        const watchMap = {};
        const mockHub = new SignalHub({
            log: { info() {}, warn() {}, error() {} },
            settings: { values: { demo: 'off' }, get(k) { return this.values[k]; } },
            signals: {
                watch(iface, inst, map) {
                    watchMap[iface] = Object.assign(watchMap[iface] || {}, map);
                    return Promise.resolve({ stop() {} });
                },
            },
        }, { noDiag: true });
        mockHub.start();
        mockHub.lastRealSignalT = Date.now();
        watchMap['de.bmw.infotainment.misc.MDrive'].dataDisplayGearbox({ displayProgramGearbox: 0 });
        assert.strictEqual(mockHub.snapshot(Date.now()).mdriveActive, false, 'displayProgramGearbox=0 must keep mdriveActive=false');
        watchMap['de.bmw.infotainment.misc.MDrive'].dataDisplayGearbox({ displayProgramGearbox: 'D' });
        assert.strictEqual(mockHub.snapshot(Date.now()).mdriveActive, false, 'displayProgramGearbox=D must keep mdriveActive=false');
        watchMap['de.bmw.infotainment.misc.MDrive'].dataDisplayGearbox({ displayProgramGearbox: 'S_MINUS_PROGRAMM' });
        assert.strictEqual(mockHub.snapshot(Date.now()).mdriveActive, true, 'S_MINUS_PROGRAMM must set mdriveActive=true');
        mockHub.stop();

        // 3. gearDisplay defaults to 'off', and manual gear_badge nudge can reach bottom D-bar while protecting GEAR_WIN
        const rGear = new OverlayRenderer({ log: { info() {}, warn() {}, error() {} }, allowPanel: true });
        const iceModel = {
            telemetry: {
                demo: false, stage: 'D', gear: 4, program: 'D', mdriveActive: false,
                speedKmh: 62, rpm: 2100, oilTempC: 92, coolantTempC: 90,
                fuelLPer100km: 7.5, instantFuelLPer100km: 7.5, bcFuelLPer100km: 7.5,
                tripDistKm: 12.4, tripMinutes: 18, frangeKm: 420, v12: 14.2, soc12: 88,
            },
            units: { system: 'metric', tempUnit: 'C', distUnit: 'km', speedUnit: 'kmh', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' },
            profile: { vehicleType: 'ice', isEv: false, mode: 'ice', engineOn: true },
            efficiency: { fuelLPer100km: 7.5, fuelBarLPer100km: 7.5, tripAvgFuelL100: 7.5, isDfco: false },
        };
        rGear.render(iceModel, { enabled: true }, 1000);
        assert.strictEqual(Boolean(rGear.layers.gear_d && rGear.layers.gear_d.visible), false, 'default gearDisplay must be off (gear_d hidden)');
        assert.strictEqual(Boolean(rGear.layers.gear_badge && rGear.layers.gear_badge.visible), false, 'default gearDisplay must be off (gear_badge hidden)');

        rGear.render(iceModel, { enabled: true, gearDisplay: 'below_speed', gearNudgeX: 1120, gearNudgeY: 220 }, 1100);
        assert.strictEqual(rGear.layers.gear_badge.visible, true);
        assert(rGear.layers.gear_badge.rect.y >= 646, 'Manual gear_badge nudge must allow reaching bottom D row, got y=' + rGear.layers.gear_badge.rect.y);
        assert(rGear.layers.gear_badge.rect.x >= 1461 || (rGear.layers.gear_badge.rect.x + rGear.layers.gear_badge.rect.w) <= 1378,
            'gear_badge at bottom bar must stay clear of GEAR_WIN (1380..1460)');

        // 3b. M-cluster (autoSafeBottom / mdriveActive) protects wider bottom-right zone (x > 1258, y > 642)
        const mModel = Object.assign({}, iceModel, { telemetry: Object.assign({}, iceModel.telemetry, { mdriveActive: true }) });
        rGear.render(mModel, { enabled: true, gearDisplay: 'below_speed', gearNudgeX: 900, gearNudgeY: 220 }, 1140);
        assert.strictEqual(rGear.layers.gear_badge.visible, true);
        assert(rGear.layers.gear_badge.rect.y + rGear.layers.gear_badge.rect.h <= 642,
            'M-cluster autoSafeBottom must keep nudged gear_badge above y=642 when x>1258, got bottom=' + (rGear.layers.gear_badge.rect.y + rGear.layers.gear_badge.rect.h));

        // 3c. overlay_renderer cidLaneMode defaults to 'both' when omitted
        const laneDefModel = Object.assign({}, iceModel, {
            telemetry: Object.assign({}, iceModel.telemetry, {
                hudNav: { routeActive: true, guide: 'CAR_PLAY', hasLanes: false, show: { man: 'STRAIGHT', dist: '300', unit: 'm' } },
            }),
            cidVision: {
                daemonAlive: true, app: 'amap', side: 'left',
                lane: { active: true, roi: 'laneCardBottom', w: 64, h: 24, hash: 'h1', rgba: Buffer.alloc(64 * 24 * 4, 255) },
                junction: { active: false },
                carplayJunction: { active: false },
            },
        });
        rGear.render(laneDefModel, { enabled: true }, 1160);
        assert.strictEqual(Boolean(rGear.layers.cluster_cid_lane && rGear.layers.cluster_cid_lane.visible), true,
            'Omitted cidLaneMode must default to both and show cluster_cid_lane');

        // 4. tripArcTheme palettes (gray / orange / blue / red) + regenerated blue bottom slot
        const sampleRightPixel = (theme) => {
            rGear.render(iceModel, { enabled: true, rightWidgetMode: 'trip', widgetTrip: true, widgetMedia: false, tripArcTheme: theme }, 1200 + ['gray', 'orange', 'blue', 'red'].indexOf(theme) * 50);
            const cv = rGear.layers.rw_trip.cv;
            const d = cv.d;
            let best = null;
            for (let y = 240 - 56; y <= 318 - 56; y++) {
                for (let x = 280 - 8; x <= 380 - 8; x++) {
                    const o = (y * cv.w + x) * 4;
                    if (d[o + 3] === 236) best = [d[o], d[o + 1], d[o + 2]];
                }
            }
            return best;
        };
        const pGray = sampleRightPixel('gray');
        const pOrange = sampleRightPixel('orange');
        const pBlue = sampleRightPixel('blue');
        const pRed = sampleRightPixel('red');
        assert(pGray && Math.abs(pGray[0] - pGray[2]) < 35 && pGray[0] > 140, 'gray theme must render neutral metallic gray: ' + JSON.stringify(pGray));
        assert(pOrange && pOrange[0] > 185 && pOrange[1] < 120 && pOrange[2] < 35, 'orange theme must render true deep BMW orange (not yellow): ' + JSON.stringify(pOrange));
        assert(pBlue && pBlue[2] > 210 && pBlue[0] < 90, 'blue theme must render crisp blue: ' + JSON.stringify(pBlue));
        assert(pRed && pRed[0] > 170 && pRed[1] < 75 && pRed[2] < 80, 'red theme must render crimson red: ' + JSON.stringify(pRed));
        rGear.close();

        // 5. DiagRecorder + cockpit_logs privacy scrubber + tarball + QR HTTP download server
        const tmpLogRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-logs-test-'));
        try {
            const shmMock = path.join(tmpLogRoot, 'shm');
            const framesDir = path.join(tmpLogRoot, 'frames');
            const diagDir = path.join(tmpLogRoot, 'diag');
            const outDir = path.join(tmpLogRoot, 'out');
            const traceFile = path.join(tmpLogRoot, 'cockpit-plus-trace.jsonl');
            fs.mkdirSync(shmMock, { recursive: true });
            const rawPreview = Buffer.alloc(640 * 240 * 3, 64);
            fs.writeFileSync(path.join(shmMock, 'cid_preview.rgb'), rawPreview);

            const rec = new DiagRecorder({
                tracePath: traceFile,
                framesDir,
                diagDir,
                shmDir: shmMock,
                appVersion: '0.9.38',
            });
            rec.start(10000);
            rec.tick({
                telemetry: { speedKmh: 48, stage: 'D', gear: 4, hudNav: { routeActive: true, guide: 'CAR_PLAY', turnDistMeters: 300 } },
                cidVision: {
                    daemonAlive: true, frames: 5, app: 'amap', side: 'left',
                    junction: { active: true, roi: 'j', w: 4, h: 4, rgba: Buffer.alloc(64, 128) },
                    lane: { active: true, roi: 'l', w: 4, h: 4, rgba: Buffer.alloc(64, 255) },
                },
            }, { rightWidgetPage: 'tpms' }, 10500);
            const mediaTest = { telemetry: { hudNav: { hudSlots: '0x301 s1:empty' }, media: { source: 'test-source-A' } } };
            const hudTest = { hudLayoutProfile: 'reduced', hudLaneSource: 'native_inline', showOwnHudNav: true };
            rec.tick(mediaTest, hudTest, 10600);
            mediaTest.telemetry.hudNav.hudSlots = '0x301 s1:123@m1';
            rec.tick(mediaTest, hudTest, 10700);
            mediaTest.telemetry.media.source = 'test-source-B';
            rec.tick(mediaTest, hudTest, 10800);
            rec.stop('test_done', 11000);
            const trace = fs.readFileSync(traceFile, 'utf8');
            assert(!trace.includes('test-source-'));
            const samples = trace.trim().split('\n').map(line => JSON.parse(line)).filter(e => e.k === 'snap');
            const changes = samples.slice(-3).map(e => e.d);
            assert.deepStrictEqual(changes.map(d => d.mediaSourceChanged), [false, false, true]);
            assert.strictEqual(changes[1].hudSlots, '0x301 s1:123@m1');
            assert.strictEqual(changes[2].hudLane, 'native_inline');
            assert.strictEqual(changes[2].hudProfile, 'reduced');
            assert(fs.existsSync(traceFile) && fs.readFileSync(traceFile, 'utf8').indexOf('CAR_PLAY') >= 0, 'DiagRecorder must write trace jsonl');
            const savedPngs = fs.readdirSync(framesDir).filter((f) => f.endsWith('.png'));
            assert(savedPngs.some((f) => f.startsWith('cid_')) && savedPngs.some((f) => f.startsWith('junc_')) && savedPngs.some((f) => f.startsWith('lane_')),
                'DiagRecorder must capture cid/junc/lane PNG thumbnails: ' + JSON.stringify(savedPngs));

            fs.writeFileSync(path.join(framesDir, 'cid_123.png'), 'old');
            fs.writeFileSync(path.join(framesDir, 'lane_123_1234567890abcdef.png'), 'old');
            assert.deepStrictEqual(cockpitLogs.sessionImages(framesDir), savedPngs.sort());
            const scrubbed = cockpitLogs.scrubText('VIN=WBA5P31090F123456 CN=LBV5S3109NS123456 MX=3MW5R1J09M8123456 US=5UXTY5C09L9123456 M=5YMJU0C09N9123456 ip=192.168.43.12 gw=172.16.222.1 mac=AA:BB:CC:DD:EE:FF ?t=abcdef0123456789 http://172.16.222.1:18778/0123456789abcdef01234567/');
            assert(scrubbed.indexOf('WBA5P31090F123456') < 0 && scrubbed.indexOf('LBV5S3109NS123456') < 0 && scrubbed.indexOf('3MW5R1J09M8123456') < 0 && scrubbed.indexOf('5UXTY5C09L9123456') < 0 && scrubbed.indexOf('5YMJU0C09N9123456') < 0, 'scrubText must redact W/LBV/3MW/5UX/5YM BMW VINs');
            assert(scrubbed.indexOf('[VIN_REDACTED]') >= 0, 'scrubText must emit [VIN_REDACTED]');
            assert(scrubbed.indexOf('192.168.43.12') < 0 && scrubbed.indexOf('172.16.222.1') >= 0, 'scrubText must redact private LAN IP while keeping MGU bridge IP');
            assert(scrubbed.indexOf('AA:BB:CC:DD:EE:FF') < 0 && scrubbed.indexOf('[MAC_REDACTED]') >= 0, 'scrubText must redact MAC address');
            assert(scrubbed.indexOf('abcdef0123456789') < 0 && scrubbed.indexOf('[TOKEN]') >= 0, 'scrubText must redact URL query token');
            assert(scrubbed.indexOf('0123456789abcdef01234567') < 0 && scrubbed.indexOf('http://172.16.222.1:18778/[TOKEN]/') >= 0, 'scrubText must redact URL path-segment token');

            // Verify stopExportServer clears busy & error state immediately (no busy deadlock)
            rec._exportState.busy = true;
            rec._exportState.error = 'timeout';
            rec.stopExportServer();
            assert.strictEqual(rec._exportState.busy, false, 'stopExportServer must clear busy');
            assert.strictEqual(rec._exportState.error, '', 'stopExportServer must clear error');

            // Verify createLogExportServer catches EADDRINUSE cleanly via cb(err) without crashing
            const blocker = http.createServer((req, res) => res.end('ok'));
            await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
            const blockedPort = blocker.address().port;
            try {
                const blockedCalibration = require('../tools/cockpit-fullview/files/cockpit_vision_web').createCalibrationServer({
                    host: '127.0.0.1', port: blockedPort, manageFirewall: false,
                });
                const startupErr = await new Promise(resolve => blockedCalibration.start(resolve));
                assert.strictEqual(startupErr.code, 'EADDRINUSE');
                const listenErr = await new Promise((resolve) => {
                    const srv = cockpitLogs.createLogExportServer({
                        logsDir: outDir,
                        shmDir: shmMock,
                        host: '127.0.0.1',
                        listenHost: '127.0.0.1',
                        port: blockedPort,
                        manageFirewall: false,
                    });
                    srv.start((err) => resolve(err || null));
                });
                assert(listenErr && listenErr.code === 'EADDRINUSE', 'createLogExportServer must report EADDRINUSE via callback: ' + (listenErr && listenErr.code));
            } finally {
                await new Promise((resolve) => blocker.close(resolve));
            }

            // 6. End-to-end DiagRecorder <-> cockpit_logs.runDaemon IPC handshake, Buffer stripping, OAP log staging & re-export after web stop
            const dataMock = path.join(tmpLogRoot, 'app_data');
            fs.mkdirSync(dataMock, { recursive: true });
            fs.writeFileSync(path.join(dataMock, 'id7_cockpit_plus.log'), '2026-12-16 INFO test OAP app log line\n', 'utf8');
            const pipePath = process.platform === 'win32'
                ? ('\\\\.\\pipe\\cockpit-logs-test-' + process.pid + '-' + Date.now())
                : path.join(tmpLogRoot, 'cockpit-logs.sock');
            const daemon = cockpitLogs.runDaemon({
                listenPath: pipePath,
                logsDir: outDir,
                shmDir: shmMock,
                diagDir,
                framesDir,
                tracePath: traceFile,
                manageFirewall: false,
                httpHost: '127.0.0.1',
                httpPort: 0,
                calibrationHost: { ip: '127.0.0.1', iface: 'lo' }, calibrationPort: 0,
                noProcessExit: true,
            });
            try {
                await new Promise((r) => setTimeout(r, 40));
                const { CidVisionClient } = require(path.join(APP_DIR, 'cid_vision_client'));
                const cal = new CidVisionClient({ logsSock: pipePath, hudJunctionPath: path.join(tmpLogRoot, 'hud') });
                const pending = cal.startPhoneCalibration();
                assert(pending.pending && !pending.qrPng);
                for (let i = 0; i < 100 && cal.getPhoneCalibrationStatus().pending; ++i)
                    await new Promise(resolve => setTimeout(resolve, 20));
                const ready = cal.getPhoneCalibrationStatus();
                assert(ready.active && ready.qrPng && ready.url, 'Calibration startup: ' + ready.error);
                const getCode = url => new Promise((resolve, reject) => {
                    http.get(url, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
                });
                assert.strictEqual(await getCode(ready.url), 200);
                assert.strictEqual(await getCode(ready.url.split('?')[0]), 401);
                cal.stopPhoneCalibration();
                await new Promise(resolve => setTimeout(resolve, 80));
                await assert.rejects(getCode(ready.url));
                const ipcRec = new DiagRecorder({
                    tracePath: traceFile,
                    framesDir,
                    diagDir,
                    shmDir: shmMock,
                    dataDir: dataMock,
                    logsSock: pipePath,
                    appVersion: '0.9.38',
                });
                const snapWithBins = {
                    version: '0.9.38',
                    cidVision: { lane: { active: true, rgba: Buffer.alloc(1024, 9) } },
                    telemetry: { media: { cover: Buffer.alloc(2048, 7) } },
                };
                const st1 = await ipcRec.requestExport(snapWithBins);
                assert.strictEqual(st1.error, '', 'E2E IPC requestExport must succeed without connect-greeting race: ' + st1.error);
                assert.strictEqual(st1.active, true, 'E2E IPC requestExport must return active=true');
                assert(st1.url && st1.url.indexOf('http://127.0.0.1:') === 0, 'E2E IPC must return HTTP URL: ' + st1.url);
                assert(Buffer.isBuffer(st1.qrPng) && st1.qrPng.length > 100, 'E2E IPC must render QR PNG');
                const stagedSnap = fs.readFileSync(path.join(diagDir, 'app_snapshot.json'), 'utf8');
                assert(stagedSnap.indexOf('[Binary 1024B]') >= 0 && stagedSnap.indexOf('[Binary 2048B]') >= 0,
                    'prepareSnapshot must strip raw Buffer arrays to [Binary NB]');
                assert(fs.existsSync(path.join(diagDir, 'id7_cockpit_plus.log')), 'prepareSnapshot must stage real OAP app log');

                const firstUrl = st1.url;
                const refreshed = await ipcRec.requestExport(snapWithBins);
                assert.strictEqual(refreshed.url, firstUrl);
                assert.strictEqual(await getCode(firstUrl),200);
                // Trigger web POST /<token>/stop and verify a 2nd export restarts web cleanly (web = null fix)
                await new Promise((resolve, reject) => {
                    const u = new URL(st1.url + 'stop');
                    const reqPost = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST' }, (res) => {
                        res.resume();
                        res.on('end', () => setTimeout(resolve, 90));
                    });
                    reqPost.on('error', reject);
                    reqPost.end();
                });
                assert(!ipcRec.getStatus().exportState.active,'Phone stop must revoke the old QR');
                const st2 = await ipcRec.requestExport(snapWithBins);
                assert.strictEqual(st2.active, true, 'Second requestExport after web stop must restart HTTP server');
                assert(st2.url && st2.url.indexOf('http://127.0.0.1:') === 0);
            } finally {
                if (daemon && typeof daemon.shutdownDaemon === 'function') daemon.shutdownDaemon();
            }

            const currentId = fs.readFileSync(path.join(framesDir, 'session'), 'utf8');
            for (const suffix of ['', '.1']) fs.writeFileSync(path.join(shmMock,'lane_protocol.jsonl'+suffix),
                JSON.stringify({session:currentId,kind:'pmg.notify'})+'\n'+JSON.stringify({session:'old',kind:'stale_lane_event'})+'\n');
            const packed = cockpitLogs.collectAndPack({
                logsDir: outDir,
                shmDir: shmMock,
                diagDir,
                framesDir,
                tracePath: traceFile,
            });
            assert.strictEqual(packed.error, null, 'collectAndPack must succeed without error: ' + packed.error);
            assert(packed.saved && fs.existsSync(path.join(outDir, packed.saved)) && packed.savedSize > 100,
                'collectAndPack must emit non-empty .tar.gz');
            const archive = require('zlib').gunzipSync(fs.readFileSync(path.join(outDir, packed.saved))).toString('utf8');
            assert(archive.includes('lane_protocol.jsonl.1') && archive.includes('pmg.notify') && !archive.includes('stale_lane_event'));

            await new Promise((resolve, reject) => {
                const srv = cockpitLogs.createLogExportServer({
                    logsDir: outDir,
                    shmDir: shmMock,
                    host: '127.0.0.1',
                    listenHost: '127.0.0.1',
                    port: 0,
                    manageFirewall: false,
                });
                srv.start((err, info) => {
                    if (err) return reject(err);
                    http.get(info.url, (res) => {
                        let html = '';
                        res.setEncoding('utf8');
                        res.on('data', (c) => { html += c; });
                        res.on('end', () => {
                            try {
                                assert.strictEqual(res.statusCode, 200);
                                assert(html.indexOf(packed.saved) >= 0, 'Log index page must list packed archive');
                                http.get(info.url + packed.saved, (resDl) => {
                                    const chunks = [];
                                    resDl.on('data', (c) => chunks.push(c));
                                    resDl.on('end', () => {
                                        try {
                                            assert.strictEqual(resDl.statusCode, 200, 'Archive download must succeed');
                                            assert.strictEqual(Buffer.concat(chunks).length, packed.savedSize);
                                            http.get(info.url.replace(/\/[^/]+\/$/, '/wrongtoken/'), (res404) => {
                                                res404.resume();
                                                try {
                                                    assert.strictEqual(res404.statusCode, 404, 'Invalid token must be rejected with 404');
                                                    srv.stop();
                                                    resolve();
                                                } catch (e3) { srv.stop(); reject(e3); }
                                            });
                                        } catch (e2) { srv.stop(); reject(e2); }
                                    });
                                });
                            } catch (e) { srv.stop(); reject(e); }
                        });
                    }).on('error', (e) => { srv.stop(); reject(e); });
                });
            });
        } finally {
            fs.rmSync(tmpLogRoot, { recursive: true, force: true });
        }
    });

    await test('v0.9.40: native-lane session lock, OAP cache caps, Right-BC dedup, borderless junction & shared-stem combo lanes', () => {
        // 1. NavTracker routeEverHadNativeLanes latches on native lanes, ignores self-injected OEM lanes, and resets on route end
        const { NavTracker } = require(path.join(APP_DIR, 'nav_tracker'));
        const nt = new NavTracker({});
        let selfInjecting = true;
        nt.isSelfInjectingLanes = () => selfInjecting;
        nt.feedField('carplay', 'projectedGuidanceActive', true, 1000);
        const sampleLanePayload = {
            rows: [{
                uid: 1,
                lanes: [{
                    turnDirections: [{ turnDirection: 'STRAIGHT_ON', isRecommended: true }],
                    laneInfo: 'STANDARD',
                }],
            }],
        };
        nt.feedField('phone', 'currentLaneGuiding', sampleLanePayload, 1100);
        assert.strictEqual(nt.snapshot(1100, 1100).routeEverHadNativeLanes, false, 'Self-injected OEM lanes must NOT latch routeEverHadNativeLanes');
        selfInjecting = false;
        nt.feedField('phone', 'currentLaneGuiding', sampleLanePayload, 1200);
        assert.strictEqual(nt.snapshot(1200, 1200).routeEverHadNativeLanes, true, 'Native CarPlay lanes must latch routeEverHadNativeLanes');
        nt.feedField('phone', 'currentLaneGuiding', { rows: [] }, 1300);
        assert.strictEqual(nt.snapshot(1300, 1300).routeEverHadNativeLanes, true, 'routeEverHadNativeLanes must stay latched between intersections');
        nt.feedField('carplay', 'projectedGuidanceActive', false, 1400);
        assert.strictEqual(nt.snapshot(1400, 1400).routeEverHadNativeLanes, false, 'routeEverHadNativeLanes must reset when route ends');

        // 2. OAP RSS cache caps + Right-BC dedup + borderless junction source checks
        const ovSrc = fs.readFileSync(path.join(APP_DIR, 'overlay_renderer.js'), 'utf8');
        const fontSrc = fs.readFileSync(path.join(APP_DIR, 'bmw_font.js'), 'utf8');
        const mWing = ovSrc.match(/WING_BG_CACHE_MAX\s*=\s*(\d+)/);
        const mGlyph = fontSrc.match(/GLYPH_CACHE_MAX\s*=\s*(\d+)/);
        assert(mWing && Number(mWing[1]) <= 2, 'WING_BG_CACHE_MAX must be <= 2');
        assert(mGlyph && Number(mGlyph[1]) <= 700, 'GLYPH_CACHE_MAX must be <= 700');
        assert(ovSrc.includes('const bcJuncObj = cidJuncObj || null;'), 'Right BC must only render genuine cidJuncObj (no CarPlay map crop fallback)');
        assert(!ovSrc.includes("tr('3D JUNCTION')"), 'Right BC junction card must not draw overlapping 3D JUNCTION header text');
        assert(!ovSrc.includes('[110, 185, 255, 215]'), 'Right BC junction card must not draw harsh bright-blue frame');

        // 3. Combo-lane LEFT+RIGHT shared stem: both directions start from cx (x=100), never separate parallel stems
        const { drawLaneRow } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const strokes = [];
        const mockCv = {
            stroke(pts) { strokes.push(pts); },
            line() {},
            triangle() {},
            circle() {},
            roundRect() {},
            fillRect() {},
            rect() {},
        };
        drawLaneRow(mockCv, {
            lanes: [{ hi: true, follows: ['LEFT'], others: ['RIGHT'] }],
        }, 100, 50, [255, 255, 255, 255], [140, 150, 160, 200], [56, 199, 255, 255], {
            maxW: 200, cellMaxW: 42, h: 38, alpha: 1, underlineAlpha: 1,
        });
        assert(strokes.length === 2, 'LEFT+RIGHT combo lane must draw 2 strokes (got ' + strokes.length + ')');
        assert(Math.abs(strokes[0][0][0] - 100) < 0.5 && Math.abs(strokes[1][0][0] - 100) < 0.5,
            'LEFT+RIGHT combo lane must share ONE centered stem at x=100, got ' + strokes[0][0][0] + ' and ' + strokes[1][0][0]);
    });

    await test('v0.9.41: Disk-Backed TTF bit-identical CJK/Latin, Spanish accents, HUD anti-flip-flop & rssMB telemetry', () => {
        const zlib = require('zlib');
        const bmwFont = require(path.join(APP_DIR, 'bmw_font'));
        // 1. Disk-Backed parseTtfFile must produce bit-for-bit identical glyphs to in-memory parseTtf for Chinese & English
        const tmpFontDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-ttf-disk-'));
        try {
            const cjkRaw = fs.readFileSync(path.join(APP_DIR, 'cjk_gothic.pack'));
            const cjkUnpacked = zlib.inflateSync(cjkRaw.slice(12));
            const cjkFile = path.join(tmpFontDir, 'cjk.ttf');
            fs.writeFileSync(cjkFile, cjkUnpacked);
            const memCjk = bmwFont.parseTtf(cjkUnpacked);
            const diskCjk = bmwFont.parseTtfFile(cjkFile);
            assert(diskCjk && diskCjk.diskBacked === true && diskCjk.numGlyphs === memCjk.numGlyphs, 'parseTtfFile must open disk-backed TTF');
            for (const ch of ['中', '路', '灣', '机', '星']) {
                const cp = ch.codePointAt(0);
                const gMem = bmwFont.rasterizeGlyph(memCjk, cp, 24, 0.005);
                const gDisk = bmwFont.rasterizeGlyph(diskCjk, cp, 24, 0.005);
                assert.strictEqual(gDisk.w, gMem.w, 'Disk-backed CJK glyph width must match in-memory for ' + ch);
                assert.strictEqual(gDisk.h, gMem.h, 'Disk-backed CJK glyph height must match in-memory for ' + ch);
                assert.strictEqual(gDisk.adv, gMem.adv, 'Disk-backed CJK glyph advance must match in-memory for ' + ch);
                assert(Buffer.from(gDisk.bmp).equals(Buffer.from(gMem.bmp)), 'Disk-backed CJK bitmap must be bit-identical for ' + ch);
            }
            diskCjk.close();

            const latRaw = fs.readFileSync(path.join(APP_DIR, 'latin_auto.pack'));
            const latUnpacked = zlib.inflateSync(latRaw.slice(12));
            const latFile = path.join(tmpFontDir, 'lat.ttf');
            fs.writeFileSync(latFile, latUnpacked);
            const memLat = bmwFont.parseTtf(latUnpacked);
            const diskLat = bmwFont.parseTtfFile(latFile);
            for (const ch of ['A', '8', 'g', '\u00E1', '\u00F1', '\u00BF', '\u00A1']) {
                const cp = ch.codePointAt(0);
                assert(diskLat.cmapLookup(cp) !== 0, 'latin_auto.pack must cover English & Spanish char: ' + ch);
                const gMem = bmwFont.rasterizeGlyph(memLat, cp, 28, 0);
                const gDisk = bmwFont.rasterizeGlyph(diskLat, cp, 28, 0);
                assert(Buffer.from(gDisk.bmp).equals(Buffer.from(gMem.bmp)), 'Disk-backed Latin bitmap must be bit-identical for ' + ch);
            }
            diskLat.close();
        } finally {
            fs.rmSync(tmpFontDir, { recursive: true, force: true });
        }

        // 2. HUD anti-flip-flop: self-echoed Amap OEM lanes must NOT hijack HUD into vector style
        const ovSrc = fs.readFileSync(path.join(APP_DIR, 'overlay_renderer.js'), 'utf8');
        assert(ovSrc.includes('const selfEchoedOemLanes = Boolean(oemAmapLaneActive'), 'overlay_renderer must detect selfEchoedOemLanes');
        assert(ovSrc.includes('_paintCidLaneBar(cv, rgba, sw, sh, opts)'), 'overlay_renderer must provide upgraded _paintCidLaneBar');

        // 3. DiagRecorder snap includes numeric rssMB
        const { DiagRecorder } = require(path.join(APP_DIR, 'diag_recorder'));
        const tmpDiag = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-rss-test-'));
        try {
            const dr = new DiagRecorder({
                tracePath: path.join(tmpDiag, 'trace.jsonl'),
                framesDir: path.join(tmpDiag, 'frames'),
                diagDir: tmpDiag,
                shmDir: tmpDiag,
            });
            dr.start(1000);
            dr.tick({ telemetry: { speedKmh: 50, hudNav: { routeActive: true } }, cidVision: { daemonAlive: true, app: 'amap' } }, { rightWidgetPage: 'media' }, 1500);
            dr.flush(1500);
            const lines = fs.readFileSync(path.join(tmpDiag, 'trace.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
            const snap = lines.find((x) => x.k === 'snap');
            assert(snap && typeof snap.d.rssMB === 'number' && snap.d.rssMB > 0, 'DiagRecorder snap must log numeric rssMB');
            dr.stop('test_done', 2000);
        } finally {
            fs.rmSync(tmpDiag, { recursive: true, force: true });
        }
    });

    await test('Visual settings: touch, hardware controls, previews and parking gate', () => require('./cockpit_menu_test')());

    await test('v0.9.46 map card requires a user request and status confirmation', () => {
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const render = new OverlayRenderer({ allowPanel: true });
        const net = require('net'), connect = net.createConnection;
        const socket = new (require('events').EventEmitter)();
        const paths = [], sent = [];
        socket.setTimeout = () => {};
        socket.end = msg => sent.push(JSON.parse(msg));
        net.createConnection = file => { paths.push(file); return socket; };
        try {
            render.wazeStatus = { turnCard: 'top' };
            assert.strictEqual(render.cardRequestStatus(10000), '');
            assert.strictEqual(paths.length, 0);
            render.requestMapCardOff(10001);
            render.requestMapCardOff(10002);
            socket.emit('connect');
            assert.deepStrictEqual(paths, ['/dev/shm/waze-on-cluster/ctl.sock']);
            assert.deepStrictEqual(sent, [{ cmd: 'turn_card', mode: 'off' }]);
            const pending = render.cardRequestStatus(10100);
            assert(pending && render.cardRequestStatus(13100) !== pending);
            render.wazeStatus.turnCard = 'off';
            assert.strictEqual(render.cardRequestStatus(13101), '');
            render.requestMapCardOff(13102);
            assert.strictEqual(paths.length, 1);
        } finally {
            net.createConnection = connect;
            render.close();
        }
    });

    await test('v0.9.46 stationary studio, first-install layout and live data isolation', () => {
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const defaults = {};
        require(path.join(APP_DIR, 'app.json')).settings.forEach(x => { defaults[x.key] = x.default; });
        const render = new OverlayRenderer({ allowPanel: true });
        const tel = { stage: 'P', speedKmh: 0, driveMode: 'comfort' };
        const model = { telemetry: tel, units: unitsMod.METRIC_PRESET, profile: { vehicleType: 'ice', mode: 'gas_warm' } };
        const settings = Object.assign({}, defaults, { clusterTurnCard: false, clusterEtaPill: false, cidLaneMode: 'off' });
        const ys = { turn_card: 112, eta_pill: 648, cluster_cid_lane: 566 };
        let now = 10000;
        for (const target of Object.keys(ys).concat(['gear_d','speed_overlay','hud_all'])) {
            model.layoutTarget = target;
            render.render(model, settings, now += 500);
            const hint = render.layers.studio_0;
            assert(hint && hint.visible, target);
            assert.strictEqual(hint.target, target === 'hud_all' ? 'hud' : 'panel');
            if (ys[target]) assert.strictEqual(hint.rect.y, ys[target], target);
            assert(hint.cv.d.some(x => x), target);
            assert(!tel.hudNav && !model.cidVision && !render.lastSummary.showClusterTurnCard);
        }
        assert.strictEqual(render._studioCount, 3);
        for (const layout of ['standard', 'reduced']) {
            settings.hudLayoutProfile = layout;
            settings.hudShowVitals = false;
            render.render(model, settings, now += 500);
            const road = render.layers.studio_0.rect, turn = render.layers.studio_1.rect;
            const lane = render.layers.studio_2.rect;
            assert(road.y + road.h <= turn.y && turn.y + turn.h <= lane.y && lane.y + lane.h <= 394, layout);
            assert.strictEqual(lane.y, 342);
        }
        tel.speedKmh = null;
        render.render(model, settings, now += 500);
        assert(!render.layers.studio_0, 'Unknown speed must disable preview');
        tel.speedKmh = 0;
        render.render(model, settings, now += 500);
        assert(render.layers.studio_0);
        tel.speedKmh = 1;
        render.render(model, settings, now += 500);
        assert(!render.layers.studio_0 && !render.layers.studio_2);
        tel.speedKmh = 0;
        settings.turnCardNudgeY = 0;
        model.layoutTarget = 'turn_card';
        render.render(model, settings, now += 500);
        assert.strictEqual(render.layers.studio_0.rect.y, 12);
        model.layoutTarget = null;
        render.render(model, settings, now += 500);
        assert(!render.layers.studio_0);
        render.close();
    });

    await test('v0.9.46 CarPlay owner changes are deduplicated independently of the maneuver', () => {
        const { NavTracker } = require(path.join(APP_DIR, 'nav_tracker'));
        const nt = new NavTracker();
        const epoch = nt.laneEpoch;
        for (const owner of ['NATIVE', 1, { screenOwner: 0 }, 'PROJECTED', 'invalid'])
            nt.feedField('carplay', 'onScreenChange', owner, 1000);
        const snap = nt.snapshot(1000, 1000);
        assert.strictEqual(snap.screenSeq, 2);
        assert.strictEqual(snap.screenOwner, 'PROJECTED');
        assert.strictEqual(nt.laneEpoch, epoch);
    });

    await test('v0.9.45 proc counters, process restart and missing data', () => {
        const { sample } = require(path.join(APP_DIR, 'perf_sampler'));
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-test-'));
        const put = (file, data) => fs.writeFileSync(path.join(tmp, file), data);
        const proc = (pid, name, ticks, born) => {
            const f = Array(20).fill('0');
            f[11] = ticks; f[19] = born;
            put(pid + '/stat', '1 (' + name + ') ' + f.join(' '));
        };
        try {
            for (const id of ['self','3']) fs.mkdirSync(path.join(tmp,id));
            put('3/comm','cockpit-cid-vis');
            fs.mkdirSync(path.join(tmp,'4'));
            put('4/comm','cluster-render-');
            proc('4','cluster-render-', 20, 3);
            proc('self','OAP (main)', 30, 9);
            proc('3','cockpit-cid-vis', 11, 8);
            put('stat', 'cpu 100 0 0 100 0 0 0 0\ncpu0 1\ncpu1 1');
            put('meminfo','MemAvailable: 102400 kB');
            const first = sample(null,1000,tmp);
            assert.deepStrictEqual(first.data.cpuPct, {});
            assert.strictEqual(first.data.busyPct, undefined);
            put('stat', 'cpu 150 0 0 140 10 0 0 0\ncpu0 1\ncpu1 1');
            proc('self','OAP (main)', 41, 9);
            proc('3','cockpit-cid-vis', 13, 8);
            proc('4','cluster-render-', 24, 3);
            const second = sample(first.next,6000,tmp);
            assert.deepStrictEqual(second.data.cpuPct,{oap:11, vision:2, render:4});
            assert.deepStrictEqual([second.data.busyPct,second.data.ioWaitPct,second.data.cores,second.data.availableMB],[50,10,2,100]);
            put('stat', 'cpu 250 0 0 140 10 0 0 0\ncpu0 1\ncpu1 1');
            proc('3','cockpit-cid-vis', 23, 10);
            assert.strictEqual(sample(second.next,11000,tmp).data.cpuPct.vision, undefined);
        } finally { fs.rmSync(tmp, {recursive:true,force:true}); }
    });

    await test('CID stale images, recovery, control retry and origin crop', () => {
        const { CidVisionClient } = require(path.join(APP_DIR, 'cid_vision_client'));
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cid-retry-'));
        const hud = path.join(tmp, 'hud');
        const vc = new CidVisionClient({ shmDir: tmp, hudJunctionPath: hud, cfgPaths: [] });
        const file = path.join(tmp, 'state.json');
        const t = Date.now();
        const img = { w: 1, h: 1, active: true, hash: 'same', lanes: [1] };
        const fresh = (ms, alive) => {
            fs.writeFileSync(file, JSON.stringify({ rev: 2, grabberAlive: alive, lane: img, junction: img }));
            fs.utimesSync(file, new Date(ms), new Date(ms));
        };
        try {
            vc.updateControl({ active: true, needLane: true, needJunction: true }, t);
            for (const name of ['lane', 'junction']) fs.writeFileSync(path.join(tmp, name + '.rgba'), Buffer.alloc(4, 1));
            fresh(t, true);
            assert(vc.pollState(t).lane.active);
            const original = vc.state.junction.rgba.buffer;
            for (let i = 1; i <= 4; i++) {
                img.hash = 'frame-' + i;
                fresh(t + 300*i, true);
                const st = vc.pollState(t + 300*i);
                assert.strictEqual(st.junction.rgba.buffer === original, i % 2 === 0);
                assert.strictEqual(st.imagePoolKB, 832);
            }
            img.hash = 'short';
            fs.writeFileSync(path.join(tmp, 'junction.rgba'), Buffer.alloc(1));
            fresh(t + 1500, true);
            assert.strictEqual(vc.pollState(t + 1500).junction.hash, 'frame-4');
            assert(!vc.pollState(t + 2100).junction.active);
            img.hash = 'same';
            for (const age of [12000, 60000]) {
                const st = vc.pollState(t + age);
                assert(!st.grabberAlive && !st.lane.active && !st.junction.active);
                assert(!st.lane.hash && !st.lane.rgba && !st.junction.rgba && !st.lane.lanes.length);
            }
            fs.writeFileSync(path.join(tmp, 'lane.rgba'), Buffer.alloc(4, 2));
            fresh(t + 61000, true);
            assert.strictEqual(vc.pollState(t + 61000).lane.rgba[0], 2);
            fresh(t + 62000, false);
            assert(!vc.pollState(t + 62000).junction.active);
            const ctrl = path.join(tmp, 'control.json');
            fs.mkdirSync(ctrl + '.tmp');
            vc.updateControl({ active: false }, t + 63000);
            fs.rmdirSync(ctrl + '.tmp');
            vc.updateControl({ active: false }, t + 64000);
            assert.strictEqual(JSON.parse(fs.readFileSync(ctrl)).active, false);
            fresh(t + 62000, true);
            vc.updateControl({ active: true }, t + 65000);
            assert(!vc.pollState(t + 65000).lane.active);
            fresh(t + 66000, true);
            assert(vc.pollState(t + 66000).lane.active);
            vc.layout.carplayJunction = { x: 0, y: 0 };
            fs.mkdirSync(hud + '.tmp');
            assert(!vc.syncHudJunctionCrop({ on: true }));
            fs.rmdirSync(hud + '.tmp');
            assert(vc.syncHudJunctionCrop({ on: true }));
            assert(fs.readFileSync(hud, 'utf8').includes('cx=0 cy=0 cw=360 ch=560'));
        } finally { vc.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); }
    });

    await test('Companion stock font bridge and disk-backed TTC second face', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'font-bridge-'));
        const dest = path.join(dir, 'fonts');
        const key = require.resolve(path.join(APP_DIR, 'bmw_font'));
        const saved = require.cache[key];
        delete require.cache[key];
        try {
            const parser = require(key);
            const tool = require('../tools/cockpit-fullview/files/cockpit_fullview');
            const unpack = name => require('zlib').inflateSync(fs.readFileSync(path.join(APP_DIR, name)).slice(12));
            const latin = unpack('latin_auto.pack');
            fs.writeFileSync(path.join(dir, 'BMWTARG.ttf'), latin);
            fs.writeFileSync(path.join(dir, 'unrelated.ttf'), latin);
            const cjk = unpack('cjk_gothic.pack');
            const hdr = Buffer.alloc(32);
            hdr.write('ttcf');
            hdr.writeUInt32BE(0x10000, 4);
            hdr.writeUInt32BE(2, 8);
            hdr.writeUInt32BE(20, 12);
            hdr.writeUInt32BE(32, 16);
            for (let i = 0; i < cjk.readUInt16BE(4); i++) {
                const pos = 20 + 16 * i;
                cjk.writeUInt32BE(cjk.readUInt32BE(pos) + 32, pos);
            }
            fs.writeFileSync(path.join(dir, 'stock.ttc'), Buffer.concat([hdr, cjk]));
            assert.deepStrictEqual(tool.syncStockFonts(dir, dest, parser), ['BMWTARG.ttf', 'stock.ttc']);
            const packFile = path.join(APP_DIR, 'cjk_gothic.pack');
            const status = tool.prepareFonts(path.join(dir, 'inaccessible'), dest, parser, packFile);
            assert(status.stockError && status.cache && fs.existsSync(path.join(dest, 'stock_fonts_status.json')));
            const cached = parser.openCachedIn(path.join(dest, 'cache'), fs.statSync(packFile).size);
            assert(cached.diskBacked && cached.cmapLookup(0x4e2d));
            cached.close();
            const fonts = { get: () => null };
            assert.strictEqual(parser.installStockBmwFonts(fonts, { fontDir: dest }), 'bmw_stock_ttf');
            const label = fonts.get('label', 26);
            const han = fonts.get('cjk', 26);
            assert(label._ttf.diskBacked && han._ttf.diskBacked);
            assert.strictEqual(han._ttf.filePath, path.join(dest, 'stock.ttc'));
            assert(fonts.resolveGlyph(label, 0x4e2d).font.alpha.some(Boolean));
            assert(parser.getFontStatus().cjk.includes('stock_disk_cjk'));
            han._ttf.close();
            label._ttf.close();
        } finally {
            if (saved) require.cache[key] = saved;
            else delete require.cache[key];
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await test('Hangul lyrics survive inaccessible stock fonts and an unwritable CJK cache', () => {
        const modulePath = require.resolve(path.join(APP_DIR, 'bmw_font'));
        const previous = require.cache[modulePath];
        const readDir = fs.readdirSync;
        const log = [];
        delete require.cache[modulePath];
        try {
            const font = require(modulePath);
            const fonts = { get: () => null };
            fs.readdirSync = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
            font.installStockBmwFonts(fonts, { cacheDir: __filename, log: { info: line => log.push(line) } });
            const primary = fonts.get('label', 32);
            const glyph = ch => Buffer.from(fonts.resolveGlyph(primary, ch.codePointAt(0)).font.alpha);
            const fallback = glyph('?');
            for (const ch of '밤편지사랑해요힣日本語中文') {
                const bitmap = glyph(ch);
                assert(bitmap.some(Boolean) && !bitmap.equals(fallback), 'missing glyph ' + ch);
            }
            assert.notDeepStrictEqual(glyph('밤'), glyph('편'));
            assert(log.some(line => line.includes('cache unavailable')));
            assert(font.getFontStatus().cjk.includes('disk_cjk+disk_hangul'));
        } finally {
            fs.readdirSync = readDir;
            if (previous) require.cache[modulePath] = previous;
            else delete require.cache[modulePath];
        }
    });

    await test('v0.9.51: unified HUD y=332..384 zero-jump lanes, Route A/C lanes, local-time logs & multi-path stock fonts', async () => {
        // 1. HUD single-row lane bar stays fixed at y=332..384 (0px jump) across junction/no-junction & standard/reduced
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const r = new OverlayRenderer({ log: { info() {}, warn() {} }, renderd: null });
        const laneRow = { lanes: [{ follows: ['STRAIGHT_ON'], others: [], hi: true }, { follows: [], others: ['RIGHT'], hi: false }], rec: 0, markers: ['SOLID', 'DASHED', 'SOLID'] };
        const mkHud = (junc) => ({
            profile: { mode: 'ice', isEv: false, vehicleType: 'ice', hasHv: false },
            units: { speed: 'km/h', temp: 'C', dist: 'km', fuelEff: 'L/100km', press: 'bar' },
            telemetry: {
                speedKmh: 68, stage: 'D', driveMode: 'comfort', media: { active: false },
                hudNav: { routeActive: true, guide: 'CAR_PLAY', hasLanes: true, junctionTrigger: junc, turnDistMeters: junc ? 120 : 600, show: { kind: 'turn', dir: 'RIGHT', dist: junc ? '120' : '600', unit: 'm', road: '芙蓉西路', lanes: laneRow } },
            },
            efficiency: { fuelLPer100km: 7.2 },
            cidVision: { daemonAlive: false, app: 'unknown' },
        });
        for (const prof of ['standard', 'reduced']) {
            const st = { enabled: true, hudNavMode: 'own_nav_minimap', hudLayoutProfile: prof, hudNativeLaneStyle: 'redraw', hudJunctionMode: 'auto', hudShowLanes: true, hudShowTurn: true, hudShowRoad: true };
            r.render(mkHud(false), st, 1000);
            const yNoJunc = r.layers.hud_cid_lane.rect.y;
            assert.strictEqual(yNoJunc + r.layers.hud_cid_lane.rect.h, 394, prof + ' no-junction lane bottom must be 394');
            r.render(mkHud(true), st, 1200);
            const yJunc = r.layers.hud_cid_lane.rect.y;
            assert.strictEqual(yJunc, yNoJunc, prof + ' lane bar must have 0px vertical jump when junction toggles');
            assert.strictEqual(r.layers.hud_nav.rect.h, 72, prof + ' junction strip must be 72px');
        }

        // 2. Route C: Cluster CID lane bar renders crisp vector grid when parsed lanes are valid
        const clRgba = Buffer.alloc(120 * 32 * 4, 0);
        const clModel = {
            profile: { mode: 'ice', isEv: false, vehicleType: 'ice', hasHv: false },
            units: { speed: 'km/h', temp: 'C', dist: 'km', fuelEff: 'L/100km', press: 'bar' },
            telemetry: { speedKmh: 60, stage: 'D', driveMode: 'comfort', media: { active: false }, hudNav: { routeActive: true, guide: 'CAR_PLAY', hasLanes: false, show: { kind: 'turn', dir: 'STRAIGHT', dist: '300', unit: 'm', road: 'Main' } } },
            efficiency: { fuelLPer100km: 7.0 },
            cidVision: { daemonAlive: true, app: 'amap', lane: { active: true, hash: 'vec1', w: 120, h: 32, rgba: clRgba, lanes: laneRow.lanes } },
        };
        r.render(clModel, { enabled: true, amapLaneOutput: 'cutout', cidLaneMode: 'both' }, 1400);
        assert.strictEqual(r.layers.cluster_cid_lane.visible, true);
        assert(String(r.lastClusterCidLaneKey).indexOf('grid|') === 0, 'Cluster CID lane must use crisp vector grid when lanes are valid');

        // 3. Route A: cockpit_lane_inject.js survives CarPlay 17-80ms paired clears without exhausting into gateway_fallback
        const laneInject = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_lane_inject'));
        const recov = laneInject.laneRecovery();
        let t = 1000;
        for (let cycle = 0; cycle < 5; cycle++) {
            recov.sent(t, cycle > 0);
            recov.echo(t + 6);
            recov.empty(t + 160, false); // slow setter holdMs=154ms >= 120ms resets failures
            recov.sent(t + 165, true);
            recov.echo(t + 171);
            recov.empty(t + 200, false); // paired clear 40ms later
            assert.strictEqual(recov.exhausted(), false, 'Paired CarPlay gateway clears must not exhaust into gateway_fallback (cycle ' + cycle + ')');
            t += 1000;
        }

        // 4. Local-time log naming (-v0.9.51.tar.gz), backward-compatible listArchives, archives_meta.json & Web UI
        const logsMod = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_logs'));
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-v0951-logs-'));
        try {
            const pk = logsMod.collectAndPack({
                logsDir: tmpDir, shmDir: tmpDir, diagDir: tmpDir, framesDir: tmpDir,
                tracePath: path.join(tmpDir, 'missing.jsonl'),
                clockOffsetMin: 480, version: '0.9.51', durationSec: 750,
            });
            assert.strictEqual(pk.error, null);
            assert(/^cockpit-logs-\d{8}-\d{6}-v0\.9\.51\.tar\.gz$/.test(pk.saved), 'Unexpected local-time archive name: ' + pk.saved);
            assert(pk.localTime && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(pk.localTime));
            assert.strictEqual(pk.version, 'v0.9.51');
            assert.strictEqual(pk.durationSec, 750);
            // Backward compatibility with legacy UTC archive name
            fs.writeFileSync(path.join(tmpDir, 'cockpit-logs-20261220-142615.tar.gz'), Buffer.from('legacy'));
            const listed = logsMod.listArchives(tmpDir);
            assert.strictEqual(listed.length, 2);
            const newest = listed.find(x => x.name === pk.saved);
            assert(newest && newest.localTime === pk.localTime && newest.durationSec === 750 && newest.version === 'v0.9.51');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    await test('v0.9.51 C037: non-default HUD collision guard, OEM 10s cap, clock offset, mtime prune, scrub & multi-dir fonts', async () => {
        // 1. HUD non-default geometry: all 3 T025 counterexamples maintain 0px overlap & <= 384 bottom
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const r = new OverlayRenderer({ log: { info() {}, warn() {} }, renderd: null });
        const laneRow = { lanes: [{ follows: ['STRAIGHT_ON'], others: [], hi: true }, { follows: [], others: ['RIGHT'], hi: false }], rec: 0, markers: ['SOLID', 'DASHED', 'SOLID'] };
        const stackedRow = Object.assign({}, laneRow, { next: [{ follows: ['LEFT'], others: [], hi: true }] });
        const mkModel = (opts) => ({
            profile: { mode: 'ice', isEv: false, vehicleType: 'ice', hasHv: false },
            units: { speed: 'km/h', temp: 'C', dist: 'km', fuelEff: 'L/100km', press: 'bar' },
            telemetry: {
                speedKmh: 68, stage: 'D', driveMode: 'comfort', media: { active: false },
                hudNav: {
                    routeActive: true, guide: 'CAR_PLAY', hasLanes: true,
                    junctionTrigger: !!opts.junc, turnDistMeters: opts.junc ? 120 : 600,
                    show: { kind: 'turn', dir: 'RIGHT', dist: opts.junc ? '120' : '600', unit: 'm', road: '芙蓉西路', lanes: opts.stacked ? stackedRow : laneRow },
                },
            },
            efficiency: { fuelLPer100km: 7.2 },
            cidVision: {
                daemonAlive: !!opts.junc, app: opts.junc ? 'amap' : 'unknown',
                layout: opts.layout || null,
                junction: opts.junc ? { active: true, hash: 'j1', w: 204, h: 144, rgba: Buffer.alloc(204 * 144 * 4, 255) } : null,
            },
        });
        // Counterexample 1: phone hudLane.y=240 + junction
        r.render(mkModel({ junc: true, layout: { hudLane: { x: 432, y: 240, w: 224, h: 52 } } }),
            { enabled: true, hudNavMode: 'own_nav_minimap', hudLayoutProfile: 'reduced', hudNativeLaneStyle: 'redraw', hudJunctionMode: 'auto', hudShowLanes: true, hudShowTurn: true, hudShowRoad: true }, 1000);
        const j1 = r.layers.hud_junction.rect, l1 = r.layers.hud_cid_lane.rect;
        assert(j1.y + j1.h <= l1.y - 8, 'phone hudLane.y=240 must not overlap hud_junction: j=' + JSON.stringify(j1) + ' l=' + JSON.stringify(l1));
        assert(l1.y + l1.h <= 394, 'hudLane bottom must stay <= 394');
        // Counterexample 2: hudLane.h=96 + hy=-40 + junction
        r.render(mkModel({ junc: true, layout: { hudLane: { x: 432, y: 332, w: 224, h: 96 } } }),
            { enabled: true, hudNavMode: 'own_nav_minimap', hudLayoutProfile: 'reduced', hudNativeLaneStyle: 'redraw', hudJunctionMode: 'auto', hudShowLanes: true, hudShowTurn: true, hudShowRoad: true, hudNudgeY: -40 }, 1200);
        const j2 = r.layers.hud_junction.rect, l2 = r.layers.hud_cid_lane.rect;
        assert(j2.y + j2.h <= l2.y - 8, 'hudLane.h=96 + hy=-40 must not overlap hud_junction: j=' + JSON.stringify(j2) + ' l=' + JSON.stringify(l2));
        assert(l2.y + l2.h <= 394, 'hudLane.h=96 + hy=-40 bottom must stay <= 394');
        // Counterexample 3: standard + stackedNative + hy=-40 + no junction
        r.render(mkModel({ junc: false, stacked: true }),
            { enabled: true, hudNavMode: 'own_nav_minimap', hudLayoutProfile: 'standard', hudNativeLaneStyle: 'redraw', hudJunctionMode: 'auto', hudShowLanes: true, hudShowTurn: true, hudShowRoad: true, hudNudgeY: -40 }, 1400);
        const n3 = r.layers.hud_nav.rect, l3 = r.layers.hud_cid_lane.rect;
        assert(n3.y + n3.h <= l3.y - 8, 'standard + stackedNative + hy=-40 must not overlap hud_nav: n=' + JSON.stringify(n3) + ' l=' + JSON.stringify(l3));
        assert(l3.y + l3.h <= 394, 'standard + stackedNative + hy=-40 bottom must stay <= 394');

        // 2. OEM lane 10s sliding-window cap: 1s paired stays healthy, continuous 120/154ms throttles & exhausts
        const laneInject = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_lane_inject'));
        const healthy = laneInject.laneRecovery();
        let tH = 1000;
        for (let c = 0; c < 10; c++) {
            healthy.sent(tH, c > 0);
            healthy.echo(tH + 6);
            healthy.empty(tH + 160, false);
            healthy.sent(tH + 165, true);
            healthy.echo(tH + 171);
            healthy.empty(tH + 200, false);
            tH += 1000;
        }
        assert.strictEqual(healthy.exhausted(), false, '1s paired clears (20/10s) must remain healthy');
        assert.strictEqual(healthy.stats.windowBackoffs, 0, '1s paired clears must not trigger windowBackoffs');

        const flood = laneInject.laneRecovery();
        let tF = 1000;
        let saw480 = false;
        for (let i = 0; i < 40 && !flood.exhausted(); i++) {
            flood.sent(tF, i > 0);
            flood.echo(tF + 6);
            flood.empty(tF + 130, false); // holdMs=124ms >= 120ms would previously reset failures forever
            const d = flood.delay(tF + 130);
            if (i >= 24 && d >= 350) saw480 = true;
            tF += Math.max(130, 130 + (d || 0));
        }
        assert(saw480, 'Continuous 124ms clears must hit 480ms window backoff at >=24 repairs/10s');
        assert(flood.stats.windowBackoffs > 0, 'windowBackoffs counter must increment');
        assert.strictEqual(flood.exhausted(), true, 'Continuous 124ms clears must exhaust at 32 repairs/10s instead of flooding');

        // 3. Driving-time demo nav guard in main.js source (central guard on setHudReplay & computeModel)
        const mainSrc = fs.readFileSync(path.join(APP_DIR, 'main.js'), 'utf8');
        assert(mainSrc.indexOf('function isStationaryForDemo') >= 0 && mainSrc.indexOf('isStationaryForDemo(tel)') >= 0 &&
            mainSrc.indexOf('isStationaryForDemo(telemetry) && state.hudReplayUntilMs > now') >= 0,
            'main.js must enforce stationary guard in both setHudReplay and computeModel');

        // 4. diag_recorder.js reads telemetry.localClockOffsetMin (including 0, +480, -480, null)
        const diagSrc = fs.readFileSync(path.join(APP_DIR, 'diag_recorder.js'), 'utf8');
        assert(diagSrc.indexOf('tel.localClockOffsetMin') >= 0, 'diag_recorder.js must read telemetry.localClockOffsetMin');

        // 5. cockpit_logs.js: mtime-based archive ordering/pruning + CLI secret scrubbing
        const logsMod = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_logs'));
        const scrubbedCli = logsMod.scrubText('node app.js --token=abcd1234efgh --password mySecretPass Bearer xyz987654');
        assert(scrubbedCli.indexOf('abcd1234efgh') < 0 && scrubbedCli.indexOf('mySecretPass') < 0 && scrubbedCli.indexOf('xyz987654') < 0,
            'scrubText must redact CLI --token/--password/Bearer secrets: ' + scrubbedCli);
        const mDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-mtime-prune-'));
        try {
            const olderName = 'cockpit-logs-20261220-220000-v0.9.51.tar.gz'; // lexicographically larger
            const newerName = 'cockpit-logs-20261220-142615.tar.gz';        // legacy UTC name, actually newer mtime
            fs.writeFileSync(path.join(mDir, olderName), Buffer.from('old'));
            fs.writeFileSync(path.join(mDir, newerName), Buffer.from('new'));
            const tOld = new Date('2026-12-20T14:00:00Z');
            const tNew = new Date('2026-12-20T14:26:15Z');
            fs.utimesSync(path.join(mDir, olderName), tOld, tOld);
            fs.utimesSync(path.join(mDir, newerName), tNew, tNew);
            const ordered = logsMod.listArchives(mDir);
            assert.strictEqual(ordered[0].name, newerName, 'listArchives must order by absolute mtime desc, not filename');
            assert.strictEqual(ordered[1].name, olderName);
        } finally {
            fs.rmSync(mDir, { recursive: true, force: true });
        }

        // 6. cockpit_fullview.js: prepareFonts continues past first dir when all fonts in it are skipped
        const fullviewTool = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_fullview'));
        const fontParser = require(path.join(APP_DIR, 'bmw_font'));
        const fDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-font-probe-'));
        try {
            const badDir = path.join(fDir, 'dir1_bad');
            const goodDir = path.join(fDir, 'dir2_good');
            const destDir = path.join(fDir, 'dest');
            fs.mkdirSync(badDir); fs.mkdirSync(goodDir);
            fs.writeFileSync(path.join(badDir, 'broken.ttf'), Buffer.from('not-a-ttf'));
            const latinTtf = require('zlib').inflateSync(fs.readFileSync(path.join(APP_DIR, 'latin_auto.pack')).slice(12));
            fs.writeFileSync(path.join(goodDir, 'BMWTARG.ttf'), latinTtf);
            const packFile = path.join(APP_DIR, 'cjk_gothic.pack');
            const st = fullviewTool.prepareFonts([badDir, goodDir], destDir, fontParser, packFile);
            assert.strictEqual(st.stockDir, goodDir, 'prepareFonts must continue to next dir when first dir yields 0 usable fonts');
            assert.deepStrictEqual(st.stock, ['BMWTARG.ttf'], 'prepareFonts must sync usable font from second dir');
            assert(!st.stockError, 'prepareFonts must clear stockError once a later dir succeeds');
        } finally {
            fs.rmSync(fDir, { recursive: true, force: true });
        }
    });

    await test('v0.9.51 memory: 128KiB packRect scratch, decoupled media title/footer partial upload, cr.blocked skip & cache/calib drop', async () => {
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const pixelCalls = [];
        const droppedRefs = [];
        let nextRef = 1;
        const fakeCr = {
            blocked: false,
            hostLayers: false,
            hostMask: false,
            renderState: false,
            texts: false,
            image(opts) { return 'ref_' + (nextRef++); },
            set() {},
            drop(ref) { droppedRefs.push(ref); },
            pixels(ref, rects, px) {
                pixelCalls.push({ ref, rects: rects ? rects.map(r => Object.assign({}, r)) : null, bytes: px.length });
            },
        };
        const r = new OverlayRenderer({ log: { info() {}, warn() {} }, renderd: null });
        r.cr = fakeCr;
        r.ready = true;
        r.connected = true;

        const longTitle = 'A Very Long Scrolling Song Title That Definitely Exceeds Right Widget Width 1234567890';
        const mkMedia = (elapsedSec, nowMs) => ({
            active: true, playing: true, title: longTitle, artist: 'Test Artist', album: 'Test Album',
            source: 'CarPlay', coverRev: 1, cover: null,
            totalSec: 240, elapsedSec, remainSec: 240 - elapsedSec, frac: elapsedSec / 240,
            titleSinceMs: 1000, trackSinceMs: 1000,
        });
        const mkModel = (media, page, hudCalibActive) => ({
            profile: { mode: 'ice', isEv: false, vehicleType: 'ice', hasHv: false },
            units: { speed: 'km/h', temp: 'C', dist: 'km', fuelEff: 'L/100km', press: 'bar' },
            telemetry: {
                speedKmh: 0, stage: 'P', driveMode: 'comfort',
                media: Object.assign({ page: page || 'media' }, media),
                bcPage: page || 'media',
                hudNav: { routeActive: false, guide: 'NONE', hasLanes: false, show: null },
            },
            efficiency: { fuelLPer100km: 7.2 },
            cidVision: { daemonAlive: false, app: 'unknown' },
            hudCalibActive: !!hudCalibActive,
        });
        const cfg = { enabled: true, widgetMedia: true, mediaBackdrop: true, mediaShowAlbum: false, displayTarget: 'both' };

        let fullPaintCount = 0;
        const origPaint = r._paintRightMedia.bind(r);
        r._paintRightMedia = function () {
            fullPaintCount++;
            return origPaint.apply(this, arguments);
        };

        // 1. Initial render paints right_widget once and caches both _mediaTitleBg and _mediaFooterBg
        r.render(mkModel(mkMedia(10, 1000), 'media', true), cfg, 1000);
        assert.strictEqual(fullPaintCount, 1, 'initial media render must call _paintRightMedia once');
        assert(r._mediaTitleBg && r._mediaFooterBg, 'both _mediaTitleBg and _mediaFooterBg must be cached');
        assert(r.layers.hud_calib, 'hud_calib layer must exist while active');
        pixelCalls.length = 0;

        // 2. Title scrolls AND remKey ticks +1s in renderMediaFast: must NOT call full _paintRightMedia(),
        //    must emit separate tight-cropped partial packets (each <= 128 KiB), and reuse _rectScratch <= 131072
        const mTick1 = mkMedia(11, 2800);
        assert.strictEqual(r.renderMediaFast(mTick1, cfg, 2800), true);
        assert.strictEqual(fullPaintCount, 1, '1s countdown + marquee must NOT trigger full _paintRightMedia()');
        assert(pixelCalls.length >= 2 && pixelCalls.length <= 3, 'simultaneous marquee + footer change must emit 2-3 separate partial packets (no merged 265KB box), got ' + pixelCalls.length);
        assert(pixelCalls.every(c => c.rects && c.rects.length === 1 && c.bytes <= 131072), 'each partial packet must be <= 128 KiB');
        assert(r._rectScratch && r._rectScratch.length <= 131072, '_rectScratch must stay within 128KiB cap');
        const scratchRef = r._rectScratch;

        // 3. Regular render() with 1s countdown tick also uses tight-cropped partial upload without full _paintRightMedia()
        pixelCalls.length = 0;
        r.render(mkModel(mkMedia(12, 2800), 'media', true), cfg, 2800);
        assert.strictEqual(fullPaintCount, 1, 'render() 1s footer tick must NOT trigger full _paintRightMedia()');
        assert(pixelCalls.length >= 1 && pixelCalls.length <= 2, 'render() footer-only tick must emit 1-2 tight-cropped partial packets');
        const footerTotalBytes = pixelCalls.reduce((s, c) => s + c.bytes, 0);
        assert(footerTotalBytes < 20000, 'tight-cropped footer-only update must be << 81.2KB (got ' + footerTotalBytes + 'B)');
        assert.strictEqual(r._rectScratch, scratchRef, '_rectScratch buffer must be reused without reallocation');

        // 3b. C039: remKey uses Math.floor matching formatDuration (229.75s and 229.25s share key 229; 228.9s ticks to 228)
        pixelCalls.length = 0;
        r.render(mkModel(Object.assign(mkMedia(10.25, 2800), { remainSec: 229.75 }), 'media', true), cfg, 2800);
        const k229a = r._lastMediaFooterKey;
        r.render(mkModel(Object.assign(mkMedia(10.75, 2800), { remainSec: 229.25 }), 'media', true), cfg, 2800);
        assert.strictEqual(r._lastMediaFooterKey, '229', 'remainSec=229.25 must floor to 229 matching formatDuration');
        assert.strictEqual(k229a, '229', 'remainSec=229.75 must floor to 229 matching formatDuration');
        r.render(mkModel(Object.assign(mkMedia(11.1, 2800), { remainSec: 228.9 }), 'media', true), cfg, 2800);
        assert.strictEqual(r._lastMediaFooterKey, '228', 'remainSec=228.9 must floor to 228');

        // 4. C039: cr.blocked === true skips pure marquee frame in BOTH renderMediaFast() AND regular render(),
        //    preserving pending state so the latest frame uploads immediately after drain
        pixelCalls.length = 0;
        fakeCr.blocked = true;
        const mMarqueeOnly = Object.assign(mkMedia(11.1, 3400), { remainSec: 228.9 });
        assert.strictEqual(r.renderMediaFast(mMarqueeOnly, cfg, 3400), true, 'blocked pure marquee must return true to keep timer alive');
        assert.strictEqual(pixelCalls.length, 0, 'blocked pure marquee in renderMediaFast must not push pixels');
        r.render(mkModel(mMarqueeOnly, 'media', true), cfg, 3400);
        assert.strictEqual(pixelCalls.length, 0, 'blocked pure marquee in regular render() must also skip upload');
        fakeCr.blocked = false;
        assert.strictEqual(r.renderMediaFast(mMarqueeOnly, cfg, 3400), true, 'after drain, marquee must resume immediately');
        assert.strictEqual(pixelCalls.length, 1, 'after drain, 1 partial title packet must be uploaded');

        // 5. Leaving media -> trip keeps lightweight 68KB _backdropCache while clearing _mediaTitleBg/_mediaFooterBg;
        //    switching to 'off' clears _backdropCache; ending hudCalib drops hud_calib layer
        r._backdropCache = { sig: 'fake', coverRef: null, buf: Buffer.alloc(16) };
        r.render(mkModel(mkMedia(12, 3500), 'trip', false), cfg, 3500);
        assert.ok(r._backdropCache !== null, 'switching media -> trip keeps lightweight 68KB _backdropCache warm');
        assert.strictEqual(r._mediaTitleBg, null, 'switching away from media must clear _mediaTitleBg');
        assert.strictEqual(r._mediaFooterBg, null, 'switching away from media must clear _mediaFooterBg');
        assert(!r.layers.hud_calib, 'ending hudCalibActive must drop hud_calib layer');
        assert(droppedRefs.length >= 1, 'cr.drop must be called when dropping hud_calib');
        r.render(mkModel(mkMedia(12, 3600), 'off', false), Object.assign({}, cfg, { widgetMedia: false, widgetTrip: false, widgetTpms: false }), 3600);
        assert.strictEqual(r._backdropCache, null, 'switching to off must clear _backdropCache');

        // 6. Marquee interval is 66ms (15Hz GPU) / 100ms (10Hz CPU fallback) in main.js and jpeg_decoder.js has no ES2018 object spread
        const mainSrc = fs.readFileSync(path.join(APP_DIR, 'main.js'), 'utf8');
        assert(/const\s+wantMs\s*=\s*gpuMode\s*\?\s*66\s*:\s*100/.test(mainSrc) && /mediaMarqueeTimer\s*=\s*setInterval\([\s\S]*?,\s*wantMs\)/.test(mainSrc),
            'mediaMarqueeTimer must run at 66ms (GPU) / 100ms (CPU fallback)');
        const jpegSrc = fs.readFileSync(path.join(APP_DIR, 'jpeg_decoder.js'), 'utf8');
        assert(jpegSrc.indexOf('{...defaultOpts') < 0, 'jpeg_decoder.js must use Object.assign instead of object spread');
    });

    await test('v0.9.52: rigid HUD 204x144 junction under hy=-40, 12V cranking/stale guard, OEM 15s fallback cooldown & dataro1 font probe', async () => {
        // 1. Rigid HUD 204x144 junction preserved with DEFAULT_LAYOUT (y=342), 0px lane jump, preview matches live across hy=-40/0/+80
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { DEFAULT_LAYOUT } = require(path.join(APP_DIR, 'cid_vision_client'));
        assert.strictEqual(DEFAULT_LAYOUT.hudLane.y, 342, 'DEFAULT_LAYOUT.hudLane.y must be aligned to 342');
        const visionWebSrc = fs.readFileSync(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_vision_web.js'), 'utf8');
        assert(/hudLane:\s*\{\s*x:\s*426,\s*y:\s*342,\s*w:\s*248,\s*h:\s*52\s*\}/.test(visionWebSrc), 'cockpit_vision_web.js default hudLane.y must be aligned to 342');
        const r = new OverlayRenderer({ log: { info() {}, warn() {} }, renderd: null });
        const laneRow = { lanes: [{ follows: ['STRAIGHT_ON'], others: [], hi: true }, { follows: [], others: ['RIGHT'], hi: false }], rec: 0, markers: ['SOLID', 'DASHED', 'SOLID'] };
        let syncedCarplay = null;
        const mkHudModel = (junc, isAmap, layoutTarget) => ({
            profile: { mode: 'ice', isEv: false, vehicleType: 'ice', hasHv: false },
            units: { speed: 'km/h', temp: 'C', dist: 'km', fuelEff: 'L/100km', press: 'bar' },
            telemetry: {
                speedKmh: layoutTarget ? 0 : 68, stage: layoutTarget ? 'P' : 'D', driveMode: 'comfort', media: { active: false },
                hudNav: layoutTarget ? { routeActive: false, guide: 'NONE', hasLanes: false, show: null } : {
                    routeActive: true, guide: 'CAR_PLAY', hasLanes: true,
                    junctionTrigger: junc, turnDistMeters: junc ? 100 : 600,
                    show: { kind: 'turn', dir: 'RIGHT', dist: junc ? '100' : '600', unit: 'm', road: '青敬路', lanes: laneRow },
                },
            },
            efficiency: { fuelLPer100km: 7.2 },
            layoutTarget: layoutTarget || null,
            cidVision: {
                daemonAlive: isAmap, app: isAmap ? 'amap' : 'unknown',
                layout: DEFAULT_LAYOUT,
                junction: (junc && isAmap) ? { active: true, hash: 'j1', w: 204, h: 144, rgba: Buffer.alloc(204 * 144 * 4, 255) } : null,
            },
            syncHudJunctionCrop(spec) { syncedCarplay = spec; },
        });
        for (const hy of [-40, 0, 80]) {
            const cfg = { enabled: true, hudNavMode: 'own_nav_minimap', hudLayoutProfile: 'standard', hudNativeLaneStyle: 'redraw', hudJunctionMode: 'auto', hudShowLanes: true, hudShowTurn: true, hudShowRoad: true, hudNudgeY: hy };
            r.render(mkHudModel(false, false), cfg, 1000);
            const laneNoJuncY = r.layers.hud_cid_lane.rect.y;
            r.render(mkHudModel(true, true), cfg, 1200);
            const amapRect = Object.assign({}, r.layers.hud_junction.rect);
            const laneJuncY = r.layers.hud_cid_lane.rect.y;
            r.render(mkHudModel(true, false), cfg, 1400);
            assert.strictEqual(amapRect.w, 204, 'hy=' + hy + ' Amap junction w must be 204');
            assert.strictEqual(amapRect.h, 144, 'hy=' + hy + ' Amap junction h must stay full 144 (never squished)');
            assert.strictEqual(syncedCarplay.w, 204, 'hy=' + hy + ' CarPlay junction w must match Amap 204');
            assert.strictEqual(syncedCarplay.h, 144, 'hy=' + hy + ' CarPlay junction h must match Amap 144');
            assert.strictEqual(laneJuncY, laneNoJuncY, 'hy=' + hy + ' single-row lane must have 0px vertical jump');
            if (hy === 0) assert.strictEqual(laneNoJuncY, 342, 'default hy=0 with DEFAULT_LAYOUT must place lane at y=342');
            if (hy === -40) assert.strictEqual(laneNoJuncY, 328, 'hy=-40 must place lane at y=328');
            // Parked hud_all preview empty-lane box must match live single-row lane Y
            r.render(mkHudModel(false, false, 'hud_all'), cfg, 1600);
            assert.strictEqual(r.layers.studio_2.rect.y, laneNoJuncY, 'hy=' + hy + ' parked hud_all preview lane Y must match live ' + laneNoJuncY);
            r.clearStudio();
        }

        // 2. 12V cranking sag, stale sample expiry, lock/wake boundary & real sustained low-voltage confirmation (T026)
        const { detectAnomaly } = require(path.join(APP_DIR, 'vehicle_profile'));
        const st12 = { _bootAtMs: 0, _engineStartAtMs: 0, _prevRpmRunning: false, _v12LowSince: 0, _v12FirstLowAt: 0, _v12LastSampleAt: 0, _v12LowSamples: 0, _soc12LowSince: 0 };
        // Cold boot + cranking sag at t=1000..15000 (cached 10.5V) -> suppressed
        assert.strictEqual(detectAnomaly({ rpm: 280, v12: 10.5, v12AtMs: 1000 }, unitsMod.METRIC_PRESET, st12, 1000, {}), null);
        assert.strictEqual(detectAnomaly({ rpm: 850, v12: 10.5, v12AtMs: 1000 }, unitsMod.METRIC_PRESET, st12, 2000, {}), null);
        assert.strictEqual(detectAnomaly({ rpm: 850, v12: 10.5, v12AtMs: 1000 }, unitsMod.METRIC_PRESET, st12, 15000, {}), null);
        // After 30s grace (validAfterMs=32000): sample at 32s & 42s (actual sample span = 10s < 15s) -> at 47s still NO alert!
        assert.strictEqual(detectAnomaly({ rpm: 850, v12: 10.5, v12AtMs: 32000 }, unitsMod.METRIC_PRESET, st12, 32000, {}), null);
        assert.strictEqual(detectAnomaly({ rpm: 850, v12: 10.5, v12AtMs: 42000 }, unitsMod.METRIC_PRESET, st12, 42000, {}), null);
        assert.strictEqual(detectAnomaly({ rpm: 850, v12: 10.5, v12AtMs: 42000 }, unitsMod.METRIC_PRESET, st12, 47000, {}), null, 'sample span 10s < 15s must not alert at 47s via wall clock');
        // Stale sample at 180s (> 65s old) -> expired, NO alert
        assert.strictEqual(detectAnomaly({ rpm: 850, v12: 10.5, v12AtMs: 42000 }, unitsMod.METRIC_PRESET, st12, 180000, {}), null, 'stale 42s sample must expire at 180s');
        // Lock at 181s, wake at 182s -> pre-sleep 42s sample at 215s must be rejected; first post-wake at 230s must NOT alert
        assert.strictEqual(detectAnomaly({ carLocked: true, rpm: 0, v12: 10.5, v12AtMs: 42000 }, unitsMod.METRIC_PRESET, st12, 181000, {}), null);
        assert.strictEqual(detectAnomaly({ rpm: 850, v12: 10.5, v12AtMs: 42000 }, unitsMod.METRIC_PRESET, st12, 182000, {}), null);
        assert.strictEqual(detectAnomaly({ rpm: 850, v12: 10.5, v12AtMs: 42000 }, unitsMod.METRIC_PRESET, st12, 215000, {}), null, 'pre-sleep cached sample must be rejected after wake');
        assert.strictEqual(detectAnomaly({ rpm: 850, v12: 10.5, v12AtMs: 230000 }, unitsMod.METRIC_PRESET, st12, 230000, {}), null, 'first post-wake sample alone must not alert');
        // Second monotonic post-wake sample at 250s (span = 20s >= 15s, fresh) -> triggers critical red alert
        const alert12 = detectAnomaly({ rpm: 850, v12: 11.4, v12AtMs: 250000 }, unitsMod.METRIC_PRESET, st12, 250000, {});
        assert(alert12 && alert12.id === 'v12' && alert12.severity === 'red', '2 monotonic post-wake samples spanning >= 15s must trigger 12V alert');
        // Comm loss > 65s (t=320000 with old 250s sample) -> expires and clears
        assert.strictEqual(detectAnomaly({ rpm: 850, v12: 11.4, v12AtMs: 250000 }, unitsMod.METRIC_PRESET, st12, 320000, {}), null, 'expired sample after comm loss must clear alert');
        // Recovery to normal voltage clears immediately
        assert.strictEqual(detectAnomaly({ rpm: 850, v12: 13.8, v12AtMs: 325000 }, unitsMod.METRIC_PRESET, st12, 325000, {}), null);

        // 2b. main.js initializes mainVisible from ui.isVisible('MAIN') and normalizes obsolete posTarget
        const mainSrcCheck = fs.readFileSync(path.join(APP_DIR, 'main.js'), 'utf8');
        assert(/let mainVisible = Boolean\(ui && typeof ui\.isVisible === 'function' && ui\.isVisible\('MAIN'\)\)/.test(mainSrcCheck), 'mainVisible must initialize from ui.isVisible(MAIN)');
        assert(/ensureValidPosTarget\(\)/.test(mainSrcCheck), 'main.js must normalize obsolete posTarget on startup & profile load');

        // 3. OEM lane gateway_fallback holds cutoutOnly for 15s across transient laneEpoch bumps
        const laneInject = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_lane_inject'));
        const lState = { epoch: 1, screenSeq: 1, injected: true, lastKey: 'k1', uid: 1, cutoutOnly: false };
        const ctrl1 = { active: true, needLane: true, laneOutputMode: 'oem', laneEpoch: 1, screenSeq: 1 };
        const vst1 = { grabberAlive: true, app: 'amap', laneEpoch: 1, screenSeq: 1, frames: 10, lane: { active: true, lanes: [{ follows: ['STRAIGHT_ON'], others: [], hi: true }] } };
        const dExhaust = laneInject.decideLaneAction(lState, ctrl1, vst1, false, { now: 10000, wireKey: 'k1', exhausted: true });
        assert.strictEqual(dExhaust.action, 'clear');
        assert.strictEqual(lState.cutoutOnly, true);
        // Epoch bumps 3s later -> still held in cutoutOnly
        const ctrl2 = Object.assign({}, ctrl1, { laneEpoch: 2 });
        const vst2 = Object.assign({}, vst1, { laneEpoch: 2, frames: 11 });
        laneInject.decideLaneAction(lState, ctrl2, vst2, false, { now: 13000, wireKey: 'k1' });
        assert.strictEqual(lState.cutoutOnly, true, 'cutoutOnly must hold during 15s cooldown');
        // After 15s cooldown expires -> clears cutoutOnly and begins re-acquisition
        laneInject.decideLaneAction(lState, ctrl2, Object.assign({}, vst2, { frames: 12 }), false, { now: 26000, wireKey: 'k1' });
        assert.strictEqual(lState.cutoutOnly, false, 'cutoutOnly must clear after 15s cooldown');

        // 4. Stock font candidate dirs include dataro1 / data / hddata & carplay_procs reads only PID+comm (zero cmdline)
        const fontSrc = fs.readFileSync(path.join(APP_DIR, 'bmw_font.js'), 'utf8');
        const fvSrc = fs.readFileSync(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_fullview.js'), 'utf8');
        for (const p of ['/mnt/dataro/dataro1/hmi/common/font', '/mnt/dataro/data/hmi/common/font', '/mnt/dataro/hddata/hmi/common/font']) {
            assert(fontSrc.indexOf(p) >= 0, 'bmw_font.js missing ' + p);
            assert(fvSrc.indexOf(p) >= 0, 'cockpit_fullview.js missing ' + p);
        }
        const logsSrc = fs.readFileSync(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_logs.js'), 'utf8');
        const procLine = logsSrc.split('\n').find(l => l.indexOf("'carplay_procs:") >= 0) || '';
        assert(procLine.indexOf('read -r comm') >= 0, 'carplay_procs must use POSIX shell read builtin');
        assert(procLine.indexOf('cmdline') < 0 && procLine.indexOf('$(cat') < 0, 'carplay_procs must not read /cmdline or fork cat');
    });

    await test('v0.9.53: combo UTURN+STRAIGHT/LEFT lane arrows, Hangul embolden, Amap GuidanceEventList laneRange & log Web UI', async () => {
        // 1. Combo lane arrows: STRAIGHT_ON + UTURN_LEFT and LEFT + UTURN_LEFT draw distinct upper & lower branch pixels
        const { drawLaneRow } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const { Canvas } = require(path.join(KIT_RT, 'canvas'));
        for (const dirs of [
            { follows: ['UTURN_LEFT'], others: ['STRAIGHT_ON'], hi: true },
            { follows: ['UTURN_RIGHT'], others: ['STRAIGHT_ON'], hi: true },
            { follows: ['LEFT'], others: ['UTURN_LEFT'], hi: true },
            { follows: ['RIGHT'], others: ['UTURN_RIGHT'], hi: true },
        ]) {
            const cv = new Canvas(80, 72);
            drawLaneRow(cv, { lanes: [dirs], markers: ['SOLID', 'SOLID'] }, 40, 36, [255, 255, 255, 255], [140, 155, 175, 130], [56, 199, 255, 255], { h: 52, cellMaxW: 44 });
            // Upper tip zone (y=10..24) must have lit pixels from straight/turn branch (not buried by U-turn)
            let upperLit = 0, lowerLit = 0;
            for (let y = 10; y <= 24; y++) {
                for (let x = 18; x <= 62; x++) {
                    if (cv.d[(y * cv.w + x) * 4 + 3] >= 120) upperLit++;
                }
            }
            for (let y = 36; y <= 58; y++) {
                for (let x = 18; x <= 62; x++) {
                    if (cv.d[(y * cv.w + x) * 4 + 3] >= 120) lowerLit++;
                }
            }
            assert(upperLit >= 15, JSON.stringify(dirs) + ' upper straight/turn arrow must be clearly visible (upperLit=' + upperLit + ')');
            assert(lowerLit >= 20, JSON.stringify(dirs) + ' lower U-turn branch must be clearly visible (lowerLit=' + lowerLit + ')');
        }
        // C041: HUD fade-out must scale non-recommended combo branch smoothly (never clamp alpha up to 185 at alpha=0.10/0.03)
        for (const fadeCase of [
            { alpha: 0.10, h: 44, cellMaxW: 38, maxExpected: 100 },
            { alpha: 0.03, h: 44, cellMaxW: 38, maxExpected: 36 },
            { alpha: 0.10, h: 28, cellMaxW: 30, isBack: true, maxExpected: 100 },
            { alpha: 0.03, h: 28, cellMaxW: 30, isBack: true, maxExpected: 36 },
        ]) {
            const fcv = new Canvas(80, 72);
            drawLaneRow(fcv, { lanes: [{ follows: ['STRAIGHT_ON'], others: ['UTURN_LEFT'], hi: true }], markers: ['SOLID', 'SOLID'] },
                40, 36, [255, 255, 255, 255], [140, 155, 175, 130], [56, 199, 255, 255],
                { h: fadeCase.h, cellMaxW: fadeCase.cellMaxW, alpha: fadeCase.alpha, isBack: Boolean(fadeCase.isBack), underlineAlpha: 0 });
            let maxA = 0;
            for (let i = 3; i < fcv.d.length; i += 4) if (fcv.d[i] > maxA) maxA = fcv.d[i];
            assert(maxA <= fadeCase.maxExpected, 'fade alpha=' + fadeCase.alpha + ' must stay smooth (maxA=' + maxA + ')');
        }

        // 2. Hangul fallback applies weight compensation (0.026 regular / 0.042 bold) without altering CJK/Latin
        const bfSrc = fs.readFileSync(path.join(APP_DIR, 'bmw_font.js'), 'utf8');
        assert(bfSrc.indexOf("tag === 'hangul' ? (isBold ? 0.042 : 0.026)") >= 0, 'bmw_font.js must boost Hangul fallback weight');

        // 3. Amap GuidanceEventList laneRange fallback + C041 strict reliability/epoch/source/timestamp guards
        const navMod = require(path.join(APP_DIR, 'nav_tracker'));
        const rangeOf = navMod.laneRange;
        // 3a. decodeEvent preserves rawMeters even when formattedDistance has only rawDistance (no display text)
        const rawOnlyEv = navMod.decodeEvent({ intersection: { direction: 'LEFT', formattedDistance: { rawDistance: 420 } } });
        assert(rawOnlyEv && rawOnlyEv.rawMeters === 420, 'decodeEvent must preserve formattedDistance.rawDistance');
        const ntAmap = new navMod.NavTracker();
        ntAmap.feedField('carplay', 'projectedGuidanceActive', true, 500);
        ntAmap.feedEvents({ viewContent: [{ eventsInView: [{ intersection: { direction: 'LEFT', formattedDistance: { rawDistance: 720 } } }] }] }, 1000);
        ntAmap.feedField('carplay', 'waypoints', [{ formattedDistance: { rawDistance: 6200 } }], 1000);
        assert.strictEqual(ntAmap.snapshot(1200, 1200).laneRange, null, 'first GuidanceEventList sample initializes baseline only');
        ntAmap.feedEvents({ viewContent: [{ eventsInView: [{ intersection: { direction: 'LEFT', formattedDistance: { rawDistance: 700 } } }] }] }, 2100);
        ntAmap.feedField('carplay', 'waypoints', [{ formattedDistance: { rawDistance: 6180 } }], 2100);
        assert.deepStrictEqual(ntAmap.snapshot(2300, 2300).laneRange, { epoch: 2, total: 6180, span: 700 }, 'rawDistance-only GuidanceEventList + waypoints must confirm laneRange');
        assert.strictEqual(ntAmap.snapshot(6000, 6000).laneRange, null, 'stale GuidanceEventList sample (>3.5s) must return null');
        // 3b. unreliable=true must be rejected
        const ntUnrel = new navMod.NavTracker();
        ntUnrel.feedField('carplay', 'projectedGuidanceActive', true, 500);
        ntUnrel.feedEvents({ viewContent: [{ eventsInView: [{ intersection: { direction: 'LEFT', unreliable: true, formattedDistance: { rawDistance: 500 } } }] }] }, 1000);
        ntUnrel.feedField('carplay', 'waypoints', [{ formattedDistance: { rawDistance: 5000 } }], 1000);
        ntUnrel.snapshot(1100, 1100);
        ntUnrel.feedEvents({ viewContent: [{ eventsInView: [{ intersection: { direction: 'LEFT', unreliable: true, formattedDistance: { rawDistance: 480 } } }] }] }, 2000);
        ntUnrel.feedField('carplay', 'waypoints', [{ formattedDistance: { rawDistance: 4980 } }], 2000);
        assert.strictEqual(ntUnrel.snapshot(2100, 2100).laneRange, null, 'unreliable=true events must not confirm laneRange');
        // 3c. nextDestinationInfo alone (stopover) must never act as final total distance
        const ntStop = new navMod.NavTracker();
        ntStop.feedField('carplay', 'projectedGuidanceActive', true, 500);
        ntStop.feedEvents({ viewContent: [{ eventsInView: [{ intersection: { direction: 'RIGHT', formattedDistance: { rawDistance: 400 } } }] }] }, 1000);
        ntStop.feedField('guidance', 'nextDestinationInfo', { formattedDistance: { distance: '4000', unit: 'METER' } }, 1000);
        ntStop.snapshot(1100, 1100);
        ntStop.feedEvents({ viewContent: [{ eventsInView: [{ intersection: { direction: 'RIGHT', formattedDistance: { rawDistance: 380 } } }] }] }, 2000);
        ntStop.feedField('guidance', 'nextDestinationInfo', { formattedDistance: { distance: '3980', unit: 'METER' } }, 2000);
        assert.strictEqual(ntStop.snapshot(2100, 2100).laneRange, null, 'nextDestinationInfo alone must never supply total distance');
        // 3d. Reversed turnAt and source switch (events -> nextInt) must not confirm
        const revTracker = {
            laneEpoch: 6, turnEpoch: 6, nextIntEpoch: 6,
            nextInt: null, nextIntAt: -Infinity,
            turn: { rawMeters: 720, unreliable: false }, turnAt: 2000,
            rawFinal: { at: 2000, epoch: 6, total: 6200 }, finalDest: null,
        };
        assert.strictEqual(rangeOf(revTracker, 2100, true), null);
        revTracker.turn = { rawMeters: 700, unreliable: false }; revTracker.turnAt = 1900; // backwards turnAt
        revTracker.rawFinal = { at: 3000, epoch: 6, total: 6180 };
        assert.strictEqual(rangeOf(revTracker, 3100, true), null, 'backwards turnAt must be rejected');
        revTracker.nextInt = { rawMeters: 680, unreliable: false }; revTracker.nextIntAt = 3500; // switch source to nextInt
        revTracker.rawFinal = { at: 3500, epoch: 6, total: 6160 };
        assert.strictEqual(rangeOf(revTracker, 3600, true), null, 'switching source from events to nextInt must re-confirm');
        // 3e. C041 round-2: passiveManeuver promotion & turnDistMeters work identically with rawDistance-only events + 300m boundary
        const ntPromo = new navMod.NavTracker();
        ntPromo.feedField('carplay', 'projectedGuidanceActive', true, 500);
        ntPromo.feedEvents({ viewContent: [{ eventsInView: [
            { passiveManeuver: { formattedDistance: { rawDistance: 40 } } },
            { intersection: { direction: 'LEFT', formattedDistance: { rawDistance: 80 } } },
        ] }] }, 1000);
        ntPromo.feedField('carplay', 'waypoints', [{ formattedDistance: { rawDistance: 6200 } }], 1000);
        ntPromo.snapshot(1100, 1100);
        ntPromo.feedEvents({ viewContent: [{ eventsInView: [
            { passiveManeuver: { formattedDistance: { rawDistance: 30 } } },
            { intersection: { direction: 'LEFT', formattedDistance: { rawDistance: 70 } } },
        ] }] }, 2000);
        ntPromo.feedField('carplay', 'waypoints', [{ formattedDistance: { rawDistance: 6190 } }], 2000);
        const promoSnap = ntPromo.snapshot(2100, 2100);
        assert.strictEqual(promoSnap.show && promoSnap.show.dir, 'LEFT', 'rawDistance-only near LEFT must promote over passiveManeuver');
        assert.strictEqual(promoSnap.turnDistMeters, 70, 'turnDistMeters must fall back to rawMeters when display text is absent');
        assert.deepStrictEqual(promoSnap.laneRange, { epoch: 2, total: 6190, span: 70 }, 'promoted rawDistance-only LEFT must supply span=70');
        // 300m boundary & unreliable filter in decodeEvents
        const ev300 = navMod.decodeEvents({ viewContent: [{ eventsInView: [
            { passiveManeuver: { formattedDistance: { rawDistance: 50 } } },
            { intersection: { direction: 'LEFT', formattedDistance: { rawDistance: 300 } } },
        ] }] });
        assert.strictEqual(ev300.events[0].dir, 'LEFT', '300m rawDistance must promote');
        const ev301 = navMod.decodeEvents({ viewContent: [{ eventsInView: [
            { passiveManeuver: { formattedDistance: { rawDistance: 50 } } },
            { intersection: { direction: 'LEFT', formattedDistance: { rawDistance: 301 } } },
        ] }] });
        assert.strictEqual(ev301.events[0].dir, 'STRAIGHT_ON', '301m rawDistance must keep passiveManeuver');
        const evUnrel = navMod.decodeEvents({ viewContent: [{ eventsInView: [
            { passiveManeuver: { formattedDistance: { rawDistance: 50 } } },
            { intersection: { direction: 'LEFT', unreliable: true, formattedDistance: { rawDistance: 70 } } },
        ] }] });
        assert.strictEqual(evUnrel.events[0].dir, 'STRAIGHT_ON', 'unreliable rawDistance must not promote over passiveManeuver');
        // 3f. C041 round-2: multi-waypoint finalDest reads last item only (never inherits intermediate stopover) & rawFinal tracks field source
        const ntMultiWp = new navMod.NavTracker();
        ntMultiWp.feedField('carplay', 'projectedGuidanceActive', true, 500);
        ntMultiWp.feedEvents({ viewContent: [{ eventsInView: [{ intersection: { direction: 'LEFT', formattedDistance: { rawDistance: 720 } } }] }] }, 1000);
        ntMultiWp.feedField('carplay', 'waypoints', [{ formattedDistance: { distance: '6200', unit: 'METER' } }, { travelTime: 600 }], 1000);
        ntMultiWp.snapshot(1100, 1100);
        ntMultiWp.feedEvents({ viewContent: [{ eventsInView: [{ intersection: { direction: 'LEFT', formattedDistance: { rawDistance: 700 } } }] }] }, 2000);
        ntMultiWp.feedField('carplay', 'waypoints', [{ formattedDistance: { distance: '6180', unit: 'METER' } }, { formattedDistance: { rawDistance: 0 } }], 2000);
        assert.strictEqual(ntMultiWp.snapshot(2100, 2100).laneRange, null, 'missing/zero final waypoint distance must NOT inherit intermediate waypoint distance');
        // Switching rawFinal from waypoints to finalDestinationInfo must re-confirm
        const ntSrcSw = new navMod.NavTracker();
        ntSrcSw.feedField('carplay', 'projectedGuidanceActive', true, 500);
        ntSrcSw.feedEvents({ viewContent: [{ eventsInView: [{ intersection: { direction: 'LEFT', formattedDistance: { rawDistance: 720 } } }] }] }, 1000);
        ntSrcSw.feedField('carplay', 'waypoints', [{ formattedDistance: { rawDistance: 6200 } }], 1000);
        ntSrcSw.snapshot(1100, 1100);
        ntSrcSw.feedEvents({ viewContent: [{ eventsInView: [{ intersection: { direction: 'LEFT', formattedDistance: { rawDistance: 700 } } }] }] }, 2000);
        ntSrcSw.feedField('guidance', 'finalDestinationInfo', { formattedDistance: { rawDistance: 6180 } }, 2000);
        assert.strictEqual(ntSrcSw.snapshot(2100, 2100).laneRange, null, 'switching rawFinal from waypoints to finalDestinationInfo must re-confirm');
        ntSrcSw.feedEvents({ viewContent: [{ eventsInView: [{ intersection: { direction: 'LEFT', formattedDistance: { rawDistance: 680 } } }] }] }, 3000);
        ntSrcSw.feedField('guidance', 'finalDestinationInfo', { formattedDistance: { rawDistance: 6160 } }, 3000);
        assert.deepStrictEqual(ntSrcSw.snapshot(3100, 3100).laneRange, { epoch: 2, total: 6160, span: 680 }, 'second consecutive finalDestinationInfo frame confirms');

        // 4. main.js graphical diagnostics uses hub.uds.stats, unified syncDiagDemand, cached lastModel, tempUnit F & real formatSpeed .value
        const unitsMod53 = require(path.join(APP_DIR, 'units'));
        const fmtSpdRow = (kmh, u) => (typeof kmh === 'number' && isFinite(kmh))
            ? (function () { const s = unitsMod53.formatSpeed(kmh, u); return s.value + ' ' + s.unit; })() : '--';
        assert.strictEqual(fmtSpdRow(0, unitsMod53.METRIC_PRESET), '0 km/h');
        assert.strictEqual(fmtSpdRow(100, unitsMod53.METRIC_PRESET), '100 km/h');
        assert.strictEqual(fmtSpdRow(100, unitsMod53.US_PRESET), '62 mph');
        assert.strictEqual(fmtSpdRow(null, unitsMod53.METRIC_PRESET), '--');
        const mainSrc53 = fs.readFileSync(path.join(APP_DIR, 'main.js'), 'utf8');
        assert(mainSrc53.indexOf('hub.diagStats') < 0, 'main.js must not call nonexistent hub.diagStats()');
        assert(mainSrc53.indexOf('s.value + \' \' + s.unit') >= 0 && mainSrc53.indexOf('s.text + \' \' + s.unit') < 0,
            'main.js sensors() must read formatSpeed().value, never .text');
        assert(mainSrc53.indexOf('state.syncDiagDemand()') >= 0 && mainSrc53.indexOf('runtime.lastModel || computeModel') >= 0,
            'main.js must unify diagVisible demand and reuse cached lastModel in sensors()');
        assert(mainSrc53.indexOf("fT(it.tempC)") >= 0, 'main.js sensors() tire temp must follow unit system via fT()');

        // 5. cockpit_logs.js Web UI + hardened probePmgSchemaIds (object version + numeric inst whitelist + cache) + formatUnitList
        const logsMod = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_logs'));
        const http = require('http');
        const lDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-v0953-web-'));
        try {
            fs.writeFileSync(path.join(lDir, 'cockpit-logs-20261221-235830-v0.9.53.tar.gz'), Buffer.alloc(4096, 1));
            const mockIfaces = path.join(lDir, 'ifaces.json');
            fs.writeFileSync(mockIfaces, JSON.stringify({
                instanceIDs: { 'de.bmw.infotainment.navigation.projectedmodeguiding.ProjectedModeGuiding': { Main_Instance: 128, secretKey: 'LEAK_TOKEN' } },
                interfaces: {
                    'de.bmw.infotainment.navigation.projectedmodeguiding.ProjectedModeGuiding': {
                        name: 'ArbitraryName', serviceId: 64309, version: { major: 1, minor: 1 },
                        fields: { currentLaneGuiding: { getter: { id: 7 }, setter: { id: 8 }, notifier: { id: 32772 } } },
                    },
                },
            }));
            const schemaOut = logsMod.probePmgSchemaIds(mockIfaces);
            assert(schemaOut.indexOf('ProjectedModeGuiding svc=64309 ver=1.1 inst=[128] clg(g=7,s=8,n=32772)') >= 0, 'probePmgSchemaIds output: ' + schemaOut);
            assert(schemaOut.indexOf('[object Object]') < 0 && schemaOut.indexOf('LEAK_TOKEN') < 0, 'probePmgSchemaIds must format version and filter non-numeric instances');
            assert.strictEqual(logsMod.formatUnitProbeResult({ status: 1, stderr: 'probe error --cookie=FAKE_COOKIE', stdout: '' }), '[systemctl 1]');
            assert.strictEqual(logsMod.formatUnitProbeResult({ error: { code: 'ENOENT' }, status: null, stderr: 'nope FAKE_TEXT', stdout: '' }), '[systemctl ENOENT]');
            assert.strictEqual(logsMod.formatUnitProbeResult({ error: { code: 'ETIMEDOUT' }, status: null, stderr: 'timeout FAKE_TEXT', stdout: '' }), '[systemctl ETIMEDOUT]');
            assert.strictEqual(logsMod.formatUnitProbeResult({ status: 1, stderr: 'probe error\nMore details FAKE_TEXT\n', stdout: '' }), '[systemctl 1]', 'multi-line LF stderr must not leak');
            assert.strictEqual(logsMod.formatUnitProbeResult({ status: 1, stderr: 'probe error\r\nFAKE_TEXT\r\n', stdout: '' }), '[systemctl 1]', 'multi-line CRLF stderr must not leak');
            const unitOut = logsMod.formatUnitProbeResult({
                status: 0,
                stdout: 'carplay.service loaded active running Apple CarPlay --cookie=FAKE_COOKIE\r\nnav.service loaded active running Nav service\nstray line FAKE_TEXT\n',
                stderr: 'ignored stderr\nFAKE_TEXT',
            });
            assert.strictEqual(unitOut, 'carplay.service loaded active running\nnav.service loaded active running', 'formatUnitProbeResult must keep only valid 4-column .service rows');

            const srv = logsMod.createLogExportServer({ logsDir: lDir, shmDir: lDir, host: '127.0.0.1', listenHost: '127.0.0.1', port: 0, manageFirewall: false });
            const info = await new Promise((resolve, reject) => srv.start((e, i) => e ? reject(e) : resolve(i)));
            try {
                const body = await new Promise((resolve, reject) => {
                    http.get(info.url, (res) => {
                        let b = ''; res.on('data', c => b += c); res.on('end', () => resolve(b));
                    }).on('error', reject);
                });
                assert(body.indexOf('class="dl"') >= 0 && body.indexOf('>下载</a>') >= 0, 'Web UI must render explicit Download button');
                assert(body.indexOf('清理目标') >= 0 && body.indexOf('最近一次车机导出后约 15 分钟') >= 0, 'Web UI must display accurate cleanup target and 15-min export timer wording');
            } finally {
                srv.stop();
            }
        } finally {
            fs.rmSync(lDir, { recursive: true, force: true });
        }
    });

    await test('v0.10.1: Amap cruise nextInt stability, dual-phone call self-heal, AA media title/album, enlarged lane bar, Donate & NOTICE', async () => {
        // 1. Amap cruise mode: 3s nextIntersection + 1s empty GuidanceEventList phase-mismatch must NOT flicker (13/13 alive)
        const navMod = require(path.join(APP_DIR, 'nav_tracker'));
        const ntCruise = new navMod.NavTracker();
        ntCruise.feedField('carplay', 'projectedGuidanceActive', true, 1000);
        let cruiseVis = '';
        for (let t = 1000; t <= 13000; t += 1000) {
            if ((t - 1000) % 3000 === 0) {
                ntCruise.feedField('guidance', 'nextIntersection', {
                    intersection: { elements: [{ text: '路口' }] },
                    distance: { distance: '700', unit: 'METER', rawDistance: 1 },
                }, t);
                // Empty conclusiveDart must NOT refresh dartAt
                ntCruise.feedField('guidance', 'conclusiveDart', null, t);
            }
            ntCruise.feedEvents({ GuidanceEventListError: 'NO_ERROR', viewContent: [{ eventsInView: [] }] }, t + 100);
            const snap = ntCruise.snapshot(t + 150, t + 150);
            cruiseVis += (snap.show && snap.show.src === 'next_int') ? '1' : '0';
            // 700m with rawDistance=1 sentinel in nextIntersection must stay 700m, NOT 1m or junctionTrigger=true!
            assert.strictEqual(snap.turnDistMeters, 700, 'nextIntersection rawDistance=1 with 700m text must keep 700m');
            assert.strictEqual(snap.junctionTrigger, false, '700m turn with rawDistance=1 must NOT trigger junction');
        }
        assert.strictEqual(cruiseVis, '1111111111111', '3s nextInt + 1s empty polls must stay continuously visible (no 110110 blink)');
        // Once nextIntersection stops updating (>6s stale), empty poll clears it even if empty conclusiveDart was sent
        ntCruise.feedField('guidance', 'conclusiveDart', null, 19500);
        ntCruise.feedEvents({ GuidanceEventListError: 'NO_ERROR', viewContent: [{ eventsInView: [] }] }, 20000);
        assert.strictEqual(ntCruise.snapshot(20100, 20100).show, null, 'stale nextIntersection (>6s) must clear on empty poll even after null dart');
        // Confirmed final arrival (0m/0s for >=8s) suppresses frozen repeated nextIntersection, and new intersection unlocks
        const ntArr = new navMod.NavTracker();
        ntArr.feedField('carplay', 'projectedGuidanceActive', true, 1000);
        ntArr.feedField('phone', 'waypoints', [{ travelTime: 0, formattedDistance: { rawDistance: 0 }, estimatedArrivalTime: { hour: 12, minute: 0 } }], 1000);
        for (let t = 1000; t <= 13000; t += 3000) {
            ntArr.feedField('guidance', 'nextIntersection', {
                intersection: { elements: [{ text: 'Old St' }] },
                distance: { distance: '700', unit: 'METER', rawDistance: 700 },
            }, t);
        }
        assert.strictEqual(ntArr.snapshot(13100, 13100).show, null, 'confirmed 0m/0s arrival (>=8s) must suppress frozen repeated nextIntersection');
        ntArr.feedField('guidance', 'nextIntersection', {
            intersection: { elements: [{ text: 'New Ave' }] },
            distance: { distance: '400', unit: 'METER', rawDistance: 400 },
        }, 13500);
        const snapUnlock = ntArr.snapshot(13600, 13600);
        assert(snapUnlock.show && snapUnlock.show.road === 'New Ave', 'genuinely new nextIntersection must unlock arrival suppression');
        // T031: All 3 empty-finalDestinationInfo orderings in cruise mode (none / 1ms before / 1ms after / 0m-no-ETA) stay 1111111111111
        for (const mode of ['before', 'after', 'zero_no_eta']) {
            const ntOrd = new navMod.NavTracker();
            ntOrd.feedField('carplay', 'projectedGuidanceActive', true, 1000);
            let vis = '';
            for (let t = 1000; t <= 13000; t += 1000) {
                if ((t - 1000) % 3000 === 0) {
                    if (mode === 'before') ntOrd.feedField('guidance', 'finalDestinationInfo', {}, t - 1);
                    ntOrd.feedField('guidance', 'nextIntersection', {
                        intersection: { elements: [{ text: '路口' }] },
                        distance: { distance: '700', unit: 'METER', rawDistance: 700 },
                    }, t);
                    if (mode === 'after') ntOrd.feedField('guidance', 'finalDestinationInfo', {}, t + 1);
                    if (mode === 'zero_no_eta') ntOrd.feedField('guidance', 'finalDestinationInfo', { travelTime: 0, distanceToDestination: { rawDistance: 0 } }, t + 1);
                }
                ntOrd.feedEvents({ GuidanceEventListError: 'NO_ERROR', viewContent: [{ eventsInView: [] }] }, t + 100);
                vis += (ntOrd.snapshot(t + 150, t + 150).show ? '1' : '0');
            }
            assert.strictEqual(vis, '1111111111111', 'cruise mode with empty finalDestinationInfo (' + mode + ') must stay visible');
        }
        // T031: nextDestinationInfo (intermediate waypoint) reaching 0m/0s must NOT suppress nextIntersection
        const ntMid = new navMod.NavTracker();
        ntMid.feedField('carplay', 'projectedGuidanceActive', true, 1000);
        ntMid.feedField('guidance', 'nextDestinationInfo', { travelTime: 0, distanceToDestination: { rawDistance: 0 }, estimatedArrivalTime: { hour: 13, minute: 0 } }, 1000);
        for (let t = 1000; t <= 13000; t += 3000) {
            ntMid.feedField('guidance', 'nextIntersection', {
                intersection: { elements: [{ text: 'Mid St' }] },
                distance: { distance: '300', unit: 'METER', rawDistance: 300 },
            }, t);
        }
        assert(ntMid.snapshot(13100, 13100).show && ntMid.snapshot(13100, 13100).show.road === 'Mid St', 'intermediate nextDestinationInfo zeroing must NOT suppress nextIntersection');
        // T031: Confirmed arrival with NO prior old intersection must NOT lock '*' and swallow the first new intersection
        const ntNoOld = new navMod.NavTracker();
        ntNoOld.feedField('carplay', 'projectedGuidanceActive', true, 1000);
        ntNoOld.feedField('phone', 'waypoints', [{ travelTime: 0, formattedDistance: { rawDistance: 0 }, estimatedArrivalTime: { hour: 13, minute: 0 } }], 1000);
        assert.strictEqual(ntNoOld.snapshot(9300, 9300).show, null);
        ntNoOld.feedField('guidance', 'nextIntersection', {
            intersection: { elements: [{ text: 'First New St' }] },
            distance: { distance: '500', unit: 'METER', rawDistance: 500 },
        }, 10000);
        assert(ntNoOld.snapshot(10100, 10100).show && ntNoOld.snapshot(10100, 10100).show.road === 'First New St', 'first new intersection after empty-arrival must display');
        // rawDistance=1 sentinel with formatted >=50m on GuidanceEventList + nextIntersection simultaneously
        const sentEv = navMod.decodeEvent({ intersection: { direction: 'LEFT', formattedDistance: { distance: '700', unit: 'METER', rawDistance: 1 } } });
        assert.strictEqual(sentEv.rawMeters, null, 'rawDistance=1 with 700m text must be discarded as sentinel');

        // 2. Enlarged default cluster CID lane bar (312x72 at y=546), GEAR_WIN clamp & FullView host throttle/sleep
        const ovMod = require(path.join(APP_DIR, 'overlay_renderer'));
        assert.deepStrictEqual(ovMod.CLUSTER_CID_LANE_BASE, { x: 804, y: 546, w: 312, h: 72 }, 'CLUSTER_CID_LANE_BASE must be enlarged to 312x72');
        let hostCalls = 0;
        class FakeCrHost extends EventEmitter {
            constructor() { super(); this.targets = 'map:1088x480,panel:1920x720'; this.hostLayers = true; this.hostMask = true; }
            connect() {}
            host() { hostCalls++; }
            unhost() {}
            close() {}
        }
        const ovHost = new ovMod.OverlayRenderer({ ClusterRender: FakeCrHost, log: { info() {}, warn() {} }, isBench: true });
        ovHost.connect();
        ovHost.cr.emit('ready');
        ovHost.wazeShowing = true;
        ovHost.hostingState = '';
        ovHost._syncMapHost('fullview_dials', 'standard', false, true, 52, 10000, false);
        assert.strictEqual(hostCalls, 1, 'initial host call');
        ovHost._syncMapHost('fullview_dials', 'standard', false, true, 52, 11000, false);
        assert.strictEqual(hostCalls, 1, 'no retry before 2s lost window');
        ovHost._syncMapHost('fullview_dials', 'standard', false, true, 52, 12500, false);
        assert.strictEqual(hostCalls, 2, 'must auto-reconcile and re-host after >=2s not live');
        // Repeated hosting(map, waiting) every 200ms must NOT bypass 3s retry throttle!
        for (let t = 13000; t <= 14800; t += 200) {
            ovHost.cr.emit('hosting', 'map', { state: 'waiting', reason: 'busy' });
            ovHost._syncMapHost('fullview_dials', 'standard', false, true, 52, t, false);
        }
        assert.strictEqual(hostCalls, 2, 'repeated hosting(waiting) receipts must NOT bypass 3s retry throttle');
        // Real config change (feather standard -> wide) still takes effect immediately!
        ovHost._syncMapHost('fullview_dials', 'wide', false, true, 52, 14900, false);
        assert.strictEqual(hostCalls, 3, 'real config change must take effect immediately');
        // Sleeping must pause reconcile retries
        ovHost._syncMapHost('fullview_dials', 'wide', false, true, 52, 20000, true);
        assert.strictEqual(hostCalls, 3, 'sleeping must pause FullView host retries');
        // Custom cluster_cid_lane nudge (+400, +60) must be clamped clear of GEAR_WIN (y+h <= 646) & M/BEV (y+h <= 642)
        const { buildDemoLaneRgba } = require(path.join(APP_DIR, 'cid_vision_client'));
        const laneModelClamp = {
            units: unitsMod.METRIC_PRESET,
            profile: { vehicleType: 'ice', engineOn: true, mode: 'gas_warm', isEv: false },
            telemetry: { speedKmh: 50, rpm: 1800, stage: 'D', driveMode: 'comfort' },
            efficiency: { evKmPerKwh: null, fuelLPer100km: 7.2 },
            cidVision: { daemonAlive: true, app: 'amap', lane: Object.assign({ active: true }, buildDemoLaneRgba()) },
        };
        const rClamp = new ovMod.OverlayRenderer({ allowPanel: true });
        rClamp.render(laneModelClamp, { enabled: true, cidLaneMode: 'both', clusterCidLaneNudgeX: 400, clusterCidLaneNudgeY: 60 }, 1000);
        assert(rClamp.layers.cluster_cid_lane.rect.y + rClamp.layers.cluster_cid_lane.rect.h <= 646, 'standard cluster_cid_lane nudge must stay clear of GEAR_WIN');
        laneModelClamp.telemetry.mdriveActive = true;
        rClamp.render(laneModelClamp, { enabled: true, cidLaneMode: 'both', clusterCidLaneNudgeX: 400, clusterCidLaneNudgeY: 60 }, 1500);
        assert(rClamp.layers.cluster_cid_lane.rect.y + rClamp.layers.cluster_cid_lane.rect.h <= 642, 'M/BEV cluster_cid_lane nudge must stay clear of safe bottom 642');
        rClamp.close();

        // 3. Dual-phone decodeCallState array + sleep-paused call poll + stale reqGen rejection + late stop() subscribe cleanup
        const sigMod = require(path.join(APP_DIR, 'signals'));
        assert.strictEqual(sigMod.decodeCallState(['NO_ACTIVE_CALL', 'ACTIVE']), 2, 'dual-phone array with 2nd phone active must decode to 2');
        assert.strictEqual(sigMod.decodeCallState([4, 3, 1, 2]), 2, 'priority 2>1>3>4');
        assert.strictEqual(sigMod.decodeCallState([4, 3, 1]), 1, 'priority 1>3>4');
        assert.strictEqual(sigMod.decodeCallState(['NO_ACTIVE_CALL', 'IDLE']), 0, 'dual-phone array with all phones idle must decode to 0');
        assert.strictEqual(sigMod.decodeCallState([]), 0, 'empty call array must decode to 0');
        let callHandler = null;
        let getCallCalls = 0;
        let resolvePendingCall = null;
        const fakeHubCtx = {
            log: { info() {}, warn() {}, error() {} },
            signals: {
                watch(iface, inst, handlers) {
                    if (iface.indexOf('ConnectivityAggregator') >= 0) {
                        callHandler = handlers.aggregatedCallState;
                        return {
                            proxy: {
                                getValue() {
                                    getCallCalls++;
                                    return new Promise((res) => { resolvePendingCall = res; });
                                },
                            },
                            stop() {},
                        };
                    }
                    return { stop() {} };
                },
            },
        };
        const shCall = new sigMod.SignalHub(fakeHubCtx, { get() { return undefined; }, values: {} }, { noDiag: true });
        shCall.start();
        callHandler(2);
        assert.strictEqual(shCall.callState, 2);
        // Sleeping must skip getValue call
        shCall.live.carLocked = true;
        shCall._probeCallStateOnce(() => {});
        assert.strictEqual(getCallCalls, 0, 'sleeping SignalHub must NOT call aggregatedCallState getter');
        // Awake: start a poll, then receive live hangup + new incoming call before poll resolves -> stale idle result must be rejected!
        shCall.live.carLocked = false;
        shCall._probeCallStateOnce((v, fp, rg) => {
            if (rg === shCall._callGen) shCall.callState = sigMod.decodeCallState(v);
        });
        assert.strictEqual(getCallCalls, 1, 'awake probe must issue 1 getValue');
        callHandler(0);
        callHandler(1);
        assert.strictEqual(shCall.callState, 1, 'live new call must set callState=1');
        resolvePendingCall(0);
        await new Promise((r) => setImmediate(r));
        assert.strictEqual(shCall.callState, 1, 'late stale idle poll response must NOT overwrite newer incoming call');
        shCall.stop();
        // T031: Async kit-style subscription ({ shutdown() }) resolving AFTER stop() must call shutdown() & ignore late [0, 2] push
        let lateSubHandler = null;
        let resolveLateSub = null;
        let shutdownCalls = 0;
        const fakeLateCtx = {
            log: { info() {}, warn() {}, error() {} },
            signals: {
                watch(iface, inst, handlers) {
                    if (iface.indexOf('ConnectivityAggregator') >= 0) {
                        lateSubHandler = handlers.aggregatedCallState;
                        return new Promise((res) => { resolveLateSub = res; });
                    }
                    return { shutdown() {} };
                },
            },
        };
        const shLate = new sigMod.SignalHub(fakeLateCtx, { get() { return undefined; }, values: {} }, { noDiag: true });
        shLate.start();
        shLate.stop();
        resolveLateSub({ shutdown() { shutdownCalls++; } });
        await new Promise((r) => setImmediate(r));
        assert.strictEqual(shutdownCalls, 1, 'late kit-style subscription resolving after stop() must invoke shutdown()');
        lateSubHandler([0, 2]);
        assert.strictEqual(shLate.callState, 0, 'late call push after stop() must NOT mutate callState');
        assert.strictEqual(shLate._callPollTimer, null, 'late call push after stop() must NOT start poll timer');

        // 4. Android Auto ARTIST/ALBUM + stale MP isolation + stale hmiMain guard + cover-only refetch + BT UNDEFINED lyrics progress
        const mtMod = require(path.join(APP_DIR, 'media_tracker'));
        const mtAa = new mtMod.MediaTracker();
        // Preload stale non-playing CarPlayMedia track 99s earlier
        mtAa.feedMediaPlayerMetadata([{ key: 3, value: 'OldTrack' }, { key: 5, value: 'OtherArtist' }], 1000, 'CarPlayMedia');
        mtAa.feedHmiMetadata({ firstLineText: 'SZA', firstLineType: 1, secondLineText: 'SOS', secondLineType: 2, threeRowText: '' }, 100000);
        mtAa.feedHmiMainMenuMetadata({ firstLineText: 'Kill Bill', secondLineText: 'SZA', thirdLineText: 'SOS' });
        const aaSnap = mtAa.snapshot(100200, false);
        assert.strictEqual(aaSnap.title, 'Kill Bill', 'AA song title must beat stale non-playing CarPlayMedia');
        assert.strictEqual(aaSnap.artist, 'SZA', 'AA artist must stay SZA');
        assert.strictEqual(aaSnap.album, 'SOS', 'AA album line must be preserved');
        // Switch artist before hmiMain updates -> must NOT pair stale 'Kill Bill' with 'NewArtist / NewAlbum'
        mtAa.feedHmiMetadata({ firstLineText: 'NewArtist', firstLineType: 1, secondLineText: 'NewAlbum', secondLineType: 2, threeRowText: '' }, 110000);
        const aaSwitched = mtAa.snapshot(110100, false);
        assert.notStrictEqual(aaSwitched.title, 'Kill Bill', 'stale hmiMain must NOT pair old song title with NewArtist');
        // T031: PAUSED ExternalDeviceBtA (even 1ms newer or same-artist OldTrack) must NOT override AA SZA/SOS + matching hmiMain
        const mtPausedBt = new mtMod.MediaTracker();
        mtPausedBt.feedMediaPlayerState('PAUSED', 1000, 'ExternalDeviceBtA');
        mtPausedBt.feedMediaPlayerMetadata([{ key: 3, value: 'OldTrack' }, { key: 5, value: 'OtherArtist' }], 100001, 'ExternalDeviceBtA');
        mtPausedBt.feedHmiMetadata({ firstLineText: 'SZA', firstLineType: 1, secondLineText: 'SOS', secondLineType: 2, threeRowText: '' }, 100000);
        mtPausedBt.feedHmiMainMenuMetadata({ firstLineText: 'Kill Bill', secondLineText: 'SZA', thirdLineText: 'SOS' });
        assert.strictEqual(mtPausedBt.snapshot(100200, false).title, 'Kill Bill', 'newer PAUSED BT with OtherArtist must NOT override AA');
        mtPausedBt.feedMediaPlayerMetadata([{ key: 3, value: 'OldTrack' }, { key: 5, value: 'SZA' }], 100001, 'ExternalDeviceBtA');
        assert.strictEqual(mtPausedBt.snapshot(100300, false).title, 'Kill Bill', 'PAUSED BT with same artist but different title OldTrack must NOT override Kill Bill');
        // T031: Cover async refetch with no HMI metadata must reject same-artist different-title Old.jpg and Unrelated.jpg
        const mtCov = new mtMod.MediaTracker();
        const loadedCovers = [];
        mtCov._loadCoverFile = (p) => { loadedCovers.push(p); };
        let resolveCovQuery = null;
        mtCov._mpSubs = [{ inst: 'ExternalDeviceBtA', sub: { proxy: { getValue() { return new Promise((r) => { resolveCovQuery = r; }); } } } }];
        mtCov.feedMediaPlayerMetadata([{ key: 3, value: 'Current' }, { key: 5, value: 'SZA' }], 1000, 'ExternalDeviceBtA');
        mtCov._queryCoverArtNow();
        resolveCovQuery([{ key: 3, value: 'OldTrack' }, { key: 5, value: 'SZA' }, { key: 16, value: '/tmp/Old.jpg' }]);
        await new Promise((r) => setImmediate(r));
        assert.strictEqual(loadedCovers.length, 0, 'same-artist different-title Old.jpg must be rejected');
        mtCov._queryCoverArtNow();
        resolveCovQuery([{ key: 3, value: 'Unrelated' }, { key: 5, value: 'B' }, { key: 16, value: '/tmp/Unrelated.jpg' }]);
        await new Promise((r) => setImmediate(r));
        assert.strictEqual(loadedCovers.length, 0, 'unrelated track Unrelated.jpg must be rejected');
        // Matching current track cover IS accepted
        mtCov._queryCoverArtNow();
        resolveCovQuery([{ key: 3, value: 'Current' }, { key: 5, value: 'SZA' }, { key: 16, value: '/tmp/Current.jpg' }]);
        await new Promise((r) => setImmediate(r));
        assert.deepStrictEqual(loadedCovers, ['/tmp/Current.jpg'], 'matching current track cover must be accepted');
        // T032: Combined AA mainMenu + PAUSED BT pixel-verified cover & source isolation (auto-refetch + active push)
        const { Canvas: KitCanvas } = require(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'canvas'));
        const cvRed = new KitCanvas(48, 48); cvRed.clear('#ff0000'); const redPng = cvRed.png();
        const cvBlue = new KitCanvas(48, 48); cvBlue.clear('#0000ff'); const bluePng = cvBlue.png();
        // Path A: AA has no cover yet; PAUSED BT has OldTrack + red PNG; auto-refetch must NOT leak BT red cover or source='Bluetooth'
        const mtCombRefetch = new mtMod.MediaTracker();
        let btRefetchCalls = 0;
        mtCombRefetch._mpSubs = [{ inst: 'ExternalDeviceBtA', sub: { proxy: { getValue() {
            btRefetchCalls++;
            return Promise.resolve([{ key: 3, value: 'OldTrack' }, { key: 5, value: 'OtherArtist' }, { key: 18, value: redPng }]);
        } } } }];
        mtCombRefetch.feedMediaPlayerState('PAUSED', 1000, 'ExternalDeviceBtA');
        mtCombRefetch.feedMediaPlayerMetadata([{ key: 3, value: 'OldTrack' }, { key: 5, value: 'OtherArtist' }], 1000, 'ExternalDeviceBtA');
        mtCombRefetch.feedHmiMetadata({ firstLineText: 'SZA', firstLineType: 1, secondLineText: 'SOS', secondLineType: 2, threeRowText: '' }, 100000);
        mtCombRefetch.feedHmiMainMenuMetadata({ firstLineText: 'Kill Bill', secondLineText: 'SZA', thirdLineText: 'SOS' });
        mtCombRefetch._queryCoverArtNow();
        await new Promise((r) => setTimeout(r, 120));
        const combA = mtCombRefetch.snapshot(100300, false);
        assert.strictEqual(combA.title, 'Kill Bill');
        assert.strictEqual(combA.artist, 'SZA');
        assert.strictEqual(combA.album, 'SOS');
        assert.notStrictEqual(combA.source, 'Bluetooth', 'AA track must NOT report paused Bluetooth as source');
        assert.strictEqual(combA.cover, null, 'AA without cover must NOT receive paused BT red cover via auto-refetch');
        assert.strictEqual(btRefetchCalls, 0, 'conflicting paused BT must not even be queried for AA cover');
        // Path B: AA has blue cover; late active push from PAUSED BT with red PNG must NOT replace AA blue cover or source
        const mtCombPush = new mtMod.MediaTracker();
        mtCombPush.feedHmiMetadata({ firstLineText: 'SZA', firstLineType: 1, secondLineText: 'SOS', secondLineType: 2, threeRowText: '' }, 100000);
        mtCombPush.feedHmiMainMenuMetadata({ firstLineText: 'Kill Bill', secondLineText: 'SZA', thirdLineText: 'SOS' });
        mtCombPush.feedHmiCoverArt({ data: bluePng, coverArtId: 101 }, true, false);
        const beforePush = mtCombPush.snapshot(100100, false);
        assert(beforePush.cover && beforePush.cover.d[0] < 20 && beforePush.cover.d[2] > 235, 'AA blue cover must decode blue');
        mtCombPush.feedMediaPlayerState('PAUSED', 100150, 'ExternalDeviceBtA');
        mtCombPush.feedMediaPlayerMetadata([{ key: 3, value: 'OldTrack' }, { key: 5, value: 'OtherArtist' }, { key: 18, value: redPng }], 100160, 'ExternalDeviceBtA');
        mtCombPush.feedMediaPlayerMetadata([{ key: 3, value: 'OldTrack' }, { key: 5, value: 'SZA' }, { key: 18, value: redPng }], 100170, 'ExternalDeviceBtA');
        // Non-blocking T033 bonus: same title 'Kill Bill' with different artist 'OtherArtist' while PAUSED must NOT hijack AA SZA blue cover
        mtCombPush.feedMediaPlayerMetadata([{ key: 3, value: 'Kill Bill' }, { key: 5, value: 'OtherArtist' }, { key: 18, value: redPng }], 100175, 'ExternalDeviceBtA');
        await new Promise((r) => setTimeout(r, 120));
        const afterPush = mtCombPush.snapshot(100400, false);
        assert.strictEqual(afterPush.title, 'Kill Bill');
        assert.strictEqual(afterPush.artist, 'SZA', 'same-title different-artist paused BT must NOT hijack AA artist');
        assert.notStrictEqual(afterPush.source, 'Bluetooth', 'paused BT push must NOT overwrite AA source');
        assert(afterPush.cover && afterPush.cover.d[0] < 20 && afterPush.cover.d[2] > 235, 'paused BT red push must NOT replace AA blue cover');
        // T033: Now send OldTrack + redPng while PAUSED, then ONLY PLAYING (no metadata resend!) -> must recover BT red cover & Bluetooth source!
        mtCombPush.feedMediaPlayerMetadata([{ key: 3, value: 'OldTrack' }, { key: 5, value: 'OtherArtist' }, { key: 18, value: redPng }], 100450, 'ExternalDeviceBtA');
        mtCombPush.feedMediaPlayerState('PLAYING', 100500, 'ExternalDeviceBtA');
        await new Promise((r) => setTimeout(r, 120));
        const afterResume = mtCombPush.snapshot(100700, false);
        assert.strictEqual(afterResume.title, 'OldTrack', 'PLAYING must switch title to BT OldTrack');
        assert.strictEqual(afterResume.source, 'Bluetooth', 'PLAYING must switch source to Bluetooth');
        assert(afterResume.cover && afterResume.cover.d[0] > 235 && afterResume.cover.d[2] < 20, 'PLAYING without metadata resend must restore BT red cover');
        const revAfterResume = afterResume.coverRev;
        mtCombPush.feedMediaPlayerState('PLAYING', 100800, 'ExternalDeviceBtA');
        assert.strictEqual(mtCombPush.snapshot(100850, false).coverRev, revAfterResume, 'repeated PLAYING must NOT re-decode cover');
        // Positive control: pure PAUSED BT (no HMI) still displays BT title, source & red cover
        const mtPureBt = new mtMod.MediaTracker();
        mtPureBt.feedMediaPlayerState('PAUSED', 1000, 'ExternalDeviceBtA');
        mtPureBt.feedMediaPlayerMetadata([{ key: 3, value: 'BT Song' }, { key: 5, value: 'BT Artist' }, { key: 18, value: redPng }], 1000, 'ExternalDeviceBtA');
        await new Promise((r) => setTimeout(r, 120));
        const pureBtSnap = mtPureBt.snapshot(1200, false);
        assert.strictEqual(pureBtSnap.title, 'BT Song');
        assert.strictEqual(pureBtSnap.source, 'Bluetooth');
        assert(pureBtSnap.cover && pureBtSnap.cover.d[0] > 235 && pureBtSnap.cover.d[2] < 20, 'pure paused BT must keep its red cover');
        mtCombRefetch.stop();
        mtCombPush.stop();
        mtPureBt.stop();
        mtPausedBt.stop();
        mtCov.stop();
        // 4 consecutive BT UNDEFINED/ARTIST lyrics with same singer must keep progress time & NOT clear it
        const mtLyr = new mtMod.MediaTracker();
        mtLyr.feedHmiMetadata({ firstLineText: 'Lyric 1', firstLineType: 0, secondLineText: 'SingerA', secondLineType: 1 }, 1000);
        mtLyr.feedHmiProgress({ elapsed: 10, total: 200, hasProgress: true }, 1100);
        mtLyr.feedHmiMetadata({ firstLineText: 'Lyric 2', firstLineType: 0, secondLineText: 'SingerA', secondLineType: 1 }, 2000);
        mtLyr.feedHmiMetadata({ firstLineText: 'Lyric 3', firstLineType: 0, secondLineText: 'SingerA', secondLineType: 1 }, 3000);
        mtLyr.feedHmiMetadata({ firstLineText: 'Lyric 4', firstLineType: 0, secondLineText: 'SingerA', secondLineType: 1 }, 4000);
        assert(mtLyr.time && mtLyr.time.totalSec === 200, 'BT UNDEFINED/ARTIST same-singer lyrics must preserve progress time');
        assert.strictEqual(mtLyr.snapshot(4100, false).title, 'Lyric 4');
        mtAa.stop();
        mtLyr.stop();

        // 5. cockpit_logs.js: zero bare spawnSync, template instance redaction & zero stderr leak on probes
        const logsMod = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_logs'));
        const logsCode = fs.readFileSync(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_logs.js'), 'utf8');
        const bareSpawn = logsCode.replace(/childProcess\.spawnSync\s*\(/g, '').match(/\bspawnSync\s*\(/g);
        assert.strictEqual(bareSpawn, null, 'cockpit_logs.js must never call bare spawnSync()');
        const unitRedacted = logsMod.formatUnitList('carplay@TestPhone.service loaded active running CarPlay Phone\ncarplay@Test.Phone.service loaded active running Dotted\ncarplay@a.b.c.service loaded active running MultiDot\ncarplay.service loaded active running Core');
        assert(unitRedacted.indexOf('TestPhone') < 0 && unitRedacted.indexOf('Test.Phone') < 0 && unitRedacted.indexOf('a.b.c') < 0,
            'template service instance names (including dots) must be redacted');
        assert.strictEqual(unitRedacted.split('\n').filter(l => l.indexOf('carplay@<inst>.service loaded active running') === 0).length, 3,
            'all 3 template instances must normalize to carplay@<inst>.service');
        const stateFail = logsMod.formatUnitStatesResult({ status: 1, stdout: '', stderr: 'Failed to connect\nowner=TestUser' });
        assert.strictEqual(stateFail, '[systemctl 1]', 'is-active failure must strip multi-line stderr completely');
        assert.strictEqual(logsMod.formatProcLinesResult({ status: 1, stdout: '123 carplay', stderr: 'owner=TestUser' }), '[sh 1]');
        assert.strictEqual(logsMod.formatFontPathsResult({ status: 1, stdout: '/opt/hmi/a.ttf', stderr: 'owner=TestUser' }), '[sh 1]');

        // 6. diag_recorder: ENOSPC must NOT increment eventsWritten / hasTrace, and idle getStatus must cache disk probes
        const { DiagRecorder } = require(path.join(APP_DIR, 'diag_recorder'));
        const tmpDiag = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-diag-c042-'));
        try {
            const dr = new DiagRecorder({ diagDir: tmpDiag, tracePath: path.join(tmpDiag, 'trace.jsonl'), framesDir: path.join(tmpDiag, 'frames'), shmDir: path.join(tmpDiag, 'shm') });
            const origAppend = fs.appendFileSync;
            fs.appendFileSync = () => { const e = new Error('ENOSPC'); e.code = 'ENOSPC'; throw e; };
            try {
                dr.start(1000);
                dr.recordEvent('snap', { a: 1 }, 1100);
                dr.flush(1200);
            } finally {
                fs.appendFileSync = origAppend;
            }
            assert.strictEqual(dr.eventsWritten, 0, 'ENOSPC flush failure must NOT increment eventsWritten');
            assert.strictEqual(dr.getStatus(1300).hasTrace, false, 'ENOSPC flush failure must NOT report hasTrace=true');
            dr.active = false;
            let existsCalls = 0;
            const origExists = fs.existsSync;
            fs.existsSync = (...a) => { existsCalls++; return origExists.apply(fs, a); };
            try {
                for (let i = 0; i < 40; i++) dr.getStatus(2000 + i * 50);
            } finally {
                fs.existsSync = origExists;
            }
            assert(existsCalls <= 4, '40 rapid idle getStatus() calls must cache disk checks, got ' + existsCalls);
        } finally {
            fs.rmSync(tmpDiag, { recursive: true, force: true });
        }

        // 7. GPL-3.0 Section 7 NOTICE, app.json SUPPORT screen & verbatim single-source bundleNotices, and README 1.2.20 sync
        const noticeText = fs.readFileSync(path.join(ROOT, 'NOTICE'), 'utf8').replace(/\r\n/g, '\n').trim();
        assert(noticeText.indexOf('Section 7(b)') >= 0 && noticeText.indexOf('Hyperionism') >= 0 && noticeText.indexOf('cockpit-plus-donate') >= 0,
            'NOTICE must include GPL-3.0 Section 7 attribution & donate URL');
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        assert(appSpec.screens.some(s => s.name === 'SUPPORT'), 'app.json must define SUPPORT screen');
        const bnJoined = appSpec.bundleNotices.join('\n').trim();
        assert.strictEqual(bnJoined, noticeText, 'app.json bundleNotices must match root NOTICE verbatim');
        const readmeText = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
        assert(readmeText.indexOf('cockpit-fullview 1.2.16') < 0, 'README.md must not reference stale cockpit-fullview 1.2.16');
    });

    await test('v0.10.2: GPU media marquee, backpressure ordering, cover bounds, mpRawCover pruning & shutdown telemetry', async () => {
        const EventEmitter = require('events');
        const zlib = require('zlib');
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const imgMod = require(path.join(APP_DIR, 'image_decode'));
        const mtMod = require(path.join(APP_DIR, 'media_tracker'));
        const { DiagRecorder } = require(path.join(APP_DIR, 'diag_recorder'));
        const { Canvas: KitCanvas } = require(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'canvas'));

        // 1. Mock ClusterRender supporting asset / effect / bind / uniform / pixels / set / drop / blocked
        class MockCr extends EventEmitter {
            constructor() {
                super();
                this.nextRef = 1;
                this.layers = new Map();
                this.ops = [];
                this.blocked = false;
                this.ready = true;
                this.targets = 'panel:1920x720,hud:800x480';
                this.hostLayers = true;
                this.hostMask = true;
                this.renderState = true;
                this.texts = false;
                this.imageStats = { full: 0, partial: 0, bytes: 0, stalls: 0, maxPacket: 0 };
            }
            connect() { this.emit('ready'); }
            close() {}
            image(opts) {
                const ref = this.nextRef++;
                this.layers.set(ref, { kind: 'image', opts: Object.assign({}, opts), whole: false, dirty: [], pendingShow: false });
                this.ops.push({ op: 'image', ref, opts });
                return ref;
            }
            asset(opts) {
                const ref = this.nextRef++;
                this.layers.set(ref, { kind: 'asset', opts: Object.assign({}, opts), whole: false, dirty: [] });
                this.ops.push({ op: 'asset', ref, opts });
                return ref;
            }
            effect(opts) {
                const ref = this.nextRef++;
                this.layers.set(ref, { kind: 'effect', opts: Object.assign({}, opts) });
                this.ops.push({ op: 'effect', ref, opts });
                return ref;
            }
            bind(ref, name, assetRef) { this.ops.push({ op: 'bind', ref, name, assetRef }); }
            uniform(ref, name, vals) { this.ops.push({ op: 'uniform', ref, name, vals: vals.slice() }); }
            set(ref, opts) {
                const l = this.layers.get(ref);
                if (l && opts.visible !== undefined) l.opts.visible = Boolean(opts.visible);
                this.ops.push({ op: 'set', ref, opts: Object.assign({}, opts) });
            }
            pixels(ref, rects, buf) {
                const l = this.layers.get(ref);
                if (l && this.blocked) {
                    if (rects && rects.length) l.dirty.push(rects[0]);
                    else l.whole = true;
                }
                this.ops.push({ op: 'pixels', ref, rects: rects ? rects.slice() : null, bytes: buf ? buf.length : 0 });
            }
            drop(ref) {
                this.layers.delete(ref);
                this.ops.push({ op: 'drop', ref });
            }
            drainAll() {
                this.blocked = false;
                this.layers.forEach((l) => { l.whole = false; l.dirty = []; l.pendingShow = false; });
            }
        }

        const r = new OverlayRenderer({ allowPanel: true, ClusterRender: MockCr });
        r.connect();
        const cr = r.cr;
        const baseSettings = {
            enabled: true,
            displayTarget: 'cluster',
            mapDisplayMode: 'fullview_dials',
            widgetMedia: true,
            widgetTrip: true,
            mediaBackdrop: true,
            mediaShowAlbum: false,
            clusterNudgeX: 0,
            clusterNudgeY: 0,
        };
        const longTitle = 'A Very Long Scrolling Song Title That Easily Exceeds The 392px Right Wing Media Box Width';
        const makeModel = (over) => ({
            telemetry: Object.assign({
                speedKmh: 40,
                stage: 'D',
                media: Object.assign({
                    active: true,
                    playing: true,
                    source: 'CarPlay',
                    title: longTitle,
                    artist: 'Test Artist',
                    album: 'Test Album',
                    elapsedSec: 10,
                    totalSec: 200,
                    remainSec: 190,
                    frac: 0.05,
                    cover: null,
                    coverRev: 1,
                    trackSinceMs: 1000,
                    titleSinceMs: 1000,
                    page: 'media',
                    bcStep: 0,
                }, over && over.media ? over.media : {}),
            }, over && over.telemetry ? over.telemetry : {}),
            units: { speedUnit: 'km/h', tempUnit: 'C', distUnit: 'km', pressUnit: 'bar', fuelEffUnit: 'L/100', evEffUnit: 'km/kWh', system: 'metric' },
            profile: { vehicleType: 'ICE', isEv: false, isPhev: false, isBev: false, mode: 'ice', engineOn: true },
            efficiency: {},
        });

        // Initial render creates asset + effect, uploads active sub-rect (< 2048*56*4) once, reveals effect
        r.render(makeModel(), baseSettings, 1000);
        assert.strictEqual(r.mediaMarqueeGpuActive, true, 'GPU marquee must activate for scrolling title');
        assert.strictEqual(r.marqueeStats.texUploads, 1, 'initial render must upload marquee texture exactly once');
        const g = r._marqueeGpu;
        assert(g && g.assetRef && g.effectRef && g.visible, 'marquee GPU refs must exist and be visible');
        const firstUpload = cr.ops.find((o) => o.op === 'pixels' && o.ref === g.assetRef);
        assert(firstUpload && firstUpload.rects && firstUpload.rects[0].w < 2048, 'must upload active width sub-rect, not full 2048px');
        assert(r.lastSummary.layerKB && r.lastSummary.layerKB.media_marquee >= 0, 'lastSummary.layerKB must track layers');

        // 15Hz fast ticks during scroll -> only u_scroll/u_fade uniforms, zero extra texture uploads and zero rw_media uploads
        const rwPixelsBefore = cr.ops.filter((o) => o.op === 'pixels' && o.ref === r.layers.rw_media.ref).length;
        const shiftsBefore = r.marqueeStats.uniformShifts;
        for (let i = 1; i <= 5; i++) {
            const m = makeModel();
            r.renderMediaFast(m.telemetry.media, baseSettings, 1000 + 800 + i * 200);
        }
        assert.strictEqual(r.marqueeStats.texUploads, 1, 'scrolling ticks must NOT re-upload marquee texture');
        assert(r.marqueeStats.uniformShifts > shiftsBefore, 'scrolling ticks must emit u_scroll uniform updates');
        const rwPixelsAfter = cr.ops.filter((o) => o.op === 'pixels' && o.ref === r.layers.rw_media.ref).length;
        assert.strictEqual(rwPixelsAfter, rwPixelsBefore, 'pure scroll ticks must NOT upload rw_media pixels');

        // titleTexKey independence: changing remKey / coverRev / clusterNudgeX must NOT re-upload marquee texture
        r.render(makeModel({ media: { elapsedSec: 11, remainSec: 189, coverRev: 2 } }), Object.assign({}, baseSettings, { clusterNudgeX: 6 }), 3500);
        assert.strictEqual(r.marqueeStats.texUploads, 1, 'countdown/coverRev/nudge changes must NOT re-upload marquee texture');

        // Backpressure ordering: new title while cr.blocked === true must hide effect FIRST, queue pixels, keep hidden until drain
        cr.blocked = true;
        cr.ops = [];
        const secondTitle = 'Another Very Long Scrolling Song Title To Test Backpressure Ordering On Socket Stall';
        r.render(makeModel({ media: { title: secondTitle, titleSinceMs: 4000 } }), baseSettings, 4000);
        const hideIdx = cr.ops.findIndex((o) => o.op === 'set' && o.ref === g.effectRef && o.opts.visible === false);
        const pixIdx = cr.ops.findIndex((o) => o.op === 'pixels' && o.ref === g.assetRef);
        const revealWhileBlocked = cr.ops.find((o) => o.op === 'set' && o.ref === g.effectRef && o.opts.visible === true);
        assert(hideIdx >= 0 && pixIdx > hideIdx, 'effect must be hidden BEFORE uploading new title pixels');
        assert.strictEqual(revealWhileBlocked, undefined, 'effect must NOT reveal while asset pixels are still queued under backpressure');
        assert.strictEqual(g.visible, false, 'effect must remain hidden while blocked');
        cr.drainAll();
        r.renderMediaFast(makeModel({ media: { title: secondTitle, titleSinceMs: 4000 } }).telemetry.media, baseSettings, 4100);
        assert.strictEqual(g.visible, true, 'effect must reveal once queued asset pixels drain');

        // Page switch & disconnected hide effect immediately
        r.render(makeModel({ media: { page: 'trip', bcStep: 1 } }), baseSettings, 4500);
        assert.strictEqual(g.visible, false, 'switching away from media page must hide GPU marquee');
        r.render(makeModel({ media: { title: secondTitle, titleSinceMs: 4000, page: 'media', bcStep: 0 } }), baseSettings, 4600);
        assert.strictEqual(g.visible, true, 'returning to media page must show GPU marquee again');
        cr.ops = [];
        cr.emit('disconnected');
        assert.strictEqual(g.visible, false, 'disconnected must hide GPU marquee before reconnect replay');
        assert(cr.ops.some((o) => o.op === 'set' && o.ref === g.effectRef && o.opts.visible === false), 'disconnected must send visible:false');
        cr.emit('ready');

        // Unrelated refused must NOT trigger fallback; marquee layer error must drop effect BEFORE asset & stay on CPU
        r.render(makeModel({ media: { title: secondTitle, titleSinceMs: 4000 } }), baseSettings, 5000);
        const g2 = r._marqueeGpu;
        assert(g2 && g2.visible, 'GPU marquee must recover on ready');
        cr.emit('refused', 'set', 99999, 'unrelated');
        assert.strictEqual(r._marqueeGpuFailed, false, 'unrelated refused must NOT disable GPU marquee');
        cr.ops = [];
        cr.emit('layer', g2.effectRef, 'error', 'shader compile failed');
        assert.strictEqual(r._marqueeGpuFailed, true, 'marquee layer error must trigger CPU fallback');
        assert.strictEqual(r._marqueeGpu, null, 'marquee GPU handle must be dropped on failover');
        const dropEffIdx = cr.ops.findIndex((o) => o.op === 'drop' && o.ref === g2.effectRef);
        const dropAstIdx = cr.ops.findIndex((o) => o.op === 'drop' && o.ref === g2.assetRef);
        assert(dropEffIdx >= 0 && dropAstIdx > dropEffIdx, 'failover must drop effectRef BEFORE assetRef');
        const fbCount = r.marqueeStats.cpuFallbacks;
        r.render(makeModel({ media: { title: secondTitle, titleSinceMs: 4000 } }), baseSettings, 5200);
        assert.strictEqual(r.mediaMarqueeGpuActive, false, 'after failover, renderer must stay on CPU path without retrying GPU');
        assert.strictEqual(r.marqueeStats.cpuFallbacks, fbCount, 'failover must not retry/increment fallback count per frame');

        // 2. Bounded PNG inflate & zlib bomb rejection + JPEG decode budget
        const validZ = zlib.deflateSync(Buffer.from('hello cockpit'));
        const inflated = imgMod.inflateBoundedSync(validZ, 1024);
        assert(Buffer.isBuffer(inflated) && inflated.toString('utf8') === 'hello cockpit', 'inflateBoundedSync must decode valid stream');
        const bombZ = zlib.deflateSync(Buffer.alloc(4 * 1024 * 1024, 0));
        assert.strictEqual(imgMod.inflateBoundedSync(bombZ, 65536), null, 'inflateBoundedSync must reject zlib bomb exceeding limit');
        // Craft a minimal 1x1 PNG whose IDAT contains the 4 MiB bomb
        const crc32 = (b) => {
            let c = 0xffffffff;
            for (let i = 0; i < b.length; i++) {
                c ^= b[i];
                for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
            }
            return (c ^ 0xffffffff) >>> 0;
        };
        const pngChunk = (type, data) => {
            const lenB = Buffer.alloc(4); lenB.writeUInt32BE(data.length, 0);
            const typB = Buffer.from(type, 'ascii');
            const crcB = Buffer.alloc(4); crcB.writeUInt32BE(crc32(Buffer.concat([typB, data])), 0);
            return Buffer.concat([lenB, typB, data, crcB]);
        };
        const ihdr = Buffer.alloc(13);
        ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
        const bombPng = Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            pngChunk('IHDR', ihdr),
            pngChunk('IDAT', bombZ),
            pngChunk('IEND', Buffer.alloc(0)),
        ]);
        assert.strictEqual(imgMod.decodeImage(bombPng, 176), null, 'decodeImage must reject PNG zlib bomb cleanly');
        assert.strictEqual(imgMod.JPEG_MAX_MEMORY_MB, 32, 'JPEG_MAX_MEMORY_MB must be 32');

        // 3. MediaTracker bounded raw coverBytes retention across _mpInstances (preserving coverFile & T033 resume)
        const mtBound = new mtMod.MediaTracker();
        const cvSmall = new KitCanvas(16, 16); cvSmall.clear('#ff0000');
        const fakeLarge1 = Buffer.concat([cvSmall.png(), Buffer.alloc(600 * 1024, 0)]);
        const fakeLarge2 = Buffer.concat([cvSmall.png(), Buffer.alloc(600 * 1024, 0)]);
        const fakeLarge3 = Buffer.concat([cvSmall.png(), Buffer.alloc(500 * 1024, 0)]);
        mtBound.feedMediaPlayerState('PAUSED', 1000, 'ExternalDeviceBtA');
        mtBound.feedMediaPlayerMetadata([{ key: 3, value: 'S1' }, { key: 5, value: 'A1' }, { key: 16, value: '/tmp/s1.jpg' }, { key: 18, value: fakeLarge1 }], 1000, 'ExternalDeviceBtA');
        mtBound.feedMediaPlayerState('PAUSED', 2000, 'USB1');
        mtBound.feedMediaPlayerMetadata([{ key: 3, value: 'S2' }, { key: 5, value: 'A2' }, { key: 16, value: '/tmp/s2.jpg' }, { key: 18, value: fakeLarge2 }], 2000, 'USB1');
        mtBound.feedMediaPlayerState('PLAYING', 3000, 'CarPlayMedia');
        mtBound.feedMediaPlayerMetadata([{ key: 3, value: 'S3' }, { key: 5, value: 'A3' }, { key: 18, value: fakeLarge3 }], 3000, 'CarPlayMedia');
        assert(mtBound._mpRawCoverBytes() <= 1024 * 1024, 'total retained mpRawCoverBytes must be bounded to <= 1 MiB, got ' + mtBound._mpRawCoverBytes());
        assert.strictEqual(mtBound._mpInstances.ExternalDeviceBtA.meta.coverBytes, null, 'oldest paused slot coverBytes must be evicted first');
        assert.strictEqual(mtBound._mpInstances.ExternalDeviceBtA.meta.coverFile, '/tmp/s1.jpg', 'coverFile path must remain intact after raw coverBytes eviction');
        assert(Buffer.isBuffer(mtBound._mpInstances.CarPlayMedia.meta.coverBytes), 'active playing slot must retain its coverBytes');
        mtBound.stop();

        // 4. DiagRecorder shutdown snapshot (active flushes synchronously, inactive is no-op, no titles/paths)
        const tmpShut = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-diag-c043-'));
        try {
            const tracePath = path.join(tmpShut, 'trace.jsonl');
            const drIdle = new DiagRecorder({ diagDir: tmpShut, tracePath, framesDir: path.join(tmpShut, 'frames'), shmDir: path.join(tmpShut, 'shm') });
            assert.strictEqual(drIdle.recordShutdownSnapshot(r.lastSummary, null, 1000), false, 'inactive DiagRecorder must NOT record on shutdown');
            assert.strictEqual(fs.existsSync(tracePath), false, 'inactive shutdown must NOT create trace.jsonl');

            drIdle.start(2000);
            assert.strictEqual(drIdle.recordShutdownSnapshot(r.lastSummary, null, 2500), true, 'active DiagRecorder must record and flush shutdown snapshot');
            const lines = fs.readFileSync(tracePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
            const shutEv = lines.find((e) => e.k === 'shutdown');
            assert(shutEv && shutEv.d && typeof shutEv.d.rssMB === 'number' && shutEv.d.layerKB && shutEv.d.marquee,
                'shutdown event must contain rssMB, layerKB, and marquee stats');
            const rawTrace = fs.readFileSync(tracePath, 'utf8');
            assert(rawTrace.indexOf(longTitle) < 0 && rawTrace.indexOf('/tmp/s1.jpg') < 0, 'shutdown trace must NEVER contain song titles or cover file paths');
            drIdle.stop('test_done', 2600);
        } finally {
            fs.rmSync(tmpShut, { recursive: true, force: true });
        }

        // 5. T036 Node 8.16.2 simulated bounded inflate (no _writeState, writeSync returns [availIn, availOut], zero inflateSync fallback)
        let n8InflateSyncCalls = 0;
        let n8BytesProduced = 0;
        const makeNode8ZlibMock = () => ({
            constants: zlib.constants,
            inflateSync() { n8InflateSyncCalls++; return Buffer.alloc(4 * 1024 * 1024); },
            Inflate: function Node8Inflate(opts) {
                const real = new zlib.Inflate(opts);
                const realH = real._handle;
                const realWs = real._writeState;
                this._handle = {
                    set onerror(fn) { realH.onerror = fn; },
                    writeSync(flush, chunk, inOff, inLen, outBuf, outOff, outLen) {
                        realH.writeSync(flush, chunk, inOff, inLen, outBuf, outOff, outLen);
                        const availOut = realWs[0];
                        const availIn = realWs[1];
                        n8BytesProduced += (outLen - availOut);
                        return [availIn, availOut]; // Node 8.16.2 returns [availInAfter, availOutAfter] without _writeState
                    },
                };
                this.close = () => real.close();
            },
        });
        const n8Mock = makeNode8ZlibMock();
        const exactBuf = Buffer.alloc(65536, 0x42);
        const exactZ = zlib.deflateSync(exactBuf);
        const n8Exact = imgMod.inflateBoundedSync(exactZ, 65536, 65536, n8Mock);
        assert(Buffer.isBuffer(n8Exact) && n8Exact.length === 65536 && n8Exact[0] === 0x42, 'Node 8 mock must decode exact-at-limit stream');
        n8BytesProduced = 0;
        const n8Bomb = imgMod.inflateBoundedSync(bombZ, 65536, 0, n8Mock);
        assert.strictEqual(n8Bomb, null, 'Node 8 mock must reject 4 MiB bomb');
        assert(n8BytesProduced <= 65536 + 64, 'Node 8 mock must stop producing bytes at limit+64, got ' + n8BytesProduced);
        assert.strictEqual(n8InflateSyncCalls, 0, 'Node 8 mock must NEVER fall back to unbounded zlib.inflateSync');
        const truncZ = exactZ.slice(0, Math.max(4, exactZ.length - 8));
        assert.strictEqual(imgMod.inflateBoundedSync(truncZ, 65536, 0, n8Mock), null, 'Node 8 mock must reject truncated zlib stream');
        let unsupSyncCalls = 0;
        const unsupMock = { inflateSync() { unsupSyncCalls++; return Buffer.alloc(16); } };
        assert.strictEqual(imgMod.inflateBoundedSync(validZ, 1024, 0, unsupMock), null, 'unsupported runtime must refuse unbounded inflateSync');
        assert.strictEqual(unsupSyncCalls, 0, 'unsupported runtime must never invoke unbounded inflateSync');

        // 6. T036 MediaTracker: single >1 MiB cover bounded + bidirectional CarPlay <-> BT switch without coverFile/resend
        const makeNoisyPng = (side, rBase, bBase) => {
            const cv = new KitCanvas(side, side);
            const d = cv.d;
            let s = (rBase * 2654435761 + bBase * 40503) >>> 0;
            for (let i = 0; i < d.length; i += 4) {
                s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
                d[i] = rBase ? Math.min(255, rBase + (s & 63)) : (s & 63);
                d[i + 1] = (s >>> 8) & 127;
                d[i + 2] = bBase ? Math.min(255, bBase + ((s >>> 16) & 63)) : ((s >>> 16) & 63);
                d[i + 3] = 255;
            }
            return cv.png();
        };
        const bigSinglePng = makeNoisyPng(640, 190, 0);
        assert(bigSinglePng.length > 1024 * 1024, 'test fixture 640x640 noisy PNG must exceed 1 MiB, got ' + bigSinglePng.length);
        const mtBig = new mtMod.MediaTracker();
        mtBig.feedMediaPlayerState('PLAYING', 1000, 'CarPlayMedia');
        mtBig.feedMediaPlayerMetadata([{ key: 3, value: 'BigCover' }, { key: 5, value: 'ArtistBig' }, { key: 18, value: bigSinglePng }], 1000, 'CarPlayMedia');
        assert(mtBig._mpRawCoverBytes() <= 1024 * 1024, 'single >1 MiB cover must not stay in _mpInstances raw bytes, got ' + mtBig._mpRawCoverBytes());
        await new Promise((res) => setTimeout(res, 120));
        const bigSnap = mtBig.snapshot(1200, false);
        assert(bigSnap.cover && bigSnap.cover.d[0] > 170 && bigSnap.cover.d[2] < 80, 'single >1 MiB cover must still decode and render');
        mtBig.stop();

        const cpRedPng = makeNoisyPng(480, 190, 0);
        const btBluePng = makeNoisyPng(480, 0, 190);
        assert(cpRedPng.length > 550 * 1024 && btBluePng.length > 550 * 1024, 'both 480x480 noisy PNGs must sum > 1 MiB');
        const mtBi = new mtMod.MediaTracker();
        mtBi.feedMediaPlayerState('PLAYING', 1000, 'CarPlayMedia');
        mtBi.feedMediaPlayerMetadata([{ key: 3, value: 'SongA' }, { key: 5, value: 'ArtistA' }, { key: 18, value: cpRedPng }], 1000, 'CarPlayMedia');
        mtBi.feedMediaPlayerState('PAUSED', 1050, 'ExternalDeviceBtA');
        mtBi.feedMediaPlayerMetadata([{ key: 3, value: 'SongB' }, { key: 5, value: 'ArtistB' }, { key: 18, value: btBluePng }], 1050, 'ExternalDeviceBtA');
        assert(mtBi._mpRawCoverBytes() <= 1024 * 1024, 'dual-source raw cover bytes must stay <= 1 MiB, got ' + mtBi._mpRawCoverBytes());
        await new Promise((res) => setTimeout(res, 120));
        const bi1 = mtBi.snapshot(1200, false);
        assert(bi1.source === 'CarPlay' && bi1.cover && bi1.cover.d[0] > 170 && bi1.cover.d[2] < 80, 'CarPlay must retain red cover while BT is paused');
        // Switch CarPlay -> BT (PLAYING only, no metadata resend, no coverFile)
        mtBi.feedMediaPlayerState('PAUSED', 2000, 'CarPlayMedia');
        mtBi.feedMediaPlayerState('PLAYING', 2010, 'ExternalDeviceBtA');
        await new Promise((res) => setTimeout(res, 120));
        const bi2 = mtBi.snapshot(2200, false);
        assert(bi2.source === 'Bluetooth' && bi2.title === 'SongB' && bi2.cover && bi2.cover.d[2] > 170 && bi2.cover.d[0] < 80,
            'switching to BT with PLAYING only must restore blue BT cover');
        // Switch BT -> CarPlay (PLAYING only, no metadata resend, no coverFile)
        mtBi.feedMediaPlayerState('PAUSED', 3000, 'ExternalDeviceBtA');
        mtBi.feedMediaPlayerState('PLAYING', 3010, 'CarPlayMedia');
        await new Promise((res) => setTimeout(res, 120));
        const bi3 = mtBi.snapshot(3200, false);
        assert(bi3.source === 'CarPlay' && bi3.title === 'SongA' && bi3.cover && bi3.cover.d[0] > 170 && bi3.cover.d[2] < 80,
            'switching back to CarPlay with PLAYING only must restore red CarPlay cover');
        mtBi.stop();

        // 6b. T037 Case 1: Other device plays 5 consecutive different covers -> paused device STILL restores original cover (both directions)
        for (const [devA, devB, srcA] of [['CarPlayMedia', 'ExternalDeviceBtA', 'CarPlay'], ['ExternalDeviceBtA', 'CarPlayMedia', 'Bluetooth']]) {
            const mtPin = new mtMod.MediaTracker();
            const aPng = makeNoisyPng(96, 200, 0);
            mtPin.feedMediaPlayerState('PLAYING', 1000, devA);
            mtPin.feedMediaPlayerMetadata([{ key: 3, value: 'PinnedA' }, { key: 5, value: 'ArtistA' }, { key: 18, value: aPng }], 1000, devA);
            await new Promise((res) => setTimeout(res, 110));
            const snapA0 = mtPin.snapshot(1150, false);
            assert(snapA0.cover && snapA0.cover.d[0] > 170 && snapA0.cover.d[2] < 80, 'device A must decode its initial red cover');
            const idA = snapA0.cover.id;
            mtPin.feedMediaPlayerState('PAUSED', 1200, devA);
            mtPin.feedMediaPlayerState('PLAYING', 1210, devB);
            for (let k = 1; k <= 5; k++) {
                const bPng = makeNoisyPng(96, 0, 170 + k * 8);
                mtPin.feedMediaPlayerMetadata([{ key: 3, value: 'Other' + k }, { key: 5, value: 'ArtistB' + k }, { key: 18, value: bPng }], 1300 + k * 120, devB);
                await new Promise((res) => setTimeout(res, 95));
            }
            assert(mtPin.coverCache.length <= 4, 'coverCache must stay strictly bounded <= 4, got ' + mtPin.coverCache.length);
            assert(mtPin._mpRawCoverBytes() <= 1024 * 1024, 'raw cover bytes must stay <= 1 MiB');
            mtPin.feedMediaPlayerState('PAUSED', 3000, devB);
            mtPin.feedMediaPlayerState('PLAYING', 3010, devA);
            await new Promise((res) => setTimeout(res, 100));
            const snapA1 = mtPin.snapshot(3150, false);
            assert.strictEqual(snapA1.source, srcA, 'resuming device A must restore its source');
            assert(snapA1.cover && snapA1.cover.id === idA && snapA1.cover.d[0] > 170 && snapA1.cover.d[2] < 80,
                'device A cover must survive 5 consecutive covers on device B without resend');
            assert.strictEqual(mtPin._coverOwnerInst, devA, 'device A cover owner must match');
            const revBeforeDup = snapA1.coverRev;
            mtPin.feedMediaPlayerState('PLAYING', 3200, devA);
            assert.strictEqual(mtPin.snapshot(3250, false).coverRev, revBeforeDup, 'repeated PLAYING must be idempotent');
            mtPin.stop();
        }

        // 6c. T037 Case 2: >1 MiB cover displaced within <60ms (0ms and 10ms) by another device -> B shows B's cover, switching back to A restores A's cover
        for (const delayMs of [0, 10]) {
            const mtFast = new mtMod.MediaTracker();
            const bSmallBlue = makeNoisyPng(96, 0, 200);
            mtFast.feedMediaPlayerState('PLAYING', 1000, 'CarPlayMedia');
            mtFast.feedMediaPlayerMetadata([{ key: 3, value: 'FastBigA' }, { key: 5, value: 'ArtistBigA' }, { key: 18, value: bigSinglePng }], 1000, 'CarPlayMedia');
            assert(mtFast._mpRawCoverBytes() <= 1024 * 1024, 'raw cover bytes must stay <= 1 MiB immediately on >1 MiB cover');
            if (delayMs > 0) await new Promise((res) => setTimeout(res, delayMs));
            mtFast.feedMediaPlayerState('PAUSED', 1010, 'CarPlayMedia');
            mtFast.feedMediaPlayerState('PLAYING', 1015, 'ExternalDeviceBtA');
            mtFast.feedMediaPlayerMetadata([{ key: 3, value: 'FastSmallB' }, { key: 5, value: 'ArtistB' }, { key: 18, value: bSmallBlue }], 1020, 'ExternalDeviceBtA');
            await new Promise((res) => setTimeout(res, 110));
            const snapB = mtFast.snapshot(1150, false);
            assert(snapB.source === 'Bluetooth' && snapB.cover && snapB.cover.d[2] > 170 && snapB.cover.d[0] < 80,
                'device B must show its blue cover without being overwritten by displaced A decode (delay=' + delayMs + 'ms)');
            mtFast.feedMediaPlayerState('PAUSED', 1200, 'ExternalDeviceBtA');
            mtFast.feedMediaPlayerState('PLAYING', 1210, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 110));
            const snapARec = mtFast.snapshot(1350, false);
            assert(snapARec.source === 'CarPlay' && snapARec.title === 'FastBigA' && snapARec.cover && snapARec.cover.d[0] > 170 && snapARec.cover.d[2] < 80,
                'switching back to CarPlay with PLAYING only must restore >1 MiB cover displaced at ' + delayMs + 'ms');
            assert.strictEqual(mtFast._coverOwnerInst, 'CarPlayMedia', 'restored CarPlay cover owner must match');
            assert(mtFast.coverCache.length <= 4 && mtFast._mpRawCoverBytes() <= 1024 * 1024, 'budgets must remain bounded after fast switch');
            mtFast.stop();
        }

        // 6d. T038: Bidirectional delayed-cover switch (B sends PLAYING + text-only first, then cover 100ms later) + same-source PLAYING safety
        for (const [devA, devB, srcA, srcB, delayMs] of [
            ['CarPlayMedia', 'ExternalDeviceBtA', 'CarPlay', 'Bluetooth', 10],
            ['ExternalDeviceBtA', 'CarPlayMedia', 'Bluetooth', 'CarPlay', 0],
        ]) {
            const mtDelay = new mtMod.MediaTracker();
            const bDelayedBlue = makeNoisyPng(96, 0, 200);
            mtDelay.feedMediaPlayerState('PLAYING', 1000, devA);
            mtDelay.feedMediaPlayerMetadata([{ key: 3, value: 'DelayBigA' }, { key: 5, value: 'ArtistDelayA' }, { key: 18, value: bigSinglePng }], 1000, devA);
            // Same-source repeated PLAYING must NOT cancel devA's valid pending decode
            mtDelay.feedMediaPlayerState('PLAYING', 1002, devA);
            assert(mtDelay._decodeTimer !== null && mtDelay._pendingDecode && mtDelay._pendingDecode.inst === devA,
                'same-source repeated PLAYING must keep pending decode active');
            if (delayMs > 0) await new Promise((res) => setTimeout(res, delayMs));
            mtDelay.feedMediaPlayerState('PAUSED', 1010, devA);
            mtDelay.feedMediaPlayerState('PLAYING', 1015, devB);
            mtDelay.feedMediaPlayerMetadata([{ key: 3, value: 'TextFirstB' }, { key: 5, value: 'ArtistB' }], 1020, devB);
            await new Promise((res) => setTimeout(res, 100));
            mtDelay.feedMediaPlayerMetadata([{ key: 3, value: 'TextFirstB' }, { key: 5, value: 'ArtistB' }, { key: 18, value: bDelayedBlue }], 1120, devB);
            await new Promise((res) => setTimeout(res, 100));
            const snapB = mtDelay.snapshot(1250, false);
            assert(snapB.source === srcB && snapB.title === 'TextFirstB' && snapB.cover && snapB.cover.d[2] > 170 && snapB.cover.d[0] < 80,
                'delayed-cover B must display blue cover');
            mtDelay.feedMediaPlayerState('PAUSED', 1300, devB);
            mtDelay.feedMediaPlayerState('PLAYING', 1310, devA);
            await new Promise((res) => setTimeout(res, 110));
            const snapARec = mtDelay.snapshot(1450, false);
            assert(snapARec.source === srcA && snapARec.title === 'DelayBigA' && snapARec.cover && snapARec.cover.d[0] > 170 && snapARec.cover.d[2] < 80,
                'resuming ' + devA + ' with PLAYING only after delayed-cover B must restore red cover');
            assert.strictEqual(mtDelay._coverOwnerInst, devA, 'restored owner must match ' + devA);
            assert(mtDelay.coverCache.length <= 4 && mtDelay._mpRawCoverBytes() <= 1024 * 1024, 'budgets must stay bounded');
            mtDelay.stop();
        }

        // 6e. T038: Explicit STOPPED or empty metadata cancels pending decode so stale cover never leaks onto B's text-only track
        for (const mode of ['stopped', 'empty']) {
            const mtStop = new mtMod.MediaTracker();
            mtStop.feedMediaPlayerState('PLAYING', 1000, 'CarPlayMedia');
            mtStop.feedMediaPlayerMetadata([{ key: 3, value: 'SoonStoppedA' }, { key: 5, value: 'ArtistA' }, { key: 18, value: bigSinglePng }], 1000, 'CarPlayMedia');
            if (mode === 'stopped') {
                mtStop.feedMediaPlayerState('STOPPED', 1005, 'CarPlayMedia');
            } else {
                mtStop.feedMediaPlayerMetadata([], 1005, 'CarPlayMedia');
                mtStop.feedMediaPlayerState('PAUSED', 1006, 'CarPlayMedia');
            }
            mtStop.feedMediaPlayerState('PLAYING', 1010, 'ExternalDeviceBtA');
            await new Promise((res) => setTimeout(res, 100));
            mtStop.feedMediaPlayerMetadata([{ key: 3, value: 'NoCoverB' }, { key: 5, value: 'ArtistB' }], 1110, 'ExternalDeviceBtA');
            const snapStopB = mtStop.snapshot(1150, false);
            assert.strictEqual(snapStopB.title, 'NoCoverB');
            assert.strictEqual(snapStopB.cover, null, 'explicit ' + mode + ' on A must cancel pending decode and never leak A cover onto B');
            mtStop.stop();
        }

        // 7. T036 Real ClusterRender client reconnect: same-title _replay sends 0 redundant marquee sub-rects; offline title change uploads new title
        const { ClusterRender: RealCr } = require(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'apps', 'redline', 'cluster_render_client'));
        const realAssetFPackets = [];
        let activeSock = null;
        const makeMockSock = () => {
            const s = new EventEmitter();
            s.write = (buf) => {
                if (Buffer.isBuffer(buf) && buf.length >= 9 && buf[4] === 0x46) {
                    const ref = buf.readUInt32LE(5);
                    realAssetFPackets.push({ ref, bytes: buf.length });
                }
                return true;
            };
            s.destroy = () => {};
            return s;
        };
        const emitHello = (s) => {
            const body = Buffer.from(JSON.stringify({ ev: 'hello', proto: 1, targets: 'panel:1920x720,hud:800x480', host_layers: 1, host_mask: 1, render_state: 1 }), 'utf8');
            const msg = Buffer.alloc(5 + body.length);
            msg.writeUInt32LE(body.length + 1, 0);
            msg[4] = 0x4a;
            body.copy(msg, 5);
            s.emit('data', msg);
        };
        class SimRealCr extends RealCr {
            _open() {
                if (this.closed || this.sock) return;
                activeSock = makeMockSock();
                this.sock = activeSock;
                this.blocked = false;
                this.connected = false;
                this.inbuf = Buffer.alloc(0);
                activeSock.on('data', (d) => { if (this.sock === activeSock) this._data(d); });
                activeSock.on('drain', () => { if (this.sock === activeSock) { this.blocked = false; this._pump(); } });
                activeSock.on('close', () => {
                    if (this.sock !== activeSock) return;
                    const wasReady = this.ready;
                    this.sock = null;
                    this.ready = false;
                    this.connected = false;
                    this.pendingFrames.clear();
                    if (wasReady) this.emit('disconnected');
                });
                this.connected = true;
                this._send({ op: 'hello', app: this.app, proto: 1 });
                this._replay(false);
                emitHello(activeSock);
            }
        }
        const rReal = new OverlayRenderer({ allowPanel: true, ClusterRender: SimRealCr });
        rReal.connect();
        rReal.render(makeModel(), baseSettings, 1000);
        const mg = rReal._marqueeGpu;
        assert(mg && mg.visible, 'real ClusterRender must activate and reveal GPU marquee');
        const initCount = realAssetFPackets.filter((p) => p.ref === mg.assetRef).length;
        assert.strictEqual(initCount, 1, 'initial render must emit exactly 1 marquee F packet');
        // Disconnect & reconnect with SAME title -> _replay sends 1 whole frame; render() must send 0 extra sub-rect packets!
        realAssetFPackets.length = 0;
        activeSock.emit('close');
        assert.strictEqual(mg.visible, false, 'disconnect must hide GPU marquee');
        rReal.cr._open();
        const afterReplayCount = realAssetFPackets.filter((p) => p.ref === mg.assetRef).length;
        assert.strictEqual(afterReplayCount, 1, '_replay must emit 1 whole asset F packet');
        rReal.render(makeModel(), baseSettings, 2000);
        const afterSameRenderCount = realAssetFPackets.filter((p) => p.ref === mg.assetRef).length;
        assert.strictEqual(afterSameRenderCount, 1, 'same-title render after _replay must emit 0 redundant marquee sub-rect uploads');
        assert.strictEqual(mg.visible, true, 'same-title GPU marquee must reveal after _replay drains');
        // Disconnect & reconnect with NEW title changed offline -> must upload 1 new sub-rect after _replay
        realAssetFPackets.length = 0;
        activeSock.emit('close');
        rReal.cr._open();
        rReal.render(makeModel({ media: { title: secondTitle, titleSinceMs: 3000 } }), baseSettings, 3000);
        const afterChangedCount = realAssetFPackets.filter((p) => p.ref === mg.assetRef).length;
        assert.strictEqual(afterChangedCount, 2, 'offline title change must upload new sub-rect after _replay');
        assert.strictEqual(mg.visible, true, 'offline-changed GPU marquee must reveal once drained');
        rReal.close();

        // 8. app.json must keep default 192 MB budget (no memoryKB override), brakeIndicator default 'off', and synced 0.10.12 / 1.2.27 / 2.9.19 / 2.9.15 versions
        const appSpec2 = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        assert.strictEqual(appSpec2.memoryKB, undefined, 'app.json must NOT set memoryKB override');
        assert.strictEqual(appSpec2.version, '0.10.12', 'app.json version must be 0.10.12');
        assert.strictEqual(appSpec2.requires['cockpit-fullview'], '1.2.27', 'app.json must require cockpit-fullview 1.2.27');
        assert.strictEqual(appSpec2.requires['waze-on-cluster'], '2.9.19', 'app.json must require waze-on-cluster 2.9.19');
        assert.strictEqual(appSpec2.requires['cluster-render'], '2.9.15', 'app.json must require cluster-render 2.9.15');
        const brakeItem = appSpec2.settings.find((it) => it && it.key === 'brakeIndicator');
        assert.strictEqual(brakeItem && brakeItem.default, 'off', 'brakeIndicator default in app.json must be off');
        r.close();
    });

    await test('C044 media refetch dedupe, AA->CarPlay switch, cover_diag privacy & brakeIndicator demand', async () => {
        const { MediaTracker, setCoverDiagProbe } = require(path.join(APP_DIR, 'media_tracker'));
        const { SignalHub } = require(path.join(APP_DIR, 'signals'));

        // 1. Virtual clock check: repeated PLAYING & lyric updates do NOT delay or restart 1-cycle refetch
        const realSetTimeout = global.setTimeout;
        const realClearTimeout = global.clearTimeout;
        const realNow = Date.now;
        let vNow = 100000;
        let nextId = 1;
        const timers = new Map();
        const queries = [];
        const diagEvents = [];
        setCoverDiagProbe((ev) => diagEvents.push(ev));
        Date.now = () => vNow;
        global.setTimeout = (fn, ms) => {
            const id = nextId++;
            timers.set(id, { fn, at: vNow + (ms || 0) });
            return { id, unref() {} };
        };
        global.clearTimeout = (t) => { if (t && t.id) timers.delete(t.id); };
        const advanceTo = async (targetMs) => {
            while (true) {
                let earliest = null;
                let earliestId = null;
                for (const [id, entry] of timers.entries()) {
                    if (entry.at <= targetMs && (!earliest || entry.at < earliest.at)) {
                        earliest = entry;
                        earliestId = id;
                    }
                }
                if (!earliest) break;
                timers.delete(earliestId);
                vNow = earliest.at;
                earliest.fn();
                await Promise.resolve();
            }
            vNow = targetMs;
        };
        try {
            const mt = new MediaTracker({});
            mt._hmiSub = { proxy: { getValue: (k) => { queries.push({ ch: 'hmi', k, at: vNow }); return Promise.resolve(null); } } };
            mt._mpSubs = [{ inst: 'CarPlayMedia', sub: { proxy: { getValue: (k) => { queries.push({ ch: 'mp', k, at: vNow }); return Promise.resolve(null); } } } }];
            mt.feedHmiMetadata({ firstLineText: 'QWER', firstLineType: 1, secondLineText: 'MANITO', secondLineType: 2 }, vNow);
            // Repeated PLAYING with slot.meta === null -> nometa query fires promptly on CarPlayMedia without HMI coverArt pull!
            mt.feedMediaPlayerState(1, vNow, 'CarPlayMedia');
            await advanceTo(vNow + 250);
            mt.feedMediaPlayerState(1, vNow, 'CarPlayMedia');
            await advanceTo(100600);
            const nometaQ = queries.filter((q) => q.ch === 'mp');
            assert.strictEqual(nometaQ.length, 1, 'repeated PLAYING must not delay or duplicate first 450ms nometa query');
            assert.strictEqual(nometaQ[0].at, 100450, 'first query must fire at 450ms even after repeated PLAYING');
            assert.strictEqual(queries.filter((q) => q.ch === 'hmi' && q.at >= 100450).length, 0, 'nometa query must NOT pull old HMI coverArt');

            // First valid metadata arrives with same artist (QWER) and NO cover -> allowed to open 1 real 4-stage cycle
            queries.length = 0;
            mt.feedMediaPlayerMetadata([{ key: 3, value: 'T.B.H' }, { key: 5, value: 'QWER' }], vNow, 'CarPlayMedia');
            await advanceTo(vNow + 5200);
            const mpTimes = queries.filter((q) => q.ch === 'mp').map((q) => q.at - 100600);
            assert.deepStrictEqual(mpTimes, [450, 1800, 3200, 5000], 'first valid metadata must run exactly 4 stages: ' + JSON.stringify(mpTimes));
            // Coverless track after cycle completes -> repeated PLAYING and lyric updates trigger 0 extra queries
            queries.length = 0;
            mt.feedMediaPlayerState(1, vNow, 'CarPlayMedia');
            mt.feedMediaPlayerMetadata([{ key: 3, value: 'Lyric line 2' }, { key: 5, value: 'QWER' }], vNow, 'CarPlayMedia');
            await advanceTo(vNow + 6000);
            assert.strictEqual(queries.length, 0, 'exhausted coverless track must NOT restart polling on repeat PLAYING or lyrics');

            // cover_diag privacy & allowlist verification (must NOT leak titles, artists, paths, URIs, or raw bytes)
            mt.feedHmiCoverArt({ sink: 1, coverArt: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), uri: 'file:///secret/QWER/T.B.H.jpg' });
            const diagDump = JSON.stringify(diagEvents);
            assert.ok(diagEvents.length > 0, 'cover_diag must emit allowlisted events while recording');
            assert.ok(!diagDump.includes('T.B.H') && !diagDump.includes('MANITO') && !diagDump.includes('Lyric line 2') && !diagDump.includes('/secret/'), 'cover_diag must NEVER leak title, artist, lyrics, or URI path');
            assert.ok(diagEvents.every((e) => ['none', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'unknown'].indexOf(e.magic) >= 0), 'cover_diag magic must be allowlisted enum');
            mt.stop();

            // T041: With old HMI cover present (_coverOwnerInst===''), switching to slot.meta===null CarPlayMedia
            // MUST still trigger nometa currentItemMetadata queries, update title, clear mismatched old cover, and refetch.
            const { Canvas } = require(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'canvas'));
            const cv32 = new Canvas(32, 32);
            cv32.fillRect(0, 0, 32, 32, '#ff0000');
            const hmiPng = cv32.png();
            const qWithCover = [];
            let returnNewMeta = false;
            const mtCov = new MediaTracker({});
            mtCov._hmiSub = { proxy: { getValue: () => Promise.resolve(null) } };
            mtCov._mpSubs = [{ inst: 'CarPlayMedia', sub: { proxy: { getValue: (k) => {
                qWithCover.push({ k, at: vNow });
                if (returnNewMeta && k === 'currentItemMetadata') {
                    return Promise.resolve([{ key: 3, value: 'NewSong' }, { key: 5, value: 'NewArtist' }]);
                }
                return Promise.resolve(null);
            } } } }];
            mtCov.feedHmiMetadata({ firstLineText: 'OldTrack', firstLineType: 3, secondLineText: 'OldArtist', secondLineType: 1 }, vNow);
            mtCov.feedHmiCoverArt({ totalSize: hmiPng.length, offset: 0, coverArt: hmiPng }, true);
            assert.ok(mtCov.cover && mtCov._coverOwnerInst === '', 'setup must have old HMI cover with empty ownerInst');
            const tStart = vNow;
            for (let k = 0; k < 6; k++) {
                mtCov.feedMediaPlayerState(1, vNow, 'CarPlayMedia');
                await advanceTo(vNow + 950);
            }
            assert.ok(qWithCover.length >= 1, 'old HMI cover must NOT block nometa query on CarPlayMedia');
            assert.strictEqual(qWithCover[0].at, tStart + 450, 'nometa query must fire promptly at 450ms even with old HMI cover');
            // Now deliver first valid metadata for a different track with no cover -> clears stale HMI cover & opens cover cycle
            qWithCover.length = 0;
            returnNewMeta = true;
            mtCov.feedMediaPlayerMetadata([{ key: 3, value: 'NewSong' }, { key: 5, value: 'NewArtist' }], vNow, 'CarPlayMedia');
            assert.strictEqual(mtCov.mpMeta && mtCov.mpMeta.title, 'NewSong', 'first valid metadata must update title');
            assert.strictEqual(mtCov.cover === null, true, 'mismatched old HMI cover must clear when new track arrives without cover');
            await advanceTo(vNow + 5200);
            assert.strictEqual(qWithCover.length, 4, 'first valid metadata must run 4-stage cover refetch cycle');
            mtCov.stop();
        } finally {
            setCoverDiagProbe(null);
            Date.now = realNow;
            global.setTimeout = realSetTimeout;
            global.clearTimeout = realClearTimeout;
        }

        // 2. brakeIndicator demand coupling: missing key -> off, explicit bar_num/bar_only -> on, HUD-only brake -> on, forceAll -> on
        const mkHub = () => new SignalHub({ log: { info() {}, warn() {} }, settings: { get: () => undefined } });
        const hub = mkHub();
        const dMissing = hub.syncDemand({ enabled: true, displayTarget: 'cluster', vehicle: 'phev', widgetTrip: false }, {});
        assert.strictEqual(dMissing.brakeUds, false, 'missing brakeIndicator must default to off (no DSC UDS polling)');
        assert.strictEqual(dMissing.effReason, false, 'missing brakeIndicator with no trip panel must not poll effReason');
        assert.strictEqual(hub.syncDemand({ enabled: true, brakeIndicator: 'off', displayTarget: 'cluster' }, {}).brakeUds, false);
        assert.strictEqual(hub.syncDemand({ enabled: true, brakeIndicator: 'bar_num', displayTarget: 'cluster' }, {}).brakeUds, true);
        assert.strictEqual(hub.syncDemand({ enabled: true, brakeIndicator: 'bar_only', displayTarget: 'cluster' }, {}).brakeUds, true);
        assert.strictEqual(hub.syncDemand({ enabled: true, brakeIndicator: 'off', displayTarget: 'hud', hudLine1: 'brake' }, {}).brakeUds, true, 'HUD-only brake readout must keep brakeUds enabled');
        assert.strictEqual(hub.syncDemand({ enabled: true, brakeIndicator: 'off', displayTarget: 'hud', hudLine1: 'brake', iceChargeBar: false, vehicle: 'phev', widgetTrip: false }, {}).effReason, false, 'iceChargeBar=false must disable effReason polling');
        assert.strictEqual(hub.syncDemand({ enabled: true, brakeIndicator: 'bar_num', displayTarget: 'cluster', iceChargeBar: true, vehicle: 'phev', widgetTrip: false }, {}).effReason, true, 'iceChargeBar=true + brakeIndicator on must enable effReason');
        assert.strictEqual(hub.syncDemand({ enabled: true, brakeIndicator: 'off', displayTarget: 'cluster' }, { diagVisible: true }).brakeUds, true, 'forceAll (diagVisible) must override brakeIndicator=off');
    });

    await test('v0.10.4 regressions: coverFile repeat-PLAYING dedupe, crash trace recovery & clipped lane upscale cap', async () => {
        const { MediaTracker } = require(path.join(APP_DIR, 'media_tracker'));
        const { DiagRecorder } = require(path.join(APP_DIR, 'diag_recorder'));
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { Canvas: KitCanvas } = require(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'canvas'));

        // 1. media_tracker: repeat PLAYING + lyric update on loaded coverFile must NOT re-read disk or bump _trackGen
        const tmpCov = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-covfile-'));
        try {
            const cv = new KitCanvas(32, 32);
            cv.fillRect(0, 0, 32, 32, '#2288ff');
            const png1 = cv.png();
            const f1 = path.join(tmpCov, 'cover1.png');
            const f2 = path.join(tmpCov, 'cover2.png');
            fs.writeFileSync(f1, png1);
            fs.writeFileSync(f2, png1);
            const mt = new MediaTracker({});
            let loadCalls = 0;
            const origLoad = mt._loadCoverFile.bind(mt);
            mt._loadCoverFile = (...args) => { loadCalls++; return origLoad(...args); };
            const u1 = 'file://' + f1;
            const u2 = 'file://' + f2;
            const waitCover = () => new Promise((resolve) => {
                let tries = 0;
                const poll = () => {
                    if ((mt.cover && mt._mpInstances.CarPlayMedia && mt._mpInstances.CarPlayMedia.meta && mt._mpInstances.CarPlayMedia.meta.coverKey) || tries++ >= 40) return resolve();
                    setTimeout(poll, 10);
                };
                poll();
            });
            mt.feedMediaPlayerMetadata([{ key: 3, value: 'Song A' }, { key: 5, value: 'Artist A' }, { key: 'COVER_ART', value: u1 }], 1000, 'CarPlayMedia');
            mt.feedMediaPlayerState(1, 1050, 'CarPlayMedia');
            await waitCover();
            assert.ok(mt.cover && mt._coverOwnerInst === 'CarPlayMedia', 'initial coverFile must load and assign ownerInst');
            const initialLoads = loadCalls;
            const genBefore = mt._trackGen;
            const keyBefore = mt._mpInstances.CarPlayMedia.meta.coverKey;
            assert.ok(keyBefore, 'loaded coverFile must record coverKey on slot.meta');
            // Lyric update keeps coverKey; repeat PLAYING heartbeats do NOT reload or bump _trackGen
            mt.feedMediaPlayerMetadata([{ key: 3, value: 'Lyric Line 2' }, { key: 5, value: 'Artist A' }, { key: 'COVER_ART', value: u1 }], 2000, 'CarPlayMedia');
            assert.strictEqual(mt._mpInstances.CarPlayMedia.meta.coverKey, keyBefore, 'lyric update must preserve coverKey for same coverFile');
            mt.feedMediaPlayerState(1, 2100, 'CarPlayMedia');
            mt.feedMediaPlayerState(1, 2500, 'CarPlayMedia');
            assert.strictEqual(loadCalls, initialLoads, 'repeat PLAYING on loaded coverFile must NOT call _loadCoverFile again');
            assert.strictEqual(mt._trackGen, genBefore, 'repeat PLAYING on loaded coverFile must NOT bump _trackGen');
            // Even after LRU cache eviction, repeat PLAYING while cover is active must NOT re-read disk
            mt.coverCache = [];
            mt.feedMediaPlayerState(1, 2600, 'CarPlayMedia');
            assert.strictEqual(loadCalls, initialLoads, 'evicted cache must NOT cause repeat PLAYING storm while cover is active');
            // Changing coverFile clears old coverKey and triggers new load
            mt.feedMediaPlayerMetadata([{ key: 3, value: 'Song B' }, { key: 5, value: 'Artist A' }, { key: 'COVER_ART', value: u2 }], 3000, 'CarPlayMedia');
            assert.notStrictEqual(mt._mpInstances.CarPlayMedia.meta.coverKey, keyBefore, 'coverFileChanged must not keep old coverKey');
            assert.ok(loadCalls > initialLoads, 'coverFileChanged must load new coverFile');
            await waitCover();
            mt.stop();
        } finally {
            fs.rmSync(tmpCov, { recursive: true, force: true });
        }

        // 2. diag_recorder: session-scoped pre-crash frames, clean sleep/manual stops & accurate elapsed duration
        const tmpDiag = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-diag-rec-'));
        try {
            const framesDir = path.join(tmpDiag, 'frames');
            const tracePath = path.join(tmpDiag, 'trace.jsonl');
            const pcDir = path.join(tmpDiag, 'frames_pre_crash');
            fs.mkdirSync(framesDir, { recursive: true });
            const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

            // 2a. Legacy fallback (no session_state.json) interrupted trace with session-tagged frames
            const sidLegacy = '1111111111111111';
            const sidOther = '9999999999999999';
            fs.writeFileSync(path.join(framesDir, 'lane_1000_' + sidLegacy + '.png'), fakePng);
            fs.writeFileSync(path.join(framesDir, 'cid_1001_' + sidLegacy + '.png'), fakePng);
            fs.writeFileSync(path.join(framesDir, 'lane_1002_' + sidOther + '.png'), fakePng);
            fs.writeFileSync(path.join(framesDir, 'ignore_me.txt'), 'nope');
            fs.writeFileSync(tracePath, [
                JSON.stringify({ ts: 1000000, k: 'rec_start', d: { version: '0.10.3' } }),
                JSON.stringify({ ts: 1060000, k: 'snap', d: { speed: 40 } }),
                JSON.stringify({ ts: 1120000, k: 'shutdown', d: { reason: 'MainApp' } }),
            ].join('\n') + '\n', 'utf8');
            const dr1 = new DiagRecorder({ diagDir: tmpDiag, tracePath, framesDir, shmDir: path.join(tmpDiag, 'shm') });
            dr1.active = true;
            dr1.session = sidLegacy;
            dr1.recordShutdownSnapshot({ reason: 'MainApp' }, null, 1120000);
            assert.ok(fs.existsSync(path.join(pcDir, 'lane_1000_' + sidLegacy + '.png')), 'shutdown snapshot must preserve matching session lane_*.png');
            assert.ok(fs.existsSync(path.join(pcDir, 'cid_1001_' + sidLegacy + '.png')), 'shutdown snapshot must preserve matching session cid_*.png');
            assert.ok(!fs.existsSync(path.join(pcDir, 'lane_1002_' + sidOther + '.png')), 'shutdown snapshot must NOT copy frames from another session');
            assert.ok(!fs.existsSync(path.join(pcDir, 'ignore_me.txt')), 'non-png files must NOT be copied to frames_pre_crash');

            const dr2 = new DiagRecorder({ diagDir: tmpDiag, tracePath, framesDir, shmDir: path.join(tmpDiag, 'shm') });
            dr2.start(1180000);
            const stRec = dr2.getStatus(1240000);
            assert.strictEqual(stRec.recovered, true, 'interrupted prior trace must set recovered=true');
            assert.strictEqual(stRec.priorStartTs, 1000000, 'must carry forward priorStartTs');
            assert.ok(stRec.priorSegments >= 1, 'must report priorSegments >= 1');
            assert.strictEqual(stRec.totalElapsedSec, 240, 'totalElapsedSec must span from priorStartTs');
            assert.strictEqual(stRec.preCrashFrames, 0, 'legacy fallback without prior.session must not claim unverified frames');
            dr2.stop('manual', 1240000);
            assert.strictEqual(dr2.getStatus(1250000).recovered, false, 'manual stop must clear recovered flag');

            // 2b. Clean vehicle_sleep must NOT be reported as a crash 1 hour later
            const drSleep = new DiagRecorder({ diagDir: tmpDiag, tracePath, framesDir, shmDir: path.join(tmpDiag, 'shm') });
            drSleep.start(2000000);
            fs.writeFileSync(path.join(framesDir, 'lane_2000_' + drSleep.session + '.png'), fakePng);
            drSleep.stop('vehicle_sleep', 2060000);
            const drAfterSleep = new DiagRecorder({ diagDir: tmpDiag, tracePath, framesDir, shmDir: path.join(tmpDiag, 'shm') });
            drAfterSleep.start(2060000 + 3600000);
            const stAfterSleep = drAfterSleep.getStatus(2060000 + 3600000);
            assert.strictEqual(stAfterSleep.recovered, false, 'vehicle_sleep must NOT trigger crash recovery');
            assert.strictEqual(stAfterSleep.totalElapsedSec, 0, 'session after vehicle_sleep must start elapsed at 0');
            assert.strictEqual(stAfterSleep.preCrashFrames, 0, 'session after vehicle_sleep must have 0 preCrashFrames');
            drAfterSleep.stop('manual', 2060000 + 3605000);

            // 2c. Manual stop A -> 1h gap -> B starts at T+3600 -> B interrupted at T+3620 -> C reports 20s (NOT 3620s) & only B's frame
            const drB = new DiagRecorder({ diagDir: tmpDiag, tracePath, framesDir, shmDir: path.join(tmpDiag, 'shm') });
            const bStart = 2060000 + 3600000 + 3600000;
            drB.start(bStart);
            const sidB = drB.session;
            fs.writeFileSync(path.join(framesDir, 'lane_3000_' + sidB + '.png'), fakePng);
            drB.recordShutdownSnapshot({}, null, bStart + 20000);
            drB.stop('shutdown', bStart + 20000);
            const drC = new DiagRecorder({ diagDir: tmpDiag, tracePath, framesDir, shmDir: path.join(tmpDiag, 'shm') });
            drC.start(bStart + 20000);
            const stC = drC.getStatus(bStart + 20000);
            assert.strictEqual(stC.recovered, true, 'session after shutdown must recover');
            assert.strictEqual(stC.totalElapsedSec, 20, 'elapsed after B shutdown must be 20s, not spanning past A');
            assert.strictEqual(stC.preCrashFrames, 1, 'must preserve only B frame');
            assert.ok(fs.existsSync(path.join(pcDir, 'lane_3000_' + sidB + '.png')));
            // P1-1: exportLogs order stops recovered C with 'manual' BEFORE packing -> MUST retain B's frames!
            drC.stop('manual', bStart + 25000);
            const stAfterC = JSON.parse(fs.readFileSync(path.join(tmpDiag, 'session_state.json'), 'utf8'));
            assert.strictEqual(stAfterC.exportPreCrashSession, sidB, 'manual stop of recovered chain must retain exportPreCrashSession for exportLogs');
            assert.ok(fs.existsSync(path.join(pcDir, 'lane_3000_' + sidB + '.png')), 'manual stop of recovered chain must keep frames_pre_crash until next start()');
            // Starting a NEW independent recording D must wipe frames_pre_crash and exportPreCrashSession
            const drD = new DiagRecorder({ diagDir: tmpDiag, tracePath, framesDir, shmDir: path.join(tmpDiag, 'shm') });
            drD.start(bStart + 30000);
            assert.strictEqual(fs.readdirSync(pcDir).length, 0, 'new independent start() must clear frames_pre_crash');
            assert.strictEqual(drD.getStatus(bStart + 30000).recovered, false, 'new independent start() must not recover after manual stop');
            drD.stop('manual', bStart + 35000);

            // 2e (P1-2). Consecutive hard crashes A -> B -> C (no shutdown hook!) must prefer latest interrupted session B over A
            const drH1 = new DiagRecorder({ diagDir: tmpDiag, tracePath, framesDir, shmDir: path.join(tmpDiag, 'shm') });
            const hStart = bStart + 100000;
            drH1.start(hStart);
            const sidH1 = drH1.session;
            fs.writeFileSync(path.join(framesDir, 'cid_5001_' + sidH1 + '.png'), fakePng);
            // Simulate hard SIGKILL on A (active remains true in session_state.json)
            const drH2 = new DiagRecorder({ diagDir: tmpDiag, tracePath, framesDir, shmDir: path.join(tmpDiag, 'shm') });
            drH2.start(hStart + 20000);
            const sidH2 = drH2.session;
            assert.strictEqual(drH2._preCrashSession, sidH1, 'B must recover A frame after A hard crash');
            fs.writeFileSync(path.join(framesDir, 'cid_5021_' + sidH2 + '.png'), fakePng);
            // Simulate hard SIGKILL on B (active remains true in session_state.json)
            const drH3 = new DiagRecorder({ diagDir: tmpDiag, tracePath, framesDir, shmDir: path.join(tmpDiag, 'shm') });
            drH3.start(hStart + 40000);
            const stH3 = drH3.getStatus(hStart + 40000);
            assert.strictEqual(stH3.recovered, true);
            assert.strictEqual(stH3.priorSegments, 2);
            assert.strictEqual(stH3.totalElapsedSec, 40);
            assert.strictEqual(drH3._preCrashSession, sidH2, 'C must prefer latest interrupted session B over older A');
            assert.ok(fs.existsSync(path.join(pcDir, 'cid_5021_' + sidH2 + '.png')), 'C must snapshot B frame');
            assert.ok(!fs.existsSync(path.join(pcDir, 'cid_5001_' + sidH1 + '.png')), 'C must not keep older A frame in place of B');
            // And if B had only a 0-byte (incomplete) PNG and crashed, C MUST preserve A's verified snapshot & marker!
            const drH4 = new DiagRecorder({ diagDir: tmpDiag, tracePath, framesDir, shmDir: path.join(tmpDiag, 'shm') });
            drH4.start(hStart + 60000);
            const sidH4 = drH4.session;
            fs.writeFileSync(path.join(framesDir, 'cid_6001_' + sidH4 + '.png'), Buffer.alloc(0));
            const drH5 = new DiagRecorder({ diagDir: tmpDiag, tracePath, framesDir, shmDir: path.join(tmpDiag, 'shm') });
            drH5.start(hStart + 80000);
            const stH5 = drH5.getStatus(hStart + 80000);
            assert.strictEqual(drH5._preCrashSession, sidH2, '0-byte crash frame in B must keep previous verified A marker');
            assert.strictEqual(stH5.preCrashFrames, 1, '0-byte crash frame in B must NOT delete previous verified A snapshot');
            assert.ok(fs.existsSync(path.join(pcDir, 'cid_5021_' + sidH2 + '.png')), 'previous verified A PNG must remain intact');
            drH5.stop('manual', hStart + 85000);
        } finally {
            fs.rmSync(tmpDiag, { recursive: true, force: true });
        }

        // 2d. media_tracker: 5 rapid lyric updates during an in-flight 80ms coverFile decode share 1 read & 1 decode;
        //     explicit same-artist track change (new album, same overwritten path red -> green) updates cover.
        {
            const net = require('net');
            const tmpIn = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-covinflight-'));
            const sockPath = process.platform === 'win32'
                ? ('\\\\.\\pipe\\cockpit-cov-inflight-' + process.pid + '-' + Date.now())
                : path.join(tmpIn, 'cover.sock');
            const cvR = new KitCanvas(24, 24); cvR.fillRect(0, 0, 24, 24, '#ee2222'); const redPng = cvR.png();
            const cvG = new KitCanvas(24, 24); cvG.fillRect(0, 0, 24, 24, '#11cc44'); const greenPng = cvG.png();
            const covFile = path.join(tmpIn, 'art.png');
            fs.writeFileSync(covFile, redPng);
            let decodeReqs = 0;
            const srvIn = net.createServer((conn) => {
                const chunks = []; let total = 0; let expected = 0;
                conn.on('data', (c) => {
                    chunks.push(c); total += c.length;
                    if (!expected && total >= 16) {
                        const h = Buffer.concat(chunks, total);
                        expected = 16 + h.readUInt32LE(8);
                    }
                    if (expected && total >= expected) {
                        decodeReqs++;
                        const req = Buffer.concat(chunks, total);
                        const outSide = req.readUInt16LE(4);
                        const isGreen = req.equals(Buffer.concat([req.slice(0, 16), greenPng]));
                        setTimeout(() => {
                            const resp = Buffer.alloc(20 + outSide * outSide * 4);
                            resp.writeUInt32LE(0x314F5643, 0);
                            resp.writeUInt16LE(0, 4);
                            resp.writeUInt16LE(outSide, 6);
                            resp[8] = isGreen ? 17 : 238; resp[9] = isGreen ? 204 : 34; resp[10] = isGreen ? 68 : 34; resp[11] = 2;
                            resp.writeUInt16LE(24, 12); resp.writeUInt16LE(24, 14);
                            resp.writeUInt32LE(outSide * outSide * 4, 16);
                            for (let i = 20; i < resp.length; i += 4) {
                                resp[i] = resp[8]; resp[i + 1] = resp[9]; resp[i + 2] = resp[10]; resp[i + 3] = 255;
                            }
                            conn.end(resp);
                        }, 80);
                    }
                });
            });
            await new Promise((resolve) => srvIn.listen(sockPath, resolve));
            try {
                const mtIn = new MediaTracker({});
                mtIn._coverSockPath = sockPath;
                let loadCalls = 0;
                const origLoad = mtIn._loadCoverFile.bind(mtIn);
                mtIn._loadCoverFile = (...args) => { loadCalls++; return origLoad(...args); };
                const uri = 'file://' + covFile;
                mtIn.feedMediaPlayerMetadata([{ key: 3, value: 'Track 1' }, { key: 5, value: 'Artist X' }, { key: 7, value: 'Album 1' }, { key: 'COVER_ART', value: uri }], 1000, 'CarPlayMedia');
                for (let k = 1; k <= 5; k++) {
                    mtIn.feedMediaPlayerMetadata([{ key: 3, value: 'Lyric ' + k }, { key: 5, value: 'Artist X' }, { key: 7, value: 'Album 1' }, { key: 'COVER_ART', value: uri }], 1000 + k * 5, 'CarPlayMedia');
                }
                const waitRed = () => new Promise((resolve) => {
                    let t = 0; const p = () => { if ((mtIn.cover && mtIn.cover.d[0] === 238) || t++ >= 50) return resolve(); setTimeout(p, 15); }; p();
                });
                await waitRed();
                assert.strictEqual(loadCalls, 1, '5 lyric updates during in-flight coverFile decode must trigger only 1 _loadCoverFile call');
                assert.strictEqual(decodeReqs, 1, '5 lyric updates during in-flight coverFile decode must send only 1 decode request');
                assert.strictEqual(mtIn.cover && mtIn.cover.d[0], 238, 'initial cover must be red');

                // Same artist, new album (key 7), same file path overwritten from red -> green
                fs.writeFileSync(covFile, greenPng);
                mtIn.feedMediaPlayerMetadata([{ key: 3, value: 'Track 2' }, { key: 5, value: 'Artist X' }, { key: 7, value: 'Album 2' }, { key: 'COVER_ART', value: uri }], 2000, 'CarPlayMedia');
                const waitGreen = () => new Promise((resolve) => {
                    let t = 0; const p = () => { if ((mtIn.cover && mtIn.cover.d[1] === 204) || t++ >= 50) return resolve(); setTimeout(p, 15); }; p();
                });
                await waitGreen();
                assert.strictEqual(mtIn.cover && mtIn.cover.d[1], 204, 'explicit track change with overwritten same-path file must update red -> green');

                // P1-3: Same artist, same album, same coverFile: time reset fires FIRST -> file overwritten green -> red -> new title arrives
                mtIn.feedMediaPlayerTime({ elapsed: 100, total: 180 }, 3000, 'CarPlayMedia');
                mtIn.feedMediaPlayerTime({ elapsed: 0, total: 180 }, 3100, 'CarPlayMedia');
                await new Promise((resolve) => setTimeout(resolve, 140));
                const loadsBeforeOverwrite = loadCalls;
                fs.writeFileSync(covFile, redPng);
                mtIn.feedMediaPlayerMetadata([{ key: 3, value: 'Track 3' }, { key: 5, value: 'Artist X' }, { key: 7, value: 'Album 2' }, { key: 'COVER_ART', value: uri }], 3500, 'CarPlayMedia');
                await waitRed();
                assert.strictEqual(mtIn.cover && mtIn.cover.d[0], 238, 'time-reset then overwrite then new title (same album/path) must update green -> red');
                const loadsAfterTitle = loadCalls;
                assert.strictEqual(loadsAfterTitle, loadsBeforeOverwrite + 1, 'must perform 1 bounded post-reset re-read');
                // Subsequent lyrics inside the 4s window must NOT re-read again
                mtIn.feedMediaPlayerMetadata([{ key: 3, value: 'Track 3 Lyric 2' }, { key: 5, value: 'Artist X' }, { key: 7, value: 'Album 2' }, { key: 'COVER_ART', value: uri }], 3600, 'CarPlayMedia');
                mtIn.feedMediaPlayerMetadata([{ key: 3, value: 'Track 3 Lyric 3' }, { key: 5, value: 'Artist X' }, { key: 7, value: 'Album 2' }, { key: 'COVER_ART', value: uri }], 3700, 'CarPlayMedia');
                assert.strictEqual(loadCalls, loadsAfterTitle, 'follow-up lyrics after post-reset re-read must trigger 0 extra loads');
                // P1-3 (T046 Order 1): reset -> +100ms new title (still old file) -> +400ms overwrite red -> lyric
                fs.writeFileSync(covFile, greenPng);
                mtIn.feedMediaPlayerMetadata([{ key: 3, value: 'Track 4' }, { key: 5, value: 'Artist X' }, { key: 7, value: 'Album 3' }, { key: 'COVER_ART', value: uri }], 4000, 'CarPlayMedia');
                const waitGreen2 = () => new Promise((resolve) => {
                    let t = 0; const p = () => { if ((mtIn.cover && mtIn.cover.d[1] === 204) || t++ >= 50) return resolve(); setTimeout(p, 15); }; p();
                });
                await waitGreen2();
                assert.strictEqual(mtIn.cover && mtIn.cover.d[1], 204);
                mtIn.feedMediaPlayerTime({ elapsed: 100, total: 180 }, 4100, 'CarPlayMedia');
                mtIn.feedMediaPlayerTime({ elapsed: 0, total: 180 }, 4200, 'CarPlayMedia');
                await new Promise((resolve) => setTimeout(resolve, 100));
                mtIn.feedMediaPlayerMetadata([{ key: 3, value: 'Track 5' }, { key: 5, value: 'Artist X' }, { key: 7, value: 'Album 3' }, { key: 'COVER_ART', value: uri }], 4300, 'CarPlayMedia');
                await new Promise((resolve) => setTimeout(resolve, 400));
                fs.writeFileSync(covFile, redPng);
                mtIn.feedMediaPlayerMetadata([{ key: 3, value: 'Track 5 Lyric' }, { key: 5, value: 'Artist X' }, { key: 7, value: 'Album 3' }, { key: 'COVER_ART', value: uri }], 4700, 'CarPlayMedia');
                const waitRedOrder1 = () => new Promise((resolve) => {
                    let t = 0; const p = () => { if ((mtIn.cover && mtIn.cover.d[0] === 238) || t++ >= 120) return resolve(); setTimeout(p, 20); }; p();
                });
                await waitRedOrder1();
                assert.strictEqual(mtIn.cover && mtIn.cover.d[0], 238, 'T046 Order 1 (title before overwrite) must update green -> red');

                // P1-3 (T046 Order 2): reset -> +100ms old last lyric (still old file) -> +300ms overwrite green + real new title
                mtIn.feedMediaPlayerTime({ elapsed: 100, total: 180 }, 5000, 'CarPlayMedia');
                mtIn.feedMediaPlayerTime({ elapsed: 0, total: 180 }, 5100, 'CarPlayMedia');
                await new Promise((resolve) => setTimeout(resolve, 100));
                mtIn.feedMediaPlayerMetadata([{ key: 3, value: 'Track 5 Last Lyric' }, { key: 5, value: 'Artist X' }, { key: 7, value: 'Album 3' }, { key: 'COVER_ART', value: uri }], 5200, 'CarPlayMedia');
                await new Promise((resolve) => setTimeout(resolve, 300));
                fs.writeFileSync(covFile, greenPng);
                mtIn.feedMediaPlayerMetadata([{ key: 3, value: 'Track 6' }, { key: 5, value: 'Artist X' }, { key: 7, value: 'Album 3' }, { key: 'COVER_ART', value: uri }], 5500, 'CarPlayMedia');
                // T047 P1: send lyric updates while async decode is in flight, then PAUSED -> PLAYING must NOT roll back to old coverKey!
                mtIn.feedMediaPlayerMetadata([{ key: 3, value: 'Track 6 InFlight Lyric' }, { key: 5, value: 'Artist X' }, { key: 7, value: 'Album 3' }, { key: 'COVER_ART', value: uri }], 5530, 'CarPlayMedia');
                const waitGreenOrder2 = () => new Promise((resolve) => {
                    let t = 0; const p = () => { if ((mtIn.cover && mtIn.cover.d[1] === 204) || t++ >= 120) return resolve(); setTimeout(p, 20); }; p();
                });
                await waitGreenOrder2();
                assert.strictEqual(mtIn.cover && mtIn.cover.d[1], 204, 'T046 Order 2 (old last lyric before overwrite+title) must update red -> green');
                const greenKeyAfterCommit = mtIn.cover && mtIn.cover.id;
                assert.strictEqual(mtIn.mpMeta && mtIn.mpMeta.coverKey, greenKeyAfterCommit, 'T047 P1: mpMeta.coverKey must match newly committed cover after in-flight lyric replacement');
                mtIn.feedMediaPlayerState(2, 6200, 'CarPlayMedia'); // PAUSED
                mtIn.feedMediaPlayerState(1, 6300, 'CarPlayMedia'); // PLAYING
                await new Promise((resolve) => setTimeout(resolve, 60));
                assert.strictEqual(mtIn.cover && mtIn.cover.d[1], 204, 'T047 P1: PAUSED -> PLAYING must NOT roll back to old red cover');
                assert.strictEqual(mtIn.mpMeta && mtIn.mpMeta.coverKey, greenKeyAfterCommit, 'T047 P1: coverKey must remain green after PAUSED -> PLAYING');

                // T047 P2: URL-encoded %20 path with space must work through watch resolvedPath
                const spacedFile = path.join(tmpIn, 'cover art.png');
                fs.writeFileSync(spacedFile, greenPng);
                const spacedUri = 'file://' + spacedFile.replace(/ /g, '%20');
                mtIn.feedMediaPlayerMetadata([{ key: 3, value: 'Spaced 1' }, { key: 5, value: 'Artist S' }, { key: 7, value: 'Album S' }, { key: 'COVER_ART', value: spacedUri }], 7000, 'CarPlayMedia');
                const waitSpacedGreen = () => new Promise((resolve) => {
                    let t = 0; const p = () => { if ((mtIn.cover && mtIn.cover.d[1] === 204) || t++ >= 60) return resolve(); setTimeout(p, 15); }; p();
                });
                await waitSpacedGreen();
                assert.strictEqual(mtIn.cover && mtIn.cover.d[1], 204, 'T047 P2: initial %20 URI must load green');
                mtIn.feedMediaPlayerTime({ elapsed: 100, total: 180 }, 7100, 'CarPlayMedia');
                mtIn.feedMediaPlayerTime({ elapsed: 0, total: 180 }, 7200, 'CarPlayMedia');
                await new Promise((resolve) => setTimeout(resolve, 100));
                mtIn.feedMediaPlayerMetadata([{ key: 3, value: 'Spaced 2' }, { key: 5, value: 'Artist S' }, { key: 7, value: 'Album S' }, { key: 'COVER_ART', value: spacedUri }], 7300, 'CarPlayMedia');
                await new Promise((resolve) => setTimeout(resolve, 350));
                fs.writeFileSync(spacedFile, redPng);
                const waitSpacedRed = () => new Promise((resolve) => {
                    let t = 0; const p = () => { if ((mtIn.cover && mtIn.cover.d[0] === 238) || t++ >= 120) return resolve(); setTimeout(p, 20); }; p();
                });
                await waitSpacedRed();
                assert.strictEqual(mtIn.cover && mtIn.cover.d[0], 238, 'T047 P2: watch must use resolved decoded path for %20 URI');
                mtIn.stop();
            } finally {
                await new Promise((resolve) => srvIn.close(() => resolve()));
                fs.rmSync(tmpIn, { recursive: true, force: true });
            }
        }

        // 3. overlay_renderer: _paintCidLaneBar caps extreme upscale at 1.10x for short clipped cutouts
        const rLane = new OverlayRenderer({ allowPanel: false, allowHud: false });
        const sw = 120, sh = 20;
        const rgba = Buffer.alloc(sw * sh * 4);
        for (let y = 0; y < sh; y++) {
            for (let x = 20; x < 100; x++) {
                const o = (y * sw + x) * 4;
                rgba[o] = 248; rgba[o + 1] = 248; rgba[o + 2] = 250; rgba[o + 3] = 255;
            }
        }
        const cvLane = new KitCanvas(220, 64);
        rLane._paintCidLaneBar(cvLane, rgba, sw, sh, { mode: 'hud' });
        // Measure the arrow body only (neutral bright pixels, excluding the cyan underline bar 2px below)
        let minY = 64, maxY = -1;
        for (let y = 0; y < 64; y++) {
            for (let x = 0; x < 220; x++) {
                const o = (y * 220 + x) * 4;
                if (cvLane.d[o + 3] >= 120 && cvLane.d[o] >= 200 && cvLane.d[o + 1] >= 200 && cvLane.d[o + 2] >= 200) {
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                }
            }
        }
        const paintedH = maxY >= minY ? (maxY - minY + 1) : 0;
        assert.ok(paintedH > 0 && paintedH <= 23, 'clipped 20px cutout arrow must cap upscale at 1.10x (~22px), got ' + paintedH);
        rLane.close();

        // 4. image_decode: decodeCoverThumbAsync uses native C++ cover.sock protocol (backend='cpp', convertedKB=0)
        //    and seamlessly falls back to pure-JS decoder (backend='js_fallback') when unavailable or failing.
        const net = require('net');
        const imgMod = require(path.join(APP_DIR, 'image_decode'));
        const probeEvents = [];
        imgMod.setCoverProbe((ev) => probeEvents.push(ev));
        const cvArt = new KitCanvas(32, 32);
        cvArt.fillRect(0, 0, 32, 32, '#11cc44');
        const artPng = cvArt.png();
        const sockPath = process.platform === 'win32'
            ? ('\\\\.\\pipe\\cockpit-cover-test-' + process.pid + '-' + Date.now())
            : path.join(os.tmpdir(), 'cockpit-cover-test-' + process.pid + '.sock');
        let returnErr = false;
        const srv = net.createServer((conn) => {
            const chunks = [];
            let total = 0;
            let expected = 0;
            conn.on('data', (c) => {
                chunks.push(c);
                total += c.length;
                if (!expected && total >= 16) {
                    const h = Buffer.concat(chunks, total);
                    assert.strictEqual(h.readUInt32LE(0), 0x31525643, 'request magic must be CVR1');
                    expected = 16 + h.readUInt32LE(8);
                }
                if (expected && total >= expected) {
                    const req = Buffer.concat(chunks, total);
                    const outSide = req.readUInt16LE(4);
                    const resp = Buffer.alloc(20 + (returnErr ? 0 : outSide * outSide * 4));
                    resp.writeUInt32LE(0x314F5643, 0);
                    resp.writeUInt16LE(returnErr ? 3 : 0, 4);
                    resp.writeUInt16LE(returnErr ? 0 : outSide, 6);
                    resp[8] = 17; resp[9] = 204; resp[10] = 68; resp[11] = 2;
                    resp.writeUInt16LE(32, 12); resp.writeUInt16LE(32, 14);
                    resp.writeUInt32LE(returnErr ? 0 : outSide * outSide * 4, 16);
                    if (!returnErr) {
                        for (let i = 20; i < resp.length; i += 4) {
                            resp[i] = 17; resp[i + 1] = 204; resp[i + 2] = 68; resp[i + 3] = 255;
                        }
                    }
                    conn.end(resp);
                }
            });
        });
        await new Promise((resolve) => srv.listen(sockPath, resolve));
        try {
            const cppThumb = await new Promise((resolve) => imgMod.decodeCoverThumbAsync(artPng, 32, { sockPath }, resolve));
            assert.ok(cppThumb && cppThumb.w === 32 && cppThumb.h === 32 && cppThumb.d[1] === 204 && cppThumb.accent[1] === 204, 'cpp offload must return decoded RGBA & accent');
            assert.strictEqual(probeEvents[probeEvents.length - 1].backend, 'cpp');
            assert.strictEqual(probeEvents[probeEvents.length - 1].convertedKB, 0);

            returnErr = true;
            const fbThumb = await new Promise((resolve) => imgMod.decodeCoverThumbAsync(artPng, 32, { sockPath }, resolve));
            assert.ok(fbThumb && fbThumb.w === 32 && fbThumb.d.length === 32 * 32 * 4, 'native error must fall back cleanly to JS decoder');
            assert.strictEqual(probeEvents[probeEvents.length - 1].backend, 'js_fallback');
        } finally {
            imgMod.setCoverProbe(null);
            await new Promise((resolve) => srv.close(() => resolve()));
            if (process.platform !== 'win32') { try { fs.unlinkSync(sockPath); } catch (e) { /* ignore */ } }
        }
    });

    await test('C049-P0: stale native cover cancel/coalesce/ownerless/overflow & PNG in-place + filter>4 reject', async () => {
        const net = require('net');
        const zlib = require('zlib');
        const imgMod = require(path.join(APP_DIR, 'image_decode'));
        const { MediaTracker } = require(path.join(APP_DIR, 'media_tracker'));

        const crcTbl = (() => {
            const t = new Uint32Array(256);
            for (let n = 0; n < 256; n++) {
                let c = n;
                for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
                t[n] = c >>> 0;
            }
            return t;
        })();
        const pngChunk = (type, data) => {
            const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
            const tb = Buffer.from(type, 'ascii');
            const body = Buffer.concat([tb, data]);
            let c = 0xffffffff;
            for (let i = 0; i < body.length; i++) c = crcTbl[(c ^ body[i]) & 0xff] ^ (c >>> 8);
            const crc = Buffer.alloc(4); crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
            return Buffer.concat([len, body, crc]);
        };
        const makeSolidPng = (w, h, colorType, fType, rgb, alpha, extraText) => {
            const ch = colorType === 6 ? 4 : (colorType === 2 ? 3 : (colorType === 4 ? 2 : 1));
            const rowBytes = w * ch;
            const prev = Buffer.alloc(rowBytes);
            const raw = Buffer.alloc(h * (1 + rowBytes));
            const paeth = (a, b, c) => {
                const p = a + b - c;
                const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
                return (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
            };
            for (let y = 0; y < h; y++) {
                const cur = Buffer.alloc(rowBytes);
                for (let x = 0; x < w; x++) {
                    if (colorType === 2) { cur[x * 3] = rgb[0]; cur[x * 3 + 1] = rgb[1]; cur[x * 3 + 2] = rgb[2]; }
                    else if (colorType === 6) { cur[x * 4] = rgb[0]; cur[x * 4 + 1] = rgb[1]; cur[x * 4 + 2] = rgb[2]; cur[x * 4 + 3] = alpha; }
                    else if (colorType === 0) { cur[x] = rgb[0]; }
                    else if (colorType === 4) { cur[x * 2] = rgb[0]; cur[x * 2 + 1] = alpha; }
                    else if (colorType === 3) { cur[x] = 1; }
                }
                const dst = y * (1 + rowBytes);
                raw[dst] = fType;
                for (let i = 0; i < rowBytes; i++) {
                    const a = i >= ch ? cur[i - ch] : 0;
                    const b = y > 0 ? prev[i] : 0;
                    const c = (y > 0 && i >= ch) ? prev[i - ch] : 0;
                    let v = cur[i];
                    if (fType === 1) v = (v - a) & 0xff;
                    else if (fType === 2) v = (v - b) & 0xff;
                    else if (fType === 3) v = (v - ((a + b) >> 1)) & 0xff;
                    else if (fType === 4) v = (v - paeth(a, b, c)) & 0xff;
                    raw[dst + 1 + i] = v;
                }
                cur.copy(prev);
            }
            const ihdr = Buffer.alloc(13);
            ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
            ihdr[8] = 8; ihdr[9] = colorType;
            const chunks = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr)];
            if (colorType === 3) chunks.push(pngChunk('PLTE', Buffer.from([0, 0, 0, rgb[0], rgb[1], rgb[2]])));
            if (extraText) chunks.push(pngChunk('tEXt', Buffer.from('k\0' + extraText, 'ascii')));
            chunks.push(pngChunk('IDAT', zlib.deflateSync(raw)));
            chunks.push(pngChunk('IEND', Buffer.alloc(0)));
            return Buffer.concat(chunks);
        };

        // 1. In-place PNG unfiltering across colorTypes 0/2/3/4/6 and filter types 0-4
        for (const ct of [0, 2, 3, 4, 6]) {
            for (const ft of [0, 1, 2, 3, 4]) {
                const png = makeSolidPng(16, 12, ct, ft, [120, 80, 200], 222);
                const img = imgMod.decodeImage(png, 64);
                assert.ok(img && img.w === 16 && img.h === 12, `PNG ct=${ct} ft=${ft} must decode`);
                const expR = 120, expG = (ct === 0 || ct === 4) ? 120 : 80, expB = (ct === 0 || ct === 4) ? 120 : 200;
                const expA = (ct === 4 || ct === 6) ? 222 : 255;
                assert.strictEqual(img.rgba[0], expR, `R ct=${ct} ft=${ft}`);
                assert.strictEqual(img.rgba[1], expG, `G ct=${ct} ft=${ft}`);
                assert.strictEqual(img.rgba[2], expB, `B ct=${ct} ft=${ft}`);
                assert.strictEqual(img.rgba[3], expA, `A ct=${ct} ft=${ft}`);
            }
        }
        // Intentional safety tightening: filter type 5 must be rejected
        const badFilterPng = makeSolidPng(8, 8, 2, 5, [10, 20, 30], 255);
        assert.strictEqual(imgMod.decodeImage(badFilterPng, 64), null, 'PNG filter type > 4 must be rejected');

        // 2. Callback layering & overflow guard on decodeCoverThumbAsync
        const sockPath = process.platform === 'win32'
            ? ('\\\\.\\pipe\\cockpit-c049-' + process.pid + '-' + Date.now())
            : path.join(os.tmpdir(), 'cockpit-c049-' + process.pid + '-' + Date.now() + '.sock');
        let mode = 'slow_truncate';
        let slowTruncateMs = 180;
        let okSlowMs = 160;
        let onFirstPayload = null;
        let srvConns = 0;
        const probeEvs = [];
        imgMod.setCoverProbe((ev) => probeEvs.push(ev));
        const srv = net.createServer((conn) => {
            srvConns++;
            conn.on('error', () => {});
            const chunks = [];
            let total = 0;
            let expected = 0;
            conn.on('data', (c) => {
                chunks.push(c); total += c.length;
                if (!expected && total >= 16) expected = 16 + Buffer.concat(chunks, total).readUInt32LE(8);
                if (expected && total >= expected) {
                    if (typeof onFirstPayload === 'function') {
                        const cb = onFirstPayload;
                        onFirstPayload = null;
                        cb();
                    }
                    if (mode === 'slow_truncate') {
                        const t = setTimeout(() => { try { conn.end(Buffer.alloc(4)); } catch (e) {} }, slowTruncateMs);
                        t.unref();
                    } else if (mode === 'overflow') {
                        conn.end(Buffer.alloc(20 + 32 * 32 * 4 + 64));
                    } else if (mode === 'ok_slow') {
                        const outSide = Buffer.concat(chunks, total).readUInt16LE(4);
                        const resp = Buffer.alloc(20 + outSide * outSide * 4);
                        resp.writeUInt32LE(0x314F5643, 0);
                        resp.writeUInt16LE(0, 4);
                        resp.writeUInt16LE(outSide, 6);
                        resp[8] = 33; resp[9] = 177; resp[10] = 99; resp[11] = 2;
                        resp.writeUInt16LE(32, 12); resp.writeUInt16LE(32, 14);
                        resp.writeUInt32LE(outSide * outSide * 4, 16);
                        for (let i = 20; i < resp.length; i += 4) {
                            resp[i] = 33; resp[i + 1] = 177; resp[i + 2] = 99; resp[i + 3] = 255;
                        }
                        const t = setTimeout(() => { try { conn.end(resp); } catch (e) {} }, okSlowMs);
                        t.unref();
                    }
                }
            });
        });
        await new Promise((resolve) => srv.listen(sockPath, resolve));
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        try {
            // Direct stale check must return (null, 'stale_gen') and never invoke cpp probe or js_fallback
            const pTest = makeSolidPng(32, 32, 2, 0, [20, 40, 200], 255);
            let staleGot = null;
            const resStale = await new Promise((resolve) => {
                const h = imgMod.decodeCoverThumbAsync(pTest, 32, { sockPath, isCurrent: () => false }, (th, reason) => {
                    staleGot = { th, reason };
                    resolve();
                });
                assert.ok(h && typeof h.cancel === 'function');
            });
            assert.strictEqual(staleGot.th, null, 'stale request must never return a string or thumb');
            assert.strictEqual(staleGot.reason, 'stale_gen');
            assert.strictEqual(probeEvs.length, 0, 'stale request must not emit cpp or js_fallback probe');

            // Overflow response must be rejected cleanly before concat and fall back once when still current
            mode = 'overflow';
            const ovRes = await new Promise((resolve) => {
                imgMod.decodeCoverThumbAsync(pTest, 32, { sockPath }, (th, reason) => resolve({ th, reason }));
            });
            assert.ok(ovRes.th && ovRes.th.d.length === 32 * 32 * 4);
            assert.strictEqual(probeEvs[probeEvs.length - 1].backend, 'js_fallback');
            probeEvs.length = 0;

            // 6 rapid different HMI CoverArt PNGs (100ms apart) with 220ms failing native socket =>
            // strictly 1 active + 1 latest (2 connections, NOT 6!), and at most 1 js_fallback for the LAST image
            mode = 'slow_truncate';
            srvConns = 0;
            const mt = new MediaTracker({ log: { info() {}, warn() {}, error() {} } });
            mt._coverSockPath = sockPath;
            const colors = [[200, 10, 10], [10, 200, 10], [10, 10, 200], [200, 200, 10], [200, 10, 200], [17, 136, 238]];
            for (let i = 0; i < colors.length; i++) {
                const b = makeSolidPng(32, 32, 2, 0, colors[i], 255, 'track-' + i);
                mt.feedHmiCoverArt({ coverArtId: i + 1, trackId: i + 1, totalSize: b.length, offset: 0, coverArt: b }, false);
                await sleep(30);
            }
            await sleep(900);
            const fbCount = probeEvs.filter((e) => e.backend === 'js_fallback').length;
            assert.strictEqual(fbCount, 1, '6 rapid stale failures must produce at most 1 js_fallback (got ' + fbCount + ')');
            assert.ok(srvConns <= 2 && srvConns >= 1, 'physical throttle must send at most first+last (got ' + srvConns + ')');
            assert.ok(mt.cover && mt.cover.d[0] === 17 && mt.cover.d[1] === 136 && mt.cover.d[2] === 238, 'final cover must match last requested image');
            mt.stop();

            // 6 rapid different HMI CoverArt PNGs with payload ALREADY sent (server holds 500ms) => strictly 2 connections (first + last)
            mode = 'slow_truncate';
            slowTruncateMs = 500;
            srvConns = 0;
            probeEvs.length = 0;
            let firstPayloadResolve = null;
            const firstPayloadReady = new Promise((r) => { firstPayloadResolve = r; });
            onFirstPayload = () => { if (firstPayloadResolve) firstPayloadResolve(); };
            const mtTh = new MediaTracker({ log: { info() {}, warn() {}, error() {} } });
            mtTh._coverSockPath = sockPath;
            const b0 = makeSolidPng(32, 32, 2, 0, colors[0], 255, 'throttle-0');
            mtTh.feedHmiCoverArt({ coverArtId: 100, trackId: 100, totalSize: b0.length, offset: 0, coverArt: b0 }, false);
            await firstPayloadReady;
            for (let i = 1; i < colors.length; i++) {
                const b = makeSolidPng(32, 32, 2, 0, colors[i], 255, 'throttle-' + i);
                mtTh.feedHmiCoverArt({ coverArtId: 100 + i, trackId: 100 + i, totalSize: b.length, offset: 0, coverArt: b }, false);
                await sleep(20);
            }
            const waitStart = Date.now();
            while ((!mtTh.cover || srvConns < 2) && Date.now() - waitStart < 2500) {
                await sleep(20);
            }
            await sleep(80);
            assert.strictEqual(srvConns, 2, 'already-sent payload throttle must send strictly first+last (got ' + srvConns + ')');
            assert.strictEqual(probeEvs.filter((e) => e.backend === 'js_fallback').length, 1, 'only final image may run js_fallback');
            assert.ok(mtTh.cover && mtTh.cover.d[0] === 17 && mtTh.cover.d[1] === 136 && mtTh.cover.d[2] === 238);
            mtTh.stop();
            slowTruncateMs = 180;
            onFirstPayload = null;

            // 9 rapid identical HMI CoverArt repeats while native is slow (500ms) => coalesced to 1 socket connection, no starvation
            const waitFirstPayload = () => new Promise((r) => { onFirstPayload = r; });
            mode = 'ok_slow';
            okSlowMs = 500;
            srvConns = 0;
            probeEvs.length = 0;
            const mt2 = new MediaTracker({ log: { info() {}, warn() {}, error() {} } });
            mt2._coverSockPath = sockPath;
            const samePng = makeSolidPng(32, 32, 2, 0, [33, 177, 99], 255, 'same-key');
            const p2First = waitFirstPayload();
            mt2.feedHmiCoverArt({ coverArtId: 10, trackId: 10, totalSize: samePng.length, offset: 0, coverArt: samePng }, false);
            await p2First;
            for (let i = 1; i < 9; i++) {
                mt2.feedHmiCoverArt({ coverArtId: 10, trackId: 10, totalSize: samePng.length, offset: 0, coverArt: samePng }, false);
                await sleep(10);
            }
            const waitMt2 = Date.now();
            while (!mt2.cover && Date.now() - waitMt2 < 2000) await sleep(20);
            await sleep(60);
            assert.strictEqual(srvConns, 1, 'duplicate in-flight identical covers must coalesce to 1 connection (got ' + srvConns + ')');
            assert.ok(mt2.cover && mt2.cover.d[0] === 33 && mt2.cover.d[1] === 177, 'coalesced cover must commit cleanly');
            assert.ok(mt2.coverDecodeStats.coalesced >= 1, 'coalesced counter must increment');
            mt2.stop();
            okSlowMs = 160;

            // Ownerless cover-first (trackId changes mid-decode) MUST still commit
            srvConns = 0;
            const mt3 = new MediaTracker({ log: { info() {}, warn() {}, error() {} } });
            mt3._coverSockPath = sockPath;
            const p3First = waitFirstPayload();
            mt3.feedHmiCoverArt({ coverArtId: 20, trackId: 1, totalSize: samePng.length, offset: 0, coverArt: samePng }, false);
            await p3First;
            mt3._markTrackChanged();
            const waitMt3 = Date.now();
            while (!mt3.cover && Date.now() - waitMt3 < 1500) await sleep(20);
            assert.strictEqual(srvConns, 1, 'ownerless cover-first must hit mock native socket');
            assert.ok(mt3.cover && mt3.cover.d[1] === 177, 'ownerless cover-first must survive normal trackGen bump');
            mt3.stop();

            // Explicit disconnect MUST cancel/discard late ownerless cover (no resurrection)
            srvConns = 0;
            const mt4 = new MediaTracker({ log: { info() {}, warn() {}, error() {} } });
            mt4._coverSockPath = sockPath;
            const p4First = waitFirstPayload();
            mt4.feedHmiCoverArt({ coverArtId: 21, trackId: 1, totalSize: samePng.length, offset: 0, coverArt: samePng }, false);
            await p4First;
            mt4._clearDisconnectedMedia(Date.now());
            await sleep(320);
            assert.strictEqual(srvConns, 1, 'disconnected cover test must hit mock native socket');
            assert.strictEqual(mt4.cover, null, 'disconnected ownerless late cover must not resurrect');
            mt4.stop();

            // C051: feedHmiMenu source switch BLUETOOTH -> USB discards late ownerless cover
            srvConns = 0;
            const mt5 = new MediaTracker({ log: { info() {}, warn() {}, error() {} } });
            mt5._coverSockPath = sockPath;
            mt5.feedHmiMenu({ selectedEntryId: 1, menuEntries: [{ id: 1, iconKind: 'BLUETOOTH' }, { id: 2, iconKind: 'USB' }] });
            const p5First = waitFirstPayload();
            mt5.feedHmiCoverArt({ coverArtId: 30, trackId: 1, totalSize: samePng.length, offset: 0, coverArt: samePng }, false);
            await p5First;
            mt5.feedHmiMenu({ selectedEntryId: 2, menuEntries: [{ id: 1, iconKind: 'BLUETOOTH' }, { id: 2, iconKind: 'USB' }] });
            await sleep(320);
            assert.strictEqual(mt5.cover, null, 'late BT ownerless cover must not apply after switching menu to USB');
            mt5.stop();

            // C051: ownerless filePath cover read discarded on explicit disconnect (no epoch recapture)
            const tmpCoverDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-c051-f-'));
            const coverFile = path.join(tmpCoverDir, 'late.png');
            fs.writeFileSync(coverFile, samePng);
            const origReadFile = fs.readFile;
            const mt6 = new MediaTracker({ log: { info() {}, warn() {}, error() {} } });
            mt6._coverSockPath = sockPath;
            fs.readFile = function (p, cb) {
                if (p === coverFile) {
                    const t = setTimeout(() => origReadFile.call(fs, p, cb), 150);
                    t.unref();
                    return;
                }
                return origReadFile.apply(fs, arguments);
            };
            try {
                mt6.feedHmiCoverArt({ filePath: coverFile }, false);
                await sleep(30);
                mt6._clearDisconnectedMedia(Date.now());
                await sleep(300);
                assert.strictEqual(mt6.cover, null, 'late ownerless file cover after disconnect must not resurrect');

                // T054 #1: CarPlay owned coverFile arriving ahead of HMI menu BLUETOOTH->CARPLAY MUST be preserved
                const mt7 = new MediaTracker({ log: { info() {}, warn() {}, error() {} } });
                mt7._coverSockPath = sockPath;
                mt7.feedHmiMenu({ selectedEntryId: 1, menuEntries: [{ id: 1, iconKind: 'BLUETOOTH' }, { id: 2, iconKind: 'CARPLAY' }] });
                mt7.feedMediaPlayerState('PLAYING', Date.now(), 'CarPlayMedia');
                mt7.feedMediaPlayerMetadata([{ key: 3, value: 'Song' }, { key: 5, value: 'Artist' }, { key: 16, value: coverFile }], Date.now(), 'CarPlayMedia');
                await sleep(30);
                mt7.feedHmiMenu({ selectedEntryId: 2, menuEntries: [{ id: 1, iconKind: 'BLUETOOTH' }, { id: 2, iconKind: 'CARPLAY' }] });
                await sleep(380);
                assert.ok(mt7.cover && mt7._coverOwnerInst === 'CarPlayMedia', 'valid playing CarPlay coverFile must survive HMI menu switch');
                mt7.stop();
            } finally {
                fs.readFile = origReadFile;
                mt6.stop();
                fs.rmSync(tmpCoverDir, { recursive: true, force: true });
            }

            // T054 #2: refresh() late coverArt promise after disconnect must be discarded
            const mt8 = new MediaTracker({ log: { info() {}, warn() {}, error() {} } });
            mt8._coverSockPath = sockPath;
            let resolveLateCover = null;
            mt8._hmiSub = { proxy: { getValue: (k) => k === 'coverArt' ? new Promise((r) => { resolveLateCover = r; }) : Promise.resolve(null) } };
            mt8.refresh();
            mt8._clearDisconnectedMedia(Date.now());
            if (resolveLateCover) resolveLateCover({ coverArtId: 50, trackId: 1, totalSize: samePng.length, offset: 0, coverArt: samePng });
            await sleep(280);
            assert.strictEqual(mt8.cover, null, 'late refresh() coverArt after disconnect must not resurrect');
            mt8.stop();

            // T054 #3: cross-source chunked CoverArt (chunk 0 on BT -> switch USB -> chunk 1) must be rejected
            const mt9 = new MediaTracker({ log: { info() {}, warn() {}, error() {} } });
            mt9._coverSockPath = sockPath;
            const half = Math.floor(samePng.length / 2);
            mt9.feedHmiMenu({ selectedEntryId: 1, menuEntries: [{ id: 1, iconKind: 'BLUETOOTH' }, { id: 2, iconKind: 'USB' }] });
            mt9.feedHmiCoverArt({ coverArtId: 60, trackId: 1, totalSize: samePng.length, offset: 0, coverArt: samePng.slice(0, half) }, false);
            mt9.feedHmiMenu({ selectedEntryId: 2, menuEntries: [{ id: 1, iconKind: 'BLUETOOTH' }, { id: 2, iconKind: 'USB' }] });
            mt9.feedHmiCoverArt({ coverArtId: 60, trackId: 1, totalSize: samePng.length, offset: half, coverArt: samePng.slice(half) }, false);
            await sleep(280);
            assert.strictEqual(mt9.cover, null, 'cross-source chunked CoverArt must be discarded');
            mt9.stop();
        } finally {
            imgMod.setCoverProbe(null);
            await new Promise((resolve) => srv.close(() => resolve()));
            if (process.platform !== 'win32') { try { fs.unlinkSync(sockPath); } catch (e) { /* ignore */ } }
        }
    });

    await test('C047: low-overhead forensics, event-loop lag, IPC backlog, mem_spike & two-slot breadcrumb', async () => {
        const perfSampler = require(path.join(APP_DIR, 'perf_sampler'));
        const { DiagRecorder } = require(path.join(APP_DIR, 'diag_recorder'));
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-c047-'));
        const procDir = path.join(tmp, 'proc');
        const dataDir = path.join(tmp, 'data');
        const diagDir = path.join(tmp, 'diag');
        const framesDir = path.join(tmp, 'frames');
        const tracePath = path.join(tmp, 'trace.jsonl');
        fs.mkdirSync(path.join(procDir, 'sys', 'kernel', 'random'), { recursive: true });
        fs.mkdirSync(path.join(procDir, 'self'), { recursive: true });
        fs.mkdirSync(path.join(procDir, 'cgroup', 'memory', 'oap'), { recursive: true });
        fs.mkdirSync(dataDir, { recursive: true });
        fs.mkdirSync(diagDir, { recursive: true });
        fs.mkdirSync(framesDir, { recursive: true });

        const bootA = '11111111-2222-3333-4444-555555555555';
        const bootB = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
        fs.writeFileSync(path.join(procDir, 'sys', 'kernel', 'random', 'boot_id'), bootA + '\n');
        fs.writeFileSync(path.join(procDir, 'uptime'), '123.45 456.78\n');
        fs.writeFileSync(path.join(procDir, 'stat'), 'cpu  100 0 50 850 10 0 0 0\ncpu0 25 0 12 212 2 0 0 0\ncpu1 25 0 12 212 2 0 0 0\ncpu2 25 0 13 213 3 0 0 0\ncpu3 25 0 13 213 3 0 0 0\n');
        fs.writeFileSync(path.join(procDir, 'meminfo'), 'MemAvailable: 1638400 kB\n');
        fs.writeFileSync(path.join(procDir, 'loadavg'), '1.50 1.25 1.10 1/100 1234\n');
        fs.writeFileSync(path.join(procDir, 'self', 'stat'), process.pid + ' (node) S 1 1 1 0 -1 0 0 0 0 0 10 20 0 0 20 0 1 0 99999 0 0\n');
        fs.writeFileSync(path.join(procDir, 'self', 'status'), 'Name:\tnode\nVmHWM:\t184320 kB\nVmRSS:\t153600 kB\nVmSwap:\t2048 kB\nRssAnon:\t122880 kB\nRssFile:\t30720 kB\nRssShmem:\t0 kB\n');
        fs.writeFileSync(path.join(procDir, 'self', 'smaps_rollup'), 'Rss: 153600 kB\nPss: 140000 kB\nAnonymous: 122880 kB\nPrivate_Dirty: 122880 kB\nPrivate_Clean: 1024 kB\nSwap: 2048 kB\n');
        fs.writeFileSync(path.join(procDir, 'self', 'cgroup'), '5:memory:/oap\n');
        fs.writeFileSync(path.join(procDir, 'self', 'mountinfo'), '28 20 0:25 / /cgroup/memory rw,relatime shared:10 - cgroup cgroup rw,memory\n');
        fs.writeFileSync(path.join(procDir, 'cgroup', 'memory', 'oap', 'memory.usage_in_bytes'), String(150 * 1048576) + '\n');
        fs.writeFileSync(path.join(procDir, 'cgroup', 'memory', 'oap', 'memory.limit_in_bytes'), '9223372036854771712\n');
        fs.writeFileSync(path.join(procDir, 'cgroup', 'memory', 'oap', 'memory.failcnt'), '0\n');

        try {
            // 1. perf_sampler helpers: resident, cgroup v1 sentinel, smaps_rollup, selfMeta
            const res = perfSampler.resident(procDir);
            assert.strictEqual(res.VmHWMMB, 180);
            assert.strictEqual(res.VmRSSMB, 150);
            assert.strictEqual(res.VmSwapMB, 2);
            const cg = perfSampler.readSelfCgroupMemory(procDir);
            assert.strictEqual(cg.status, 'ok');
            assert.strictEqual(cg.version, 1);
            assert.strictEqual(cg.limitMB, 'unlimited', 'v1 huge sentinel must map to unlimited');
            assert.strictEqual(cg.usageMB, 150);
            assert.strictEqual(JSON.stringify(cg).indexOf('/oap'), -1, 'cgroup output must never leak path');
            const sr = perfSampler.parseSmapsRollup(fs.readFileSync(path.join(procDir, 'self', 'smaps_rollup'), 'utf8'));
            assert.strictEqual(sr.status, 'ok');
            assert.strictEqual(sr.PssMB, 137);

            // C051: nested bind-mount cgroup + missing limit_in_bytes must return null (not 'unlimited')
            const nestProc = path.join(tmp, 'proc_nest');
            fs.mkdirSync(path.join(nestProc, 'self'), { recursive: true });
            fs.mkdirSync(path.join(nestProc, 'mount', 'oap'), { recursive: true });
            fs.writeFileSync(path.join(nestProc, 'self', 'cgroup'), '5:memory:/slice/oap\n');
            fs.writeFileSync(path.join(nestProc, 'self', 'mountinfo'), '28 20 0:25 /slice /mount rw,relatime - cgroup cgroup rw,memory\n');
            fs.writeFileSync(path.join(nestProc, 'mount', 'oap', 'memory.usage_in_bytes'), String(96 * 1048576) + '\n');
            const nestCg = perfSampler.readSelfCgroupMemory(nestProc);
            assert.strictEqual(nestCg.status, 'ok', 'nested bind-mount cgroup must resolve /mount/oap');
            assert.strictEqual(nestCg.usageMB, 96);
            assert.strictEqual(nestCg.limitMB, null, 'missing limit_in_bytes must be null, never unlimited');

            // 2. DiagRecorder: zero timers when inactive; starts/stops cleanly; IPC backlog + event-loop lag + HWM spike + cooldown
            let ipcMock = { status: 'ok', connected: true, ready: true, blocked: true, curBufB: 62670, pendingImageCount: 2, pendingImageBytes: 8192, pendingVideoFrames: 0 };
            const dr = new DiagRecorder({
                tracePath, diagDir, framesDir, dataDir, procRoot: procDir, appVersion: '0.10.5',
                getIpcDiag: () => ipcMock,
                getMediaDiag: () => ({ aborted: 1, staleSkipped: 2, coalesced: 3, jsFallback: 0 }),
            });
            assert.strictEqual(dr._lagTimer, null, 'inactive recorder must have no lag timer');
            assert.strictEqual(dr._memTimer, null, 'inactive recorder must have no mem timer');
            dr.start(10000);
            assert.ok(dr._lagTimer && dr._memTimer, 'active recorder must start lag and mem timers');
            dr._recordLagSample(540);
            dr._recordLagSample(260);
            assert.strictEqual(dr._lagWin.maxMs, 290);
            assert.strictEqual(dr._lagWin.over200, 1);

            // Trigger HWM spike (+30 MiB) then a second HIGHER spike (+60 MiB) inside 60s cooldown:
            // deep detail stays throttled to 1, while the higher peak MUST still flush light evidence immediately.
            dr._rssAbsTriggered = true;
            dr._sampleMemRingAndCheckSpike(11000);
            fs.writeFileSync(path.join(procDir, 'self', 'status'), 'Name:\tnode\nVmHWM:\t215040 kB\nVmRSS:\t153600 kB\nVmSwap:\t2048 kB\nRssAnon:\t122880 kB\nRssFile:\t30720 kB\nRssShmem:\t0 kB\n');
            fs.writeFileSync(path.join(procDir, 'cgroup', 'memory', 'oap', 'memory.failcnt'), '9\n');
            dr._sampleMemRingAndCheckSpike(12000);
            await new Promise((r) => setTimeout(r, 80));
            fs.writeFileSync(path.join(procDir, 'self', 'status'), 'Name:\tnode\nVmHWM:\t245760 kB\nVmRSS:\t153600 kB\nVmSwap:\t2048 kB\nRssAnon:\t122880 kB\nRssFile:\t30720 kB\nRssShmem:\t0 kB\n');
            dr._sampleMemRingAndCheckSpike(13000); // within 60s cooldown, higher HWM 240 MiB
            dr.tick({ telemetry: { hudNav: { routeActive: true }, media: { playing: true } }, cidVision: {} }, { uploadKB: 10 }, 16000);
            dr.flush(16000);
            const lines = fs.readFileSync(tracePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
            const spikes = lines.filter((x) => x.k === 'mem_spike');
            const details = lines.filter((x) => x.k === 'mem_spike_detail');
            assert.strictEqual(details.length, 1, 'deep smaps_rollup must respect 60s cooldown');
            assert.strictEqual(spikes.filter((s) => s.d.deep === true).length, 1);
            assert.ok(spikes.some((s) => s.d.suppressedDeep === true && s.d.hwmMB === 240), 'higher second HWM spike must still record light evidence immediately');
            assert.strictEqual(dr._breadcrumbDoc.current.spikeMaxHwmMB, 240);
            assert.strictEqual(dr._breadcrumbDoc.current.cgroup.failcnt, 9, 'cgroup failcnt must refresh dynamically during recording');
            assert.strictEqual(dr._breadcrumbDoc.current.cgroup.failcntDelta, 9, 'failcntDelta must be computed from start baseline');
            assert.strictEqual(details[0].d.id, spikes.find((s) => s.d.deep === true).d.id);
            const perfEv = lines.filter((x) => x.k === 'perf').pop();
            assert.ok(perfEv && perfEv.d.ipcBacklog && perfEv.d.ipcBacklog.sampledPeakBufB === 62670 && perfEv.d.ipcBacklog.sampledBlocked === true);
            assert.ok(perfEv.d.ipcBacklog.pendingImageBytes === 8192);
            assert.ok(perfEv.d.coverDecodeStats && perfEv.d.coverDecodeStats.coalesced === 3);
            assert.ok(perfEv.d.memSpikeStats && perfEv.d.memSpikeStats.maxHwmMB === 240 && perfEv.d.memSpikeStats.suppressed >= 1);

            // T054 #4: same DiagRecorder instance stop() -> start() must reset current session spike stats to 0
            dr._stopDiagMonitors();
            dr.active = false;
            fs.writeFileSync(path.join(procDir, 'sys', 'kernel', 'random', 'boot_id'), bootB + '\n');
            dr.start(19000);
            assert.strictEqual(dr._breadcrumbDoc.current.spikeTotal, 0, 'new session on same instance must reset spikeTotal to 0');
            assert.strictEqual(dr._breadcrumbDoc.current.spikeMaxHwmMB, 0, 'new session on same instance must reset spikeMaxHwmMB to 0');
            assert.strictEqual(dr._breadcrumbDoc.prior.spikeMaxHwmMB, 240, 'prior slot must retain previous session peak');
            dr.stop('manual', 19500);

            // Simulate cross-boot crash (no stop written) -> next start() preserves interrupted session in `prior`
            const dr2 = new DiagRecorder({ tracePath, diagDir, framesDir, dataDir, procRoot: procDir, appVersion: '0.10.5' });
            dr2.start(20000);
            assert.strictEqual(dr2._breadcrumbDoc.prevExitKind, 'clean');
            assert.strictEqual(dr2._breadcrumbDoc.prior.bootId, bootA, 'interrupted prior slot must be preserved across clean restart');
            dr2.recordShutdownSnapshot({ uploadKB: 20 }, null, 21000);
            assert.strictEqual(dr2._breadcrumbDoc.current.shutdownRequested, true);
            dr2.stop('manual', 21500);
            assert.strictEqual(dr2._lagTimer, null);
            assert.strictEqual(dr2._memTimer, null);

            // prepareSnapshot stages validated breadcrumb; missing/corrupt source clears stale staged file
            dr2.prepareSnapshot({ ok: true });
            const stagedPath = path.join(diagDir, 'crash_breadcrumb.json');
            assert.ok(fs.existsSync(stagedPath));
            const staged = JSON.parse(fs.readFileSync(stagedPath, 'utf8'));
            assert.strictEqual(staged.prior.bootId, bootA);
            assert.ok(fs.statSync(path.join(dataDir, 'crash_breadcrumb.json')).size <= 32 * 1024);

            // T054 #5: renameSync EIO during staging MUST invalidate previous staged breadcrumb
            const origRename = fs.renameSync;
            fs.renameSync = function (src, dst) {
                if (dst === stagedPath) { const e = new Error('EIO'); e.code = 'EIO'; throw e; }
                return origRename.apply(fs, arguments);
            };
            try {
                const okStage = dr2._stageBreadcrumbForExport();
                assert.strictEqual(okStage, false);
                const afterEio = fs.existsSync(stagedPath) ? JSON.parse(fs.readFileSync(stagedPath, 'utf8')) : { status: 'unavailable' };
                assert.strictEqual(afterEio.status, 'unavailable', 'rename EIO must never leave old session staged');
            } finally {
                fs.renameSync = origRename;
            }

            fs.unlinkSync(path.join(dataDir, 'crash_breadcrumb.json'));
            dr2.prepareSnapshot({ ok: true });
            const cleared = JSON.parse(fs.readFileSync(stagedPath, 'utf8'));
            assert.strictEqual(cleared.status, 'unavailable', 'missing source must clear stale staged breadcrumb');

            // Empty {} breadcrumb must be rejected as unavailable
            fs.writeFileSync(path.join(dataDir, 'crash_breadcrumb.json'), '{}');
            dr2.prepareSnapshot({ ok: true });
            const emptyCleared = JSON.parse(fs.readFileSync(stagedPath, 'utf8'));
            assert.strictEqual(emptyCleared.status, 'unavailable', 'empty {} breadcrumb must be rejected');

            // Missing startTicks on same boot must report 'unknown' (not 'same_boot_restart')
            assert.strictEqual(dr2._computePrevExitKind({ bootId: bootB, pid: process.pid + 1, startTicks: 'unknown', stopReason: '' }, { bootId: bootB, pid: process.pid, startTicks: '99999' }), 'unknown');

            // OverlayRenderer.getIpcDiag() reads mock client backlog without touching vendor/
            const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
            const r = new OverlayRenderer({ log: { info() {}, warn() {}, error() {} }, allowPanel: true });
            r.cr = {
                connected: true, ready: true, blocked: true,
                sock: { bufferSize: 12345 },
                pendingFrames: new Map([[1, Buffer.alloc(10)]]),
                layers: new Map([[2, { kind: 'image', whole: false, dirty: [{ x: 0, y: 0, w: 4, h: 4 }], dirtyBytes: 64 }]]),
            };
            const ipcD = r.getIpcDiag();
            assert.strictEqual(ipcD.curBufB, 12345);
            assert.strictEqual(ipcD.blocked, true);
            assert.strictEqual(ipcD.pendingImageCount, 1);
            assert.strictEqual(ipcD.pendingImageBytes, 64);
            assert.strictEqual(ipcD.pendingVideoFrames, 1);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    await test('C048: HMI lyric decoupling, authoritative trackId, explicitAlbum, lagging MP, prog coalescing & T055 refresh P2', async () => {
        const zlib = require('zlib');
        const { MediaTracker } = require(path.join(APP_DIR, 'media_tracker'));
        const makeTinyPng = (r, g, b) => {
            const crcTbl = (() => {
                const t = new Uint32Array(256);
                for (let n = 0; n < 256; n++) {
                    let c = n;
                    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
                    t[n] = c >>> 0;
                }
                return t;
            })();
            const chunk = (type, data) => {
                const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
                const tb = Buffer.from(type, 'ascii');
                const body = Buffer.concat([tb, data]);
                let c = 0xffffffff;
                for (let i = 0; i < body.length; i++) c = crcTbl[(c ^ body[i]) & 0xff] ^ (c >>> 8);
                const crc = Buffer.alloc(4); crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
                return Buffer.concat([len, body, crc]);
            };
            const w = 16, h = 16, raw = Buffer.alloc(h * (1 + w * 3));
            for (let y = 0; y < h; y++) {
                raw[y * (1 + w * 3)] = 0;
                for (let x = 0; x < w; x++) {
                    const o = y * (1 + w * 3) + 1 + x * 3;
                    raw[o] = r; raw[o + 1] = g; raw[o + 2] = b;
                }
            }
            const ihdr = Buffer.alloc(13);
            ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
            return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
        };
        const png = makeTinyPng(17, 204, 68);
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-c048-'));
        const coverFile = path.join(tmp, 'cp.png');
        fs.writeFileSync(coverFile, png);
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const noopLog = { info() {}, warn() {}, error() {} };
        try {
            // 1. Trusted active CarPlayMedia + 5 main-menu lyric changes => gen+0, refetch+0
            const mt1 = new MediaTracker({ log: noopLog });
            let refetches1 = 0;
            mt1._scheduleCoverRefetch = () => { refetches1++; };
            mt1.feedHmiMetadata({ firstLineText: 'ArtistA', firstLineType: 'ARTIST', secondLineText: 'AlbumA', secondLineType: 'ALBUM', trackId: 42 }, 1000);
            mt1.feedMediaPlayerState('PLAYING', 1000, 'CarPlayMedia');
            mt1.feedMediaPlayerMetadata([{ key: 3, value: 'SongA' }, { key: 5, value: 'ArtistA' }, { key: 16, value: coverFile }], 1000, 'CarPlayMedia');
            await sleep(220);
            const g0 = mt1._trackGen || 0;
            refetches1 = 0;
            for (let i = 1; i <= 5; i++) {
                mt1.feedHmiMainMenuMetadata({ firstLineText: 'ArtistA', secondLineText: 'AlbumA', thirdLineText: 'Lyric ' + i });
            }
            assert.strictEqual(mt1._trackGen || 0, g0, '5 main-menu lyrics under trusted active MP must not bump trackGen');
            assert.strictEqual(refetches1, 0, '5 main-menu lyrics under trusted active MP must not trigger refetch');
            assert.strictEqual(mt1.hmiMainThird, 'Lyric 5', 'lyric text must still update');
            mt1.stop();

            // 2. In-flight 120ms coverFile read + lyric at 20ms => NOT interrupted as stale_gen
            const origRead = fs.readFile;
            const mt2 = new MediaTracker({ log: noopLog });
            fs.readFile = function (p, cb) {
                if (p === coverFile) {
                    const t = setTimeout(() => origRead.call(fs, p, cb), 120);
                    t.unref();
                    return;
                }
                return origRead.apply(fs, arguments);
            };
            try {
                mt2.feedHmiMetadata({ firstLineText: 'ArtistA', firstLineType: 'ARTIST', secondLineText: 'AlbumA', secondLineType: 'ALBUM', trackId: 42 }, 1000);
                mt2.feedMediaPlayerState('PLAYING', 1000, 'CarPlayMedia');
                mt2.feedMediaPlayerMetadata([{ key: 3, value: 'SongA' }, { key: 5, value: 'ArtistA' }, { key: 16, value: coverFile }], 1000, 'CarPlayMedia');
                await sleep(20);
                mt2.feedHmiMainMenuMetadata({ firstLineText: 'ArtistA', secondLineText: 'AlbumA', thirdLineText: 'Lyric Mid Read' });
                await sleep(280);
                assert.ok(mt2.cover && mt2.cover.d[1] === 204, 'in-flight file read must not be aborted by main-menu lyric');
            } finally {
                fs.readFile = origRead;
                mt2.stop();
            }

            // 3. Pure HMI (no MP) stable trackId=42, Song A -> Song B => gen+1, refetch+1, hmiTitle=Song B
            const mt3 = new MediaTracker({ log: noopLog });
            let refetches3 = 0;
            mt3._scheduleCoverRefetch = () => { refetches3++; };
            mt3.feedHmiMetadata({ firstLineText: 'ArtistA', firstLineType: 'ARTIST', secondLineText: 'AlbumA', secondLineType: 'ALBUM', trackId: 42 }, 1000);
            mt3.feedHmiMainMenuMetadata({ firstLineText: 'ArtistA', secondLineText: 'AlbumA', thirdLineText: 'Song A' });
            const g3 = mt3._trackGen || 0;
            refetches3 = 0;
            mt3.feedHmiMainMenuMetadata({ firstLineText: 'ArtistA', secondLineText: 'AlbumA', thirdLineText: 'Song B' });
            assert.strictEqual((mt3._trackGen || 0) - g3, 1, 'pure HMI Song A->B must bump gen+1');
            assert.strictEqual(refetches3, 1, 'pure HMI Song A->B must trigger refetch');
            assert.strictEqual(mt3._resolveHmiTrack().hmiTitle, 'Song B');
            mt3.stop();

            // 4. Authoritative trackId 1 -> 2 with identical fallback prevKey===nextKey => gen+1, refetch+1, notify>=1
            const mt4 = new MediaTracker({ log: noopLog });
            let refetches4 = 0;
            let notifies4 = 0;
            mt4._scheduleCoverRefetch = () => { refetches4++; };
            mt4.onMediaChange = () => { notifies4++; };
            mt4.feedHmiMetadata({ firstLineText: 'ArtistA', firstLineType: 'ARTIST', secondLineText: 'AlbumA', secondLineType: 'ALBUM', trackId: 1 }, 1000);
            const g4 = mt4._trackGen || 0;
            refetches4 = 0;
            notifies4 = 0;
            mt4.feedHmiMetadata({ firstLineText: 'ArtistA', firstLineType: 'ARTIST', secondLineText: 'AlbumA', secondLineType: 'ALBUM', trackId: 2 }, 2000);
            assert.strictEqual((mt4._trackGen || 0) - g4, 1, 'trackId 1->2 with identical fallback key must bump gen+1');
            assert.strictEqual(refetches4, 1);
            assert.ok(notifies4 >= 1, 'authoritative trackId 1->2 must notify media listeners');
            assert.strictEqual(mt4.trackGenReasons.track_id, 1);
            mt4.stop();

            // 5. threeRowText lyric landing in fallback album (explicitAlbum=false) => gen+0
            const mt5 = new MediaTracker({ log: noopLog });
            let refetches5 = 0;
            mt5._scheduleCoverRefetch = () => { refetches5++; };
            mt5.feedHmiMetadata({ firstLineText: 'Song A', firstLineType: 'TITLE', secondLineText: 'ArtistA', secondLineType: 'ARTIST', threeRowText: 'Song A\nArtistA\nLyric one', trackId: 77 }, 1000);
            const g5 = mt5._trackGen || 0;
            refetches5 = 0;
            mt5.feedHmiMetadata({ firstLineText: 'Song A', firstLineType: 'TITLE', secondLineText: 'ArtistA', secondLineType: 'ARTIST', threeRowText: 'Song A\nArtistA\nLyric two', trackId: 77 }, 2000);
            assert.strictEqual((mt5._trackGen || 0) - g5, 0, 'threeRowText fallback album lyric must not bump gen');
            assert.strictEqual(refetches5, 0);
            mt5.stop();

            // 6. Lagging CarPlayMedia playing=true while HMI menu selected BLUETOOTH => pure HMI BT Song A->B still bumps gen+1
            const mt6 = new MediaTracker({ log: noopLog });
            let refetches6 = 0;
            mt6._scheduleCoverRefetch = () => { refetches6++; };
            mt6.feedMediaPlayerState('PLAYING', 1000, 'CarPlayMedia');
            mt6.feedMediaPlayerMetadata([{ key: 3, value: 'CPSong' }, { key: 5, value: 'CPArt' }, { key: 16, value: coverFile }], 1000, 'CarPlayMedia');
            mt6.feedHmiMenu({ selectedEntryId: 2, menuEntries: [{ id: 1, iconKind: 'CARPLAY' }, { id: 2, iconKind: 'BLUETOOTH' }] });
            mt6.feedHmiMetadata({ firstLineText: 'BTArtist', firstLineType: 'ARTIST', secondLineText: 'BTAlbum', secondLineType: 'ALBUM', trackId: 5 }, 1000);
            mt6.feedHmiMainMenuMetadata({ firstLineText: 'BTArtist', secondLineText: 'BTAlbum', thirdLineText: 'BTSong A' });
            const g6 = mt6._trackGen || 0;
            refetches6 = 0;
            mt6.feedHmiMainMenuMetadata({ firstLineText: 'BTArtist', secondLineText: 'BTAlbum', thirdLineText: 'BTSong B' });
            assert.strictEqual((mt6._trackGen || 0) - g6, 1, 'lagging CarPlay MP must not suppress BT HMI Song A->B');
            assert.strictEqual(refetches6, 1);
            mt6.stop();

            // 7. progress reset first -> id/title within 600ms coalesces to gen+1 (not gen+2), next track still bumps
            const mt7 = new MediaTracker({ log: noopLog });
            mt7.feedHmiMetadata({ firstLineText: 'ArtistA', firstLineType: 'ARTIST', secondLineText: 'AlbumA', secondLineType: 'ALBUM', trackId: 1 }, 1000);
            mt7.feedHmiProgress({ elapsed: 109, total: 200 }, 2000);
            const g7 = mt7._trackGen || 0;
            mt7.feedHmiProgress({ elapsed: 0, total: 210 }, 3000);
            mt7.feedHmiMetadata({ firstLineText: 'ArtistA', firstLineType: 'ARTIST', secondLineText: 'AlbumA', secondLineType: 'ALBUM', trackId: 2 }, 3150);
            assert.strictEqual((mt7._trackGen || 0) - g7, 1, 'progress reset + trackId within 600ms must coalesce to gen+1');
            mt7.feedHmiMetadata({ firstLineText: 'ArtistA', firstLineType: 'ARTIST', secondLineText: 'AlbumA', secondLineType: 'ALBUM', trackId: 3 }, 3300);
            assert.strictEqual((mt7._trackGen || 0) - g7, 2, 'subsequent distinct trackId must still bump gen');
            mt7.stop();

            // 8. T055 P2: same-batch refresh() playerMetadata at 10ms + coverArt at 60ms commits in 1 batch
            const mt8 = new MediaTracker({ log: noopLog });
            let coverGets = 0;
            mt8._hmiSub = {
                proxy: {
                    getValue: (k) => {
                        if (k === 'playerMetadata') return new Promise((r) => setTimeout(() => r({ firstLineText: 'SongX', firstLineType: 'TITLE', secondLineText: 'ArtX', secondLineType: 'ARTIST', trackId: 9 }), 10));
                        if (k === 'coverArt') { coverGets++; return new Promise((r) => setTimeout(() => r({ coverArtId: 9, trackId: 9, totalSize: png.length, offset: 0, coverArt: png }), 60)); }
                        return Promise.resolve(null);
                    },
                },
            };
            mt8.refresh();
            await sleep(220);
            assert.strictEqual(coverGets, 1);
            assert.ok(mt8.cover && mt8.cover.d[1] === 204, 'same-batch refresh() coverArt must commit after metadata');
            mt8.stop();

            // 9. T056 #1a: Trusted CarPlay + 120ms in-flight coverFile + HMI ID flap 77->0->77->0->77->0 => gen+0, refetch+0, cover commits; 77->0->88 => gen+1
            const mt9 = new MediaTracker({ log: noopLog });
            let refetches9 = 0;
            mt9._scheduleCoverRefetch = () => { refetches9++; };
            const origRead9 = fs.readFile;
            fs.readFile = function (p, cb) {
                if (p === coverFile) {
                    const t = setTimeout(() => origRead9.call(fs, p, cb), 120);
                    t.unref();
                    return;
                }
                return origRead9.apply(fs, arguments);
            };
            try {
                mt9.feedHmiMetadata({ firstLineText: 'ArtistA', firstLineType: 'ARTIST', secondLineText: 'AlbumA', secondLineType: 'ALBUM', trackId: 77 }, 1000);
                mt9.feedMediaPlayerState('PLAYING', 1000, 'CarPlayMedia');
                mt9.feedMediaPlayerMetadata([{ key: 3, value: 'SongA' }, { key: 5, value: 'ArtistA' }, { key: 16, value: coverFile }], 1000, 'CarPlayMedia');
                const g9 = mt9._trackGen || 0;
                refetches9 = 0;
                await sleep(20);
                const flapIds = [0, 77, 0, 77, 0];
                for (let i = 0; i < flapIds.length; i++) {
                    mt9.feedHmiMetadata({ firstLineText: 'ArtistA', firstLineType: 'ARTIST', secondLineText: 'AlbumA', secondLineType: 'ALBUM', trackId: flapIds[i] }, 1050 + i * 10);
                }
                assert.strictEqual((mt9._trackGen || 0) - g9, 0, 'HMI trackId 77<->0 flap must not bump gen');
                assert.strictEqual(refetches9, 0, 'HMI trackId 77<->0 flap must not trigger refetch');
                await sleep(280);
                assert.ok(mt9.cover && mt9.cover.d[1] === 204, 'in-flight CarPlay coverFile must commit despite 77<->0 flap');
                assert.strictEqual(mt9._coverOwnerInst, 'CarPlayMedia');
                mt9.feedHmiMetadata({ firstLineText: 'ArtistA', firstLineType: 'ARTIST', secondLineText: 'AlbumA', secondLineType: 'ALBUM', trackId: 88 }, 2000);
                assert.strictEqual((mt9._trackGen || 0) - g9, 1, '77->0->88 must bump gen exactly once');
            } finally {
                fs.readFile = origRead9;
                mt9.stop();
            }

            // 10. T056 #2a: late refresh() playerMetadata A + coverArt A after external B (trackId=2) must NOT back-fill A
            const mt10 = new MediaTracker({ log: noopLog });
            mt10.feedHmiMetadata({ firstLineText: 'SongA', firstLineType: 'TITLE', secondLineText: 'ArtA', secondLineType: 'ARTIST', trackId: 1 }, 1000);
            const pngRed = makeTinyPng(220, 20, 20);
            mt10._hmiSub = {
                proxy: {
                    getValue: (k) => {
                        if (k === 'playerMetadata') return new Promise((r) => setTimeout(() => r({ firstLineText: 'SongA', firstLineType: 'TITLE', secondLineText: 'ArtA', secondLineType: 'ARTIST', trackId: 1 }), 80));
                        if (k === 'coverArt') return new Promise((r) => setTimeout(() => r({ coverArtId: 1, trackId: 1, totalSize: pngRed.length, offset: 0, coverArt: pngRed }), 120));
                        return Promise.resolve(null);
                    },
                },
            };
            mt10.refresh();
            await sleep(20);
            mt10.feedHmiMetadata({ firstLineText: 'SongB', firstLineType: 'TITLE', secondLineText: 'ArtB', secondLineType: 'ARTIST', trackId: 2 }, 2000);
            const g10 = mt10._trackGen || 0;
            await sleep(180);
            assert.strictEqual(mt10.hmiMeta.trackId, 2, 'late refresh() playerMetadata A must not overwrite external B');
            assert.strictEqual(mt10._trackGen || 0, g10, 'late refresh() A must not bump gen');
            assert.strictEqual(mt10.cover, null, 'late refresh() coverArt A must be rejected');
            mt10.stop();

            // 11. T056 #2b: late refresh() BT mainMenuMetadata SongA after BT->USB + SongB must be rejected
            const mt11 = new MediaTracker({ log: noopLog });
            mt11.feedHmiMenu({ selectedEntryId: 2, menuEntries: [{ id: 1, iconKind: 'USB' }, { id: 2, iconKind: 'BLUETOOTH' }] });
            mt11.feedHmiMetadata({ firstLineText: 'BTArt', firstLineType: 'ARTIST', secondLineText: 'BTAlb', secondLineType: 'ALBUM', trackId: 1 }, 1000);
            mt11._hmiSub = {
                proxy: {
                    getValue: (k) => {
                        if (k === 'mainMenuMetadata') return new Promise((r) => setTimeout(() => r({ firstLineText: 'BTArt', secondLineText: 'BTAlb', thirdLineText: 'OldBTSongA' }), 90));
                        return Promise.resolve(null);
                    },
                },
            };
            mt11.refresh();
            await sleep(15);
            mt11.feedHmiMenu({ selectedEntryId: 1, menuEntries: [{ id: 1, iconKind: 'USB' }, { id: 2, iconKind: 'BLUETOOTH' }] });
            mt11.feedHmiMetadata({ firstLineText: 'USBArt', firstLineType: 'ARTIST', secondLineText: 'USBAlb', secondLineType: 'ALBUM', trackId: 2 }, 1500);
            mt11.feedHmiMainMenuMetadata({ firstLineText: 'USBArt', secondLineText: 'USBAlb', thirdLineText: 'USBSongB' }, 1510);
            const g11 = mt11._trackGen || 0;
            await sleep(150);
            assert.strictEqual(mt11.hmiMainThird, 'USBSongB', 'late BT mainMenuMetadata must not overwrite USB SongB');
            assert.strictEqual(mt11._trackGen || 0, g11, 'late BT mainMenuMetadata must not bump gen');
            mt11.stop();

            // 12. T056 #2c: overlapping refresh() invalidates earlier batch; reliable coverArt.trackId mismatch rejected
            const mt12 = new MediaTracker({ log: noopLog });
            mt12.feedHmiMetadata({ firstLineText: 'ArtA', firstLineType: 'ARTIST', secondLineText: 'AlbA', secondLineType: 'ALBUM', trackId: 2 }, 1000);
            mt12._hmiSub = {
                proxy: {
                    getValue: (k) => {
                        if (k === 'coverArt') return new Promise((r) => setTimeout(() => r({ coverArtId: 1, trackId: 1, totalSize: pngRed.length, offset: 0, coverArt: pngRed }), 40));
                        return Promise.resolve(null);
                    },
                },
            };
            mt12.refresh();
            await sleep(120);
            assert.strictEqual(mt12.cover, null, 'coverArt with conflicting reliable trackId must be rejected');
            mt12.stop();

            // 12b. T056 #2d: second overlapping refresh() cancels first refresh's late playerMetadata/coverArt
            const mt12b = new MediaTracker({ log: noopLog });
            mt12b.feedHmiMetadata({ firstLineText: 'ArtBase', firstLineType: 'ARTIST', secondLineText: 'AlbBase', secondLineType: 'ALBUM', trackId: 10 }, 1000);
            let rCall = 0;
            mt12b._hmiSub = {
                proxy: {
                    getValue: (k) => {
                        const myCall = rCall;
                        if (k === 'playerMetadata') {
                            return myCall === 1
                                ? new Promise((r) => setTimeout(() => r({ firstLineText: 'ArtOld', firstLineType: 'ARTIST', secondLineText: 'AlbOld', secondLineType: 'ALBUM', trackId: 11 }), 90))
                                : new Promise((r) => setTimeout(() => r({ firstLineText: 'ArtNew', firstLineType: 'ARTIST', secondLineText: 'AlbNew', secondLineType: 'ALBUM', trackId: 12 }), 20));
                        }
                        if (k === 'coverArt') {
                            return myCall === 1
                                ? new Promise((r) => setTimeout(() => r({ coverArtId: 11, trackId: 11, totalSize: pngRed.length, offset: 0, coverArt: pngRed }), 100))
                                : Promise.resolve(null);
                        }
                        return Promise.resolve(null);
                    },
                },
            };
            rCall = 1; mt12b.refresh();
            await sleep(5);
            rCall = 2; mt12b.refresh();
            await sleep(170);
            assert.strictEqual(mt12b.hmiMeta.trackId, 12, 'overlapping refresh() must keep newer batch trackId 12');
            assert.strictEqual(mt12b.cover, null, 'first overlapping refresh() late coverArt must be rejected');
            mt12b.stop();

            // 13. T056 #3a/#3b: bound coalescing across meta+main, prog+main+meta (preserving 2.15/210), and distinct trackId 3
            const mt13 = new MediaTracker({ log: noopLog });
            let refetches13 = 0;
            mt13._scheduleCoverRefetch = () => { refetches13++; };
            mt13.feedHmiMetadata({ firstLineText: 'ArtA', firstLineType: 'ARTIST', secondLineText: 'AlbA', secondLineType: 'ALBUM', trackId: 1 }, 1000);
            mt13.feedHmiMainMenuMetadata({ firstLineText: 'ArtA', secondLineText: 'AlbA', thirdLineText: 'SongA' }, 1000);
            mt13.feedHmiProgress({ elapsed: 109, total: 200 }, 2000);
            const g13a = mt13._trackGen || 0;
            refetches13 = 0;
            mt13.feedHmiMetadata({ firstLineText: 'ArtA', firstLineType: 'ARTIST', secondLineText: 'AlbA', secondLineType: 'ALBUM', trackId: 2 }, 3000);
            mt13.feedHmiMainMenuMetadata({ firstLineText: 'ArtA', secondLineText: 'AlbA', thirdLineText: 'SongB' }, 3050);
            assert.strictEqual((mt13._trackGen || 0) - g13a, 1, 'ID 1->2 + main SongB within 600ms must coalesce to gen+1');
            assert.strictEqual(refetches13, 1, 'ID 1->2 + main SongB must refetch once');
            // Next track via prog -> advance(2.15/210) -> main -> meta(trackId=3)
            mt13.feedHmiProgress({ elapsed: 109, total: 200 }, 3500);
            const g13b = mt13._trackGen || 0;
            refetches13 = 0;
            mt13.feedHmiProgress({ elapsed: 0, total: 210 }, 4000);
            mt13.feedHmiProgress({ elapsed: 2.15, total: 210 }, 4050);
            mt13.feedHmiMainMenuMetadata({ firstLineText: 'ArtA', secondLineText: 'AlbA', thirdLineText: 'SongC' }, 4080);
            mt13.feedHmiMetadata({ firstLineText: 'ArtA', firstLineType: 'ARTIST', secondLineText: 'AlbA', secondLineType: 'ALBUM', trackId: 3 }, 4150);
            assert.strictEqual((mt13._trackGen || 0) - g13b, 1, 'prog+main+meta(3) must coalesce to gen+1');
            assert.strictEqual(refetches13, 1, 'prog+main+meta(3) must refetch once');
            assert.ok(mt13.time && mt13.time.elapsedSec === 2.15 && mt13.time.totalSec === 210, 'coalesced prog->meta must preserve elapsedSec=2.15 / totalSec=210');
            // Subsequent distinct trackId 4 must still bump
            mt13.feedHmiMetadata({ firstLineText: 'ArtA', firstLineType: 'ARTIST', secondLineText: 'AlbA', secondLineType: 'ALBUM', trackId: 4 }, 4300);
            assert.strictEqual((mt13._trackGen || 0) - g13b, 2, 'subsequent distinct trackId 4 must still bump gen');
            mt13.stop();

            // 14. T056 #3c: BT progress reset -> BT->USB switch -> USB trackId 2 must NOT be swallowed
            const mt14 = new MediaTracker({ log: noopLog });
            let refetches14 = 0;
            mt14._scheduleCoverRefetch = () => { refetches14++; };
            mt14.feedHmiMenu({ selectedEntryId: 2, menuEntries: [{ id: 1, iconKind: 'USB' }, { id: 2, iconKind: 'BLUETOOTH' }] });
            mt14.feedHmiMetadata({ firstLineText: 'BTArt', firstLineType: 'ARTIST', secondLineText: 'BTAlb', secondLineType: 'ALBUM', trackId: 1 }, 1000);
            mt14.feedHmiProgress({ elapsed: 109, total: 200 }, 2000);
            mt14.feedHmiProgress({ elapsed: 0, total: 200 }, 3000);
            const g14 = mt14._trackGen || 0;
            refetches14 = 0;
            mt14.feedHmiMenu({ selectedEntryId: 1, menuEntries: [{ id: 1, iconKind: 'USB' }, { id: 2, iconKind: 'BLUETOOTH' }] });
            mt14.feedHmiMetadata({ firstLineText: 'USBArt', firstLineType: 'ARTIST', secondLineText: 'USBAlb', secondLineType: 'ALBUM', trackId: 2 }, 3150);
            assert.strictEqual((mt14._trackGen || 0) - g14, 1, 'USB trackId 2 after BT progress reset must NOT be swallowed');
            assert.strictEqual(refetches14, 1);
            mt14.stop();

            // 15. T056 P2: coverQueryStats & MP trackGenReasons populated
            const mt15 = new MediaTracker({ log: noopLog });
            mt15.feedMediaPlayerState('PLAYING', 1000, 'CarPlayMedia');
            mt15.feedMediaPlayerMetadata([{ key: 3, value: 'S1' }, { key: 5, value: 'A1' }, { key: 16, value: coverFile }], 1000, 'CarPlayMedia');
            await sleep(220);
            assert.ok(mt15.coverQueryStats && mt15.coverQueryStats.ok >= 1, 'coverQueryStats.ok must increment on loaded file');
            assert.ok(mt15.trackGenReasons && mt15.trackGenReasons.mp_meta >= 1, 'trackGenReasons.mp_meta must increment');
            assert.strictEqual(mt15.trackGenReasons.other, 0, 'MP track change must not fall into other');
            mt15.stop();

            // 16. T057 A: normal warm refresh() across all 3 orders (meta->main->cover, main->meta->cover, cover->meta->main) updates title & cover to SongB
            const warmOrders = [
                { name: 'meta->main->cover', metaMs: 10, mainMs: 50, coverMs: 90 },
                { name: 'main->meta->cover', metaMs: 50, mainMs: 10, coverMs: 90 },
                { name: 'cover->meta->main', metaMs: 50, mainMs: 90, coverMs: 10 },
            ];
            for (let oi = 0; oi < warmOrders.length; oi++) {
                const ord = warmOrders[oi];
                const mtw = new MediaTracker({ log: noopLog });
                mtw.feedHmiMetadata({ firstLineText: 'ArtA', firstLineType: 'ARTIST', secondLineText: 'AlbA', secondLineType: 'ALBUM', trackId: 1 }, Date.now());
                mtw.feedHmiMainMenuMetadata({ firstLineText: 'ArtA', secondLineText: 'AlbA', thirdLineText: 'SongA' }, Date.now());
                mtw.feedHmiCoverArt({ coverArtId: 1, trackId: 1, totalSize: pngRed.length, offset: 0, coverArt: pngRed }, true, true);
                assert.ok(mtw.cover && mtw.cover.d[0] === 220, ord.name + ' initial cover must be red');
                mtw._hmiSub = {
                    proxy: {
                        getValue: (k) => {
                            if (k === 'playerMetadata') return new Promise((r) => setTimeout(() => r({ firstLineText: 'ArtA', firstLineType: 'ARTIST', secondLineText: 'AlbA', secondLineType: 'ALBUM', trackId: 2 }), ord.metaMs));
                            if (k === 'mainMenuMetadata') return new Promise((r) => setTimeout(() => r({ firstLineText: 'ArtA', secondLineText: 'AlbA', thirdLineText: 'SongB' }), ord.mainMs));
                            if (k === 'coverArt') return new Promise((r) => setTimeout(() => r({ coverArtId: 2, trackId: 2, totalSize: png.length, offset: 0, coverArt: png }), ord.coverMs));
                            return Promise.resolve(null);
                        },
                    },
                };
                mtw.refresh();
                await sleep(260);
                assert.strictEqual(mtw.hmiMeta.trackId, 2, ord.name + ' must update trackId to 2');
                assert.strictEqual(mtw.hmiMainThird, 'SongB', ord.name + ' must update title to SongB');
                assert.ok(mtw.cover && mtw.cover.d[1] === 204, ord.name + ' must commit new green cover B');
                mtw.stop();
            }

            // 17. T057 B: real seek -> settled old query (red A) -> 510ms real next track (trackId 2 + SongB) must refetch and show green B
            const mt17 = new MediaTracker({ log: noopLog });
            let qPhase = 'old';
            let qCount = 0;
            mt17._hmiSub = {
                proxy: {
                    getValue: (k) => {
                        if (k === 'coverArt') {
                            qCount++;
                            const img = qPhase === 'old' ? pngRed : png;
                            const tid = qPhase === 'old' ? 1 : 2;
                            return Promise.resolve({ coverArtId: tid, trackId: tid, totalSize: img.length, offset: 0, coverArt: img });
                        }
                        return Promise.resolve(null);
                    },
                },
            };
            const tSeek0 = Date.now();
            mt17.feedHmiMetadata({ firstLineText: 'ArtA', firstLineType: 'ARTIST', secondLineText: 'AlbA', secondLineType: 'ALBUM', trackId: 1 }, tSeek0 - 5000);
            mt17.feedHmiMainMenuMetadata({ firstLineText: 'ArtA', secondLineText: 'AlbA', thirdLineText: 'SongA' }, tSeek0 - 5000);
            mt17.feedHmiCoverArt({ coverArtId: 1, trackId: 1, totalSize: pngRed.length, offset: 0, coverArt: pngRed }, true, true);
            // Song A has been playing long enough before the seek (>1200ms coverJustArrived window).
            mt17._coverUpdatedAt = tSeek0 - 5000;
            mt17._lastTrackChangeAt = tSeek0 - 5000;
            mt17.feedHmiProgress({ elapsed: 109, total: 200 }, tSeek0 + 10);
            mt17.feedHmiProgress({ elapsed: 0, total: 200 }, tSeek0 + 20);
            const waitSeek1 = Date.now();
            while ((qCount < 1 || !(mt17._boundToken && mt17._boundToken.settled) || !mt17.cover || mt17.cover.d[0] !== 220) && Date.now() - waitSeek1 < 1200) {
                await sleep(15);
            }
            assert.ok(qCount >= 1 && mt17._boundToken && mt17._boundToken.settled && mt17.cover && mt17.cover.d[0] === 220, 'old seek query must have settled with red A');
            await sleep(25);
            qPhase = 'new';
            const qBefore = qCount;
            const tNext = tSeek0 + 530; // 510ms after seek reset
            mt17.feedHmiMetadata({ firstLineText: 'ArtA', firstLineType: 'ARTIST', secondLineText: 'AlbA', secondLineType: 'ALBUM', trackId: 2 }, tNext);
            mt17.feedHmiMainMenuMetadata({ firstLineText: 'ArtA', secondLineText: 'AlbA', thirdLineText: 'SongB' }, tNext + 20);
            const waitSeek2 = Date.now();
            while ((qCount <= qBefore || !mt17.cover || mt17.cover.d[1] !== 204) && Date.now() - waitSeek2 < 1500) {
                await sleep(15);
            }
            assert.strictEqual(mt17.hmiMainThird, 'SongB', 'next track title must be SongB');
            assert.ok(qCount > qBefore, 'real next track after settled seek query must issue a new coverArt query');
            assert.ok(mt17.cover && mt17.cover.d[1] === 204, 'real next track after settled seek query must display green cover B');
            mt17.stop();
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    await test('C052 v0.10.6: legacy CJK 8KB pack index, severe RSS spike escalation & classic SUPPORT cleanup', async () => {
        const os = require('os');
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-c052-'));
        try {
            // 1. Verify cjk_legacy_index.pack matches vendor cjk.json byte-for-byte & all 65,536 BMP bits
            const cjkIdx = require(path.join(__dirname, '..', 'scripts', 'build_cjk_legacy_index'));
            const verifyRes = cjkIdx.verifyPackBuffer();
            assert.strictEqual(verifyRes.bytes, 8208, 'cjk_legacy_index.pack must be 8208 bytes');
            assert.strictEqual(verifyRes.bmpCount, 7373, 'cjk_legacy_index.pack must contain 7373 BMP glyphs');
            assert.strictEqual(verifyRes.extraCount, 0, 'cjk_legacy_index.pack must have 0 extra non-BMP glyphs');
            if (process.env.REQUIRE_DIST === '1') {
                const distPack = path.join(__dirname, '..', 'dist', 'id7_cockpit_plus', 'source', 'javascript', 'cjk_legacy_index.pack');
                assert.ok(fs.existsSync(distPack), 'dist bundle must include cjk_legacy_index.pack');
                assert.ok(fs.readFileSync(distPack).equals(fs.readFileSync(cjkIdx.DEFAULT_PACK_PATH)), 'dist cjk_legacy_index.pack must equal source pack');
            }

            // 2. Runtime bmw_font.js: missing codepoints return exact '?' width WITHOUT reading cjk.json; malformed/mismatch falls back safely
            const fontsPath = require.resolve(path.join(__dirname, '..', 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'fonts'));
            const bmwFontPath = require.resolve(path.join(APP_DIR, 'bmw_font'));
            delete require.cache[fontsPath];
            delete require.cache[bmwFontPath];
            const freshFonts = require(fontsPath);
            const freshBmw = require(bmwFontPath);
            const labelFont = freshFonts.get('label', 24);
            const origQ = freshFonts.baked.resolveGlyph(labelFont, 63);
            const origQWidth = freshFonts.baked.measureMixed(labelFont, 24, '\u{10FFFF}', 0);
            let cjkJsonReads = 0;
            const origReadSync = fs.readFileSync;
            fs.readFileSync = function (p) {
                if (typeof p === 'string' && p.indexOf('cjk.json') >= 0) cjkJsonReads++;
                return origReadSync.apply(fs, arguments);
            };
            try {
                freshBmw._resetLegacyCjkIndexForTest();
                freshBmw.installStockBmwFonts(freshFonts, { cacheDir: tmp });
                const rMissing = freshFonts.resolveGlyph(labelFont, 0x10ffff);
                const rEmoji = freshFonts.resolveGlyph(labelFont, 0x1f600);
                assert.ok(rMissing && rMissing.g && rMissing.g === origQ.g, 'U+10FFFF missing glyph must preserve exact "?" glyph');
                assert.ok(rEmoji && rEmoji.g && rEmoji.g === origQ.g, 'Emoji missing glyph must preserve exact "?" glyph');
                assert.strictEqual(freshFonts.measureMixed(labelFont, 24, '\u{10FFFF}', 0), origQWidth, 'missing glyph measureMixed width must match "?"');
                assert.strictEqual(cjkJsonReads, 0, 'missing codepoints must NOT read cjk.json when 8KB pack index is valid');
                assert.strictEqual(freshBmw._getLegacyCjkIndexState(), 1, 'valid pack index must enter ready state');

                // Malformed/truncated pack must fail-open safely (state -1, no throw)
                const badPack = path.join(tmp, 'bad.pack');
                fs.writeFileSync(badPack, Buffer.from('BAD!'));
                freshBmw._resetLegacyCjkIndexForTest({ packPath: badPack });
                const rBad = freshFonts.resolveGlyph(labelFont, 0x10ffff);
                assert.ok(rBad && rBad.g, 'truncated pack must fail-open safely');
                assert.strictEqual(freshBmw._getLegacyCjkIndexState(), -1, 'truncated pack must mark index unavailable');

                // Size-mismatch cjk.json must fail-open safely
                const wrongJson = path.join(tmp, 'cjk_wrong.json');
                fs.writeFileSync(wrongJson, '{}');
                freshBmw._resetLegacyCjkIndexForTest({ jsonPath: wrongJson });
                const rMis = freshFonts.resolveGlyph(labelFont, 0x10ffff);
                assert.ok(rMis && rMis.g, 'size-mismatched cjk.json must fail-open safely');
                assert.strictEqual(freshBmw._getLegacyCjkIndexState(), -1, 'size mismatch must mark index unavailable');
            } finally {
                fs.readFileSync = origReadSync;
                freshBmw._resetLegacyCjkIndexForTest();
            }

            // 3. diag_recorder.js severe RSS spike escalation (169 -> 49s -> 203 -> 217 -> 205 + all guards)
            const { DiagRecorder } = require(path.join(APP_DIR, 'diag_recorder'));
            const tracePath = path.join(tmp, 'diag_trace.jsonl');
            const diagDir = path.join(tmp, 'diag');
            const framesDir = path.join(tmp, 'frames');
            const dataDir = path.join(tmp, 'data');
            fs.mkdirSync(diagDir, { recursive: true });
            fs.mkdirSync(framesDir, { recursive: true });
            fs.mkdirSync(dataDir, { recursive: true });
            const dr = new DiagRecorder({ tracePath, diagDir, framesDir, dataDir, appVersion: '0.10.6' });
            dr.active = true;
            dr.session = 's-c052';
            const recorded = [];
            dr.recordEvent = (type, payload) => { recorded.push({ type, payload }); };
            dr.flush = () => {};
            dr._updateBreadcrumb = () => {};
            dr._sessionHwmBaseMB = 149;

            // Minor deep capture at t=100000 (169 MB, hwm_jump)
            dr._handleMemSpike(['hwm_jump'], { rssMB: 169, hwmMB: 169 }, 100000, 12);
            dr._smapsInFlight = false;
            assert.strictEqual(dr._spikeDeepCount, 1);
            assert.strictEqual(dr._lastSpikeDeepSevere, false);

            // Severe spike <10s later (t=105000) MUST be blocked
            dr._handleMemSpike(['rss_jump', 'rss_190'], { rssMB: 195, hwmMB: 195 }, 105000, 30);
            assert.strictEqual(dr._spikeDeepCount, 1, 'severe spike <10s after deep capture must be blocked');

            // Severe spike 49s later (t=149000, 203 MB, delta 36) MUST escalate (deepCount 1->2)
            dr._handleMemSpike(['rss_jump', 'hwm_jump', 'rss_190', 'hwm_190'], { rssMB: 203, hwmMB: 203 }, 149000, 36);
            assert.strictEqual(dr._spikeDeepCount, 2, 'severe spike 49s after minor deep capture must escalate');
            assert.strictEqual(dr._lastSpikeDeepSevere, true);
            const escEv = recorded.find((e) => e.type === 'mem_spike' && e.payload.rssMB === 203);
            assert.ok(escEv && escEv.payload.deep === true && escEv.payload.severeEscalation === true);

            // While _smapsInFlight is true, 217 MB at +1s MUST stay light-only
            dr._handleMemSpike(['rss_jump', 'hwm_jump'], { rssMB: 217, hwmMB: 217 }, 150000, 30);
            assert.strictEqual(dr._spikeDeepCount, 2, 'in-flight smaps must keep 217 MB light-only');
            dr._smapsInFlight = false;

            // Consecutive severe spike within <60s (t=170000) MUST be blocked because _lastSpikeDeepSevere===true
            dr._handleMemSpike(['rss_jump'], { rssMB: 220, hwmMB: 220 }, 170000, 30);
            assert.strictEqual(dr._spikeDeepCount, 2, 'consecutive severe spike within 60s must be blocked');

            // Normal minor deep capture after >=60s (t=215000) MUST reset _lastSpikeDeepSevere to false
            dr._handleMemSpike(['hwm_jump'], { rssMB: 175, hwmMB: 225 }, 215000, 10);
            dr._smapsInFlight = false;
            assert.strictEqual(dr._spikeDeepCount, 3);
            assert.strictEqual(dr._lastSpikeDeepSevere, false, 'normal minor deep capture after 60s must restore escalation eligibility');

            // Next severe spike 15s later (t=230000) escalates again (deepCount 3->4)
            dr._handleMemSpike(['rss_jump'], { rssMB: 228, hwmMB: 228 }, 230000, 28);
            dr._smapsInFlight = false;
            assert.strictEqual(dr._spikeDeepCount, 4);

            // Hard cap SPIKE_MAX_DEEP = 6 is never exceeded
            dr._handleMemSpike(['hwm_jump'], { rssMB: 180, hwmMB: 230 }, 300000, 10);
            dr._smapsInFlight = false;
            dr._handleMemSpike(['rss_jump'], { rssMB: 235, hwmMB: 235 }, 320000, 30);
            dr._smapsInFlight = false;
            assert.strictEqual(dr._spikeDeepCount, 6);
            dr._handleMemSpike(['rss_jump', 'rss_190'], { rssMB: 245, hwmMB: 245 }, 400000, 40);
            assert.strictEqual(dr._spikeDeepCount, 6, 'SPIKE_MAX_DEEP = 6 must never be exceeded');

            // _resetSessionDiagCounters resets _lastSpikeDeepSevere
            dr._resetSessionDiagCounters();
            assert.strictEqual(dr._lastSpikeDeepSevere, false, '_resetSessionDiagCounters must reset _lastSpikeDeepSevere');
            assert.strictEqual(dr._spikeDeepCount, 0);

            // 4. Classic SUPPORT screen in main.js clears cachedDonateQrPng on hide & stop and has accurate GPL-3.0 wording (no GPU-missing '§')
            const mainSrc = fs.readFileSync(path.join(APP_DIR, 'main.js'), 'utf8');
            assert.ok(mainSrc.indexOf('else cachedDonateQrPng = null;') >= 0, 'main.js must clear cachedDonateQrPng when SUPPORT hides');
            assert.ok(mainSrc.indexOf('Sec. 15-16') >= 0 && mainSrc.indexOf('Sec. 5/7') >= 0, 'main.js classic SUPPORT must cite GPL-3.0 Sec. 15-16 and Sec. 5/7');
            assert.strictEqual(mainSrc.indexOf('\u00a7'), -1, 'main.js must not use § missing from GPU baked studio font');
            const gitAttr = fs.readFileSync(path.join(__dirname, '..', '.gitattributes'), 'utf8');
            assert.ok(gitAttr.indexOf('vendor/cauliflowermossgrape-idrive7-apps/kit/runtime/fonts/cjk.json text eol=lf') >= 0, '.gitattributes must pin cjk.json to LF');
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    await test('C053-Batch1-A: #348 sleep guard, parked getter compat, _scanIpc sleep skip & Top-3 VMA sanitization', async () => {
        const cond = require(path.join(VENDOR, 'kit', 'runtime', 'condition'));
        const { Diag } = require(path.join(VENDOR, 'kit', 'runtime', 'diag'));
        const { SignalHub } = require(path.join(APP_DIR, 'signals'));
        const perfSampler = require(path.join(APP_DIR, 'perf_sampler'));

        // 1. T062 trace: state 7 + power 50 > 61s -> parked=false; power 0 (preserving offSince) -> parked=true; power 99 -> parked=false
        let fakeNow = 1000000;
        const origNow = Date.now;
        Date.now = () => fakeNow;
        try {
            const watched = {};
            let sendCalls = 0;
            const fakeSignals = {
                watch: (iface, inst, handlers) => { watched[iface] = handlers; return Promise.resolve({}); },
                proxy: () => Promise.resolve({}),
                on: () => Promise.resolve(),
                onAvailable: () => Promise.resolve(),
                call: () => {
                    sendCalls++;
                    if (sendCalls === 1) return Promise.resolve({ TasuErrorEnum: 'APP_REQUEST_TEMPORARILY_NOT_ACCEPTED' });
                    return Promise.resolve({ TasuErrorEnum: 'NO_ERROR' });
                },
            };
            const quietLog = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
            const d = new Diag(fakeSignals, quietLog);
            d.busyMs = 5;
            await d.init();
            assert.strictEqual(cond.powerSleeping(50), false, 'power 50 is plain screen-off, not explicit sleep');
            assert.strictEqual(cond.powerSleeping(0), true, 'power 0 is explicit sleep');
            assert.strictEqual(cond.powerSleeping(9), true, 'power 9 is explicit sleep');

            watched[cond.IFACE].VehicleCondition({ statusConditionVehicle: 7 });
            watched['de.bmw.infotainment.lifecycle.lifecycle.Lifecycle'].powerStateDetailed(50);
            fakeNow += 61000;
            assert.strictEqual(d.parked(), false, 'state 7 + screen-off 50 > 61s must NOT be parked');

            watched['de.bmw.infotainment.lifecycle.lifecycle.Lifecycle'].powerStateDetailed(0);
            assert.strictEqual(d.parked(), true, 'explicit sleep 0 preserving offSince > 60s must immediately be parked');

            watched['de.bmw.infotainment.lifecycle.lifecycle.Lifecycle'].powerStateDetailed(99);
            assert.strictEqual(d.parked(), false, 'wake power 99 must clear parked');

            // BUSY wait interrupted by explicit sleep 9 across grace: calls 2 -> 1
            sendCalls = 0;
            const pReq = d.physical(0x12, 0x22, [0xF4, 0x42], 200, null, { retryBaseMs: 20 });
            await new Promise((r) => setTimeout(r, 5));
            watched['de.bmw.infotainment.lifecycle.lifecycle.Lifecycle'].powerStateDetailed(9);
            fakeNow += 61000;
            const res = await pReq;
            assert.strictEqual(res, null, 'physical() held after BUSY sleep transition must return null');
            assert.strictEqual(sendCalls, 1, 'BUSY retry must NOT send a 2nd request once parked');
        } finally {
            Date.now = origNow;
        }

        // 2. ReadOnlyDiag boolean getter parked=true must make SignalHub.isSleeping() === true & skip _scanIpc
        const hub = new SignalHub({ settings: { get: () => true }, log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } }, { noDiag: true });
        hub.diag = { get parked() { return true; } };
        assert.strictEqual(hub.isSleeping(), true, 'isSleeping() must support boolean getter diag.parked');
        let dirScanned = false;
        const origReaddir = fs.readdirSync;
        fs.readdirSync = () => { dirScanned = true; return []; };
        try {
            hub._scanIpc();
            assert.strictEqual(dirScanned, false, '_scanIpc() must return early when sleeping');
        } finally {
            fs.readdirSync = origReaddir;
        }

        // 3. Top-3 VMA parser & sanitizer (rank by private/anon without summing, strip paths/addresses/app names)
        const fakeSmaps = [
            '7f0000000000-7f0004000000 rw-p 00000000 00:00 0',
            'Rss:              65536 kB',
            'Private_Dirty:    61440 kB',
            'Private_Clean:        0 kB',
            'Anonymous:        61440 kB',
            '7f0010000000-7f0012000000 r-xp 00000000 fd:01 123 /usr/lib/libvsomeip.so.3',
            'Rss:              20480 kB',
            'Private_Dirty:    16384 kB',
            'Private_Clean:     2048 kB',
            'Anonymous:            0 kB',
            '7f0020000000-7f0021000000 rw-p 00000000 fd:01 456 /var/opt/secret_user_app/my_private_name.dat',
            'Rss:              10240 kB',
            'Private_Dirty:     8192 kB',
            'Private_Clean:        0 kB',
            'Anonymous:         8192 kB',
            '7f0030000000-7f0030100000 rw-p 00000000 00:00 0 [heap]',
            'Rss:               4096 kB',
            'Private_Dirty:     4096 kB',
            'Private_Clean:        0 kB',
            'Anonymous:         4096 kB',
        ].join('\n');
        const vmaRes = perfSampler.parseTopVmas(fakeSmaps);
        assert.strictEqual(vmaRes.status, 'ok');
        assert.strictEqual(vmaRes.top.length, 3);
        assert.strictEqual(vmaRes.top[0].label, '[anon]');
        assert.strictEqual(vmaRes.top[0].privMB, 60, 'privMB must NOT sum priv+anon');
        assert.strictEqual(vmaRes.top[1].label, 'libvsomeip.so.3');
        assert.strictEqual(vmaRes.top[2].label, '[file]', 'arbitrary app paths must be sanitized to [file]');
        assert.strictEqual(JSON.stringify(vmaRes).indexOf('secret_user_app'), -1, 'no raw path leakage');
        assert.strictEqual(JSON.stringify(vmaRes).indexOf('7f00'), -1, 'no raw VMA address leakage');
    });

    await test('C053-Batch1-C: M-cluster linked lower group lift (y+h<=644, >=10px gap), panel-only yield & migration', async () => {
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { migrateLaneSettings } = require(path.join(APP_DIR, 'driver_profile'));

        // Legacy m_compat migration
        const mig = { clusterProfile: 'm_compat' };
        assert.strictEqual(migrateLaneSettings(mig), true);
        assert.strictEqual(mig.mClusterMode, true);
        const noMig = { clusterProfile: 'standard' };
        migrateLaneSettings(noMig);
        assert.strictEqual(noMig.mClusterMode, undefined);

        // User's +20 center_panel config: eta_pill + cluster_cid_lane must NOT overlap and all panel layers <= 644
        const r = new OverlayRenderer({ log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } });
        r.isBench = true;
        const laneRgba = Buffer.alloc(64 * 24 * 4, 255);
        const mkModel = (driveMode, mdriveActive) => ({
            units: { system: 'metric', tempUnit: 'C', speedUnit: 'kmh', distUnit: 'km', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' },
            profile: { vehicleType: 'ice', isEv: false, mode: 'gas_warm', isCold: false },
            efficiency: { fuelLPer100km: 8.5, isDfco: false },
            telemetry: {
                speedKmh: 60, rpm: 2000, stage: 'D', gear: 4, driveMode: driveMode || 'comfort',
                mdriveActive: Boolean(mdriveActive), oilTempC: 90, coolantTempC: 88, cabinTempC: 22, soc12: 85,
                navRouteActive: true,
                hudNav: { routeActive: true, hasLanes: false, eta: { text: '12:34', remainSec: 600, remainMeters: 5000 } },
            },
            cidVision: { app: 'amap', lane: { active: true, rgba: laneRgba, w: 64, h: 24, hash: 'h1' } },
        });
        const baseSettings = {
            enabled: true, displayTarget: 'both', mapHostMode: 'center_panel',
            mClusterMode: true, mClusterYieldSM: false, clusterPauseInSport: false,
            clusterEtaPill: true, etaPillNudgeY: 20, clusterCidLaneNudgeY: 20,
            amapLaneOutput: 'cutout', cabinTempDisplay: true,
            cornerLeftDisplay: 'oil_cool', cornerRightDisplay: 'soc12',
        };
        r.render(mkModel('comfort', false), baseSettings, 10000);
        assert.strictEqual(r.lastSummary.panelAllowed, true);
        const ep = r.layers.eta_pill.rect;
        const cl = r.layers.cluster_cid_lane.rect;
        assert.ok(ep.y + ep.h <= 644, 'eta_pill bottom must be <= 644, got ' + (ep.y + ep.h));
        assert.ok(cl.y + cl.h <= 644, 'cluster_cid_lane bottom must be <= 644, got ' + (cl.y + cl.h));
        assert.ok(ep.y - (cl.y + cl.h) >= 10, 'gap between lane and eta must be >= 10px, got ' + (ep.y - (cl.y + cl.h)));
        Object.keys(r.layers).forEach((k) => {
            const ly = r.layers[k];
            if (ly.target === 'panel' && ly.visible) {
                assert.ok(ly.rect.y + ly.rect.h <= 644, 'panel layer ' + k + ' bottom must be <= 644, got ' + (ly.rect.y + ly.rect.h));
            }
        });

        // M Sport yield_panel policy releases panel ONLY (no sportPaused / no -sport lease), HUD stays independent
        r.render(mkModel('sport', false), Object.assign({}, baseSettings, { mClusterSportPolicy: 'yield_panel' }), 11000);
        assert.strictEqual(r.lastSummary.mPanelYield, true);
        assert.strictEqual(r.lastSummary.sportPaused, false, 'mPanelYield must NOT trigger legacy sportPaused');
        assert.strictEqual(r.lastSummary.panelAllowed, false);
        assert.strictEqual(r.lastSummary.showHud, true, 'HUD must stay independent on M panel yield');

        // Non-M regular Sport mode does NOT trigger mPanelYield when mClusterMode is OFF
        r.render(mkModel('sport', false), Object.assign({}, baseSettings, { mClusterMode: false }), 12000);
        assert.strictEqual(r.lastSummary.mPanelYield, false);
        assert.strictEqual(r.lastSummary.panelAllowed, true);
    });

    await test('C053-Batch1-D: BEV 6-unit decode, raw=1000 preserved, regen 0.0/99+, parked --- & early BEV detect', async () => {
        const unitsMod = require(path.join(APP_DIR, 'units'));
        const { bcEvToKmPerKwh } = require(path.join(APP_DIR, 'signals'));
        const { EfficiencyTracker } = require(path.join(APP_DIR, 'efficiency'));
        const { VehicleProfile } = require(path.join(APP_DIR, 'vehicle_profile'));

        // All 6 vehicle EV unit enums decoded cleanly
        assert.strictEqual(unitsMod.decodeCarUnits({ unitOfMeasurementConsumptionElectric: 1 }).evEffUnit, 'kwh_100km');
        assert.strictEqual(unitsMod.decodeCarUnits({ unitOfMeasurementConsumptionElectric: 2 }).evEffUnit, 'mi_kwh');
        assert.strictEqual(unitsMod.decodeCarUnits({ unitOfMeasurementConsumptionElectric: 3 }).evEffUnit, 'km_kwh');
        assert.strictEqual(unitsMod.decodeCarUnits({ unitOfMeasurementConsumptionElectric: 4 }).evEffUnit, 'wh_km');
        assert.strictEqual(unitsMod.decodeCarUnits({ unitOfMeasurementConsumptionElectric: 5 }).evEffUnit, 'wh_mi');
        assert.strictEqual(unitsMod.decodeCarUnits({ unitOfMeasurementConsumptionElectric: 6 }).evEffUnit, 'kwh_100mi');
        assert.strictEqual(unitsMod.decodeCarUnits({ unitOfMeasurementConsumptionElectric: 'KWH_PER_100ML' }).evEffUnit, 'kwh_100mi');

        // Never blanket-discard raw=1000; respect commaPos & KombiIF 4095 sentinel
        assert.strictEqual(bcEvToKmPerKwh(4095, 1, 1, false), null, '4095 is invalid sentinel');
        assert.strictEqual(bcEvToKmPerKwh(1000, 1, 1, false), 1, '1000 with commaPos=1 -> 100.0 kWh/100km -> 1 km/kWh');
        assert.strictEqual(bcEvToKmPerKwh(1000, 1, 2, false), 10, '1000 with commaPos=2 -> 10.00 kWh/100km -> 10 km/kWh');
        assert.strictEqual(bcEvToKmPerKwh(1000, 4, 0, false), 1, '1000 Wh/km -> 1 km/kWh');

        // T062 reproduction: 50 km/h engine-off with -5 / 0 / 50 / missing kW
        const et = new EfficiencyTracker();
        const uKwh = { evEffUnit: 'kwh_100km' };
        const uMi = { evEffUnit: 'mi_kwh' };
        const rNeg = et.update({ speedKmh: 50, engineOn: false, hvKw: -5 }, 1000);
        assert.strictEqual(rNeg.evIsRegen, true);
        assert.strictEqual(unitsMod.formatEvEff(rNeg.evKmPerKwh, uKwh, { isRegen: rNeg.evIsRegen }).value, '0.0', 'regen must show 0.0 kWh/100km');
        assert.strictEqual(unitsMod.formatEvEff(rNeg.evKmPerKwh, uMi, { isRegen: rNeg.evIsRegen }).value, '99+', 'reciprocal regen must show 99+ without div-by-zero');

        const rZero = et.update({ speedKmh: 50, engineOn: false, hvKw: 0 }, 2000);
        assert.strictEqual(unitsMod.formatEvEff(rZero.evKmPerKwh, uKwh, { isRegen: rZero.evIsRegen }).value, '0.0');

        const rHigh = et.update({ speedKmh: 50, engineOn: false, hvKw: 50 }, 3000);
        assert.strictEqual(rHigh.evIsRegen, false);
        assert.strictEqual(unitsMod.formatEvEff(rHigh.evKmPerKwh, uKwh, { isRegen: rHigh.evIsRegen }).value, '99.9');

        const rPark = et.update({ speedKmh: 0, engineOn: false, hvKw: -5 }, 4000);
        assert.strictEqual(rPark.evIsRegen, false, 'parked must NOT fake regen');
        assert.strictEqual(unitsMod.formatEvEff(rPark.evKmPerKwh, uKwh, { isRegen: rPark.evIsRegen }).value, '---');

        const rMiss = et.update({ speedKmh: 50, engineOn: false, hvKw: null }, 5000);
        assert.strictEqual(rMiss.evIsRegen, false);
        assert.strictEqual(unitsMod.formatEvEff(rMiss.evKmPerKwh, uKwh, { isRegen: rMiss.evIsRegen }).value, '---');

        // Early startup BEV detection without 3s delay
        const vp = new VehicleProfile();
        const evProf = vp.evaluate({ soc: 80, erangeKm: 320, rpm: 0 }, { vehicle: 'auto' }, uKwh, 1000);
        assert.strictEqual(evProf.vehicleType, 'bev', 'BEV with erange & no ICE signals must be detected immediately');
    });

    await test('C053-Batch1-E: Pure FullView 4x4 anchor, BC page persistence, 6x6 equalizer & odometer', async () => {
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { resolveRightWidgetPage } = require(path.join(APP_DIR, 'media_tracker'));
        const { formatOdometer } = require(path.join(APP_DIR, 'units'));

        // 1. Odometer formatting (0, positive km/mi, invalid)
        assert.strictEqual(formatOdometer(0, { distUnit: 'km' }).text, '0 km');
        assert.strictEqual(formatOdometer(12345, { distUnit: 'km' }).text, '12345 km');
        assert.strictEqual(formatOdometer(100, { distUnit: 'mi' }).text, '62 mi');
        assert.strictEqual(formatOdometer(null, { distUnit: 'km' }).text, '-- km');
        assert.strictEqual(formatOdometer(16777215, { distUnit: 'km' }).text, '-- km');

        // 2. BC page persistence & startup default (skips temporary alert/charging/junction3d/off)
        const bcSet = { widgetMedia: true, widgetTrip: true, widgetTpms: true, bcDefaultPage: 'last', bcLastPage: 'tpms' };
        assert.strictEqual(resolveRightWidgetPage(bcSet, { active: true, bcStep: 0 }, false, 0), 'tpms');
        assert.strictEqual(resolveRightWidgetPage(Object.assign({}, bcSet, { bcDefaultPage: 'trip' }), { active: true, bcStep: 0 }, false, 0), 'trip');

        // 3. Pure FullView 4x4 transparent panel anchor inside _fullviewHostRect (144,76,1632,540)
        const r = new OverlayRenderer({ log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } });
        r.isBench = true;
        const persisted = [];
        r.onStableBcPage = (p) => persisted.push(p);
        const pureModel = {
            units: { system: 'metric', tempUnit: 'C', speedUnit: 'kmh', distUnit: 'km', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' },
            profile: { vehicleType: 'ice', isEv: false, mode: 'gas_warm', isCold: false },
            efficiency: {},
            telemetry: { speedKmh: 0, rpm: 0, stage: 'P', odoKm: 24680, media: { active: true, title: 'Song', bcStep: 0 } },
        };
        const pureSettings = {
            enabled: true, displayTarget: 'both', mapHostMode: 'fullview_dials',
            widgetMedia: false, widgetTrip: false, widgetTpms: false,
            belowSpeedLine1: 'off', belowSpeedLine2: 'off', gearDisplay: 'off',
            cabinTempDisplay: false, brakeIndicator: 'off', cornerLeftDisplay: 'off', cornerRightDisplay: 'off',
            hvSocGauge: false, clusterSpeedOverlay: 'off', clusterTurnCard: false, clusterEtaPill: false,
        };
        r.render(pureModel, pureSettings, 10000);
        assert.strictEqual(r.lastSummary.fullviewAnchorActive, true, 'pure FullView must activate 4x4 anchor');
        const anc = r.layers.fullview_anchor;
        assert.ok(anc && anc.visible && anc.rect.w === 4 && anc.rect.h === 4, 'anchor must be 4x4 visible');
        assert.ok(anc.rect.x >= 144 && anc.rect.x + 4 <= 144 + 1632 && anc.rect.y >= 76 && anc.rect.y + 4 <= 76 + 540, 'anchor must intersect _fullviewHostRect');
        assert.ok(anc.cv.d.every((b) => b === 0), 'anchor RGBA must be all-zero transparent');

        // Enabling any panel widget immediately hides 4x4 anchor; stepping BC persists stable page only
        r.render(pureModel, Object.assign({}, pureSettings, { widgetMedia: true, widgetTrip: true }), 11000);
        assert.strictEqual(r.lastSummary.fullviewAnchorActive, false);
        assert.strictEqual(r.layers.fullview_anchor.visible, false);

        // Step BC to 'trip' -> persists 'trip', and next tick with updated bcLastPage must NOT double-jump!
        const bcDynSet = Object.assign({}, pureSettings, { widgetMedia: true, widgetTrip: true, widgetTpms: true, bcDefaultPage: 'last', bcLastPage: 'media' });
        r.onStableBcPage = (p) => { persisted.push(p); bcDynSet.bcLastPage = p; };
        pureModel.telemetry.media.bcStep = 1;
        r.render(pureModel, bcDynSet, 12000);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'trip');
        assert.strictEqual(persisted[persisted.length - 1], 'trip');
        r.render(pureModel, bcDynSet, 12500);
        assert.strictEqual(r.lastSummary.rightWidgetPage, 'trip', 'persisting bcLastPage must NOT cause next-tick double-jump');
        // Temporary alert override must NOT persist 'tpms'
        pureModel.previewAlert = { id: 'tpms', severity: 'amber', seq: 1, title: 'LOW' };
        pureModel.telemetry.media.bcStep = 1;
        r.render(pureModel, bcDynSet, 13000);
        assert.strictEqual(persisted.length, 1, 'temporary alert must NOT overwrite persisted bcLastPage');
    });

    await test('C053-Batch2-B: multi-rect dirty diffing, pixels=false prevBuf guard, GPU shader fallbacks & preload revocation', async () => {
        const EventEmitter = require('events');
        const { OverlayRenderer, diffDirtyRects } = require(path.join(APP_DIR, 'overlay_renderer'));

        // 1. diffDirtyRects: sparse 2-corner update -> 2 rects; >16 rects -> <=16; dense -> null; pixel parity
        const w = 120, h = 80;
        const a = Buffer.alloc(w * h * 4, 0);
        const b = Buffer.from(a);
        b[0] = 255; b[3] = 255; // top-left pixel
        b[((h - 1) * w + (w - 1)) * 4] = 200; b[((h - 1) * w + (w - 1)) * 4 + 3] = 255; // bottom-right pixel
        const r2 = diffDirtyRects(a, b, w, h, 16);
        assert.ok(Array.isArray(r2) && r2.length === 2, '2-corner diff must emit 2 dirty rects, got ' + (r2 && r2.length));

        // >16 small scattered pixels -> merged down to <= 16
        const c = Buffer.from(a);
        for (let i = 0; i < 20; i++) {
            const x = (i % 5) * 24;
            const y = Math.floor(i / 5) * 20;
            c[(y * w + x) * 4] = 123;
            c[(y * w + x) * 4 + 3] = 255;
        }
        const rCap = diffDirtyRects(a, c, w, h, 16);
        assert.ok(Array.isArray(rCap) && rCap.length <= 16 && rCap.length >= 1, 'scattered >16 must merge to <= 16');

        // Dense diff (>78%) -> null (whole frame)
        const d = Buffer.alloc(w * h * 4, 99);
        assert.strictEqual(diffDirtyRects(a, d, w, h, 16), null, 'dense diff must fall back to whole frame');

        // 2. pixels() === false must NOT advance prevBuf; accepted call advances prevBuf
        const fakeCr = new EventEmitter();
        let nextRef = 1;
        let acceptPixels = false;
        const pixelCalls = [];
        const effectCalls = [];
        const uniformCalls = [];
        const animateCalls = [];
        const setCalls = [];
        const dropCalls = [];
        fakeCr.ready = true;
        fakeCr.hostLayers = true;
        fakeCr.hostMask = true;
        fakeCr.renderState = true;
        fakeCr.texts = false;
        fakeCr.preload = true;
        fakeCr.layers = new Map();
        fakeCr.connect = () => {};
        fakeCr.close = () => {};
        fakeCr.host = () => {};
        fakeCr.unhost = () => {};
        fakeCr.image = (opts) => { const ref = nextRef++; fakeCr.layers.set(ref, { opts, have: false }); return ref; };
        fakeCr.effect = (opts) => { const ref = nextRef++; effectCalls.push({ ref, opts }); fakeCr.layers.set(ref, { opts }); return ref; };
        fakeCr.uniform = (ref, name, v) => { uniformCalls.push({ ref, name, v }); };
        fakeCr.animate = (ref, opts) => { animateCalls.push({ ref, opts }); return 1; };
        fakeCr.set = (ref, opts) => { setCalls.push({ ref, opts }); };
        fakeCr.drop = (ref) => { dropCalls.push(ref); fakeCr.layers.delete(ref); };
        fakeCr.pixels = (ref, rects, px) => {
            pixelCalls.push({ ref, rects, len: px.length, ok: acceptPixels });
            return acceptPixels;
        };

        const r = new OverlayRenderer({ log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } });
        r.isBench = true;
        r.cr = fakeCr;
        r.ready = true;
        r.connected = true;
        r.crHostLayers = true;
        r.crHostMask = true;
        r.crRenderState = true;
        // Wire layer error handler as connect() does
        fakeCr.on('layer', (ref, state) => {
            if (state === 'error' && r._mediaProgGpu && ref === r._mediaProgGpu.ref) {
                r._mediaProgGpuFailed = true; r.effectStats.progFallbacks++; r._dropMediaProgGpu(); r.lastRightWidgetKey = ''; r._lastMediaStaticKey = '';
            }
            if (state === 'error' && r._brakeGpu && ref === r._brakeGpu.ref) {
                r._brakeGpuFailed = true; r.effectStats.brakeFallbacks++; r._dropBrakeGpu();
            }
        });

        const baseM = {
            units: { system: 'metric', tempUnit: 'C', speedUnit: 'kmh', distUnit: 'km', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' },
            profile: { vehicleType: 'ice', isEv: false, mode: 'gas_warm', isCold: false },
            efficiency: {},
            telemetry: {
                speedKmh: 50, rpm: 1800, stage: 'D', gear: 3, brakeBar: 20,
                media: { active: true, playing: true, title: 'Track A', artist: 'Artist', totalSec: 200, elapsedSec: 50, remainSec: 150, frac: 0.25, bcStep: 0 },
            },
        };
        const baseS = { enabled: true, displayTarget: 'both', mapHostMode: 'fullview_dials', widgetMedia: true, widgetTrip: true, brakeIndicator: 'bar_only' };

        // Rejected pixels -> prevBuf stays null (and per C057-T073 P1-2, media sub-layers wait for main commit)
        acceptPixels = false;
        r.render(baseM, baseS, 10000);
        assert.strictEqual(r.layers.rw_media.prevBuf, null, 'rejected cr.pixels() must NOT populate prevBuf');

        // Accepted pixels -> prevBuf populated & GPU progress bar + brake rail effects created
        acceptPixels = true;
        r.render(baseM, baseS, 10500);
        assert.ok(r.layers.rw_media.prevBuf !== null, 'accepted cr.pixels() must populate prevBuf');
        assert.ok(effectCalls.length >= 2, 'GPU progress bar & brake rail effects must be created');
        assert.ok(uniformCalls.some((u) => u.name === 'u_prog'), 'u_prog uniform must be sent');
        assert.ok(uniformCalls.some((u) => u.name === 'u_brake'), 'u_brake uniform must be sent');

        // BC page switch must NOT emit removed BC dots shader or invalid opacity animate
        baseM.telemetry.media.bcStep = 1;
        r.render(baseM, baseS, 11000);
        assert.strictEqual(uniformCalls.some((u) => u.name === 'u_dots'), false, 'BC dots u_dots must be removed');
        assert.strictEqual(animateCalls.some((a) => a.opts && a.opts.property === 'opacity'), false, 'invalid opacity animate must never be sent');

        // Layer error on media progress shader falls back ONLY media progress to CPU, keeping brake shader alive
        const progRef = r._mediaProgGpu.ref;
        fakeCr.emit('layer', progRef, 'error', 'compile');
        assert.strictEqual(r._mediaProgGpuFailed, true);
        assert.strictEqual(r.effectStats.progFallbacks, 1);
        assert.strictEqual(r._brakeGpuFailed, false, 'per-item fallback must NOT disable unrelated brake shader');

        // Short-term preload on phoneCallYield activates preload:true and revokes immediately on sleep
        baseM.telemetry.callActive = true;
        r.render(baseM, baseS, 12000);
        assert.strictEqual(r._panelPreloadActive, true, 'short phoneCallYield must activate preload');
        assert.ok(setCalls.some((s) => s.opts && s.opts.preload === true), 'cr.set({preload:true}) must be sent');
        baseM.telemetry.carLocked = true;
        r.render(baseM, baseS, 12500);
        assert.strictEqual(r._panelPreloadActive, false, 'sleep must immediately revoke preload');
        assert.ok(setCalls.some((s) => s.opts && s.opts.preload === false), 'cr.set({preload:false}) must be sent on sleep');
        r.close();
    });

    await test('C053-Batch2-F: HUD pure background ctl.sock send, restart replay, older WOC silent fallback & sleep guard', async () => {
        const net = require('net');
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-hudf-'));
        const statusPath = path.join(tmp, 'status.json');
        const ctlPath = process.platform === 'win32'
            ? ('\\\\.\\pipe\\cockpit-hudf-' + process.pid + '-' + Date.now())
            : path.join(tmp, 'ctl.sock');
        const received = [];
        const srv = net.createServer((c) => {
            let buf = '';
            c.on('data', (d) => { buf += d.toString('utf8'); });
            c.on('end', () => { if (buf.trim()) received.push(buf.trim()); });
        });
        await new Promise((res) => srv.listen(ctlPath, res));
        try {
            const r = new OverlayRenderer({
                log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
                wazeStatusPath: statusPath,
                wazeCtlPath: ctlPath,
            });
            r.isBench = true;
            const mkM = (sleeping) => ({
                units: { system: 'metric', tempUnit: 'C', speedUnit: 'kmh', distUnit: 'km', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' },
                profile: { vehicleType: 'ice', isEv: false, mode: 'gas_warm', isCold: false },
                efficiency: {},
                telemetry: { speedKmh: 0, rpm: 0, carLocked: Boolean(sleeping) },
            });

            const waitLen = async (n) => {
                const deadline = Date.now() + 1000;
                while (received.length < n && Date.now() < deadline) {
                    await new Promise((res) => setTimeout(res, 15));
                }
            };

            // 1. Older WOC without hud_filter field -> ZERO ctl commands sent
            fs.writeFileSync(statusPath, JSON.stringify({ state: 'showing', target: 'map', turn_card: 'off' }));
            r.render(mkM(false), { enabled: true, hudNavMode: 'map_projection', hudMapPureFilter: true }, 1000);
            await new Promise((res) => setTimeout(res, 50));
            assert.strictEqual(received.length, 0, 'older WOC omitting hud_filter must not receive commands');

            // 2. Supported WOC reporting hud_filter:"off" -> legacy boolean true normalizes to "auto"; explicit "pure" sends "pure"
            fs.writeFileSync(statusPath, JSON.stringify({ state: 'showing', target: 'map', turn_card: 'off', hud_filter: 'off' }));
            r.render(mkM(false), { enabled: true, hudNavMode: 'map_projection', hudMapPureFilter: 'pure' }, 2000);
            await waitLen(1);
            assert.strictEqual(received.length, 1);
            assert.strictEqual(JSON.parse(received[0]).cmd, 'hud_filter');
            assert.strictEqual(JSON.parse(received[0]).mode, 'pure');

            // 3. Sleeping must NOT send commands even on mismatch
            r.render(mkM(true), { enabled: true, hudNavMode: 'map_projection', hudMapPureFilter: false }, 6000);
            await new Promise((res) => setTimeout(res, 50));
            assert.strictEqual(received.length, 1, 'sleeping must NOT send ctl.sock commands');

            // 4. Wake + user disables -> sends mode:"off"
            fs.writeFileSync(statusPath, JSON.stringify({ state: 'showing', target: 'map', turn_card: 'off', hud_filter: 'pure' }));
            r.render(mkM(false), { enabled: true, hudNavMode: 'map_projection', hudMapPureFilter: false }, 7000);
            await waitLen(2);
            assert.strictEqual(received.length, 2);
            assert.strictEqual(JSON.parse(received[1]).mode, 'off');
            r.close();
        } finally {
            await new Promise((res) => srv.close(() => res()));
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    await test('C053-PlanA: WOC HUD ctl.sock takeover, OEM-safe presets, anti-loop & HUD coexist zero-overlap layout', async () => {
        const net = require('net');
        const { OverlayRenderer, resolveWocHudPreset } = require(path.join(APP_DIR, 'overlay_renderer'));
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-huda-'));
        const statusPath = path.join(tmp, 'status.json');
        const ctlPath = process.platform === 'win32'
            ? ('\\\\.\\pipe\\cockpit-huda-' + process.pid + '-' + Date.now())
            : path.join(tmp, 'ctl.sock');
        const received = [];
        const srv = net.createServer((c) => {
            let buf = '';
            c.on('data', (d) => { buf += d.toString('utf8'); });
            c.on('end', () => { if (buf.trim()) received.push(buf.trim()); });
        });
        await new Promise((res) => srv.listen(ctlPath, res));
        try {
            // Verify HUD v2 2-tier OEM keep-out preset geometry (Standard & Compat) on 800x480 HUD
            const pStd = resolveWocHudPreset('standard', 0, 0, false);
            const pStdCompat = resolveWocHudPreset('standard', 0, 0, true);
            const pCmp = resolveWocHudPreset('compact', 0, 0, false);
            const pLegacy = resolveWocHudPreset('xlarge', 0, 0, false);
            assert.strictEqual(pStd.pct, 36);
            assert.strictEqual(pStd.w, 288);
            assert.strictEqual(pStd.h, 288);
            assert.strictEqual(pStd.crop, 1);
            assert.strictEqual(pStd.x, 408);
            assert.strictEqual(pStd.y, 100);
            assert.strictEqual(pStd.dx, 152);
            assert.strictEqual(pStd.dy, 4);
            assert(pStd.x > 404 && pStd.x + pStd.w <= 704 && pStd.y >= 96 && pStd.y + pStd.h <= 388, 'standard preset strictly clears OEM keep-out (x>404)');
            assert.strictEqual(pStdCompat.w, 288);
            assert.strictEqual(pStdCompat.h, 240);
            assert.strictEqual(pStdCompat.x, 408);
            assert.strictEqual(pStdCompat.y, 148);
            assert.strictEqual(pStdCompat.dx, 152);
            assert.strictEqual(pStdCompat.dy, 28);
            assert.strictEqual(pCmp.pct, 30);
            assert.strictEqual(pCmp.w, 240);
            assert.strictEqual(pCmp.h, 240);
            assert.strictEqual(pLegacy.w, 288, 'legacy xlarge falls back to standard');

            const r = new OverlayRenderer({
                log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
                wazeStatusPath: statusPath,
                wazeCtlPath: ctlPath,
            });
            r.isBench = true;
            const mkModel = (opts) => {
                const o = opts || {};
                return {
                    units: { system: 'metric', tempUnit: 'C', speedUnit: 'kmh', distUnit: 'km', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' },
                    profile: { vehicleType: 'ice', isEv: false, mode: 'gas_warm', isCold: false },
                    efficiency: {},
                    telemetry: {
                        speedKmh: 45,
                        rpm: 1600,
                        carLocked: Boolean(o.sleeping),
                        driveMode: o.sport ? 'sport' : 'comfort',
                        callRinging: Boolean(o.callRinging),
                        hudNav: {
                            routeActive: Boolean(o.routeActive),
                            guide: o.routeActive ? 'CarPlay' : null,
                            wocHudShowing: Boolean(o.wocHudShowing),
                            popupSlot: o.popupSlot || '',
                            show: o.routeActive ? {
                                dir: 'RIGHT',
                                dist: '350',
                                unit: 'm',
                                road: '芙蓉西路',
                                exitBadge: '14B',
                                lanes: { lanes: [{ dirs: ['STRAIGHT_ON'], active: false }, { dirs: ['RIGHT'], active: true }] },
                            } : null,
                            eta: o.routeActive ? { text: '18:38', remainSec: 360, remainMeters: 3200 } : null,
                        },
                    },
                    cidVision: {
                        app: 'amap',
                        junction: { active: true, hash: 'j1', w: 120, h: 90, rgba: Buffer.alloc(120 * 90 * 4, 200) },
                        lane: { active: true, hash: 'l1', w: 160, h: 40, rgba: Buffer.alloc(160 * 40 * 4, 200) },
                    },
                };
            };
            const waitLen = async (n) => {
                const deadline = Date.now() + 1000;
                while (received.length < n && Date.now() < deadline) {
                    await new Promise((res) => setTimeout(res, 15));
                }
            };

            // 1. Old WOC without `hud` field -> silent no-op
            fs.writeFileSync(statusPath, JSON.stringify({ state: 'showing', target: 'map' }));
            r.render(mkModel({ routeActive: true }), { enabled: true, displayTarget: 'both', hudNavMode: 'map_projection', hudMapMode: 'always' }, 1000);
            await new Promise((res) => setTimeout(res, 40));
            assert.strictEqual(received.length, 0, 'older WOC omitting hud field must not receive hud ctl commands');

            // 2. hudNavMode='map_projection' -> sends exact HUD v2 atomic preset (with hud_w/h/crop) & hud_keep_shown='0'
            fs.writeFileSync(statusPath, JSON.stringify({ state: 'showing', target: 'map', hud: 0, hud_state: 'off', hud_width_pct: 0, hud_w: 0, hud_h: 0, hud_crop: 0, hud_x: 0, hud_y: 0, hud_keep_shown: 0 }));
            r.render(mkModel({ routeActive: false }), { enabled: true, displayTarget: 'both', hudNavMode: 'map_projection', hudMapMode: 'always', hudMapSize: 'standard', hudShowVitals: false, hudHeadway: 'off' }, 2000);
            await waitLen(1);
            const c1 = JSON.parse(received[0]);
            assert.strictEqual(c1.cmd, 'hud');
            assert.strictEqual(c1.on, '1');
            assert.strictEqual(c1.hud_width_pct, '36');
            assert.strictEqual(c1.hud_w, '288');
            assert.strictEqual(c1.hud_h, '288');
            assert.strictEqual(c1.hud_crop, '1');
            assert.strictEqual(c1.hud_x, '152');
            assert.strictEqual(c1.hud_y, '4');
            assert.strictEqual(c1.hud_keep_shown, '0', 'hud_keep_shown must stay 0 so OEM popups take priority');

            // 3. Anti-loop guard: if WOC reports clamped coords with hud=1, max 2 sends then silent
            fs.writeFileSync(statusPath, JSON.stringify({ state: 'showing', target: 'map', hud: 1, hud_state: 'showing', hud_width_pct: 36, hud_w: 288, hud_h: 288, hud_crop: 1, hud_x: 100, hud_y: 20, hud_keep_shown: 0 }));
            r.render(mkModel({ routeActive: false, wocHudShowing: true }), { enabled: true, displayTarget: 'both', hudNavMode: 'map_projection', hudMapMode: 'always', hudMapSize: 'standard', hudShowVitals: false, hudHeadway: 'off' }, 5500);
            await waitLen(2);
            assert.strictEqual(received.length, 2, '2nd attempt allowed on mismatch');
            r.render(mkModel({ routeActive: false, wocHudShowing: true }), { enabled: true, displayTarget: 'both', hudNavMode: 'map_projection', hudMapMode: 'always', hudMapSize: 'standard', hudShowVitals: false, hudHeadway: 'off' }, 9000);
            await new Promise((res) => setTimeout(res, 40));
            assert.strictEqual(received.length, 2, 'anti-loop must stop after 2 retries on hardware-clamped coords');

            // 4. nav_only without route -> turns WOC HUD off (clearing hud_w/h/crop); Sleep -> silent
            r.render(mkModel({ routeActive: false, wocHudShowing: true }), { enabled: true, displayTarget: 'both', hudNavMode: 'map_projection', hudMapMode: 'nav_only', hudShowVitals: false, hudHeadway: 'off' }, 12500);
            await waitLen(3);
            const cOff = JSON.parse(received[2]);
            assert.strictEqual(cOff.on, '0');
            assert.strictEqual(cOff.hud_w, '0');
            assert.strictEqual(cOff.hud_h, '0');
            assert.strictEqual(cOff.hud_crop, '0');
            r.render(mkModel({ routeActive: true, sleeping: true }), { enabled: true, displayTarget: 'both', hudNavMode: 'map_projection', hudMapMode: 'always', hudShowVitals: false, hudHeadway: 'off' }, 16000);
            await new Promise((res) => setTimeout(res, 40));
            assert.strictEqual(received.length, 3, 'sleeping must send zero ctl commands');

            // 5. Compat layout with left telemetry ON -> hud_nav at x=408, w=288, h=44 strictly above 288x240 WOC map (y=148)
            fs.writeFileSync(statusPath, JSON.stringify({ state: 'showing', target: 'map', hud: 1, hud_state: 'showing', hud_width_pct: 36, hud_w: 288, hud_h: 240, hud_crop: 1, hud_x: 152, hud_y: 28, hud_keep_shown: 0 }));
            r.render(mkModel({ routeActive: true, wocHudShowing: true }), {
                enabled: true, displayTarget: 'both', hudNavMode: 'map_projection',
                hudMapMode: 'always', hudMapSize: 'standard', hudMapNavOverlay: true,
                hudShowVitals: true, hudLine1: 'efficiency_gear', hudShowRoad: true, hudShowTurn: true,
            }, 20000);
            assert.strictEqual(r.lastSummary.wocHudCoexist, true);
            assert.strictEqual(r.lastSummary.wocHudCompat, true);
            assert.strictEqual(r.layers.hud_nav.visible, true, 'hud_nav must show in compat top bar mode');
            assert.strictEqual(r.layers.hud_nav.rect.w, 288);
            assert.strictEqual(r.layers.hud_nav.rect.h, 44);
            assert(r.layers.hud_nav.rect.x >= 406, 'must clear left hud_main (x<=404)');
            assert(r.layers.hud_nav.rect.y + r.layers.hud_nav.rect.h <= r.lastSummary.wocHudTargetRect.y, 'must not overlap WOC HUD map below');
            assert.strictEqual(Boolean(r.layers.hud_road && r.layers.hud_road.visible), false, 'hud_road folded into top strip');
            assert.strictEqual(Boolean(r.layers.hud_junction && r.layers.hud_junction.visible), false, 'CID junction suppressed over WOC HUD map');
            assert.strictEqual(Boolean(r.layers.hud_cid_lane && r.layers.hud_cid_lane.visible), false, 'standalone hud_cid_lane folded into hud_nav');

            // 6. Standard side-by-side layout with left telemetry OFF -> hud_nav at x=136, y=100, 268x100 beside 288x288 map (x=408)
            r.render(mkModel({ routeActive: true, wocHudShowing: true }), {
                enabled: true, displayTarget: 'both', hudNavMode: 'map_projection',
                hudMapMode: 'always', hudMapSize: 'standard', hudMapNavOverlay: true,
                hudShowVitals: false, hudHeadway: 'off', hudShowRoad: true, hudShowTurn: true,
            }, 24000);
            assert.strictEqual(r.lastSummary.wocHudCompat, false);
            assert.strictEqual(r.layers.hud_nav.visible, true);
            assert.strictEqual(r.layers.hud_nav.rect.w, 268, 'standard side-by-side nav+lane card is 268x100');
            assert.strictEqual(r.layers.hud_nav.rect.h, 100);
            assert.strictEqual(r.layers.hud_nav.rect.x, 136);
            assert.strictEqual(r.layers.hud_nav.rect.y, 100);
            assert(r.layers.hud_nav.rect.x + r.layers.hud_nav.rect.w <= r.lastSummary.wocHudTargetRect.x - 4, 'left card must clear right WOC map');
            assert(r.layers.hud_nav.rect.y + r.layers.hud_nav.rect.h <= 200, 'left card must stay above OEM ACC (202)');

            // 7. hudMapNavOverlay=false hides hud_nav; popup yields HUD; switching back to own_nav_minimap turns WOC HUD off
            r.render(mkModel({ routeActive: true, wocHudShowing: true }), {
                enabled: true, displayTarget: 'both', hudNavMode: 'map_projection',
                hudMapMode: 'always', hudMapNavOverlay: false,
            }, 28000);
            assert.strictEqual(r.layers.hud_nav.visible, false);
            r.render(mkModel({ routeActive: true, wocHudShowing: true, popupSlot: '0x301' }), {
                enabled: true, displayTarget: 'both', hudNavMode: 'map_projection',
                hudMapMode: 'always', hudMapNavOverlay: true,
            }, 32000);
            assert.strictEqual(r.layers.hud_nav.visible, false, 'OEM HUD popup must yield hud_nav');
            r.render(mkModel({ routeActive: true, wocHudShowing: true }), {
                enabled: true, displayTarget: 'both', hudNavMode: 'own_nav_minimap',
            }, 36000);
            await waitLen(5);
            assert.strictEqual(JSON.parse(received[received.length - 1]).on, '0', 'leaving map_projection must turn WOC HUD off');

            r.close();
        } finally {
            await new Promise((res) => srv.close(() => res()));
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    await test('C053-T063: P1-1..P1-5 & P2-1..P2-5 targeted behavior regressions', async () => {
        const net = require('net');
        const { Diag } = require(path.join(KIT_RT, 'diag'));
        const { decodeCarUnits } = require(path.join(APP_DIR, 'units'));
        const { SignalHub, driveModeOf } = require(path.join(APP_DIR, 'signals'));
        const { OverlayRenderer, diffDirtyRects } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { DriverProfileStore } = require(path.join(APP_DIR, 'driver_profile'));

        // P1-1: POWERDOWN (7) is explicit sleep in both Diag (preserving 50->7 offSince) and SignalHub
        {
            const h = {};
            let powerCb = null;
            let sentCalls = 0;
            const fakeSig = {
                watch(iface, inst, map) {
                    if (iface.indexOf('VehicleCondition') >= 0) Object.assign(h, map);
                    if (iface.indexOf('Lifecycle') >= 0) powerCb = map.powerStateDetailed;
                    return Promise.resolve({ stop() {} });
                },
                proxy() { return Promise.resolve({}); },
                call() { sentCalls++; return Promise.resolve({ errorCode: 'NO_ERROR' }); },
                on() { return Promise.resolve(); },
                onAvailable() { return Promise.resolve(); },
            };
            const realNow = Date.now;
            let now = 2000000;
            Date.now = () => now;
            try {
                const d = new Diag(fakeSig, { info() {}, warn() {}, error() {} });
                await d.init();
                h.VehicleCondition({ statusConditionVehicle: 7 });
                powerCb(50);
                now += 61000;
                assert.strictEqual(await d.send(0x12, [0x22, 0x00, 0x01]), 'NO_ERROR', '50 with ignition 7 stays awake');
                powerCb(7);
                assert.strictEqual(await d.send(0x12, [0x22, 0x00, 0x01]), 'PARKED_HELD', '50->7 holds immediately (offSince preserved)');
                powerCb('POWERDOWN_MODE_USER_OFF');
                assert.strictEqual(await d.send(0x12, [0x22, 0x00, 0x01]), 'PARKED_HELD');
                powerCb(9);
                assert.strictEqual(await d.send(0x12, [0x22, 0x00, 0x01]), 'PARKED_HELD');
                powerCb(99);
                assert.strictEqual(await d.send(0x12, [0x22, 0x00, 0x01]), 'NO_ERROR', '99 recovers diagnostics');
                assert.strictEqual(sentCalls, 2);
            } finally { Date.now = realNow; }

            const shHandlers = {};
            const sh = new SignalHub({
                signals: {
                    watch(iface, inst, map) {
                        if (iface.indexOf('Lifecycle') >= 0) shHandlers.power = map.powerStateDetailed;
                        if (iface.indexOf('FES') >= 0) shHandlers.fes = map.statusFESVehicleDynamicSwitchHMI;
                        if (iface.indexOf('KombiIF') >= 0) {
                            shHandlers.bcA = map.statusBordcomputerElectricData;
                            shHandlers.bcB = map.statusConsumptionAverageElectricVehicle;
                        }
                        return Promise.resolve({ stop() {} });
                    },
                },
                log: { info() {}, warn() {}, error() {} },
            });
            sh.live.carLocked = false;
            sh.live.speedKmh = 12;
            sh.start();
            const seq = [];
            [99, 50, 7, 'POWERDOWN_MODE_USER_OFF', 99, 9].forEach((v) => {
                shHandlers.power(v);
                seq.push(sh.isSleeping());
            });
            assert.deepStrictEqual(seq, [false, false, true, true, false, true], 'SignalHub 7 and POWERDOWN_MODE_USER_OFF must both sleep');

            // P1-2: Exact BMW 12218 FES 4->11->15->17->20->4->23 mapping & revocation
            const modes = [];
            const brackets = [];
            [4, 11, 15, 17, 20, 4, 23].forEach((code) => {
                shHandlers.fes({ actualValueModeDrivingExperience: code });
                modes.push(sh.live.driveMode);
                brackets.push(sh.live.mSportBracketActive);
            });
            assert.deepStrictEqual(modes, ['comfort', 'offroad', 'sport', 'comfort', 'comfort', 'comfort', 'sport']);
            assert.deepStrictEqual(brackets, [false, false, false, false, false, false, true]);
            assert.strictEqual(driveModeOf('OFFROAD_ICE'), 'offroad');
            shHandlers.fes({ actualValueModeDrivingExperience: 'OFFROAD_ICE' });
            assert.strictEqual(sh.live.driveMode, 'offroad');
            assert.strictEqual(sh.live.mSportBracketActive, false);

            // P2-2: BMW 12218 double-underscore EV units + independent A/B KombiIF EV average channels
            assert.strictEqual(decodeCarUnits({ unitOfMeasurementConsumptionElectric: 'KWH__S__100KM' }).evEffUnit, 'kwh_100km');
            assert.strictEqual(decodeCarUnits({ unitOfMeasurementConsumptionElectric: 'MI__S__KWH' }).evEffUnit, 'mi_kwh');
            assert.strictEqual(decodeCarUnits({ unitOfMeasurementConsumptionElectric: 'KM__S__KWH' }).evEffUnit, 'km_kwh');
            assert.strictEqual(decodeCarUnits({ unitOfMeasurementConsumptionElectric: 'WH__S__KM' }).evEffUnit, 'wh_km');
            assert.strictEqual(decodeCarUnits({ unitOfMeasurementConsumptionElectric: 'WH__S__MI' }).evEffUnit, 'wh_mi');
            assert.strictEqual(decodeCarUnits({ unitOfMeasurementConsumptionElectric: 'KWH_PER_100MI' }).evEffUnit, 'kwh_100mi');
            shHandlers.bcA({ consumptionAverageElectricBC1: 200, statusUnitOfMeasurementConsumptionElectricBC: 1, commaPositionValueBC: 1 });
            assert(Math.abs(sh.live.bcEvKmPerKwh - 5) < 0.01);
            shHandlers.bcB({ consumptionAverageElectricVehicleBC1: 4095, unitOfMeasurementConsumptionElectricVehicleBC: 1 });
            assert(Math.abs(sh.live.bcEvKmPerKwh - 5) < 0.01, 'invalid B must NOT wipe valid A');
            shHandlers.bcA({ consumptionAverageElectricBC1: 0, statusUnitOfMeasurementConsumptionElectricBC: 1, commaPositionValueBC: 1 });
            assert.strictEqual(sh.live.bcEvKmPerKwh, undefined, 'A=0 clears A when B is also invalid');
            shHandlers.bcB({ consumptionAverageElectricVehicleBC1: 250, unitOfMeasurementConsumptionElectricVehicleBC: 1 });
            assert(Math.abs(sh.live.bcEvKmPerKwh - 4) < 0.01);
            shHandlers.bcA({ consumptionAverageElectricBC1: 4095, statusUnitOfMeasurementConsumptionElectricBC: 1, commaPositionValueBC: 1 });
            assert(Math.abs(sh.live.bcEvKmPerKwh - 4) < 0.01, 'invalid A must NOT wipe valid B');
            sh.stop();
        }

        // P1-4, P1-5, P2-1, P2-4
        {
            const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-t063-woc-'));
            const statusPath = path.join(tmp, 'status.json');
            const ctlPath = process.platform === 'win32'
                ? ('\\\\.\\pipe\\cockpit-t063-' + process.pid + '-' + Date.now())
                : path.join(tmp, 'ctl.sock');
            const conns = [];
            const srv = net.createServer((c) => {
                let buf = '';
                c.on('data', (d) => { buf += d.toString('utf8'); });
                c.on('end', () => { if (buf.trim()) conns.push(buf.trim().split('\n').map((l) => JSON.parse(l))); });
            });
            await new Promise((res) => srv.listen(ctlPath, res));
            try {
                const r = new OverlayRenderer({ log: { info() {}, warn() {}, error() {}, debug() {} }, wazeStatusPath: statusPath, wazeCtlPath: ctlPath });
                r.isBench = true;
                const mkM = () => ({
                    units: { system: 'metric', tempUnit: 'C', speedUnit: 'kmh', distUnit: 'km', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' },
                    profile: { vehicleType: 'ice', isEv: false, mode: 'gas_warm', isCold: false },
                    efficiency: {},
                    telemetry: { speedKmh: 30, rpm: 1500, hudNav: { routeActive: true, wocHudShowing: true, show: { kind: 'turn', dir: 'RIGHT', dist: '350', unit: 'm', road: 'Test Rd' }, eta: { text: '18:38', remainSec: 360, remainMeters: 3200 } } },
                });
                fs.writeFileSync(statusPath, JSON.stringify({ state: 'showing', target: 'map', hud: 1, hud_state: 'showing', hud_width_pct: 40, hud_x: 0, hud_y: 0, hud_keep_shown: 0, hud_filter: 'off' }));
                r.render(mkM(), { enabled: false }, 1000);
                r.render(mkM(), { enabled: true, displayTarget: 'cluster' }, 5000);
                r.render(mkM(), { enabled: true, displayTarget: 'both', hudNavMode: 'own_nav_minimap' }, 9000);
                await new Promise((res) => setTimeout(res, 50));
                assert.strictEqual(conns.length, 0, 'unmanaged cold start must NEVER turn off external WOC HUD');

                fs.writeFileSync(statusPath, JSON.stringify({ state: 'showing', target: 'map', hud: 0, hud_state: 'off', hud_width_pct: 0, hud_x: 0, hud_y: 0, hud_keep_shown: 0, hud_filter: 'off' }));
                for (let k = 0; k < 5; k++) {
                    r.render(mkM(), { enabled: true, displayTarget: 'both', hudNavMode: 'map_projection', hudMapMode: 'always', hudMapSize: 'standard', hudMapPureFilter: true }, 13000 + k * 3500);
                    await new Promise((res) => setTimeout(res, 25));
                }
                assert.strictEqual(conns.length, 2, 'unconfirmed ON+filter must stop after 2 bounded attempts');
                assert.strictEqual(conns[0].length, 2, 'hud + hud_filter must share ONE ctl.sock connection');
                assert.strictEqual(conns[0][0].cmd, 'hud');
                assert.strictEqual(conns[0][1].cmd, 'hud_filter');

                const mEta = mkM();
                const cfgEta = { enabled: true, displayTarget: 'both', hudNavMode: 'map_projection', hudMapMode: 'always', hudMapNavOverlay: true, hudShowVitals: false, hudHeadway: 'off', hudShowRoad: true, hudShowTurn: true };
                r.render(mEta, cfgEta, 40000);
                const snap1 = Buffer.from(r.layers.hud_nav.cv.d);
                r.renderHudNavFast(mEta.telemetry.hudNav, cfgEta);
                const snap2 = Buffer.from(r.layers.hud_nav.cv.d);
                assert.strictEqual(snap1.equals(snap2), true, 'renderHudNavFast must NOT erase top ETA');

                const bA = Buffer.alloc(536 * 520 * 4);
                const bB = Buffer.alloc(536 * 520 * 4);
                for (let i = 0; i < 512; i++) {
                    const yy = (i >> 4) * 5;
                    const xx = (i & 15) * 20;
                    bB[(yy * 536 + xx) * 4] = 255;
                }
                const t0 = Date.now();
                assert.strictEqual(diffDirtyRects(bA, bB, 536, 520, 16), null, 'fragmented >64 rects must early-out to whole frame');
                assert(Date.now() - t0 < 50, 'early-out must be fast (<50ms)');

                r.cr = { preload: true, set() {}, pixels() { return false; }, drop() {} };
                r.ready = true;
                r.layers.right_widget = { ref: 99, visible: true, rect: { x: 0, y: 0, w: 4, h: 4 }, cv: { d: new Uint8Array(64) }, prevBuf: null };
                r._uploadRect('right_widget', { x: 0, y: 0, w: 4, h: 4 });
                assert.strictEqual(r.layers.right_widget.prevBuf, null, '_uploadRect must NOT latch prevBuf when first pixels() returns false');
                r._syncPanelPreload(true, 1000);
                assert.strictEqual(r._panelPreloadActive, true);
                r._syncPanelPreload(true, 16001);
                assert.strictEqual(r._panelPreloadActive, false, 'preload expires after 15s');
                r._syncPanelPreload(true, 16251);
                assert.strictEqual(r._panelPreloadActive, false, 'continuous yield must NOT re-enable preload after expiry');
                r._syncPanelPreload(false, 17000);
                r._syncPanelPreload(true, 18000);
                assert.strictEqual(r._panelPreloadActive, true, 'new yield after ending re-enables preload');

                r.cr = null;
                r.hostModeActive = 'fullview_dials';
                r.render(Object.assign(mkM(), {
                    telemetry: { speedKmh: 20, rpm: 1200, cabinTempC: 22, hvacMode: 'ac' },
                }), {
                    enabled: true, displayTarget: 'cluster', mapHostMode: 'fullview_dials',
                    clusterSpeedOverlay: 'off', widgetMedia: false, widgetTrip: false, widgetTpms: false,
                    cornerLeftDisplay: 'off', cornerRightDisplay: 'off', hvSocGauge: false,
                    cabinTempDisplay: true, clusterTurnCard: false, clusterEtaPill: false, amapLaneOutput: 'off',
                }, 45000);
                assert.strictEqual(r.lastSummary.fullviewAnchorActive, true, 'cabin_temp outside host rect must keep fullview_anchor active');
                r.close();
            } finally {
                await new Promise((res) => srv.close(() => res()));
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        }

        // P2-3: DriverProfileStore restores/clears bcLastPage + resetBcProfileAnchor re-anchors bcBase
        {
            const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-t063-prof-'));
            try {
                const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
                const settingsObj = { schema: appSpec.settings, values: { bcDefaultPage: 'last', bcLastPage: 'trip', widgetMedia: true, widgetTrip: true, widgetTpms: true } };
                const store = new DriverProfileStore({ settings: settingsObj, dataDir: tmp, log: { info() {}, warn() {}, error() {} } });
                store._applyValuesToSettings({ bcDefaultPage: 'last', bcLastPage: 'tpms', widgetMedia: true, widgetTrip: true, widgetTpms: true }, true);
                assert.strictEqual(settingsObj.values.bcLastPage, 'tpms', 'saved bcLastPage must restore on profile switch');
                store._applyValuesToSettings({ bcDefaultPage: 'last', widgetMedia: true, widgetTrip: true, widgetTpms: true }, true);
                assert.strictEqual(settingsObj.values.bcLastPage, undefined, 'old profile without bcLastPage must NOT inherit previous driver page');

                const rBc = new OverlayRenderer({ allowPanel: true, log: { info() {}, warn() {}, error() {} } });
                rBc.resetBcProfileAnchor();
                rBc.render({
                    units: { system: 'metric', tempUnit: 'C', speedUnit: 'kmh', distUnit: 'km', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' },
                    profile: { vehicleType: 'ice', isEv: false, mode: 'gas_warm', isCold: false },
                    efficiency: {},
                    telemetry: { speedKmh: 20, rpm: 1200, media: { bcStep: 5 } },
                }, { enabled: true, displayTarget: 'cluster', bcDefaultPage: 'last', bcLastPage: 'tpms', widgetMedia: true, widgetTrip: true, widgetTpms: true }, 1000);
                assert.strictEqual(rBc.lastSummary.rightWidgetPage, 'tpms', 're-anchored bcStep=5 must land directly on switched driver tpms page');
                rBc.close();
            } finally {
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        }
    });

    await test('C053-T064: WOC saved-mode cold start, partial-confirm teardown & OAP memory sub ID cleanup', async () => {
        const vm = require('vm');
        const net = require('net');
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));

        // 1. WOC HUD saved map_projection cold start + partial-confirm teardown + old WOC compat + sleep guard
        {
            const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-t064-woc-'));
            const statusPath = path.join(tmp, 'status.json');
            const ctlPath = process.platform === 'win32'
                ? ('\\\\.\\pipe\\cockpit-t064-' + process.pid + '-' + Date.now())
                : path.join(tmp, 'ctl.sock');
            const conns = [];
            const waitConns = async (want, timeoutMs) => {
                const deadline = Date.now() + (timeoutMs || 500);
                while (conns.length < want && Date.now() < deadline) {
                    await new Promise((res) => setTimeout(res, 10));
                }
            };
            const srv = net.createServer((c) => {
                let buf = '';
                c.on('data', (d) => { buf += d.toString('utf8'); });
                c.on('end', () => { if (buf.trim()) conns.push(buf.trim().split('\n').map((l) => JSON.parse(l))); });
            });
            await new Promise((res) => srv.listen(ctlPath, res));
            try {
                const mkM = (extra) => ({
                    units: { system: 'metric', tempUnit: 'C', speedUnit: 'kmh', distUnit: 'km', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' },
                    profile: { vehicleType: 'ice', isEv: false, mode: 'gas_warm', isCold: false },
                    efficiency: {},
                    telemetry: Object.assign({ speedKmh: 30, rpm: 1500 }, extra || {}),
                });
                const r = new OverlayRenderer({ log: { info() {}, warn() {}, error() {}, debug() {} }, wazeStatusPath: statusPath, wazeCtlPath: ctlPath });
                r.isBench = true;

                // Cold start with saved map_projection while disabled or cluster-only must NOT touch external WOC HUD/filter
                fs.writeFileSync(statusPath, JSON.stringify({ state: 'showing', target: 'map', hud: 1, hud_state: 'showing', hud_width_pct: 40, hud_x: 0, hud_y: 0, hud_keep_shown: 0, hud_filter: 'pure' }));
                r.render(mkM(), { enabled: false, hudNavMode: 'map_projection', hudMapMode: 'always', hudMapPureFilter: true }, 1000);
                r.render(mkM(), { enabled: true, displayTarget: 'cluster', hudNavMode: 'map_projection', hudMapMode: 'always', hudMapPureFilter: true }, 5000);
                await new Promise((res) => setTimeout(res, 60));
                assert.strictEqual(conns.length, 0, 'saved map_projection with enabled=false or cluster-only must send 0 commands on cold start');
                assert.strictEqual(r._wocHudOwned, false);

                // Own session: enable ON + pure -> confirmed -> exit -> partial confirm (hud=0, filter still pure) -> retries filter off -> caps at 2
                fs.writeFileSync(statusPath, JSON.stringify({ state: 'showing', target: 'map', hud: 0, hud_state: 'off', hud_width_pct: 0, hud_x: 0, hud_y: 0, hud_keep_shown: 0, hud_filter: 'off' }));
                r.render(mkM(), { enabled: true, displayTarget: 'both', hudNavMode: 'map_projection', hudMapMode: 'always', hudMapSize: 'standard', hudMapPureFilter: true }, 10000);
                await waitConns(1);
                assert.strictEqual(conns.length, 1);
                assert.strictEqual(conns[0].length, 2, 'ON + pure share 1 connection');
                assert.strictEqual(r._wocHudOwned, true);

                // Confirm ON + pure at t=11000
                fs.writeFileSync(statusPath, JSON.stringify({ state: 'showing', target: 'map', hud: 1, hud_state: 'showing', hud_width_pct: 36, hud_x: 19, hud_y: 23, hud_keep_shown: 0, hud_filter: 'pure' }));
                r.render(mkM(), { enabled: true, displayTarget: 'both', hudNavMode: 'map_projection', hudMapMode: 'always', hudMapSize: 'standard', hudMapPureFilter: true }, 11000);

                // Exit at t=14000 -> sends hud=0 + hud_filter=off
                r.render(mkM(), { enabled: true, displayTarget: 'both', hudNavMode: 'own_nav_minimap', hudMapMode: 'always', hudMapPureFilter: true }, 14000);
                await waitConns(2);
                assert.strictEqual(conns.length, 2);
                assert.deepStrictEqual(conns[1].map((c) => c.cmd), ['hud', 'hud_filter']);
                assert.strictEqual(conns[1][0].on, '0');
                assert.strictEqual(conns[1][1].mode, 'off');

                // Partial confirm at t=14500: hud=0 confirmed, hud_filter still pure -> must KEEP ownership during 3s throttle
                fs.writeFileSync(statusPath, JSON.stringify({ state: 'showing', target: 'map', hud: 0, hud_state: 'off', hud_width_pct: 36, hud_x: 19, hud_y: 23, hud_keep_shown: 0, hud_filter: 'pure' }));
                r.render(mkM(), { enabled: true, displayTarget: 'both', hudNavMode: 'own_nav_minimap' }, 14500);
                await new Promise((res) => setTimeout(res, 60));
                assert.strictEqual(conns.length, 2, 'throttled within 3s');
                assert.strictEqual(r._wocHudOwned, true, 'must keep ownership until filter off confirms or exhausts');

                // At t=17500: must resend ONLY hud_filter=off (2nd attempt), NOT hud=0
                r.render(mkM(), { enabled: true, displayTarget: 'both', hudNavMode: 'own_nav_minimap' }, 17500);
                await waitConns(3);
                assert.strictEqual(conns.length, 3, 'must retry hud_filter=off after 3s');
                assert.deepStrictEqual(conns[2], [{ cmd: 'hud_filter', mode: 'off' }]);

                // At t=20500: still pure -> exhausted 2 attempts -> 0 further sends & release ownership
                r.render(mkM(), { enabled: true, displayTarget: 'both', hudNavMode: 'own_nav_minimap' }, 20500);
                await new Promise((res) => setTimeout(res, 60));
                assert.strictEqual(conns.length, 3, 'must stop retrying filter off after 2 attempts');
                assert.strictEqual(r._wocHudOwned, false, 'ownership released once hud confirmed and filter exhausted');

                // Older WOC without hud_filter field: releases ownership as soon as hud=0 confirms, and sleep sends 0
                fs.writeFileSync(statusPath, JSON.stringify({ state: 'showing', target: 'map', hud: 0, hud_state: 'off', hud_width_pct: 0, hud_x: 0, hud_y: 0, hud_keep_shown: 0 }));
                r.render(mkM(), { enabled: true, displayTarget: 'both', hudNavMode: 'map_projection', hudMapMode: 'always', hudMapSize: 'standard', hudMapPureFilter: true }, 24000);
                await waitConns(4);
                assert.strictEqual(conns.length, 4);
                assert.strictEqual(r._wocHudOwned, true);
                r.render(mkM({ carLocked: true }), { enabled: true, displayTarget: 'both', hudNavMode: 'own_nav_minimap' }, 28000);
                await new Promise((res) => setTimeout(res, 60));
                assert.strictEqual(conns.length, 4, 'sleeping must send 0 commands');
                r.render(mkM(), { enabled: true, displayTarget: 'both', hudNavMode: 'own_nav_minimap' }, 32000);
                await new Promise((res) => setTimeout(res, 60));
                assert.strictEqual(r._wocHudOwned, false, 'older WOC without hud_filter releases immediately when hud=0');
                r.close();
            } finally {
                await new Promise((res) => srv.close(() => res()));
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        }

        // 2. Real main.js normalizeMemoryLevel + bindMemoryLevelListener: ID 17, ID 0, late ID 23, async reject, late event, object sub
        {
            const mainSrc = fs.readFileSync(path.join(APP_DIR, 'main.js'), 'utf8');
            const startIdx = mainSrc.indexOf('function normalizeMemoryLevel(');
            const endIdx = mainSrc.indexOf('function buildPreviewTpms(');
            assert(startIdx > 0 && endIdx > startIdx, 'main.js must contain top-level bindMemoryLevelListener');
            const sandbox = { process, Date, Promise, Math, String, isFinite };
            vm.runInNewContext(mainSrc.slice(startIdx, endIdx), sandbox);
            assert.strictEqual(typeof sandbox.bindMemoryLevelListener, 'function');

            const unhandled = [];
            const onUnhandled = (err) => unhandled.push(err);
            process.on('unhandledRejection', onUnhandled);
            try {
                // Case A: numeric ID 17, LOW + OUT within 10s, cleanup passes 17 (not fn), late OUT ignored
                let cbA = null;
                const unsubA = [];
                let shedsA = 0, flushesA = 0, logsA = 0;
                const evA = {
                    subscribe(cb) { cbA = cb; return Promise.resolve(17); },
                    unsubscribe(id) {
                        unsubA.push(id);
                        if (typeof id !== 'number') return Promise.reject(new Error('expected id'));
                        return Promise.resolve();
                    },
                };
                const lA = sandbox.bindMemoryLevelListener(
                    { app: { oapControllerListener: { oapControllerSomeipProxy: { memoryLevelChanged: evA } } } },
                    {
                        log: { warn() { logsA++; } },
                        renderer: { shedInactiveCaches() { shedsA++; return 1; } },
                        hub: { mediaTracker: { shedInactiveCaches() { return 0; } } },
                        diagRecorder: { active: true, recordEvent() {}, flush() { flushesA++; } },
                    }
                );
                await new Promise((res) => setTimeout(res, 20));
                cbA({ memory: 1 });
                cbA({ memory: { name: 'MEMORY_OUT' } });
                assert.strictEqual(shedsA, 1, 'LOW + OUT within 10s sheds once');
                assert.strictEqual(flushesA, 1, 'OUT flushes once');
                assert.strictEqual(logsA, 2, 'LOW + OUT both logged');
                lA.cleanup();
                await new Promise((res) => setTimeout(res, 20));
                assert.deepStrictEqual(unsubA, [17], 'cleanup must pass numeric subscriptionId 17');
                cbA({ memory: 2 });
                assert.strictEqual(flushesA, 1, 'late callback after cleanup must not flush');
                assert.strictEqual(logsA, 2, 'late callback after cleanup must not log');

                // Case B: falsy numeric ID 0
                const unsubB = [];
                const evB = {
                    subscribe() { return Promise.resolve(0); },
                    unsubscribe(id) { unsubB.push(id); return Promise.resolve(); },
                };
                const lB = sandbox.bindMemoryLevelListener(
                    { app: { _oapControllerListener: { oapControllerSomeipProxy: { memoryLevelChanged: evB } } } },
                    { log: { warn() {} } }
                );
                await new Promise((res) => setTimeout(res, 20));
                lB.cleanup();
                await new Promise((res) => setTimeout(res, 20));
                assert.deepStrictEqual(unsubB, [0], 'cleanup must unsubscribe falsy numeric ID 0');

                // Case C: late resolve with ID 23 after cleanup + async rejection from unsubscribe
                let resolveC = null;
                const unsubC = [];
                const evC = {
                    subscribe() { return new Promise((r) => { resolveC = r; }); },
                    unsubscribe(id) { unsubC.push(id); return Promise.reject(new Error('rejected-unsub')); },
                };
                const lC = sandbox.bindMemoryLevelListener(
                    { app: { oapControllerListener: { oapControllerSomeipProxy: { memoryLevelChanged: evC } } } },
                    { log: { warn() {} } }
                );
                lC.cleanup();
                resolveC(23);
                await new Promise((res) => setTimeout(res, 30));
                assert.deepStrictEqual(unsubC, [23], 'late-resolving subscribe must unsubscribe ID 23 on captured eventObj');

                // Case D: object subscription with shutdown() must NOT also call eventObj.unsubscribe
                let shutdownCalls = 0;
                const unsubD = [];
                const evD = {
                    subscribe() { return Promise.resolve({ shutdown() { shutdownCalls++; return Promise.reject(new Error('shut-err')); } }); },
                    unsubscribe(x) { unsubD.push(x); },
                };
                const lD = sandbox.bindMemoryLevelListener(
                    { app: { oapControllerListener: { oapControllerSomeipProxy: { memoryLevelChanged: evD } } } },
                    { log: { warn() {} } }
                );
                await new Promise((res) => setTimeout(res, 20));
                lD.cleanup();
                await new Promise((res) => setTimeout(res, 30));
                assert.strictEqual(shutdownCalls, 1, 'object subscription shutdown called once');
                assert.strictEqual(unsubD.length, 0, 'object subscription must NOT also call eventObj.unsubscribe');

                assert.strictEqual(unhandled.length, 0, 'unsubscribe rejections must never cause unhandledRejection');
            } finally {
                process.removeListener('unhandledRejection', onUnhandled);
            }
        }
    });

    await test('C056-BatchA-M1-Static: GLSL ES 1.00 reserved words & cr.animate property whitelist', async () => {
        const reserved = new Set([
            'active', 'input', 'output', 'filter', 'sizeof', 'half', 'fixed', 'common', 'partition',
            'asm', 'class', 'union', 'enum', 'typedef', 'template', 'this', 'packed', 'goto',
            'switch', 'default', 'inline', 'noinline', 'volatile', 'public', 'static', 'extern',
            'external', 'interface', 'long', 'short', 'double', 'unsigned', 'superp',
            'hvec2', 'hvec3', 'hvec4', 'dvec2', 'dvec3', 'dvec4', 'fvec2', 'fvec3', 'fvec4',
            'sampler3DRect', 'cast', 'namespace', 'using',
        ]);
        const ovSrc = fs.readFileSync(path.join(APP_DIR, 'overlay_renderer.js'), 'utf8');
        const shaderRe = /const\s+([A-Z0-9_]+_FS)\s*=\s*\[([\s\S]*?)\]\.join\('\\n'\);/g;
        let sm;
        let shaderCount = 0;
        while ((sm = shaderRe.exec(ovSrc)) !== null) {
            shaderCount++;
            const name = sm[1];
            const lines = [];
            const litRe = /'([^']*)'/g;
            let lm;
            while ((lm = litRe.exec(sm[2])) !== null) lines.push(lm[1]);
            const glsl = lines.join('\n')
                .replace(/\/\*[\s\S]*?\*\//g, ' ')
                .replace(/\/\/[^\n]*/g, ' ');
            const tokens = glsl.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) || [];
            for (let i = 0; i < tokens.length; i++) {
                assert.strictEqual(reserved.has(tokens[i]), false,
                    'GLSL ES 1.00 reserved word "' + tokens[i] + '" found in ' + name);
            }
        }
        assert.ok(shaderCount >= 2, 'expected at least 2 GLSL shaders in overlay_renderer.js');
        assert.strictEqual(/BC_DOTS_FS/.test(ovSrc), false, 'BC_DOTS_FS must be removed');

        const validProps = new Set(['rotate', 'translate', 'scale', 'uniform', 'value']);
        const appFiles = fs.readdirSync(APP_DIR).filter((f) => f.endsWith('.js'));
        for (let i = 0; i < appFiles.length; i++) {
            const src = fs.readFileSync(path.join(APP_DIR, appFiles[i]), 'utf8');
            const animRe = /\.animate\s*\([^)]*?property\s*:\s*['"]([^'"]+)['"]/g;
            let am;
            while ((am = animRe.exec(src)) !== null) {
                assert.ok(validProps.has(am[1]),
                    'invalid cr.animate property "' + am[1] + '" in ' + appFiles[i]);
            }
        }
    });

    await test('C056-BatchA-M1-Runtime: refused failover, renderMediaFast skipProgBar, right_widget forceWhole & blocked coalescing', async () => {
        const { EventEmitter } = require('events');
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const fakeCr = new EventEmitter();
        let nextRef = 1;
        const pixelCalls = [];
        const setCalls = [];
        const dropCalls = [];
        fakeCr.ready = true;
        fakeCr.connected = true;
        fakeCr.blocked = false;
        fakeCr.hostLayers = true;
        fakeCr.hostMask = true;
        fakeCr.renderState = true;
        fakeCr.texts = false;
        fakeCr.preload = true;
        fakeCr.layers = new Map();
        fakeCr.sock = { bufferSize: 0 };
        fakeCr.connect = () => {};
        fakeCr.close = () => {};
        fakeCr.host = () => {};
        fakeCr.unhost = () => {};
        fakeCr.image = (opts) => { const ref = nextRef++; fakeCr.layers.set(ref, { kind: 'image', opts, have: false }); return ref; };
        fakeCr.effect = (opts) => { const ref = nextRef++; fakeCr.layers.set(ref, { kind: 'effect', opts }); return ref; };
        fakeCr.uniform = () => {};
        fakeCr.animate = () => 1;
        fakeCr.set = (ref, opts) => { setCalls.push({ ref, opts }); };
        fakeCr.drop = (ref) => { dropCalls.push(ref); fakeCr.layers.delete(ref); };
        fakeCr.pixels = (ref, rects, px) => { pixelCalls.push({ ref, rects, len: px.length }); return true; };

        const r = new OverlayRenderer({
            ClusterRender: function () { return fakeCr; },
            log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
        });
        r.isBench = true;
        r.connect();
        fakeCr.emit('ready');

        const mkModel = (bcStep, title) => ({
            units: { system: 'metric', tempUnit: 'C', speedUnit: 'kmh', distUnit: 'km', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' },
            profile: { vehicleType: 'ice', isEv: false, mode: 'gas_warm', isCold: false },
            efficiency: { fuelLPer100km: 7.5, fuelBarLPer100km: 7.5 },
            telemetry: {
                speedKmh: 50, rpm: 1800, stage: 'D', gear: 3, brakeBar: 20, oilTempC: 90, coolantTempC: 90,
                media: { active: true, playing: true, title: title || 'Song A', artist: 'Artist', totalSec: 200, elapsedSec: 50, remainSec: 150, frac: 0.25, bcStep },
            },
        });
        const baseS = { enabled: true, displayTarget: 'both', mapHostMode: 'fullview_dials', widgetMedia: true, widgetTrip: true, widgetTpms: true, brakeIndicator: 'bar_only' };

        // 1. Initial media render creates GPU prog & brake effects
        r.render(mkModel(0, 'Song A'), baseS, 10000);
        const rwMediaRef = r.layers.rw_media.ref;
        assert.ok(r._mediaProgGpu && r._brakeGpu, 'mediaProg & brake GPU effects must exist');

        // 2. renderMediaFast passes skipProgBar: true when GPU prog is active
        let seenSkipProg = null;
        const origPaint = r._paintRightMedia.bind(r);
        r._paintRightMedia = function (cv, media, ti, x, y, bd, opts) {
            seenSkipProg = Boolean(opts && opts.skipProgBar);
            return origPaint(cv, media, ti, x, y, bd, opts);
        };
        r.renderMediaFast(mkModel(0, 'Song B').telemetry.media, baseS, 12000);
        assert.strictEqual(seenSkipProg, true, 'renderMediaFast must pass skipProgBar: true when GPU progress is active');
        r._paintRightMedia = origPaint;

        // 3. refused on progRef fails over ONLY mediaProg, leaving brakeGpu alive
        const progRef = r._mediaProgGpu.ref;
        const brakeRef = r._brakeGpu.ref;
        fakeCr.emit('refused', 'set', progRef, 'bad_uniform');
        assert.strictEqual(r._mediaProgGpuFailed, true, 'refused must disable mediaProgGpu');
        assert.strictEqual(r._mediaProgGpu, null, 'refused must drop mediaProgGpu');
        assert.strictEqual(r._brakeGpuFailed, false, 'refused on mediaProg must NOT disable brakeGpu');
        assert.ok(dropCalls.indexOf(progRef) >= 0, 'progRef must be dropped on refused');
        fakeCr.emit('refused', 'set', brakeRef, 'bad_brake');
        assert.strictEqual(r._brakeGpuFailed, true, 'refused must disable brakeGpu');
        assert.strictEqual(r._brakeGpu, null, 'refused must drop brakeGpu');

        // 4. First page switch media -> trip uploads rw_trip once, byte-exact with shared canvas
        pixelCalls.length = 0;
        r.render(mkModel(1, 'Song B'), baseS, 11000);
        const rwTripRef = r.layers.rw_trip.ref;
        const rwTripCalls = pixelCalls.filter((c) => c.ref === rwTripRef);
        assert.strictEqual(rwTripCalls.length, 1, 'trip first paint must upload once');
        assert.strictEqual(r._rwDeliveredPage, 'trip');
        assert.ok(r.layers.rw_trip.prevBuf && r.layers.rw_trip.prevBuf.equals(Buffer.from(r.layers.rw_trip.cv.d.buffer, r.layers.rw_trip.cv.d.byteOffset, r.layers.rw_trip.cv.d.length)), 'prevBuf must match canvas byte-for-byte after trip switch');

        // 5. Under cr.blocked=true: rapid trip -> tpms -> media (new song) must coalesce before drawing (0 intermediate uploads)
        fakeCr.blocked = true;
        pixelCalls.length = 0;
        r.render(mkModel(2, 'Song B'), baseS, 11200); // tpms
        r.render(mkModel(4, 'Song C'), baseS, 11300); // media (new song)
        const rwBlockedCalls = pixelCalls.filter((c) => c.ref === rwMediaRef || c.ref === rwTripRef);
        assert.strictEqual(rwBlockedCalls.length, 0, 'blocked intermediate page switches must NOT upload frames');
        assert.strictEqual(r._rwBlockedPending, true);
        assert.strictEqual(r._rwTargetPage, 'media');
        assert.strictEqual(r._rwDeliveredPage, 'trip');
        // Stale renderMediaFast while blockedPending must return false
        assert.strictEqual(r.renderMediaFast(mkModel(4, 'Song C').telemetry.media, baseS, 11350), false);

        // Unblock -> delivers ONLY latest media page once, byte-exact with canvas
        fakeCr.blocked = false;
        r.render(mkModel(4, 'Song C'), baseS, 11500);
        const rwUnblockedCalls = pixelCalls.filter((c) => c.ref === rwMediaRef);
        assert.strictEqual(rwUnblockedCalls.length, 1, 'unblock must deliver only final coalesced page');
        assert.strictEqual(r._rwDeliveredPage, 'media');
        assert.strictEqual(r._rwBlockedPending, false);
        assert.ok(r.layers.rw_media.prevBuf && r.layers.rw_media.prevBuf.equals(Buffer.from(r.layers.rw_media.cv.d.buffer, r.layers.rw_media.cv.d.byteOffset, r.layers.rw_media.cv.d.length)), 'prevBuf must match canvas byte-for-byte after unblock delivery');

        // 6. Under cr.blocked=true: media -> trip -> off must immediately hide rw_media with priority
        fakeCr.blocked = true;
        setCalls.length = 0;
        pixelCalls.length = 0;
        r.render(mkModel(5, 'Song C'), baseS, 12000); // trip (coalesced)
        r.render(mkModel(7, 'Song C'), baseS, 12100); // off (priority hide)
        assert.strictEqual(r._rwBlockedPending, false, 'off must clear blockedPending');
        assert.strictEqual(r._rwTargetPage, 'off');
        assert.ok(setCalls.some((s) => s.ref === rwMediaRef && s.opts && s.opts.visible === false), 'off must hide rw_media immediately even while blocked');
        assert.strictEqual(pixelCalls.filter((c) => c.ref === rwTripRef).length, 0, 'off must not upload stale trip frame');
        r.close();
    });

    await test('C056-BatchA-M2-Media: streaming totalSec drift suppression, authoritative lock identity & true channel-completion empty lock', async () => {
        const { MediaTracker } = require(path.join(APP_DIR, 'media_tracker'));

        // 1. Streaming synced growth (elapsed 10->30, total 120->140) must NOT trigger _scheduleCoverRefetch
        const mt1 = new MediaTracker();
        let schedCount = 0;
        const origSched = mt1._scheduleCoverRefetch.bind(mt1);
        mt1._scheduleCoverRefetch = function (o) { schedCount++; return origSched(o); };
        mt1.feedHmiMetadata({ firstLineText: 'Podcast A', secondLineText: 'Host A', trackId: 42 }, 1000);
        const baseSched = schedCount;
        mt1.feedHmiProgress({ elapsed: 10, total: 120, hasProgress: true }, 2000);
        for (let i = 1; i <= 10; i++) {
            mt1.feedHmiProgress({ elapsed: 10 + i * 2, total: 120 + i * 2, hasProgress: true }, 2000 + i * 2000);
        }
        assert.strictEqual(schedCount, baseSched, 'synced streaming totalSec growth must NOT reschedule cover refetch');
        assert.strictEqual(mt1.playing, true, 'streaming playback must remain playing=true');
        assert.ok(mt1.coverQueryStats.streamDriftSuppressed >= 10);

        // Single large totalSec jump (140 -> 240 with dElap=2) MUST still trigger refetch
        mt1.feedHmiProgress({ elapsed: 32, total: 240, hasProgress: true }, 24000);
        assert.strictEqual(schedCount, baseSched + 1, 'single large totalSec jump must still trigger refetch');

        // 2. Song A -> Song B with fixed trackId=42 & artist/album (T067 #1) must change authoritative identity & unlock
        mt1.feedHmiMetadata({ firstLineText: 'Artist X', firstLineType: 'ARTIST', secondLineText: 'Album X', secondLineType: 'ALBUM', trackId: 42 }, 30000);
        mt1.feedHmiMainMenuMetadata({ firstLineText: 'Artist X', secondLineText: 'Album X', thirdLineText: 'Song A' }, 30010);
        const idA = mt1._computeAuthoritativeTrackIdentity('');
        mt1._emptyCoverLock = { identKey: idA, lockedAt: 30020 };
        assert.strictEqual(mt1._isEmptyCoverLocked(''), true);
        // Transient trackId 0 (77->0->77 style) must NOT corrupt reliable ID or unlock falsely
        mt1.feedHmiMetadata({ firstLineText: 'Artist X', firstLineType: 'ARTIST', secondLineText: 'Album X', secondLineType: 'ALBUM', trackId: 0 }, 30100);
        assert.strictEqual(mt1._lastReliableTrackId, 42, 'invalid trackId 0 must not overwrite reliable trackId 42');
        // Real track change Song A -> Song B with same trackId 42 MUST unlock & schedule refetch
        const beforeSongB = schedCount;
        mt1.feedHmiMainMenuMetadata({ firstLineText: 'Artist X', secondLineText: 'Album X', thirdLineText: 'Song B' }, 31000);
        const idB = mt1._computeAuthoritativeTrackIdentity('');
        assert.notStrictEqual(idA, idB, 'Song A -> Song B with same trackId must have distinct authoritative identity');
        assert.strictEqual(mt1._isEmptyCoverLocked(''), false, 'Song B must unlock empty-cover lock');
        assert.ok(schedCount > beforeSongB, 'Song B must schedule cover refetch');

        // 3. True channel-completion empty lock: busy-skip / error must NOT lock; genuine 2+ empty stages MUST lock; valid cover unlocks
        const mt2 = new MediaTracker();
        let hmiReturnMode = 'err';
        mt2._hmiSub = {
            proxy: {
                getValue: () => {
                    if (hmiReturnMode === 'err') return Promise.reject(new Error('timeout'));
                    return Promise.resolve(null);
                },
            },
        };
        mt2.feedHmiMetadata({ firstLineText: 'Track Z', secondLineText: 'Artist Z', trackId: 99 }, 1000);
        const cycErr = {
            id: 1, identKey: mt2._computeAuthoritativeTrackIdentity(''), targetInst: '',
            gen: mt2._trackGen, epoch: mt2._sourceEpoch,
            completedEmptyStages: 0, incompleteStages: 0, lastStageOutcome: '',
            activeQueries: 0, finalFired: false, gotCover: false,
        };
        mt2._refetchCycle = cycErr;
        mt2._queryCoverArtNow('s1_450', '', cycErr);
        await new Promise((r) => setTimeout(r, 15));
        cycErr.finalFired = true;
        mt2._queryCoverArtNow('s4_5000', '', cycErr);
        await new Promise((r) => setTimeout(r, 15));
        assert.strictEqual(mt2._isEmptyCoverLocked(''), false, 'error/timeout stages must NOT permanently lock empty cover');

        // Mixed [empty, err, err, empty] MUST NOT lock and MUST clear _refetchDoneKey so post-cooldown retry works
        hmiReturnMode = 'empty';
        const cycMixed = {
            id: 2, identKey: mt2._computeAuthoritativeTrackIdentity(''), targetInst: '',
            gen: mt2._trackGen, epoch: mt2._sourceEpoch,
            completedEmptyStages: 0, incompleteStages: 0, lastStageOutcome: '',
            activeQueries: 0, finalFired: false, gotCover: false,
        };
        mt2._refetchCycle = cycMixed;
        mt2._refetchDoneKey = 'hmi#2';
        mt2._queryCoverArtNow('s1_450', '', cycMixed);
        await new Promise((r) => setTimeout(r, 15));
        hmiReturnMode = 'err';
        mt2._queryCoverArtNow('s2_1800', '', cycMixed);
        await new Promise((r) => setTimeout(r, 15));
        mt2._queryCoverArtNow('s3_3200', '', cycMixed);
        await new Promise((r) => setTimeout(r, 15));
        hmiReturnMode = 'empty';
        cycMixed.finalFired = true;
        mt2._queryCoverArtNow('s4_5000', '', cycMixed);
        await new Promise((r) => setTimeout(r, 15));
        assert.strictEqual(mt2._isEmptyCoverLocked(''), false, 'mixed [empty,err,err,empty] must NOT permanently lock');
        assert.strictEqual(mt2._refetchDoneKey, '', 'incomplete cycle must clear _refetchDoneKey so post-cooldown retry is allowed');

        // Genuine empty responses across ALL 4 stages (s1..s4) with 0 incomplete stages MUST lock
        hmiReturnMode = 'empty';
        const cycEmpty = {
            id: 3, identKey: mt2._computeAuthoritativeTrackIdentity(''), targetInst: '',
            gen: mt2._trackGen, epoch: mt2._sourceEpoch,
            completedEmptyStages: 0, incompleteStages: 0, lastStageOutcome: '',
            activeQueries: 0, finalFired: false, gotCover: false,
        };
        mt2._refetchCycle = cycEmpty;
        mt2._queryCoverArtNow('s1_450', '', cycEmpty);
        await new Promise((r) => setTimeout(r, 15));
        mt2._queryCoverArtNow('s2_1800', '', cycEmpty);
        await new Promise((r) => setTimeout(r, 15));
        mt2._queryCoverArtNow('s3_3200', '', cycEmpty);
        await new Promise((r) => setTimeout(r, 15));
        cycEmpty.finalFired = true;
        mt2._queryCoverArtNow('s4_5000', '', cycEmpty);
        await new Promise((r) => setTimeout(r, 15));
        assert.strictEqual(mt2._isEmptyCoverLocked(''), true, 'genuine 4-stage empty completions must activate empty-cover lock');

        // Locked track skips refetch and skips empty_retry timer
        const hitsBefore = mt2.coverQueryStats.emptyLockHits;
        mt2._scheduleCoverRefetch();
        assert.strictEqual(mt2.coverQueryStats.emptyLockHits, hitsBefore + 1, 'locked track must skip _scheduleCoverRefetch');
        mt2.feedHmiCoverArt({ totalSize: 0 }, false, false);
        assert.strictEqual(mt2._hmiEmptyRefetchTimer, null, 'locked track must not schedule empty_retry timer');

        // Valid cover push immediately unlocks
        const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRX0AAAAASUVORK5CYII=', 'base64');
        mt2.feedHmiCoverArt({ coverArt: tinyPng, totalSize: tinyPng.length, offset: 0 }, true, false);
        assert.strictEqual(mt2._isEmptyCoverLocked(''), false, 'valid cover arrival must immediately clear empty-cover lock');
        mt1.stop();
        mt2.stop();
    });

    await test('C056-BatchB-M3-HUDv2: presets, migration, atomic ctl.sock, 300ms lane hold & 8-lane compact row', async () => {
        const net = require('net');
        const { Canvas } = require(path.join(KIT_RT, 'canvas'));
        const { migrateLaneSettings } = require(path.join(APP_DIR, 'driver_profile'));
        const { drawCompactWocLaneRow, drawHudNav } = require(path.join(APP_DIR, 'hud_nav_renderer'));
        const { OverlayRenderer, resolveWocHudPreset, normalizeHudFilterMode } = require(path.join(APP_DIR, 'overlay_renderer'));

        // 1. Settings migration (hudMapSize & hudMapPureFilter)
        const s1 = { hudMapSize: 'wide', hudMapPureFilter: true };
        assert.strictEqual(migrateLaneSettings(s1), true);
        assert.strictEqual(s1.hudMapSize, 'standard');
        assert.strictEqual(s1.hudMapPureFilter, 'auto');
        const s2 = { hudMapSize: 'xlarge', hudMapPureFilter: false };
        assert.strictEqual(migrateLaneSettings(s2), true);
        assert.strictEqual(s2.hudMapSize, 'standard');
        assert.strictEqual(s2.hudMapPureFilter, 'off');
        const s3 = { hudMapSize: 'compact', hudMapPureFilter: 'soft' };
        assert.strictEqual(migrateLaneSettings(s3), true);
        assert.strictEqual(s3.hudMapSize, 'compact');
        assert.strictEqual(s3.hudMapPureFilter, 'auto');
        assert.strictEqual(normalizeHudFilterMode(undefined), 'auto');
        assert.strictEqual(normalizeHudFilterMode('pure'), 'pure');
        assert.strictEqual(normalizeHudFilterMode('off'), 'off');

        // 2. Presets (Standard & Compact x Normal & Compat)
        const pSC = resolveWocHudPreset('compact', 0, 0, true);
        assert.strictEqual(pSC.w, 240);
        assert.strictEqual(pSC.h, 200);
        assert.strictEqual(pSC.x, 456);
        assert.strictEqual(pSC.y, 168);

        // 3. Compact 2/6/7/8-lane row + combo arrows in 248x36 and 168x36
        const mkLanes = (n) => {
            const arr = [];
            for (let i = 0; i < n; i++) {
                arr.push({
                    follows: i === 1 ? ['STRAIGHT_ON', 'RIGHT'] : (i === 0 ? ['LEFT'] : []),
                    others: i === 1 ? ['LEFT'] : ['STRAIGHT_ON'],
                    hi: i === 1,
                });
            }
            return { lanes: arr };
        };
        for (const dims of [[248, 36], [168, 36]]) {
            for (const cnt of [2, 6, 7, 8]) {
                const cv = new Canvas(dims[0] + 20, dims[1] + 20);
                const drawn = drawCompactWocLaneRow(cv, mkLanes(cnt), 10, 10, dims[0], dims[1], [255, 255, 255, 255], [100, 120, 140, 220], [56, 180, 255, 255]);
                assert.strictEqual(drawn, cnt, 'must render all ' + cnt + ' lanes without 6-lane truncation');
                // Verify underline stays strictly inside [10, 10+dims[1]] (no pixel drawn below y+h)
                let belowPixels = 0;
                const yAfter = 10 + dims[1];
                for (let py = yAfter + 1; py < cv.h; py++) {
                    for (let px = 0; px < cv.w; px++) {
                        if (cv.d[(py * cv.w + px) * 4 + 3] > 0) belowPixels++;
                    }
                }
                assert.strictEqual(belowPixels, 0, 'compact lane underline must stay strictly inside [y, y+h]');
            }
        }
        // Standard 268x100 & Compat 288x44 drawHudNav wocMapBar smoke
        const cvStd = new Canvas(268, 100);
        drawHudNav(cvStd, { dir: 'RIGHT', dist: '350', unit: 'm', road: '芙蓉西路', exitBadge: '14B' }, { strip: true, wocMapBar: true, wocLanes: mkLanes(7), showTurn: true });
        const cvCmp = new Canvas(288, 44);
        drawHudNav(cvCmp, { dir: 'RIGHT', dist: '350', unit: 'm', road: '芙蓉西路' }, { strip: true, wocMapBar: true, wocLanes: mkLanes(6), showTurn: true });

        // 4. Older WOC without hud_w skips hudW/H/Crop mismatch; 300ms lane dropout hold never renews lastRealMs
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-hudv2-'));
        const statusPath = path.join(tmp, 'status.json');
        const ctlPath = process.platform === 'win32'
            ? ('\\\\.\\pipe\\cockpit-hudv2-' + process.pid + '-' + Date.now())
            : path.join(tmp, 'ctl.sock');
        const received = [];
        const srv = net.createServer((c) => {
            let buf = '';
            c.on('data', (d) => { buf += d.toString('utf8'); });
            c.on('end', () => { if (buf.trim()) received.push(buf.trim()); });
        });
        await new Promise((res) => srv.listen(ctlPath, res));
        try {
            const r = new OverlayRenderer({
                log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
                wazeStatusPath: statusPath,
                wazeCtlPath: ctlPath,
            });
            r.isBench = true;
            // Older WOC reporting hud=1, pct=36, dx=152, dy=4, keep_shown=0, NO hud_w -> already matched, sends 0 commands
            fs.writeFileSync(statusPath, JSON.stringify({ state: 'showing', target: 'map', hud: 1, hud_state: 'showing', hud_width_pct: 36, hud_x: 152, hud_y: 4, hud_keep_shown: 0, hud_filter: 'auto' }));
            const mkM = (lanes, opts) => {
                const o = opts || {};
                return {
                    units: { system: 'metric', tempUnit: 'C', speedUnit: 'kmh', distUnit: 'km', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' },
                    profile: { vehicleType: 'ice', isEv: false, mode: 'gas_warm', isCold: false },
                    efficiency: {},
                    telemetry: {
                        speedKmh: 45, rpm: 1600,
                        carLocked: Boolean(o.sleeping),
                        driveMode: o.sport ? 'sport' : 'comfort',
                        hudNav: {
                            routeActive: o.routeActive !== false,
                            guide: 'CarPlay',
                            wocHudShowing: true,
                            hasLanes: Boolean(lanes),
                            show: o.routeActive === false ? null : {
                                kind: 'TURN', dir: o.dir || 'RIGHT', dist: '350', unit: 'm',
                                road: o.road || '芙蓉西路',
                                lanes: lanes || null,
                            },
                        },
                    },
                };
            };
            const setBase = { enabled: true, displayTarget: 'both', hudNavMode: 'map_projection', hudMapMode: 'always', hudMapSize: 'standard', hudMapNavOverlay: true, hudShowVitals: false, hudHeadway: 'off', hudShowLanes: true, hudMapPureFilter: 'auto' };
            r.render(mkM(mkLanes(4)), setBase, 1000);
            await new Promise((res) => setTimeout(res, 40));
            assert.strictEqual(received.length, 0, 'older WOC omitting hud_w must match without resending');
            assert(r._lastHudNavCtx && r._lastHudNavCtx.wocLanes && r._lastHudNavCtx.wocLanes.lanes.length === 4, 'real lanes populate wocLanes');

            // Single-frame dropout at +200ms -> held (lastRealMs remains 1000)
            r.render(mkM(null), setBase, 1200);
            assert(r._lastHudNavCtx && r._lastHudNavCtx.wocLanes && r._lastHudNavCtx.wocLanes.lanes.length === 4, '200ms dropout must hold lanes');
            assert.strictEqual(r._wocLaneHold.lastRealMs, 1000, 'hold hit must NOT renew lastRealMs');

            // At +350ms (1350ms) from lastRealMs=1000 -> expired!
            r.render(mkM(null), setBase, 1350);
            assert.strictEqual(r._lastHudNavCtx.wocLanes, null, 'dropout >300ms from lastRealMs must expire');

            // Refresh lanes at 2000ms, then road change at 2100ms -> immediately clears hold!
            r.render(mkM(mkLanes(3)), setBase, 2000);
            assert(r._lastHudNavCtx.wocLanes && r._lastHudNavCtx.wocLanes.lanes.length === 3);
            r.render(mkM(null, { road: '新路' }), setBase, 2100);
            assert.strictEqual(r._lastHudNavCtx.wocLanes, null, 'road/turn change must immediately clear lane hold');

            // Refresh lanes at 3000ms, then hudShowLanes=false -> immediately clears hold!
            r.render(mkM(mkLanes(3)), setBase, 3000);
            r.render(mkM(null), Object.assign({}, setBase, { hudShowLanes: false }), 3100);
            assert.strictEqual(r._lastHudNavCtx.wocLanes, null, 'disabling hudShowLanes must immediately clear lane hold');
            r.close();
            assert.strictEqual(r._wocLaneHold, null, 'close() must clear _wocLaneHold');
        } finally {
            await new Promise((res) => srv.close(() => res()));
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    await test('C056-BatchC-M4-GpuTextAndTrip: lazy TRIP_BOOMERANG_FS, strict drop(text)->drop(font), GEAR_WIN & 500ms below_speed throttle', () => {
        const { OverlayRenderer, isGpuAsciiText } = require(path.join(APP_DIR, 'overlay_renderer'));
        assert.strictEqual(isGpuAsciiText('12.3 L/100km °Ø'), true);
        assert.strictEqual(isGpuAsciiText('中文路名'), false);

        const dropLog = [];
        const effects = [];
        const fontsCreated = [];
        const textsCreated = [];
        const uniforms = [];
        let nextRef = 1;
        const fakeCr = {
            ready: true,
            targets: 'panel,hud',
            hostLayers: true,
            hostMask: true,
            renderState: true,
            texts: true,
            blocked: false,
            layers: new Map(),
            on() {},
            image(opts) { const r = 'L' + (nextRef++); this.layers.set(r, Object.assign({ whole: false, dirty: [], pendingShow: false }, opts)); return r; },
            effect(opts) { const r = 'E' + (nextRef++); effects.push({ ref: r, opts }); return r; },
            font(opts) { const r = 'F' + (nextRef++); fontsCreated.push({ ref: r, opts }); return r; },
            text(opts) { const r = 'T' + (nextRef++); textsCreated.push({ ref: r, opts }); return r; },
            set() {},
            setText() {},
            uniform(ref, name, val) { uniforms.push({ ref, name, val }); },
            pixels() { return true; },
            drop(ref) { dropLog.push(ref); },
            close() {},
        };
        const r = new OverlayRenderer({ log: { info() {}, warn() {}, error() {}, debug() {} } });
        r.cr = fakeCr;
        r.ready = true;
        r.connected = true;
        r.crRenderState = true;
        r.crTexts = true;
        r.isBench = true;

        const mkModel = (ov) => {
            const o = ov || {};
            return {
                units: { system: 'metric', tempUnit: 'C', speedUnit: 'kmh', distUnit: 'km', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' },
                profile: { vehicleType: 'ice', isEv: false, mode: 'gas_warm', isCold: false },
                efficiency: { fuelLPer100km: o.fuel !== undefined ? o.fuel : 8.5, fuelBarLPer100km: o.fuel !== undefined ? o.fuel : 8.5, isDfco: false },
                telemetry: {
                    speedKmh: 60, rpm: 2000, gear: o.gear !== undefined ? o.gear : 4, stage: 'D', driveMode: 'comfort',
                    odoKm: 12345, brakeBar: o.brakeBar || 0,
                    media: { active: false },
                    tpms: {},
                },
            };
        };

        // 1. TRIP_BOOMERANG_FS must NOT be created before entering Trip page (lazy creation)
        r.render(mkModel(), { enabled: true, rightWidgetMode: 'tpms', gearDisplay: 'next_to_d', belowSpeedLine1: 'efficiency', belowSpeedLine2: 'off', belowSpeedPlate: 'none' }, 1000);
        assert.strictEqual(effects.length, 0, 'TRIP_BOOMERANG_FS must not be created before first Trip entry');
        assert(r._gpuTexts.gear_d && r._gpuTexts.gear_d.visible, 'gear_d uses shared GPU cr.text');
        assert(r._gpuTexts.gear_d.rect.x >= 1461, 'gear_d GPU text strictly clears GEAR_WIN (x>=1461)');
        assert.strictEqual(Boolean(r.layers.gear_d), false, 'pure-GPU gear_d must NOT allocate CPU Canvas layer');

        // 2. Entering Trip page creates TRIP_BOOMERANG_FS once, reuses on re-entry, hides on leave
        r.render(mkModel({ fuel: 9.2 }), { enabled: true, rightWidgetMode: 'trip' }, 1500);
        assert.strictEqual(effects.length, 1, 'TRIP_BOOMERANG_FS created lazily on first Trip entry');
        assert.strictEqual(r._tripBoomerangGpu.visible, true);
        r.render(mkModel({ fuel: 11.4 }), { enabled: true, rightWidgetMode: 'tpms' }, 2000);
        assert.strictEqual(r._tripBoomerangGpu.visible, false, 'leaving Trip hides boomerang effect');
        r.render(mkModel({ fuel: 12.0 }), { enabled: true, rightWidgetMode: 'trip' }, 2500);
        assert.strictEqual(effects.length, 1, 're-entering Trip reuses existing effect');
        assert.strictEqual(r._tripBoomerangGpu.visible, true);

        // 3. Refusing TRIP_BOOMERANG_FS triggers CPU fallback cleanly
        r._handleGpuFailure(r._tripBoomerangGpu.ref, 'refused:effect:test');
        assert.strictEqual(r._tripBoomerangGpuFailed, true);
        assert.strictEqual(r.effectStats.tripFallbacks, 1);

        // 4. below_speed 500ms continuous throttle vs immediate non-continuous update
        const bs1 = r._smoothBelowSpeed({ value: '8.5', unit: 'l/100km', bolt: false }, '', 'efficiency', 'off', 5000);
        assert.strictEqual(bs1.hero.value, '8.5');
        const bs2 = r._smoothBelowSpeed({ value: '9.9', unit: 'l/100km', bolt: false }, '', 'efficiency', 'off', 5200);
        assert.strictEqual(bs2.hero.value, '8.5', 'continuous efficiency held within 500ms window');
        const bs3 = r._smoothBelowSpeed({ value: '9.9', unit: 'l/100km', bolt: false }, '', 'efficiency', 'off', 5500);
        assert.strictEqual(bs3.hero.value, '9.9', 'continuous efficiency updates at >=500ms');
        const bsOdo = r._smoothBelowSpeed({ value: '12346', unit: 'km', bolt: false }, '', 'odometer', 'off', 5550);
        assert.strictEqual(bsOdo.hero.value, '12346', 'discrete odometer updates immediately');

        // 5. gear_badge respects x=460 / M<=644 without forcing x>=1461
        r.render(mkModel({ gear: 5 }), { enabled: true, rightWidgetMode: 'off', gearDisplay: 'below_speed', mClusterMode: true }, 6000);
        assert(r._gpuTexts.gear_badge && r._gpuTexts.gear_badge.visible, 'gear_badge uses GPU text');
        assert(r._gpuTexts.gear_badge.rect.x < 1000 && r._gpuTexts.gear_badge.rect.y + r._gpuTexts.gear_badge.rect.h <= 644, 'gear_badge stays at ~460 and <=644 in M mode');

        // 6. Strict drop(text) BEFORE drop(font) ordering on close() / font failover
        dropLog.length = 0;
        r.close();
        let lastTextDropIdx = -1;
        let firstFontDropIdx = 1e9;
        for (let i = 0; i < dropLog.length; i++) {
            if (dropLog[i].charAt(0) === 'T') lastTextDropIdx = i;
            if (dropLog[i].charAt(0) === 'F' && firstFontDropIdx === 1e9) firstFontDropIdx = i;
        }
        assert(lastTextDropIdx >= 0 && firstFontDropIdx < 1e9 && lastTextDropIdx < firstFontDropIdx,
            'ALL cr.drop(text) must precede cr.drop(font), got order: ' + dropLog.join(','));
    });

    await test('C056-BatchC-M5-RssAndPool: 30s hidden prevBuf reclaim, visible preservation & UW-001 OAP pool summary', async () => {
        const vm = require('vm');
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));

        // 1. Hidden prevBuf reclaimed after >=30s when idle; visible layer prevBuf preserved
        const r = new OverlayRenderer({ log: { info() {}, warn() {}, error() {}, debug() {} } });
        r.isBench = true;
        const lVis = r._ensureOrLocal('corner_left', { target: 'panel', x: 8, y: 643, w: 100, h: 60, visible: true, z: 12 });
        const lHid = r._ensureOrLocal('corner_right', { target: 'panel', x: 1816, y: 646, w: 96, h: 60, visible: true, z: 12 });
        lVis.prevBuf = Buffer.alloc(100 * 60 * 4);
        lHid.prevBuf = Buffer.alloc(96 * 60 * 4);
        r._setVisible('corner_right', false);
        lHid._hiddenSinceMs = 1000;
        assert.strictEqual(r._reclaimHiddenPrevBufs(20000), 0, 'must NOT reclaim before 30s');
        assert(lHid.prevBuf !== null);
        assert.strictEqual(r._reclaimHiddenPrevBufs(35000), 1, 'must reclaim hidden prevBuf after >=30s');
        assert.strictEqual(lHid.prevBuf, null, 'hidden layer prevBuf released');
        assert(lVis.prevBuf !== null, 'visible stationary layer MUST keep prevBuf');
        r.close();

        // 2. UW-001: parseProcVmRssKB + sampleOapPoolStats on mock /proc + shed-first ordering
        const mainSrc = fs.readFileSync(path.join(APP_DIR, 'main.js'), 'utf8');
        const sIdx = mainSrc.indexOf('function normalizeMemoryLevel(');
        const eIdx = mainSrc.indexOf('function buildPreviewTpms(');
        assert(sIdx > 0 && eIdx > sIdx);
        const sandbox = { console, Date, Math, Number, String, Object, Array, RegExp, Promise, setImmediate, require, process: { memoryUsage: () => ({ rss: 120 * 1048576, heapUsed: 30 * 1048576, external: 10 * 1048576 }), platform: 'linux' } };
        vm.runInNewContext(mainSrc.slice(sIdx, eIdx), sandbox);
        assert.strictEqual(sandbox.parseProcVmRssKB('Name:\tnode\nVmRSS:\t 42512 kB\n'), 42512);

        const mockProc = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-proc-'));
        try {
            fs.mkdirSync(path.join(mockProc, '101'));
            fs.writeFileSync(path.join(mockProc, '101', 'cmdline'), '/usr/bin/node\0/opt/oap/app.js\0');
            fs.writeFileSync(path.join(mockProc, '101', 'status'), 'Name:\tnode\nVmRSS:\t 51200 kB\n');
            fs.mkdirSync(path.join(mockProc, '102'));
            fs.writeFileSync(path.join(mockProc, '102', 'cmdline'), '/usr/bin/oap-service\0');
            fs.writeFileSync(path.join(mockProc, '102', 'status'), 'Name:\toap\nVmRSS:\t 30720 kB\n');
            fs.mkdirSync(path.join(mockProc, '103'));
            fs.writeFileSync(path.join(mockProc, '103', 'cmdline'), '/sbin/init\0');
            fs.writeFileSync(path.join(mockProc, '103', 'status'), 'Name:\tinit\nVmRSS:\t 10240 kB\n');

            const stats = await new Promise((res) => sandbox.sampleOapPoolStats(mockProc, res));
            assert.strictEqual(stats.oapNodeCount, 2);
            assert.strictEqual(stats.oapPoolRssMB, 80);
            assert.strictEqual(stats.oapTopRssMB, 50);

            const order = [];
            let cbFn = null;
            const fakeBg = { app: { _oapControllerListener: { oapControllerSomeipProxy: { memoryLevelChanged: { subscribe(fn) { cbFn = fn; return 1; }, unsubscribe() {} } } } } };
            const listener = sandbox.bindMemoryLevelListener(fakeBg, {
                log: { warn(msg) { if (msg.indexOf('oapPoolSummary') >= 0) order.push('pool:' + msg); } },
                renderer: { shedInactiveCaches() { order.push('shed_renderer'); return 2; } },
                hub: { mediaTracker: { shedInactiveCaches() { order.push('shed_media'); return 1; } } },
                procRoot: mockProc,
            });
            cbFn('MEMORY_LOW');
            assert.strictEqual(order[0], 'shed_renderer', 'synchronous shedInactiveCaches MUST run first');
            assert.strictEqual(order[1], 'shed_media');
            await new Promise((res) => setTimeout(res, 60));
            assert(order.some((x) => x.indexOf('pool:oapPoolSummary level=low nodes=2 poolRss=80MB topRss=50MB') === 0),
                'sanitized OAP pool summary must log asynchronously after shedding');
            listener.cleanup();
        } finally {
            fs.rmSync(mockProc, { recursive: true, force: true });
        }
    });

    await test('C056-T068-And-JokerCover: P1-1 headway compat, P1-2 7/8-lane CID & epoch clear, P1-3 8-font cap & speed fallback, Joker CarPlay cover', async () => {
        const { Canvas } = require(path.join(KIT_RT, 'canvas'));
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { MediaTracker } = require(path.join(APP_DIR, 'media_tracker'));

        // --- P1-1: hudShowVitals=false + hudHeadway=full (default) must choose compat layout (zero overlap with hud_headway) ---
        {
            const r = new OverlayRenderer({ log: { info() {}, warn() {}, error() {}, debug() {} } });
            r.isBench = true;
            const m = {
                units: { system: 'metric', tempUnit: 'C', speedUnit: 'kmh', distUnit: 'km', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' },
                profile: { vehicleType: 'ice', isEv: false, mode: 'gas_warm', isCold: false },
                efficiency: {},
                telemetry: {
                    speedKmh: 60, rpm: 1800, driveMode: 'comfort',
                    leadVehicle: { active: true, distanceM: 32, headwaySec: 1.8 },
                    hudNav: { routeActive: true, guide: 'CarPlay', wocHudShowing: true, show: { kind: 'TURN', dir: 'RIGHT', dist: '300', unit: 'm', road: 'Main St' } },
                },
            };
            r.render(m, { enabled: true, displayTarget: 'both', hudNavMode: 'map_projection', hudMapMode: 'always', hudMapNavOverlay: true, hudShowVitals: false, hudLine1: 'off', hudLine2: 'off', hudLine3: 'off', hudHeadway: 'full' }, 1000);
            assert.strictEqual(r.lastSummary.wocHudCompat, true, 'hudHeadway=full must select compat layout even when hudShowVitals=false');
            assert(r.layers.hud_headway.visible && r.layers.hud_nav.visible);
            const hwR = r.layers.hud_headway.rect;
            const navR = r.layers.hud_nav.rect;
            const overlaps = hwR.x < navR.x + navR.w && hwR.x + hwR.w > navR.x && hwR.y < navR.y + navR.h && hwR.y + hwR.h > navR.y;
            assert.strictEqual(overlaps, false, 'hud_headway and hud_nav must NEVER overlap');
            r.render(m, { enabled: true, displayTarget: 'both', hudNavMode: 'map_projection', hudMapMode: 'always', hudMapNavOverlay: true, hudShowVitals: false, hudLine1: 'off', hudLine2: 'off', hudLine3: 'off', hudHeadway: 'off' }, 2000);
            assert.strictEqual(r.lastSummary.wocHudCompat, false, 'both vitals & headway off restores standard 288x288');
            r.close();
        }

        // --- P1-2: 7/8-lane pure-arrow CID enters wocLanes, CID-only without hn.show renders hud_nav, laneEpoch invalidates hold ---
        {
            const r = new OverlayRenderer({ log: { info() {}, warn() {}, error() {}, debug() {} } });
            r.isBench = true;
            const mkCidLanes = (n) => {
                const arr = [];
                for (let i = 0; i < n; i++) arr.push({ follows: i === 1 ? ['STRAIGHT_ON'] : [], others: i === 1 ? [] : ['STRAIGHT_ON'], hi: i === 1 });
                return arr;
            };
            const mkM2 = (nLanes, opts) => {
                const o = opts || {};
                return {
                    units: { system: 'metric', tempUnit: 'C', speedUnit: 'kmh', distUnit: 'km', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' },
                    profile: { vehicleType: 'ice', isEv: false, mode: 'gas_warm', isCold: false },
                    efficiency: {},
                    telemetry: {
                        speedKmh: 50, rpm: 1600, driveMode: 'comfort',
                        hudNav: {
                            routeActive: true, guide: o.guide || 'CarPlay', wocHudShowing: true, hasLanes: false,
                            laneEpoch: o.epoch !== undefined ? o.epoch : 4,
                            show: o.noShow ? null : { kind: 'TURN', dir: 'RIGHT', dist: '300', unit: 'm', road: 'Main St' },
                        },
                    },
                    cidVision: {
                        app: 'amap', screenOwner: o.screenOwner || 'carplay',
                        lane: nLanes > 0 ? { active: true, hash: 'h' + nLanes, w: 200, h: 40, rgba: Buffer.alloc(200 * 40 * 4, 200), lanes: mkCidLanes(nLanes) } : null,
                    },
                };
            };
            const s2 = { enabled: true, displayTarget: 'both', hudNavMode: 'map_projection', hudMapMode: 'always', hudMapNavOverlay: true, hudShowVitals: false, hudHeadway: 'off', hudShowLanes: true };
            r.render(mkM2(7), s2, 1000);
            assert(r._lastHudNavCtx && r._lastHudNavCtx.wocLanes && r._lastHudNavCtx.wocLanes.lanes.length === 7, '7-lane pure-arrow CID must enter wocLanes');
            r.render(mkM2(8), s2, 1100);
            assert(r._lastHudNavCtx && r._lastHudNavCtx.wocLanes && r._lastHudNavCtx.wocLanes.lanes.length === 8, '8-lane pure-arrow CID must enter wocLanes');
            // CID-only with hn.show=null must still show hud_nav (lanes only, no fake turn)
            r.render(mkM2(3, { noShow: true }), s2, 1200);
            assert.strictEqual(r.layers.hud_nav.visible, true, 'CID-only lanes with routeActive & show=null must show hud_nav');
            // T069 P1: hn.laneEpoch=0 preserved & same-junction 100ms drop holds; 4->5 clears immediately; screenOwner/guide change clears
            r.render(mkM2(3, { epoch: 0 }), s2, 1500);
            assert(r._lastHudNavCtx.wocLanes && r._lastHudNavCtx.wocLanes.lanes.length === 3);
            r.render(mkM2(0, { epoch: 0 }), s2, 1600);
            assert(r._lastHudNavCtx.wocLanes && r._lastHudNavCtx.wocLanes.lanes.length === 3, 'same-junction laneEpoch=0 100ms drop must hold');
            r.render(mkM2(4, { epoch: 4 }), s2, 2000);
            assert(r._lastHudNavCtx.wocLanes && r._lastHudNavCtx.wocLanes.lanes.length === 4);
            r.render(mkM2(0, { epoch: 5 }), s2, 2100);
            assert.strictEqual(r._lastHudNavCtx.wocLanes, null, 'hn.laneEpoch 4->5 with same road/dir must immediately clear _wocLaneHold');
            r.render(mkM2(4, { epoch: 5, screenOwner: 'carplay', guide: 'CarPlay' }), s2, 2500);
            r.render(mkM2(0, { epoch: 5, screenOwner: 'native', guide: 'CarPlay' }), s2, 2600);
            assert.strictEqual(r._lastHudNavCtx.wocLanes, null, 'screenOwner change must immediately clear _wocLaneHold');
            r.render(mkM2(4, { epoch: 5, screenOwner: 'carplay', guide: 'CarPlay' }), s2, 3000);
            r.render(mkM2(0, { epoch: 5, screenOwner: 'carplay', guide: 'OEM' }), s2, 3100);
            assert.strictEqual(r._lastHudNavCtx.wocLanes, null, 'guide change must immediately clear _wocLaneHold');
            r.close();
        }

        // --- P1-3: Hard 8-font client ceiling + _speedGpu font/text/atlas refusal falls back cleanly to CPU digits ---
        {
            let liveFonts = 0;
            let peakFonts = 0;
            let nextRef = 1;
            const liveFontSet = new Set();
            const fakeCr = {
                ready: true, targets: 'panel,hud', hostLayers: true, hostMask: true, renderState: true, texts: true, blocked: false,
                layers: new Map(),
                on() {},
                image(opts) { const id = 'I' + (nextRef++); this.layers.set(id, Object.assign({ kind: 'image', opts }, opts)); return id; },
                effect(opts) { const id = 'E' + (nextRef++); this.layers.set(id, { kind: 'effect', opts }); return id; },
                font(opts) {
                    if (liveFonts >= 8) return 0; // enforce compositor.h:322 hard 8-font ceiling!
                    const aId = 'A' + (nextRef++);
                    const fId = 'F' + (nextRef++);
                    this.layers.set(aId, { kind: 'asset', opts: { target: opts.target } });
                    this.layers.set(fId, { kind: 'font', opts: { target: opts.target, font: aId } });
                    liveFontSet.add(fId);
                    liveFonts++;
                    if (liveFonts > peakFonts) peakFonts = liveFonts;
                    return fId;
                },
                text(opts) { const id = 'T' + (nextRef++); this.layers.set(id, { kind: 'text', opts }); return id; },
                set() {}, setText() {}, uniform() {}, pixels() { return true; },
                drop(id) {
                    if (liveFontSet.has(id)) { liveFontSet.delete(id); liveFonts--; }
                    this.layers.delete(id);
                },
                close() {},
            };
            const r = new OverlayRenderer({ log: { info() {}, warn() {}, error() {}, debug() {} } });
            r.cr = fakeCr; r.ready = true; r.connected = true; r.crRenderState = true; r.crTexts = true; r.isBench = true;
            const mkM3 = () => ({
                units: { system: 'metric', tempUnit: 'C', speedUnit: 'kmh', distUnit: 'km', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' },
                profile: { vehicleType: 'ice', isEv: false, mode: 'gas_warm', isCold: false },
                efficiency: { fuelLPer100km: 7.5 },
                telemetry: { speedKmh: 88, rpm: 2200, gear: 5, stage: 'D', driveMode: 'comfort', media: { active: false }, tpms: {} },
            });
            // Switch gear_d -> gear_badge -> enable speed overlay: must NEVER exceed 8 live fonts
            r.render(mkM3(), { enabled: true, rightWidgetMode: 'off', belowSpeedLine1: 'efficiency', belowSpeedLine2: 'off', belowSpeedPlate: 'none', gearDisplay: 'next_to_d', clusterSpeedOverlay: 'off' }, 1000);
            r.render(mkM3(), { enabled: true, rightWidgetMode: 'off', belowSpeedLine1: 'efficiency', belowSpeedLine2: 'off', belowSpeedPlate: 'none', gearDisplay: 'below_speed', gearNudgeX: 3, clusterSpeedOverlay: 'off' }, 1500);
            r.render(mkM3(), { enabled: true, rightWidgetMode: 'off', belowSpeedLine1: 'efficiency', belowSpeedLine2: 'off', belowSpeedPlate: 'none', gearDisplay: 'below_speed', gearNudgeX: 3, clusterSpeedOverlay: 'on' }, 2000);
            assert(peakFonts <= 8, 'live font count must NEVER exceed 8, got ' + peakFonts);
            assert(r._speedGpu && r._speedGpu.fontAtlasRef, '_speedGpu must track owned atlas ref');

            // Refuse _speedGpu's owned atlas ref -> _handleGpuFailure returns true and next render draws CPU speed digits!
            const atlasRef = r._speedGpu.fontAtlasRef;
            assert.strictEqual(r._handleGpuFailure(atlasRef, 'refused:asset:test'), true, '_handleGpuFailure must handle _speedGpu atlas refusal');
            assert.strictEqual(r._speedGpu, null);
            assert.strictEqual(r._speedGpuFailed, true);
            r.render(mkM3(), { enabled: true, rightWidgetMode: 'off', clusterSpeedOverlay: 'on' }, 2500);
            assert.strictEqual(r._speedGpu, null, 'must NOT rebuild _speedGpu in same connection after refusal');
            assert(r.layers.speed && r.layers.speed.visible && r.layers.speed._renderedKey.indexOf('88|') === 0, 'CPU speed layer must draw numeric digits (88) after GPU refusal');
            r.close();
        }

        // --- Joker CarPlay Apple Music stuck-cover fix ---
        {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-joker-cov-'));
            const coverPath = path.join(tmpDir, 'carplay_cover.png');
            try {
                const mkPng = (hex) => { const c = new Canvas(16, 16); c.clear(hex); return c.png(); };
                const pngA = mkPng('#1d4ed8');
                const pngB = mkPng('#16a34a');
                const pngC = mkPng('#dc2626');
                fs.writeFileSync(coverPath, pngA);

                const mt = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
                mt._hmiSub = { proxy: { getValue: () => Promise.resolve(null) } }; // HMI returns empty for CarPlay
                let mpPollMeta = [{ key: 3, value: 'Song 1' }, { key: 5, value: 'Artist 1' }, { key: 6, value: 'Album 1' }, { key: 16, value: coverPath }];
                mt._mpSubs = [{ inst: 'CarPlayMedia', sub: { proxy: { getValue: () => Promise.resolve(mpPollMeta) } } }];
                mt.feedMediaPlayerState({ playerState: 1 }, 1000, 'CarPlayMedia');
                mt.feedMediaPlayerMetadata(mpPollMeta, 1000, 'CarPlayMedia');
                await new Promise((res) => setTimeout(res, 150));
                assert(mt.cover && mt.cover.id, 'Song 1 cover must load');
                const rev1 = mt.coverRev;
                const id1 = mt.cover.id;

                // Case A: Song 2 mp_meta starts async file read while hmi_meta/hmi_prog bump _trackGen mid-read -> MUST NOT reject as stale_gen!
                fs.writeFileSync(coverPath, pngB);
                mpPollMeta = [{ key: 3, value: 'Song 2' }, { key: 5, value: 'Artist 2' }, { key: 6, value: 'Album 2' }, { key: 16, value: coverPath }];
                mt.feedMediaPlayerMetadata(mpPollMeta, 2000, 'CarPlayMedia');
                mt.feedHmiMetadata({ firstLineText: 'Song 2', secondLineText: 'Artist 2', trackId: 202 }, 2002);
                mt.feedHmiProgress({ elapsedTime: 1, totalTime: 240 }, 2004);
                await new Promise((res) => setTimeout(res, 180));
                assert(mt.cover && mt.cover.id !== id1 && mt.coverRev > rev1, 'Song 2 cover MUST update even when hmi_meta/hmi_prog bump _trackGen during file read');
                const rev2 = mt.coverRev;
                const id2 = mt.cover.id;

                // Case B: Song 3 skips while reused coverFile STILL holds Song 2's old bytes on disk; MGU overwrites file 260ms later!
                mpPollMeta = [{ key: 3, value: 'Song 3' }, { key: 5, value: 'Artist 3' }, { key: 6, value: 'Album 3' }, { key: 16, value: coverPath }];
                mt.feedMediaPlayerMetadata(mpPollMeta, 3000, 'CarPlayMedia');
                await new Promise((res) => setTimeout(res, 100));
                assert.strictEqual(mt._coverPending, true, 'reading unchanged old bytes on reused coverFile must keep _coverPending=true');
                // Now MGU overwrites coverPath with Song 3's new cover; watcher/poll must pick it up even though this.cover !== null!
                fs.writeFileSync(coverPath, pngC);
                mt._queryCoverArtNow('s1_450', '', null);
                await new Promise((res) => setTimeout(res, 180));
                assert(mt.cover && mt.cover.id !== id2 && mt.coverRev > rev2, 'Song 3 delayed overwrite on reused coverFile MUST update cover even when previous cover is still displayed');
                mt.stop();

                // Case C: Slow native C++ decode (~120ms) + mid-decode hmi_meta/hmi_prog _trackGen bump MUST NOT abort owned CarPlay coverFile as stale_gen
                const net = require('net');
                const sockPath = process.platform === 'win32'
                    ? ('\\\\.\\pipe\\cockpit-joker-c-' + process.pid + '-' + Date.now())
                    : path.join(os.tmpdir(), 'cockpit-joker-c-' + process.pid + '-' + Date.now() + '.sock');
                let onPayload = null;
                const srv = net.createServer((conn) => {
                    conn.on('error', () => {});
                    const chunks = [];
                    let total = 0;
                    let expected = 0;
                    conn.on('data', (c) => {
                        chunks.push(c); total += c.length;
                        if (!expected && total >= 16) expected = 16 + Buffer.concat(chunks, total).readUInt32LE(8);
                        if (expected && total >= expected) {
                            if (typeof onPayload === 'function') { const cb = onPayload; onPayload = null; cb(); }
                            const outSide = Buffer.concat(chunks, total).readUInt16LE(4);
                            const resp = Buffer.alloc(20 + outSide * outSide * 4);
                            resp.writeUInt32LE(0x314F5643, 0);
                            resp.writeUInt16LE(0, 4);
                            resp.writeUInt16LE(outSide, 6);
                            resp[8] = 80; resp[9] = 190; resp[10] = 240; resp[11] = 2;
                            resp.writeUInt16LE(16, 12); resp.writeUInt16LE(16, 14);
                            resp.writeUInt32LE(outSide * outSide * 4, 16);
                            for (let i = 20; i < resp.length; i += 4) { resp[i] = 80; resp[i + 1] = 190; resp[i + 2] = 240; resp[i + 3] = 255; }
                            const t = setTimeout(() => { try { conn.end(resp); } catch (e) {} }, 120);
                            t.unref();
                        }
                    });
                });
                await new Promise((resolve) => srv.listen(sockPath, resolve));
                try {
                    const mtC = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
                    mtC._coverSockPath = sockPath;
                    const pngD = mkPng('#f59e0b');
                    fs.writeFileSync(coverPath, pngD);
                    const payloadSent = new Promise((resolve) => { onPayload = resolve; });
                    mtC.feedMediaPlayerState({ playerState: 1 }, 1000, 'CarPlayMedia');
                    mtC.feedMediaPlayerMetadata([{ key: 3, value: 'Song C1' }, { key: 5, value: 'Artist C1' }, { key: 6, value: 'Album C1' }, { key: 16, value: coverPath }], 1000, 'CarPlayMedia');
                    await payloadSent;
                    // Bump _trackGen via HMI meta & prog WHILE C++ native decode is in flight!
                    mtC.feedHmiMetadata({ firstLineText: 'Song C1', secondLineText: 'Artist C1', trackId: 301 }, 1020);
                    mtC.feedHmiProgress({ elapsedTime: 0, totalTime: 210 }, 1025);
                    mtC.feedHmiProgress({ elapsedTime: 1, totalTime: 215 }, 1030);
                    await new Promise((res) => setTimeout(res, 240));
                    assert(mtC.cover && mtC.coverRev >= 1 && mtC._coverOwnerInst === 'CarPlayMedia', 'Case C: owned CarPlay coverFile must survive mid-native-decode _trackGen bumps');
                    assert.strictEqual(mtC.coverDecodeStats.staleSkipped, 0, 'Case C: native decode must NOT be aborted as staleSkipped');
                    mtC.stop();
                } finally {
                    await new Promise((resolve) => srv.close(resolve));
                }

                // Case D: Failed async decode must NOT prematurely clear _coverPending before commit succeeds
                {
                    const mtD = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
                    mtD.feedMediaPlayerState({ playerState: 1 }, 1000, 'CarPlayMedia');
                    mtD.feedMediaPlayerMetadata([{ key: 3, value: 'Song D1' }, { key: 5, value: 'Artist D1' }, { key: 18, value: pngA }], 1000, 'CarPlayMedia');
                    await new Promise((res) => setTimeout(res, 150));
                    assert(mtD.cover && mtD._coverPending === false);
                    // Corrupt PNG (valid 24-byte PNG header magic, truncated/bad body) on Song D2
                    const badPng = Buffer.concat([pngB.slice(0, 24), Buffer.from([0xde, 0xad, 0xbe, 0xef])]);
                    mtD.feedMediaPlayerMetadata([{ key: 3, value: 'Song D2' }, { key: 5, value: 'Artist D2' }, { key: 18, value: badPng }], 2000, 'CarPlayMedia');
                    await new Promise((res) => setTimeout(res, 150));
                    assert.strictEqual(mtD._coverPending, true, 'Case D: failed async decode must keep _coverPending=true for retry');
                    mtD.stop();
                }

                // Case E: Dual-phone (CarPlayMedia + ExternalDeviceBtB) simultaneous playing=true hardening
                {
                    const mtE = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
                    fs.writeFileSync(coverPath, pngA);
                    mtE.feedHmiMenu({ selectedEntryId: 1, menuEntries: [{ id: 1, iconKind: 'CARPLAY' }, { id: 2, iconKind: 'BLUETOOTH' }] });
                    const menuAt = mtE._hmiMenuAt;
                    mtE.feedMediaPlayerState({ playerState: 1 }, menuAt, 'CarPlayMedia');
                    mtE.feedMediaPlayerMetadata([{ key: 3, value: 'Song E1' }, { key: 5, value: 'Artist E1' }, { key: 16, value: coverPath }], menuAt, 'CarPlayMedia');
                    await new Promise((res) => setTimeout(res, 150));
                    assert(mtE.cover && mtE._activeMpInst === 'CarPlayMedia');
                    const revE1 = mtE.coverRev;
                    // Stale/background Android BT PLAYING heartbeat (stateAt <= _hmiMenuAt) must NOT hijack or wipe CarPlay cover
                    mtE.feedMediaPlayerState({ playerState: 1 }, menuAt - 200, 'ExternalDeviceBtB');
                    assert.strictEqual(mtE._activeMpInst, 'CarPlayMedia', 'Case E: stale BT PLAYING must not hijack active CarPlayMedia');
                    assert(mtE.cover, 'Case E: stale BT PLAYING must not wipe CarPlay cover');
                    // Subsequent CarPlay skip must still update cover cleanly
                    fs.writeFileSync(coverPath, pngB);
                    mtE.feedMediaPlayerMetadata([{ key: 3, value: 'Song E2' }, { key: 5, value: 'Artist E2' }, { key: 16, value: coverPath }], menuAt + 1000, 'CarPlayMedia');
                    await new Promise((res) => setTimeout(res, 180));
                    assert(mtE.cover && mtE.coverRev > revE1, 'Case E: CarPlay cover must update even while BT slot has stale playing=true');
                    // Fresh user switch to Android BT (now > _hmiMenuAt) MUST still take over immediately
                    mtE.feedMediaPlayerState({ playerState: 1 }, menuAt + 5000, 'ExternalDeviceBtB');
                    assert.strictEqual(mtE._activeMpInst, 'ExternalDeviceBtB', 'Case E: fresh user switch to BT (> _hmiMenuAt) must take over');
                    mtE.stop();
                }

                // Case F (T069 P2): coverFile read_err & bad_magic must settle once as incomplete (never lock empty or double-count); valid file after cooldown recovers; 4 true empty stages still lock
                {
                    const missingPath = path.join(tmpDir, 'missing_cover.png');
                    const badPath = path.join(tmpDir, 'bad_cover.png');
                    fs.writeFileSync(badPath, Buffer.from('not-an-image-at-all'));
                    const run4Stages = async (mtObj, mpMetaPayload) => {
                        mtObj._hmiSub = { proxy: { getValue: () => Promise.resolve(null) } };
                        mtObj._mpSubs = [{ inst: 'CarPlayMedia', sub: { proxy: { getValue: () => Promise.resolve(mpMetaPayload) } } }];
                        const cyc = {
                            id: 1, identKey: mtObj._computeAuthoritativeTrackIdentity('CarPlayMedia'),
                            targetInst: 'CarPlayMedia', gen: mtObj._trackGen || 0, epoch: mtObj._sourceEpoch || 0,
                            completedEmptyStages: 0, incompleteStages: 0, lastStageOutcome: '',
                            activeQueries: 0, finalFired: false, gotCover: false,
                        };
                        mtObj._refetchCycle = cyc;
                        for (let s = 1; s <= 4; s++) {
                            if (s === 4) cyc.finalFired = true;
                            mtObj._queryCoverArtNow('s' + s, '', cyc);
                            await new Promise((res) => setTimeout(res, 60));
                        }
                        return cyc;
                    };

                    // F1: 4 missing coverFile reads -> incomplete, NOT empty lock, total settled <= 4
                    const mtF1 = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
                    const metaMissing = [{ key: 3, value: 'Song F1' }, { key: 5, value: 'Artist F1' }, { key: 16, value: missingPath }];
                    mtF1.feedMediaPlayerState({ playerState: 1 }, 1000, 'CarPlayMedia');
                    mtF1.feedMediaPlayerMetadata(metaMissing, 1000, 'CarPlayMedia');
                    await new Promise((res) => setTimeout(res, 60));
                    const cycF1 = await run4Stages(mtF1, metaMissing);
                    assert.strictEqual(mtF1._emptyCoverLock, null, 'F1: 4 missing coverFile reads must NOT lock empty cover');
                    assert.strictEqual(cycF1.completedEmptyStages, 0, 'F1: missing coverFile must not count as empty');
                    assert(cycF1.completedEmptyStages + cycF1.incompleteStages <= 4, 'F1: total settled stages must be <= 4');
                    mtF1.stop();

                    // F2: 4 corrupt/bad-magic coverFile reads -> single-shot incomplete (never 8!), no empty lock, recovers after cooldown when file becomes valid
                    const mtF2 = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
                    const metaBad = [{ key: 3, value: 'Song F2' }, { key: 5, value: 'Artist F2' }, { key: 16, value: badPath }];
                    mtF2.feedMediaPlayerState({ playerState: 1 }, 1000, 'CarPlayMedia');
                    mtF2.feedMediaPlayerMetadata(metaBad, 1000, 'CarPlayMedia');
                    await new Promise((res) => setTimeout(res, 60));
                    const cycF2 = await run4Stages(mtF2, metaBad);
                    assert.strictEqual(mtF2._emptyCoverLock, null, 'F2: 4 bad-magic coverFile reads must NOT lock empty cover');
                    assert.strictEqual(cycF2.completedEmptyStages, 0, 'F2: bad-magic coverFile must not count as empty');
                    assert.strictEqual(cycF2.incompleteStages, 4, 'F2: 4 stages must settle exactly once each (got ' + cycF2.incompleteStages + ')');
                    // Simulate cooldown expiry & file becoming valid
                    if (mtF2._refetchCooldown) mtF2._refetchCooldown.untilMs = Date.now() - 1;
                    fs.writeFileSync(badPath, pngC);
                    mtF2._queryCoverArtNow('s1_450', '', null);
                    await new Promise((res) => setTimeout(res, 150));
                    assert(mtF2.cover && mtF2.coverRev >= 1, 'F2: valid coverFile after cooldown must recover cleanly');
                    mtF2.stop();

                    // F3: 4 genuinely empty stages (no coverFile, no coverBytes, HMI null) -> MUST lock empty cover
                    const mtF3 = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
                    const metaNoCov = [{ key: 3, value: 'Song F3' }, { key: 5, value: 'Artist F3' }];
                    mtF3.feedMediaPlayerState({ playerState: 1 }, 1000, 'CarPlayMedia');
                    mtF3.feedMediaPlayerMetadata(metaNoCov, 1000, 'CarPlayMedia');
                    const cycF3 = await run4Stages(mtF3, metaNoCov);
                    assert.strictEqual(cycF3.completedEmptyStages, 4, 'F3: 4 truly empty stages must count 4');
                    assert(mtF3._emptyCoverLock && mtF3._emptyCoverLock.identKey, 'F3: 4 truly empty stages must still set _emptyCoverLock');
                    mtF3.stop();
                }
            } finally {
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        }
    });

    await test('C057 / v0.10.9 M1-M5 + T071/T072 regressions: direct rect across off, hudMapZoom, yield_route demand, 61s l.cv reclaim, 1-slot GPU text, late cover stat guard & marquee throttle', async () => {
        const { OverlayRenderer, resolveWocHudPreset, normalizeHudMapZoom } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { MediaTracker } = require(path.join(APP_DIR, 'media_tracker'));
        const { migrateLaneSettings } = require(path.join(APP_DIR, 'driver_profile'));
        const { SignalHub } = require(path.join(APP_DIR, 'signals'));
        const bmwFont = require(path.join(APP_DIR, 'bmw_font'));
        const visible = require(path.join(ROOT, 'shared', 'visible'));
        const EventEmitter = require('events');

        // 1. M2/M3: hudMapZoom default 133 & 5-level normalization + OEM ACC/speed zero-overlap across standard/compact/compat/nudge extremes
        assert.strictEqual(normalizeHudMapZoom(undefined), 133);
        assert.strictEqual(normalizeHudMapZoom('100'), 100);
        assert.strictEqual(normalizeHudMapZoom('120'), 120);
        assert.strictEqual(normalizeHudMapZoom('133'), 133);
        assert.strictEqual(normalizeHudMapZoom('140'), 140);
        assert.strictEqual(normalizeHudMapZoom('150'), 150);
        assert.strictEqual(normalizeHudMapZoom('999'), 133);
        for (const sz of ['standard', 'compact']) {
            for (const compat of [false, true]) {
                for (const hx of [-40, 0, 40]) {
                    for (const hy of [-40, 0, 80]) {
                        const p = resolveWocHudPreset(sz, hx, hy, compat, '133');
                        assert.strictEqual(p.zoom, 133);
                        assert(p.x >= (compat ? 408 : 406), 'map x must stay clear of OEM ACC/speed (<=395), got ' + p.x);
                        assert(!visible.overlaps({ x: p.x, y: p.y, w: p.w, h: p.h }, visible.HUD_BMW), 'map must not overlap BMW ACC/speed');
                    }
                }
            }
        }
        // Standard left card (136,100,268,100) must clear OEM ACC (y>=202) and map (x>=408)
        assert(!visible.overlaps({ x: 136, y: 100, w: 268, h: 100 }, visible.HUD_BMW), '268x100 left card must stay strictly above ACC');

        // 2. M4: oem_nav_vision -> yield_route migration without enabling amapLaneOutput='oem', and SignalHub keeps nav=true on HUD-only yield_route
        const legacyProfile = { hudNavMode: 'oem_nav_vision', amapLaneOutput: 'cutout', hudMapZoom: 'bad' };
        assert.strictEqual(migrateLaneSettings(legacyProfile), true);
        assert.strictEqual(legacyProfile.hudNavMode, 'yield_route');
        assert.strictEqual(legacyProfile.amapLaneOutput, 'cutout', 'migration must NEVER auto-enable oem lane injection');
        assert.strictEqual(legacyProfile.hudMapZoom, '133');
        assert.strictEqual(migrateLaneSettings(legacyProfile), false, 're-migration must be idempotent');

        const hubHudOnly = new SignalHub({ log: { info() {}, warn() {}, error() {}, debug() {} } });
        const demHudOnly = hubHudOnly.syncDemand({ enabled: true, displayTarget: 'hud', hudNavMode: 'yield_route' });
        assert.strictEqual(demHudOnly.nav, true, 'yield_route on hud-only must keep navTracker active for routeActive');
        const demBothOff = hubHudOnly.syncDemand({ enabled: true, displayTarget: 'both', hudNavMode: 'yield_route', clusterLaneBar: false, clusterTurnCard: false, clusterEtaPill: false });
        assert.strictEqual(demBothOff.nav, true, 'yield_route on both with cluster nav items off must still keep navTracker active');

        // 3. M5-4: bmw_font byte budget & trimGlyphCache
        const stBefore = bmwFont.getGlyphCacheStats();
        assert.strictEqual(stBefore.maxEntries, 700);
        assert.strictEqual(stBefore.maxBytes, 2 * 1024 * 1024);
        assert.strictEqual(typeof bmwFont.trimGlyphCache(0), 'number');
        assert.strictEqual(bmwFont.getGlyphCacheStats().entries, 0);
        assert.strictEqual(bmwFont.getGlyphCacheStats().bytes, 0);

        // 4. M1 + M5-2 + M5-6 + M5-7: direct rect across off (packet-reconstructed byte equivalence), 61s l.cv reclaim + pre-textWidth restore, 1-slot singleFont GPU budget & refused fallback, corner_right zero-canvas bypass, shared 1500ms lyric throttle
        class FakeCrC057 extends EventEmitter {
            constructor() {
                super();
                this.nextRef = 1;
                this.layers = new Map();
                this.targets = 'panel hud';
                this.texts = true;
                this.blocked = false;
                this.failNextPixels = false;
                this.failNextPixelsRef = 0;
                this.pixelCalls = [];
                this.fontCalls = [];
                this.textCalls = [];
                this.dropCalls = [];
                this.fbByRef = new Map();
            }
            image(opts) {
                const ref = this.nextRef++;
                this.layers.set(ref, { kind: 'image', opts: Object.assign({}, opts), whole: false, dirty: [], pendingShow: false });
                this.fbByRef.set(ref, Buffer.alloc(opts.iw * opts.ih * 4));
                return ref;
            }
            asset(opts) {
                const ref = this.nextRef++;
                this.layers.set(ref, { kind: 'asset', opts: Object.assign({}, opts), whole: false, dirty: [], have: false });
                return ref;
            }
            effect(opts) {
                const ref = this.nextRef++;
                this.layers.set(ref, { kind: 'effect', opts: Object.assign({}, opts) });
                return ref;
            }
            bind() { return true; }
            font(opts) {
                const ref = this.nextRef++;
                const atlasRef = this.nextRef++;
                this.layers.set(ref, { kind: 'font', opts: Object.assign({}, opts, { font: atlasRef }) });
                this.fontCalls.push({ ref, opts });
                return ref;
            }
            text(opts) {
                const ref = this.nextRef++;
                this.layers.set(ref, { kind: 'text', opts: Object.assign({}, opts) });
                this.textCalls.push({ ref, opts });
                return ref;
            }
            setText(ref, txt) {
                const l = this.layers.get(ref);
                if (l) l.opts.text = txt;
                return true;
            }
            uniform() { return true; }
            set(ref, opts) {
                const l = this.layers.get(ref);
                if (l) Object.assign(l.opts, opts);
                return true;
            }
            pixels(ref, rects, buf) {
                if (this.failNextPixels && (!this.failNextPixelsRef || this.failNextPixelsRef === ref)) {
                    this.failNextPixels = false;
                    this.failNextPixelsRef = 0;
                    return false;
                }
                this.pixelCalls.push({ ref, rects, len: buf ? buf.length : 0 });
                const l = this.layers.get(ref);
                if (l && l.kind === 'asset') l.have = true;
                const fb = this.fbByRef.get(ref);
                if (fb && l && l.kind === 'image' && buf) {
                    const stride = l.opts.iw * 4;
                    if (!rects) {
                        buf.copy(fb);
                    } else {
                        let pos = 0;
                        for (let i = 0; i < rects.length; i++) {
                            const rc = rects[i];
                            const rowB = rc.w * 4;
                            for (let y = 0; y < rc.h; y++) {
                                buf.copy(fb, (rc.y + y) * stride + rc.x * 4, pos, pos + rowB);
                                pos += rowB;
                            }
                        }
                    }
                }
                return true;
            }
            drop(ref) {
                this.dropCalls.push(ref);
                this.layers.delete(ref);
                this.fbByRef.delete(ref);
                return true;
            }
            connect() {}
            host() {}
            unhost() {}
            close() {}
        }

        const fakeCr = new FakeCrC057();
        const r = new OverlayRenderer({
            ClusterRender: function () { return fakeCr; },
            allowPanel: true,
            log: { info() {}, warn() {}, error() {}, debug() {} },
        });
        r.connect();
        fakeCr.emit('ready');

        const mkModel = (bcStep, title, elapsedSec, trackGen) => ({
            telemetry: {
                speedKmh: 60, stage: 'D', gear: 4, driveMode: 'comfort',
                soc12: 72, oilTempC: 90, coolantTempC: 90,
                tpms: { FL: { pressureBar: 2.4, tempC: 30 }, FR: { pressureBar: 2.4, tempC: 30 }, RL: { pressureBar: 2.6, tempC: 30 }, RR: { pressureBar: 2.6, tempC: 30 } },
                media: {
                    active: true, everActive: true, playing: true, source: 'CarPlay',
                    title: title || 'Short Title', artist: 'Artist A', album: '',
                    elapsedSec: typeof elapsedSec === 'number' ? elapsedSec : 30,
                    totalSec: 200, remainSec: 200 - (typeof elapsedSec === 'number' ? elapsedSec : 30),
                    frac: (typeof elapsedSec === 'number' ? elapsedSec : 30) / 200,
                    cover: null, coverRev: 1, trackSinceMs: 1000, titleSinceMs: 1000,
                    trackBoundaryKey: (trackGen || 1) + '|CarPlay|CarPlayMedia|Artist A||200',
                    bcStep,
                },
            },
            profile: { vehicleType: 'ice', isEv: false, isIce: true, mode: 'ice' },
            efficiency: { fuelLPer100km: 7.2, fuelBarLPer100km: 7.2, isDfco: false },
            units: { system: 'metric', speedUnit: 'kmh', distUnit: 'km', tempUnit: 'C', pressUnit: 'bar', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km' },
        });
        const baseS = { enabled: true, displayTarget: 'both', widgetMedia: true, widgetTrip: true, widgetTpms: true, mediaBackdrop: false, cornerRightDisplay: 'soc12', bcDefaultPage: 'tpms' };

        // 4a. corner_right GPU zero-canvas bypass + 1-slot font counting
        r.render(mkModel(0, 'Short Title', 30, 1), baseS, 10000);
        assert.strictEqual(r.layers.corner_right, undefined, 'corner_right must bypass CPU canvas allocation when GPU singleFont succeeds');
        assert(r._gpuTexts.corner_right_val && r._gpuTexts.corner_right_val.visible, 'corner_right_val GPU text must be active');
        assert(r._gpuTexts.corner_right_tag && r._gpuTexts.corner_right_tag.visible, 'corner_right_tag GPU text must be active');
        assert(r._activeGpuFontCount() <= 8, 'active GPU font slots must respect <=8 ceiling, got ' + r._activeGpuFontCount());

        // 4b. tpms -> off -> media (no backdrop): rw_media framebuffer must be byte-for-byte identical to canvas!
        r.render(mkModel(1, 'Short Title', 30, 1), baseS, 10500); // off
        assert.strictEqual(r._rwDeliveredPage, 'off');
        fakeCr.pixelCalls.length = 0;
        r.render(mkModel(2, 'Short Title', 30, 1), baseS, 11000); // media (no backdrop)
        const rwRef = r.layers.rw_media.ref;
        const rwFb = fakeCr.fbByRef.get(rwRef);
        const rwCvBuf = Buffer.from(r.layers.rw_media.cv.d.buffer, r.layers.rw_media.cv.d.byteOffset, r.layers.rw_media.cv.d.length);
        assert.ok(rwFb.equals(rwCvBuf), 'tpms -> off -> media reconstructed framebuffer must equal canvas byte-for-byte (zero stale pixels!)');
        assert(r._gpuTexts.media_remain && r._gpuTexts.media_remain.visible, 'media_remain GPU text must be active when playing');

        // 4c. Playing remain-time 1 Hz ticks with GPU media_remain must produce 0 right_widget pixel uploads!
        fakeCr.pixelCalls.length = 0;
        r.render(mkModel(2, 'Short Title', 31, 1), baseS, 12000);
        r.render(mkModel(2, 'Short Title', 32, 1), baseS, 13000);
        assert.strictEqual(fakeCr.pixelCalls.filter((c) => c.ref === rwRef).length, 0, '1 Hz remain-time ticks with GPU media_remain must send 0 right_widget pixel uploads');

        // 4d. refused on media_remain GPU text falls back cleanly to CPU on next render
        const remRef = r._gpuTexts.media_remain.textRef;
        fakeCr.emit('refused', 'set', remRef, 'no_slot');
        assert.strictEqual(r._gpuTextFailedSlots.media_remain, true);
        r.render(mkModel(2, 'Short Title', 33, 1), baseS, 14000);
        assert(fakeCr.pixelCalls.filter((c) => c.ref === rwRef).length >= 1, 'refused media_remain must fall back to CPU upload');

        // 4e. Shared 1500ms lyric throttle across render + renderMediaFast + immediate flush on real track change
        const longA = 'Very Long Lyric Line Number One That Exceeds Card Width Easily 111';
        const longB = 'Very Long Lyric Line Number Two That Exceeds Card Width Easily 222';
        const longC = 'Brand New Song Title After Real Track Change Exceeds Card Width 333';
        r.render(mkModel(2, longA, 34, 2), baseS, 20000);
        const uploadsAtA = r.marqueeStats.texUploads;
        r.renderMediaFast(mkModel(2, longB, 34.4, 2).telemetry.media, baseS, 20400);
        assert.strictEqual(r.marqueeStats.texUploads, uploadsAtA, 'same-track lyric update within 1500ms must be throttled');
        r.renderMediaFast(mkModel(2, longC, 1, 3).telemetry.media, baseS, 20600);
        assert(r._mediaTitleThrottle.dispTitle === longC, 'real track boundary change must bypass 1500ms lyric throttle immediately');

        // 4f. C058-R1: rw_media preserves prevBuf & shared cv across hidden periods for 0 B visible_flip,
        // while deferred marquee handoff still works cleanly on off -> media with a new scrolling title!
        r.render(mkModel(1, longC, 2, 3), baseS, 21000); // off
        r.layers.rw_media._hiddenSinceMs = 21000;
        r._lastPrevBufReclaimAt = 0;
        r._reclaimHiddenPrevBufs(52000); // +31s
        assert.ok(r.layers.rw_media.prevBuf, 'rw_media keeps prevBuf across hidden periods for hot visible_flip');
        assert.ok(r.layers.rw_media.cv, 'rw_media keeps shared cv');
        r._lastPrevBufReclaimAt = 0;
        r._reclaimHiddenPrevBufs(82000); // +61s
        assert.ok(r.layers.rw_media.cv, 'rw_media keeps shared cv at 61s');
        // Reshowing media with a NEW scrolling title: frame 1 defers GPU marquee (static title drawn);
        // frame 2 clears static title background and reveals GPU marquee!
        const longD = 'New Scrolling Track After Reclaim Exceeding Card Width Easily 444';
        r.render(mkModel(2, longD, 3, 4), baseS, 83000);
        assert.ok(r.layers.rw_media.cv, 'off -> media must have valid l.cv before measuring textWidth');
        assert.strictEqual(r._rwDeliveredPage, 'media');
        assert.ok(r._marqueeDeferred, 'off -> media with new scrolling title must defer GPU marquee on frame 1');
        assert.strictEqual(r._marqueeGpu && r._marqueeGpu.visible, false, 'GPU marquee must stay hidden on frame 1');
        // Frame 2: main layer drained & unblocked -> clears static title & uploads/reveals GPU marquee
        const texBeforeReveal = r.marqueeStats.texUploads;
        r.render(mkModel(2, longD, 3.2, 4), baseS, 83200);
        assert.strictEqual(r._marqueeDeferred, null, 'frame 2 must settle deferred marquee handoff');
        assert(r.marqueeStats.texUploads > texBeforeReveal, 'frame 2 must upload marquee texture');
        assert.strictEqual(r._marqueeGpu && r._marqueeGpu.visible, true, 'frame 2 must reveal GPU marquee');
        // Failed cr.pixels on marquee asset must NOT advance titleTexKey or reveal stale texture
        const prevTexKey = r._marqueeGpu.titleTexKey;
        const prevTexUps = r.marqueeStats.texUploads;
        fakeCr.failNextPixels = true;
        const okFail = r._syncMarqueeGpu({ x: 1260, y: 370, w: 400, h: 56 }, { text: 'Brand New Fail Title Exceeding Width 999999999999999999', size: 32, textW: 800, overflow: 400, offsetPx: 0, scrolling: true }, 'en|32|FailTitle', r.layers.rw_media);
        assert.strictEqual(okFail, false, 'failed cr.pixels on marquee asset must return false');
        assert.strictEqual(r._marqueeGpu.titleTexKey, prevTexKey, 'failed cr.pixels must NOT advance titleTexKey');
        assert.strictEqual(r.marqueeStats.texUploads, prevTexUps, 'failed cr.pixels must NOT increment texUploads');
        assert.strictEqual(r._marqueeGpu.visible, false, 'failed cr.pixels must keep marquee hidden');

        // 4g. T073 P1-2: Marquee retry after asset pixels=false MUST clear static title base in BOTH render() and renderMediaFast()!
        const alphaDiff = (a, b) => {
            let diff = 0;
            for (let i = 3; i < a.length; i += 4) if (a[i] !== b[i]) diff++;
            return diff;
        };
        const longRetry1 = 'Retry Track One After Marquee Refusal Exceeding Card Width 555';
        const longRetry2 = 'Retry Track Two Fast Path After Marquee Refusal Exceeding Width 666';
        // Path A: render() marquee refusal -> fallback static -> next render() retry -> must equal clean title-free base
        r.render(mkModel(1, longRetry1, 1, 5), baseS, 84000); // off
        r.render(mkModel(2, longRetry1, 1.1, 5), baseS, 84100); // frame 1 deferred (static)
        assert.ok(r._marqueeDeferred, 'frame 1 deferred');
        fakeCr.failNextPixels = true;
        fakeCr.failNextPixelsRef = r._marqueeGpu.assetRef;
        r.render(mkModel(2, longRetry1, 1.3, 5), baseS, 84300); // marquee asset pixels fails -> static fallback drawn
        assert.strictEqual(r._marqueeGpu.visible, false, 'marquee must stay hidden after asset pixels failure');
        const fbAfterFailRender = Buffer.from(fakeCr.fbByRef.get(rwRef));
        r.render(mkModel(2, longRetry1, 1.5, 5), baseS, 84500); // retry succeeds -> MUST repaint clean base without static title!
        assert.strictEqual(r._marqueeGpu.visible, true, 'marquee must reveal on retry in render()');
        const fbAfterRetryRender = Buffer.from(fakeCr.fbByRef.get(rwRef));
        assert(alphaDiff(fbAfterFailRender, fbAfterRetryRender) > 100, 'render() retry MUST clear static fallback title from right_widget base');

        // Path B: renderMediaFast() marquee refusal -> fallback static -> next renderMediaFast() retry -> must clear static title
        fakeCr.failNextPixels = true;
        fakeCr.failNextPixelsRef = r._marqueeGpu.assetRef;
        r.renderMediaFast(mkModel(2, longRetry2, 2.0, 6).telemetry.media, baseS, 85000);
        assert.strictEqual(r._marqueeGpu.visible, false, 'renderMediaFast marquee must stay hidden on asset failure');
        const fbAfterFailFast = Buffer.from(fakeCr.fbByRef.get(rwRef));
        r.renderMediaFast(mkModel(2, longRetry2, 2.2, 6).telemetry.media, baseS, 85200);
        assert.strictEqual(r._marqueeGpu.visible, true, 'renderMediaFast marquee must reveal on retry');
        const fbAfterRetryFast = Buffer.from(fakeCr.fbByRef.get(rwRef));
        assert(alphaDiff(fbAfterFailFast, fbAfterRetryFast) > 100, 'renderMediaFast() retry MUST clear static fallback title from right_widget base');

        // 4h. T073 P1-2: off -> media with rw_media pixels=false MUST keep media_remain & media_prog hidden, then recover!
        r.render(mkModel(1, 'Short', 10, 7), baseS, 86000); // off
        fakeCr.failNextPixels = true;
        fakeCr.failNextPixelsRef = rwRef;
        r.render(mkModel(2, 'Short', 11, 7), baseS, 86200); // rw_media rejected
        assert.strictEqual(r._rwDeliveredPage, 'off', 'rejected off->media must keep delivered=off');
        assert.strictEqual(r.layers.rw_media.visible, false, 'rejected rw_media must stay hidden');
        const remainSlotAfterRefuse = r._gpuTextSlots && r._gpuTextSlots.media_remain;
        assert.strictEqual(Boolean(remainSlotAfterRefuse && remainSlotAfterRefuse.visible), false, 'rejected rw_media must NOT show orphan media_remain');
        assert.strictEqual(Boolean(r._mediaProgGpu && r._mediaProgGpu.visible), false, 'rejected rw_media must NOT show orphan media_prog');
        // Next frame succeeds -> rw_media and media_remain recover cleanly
        r.render(mkModel(2, 'Short', 12, 7), baseS, 86400);
        assert.strictEqual(r._rwDeliveredPage, 'media');
        assert.strictEqual(r.layers.rw_media.visible, true);

        // 4i. T073: renderMediaFast toggling mediaBackdrop off -> on then switching to trip MUST hide rw_backdrop & leave 0 alpha ghost residual!
        const bdOffS = Object.assign({}, baseS, { mediaBackdrop: false });
        const bdOnS = Object.assign({}, baseS, { mediaBackdrop: true });
        r.render(mkModel(2, 'Short', 13, 7), bdOffS, 87000);
        r.renderMediaFast(mkModel(2, 'Short', 14, 7).telemetry.media, bdOnS, 87200);
        assert.strictEqual(r.layers.rw_backdrop.visible, true, 'renderMediaFast backdrop toggle on must show rw_backdrop');
        r.render(mkModel(3, 'Short', 15, 7), bdOnS, 87400); // trip
        assert.strictEqual(r.layers.rw_backdrop.visible, false, 'switching to trip must hide rw_backdrop');
        assert.strictEqual(r.layers.rw_media.visible, false, 'switching to trip must hide rw_media');
        assert.strictEqual(r.layers.rw_trip.visible, true, 'switching to trip must show rw_trip');
        const fbTripAfterBd = fakeCr.fbByRef.get(r.layers.rw_trip.ref);
        const cvTripAfterBd = Buffer.from(r.layers.rw_trip.cv.d.buffer, r.layers.rw_trip.cv.d.byteOffset, r.layers.rw_trip.cv.d.length);
        assert.strictEqual(alphaDiff(fbTripAfterBd, cvTripAfterBd), 0, 'renderMediaFast backdrop toggle + trip switch must have 0 alpha ghost residual');

        // 4j. T073 Diag: rwHistory records backdrop & viaDrain
        const rwHist = r.lastSummary && r.lastSummary.rwDiag && r.lastSummary.rwDiag.history;
        assert(Array.isArray(rwHist) && rwHist.length > 0 && typeof rwHist[rwHist.length - 1].backdrop === 'boolean' && typeof rwHist[rwHist.length - 1].viaDrain === 'boolean', 'rwHistory must include backdrop and viaDrain booleans');
        r.close();

        // 5. M5-5 + T073 P1-1: Late-arrival cover overwrite (>7.1s) BOTH when overwritten before 1st check AND when 1st check still reads old image!
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-c057-'));
        try {
            const zlibC057 = require('zlib');
            const makeTinyPngC057 = (r, g, b) => {
                const crcTbl = new Uint32Array(256);
                for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); crcTbl[n] = c >>> 0; }
                const crc32 = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = crcTbl[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
                const chunk = (type, data) => {
                    const b = Buffer.alloc(12 + data.length);
                    b.writeUInt32BE(data.length, 0); b.write(type, 4, 4, 'ascii'); data.copy(b, 8);
                    b.writeUInt32BE(crc32(b.slice(4, 8 + data.length)), 8 + data.length);
                    return b;
                };
                const ihdr = Buffer.alloc(13);
                ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 2;
                const raw = Buffer.from([0, r, g, b, r, g, b, 0, r, g, b, r, g, b]);
                return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlibC057.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
            };
            const covPath = path.join(tmpDir, 'carplay_cover.png');
            const pngRed = makeTinyPngC057(220, 20, 20);
            const pngGreen = makeTinyPngC057(20, 220, 40);
            fs.writeFileSync(covPath, pngRed);

            const mt = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
            mt.feedMediaPlayerState({ playerState: 1 }, 1000, 'CarPlayMedia');
            mt.feedMediaPlayerMetadata([{ key: 3, value: 'Track 1' }, { key: 5, value: 'Same Artist' }, { key: 7, value: 'Album 1' }, { key: 16, value: covPath }], 1000, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 120));
            assert.strictEqual(mt.coverRev, 1, 'initial red cover must load (rev=1)');

            // Round 2 (harder T073 case): first guard check still reads old red PNG -> guard MUST stay armed -> later overwrite to green MUST update to rev=2!
            mt.feedMediaPlayerMetadata([{ key: 3, value: 'Track 2' }, { key: 5, value: 'Same Artist' }, { key: 7, value: 'Album 2' }, { key: 16, value: covPath }], 2000, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 80));
            mt._lastTrackChangeAt = Date.now() - 7200;
            mt.feedMediaPlayerMetadata([{ key: 3, value: 'Track 2 Lyric 1' }, { key: 5, value: 'Same Artist' }, { key: 7, value: 'Album 2' }, { key: 16, value: covPath }], 9200, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 80));
            assert.strictEqual(mt._coverPending, false, 'after >=7s unchanged_stale, intensive _coverPending must stop');
            assert.ok(mt._staleCoverGuard, 'late-arrival stat guard must be armed');
            // 1st guard check at +1.2s while file is STILL old red PNG
            mt.feedMediaPlayerMetadata([{ key: 3, value: 'Track 2 Lyric 2' }, { key: 5, value: 'Same Artist' }, { key: 7, value: 'Album 2' }, { key: 16, value: covPath }], mt._staleCoverGuard.armedAt + 1200, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 120));
            assert.strictEqual(mt.coverRev, 1, 'old red PNG on 1st guard check must keep rev=1');
            assert.ok(mt._staleCoverGuard, '1st guard check hitting still-old image MUST keep _staleCoverGuard armed!');
            // Now overwrite file with green PNG and check +3.2s later (no manual baseStat tampering!)
            fs.writeFileSync(covPath, pngGreen);
            mt.feedMediaPlayerMetadata([{ key: 3, value: 'Track 2 Lyric 3' }, { key: 5, value: 'Same Artist' }, { key: 7, value: 'Album 2' }, { key: 16, value: covPath }], mt._staleCoverGuard.lastStatAt + 3200, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 150));
            assert.strictEqual(mt.coverRev, 2, 'subsequent overwrite after stale 1st guard check MUST update cover to rev=2');
            assert.strictEqual(mt._staleCoverGuard, null, 'stat guard must clear after genuinely new cover commits');
            // Sleep cancels any active guard
            mt._enterStaleCoverGuard('CarPlayMedia', Date.now(), covPath);
            assert.ok(mt._staleCoverGuard, 'guard armed before sleep');
            mt.onVehicleSleep();
            assert.strictEqual(mt._staleCoverGuard, null, 'onVehicleSleep must cancel stale cover guard and timer');
            mt.stop();
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }

        // 6. T073 P2-1: BC primary-channel suppression (669/888/1200/1300/1706ms), secondary-only primary confirmation, real double-click, HBA, long press, silent takeover & raw downAt/upAt
        for (const delayMs of [669, 888, 1200, 1300, 1706]) {
            const mtBc = new MediaTracker();
            mtBc.feedStalk({ operationColumnStalks: 0 }, 1000, 'isc');
            mtBc.feedStalk({ operationColumnStalks: 16 }, 1000, 'isc_complete');
            mtBc.feedStalk({ operationColumnStalks: 64 }, 1100, 'isc');
            assert.strictEqual(mtBc.feedStalk({ operationColumnStalks: 0 }, 1200, 'isc'), true, 'primary isc click accepted');
            mtBc.feedStalk({ operationColumnStalks: 80 }, 1100 + delayMs, 'isc_complete');
            assert.strictEqual(mtBc.feedStalk({ operationColumnStalks: 16 }, 1200 + delayMs, 'isc_complete'), false, 'secondary replica at +' + delayMs + 'ms must be suppressed while primary is active');
            assert.strictEqual(mtBc.bcStep, 1, 'bcStep must stay 1 for delay ' + delayMs);
        }
        // Only secondary (isc_complete) clicks while isc only sent rest -> isc_complete becomes primary & updates _bcPrimaryClickAt
        const mtSecOnly = new MediaTracker();
        mtSecOnly.feedStalk({ operationColumnStalks: 0 }, 1000, 'isc');
        mtSecOnly.feedStalk({ operationColumnStalks: 16 }, 1000, 'isc_complete');
        mtSecOnly.feedStalk({ operationColumnStalks: 80 }, 1100, 'isc_complete');
        assert.strictEqual(mtSecOnly.feedStalk({ operationColumnStalks: 16 }, 1200, 'isc_complete'), true, 'secondary-only click accepted');
        assert.strictEqual(mtSecOnly._bcPrimaryChannel, 'isc_complete', 'secondary-only real BC edge must confirm as primary');
        assert.strictEqual(mtSecOnly._bcPrimaryClickAt, 1200, '_bcPrimaryClickAt must update on confirmed primary');
        // Real rapid double-click on same primary (>=160ms) accepted
        mtSecOnly.feedStalk({ operationColumnStalks: 80 }, 1350, 'isc_complete');
        assert.strictEqual(mtSecOnly.feedStalk({ operationColumnStalks: 16 }, 1450, 'isc_complete'), true, 'real rapid double-click on same primary accepted');
        // HBA and long press (>1200ms) ignored
        mtSecOnly.feedStalk({ operationColumnStalks: 80, statusPushButtonMainBeamAssistant: 'PRESSED' }, 2000, 'isc_complete');
        assert.strictEqual(mtSecOnly.feedStalk({ operationColumnStalks: 16 }, 2080, 'isc_complete'), false, 'HBA press must be ignored');
        mtSecOnly.feedStalk({ operationColumnStalks: 80 }, 3000, 'isc_complete');
        assert.strictEqual(mtSecOnly.feedStalk({ operationColumnStalks: 16 }, 4400, 'isc_complete'), false, 'long press >1200ms must be ignored');
        // Silent primary >10s -> backup takes over and re-baselines cleanly
        assert.strictEqual(mtSecOnly.feedStalk({ operationColumnStalks: 64 }, 16000, 'isc'), false, 'silent primary takeover re-baselines');
        assert.strictEqual(mtSecOnly._bcPrimaryChannel, 'isc', 'isc promoted after primary silent >10s');
        assert.strictEqual(mtSecOnly.feedStalk({ operationColumnStalks: 0 }, 16100, 'isc'), true, 'release after takeover press fires cleanly');
        const diagRing = mtSecOnly.getBcDiag();
        assert(diagRing.some((e) => e.accepted && e.downAt > 0 && e.upAt >= e.downAt && e.heldMs >= 0), 'bcDiag must record raw downAt, upAt, heldMs');

        // 7. T074 P1: 8 font slots full OR font/text refused MUST settle to 0 repaints & 0 uploads on static frames, partial on countdown, and recover when freed/resized/reconnected
        const fakeCrF = new FakeCrC057();
        const rF = new OverlayRenderer({
            ClusterRender: function () { return fakeCrF; },
            allowPanel: true,
            log: { info() {}, warn() {}, error() {}, debug() {} },
        });
        rF.connect();
        fakeCrF.emit('ready');
        const fullSlotS = Object.assign({}, baseS, {
            mediaBackdrop: false,
            belowSpeedLine1: 'odometer',
            gearDisplay: 'next_to_d',
            cornerRightDisplay: 'soc12',
            clusterSpeedOverlay: 'on',
        });
        const fullSlotM = (bcStep, elapsedSec) => {
            const m = mkModel(bcStep, 'Song', elapsedSec, 1);
            m.telemetry.speedKmh = 60;
            m.telemetry.gear = 4;
            m.telemetry.stage = 'D';
            m.telemetry.odoKm = 54321;
            m.telemetry.soc12 = 72;
            return m;
        };
        rF.render(fullSlotM(0, 3), fullSlotS, 1000); // tpms
        rF.render(fullSlotM(2, 3), fullSlotS, 1200); // media (8 font slots full -> media_remain must fall back cleanly to CPU)
        assert.strictEqual(rF._activeGpuFontCount(), 8, '8 GPU font slots must be full');
        const rwRefF = rF.layers.rw_media.ref;
        let paintCalls = 0;
        const origPaintMedia = rF._paintRightMedia.bind(rF);
        rF._paintRightMedia = function () { paintCalls++; return origPaintMedia.apply(this, arguments); };
        fakeCrF.pixelCalls = [];
        for (let k = 0; k < 20; k++) {
            rF.render(fullSlotM(2, 3), fullSlotS, 1400 + k * 250);
            rF.renderMediaFast(fullSlotM(2, 3).telemetry.media, fullSlotS, 1500 + k * 250);
        }
        assert.strictEqual(paintCalls, 0, '8 font slots full: 20 static render+fast frames must do 0 _paintRightMedia');
        assert.strictEqual(fakeCrF.pixelCalls.filter((c) => c.ref === rwRefF).length, 0, '8 font slots full: 20 static frames must do 0 right_widget uploads');
        // Countdown tick while 8 slots full -> partial update only (0 full _paintRightMedia!)
        rF.render(fullSlotM(2, 4), fullSlotS, 7000);
        assert.strictEqual(paintCalls, 0, 'countdown tick on CPU fallback must use partial upload, 0 full _paintRightMedia');
        const tickBytes = fakeCrF.pixelCalls.filter((c) => c.ref === rwRefF).reduce((s, c) => s + c.len, 0);
        assert(tickBytes > 0 && tickBytes < 16000, 'countdown partial upload must be small (<16KB), got ' + tickBytes);
        // Free font slots (disable gear & belowSpeedLine1) -> frame 1 hides them, frame 2 reclaims fonts & recovers media_remain to GPU!
        const freedS = Object.assign({}, fullSlotS, { gearDisplay: 'off', belowSpeedLine1: 'off' });
        rF.render(fullSlotM(2, 5), freedS, 8000);
        rF.render(fullSlotM(2, 5), freedS, 8100);
        assert.ok(rF._gpuTexts && rF._gpuTexts.media_remain && rF._gpuTexts.media_remain.visible, 'freeing font slots must recover media_remain to GPU');
        // Font ref refused -> settles to 0 static repaints/uploads; size change (mediaShowAlbum=true -> 20px) recovers to GPU!
        const remFontKey = rF._gpuTexts.media_remain.fontKey;
        const remFontRef = rF._gpuFonts[remFontKey].fontRef;
        fakeCrF.emit('refused', 'font', remFontRef, 'limit');
        rF.render(fullSlotM(2, 5), freedS, 8200); // settle fallback
        paintCalls = 0;
        fakeCrF.pixelCalls = [];
        for (let k = 0; k < 20; k++) {
            rF.render(fullSlotM(2, 5), freedS, 8400 + k * 250);
            rF.renderMediaFast(fullSlotM(2, 5).telemetry.media, freedS, 8500 + k * 250);
        }
        assert.strictEqual(paintCalls, 0, 'font refused: 20 static render+fast frames must do 0 _paintRightMedia');
        assert.strictEqual(fakeCrF.pixelCalls.filter((c) => c.ref === rwRefF).length, 0, 'font refused: 20 static frames must do 0 right_widget uploads');
        const albS = Object.assign({}, freedS, { mediaShowAlbum: true });
        const albM = fullSlotM(2, 6);
        albM.telemetry.media.album = 'Album A';
        rF.render(albM, albS, 14000);
        assert.ok(rF._gpuTexts && rF._gpuTexts.media_remain && rF._gpuTexts.media_remain.visible, 'font size change (21->20) must recover media_remain to GPU');
        rF.close();

        // 8. T074 P2: Sleep epoch invalidates in-flight MP query + wake-up bounded same-track recheck catches overwrite during sleep
        const tmpDirSlp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-t074-slp-'));
        try {
            const zlibSlp = require('zlib');
            const mkPngSlp = (r, g, b) => {
                const crcTbl = new Uint32Array(256);
                for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); crcTbl[n] = c >>> 0; }
                const crc32 = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = crcTbl[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
                const chunk = (type, data) => {
                    const b = Buffer.alloc(12 + data.length);
                    b.writeUInt32BE(data.length, 0); b.write(type, 4, 4, 'ascii'); data.copy(b, 8);
                    b.writeUInt32BE(crc32(b.slice(4, 8 + data.length)), 8 + data.length);
                    return b;
                };
                const ihdr = Buffer.alloc(13);
                ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 2;
                const raw = Buffer.from([0, r, g, b, r, g, b, 0, r, g, b, r, g, b]);
                return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlibSlp.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
            };
            const covPathS = path.join(tmpDirSlp, 'sleep_cover.png');
            fs.writeFileSync(covPathS, mkPngSlp(220, 20, 20));
            const mtS = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
            let heldResolve = null;
            mtS._mpSubs = [{ inst: 'CarPlayMedia', sub: { proxy: { getValue: () => new Promise((res) => { heldResolve = res; }) } } }];
            mtS.feedMediaPlayerState({ playerState: 1 }, 1000, 'CarPlayMedia');
            mtS.feedMediaPlayerMetadata([{ key: 3, value: 'Track 1' }, { key: 5, value: 'Artist' }, { key: 7, value: 'Alb 1' }, { key: 16, value: covPathS }], 1000, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 120));
            assert.strictEqual(mtS.coverRev, 1);
            // Track 2 -> triggers in-flight MP query
            mtS.feedMediaPlayerMetadata([{ key: 3, value: 'Track 2' }, { key: 5, value: 'Artist' }, { key: 7, value: 'Alb 2' }, { key: 16, value: covPathS }], 2000, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 60));
            mtS._queryCoverArtNow('s4_5000', null, null);
            assert.ok(typeof heldResolve === 'function', 'MP query must be in-flight');
            const seqBeforeSleep = mtS._coverFileSeq;
            mtS.setVehicleSleeping(true);
            mtS.setVehicleSleeping(true); // repeat tick is a no-op
            heldResolve([{ key: 3, value: 'Track 2' }, { key: 5, value: 'Artist' }, { key: 7, value: 'Alb 2' }, { key: 16, value: covPathS }]);
            await new Promise((res) => setTimeout(res, 80));
            assert.strictEqual(mtS._coverFileSeq, seqBeforeSleep + 1, 'late MP resolve after sleep must NOT trigger extra _loadCoverFile');
            assert.strictEqual(mtS._staleCoverGuard, null, 'late MP resolve after sleep must NOT re-arm guard');
            assert.ok(mtS._sleepResumeGuard, 'sleep must snapshot interrupted same-track guard intent');
            // Overwrite file during sleep -> wake up -> same-track lyric push MUST catch green cover (rev=2)!
            fs.writeFileSync(covPathS, mkPngSlp(20, 220, 40));
            mtS.setVehicleSleeping(false);
            assert.ok(mtS._staleCoverGuard, 'wake-up must arm bounded recheck guard for interrupted same track');
            mtS.feedMediaPlayerMetadata([{ key: 3, value: 'Track 2 Lyric' }, { key: 5, value: 'Artist' }, { key: 7, value: 'Alb 2' }, { key: 16, value: covPathS }], Date.now() + 100, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 150));
            assert.strictEqual(mtS.coverRev, 2, 'wake-up bounded recheck must update cover overwritten during sleep');
            mtS.stop();

            // 8b. T075 P2-1: Early sleep while _coverPending -> wake-up hands off cleanly (no per-lyric read storm, no 8-check overwrite across >7s!)
            fs.writeFileSync(covPathS, mkPngSlp(220, 20, 20));
            const mtEarly = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
            mtEarly.feedMediaPlayerState({ playerState: 1 }, 1000, 'CarPlayMedia');
            mtEarly.feedMediaPlayerMetadata([{ key: 3, value: 'T1' }, { key: 5, value: 'Art' }, { key: 7, value: 'A1' }, { key: 16, value: covPathS }], 1000, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 120));
            assert.strictEqual(mtEarly.coverRev, 1);
            // Track 2 change -> sleep immediately while _coverPending is still true & simulate >7s elapsed
            mtEarly.feedMediaPlayerMetadata([{ key: 3, value: 'T2' }, { key: 5, value: 'Art' }, { key: 7, value: 'A2' }, { key: 16, value: covPathS }], 2000, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 60));
            assert.strictEqual(mtEarly._coverPending, true);
            mtEarly.setVehicleSleeping(true);
            mtEarly._lastTrackChangeAt = Date.now() - 8000;
            mtEarly.setVehicleSleeping(false);
            assert.strictEqual(mtEarly._coverPending, false, 'wake-up handoff must clear _coverPending');
            assert.strictEqual(mtEarly._prevCoverIdBeforeTrackChange, '', 'wake-up handoff must clear _prevCoverIdBeforeTrackChange');
            assert.ok(mtEarly._staleCoverGuard && mtEarly._staleCoverGuard.maxChecks === 3, 'wake-up guard must keep maxChecks=3');
            const fseqWake = mtEarly._coverFileSeq;
            const tWake = Date.now();
            for (let li = 0; li < 8; li++) {
                mtEarly.feedMediaPlayerMetadata([{ key: 3, value: 'T2 Lyric ' + li }, { key: 5, value: 'Art' }, { key: 7, value: 'A2' }, { key: 16, value: covPathS }], tWake + li * 250, 'CarPlayMedia');
                await new Promise((res) => setTimeout(res, 30));
            }
            assert(mtEarly._coverFileSeq - fseqWake <= 1, '8 rapid lyrics after early-sleep wake must do at most 1 bounded read, got ' + (mtEarly._coverFileSeq - fseqWake));
            assert.ok(mtEarly._staleCoverGuard && mtEarly._staleCoverGuard.maxChecks === 3 && mtEarly._staleCoverGuard.checksDone === 1, 'cross-7s first stale check must preserve maxChecks=3 & checksDone=1');
            // Subsequent overwrite after 3.2s updates cleanly to rev=2
            fs.writeFileSync(covPathS, mkPngSlp(20, 220, 40));
            mtEarly.feedMediaPlayerMetadata([{ key: 3, value: 'T2 Lyric 9' }, { key: 5, value: 'Art' }, { key: 7, value: 'A2' }, { key: 16, value: covPathS }], mtEarly._staleCoverGuard.lastStatAt + 3200, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 150));
            assert.strictEqual(mtEarly.coverRev, 2, 'subsequent overwrite after stale wake check must update to rev=2');
            assert.strictEqual(mtEarly._staleCoverGuard, null);
            mtEarly.stop();

            // 8c. T075 P2-2a: refresh() cross-sleep late MP reply MUST NOT overwrite newer Track C
            const mtRef = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
            let heldRefreshMp = null;
            mtRef._mpSubs = [{
                inst: 'CarPlayMedia',
                sub: {
                    proxy: {
                        getValue: (k) => (k === 'currentItemMetadata'
                            ? new Promise((res) => { heldRefreshMp = res; })
                            : Promise.resolve(null)),
                    },
                },
            }];
            mtRef.feedMediaPlayerState({ playerState: 1 }, 1000, 'CarPlayMedia');
            mtRef.refresh();
            assert.ok(typeof heldRefreshMp === 'function', 'refresh MP query must be in-flight');
            mtRef.setVehicleSleeping(true);
            mtRef.setVehicleSleeping(false);
            mtRef.feedMediaPlayerMetadata([{ key: 3, value: 'Track C' }, { key: 5, value: 'ArtC' }, { key: 7, value: 'AlbC' }, { key: 16, value: covPathS }], 3000, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 100));
            const genC = mtRef._trackGen;
            heldRefreshMp([{ key: 3, value: 'Track A Stale' }, { key: 5, value: 'ArtA' }, { key: 7, value: 'AlbA' }, { key: 16, value: covPathS }]);
            await new Promise((res) => setTimeout(res, 60));
            assert.strictEqual(mtRef._mpInstances.CarPlayMedia.meta.title, 'Track C', 'late pre-sleep refresh() reply must NOT overwrite Track C');
            assert.strictEqual(mtRef._trackGen, genC, 'late pre-sleep refresh() reply must NOT advance _trackGen');
            mtRef.stop();

            // 8d. T075 P2-2b: Inline cover (key 18) cache-hit & cache-miss blocked during sleep, latest Track C restored on wake with zero pushes!
            const pngRedIn = mkPngSlp(220, 20, 20);
            const pngGreenIn = mkPngSlp(20, 220, 40);
            const pngBlueIn = mkPngSlp(30, 80, 230);
            const mtIn = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
            mtIn.feedMediaPlayerState({ playerState: 1 }, 1000, 'CarPlayMedia');
            mtIn.feedMediaPlayerMetadata([{ key: 3, value: 'A' }, { key: 5, value: 'Art' }, { key: 7, value: 'AlbA' }, { key: 18, value: pngRedIn }], 1000, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 120));
            mtIn.feedMediaPlayerMetadata([{ key: 3, value: 'B' }, { key: 5, value: 'Art' }, { key: 7, value: 'AlbB' }, { key: 18, value: pngGreenIn }], 2000, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 120));
            assert.strictEqual(mtIn.coverRev, 2, 'A & B cached (rev=2)');
            const revBeforeSlp = mtIn.coverRev;
            const decSeqBeforeSlp = mtIn._decodeSeq;
            mtIn.setVehicleSleeping(true);
            // Cached A arrives during sleep -> MUST NOT commit!
            mtIn.feedMediaPlayerMetadata([{ key: 3, value: 'A' }, { key: 5, value: 'Art' }, { key: 7, value: 'AlbA' }, { key: 18, value: pngRedIn }], 3000, 'CarPlayMedia');
            assert.strictEqual(mtIn.coverRev, revBeforeSlp, 'cached inline cover during sleep must NOT commit');
            // Uncached C blue arrives during sleep -> MUST NOT launch decode while sleeping!
            mtIn.feedMediaPlayerMetadata([{ key: 3, value: 'C' }, { key: 5, value: 'Art' }, { key: 7, value: 'AlbC' }, { key: 18, value: pngBlueIn }], 4000, 'CarPlayMedia');
            assert.strictEqual(mtIn._decodeSeq, decSeqBeforeSlp + 1, 'uncached inline cover during sleep must NOT launch decode job');
            assert.strictEqual(mtIn.coverRev, revBeforeSlp, 'uncached inline cover during sleep must NOT commit');
            // Wake up with NO new pushes -> Track C blue cover restores cleanly!
            mtIn.setVehicleSleeping(false);
            await new Promise((res) => setTimeout(res, 150));
            assert.strictEqual(mtIn.coverRev, revBeforeSlp + 1, 'wake-up must restore latest deferred inline cover C');
            assert.strictEqual(mtIn._mpInstances.CarPlayMedia.meta.title, 'C');
            const pxC = mtIn.cover && (mtIn.cover.d || mtIn.cover.rgba);
            assert.ok(pxC && pxC[2] > 180 && pxC[0] < 80, 'restored cover must be C blue, not A red');
            mtIn.stop();

            // 8e. T076/T078: During-sleep file track change (SDMW) + during-sleep new USB file + PAUSED->PLAYING cache sleep guard + CarPlay->no-meta USB zero wasted decode
            fs.writeFileSync(covPathS, pngRedIn);
            const mtSdmw = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
            mtSdmw.feedMediaPlayerState({ playerState: 1 }, 1000, 'CarPlayMedia');
            mtSdmw.feedMediaPlayerMetadata([{ key: 3, value: 'A' }, { key: 5, value: 'Art' }, { key: 7, value: 'AlbA' }, { key: 16, value: covPathS }], 1000, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 120));
            assert.strictEqual(mtSdmw.coverRev, 1);
            mtSdmw.setVehicleSleeping(true);
            fs.writeFileSync(covPathS, pngGreenIn);
            mtSdmw.feedMediaPlayerMetadata([{ key: 3, value: 'B' }, { key: 5, value: 'Art' }, { key: 7, value: 'AlbB' }, { key: 16, value: covPathS }], 2000, 'CarPlayMedia');
            mtSdmw.setVehicleSleeping(false); // NO repeated metadata push!
            await new Promise((res) => setTimeout(res, 150));
            const snapSdmw = mtSdmw.snapshot(Date.now());
            assert.strictEqual(snapSdmw.title, 'B');
            assert.strictEqual(mtSdmw.coverRev, 2, 'SDMW during-sleep file track change must recover green cover on wake with zero extra pushes');
            assert.ok(mtSdmw.cover && mtSdmw.cover.d && mtSdmw.cover.d[1] > 180, 'SDMW recovered cover must be green');
            mtSdmw.stop();

            // During-sleep new USB file
            const mtUsbSlp = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
            mtUsbSlp.setVehicleSleeping(true);
            mtUsbSlp.feedMediaPlayerState({ playerState: 1 }, 1000, 'UsbFrontA');
            mtUsbSlp.feedMediaPlayerMetadata([{ key: 3, value: 'USB B' }, { key: 5, value: 'ArtU' }, { key: 7, value: 'AlbU' }, { key: 16, value: covPathS }], 1000, 'UsbFrontA');
            assert.strictEqual(mtUsbSlp.cover, null, 'USB file must not load while sleeping');
            mtUsbSlp.setVehicleSleeping(false);
            await new Promise((res) => setTimeout(res, 150));
            assert.ok(mtUsbSlp.cover && mtUsbSlp.cover.d && mtUsbSlp.cover.d[1] > 180, 'USB file arriving during sleep must load on wake without extra push');
            mtUsbSlp.stop();

            // Sleep PAUSED -> A(key 18 cached) -> PLAYING must NOT commit during sleep, and recovers on wake
            const mtPause = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
            mtPause.feedMediaPlayerState({ playerState: 1 }, 1000, 'CarPlayMedia');
            mtPause.feedMediaPlayerMetadata([{ key: 3, value: 'A' }, { key: 5, value: 'Art' }, { key: 7, value: 'AlbA' }, { key: 18, value: pngRedIn }], 1000, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 120));
            mtPause.feedMediaPlayerMetadata([{ key: 3, value: 'B' }, { key: 5, value: 'Art' }, { key: 7, value: 'AlbB' }, { key: 18, value: pngGreenIn }], 2000, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 120));
            assert.strictEqual(mtPause.coverRev, 2);
            mtPause.setVehicleSleeping(true);
            mtPause.feedMediaPlayerState({ playerState: 2 }, 3000, 'CarPlayMedia'); // PAUSED
            mtPause.feedMediaPlayerMetadata([{ key: 3, value: 'A' }, { key: 5, value: 'Art' }, { key: 7, value: 'AlbA' }, { key: 18, value: pngRedIn }], 3100, 'CarPlayMedia');
            mtPause.feedMediaPlayerState({ playerState: 1 }, 3200, 'CarPlayMedia'); // PLAYING
            assert.strictEqual(mtPause.coverRev, 2, 'PAUSED->A->PLAYING during sleep must NOT commit cached cover while sleeping');
            mtPause.setVehicleSleeping(false);
            await new Promise((res) => setTimeout(res, 80));
            assert.strictEqual(mtPause.coverRev, 3, 'wake-up must commit cached A cover');
            assert.ok(mtPause.cover && mtPause.cover.d && mtPause.cover.d[0] > 180, 'wake-up cover must be A red');
            mtPause.stop();

            // Sleep CarPlay(C inline) -> USB1(PLAYING, no meta) must NOT wastefully decode old CarPlay C on wake
            const mtNoMeta = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
            mtNoMeta.feedMediaPlayerState({ playerState: 1 }, 1000, 'CarPlayMedia');
            mtNoMeta.feedMediaPlayerMetadata([{ key: 3, value: 'A' }, { key: 5, value: 'Art' }, { key: 7, value: 'AlbA' }, { key: 18, value: pngRedIn }], 1000, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 120));
            mtNoMeta.setVehicleSleeping(true);
            mtNoMeta.feedMediaPlayerMetadata([{ key: 3, value: 'C' }, { key: 5, value: 'Art' }, { key: 7, value: 'AlbC' }, { key: 18, value: pngBlueIn }], 2000, 'CarPlayMedia');
            mtNoMeta.feedMediaPlayerState({ playerState: 2 }, 2100, 'CarPlayMedia');
            mtNoMeta.feedMediaPlayerState({ playerState: 1 }, 2200, 'UsbFrontA'); // no meta!
            const decBeforeWakeNoMeta = mtNoMeta._decodeSeq;
            mtNoMeta.setVehicleSleeping(false);
            await new Promise((res) => setTimeout(res, 100));
            assert.strictEqual(mtNoMeta._decodeSeq, decBeforeWakeNoMeta, 'CarPlay->no-meta USB wake must NOT decode stale CarPlay C');
            assert.strictEqual(mtNoMeta.cover, null);
            mtNoMeta.stop();

            // 8f. T079: HMI-paused takeover & MP-HMI supplement during sleep restore green cover on wake, plus USB-late arms bounded guard
            const mtHmiP = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
            mtHmiP.feedMediaPlayerState({ playerState: 1 }, 1000, 'CarPlayMedia');
            mtHmiP.feedMediaPlayerMetadata([{ key: 3, value: 'A' }, { key: 5, value: 'Artist A' }, { key: 7, value: 'Album A' }, { key: 18, value: pngRedIn }], 1000, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 120));
            mtHmiP.setVehicleSleeping(true);
            mtHmiP.feedMediaPlayerState({ playerState: 2 }, 2000, 'CarPlayMedia');
            mtHmiP.feedHmiMetadata({ firstLineText: 'B', firstLineType: 3, secondLineText: 'Artist B', secondLineType: 1, trackId: 2 }, 2100);
            mtHmiP.feedHmiCoverArt({ coverArtId: 2, trackId: 2, totalSize: pngGreenIn.length, offset: 0, coverArt: pngGreenIn }, false);
            mtHmiP.setVehicleSleeping(false);
            await new Promise((res) => setTimeout(res, 120));
            assert.ok(mtHmiP.cover && mtHmiP.cover.d && mtHmiP.cover.d[1] > 180, 'HMI-paused wake must restore HMI green cover');
            mtHmiP.stop();

            const mtMpHmi = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
            mtMpHmi.feedMediaPlayerState({ playerState: 1 }, 1000, 'CarPlayMedia');
            mtMpHmi.feedMediaPlayerMetadata([{ key: 3, value: 'A' }, { key: 5, value: 'Artist A' }, { key: 7, value: 'Album A' }, { key: 18, value: pngRedIn }], 1000, 'CarPlayMedia');
            await new Promise((res) => setTimeout(res, 120));
            mtMpHmi.setVehicleSleeping(true);
            mtMpHmi.feedMediaPlayerMetadata([{ key: 3, value: 'B' }, { key: 5, value: 'Artist B' }, { key: 7, value: 'Album B' }], 2000, 'CarPlayMedia');
            mtMpHmi.feedHmiMetadata({ firstLineText: 'B', firstLineType: 3, secondLineText: 'Artist B', secondLineType: 1, trackId: 2 }, 2100);
            mtMpHmi.feedHmiCoverArt({ coverArtId: 2, trackId: 2, totalSize: pngGreenIn.length, offset: 0, coverArt: pngGreenIn }, false);
            mtMpHmi.setVehicleSleeping(false);
            await new Promise((res) => setTimeout(res, 120));
            assert.ok(mtMpHmi.cover && mtMpHmi.cover.d && mtMpHmi.cover.d[1] > 180, 'MP-HMI wake must restore matching HMI green cover');
            mtMpHmi.stop();

            // USB-late: file missing at wake -> arms bounded maxChecks=3 guard -> later file creation updates cleanly
            const lateUsbPath = path.join(tmpDirSlp, 'late_usb_cover.png');
            const mtUsbLate = new MediaTracker({ log: { info() {}, warn() {}, error() {}, debug() {} } });
            mtUsbLate.setVehicleSleeping(true);
            mtUsbLate.feedMediaPlayerState({ playerState: 1 }, 1000, 'UsbFrontA');
            mtUsbLate.feedMediaPlayerMetadata([{ key: 3, value: 'USB Late' }, { key: 5, value: 'ArtU' }, { key: 7, value: 'AlbU' }, { key: 16, value: lateUsbPath }], 1000, 'UsbFrontA');
            mtUsbLate.setVehicleSleeping(false);
            await new Promise((res) => setTimeout(res, 80));
            assert.ok(mtUsbLate._staleCoverGuard && mtUsbLate._staleCoverGuard.maxChecks === 3, 'USB-late wake must arm bounded maxChecks=3 guard');
            fs.writeFileSync(lateUsbPath, pngGreenIn);
            mtUsbLate._checkStaleCoverGuard('UsbFrontA', lateUsbPath, mtUsbLate._staleCoverGuard.lastStatAt + 3100, true);
            await new Promise((res) => setTimeout(res, 120));
            assert.ok(mtUsbLate.cover && mtUsbLate.cover.d && mtUsbLate.cover.d[1] > 180, 'USB-late bounded guard must load green cover once file appears');
            mtUsbLate.stop();
        } finally {
            fs.rmSync(tmpDirSlp, { recursive: true, force: true });
        }

        // 9. T074 P3: Real vendor ClusterRender sock drain lifecycle (attach, drain, detach on disconnect, reattach on reconnect, close detach)
        const netMod = require('net');
        const RealClusterRender = require(path.join(__dirname, '..', 'vendor', 'cauliflowermossgrape-idrive7-apps', 'apps', 'redline', 'cluster_render_client.js')).ClusterRender;
        const origNetConnect = netMod.connect;
        const createdSocks = [];
        try {
            netMod.connect = () => {
                const sock = new EventEmitter();
                sock.writableLength = 0;
                sock.write = () => true;
                sock.destroy = () => {};
                createdSocks.push(sock);
                return sock;
            };
            const rReal = new OverlayRenderer({
                ClusterRender: RealClusterRender,
                allowPanel: true,
                log: { info() {}, warn() {}, error() {}, debug() {} },
            });
            rReal.connect();
            assert.strictEqual(createdSocks.length, 1);
            const s1 = createdSocks[0];
            assert.strictEqual(s1.listenerCount('drain'), 2, 'sock1 must have client drain + OverlayRenderer drain listeners');
            rReal.cr.blocked = true;
            rReal._rwBlockedPending = true;
            rReal._rwSawDrainSinceBlock = false;
            s1.emit('drain');
            assert.strictEqual(rReal._crDrainCount, 1, 'real sock1 drain must increment _crDrainCount');
            assert.strictEqual(rReal._rwSawDrainSinceBlock, true, 'real sock1 drain must set _rwSawDrainSinceBlock');
            // Simulate disconnect -> sock1 listener detached, late sock1 drain ignored!
            rReal.cr.ready = true;
            s1.emit('close');
            assert.strictEqual(s1.listenerCount('drain'), 1, 'disconnected must detach OverlayRenderer drain listener from sock1');
            s1.emit('drain');
            assert.strictEqual(rReal._crDrainCount, 1, 'late drain on closed sock1 must NOT increment _crDrainCount');
            // Simulate reconnect -> new sock2 attached and drains cleanly
            if (rReal.cr.timer) { clearTimeout(rReal.cr.timer); rReal.cr.timer = null; }
            rReal.cr._open();
            assert.strictEqual(createdSocks.length, 2);
            const s2 = createdSocks[1];
            rReal.cr.emit('ready');
            assert.strictEqual(s2.listenerCount('drain'), 2, 'reconnected sock2 must attach OverlayRenderer drain listener');
            s2.emit('drain');
            assert.strictEqual(rReal._crDrainCount, 2, 'sock2 drain must increment _crDrainCount');
            rReal.close();
            assert.strictEqual(s2.listenerCount('drain'), 1, 'close() must detach drain listener from sock2');
        } finally {
            netMod.connect = origNetConnect;
        }
    });

    await test('C058-R1 Batch A: BcStateStore isolation, zero re-entrancy, 134x130 backdrop, 0 B visible_flip, disconnect drop & rw_aux reclaim', async () => {
        const { BcStateStore } = require(path.join(APP_DIR, 'bc_state_store'));
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { buildStockBackdrop } = require(path.join(APP_DIR, 'image_decode'));
        const EventEmitter = require('events');

        // 1. BcStateStore isolated file + debounced async atomic write + flushSync + zero settings.json touch
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-c058a-'));
        try {
            const store = new BcStateStore({ dataDir: tmpDir, debounceMs: 80 });
            store.loadSync();
            assert.strictEqual(store.getPage(0, false), '');
            store.setPage(0, false, 'trip');
            store.setPage(2, true, 'tpms');
            assert.strictEqual(store.getPage(0, false), 'trip');
            assert.strictEqual(store.getPage(2, true), 'tpms');
            assert.strictEqual(store.setPage(0, false, 'trip'), false, 'unchanged page must be a no-op');
            assert.strictEqual(store.setPage(0, false, 'charging'), false, 'temporary page must be rejected');
            store.flushSync();
            const reload = new BcStateStore({ dataDir: tmpDir });
            reload.loadSync();
            assert.strictEqual(reload.getPage(0, false), 'trip');
            assert.strictEqual(reload.getPage(2, true), 'tpms');
            assert.strictEqual(fs.existsSync(path.join(tmpDir, 'settings.json')), false, 'BcStateStore must never write settings.json');
            store.stop();
        } finally {
            try { fs.unlinkSync(path.join(tmpDir, 'bc_last_page.json')); } catch (e) {}
            try { fs.rmdirSync(tmpDir); } catch (e) {}
        }

        // 2. buildStockBackdrop 134x130 world-coordinate scaling matches 536x520 wing geometry
        const cov = { id: 'cov1', w: 176, h: 176, d: Buffer.alloc(176 * 176 * 4) };
        for (let i = 0; i < cov.d.length; i += 4) { cov.d[i] = 30; cov.d[i + 1] = 140; cov.d[i + 2] = 240; cov.d[i + 3] = 255; }
        const bgSmall = buildStockBackdrop(cov, 134, 130, { ox: 1244, oy: 88, dispW: 536, dispH: 520, vx: 220, vy: 274 });
        assert.strictEqual(bgSmall.length, 134 * 130 * 4, '134x130 backdrop must be 69680 bytes (68 KB)');
        const midOff = (65 * 134 + 88) * 4;
        assert(bgSmall[midOff + 3] > 0 && bgSmall[midOff + 2] > bgSmall[midOff], '134x130 backdrop must cover right wing with album tint');

        // 3. Layer split: hot media -> trip -> tpms -> media is 0 B visible_flip, onStableBcPage non-reentrant,
        //    disconnected drops hidden rw_* layers, rw_aux 61s reclaim drops via cr.drop
        class C058FakeCR extends EventEmitter {
            constructor() {
                super();
                this.nextRef = 1;
                this.pixelCalls = [];
                this.setCalls = [];
                this.dropCalls = [];
                this.imgCalls = [];
                this.layers = new Map();
                this.blocked = false;
                this.ready = true;
                this.hostLayers = true;
                this.hostMask = true;
                this.texts = false;
            }
            connect() { this.emit('ready'); }
            close() {}
            image(opts) {
                const ref = this.nextRef++;
                this.imgCalls.push(Object.assign({ ref }, opts));
                this.layers.set(ref, { have: false, opts });
                return ref;
            }
            effect() { return 0; }
            set(ref, opts) { this.setCalls.push({ ref, opts: Object.assign({}, opts) }); }
            drop(ref) { this.dropCalls.push(ref); this.layers.delete(ref); }
            pixels(ref, rects, buf) {
                const l = this.layers.get(ref);
                if (l) l.have = true;
                this.pixelCalls.push({ ref, bytes: buf.length, rects });
                return true;
            }
        }
        const cr = new C058FakeCR();
        const r = new OverlayRenderer({ ClusterRender: function () { return cr; }, allowPanel: true });
        r.connect();
        let cbDepth = -1;
        let cbPages = [];
        r.onStableBcPage = (pg) => {
            cbDepth = r._renderDepth;
            cbPages.push(pg);
        };
        const mkM = (bcStep, charging) => ({
            units: { system: 'metric', tempUnit: 'C', speedUnit: 'kmh', distUnit: 'km', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' },
            profile: { vehicleType: 'ice', isEv: false, mode: 'gas_warm', isCold: false },
            efficiency: { fuelLPer100km: 7.5, fuelBarLPer100km: 7.5 },
            telemetry: {
                speedKmh: 50, rpm: 1800, stage: 'D', gear: 3, oilTempC: 90, coolantTempC: 90,
                media: { active: true, playing: true, title: 'Track One', artist: 'Artist', cover: cov, coverRev: 1, totalSec: 200, elapsedSec: 40, remainSec: 160, frac: 0.2, bcStep },
                charging: charging ? { active: true, finishTimeText: '22:00', remainText: '1h', chargeKw: 3.6 } : { active: false },
            },
        });
        const s = { enabled: true, displayTarget: 'cluster', mapHostMode: 'fullview_dials', widgetMedia: true, widgetTrip: true, widgetTpms: true, mediaBackdrop: true };

        // Cold first paint for media, trip, tpms
        r.render(mkM(0, false), s, 1000); // media
        const bgImg = cr.imgCalls.find((c) => c.ref === r.layers.rw_backdrop.ref);
        assert.strictEqual(bgImg.iw, 134, 'rw_backdrop must use 134px texture width');
        assert.strictEqual(bgImg.ih, 130, 'rw_backdrop must use 130px texture height');
        assert.strictEqual(bgImg.w, 536, 'rw_backdrop must GPU-upscale to 536px');
        assert.strictEqual(bgImg.h, 520, 'rw_backdrop must GPU-upscale to 520px');
        r.render(mkM(1, false), s, 1500); // trip
        r.render(mkM(2, false), s, 2000); // tpms
        assert.strictEqual(r.layers.rw_media.cv, r.layers.rw_trip.cv, 'rw_media and rw_trip must share 1 Canvas(432,408)');
        assert.strictEqual(r.layers.rw_trip.cv, r.layers.rw_tpms.cv, 'rw_trip and rw_tpms must share 1 Canvas(432,408)');
        assert.strictEqual(r.layers.rw_media.cv.w, 432);
        assert.strictEqual(r.layers.rw_media.cv.h, 408);
        assert.deepStrictEqual(cbPages, ['trip', 'tpms'], 'onStableBcPage must fire for each stable BC step');

        // Hot roundtrip: tpms -> media -> trip -> tpms must upload 0 bytes (pure visible_flip!)
        cr.pixelCalls.length = 0;
        r.render(mkM(4, false), s, 2500); // media (hot)
        r.render(mkM(5, false), s, 3000); // trip (hot)
        r.render(mkM(6, false), s, 3500); // tpms (hot)
        const rwRefs = new Set([r.layers.rw_backdrop.ref, r.layers.rw_media.ref, r.layers.rw_trip.ref, r.layers.rw_tpms.ref]);
        const hotRwBytes = cr.pixelCalls.filter((c) => rwRefs.has(c.ref)).reduce((acc, c) => acc + c.bytes, 0);
        assert.strictEqual(hotRwBytes, 0, 'hot media/trip/tpms BC switches must upload 0 bytes (visible_flip), got ' + hotRwBytes);
        const hist = r.lastSummary.rwDiag.history;
        assert.strictEqual(hist[hist.length - 1].switchMode, 'visible_flip', 'hot switch must record switchMode=visible_flip');
        assert.strictEqual(hist[hist.length - 1].reentrant, false, 'switch must record reentrant=false');

        // rw_aux 61s hidden reclaim drops via cr.drop while keeping rw_tpms hot
        r.render(mkM(6, true), s, 4000); // charging -> rw_aux
        assert.ok(r.layers.rw_aux && r.layers.rw_aux.visible, 'charging must render on rw_aux');
        const auxRef = r.layers.rw_aux.ref;
        r.render(mkM(6, false), s, 4500); // back to tpms
        assert.strictEqual(r.layers.rw_aux.visible, false);
        r.layers.rw_aux._hiddenSinceMs = 4500;
        r._lastPrevBufReclaimAt = 0;
        r._reclaimHiddenPrevBufs(66000); // +61.5s
        assert.strictEqual(r.layers.rw_aux, undefined, 'rw_aux hidden >60s must be dropped');
        assert.ok(cr.dropCalls.indexOf(auxRef) >= 0, 'rw_aux reclaim must call cr.drop');
        assert.ok(r.layers.rw_media && r.layers.rw_media.prevBuf, 'rw_media must stay warm across rw_aux reclaim');

        // disconnected drops all hidden rw_* layers (keeping only visible rw_tpms)
        cr.dropCalls.length = 0;
        const hiddenMediaRef = r.layers.rw_media.ref;
        const hiddenTripRef = r.layers.rw_trip.ref;
        const hiddenBgRef = r.layers.rw_backdrop.ref;
        const visibleTpmsRef = r.layers.rw_tpms.ref;
        cr.emit('disconnected');
        assert.ok(cr.dropCalls.indexOf(hiddenMediaRef) >= 0, 'disconnected must drop hidden rw_media');
        assert.ok(cr.dropCalls.indexOf(hiddenTripRef) >= 0, 'disconnected must drop hidden rw_trip');
        assert.ok(cr.dropCalls.indexOf(hiddenBgRef) >= 0, 'disconnected must drop hidden rw_backdrop');
        assert.strictEqual(cr.dropCalls.indexOf(visibleTpmsRef), -1, 'disconnected must keep visible rw_tpms for minimal _replay');
        r.close();
    });

    await test('C058-R1 Batch C: isComfortPlusDriveMode, mClusterSportPolicy migration, m_normal/m_bracket lockstep shift & layout overrides', () => {
        const { isComfortPlusDriveMode } = require(path.join(APP_DIR, 'signals'));
        const { migrateLaneSettings } = require(path.join(APP_DIR, 'driver_profile'));
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { M_BRACKET_DEFAULT_OFFSET } = require(path.join(APP_DIR, 'image_decode'));

        // 1. Official BMW 12218 enum COMFORT_PLUS=5 strictly distinct from COMFORT=4, COMFORT_INDIVIDUAL=6, ADAPTIVE=10
        assert.strictEqual(isComfortPlusDriveMode(5), true);
        assert.strictEqual(isComfortPlusDriveMode('5'), true);
        assert.strictEqual(isComfortPlusDriveMode('COMFORT_PLUS'), true);
        assert.strictEqual(isComfortPlusDriveMode('comfort_plus'), true);
        assert.strictEqual(isComfortPlusDriveMode(4), false, 'COMFORT=4 must NOT trigger Comfort+');
        assert.strictEqual(isComfortPlusDriveMode('COMFORT'), false);
        assert.strictEqual(isComfortPlusDriveMode(6), false, 'COMFORT_INDIVIDUAL=6 must NOT trigger Comfort+');
        assert.strictEqual(isComfortPlusDriveMode(10), false, 'ADAPTIVE=10 must NOT trigger Comfort+');
        assert.strictEqual(isComfortPlusDriveMode(null), false);

        // 2. Legacy mClusterYieldSM=true migrates to mClusterSportPolicy='yield_panel'
        const mig = { mClusterMode: true, mClusterYieldSM: true };
        assert.strictEqual(migrateLaneSettings(mig), true);
        assert.strictEqual(mig.mClusterSportPolicy, 'yield_panel');

        // 3. mLayoutMode transitions + lockstep shift (x+w<=1900, y+h<=644) + solid backing on trip/tpms in m_bracket
        const tmpLayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-c058c-'));
        const layFile = path.join(tmpLayDir, 'cockpit_layout.json');
        try {
            const r = new OverlayRenderer({ allowPanel: true, layoutPath: layFile });
            const mkM = (driveMode, driveModeRaw, bcStep) => ({
                units: { system: 'metric', tempUnit: 'C', speedUnit: 'kmh', distUnit: 'km', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' },
                profile: { vehicleType: 'ice', isEv: false, mode: 'gas_warm', isCold: false },
                efficiency: { fuelLPer100km: 8.2, fuelBarLPer100km: 8.2 },
                telemetry: {
                    speedKmh: 60, rpm: 2200, stage: 'D', gear: 4, driveMode, driveModeRaw,
                    oilTempC: 92, coolantTempC: 90,
                    media: { active: true, playing: true, title: 'M Track Song', artist: 'Artist', totalSec: 180, elapsedSec: 30, remainSec: 150, frac: 0.16, bcStep },
                },
            });
            const sBase = { enabled: true, displayTarget: 'cluster', mapHostMode: 'fullview_dials', mClusterMode: true, mClusterSportPolicy: 'bracket_sport', widgetMedia: true, widgetTrip: true, widgetTpms: true, mediaBackdrop: true };

            // Comfort (4) -> m_normal, no shift
            r.render(mkM('comfort', 4, 0), sBase, 1000);
            assert.strictEqual(r.lastSummary.mLayoutMode, 'm_normal');
            assert.strictEqual(r.lastSummary.driveModeRaw, 4);
            assert.strictEqual(r.layers.rw_backdrop.rect.x, 1244);
            assert.strictEqual(r.layers.rw_media.rect.x, 1252);

            // Sport (1) with default bracket_sport -> m_bracket, shifted by +M_BRACKET_DEFAULT_OFFSET.dx, clamped <= 1900 & <= 644
            r.render(mkM('sport', 1, 0), sBase, 2000);
            assert.strictEqual(r.lastSummary.mLayoutMode, 'm_bracket');
            assert.strictEqual(r.lastSummary.mPanelYield, false);
            assert.strictEqual(r.layers.rw_backdrop.rect.x, 1244 + M_BRACKET_DEFAULT_OFFSET.dx);
            assert.strictEqual(r.layers.rw_media.rect.x, 1244 + M_BRACKET_DEFAULT_OFFSET.dx + 8);
            assert(r.layers.rw_backdrop.rect.x + r.layers.rw_backdrop.rect.w <= 1900, 'm_bracket backdrop must stay <= 1900');
            assert(r.layers.rw_media.rect.y + r.layers.rw_media.rect.h <= 644, 'm_bracket foreground must stay <= 644');

            // Trip page in m_bracket enables solid backing on rw_backdrop (visible=true, alpha >= 200 inside wing)
            r.render(mkM('sport', 1, 1), sBase, 2500);
            assert.strictEqual(r.lastSummary.rightWidgetPage, 'trip');
            assert.strictEqual(r.layers.rw_backdrop.visible, true, 'm_bracket trip must enable high-opacity solid wing backing');
            assert.strictEqual(r.layers.rw_trip.rect.x, 1244 + M_BRACKET_DEFAULT_OFFSET.dx + 8);
            const bgCv = r.layers.rw_backdrop.cv;
            let solidPx = 0;
            for (let i = 3; i < bgCv.d.length; i += 4) if (bgCv.d[i] >= 200) solidPx++;
            assert(solidPx > 200, 'm_bracket solid backing must have opaque pixels, got ' + solidPx);

            // Comfort+ (5) triggers m_bracket ONLY under bracket_comfort_plus (NOT under bracket_sport, and Comfort=4 never triggers it!)
            r.render(mkM('comfort', 5, 0), sBase, 3000);
            assert.strictEqual(r.lastSummary.mLayoutMode, 'm_normal', 'bracket_sport must keep Comfort+ in m_normal');
            r.render(mkM('comfort', 5, 0), Object.assign({}, sBase, { mClusterSportPolicy: 'bracket_comfort_plus' }), 3500);
            assert.strictEqual(r.lastSummary.mLayoutMode, 'm_bracket', 'bracket_comfort_plus must enter m_bracket on Comfort+ (5)');
            r.render(mkM('comfort', 4, 0), Object.assign({}, sBase, { mClusterSportPolicy: 'bracket_comfort_plus' }), 4000);
            assert.strictEqual(r.lastSummary.mLayoutMode, 'm_normal', 'bracket_comfort_plus must NOT trigger on standard Comfort (4)');

            // Runtime cockpit_layout.json mCluster overrides work while right_widget stays locked
            fs.writeFileSync(layFile, JSON.stringify({
                widgets: { right_widget: { x: 100, y: 100 } },
                mCluster: { mBracketOffsetX: 90, mBracketOffsetY: -10 },
            }));
            r.render(mkM('sport', 1, 0), sBase, 6000);
            assert.strictEqual(r.layers.rw_backdrop.rect.x, 1244 + 90, 'mBracketOffsetX runtime override must shift rw_backdrop');
            assert.strictEqual(r.layers.rw_backdrop.rect.y, 88 - 10, 'mBracketOffsetY runtime override must shift rw_backdrop');
            r.close();
        } finally {
            try { fs.unlinkSync(layFile); } catch (e) {}
            try { fs.rmdirSync(tmpLayDir); } catch (e) {}
        }
    });

    await test('C058-T082 + gear_d baseline: GPU gear_d baseline=696, real Settings migration, BcStateStore races, reconnect reuse, dirty_diff & M geom hot reload', async () => {
        const EventEmitter = require('events');
        const { OverlayRenderer } = require(path.join(APP_DIR, 'overlay_renderer'));
        const { BcStateStore } = require(path.join(APP_DIR, 'bc_state_store'));
        const { migrateBootSettings } = require(path.join(APP_DIR, 'driver_profile'));

        // 1. User bug: non-M GPU gear_d world baseline must match CPU _paintGearNextToD (650 + 46 = 696, NOT 682!)
        class BaselineFakeCR extends EventEmitter {
            constructor() {
                super();
                this.nextRef = 1;
                this.texts = true;
                this.hostLayers = true;
                this.hostMask = true;
                this.ready = true;
                this.blocked = false;
                this.layers = new Map();
                this.textCalls = [];
                this.pixelCalls = [];
            }
            connect() { this.emit('ready'); }
            close() {}
            font() { return this.nextRef++; }
            text(opts) { const ref = this.nextRef++; this.textCalls.push(Object.assign({ ref }, opts)); return ref; }
            setText() {}
            image(opts) { const ref = this.nextRef++; this.layers.set(ref, { have: false, opts }); return ref; }
            effect() { return 0; }
            set() {}
            drop(ref) { this.layers.delete(ref); }
            pixels(ref, rects, buf) {
                const l = this.layers.get(ref);
                if (l) l.have = true;
                this.pixelCalls.push({ ref, bytes: buf.length, rects });
                return true;
            }
        }
        const crG = new BaselineFakeCR();
        const rG = new OverlayRenderer({ ClusterRender: function () { return crG; }, allowPanel: true });
        rG.connect();
        const mkStdM = (oilTempC, bcStep) => ({
            units: { system: 'metric', tempUnit: 'C', speedUnit: 'kmh', distUnit: 'km', fuelEffUnit: 'l_100km', evEffUnit: 'kwh_100km', pressUnit: 'bar' },
            profile: { vehicleType: 'ice', isEv: false, mode: 'gas_warm', isCold: false },
            efficiency: { fuelLPer100km: 7.5, fuelBarLPer100km: 7.5 },
            telemetry: {
                speedKmh: 55, rpm: 1900, stage: 'D', program: 'D', gear: 4, driveMode: 'comfort', driveModeRaw: 4,
                oilTempC, coolantTempC: 90,
                media: { active: true, playing: true, title: 'Song', artist: 'Art', totalSec: 200, elapsedSec: 20, remainSec: 180, frac: 0.1, bcStep },
            },
        });
        const sStd = { enabled: true, displayTarget: 'cluster', mapHostMode: 'fullview_dials', mClusterMode: false, gearDisplay: 'next_to_d', widgetMedia: true, widgetTrip: true, widgetTpms: true };
        rG.render(mkStdM(90, 0), sStd, 1000);
        const gdSlot = rG._gpuTexts && rG._gpuTexts.gear_d;
        assert(gdSlot && gdSlot.visible, 'GPU gear_d slot must be active in non-M next_to_d mode');
        const gdFont = rG._gpuFonts[gdSlot.fontKey];
        assert(gdFont && gdFont.atlas, 'gear_d GPU font atlas must exist');
        const worldBaseline = gdSlot.rect.y + gdFont.atlas.baselineY;
        assert.strictEqual(worldBaseline, 650 + 46, 'non-M GPU gear_d baseline must match CPU (696), got ' + worldBaseline);
        assert(gdSlot.rect.y > 650, 'non-M GPU gear_d rect.y must be shifted down from 650 to align baseline, got ' + gdSlot.rect.y);
        assert(gdSlot.rect.y + gdSlot.rect.h <= 720, 'non-M GPU gear_d must stay inside 720px panel');
        // T083 P3: Downward nudge parity (+10, +20, +24) between GPU and CPU while keeping y+h <= 720
        const rGcpu = new OverlayRenderer({ allowPanel: true });
        for (const [ny, expBase] of [[0, 696], [10, 706], [20, 716], [24, 716]]) {
            const sNy = Object.assign({}, sStd, { gearNudgeY: ny });
            rG.render(mkStdM(90, 0), sNy, 1050 + ny);
            rGcpu.render(mkStdM(90, 0), sNy, 1050 + ny);
            const gSl = rG._gpuTexts.gear_d;
            const cLy = rGcpu.layers.gear_d;
            assert.strictEqual(gSl.rect.y + gdFont.atlas.baselineY, expBase, 'GPU gear_d baseline at nudgeY=' + ny);
            assert.strictEqual(cLy.rect.y + 46, expBase, 'CPU gear_d baseline at nudgeY=' + ny);
            assert(gSl.rect.y + gSl.rect.h <= 720, 'GPU gear_d must stay <=720 at nudgeY=' + ny);
            assert(cLy.rect.y + cLy.rect.h <= 720, 'CPU gear_d must stay <=720 at nudgeY=' + ny);
        }
        rGcpu.close();
        rG.render(mkStdM(90, 0), sStd, 1100);

        // 2. T082 P2-2: Dynamic return to cached rw_tpms with oil 90->91 must use dirty_diff (<20 KB, NOT 705 KB!),
        //    and disconnect/reconnect with cr.layers.have===true must reuse replay baseline (0 B duplicate upload)
        rG.render(mkStdM(90, 2), sStd, 1500); // cold tpms
        rG.render(mkStdM(90, 0), sStd, 2000); // back to media
        crG.pixelCalls.length = 0;
        rG.render(mkStdM(91, 2), sStd, 2500); // return to tpms with 90->91 oil temp change
        const tpmsRef = rG.layers.rw_tpms.ref;
        const tpmsBytes = crG.pixelCalls.filter((c) => c.ref === tpmsRef).reduce((a, c) => a + c.bytes, 0);
        assert(tpmsBytes > 0 && tpmsBytes < 20000, 'dynamic return to cached tpms (oil 90->91) must send small dirty_diff (<20 KB), got ' + tpmsBytes);
        const hLast = rG.lastSummary.rwDiag.history[rG.lastSummary.rwDiag.history.length - 1];
        assert.strictEqual(hLast.switchMode, 'dirty_diff', 'dynamic return must record switchMode=dirty_diff');

        // Reconnect with same content -> 0 B duplicate upload because ClusterRender._replay already sent it
        crG.emit('disconnected');
        crG.emit('ready');
        crG.pixelCalls.length = 0;
        rG.render(mkStdM(91, 2), sStd, 3000);
        assert.strictEqual(crG.pixelCalls.filter((c) => c.ref === tpmsRef).length, 0, 'reconnect with unchanged visible tpms must send 0 duplicate pixel uploads');
        // Reconnect with changed content -> tiny dirty diff, not whole frame
        rG.render(mkStdM(92, 2), sStd, 3500);
        const postRecBytes = crG.pixelCalls.filter((c) => c.ref === tpmsRef).reduce((a, c) => a + c.bytes, 0);
        assert(postRecBytes > 0 && postRecBytes < 20000, 'post-reconnect small update must send dirty diff (<20 KB), got ' + postRecBytes);
        // Never skip an uncommitted layer (crLayer.have === false) on reconnect
        crG.layers.get(tpmsRef).have = false;
        crG.emit('disconnected');
        crG.emit('ready');
        assert.strictEqual(rG.layers.rw_tpms.prevBuf, null, 'uncommitted layer (have=false) must clear prevBuf on ready');
        rG.close();

        // 3. T082/T083 P1-2/P2-1: Real Settings-style disk file + shared migrateBootSettings(settings) across all paths
        const appSpec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
        const tmpSetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-t083-set-'));
        try {
            const runBoot = (name, rawContent) => {
                const fpath = path.join(tmpSetDir, name + '.json');
                if (rawContent !== null) {
                    fs.writeFileSync(fpath, typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent), 'utf8');
                }
                const values = {};
                for (const item of appSpec.settings) values[item.key] = item.default;
                try { if (fs.existsSync(fpath)) Object.assign(values, JSON.parse(fs.readFileSync(fpath, 'utf8'))); } catch (e) {}
                let setCalls = 0;
                const fakeSettings = {
                    file: fpath,
                    values,
                    set(k, v) { setCalls++; values[k] = v; fs.writeFileSync(fpath, JSON.stringify(values, null, 1)); },
                };
                migrateBootSettings(fakeSettings);
                return { values, setCalls, exists: fs.existsSync(fpath) };
            };
            const freshBoot = runBoot('fresh', null);
            assert.strictEqual(freshBoot.values.mClusterSportPolicy, 'bracket_sport', 'fresh install must default to bracket_sport');
            assert.strictEqual(freshBoot.setCalls, 0, 'fresh install must do 0 settings writes');
            const upgTrue = runBoot('upg_true', { mClusterMode: true, mClusterYieldSM: true });
            assert.strictEqual(upgTrue.values.mClusterSportPolicy, 'yield_panel', 'upgrade from legacy mClusterYieldSM=true must become yield_panel');
            assert.strictEqual(upgTrue.values._mClusterPolicyV, 1);
            const upgFalse = runBoot('upg_false', { mClusterMode: true, mClusterYieldSM: false });
            assert.strictEqual(upgFalse.values.mClusterSportPolicy, 'bracket_sport', 'upgrade from legacy mClusterYieldSM=false must stay bracket_sport');
            // Explicit bracket_comfort_plus WITHOUT _mClusterPolicyV + legacy mClusterYieldSM=true must NOT be clobbered!
            const explicitNoVer = runBoot('explicit_nover', { mClusterMode: true, mClusterYieldSM: true, mClusterSportPolicy: 'bracket_comfort_plus' });
            assert.strictEqual(explicitNoVer.values.mClusterSportPolicy, 'bracket_comfort_plus', 'explicit bracket_comfort_plus without _mClusterPolicyV must be preserved');
            // Explicit re-selection to bracket_sport + restart must NEVER revert to yield_panel
            const reselected = runBoot('reselected', Object.assign({}, upgTrue.values, { mClusterSportPolicy: 'bracket_sport' }));
            assert.strictEqual(reselected.values.mClusterSportPolicy, 'bracket_sport', 'explicit re-selection + restart must persist bracket_sport');
            // Corrupt file must not overwrite or crash
            const corruptBoot = runBoot('corrupt', '{bad json');
            assert.strictEqual(corruptBoot.values.mClusterSportPolicy, 'bracket_sport');
            assert.strictEqual(corruptBoot.setCalls, 0);
        } finally {
            try { fs.readdirSync(tmpSetDir).forEach((f) => fs.unlinkSync(path.join(tmpSetDir, f))); } catch (e) {}
            try { fs.rmdirSync(tmpSetDir); } catch (e) {}
        }

        // 4. T082 P2-1: BcStateStore in-flight write + stop() AND in-flight trip + tpms flushSync + late callback
        const tmpBc = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-t082-bc-'));
        const origWriteFile = fs.writeFile;
        const origRenameSync = fs.renameSync;
        try {
            // 4a. In-flight trip + stop() must NOT lose file
            let heldCb = null;
            fs.writeFile = function (p, data, enc, cb) {
                fs.writeFileSync(p, data, enc);
                heldCb = cb;
            };
            const st1 = new BcStateStore({ dataDir: tmpBc, debounceMs: 0 });
            st1.setPage(0, false, 'trip');
            st1._writeAsync();
            assert(heldCb, 'async write must be in-flight');
            st1.stop();
            heldCb(null); // late callback after stop()
            const check1 = new BcStateStore({ dataDir: tmpBc });
            assert.strictEqual(check1.getPage(0, false), 'trip', 'in-flight trip + stop() must persist trip on disk');

            // 4b. In-flight media -> user picks tpms -> flushSync -> user picks trip before callback ->
            //     late media callback must NOT overwrite tpms AND must reschedule save for trip!
            heldCb = null;
            const st2 = new BcStateStore({ dataDir: tmpBc, debounceMs: 15 });
            st2.setPage(0, false, 'media');
            st2._writeAsync();
            assert(heldCb, 'media write must be in-flight');
            st2.setPage(0, false, 'tpms');
            st2.flushSync();
            st2.setPage(0, false, 'trip');
            fs.writeFile = origWriteFile;
            heldCb(null); // stale media callback arrives late -> unlinks tmp AND schedules trip save
            const check2a = new BcStateStore({ dataDir: tmpBc });
            assert.strictEqual(check2a.getPage(0, false), 'tpms', 'stale async callback must NOT overwrite newer flushSync commit');
            await new Promise((res) => setTimeout(res, 80));
            const check2b = new BcStateStore({ dataDir: tmpBc });
            assert.strictEqual(check2b.getPage(0, false), 'trip', 'new page selected after flushSync during in-flight write must reschedule and persist');
            assert.strictEqual(st2._committedGen, st2._changeGen, 'rescheduled write must converge committedGen === changeGen');
            st2.stop();

            // 4c. renameSync failure keeps store dirty (_committedGen < _changeGen)
            fs.writeFile = origWriteFile;
            fs.renameSync = () => { throw new Error('EIO'); };
            const st3 = new BcStateStore({ dataDir: tmpBc, debounceMs: 0 });
            st3.setPage(0, false, 'media');
            assert.strictEqual(st3.flushSync(), false);
            assert(st3._committedGen < st3._changeGen, 'failed renameSync must preserve dirty generation');
            fs.renameSync = origRenameSync;
            assert.strictEqual(st3.flushSync(), true, 'retry after renameSync recovers must succeed');
            st3.stop();
        } finally {
            fs.writeFile = origWriteFile;
            fs.renameSync = origRenameSync;
            try { fs.readdirSync(tmpBc).forEach((f) => fs.unlinkSync(path.join(tmpBc, f))); } catch (e) {}
            try { fs.rmdirSync(tmpBc); } catch (e) {}
        }

        // 5. T082 P2-3: Second hot update to custom mBracketWingGeom must invalidate rw_backdrop & module cache
        const tmpGeomDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-t082-geom-'));
        const layPath = path.join(tmpGeomDir, 'cockpit_layout.json');
        try {
            const mkGeom = (bottomY, outerShift) => ({
                top: [[1410, 118], [1725, 178]],
                handleBottom: [[1410, 118], [1464, 188]],
                outer: [[178, 1725 + outerShift], [bottomY, 1678 + outerShift]],
                inner: [[188, 1464], [bottomY, 1436]],
                bottomY,
            });
            fs.writeFileSync(layPath, JSON.stringify({ mCluster: { mBracketWingGeom: mkGeom(580, 0) } }));
            const rM = new OverlayRenderer({ allowPanel: true, layoutPath: layPath });
            const sM = { enabled: true, displayTarget: 'cluster', mapHostMode: 'fullview_dials', mClusterMode: true, mClusterSportPolicy: 'bracket_sport', widgetMedia: true, widgetTrip: true, mediaBackdrop: true };
            const mSport = mkStdM(90, 1); // trip (solid backing)
            mSport.telemetry.driveMode = 'sport';
            mSport.telemetry.driveModeRaw = 1;
            rM.render(mSport, sM, 1000);
            const buf1 = Buffer.from(rM.layers.rw_backdrop.cv.d);
            // Update geometry with new bottomY & outerShift -> must recompute backdrop!
            fs.writeFileSync(layPath, JSON.stringify({ mCluster: { mBracketWingGeom: mkGeom(520, -40) } }));
            const nextMtime = new Date(Date.now() + 2000);
            fs.utimesSync(layPath, nextMtime, nextMtime);
            rM.render(mSport, sM, 5000);
            const buf2 = Buffer.from(rM.layers.rw_backdrop.cv.d);
            assert.strictEqual(buf1.equals(buf2), false, 'second custom mBracketWingGeom hot update must invalidate rw_backdrop cache');
            rM.close();
        } finally {
            try { fs.unlinkSync(layPath); } catch (e) {}
            try { fs.rmdirSync(tmpGeomDir); } catch (e) {}
        }
    });

    console.log('\nAll ' + passed + ' tests passed.');
    process.exit(0);
})().catch((err) => {
    console.error('\nTEST FAILED:', err && err.stack ? err.stack : err);
    process.exit(1);
});
