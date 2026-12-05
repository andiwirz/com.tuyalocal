'use strict';

const Homey                     = require('homey');
const TuyAPI                    = require('../../lib/SafeTuyAPI');
const { setupCloudLookup } = require('../../lib/pairCloudLookup');
const { describeConnectFailure } = require('../../lib/connectFailure');
const net                       = require('net');
const { detectProtocolVersion } = require('../../lib/autoDetect');
const { scanNetwork }           = require('../../lib/networkScan');
const { capitalize }            = require('../../lib/utils');
const { detectViaCloud, guessedDefaults, normalizeCode } = require('../../lib/dpCodeMap');
const { leseWerteliste } = require('../../lib/utils.js');

// Maps this driver's settings keys to the Tuya cloud "code" names that
// commonly represent them. See lib/dpCodeMap.js. dp_power_level and dp_preset
// are omitted — their code names vary too much between heat pump models to
// guess confidently. A preset can still come out of the specification: where a
// device has both "mode" and "work_mode", the one that is not the operating mode
// is often a preset — see _pruefeGegenSpec.
// Verglichen wird kleingeschrieben und ohne Trennzeichen, "SetTemp" trifft also
// "settemp". Die zweite Reihe je Zeile stammt von einer gemeldeten Inverter-Pool-
// waermepumpe, die ihre Datenpunkte in den 100er-Block legt und in CamelCase benennt.
const CLOUD_CODE_MAP = {
  dp_onoff:       ['switch', 'switch_1', { code: 'power', type: 'Boolean' }],
  dp_mode:        ['mode', 'work_mode', 'setmode'],
  dp_target_temp: ['temp_set', 'settemp'],
  dp_current_temp: ['temp_current', 'wintemp', 'waterintemp'],
  dp_fault:       ['fault', 'fault1'],
};

  // Reads the full declared token list, not just the value the device happens to
  // report. A pool heat pump answering Heat/Cool/Auto with capitals against a
  // lowercase list rejected every mode change — silently, snapping back.
const CLOUD_ENUM_VALUES_MAP = {
  // Bitmap DP: the per-bit names live under "label", not "range" — asking for the
  // wrong one would write enum values in as bit names. See extractEnumValues.
  dp_fault:     { setting: 'fault_bits', from: 'label' },
  dp_mode: 'mode_values',
  dp_preset: 'preset_values',
};

// ── Mode strings recognised during auto-detect ────────────────────────────────
// Covers common naming across 15+ pool/water heat pump models.
// Woerter, an denen ein Preset zu erkennen ist. Bewusst kurz gehalten: je weiter die
// Liste, desto eher greift sie sich einen Datenpunkt, der etwas anderes meint.
const PRESET_VALUES = new Set([
  'sleep', 'comfort', 'boost', 'eco', 'silent', 'quiet', 'turbo', 'powerful',
  // Eine gemeldete Power-World-Waermepumpe (PW58421): smart / strong / mute.
  'strong', 'mute',
]);

const MODE_VALUES = new Set([
  'heat', 'cool', 'auto', 'warm', 'smart', 'cold',
  'heating', 'cooling', 'hot', 'make_cold', 'make_hot',
  'auto_dhw', 'wth', 'heat_cool',
]);

// Woerter, die auf manchen Geraeten eine Betriebsart sind und auf anderen eine
// Leistungsstufe. "smart" ist bei Phalén der Automatikbetrieb, bei einer gemeldeten
// Power-World-Waermepumpe die mittlere von drei Leistungsstufen neben "strong" und
// "mute". Allein entscheiden sie darum nicht, welcher Datenpunkt der Betrieb ist.
const MEHRDEUTIG = new Set(['smart', 'auto']);

// Einheiten, an denen die Spezifikation einen Datenpunkt als Temperatur ausweist.
const TEMPERATUR_EINHEITEN = new Set(['℃', '°c', '℉', '°f']);

