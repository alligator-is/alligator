"""Independent model of the datagrams with fast data (SPEC 5.7), separate from Go and Rust. Only the
standard library; ChaCha20-Poly1305 is that of transport-stream.py. Generates vectors/datagram.json:
python vectors/datagram.py vectors/datagram.json"""
import hashlib, json, pathlib, random, struct, sys

model = pathlib.Path(__file__).with_name("transport-stream.py").read_text(encoding="utf-8")
exec(model.split("# --- The streams")[0])  # seal

rnd = random.Random(20261227)
WINDOW = 1024
LAST = 2**64 - 1

datagram_key = lambda k: hashlib.blake2s(b"alligator/2 datagram", key=k).digest()
stream_key = lambda k, s: hashlib.blake2s(b"alligator/2 stream" + struct.pack(">Q", s), key=k).digest()
sealed = lambda key, n, plain: struct.pack(">Q", n) + seal(key, bytes(4) + struct.pack("<Q", n), plain)
flip = lambda m, i: m[:i] + bytes([m[i] ^ 1]) + m[i + 1:]

k, other = some(32), some(32)
PAD = bytes.fromhex("820640")
ITEM = bytes.fromhex("8302041903e8")  # [2, 4, 1000]
NOTIFY = bytes.fromhex("83000981f5")  # [0, 9, [true]]

keys = [{"k": d.hex(), "key": datagram_key(d).hex()} for d in (k, other, bytes(32))]
datagrams = [{"k": d.hex(), "n": str(n), "plaintext": p.hex(), "datagram": sealed(datagram_key(d), n, p).hex()}
             for d, n, p in ((k, 0, ITEM), (k, 1, NOTIFY + PAD), (other, 1, ITEM), (k, 2**32, some(300)),
                             (k, LAST - 1, some(1088)))]

key = datagram_key(k)
good = sealed(key, 7, ITEM)
rejected = [{"name": name, "k": k.hex(), "datagram": bad.hex()} for name, bad in [
    ("made for the other direction", sealed(datagram_key(other), 7, ITEM)),
    ("encrypted with the key of the direction itself", sealed(k, 7, ITEM)),
    ("encrypted with the key of a stream", sealed(stream_key(k, 0), 7, ITEM)),
    ("another counter in front", struct.pack(">Q", 8) + good[8:]),
    ("one bit of the ciphertext changed", flip(good, 8)),
    ("one bit of the tag changed", flip(good, len(good) - 1)),
    ("last byte cut off", good[:-1]),
    ("one byte more", good + b"\0"),
    ("shorter than counter and tag", good[:23]),
    ("empty", b""),
    ("the last counter, which stays unused", sealed(key, LAST, ITEM)),
]]


def accepts(counters):
    """What the receiver takes: nothing twice, and nothing that is 1024 or more behind the newest."""
    seen, out = set(), []
    for n in counters:
        ok = n not in seen and (not seen or n > max(seen) - WINDOW)
        if ok:
            seen.add(n)
        out.append(ok)
    return out


mixed = [rnd.randrange(3000) for _ in range(400)]
windows = [{"name": name, "counters": [str(n) for n in ns], "accepted": accepts(ns)} for name, ns in [
    ("in order", [0, 1, 2, 3]),
    ("twice", [0, 0, 1, 0, 1]),
    ("overtaken", [5, 3, 4, 3, 6, 5]),
    ("first one is not 0", [100, 99, 0]),
    ("the edge of the window", [0, 1024, 1, 0, 1023, 1025, 1, 2]),
    ("a leap clears all", [0, 1, 2, 5000, 1, 3977, 3976, 5000, 4999]),
    ("a leap by the size of the window", [10, 1034, 10, 11, 1033, 1034]),
    ("places are used again", [0, 1, 2, 1025, 1026, 3, 1027, 4, 1025, 2050, 1027, 1026]),
    ("the largest", [LAST - 1, LAST - 2, LAST - 1024, LAST - 1025, LAST - 1]),
    ("mixed", mixed),
]]

contents = [{"name": name, "plaintext": p.hex(), "ok": ok} for name, p, ok in [
    ("item", ITEM, True),
    ("notify", NOTIFY, True),
    ("item and padding", ITEM + PAD, True),
    ("notify and two paddings", NOTIFY + PAD + PAD, True),
    ("nothing", b"", False),
    ("only padding", PAD, False),
    ("padding first", PAD + ITEM, False),
    ("two items", ITEM + ITEM, False),
    ("item and notify", ITEM + NOTIFY, False),
    ("call", bytes.fromhex("8401010880"), False),
    ("done", bytes.fromhex("820304"), False),
    ("error", bytes.fromhex("8304041901f3"), False),
    ("credit", bytes.fromhex("83050408"), False),
    ("item cut off", ITEM[:-1], False),
]]

with open(sys.argv[1], "w", encoding="utf-8", newline="\n") as f:
    json.dump({"description": "Datagrams with fast data (SPEC 5.7): key = BLAKE2s-256(key = k, \"alligator/2 datagram\"), k = key of "
                              "the direction after the handshake; datagram = uint64be(n) || ChaCha20-Poly1305(key, 4 zero bytes || "
                              "uint64le(n)). windows: which counters a receiver accepts, one after the other. contents: may this "
                              "plaintext be in a datagram? Counters are text",
               "keys": keys, "datagrams": datagrams, "rejected": rejected, "windows": windows, "contents": contents}, f, indent=1)
    f.write("\n")
