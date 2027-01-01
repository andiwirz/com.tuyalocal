'use strict';

const Homey          = require('homey');
const TuyaConnection = require('./TuyaConnection');
const SubDeviceConnection = require('./SubDeviceConnection');
const { leseWerteliste, hatZuordnung, rohZuId } = require('./utils.js');

const SNAPSHOT_DEBOUNCE_MS  = 3000;   // persist dp_snapshot max once per 3 s
// Obergrenze fuer den gesamten dp_snapshot, in Zeichen des JSON.
//
// Gemeldet von Michel Helsdingen aus seiner eigenen Tuya-App: sein Geraeteregister trug
// die vollstaendige DP-Spezifikation mit, 88 % eines 110-KB-Blobs, und war damit zu gross
// fuer Homeys App-Einstellungen. Das Schreiben scheiterte wortlos, nach einem Neustart
// war das Register leer und jedes Geraet sah tot aus.
//
// Uns kann das nicht so weh tun - dp_snapshot ist Diagnose, kein Register, und Homey
// verwaltet unsere Geraete selbst. Aber die Form ist dieselbe: alle Live-DPs samt rawMeta
// jedes Geraets in einem Schluessel, ohne Grenze. 64 KB liegt deutlich unter dem, woran
// es bei ihm scheiterte, und reicht fuer weit mehr Geraete, als jemand betreibt.
const SNAPSHOT_MAX_CHARS   = 64 * 1024;
// Wie viele Untergeraete eines Gateways gemerkt werden. Ein Tuya-Gateway traegt in der
// Praxis selten mehr als ein paar Dutzend; die Grenze ist da, damit ein gespraechiges
// nicht den ganzen Schnappschuss fuellt.
const MAX_CIDS             = 40;
const STORE_MIN_INTERVAL_MS = 300000; // write lastDps store at most once per 5 min
// Wie oft last_seen hoechstens geschrieben wird. Es ist eine Geraeteeinstellung, und
// geschrieben wurde sie bei jedem Datenpaket - bei einem Stecker, der seine Leistung
// alle paar Sekunden meldet, also alle paar Sekunden. Verbinden und Trennen schreiben
// weiterhin sofort.
const LAST_SEEN_MS          = 60000;
// Abfragetakt 0: wie oft trotzdem der Takt fuer die berechnete Energie laeuft. Derselbe
// Wert wie die Vorgabe des Abfragetakts.
const LOKALER_TAKT_MS       = 30000;
// Wie lange nach einem Befehl abweichende Meldungen des Geraets zurueckgehalten werden.
const AUSSTEHEND_MS         = 5000;
// Wie lange ein Geraet Zeit hat, einen Befehl mit einer Meldung seines DPs zu
// beantworten, bevor das Protokoll ihn als unbestaetigt fuehrt - siehe _befehlBeobachten.
const BESTAETIGUNG_MS       = 10000;

// Muss mit der Vorgabe von command_gap_ms in app.json uebereinstimmen. Sie steht
// hier ein zweites Mal, weil ein Geraet seine eigene Manifest-Vorgabe nicht lesen
// kann und Homey sie bei bereits eingerichteten Geraeten nicht nachtraegt.
const DEFAULT_COMMAND_GAP_MS = 100;
// Wie lange die Verbindungs-Spur nach jedem Verbindungsaufbau mitschreibt. Lang genug
// fuer den ersten Herzschlag der Bibliothek (alle 10 s) und die erste Abfrage danach.
const SPUR_MS = 20000;
// Wie lange getSetting nach onSettings noch die neuen Werte liefert - siehe
// _umhuelleOnSettings. Homey speichert unmittelbar danach; die Frist deckt nur, was
// onSettings angestossen hat und kurz darauf liest.
const NEUE_EINSTELLUNGEN_MS = 10000;
// Aendert sich eine davon, verbindet der Treiber in onSettings ohnehin neu.
const VERBINDUNGS_SCHLUESSEL = ['ip', 'device_id', 'local_key', 'version', 'sub_device_cid'];

/**
 * Shared base for all Tuya Local device drivers.
 *
 * Provides: connect/reconnect lifecycle, polling with watchdog, debounced
 * persistence (dp_snapshot, lastDps store), logging helpers, optional-capability
 * sync, enum-option sync, and capability migration helpers.
 *
 * Subclass contract
 * ─────────────────
 * 1. Call  `await this._baseInit()`  at the top of onInit.
 * 2. Set   `this._triggerDeviceConnected` and `this._triggerDeviceDisconnected`
 *    before calling  `await this._connect()`.
 * 3. Implement  `async _handleDps(dps, meta)`  — called on every incoming data
 *    packet. `meta.isPush` is true when the packet was an unsolicited report from
 *    the device rather than a reply to our own GET/refresh.
 * 4. Override   `_onConnected()`         — driver-specific state reset per connect.
 * 5. Override   `async _onPollTick()`    — extra work per poll tick (e.g. energy integration).
 * 6. Override   `async _onDeleted()`     — driver-specific timer/state cleanup.
 */
class BaseTuyaDevice extends Homey.Device {

  // ── Init helper ─────────────────────────────────────────────────────────────

  async _baseInit() {
    this._umhuelleOnSettings();
    this._conn                  = null;
    this._pollTimer             = null;
    this._pollIntervalMs        = 0;
    this._lastDps               = {};
    this._pendingDps            = {};  // fake-state: { dp: { value, time } }
    this._offeneBefehle         = {};  // gesendet, noch ohne Meldung: { dp: { wert, vorher, timer } }
    this._gemeldeteWerte        = {};  // was das Geraet auf dieser Verbindung je DP zuletzt meldete
    this._unbestaetigtGemeldet  = new Set();  // DPs, fuer die das auf dieser Verbindung schon im Protokoll steht
    this._capOptCache           = {};  // last-set capabilityOptions per capability
    this._dataQueue             = Promise.resolve();
    this._lastRawMeta           = null;
    this._lastDataTime          = null;
    this._connecting            = false;
    this._snapshotDebounceTimer = null;
    this._seenDps               = new Set();  // every DP number this device has ever reported
    this._seenDirty             = false;
    // Untergeraete hinter einem Gateway. Ein Tuya-Gateway schickt die Werte seiner
    // Zigbee- und Bluetooth-Geraete ueber dieselbe Verbindung wie seine eigenen; das
    // einzige, was sie unterscheidet, ist ein Feld cid im Rohpaket. Diese Kennung
    // stand bisher nur im letzten Paket und war nirgends ablesbar — ohne sie laesst
    // sich ein Untergeraet weder benennen noch ansprechen.
    this._cidSeen               = {};    // cid -> { dps, pakete, zuerst, zuletzt }
    this._seenDebounceTimer     = null;
    this._storeDebounceTimer    = null;
    this._storeLastWriteTime    = 0;   // epoch ms of last successful store write
    this._pushFollowUpTimer     = null;
    this._offlineGraceTimer     = null;
    this._unavailableTimer      = null;
    this._initialGetTimer       = null;
    this._autoReconnectTimer    = null;
    this._gapBackfillTimer      = null;
    this._gapBackfillDone       = false;

    // Subclass sets these before calling _connect():
    this._triggerDeviceConnected    = null;
    this._triggerDeviceDisconnected = null;

    // Restore last known DPS from store — prevents redundant updates on first poll.
    try {
      const stored = this.getStoreValue('lastDps');
      if (stored && typeof stored === 'object') {
        this._lastDps = stored;
      }
    } catch (e) {}
    // Auch ohne gespeicherte Daten. DP Debug listet nur, was im Schnappschuss steht,
    // und ein Geraet, das von sich aus nichts meldet, kam dort nie hinein - gemeldet
    // mit einem IR-Blaster, den man in DP Debug darum gar nicht erst waehlen konnte.
    // So steht es in der Liste, mit "No data received yet".
    this._writeDpSnapshot();

    // Which DP numbers this device has ever reported, and since when we have been
    // watching. Kept apart from lastDps because that one is pruned: drivers delete
    // event DPs from it so the same payload triggers again, which would make the
    // doorbell's ring DP look as though it had never arrived at all.
    try {
      const seen = this.getStoreValue('seenDps');
      if (Array.isArray(seen)) this._seenDps = new Set(seen.map(Number).filter((n) => n > 0));
      // Seed from what is already known, so the record is not empty after an upgrade.
      for (const dp of Object.keys(this._lastDps)) {
        const n = parseInt(dp, 10);
        if (n > 0) this._seenDps.add(n);
      }
      if (!this.getStoreValue('seenSince')) {
        this.setStoreValue('seenSince', Date.now()).catch(() => {});
      }
      if (this._seenDps.size > 0) this._scheduleSeenSave();
    } catch (e) {}

    // Die Untergeraete eines Gateways zurueckholen, statt sie beim Neustart zu
    // vergessen. Sie standen bisher nur im Arbeitsspeicher: nach jedem App-Start war
    // die Liste leer, bis sich jedes Untergeraet von selbst wieder meldete — und ein
    // Heizkoerperthermostat schweigt auch mal eine halbe Stunde. Ein Meldender sah
    // sein Bluetooth-Geraet nach einer Aktualisierung verschwinden und schloss
    // daraus, es sei nicht mehr erreichbar. Genau der falsche Schluss, und ich hatte
    // ihm selbst gesagt, dass eine leere Liste diese Bedeutung habe.
    try {
      const gemerkt = (this.homey.settings.get('dp_snapshot') || {})[this.getData().id];
      if (gemerkt?.cids && typeof gemerkt.cids === 'object') this._cidSeen = gemerkt.cids;
    } catch (e) {}

    this._ensureCommandGapSetting(2000);

    this._startAutoReconnect();
  }

  /**
   * Traegt command_gap_ms nach, wo Homey es nicht getan hat.
   *
   * Eine Einstellung, die eine spaetere Version hinzufuegt, bekommt ihre Vorgabe aus
   * dem Manifest nur beim Einrichten eines Geraets. Auf allem, was schon existierte,
   * bleibt das Feld leer und getSetting liefert null - das sieht nicht nur kaputt aus,
   * es hiesse ohne Nachtrag auch, dass ausgerechnet der Bestand weiter ohne Abstand
   * sendet.
   *
   * Zweimal versucht, weil ein Schreibvorgang rund um onInit derjenige ist, den Homey
   * am ehesten fallen laesst: einmal kurz nach dem Init, und noch einmal, wenn das
   * Geraet verbunden ist. Nach dem ersten Erfolg ist der Wert gesetzt und beide Wege
   * kehren sofort zurueck.
   *
   * Faengt alles ab. Dies laeuft in _baseInit, und _baseInit wird von jedem Treiber
   * awaited - ein Wurf hier wuerde die Geraeteinitialisierung mitreissen, und das
   * waere ein hoher Preis fuer einen Vorgabewert.
   *
   * @param {number} delayMs 0 = sofort, sonst verzoegert.
   */
  _ensureCommandGapSetting(delayMs = 0) {
    try {
      if (this._gapBackfillDone) return;
      if (this.getSetting('command_gap_ms') != null) { this._gapBackfillDone = true; return; }

      const write = () => {
        this._gapBackfillTimer = null;
        if (this._gapBackfillDone) return;
        if (this.getSetting('command_gap_ms') != null) { this._gapBackfillDone = true; return; }
        this.setSettings({ command_gap_ms: DEFAULT_COMMAND_GAP_MS })
          .then(() => {
            this._gapBackfillDone = true;
            this._appLog(`Minimum gap between commands set to ${DEFAULT_COMMAND_GAP_MS} ms `
              + '(new setting, absent on this device)', 'info');
          })
          .catch((err) => this._appLog(
            `Could not fill in the minimum gap between commands: ${err.message}. `
            + `Commands are spaced by ${DEFAULT_COMMAND_GAP_MS} ms regardless — the field `
            + 'only stays empty until you save a value there yourself.', 'warn'));
      };

      if (!delayMs) { write(); return; }
      if (this._gapBackfillTimer) return;
      this._gapBackfillTimer = this.homey.setTimeout(write, delayMs);
    } catch (err) {
      this._appLog(`Could not fill in the minimum gap between commands: ${err.message}`, 'warn');
    }
  }

