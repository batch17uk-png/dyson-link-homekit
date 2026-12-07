"""End-to-end tests for dyson.py against a simulated HP02 (independent broker: aedes) + reference libs."""
import base64, hashlib, json, os, shutil, socket, subprocess, sys, tempfile, threading, time
import pexpect

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(os.path.dirname(HERE), "dyson.py")
SSID, STICKER = "DYSON-AB1-UK-CDE1234F-455", "abcd1234"   # fake test values
SERIAL = "AB1-UK-CDE1234F"
HASH = base64.b64encode(hashlib.sha512(STICKER.encode()).digest()).decode()
HOME = tempfile.mkdtemp(prefix="dysonhome-")
ENV = dict(os.environ, DYSON_FAN_HOME=HOME, DYSON_AP_HOST="127.0.0.2", DYSON_REJOIN_WAIT="2")
results = []


def check(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name + (f"  — {detail}" if detail and not cond else ""))


def start_fan(mode, host, passwords, log):
    if os.path.exists(log):
        os.remove(log)
    p = subprocess.Popen(["node", os.path.join(HERE, "fakefan.js"), mode, host, "1883", SERIAL, passwords, log],
                         cwd=HERE)
    for _ in range(50):
        if os.path.exists(log) and "listening" in open(log).read():
            return p
        time.sleep(0.1)
    raise RuntimeError("fake fan did not start")


def events(log):
    return [json.loads(l) for l in open(log)] if os.path.exists(log) else []


def run(*args, timeout=60):
    r = subprocess.run([sys.executable, TOOL, *args], env=ENV, capture_output=True, text=True, timeout=timeout)
    return r.returncode, r.stdout + r.stderr


# 1. credential derivation matches libdyson ---------------------------------------------------
from libdyson.utils import get_mqtt_info_from_wifi_info
sys.path.insert(0, os.path.dirname(TOOL))
import dyson  # noqa: E402
ref = get_mqtt_info_from_wifi_info(SSID, STICKER)
mine = dyson.parse_ssid(SSID)
check("serial/type parse == libdyson", (mine[0], mine[1]) == (ref[0], ref[2]), f"{mine} vs {ref}")
check("credential hash == libdyson", dyson.hash_password(STICKER) == ref[1])
check("455A SSID maps to MQTT type 455", dyson.parse_ssid("DYSON-AB1-UK-CDE1234F-455A")[1] == "455")

# 2. CONNECT packet structure == paho MQTTv31 -----------------------------------------------------
def capture_connect(fn):
    srv = socket.socket(); srv.bind(("127.0.0.3", 0)); srv.listen(1)
    port = srv.getsockname()[1]; got = {}
    def accept():
        c, _ = srv.accept(); c.settimeout(3)
        data = b""
        try:
            while True:
                data += c.recv(4096)
                n, mult, i = 0, 1, 1
                while i < len(data):
                    n += (data[i] & 0x7F) * mult; mult *= 128
                    if not data[i] & 0x80: break
                    i += 1
                if i < len(data) and len(data) >= i + 1 + n:
                    break
        except Exception:
            pass
        got["pkt"] = data
        c.sendall(b"\x20\x02\x00\x00"); time.sleep(0.2); c.close()
    t = threading.Thread(target=accept); t.start()
    fn(port); t.join(5); srv.close()
    return got.get("pkt", b"")

def parse_connect(pkt):
    i = 1
    while pkt[i] & 0x80:
        i += 1
    i += 1
    def s():
        nonlocal i
        n = int.from_bytes(pkt[i:i+2], "big"); v = pkt[i+2:i+2+n]; i += 2 + n; return v
    proto = s(); level = pkt[i]; flags = pkt[i+1]; ka = int.from_bytes(pkt[i+2:i+4], "big"); i += 4
    cid = s(); user = s(); pw = s()
    return dict(proto=proto, level=level, flags=flags, keepalive=ka, cid_len=len(cid), user=user, pw=pw)

def mine_connect(port):
    try:
        dyson.MQTT("127.0.0.3", SERIAL, HASH, port=port).connect().close()
    except Exception:
        pass

def paho_connect(port):
    import paho.mqtt.client as mqtt
    c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION1, protocol=mqtt.MQTTv31)
    c.username_pw_set(SERIAL, HASH)
    try:
        c.connect("127.0.0.3", port, 60); c.loop(1); c.disconnect()
    except Exception:
        pass

a, b = parse_connect(capture_connect(mine_connect)), parse_connect(capture_connect(paho_connect))
same = {k: a[k] == b[k] for k in a if k != "cid_len"}
check("CONNECT matches paho MQTT 3.1 (proto/level/flags/keepalive/user/pw)", all(same.values()), f"{a} vs {b}")
check("client id <= 23 chars (MQTT 3.1 limit)", a["cid_len"] <= 23)

