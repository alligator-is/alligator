"""Independent model of what a node does in the Mainline DHT (SPEC 2.5, PLANUNG 69: DH22 to DH24),
separate from Go, TS and Rust, written after BEP 5, 43 and 44 and RFC 7693, 8032 and 8439. Only the
standard library. Generates vectors/mainline.json: python vectors/mainline.py vectors/mainline.json"""
import base64, hashlib, json, random, struct, sys

DAY_MS = 86_400_000
MAX_PACKET = 1500  # longer answers are dropped
MAX_VALUE = 996    # read: `v` with its length ("996:") is 1000 bytes, the most BEP 44 allows anywhere
SIZES = [512, 995]  # written: BEP 44 wants less than 1000 bytes in a `put` of a mutable item
MAX_INT = 2**53 - 1
rnd = random.Random(20261224)
some = lambda n: bytes(rnd.getrandbits(8) for _ in range(n))


# --- Ed25519 (RFC 8032), slow and simple -------------------------------------------------------------

P = 2**255 - 19
L = 2**252 + 27742317777372353535851937790883648493
D = -121665 * pow(121666, P - 2, P) % P


def add(a, b):
    (x1, y1), (x2, y2) = a, b
    k = D * x1 * x2 * y1 * y2 % P
    return ((x1 * y2 + x2 * y1) * pow(1 + k, P - 2, P) % P, (y1 * y2 + x1 * x2) * pow(1 - k, P - 2, P) % P)


def mul(n, p):
    out = (0, 1)
    while n:
        if n & 1:
            out = add(out, p)
        p, n = add(p, p), n >> 1
    return out


