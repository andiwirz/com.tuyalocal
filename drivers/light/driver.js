'use strict';

const Homey                     = require('homey');
const TuyAPI                    = require('../../lib/SafeTuyAPI');
const { setupCloudLookup } = require('../../lib/pairCloudLookup');
const { describeConnectFailure } = require('../../lib/connectFailure');
const { detectProtocolVersion } = require('../../lib/autoDetect');
const { scanNetwork }           = require('../../lib/networkScan');
const { detectViaCloud, guessedDefaults, dpVorgaben, normalizeCode } = require('../../lib/dpCodeMap');

// Maps this driver's settings keys to the Tuya cloud "code" names that
// commonly represent them. See lib/dpCodeMap.js.
// Verified against the standard code list for Tuya category "dj" (light).
const CLOUD_CODE_MAP = {
  dp_onoff:      ['switch_led', 'switch', 'switch_1', { code: 'power', type: 'Boolean' }],
  dp_brightness: ['bright_value', 'bright_value_v2', 'bright_value_1'],
  dp_color_temp: ['temp_value', 'temp_value_v2'],
  dp_color_mode: ['work_mode'],
  dp_color:      ['colour_data', 'colour_data_v2'],
  // RGBIC-Streifen: Farbe und Helligkeit in einem Rohblock - siehe drivers/light/device.js.
  dp_paint_color: ['paint_colour_data'],
};

/**
 * Schaltet ab, was die Formerkennung geraten hat und die Spezifikation anders nennt.
 *
 * _detectDps nimmt als Helligkeit die erste Zahl zwischen 0 und 1000. Auf einem
 * gemeldeten RGBIC-Streifen ohne bright_value war das DP 26, countdown - der Regler
 * haette einen Abschalt-Timer in Sekunden gestellt. guessedDefaults laesst solche
 * Treffer stehen, weil der DP im Netz zu sehen war; dass er existiert, sagt aber
 * nichts darueber, was er ist. Steht er in der Spezifikation unter einem Code, der zu
 * dieser Einstellung nicht passt, gilt die Spezifikation.
 *
 * @param {Array} spec      Die Cloud-Spezifikation (dp_id, code, ...).
 * @param {Object} ergebnis Was die Code-Namen ergaben; wird ergaenzt.
 * @param {Object} geraten  Das Ergebnis von _detectDps.
 */
function fremdeDpsAbschalten(spec, ergebnis, geraten) {
  const codeVon = new Map((spec || []).filter((e) => e && e.dp_id)
    .map((e) => [Number(e.dp_id), normalizeCode(e.code)]));
  for (const key of ['dp_brightness', 'dp_color_temp', 'dp_color_mode', 'dp_color']) {
    if (ergebnis[key] !== undefined) continue;          // per Code-Name gefunden
    const dp = Number(geraten?.[key]);
    if (!(dp > 0) || !codeVon.has(dp)) continue;
    const passend = CLOUD_CODE_MAP[key].map((a) => normalizeCode(typeof a === 'string' ? a : a.code));
    if (!passend.includes(codeVon.get(dp))) ergebnis[key] = 0;
  }
}

// Die Skalen von Helligkeit und Farbtemperatur stehen in der Spezifikation. Geraten
// aus dem Wert beim Hinzufuegen, wurde eine Lichterkette mit 10-1000, die gerade auf
// 117 stand, zu 0-255 - und 100 % in Homey waren ein Viertel ihrer Helligkeit.
const BEREICHE = {
  dp_brightness: { max: 'brightness_max' },
  dp_color_temp: { max: 'color_temp_max' },
};

class LightDriver extends Homey.Driver {
  async onInit() {
    this.log('Light driver initialized');

    this.homey.flow.getConditionCard('light_device_is_connected')
      .registerRunListener(async (args) => args.device._conn?.connected === true);

    // light_mode ist eine Homey-Capability, aber Homey erzeugt dafuer keine Aktion:
    // der Modus wird sonst nebenbei gesetzt, wenn ein Flow Farbe oder Farbtemperatur
    // aendert. Wer ihn fuer sich umschalten will, braucht diese Karte.
    //
    // Geschrieben wird die Capability, nicht der Geraetewert - dann uebersetzt der
    // vorhandene Listener im Geraet auf die Woerter, die diese Lampe versteht.
    this.homey.flow.getActionCard('light_set_color_mode')
      .registerRunListener(async (args) => {
        if (!args.device.hasCapability('light_mode')) return;
        await args.device.setCapabilityValue('light_mode', args.mode);
        return args.device.triggerCapabilityListener('light_mode', args.mode);
      });

    this.homey.flow.getConditionCard('light_color_mode_is')
      .registerRunListener(async (args) =>
        args.device.getCapabilityValue('light_mode') === args.mode);

    this.homey.flow.getActionCard('light_force_reconnect')
      .registerRunListener(async (args) => args.device.forceReconnect());

    this.homey.flow.getActionCard('light_refresh_device')
      .registerRunListener(async (args) => args.device.pollNow());
  }