  // ── Einstellungen waehrend onSettings ───────────────────────────────────────
  //
  // Homey speichert neue Einstellungen erst, nachdem onSettings zurueckgekehrt ist -
  // wirft es, werden sie gar nicht gespeichert. Bis dahin liefert getSetting die alten.
  // Jeder Treiber reagiert in onSettings aber mit Funktionen, die getSetting lesen: das
  // Neuverbinden nach einer geaenderten IP baute die Verbindung mit der alten auf, die
  // neue galt erst beim naechsten Neuverbinden; ein DP von 0 auf eine Nummer bekam keine Kachel,
  // eine geaenderte Werteliste galt nicht, das Einschaltverhalten des Steckers sandte
  // den vorigen Wert. Der Garagentor- und der Futter-Treiber hatten es bemerkt und lasen
  // newSettings; die anderen 24 nicht, und die gemeinsamen Funktionen hier auch nicht.
  //
  // Darum liefern getSetting und getSettings waehrend onSettings die neuen Werte der
  // geaenderten Schluessel, fuer alle Treiber an einer Stelle. Danach noch hoechstens
  // NEUE_EINSTELLUNGEN_MS lang, denn Homey speichert erst, wenn onSettings zurueck ist,
  // und was es angestossen hat, kann in diesem Moment lesen. Wirft onSettings, gelten
  // sofort wieder die alten - die neuen werden dann nie gespeichert.

  /** Einmal je Geraet, aus _baseInit: legt die Ueberlagerung um das onSettings des Treibers. */
  _umhuelleOnSettings() {
    if (this._onSettingsUmhuellt) return;
    const eigenes = this.onSettings;
    if (typeof eigenes !== 'function') return;
    this._onSettingsUmhuellt = true;
    this.onSettings = async (event = {}) => {
      const neu = {};
      const alle = event.newSettings || {};
      for (const k of event.changedKeys || []) {
        if (Object.prototype.hasOwnProperty.call(alle, k)) neu[k] = alle[k];
      }
      this._neueEinstellungen    = neu;
      this._neueEinstellungenBis = Infinity;
      // Vor dem onSettings des Treibers: manche leeren dort _lastDps.
      const umrechnen = this._rohwerteZumUmrechnen(event.changedKeys || []);
      try {
        const ergebnis = await eigenes.call(this, event);
        await this._verbindungsschalterAnwenden(event.changedKeys || []);
        await this._neuUmrechnen(umrechnen);
        this._neueEinstellungenBis = Date.now() + NEUE_EINSTELLUNGEN_MS;
        return ergebnis;
      } catch (err) {
        this._neueEinstellungen = null;
        throw err;
      }
    };
  }

  /**
   * Drei Verbindungsschalter, die kein Treiber in onSettings behandelt: control_uid,
   * trace_connection_start und lock_protocol. Gelesen wurden sie nur beim
   * Verbindungsaufbau - geaendert griffen sie erst nach einem Neustart der App, einer
   * Flow-Aktion oder einem Ausfall. Gerade das alternative Befehlsformat braucht man
   * aber, waehrend die Verbindung steht: ein Geraet, das Befehle quittiert und nicht
   * ausfuehrt, bleibt ja verbunden.
   *
   * lock_protocol gilt sofort. Die beiden anderen liest erst der Verbindungsaufbau, also
   * wird neu verbunden. Hat sich zugleich eine Verbindungseinstellung geaendert, verbindet
   * der Treiber ohnehin neu und liest dabei alle drei. Wirft nie: ein Fehler hier liesse
   * Homey die neuen Einstellungen gar nicht speichern.
   */
  async _verbindungsschalterAnwenden(changedKeys) {
    try {
      if (changedKeys.some((k) => VERBINDUNGS_SCHLUESSEL.includes(k))) return;
      if (changedKeys.includes('lock_protocol')) {
        this._conn?.setProtocolLocked(this.getSetting('lock_protocol') === true);
      }
      if (changedKeys.includes('control_uid') || changedKeys.includes('trace_connection_start')) {
        this._appLog('Connection setting changed - reconnecting so it applies now', 'info');
        await this._connect();
      }
    } catch (err) {
      this._appLog(`Could not apply the changed connection setting: ${err.message}`, 'warn');
    }
  }

  // ── Eine geaenderte Skala gilt sofort ─────────────────────────────────────
  //
  // Gemeldet mit einem Luftentfeuchter: 18 Grad standen als 1,8 da, der Besitzer
  // stellte den Teiler auf 1 - und nichts geschah. Die Treiber verwerfen jede Meldung,
  // deren Rohwert sich nicht geaendert hat, und rechneten beim Speichern nichts neu.
  // Der neue Teiler galt erst, wenn das Geraet eine andere Temperatur meldete; bei
  // stabilen 18 Grad hiess das Stunden. "Werte aktualisieren" half auch nicht, die
  // Antwort wurde ebenso verworfen. Drei Treiber hatten es selbst bemerkt und baten
  // um neue Werte - was ein Geraet, das Abfragen nicht beantwortet, nie liefert.
  //
  // Jetzt wird der letzte Rohwert der betroffenen DPs beim Speichern neu verrechnet,
  // ohne das Geraet. Welche Einstellung welche DPs umrechnet, sagt getScaleMaps() des
  // Treibers - dieselbe Angabe, mit der Fix It die Skalen prueft.

  /**
   * Paare [DP-Einstellung, Skalen-Einstellung]. Ein Treiber, der seine Skalen anders
   * fuehrt als in getScaleMaps(), ueberschreibt das.
   *
   * @returns {Array<[string, string]>}
   */
  _umrechnungen() {
    let karte = null;
    try { karte = this.driver?.getScaleMaps?.(); } catch (e) {}
    return Object.entries(karte || {})
      .map(([dpKey, ziel]) => [dpKey, typeof ziel === 'string' ? ziel : ziel?.setting])
      .filter(([, skala]) => typeof skala === 'string' && skala);
  }

  /**
   * Die zuletzt gemeldeten Rohwerte der DPs, deren Skala sich aendert.
   *
   * @param {string[]} changedKeys
   * @returns {Object<string, *>}  DP -> Rohwert
   */
  _rohwerteZumUmrechnen(changedKeys) {
    const rohwerte = {};
    try {
      for (const [dpKey, skala] of this._umrechnungen()) {
        if (!changedKeys.includes(skala)) continue;
        const dp = Number(this.getSetting(dpKey));
        if (!(dp > 0)) continue;
        const roh = this._lastDps?.[String(dp)];
        if (roh !== undefined) rohwerte[String(dp)] = roh;
      }
    } catch (e) { /* ein Fehler hier darf das Speichern nicht verhindern */ }
    return rohwerte;
  }

  /**
   * Stellt die Rohwerte erneut zu, mit den neuen Einstellungen. Wirft nie: ein Fehler
   * hier liesse Homey die Einstellungen gar nicht speichern.
   *
   * @param {Object<string, *>} rohwerte  aus _rohwerteZumUmrechnen
   */
  async _neuUmrechnen(rohwerte) {
    const dps = Object.keys(rohwerte || {});
    if (dps.length === 0) return;
    try {
      // Vergessen, sonst verwirft der Treiber sie als unveraendert.
      for (const dp of dps) if (this._lastDps) delete this._lastDps[dp];
      this._dataQueue = this._dataQueue
        .then(() => this._handleDps({ ...rohwerte }, { isPush: false }))
        .catch((err) => this.log('_handleDps error:', err.message));
      await this._dataQueue;
      this._appLog(`Scaling changed - DP ${dps.join(', ')} recalculated from the last reported value`, 'info');
    } catch (err) {
      this._appLog(`Could not apply the changed scaling right away: ${err.message}`, 'warn');
    }
  }

  /** Die neuen Werte aus onSettings, solange sie gelten - sonst null. */
  _offeneEinstellungen() {
    if (!this._neueEinstellungen) return null;
    if (Date.now() > this._neueEinstellungenBis) {
      this._neueEinstellungen = null;
      return null;
    }
    return this._neueEinstellungen;
  }

  getSetting(key) {
    const neu = this._offeneEinstellungen();
    if (neu && Object.prototype.hasOwnProperty.call(neu, key)) return neu[key];
    return super.getSetting(key);
  }

  getSettings() {
    const neu = this._offeneEinstellungen();
    const gespeichert = super.getSettings();
    return neu ? { ...gespeichert, ...neu } : gespeichert;
  }

  /** Was die App selbst schreibt, gilt sofort - auch gegen einen gerade geaenderten Wert. */
  async setSettings(werte) {
    if (this._neueEinstellungen && werte && typeof werte === 'object') {
      for (const k of Object.keys(werte)) delete this._neueEinstellungen[k];
    }
    return super.setSettings(werte);
  }

  // ── Hook methods — override in subclass ─────────────────────────────────────

  /** Called inside the 'connected' handler after common state is reset. */
  _onConnected() {}

  /** Called inside the 'disconnected' handler after common cleanup. */
  _onDisconnected(_reason) {}

  /**
   * Called at the start of every poll-timer tick, before the watchdog / GET.
   * SmartPlug overrides this to run trapezoidal energy integration.
   *
   * Mit Abfragetakt 0 laeuft der Takt fuer Treiber, die das hier ueberschreiben,
   * trotzdem - alle LOKALER_TAKT_MS, mit abfragen: false. Dann darf der Treiber nichts
   * beim Geraet anfragen; der Besitzer hat das Abfragen abgeschaltet.
   *
   * @param {{abfragen: boolean}} [takt]
   */
  async _onPollTick(_takt = { abfragen: true }) {}

  /** Called at the end of onDeleted(), after common cleanup. */
  async _onDeleted() {}

  // ── Logging ─────────────────────────────────────────────────────────────────

  /**
   * @param {boolean} [keep] Gehoert in den Support-Bericht, auch wenn es nur info ist.
   *   Der Bericht fuehrte bisher nur Warnungen und Fehler - "Connected" fiel damit
   *   heraus, und ein Bericht, der Ausfaelle zeigt, aber nicht was dazwischen war,
   *   laesst die wichtigste Frage offen: kommt das Geraet ueberhaupt herein.
   */
  _appLog(message, level = 'info', keep = false) {
    this.log(message);
    try { this.homey.app.addLog(this.getName(), message, level, keep); } catch (e) {}
  }