// Power World PW58425: keine Temperatur hat einen eigenen Datenpunkt. Sie stehen in
// DP 101, einem Block aus zwanzig 4-Byte-Werten, Leistung und Tagesverbrauch in DP 140 -
// siehe MESSWERTE in device.js. Erkannt am Produktcode, den sie selbst auf DP 180 meldet
// ("PW58425-1,"), und an der Laenge von DP 101; nur gemessen an diesem einen Modell,
// darum nur dafuer. heating_set (DP 111) ist der Heizungs-Sollwert - die Erkennung nahm
// ihn sonst als gemessene Temperatur.
const PW58425_BLOCK_BYTES = 80;
function powerWorldBloecke(dps) {
  const code = dps?.[180] ?? dps?.['180'];
  const block = dps?.[101] ?? dps?.['101'];
  if (typeof code !== 'string' || !/^PW58425\b/i.test(code.trim())) return {};
  if (typeof block !== 'string' || Buffer.from(block, 'base64').length !== PW58425_BLOCK_BYTES) return {};
  return {
    dp_target_temp: 111, target_temp_field: 0,
    dp_current_temp: 101, current_temp_field: 2,
    dp_return_temp: 101,  return_temp_field: 1,
    dp_outdoor_temp: 101, outdoor_temp_field: 3,
    dp_tank_temp: 101,    tank_temp_field: 8,
    dp_power: 140,        power_field: 5,
    dp_energy_today: 140, energy_today_field: 11,
  };
}

class HeatPumpDriver extends Homey.Driver {
  async onInit() {
    this.log('Heat Pump driver initialized');

    // ── Triggers ─────────────────────────────────────────────────────────────
    this.homey.flow.getDeviceTriggerCard('heat_pump_mode_changed');
    this.homey.flow.getDeviceTriggerCard('heat_pump_fault_triggered');
    this.homey.flow.getDeviceTriggerCard('heat_pump_device_connected');
    this.homey.flow.getDeviceTriggerCard('heat_pump_device_disconnected');
    this.homey.flow.getDeviceTriggerCard('heat_pump_dp_changed');
    this.homey.flow.getDeviceTriggerCard('heat_pump_defrost_started');
    this.homey.flow.getDeviceTriggerCard('heat_pump_defrost_ended');

    // ── Conditions ───────────────────────────────────────────────────────────
    this.homey.flow.getConditionCard('heat_pump_is_on')
      .registerRunListener(async (args) =>
        args.device.getCapabilityValue('onoff') === true
      );

    this.homey.flow.getConditionCard('heat_pump_fault_is_active')
      .registerRunListener(async (args) =>
        args.device.getCapabilityValue('alarm_generic') === true
      );

    this.homey.flow.getConditionCard('heat_pump_device_is_connected')
      .registerRunListener(async (args) => args.device._conn?.connected === true);

    this.homey.flow.getConditionCard('heat_pump_silent_is')
      .registerRunListener(async (args) =>
        args.device.getCapabilityValue('heat_pump_silent') === true
      );

    this.homey.flow.getConditionCard('heat_pump_defrost_is')
      .registerRunListener(async (args) =>
        args.device.getCapabilityValue('heat_pump_defrost') === true
      );

    // ── Actions ──────────────────────────────────────────────────────────────
    // Ueber triggerCapabilityListener, wie die uebrigen Aktionen: so laeuft der Befehl
    // durch denselben Weg wie ein Druck auf den Schalter, samt der Umrechnung, welcher
    // Rohwert den leisen Modus bedeutet.
    this.homey.flow.getActionCard('heat_pump_set_silent')
      .registerRunListener(async (args) => {
        const leise = args.state === 'on';
        await args.device.setCapabilityValue('heat_pump_silent', leise);
        return args.device.triggerCapabilityListener('heat_pump_silent', leise);
      });

    this.homey.flow.getActionCard('heat_pump_set_mode')
      .registerArgumentAutocompleteListener('mode', async (query, args) => {
        const values = leseWerteliste(args.device.getSetting('mode_values') || 'heat,cool,auto')
        .map((e) => e.id);
        const q = query.toLowerCase();
        return values
          .filter((v) => v.toLowerCase().includes(q))
          .map((v) => ({ name: capitalize(v), id: v }));
      })
      .registerRunListener(async (args) => {
        await args.device.setCapabilityValue('heat_pump_mode', args.mode.id);
        return args.device.triggerCapabilityListener('heat_pump_mode', args.mode.id);
      });

    this.homey.flow.getActionCard('heat_pump_set_preset')
      .registerArgumentAutocompleteListener('preset', async (query, args) => {
        const values = leseWerteliste(args.device.getSetting('preset_values') || 'sleep,comfort,boost')
        .map((e) => e.id);
        const q = query.toLowerCase();
        return values
          .filter((v) => v.toLowerCase().includes(q))
          .map((v) => ({ name: capitalize(v), id: v }));
      })
      .registerRunListener(async (args) => {
        await args.device.setCapabilityValue('heat_pump_preset', args.preset.id);
        return args.device.triggerCapabilityListener('heat_pump_preset', args.preset.id);
      });

    this.homey.flow.getActionCard('heat_pump_force_reconnect')
      .registerRunListener(async (args) => args.device.forceReconnect());

    this.homey.flow.getActionCard('heat_pump_refresh_device')
      .registerRunListener(async (args) => args.device.pollNow());
  }

