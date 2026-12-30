package alligator

import (
	"encoding/json"
	"os"
	"testing"
)

type callStateVectors struct {
	Window int `json:"window"`
	Refill int `json:"refill"`
	ID     uint64
	Cases  []struct {
		Name  string `json:"name"`
		Role  string `json:"role"`
		Kind  uint8  `json:"kind"`
		Steps []struct {
			Event string            `json:"event"`
			Arg   json.RawMessage   `json:"arg"`
			Send  []json.RawMessage `json:"send"`
			App   json.RawMessage   `json:"app"`
			Local *string           `json:"local"`
			State string            `json:"state"`
			Out   uint64            `json:"out"`
			In    uint64            `json:"in"`
		} `json:"steps"`
	} `json:"cases"`
}

var eventNames = map[string]CallEventType{
	"send_item": EvSendItem, "send_done": EvSendDone, "recv_item": EvRecvItem,
	"recv_credit": EvRecvCredit, "recv_done": EvRecvDone, "recv_error": EvRecvError,
	"cancel": EvCancel, "consumed": EvConsumed, "conn_lost": EvConnLost,
	"finish": EvFinish, "fail": EvFail, "widen": EvWiden,
}

var phaseNames = map[CallPhase]string{
	PhaseOpen: "open", PhaseInputClosed: "input_closed", PhaseAborting: "aborting", PhaseClosed: "closed",
}

// jsonEqual compares two values via their JSON form (numbers from the file are float64).
func jsonEqual(t *testing.T, got any, want json.RawMessage) bool {
	t.Helper()
	var w any
	if err := json.Unmarshal(want, &w); err != nil {
		t.Fatal(err)
	}
	a, _ := json.Marshal(got)
	b, _ := json.Marshal(w)
	return string(a) == string(b)
}

func appJSON(a AppEvent) any {
	switch a.Type {
	case AppItem:
		return []any{"item", a.Value}
	case AppResult:
		return []any{"result", a.Value}
	case AppError:
		return []any{"error", a.Code}
	case AppCancel:
		return []any{"cancel"}
	case AppInputDone:
		return []any{"input_done"}
	}
	return nil
}

func TestCallStateVectors(t *testing.T) {
	raw, err := os.ReadFile("../spec/vectors/call-states.json")
	if err != nil {
		t.Fatal(err)
	}
	var v callStateVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if v.Window != StreamWindow || v.Refill != StreamRefill || len(v.Cases) == 0 {
		t.Fatal("header of the vectors does not match")
	}
	for _, c := range v.Cases {
		s := NewCallState(c.Role == "callee", c.Kind, v.ID)
		for i, st := range c.Steps {
			ev, ok := eventNames[st.Event]
			if !ok {
				t.Fatalf("%s: unknown event %s", c.Name, st.Event)
			}
			e := CallEvent{Type: ev}
			if len(st.Arg) > 0 {
				var arg any
				json.Unmarshal(st.Arg, &arg)
				if n, isNum := arg.(float64); isNum {
					e.N = uint64(n)
					e.Value = uint64(n)
				} else {
					e.Value = arg
				}
			}
			var r CallStep
			s, r = StepCall(s, e)
			sent := make([]any, len(r.Send))
			for j, f := range r.Send {
				sent[j] = FrameValue(f)
			}
			want := json.RawMessage("[]")
			if st.Send != nil {
				w, _ := json.Marshal(st.Send)
				want = w
			}
			local := ""
			switch r.Local {
			case ErrBlocked:
				local = "blocked"
			case ErrInvalid:
				local = "invalid"
			}
			wantLocal := ""
			if st.Local != nil {
				wantLocal = *st.Local
			}
			if !jsonEqual(t, sent, want) || !jsonEqual(t, appJSON(r.App), st.App) || local != wantLocal ||
				phaseNames[s.Phase] != st.State || s.Out != st.Out || s.In != st.In {
				t.Fatalf("%s, step %d (%s): send %v app %v local %q state %s out %d in %d; expected send %s app %s local %q state %s out %d in %d",
					c.Name, i+1, st.Event, sent, appJSON(r.App), local, phaseNames[s.Phase], s.Out, s.In,
					want, st.App, wantLocal, st.State, st.Out, st.In)
			}
		}
	}
}