# 3. LAN control against simulated fan --------------------------------------------------------------
LAN_LOG = os.path.join(HERE, "lan.log")
fan = start_fan("lan", "127.0.0.1", HASH, LAN_LOG)
try:
    child = pexpect.spawn(sys.executable, [TOOL, "setup"], env=ENV, encoding="utf-8", timeout=20)
    child.expect("Product SSID"); child.sendline(SSID)
    child.expect("Password"); child.sendline(STICKER)
    child.expect(pexpect.EOF)
    cfg = json.load(open(os.path.join(HOME, "config.json")))
    check("setup stores hash not plaintext", cfg["credential"] == HASH and STICKER not in json.dumps(cfg))
    check("config file is 0600", oct(os.stat(os.path.join(HOME, "config.json")).st_mode & 0o777) == "0o600")
    cfg["ip"] = "127.0.0.1"; json.dump(cfg, open(os.path.join(HOME, "config.json"), "w"))

    rc, out = run("status")
    check("status reads live state", rc == 0 and "Power:        OFF" in out and "Room temp:    21.2°C" in out, out)

    steps = [
        (["on"], {"fmod": "FAN", "hmod": "OFF"}),
        (["speed", "7"], {"fmod": "FAN", "fnsp": "0007"}),
        (["osc", "on"], {"oson": "ON"}),
        (["heat", "on"], {"hmod": "HEAT"}),
        (["temp", "22"], {"hmod": "HEAT", "hmax": "2950"}),
        (["focus", "off"], {"ffoc": "OFF"}),
        (["night", "on"], {"nmod": "ON"}),
        (["timer", "30"], {"sltm": "0030"}),
        (["timer", "off"], {"sltm": "OFF"}),
        (["auto"], {"fmod": "AUTO"}),
        (["off"], {"fmod": "OFF"}),
    ]
    for args, expect in steps:
        before = len(events(LAN_LOG))
        rc, out = run(*args)
        sets = [e for e in events(LAN_LOG)[before:] if e["ev"] == "cmd" and e["msg"].get("msg") == "STATE-SET"]
        ok = rc == 0 and "OK — fan confirmed" in out and sets and sets[0]["msg"]["data"] == expect \
            and sets[0]["topic"] == f"455/{SERIAL}/command" and sets[0]["qos"] == 1
        check(f"`{' '.join(args)}` -> {expect}", ok, out + json.dumps(sets))
    check("simulator saw no invalid commands", not any(e["ev"] == "INVALID" for e in events(LAN_LOG)))
    check("refuses out-of-range speed", run("speed", "11")[0] != 0)

    # wrong credential path
    bad = dict(cfg, credential=dyson.hash_password("wrongpw1"))
    json.dump(bad, open(os.path.join(HOME, "config.json"), "w"))
    rc, out = run("status")
    check("wrong sticker password -> clear error", rc != 0 and "bad username or password" in out, out)
    json.dump(cfg, open(os.path.join(HOME, "config.json"), "w"))

    # 4. same payloads as libdyson (reference implementation) for equivalent actions
    before = len(events(LAN_LOG))
    from libdyson import DysonPureHotCoolLink
    d = DysonPureHotCoolLink(SERIAL, HASH, "455"); d.connect("127.0.0.1")
    d.set_speed(7); d.set_heat_target(295.0); d.disable_focus_mode(); d.enable_night_mode(); d.turn_off()
    time.sleep(1); d.disconnect()
    lib = [e["msg"]["data"] for e in events(LAN_LOG)[before:] if e["ev"] == "cmd" and e["msg"].get("msg") == "STATE-SET"]
    check("libdyson sends identical data for speed/temp/focus/night/off",
          lib == [{"fmod": "FAN", "fnsp": "0007"}, {"hmod": "HEAT", "hmax": "2950"}, {"ffoc": "OFF"}, {"nmod": "ON"}, {"fmod": "OFF"}], lib)

    # 5. join-wifi provisioning against simulated hotspot ---------------------------------------
    for label, ap_pw, mode in (("plain sticker pw", STICKER, "ap"), ("hashed pw fallback", HASH, "ap"),
                               ("fan drops hotspot instantly", STICKER, "ap-drop")):
        AP_LOG = os.path.join(HERE, "ap.log")
        ap = start_fan(mode, "127.0.0.2", ap_pw, AP_LOG)
        try:
            child = pexpect.spawn(sys.executable, [TOOL, "join-wifi", "--home-ssid", "TestHome"], env=ENV,
                                  encoding="utf-8", timeout=90)
            child.expect("Product Wi-Fi Password"); child.sendline(STICKER)
            child.expect("Home Wi-Fi name"); child.sendline("")
            child.expect("Password for 'TestHome'"); child.sendline("homepass123")
            child.expect("flashing green"); child.sendline("")
            child.expect(pexpect.EOF); out = child.before
            ap_cmds = [e for e in events(AP_LOG) if e["ev"] == "cmd"]
            join = [e for e in ap_cmds if e["msg"].get("msg") == "JOIN-NETWORK"]
            close = [e for e in ap_cmds if e["msg"].get("msg") == "CLOSE-ACCESS-POINT"]
            j = join[0]["msg"] if join else {}
            check(f"join-wifi ({label}): JOIN-NETWORK on 455/initialconnection/command",
                  join and join[0]["topic"] == "455/initialconnection/command" and j.get("ssid") == "TestHome"
                  and j.get("password") == "homepass123" and len(j.get("requestId", "")) == 16, json.dumps(ap_cmds))
            if mode == "ap":
                check(f"join-wifi ({label}): CLOSE-ACCESS-POINT sent after JOIN", close and ap_cmds.index(close[0]) > ap_cmds.index(join[0]))
            else:
                check(f"join-wifi ({label}): hang-up handled, no crash", "Traceback" not in out and "expected once it starts joining" in out, out[-600:])
            check(f"join-wifi ({label}): verifies fan on LAN, prints PROVEN", "PROVEN: fan answered from 127.0.0.1" in out, out[-800:])
            check(f"join-wifi ({label}): home password not written to disk",
                  "homepass123" not in open(os.path.join(HOME, "config.json")).read())
        finally:
            ap.terminate(); ap.wait()

    # 6. Homebridge config merge ----------------------------------------------------------------
    hbdir = tempfile.mkdtemp(prefix="hb-")
    hbcfg = os.path.join(hbdir, "config.json")
    json.dump({"bridge": {"name": "Homebridge", "username": "0E:11:22:33:44:55", "port": 51826, "pin": "031-45-154"},
               "platforms": [{"platform": "config", "name": "Config", "port": 8581},
                             {"platform": "DysonPureCoolPlatform", "devices": []}]}, open(hbcfg, "w"))
    rc, out = run("homebridge", "--write", hbcfg)
    merged = json.load(open(hbcfg))
    plats = [p["platform"] for p in merged["platforms"]]
    dyson = [p for p in merged["platforms"] if p["platform"] == "DysonPureCoolPlatform"]
    dev = dyson[0]["devices"][0]
    blob = json.loads(base64.b64decode(dev["credentials"]))
    check("homebridge --write keeps other platforms, replaces old Dyson block, adds the Autopilot",
          plats == ["config", "DysonPureCoolPlatform", "DysonAutopilot"] and len(dyson) == 1
          and any(f.startswith("config.json.bak-") for f in os.listdir(hbdir)), out)
    auto = [p for p in merged["platforms"] if p["platform"] == "DysonAutopilot"][0]
    check("Autopilot platform points at the fan config, and the Dyson plugin's grouped switches are off",
          auto["fanConfig"].endswith("config.json") and not any(dev.get(k) for k in
          ("isOscillationEnabled", "isJetFocusEnabled", "isNightModeEnabled", "isAutoModeEnabled", "isContinuousMonitoringEnabled")))
    check("credentials blob decodes to serial/455/hash", blob == {"Name": "Dyson", "Serial": SERIAL, "ProductType": "455", "Version": "local", "password": HASH})
    # --add-home: a separate Homebridge for someone else's own Apple Home (no hub needed)
    ENV["DYSON_HB_BASE"] = hbdir
    os.makedirs(os.path.join(hbdir, ".homebridge"), exist_ok=True)
    shutil.copy(hbcfg, os.path.join(hbdir, ".homebridge", "config.json"))
    rc, out = run("homebridge", "--add-home", "Molly")
    mcfg_path = os.path.join(hbdir, ".homebridge-molly", "config.json")
    mcfg = json.load(open(mcfg_path)) if os.path.exists(mcfg_path) else {}
    rc2, out2 = run("homebridge", "--add-home", "Molly")                  # second time: refresh, no new pin
    rc3, out3 = run("homebridge", "--write", mcfg_path)                   # a MOVED repair on her config
    m2 = json.load(open(mcfg_path)) if os.path.exists(mcfg_path) else {}
    plats = [p["platform"] for p in m2.get("platforms", [])]
    check("--add-home makes Molly's own Homebridge (one bridge, own port + pin, controls-only) and turns the relay on",
          rc == 0 and "Pairing code" in out and plats == ["DysonPureCoolPlatform", "DysonAutopilot"]
          and m2["bridge"]["port"] not in (51826,) and m2["bridge"]["pin"] == mcfg["bridge"]["pin"]
          and m2["platforms"][1].get("controlsOnly") is True
          and m2["platforms"][0].get("credentialsGeneratorPort") != 48000
          and "already has a Homebridge" in out2
          and "Relay turned on" in out and m2["platforms"][0]["devices"][0]["ipAddress"] == "127.0.0.1"
          and m2["platforms"][1].get("host") == "127.0.0.1", out + out2 + out3)
    del ENV["DYSON_HB_BASE"]
    shutil.copy(hbcfg, os.path.join(HERE, "hb_config_generated.json"))
finally:
    fan.terminate(); fan.wait()

print(f"\n{sum(ok for _, ok in results)}/{len(results)} passed")
sys.exit(0 if all(ok for _, ok in results) else 1)
