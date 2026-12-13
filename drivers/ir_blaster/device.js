'use strict';

const BaseTuyaDevice = require('../../lib/BaseTuyaDevice');
const { lesePulse, beschreibePulse } = require('../../lib/irPulses');

// ── Tuya IR blaster (category wnykq) DP map ─────────────────────────────────
//
//   DP 201  string  ir_send        — commands go here, as a JSON string
//   DP 202  raw     ir_study_code  — a code the blaster just learned
//   DP 101  int     temp_current   — these boxes usually carry a sensor
//   DP 102  int     humidity_value
//
// In this, the older format, everything goes through DP 201, and it is one of
// three commands (the newer format is further down):
//
//   {"control":"study"}                       enter learning mode
//   {"control":"study_exit"}                  leave it again
//   {"control":"send_ir","type":0,"head":"",
//    "key1":"1<base64>"}                      blast a learned code
//
// The learned code itself needs no decoding. It is a base64 container of
// little-endian 16-bit microsecond durations, pulse first — but the blaster
// replays exactly what it recorded, so the app only has to hand the same string
// back. That is why this driver has no codec: it would be a second place to get
// the timings wrong, and it would buy nothing.
//
// The leading "1" on key1 is not part of the code. It is a one-character format
// marker the firmware expects in front of a learned code; codes from Tuya's own
// library use "0" and carry a hex "head" instead. Learned codes are stored here
// without it, and it is put back on the way out.
//
// ── The second command format (DP 1-13) ─────────────────────────────────────
//
// Newer blasters, the IR+RF controllers among them, ignore DP 201 altogether.
// They take the same three commands as single data points - tinytuya calls this
// control type 2:
//
//   DP 1   enum    mode           study / study_exit / study_key / send_ir
//   DP 2   raw     study_code     a code the blaster just learned
//   DP 7   raw     key_study      the learned code to send, without the "1"
//   DP 13  int     type           0
//
// Sending a learned code is {1: "study_key", 7: <base64>, 13: 0} in one packet.
//
// Neither family answers a status request until it has been sent a command, so
// the format cannot be read off a silent device. It is recognised the way
// tinytuya does it: "study_exit" goes out in both formats, and whichever data
// point comes back says which one it was. Learning sends both anyway, and the DP
// the code arrives on settles it as well. The setting "Command format" overrides
// all of this for a device that answers neither.

const SENSOR_PROFILE = [
  { settingKey: 'dp_temperature', capability: 'measure_temperature', teiler: 'temp_scale'     },
  { settingKey: 'dp_humidity',    capability: 'measure_humidity',    teiler: 'humidity_scale' },
];

const OPTIONAL_CAPABILITIES = SENSOR_PROFILE.map(({ settingKey, capability }) => ({
  setting: settingKey, capability,
}));

// Eine Grenze, damit ein Geraet, das sich verschluckt, nicht den Geraetespeicher
// vollschreibt. Wer hundert Tasten angelernt hat, hat eine Fernbedienung
// nachgebaut; wer mehr braucht, legt ein zweites Geraet an.
const MAX_CODES = 100;

// Wie oft und wie dicht eine Taste hoechstens wiederholt werden darf. Die Grenzen
// stehen nicht da, weil mehr schaedlich waere, sondern weil eine Flow-Karte
// zurueckkehren muss: zehn Sendungen mit je einer Sekunde Abstand sind zehn
// Sekunden, in denen der Flow steht, und das ist das Aeusserste, was vertretbar ist.
const MAX_WIEDERHOLUNGEN = 10;
const MAX_ABSTAND_MS     = 1000;

// Die zwei Befehlsformate, siehe oben. Die Werte sind die der Einstellung
// ir_command_format; "auto" und eine fehlende Einstellung (Geraete von vor 1.0.298)
// heissen beide: erkennen.
const FORMAT_JSON = 'json201';
const FORMAT_DP1  = 'dp1';
const TYP2 = { modus: 1, lerncode: 2, code: 7, codetyp: 13 };
const TYP2_MODI = ['send_ir', 'study', 'study_exit', 'study_key'];

