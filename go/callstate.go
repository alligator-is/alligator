package alligator

// State machine of a call (SPEC 6.2, 6.3, Appendix E) as a pure function: state and
// event yield the new state, the frames to send and a notification to the
// application. It knows neither connection nor goroutines; rpc.go uses it.

import "errors"

const (
	// StreamWindow is the initial window of each stream direction (SPEC 6.3).
	StreamWindow = 16
	// StreamRefill: after this many processed items the receiver grants new credits.
	StreamRefill = 8
)

// CallPhase is the state of a call according to Appendix E.
type CallPhase uint8

const (
	PhaseOpen        CallPhase = iota // OPEN
	PhaseInputClosed                  // INPUT_CLOSED: input stream closed with DONE
	PhaseAborting                     // ABORTING: caller only, ERROR sent, waits for DONE/ERROR
	PhaseClosed                       // CLOSED; at the caller the ID is free
)

// CallState is the state of a call on one side.
type CallState struct {
	Callee bool  // false = caller
	Kind   uint8 // bit field from SPEC 6: KindInput, KindOutput
	ID     uint64
	Phase  CallPhase
	Out    uint64 // credits for sending ITEMs
	In     uint64 // ITEMs that may still be received
	used   uint64 // processed ITEMs since the last CREDIT
}

// CallEventType are the events of a call.
type CallEventType uint8

const (
	EvSendItem   CallEventType = iota // application sends ITEM (Value)
	EvSendDone                        // caller closes the input
	EvRecvItem                        // ITEM received (Value)
	EvRecvCredit                      // CREDIT received (N)
	EvRecvDone                        // DONE received (Value)
	EvRecvError                       // ERROR received (N = code)
	EvCancel                          // caller aborts
	EvConsumed                        // application has processed a received ITEM
	EvConnLost                        // connection ended
	EvFinish                          // handler returns a result (Value)
	EvFail                            // handler fails (N = code)
	EvWiden                           // the receiver of a fast stream lets N more items come at once (5.7)
)

// CallEvent is an event with its value or its number.
type CallEvent struct {
	Type  CallEventType
	Value any
	N     uint64
}

// AppEventType says what the application learns.
type AppEventType uint8

const (
	// AppNone: nothing for the application (the zero value).
	AppNone      AppEventType = iota
	AppItem                   // an ITEM (Value)
	AppResult                 // result (Value)
	AppError                  // error (Code)
	AppCancel                 // abort handler
	AppInputDone              // input stream ended
)

// AppEvent is a notification to the application.
type AppEvent struct {
	Type  AppEventType
	Value any
	Code  uint64
}

// ErrBlocked: no credit; the sender waits for CREDIT (SPEC 6.3).
var ErrBlocked = errors.New("alligator: no credit")

// ErrInvalid: the action is not allowed in this state or with this kind.
var ErrInvalid = errors.New("alligator: action not allowed in the call")

// CallStep is the result of a step.
type CallStep struct {
	Send  []Frame
	App   AppEvent
	Local error // ErrBlocked, ErrInvalid or nil
}

// NewCallState creates a call in state OPEN with the initial windows.
func NewCallState(callee bool, kind uint8, id uint64) CallState {
	s := CallState{Callee: callee, Kind: kind, ID: id}
	sends, recvs := kind&KindInput != 0, kind&KindOutput != 0 // caller's view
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

// CallActive says whether the call is still running (OPEN or INPUT_CLOSED).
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

// StepCall applies an event (Appendix E).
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
			break // ABORTING or CLOSED: discard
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
		s.Phase = PhaseClosed // ID free (also from ABORTING)
	case EvCancel:
		if active {
			s.Phase = PhaseAborting
			r.Send = []Frame{errorFrame(s.ID, CodeCanceled)}
		}
	case EvConsumed:
		if active && output {
			s, r.Send = consumed(s)
		}
	case EvWiden:
		if active && output {
			s, r.Send = grant(s, e.N)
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

// MaySendItem: is the own direction open for items (6.2), credits aside?
func MaySendItem(s CallState) bool {
	if s.Callee {
		return CallActive(s) && s.Kind&KindOutput != 0
	}
	return s.Phase == PhaseOpen && s.Kind&KindInput != 0
}

// MayReceiveItem: is the direction of the other side open for items, credits aside?
func MayReceiveItem(s CallState) bool {
	if s.Callee {
		return s.Phase == PhaseOpen && s.Kind&KindInput != 0
	}
	return CallActive(s) && s.Kind&KindOutput != 0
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
	case EvWiden:
		if s.Phase == PhaseOpen && input {
			s, r.Send = grant(s, e.N)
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

// consumed counts processed ITEMs and grants new credits after StreamRefill (SPEC 6.3).
func consumed(s CallState) (CallState, []Frame) {
	s.used++
	if s.used < StreamRefill {
		return s, nil
	}
	s.used = 0
	return grant(s, StreamRefill)
}

func grant(s CallState, n uint64) (CallState, []Frame) {
	s.In = addCredit(s.In, n)
	return s, []Frame{{Type: FrameCredit, ID: s.ID, N: n}}
}
