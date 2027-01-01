'use strict';

const { EventEmitter } = require('events');
const TuyAPI = require('./SafeTuyAPI');

const RECONNECT_BASE_MS    = 3000;   // first attempt ≈3 s; backs off exponentially to RECONNECT_MAX_MS
const RECONNECT_MAX_MS     = 300000;
const CMD_TIMEOUT_MS       = 5000;
const HEARTBEAT_TIMEOUT_MS = 30000; // 30 s — detect dead sockets twice as fast

// A second watchdog, watching something the heartbeat cannot see.
//
// The heartbeat only proves the socket is alive at the transport level: the device
// answered a keep-alive ping. Firmware can reach a state where it keeps answering
// those and stops answering anything else — no reply to a status query, no pushed
// report — and the connection then looks perfectly healthy while delivering nothing.
// Because every incoming keep-alive rearms the heartbeat watchdog, that state was
// permanent: no disconnect was ever declared, no reconnect was ever scheduled, and
// nothing was written to the log. Commands hid it rather than revealing it — on
// 3.4/3.5 a SET is fire-and-forget by design, so a command dispatched into that
// socket resolves successfully, Homey updates the capability, and the device does
// not move. A flow reports success and the lamp stays off.
//
// So absence of *data* is tracked separately from absence of *socket liveness*, and
// only real device reports reset it — never a keep-alive. The window is three polling
// cycles, because a device asked every 30 s that has said nothing for 90 s is not
// merely quiet. It is deliberately generous: reconnecting costs a real outage, and on
// 3.5 a rebuilt handshake occasionally stalls, so this must fire on a genuine fault
// and never on a slow answer.
const DATA_TIMEOUT_CYCLES = 3;

// Nach wie vielen unbeantworteten Statusabfragen in Folge die App den Verdacht ausspricht.
// Zwei, nicht eine: eine einzelne kann das Geraet gerade beschaeftigt gewesen sein. Zwei
// hintereinander auf einer Verbindung, auf der ausserdem noch nie Daten ankamen, sind
// kein Zufall mehr. Bei 30 s Abfragetakt steht der Hinweis damit nach gut einer Minute da.
const SILENT_GETS_BEFORE_HINT = 2;
const DATA_TIMEOUT_MIN_MS = 90000;

// Upper bound on a whole connection attempt, because the library does not have one.
// TuyAPI guards the TCP handshake with its own 5 s timeout but clears it the moment
// the socket connects — and protocol 3.4/3.5 then waits for a session-key exchange
// without ever resolving or rejecting if the device does not answer. That state is
// silent and permanent: connect() never returns, so the catch below never runs, no
// reconnect is scheduled, and the heartbeat watchdog was never started because it
// only starts on 'connected'. A device stuck there stays offline until the app is
// restarted, which is exactly what a network outage produced: the reconnect loop
// rotates the protocol version, and if the network returns while it sits on 3.4 or
// 3.5, the first successful TCP connection wedges the device for good.
// 15 s is comfortably above TuyAPI's own 5 s TCP guard plus a local handshake, so
// this only fires where the library has no timeout at all.
const CONNECT_TIMEOUT_MS   = 15000;

// Protocol versions tried in order when the configured version keeps failing.
// Handles devices that changed protocol after a firmware OTA update.
//
// Deliberately the same list pairing uses, imported rather than repeated. The two
// had drifted: pairing tried 3.2 but this rotation did not, so a device on 3.2 —
// some curtain motors are — paired correctly and then, if it ever lost the
// connection long enough to trigger the rotation, never got 3.2 offered again.
const { VERSIONS_TO_TRY: VERSION_FALLBACKS } = require('./autoDetect');
const VERSION_ROTATE_AFTER = 5;  // rotate to next version after this many consecutive failures
// Nach wie vielen Fehlschlaegen in Folge auch eine Version wieder in Frage gestellt
// wird, unter der schon Daten ankamen. Firmware kann per OTA die Version wechseln, und
// ein Geraet, das danach nie wieder gefunden wird, waere schlimmer als eine
// ueberfluessige Suche. Hoch genug, dass ein gemeldeter Fall - zwanzig Fehlschlaege in
// vier Minuten an einem Geraet, das kurz zuvor 903 Pakete geliefert hatte - die Suche
// nicht mehr ausloest.
const PATIENCE_AFTER_DATA = 60;
// Abstand zwischen zwei Versuchen, solange die Protokoll-Suche noch laeuft.
// Mit der normalen Staffelung dauert eine volle Runde durch alle fuenf Versionen
// 71 Minuten, weil die Wartezeit ueber die Runde hinweg mitwaechst - obwohl das
// Geraet nachweislich antwortet und nur die Version nicht stimmt.
const ROTATE_PROBE_MS      = 15000;
// Versionen, bei denen die Bibliothek beim Verbinden nichts sendet. Auf 3.4 und
// 3.5 geht die Sitzungsschluessel-Aushandlung raus, hier nicht ein Byte.
const SILENT_ON_CONNECT    = new Set(['3.1', '3.2', '3.3']);
// Bis hierher gilt ein Abbruch als "sofort": lange genug fuer einen Handshake
// waere es nicht, und ein Geraet, das erst nach Sekunden aufgibt, hat ein
// anderes Problem als ein besetzter Verbindungsplatz.
const IDLE_RESET_MS        = 1000;
// Wie kurz nach einer Statusabfrage ein Abbruch noch als ihre Folge gilt. Im gemeldeten
// Fall kam das ECONNRESET binnen einer Sekunde nach der Abfrage.
const ABFRAGE_RESET_MS     = 3000;
const PUSH_ONLY_AFTER      = 3;  // consecutive GET timeouts before calling a device push-only

// Errors that mean the device is not on the network at all — no route to the
// address, or nothing answering there. The protocol version cannot be the cause of
// these, so the rotation above is skipped for them. It used to run regardless,
// which put "5 failures — trying protocol 3.3" in the log of a device whose real
// problem was a changed IP address, and sent people hunting through protocol
// settings. Timeouts are deliberately not in this list: a protocol mismatch can
// stall the handshake and surface as a timeout, so those must still rotate.
const UNREACHABLE_CODES = ['EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH', 'ENETDOWN', 'ENOTFOUND'];
const isUnreachable = (msg) => UNREACHABLE_CODES.some((code) => msg.includes(code));

// Whether a message describes a timeout. Deliberately not a bare includes('timeout'):
// TuyAPI's own connect timeout says "connection timed out", with a space, so a test
// for the single word missed the most common failure of all — it was filed as an
// error rather than a warning and got no explanatory hint.
/**
 * Kuerzt den Hex-Anhang, den die Bibliothek an Parser-Fehler haengt.
 *
 * "HMAC mismatch: expected …, was …. 000055aa…aa55" traegt das ganze Paket als Hex mit,
 * rund 300 Zeichen. Dadurch ist jede dieser Zeilen einmalig, und _throttleLog fasst
 * Wiederholungen zusammen, indem es Zeilen vergleicht - es konnte also nie greifen. In
 * einem gemeldeten Fall haben dreissig solcher Dumps in dreissig Sekunden den Ringpuffer
 * leergedrueckt, und das eingeschickte Bundle enthielt nichts mehr von dem Zeitraum, um
 * den es ging.
 *
 * Der Anfang bleibt stehen - er sagt, ob ueberhaupt ein Tuya-Rahmen ankam (000055aa).
 * Der Rest ist ohne den Schluessel nicht lesbar und hilft niemandem.
 */
const kuerzeHex = (msg) => String(msg).replace(
  /[0-9a-f]{48,}/gi, (treffer) => `${treffer.slice(0, 16)}…[${treffer.length / 2} bytes]`);

/**
 * Reduziert einen Parser-Fehler auf seine Art.
 *
 * Fuer ein Paket, das verworfen wird, traegt die Kennung nichts bei - ohne den
 * Schluessel ist sie nicht lesbar, und am Vorgehen aendert sie nichts. Was zaehlt, ist
 * die Art des Fehlers und wie oft er auftritt, und dafuer muss die Zeile ueber alle
 * Pakete hinweg *dieselbe* sein: _throttleLog fasst zusammen, indem es Zeilen
 * vergleicht. Solange Hashes oder Hex darin stehen, ist jede Zeile einmalig und nichts
 * wird zusammengefasst.
 *
 *   HMAC mismatch: expected 50682f54…, was b7e2c8a4…. 000055aa…aa55   ->   HMAC mismatch
 *
 * Genau daran ist es einmal gescheitert: dreissig solcher Zeilen in dreissig Sekunden
 * haben den Ringpuffer leergedrueckt, und das eingeschickte Support-Bundle enthielt
 * nichts mehr aus dem Zeitraum, um den es ging.
 */
const fehlerart = (msg) => String(msg)
  .replace(/expected\s+[0-9a-f]+\s*,?\s*was\s+[0-9a-f]+/gi, '')
  .replace(/[0-9a-f]{16,}/gi, '')
  .replace(/[\s:.,]+$/, '')
  .replace(/\s{2,}/g, ' ')
  .trim();

/**
 * Liest die Protokollversion aus einem Rohrahmen, den wir nicht entziffern konnten.
 *
 * Jeder Tuya-Rahmen ausser 3.2 traegt seine Version als drei ASCII-Zeichen am Anfang
 * der Nutzlast, gefolgt von einer 16-stelligen Signatur aus Hex-Ziffern:
 *
 *     000055aa 00000000 00000008 0000008b 00000000 | "3.1" "4d150ce08b95a30d" Base64…
 *
 * Kommt so ein Rahmen in der falschen Rahmung an, scheitert das Entziffern - die drei
 * Zeichen bleiben aber lesbar. Die Bibliothek haengt den ganzen Rohrahmen an ihre
 * Fehlermeldung, die Antwort steht also in der Fehlerzeile selbst. In einem gemeldeten
 * Fall stand sie dort sieben Stunden lang, waehrend die App sich vergeblich mit einer
 * anderen Version abmuehte.
 *
 * Die Signatur wird mitgeprueft, und zwar streng: "332e3x" allein koennte auch zufaellig
 * im verschluesselten Teil stehen, und eine Version auf Verdacht zu verstellen waere
 * schlimmer als keine. Sechzehn ASCII-Hex-Ziffern dahinter kommen dort praktisch nie
 * zufaellig vor.
 *
 * Gesucht wird in jedem langen Hex-Lauf, nachdem die Pruefsummen entfernt sind. Bei
 * "HMAC mismatch" und "CRC mismatch" stellt die Bibliothek erwartete und berechnete
 * Pruefsumme vor den Rahmen - "expected <64 Hex>, was <64 Hex>. <Rahmen>". Gelesen
 * wurde nur der erste Lauf, also die erwartete Pruefsumme, und darin steht nie eine
 * Version. Genau der Fall, in dem ein 3.1-Geraet mit 3.4 oder 3.5 angesprochen wird,
 * blieb so unerkannt.
 *
 * @param {string} text Fehlermeldung; der Hex-Anhang wird darin gesucht.
 * @returns {string|null} '3.1' … '3.5', oder null
 */
