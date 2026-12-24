'use strict';

const BaseTuyaDevice = require('../../lib/BaseTuyaDevice');
const { phaseAusPaket } = require('../../lib/phasenPaket');

// Energy meters and metering circuit breakers — Tuya categories "zndb" (meter) and
// "dlq" (breaker): DIN-rail meters, clamp meters, and breakers that report what they
// are switching.
//
// Separate from the smart plug rather than folded into it, because the thing being
// measured is the point here and the switch is optional. A clamp meter in a
// distribution board has no switch at all, and the plug driver — declared as a socket
// with onoff in its manifest — gives one anyway: a dead toggle on a device that
// cannot switch anything. That was the report that prompted this.
//
// Scope, from counting the 70 energy-meter definitions in the tuya-local project:
// 42 report each quantity on its own data point, which is what this driver reads. The
// other 28 pack voltage, current and power for a phase into one binary value — 27 of
// them on data point 6. Those were not supported until 1.0.301, when a reported
// three-phase meter (an SDM01 sold as "iMeter_3PN") supplied the reading to check
// against: DP 6 / 7 / 8 in the same 8-byte format the EV charger driver already read,
// 233.6 / 238.6 / 231.0 V against 231-233 V in the meter's own app. See the phase
// section below.
//
// (An earlier version of this note said sixty and ten. That came from grepping for the
// name "phase_a" rather than from asking which definitions report all three quantities
// from one data point, which is the question that actually decides it.)
const DP_PROFILE = [
  // The switch is first but optional, and off by default: a meter that only measures
  // must not be given a control it does not have.
  { settingKey: 'dp_switch',        capability: 'onoff',            transform: (v)      => Boolean(v),                              settable: true  },
  { settingKey: 'dp_power',         capability: 'measure_power',    transform: (v, dev) => dev._applyScale(v, 'power_scale',   0.1),   settable: false },
  { settingKey: 'dp_voltage',       capability: 'measure_voltage',  transform: (v, dev) => dev._applyScale(v, 'voltage_scale', 0.1),   settable: false },
  { settingKey: 'dp_current',       capability: 'measure_current',  transform: (v, dev) => dev._applyScale(v, 'current_scale', 0.001), settable: false },
  { settingKey: 'dp_energy',        capability: 'meter_power',      transform: (v, dev) => dev._applyScale(v, 'kwh_scale',     0.01),  settable: false },
  { settingKey: 'dp_energy_exported', capability: 'meter_power.exported', transform: (v, dev) => dev._applyScale(v, 'kwh_scale', 0.01), settable: false },
  { settingKey: 'dp_power_factor',  capability: 'power_factor',     transform: (v)      => Number(v),                                settable: false },
  { settingKey: 'dp_fault',         capability: 'alarm_generic',    transform: (v)      => Number(v) > 0,                            settable: false },
];

// The calibration coefficients on the classic metering block: test_bit and the four
// voltage/current/power/electricity coefficients. Read-only factory values that never
// change and that this driver has no use for.
const CALIBRATION_DPS = new Set([21, 22, 23, 24, 25]);

const OPTIONAL_CAPABILITIES = [
  { setting: 'dp_switch',       capability: 'onoff'          },
  { setting: 'dp_energy',       capability: 'meter_power'    },
  { setting: 'dp_energy_exported', capability: 'meter_power.exported' },
  { setting: 'dp_power_factor', capability: 'power_factor'   },
  { setting: 'dp_fault',        capability: 'alarm_generic'  },
];

// The packed phase data points, in order. On a three-phase meter each phase gets its
// own tiles (suffix .l1 / .l2 / .l3) and measure_power is the sum; a meter that packs
// only one phase - most of the 28 in the catalogue, on DP 6 - writes it to the plain
// tiles instead, where a single-phase reading belongs.
const PHASEN = [
  { setting: 'dp_phase_a', suffix: '.l1' },
  { setting: 'dp_phase_b', suffix: '.l2' },
  { setting: 'dp_phase_c', suffix: '.l3' },
];
const PHASEN_GROESSEN = ['measure_voltage', 'measure_current', 'measure_power'];

