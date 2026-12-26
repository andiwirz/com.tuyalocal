'use strict';

const BaseTuyaDevice = require('../../lib/BaseTuyaDevice');
const fehler         = require('../../lib/fehlerMeldung');

const DEBOUNCE_MS = 300;

// target_temperature, measure_temperature and alarm_generic (fault) are
// handled manually in _handleDps so that temp_divisor is applied correctly.

// "Heizt gerade": die Geraete nennen das verschieden. Gemeldet: "heating"/"no_heating"
// und, an einem Fuave Bergen 2500, "working"/"standby" (work_state, DP 11). Bis 1.0.290
// galt nur "heating", und die Kachel blieb dort immer aus - samt den Triggern.
const AKTIV_WERTE = new Set(['heating', 'working']);
function heiztGerade(v) {
  if (v === true || v === 1) return true;
  return AKTIV_WERTE.has(String(v).toLowerCase());
}

const DP_PROFILE = [
  { settingKey: 'dp_onoff',           capability: 'onoff',           transform: (v) => Boolean(v),  settable: true  },
  { settingKey: 'dp_mode',            capability: 'mode',            transform: (v) => String(v),   settable: true  },
  { settingKey: 'dp_level',           capability: 'heat_level',      transform: (v) => String(v),   settable: true  },
  { settingKey: 'dp_oscillate',       capability: 'oscillate',       transform: (v) => Boolean(v),  settable: true  },
  { settingKey: 'dp_child_lock',      capability: 'child_lock',      transform: (v) => Boolean(v),  settable: true  },
  { settingKey: 'dp_countdown_timer', capability: 'countdown_timer', transform: (v) => String(v),   settable: true  },
  { settingKey: 'dp_countdown_left',  capability: 'countdown_left',  transform: (v) => Number(v),   settable: false },
  // Work state: "heating" / "working" = true, anything else (e.g. "no_heating", "standby") = false
  { settingKey: 'dp_work_state',      capability: 'heater_active',   transform: heiztGerade, settable: false },
];

// Welche Enum-Capability ihre erlaubten Werte aus welcher Einstellung bezieht.
// Gebraucht, um eine Liste zu korrigieren, der das Geraet widerspricht.
const ENUM_VALUE_SETTINGS = {
  heat_level: 'level_values',
  mode:       'mode_values',
};

// Diese Reihenfolge ist die Reihenfolge der Kacheln: das Manifest fuehrt nur onoff
// und die Zieltemperatur, alles andere wird hier angehaengt.
//
// Gemessene Temperatur und "heizt gerade" stehen darum vorn, gleich hinter dem Ziel.
// Das ist, wonach man bei einer Heizung schaut; vorher stand die gemessene
// Temperatur als zehnte von elf Kacheln, hinter dem Alarm.
const OPTIONAL_CAPABILITIES = [
  { setting: 'dp_current_temp',    capability: 'measure_temperature' },
  { setting: 'dp_work_state',      capability: 'heater_active'   },
  { setting: 'dp_mode',            capability: 'mode'            },
  { setting: 'dp_level',           capability: 'heat_level'      },
  { setting: 'dp_oscillate',       capability: 'oscillate'       },
  { setting: 'dp_child_lock',      capability: 'child_lock'      },
  { setting: 'dp_countdown_timer', capability: 'countdown_timer' },
  { setting: 'dp_countdown_left',  capability: 'countdown_left'  },
  { setting: 'dp_fault',           capability: 'alarm_generic'   },
];

class HeaterDevice extends BaseTuyaDevice {
  async onInit() {
    this.log('Device initialized:', this.getName());

    await this._baseInit();

    this._connectedAt         = null;
    this._faultAlarmTimer     = null;
    this._faultAlarmConfirmed = false;

    await this._migrateCapabilities([]);
    await this._syncOptionalCapabilities(OPTIONAL_CAPABILITIES);
    await this._syncEnumOptions('mode', this.getSetting('mode_values'));
    await this._syncEnumOptions('heat_level', this.getSetting('level_values'));
    await this._syncTempCapabilityOptions();

    // ── Flow trigger cards ───────────────────────────────────────────────────
    this._triggerDeviceConnected    = this.homey.flow.getDeviceTriggerCard('heater_device_connected');
    this._triggerDeviceDisconnected = this.homey.flow.getDeviceTriggerCard('heater_device_disconnected');
    this._triggerDpChanged          = this.homey.flow.getDeviceTriggerCard('heater_dp_changed');
    this._triggerFaultOn            = this.homey.flow.getDeviceTriggerCard('heater_fault_alarm_on');
    this._triggerStartedHeating     = this.homey.flow.getDeviceTriggerCard('heater_started_heating');
    this._triggerStoppedHeating     = this.homey.flow.getDeviceTriggerCard('heater_stopped_heating');

    // Ohne diese Zuordnung schreibt _applyCapability nur den Wert; mit ihr
    // meldet es zusaetzlich einen echten Wechsel an die Flow-Karte.
    this._registerChangeTriggers({
      child_lock: 'heater_child_lock_changed',
      oscillate: 'heater_oscillate_changed',
    });

    // Registered through a helper so that a capability switched on later — by
    // pointing its DP setting at a number — becomes controllable at once. Without
    // that, the tile appears and taps do nothing until the app is restarted.
    this._registeredCaps = new Set();
    this._debounceTimers = new Map();
    this._registerListeners();

    await this._connect();
  }

