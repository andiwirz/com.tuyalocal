'use strict';

const BaseTuyaDevice = require('../../lib/BaseTuyaDevice');
const fehler         = require('../../lib/fehlerMeldung');
const { rohZuId, idZuRoh } = require('../../lib/utils.js');

const DEBOUNCE_MS = 300;

// Welche Auswahl-Faehigkeit ihre erlaubten Werte aus welcher Einstellung bezieht.
// Diese drei duerfen eine Zuordnung tragen ("cool=1"), weil hier uebersetzt wird:
// beim Lesen zurueck auf den Namen, beim Senden auf den Wert des Geraets.
const ENUM_QUELLE = {
  ac_mode:       'mode_values',
  ac_fan_speed:  'fan_speed_values',
  ac_swing:      'swing_values',
  ac_sleep_mode: 'sleep_mode_values',
};

// ─────────────────────────────────────────────────────────────────────────────
// DP profile — entries whose transforms are straightforward scalars.
// target_temperature, measure_temperature, and alarm_generic (fault) are handled
// separately in _handleDps because they need context (temp_divisor / debounce).
// ─────────────────────────────────────────────────────────────────────────────
const DP_PROFILE = [
  { settingKey: 'dp_onoff',           capability: 'onoff',           transform: (v) => Boolean(v),  settable: true               },
  { settingKey: 'dp_mode',            capability: 'ac_mode',         transform: (v) => String(v),   settable: true               },
  { settingKey: 'dp_fan_speed',       capability: 'ac_fan_speed',    transform: (v) => String(v),   settable: true               },
  { settingKey: 'dp_swing',           capability: 'ac_swing',        transform: (v) => String(v),   settable: true               },
  { settingKey: 'dp_swing_h',         capability: 'ac_swing_h',      transform: (v) => Boolean(v),  settable: true               },
  { settingKey: 'dp_anion',           capability: 'anion',           transform: (v) => Boolean(v),  settable: true               },
  { settingKey: 'dp_sleep',           capability: 'ac_sleep',        transform: (v) => Boolean(v),  settable: true               },
  { settingKey: 'dp_eco',             capability: 'ac_eco',          transform: (v) => Boolean(v),  settable: true               },
  { settingKey: 'dp_child_lock',      capability: 'child_lock',      transform: (v) => Boolean(v),  settable: true               },
  // Aus Jeppe Ladefogeds Tabelle: die Ziffernanzeige am Innengeraet und der
  // Quittungston. Zwei Schalter, die niemand vermisst, bis er nachts daneben liegt.
  { settingKey: 'dp_light',           capability: 'indicator_light', transform: (v) => Boolean(v),  settable: true               },
  { settingKey: 'dp_beep',            capability: 'buzzer',          transform: (v) => Boolean(v),  settable: true               },
  // Und der Schlafmodus, der bei ihm kein Schalter ist, sondern drei Stufen hat.
  // ac_sleep bleibt daneben bestehen: eine Faehigkeit kann ihren Typ nicht je Geraet
  // wechseln, und Geraete mit einem blossen Schalter gibt es weiterhin.
  { settingKey: 'dp_sleep_mode',      capability: 'ac_sleep_mode',   transform: (v) => String(v),   settable: true               },
  { settingKey: 'dp_countdown_left',  capability: 'countdown_left',  transform: (v) => Number(v),   settable: false              },
  { settingKey: 'dp_countdown_timer', capability: 'countdown_timer', transform: (v) => String(v),   settable: true               },
];

const OPTIONAL_CAPABILITIES = [
  { setting: 'dp_swing',           capability: 'ac_swing'        },
  { setting: 'dp_swing_h',         capability: 'ac_swing_h'      },
  { setting: 'dp_anion',           capability: 'anion'           },
  { setting: 'dp_sleep',           capability: 'ac_sleep'        },
  { setting: 'dp_sleep_mode',      capability: 'ac_sleep_mode'   },
  { setting: 'dp_light',           capability: 'indicator_light' },
  { setting: 'dp_beep',            capability: 'buzzer'          },
  { setting: 'dp_eco',             capability: 'ac_eco'          },
  { setting: 'dp_child_lock',      capability: 'child_lock'      },
  { setting: 'dp_fault',           capability: 'alarm_generic'   },
  { setting: 'dp_countdown_timer', capability: 'countdown_timer' },
  { setting: 'dp_countdown_left',  capability: 'countdown_left'  },
];