class EnergyMeterDevice extends BaseTuyaDevice {
  async onInit() {
    this.log('Device initialized:', this.getName());

    await this._baseInit();
    await this._migrateCapabilities([]);
    await this._syncOptionalCapabilities(OPTIONAL_CAPABILITIES);
    this._phasenLeistung = {};
    await this._syncPhasen();

    this._triggerDeviceConnected    = this.homey.flow.getDeviceTriggerCard('meter_device_connected');
    this._triggerDeviceDisconnected = this.homey.flow.getDeviceTriggerCard('meter_device_disconnected');
    this._triggerDpChanged          = this.homey.flow.getDeviceTriggerCard('meter_dp_changed');

    this._registeredCaps = new Set();
    this._registerListeners();

    await this._connect();
  }

  /**
   * Only the switch is settable, and only on the devices that have one. Registered
   * through the same guarded helper the other drivers use, so a switch enabled later
   * in settings becomes usable without restarting the app.
   */
  _registerListeners() {
    for (const entry of DP_PROFILE) {
      if (!entry.settable) continue;
      if (!this.hasCapability(entry.capability)) continue;
      if (this._registeredCaps.has(entry.capability)) continue;
      this._registeredCaps.add(entry.capability);
      this.registerCapabilityListener(entry.capability, async (value) => {
        await this._set(this.getSetting(entry.settingKey), value);
      });
    }
  }

  // ── Scaling ────────────────────────────────────────────────────────────────

  _getScale(key, fallback) {
    const n = parseFloat(this.getSetting(key));
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }

  /**
   * Applies a scaling divisor to a raw integer, rounded to the number of decimals
   * that divisor can express. Without the rounding, binary floating point turns a
   * raw 2376 × 0.1 into 237.60000000000002, and that is what would be written to the
   * capability and kept in Insights for ever.
   */
  _applyScale(raw, key, fallback) {
    const scale = this._getScale(key, fallback);
    const value = Number(raw) * scale;
    const digits = Math.round(-Math.log10(scale));
    if (digits < 0 || digits > 6 || Math.abs(10 ** -digits - scale) > 1e-12) return value;
    return Number(value.toFixed(digits));
  }

  // ── Packed phases ──────────────────────────────────────────────────────────

  /** Three-phase as soon as a second phase is configured. */
  _dreiphasig() {
    return Number(this.getSetting('dp_phase_b')) > 0 || Number(this.getSetting('dp_phase_c')) > 0;
  }

  /**
   * Tiles for the phases.
   *
   * Three-phase: voltage, current and power for each configured phase. The plain
   * voltage and current tiles go, unless a data point of their own is set - a sum of
   * three voltages means nothing, and an L1 reading under the name "Voltage" would be
   * read as the meter's. measure_power stays: it is the total, and it is what Homey's
   * energy overview and the "power is above" card read.
   *
   * Single-phase (only phase A, or none): no phase tiles, the plain ones as before.
   */
  async _syncPhasen() {
    const drei = this._dreiphasig();
    const soll = new Map();
    for (const { setting, suffix } of PHASEN) {
      const an = drei && Number(this.getSetting(setting)) > 0;
      for (const groesse of PHASEN_GROESSEN) soll.set(groesse + suffix, an);
    }
    soll.set('measure_voltage', !drei || Number(this.getSetting('dp_voltage')) > 0);
    soll.set('measure_current', !drei || Number(this.getSetting('dp_current')) > 0);

    for (const [cap, an] of soll) {
      if (an && !this.hasCapability(cap)) {
        await this.addCapability(cap).catch((err) => this._appLog(
          `Could not add capability ${cap}: ${err?.message || err}`, 'warn'));
      } else if (!an && this.hasCapability(cap)) {
        await this.removeCapability(cap).catch((err) => this._appLog(
          `Could not remove capability ${cap}: ${err?.message || err}`, 'warn'));
      }
    }
  }

