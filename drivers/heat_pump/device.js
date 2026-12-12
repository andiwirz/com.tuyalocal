'use strict';

const BaseTuyaDevice = require('../../lib/BaseTuyaDevice');
const fehler         = require('../../lib/fehlerMeldung');
const { capitalize }  = require('../../lib/utils');
const tageszaehler   = require('../../lib/tageszaehler');

// ── Universal pool / air-water heat pump driver ───────────────────────────────
//
// Supports all major Tuya pool-heat-pump DP layouts found in tuya-local:
//
// Standard pool HPs (Brustec / BWT / CBC / Madimack / Mountfield / Varpoolfaye / Waterco):
//   DP 1    bool   on/off
//   DP 2    int    target_temperature  (°C or °F)
//   DP 3    int    current_temperature
//   DP 4/5  str    mode / preset
//   DP 9/13/15/21  bitfield  fault
//
// Phalén Calidi XP / Fairland InverterPlus (user device):
//   DP 1    bool   on/off
//   DP 102  int    current_temperature
//   DP 103  bool   temp unit (true=°C, false=°F)
//   DP 104  int    power_level 0–100 %
//   DP 105  str    mode (warm / cool / smart)
//   DP 106  int    target_temperature (12–45 °C)
//   DP 115/116 bitfield  fault
//   DP 117  bool   preset (false=sleep, true=boost)
//
// Waterco Electroheat ECO-VS (DPs in 100-range):
//   DP 101  bool   on/off
//   DP 104  int    target_temperature
//   DP 107  bitfield  fault
//   DP 109  int    power_level
//
// Apricus / Powerworld water heat pumps:
//   DP 1    bool   operation_mode (off / heat_pump)
//   DP 2    int    target_temperature
//   DP 3    int    current_temperature
//   DP 4    str    work_mode / preset
//
// Arcelik / Axen combo (DHW + space heating):
//   DP 1    bool   on/off
//   DP 103–106  int  temperatures (×10 → temp_divisor = 10)
//   DP 109  str    mode (cool/heat/auto/hot_water/…)
//
// ── DP_PROFILE ────────────────────────────────────────────────────────────────
//
// Each entry has a `type` field used in _handleDps:
//   'switch'   → onoff (bool)
//   'temp'     → target_temperature (int, applies temp_divisor)
//   'temp_ro'  → measure_temperature (int, applies temp_divisor, read-only)
//   'mode'     → heat_pump_mode (str or combined bool+mode)
//   'preset'   → heat_pump_preset (bool or str)
//   'alarm'    → alarm_generic (bitfield / bool: non-zero = fault)
//   'number'   → power_level (int)

const DP_PROFILE = [
  { settingKey: 'dp_onoff',        capability: 'onoff',              type: 'switch',  settable: true  },
  { settingKey: 'dp_target_temp',  capability: 'target_temperature', type: 'temp',    settable: true  },
  { settingKey: 'dp_current_temp', capability: 'measure_temperature',type: 'temp_ro', settable: false },
  { settingKey: 'dp_mode',         capability: 'heat_pump_mode',     type: 'mode',    settable: true  },
  { settingKey: 'dp_preset',       capability: 'heat_pump_preset',   type: 'preset',  settable: true  },
  { settingKey: 'dp_fault',        capability: 'alarm_generic',      type: 'alarm',   settable: false },
  { settingKey: 'dp_power_level',  capability: 'power_level',        type: 'number',  settable: false },
  { settingKey: 'dp_silent',       capability: 'heat_pump_silent',   type: 'silent',  settable: true  },
];

// Welche Einstellung die erlaubten Werte einer Auswahl fuehrt. Stimmen Liste und
// Geraet nicht ueberein, verpuffen Befehle wortlos - siehe _reconcileEnumToken.
// The target temperature inside a packed block.
//
// Reported with a Power World PW58421: no temp_set data point at all - the target
// is the 5th value in DP 118 (parameter_group_1), a block of 4-byte big-endian
// integers. With target_temp_field set, dp_target_temp names that block and the
// field says where in it the target sits, counting from 1. 0 keeps the plain form.
//
// Writing means sending the whole block back with only that field changed, which
// also sends the other values in it. So the block written is always one the device
// reported on THIS connection - every change makes it report the block again, so
// that copy is current - and when there is none yet, it is asked for first, and
// nothing is written without it.
const BLOCK_FELD_BYTES      = 4;
const BLOCK_ANFORDERN_MS    = 5000;   // waiting for a block that was asked for
const BLOCK_BESTAETIGUNG_MS = 6000;   // waiting for the device to report the write back
const BLOCK_CLOUD_MS        = 8000;   // waiting for the Tuya cloud's copy
// What a target read out of a block from elsewhere may plausibly be, after the
// divisor. Anything outside is a block decoded wrongly, not a temperature.
const BLOCK_SOLL_MIN        = -50;
const BLOCK_SOLL_MAX        = 150;

// Defrosting, read from a data point - see _enteisungAus.
//
// Gemeldet mit einer Avarma: die Tuya-App faerbt beim Abtauen die Kreise um, einen
// eigenen Datenpunkt dafuer gibt es nicht. Der Vergleich eines Abzugs mitten in der
// Enteisung mit sechs aus dem normalen Betrieb zeigte es in DP 107, einem Block aus
// 2-Byte-Werten: Feld 3 und Feld 5 (ab 1 gezaehlt) standen nur waehrend der Enteisung
// auf 1. Darum ist Feld und Feldbreite einstellbar und nicht fest verdrahtet.
const ENTEISUNG_EINSTELLUNGEN = ['dp_defrost', 'defrost_field', 'defrost_field_bytes'];

const ENUM_VALUE_SETTINGS = {
  heat_pump_mode:   'mode_values',
  heat_pump_preset: 'preset_values',
};

