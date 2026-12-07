#!/usr/bin/env python3
"""Control a Dyson Pure Hot+Cool Link (HP02, product type 455) over your own Wi-Fi.

No Dyson account, no cloud, no app. Standard library only, so it also runs while
the Mac is joined to the fan's own setup hotspot (where there is no internet).

    python3 dyson.py setup        # one-off: store the fan's sticker details (hashed)
    python3 dyson.py join-wifi    # one-off: put the fan on your home Wi-Fi
    python3 dyson.py find         # locate the fan on the network, save its IP
    python3 dyson.py status       # what the fan is doing + room temp/humidity
    python3 dyson.py on | off | auto | speed 1-10 | osc on|off | heat on|off
    python3 dyson.py temp 22      # heat to 22 C | focus on|off | night on|off | timer 60|off
    python3 dyson.py homebridge   # print the Homebridge platform config (for Siri / Home app)

How it works (prior art, see README): Link fans run a local MQTT broker on port 1883.
Username = serial, password = base64(sha512(sticker Wi-Fi password)). Commands go to
455/<serial>/command, state comes back on 455/<serial>/status/current.
"""

import argparse
import base64
import getpass
import glob
import hashlib
import ipaddress
import json
import os
import random
import re
import select
import socket
import struct
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

CONFIG_DIR = os.path.expanduser(os.environ.get("DYSON_FAN_HOME", "~/.dyson-fan"))
CONFIG_PATH = os.path.join(CONFIG_DIR, "config.json")
MQTT_PORT = 1883
AP_DEFAULT_HOST = os.environ.get("DYSON_AP_HOST", "192.168.1.1")
RELAY_HOST = "127.0.0.1"  # homebridge-dyson-autopilot/lib/relay.js listens here when cfg["relay"] is on  # fan's address on its setup hotspot (as observed by others)
TYPE_MAP = {"455A": "455"}        # newer HP02s advertise 455A in the SSID but use 455 for MQTT


# ----------------------------------------------------------------------------------------------
# Credentials
# ----------------------------------------------------------------------------------------------

def parse_ssid(ssid):
    """DYSON-AB1-UK-CDE1234F-455 -> (serial, mqtt_type, raw_type). Same regex as libdyson."""
    m = re.match(r"^DYSON-([0-9A-Z]{3}-[A-Z]{2}-[0-9A-Z]{8,})-([0-9]{3}[A-Z]?)$", ssid.strip().upper())
    if not m:
        raise SystemExit(f"'{ssid}' doesn't look like a Dyson product SSID (expected DYSON-XXX-XX-XXXXXXXX-455).")
    raw = m.group(2)
    return m.group(1), TYPE_MAP.get(raw, raw), raw


def hash_password(wifi_password):
    return base64.b64encode(hashlib.sha512(wifi_password.encode("utf-8")).digest()).decode()


def load_config():
    try:
        with open(CONFIG_PATH) as f:
            return json.load(f)
    except FileNotFoundError:
        raise SystemExit("No fan configured yet. Run:  python3 dyson.py setup")


def save_config(cfg):
    os.makedirs(CONFIG_DIR, mode=0o700, exist_ok=True)
    tmp = CONFIG_PATH + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(cfg, f, indent=2)
    os.replace(tmp, CONFIG_PATH)


def homebridge_credentials(cfg):
    """The plugin homebridge-dyson-pure-cool expects base64(JSON) from Dyson's API.
    It only reads Name/Serial/ProductType/Version/password, so we build it locally."""
    blob = {
        "Name": cfg.get("name", "Dyson"),
        "Serial": cfg["serial"],
        "ProductType": cfg["type"],
        "Version": "local",
        "password": cfg["credential"],
    }
    return base64.b64encode(json.dumps(blob).encode()).decode()


# ----------------------------------------------------------------------------------------------
# Minimal MQTT 3.1 client (what the fan speaks; same as libdyson / the Homebridge plugin)
# ----------------------------------------------------------------------------------------------

class MQTTError(Exception):
    pass


CONNACK_TEXT = {1: "unacceptable protocol version", 2: "client id rejected", 3: "server unavailable",
                4: "bad username or password", 5: "not authorised"}


def _enc_str(s):
    b = s.encode("utf-8")
    return struct.pack("!H", len(b)) + b


def _enc_len(n):
    out = bytearray()
    while True:
        byte, n = n % 128, n // 128
        out.append(byte | (0x80 if n else 0))
        if not n:
            return bytes(out)


