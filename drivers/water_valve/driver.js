'use strict';

const Homey                     = require('homey');
const TuyAPI                    = require('../../lib/SafeTuyAPI');
const { setupCloudLookup }      = require('../../lib/pairCloudLookup');
const { describeConnectFailure } = require('../../lib/connectFailure');
const { detectProtocolVersion } = require('../../lib/autoDetect');
const { scanNetwork }           = require('../../lib/networkScan');
const { fehlertext } = require('../../lib/utils.js');
const { gatewayEinstellungen, untergeraetKennung, gatewayPairingEinrichten } = require('../../lib/gatewayPairing');

// The Holman WX1 layout - see the head of device.js.
const WX1_DPS = {
  dp_valve:     108,
  dp_run_time:  107,
  dp_time_left: 109,
  dp_water:     103,
  dp_battery:   105,
  dp_status:    106,
};

class WaterValveDriver extends Homey.Driver {
  async onInit() {
    this.log('Tap timer driver initialized');

    this.homey.flow.getConditionCard('valve_device_is_connected')
      .registerRunListener(async (args) => args.device._conn?.connected === true);

    this.homey.flow.getActionCard('valve_water_for')
      .registerRunListener(async (args) => args.device.waterFor(args.minutes));

    this.homey.flow.getActionCard('valve_set_run_time')
      .registerRunListener(async (args) => args.device.setRunTime(args.minutes));

    this.homey.flow.getActionCard('valve_force_reconnect')
      .registerRunListener(async (args) => args.device.forceReconnect());
  }

  /**
   * Die Datenpunkte aus dem, was das Geraet gemeldet hat.
   *
   * DP 108 als Wahrheitswert ist die Handschrift des WX1: dann seine ganze Belegung,
   * auch was noch nicht kam - Batterie und Restzeit meldet er seltener, und im ersten
   * Mitschnitt des Meldenden fehlten beide. Sonst ein Ventil mit eigenem Anschluss nach
   * Tuya-Standard: Ein/Aus auf dem ersten Wahrheitswert, nicht umgekehrt, und nichts,
   * was nicht gemeldet wurde.
   *
   * Hinter einem Gateway (hinterGateway) gilt die WX1-Belegung auch ohne DP 108. Ein
   * Batterie-Timer meldet selten, und was das Gateway vor dem Anlernen von ihm gesehen
   * hat, ist Zufall: beim Meldenden waren es nur DP 121 und 128, und das Ventil landete
   * auf DP 1, nicht umgekehrt, ohne Laufzeit und Wasser (Issue 37, 1.0.298). Nur wer
   * DP 1 als Wahrheitswert gemeldet hat und DP 108 nicht, ist erkennbar ein anderes Ventil.
   *
   * @param {object} dps
   * @param {{hinterGateway?: boolean}} [opts]
   * @returns {object}
   */
  static erkenneDps(dps = {}, { hinterGateway = false } = {}) {
    if (typeof dps['108'] === 'boolean') return { ...WX1_DPS, valve_inverted: true };
    if (hinterGateway && typeof dps['1'] !== 'boolean') return { ...WX1_DPS, valve_inverted: true };
    const bools = Object.keys(dps).filter((k) => typeof dps[k] === 'boolean').map(Number);
    const ventil = bools.includes(1) ? 1 : (bools[0] || 1);
    const da = (dp) => (String(dp) in dps ? dp : 0);
    return {
      dp_valve:     ventil,
      valve_inverted: false,
      dp_run_time:  0,
      dp_time_left: 0,
      dp_water:     0,
      dp_battery:   da(WX1_DPS.dp_battery),
      dp_status:    0,
    };
  }

  /** @param {{gateway, gatewayId: string, cid: string, dps: object}} eintrag */
  _untergeraetAnlegen({ gateway, gatewayId, cid, dps }) {
    return {
      name: this.homey.__('device.defaultName.water_valve'),
      data: { id: untergeraetKennung(gatewayId, cid) },
      settings: {
        ...WaterValveDriver.erkenneDps(dps, { hinterGateway: true }),
        ...gatewayEinstellungen({ gateway, gatewayId, cid }),
      },
    };
  }

  async onPair(session) {
    setupCloudLookup(session, this.homey, this);
    let pendingDevice = null;
    let pendingRawDps = {};

    session.setHandler('scan_network', async () => scanNetwork(this.homey));

    // Der Normalfall: ein Batterie-Timer hinter einem Hub. Siehe lib/gatewayPairing.js.
    gatewayPairingEinrichten(session, this.homey, (e) => this._untergeraetAnlegen(e), (geraet, dps) => {
      pendingDevice = geraet;
      pendingRawDps = dps;
    });

    // Ein Ventil mit eigenem WLAN-Anschluss.
    session.setHandler('credentials', async (data) => {
      const { ip, deviceId, localKey, version } = data;

      const net = require('net');
      if (!net.isIPv4(ip)) throw new Error(this.homey.__('pair.credentials.invalidIp'));
      if (localKey.length !== 16 && localKey.length !== 32) {
        throw new Error(this.homey.__('pair.credentials.invalidKey'));
      }

      let connected     = false;
      let failureError  = '';
      let actualVersion = String(version);
      const collectedDps = {};
      let pairingDevice  = null;

      try {
        let rawDps;
        if (version === 'auto') {
          const result = await detectProtocolVersion({ ip, deviceId, localKey });
          actualVersion = result.version;
          rawDps        = result.dps;
        } else {
          const device = new TuyAPI({
            id: deviceId, key: localKey, ip, version: actualVersion, issueGetOnConnect: true,
          });
          pairingDevice = device;
          device.on('error', (err) => { this.log('Connection test error:', fehlertext(err)); });
          const tmpDps = {};
          device.on('data', (payload) => { if (payload?.dps) Object.assign(tmpDps, payload.dps); });
          const versuch = device.connect();
          versuch.catch(() => {});
          await Promise.race([
            versuch,
            new Promise((_, rej) => setTimeout(() => rej(new Error('Connection timed out')), 8000)),
          ]);
          await new Promise((resolve) => setTimeout(resolve, 3000));
          device.verwerfen();
          pairingDevice = null;
          rawDps = tmpDps;
        }
        Object.assign(collectedDps, rawDps);
        connected = true;
      } catch (err) {
        connected = false;
        failureError = err.message;
        try { if (pairingDevice) pairingDevice.verwerfen(); } catch (_e) {}
        this.log('Connection test failed:', err.message);
      }

      pendingDevice = {
        name: this.homey.__('device.defaultName.water_valve'),
        data: { id: deviceId },
        settings: {
          ip, device_id: deviceId, local_key: localKey, version: actualVersion,
          polling_interval: 60,
          ...WaterValveDriver.erkenneDps(collectedDps),
        },
      };
      pendingRawDps = collectedDps;

      const failureHint = connected ? '' : await describeConnectFailure({ ip, error: failureError });
      if (failureHint) this.log(failureHint);
      return { connected, detectedVersion: actualVersion, failureHint };
    });

    session.setHandler('list_devices', async () => (pendingDevice ? [pendingDevice] : []));
    session.setHandler('raw_dps', async () => pendingRawDps || {});
    session.setHandler('set_device_name', async (name) => {
      if (pendingDevice && name?.trim()) pendingDevice.name = name.trim();
    });
  }

  async onPairListDevices() { return []; }
}

module.exports = WaterValveDriver;
