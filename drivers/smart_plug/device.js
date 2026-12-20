'use strict';

const BaseTuyaDevice = require('../../lib/BaseTuyaDevice');
const fehler         = require('../../lib/fehlerMeldung');

// Maps settings keys → Homey capabilities.
// settable: false = read-only, no capability listener registered.
const DP_PROFILE = [
  { settingKey: 'dp_switch',        capability: 'onoff',           transform: (v)      => Boolean(v),                        settable: true  },
  { settingKey: 'dp_voltage',       capability: 'measure_voltage', transform: (v, dev) => dev._applyScale(v, 'voltage_scale', 0.1),   settable: false },
  { settingKey: 'dp_current',       capability: 'measure_current', transform: (v, dev) => dev._applyScale(v, 'current_scale', 0.001), settable: false },
  { settingKey: 'dp_energy',        capability: 'meter_power',     transform: (v, dev) => dev._applyScale(v, 'kwh_scale', 0.001),  settable: false },
  { settingKey: 'dp_fault',         capability: 'alarm_generic',   transform: (v)      => Number(v) > 0,                     settable: false },
  { settingKey: 'dp_power',         capability: 'measure_power',   transform: (v, dev) => dev._applyPowerScale(v),          settable: false },
  // Optional: power factor (DP 21 on most power-monitoring plugs, 0–100 %)
  { settingKey: 'dp_power_factor',  capability: 'power_factor',    transform: (v)      => Number(v),                         settable: false },
];

// Was ein Refresh abfragt: nur die Messwerte. Siehe refreshDps.
const MESS_DPS = ['dp_current', 'dp_power', 'dp_voltage', 'dp_energy', 'dp_power_factor'];

// Die weiteren Steckdosen einer Steckdosenleiste. Die erste ist der Schalter oben
// (dp_switch, `onoff`); die Messung gilt fuer die ganze Leiste.
//
// Gemeldet mit einer LSC-Leiste: drei Steckdosen auf DP 1-3 und eine Messung fuer alle
// drei. Als Steckdose angelegt schaltete sie nur die erste, als Wandschalter alle drei,
// aber ohne Messung - keiner der beiden Treiber konnte beides.
const STECKDOSEN = [
  { nummer: 2, settingKey: 'dp_switch_2', nameSetting: 'name_switch_2', capability: 'onoff.2' },
  { nummer: 3, settingKey: 'dp_switch_3', nameSetting: 'name_switch_3', capability: 'onoff.3' },
  { nummer: 4, settingKey: 'dp_switch_4', nameSetting: 'name_switch_4', capability: 'onoff.4' },
];

