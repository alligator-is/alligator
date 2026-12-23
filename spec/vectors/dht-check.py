#!/usr/bin/env python3
"""Test vectors for the checks with node.dht.join (SPEC 2.3, PLANUNG 69: DH14, DH16), separate from
the implementations.

    python spec/vectors/dht-check.py spec/vectors/dht-check.json

Here one table holds every contact that was ever wanted, with its state; what the implementations
keep as lists follows from it. Contacts and sources are plain text.
"""
import json
import random
import sys

ATONCE, UNASKED, WAITING = 4, 3, 64
MIN, HOUR = 60_000, 3_600_000

rnd = random.Random(145)


class Model:
    def __init__(self):
        self.n = 0
        self.rows = {}  # key -> source, urgent, order, state
        self.fail = {}  # key -> times of its failed checks, since the last good one
        self.src = {}  # source -> times of its failed checks, since the last good one

    def having(self, state):
        return sorted((k for k, r in self.rows.items() if r["state"] == state), key=lambda k: self.rows[k]["order"])

    def paused(self, key, clock):
        t = self.fail.get(key, [])
        return bool(t) and clock < t[-1] + min(HOUR, MIN << (len(t) - 1))

    def want(self, key, source, urgent, clock):
        if key in self.rows:
            self.rows[key]["urgent"] = self.rows[key]["urgent"] or urgent
            return {"wanted": True}
        if self.paused(key, clock):
            return {"wanted": False}
        self.n += 1
        self.rows[key] = {"source": source, "urgent": urgent, "order": self.n, "state": "waiting"}
        waiting = self.having("waiting")
        if len(waiting) <= WAITING:
            return {"wanted": True}
        low = [k for k in waiting if not self.rows[k]["urgent"]] or waiting
        size = lambda k: sum(self.rows[j]["source"] == self.rows[k]["source"] for j in low)
        gone = max(low, key=lambda k: (size(k), self.rows[k]["order"]))
        del self.rows[gone]
        return {"wanted": False} if gone == key else {"wanted": True, "dropped": gone}

    def strikes(self, source, clock):
        """Failed checks without a pause of an hour between two of them."""
        n, last = 0, clock
        for t in reversed(self.src.get(source, [])):
            if last - t >= HOUR:
                break
            n, last = n + 1, t
        return n

    def next(self, clock):
        out = []
        while True:
            run = [self.rows[k] for k in self.having("running")]
            busy = {r["source"] for r in run}
            free = [k for k in self.having("waiting") if self.rows[k]["source"] not in busy]
            if sum(not r["urgent"] for r in run) >= UNASKED:
                free = [k for k in free if self.rows[k]["urgent"]]
            if len(run) >= ATONCE or not free:
                return out
            k = min(free, key=lambda k: (not self.rows[k]["urgent"], self.strikes(self.rows[k]["source"], clock), self.rows[k]["order"]))
            self.rows[k]["state"] = "running"
            out.append(k)

    def done(self, key, ok, clock):
        if self.rows.get(key, {}).get("state") != "running":
            return
        source = self.rows.pop(key)["source"]
        for table, name in ((self.fail, key), (self.src, source)):
            if ok:
                table.pop(name, None)
            else:
                table.setdefault(name, []).append(clock)

    def forget(self, key):
        if self.rows.get(key, {}).get("state") == "waiting":
            del self.rows[key]
        self.fail.pop(key, None)


def case(name, script):
    m, steps = Model(), []

    def want(key, source=None, urgent=False, clock=0):
        r = m.want(key, source or key, urgent, clock)
        steps.append({"event": "want", "key": key, "source": source or key, "urgent": urgent, "clock": clock, **r})

    def nxt(clock=0):
        r = m.next(clock)
        steps.append({"event": "next", "clock": clock, "start": r})
        return r

    def done(key, ok, clock=0):
        m.done(key, ok, clock)
        steps.append({"event": "done", "key": key, "ok": ok, "clock": clock})

    def forget(key):
        m.forget(key)
        steps.append({"event": "forget", "key": key})

    def paused(key, clock):
        steps.append({"event": "paused", "key": key, "clock": clock, "paused": m.paused(key, clock)})

    script(want, nxt, done, forget, paused)
    return {"name": name, "steps": steps}