  /**
   * One packed phase value. Returns true when the data point was a phase, whether or
   * not it could be read, so the caller does not go on to treat it as something else.
   */
  async _phaseVerarbeiten(dp, value, settings) {
    const index = PHASEN.findIndex((p) => Number(settings[p.setting]) > 0 && dp === Number(settings[p.setting]));
    if (index < 0) return false;

    // Signed: a meter like the reported one measures feed-in too (its app shows
    // "reverse active energy"), and that has to arrive as negative power, not as
    // 16 million watts.
    const werte = phaseAusPaket(value, { vorzeichen: true });
    if (!werte) {
      this.log(`DP ${dp} is set as a phase but is not a packed phase value:`, value);
      return true;
    }

    const drei   = this._dreiphasig();
    const suffix = drei ? PHASEN[index].suffix : '';
    const setze  = async (cap, wert, stellen) => {
      if (!this.hasCapability(cap)) return;
      const f = 10 ** stellen;
      await this.setCapabilityValue(cap, Math.round(wert * f) / f).catch(() => {});
    };
    if (drei || !(Number(settings.dp_voltage) > 0)) await setze(`measure_voltage${suffix}`, werte.voltage, 1);
    if (drei || !(Number(settings.dp_current) > 0)) await setze(`measure_current${suffix}`, werte.current, 3);
    if (drei) await setze(`measure_power${suffix}`, werte.power, 1);

    // The total, unless the meter sends one of its own.
    this._phasenLeistung[PHASEN[index].setting] = werte.power;
    if (!(Number(settings.dp_power) > 0)) {
      const summe = Object.values(this._phasenLeistung).reduce((a, b) => a + b, 0);
      await setze('measure_power', summe, 1);
    }
    return true;
  }

  // ── DPS handling ───────────────────────────────────────────────────────────

  async _handleDps(dps) {
    const settings = this.getSettings();
    let   changed  = false;

    for (const [dpStr, value] of Object.entries(dps)) {
      if (this._lastDps[dpStr] === value) continue;
      this._lastDps[dpStr] = value;
      changed = true;

      const dp = parseInt(dpStr, 10);
      this._triggerDpChanged
        .trigger(this, { dp: dpStr, value: String(value) })
        .catch(() => {});

      if (await this._phaseVerarbeiten(dp, value, settings)) continue;

      const entry = DP_PROFILE.find((e) => {
        const n = settings[e.settingKey];
        return n > 0 && dp === n;
      });
      if (!entry) {
        // A data point this driver does not read is logged rather than dropped, so it
        // is visible instead of invisible — that is how the reported meter's reactive
        // and effective power were spotted at all.
        //
        // Except for the calibration block. Those five are documented, deliberately
        // unread, and present on every meter of this family, so logging them puts five
        // lines of noise in front of anything worth reading on each reconnect. The same
        // guard the level sensor uses, for the same reason.
        if (!CALIBRATION_DPS.has(dp)) this.log(`Unmapped DP ${dp}:`, value);
        continue;
      }
      if (!this.hasCapability(entry.capability)) continue;

      const converted = entry.transform(value, this);
      if (typeof converted === 'number' && !Number.isFinite(converted)) continue;
      await this.setCapabilityValue(entry.capability, converted).catch(() => {});
    }

    if (changed) {
      this._scheduleStoreSave();
      this._writeDpSnapshot();
    }
  }

  // ── Homey lifecycle ────────────────────────────────────────────────────────

  async onSettings({ changedKeys }) {
    const connectionKeys = ['ip', 'device_id', 'local_key', 'version'];
    if (changedKeys.some((k) => connectionKeys.includes(k))) {
      await this._connect();
      return;
    }
    if (changedKeys.includes('polling_interval'))   this._startPolling();
    if (changedKeys.includes('reconnect_interval')) this._startAutoReconnect();
    if (this._touchesOptional(changedKeys, OPTIONAL_CAPABILITIES)) {
      await this._syncOptionalCapabilities(OPTIONAL_CAPABILITIES);
      this._registerListeners();
    }
    const phasenFelder = ['dp_phase_a', 'dp_phase_b', 'dp_phase_c', 'dp_voltage', 'dp_current', 'dp_power'];
    if (changedKeys.some((k) => phasenFelder.includes(k))) {
      // A phase that is no longer read must not stay in the total.
      this._phasenLeistung = {};
      await this._syncPhasen();
      this._lastDps = {};
      this.pollNow().catch(() => {});
    }
    // A changed divisor has to reach the tile without waiting for the device to send
    // the same reading again — on a meter that can be a long time.
    if (changedKeys.some((k) => k.endsWith('_scale'))) {
      this._lastDps = {};
      this.pollNow().catch(() => {});
    }
  }
}

module.exports = EnergyMeterDevice;