  // ── Pairing ──────────────────────────────────────────────────────────────────

  // Lets the settings page re-apply the manufacturer's declared value lists to a
  // device that is already paired — see applyCloudValues() in app.js. Exposed as a
  // method because these maps are module-local constants.
  getCloudMaps() {
    return { codeMap: CLOUD_CODE_MAP, enumValuesMap: CLOUD_ENUM_VALUES_MAP };
  }

  // The only driver with a separate divisor for the measured temperature, so target and
  // current can differ without a conflict.
  getScaleMaps() {
    return {
      dp_target_temp:  { setting: 'temp_divisor', kind: 'divisor' },
      dp_current_temp: { setting: 'current_temp_divisor', kind: 'divisor' },
    };
  }

  async onPair(session) {
    setupCloudLookup(session, this.homey, this);
    let pendingDevice = null;
    let pendingRawDps = {};

    session.setHandler('scan_network', async () => scanNetwork(this.homey));

    session.setHandler('credentials', async (data) => {
      const { ip, deviceId, localKey, version } = data;
      if (!net.isIPv4(ip)) throw new Error(this.homey.__('pair.credentials.invalidIp'));
      if (localKey.length !== 16 && localKey.length !== 32)
        throw new Error(this.homey.__('pair.credentials.invalidKey'));

      let connected     = false;
      let failureError = '';
      let detectedDps   = null;
      let actualVersion = String(version);
      const collectedDps = {};
      let pairingDevice = null;

      try {
        let rawDps;
        if (version === 'auto') {
          const result = await detectProtocolVersion({ ip, deviceId, localKey });
          actualVersion = result.version;
          rawDps        = result.dps;
        } else {
          const device = new TuyAPI({ id: deviceId, key: localKey, ip, version: actualVersion, issueGetOnConnect: true });
          pairingDevice = device;
          device.on('error', () => {});
          const tmpDps = {};
          device.on('data', (payload) => { if (payload?.dps) Object.assign(tmpDps, payload.dps); });
          // Replies to a DP_REFRESH request arrive on a separate event; some devices
          // report the packed voltage/current/power DP only that way.
          device.on('dp-refresh', (payload) => { if (payload?.dps) Object.assign(tmpDps, payload.dps); });
          await Promise.race([
            device.connect(),
            new Promise((_, rej) => setTimeout(() => rej(new Error('Connection timed out')), 8000)),
          ]);
          await new Promise((resolve) => setTimeout(resolve, 2000));
          // Always ask for a refresh, not just when nothing arrived: devices that do
          // answer dp_query may still withhold the refresh-only DPs, which is where
          // packed voltage/current/power values usually live.
          try { Promise.resolve(device.refresh()).catch(() => {}); } catch (_) {}
          await new Promise((resolve) => setTimeout(resolve, 2000));
          device.verwerfen();
          pairingDevice = null;
          rawDps = tmpDps;
        }
        Object.assign(collectedDps, rawDps);
        connected = true;
        if (Object.keys(collectedDps).length > 0) {
          detectedDps = this._detectDps(collectedDps);
          const vermutet = { ...detectedDps };
          const cloudDps = await detectViaCloud(this.homey, deviceId, CLOUD_CODE_MAP, (m) => this.log(m),
            CLOUD_ENUM_VALUES_MAP, guessedDefaults(detectedDps, collectedDps), {},
            { nachbearbeitung: (spec, ergebnis) => this._pruefeGegenSpec(spec, ergebnis, vermutet, (m) => this.log(m)) });
          if (Object.keys(cloudDps).length > 0) Object.assign(detectedDps, cloudDps);
          // Was das Geraet ueber sich selbst sagt, gilt vor Spezifikation und Raten.
          Object.assign(detectedDps, powerWorldBloecke(collectedDps));
        }
      } catch (err) {
        connected = false;
        failureError = err.message;
        try { if (pairingDevice) pairingDevice.verwerfen(); } catch (_e) {}
        this.log('Connection test failed:', err.message);
      }

      pendingDevice = {
        name: this.homey.__('device.defaultName.heat_pump'),
        data: { id: deviceId },
        settings: {
          ip, device_id: deviceId, local_key: localKey, version: actualVersion,
          ...(detectedDps || {}),
        },
      };
      pendingRawDps = collectedDps;
      // The dialog used to say only "connection failed" — the same sentence
      // whether the address is wrong, the key is wrong, or the device does not
      // offer local control at all. So people work through the one visible
      // choice, the protocol version. Looking at port 6668 separates the cases.
      const failureHint = connected
        ? ''
        : await describeConnectFailure({ ip, error: failureError });
      if (failureHint) this.log(failureHint);

      return { connected, detectedVersion: actualVersion, detectedDps, failureHint };
    });

    session.setHandler('list_devices',    async () => pendingDevice ? [pendingDevice] : []);
    session.setHandler('raw_dps',         async () => pendingRawDps || {});
    session.setHandler('set_device_name', async (name) => {
      if (pendingDevice && name?.trim()) pendingDevice.name = name.trim();
    });
  }

