'use strict';

const BaseTuyaDevice = require('../../lib/BaseTuyaDevice');

// ── Tap timer / water valve ─────────────────────────────────────────────────
//
// Built for the Holman WX1, a battery tap timer behind the Holman Wi-Fi hub (a Tuya
// gateway, issue 37). The same product id is sold as RainPoint TCS005FRF and Garza
// ITV103W. DP decoding from make-all/tuya-local (holman_wx1_taptimer.yaml), checked
// against the reporter's capture:
//
//   DP 108  bool     the valve - INVERTED: true = closed, false = open
//   DP 107  int      run time for manual watering, minutes (0-60)
//   DP 109  int      time left, minutes
//   DP 103  int      water used, litres, a running total
//   DP 105  int      battery as a step: 0 / 1 / 2 (low / medium / full)
//   DP 106  int/str  status: 0 idle, 1 manual, 2 programme, 3 rain delay -
//                    the reported unit sends it as the string "0"
//   DP 128  base64   the hub's clock (bytes yy mm dd hh mm) - not used
//
// Watering for a while is "set the run time, then open": the timer closes the valve
// by itself when the run time is up, so a flow does not have to stay around for it.

// Werte des Status-Datenpunkts, als Zahl oder Text gemeldet.
const STATUS = { 0: 'idle', 1: 'manual', 2: 'auto', 3: 'rain_delay' };

const OPTIONAL_CAPABILITIES = [
  { setting: 'dp_run_time',  capability: 'valve_run_time'  },
  { setting: 'dp_time_left', capability: 'valve_time_left' },
  { setting: 'dp_water',     capability: 'meter_water'     },
  { setting: 'dp_battery',   capability: 'measure_battery' },
  { setting: 'dp_status',    capability: 'valve_status'    },
];

// Die laengste Laufzeit, die der WX1 annimmt.
const MAX_LAUFZEIT = 60;

class WaterValveDevice extends BaseTuyaDevice {
  async onInit() {
    this.log('Tap timer initialized:', this.getName());
    this._schliessTimer = null;

    await this._baseInit();
    await this._syncOptionalCapabilities(OPTIONAL_CAPABILITIES);

    this._triggerDeviceConnected    = this.homey.flow.getDeviceTriggerCard('valve_device_connected');
    this._triggerDeviceDisconnected = this.homey.flow.getDeviceTriggerCard('valve_device_disconnected');

    this.registerCapabilityListener('onoff', async (offen) => {
      if (!offen) clearTimeout(this._schliessTimer);
      await this._ventilSetzen(offen);
    });
    this._laufzeitBedienen();

    await this._connect();
  }

  /**
   * Die Laufzeit-Kachel bedienbar machen - einmal, sobald es sie gibt. Homey lehnt einen
   * Listener fuer eine Faehigkeit ab, die das Geraet nicht hat, und sie kann erst mit
   * einer Einstellung dazukommen.
   */
  _laufzeitBedienen() {
    if (this._laufzeitListener || !this.hasCapability('valve_run_time')) return;
    this.registerCapabilityListener('valve_run_time', async (minuten) => this.setRunTime(minuten));
    this._laufzeitListener = true;
  }

  // ── Commands ──────────────────────────────────────────────────────────────

  /** Der Wert, den das Ventil fuer "offen" bzw. "zu" erwartet. */
  _ventilWert(offen) {
    return this.getSetting('valve_inverted') === false ? Boolean(offen) : !offen;
  }

  async _ventilSetzen(offen) {
    const dp = this.getSetting('dp_valve');
    if (!(dp > 0)) throw new Error('No valve data point configured. Set DP Valve in the device settings.');
    await this._set(dp, this._ventilWert(offen));
  }

  /**
   * Stellt die Laufzeit ein, ohne zu oeffnen.
   *
   * @param {number} minuten
   */
  async setRunTime(minuten) {
    const dp = this.getSetting('dp_run_time');
    if (!(dp > 0)) throw new Error('No run time data point configured. Set DP Run Time in the device settings.');
    const wert = Math.max(1, Math.min(MAX_LAUFZEIT, Math.round(Number(minuten) || 0)));
    await this._set(dp, wert);
  }

  /**
   * Bewaessert fuer eine Anzahl Minuten.
   *
   * Mit einem Laufzeit-Datenpunkt schliesst der Timer selbst: Laufzeit setzen, dann
   * oeffnen - so ist es bei der Holman-App auch. Ohne ihn schliesst die App nach Ablauf;
   * dann gilt es nur, solange Homey laeuft, und das steht im Protokoll.
   *
   * @param {number} minuten
   */
  async waterFor(minuten) {
    const dauer = Math.max(1, Math.min(MAX_LAUFZEIT, Math.round(Number(minuten) || 0)));
    clearTimeout(this._schliessTimer);
    this._schliessTimer = null;
    if (this.getSetting('dp_run_time') > 0) {
      await this.setRunTime(dauer);
      await new Promise((r) => setTimeout(r, 300));
      await this._ventilSetzen(true);
    } else {
      await this._ventilSetzen(true);
      this._schliessTimer = setTimeout(() => {
        this._schliessTimer = null;
        this._ventilSetzen(false).catch((err) => this._appLog(
          `Could not close the valve after ${dauer} min: ${err.message}`, 'warn'));
      }, dauer * 60 * 1000);
      this._appLog(`Watering for ${dauer} min. This device has no run time data point, so `
        + 'the app closes the valve itself - only while Homey is running.', 'info');
    }
    await this.setCapabilityValue('onoff', true).catch(() => {});
  }

