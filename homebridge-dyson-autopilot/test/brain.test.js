'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Brain, inQuietHours } = require('../lib/brain');

const DAY = new Date(2026, 10, 30, 14, 0).getTime(); // 14:00 local
const NIGHT = new Date(2026, 10, 30, 23, 30).getTime(); // 23:30 local
const MIN = 60e3;
const env = (p, v = 0) => ({ pact: String(p).padStart(4, '0'), vact: String(v).padStart(4, '0') });
const off = { fmod: 'OFF', fnsp: '0003', nmod: 'OFF', hmod: 'OFF', oson: 'OFF' };

test('dirty air twice wakes an off fan at speed 7, clean air twice puts it back off', () => {
  const b = new Brain();
  assert.deepEqual(b.step({ state: off, env: env(6), now: DAY }), []); // one reading is not enough
  const [start] = b.step({ state: off, env: env(6), now: DAY + MIN });
  assert.deepEqual(start.data, { hmod: 'OFF', fmod: 'FAN', fnsp: '0007' }); // waking it never brings the heater back
  assert.equal(b.boosting, true);
  const running = { ...off, fmod: 'FAN', fnsp: '0007' };
  assert.deepEqual(b.step({ state: running, env: env(2), now: DAY + 2 * MIN }), []);
  const [end] = b.step({ state: running, env: env(1), now: DAY + 3 * MIN });
  assert.deepEqual(end.data, { fmod: 'OFF' }); // fnsp is not sent with OFF
  assert.equal(b.boosting, false);
});

test('fumes (vact) count too, and a manual speed-3 fan is restored to speed 3', () => {
  const b = new Brain();
  const s3 = { ...off, fmod: 'FAN', fnsp: '0003' };
  b.step({ state: s3, env: env(0, 7), now: DAY });
  const [start] = b.step({ state: s3, env: env(0, 7), now: DAY + MIN });
  assert.deepEqual(start.data, { fmod: 'FAN', fnsp: '0007' });
  const running = { ...s3, fnsp: '0007' };
  b.step({ state: running, env: env(0, 0), now: DAY + 2 * MIN });
  const [end] = b.step({ state: running, env: env(0, 0), now: DAY + 3 * MIN });
  assert.deepEqual(end.data, { fmod: 'FAN', fnsp: '0003' });
});

test('at night the boost is quiet (night mode, speed 4) and night mode is put back', () => {
  const b = new Brain();
  b.step({ state: off, env: env(8), now: NIGHT });
  const [start] = b.step({ state: off, env: env(8), now: NIGHT + MIN });
  assert.deepEqual(start.data, { hmod: 'OFF', fmod: 'FAN', fnsp: '0004', nmod: 'ON' });
  const running = { ...off, fmod: 'FAN', fnsp: '0004', nmod: 'ON' };
  b.step({ state: running, env: env(0), now: NIGHT + 2 * MIN });
  const [end] = b.step({ state: running, env: env(0), now: NIGHT + 3 * MIN });
  assert.deepEqual(end.data, { fmod: 'OFF', nmod: 'OFF' });
});

test('if someone changes the fan mid-boost, the brain backs off and restores nothing', () => {
  const b = new Brain();
  b.step({ state: off, env: env(6), now: DAY });
  b.step({ state: off, env: env(6), now: DAY + MIN });
  const touched = { ...off, fmod: 'FAN', fnsp: '0002' };
  const [handback] = b.step({ state: touched, env: env(6), now: DAY + 2 * MIN });
  assert.equal(handback.data, null);
  assert.equal(b.boosting, false);
  assert.deepEqual(b.step({ state: touched, env: env(1), now: DAY + 3 * MIN }), []);
});