// Messwerte neben dem Profil - aus einem eigenen DP (Feld 0) oder aus einem Feld in
// einem gepackten Block aus 4-Byte-Werten, wie beim Sollwert.
//
// Gemeldet an einer Power World PW58425: Sie hat fuer keine ihrer Temperaturen einen
// eigenen Datenpunkt. Alles steht in DP 101 (status_parameter_group_1), zwanzig Werte
// in der Reihenfolge, in der die Smart-Life-App sie unter "State" auflistet - Feld 1
// Ruecklauf, 2 Vorlauf, 3 aussen, 8 Speicher -, und Leistung und Tagesverbrauch in
// DP 140 (parameter_group_23), Feld 5 in Watt und Feld 11 in ganzen kWh. Ein DP traegt
// darum mehrere Messwerte, und keiner davon passt ins Profil, das je DP einen kennt.
const MESSWERTE = [
  { dp: 'dp_return_temp',  feld: 'return_temp_field',  capability: 'measure_temperature.return',  art: 'temperatur',
    titel: { en: 'Return Temperature', de: 'Rücklauftemperatur' } },
  { dp: 'dp_outdoor_temp', feld: 'outdoor_temp_field', capability: 'measure_temperature.outdoor', art: 'temperatur',
    titel: { en: 'Outdoor Temperature', de: 'Außentemperatur' } },
  { dp: 'dp_tank_temp',    feld: 'tank_temp_field',    capability: 'measure_temperature.tank',    art: 'temperatur',
    titel: { en: 'Tank Temperature', de: 'Speichertemperatur' } },
  { dp: 'dp_power',        feld: 'power_field',        capability: 'measure_power',               art: 'leistung' },
  // Nicht energy_today_field: Homey reserviert Einstellungen, die mit energy_ beginnen, und
  // speichert sie nicht. So hiess sie in 1.0.293, und das Feld blieb bei jedem Speichern leer.
  { dp: 'dp_energy_today', feld: 'today_energy_field', capability: 'meter_power',                 art: 'tageszaehler' },
];
const MESSWERT_EINSTELLUNGEN = ['current_temp_field', ...MESSWERTE.flatMap((m) => [m.dp, m.feld])];
const SPEICHER_ENERGIE = 'energieTageszaehler';

const OPTIONAL_CAPABILITIES = [
  ...MESSWERTE.map((m) => ({ setting: m.dp, capability: m.capability })),
  { setting: 'dp_mode',        capability: 'heat_pump_mode'  },
  { setting: 'dp_preset',      capability: 'heat_pump_preset'},
  { setting: 'dp_fault',       capability: 'alarm_generic'   },
  { setting: 'dp_power_level', capability: 'power_level'     },
  { setting: 'dp_silent',      capability: 'heat_pump_silent'},
  { setting: 'dp_defrost',     capability: 'heat_pump_defrost'},
];

class HeatPumpDevice extends BaseTuyaDevice {
  async onInit() {
    this.log('Device initialized:', this.getName());

    await this._baseInit();

    await this._energieFeldUebernehmen();

    // Fault-alarm debounce state
    this._connectedAt         = null;
    this._faultAlarmTimer     = null;
    this._faultAlarmConfirmed = false;

    // The target's block, as last reported on this connection - see BLOCK_FELD_BYTES.
    this._sollBlock      = null;
    // How long the device's own blocks are - a property of the device, not of a
    // connection, so it survives reconnects. Used to check a copy from the cloud.
    this._blockLaenge    = null;
    this._blockWarter    = [];
    this._blockSchreiben = Promise.resolve();

    await this._syncOptionalCapabilities(OPTIONAL_CAPABILITIES);
    await this._messwertTitel();
    await this._syncTempRange();
    await this._syncModeOptions();
    await this._syncPresetOptions();
    this._registerOptionalListeners();

    // ── Flow trigger cards ───────────────────────────────────────────────────
    this._triggerModeChanged        = this.homey.flow.getDeviceTriggerCard('heat_pump_mode_changed');
    this._triggerSilentChanged      = this.homey.flow.getDeviceTriggerCard('heat_pump_silent_changed');
    this._triggerFault              = this.homey.flow.getDeviceTriggerCard('heat_pump_fault_triggered');
    this._triggerDeviceConnected    = this.homey.flow.getDeviceTriggerCard('heat_pump_device_connected');
    this._triggerDeviceDisconnected = this.homey.flow.getDeviceTriggerCard('heat_pump_device_disconnected');
    this._triggerDpChanged          = this.homey.flow.getDeviceTriggerCard('heat_pump_dp_changed');
    this._triggerDefrostStarted     = this.homey.flow.getDeviceTriggerCard('heat_pump_defrost_started');
    this._triggerDefrostEnded       = this.homey.flow.getDeviceTriggerCard('heat_pump_defrost_ended');

    // ── Capability listeners (always-present capabilities) ───────────────────
    this.registerCapabilityListener('onoff', async (value) => {
      const dp = this.getSetting('dp_onoff');
      if (!dp || dp === 0) throw new Error('On/Off DP not configured');
      await this._set(dp, value);
    });

    this.registerCapabilityListener('target_temperature', async (value) => {
      const dp  = this.getSetting('dp_target_temp');
      const div = this.getSetting('temp_divisor') || 1;
      if (!dp || dp === 0) throw new Error('Target temperature DP not configured');
      if (this._sollFeld() > 0) return this._setzeSollImBlock(dp, Math.round(value * div));
      await this._set(dp, Math.round(value * div));
    });

    await this._connect();
  }

  // ── Hook overrides ────────────────────────────────────────────────────────────

  /** Reset fault-debounce state on every (re)connect. */
  _onConnected() {
    // A block from an earlier connection may have missed a change made meanwhile.
    this._sollBlock           = null;
    this._connectedAt         = Date.now();
    clearTimeout(this._faultAlarmTimer);
    this._faultAlarmTimer     = null;
    this._faultAlarmConfirmed = false;
  }

  async _onDeleted() {
    fehler.aufraeumen(this);
    clearTimeout(this._faultAlarmTimer);
    for (const w of this._blockWarter || []) clearTimeout(w.timer);
  }

  /** Where the target sits in the block, counting from 1; 0 when the DP is the value. */
  _sollFeld() {
    const f = Number(this.getSetting('target_temp_field'));
    return Number.isInteger(f) && f > 0 ? f : 0;
  }

  /** The block as bytes, or null when the value is not one or too short for the field. */
  _leseBlock(wert, feld) {
    if (typeof wert !== 'string' || !wert) return null;
    const block = Buffer.from(wert, 'base64');
    return block.length >= feld * BLOCK_FELD_BYTES ? block : null;
  }