// Wie lange nach dem doppelten "study_exit" auf eine Antwort gewartet wird.
const ERKENNUNG_MS = 2000;

class IrBlasterDevice extends BaseTuyaDevice {
  async onInit() {
    this.log('IR blaster initialized:', this.getName());

    this._lernName  = null;
    this._lernTimer = null;
    this._erkennung = null;
    this._erkennungVergeblich = false;

    await this._baseInit();
    const gemerkt = this.getStoreValue('irFormat');
    this._erkanntesFormat = [FORMAT_JSON, FORMAT_DP1].includes(gemerkt) ? gemerkt : null;
    // Der zuletzt gesehene Lerncode, aus dem Geraetespeicher - siehe _handleDps.
    this._letzterCode = String(this._lastDps?.[String(this.getSetting('dp_ir_study'))] || '').trim();
    await this._syncOptionalCapabilities(OPTIONAL_CAPABILITIES);

    this._triggerDeviceConnected    = this.homey.flow.getDeviceTriggerCard('ir_device_connected');
    this._triggerDeviceDisconnected = this.homey.flow.getDeviceTriggerCard('ir_device_disconnected');
    this._triggerDpChanged          = this.homey.flow.getDeviceTriggerCard('ir_dp_changed');
    this._triggerCodeLearned        = this.homey.flow.getDeviceTriggerCard('ir_code_learned');

    await this._connect();
  }

  // ── The stored codes ──────────────────────────────────────────────────────

  /** @returns {Object<string,string>} name -> base64 code */
  _codes() {
    const gespeichert = this.getStoreValue('irCodes');
    return (gespeichert && typeof gespeichert === 'object') ? gespeichert : {};
  }

  /** The names a flow card can offer, newest last so the list stays stable. */
  codeNames() {
    return Object.keys(this._codes()).sort((a, b) => a.localeCompare(b));
  }

  /**
   * Die Liste fuer die Auswahlfelder in den Flow-Karten.
   *
   * @param {string} query
   * @returns {Array<{name: string}>}
   */
  codeAutocomplete(query) {
    const suche = String(query || '').trim().toLowerCase();
    return this.codeNames()
      .filter((name) => !suche || name.toLowerCase().includes(suche))
      .map((name) => ({ name }));
  }

  async _speichereCode(name, code) {
    const codes = this._codes();
    if (!(name in codes) && Object.keys(codes).length >= MAX_CODES) {
      throw new Error(`This blaster already holds ${MAX_CODES} codes. `
        + 'Delete one with "Forget an IR code" before learning another.');
    }
    codes[name] = code;
    await this.setStoreValue('irCodes', codes);
  }

  /** Loescht einen gespeicherten Code. Gibt zurueck, ob es ihn gab. */
  async forgetCode(name) {
    const codes = this._codes();
    if (!(name in codes)) return false;
    delete codes[name];
    await this.setStoreValue('irCodes', codes);
    this._appLog(`Forgot IR code "${name}"`, 'info');
    return true;
  }

  // ── Sending ───────────────────────────────────────────────────────────────

  /**
   * Die Nummer des Befehlsdatenpunkts fuer das DP-201-Format.
   *
   * @param {boolean} [pflicht]  false: null statt eines Fehlers, fuer den Fall, dass
   *   das Format noch nicht feststeht und das andere es auch tut.
   */
  _sendeDp(pflicht = true) {
    const dp = this.getSetting('dp_ir_send');
    if (!dp || dp <= 0) {
      if (!pflicht) return null;
      throw new Error('This blaster has no command data point configured. '
        + 'Set DP IR Send in its advanced settings — it is 201 on most of them.');
    }
    return dp;
  }

  // ── Command format ────────────────────────────────────────────────────────

