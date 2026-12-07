# Dyson Link → Siri & Apple Home, no Dyson app

[![tests](https://github.com/batch17uk-png/dyson-link-homekit/actions/workflows/test.yml/badge.svg)](https://github.com/batch17uk-png/dyson-link-homekit/actions/workflows/test.yml)

<p align="center"><img src="docs/demo.gif" width="300" alt="iPhone Home app controlling a Dyson Pure Hot+Cool Link fan; Siri answers that the office air quality is good"></p>

**In short:** an open-source project that puts an older Dyson Pure Hot+Cool Link (HP02) on Wi-Fi without the Dyson app,
then lets Siri and Apple Home (HomeKit) control it: fan, heater, swing, night mode, timers, room temperature, humidity
and air quality. It runs locally on a Mac mini with Homebridge, with no Dyson account and no cloud. It also adds an
"autopilot" that switches the fan on to clean the air when it gets dirty, then puts it back how it was. The key
discovery: Dyson's setup only completes after an `AUTHORISE-USER-REQUEST` message that the Dyson app sends.

Put an old Dyson **Pure Hot+Cool Link (HP02)** on your Wi-Fi without the Dyson app or a Dyson account, then control it
from Siri and the iPhone Home app. Everything stays on your home network.

On top of that, an add-on gives every fan setting its own Home tile and adds a small autopilot:
**Smart Clean** (dirty air wakes the fan, it cleans, then puts everything back), **Clean Now**, **Heater Guard**,
**Eco Mode**, **Shutdown** and sleep timers.

```
iPhone (Home app / Siri) ──HomeKit──▶ always-on Mac: Homebridge
                                        ├─ homebridge-dyson-pure-cool  (fan, heater, humidity, air quality)
                                        └─ homebridge-dyson-autopilot  (this repo: setting tiles, timers, autopilot) ──MQTT :1883──▶ fan
                                      always-on Mac: dyson.py (Wi-Fi setup, direct control, health check) ─────────────────────▶ fan
```

Tested on one HP02 (product type `455`). Other Link fans (TP02, DP01 and so on) speak the same protocol but are untested.
Not affiliated with or endorsed by Dyson.

## What you need
- The Wi-Fi sticker from the fan (on the fan, or the front of the manual): `DYSON-<serial>-455` plus a password.
- A Mac that stays on (a Mac mini is ideal) with Python 3 and Node.js 22+.
- An iPhone with the Home app.
- 2.4 GHz Wi-Fi with WPA/WPA2 (not WPA3-only). The fan can't join 5 GHz.

## Step 1: put the fan on your Wi-Fi (once, about 3 minutes, next to the fan)

```bash
python3 dyson.py join-wifi
```

It asks for the sticker name and password, then your home Wi-Fi name and password. Then hold the power button
**on the fan** (not the remote) for about 5 seconds, until the Wi-Fi light flashes green. The script joins the
fan's own hotspot, sends it your Wi-Fi details plus the go-ahead message the Dyson app sends, rejoins your Wi-Fi,
and finishes with `PROVEN: fan answered from <ip>`.

- Your home Wi-Fi password goes only to the fan. It is never saved or printed.
- The sticker password is stored only as the hash the fan uses as its login, in `~/.dyson-fan/config.json` (mode 600).
- Run it on a Mac you're sitting at. It briefly switches that Mac's Wi-Fi to the fan's hotspot, so don't run it over screen sharing.

The step most other guides miss: after `JOIN-NETWORK`, the fan waits in phase `awaiting-auth` until it receives
`AUTHORISE-USER-REQUEST`. Without that message it refuses the hand-off when the hotspot closes. See `docs/RESEARCH.md`.

## Step 2: Homebridge on the always-on Mac (once)

```bash
bash setup-macmini.sh
```

This installs Homebridge, `homebridge-dyson-pure-cool` (pinned to the tested 2.12.1) and this repo's
`homebridge-dyson-autopilot`. It writes both into `~/.homebridge/config.json` and can add a 30-minute health check
that only sends a notification when the fan stops answering or comes back.

Then on the iPhone: Home app → **+** → **Add Accessory** → scan the QR code shown at `http://localhost:8581` on the Mac.

## The tiles

| Tile | What it does | Say to Siri |
|---|---|---|
| **Dyson** (rename it Fan) | On/off and speed 1–10. Shows 0% in Auto mode, which is normal | "Turn on the fan" |
| **Dyson Temperature** (rename it Heater) | Heater on/off and target 1–37 °C. Turning the fan on never resumes heating | "Set the heater to 22 degrees" |
| **Dyson Humidity**, **Dyson Air Quality** | Room readings from the fan | "What's the air quality in the office?" |
| **Swing** | Oscillation | "Turn on Swing in the office" |
| **Night Mode** | Quiet, dim display, max speed 4 | "Turn on Night Mode in the office" |
| **Jet Focus** | Narrow jet (on) or wide spread (off) | "Turn off Jet Focus in the office" |
| **Auto Mode** | The fan picks its own speed from the air | "Turn on Auto Mode in the office" |
| **Live Sensors** | Keeps readings live while the fan is off. Leave it on, or Home shows 0° and 0% | |
| **30 Min Timer**, **1 Hour Timer** | The fan's own sleep timer, so it works even if the Mac is off | "Turn on 30 Min Timer in the office" |
| **Clean Now** | A 30-minute deep clean, then the fan goes back exactly as it was. Reads "Purifying" whenever the autopilot cleans | "Turn on Clean Now" |
| **Smart Clean** | Air level ≥ 5 (Link scale 0–9) twice in a row wakes the fan at speed 7. Between 22:00 and 07:00 it uses night mode at speed 4 instead. It stops at ≤ 3 or after 30 min and restores the previous state, unless you changed the fan meanwhile. Once per spell of dirty air: after you switch the fan off or change it, or a clean hits 30 min, it waits until the air has cleared. Waking the fan never brings the heater back. It stays out of Auto mode | "Turn off Smart Clean" |
| **Heater Guard** | Heating can't run more than 2 h in one go; then the heater (not the fan) turns off | "Turn off Heater Guard" |
| **Eco Mode** | Quiet night mode (max speed 4), Auto instead of a fixed speed, heater capped at 20 °C; off puts it all back | "Turn on Eco Mode in the office" |
| **Shutdown** | Fan, heater, swing, timer and sensors off, Smart Clean paused so nothing wakes it; off (or switching the fan on by hand) brings Smart Clean and sensors back. Standby power for Wi-Fi stays; only a smart plug cuts that | "Turn on Shutdown in the office" |

The first four tiles come from `homebridge-dyson-pure-cool`. The rest come from `homebridge-dyson-autopilot`, which
runs inside Homebridge, so its automations work without an Apple home hub. Tune it under the `DysonAutopilot`
platform in `~/.homebridge/config.json`, key `brain`:

```json
{"boostThreshold":5,"boostClearLevel":3,"boostMaxMinutes":30,"boostSpeed":7,"quietStart":"22:00","quietEnd":"07:00","heaterGuardHours":2,"ecoMaxHeatC":20}
```

`docs/tile-guide.html` is a phone-friendly picture guide to the tiles.

## Sharing with someone else without a home hub

Apple only lets you invite people to your Home if you have a home hub (Apple TV or HomePod). Without one, give
them their **own** Home:

```bash
python3 dyson.py homebridge --add-home Molly      # prints her pairing code
homebridge -U ~/.homebridge-molly                 # keep it running (on a Mac: a LaunchAgent)
```

Their Home gets the fan, heater, humidity and air quality plus the direct controls and timers. The brain tiles
(Smart Clean, Clean Now, Heater Guard, Eco Mode, Shutdown) stay in the main Home, so two brains never fight.

**The relay.** A Dyson Link fan accepts at most **3** connections at once and refuses the 4th with
"Server unavailable". Each Home uses two, so `--add-home` turns on `lib/relay.js`: one connection to the fan,
shared through a small local broker on `127.0.0.1:1883` that every Homebridge talks to. It also follows the fan
to a new IP address by itself. Run it with `node homebridge-dyson-autopilot/lib/relay.js` (on a Mac, as a LaunchAgent).

Note: the fan ignores setting changes (swing, night mode, …) while it is switched off. It also keeps the heater
setting as it was in a message that switches it off, so the autopilot changes settings first and switches the fan off last.

## Direct control from Terminal

```bash
python3 dyson.py status            # power, speed, heat, room temperature and humidity, filter life
python3 dyson.py on | off | auto
python3 dyson.py speed 7           # 1-10
python3 dyson.py heat on|off       # temp 22 -> heat to 22 °C
python3 dyson.py osc on|off        # focus on|off, night on|off, timer 60|off
python3 dyson.py find              # if the fan's IP changed
python3 dyson.py health            # OK / DOWN / MOVED / UNKNOWN; on MOVED it repoints Homebridge itself
```

Every command reads the fan's state back. It only prints `OK — fan confirmed …` when the fan reports the change.

## If something's off

| Symptom | Fix |
|---|---|
| Wi-Fi light goes back to flashing green | The fan rejected your Wi-Fi: it needs 2.4 GHz, WPA/WPA2, a visible network name and no client isolation |
| `login refused: bad username or password` | Sticker password typo (`0`/`O`, `1`/`l`). Run `python3 dyson.py join-wifi --reenter` |
| Fan "refused the hand-off (phase 'awaiting-auth')" | Hold the fan's power button 5 s and run it again; paste the `fan says` lines into an issue |
| Home app shows "No Response" | macOS 15+: System Settings → Privacy & Security → Local Network → allow `node` |
| Stopped after a router reboot | The fan got a new IP. `python3 dyson.py find`, or let the health check repoint it. Best: reserve the IP in your router |
| Home shows 0° and 0% | Turn on **Live Sensors** (the fan's continuous monitoring) |

## Tests

```bash
cd homebridge-dyson-autopilot && npm install && npm test   # 46 checks; 10 talk MQTT to a simulated fan or the relay
cd tests && npm install && python3 run_tests.py            # end-to-end against the simulated fan
```

`tests/fakefan.js` is a simulated HP02 built on the aedes MQTT broker. `run_tests.py` uses loopback aliases
such as `127.0.0.2`, which Linux has out of the box. macOS needs `sudo ifconfig lo0 alias 127.0.0.2 up` first.

## Tried it on another Dyson?

Open a [model report](https://github.com/batch17uk-png/dyson-link-homekit/issues/new?template=model-report.yml), whether it worked or not. That's how support for other Link fans gets confirmed.

## Credits

- Protocol and credentials: [libdyson-neon](https://github.com/libdyson-wg/libdyson-neon)
- App-less Wi-Fi provisioning: [shadowwa/Dyson-MQTT2RRD](https://github.com/shadowwa/Dyson-MQTT2RRD)
- The `AUTHORISE-USER-REQUEST` step: [adrian-bl/dyslink](https://github.com/adrian-bl/dyslink)
- Home tiles: [lukasroegner/homebridge-dyson-pure-cool](https://github.com/lukasroegner/homebridge-dyson-pure-cool)

The full reading list, failure modes others hit, and decoded HP02 infrared remote codes are in `docs/RESEARCH.md`.

## License

MIT. See `LICENSE`.