const versionAusRahmen = (text) => {
  const ohnePruefsummen = String(text)
    .replace(/expected\s+[0-9a-f]+\s*,?\s*was\s+[0-9a-f]+/gi, '');
  for (const hex of ohnePruefsummen.match(/[0-9a-f]{40,}/gi) || []) {
    // 332e3x = "3.x"; danach 32 Hex-Zeichen = 16 ASCII-Zeichen der Signatur, die
    // ihrerseits nur Hex-Ziffern sein duerfen (0-9 = 30-39, a-f = 61-66).
    const treffer = hex.toLowerCase().match(/332e3([1-5])((?:3[0-9]|6[1-6]){16})/);
    if (treffer) return `3.${treffer[1]}`;
  }
  return null;
};

/**
 * Steht dieser Fehlercode des Geraets in der Meldung - als Zahl fuer sich?
 *
 * Gesucht wurde mit includes('904') und includes('900'), und das traf auch mitten in
 * Hex-Dumps: die Zerteilungsfehler der Bibliothek haengen den ganzen Rohrahmen an, ein
 * paar hundert Hex-Zeichen, und darin steht "900" oder "904" bei jedem siebten bis
 * zehnten Rahmen. Weil diese Pruefung vor allen anderen laeuft, verschwand ein solcher
 * Fehler dann stumm - samt Versionserkennung aus dem Rahmen und HMAC-Hinweis.
 *
 * Wie die Meldung des Geraets genau lautet, ist nirgends festgehalten. Darum zaehlt die
 * Zahl, sobald keine Ziffer an ihr haengt - "Error 904", "904: ...", "err904" bleiben
 * erkannt -, nachdem lange Hex-Laeufe (Rahmen, Pruefsummen) entfernt sind.
 */
const geraeteCode = (msg, code) => new RegExp(`(?<![0-9])${code}(?![0-9])`)
  .test(String(msg).replace(/[0-9a-f]{16,}/gi, ''));

const isTimeout = (msg) => {
  const m = String(msg).toLowerCase();
  return m.includes('timeout') || m.includes('timed out') || m.includes('etimedout');
};

/**
 * Wraps a TuyAPI connection with reconnect, heartbeat watchdog,
 * command queue, and protocol-aware set().
 *
 * Events:
 *   'connected'              – socket established
 *   'disconnected' (reason)  – socket closed or fatal error
 *   'data'         (dps)     – DPS object received
 *   'log'          ({message, level}) – internal log entry
 */
class TuyaConnection extends EventEmitter {
  constructor({ id, key, ip, version }) {
    super();
    this._id          = id;
    this._key         = key;
    this._ip          = ip;
    this._versionOrig = String(version || '3.3');  // configured version — never mutated
    this._version     = this._versionOrig;

    this._tuya              = null;
    this._connected         = false;
    this._cmdQueue          = Promise.resolve();
    this._commandGapMs      = 0;     // 0 = kein Abstand; gesetzt aus den Geraeteeinstellungen
    this._spurMs            = 0;     // 0 = keine Verbindungs-Spur; siehe setTrace
    this._controlUid        = false; // alternatives Befehlsformat; siehe setControlUid
    this._befehleOffen      = 0;     // Schaltbefehle, deren Antwort noch aussteht
    this._abfrageAm         = 0;     // wann zuletzt eine Statusabfrage hinausging
    this._lastCommandAt     = 0;
    this._heartbeatTimer    = null;
    this._pingTimer         = null;  // outbound keepalive ping
    this._dataTimer         = null;  // data watchdog — see DATA_TIMEOUT_CYCLES
    this._dataTimeoutMs     = 0;     // 0 = disabled; set by the device layer from its polling interval
    // Latched the first time this device answers something we asked it for, and
    // deliberately never reset — not even across reconnects. It is what separates a
    // device that has stopped answering from firmware that never answers at all:
    // push-only devices reply to nothing and would otherwise be torn down every 90 s
    // for being quiet, which is exactly the reconnect churn this must not cause.
    this._answersPolls      = false;
    // Ob dieses Geraet seit dem App-Start jemals ein lesbares Paket geliefert hat.
    // Anders als _answersPolls zaehlt hier auch, was es von sich aus schickt: die Frage
    // ist nicht, ob es antwortet, sondern ob wir es ueberhaupt verstehen.
    this._everReceivedData  = false;
    // Aus den Rohrahmen des Geraets gelesen - siehe versionAusRahmen. Anders als alles
    // andere, was die Rotation herausfindet, ist das keine Vermutung, sondern die
    // Auskunft des Geraets ueber sich selbst. Sie zu verwerfen und weiterzusuchen waere
    // schlechter als jede Suche: ein gemeldeter Fall stand auf der richtigen, vom Nutzer
    // eingetragenen Version und wanderte nach fuenf Fehlschlaegen davon weg.
    this._versionFromFrames = null;
    // Die Version, unter der zuletzt etwas Entziffertes ankam. Der staerkste Beleg, den
    // es gibt: hier hat nicht nur die Rahmung gestimmt, sondern auch der Schluessel.
    // _versionProven faellt bei jedem Verbindungsaufbau zurueck - zu Recht, eine offene
    // Leitung beweist nichts -, aber empfangene Daten sind kein Zustand der Leitung,
    // sondern eine Tatsache ueber das Geraet, und die bleibt.
    this._versionThatWorked = null;
    this._connectedAt       = 0;     // for the connection summary in the disconnect log
    this._packetsIn         = 0;     // data packets received on the current connection
    this._noNewDataCount    = 0;     // consecutive "904 / no new data" replies
    this._getsUnanswered    = 0;     // Statusabfragen ohne Antwort auf dieser Verbindung
    // Anders als _getsUnanswered bricht ein Push diese Serie nicht, nur eine Antwort auf
    // eine eigene Abfrage. Sie entscheidet, ob ein Push noch eine Nachfrage bekommt.
    this._abfragenOhneAntwort = 0;
    // Ueber alle Verbindungen dieses App-Laufs summiert, fuer das Support-Bundle.
    // Einzelne Verbindungen sagen wenig; erst die Reihe zeigt das Muster. Im
    // gemeldeten Fall war die Paketrate ueber dreissig Verbindungen hinweg konstant
    // 2,16/s - ein Geraet, das stur sendet, waehrend niemand auf die richtigen
    // Nummern hoert. Von Hand aus dreissig Logzeilen herausdividiert; das kann die
    // Verbindung ebensogut selbst mitfuehren.
    this._stats = { connects: 0, upMs: 0, packets: 0, longestMs: 0, everData: false };
    this._silentDiagnosed   = false; // Verdacht schon ausgesprochen? Einmal je Verbindung.
    this._provenTimer       = null;  // see _markConnectionProven
    this._versionProven     = false;
    // Bewiesen durch gelesene Daten - nicht nur durch eine Verbindung, die steht. Nur das
    // darf die Version speichern; siehe _markConnectionProven.
    this._versionBelegt     = false;
    this._versionsExhausted = false;  // alle Versionen einmal durch?
    this._protocolLocked    = false;  // Rotation vom Nutzer abgeschaltet?
    this._reconnectTimer    = null;
    this._reconnectAttempts = 0;
    this._versionTried      = null;  // Set<string> — populated during protocol rotation
    this._statusTimeouts    = 0;     // consecutive GET timeouts — see the push-only hint
    this._getPending        = false;
    this._refreshPending    = false;
    this._stopped           = false;  // set by destroy() — prevents all reconnects after teardown

    // Log-spam throttle state
    this._lastLogMsg        = null;
    this._logRepeatCount    = 0;
  }

  get connected()        { return this._connected; }
  /**
   * True once this connection has decoded data on its protocol version - see
   * _markConnectionProven. `connected` alone does not mean that, and neither does a
   * connection that merely stays up: Fix It stores what this says.
   */
  get versionProven()    { return this._versionBelegt; }
  /**
   * Was diese Verbindung ueber den ganzen App-Lauf hinweg getan hat.
   *
   * Die laufende Verbindung wird mitgerechnet, sonst zeigt ein Bericht, der waehrend
   * einer langen stabilen Verbindung erstellt wird, ausgerechnet diese nicht.
   */
  get stats() {
    const laufend = this._connectedAt ? Date.now() - this._connectedAt : 0;
    const upMs    = this._stats.upMs + laufend;
    const packets = this._stats.packets + this._packetsIn;
    return {
      connects:  this._stats.connects,
      upMs,
      longestMs: Math.max(this._stats.longestMs, laufend),
      avgMs:     this._stats.connects ? Math.round(upMs / this._stats.connects) : 0,
      packets,
      perSecond: upMs > 1000 ? packets / (upMs / 1000) : 0,
      everData:  this._stats.everData || this._packetsIn > 0,
      // Nur die laufende Verbindung. everData haelt fuer den ganzen App-Lauf und taugt
      // nicht als Beweis, dass der Schluessel jetzt stimmt - siehe findStaleKeys.
      dataThisConnection: this._connected === true && this._packetsIn > 0,
    };
  }
  /** True while a GET request is in flight — false means incoming data is a push. */
  /**
   * True while a poll we initiated is awaiting its reply — covers both the full
   * GET and a DP_REFRESH request. The device layer uses this to tell a solicited
   * reply from an unsolicited push, so that a reply we asked for does not also
   * trigger a redundant follow-up GET.
   */
  get isPollInFlight()   { return this._getPending || this._refreshPending || this._stelltAntwortZu === true; }
  /**
   * Das Geraet schickt von sich aus, laesst aber Statusabfragen auf dieser Verbindung
   * unbeantwortet - zwei in Folge. Dann bringt die Nachfrage nach einem Push nichts.
   * MarcoV: zwei IBC-Fuellstandssensoren, Abfragetakt 0, und trotzdem tausende
   * unbeantwortete Abfragen, weil jeder Pegel-Push eine nach sich zog. Nach einem
   * Neuverbinden wird wieder gefragt.
   */
  get ignoresStatusRequests() {
    return this._abfragenOhneAntwort >= SILENT_GETS_BEFORE_HINT && this._packetsIn > 0;
  }
  /** True for protocol 3.4 and 3.5 — fire-and-forget SET, status pushed asynchronously. */
  get _isNewProtocol()   { return this._version === '3.4' || this._version === '3.5'; }