  // ── Status helpers ──────────────────────────────────────────────────────────

  /**
   * Haelt fest, wann das Geraet zuletzt etwas geschickt hat, und schreibt es hoechstens
   * alle LAST_SEEN_MS in die Einstellungen - mit dem Zeitpunkt des letzten Pakets, auch
   * wenn das in die Wartezeit faellt. Mit sofort (Verbinden, Trennen) gleich.
   */
  _updateLastSeen(sofort = false) {
    this._zuletztGesehen = Date.now();
    const seit = Date.now() - (this._lastSeenGeschrieben || 0);
    if (sofort || seit >= LAST_SEEN_MS) {
      clearTimeout(this._lastSeenTimer);
      this._lastSeenTimer = null;
      this._schreibeLastSeen();
      return;
    }
    if (this._lastSeenTimer) return;
    this._lastSeenTimer = setTimeout(() => {
      this._lastSeenTimer = null;
      this._schreibeLastSeen();
    }, LAST_SEEN_MS - seit);
  }

  _schreibeLastSeen() {
    this._lastSeenGeschrieben = Date.now();
    const lastSeen = new Date(this._zuletztGesehen || Date.now()).toLocaleString(this.homey.i18n.getLanguage(), {
      dateStyle: 'short',
      timeStyle: 'medium',
      timeZone:  this.homey.clock.getTimezone(),
    });
    this.setSettings({ last_seen: lastSeen }).catch(() => {});
  }

  _updateStatusSettings(status) {
    this._updateLastSeen(true);
    this.setSettings({ connection_status: status }).catch(() => {});
  }

  /**
   * Notes which DP numbers this device reports. Lets a data point the device has
   * simply not mentioned yet be told apart from one it does not have — see
   * findPhantomDps() in app.js, which never switches anything off on this alone.
   */
  _recordSeenDps(dps) {
    let added = false;
    for (const dp of Object.keys(dps || {})) {
      const n = parseInt(dp, 10);
      if (!(n > 0) || this._seenDps.has(n)) continue;
      this._seenDps.add(n);
      added = true;
    }
    if (added) this._scheduleSeenSave();
  }

  /**
   * Haelt fest, welche Untergeraete ein Gateway ueber diese Verbindung meldet.
   *
   * Ein Gateway schickt die Werte seiner Zigbee- und Bluetooth-Geraete ueber dieselbe
   * Verbindung wie seine eigenen. Unterschieden sind sie nur durch ein Feld cid im
   * Rohpaket — dieselbe Kennung, die man umgekehrt mitschicken muss, um ein
   * Untergeraet anzusprechen. Bisher ueberschrieb jedes Paket die vorige, und
   * abzulesen war sie nirgends.
   *
   * Dass hier ueberhaupt etwas ankommt, ist die eigentliche Auskunft: es beweist,
   * dass das Gateway seine Untergeraete lokal herausgibt, statt sie nur an die Cloud
   * weiterzureichen. Kommt nichts, ist auch das eine Antwort, und eine schnelle.
   *
   * Die Werte werden je cid getrennt gehalten und nicht unter die eigenen des
   * Gateways gemischt: DP 2 eines Thermostats und DP 2 des Gateways sind zwei
   * verschiedene Dinge, und wer die Tabelle liest, muss das sehen koennen.
   */
  _recordCid(cid, dps) {
    const jetzt = Date.now();
    const e = this._cidSeen[cid] || (this._cidSeen[cid] = {
      dps: {}, pakete: 0, zuerst: jetzt, zuletzt: jetzt,
    });
    e.pakete++;
    e.zuletzt = jetzt;
    for (const [dp, wert] of Object.entries(dps || {})) e.dps[dp] = wert;

    // Ein Gateway mit vielen Untergeraeten darf den Schnappschuss nicht sprengen.
    // Die aeltesten weichen, denn gesucht wird das, was sich gerade gemeldet hat.
    const kennungen = Object.keys(this._cidSeen);
    if (kennungen.length > MAX_CIDS) {
      kennungen
        .sort((a, b) => this._cidSeen[a].zuletzt - this._cidSeen[b].zuletzt)
        .slice(0, kennungen.length - MAX_CIDS)
        .forEach((k) => delete this._cidSeen[k]);
    }

    if (e.pakete === 1) {
      this._appLog(`Sub-device ${cid} reported through this gateway: `
        + `${Object.keys(dps || {}).join(', ') || 'no data points'}. This is the id needed `
        + 'to address it; DP Debug lists it under Sub-devices.', 'info');
    }
    // Der Schnappschuss ist entprellt, ein Aufruf kostet also nichts. Er muss hier
    // stehen: meldet sich nur ein Untergeraet, aendert sich am Gateway selbst nichts,
    // und der Weg, der sonst schreibt, laeuft gar nicht erst an.
    this._writeDpSnapshot();
  }

  /** Debounced and only on a change — this must not add flash writes. */
  _scheduleSeenSave() {
    this._seenDirty = true;
    clearTimeout(this._seenDebounceTimer);
    this._seenDebounceTimer = setTimeout(() => {
      if (!this._seenDirty) return;
      this._seenDirty = false;
      this.setStoreValue('seenDps', [...this._seenDps].sort((a, b) => a - b)).catch(() => {});
    }, SNAPSHOT_DEBOUNCE_MS);
  }

  // ── Debounced persistence ───────────────────────────────────────────────────

  /**
   * Write dp_snapshot to homey.settings — debounced to avoid hammering storage.
   *
   * Beschnitten und laut, beides aus demselben gemeldeten Grund: ein zu grosser Wert
   * wird von Homeys Einstellungen nicht angenommen, und wenn das Scheitern in einem
   * stummen catch verschwindet, merkt es niemand - bis nach einem Neustart nichts mehr
   * da ist. Also wird die Groesse gemessen, bevor geschrieben wird, und ein Fehler
   * kommt ins Protokoll.
   */
  _writeDpSnapshot() {
    // Hoechstens alle SNAPSHOT_DEBOUNCE_MS, und spaetestens so lange nach dem ersten
    // neuen Paket. Der Timer wurde bei jedem Paket neu gestellt; bei einem Geraet, das
    // oefter als alle 3 s meldet, kam er nie, und DP Debug zeigte einen alten Stand.
    if (this._snapshotDebounceTimer) return;
    this._snapshotDebounceTimer = setTimeout(() => {
      this._snapshotDebounceTimer = null;
      try {
        const snapshot = this.homey.settings.get('dp_snapshot') || {};
        // Der Eintrag wird ersetzt, nicht ergaenzt — fuer die Untergeraete war das
        // zerstoererisch. Steht im Speicher weniger als abgelegt ist, etwa gleich nach
        // einem Neustart, loeschte das erste ankommende Paket den Rest unwiderruflich.
        // Ein Meldender verlor so sein Bluetooth-Thermostat: es stand im Schnappschuss,
        // der Neustart begann mit einer leeren Liste, das Zigbee-Geraet meldete sich
        // zuerst, und damit war der Eintrag ueberschrieben, bevor das langsamere
        // ueberhaupt zu Wort kam. Was einmal gesehen wurde, bleibt jetzt stehen.
        const vereinigt = { ...(snapshot[this.getData().id]?.cids || {}), ...(this._cidSeen || {}) };
        const kennungen = Object.keys(vereinigt);
        if (kennungen.length > MAX_CIDS) {
          kennungen
            .sort((a, b) => (vereinigt[a]?.zuletzt || 0) - (vereinigt[b]?.zuletzt || 0))
            .slice(0, kennungen.length - MAX_CIDS)
            .forEach((k) => delete vereinigt[k]);
        }
        snapshot[this.getData().id] = {
          name:      this.getName(),
          // Which driver the device is paired with. Not used for anything functional,
          // but DP Debug puts it in the copied table: the same DP numbers mean
          // different things per driver, so a report without it is ambiguous.
          driver:    this.driver?.id ?? null,
          dps:       { ...this._lastDps },
          rawMeta:   this._lastRawMeta,
          // Nur vorhanden, wenn sich ueberhaupt ein Untergeraet gemeldet hat. Bei den
          // allermeisten Geraeten bleibt der Schnappschuss damit so gross wie bisher.
          ...(kennungen.length ? { cids: vereinigt } : {}),
          updatedAt: Date.now(),
        };
        // Der eigene Eintrag bleibt immer, auch wenn er allein die Grenze reisst -
        // sonst schriebe das gespraechigste Geraet sich selbst nie hinein. Geopfert
        // werden die aeltesten der uebrigen, denn der Schnappschuss ist zum Nachsehen
        // da und das Aelteste hilft am wenigsten.
        const eigene = this.getData().id;
        let zuGross = JSON.stringify(snapshot).length > SNAPSHOT_MAX_CHARS;
        if (zuGross) {
          const nachAlter = Object.entries(snapshot)
            .filter(([id]) => id !== eigene)
            .sort((a, b) => (a[1]?.updatedAt || 0) - (b[1]?.updatedAt || 0));
          const gestrichen = [];
          while (zuGross && nachAlter.length > 0) {
            const [id] = nachAlter.shift();
            delete snapshot[id];
            gestrichen.push(id);
            zuGross = JSON.stringify(snapshot).length > SNAPSHOT_MAX_CHARS;
          }
          this._appLog(
            `DP snapshot exceeded ${Math.round(SNAPSHOT_MAX_CHARS / 1024)} KB — dropped `
            + `the oldest ${gestrichen.length} device entr`
            + `${gestrichen.length === 1 ? 'y' : 'ies'} to keep the write within what `
            + 'Homey settings accept. DP Debug shows less history; nothing else is '
            + 'affected.', 'warn');
        }
        this.homey.settings.set('dp_snapshot', snapshot);
      } catch (e) {
        // Nicht mehr verschluckt: genau hier ist es bei einer anderen App unbemerkt
        // schiefgegangen, und der Preis war ein leeres Register nach dem Neustart.
        this._appLog(`Could not save the DP snapshot: ${e.message}`, 'warn');
      }
    }, SNAPSHOT_DEBOUNCE_MS);
  }

  /**
   * Persist _lastDps to device store — rate-limited to once per 5 minutes.
   *
   * Tuya devices can send data packets every 30 s. The old 3 s debounce caused
   * up to 2 store writes per minute (≈ 2 880/day) which unnecessarily wears
   * Homey Pro's flash storage.  The new approach schedules one write at most
   * every STORE_MIN_INTERVAL_MS (5 min, ≈ 288/day), while still writing
   * promptly after the very first change.
   *
   * Call _flushStoreSave() for an immediate unconditional write (e.g. onDeleted).
   */
  _scheduleStoreSave() {
    if (this._storeDebounceTimer) return; // already scheduled — coalesce all changes
    const elapsed = Date.now() - this._storeLastWriteTime;
    const delay   = Math.max(0, STORE_MIN_INTERVAL_MS - elapsed);
    this._storeDebounceTimer = setTimeout(() => {
      this._storeDebounceTimer = null;
      this._storeLastWriteTime = Date.now();
      this.setStoreValue('lastDps', { ...this._lastDps }).catch(() => {});
    }, delay);
  }

