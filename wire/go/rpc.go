package wire

import (
	"context"
	"errors"
	"fmt"
	"iter"
	"runtime"
	"slices"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

// Aufrufe (SPEC 6, Anhang E): Verbindung, Bündelung und kind 0. Der Zustand jedes Aufrufs
// kommt aus callstate.go, Streams aus stream.go; NOTIFY hat keinen Zustand.

// Fehlercodes (SPEC 6.4).
const (
	CodeBadRequest     = 400
	CodeForbidden      = 403
	CodeNotFound       = 404
	CodeTooMany        = 429
	CodeCanceled       = 499
	CodeInternal       = 500
	CodeConnectionLost = 502 // nur lokal, wird nie gesendet
	CodeUnreachable    = 503
	FirstAppErrorCode  = 1000
	DefaultMaxInbound  = 64
	DefaultMaxOutbound = 64
	DefaultIdleTimeout = 5 * time.Minute
	// DefaultMaxBuffered ist das Byte-Budget pro Verbindung für nicht abgeholte ITEMs
	// (SPEC 6.5, 9.2).
	DefaultMaxBuffered  = 8 << 20
	errorMessageMaxSize = 1024
)

// CallError ist das Ergebnis eines Aufrufs, der mit ERROR endet. Handler geben ihn zurück,
// um einen bestimmten Code zu senden; jeder andere Fehler wird zu 500.
type CallError struct {
	Code    uint64
	Message string
}

func (e *CallError) Error() string {
	if e.Message == "" {
		return fmt.Sprintf("wire: Aufruf mit %d beendet", e.Code)
	}
	return fmt.Sprintf("wire: Aufruf mit %d beendet: %s", e.Code, e.Message)
}

// NewCallError legt einen CallError an.
func NewCallError(code uint64, message string) *CallError {
	return &CallError{Code: code, Message: message}
}

// SendableCode sagt, ob ein Code gesendet werden darf: 400–599 außer 502, oder ab 1000.
func SendableCode(code uint64) bool {
	return (code >= 400 && code <= 599 && code != CodeConnectionLost) || code >= FirstAppErrorCode
}

// ReceivedCode bildet einen empfangenen Code ab: nicht erlaubte Codes gelten als 500.
func ReceivedCode(code uint64) uint64 {
	if !SendableCode(code) {
		return CodeInternal
	}
	return code
}

// Request beschreibt einen eingehenden Aufruf für den Handler. (Die Funktion Call ruft
// selbst auf, darum heißt der Typ anders als in TS und Rust.)
type Request struct {
	Peer   PeerID
	Method string
	Args   []any
	// Conn ist die Verbindung, über die der Aufruf kam (z. B. für Rückrufe).
	Conn *RPCConn
}

// Handler bearbeitet einen Aufruf mit kind 0. Der Kontext endet bei Abbruch oder
// Verbindungsende.
type Handler func(ctx context.Context, call Request) (any, error)

// StreamHandler bearbeitet einen Aufruf mit Stream (kind 1 bis 3, SPEC 6): `in` liefert
// die Eingabe bis zu ihrem DONE (bei kind 2 leer), `out` sendet ein Item und wartet ohne
// Credit (bei kind 1 Fehler); der Rückgabewert ist das Ergebnis.
type StreamHandler func(ctx context.Context, req Request, in iter.Seq2[any, error], out func(any) error) (any, error)

// ServiceMethod ist eine angebotene Methode. Kind 0 und 4 (NOTIFY) brauchen Handler, kind 1
// bis 3 Stream. Bei NOTIFY wird das Ergebnis des Handlers verworfen.
type ServiceMethod struct {
	Name     string
	ID       uint64
	Kind     uint8
	Handler  Handler
	Stream   StreamHandler
	Describe map[string]any // für $describe (SPEC 7.2), optional
}

// Service ist das, was ein Knoten anbietet: Manifest, Handler und Beschreibungen.
type Service struct {
	Manifest      []Method
	ManifestBytes []byte
	ManifestHash  []byte
	handlers      map[uint64]ServiceMethod
	describe      map[any]any
}

// NewService prüft die Methoden und baut Manifest und Hash.
func NewService(methods []ServiceMethod) (*Service, error) {
	s := &Service{handlers: map[uint64]ServiceMethod{}, describe: map[any]any{}}
	var ms []Method
	for _, m := range methods {
		ok := ((m.Kind == KindCall || m.Kind == KindNotify) && m.Handler != nil && m.Stream == nil) ||
			(m.Kind >= KindInput && m.Kind <= KindDuplex && m.Stream != nil && m.Handler == nil)
		if !ok {
			return nil, ErrManifest
		}
		// Schemas schon beim Anlegen prüfen (7.2): ein kaputtes Schema ließe jeden Aufruf scheitern
		if m.Describe != nil {
			if bad := DescribeFault(m.Describe); bad != "" {
				return nil, fmt.Errorf("%w: Methode %s: Schema %s", ErrManifest, m.Name, bad)
			}
		}
		ms = append(ms, Method{Name: m.Name, ID: m.ID, Kind: m.Kind})
		s.handlers[m.ID] = m
		if m.Describe != nil {
			d := map[any]any{}
			for k, v := range m.Describe {
				d[k] = v
			}
			s.describe[m.Name] = d
		}
	}
	b, err := EncodeManifest(ms)
	if err != nil {
		return nil, err
	}
	s.ManifestBytes = b
	s.ManifestHash = ManifestHash(b)
	s.Manifest, _ = DecodeManifest(b)
	return s, nil
}

// RPCConfig sind die Einstellungen einer Verbindung mit Aufrufen.
type RPCConfig struct {
	// MaxInbound begrenzt offene eingehende Aufrufe (SPEC 6.5); 0 = 64.
	MaxInbound int
	// MaxOutbound begrenzt eigene offene Aufrufe; weitere warten (SPEC 6.5); 0 = 64.
	MaxOutbound int
	// IdleTimeout schließt die Verbindung ohne offene Aufrufe (SPEC 9.2); 0 = 5 min, < 0 = nie.
	IdleTimeout time.Duration
	// MaxBufferedBytes ist das Byte-Budget für ITEMs, die die Anwendung noch nicht
	// abgeholt hat (SPEC 6.5, 9.2); darüber wird nicht mehr vom Socket gelesen. 0 = 8 MB.
	MaxBufferedBytes int
	// Cache für Manifeste der Gegenseite; nil = eigener Cache pro Verbindung.
	Cache *ManifestCache
	// OnHandlerError meldet Fehler eigener Handler, die nicht zur Gegenseite gehen
	// (SPEC 6, 9.3): Fehler und Absturz von NOTIFY-Handlern und alles, was als ERROR 500
	// hinausgeht. Zum Protokollieren; der Hook darf nichts senden.
	OnHandlerError func(method string, err error)
	// Access ist der Zugang des Knotens (SPEC 8.5, 8.10; access.go): Tokens laden,
	// zulassen, jeden Aufruf prüfen. nil: alles erlaubt (nur für Tests und lokale Werkzeuge).
	Access *Access
	// Tokens sind die eigenen Tokens: ihre Refs gehören ins HELLO, $token liefert sie aus (8.7).
	Tokens []TokenBundle
	// Revocations sind die Widerrufe des Knotens (SPEC 8.8; revocations.go): beantwortet
	// $revocations und fragt die Gegenseite pro Root höchstens einmal pro Intervall ab.
	// Neue Einträge gehen in den Authorizer von Access.
	Revocations *RevocationStore
	// Audit ist das Audit-Log des Knotens (SPEC 9.3; audit.go): 403, ungültige Tokens,
	// Verbindungsfehler und Verbindungen, die die Frist der Zulassung nicht schaffen.
	// ServeNode schreibt dort auch die abgewiesenen Verbindungen (9.2) hinein.
	Audit *AuditLog
	// Lookup sind eigener Record und Record-Speicher (SPEC 2, 7.1; lookup.go): beantwortet
	// $lookup; jede Verbindung meldet sich dort für den einen Hop an.
	Lookup *Lookup
}

type callResult struct {
	value any
	err   error
}

// callEntry ist ein Aufruf auf einer Seite: der Zustand aus callstate.go und was die
// Anwendung noch abholen muss. Alle Felder gehören zu RPCConn.mu.
type callEntry struct {
	id      uint64 // unveränderlich, ohne Sperre lesbar
	callee  bool   // unveränderlich
	st      CallState
	items   []any              // empfangene ITEMs; höchstens so viele, wie Credits vergeben sind
	sizes   []int              // geschätzte Größe jedes ITEMs in items
	held    int                // Bytes, die noch im Budget der Verbindung zählen
	final   *callResult        // Aufrufer: Ergebnis oder Fehler für die Anwendung
	inDone  bool               // Aufgerufener: Eingabe mit DONE beendet
	input   any                // Aufgerufener: Schema der Items des Eingabe-Streams (7.2), nil = keins
	changed chan struct{}      // wird bei jeder Änderung geschlossen und ersetzt
	cancel  context.CancelFunc // Aufgerufener: Handler abbrechen
}

// RPCConn ist eine Verbindung, über die beide Seiten Aufrufe senden.
type RPCConn struct {
	SC   *SecureConn
	Peer PeerID

	svc *Service
	cfg RPCConfig
	mu  sync.Mutex
	// lookupConn ist die Anmeldung bei cfg.Lookup für den einen Hop (lookup.go)
	lookupConn *LookupConn
	out        map[uint64]*callEntry // eigene Aufrufe, bis die ID frei ist
	in         map[uint64]*callEntry // eingehende Aufrufe, bis DONE/ERROR gesendet ist
	notes      int                   // laufende Handler für NOTIFY; zählen wie offene Aufrufe (6.5)
	drain      bool                  // wird abgebaut (SPEC 5.2)
	buffered   int                   // Bytes nicht abgeholter ITEMs (SPEC 6.5)
	bufFree    *sync.Cond            // weckt die Leseschleife, wenn das Budget frei wird
	live       chan struct{}
	done       chan struct{}
	last       time.Time
	once       sync.Once
	lonce      sync.Once

	queue        chan []byte   // codierte Frames für den Schreiber (Bündelung, SPEC 5)
	slots        chan struct{} // ein Eintrag pro eigenem offenen Aufruf (SPEC 6.5)
	sentMessages atomic.Uint64
	sentFrames   atomic.Uint64

	counted    bool                   // Peer bei Access gezählt
	own        map[string]TokenBundle // eigene Tokens nach token-ref; unter mu
	admitted   bool                   // geschlossener Modus: Peer zugelassen (8.10); unter mu
	pending    []Frame                // vor der Zulassung oder während helloLoad zurückgestellte CALLs; unter mu
	helloLoad  bool                   // Tokens aus dem HELLO werden noch geladen (8.7); unter mu
	admitTimer *time.Timer
}

// SentStats gibt zurück, wie viele Noise-Nachrichten und Frames gesendet wurden.
func SentStats(c *RPCConn) (messages, frames uint64) {
	return c.sentMessages.Load(), c.sentFrames.Load()
}

// ErrClosed: Die Verbindung ist beendet.
var ErrClosed = errors.New("wire: Verbindung beendet")

// ServeRPC startet die Aufrufschicht auf einer Verbindung nach dem HELLO. svc = nil: keine
// eigenen Methoden.
func ServeRPC(sc *SecureConn, svc *Service, cfg RPCConfig) *RPCConn {
	if svc == nil {
		svc, _ = NewService(nil) // bietet nichts an
	}
	if cfg.MaxOutbound <= 0 {
		cfg.MaxOutbound = DefaultMaxOutbound
	}
	if cfg.MaxInbound <= 0 {
		cfg.MaxInbound = DefaultMaxInbound
	}
	if cfg.IdleTimeout == 0 {
		cfg.IdleTimeout = DefaultIdleTimeout
	}
	if cfg.MaxBufferedBytes <= 0 {
		cfg.MaxBufferedBytes = DefaultMaxBuffered
	}
	if cfg.Cache == nil {
		cfg.Cache = NewManifestCache(16)
	}
	c := &RPCConn{
		SC: sc, Peer: sc.RemotePeerID, svc: svc, cfg: cfg,
		out: map[uint64]*callEntry{}, in: map[uint64]*callEntry{},
		live: make(chan struct{}), done: make(chan struct{}), last: time.Now(),
		queue: make(chan []byte, 256), slots: make(chan struct{}, cfg.MaxOutbound),
	}
	c.bufFree = sync.NewCond(&c.mu)
	c.own = map[string]TokenBundle{}
	for _, b := range cfg.Tokens {
		c.own[string(TokenRef(b.Token))] = b
	}
	c.admitted = cfg.Access == nil || cfg.Access.Open
	if MayInitiate(sc) {
		c.lonce.Do(func() { close(c.live) })
	}
	if cfg.Lookup != nil && c.Peer != "" {
		c.lookupConn = &LookupConn{Peer: c.Peer, Ready: func() bool { return MayInitiate(sc) && !isClosed(c) },
			Ask: func(ctx context.Context, p PeerID) (any, error) {
				return Invoke(ctx, c, MethodLookup, []any{[]byte(p)})
			}}
		lookupConnOpened(cfg.Lookup, c.lookupConn)
	}
	startAccess(c)
	startRevocationPoll(c)
	go readLoop(c)
	go writeLoop(c)
	if cfg.IdleTimeout > 0 {
		go idleLoop(c)
	}
	return c
}

// isClosed meldet, ob die Verbindung beendet ist.
func isClosed(c *RPCConn) bool {
	select {
	case <-c.done:
		return true
	default:
		return false
	}
}

// RPCDone ist geschlossen, sobald die Verbindung beendet ist.
func RPCDone(c *RPCConn) <-chan struct{} { return c.done }

// CloseRPC beendet die Verbindung; offene Aufrufe enden lokal mit 502.
func CloseRPC(c *RPCConn) { shutdown(c) }

func shutdown(c *RPCConn) {
	c.once.Do(func() {
		c.SC.Conn.Close()
		if c.admitTimer != nil {
			c.admitTimer.Stop()
		}
		if c.counted {
			accessClosed(c.cfg.Access, []byte(c.Peer))
		}
		if c.lookupConn != nil {
			lookupConnClosed(c.cfg.Lookup, c.lookupConn)
		}
		c.mu.Lock()
		c.pending = nil
		for _, e := range c.out {
			stepEntry(c, e, CallEvent{Type: EvConnLost})
		}
		for _, e := range c.in {
			stepEntry(c, e, CallEvent{Type: EvConnLost})
		}
		close(c.done)
		c.bufFree.Broadcast()
		c.mu.Unlock()
	})
}

// stepEntry wendet ein Ereignis auf einen Aufruf an (c.mu ist gesperrt) und setzt die
// Meldung an die Anwendung um. Die Frames sendet der Aufrufer nach dem Entsperren.
func stepEntry(c *RPCConn, e *callEntry, ev CallEvent) CallStep {
	st, r := StepCall(e.st, ev)
	e.st = st
	switch r.App.Type {
	case AppItem:
		n := ValueSize(r.App.Value)
		e.items = append(e.items, r.App.Value)
		e.sizes = append(e.sizes, n)
		e.held += n
		c.buffered += n
	case AppResult:
		e.final = &callResult{value: r.App.Value}
	case AppError:
		e.final = &callResult{err: NewCallError(r.App.Code, "")}
	case AppCancel:
		e.cancel()
	case AppInputDone:
		e.inDone = true
	}
	if st.Phase == PhaseClosed {
		// Was die Anwendung noch abholen kann, gehört jetzt ihr, nicht mehr der Verbindung.
		releaseBytes(c, e, e.held)
		if st.Callee {
			if c.in[st.ID] == e {
				delete(c.in, st.ID) // zählt nicht mehr als offen (SPEC 6.5)
			}
		} else if c.out[st.ID] == e {
			delete(c.out, st.ID) // ID frei
			<-c.slots
		}
	}
	if r.Local == nil {
		close(e.changed)
		e.changed = make(chan struct{})
	}
	return r
}

// sendAll sendet die Frames eines Schritts (ohne gesperrtes c.mu).
func sendAll(c *RPCConn, fs []Frame) {
	for _, f := range fs {
		send(c, f)
	}
}

// send reiht einen Frame für den Schreiber ein. Frames, die bis dahin anfallen, gehen
// gebündelt in einer Noise-Nachricht hinaus.
func send(c *RPCConn, f Frame) {
	b, err := EncodeFrames(f)
	if err != nil || len(b) > MaxPlaintext {
		shutdown(c)
		return
	}
	select {
	case c.queue <- b:
	case <-c.done:
		return
	}
	c.mu.Lock()
	c.last = time.Now()
	c.mu.Unlock()
}

// writeLoop nimmt einen Frame, lässt andere Goroutinen kurz laufen und leert dann die
// Warteschlange ohne zu blockieren. Was zusammen in 65519 Byte passt, wird eine Nachricht
// (in Stufe 1 aufgefüllt nach 5.3).
func writeLoop(c *RPCConn) {
	var carry []byte
	for {
		msg := carry
		carry = nil
		if msg == nil {
			select {
			case msg = <-c.queue:
			case <-c.done:
				return
			}
			runtime.Gosched()
		}
		n := uint64(1)
	drain:
		for {
			select {
			case b := <-c.queue:
				if len(msg)+len(b) > MaxPlaintext {
					carry = b
					break drain
				}
				msg = append(msg, b...)
				n++
			default:
				break drain
			}
		}
		// vor dem Senden zählen: sonst kann die Antwort ankommen, bevor sie gezählt ist
		c.sentMessages.Add(1)
		c.sentFrames.Add(n)
		if err := Send(c.SC, PadMessage(msg, c.SC.Level)); err != nil {
			shutdown(c)
			return
		}
	}
}

func sendError(c *RPCConn, id, code uint64) {
	send(c, Frame{Type: FrameError, ID: id, Code: code})
}

// ownID sagt, ob eine ID zu den eigenen Aufrufen gehört (Initiator ungerade, SPEC 6.1).
func ownID(c *RPCConn, id uint64) bool {
	return (id%2 == 1) == c.SC.Initiator
}

func readLoop(c *RPCConn) {
	defer shutdown(c)
	for {
		msg, err := Recv(c.SC)
		if err != nil {
			// Ins Audit-Log nur Fehler des Protokolls: Länge 0 oder Entschlüsselung.
			if errors.Is(err, ErrConnection) {
				auditConn(c, "conn", "transport")
			}
			return
		}
		c.lonce.Do(func() { close(c.live) }) // Sendesperre aufheben (B7)
		frames, err := DecodeFrames(msg)
		if err != nil {
			auditConn(c, "conn", "protocol")
			return // Verbindungsfehler (SPEC 5.1)
		}
		c.mu.Lock()
		c.last = time.Now()
		c.mu.Unlock()
		for _, f := range frames {
			if !handleFrame(c, f) {
				auditConn(c, "conn", "protocol")
				return
			}
		}
		// Byte-Budget (SPEC 6.5): nicht weiterlesen, bis die Anwendung abgeholt hat.
		c.mu.Lock()
		for c.buffered > c.cfg.MaxBufferedBytes && !Closed(c) {
			c.bufFree.Wait()
		}
		c.mu.Unlock()
		if Closed(c) {
			return
		}
	}
}

// handleFrame verarbeitet einen Frame; false = Verbindungsfehler.
func handleFrame(c *RPCConn, f Frame) bool {
	var ev CallEvent
	switch f.Type {
	case FrameCall:
		return handleCall(c, f)
	case FrameItem:
		ev = CallEvent{Type: EvRecvItem, Value: f.Value}
	case FrameDone:
		ev = CallEvent{Type: EvRecvDone, Value: f.Value}
	case FrameError:
		ev = CallEvent{Type: EvRecvError, N: f.Code}
	case FrameCredit:
		ev = CallEvent{Type: EvRecvCredit, N: f.N}
	case FrameNotify:
		handleNotify(c, f)
		return true
	default:
		return true // PAD: ignorieren
	}
	c.mu.Lock()
	e := c.in[f.ID] // Frame des Aufrufers zu einem eingehenden Aufruf
	if ownID(c, f.ID) {
		e = c.out[f.ID] // Antwort zu einem eigenen Aufruf
	}
	if e == nil {
		c.mu.Unlock()
		return true // unbekannte oder beendete ID: ignorieren (SPEC 6.2)
	}
	// Items des Eingabe-Streams gegen input aus $describe (7.2): der erste Verstoß beendet
	// den Aufruf mit 400, der Handler wird abgebrochen
	if f.Type == FrameItem && e.input != nil && CallActive(e.st) {
		if bad := CheckSchema(e.input, f.Value); bad != nil {
			r := stepEntry(c, e, CallEvent{Type: EvFail, N: CodeBadRequest})
			e.cancel()
			c.mu.Unlock()
			for _, x := range r.Send {
				if x.Type == FrameError {
					x.Message, x.HasMessage = SchemaPathText("input", bad.Path)+": "+bad.Reason, true
				}
				send(c, x)
			}
			return true
		}
	}
	r := stepEntry(c, e, ev)
	if f.Type == FrameError && r.App.Type == AppError && f.HasMessage {
		e.final.err = NewCallError(r.App.Code, f.Message)
	}
	c.mu.Unlock()
	sendAll(c, r.Send)
	return true
}

func handleCall(c *RPCConn, f Frame) bool {
	if ownID(c, f.ID) {
		return false // falsche Parität (SPEC 5.1)
	}
	c.mu.Lock()
	if _, active := c.in[f.ID]; active || slices.ContainsFunc(c.pending, func(p Frame) bool { return p.ID == f.ID }) {
		c.mu.Unlock()
		return false // ID noch aktiv (SPEC 5.1)
	}
	if len(c.in)+c.notes+len(c.pending) >= c.cfg.MaxInbound {
		c.mu.Unlock()
		sendError(c, f.ID, CodeTooMany)
		return true
	}
	// Geschlossener Modus (8.10): bis zur Zulassung nur $token und $present; in beiden Modi
	// warten CALLs, bis die Tokens aus dem HELLO geladen sind (8.7).
	tokenMethod := f.Method == MethodToken || f.Method == MethodPresent
	withArgs := tokenMethod || f.Method == MethodRevocations || f.Method == MethodLookup
	if (!c.admitted || c.helloLoad) && !tokenMethod {
		c.pending = append(c.pending, f)
		c.mu.Unlock()
		return true
	}
	var m ServiceMethod
	switch {
	case f.Method == MethodManifest:
		m = ServiceMethod{Name: "$manifest", Handler: func(context.Context, Request) (any, error) { return c.svc.ManifestBytes, nil }}
	case f.Method == MethodDescribe:
		m = ServiceMethod{Name: "$describe", Handler: func(context.Context, Request) (any, error) { return c.svc.describe, nil }}
	case f.Method == MethodToken:
		m = ServiceMethod{Name: "$token", Handler: func(_ context.Context, r Request) (any, error) { return tokenAnswer(c, r.Args) }}
	case f.Method == MethodRevocations && c.cfg.Revocations != nil:
		m = ServiceMethod{Name: "$revocations", Kind: KindOutput, Stream: func(ctx context.Context, r Request, _ iter.Seq2[any, error], out func(any) error) (any, error) {
			return revocationsAnswer(ctx, c, r.Args, out)
		}}
	case f.Method == MethodLookup && c.cfg.Lookup != nil:
		m = ServiceMethod{Name: "$lookup", Handler: func(ctx context.Context, r Request) (any, error) { return lookupHandler(ctx, c, r.Args) }}
	case f.Method == MethodPresent:
		m = ServiceMethod{Name: "$present", Handler: func(ctx context.Context, r Request) (any, error) { return presentAnswer(ctx, c, r.Args) }}
	default:
		m = c.svc.handlers[f.Method]
	}
	if m.Handler == nil && m.Stream == nil {
		c.mu.Unlock()
		sendError(c, f.ID, CodeNotFound)
		return true
	}
	if (f.Method < FirstAppMethodID && !withArgs && len(f.Args) != 0) || m.Kind == KindNotify {
		c.mu.Unlock()
		sendError(c, f.ID, CodeBadRequest) // CALL an kind 4: 400 (SPEC 6.2)
		return true
	}
	if f.Method >= FirstAppMethodID && !allowed(c, m, f.Args) {
		c.mu.Unlock()
		auditConn(c, "forbidden", m.Name)
		sendError(c, f.ID, CodeForbidden) // SPEC 8.5
		return true
	}
	// Argumente gegen das Schema aus $describe (7.2, 9.3), erst nach der Berechtigung
	if schema, ok := m.Describe["args"]; ok {
		if e := CheckSchema(schema, f.Args); e != nil {
			c.mu.Unlock()
			send(c, Frame{Type: FrameError, ID: f.ID, Code: CodeBadRequest, Message: SchemaMessage(e), HasMessage: true})
			return true
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	e := &callEntry{id: f.ID, callee: true, st: NewCallState(true, m.Kind, f.ID), changed: make(chan struct{}), cancel: cancel, input: m.Describe["input"]}
	c.in[f.ID] = e
	c.mu.Unlock()
	go runHandler(c, e, ctx, m, Request{Peer: c.Peer, Method: m.Name, Args: f.Args, Conn: c})
	return true
}

func runHandler(c *RPCConn, e *callEntry, ctx context.Context, m ServiceMethod, call Request) {
	var res any
	var err error
	func() {
		defer func() {
			if r := recover(); r != nil {
				err = fmt.Errorf("Handler abgestürzt: %v", r)
			}
		}()
		if m.Stream != nil {
			s := &Stream{c: c, e: e}
			in := func(func(any, error) bool) {} // kind 2: keine Eingabe
			if m.Kind&KindInput != 0 {
				in = Items(ctx, s)
			}
			res, err = m.Stream(ctx, call, in, func(v any) error { return StreamSend(ctx, s, v) })
		} else {
			res, err = m.Handler(ctx, call)
		}
	}()
	defer e.cancel()
	if err == nil {
		b, encErr := EncodeFrames(Frame{Type: FrameDone, ID: e.id, Value: res, HasValue: true})
		if encErr == nil && len(b) <= MaxPlaintext {
			c.mu.Lock()
			r := stepEntry(c, e, CallEvent{Type: EvFinish, Value: res})
			c.mu.Unlock()
			sendAll(c, r.Send) // nach Abbruch leer: Ergebnis verwerfen
			return
		}
		err = errors.New("Ergebnis nicht codierbar")
	}
	code, msg := uint64(CodeInternal), "" // keine Details nach außen (9.3)
	var ce *CallError
	if errors.As(err, &ce) && SendableCode(ce.Code) {
		code, msg = ce.Code, truncateUTF8(ce.Message, errorMessageMaxSize)
	} else if ctx.Err() == nil {
		reportHandlerError(c, m.Name, err) // geht nur als 500 hinaus
	}
	c.mu.Lock()
	r := stepEntry(c, e, CallEvent{Type: EvFail, N: code})
	c.mu.Unlock()
	for _, f := range r.Send {
		if f.Type == FrameError && msg != "" {
			f.Message, f.HasMessage = msg, true
		}
		send(c, f)
	}
}

// handleNotify startet den Handler einer Methode mit kind 4. Alles andere wird still
// verworfen: unbekannte Methode, kind ≠ 4, über der Grenze offener Aufrufe (SPEC 6.2, 6.5).
func handleNotify(c *RPCConn, f Frame) {
	m, ok := c.svc.handlers[f.Method]
	if !ok || m.Kind != KindNotify {
		return
	}
	c.mu.Lock()
	if len(c.in)+c.notes >= c.cfg.MaxInbound || !c.admitted { // vor der Zulassung: still verwerfen (8.10)
		c.mu.Unlock()
		return
	}
	if !allowed(c, m, f.Args) { // still verwerfen, aber protokollieren (8.5, 9.3)
		c.mu.Unlock()
		auditConn(c, "forbidden", m.Name)
		return
	}
	if schema, ok := m.Describe["args"]; ok && CheckSchema(schema, f.Args) != nil {
		c.mu.Unlock()
		return // falsche Argumente: still verwerfen (6.2, 9.3)
	}
	c.notes++
	c.mu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		go func() {
			select {
			case <-c.done:
				cancel() // Verbindungsende bricht den Handler ab
			case <-ctx.Done():
			}
		}()
		defer func() {
			if r := recover(); r != nil {
				reportHandlerError(c, m.Name, fmt.Errorf("Handler abgestürzt: %v", r))
			}
			cancel()
			c.mu.Lock()
			c.notes--
			c.mu.Unlock()
		}()
		if _, err := m.Handler(ctx, Request{Peer: c.Peer, Method: m.Name, Args: f.Args, Conn: c}); err != nil {
			reportHandlerError(c, m.Name, err) // nie senden (SPEC 6.2)
		}
	}()
}

// reportHandlerError ruft OnHandlerError auf; ein Absturz im Hook selbst wird verschluckt.
func reportHandlerError(c *RPCConn, method string, err error) {
	if c.cfg.OnHandlerError == nil {
		return
	}
	defer func() { recover() }()
	c.cfg.OnHandlerError(method, err)
}

// waitLive wartet, bis der Responder senden darf (B7), und prüft die Größe des Frames.
func waitLive(ctx context.Context, c *RPCConn, f Frame) error {
	select {
	case <-c.live:
	case <-c.done:
		return NewCallError(CodeConnectionLost, "")
	case <-ctx.Done():
		return ctx.Err()
	}
	if b, err := EncodeFrames(f); err != nil || len(b) > MaxPlaintext {
		return ErrValue
	}
	return nil
}

// notifyID sendet ein NOTIFY an eine Methode mit kind 4: keine Antwort, keine ID (SPEC 6).
// Ob es ankommt, erfährt der Sender nicht. Für Anwendungen: Notify in api.go.
func notifyID(ctx context.Context, c *RPCConn, method uint64, args []any) error {
	if args == nil {
		args = []any{}
	}
	f := Frame{Type: FrameNotify, Method: method, Args: args}
	if err := waitLive(ctx, c, f); err != nil {
		return err
	}
	send(c, f)
	return nil
}

// openCall vergibt eine ID und sendet CALL. Der Responder wartet vorher, bis die
// Sendesperre aufgehoben ist (B7); höchstens MaxOutbound eigene Aufrufe sind offen (6.5).
func openCall(ctx context.Context, c *RPCConn, method uint64, kind uint8, args []any) (*callEntry, error) {
	if args == nil {
		args = []any{}
	}
	if err := waitLive(ctx, c, Frame{Type: FrameCall, ID: MaxFrameUint, Method: method, Args: args}); err != nil {
		return nil, err
	}
	select {
	case c.slots <- struct{}{}:
	case <-c.done:
		return nil, NewCallError(CodeConnectionLost, "")
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	c.mu.Lock()
	select {
	case <-c.done:
		<-c.slots
		c.mu.Unlock()
		return nil, NewCallError(CodeConnectionLost, "")
	default:
	}
	id := uint64(0)
	if c.SC.Initiator {
		id = 1
	}
	for c.out[id] != nil {
		id += 2 // kleinste freie ID bevorzugen (SPEC 6.1)
	}
	e := &callEntry{id: id, st: NewCallState(false, kind, id), changed: make(chan struct{})}
	c.out[id] = e
	c.mu.Unlock()
	send(c, Frame{Type: FrameCall, ID: id, Method: method, Args: args})
	return e, nil
}

// cancelEntry bricht einen eigenen Aufruf ab (ERROR 499); die ID bleibt belegt, bis die
// Gegenseite DONE oder ERROR schickt (SPEC 6.1).
func cancelEntry(c *RPCConn, e *callEntry) {
	c.mu.Lock()
	r := stepEntry(c, e, CallEvent{Type: EvCancel})
	c.mu.Unlock()
	sendAll(c, r.Send)
}

// Invoke ruft eine Methode mit kind 0 über ihre ID auf. Bei Abbruch über ctx wird
// ERROR 499 gesendet.
func Invoke(ctx context.Context, c *RPCConn, method uint64, args []any) (any, error) {
	e, err := openCall(ctx, c, method, KindCall, args)
	if err != nil {
		return nil, err
	}
	for {
		c.mu.Lock()
		if e.final != nil {
			r := *e.final
			c.mu.Unlock()
			return r.value, r.err
		}
		if !CallActive(e.st) { // abgebrochen, z. B. nach ITEM ohne Output-Bit
			c.mu.Unlock()
			return nil, NewCallError(CodeBadRequest, "")
		}
		wait := e.changed
		c.mu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			cancelEntry(c, e)
			c.mu.Lock()
			r := e.final // Antwort kam gleichzeitig an
			c.mu.Unlock()
			if r != nil {
				return r.value, r.err
			}
			return nil, ctx.Err()
		}
	}
}

// RemoteManifest liefert das Manifest der Gegenseite: aus dem Cache oder über $manifest,
// geprüft gegen den manifest-hash aus dem HELLO (SPEC 7).
func RemoteManifest(ctx context.Context, c *RPCConn) ([]Method, error) {
	hash := c.SC.RemoteHello.ManifestHash
	if ms, ok := CacheGet(c.cfg.Cache, c.Peer, hash); ok {
		return ms, nil
	}
	res, err := Invoke(ctx, c, MethodManifest, nil)
	if err != nil {
		return nil, err
	}
	ms, err := VerifyManifest(res, hash)
	if err != nil {
		CloseRPC(c) // falsches Manifest: Gegenseite verhält sich falsch
		return nil, err
	}
	CachePut(c.cfg.Cache, c.Peer, hash, ms)
	return ms, nil
}

// InvokeName ruft eine Methode über ihren Namen auf (Manifest bei Bedarf laden).
func InvokeName(ctx context.Context, c *RPCConn, name string, args []any) (any, error) {
	ms, err := RemoteManifest(ctx, c)
	if err != nil {
		return nil, err
	}
	m, ok := FindMethod(ms, name)
	if !ok {
		return nil, NewCallError(CodeNotFound, name)
	}
	if m.Kind != KindCall {
		return nil, NewCallError(CodeBadRequest, "Methode ist kein einfacher Aufruf")
	}
	return Invoke(ctx, c, m.ID, args)
}

// Describe ruft $describe der Gegenseite auf.
func Describe(ctx context.Context, c *RPCConn) (any, error) {
	return Invoke(ctx, c, MethodDescribe, nil)
}

func idleLoop(c *RPCConn) {
	tick := time.NewTicker(c.cfg.IdleTimeout / 4)
	defer tick.Stop()
	for {
		select {
		case <-c.done:
			return
		case <-tick.C:
			c.mu.Lock()
			idle := len(c.in) == 0 && len(c.out) == 0 && c.notes == 0 && time.Since(c.last) >= c.cfg.IdleTimeout
			c.mu.Unlock()
			if idle {
				shutdown(c)
				return
			}
		}
	}
}

// ValueSize schätzt die codierte Größe eines Werts in Byte; für das Byte-Budget
// (SPEC 6.5) reicht die Größenordnung.
func ValueSize(v any) int {
	switch x := v.(type) {
	case []byte:
		return len(x) + 3
	case string:
		return len(x) + 3
	case []any:
		n := 3
		for _, y := range x {
			n += ValueSize(y)
		}
		return n
	case map[any]any:
		n := 3
		for k, y := range x {
			n += ValueSize(k) + ValueSize(y)
		}
		return n
	case map[string]any:
		n := 3
		for k, y := range x {
			n += len(k) + 3 + ValueSize(y)
		}
		return n
	default:
		return 9
	}
}

// releaseBytes gibt Bytes eines Aufrufs im Budget frei (c.mu ist gesperrt) und weckt
// die Leseschleife.
func releaseBytes(c *RPCConn, e *callEntry, n int) {
	d := min(n, e.held)
	if d <= 0 {
		return
	}
	e.held -= d
	c.buffered -= d
	if c.buffered <= c.cfg.MaxBufferedBytes {
		c.bufFree.Signal()
	}
}

// BufferedBytes zählt die Bytes nicht abgeholter ITEMs auf der Verbindung (SPEC 6.5).
func BufferedBytes(c *RPCConn) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.buffered
}

// DefaultDrainGrace ist die Wartezeit, bevor eine abgebaute Verbindung ohne offene
// Aufrufe schließt (SPEC 5.2).
const DefaultDrainGrace = 2 * time.Second

// OpenCalls zählt offene Aufrufe in beide Richtungen, NOTIFY-Handler eingeschlossen.
func OpenCalls(c *RPCConn) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.in) + len(c.out) + c.notes
}