  async connect() {
    if (this._stopped) return;  // destroyed — never reconnect

    // AES requires a key of exactly 16, 24, or 32 bytes. Tuya local keys are always 16
    // ASCII characters. If the user pasted a truncated or invalid key the cipher throws
    // an unhandled RangeError inside TuyAPI's own ping timer — catch it here before any
    // socket work starts and bail without scheduling a reconnect (wrong key won't self-heal).
    const keyLen = Buffer.byteLength(this._key || '', 'utf8');
    if (keyLen !== 16 && keyLen !== 24 && keyLen !== 32) {
      this._emit('log',
        `Invalid local key length (${keyLen} bytes) — Tuya local keys must be exactly 16 characters. ` +
        `Update "Local Key" in device Settings.`,
        'error');
      return;
    }

    this._stopHeartbeatWatchdog();
    this._stopDataWatchdog();
    this._stopProvenTimer();
    // Nothing can still be in flight on a socket we are about to replace, and a
    // stale flag here would block every future poll.
    this._getPending     = false;
    this._refreshPending = false;
    this._befehleOffen   = 0;
    this._abfrageAm      = 0;
    this._closeSocket();

    this._tuya = new TuyAPI({
      id:                this._id,
      key:               this._key,
      ip:                this._ip,
      version:           this._version,
      issueGetOnConnect: false,
      spurMs:            this._spurMs,
      controlUid:        this._controlUid,
    });

    // Every frame of the connection's first seconds, when the device asks for it.
    // Not throttled: each line carries its own time, and repetition is the point.
    // Into the log as before, and once more as 'trace' for the support bundle, which
    // keeps the lines apart from the log - see addSpur in app.js.
    this._tuya.on('trace', (zeile) => {
      this._emit('log', zeile, 'info');
      this.emit('trace', zeile);
    });

    this._tuya.on('connected', () => {
      // Guard: destroy() may have been called while connect() was in flight.
      // If so, immediately close the socket and do not start the heartbeat watchdog
      // or emit 'connected' — that would turn this into a zombie connection.
      if (this._stopped) {
        try { this._tuya?.removeAllListeners(); } catch (e) {}
        try { this._tuya?.disconnect(); } catch (e) {}
        return;
      }
      this._connected         = true;
      this._statusTimeouts    = 0;
      this._lastLogMsg        = null;
      this._logRepeatCount    = 0;
      // The failure counter and the protocol rotation are deliberately NOT reset here.
      // See _markConnectionProven: an open socket is not proof that this version works.
      this._startProvenTimer();
      // Der Hinweis, die Einstellung auf die laufende Version zu aendern, steht in
      // _markConnectionProven und nicht hier. Hier waere er ein Rat auf Verdacht: die
      // Verbindung kann Millisekunden spaeter wieder zusammenfallen, und dann empfiehlt
      // die App eine Version, die gerade nicht funktioniert hat.
      this._connectedAt        = Date.now();
      this._versionProven      = false;
      this._versionBelegt      = false;
      this._packetsIn          = 0;
      this._noNewDataCount     = 0;
      this._getsUnanswered     = 0;
      this._abfragenOhneAntwort = 0;
      this._silentDiagnosed    = false;
      this._stats.connects++;
      this._resetHeartbeatWatchdog();
      // Arms only for devices already known to answer — see _answersPolls.
      this._resetDataWatchdog();
      this.emit('connected');
    });

    this._tuya.on('disconnected', () => {
      this._handleDisconnect('socket closed');
    });

    // The library wanted to turn a status request into a write. SafeTuyAPI refused —
    // said here, because otherwise nobody could tell it had ever been close.
    this._tuya.on('read-write-refused', ({ dps, version } = {}) => {
      this._throttleLog(
        `The device rejected a status request, and the library was about to write null to `
        + `DP ${(dps || []).join(', ')} to read it another way (protocol ${version}). Not sent: `
        + 'a status request must never write to a device. Its own reports are used instead.',
        'warn');
    });

    this._tuya.on('error', (err) => {
      const msg = err?.message || String(err || 'unknown');

      // Error 904 = "no new data" on protocol 3.4/3.5 — the device is still connected
      // and responding; it simply has no state changes to report since the last poll.
      // This is normal behaviour, not a fault. Silently ignore it so it never appears
      // in the log and never triggers a reconnect.
      //
      // Counted all the same. A single 904 is routine; an unbroken run of them is a
      // device that is talking to us and reporting nothing, which is one of the two
      // ways the silent-but-connected state shows up — and the reason that state left
      // no trace at all in the log. The count is not acted on here, only carried into
      // the data watchdog's message so the log says which of the two it was.
      if (geraeteCode(msg, 904)) { this._noNewDataCount++; return; }

      // Error 900 = IR/RF blaster has no persistent DP state to return — the device is
      // reachable and can accept SET commands, but status() GET returns nothing.
      // Silently ignore so the connection stays up and commands still work.
      if (geraeteCode(msg, 900)) return;

      // "Timeout waiting for status response" = push-only firmware that does not respond
      // to schema GET requests at all. The device IS connected (TCP is up) and will push
      // DPs proactively and accept SET commands. Disconnecting here causes an endless
      // connect → GET timeout → disconnect loop that prevents any commands from going through.
      if (msg.toLowerCase().includes('timeout') && msg.toLowerCase().includes('status')) {
        // Not always a status request. The library's set() reports its own timeout in
        // exactly these words, while a plain get() waits without a limit and never
        // ends up here (see _noteGetUnanswered). So with a command outstanding, this
        // is that command - and set() below already says so in its own words. Counting
        // it here gave every unanswered ON/OFF a second line, "GET timed out ... looks
        // push-only, set Polling Interval to 0", on a device whose polling was 0.
        // What still arrives here: a read that goes through set() - protocol 3.2.
        if (this._befehleOffen > 0) return;
        // Only call a device push-only once it has failed to answer repeatedly. A single
        // timeout is usually the device being briefly busy — the old message announced
        // the diagnosis on the first one and told the user to switch off polling, on a
        // device that answers a status request perfectly well the rest of the time.
        this._statusTimeouts++;
        if (this._statusTimeouts >= PUSH_ONLY_AFTER) {
          this._throttleLog(
            `GET timed out ${this._statusTimeouts}× in a row — this device looks push-only: `
            + 'it never answers a status request. Set Polling Interval to 0 to stop asking.',
            'warn');
        } else {
          this._throttleLog('GET timed out — no status response this time', 'info');
        }
        return;
      }

      // A truncated or corrupt frame makes the packet parser read past the end of
      // the buffer. The socket itself is still fine, so tearing the connection down
      // and reconnecting over a single bad frame only causes an outage — the next
      // packet almost always parses normally. Log it and carry on.
      // Steht die Version im Rahmen, ist die Suche vorbei.
      //
      // Vor allen anderen Zweigen: ein Rahmen in fremder Rahmung erzeugt je nach Version
      // "Prefix does not match", "HMAC mismatch" oder "out of range", und alle drei
      // fuehren unten zu einer Behandlung, die die Antwort nicht braucht, weil sie sie
      // schon hat.
      const gelesen = versionAusRahmen(msg);
      if (gelesen && gelesen !== this._version && !this._protocolLocked) {
        this._throttleLog(
          `The device is sending protocol ${gelesen} frames while this connection speaks `
          + `${this._version} — switching to ${gelesen}. The version is written in plain `
          + 'text at the start of every frame, so this is what the device says about '
          + 'itself, not a guess.', 'warn');
        this._version           = gelesen;
        this._versionFromFrames = gelesen;
        this._versionProven = false;
        this._versionBelegt = false;
        this._versionTried  = null;
        this._versionsExhausted = false;
        this._reconnectAttempts = 0;
        this._handleDisconnect(`protocol ${gelesen} read from the device's own frames`);
        return;
      }

      // Dazu die Zerteilungsfehler - aber nur bei einem Geraet, von dem schon einmal
      // etwas Lesbares kam.
      //
      // "Prefix does not match" hat zwei sehr verschiedene Ursachen, und _packetsIn
      // trennt sie sauber:
      //
      //   Noch nie ein gutes Paket: auf dieser Adresse antwortet etwas, das kein Tuya-
      //     Geraet ist - eine neu vergebene DHCP-Adresse, ein anderer Dienst. Dann ist
      //     der Fehler die Diagnose, und _failureHint unten sagt genau das. Der muss
      //     durchkommen; ihn zu verschlucken hiesse, den einzigen brauchbaren Hinweis
      //     gegen Log-Ruhe einzutauschen.
      //
      //   Schon Pakete gehabt: das Geraet spricht mit uns, und ein Geraet, das zwei
      //     Meldungen je Sekunde schickt, bekommt seine Rahmen von TCP regelmaessig zu
      //     einem Stueck zusammengelegt. Der Parser stolpert ueber die Naht, der Socket
      //     ist in Ordnung, das naechste Paket liest sich normal. Deswegen die Verbindung
      //     abzureissen kostet eine echte Unterbrechung fuer nichts.
      //
      // Dieselbe Naht erzeugt noch drei andere Meldungen, je nachdem, wo der Parser im
      // Stueck stolpert: liest er die Laengenangabe hinter dem Ende, wirft Node selbst
      // "Attempt to access memory outside buffer bounds"; passt die Laenge nicht zum
      // Rest, kommt "Packet missing payload" oder "Suffix does not match". Die fuehrten
      // bisher zum Abbruch. Eine Waermepumpe, die mehrere Bloecke je Sekunde schickt,
      // verlor so 43 Verbindungen in 30 Stunden, jede nach Tausenden guter Pakete. Der
      // Parser zerlegt jedes Stueck einzeln und behaelt nichts davon, also liest sich
      // das naechste wieder normal.
      const zerteilung = this._packetsIn > 0
        && ['Prefix does not match', 'Packet too short', 'Packet missing payload',
          'Suffix does not match', 'outside buffer bounds', 'ERR_BUFFER_OUT_OF_BOUNDS']
          .some((art) => msg.includes(art));
      // Ein HMAC-Fehler haengt dagegen davon ab, was wir schon wissen. Auf einer
      // bewiesenen Version ist er dasselbe wie ein CRC-Fehler: ein verstuemmeltes Paket.
      // Auf einer unbewiesenen ist er der Hinweis, dass wir die falsche Version sprechen
      // und das Geraet in einer anderen Rahmung antwortet - dann muss er zum Abbruch
      // fuehren, sonst kommt die Rotation nie zur naechsten Version.
      const hmac = msg.includes('HMAC mismatch');
      if (msg.includes('out of range') || msg.includes('ERR_OUT_OF_RANGE')
          || msg.toLowerCase().includes('crc') || zerteilung
          || (hmac && this._versionProven)) {
        // Bewusst ohne Paketkennung — siehe fehlerart. Die Zeile muss ueber alle
        // Pakete hinweg dieselbe sein, sonst zaehlt die Drosselung nicht mit.
        this._throttleLog(`Ignoring malformed packet from device: ${fehlerart(msg)}`, 'warn');
        return;
      }

      // Timeouts are a real disconnect — the socket is dead.  Treat them the same
      // as any other error so we reconnect rather than leaving a zombie connection.
      //
      // Der HMAC-Fehler faellt hier zweimal aus der Reihe.
      //
      // Einmal beim Zusammenfassen: kuerzeHex laesst von jeder Signatur die ersten
      // sechzehn Zeichen stehen, also ist jede Zeile einmalig und _throttleLog - das
      // Zeilen vergleicht - kann nie greifen. Genau daran ist der geduldete Zweig
      // daneben schon einmal gescheitert; geheilt wurde damals nur er. In einem
      // gemeldeten Bericht standen elf dieser Zeilen, acht davon in zwei Minuten.
      // Ohne den Schluessel sagt die Signatur ohnehin niemandem etwas.
      //
      // Und einmal beim Hinweis: _failureHint kennt jeden anderen haeufigen Fehler,
      // nur diesen nicht. Er braucht aber die Verbindung, um beantwortet zu werden,
      // und ist deshalb kein statischer Zweig, sondern _hmacHint().
      const hint = this._isIdleReset(msg) ? this._idleResetHint()
        : hmac ? this._hmacHint()
        : this._laufendeVerbindungHint(msg) || this._exhaustedResetHint(msg)
          || TuyaConnection._failureHint(msg);
      const text = hmac ? fehlerart(msg) : kuerzeHex(msg);
      this._throttleLog(`${text}${hint}`, isTimeout(msg) ? 'warn' : 'error');
      this._handleDisconnect(msg);
    });

    this._tuya.on('data', (data) => {
      this._resetHeartbeatWatchdog();
      // Read before emitting: the device layer reads the same flag to tell a push
      // from a poll reply, and emitting first would let it clear underneath us.
      const solicited = this.isPollInFlight;
      if (data?.dps) { this._noteDeviceAnswered(solicited); this.emit('data', data.dps, data); }
    });

    // Responses to a DP_REFRESH request arrive on their own event, not on 'data'.
    // Some devices report certain DPs *only* in reply to such a request — notably
    // the packed voltage/current/power DPs on energy meters and EV chargers — so
    // without this handler those values are received and then silently dropped.
    this._tuya.on('dp-refresh', (data) => {
      this._resetHeartbeatWatchdog();
      const solicited = this.isPollInFlight;
      if (data?.dps) { this._noteDeviceAnswered(solicited); this.emit('data', data.dps, data); }
    });

    // Some TuyAPI builds emit 'heartbeat' for keep-alive packets.
    //
    // This rearms the heartbeat watchdog and nothing else. A pong says the socket is
    // open, not that the device is still reporting — see the data watchdog above.
    this._tuya.on('heartbeat', () => this._resetHeartbeatWatchdog());

    // The library's promise is raced against our own deadline — see CONNECT_TIMEOUT_MS
    // for why it needs one. The attempt keeps its own catch: once the race is decided
    // the loser still settles, and an unhandled rejection from it would be reported as
    // an app-level fault rather than the connection failure it is.
    let deadline;
    const attempt = this._tuya.connect();
    attempt.catch(() => {});
    try {
      await Promise.race([
        attempt,
        new Promise((_, reject) => {
          deadline = setTimeout(
            () => reject(new Error(`Handshake timed out after ${Math.round(CONNECT_TIMEOUT_MS / 1000)}s`)),
            CONNECT_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (err) {
      const msg  = err.message || String(err);
      const hint = this._exhaustedResetHint(msg) || TuyaConnection._failureHint(msg);
      if (this._stopped) return;  // destroyed — don't reconnect
      // Close it before retrying, not after. A stalled handshake leaves the socket
      // open, and Tuya firmware accepts exactly one local connection: leave it behind
      // and every later attempt is refused by our own orphan.
      this._closeSocket();
      this._throttleLog(`Connection failed: ${kuerzeHex(msg)}${hint}`,
        isTimeout(msg) ? 'warn' : 'error');
      // Ein gescheiterter Versuch ist kein Abbruch: _handleDisconnect kehrt bei
      // !_connected sofort zurueck, und das ist richtig so. Nur hat damit niemand
      // erfahren, dass ein Geraet unerreichbar ist, das noch nie erreichbar war —
      // nach einem App-Start blieb ein seit Wochen ausgestecktes Geraet auf Homeys
      // Vorgabe stehen, und die heisst "verfuegbar".
      this.emit('connect-failed', msg);
      this._scheduleReconnect(msg);
    } finally {
      clearTimeout(deadline);
    }
  }

  /**
   * Closes the underlying socket and drops it — including the case the library
   * itself will not handle.
   *
   * TuyAPI's disconnect() returns early while its own _connected flag is false,
   * which is precisely the state a stalled 3.4/3.5 key exchange leaves it in. The
   * socket then stays open while the reference to it is dropped, so nothing in the
   * process can ever close it, and it keeps the device's single connection slot
   * occupied for the lifetime of the app. Destroying the socket directly is the
   * only way out of that.
   */
  _closeSocket() {
    const tuya = this._tuya;
    if (!tuya) return;
    // Strip listeners first so events from the dying socket cannot fire on the
    // next connection's callbacks. Re-attach a no-op error handler so any
    // in-flight parse errors (e.g. HMAC mismatch) are absorbed, not thrown.
    try { tuya.removeAllListeners(); } catch (e) {}
    try { tuya.on('error', () => {}); } catch (e) {}
    // verwerfen statt disconnect und destroy: die Bibliothek behaelt sonst ihre eigene
    // Befehlswarteschlange, und der naechste wartende Befehl rief connect() auf - die
    // abgelegte Instanz baute einen zweiten Socket auf, fuehrte den Befehl bis zu 35 s
    // zu spaet aus oder belegte den einzigen Platz am Geraet bis zum App-Neustart.
    try { tuya.verwerfen(); } catch (e) {}
    this._tuya = null;
  }

  /**
   * Permanent teardown — called when the Homey device is deleted.
   * Sets _stopped so that any in-flight connect() or scheduled reconnect cannot
   * revive this connection (zombie-connection prevention).
   */
  destroy() {
    this._stopped = true;
    this.disconnect();
  }

  disconnect() {
    this._stopHeartbeatWatchdog();
    this._stopDataWatchdog();
    this._stopProvenTimer();
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    // _closeSocket removes the listeners before closing, so an in-flight async
    // connect() whose _tuya reference we just stole cannot fire callbacks on us.
    this._closeSocket();
    this._connected = false;
  }

  /**
   * Guards an in-flight request so a hung promise cannot wedge the pending flag.
   *
   * The library normally rejects unanswered requests after ~5 s, but a socket
   * replaced by a reconnect can leave a promise that never settles — and with the
   * flag stuck at true every later poll would return early, silently freezing all
   * values for the lifetime of the connection.
   */
  /**
   * @param {string} flag        Name des Anstehend-Kennzeichens
   * @param {string} was         Wie die Abfrage im Protokoll heissen soll
   * @param {Function} fn        Die Abfrage selbst
   * @param {Function} [aufStille] Laeuft, wenn die Zeit ablief, statt dass etwas kam
   */
  async _guarded(flag, was, fn, aufStille) {
    if (this[flag]) return undefined;
    this[flag] = true;
    let timer;
    let abgelaufen = false;
    try {
      const ergebnis = await Promise.race([
        fn(),
        new Promise((resolve) => {
          timer = setTimeout(() => { abgelaufen = true; resolve(undefined); },
            CMD_TIMEOUT_MS * 2);
        }),
      ]);
      // Beide Auswege waren stumm, und das war der Fehler: ein Geraet, das die Verbindung
      // annimmt und auf keine Abfrage antwortet, erzeugte keine einzige Logzeile. Im
      // gemeldeten Fall stand dort minutenlang "Connected" und sonst nichts, und niemand
      // konnte sehen, dass ueberhaupt gefragt worden war.
      if (abgelaufen && aufStille) aufStille();
      return ergebnis;
    } catch (e) {
      this._throttleLog(`${was} failed: ${e?.message || String(e)}`, 'warn');
      return undefined;
    } finally {
      clearTimeout(timer);
      this[flag] = false;
    }
  }

  /**
   * Eine Statusabfrage blieb ohne Antwort.
   *
   * Dass das ueberhaupt bemerkt werden muss, liegt an der Bibliothek: `get()` ruft
   * `_send()`, und `_send()` haengt seinen Aufloeser in eine Liste und wartet ohne
   * Zeitgrenze. Der pTimeout, der "Timeout waiting for status response" wirft, sitzt in
   * `set()` - nicht in `get()`. Eine Abfrage an ein stummes Geraet laeuft dort also
   * unbegrenzt weiter, ohne Ablehnung und ohne 'error'-Ereignis. Der Zweig weiter oben,
   * der diese Meldung auswertet, kann darum bei einer reinen GET-Stille nie greifen.
   *
   * Bleibt die Frage, was Stille bedeutet, und da ist der Fall enger als er aussieht:
   *
   * - Die Verbindung steht, sonst waeren wir nicht hier.
   * - Keep-Alives werden beantwortet, sonst haette der 30-s-Waechter laengst getrennt.
   * - Es kamen auf dieser Verbindung noch nie Daten (_packetsIn === 0).
   *
   * Ein Ping braucht den lokalen Schluessel nicht, eine Statusabfrage schon. Ein Geraet,
   * das jenen beantwortet und diese verwirft, bekommt etwas, das es nicht entschluesseln
   * kann - falscher Schluessel oder falsche ID. Ein Protokollproblem sieht anders aus:
   * dort scheitert schon das Verbinden.
   *
   * Nicht zu verwechseln mit push-only Firmware. Die antwortet auch nicht, schickt aber
   * von sich aus - dann ist _packetsIn > 0 und der Verdacht faellt weg.
   */
  _noteGetUnanswered() {
    this._getsUnanswered++;
    this._abfragenOhneAntwort++;
    if (this._abfragenOhneAntwort === SILENT_GETS_BEFORE_HINT && this._packetsIn > 0) {
      this._throttleLog('The device sends data on its own but does not answer status '
        + 'requests, so the app no longer asks after each report on this connection.',
      'info');
    }

    // Das Geraet redet, es antwortet nur auf diese Abfrage nicht. Erwaehnen, mehr nicht.
    if (this._packetsIn > 0) {
      this._throttleLog(
        `Status request went unanswered (${this._getsUnanswered}× on this connection), `
        + 'but the device is sending data on its own — nothing is wrong here.', 'info');
      return;
    }

    if (this._getsUnanswered < SILENT_GETS_BEFORE_HINT) {
      this._throttleLog('Status request went unanswered — waiting to see if this repeats.',
        'info');
      return;
    }

    // Einmal je Verbindung. Alle 30 s wiederholt waere nach einer Stunde nichts anderes
    // mehr im Protokoll zu finden.
    if (this._silentDiagnosed) return;
    this._silentDiagnosed = true;
    this._throttleLog(
      `Connected and answering keep-alives, but ${this._getsUnanswered} status requests in `
      + 'a row went unanswered and no data has ever arrived on this connection. That '
      + 'combination points at the Local Key or the Device ID, not at the protocol: a '
      + 'keep-alive needs neither, a status request needs both, so a device that answers '
      + 'the first and drops the second is receiving something it cannot decrypt. Re-copy '
      + 'both from the Tuya IoT platform — the Local Key changes every time the device is '
      + 're-added in the Smart Life app. With cloud credentials saved, Settings → Fix It '
      + '→ Check local keys makes that comparison for every device in one press.',
      'warn');
  }

  async get() {
    if (!this._connected || !this._tuya) return;
    await this._guarded('_getPending', 'Status request',
      () => { this._abfrageAm = Date.now(); return this._tuya.get({ schema: true }); },
      () => this._noteGetUnanswered());
  }

  /**
   * Ask the device to re-report the DPs that TuyAPI tracks for refresh
   * (4, 5, 6, 18, 19, 20 by default — the usual homes for packed energy data).
   *
   * The reply normally arrives via the 'dp-refresh' event handler above, but the
   * promise also resolves with it. Feeding the resolved value through as well
   * costs nothing and covers builds that resolve without emitting the event; the
   * device layer de-duplicates unchanged DPs, so a value seen twice is harmless.
   */
  /**
   * @param {number[]} [requestedDps] DP numbers to ask for. Without it the library
   *   falls back to its own hardcoded list (4, 5, 6, 18, 19, 20), which is a poor
   *   fit for most devices: DPs outside that set are never requested, and on
   *   devices that answer nothing but a refresh they can never be read at all.
   *   Callers should pass the DPs their device is actually configured for.
   */
  async refresh(requestedDps) {
    if (!this._connected || !this._tuya) return;
    const opts = Array.isArray(requestedDps) && requestedDps.length > 0
      ? { requestedDPS: requestedDps }
      : {};
    const dps = await this._guarded('_refreshPending', 'DP refresh',
      () => { this._abfrageAm = Date.now(); return this._tuya.refresh(opts); });
    // refresh() resolves with the dps object itself, not a wrapper around one.
    // The 'dp-refresh' handler normally delivers this already; forwarding it here
    // too covers builds that resolve without emitting, and unchanged values are
    // filtered out by the device layer.
    if (dps && typeof dps === 'object') {
      // Counted as an answer too. This path bypasses the 'dp-refresh' handler, and
      // _guarded has already cleared the pending flag by the time it runs, so without
      // this a device that reports only through a resolved refresh would look silent
      // to the data watchdog and be reconnected every 90 s for answering correctly.
      this._noteDeviceAnswered(true);
      // Als Antwort zugestellt, nicht als Push. Die Geraeteschicht liest dafuer
      // isPollInFlight, und das war hier schon falsch: sie plante darum nach jedem
      // Refresh eine Statusabfrage nach - fuer einen Push gedacht, der nur einen DP
      // bringt -, und ein Treiber, der Pushes als Ereignisse zaehlt, sah eines.
      // emit laeuft synchron, das Flag gilt also genau fuer diese Zustellung.
      this._stelltAntwortZu = true;
      try {
        this.emit('data', dps, { dps });
      } finally {
        this._stelltAntwortZu = false;
      }
    }
  }

  // Serialises all SET commands; fire-and-forget for protocol 3.4/3.5 or when requested.
  //
  // options.fireAndForget — pass true for relay-pulse commands on devices that drop the TCP
  //   connection immediately after processing a SET (e.g. WOFEA single-relay opener).
  //   The command is queued, sent, and the returned Promise resolves as soon as it is
  //   dispatched — no response echo is awaited, so ECONNRESET never propagates to the
  //   caller and the capability listener reports success (which is correct: the relay fired).
  //
  // options.cid — the command is for a sub-device behind this gateway, a thermostat behind
  //   a Zigbee or Bluetooth bridge for instance (see SubDeviceConnection). The library
  //   then addresses it the way a gateway expects: {t, dps, cid} on 3.1-3.3, and
  //   {data: {ctype: 0, cid, dps}, protocol: 5, t} on 3.4/3.5. Without it, nothing changes.
  async set(dp, value, { fireAndForget = false, cid = null } = {}) {
    if (!this._connected || !this._tuya) throw new Error('Device not connected');
    const wofuer = cid ? ` (sub-device ${cid})` : '';

    const execute = async () => {
      // Erst der Abstand, dann die Pruefung: Die Verbindung kann waehrend der
      // Wartezeit wegbrechen, und dann darf nichts mehr in einen toten Socket gehen.
      await this._paceCommand();
      if (!this._connected || !this._tuya) throw new Error('Device not connected');

      if (this._isNewProtocol || fireAndForget) {
        // Fire-and-forget: device pushes STATUS asynchronously (3.4/3.5) or caller
        // explicitly opted out of waiting for an echo (single-relay pulse devices).
        this._sendeBefehl(dp, value, cid).catch((err) => {
          const msg = String(err?.message || err);
          if (!msg.toLowerCase().includes('timeout')) {
            this._emit('log', `Set DP ${dp}${wofuer} failed: ${msg}`, 'error');
          }
        });
        return;
      }

      try {
        await Promise.race([
          this._sendeBefehl(dp, value, cid),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), CMD_TIMEOUT_MS)),
        ]);
      } catch (err) {
        const msg = err?.message || String(err);
        if (msg.toLowerCase().includes('timeout')) {
          this._emit('log', `Set DP ${dp}${wofuer} timed out (value may still have applied)`, 'warn');
          return;
        }
        throw err;
      }
    };

    const task = this._cmdQueue.then(execute);
    this._cmdQueue = task.catch(() => {});
    return task;
  }

  /**
   * The library's set(), counted while it is outstanding. Its timeout arrives as an
   * 'error' worded like a status timeout; the count is how the handler tells the two
   * apart. Counted down when the library's promise settles, whichever way - which is
   * after it has emitted that 'error', so the count is still up when the handler asks.
   */
  _sendeBefehl(dp, value, cid = null) {
    return this._gezaehlt(this._tuya.set({ dps: dp, set: value, ...(cid ? { cid: String(cid) } : {}) }));
  }

  /** Wie _sendeBefehl, fuer mehrere DPs in einem Paket. */
  _sendeMehrere(dpsObj, cid = null) {
    return this._gezaehlt(this._tuya.set({ multiple: true, data: dpsObj, ...(cid ? { cid: String(cid) } : {}) }));
  }

  /**
   * Zaehlt einen Befehl der Bibliothek, solange er aussteht. setMultiple lief an der
   * Zaehlung vorbei: sein Timeout kam als 'error' an, wurde fuer eine unbeantwortete
   * Statusabfrage gehalten, und nach einigen davon riet das Protokoll zu "push-only,
   * Abfragetakt auf 0".
   */
  _gezaehlt(offen) {
    this._befehleOffen++;
    const zu = () => { this._befehleOffen = Math.max(0, this._befehleOffen - 1); };
    offen.then(zu, zu);
    return offen;
  }

  /**
   * Send multiple DPs in a single network packet.
   * @param {object} dpsObj  — plain object mapping dp numbers to values, e.g. { 4: 'cool', 2: 22 }
   *
   * Behaviour mirrors set():
   *   - Protocol 3.4/3.5: fire-and-forget (device pushes STATUS asynchronously).
   *   - Other protocols:   awaited with CMD_TIMEOUT_MS timeout; timeout is logged
   *                        as a warning but not re-thrown (value may still have applied).
   */
  async setMultiple(dpsObj, { cid = null } = {}) {
    if (!this._connected || !this._tuya) throw new Error('Device not connected');
    if (!dpsObj || Object.keys(dpsObj).length === 0) return;

    const execute = async () => {
      await this._paceCommand();
      if (!this._connected || !this._tuya) throw new Error('Device not connected');

      if (this._isNewProtocol) {
        this._sendeMehrere(dpsObj, cid).catch((err) => {
          const msg = String(err?.message || err);
          if (!msg.toLowerCase().includes('timeout')) {
            this._emit('log', `setMultiple failed: ${msg}`, 'error');
          }
        });
        return;
      }

      try {
        await Promise.race([
          this._sendeMehrere(dpsObj, cid),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), CMD_TIMEOUT_MS)),
        ]);
      } catch (err) {
        const msg = err?.message || String(err);
        if (msg.toLowerCase().includes('timeout')) {
          this._emit('log', 'setMultiple timed out (values may still have applied)', 'warn');
          return;
        }
        throw err;
      }
    };

    const task = this._cmdQueue.then(execute);
    this._cmdQueue = task.catch(() => {});
    return task;
  }