  /** FORMAT_JSON, FORMAT_DP1, oder null, solange es nicht feststeht. */
  _format() {
    const gewaehlt = this.getSetting('ir_command_format');
    if (gewaehlt === FORMAT_JSON || gewaehlt === FORMAT_DP1) return gewaehlt;
    return this._erkanntesFormat || null;
  }

  /**
   * Haelt fest, welches Format das Geraet gerade verraten hat.
   *
   * Auch wenn die Einstellung ein Format vorgibt, wird es gemerkt - aber nur bei
   * "auto" ins Protokoll geschrieben, und mit einem Hinweis, wenn die Vorgabe dem
   * widerspricht, was das Geraet meldet.
   *
   * @param {string} format
   * @param {string} grund
   */
  _formatGesehen(format, grund) {
    const gewaehlt = this.getSetting('ir_command_format');
    if ((gewaehlt === FORMAT_JSON || gewaehlt === FORMAT_DP1) && gewaehlt !== format
      && !this._widerspruchGemeldet) {
      this._widerspruchGemeldet = true;
      this._appLog(`This blaster ${grund}, which belongs to the ${format === FORMAT_DP1
        ? 'DP 1–13' : 'DP 201'} command format, but "Command format" is set to the other one. `
        + 'If it does not react to commands, set "Command format" to "Detect automatically".',
      'warn');
    }
    if (this._erkanntesFormat === format) return;
    this._erkanntesFormat = format;
    this._erkennungVergeblich = false;
    this.setStoreValue('irFormat', format).catch(() => {});
    if (gewaehlt !== FORMAT_JSON && gewaehlt !== FORMAT_DP1) {
      this._appLog(`Command format recognised: ${format === FORMAT_DP1
        ? 'DP 1–13 (newer blasters)' : 'DP 201 (JSON commands)'} — the blaster ${grund}`, 'info');
    }
  }

  /**
   * Schickt "study", "study_exit" in dem Format, das das Geraet versteht - oder in
   * beiden, solange das nicht feststeht. Ein Geraet ignoriert das fremde Format; das
   * doppelte "study_exit" ist genau, womit tinytuya die Familie erkennt.
   *
   * @param {string} modus
   */
  async _modusSenden(modus) {
    const format = this._format();
    if (format === FORMAT_JSON) {
      await this._set(this._sendeDp(), JSON.stringify({ control: modus }));
      return;
    }
    if (format === FORMAT_DP1) {
      await this._set(TYP2.modus, modus);
      return;
    }
    // Beide. Scheitert nur eines, war es das, das dieses Geraet ohnehin nicht nimmt.
    const dp = this._sendeDp(false);
    const ergebnisse = await Promise.allSettled([
      dp ? this._set(dp, JSON.stringify({ control: modus })) : Promise.resolve(),
      this._set(TYP2.modus, modus),
    ]);
    const fehler = ergebnisse.filter((e) => e.status === 'rejected');
    if (fehler.length === ergebnisse.length) throw fehler[0].reason;
  }

  /**
   * Findet das Format heraus, bevor ein Code hinausgeht.
   *
   * Ein Code in beiden Formaten waere bei einem Geraet, das beide nimmt, zweimal
   * gesendet - bei einer Ein/Aus-Taste genau falsch. Also vorher fragen: "study_exit"
   * in beiden Formaten, dann eine Abfrage, und was in ERKENNUNG_MS zurueckkommt,
   * entscheidet (_handleDps). Kommt nichts, geht es im DP-201-Format hinaus wie vor
   * 1.0.298, mit einem Hinweis - einmal, nicht bei jeder Taste.
   *
   * @returns {Promise<string>}
   */
  async _formatErkennen() {
    if (this._erkennungVergeblich) return FORMAT_JSON;
    if (this._erkennung) return this._erkennung;
    this._erkennung = (async () => {
      await this._modusSenden('study_exit').catch(() => {});
      await new Promise((r) => setTimeout(r, 300));
      if (!this._erkanntesFormat) await Promise.resolve(this.pollNow()).catch(() => {});
      const bis = Date.now() + ERKENNUNG_MS;
      while (!this._erkanntesFormat && Date.now() < bis) {
        await new Promise((r) => setTimeout(r, 100));
      }
      if (this._erkanntesFormat) return this._erkanntesFormat;
      this._erkennungVergeblich = true;
      this._appLog('Could not tell which command format this blaster uses: it answered '
        + 'neither. Sending in the DP 201 format. If the blaster does not react, set '
        + '"Command format" to "DP 1–13" in its advanced settings.', 'warn');
      return FORMAT_JSON;
    })();
    try {
      return await this._erkennung;
    } finally {
      this._erkennung = null;
    }
  }