test('Auto mode is left to Dyson, and a fan already at speed 9 is left alone', () => {
  const b = new Brain();
  const auto = { ...off, fmod: 'AUTO', fnsp: 'AUTO' };
  b.step({ state: auto, env: env(9), now: DAY });
  assert.deepEqual(b.step({ state: auto, env: env(9), now: DAY + MIN }), []);
  const fast = { ...off, fmod: 'FAN', fnsp: '0009' };
  assert.deepEqual(b.step({ state: fast, env: env(9), now: DAY + 2 * MIN }), []);
});

test('boost stops after 30 minutes even if the air stays dirty', () => {
  const b = new Brain();
  b.step({ state: off, env: env(9), now: DAY });
  b.step({ state: off, env: env(9), now: DAY + MIN });
  const running = { ...off, fmod: 'FAN', fnsp: '0007' };
  assert.deepEqual(b.step({ state: running, env: env(9), now: DAY + 20 * MIN }), []);
  const [end] = b.step({ state: running, env: env(9), now: DAY + 31 * MIN });
  assert.deepEqual(end.data, { fmod: 'OFF' });
  assert.match(end.reason, /30 min limit/);
});

test('switching Clean Air Boost off mid-boost puts the fan back; while off, no boost starts', () => {
  const b = new Brain();
  b.step({ state: off, env: env(6), now: DAY });
  b.step({ state: off, env: env(6), now: DAY + MIN });
  const running = { ...off, fmod: 'FAN', fnsp: '0007' };
  const [end] = b.setBoostEnabled(false, running);
  assert.deepEqual(end.data, { fmod: 'OFF' });
  b.step({ state: off, env: env(9), now: DAY + 2 * MIN });
  assert.deepEqual(b.step({ state: off, env: env(9), now: DAY + 3 * MIN }), []);
});

test('sensors reading OFF/INIT make no decision', () => {
  const b = new Brain();
  for (let i = 0; i < 4; i++) assert.deepEqual(b.step({ state: off, env: { pact: 'OFF', vact: 'INIT' }, now: DAY + i * MIN }), []);
});

test('Heater Guard: heater off after 2 h of heating; fan keeps running; clock resets when heat stops', () => {
  const b = new Brain();
  const heating = { ...off, fmod: 'FAN', hmod: 'HEAT' };
  assert.deepEqual(b.step({ state: heating, env: env(1), now: DAY }), []);
  assert.deepEqual(b.step({ state: heating, env: env(1), now: DAY + 119 * MIN }), []);
  const [cut] = b.step({ state: heating, env: env(1), now: DAY + 120 * MIN });
  assert.deepEqual(cut.data, { hmod: 'OFF' });
  const b2 = new Brain();
  b2.step({ state: heating, env: env(1), now: DAY });
  b2.step({ state: { ...heating, hmod: 'OFF' }, env: env(1), now: DAY + 60 * MIN }); // heat stopped: reset
  assert.deepEqual(b2.step({ state: heating, env: env(1), now: DAY + 130 * MIN }), []);
});

test('Heater Guard off = no cut; fan OFF with hmod HEAT is not heating', () => {
  const b = new Brain();
  b.setGuardEnabled(false);
  const heating = { ...off, fmod: 'FAN', hmod: 'HEAT' };
  b.step({ state: heating, env: env(1), now: DAY });
  assert.deepEqual(b.step({ state: heating, env: env(1), now: DAY + 300 * MIN }), []);
  const b2 = new Brain();
  b2.step({ state: { ...off, hmod: 'HEAT' }, env: env(1), now: DAY });
  assert.deepEqual(b2.step({ state: { ...off, hmod: 'HEAT' }, env: env(1), now: DAY + 300 * MIN }), []);
});

test('quiet hours wrap past midnight', () => {
  const o = { quietStart: '22:00', quietEnd: '07:00' };
  assert.equal(inQuietHours(new Date(2026, 0, 1, 23, 0).getTime(), o), true);
  assert.equal(inQuietHours(new Date(2026, 0, 1, 6, 59).getTime(), o), true);
  assert.equal(inQuietHours(new Date(2026, 0, 1, 7, 0).getTime(), o), false);
  assert.equal(inQuietHours(new Date(2026, 0, 1, 12, 0).getTime(), o), false);
});