  /** Hands a newly reported block to whoever is waiting for one. */
  _meldeBlock(block) {
    const wartende = this._blockWarter;
    this._blockWarter = [];
    for (const w of wartende) { clearTimeout(w.timer); w.resolve(block); }
  }

  /** The next block the device reports, or null after ms. */
  _naechsterBlock(ms) {
    let w;
    const versprechen = new Promise((resolve) => {
      w = { resolve, timer: null };
      w.timer = setTimeout(() => {
        this._blockWarter = this._blockWarter.filter((x) => x !== w);
        resolve(null);
      }, ms);
      this._blockWarter.push(w);
    });
    const abbrechen = () => {
      clearTimeout(w.timer);
      this._blockWarter = this._blockWarter.filter((x) => x !== w);
    };
    return { versprechen, abbrechen };
  }

  /** One write at a time: two at once would each start from the same block. */
  _setzeSollImBlock(dp, sollRoh) {
    const lauf = this._blockSchreiben.then(() => this._schreibeSoll(dp, sollRoh));
    this._blockSchreiben = lauf.catch(() => {});
    return lauf;
  }

  async _schreibeSoll(dp, sollRoh) {
    const feld   = this._sollFeld();
    const stelle = (feld - 1) * BLOCK_FELD_BYTES;
    const block  = await this._aktuellerBlock(dp);
    if (block.readInt32BE(stelle) === sollRoh) return;   // already there

    const neu = Buffer.from(block);
    neu.writeInt32BE(sollRoh, stelle);

    // Listening before sending: a device that answers at once must not be missed.
    const antwort = this._naechsterBlock(BLOCK_BESTAETIGUNG_MS);
    try {
      await this._set(dp, neu.toString('base64'));
    } catch (err) {
      antwort.abbrechen();
      throw err;
    }
    const zurueck = await antwort.versprechen;
    if (!zurueck) {
      this._appLog(`Target temperature: wrote ${sollRoh} into field ${feld} of DP ${dp}, and the `
        + `device did not report the block back within ${BLOCK_BESTAETIGUNG_MS / 1000} s. It may not `
        + 'accept writes to this block.', 'warn');
      throw new Error('The heat pump did not confirm the new target temperature');
    }
    const gemeldet = zurueck.readInt32BE(stelle);
    if (gemeldet !== sollRoh) {
      this._appLog(`Target temperature: asked for ${sollRoh}, the device reports ${gemeldet} `
        + `(field ${feld} of DP ${dp}) - most likely outside the range it allows.`, 'warn');
      throw new Error(`The heat pump set ${gemeldet} instead`);
    }
  }

  /**
   * The block to write: the one reported on this connection, or - when there is none
   * yet - one asked for now. Never one from an earlier connection, and never none.
   */
  //
  // From the device and, where Cloud Lookup is set up, from the Tuya cloud at the same
  // time. Reported with a heat pump that sends its block only when a setting changes
  // and ignores a request for it: after every reconnect - about every two hours there -
  // the first change from Homey failed until someone touched the manufacturer's app.
  // The cloud holds the copy that app shows, and the device reports every change to
  // it, Homey's included. Whichever arrives first with a block is used; the device's
  // own wins a tie, and a copy from the cloud is checked before it is trusted.
  async _aktuellerBlock(dp) {
    if (this._sollBlock) return this._sollBlock;
    const kommt = this._naechsterBlock(BLOCK_ANFORDERN_MS);
    // Die angeforderte Antwort muss durch die Gleichheitssperre: stand der Block schon in
    // _lastDps - als unbekannter DP oder mit einem anderen Feld -, wurde genau die Antwort
    // verworfen, auf die hier gewartet wird, und der Fehler unten sagte "nicht gemeldet".
    delete this._lastDps[String(dp)];
    this._conn?.refresh([dp]).catch(() => {});
    this._conn?.get().catch(() => {});
    const ausCloud = this._blockAusCloud(dp);

    const erstes = await Promise.race([
      kommt.versprechen.then((b) => ({ quelle: 'device', b })),
      ausCloud.then((b) => ({ quelle: 'cloud', b })),
    ]);
    let block  = erstes.b;
    let quelle = erstes.quelle;
    if (!block) {
      quelle = erstes.quelle === 'device' ? 'cloud' : 'device';
      block  = quelle === 'cloud' ? await ausCloud : await kommt.versprechen;
    }
    if (quelle === 'cloud') kommt.abbrechen();
    if (!block) {
      throw new Error(`The heat pump has not reported DP ${dp} since connecting and did not send `
        + 'it when asked. Change the target once in its own app - it reports the block then - '
        + 'and try again.');
    }
    if (quelle === 'cloud') {
      this._appLog(`Target temperature: the heat pump has not reported DP ${dp} since connecting `
        + '- writing from the copy in the Tuya cloud.', 'info');
    }
    return block;
  }

  /**
   * The block as the Tuya cloud holds it, or null - when Cloud Lookup is not set up,
   * the cloud does not answer in time, or its copy does not pass _fremderBlockGrund.
   * Never throws: the device itself may still answer.
   */
  async _blockAusCloud(dp) {
    const accessId     = this.homey.settings.get('cloud_access_id');
    const accessSecret = this.homey.settings.get('cloud_access_secret');
    const region       = this.homey.settings.get('cloud_region');
    const deviceId     = this.getSetting('device_id');
    if (!accessId || !accessSecret || !region || !deviceId) return null;
    let uhr;
    try {
      const detail = await Promise.race([
        this.homey.app.cloudDeviceDetail({ accessId, accessSecret, region, deviceId }),
        new Promise((resolve) => { uhr = setTimeout(() => resolve('zu spaet'), BLOCK_CLOUD_MS); }),
      ]);
      if (detail === 'zu spaet') {
        this._appLog(`Target temperature: the Tuya cloud did not answer within ${BLOCK_CLOUD_MS / 1000} s.`, 'warn');
        return null;
      }
      const eintrag = (detail?.status || []).find((e) => e && e.dp_id === dp);
      const grund = this._fremderBlockGrund(eintrag?.current_value);
      if (grund) {
        this._appLog(`Target temperature: the Tuya cloud's copy of DP ${dp} was not used - ${grund}.`, 'warn');
        return null;
      }
      return Buffer.from(eintrag.current_value, 'base64');
    } catch (err) {
      this._appLog(`Target temperature: asking the Tuya cloud for DP ${dp} failed: ${err?.message || err}`, 'warn');
      return null;
    } finally {
      clearTimeout(uhr);
    }
  }

