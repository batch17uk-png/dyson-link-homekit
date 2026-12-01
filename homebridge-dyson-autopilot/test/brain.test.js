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
  assert.deepEqual(start.data, { fmod: 'FAN', fnsp: '0007' });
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
  assert.deepEqual(start.data, { fmod: 'FAN', fnsp: '0004', nmod: 'ON' });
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
  assert.equal(TILE_NAMES.length, 10);
  assert.equal(new Set(TILE_NAMES).size, 10);
  for (const n of TILE_NAMES) {
    assert.ok(n.length <= 12, `"${n}" is ${n.length} characters`);
    assert.ok(!/dyson/i.test(n), `"${n}" still says Dyson`);
  }
});