// Draining sagt, ob die Verbindung abgebaut wird.
func Draining(c *RPCConn) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.drain
}

// Closed sagt, ob die Verbindung beendet ist.
func Closed(c *RPCConn) bool {
	select {
	case <-c.done:
		return true
	default:
		return false
	}
}

// DrainRPC baut eine Verbindung ab (SPEC 5.2): Sie bleibt offen, bis keine Aufrufe mehr
// offen sind und grace lang nichts kam oder ging; dann schließt sie. Die Wartezeit fängt
// Aufrufe ab, die das Gegenüber noch schickt, bevor es selbst umgestellt hat.
// grace <= 0: DefaultDrainGrace.
func DrainRPC(c *RPCConn, grace time.Duration) {
	if grace <= 0 {
		grace = DefaultDrainGrace
	}
	c.mu.Lock()
	if c.drain || Closed(c) {
		c.mu.Unlock()
		return
	}
	c.drain = true
	c.last = time.Now()
	c.mu.Unlock()
	go func() {
		tick := time.NewTicker(max(grace/4, 5*time.Millisecond))
		defer tick.Stop()
		for {
			select {
			case <-c.done:
				return
			case <-tick.C:
				c.mu.Lock()
				idle := len(c.in) == 0 && len(c.out) == 0 && c.notes == 0 && time.Since(c.last) >= grace
				c.mu.Unlock()
				if idle {
					shutdown(c)
					return
				}
			}
		}
	}()
}

// truncateUTF8 kürzt s auf höchstens max Byte, an einer Zeichengrenze (SPEC 6.4).
func truncateUTF8(s string, max int) string {
	if len(s) <= max {
		return s
	}
	end := max
	for end > 0 && !utf8.RuneStart(s[end]) {
		end--
	}
	return s[:end]
}