class MQTT:
    def __init__(self, host, username, password, port=MQTT_PORT, timeout=8):
        self.host, self.port, self.timeout = host, port, timeout
        self.username, self.password = username, password
        self.sock = None
        self.buf = b""
        self.pending = []
        self.pid = random.randint(1, 60000)

    # -- wire helpers --
    def _send(self, ptype_flags, body):
        self.sock.sendall(bytes([ptype_flags]) + _enc_len(len(body)) + body)

    def _read_exact(self, n, deadline):
        while len(self.buf) < n:
            left = deadline - time.time()
            if left <= 0:
                raise socket.timeout("timed out waiting for the fan")
            r, _, _ = select.select([self.sock], [], [], left)
            if not r:
                continue
            chunk = self.sock.recv(4096)
            if not chunk:
                raise MQTTError("fan closed the connection")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def read_packet(self, deadline):
        first = self._read_exact(1, deadline)[0]
        mult, length = 1, 0
        while True:
            b = self._read_exact(1, deadline)[0]
            length += (b & 0x7F) * mult
            if not b & 0x80:
                break
            mult *= 128
        return first, self._read_exact(length, deadline)

    # -- protocol --
    def connect(self):
        self.sock = socket.create_connection((self.host, self.port), timeout=self.timeout)
        # MQTT 3.1 allows max 23-char client ids; longer ids get CLIENT_IDENTIFIER_NOT_VALID.
        client_id = "dysonpy-%06d" % random.randint(0, 999999)
        flags = 0x02 | 0x80 | 0x40  # clean session, username, password
        var = _enc_str("MQIsdp") + bytes([3, flags]) + struct.pack("!H", 60)
        payload = _enc_str(client_id) + _enc_str(self.username) + _enc_str(self.password)
        self._send(0x10, var + payload)
        ptype, body = self.read_packet(time.time() + self.timeout)
        if ptype >> 4 != 2:
            raise MQTTError("unexpected reply to CONNECT")
        rc = body[1]
        if rc != 0:
            raise MQTTError(f"login refused: {CONNACK_TEXT.get(rc, rc)}")
        return self

    def _next_pid(self):
        self.pid = self.pid % 65535 + 1
        return self.pid

    def subscribe(self, topic):
        pid = self._next_pid()
        self._send(0x82, struct.pack("!H", pid) + _enc_str(topic) + b"\x00")
        deadline = time.time() + self.timeout
        while True:
            ptype, body = self.read_packet(deadline)
            if ptype >> 4 == 9 and struct.unpack("!H", body[:2])[0] == pid:
                return
            self._handle_unsolicited(ptype, body)

    def publish(self, topic, payload, qos=0):
        data = payload.encode() if isinstance(payload, str) else payload
        if qos == 0:
            self._send(0x30, _enc_str(topic) + data)
            return
        pid = self._next_pid()
        self._send(0x32, _enc_str(topic) + struct.pack("!H", pid) + data)
        deadline = time.time() + self.timeout
        while True:
            ptype, body = self.read_packet(deadline)
            if ptype >> 4 == 4 and struct.unpack("!H", body[:2])[0] == pid:
                return
            self._handle_unsolicited(ptype, body)

    def _handle_unsolicited(self, ptype, body):
        msg = self._parse_publish(ptype, body)
        if msg:
            self.pending.append(msg)

    def _parse_publish(self, ptype, body):
        if ptype >> 4 != 3:
            return None
        qos = (ptype >> 1) & 3
        tlen = struct.unpack("!H", body[:2])[0]
        topic = body[2:2 + tlen].decode("utf-8", "replace")
        rest = body[2 + tlen:]
        if qos:
            pid = struct.unpack("!H", rest[:2])[0]
            rest = rest[2:]
            self._send(0x40, struct.pack("!H", pid))  # PUBACK
        return topic, rest

    def messages(self, seconds):
        """Yield (topic, payload_bytes) received over the next `seconds`."""
        while self.pending:
            yield self.pending.pop(0)
        deadline = time.time() + seconds
        while time.time() < deadline:
            try:
                ptype, body = self.read_packet(deadline)
            except socket.timeout:
                return
            msg = self._parse_publish(ptype, body)
            if msg:
                yield msg

    def ping(self):
        self._send(0xC0, b"")  # PINGREQ; keeps the 60 s keepalive happy during long waits

    def close(self):
        try:
            self._send(0xE0, b"")
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


# ----------------------------------------------------------------------------------------------
# Talking to the fan
# ----------------------------------------------------------------------------------------------

def topics(cfg):
    base = f"{cfg['type']}/{cfg['serial']}"
    return base + "/command", base + "/status/current"


def open_fan(cfg, host=None):
    host = host or cfg.get("ip")
    if not host:
        raise SystemExit("Don't know the fan's IP yet. Run:  python3 dyson.py find")
    try:
        c = MQTT(host, cfg["serial"], cfg["credential"]).connect()
    except (OSError, MQTTError) as e:
        raise SystemExit(f"Couldn't reach the fan at {host}: {e}\n"
                         "If it moved IP, run:  python3 dyson.py find")
    return c


def flat(v):
    """Link fans send plain values on CURRENT-STATE and [old, new] on STATE-CHANGE."""
    return v[-1] if isinstance(v, list) else v


def get_state(cfg, host=None, want_env=True, wait=6):
    cmd, status = topics(cfg)
    c = open_fan(cfg, host)
    try:
        c.subscribe(status)
        c.publish(cmd, json.dumps({"msg": "REQUEST-CURRENT-STATE", "time": now_iso()}))
        if want_env:
            c.publish(cmd, json.dumps({"msg": "REQUEST-PRODUCT-ENVIRONMENT-CURRENT-SENSOR-DATA",
                                       "time": now_iso()}))
        state, env = None, None
        for _topic, payload in c.messages(wait):
            try:
                m = json.loads(payload)
            except ValueError:
                continue
            if m.get("msg") in ("CURRENT-STATE", "STATE-CHANGE"):
                state = {k: flat(v) for k, v in m.get("product-state", {}).items()}
            elif m.get("msg") == "ENVIRONMENTAL-CURRENT-SENSOR-DATA":
                env = m.get("data", {})
            if state and (env or not want_env):
                break
        return state, env
    finally:
        c.close()