  /** Mehrere Datenpunkte in einem Paket - das DP-1-13-Format braucht das zum Senden. */
  async _setMehrere(dpsObj) {
    if (!this._conn) throw new Error('Device not connected');
    this._conn.setCommandGap?.(this.getSetting('command_gap_ms') ?? 100);
    return this._conn.setMultiple(dpsObj);
  }

  /**
   * Das Paket, mit dem ein angelernter Code losgeschickt wird.
   *
   * @param {string} code  Der Code, wie er angelernt wurde - ohne Formatzeichen.
   * @returns {string}
   */
  static sendePaket(code) {
    return JSON.stringify({ control: 'send_ir', type: 0, head: '', key1: `1${code}` });
  }

  /**
   * Dasselbe im DP-1-13-Format, wie tinytuya es schickt: ohne das Formatzeichen.
   *
   * @param {string} code
   * @returns {Object<string,*>}
   */
  static sendePaketDp1(code) {
    return { [TYP2.modus]: 'study_key', [TYP2.codetyp]: 0, [TYP2.code]: code };
  }

  /**
   * Sends a code that was learned earlier and saved under a name.
   *
   * @param {string} name
   * @param {{wiederholungen?: number, abstandMs?: number}} [opts]
   */
  async sendSavedCode(name, opts = {}) {
    const code = this._codes()[name];
    if (!code) {
      throw new Error(`No IR code saved as "${name}" on this blaster. `
        + `Saved codes: ${this.codeNames().join(', ') || 'none yet'}.`);
    }
    await this.sendRawCode(code, opts);
  }

  /**
   * Sends a code verbatim — for a code pasted in from somewhere else.
   *
   * @param {string} code
   * @param {{wiederholungen?: number, abstandMs?: number}} [opts]
   */
  async sendRawCode(code, opts = {}) {
    const sauber = String(code || '').trim();
    if (!sauber) throw new Error('No IR code given.');

    // Geprueft, bevor es hinausgeht. Ein Code, der sich nicht als Aufnahme lesen
    // laesst, kann auch der Blaster nicht senden - er verwirft ihn wortlos, und der
    // Flow meldet Erfolg. Lieber hier ein Fehler mit dem Grund.
    const { fehler } = lesePulse(sauber);
    if (fehler) throw new Error(`That is not a usable IR code: ${fehler}.`);

    const format = this._format() || await this._formatErkennen();
    const dp   = format === FORMAT_JSON ? this._sendeDp() : null;
    const paket = IrBlasterDevice.sendePaket(sauber);
    const wdh  = Math.max(1, Math.min(MAX_WIEDERHOLUNGEN,
      Math.round(Number(opts.wiederholungen) || 1)));
    const gap  = Math.max(0, Math.min(MAX_ABSTAND_MS,
      Math.round(Number(opts.abstandMs) || 0)));

    for (let i = 0; i < wdh; i++) {
      if (format === FORMAT_DP1) await this._setMehrere(IrBlasterDevice.sendePaketDp1(sauber));
      else await this._set(dp, paket);
      if (i < wdh - 1 && gap > 0) await new Promise((r) => setTimeout(r, gap));
    }
  }

  // ── Learning ──────────────────────────────────────────────────────────────