  // ── Internal ───────────────────────────────────────────────────────────────

  _handleDisconnect(reason) {
    if (!this._connected) return; // prevent double-firing
    if (this._stopped)   return; // destroyed — no reconnect
    const detail         = this._connectionSummary();
    // Vor dem Zuruecksetzen: danach sind _connectedAt und _packetsIn weg.
    if (this._connectedAt) {
      const dauer = Date.now() - this._connectedAt;
      this._stats.upMs     += dauer;
      this._stats.longestMs = Math.max(this._stats.longestMs, dauer);
    }
    this._stats.packets  += this._packetsIn;
    this._stats.everData  = this._stats.everData || this._packetsIn > 0;
    this._connected      = false;
    this._getPending     = false;
    this._refreshPending = false;
    this._connectedAt    = 0;
    this._stopHeartbeatWatchdog();
    this._stopDataWatchdog();
    this._stopProvenTimer();
    // The summary travels beside the reason, not inside it: the reason is also the
    // text shown on the device tile while it is unavailable, and it is matched
    // against the unreachable-error list before the protocol rotation runs.
    this.emit('disconnected', reason, detail);
    this._scheduleReconnect(reason);
  }

  /**
   * Smallest gap between two commands, in milliseconds. 0 switches it off.
   *
   * The queue below has always serialised commands, but serialising is not spacing:
   * on protocol 3.4/3.5, and on any device with "fire and forget" left on, a command
   * is dispatched and the next one follows immediately. Two capability changes in one
   * flow therefore leave the app microseconds apart.
   *
   * Some firmware cannot keep up with that. It accepts the first command and drops
   * the second in silence — there is no error to see, because nothing on 3.4/3.5
   * answers a SET at all. A heater that needed two seconds between commands was the
   * reported case, and the same delay had to be set in the manufacturer's own cloud
   * app, so this is the device's limit rather than ours. But the app is what sends
   * them back to back, so the app is where the gap belongs.
   *
   * Off by default: it is a per-device quirk, and a blanket delay would slow every
   * other device down for it.
   */
  /**
   * Rotation abschalten. Fuer jemanden, der die Version seines Geraets kennt.
   *
   * Die Rotation ist dafuer da, eine unbekannte richtige Version zu finden. Wo sie
   * bekannt ist, richtet das Wandern nur Schaden an: eine Netzstoerung sieht wie ein
   * Versions-Irrtum aus, und die App verbringt Minuten auf Versionen, von denen der
   * Besitzer laengst weiss, dass sie falsch sind.
   */
  /**
   * Record every frame sent and received during the first `ms` of each connection.
   * Read at the next connect(), like the protocol lock — so switching it on needs a
   * reconnect, and a device that misbehaves at connection start shows how.
   */
  setTrace(ms) {
    this._spurMs = Number(ms) > 0 ? Number(ms) : 0;
  }

