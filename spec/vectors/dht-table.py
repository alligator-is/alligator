"""Independent model of the routing table and the store of the DHT (SPEC 2.2, PLANUNG 69: DH9,
DH11, DH12, DH16, DX1, DX4), separate from Go, TS and Rust. Generates vectors/dht-table.json:
python vectors/dht-table.py vectors/dht-table.json"""
import ipaddress, json, random, sys

K, SPARE, MISSES = 20, 4, 3
MAX_STORED, MAX_PER_IP, MAX_CLOSER = 10_000, 256, 7
SEQ_AHEAD, EXP_AHEAD = 5 * 60_000, 26 * 3_600_000
T0 = 1_800_000_000_000
MIN = 60_000
HOUR = 3_600_000


# --- addresses ---------------------------------------------------------------

def canon(ip):
    a = ipaddress.ip_address(ip)
    return a.ipv4_mapped if a.version == 6 and a.ipv4_mapped else a


NETS = {
    "bad": ["0.0.0.0/8", "224.0.0.0/3", "::/128", "ff00::/8"],
    "loopback": ["127.0.0.0/8", "::1/128"],
    "lan": ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "fc00::/7", "fe80::/10"],
}


def scope(a):
    for name, nets in NETS.items():
        for n in map(ipaddress.ip_network, nets):
            if n.version == a.version and a in n:
                return name
    return "public"


def net_of(a, v4, v6):
    return ipaddress.ip_network((a, v4 if a.version == 4 else v6), strict=False)


# --- table: every known node carries its place ("in" or "spare") and the number of its last
# answer; the lists of a bucket follow from sorting by that number --------------

class Table:
    def __init__(self, me, bits, per_subnet, lan, loopback):
        self.me, self.bits, self.per_subnet, self.lan, self.loopback = me, bits, per_subnet, lan, loopback
        self.nodes = {}  # id -> dict(addr, tcp, seen, fails, order, place, moved)
        self.up, self.down = 0, 0

    def bucket(self, i):
        return self.bits - (i ^ self.me).bit_length()

    def of(self, bucket, place):
        rows = [(n["order"], i) for i, n in self.nodes.items() if n["place"] == place and self.bucket(i) == bucket]
        return [i for _, i in sorted(rows)]

    def tick(self):
        self.up += 1
        return self.up

    def front(self):
        self.down -= 1
        return self.down

    def allowed(self, i, bits, addr):
        s = scope(addr[0])
        return bits == self.bits and i != self.me and addr[1] != 0 and (
            s == "public" or (s == "lan" and self.lan) or (s == "loopback" and self.loopback))

    def room(self, i, addr):
        if self.per_subnet == 0 or scope(addr[0]) != "public":
            return True
        same = [j for j, n in self.nodes.items() if j != i and self.bucket(j) == self.bucket(i)
                and net_of(n["addr"][0], 24, 48) == net_of(addr[0], 24, 48)]
        return len(same) < self.per_subnet

    def ask(self, i):
        return (i, self.nodes[i]["addr"], self.nodes[i]["tcp"])

    def candidate(self, i, bits, addr, tcp):
        if not self.allowed(i, bits, addr):
            return None
        n = self.nodes.get(i)
        if n is None:
            b = self.bucket(i)
            if len(self.of(b, "in")) == K and len(self.of(b, "spare")) == SPARE:
                return None
        elif addr == n["addr"] or (n["moved"] and n["moved"][0] == addr):
            return None
        return (i, addr, tcp) if self.room(i, addr) else None

    def pong(self, i, bits, addr, tcp, now):
        if not self.allowed(i, bits, addr):
            return None
        n = self.nodes.get(i)
        if n and n["addr"] == addr:
            n.update(tcp=n["tcp"] if tcp is None else tcp, seen=now, fails=0, order=self.tick(), moved=None)
            return None
        if not self.room(i, addr):
            return None
        if n and n["place"] == "in":
            n["moved"] = (addr, tcp)
            return self.ask(i)
        if n:
            n.update(addr=addr, tcp=n["tcp"] if tcp is None else tcp, seen=now, fails=0, order=self.tick())
            return None
        inside, spare = self.of(self.bucket(i), "in"), self.of(self.bucket(i), "spare")
        if len(inside) == K and len(spare) == SPARE:
            return None
        place = "in" if len(inside) < K else "spare"
        self.nodes[i] = dict(addr=addr, tcp=tcp, seen=now, fails=0, order=self.tick(), place=place, moved=None)
        return self.ask(inside[0]) if place == "spare" else None

    def refill(self, b):
        spare = self.of(b, "spare")
        if not spare:
            return None
        self.nodes[spare[-1]].update(place="in", order=self.front())
        return self.ask(spare[-1])

    def fail(self, i, addr):
        n = self.nodes.get(i)
        if n is None or n["addr"] != addr:
            return None
        if n["place"] == "spare":
            del self.nodes[i]
            return None
        n["fails"] += 1
        b = self.bucket(i)
        if n["fails"] < MISSES:
            return self.ask(i) if n["moved"] or self.of(b, "spare") else None
        del self.nodes[i]
        if n["moved"] and self.room(i, n["moved"][0]):
            addr, tcp = n["moved"]
            self.nodes[i] = dict(addr=addr, tcp=tcp, seen=n["seen"], fails=0, order=self.front(), place="in", moved=None)
            return self.ask(i)
        return self.refill(b)

    def remove(self, i):
        n = self.nodes.pop(i, None)
        return self.refill(self.bucket(i)) if n and n["place"] == "in" else None

    def limited(self, i):
        """The subnet whose members count only per_subnet times; None: this node counts for itself."""
        a = self.nodes[i]["addr"][0]
        return net_of(a, 24, 48) if self.per_subnet and scope(a) == "public" else None

    def nearest(self, target, count):
        """Whoever has per_subnet nearer ones in its own subnet stands behind all who have not."""
        out, late, seen = [], [], []
        for i in sorted((i for i, n in self.nodes.items() if n["place"] == "in"), key=lambda i: i ^ target):
            (late if self.limited(i) and seen.count(self.limited(i)) >= self.per_subnet else out).append(i)
            seen.append(self.limited(i))
        return (out + late)[:count]

    def closer(self, target):
        nets = [self.limited(i) for i, n in self.nodes.items() if n["place"] == "in" and i ^ target < self.me ^ target]
        return nets.count(None) + sum(min(nets.count(x), self.per_subnet) for x in set(nets) - {None})


