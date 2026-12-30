'use strict';
/**
 * vehicle_profile.js - Auto PHEV vs ICE detection, EV/Regen/Gas-Cold/Gas-Warm powertrain
 * state machine with engine-off hysteresis, cold-oil RPM ceiling, and quiet smart anomaly alerts.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function coldRevCeilingRpm(oilTempC, coldOilThresholdC) {
    if (typeof oilTempC !== 'number' || !isFinite(oilTempC)) return null;
    const thresh = typeof coldOilThresholdC === 'number' && isFinite(coldOilThresholdC) ? coldOilThresholdC : 75;
    if (oilTempC >= thresh) return null;
    if (oilTempC <= 20) return 3000;
    if (oilTempC <= 40) return Math.round((3000 + (oilTempC - 20) / 20 * 500) / 100) * 100;
    if (oilTempC <= 60) return Math.round((3500 + (oilTempC - 40) / 20 * 1000) / 100) * 100;
    return Math.round((4500 + (oilTempC - 60) / Math.max(1, thresh - 60) * 1000) / 100) * 100;
}

function detectAnomaly(telemetry, units, state, nowMs, settings) {
    const t = telemetry || {};
    const s = settings || {};
    const gbxWarnC = clamp(Math.round(Number(s.gearboxWarnC !== undefined && s.gearboxWarnC !== '' ? s.gearboxWarnC : 105) || 105), 85, 140);
    const gbxCritC = gbxWarnC + 10;
    const fmtTemp = (c) => {
        if (typeof c !== 'number' || !isFinite(c)) return '--';
        return (units && units.tempUnit === 'F') ? (Math.round(c * 9 / 5 + 32) + '\u00B0F') : (Math.round(c) + '\u00B0C');
    };
    const fmtPress = (bar) => {
        if (typeof bar !== 'number' || !isFinite(bar)) return '--';
        return (units && units.pressUnit === 'bar') ? (bar.toFixed(1) + 'b') : (Math.round(bar * 14.5038) + 'psi');
    };

    const fmtPressSpaced = (bar) => {
        if (typeof bar !== 'number' || !isFinite(bar)) return '--';
        return (units && units.pressUnit === 'bar') ? (bar.toFixed(1) + ' bar') : (Math.round(bar * 14.5038) + ' psi');
    };
    const cornerName = { FL: 'Front Left', FR: 'Front Right', RL: 'Rear Left', RR: 'Rear Right' };

    // 1. TPMS corner under-pressure (>= 0.28 bar / ~4.1 psi below target, or < 1.72 bar) or hot tire (>= 85°C)
    if (t.tpms && typeof t.tpms === 'object') {
        const corners = ['FL', 'FR', 'RL', 'RR'];
        let worstTpms = null;
        for (let i = 0; i < corners.length; i++) {
            const c = corners[i];
            const item = t.tpms[c];
            if (!item) continue;
            const p = item.pressureBar;
            const target = item.targetBar;
            const tempC = item.tempC;
            if (typeof p === 'number' && isFinite(p) && p > 0.2 && p <= 6.5) {
                const hasTarget = typeof target === 'number' && isFinite(target) && target > 0.5 && target <= 6.5;
                const deficit = hasTarget ? (target - p) : (p < 1.72 ? 1.72 - p : 0);
                if (deficit >= 0.28) {
                    const sev = (deficit >= 0.50 || p < 1.50) ? 'red' : 'amber';
                    if (!worstTpms || (sev === 'red' && worstTpms.severity !== 'red')) {
                        const tgtTxt = hasTarget ? (' (Target ' + fmtPressSpaced(target) + ')') : '';
                        worstTpms = {
                            id: 'tpms',
                            severity: sev,
                            corner: c,
                            label: c + ' ' + fmtPress(p),
                            hudText: sev === 'red' ? 'Tire Pressure Critical' : 'Tire Pressure Low',
                            title: sev === 'red' ? 'TIRE FLAT - CRITICAL' : 'TIRE PRESSURE LOW',
                            heroVal: fmtPressSpaced(p),
                            detail: cornerName[c] + ': ' + fmtPressSpaced(p) + tgtTxt,
                            advice: sev === 'red' ? 'Stop safely & inspect tire' : 'Inflate tire when safe',
                        };
                    }
                }
            }
            if (!worstTpms && typeof tempC === 'number' && isFinite(tempC) && tempC >= 85) {
                const hotCrit = tempC >= 98;
                const maxTxt = (units && units.tempUnit === 'F') ? '185\u00B0F' : '85\u00B0C';
                worstTpms = {
                    id: 'tpms_temp',
                    severity: hotCrit ? 'red' : 'amber',
                    corner: c,
                    label: c + ' ' + fmtTemp(tempC),
                    hudText: hotCrit ? 'Tire Temp Critical' : 'Tire Temp High',
                    title: hotCrit ? 'TIRE TEMP CRITICAL' : 'TIRE TEMP HIGH',
                    heroVal: fmtTemp(tempC),
                    detail: cornerName[c] + ': ' + fmtTemp(tempC) + ' (Limit ' + maxTxt + ')',
                    advice: 'Reduce speed & let tire cool',
                };
            }
        }
        if (worstTpms) return worstTpms;
    }

    // 2. ZF 8HP Gearbox over-temperature (default >= 105°C amber / >= 115°C red, customizable)
    if (typeof t.gearboxOilC === 'number' && isFinite(t.gearboxOilC) && t.gearboxOilC >= gbxWarnC) {
        const gCrit = t.gearboxOilC >= gbxCritC;
        const limTxt = fmtTemp(gCrit ? gbxCritC : gbxWarnC);
        return {
            id: 'gbox',
            severity: gCrit ? 'red' : 'amber',
            label: 'GBX ' + fmtTemp(t.gearboxOilC),
            hudText: gCrit ? 'Gearbox Critical' : 'Gearbox Hot',
            title: gCrit ? 'GEARBOX TEMP CRITICAL' : 'GEARBOX OIL HOT',
            heroVal: fmtTemp(t.gearboxOilC),
            detail: 'Transmission oil > ' + limTxt,
            advice: gCrit ? 'Pull over safely & cool down' : 'Reduce load & allow cooling',
        };
    }

    // 3. 12V Auxiliary battery low State of Charge (< 55% sustained >= 5s)
    if (typeof t.soc12 === 'number' && isFinite(t.soc12) && t.soc12 >= 0 && t.soc12 < 55) {
        if (!state._soc12LowSince) state._soc12LowSince = nowMs;
        if (nowMs - state._soc12LowSince >= 5000) {
            const sCrit = t.soc12 < 40;
            return {
                id: 'soc12',
                severity: sCrit ? 'red' : 'amber',
                label: '12V ' + Math.round(t.soc12) + '%',
                hudText: sCrit ? '12V Battery Critical' : '12V Battery Low',
                title: sCrit ? '12V BATTERY CRITICAL' : '12V BATTERY LOW',
                heroVal: Math.round(t.soc12) + '%',
                detail: '12V Aux State of Charge < ' + (sCrit ? '40%' : '55%'),
                advice: 'Drive or charge to replenish 12V',
            };
        }
    } else {
        state._soc12LowSince = 0;
    }

    // 4. 12V Auxiliary battery low voltage (< 12.1 V)
    // Guard against starter cranking sag (e.g. 10.5V cached for 10-15s between slow UDS polls) and stale/pre-sleep reads:
    // - suppress during cranking (0 < rpm < 500), 30s after engine start, and 30s after cold boot / wake-up;
    // - when live UDS timestamps (v12AtMs) are present, reject readings stamped before protection ends, expire stale
    //   samples (> 65s old; slow UDS poll in signals.js is ~20s), and require >= 2 strictly monotonic samples whose
    //   actual sample-timestamp span is >= 15s.
    const V12_GRACE_MS = 30000;
    const V12_STALE_MS = 65000;
    if (!state._bootAtMs) state._bootAtMs = nowMs;
    if (t.carLocked || t.huPowerOff) {
        state._bootAtMs = 0;
        state._engineStartAtMs = 0;
        state._prevRpmRunning = false;
        state._v12LowSince = 0;
        state._v12FirstLowAt = 0;
        state._v12LastSampleAt = 0;
        state._v12LowSamples = 0;
    } else {
        const rpm = typeof t.rpm === 'number' && isFinite(t.rpm) ? t.rpm : 0;
        const cranking = rpm > 0 && rpm < 500;
        const running = rpm >= 500;
        if (running && !state._prevRpmRunning) state._engineStartAtMs = nowMs;
        state._prevRpmRunning = running;

        const hasLiveTs = typeof t.v12AtMs === 'number' && isFinite(t.v12AtMs) && t.v12AtMs > 0;
        const inEngineStartGrace = state._engineStartAtMs > 0 && (nowMs - state._engineStartAtMs) < V12_GRACE_MS;
        const inBootGrace = hasLiveTs && state._bootAtMs > 0 && (nowMs - state._bootAtMs) < V12_GRACE_MS;
        const validAfterMs = Math.max(
            state._bootAtMs > 0 ? (state._bootAtMs + V12_GRACE_MS) : 0,
            state._engineStartAtMs > 0 ? (state._engineStartAtMs + V12_GRACE_MS) : 0
        );
        const sampleFresh = !hasLiveTs || (
            t.v12AtMs >= validAfterMs &&
            t.v12AtMs <= nowMs + 5000 &&
            (nowMs - t.v12AtMs) <= V12_STALE_MS
        );

        if (!cranking && !inEngineStartGrace && !inBootGrace && sampleFresh &&
            typeof t.v12 === 'number' && isFinite(t.v12) && t.v12 > 5 && t.v12 < 12.1) {
            if (!state._v12LowSince) state._v12LowSince = nowMs;
            if (hasLiveTs && t.v12AtMs > (state._v12LastSampleAt || 0)) {
                if (!state._v12FirstLowAt) state._v12FirstLowAt = t.v12AtMs;
                state._v12LastSampleAt = t.v12AtMs;
                state._v12LowSamples = (state._v12LowSamples || 0) + 1;
            }
            const sustained = hasLiveTs
                ? ((state._v12LowSamples || 0) >= 2 && state._v12FirstLowAt > 0 && (state._v12LastSampleAt - state._v12FirstLowAt >= 15000))
                : (nowMs - state._v12LowSince >= 5000);
            if (sustained) {
                const vCrit = t.v12 < 11.7;
                return {
                    id: 'v12',
                    severity: vCrit ? 'red' : 'amber',
                    label: '12V ' + t.v12.toFixed(1) + 'V',
                    hudText: vCrit ? '12V Battery Critical' : '12V Battery Low',
                    title: vCrit ? '12V VOLTAGE CRITICAL' : '12V BATTERY LOW',
                    heroVal: t.v12.toFixed(1) + ' V',
                    detail: '12V Aux Voltage < ' + (vCrit ? '11.7 V' : '12.1 V'),
                    advice: vCrit ? 'Check charging system / battery' : 'Drive or charge to replenish 12V',
                };
            }
        } else {
            state._v12LowSince = 0;
            state._v12FirstLowAt = 0;
            state._v12LastSampleAt = 0;
            state._v12LowSamples = 0;
        }
    }

    return null;
}

class VehicleProfile {
    constructor() {
        this.reset();
    }

    reset() {
        this.detectedType = null; // null until clear evidence ('bev' | 'phev' | 'ice')
        this.iceOnlySince = 0;
        this.bevOnlySince = 0;
        this.seenIce = false;
        this.engineOn = false;
        this.engineOffSince = 0;
        this._alertState = {
            _bootAtMs: 0,
            _engineStartAtMs: 0,
            _prevRpmRunning: false,
            _v12LowSince: 0,
            _v12FirstLowAt: 0,
            _v12LastSampleAt: 0,
            _v12LowSamples: 0,
            _soc12LowSince: 0,
        };
    }

    evaluate(telemetry, settings, units, nowMs) {
        const t = telemetry || {};
        const s = settings || {};
        const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();

        // 1. Vehicle type ('auto' | 'bev' | 'phev' | 'ice')
        const rpmVal = typeof t.rpm === 'number' && isFinite(t.rpm) ? t.rpm : 0;
        const oilVal = typeof t.oilTempC === 'number' && isFinite(t.oilTempC) ? t.oilTempC : null;
        const coolVal = typeof t.coolantTempC === 'number' && isFinite(t.coolantTempC) ? t.coolantTempC : null;
        const hasHv = (t.soc !== null && t.soc !== undefined) ||
            (t.hvKw !== null && t.hvKw !== undefined) ||
            (t.battTempC !== null && t.battTempC !== undefined) ||
            (t.erangeKm !== null && t.erangeKm !== undefined) ||
            Boolean(t.smeAnswered);
        const hasIce = (rpmVal > 0) ||
            (oilVal !== null) ||
            (typeof t.frangeKm === 'number' && isFinite(t.frangeKm) && t.frangeKm > 0) ||
            (typeof t.dmeFuelLh === 'number' && isFinite(t.dmeFuelLh)) ||
            (typeof t.gear === 'number' && isFinite(t.gear) && t.gear >= 1);
        if (hasIce) {
            this.seenIce = true;
            this.bevOnlySince = 0;
        }

        if (s.vehicle === 'bev' || s.vehicle === 'phev' || s.vehicle === 'ice') {
            this.detectedType = s.vehicle;
        } else if (hasHv) {
            this.iceOnlySince = 0;
            if (hasIce || this.seenIce) {
                this.detectedType = 'phev';
            } else {
                if (!this.bevOnlySince) this.bevOnlySince = now;
                const explicitNoFuelRange = (typeof t.frangeKm === 'number' && isFinite(t.frangeKm) && t.frangeKm === 0);
                const earlyBevStartup = Boolean(
                    typeof t.erangeKm === 'number' && isFinite(t.erangeKm) && t.erangeKm > 0 &&
                    (t.frangeKm === null || t.frangeKm === undefined) &&
                    oilVal === null && coolVal === null && rpmVal === 0 &&
                    (t.gear === null || t.gear === undefined)
                );
                if (explicitNoFuelRange || earlyBevStartup || (now - this.bevOnlySince >= 3000)) {
                    this.detectedType = 'bev';
                } else if (!this.detectedType) {
                    this.detectedType = 'phev';
                }
            }
        } else if (oilVal !== null || coolVal !== null || (typeof t.frangeKm === 'number' && isFinite(t.frangeKm) && t.frangeKm > 0)) {
            this.detectedType = 'ice';
            this.bevOnlySince = 0;
        } else if (rpmVal > 400 && !t.smeAnswered) {
            if (!this.iceOnlySince) this.iceOnlySince = now;
            if (now - this.iceOnlySince >= 5000) this.detectedType = 'ice';
        }
        const vehicleType = this.detectedType || 'phev';

        // 2. Engine running hysteresis (prevent flicker on quick PHEV starts/stops)
        const rpm = rpmVal;
        if (vehicleType === 'bev') {
            this.engineOn = false;
            this.engineOffSince = 0;
        } else if (vehicleType === 'ice') {
            // On pure ICE cars, start/stop at lights still keeps ICE powertrain view active
            this.engineOn = true;
            this.engineOffSince = 0;
        } else {
            if (rpm >= 450) {
                this.engineOn = true;
                this.engineOffSince = 0;
            } else if (rpm < 250) {
                if (this.engineOn) {
                    if (!this.engineOffSince) this.engineOffSince = now;
                    if (now - this.engineOffSince >= 1500) {
                        this.engineOn = false;
                    }
                }
            } else {
                // 250..449 rpm cranking/spool-down band resets off timer
                this.engineOffSince = 0;
            }
        }

        // 3. Operating mode: 'ev_drive' | 'ev_regen' | 'gas_cold' | 'gas_warm'
        const coldOilC = typeof s.coldOilC === 'number' && isFinite(s.coldOilC) ? s.coldOilC : 75;
        const oilTempC = oilVal;
        const coolantTempC = coolVal;
        const hvKw = typeof t.hvKw === 'number' && isFinite(t.hvKw) ? t.hvKw : null;
        const speedKmh = typeof t.speedKmh === 'number' && isFinite(t.speedKmh) ? t.speedKmh : 0;

        let mode;
        if (vehicleType === 'bev' || (vehicleType === 'phev' && !this.engineOn)) {
            mode = (hvKw !== null && hvKw <= -1.5 && speedKmh > 2) ? 'ev_regen' : 'ev_drive';
        } else {
            const refTempC = oilTempC !== null ? oilTempC : (coolantTempC !== null ? coolantTempC + 5 : null);
            const isCold = refTempC !== null && refTempC < coldOilC;
            mode = isCold ? 'gas_cold' : 'gas_warm';
        }

        const coldCeilingRpm = (mode === 'gas_cold' && oilTempC !== null)
            ? coldRevCeilingRpm(oilTempC, coldOilC) : null;

        const alert = s.smartAlerts !== false ? detectAnomaly(t, units, this._alertState, now, s) : null;

        return {
            vehicleType,
            engineOn: this.engineOn,
            mode,
            isEv: mode === 'ev_drive' || mode === 'ev_regen',
            isCold: mode === 'gas_cold',
            coldCeilingRpm,
            alert,
        };
    }
}

module.exports = { VehicleProfile, coldRevCeilingRpm, detectAnomaly };