test('memory survives a restart (a running boost still ends and restores)', () => {
  const b = new Brain();
  b.step({ state: off, env: env(6), now: DAY });
  b.step({ state: off, env: env(6), now: DAY + MIN });
  const b2 = new Brain({}, JSON.parse(JSON.stringify(b.mem)));
  const running = { ...off, fmod: 'FAN', fnsp: '0007' };
  b2.step({ state: running, env: env(0), now: DAY + 2 * MIN });
  const [end] = b2.step({ state: running, env: env(0), now: DAY + 3 * MIN });
  assert.deepEqual(end.data, { fmod: 'OFF' });
});

test('Clean Now from OFF: deep clean at speed 7 (heater kept off), ignores clean air, ends after 30 min', () => {
  const b = new Brain();
  const [start] = b.startManualBoost({ ...off, hmod: 'HEAT' }, DAY);
  assert.deepEqual(start.data, { hmod: 'OFF', fmod: 'FAN', fnsp: '0007' });
  const running = { ...off, fmod: 'FAN', fnsp: '0007' };
  for (let i = 1; i <= 5; i++) assert.deepEqual(b.step({ state: running, env: env(0), now: DAY + i * MIN }), []);
  const [end] = b.step({ state: running, env: env(0), now: DAY + 31 * MIN });
  assert.deepEqual(end.data, { fmod: 'OFF', hmod: 'OFF' });
  assert.match(end.reason, /Clean Now: 30 min/);
});

test('Clean Now from Auto mode returns to Auto; switching it off ends early', () => {
  const b = new Brain();
  b.startManualBoost({ ...off, fmod: 'AUTO', fnsp: 'AUTO' }, DAY);
  const [end] = b.stopBoost({ ...off, fmod: 'FAN', fnsp: '0007' });
  assert.deepEqual(end.data, { fmod: 'AUTO' });
  assert.equal(b.boosting, false);
});

test('a boost still times out while the sensors read OFF', () => {
  const b = new Brain();
  b.startManualBoost(off, DAY);
  const running = { ...off, fmod: 'FAN', fnsp: '0007' };
  const [end] = b.step({ state: running, env: { pact: 'OFF', vact: 'OFF' }, now: DAY + 31 * MIN });
  assert.deepEqual(end.data, { fmod: 'OFF', hmod: 'OFF' }); // started from off: heater stays off
});

test('tile names are short enough to read on an iPhone tile, and unique', () => {
  const { TILE_NAMES } = require('../index');
  assert.equal(TILE_NAMES.length, 12);
  assert.equal(new Set(TILE_NAMES).size, 12);
  for (const n of TILE_NAMES) {
    assert.ok(n.length <= 12, `"${n}" is ${n.length} characters`);
    assert.ok(!/dyson/i.test(n), `"${n}" still says Dyson`);
  }
});

const { heatTarget } = require('../lib/brain');

test('heat targets are kelvin x 10: 20 °C is 2930', () => {
  assert.equal(heatTarget(20), '2930');
  assert.equal(heatTarget(24), '2970');
});

test('Eco Mode on: night mode, manual fan to Auto, heater target capped at 20 °C; off puts it all back', () => {
  const b = new Brain();
  const warm = { ...off, fmod: 'FAN', fnsp: '0007', hmod: 'HEAT', hmax: '2970', nmod: 'OFF' };
  const [on] = b.setEco(true, warm);
  assert.deepEqual(on.data, { nmod: 'ON', fmod: 'AUTO', hmax: '2930' });
  const eco = { ...warm, nmod: 'ON', fmod: 'AUTO', hmax: '2930' };
  const [offA] = b.setEco(false, eco);
  assert.deepEqual(offA.data, { nmod: 'OFF', fmod: 'FAN', hmax: '2970' });
  assert.equal(b.mem.eco, null);
});

