'use strict';
// The relay against the simulated HP02 (../../tests/fakefan.js): one connection up, many clients down.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Fan } = require('../lib/fan');
const { startRelay } = require('../lib/relay');

const FAKE = path.join(__dirname, '..', '..', 'tests', 'fakefan.js');
const SERIAL = 'AB1-UK-CDE1234F';
const CRED = 'hashed-sticker-password';
const FAN_PORT = 18841;
const RELAY_PORT = 18842;
const quiet = { info() {}, warn() {}, debug() {} };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function startFakeFan(dir) {
  const log = path.join(dir, `fan-${Date.now()}.log`);
  const proc = spawn('node', [FAKE, 'lan', '127.0.0.1', String(FAN_PORT), SERIAL, CRED, log], { cwd: path.dirname(FAKE), stdio: 'ignore' });
  for (let i = 0; i < 50 && !(fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('listening')); i++) await wait(100);
  return { proc, log };
}

function client(log = quiet) {
  const fan = new Fan({ ip: '127.0.0.1', port: RELAY_PORT, serial: SERIAL, type: '455', credential: CRED }, log);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('client could not connect to the relay')), 5000);
    fan.once('online', () => { clearTimeout(t); resolve(fan); });
  });
}

test('three clients share ONE connection to the fan; a command from one reaches the fan and all of them see the result', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
  const fanCfg = path.join(dir, 'fan.json');
  fs.writeFileSync(fanCfg, JSON.stringify({ serial: SERIAL, type: '455', ip: '127.0.0.1', credential: CRED }));
  const fake = await startFakeFan(dir);
  const relay = startRelay({ fanConfig: fanCfg, port: RELAY_PORT, upstreamPort: FAN_PORT, log: quiet });
  const clients = [];
  try {
    for (let i = 0; i < 50 && !relay.upstreamConnected; i++) await wait(100);
    assert.ok(relay.upstreamConnected, 'relay reached the fan');
    for (let i = 0; i < 3; i++) clients.push(await client());
    await wait(500);
    for (const c of clients) assert.equal(c.state.fmod, 'OFF', 'every client got the current state');
    await clients[0].set({ oson: 'ON' });
    await wait(300);
    for (const c of clients) assert.equal(c.state.oson, 'ON', 'every client saw the change');
    const auths = fs.readFileSync(fake.log, 'utf8').split('\n').filter(Boolean).map(JSON.parse).filter((e) => e.ev === 'auth');
    assert.equal(auths.length, 1, 'the fan saw exactly one connection');
  } finally {
    for (const c of clients) c.close();
    relay.close();
    fake.proc.kill();
  }
});

test('a wrong login at the relay is refused, and commands are not queued while the fan is away', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
  const fanCfg = path.join(dir, 'fan.json');
  fs.writeFileSync(fanCfg, JSON.stringify({ serial: SERIAL, type: '455', ip: '127.0.0.1', credential: CRED }));
  const relay = startRelay({ fanConfig: fanCfg, port: RELAY_PORT, upstreamPort: FAN_PORT, retrySeconds: 1, log: quiet });
  try {
    const bad = new Fan({ ip: '127.0.0.1', port: RELAY_PORT, serial: SERIAL, type: '455', credential: 'wrong' }, quiet);
    await wait(1500);
    assert.equal(bad.connected, false, 'wrong password refused');
    bad.close();
    const c = await client(); // relay accepts local clients even while the fan is away
    await assert.rejects(c.set({ oson: 'ON' }, 1200), /did not confirm/);
    // the fan comes back: the relay reconnects by itself (re-reading the config), and the old command is NOT replayed
    const fake = await startFakeFan(dir);
    for (let i = 0; i < 60 && !relay.upstreamConnected; i++) await wait(100);
    assert.ok(relay.upstreamConnected, 'relay reconnected');
    await wait(500);
    const cmds = fs.readFileSync(fake.log, 'utf8').split('\n').filter(Boolean).map(JSON.parse).filter((e) => e.ev === 'cmd' && e.msg.msg === 'STATE-SET');
    assert.equal(cmds.length, 0, 'no stale command replayed');
    c.close();
    fake.proc.kill();
  } finally {
    relay.close();
  }
});
