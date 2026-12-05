'use strict';

// Ein Tageszaehler wird zu einem fortlaufenden Zaehler.
//
// Gemeldet an einer Power-World-Waermepumpe (PW58425): Sie meldet ihren Verbrauch nur
// als "heute" in ganzen kWh, Feld 11 in DP 140, und der Wert faengt um Mitternacht
// wieder bei 0 an. Homey Energy braucht einen Zaehler, der nur steigt. Also wird jede
// Zunahme aufaddiert, und ein Ruecksprung beginnt einen neuen Tag.
//
// Ein Ruecksprung zaehlt aber nur dann als neuer Tag, wenn seit dem letzten Tagesbeginn
// auch in Homey ein neuer Tag angefangen hat. Sonst ist er ein Aussetzer - ein Geraet,
// das nach einem Neustart kurz 0 meldet und dann wieder seinen Tageswert -, und der
// Tageswert ginge doppelt in die Summe. Die Uhr des Geraets und die von Homey gehen
// nicht gleich: Springt das Geraet ein paar Minuten vor Homeys Mitternacht zurueck,
// werden diese Minuten verworfen und der Ruecksprung zaehlt, sobald Homey den Tag
// gewechselt hat; springt es danach zurueck, zaehlt er sofort.
//
// Der Zustand ist ein flaches Objekt fuer den Speicher des Geraets:
//   summe     fortlaufende Summe (in der Einheit des Zaehlers)
//   letzter   zuletzt angenommener Tageswert, null vor dem ersten
//   tagStart  Homeys Datum ("YYYY-MM-DD"), an dem der laufende Zaehltag begann

/**
 * @param {{summe?: number, letzter?: number|null, tagStart?: string|null}|null} zustand
 * @param {number} wert     der gemeldete Tageswert
 * @param {string} heute    Homeys heutiges Datum, "YYYY-MM-DD"
 * @returns {{zustand: object, geaendert: boolean, ereignis: 'start'|'zunahme'|'neuer_tag'|'aussetzer'|'gleich'|'ungueltig'}}
 */
function fortschreiben(zustand, wert, heute) {
  const alt = {
    summe:    Number.isFinite(zustand?.summe) ? zustand.summe : 0,
    letzter:  Number.isFinite(zustand?.letzter) ? zustand.letzter : null,
    tagStart: typeof zustand?.tagStart === 'string' ? zustand.tagStart : null,
  };
  if (!Number.isFinite(wert) || wert < 0) return { zustand: alt, geaendert: false, ereignis: 'ungueltig' };

  // Der erste Wert ist ein Stand, kein Verbrauch: was davor an diesem Tag lief, weiss
  // niemand, und es zaehlte sonst als ein einziger Sprung.
  if (alt.letzter === null) {
    return { zustand: { ...alt, letzter: wert, tagStart: heute }, geaendert: true, ereignis: 'start' };
  }
  if (wert === alt.letzter) return { zustand: alt, geaendert: false, ereignis: 'gleich' };
  if (wert > alt.letzter) {
    return { zustand: { ...alt, summe: alt.summe + (wert - alt.letzter), letzter: wert }, geaendert: true, ereignis: 'zunahme' };
  }
  if (alt.tagStart !== heute) {
    return { zustand: { summe: alt.summe + wert, letzter: wert, tagStart: heute }, geaendert: true, ereignis: 'neuer_tag' };
  }
  return { zustand: alt, geaendert: false, ereignis: 'aussetzer' };
}

module.exports = { fortschreiben };