class SmartPlugDevice extends BaseTuyaDevice {
  async onInit() {
    this.log('Device initialized:', this.getName());

    await this._baseInit();

    // Driver-specific state
    this._detectedPowerScale  = 0.1;   // default scale until auto-detected
    this._powerScaleDetected  = false; // set to true once scale is locked in
    this._lastPowerTime       = null;  // timestamp of last poll-timer tick
    this._lastPowerWatts      = 0;     // most recent watts reading from device
    this._prevTickPowerWatts  = 0;     // watts at the previous poll tick (for trapezoidal averaging)
    this._energyAccum         = 0;     // accumulated kWh (computed from power)
    this._faultAlarmTimer     = null;  // debounce: prevents spurious fault notifications on reconnect
    this._faultAlarmConfirmed = false; // true only after alarm stayed true for debounce period
    this._justReconnected     = false; // true for 30 s after each connect — extends alarm debounce

    // Remove legacy relay_status capability (moved to device settings in v1.0.14).
    if (this.hasCapability('relay_status')) {
      await this.removeCapability('relay_status').catch(() => {});
      this.log('Migrated: relay_status capability removed (now a device setting)');
    }

    // Restore accumulated energy so meter_power survives app restarts. Only shown
    // when this plug has no hardware energy counter: with one, that DP owns
    // meter_power, and writing our integrated figure here first would put a stale
    // number on the tile — and a wrong point in Insights — until the DP arrives.
    // The accumulator itself is still restored, so switching the DP back off later
    // continues from the right total rather than from zero.
    try {
      const storedEnergy = this.getStoreValue('energyAccum');
      if (typeof storedEnergy === 'number' && storedEnergy > 0) {
        this._energyAccum = storedEnergy;
        if (this.getSetting('dp_energy') <= 0) {
          this.setCapabilityValue('meter_power', Math.round(this._energyAccum * 1000) / 1000).catch(() => {});
        }
      }
    } catch (e) {}

    await this._syncOptionalCapabilities([
      { setting: 'dp_fault',        capability: 'alarm_generic' },
      { setting: 'dp_power_factor', capability: 'power_factor'  },
    ]);
    await this._syncMesskacheln();

    // Wie beim Wandschalter: ausgeloest wird nur ein echter Wechsel. Der Stand nach einem
    // Neustart ist der, den die Kacheln zuletzt zeigten - sonst hiesse die erste Meldung
    // nach jedem Neuverbinden "Steckdose geaendert".
    this._lastGangState = {};
    for (const [nummer, cap] of [[1, 'onoff'], ...STECKDOSEN.map((s) => [s.nummer, s.capability])]) {
      const v = this.hasCapability(cap) ? this.getCapabilityValue(cap) : null;
      if (v !== null && v !== undefined) this._lastGangState[nummer] = v;
    }
    await this._syncSteckdosen();

    // ── Flow trigger cards ───────────────────────────────────────────────────
    this._triggerDeviceConnected    = this.homey.flow.getDeviceTriggerCard('plug_device_connected');
    this._triggerDeviceDisconnected = this.homey.flow.getDeviceTriggerCard('plug_device_disconnected');
    this._triggerDpChanged          = this.homey.flow.getDeviceTriggerCard('plug_dp_changed');
    this._triggerPowerAbove         = this.homey.flow.getDeviceTriggerCard('plug_power_above');
    this._triggerPowerBelow         = this.homey.flow.getDeviceTriggerCard('plug_power_below');
    this._triggerFaultOn            = this.homey.flow.getDeviceTriggerCard('plug_fault_alarm_on');
    // Die Kanal-Karten des Wandschalters gelten auch hier - siehe _capForGang.
    this._triggerGangChanged        = this.homey.flow.getDeviceTriggerCard('switch_gang_changed');

    // ── Capability listeners (auto-registered from DP_PROFILE) ──────────────
    for (const entry of DP_PROFILE) {
      if (!entry.settable) continue;

      this.registerCapabilityListener(entry.capability, async (value) => {
        await this._set(this.getSetting(entry.settingKey), value);
      });
    }

    await this._connect();
  }

  // ── Hook overrides ───────────────────────────────────────────────────────────

  /** Reset power-integration baseline and grace-period flag on every (re)connect. */
  _onConnected() {
    // Reset power-integration baseline — avoids a giant energy spike if the
    // device was offline for an extended period.
    this._lastPowerTime      = null;
    this._prevTickPowerWatts = 0;
    // Grace period: Tuya devices reconnect roughly every hour and can send a
    // transient fault = true as initial state. Extend the alarm debounce to 30 s
    // so the correcting false has time to arrive before we fire a notification.
    this._justReconnected = true;
    setTimeout(() => { this._justReconnected = false; }, 30000);

    // Force-refresh energy DPs shortly after the initial GET (500 ms after connect).
    // Some plugs only report voltage/current/power in response to a refresh() command
    // and not in the standard GET — without this, energy data could be silent for the
    // entire first poll interval after connecting.
    setTimeout(() => { this.refreshDps().catch(() => {}); }, 2500);
  }