  /**
   * Why a block that did not come from the device itself cannot be trusted, or null.
   *
   * It is written back whole, so a wrong one would not just set a wrong target - it
   * would overwrite every other setting in it. A hex string, say, is valid base64 too,
   * and decodes to a block of plausible length full of nonsense. So: base64, whole
   * 4-byte fields, as long as the device's own blocks when one has been seen, and a
   * target in it that can be a temperature.
   */
  _fremderBlockGrund(wert) {
    const feld = this._sollFeld();
    if (typeof wert !== 'string' || !wert) return 'it holds no value';
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(wert) || wert.length % 4 !== 0) return 'it is not base64';
    const block = Buffer.from(wert, 'base64');
    if (block.length % BLOCK_FELD_BYTES !== 0 || block.length < feld * BLOCK_FELD_BYTES) {
      return `its ${block.length} bytes are not a block of 4-byte values reaching field ${feld}`;
    }
    if (this._blockLaenge && block.length !== this._blockLaenge) {
      return `it is ${block.length} bytes long, and the device's own blocks are ${this._blockLaenge}`;
    }
    const div  = this.getSetting('temp_divisor') || 1;
    const soll = block.readInt32BE((feld - 1) * BLOCK_FELD_BYTES) / div;
    if (!(soll >= BLOCK_SOLL_MIN && soll <= BLOCK_SOLL_MAX)) {
      return `its target would be ${soll}, which cannot be a temperature`;
    }
    return null;
  }

  // ── Optional capability listeners ─────────────────────────────────────────────
  //
  // Called from onInit (after _syncOptionalCapabilities) AND from onSettings
  // whenever dp_mode / dp_preset changes.  Homey SDK replaces the listener if
  // registerCapabilityListener is called again for the same capability, so
  // re-calling this is always safe.

  _registerOptionalListeners() {
    if (this.hasCapability('heat_pump_mode')) {
      this.registerCapabilityListener('heat_pump_mode', async (value) => {
        const dp = this.getSetting('dp_mode');
        if (!dp || dp === 0) throw new Error('Mode DP not configured');
        await this._set(dp, this._inDeviceCase(dp, value));
      });
    }
    if (this.hasCapability('heat_pump_silent')) {
      this.registerCapabilityListener('heat_pump_silent', async (value) => {
        const dp = this.getSetting('dp_silent');
        if (!dp || dp === 0) throw new Error('Silent Mode DP not configured');
        await this._set(dp, this._silentToRaw(value));
      });
    }
    if (this.hasCapability('heat_pump_preset')) {
      this.registerCapabilityListener('heat_pump_preset', async (value) => {
        const dp  = this.getSetting('dp_preset');
        if (!dp || dp === 0) throw new Error('Preset DP not configured');
        const raw = this._lastDps[String(dp)];
        if (typeof raw === 'boolean') {
          // Bool preset: false = first value (e.g. sleep), true = second value (e.g. boost)
          const vals = (this.getSetting('preset_values') || 'sleep,comfort,boost')
            .split(',').map((s) => s.trim()).filter(Boolean);
          await this._set(dp, value === (vals[1] ?? 'boost'));
        } else {
          await this._set(dp, this._inDeviceCase(dp, value));
        }
      });
    }
  }

  // ── DPS handling ─────────────────────────────────────────────────────────────

  async _handleDps(dps) {
    const settings = this.getSettings();
    let changed = false;

    for (const [dpStr, rawValue] of Object.entries(dps)) {
      const dp    = parseInt(dpStr, 10);
      const entry = DP_PROFILE.find((e) => settings[e.settingKey] > 0 && dp === settings[e.settingKey]);

      // Normalize mode/preset strings to lowercase before the dedup filter so that
      // "Cool" and "cool" are treated as the same value — prevents the device sending
      // mixed-case strings from getting stuck in _lastDps and never re-applied.
      const value = (entry?.type === 'mode' || entry?.type === 'preset') && typeof rawValue === 'string'
        ? rawValue.toLowerCase()
        : rawValue;

      if (entry?.type === 'mode' || entry?.type === 'preset') this._rememberCase(dpStr, rawValue);

      if (this._lastDps[dpStr] === value) continue;
      this._lastDps[dpStr] = value;
      changed = true;

      this._triggerDpChanged
        .trigger(this, { dp: dpStr, value: String(rawValue) })
        .catch(() => {})

      // Neben dem Profil, nicht darin: der Enteisungs-DP kann zugleich ein anderer sein -
      // ein Block wie DP 107 traegt Fehler- und Relaiszustaende nebeneinander.
      const enteisung = dp > 0 && dp === Number(settings.dp_defrost);
      if (enteisung) await this._zeigeEnteisung(rawValue);
      const messwert = await this._zeigeMesswerte(dp, rawValue, settings);

      if (!entry) {
        if (!enteisung && !messwert) this.log(`Unknown DP ${dp}:`, rawValue);
        continue;
      }

      if (!this.hasCapability(entry.capability)) continue;

      // Meldet das Geraet ein Token, das nicht in der Begleitliste steht, ist die Liste
      // falsch - und Befehle mit einem Wert daraus verpuffen kommentarlos. Ein
      // gemeldeter Fall hatte mode_values auf "heat,cool,auto", waehrend das Geraet
      // "warm" meldete und laut Herstellerangabe nur smart/warm/cool kennt: die
      // Modusauswahl in Homey bot drei Werte an, die keiner war. Siehe
      // _reconcileEnumToken.
      const listeZu = ENUM_VALUE_SETTINGS[entry.capability];
      if (listeZu && typeof value === 'string') {
        await this._reconcileEnumToken(entry.capability, listeZu, value);
      }

      const div = settings.temp_divisor || 1;
      // current_temp_divisor overrides div for measured temp only (0 = use div)
      const divCurrent = settings.current_temp_divisor || div;

      switch (entry.type) {
        // ── On / Off ─────────────────────────────────────────────────────────
        // ── Fluestermodus ──────────────────────────────────────────────────
        case 'silent': {
          const leise = this._rawToSilent(value);
          const vorher = this.getCapabilityValue('heat_pump_silent');
          await this.setCapabilityValue('heat_pump_silent', leise).catch(() => {});
          // Der erste Wert nach dem Verbinden loest nicht aus: davor steht null, und
          // das ist kein Wechsel, sondern der erste Blick auf einen Zustand, den das
          // Geraet die ganze Zeit schon hatte.
          if (vorher !== null && vorher !== undefined && vorher !== leise) {
            this._triggerSilentChanged.trigger(this, { silent: leise }).catch(() => {});
          }
          break;
        }

        case 'switch': {
          await this.setCapabilityValue('onoff', Boolean(value)).catch(() => {});
          fehler.schaltzustandGemeldet(this, Boolean(value));
          break;
        }

        // ── Target temperature ────────────────────────────────────────────────
        case 'temp': {
          const feld = this._sollFeld();
          if (feld > 0) {
            const block = this._leseBlock(rawValue, feld);
            if (!block) {
              this._appLog(`Target temperature: DP ${dp} is set up as a packed block with the `
                + `target in field ${feld}, but what it reported is not a block that long. `
                + 'Check Target Temperature DP and Target Temperature Field.', 'warn');
              break;
            }
            this._sollBlock = block;
            this._blockLaenge = block.length;
            this._meldeBlock(block);
            await this.setCapabilityValue('target_temperature',
              block.readInt32BE((feld - 1) * BLOCK_FELD_BYTES) / div).catch(() => {});
            setTimeout(() => { this.refreshDps().catch(() => {}); }, 1500);
            break;
          }
          await this.setCapabilityValue('target_temperature', Number(value) / div).catch(() => {});
          // A temperature push without a simultaneous mode DP update indicates the
          // mode was changed via cloud (SmartLife). Refresh to pick up the current mode.
          setTimeout(() => { this.refreshDps().catch(() => {}); }, 1500);
          break;
        }

        // ── Current temperature (read-only) ──────────────────────────────────
        case 'temp_ro': {
          const roh = this._messwertAus(rawValue, Number(settings.current_temp_field) || 0,
            'current', 'Current Temperature DP and Current Temperature Field', dp);
          if (roh !== null) await this.setCapabilityValue('measure_temperature', roh / divCurrent).catch(() => {});
          break;
        }

        // ── Operating mode ────────────────────────────────────────────────────
        case 'mode': {
          const prev = this.getCapabilityValue('heat_pump_mode');
          const mode = value; // already lowercased at loop entry
          await this.setCapabilityValue('heat_pump_mode', mode).catch(() => {});
          if (prev !== mode) {
            this._triggerModeChanged
              .trigger(this, { mode, prev_mode: prev ?? mode })
              .catch(() => {});
            // Each mode stores its own target temperature. After a mode change the
            // device silently switches to the stored temperature for that mode without
            // pushing the new value. A short-delay refresh fetches the updated temp.
            setTimeout(() => { this.refreshDps().catch(() => {}); }, 1500);
          }
          break;
        }

        // ── Preset (bool or string) ───────────────────────────────────────────
        case 'preset': {
          const presetVals = (settings.preset_values || 'sleep,comfort,boost')
            .split(',').map((s) => s.trim()).filter(Boolean);
          let preset;
          if (typeof value === 'boolean') {
            preset = value ? (presetVals[1] ?? 'boost') : (presetVals[0] ?? 'sleep');
          } else {
            preset = String(value).toLowerCase();
          }
          await this.setCapabilityValue('heat_pump_preset', preset).catch(() => {});
          break;
        }

        // ── Fault alarm (bitfield or bool) ────────────────────────────────────
        // non-zero number = fault active; bool true = fault; string ≠ eorr0/no = fault
        //
        // Debounce: heat-pump firmware (like AC / Heater) can send a transient fault=true
        // immediately after reconnect that self-corrects within seconds.  Suppress the
        // notification until the alarm has persisted for the full debounce window.
        case 'alarm': {
          // Recorded straight away, unlike the notification below: knowing which
          // fault the register named is useful even while the debounce decides
          // whether it is worth telling the user about.
          this._recordFault(value);
          let isAlarm;
          if (typeof value === 'boolean') {
            isAlarm = value;
          } else if (typeof value === 'number') {
            isAlarm = value !== 0;
          } else {
            const v = String(value).toLowerCase();
            isAlarm = v !== 'eorr0' && v !== 'no' && v !== '0' && v !== 'false';
          }

          const prevAlarm = this.getCapabilityValue('alarm_generic');
          await this.setCapabilityValue('alarm_generic', isAlarm).catch(() => {});

          if (!prevAlarm && isAlarm) {
            // Grace window: extend debounce if we just reconnected.
            const GRACE_MS   = 30_000; // 30 s post-connect grace period
            const elapsed    = this._connectedAt ? Date.now() - this._connectedAt : GRACE_MS;
            const debounceMs = elapsed < GRACE_MS ? GRACE_MS - elapsed + 5_000 : 5_000;
            clearTimeout(this._faultAlarmTimer);
            this._faultAlarmConfirmed = false;
            this._faultAlarmTimer = setTimeout(() => {
              if (this.getCapabilityValue('alarm_generic') === true) {
                this._faultAlarmConfirmed = true;
                this._triggerFault.trigger(this, { fault_code: String(value) }).catch(() => {});
                fehler.fehlerBestaetigt(this, 'onoff');
              }
            }, debounceMs);
          }
          if (prevAlarm && !isAlarm) {
            fehler.fehlerVorbei(this);
            clearTimeout(this._faultAlarmTimer);
            this._faultAlarmConfirmed = false;
          }
          break;
        }

        // ── Power level 0–100 % ───────────────────────────────────────────────
        case 'number': {
          await this.setCapabilityValue('power_level', Number(value)).catch(() => {});
          break;
        }

        default:
          break;
      }
    }

    if (changed) {
      this._scheduleStoreSave();
      this._writeDpSnapshot();
    }
  }

  // ── Settings ─────────────────────────────────────────────────────────────────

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
      // Re-register listeners for any newly added optional capabilities.
      this._registerOptionalListeners();
    }
    if (changedKeys.some((k) => ['temp_min', 'temp_max', 'temp_step'].includes(k))) {
      await this._syncTempRange();
    }
    if (changedKeys.some((k) => MESSWERT_EINSTELLUNGEN.includes(k))) {
      await this._messwertTitel();
      // Ein anderer Tageszaehler: die Summe bleibt, der naechste Wert ist ein neuer Stand.
      if (changedKeys.includes('dp_energy_today') || changedKeys.includes('today_energy_field')) {
        const z = this.getStoreValue(SPEICHER_ENERGIE);
        if (z) await this.setStoreValue(SPEICHER_ENERGIE, { ...z, letzter: null, tagStart: null }).catch(() => {});
      }
      await this._messwerteNeuLesen();
    }
    // Gleich neu bewerten, nicht erst beim naechsten Wechsel am Geraet: der Block steht
    // schon in _lastDps, und die Gleichheitssperre liesse ihn bis dahin nicht durch.
    // Ohne auszuloesen - eine geaenderte Einstellung ist keine Enteisung, die beginnt.
    if (changedKeys.some((k) => ENTEISUNG_EINSTELLUNGEN.includes(k))) {
      this._enteisungGewarnt = false;
      const dp = Number(this.getSetting('dp_defrost'));
      if (dp > 0 && this._lastDps[String(dp)] !== undefined) {
        await this._zeigeEnteisung(this._lastDps[String(dp)], { ausloesen: false });
      } else if (dp > 0) {
        this._conn?.get().catch(() => {});
      }
    }
    // The cached block belongs to the old DP or field; the next report brings the new.
    //
    // Und dieser Bericht muss auch kommen: der Block stand meist schon in _lastDps, und
    // die Gleichheitssperre verwarf ihn, bis er sich am Geraet aenderte - nach dem
    // Einrichten zeigte die Kachel keinen Sollwert. Also vergessen und gleich anfragen;
    // getSetting liefert hier schon die neuen Werte.
    if (changedKeys.includes('dp_target_temp') || changedKeys.includes('target_temp_field')) {
      this._sollBlock = null;
      const dp = Number(this.getSetting('dp_target_temp'));
      if (dp > 0) {
        delete this._lastDps[String(dp)];
        this._conn?.refresh([dp]).catch(() => {});
        this._conn?.get().catch(() => {});
      }
    }
    // Rebuild mode picker when either the DP assignment or the value list changes.
    if (changedKeys.includes('mode_values') || changedKeys.includes('dp_mode')) {
      await this._syncModeOptions();
    }
    // Rebuild preset picker when either the DP assignment or the value list changes.
    if (changedKeys.includes('preset_values') || changedKeys.includes('dp_preset')) {
      await this._syncPresetOptions();
    }
  }

  /**
   * Ein Messwert aus seinem Rohwert: Feld 0 - der DP ist die Zahl selbst; ein Feld - der
   * DP ist ein base64-Block aus 4-Byte-Werten (big-endian, mit Vorzeichen), ab 1 gezaehlt.
   * null, wenn der Wert nicht dazu passt; das wird einmal je Messwert gesagt, nicht bei
   * jedem Paket - der Block kommt alle paar Sekunden.
   */
  _messwertAus(roh, feld, schluessel, einstellungen, dp) {
    let zahl = null;
    if (feld > 0) {
      if (typeof roh === 'string' && roh) {
        const block = Buffer.from(roh, 'base64');
        if (block.length >= feld * BLOCK_FELD_BYTES) zahl = block.readInt32BE((feld - 1) * BLOCK_FELD_BYTES);
      }
    } else if (typeof roh === 'number' && Number.isFinite(roh)) {
      zahl = roh;
    } else if (typeof roh === 'string' && roh.trim() !== '' && Number.isFinite(Number(roh))) {
      zahl = Number(roh);
    }
    this._messwertGewarnt = this._messwertGewarnt || new Set();
    if (zahl !== null) { this._messwertGewarnt.delete(schluessel); return zahl; }
    if (!this._messwertGewarnt.has(schluessel)) {
      this._messwertGewarnt.add(schluessel);
      this._appLog(feld > 0
        ? `DP ${dp} is set up as a packed block with this value in field ${feld}, but what it reported `
          + `is not a block that long. Check ${einstellungen}.`
        : `DP ${dp} reported "${String(roh).slice(0, 40)}", which is not a number. If it is a packed `
          + `block, set the field for it (${einstellungen}).`, 'warn');
    }
    return null;
  }

  /** Setzt die Messwerte, die an diesem DP haengen. true, wenn einer daran haengt. */
  async _zeigeMesswerte(dp, roh, settings) {
    let gefunden = false;
    for (const m of MESSWERTE) {
      if (!(dp > 0) || Number(settings[m.dp]) !== dp) continue;
      gefunden = true;
      if (!this.hasCapability(m.capability)) continue;
      const feld = Number(settings[m.feld]) || 0;
      const zahl = this._messwertAus(roh, feld, m.capability, `the DP and field for ${m.capability}`, dp);
      if (zahl === null) continue;
      if (m.art === 'temperatur') {
        const div = settings.current_temp_divisor || settings.temp_divisor || 1;
        await this.setCapabilityValue(m.capability, zahl / div).catch(() => {});
      } else if (m.art === 'leistung') {
        await this.setCapabilityValue(m.capability, zahl).catch(() => {});
      } else {
        await this._energieFortschreiben(zahl);
      }
    }
    return gefunden;
  }

  /**
   * In 1.0.293 und 1.0.294 hiess today_energy_field energy_today_field. Homey behaelt
   * Einstellungen mit dem Praefix energy_ fuer sich: Einstellungsseite und getSetting()
   * geben den Wert heraus, getSettings() - womit die Messwerte lesen - laesst ihn weg, und
   * meter_power blieb bei 0. Gefunden und so geloest von YannikZocker (PR 35) an seiner
   * PW58425; hier fuer den Namen, den 1.0.295 schon eingefuehrt hatte.
   *
   * Nur solange das neue Feld leer ist - eine neue Einstellung steht auf bestehenden
   * Geraeten auf null (siehe _ensureCommandGapSetting). Ein spaeter eingetragenes 0
   * bedeutet "der DP ist der Wert selbst" und darf beim naechsten Start nicht vom alten
   * Wert ueberschrieben werden, der liegen bleibt.
   *
   * Faengt alles ab: ein Wurf hier risse die Initialisierung des Geraets mit.
   */
  async _energieFeldUebernehmen() {
    try {
      if (this.getSetting('today_energy_field') != null) return;
      const alt = Number(this.getSetting('energy_today_field'));
      if (!(alt > 0)) return;
      await this.setSettings({ today_energy_field: alt });
      this._appLog(`Energy Today Field ${alt} taken over from the old setting energy_today_field`, 'info');
    } catch (err) {
      this._appLog(`Could not take over Energy Today Field from the old setting: ${err?.message || err}. `
        + 'Enter it again in the device settings.', 'warn');
    }
  }

  /** Homeys heutiges Datum als YYYY-MM-DD, in Homeys Zeitzone. */
  _heute() {
    return new Date().toLocaleDateString('sv-SE', { timeZone: this.homey.clock.getTimezone() });
  }

  /** Tageswert -> fortlaufender Zaehler fuer meter_power. Siehe lib/tageszaehler.js. */
  async _energieFortschreiben(tageswert) {
    const r = tageszaehler.fortschreiben(this.getStoreValue(SPEICHER_ENERGIE), tageswert, this._heute());
    if (r.ereignis === 'aussetzer') {
      this._appLog(`Energy: the daily counter went back to ${tageswert} without a new day starting - `
        + 'ignored as a glitch, the total stays as it was', 'info');
    }
    if (r.geaendert) await this.setStoreValue(SPEICHER_ENERGIE, r.zustand).catch(() => {});
    await this.setCapabilityValue('meter_power', r.zustand.summe).catch(() => {});
  }

  /** Titel der zusaetzlichen Temperaturkacheln - sonst hiessen alle drei "Temperatur". */
  async _messwertTitel() {
    for (const m of MESSWERTE) {
      if (!m.titel) continue;
      // Homey vergisst die Optionen mit der Kachel; der Merker darf es auch, sonst bekaeme
      // eine wieder hinzugefuegte Kachel ihren Titel nie mehr.
      if (!this.hasCapability(m.capability)) { if (this._capOptCache) delete this._capOptCache[m.capability]; continue; }
      await this._setCapabilityOptionsIfChanged(m.capability, { title: m.titel }).catch(() => {});
    }
  }

  /**
   * Nach einer geaenderten Einstellung gleich neu lesen, aus dem, was schon gemeldet ist -
   * die Gleichheitssperre liesse denselben Block sonst erst bei der naechsten Aenderung
   * durch. Fehlt er noch, wird er angefragt.
   */
  async _messwerteNeuLesen() {
    const s = this.getSettings();
    this._messwertGewarnt = new Set();
    const dps = new Set([Number(s.dp_current_temp), ...MESSWERTE.map((m) => Number(s[m.dp]))].filter((d) => d > 0));
    let fehlt = false;
    for (const dp of dps) {
      const roh = this._lastDps[String(dp)];
      if (roh === undefined) { fehlt = true; continue; }
      await this._zeigeMesswerte(dp, roh, s);
      if (dp === Number(s.dp_current_temp) && this.hasCapability('measure_temperature')) {
        const zahl = this._messwertAus(roh, Number(s.current_temp_field) || 0, 'current',
          'Current Temperature DP and Current Temperature Field', dp);
        const div = s.current_temp_divisor || s.temp_divisor || 1;
        if (zahl !== null) await this.setCapabilityValue('measure_temperature', zahl / div).catch(() => {});
      }
    }
    if (fehlt) this._conn?.get().catch(() => {});
  }

  /**
   * Ob die Waermepumpe gerade enteist, aus dem Rohwert des Enteisungs-DP.
   *
   * Feld 0: der DP selbst - true oder eine Zahl ungleich 0 heisst Enteisung. Ein Feld:
   * der DP ist ein base64-Block aus gleich breiten Werten (2 oder 4 Byte, big-endian),
   * und das Feld, ab 1 gezaehlt, ist waehrend der Enteisung nicht 0.
   *
   * @returns {boolean|null} null, wenn der Wert nicht zur Einstellung passt
   */
  _enteisungAus(wert) {
    const feld = Number(this.getSetting('defrost_field'));
    if (!(Number.isInteger(feld) && feld > 0)) {
      if (typeof wert === 'boolean') return wert;
      if (typeof wert === 'number')  return wert !== 0;
      const t = String(wert ?? '').trim().toLowerCase();
      if (t === 'true'  || t === '1') return true;
      if (t === 'false' || t === '0') return false;
      return null;
    }
    if (typeof wert !== 'string' || !wert) return null;
    const breite = String(this.getSetting('defrost_field_bytes')) === '4' ? 4 : 2;
    const block  = Buffer.from(wert, 'base64');
    if (block.length % breite !== 0 || block.length < feld * breite) return null;
    const zahl = breite === 4 ? block.readInt32BE((feld - 1) * 4) : block.readInt16BE((feld - 1) * 2);
    return zahl !== 0;
  }

  /** Setzt die Anzeige und loest bei einem Wechsel "begonnen" oder "beendet" aus. */
  async _zeigeEnteisung(wert, { ausloesen = true } = {}) {
    if (!this.hasCapability('heat_pump_defrost')) return;
    const aktiv = this._enteisungAus(wert);
    if (aktiv === null) {
      // Einmal sagen, nicht bei jedem Paket - der Block kommt alle paar Sekunden.
      if (!this._enteisungGewarnt) {
        this._enteisungGewarnt = true;
        const feld = Number(this.getSetting('defrost_field')) || 0;
        this._appLog(feld > 0
          ? `Defrost: DP ${this.getSetting('dp_defrost')} is set up as a packed block with the flag in `
            + `field ${feld}, but what it reported is not a block that long. Check Defrost DP, `
            + 'Defrost Field and Defrost Field Size.'
          : `Defrost: DP ${this.getSetting('dp_defrost')} reported "${String(wert).slice(0, 40)}", which `
            + 'is neither a switch nor a number. If it is a packed block, set Defrost Field.', 'warn');
      }
      return;
    }
    this._enteisungGewarnt = false;
    const vorher = this.getCapabilityValue('heat_pump_defrost');
    await this.setCapabilityValue('heat_pump_defrost', aktiv).catch(() => {});
    // Der erste Wert loest nicht aus: davor steht null, und das ist kein Wechsel.
    if (!ausloesen || vorher === null || vorher === undefined || vorher === aktiv) return;
    this._appLog(aktiv ? 'Defrost started' : 'Defrost ended', 'info');
    (aktiv ? this._triggerDefrostStarted : this._triggerDefrostEnded)
      .trigger(this).catch(() => {});
  }

  /**
   * Welcher Rohwert den leisen Modus bedeutet.
   *
   * Der Tuya-Code heisst "SilentMode", was fuer true = leise spraeche. Auf der
   * gemeldeten Waermepumpe ist es umgekehrt - true ist Smart, false ist Silence -, und
   * das ist gemessen, nicht vermutet. Beides fest zu verdrahten waere fuer die jeweils
   * andere Bauart verkehrt, also entscheidet eine Einstellung. Die Faehigkeit heisst
   * immer "Fluestermodus" und ist an, wenn leise gefahren wird.
   */
  _silentTrueIsQuiet() {
    return this.getSetting('silent_true_means') === 'silent';
  }

  /**
   * Die beiden Namen, falls das Geraet den Fluestermodus benennt statt ihn zu schalten.
   *
   * @returns {{normal: string, leise: string}|null}
   */
  _silentTokens() {
    const teile = String(this.getSetting('silent_values') || '')
      .split(',').map((v) => v.trim()).filter(Boolean);
    return teile.length >= 2 ? { normal: teile[0], leise: teile[1] } : null;
  }

  /**
   * Rohwert -> "leise ist an".
   *
   * Zwei Bauarten fuer dieselbe Funktion, und das Geraet sagt selbst, welche es ist:
   *
   *   DP 117 boolesch      true = Smart, false = Silence   (gemeldete Fairland)
   *   DP 102 Zeichenkette  "smart" / "silence"             (gemeldete Fairland PSL)
   *
   * Unterschieden wird am Wert, nicht an einer Einstellung - so wie es der
   * Voreinstellungs-Zweig in diesem Treiber schon haelt. Nur die beiden Namen muessen
   * hinterlegt sein, weil sie zum Senden gebraucht werden.
   */
  _rawToSilent(raw) {
    if (typeof raw === 'string') {
      const t = this._silentTokens();
      if (!t) return false;
      const wert = raw.trim().toLowerCase();
      if (wert === t.leise.toLowerCase())  return true;
      if (wert === t.normal.toLowerCase()) return false;
      // Weder das eine noch das andere: die Liste passt nicht zum Geraet, und ein
      // Befehl daraus wuerde wortlos verworfen. Einmal sagen, nicht bei jedem Paket.
      if (!this._silentTokenWarned) {
        this._silentTokenWarned = true;
        this._appLog(`Silent mode: the device reports "${raw}", but "Silent mode values" `
          + `is [${t.normal}, ${t.leise}]. Correct that setting — a command with a value `
          + 'the device does not know is discarded without an error.', 'warn');
      }
      return false;
    }
    return this._silentTrueIsQuiet() ? Boolean(raw) : !raw;
  }

  /**
   * "leise ist an" -> Rohwert.
   *
   * Welche Bauart, entscheidet der zuletzt gesehene Wert desselben DP - dieselbe Probe
   * wie beim Voreinstellungs-DP weiter oben. Vor dem ersten empfangenen Wert bleibt es
   * beim Schalter, denn das ist die haeufigere Bauart.
   */
  _silentToRaw(leise) {
    const dp = this.getSetting('dp_silent');
    const zuletzt = dp ? this._lastDps[String(dp)] : undefined;
    if (typeof zuletzt === 'string') {
      const t = this._silentTokens();
      if (t) return leise ? t.leise : t.normal;
    }
    return this._silentTrueIsQuiet() ? Boolean(leise) : !leise;
  }

  // ── Sync helpers ─────────────────────────────────────────────────────────────

  /**
   * Update target_temperature slider range from temp_min / temp_max / temp_step settings.
   */
  async _syncTempRange() {
    const min  = this.getSetting('temp_min')  ?? 12;
    const max  = this.getSetting('temp_max')  ?? 45;
    const step = this.getSetting('temp_step') ?? 1;
    try {
      const changed = await this._setCapabilityOptionsIfChanged('target_temperature', { min, max, step });
      if (changed) this.log(`target_temperature range → ${min}–${max} step ${step}`);
    } catch (err) {
      this.log('setCapabilityOptions(target_temperature) failed:', err.message);
    }
  }

  /**
   * Rebuild heat_pump_mode picker from the mode_values setting string.
   * Called at init and when mode_values or dp_mode changes.
   */
  async _syncModeOptions() {
    if (!this.hasCapability('heat_pump_mode')) return;
    const values = (this.getSetting('mode_values') || 'heat,cool,auto')
      .split(',').map((s) => s.trim()).filter(Boolean)
      .map((v) => ({ id: v, title: { en: capitalize(v), de: capitalize(v) } }));
    try {
      const changedMode = await this._setCapabilityOptionsIfChanged('heat_pump_mode', { values });
      if (changedMode) this.log(`heat_pump_mode picker → ${values.map((v) => v.id).join(', ')}`);
    } catch (err) {
      this.log('setCapabilityOptions(heat_pump_mode) failed:', err.message);
    }
  }

  /**
   * Rebuild heat_pump_preset picker from the preset_values setting string.
   * Called at init and when preset_values or dp_preset changes.
   */
  async _syncPresetOptions() {
    if (!this.hasCapability('heat_pump_preset')) return;
    const values = (this.getSetting('preset_values') || 'sleep,comfort,boost')
      .split(',').map((s) => s.trim()).filter(Boolean)
      .map((v) => ({ id: v, title: { en: capitalize(v), de: capitalize(v) } }));
    try {
      const changedPreset = await this._setCapabilityOptionsIfChanged('heat_pump_preset', { values });
      if (changedPreset) this.log(`heat_pump_preset picker → ${values.map((v) => v.id).join(', ')}`);
    } catch (err) {
      this.log('setCapabilityOptions(heat_pump_preset) failed:', err.message);
    }
  }
}

module.exports = HeatPumpDevice;
