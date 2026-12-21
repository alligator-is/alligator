package wire

// Aufrufe mit Stream (kind 1 bis 3, SPEC 6.2 und 6.3). Ein Stream ist dieselbe Struktur
// auf beiden Seiten: Beim Aufrufer schreibt StreamSend die Eingabe und StreamRecv liest die
// Ausgabe, beim Aufgerufenen umgekehrt. Ohne Credit wartet StreamSend (Gegendruck).

import (
	"context"
	"errors"
	"io"
)

// Stream ist ein laufender Aufruf mit Stream.
type Stream struct {
	c *RPCConn
	e *callEntry
}

// ErrStreamClosed: Die Richtung ist geschlossen oder der Aufruf beendet.
var ErrStreamClosed = errors.New("wire: Stream geschlossen")

// OpenStream ruft eine Methode mit kind 1 bis 3 über ihre ID auf.
func OpenStream(ctx context.Context, c *RPCConn, method uint64, kind uint8, args []any) (*Stream, error) {
	if kind < KindInput || kind > KindDuplex {
		return nil, ErrInvalid
	}
	e, err := openCall(ctx, c, method, kind, args)
	if err != nil {
		return nil, err
	}
	return &Stream{c: c, e: e}, nil
}

// OpenStreamName ruft eine Methode mit Stream über ihren Namen auf.
func OpenStreamName(ctx context.Context, c *RPCConn, name string, args []any) (*Stream, error) {
	ms, err := RemoteManifest(ctx, c)
	if err != nil {
		return nil, err
	}
	m, ok := FindMethod(ms, name)
	if !ok {
		return nil, NewCallError(CodeNotFound, name)
	}
	return OpenStream(ctx, c, m.ID, m.Kind, args)
}

// endErr ist der Fehler, wenn eine Aktion nicht mehr geht: der Fehler des Aufrufs, sonst
// ErrStreamClosed bzw. beim Aufgerufenen nach Abbruch context.Canceled.
func endErr(s *Stream) error {
	if s.e.final != nil && s.e.final.err != nil {
		return s.e.final.err
	}
	if s.e.callee && !CallActive(s.e.st) {
		return context.Canceled
	}
	return ErrStreamClosed
}

// abort beendet bei Abbruch über ctx: Der Aufrufer sendet ERROR 499; der Aufgerufene
// meldet den Abbruch nur an den Handler (der endet dann mit ctx.Err()).
func abort(ctx context.Context, s *Stream) error {
	if !s.e.callee {
		cancelEntry(s.c, s.e)
	}
	return ctx.Err()
}

// StreamSend sendet ein ITEM. Ohne Credit wartet es, bis die Gegenseite CREDIT schickt.
func StreamSend(ctx context.Context, s *Stream, v any) error {
	if b, err := EncodeFrames(Frame{Type: FrameItem, ID: s.e.id, Value: v}); err != nil || len(b) > MaxPlaintext {
		return ErrValue
	}
	for {
		if ctx.Err() != nil {
			return abort(ctx, s) // Abbruch vor jedem Schritt prüfen (SPEC 6, 0.16)
		}
		s.c.mu.Lock()
		r := stepEntry(s.c, s.e, CallEvent{Type: EvSendItem, Value: v})
		switch r.Local {
		case nil:
			s.c.mu.Unlock()
			sendAll(s.c, r.Send)
			return nil
		case ErrInvalid:
			err := endErr(s)
			s.c.mu.Unlock()
			return err
		}
		wait := s.e.changed // ErrBlocked: auf CREDIT oder Ende warten (SPEC 6.3)
		s.c.mu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			return abort(ctx, s)
		}
	}
}

// StreamCloseSend schließt die Eingabe mit DONE (nur Aufrufer mit Input-Bit).
func StreamCloseSend(s *Stream) error {
	s.c.mu.Lock()
	r := stepEntry(s.c, s.e, CallEvent{Type: EvSendDone})
	if r.Local != nil {
		err := endErr(s)
		s.c.mu.Unlock()
		return err
	}
	s.c.mu.Unlock()
	sendAll(s.c, r.Send)
	return nil
}

// StreamRecv liefert das nächste ITEM. Am Ende des Streams gibt es io.EOF (das Ergebnis
// liefert StreamResult), nach einem Fehler den Fehler des Aufrufs. Jedes abgeholte ITEM
// gilt als verarbeitet; nach 8 geht CREDIT hinaus.
func StreamRecv(ctx context.Context, s *Stream) (any, error) {
	for {
		if ctx.Err() != nil {
			return nil, abort(ctx, s) // auch wenn noch Items im Puffer liegen
		}
		s.c.mu.Lock()
		if len(s.e.items) > 0 {
			v := s.e.items[0]
			s.e.items[0] = nil
			s.e.items = s.e.items[1:]
			releaseBytes(s.c, s.e, s.e.sizes[0])
			s.e.sizes = s.e.sizes[1:]
			r := stepEntry(s.c, s.e, CallEvent{Type: EvConsumed})
			s.c.mu.Unlock()
			sendAll(s.c, r.Send)
			return v, nil
		}
		var err error
		switch {
		case s.e.callee && s.e.inDone:
			err = io.EOF
		case !s.e.callee && s.e.final != nil && s.e.final.err == nil:
			err = io.EOF
		case !CallActive(s.e.st):
			err = endErr(s)
		}
		if err != nil {
			s.c.mu.Unlock()
			return nil, err
		}
		wait := s.e.changed
		s.c.mu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			return nil, abort(ctx, s)
		}
	}
}

// StreamResult wartet auf das Ergebnis eines eigenen Aufrufs (DONE oder ERROR).
// Nicht abgeholte ITEMs werden dabei verworfen.
func StreamResult(ctx context.Context, s *Stream) (any, error) {
	if s.e.callee {
		return nil, ErrInvalid
	}
	for {
		s.c.mu.Lock()
		if s.e.final != nil {
			r := *s.e.final
			s.c.mu.Unlock()
			return r.value, r.err
		}
		if !CallActive(s.e.st) {
			s.c.mu.Unlock()
			return nil, context.Canceled
		}
		wait := s.e.changed
		s.c.mu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			return nil, abort(ctx, s)
		}
	}
}

// streamEnded: Ergebnis oder Fehler ist da bzw. der Aufruf ist abgeschlossen.
func streamEnded(s *Stream) bool {
	s.c.mu.Lock()
	defer s.c.mu.Unlock()
	return s.e.final != nil || !CallActive(s.e.st)
}

// StreamCancel bricht einen eigenen Aufruf ab (ERROR 499, SPEC 6.2).
func StreamCancel(s *Stream) {
	if !s.e.callee {
		cancelEntry(s.c, s.e)
	}
}