def x_of(y, sign):
    xx = (y * y - 1) * pow(D * y * y + 1, P - 2, P) % P
    x = pow(xx, (P + 3) // 8, P)
    if (x * x - xx) % P:
        x = x * pow(2, (P - 1) // 4, P) % P
    assert (x * x - xx) % P == 0, "not on the curve"
    return P - x if x & 1 != sign else x


BY = 4 * pow(5, P - 2, P) % P
B = (x_of(BY, 0), BY)
pack = lambda p: (p[1] | (p[0] & 1) << 255).to_bytes(32, "little")


def unpack(b):
    n = int.from_bytes(b, "little")
    y = n & (1 << 255) - 1
    return (x_of(y, n >> 255), y)


num = lambda b: int.from_bytes(b, "little")
clamp = lambda b: bytes([b[0] & 248]) + b[1:31] + bytes([b[31] & 127 | 64])
sha512 = lambda *b: hashlib.sha512(b"".join(b)).digest()


def sign(scalar, prefix, msg):
    public = pack(mul(scalar, B))
    r = num(sha512(prefix, msg)) % L
    R = pack(mul(r, B))
    s = (r + num(sha512(R, public, msg)) * scalar) % L
    return R + s.to_bytes(32, "little")


def verify(public, msg, sig):
    s = num(sig[32:])
    c = num(sha512(sig[:32], public, msg)) % L
    return s < L and mul(s, B) == add(unpack(sig[:32]), mul(c, unpack(public)))


# --- ChaCha20-Poly1305 (RFC 8439) ---------------------------------------------------------------

def chacha_block(key, counter, nonce):
    s = list(struct.unpack("<4I", b"expand 32-byte k") + struct.unpack("<8I", key) + (counter,) + struct.unpack("<3I", nonce))
    w = s[:]

    def quarter(a, b, c, d):
        for x, y, z, r in ((a, b, d, 16), (c, d, b, 12), (a, b, d, 8), (c, d, b, 7)):
            w[x] = (w[x] + w[y]) & 0xFFFFFFFF
            v = w[z] ^ w[x]
            w[z] = (v << r | v >> 32 - r) & 0xFFFFFFFF

    for _ in range(10):
        for i in range(4):
            quarter(i, 4 + i, 8 + i, 12 + i)
        for i in range(4):
            quarter(i, 4 + (i + 1) % 4, 8 + (i + 2) % 4, 12 + (i + 3) % 4)
    return struct.pack("<16I", *((x + y) & 0xFFFFFFFF for x, y in zip(s, w)))


def seal(key, nonce, plain):
    ct = b"".join(bytes(a ^ b for a, b in zip(plain[i : i + 64], chacha_block(key, 1 + i // 64, nonce))) for i in range(0, len(plain), 64))
    one = chacha_block(key, 0, nonce)[:32]
    r, s, acc = num(one[:16]) & 0x0FFFFFFC0FFFFFFC0FFFFFFC0FFFFFFF, num(one[16:]), 0
    mac = ct + bytes(-len(ct) % 16) + struct.pack("<QQ", 0, len(ct))
    for i in range(0, len(mac), 16):
        acc = (acc + num(mac[i : i + 16] + b"\1")) * r % (2**130 - 5)
    return ct + ((acc + s) % 2**128).to_bytes(16, "little")


# --- keys of a node ---------------------------------------------------------------------------------

blake = lambda key, *b: hashlib.blake2s(b"".join(b), key=key).digest()
K_NET = {k: blake(b"alligator/2 net", k.encode()) for k in ("vectors", "interop")}
Z32 = "ybndrfg8ejkmcpqxot1uwisza345h769"
b32 = lambda b: base64.b32encode(b).decode().rstrip("=").lower()
z32 = lambda b: b32(b).translate(str.maketrans("abcdefghijklmnopqrstuvwxyz234567", Z32))


class Node:
    def __init__(self, seed, app_key, peer=None):
        d = sha512(seed)
        self.seed, self.app_key = seed, app_key
        self.a, self.prefix = num(clamp(d[:32])), d[32:]
        self.ed = pack(mul(self.a, B))
        self.peer = peer or b"\xed\x01" + self.ed
        assert self.ed in self.peer

    def keys(self, k_net, day):
        """The factor, the blinded key pair and the target of a day."""
        h = clamp(blake(k_net, b"mainline blind", self.peer, struct.pack(">I", day)))
        scalar = num(h) * self.a % L
        m_key = pack(mul(scalar, B))
        assert m_key == pack(mul(num(h), unpack(self.ed)))  # everybody else computes it like this
        prefix = blake(self.prefix, b"alligator/2 blind prefix", m_key)
        return h, scalar, prefix, m_key, hashlib.sha1(m_key).digest()


# --- the packet of an entry -----------------------------------------------------------------------

def cbor(v):
    head = lambda major, n: bytes([major << 5 | n]) if n < 24 else bytes([major << 5 | 24, n]) if n < 256 else bytes([major << 5 | 25]) + struct.pack(">H", n)
    return head(2, len(v)) + v if isinstance(v, bytes) else head(4, len(v)) + b"".join(map(cbor, v))


def strings(b):
    return b"".join(bytes([len(c)]) + c for c in (b[i : i + 255] for i in range(0, len(b), 255)))


def padding(n):
    """Strings of zeros that are exactly n bytes long with their lengths."""
    out = b""
    while n > 0:
        k = min(n, 256)
        out, n = out + bytes([k - 1]) + bytes(k - 1), n - k
    return out


def record(name, data):
    labels = b"".join(bytes([len(x)]) + x.encode() for x in name.split(".")) if name else b""
    return labels + b"\0" + struct.pack(">HHIH", 16, 1, 3600 if name else 0, len(data)) + data


def packet(name, text, sizes=SIZES):
    """One TXT record, and a second one without a name that fills the packet up to one of the sizes."""
    answer = record(name, strings(text))
    if 12 + len(answer) + 12 > sizes[-1]:
        return None
    size = next(s for s in sizes if 12 + len(answer) + 12 <= s)
    fill = record("", padding(size - 12 - len(answer) - 11))
    out = struct.pack(">6H", 0, 0x8400, 0, 1, 0, 1) + answer + fill
    assert len(out) == size
    return out


signable = lambda seq, v, salt=b"": (b"4:salt%d:%s" % (len(salt), salt) if salt else b"") + b"3:seqi%de1:v%d:%s" % (seq, len(v), v)


def multiaddr(text):
    out, parts = b"", text.split("/")[1:]
    for name, x in zip(parts[::2], parts[1::2]):
        if name == "ip4":
            out += b"\x04" + bytes(map(int, x.split(".")))
        elif name == "ip6":
            import ipaddress
            out += b"\x29" + ipaddress.ip_address(x).packed
        elif name == "tcp":
            out += b"\x06" + struct.pack(">H", int(x))
        else:
            raise ValueError(text)
    return out


def entry(node, k_net, day, addrs, seq, nonce, peer=None, name=None, key=None, text=None, sizes=SIZES, v=None):
    """An entry; the last arguments are for wrong ones."""
    _, scalar, prefix, m_key, _ = node.keys(k_net, day)
    if v is None:
        ticket = cbor([peer or node.peer, addrs])
        sealed = nonce + seal(key or blake(k_net, b"pkarr", node.peer), nonce, ticket)
        v = packet(name or f"_alligator.{z32(m_key)}", (text or b32(sealed)).encode(), sizes)
        if v is None:
            return None
    return {"k": m_key, "seq": seq, "sig": sign(scalar, prefix, signable(seq, v)), "v": v}


# --- bencode ------------------------------------------------------------------------------------------

def ben(v):
    if isinstance(v, bytes):
        return b"%d:%s" % (len(v), v)
    if isinstance(v, int):
        return b"i%de" % v
    if isinstance(v, list):
        return b"l" + b"".join(map(ben, v)) + b"e"
    return b"d" + b"".join(ben(k) + ben(v[k]) for k in sorted(v)) + b"e"


def shown(v):
    """A decoded value as JSON: byte strings as hex, dictionaries as lists of pairs in their order."""
    if isinstance(v, bytes):
        return {"s": v.hex()}
    if isinstance(v, int):
        return {"i": v}
    if isinstance(v, list):
        return {"l": [shown(x) for x in v]}
    return {"d": [[k.hex(), shown(x)] for k, x in v.items()]}


def bencode():
    valid = [b"", b"spam", b"x" * 300, 0, 7, -7, MAX_INT, -MAX_INT, [], [b"a", 1, [b"b"]], {}, {b"a": 1, b"b": {b"c": []}}, {b"": b""}]
    out = [{"hex": ben(v).hex(), "value": shown(v)} for v in valid]
    # keys in the wrong order are read as they come
    out.append({"hex": b"d1:bi1e1:ai2ee".hex(), "value": shown({b"b": 1, b"a": 2})})
    deep = lambda n: b"l" * n + b"e" * n
    out.append({"hex": deep(8).hex(), "value": shown([[[[[[[[]]]]]]]])})
    bad = {
        "nothing": b"", "two values": b"i1ei2e", "a byte behind": b"i1e ", "unknown sign": b"x", "end alone": b"e",
        "string too short": b"5:spam", "string without colon": b"4spam", "length with a zero in front": b"04:spam", "length with a sign": b"+4:spam",
        "negative length": b"-1:", "length only": b"4", "length of five digits": b"10000:" + b"x" * 1400,
        "integer empty": b"ie", "integer only minus": b"i-e", "integer with a zero in front": b"i01e", "minus zero": b"i-0e", "integer with plus": b"i+1e",
        "integer with a space": b"i 1e", "integer with a point": b"i1.0e", "integer not ended": b"i1", "integer above 2^53 - 1": b"i%de" % 2**53,
        "integer below": b"i-%de" % 2**53, "integer much too long": b"i" + b"9" * 400 + b"e", "list not ended": b"li1e", "dictionary not ended": b"d1:ai1e",
        "key without value": b"d1:ae", "key that is a number": b"di1ei2ee", "the same key twice": b"d1:ai1e1:ai1ee",
        "nine levels": deep(9), "a thousand levels": b"l" * 1000, "longer than a packet": ben(b"x" * 1497),
    }
    return {"valid": out, "invalid": [{"what": k, "hex": v.hex()} for k, v in bad.items()]}


# --- messages ------------------------------------------------------------------------------------------

def requests():
    t, me, target = b"\x01\x02\x03\x04", bytes(range(20)), some(20)
    item = {"k": some(32), "seq": 1_798_131_600_000_000, "sig": some(64), "v": some(512)}
    token = some(8)
    ask = lambda q, a: ben({b"t": t, b"y": b"q", b"q": q, b"ro": 1, b"a": {b"id": me, **a}}).hex()
    base = {"t": t.hex(), "id": me.hex()}
    out = [
        {"kind": "ping", **base, "hex": ask(b"ping", {})},
        {"kind": "find_node", **base, "target": target.hex(), "hex": ask(b"find_node", {b"target": target})},
        {"kind": "get", **base, "target": target.hex(), "hex": ask(b"get", {b"target": target})},
        # BEP 44 has no `target` here, but the library `mainline` drops a `put` without it
        {"kind": "put", **base, "token": token.hex(), "item": shown_item(item), "hex": ask(b"put", {b"target": hashlib.sha1(item["k"]).digest(), b"token": token, **{k.encode(): x for k, x in item.items()}})},
    ]
    # without `ro` and with the IDs of BEP 5 the first two are its examples
    plain = ben({b"t": b"aa", b"y": b"q", b"q": b"ping", b"a": {b"id": b"abcdefghij0123456789"}})
    assert plain == b"d1:ad2:id20:abcdefghij0123456789e1:q4:ping1:t2:aa1:y1:qe"
    assert max(len(o["hex"]) // 2 for o in out) < 1000
    return out


def shown_item(e):
    return {"k": e["k"].hex(), "seq": e["seq"], "sig": e["sig"].hex(), "v": e["v"].hex()}


def answers():
    """`result` is null for what is dropped, {"t", "refused"} for an answer that does not count, else its content."""
    t, me, token = b"\x0a\x0b\x0c\x0d", some(20), b"\x00tok"
    nodes = [(some(20), bytes([203, 0, 113, 1 + i]), 6881 + i) for i in range(10)]
    compact = lambda list_: b"".join(i + ip + struct.pack(">H", port) for i, ip, port in list_)
    item = {"k": some(32), "seq": 5, "sig": some(64), "v": some(MAX_VALUE)}
    fields = {k.encode(): x for k, x in item.items()}
    out = []

    def say(what, r, result, **outer):
        m = {b"t": t, b"y": b"r", **({b"r": r} if r is not None else {}), **{k.encode(): x for k, x in outer.items()}}
        m = {k: v for k, v in m.items() if v is not None}
        raw(what, ben(m), result)

    def raw(what, b, result):
        out.append({"what": what, "hex": b.hex(), "result": result})

    def ok(nodes_=(), token_=None, item_=None):
        return {"t": t.hex(), "id": me.hex(), "nodes": [[i.hex(), ".".join(map(str, ip)), port] for i, ip, port in nodes_], "token": token_ and token_.hex(), "item": item_ and shown_item(item_)}

    refused = {"t": t.hex(), "refused": True}
    say("ping", {b"id": me}, ok())
    say("find_node", {b"id": me, b"nodes": compact(nodes[:8])}, ok(nodes[:8]))
    say("only the first eight nodes count", {b"id": me, b"nodes": compact(nodes)}, ok(nodes[:8]))
    say("get without an item", {b"id": me, b"nodes": compact(nodes[:2]), b"token": token}, ok(nodes[:2], token))
    say("get with an item", {b"id": me, b"nodes": compact(nodes[:8]), b"token": token, **fields}, ok(nodes[:8], token, item))
    say("more entries than needed", {b"id": me, b"nodes6": some(38), b"values": [some(6)], b"token": token, b"p": 6881}, ok((), token), v=b"LT\x01\x02", ip=some(6), ro=0)
    say("seq alone is no item", {b"id": me, b"token": token, b"seq": 7}, ok((), token))
    say("k and seq without v are no item", {b"id": me, b"token": token, b"seq": 7, b"k": some(32)}, ok((), token))
    say("token of 128 bytes", {b"id": me, b"token": bytes(128)}, ok((), bytes(128)))
    say("token of 129 bytes does not count", {b"id": me, b"token": bytes(129)}, ok())
    say("empty token does not count", {b"id": me, b"token": b""}, ok())
    say("token that is a number does not count", {b"id": me, b"token": 5}, ok())
    say("another transaction ID, two bytes", {b"id": me}, {**ok(), "t": b"aa".hex()}, t=b"aa")
    raw("keys in another order", b"d1:y1:r1:t4:" + t + b"1:rd2:id20:" + me + b"ee", ok())
    assert len(ben({b"t": t, b"y": b"r", b"r": {b"id": me, b"nodes": compact(nodes[:8]), b"token": token, **fields}})) <= MAX_PACKET

    say("error", None, refused, y=b"e", e=[203, b"Protocol Error"])
    say("error without a text", None, refused, y=b"e")
    say("no r", None, refused)
    say("r is a list", [], refused)
    say("no id", {b"nodes": b""}, refused)
    say("id of 19 bytes", {b"id": me[1:]}, refused)
    say("id is a number", {b"id": 1}, refused)
    say("nodes of 25 bytes", {b"id": me, b"nodes": compact(nodes[:1])[1:]}, refused)
    say("nodes is a list", {b"id": me, b"nodes": [some(26)]}, refused)
    say("item without k", {b"id": me, **{k: v for k, v in fields.items() if k != b"k"}}, refused)
    say("item without seq", {b"id": me, **{k: v for k, v in fields.items() if k != b"seq"}}, refused)
    say("item without sig", {b"id": me, **{k: v for k, v in fields.items() if k != b"sig"}}, refused)
    say("item with a negative seq", {b"id": me, **fields, b"seq": -1}, refused)
    say("item with a short k", {b"id": me, **fields, b"k": some(31)}, refused)
    say("item with a short sig", {b"id": me, **fields, b"sig": some(63)}, refused)
    say("item with a list as v", {b"id": me, **fields, b"v": [b"x"]}, refused)
    say("item with v of 997 bytes", {b"id": me, **fields, b"v": bytes(997)}, refused)

    say("question", None, None, y=b"q", q=b"ping", a={b"id": me})
    say("no y", {b"id": me}, None, y=None)
    say("another y", {b"id": me}, None, y=b"x")
    say("y is a number", {b"id": me}, None, y=1)
    say("no transaction ID", {b"id": me}, None, t=None)
    say("transaction ID is a number", {b"id": me}, None, t=1)
    raw("a list", ben([t, b"r"]), None)
    raw("not bencode", b"\xd1\x02", None)
    say("exactly 1500 bytes", {b"id": me, b"x": bytes(1500 - 57)}, ok())
    assert len(out[-1]["hex"]) == 2 * MAX_PACKET, len(out[-1]["hex"]) // 2
    say("1501 bytes", {b"id": me, b"x": bytes(1501 - 57)}, None)
    assert len(out[-1]["hex"]) == 2 * MAX_PACKET + 2
    return out


# --- the examples of BEP 44 itself ---------------------------------------------------------------------

def bep44():
    public = bytes.fromhex("77ff84905a91936367c01360803104f92432fcd904a43511876df5cdf3e7e548")
    scalar = num(bytes.fromhex("e06d3183d14159228433ed599221b80bd0a5ce8352e4bdf0262f76786ef1c74d"))
    prefix = bytes.fromhex("b7e7a9fea2c0eb269d61e3b38e450a22e754941ac78479d6c54e1faf6037881d")
    value = b"Hello World!"
    out = {"k": public.hex(), "scalar": (scalar % L).to_bytes(32, "little").hex(), "prefix": prefix.hex(), "seq": 1, "v": value.hex()}
    assert pack(mul(scalar % L, B)) == public
    want = [
        (b"", "4a533d47ec9c7d95b1ad75f576cffc641853b750", "305ac8aeb6c9c151fa120f120ea2cfb923564e11552d06a5d856091e5e853cff1260d3f39e4999684aa92eb73ffd136e6f4f3ecbfda0ce53a1608ecd7ae21f01"),
        (b"foobar", "411eba73b6f087ca51a3795d9c8c938d365e32c1", "6834284b6b24c3204eb2fea824d82f88883a3d95e8b4a21b8c0ded553d17d17ddf9a8a7104b1258f30bed3787e6cb896fca78c58f8e03b5f18f14951a87d9a08"),
    ]
    for salt, target, sig in want:  # both are right; the client uses no salt
        assert hashlib.sha1(public + salt).hexdigest() == target
        assert sign(scalar % L, prefix, signable(1, value, salt)).hex() == sig
    out |= {"signable": signable(1, value).hex(), "target": want[0][1], "sig": want[0][2]}
    return out


# --- keys and entries ---------------------------------------------------------------------------------

def nodes_of():
    pq = bytes.fromhex("8180c00103a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8"
                       "08799ba34dec7fef54a5230017ee4154529310f60f884ea44ee0ef8d423045fa")  # vectors/identity.json
    return Node(bytes(range(32)), "vectors", pq), Node(b"\2" * 32, "vectors"), Node(b"\3" * 32, "interop")


def keys(nodes):
    out = []
    for n in nodes:
        for day in (20_811, 20_812):
            k_net = K_NET[n.app_key]
            h, scalar, _, m_key, target = n.keys(k_net, day)
            out.append({"seed": n.seed.hex(), "peerId": n.peer.hex(), "appKey": n.app_key, "kNet": k_net.hex(), "day": day, "factor": h.hex(), "scalar": scalar.to_bytes(32, "little").hex(), "mKey": m_key.hex(), "target": target.hex()})
    return out


def entries(nodes):
    created, read = [], []
    day = 20_811
    noon = day * DAY_MS + DAY_MS // 2
    v4, v6 = "/ip4/203.0.113.7/tcp/4100", "/ip6/2001:db8::7/tcp/4100"
    many = [f"/ip6/2001:db8:{i:x}::7/tcp/{4100 + i}" for i in range(16)]
    nonce = bytes(range(1, 13))
    for what, n, addrs, seq in [
        ("pq, one address", nodes[0], [v4], noon * 1000),
        ("classic, two addresses", nodes[1], [v4, v6], noon * 1000 + 1),
        ("no address", nodes[1], [], 0),
        ("another network, largest seq", nodes[2], [v6], MAX_INT),
        ("sixteen addresses take the second size", nodes[0], many, noon * 1000),
    ]:
        k_net = K_NET[n.app_key]
        e = entry(n, k_net, day, [multiaddr(a) for a in addrs], seq, nonce)
        created.append({"what": what, "seed": n.seed.hex(), "profile": "pq" if len(n.peer) == 68 else "classic", "peerId": n.peer.hex(), "appKey": n.app_key, "day": day, "addrs": addrs, "seq": seq, "nonce": nonce.hex(), **{k: e[k].hex() for k in ("k", "sig", "v")}})
    assert {len(c["v"]) // 2 for c in created} == set(SIZES) and all(len(ben(bytes.fromhex(c["v"]))) < 1000 for c in created)

    n, other = nodes[1], nodes[2]
    k_net, seq = K_NET[n.app_key], noon * 1000
    a = [multiaddr(v4)]
    good = entry(n, k_net, day, a, seq, nonce)

    def check(what, e, result, now=noon):
        read.append({"what": what, "peerId": n.peer.hex(), "appKey": n.app_key, "day": day, "nowMs": now, "item": shown_item(e), "result": result})
        if "error" not in result:
            assert verify(e["k"], signable(e["seq"], e["v"]), e["sig"])

    found = {"addrs": [v4]}
    flip = lambda b, i: b[:i] + bytes([b[i] ^ 1]) + b[i + 1 :]
    check("valid", good, found)
    check("without the record that fills it up", entry(n, k_net, day, a, seq, nonce, v=unfilled(n, k_net, day, a, nonce)), found)
    check("996 bytes, the most that is read", entry(n, k_net, day, a, seq, nonce, sizes=[MAX_VALUE]), found)
    assert len(read[-1]["item"]["v"]) // 2 == MAX_VALUE
    check("five minutes ahead", entry(n, k_net, day, a, seq + 300_000_000, nonce), found)
    check("more than five minutes ahead", entry(n, k_net, day, a, seq + 300_000_001, nonce), {"error": "future"})
    check("a day old", good, found, noon + DAY_MS)
    check("key of the next day", entry(n, k_net, day + 1, a, seq, nonce), {"error": "key"})
    check("key of somebody else", entry(other, k_net, day, a, seq, nonce), {"error": "key"})
    check("not blinded", {**good, "k": n.ed, "sig": sign(n.a % L, n.prefix, signable(seq, good["v"]))}, {"error": "key"})
    check("another seq than signed", {**good, "seq": seq + 1}, {"error": "signature"})
    check("changed value", {**good, "v": flip(good["v"], 200)}, {"error": "signature"})
    check("changed signature", {**good, "sig": flip(good["sig"], 40)}, {"error": "signature"})
    check("not DNS", entry(n, k_net, day, a, seq, nonce, v=b"Hello World!"), {"error": "dns"})
    check("name of pkarr, not of the day", entry(n, k_net, day, a, seq, nonce, name=f"_alligator.{z32(n.ed)}"), {"error": "txt"})
    check("another record", entry(n, k_net, day, a, seq, nonce, name="www"), {"error": "txt"})
    check("another network", entry(n, k_net, day, a, seq, nonce, key=blake(K_NET["interop"], b"pkarr", n.peer)), {"error": "decrypt"})
    check("not base32", entry(n, k_net, day, a, seq, nonce, text="0189"), {"error": "decrypt"})
    check("ticket of another peer", entry(n, k_net, day, a, seq, nonce, peer=other.peer), {"error": "ticket"})
    check("broken address", entry(n, k_net, day, [b"\xff"], seq, nonce), {"error": "ticket"})
    return created, read


def unfilled(n, k_net, day, addrs, nonce):
    m_key = n.keys(k_net, day)[3]
    text = b32(nonce + seal(blake(k_net, b"pkarr", n.peer), nonce, cbor([n.peer, addrs])))
    return struct.pack(">6H", 0, 0x8400, 0, 1, 0, 0) + record(f"_alligator.{z32(m_key)}", strings(text.encode()))


def paddings():
    """Lengths of the text in the record and what the packet has then."""
    name = "_alligator." + z32(bytes(32))
    out = []
    for n in (0, 1, 254, 255, 256, 408, 409, 410, 411, 412, 509, 510, 511, 600, 764, 765, 766, 888, 889, 890, 891, 892, 893, 900):
        p = packet(name, b"a" * n)
        out.append([n, len(p) if p else None])
    return out


# --- mainline.cache ------------------------------------------------------------------------------------

def caches():
    c = [(some(20), bytes([203, 0, 113, i]), 6881 + i, 20_811 * DAY_MS + i) for i in (1, 2)]
    # an unsigned integer of 8 bytes as in CBOR; port and seen
    u = lambda n: bytes([n]) if n < 24 else bytes([0x18, n]) if n < 256 else b"\x19" + struct.pack(">H", n) if n < 65536 else b"\x1a" + struct.pack(">I", n) if n < 2**32 else b"\x1b" + struct.pack(">Q", n)
    one = lambda i, ip, port, seen: b"\x84" + cbor(i) + cbor(ip) + u(port) + u(seen)
    lst = lambda *x: bytes([0x80 | len(x)]) + b"".join(x)
    ok = lst(*(one(*x) for x in c))
    i, ip, port, seen = c[0]
    bad = {
        "not a list": u(5), "three parts": lst(b"\x83" + cbor(i) + cbor(ip) + u(port)), "ID of 32 bytes": lst(one(bytes(32), ip, port, seen)),
        "IPv6": lst(one(i, bytes(16), port, seen)), "port 0": lst(one(i, ip, 0, seen)), "port above 65535": lst(one(i, ip, 65536, seen)), "cut off": ok[:-1], "nothing": b"",
    }
    return {"contacts": [[i.hex(), ".".join(map(str, ip)), port, seen] for i, ip, port, seen in c], "hex": ok.hex(), "invalid": [{"what": k, "hex": v.hex()} for k, v in bad.items()]}


def main(path):
    nodes = nodes_of()
    created, read = entries(nodes)
    out = {
        "comment": [
            "Alligator v2, SPEC section 2.5 (Mainline DHT as client). Generated with vectors/mainline.py.",
            "All bytes as hex, scalars little endian. keys: the blinded key of a day and its target, SHA-1(mKey).",
            "bep44: the first test vector of BEP 44 itself. bencode: s = byte string, i = integer, l = list, d = pairs in their order.",
            "requests: what a node sends. answers: result null = dropped, refused = the question is over without an answer.",
            "created: entries with a given nonce. read: opened at nowMs for the key of `day`; result: the addresses or the first check that fails.",
            "paddings: [length of the text in the TXT record, size of the packet or null = too large]. cache: mainline.cache.",
        ],
        "keys": keys(nodes),
        "bep44": bep44(),
        "bencode": bencode(),
        "requests": requests(),
        "answers": answers(),
        "created": created,
        "read": read,
        "paddings": paddings(),
        "cache": caches(),
    }
    with open(path, "w", encoding="utf8", newline="\n") as f:
        json.dump(out, f, indent=1, ensure_ascii=False)
        f.write("\n")
    print({k: len(v) for k, v in out.items() if k != "comment"})


if __name__ == "__main__":
    main(sys.argv[1])
