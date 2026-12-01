'use strict';
// Homebridge platform "DysonAutopilot": one Home tile per fan setting, sleep timers, Clean Air Boost and
// Heater Guard for a Dyson Pure Hot+Cool Link (HP02). Runs next to homebridge-dyson-pure-cool,
// which keeps the main fan, heater, humidity and air quality tiles.
const fs = require('fs');
const path = require('path');
const { Fan, loadFanConfig } = require('./lib/fan');
const { Brain, freshMemory } = require('./lib/brain');
const { version } = require('./package.json');

const PLUGIN = 'homebridge-dyson-autopilot';
const PLATFORM = 'DysonAutopilot';

// Turning the fan on from OFF never brings the heater back with it (same rule as the Dyson app).
const powerOn = (s, data) => (s.fmod === 'OFF' ? { hmod: 'OFF', ...data } : data);

const SETTINGS = [
  { key: 'swing', name: 'Swing', on: (s) => s.oson === 'ON', data: (v) => ({ oson: v ? 'ON' : 'OFF' }) },
  { key: 'night', name: 'Night Mode', on: (s) => s.nmod === 'ON', data: (v) => ({ nmod: v ? 'ON' : 'OFF' }) },
  { key: 'jet', name: 'Jet Focus', on: (s) => s.ffoc === 'ON', data: (v) => ({ ffoc: v ? 'ON' : 'OFF' }) },
  {
    key: 'auto', name: 'Auto Mode', on: (s) => s.fmod === 'AUTO',
    data: (v, s) => (v ? powerOn(s, { fmod: 'AUTO' }) : s.fmod === 'AUTO' ? { fmod: 'FAN' } : null),
  },
  { key: 'monitor', name: 'Live Sensors', on: (s) => s.rhtm === 'ON', data: (v) => ({ rhtm: v ? 'ON' : 'OFF' }) },
];
const TIMERS = [
  { key: 'timer30', name: '30 Min Timer', minutes: 30 },
  { key: 'timer60', name: '1 Hour Timer', minutes: 60 },
];

class DysonAutopilotPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.hap = api.hap;
    this.cached = new Map();
    this.services = {};
    this.memFile = path.join(api.user.storagePath(), 'dyson-autopilot.json');
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(this.memFile, 'utf8')); } catch (e) { /* first run */ }
    this.activeTimer = saved.activeTimer || null;
    this.brain = new Brain(this.config.brain || {}, { ...freshMemory(), ...(saved.mem || {}) });
    api.on('didFinishLaunching', () => this.start());
    api.on('shutdown', () => { this.save(); if (this.fan) this.fan.close(); if (this.tick) clearInterval(this.tick); });
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  save() {
    try {
      fs.writeFileSync(this.memFile, JSON.stringify({ mem: this.brain.mem, activeTimer: this.activeTimer }, null, 2));
    } catch (e) {
      this.log.warn(`Could not save ${this.memFile}: ${e.message}`);
    }
  }

  start() {
    let fanCfg;
    try {
      fanCfg = loadFanConfig(this.config.fanConfig || '~/.dyson-fan/config.json');
    } catch (e) {
      this.log.error(`Autopilot is off: ${e.message}`);
      return;
    }
    this.serial = fanCfg.serial;
    this.fan = new Fan({ ...fanCfg, port: this.config.port || 1883 }, this.log);
    this.fan.on('online', () => this.log.info(`Connected to the fan at ${fanCfg.ip}.`));
    this.fan.on('offline', () => this.log.warn('Lost the fan; retrying every 10 s.'));
    this.fan.on('state', () => this.refreshTiles());
    this.fan.on('env', () => this.refreshTiles());

    const wanted = new Set();
    for (const s of SETTINGS) {
      this.switchTile(wanted, s.key, s.name, () => s.on(this.fan.state), async (v) => {
        const data = s.data(v, this.fan.state);
        if (data) await this.send(data, `${s.name} ${v ? 'on' : 'off'}`);
      });
    }
    for (const t of TIMERS) {
      this.switchTile(wanted, t.key, t.name, () => this.activeTimer === t.key && this.fan.timerMinutes > 0, async (v) => {
        if (v) {
          await this.send(powerOn(this.fan.state, { ...(this.fan.state.fmod === 'OFF' ? { fmod: 'FAN' } : {}), sltm: String(t.minutes).padStart(4, '0') }), `${t.name} started`);
          this.activeTimer = t.key;
        } else if (this.activeTimer === t.key) {
          await this.send({ sltm: 'OFF' }, `${t.name} cancelled`);
          this.activeTimer = null;
        }
        this.save();
        this.refreshTiles();
      });
    }
    this.switchTile(wanted, 'boost', 'Smart Clean', () => this.brain.mem.boostEnabled, async (v) => {
      await this.run(this.brain.setBoostEnabled(v, this.fan.state));
      this.log.info(`Smart Clean ${v ? 'armed' : 'switched off'}.`);
      this.save();
    });
    this.switchTile(wanted, 'guard', 'Heater Guard', () => this.brain.mem.guardEnabled, async (v) => {
      this.brain.setGuardEnabled(v);
      this.log.info(`Heater Guard ${v ? 'on' : 'off'}.`);
      this.save();
    });
    // "Clean Now" is an air purifier tile (purifier icon, reads "Purifying" while any clean runs, so you can
    // see the brain at work). Tap it for a 30-minute deep clean; tap again to stop early.
    const { Service, Characteristic: C } = this.hap;
    const clean = this.tile(wanted, 'cleannow', 'Clean Now', Service.AirPurifier);
    clean.getCharacteristic(C.Active)
      .onGet(() => (this.brain.boosting ? 1 : 0))
      .onSet(async (v) => {
        try {
          const on = Number(v) === 1;
          if (on === this.brain.boosting) return;
          const actions = on ? this.brain.startManualBoost(this.fan.state, Date.now()) : this.brain.stopBoost(this.fan.state);
          for (const a of actions) if (a.data) await this.send(a.data, a.reason); else this.log.info(a.reason);
          this.save();
          this.refreshTiles();
        } catch (e) {
          this.log.warn(`Clean Now: ${e.message}`);
          setTimeout(() => this.refreshTiles(), 500);
          throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
      });
    clean.getCharacteristic(C.CurrentAirPurifierState).onGet(() => (this.brain.boosting ? 2 : 0));
    clean.getCharacteristic(C.TargetAirPurifierState).onGet(() => 0).onSet(() => {}); // always "manual"
    this.purifier = clean;

    const stale = [...this.cached.values()].filter((a) => !wanted.has(a.UUID));
    if (stale.length) this.api.unregisterPlatformAccessories(PLUGIN, PLATFORM, stale);

    const every = (this.config.checkSeconds || 30) * 1000;
    this.tick = setInterval(() => this.think(), every);
    setTimeout(() => this.think(), 5000);
    this.log.info(`Dyson Autopilot ${version}: ${wanted.size} tiles. Smart Clean ${this.brain.mem.boostEnabled ? 'armed' : 'off'}, Heater Guard ${this.brain.mem.guardEnabled ? `on (${this.brain.opts.heaterGuardHours} h)` : 'off'}.`);
  }

  tile(wanted, key, name, ServiceType) {
    const uuid = this.hap.uuid.generate(`${this.serial}-autopilot2-${key}`);
    wanted.add(uuid);
    let acc = this.cached.get(uuid);
    if (!acc) {
      acc = new this.api.platformAccessory(name, uuid);
      acc.context.key = key;
      this.api.registerPlatformAccessories(PLUGIN, PLATFORM, [acc]);
      this.log.info(`Added tile "${name}".`);
    }
    const { Characteristic, Service } = this.hap;
    acc.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'Dyson')
      .setCharacteristic(Characteristic.Model, 'Pure Hot+Cool Link - Autopilot')
      .setCharacteristic(Characteristic.SerialNumber, `${this.serial}-${key}`)
      .setCharacteristic(Characteristic.FirmwareRevision, version);
    const svc = acc.getService(ServiceType) || acc.addService(ServiceType, name);
    svc.setCharacteristic(Characteristic.Name, name);
    return svc;
  }

  switchTile(wanted, key, name, isOn, onSet) {
    const { Service, Characteristic } = this.hap;
    const svc = this.tile(wanted, key, name, Service.Switch);
    svc.getCharacteristic(Characteristic.On)
      .onGet(() => Boolean(isOn()))
      .onSet(async (v) => {
        try {
          await onSet(Boolean(v));
        } catch (e) {
          this.log.warn(`${name}: ${e.message}`);
          setTimeout(() => this.refreshTiles(), 500);
          throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
      });
    this.services[key] = { svc, isOn };
  }

  refreshTiles() {
    const { Characteristic } = this.hap;
    if (this.activeTimer && this.fan && this.fan.env.sltm === 'OFF') { this.activeTimer = null; this.save(); }
    for (const t of Object.values(this.services)) t.svc.updateCharacteristic(Characteristic.On, Boolean(t.isOn()));
    if (this.purifier) {
      this.purifier.updateCharacteristic(Characteristic.Active, this.brain.boosting ? 1 : 0);
      this.purifier.updateCharacteristic(Characteristic.CurrentAirPurifierState, this.brain.boosting ? 2 : 0);
    }
  }

  async send(data, why) {
    this.log.info(`${why}: ${JSON.stringify(data)}`);
    await this.fan.set(data);
  }

  async run(actions) {
    for (const a of actions) {
      if (a.data) {
        try { await this.send(a.data, a.reason); } catch (e) { this.log.warn(`${a.reason} - not confirmed: ${e.message}`); }
      } else {
        this.log.info(a.reason);
      }
    }
    if (actions.length) { this.save(); this.refreshTiles(); }
  }

  async think() {
    if (!this.fan || !this.fan.connected) return;
    this.fan.refresh();
    await new Promise((r) => setTimeout(r, 2000));
    await this.run(this.brain.step({ state: this.fan.state, env: this.fan.env, now: Date.now() }));
  }
}

module.exports = (api) => {
  api.registerPlatform(PLATFORM, DysonAutopilotPlatform);
};
module.exports.SETTINGS = SETTINGS;
module.exports.TIMERS = TIMERS;
module.exports.powerOn = powerOn;
module.exports.TILE_NAMES = [...SETTINGS, ...TIMERS].map((t) => t.name).concat(['Clean Now', 'Smart Clean', 'Heater Guard']);
