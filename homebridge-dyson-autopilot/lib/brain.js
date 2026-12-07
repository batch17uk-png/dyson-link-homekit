'use strict';
// The fan's "brain": pure decisions, no network, no clock of its own (so it can be tested exactly).
// Fed a reading {state, env, now}; returns the commands to send. Keeps its memory in a plain object
// (`mem`) that the plugin saves to disk, so a Homebridge restart doesn't lose a running boost or heater timer.
//
// Smart Clean: when the fan's dust/fumes level (Link scale 0-9) stays high for two readings, run the fan
//   hard until the air is clean again (or 30 min), then put the fan back exactly as it was, unless someone
//   changed it in the meantime. In quiet hours it uses night mode (quiet, capped at speed 4). Skipped while
//   the fan is in Auto mode, because Dyson's own Auto mode already reacts to dirty air. Once per spell of dirty
//   air: after someone switches the fan off or changes it mid-clean, or a clean hits its time limit, Smart Clean
//   waits until the air has cleared before it acts again. Waking the fan never brings the heater back.
// Heater Guard: heating can't run longer than N hours in one go; then the heater (not the fan) turns off.
// Eco Mode: night mode (quiet, max speed 4), a manual fan goes to Auto, and the heater target is capped
//   (20 °C by default) for as long as Eco is on. Switching Eco off puts back what it changed.
// Shutdown: fan, heater, swing, sleep timer and continuous monitoring all off, and Smart Clean paused, so
//   nothing wakes the fan. The settings go first and the fan goes off last: an HP02 keeps hmod as it was when
//   the same message switches it off (seen live 7 Dec 2026). Switching it off restores Smart Clean and monitoring; switching the fan on by
//   hand releases it. (The fan still draws standby power for Wi-Fi; only a smart plug cuts it to zero.)

const DEFAULTS = {
  boostThreshold: 5, // Link air level 0-9; the Dyson plugin calls 5-7 "fair", 8-9 "inferior"
  boostClearLevel: 3,
  boostMaxMinutes: 30,
  boostSpeed: 7,
  quietStart: '22:00',
  quietEnd: '07:00',
  heaterGuardHours: 2,
  ecoMaxHeatC: 20,
};