  // ── Auto-detect DPs ──────────────────────────────────────────────────────────

  /**
   * Was die Spezifikation ueber die Belegung sagt, nachdem die Codenamen gesprochen
   * haben — fuer die Faelle, in denen ein Name allein in die Irre fuehrt.
   *
   * Gemeldet an einer Power-World-Waermepumpe (PW58421). DP 2 heisst "mode" und
   * fuehrt smart / strong / mute, eine Leistungsstufe; DP 5 heisst "work_mode" und
   * fuehrt wth / heat / cool, den Betrieb. "mode" steht im Namensabgleich vorn und
   * gewann. Die lokale Schaetzung legte den Sollwert auf DP 106 und die Leistung auf
   * DP 104 — Phaléns Belegung —, wo dieses Geraet einen Temperaturfuehler und die
   * Verdichtertemperatur fuehrt. Die Spezifikation sagte beides. Gehoert hat niemand:
   * sie schaltet nur ab, was in ihr fehlt, und beide standen drin.
   *
   * Drei Pruefungen, jede so eng wie moeglich:
   *  - Betriebsart: hat ein anderer Kandidat mehr eindeutige Betriebswoerter in
   *    seiner Werteliste, wird er es. Gleichstand laesst die Wahl der Namen stehen.
   *    Der Verdraengte wird Voreinstellung, wenn seine Woerter danach klingen.
   *  - Sollwert: ein Datenpunkt, den die Spezifikation als nicht schreibbar fuehrt,
   *    ist keiner — sofern die Liste der schreibbaren ueberhaupt angekommen ist.
   *  - Leistung: ein Datenpunkt, der in Grad misst, ist keine Leistung in Prozent.
   * Was die Namen selbst aufgeloest haben, wird nicht angefasst.
   *
   * @param {Array}  spec      Die Spezifikation, wie cloudDeviceDetail sie liefert.
   * @param {Object} ergebnis  Was die Codenamen ergeben haben; wird hier berichtigt.
   * @param {Object} vermutet  Die lokale Schaetzung, die das Ergebnis sonst stehen liesse.
   */
  _pruefeGegenSpec(spec, ergebnis, vermutet = {}, log = () => {}) {
    const werteVon = (e) => {
      try {
        return typeof e.values === 'string' ? JSON.parse(e.values) : (e.values || {});
      } catch (_) { return {}; }
    };
    const liste   = (e) => (Array.isArray(werteVon(e).range) ? werteVon(e).range.map(String) : null);
    const einheit = (e) => String(werteVon(e).unit || '').trim().toLowerCase();
    const eintrag = (dp) => spec.find((e) => e && e.dp_id === dp);

    // ── Betriebsart ─────────────────────────────────────────────────────────
    const modusNamen = new Set(CLOUD_CODE_MAP.dp_mode
      .filter((a) => typeof a === 'string').map((a) => normalizeCode(a)));
    const betrieb = (werte) => werte
      .filter((w) => MODE_VALUES.has(w.toLowerCase()) && !MEHRDEUTIG.has(w.toLowerCase())).length;
    const kandidaten = spec
      .filter((e) => e && e.dp_id && modusNamen.has(normalizeCode(e.code)))
      .map((e) => ({ dp: e.dp_id, werte: liste(e) }))
      .filter((k) => k.werte && k.werte.length > 0);
    const jetzt = kandidaten.find((k) => k.dp === ergebnis.dp_mode);
    if (jetzt) {
      const besser = kandidaten
        .filter((k) => betrieb(k.werte) > betrieb(jetzt.werte))
        .sort((a, b) => betrieb(b.werte) - betrieb(a.werte))[0];
      if (besser) {
        ergebnis.dp_mode     = besser.dp;
        ergebnis.mode_values = besser.werte.join(',');
        log(`Cloud DP spec: operating mode is DP ${besser.dp} (${ergebnis.mode_values}), `
          + `not DP ${jetzt.dp} (${jetzt.werte.join(',')})`);
        const klingtNachVoreinstellung = jetzt.werte.some((w) => PRESET_VALUES.has(w.toLowerCase()));
        if (klingtNachVoreinstellung && !(ergebnis.dp_preset > 0)) {
          ergebnis.dp_preset     = jetzt.dp;
          ergebnis.preset_values = jetzt.werte.join(',');
          log(`Cloud DP spec: preset is DP ${jetzt.dp} (${ergebnis.preset_values})`);
        }
      }
    }

    // ── Sollwert ────────────────────────────────────────────────────────────
    // Fehlt die Liste der schreibbaren Datenpunkte, steht ueberall settable: false,
    // und das hiesse nichts. Darum nur, wenn mindestens einer schreibbar ist.
    const schreibbarBekannt = spec.some((e) => e && e.settable === true);
    if (ergebnis.dp_target_temp === undefined && vermutet.dp_target_temp > 0 && schreibbarBekannt) {
      const e = eintrag(vermutet.dp_target_temp);
      if (e && e.settable === false) {
        ergebnis.dp_target_temp = 0;
        log(`Cloud DP spec: DP ${e.dp_id} is "${e.code}", which cannot be written — `
          + 'not a target temperature');
      }
    }

    // ── Leistung ────────────────────────────────────────────────────────────
    if (ergebnis.dp_power_level === undefined && vermutet.dp_power_level > 0) {
      const e = eintrag(vermutet.dp_power_level);
      if (e && TEMPERATUR_EINHEITEN.has(einheit(e))) {
        ergebnis.dp_power_level = 0;
        log(`Cloud DP spec: DP ${e.dp_id} is "${e.code}", measured in ${einheit(e)} — `
          + 'not a power level');
      }
    }
  }

