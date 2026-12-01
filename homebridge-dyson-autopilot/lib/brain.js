'use strict';
// The fan's "brain": pure decisions, no network, no clock of its own (so it can be tested exactly).
// Fed a reading {state, env, now}; returns the commands to send. Keeps its memory in a plain object
// (`mem`) that the plugin saves to disk, so a Homebridge restart doesn't lose a running boost or heater timer.
//
// Smart Clean: when the fan's dust/fumes level (Link scale 0-9) stays high for two readings, run the fan
//   hard until the air is clean again (or 30 min), then put the fan back exactly as it was, unless someone
//   changed it in the meantime. In quiet hours it uses night mode (quiet, capped at speed 4). Skipped while
//   the fan is in Auto mode, because Dyson's own Auto mode already reacts to dirty air.
// Heater Guard: heating can't run longer than N hours in one go; then the heater (not the fan) turns off.

const DEFAULTS = {
  boostThreshold: 5, // Link air level 0-9; the Dyson plugin calls 5-7 "fair", 8-9 "inferior"
  boostClearLevel: 3,
  boostMaxMinutes: 30,
  boostSpeed: 7,
  quietStart: '22:00',
  quietEnd: '07:00',
  heaterGuardHours: 2,
};

function freshMemory() {
  return { boostEnabled: true, guardEnabled: true, boost: null, heatSince: null, highCount: 0, lowCount: 0 };
}

function level(v) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : null; // 'OFF' / 'INIT' / missing -> unknown
}

function airLevel(env) {
  if (!env) return null;
  const p = level(env.pact);
  const v = level(env.vact);
  if (p === null && v === null) return null;
  return Math.max(p ?? 0, v ?? 0);
}

function minutesOfDay(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + m;
}

function inQuietHours(now, opts) {
  const d = new Date(now);
  const t = d.getHours() * 60 + d.getMinutes();
  const a = minutesOfDay(opts.quietStart);
  const b = minutesOfDay(opts.quietEnd);
  return a <= b ? t >= a && t < b : t >= a || t < b;
}

function matches(state, data) {
  return Object.entries(data).every(([k, v]) => state[k] === v);
}

class Brain {
  constructor(options = {}, mem = freshMemory()) {
    this.opts = { ...DEFAULTS, ...options };
    this.mem = { ...freshMemory(), ...mem };
  }

  get boosting() {
    return Boolean(this.mem.boost);
  }

  // Called when the Smart Clean tile is switched. Turning it off mid-boost puts the fan back.
  setBoostEnabled(on, state) {
    this.mem.boostEnabled = Boolean(on);
    if (!on && this.mem.boost) return this._endBoost(state, 'Smart Clean switched off');
    return [];
  }

  // "Dyson Clean Now" tile: a boost on demand (any mode, any air), for boostMaxMinutes, then put back.
  startManualBoost(state, now) {
    if (this.mem.boost || !state || !state.fmod) return [];
    const quiet = inQuietHours(now, this.opts);
    const applied = quiet
      ? { fmod: 'FAN', fnsp: '0004', nmod: 'ON' }
      : { fmod: 'FAN', fnsp: String(this.opts.boostSpeed).padStart(4, '0') };
    const restore = {};
    for (const k of Object.keys(applied)) restore[k] = state[k];
    if (state.fmod === 'OFF') restore.hmod = 'OFF'; // never wake the heater with it
    this.mem.boost = { since: now, applied, restore, manual: true };
    const data = state.fmod === 'OFF' ? { hmod: 'OFF', ...applied } : applied;
    return [{ data, reason: `Clean Now: deep clean for ${this.opts.boostMaxMinutes} min${quiet ? ', quietly (night mode)' : ''}` }];
  }

  stopBoost(state) {
    return this.mem.boost ? this._endBoost(state, 'Clean Now switched off') : [];
  }

  setGuardEnabled(on) {
    this.mem.guardEnabled = Boolean(on);
    return [];
  }