def cases():
    out = []

    def add(name):
        return lambda f: out.append(case(name, f))

    @add("nothing to do")
    def _(want, nxt, done, forget, paused):
        nxt()
        done("a", True)
        forget("a")
        paused("a", 0)

    @add("three at once, the fourth place is for those that someone waits for")
    def _(want, nxt, done, forget, paused):
        for k in "abcde":
            want(k)
        nxt()
        want("f", urgent=True)
        nxt()
        want("g", urgent=True)
        nxt()
        done("a", True)
        nxt()
        done("f", True)
        nxt()

    @add("someone starts to wait for one that waits or runs already")
    def _(want, nxt, done, forget, paused):
        for k in "abcde":
            want(k)
        nxt()
        want("e", urgent=True)
        nxt()
        want("a", urgent=True)
        done("e", True)
        nxt()

    @add("one at a time for a source")
    def _(want, nxt, done, forget, paused):
        for k in ("a1", "a2", "a3"):
            want(k, "a", True)
        want("b1", "b")
        nxt()
        done("a1", True)
        nxt()
        done("a2", False)
        nxt()

    @add("a source with failed checks comes last, for an hour")
    def _(want, nxt, done, forget, paused):
        want("a1", "a")
        nxt()
        done("a1", False, 1000)
        for i, s in enumerate("abcd"):
            want(f"{s}2", s, False, 2000)
        nxt(1000 + HOUR - 1)
        for k in "bcd":
            done(f"{k}2", True, HOUR)
        for s in "abc":
            want(f"{s}3", s, False, HOUR + 1000)
        want("a2", "a", False, HOUR + 1000)
        nxt(HOUR + 1000)

    @add("a contact pauses longer after each failed check")
    def _(want, nxt, done, forget, paused):
        clock = 0
        for i in range(9):
            want("a", clock=clock)
            nxt(clock)
            done("a", False, clock)
            pause = min(HOUR, MIN << i)
            paused("a", clock + pause - 1)
            want("a", clock=clock + pause - 1)
            clock += pause
            paused("a", clock)
        want("a", clock=clock)
        nxt(clock)
        done("a", True, clock)
        paused("a", clock)

    @add("verified by the other side: no pause and no check")
    def _(want, nxt, done, forget, paused):
        want("a")
        want("b")
        nxt()
        done("a", False)
        paused("a", 1)
        forget("a")
        paused("a", 1)
        forget("b")
        done("b", True)
        want("c", "b")
        want("b", "b")
        forget("c")
        nxt()

    @add("too many wait: the source with the most loses its last one")
    def _(want, nxt, done, forget, paused):
        for i in range(60):
            want(f"a{i}", "a")
        for i in range(4):
            want(f"b{i}", "b")
        want("c0", "c")
        want("a60", "a")
        for i in range(40):
            want(f"b{i + 4}", "b")
        want("d0", "d", True)
        nxt()

    @add("too many wait: those that someone waits for go last")
    def _(want, nxt, done, forget, paused):
        for i in range(62):
            want(f"a{i}", f"s{i}", True)
        for i in range(3):
            want(f"b{i}", "b")
        want("a62", "s0", True)
        want("a63", "s0", True)
        want("a64", "s0", True)
        want("a65", "t", True)
        nxt()

    for seed in range(6):

        @add(f"random {seed}")
        def _(want, nxt, done, forget, paused, few=seed % 2 == 0):
            clock, live = 0, []
            for _ in range(150):
                clock += rnd.choice([0, 10, 1000, 30_000, 5 * MIN])
                x = rnd.random()
                key = f"k{rnd.randrange(12 if few else 200)}"
                if x < 0.55:
                    want(key, f"s{int(key[1:]) % (5 if few else 23)}", rnd.random() < 0.2, clock)
                elif x < 0.75:
                    live += nxt(clock)
                elif x < 0.95 and live:
                    done(live.pop(rnd.randrange(len(live))), rnd.random() < 0.4, clock)
                elif x < 0.97:
                    forget(key)
                else:
                    paused(key, clock)

    return out


def renewals():
    """Due in the last hour or half of the time, whichever is shorter, but not within a minute."""
    out = []
    for start, length in [(1000, 24 * HOUR), (0, 2 * HOUR), (5, HOUR), (0, 10 * MIN), (0, 2 * MIN), (0, MIN), (0, 30_000)]:
        due = start + max(MIN, length - min(HOUR, length // 2))
        for now in sorted({start, due - 1, due, due + 1, start + length}):
            out.append([start, start + length, now, now >= due])
    return out


v = {
    "comment": "Checks with node.dht.join (SPEC 2.3, PLANUNG 69: DH14, DH16): whom to check next. "
    "Expected values from an independent model (dht-check.py).",
    "fields": {
        "want": "someone wants a contact to be checked; wanted, and dropped: another one that has lost its place",
        "next": "start: whom to check now",
        "done": "a check is over",
        "forget": "the contact is verified without its own check",
        "paused": "does it still pause after a failed check?",
        "renewals": "verified from, until, now (ms), due",
    },
    "cases": cases(),
    "renewals": renewals(),
}
text = json.dumps(v, indent="\t", ensure_ascii=False) + "\n"
open(sys.argv[1], "w", encoding="utf-8", newline="\n").write(text)
print({k: len(x) for k, x in v.items() if isinstance(x, list)})