  /** Idempotent: skips capabilities already wired, which Homey would reject. */
  _registerListeners() {
    const register = (capability, listener) => {
      if (!this.hasCapability(capability)) return;
      if (this._registeredCaps.has(capability)) return;
      this._registeredCaps.add(capability);
      this.registerCapabilityListener(capability, listener);
    };

    for (const entry of DP_PROFILE) {
      if (!entry.settable) continue;
      register(entry.capability, async (value) => {
        await this._set(this.getSetting(entry.settingKey), value);
      });
    }

    // target_temperature — apply temp_divisor when sending. The timer lives on the
    // instance, not in a closure: this helper can run again, and a per-call closure
    // would orphan the pending timer of the previous registration.
    register('target_temperature', (value) => {
      clearTimeout(this._debounceTimers.get('target_temperature'));
      return this._entprellVersprechen('target_temperature', (resolve) => {
        this._debounceTimers.set('target_temperature', setTimeout(async () => {
          const dp      = this.getSetting('dp_target_temp');
          const divisor = this.getSetting('temp_divisor') || 1;
          if (dp > 0) {
            await this._set(dp, Math.round(value * divisor)).catch(() => {});
          }
          resolve();
        }, DEBOUNCE_MS));
      });
    });
  }

  // ── Hook overrides ───────────────────────────────────────────────────────────

  _onConnected() {
    this._connectedAt         = Date.now();
    clearTimeout(this._faultAlarmTimer);
    this._faultAlarmTimer     = null;
    this._faultAlarmConfirmed = false;
  }

  async _onDeleted() {
    fehler.aufraeumen(this);
    clearTimeout(this._faultAlarmTimer);
    for (const t of this._debounceTimers.values()) clearTimeout(t);
  }

  // ── DPS handling ─────────────────────────────────────────────────────────────