  /**
   * Bringt den Blaster in den Lernmodus und legt fest, wie der naechste Code heisst.
   *
   * Die Karte wartet nicht auf den Code. Eine Flow-Karte, die stehen bleibt, bis
   * jemand eine Fernbedienung gefunden und darauf gedrueckt hat, laeuft in Homeys
   * Zeitgrenze - der Code kommt darum als Ausloeser zurueck, nicht als Rueckgabe.
   *
   * @param {string} [name]
   */
  async startLearning(name) {
    // Zuerst hinaus, dann hinein. Ein Blaster, den ein abgebrochener Versuch im
    // Lernmodus zurueckgelassen hat, nimmt ein zweites "study" nicht an - er ist ja
    // schon drin -, und dann wartet der Benutzer auf einen Code, der nie kommt.
    // Steht das Format nicht fest, geht beides in beiden Formaten hinaus; der
    // Datenpunkt, auf dem der Code ankommt, entscheidet dann.
    await this._modusSenden('study_exit');
    await new Promise((r) => setTimeout(r, 300));
    await this._modusSenden('study');

    this._lernName = String(name || '').trim() || null;
    clearTimeout(this._lernTimer);
    const frist = Math.max(5, Number(this.getSetting('learn_timeout') ?? 30));
    this._lernTimer = setTimeout(() => {
      this._lernTimer = null;
      this._lernName  = null;
      this._appLog(`No IR code arrived within ${frist} seconds — learning mode switched off `
        + 'again. Point the remote at the blaster from close up and try once more.', 'warn');
      this.stopLearning().catch(() => {});
    }, frist * 1000);

    this._appLog(this._lernName
      ? `Learning mode on — the next code will be saved as "${this._lernName}"`
      : 'Learning mode on', 'info');
  }

  /** Leaves learning mode, whether or not a code arrived. */
  async stopLearning() {
    clearTimeout(this._lernTimer);
    this._lernTimer = null;
    this._lernName  = null;
    await this._modusSenden('study_exit');
  }

  /**
   * Ein Code ist angekommen.
   *
   * @param {string} code
   */
  async _codeAngekommen(code) {
    const { pulse, fehler, warnung } = lesePulse(code);

    // Eine kaputte Aufnahme wird nicht gespeichert — und der Lernmodus bleibt an.
    // Wer zu schwach gedrueckt hat, drueckt einfach nochmal, statt den Flow erneut
    // auszuloesen; die Frist laeuft ja weiter und holt den Blaster notfalls heraus.
    if (fehler) {
      this._appLog(`The IR code that arrived is unusable — ${fehler}. Still listening: `
        + 'press the button again, holding the remote closer and pressing firmly. If it '
        + "keeps arriving damaged, the remote's batteries are the usual cause.", 'warn');
      return;
    }

    const lief = this._lernTimer !== null;
    const name = this._lernName
      || `code_${Object.keys(this._codes()).length + 1}`;

    clearTimeout(this._lernTimer);
    this._lernTimer = null;
    this._lernName  = null;

    let gespeichert = true;
    try {
      await this._speichereCode(name, code);
    } catch (err) {
      gespeichert = false;
      this._appLog(`IR code received but not saved: ${err.message}`, 'warn');
    }

    // Immer ausgeschrieben. Wer den Code anderswo braucht - in einem zweiten Flow,
    // in einer anderen App -, findet ihn so im Protokoll, ohne dass ein Auslöser
    // laufen musste. Dazu die Gestalt der Aufnahme: sie sagt ohne Decoder, was fuer
    // eine Fernbedienung das war, und steht damit in jedem Fehlerbericht.
    this._appLog(`IR code received${gespeichert ? ` and saved as "${name}"` : ''} — `
      + `${beschreibePulse(pulse)}${warnung ? `. Careful: ${warnung}` : ''}: ${code}`,
    'info', true);

    this._triggerCodeLearned.trigger(this, { name, code }).catch(() => {});

    // Nur wenn wir selbst den Lernmodus eingeschaltet haben, schalten wir ihn auch
    // wieder aus. Hat jemand am Geraet gelernt, gehoert der Modus ihm.
    if (lief) await this.stopLearning().catch(() => {});
  }