  /**
   * Ein Refresh fragt nur die Messwerte ab - Strom, Leistung, Spannung, Energie und
   * Leistungsfaktor -, nicht den Schalter.
   *
   * Gemeldet mit einem Nedis-Stecker (WIFIPO120FWT, Firmware 1.3.5), der jeden
   * Schaltbefehl aus Homey mit Rueckgabecode 0 quittierte und keinen ausfuehrte, waehrend
   * Smart Life und die Taste am Stecker schalteten. Mit 1.0.76 hatte er funktioniert. Seit
   * 1.0.154 nennt jeder Refresh alle eingestellten DPs, bei ihm [1, 9, 18, 19, 20, 26, 38]:
   * den Schalter, den Countdown, den Fehler und ein DP 38, das er gar nicht hat - bei
   * jedem Verbinden und bei jedem zweiten Abfragetakt. Vorher galt die Vorgabe der
   * Bibliothek, [4, 5, 6, 18, 19, 20], ohne den Schalter. tinytuya fragt ab Werk
   * [18, 19, 20] ab, localtuya filtert ausdruecklich auf diese drei ("Socket (Wi-Fi)").
   * Dass der Refresh mit DP 1 die Ursache ist, ist eine Spur und kein Beweis. Gebraucht
   * wird der Schalter darin aber nicht: die Statusabfrage liefert ihn, und er meldet
   * sich bei jeder Aenderung von selbst.
   *
   * Wozu der Refresh hier da ist, sagt _onConnected: Energiewerte, die manche Stecker
   * nur auf diese Anfrage hin melden. Dafuer genuegen die Mess-DPs, auf welchen Nummern
   * sie auch liegen - was 1.0.154 fuer DP 101 und hoeher gebracht hat, bleibt.
   *
   * Ein Stecker ganz ohne Mess-DPs fragt weiter wie bisher: fuer ihn gibt es weder einen
   * Grund noch einen Bericht, etwas zu aendern.
   */
  async refreshDps() {
    const liste = [...new Set(MESS_DPS
      .map((k) => this.getSetting(k))
      .filter((dp) => Number.isInteger(dp) && dp >= 1 && dp <= 255))]
      .sort((a, b) => a - b);
    if (liste.length === 0) return super.refreshDps();
    return this._conn?.refresh(liste);
  }

  /**
   * Trapezoidal energy integration — runs every poll tick so stable power
   * (unchanged DP value, blocked by dedup) still accumulates correctly.
   * Only active when dp_energy = 0 (hardware energy counter disabled).
   */
  async _onPollTick() {
    if (this.getSetting('dp_energy') <= 0 && this._lastPowerTime !== null) {
      const intervalSec = this._pollIntervalMs / 1000;
      const now         = Date.now();
      const elapsedH    = (now - this._lastPowerTime) / 3_600_000;
      // Cap at 2× poll interval — guards against a spike after a long outage.
      if (elapsedH > 0 && elapsedH < (intervalSec * 2) / 3600) {
        const avgWatts = (this._prevTickPowerWatts + this._lastPowerWatts) / 2;
        // Guard against negative readings from a misbehaving device.
        if (avgWatts > 0) this._energyAccum += (avgWatts * elapsedH) / 1000;
        this.setStoreValue('energyAccum', this._energyAccum).catch(() => {});
        this.setCapabilityValue('meter_power',
          Math.round(this._energyAccum * 1000) / 1000).catch(() => {});
      }
      this._prevTickPowerWatts = this._lastPowerWatts;
      this._lastPowerTime      = now;
    }
  }

  // -- Steckdosenleiste --------------------------------------------------------

  /**
   * Die Faehigkeit einer Steckdose, nach ihrer Nummer. Die Kanal-Karten des
   * Wandschalters fragen danach (switch_set_gang, switch_toggle_gang, switch_gang_is_on):
   * dieselben Karten fuer eine Leiste wie fuer einen Schalter.
   *
   * @param {number|string} nummer 1 ... 4
   */
  _capForGang(nummer) {
    const n = parseInt(nummer, 10);
    return n === 1 ? 'onoff' : `onoff.${n}`;
  }

