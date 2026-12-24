'use strict';

// The packed phase value: voltage, current and power for one phase in one raw data
// point, delivered by TuyAPI as a base64 string. EV chargers send it on DP 6 / 7 / 8,
// and so do three-phase energy meters (Tuya category zndb, codes phase_a/_b/_c).
//
//   bytes 0-1  voltage x0.1 V
//   bytes 2-4  current x0.001 A
//   bytes 5+   power in W - 3 bytes (8-byte value) or 2 (the 7-byte variant used by
//              Nine / Amperepoint / Noeifevo chargers)
//
// Confirmed on a reported SDM01 three-phase meter: "CSAAAAAAAAA=" is 09 20 00 00 00
// 00 00 00, i.e. 233.6 V with no load, against 231-233 V in the meter's own app.

/**
 * Reads a 24-bit field that may carry a sign.
 *
 * A meter that measures both directions has to say which way the power flows, and
 * nobody has documented how this format does it. Two schemes are possible: two's
 * complement and a sign bit in front of the magnitude. Neither can be confused with a
 * real positive reading - the top bit is 8,388,608 W or 8,388 A, far beyond anything
 * on a 250 A meter - so both are read here and the one that gives the plausible value
 * wins: a small magnitude. Unsigned values pass unchanged.
 */
function mitVorzeichen24(roh) {
  if ((roh & 0x800000) === 0) return roh;
  const zweierkomplement = roh - 0x1000000;
  const betragMitBit     = -(roh & 0x7fffff);
  return Math.abs(zweierkomplement) <= Math.abs(betragMitBit) ? zweierkomplement : betragMitBit;
}

/**
 * @param {string|Buffer} rohwert  The data point as TuyAPI delivers it
 * @param {Object} [opts]
 * @param {boolean} [opts.vorzeichen=false]  Read current and power as signed (meters
 *   that measure feed-in). Chargers only draw, and keep the plain reading.
 * @returns {{voltage:number, current:number, power:number}|null}  null when it is not
 *   a packed phase value at all
 */
function phaseAusPaket(rohwert, { vorzeichen = false } = {}) {
  try {
    if (typeof rohwert !== 'string' && !Buffer.isBuffer(rohwert)) return null;
    const buf = Buffer.isBuffer(rohwert) ? rohwert : Buffer.from(rohwert, 'base64');
    if (buf.length < 7) return null;

    const voltage = buf.readUInt16BE(0) * 0.1;
    let current = (buf[2] << 16) | (buf[3] << 8) | buf[4];
    let power   = buf.length >= 8
      ? ((buf[5] << 16) | (buf[6] << 8) | buf[7])
      : ((buf[5] << 8) | buf[6]);
    if (vorzeichen) {
      current = mitVorzeichen24(current);
      if (buf.length >= 8) power = mitVorzeichen24(power);
    }
    return { voltage, current: current * 0.001, power };
  } catch (e) {
    return null;
  }
}

/**
 * Is this the packed phase value of a working supply? For pairing: 7 or 8 bytes,
 * exactly as base64 would encode them, and a mains voltage or a dead phase (0 V).
 * A random string - a device ID, an alarm setting - fails one of the three.
 */
function siehtNachPhaseAus(rohwert) {
  if (typeof rohwert !== 'string' || !/^[A-Za-z0-9+/]{10,12}=*$/.test(rohwert)) return false;
  const buf = Buffer.from(rohwert, 'base64');
  if (buf.length !== 7 && buf.length !== 8) return false;
  const v = buf.readUInt16BE(0) * 0.1;
  return v === 0 || (v >= 80 && v <= 300);
}

module.exports = { phaseAusPaket, siehtNachPhaseAus, mitVorzeichen24 };