def send(cfg, data, verify=True):
    """STATE-SET (same envelope as the official app: mode-reason LAPP), then read back state."""
    cmd, status = topics(cfg)
    c = open_fan(cfg)
    try:
        c.subscribe(status)
        c.publish(cmd, json.dumps({"msg": "STATE-SET", "time": now_iso(),
                                   "mode-reason": "LAPP", "data": data}), qos=1)
        if not verify:
            return None
        time.sleep(0.5)
        c.publish(cmd, json.dumps({"msg": "REQUEST-CURRENT-STATE", "time": now_iso()}))
        state = None
        for _t, payload in c.messages(6):
            try:
                m = json.loads(payload)
            except ValueError:
                continue
            if m.get("msg") in ("CURRENT-STATE", "STATE-CHANGE"):
                state = {k: flat(v) for k, v in m.get("product-state", {}).items()}
                if all(state.get(k) == v for k, v in data.items()):
                    break
        return state
    finally:
        c.close()


def describe(state, env):
    if not state:
        return "No state received from the fan."
    lines = []
    fmod = state.get("fmod")
    power = {"OFF": "OFF", "FAN": "ON", "AUTO": "ON (auto)"}.get(fmod, fmod)
    lines.append(f"Power:        {power}")
    sp = state.get("fnsp", "")
    lines.append(f"Speed:        {'auto' if sp == 'AUTO' else sp.lstrip('0') or sp}")
    lines.append(f"Oscillation:  {state.get('oson')}")
    if "hmod" in state:
        target = state.get("hmax")
        t = f" target {int(target) / 10 - 273:.0f}°C" if target and target.isdigit() else ""
        lines.append(f"Heat:         {state.get('hmod')}{t}  (heating now: {state.get('hsta')})")
    if "ffoc" in state:
        lines.append(f"Jet focus:    {state.get('ffoc')}")
    lines.append(f"Night mode:   {state.get('nmod')}")
    if state.get("sltm") not in (None, "OFF"):
        lines.append(f"Sleep timer:  {state.get('sltm').lstrip('0')} min")
    if env:
        tact, hact = env.get("tact"), env.get("hact")
        if tact and tact not in ("OFF", "INIT"):
            lines.append(f"Room temp:    {int(tact) / 10 - 273.15:.1f}°C")
        if hact and hact not in ("OFF", "INIT"):
            lines.append(f"Humidity:     {int(hact)}%")
    if state.get("filf"):
        lines.append(f"Filter life:  {int(state['filf'])} h")
    err = [x for x in (state.get("ercd"), state.get("wacd")) if x and x != "NONE"]
    if err:
        lines.append(f"Fault codes:  {', '.join(err)}")
    return "\n".join(lines)


# ----------------------------------------------------------------------------------------------
# Finding the fan on the LAN
# ----------------------------------------------------------------------------------------------

def local_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))  # no packet is sent
        return s.getsockname()[0]
    finally:
        s.close()


def mdns_lookup(service="_dyson_mqtt._tcp.local", seconds=3):
    """Tiny mDNS PTR query; returns IPv4 addresses from A records in answers."""
    def qname(name):
        return b"".join(bytes([len(p)]) + p.encode() for p in name.split(".")) + b"\x00"
    pkt = struct.pack("!HHHHHH", 0, 0, 1, 0, 0, 0) + qname(service) + struct.pack("!HH", 12, 1)
    found = set()
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    try:
        s.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 255)
        s.settimeout(0.5)
        s.sendto(pkt, ("224.0.0.251", 5353))
        end = time.time() + seconds
        while time.time() < end:
            try:
                data, addr = s.recvfrom(9000)
            except socket.timeout:
                continue
            if b"_dyson_mqtt" in data:
                found.add(addr[0])
    except OSError:
        pass
    finally:
        s.close()
    return sorted(found)


def port_open(ip, port=MQTT_PORT, timeout=0.6):
    try:
        with socket.create_connection((ip, port), timeout=timeout):
            return True
    except OSError:
        return False


def is_our_fan(cfg, ip):
    try:
        state, _ = get_state(cfg, host=ip, want_env=False, wait=4)
        return state is not None
    except SystemExit:
        return False


def find_fan(cfg, verbose=True):
    say = print if verbose else (lambda *a, **k: None)
    candidates = []
    if cfg.get("ip"):
        candidates.append(cfg["ip"])
    say("Asking the network (mDNS) for Dyson fans…")
    candidates += [ip for ip in mdns_lookup() if ip not in candidates]
    for ip in candidates:
        if port_open(ip) and is_our_fan(cfg, ip):
            return ip
    me = local_ip()
    net = ipaddress.ip_network(me + "/24", strict=False)
    say(f"Scanning {net} for port {MQTT_PORT}…")
    hosts = [str(h) for h in net.hosts() if str(h) != me]
    with ThreadPoolExecutor(max_workers=64) as ex:
        open_hosts = [h for h, ok in zip(hosts, ex.map(port_open, hosts)) if ok]
    for ip in open_hosts:
        if is_our_fan(cfg, ip):
            return ip
    return None


# ----------------------------------------------------------------------------------------------
# macOS Wi-Fi helpers (for join-wifi)
# ----------------------------------------------------------------------------------------------

def wifi_iface():
    try:
        out = subprocess.run(["networksetup", "-listallhardwareports"], capture_output=True, text=True).stdout
    except FileNotFoundError:
        return None
    m = re.search(r"Hardware Port: (?:Wi-Fi|AirPort)\s*\nDevice: (\w+)", out)
    return m.group(1) if m else None


