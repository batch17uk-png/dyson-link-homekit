'use strict';
// Talks MQTT to the simulated HP02 (../../tests/fakefan.js, aedes) on 127.0.0.1:18831.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Fan } = require('../lib/fan');
const { SETTINGS, TIMERS, powerOn } = require('../index');

const FAKE = path.join(__dirname, '..', '..', 'tests', 'fakefan.js');
const SERIAL = 'AB1-UK-CDE1234F';
const CRED = 'hashed-sticker-password';
const PORT = 18831;

async function withFan(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-'));
  const log = path.join(dir, 'fan.log');
  const envFile = path.join(dir, 'env.json');
  fs.writeFileSync(envFile, '{}');
  const proc = spawn('node', [FAKE, 'lan', '127.0.0.1', String(PORT), SERIAL, CRED, log], {
    cwd: path.dirname(FAKE), env: { ...process.env, FAKEFAN_ENV: envFile }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let fakeOut = '';
  proc.stdout.on('data', (d) => { fakeOut += d; });
  proc.stderr.on('data', (d) => { fakeOut += d; });
  for (let i = 0; i < 50 && !(fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('listening')); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const mqttErrors = [];
  const fan = new Fan({ ip: '127.0.0.1', port: PORT, serial: SERIAL, type: '455', credential: CRED },
    { debug: (m) => mqttErrors.push(m) });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        const fanLog = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').slice(-600) : '(no fan log)';
        reject(new Error(`no connect. fakefan said: ${fakeOut.slice(-800) || '(nothing)'} | fan log: ${fanLog} | mqtt: ${mqttErrors.slice(-3).join('; ')}`));
      }, 5000);
      fan.once('online', () => { clearTimeout(t); resolve(); });
    });
    await new Promise((r) => setTimeout(r, 500));
    await fn(fan, { envFile, log });
  } finally {
    fan.close();
    proc.kill();
  }
}

test('connects with the hashed credential, reads state and sensors, short client id', async () => {
  await withFan(async (fan, { log }) => {
    assert.equal(fan.state.fmod, 'OFF');
    assert.equal(fan.env.pact, '0003');
    const conn = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse).find((e) => e.ev === 'auth');
    assert.equal(conn.ok, true);
    assert.ok(conn.clientId.length <= 23);
  });
});

test('every settings tile maps to a value the fan accepts and confirms', async () => {
  await withFan(async (fan) => {
    for (const s of SETTINGS) {
      for (const v of [true, false]) {
        const data = s.data(v, fan.state);
        if (!data) continue; // e.g. Auto off while already not in auto
        await fan.set(data);
        assert.equal(s.on(fan.state), v, `${s.name} -> ${v}`);
      }
    }
  });
});

test('Auto Mode from OFF does not bring the heater back', async () => {
  await withFan(async (fan) => {
    await fan.set({ hmod: 'HEAT' });
    const data = SETTINGS.find((s) => s.key === 'auto').data(true, fan.state);
    assert.deepEqual(data, { hmod: 'OFF', fmod: 'AUTO' });
    await fan.set(data);
    assert.equal(fan.state.hmod, 'OFF');
  });
});

test('30 minute timer: fan on (heat stays off), sltm shows in sensor data, cancel clears it', async () => {
  await withFan(async (fan) => {
    const t = TIMERS[0];
    const data = powerOn(fan.state, { fmod: 'FAN', sltm: String(t.minutes).padStart(4, '0') });
    await fan.set(data);
    assert.equal(fan.state.fmod, 'FAN');
    assert.equal(fan.timerMinutes, 30);
    await fan.set({ sltm: 'OFF' });
    assert.equal(fan.timerMinutes, 0);
  });
});

test('dirty air from the fan reaches the brain inputs', async () => {
  await withFan(async (fan, { envFile }) => {
    fs.writeFileSync(envFile, JSON.stringify({ pact: '0008', vact: '0001' }));
    fan.refresh();
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(fan.env.pact, '0008');
  });
});

test('a value the fan never confirms is reported, not assumed', async () => {
  await withFan(async (fan) => {
    await assert.rejects(fan.set({ fnsp: '0099' }, 1500), /did not confirm/);
  });
});

test('Shutdown and Eco Mode commands are accepted and confirmed by the fan', async () => {
  const { Brain } = require('../lib/brain');
  await withFan(async (fan) => {
    const b = new Brain();
    await fan.set({ fmod: 'FAN', fnsp: '0006', hmod: 'HEAT', hmax: '2980', oson: 'ON', rhtm: 'ON' });
    const [eco] = b.setEco(true, fan.state);
    await fan.set(eco.data);
    assert.equal(fan.state.nmod, 'ON');
    assert.equal(fan.state.fmod, 'AUTO');
    assert.equal(fan.state.hmax, '2930');
    const [ecoOff] = b.setEco(false, fan.state);
    await fan.set(ecoOff.data);
    assert.equal(fan.state.hmax, '2980');
    assert.equal(fan.state.fmod, 'FAN');
    for (const a of b.setShutdown(true, fan.state)) await fan.set(a.data);
    for (const [k, v] of Object.entries({ fmod: 'OFF', hmod: 'OFF', oson: 'OFF', rhtm: 'OFF' })) assert.equal(fan.state[k], v, k);
    assert.equal(fan.timerMinutes, 0);
    const [back] = b.setShutdown(false, fan.state);
    await fan.set(back.data);
    assert.equal(fan.state.rhtm, 'ON');
    assert.equal(fan.state.fmod, 'OFF');
  });
});

