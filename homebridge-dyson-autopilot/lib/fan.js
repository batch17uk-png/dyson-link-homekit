'use strict';
// Local MQTT link to a Dyson Link fan (HP02 = product type 455). Same protocol as dyson.py and the Dyson
// Homebridge plugin: MQTT 3.1 (MQIsdp), username = serial, password = the hashed sticker password.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const mqtt = require('mqtt');

function expand(p) {
  return p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;
}

// Reads ~/.dyson-fan/config.json (written by dyson.py: serial, type, ip, hashed credential).
function loadFanConfig(file = '~/.dyson-fan/config.json') {
  const cfg = JSON.parse(fs.readFileSync(expand(file), 'utf8'));
  for (const k of ['serial', 'type', 'ip', 'credential']) {
    if (!cfg[k]) throw new Error(`${file} has no "${k}" - run: python3 dyson.py setup / find`);
  }
  return cfg;
}

const plain = (v) => (Array.isArray(v) ? v[1] : v);

class Fan extends EventEmitter {
  constructor({ ip, serial, type, credential, port = 1883 }, log = console) {
    super();
    this.ip = ip;
    this.serial = serial;
    this.type = type;
    this.log = log;
    this.state = {};
    this.env = {};
    this.connected = false;
    this.client = mqtt.connect(`mqtt://${ip}:${port}`, {
      username: serial,
      password: credential,
      protocolId: 'MQIsdp',
      protocolVersion: 3,
      clientId: 'autopilot-' + Math.random().toString(16).slice(2, 10), // <= 23 chars
      reconnectPeriod: 10e3,
      connectTimeout: 10e3,
      reconnectOnConnackError: true,
      queueQoSZero: false, // never replay stale commands after a reconnect
    });
    this.client.on('connect', () => {
      this.connected = true;
      this.client.subscribe(`${type}/${serial}/status/current`);
      this.refresh();
      this.emit('online');
    });
    this.client.on('close', () => { if (this.connected) this.emit('offline'); this.connected = false; });
    this.client.on('error', (e) => this.log.debug?.(`MQTT: ${e.message}`));
    this.client.on('message', (_t, payload) => this._onMessage(payload));
  }

  _onMessage(payload) {
    let msg;
    try { msg = JSON.parse(payload.toString()); } catch (e) { return; }
    if (msg.msg === 'CURRENT-STATE' || msg.msg === 'STATE-CHANGE') {
      const ps = msg['product-state'] || {};
      for (const [k, v] of Object.entries(ps)) this.state[k] = plain(v);
      this.emit('state', this.state);
    } else if (msg.msg === 'ENVIRONMENTAL-CURRENT-SENSOR-DATA') {
      this.env = { ...(msg.data || {}) };
      this.emit('env', this.env);
    }
  }

  _publish(obj) {
    this.client.publish(`${this.type}/${this.serial}/command`, JSON.stringify({ time: new Date().toISOString(), ...obj }));
  }

  refresh() {
    if (!this.connected) return;
    this._publish({ msg: 'REQUEST-CURRENT-STATE' });
    this._publish({ msg: 'REQUEST-PRODUCT-ENVIRONMENT-CURRENT-SENSOR-DATA' });
  }

  // Sends a STATE-SET and resolves once the fan reports the new values (or rejects after `timeoutMs`).
  // sltm lives in the sensor data on Link fans, so a timer change is confirmed from there.
  set(data, timeoutMs = 6000) {
    if (!this.connected) return Promise.reject(new Error('fan not connected'));
    const done = () => Object.entries(data).every(([k, v]) => (k === 'sltm' ? this._sltmMatches(v) : this.state[k] === v));
    return new Promise((resolve, reject) => {
      const check = () => { if (done()) { cleanup(); resolve(this.state); } };
      const poll = setInterval(() => this.refresh(), 1500);
      const timer = setTimeout(() => { cleanup(); reject(new Error(`fan did not confirm ${JSON.stringify(data)}`)); }, timeoutMs);
      const cleanup = () => { clearInterval(poll); clearTimeout(timer); this.off('state', check); this.off('env', check); };
      this.on('state', check);
      this.on('env', check);
      this._publish({ msg: 'STATE-SET', 'mode-reason': 'LAPP', data });
      setTimeout(() => this.refresh(), 300);
    });
  }

  _sltmMatches(v) {
    const now = this.env.sltm ?? this.state.sltm;
    if (v === 'OFF') return now === 'OFF';
    // a running timer counts down, so "0030" may already read "0029"
    const want = Number.parseInt(v, 10);
    const got = Number.parseInt(now, 10);
    return Number.isFinite(got) && got <= want && got >= want - 2;
  }

  get timerMinutes() {
    const n = Number.parseInt(this.env.sltm ?? this.state.sltm, 10);
    return Number.isFinite(n) ? n : 0;
  }

  close() {
    this.client.end(true);
  }
}

module.exports = { Fan, loadFanConfig, expand };