  /** Immediate, unconditional store write — call from onDeleted to flush pending state. */
  async _flushStoreSave() {
    clearTimeout(this._storeDebounceTimer);
    this._storeDebounceTimer = null;
    this._storeLastWriteTime = Date.now();
    await this.setStoreValue('lastDps', { ...this._lastDps }).catch(() => {});
  }

  // ── Connection ──────────────────────────────────────────────────────────────

  async _connect() {
    // Nicht verwerfen, sondern nachholen. Der zweite Aufruf kommt praktisch nur aus
    // onSettings - jemand hat IP oder Schluessel geaendert, waehrend der erste Versuch
    // noch lief. Der liest die Einstellungen gleich zu Beginn, verbindet also mit den
    // alten; verworfen haette die Aenderung erst beim naechsten Neuverbinden gegolten.
    if (this._connecting) {
      this._nochmalVerbinden = true;
      this._appLog('Connection already in progress — reconnecting with the current settings once it finishes', 'info');
      return;
    }
    this._connecting = true;
    try {
      await this._connectInner();
    } finally {
      this._connecting = false;
    }
    if (this._nochmalVerbinden) {
      this._nochmalVerbinden = false;
      await this._connect();
    }
  }

  async _connectInner() {
    if (this._conn) {
      // destroy(), not disconnect(): this instance is being thrown away, so it must
      // never reconnect again. disconnect() leaves _stopped false, and if its
      // connect() was still in flight — which forceReconnect() makes likely, since it
      // clears the _connecting guard on purpose — the rejection lands in a catch that
      // calls _scheduleReconnect(). The orphan then reopens a real socket to the
      // device while having no listeners left, so it reports nothing and cannot be
      // seen in the log. Tuya firmware accepts exactly one local connection, so that
      // invisible socket starves the live connection for the lifetime of the process
      // and only an app restart clears it.
      this._conn.removeAllListeners();
      this._conn.destroy();
      this._conn = null;
    }

    const { ip, device_id, local_key, version } = this.getSettings();
    // Ein Geraet hinter einem Gateway hat keine eigene Verbindung, sondern geht ueber die
    // des Gateway-Geraets - siehe SubDeviceConnection. device_id ist dann die des
    // Gateways; Adresse und Schluessel braucht es nicht.
    const cid = String(this.getSetting('sub_device_cid') ?? '').trim();
    if (!device_id || (!cid && (!ip || !local_key))) {
      this.setUnavailable(this.homey.__('errors.missing_settings')).catch(() => {});
      return;
    }

    this._conn = cid
      ? new SubDeviceConnection({ homey: this.homey, cid, gatewayId: device_id })
      : new TuyaConnection({ id: device_id, key: local_key, ip, version });
    // Bei jedem Verbindungsaufbau neu gelesen, wie der Kommando-Abstand auch: so
    // greift ein Umlegen des Schalters beim naechsten Versuch, ohne dass jeder
    // Treiber ihn durch onSettings faedeln muesste.
    this._conn.setProtocolLocked(this.getSetting('lock_protocol') === true);
    // Ebenso die Spur: ein Geraet, das beim Verbinden etwas tut, zeigt damit, auf
    // welchen Rahmen hin. null — die Einstellung gab es bei der Anlage noch nicht —
    // heisst aus, wie die Vorgabe.
    this._conn.setTrace(this.getSetting('trace_connection_start') === true ? SPUR_MS : 0);
    // Das alternative Befehlsformat - nur fuer ein Geraet, das Befehle quittiert und
    // nicht ausfuehrt. null heisst aus, wie die Vorgabe.
    this._conn.setControlUid(this.getSetting('control_uid') === true);

    // Die Rotation hat herausgefunden, welche Version das Geraet wirklich spricht.
    // Festhalten, sonst beginnt der naechste Verbindungsaufbau wieder bei der
    // eingestellten und laeuft in denselben Handshake-Ablauf.
    //
    // Nicht angeruehrt, wenn der Nutzer das Protokoll gesperrt hat: dann rotiert ohnehin
    // nichts, und was in der Einstellung steht, steht dort mit Absicht.
    //
    // `version` gehoert in den Treibern zu den Schluesseln, die onSettings neu verbinden
    // laesst. Falls Homey das auch fuer eine programmatische Aenderung tut, ist die Folge
    // ein einziger zusaetzlicher Verbindungsaufbau - mit der jetzt richtigen Version, die
    // sofort traegt. Das ist der Preis dafuer, den Fehler nicht dauerhaft zu wiederholen.
    this._conn.on('version-proven', (version) => {
      if (this.getSetting('lock_protocol') === true) return;
      if (this.getSetting('version') === version) return;
      this.setSettings({ version })
        .then(() => this._appLog(`Protocol Version set to ${version}`, 'info'))
        .catch(() => {});
    });

    this._conn.on('connected', () => {
      this._appLog('Connected', 'info', true);
      // Fuer das Status-Widget - siehe geraeteZustand in app.js.
      this._verbundenSeit      = Date.now();
      this._offlineSeit        = null;
      this._datenAufVerbindung = false;
      this._statusGeaendert();
      this._lastDataTime = Date.now();
      // Cancel any pending unavailable/offline timers — the device came back in time.
      clearTimeout(this._offlineGraceTimer);
      this._offlineGraceTimer = null;
      clearTimeout(this._unavailableTimer);
      this._unavailableTimer = null;
      // Clear dedup cache so the first data packet after (re)connect always
      // writes fresh capability values and refreshes Homey's "last updated" timestamp.
      this._lastDps = {};
      this._befehleVergessen();
      // Zweiter Anlauf fuer den Nachtrag. Der erste laeuft kurz nach onInit; wenn
      // Homey ihn dort fallen laesst, ist hier der sichere Zeitpunkt - das Geraet
      // steht vollstaendig. Ist der Wert bereits gesetzt, kehrt die Methode sofort
      // zurueck, das kostet also nichts.
      this._ensureCommandGapSetting(0);
      this._onConnected(); // driver-specific state reset before polling starts
      this.setAvailable().catch(() => {});
      this._triggerDeviceConnected?.trigger(this).catch(() => {});
      this._updateStatusSettings('Connected');
      // Initial full state fetch after a short settle delay.
      this._initialGetTimer = setTimeout(() => this._conn?.get().catch(() => {}), 500);
      this._startPolling();
      // Untergeraete, die ueber diese Verbindung laufen, sind damit auch erreichbar.
      this._untergeraeteMelden('_gatewayVerbunden');
    });

    // Ein Versuch, der nie zustande kam.
    //
    // Gemeldet von Jean-Claude Jordens: fuenf ausgesteckte Steckdosen, im Protokoll
    // seit dreizehn Versuchen EHOSTUNREACH, und Homey zeigte sie als verfuegbar. Die
    // App wusste es — "Device not connected" kam ja beim Schalten —, nur sagte es
    // niemand weiter. Unerreichbar wurde bisher allein aus dem Abbruch einer
    // bestehenden Verbindung geschlossen, und ein Geraet, das seit dem App-Start nie
    // verbunden war, hat nie eine abgebrochen. Es blieb auf Homeys Vorgabe stehen.
    //
    // Dass es "zufaellig" aussah, passt dazu: es hing daran, ob das Geraet in diesem
    // App-Lauf einmal erreichbar gewesen war. Ein Neustart machte aus unerreichbar
    // wieder verfuegbar, ohne dass sich am Geraet irgendetwas geaendert haette.
    //
    // Dieselbe Schonfrist wie beim Abbruch: ein Geraet, das beim App-Start noch
    // hochfaehrt, soll nicht sofort als tot dastehen.
    this._conn.on('connect-failed', (reason) => {
      // Vor den Ausstiegen darunter: die betreffen nur dieses Geraet selbst.
      this._untergeraeteMelden('_gatewayGescheitert', reason);
      this._getrennt(reason);
      if (this._unavailableTimer) return;          // laeuft schon
      if (this._conn?.connected)   return;
      const gnade = (this.getSetting('offline_grace_seconds') ?? 60) * 1000;
      this._unavailableTimer = setTimeout(() => {
        this._unavailableTimer = null;
        if (this._conn?.connected) return;
        this.setUnavailable(reason || 'Device unreachable').catch(() => {});
        this._updateStatusSettings('Disconnected');
      }, gnade);
    });

    this._conn.on('disconnected', (reason, detail) => {
      // The detail says how long the connection lasted and whether it ever carried
      // anything, which is what separates "never got anywhere" from "ran fine and
      // then died". It stays out of the reason itself so the device tile keeps the
      // short message.
      const base = reason ? `Disconnected: ${reason}` : 'Disconnected';
      this._appLog(detail ? `${base} (${detail})` : base, 'warn');
      this._stopPolling();
      // Ein Befehl, der in einem Abbruch verloren ging, hat das Geraet nicht ignoriert.
      this._befehleVergessen();
      this._getrennt(reason);
      this._onDisconnected(reason);

      // Delay marking unavailable by 5s — transient disconnects (e.g. device
      // rejecting a command while off) typically reconnect within 3s.
      // Avoids the "unavailable" flash for brief TCP drops.
      clearTimeout(this._unavailableTimer);
      this._unavailableTimer = setTimeout(() => {
        this._unavailableTimer = null;
        if (!this._conn?.connected) {
          this.setUnavailable(reason || 'Device disconnected').catch(() => {});
          this._updateStatusSettings('Disconnected');
        }
      }, 5000);

      // Only fire the "device disconnected" flow trigger after a grace period.
      // Many Tuya devices (especially pet feeders with power-saving firmware)
      // drop the TCP connection briefly and reconnect on their own within seconds.
      // Firing the trigger immediately causes spurious "offline" notifications.
      // The grace timer is cancelled above in the 'connected' handler if the
      // device comes back before the window expires.
      const graceMs = (this.getSetting('offline_grace_seconds') ?? 60) * 1000;
      clearTimeout(this._offlineGraceTimer);
      this._offlineGraceTimer = setTimeout(() => {
        this._offlineGraceTimer = null;
        this._triggerDeviceDisconnected?.trigger(this).catch(() => {});
      }, graceMs);

      this._untergeraeteMelden('_gatewayGetrennt', reason);
    });

    this._conn.on('data', (dps, raw) => {
      this._lastDataTime = Date.now();
      this._updateLastSeen();
      if (raw) {
        this._lastRawMeta = {
          devId: raw.devId ?? null,
          t:     raw.t     ?? null,
          cid:   raw.cid   ?? null,
          uid:   raw.uid   ?? null,
        };
      }

      // Ein Paket mit fremder cid gehoert einem Untergeraet hinter diesem Gateway und
      // nicht dem Gateway selbst. Es hier abzubiegen ist kein Feinschliff: ein
      // gemeldetes Gateway fuehrte DP 2, 16, 19, 20 und 24 in seiner eigenen Liste,
      // obwohl alle fuenf von seinen zwei Thermostaten stammten — und weil beide ein
      // DP 2 haben, ueberschrieben sie einander darin auch noch. Ein Treiber, der auf
      // DP 2 eine Faehigkeit gelegt hat, haette dem Gateway den Zustand eines
      // Thermostats angezeigt.
      //
      // Die eigene Kennung ist ausgenommen: schickt ein Geraet seine eigene cid mit,
      // sind es seine eigenen Werte. Ebenso bei einem Untergeraet, das selbst in Homey
      // angelegt ist: ihm reicht das Gateway die Pakete mit seiner cid weiter.
      const cid   = raw?.cid ? String(raw.cid) : '';
      const fremd = cid !== ''
        && cid !== String(this.getSetting('device_id') ?? '')
        && cid !== String(this.getSetting('sub_device_cid') ?? '');
      if (fremd) {
        this._recordCid(cid, dps);
        // Und weiter an das Untergeraet, falls es in Homey angelegt ist. Nach dem
        // Festhalten, damit seine naechste Abfrage schon den neuen Stand findet.
        for (const v of this._untergeraete?.get(cid) || []) {
          try { v._eingang(dps, raw); } catch (e) {
            this._appLog(`Could not pass a report on to sub-device ${cid}: ${e.message}`, 'warn');
          }
        }
        return;
      }

      // Before any filtering or driver handling: a DP that arrives is real, even when
      // this particular value is suppressed further down as a stale reply.
      this._recordSeenDps(dps);
      this._befehleBeantwortet(dps);
      // Das erste Paket dieser Verbindung: aus "verbindet" wird "verbunden".
      if (!this._datenAufVerbindung) {
        this._datenAufVerbindung = true;
        this._statusGeaendert();
      }

      // Whether this packet was an unsolicited report from the device rather than a
      // reply to our own GET/refresh. Captured here, not read again inside
      // _handleDps, because that runs off a promise queue — by then the in-flight
      // flags may already describe a different packet.
      //
      // Drivers need this for events that a value comparison cannot detect: a pet
      // feeder reporting "2 servings dispensed" twice in a row is two feeds, but a
      // poll reply re-reporting that same 2 is not a feed at all.
      const isPush = !this._conn.isPollInFlight;

      // If this packet was an unsolicited push (not a GET response), schedule a
      // follow-up GET so the full device state is fetched immediately.  This
      // matters for devices (e.g. AC) that only push a single DP proactively
      // (e.g. DP 1 power) while all other DPs only appear in GET responses.
      //
      // Not for a device that leaves those GETs unanswered while pushing on its own:
      // every report would cost a request that is never answered (MarcoV's tank level
      // sensors, thousands of them with polling off).
      if (isPush && !this._conn.ignoresStatusRequests) {
        clearTimeout(this._pushFollowUpTimer);
        this._pushFollowUpTimer = setTimeout(() => {
          this._conn?.get().catch(() => {});
        }, 500);
      }

      // Filter out DPs that have a fresh pending (fake-state) value — prevents
      // stale poll responses from reverting the UI after a SET command.
      const filtered = {};
      for (const [dpStr, val] of Object.entries(dps)) {
        if (!this._hasFreshPendingValue(dpStr, val)) filtered[dpStr] = val;
      }
      if (Object.keys(filtered).length > 0) {
        this._dataQueue = this._dataQueue
          .then(() => this._handleDps(filtered, { isPush }))
          .catch((err) => this.log('_handleDps error:', err.message));
      }
    });

    this._conn.on('log', ({ message, level, keep }) => this._appLog(message, level, keep));
    // Die Spur steht schon ueber 'log' im Protokoll; hier geht sie zusaetzlich in den
    // eigenen Speicher der App fuer den Support-Bericht - siehe addSpur in app.js.
    this._conn.on('trace', (zeile) => {
      try { this.homey.app.addSpur(this.getName(), zeile); } catch (e) {}
    });

    await this._conn.connect();
  }