class AirConditionerDevice extends BaseTuyaDevice {
  async onInit() {
    this.log('Device initialized:', this.getName());

    await this._baseInit();

    // Driver-specific state
    this._connectedAt         = null;
    this._faultAlarmTimer     = null;
    this._faultAlarmConfirmed = false;
    this._lazyDpDetected      = false; // true once optional DPs have been auto-discovered

    // One-time migration: ac_swing changed from boolean to enum
    if (this.hasCapability('ac_swing')) {
      const swingOpts = this.getCapabilityOptions('ac_swing');
      if (!swingOpts || !swingOpts.values) {
        await this.removeCapability('ac_swing').catch(() => {});
      }
    }

    await this._migrateCapabilities([]);
    await this._syncOptionalCapabilities(OPTIONAL_CAPABILITIES);
    await this._syncEnumOptions('ac_mode',      this.getSetting('mode_values'),      { zuordnung: true });
    await this._syncEnumOptions('ac_fan_speed', this.getSetting('fan_speed_values'), { zuordnung: true });
    await this._syncEnumOptions('ac_swing',     this.getSetting('swing_values'),     { zuordnung: true });
    await this._syncEnumOptions('ac_sleep_mode', this.getSetting('sleep_mode_values'), { zuordnung: true });
    await this._syncTempCapabilityOptions();

    // ── Flow trigger cards ────────────────────────────────────────────────────
    this._triggerDeviceConnected    = this.homey.flow.getDeviceTriggerCard('ac_device_connected');
    this._triggerDeviceDisconnected = this.homey.flow.getDeviceTriggerCard('ac_device_disconnected');
    this._triggerDpChanged          = this.homey.flow.getDeviceTriggerCard('ac_dp_changed');
    this._triggerFaultOn            = this.homey.flow.getDeviceTriggerCard('ac_fault_alarm_on');
    this._triggerModeChanged        = this.homey.flow.getDeviceTriggerCard('ac_mode_changed');

    // Ohne diese Zuordnung schreibt _applyCapability nur den Wert; mit ihr
    // meldet es zusaetzlich einen echten Wechsel an die Flow-Karte.
    this._registerChangeTriggers({
      child_lock: 'ac_child_lock_changed',
    });

    // Registered through a helper so that a capability switched on later — by
    // pointing its DP setting at a number — becomes controllable at once. Without
    // that, the tile appears and taps do nothing until the app is restarted.
    this._registeredCaps       = new Set();
    this._debounceTimers       = new Map();
    this._registerListeners();

    await this._connect();
  }

