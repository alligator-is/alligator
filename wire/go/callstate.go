package wire

// Zustandsautomat eines Aufrufs (SPEC 6.2, 6.3, Anhang E) als reine Funktion: Zustand und
// Ereignis ergeben den neuen Zustand, die zu sendenden Frames und eine Meldung an die
// Anwendung. Er kennt weder Verbindung noch Goroutinen; rpc.go setzt ihn ein.

import "errors"

const (
	// StreamWindow ist das Startfenster jeder Stream-Richtung (SPEC 6.3).
	StreamWindow = 16
	// StreamRefill: Nach so vielen verarbeiteten Items vergibt der Empfänger neue Credits.
	StreamRefill = 8
)

// CallPhase ist der Zustand eines Aufrufs nach Anhang E.
type CallPhase uint8

const (
	PhaseOpen        CallPhase = iota // OFFEN
	PhaseInputClosed                  // EINGABE_ZU: Eingabe-Stream mit DONE geschlossen
	PhaseAborting                     // ABBRUCH: nur Aufrufer, ERROR gesendet, wartet auf DONE/ERROR
	PhaseClosed                       // ZU; beim Aufrufer ist die ID frei
)

// CallState ist der Zustand eines Aufrufs auf einer Seite.
type CallState struct {
	Callee bool  // false = Aufrufer
	Kind   uint8 // Bitfeld aus SPEC 6: KindInput, KindOutput
	ID     uint64
	Phase  CallPhase
	Out    uint64 // Credits zum Senden von ITEMs
	In     uint64 // ITEMs, die noch empfangen werden dürfen
	used   uint64 // verarbeitete ITEMs seit dem letzten CREDIT
}

// CallEventType sind die Ereignisse eines Aufrufs.
type CallEventType uint8

const (
	EvSendItem   CallEventType = iota // Anwendung sendet ITEM (Value)
	EvSendDone                        // Aufrufer schließt die Eingabe
	EvRecvItem                        // ITEM empfangen (Value)
	EvRecvCredit                      // CREDIT empfangen (N)
	EvRecvDone                        // DONE empfangen (Value)
	EvRecvError                       // ERROR empfangen (N = Code)
	EvCancel                          // Aufrufer bricht ab
	EvConsumed                        // Anwendung hat ein empfangenes ITEM verarbeitet
	EvConnLost                        // Verbindung beendet
	EvFinish                          // Handler liefert Ergebnis (Value)
	EvFail                            // Handler scheitert (N = Code)
)

// CallEvent ist ein Ereignis mit seinem Wert bzw. seiner Zahl.
type CallEvent struct {
	Type  CallEventType
	Value any
	N     uint64
}

// AppEventType sagt, was die Anwendung erfährt.
type AppEventType uint8

const (
	AppNone      AppEventType = iota
	AppItem                   // ein ITEM (Value)
	AppResult                 // Ergebnis (Value)
	AppError                  // Fehler (Code)
	AppCancel                 // Handler abbrechen
	AppInputDone              // Eingabe-Stream beendet
)

// AppEvent ist eine Meldung an die Anwendung.
type AppEvent struct {
	Type  AppEventType
	Value any
	Code  uint64
}

// ErrBlocked: kein Credit; der Sender wartet auf CREDIT (SPEC 6.3).
var ErrBlocked = errors.New("wire: kein Credit")

// ErrInvalid: Die Aktion ist in diesem Zustand oder bei diesem kind nicht erlaubt.
var ErrInvalid = errors.New("wire: Aktion im Aufruf nicht erlaubt")

// CallStep ist das Ergebnis eines Schritts.
type CallStep struct {
	Send  []Frame
	App   AppEvent
	Local error // ErrBlocked, ErrInvalid oder nil
}

// NewCallState legt einen Aufruf im Zustand OFFEN mit den Startfenstern an.
func NewCallState(callee bool, kind uint8, id uint64) CallState {
	s := CallState{Callee: callee, Kind: kind, ID: id}
	sends, recvs := kind&KindInput != 0, kind&KindOutput != 0 // Sicht des Aufrufers
	if callee {
		sends, recvs = recvs, sends
	}
	if sends {
		s.Out = StreamWindow
	}
	if recvs {
		s.In = StreamWindow
	}
	return s
}

// CallActive sagt, ob der Aufruf noch läuft (OFFEN oder EINGABE_ZU).
func CallActive(s CallState) bool {
	return s.Phase == PhaseOpen || s.Phase == PhaseInputClosed
}

func addCredit(a, n uint64) uint64 {
	if n > MaxFrameUint-min(a, MaxFrameUint) {
		return MaxFrameUint
	}
	return a + n
}

func errorFrame(id, code uint64) Frame {
	return Frame{Type: FrameError, ID: id, Code: code}
}

// StepCall wendet ein Ereignis an (Anhang E).
func StepCall(s CallState, e CallEvent) (CallState, CallStep) {
	if s.Callee {
		return stepCallee(s, e)
	}
	return stepCaller(s, e)
}

