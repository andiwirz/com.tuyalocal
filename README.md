# Tuya Local — Homey App

**Version 1.0.304** · Local WiFi/LAN control of Tuya smart devices — no cloud, no Zigbee hub required.

All communication happens over your local network via the Tuya LAN protocol. Twenty-four built-in drivers cover the most common device types; a fully generic driver handles anything else.

---

## Drivers

| Driver | Typical devices | Device class |
|---|---|---|
| [Dehumidifier](#dehumidifier-1) | Dehumidifiers, air dryers | Dehumidifier |
| [Smart Plug](#smart-plug-1) | Smart plugs with energy monitoring | Socket |
| [Air Conditioner](#air-conditioner-1) | Any Tuya local LAN air conditioner | Air Conditioner |
| [Fan](#fan-1) | Ceiling fans, table fans, tower fans | Fan |
| [Ceiling Fan Light](#ceiling-fan-light-1) | Ceiling fans with a built-in light (fan + light on one device) | Light |
| [Humidifier](#humidifier-1) | Humidifiers, aroma diffusers | Humidifier |
| [Heater](#heater-1) | Panel heaters, convectors, oil radiators | Heater |
| [Light](#light-1) | Bulbs, LED strips, ceiling lights | Light |
| [Pet Feeder](#pet-feeder-1) | Automatic pet feeders (e.g. WOFEA, Mypin, PETKIT) | Pet Feeder |
| [Garage Door](#garage-door-1) | Garage door openers (WOFEA, AOSD, ZC34T, BoboYun gatePro) | Garage Door |
| [Heat Pump](#heat-pump-1) | Pool / air-water heat pumps (Phalén, Fairland, Brustec, BWT, Waterco, …) | Heat Pump |
| [Curtain Motor](#curtain-motor-1) | Curtain / blind / roller motors (Zemismart v1 & v2 and compatible) | Blinds |
| [Thermostat](#thermostat-1) | Floor heating, room thermostats, TRVs, zone valves | Thermostat |
| [Smart Kettle](#smart-kettle-1) | Smart kettles with temperature control | Kettle |
| [Wall Switch](#wall-switch-1) | 1/2/3/4-gang WiFi wall switches | Socket |
| [Doorbell](#doorbell-1) | Tuya video doorbells (Marmitek Buzz LO, Bcom Majic IPBox, Cleverio CD-200 and compatible) | Doorbell |
| [Presence Sensor](#presence-sensor-1) | mmWave radar presence sensors (ZY-M100-WIFI and compatible) | Sensor |
| [Air Quality Monitor](#air-quality-monitor-1) | Desk monitors for CO2, particulates, formaldehyde and TVOC (`hjjcy`, `pm25`) | Sensor |
| [Smoke Detector](#smoke-detector-1) | Tuya WiFi smoke detectors, category `ywbj` | Smoke Detector |
| [Energy Meter](#energy-meter-1) | DIN-rail meters, clamp meters and metering breakers (`zndb`, `dlq`) | Sensor |
| [Weather Station](#weather-station-1) | WiFi weather stations with outdoor sensors (temperature, humidity, pressure, wind, rain) | Sensor |
| [Ultrasonic Level Sensor](#ultrasonic-level-sensor-1) | Tank and cistern level sensors with configurable alarm thresholds | Sensor |
| [EV Charger](#ev-charger-1) | Tuya EV chargers, category `qccdz` (Vevor, Nine, Tera, Emini, Aimiler, Ecopoint, Dowell, Feyree, AfyeEV, Junsun, Zencar, iPengen, Suntree, Immax, Voldt, Wadapower and other rebrands) | EV Charger |
| [IR Blaster](#ir-blaster-1) | WiFi infrared remote blasters that learn codes (`wnykq`), most with a built-in sensor | Remote |
| [Tap Timer / Water Valve](#tap-timer--water-valve) | Battery tap timers behind a hub, such as the Holman WX1 (RainPoint TCS005FRF, Garza ITV103W) | Sprinkler |
| [Generic Tuya Device](#generic-tuya-device-1) | Any Tuya device not covered above | Other |

A **Face Access Panel** driver also exists but is **deprecated**: these panels keep their user
database, unlocking and event reporting behind the Tuya cloud, and the local protocol exposes
too little to control one usefully. Existing devices keep working; the driver no longer appears
when adding a device.

---

## Features

- **Cloud-free** — all traffic stays on your local network
- **Real-time push** — instant state updates without polling (polling is optional and configurable)
- **Automatic reconnect** — exponential back-off with jitter; watchdog detects stale connections and reconnects
- **Protocol detection** — three things happen before anything is guessed. Every Tuya frame but 3.2 carries its version as plain text at the start of its payload, so a frame that cannot be decoded is still read for that and the connection switches straight to it — the device's own statement about itself, not an inference. A version under which packets have actually been decoded then sticks: those prove the framing *and* the key, and no run of failures gives that up short of a firmware change. Only where neither applies does the connection cycle through the fallbacks (3.3 → 3.4 → 3.1 → 3.5 → 3.2) after 5 consecutive failures. An open socket alone never counts as proof: 3.1, 3.2 and 3.3 have no session handshake, so a device speaking a different version accepts the socket and then resets it. Whatever version settles is written into the device settings, so the next reconnect starts there
- **Stale-connection watchdog** — a second watchdog beside the heartbeat, watching for something the heartbeat cannot see: firmware that keeps answering keep-alive pings while it has stopped answering everything else. That state used to look perfectly healthy — and on protocol 3.4/3.5, where a SET is fire-and-forget, commands into it reported success while the device did not move. A device that has sent no data for three polling cycles (at least 90 s) is now reconnected
- **Command pacing** — a configurable minimum gap between two commands to the same device (**Command Gap**, default 100 ms). Some firmware accepts the first command of a pair and silently drops the second when they arrive microseconds apart, which nothing on 3.4/3.5 reports as an error
- **Outbound heartbeat** — sends a keep-alive ping every 15 s; keeps connections alive on strict firmware that requires host-initiated keep-alives
- **A late answer is not a dead device** — the library underneath also pings every 10 s, and it used to hang up whenever one answer took longer than 2 s. On a device with weak WiFi that ended connections that had been delivering data for hours — every "socket closed" in a reported log came exactly 2 s after one of those pings — and the reconnect then often hit a device apparently still holding the old connection. A late answer no longer ends anything; a connection that has really gone silent is still ended, after 30 s
- **Push-only device support** — devices that don't respond to GET requests (e.g. BCM700D-TY01 curtain motors) stay connected and accept SET commands without entering a reconnect loop; set Polling Interval to 0 for these devices. After every value a device sends by itself the app asks once for the full status (some units push only one DP); a device that sends on its own but leaves two of those requests in a row unanswered is no longer asked on that connection (since 1.0.305), so a sensor that reports every few seconds no longer piles up thousands of unanswered requests
- **A status request never writes** — when a device rejects a status request, the underlying library falls back to writing `null` to the requested data points "to read them another way". That is a control command nobody gave, sent to feeders, locks and garage doors alike, so the app refuses it and logs that it did. Protocol 3.2 is the exception: there that write *is* how a device is read
- **Connection trace** — per device, **Record connection start** writes every message exchanged in the first 20 seconds of each connection to the log: what was sent, what came back, with DPs and values, the device's return code on each answer (0 means it took the request), and the header of any frame that could not be read. Device IDs and keys never appear. Off by default; switching it on reconnects the device, so the trace starts at once. The support bundle carries its last 200 lines in a section of their own, oldest first
- **Unconfirmed commands are logged** — on protocol 3.4/3.5, and with *Fire and forget* on any version, a command goes out without the app waiting for an answer, so a flow reports success whether the device acts or not. When a device has reported a data point on the current connection and does not report it again within 10 s of a command that changes it, the log and the support bundle say so, once per data point and connection. Any report of that data point counts as an answer, so a value still on its way does not raise it
- **Alternative command format** — per device, for one that acknowledges commands but does not carry them out. Sends 3.1–3.3 commands the way tinytuya and localtuya do: the device ID in the `uid` field, the time as text, no `gwId` — the way the status request already looks. The library this app uses leaves `uid` empty, which most firmware accepts. Off by default; 3.4 and 3.5 use a different format and are not affected. Saving it reconnects the device, so it applies at once
- **Cloud Lookup** — fetch Device ID and Local Key from the Tuya IoT Platform inside the app settings or directly during device pairing — no CLI tools needed. Device names show your custom name (as set in the Tuya app) as the primary label. Click a device name to see all DPs with types, current values, and allowed ranges. Access credentials are saved on Homey and auto-filled next time
- **Protocol auto-detect** — pairing and repair default to *Auto-detect*, which tries 3.3 → 3.4 → 3.1 → 3.5 → 3.2 in order and saves the working version automatically
- **Network scanner** — finds Tuya devices via UDP broadcast (ports 6666 / 6667) and a full TCP subnet scan (port 6668)
- **Auto DP detection** — on pairing, the app connects to the device, collects live data points and maps them to capabilities automatically
- **Cloud-assisted DP detection** — once Cloud Lookup credentials are saved, pairing additionally reads the device's Tuya specification and matches DPs by the manufacturer's own code names (`envhumid`, `windspeed`, `work_state`, `bright_value`, …) instead of guessing from value shape. It also picks up the *full* list of allowed values for mode and fan-speed pickers rather than only the value the device happens to report at that moment — which is what makes devices with plain numeric enums (`0` / `1`) work out of the box. Entirely optional
- **Energy dashboard integration** — drivers that measure power feed Homey's energy dashboard; the EV Charger additionally exposes `target_power` so Homey's energy management can steer the charge rate (e.g. solar-surplus charging)
- **Inline DP editor** — every DP number can be adjusted in the pairing screen before adding the device. If the device could not be read, the table starts from the driver's defaults rather than zeros; a data point detection found missing stays at `0`
- **Optional capabilities** — tiles are added or removed dynamically based on your DP settings; set a DP to `0` to hide the tile
- **Live settings** — change IP address, Local Key, Protocol Version or any other setting in the device settings without re-pairing; it takes effect when you press Save. Homey stores new settings only after the app has handled them, and the app used to read the stored ones while applying a change — so a changed IP first reconnected to the old address, a data point set from `0` to a number got no tile, and a new power-on behaviour was sent as the previous one. The app now applies the values just entered. A change saved while a connection is still being set up is applied as soon as that attempt ends
- **Computed energy metering** — kWh accumulated from live power readings using trapezoidal integration; persisted across restarts
- **Push notifications** — Homey notifications for water tank events, fault alarms and other device alerts
- **Efficient polling** — alternates between full GET and lightweight dp_refresh to reduce traffic
- **Fix It tab** — five checks that compare your devices against what Tuya declares and offer to correct them: stale local keys, wrong protocol version, wrong measurement scaling, picker options that never got updated, and data points a device does not actually have. Every check previews exactly what it would change, per device, and saves nothing until you confirm
- **Connect-failure diagnosis** — when a device fails to connect during pairing, the app probes port 6668 and says which of the three it was: nothing at that address, the port closed, or the connection refused because something else already holds the device's single connection slot
- **Support bundle** — one button, at the top of the **Fix It** tab, collecting everything a report needs: per device the driver, the protocol version configured *and* in use, the full DP mapping, the live values, the connection history (how many connections, how long they held, how many packets arrived, whether any data ever did) and the manufacturer's specification where Cloud Lookup is set up. Local keys never appear in it and device IDs are shortened. Repeated log lines are folded into one with a count, so a single chatty fault cannot crowd out everything else
- **Status widget** — a dashboard widget that shows at a glance whether every Tuya Local device is connected, and which ones are not and since when — see [Dashboard widget](#dashboard-widget)
- **Sub-devices behind a gateway** — a Tuya gateway sends the values of its Zigbee and Bluetooth devices over the same connection as its own, separated only by an id in the raw packet. That id is what one must send back to address such a device, and the app had been reading it and overwriting it with the next packet without ever showing it. **DP Debug** now lists each sub-device under its own heading with the data points that arrived under it, and the support bundle carries them too. Whether anything appears there is itself the answer to a question that could not be asked before: some gateways hand their sub-devices out locally and some relay them only to the cloud. A **thermostat, socket or tap timer behind a gateway** can be added as a device of its own and controlled through the gateway's connection — see [Gateways and their sub-devices](#gateways-and-their-sub-devices)
- **Diagnostic tools** — in-app log buffer, live DP debug panel, and a Help tab covering every driver and the common faults
- **Bilingual** — full English and German UI

---

## Requirements

- Homey Pro with firmware **≥ 12.13.0** — required by the EV Charger driver's `target_power` capability
- Device reachable on your **local network**
- **Device ID**, **Local Key** and **IP address** — see [How to get Device ID and Local Key](#how-to-get-device-id-and-local-key). In the device settings the Local Key is masked like a password (since 1.0.304), so it does not show in screenshots; the eye icon reveals it

---

## How to get Device ID and Local Key

### Method 1 — Cloud Lookup (recommended)

No CLI tools or terminal needed. Everything happens inside the Homey app. Credentials are saved on Homey and auto-filled next time.

**One-time setup:**

1. Create a free account at [iot.tuya.com](https://iot.tuya.com).
2. **Cloud** → **Project Management** → **Create Cloud Project** — industry: Smart Home, region: same as your mobile app.
3. Open your project → **Devices** → **Link Tuya App Account** → scan the QR code with Tuya Smart / Smart Life.
4. Open your project → **Overview** → copy **Access ID / Client ID** and **Access Secret / Client Secret**.

**Option A — During pairing (easiest):**

5. When adding a device, click **☁️ Fetch Device ID & Local Key from Cloud** in the credentials screen.
6. Paste your Access ID and Secret, select your data center, click **Fetch Devices**.
7. Click a device in the list — Device ID and Local Key are filled in automatically.
8. Check **Save credentials on Homey** so they're pre-filled next time.

**Option B — In app settings:**

5. In Homey: **More** → **Apps** → **Tuya Local** → **Settings** → **☁️ Cloud Lookup** tab.
6. Paste your Access ID and Secret, select your data center, click **Fetch Devices**.
7. Use the **Copy** button next to each device to copy all fields (custom name, name, Device ID, Local Key, product, category, UUID).

> If you recently reset or re-paired a device the Local Key changes. Click **Fetch Devices** again to get the new key.

### Method 2 — tuya-cli wizard

Requires Node.js ≥ 16 on your computer.

```bash
npx @tuyapi/cli wizard
```

The wizard logs you into the Tuya IoT Platform, links your Smart Life / Tuya mobile app, and lists every device with its **Device ID** and **Local Key**.

### Method 3 — Tuya IoT Platform (manual)

1. Open your project at [iot.tuya.com](https://iot.tuya.com).
2. **Devices** → **All Devices** → click the pencil icon next to your device.
3. Copy **Device ID** and **Device Secret** (= Local Key).

### Finding the IP address

- Check your router's DHCP client list.
- Use the **Scan Network** button in the pairing wizard (UDP + TCP scan, ~10 s).
- Assign a **static IP / DHCP reservation** so the address never changes.

---

## Installation

### From Homey App Store *(when published)*

Search for **Tuya Local** in the Homey app → install.

### Developer install

```bash
git clone https://github.com/andiwirz/com.tuyalocal
cd com.tuyalocal
npm install
homey app install
```

---

## Pairing

1. Homey app → **Devices** → **+** → **Tuya Local** → choose your driver.
2. **Scan Network** to auto-discover devices, or enter IP / Device ID / Local Key manually.
   - To fill in Device ID and Local Key automatically, click **☁️ Fetch Device ID & Local Key from Cloud** — enter your Tuya API credentials once (or re-use previously saved ones), pick your device from the list, and the fields are filled in automatically.
   - Check **Save credentials on Homey** to have them pre-filled next time.
3. Leave **Protocol Version** on **Auto-detect** (default) — the app tries 3.3 → 3.4 → 3.1 → 3.5 → 3.2 and saves the working version automatically. Select a specific version only if auto-detect fails.
4. Click **Test & Connect** — the app connects, collects live data, then shows a summary screen.
5. Review the detected DP mapping. Adjust DP numbers directly in the table if needed.  
   *Generic:* the full DP mapper opens — assign each data point to a capability and configure scale, unit, options.
6. Expand **Show all detected DPs** to inspect the raw snapshot from the device.
7. Optionally rename the device, then click **Add Device**.

---

## Device Settings

### Fault Notifications in the Timeline

Air Conditioner, Heater, Heat Pump, Smart Plug, Curtain Motor and EV Charger write a timeline entry when the fault DP (`dp_fault`) reports a fault that lasts longer than a few seconds. Since 1.0.292 the device setting **Fault notifications in the timeline** (`fault_notification`) decides when:

| Value | Behaviour |
|---|---|
| **Always** (default) | Every fault, as before |
| **Only while switched on** | Faults while the device is off are left out — for example a pool heat pump that reports no water flow every night while the filter pump stands still. If a fault is still there 5 s after switching on, the entry is written then. Not offered on Curtain Motor and EV Charger |
| **Never** | No timeline entries |

The alarm tile and the *fault alarm triggered* flow card are not affected — with **Never**, a flow can send its own notification under any conditions you like.

### Dehumidifier

#### Connection

| Setting | Description | Default |
|---|---|---|
| IP Address | Local IP of the device | — |
| Device ID | Tuya device identifier | — |
| Local Key | LAN encryption key (16 or 32 chars) | — |
| Protocol Version | Auto-detect / 3.1 / 3.3 / 3.4 / 3.5 | Auto-detect |
| Polling Interval (s) | Active poll cadence — `0` disables polling | 30 |
| Offline Grace Period (s) | Seconds to wait before triggering "device disconnected" flows — `0` = immediate | 60 |

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Optional |
|---|:---:|---|---|---|---|
| `dp_onoff` |  | `onoff` | boolean | 1 | — |
| `dp_current_humidity` |  | `measure_humidity` | number | 16 | — |
| `dp_target_humidity` | <img src="assets/capabilities/target_humidity.svg" height="24"> | `target_humidity` | number | 2 | — |
| `dp_mode` | <img src="assets/capabilities/mode.svg" height="24"> | `mode` | enum | 4 | — |
| `dp_fan_speed` | <img src="assets/capabilities/fan_speed.svg" height="24"> | `fan_speed` | enum | 5 | — |
| `dp_child_lock` | <img src="assets/capabilities/child_lock.svg" height="24"> | `child_lock` | boolean | 14 | ✓ `0` = disabled |
| `dp_countdown_timer` | <img src="assets/capabilities/countdown_timer.svg" height="24"> | `countdown_timer` | enum | 17 | ✓ `0` = disabled |
| `dp_countdown_left` | <img src="assets/capabilities/countdown_left.svg" height="24"> | `countdown_left` | number | 18 | ✓ `0` = disabled |
| `dp_water_full` |  | `alarm_water` | boolean | 19 | ✓ `0` = disabled |
| `dp_temperature` |  | `measure_temperature` | number | 0 | Divided by `temp_divisor` (`1`, `10` or `100`, default `10`). Pairing sets it from the specification's decimal places, or else from the reported value: up to 60 is whole degrees · ✓ `0` = disabled |
| `dp_anion` | <img src="assets/capabilities/anion.svg" height="24"> | `anion` | boolean | 0 | ✓ `0` = disabled |
| `dp_oscillate` | <img src="assets/capabilities/oscillate.svg" height="24"> | `oscillate` | boolean | 0 | ✓ `0` = disabled |
| `dp_self_clean` | <img src="assets/capabilities/self_clean.svg" height="24"> | `self_clean` | boolean | 0 | ✓ `0` = disabled |
| `dp_pump` | <img src="assets/capabilities/pump.svg" height="24"> | `pump` | boolean | 0 | ✓ `0` = disabled |

#### Timer Format

Two settings cover the common deviations from the standard timer format.

| Setting | Description | Default |
|---|---|---|
| `dp_countdown_timer_numeric` | Enable if the timer DP sends `0`…`24` instead of `cancel` / `1h` … `24h` | off |
| `dp_countdown_left_minutes` | Enable if the remaining-time DP counts minutes (0–1440) instead of hours | off |

#### Mode & Fan Speed Values

| Setting | Default (full superset) |
|---|---|
| `mode_values` | `manual,laundry,auto,continuous,smart,sleep,drying` |
| `fan_speed_values` | `low,medium,middle,high,auto,turbo` |

The exact strings vary by manufacturer. Check the **Raw Data** panel in app settings to find what your device sends. After saving, **restart the Tuya Local app** for the picker to reflect the updated options.

Some dehumidifiers report modes and fan speeds as plain numbers rather than names — set `mode_values = 0,1` and `fan_speed_values = 0,1` to match, otherwise the picker rejects the values and the tiles stay empty.

> **Water tank alarm:** on many models this DP is really a *fault bitmap* covering several error conditions, not a dedicated tank sensor. The driver treats any non-zero value as "tank full", so an unrelated fault can surface as a tank alarm. Watch the raw value in **DP Debug** while filling the tank to confirm what your device actually sends.

---

### Smart Plug

#### Connection

Same settings as Dehumidifier (IP, Device ID, Local Key, Protocol Version, Polling Interval, Offline Grace Period).

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Optional |
|---|:---:|---|---|---|---|
| `dp_switch` |  | `onoff` | boolean | 1 | — |
| `dp_switch_2` … `dp_switch_4` |  | `onoff.2` … `onoff.4` | boolean | 0 | ✓ `0` = none — the further outlets of a power strip, see below |
| `dp_power` |  | `measure_power` | number | 19 | — |
| `dp_voltage` |  | `measure_voltage` | number | 20 | — |
| `dp_current` |  | `measure_current` | number | 18 | — |
| `dp_energy` |  | `meter_power` | number | **0** | ✓ see below |
| `dp_relay_status` | <img src="assets/capabilities/relay_status.svg" height="24"> | `relay_status` | enum | 38 | ✓ `0` = disabled |
| `dp_fault` |  | `alarm_generic` | boolean | 0 | ✓ `0` = disabled |
| `dp_power_factor` | <img src="assets/capabilities/power_factor.svg" height="24"> | `power_factor` | number | 0 | ✓ `0` = disabled |
| `dp_countdown` | <img src="assets/capabilities/countdown_timer.svg" height="24"> | *(flow only)* | number | 0 | ✓ `0` = disabled |

#### Power strips

A power strip is a plug with more than one outlet. The first is `dp_switch` and the main on/off; the others go on
`dp_switch_2` … `dp_switch_4`, each with a tile of its own that `name_switch_2` … `_4` can name. The power readings
belong to the whole strip. Pairing finds the outlets by their code names `switch_2` … `switch_4`; on a strip that is
already paired, enter the numbers by hand — usually 2, 3 and 4. The outlets work with the Wall Switch's channel cards
(**A switch gang changed**, **Set switch gang on or off**, **Toggle switch gang**, **Switch gang is on**); Homey's own
on/off cards reach the first outlet only.

#### Energy Metering

Most Tuya plugs send the energy counter (DP 17, `add_ele`) as a **resetting delta** — the Tuya cloud accumulates the deltas into a lifetime total, but locally the value appears frozen.

When `dp_energy = 0` (default), the app computes kWh itself by integrating live power readings using **trapezoidal averaging** — the mean of the previous and current power reading multiplied by elapsed time. The result is monotonically increasing and persisted across app restarts. It is added up every polling cycle, and every 30 s when Polling Interval is 0 — the device is then not asked for anything, but the count goes on.

Set `dp_energy = 17` only if your device provides a reliable cumulative local energy counter. For the same reason,
pairing does not take `add_ele` from the cloud specification for `dp_energy`.

The energy accumulator can be reset via the **Reset energy meter** flow action.

#### Refresh requests

Some plugs report voltage, current and power only when asked for them with a refresh (DP_REFRESH), so
the app sends one shortly after connecting and on every second polling tick. It names the measurement
data points only — `dp_current`, `dp_power`, `dp_voltage`, `dp_energy`, `dp_power_factor`, on whatever
numbers they are set to — and never the switch: tinytuya asks for `[18, 19, 20]` and localtuya filters
to exactly those. A reported plug acknowledged every ON/OFF from Homey and carried out none of them while
its refresh named the switch as well; switch, countdown, fault and turn-on behaviour come in with the
status request and the plug's own reports anyway. A plug with no measurement data point set keeps
asking for everything it is configured for, as before.

#### The Shifted DP Layout

Besides the conventional block 17/18/19/20 there is a second arrangement, common on
breakers and on plugs outside the usual family:

| DP | Code | | DP | Code |
|---|---|---|---|---|
| 20 | `add_ele` — energy, scale 3 | | 22 | `cur_voltage` — voltage, scale 1 |
| 21 | `cur_current` — current, scale 3 | | 23 | `cur_power` — power, scale 1 |

Pairing recognises it. The two overlap at DP 20 and mean opposite things there — voltage
in one, energy in the other — so the tell is DP 22: a mains voltage is the one quantity a
value alone identifies, since 100–280 V covers every grid and nothing else idles there.

With Cloud Lookup configured none of this is needed: the app matches `switch_1`,
`cur_power`, `cur_current`, `cur_voltage`, `add_ele`, `relay_status` and `countdown_1` by
name and fills the settings in from the manufacturer's own list.


#### Turn On Behavior Values

Controls what the device does when mains power is restored after an outage.

| Value | Meaning |
|---|---|
| `off` | Always Off — device stays off when power is restored |
| `on` | Always On — device turns on when power is restored |
| `memory` | Last State — device resumes its previous state |

Default: `off,on,memory` (all three options shown).

#### Power Scale

| Setting | Behavior |
|---|---|
| **×0.1** *(default)* | Multiply raw value by 0.1 — standard for Tuya plugs |
| **×1** | Use raw value directly |
| **Auto-detect** | Raw > 2000 → ×0.1; first non-zero value ≤ 2000 → ×1 (legacy, not recommended) |

---

### Air Conditioner

#### Connection

Same settings as Dehumidifier (IP, Device ID, Local Key, Protocol Version, Polling Interval, Offline Grace Period).

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Optional |
|---|:---:|---|---|---|---|
| `dp_onoff` |  | `onoff` | boolean | 1 | — |
| `dp_target_temp` |  | `target_temperature` | number | 2 | — |
| `dp_current_temp` |  | `measure_temperature` | number | 3 | — |
| `dp_mode` | <img src="assets/capabilities/ac_mode.svg" height="24"> | `ac_mode` | enum | 4 | — |
| `dp_fan_speed` | <img src="assets/capabilities/ac_fan_speed.svg" height="24"> | `ac_fan_speed` | enum | 5 | — |
| `dp_swing` | <img src="assets/capabilities/ac_swing.svg" height="24"> | `ac_swing` | boolean | 0 | ✓ `0` = disabled |
| `dp_sleep` | <img src="assets/capabilities/ac_sleep.svg" height="24"> | `ac_sleep` | boolean | 0 | ✓ `0` = disabled |
| `dp_eco` | <img src="assets/capabilities/ac_eco.svg" height="24"> | `ac_eco` | boolean | 0 | ✓ `0` = disabled |
| `dp_child_lock` | <img src="assets/capabilities/child_lock.svg" height="24"> | `child_lock` | boolean | 0 | ✓ `0` = disabled |
| `dp_sleep_mode` | <img src="assets/capabilities/ac_sleep.svg" height="24"> | `ac_sleep_mode` | enum | 0 | ✓ `0` = disabled |
| `dp_light` | <img src="assets/capabilities/indicator_light.svg" height="24"> | `indicator_light` | boolean | 0 | ✓ `0` = disabled |
| `dp_beep` | <img src="assets/capabilities/buzzer.svg" height="24"> | `buzzer` | boolean | 0 | ✓ `0` = disabled |
| `dp_countdown_timer` | <img src="assets/capabilities/countdown_timer.svg" height="24"> | `countdown_timer` | number | 0 | ✓ `0` = disabled |
| `dp_countdown_left` | <img src="assets/capabilities/countdown_left.svg" height="24"> | `countdown_left` | number | 0 | ✓ `0` = disabled |
| `dp_fault` |  | `alarm_generic` | boolean | 20 | ✓ `0` = disabled |

#### Temperature Scaling

Some AC units send temperatures multiplied by 10 (e.g. `220` = 22.0 °C). The driver auto-detects this during pairing. If the displayed temperature is still 10× too high, set **`temp_divisor = 10`** in device settings.

| Setting | Description | Default |
|---|---|---|
| `temp_divisor` | Divides the raw target temperature, and the measured one unless the next setting is used | 10 (auto-detected) |
| `current_temp_divisor` | Divisor for the **measured temperature only**, since 1.0.302. For units that scale the two differently, e.g. target `220` for 22.0 °C but measured `22`: set `temp_divisor = 10` and this to `1`. `0` = use `temp_divisor` | 0 |

Pairing recognises the mixed case on DP 2 and 3 and sets both. With Cloud Lookup set up, **Fix It → Check measurement scaling** sets both from the specification.

#### Mode & Fan Speed Values

| Setting | Default |
|---|---|
| `mode_values` | `cool,heat,auto,dry,fan` |
| `fan_speed_values` | `auto,low,medium,high,turbo` |
| `swing_values` | `off,on` |

A swing data point that only knows on and off (`true`/`false`) works with the default `off,on`: it shows as on or off, and the app sends it `true`/`false` rather than text.

> **Units that number their modes instead of naming them.** Some air conditioners carry
> `"0"` to `"4"` on DP 4 and nothing else. Write both sides, as `name=value`:
>
> ```
> auto=0,cool=1,dry=2,fan=3,heat=4
> ```
>
> The left side is what Homey shows and what flows see; the right side is what is sent
> to the device and what it is expected to send back. **A list without equals signs
> behaves exactly as before**, so existing devices are unaffected.
>
> The same form applies to **`sleep_mode_values`**. Some units run the sleep function in
> steps rather than on and off — one reported unit offers three, which its Tuya app labels
> Standard, The aged and Child, as `standard=1,elderly=2,child=3` on DP 126. Point
> **Sleep Mode DP (multi-step)** at it instead of **Sleep DP**, not alongside it: the latter
> expects a plain switch and would read any of the steps as simply on.
>
> Until this existed the one list had to be both at once, which cannot work on such a
> unit: entering the names left the picker ignoring the device, and entering the numbers
> was refused with *"cannot restrict options to [1, 4, 0, 2, 3] — current value 'auto' is
> not in that list"*. Mode, fan speed and swing all accept the mapping. Enum settings on
> the **other** drivers do not translate yet, and a mapping entered there is refused with
> a message saying so rather than quietly sending the label.

---

### Fan

#### Connection

Same settings as Dehumidifier (IP, Device ID, Local Key, Protocol Version, Polling Interval, Offline Grace Period).

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Optional |
|---|:---:|---|---|---|---|
| `dp_onoff` |  | `onoff` | boolean | 1 | — |
| `dp_speed` |  | `dim` (speed slider) | number | 3 | ✓ `0` = disabled |
| `speed_min` / `speed_max` |  | Speed range | number | 1 / 100 | — |
| `dp_fan_speed` | <img src="assets/capabilities/fan_speed.svg" height="24"> | `fan_speed` (enum) | enum | 0 | ✓ `0` = disabled |
| `dp_oscillate` | <img src="assets/capabilities/oscillate.svg" height="24"> | `oscillate` | boolean | 0 | ✓ `0` = disabled |
| `dp_direction` | <img src="assets/capabilities/fan_direction.svg" height="24"> | `fan_direction` | enum | 0 | ✓ `0` = disabled |
| `dp_mode` | <img src="assets/capabilities/fan_mode.svg" height="24"> | `fan_mode` | enum | 0 | ✓ `0` = disabled |
| `dp_child_lock` | <img src="assets/capabilities/child_lock.svg" height="24"> | `child_lock` | boolean | 0 | ✓ `0` = disabled |
| `dp_countdown_timer` | <img src="assets/capabilities/countdown_timer.svg" height="24"> | `countdown_timer` | enum | 0 | ✓ `0` = disabled |
| `dp_countdown_left` | <img src="assets/capabilities/countdown_left.svg" height="24"> | `countdown_left` | number | 0 | ✓ `0` = disabled |
| `dp_light_onoff` |  | `onoff.light` | boolean | 0 | ✓ `0` = disabled |
| `dp_light_dim` |  | `dim.light` | number | 0 | ✓ `0` = disabled |
| `dp_light_color_temp` |  | `light_temperature` | number | 0 | ✓ `0` = disabled |

The speed slider (`dim`) maps the numeric DP range `speed_min … speed_max` to 0–100 %. Both a numeric speed DP and a string enum DP (`fan_speed`) can be active at the same time.

#### Ceiling Fans with a Light

Fill in the three light DPs and the fan gains separate light controls plus the flow cards **Set light**, **Set light brightness** and the condition **Light is on**. Leave them at `0` for fans without a light — nothing extra appears.

| Setting | Description | Default |
|---|---|---|
| `dp_light_dim_min` / `dp_light_dim_max` | Device brightness range, scaled to 0–100 % | 0 / 100 |
| `dp_light_color_temp_invert` | Enable if warm and cold are swapped | off |

Because the speed slider already occupies `dim`, the light's brightness uses its own `dim.light` sub-capability.

#### Speed, Mode & Direction Values

| Setting | Default |
|---|---|
| `fan_speed_values` | `low,medium,high,auto,turbo` |
| `fan_mode_values` | `normal,sleep,nature,breeze,smart` |

> **Fans that number their speeds.** Many report `low`, `medium`, `high`; plenty report
> `"1"`, `"2"`, `"3"` and nothing else. Write both, as `name=value`:
>
> ```
> low=1,medium=2,high=3
> ```
>
> The left side is what Homey shows and what flows use; the right side is what is sent to the
> fan and what it sends back. A list without equals signs behaves exactly as before. The same
> applies to `fan_mode_values`.

> **One trap worth knowing.** `dp_speed` defaults to **3**, which is where many fans put a
> percentage speed — but some put their *mode* there instead. If both `dp_speed` and
> `dp_mode` point at the same data point, the slider wins and the mode is lost entirely. Set
> `dp_speed = 0` when your fan has stepped speeds rather than a percentage, and use
> `dp_fan_speed` for the steps.

The `fan_direction` capability uses fixed values `forward` and `reverse` (Tuya standard). The DP is auto-detected at pairing time if the device reports either of those strings. Since 1.0.289 a direction DP that reports `true` / `false` works as well (`true` = reverse, the winter setting): the tile shows forward/reverse and the command goes out as true/false. A boolean cannot be recognised as a direction from its value alone, so such a DP is found by Cloud Lookup (code `fan_direction`) or entered by hand.

A speed DP that reports its steps as text (`"1"` … `"32"`) can drive the slider too: set `dp_speed` to it with `speed_min` / `speed_max` matching, and the slider sends the step as text. Before 1.0.289 it sent a number, which such a fan ignores.

#### Ceiling Fan Extras

Two tick boxes for ceiling fans, both off by default. They behave the same on the **Ceiling Fan Light** driver.

| Setting | Group | What it does |
|---|---|---|
| `light_off_with_fan` | Light (optional) | **Keep the light off when the fan turns off.** Some ceiling fans switch their own light on when the fan is switched off — on the reported Mantra fans about 2 s after the off command, and again about 13 s later when the motor has stopped, with light-off commands ignored in between. For 30 s after the fan turns off, the app switches the light off again whenever it reports on, and repeats that every 2 s while it stays on. This also covers a fan that drops its connection when the motor stops and shows the light only in the status read after reconnecting. Only if the light was off when the fan turned off; switching the light on in Homey ends the 30 s early. After 30 s the light is left alone, so the remote and the wall switch work as usual. |
| `direction_hold_when_off` | Data Points (DPs) | **Remember direction while the fan is off.** For fans that start in forward every time, whatever they last ran in. A direction chosen while the fan is off is not sent but kept in Homey. Reverse goes out together with the next power on in one command, so the fan never starts the wrong way round; forward is the direction these fans start in anyway, so only power on is sent — on the reported Mantra, a forward command sent with power on stopped the motor again. While the fan is off, the Direction tile shows the remembered direction rather than what the fan reports; while it runs, a change at the remote counts and is remembered. |

#### Fixed Power Reporting

Homey multiplies the consumption you store for a device by its `dim` value, which on a
fan is the speed — and for most fans that is simply wrong, since they draw very nearly
the same at every step. With a
houseful of them the energy total is wrong all day.

| Setting | Meaning | Default |
|---|---|---|
| `power_on_watts` | Report this wattage while the device is on | 0 (off) |
| `power_off_watts` | Standby draw reported while it is off | 0 |

Enter what a plug-in meter reads and the app reports that figure instead, whatever the
slider says. A measured value takes precedence over Homey's estimate. At `0` nothing
changes.

---

### Ceiling Fan Light

A ceiling fan with a light built into it — one Tuya device carrying two independent things.
Separate from the Fan driver because Homey has to be told which of the two the device *is*:
this one is a **Light**, so the main tile, the on/off button and Homey's light groups all act
on the light. The fan gets its own sub-capabilities and its own flow cards.

| What | Capability | Driven by |
|---|---|---|
| Light on/off *(main switch)* | `onoff` | `dp_light_onoff` |
| Light brightness | `dim` | `dp_light_dim` |
| Fan on/off | `onoff.fan` | `dp_onoff` |
| Fan speed (slider) | `dim.fan` | `dp_speed` |

> If the main switch operates the fan instead of the light, `dp_light_onoff` was not detected at
> pairing. Set it in device settings — the fan keeps its own `dp_onoff`.

#### Connection

Same settings as Dehumidifier, plus **Fire and Forget** (on by default — most of these fans are 3.4/3.5).

#### Data Points — fan

| Setting | Icon | Capability | Type | Default DP | Optional |
|---|:---:|---|---|---|---|
| `dp_onoff` |  | `onoff.fan` | boolean | 1 | — |
| `dp_speed` |  | `dim.fan` | number | 3 | ✓ `0` = disabled |
| `dp_fan_speed` | <img src="assets/capabilities/fan_speed.svg" height="24"> | `fan_speed` | enum | 0 | ✓ `0` = disabled |
| `dp_oscillate` | <img src="assets/capabilities/oscillate.svg" height="24"> | `oscillate` | boolean | 0 | ✓ `0` = disabled |
| `dp_direction` | <img src="assets/capabilities/fan_direction.svg" height="24"> | `fan_direction` | enum | 0 | ✓ `0` = disabled |
| `dp_mode` | <img src="assets/capabilities/fan_mode.svg" height="24"> | `fan_mode` | enum | 0 | ✓ `0` = disabled |
| `dp_child_lock` | <img src="assets/capabilities/child_lock.svg" height="24"> | `child_lock` | boolean | 0 | ✓ `0` = disabled |
| `dp_countdown_timer` | <img src="assets/capabilities/countdown_timer.svg" height="24"> | `countdown_timer` | enum | 0 | ✓ `0` = disabled |
| `dp_countdown_left` | <img src="assets/capabilities/countdown_left.svg" height="24"> | `countdown_left` | number | 0 | ✓ `0` = disabled |

`speed_min` / `speed_max` (default 1 … 100) map the device's raw speed range onto the 0–100 % slider.
A fan with six steps takes `speed_min = 1`, `speed_max = 6`.

Direction as `true` / `false`, speed steps as text, and the two tick boxes **Keep the light off when the fan turns off** and **Remember direction while the fan is off** work as described under [Ceiling Fan Extras](#ceiling-fan-extras) for the Fan driver.

#### Data Points — light

| Setting | Icon | Capability | Type | Default DP | Optional |
|---|:---:|---|---|---|---|
| `dp_light_onoff` |  | `onoff` | boolean | 0 | — |
| `dp_light_dim` |  | `dim` | number | 0 | ✓ `0` = disabled |
| `dp_light_color_temp` |  | `light_temperature` | number | 0 | ✓ `0` = disabled |
| `dp_light_colour` |  | `light_hue`, `light_saturation` | string | 0 | ✓ `0` = disabled |
| `dp_light_mode` |  | `light_mode` | enum | 0 | ✓ `0` = disabled |

`dp_light_dim_min` / `dp_light_dim_max` and `dp_light_color_temp_min` / `_max` map the device's raw
ranges onto Homey's 0–100 %. `dp_light_color_temp_invert` (on by default) flips the colour-temperature
direction for devices that count from warm to cold rather than the other way round.

#### Colour Format

Tuya has two colour encodings, and the app speaks whichever the fitting itself reports —
nothing to configure.

| Length | Layout | |
|---|---|---|
| 12 characters | `HHHHSSSSVVVV` | hue 0–360, saturation and value 0–1000 |
| 14 characters | `RRGGBBHHHHSSVV` | RGB first, then hue 0–360 and 0–255 pairs |

A fitting expecting the longer form reads the first six characters of the short one as
RGB, and those come out as `00 xx 03` for every hue — which shows as green at every
colour in the picker, brighter or dimmer. The format is taken from what the device
reports, since that is by definition what it understands.

#### Fixed Power Reporting

The light half carries the same `power_on_watts` / `power_off_watts` settings as the
Light driver — see there.

---

### Humidifier

#### Connection

Same settings as Dehumidifier (IP, Device ID, Local Key, Protocol Version, Polling Interval, Offline Grace Period).

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Optional |
|---|:---:|---|---|---|---|
| `dp_onoff` |  | `onoff` | boolean | 1 | — |
| `dp_current_humidity` |  | `measure_humidity` | number | 14 | — |
| `dp_target_humidity` | <img src="assets/capabilities/target_humidity.svg" height="24"> | `target_humidity` | number | 13 | — |
| `dp_mode` | <img src="assets/capabilities/mode.svg" height="24"> | `mode` | enum | 24 | — |
| `dp_fan_speed` | <img src="assets/capabilities/fan_speed.svg" height="24"> | `fan_speed` | enum | 0 | ✓ `0` = disabled |
| `dp_child_lock` | <img src="assets/capabilities/child_lock.svg" height="24"> | `child_lock` | boolean | 0 | ✓ `0` = disabled |
| `dp_water_empty` |  | `alarm_water` | boolean | 0 | ✓ `0` = disabled |
| `dp_countdown_timer` | <img src="assets/capabilities/countdown_timer.svg" height="24"> | `countdown_timer` | enum | 0 | ✓ `0` = disabled |
| `dp_countdown_left` | <img src="assets/capabilities/countdown_left.svg" height="24"> | `countdown_left` | number | 0 | ✓ `0` = disabled |
| `dp_temperature` |  | `measure_temperature` | number | 0 | Divided by `temp_divisor` (`1`, `10` or `100`, default `10`). Pairing sets it from the specification's decimal places, or else from the reported value: up to 60 is whole degrees · ✓ `0` = disabled |
| `dp_anion` | <img src="assets/capabilities/anion.svg" height="24"> | `anion` | boolean | 0 | ✓ `0` = disabled |

> **Note:** `alarm_water` for a humidifier indicates that the water tank is **empty** (refill needed), as opposed to the dehumidifier where it means the tank is full.

#### Mode & Fan Speed Values

| Setting | Default |
|---|---|
| `mode_values` | `auto,manual,normal,sleep,eco,boost` |
| `fan_speed_values` | `low,medium,middle,high,auto` |

---

### Heater

#### Connection

Same settings as Dehumidifier (IP, Device ID, Local Key, Protocol Version, Polling Interval, Offline Grace Period).

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Optional |
|---|:---:|---|---|---|---|
| `dp_onoff` |  | `onoff` | boolean | 1 | — |
| `dp_target_temp` |  | `target_temperature` | number | 2 | — |
| `dp_current_temp` |  | `measure_temperature` | number | 0 | ✓ `0` = disabled |
| `dp_room_temp_calibration` |  | — (flow card) | number, write — takes the actual room temperature, the heater corrects its own reading. Since 1.0.303 | 0 | ✓ `0` = disabled |
| `dp_work_state` |  | `heater_active` | enum, read-only — `heating` and `working` count as heating; `no_heating`, `standby` and anything else as idle | 0 | ✓ `0` = disabled |
| `dp_mode` | <img src="assets/capabilities/mode.svg" height="24"> | `mode` | enum | 0 | ✓ `0` = disabled |
| `dp_oscillate` | <img src="assets/capabilities/oscillate.svg" height="24"> | `oscillate` | boolean | 0 | ✓ `0` = disabled |
| `dp_child_lock` | <img src="assets/capabilities/child_lock.svg" height="24"> | `child_lock` | boolean | 0 | ✓ `0` = disabled |
| `dp_fault` |  | `alarm_generic` | boolean | 0 | ✓ `0` = disabled |
| `dp_countdown_timer` | <img src="assets/capabilities/countdown_timer.svg" height="24"> | `countdown_timer` | enum | 0 | ✓ `0` = disabled |
| `dp_countdown_left` | <img src="assets/capabilities/countdown_left.svg" height="24"> | `countdown_left` | number | 0 | ✓ `0` = disabled |

#### Temperature Settings

| Setting | Description | Default |
|---|---|---|
| `temp_divisor` | Divide raw DP value to get °C — use `10` if device sends e.g. `215` for 21.5 °C | 1 |
| `temp_min` | Minimum target temperature (°C) | 5 |
| `temp_max` | Maximum target temperature (°C) | 35 |
| `temp_step` | Step size for the temperature slider (°C) | 1 |

#### Room Temperature Calibration

Some heaters calibrate their sensor by being told the actual room temperature, not by an offset. On an LSC Glass Panel Heater, setting 25 °C in the Tuya app wrote 25 to DP 106, and the measured temperature on DP 3 jumped from 21 to 25. Enter that DP in **`dp_room_temp_calibration`** and use the flow card **Calibrate heater room temperature to … °C**. `temp_divisor` applies. Pairing cannot find this DP, since it is manufacturer-specific: change the value in the Tuya app while DP Debug is open and see which DP moves.

#### Mode Values

| Setting | Default |
|---|---|
| `mode_values` | `eco,comfort,boost,away,auto` |

---

### Light

#### Connection

Same settings as Dehumidifier (IP, Device ID, Local Key, Protocol Version, Polling Interval, Offline Grace Period).

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Optional |
|---|:---:|---|---|---|---|
| `dp_onoff` |  | `onoff` | boolean | 20 | — |
| `dp_brightness` |  | `dim` | number | 22 | — |
| `dp_color_temp` |  | `light_temperature` | number | 23 | ✓ `0` = disabled |
| `dp_color_mode` |  | `light_mode` | string | 21 | ✓ `0` = disabled |
| `dp_color` |  | `light_hue` + `light_saturation` | HSV hex | 24 | ✓ `0` = disabled |
| `dp_paint_color` |  | `light_hue` + `light_saturation` (+ `dim`) | base64 colour block | 0 | ✓ `0` = disabled — RGBIC strips, see below |

Standard Tuya light DP layout (newer protocol):

| DP | Function |
|---|---|
| 20 | On/Off |
| 21 | Color mode (`white` / `colour`) |
| 22 | Brightness (0–1000) |
| 23 | Color temperature (0–1000) |
| 24 | HSV color (12-char hex `HHHHSSSSBBBB`) |

Older protocol uses DPs 1–5 instead of 20–24.

#### Light Settings

| Setting | Description | Default |
|---|---|---|
| `brightness_max` | Maximum raw brightness value. Taken from the Tuya specification when Cloud Lookup is set up (also for lights already added: **Update pickers on existing devices**); otherwise 1000, or 255 for the old layout with brightness on DP 3. With 255 on a 10–1000 light, 100 % in Homey is only a quarter of its brightness | 1000 |
| `color_temp_max` | Maximum raw color temperature value — from the specification like `brightness_max` | 1000 |
| `color_temp_invert` | Enable if `0` = warm white and max = cool white | false |
| `color_mode_white_val` | String the device uses for white/CCT mode. Up to 1.0.290, adding a light that was in colour mode at the time set this to `colour` as well, and Homey could no longer switch it to white; since 1.0.291 such a light is corrected to `white` when the app starts | `white` |
| `color_mode_color_val` | String the device uses for color (HSV) mode | `colour` |

#### Color Handling

In **white mode**, the brightness (`dim`) slider writes directly to `dp_brightness`. In **color mode**, the brightness slider updates the V (value) component of the HSV hex string. Hue and saturation are mapped from the Homey `light_hue` / `light_saturation` capabilities.

Changing hue or saturation first switches the light to colour mode when it reports something
else (`scene`, `music`, `white`) — in a scene it would discard the colour without a word.
Dimming does not, so a running scene keeps running. A light without a brightness DP
(`dp_brightness` = 0) dims through the V component in every mode.

#### RGBIC Strips (Colour Block)

Strips with individually addressable LEDs (Tuya "dreamlight") often ignore `colour_data`
(DP 24) and take colour and brightness from `paint_colour_data`, usually **DP 61**. On a
reported strip DP 24 stayed the same for red, green, blue, white and 10 %, while DP 61 changed
every time. Its 11 bytes:

| Bytes | Meaning |
|---|---|
| 1–5 | Not known (`00 01 00 14 00` on two strips with 83 and 200 LEDs) — copied from the last report, never made up |
| 6–7 | Hue 0–360 |
| 8–9 | Saturation 0–1000 — white is saturation 0, there is no white mode |
| 10–11 | Brightness 0–1000 |

Set `dp_paint_color` to that DP: colour and brightness then use the block, and DP 24 is no
longer read. With Cloud Lookup, adding the strip finds it by its code name. These strips
usually have no brightness DP either; Cloud Lookup now also switches off a DP the shape
detection guessed but the specification names differently — on the reported strip it had taken
DP 26, `countdown`, for the brightness.

#### Fixed Power Reporting

Homey multiplies the consumption you store for a device by its dim value, and for most
LED lamps that is simply wrong — they draw very nearly the same at every step. With a
houseful of them the energy total is wrong all day.

| Setting | Meaning | Default |
|---|---|---|
| `power_on_watts` | Report this wattage while the device is on | 0 (off) |
| `power_off_watts` | Standby draw reported while it is off | 0 |

Enter what a plug-in meter reads and the app reports that figure instead, whatever the
slider says. A measured value takes precedence over Homey's estimate. At `0` nothing
changes.

---

### Heat Pump

Universal driver for pool / air-water heat pumps. Auto-detects all major DP layouts at pairing time.

| Device family | On/Off | Target temp | Current temp | Mode |
|---|---|---|---|---|
| Brustec / BWT / CBC / Madimack / Mountfield / Varpoolfaye | DP 1 | DP 2 | DP 3 | DP 4/5 |
| Phalén Calidi XP / Fairland InverterPlus | DP 1 | DP 106 | DP 102 | DP 105 |
| Waterco Electroheat ECO-VS | DP 101 | DP 104 | — | — |
| Apricus / Powerworld water HP | DP 1 | DP 2 | DP 3 | DP 4 |
| Power World PW58421 (DHW + heating) | DP 1 | DP 118, field 5 ¹ | DP 102 | DP 5, preset DP 2 |
| Power World PW58425 | DP 1 | DP 111 | DP 101, field 2 ² | — |
| Arcelik / Axen combo (DHW + space heating) | DP 1 | DP 103–106 | — | DP 109 |

¹ Not a data point of its own on this model: the target is the fifth value in `parameter_group_1`
(DP 118), a block of twenty 4-byte numbers. Set `dp_target_temp` to 118 and `target_temp_field`
to 5 — see [A target inside a packed block](#a-target-inside-a-packed-block).

² The PW58425 has no temperature data point of its own: all its temperatures are in DP 101, and
power and consumption in DP 140. Pairing fills in the fields — see
[Readings from a packed block](#readings-from-a-packed-block).

Not every Power World unit follows the older Powerworld row. The PW58421 puts its operating
mode — hot water, heating, cooling and the combinations — on DP 5 as `work_mode`, and on
DP 2, under the name `mode`, a performance level (`smart` / `strong` / `mute`). DP 104 and
DP 106, where a Phalén keeps its power level and target temperature, are a compressor
temperature and a coil sensor here.

With Cloud Lookup set up, pairing sorts this out from the manufacturer's specification:

- Where a device has both `mode` and `work_mode`, the one whose values name an operating
  mode (`heat`, `cool`, `wth`, …) becomes the mode. The other becomes the preset if its
  values sound like one. A tie leaves the code names to decide, as before.
- A guessed target temperature on a data point the specification marks as not writable is
  dropped — a setpoint you cannot write is not one.
- A guessed power level on a data point the specification measures in degrees is dropped.

What the code names resolve on their own is never overruled. Without Cloud Lookup, pairing
still prefers an unambiguous mode word (`heat`) over one that means different things on
different devices (`smart`, `auto`), but cannot know what DP 104 and DP 106 are.

#### Connection

Same settings as Dehumidifier (IP, Device ID, Local Key, Protocol Version, Polling Interval, Offline Grace Period).

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Optional |
|---|:---:|---|---|---|---|
| `dp_onoff` |  | `onoff` | boolean | 1 | — |
| `dp_target_temp` |  | `target_temperature` | number | 2 | — |
| `target_temp_field` |  | — | number | 0 | ✓ `0` = the DP is the temperature itself |
| `dp_current_temp` |  | `measure_temperature` | number | 3 | ✓ `0` = disabled |
| `current_temp_field` |  | — | number | 0 | ✓ `0` = the DP is the temperature itself |
| `dp_mode` | <img src="assets/capabilities/heat_pump_mode.svg" height="24"> | `heat_pump_mode` | enum | 0 | ✓ `0` = disabled |
| `dp_preset` | <img src="assets/capabilities/heat_pump_preset.svg" height="24"> | `heat_pump_preset` | enum or bool | 0 | ✓ `0` = disabled |
| `dp_fault` |  | `alarm_generic` | bitfield / bool | 0 | ✓ `0` = disabled |
| `dp_power_level` | <img src="assets/capabilities/power_level.svg" height="24"> | `power_level` | number | 0 | ✓ `0` = disabled |
| `dp_silent` | <img src="assets/capabilities/heat_pump_silent.svg" height="24"> | `heat_pump_silent` | boolean | 0 | ✓ `0` = disabled |
| `dp_defrost` | <img src="assets/capabilities/heat_pump_defrost.svg" height="24"> | `heat_pump_defrost` | boolean / number / packed block | 0 | ✓ `0` = disabled |

**Readings (optional)** — each with a field setting (`…_field`, `0` = the DP is the value itself):

| Setting | Field setting | Capability | Unit | Default DP |
|---|---|---|---|---|
| `dp_return_temp` | `return_temp_field` | `measure_temperature.return` | °C | 0 (off) |
| `dp_outdoor_temp` | `outdoor_temp_field` | `measure_temperature.outdoor` | °C | 0 (off) |
| `dp_tank_temp` | `tank_temp_field` | `measure_temperature.tank` | °C | 0 (off) |
| `dp_power` | `power_field` | `measure_power` | W | 0 (off) |
| `dp_energy_today` | `today_energy_field` | `meter_power` | kWh (running total) | 0 (off) |

The temperatures use the measured-temperature divisor (`current_temp_divisor`, else
`temp_divisor`); power and energy are taken as they come.

#### A target inside a packed block

Some heat pumps have no target-temperature data point. They keep their settings in raw
`parameter_group` blocks instead — on the Power World PW58421, `parameter_group_1` (DP 118) is
twenty 4-byte big-endian numbers, and the fifth is the heating target in whole degrees. With
`target_temp_field` set, `dp_target_temp` names the block and the field says which number in it
is the target, counting from 1. `temp_divisor` applies as usual.

Reading is just that number. Writing is not: the block has to go back whole, so changing the
target also sends the other nineteen settings in it. To make sure those are the device's own
current values, the block written is always one the device reported **on this connection** — it
reports the block again after every change, so that copy is current. When there is none yet,
the app asks for it first and writes nothing until it arrives. After writing it waits for the
device to report the block back: if it reports a different target, it most likely clamped the
value to its range, and the log and the error say which value it took instead.

Some pumps never send the block when asked — the PW58421 sends it only when a setting changes.
After every reconnect the first change from Homey would then have nothing to write from. With
**Cloud Lookup** set up, the app asks the Tuya cloud at the same time as the pump: the cloud holds
the copy the manufacturer's app shows, and the pump reports every change to it, Homey's included.
A copy from the cloud is checked before it is written back — base64, whole 4-byte fields, as long
as the pump's own blocks once one has been seen, and a target in it that can be a temperature —
because a wrong block would not just set a wrong target, it would overwrite every other setting
in it. Without Cloud Lookup, the first change after a reconnect needs the pump to have reported
its block: change the target once in the manufacturer's app.

To find the field on another model, change the target in the manufacturer's app a few times and
compare the block between changes: the number that follows is the one.

#### Readings from a packed block

The Power World PW58425 reports its measurements only in blocks of 4-byte big-endian numbers:
DP 101 holds the temperatures, DP 140 power and consumption. Any reading can be taken from such
a block — set its DP to the block and its field to the position, counting from 1. Read-only:
nothing is ever written back.

On the PW58425, pairing sets these on its own (DP 180 starts with `PW58425`, and DP 101 is
80 bytes long):

| Reading | DP | Field |
|---|---|---|
| Current temperature (flow) | 101 | 2 |
| Return temperature | 101 | 1 |
| Outdoor temperature | 101 | 3 |
| Tank temperature | 101 | 8 |
| Power (W) | 140 | 5 |
| Energy today (kWh) | 140 | 11 |
| Target temperature | 111 | — |

Devices paired earlier: enter them under **Device Settings**. The tiles appear as soon as the
DP is set.

**Energy today** is what the pump counts since midnight, in whole kWh, starting again at 0 each
day. Homey Energy needs a meter that only goes up, so the app adds every increase to a running
total and shows that as `meter_power`; the total survives restarts. The first value after
pairing (or after changing the DP) is only a starting point and is not counted. A drop counts as
a new day only once Homey's date has changed too — a pump that briefly reports 0 after a restart
would otherwise count the day twice.

In 1.0.293 and 1.0.294 the field setting was called `energy_today_field`, a name Homey keeps to
itself, so the counter stayed at 0. A value entered back then is taken over into
`today_energy_field` when the app starts.

#### Silent Mode

The quiet or night mode most pumps carry as `SilentMode` — DP 117 on the Fairland /
Phalén family. Set `dp_silent` to it and the device gains a Silent mode switch, plus a
flow action, condition and trigger.

Which raw value means quiet is a setting rather than a rule, because the two disagree.
The data point is named `SilentMode`, which reads as `true` = quiet; on a measured
Fairland InverterPlus it is the other way round — `true` is Smart, `false` is Silence.

| Setting | Meaning | Default |
|---|---|---|
| `silent_true_means` | Whether `true` on that data point is the Smart mode or the quiet one | `smart` |
| `silent_values` | The two names, if the data point carries a named value instead of a switch | `smart,silence` |

If the switch reads off while the pump is audibly running quietly, set `silent_true_means`
to `silent`.

Some pumps name the two modes rather than switching them — a reported Fairland PSL puts
`smart` / `silence` on DP 102 where another Fairland puts a boolean on DP 117. The app
tells the two apart by what the device reports, so nothing needs choosing; only the two
names have to be in `silent_values`, normal mode first. On a boolean device that setting
is ignored.

#### Defrost

In cold, damp weather an air-water heat pump defrosts its outdoor coil every so often: it runs
the circuit backwards for a few minutes and takes the heat for it from the water. A reported
buffer tank lost 6 °C in five minutes. Set `dp_defrost` and the device gains a Defrosting
indicator, the triggers **Defrost started** and **Defrost ended**, and the condition **Defrost
is / is not running** — to stop a floor-heating circuit meanwhile, or switch on a backup heater.

| Setting | Meaning | Default |
|---|---|---|
| `dp_defrost` | The data point that shows the defrost | `0` (disabled) |
| `defrost_field` | `0`: the data point is a switch or a number itself, anything but `false` / `0` is a defrost. A number: the data point is a packed block, and this field in it, counting from 1, is not 0 while defrosting | `0` |
| `defrost_field_bytes` | Width of each value in the block: `2` or `4` bytes | `2` |

Few pumps have a data point of its own for it. The reported Avarma keeps it in DP 107, a block of
2-byte flags: fields 3 and 5 were 1 in a snapshot taken during a defrost and 0 in six taken in
normal operation — so `dp_defrost` 107, `defrost_field` 3. To find it on another model, save the
DP list once while the manufacturer's app shows the defrost and once in normal operation, and
compare the blocks. The first value after the app connects sets the indicator without firing a
trigger, and so does changing these settings.

**Example — keeping the floor heating warm during a defrost.** A user with the Avarma runs
these flows. The buffer tank used to lose 6 °C in a defrost; with them it loses 2.2 °C. A defrost
takes about four minutes on that pump.

| When | And | Then |
|---|---|---|
| **Defrost started** | — | Circulation pump off; a timeline note |
| **Defrost started** (after the pump) | **Defrost is running** | Backup heater on |
| **Defrost ended** | — | after 45 s circulation pump on; after 67 s backup heater off; a timeline note |
| Room temperature changed, at night | **Defrost is not running** | the usual night-setback logic |

The second check before the backup heater keeps it off if the defrost was over in the meantime,
and the delays give the heat pump time to switch back to heating before the circulation pump
draws water again.

Add a safety net. If the connection drops during a defrost and comes back, **Defrost ended**
still fires once the app sees the value again, because the indicator remembers the last one.
If the heat pump stays offline, though, nothing ends the defrost, and the pump stays off while
the backup heater runs. Two small flows close that gap:

| When | And | Then |
|---|---|---|
| **Defrost started** | after a 15-minute delay: **Defrost is running** | Circulation pump on; backup heater off |
| **Heat pump disconnected** | — | Circulation pump on; backup heater off |

#### Temperature Settings

| Setting | Description | Default |
|---|---|---|
| `temp_divisor` | Divide raw DP value to get °C for **both** target and measured temperature — use `10` if device sends e.g. `350` for 35 °C | 1 (auto-detected) |
| `current_temp_divisor` | Override divisor for the **measured temperature only** — use `10` if the current temp DP is ×10 but the target temp DP is raw °C (e.g. Weau). Set to `0` to fall back to `temp_divisor`. | 0 (uses `temp_divisor`) |
| `temp_min` | Minimum target temperature (°C) | 12 |
| `temp_max` | Maximum target temperature (°C) | 45 |
| `temp_step` | Step size for the temperature slider (°C) | 1 |

#### Mode & Preset Values

| Setting | Description | Default |
|---|---|---|
| `mode_values` | Comma-separated mode strings matching your device | `heat,cool,auto` |
| `preset_values` | Comma-separated preset names — for bool DPs the first value = false, second = true | `sleep,comfort,boost` |

Check **DP Debug** in app settings to find the exact strings your device sends. A bool
preset DP is handled automatically — set `preset_values` to two names and `false` takes
the first, `true` the second.

If your device reports a mode that `mode_values` does not list, the app now says so in
the log. A Tuya device discards an enum value it does not recognise without a word, so
this is what "the mode picker does nothing" looks like from outside.

Upper or lower case does not matter. Modes and presets show in lower case, and a command goes out in the case the device itself last reported on that DP: a device that sends `HEAT` gets `HEAT` back, one that sends `Heat` gets `Heat`. Without this, a device that only knows `HEAT` ignored every mode change from Homey without a word.

DP 117 has its own setting above and does not belong in `preset_values` — it is a switch
between two named modes, not one of three presets.

---

### Curtain Motor

Universal driver for curtain, blind and roller motors (Tuya category `cl`). Auto-detects all DP layouts at pairing time.

| Device | Control DP | Position DP | Work state DP | Fault DP |
|---|---|---|---|---|
| Zemismart v1 | DP 1 `open`/`stop`/`close` | DP 2 (0–100 %) | DP 7 | DP 10 |
| Zemismart v2 | DP 1 | DP 2 | DP 7 | DP 12 |
| Most category-cl motors | DP 1 | DP 2 | DP 7 | DP 10 or 12 |

#### Connection

Same settings as Dehumidifier (IP, Device ID, Local Key, Protocol Version, Polling Interval, Offline Grace Period).

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Optional |
|---|:---:|---|---|---|---|
| `dp_control` |  | `windowcoverings_state` | enum `open`/`stop`/`close` | 1 | — |
| `dp_percent_control` |  | `windowcoverings_set` | integer 0–100 % | 2 | — |
| `dp_percent_state` |  | `windowcoverings_set` | integer 0–100 % (read-only) | 0 | ✓ `0` = `dp_percent_control` does both |
| `dp_work_state` |  | `windowcoverings_state` | enum `opening`/`closing` (read-only) | 7 | ✓ `0` = disabled |
| `dp_fault` |  | `alarm_generic` | bitmap | 0 | ✓ `0` = disabled |

#### Device Settings

| Setting | Description | Default |
|---|---|---|
| `invert_position` | Enable if `0 %` = open and `100 %` = closed on your device | `false` |
| `invert_control` | Enable if Open physically closes the curtain. Swaps the commands and reads the motor's replies the same way round, so the tile shows the direction you pressed | `false` |
| `control_values` | What the control DP sends for open, stop and close, in the `name=value` form when the motor wants numbers — usually `open=1,close=2,stop=3`. The motor's reports are read back the same way. Pairing sets that list when the control DP reports a digit 1–3 | `open,stop,close` |

> **Position convention:** The driver maps `percent_control` where `0` = fully closed and `100` = fully open to Homey's `windowcoverings_set` (0.0–1.0). Enable `invert_position` if your device uses the opposite convention.

#### Target and actual position

Many motors keep two positions: `percent_control` (usually DP 2), where a position is asked for,
and `percent_state` (usually DP 3), where the curtain actually is. Opening and closing, or moving
the curtain by hand, changes only the second — so a tile that reads the first stays on the last
position that was *set*. On a reported motor DP 2 stayed on 100 while DP 3 went to 0.

Set `dp_percent_state` to that data point and the tile follows it; `dp_percent_control` is then
only used to send a position, and its own reports no longer move the tile. With Cloud Lookup set
up, pairing fills it in; a motor that has `percent_state` alone keeps it as its one position DP.
To check by hand: open **DP Debug**, switch on **Auto-refresh**, and move the curtain — the data
point that follows it is the one.

> **Zemismart v2 extra DPs:** DP 16 (`border` / limit calibration) and DP 19 (`position_best` / favourite position) are motor-setup commands — run the limit calibration from the Tuya/Smart Life app first, then use Homey for daily control.

---

### Thermostat

Universal driver for floor heating thermostats, room thermostats, TRVs (radiator valves), and zone valves.

A thermostat behind a Zigbee or Bluetooth gateway — a radiator valve behind a Tuya bridge — is added
through that gateway: when pairing, open **Behind a Zigbee or Bluetooth gateway?** and pick it. See
[Controlling a thermostat behind a gateway](#controlling-a-device-behind-a-gateway).

#### Connection

Same settings as Dehumidifier (IP, Device ID, Local Key, Protocol Version, Polling Interval, Offline Grace Period).
Plus `sub_device_cid` (**Sub-device ID (cid)**), only for a thermostat behind a gateway: IP, Device ID and Local
Key are then the gateway's. Leave it empty for a thermostat with its own connection.

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Optional |
|---|:---:|---|---|---|---|
| `dp_onoff` |  | `onoff` | boolean | 1 | — |
| `dp_target_temp` |  | `target_temperature` | number | 2 | — |
| `dp_current_temp` |  | `measure_temperature` | number | 3 | — |
| `dp_mode` | <img src="assets/capabilities/thermostat_mode.svg" height="24"> | `thermostat_mode` | enum | 4 | ✓ `0` = disabled |
| `dp_child_lock` | <img src="assets/capabilities/child_lock.svg" height="24"> | `child_lock` | boolean | 0 | ✓ `0` = disabled |
| `dp_battery` |  | `measure_battery` | number | 0 | ✓ `0` = disabled (TRVs only) |
| `dp_fault` |  | `alarm_generic` | bitfield | 0 | ✓ `0` = disabled |
| `dp_hvac_action` |  | `alarm_heat` | enum / bool / int | 0 | ✓ `0` = disabled — shows heating indicator when boiler is actively firing, or on a radiator valve when its valve state is `open` |

A thermostat that runs a compressor or a boiler by itself usually keeps its control settings —
hysteresis, restart delay, sensor calibration — on data points of its own, often from 101 up. This
driver has no capability for them, but they are ordinary data points:

- The **A data point changed** trigger and the **DP value is** condition read them.
- The **Send DP command** action writes them. Send the raw value: a temperature kept in tenths is
  `30` for 3.0 °C. Check the manufacturer's range for each one in the Tuya specification before
  writing.

#### Temperature Settings

| Setting | Description | Default |
|---|---|---|
| `temp_divisor` | Divide raw DP value to get °C — use `10` if device sends e.g. `220` for 22.0 °C (common on BHT-002 / Moes) | 1 (auto-detected) |
| `temp_min` | Minimum target temperature (°C) | 5 |
| `temp_max` | Maximum target temperature (°C) | 35 |
| `temp_step` | Step size for the temperature slider (°C) | 0.5 |

#### Mode Values

| Setting | Default |
|---|---|
| `mode_values` | `manual,auto,program` |

Common alternatives: `heat,cool,off` (HVAC), `auto,manual,holiday` (TRV), `comfort,eco,away` (floor heating).

Upper or lower case does not matter: a mode goes out in the case the device last reported it (`AUTO`, `Auto` or `auto`).

---

### Smart Kettle

Supports Tuya smart kettles with temperature control, keep-warm, and mode selection (Anko, Aeno, Kogan and others).

#### Connection

Same settings as Dehumidifier (IP, Device ID, Local Key, Protocol Version, Polling Interval, Offline Grace Period).

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Optional |
|---|:---:|---|---|---|---|
| `dp_onoff` |  | `onoff` | boolean | 1 | — |
| `dp_current_temp` |  | `measure_temperature` | number | 2 | — |
| `dp_target_temp` |  | `target_temperature` | number | 4 | ✓ `0` = disabled |
| `dp_keep_warm` | <img src="assets/capabilities/kettle_keep_warm.svg" height="24"> | `kettle_keep_warm` | boolean | 13 | ✓ `0` = disabled |
| `dp_status` | <img src="assets/capabilities/kettle_status.svg" height="24"> | `kettle_status` | enum | 15 | ✓ `0` = disabled |
| `dp_mode` | <img src="assets/capabilities/kettle_mode.svg" height="24"> | `kettle_mode` | enum | 16 | ✓ `0` = disabled |
| `dp_fault` |  | `alarm_generic` | bitfield | 0 | ✓ `0` = disabled |

#### Temperature Settings

| Setting | Description | Default |
|---|---|---|
| `temp_min` | Minimum target temperature (°C) | 40 |
| `temp_max` | Maximum target temperature (°C) | 100 |
| `temp_step` | Step size (°C) | 5 |

#### Mode & Status Values

| Setting | Default |
|---|---|
| `mode_values` | `boil,heat,keep_warm` |
| `status_values` | `standby,heating,cooling,warm,done` |

Some kettles use tea-specific modes (e.g. Aeno EK1S): `mzj_black,mzj_green,mzj_water,mzj_oolong,mzj_warm`.

---

### Wall Switch

Dedicated driver for 1/2/3/4-gang WiFi wall switches. Each gang gets its own tile and flow cards.

#### Connection

Same settings as Dehumidifier (IP, Device ID, Local Key, Protocol Version, Polling Interval, Offline Grace Period).

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Optional |
|---|:---:|---|---|---|---|
| `dp_switch_1` |  | `onoff` | boolean | 1 | — |
| `dp_switch_2` |  | `onoff.2` | boolean | 0 | ✓ `0` = disabled |
| `dp_switch_3` |  | `onoff.3` | boolean | 0 | ✓ `0` = disabled |
| `dp_switch_4` |  | `onoff.4` | boolean | 0 | ✓ `0` = disabled |
| `dp_countdown_1–4` |  | *(settings only)* | number | 0 | ✓ `0` = disabled |
| `dp_relay_status` |  | *(settings only)* | enum | 0 | ✓ `0` = disabled |

#### All Channels at Once

On a multi-gang switch the main on/off is channel 1 — the capability the tile carries, a
dashboard shows and a voice assistant reaches. "Kitchen off" then switches one channel of
two.

| Setting | Meaning | Default |
|---|---|---|
| `aggregate_main` | Main on/off controls every configured channel | off |

Switched on, the main on/off turns them all on or all off — off always reaching every
channel whatever it was doing — and reads as on while any one of them is on, including
after someone used the switch on the wall. Channel 1 moves to its own control beside the
others. No flows are involved and nothing loops.

Off by default, because turning it on changes what an existing flow on the main on/off
does.

#### Switch Names

Each switch tile can be renamed in **Settings → Switch Names**. Leave empty for the default name ("Power" / "Switch 2/3/4"). The app needs to be restarted for name changes to take effect.

---

### Doorbell

Event-driven driver for Tuya video doorbells. The device pushes events over the LAN connection — no polling is used (default `polling_interval = 0`).

Compatible devices include: **Marmitek Buzz LO**, **Bcom Majic IPBox**, **Cleverio CD-200**, and any Tuya doorbell that sends DP 136 (ring) or DP 115 (motion).

#### Connection

| Setting | Description | Default |
|---|---|---|
| `ip` | Device IP address | — |
| `device_id` | Tuya Device ID | — |
| `local_key` | Tuya Local Key (16 or 32 chars) | — |
| `version` | Protocol version | Auto-detect |
| `polling_interval` | Seconds between GET polls (`0` = push-only, recommended) | 0 |
| `offline_grace_seconds` | Seconds without data before marking device offline | 60 |

#### Event Data Points

These DPs fire a trigger when the device pushes a new value.

| Setting | Trigger | Type | Default DP | Notes |
|---|---|---|---|---|
| `dp_doorbell` | Doorbell rang | boolean | 136 | `true` = ring event |
| `dp_motion_event` | Motion detected | boolean | 115 | `true` = motion event |
| `dp_alarm_message` | Ring or motion via alarm message | string (base64) | 0 | DP 185 on some devices; decodes `ipc_doorbell` / `ipc_motion` JSON. Rings through it when `dp_doorbell` is `0`, detects motion through it when `dp_motion_event` is `0` |

> **Seed protection:** the ring and motion triggers are suppressed for the very first packet after each (re)connect to prevent false events. Subsequent packets fire normally.

#### Control Data Points

| Setting | Description | Type | Default DP | Optional |
|---|---|---|---|---|
| `dp_motion_switch` | Enable/disable motion detection | boolean | 134 | ✓ `0` = disabled |
| `dp_nightvision` | Night vision mode | number (`0`=auto, `1`=off, `2`=color) | 108 | ✓ `0` = disabled |
| `dp_chime_volume` | Chime volume (0–100) | number | 157 | ✓ `0` = disabled |
| `dp_device_volume` | Device speaker volume (0–100) | number | 160 | ✓ `0` = disabled |
| `dp_indicator` | Status LED on/off | boolean | 101 | ✓ `0` = disabled |
| `dp_recording` | Cloud/SD recording on/off | boolean | 150 | ✓ `0` = disabled |

#### Motion Settings

| Setting | Description | Default |
|---|---|---|
| `dp_motion_sensitivity` | DP for motion sensitivity (`0`=low, `1`=medium, `2`=high) | 106 |
| `motion_reset_seconds` | Seconds after which the motion alarm auto-clears | 30 |

---

### Presence Sensor

Driver for Tuya mmWave radar presence sensors. Push-driven — no polling is used (default `polling_interval = 0`).

The defaults match the **ZY-M100-WIFI** DP layout exactly. Sensors using a different layout are corrected automatically at pairing when Cloud Lookup credentials are saved.

#### Connection

| Setting | Description | Default |
|---|---|---|
| `ip` | Device IP address | — |
| `device_id` | Tuya Device ID | — |
| `local_key` | Tuya Local Key (16 or 32 chars) | — |
| `version` | Protocol version | Auto-detect |
| `polling_interval` | Seconds between GET polls (`0` = push-only, recommended) | 0 |
| `offline_grace_seconds` | Seconds without data before marking device offline | 60 |

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Notes |
|---|:---:|---|---|---|---|
| `dp_presence` |  | `alarm_motion` | enum | 1 | `presence` / `none` |
| `dp_alarm` |  | `alarm_generic` | enum | 6 | `checking_result`; anything other than `check_success` / `checking` raises the alarm |
| `dp_distance` | <img src="assets/capabilities/measure_distance.svg" height="24"> | `measure_distance` | number | 9 | Distance to closest target, cm |
| `dp_luminance` |  | `measure_luminance` | number | 104 | Illuminance, lux |
| `dp_dusk_threshold` | <img src="assets/capabilities/backlight_level.svg" height="24"> | `dusk_threshold` | enum | 0 | Ambient-light level below which the sensor reacts at all · ✓ `0` = disabled |
| `dp_motion_sensitivity` | <img src="assets/capabilities/comfort_level.svg" height="24"> | `motion_sensitivity` | enum | 0 | `low` / `middle` / `high` on a PIR · ✓ `0` = disabled |
| `dp_motion_hold_time` | <img src="assets/capabilities/countdown_left.svg" height="24"> | `motion_hold_time` | number | 0 | Seconds it keeps reporting after the last movement · ✓ `0` = disabled |
| `dp_motion_enabled` | <img src="assets/capabilities/self_clean.svg" height="24"> | `motion_enabled` | boolean | 0 | Switches the detection itself off and on · ✓ `0` = disabled |
| `dp_device_mode` | <img src="assets/capabilities/mode.svg" height="24"> | `sensor_mode` | enum | 0 | The sensor's own mode, `auto` / `manual` on a PIR; the names come from `device_mode_values` · ✓ `0` = disabled |

> **PIR sensors report differently from radar ones.** A radar module puts its presence state
> on DP 1 as `presence` / `none`; a reported PIR calls the same state `pir` and sits on DP 52.
> Both are read, along with `motion` and `occupied`, and a plain boolean. Its four settable
> data points above are words rather than numbers — `low` / `middle` / `high` for sensitivity,
> `2000lux` down to `5lux` for the threshold — and the value lists take the `name=value` form
> if yours numbers them instead. Pairing recognises all four by their manufacturer code names
> (`cds`, `pir_sensitivity`, `pir_delay`, `switch_pir`) when Cloud Lookup is configured.
>
> A PIR may also carry a mode — `device_mode`, typically DP 51, `auto` / `manual`. One reported
> unit switches its motion detection back on by itself a few minutes after it was switched off,
> while it is in `auto`; a flow that keeps switching it off races that timer. Pairing finds the
> mode by its code name; on a sensor that is already paired, enter the number under **Mode DP**.

##### The hold time's range

| Setting | Purpose | Default |
|---|---|---|
| `hold_time_min` | Shortest hold time the sensor accepts, in the unit it transports | 0 |
| `hold_time_max` | Longest hold time it accepts, same unit | 3600 |
| `hold_time_decimals` | Decimal places its value carries — `1` means it counts tenths of a second | 0 |
| `hold_time_step` | Smallest change it accepts, same unit | 1 |

A Tuya integer specification gives `min` and `max` as the **raw** numbers the device
transports and says separately where the decimal point belongs. A hold time of 5 to 3600
seconds declared with one decimal reads `{"min":50,"max":36000,"scale":1}` — so a sensor whose
slider ran to 36000 was showing its own raw span, which is one hour, not ten. The four
settings above hold that span; the tile stays in seconds and divides and multiplies by ten on
the way in and out.

They are filled in at pairing from the manufacturer's specification, and **Fix It → Update
pickers on existing devices** fills them on a sensor that is already paired — all four
together, since raw bounds without their decimal place describe a different range. Left at their defaults, the tile
behaves exactly as before: a 0–3600 second slider with no conversion. A value between 0 and
`hold_time_min` is one the sensor cannot accept, so the tile snaps it to 0 rather than sending
an impossible one; 0 itself stays reachable.
>
> The radar settings below are a different thing: they exist in the manifest for pairing
> auto-detection and are not written to the device.

#### Radar Settings

These are device settings rather than tiles — they configure the radar itself.

| Setting | Description | Default DP |
|---|---|---|
| `dp_sensitivity` | Radar sensitivity, 0–9 | 2 |
| `dp_near_detection` | Near detection limit, 0–1000 cm (step 10) | 3 |
| `dp_far_detection` | Far detection limit, 0–1000 cm (step 10) | 4 |
| `dp_detection_delay` | Seconds before presence is reported | 101 |
| `dp_fading_time` | Seconds before presence clears after the room empties | 102 |

---

### Smoke Detector

Driver for Tuya WiFi smoke detectors (category `ywbj`). Read-only apart from two commands: silencing a sounding alarm and starting the detector's own self-test.

Polling defaults to **300 seconds** rather than the 30 the mains-powered drivers use. A detector pushes its alarm the moment it sounds, so the poll only refreshes the battery reading — and on a cell-powered detector every request answered is battery spent. Set it to `0` to switch polling off entirely.

The concentration on `dp_smoke_value` rises before the alarm trips, which makes it the one reading you can build an early warning on — see the **Smoke level rose above** trigger. Reported in plain ppm; if a detector scales it differently the raw value shows in **DP Debug**.

> **The battery data points are not settled.** Tuya's specification calls DP 14 the level and DP 15 the percentage; a reported implementation had them the other way round. So neither is trusted: the driver reads the *value* and decides. A number is a percentage, a word is a level. A swapped pair therefore still lands correctly, and the defaults only have to be plausible.

#### Connection

| Setting | Description | Default |
|---|---|---|
| `ip` | Device IP address | — |
| `device_id` | Tuya Device ID | — |
| `local_key` | Tuya Local Key (16 or 32 chars) | — |
| `version` | Protocol version | Auto-detect |
| `polling_interval` | Seconds between GET polls (`0` = push-only) | 300 |
| `offline_grace_seconds` | Seconds without data before marking device offline | 60 |

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Notes |
|---|:---:|---|---|---|---|
| `dp_smoke` |  | `alarm_smoke` | enum / bool | 1 | Read as an alarm whether the detector sends a word or a switch |
| `dp_smoke_value` | <img src="assets/capabilities/smoke_level.svg" height="24"> | `smoke_level` | number | 2 | Smoke concentration in ppm; `0` = disabled |
| `dp_battery_percent` |  | `measure_battery` | number | 15 | `0` = disabled |
| `dp_battery_state` |  | `alarm_battery` | enum | 14 | `low` / `middle` / `high`; `0` = disabled |
| `dp_tamper` |  | `alarm_tamper` | enum / bool | 0 | Detector removed from its base; `0` = disabled |
| `dp_self_test` |  | `alarm_generic` | enum | 9 | `checking_result`; anything other than a success word raises the alarm |

#### Commands

Written to, never read. Both are reachable from flow cards.

| Setting | Description | Default DP |
|---|---|---|
| `dp_self_test_start` | Starts the detector's self-test | 8 |
| `dp_muffling` | Silences a sounding alarm | 16 |

#### Interpretation

| Setting | Description | Default |
|---|---|---|
| `smoke_alarm_values` | Comma-separated words that mean smoke, for detectors with a different vocabulary. A word that is neither in this list nor a known word for "no smoke" is reported once and treated as no smoke — on a detector, a false alarm gets switched off, which is the worse way to be wrong | `alarm` |
| `battery_low_percent` | Raises the battery alarm at or below this percentage. Only used where the detector reports a percentage | 15 |

---

### EV Charger

Driver for Tuya EV chargers (category `qccdz`). Single-phase and three-phase units are both supported, verified against every EV-charger configuration published in the [tuya-local](https://github.com/make-all/tuya-local) project.

Uses Homey's native EV charger capabilities, so the built-in **Start charging** / **Stop charging** actions, the **Is charging** condition and the charging-state trigger are all available without custom flow cards.

#### Connection

| Setting | Description | Default |
|---|---|---|
| `ip` | Device IP address | — |
| `device_id` | Tuya Device ID | — |
| `local_key` | Tuya Local Key (16 or 32 chars) | — |
| `version` | Protocol version | Auto-detect |
| `polling_interval` | Seconds between GET polls | 30 |
| `reconnect_interval` | Minutes between reconnect attempts while offline (`0` = disabled) | 0 |
| `offline_grace_seconds` | Seconds without data before marking device offline | 60 |

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Notes |
|---|:---:|---|---|---|---|
| `dp_switch` |  | `evcharger_charging` | boolean | 18 | Homey's standard charge switch |
| `switch_on_value` / `switch_off_value` |  | — | text | empty | Only for chargers that start and stop with a text command — see Goodcell below |
| `dp_work_state` |  | `evcharger_charging_state` | enum | 3 | Tuya's 8 states mapped onto Homey's 5 — see below |
| `dp_charge_current` |  | `target_power` | number | 4 | Charger speaks amps, Homey speaks watts |
| `dp_phase_a` |  | voltage / current / power | raw | 6 | Packed DP: 2 B voltage ×0.1 V, 3 B current ×0.001 A, then power in W. Both the 8-byte and 7-byte layouts are decoded automatically |
| `dp_voltage_a` / `_b` / `_c` |  | `measure_voltage` (+`.b` `.c`) | number | 0 | Plain numeric voltage, one DP per phase — for chargers that do not use the packed DP |
| `dp_current_a` / `_b` / `_c` |  | `measure_current` (+`.b` `.c`) | number | 0 | Plain numeric current, one DP per phase |
| `dp_phase_b` |  | `measure_*.b` (L2) | raw | 0 | Three-phase only, typically 7 |
| `dp_phase_c` |  | `measure_*.c` (L3) | raw | 0 | Three-phase only, typically 8 |
| `dp_phase_json` |  | all of the above at once | JSON | 0 | For chargers that send every measurement in one data point instead of three packed blocks — see below |
| `dp_power_total` |  | `measure_power` | number | 0 | Plain watts, typically 9 (or 5 on some single-phase units). Takes priority over the power decoded from Phase A |
| `dp_session_energy` | <img src="assets/capabilities/bolt.svg" height="24"> | `charge_session_energy` | number | 25 | Energy of current / last session |
| `dp_energy_total` |  | `meter_power.charged` | number | 0 | Charger's own lifetime counter, typically 1 — see below |
| `dp_fault` | <img src="assets/capabilities/alert.svg" height="24"> | `alarm_generic` + `fault_code` | bitmap | 10 | 16-bit bitmap; raw code also exposed as a sensor |
| `dp_connection_state` |  | connection state | enum | 13 | Control-pilot state (`controlpi_*`) · ✓ `0` = disabled |
| `dp_work_mode` |  | charging mode | enum | 0 | Typically 14 — see below · ✓ `0` = disabled |
| `dp_temperature` |  | `measure_temperature` | number | 0 | Typically 24 · ✓ `0` = disabled |
| `dp_timer_on` |  | delayed start (h) | number | 0 | Typically 28 · ✓ `0` = disabled |
| `dp_live_updates` |  | live measurements | enum | 0 | Typically 27 · ✓ `0` = disabled — see below |
| `dp_clear_energy` |  | reset device counter | boolean | 0 | Write-only pulse, typically 16 · ✓ `0` = disabled |

#### Power / Current Conversion

Homey controls the charge rate in watts (`target_power`), the charger accepts amps. The conversion is `W = A × voltage × phases`.

| Setting | Description | Default |
|---|---|---|
| `current_min` / `current_max` | Physical amp range of your charger (e.g. 6–16 for 3.7 kW, 6–32 for 7.4 kW). Tuya often reports a far wider range than the hardware allows | 6 / 16 |
| `phase_count` | 1 or 3 — detected at pairing from the number of phase DPs reported | 1 |
| `nominal_voltage` | Grid voltage used for the conversion | 230 |

A 16 A single-phase charger becomes a 0–3680 W slider in 230 W steps (1 A each). Anything below the charger's minimum current is treated as idle and stops the charge, rather than requesting an impossible current.

#### DP Scaling

Chargers are not consistent here, and a single pairing snapshot cannot tell the variants apart — so each scale has its own setting. Defaults match the large majority; change one only if a reading is off by a factor of ten or a hundred.

| Setting | Description | Default |
|---|---|---|
| `current_scale` | `1` = raw value is amps · `0.1` = raw value is amps × 10 | 1 |
| `voltage_scale` | Scale for the separate voltage DPs. `2359` for 235.9 V means `0.1` | 1 |
| `amp_scale` | Scale for the separate current DPs — the current that flows, not the limit above | 1 |
| `power_scale` | Multiplier turning the total power DP into watts. `110` for 11 kW means `100` | 1 |
| `temp_scale` | `435` for 43.5 °C means `0.1` | 1 |
| `session_energy_scale` | `0.01` = raw value is kWh × 100 · `1` = raw value is kWh | 0.01 |
| `total_energy_scale` | Same options, for the lifetime counter — some chargers scale it differently from the session counter | 0.01 |

#### Charging State Mapping

Tuya reports eight states, Homey has five:

| Tuya `work_state` | Homey `evcharger_charging_state` |
|---|---|
| `charger_free`, `charger_free_fault` | Not plugged in |
| `charger_insert`, `charger_wait`, `charger_end`, `charger_fault` | Plugged in |
| `charger_charging` | Charging |
| `charger_pause` | Paused |

The exact Tuya state stays available through the **Detailed charger state changed** trigger and its matching condition, which can tell *waiting* from *finished*.

#### Goodcell Firmware (Feyree)

Some Feyree wallboxes run Goodcell firmware with data points of their own, outside Tuya's
standard set, so Cloud Lookup sees only stale standard values for them. Read from a reported
three-phase unit:

| DP | Meaning | Setting |
|---|---|---|
| 101 | State: `no_connet`, `connect`, `wait_rfid`, `charing`, `wait_charing`, `finish`, `error` (the typos are the firmware's) | `dp_work_state` = 101 |
| 124 | Start / stop as text: `OpenCharging`, `CloseCharging`; `WaitOperation` in between | `dp_switch` = 124, `switch_on_value` = `OpenCharging`, `switch_off_value` = `CloseCharging` |
| 113 | Model: `Max16A` or `Max32A` | — |
| 114 / 115 | Charge current in A — 114 on a `Max16A` unit (6–16 A), 115 on a `Max32A` unit (6–32 A) | `dp_charge_current` = 114 / 115, `current_max` = 16 / 32 |

| Goodcell state | Homey `evcharger_charging_state` |
|---|---|
| `no_connet` | Not plugged in |
| `connect`, `wait_rfid`, `finish` | Plugged in |
| `charing` | Charging |
| `wait_charing` | Paused (delayed start) |
| `error` | Unchanged — the fault itself comes through `dp_fault` |

Adding the charger detects all of this from its live values. On a charger added earlier, set it
by hand. With command values set, what the charger reports on DP 124 is not read into the
switch: it says `CloseCharging` or `WaitOperation` during and after a charge it ended itself.
The switch follows the state instead and shows whether the car is charging. Both values empty —
the default — keeps the plain on/off switch, and a charger added before this keeps working
exactly as it did.

#### Notes

> **Some chargers send everything as JSON in one data point.** Instead of three
> packed phase blocks they write, on data point 102:
>
> ```
> {"L1":[2320,55,12],"L2":[2320,58,13],"L3":[2320,56,13],
>  "t":370,"p":39,"d":54150,"e":113}
> ```
>
> Each phase is voltage, current and power in tenths of its unit, `t` is the
> temperature and `p` the total power. The reading checks
> out against the charger itself: 232.0 V × 5.5 A comes to 1.28 kW against the
> 1.2 kW reported, the three phases add up to 3.8 kW against the stated 3.9, and the
> vehicle reported 4.1 kW at the same moment.
>
> Set **DP Phase JSON** to 102 and leave **DP Phase A / B / C** at 0 — the packed
> reader cannot make sense of JSON and would produce obviously wrong readings.
>
> **`e` is the session energy, in tenths of a kilowatt-hour.** That was finally settled
> by measurement rather than inference: the reporter held the block against his
> charger's own app at the same moment, three times — `e=28` against 2.8 kWh, `e=12`
> against 1.2, `e=14` against 1.4. It is also the same convention as the rest of the
> block, where 2320 is 232.0 V, 55 is 5.5 A and 370 is 37.0 °C, and as the charge
> history record, which writes 12.1 kWh as `121`.
>
> **The detour in between was my mistake, and it is worth recording.** One version
> pointed at `d` instead, because 9010 and 11410 read as watt-hours ran towards a
> session that ended at 12.1 kWh, while `e` stood at 14 and 21 — "long past", I wrote.
> But that the session was nearly finished at those moments I knew only from `d`
> itself. I put the assumption I was testing into the test. Read early in a session,
> 1.4 and 2.1 kWh are unremarkable.
>
> **`d` is the running session's duration, in tenths of a second** — measured the same
> way. The charger writes `charge: t=1225s e=1.130kWh` on a text data point, and at
> that same moment the block read `d=12350` and `e=11`: 1235 seconds against 1225, a
> ten-second difference that is exactly the polling interval. Two older readings
> confirm it independently — 240 seconds and 0.7 kWh apart, which is 10.5 kW, the
> power both of them reported.
>
> So **every field in the block counts in tenths of its unit, without exception**:
> 2320 is 232.0 V, 55 is 5.5 A, 370 is 37.0 °C, 39 is 3.9 kW, 113 is 11.3 kWh and
> 12350 is 1235.0 seconds. `d` is written to the **Logs** tab rather than mapped,
> because there is no tile for a charging duration.
>
> **Where the session energy really is.** The same charger writes a record after every
> completed charge, on DP 105:
>
> ```json
> {"t":"2026-09-20 15:09:32","s":"15:09","e":"17:42","d":9159,"c":121}
> ```
>
> This one block is the only value on the device that can be checked rather than
> guessed, and it checks out three ways: `s` to `e` spans 9148 seconds, `d` counts
> 9159 — the same span to the second instead of the minute — and `c` of 121 is the
> 12.1 kWh the manufacturer's app showed for exactly that charge, after the 2 h 32 min
> `d` confirms. Set **Charge History DP** to 105 and the session tile is exact.
>
> It also settles the vocabulary: in this firmware `d` means *duration*, not energy —
> which is reason enough not to read the `d` next door as kilowatt-hours.
>
> Each record is counted into the lifetime total once, identified by its timestamp, so
> a reconnect does not count the same charge twice. The whole charge is added rather
> than a delta: a 12 kWh session followed by an 8 kWh one must add 8, and the
> rising-counter arithmetic would have added nothing. The first record seen after
> pairing is remembered but not counted — it may be days old.

> **Total energy:** many chargers expose a lifetime counter (DP 1) that reports a plausible value but never updates over the local connection. Because one reading cannot distinguish a working counter from a frozen one, `dp_energy_total` defaults to `0` and the total is accumulated from the session counter instead — which works on every model tested. Set it to `1` if your charger's own counter does update.

> **Switch data points that only take commands.** Some chargers accept start and stop on a
> write-only point — `x_do_charge`, DP 140, on one reported unit — which confirms nothing and
> reports nothing. Starting the charge from the manufacturer's app left Homey's switch where
> it stood, while the state tile beside it was right all along, because that comes from a
> different data point. The switch is now followed from the reported state instead, but only
> while the switch DP has never reported a value of its own; the moment one does, it governs
> again and this stops. *Plugged in, idle* counts as on — the charger is enabled, the car
> simply isn't drawing — and unplugged touches nothing, since it says nothing about whether
> the charger is enabled.

> **Live measurements:** some chargers only stream voltage / current / power while their `online_state` DP is set to `online`. Set `dp_live_updates = 27` and the app re-asserts it on every reconnect.

> **Charging modes:** chargers usually advertise five modes (immediate, to %, fixed kWh, scheduled, delayed) but implement far fewer — on many units only *Charge Now* does anything. DP 33 (`mode_set`) is a bitmask declaring what the hardware actually supports and is more trustworthy than the advertised enum. `dp_work_mode` is therefore disabled by default.

---

### Energy Meter

DIN-rail meters, clamp meters and metering circuit breakers — Tuya categories `zndb` and `dlq`.

Separate from the Smart Plug because here the measurement is the point and the switch is optional.
A clamp meter in a distribution board has no switch at all, and the plug driver — declared as a
socket with `onoff` in its manifest — gives one anyway: a dead toggle on a device that cannot switch
anything. `dp_switch` is therefore **0 by default**; set it only on a breaker that really switches
what it measures.

#### Connection

Same settings as Dehumidifier (IP, Device ID, Local Key, Protocol Version, Polling Interval,
Command Gap, Offline Grace Period).

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Optional |
|---|:---:|---|---|---|---|
| `dp_power` |  | `measure_power` | number | 19 | — |
| `dp_voltage` |  | `measure_voltage` | number | 20 | — |
| `dp_current` |  | `measure_current` | number | 18 | — |
| `dp_energy` |  | `meter_power` | number | 17 | ✓ `0` = disabled |
| `dp_switch` |  | `onoff` | boolean | **0** | ✓ only for breakers |
| `dp_power_factor` | <img src="assets/capabilities/power_factor.svg" height="24"> | `power_factor` | number | 0 | ✓ `0` = disabled |
| `dp_fault` |  | `alarm_generic` | number | 26 | ✓ any value above zero raises the alarm |
| `dp_energy_exported` |  | `meter_power.exported` | number | 0 | ✓ energy fed back into the grid, typically 23. Uses `kwh_scale` |
| `dp_phase_a` |  | voltage / current / power | raw | 0 | ✓ packed phase value, typically 6 — see below |
| `dp_phase_b` / `dp_phase_c` |  | `measure_*.l2` / `.l3` | raw | 0 | ✓ three-phase meters, typically 7 and 8 |

Defaults are the classic Tuya metering block (17 / 18 / 19 / 20), which is what most single-phase
meters use. DPs 21–25 are the factory calibration coefficients — read-only, never useful, and
deliberately not logged as unmapped.

#### Scaling

| Setting | Default | Example |
|---|---|---|
| `power_scale` | `0.1` | raw 4538 → 453.8 W |
| `voltage_scale` | `0.1` | raw 2376 → 237.6 V |
| `current_scale` | `0.001` | raw 2491 → 2.491 A |
| `kwh_scale` | `0.01` | raw 364 → 3.64 kWh |

Pairing also recognises the shifted layout — energy on DP 20, current 21, voltage 22,
power 23 — and sets `kwh_scale` to `0.001` with it, since `add_ele` carries scale 3 there.
See the Smart Plug section for what distinguishes the two.

Values are rounded to the number of decimals the divisor can express, so a raw 2376 becomes 237.6 V
rather than 237.60000000000002 in Insights for ever. **Check measurement scaling** on the Fix It tab
reads the divisor Tuya declares and offers to correct these.

#### What the numbers alone cannot tell you

A meter reports numbers and almost nothing else, and one number looks much like another — a voltage
of 2376 and an energy total of 2376 are the same integer. Local detection therefore resolves the
conventional block and mains voltage, and leaves the rest to Cloud Lookup, which knows the
manufacturer's code names (`cur_power`, `add_ele`, `cur_voltage`, …). Across the 42 single-DP meter
definitions in the tuya-local catalogue the local heuristic identifies six; a wider number table
would reach twelve and get much of the rest wrong, because DP 103 is the power on seven models, the
voltage on three and the current on two. A confident wrong reading on a meter is worse than none.

If nothing could be identified, pairing says so rather than handing over a silent device.

#### Three-phase meters and packed phases

Some meters — most three-phase ones among them — pack voltage, current and power for a phase into
one binary value, usually on DP 6, 7 and 8 (28 of the 70 definitions in the catalogue). Supported
since 1.0.301, checked against a reported SDM01: its DP 6 `CSAAAAAAAAA=` reads 233.6 V, matching the
meter's own app.

| Bytes | Content |
|---|---|
| 0–1 | voltage ×0.1 V |
| 2–4 | current ×0.001 A |
| 5–7 | power in W |

Pairing recognises them and sets them up with DP 1 as the energy drawn and DP 23 as the energy
returned; the power, voltage and current DPs are set to 0, because on these meters 17–20 are alarm
settings and a serial number.

- **Three phases** (`dp_phase_b` or `dp_phase_c` set): each phase gets its own voltage, current and
  power tiles (L1–L3). **Power** is the total of the three, unless `dp_power` names a DP that
  sends one. The plain Voltage and Current tiles are removed, since one value cannot stand for
  three phases. The *Current is above* card checks the highest phase.
- **One phase** (only `dp_phase_a`): it fills the normal tiles.

Current and power are read with a sign, so energy fed back shows as negative power. Which sign
scheme these meters use is not documented; both possible ones are recognised. A meter paired
before 1.0.301 has to be paired again, or have the DPs entered by hand.

---

### Weather Station

WiFi weather stations with outdoor sensors — indoor and outdoor temperature and humidity, barometric
pressure, wind speed, gust and direction, and rainfall.

#### Connection

Same settings as Dehumidifier. **Polling Interval defaults to 300 s**: these stations report on their
own schedule and nothing is gained by asking more often.

#### Temperature and Humidity

| Setting | Icon | Capability | Default DP |
|---|:---:|---|---|
| `dp_temp_in` |  | `measure_temperature` (indoor) | 101 |
| `dp_hum_in` |  | `measure_humidity` (indoor) | 102 |
| `dp_temp_out` |  | `measure_temperature.outdoor` | 103 |
| `dp_hum_out` |  | `measure_humidity.outdoor` | 104 |
| `dp_temp_extra` |  | `measure_temperature.extra` | 0 |
| `dp_hum_extra` |  | `measure_humidity.extra` | 0 |
| `dp_temp_ch3` |  | `measure_temperature.ch3` | 0 |
| `dp_hum_ch3` |  | `measure_humidity.ch3` | 0 |

`temp_divisor` and `humidity_divisor` default to `10` — these stations send tenths.

Stations with several outdoor sensors number their channels. A three-channel one usually
puts channel 1 on 103/104 (which the defaults already cover as *outdoor*), channel 2 on
105/106 and channel 3 on 107/108. Those last four default to `0` so a single-sensor station
does not get four empty tiles; with Cloud Lookup set up they are filled in by name at pairing.

> **A channel with no sensor paired to it reports the bottom of its own range**, not nothing —
> −500 on these channels, −200 on `temp_current`. Divided by ten that is −50 °C and −20 °C, and
> only the first of those is impossible: −20 °C is an ordinary winter reading in the north. So
> the driver discards a temperature below **−40 °C** and leaves the tile empty, which is what an
> unpaired channel actually is. Anything warmer is treated as a measurement.

#### Sensor Batteries

| Setting | Icon | Capability | Default DP |
|---|:---:|---|---|
| `dp_sensor_battery` |  | `alarm_battery` + `.ch1` … `.ch3` | 0 |

These stations pack every channel's battery state into one raw data point, usually **130**. The
block decodes as pairs of channel number and level, with `0xff` for a channel that has no sensor —
a channel marked absent gets neither a warning nor an all-clear, because there is no battery to
report on. `sensor_battery_low_at` (default `1`) sets when a level counts as low.

The level's scale is the station's own and Tuya does not publish it, so no percentage is invented.
The first successful read is written to the **Logs** tab in full, so you can see what your station
counts in before choosing a threshold. A block that does not decode as ascending channel pairs is
left alone and reported once.

#### Pressure, Wind and Rain

| Setting | Icon | Capability | Default DP |
|---|:---:|---|---|
| `dp_pressure` |  | `measure_pressure` | 109 |
| `dp_wind` |  | `measure_wind_strength` | 110 |
| `dp_gust` |  | `measure_gust_strength` | 111 |
| `dp_wind_dir` | <img src="assets/capabilities/wind_direction.svg" height="24"> | `wind_direction` + `measure_wind_angle` | 112 |
| `dp_rain_1h` |  | `measure_rain_intensity` | 113 |
| `dp_rain_24h` |  | `measure_rain` | 114 |
| `dp_rain_total` |  | `measure_rain.total` | 134 |

`wind_divisor` defaults to **1**: these stations send whole units, and a divisor of 10 produced gust
readings with a decimal place the hardware does not have.

`wd_values` maps the raw direction index onto compass points, in order from north clockwise —
`N,NNE,NE,ENE,E,ESE,SE,SSE,S,SSW,SW,WSW,W,WNW,NW,NNW`. That one data point feeds two capabilities
on purpose: `wind_direction` carries the compass point that the tile shows, and Homey's own
`measure_wind_angle` keeps the degrees, so a flow can use whichever it needs.

#### Comfort

| Setting | Icon | Capability | Default DP |
|---|:---:|---|---|
| `dp_comfort` | <img src="assets/capabilities/comfort_level.svg" height="24"> | `comfort_level` | 126 |

`comfort_values` maps the raw strings the station sends onto that picker, default
`moist,dry,comfortable,na`.

---

### Ultrasonic Level Sensor

Tank and cistern level sensors: an ultrasonic head measures the distance down to the liquid and
reports both a depth and a percentage, plus configurable high and low alarm thresholds.

#### Connection

Same settings as Dehumidifier.

#### Data Points

| Setting | Icon | Capability | Type | Default DP |
|---|:---:|---|---|---|
| `dp_level_percent` | <img src="assets/capabilities/liquid_level.svg" height="24"> | `liquid_level` | number | 22 |
| `dp_depth` | <img src="assets/capabilities/measure_distance.svg" height="24"> | `measure_distance` | number | 2 |
| `dp_state` | <img src="assets/capabilities/liquid_state.svg" height="24"> | `liquid_state`, `alarm_tank_empty`, `alarm_tank_full` | enum | 1 |

`depth_divisor` defaults to `1000` — the depth arrives in millimetres. Homey shows it in centimetres.

The divisor turns the raw value into metres: `100` for a sensor that counts in centimetres, `1000` for one
that counts in millimetres. Before 1.0.269 it turned the value into centimetres, so a sensor set up then
had `1` or `10`, and read 100 times too high afterwards. The app now changes those two values to `100` and
`1000` once, says so in the log, and writes a warning whenever a depth comes out above the 1000 cm the tile
can show. A changed divisor applies to the last reading as soon as it is saved.

`state_values` maps the raw strings, default `normal,lower_alarm,upper_alarm`. The state drives
three capabilities from the one data point: the `liquid_state` picker showing which of the three it
is, plus an empty and a full alarm that a flow can react to directly.

#### Thresholds and Installation

These are written by flow actions rather than read as capabilities, which is why they sit in their
own group. Their DP numbers only need changing if your sensor arranges them differently.

| Setting | Meaning | Default DP |
|---|---|---|
| `dp_max_set` | High threshold | 7 |
| `dp_mini_set` | Low threshold | 8 |
| `dp_upper_switch` | High alarm enabled | 14 |
| `dp_lower_switch` | Low alarm enabled | 15 |
| `dp_install_height` | Mounting height above the tank floor | 19 |
| `dp_depth_full` | Depth that counts as full | 21 |

Each of these is followed by a read-only field showing the value the device currently
holds, with the raw number beside it. The app asks for them explicitly after connecting:
they are settings inside the device and never change, so a device that only reports what
moves would never send them at all.

#### Your Own Alarm Thresholds

The thresholds above are the device's own. Reaching one sets off its alarm, and on some
models a loud buzzer — so they cannot simply be moved to get an earlier warning in Homey.

| Setting | Meaning | Default |
|---|---|---|
| `own_low_percent` | Raise the empty alarm in Homey at this percentage | 0 (off) |
| `own_high_percent` | Raise the full alarm in Homey at this percentage | 0 (off) |

Set either and that alarm is computed from the level instead of from the device's own
state, and takes precedence over it — the device reporting `normal` no longer withdraws
a warning you asked for. At `0` nothing changes.

`liquid_state` keeps reporting what the device says either way. It is the device's own
statement; the alarms are where Homey's judgement belongs.

---

### Air Quality Monitor

Driver for Tuya WiFi air quality monitors (category `hjjcy` / `pm25`) — the desk-sized boxes that show CO2, particulates and formaldehyde on a small display. Read-only apart from three controls: the alarm volume, the display backlight and the buzzer.

Every reading has its own data point setting, and `0` switches one off — the tile disappears with it. A monitor that measures four of these ten things therefore ends up with four tiles rather than six empty ones, and with **Cloud Lookup** set up that sorting happens by itself at pairing.

> **The monitor carries its own alarm limits.** Three of them are readable — CO2, CO and PM2.5 — and where one is, the matching alarm compares the measurement against it. The threshold stays the one set on the monitor itself rather than a second one kept in Homey, so changing it on the device changes it here too.

> **Temperature and humidity default to Automatic.** Tuya specifies these monitors in tenths and the reported one sends whole degrees anyway, so the driver decides per reading: what cannot be a room temperature as a whole number is one in tenths, and a humidity above 100 can only be tenths of a percent. The monitor's own display, read alongside, shows whole degrees too.

> **Formaldehyde and TVOC are sent as µg/m³ and passed through untouched.** That is settled by reading one monitor against its own display: the display stood at `0.003 mg/m³` while the data point carried `3`. A thousandth of a milligram is a microgram, which is the unit Homey charts, so no conversion is needed and none is made. Tuya still does not publish the unit, so `ch2o_scale` and `tvoc_scale` remain there for a monitor that disagrees with its own display.

#### Connection

| Setting | Description | Default |
|---|---|---|
| `ip` | Device IP address | — |
| `device_id` | Tuya Device ID | — |
| `local_key` | Tuya Local Key (16 or 32 chars) | — |
| `version` | Protocol version | Auto-detect |
| `polling_interval` | Seconds between GET polls (`0` = push-only) | 60 |
| `offline_grace_seconds` | Seconds without data before marking device offline | 60 |
| `fire_and_forget` | Send commands without waiting for acknowledgement | Off |

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Notes |
|---|:---:|---|---|---|---|
| `dp_aqi` |  | `level_aqi` | enum | 1 | The monitor's overall verdict, mapped onto Homey's six steps — see `aqi_levels` |
| `dp_temperature` |  | `measure_temperature` | number | 2 | Scaled by `temp_scale` |
| `dp_humidity` |  | `measure_humidity` | number | 3 | Scaled by `humidity_scale` |
| `dp_co2` |  | `measure_co2` | number | 4 | ppm |
| `dp_ch2o` |  | `measure_ch2o` | number | 5 | Formaldehyde; scaled by `ch2o_scale` |
| `dp_pm25` |  | `measure_pm25` | number | 7 | µg/m³ |
| `dp_pm1` |  | `measure_pm1` | number | 8 | µg/m³ |
| `dp_pm10` |  | `measure_pm10` | number | 9 | µg/m³ |
| `dp_pm03` | <img src="assets/capabilities/pm03_level.svg" height="24"> | `pm03_level` | number | 107 | The one reading Homey has no capability of its own for |
| `dp_tvoc` |  | `measure_tvoc` | number | 101 | Scaled by `tvoc_scale` |
| `dp_co` |  | `measure_co` | number | 102 | ppm |
| `dp_battery` |  | `measure_battery` | number | 22 | Also raises `alarm_battery` below `battery_low_percent` |
| `dp_charging` |  | `battery_charging_state` | bool | 23 | `charging` or `discharging`; the monitor does not report a third state |

#### The monitor's own alarm limits

| Setting | Icon | Capability | Default DP | Notes |
|---|:---:|---|---|---|
| `dp_co2_alarm` |  | `alarm_co2` | 104 | Alarm while the CO2 reading is above this limit |
| `dp_co_alarm` |  | `alarm_co` | 113 | Alarm while the CO reading is above this limit |
| `dp_pm25_alarm` |  | `alarm_pm25` | 114 | Alarm while the PM2.5 reading is above this limit |

Each needs its own measurement as well: the limit alone says nothing. `0` switches that alarm off.

A data point that reports true/false is never read as a measurement — a wrongly guessed
number lands on a switch often enough, and `1` on a CO2 tile looks like a reading. It is
left alone and reported once instead.

#### Interpretation

| Setting | Description | Default |
|---|---|---|
| `temp_scale` | `auto`, as sent, or tenths | `auto` |
| `humidity_scale` | `auto`, as sent, or tenths | `auto` |
| `ch2o_scale` | Factor from what the monitor sends to µg/m³ | as sent |
| `tvoc_scale` | Factor from what the monitor sends to µg/m³ | as sent |
| `aqi_levels` | How many steps the monitor's own scale has. It reports `level_2` without saying level 2 of how many, and the second of three is not the second of six | 3 |
| `battery_low_percent` | Raises the battery alarm at or below this percentage | 15 |

#### Controls

| Setting | Icon | Capability | Type | Default DP | Notes |
|---|:---:|---|---|---|---|
| `dp_volume` | <img src="assets/capabilities/alarm_volume.svg" height="24"> | `alarm_volume` | enum | 28 | Words listed in `volume_values` |
| `dp_backlight` | <img src="assets/capabilities/backlight_level.svg" height="24"> | `backlight_level` | enum | 103 | Words listed in `backlight_values` |
| `dp_buzzer` | <img src="assets/capabilities/buzzer.svg" height="24"> | `buzzer` | bool | 106 | — |

| Setting | Description | Default |
|---|---|---|
| `volume_values` | The words this monitor uses, in its own spelling. A command sent with a word it does not know is discarded without an error | `mute,low,middle,high` |
| `backlight_values` | Same, for the display backlight. A monitor that spells them `level_1` instead has its list corrected automatically on the first reading | `level1,level2,level3` |

---

### IR Blaster

Driver for Tuya WiFi infrared blasters (category `wnykq`) — the pucks that learn a code from a remote control and replay it on request. Most of them carry a temperature and humidity sensor as well, and that is read too.

These boxes come with one of two command formats, and the driver speaks both:

| | Older format | Newer format (many IR+RF controllers) |
|---|---|---|
| Learning on / off | DP 201 `{"control":"study"}` / `study_exit` | DP 1 = `study` / `study_exit` |
| A learned code arrives on | DP 202 | DP 2 |
| Sending a learned code | DP 201 `{"control":"send_ir",…,"key1":"1<code>"}` | DP 1 = `study_key`, DP 7 = code, DP 13 = 0 |

A blaster of either kind ignores the other format, and neither reports anything until it has been sent a command, so the format cannot be seen at pairing. The app finds out the way tinytuya does: before the first code goes out it sends `study_exit` in both formats and looks at which data point answers. Learning sends both anyway, and the data point the code arrives on settles it too. The **Logs** tab says which format was found, and the app remembers it. If a blaster answers neither, the code goes out in the older format and the log says so. Then set **Command format** in the device's advanced settings by hand.

Codes learned on one kind of blaster can be sent from the other: both store the same base64 container of durations.

> **The driver has no codec, and does not need one.** A learned code is a base64 container of microsecond durations. The blaster replays exactly what it recorded, so the app only has to hand the same string back — decoding and re-encoding it would be a second place to get the timings wrong and would buy nothing.

#### Learning a code

1. Run **Learn an IR code** with a name for the button. The card returns straight away — it does not wait for the press.
2. Point the remote at the blaster from close up and press the button once.
3. The code arrives, is saved under that name, and fires **An IR code was learned**.
4. From then on, **Send an IR code** offers that name in a dropdown.

The full code also goes to the **Logs** tab, so it can be carried over to a second blaster through **Send a raw IR code** without learning it there as well. If nothing arrives within `learn_timeout` the blaster is taken back out of learning mode — one left sitting in it will not accept the next attempt, which is the usual reason a second try appears to do nothing at all.

A capture that arrives damaged is **not** saved. A weak signal, a half-pressed button or a tired battery in the remote produce a code that stores perfectly well and never works, and the driver would rather say so at the moment it happens than let it fail silently weeks later. Learning stays on when that happens, so pressing the button again is enough — no need to start the flow over.

What is saved gets a line in the log describing its shape, which needs no protocol decoder and says a surprising amount:

```
IR code received and saved as "TV power" — 160 durations, 431.7 ms,
timing classes ~901 µs ×96, ~1814 µs ×56, ~30462 µs ×8
```

Two short classes at a ratio of 1:2 are Manchester coding, so RC5 or RC6; a long lead-in followed by two short classes is NEC; the long class at the end is the gap between repeats of the same frame. In a support report that is the difference between "it does not work" and a lead.

Saved codes belong to the device they were learned on, and there is room for 100 of them.

#### Connection

| Setting | Description | Default |
|---|---|---|
| `ip` | Device IP address | — |
| `device_id` | Tuya Device ID | — |
| `local_key` | Tuya Local Key (16 or 32 chars) | — |
| `version` | Protocol version | Auto-detect |
| `polling_interval` | Seconds between GET polls (`0` = push-only) | 60 |
| `offline_grace_seconds` | Seconds without data before marking device offline | 60 |
| `fire_and_forget` | Send commands without waiting for acknowledgement. **On** here: these blasters answer a command inconsistently, and every known implementation sends to them this way | On |

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Notes |
|---|:---:|---|---|---|---|
| `ir_command_format` |  | — | — | Detect automatically | `DP 201 (JSON commands)` or `DP 1–13 (newer blasters, IR+RF)`. Set by hand only if the log says the format could not be recognised |
| `dp_ir_send` |  | — | string | 201 | Older format only. Everything the driver sends goes through this one: codes, and the two commands that switch learning on and off |
| `dp_ir_study` |  | — | raw | 202 | Older format only. Where a freshly learned code arrives; `0` = disabled. The newer format always uses DP 2 |
| `dp_temperature` |  | `measure_temperature` | number | 101 | Scaled by `temp_scale`; `0` = disabled |
| `dp_humidity` |  | `measure_humidity` | number | 102 | Scaled by `humidity_scale`; `0` = disabled |

> **The sensor is not always on 101 and 102.** Some models put a display switch on
> DP 101 and their sensor elsewhere — the Woox R7246 uses DP 2 and DP 12. A true/false
> value on a reading's data point is ignored rather than read as `1`, and reported once
> in the log, so a wrong guess shows up instead of appearing as a plausible one degree.
> Cloud Lookup finds the right numbers by name at pairing.

> **RF is not supported yet.** The IR+RF models (Moes S11+, Avatto S16Pro and similar)
> send radio codes through the same data point but with a different command set, and a
> learned RF code is a different container — so this driver reads one as "not a usable
> IR code". It is a bounded piece of work, but there is no RF device here to test it
> against. If you have one, please report it: with one real capture it can be built
> properly rather than blind.

#### Learning and sensor

| Setting | Description | Default |
|---|---|---|
| `learn_timeout` | Seconds the blaster waits for a button press before leaving learning mode on its own | 30 |
| `temp_scale` | `auto`, as sent, or tenths. The reported blaster sends 238 for 23.8 °C and 63 for 63 % in the same packet, so one fixed scale for both would be wrong on one of them | `auto` |
| `humidity_scale` | Same, for humidity | `auto` |

---

### Generic Tuya Device

Maps any Tuya DP to any Homey capability. The mapping is built visually during pairing — no manual JSON editing required.

#### DP Mapping fields

Each entry in the `dp_config` JSON array supports the following fields:

| Field | Type | Required | Description |
|---|---|---|---|
| `dp` | number | ✓ | Tuya data point number |
| `cap` | string | ✓ | Homey capability ID (e.g. `onoff`, `generic_sensor_1`) |
| `label` | string | | Custom display name shown in the UI |
| `settable` | boolean | | `true` = Homey can send commands; `false` = read-only |
| `scale` | number | | Multiply raw number by this factor (e.g. `0.1` → raw 220 = 22.0) |
| `integer` | boolean | | `false` = send as float; omit or `true` = round to integer (default) |
| `unit` | string | | Unit label shown in the UI (e.g. `°C`, `%`, `W`) |
| `min` / `max` / `step` | number | | Range and step for slider capabilities |
| `options` | string | | Comma-separated enum values for picker capabilities |
| `readMap` | string | | JSON map: raw DP value → capability value (e.g. `{"1":"on","2":"off"}`) |
| `writeMap` | string | | JSON map: capability value → raw DP value (e.g. `{"on":"1","off":"2"}`) |

**Debounce:** Slider capabilities are debounced by 300 ms to prevent flooding the device during drag.

**Editing later:** Changes to `dp_config` in the device settings apply when you save — tiles are added or removed, picker choices updated and commands re-wired, without restarting the app. Only if a picker still shows its old choices in the Homey app, restart Tuya Local.

#### Available capability pools

| Pool | Capability IDs | Type | Settable |
|---|---|---|---|
| Sensors | `generic_sensor_1` … `generic_sensor_4` | number | No |
| Sliders | `generic_number_1`, `generic_number_2` | number | Yes |
| Toggles | `generic_switch_1` … `generic_switch_4` | boolean | Yes |
| Pickers | `generic_picker_1` … `generic_picker_4` | enum | Yes |
| Standard | `onoff`, `measure_temperature`, `measure_humidity`, `measure_power`, `measure_voltage`, `measure_current`, `meter_power`, and others | various | varies |

---

### Pet Feeder

#### Connection

Same settings as Dehumidifier (IP, Device ID, Local Key, Protocol Version, Polling Interval, Offline Grace Period).

#### Data Points

| Setting | Icon | Capability | Type | Default DP | Optional |
|---|:---:|---|---|---|---|
| `dp_portions` | <img src="assets/capabilities/feed_portions.svg" height="24"> | `feed_portions` | enum picker | 3 | — |
| `dp_motor_state` | <img src="assets/capabilities/motor_state.svg" height="24"> | `motor_state` | enum | 4 | ✓ `0` = disabled |
| `dp_fault` |  | `alarm_generic` | bitfield | 14 | ✓ `0` = disabled |
| `dp_feed_report` | <img src="assets/capabilities/feed_report.svg" height="24"> | `feed_report` | number | 15 | ✓ `0` = disabled |
| `dp_surplus_grain` | <img src="assets/capabilities/surplus_grain.svg" height="24"> | `surplus_grain` | number | 16 | ✓ `0` = disabled |
| `dp_food_level` | <img src="assets/capabilities/food_status.svg" height="24"> | `food_status` | enum | 0 | ✓ `0` = disabled |
| `dp_child_lock` | <img src="assets/capabilities/child_lock.svg" height="24"> | `child_lock` | boolean | 0 | ✓ `0` = disabled |
| `dp_battery` |  | `measure_battery` | number | 0 | ✓ `0` = disabled |
| `dp_indicator_light` | <img src="assets/capabilities/indicator_light.svg" height="24"> | `indicator_light` | boolean | 0 | ✓ `0` = disabled |
| `dp_voice_playback` | <img src="assets/capabilities/voice_playback.svg" height="24"> | `voice_playback` | boolean | 0 | ✓ `0` = disabled |
| `dp_battery_status` | <img src="assets/capabilities/battery_status.svg" height="24"> | `battery_status` | enum | 0 | ✓ `0` = disabled |

All DP numbers are auto-detected at pairing time. Set any optional DP to `0` to hide the tile.

#### Food Level Values

| Value | Meaning |
|---|---|
| `full` / `high` / `half` | Adequate food in the hopper |
| `low` / `less` / `lack` | Level is low — triggers push notification |
| `empty` | Hopper is empty — also triggers notification |

`less` and `lack` are used by Mypin 6L and some video feeder variants.

#### Portions Picker

| Setting | Description | Default |
|---|---|---|
| `portions_min` | Lowest value shown in the portions picker | 1 |
| `portions_max` | Highest value shown in the portions picker | 12 |

The picker range is rebuilt on every startup and whenever these settings change.

#### Other Settings

| Setting | Description | Default |
|---|---|---|
| `food_empty_values` | Comma-separated food status values that trigger a push notification | `low,less,empty,lack` |
| `voice_times` | Number of times the mealtime recording plays (written to device) | 1 |
| `manual_button_portions` | Portions dispensed per physical button press (written to device) | 1 |

---

### Garage Door

Supports four device families with automatic DP pattern detection at pairing time.

| Device family | State DP | Control DP | Examples |
|---|---|---|---|
| WOFEA / ckmkzq | DP 3 bool | DP 6 enum `open`/`close` | WOFEA WF-CS01 |
| ZC34T swing arm | DP 1 string `"open"`/`"closed"` | DP 101 string `open`/`close`/`stop` | ZC34T-03-3A |
| AOSD + light | DP 107 string `opened`/`closing`/… | DP 101 string | AOSD garage door with light |
| BoboYun gatePro | DP 10 string `opened`/`closing`/… | DP 106 bool (open) + DP 107 bool (close) | BoboYun gatePro |

#### Connection

Same settings as Dehumidifier (IP, Device ID, Local Key, Protocol Version, Polling Interval, Offline Grace Period).

#### Data Points

| Setting | Icon | Capability | Default DP | Description |
|---|:---:|---|---|---|
| `dp_door_contact` |  | `garagedoor_closed` | 3 | Bool or string `"open"`/`"closed"` contact sensor. WOFEA DP 3, ZC34T DP 1, eWeLink DP 2. |
| `dp_door_action` |  | `garagedoor_closed` | 0 | String action state (`opened`/`closed`/`opening`/`closing`). AOSD DP 107, BoboYun DP 10. |
| `dp_door_control` |  | — | 6 | Combined open/close command DP. WOFEA DP 6 (enum), AOSD/ZC34T DP 101 (string). |
| `dp_door_open` |  | — | 0 | Separate bool open DP (BoboYun DP 106: send `true` → open). |
| `dp_door_close` |  | — | 0 | Separate bool close DP (BoboYun DP 107: send `true` → close). |
| `dp_switch` |  | — | 1 | Relay toggle DP (WOFEA DP 1 = relay pulse; BoboYun DP 103 = stop). Used by Toggle and Stop actions. |
| `dp_door_state` |  | `alarm_generic` | 12 | Alarm state. WOFEA: `none`/`unclosed_time`/`close_time_alarm`. BoboYun: `No`/event strings (set to 141). |
| `dp_light` |  | `onoff.light` | 0 | Integrated light switch. AOSD DP 105, BoboYun DP 102. `0` = disabled. |

All DPs are auto-detected at pairing time. For AOSD and BoboYun, `dp_door_action` and `dp_light` are detected automatically; BoboYun's `dp_door_state` (DP 141) must be set manually.

#### Device Settings

| Setting | Description | Default |
|---|---|---|
| `door_contact_invert` | Swap open/closed reading from the contact sensor — enable if the door shows open when closed | `false` |
| `use_relay_toggle` | Enable for single-relay openers (e.g. WOFEA): tile button and Open/Close flow actions send a relay pulse on `dp_switch` instead of an open/close command. The door status continues to be read from the contact sensor. | `false` |

#### Control Logic

| Configuration | Open door | Close door | Stop door |
|---|---|---|---|
| `dp_door_open > 0` (BoboYun) | `set(dp_door_open, true)` | `set(dp_door_close, true)` | `set(dp_switch, true)` |
| `dp_door_control > 0` (WOFEA / AOSD / ZC34T) | `set(dp_door_control, 'open')` | `set(dp_door_control, 'close')` | `set(dp_door_control, 'stop')` |

**Stop note:** WOFEA DP 6 only accepts `open`/`close`; sending `stop` is silently ignored by the device. Use the **Toggle** action to interrupt movement on WOFEA devices.

#### Action state vs. contact sensor

- **Contact sensor** (`dp_door_contact`): reports binary open/closed — opens/closed flow triggers fire on every change.
- **Action state** (`dp_door_action`): reports `opened`/`opening`/`closing`/`closed` — opened/closed flow triggers fire only on **terminal states** (`opened` / `closed`), not during movement.

---

### Tap Timer / Water Valve

Driver for battery tap timers behind a hub. Built for the **Holman WX1** behind the **Holman Wi-Fi
hub**, which is a Tuya gateway; the same timer is sold as RainPoint TCS005FRF and Garza ITV103W.
The data point layout comes from make-all/tuya-local and was checked against a capture from the
hub ([issue #37](https://github.com/andiwirz/com.tuyalocal/issues/37)).

The timer has no address of its own, so it is added through the hub:

1. Add the hub with any driver — **Generic Tuya Device** will do.
2. Open and close the tap once in the Tuya app, so the hub reports the timer.
3. Add a **Tap Timer / Water Valve**, open **Behind a gateway?** and pick it.

It gets the WX1 data points below even if the hub has seen only a couple of reports from it
before pairing; a battery timer reports rarely, and before 1.0.299 the numbers had to be typed in
then. See [Controlling a device behind a gateway](#controlling-a-device-behind-a-gateway) for how
such a device behaves. A valve with its own Wi-Fi connection can be added with IP, Device ID and Local
Key as usual; it then gets on/off on the first true/false data point and nothing else until set.

**Watering for a while** is "set the run time, then open", as the Holman app does it: **Water for
[minutes] minutes** sets the run time and opens the valve, and the timer closes it by itself when
the time is up. On a device without a run time data point the app closes the valve itself, but
only while Homey is running, and says so in the log.

Battery and time left are reported less often than the rest. Those tiles can stay empty for a
while after the timer has been added. DP 128 on the WX1 is the hub's clock (bytes year, month,
day, hour, minute) and is not used.

#### Data Points

| Setting | Capability | Type | Default DP | Notes |
|---|---|---|---|---|
| `dp_valve` | `onoff` (Valve) | bool | 108 | Opens and closes the valve |
| `valve_inverted` | — | — | On | The WX1 reports `true` for closed. Turn it off if the tile reads backwards |
| `dp_run_time` | `valve_run_time` | int | 107 | Minutes the valve stays open, 1–60; `0` = none |
| `dp_time_left` | `valve_time_left` | int | 109 | Minutes until it closes; `0` = disabled |
| `dp_water` | `meter_water` | int | 103 | Litres, a running total; shown in m³; `0` = disabled |
| `dp_battery` | `measure_battery` | int | 105 | A step `0`/`1`/`2`, shown as 10/50/100 %; higher values count as a percentage; `0` = disabled |
| `dp_status` | `valve_status` | int or text | 106 | `0` idle, `1` manual, `2` programme, `3` rain delay; `0` = disabled |

Plus `sub_device_cid` (**Sub-device ID (cid)**), set by pairing for a timer behind a hub.

---

## Gateways and their sub-devices

A Tuya gateway — Zigbee, Bluetooth, or both — is paired like any other device, usually with
the **Generic Tuya Device** driver, and it has a handful of data points of its own. Its
thermostats, sensors and buttons are not separate devices on the network: they have no IP
address and no local key. The gateway carries them.

**It carries them over the same connection as its own values.** The only thing separating
them is a `cid` field in the raw packet — the sub-device's own id, and the same id one must
send back to address it. The app had been reading that field and overwriting it with the
next packet, without ever showing it to anyone.

### Seeing them

**DP Debug → your gateway** lists them under *Sub-devices behind this gateway*: each id with
the data points that arrived under it, how many packets it has sent and when it last spoke.
**Copy Local DP Table** and the support bundle include them.

A sub-device only appears once it has actually reported something, and most of them are
quiet by nature — a radiator thermostat may say nothing for half an hour. Change something
on the device itself, turn on **Auto-refresh**, and watch.

**An empty section is an answer too.** Some gateways relay their sub-devices to the cloud
and never hand them out locally; nothing will ever appear there, and that settles it quickly
rather than leaving you guessing.

### What is known so far

One reported multimode gateway hands out **both** its Zigbee and its Bluetooth thermostat,
each under its own id, which disproves the common claim — this README's included — that
Bluetooth devices behind a gateway are out of reach locally. Its Zigbee thermostat's data
points matched its Tuya specification exactly: DP 2 target temperature, DP 3 measured
temperature, DP 4 mode, DP 19 and 20 the valve. Its Bluetooth one used different numbers on
the same gateway, so the layout is per device, not per gateway.

A gateway's own data point list no longer contains any of this. Before, that same gateway
listed five data points as its own that all belonged to its two thermostats — and since both
thermostats have a DP 2, they were overwriting each other in it. A packet carrying a
sub-device id is now kept out of the gateway's handling entirely: it never reaches the DP
list, the seen-DP set, or the driver. A device's own id is exempt, since some firmware sends
it alongside its own values.

### Controlling a device behind a gateway

Three drivers can add a device behind a gateway: **Thermostat** (a radiator valve behind a Zigbee or
Bluetooth bridge), **Smart Plug** (a socket behind a hub, such as the one built into the Holman
Wi-Fi hub) and **Tap Timer / Water Valve** (the Holman WX1 behind that hub). The steps and the
behaviour are the same for all three; the thermostat is the example below.

A thermostat behind a gateway can be added as a Homey device of its own. It has no connection
of its own: the gateway accepts one local connection, and the gateway device in Homey already
holds it. So the thermostat attaches to that device instead. The gateway passes on every report
carrying the thermostat's id, and sends the thermostat's commands with that id attached.

1. Add the gateway itself first, with any driver — **Generic Tuya Device** will do.
2. Change something on the thermostat — turn its dial, or its target temperature in the Tuya app —
   so the gateway reports it. **DP Debug → your gateway** shows it under *Sub-devices behind this gateway*.
3. Add a **Thermostat** (or Smart Plug, or Tap Timer), open **Behind a gateway?** and pick it. The list shows
   the gateway, the id, when it last reported and the values it reported, latest first.

The new device gets the gateway's IP address, Device ID, Local Key and protocol version,
`sub_device_cid` set to its id, and Polling Interval 0: a sub-device reports when something
changes, and the gateway passes it on. Its data points are set from what it has reported. A
socket gets only what it reported: no measuring tiles unless it sent power, voltage or current. A
tap timer gets the whole Holman WX1 layout, whatever it has reported so far; only one that
reported DP 1 as on/off and no DP 108 is treated as a different valve. A thermostat gets
two corrections for radiator valves: on/off only on DP 1, and child lock only on DP 6, 7 or 28.
A mode it reported that is missing from the mode list is added to it. **Check the data points in
the device settings afterwards** — they come from a few reports, not from a specification.

How it behaves:

- **Available while the gateway is connected.** When the gateway drops out, the thermostat follows
  it after five seconds, with the gateway's reason; a command meanwhile fails instead of being lost.
  If the gateway is not in Homey at all, the thermostat says so in the log and keeps looking.
- **Not asked for its state.** A status request for a sub-device would go over the gateway's
  connection and occupy it, and the reported gateway does not even answer one for itself. On
  connecting, the thermostat gets what the gateway last passed on — kept across restarts.
- **Commands** go out the way a gateway expects them: `{t, dps, cid}` on 3.1–3.3, and on 3.4/3.5
  `{data: {ctype: 0, cid, dps}, protocol: 5, t}` with `cid` also at the top level — the form tinytuya
  sends. They are paced by the gateway's **Minimum gap between commands**, since they share its connection. The
  gateway's **Alternative command format** leaves them alone.
- **Fix It** checks and the support bundle's cloud lookup skip it: its settings carry the gateway's
  id, not one of its own. The support bundle shows which gateway it goes through and with which id.

Built from one report, without the hardware to try it on: whether a given gateway carries the
commands out is still to be seen. If it does not, **Record connection start** on the *gateway*
writes the command frames to the log. The Thermostat, Smart Plug and Tap Timer drivers offer this;
the Holman hub (issue #37) hands out both its tap timer and its socket locally.

---

## Homey Flows

### Dehumidifier

#### Triggers

| Trigger | Filter tokens | Flow tokens |
|---|---|---|
| Humidity went above threshold | threshold (%) | `humidity`, `prevHumidity`, `trend` |
| Humidity dropped below threshold | threshold (%) | `humidity`, `prevHumidity`, `trend` |
| Water tank became full | — | — |
| Water tank was emptied | — | — |
| Dehumidifier connected | — | — |
| Dehumidifier disconnected | — | — |
| A data point changed | — | `dp` (string), `value` (string) |
| Dehumidifier child lock switched | `enabled` as a filter — pick *turned on* or *turned off* | — |
| Dehumidifier oscillation switched | `enabled` as a filter — pick *turned on* or *turned off* | — |

#### Conditions

| Condition |
|---|
| Humidity is / is not above [value] % |
| Humidity is / is not below [value] % |
| Water tank is / is not full |
| Dehumidifier is / is not connected |
| Mode is / is not [mode] |
| Dehumidifier child lock is / is not on |
| Dehumidifier oscillation is / is not on |

#### Actions

| Action | Notes |
|---|---|
| Set target humidity | 25–80 % |
| Set operating mode | Uses values from `mode_values` setting |
| Set fan speed | Uses values from `fan_speed_values` setting |
| Set countdown timer | cancel / 1h … 24h |
| Enable / disable child lock | Only works when `dp_child_lock` > 0 |
| Enable / disable ioniser | Only works when `dp_anion` > 0 |
| Set self-clean | on / off — requires `dp_self_clean` > 0 |
| Set water pump | on / off — requires `dp_pump` > 0 |
| Set dehumidifier oscillation | on / off — requires `dp_oscillate` > 0 |
| Refresh dehumidifier values | Triggers an immediate GET request |
| Force dehumidifier reconnect | Drops and re-establishes the TCP connection |

---

### Smart Plug

#### Triggers

| Trigger | Filter tokens | Flow tokens |
|---|---|---|
| Power went above threshold | threshold (W) | `power` (W), `prevPower` (W) |
| Power dropped below threshold | threshold (W) | `power` (W), `prevPower` (W) |
| Smart plug fault alarm triggered | — | `fault_code` (string) |
| Smart plug connected | — | — |
| Smart plug disconnected | — | — |
| A data point changed | — | `dp` (string), `value` (string) |

#### Conditions

| Condition |
|---|
| Power is / is not above [value] W |
| Fault alarm is / is not active |
| Device is / is not connected |

#### Actions

| Action | Notes |
|---|---|
| Refresh smart plug values | Triggers an immediate GET request |
| Force smart plug reconnect | Drops and re-establishes the TCP connection |
| Set countdown timer | 0–86400 s; `0` cancels. Requires `dp_countdown` > 0 |
| Reset energy meter | Resets the computed kWh accumulator to zero |

---

### Air Conditioner

#### Triggers

| Trigger | Flow tokens |
|---|---|
| AC connected | — |
| AC disconnected | — |
| AC fault alarm triggered | `fault_code` (number) |
| AC mode changed | `mode` (string), `prev_mode` (string) |
| AC data point changed | `dp` (string), `value` (string) |
| AC child lock switched | `enabled` as a filter — pick *turned on* or *turned off* |

#### Conditions

| Condition |
|---|
| AC is / is not connected |
| AC mode is / is not [mode] |
| AC fan speed is / is not [speed] |
| AC sleep mode is on / is off |
| AC fault alarm is / is not active |
| AC child lock is / is not on |

#### Actions

| Action | Notes |
|---|---|
| Set AC mode | cool / heat / auto / dry / fan |
| Set AC fan speed | auto / low / medium / high / turbo |
| Set AC target temperature | Configurable min/max/step |
| Set AC swing | on / off — requires `dp_swing` > 0 |
| Set AC sleep mode | on / off — requires `dp_sleep` > 0 |
| Set AC ECO mode | on / off — requires `dp_eco` > 0 |
| Set AC ioniser | on / off — requires `dp_anion` > 0 |
| Set AC horizontal swing | on / off — requires `dp_swing_h` > 0 |
| Set AC child lock | on / off — requires `dp_child_lock` > 0 |
| Set AC timer | Countdown, `cancel` or 1–24 h — requires `dp_countdown_timer` > 0 |
| Force AC reconnect | Drops and re-establishes the TCP connection |
| Refresh AC device | Triggers an immediate GET request |

---

### Fan

#### Triggers

| Trigger | Flow tokens |
|---|---|
| Fan connected | — |
| Fan disconnected | — |
| Fan mode changed | `mode` (string), `prev_mode` (string) |
| Fan direction changed | `direction` (string), `prev_direction` (string) |
| Fan data point changed | `dp` (string), `value` (string) |
| Fan child lock switched | `enabled` as a filter — pick *turned on* or *turned off* |
| Fan oscillation switched | `enabled` as a filter — pick *turned on* or *turned off* |

#### Conditions

| Condition |
|---|
| Fan is / is not connected |
| Fan mode is / is not [mode] |
| Fan direction is / is not [forward\|reverse] |
| Fan child lock is / is not on |
| Fan oscillation is / is not on |
| Light is / is not on |

#### Actions

| Action | Notes |
|---|---|
| Set fan mode | normal / sleep / nature / breeze / smart |
| Set fan speed | low / medium / high / auto / turbo |
| Set fan oscillation | on / off — requires `dp_oscillate` > 0 |
| Set fan direction | forward / reverse — requires `dp_direction` > 0 |
| Set fan child lock | on / off — requires `dp_child_lock` > 0 |
| Set timer | Countdown before the fan switches itself off — requires `dp_countdown_timer` > 0 |
| Set light | on / off — the lamp built into the fan, requires `dp_light_onoff` > 0 |
| Set light brightness | 0–100 % — requires `dp_light_dim` > 0 |
| Set light mode (advanced) | Raw mode string for lamps with white / colour modes |
| Force fan reconnect | Drops and re-establishes the TCP connection |
| Refresh fan values | Triggers an immediate GET request |

---

### Ceiling Fan Light

Homey generates the light's own cards — **Turn on**, **Turn off**, **Dim**, **Is on** — automatically
from the `onoff` and `dim` capabilities, because the driver is a Light. It generates nothing for the
fan: sub-capabilities (`onoff.fan`, `dim.fan`) and app-defined capabilities (`fan_speed`, `oscillate`,
`child_lock`) get no cards of their own. Everything below is the driver making up that difference.

#### Triggers

| Trigger | Flow tokens |
|---|---|
| Fan connected | — |
| Fan disconnected | — |
| The fan was switched on or off | `on` (boolean) |
| Fan mode changed | `mode` (string), `prev_mode` (string) |
| Fan direction changed | `direction` (string), `prev_direction` (string) |
| Fan data point changed | `dp` (string), `value` (string) |
| Ceiling fan child lock switched | `enabled` as a filter — pick *turned on* or *turned off* |
| Ceiling fan oscillation switched | `enabled` as a filter — pick *turned on* or *turned off* |

#### Conditions

| Condition |
|---|
| Device is / is not connected |
| Fan is / is not running |
| Fan speed is / is not [speed] |
| Fan mode is / is not [mode] |
| Fan direction is / is not [forward\|reverse] |
| The fan is / is not oscillating |
| The child lock is / is not on |

#### Actions

| Action | Notes |
|---|---|
| Turn the fan on or off | The fan only — the light keeps Homey's own on/off card |
| Set fan speed | low / medium / high / auto / turbo — requires `dp_fan_speed` > 0 |
| Set fan speed by percentage | 0–100 %, mapped onto `speed_min` … `speed_max` — requires `dp_speed` > 0 |
| Set fan mode | normal / sleep / nature / breeze / smart — requires `dp_mode` > 0 |
| Set fan direction | forward / reverse — requires `dp_direction` > 0 |
| Set fan oscillation | on / off — requires `dp_oscillate` > 0 |
| Set the child lock | on / off — requires `dp_child_lock` > 0 |
| Set timer | Countdown — requires `dp_countdown_timer` > 0 |
| Set light mode (advanced) | white / colour / scene / music — requires `dp_light_mode` > 0 |
| Force ceiling fan light reconnect | Drops and re-establishes the TCP connection |
| Refresh ceiling fan light values | Triggers an immediate GET request |

---

### Humidifier

#### Triggers

| Trigger | Filter tokens | Flow tokens |
|---|---|---|
| Humidity went above threshold | threshold (%) | `humidity`, `prevHumidity` |
| Humidity dropped below threshold | threshold (%) | `humidity`, `prevHumidity` |
| Water tank became empty | — | — |
| Water tank was refilled | — | — |
| Humidifier connected | — | — |
| Humidifier disconnected | — | — |
| Humidifier data point changed | — | `dp` (string), `value` (string) |
| Humidifier child lock switched | `enabled` as a filter — pick *turned on* or *turned off* | — |

#### Conditions

| Condition |
|---|
| Humidifier is / is not connected |
| Humidity is / is not above [value] % |
| Humidity is / is not below [value] % |
| Water tank is / is not empty |
| Humidifier child lock is / is not on |

#### Actions

| Action | Notes |
|---|---|
| Set target humidity | 25–95 % |
| Set humidifier mode | auto / manual / normal / sleep / eco / boost |
| Set humidifier fan speed | low / medium / high / auto |
| Set humidifier ioniser | on / off — requires `dp_anion` > 0 |
| Set humidifier child lock | on / off — requires `dp_child_lock` > 0 |
| Set humidifier timer | Countdown, `cancel` or 1–24 h — requires `dp_countdown_timer` > 0 |
| Force humidifier reconnect | Drops and re-establishes the TCP connection |
| Refresh humidifier values | Triggers an immediate GET request |

---

### Heater

#### Triggers

| Trigger | Flow tokens |
|---|---|
| Heater connected | — |
| Heater disconnected | — |
| Heater fault alarm triggered | — |
| Heater started heating | — |
| Heater stopped heating | — |
| Heater data point changed | `dp` (string), `value` (string) |
| Heater child lock switched | `enabled` as a filter — pick *turned on* or *turned off* |
| Heater oscillation switched | `enabled` as a filter — pick *turned on* or *turned off* |

#### Conditions

| Condition |
|---|
| Heater is / is not connected |
| Heater fault alarm is / is not active |
| Heater is / is not actively heating |
| Heater mode is / is not [mode] |
| Heating level is / is not [level] |
| Heater child lock is / is not on |
| Heater oscillation is / is not on |

#### Actions

| Action | Notes |
|---|---|
| Set heater mode | eco / comfort / boost / away / auto |
| Set heater target temperature | Configurable min/max/step |
| Set heater child lock | on / off — requires `dp_child_lock` > 0 |
| Set heater timer | Countdown, `cancel` or 1–24 h — requires `dp_countdown_timer` > 0 |
| Calibrate heater room temperature | Sends the actual room temperature — requires `dp_room_temp_calibration` > 0 (since 1.0.303) |
| Set heating level | The element's power step — requires `dp_heat_level` > 0 |
| Force heater reconnect | Drops and re-establishes the TCP connection |
| Refresh heater values | Triggers an immediate GET request |

---

### Light

#### Triggers

| Trigger | Flow tokens |
|---|---|
| Light connected | — |
| Light disconnected | — |
| Light data point changed | `dp` (string), `value` (string) |

#### Conditions

| Condition |
|---|
| Light is / is not connected |
| Light colour mode is / is not [colour\|white] |

#### Actions

| Action | Notes |
|---|---|
| Set light colour mode | Colour / White — switches `work_mode` on the lamp; requires `dp_color_mode` > 0 |
| Force light reconnect | Drops and re-establishes the TCP connection |
| Refresh light values | Triggers an immediate GET request |

> Standard Homey light capabilities (`onoff`, `dim`, `light_hue`, `light_saturation`, `light_temperature`, `light_mode`) are fully accessible via the built-in Homey flow cards.

---

### Generic Tuya Device

#### Triggers

| Trigger | Flow tokens |
|---|---|
| Device connected | — |
| Device disconnected | — |
| A data point changed | `dp` (string), `value` (string) |
| A specific data point changed | `value`, `previous_value` — pick the DP number in the card |

#### Conditions

| Condition |
|---|
| Device is / is not connected |

#### Actions

| Action | Notes |
|---|---|
| Send DP command | Write any value to any data point — the escape hatch for anything the drivers do not cover |
| Refresh device values | Triggers an immediate GET request |
| Force reconnect | Drops and re-establishes the TCP connection |

---

### Pet Feeder

#### Triggers

| Trigger | Flow tokens |
|---|---|
| Pet feeder connected | — |
| Pet feeder disconnected | — |
| Food level changed | `food_status` (string), `prev_status` (string) |
| Feeding completed | — |
| Pet feeder data point changed | `dp` (string), `value` (string) |
| Feeder child lock switched | `enabled` as a filter — pick *turned on* or *turned off* |

> **Offline grace period:** The "disconnected" trigger is delayed by the **Offline Grace Period** setting (default 60 s). Tuya pet feeder firmware briefly drops the TCP connection at certain intervals — without the grace period this causes spurious nightly offline notifications.

#### Conditions

| Condition |
|---|
| Food level is / is not low |
| Pet feeder is / is not connected |
| Feeder child lock is / is not on |

#### Actions

| Action | Notes |
|---|---|
| Feed [[portions]] portion(s) now | Dispenses 1–50 portions immediately, within **Portions — minimum/maximum** of the device settings; outside them the flow stops with a message saying which setting to change |
| Refresh pet feeder values | Triggers an immediate GET request |
| Set feeder child lock | on / off — requires `dp_child_lock` > 0 |
| Set feeder indicator light | on / off — requires `dp_indicator_light` > 0 |
| Set feeder voice playback | on / off — the announcement the feeder plays when it dispenses — requires `dp_voice_playback` > 0 |
| Force pet feeder reconnect | Drops and re-establishes the TCP connection |

---

### Heat Pump

#### Triggers

| Trigger | Flow tokens |
|---|---|
| Heat pump connected | — |
| Heat pump disconnected | — |
| Heat pump mode changed | `mode` (string), `prev_mode` (string) |
| Silent mode changed | `silent` (boolean) |
| Defrost started | — |
| Defrost ended | — |
| Fault alarm triggered | `fault_code` (string) |
| Heat pump data point changed | `dp` (string), `value` (string) |

#### Conditions

| Condition |
|---|
| Heat pump is / is not on |
| Silent mode is / is not on |
| Defrost is / is not running |
| Fault alarm is / is not active |
| Heat pump is / is not connected |

#### Actions

| Action | Notes |
|---|---|
| Set operating mode | Values from `mode_values` setting — autocomplete in flow editor |
| Set preset | Values from `preset_values` setting — autocomplete in flow editor |
| Turn silent mode on or off | Needs `dp_silent` set — see the driver's Silent Mode section |
| Force heat pump reconnect | Drops and re-establishes the TCP connection |
| Refresh heat pump values | Triggers an immediate GET request |

---

### Garage Door

#### Triggers

| Trigger | Flow tokens |
|---|---|
| Garage door opened | — |
| Garage door closed | — |
| Garage door alarm triggered | `alarm_state` (string) — e.g. `unclosed_time`, `close_time_alarm`, `openLongTime` |
| Garage door opener connected | — |
| Garage door opener disconnected | — |
| Garage door data point changed | `dp` (string), `value` (string) |

> **Opened/closed triggers with action state DP:** When using `dp_door_action` (AOSD / BoboYun), the opened and closed triggers fire only on terminal states (`opened` / `closed`), not on intermediate `opening` / `closing` states.

#### Conditions

| Condition |
|---|
| Garage door is open / is closed |
| Garage door opener is / is not connected |

#### Actions

| Action | Notes |
|---|---|
| Open garage door | Sends open command via `dp_door_control` or `dp_door_open` |
| Close garage door | Sends close command via `dp_door_control` or `dp_door_close` |
| Stop garage door | Sends stop via `dp_door_control` (AOSD/ZC34T) or `dp_switch` (BoboYun). WOFEA: use Toggle instead |
| Toggle garage door | Sends a relay pulse on `dp_switch` — on, then off after 300 ms, equivalent to pressing the wall button |
| Force garage door opener reconnect | Drops and re-establishes the TCP connection |
| Refresh garage door values | Triggers an immediate GET request |

---

### Curtain Motor

#### Triggers

| Trigger | Flow tokens |
|---|---|
| Curtain fully opened | — |
| Curtain fully closed | — |
| Curtain position changed | `position` (number, %) |
| Motor fault triggered | `fault_code` (string) |
| Curtain motor connected | — |
| Curtain motor disconnected | — |
| Curtain motor data point changed | `dp` (string), `value` (string) |

> **Opened / closed triggers** fire when the position reaches 100 % (opened) or 0 % (closed). They do **not** fire during intermediate movement.

#### Conditions

| Condition |
|---|
| Curtain is / is not open (> 50 %) |
| Curtain is / is not fully closed (= 0 %) |
| Curtain is / is not moving |
| Curtain motor is / is not connected |

#### Actions

| Action | Notes |
|---|---|
| Open curtain | Sends `open` on `dp_control` |
| Close curtain | Sends `close` on `dp_control` |
| Stop curtain | Sends `stop` on `dp_control` |
| Set curtain position to [%] | 0 = fully closed, 100 = fully open |
| Move curtain to favourite position | The position stored in the motor itself; requires `dp_favourite` > 0 |
| Force curtain motor reconnect | Drops and re-establishes the TCP connection |
| Refresh curtain motor values | Triggers an immediate GET request |

---

### Thermostat

#### Triggers

| Trigger | Flow tokens |
|---|---|
| Thermostat mode changed | `mode` (string), `prev_mode` (string) |
| Thermostat connected | — |
| Thermostat disconnected | — |
| Thermostat data point changed | `dp` (string), `value` (string) |
| Thermostat child lock switched | `enabled` as a filter — pick *turned on* or *turned off* |

#### Conditions

| Condition |
|---|
| Thermostat mode is / is not [mode] |
| Thermostat is / is not connected |
| Thermostat child lock is / is not on |
| DP value is / is not [value] — compares the last raw value of any data point |

#### Actions

| Action | Notes |
|---|---|
| Set thermostat mode | Uses values from `mode_values` setting |
| Set target temperature | Configurable min/max/step |
| Set thermostat child lock | on / off — requires `dp_child_lock` > 0 |
| Force thermostat reconnect | Drops and re-establishes the TCP connection |
| Refresh thermostat values | Triggers an immediate GET request |
| Send DP command | Write any value to any data point — for settings the driver has no capability for (hysteresis, restart delay, sensor calibration) |

---

### Smart Kettle

#### Triggers

| Trigger | Flow tokens |
|---|---|
| Kettle finished boiling | — |
| Kettle status changed | `status` (string), `prev_status` (string) |
| Kettle connected | — |
| Kettle disconnected | — |
| Kettle data point changed | `dp` (string), `value` (string) |

#### Conditions

| Condition |
|---|
| Kettle is / is not heating |
| Kettle is / is not connected |

#### Actions

| Action | Notes |
|---|---|
| Set target temperature | 40–100 °C |
| Set kettle mode | Uses values from `mode_values` setting |
| Set keep warm | on / off |
| Force kettle reconnect | Drops and re-establishes the TCP connection |
| Refresh kettle values | Triggers an immediate GET request |

---

### Wall Switch

#### Triggers

| Trigger | Flow tokens |
|---|---|
| A switch gang changed | `gang` (string: 1/2/3/4), `state` (boolean) |
| Wall switch connected | — |
| Wall switch disconnected | — |
| Wall switch data point changed | `dp` (string), `value` (string) |

#### Conditions

| Condition |
|---|
| Switch gang is / is not on |
| Wall switch is / is not connected |

#### Actions

| Action | Notes |
|---|---|
| Set switch gang on or off | Pick the channel by name and the state (on/off) |
| Toggle switch gang | Inverts current state of selected gang |
| Force wall switch reconnect | Drops and re-establishes the TCP connection |
| Refresh wall switch values | Triggers an immediate GET request |

The channel picker on the four channel cards lists the channels the chosen device actually has, under the
names given in its settings (`name_switch_1` … `_4`); a channel without a name appears as "Switch N", an
outlet of a power strip as "Outlet N". Flows saved before 1.0.282 still hold the plain channel number from
the old list, and Homey rejects them before the app sees them: running such a card fails with "Invalid type
for arg 'gang' expected 'object' but received 'string'". Delete the card, add it again and pick the
channel from the list. The app cannot rewrite saved flows itself.

The channel cards work for the outlets of a power strip on the **Smart Plug** driver as well — see
[Power strips](#power-strips).

---

### Doorbell

#### Triggers

| Trigger | Flow tokens | Notes |
|---|---|---|
| Doorbell rang | — | Fires on every ring event (DP 136 or decoded `ipc_doorbell` in DP 185) |
| Motion detected | — | Fires when motion starts; auto-clears after `motion_reset_seconds` |
| Doorbell connected | — | Device established a LAN connection |
| Doorbell disconnected | — | Connection lost after offline grace period |
| Doorbell data point changed | `dp` (string), `value` (string) | Any raw DP change |

#### Conditions

| Condition |
|---|
| Motion is / is not active |
| Night light is / is not on |
| Doorbell is / is not connected |

#### Actions

| Action | Notes |
|---|---|
| Enable motion detection | Sets `dp_motion_switch` DP to `true`; throws error if DP is set to 0 |
| Disable motion detection | Sets `dp_motion_switch` DP to `false`; throws error if DP is set to 0 |
| Set night vision | Select mode: Auto / Off / Color (always on); requires `dp_nightvision` ≠ 0 |
| Set chime volume | Enter volume 0–100 (step 10); requires `dp_chime_volume` ≠ 0 |
| Set motion sensitivity | Select Low / Medium / High; requires `dp_motion_sensitivity` ≠ 0 |
| Set night light | on / off; requires `dp_night_light` > 0 |
| Set alarm reporting | Whether the doorbell reports its alarm events; requires `dp_alarm_report` > 0 |
| Set ring tone | Select one of the chimes the device carries; requires `dp_ring_tone` > 0 |
| Force doorbell reconnect | Drops and re-establishes the TCP connection |
| Refresh doorbell values | Triggers an immediate GET request |

---

### Access Panel

#### Triggers

| Trigger | Flow tokens |
|---|---|
| Doorbell pressed | — once per press the panel reports; a status reply that repeats the last value is not a press |
| Lock state changed | `locked` (boolean) |
| A specific data point changed | `value`, `previous_value`, `code` — pick the DP number in the card. Fires when the value differs from the last one, not again after a reconnect or app restart |
| Access panel connected | — |
| Access panel disconnected | — |
| Access panel data point changed | `dp` (string), `value` (string) |

#### Conditions

| Condition |
|---|
| Door is / is not locked |
| Door is / is not open |
| Access panel is / is not connected |

#### Actions

| Action | Notes |
|---|---|
| Set hold open | Keeps the door released until switched back — requires `dp_hold_open` > 0 |
| Set automatic locking | Whether the door re-locks by itself — requires `dp_auto_lock` > 0 |
| Set automatic locking delay | Seconds before it does — requires `dp_auto_lock_delay` > 0 |
| Set alarm duration | How long the panel sounds its alarm — requires `dp_alarm_duration` > 0 |
| Set doorbell volume | Requires `dp_doorbell_volume` > 0 |
| Force access panel reconnect | Drops and re-establishes the TCP connection |
| Refresh access panel values | Triggers an immediate GET request |

---

### Presence Sensor

#### Triggers

| Trigger | Flow tokens | Notes |
|---|---|---|
| Presence detected | — | Radar reports `presence`, a PIR `pir`, `motion` or `occupied` — see `dp_presence` |
| Presence cleared | — | Radar reports `none` (after `dp_fading_time`) |
| Daylight threshold changed | `threshold` (string) | The name from `dusk_threshold_values`, not the device's raw value |
| Motion sensitivity changed | `sensitivity` (string) | The name from `motion_sensitivity_values`; does not fire on the first value read after a restart |
| Mode changed | `mode` (string) | The name from `device_mode_values`; does not fire on the first value read after a restart |
| Presence sensor connected | — | Device established a LAN connection |
| Presence sensor disconnected | — | Connection lost after offline grace period |
| Presence sensor data point changed | `dp` (string), `value` (string) | Any raw DP change |

#### Conditions

| Condition | Notes |
|---|---|
| Presence is / is not detected | |
| Daylight threshold is / is not | Picks from `dusk_threshold_values`; requires `dp_dusk_threshold` ≠ 0 |
| Motion sensitivity is / is not | Picks from `motion_sensitivity_values`; requires `dp_motion_sensitivity` ≠ 0 |
| Motion detection is / is not on | Requires `dp_motion_enabled` ≠ 0 |
| Mode is / is not | Picks from `device_mode_values`; requires `dp_device_mode` ≠ 0 |
| Presence sensor is / is not connected | |

#### Actions

| Action | Notes |
|---|---|
| Set daylight threshold | Picks a name from `dusk_threshold_values` and sends the value behind it — `50lux=2` sends `2`. Requires `dp_dusk_threshold` ≠ 0 |
| Set motion sensitivity | Same translation from `motion_sensitivity_values`; requires `dp_motion_sensitivity` ≠ 0 |
| Set hold time | Seconds, 0–3600. The card offers one range for every sensor; a value outside this one's own range arrives as its nearest end rather than being refused. Requires `dp_motion_hold_time` ≠ 0 |
| Turn motion detection on or off | Requires `dp_motion_enabled` ≠ 0 |
| Set mode | Picks a name from `device_mode_values` — `auto` or `manual` on a PIR — and sends the value behind it. Requires `dp_device_mode` ≠ 0 |
| Reconnect presence sensor | Drops and re-establishes the TCP connection |
| Refresh presence sensor values | Triggers an immediate GET request |

---

### Smoke Detector

Homey generates the smoke, battery, tamper and self-test alarm cards itself from the standard capabilities. The cards below are the driver's own additions.

#### Triggers

| Trigger | Flow tokens | Notes |
|---|---|---|
| Smoke level rose above | `level` (number) | Fires the moment the reading crosses the threshold in the card, not on every reading above it. The early warning — the concentration rises before the detector sounds |
| Self-test finished | `result` (string), `passed` (boolean) | Fires however the test was started — from a flow, or by pressing the button on the detector |
| Detector connected | — | Device established a LAN connection |
| Detector disconnected | — | Connection lost after offline grace period |
| Detector data point changed | `dp` (string), `value` (string) | Any raw DP change |

#### Conditions

| Condition |
|---|
| Smoke level is / is not above [ppm] |
| Detector is / is not connected |

#### Actions

| Action | Notes |
|---|---|
| Silence the alarm | Writes `dp_muffling`. Does not clear the smoke reading — the alarm returns while smoke is still present |
| Run self-test | Writes `dp_self_test_start`; the outcome arrives on the trigger above |
| Force detector reconnect | Drops and re-establishes the TCP connection |
| Refresh detector values | Triggers an immediate GET request |

---

### EV Charger

Homey generates **Start charging**, **Stop charging**, **Is charging** and a charging-state trigger automatically from the native EV charger capabilities, plus **Set target power** from `target_power`. The cards below are the driver's own additions.

#### Triggers

| Trigger | Flow tokens | Notes |
|---|---|---|
| Charging session finished | `energy` (number) | Fires when the charger leaves the charging state, with the kWh delivered in that session |
| Detailed charger state changed | `state`, `prev_state` (string) | Raw Tuya state — distinguishes *waiting* / *finished* / *plugged in*, which Homey's standard state groups together |
| Charging mode changed | `mode`, `prev_mode` (string) | Fires however the mode was changed — from Homey, at the charger, or in the manufacturer's app. Requires `dp_work_mode` > 0 |
| Charger fault occurred | `fault_code` (number) | Raw 16-bit fault bitmap value, debounced against reconnect artifacts |
| Charger connected | — | Device established a LAN connection |
| Charger disconnected | — | Connection lost after offline grace period |
| Charger data point changed | `dp` (string), `value` (string) | Any raw DP change |

#### Conditions

| Condition | Notes |
|---|---|
| Detailed charger state is / is not | Compares the raw Tuya `work_state` — finer-grained than Homey's standard state |
| Charging mode is / is not | Compares the raw Tuya `work_mode`: *Charge Now*, *Charge to %*, *Charge kWh*, *Scheduled*, *Delayed Start* |
| Charger is / is not connected | — |

#### Actions

| Action | Notes |
|---|---|
| Set charge current | Enter amps; clamped to `current_min` … `current_max` and converted to watts internally. Homey's built-in *Set target power* covers the same DP in watts |
| Set charging mode | Switches between *Charge Now*, *Charge to %*, *Charge kWh*, *Scheduled* and *Delayed Start*. Several chargers ignore the charge switch while they are in scheduled mode, so this belongs before *Start charging* in such a flow |
| Reset energy meter | Clears the accumulated total; also sends the device's own clear-energy command when `dp_clear_energy` is set |
| Force charger reconnect | Drops and re-establishes the TCP connection |
| Refresh charger values | Triggers an immediate GET request |

---

### Energy Meter

#### Triggers

| Trigger | Flow tokens |
|---|---|
| Device connected | — |
| Device disconnected | — |
| A data point changed | `dp` (string), `value` (string) |

#### Conditions

| Condition | Notes |
|---|---|
| Device is / is not connected | |
| Power is / is not above [watts] | |
| Current is / is not above [amps] | Useful as an overload warning on a circuit whose breaker rating you know. On a three-phase meter, the highest phase |
| Fault is / is not active | `dp_fault` above zero |

#### Actions

| Action | Notes |
|---|---|
| Force reconnect | Drops and re-establishes the TCP connection |
| Refresh device values | Triggers an immediate GET request |

---

### Weather Station

Homey generates cards for the measurement capabilities itself. The cards below are the driver's own
additions.

#### Triggers

| Trigger | Flow tokens |
|---|---|
| Weather station connected | — |
| Weather station disconnected | — |
| Comfort level changed | `comfort` (string), `prev_comfort` (string) |
| Weather station data point changed | `dp` (string), `value` (string) |

#### Conditions

| Condition | Notes |
|---|---|
| Weather station is / is not connected | |
| Comfort level is / is not [level] | moist / dry / comfortable / na |
| Wind speed is / is not above [value] | |
| Wind is / is not from [direction] | Compass point, taken from `wd_values` |

#### Actions

| Action | Notes |
|---|---|
| Force weather station reconnect | Drops and re-establishes the TCP connection |
| Refresh weather station values | Triggers an immediate GET request |

---

### Ultrasonic Level Sensor

#### Triggers

| Trigger | Flow tokens |
|---|---|
| Level sensor connected | — |
| Level sensor disconnected | — |
| Level state changed | `state` (string), `prev_state` (string) |
| Liquid level rose above [percent] | `level` (number) |
| Liquid level dropped below [percent] | `level` (number) |
| Level sensor data point changed | `dp` (string), `value` (string) |

#### Conditions

| Condition | Notes |
|---|---|
| Level sensor is / is not connected | |
| Level state is / is not [state] | normal / lower_alarm / upper_alarm |
| Liquid level is / is not above [percent] | |

#### Actions

| Action | Notes |
|---|---|
| Set high threshold | Writes `dp_max_set` on the device |
| Set low threshold | Writes `dp_mini_set` on the device |
| Enable or disable a level alarm | Writes `dp_upper_switch` / `dp_lower_switch` |
| Force level sensor reconnect | Drops and re-establishes the TCP connection |
| Refresh level sensor values | Triggers an immediate GET request |

---

### Air Quality Monitor

Homey generates the cards for the measurements and the three alarms itself. The cards below are the driver's own additions.

#### Triggers

| Trigger | Flow tokens | Notes |
|---|---|---|
| Air quality level changed | `level` (string), `previous_level` (string) | The monitor's overall verdict moved to another step. The previous one is a token, so a flow can tell getting better from getting worse |
| PM0.3 rose above | `level` (number) | Fires the moment the reading crosses the threshold in the card, not on every reading above it |
| Alarm volume changed | `volume` (string), `previous_volume` (string) | Fires whether it was changed from Homey or on the monitor itself |
| Display backlight changed | `level` (string), `previous_level` (string) | Same |
| Buzzer switched | — | Carries a turned on / turned off choice in the card |
| Monitor connected | — | Device established a LAN connection |
| Monitor disconnected | — | Connection lost after offline grace period |
| Monitor data point changed | `dp` (string), `value` (string) | Any raw DP change |

#### Conditions

| Condition | Notes |
|---|---|
| PM0.3 is / is not above [µg/m³] | The one reading with no card of Homey's own |
| Alarm volume is / is not [volume] | Worth checking before a flow relies on the monitor to wake somebody: one left on mute measures exactly as well and says nothing |
| Display backlight is / is not [level] | |
| Buzzer is / is not on | |
| Monitor is / is not connected | |

#### Actions

| Action | Notes |
|---|---|
| Set alarm volume | `mute` silences the monitor's own buzzer, not Homey — the readings and this app's alarms carry on |
| Set display backlight | Writes `dp_backlight` |
| Turn the buzzer on or off | Writes `dp_buzzer` |
| Force monitor reconnect | Drops and re-establishes the TCP connection |
| Refresh monitor values | Triggers an immediate GET request |

---

### IR Blaster

#### Triggers

| Trigger | Flow tokens | Notes |
|---|---|---|
| An IR code was learned | `name` (string), `code` (string) | Fires however learning was started — from a flow, or by putting the blaster into learning mode by hand. The code token can be handed straight to **Send a raw IR code** on another blaster |
| Blaster connected | — | Device established a LAN connection |
| Blaster disconnected | — | Connection lost after offline grace period |
| Blaster data point changed | `dp` (string), `value` (string) | Any raw DP change |

#### Conditions

| Condition |
|---|
| Blaster is / is not connected |

#### Actions

| Action | Notes |
|---|---|
| Send an IR code | Picks from the codes this blaster has learned |
| Send an IR code repeatedly | For volume and channel. Up to 10 sends with a gap of up to a second between them — the flow waits for the last one |
| Send an IR code by name | The same, with the name typed in rather than picked. A dropdown cannot be filled from a tag, so this is the one to use when the flow works out which button to press |
| Send a raw IR code | For a code from somewhere else. Paste it exactly as it was learned, without the leading format character some tools put in front |
| Learn an IR code | Starts learning and returns at once; the code arrives on the trigger above |
| Stop learning | Leaves learning mode. Worth running once if a blaster stops accepting learn requests |
| Forget an IR code | Removes one saved code |
| Force blaster reconnect | Drops and re-establishes the TCP connection |
| Refresh blaster values | Triggers an immediate GET request |

### Tap Timer / Water Valve

Opening and closing use Homey's own on/off cards.

#### Triggers

| Trigger | Notes |
|---|---|
| Tap timer connected | The hub's connection is up |
| Tap timer disconnected | The hub's connection was lost |

#### Conditions

| Condition |
|---|
| Tap timer is / is not connected |

#### Actions

| Action | Notes |
|---|---|
| Water for [minutes] minutes | Sets the run time (1–60) and opens the valve; the timer closes it by itself |
| Set the run time to [minutes] minutes | Only sets the run time, for the next time the valve is opened |
| Reconnect tap timer | Drops and re-establishes the connection |

---

## Push Notifications

| Event | Driver | Condition |
|---|---|---|
| Water tank is full | Dehumidifier | Alarm active — debounced to suppress reconnect artifacts |
| Water tank is empty | Humidifier | `alarm_water` transitions `false` → `true` |
| Fault detected | Smart Plug | `alarm_generic` transitions `false` → `true` |
| Fault detected | Air Conditioner | `alarm_generic` transitions `false` → `true` (debounced, 30 s grace on reconnect) |
| Fault detected | Heater | `alarm_generic` transitions `false` → `true` (debounced, 30 s grace on reconnect) |
| Fault detected | Heat Pump | `alarm_generic` transitions `false` → `true` (debounced, 30 s grace on reconnect) |
| Food level low / empty | Pet Feeder | `food_status` transitions to any value in `food_empty_values` (default: `low,less,empty,lack`) |
| Motor reports no food | Pet Feeder | `motor_state` = `no_food` — hopper empty during feeding attempt |
| Garage door left open | Garage Door | Alarm state `unclosed_time` (WOFEA) or `openLongTime` (BoboYun) — uses "left open" message |
| Garage door alarm | Garage Door | Any other alarm state (e.g. `close_time_alarm`, `closeLongTime`) — uses generic fault message |
| Motor fault detected | Curtain Motor | `alarm_generic` transitions `false` → `true` (debounced, 30 s grace on reconnect) |
| Fault detected | EV Charger | Fault bitmap becomes non-zero (debounced against reconnect artifacts) |

---

## Diagnostics

Open **Homey app → More → Apps → Tuya Local → Settings**.

### Diagnostic Logs

Timestamped in-memory buffer (max 500 entries, cleared on app restart):

| Level | Meaning |
|---|---|
| `[INF]` | Normal events: connect, disconnect, capability updates |
| `[WRN]` | Warnings: reconnect attempts, stale connection, rejected capability option values |
| `[ERR]` | Errors — an ECONNRESET says what it points at: the protocol version only when nothing has ever arrived; on a connection that had been delivering data, the device itself — and whether it came right after a status request |

Repeated identical messages are automatically suppressed: the first 3 occurrences are shown in full, then one summary every 10th repeat, and a final "suppressed N more times" note when the message changes.

### DP Debug Panel

Every data point the app has received from a device, which is how you find out which DP carries
what: operate the device with its own buttons while watching the table, and the DP that moves is
the one the setting needs to point at.

- Select a device from the dropdown
- Shows DP number, current value, and type
- Colour-coded: green = `true`, red = `false`, purple = number, orange = string
- **Auto-refresh** re-reads every 5 seconds — switch it on *before* operating the device, otherwise
  a DP can change and change back between two looks
- **Copy Local DP Table**, **Report on GitHub** and **Copy for forum** package the table for a bug report

What this panel cannot show is what the numbers *mean*: the local protocol never transmits a name,
a type or an allowed range. Cloud Lookup does, which is why the two are used together.

### Fix It

Five checks that compare your devices against what Tuya declares for them. Each one previews exactly
what it would change, device by device, says why a device was left alone, and saves nothing until you
confirm. Confirming applies exactly what the preview showed: nothing is checked again, and anything that
has changed since — a setting edited by hand, a device that has started answering — is listed and left
alone. A preview can be applied once, within 10 minutes. All except **protocol versions** need Cloud
Lookup credentials.

| Check | What it finds |
|---|---|
| **Check local keys** | A local key changes every time the device is reset or re-paired in the Tuya app, and the symptom is a device that never connects again. Compares the stored key against your account. A device that is connected and delivering data on its current connection is left alone — its key demonstrably works. Keys are shown shortened, never in full |
| **Check protocol versions** | The device is connected and answering on a different version than the settings say. Waits for the device to answer first, so it cannot save a version a device was merely stuck on |
| **Check measurement scaling** | Readings that are 10× or 100× off, using the divisor Tuya declares rather than leaving you to work it out from the number |
| **Update pickers on existing devices** | Mode and fan-speed lists that were seeded from whatever the device happened to report at pairing time, and numeric ranges with their decimal place and step — on lights, the brightness and colour-temperature scales. Never touches DP numbers — and reads every list from the DP your device is set to, so a mapping you corrected by hand gets that DP's list, not the one its code name would suggest. A DP set to `0` gets none |
| **Find data points your device does not have** | Driver defaults written for one device family pointing at nothing on another. A DP is only reported when the specification does not list it **and** your device has never once reported it. Range limits such as `dp_light_dim_max` are numbers but not data points, and are left alone |

### Help

A per-driver reference inside the app: what each driver covers, what its data points mean, and the
faults that come up most often. Linked from the other tabs where a topic needs more room than a
tooltip.

### Cloud Lookup

Fetch device credentials and DP specifications from the Tuya IoT Platform (available in app settings and during pairing):
- Enter your **Access ID** and **Access Secret** from iot.tuya.com → Cloud → Project Management → your project → Overview
- Select your **Data Center** and click **Fetch Devices**
- Device list shows the **custom name** (as set in the Tuya app) as the primary name, with the product model name as a subtitle
- **Click a device name** to see the full DP specification: DP numbers, code names, types, current values, allowed ranges, and read/write status
- **Copy** button per device copies all available fields: custom name, name, Device ID, Local Key, product, category, UUID
- Check **Save credentials on Homey** to persist your Access ID, Secret, and region — they are auto-filled next time you open Cloud Lookup in settings or pairing
- Useful for finding exact enum strings (`mode`, `fan_speed`, etc.)

---

## Dashboard widget

**Tuya Local status** shows on any Homey dashboard whether your devices are connected (Homey Pro 2023 and later).
Add it from the dashboard's widget list under Tuya Local.

| Dot | Meaning |
|---|---|
| green | Connected, and data is arriving |
| amber | Connecting — or connected but silent: no data on this connection for 2 minutes, or, with a polling interval set, no answer for three intervals |
| red | Offline — Homey shows the device as unavailable |

A device with polling interval `0` only reports by itself, so it never turns amber just for staying quiet: for a
sensor that is normal. By default the widget lists only the devices that are not green, and with all of them fine
it shows a single line; set **Show** to **All devices** to list every one. Tap a row for the driver, IP address,
protocol version (and the one in use, when it differs) and the last error. The widget only shows — it switches
nothing. It updates when a device connects or drops, and once a minute. The support bundle gives each device the
same state, under `state`.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Device stays unavailable | Wrong IP, Device ID or Local Key | Open the device in Homey → **Settings** → update the credentials; check the Logs tab for the exact error |
| ECONNRESET on every connect | Protocol version mismatch | Open device **Settings** → set Protocol Version to **Auto-detect**, or manually try 3.3, 3.4, 3.1, 3.5 in turn |
| Connection runs fine, then ECONNRESET "right after a status request", again and again | Some firmware drops the connection when it is asked for its state at the wrong moment — in a reported log every one of these fell exactly on a poll | Set **Polling Interval** to 0. A device that reports its changes on its own loses nothing: it is still read once after every connect |
| App restarts every few hours with "Memory Warning Limit Reached", memory climbing steadily | Before 1.0.300: every status request a device never answered stayed in memory until its connection was dropped. With many devices that only push, about 15 MB an hour (reported with 47 devices) | Fixed in 1.0.300: an unanswered request is released after 15 s. Raising the Polling Interval was the workaround before |
| Device connects but values are wrong | Incorrect DP numbers | Adjust DPs in device settings |
| Smart Plug power reading is 10× off | Wrong power scale | Change **Power Scale** setting to ×0.1 |
| Energy (kWh) shows `—` or never updates | `dp_energy` set to 17 but device sends delta locally | Set `dp_energy = 0` — app will compute kWh from power readings |
| AC / Heater temperature is 10× too high | Device sends ×10 scaled values | Set `temp_divisor = 10` in device settings |
| AC target temperature correct but room temperature 10× too low or too high | The unit scales target and measured temperature differently | Set **Current Temperature Divisor** (`current_temp_divisor`) for the measured one, e.g. `temp_divisor = 10` and `current_temp_divisor = 1` (since 1.0.302) |
| Temperature is 10× too low — 18 °C shows as 1.8 | The device sends whole degrees, the divisor expects tenths | Set `temp_divisor` to `1`. A changed divisor or scale applies as soon as you save, from the last reported value. With Cloud Lookup set up, **Fix It → Check measurement scaling** reads the right one from the specification |
| Heat pump target temp correct but measured temp is 10× too high | Asymmetric DP scaling (e.g. Weau): target DP is raw °C but measured DP is ×10 | Set **Measured Temperature Divisor (override)** (`current_temp_divisor`) to `10`, leave the main `temp_divisor` at `1` |
| Mode / fan picker shows wrong options | `mode_values` / `fan_speed_values` mismatch | Update values in device settings, then restart the Tuya Local app |
| Picker still shows old options after saving | Homey caches capability options | Restart the Tuya Local app |
| Channel card fails with "Invalid type for arg 'gang' expected 'object' but received 'string'" | The card comes from a flow made before 1.0.282 and still holds the old channel number. Homey checks the argument before the app sees it | Delete the card, add it again and pick the channel from the list |
| Light color mode not working | Wrong `color_mode_white_val` / `color_mode_color_val` | Check the DP Debug tab for the actual strings sent by the device (e.g. `white`, `colour`, `color`) |
| Humidifier water alarm fires on connect | Device sends transient alarm on reconnect | Built-in debounce suppresses these; if they persist increase the alarm guard window |
| Spurious fault alarm after reconnect | Reconnect artifact | Built-in 30 s grace period on reconnect suppresses these (AC, Heater, Heat Pump) |
| Heat pump mode/preset picker does nothing | DP was enabled after initial pairing — listener not registered | Restart the Tuya Local app; the listener is re-registered on next `onInit` |
| Pet feeder dispenses food on its own after a restart or reconnect | A command reaches it through Homey - the app never feeds by itself | Check the log: every feed command is written there with the way it came in (the **Feed now** flow card or the portions picker) and how soon after connecting. One that arrives right after the connection came up usually comes from a flow that starts when the feeder connects |
| Pet feeder sends 3–4 "disconnected" notifications per night | Tuya firmware briefly drops TCP connection at timed intervals | Increase **Offline Grace Period** in device settings (default 60 s already handles most cases; try 120 s if it still fires) |
| Presence sensor (PIR) switches its motion detection back on by itself | The sensor's own `auto` mode — a flow that switches detection off every few minutes races its timer | Set **Mode DP** (typically 51) and switch the mode to `manual`, on the tile or with the **Set mode** flow card |
| Generic device shows raw key as label | Missing locale key | Set labels via the `label` field in the dp_config mapping |
| Curtain motor does not react to open, stop or close; the log says *Control DP reports "2"* | The motor wants numbers, not the words `open` / `stop` / `close` — seen on the Nedis WIFIWC10WT | Set **Command values** to `open=1,close=2,stop=3`. If open and close come out reversed, enable **Invert open/close direction** |
| Curtain position slider is inverted | Device uses 0 = open, 100 = closed | Enable `invert_position` in device settings |
| Curtain tile shows "moving" but motor has stopped | `work_state` DP not resetting on this device | Set `dp_work_state = 0` to disable it |
| Curtain motor limit positions are wrong | Motor limits not calibrated | Run limit calibration from the Tuya / Smart Life app (DP 16 `border`) before using Homey |
| Thermostat temperature is 10× too high | Device sends ×10 values (e.g. BHT-002, Moes) | Set `temp_divisor = 10` in device settings |
| Thermostat mode picker shows wrong options | `mode_values` mismatch | Check the DP Debug tab for the actual strings, update `mode_values` in settings |
| Thermostat heating indicator (`alarm_heat`) never activates | `dp_hvac_action` not set | Set **DP HVAC Action** in device settings to the DP that reports `heating`/`1`/`true` when the boiler fires |
| A multi-gang switch or power strip shows only one channel | It was paired on the **Smart Plug** driver before it knew more than one outlet. Its cloud specification gives it away: `switch_1` … `switch_4` | Enter the further outlets in its settings under **Outlet 2/3/4 DP** — usually 2, 3, 4; the power readings stay. Without power readings, the **Wall Switch** driver also fits and adds "all channels at once" and per-channel countdowns, but a device cannot change driver: that means removing and pairing it again |
| Wall switch trigger doesn't fire for switch 2+ | Using Homey's built-in "Turned on/off" trigger | Use the Wall Switch-specific **"A switch gang changed"** trigger card instead |
| A temperature, door or leak sensor cannot be added, although Cloud Lookup shows all its values | It runs on batteries and sleeps: it wakes briefly to report to the Tuya cloud and accepts no local connection. Cloud Lookup reads what the sensor last sent to the cloud, not the sensor itself. Pairing and the Cloud Lookup cards mark such devices (categories `wsdcg`, `mcs`, `sj`, `cwysj`, `zd`) | Use the cloud-based Tuya integration for it, or a model on mains or USB power that stays online |
| Wall switch tile names don't update | Homey caches capability titles | Restart the Tuya Local app after changing switch names |
| Kettle mode picker empty | `mode_values` doesn't match device strings | Check DP Debug for the exact mode strings (some use `mzj_black`, `boiling_quick`, etc.) |
| Device missing DPs or SET commands rejected | Standard Instruction Set hides some DPs | Switch to **DP Instruction Set** on iot.tuya.com → Devices → your device → Instruction Mode |
| Cloud Lookup shows fewer DPs than expected | Same cause — Standard mode limits visible DPs | Switch to DP Instruction mode, then re-fetch in Cloud Lookup |
| SET command causes disconnect | Device rejects encrypted command | 1) Refresh Local Key via Cloud Lookup. 2) Enable **Fire and Forget** in device settings. 3) Switch instruction mode to DP on iot.tuya.com |
| A flow runs and reports success, but the device does nothing | On 3.4/3.5, and with *Fire and forget*, commands are sent without waiting for an answer | Look for **Command not confirmed** in the log: it names the data point and the device's last report. **Record connection start** then shows the command going out and whether the device answered |
| Device reports its state, acknowledges ON/OFF from Homey, and does not switch | The device takes the command but not its payload | Turn on **Alternative command format** in the device's settings. **Record connection start** shows whether each command was acknowledged (`← CONTROL (7) … return code 0`) |
| Device does something by itself when the app connects — a feeder dispenses, a switch clicks | Something in the first messages of a new connection sets it off; which one only a trace shows | Turn on **Record connection start** in the device's settings, restart the app (or reconnect the device with its flow action), and send the log: it lists every message exchanged in the first 20 s, with its time |
| Device unavailable immediately — log shows `Invalid local key length` | Local Key is not exactly 16 characters — likely a copy/paste truncation | Open device **Settings** → re-enter the Local Key (must be exactly 16 characters) |
| Curtain motor / push-only device enters connect → timeout → disconnect loop | Firmware does not respond to GET requests (e.g. BCM700D-TY01) | Set **Polling Interval** to `0` in device settings — the device will stay connected and push DPs and accept commands normally |
| Protocol version mismatch after firmware OTA update | OTA changed the required protocol; configured version no longer works | The app auto-rotates through 3.3 / 3.4 / 3.1 / 3.5 / 3.2 after 5 failed reconnects and logs which version connected — update **Protocol Version** in device settings to that version to skip the retry delay |
| Device goes offline after a while and never recovers | **Auto-Reconnect Interval** set very low, tearing down healthy connections | Fixed in 1.0.128 — auto-reconnect now only fires while the device is genuinely offline. Set the interval back to `0` or a few minutes |
| Mode or fan-speed tile stays empty | Device reports values that are not in the picker's list (often plain numbers) | Check the raw value in **DP Debug**, then set `mode_values` / `fan_speed_values` to match exactly (e.g. `0,1`) and restart the app |
| Newly enabled tile does not respond to taps | Capability listener registered only at startup | Fixed in 1.0.129 for Fan and Dehumidifier. On other drivers, restart the Tuya Local app once |
| Generic picker shows raw numbers instead of labels | `readMap` was previously ignored on numeric DPs | Fixed in 1.0.140. Add a `readMap` with the raw values as **text** keys: `{"0":"Auto","1":"Continuous"}` |
| EV charger total energy never increases | Charger's lifetime counter (DP 1) does not update over LAN | Leave `dp_energy_total` at `0` — the total is then accumulated from the session counter |
| EV charger session energy is 100× too low / current 10× too high | Charger uses a different DP scale than the majority | Adjust `session_energy_scale`, `total_energy_scale` or `current_scale` in device settings |
| EV charger power slider range looks wrong | `current_min` / `current_max` / `phase_count` don't match the hardware | Set them to your charger's real amp range and phase count — the watt range is derived (`W = A × V × phases`) |
| EV charger shows no voltage / current / power | Charger only streams live values while `online_state` is `online` | Set `dp_live_updates = 27` — the app re-asserts it on every reconnect |
| EV charging mode picker has no effect | Charger advertises modes it does not implement | Set `dp_work_mode = 0` to hide the picker; DP 33 (`mode_set`) declares what the hardware really supports |
| Endless connect → ECONNRESET loop, log always says `attempt 1` | Protocol 3.1/3.2/3.3 has no session handshake, so the open TCP socket was read as success and cleared the failure counter — the version rotation never reached its five failures | Fixed in 1.0.208. A connection now only counts once the device answers. Afterwards, set **Protocol Version** to the version the log says actually worked |
| Connection drops every so often after running fine, log says `Disconnected: Attempt to access memory outside buffer bounds` | A device that sends several reports a second gets its frames joined into one piece by TCP, and the packet parser trips over the seam. The socket is fine, but the connection was torn down and rebuilt each time - a reported heat pump lost 43 connections in 30 hours | Fixed in 1.0.287: on a connection that has already delivered data, this and the related `Packet missing payload` and `Suffix does not match` only drop the one piece and show as *Ignoring malformed packet from device*. Before the first good packet they still end the connection, where they point at a wrong address or version |
| A tile or indicator enabled in the settings does not appear until the app is restarted | Homey refused to add the capability while the settings were saved; the app used to drop that error | Restart the Tuya Local app - it adds every enabled capability on start. Since 1.0.287 the log says **Could not add capability …** with Homey's reason; please include it when reporting |
| Device shows as connected but commands do nothing | Firmware still answers keep-alive pings while it has stopped answering everything else; on 3.4/3.5 a SET is fire-and-forget, so the app sees no error | Fixed in 1.0.190 — a device silent for three polling cycles is reconnected. If it recurs, reduce **Polling Interval** so the watchdog window closes sooner |
| Two commands in one flow, only the first arrives | Firmware cannot keep up with commands sent microseconds apart, and nothing on 3.4/3.5 reports a dropped SET | Raise **Command Gap** in device settings (default 100 ms; a reported heater needed 2000 ms) |
| Energy meter shows no readings at all | The DP numbers alone cannot say which number is the power and which the voltage — on this device family the same number means different things on different models | Set up **Cloud Lookup** and pair again: it matches by the manufacturer's own code names. Or read the numbers off **DP Debug** and enter them by hand |
| Ceiling fan light: the main on/off switches the fan, not the light | `dp_light_onoff` not detected at pairing | Set **DP Light On/Off** in device settings — that DP drives the main `onoff`; the fan sits on its own `dp_onoff` |
| Device connects and stays connected, but `data ever received: NO` | The address may belong to a **different** Tuya device. One that is not yours still accepts the connection and answers keep-alives — those need no key — and discards everything encrypted, which looks exactly like a wrong key | Start **Add device → Tuya Local → (any driver)** and press **Scan Network**, then cancel. Tuya devices announce their Device ID in the clear, so the list shows which ID is at which address. Check this **before** chasing the Local Key, and give the device a DHCP reservation afterwards |
| Log repeats `HMAC mismatch` and no values ever arrive | On 3.4/3.5 the signature on every frame is computed from the Local Key and nothing else, so a mismatch means the stored key does not belong to this device. It changes every time the device is re-added in the Smart Life app | **Fix It** → **Check local keys** compares every device against your Tuya account and corrects the ones that no longer match. Without cloud credentials, re-copy the key from the Tuya IoT Platform |
| **Check local keys** reports an error and compares nothing | Your Tuya project refuses to *list* its devices. Listing and per-device access are permissioned separately, so the specification of a device can be readable while the account listing is not | The check now falls back to asking for each device by its id. If it still finds nothing, open the Tuya IoT Platform → your project → **Link Tuya App Account** and re-link your Smart Life account. The support report names the exact refusal |
| EV charger reports voltage and current per phase, but the fields stay empty | Some chargers name those data points themselves (`A_Voltage`, `A_Current`, `DeviceKw`) instead of using the standard code names | Cloud Lookup now recognises those names — pair the device again, or read the numbers off **DP Debug** and enter `dp_voltage_a` … `dp_current_c` by hand |
| EV charger: Session Energy stays empty and the total never moves | On chargers with vendor code names, DP 25 (`charge_energy_once`) is never sent — their session counter is **DP 112** (`DeviceKwh`), which rises during a charge and returns to 0 afterwards | Set `dp_session_energy = 112`, `dp_energy_total = 0` and **Total Energy Source** to *session*. The app then builds the lifetime total from completed sessions. Watch the Logs tab: it names any unmapped data point that is counting up |
| EV charger: voltage reads ~2400 V, power is far too low | Those chargers scale differently on all three quantities, and `DeviceKw` counts **tenths of a kilowatt**, not watts | `voltage_scale` **0.1**, `amp_scale` **0.1**, `power_scale` **100**. Check the result against itself: volts × amps × phases must come out near the reported power |
| EV charger: Charging state stays empty | The charger reports its state on DP 101 (`DeviceState`: `no_connet`, `connect`, `charing`, …) rather than on DP 3 (`work_state`), which it never sends — Goodcell firmware | Since 1.0.289: set `dp_work_state` to 101. Start and stop on the same firmware go through DP 124 — see **Goodcell Firmware (Feyree)** under EV Charger |

---

## Tech Stack

- [tuyapi](https://github.com/codetheweb/tuyapi) ^7.5.2 — Tuya LAN protocol implementation
- `lib/SafeTuyAPI.js` — a thin subclass around it. The library parses incoming packets on the socket's own event, outside any promise, so a malformed frame threw where nothing could catch it and took the whole app down with it. The subclass guards the packet handler and routes the failure back into the connection that caused it
- `lib/TuyaConnection.js` — connection lifecycle: reconnect back-off, protocol rotation, the heartbeat and stale-data watchdogs, command queueing and pacing
- Node.js built-ins: `dgram`, `net`, `os`, `dns`
- Homey App SDK v3

---

## Contributing

Bug reports and feature requests → [GitHub Issues](https://github.com/andiwirz/com.tuyalocal/issues)

Donations → [PayPal](https://paypal.me/AndiWirz)

---

## License

MIT