  /**
   * Send 3.1-3.3 commands the way tinytuya and localtuya do - see SafeTuyAPI. Read at
   * the next connect(), like the trace.
   */
  setControlUid(an) {
    this._controlUid = an === true;
  }

  setProtocolLocked(locked) {
    this._protocolLocked = Boolean(locked);
    if (this._protocolLocked && this._version !== this._versionOrig) {
      // Beim Einschalten zurueck auf die eingestellte Version, sonst bliebe das Geraet
      // auf der stehen, zu der es gerade gewandert war.
      this._version      = this._versionOrig;
      this._versionTried = null;
    }
  }

  setCommandGap(ms) {
    const v = Number(ms);
    this._commandGapMs = Number.isFinite(v) && v > 0 ? Math.min(v, 10000) : 0;
  }

  /** Waits out the remainder of the gap, if any. Idle connections never wait. */
  async _paceCommand() {
    const gap = this._commandGapMs;
    if (!gap) return;
    const since = Date.now() - this._lastCommandAt;
    if (since < gap) {
      await new Promise((resolve) => setTimeout(resolve, gap - since));
    }
    this._lastCommandAt = Date.now();
  }

  /**
   * This connection has proved that the protocol version actually works.
   *
   * "Connected" alone does not prove it, and that is the whole point. On protocol 3.3,
   * 3.1 and 3.2 there is no session handshake: the library resolves connect() the
   * moment the TCP socket opens. A device that speaks 3.4 will accept that socket
   * quite happily and then reset it as soon as it is sent a frame it cannot parse.
   *
   * Resetting the failure counter on 'connected' therefore trapped the rotation. Each
   * cycle looked like this: TCP opens → counter back to zero → device resets the socket
   * → schedule reconnect, attempt 1 → repeat, for ever. The rotation needs five
   * consecutive failures to try the next version and could never reach two. A reported
   * pool heat pump sat in that loop indefinitely on 3.3 while its settings said 3.4,
   * every log line reading "attempt 1".
   *
   * So the counter is cleared by evidence instead: the first data the device sends, or
   * a connection that simply stays up. A mismatch dies in milliseconds and reaches
   * neither, so the rotation advances as it was always meant to.
   */
  _markConnectionProven(ausDaten = false) {
    // Gespeichert wird nur auf gelesene Daten hin. Der Zeitgeber - "dreissig Sekunden
    // verbunden" - darf die Rotation anhalten, aber nicht speichern: 3.2 wird byte-gleich
    // wie 3.3 gesendet, ein 3.3-Geraet beantwortet unter "3.2" Pings und fuehrt Befehle aus,
    // und die Verbindung haelt. Gespeichert war danach 3.2 - verbunden, Befehle wirken, ein
    // Status kommt nie, auch nicht nach einem Neustart.
    const ersteBestaetigung = ausDaten && !this._versionBelegt;
    if (ausDaten) this._versionBelegt = true;
    this._versionProven     = true;
    this._versionsExhausted = false;
    this._reconnectAttempts = 0;
    this._versionTried      = null;
    this._stopProvenTimer();
    // Erst jetzt lohnt sich der Rat, die Einstellung nachzuziehen: diese Version hat
    // gerade bewiesen, dass sie traegt. Einmal je Verbindung, nicht bei jedem Paket.
    if (ersteBestaetigung && this._version !== this._versionOrig) {
      // Zwanzigmal denselben Rat zu geben heisst, dass der Rat das falsche Mittel ist.
      // In einem gemeldeten Fall stand diese Zeile ueber drei Stunden bei jedem einzelnen
      // Verbindungsaufbau - die App hatte jedes Mal herausgefunden, welche Version traegt,
      // und fing beim naechsten Versuch wieder bei der eingestellten an. Bei einem Geraet,
      // das die Verbindung ohnehin alle paar Minuten schliesst, ist das Dauerzustand.
      // Also traegt sie es selbst nach; der Geraetelayer hoert darauf und schreibt.
      this._emit('log',
        `Protocol ${this._version} works on this device (configured: ${this._versionOrig}) `
        + '— saving it to "Protocol Version" so the next reconnect starts there.',
        'warn');
      this.emit('version-proven', this._version);
      // Ab hier gilt die laufende Version als die eingestellte: sonst meldet sich derselbe
      // Hinweis bei jedem Verbindungsaufbau erneut, obwohl er schon erledigt ist.
      this._versionOrig = this._version;
    }
  }