class Store:
    def __init__(self, most, per_ip):
        self.most, self.per_ip, self.rows = most, per_ip, {}  # target -> (seq, exp, entry, source)

    @staticmethod
    def alive(exp, now):
        return now <= exp <= now + EXP_AHEAD

    @staticmethod
    def source(ip):
        a = canon(ip)
        return a.packed.hex() if a.version == 4 else a.packed[:8].hex()

    def fresh(self, target, now):
        if target in self.rows and not self.alive(self.rows[target][1], now):
            del self.rows[target]
        return self.rows.get(target)

    @staticmethod
    def network(ip):
        a = canon(ip)
        return a.packed.hex() if a.version == 4 else a.packed[:6].hex()

    def loser(self, src):
        """Who gives way in a full store: of the network with the most entries the one that ends first."""
        net = lambda s: s if len(s) == 8 else s[:12]
        count = {}
        for r in self.rows.values():
            count[net(r[3])] = count.get(net(r[3]), 0) + 1
        most = min(count, key=lambda k: (-count[k], k))
        if count[most] < count.get(net(src), 0) + 2:
            return None
        return min((r[1], t) for t, r in self.rows.items() if net(r[3]) == most)[1]

    def put(self, target, seq, exp, entry, ip, valid, closer, now):
        """Result and whether the signature had to be checked."""
        if exp < now:
            return "expired", False
        if seq - now > SEQ_AHEAD or exp - now > EXP_AHEAD:
            return "future", False
        if closer > MAX_CLOSER:
            return "far", False
        have = self.fresh(target, now)
        src = self.source(ip)
        if have:
            if have[2] == entry:
                return "known", False
            if have[0] >= seq:
                return "old", False
            src = have[3]
        elif sum(r[3] == src for r in self.rows.values()) >= self.per_ip:
            return "full", False
        out = None
        if not have and len(self.rows) >= self.most:
            out = self.loser(src)
            if out is None:
                return "full", False
        if not valid:
            return "invalid", True
        if out is not None:
            del self.rows[out]
        self.rows[target] = (seq, exp, entry, src)
        return "ok", True

    def sweep(self, now):
        dead = [t for t, r in self.rows.items() if not self.alive(r[1], now)]
        for t in dead:
            del self.rows[t]
        return len(dead)


# --- cases -------------------------------------------------------------------