def current_ssid(iface):
    if not iface:
        return None
    out = subprocess.run(["ipconfig", "getsummary", iface], capture_output=True, text=True).stdout
    m = re.search(r"^\s*SSID : (.+)$", out, re.M)
    if m and "<redacted>" not in m.group(1):
        return m.group(1).strip()
    out = subprocess.run(["networksetup", "-getairportnetwork", iface], capture_output=True, text=True).stdout
    m = re.search(r"Current Wi-Fi Network: (.+)", out)
    return m.group(1).strip() if m else None


def join_network(iface, ssid, password):
    if not iface:
        return False
    r = subprocess.run(["networksetup", "-setairportnetwork", iface, ssid, password],
                       capture_output=True, text=True)
    return r.returncode == 0 and not r.stdout.strip() and not r.stderr.strip()


def default_gateway():
    try:
        out = subprocess.run(["route", "-n", "get", "default"], capture_output=True, text=True).stdout
        m = re.search(r"gateway: ([\d.]+)", out)
        return m.group(1) if m else None
    except FileNotFoundError:
        return None


AUTH_WAIT = int(os.environ.get("DYSON_AUTH_WAIT", "25"))
WAITING_PHASES = ("", "awaiting-auth")


def _status_for(topic, payload, req):
    """(status, phase) from a CONNECTION-STATUS about our requestId, else None."""
    if not topic.endswith("/status"):
        return None
    try:
        d = json.loads(payload)
    except ValueError:
        return None
    if not isinstance(d, dict) or d.get("requestId") != req:
        return None
    return str(d.get("status", "")).lower(), str(d.get("phase", ""))


def show_fan_message(topic, payload):
    """Print what the fan says, minus our own command echoed back and any password."""
    if topic.endswith("/command"):
        return
    text = payload.decode("utf-8", "replace")
    try:
        d = json.loads(text)
        if isinstance(d, dict):
            for k in ("password", "apPasswordHash"):
                if k in d:
                    d[k] = "<hidden>"
            text = json.dumps(d)
    except ValueError:
        text = re.sub(r'("(?:password|apPasswordHash)"\s*:\s*")[^"]*', r'\1<hidden>', text)
    print(f"  fan says [{topic}]: {text[:200]}")


def wait_join_outcome(client, req, seconds, settle=8):
    """Watch the fan's CONNECTION-STATUS on our requestId.
    Returns ('connected'|'error'|'progress'|'unknown', phase): 'progress' = it left awaiting-auth and then
    went quiet for `settle` s; 'unknown' = still waiting when time ran out. Raises OSError/MQTTError on hang-up."""
    end = time.time() + seconds
    last_ping = time.time()
    phase, moved_at = None, None
    while time.time() < end:
        for topic, payload in client.messages(min(2, max(0.1, end - time.time()))):
            show_fan_message(topic, payload)
            st = _status_for(topic, payload, req)
            if not st:
                continue
            status, phase = st[0], st[1] or phase
            if status == "error":
                return "error", phase
            p = (phase or "").lower()
            if status in ("connected", "success", "ok") or ("connected" in p and "disconnected" not in p):
                return "connected", phase
            if p not in WAITING_PHASES:
                moved_at = time.time()
        if moved_at and time.time() - moved_at > settle:
            return "progress", phase
        if time.time() - last_ping > 20:
            client.ping()
            last_ping = time.time()
    return ("progress" if moved_at else "unknown"), phase


def wait_for(predicate, seconds, every=2):
    end = time.time() + seconds
    while time.time() < end:
        if predicate():
            return True
        time.sleep(every)
    return False


# ----------------------------------------------------------------------------------------------
# Commands
# ----------------------------------------------------------------------------------------------

def cmd_setup(args):
    print("From the fan's Wi-Fi sticker (behind the filter / base / front of manual):")
    ssid = args.ssid or input("  Product SSID (starts DYSON-): ").strip()
    serial, mtype, raw = parse_ssid(ssid)
    pw = args.password or getpass.getpass("  Product Wi-Fi Password (hidden): ").strip()
    if not re.fullmatch(r"[0-9a-z]{8}", pw):
        print("  Note: Dyson sticker passwords are normally 8 lowercase letters/digits. Saving anyway.")
    cfg = {}
    if os.path.exists(CONFIG_PATH):
        cfg = load_config()
    cfg.update({"ssid": ssid.strip().upper(), "serial": serial, "type": mtype, "ssid_type": raw,
                "credential": hash_password(pw), "name": args.name or cfg.get("name", "Dyson")})
    save_config(cfg)
    print(f"Saved {CONFIG_PATH} (0600). Serial {serial}, MQTT type {mtype}. "
          "Only the hash is stored — the plain sticker password is not.")
    if args.password is None:
        # keep the plain password in memory only for join-wifi in the same run
        return pw
    return pw


