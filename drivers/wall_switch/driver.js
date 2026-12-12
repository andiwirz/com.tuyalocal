'use strict';

const Homey                     = require('homey');
const TuyAPI                    = require('../../lib/SafeTuyAPI');
const { setupCloudLookup } = require('../../lib/pairCloudLookup');
const { describeConnectFailure } = require('../../lib/connectFailure');
const { detectProtocolVersion } = require('../../lib/autoDetect');
const { scanNetwork }           = require('../../lib/networkScan');
const { detectViaCloud, guessedDefaults, dpVorgaben }        = require('../../lib/dpCodeMap');
const { fehlertext } = require('../../lib/utils.js');

// Maps this driver's settings keys to the Tuya cloud "code" names that
// commonly represent them. See lib/dpCodeMap.js. Verified against the standard
// code list for Tuya category "kg" (switch).
const CLOUD_CODE_MAP = {
  dp_switch_1:     ['switch_1', 'switch'],
  dp_switch_2:     ['switch_2'],
  dp_switch_3:     ['switch_3'],
  dp_switch_4:     ['switch_4'],
  // Power-on behaviour (off / on / remember last state) — a separate DP from
  // the gang switches above, not an alias for switch_1.
  dp_relay_status: ['relay_status'],
};

// Die Kanalnummer aus dem Argument der Kanal-Karten. Seit die Auswahl die Namen der
// Kanaele zeigt, ist sie ein {id, name}. Flows von davor halten noch die blosse Nummer
// "1" ... "4" aus der alten Liste. Die sollten weiterlaufen, tun es aber nicht: Homey
// prueft den Typ des Arguments, bevor die Karte hier ankommt, und lehnt sie mit "Invalid
// type for arg 'gang' expected 'object' but received 'string'" ab (gemeldet in Issue 33).
// Die Nummer wird trotzdem angenommen, falls Homey das einmal anders haelt.
function kanalVon(arg) {
  return String(arg?.id ?? arg ?? '').trim();
}

class WallSwitchDriver extends Homey.Driver {
  async onInit() {
    this.log('Wall Switch driver initialized');

    // ── Conditions ──────────────────────────────────────────────────────────
    this.homey.flow.getConditionCard('switch_device_is_connected')
      .registerRunListener(async (args) => args.device._conn?.connected === true);

    // Die Auswahl der Kanal-Karten, aus dem gewaehlten Geraet: nur die eingerichteten
    // Kanaele, unter dem Namen aus seinen Einstellungen. Die feste Liste davor konnte das
    // nicht - sie war fuer jedes Geraet dieselbe und hiess immer "Schalter 1-4". Die
    // Karten gelten auch fuer die Steckdosenleiste, darum fragt das hier das Geraet und
    // nicht GANG_CAPS - siehe _kanalAuswahl in beiden.
    const kanalAuswahl = async (query, args) => {
      const kanaele = typeof args.device?._kanalAuswahl === 'function'
        ? args.device._kanalAuswahl() : [];
      const suche = String(query || '').trim().toLowerCase();
      return kanaele
        .map((k) => {
          const vorgabe = this.homey.__(k.vorgabe, { n: k.nummer });
          return k.name
            ? { id: String(k.nummer), name: k.name, description: vorgabe }
            : { id: String(k.nummer), name: vorgabe };
        })
        .filter((e) => !suche || `${e.name} ${e.description || ''}`.toLowerCase().includes(suche));
    };

    // Ein leeres Argument hiesse sonst "onoff.NaN", und das kaeme als unlesbarer Fehler an.
    const kanalOderFehler = (args) => {
      const kanal = kanalVon(args.gang);
      if (!/^[1-4]$/.test(kanal)) throw new Error(this.homey.__('errors.pickGangAgain'));
      return kanal;
    };

    // Welche Faehigkeit ein Kanal traegt, weiss das Geraet - siehe _capForGang. Kanal 1
    // wandert auf onoff.1, sobald der Sammelschalter `onoff` uebernimmt, und eine Karte,
    // die das selbst ausrechnet, schaltet dann den falschen.
    this.homey.flow.getConditionCard('switch_gang_is_on')
      .registerArgumentAutocompleteListener('gang', kanalAuswahl)
      .registerRunListener(async (args) => {
        const cap = args.device._capForGang(kanalOderFehler(args));
        return args.device.getCapabilityValue(cap) === true;
      });

    // ── Trigger run-listeners ────────────────────────────────────────────────
    this.homey.flow.getDeviceTriggerCard('switch_gang_changed')
      .registerArgumentAutocompleteListener('gang', kanalAuswahl)
      .registerRunListener(async (args, state) => String(state.gang) === kanalVon(args.gang));

    // ── Actions ─────────────────────────────────────────────────────────────
    this.homey.flow.getActionCard('switch_force_reconnect')
      .registerRunListener(async (args) => args.device.forceReconnect());

    this.homey.flow.getActionCard('switch_refresh_device')
      .registerRunListener(async (args) => args.device.pollNow());

    this.homey.flow.getActionCard('switch_set_gang')
      .registerArgumentAutocompleteListener('gang', kanalAuswahl)
      .registerRunListener(async (args) => {
        const kanal = kanalOderFehler(args);
        const cap = args.device._capForGang(kanal);
        if (!args.device.hasCapability(cap)) {
          throw new Error(`Switch ${kanal} is not configured on this device`);
        }
        const value = args.state === 'on';
        await args.device.triggerCapabilityListener(cap, value);
      });

    this.homey.flow.getActionCard('switch_toggle_gang')
      .registerArgumentAutocompleteListener('gang', kanalAuswahl)
      .registerRunListener(async (args) => {
        const kanal = kanalOderFehler(args);
        const cap = args.device._capForGang(kanal);
        if (!args.device.hasCapability(cap)) {
          throw new Error(`Switch ${kanal} is not configured on this device`);
        }
        const current = args.device.getCapabilityValue(cap) ?? false;
        await args.device.triggerCapabilityListener(cap, !current);
      });
  }