class Case:
    """Applies events to the model and notes them with what is expected."""

    def __init__(self, name, me="0000", per_subnet=2, lan=False, loopback=False, most=MAX_STORED, per_ip=MAX_PER_IP):
        self.head = dict(name=name, self=me, perSubnet=per_subnet, lan=lan, loopback=loopback, maxStored=most, maxStoredPerIp=per_ip)
        self.hex = len(me)
        self.t = Table(int(me, 16), len(me) * 4, per_subnet, lan, loopback)
        self.s = Store(most, per_ip)
        self.now, self.steps, self.quiet = T0, [], False
        cases.append(self)

    def node_json(self, r):
        if r is None:
            return None
        i, (ip, port), tcp = r
        return [f"{i:0{self.hex}x}", ip.packed.hex(), port, tcp]

    def table_json(self):
        out = []
        for b in range(self.t.bits):
            lists = [[self.contact_json(i) for i in self.t.of(b, p)] for p in ("in", "spare")]
            if lists[0] or lists[1]:
                out.append([b, *lists])
        return out

    def contact_json(self, i):
        n = self.t.nodes[i]
        moved = None
        if n["moved"]:
            (ip, port), tcp = n["moved"]
            moved = [ip.packed.hex(), port, tcp]
        return [*self.node_json(self.t.ask(i)), n["seen"], n["fails"], moved]

    def store_json(self):
        rows = sorted(self.s.rows.items())
        sources = sorted({r[3] for _, r in rows})
        return dict(entries=[[t, r[0], r[1], r[2]] for t, r in rows],
                    sources=[[s, sum(r[3] == s for _, r in rows)] for s in sources])

    def add(self, step, state):
        if not self.quiet:
            step[state] = getattr(self, state + "_json")()
        self.steps.append(step)
        return self

    def node(self, event, i, ip, port=4001, tcp=None):
        """`i`: hex text; the raw IP goes into the vectors, the canonical one into the model."""
        raw, addr, v = ipaddress.ip_address(ip), (canon(ip), port), int(i, 16)
        if event == "candidate":
            ping = self.t.candidate(v, len(i) * 4, addr, tcp)
        elif event == "pong":
            ping = self.t.pong(v, len(i) * 4, addr, tcp, self.now)
        else:
            ping = self.t.fail(v, addr)
        return self.add(dict(event=event, now=self.now, node=[i, raw.packed.hex(), port, tcp], ping=self.node_json(ping)), "table")

    def candidate(self, *a, **k):
        return self.node("candidate", *a, **k)

    def pong(self, *a, **k):
        return self.node("pong", *a, **k)

    def fail(self, *a, **k):
        return self.node("fail", *a, **k)

    def remove(self, i):
        return self.add(dict(event="remove", id=i, ping=self.node_json(self.t.remove(int(i, 16)))), "table")

    def nearest(self, target, n=8):
        v = int(target, 16)
        ids = [f"{i:0{self.hex}x}" for i in self.t.nearest(v, n)]
        self.steps.append(dict(event="nearest", target=target, n=n, nearest=ids, closer=self.t.closer(v)))
        return self

    def put(self, target, entry, ip="192.0.2.1", seq=0, exp=HOUR, valid=True):
        """`seq` and `exp` relative to the time of the case."""
        seq, exp = self.now + seq, self.now + exp
        result, checked = self.s.put(target, seq, exp, entry, ip, valid, self.t.closer(int(target, 16)), self.now)
        return self.add(dict(event="store", now=self.now, target=target, seq=seq, exp=exp, entry=entry,
                             ip=ipaddress.ip_address(ip).packed.hex(), valid=valid, result=result, checked=checked), "store")

    def read(self, target):
        have = self.s.fresh(target, self.now)
        return self.add(dict(event="read", now=self.now, target=target, entry=have and have[2]), "store")

    def sweep(self):
        return self.add(dict(event="sweep", now=self.now, dropped=self.s.sweep(self.now)), "store")

    def wait(self, ms):
        self.now += ms
        return self

    def fill(self, n=K, first=0, bucket=0):
        """n contacts in one bucket, each from its own /24, one second apart; state only at the end."""
        for x in range(first, first + n):
            self.quiet = x != first + n - 1
            self.wait(1000).pong(*member(x, bucket))
        self.quiet = False
        return self


def member(x, bucket=0):
    """ID and address number x of a bucket next to the own ID 0000."""
    return f"{(0x8000 >> bucket) + x:04x}", f"100.{bucket}.{x}.1"


cases = []