def cmd_join_wifi(args):
    cfg = load_config() if os.path.exists(CONFIG_PATH) else None
    print("Step 1 — fan details")
    if cfg is None or args.reenter:
        pw = cmd_setup(args)
        cfg = load_config()
    else:
        print(f"  Using saved fan {cfg['ssid']}.")
        pw = getpass.getpass("  Product Wi-Fi Password from the sticker (hidden): ").strip()
        if hash_password(pw) != cfg["credential"]:
            raise SystemExit("  That doesn't match the password saved by `setup`. Re-run with --reenter.")

    iface = wifi_iface()
    home = args.home_ssid or current_ssid(iface)
    print("\nStep 2 — your home Wi-Fi (sent only to the fan, never saved)")
    home = input(f"  Home Wi-Fi name [{home or ''}]: ").strip() or home
    if not home:
        raise SystemExit("  Need the home Wi-Fi name.")
    home_pw = getpass.getpass(f"  Password for '{home}' (hidden): ")

    print("\nStep 3 — put the fan in pairing mode")
    print("  Hold the power button ON THE FAN (not a remote) for ~5 s until the Wi-Fi icon flashes GREEN.")
    print("  (Held 20 s+ it clears old Wi-Fi settings — also fine. Pairing window lasts ~30 min.)")
    input("  Press Enter when it's flashing green… ")

    print(f"\nStep 4 — joining the fan's hotspot {cfg['ssid']}")
    print("  (If macOS asks to let Terminal find devices on your local network, click Allow.)")
    joined = join_network(iface, cfg["ssid"], pw)
    if not joined:
        print("  Couldn't switch automatically. Open the Wi-Fi menu and join "
              f"'{cfg['ssid']}' (password = sticker password). I'll wait.")
    ap_host = None

    def ap_ready():
        nonlocal ap_host
        for h in [default_gateway(), AP_DEFAULT_HOST]:
            if h and port_open(h, timeout=1):
                ap_host = h
                return True
        return False

    if not wait_for(ap_ready, 180):
        raise SystemExit("  Fan hotspot not reachable after 3 min. Check it's flashing green and retry.")
    print(f"  Fan reachable at {ap_host}:1883")

    print("\nStep 5 — sending your Wi-Fi details to the fan")
    client, used = None, None
    for label, secret in (("sticker password", pw), ("hashed password", cfg["credential"])):
        try:
            client = MQTT(ap_host, cfg["serial"], secret).connect()
            used = label
            break
        except MQTTError as e:
            print(f"  Login with {label}: {e}")
    if client is None:
        raise SystemExit("  Fan refused both logins. Re-check the sticker password (0 = zero; l/1, i/j look alike).")
    print(f"  Logged in ({used}).")
    prefixes = sorted({cfg["type"], cfg.get("ssid_type", cfg["type"])})
    for p in prefixes:
        client.subscribe(f"{p}/initialconnection/#")
    # After JOIN-NETWORK the fan may drop its hotspot at once. That's success, not an error:
    # never let it crash us before we put this Mac back on the home Wi-Fi.
    # 2026-11-30, two live runs: after JOIN-NETWORK the fan sat in status connecting / phase awaiting-auth
    # (4 s and then 60 s) and only reported error at the instant CLOSE-ACCESS-POINT arrived. 'auth' there is
    # the app authorising a user, not the Wi-Fi password: adrian-bl/dyslink (built by sniffing the Dyson app)
    # sends JOIN-NETWORK, then AUTHORISE-USER-REQUEST with an all-zero id, then CLOSE-ACCESS-POINT.
    sent_join = False
    refused = None
    req = "%016X" % random.getrandbits(64)
    cmd_topics = [f"{p}/initialconnection/command" for p in prefixes]
    try:
        for t in cmd_topics:
            client.publish(t, json.dumps({"msg": "JOIN-NETWORK", "time": now_iso(), "ssid": home,
                                          "password": home_pw, "requestId": req}))
        sent_join = True
        for t in cmd_topics:
            client.publish(t, json.dumps({"msg": "AUTHORISE-USER-REQUEST", "time": now_iso(),
                                          "id": "00000000-0000-0000-0000-000000000000", "requestId": req}))
        print(f"  Sent your Wi-Fi details and the go-ahead. Watching the fan for up to {AUTH_WAIT} s…")
        outcome, phase = wait_join_outcome(client, req, AUTH_WAIT)
        if outcome == "error" and (phase or "").lower() in WAITING_PHASES:
            refused = phase
        else:
            print({"connected": "  Fan reports it joined your Wi-Fi.",
                   "progress": f"  Fan moved on to '{phase}' — good sign.",
                   "error": f"  Fan reported an error in '{phase}' (past the hand-off) — looking for it anyway.",
                   "unknown": f"  Fan still says '{phase}' — closing its hotspot anyway, as the Dyson app does."}
                  [outcome])
            for t in cmd_topics:
                client.publish(t, json.dumps({"msg": "CLOSE-ACCESS-POINT", "time": now_iso()}))
            for topic, payload in client.messages(5):
                show_fan_message(topic, payload)
                st = _status_for(topic, payload, req)
                if st and st[0] == "error" and st[1].lower() in WAITING_PHASES:
                    refused = st[1]
    except (OSError, MQTTError) as e:
        print(f"  Fan hung up ({e}) — expected once it starts joining your Wi-Fi." if sent_join
              else f"  Lost the fan before sending ({e}).")
    client.close()
    if refused:
        print(f"\n  The fan reported an error in phase '{refused}', so it is not joining your Wi-Fi this time.")
    if not sent_join:
        print("  Putting this Mac back on your Wi-Fi first; then re-run join-wifi.")
    home_pw_for_rejoin = home_pw

    print(f"\nStep 6 — back to '{home}'")
    if not join_network(iface, home, home_pw_for_rejoin):
        print(f"  Couldn't switch automatically — rejoin '{home}' from the Wi-Fi menu. I'll wait.")
    if not wait_for(lambda: current_ssid(iface) == home or port_open("1.1.1.1", 443, 1),
                    int(os.environ.get("DYSON_REJOIN_WAIT", "120"))):
        print("  Still not back on home Wi-Fi; continuing anyway.")

    if not sent_join:
        raise SystemExit("Nothing was sent to the fan. Re-run:  python3 dyson.py join-wifi")
    if refused:
        raise SystemExit(f"The fan refused the hand-off (phase '{refused}'), so it is not on '{home}'. Copy the "
                         "'fan says' lines above for Claude. Then hold the fan's power button 5 s and re-run.")

    print("\nStep 7 — waiting for the fan to appear on your network (Wi-Fi icon should go solid white)")
    ip = None
    for attempt in range(6):
        ip = find_fan(cfg, verbose=(attempt == 0))
        if ip:
            break
        time.sleep(10)
    if not ip:
        raise SystemExit("  Fan not found on the network yet. If its Wi-Fi icon is solid white, run "
                         "`python3 dyson.py find` in a minute. If it flashes green again, the home Wi-Fi "
                         "password or band was rejected (fan needs 2.4 GHz, WPA/WPA2, visible SSID).")
    cfg["ip"] = ip
    save_config(cfg)
    print(f"\nPROVEN: fan answered from {ip} with its live state. Saved.")
    state, env = get_state(cfg)
    print(describe(state, env))
    print("\nTip: reserve this IP for the fan in your router (DHCP reservation) so it never moves.")