  async _handleDps(dps) {
    const settings = this.getSettings();
    const divisor  = settings.temp_divisor || 1;
    let   changed  = false;

    for (const [dpStr, value] of Object.entries(dps)) {
      if (this._lastDps[dpStr] === value) continue;
      this._lastDps[dpStr] = value;
      changed = true;

      const dp = parseInt(dpStr, 10);

      this._triggerDpChanged
        .trigger(this, { dp: dpStr, value: String(value) })
        .catch(() => {});

      // ── Target temperature ─────────────────────────────────────────────────
      if (settings.dp_target_temp > 0 && dp === settings.dp_target_temp) {
        await this.setCapabilityValue('target_temperature', Number(value) / divisor).catch(() => {});
        continue;
      }

      // ── Current (measured) temperature ────────────────────────────────────
      if (settings.dp_current_temp > 0 && dp === settings.dp_current_temp) {
        if (this.hasCapability('measure_temperature')) {
          await this.setCapabilityValue('measure_temperature', Number(value) / divisor).catch(() => {});
        }
        continue;
      }

      // ── Fault alarm ────────────────────────────────────────────────────────
      if (settings.dp_fault > 0 && dp === settings.dp_fault) {
        const isActive   = value !== 0 && value !== false;
        const faultCode  = typeof value === 'number' ? value : (isActive ? 1 : 0);
        const prevActive = this.getCapabilityValue('alarm_generic');
        await this.setCapabilityValue('alarm_generic', isActive).catch(() => {});

        if (!prevActive && isActive) {
          const GRACE_MS   = (this.getSetting('alarm_grace_seconds') ?? 30) * 1000;
          const elapsed    = this._connectedAt ? Date.now() - this._connectedAt : GRACE_MS;
          const debounceMs = elapsed < GRACE_MS ? GRACE_MS - elapsed + 5_000 : 5_000;
          clearTimeout(this._faultAlarmTimer);
          this._faultAlarmConfirmed = false;
          this._faultAlarmTimer = setTimeout(() => {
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

      // ── Raumtemperatur-Kalibrierung: nur gesendet, keine Kachel. Sonst stuende
      // jede Meldung als "Unknown DP" im Protokoll.
      if (settings.dp_room_temp_calibration > 0 && dp === settings.dp_room_temp_calibration) {
        continue;
      }

      // ── All other DPs ──────────────────────────────────────────────────────
      const entry = DP_PROFILE.find((e) => {
        const dpNum = settings[e.settingKey];
        return dpNum > 0 && dp === dpNum;
      });

      if (!entry) {
        this.log(`Unknown DP ${dp}:`, value);
        continue;
      }

      const converted = entry.transform(value);

      // Bevor der Wert gesetzt wird: Meldet das Geraet ein Token, das nicht in der
      // Begleitliste steht, ist die Liste falsch - und Befehle mit einem Wert
      // daraus verpuffen kommentarlos. Siehe _reconcileEnumToken.
      const valuesKey = ENUM_VALUE_SETTINGS[entry.capability];
      if (valuesKey) await this._reconcileEnumToken(entry.capability, valuesKey, converted);

      // Fire started/stopped heating triggers on state change
      if (entry.capability === 'heater_active') {
        const prev = this.getCapabilityValue('heater_active');
        await this.setCapabilityValue('heater_active', converted).catch(() => {});
        if (prev !== converted) {
          if (converted) {
            this._triggerStartedHeating.trigger(this).catch(() => {});
            this.log('Heater started heating');
          } else {
            this._triggerStoppedHeating.trigger(this).catch(() => {});
            this.log('Heater stopped heating');
          }
        }
        continue;
      }

      await this._applyCapability(entry.capability, converted);
      if (entry.capability === 'onoff') fehler.schaltzustandGemeldet(this, converted);
    }

    if (changed) {
      this._scheduleStoreSave();
      this._writeDpSnapshot();
    }
  }

  // ── Homey lifecycle ──────────────────────────────────────────────────────────

  /**
   * Teilt dem Geraet mit, welche Temperatur im Raum tatsaechlich herrscht.
   *
   * Gemeldet von Danny Daniels (LSC Glass Panel Heater): kein Versatz wie -3...+3,
   * sondern der wahre Wert. Die Tuya-App fragt "Confirm to change the room
   * temperature?", DP 106 ging von 22 auf 25, und die gemessene Temperatur auf DP 3
   * sprang von 21 auf 25 - das Geraet rechnet die Korrektur selbst. Darum eine
   * Flow-Aktion und keine Einstellung: der Wert gilt im Moment des Kalibrierens.
   *
   * Wirft, wenn der DP fehlt: ein Flow, der Erfolg meldet und nichts tut, faellt
   * erst viel zu spaet auf.
   */
  async kalibriereRaumtemperatur(temperatur) {
    const dp = Number(this.getSetting('dp_room_temp_calibration'));
    if (!(dp > 0)) {
      throw new Error(this.homey.__('errors.dpNotConfigured', { setting: 'dp_room_temp_calibration' }));
    }
    const divisor = this.getSetting('temp_divisor') || 1;
    const roh = Math.round(Number(temperatur) * divisor);
    this.log(`Room temperature calibrated to ${temperatur} °C (DP ${dp} = ${roh})`);
    return this._set(dp, roh);
  }

  async onSettings({ changedKeys }) {
    const connectionKeys = ['ip', 'device_id', 'local_key', 'version'];
    if (changedKeys.some((k) => connectionKeys.includes(k))) {
      await this._connect();
      return;
    }
    if (changedKeys.includes('polling_interval')) {
      this._startPolling();
    }
    if (changedKeys.includes('reconnect_interval')) this._startAutoReconnect();
    if (this._touchesOptional(changedKeys, OPTIONAL_CAPABILITIES)) {
      await this._syncOptionalCapabilities(OPTIONAL_CAPABILITIES);
      this._registerListeners(); // newly added capabilities need listeners immediately
    }
    if (changedKeys.includes('mode_values')) {
      await this._syncEnumOptions('mode', this.getSetting('mode_values'));
    }
    if (changedKeys.includes('level_values')) {
      await this._syncEnumOptions('heat_level', this.getSetting('level_values'));
    }
    if (changedKeys.some((k) => ['temp_step', 'temp_min', 'temp_max'].includes(k))) {
      await this._syncTempCapabilityOptions();
    }
  }

  async _syncTempCapabilityOptions() {
    const step = this.getSetting('temp_step') ?? 1;
    const min  = this.getSetting('temp_min')  ?? 5;
    const max  = this.getSetting('temp_max')  ?? 35;
    await this._setCapabilityOptionsIfChanged('target_temperature', { step, min, max }).catch(() => {});
  }
}

module.exports = HeaterDevice;
// Fuer Tests - Homey liest nur den Export selbst.
module.exports.heiztGerade = heiztGerade;