  _detectDps(dps) {
    const dpsMap    = Object.fromEntries(Object.entries(dps).map(([k, v]) => [parseInt(k), v]));
    const boolDps   = Object.entries(dpsMap)
      .filter(([, v]) => typeof v === 'boolean')
      .map(([k]) => parseInt(k));
    const intDps    = Object.entries(dpsMap)
      .filter(([, v]) => typeof v === 'number')
      .map(([k, v]) => ({ dp: parseInt(k), val: v }));
    const stringDps = Object.entries(dpsMap)
      .filter(([, v]) => typeof v === 'string')
      .map(([k, v]) => ({ dp: parseInt(k), val: String(v).toLowerCase() }));

    // ── On/Off ────────────────────────────────────────────────────────────────
    // DP 1 bool (most devices) → DP 101 bool (Waterco) → first bool DP
    const dp_onoff = (1 in dpsMap && typeof dpsMap[1] === 'boolean') ? 1
      : (101 in dpsMap && typeof dpsMap[101] === 'boolean') ? 101
      : (boolDps[0] ?? 1);

    // ── Target temperature ────────────────────────────────────────────────────
    // Preferred candidates in order — first integer DP found wins.
    // Phalén: 106 · Waterco: 104 · Most others: 2 · ITS/BWT: 4
    const TEMP_SET_ORDER = [2, 4, 106, 104, 110, 111, 3];
    const dp_target_temp = TEMP_SET_ORDER
      .find((d) => d in dpsMap && typeof dpsMap[d] === 'number')
      ?? 2;

    // ── Current temperature (read-only) ──────────────────────────────────────
    // Phalén: 102 · Most: 3 · Aquastrong: 21 · Madimack: 16
    const TEMP_CUR_ORDER = [3, 102, 21, 16, 108, 101, 111, 112];
    const dp_current_temp = TEMP_CUR_ORDER
      .find((d) => d in dpsMap && typeof dpsMap[d] === 'number' && d !== dp_target_temp)
      ?? 0;   // 0 = disabled; some devices don't expose current temp

    // ── Operating mode ────────────────────────────────────────────────────────
    // String DP whose current value is a recognised mode keyword — an unambiguous
    // one first. A Power-World unit reports "smart" on DP 2, its performance level,
    // and "heat" on DP 5, its operating mode; taking the first hit took DP 2.
    const modeEntry = stringDps.find((d) => MODE_VALUES.has(d.val) && !MEHRDEUTIG.has(d.val))
      ?? stringDps.find((d) => MODE_VALUES.has(d.val));
    const dp_mode   = modeEntry?.dp ?? 0;

    // ── Preset ────────────────────────────────────────────────────────────────
    // Wie der Modus daneben: an einem wiedererkennbaren Wort, nicht an einem uebrigen
    // Ja/Nein. heat_pump_preset ist ein Auswahlfeld mit sleep, comfort und boost - ein
    // Boolean laesst sich da nicht hineinschreiben, und die alte Regel ("der erste
    // boolesche Datenpunkt, der nicht Ein/Aus ist") griff sich auf einer gemeldeten
    // Poolwaermepumpe den stillen Modus, auf anderen ebenso gut ein Abtau-Kennzeichen
    // oder ein Relais. Der Waehler erschien dann und konnte nichts.
    const presetEntry = stringDps.find((d) => d.dp !== dp_mode && PRESET_VALUES.has(d.val));
    const dp_preset   = presetEntry?.dp ?? 0;

    // ── Fault alarm ───────────────────────────────────────────────────────────
    // Bitfields arrive as integers. Check a known list of fault DP positions.
    const FAULT_DP_ORDER = [9, 13, 15, 21, 22, 6, 14, 31, 45, 115, 116, 107, 20, 101];
    const dp_fault = FAULT_DP_ORDER
      .find((d) => d in dpsMap && d !== dp_target_temp && d !== dp_current_temp)
      ?? 0;

    // ── Power level % ─────────────────────────────────────────────────────────
    // Common: Phalén DP 104, Madimack DP 20, Waterco DP 109.
    const POWER_DP_ORDER = [104, 109, 20];
    const dp_power_level = POWER_DP_ORDER
      .find((d) => d in dpsMap && typeof dpsMap[d] === 'number'
            && d !== dp_target_temp && d !== dp_current_temp)
      ?? 0;

    // ── Temperature divisor heuristic ─────────────────────────────────────────
    // If the target temperature raw value looks like it's ×10 (e.g. 350 for 35 °C),
    // set temp_divisor = 10 automatically.
    const rawTarget = dpsMap[dp_target_temp];
    const temp_divisor = (typeof rawTarget === 'number' && rawTarget > 100 && rawTarget < 1200) ? 10 : 1;

    // ── Mode values string ────────────────────────────────────────────────────
    // Build from all string DPs with mode-like values if detected.
    let mode_values = 'heat,cool,auto';  // safe default
    if (dp_mode > 0) {
      // Collect all distinct string values on the detected mode DP — we only have
      // the current snapshot so this is just one value; keep the default list
      // and let the user refine in settings.
      const val = dpsMap[dp_mode];
      if (val && !['heat', 'cool', 'auto'].includes(String(val).toLowerCase())) {
        // Device uses non-standard names; put the detected value first so it's visible
        mode_values = `${String(val).toLowerCase()},heat,cool,auto`;
      }
    }

    const detected = {
      dp_onoff, dp_target_temp, dp_current_temp,
      dp_mode, dp_preset, dp_fault, dp_power_level,
      temp_divisor, mode_values,
    };
    this.log('Detected DPs:', detected);
    return detected;
  }

  async onPairListDevices() { return []; }
}

module.exports = HeatPumpDriver;
// Fuer Tests - Homey liest nur den Export selbst.
module.exports.powerWorldBloecke = powerWorldBloecke;