  // ── DPS handling ───────────────────────────────────────────────────────────

  async _handleDps(dps, meta = {}) {
    const settings = this.getSettings();
    let changed = false;

    for (const [dpStr, rawValue] of Object.entries(dps)) {
      const dp = parseInt(dpStr, 10);

      // Woran sich das Befehlsformat verraten kann - vor allem anderen, auch vor der
      // Gleichheitspruefung: das Echo eines "study_exit" ist oft derselbe Wert wie
      // beim letzten Mal, und gerade auf dieses Echo wartet _formatErkennen.
      //
      // DP 2 nur als Zeichenkette, die sich als Aufnahme lesen laesst. Auf DP 2 hat
      // der Woox R7246 seinen Temperaturfuehler, und eine Zahl ist kein Lerncode.
      const format = this._format();
      const dp1Lerncode = dp === TYP2.lerncode
        && format !== FORMAT_JSON && typeof rawValue === 'string'
        && rawValue.trim() !== '' && !lesePulse(rawValue.trim()).fehler;
      if (dp === TYP2.modus && TYP2_MODI.includes(rawValue)) {
        this._formatGesehen(FORMAT_DP1, `reported "${rawValue}" on DP 1`);
      } else if (dp1Lerncode) {
        this._formatGesehen(FORMAT_DP1, 'delivered a learned code on DP 2');
      } else if (dp === 201 || (dp === settings.dp_ir_send && dp > 0 && dp !== TYP2.modus)
        || (dp === 202 && typeof rawValue === 'string')) {
        this._formatGesehen(FORMAT_JSON, `reported DP ${dp}`);
      }

      // Der Lerndatenpunkt vor der Gleichheitspruefung: wer dieselbe Taste zweimal
      // anlernt, schickt zweimal denselben Code, und die Pruefung auf "hat sich
      // geaendert" wuerde den zweiten verschlucken - also genau den Fall, in dem
      // jemand gerade wartet.
      //
      // Aber nur, was der Blaster von sich aus meldet. Die Antwort auf eine Abfrage
      // wiederholt den zuletzt gelernten Code - jede wurde als neuer "code_N" gespeichert,
      // bis zur Grenze von hundert, und auch beim echten Lernen kam der Code 500 ms spaeter
      // mit der Folgeabfrage ein zweites Mal. Waehrend wir selbst lernen, gilt auch eine
      // Antwort, aber nur mit einem anderen Code als dem zuletzt gesehenen: sonst wuerde
      // ausgerechnet der alte unter dem neuen Namen gespeichert.
      if ((settings.dp_ir_study > 0 && dp === settings.dp_ir_study) || dp1Lerncode) {
        const code = String(rawValue || '').trim();
        if (code) {
          this._lastDps[dpStr] = rawValue;
          const neu = meta.isPush || (this._lernTimer !== null && code !== this._letzterCode);
          this._letzterCode = code;
          if (neu) {
            changed = true;
            await this._codeAngekommen(code);
          }
        }
        continue;
      }

      if (this._lastDps[dpStr] === rawValue) continue;
      this._lastDps[dpStr] = rawValue;
      changed = true;

      this._triggerDpChanged
        .trigger(this, { dp: dpStr, value: String(rawValue) })
        .catch(() => {});

      // Der Befehlsdatenpunkt spiegelt zurueck, was zuletzt hingeschickt wurde. Das
      // ist kein Zustand, sondern ein Echo.
      if ((settings.dp_ir_send > 0 && dp === settings.dp_ir_send)
        || (this._format() === FORMAT_DP1
          && [TYP2.modus, TYP2.code, TYP2.codetyp].includes(dp))) {
        this.log(`Command echo on DP ${dp}:`, rawValue);
        continue;
      }

      const entry = SENSOR_PROFILE.find((e) => settings[e.settingKey] > 0
        && dp === settings[e.settingKey]);
      if (!entry) {
        this.log(`Unmapped DP ${dp}:`, rawValue);
        continue;
      }
      if (!this.hasCapability(entry.capability)) continue;
      // Ein Wahrheitswert ist keine Messung. Number(true) ist 1, und ohne diese
      // Sperre stuende auf der Kachel 1 Grad. Der Fall ist nicht erfunden: der Woox
      // R7246 fuehrt auf DP 101 den Displayschalter und seinen Sensor auf 2 und 12 -
      // wer ihn ohne Cloud-Suche anlernt, bekommt genau unsere Vorgabe 101 auf einen
      // Schalter gelegt.
      if (typeof rawValue === 'boolean') {
        this._boolGewarnt = this._boolGewarnt || new Set();
        if (!this._boolGewarnt.has(entry.settingKey)) {
          this._boolGewarnt.add(entry.settingKey);
          this._appLog(`Data point ${dp} reports true/false, not a number, so it is not the `
            + `${entry.capability.replace('measure_', '')} sensor. Left alone. Some blasters `
            + 'put a display switch there and their sensor elsewhere — check the data point '
            + 'numbers in this device\'s advanced settings, or run Cloud Lookup, which finds '
            + 'them by name.', 'warn');
        }
        continue;
      }
      const roh = Number(rawValue);
      if (!Number.isFinite(roh)) continue;
      await this.setCapabilityValue(entry.capability, roh / this._teiler(entry.teiler, roh))
        .catch(() => {});
    }

    if (changed) {
      this._scheduleStoreSave();
      this._writeDpSnapshot();
    }
  }

