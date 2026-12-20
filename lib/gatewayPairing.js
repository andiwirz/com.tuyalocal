'use strict';

/**
 * Anlernen eines Geraets hinter einem Gateway - fuer jeden Treiber, der es anbietet.
 *
 * Bis 1.0.297 stand das im Thermostat-Treiber, und nur dort. Die Verbindung selbst
 * (SubDeviceConnection) war nie an das Thermostat gebunden; es fehlte nur der Weg, ein
 * anderes Geraet so anzulegen. Gemeldet mit einem Holman-Hub, der einen Wasserhahn-Timer
 * und eine Steckdose lokal herausgibt (Issue 37).
 *
 * Ein Geraet hinter einem Gateway hat weder Adresse noch Schluessel. Erreicht wird es
 * ueber das Gateway-Geraet, das dafuer schon in Homey angelegt sein muss. Zur Auswahl
 * steht, was die Gateways bisher von ihren Untergeraeten weitergereicht haben - dieselbe
 * Liste, die DP Debug unter dem Gateway zeigt.
 */

/**
 * Was die Gateways in Homey bisher von ihren Untergeraeten weitergereicht haben, ohne
 * die, die schon als eigenes Geraet angelegt sind. Was sich zuletzt gemeldet hat, steht
 * oben: wer gerade am Geraet etwas veraendert hat, findet es so an erster Stelle.
 *
 * @param {object} homey
 * @returns {Array<{gateway, gatewayName, gatewayId, cid, dps, zuletzt, pakete}>}
 */
function untergeraeteZurAuswahl(homey) {
  let treiber = {};
  try { treiber = homey.drivers.getDrivers() || {}; } catch (e) { return []; }
  const geraete = [];
  for (const d of Object.values(treiber)) {
    try { geraete.push(...(d.getDevices() || [])); } catch (e) {}
  }
  const lies = (g, k) => { try { return String(g.getSetting(k) ?? ''); } catch (e) { return ''; } };

  const angelegt = new Set();
  for (const g of geraete) {
    const cid = lies(g, 'sub_device_cid');
    if (cid) angelegt.add(`${lies(g, 'device_id')}:${cid}`);
  }

  const liste = [];
  for (const g of geraete) {
    if (lies(g, 'sub_device_cid')) continue;          // selbst eines
    const gesehen = g._cidSeen;
    if (!gesehen || typeof gesehen !== 'object') continue;
    const gatewayId = lies(g, 'device_id');
    if (!gatewayId) continue;
    for (const [cid, e] of Object.entries(gesehen)) {
      if (angelegt.has(`${gatewayId}:${cid}`)) continue;
      let gatewayName = gatewayId;
      try { gatewayName = g.getName(); } catch (err) {}
      liste.push({
        gateway: g, gatewayName, gatewayId, cid,
        dps: { ...(e?.dps || {}) },
        zuletzt: e?.zuletzt || null,
        pakete: e?.pakete || 0,
      });
    }
  }
  return liste.sort((a, b) => (b.zuletzt || 0) - (a.zuletzt || 0));
}

/**
 * Die Verbindungseinstellungen eines Untergeraets: Adresse, Device ID, Schluessel und
 * Version sind die des Gateways, denn das ist die Verbindung, ueber die es laeuft.
 * Abgefragt wird nicht, polling_interval ist 0 - ein Untergeraet meldet sich, wenn sich
 * etwas aendert, und das Gateway reicht es weiter.
 *
 * @param {{gateway, gatewayId: string, cid: string}} eintrag
 * @returns {object}
 */
function gatewayEinstellungen({ gateway, gatewayId, cid }) {
  let s = {};
  try { s = gateway.getSettings() || {}; } catch (e) {}
  return {
    ip:               s.ip || '',
    device_id:        gatewayId,
    local_key:        s.local_key || '',
    version:          s.version || '3.3',
    sub_device_cid:   cid,
    polling_interval: 0,
  };
}

/** Die Homey-Kennung eines Untergeraets: Gateway und cid zusammen sind eindeutig. */
function untergeraetKennung(gatewayId, cid) {
  return `${gatewayId}:${cid}`;
}

/**
 * Richtet die zwei Anfragen der Anlernseite ein.
 *
 * @param {object} session
 * @param {object} homey
 * @param {(eintrag) => object} anlegen  Baut aus einem Eintrag das anzulegende Geraet.
 * @param {(geraet, dps) => void} gewaehlt  Bekommt das Geraet und die gemeldeten Werte.
 */
function gatewayPairingEinrichten(session, homey, anlegen, gewaehlt) {
  // Das Gateway-Geraet bleibt hier: es ist ein Homey-Geraet und gehoert nicht in die
  // Antwort an die Ansicht.
  session.setHandler('list_sub_devices', async () => untergeraeteZurAuswahl(homey)
    .map(({ gateway, ...eintrag }) => eintrag));
  session.setHandler('select_sub_device', async ({ gatewayId, cid } = {}) => {
    const eintrag = untergeraeteZurAuswahl(homey)
      .find((e) => e.gatewayId === String(gatewayId) && e.cid === String(cid));
    if (!eintrag) throw new Error(homey.__('pair.credentials.subGone'));
    gewaehlt(anlegen(eintrag), { ...eintrag.dps });
    return true;
  });
}

module.exports = {
  untergeraeteZurAuswahl, gatewayEinstellungen, untergeraetKennung, gatewayPairingEinrichten,
};