  // One reading of the fan. `state` = product-state (plain values), `env` = sensor data, `now` = ms.
  step({ state, env, now }) {
    const actions = [];
    if (!state || !state.fmod) return actions; // nothing trustworthy to act on
    actions.push(...this._heaterGuard(state, now));
    actions.push(...this._cleanAir(state, env, now));
    return actions;
  }

  _heaterGuard(state, now) {
    const heating = state.hmod === 'HEAT' && state.fmod !== 'OFF';
    if (!heating) {
      this.mem.heatSince = null;
      return [];
    }
    if (!this.mem.heatSince) this.mem.heatSince = now;
    const limit = this.opts.heaterGuardHours * 3600e3;
    if (this.mem.guardEnabled && now - this.mem.heatSince >= limit) {
      this.mem.heatSince = null;
      return [{ data: { hmod: 'OFF' }, reason: `Heater Guard: heating ran ${this.opts.heaterGuardHours} h, heater off (fan keeps running)` }];
    }
    return [];
  }

  _cleanAir(state, env, now) {
    const air = airLevel(env);
    const b0 = this.mem.boost;
    if (air === null) { // sensors idle: no air decision, but a running boost still obeys hand-over and time limit
      if (b0 && !matches(state, b0.applied)) { this.mem.boost = null; return [{ data: null, reason: 'Smart Clean: fan changed by hand, boost handed back' }]; }
      if (b0 && now - b0.since >= this.opts.boostMaxMinutes * 60e3) return this._endBoost(state, `Smart Clean: ${this.opts.boostMaxMinutes} min limit reached`);
      return [];
    }
    if (air >= this.opts.boostThreshold) { this.mem.highCount += 1; this.mem.lowCount = 0; }
    else if (air <= this.opts.boostClearLevel) { this.mem.lowCount += 1; this.mem.highCount = 0; }
    else { this.mem.highCount = 0; this.mem.lowCount = 0; }

    const b = this.mem.boost;
    if (b) {
      if (!matches(state, b.applied)) { // someone took over: leave their choice alone
        this.mem.boost = null;
        return [{ data: null, reason: 'Smart Clean: fan changed by hand, boost handed back' }];
      }
      if (!b.manual && this.mem.lowCount >= 2) return this._endBoost(state, `Smart Clean: air clean again (level ${air})`);
      if (now - b.since >= this.opts.boostMaxMinutes * 60e3) {
        const who = b.manual ? 'Clean Now' : 'Smart Clean';
        return this._endBoost(state, `${who}: ${this.opts.boostMaxMinutes} min limit reached (level ${air})`);
      }
      return [];
    }

    if (!this.mem.boostEnabled || this.mem.highCount < 2) return [];
    if (state.fmod === 'AUTO') return []; // Dyson's Auto mode already speeds up for dirty air
    const quiet = inQuietHours(now, this.opts);
    const speed = quiet ? 4 : this.opts.boostSpeed;
    if (state.fmod === 'FAN' && Number.parseInt(state.fnsp, 10) >= speed) return []; // already going hard enough
    const applied = quiet
      ? { fmod: 'FAN', fnsp: '0004', nmod: 'ON' }
      : { fmod: 'FAN', fnsp: String(speed).padStart(4, '0') };
    const restore = {};
    for (const k of Object.keys(applied)) restore[k] = state[k];
    this.mem.boost = { since: now, applied, restore, level: air };
    return [{ data: applied, reason: `Smart Clean: air level ${air}, cleaning${quiet ? ' quietly (night mode)' : ` at speed ${speed}`}` }];
  }

  _endBoost(state, reason) {
    const b = this.mem.boost;
    this.mem.boost = null;
    this.mem.highCount = 0;
    if (!b) return [];
    const restore = { ...b.restore };
    // fnsp means nothing while the fan is off or in auto; don't send a stale value with those modes
    if (restore.fmod !== 'FAN') delete restore.fnsp;
    for (const k of Object.keys(restore)) if (restore[k] === undefined) delete restore[k];
    if (!state || !matches(state, b.applied) || !Object.keys(restore).length) return [{ data: null, reason }];
    return [{ data: restore, reason: `${reason}; fan put back as it was` }];
  }
}

module.exports = { Brain, DEFAULTS, freshMemory, airLevel, inQuietHours };