  /**
   * Idempotent: safe to call again after _syncOptionalCapabilities has added
   * capabilities, and skips the ones already wired. Homey rejects registering the
   * same capability twice, so the guard is not merely an optimisation.
   */
  _registerListeners() {
    const register = (capability, listener) => {
      if (!this.hasCapability(capability)) return;
      if (this._registeredCaps.has(capability)) return;
      this._registeredCaps.add(capability);
      this.registerCapabilityListener(capability, listener);
    };
    // Per-capability timers live in a Map rather than closures: the helper can run
    // more than once, and a fresh closure per call would leak the pending timer of
    // the previous registration.
    const debounced = (key, fn) => (value) => {
      clearTimeout(this._debounceTimers.get(key));
      return this._entprellVersprechen(key, (resolve) => {
        this._debounceTimers.set(key, setTimeout(() => {
          Promise.resolve(fn(value)).then(resolve).catch(resolve);
        }, DEBOUNCE_MS));
      });
    };

    for (const entry of DP_PROFILE) {
      if (!entry.settable) continue;
      const send = (value) => {
        // Traegt die Werteliste eine Zuordnung, geht der Wert des Geraets hinaus und
        // nicht der Name, den Homey anzeigt. Ohne Zuordnung faellt idZuRoh auf den
        // Wert selbst zurueck, und es bleibt genau beim Bisherigen.
        const quelle = ENUM_QUELLE[entry.capability];
        const dp = this.getSetting(entry.settingKey);
        let roh = quelle ? idZuRoh(this.getSetting(quelle), value) : value;
        // Ein Schalter-DP bekommt einen Schalterwert. "on" als Text an einen DP, der
        // true/false fuehrt, lehnt das Geraet ab - beim Swing gibt es beides.
        if (quelle && this._istSchalterDp(dp)) {
          roh = !['off', 'false', '0', ''].includes(String(roh).toLowerCase());
        }
        return this._set(dp, roh);
      };
      register(entry.capability, entry.debounce
        ? debounced(entry.capability, send)
        : async (value) => { await send(value); });
    }

    // target_temperature — apply temp_divisor when sending
    register('target_temperature', debounced('target_temperature', async (value) => {
      const dp      = this.getSetting('dp_target_temp');
      const divisor = this.getSetting('temp_divisor') || 1;
      if (dp > 0) await this._set(dp, Math.round(value * divisor)).catch(() => {});
    }));
  }

  // ── Hook overrides ───────────────────────────────────────────────────────────

  /** Reset fault state on (re)connect. */
  _onConnected() {
    this._connectedAt     = Date.now();
    this._lazyDpDetected  = false; // allow optional-DP discovery on fresh data
    // Clear any pending fault timer from the previous connection cycle.
    clearTimeout(this._faultAlarmTimer);
    this._faultAlarmTimer     = null;
    this._faultAlarmConfirmed = false;
  }

  async _onDeleted() {
    fehler.aufraeumen(this);
    clearTimeout(this._faultAlarmTimer);
    for (const t of this._debounceTimers.values()) clearTimeout(t);
  }

  // ── DPS handling ──────────────────────────────────────────────────────────

