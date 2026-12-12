'use strict';

/**
 * Capitalize the first letter of a string and replace underscores with spaces.
 * Used for human-readable display of Tuya enum values (modes, presets, etc.).
 *
 * @param {string} s  — raw enum value, e.g. 'make_hot'
 * @returns {string}  — display label,  e.g. 'Make hot'
 */
function capitalize(s) {
  return s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, ' ');
}

/**
 * Der Text eines Fehlers, auch wenn gar kein Fehler kommt.
 *
 * TuyAPI meldet den Zeitablauf beim Warten auf eine Statusantwort als blanke
 * Zeichenkette: emit('error', 'Timeout waiting for status response from device id: …').
 * Wer darauf err.message liest, bekommt undefined — und genau das stand in einem
 * Bericht dreissigmal im Protokoll, direkt neben der Zeile, die denselben Zeitablauf
 * ausgeschrieben hat. Zwei Zeilen fuer ein Ereignis, eine davon leer.
 *
 * @param {*} err  Fehler, Zeichenkette oder was sonst am Ereignis haengt
 * @returns {string}
 */
function fehlertext(err) {
  if (err == null) return 'unknown error';
  if (typeof err === 'string') return err;
  return err.message || String(err);
}

/**
 * Liest eine Werteliste, die eine Zuordnung tragen darf.
 *
 *   "cool,heat,auto"            -> jeder Wert steht fuer sich
 *   "cool=1,heat=4,auto=0"      -> Homey zeigt cool, das Geraet bekommt 1
 *
 * Manche Klimageraete fuehren Betriebsart und Luefterstufe als nummerierte
 * Auswahl: der Datenpunkt traegt "0" bis "4" und sonst nichts. Bisher musste in
 * der Einstellung stehen, was das Geraet schickt — dann stand im Waehler "0", und
 * wer "1,4,0,2,3" eintrug, bekam eine Absage, weil der aktuelle Wert "auto" darin
 * nicht vorkam. Mit der Zuordnung steht links, was man sieht, und rechts, was
 * gesendet wird.
 *
 * Ein Eintrag ohne Gleichheitszeichen bleibt, was er war — die alten Listen
 * funktionieren unveraendert weiter.
 *
 * @param {string} csv
 * @returns {Array<{id: string, roh: string}>}
 */
function leseWerteliste(csv) {
  return String(csv || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((eintrag) => {
      const i = eintrag.indexOf('=');
      if (i < 0) return { id: eintrag, roh: eintrag };
      return { id: eintrag.slice(0, i).trim(), roh: eintrag.slice(i + 1).trim() };
    })
    .filter((e) => e.id && e.roh);
}

/**
 * Waehlt beim Anlegen Modus- und Luefter-DP aus den Text-DPs.
 *
 * Beide Listen kennen Werte wie "auto" (beim Befeuchter auch "low" und "high"). Gesucht
 * wurde je der erste DP, dessen Wert in der Liste steht - stand der Luefter auf "auto"
 * und hatte die kleinere Nummer, wurde er auch zum Modus-DP, und beide Einstellungen
 * zeigten auf denselben. Jetzt entscheidet zuerst ein Wert, den nur eine Liste kennt,
 * und der Luefter-DP ist nie der Modus-DP - auch nicht dessen Vorgabe.
 *
 * @param {Array<{dp: number, val: *}>} textDps
 * @param {string[]} modi
 * @param {string[]} stufen
 * @param {number} modusVorgabe  DP des Modus, wenn keiner passt
 * @returns {{dpModus: number, luefter: ({dp: number, val: *}|null)}}
 */
function modusUndLuefter(textDps, modi, stufen, modusVorgabe) {
  const wert = (d) => String(d.val).toLowerCase();
  const istModus = (d) => modi.includes(wert(d));
  const istStufe = (d) => stufen.includes(wert(d));
  const modus = textDps.find((d) => istModus(d) && !istStufe(d)) || textDps.find(istModus) || null;
  const dpModus = modus ? modus.dp : modusVorgabe;
  const rest = textDps.filter((d) => d.dp !== dpModus);
  const luefter = rest.find((d) => istStufe(d) && !istModus(d)) || rest.find(istStufe) || null;
  return { dpModus, luefter };
}

/** Traegt die Liste eine Zuordnung, oder sind es blosse Werte? */
function hatZuordnung(csv) {
  return leseWerteliste(csv).some((e) => e.id !== e.roh);
}

/** Was das Geraet schickt -> was Homey zeigt. Unbekanntes bleibt, wie es kam. */
function rohZuId(csv, roh) {
  const t = leseWerteliste(csv).find((e) => e.roh === String(roh));
  return t ? t.id : String(roh);
}

/** Was Homey waehlt -> was das Geraet bekommt. */
function idZuRoh(csv, id) {
  const t = leseWerteliste(csv).find((e) => e.id === String(id));
  return t ? t.roh : String(id);
}

/**
 * Die Abschaltzeit, hin und zurueck.
 *
 * Die Faehigkeit countdown_timer fuehrt "cancel" und "1h" bis "24h". Etliche Geraete
 * fuehren dort eine blosse Zahl — 0 bis 24 bei einem Entfeuchter, 0 bis 4 bei einem
 * gemeldeten Ventilator, wo die Ziffer Stunden meint. Ohne Umrechnung geht "2h" an
 * ein Geraet, das "2" erwartet, und nichts passiert: der Datenpunkt bleibt auf 0 und
 * niemand erfaehrt, warum.
 *
 * Stand zweimal getrennt im Entfeuchter-Treiber, bevor ein zweiter Treiber es
 * brauchte.
 */
function zeitRohZuKachel(roh) {
  const s = String(roh);
  if (s === '0') return 'cancel';
  return /^\d+$/.test(s) ? `${s}h` : s;
}

function zeitKachelZuRoh(kachel) {
  if (kachel === 'cancel') return '0';
  const m = String(kachel).match(/^(\d+)h$/);
  return m ? m[1] : kachel;
}

/**
 * Turn the text of a flow card's value field into the type a data point expects:
 * 'true' / 'false' become a boolean, a number becomes a number, anything else stays
 * a string.
 *
 * Stood twice in the Generic driver ("Send DP command" and "DP value is") before a
 * second driver needed the same cards.
 *
 * @param {*} value  Text as typed into the card
 * @returns {boolean|number|string}
 */
function parseDpValue(value) {
  const v = String(value).trim();
  if (v === 'true')  return true;
  if (v === 'false') return false;
  if (v !== '' && !isNaN(v) && !isNaN(parseFloat(v))) return parseFloat(v);
  return v;
}

/**
 * Compare a data point's last known raw value with the text of a flow card.
 * The text decides the type of the comparison, the same way parseDpValue reads it.
 *
 * @param {*} raw    Last value the device reported; undefined if it never did
 * @param {*} value  Text as typed into the card
 * @returns {boolean}
 */
function dpValueIs(raw, value) {
  if (raw === undefined) return false; // no data received for this DP yet
  const parsed = parseDpValue(value);
  if (typeof parsed === 'boolean') return Boolean(raw) === parsed;
  if (typeof parsed === 'number')  return Number(raw) === parsed;
  return String(raw) === parsed;
}

module.exports = {
  capitalize, fehlertext, leseWerteliste, hatZuordnung, rohZuId, idZuRoh,
  zeitRohZuKachel, zeitKachelZuRoh, modusUndLuefter,
  parseDpValue, dpValueIs,
};
