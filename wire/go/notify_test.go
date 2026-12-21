package wire

import (
	"context"
	"testing"
	"time"
)

// notifyService: event (kind 4) meldet seine Argumente, seen (kind 0) ebenso, slow (kind 4)
// wartet auf release oder Abbruch.
func notifyService(t *testing.T, got chan any, release chan struct{}, ended chan error) *Service {
	t.Helper()
	svc, err := NewService([]ServiceMethod{
		{Name: "event", ID: 30, Kind: KindNotify, Handler: func(_ context.Context, c Request) (any, error) {
			got <- c.Args[0]
			return "wird verworfen", nil
		}},
		{Name: "seen", ID: 31, Handler: func(_ context.Context, c Request) (any, error) {
			got <- c.Args[0]
			return nil, nil
		}},
		{Name: "slow", ID: 32, Kind: KindNotify, Handler: func(ctx context.Context, c Request) (any, error) {
			select {
			case <-release:
				ended <- nil
			case <-ctx.Done():
				ended <- ctx.Err()
			}
			return nil, nil
		}},
		{Name: "crash", ID: 33, Kind: KindNotify, Handler: func(context.Context, Request) (any, error) {
			panic("x")
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

func expectNothing(t *testing.T, got chan any) {
	t.Helper()
	select {
	case v := <-got:
		t.Fatalf("Handler aufgerufen: %v", v)
	case <-time.After(50 * time.Millisecond):
	}
}

func TestNotify(t *testing.T) {
	got, release, ended := make(chan any, 8), make(chan struct{}), make(chan error, 8)
	svc := notifyService(t, got, release, ended)
	n := startNode(t, svc, RPCConfig{}, Limits{})
	c := dialNode(t, n, svc, RPCConfig{})
	ctx := context.Background()

	// NOTIFY [0, 8, ["hi"]] kostet 7 Byte (IDs unter 24 kosten 1 Byte), keine Antwort.
	if b, _ := EncodeFrames(Frame{Type: FrameNotify, Method: 8, Args: []any{"hi"}}); len(b) != 7 {
		t.Fatalf("NOTIFY %d Byte", len(b))
	}
	if err := Notify(ctx, c, "event", "hi"); err != nil {
		t.Fatal(err)
	}
	if v := <-got; v != "hi" {
		t.Fatalf("Argument: %v", v)
	}
	// über den Namen nur an kind 4
	if err := Notify(ctx, c, "seen", "x"); code(err) != CodeBadRequest {
		t.Fatalf("Notify an kind 0: %v", err)
	}
	// Ein abgestürzter Handler stört die Verbindung nicht.
	Notify(ctx, c, 33)
	if err := Notify(ctx, c, 30, "danach"); err != nil || <-got != "danach" {
		t.Fatalf("nach Absturz: %v", err)
	}
	// CALL an kind 4 → 400, Handler läuft nicht (SPEC 6.2)
	if _, err := Invoke(ctx, c, 30, []any{"x"}); code(err) != CodeBadRequest {
		t.Fatalf("CALL an kind 4: %v", err)
	}
	expectNothing(t, got)
	// Ergebnisse des Handlers werden verworfen: keine eigenen Aufrufe offen, nichts kam an.
	c.mu.Lock()
	open := len(c.out)
	c.mu.Unlock()
	if open != 0 {
		t.Fatalf("offene Aufrufe: %d", open)
	}
	// Verbindungsende bricht laufende Handler ab.
	Notify(ctx, c, 32)
	time.Sleep(50 * time.Millisecond)
	CloseRPC(c)
	select {
	case err := <-ended:
		if err == nil {
			t.Fatal("Handler nicht abgebrochen")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Handler läuft weiter")
	}
}

func TestNotifyRawFrames(t *testing.T) {
	got, release, ended := make(chan any, 8), make(chan struct{}), make(chan error, 8)
	svc := notifyService(t, got, release, ended)
	n := startNode(t, svc, RPCConfig{MaxInbound: 1}, Limits{})
	sc := rawPeer(t, n)

	// Falsch adressiert: an kind 0, an eine unbekannte und an eine Protokoll-Methode →
	// still verworfen; danach antwortet die Verbindung normal.
	sendFrames(t, sc, Frame{Type: FrameNotify, Method: 31, Args: []any{"a"}},
		Frame{Type: FrameNotify, Method: 99, Args: []any{}},
		Frame{Type: FrameNotify, Method: MethodManifest, Args: []any{}},
		Frame{Type: FrameCall, ID: 1, Method: 31, Args: []any{"b"}})
	if f := recvFrame(t, sc); f.Type != FrameDone || f.ID != 1 {
		t.Fatalf("DONE erwartet: %+v", f)
	}
	if v := <-got; v != "b" {
		t.Fatalf("nur der CALL darf ankommen: %v", v)
	}
	expectNothing(t, got)

	// Grenze (MaxInbound 1): Ein laufender NOTIFY-Handler belegt den Platz; ein zweiter
	// NOTIFY wird verworfen, ein CALL bekommt 429 (SPEC 6.5).
	sendFrames(t, sc, Frame{Type: FrameNotify, Method: 32, Args: []any{}})
	time.Sleep(50 * time.Millisecond)
	sendFrames(t, sc, Frame{Type: FrameNotify, Method: 30, Args: []any{"zu viel"}},
		Frame{Type: FrameCall, ID: 3, Method: 31, Args: []any{"zu viel"}})
	if f := recvFrame(t, sc); f.Type != FrameError || f.ID != 3 || f.Code != CodeTooMany {
		t.Fatalf("429 erwartet: %+v", f)
	}
	expectNothing(t, got)
	close(release)
	if err := <-ended; err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond)
	sendFrames(t, sc, Frame{Type: FrameNotify, Method: 30, Args: []any{"wieder frei"}})
	if v := <-got; v != "wieder frei" {
		t.Fatalf("nach Freigabe: %v", v)
	}
}
