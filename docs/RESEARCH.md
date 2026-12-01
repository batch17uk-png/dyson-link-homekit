# Research — prior builds, what broke, Plan B (researched 2026-11-30)

## Builds read (GitHub first)
| # | Project | What it showed us |
|---|---|---|
| 1 | libdyson-wg/libdyson-neon (Python) | Reference protocol. Sticker → creds: `DYSON-<serial>-<type>`, base64(sha512(pw)); `455A` maps to `455`. MQTT 3.1. |
| 2 | libdyson-wg/ha-dyson (Home Assistant) | "Setup using WiFi info" still assumes the fan was put on Wi-Fi by the app first. Issue #141: no-sticker owners stuck. |
| 3 | cmgrayb/hass-dyson (HA, 2025–26) | Manual/sticker mode; mDNS discovery flaky → use a DHCP reservation. |
| 4 | lukasroegner/homebridge-dyson-pure-cool | Maintained (2026-11-28). 2FA forced a credentials blob; it's just base64 JSON → we build it locally. HP02 supported since 2020. |
| 5 | mp-consulting/homebridge-dyson-pure-cool (fork) | Feature-rich fork; relies on Dyson account 2FA — 2026 issues with OTP HTTP 429. Avoided. |
| 6 | joe-ng/homebridge-dyson-link | Local sticker creds incl. HP02 heat; unmaintained since Jan 2021 (old mqtt lib). Avoided. |
| 7 | michaelelliot/homebridge-dyson-fan | Archived 2018. |
| 8 | shadowwa/Dyson-MQTT2RRD (`Dyson-init.py`) | **App-less Wi-Fi provisioning**: JOIN-NETWORK + CLOSE-ACCESS-POINT on `<type>/initialconnection/command`. |
| 9 | duncanite/go-dyson (Go, 2026) | No-sticker models: credential from the Dyson account, once. Doesn't help put a fan on Wi-Fi. |
| 10 | dotvezz/dyson-mqtt-listen, libdyson-wg/opendyson | Sticker or cloud creds; opendyson = cloud login with email code. |
| 11 | etheralm/libpurecool #37 | 2021 Dyson login change (2FA) broke cloud-based setups — why we stay local. |
| 12 | HA community "Dyson Pure Cool Link local MQTT" / openHAB 455 thread | Port 1883, serial as username; openHAB CLIENT_IDENTIFIER_NOT_VALID → keep client ids ≤ 23 chars. 455 confirmed working on a 2021 unit. |

Dyson's own Siri Shortcuts page doesn't list the HP02, hence HomeKit via Homebridge.

## Failure modes others hit (and what we did)
- Dyson cloud login/2FA breakage → never touch the cloud.
- Wrong product type → fan silently ignores commands → type parsed from SSID, 455A→455.
- IP changes / mDNS flaky → `find` scans the /24 and verifies by logging in; `health` reports MOVED; reserve the IP.
- Long MQTT client ids rejected → `dysonpy-NNNNNN` (14 chars).
- Fan only joins 2.4 GHz, WPA/WPA2, visible SSID; pairing window ~30 min; pairing needs the button on the fan.
- macOS 15 Local Network privacy can block `node`/Terminal from LAN devices.
- Vis Nav (2024) firmware broke local MQTT — not seen on Link fans, but it's why `health` exists.

## Plan B (parked): infrared, no remote needed
Lucaslhm/Flipper-IRDB has two independent HP02 captures (`Fans/Dyson/Dyson_HP02.ir`, `Dyson_Pure_HotCool_HP02.ir`).
Decoded with the Dyson protocol in home-assistant-libs/infrared-protocols: header ~2280/720 µs, 15 bits MSB-first
(mark ~780, space ~720 = 0 / ~1500 = 1), trailing mark, 36–38 kHz. Payload = 13-bit button << 2 | 2-bit rolling index.
Both captures agree on every button; only the index differs (it counts 0→3 per press). That explains the different code captured on every press and the intermittent results
Broadlink users reported (homebridge-broadlink-rm #184): a blaster should roll the index like the remote does.

| Button | Code | Button | Code |
|---|---|---|---|
| Power (toggle) | 0x1A00 | Rotate / oscillate | 0x1A0C |
| Cool | 0x1A2A | Jet focus narrow | 0x1A12 |
| Speed up | 0x1A15 | Wide flow | 0x1A2D |
| Speed down | 0x1A3F | Timer | 0x1A0E |
| Heat up | 0x1A1E | Night mode | 0x1A24 |
| Heat down | 0x1A33 | Auto | 0x1A21 |

Needs an IR emitter (none of Mac mini / iPhone 12 Pro / MacBook has one). One-way: no state back; power is a toggle.
