// Simulated Dyson Pure Hot+Cool Link (HP02 / 455) for testing.
// Uses aedes (an independent MQTT broker implementation) and mimics the fan's topics/messages.
// Usage: node fakefan.js <mode lan|ap> <host> <port> <serial> <acceptedPassword>[,<another>] <logfile>
const fs = require('fs');
const net = require('net');
const aedes = require('aedes')();

const [mode, host, port, serial, passwords, logfile] = process.argv.slice(2);
const TYPE = '455';
const accepted = passwords.split(',');
const log = (o) => fs.appendFileSync(logfile, JSON.stringify(o) + '\n');

let state = {
  fmod: 'OFF', fnst: 'OFF', fnsp: '0004', qtar: '0003', oson: 'OFF', rhtm: 'ON', filf: '2087',
  ercd: 'NONE', nmod: 'OFF', wacd: 'NONE', hmod: 'HEAT', hmax: '2950', hsta: 'OFF', ffoc: 'ON', tilt: 'OK',
};
const VALID = {
  fmod: /^(OFF|FAN|AUTO)$/, fnsp: /^(00(0[1-9]|10)|AUTO)$/, oson: /^(ON|OFF)$/, nmod: /^(ON|OFF)$/,
  hmod: /^(HEAT|OFF)$/, hmax: /^(2[7-9]\d\d|30\d\d|310\d)$/, ffoc: /^(ON|OFF)$/, sltm: /^(OFF|0\d\d\d)$/,
  rhtm: /^(ON|OFF)$/, qtar: /^000[1-4]$/, fdir: /^(ON|OFF)$/, auto: /^(ON|OFF)$/, rstf: /^RSTF$/,
};

aedes.authenticate = (client, username, password, cb) => {
  const pw = password ? password.toString() : '';
  const ok = username === serial && accepted.includes(pw) && client.id.length <= 23;
  log({ ev: 'auth', clientId: client.id, username, ok, pwKind: accepted.indexOf(pw) });
  if (!ok) { const e = new Error('Auth error'); e.returnCode = 4; return cb(e, false); }
  cb(null, true);
};
aedes.on('client', (c) => log({ ev: 'connect', clientId: c.id, version: c.version }));

let apJoin = null;
const reply = (topic, obj) => aedes.publish({ topic, payload: Buffer.from(JSON.stringify(obj)), qos: 0, retain: false }, () => {});
const now = () => new Date().toISOString();

