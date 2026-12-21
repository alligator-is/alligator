package wire

// Aufruf-API für Anwendungen (SPEC 6, Form der Bibliotheken; Phase 2, Schritt 2.5): eine
// Funktion pro kind der Methode.
//
//	n, err := wire.Call(ctx, conn, "add", 1, 2)                   // kind 0
//	err = wire.Notify(ctx, conn, "log", "hi")                     // kind 4
//	s, err := wire.Source(ctx, conn, "count", 10)                 // kind 2
//	for v, err := range wire.Items(ctx, s) { … }
//	r, err := wire.StreamResult(ctx, s)
//	sum, err := wire.Sink(ctx, conn, "sum", nil, slices.Values(xs)) // kind 1
//	d, err := wire.Duplex(ctx, conn, "pipe")                       // kind 3: StreamSend,
//	                                                               // StreamCloseSend, Items
//
// Die Methode ist ihr Name (aus dem Manifest der Gegenseite) oder ihre ID. Über den Namen
// prüft die Bibliothek das kind und lehnt einen falschen Aufruf lokal mit 400 ab, ohne zu
// senden. Abbruch über ctx; der Aufrufer sendet ERROR 499 (SPEC 6.2).

import (
	"context"
	"fmt"
	"io"
	"iter"
)

// MethodRef ist der Name einer Methode oder ihre ID.
type MethodRef interface {
	string | int | uint64
}

var kindNames = map[uint8]string{KindCall: "call", KindInput: "sink", KindOutput: "source", KindDuplex: "duplex", KindNotify: "notify"}

// methodID löst Name oder ID auf und prüft über den Namen das kind (SPEC 6.2).
func methodID[M MethodRef](ctx context.Context, c *RPCConn, m M, kind uint8) (uint64, error) {
	switch v := any(m).(type) {
	case uint64:
		return v, nil
	case int:
		if v < 0 {
			return 0, ErrValue
		}
		return uint64(v), nil
	}
	name := any(m).(string)
	ms, err := RemoteManifest(ctx, c)
	if err != nil {
		return 0, err
	}
	meth, ok := FindMethod(ms, name)
	if !ok {
		return 0, NewCallError(CodeNotFound, name)
	}
	if meth.Kind != kind {
		return 0, NewCallError(CodeBadRequest, fmt.Sprintf("%s ist %s, nicht %s", name, kindNames[meth.Kind], kindNames[kind]))
	}
	return meth.ID, nil
}

// Call ruft eine Methode mit kind 0 auf und wartet auf das Ergebnis.
func Call[M MethodRef](ctx context.Context, c *RPCConn, m M, args ...any) (any, error) {
	id, err := methodID(ctx, c, m, KindCall)
	if err != nil {
		return nil, err
	}
	return Invoke(ctx, c, id, args)
}

// Notify sendet ein NOTIFY (kind 4): keine Antwort; ob es ankommt, erfährt der Sender nicht.
func Notify[M MethodRef](ctx context.Context, c *RPCConn, m M, args ...any) error {
	id, err := methodID(ctx, c, m, KindNotify)
	if err != nil {
		return err
	}
	return notifyID(ctx, c, id, args)
}

func open[M MethodRef](ctx context.Context, c *RPCConn, m M, kind uint8, args []any) (*Stream, error) {
	id, err := methodID(ctx, c, m, kind)
	if err != nil {
		return nil, err
	}
	return OpenStream(ctx, c, id, kind, args)
}

// Source ruft eine Methode mit kind 2 auf. Die Items liefert Items, das Ergebnis
// StreamResult.
func Source[M MethodRef](ctx context.Context, c *RPCConn, m M, args ...any) (*Stream, error) {
	return open(ctx, c, m, KindOutput, args)
}

// Duplex ruft eine Methode mit kind 3 auf: StreamSend und StreamCloseSend für die
// Eingabe, Items für die Ausgabe, StreamResult für das Ergebnis.
func Duplex[M MethodRef](ctx context.Context, c *RPCConn, m M, args ...any) (*Stream, error) {
	return open(ctx, c, m, KindDuplex, args)
}

// Sink ruft eine Methode mit kind 1 auf: sendet alle Items aus input, schließt die Eingabe
// und liefert das Ergebnis. Endet der Aufgerufene vorher (SPEC 6.2), hört das Senden auf
// und sein Ergebnis zählt.
func Sink[M MethodRef](ctx context.Context, c *RPCConn, m M, args []any, input iter.Seq[any]) (any, error) {
	s, err := open(ctx, c, m, KindInput, args)
	if err != nil {
		return nil, err
	}
	for v := range input {
		if streamEnded(s) {
			break
		}
		if err := StreamSend(ctx, s, v); err != nil {
			if streamEnded(s) && ctx.Err() == nil {
				break // der Aufgerufene hat schon geantwortet
			}
			StreamCancel(s)
			return nil, err
		}
	}
	if !streamEnded(s) {
		if err := StreamCloseSend(s); err != nil && !streamEnded(s) {
			return nil, err
		}
	}
	return StreamResult(ctx, s)
}

// Items liest die Items eines Streams bis zum Ende. Ein Fehler kommt einmal als zweiter
// Wert, danach endet die Schleife. Endet die Schleife vorher (break), bricht das einen
// eigenen Aufruf ab (ERROR 499); beim Aufgerufenen hört nur das Lesen auf. Die Items
// lassen sich nur einmal lesen.
func Items(ctx context.Context, s *Stream) iter.Seq2[any, error] {
	return func(yield func(any, error) bool) {
		for {
			v, err := StreamRecv(ctx, s)
			if err == io.EOF {
				return
			}
			if err != nil {
				yield(nil, err)
				return
			}
			if !yield(v, nil) {
				if !streamEnded(s) {
					StreamCancel(s)
				}
				return
			}
		}
	}
}
