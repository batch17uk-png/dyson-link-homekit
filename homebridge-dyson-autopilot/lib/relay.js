'use strict';
// One connection to the fan, shared by everything on this Mac.
//
// A Dyson Link fan (HP02 seen live, 7 Dec 2026) accepts at most 3 MQTT connections and turns the 4th away
// with "Connection refused: Server unavailable". Two Homebridge plugins per Home use two each, so a second
// Home (or the health check) would be locked out. The relay holds the only connection to the fan and runs a
// tiny local MQTT broker: local clients log in exactly as they would at the fan, commands go up, and every
// state/sensor message the fan sends comes back to all of them.
//
// It re-reads the fan config (~/.dyson-fan/config.json) before every reconnect, so when `dyson.py health`
// finds the fan on a new address, the relay follows it without anything else changing.
const net = require('net');
const mqtt = require('mqtt');
const { loadFanConfig } = require('./fan');

function startRelay({ fanConfig = '~/.dyson-fan/config.json', host = '127.0.0.1', port = 1883, upstreamPort = 1883,
  retrySeconds = 10, log = console } = {}) {
  const aedes = require('aedes')();
  let cfg = loadFanConfig(fanConfig);
  const topics = () => ({ status: `${cfg.type}/${cfg.serial}/status/current`, command: `${cfg.type}/${cfg.serial}/command` });
  let up = null;
  let timer = null;
  let closed = false;

  // Local clients use the fan's own login, so plugins need no changes beyond the address.
  aedes.authenticate = (client, username, password, cb) => {
    const ok = username === cfg.serial && password && password.toString() === cfg.credential;
    if (!ok) { const e = new Error('Auth error'); e.returnCode = 4; return cb(e, false); }
    cb(null, true);
  };
  // Clients may only send commands for this fan (state comes from the fan, never from a client).
  aedes.authorizePublish = (client, packet, cb) => (packet.topic === topics().command ? cb(null) : cb(new Error('not allowed')));
  aedes.on('publish', (packet, client) => {
    if (!client || packet.topic !== topics().command) return;
    if (up && up.connected) up.publish(packet.topic, packet.payload);
    // Not connected: drop it. Replaying stale commands minutes later would surprise people.
  });

  function connectUp() {
    if (closed) return;
    try { cfg = loadFanConfig(fanConfig); } catch (e) { log.warn?.(`relay: ${e.message}`); }
    up = mqtt.connect(`mqtt://${cfg.ip}:${upstreamPort}`, {
      username: cfg.serial, password: cfg.credential, protocolId: 'MQIsdp', protocolVersion: 3,
      clientId: 'relay-' + Math.random().toString(16).slice(2, 10), reconnectPeriod: 0, connectTimeout: 10e3,
      queueQoSZero: false,
    });
    up.on('connect', () => {
      up.subscribe(topics().status);
      log.info?.(`relay: connected to the fan at ${cfg.ip}`);
    });
    up.on('message', (topic, payload) => aedes.publish({ topic, payload, qos: 0, retain: false }, () => {}));
    up.on('error', (e) => log.debug?.(`relay: ${e.message}`));
    up.on('close', () => {
      if (closed || timer) return;
      log.warn?.(`relay: lost the fan; retrying in ${retrySeconds} s`);
      timer = setTimeout(() => { timer = null; up.end(true); connectUp(); }, retrySeconds * 1000);
    });
  }

  const server = net.createServer(aedes.handle);
  server.listen(port, host, () => log.info?.(`relay: listening on ${host}:${port}`));
  connectUp();

  return {
    server,
    get upstreamConnected() { return Boolean(up && up.connected); },
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      if (up) up.end(true);
      server.close();
      aedes.close();
    },
  };
}

module.exports = { startRelay };

// Run as a program: node lib/relay.js [fanConfig] [host] [port]
if (require.main === module) {
  const [fanConfig, host, port] = process.argv.slice(2);
  const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
  const log = { info: (m) => console.log(`${stamp()} ${m}`), warn: (m) => console.log(`${stamp()} ${m}`), debug: () => {} };
  const relay = startRelay({ fanConfig: fanConfig || undefined, host: host || undefined, port: port ? Number(port) : undefined, log });
  const stop = () => { relay.close(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
