"""Independent model of what a node of the DHT accepts (SPEC 2.3, PLANUNG 69: DH5, DH16), separate
from Go, TS and Rust. Generates vectors/dht-guard.json:
python vectors/dht-guard.py vectors/dht-guard.json"""
import ipaddress, json, random, sys

WINDOW_S, NONCES, PER_NET, REQUESTS, STORES, PINGS = 60, 100_000, 100, 50, 30, 20
T0 = 1_800_000_000  # Unix time in s at clock 0


def source(ip):
    a = ipaddress.ip_address(ip)
    if a.version == 6 and a.ipv4_mapped:
        a = a.ipv4_mapped
    return str(a) if a.version == 4 else str(ipaddress.ip_network((a, 64), strict=False))


def network(ip):
    s = source(ip)
    return s if ":" not in s else str(ipaddress.ip_network(s).supernet(new_prefix=48))


# The model keeps plain lists of everything that was accepted and counts anew each time.
class Case:
    def __init__(self, what, requests=REQUESTS, stores=STORES, nonces=NONCES, pings=PINGS, per_net=PER_NET):
        self.head = dict(what=what, requestsPerIp=requests, storesPerIp=stores, nonces=nonces, noncesPerNet=per_net, pings=pings)
        self.max = dict(request=(requests, 1000), store=(stores, 60_000), ping=(pings, 1000))
        self.used = dict(request=[], store=[], ping=[])  # (key) of the running window
        self.start = dict(request=0, store=0, ping=0)
        self.accepted = []  # (t, nonce, network)
        self.clock, self.shift, self.steps = 1_000_000, 0, []
        cases.append(self)

    def wait(self, ms):
        self.clock += ms
        return self

    def set_clock(self, s):
        "the system clock is set by s seconds, the other clock does not notice"
        self.shift += s
        return self

    def now(self):
        return T0 + self.clock // 1000 + self.shift

    def count(self, kind, key):
        most, length = self.max[kind]
        if self.clock - self.start[kind] >= length:
            self.start[kind], self.used[kind] = self.clock, []
        if self.used[kind].count(key) >= most:
            return False
        self.used[kind].append(key)
        return True

    def request(self, nonce, ip="192.0.2.1", dt=0):
        now, t = self.now(), self.now() + dt
        if not now - WINDOW_S <= t <= now + WINDOW_S:
            want = "time"
        else:
            self.accepted = [a for a in self.accepted if a[0] + WINDOW_S >= now]
            mine = sum(a[2] == network(ip) for a in self.accepted)
            room = self.head["nonces"] - len(self.accepted)
            if any(a[:2] == (t, nonce) for a in self.accepted):
                want = "replay"
            elif not self.count("request", source(ip)):
                want = "rate"
            elif room <= 0 or (room <= self.head["nonces"] / 2 and mine >= self.head["noncesPerNet"]):
                want = "full"
            else:
                self.accepted.append((t, nonce, network(ip)))
                want = "ok"
        self.steps.append(dict(event="request", ip=ip, nonce=nonce, t=t, now=now, clock=self.clock, want=want, remembered=len(self.accepted)))
        return self

    def store(self, ip="192.0.2.1"):
        self.steps.append(dict(event="store", ip=ip, clock=self.clock, want=self.count("store", source(ip))))
        return self

    def ping(self):
        self.steps.append(dict(event="ping", clock=self.clock, want=self.count("ping", "")))
        return self


cases = []

c = Case("time window: 60 s in both directions")
for dt in (0, 60, 61, -60, -61, 3600, -3600):
    c.request(f"n{dt}", dt=dt)

c = Case("the same packet again: dropped as long as its time is in the window")
c.request("a").request("a").wait(1000).request("a", dt=-1)
c.request("b", dt=60).wait(60_000).request("b", dt=0).wait(60_000).request("b", dt=-60).wait(1000).request("b", dt=-61)
c.request("a", dt=0)  # another request with the same nonce: t differs

c = Case("requests per IP and second, IPv6 per /64, ::ffff: as IPv4", requests=2)
for i, ip in enumerate(["192.0.2.1", "::ffff:192.0.2.1", "192.0.2.1", "192.0.2.2", "2001:db8::1", "2001:db8::2:0:0:1", "2001:db8::3", "2001:db8:0:1::1"]):
    c.request(f"r{i}", ip=ip)
c.wait(999).request("s1").wait(1).request("s2").request("s3").request("s4")

c = Case("what the limit per IP drops takes no room and may come again", requests=1, nonces=3)
c.request("a").request("b").request("b").wait(1000).request("b")

c = Case("no room for more nonces", nonces=3)
c.request("a").request("b").request("c").request("d").request("a").wait(61_000).request("d").request("a", dt=-61)

c = Case("half full: from then on a network has its share, the others go on", nonces=10, per_net=3)
for i in range(8):
    c.request(f"a{i}")