  // ── Polling ─────────────────────────────────────────────────────────────────

  _startPolling() {
    this._stopPolling();
    const intervalSec = this.getSetting('polling_interval') ?? 30;
    // The connection cannot know how often this device is asked, so it is told here.
    // Zero switches the data watchdog off: a device nobody polls is under no
    // obligation to say anything, and tearing it down for silence would be wrong.
    this._conn?.setDataTimeout(intervalSec > 0 ? intervalSec * 1000 : 0);
    if (!intervalSec || intervalSec <= 0) {
      this._startLokalenTakt();
      return;
    }
    this.log(`Polling every ${intervalSec}s`);

    this._pollIntervalMs = intervalSec * 1000;
    this._pollTickCount  = 0;
    this._pollTimer      = this.homey.setInterval(async () => {
      // Driver-specific work first (e.g. energy integration in SmartPlug).
      await this._onPollTick({ abfragen: true }).catch(() => {});

      if (!this._conn?.connected) return;

      // Alternate between full GET and lightweight refresh (updatedps).
      // refresh() only requests DPs that changed since last query — less traffic.
      // Connection health is monitored by TuyaConnection's heartbeat watchdog (30s),
      // not by data absence — devices that don't push still have active TCP keepalives.
      //
      // Force a full GET if no DP data received for 30s — ensures fresh state after
      // prolonged silence (e.g. device was busy, network hiccup, or push-less firmware).
      const silentForTooLong = this._lastDataTime
        && Date.now() - this._lastDataTime > 30000;

      this._pollTickCount++;
      if (silentForTooLong || this._pollTickCount % 2 !== 0) {
        this._conn?.get().catch((err) => this.log('Poll failed:', err.message));
      } else {
        this.refreshDps().catch(() => {});
      }
    }, this._pollIntervalMs);
  }

  /**
   * Abfragetakt 0 schaltet das Abfragen ab, nicht die Arbeit des Treibers je Takt.
   *
   * Die berechnete Energie haengt an diesem Takt: ein Stecker ohne eigenen Zaehler
   * summiert die Leistung je Takt auf, weil eine gleichbleibende Leistung nie als
   * Paket ankommt. Das README empfiehlt Abfragetakt 0 fuer Geraete, die von sich aus
   * melden - und dort blieb der Zaehler dann einfach stehen. Nur fuer Treiber, die
   * _onPollTick ueberschreiben; alle anderen haetten nichts zu tun.
   */
  _startLokalenTakt() {
    if (this._onPollTick === BaseTuyaDevice.prototype._onPollTick) return;
    this._pollIntervalMs = LOKALER_TAKT_MS;
    this._pollTimer      = this.homey.setInterval(() => {
      this._onPollTick({ abfragen: false }).catch(() => {});
    }, LOKALER_TAKT_MS);
  }

  /**
   * DP numbers this device is configured for, taken from its `dp_*` settings.
   *
   * Used to tell the device exactly which DPs to report in a refresh request.
   * Without a list the library asks for a fixed set (4, 5, 6, 18, 19, 20), so a
   * DP outside it is never requested — which matters for devices that answer
   * nothing but a refresh, and for anything on a high DP number such as 101.
   *
   * Settings whose name starts with `dp_` but that hold a range rather than a DP
   * are excluded; booleans and strings drop out on their own via the type check.
   */
  _configuredDps() {
    // Was hier nicht als DP-Nummer zaehlt, entscheidet dieselbe Regel wie beim
    // Abschalten geratener Vorgaben — frueher stand hier eine handgepflegte Liste
    // zweier Namen, und als der Ventilator einen Farbtemperatur-Bereich bekam,
    // fragte die Refresh-Anfrage fortan den Datenpunkt 100 ab, den es nicht gibt.
    const { isNotADpNumber } = require('./dpCodeMap');
    const out = new Set();
    let settings;
    try { settings = this.getSettings(); } catch (e) { return []; }
    for (const [key, value] of Object.entries(settings || {})) {
      if (!key.startsWith('dp_') || isNotADpNumber(key)) continue;
      if (typeof value !== 'number' || !Number.isInteger(value)) continue;
      if (value >= 1 && value <= 255) out.add(value);
    }
    return [...out].sort((a, b) => a - b);
  }

  /** Refresh, asking for this device's own DPs rather than the library's default set. */
  async refreshDps() {
    return this._conn?.refresh(this._configuredDps());
  }

  /**
   * Records what a fault register actually said, for drivers that have the
   * fault_bits and fault_status settings.
   *
   * The alarm capability can only ever be yes or no, so on its own it turns "the
   * hopper is empty" into "something is wrong" and leaves the user guessing. The
   * decoded text is written to a read-only setting, which puts it in front of the
   * user and into the support bundle, and is logged the first time it appears.
   *
   * @param {*} rawValue  The fault DP's raw value.
   * @returns {{active: boolean, code: number, bits: string[], text: string}}
   */
  _recordFault(rawValue) {
    const { decodeFaultBits } = require('./faultBits');
    // Both reads are guarded. This runs inside the DP loop, so an exception here
    // would abandon the remaining data points of the same report — a device in a
    // bad state must not lose its readings over a cosmetic status line.
    let labels = '';
    let previous = null;
    try { labels = this.getSetting('fault_bits'); } catch (e) {}
    try { previous = this.getSetting('fault_status'); } catch (e) {}

    const decoded = decodeFaultBits(rawValue, labels);
    const text    = decoded.active ? decoded.text : '—';

    // Only on a change: the fault DP is re-reported on every poll, and both the
    // log and the settings write would otherwise repeat for as long as it lasts.
    if (previous !== text) {
      this.setSettings({ fault_status: text }).catch(() => {});
      if (decoded.active) {
        this._appLog(`Fault: ${decoded.text} (register ${decoded.code})`, 'warn');
      } else if (previous && previous !== '—') {
        this._appLog('Fault cleared', 'info');
      }
    }
    return decoded;
  }