  /**
   * Die Steckdosen fuer die Auswahl der Kanal-Karten - siehe kanalAuswahl im Treiber des
   * Wandschalters. Steckdose 1 gibt es immer und hat keinen eigenen Namen; die weiteren
   * nur, wenn sie eingerichtet sind.
   */
  _kanalAuswahl() {
    const kanaele = [{ nummer: 1, name: '', vorgabe: 'flow.gangOutlet' }];
    for (const s of STECKDOSEN) {
      if (!this.hasCapability(s.capability)) continue;
      kanaele.push({
        nummer:  s.nummer,
        name:    String(this.getSetting(s.nameSetting) || '').trim(),
        vorgabe: 'flow.gangOutlet',
      });
    }
    return kanaele;
  }

  /**
   * Kacheln, Namen und Zuhoerer der Steckdosen 2-4, nach ihren Einstellungen.
   *
   * Ein Zuhoerer je Faehigkeit und nur einmal: Homey behaelt ihn ueber ein Entfernen und
   * erneutes Anlegen der Faehigkeit hinweg, und ein zweiter schickte jeden Befehl doppelt.
   * Die DP-Nummer liest er beim Schalten, nicht beim Anmelden - eine geaenderte Nummer
   * gilt so ab dem Speichern.
   */
  async _syncSteckdosen() {
    this._steckdosenZuhoerer = this._steckdosenZuhoerer || new Set();
    for (const s of STECKDOSEN) {
      const dp = Number(this.getSetting(s.settingKey)) || 0;
      if (dp <= 0) {
        if (this.hasCapability(s.capability)) {
          await this.removeCapability(s.capability).catch(() => {});
          // Sonst bekaeme die Kachel beim naechsten Anlegen keinen Namen: der Speicher
          // hielte ihn fuer schon gesetzt.
          delete this._capOptCache[s.capability];
        }
        delete this._lastGangState[s.nummer];
        continue;
      }
      if (!this.hasCapability(s.capability)) await this.addCapability(s.capability).catch(() => {});
      if (!this.hasCapability(s.capability)) continue;
      const name = String(this.getSetting(s.nameSetting) || '').trim();
      await this._setCapabilityOptionsIfChanged(s.capability, {
        title: name ? { en: name, de: name } : { en: `Outlet ${s.nummer}`, de: `Steckdose ${s.nummer}` },
      }).catch(() => {});
      if (!this._steckdosenZuhoerer.has(s.capability)) {
        this._steckdosenZuhoerer.add(s.capability);
        this.registerCapabilityListener(s.capability, async (value) => {
          const ziel = Number(this.getSetting(s.settingKey)) || 0;
          if (!(ziel > 0)) throw new Error(`Outlet ${s.nummer} is not configured on this device`);
          await this._set(ziel, Boolean(value));
        });
      }
    }
  }

  /** Ein gemeldeter Stand einer Steckdose: die Karte "Ein Schalterkanal hat sich geaendert". */
  _steckdoseGewechselt(nummer, an) {
    const vorher = this._lastGangState[nummer];
    this._lastGangState[nummer] = an;
    // Der erste Stand ueberhaupt ist ein Stand, kein Wechsel.
    if (vorher === undefined || vorher === an) return;
    this._triggerGangChanged?.trigger(this, { gang: String(nummer), state: an }, { gang: String(nummer) })
      .catch(() => {});
  }

  async _onDeleted() {
    fehler.aufraeumen(this);
    clearTimeout(this._faultAlarmTimer);
  }

  // ── Power-scale helper ───────────────────────────────────────────────────────

  /**
   * Reads one of the fixed-point scaling dropdowns. Tuya declares a "scale"
   * exponent per DP in its specification, but the local protocol only ever
   * carries the raw integer, so the divisor has to be configured. Falls back to
   * the Tuya-standard value when the setting is missing (devices paired before
   * these settings existed) or unparseable.
   */
  _getScale(key, fallback) {
    const n = parseFloat(this.getSetting(key));
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }

