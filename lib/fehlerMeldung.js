'use strict';

// Fehler in der Timeline - fuer alle Treiber, die einen Fehler-DP als alarm_generic
// fuehren und ihn nach der Entprellung als Timeline-Eintrag melden.
//
// Bis 1.0.291 ging jeder bestaetigte Fehler in die Timeline, ob das Geraet lief oder
// nicht. Gemeldet an einer Pool-Waermepumpe: Sie laeuft nur tagsueber, nachts steht
// die Filterpumpe, und die Waermepumpe meldet "kein Durchfluss" - jede Nacht ein
// Eintrag fuer einen Zustand, der gewollt ist.
//
// Die Einstellung fault_notification waehlt:
//   always   wie bisher (Vorgabe - bestehende Geraete merken nichts)
//   when_on  nur, waehrend das Geraet eingeschaltet ist. Steht der Fehler beim
//            Einschalten noch an, kommt der Eintrag, sobald er NACH_EINSCHALTEN_MS
//            danach immer noch ansteht - sonst wuerde ein Fehler, der schon vorher
//            bestand, nie gemeldet.
//   never    nie
//
// Flow-Trigger und Alarm-Kachel betrifft das nicht: wer selbst entscheiden will, stellt
// auf "never" und baut die Meldung im Flow.

const NACH_EINSCHALTEN_MS = 5000;
const ARTEN = ['always', 'when_on', 'never'];

function _art(geraet) {
  const art = geraet.getSetting('fault_notification');
  return ARTEN.includes(art) ? art : 'always';
}

function _istAn(geraet, anCap) {
  if (!anCap || !geraet.hasCapability(anCap)) return true;
  return geraet.getCapabilityValue(anCap) === true;
}

function _eintragen(geraet) {
  geraet._fehlerGemeldet = true;
  geraet.homey.notifications.createNotification({
    excerpt: `${geraet.getName()}: ${geraet.homey.__('notifications.faultAlarm')}`,
  }).catch(() => {});
}

/**
 * Der Fehler hat die Entprellung ueberstanden. Ersetzt den bisherigen festen
 * Timeline-Eintrag; der Flow-Trigger bleibt beim Aufrufer.
 *
 * @param {object} geraet
 * @param {string|null} anCap  Ein/Aus-Faehigkeit, oder null bei Geraeten ohne
 */
function fehlerBestaetigt(geraet, anCap = 'onoff') {
  const art = _art(geraet);
  if (art === 'never') return;
  if (art === 'when_on' && !_istAn(geraet, anCap)) {
    geraet._appLog?.('Fault while switched off - no timeline entry (Fault notifications: only while switched on)', 'info');
    return;
  }
  _eintragen(geraet);
}

/** Der Fehler ist weg: der naechste ist ein neuer und darf wieder gemeldet werden. */
function fehlerVorbei(geraet) {
  geraet._fehlerGemeldet = false;
  clearTimeout(geraet._fehlerEinschaltTimer);
  geraet._fehlerEinschaltTimer = null;
}

/**
 * Ein/Aus wurde gemeldet. Bei "when_on" und einem Fehler, der ansteht und noch nicht
 * gemeldet ist, wird nach NACH_EINSCHALTEN_MS nachgesehen.
 */
function schaltzustandGemeldet(geraet, an, anCap = 'onoff') {
  clearTimeout(geraet._fehlerEinschaltTimer);
  geraet._fehlerEinschaltTimer = null;
  if (an !== true || _art(geraet) !== 'when_on') return;
  if (!geraet.hasCapability('alarm_generic') || geraet.getCapabilityValue('alarm_generic') !== true) return;
  geraet._fehlerEinschaltTimer = setTimeout(() => {
    geraet._fehlerEinschaltTimer = null;
    // Schon gemeldet: der Fehler kam kurz vor dem Einschalten, und seine Entprellung
    // ist jetzt im Lauf abgelaufen. Geht der Fehler weg, raeumt fehlerVorbei ab.
    if (geraet._fehlerGemeldet || !_istAn(geraet, anCap)) return;
    _eintragen(geraet);
  }, NACH_EINSCHALTEN_MS);
}

/** Beim Loeschen des Geraets. */
function aufraeumen(geraet) {
  clearTimeout(geraet._fehlerEinschaltTimer);
  geraet._fehlerEinschaltTimer = null;
}

module.exports = {
  NACH_EINSCHALTEN_MS,
  fehlerBestaetigt,
  fehlerVorbei,
  schaltzustandGemeldet,
  aufraeumen,
};