test('Eco Mode keeps capping the heater if someone raises it, and leaves alone what you changed', () => {
  const b = new Brain();
  b.setEco(true, { ...off, fmod: 'AUTO', hmod: 'OFF', hmax: '2900', nmod: 'OFF' });
  const raised = { ...off, fmod: 'AUTO', hmod: 'HEAT', hmax: '2990', nmod: 'ON' };
  const acts = b.step({ state: raised, env: env(1), now: DAY });
  assert.deepEqual(acts.find((a) => a.data && a.data.hmax).data, { hmax: '2930' });
  // you turned night mode off yourself while Eco was on: Eco-off does not switch it back
  const [offA] = b.setEco(false, { ...raised, hmax: '2930', nmod: 'OFF' });
  assert.equal(offA.data, null);
});

test('Smart Clean in Eco Mode cleans quietly (night mode, speed 4) even in the daytime', () => {
  const b = new Brain();
  b.setEco(true, { ...off, nmod: 'OFF' });
  const ecoOff = { ...off, nmod: 'ON' };
  b.step({ state: ecoOff, env: env(7), now: DAY });
  const [start] = b.step({ state: ecoOff, env: env(7), now: DAY + MIN });
  assert.deepEqual(start.data, { hmod: 'OFF', fmod: 'FAN', fnsp: '0004', nmod: 'ON' });
});

test('Shutdown: everything off, Smart Clean paused, and nothing wakes the fan', () => {
  const b = new Brain();
  const running = { ...off, fmod: 'FAN', fnsp: '0005', hmod: 'HEAT', oson: 'ON', rhtm: 'ON' };
  const [settings, fanOff] = b.setShutdown(true, running);
  assert.deepEqual(settings.data, { hmod: 'OFF', oson: 'OFF', sltm: 'OFF', rhtm: 'OFF' });
  assert.deepEqual(fanOff.data, { fmod: 'OFF' });
  assert.equal(b.mem.boostEnabled, false);
  const dead = { ...off, rhtm: 'OFF' };
  for (let i = 0; i < 5; i++) assert.deepEqual(b.step({ state: dead, env: env(9), now: DAY + i * MIN }), []);
  assert.equal(b.boosting, false);
});

test('Shutdown off brings back Smart Clean and Live Sensors but leaves the fan off', () => {
  const b = new Brain();
  b.setShutdown(true, { ...off, rhtm: 'ON' });
  const [back] = b.setShutdown(false, { ...off, rhtm: 'OFF' });
  assert.deepEqual(back.data, { rhtm: 'ON' });
  assert.equal(b.mem.boostEnabled, true);
  assert.equal(b.mem.shutdown, null);
});

test('switching the fan on by hand releases Shutdown; a running clean is dropped by Shutdown', () => {
  const b = new Brain();
  b.startManualBoost(off, DAY);
  b.setShutdown(true, { ...off, fmod: 'FAN', fnsp: '0007', rhtm: 'ON' });
  assert.equal(b.boosting, false);
  const [rel] = b.step({ state: { ...off, fmod: 'FAN', rhtm: 'OFF' }, env: env(1), now: DAY + MIN });
  assert.match(rel.reason, /Shutdown released/);
  assert.deepEqual(rel.data, { rhtm: 'ON' });
  assert.equal(b.mem.shutdown, null);
});

test('Shutdown remembers Smart Clean was off and keeps it off afterwards', () => {
  const b = new Brain();
  b.setBoostEnabled(false, off);
  b.setShutdown(true, { ...off, rhtm: 'OFF' });
  const [back] = b.setShutdown(false, off);
  assert.equal(back.data, null);
  assert.equal(b.mem.boostEnabled, false);
});