  // ── DPS handling ───────────────────────────────────────────────────────────

  async _handleDps(dps) {
    const s = this.getSettings();
    let changed = false;

    for (const [dpStr, roh] of Object.entries(dps)) {
      const dp = parseInt(dpStr, 10);
      if (this._lastDps[dpStr] === roh) continue;
      this._lastDps[dpStr] = roh;
      changed = true;

      if (dp === s.dp_valve && typeof roh === 'boolean') {
        const offen = this._ventilWert(true) === roh;
        if (!offen) { clearTimeout(this._schliessTimer); this._schliessTimer = null; }
        await this.setCapabilityValue('onoff', offen).catch(() => {});
      } else if (dp === s.dp_run_time && this.hasCapability('valve_run_time')) {
        const n = Number(roh);
        if (Number.isFinite(n)) await this.setCapabilityValue('valve_run_time', n).catch(() => {});
      } else if (dp === s.dp_time_left && this.hasCapability('valve_time_left')) {
        const n = Number(roh);
        if (Number.isFinite(n)) await this.setCapabilityValue('valve_time_left', Math.max(0, n)).catch(() => {});
      } else if (dp === s.dp_water && this.hasCapability('meter_water')) {
        const n = Number(roh);
        // Liter, Homeys Wasserzaehler rechnet in Kubikmetern.
        if (Number.isFinite(n) && n >= 0) {
          await this.setCapabilityValue('meter_water', n / 1000).catch(() => {});
        }
      } else if (dp === s.dp_battery && this.hasCapability('measure_battery')) {
        const prozent = WaterValveDevice.batterieProzent(roh);
        if (prozent !== null) await this.setCapabilityValue('measure_battery', prozent).catch(() => {});
      } else if (dp === s.dp_status && this.hasCapability('valve_status')) {
        const status = STATUS[Number(roh)];
        if (status) {
          await this.setCapabilityValue('valve_status', status).catch(() => {});
        } else if (!this._statusGewarnt) {
          this._statusGewarnt = true;
          this._appLog(`Unknown status value ${JSON.stringify(roh)} on DP ${dp} - expected 0 to 3.`, 'warn');
        }
      }
    }

    if (changed) {
      this._scheduleStoreSave();
      this._writeDpSnapshot();
    }
  }

  /**
   * Die Batterie in Prozent.
   *
   * Der WX1 meldet eine Stufe 0, 1 oder 2 - wie make-all/tuya-local als 10, 50 und
   * 100 % gezeigt. Ein Wert ueber 2 ist schon ein Prozentwert, wie ihn andere Timer
   * melden; 3 % als "fast leer" zu zeigen ist dabei richtig, 2 % als "voll" nicht -
   * also gilt die Stufe nur fuer genau 0, 1 und 2.
   *
   * @param {*} roh
   * @returns {number|null}
   */
  static batterieProzent(roh) {
    const n = Number(roh);
    if (typeof roh === 'boolean' || !Number.isFinite(n) || n < 0) return null;
    if (n === 0) return 10;
    if (n === 1) return 50;
    if (n === 2) return 100;
    return Math.min(100, Math.round(n));
  }

  // ── Settings ──────────────────────────────────────────────────────────────

  async onSettings({ changedKeys }) {
    const connectionKeys = ['ip', 'device_id', 'local_key', 'version', 'sub_device_cid'];
    if (changedKeys.some((k) => connectionKeys.includes(k))) {
      await this._connect();
      return;
    }
    if (changedKeys.includes('polling_interval'))   this._startPolling();
    if (changedKeys.includes('reconnect_interval')) this._startAutoReconnect();
    if (this._touchesOptional(changedKeys, OPTIONAL_CAPABILITIES)) {
      await this._syncOptionalCapabilities(OPTIONAL_CAPABILITIES);
      this._laufzeitBedienen();
    }
    // Neu gelesen: sonst blieben Kachel und Umkehrung bis zur naechsten Aenderung alt.
    if (changedKeys.some((k) => k.startsWith('dp_') || k === 'valve_inverted')) {
      this._lastDps = {};
      this.pollNow().catch(() => {});
    }
  }

  async _onDeleted() {
    clearTimeout(this._schliessTimer);
    this._schliessTimer = null;
  }
}

module.exports = WaterValveDevice;
