package alligator

// MaxFrameUint is the largest value of id, method, code and n in a frame (2^53 − 1,
// so that JS represents it exactly).
const MaxFrameUint = 1<<53 - 1

// FrameType is the type of a frame (SPEC 6.1).
type FrameType uint8

const (
	// FrameNotify is NOTIFY [0, method, args]: a call without a response.
	FrameNotify FrameType = iota
	// FrameCall is CALL [1, id, method, args]: starts a call.
	FrameCall
	// FrameItem is ITEM [2, id, value]: one element of a stream; it uses one credit (6.3).
	FrameItem
	// FrameDone is DONE [3, id, ? result]: ends a call with its result, or an input stream.
	FrameDone
	// FrameError is ERROR [4, id, code, ? message]: ends or aborts a call with a code (6.4).
	FrameError
	// FrameCredit is CREDIT [5, id, n]: allows n more items in a stream (6.3).
	FrameCredit
	// FramePad is PAD [6, bytes]: padding that the receiver ignores (5.3).
	FramePad
)

// Frame is a frame of the data phase. Which fields apply depends on Type:
//
//	NOTIFY Method, Args · CALL ID, Method, Args · ITEM ID, Value · DONE ID, ? Value
//	ERROR ID, Code, ? Message · CREDIT ID, N · PAD Pad
type Frame struct {
	Type       FrameType
	ID         uint64
	Method     uint64
	Args       []any
	Value      any
	HasValue   bool
	Code       uint64
	Message    string
	HasMessage bool
	N          uint64
	Pad        []byte
}

// FrameValue returns the CBOR structure of a frame.
func FrameValue(f Frame) []any {
	t := uint64(f.Type)
	args := f.Args
	if args == nil {
		args = []any{}
	}
	switch f.Type {
	case FrameNotify:
		return []any{t, f.Method, args}
	case FrameCall:
		return []any{t, f.ID, f.Method, args}
	case FrameItem:
		return []any{t, f.ID, f.Value}
	case FrameDone:
		if f.HasValue {
			return []any{t, f.ID, f.Value}
		}
		return []any{t, f.ID}
	case FrameError:
		if f.HasMessage {
			return []any{t, f.ID, f.Code, truncateUTF8(f.Message, errorMessageMaxSize)}
		}
		return []any{t, f.ID, f.Code}
	case FrameCredit:
		return []any{t, f.ID, f.N}
	default:
		p := f.Pad
		if p == nil {
			p = []byte{}
		}
		return []any{t, p}
	}
}

// EncodeFrames encodes frames as a CBOR sequence (plaintext of a transport message).
func EncodeFrames(frames ...Frame) ([]byte, error) {
	b := make([]byte, 0, 64) // enough for most, so that it does not grow with every value
	for _, f := range frames {
		var err error
		if b, err = appendValue(b, FrameValue(f), 1); err != nil {
			return nil, err
		}
	}
	return b, nil
}

// callWithID gives an encoded CALL whose ID is MaxFrameUint another one, without encoding it again: head
// and type have one byte each, the ID nine, and any other ID needs at most as many. b is used up.
func callWithID(b []byte, id uint64) []byte {
	var short [9]byte
	n := copy(short[:], appendHead(short[:0], 0, id))
	b[10-n], b[9-n] = b[1], b[0]
	copy(b[11-n:11], short[:n])
	return b[9-n:]
}

// DecodeFrames reads a CBOR sequence of frames and checks them according to Appendix C. Every
// error is a connection error (SPEC 5.1).
func DecodeFrames(b []byte) ([]Frame, error) {
	var out []Frame
	for p := 0; p < len(b); {
		v, n, err := decodeCanonical(b[p:], 1)
		if err != nil {
			return nil, err
		}
		f, err := parseFrame(v)
		if err != nil {
			return nil, err
		}
		out = append(out, f)
		p += n
	}
	return out, nil
}

func parseFrame(v any) (Frame, error) {
	a, ok := v.([]any)
	if !ok || len(a) < 2 {
		return Frame{}, ErrCBOR
	}
	t, ok := a[0].(uint64)
	if !ok || t > uint64(FramePad) {
		return Frame{}, ErrCBOR
	}
	f := Frame{Type: FrameType(t)}
	u := func(i int) (uint64, bool) { x, ok := a[i].(uint64); return x, ok && x <= MaxFrameUint }
	switch f.Type {
	case FrameNotify:
		if len(a) != 3 {
			return Frame{}, ErrCBOR
		}
		f.Method, ok = u(1)
		f.Args, _ = a[2].([]any)
		ok = ok && f.Args != nil
	case FrameCall:
		if len(a) != 4 {
			return Frame{}, ErrCBOR
		}
		var ok2 bool
		f.ID, ok = u(1)
		f.Method, ok2 = u(2)
		f.Args, _ = a[3].([]any)
		ok = ok && ok2 && f.Args != nil
	case FrameItem:
		if len(a) != 3 {
			return Frame{}, ErrCBOR
		}
		f.ID, ok = u(1)
		f.Value, f.HasValue = a[2], true
	case FrameDone:
		if len(a) > 3 {
			return Frame{}, ErrCBOR
		}
		f.ID, ok = u(1)
		if len(a) == 3 {
			f.Value, f.HasValue = a[2], true
		}
	case FrameError:
		if len(a) != 3 && len(a) != 4 {
			return Frame{}, ErrCBOR
		}
		var ok2 bool
		f.ID, ok = u(1)
		f.Code, ok2 = u(2)
		ok = ok && ok2
		if len(a) == 4 {
			f.Message, f.HasMessage = a[3].(string)
			f.Message = truncateUTF8(f.Message, errorMessageMaxSize) // the sender should have (6.4)
			ok = ok && f.HasMessage
		}
	case FrameCredit:
		if len(a) != 3 {
			return Frame{}, ErrCBOR
		}
		var ok2 bool
		f.ID, ok = u(1)
		f.N, ok2 = u(2)
		ok = ok && ok2
	case FramePad:
		if len(a) != 2 {
			return Frame{}, ErrCBOR
		}
		f.Pad, ok = a[1].([]byte)
	}
	if !ok {
		return Frame{}, ErrCBOR
	}
	return f, nil
}