  /**
   * Applies a scaling divisor to a raw integer DP value, rounded to the number of
   * decimals that divisor can actually express. Without the rounding, binary
   * floating point turns raw 2301 x 0.1 into 230.10000000000002, which is what
   * then gets written to the capability and stored in Insights.
   */
  _applyScale(raw, key, fallback) {
    const scale = this._getScale(key, fallback);
    return this._roundToScale(Number(raw) * scale, scale);
  }

  /** Same, for measure_power, whose divisor can also come from auto-detection. */
  _applyPowerScale(raw) {
    const scale = this._getPowerScale();
    return this._roundToScale(Number(raw) * scale, scale);
  }

  _roundToScale(value, scale) {
    const digits = Math.round(-Math.log10(scale));
    // Only round for the powers of ten the dropdowns offer; anything else is
    // passed through untouched rather than silently losing precision.
    if (digits < 0 || digits > 6 || Math.abs(10 ** -digits - scale) > 1e-12) return value;
    return Number(value.toFixed(digits));
  }

  _getPowerScale() {
    const s = this.getSetting('power_scale');
    if (s === '1')    return 1;
    if (s === '0.1')  return 0.1;
    if (s === '0.01') return 0.01;
    // 'auto': detect from last known power value — if raw value ever exceeded 2000, scale is 0.1
    return this._detectedPowerScale || 0.1;
  }

  // ── DPS handling ─────────────────────────────────────────────────────────────

  async _handleDps(dps) {
    const settings = this.getSettings();
    let   changed  = false;

    for (const [dpStr, value] of Object.entries(dps)) {
      if (this._lastDps[dpStr] === value) continue;
      this._lastDps[dpStr] = value;
      changed = true;

      const dp    = parseInt(dpStr, 10);
      const entry = DP_PROFILE.find((e) => {
        const dpNum = settings[e.settingKey];
        return dpNum > 0 && dp === dpNum;
      });

      // Generic dp_changed trigger fires for every changed DP.
      this._triggerDpChanged
        .trigger(this, { dp: dpStr, value: String(value) })
        .catch(() => {});

      // relay_status is stored as a device setting (not a capability tile).
      if (settings.dp_relay_status > 0 && dp === settings.dp_relay_status) {
        const KNOWN = ['on', 'off', 'memory'];
        const strVal = String(value);
        if (KNOWN.includes(strVal)) {
          this.setSettings({ relay_status: strVal }).catch(() => {});
        } else {
          this._appLog(
            `relay_status: device reported unknown value "${strVal}". ` +
            `Known values are: ${KNOWN.join(', ')}. ` +
            `If your device uses a different string, please report it via the community forum.`,
            'warn',
          );
        }
        continue;
      }

      // Eine weitere Steckdose der Leiste.
      const steckdose = STECKDOSEN.find((s) => settings[s.settingKey] > 0 && dp === settings[s.settingKey]);
      if (steckdose) {
        if (this.hasCapability(steckdose.capability)) {
          const an = Boolean(value);
          await this.setCapabilityValue(steckdose.capability, an).catch(() => {});
          this._steckdoseGewechselt(steckdose.nummer, an);
        }
        continue;
      }

      if (!entry) {
        this.log(`Unknown DP ${dp}:`, value);
        continue;
      }

      // Auto-detect power scale when dp_power is received
      if (entry.settingKey === 'dp_power' && settings.power_scale === 'auto') {
        const rawNum = Number(value);
        if (rawNum > 2000) {
          this._detectedPowerScale = 0.1;
        } else if (rawNum > 0 && rawNum <= 2000 && !this._powerScaleDetected) {
          // Only lock ×1 scale on a non-zero reading; a reading of 0 (device on
          // but no load) must not permanently lock out the ×0.1 detection path.
          this._detectedPowerScale  = 1;
          this._powerScaleDetected  = true;
        }
      }

      const converted = entry.transform(value, this);

      // For measure_power: capture previous value, set new value, then fire
      // threshold-crossing triggers so the run-listener can filter by args.power.
      if (entry.settingKey === 'dp_power') {
        const prevPower = this.getCapabilityValue('measure_power') ?? 0;
        const watts     = converted;

        // Keep the latest wattage so the poll-timer energy integrator can use it.
        // Anchor _lastPowerTime on the first reading so the integrator knows when
        // to start; subsequent time-stepping is handled entirely in _onPollTick.
        this._lastPowerWatts = watts;
        if (this._lastPowerTime === null) this._lastPowerTime = Date.now();

        await this.setCapabilityValue(entry.capability, watts).catch(() => {});
        const powerTokens = { power: watts, prevPower };
        this._triggerPowerAbove.trigger(this, powerTokens, powerTokens).catch(() => {});
        this._triggerPowerBelow.trigger(this, powerTokens, powerTokens).catch(() => {});
      } else if (entry.capability === 'alarm_generic') {
        const prevAlarm = this.getCapabilityValue('alarm_generic');
        await this.setCapabilityValue('alarm_generic', converted).catch(() => {});

        if (!prevAlarm && converted) {
          // Debounce: Tuya devices can send fault = true as a reconnect artifact,
          // followed by false a few seconds later.
          // Use a 30 s window during the grace period after connect; 5 s otherwise.
          const debounceMs = this._justReconnected ? 30000 : 5000;
          clearTimeout(this._faultAlarmTimer);
          this._faultAlarmConfirmed = false;
          this._faultAlarmTimer = setTimeout(() => {
            if (this.getCapabilityValue('alarm_generic') === true) {
              this._faultAlarmConfirmed = true;
              const faultCode = typeof value === 'number' ? value : 1;
              this._triggerFaultOn.trigger(this, { fault_code: faultCode }).catch(() => {});
              fehler.fehlerBestaetigt(this, 'onoff');
            }
          }, debounceMs);
        }

        if (prevAlarm && !converted) {
          fehler.fehlerVorbei(this);
          clearTimeout(this._faultAlarmTimer);
          this._faultAlarmConfirmed = false;
        }
      } else {
        await this.setCapabilityValue(entry.capability, converted).catch(() => {});
        if (entry.settingKey === 'dp_switch') {
          this._steckdoseGewechselt(1, converted);
          fehler.schaltzustandGemeldet(this, converted);
        }
      }
    }

    // Debounced persistence — avoids hammering storage on every DPS packet.
    if (changed) {
      this._scheduleStoreSave();
      this._writeDpSnapshot();
    }
  }