  _stopPolling() {
    if (this._pollTimer) {
      this.homey.clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  _startAutoReconnect() {
    this._stopAutoReconnect();
    const intervalMin = this.getSetting('reconnect_interval') ?? 0;
    if (!intervalMin || intervalMin <= 0) return;
    this.log(`Auto-reconnect every ${intervalMin} min`);
    this._autoReconnectTimer = this.homey.setInterval(async () => {
      if (this._conn?.connected) return; // already connected — nothing to do
      this._appLog('Auto-reconnect triggered (device offline)', 'info');
      await this.forceReconnect();
    }, intervalMin * 60 * 1000);
  }

  _stopAutoReconnect() {
    if (this._autoReconnectTimer) {
      this.homey.clearInterval(this._autoReconnectTimer);
      this._autoReconnectTimer = null;
    }
  }

  // Public — called by flow actions.
  async pollNow() {
    await this._conn?.get();
  }

  async forceReconnect() {
    // Reset the guard in case a previous connect attempt is still in flight
    // (e.g. firmware is slow and the user force-interrupts via a flow action).
    this._connecting = false;
    this._appLog('Force reconnect requested', 'info');
    await this._connect();
  }

  // ── Untergeraete ────────────────────────────────────────────────────────────
  //
  // Die Seite des Gateways. Ein Untergeraet, das in Homey angelegt ist, meldet sich hier
  // mit seiner cid an (SubDeviceConnection); dieses Geraet reicht ihm seine Pakete
  // weiter, sagt ihm, wann die eigene Verbindung steht und wann nicht, und schickt seine
  // Befehle mit der cid hinaus. Ein Geraet, bei dem sich niemand anmeldet - also jedes
  // gewoehnliche -, merkt davon nichts.
  //
  // Die Liste entsteht erst bei der ersten Anmeldung und nicht in _baseInit: ein
  // Untergeraet kann sich anmelden, bevor Homey dieses Geraet eingerichtet hat, und
  // _baseInit duerfte sie dann nicht wieder leeren.

  _untergeraetAnmelden(cid, verbindung) {
    if (!this._untergeraete) this._untergeraete = new Map();
    const k = String(cid);
    if (!this._untergeraete.has(k)) this._untergeraete.set(k, new Set());
    this._untergeraete.get(k).add(verbindung);
  }

  _untergeraetAbmelden(cid, verbindung) {
    const k = String(cid);
    const satz = this._untergeraete?.get(k);
    if (!satz) return;
    satz.delete(verbindung);
    if (satz.size === 0) this._untergeraete.delete(k);
  }

  /** Ruft bei jedem angemeldeten Untergeraet die genannte Methode auf. */
  _untergeraeteMelden(methode, ...args) {
    if (!this._untergeraete) return;
    for (const satz of [...this._untergeraete.values()]) {
      for (const v of [...satz]) {
        try { v[methode]?.(...args); } catch (e) {
          this._appLog(`Sub-device notification failed: ${e.message}`, 'warn');
        }
      }
    }
  }

  /**
   * Ein Befehl fuer ein Untergeraet, ueber die eigene Verbindung. Mit dem eigenen
   * Kommando-Abstand: die Befehle aller Untergeraete gehen durch dieselbe Leitung wie
   * die eigenen, und der Abstand gehoert zur Leitung.
   */
  async _sendeFuerUntergeraet(cid, dp, value, opts = {}) {
    if (!this._conn?.connected) throw new Error('Device not connected');
    this._conn.setCommandGap(this.getSetting('command_gap_ms') ?? DEFAULT_COMMAND_GAP_MS);
    return this._conn.set(dp, value, { ...opts, cid: String(cid) });
  }

  async _sendeMehrereFuerUntergeraet(cid, dpsObj) {
    if (!this._conn?.connected) throw new Error('Device not connected');
    this._conn.setCommandGap(this.getSetting('command_gap_ms') ?? DEFAULT_COMMAND_GAP_MS);
    return this._conn.setMultiple(dpsObj, { cid: String(cid) });
  }

  // ── Entprellte Listener ─────────────────────────────────────────────────────

  /**
   * Fuer entprellte Capability-Listener: das Versprechen, das an Homey zurueckgeht.
   *
   * Die Treiber entprellen Regler, indem sie den Timer des vorigen Werts loeschen und
   * einen neuen stellen. Das Versprechen des vorigen Werts wurde dabei nie aufgeloest:
   * sein Timer war weg, und nur der haette es getan. Jeder ueberholte Wert hinterliess
   * so einen Aufruf, der nie endet - fuer eine Flow-Karte, die zweimal kurz
   * hintereinander denselben Regler stellt, hiess das: die erste Karte kommt nie an.
   *
   * Hier wird das Versprechen des ueberholten Aufrufs aufgeloest, sobald ein neuer
   * kommt - sein Wert wird nie gesendet, er ist erledigt. Der Aufrufer loescht seinen
   * Timer weiter selbst und ruft am Ende resolve wie bisher.
   *
   * @param {string} schluessel  Ein Name je Regler, eindeutig innerhalb des Geraets.
   * @param {function(function): void} start  Bekommt resolve, stellt den Timer.
   * @returns {Promise<void>}
   */
  _entprellVersprechen(schluessel, start) {
    if (!this._entprellOffen) this._entprellOffen = new Map();
    const offen = this._entprellOffen;
    const voriges = offen.get(schluessel);
    if (voriges) voriges();
    return new Promise((resolve) => {
      const fertig = () => {
        if (offen.get(schluessel) === fertig) offen.delete(schluessel);
        resolve();
      };
      offen.set(schluessel, fertig);
      start(fertig);
    });
  }

  // ── Set helper ──────────────────────────────────────────────────────────────

  /**
   * Remembers how the device spells an enum token on a DP ("COOL", "Cool", "cool").
   * Drivers lowercase mode and preset strings before the dedup cache, so without this
   * a command went out in lowercase, and a device that only knows "HEAT" ignored it.
   *
   * @param {string} dp
   * @param {*} raw  The value as the device reported it.
   */
  _rememberCase(dp, raw) {
    if (typeof raw !== 'string') return;
    if (!this._rawCase) this._rawCase = {};
    this._rawCase[String(dp)] = raw;
  }

  /**
   * Writes an enum token in the same case the device last reported on that DP.
   *
   * @param {number|string} dp
   * @param {*} value
   * @returns {*}
   */
  _inDeviceCase(dp, value) {
    const raw = this._rawCase?.[String(dp)];
    if (typeof value !== 'string' || typeof raw !== 'string' || !/[a-z]/i.test(raw)) return value;
    if (raw === raw.toUpperCase()) return value.toUpperCase();
    if (raw === raw.toLowerCase()) return value.toLowerCase();
    if (raw[0] === raw[0].toUpperCase()) return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
    return value;
  }

  /**
   * Send a DP value via the connection.
   * Automatically adds fireAndForget:true when the device-level "fire_and_forget"
   * setting is enabled, so that devices that drop TCP after a SET command work
   * correctly without needing driver-specific overrides.
   */
  async _set(dp, value, opts = {}) {
    if (this.getSetting('fire_and_forget')) opts = { ...opts, fireAndForget: true };
    // Read per command rather than wired through onSettings in every driver: it is one
    // number, it costs nothing here, and a change takes effect on the next command
    // instead of the next reconnect.
    // ?? statt ||: eine bewusst eingetragene 0 schaltet das Warten ab und darf nicht
    // auf die Vorgabe zurueckfallen. Der Zweig greift nur, bis das Nachtragen oben
    // durch ist - oder falls es fehlschlug.
    this._conn?.setCommandGap(this.getSetting('command_gap_ms') ?? DEFAULT_COMMAND_GAP_MS);
    // Fake-state: remember the pending value so stale poll responses don't overwrite
    // the UI for 5 seconds after a command is sent.
    clearTimeout(this._pendingDps[String(dp)]?.timer);
    this._pendingDps[String(dp)] = { value, time: Date.now() };
    const senden = this._conn?.set(dp, value, opts);
    this._befehlBeobachten(String(dp), value, senden);
    return senden;
  }

  /**
   * Merkt sich einen Befehl, bis das Geraet seinen DP wieder meldet.
   *
   * Gemeldet mit einer Sirene auf 3.5: verbunden, die Herzschlaege beantwortet, und auf
   * keinen Befehl eine Reaktion. Auf 3.4/3.5 - und mit "Fire and forget" auf jeder
   * Version - wartet die App nicht auf eine Antwort, und ein Flow meldet Erfolg, ob das
   * Geraet etwas tut oder nicht. Im Protokoll stand nichts davon. Jetzt steht dort eine
   * Warnung, wenn das Geraet den DP BESTAETIGUNG_MS nach dem Befehl nicht wieder
   * gemeldet hat.
   *
   * Nur, wo eine Meldung zu erwarten ist: das Geraet hat diesen DP auf dieser Verbindung
   * schon gemeldet, und mit einem anderen Wert. Einen DP, den es nie meldet, oder einen
   * Wert, den es schon hat, bestaetigt manches Geraet nie, und das ist kein Befund. Jede
   * Meldung des DPs zaehlt als Antwort, auch eine mit anderem Wert - eine Rolllade meldet
   * ihren Weg, bevor sie ankommt, und eine Abfrage den alten Stand. Lieber eine Warnung
   * zu wenig als eine, die auf eine falsche Spur fuehrt.
   *
   * @param {string} dp
   * @param {*} wert
   * @param {Promise|undefined} senden  Was die Verbindung fuer den Befehl zurueckgab.
   */
  _befehlBeobachten(dp, wert, senden) {
    if (!senden || typeof senden.then !== 'function') return;
    const vorher = this._gemeldeteWerte?.[dp];
    if (vorher === undefined || String(vorher) === String(wert)) return;
    const alt = this._offeneBefehle[dp];
    if (alt) clearTimeout(alt.timer);
    const eintrag = { wert, vorher, timer: null };
    this._offeneBefehle[dp] = eintrag;
    // Die Frist beginnt, wenn der Befehl hinaus ist, nicht wenn er in die Schlange kam:
    // hinter dem Mindestabstand und anderen Befehlen kann er Sekunden warten. Eingetragen
    // ist er vorher, damit eine schnelle Antwort ihn schon findet.
    senden.then(() => {
      if (this._offeneBefehle[dp] !== eintrag) return;   // beantwortet, ueberholt, neu verbunden
      eintrag.timer = setTimeout(() => this._befehlUnbestaetigt(dp, eintrag), BESTAETIGUNG_MS);
    }, () => {
      // Nicht gesendet - das meldet schon, wer gesendet hat.
      if (this._offeneBefehle[dp] === eintrag) delete this._offeneBefehle[dp];
    });
  }

  /** Ein Paket des Geraets: jeder DP darin hat geantwortet, mit welchem Wert auch immer. */
  _befehleBeantwortet(dps) {
    for (const [dp, wert] of Object.entries(dps || {})) {
      const offen = this._offeneBefehle[dp];
      if (offen) {
        clearTimeout(offen.timer);
        delete this._offeneBefehle[dp];
      }
      this._gemeldeteWerte[dp] = wert;
    }
  }

  /** Die Frist ist um, und das Geraet hat den DP nicht wieder gemeldet. */
  _befehlUnbestaetigt(dp, eintrag) {
    if (this._offeneBefehle[dp] !== eintrag) return;
    delete this._offeneBefehle[dp];
    if (this._conn?.connected !== true) return;
    if (this._unbestaetigtGemeldet.has(dp)) return;
    this._unbestaetigtGemeldet.add(dp);
    const zeige = (v) => (typeof v === 'string' ? JSON.stringify(v) : String(v));
    const ohneAntwort = this._conn?._isNewProtocol === true || this.getSetting('fire_and_forget') === true;
    this._appLog(`Command not confirmed: DP ${dp} was set to ${zeige(eintrag.wert)}, but `
      + `${BESTAETIGUNG_MS / 1000} s later the device had not reported DP ${dp} again - its last `
      + `report was ${zeige(eintrag.vorher)}.`
      + (ohneAntwort ? ' Commands on this connection are sent without waiting for an answer, '
        + 'so a flow that sent this one still reported success.' : '')
      + ' Logged once per data point and connection.', 'warn', true);
  }

  // -- Fuer das Status-Widget -----------------------------------------------------
  //
  // Was app.js in geraeteZustand liest: seit wann verbunden, seit wann nicht mehr, ob auf
  // dieser Verbindung schon Daten kamen, und der letzte Grund fuer einen Abbruch. Nur
  // festgehalten - am Verhalten des Geraets aendert nichts davon etwas.

  /** Ein Abbruch oder ein gescheiterter Versuch. */
  _getrennt(grund) {
    if (!this._offlineSeit) this._offlineSeit = Date.now();
    this._letzterAbbruch = { grund: grund ? String(grund) : null, zeit: Date.now() };
    this._verbundenSeit  = null;
    this._statusGeaendert();
  }

  /** Sagt dem Status-Widget, dass sich etwas geaendert hat. Die App buendelt. */
  _statusGeaendert() {
    try { this.homey.app?.statusGeaendert?.(); } catch (e) { /* das Widget ist Nebensache */ }
  }

  async setAvailable(...args) {
    const ergebnis = await super.setAvailable(...args);
    this._statusGeaendert();
    return ergebnis;
  }

  async setUnavailable(...args) {
    const ergebnis = await super.setUnavailable(...args);
    this._statusGeaendert();
    return ergebnis;
  }

  /** Neue Verbindung oder Abbruch: was auf der alten offen war oder gemeldet wurde, gilt nicht mehr. */
  _befehleVergessen() {
    for (const e of Object.values(this._offeneBefehle || {})) clearTimeout(e?.timer);
    this._offeneBefehle        = {};
    this._gemeldeteWerte       = {};
    this._unbestaetigtGemeldet = new Set();
  }

  /**
   * Check if a DP has a fresh pending (fake-state) value.
   * Returns true if the incoming device value should be ignored because a SET
   * was sent less than 5 seconds ago with a different value.
   */
  _hasFreshPendingValue(dpStr, incomingValue) {
    const pending = this._pendingDps[dpStr];
    if (!pending) return false;
    if (Date.now() - pending.time > AUSSTEHEND_MS) {
      // Nie bestaetigt - eine Bestaetigung haette den Eintrag entfernt. Der Treiber
      // haelt in _lastDps noch den Wert von vor dem Befehl, und genau den meldet ein
      // Geraet, das den Befehl ignoriert hat. Ohne das Vergessen verwarf er ihn als
      // unveraendert, und die Kachel blieb auf dem Befehl stehen, bis sich am Geraet
      // etwas anderes aenderte.
      this._ausstehendVerwerfen(dpStr, pending);
      return false;
    }
    // If the device echoes back the SAME value we sent, clear the pending entry
    // (the device confirmed our command — no need to fake anymore).
    if (pending.value === incomingValue) {
      clearTimeout(pending.timer);
      delete this._pendingDps[dpStr];
      return false;
    }
    // Device sent a different value than what we just commanded — keep the fake state.
    //
    // Aber gemerkt: kommt bis zum Ende der Frist keine Bestaetigung, war das die
    // Wahrheit, und sie wird dann zugestellt. Ein Geraet, das nicht abgefragt wird,
    // meldet sie sonst womoeglich nie wieder.
    pending.widerspruch = { wert: incomingValue };
    if (!pending.timer) {
      pending.timer = setTimeout(() => this._ausstehendAbgelaufen(dpStr, pending),
        Math.max(0, pending.time + AUSSTEHEND_MS - Date.now()) + 1);
    }
    return true;
  }

  /** Entfernt einen nie bestaetigten Befehl und vergisst den alten Wert des DPs. */
  _ausstehendVerwerfen(dpStr, pending) {
    clearTimeout(pending?.timer);
    if (this._pendingDps[dpStr] === pending) delete this._pendingDps[dpStr];
    if (this._lastDps) delete this._lastDps[dpStr];
  }

  /** Frist vorbei, Widerspruch ohne Bestaetigung: der Wert des Geraets gilt. */
  _ausstehendAbgelaufen(dpStr, pending) {
    if (this._pendingDps[dpStr] !== pending) return;   // bestaetigt oder neuer Befehl
    this._ausstehendVerwerfen(dpStr, pending);
    const dps = { [dpStr]: pending.widerspruch.wert };
    this._dataQueue = this._dataQueue
      .then(() => this._handleDps(dps, { isPush: false }))
      .catch((err) => this.log('_handleDps error:', err.message));
  }

  // ── Capability helpers ──────────────────────────────────────────────────────

  /** Rename / remove capabilities across app versions. Pass `migrations = []` if none. */
  async _migrateCapabilities(migrations = []) {
    for (const { from, to } of migrations) {
      if (this.hasCapability(from) && !this.hasCapability(to)) {
        await this.addCapability(to).catch(() => {});
        await this.removeCapability(from).catch(() => {});
        this.log(`Migrated capability: ${from} → ${to}`);
      }
    }
  }

  /**
   * Add or remove optional capabilities based on their DP setting value.
   * Pass an array of `{ setting, capability }` pairs.
   * A capability is added when setting > 0, removed when setting === 0.
   */
  async _syncOptionalCapabilities(optionals = []) {
    for (const { setting, capability } of optionals) {
      // `setting` may be an array when more than one DP can justify the same
      // capability — doorbell motion, for instance, arrives either on its own event
      // DP or inside a combined alarm message, and the capability has to survive
      // either one being disabled on its own.
      const keys = Array.isArray(setting) ? setting : [setting];
      const dp   = keys.some((key) => this.getSetting(key) > 0);
      // Ein Fehler hier bricht nichts ab, wird aber gemeldet. Er wurde frueher
      // verschluckt: eine Waermepumpe bekam ihre Enteisungsanzeige beim Speichern der
      // Einstellung nicht, erst nach einem Neustart der App, und der Diagnosebericht
      // konnte nicht sagen, ob Homey das Hinzufuegen abgelehnt hatte.
      if (dp) {
        if (!this.hasCapability(capability))
          await this.addCapability(capability).catch((err) => this._appLog(
            `Could not add capability ${capability}: ${err?.message || err}`, 'warn'));
      } else {
        if (this.hasCapability(capability))
          await this.removeCapability(capability).catch((err) => this._appLog(
            `Could not remove capability ${capability}: ${err?.message || err}`, 'warn'));
      }
    }
  }

  /**
   * Beruehrt diese Einstellungsaenderung ein Feld, an dem eine optionale Faehigkeit
   * haengt?
   *
   * Die Methode gibt es wegen eines Fehlers, den die naheliegende Schreibweise hat:
   *
   *     changedKeys.some((k) => optionals.map((o) => o.setting).includes(k))
   *
   * Das findet nichts, sobald `setting` ein Array ist — und Array ist es ueberall
   * dort, wo zwei Datenpunkte dieselbe Faehigkeit rechtfertigen: Spannung und Strom
   * am Ladegeraet, der Bewegungs-DP der Tuerklingel, die eigenen Schwellen des
   * Fuellstandsensors. `.includes('dp_phase_json')` gegen ein Array von Arrays ist
   * immer falsch, ohne dass es auffaellt.
   *
   * Die Folge war leise: wer ein solches Feld setzte, sah seine Kachel nicht — erst
   * ein Neustart der App holte sie nach. Gemeldet hat es der erste Benutzer eines
   * Ladegeraets mit JSON-Phasenblock, dessen Sitzungsenergie darum nie ankam.
   *
   * @param {string[]} changedKeys
   * @param {Array<{setting: string|string[]}>} optionals
   * @returns {boolean}
   */
  _touchesOptional(changedKeys, optionals = []) {
    const felder = new Set(optionals.flatMap((o) => [].concat(o.setting)));
    return (changedKeys || []).some((k) => felder.has(k));
  }

  /**
   * Call setCapabilityOptions only when the serialised options differ from the
   * last-applied value. Prevents unnecessary Homey device-update events on
   * every restart when settings haven't changed.
   */
  async _setCapabilityOptionsIfChanged(capabilityId, opts) {
    const key = JSON.stringify(opts);
    if (this._capOptCache[capabilityId] === key) return false;
    await this.setCapabilityOptions(capabilityId, opts);
    this._capOptCache[capabilityId] = key;
    return true;
  }

  /**
   * Corrects a companion value list against a token the device has just sent.
   *
   * The lists come from the manufacturer's specification, and a specification can
   * disagree with the firmware in front of it. One reported heater declares its
   * heating level as the range 1, 2, 3 while actually reporting "level_1": the
   * picker guard below then refuses the list, so the tile keeps working, but the
   * flow card offers 1, 2 and 3 — and writing one of those to the device is
   * discarded without an error. The flow reports success and the heater does not
   * move, which is exactly what its owner saw.
   *
   * Pairing already reconciles this, but only from the snapshot collected during
   * the connection test: a device that does not happen to report the data point in
   * those few seconds keeps the wrong list and nothing says so. Here the device
   * itself provides the evidence, on every report, for as long as it is paired.
   *
   * Deliberately narrow: both lists have to read as the same numbers carrying
   * different prefixes — level_1, level_2, level_3 against 1, 2, 3, in either
   * direction. The count stays as declared, the spelling comes from the device.
   * Anything less obvious is logged and left alone, because a list the user can
   * correct beats one this code guessed at.
   *
   * @param {string} capabilityId  The enum capability the token belongs to.
   * @param {string} settingKey    The companion CSV setting to correct.
   * @param {*}      token         The value the device just reported.
   */
  async _reconcileEnumToken(capabilityId, settingKey, token) {
    const value = String(token);
    let csv;
    try { csv = this.getSetting(settingKey); } catch (e) { return; }
    if (typeof csv !== 'string' || !csv) return;

    const declared = csv.split(',').map((v) => v.trim()).filter(Boolean);
    if (declared.length === 0 || declared.includes(value)) return;

    // Both sides are read as prefix + number, and either prefix may be empty. The
    // rule was one-directional at first: it could turn 1, 2, 3 into level_1, level_2,
    // level_3 but not the other way, because an empty prefix was treated as "no
    // match". A heater that declares level_1 but reports a bare 1 is the same
    // disagreement seen from the other side, and it needs the same repair.
    const shape = (v) => {
      const m = String(v).match(/^(.*?)(\d+)$/);
      return m ? { prefix: m[1], number: m[2] } : null;
    };
    const here = shape(value);
    const there = declared.map(shape);
    const uniform = there.every((x) => x && x.prefix === there[0].prefix);
    if (!here || !uniform || here.prefix === there[0].prefix) {
      // Only once per token, or a device sitting on an unlisted value would say so
      // on every single report.
      if (this._enumWarned !== value) {
        this._enumWarned = value;
        this._appLog(`${capabilityId}: the device reports "${value}", but ${settingKey} is `
          + `[${declared.join(', ')}]. Correct that setting by hand — commands sent with a `
          + 'value the device does not know are discarded without an error.', 'warn');
      }
      return;
    }

    const rebuilt = there.map((x) => `${here.prefix}${x.number}`).join(',');
    if (rebuilt === csv) return;
    try {
      await this.setSettings({ [settingKey]: rebuilt });
      await this._syncEnumOptions(capabilityId, rebuilt);
      this._appLog(`${capabilityId}: kept the declared ${declared.length} steps but in the `
        + `device's own spelling — ${settingKey} is now ${rebuilt}`, 'info');
    } catch (err) {
      this._appLog(`${capabilityId}: could not correct ${settingKey}: ${err.message}`, 'warn');
    }
  }

  /**
   * Update an enum capability's allowed values from a CSV setting string.
   * Skips with a warning if the current value would fall outside the new list.
   */
  async _syncEnumOptions(capabilityId, csv, { zuordnung = false } = {}) {
    if (!this.hasCapability(capabilityId)) return;
    const capitalize = (v) => v.charAt(0).toUpperCase() + v.slice(1).replace(/_/g, ' ');

    // "cool=1" heisst: zeige cool, sende 1. Nur Treiber, die die Uebersetzung auch
    // beim Lesen und Senden vornehmen, duerfen das anbieten — sonst stuenden im
    // Waehler huebsche Namen, und gesendet wuerde der Name statt der Zahl.
    if (!zuordnung && hatZuordnung(csv)) {
      this._appLog(`${capabilityId}: the name=value form is not supported here yet — this `
        + 'driver sends the values as written. Enter the values your device itself uses.', 'warn');
      return;
    }

    const opts = leseWerteliste(csv)
      .map((e) => ({ id: e.id, title: { en: capitalize(e.id), de: capitalize(e.id) } }));
    if (opts.length === 0) return;

    let currentValue = this.getCapabilityValue(capabilityId);

    // Der Wechsel von blossen Werten zu einer Zuordnung scheiterte an der Pruefung
    // darunter, und zwar bei jedem, der ihn vornahm.
    //
    // Wer vorher "0,1,2,3,4" eingetragen hatte, stand mit einem rohen "4" in der
    // Faehigkeit. Traegt er nun "auto=0,…,heat=4" ein, ist "4" in der neuen Liste
    // nicht mehr enthalten — die Liste heisst jetzt auto bis heat —, also wurde die
    // Umstellung abgelehnt und die alte Auswahl blieb stehen. Im Waehler standen
    // weiter Ziffern, und ankommende Werte wurden als "heat" gesetzt, was die alte
    // Auswahl nicht kennt: verworfen. Beide Beschwerden, eine Ursache.
    //
    // Ist der aktuelle Wert also ein Geraetewert, der sich zuordnen laesst, wird er
    // mit umgestellt, statt die Umstellung zu verweigern.
    if (zuordnung && currentValue !== null && currentValue !== undefined
        && !opts.some((o) => o.id === currentValue)) {
      const uebersetzt = rohZuId(csv, currentValue);
      if (opts.some((o) => o.id === uebersetzt)) {
        await this.setCapabilityValue(capabilityId, uebersetzt).catch(() => {});
        this._appLog(`${capabilityId}: "${currentValue}" is the device's own value for `
          + `"${uebersetzt}" — carried over so the new list can take effect.`, 'info');
        currentValue = uebersetzt;
      }
    }

    if (currentValue !== null && currentValue !== undefined
        && !opts.some((o) => o.id === currentValue)) {
      this._appLog(
        `${capabilityId}: cannot restrict options to [${opts.map((o) => o.id).join(', ')}] — ` +
        `current value "${currentValue}" is not in that list. ` +
        `Update the device to a supported value first, or include "${currentValue}" in the setting.`,
        'warn',
      );
      return;
    }

    try {
      const changed = await this._setCapabilityOptionsIfChanged(capabilityId, { values: opts });
      if (changed) this._appLog(`${capabilityId} options → ${opts.map((o) => o.id).join(', ')}`, 'info');
    } catch (err) {
      this._appLog(
        `setCapabilityOptions(${capabilityId}) failed: ${err.message}. ` +
        `Values: [${opts.map((o) => o.id).join(', ')}]`,
        'warn',
      );
    }
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────────

  /**
   * Flow-Ausloeser fuer Capabilities, deren Wechsel gemeldet werden soll.
   *
   * Homey erzeugt "wurde eingeschaltet" nur fuer seine eigenen Capabilities. Fuer
   * child_lock, oscillate und die uebrigen von der App definierten entsteht nichts,
   * also muss der Treiber selbst merken, dass sich etwas geaendert hat.
   *
   * @param {Object<string,string>} map  Capability -> Kartenbezeichner
   */
  _registerChangeTriggers(map) {
    this._changeTriggers = {};
    for (const [capability, cardId] of Object.entries(map)) {
      this._changeTriggers[capability] = this.homey.flow.getDeviceTriggerCard(cardId);
    }
  }

  /**
   * Schreibt eine Capability und meldet einen echten Wechsel an ihren Ausloeser.
   *
   * Ohne registrierten Ausloeser genau das, was vorher an dieser Stelle stand - die
   * Treiber koennen also alle darauf umgestellt werden, auch die ohne Ausloeser.
   *
   * Der erste Wert nach dem Verbinden loest nicht aus. Vorher steht dort null, und das
   * ist kein Wechsel, sondern der erste Blick auf einen Zustand, den das Geraet die
   * ganze Zeit schon hatte. Sonst feuerte jede Reconnect-Welle eine Runde Flows.
   */
  /**
   * Eine feste Wattzahl melden, statt Homey schaetzen zu lassen.
   *
   * Homey multipliziert den hinterlegten Verbrauch mit dem Dimmwert, sobald ein Geraet
   * `dim` fuehrt. Bei vielen LED-Leuchten ist das schlicht falsch: sie ziehen bei jeder
   * Dimmstufe nahezu dasselbe, und wer viele davon hat, verzerrt damit seine ganze
   * Energiebilanz. Ein *gemessenes* measure_power hat bei Homey Vorrang vor jeder
   * Schaetzung - also liefert die App eines, sobald jemand die Wattzahl kennt.
   *
   * Untaetig, solange power_on_watts fehlt oder 0 ist. Treiber ohne diese Einstellung
   * kommen hier durch, lesen undefined und kehren sofort zurueck; die Faehigkeit
   * entsteht bei 0 gar nicht erst.
   *
   * @param {boolean} [an] Der Zustand, falls er noch nicht in der Faehigkeit steht -
   *   im Capability-Listener laeuft dieser Aufruf, bevor Homey den Wert uebernimmt.
   */
  async _applyFixedPower(an) {
    const ein = Number(this.getSetting('power_on_watts'));
    if (!(ein > 0)) return;
    if (!this.hasCapability('measure_power')) return;
    const zustand = an === undefined ? this.getCapabilityValue('onoff') === true : an === true;
    const aus  = Number(this.getSetting('power_off_watts'));
    const watt = zustand ? ein : (Number.isFinite(aus) && aus > 0 ? aus : 0);
    await this.setCapabilityValue('measure_power', watt).catch(() => {});
  }

  async _applyCapability(capability, value) {
    // Die verbleibende Zeit fuehrt vorgabemaessig Stunden und ist bei 24 gedeckelt.
    // Ein Geraet, das dort Minuten meldet, lief in die Decke: 59 Minuten Restzeit
    // standen als "24 h" da, weil Homey den Wert auf das Hoechstmass kappte. Bei
    // einem Ventilator, dessen Timer hoechstens vier Stunden kennt, war 24 nicht
    // bloss falsch, sondern unmoeglich.
    //
    // Der erste Anlauf rechnete um, und 59 Minuten wurden 1,0 Stunden. Richtig, aber
    // unbrauchbar — der Meldende wandte ein, dass "59 min" mehr sagt, und er hat
    // recht. Also wird nicht gerechnet, sondern beschriftet: die Kachel traegt die
    // Einheit, in der das Geraet zaehlt, und zeigt dessen Zahl unveraendert.
    if (capability === 'countdown_left') await this._richteRestzeitEin();

    // Umschlossen statt umgeschrieben: die Ausloeser-Logik darunter bleibt Wort fuer
    // Wort, wie sie war, und die Leistung haengt sich hinten an. Sie an den drei
    // Ausgaengen der Methode einzeln nachzutragen hiesse, drei Stellen richtig zu
    // halten statt einer.
    await this._applyCapabilityWert(capability, value);
    if (capability === 'onoff') await this._applyFixedPower(Boolean(value));
  }

  /**
   * Beschriftet die Restzeit-Kachel in der Einheit, die das Geraet benutzt.
   *
   * Der Helfer merkt sich den zuletzt gesetzten Stand, also kostet der Aufruf nach
   * dem ersten Mal nichts. Deshalb steht er hier und nicht in sechs Treibern —
   * und eine geaenderte Einstellung wirkt beim naechsten Wert von selbst.
   */
  async _richteRestzeitEin() {
    const inMinuten = !!this.getSetting('dp_countdown_left_minutes');
    await this._setCapabilityOptionsIfChanged('countdown_left', inMinuten
      ? { units: { en: 'min', de: 'Min' }, min: 0, max: 1440, step: 1 }
      : { units: { en: 'h', de: 'Std' }, min: 0, max: 24, step: 1 }).catch(() => {});
  }

  async _applyCapabilityWert(capability, value) {
    if (!this.hasCapability(capability)) return;
    const card = this._changeTriggers?.[capability];
    if (!card) {
      await this.setCapabilityValue(capability, value).catch(() => {});
      return;
    }
    const prev = this.getCapabilityValue(capability);
    await this.setCapabilityValue(capability, value).catch(() => {});
    if (prev === null || prev === undefined || prev === value) return;
    // Der Wert reist im Zustand, nicht als Token: die Karte traegt eine Auswahl
    // "eingeschaltet / ausgeschaltet", und der Run-Listener vergleicht beides.
    card.trigger(this, {}, { enabled: String(value) }).catch(() => {});
  }

  async onDeleted() {
    this._stopPolling();
    this._stopAutoReconnect();
    clearTimeout(this._snapshotDebounceTimer);
    clearTimeout(this._lastSeenTimer);
    for (const p of Object.values(this._pendingDps || {})) clearTimeout(p?.timer);
    this._befehleVergessen();
    clearTimeout(this._pushFollowUpTimer);
    clearTimeout(this._offlineGraceTimer);
    clearTimeout(this._unavailableTimer);
    clearTimeout(this._initialGetTimer);
    if (this._gapBackfillTimer) this.homey.clearTimeout(this._gapBackfillTimer);
    // Untergeraete, die ueber dieses Geraet liefen, haben damit keinen Weg mehr. Sie
    // suchen weiter: wird das Gateway neu angelegt, finden sie es wieder.
    this._untergeraeteMelden('_gatewayEntfernt');
    this._untergeraete = null;
    if (this._conn) {
      this._conn.removeAllListeners();
      this._conn.destroy(); // sets _stopped=true, prevents zombie reconnects
      this._conn = null;
    }
    await this._onDeleted(); // driver-specific cleanup
    await this._flushStoreSave(); // write final DPS state before device is removed

    // Remove this device's entry from the global dp_snapshot so DP Debug does not
    // show ghost entries for devices that have been deleted.
    try {
      const snapshot = this.homey.settings.get('dp_snapshot') || {};
      if (Object.prototype.hasOwnProperty.call(snapshot, this.getData().id)) {
        delete snapshot[this.getData().id];
        this.homey.settings.set('dp_snapshot', snapshot);
      }
    } catch (e) {}

    this.log('Device deleted');
  }
}

module.exports = BaseTuyaDevice;