function freshMemory() {
  return { boostEnabled: true, guardEnabled: true, boost: null, heatSince: null, highCount: 0, lowCount: 0,
    eco: null, shutdown: null, lastFmod: null, waitForClear: false, expectOff: false };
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

// Dyson heat targets are kelvin x 10 as four digits: 20 °C -> "2930".
function heatTarget(c) {
  return String(Math.round((c + 273) * 10)).padStart(4, '0');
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

  _quiet(now) {
    return inQuietHours(now, this.opts) || Boolean(this.mem.eco);
  }

  // "Eco Mode" tile.
  setEco(on, state) {
    const cap = heatTarget(this.opts.ecoMaxHeatC);
    if (on) {
      if (this.mem.eco || !state || !state.fmod) return [];
      const data = { nmod: 'ON' };
      if (state.fmod === 'FAN') data.fmod = 'AUTO';
      if (Number.parseInt(state.hmax, 10) > Number.parseInt(cap, 10)) data.hmax = cap;
      const restore = {};
      for (const k of Object.keys(data)) restore[k] = state[k];
      this.mem.eco = { applied: data, restore };
      return [{ data, reason: `Eco Mode on: quiet running (night mode, max speed 4)${data.fmod ? ', fan on Auto' : ''}, heater capped at ${this.opts.ecoMaxHeatC} °C` }];
    }
    const e = this.mem.eco;
    this.mem.eco = null;
    if (!e) return [];
    const back = {};
    for (const [k, v] of Object.entries(e.restore)) {
      if (v !== undefined && state && state[k] === e.applied[k]) back[k] = v; // only what Eco set and nobody changed since
    }
    if (!Object.keys(back).length) return [{ data: null, reason: 'Eco Mode off' }];
    return [{ data: back, reason: 'Eco Mode off: settings put back as they were' }];
  }

  // "Shutdown" tile.
  setShutdown(on, state) {
    if (on) {
      if (this.mem.shutdown) return [];
      this.mem.boost = null; // a running clean just stops; nothing to restore when everything goes off
      this.mem.highCount = 0;
      this.mem.shutdown = { restore: { boostEnabled: this.mem.boostEnabled, rhtm: state && state.rhtm } };
      this.mem.boostEnabled = false;
      if (state && state.fmod && state.fmod !== 'OFF') {
        return [
          { data: { hmod: 'OFF', oson: 'OFF', sltm: 'OFF', rhtm: 'OFF' }, optional: true, reason: 'Shutdown: heater, swing, timer and sensors off' },
          { data: { fmod: 'OFF' }, reason: 'Shutdown: fan off; Smart Clean paused' },
        ];
      }
      // Already off: the fan ignores most settings while it is off, so only the sensors are asked.
      if (state && state.rhtm === 'OFF') return [{ data: null, reason: 'Shutdown: fan already off; Smart Clean paused' }];
      return [{ data: { rhtm: 'OFF' }, optional: true, reason: 'Shutdown: fan already off, sensors off; Smart Clean paused' }];
    }
    const sd = this.mem.shutdown;
    this.mem.shutdown = null;
    if (!sd) return [];
    this.mem.boostEnabled = sd.restore.boostEnabled !== false;
    const rhtm = sd.restore.rhtm;
    const data = rhtm && rhtm !== 'OFF' ? { rhtm } : null;
    return [{ data, reason: 'Shutdown off: Smart Clean and Live Sensors back as they were (fan stays off)' }];
  }

  // Called when the Smart Clean tile is switched. Turning it off mid-boost puts the fan back.
  setBoostEnabled(on, state) {
    this.mem.boostEnabled = Boolean(on);
    if (on) this.mem.waitForClear = false; // armed again by hand: act on the air as it is now
    if (!on && this.mem.boost) return this._endBoost(state, 'Smart Clean switched off');
    return [];
  }

  // "Dyson Clean Now" tile: a boost on demand (any mode, any air), for boostMaxMinutes, then put back.
  startManualBoost(state, now) {
    if (this.mem.boost || !state || !state.fmod) return [];
    const quiet = this._quiet(now);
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
    const was = this.mem.lastFmod;
    this.mem.lastFmod = state.fmod;
    if (this.mem.shutdown) {
      if (state.fmod === 'OFF') return actions; // stay asleep: no heater clock, no cleaning
      const [rel] = this.setShutdown(false, state); // someone switched the fan on: their choice wins
      return [{ ...rel, reason: 'Shutdown released: fan switched on by hand; Smart Clean and Live Sensors back' }];
    }
    if (this.mem.eco && state.hmod === 'HEAT') {
      const cap = heatTarget(this.opts.ecoMaxHeatC);
      if (Number.parseInt(state.hmax, 10) > Number.parseInt(cap, 10)) {
        actions.push({ data: { hmax: cap }, reason: `Eco Mode: heater target capped at ${this.opts.ecoMaxHeatC} °C` });
      }
    }
    if (was && was !== 'OFF' && state.fmod === 'OFF') {
      // Switched off (by a person, a sleep timer or the end of a clean): Smart Clean leaves it off until the
      // air has cleared, so it never undoes an "off" a moment later.
      const mine = this.mem.expectOff;
      this.mem.expectOff = false;
      if (!this.mem.waitForClear) {
        this.mem.waitForClear = true;
        if (!mine && !this.mem.boost) actions.push({ data: null, reason: 'Fan switched off: Smart Clean will not switch it back on until the air has cleared' });
      }
    }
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
      if (b0 && !matches(state, b0.applied)) { this.mem.boost = null; this.mem.waitForClear = true; return [{ data: null, reason: 'Smart Clean: fan changed by hand, boost handed back' }]; }
      if (b0 && now - b0.since >= this.opts.boostMaxMinutes * 60e3) return this._endBoost(state, `Smart Clean: ${this.opts.boostMaxMinutes} min limit reached`);
      return [];
    }
    if (air >= this.opts.boostThreshold) { this.mem.highCount += 1; this.mem.lowCount = 0; }
    else if (air <= this.opts.boostClearLevel) { this.mem.lowCount += 1; this.mem.highCount = 0; }
    else { this.mem.highCount = 0; this.mem.lowCount = 0; }
    if (this.mem.waitForClear && this.mem.lowCount >= 2) this.mem.waitForClear = false;

    const b = this.mem.boost;
    if (b) {
      if (!matches(state, b.applied)) { // someone took over: leave their choice alone for this spell of dirty air
        this.mem.boost = null;
        this.mem.waitForClear = true;
        return [{ data: null, reason: 'Smart Clean: fan changed by hand, boost handed back; waiting for the air to clear' }];
      }
      if (!b.manual && this.mem.lowCount >= 2) return this._endBoost(state, `Smart Clean: air clean again (level ${air})`);
      if (now - b.since >= this.opts.boostMaxMinutes * 60e3) {
        const who = b.manual ? 'Clean Now' : 'Smart Clean';
        return this._endBoost(state, `${who}: ${this.opts.boostMaxMinutes} min limit reached (level ${air})`);
      }
      return [];
    }

    if (!this.mem.boostEnabled || this.mem.waitForClear || this.mem.highCount < 2) return [];
    if (state.fmod === 'AUTO') return []; // Dyson's Auto mode already speeds up for dirty air
    const quiet = this._quiet(now);
    const speed = quiet ? 4 : this.opts.boostSpeed;
    if (state.fmod === 'FAN' && Number.parseInt(state.fnsp, 10) >= speed) return []; // already going hard enough
    const applied = quiet
      ? { fmod: 'FAN', fnsp: '0004', nmod: 'ON' }
      : { fmod: 'FAN', fnsp: String(speed).padStart(4, '0') };
    const restore = {};
    for (const k of Object.keys(applied)) restore[k] = state[k];
    this.mem.boost = { since: now, applied, restore, level: air };
    const data = state.fmod === 'OFF' ? { hmod: 'OFF', ...applied } : applied; // waking it never brings the heater back
    return [{ data, reason: `Smart Clean: air level ${air}, cleaning${quiet ? ' quietly (night mode)' : ` at speed ${speed}`}` }];
  }

  _endBoost(state, reason) {
    const b = this.mem.boost;
    this.mem.boost = null;
    this.mem.highCount = 0;
    if (!b) return [];
    this.mem.waitForClear = true; // one clean per spell of dirty air; clears once the air reads clean twice
    const restore = { ...b.restore };
    // fnsp means nothing while the fan is off or in auto; don't send a stale value with those modes
    if (restore.fmod !== 'FAN') delete restore.fnsp;
    for (const k of Object.keys(restore)) if (restore[k] === undefined) delete restore[k];
    if (!state || !matches(state, b.applied) || !Object.keys(restore).length) return [{ data: null, reason }];
    if (restore.fmod === 'OFF') this.mem.expectOff = true;
    return [{ data: restore, reason: `${reason}; fan put back as it was` }];
  }
}

module.exports = { Brain, DEFAULTS, freshMemory, airLevel, inQuietHours, heatTarget };