  /**
   * The second route to the same conclusion, for devices that legitimately say nothing.
   *
   * A push-only doorbell can sit connected and silent for hours, and it must not be
   * punished for that — without this, a handful of ordinary drops would rotate it onto
   * a protocol it does not speak. Surviving the heartbeat interval is enough: a version
   * mismatch never lasts that long.
   */
  /**
   * Eine Verbindung, die dreissig Sekunden steht, gilt als Beweis fuer die Version -
   * aber nur bei einem Geraet, von dem schon einmal etwas Lesbares kam.
   *
   * Gedacht war der Zeitgeber fuer push-only Firmware: die haelt eine ruhige Verbindung
   * und antwortet auf nichts, und ohne ihn wuerde sie ewig durch die Versionen gedreht.
   *
   * Er weisst aber auch eine *falsche* Version aus, sobald das Geraet den Socket lange
   * genug offen laesst. Gemeldeter Fall: 115 Verbindungen in sieben Stunden, im Mittel
   * 3m40s lang, kein einziges Paket - und weil jede davon nach dreissig Sekunden als
   * bewaehrt galt, setzte _markConnectionProven jedes Mal den Fehlerzaehler zurueck. Die
   * Rotation braucht fuenf Fehlschlaege in Folge und kam nie ueber einen hinaus.
   *
   * Sieben Stunden Stille sind kein push-only Geraet. Wo noch nie etwas ankam, ist eine
   * offene Leitung kein Beweis, sondern nur eine offene Leitung. Sind alle Versionen
   * durch, gilt der Beweis wieder - sonst kreiste es endlos.
   */
  _startProvenTimer() {
    this._stopProvenTimer();
    this._provenTimer = setTimeout(() => {
      this._provenTimer = null;
      if (!this._connected) return;
      // Daten von genau dieser Version, nicht von irgendeiner: ein Geraet, das auf 3.3
      // Daten geliefert hat, beweist nichts fuer 3.2.
      if (this._versionThatWorked !== this._version && !this._versionsExhausted && !this._protocolLocked) {
        this._throttleLog(
          `Connection has been up for ${Math.round(HEARTBEAT_TIMEOUT_MS / 1000)}s on `
          + `protocol ${this._version} without a single readable packet. An open socket `
          + 'is not proof on a device that has never been understood, so the search for '
          + 'the right version continues.', 'info', true);
        return;
      }
      this._markConnectionProven();
    }, HEARTBEAT_TIMEOUT_MS);
  }