test('a step without a fresh reading (env null) never counts towards Smart Clean', () => {
  const b = new Brain();
  b.step({ state: off, env: env(8), now: DAY });
  for (let i = 1; i <= 4; i++) assert.deepEqual(b.step({ state: off, env: null, now: DAY + i * 10e3 }), []);
  assert.equal(b.boosting, false);
  const [start] = b.step({ state: off, env: env(8), now: DAY + 2 * MIN });
  assert.ok(start && start.data, 'the second real reading starts it');
});

// 7 Dec 2026, live: the fan was switched off by hand at 20:09 mid-clean; Smart Clean handed the boost back and
// switched it on again 26 s later (air level 7), and again after 20:10. Off by hand has to stick.
test('switching the fan off yourself sticks: Smart Clean waits until the air has cleared', () => {
  const b = new Brain();
  b.step({ state: off, env: env(7), now: DAY });
  b.step({ state: off, env: env(7), now: DAY + MIN });
  assert.equal(b.boosting, true);
  b.step({ state: { ...off, fmod: 'FAN', fnsp: '0007' }, env: env(7), now: DAY + 2 * MIN });
  const out = b.step({ state: off, env: env(7), now: DAY + 3 * MIN }); // switched off by hand
  assert.ok(out.every((a) => a.data === null), 'nothing is sent to the fan');
  assert.equal(b.boosting, false);
  for (let i = 4; i < 30; i++) assert.deepEqual(b.step({ state: off, env: env(8), now: DAY + i * MIN }), [], `minute ${i}`);
  // the air clears, then a new spell of dirty air wakes it as before
  b.step({ state: off, env: env(2), now: DAY + 31 * MIN });
  b.step({ state: off, env: env(2), now: DAY + 32 * MIN });
  b.step({ state: off, env: env(7), now: DAY + 40 * MIN });
  const [again] = b.step({ state: off, env: env(7), now: DAY + 41 * MIN });
  assert.ok(again && again.data && again.data.fmod === 'FAN', 'a new spell of dirty air wakes the fan');
});

test('switching off when nothing is cleaning also sticks while the air is dirty', () => {
  const b = new Brain();
  const s5 = { ...off, fmod: 'FAN', fnsp: '0005' };
  b.step({ state: s5, env: env(4), now: DAY });
  const [note] = b.step({ state: off, env: env(4), now: DAY + MIN });
  assert.equal(note.data, null);
  assert.match(note.reason, /until the air has cleared/);
  for (let i = 2; i < 10; i++) assert.deepEqual(b.step({ state: off, env: env(7), now: DAY + i * MIN }), []);
});

test('switching off in clean air does not stop Smart Clean waking the fan later', () => {
  const b = new Brain();
  const s5 = { ...off, fmod: 'FAN', fnsp: '0005' };
  b.step({ state: s5, env: env(1), now: DAY });
  b.step({ state: off, env: env(1), now: DAY + MIN });
  b.step({ state: off, env: env(8), now: DAY + 60 * MIN });
  const [start] = b.step({ state: off, env: env(8), now: DAY + 61 * MIN });
  assert.ok(start && start.data && start.data.fmod === 'FAN');
});

test('turning the fan down mid-clean is respected for the rest of that spell of dirty air', () => {
  const b = new Brain();
  b.step({ state: off, env: env(6), now: DAY });
  b.step({ state: off, env: env(6), now: DAY + MIN });
  const touched = { ...off, fmod: 'FAN', fnsp: '0002' };
  b.step({ state: touched, env: env(6), now: DAY + 2 * MIN });
  for (let i = 3; i < 10; i++) assert.deepEqual(b.step({ state: touched, env: env(7), now: DAY + i * MIN }), []);
});

