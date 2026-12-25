"""Independent model of the encryption of the streams of a transport (PLANUNG QU4, step QU4.2), separate from
Go and Rust, written after RFC 7693 and 8439. Only the standard library. Generates
vectors/transport-stream.json: python vectors/transport-stream.py vectors/transport-stream.json"""
import hashlib, json, random, struct, sys

LABEL = b"alligator/2 stream"
MAX_PLAINTEXT = 65519
rnd = random.Random(20261225)
some = lambda n: bytes(rnd.getrandbits(8) for _ in range(n))


# --- ChaCha20-Poly1305 (RFC 8439) --------------------------------------------------------------------

rotl = lambda x, n: (x << n | x >> 32 - n) & 0xFFFFFFFF


def quarter(s, a, b, c, d):
    for x, y, z, n in ((a, b, d, 16), (c, d, b, 12), (a, b, d, 8), (c, d, b, 7)):
        s[x] = (s[x] + s[y]) & 0xFFFFFFFF
        s[z] = rotl(s[z] ^ s[x], n)


def chacha_block(key, counter, nonce):
    start = list(struct.unpack("<16I", b"expand 32-byte k" + key + struct.pack("<I", counter) + nonce))
    s = start[:]
    for _ in range(10):
        for i in ((0, 4, 8, 12), (1, 5, 9, 13), (2, 6, 10, 14), (3, 7, 11, 15),
                  (0, 5, 10, 15), (1, 6, 11, 12), (2, 7, 8, 13), (3, 4, 9, 14)):
            quarter(s, *i)
    return struct.pack("<16I", *((a + b) & 0xFFFFFFFF for a, b in zip(s, start)))


def seal(key, nonce, plain, aad=b""):
    ct = bytearray()
    for i in range(0, len(plain), 64):
        ct += bytes(a ^ b for a, b in zip(plain[i:i + 64], chacha_block(key, 1 + i // 64, nonce)))
    otk = chacha_block(key, 0, nonce)[:32]
    pad = lambda b: b + bytes(-len(b) % 16)
    data = pad(aad) + pad(bytes(ct)) + struct.pack("<QQ", len(aad), len(ct))
    r = int.from_bytes(otk[:16], "little") & 0x0FFFFFFC0FFFFFFC0FFFFFFC0FFFFFFF
    acc = 0
    for i in range(0, len(data), 16):
        acc = (acc + int.from_bytes(data[i:i + 16] + b"\1", "little")) * r % (2**130 - 5)
    return bytes(ct) + ((acc + int.from_bytes(otk[16:], "little")) % 2**128).to_bytes(16, "little")


# RFC 8439, 2.8.2
assert seal(bytes(range(0x80, 0xA0)), bytes.fromhex("070000004041424344454647"),
            b"Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, "
            b"sunscreen would be it.", bytes.fromhex("50515253c0c1c2c3c4c5c6c7"),
            ).hex().endswith("1ae10b594f09e26a7e902ecbd0600691")


# --- The streams -------------------------------------------------------------------------------------

def stream_key(k, stream):
    return hashlib.blake2s(LABEL + struct.pack(">Q", stream), key=k).digest()


def message(key, n, plain):
    """Without the length in front of it."""
    return seal(key, bytes(4) + struct.pack("<Q", n), plain)


framed = lambda m: struct.pack(">H", len(m)) + m
flip = lambda m, i: m[:i] + bytes([m[i] ^ 1]) + m[i + 1:]

k, other = some(32), some(32)
PAD = bytes.fromhex("820640")
texts = [PAD, b"", some(64), some(300)]

keys = [{"k": d.hex(), "stream": str(s), "key": stream_key(d, s).hex()}
        for d in (k, other, bytes(32)) for s in (0, 1, 4, 256, 2**32, 2**62 - 1)]

sequences = []
for d, s in ((k, 0), (k, 4), (other, 4), (k, 2**62 - 1)):
    key = stream_key(d, s)
    sequences.append({"k": d.hex(), "stream": str(s), "messages": [
        {"plaintext": t.hex(), "message": message(key, n, t).hex()} for n, t in enumerate(texts)]})

big = message(stream_key(k, 8), 0, b"\xa5" * MAX_PLAINTEXT)
largest = {"k": k.hex(), "stream": "8", "byte": "a5", "length": MAX_PLAINTEXT, "message_length": len(big),
           "message_sha256": hashlib.sha256(big).hexdigest()}

key = stream_key(k, 4)
m = [message(key, n, t) for n, t in enumerate(texts)]
rejected = [{"name": name, "k": k.hex(), "stream": "4", "before": [x.hex() for x in before], "message": bad.hex()}
            for name, before, bad in [
                ("made for another stream", [], message(stream_key(k, 0), 0, PAD)),
                ("made for the other direction", [], message(stream_key(other, 4), 0, PAD)),
                ("encrypted with the key of the direction itself", [], message(k, 0, PAD)),
                ("second message first", [], m[1]),
                ("same message twice", [m[0]], m[0]),
                ("one message left out", [m[0]], m[2]),
                ("one bit of the ciphertext changed", [], flip(m[0], 0)),
                ("one bit of the tag changed", [], flip(m[0], len(m[0]) - 1)),
                ("last byte cut off", [], m[0][:-1]),
                ("one byte more", [], m[0] + b"\0"),
                ("shorter than a tag", [], m[0][:15]),
            ]]

# what a stream holds, how many messages come out of it, and how it ends
ends = [{"name": name, "k": k.hex(), "stream": "4", "bytes": b.hex(), "messages": n, "end": end}
        for name, b, n, end in [
            ("empty", b"", 0, "clean"),
            ("one message", framed(m[0]), 1, "clean"),
            ("three messages", b"".join(map(framed, m[:3])), 3, "clean"),
            ("cut inside the length", framed(m[0]) + framed(m[1])[:1], 1, "cut"),
            ("cut right behind the length", framed(m[0]) + framed(m[1])[:2], 1, "cut"),
            ("cut inside the message", framed(m[0]) + framed(m[1])[:-1], 1, "cut"),
            ("length 0", framed(m[0]) + bytes(2) + framed(m[1]), 1, "error"),
            ("shorter than a tag", framed(m[0]) + framed(m[1][:15]), 1, "error"),
            ("changed message", framed(m[0]) + framed(flip(m[1], 3)), 1, "error"),
        ]]

with open(sys.argv[1], "w", encoding="utf-8", newline="\n") as f:
    json.dump({"description": "Encryption of the streams of a transport, such as QUIC (PLANUNG QU4): key = BLAKE2s-256(key = k, "
                              "\"alligator/2 stream\" || uint64be(stream)), k = key of the direction after "
                              "the handshake; message n = ChaCha20-Poly1305(key, 4 zero bytes || uint64le(n)), "
                              "in the stream behind its length as uint16be. Stream IDs are text, they go up to 2^62 - 1",
               "keys": keys, "sequences": sequences, "largest": largest, "rejected": rejected, "ends": ends}, f, indent=1)
    f.write("\n")