c.request("b0", ip="192.0.2.2").request("b1", ip="192.0.2.2").request("b2", ip="::ffff:192.0.2.2").request("b3", ip="192.0.2.2").request("c0", ip="192.0.2.3").request("c1", ip="192.0.2.3").request("d", ip="192.0.2.4")
c.wait(60_000).request("a8").wait(1000).request("a8").request("a9")

c = Case("a network of IPv6 is the /48", nonces=8, per_net=2)
for i in range(6):
    c.request(f"a{i}", ip=f"2001:db8:0:{i}::1")
c.request("b0", ip="2001:db8:1::1").request("b1", ip="2001:db8:1:1::1").request("b2", ip="2001:db8:1:2::1").request("e", ip="192.0.2.1")

c = Case("an odd limit", nonces=5, per_net=1)
for i in range(4):
    c.request(f"a{i}")
c.request("b", ip="192.0.2.2").request("c", ip="192.0.2.3").request("d", ip="192.0.2.4")

c = Case("repetitions and wrong times do not count for the limit per IP", requests=2)
c.request("a").request("a").request("x", dt=99).request("a").request("b").request("c")

c = Case("the system clock is set back and forth", requests=1000)
c.request("a").set_clock(-3600).request("b").request("a", dt=3600).set_clock(3600).request("b", dt=-3600).request("a").set_clock(3600).request("c").set_clock(-3600).request("d")

c = Case("store per IP and minute", stores=2)
c.store().store().store().store("192.0.2.2").store("2001:db8::1").store("2001:db8::9").store("2001:db8::a")
c.wait(59_999).store().wait(1).store()

c = Case("own ping per second", pings=3)
for _ in range(5):
    c.ping()
c.wait(500).ping().wait(500).ping()

rnd = random.Random(5)
c = Case("random walk", requests=4, stores=3, nonces=40, pings=2)
for step in range(400):
    c.wait(rnd.choice([0, 0, 0, 10, 300, 1000, 7000, 40_000]))
    if rnd.random() < 0.03:
        c.set_clock(rnd.choice([-90, -20, 20, 90]))
    kind = rnd.random()
    ip = rnd.choice(["192.0.2.1", "::ffff:192.0.2.1", "192.0.2.2", "2001:db8::1", "2001:db8::2", "2001:db8:0:1::1"])
    if kind < 0.8:
        c.request(f"n{rnd.randrange(12)}", ip=ip, dt=rnd.choice([0, 0, 0, 0, -1, -30, -60, -61, 30, 60, 61]))
    elif kind < 0.9:
        c.store(ip)
    else:
        c.ping()

rnd = random.Random(6)
c = Case("random walk, few places", requests=1000, nonces=60, per_net=6)
for step in range(400):
    c.wait(rnd.choice([0, 100, 1000, 3000]))
    ip = rnd.choice(["192.0.2.1"] * 5 + [f"192.0.2.{rnd.randrange(2, 20)}", f"2001:db8:{rnd.randrange(4)}:{rnd.randrange(9)}::1"])
    c.request(f"n{step}", ip=ip, dt=rnd.choice([0, 0, -30, 30]))

COMMENT = [
    "Alligator v2, what a node of the DHT accepts (SPEC 2.3; PLANUNG 69: DH5, DH16). The expectations come from an independent model (dht-guard.py) outside the three implementations.",
    "Each case starts with an empty memory and its own limits. ip is the source of the packet; now is the Unix time in s, clock another clock in ms that is never set back.",
    "request: a request that was decrypted and read, with the nonce of its packet and its time t. want: ok, time (outside the window), replay (this packet was here), rate (too many from this IP) or full (no room for the nonce: nonces are kept, or half of them and noncesPerNet from this network, the IPv4 address or IPv6 /48); remembered: how many nonces are kept afterwards (after time: as before).",
    "store: may this IP store one more entry in this minute? ping: may the node send one more ping in this second?",
]
limits = dict(timeWindowS=WINDOW_S, requestsPerIp=REQUESTS, storesPerIp=STORES, nonces=NONCES, noncesPerNet=PER_NET, pings=PINGS)


def line(v):
    return json.dumps(v, ensure_ascii=False, separators=(",", ":"))


with open(sys.argv[1], "w", encoding="utf-8", newline="\n") as f:
    f.write('{\n "comment": ' + json.dumps(COMMENT, ensure_ascii=False, indent=2).replace("\n]", "\n ]"))
    f.write(',\n "limits": ' + line(limits) + ',\n "cases": [\n')
    f.write(",\n".join('  {"case": ' + line(c.head) + ', "steps": [\n' + ",\n".join("   " + line(s) for s in c.steps) + "\n  ]}" for c in cases))
    f.write("\n ]\n}\n")
print(len(cases), "cases,", sum(len(c.steps) for c in cases), "steps")