def cmd_find(args):
    cfg = load_config()
    ip = find_fan(cfg)
    if not ip:
        raise SystemExit("Fan not found. Is its Wi-Fi icon solid white? Same network as this Mac?")
    if ip != cfg.get("ip"):
        cfg["ip"] = ip
        save_config(cfg)
    print(f"Fan is at {ip} (saved).")


def cmd_status(args):
    cfg = load_config()
    state, env = get_state(cfg)
    if args.json:
        print(json.dumps({"state": state, "environment": env}, indent=2))
    else:
        print(describe(state, env))
    if state is None:
        sys.exit(2)


def build_command(args):
    a = args.action
    if a == "on":
        # Same safety rule as the Dyson app and the Homebridge plugin: switching on never resumes heat.
        return {"fmod": "FAN", "hmod": "OFF"}
    if a == "off":
        return {"fmod": "OFF"}
    if a == "auto":
        return {"fmod": "AUTO"}
    if a == "speed":
        n = int(args.value)
        if not 1 <= n <= 10:
            raise SystemExit("speed is 1-10")
        return {"fmod": "FAN", "fnsp": "%04d" % n}
    if a in ("osc", "heat", "focus", "night"):
        v = (args.value or "").lower()
        if v not in ("on", "off"):
            raise SystemExit(f"usage: {a} on|off")
        key = {"osc": "oson", "heat": "hmod", "focus": "ffoc", "night": "nmod"}[a]
        on_val = "HEAT" if a == "heat" else "ON"
        return {key: on_val if v == "on" else "OFF"}
    if a == "temp":
        c = float(args.value)
        if not 1 <= c <= 37:
            raise SystemExit("temp is 1-37 °C")
        return {"hmod": "HEAT", "hmax": "%04d" % round((c + 273) * 10)}
    if a == "timer":
        v = (args.value or "").lower()
        if v == "off":
            return {"sltm": "OFF"}
        n = int(v)
        if not 1 <= n <= 540:
            raise SystemExit("timer is 1-540 minutes or off")
        return {"sltm": "%04d" % n}
    raise SystemExit(f"unknown action {a}")


def cmd_control(args):
    cfg = load_config()
    data = build_command(args)
    state = send(cfg, data)
    ok = state is not None and all(state.get(k) == v for k, v in data.items())
    if ok:
        print(f"OK — fan confirmed {data}")
    elif state is None:
        print(f"Sent {data}, but the fan didn't report back. Check with: python3 dyson.py status")
        sys.exit(2)
    else:
        print(f"Sent {data}; fan now reports " + json.dumps({k: state.get(k) for k in data}))
        sys.exit(2)


def cmd_homebridge(args):
    cfg = load_config()
    if not cfg.get("ip"):
        raise SystemExit("Find the fan first: python3 dyson.py find")
    device = {
        "ipAddress": cfg["ip"],
        "serialNumber": cfg["serial"],
        "credentials": homebridge_credentials(cfg),
        # The setting switches come from homebridge-dyson-autopilot instead (one tile each, Siri-friendly
        # names); here they would all sit in one grouped "Dyson Settings" tile.
        "isOscillationEnabled": False,
        "isJetFocusEnabled": False,
        "isNightModeEnabled": False,
        "isAutoModeEnabled": False,
        "isContinuousMonitoringEnabled": False,
        "isTemperatureSensorEnabled": False,
        "isHumiditySensorEnabled": True,
        "isAirQualitySensorEnabled": True,   # own Air Quality tile (dust + VOC)
        "isHeatingDisabled": False,
    }
    platform = {"platform": "DysonPureCoolPlatform", "name": "Dyson", "devices": [device],
                "updateInterval": 60000}
    # Our own add-on (./homebridge-dyson-autopilot): setting tiles, timers, Clean Air Boost, Heater Guard.
    # It reads the fan's IP and hashed credential from ~/.dyson-fan/config.json itself.
    autopilot = {"platform": "DysonAutopilot", "name": "Dyson Autopilot",
                 "fanConfig": os.path.join(CONFIG_DIR, "config.json")}
    ours = ("DysonPureCoolPlatform", "DysonAutopilot")
    if cfg.get("relay"):
        # Several Homes share the fan through the relay on this Mac (the fan takes only 3 connections).
        device["ipAddress"] = RELAY_HOST
        autopilot["host"] = RELAY_HOST
    if getattr(args, "add_home", None):
        return add_home(args.add_home, platform, autopilot)
    if not args.write:
        print(json.dumps([platform, autopilot], indent=2))
        return
    path = os.path.expanduser(args.write)
    with open(path) as f:
        hb = json.load(f)
    hb.setdefault("platforms", [])
    if any(p.get("platform") == "DysonAutopilot" and p.get("controlsOnly") for p in hb["platforms"]):
        # A second Homebridge made by --add-home: keep everything, refresh only the fan's address and login.
        for p in hb["platforms"]:
            for d in p.get("devices", []) if p.get("platform") == "DysonPureCoolPlatform" else []:
                d["ipAddress"], d["credentials"] = device["ipAddress"], device["credentials"]
            if p.get("platform") == "DysonAutopilot":
                p["fanConfig"] = autopilot["fanConfig"]
                if autopilot.get("host"):
                    p["host"] = autopilot["host"]
                else:
                    p.pop("host", None)
    else:
        keep = {p.get("platform"): p for p in hb["platforms"] if p.get("platform") == "DysonAutopilot"}
        if "DysonAutopilot" in keep:  # keep any brain settings you tuned, refresh the rest
            host = autopilot.get("host")
            autopilot = {**keep["DysonAutopilot"], "fanConfig": autopilot["fanConfig"]}
            autopilot.pop("host", None)
            if host:
                autopilot["host"] = host
        hb["platforms"] = [p for p in hb["platforms"] if p.get("platform") not in ours]
        hb["platforms"] += [platform, autopilot]
    write_json_with_backup(path, hb)
    print(f"Updated the Dyson platforms in {path}.")