  // Fuer "Update pickers on existing devices" (applyCloudValues in app.js):
  // so bekommt eine schon gekoppelte Lampe die Skalen aus der Spezifikation, ohne sie
  // neu hinzuzufuegen.
  getCloudMaps() {
    return { codeMap: CLOUD_CODE_MAP, enumValuesMap: {}, rangeMap: BEREICHE };
  }

  async onPair(session) {
    setupCloudLookup(session, this.homey, this);
    let pendingDevice = null;
    let pendingRawDps = {};

    session.setHandler('scan_network', async () => scanNetwork(this.homey));

    session.setHandler('credentials', async (data) => {
      const { ip, deviceId, localKey, version } = data;
      const net = require('net');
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
          const geraten  = detectedDps;
          const cloudDps = await detectViaCloud(this.homey, deviceId, CLOUD_CODE_MAP, (m) => this.log(m), {}, guessedDefaults(detectedDps, collectedDps), BEREICHE,
            { nachbearbeitung: (spec, ergebnis) => fremdeDpsAbschalten(spec, ergebnis, geraten) });
          if (Object.keys(cloudDps).length > 0) Object.assign(detectedDps, cloudDps);
        }
      } catch (err) {
        connected = false;
        failureError = err.message;
        try { if (pairingDevice) pairingDevice.verwerfen(); } catch (_e) {}
        this.log('Connection test failed:', err.message);
      }

      pendingDevice = {
        name: this.homey.__('device.defaultName.light'),
        data: { id: deviceId },
        settings: {
          ip, device_id: deviceId, local_key: localKey, version: actualVersion,
          // Erst die Vorgaben aus dem Manifest, dann was erkannt wurde - siehe dpVorgaben.
          ...dpVorgaben(this),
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

  _detectDps(dps) {
    const boolDps   = [];
    const intDps    = [];
    const enumDps   = [];
    const stringDps = [];

    for (const [dp, val] of Object.entries(dps)) {
      const num = parseInt(dp, 10);
      if (typeof val === 'boolean')      boolDps.push({ dp: num, val });
      else if (typeof val === 'number')  intDps.push({ dp: num, val });
      else if (typeof val === 'string') {
        // Detect hex color string (12+ hex chars)
        if (/^[0-9a-fA-F]{12,}$/.test(val)) stringDps.push({ dp: num, val, isHex: true });
        else                                  enumDps.push({ dp: num, val });
      }
    }

    // Standard Tuya light layout:
    //   DP 1/20 = switch, DP 2/21 = color_mode, DP 3/22 = brightness, DP 4/23 = color_temp, DP 5/24 = HSV color
    const dp_onoff = (boolDps.find((d) => d.dp === 1) || boolDps.find((d) => d.dp === 20) || boolDps[0])?.dp ?? 1;

    // Color mode: string DP with values like 'white','colour','color'
    const COLOR_MODE_VALS = ['white', 'colour', 'color', 'scene', 'animation'];
    const colorModeEntry  = enumDps.find((d) => COLOR_MODE_VALS.includes(String(d.val).toLowerCase()));
    const dp_color_mode   = colorModeEntry?.dp ?? 0;

    // Brightness: int DP in range 10–1000 or 0–255
    const brightnessEntry = intDps.find((d) => d.dp !== dp_onoff && d.val >= 0 && d.val <= 1000);
    const dp_brightness   = brightnessEntry?.dp ?? 3;
    // Ohne Cloud nur ein Anhalt: DP 22 ist bright_value_v2 (10-1000), DP 3 das alte
    // bright_value (25-255). Ein Wert unter 256 sagt allein nichts - jede Lampe auf
    // weniger als einem Viertel meldet einen.
    const brightness_max  = (brightnessEntry?.val ?? 1000) > 255 || dp_brightness !== 3 ? 1000 : 255;

    // Color temp: int DP in range 0–1000 (different from brightness)
    const colorTempEntry  = intDps.find((d) => d.dp !== dp_onoff && d.dp !== dp_brightness && d.val >= 0 && d.val <= 1000);
    const dp_color_temp   = colorTempEntry?.dp ?? 0;
    const color_temp_max  = 1000;

    // HSV hex color
    const colorHexEntry = stringDps.find((d) => d.isHex);
    const dp_color      = colorHexEntry?.dp ?? 0;

    // Weiss heisst bei Tuya "white". Der gemeldete Wert ist nur der Modus, in dem die
    // Lampe gerade steht - bis 1.0.290 wurde er als Weiss-Wert genommen, und eine Lampe
    // auf Farbe bekam "colour" fuer beides. Er verraet nur die Schreibweise der Farbe.
    const whiteVal  = 'white';
    const colorVal  = String(colorModeEntry?.val).toLowerCase() === 'color' ? 'color' : 'colour';

    return {
      dp_onoff, dp_color_mode, dp_brightness, dp_color_temp, dp_color,
      brightness_max, color_temp_max,
      color_temp_invert: false,
      color_mode_white_val: whiteVal,
      color_mode_color_val: colorVal,
    };
  }

  async onPairListDevices() { return []; }
}

module.exports = LightDriver;
// Fuer Tests - Homey liest nur den Export selbst.
module.exports.CLOUD_CODE_MAP       = CLOUD_CODE_MAP;
module.exports.fremdeDpsAbschalten = fremdeDpsAbschalten;