  async onPair(session) {
    setupCloudLookup(session, this.homey, this);
    let pendingDevice = null;
    let pendingRawDps = {};

    session.setHandler('scan_network', async () => scanNetwork(this.homey));

    session.setHandler('credentials', async (data) => {
      const { ip, deviceId, localKey, version } = data;

      const net = require('net');
      if (!net.isIPv4(ip)) {
        throw new Error(this.homey.__('pair.credentials.invalidIp'));
      }
      if (localKey.length !== 16 && localKey.length !== 32) {
        throw new Error(this.homey.__('pair.credentials.invalidKey'));
      }

      let connected      = false;
      let failureError = '';
      let detectedDps    = null;
      let actualVersion  = String(version);
      const collectedDps = {};
      let pairingDevice  = null;

      try {
        let rawDps;
        if (version === 'auto') {
          const result = await detectProtocolVersion({ ip, deviceId, localKey });
          actualVersion = result.version;
          rawDps        = result.dps;
          this.log(`Auto-detected protocol version: ${actualVersion}`);
        } else {
          const device = new TuyAPI({
            id: deviceId, key: localKey, ip,
            version: actualVersion,
            issueGetOnConnect: true,
          });
          pairingDevice = device;
          device.on('error', (err) => { this.log('Connection test error:', fehlertext(err)); });
          const tmpDps = {};
          device.on('data', (payload) => {
            if (payload?.dps) Object.assign(tmpDps, payload.dps);
          });
          // Replies to a DP_REFRESH request arrive on a separate event; some devices
          // report the packed voltage/current/power DP only that way.
          device.on('dp-refresh', (payload) => {
            if (payload?.dps) Object.assign(tmpDps, payload.dps);
          });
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
          const cloudDps = await detectViaCloud(this.homey, deviceId, CLOUD_CODE_MAP, (m) => this.log(m), {}, guessedDefaults(detectedDps, collectedDps));
          if (Object.keys(cloudDps).length > 0) Object.assign(detectedDps, cloudDps);
          this.log('Detected DPs:', JSON.stringify(detectedDps));
        }
      } catch (err) {
        connected = false;
        failureError = err.message;
        try { if (pairingDevice) pairingDevice.verwerfen(); } catch (_e) {}
        this.log('Connection test failed:', err.message);
      }

      pendingDevice = {
        name: this.homey.__('device.defaultName.wall_switch'),
        data: { id: deviceId },
        settings: {
          ip,
          device_id:        deviceId,
          local_key:        localKey,
          version:          actualVersion,
          polling_interval: 30,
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
    const result = {
      dp_switch_1:     0,
      dp_switch_2:     0,
      dp_switch_3:     0,
      dp_switch_4:     0,
      dp_countdown_1:  0,
      dp_countdown_2:  0,
      dp_countdown_3:  0,
      dp_countdown_4:  0,
      dp_relay_status: 0,
    };

    // Standard Tuya layout: switch DPs at 1–4, countdown DPs at 7–10
    for (const [dpStr, val] of Object.entries(dps)) {
      const dp = parseInt(dpStr, 10);
      if (typeof val === 'boolean' && dp >= 1 && dp <= 4) {
        result[`dp_switch_${dp}`] = dp;
      } else if (typeof val === 'number' && dp >= 7 && dp <= 10) {
        result[`dp_countdown_${dp - 6}`] = dp;
      } else if (typeof val === 'string' && ['on', 'off', 'last', 'memory'].includes(val)) {
        result.dp_relay_status = dp;
      }
    }

    // Fallback: if no switches found at standard positions, use first 4 boolean DPs
    if (result.dp_switch_1 === 0) {
      const boolDps = Object.entries(dps)
        .filter(([, v]) => typeof v === 'boolean')
        .map(([k]) => parseInt(k, 10))
        .sort((a, b) => a - b);
      boolDps.forEach((dp, i) => {
        if (i < 4) result[`dp_switch_${i + 1}`] = dp;
      });
    }

    return result;
  }

  async onPairListDevices() { return []; }
}

module.exports = WallSwitchDriver;