def write_json_with_backup(path, data):
    backup = path + time.strftime(".bak-%Y%m%d-%H%M%S")
    if os.path.exists(path):
        with open(backup, "w") as f, open(path) as orig:
            f.write(orig.read())
    with open(path + ".tmp", "w") as f:
        json.dump(data, f, indent=4)
    os.replace(path + ".tmp", path)


def second_homes():
    """Config files of the extra Homebridges made by --add-home (~/.homebridge-<name>/config.json)."""
    base = os.path.expanduser(os.environ.get("DYSON_HB_BASE", "~"))
    return sorted(glob.glob(os.path.join(base, ".homebridge-*", "config.json")))


def add_home(name, platform, autopilot):
    """A second, separate Homebridge for someone else's own Apple Home (no home hub needed): the fan,
    heater and sensors plus the direct controls and timers. The brain stays in the main Homebridge only.
    Homebridge won't run the same plugin twice in one instance, hence its own folder, bridge and code."""
    cfg = load_config()
    if not cfg.get("relay"):
        cfg["relay"] = True
        save_config(cfg)
        print("Relay turned on: the fan takes only 3 connections, so every Home now shares one through this Mac.")
        platform["devices"][0]["ipAddress"] = RELAY_HOST
        autopilot["host"] = RELAY_HOST
    slug = re.sub(r"[^a-z0-9]+", "-", name.strip().lower()).strip("-") or "guest"
    base = os.path.expanduser(os.environ.get("DYSON_HB_BASE", "~"))
    home = os.path.join(base, f".homebridge-{slug}")
    path = os.path.join(home, "config.json")
    if os.path.exists(path):
        print(f"{name} already has a Homebridge at {home}; refreshing the fan's address in it.")
        return cmd_homebridge(argparse.Namespace(write=path, add_home=None))
    taken = set()
    for cfg_path in [os.path.join(base, ".homebridge", "config.json")] + second_homes():
        try:
            with open(cfg_path) as f:
                c = json.load(f)
            taken.add(int(c.get("bridge", {}).get("port", 51826)))
            for p in c.get("platforms", []):
                if p.get("platform") == "config":
                    taken.add(int(p.get("port", 8581)))
                if p.get("platform") == "DysonPureCoolPlatform":
                    taken.add(int(p.get("credentialsGeneratorPort", 48000)))
        except (OSError, ValueError):
            pass
    def free(n):
        while n in taken:
            n += 1
        taken.add(n)
        return n
    while True:
        digits = "".join(str(random.randint(0, 9)) for _ in range(8))
        if len(set(digits)) > 2 and digits not in ("12345678", "87654321"):
            break
    pin = f"{digits[:3]}-{digits[3:5]}-{digits[5:]}"
    config = {
        "bridge": {"name": f"Dyson ({name})", "username": "0E:" + ":".join("%02X" % random.randint(0, 255) for _ in range(5)),
                   "port": free(51830), "pin": pin},
        "accessories": [],
        "platforms": [
            {**platform, "name": f"Dyson ({name})", "credentialsGeneratorPort": free(48001)},
            {**autopilot, "name": f"Dyson Controls ({name})", "controlsOnly": True},
        ],
    }
    os.makedirs(home, exist_ok=True)
    write_json_with_backup(path, config)
    os.chmod(path, 0o600)
    print(f"Made {home} with bridge \"Dyson ({name})\". Pairing code: {pin}")
    print(f"Run it with: homebridge -U {home}   (on the Mac mini a LaunchAgent keeps it running; see README)")
    return home


def notify(title, text):
    """macOS notification; silently skipped elsewhere."""
    try:
        subprocess.run(["osascript", "-e", f'display notification {json.dumps(text)} with title {json.dumps(title)}'],
                       capture_output=True, timeout=10)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        pass