// 7 Dec 2026, live: "30 min limit reached; fan put back" and a new clean in the same second, twice.
test('after the 30-minute limit Smart Clean does not start again until the air has cleared', () => {
  const b = new Brain();
  const s5 = { ...off, fmod: 'FAN', fnsp: '0005' };
  b.step({ state: s5, env: env(9), now: DAY });
  b.step({ state: s5, env: env(9), now: DAY + MIN });
  const running = { ...s5, fnsp: '0007' };
  const [end] = b.step({ state: running, env: env(9), now: DAY + 32 * MIN });
  assert.deepEqual(end.data, { fmod: 'FAN', fnsp: '0005' });
  for (let i = 33; i < 60; i++) assert.deepEqual(b.step({ state: s5, env: env(9), now: DAY + i * MIN }), [], `minute ${i}`);
  b.step({ state: s5, env: env(1), now: DAY + 61 * MIN });
  b.step({ state: s5, env: env(1), now: DAY + 62 * MIN });
  b.step({ state: s5, env: env(8), now: DAY + 70 * MIN });
  const [again] = b.step({ state: s5, env: env(8), now: DAY + 71 * MIN });
  assert.deepEqual(again.data, { fmod: 'FAN', fnsp: '0007' });
});

test('arming Smart Clean again lets it act straight away', () => {
  const b = new Brain();
  const s5 = { ...off, fmod: 'FAN', fnsp: '0005' };
  b.step({ state: s5, env: env(7), now: DAY });
  b.step({ state: off, env: env(7), now: DAY + MIN }); // off by hand: waiting
  b.setBoostEnabled(false, off);
  b.setBoostEnabled(true, off);
  const [start] = b.step({ state: off, env: env(7), now: DAY + 2 * MIN });
  assert.ok(start && start.data && start.data.fmod === 'FAN');
});

// 7 Dec 2026, live: Smart Clean woke the fan with hmod still HEAT and it heated to 30 °C again.
test('Smart Clean never brings the heater back when it wakes the fan', () => {
  const b = new Brain();
  const heatOff = { ...off, hmod: 'HEAT' }; // the fan keeps hmod HEAT while it is switched off
  b.step({ state: heatOff, env: env(7), now: DAY });
  const [start] = b.step({ state: heatOff, env: env(7), now: DAY + MIN });
  assert.equal(start.data.hmod, 'OFF');
  assert.equal(start.data.fmod, 'FAN');
  const b2 = new Brain();
  const heatOn = { ...off, fmod: 'FAN', fnsp: '0003', hmod: 'HEAT' }; // already running and heating: your choice
  b2.step({ state: heatOn, env: env(7), now: DAY });
  const [s2] = b2.step({ state: heatOn, env: env(7), now: DAY + MIN });
  assert.deepEqual(s2.data, { fmod: 'FAN', fnsp: '0007' });
});

// 7 Dec 2026, live: one message {fmod OFF, hmod OFF, ...} switched the fan off but left hmod HEAT, so the fan
// never confirmed, the undo re-armed Smart Clean, and it woke the fan, heating. Settings first, then off.
test('Shutdown of a running fan: settings first (best effort), then the fan off', () => {
  const b = new Brain();
  const running = { ...off, fmod: 'FAN', fnsp: '0005', hmod: 'HEAT', oson: 'ON', rhtm: 'ON' };
  const acts = b.setShutdown(true, running);
  assert.equal(acts.length, 2);
  assert.deepEqual(acts[0].data, { hmod: 'OFF', oson: 'OFF', sltm: 'OFF', rhtm: 'OFF' });
  assert.equal(acts[0].optional, true);
  assert.deepEqual(acts[1].data, { fmod: 'OFF' });
  assert.ok(!acts[1].optional);
});

test('Shutdown of a fan that is already off only asks for the sensors off, and pauses Smart Clean', () => {
  const b = new Brain();
  const acts = b.setShutdown(true, { ...off, rhtm: 'ON' });
  assert.equal(acts.length, 1);
  assert.deepEqual(acts[0].data, { rhtm: 'OFF' });
  assert.equal(acts[0].optional, true);
  assert.equal(b.mem.boostEnabled, false);
  const b2 = new Brain();
  const [only] = b2.setShutdown(true, { ...off, rhtm: 'OFF' });
  assert.equal(only.data, null);
});