// 7 Dec 2026, live: one STATE-SET {fmod OFF, hmod OFF, oson OFF, sltm OFF, rhtm OFF} switched the fan off but
// left hmod HEAT, so Shutdown was "not confirmed", the undo re-armed Smart Clean, and it woke the fan, heating.
test('Shutdown of a running, heating fan goes through on the real path: fan off, heater off, Smart Clean paused', async () => {
  const { DysonAutopilotPlatform } = require('../index');
  await withFan(async (fan) => {
    await fan.set({ fmod: 'FAN', fnsp: '0007', hmod: 'HEAT', oson: 'ON', rhtm: 'ON' });
    // the simulated fan behaves like the real one: an "off" message does not change the heater setting
    await assert.rejects(fan.set({ fmod: 'OFF', hmod: 'OFF' }, 1500), /did not confirm/);
    assert.equal(fan.state.hmod, 'HEAT');
    await fan.set({ fmod: 'FAN', fnsp: '0007' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-sd-'));
    const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
    const p = new DysonAutopilotPlatform(quietLog, {}, { on() {}, hap: {}, user: { storagePath: () => dir } });
    p.fan = fan;
    p.refreshTiles = () => {};
    await p.undoable(() => p.brain.setShutdown(true, fan.state));
    for (const [k, v] of Object.entries({ fmod: 'OFF', hmod: 'OFF', oson: 'OFF', rhtm: 'OFF' })) assert.equal(fan.state[k], v, k);
    assert.ok(p.brain.mem.shutdown, 'Shutdown stays on');
    assert.equal(p.brain.mem.boostEnabled, false, 'Smart Clean paused');
  });
});

test('a Shutdown or Eco tap the fan never confirms leaves the brain as it was (the real undoable path)', async () => {
  const { DysonAutopilotPlatform } = require('../index');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-undo-'));
  const api = { on() {}, hap: {}, user: { storagePath: () => dir } };
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  const p = new DysonAutopilotPlatform(log, {}, api);
  p.fan = { state: { fmod: 'FAN', hmod: 'HEAT', hmax: '2990', nmod: 'OFF', rhtm: 'ON' }, env: {}, timerMinutes: 0,
    set: () => Promise.reject(new Error('fan not connected')) };
  const before = JSON.stringify(p.brain.mem);
  await assert.rejects(p.undoable(() => p.brain.setShutdown(true, p.fan.state)), /not connected/);
  assert.equal(JSON.stringify(p.brain.mem), before);
  await assert.rejects(p.undoable(() => p.brain.setEco(true, p.fan.state)), /not connected/);
  assert.equal(p.brain.mem.eco, null);
  // a best-effort step that fails (heater, swing, timer, sensors) does not stop the fan going off
  p.fan.set = (data) => ('fmod' in data ? Promise.resolve({}) : Promise.reject(new Error('fan did not confirm')));
  await p.undoable(() => p.brain.setShutdown(true, p.fan.state));
  assert.ok(p.brain.mem.shutdown);
});

// A stand-in for Homebridge's API, enough to run start() and see which tiles get registered.
function fakeApi(dir) {
  const registered = [];
  const svc = () => {
    const chain = { onGet: () => chain, onSet: () => chain };
    const s = { setCharacteristic: () => s, getCharacteristic: () => chain, updateCharacteristic: () => s };
    return s;
  };
  class PlatformAccessory {
    constructor(name, uuid) { this.displayName = name; this.UUID = uuid; this.context = {}; this.svcs = {}; }
    getService(t) { return t === 'Info' ? svc() : this.svcs[t]; }
    addService(t) { this.svcs[t] = svc(); return this.svcs[t]; }
  }
  const api = {
    on() {}, user: { storagePath: () => dir }, platformAccessory: PlatformAccessory,
    registerPlatformAccessories: (_p, _n, accs) => registered.push(...accs.map((a) => a.displayName)),
    unregisterPlatformAccessories() {},
    hap: { uuid: { generate: (s) => s }, Service: { AccessoryInformation: 'Info', Switch: 'Switch', AirPurifier: 'AirPurifier' },
      Characteristic: {}, HAPStatus: {}, HapStatusError: Error },
  };
  return { api, registered };
}

test('controls-only copy (for Molly) gets the 7 direct controls and none of the brain tiles', () => {
  const { DysonAutopilotPlatform } = require('../index');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-co-'));
  const fanCfg = path.join(dir, 'fan.json');
  fs.writeFileSync(fanCfg, JSON.stringify({ serial: SERIAL, type: '455', ip: '127.0.0.1', credential: CRED }));
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  const names = {};
  for (const controlsOnly of [false, true]) {
    const { api, registered } = fakeApi(dir);
    const p = new DysonAutopilotPlatform(log, { name: 'Dyson Controls (Molly)', fanConfig: fanCfg, port: 1, controlsOnly }, api);
    p.start();
    p.fan.close();
    if (p.tick) clearInterval(p.tick);
    names[controlsOnly] = registered;
    if (controlsOnly) assert.match(p.memFile, /dyson-autopilot-dyson-controls-molly\.json$/);
  }
  assert.equal(names.false.length, 12);
  assert.deepEqual(names.true, ['Swing', 'Night Mode', 'Jet Focus', 'Auto Mode', 'Live Sensors', '30 Min Timer', '1 Hour Timer']);
  for (const brainTile of ['Smart Clean', 'Heater Guard', 'Eco Mode', 'Shutdown', 'Clean Now']) assert.ok(!names.true.includes(brainTile));
});