func stepCaller(s CallState, e CallEvent) (CallState, CallStep) {
	var r CallStep
	input, output := s.Kind&KindInput != 0, s.Kind&KindOutput != 0
	active := CallActive(s)
	switch e.Type {
	case EvSendItem:
		switch {
		case s.Phase != PhaseOpen || !input:
			r.Local = ErrInvalid
		case s.Out == 0:
			r.Local = ErrBlocked
		default:
			s.Out--
			r.Send = []Frame{{Type: FrameItem, ID: s.ID, Value: e.Value}}
		}
	case EvSendDone:
		if s.Phase != PhaseOpen || !input {
			r.Local = ErrInvalid
			break
		}
		s.Phase = PhaseInputClosed
		r.Send = []Frame{{Type: FrameDone, ID: s.ID}}
	case EvRecvItem:
		if !active {
			break // ABBRUCH oder ZU: verwerfen
		}
		if !output || s.In == 0 {
			s.Phase = PhaseAborting
			r.Send = []Frame{errorFrame(s.ID, CodeBadRequest)}
			r.App = AppEvent{Type: AppError, Code: CodeBadRequest}
			break
		}
		s.In--
		r.App = AppEvent{Type: AppItem, Value: e.Value}
	case EvRecvCredit:
		if s.Phase == PhaseOpen && input {
			s.Out = addCredit(s.Out, e.N)
		}
	case EvRecvDone, EvRecvError:
		if active {
			if e.Type == EvRecvDone {
				r.App = AppEvent{Type: AppResult, Value: e.Value}
			} else {
				r.App = AppEvent{Type: AppError, Code: ReceivedCode(e.N)}
			}
		}
		s.Phase = PhaseClosed // ID frei (auch aus ABBRUCH)
	case EvCancel:
		if active {
			s.Phase = PhaseAborting
			r.Send = []Frame{errorFrame(s.ID, CodeCanceled)}
		}
	case EvConsumed:
		if active && output {
			s, r.Send = consumed(s)
		}
	case EvConnLost:
		if active {
			r.App = AppEvent{Type: AppError, Code: CodeConnectionLost}
		}
		s.Phase = PhaseClosed
	default:
		r.Local = ErrInvalid
	}
	return s, r
}

func stepCallee(s CallState, e CallEvent) (CallState, CallStep) {
	var r CallStep
	input, output := s.Kind&KindInput != 0, s.Kind&KindOutput != 0
	active := CallActive(s)
	switch e.Type {
	case EvRecvItem:
		if !active {
			break
		}
		if !input || s.Phase == PhaseInputClosed || s.In == 0 {
			s.Phase = PhaseClosed
			r.Send = []Frame{errorFrame(s.ID, CodeBadRequest)}
			r.App = AppEvent{Type: AppCancel}
			break
		}
		s.In--
		r.App = AppEvent{Type: AppItem, Value: e.Value}
	case EvRecvDone:
		if s.Phase == PhaseOpen && input {
			s.Phase = PhaseInputClosed
			r.App = AppEvent{Type: AppInputDone}
		}
	case EvRecvCredit:
		if active && output {
			s.Out = addCredit(s.Out, e.N)
		}
	case EvRecvError:
		if active {
			s.Phase = PhaseClosed
			r.Send = []Frame{errorFrame(s.ID, CodeCanceled)}
			r.App = AppEvent{Type: AppCancel}
		}
	case EvSendItem:
		switch {
		case !active || !output:
			r.Local = ErrInvalid
		case s.Out == 0:
			r.Local = ErrBlocked
		default:
			s.Out--
			r.Send = []Frame{{Type: FrameItem, ID: s.ID, Value: e.Value}}
		}
	case EvFinish, EvFail:
		if !active {
			r.Local = ErrInvalid
			break
		}
		s.Phase = PhaseClosed
		if e.Type == EvFinish {
			r.Send = []Frame{{Type: FrameDone, ID: s.ID, Value: e.Value, HasValue: true}}
		} else {
			code := e.N
			if !SendableCode(code) {
				code = CodeInternal
			}
			r.Send = []Frame{errorFrame(s.ID, code)}
		}
	case EvConsumed:
		if s.Phase == PhaseOpen && input {
			s, r.Send = consumed(s)
		}
	case EvConnLost:
		if active {
			r.App = AppEvent{Type: AppCancel}
		}
		s.Phase = PhaseClosed
	default:
		r.Local = ErrInvalid
	}
	return s, r
}

// consumed zählt verarbeitete ITEMs und vergibt nach StreamRefill neue Credits (SPEC 6.3).
func consumed(s CallState) (CallState, []Frame) {
	s.used++
	if s.used < StreamRefill {
		return s, nil
	}
	s.used = 0
	s.In = addCredit(s.In, StreamRefill)
	return s, []Frame{{Type: FrameCredit, ID: s.ID, N: StreamRefill}}
}