  _stopProvenTimer() {
    if (this._provenTimer) {
      clearTimeout(this._provenTimer);
      this._provenTimer = null;
    }
  }

  /**
   * Any answer from the device clears the push-only tally.
   * @param {boolean} [solicited] True when this answered something we asked for,
   *   which is what qualifies the device for the data watchdog.
   */
  _noteDeviceAnswered(solicited = false) {
    // Data from the device is the strongest evidence the version is right.
    this._markConnectionProven(true);
    this._statusTimeouts = 0;
    this._noNewDataCount = 0;
    this._packetsIn++;
    this._everReceivedData = true;
    this._versionThatWorked = this._version;
    // Es kommt etwas an — die Serie unbeantworteter Abfragen ist gebrochen.
    this._getsUnanswered = 0;
    if (solicited) { this._answersPolls = true; this._abfragenOhneAntwort = 0; }
    this._resetDataWatchdog();
  }

  /**
   * Sets the window after which silence counts as a dead connection.
   *
   * Driven by the device layer, because only that layer knows how often the device is
   * actually asked. Zero disables it: with polling switched off there is no
   * expectation of data at all, and a device that is merely quiet must not be torn
   * down for it.
   */
  setDataTimeout(pollIntervalMs) {
    const interval = Number(pollIntervalMs) || 0;
    const ms = interval > 0
      ? Math.max(DATA_TIMEOUT_MIN_MS, interval * DATA_TIMEOUT_CYCLES)
      : 0;
    if (ms === this._dataTimeoutMs) return;
    this._dataTimeoutMs = ms;
    if (ms === 0) this._stopDataWatchdog();
    else          this._resetDataWatchdog();
  }

  _resetDataWatchdog() {
    if (this._dataTimer) {
      clearTimeout(this._dataTimer);
      this._dataTimer = null;
    }
    if (!this._dataTimeoutMs || !this._answersPolls || !this._connected) return;
    this._dataTimer = setTimeout(() => {
      this._dataTimer = null;
      const secs  = Math.round(this._dataTimeoutMs / 1000);
      const stuck = this._noNewDataCount > 0
        ? ` — it answered ${this._noNewDataCount}× with "no new data" and nothing else`
        : ' — it still answers keep-alives but no longer reports anything';
      this._throttleLog(`Connected but silent for ${secs}s${stuck}. Reconnecting.`, 'warn');
      // Closed here rather than left to the reconnect. The socket is still open and
      // the device holds exactly one connection slot, so an orphan left behind for the
      // length of the backoff is refused by itself when the attempt comes.
      this._closeSocket();
      this._handleDisconnect(`silent for ${secs}s`);
    }, this._dataTimeoutMs);
  }

  _stopDataWatchdog() {
    if (this._dataTimer) {
      clearTimeout(this._dataTimer);
      this._dataTimer = null;
    }
  }