aedes.on('publish', (packet, client) => {
  if (!client) return; // our own replies
  const topic = packet.topic;
  let msg;
  try { msg = JSON.parse(packet.payload.toString()); } catch (e) { log({ ev: 'bad-json', topic }); return; }
  log({ ev: 'cmd', topic, qos: packet.qos, msg });

  if ((mode === 'ap' || mode === 'ap-drop' || mode === 'ap-noauth') && topic === `${TYPE}/initialconnection/command`) {
    if (mode === 'ap-drop' && msg.msg === 'JOIN-NETWORK') setTimeout(() => { log({ ev: 'ap-dropped' }); client.close(); }, 30);
    // Mimics the live HP02 seen twice on 2026-11-30: JOIN-NETWORK -> status connecting / phase awaiting-auth
    // (echoing requestId), and it stays there; CLOSE-ACCESS-POINT during awaiting-auth -> status error.
    // Modes 'ap'/'ap-noauth': per adrian-bl/dyslink the app's AUTHORISE-USER-REQUEST is what it waits for. In 'ap'
    // that moves it on (phase name 'awaiting-close' is an ASSUMPTION — the real one is unknown); 'ap-noauth'
    // ignores it, i.e. the live behaviour if AUTHORISE turns out not to be the missing piece.
    const st = `${TYPE}/initialconnection/status`;
    if ((mode === 'ap' || mode === 'ap-noauth') && msg.msg === 'JOIN-NETWORK') {
      apJoin = { req: msg.requestId, authorised: false };
      reply(st, { msg: 'CONNECTION-STATUS', time: now(), status: 'connecting', phase: 'awaiting-auth', requestId: msg.requestId });
    }
    if (mode === 'ap' && msg.msg === 'AUTHORISE-USER-REQUEST' && apJoin) {
      const good = msg.requestId === apJoin.req && msg.id === '00000000-0000-0000-0000-000000000000';
      log({ ev: good ? 'authorised' : 'bad-authorise' });
      if (good) { apJoin.authorised = true; setTimeout(() => reply(st, { msg: 'CONNECTION-STATUS', time: now(), status: 'connecting', phase: 'awaiting-close', requestId: apJoin.req }), 300); }
    }
    if ((mode === 'ap' || mode === 'ap-noauth') && msg.msg === 'CLOSE-ACCESS-POINT' && apJoin) {
      if (apJoin.authorised) { log({ ev: 'wifi-joined' }); setTimeout(() => client.close(), 50); }
      else { log({ ev: 'CLOSE-DURING-AUTH' }); reply(st, { msg: 'CONNECTION-STATUS', time: now(), status: 'error', phase: 'awaiting-auth', requestId: apJoin.req }); }
    }
    return;
  }
  if (topic !== `${TYPE}/${serial}/command`) { log({ ev: 'wrong-topic', topic }); return; }

  const status = `${TYPE}/${serial}/status/current`;
  if (msg.msg === 'REQUEST-CURRENT-STATE') {
    reply(status, { msg: 'CURRENT-STATE', time: now(), 'mode-reason': 'PUI', 'state-reason': 'MODE', dial: 'OFF', rssi: '-51', 'product-state': state, scheduler: { srsc: '8773', dstv: '0000', tzid: '0001' } });
  } else if (msg.msg === 'REQUEST-PRODUCT-ENVIRONMENT-CURRENT-SENSOR-DATA') {
    // FAKEFAN_ENV (optional): a JSON file read on every request, so a test can make the air "dirty" mid-run.
    let extra = {};
    try { if (process.env.FAKEFAN_ENV) extra = JSON.parse(fs.readFileSync(process.env.FAKEFAN_ENV, 'utf8')); } catch (e) {}
    reply(status, { msg: 'ENVIRONMENTAL-CURRENT-SENSOR-DATA', time: now(), data: { tact: '2944', hact: '0047', pact: '0003', vact: '0002', sltm: state.sltm || 'OFF', ...extra } });
  } else if (msg.msg === 'STATE-SET') {
    // Known keys must carry valid values. Unknown keys (e.g. fpwr from newer models) are ignored but logged,
    // matching years of the Homebridge plugin sending fpwr+fmod to HP02s. mode-reason is optional (plugin omits it).
    const known = Object.entries(msg.data || {}).filter(([k]) => k in VALID || k === 'fpwr');
    const bad = known.filter(([k, v]) => k !== 'fpwr' && !VALID[k].test(v));
    const unknown = Object.keys(msg.data || {}).filter((k) => !(k in VALID));
    if (unknown.length) log({ ev: 'ignored-keys', unknown });
    if (bad.length || !msg.time || !msg.data) { log({ ev: 'INVALID', bad, msg }); return; }
    const before = { ...state };
    for (const [k, v] of Object.entries(msg.data)) { if (k in VALID && (k in state || k === 'sltm')) state[k] = v; }
    // Like the real HP02: a message that leaves the fan OFF does not change the heater setting (seen live
    // 30 Nov / 7 Dec 2026: hmod HEAT and hmod OFF both ignored when sent together with fmod OFF).
    if (state.fmod === 'OFF') state.hmod = before.hmod;
    if (state.fmod !== 'OFF') state.fnst = 'FAN'; else state.fnst = 'OFF';
    state.hsta = state.fmod !== 'OFF' && state.hmod === 'HEAT' ? 'HEAT' : 'OFF';
    log({ ev: 'applied', state });
    // Link fans report the FULL product-state on STATE-CHANGE, every field as [old, new].
    const change = {};
    for (const k of Object.keys(state)) change[k] = [before[k] === undefined ? state[k] : before[k], state[k]];
    reply(status, { msg: 'STATE-CHANGE', time: now(), 'mode-reason': 'LAPP', 'state-reason': 'MODE', 'product-state': change });
  }
});

net.createServer(aedes.handle).listen(Number(port), host, () => log({ ev: 'listening', mode, port }));