  /**
   * Der Teiler fuer Temperatur und Feuchte.
   *
   * Dieselbe Frage wie beim Luftguetemonitor, und dieselbe Antwort: das gemeldete
   * Geraet schickt 238 fuer 23,8 Grad und 63 fuer 63 %, also im selben Paket einmal
   * Zehntel und einmal nicht. Ein fester Teiler fuer beide waere bei einem der
   * beiden falsch.
   *
   * @param {string} key
   * @param {number} roh
   * @returns {number}
   */
  _teiler(key, roh) {
    const gesetzt = String(this.getSetting(key) ?? 'auto');
    if (gesetzt !== 'auto') {
      const n = Number(gesetzt);
      return Number.isFinite(n) && n !== 0 ? n : 1;
    }
    if (key === 'temp_scale')     return (roh > 80 || roh < -40) ? 10 : 1;
    if (key === 'humidity_scale') return roh > 100 ? 10 : 1;
    return 1;
  }

  // ── Settings ──────────────────────────────────────────────────────────────

  /** Die Skalen stehen hier im DP-Profil, nicht in getScaleMaps() - siehe BaseTuyaDevice. */
  _umrechnungen() {
    return SENSOR_PROFILE.filter((e) => e.teiler).map((e) => [e.settingKey, e.teiler]);
  }

  async onSettings({ changedKeys }) {
    const connectionKeys = ['ip', 'device_id', 'local_key', 'version'];
    if (changedKeys.some((k) => connectionKeys.includes(k))) {
      await this._connect();
      return;
    }
    if (changedKeys.includes('ir_command_format')) {
      // Wer zurueck auf "auto" stellt, bekommt eine neue Erkennung beim naechsten Code.
      this._erkennungVergeblich = false;
      this._widerspruchGemeldet = false;
    }
    if (changedKeys.includes('polling_interval'))   this._startPolling();
    if (changedKeys.includes('reconnect_interval')) this._startAutoReconnect();
    if (this._touchesOptional(changedKeys, OPTIONAL_CAPABILITIES)) {
      await this._syncOptionalCapabilities(OPTIONAL_CAPABILITIES);
    }
  }

  async _onDeleted() {
    clearTimeout(this._lernTimer);
    this._lernTimer = null;
  }
}

module.exports = IrBlasterDevice;