  /**
   * How the connection that just ended went, for the log line reporting it.
   *
   * "Disconnected: socket closed" on its own does not separate the two failures that
   * want different remedies: a socket that dropped 5 ms in having never carried
   * anything — wrong protocol, wrong key, another app holding the device's single
   * slot — and one that ran for an hour and then died, which is network, power save
   * or firmware. Duration and packet count tell them apart at a glance.
   */
  _connectionSummary() {
    if (!this._connectedAt) return '';
    const ms = Date.now() - this._connectedAt;
    // In ganzen Sekunden, abgerundet. Der Rest wurde gerundet und ergab "5h 60m" - und
    // abgerundet laesst sich ablesen, wie viele volle Sekunden eine Verbindung hielt.
    const s = Math.floor(ms / 1000);
    let dur;
    if (ms < 1000)      dur = `${ms}ms`;
    else if (s < 60)    dur = `${s}s`;
    else if (s < 3600)  dur = `${Math.floor(s / 60)}m ${s % 60}s`;
    else                dur = `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
    const data = this._packetsIn === 0
      ? 'no data received'
      : `${this._packetsIn} packet${this._packetsIn === 1 ? '' : 's'}`;
    return `up ${dur}, ${data}`;
  }

  _resetHeartbeatWatchdog() {
    if (this._heartbeatTimer) clearTimeout(this._heartbeatTimer);
    this._heartbeatTimer = setTimeout(() => {
      this._throttleLog('No heartbeat received — reconnecting', 'warn');
      // _closeSocket, not disconnect(): the library's disconnect() returns early
      // whenever its own _connected flag is false, leaving the socket open and the
      // device's single connection slot occupied.
      this._closeSocket();
      this._handleDisconnect('heartbeat timeout');
    }, HEARTBEAT_TIMEOUT_MS);

    // Send an outbound ping at half the watchdog interval so that firmware which
    // requires host-initiated keep-alives doesn't silently drop the connection.
    if (this._pingTimer) clearTimeout(this._pingTimer);
    this._pingTimer = setTimeout(() => {
      this._pingTimer = null;
      if (this._connected && this._tuya) {
        try { this._tuya._sendPing(); } catch (_) {}
      }
    }, Math.floor(HEARTBEAT_TIMEOUT_MS / 2));
  }

  _stopHeartbeatWatchdog() {
    if (this._heartbeatTimer) {
      clearTimeout(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    if (this._pingTimer) {
      clearTimeout(this._pingTimer);
      this._pingTimer = null;
    }
  }

  /**
   * Turns a connection error into an explanation, because the raw text alone sends
   * people to the wrong place. Users read "connection failed" and start changing
   * the protocol version, which cannot help when nothing answered at the address.
   *
   * Note what is deliberately absent: there is no "Auto-detect" in the device
   * settings — that choice exists only while pairing — so the old hint pointed at a
   * setting that is not in the list.
   */
  static _failureHint(msg) {
    if (isUnreachable(msg)) {
      return ' — nothing answered at that address. The device is switched off, asleep,'
        + ' or its IP address has changed; a fixed address in the router prevents the last one.'
        + ' The protocol version is not the cause here.';
    }
    // Our own guard: the socket opened, so the device is on the network and reachable
    // — it simply ignored the key exchange. That points at the protocol version, not
    // the address, which is the opposite of the advice the unreachable case gets.
    if (msg.includes('Handshake timed out')) {
      return ' — the device accepted the connection but never completed the key exchange,'
        + ' which usually means it does not speak the protocol version being tried.'
        + ' The app rotates through the others on its own; if it settles on one that works,'
        + ' the log says so and that version belongs in the device settings.';
    }
    if (isTimeout(msg)) {
      return ' — nothing answered in time. The device is asleep, still starting up after a'
        + ' power cut, or busy with another connection; these devices accept exactly one.'
        + ' The app keeps retrying on its own.';
    }
    if (msg.includes('ECONNREFUSED')) {
      return ' — the device answered but refused the connection. These devices accept'
        + ' exactly one local connection at a time, so check whether another app or'
        + ' system is already connected to it.';
    }
    // Der Parser hat Bytes bekommen, die nicht mit der Tuya-Kennung beginnen. Die
    // Meldung fuehrt den Rohinhalt mit, und der sagt sofort, was am anderen Ende
    // sitzt - deshalb ist er hier ausdruecklich erwaehnt.
    if (msg.includes('Prefix does not match')) {
      return ' — what arrived on port 6668 is not a Tuya frame. The bytes are in the'
        + ' message above: if they read as text, the address belongs to something else'
        + ' entirely and the device has most likely changed its IP.';
    }
    // Der Fall "alle Versionen schon durch" steht nicht hier, sondern in
    // _exhaustedResetHint: er braucht die Verbindung, und dies ist statisch. Ebenso
    // eine Verbindung, die schon Daten geliefert hatte - _laufendeVerbindungHint.
    if (msg.includes('ECONNRESET')) {
      return ' — likely a protocol version mismatch. The app retries the other versions on its own'
        + ` after ${VERSION_ROTATE_AFTER} failed attempts. If it stays offline, set Protocol`
        + ' Version manually in the device settings; 3.3 and 3.4 are the common ones.';
    }
    return '';
  }

  /**
   * Wurde die Verbindung im Leerlauf abgebrochen, ohne dass wir etwas gesendet haben?
   *
   * Dann kann die Protokollversion nicht die Ursache sein, und der uebliche Hinweis
   * darauf schickt die Fehlersuche in die falsche Richtung - in einem gemeldeten Fall
   * vierzig Logzeilen lang.
   */
  _isIdleReset(msg) {
    if (!msg.includes('ECONNRESET')) return false;
    if (this._packetsIn > 0)         return false;
    if (!SILENT_ON_CONNECT.has(this._version)) return false;
    const dauer = this._connectedAt ? Date.now() - this._connectedAt : Infinity;
    return dauer <= IDLE_RESET_MS;
  }

  /**
   * ECONNRESET, nachdem die Rotation alle Versionen ohne eine Antwort durchhatte.
   *
   * Die App stellt an dieser Stelle selbst fest, die Version sei nicht die Ursache —
   * und riet dreizehn Sekunden spaeter wieder, sie von Hand zu setzen. Ein Meldender
   * hat daraufhin 3.3, 3.4 und 3.5 durchprobiert, was nichts aendern konnte. Zwei
   * richtige Saetze, die einander aufheben, sind schlechter als einer.
   *
   * Instanzmethode, nicht statisch: die Antwort haengt am Zustand der Verbindung,
   * genau wie bei _hmacHint und _idleResetHint.
   *
   * @returns {string} leer, solange der Fall nicht vorliegt
   */
  _exhaustedResetHint(msg) {
    if (!msg.includes('ECONNRESET')) return '';
    if (!this._versionsExhausted)    return '';
    return ' — every protocol version has already been tried here without a single reply,'
      + ' so this is not a version problem. A device that resets the connection this way'
      + ' normally has its one local connection slot taken: these accept exactly one.'
      + ' Close the Tuya or Smart Life app, check for another integration, and make sure'
      + ' no second device in this app points at the same address.';
  }

  /**
   * ECONNRESET auf einer Verbindung, die schon Daten geliefert hatte.
   *
   * Dann ist die Protokollversion als Ursache ausgeschlossen: unter einer falschen kaeme
   * kein einziges lesbares Paket an. Der statische Hinweis in _failureHint sagte trotzdem
   * "likely a protocol version mismatch" - in einem gemeldeten Bundle achtundvierzigmal,
   * zu einem Rollomotor, dessen Verbindungen jeweils Minuten bis Stunden lang Daten
   * geliefert hatten.
   *
   * Dasselbe Bundle zeigte auch, wann: jeder dieser Abbrueche fiel auf die Sekunde genau
   * auf eine Statusabfrage, ein Vielfaches von 20 s nach dem Verbindungsaufbau, nie
   * dazwischen. Ging kurz vorher eine Abfrage hinaus, sagt der Hinweis das und nennt den
   * Ausweg, der ohne Code auskommt: nicht mehr fragen. Ein Geraet, das Aenderungen von
   * selbst meldet, verliert dabei nichts - nach jedem Verbindungsaufbau wird es ohnehin
   * einmal gelesen.
   *
   * @returns {string} leer, wenn der Fall nicht vorliegt
   */
  _laufendeVerbindungHint(msg) {
    if (!msg.includes('ECONNRESET')) return '';
    if (this._packetsIn === 0)       return '';
    if (this._abfrageAm && Date.now() - this._abfrageAm <= ABFRAGE_RESET_MS) {
      return ' — the device reset a working connection right after a status request. The'
        + ' connection had been delivering data, so the protocol version is not the cause;'
        + ' some firmware drops the connection when it is asked for its state at the wrong'
        + ' moment. If this device reports its changes on its own, set Polling Interval to'
        + ' 0 so it is not asked at all - it is still read once after every connect.';
    }
    return ' — the device reset a connection that had been delivering data, so the protocol'
      + ' version is not the cause. Usually something else took its single local connection'
      + ' slot (the Tuya or Smart Life app on a phone in the same network, another'
      + ' integration), or the device restarted or lost its WiFi.';
  }

  _idleResetHint() {
    return ' — the device closed the connection without us having sent it anything,'
      + ` so the protocol version cannot be the cause on ${this._version}: nothing is`
      + ' written on connect below 3.4. A device that drops an idle connection this'
      + " fast usually has its single local connection slot taken — these accept exactly"
      + ' one. Check the Tuya or Smart Life app, another integration, and whether a'
      + ' second device in this app points at the same address.';
  }

  /**
   * Ein HMAC-Fehler - die Antwort haengt davon ab, wie weit die Versionssuche ist.
   *
   * Die Signatur wird aus dem lokalen Schluessel gerechnet und sonst aus nichts. Was
   * ankam, ist also ein wohlgeformter Rahmen; wir koennen nur seine Unterschrift nicht
   * nachbilden. Dafuer gibt es zwei Ursachen, und welche zutrifft, weiss die Verbindung
   * selbst:
   *
   *   Die Rotation ist noch unterwegs - dann kann es genauso die falsche Rahmung sein.
   *     Was wir als Signatur lesen, sind bei 3.3 schlicht andere Bytes. Weitersuchen.
   *
   *   Alle Versionen einmal durch, nie ein lesbares Paket - dann faellt die Rahmung als
   *     Erklaerung weg und der Schluessel bleibt als einziger uebrig.
   *
   * @returns {string}
   */
  _hmacHint() {
    if (!this._versionsExhausted) {
      return ' — the signature on that frame does not match the one computed from the'
        + ` Local Key. On ${this._version} that is either a wrong key or the wrong framing`
        + ' altogether, and those look alike from here, so the app finishes trying the'
        + ' other versions before drawing a conclusion.';
    }
    return ' — the signature on that frame is computed from the Local Key and nothing'
      + ' else. Every protocol version has now been tried without a single readable'
      + ' packet, so the framing is not the cause and the stored Local Key does not'
      + ' belong to this device. It changes every time the device is re-added in the'
      + ' Smart Life app. With Tuya cloud credentials saved, Settings → Fix It →'
      + ' Check local keys compares every device against your account and corrects the'
      + ' ones that no longer match.';
  }

  /** @param {string} [reason]  The failure that triggered this, for the rotation check. */
  _scheduleReconnect(reason = '') {
    if (this._stopped)        return; // destroyed — no reconnect
    if (this._reconnectTimer) return;
    // Kurzer Abstand, solange die Protokoll-Suche noch etwas zu probieren hat und
    // die Adresse ueberhaupt antwortet. Ist das Geraet nicht erreichbar, hilft kein
    // schnelleres Klopfen, und sind alle Versionen durch, liegt es an etwas anderem -
    // in beiden Faellen gilt wieder die wachsende Staffelung.
    const suchtNoch = !this._versionsExhausted && !isUnreachable(reason)
      && !this._protocolLocked;
    const roh    = RECONNECT_BASE_MS * Math.pow(2, this._reconnectAttempts);
    const base   = Math.min(roh, suchtNoch ? ROTATE_PROBE_MS : RECONNECT_MAX_MS);
    const jitter = base * 0.2 * (Math.random() * 2 - 1);
    const delay  = Math.max(1000, Math.round(base + jitter));
    this._reconnectAttempts++;

    // After VERSION_ROTATE_AFTER consecutive failures, try the next protocol version.
    // Handles devices whose firmware OTA changed the required protocol. Skipped while
    // the address itself is unreachable: no protocol can reach a device that is not
    // there, and rotating anyway wrote a misleading "trying protocol 3.3" into the log
    // of a device whose IP had changed, which is where people then went looking.
    // Steht die Version aus den Rahmen fest, wird nicht mehr gesucht. Weiterzudrehen
    // hiesse, die Auskunft des Geraets gegen eine Vermutung einzutauschen.
    // Steht die laufende Version fest - aus den Rahmen gelesen oder durch empfangene
    // Daten belegt -, wird nicht gesucht. Bei belegten Daten mit einem Hintertuerchen:
    // nach PATIENCE_AFTER_DATA Fehlschlaegen doch, falls eine Firmware die Version
    // gewechselt hat.
    const stehtFest = (this._versionFromFrames && this._version === this._versionFromFrames)
      || (this._versionThatWorked && this._version === this._versionThatWorked
          && this._reconnectAttempts < PATIENCE_AFTER_DATA);
    if (stehtFest) {
      // Nichts weiter zu tun: der Reconnect laeuft unten wie sonst auch, nur ohne
      // Versionswechsel.
    } else if (this._reconnectAttempts % VERSION_ROTATE_AFTER === 0 && !isUnreachable(reason)
        && !this._protocolLocked) {
      if (!this._versionTried) this._versionTried = new Set([this._version]);
      const next = VERSION_FALLBACKS.find((v) => !this._versionTried.has(v));
      if (next) {
        this._version = next;
        this._versionTried.add(next);
        this._emit('log',
          `${this._reconnectAttempts} failures — trying protocol ${next} ` +
          `(configured: ${this._versionOrig})`, 'warn');
      } else {
        // All versions exhausted — reset and cycle again from the configured version.
        // Ab hier wieder in wachsenden Abstaenden: wenn keine der fuenf Versionen
        // funktioniert, ist die Ursache eine andere, und dann soll die App nicht
        // dauerhaft alle fuenfzehn Sekunden anklopfen.
        this._versionTried      = null;
        this._version           = this._versionOrig;
        this._versionsExhausted = true;
        this._emit('log',
          `All protocol versions tried — reverting to ${this._versionOrig}. ` +
          'None of them produced a reply, so the protocol version is not the cause: ' +
          'check that nothing else holds the device\'s single local connection ' +
          '(the Tuya app, another integration, or a second entry for the same address).',
          'warn');
      }
    }

    this._emit('log', `Reconnecting in ${Math.round(delay / 1000)}s (attempt ${this._reconnectAttempts})`, 'info');
    this._reconnectTimer = setTimeout(async () => {
      this._reconnectTimer = null;
      await this.connect();
    }, delay);
  }

  /**
   * Like _emit('log', ...) but suppresses repeated identical messages.
   * First 3 occurrences are logged normally.  Subsequent ones are dropped
   * unless they fall on a ×10 boundary (logged with a repeat count).
   * When a different message arrives, emits a "suppressed N more times" notice
   * so the log stays complete without being flooded.
   */
  /**
   * @param {boolean} [keep] Gehoert in den Support-Bericht, auch als info-Zeile. Ohne
   *   das fehlte ausgerechnet der Hinweis, ob die Versionssuche ueberhaupt laeuft, in
   *   dem Bericht, mit dem sie beurteilt werden sollte.
   */
  _throttleLog(message, level, keep) {
    if (message === this._lastLogMsg) {
      this._logRepeatCount++;
      if (this._logRepeatCount <= 3) {
        this._emit('log', message, level, keep);
      } else if (this._logRepeatCount % 10 === 0) {
        this._emit('log', `${message} [repeated ×${this._logRepeatCount}]`, level, keep);
      }
      // else: silently suppress
    } else {
      // Flush suppressed count for the previous message before switching
      if (this._logRepeatCount > 3) {
        const suppressed = this._logRepeatCount - 3;
        this._emit('log',
          `(previous message suppressed ${suppressed} more time${suppressed === 1 ? '' : 's'})`,
          'info',
        );
      }
      this._lastLogMsg     = message;
      this._logRepeatCount = 1;
      this._emit('log', message, level, keep);
    }
  }

  _emit(event, message, level, keep) {
    if (event === 'log') {
      this.emit('log', { message, level: level || 'info', keep: keep === true });
    } else {
      this.emit(event, message);
    }
  }
}

module.exports = TuyaConnection;