# table: taking up
Case("a candidate is only asked, the answer takes it up").candidate("8001", "192.0.2.1", tcp=4001).wait(20) \
    .pong("8001", "192.0.2.1", tcp=4001).candidate("8001", "192.0.2.1").wait(5000).pong("8001", "192.0.2.1")
Case("an answer to a search takes a node up without being a candidate before").pong("4001", "192.0.2.1")
Case("own ID, wrong length, port 0").candidate("0000", "192.0.2.1").pong("0000", "192.0.2.1").fail("0000", "192.0.2.1") \
    .remove("0000").candidate("80", "192.0.2.1").pong("800100", "192.0.2.1").candidate("8001", "192.0.2.1", port=0) \
    .pong("8001", "192.0.2.1", port=0).candidate("8001", "192.0.2.1", port=65535)
c = Case("only public addresses by default")
for x, ip in enumerate(["0.0.0.0", "0.1.2.3", "224.0.0.1", "255.255.255.255", "::", "ff02::1", "127.0.0.1", "::1", "10.0.0.1",
                        "172.31.0.1", "192.168.1.1", "169.254.0.1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "::ffff:127.0.0.1"]):
    c.candidate(f"80{x:02x}", ip).pong(f"80{x:02x}", ip)
c.candidate("8101", "172.32.0.1").candidate("8102", "2001:db8::1").candidate("8103", "::ffff:192.0.2.1")
Case("private addresses with lan, without a limit per subnet", lan=True).pong("8001", "10.0.0.1").pong("8002", "10.0.0.2") \
    .pong("8003", "10.0.0.3").pong("8004", "fd00::1").pong("8005", "fd00::2").pong("8006", "fd00::3").pong("8007", "127.0.0.1") \
    .pong("8008", "192.0.2.1")
Case("loopback only with loopback, several ports of one IP", loopback=True).pong("8001", "127.0.0.1", port=4001) \
    .pong("8002", "127.0.0.1", port=4002).pong("8003", "127.0.0.1", port=4003).pong("8004", "::1").pong("8005", "10.0.0.1")
Case("first and last bucket").pong("ffff", "192.0.2.1").pong("0001", "192.0.2.2").pong("0002", "198.51.100.1").pong("0003", "203.0.113.1")

# table: subnets
Case("at most two per /24 and bucket").pong("8001", "192.0.2.1").pong("8002", "192.0.2.2").candidate("8003", "192.0.2.3") \
    .pong("8003", "192.0.2.3").candidate("8003", "192.0.3.3").pong("8003", "192.0.3.3").pong("4001", "192.0.2.4") \
    .remove("8001").candidate("8004", "192.0.2.5")
Case("at most two per /48 and bucket").pong("8001", "2001:db8:1:1::1").pong("8002", "2001:db8:1:2::1") \
    .candidate("8003", "2001:db8:1:3::1").pong("8003", "2001:db8:1:3::1").pong("8003", "2001:db8:2:1::1")
Case("IPv4 in IPv6 counts as IPv4").pong("8001", "::ffff:192.0.2.1").candidate("8001", "192.0.2.1").pong("8002", "192.0.2.2") \
    .pong("8003", "::ffff:192.0.2.3").wait(10).pong("8001", "192.0.2.1").fail("8001", "::ffff:192.0.2.1")
Case("perSubnet 0: no limit", per_subnet=0).pong("8001", "192.0.2.1").pong("8002", "192.0.2.2").pong("8003", "192.0.2.3")
Case("perSubnet 1", per_subnet=1).pong("8001", "192.0.2.1").pong("8002", "192.0.2.2").pong("8002", "192.0.3.1")

# table: unanswered requests
Case("three unanswered requests in a row").pong("8001", "192.0.2.1").pong("8002", "192.0.3.1").fail("8001", "192.0.2.1") \
    .fail("8001", "192.0.2.1").wait(1000).pong("8001", "192.0.2.1").fail("8001", "192.0.2.1").fail("8001", "192.0.2.1") \
    .fail("8001", "192.0.2.1").fail("8001", "192.0.2.1")
Case("unanswered requests to another address or an unknown node do not count").pong("8001", "192.0.2.1") \
    .fail("8001", "192.0.2.9").fail("8001", "192.0.2.1", port=4002).fail("8002", "192.0.2.1")

# table: full buckets
Case("full bucket: the one longest silent is asked and stays").fill().candidate(*member(20)).wait(20).pong(*member(20)) \
    .wait(20).pong(*member(0)).pong(*member(21)).pong(*member(1))
Case("full bucket: after three unanswered requests the replacement moves up").fill().pong(*member(20)).fail(*member(0)) \
    .fail(*member(0)).fail(*member(0)).wait(20).pong(*member(20))
Case("a dead replacement makes way for the next one").fill().fill(2, first=20).fail(*member(0)).fail(*member(0)).fail(*member(0)) \
    .fail(*member(21)).fail(*member(21)).fail(*member(21)).fail(*member(20)).fail(*member(20)).fail(*member(20))
Case("full list of replacements: nobody new is asked or taken up").fill().fill(4, first=20).candidate(*member(24)) \
    .pong(*member(24)).wait(1000).pong(*member(21)).fail(*member(22)).candidate(*member(24)).pong(*member(24))
Case("replacements count for the subnet").fill(first=1).pong("8100", "192.0.2.1").pong("8101", "192.0.2.2") \
    .candidate("8102", "192.0.2.3").pong("8102", "192.0.2.3").pong("8103", "100.0.1.7").candidate("8104", "100.0.1.8")
Case("a replacement that does not answer drops out at once").fill().fill(1, first=20).fail(member(20)[0], "192.0.2.1") \
    .fail(*member(20))
Case("another bucket is not affected").fill().pong(*member(1, 1)).candidate(*member(2, 1))
Case("removing").fill().fill(2, first=20).remove("8005").remove(member(20)[0]).remove("8006").remove("8006").remove("4001")

# table: the same node under a new address
Case("new address: the old one still answers and stays").pong("8001", "192.0.2.1", tcp=4001).candidate("8001", "198.51.100.1") \
    .wait(20).pong("8001", "198.51.100.1", tcp=4002).candidate("8001", "198.51.100.1").candidate("8001", "198.51.100.1", port=4005) \
    .wait(20).pong("8001", "192.0.2.1")
Case("new address: the old one no longer answers").pong("8001", "192.0.2.1", tcp=4001).pong("8002", "203.0.113.1") \
    .wait(20).pong("8001", "2001:db8::1", tcp=4002).fail("8001", "2001:db8::1").fail("8001", "192.0.2.1").fail("8001", "192.0.2.1") \
    .fail("8001", "192.0.2.1").wait(20).pong("8001", "2001:db8::1")
Case("new port only").pong("8001", "192.0.2.1").pong("8002", "192.0.2.2").candidate("8001", "192.0.2.1", port=5000) \
    .pong("8001", "192.0.2.1", port=5000)
Case("new address in a full subnet").pong("8001", "192.0.2.1").pong("8002", "192.0.2.2").pong("8003", "198.51.100.1") \
    .candidate("8003", "192.0.2.3").pong("8003", "192.0.2.3")
Case("new address: its subnet has filled up meanwhile").pong("8003", "198.51.100.1").pong("8003", "192.0.2.3") \
    .pong("8001", "192.0.2.1").pong("8002", "192.0.2.2").fail("8003", "198.51.100.1").fail("8003", "198.51.100.1") \
    .fail("8003", "198.51.100.1")
Case("new address goes before a replacement").fill().fill(1, first=20).pong(member(3)[0], "192.0.2.1").fail(*member(3)) \
    .fail(*member(3)).fail(*member(3))
Case("replacement with a new address").fill().fill(2, first=20).candidate(member(20)[0], "192.0.2.1") \
    .pong(member(20)[0], "192.0.2.1", tcp=4001)
Case("a TCP port that is not known keeps the old one").pong("8001", "192.0.2.1", tcp=4001).pong("8001", "192.0.2.1") \
    .pong("8001", "192.0.2.1", tcp=4002)

# table: clock and distance
Case("clock jumps back: the order stays that of the answers").fill(3).wait(-HOUR).pong(*member(0)).wait(-HOUR).pong(*member(3)) \
    .fail(*member(1)).wait(5 * HOUR).pong(*member(1))
Case("nearest contacts").nearest("8001").fill(5).fill(3, bucket=1).fill(2, bucket=9).nearest("8003").nearest("8003", 3) \
    .nearest("0000", 100).nearest("ffff", 1).nearest("0040", 0).nearest("4001", 4)
Case("replacements are not among the nearest").fill().fill(2, first=20).nearest("8014", 3).nearest("8000", 100)

# near ones of one subnet in several buckets: the target 5555 differs from 0000 in the buckets 1, 3, 5 …
def crowd(c, ip):
    c.pong("8001", "100.0.1.1").pong("8002", "100.0.2.1")
    for x, i in enumerate(["4001", "4002", "1001", "1002", "0401", "0402", "0101", "0102", "0041", "0042"]):
        c.pong(i, ip(x))
    return c.nearest("5555", 5).nearest("5555", 20).nearest("0000", 8).put("5555", "e1")


crowd(Case("ten nearer ones of one /24 count twice"), lambda x: f"192.0.2.{x + 1}")
crowd(Case("ten nearer ones of one /48 count twice"), lambda x: f"2001:db8:1:{x}::1")
crowd(Case("ten nearer ones of three /24 count six times"), lambda x: f"192.0.{x % 3}.{x + 1}")
crowd(Case("ten nearer ones of four /24 count eight times"), lambda x: f"192.0.{x % 4}.{x + 1}")
crowd(Case("ten nearer ones of one /24, perSubnet 1", per_subnet=1), lambda x: f"192.0.2.{x + 1}")
crowd(Case("ten nearer ones of one /24, perSubnet 0", per_subnet=0), lambda x: f"192.0.2.{x + 1}")
crowd(Case("ten nearer ones with private addresses", lan=True), lambda x: f"10.0.0.{x + 1}")

wide = random.Random(4)
for bits, what in ((160, "160 bits (Mainline)"), (256, "256 bits (own DHT)")):
    me = wide.getrandbits(bits)
    c = Case(f"IDs of {what}", me=f"{me:0{bits // 4}x}")
    for x in range(12):
        near = me ^ (1 << (bits - 1 - x * 7)) ^ wide.getrandbits(bits - 1 - x * 7)
        c.quiet = x != 11
        c.pong(f"{near:0{bits // 4}x}", f"100.1.{x}.1")
    c.quiet = False
    c.pong(f"{me ^ 1:0{bits // 4}x}", "192.0.2.1")
    for _ in range(3):
        c.nearest(f"{wide.getrandbits(bits):0{bits // 4}x}", 4)
    c.nearest(f"{me:0{bits // 4}x}", 5)

# store
Case("store: results by seq").put("aa01", "e1").put("aa01", "e1").put("aa01", "e2").put("aa01", "e2", seq=-1).put("aa01", "e3", seq=1) \
    .put("aa01", "e1").read("aa01").read("aa02")
Case("store: signature last").put("aa01", "e1", valid=False).put("aa01", "e1").put("aa01", "e2", seq=1, valid=False) \
    .put("aa01", "e1", valid=False).put("aa01", "e0", seq=-1, valid=False).put("aa02", "e1", exp=-1, valid=False)
Case("store: limits of the times").put("aa01", "e1", exp=0).put("aa02", "e1", exp=-1).put("aa03", "e1", seq=SEQ_AHEAD) \
    .put("aa04", "e1", seq=SEQ_AHEAD + 1).put("aa05", "e1", exp=EXP_AHEAD).put("aa06", "e1", exp=EXP_AHEAD + 1) \
    .put("aa07", "e1", seq=-48 * HOUR)
Case("store: expired when read and in the sweep").put("aa01", "e1", exp=1000).put("aa02", "e1", exp=1000).put("aa03", "e1", exp=2000) \
    .wait(1000).read("aa01").sweep().wait(1).read("aa01").sweep().sweep().wait(MIN).sweep()
Case("store: an expired entry does not block a lower seq", per_ip=1).put("aa01", "e2", exp=1000).wait(1001) \
    .put("aa01", "e1", ip="192.0.2.2", seq=-2000)
c = Case("store: only near nodes")
c.fill(7).put("8001", "e1").fill(1, first=7).put("8001", "e1").put("8001", "e2", seq=1).put("0001", "e1").read("8001")
Case("store: full in total", most=3).put("aa01", "e1", ip="192.0.2.1").put("aa02", "e1", ip="192.0.2.2", exp=1000) \
    .put("aa03", "e1", ip="192.0.2.3").put("aa04", "e1", ip="192.0.2.4").put("aa01", "e2", ip="192.0.2.4", seq=1) \
    .wait(1001).put("aa04", "e1", ip="192.0.2.4").read("aa02").put("aa04", "e1", ip="192.0.2.4")
Case("store: full, the network with the most entries gives way", most=6).put("aa01", "e1", exp=9000).put("aa02", "e1", exp=5000).put("aa03", "e1", exp=5000) \
    .put("aa04", "e1", exp=8000).put("aa05", "e1", exp=9000).put("aa06", "e1", ip="192.0.2.9", exp=1000) \
    .put("aa07", "e1", exp=9000).put("aa08", "e1", ip="192.0.2.2", valid=False).put("aa08", "e1", ip="192.0.2.2").put("aa09", "e1", ip="192.0.2.3") \
    .put("aa0a", "e1", ip="192.0.2.4").put("aa0b", "e1", ip="192.0.2.5").put("aa08", "e2", ip="192.0.2.5", seq=1)
c = Case("store: full, a network of IPv6 is the /48", most=5)
for i in range(4):
    c.put(f"aa0{i}", "e1", ip=f"2001:db8:0:{i}::1", exp=5000 + i)
c.put("aa08", "e1", ip="192.0.2.1", exp=100).put("aa09", "e1", ip="2001:db8:0:9::1").put("aa0a", "e1", ip="2001:db8:1::1").put("aa0b", "e1", ip="192.0.2.1").put("aa0c", "e1", ip="192.0.2.1")
Case("store: full, two networks with the same number", most=6).put("aa01", "e1", ip="192.0.2.7").put("aa02", "e1", ip="192.0.2.7").put("aa03", "e1", ip="192.0.2.7") \
    .put("aa04", "e1", ip="192.0.2.5").put("aa05", "e1", ip="192.0.2.5").put("aa06", "e1", ip="192.0.2.5").put("aa07", "e1", ip="192.0.2.1").put("aa08", "e1", ip="192.0.2.1").put("aa09", "e1", ip="192.0.2.1")
Case("store: full per source", per_ip=2).put("aa01", "e1").put("aa02", "e1").put("aa03", "e1").put("aa03", "e1", ip="::ffff:192.0.2.1") \
    .put("aa03", "e1", ip="192.0.2.2").put("aa02", "e2", seq=1).put("aa03", "e2", seq=1)
Case("store: IPv6 counts per /64", per_ip=2).put("aa01", "e1", ip="2001:db8::1").put("aa02", "e1", ip="2001:db8::ffff:0:0:1") \
    .put("aa03", "e1", ip="2001:db8::2").put("aa03", "e1", ip="2001:db8:0:1::2")
Case("store: an update counts for the first source", per_ip=1).put("aa01", "e1", ip="192.0.2.1").put("aa02", "e1", ip="192.0.2.2") \
    .put("aa01", "e2", ip="192.0.2.2", seq=1).put("aa03", "e1", ip="192.0.2.1").put("aa03", "e1", ip="192.0.2.3") \
    .wait(HOUR + 1).read("aa01").put("aa04", "e1", ip="192.0.2.1")
Case("store: clock jumps back").put("aa01", "e1", exp=EXP_AHEAD).put("aa02", "e1", exp=HOUR).wait(-HOUR).read("aa02").put("aa02", "e1") \
    .read("aa01").put("aa03", "e1").wait(-26 * HOUR).sweep()

# random walks: few IDs and subnets, so that all rules meet
for seed, what in ((1, "public IPv4"), (2, "mixed addresses")):
    rnd = random.Random(seed)
    c = Case(f"random walk, {what}", lan=seed == 2, me="0000")
    ids = [f"{0x8000 + x:04x}" for x in range(40)] + [f"{0x4000 + x:04x}" for x in range(6)]
    pool = [f"100.0.{x}.{y}" for x in range(24) for y in (1, 2)]
    if seed == 2:
        pool = pool[:24] + [f"10.0.0.{y}" for y in range(1, 9)] + [f"2001:db8:{x}::{y}" for x in range(8) for y in (1, 2)] + \
            [f"::ffff:100.0.{x}.1" for x in range(6)]
    for step in range(500):
        c.quiet = step % 50 != 49
        c.wait(rnd.choice([1, 50, 1000, 1000, -500]))
        kind = rnd.random()
        known = sorted(c.t.nodes)
        if kind < 0.45 and known:  # someone in the table answers or not, often the oldest one
            i = rnd.choice(known)
            inside = c.t.of(0, "in")
            if inside and rnd.random() < 0.5:
                i = inside[0]
            ip, port = c.t.nodes[i]["addr"]
            (c.fail if rnd.random() < 0.6 else c.pong)(f"{i:04x}", str(ip), port=port)
        elif kind < 0.47 and known:
            c.remove(f"{rnd.choice(known):04x}")
        elif kind < 0.5:
            c.nearest(f"{rnd.getrandbits(16):04x}", 8)
        else:
            (c.candidate if rnd.random() < 0.3 else c.pong)(rnd.choice(ids), rnd.choice(pool), port=rnd.choice([4001, 4001, 4002]))

rnd = random.Random(3)
c = Case("random walk, store", most=12, per_ip=4).fill(7)
for step in range(300):
    c.quiet = step % 50 != 49
    c.wait(rnd.choice([1, 1000, 60_000, -30_000]))
    kind, target = rnd.random(), rnd.choice(["0", "8"]) + f"{rnd.randrange(16):03x}"
    if kind < 0.75:
        c.put(target, f"e{rnd.randrange(4)}", ip=rnd.choice(["192.0.2.1", "192.0.2.2", "::ffff:192.0.2.1", "2001:db8::1", "2001:db8::2"]),
              seq=rnd.choice([-5000, 0, 0, 0, 1000, SEQ_AHEAD + 1]), exp=rnd.choice([-1, 5000, 90_000, HOUR, EXP_AHEAD, EXP_AHEAD + 1]),
              valid=rnd.random() < 0.9)
    elif kind < 0.95:
        c.read(target)
    else:
        c.sweep()

rnd = random.Random(4)
c = Case("random walk, full store", most=20, per_ip=8)
for step in range(300):
    c.quiet = step % 50 != 49
    c.wait(rnd.choice([1, 1000, 10_000]))
    ip = rnd.choice(["192.0.2.1", "192.0.2.1", f"192.0.2.{rnd.randrange(2, 9)}", f"2001:db8:{rnd.randrange(3)}:{rnd.randrange(3)}::1"])
    c.put(f"8{rnd.randrange(256):03x}", "e1", ip=ip, exp=rnd.choice([60_000, 90_000, HOUR]), valid=rnd.random() < 0.9)


COMMENT = [
    "Alligator v2, routing table and store of the DHT (SPEC 2.2; PLANUNG 69: DH9, DH11, DH12, DH16, DX1, DX4). The expectations come from an independent model (dht-table.py) outside the three implementations.",
    "Each case starts with an empty table for the node ID self (hex; its length is the length of all IDs) and an empty store with the limits maxStored and maxStoredPerIp. All IDs, targets, IPs and entries are hex, all times Unix time in ms.",
    "A node is [id, ip, port, tcpPort or null]; its peer ID is left out, the table knows nodes only by their ID.",
    "candidate: a node is named as server in a request or an answer. pong: it has answered an own request with a valid signature. fail: it has not answered in time. remove: the node is deleted. After each of them, ping is the node to ask next, or null.",
    "nearest: the up to n contacts closest to target, closest first, but of one public /24 or /48 all beyond perSubnet only after all others; closer: how many contacts are closer to target than self, of one such subnet at most perSubnet (0: no limit for both).",
    "store: closer comes from the table; in a full store the network (IPv4 address or IPv6 /48) with the most entries gives way, with the one of them that ends first, if it has at least two more than that of ip; valid is what the check of the signature would say, checked whether it had to be asked. read: the entry or null. sweep: dropped entries.",
    "table after the step (missing in the long fillings and random walks): [bucket, contacts, replacements] for every bucket that is not empty, both lists in the order of the last answer, oldest first; each contact is [id, ip, port, tcpPort, lastSeen, fails, moved], moved = [ip, port, tcpPort] or null.",
    "store after the step: entries as [target, seq, exp, entry] by target, sources as [key, number] by key (IPv4 address or IPv6 /64).",
]
limits = dict(bucketSize=K, replacements=SPARE, maxFails=MISSES, perSubnet=2, maxStored=MAX_STORED, maxStoredPerIp=MAX_PER_IP,
              maxCloser=MAX_CLOSER, maxSeqAheadMs=SEQ_AHEAD, maxExpAheadMs=EXP_AHEAD)


def line(v):
    return json.dumps(v, ensure_ascii=False, separators=(",", ":"))


with open(sys.argv[1], "w", encoding="utf-8", newline="\n") as f:
    f.write('{\n "comment": ' + json.dumps(COMMENT, ensure_ascii=False, indent=2).replace("\n]", "\n ]"))
    f.write(',\n "limits": ' + line(limits) + ',\n "cases": [\n')
    f.write(",\n".join('  {"case": ' + line(c.head) + ', "steps": [\n' + ",\n".join("   " + line(s) for s in c.steps) + "\n  ]}" for c in cases))
    f.write("\n ]\n}\n")
print(len(cases), "cases,", sum(len(c.steps) for c in cases), "steps")