def heal_homebridge():
    """After the fan's IP changes: point Homebridge at the new IP and restart it, without sudo.
    hb-service runs the homebridge child as this user and restarts it when it exits."""
    path = os.path.expanduser(os.environ.get("DYSON_HOMEBRIDGE_CONFIG", "~/.homebridge/config.json"))
    if load_config().get("relay"):
        return "The relay follows the new address by itself (Homebridge talks to the relay, not the fan)."
    if not os.path.exists(path):
        return "No Homebridge config here, so nothing to update."
    try:
        cmd_homebridge(argparse.Namespace(write=path))
        for extra in second_homes():  # Molly's Homebridge etc.
            cmd_homebridge(argparse.Namespace(write=extra))
        pids = subprocess.run(["pgrep", "-x", "-u", str(os.getuid()), "homebridge"],
                              capture_output=True, text=True).stdout.split()
        for pid in pids:
            os.kill(int(pid), 15)
        return "Homebridge updated and restarted." if pids else "Homebridge config updated (it was not running)."
    except Exception as e:  # never let the health check crash on this
        return f"Homebridge NOT updated ({e}): python3 dyson.py homebridge --write ~/.homebridge/config.json"


def cmd_health(args):
    """Three states, never 'pass' on doubt: OK / DOWN (confirmed) / UNKNOWN (can't tell: this Mac is offline).
    Notifies only when the state changes, so a steady state is silent."""
    cfg = load_config()
    path = os.path.join(CONFIG_DIR, "health.json")
    try:
        prev = json.load(open(path))
    except (FileNotFoundError, ValueError):
        prev = {}
    status, detail = "UNKNOWN", ""
    try:
        me = local_ip()
    except OSError:
        me = None
    if not me or me.startswith("127."):
        detail = "this Mac has no network"
    else:
        try:
            state, _ = get_state(cfg, want_env=False, wait=5)
        except SystemExit:
            state = None
        if state is not None:
            status, detail = "OK", f"fan answered at {cfg.get('ip')} (power {state.get('fmod')})"
        else:
            ip = find_fan(cfg, verbose=False)
            old = cfg.get("ip")
            if ip and ip == old:  # same address, just slow to answer the first time: not a move, nothing to repair
                status, detail = "OK", f"fan answered at {ip} on the second try"
            elif ip:
                cfg["ip"] = ip
                save_config(cfg)
                status = "MOVED"
                detail = f"fan moved {old} -> {ip}. {heal_homebridge()} (reserve the IP in your router to stop this)"
            else:
                status, detail = "DOWN", "no reply at saved IP and not found on the network (unplugged? off Wi-Fi?)"
    now = time.strftime("%Y-%m-%d %H:%M:%S")
    line = f"{now} {status} {detail}"
    print(line)
    os.makedirs(CONFIG_DIR, exist_ok=True)
    with open(os.path.join(CONFIG_DIR, "health.log"), "a") as f:
        f.write(line + "\n")
    if status != prev.get("status") and not (status == "UNKNOWN") and not (status == "OK" and not prev):
        notify("Dyson fan", f"{status}: {detail}")
    with open(path, "w") as f:
        json.dump({"status": status, "detail": detail, "checked": now}, f)
    sys.exit({"OK": 0, "MOVED": 0, "DOWN": 1}.get(status, 2))


def main(argv=None):
    p = argparse.ArgumentParser(description="Local control for a Dyson Pure Hot+Cool Link (HP02).")
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("setup", help="store the fan's sticker SSID + (hashed) password")
    s.add_argument("--ssid")
    s.add_argument("--password", help=argparse.SUPPRESS)
    s.add_argument("--name")
    s.set_defaults(func=cmd_setup)

    s = sub.add_parser("join-wifi", help="put the fan on your home Wi-Fi (no Dyson app)")
    s.add_argument("--home-ssid")
    s.add_argument("--reenter", action="store_true", help="re-enter the sticker details")
    s.add_argument("--ssid", help=argparse.SUPPRESS)
    s.add_argument("--password", help=argparse.SUPPRESS)
    s.add_argument("--name", help=argparse.SUPPRESS)
    s.set_defaults(func=cmd_join_wifi)

    s = sub.add_parser("find", help="locate the fan on the LAN and save its IP")
    s.set_defaults(func=cmd_find)

    s = sub.add_parser("status", help="show what the fan is doing")
    s.add_argument("--json", action="store_true")
    s.set_defaults(func=cmd_status)

    for name, hlp in [("on", "fan on"), ("off", "fan off"), ("auto", "auto mode"),
                      ("speed", "1-10"), ("osc", "oscillation on|off"), ("heat", "heating on|off"),
                      ("temp", "heat to N °C"), ("focus", "jet focus on|off"),
                      ("night", "night mode on|off"), ("timer", "sleep timer minutes|off")]:
        s = sub.add_parser(name, help=hlp)
        if name in ("on", "off", "auto"):
            s.set_defaults(func=cmd_control, action=name, value=None)
        else:
            s.add_argument("value")
            s.set_defaults(func=cmd_control, action=name)

    s = sub.add_parser("health", help="OK / DOWN / UNKNOWN check; notifies only on change (for launchd)")
    s.set_defaults(func=cmd_health)

    s = sub.add_parser("homebridge", help="print (or --write into config.json) the Homebridge platform")
    s.add_argument("--write", metavar="CONFIG_JSON")
    s.add_argument("--add-home", metavar="NAME",
                   help="make a second Homebridge for NAME's own Apple Home (fan, heater, sensors + direct controls)")
    s.set_defaults(func=cmd_homebridge)

    args = p.parse_args(argv)
    args.func(args)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print()
        sys.exit(130)
