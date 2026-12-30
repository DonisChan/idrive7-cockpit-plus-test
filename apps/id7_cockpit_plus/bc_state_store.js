'use strict';
/**
 * bc_state_store.js - Isolated, non-reentrant, debounced async persistence for
 * the user's last selected BC right-wing page (`media` / `trip` / `tpms`).
 *
 * Stored in its own tiny file (`bc_last_page.json`, ~60-200 B) so BC clicks
 * NEVER trigger synchronous `settings.json` writes, `settings.onChange` storms,
 * re-entrant `renderer.render()`, or races against `driver_profiles.json`.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no fs.rmSync.
 */

const fs = require('fs');
const path = require('path');

const VALID_BC_PAGES = { media: true, trip: true, tpms: true };
const DEFAULT_DEBOUNCE_MS = 3000;

function isValidBcPage(page) {
    return typeof page === 'string' && Boolean(VALID_BC_PAGES[page]);
}

class BcStateStore {
    constructor(opts) {
        const o = opts || {};
        this.dataDir = o.dataDir || '';
        this.filePath = o.filePath || (this.dataDir ? path.join(this.dataDir, 'bc_last_page.json') : '');
        this.log = o.log || { info() {}, warn() {} };
        this.debounceMs = (typeof o.debounceMs === 'number' && o.debounceMs >= 0) ? o.debounceMs : DEFAULT_DEBOUNCE_MS;
        this.store = { v: 1, shared: '', profiles: Object.create(null) };
        this._changeGen = 0;
        this._committedGen = 0;
        this._timer = null;
        this._inFlight = false;
        this._stopped = false;
        this._writeSeq = 0;
        this._consecutiveErrors = 0;
        this.loadSync();
    }

    loadSync() {
        if (!this.filePath) return;
        try {
            if (!fs.existsSync(this.filePath)) return;
            const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
            if (!raw || typeof raw !== 'object') return;
            const shared = isValidBcPage(raw.shared) ? raw.shared : '';
            const profiles = Object.create(null);
            if (raw.profiles && typeof raw.profiles === 'object') {
                const keys = Object.keys(raw.profiles);
                for (let i = 0; i < keys.length; i++) {
                    const k = keys[i];
                    if (isValidBcPage(raw.profiles[k])) profiles[k] = raw.profiles[k];
                }
            }
            this.store = { v: 1, shared, profiles };
        } catch (e) {
            /* ignore corrupt or missing file */
        }
    }

    getPage(profileId, ownActive) {
        if (ownActive && profileId) {
            const p = this.store.profiles[String(profileId)];
            return isValidBcPage(p) ? p : '';
        }
        return isValidBcPage(this.store.shared) ? this.store.shared : '';
    }

    setPage(profileId, ownActive, page) {
        if (!isValidBcPage(page)) return false;
        const pid = (ownActive && profileId) ? String(profileId) : '';
        const prev = pid ? (this.store.profiles[pid] || '') : (this.store.shared || '');
        if (prev === page) return false;
        if (pid) this.store.profiles[pid] = page;
        else this.store.shared = page;
        this._changeGen++;
        this._scheduleWrite();
        return true;
    }

    _serialize() {
        const outProfiles = {};
        const keys = Object.keys(this.store.profiles);
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            if (isValidBcPage(this.store.profiles[k])) outProfiles[k] = this.store.profiles[k];
        }
        return JSON.stringify({
            v: 1,
            shared: isValidBcPage(this.store.shared) ? this.store.shared : '',
            profiles: outProfiles,
        }) + '\n';
    }

    _scheduleWrite(delayOverrideMs) {
        if (this._stopped || !this.filePath || this._committedGen >= this._changeGen) return;
        if (this._inFlight) return;
        if (this._timer) {
            clearTimeout(this._timer);
            this._timer = null;
        }
        const delayMs = (typeof delayOverrideMs === 'number' && isFinite(delayOverrideMs) && delayOverrideMs >= 0)
            ? delayOverrideMs : this.debounceMs;
        this._timer = setTimeout(() => {
            this._timer = null;
            this._writeAsync();
        }, delayMs);
        if (this._timer && typeof this._timer.unref === 'function') {
            this._timer.unref();
        }
    }

    _scheduleRetryIfPending() {
        if (this._stopped || this._committedGen >= this._changeGen) return;
        if (this._consecutiveErrors > 3) return;
        const base = Math.max(10, this.debounceMs);
        this._scheduleWrite(base * (1 << Math.min(this._consecutiveErrors, 3)));
    }

    _writeAsync() {
        if (this._stopped || !this.filePath || this._committedGen >= this._changeGen || this._inFlight) return;
        this._inFlight = true;
        const targetGen = this._changeGen;
        const seq = ++this._writeSeq;
        const payload = this._serialize();
        const tmpPath = this.filePath + '.tmp.' + seq;
        fs.writeFile(tmpPath, payload, 'utf8', (err) => {
            this._inFlight = false;
            if (err) {
                this._consecutiveErrors++;
                if (this.log && typeof this.log.warn === 'function') {
                    this.log.warn('bc_state_store: async write failed ' + (err.code || err.message));
                }
                this._scheduleRetryIfPending();
                return;
            }
            if (this._stopped || targetGen <= this._committedGen) {
                try { fs.unlinkSync(tmpPath); } catch (e) { /* ignore */ }
                if (!this._stopped && this._committedGen < this._changeGen) {
                    this._scheduleWrite();
                }
                return;
            }
            try {
                fs.renameSync(tmpPath, this.filePath);
                if (targetGen > this._committedGen) this._committedGen = targetGen;
                this._consecutiveErrors = 0;
            } catch (rErr) {
                this._consecutiveErrors++;
                try { fs.unlinkSync(tmpPath); } catch (e) { /* ignore */ }
                if (this.log && typeof this.log.warn === 'function') {
                    this.log.warn('bc_state_store: async rename failed ' + (rErr.code || rErr.message));
                }
                this._scheduleRetryIfPending();
                return;
            }
            if (!this._stopped && this._committedGen < this._changeGen) {
                this._scheduleWrite();
            }
        });
    }

    flushSync() {
        if (this._timer) {
            clearTimeout(this._timer);
            this._timer = null;
        }
        if (!this.filePath || this._committedGen >= this._changeGen) return false;
        const targetGen = this._changeGen;
        const payload = this._serialize();
        const tmpPath = this.filePath + '.sync.tmp';
        try {
            fs.writeFileSync(tmpPath, payload, 'utf8');
            fs.renameSync(tmpPath, this.filePath);
            if (targetGen > this._committedGen) this._committedGen = targetGen;
            this._consecutiveErrors = 0;
            return true;
        } catch (e) {
            try { fs.unlinkSync(tmpPath); } catch (e2) { /* ignore */ }
            if (this.log && typeof this.log.warn === 'function') {
                this.log.warn('bc_state_store: sync flush failed ' + (e.code || e.message));
            }
            return false;
        }
    }

    stop() {
        this._stopped = true;
        return this.flushSync();
    }
}

module.exports = {
    BcStateStore,
    isValidBcPage,
    VALID_BC_PAGES,
};