  async _handleDps(dps) {
    const settings = this.getSettings();
    const divisor  = settings.temp_divisor || 1;
    // Manche Geraete skalieren Ziel und gemessene Temperatur verschieden (gemeldet:
    // Ziel 220 fuer 22,0 Grad, gemessen 22). 0 = derselbe Teiler wie das Ziel.
    const divisorIst = settings.current_temp_divisor || divisor;
    let   changed  = false;

    // ── Lazy optional-DP discovery ───────────────────────────────────────────
    // If pairing happened in a mode where some DPs (e.g. sleep DP 103) are not
    // reported by the device, they won't be auto-configured.  When those DPs
    // appear later (e.g. user switches to Cooling mode), we detect them here.
    // Runs once per connection; _lazyDpDetected is reset on each reconnect.
    if (!this._lazyDpDetected) {
      this._lazyDpDetected = true;
      await this._autoDiscoverOptionalDps(dps, settings);
    }

    for (const [dpStr, value] of Object.entries(dps)) {
      if (typeof value === 'boolean') {
        if (!this._schalterDps) this._schalterDps = new Set();
        this._schalterDps.add(dpStr);
      }
      if (this._lastDps[dpStr] === value) continue;
      this._lastDps[dpStr] = value;
      changed = true;

      const dp = parseInt(dpStr, 10);

      // Generic dp_changed trigger
      this._triggerDpChanged
        .trigger(this, { dp: dpStr, value: String(value) })
        .catch(() => {});

      // ── Target temperature ──────────────────────────────────────────────────
      if (settings.dp_target_temp > 0 && dp === settings.dp_target_temp) {
        await this.setCapabilityValue('target_temperature', Number(value) / divisor).catch(() => {});
        continue;
      }

      // ── Current (measured) temperature ─────────────────────────────────────
      if (settings.dp_current_temp > 0 && dp === settings.dp_current_temp) {
        if (this.hasCapability('measure_temperature')) {
          await this.setCapabilityValue('measure_temperature', Number(value) / divisorIst).catch(() => {});
        }
        continue;
      }

      // ── Fault alarm (debounced against reconnect artifacts) ─────────────────
      if (settings.dp_fault > 0 && dp === settings.dp_fault) {
        const isActive    = value !== 0 && value !== false;
        const faultCode   = typeof value === 'number' ? value : (isActive ? 1 : 0);
        const prevActive  = this.getCapabilityValue('alarm_generic');
        await this.setCapabilityValue('alarm_generic', isActive).catch(() => {});

        if (!prevActive && isActive) {
          const GRACE_MS   = (this.getSetting('alarm_grace_seconds') ?? 30) * 1000;
          const elapsed    = this._connectedAt ? Date.now() - this._connectedAt : GRACE_MS;
          const debounceMs = elapsed < GRACE_MS ? GRACE_MS - elapsed + 5_000 : 5_000;

          clearTimeout(this._faultAlarmTimer);
          this._faultAlarmConfirmed = false;
          this._faultAlarmTimer     = setTimeout(() => {
            if (this.getCapabilityValue('alarm_generic') === true) {
              this._faultAlarmConfirmed = true;
              this._triggerFaultOn.trigger(this, { fault_code: faultCode }).catch(() => {});
              fehler.fehlerBestaetigt(this, 'onoff');
            }
          }, debounceMs);
        }

        if (prevActive && !isActive) {
          fehler.fehlerVorbei(this);
          clearTimeout(this._faultAlarmTimer);
          this._faultAlarmConfirmed = false;
        }
        continue;
      }

      // ── All other DPs — matched via DP_PROFILE ─────────────────────────────
      const entry = DP_PROFILE.find((e) => {
        const dpNum = settings[e.settingKey];
        return dpNum > 0 && dp === dpNum;
      });

      if (!entry) {
        this.log(`Unknown DP ${dp}:`, value);
        continue;
      }

      // Und zurueck: schickt das Geraet "0", zeigt Homey "auto" — sofern die
      // Werteliste das so sagt. Sagt sie nichts, bleibt der Wert, wie er kam.
      const quelle = ENUM_QUELLE[entry.capability];
      const converted = quelle
        ? this._enumAusGeraet(this.getSetting(quelle), value, entry)
        : entry.transform(value);

      // Capture prev value before updating so the trigger token contains both old and new mode.
      if (entry.capability === 'ac_mode') {
        const prevMode = this.getCapabilityValue('ac_mode');
        await this.setCapabilityValue('ac_mode', converted).catch(() => {});
        if (prevMode !== null && prevMode !== converted) {
          this._triggerModeChanged
            .trigger(this, { mode: converted, prev_mode: prevMode })
            .catch(() => {});
        }
        continue;
      }

      await this._applyCapability(entry.capability, converted);
      if (entry.capability === 'onoff') fehler.schaltzustandGemeldet(this, converted);
    }

    // Debounced persistence — avoids hammering storage on every DPS packet.
    if (changed) {
      this._scheduleStoreSave();
      this._writeDpSnapshot();
    }
  }

  /**
   * Die gemessene Temperatur haengt an zwei Teilern: am eigenen und, solange der auf 0
   * steht, am gemeinsamen. getScaleMaps() kennt fuer jeden DP nur einen - also hier der
   * zweite, damit ein geaenderter Temperaturteiler auch sie sofort neu rechnet.
   */
  _umrechnungen() {
    const paare = super._umrechnungen();
    if (!paare.some(([dpKey, skala]) => dpKey === 'dp_current_temp' && skala === 'temp_divisor')) {
      paare.push(['dp_current_temp', 'temp_divisor']);
    }
    return paare;
  }

  // ── Homey lifecycle ───────────────────────────────────────────────────────