  // ── Public actions ───────────────────────────────────────────────────────────

  // Public – called by the "plug_reset_energy" flow action.
  async resetEnergy() {
    this._energyAccum    = 0;
    this._lastPowerTime  = null;
    this._lastPowerWatts = 0;
    await this.setStoreValue('energyAccum', 0).catch(() => {});
    await this.setCapabilityValue('meter_power', 0).catch(() => {});
    this._appLog('Energy accumulator reset', 'info');
  }

  // Public – called by the "plug_set_countdown" flow action.
  // seconds = 0 cancels any active countdown.
  async setCountdown(seconds) {
    const dp = this.getSetting('dp_countdown');
    if (!dp || dp <= 0) throw new Error('Countdown DP not configured (set dp_countdown in device settings)');
    await this._set(dp, Math.round(seconds));
  }

  /**
   * Die Messkacheln einer Steckdose hinter einem Gateway.
   *
   * Eine gewoehnliche Steckdose behaelt sie immer - die App rechnet die kWh aus der
   * Leistung, und eine abgeschaltete Messung ist dort ein Einstellungsfehler, den man
   * sehen soll. Hinter einem Gateway ist eine Steckdose ohne Messung der Normalfall
   * (die im Holman-Hub, Issue 37), und vier leere Kacheln sagen dort nur etwas Falsches.
   * Also nur dort: ohne Datenpunkt keine Kachel, und ohne Leistung und Zaehler kein
   * Energiezaehler.
   */
  async _syncMesskacheln() {
    if (!String(this.getSetting('sub_device_cid') ?? '').trim()) {
      // Wieder eine gewoehnliche Steckdose: alle vier zurueck, falls sie fehlen.
      for (const cap of ['measure_power', 'measure_voltage', 'measure_current', 'meter_power']) {
        if (!this.hasCapability(cap)) await this.addCapability(cap).catch(() => {});
      }
      return;
    }
    await this._syncOptionalCapabilities([
      { setting: 'dp_power',   capability: 'measure_power'   },
      { setting: 'dp_voltage', capability: 'measure_voltage' },
      { setting: 'dp_current', capability: 'measure_current' },
    ]);
    const zaehler = this.getSetting('dp_power') > 0 || this.getSetting('dp_energy') > 0;
    if (!zaehler && this.hasCapability('meter_power')) {
      await this.removeCapability('meter_power').catch(() => {});
    } else if (zaehler && !this.hasCapability('meter_power')) {
      await this.addCapability('meter_power').catch(() => {});
    }
  }