  async onSettings({ changedKeys }) {
    const connectionKeys = ['ip', 'device_id', 'local_key', 'version'];
    if (changedKeys.some((k) => connectionKeys.includes(k))) {
      this.log('Connection settings changed, reconnecting');
      await this._connect();
      return;
    }
    if (changedKeys.includes('polling_interval')) {
      this.log('Polling interval changed, restarting polling');
      this._startPolling();
    }
    if (changedKeys.includes('reconnect_interval')) this._startAutoReconnect();
    if (this._touchesOptional(changedKeys, OPTIONAL_CAPABILITIES)) {
      await this._syncOptionalCapabilities(OPTIONAL_CAPABILITIES);
      this._registerListeners(); // newly added capabilities need listeners immediately
    }
    if (changedKeys.some((k) => ['mode_values', 'fan_speed_values', 'swing_values', 'sleep_mode_values'].includes(k))) {
      await this._syncEnumOptions('ac_mode',      this.getSetting('mode_values'),      { zuordnung: true });
      await this._syncEnumOptions('ac_fan_speed', this.getSetting('fan_speed_values'), { zuordnung: true });
      await this._syncEnumOptions('ac_swing',     this.getSetting('swing_values'),     { zuordnung: true });
    await this._syncEnumOptions('ac_sleep_mode', this.getSetting('sleep_mode_values'), { zuordnung: true });
    }
    if (changedKeys.some((k) => ['temp_step', 'temp_min', 'temp_max'].includes(k))) {
      await this._syncTempCapabilityOptions();
    }
  }

  // ── Lazy optional-DP discovery ─────────────────────────────────────────────
  // Called once per connection with the first data packet.  Updates settings and
  // syncs capabilities for any well-known DP that the device now reports but
  // was not detected at pairing time (e.g. sleep DP 103 missing in Fan mode).
  async _autoDiscoverOptionalDps(dps, settings) {
    const updates = {};

    // DP 103 → sleep mode (boolean)
    if (settings.dp_sleep === 0 && typeof dps['103'] === 'boolean') {
      updates.dp_sleep = 103;
    }
    // DP 11 → anion / ioniser (boolean — only if not already used as countdown_left)
    if (settings.dp_anion === 0 && settings.dp_countdown_left !== 11
        && typeof dps['11'] === 'boolean') {
      updates.dp_anion = 11;
    }
    // DP 110 → horizontal swing (boolean)
    if (settings.dp_swing_h === 0 && typeof dps['110'] === 'boolean') {
      updates.dp_swing_h = 110;
    }

    if (Object.keys(updates).length > 0) {
      this._appLog(
        `Auto-discovered optional DPs: ${JSON.stringify(updates)}`,
        'info',
      );
      await this.setSettings(updates).catch(() => {});
      await this._syncOptionalCapabilities(OPTIONAL_CAPABILITIES);
      // Die neuen Kacheln brauchen ihren Listener sofort - ohne ihn endete jedes
      // Antippen in Homeys Fehler, bis die App neu startete.
      this._registerListeners();
    }
  }

  /** Meldet dieser DP true/false? Aus dem, was er gemeldet hat. */
  _istSchalterDp(dp) {
    const s = String(dp);
    return Boolean(this._schalterDps?.has(s)) || typeof this._lastDps?.[s] === 'boolean';
  }

  /**
   * Was das Geraet meldet -> Eintrag der Auswahl. Ein Schalter-DP unter einer Auswahl
   * - beim Swing haeufig - kam als "true"/"false" an, und beides steht in keiner Liste:
   * die Kachel blieb leer. Er wird zu on/off, sofern die Werteliste ihn nicht selbst
   * zuordnet ("on=true,off=false").
   */
  _enumAusGeraet(csv, value, entry) {
    const id = rohZuId(csv, entry.transform(value));
    if (typeof value === 'boolean' && (id === 'true' || id === 'false')) return value ? 'on' : 'off';
    return id;
  }

  async _syncTempCapabilityOptions() {
    const step = this.getSetting('temp_step') ?? 1;
    const min  = this.getSetting('temp_min')  ?? 16;
    const max  = this.getSetting('temp_max')  ?? 30;
    await this._setCapabilityOptionsIfChanged('target_temperature', { step, min, max }).catch(() => {});
  }
}

module.exports = AirConditionerDevice;