  // ── Homey lifecycle ──────────────────────────────────────────────────────────

  async onSettings({ changedKeys }) {
    // sub_device_cid: welches Geraet hinter einem Gateway das hier ist. Ein anderes
    // braucht eine neue Anmeldung beim Gateway, also wie die Zugangsdaten neu verbinden.
    const connectionKeys = ['ip', 'device_id', 'local_key', 'version', 'sub_device_cid'];
    if (changedKeys.some((k) => ['dp_power', 'dp_voltage', 'dp_current', 'dp_energy', 'sub_device_cid'].includes(k))) {
      await this._syncMesskacheln();
    }
    if (changedKeys.some((k) => connectionKeys.includes(k))) {
      this.log('Connection settings changed, reconnecting');
      await this._connect();
      return; // reconnect picks up everything else
    }
    if (changedKeys.includes('polling_interval')) {
      this.log('Polling interval changed, restarting polling');
      this._startPolling();
    }
    if (changedKeys.includes('reconnect_interval')) this._startAutoReconnect();

    // A changed scaling divisor has to be applied to the value already on screen.
    // _handleDps() skips any DP whose raw value is unchanged, so without forgetting
    // the remembered value first the tile would keep the old, wrongly scaled reading
    // until the device happens to report a different raw number - on an idle plug
    // reporting a steady 230.0 V that can be a very long time.
    const SCALE_KEYS = {
      power_scale:   'dp_power',
      voltage_scale: 'dp_voltage',
      current_scale: 'dp_current',
      kwh_scale:  'dp_energy',
    };
    const changedScales = changedKeys.filter((k) => SCALE_KEYS[k]);
    if (changedScales.length > 0) {
      for (const key of changedScales) {
        const dp = this.getSetting(SCALE_KEYS[key]);
        if (dp > 0) delete this._lastDps[String(dp)];
      }
      // 'auto' power detection must start over rather than keep a scale it locked
      // in from the previous setting.
      if (changedScales.includes('power_scale')) {
        this._powerScaleDetected = false;
        this._detectedPowerScale = 0.1;
      }
      this.refreshDps().catch(() => {});
    }

    if (changedKeys.some((k) => STECKDOSEN.some((s) => s.settingKey === k || s.nameSetting === k))) {
      await this._syncSteckdosen();
    }

    if (changedKeys.some((k) => ['dp_fault', 'dp_power_factor'].includes(k))) {
      await this._syncOptionalCapabilities([
        { setting: 'dp_fault',        capability: 'alarm_generic' },
        { setting: 'dp_power_factor', capability: 'power_factor'  },
      ]);
    }
    // User changed the Turn On Behavior dropdown → send command to device immediately.
    if (changedKeys.includes('relay_status')) {
      const dp = this.getSetting('dp_relay_status');
      if (dp > 0) {
        await this._set(dp, this.getSetting('relay_status'))
          .catch((err) => this._appLog(`relay_status set failed: ${err.message}`, 'warn'));
      } else {
        this._appLog('Turn On Behavior changed but dp_relay_status = 0 — no command sent. Set the DP number first.', 'warn');
      }
    }
  }
}

module.exports = SmartPlugDevice;
