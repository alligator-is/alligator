"""Independent model of the state machine (SPEC Appendix E), separate from Go, TS and Rust.
Generates vectors/call-states.json: python vectors/call-states.py vectors/call-states.json"""
import json, sys

WINDOW, REFILL, MAXU = 16, 8, 2**53 - 1
ID = 5


def sendable(c):
    return (400 <= c <= 599 and c != 502) or c >= 1000


def received(c):
    return c if sendable(c) else 500


def new(role, kind):
    inp, outp = bool(kind & 1), bool(kind & 2)
    if role == "caller":
        return dict(role=role, kind=kind, state="open", out=WINDOW if inp else 0, inn=WINDOW if outp else 0, used=0)
    return dict(role=role, kind=kind, state="open", out=WINDOW if outp else 0, inn=WINDOW if inp else 0, used=0)


def step(s, ev, arg=None):
    s = dict(s)
    send, app, local = [], None, None
    inp, outp = bool(s["kind"] & 1), bool(s["kind"] & 2)
    st = s["state"]
    if s["role"] == "caller":
        active = st in ("open", "input_closed")
        if ev == "send_item":
            if st != "open" or not inp:
                local = "invalid"
            elif s["out"] == 0:
                local = "blocked"
            else:
                s["out"] -= 1
                send.append([2, ID, arg])
        elif ev == "send_done":
            if st != "open" or not inp:
                local = "invalid"
            else:
                s["state"] = "input_closed"
                send.append([3, ID])
        elif ev == "recv_item":
            if active:
                if not outp or s["inn"] == 0:
                    s["state"] = "aborting"
                    send.append([4, ID, 400])
                    app = ["error", 400]
                else:
                    s["inn"] -= 1
                    app = ["item", arg]
        elif ev == "recv_credit":
            if active and inp and st == "open":
                s["out"] = min(MAXU, s["out"] + arg)
        elif ev in ("recv_done", "recv_error"):
            if active:
                app = ["result", arg] if ev == "recv_done" else ["error", received(arg)]
            if st != "closed":
                s["state"] = "closed"
        elif ev == "cancel":
            if active:
                s["state"] = "aborting"
                send.append([4, ID, 499])
        elif ev == "consumed":
            if active and outp:
                s["used"] += 1
                if s["used"] == REFILL:
                    s["used"] = 0
                    s["inn"] = min(MAXU, s["inn"] + REFILL)
                    send.append([5, ID, REFILL])
        elif ev == "widen":
            if active and outp:
                s["inn"] = min(MAXU, s["inn"] + arg)
                send.append([5, ID, arg])
        elif ev == "conn_lost":
            if active:
                app = ["error", 502]
            s["state"] = "closed"
        else:
            raise ValueError(ev)
    else:
        active = st in ("open", "input_closed")
        if ev == "recv_item":
            if active:
                if not inp or st == "input_closed" or s["inn"] == 0:
                    s["state"] = "closed"
                    send.append([4, ID, 400])
                    app = ["cancel"]
                else:
                    s["inn"] -= 1
                    app = ["item", arg]
        elif ev == "recv_done":
            if st == "open" and inp:
                s["state"] = "input_closed"
                app = ["input_done"]
        elif ev == "recv_credit":
            if active and outp:
                s["out"] = min(MAXU, s["out"] + arg)
        elif ev == "recv_error":
            if active:
                s["state"] = "closed"
                send.append([4, ID, 499])
                app = ["cancel"]
        elif ev == "send_item":
            if not active or not outp:
                local = "invalid"
            elif s["out"] == 0:
                local = "blocked"
            else:
                s["out"] -= 1
                send.append([2, ID, arg])
        elif ev == "finish":
            if not active:
                local = "invalid"
            else:
                s["state"] = "closed"
                send.append([3, ID, arg])
        elif ev == "fail":
            if not active:
                local = "invalid"
            else:
                s["state"] = "closed"
                send.append([4, ID, arg if sendable(arg) else 500])
        elif ev == "consumed":
            if st == "open" and inp:
                s["used"] += 1
                if s["used"] == REFILL:
                    s["used"] = 0
                    s["inn"] = min(MAXU, s["inn"] + REFILL)
                    send.append([5, ID, REFILL])
        elif ev == "widen":
            if st == "open" and inp:
                s["inn"] = min(MAXU, s["inn"] + arg)
                send.append([5, ID, arg])
        elif ev == "conn_lost":
            if active:
                app = ["cancel"]
            s["state"] = "closed"
        else:
            raise ValueError(ev)
    return s, send, app, local


def case(name, role, kind, events):
    s = new(role, kind)
    steps = []
    for e in events:
        ev, arg = (e if isinstance(e, tuple) else (e, None))
        s, send, app, local = step(s, ev, arg)
        st = {"event": ev}
        if arg is not None:
            st["arg"] = arg
        st.update({"send": send, "app": app, "local": local, "state": s["state"], "out": s["out"], "in": s["inn"]})
        steps.append(st)
    return {"name": name, "role": role, "kind": kind, "steps": steps}


def rep(e, n):
    return [e] * n


C, R = "caller", "callee"
cases = [
    # caller
    case("kind 0: result", C, 0, [("recv_done", "x")]),
    case("kind 0: error", C, 0, [("recv_error", 404)]),
    case("kind 0: unsendable code counts as 500", C, 0, [("recv_error", 502), ("recv_done", "zu spät")]),
    case("kind 0: application code", C, 0, [("recv_error", 1001)]),
    case("kind 0: ITEM without output bit aborts", C, 0, [("recv_item", "a"), ("recv_item", "b"), ("recv_credit", 3), ("recv_error", 499)]),
    case("kind 0: cancel by the application", C, 0, ["cancel", "cancel", ("recv_item", "a"), ("recv_done", "x"), ("recv_done", "y")]),
    case("kind 0: cancel, other side was already done", C, 0, ["cancel", ("recv_done", "x")]),
    case("kind 0: CREDIT without direction, sending ITEM and DONE invalid", C, 0, [("recv_credit", 5), ("send_item", "a"), "send_done", "consumed", ("recv_done", 1)]),
    case("kind 0: connection ends", C, 0, ["conn_lost", ("recv_done", "x")]),
    case("kind 1: sink with 16 credits, then blocked", C, 1,
         [("send_item", i) for i in range(16)] + [("send_item", 16), ("recv_credit", 8), ("send_item", 16), "send_done", ("send_item", 17), "send_done", ("recv_credit", 4), ("recv_done", "summe")]),
    case("kind 1: callee ends before DONE", C, 1, [("send_item", "a"), ("recv_done", 1), ("send_item", "b"), "send_done"]),
    case("kind 1: ITEM to the caller without output bit", C, 1, [("send_item", "a"), ("recv_item", "x"), ("send_item", "b"), ("recv_done", 1)]),
    case("kind 2: source, credits after 8 consumed items", C, 2,
         [("recv_item", i) for i in range(8)] + rep("consumed", 8) + [("recv_item", i) for i in range(8, 24)] + [("recv_item", 24), ("recv_item", 25), ("recv_done", "ende")]),
    case("kind 2: source ends, consuming afterwards without CREDIT", C, 2,
         [("recv_item", "a"), ("recv_done", "finished")] + rep("consumed", 8)),
    case("kind 2: CREDIT for the missing input direction", C, 2, [("recv_credit", 7), ("send_item", "a"), ("recv_done", None)]),
    case("kind 2: cancel discards ITEM, CREDIT and consumption", C, 2,
         [("recv_item", "a"), "cancel", ("recv_item", "b"), "consumed", ("recv_error", 499)]),
    case("kind 3: duplex, output continues after DONE", C, 3,
         [("send_item", "a"), "send_done", ("recv_item", "x")] + rep("consumed", 1) + [("recv_item", i) for i in range(15)] + rep("consumed", 7) + [("recv_item", "y"), ("recv_error", 1002)]),
    case("kind 3: connection ends after cancel without error to the application", C, 3, [("send_item", "a"), "cancel", "conn_lost"]),
    case("kind 1: credits saturate at 2^53 − 1", C, 1, [("recv_credit", MAXU), ("recv_credit", MAXU), ("send_item", "a")]),
    case("kind 2: a wider window from the start, then CREDIT 8 as always", C, 2,
         [("widen", 4)] + [("recv_item", i) for i in range(20)] + rep("consumed", 8) + [("recv_item", i) for i in range(20, 28)] + [("recv_item", 28)]),
    case("kind 3: a wider window while the call runs, also after DONE", C, 3,
         [("send_item", "a"), "send_done", ("recv_item", "x"), ("widen", 240), ("recv_done", "end"), ("widen", 1)]),
    case("kind 2: no wider window after cancel", C, 2, ["cancel", ("widen", 4), ("recv_error", 499)]),
    case("kind 1: no wider window without the output", C, 1, [("widen", 4), ("recv_done", 1)]),
    # callee
    case("kind 0: handler returns result", R, 0, [("finish", "x"), ("finish", "y"), ("recv_error", 499)]),
    case("kind 0: handler with application code", R, 0, [("fail", 1001)]),
    case("kind 0: unsendable code becomes 500", R, 0, [("fail", 502)]),
    case("kind 0: code below 400 becomes 500", R, 0, [("fail", 42)]),
    case("kind 0: ITEM without input bit", R, 0, [("recv_item", "a"), ("recv_item", "b"), ("finish", "x")]),
    case("kind 0: DONE without input bit and CREDIT without direction are ignored", R, 0, ["recv_done", ("recv_credit", 3), ("send_item", "a"), "consumed", ("finish", None)]),
    case("kind 0: cancel by the caller", R, 0, [("recv_error", 499), ("recv_error", 499), ("finish", "x"), ("fail", 500)]),
    case("kind 0: cancel with another code is acknowledged with 499", R, 0, [("recv_error", 400)]),
    case("kind 1: sink, credits after 8 consumed items", R, 1,
         [("recv_item", i) for i in range(8)] + rep("consumed", 8) + [("recv_item", i) for i in range(8, 24)] + [("recv_item", 24)]),
    case("kind 1: sink with DONE, then no CREDIT and no ITEM", R, 1,
         [("recv_item", i) for i in range(8)] + ["recv_done", "recv_done"] + rep("consumed", 8) + [("recv_item", "spät")]),
    case("kind 1: sink with result", R, 1, [("recv_item", "a"), "recv_done", "consumed", ("finish", 1)]),
    case("kind 2: source with 16 credits, then blocked", R, 2,
         [("send_item", i) for i in range(16)] + [("send_item", 16), ("recv_credit", 8), ("send_item", 16), ("recv_item", "x")]),
    case("kind 2: source with result", R, 2, [("send_item", "a"), ("send_item", "b"), ("finish", 2), ("send_item", "c")]),
    case("kind 3: duplex, output after DONE of the input", R, 3, [("recv_item", "a"), "recv_done", ("send_item", "x"), ("recv_credit", 1), ("finish", "ok")]),
    case("kind 3: connection ends", R, 3, [("recv_item", "a"), "conn_lost", ("recv_item", "b"), ("send_item", "x")]),
    case("kind 2: credits saturate at 2^53 − 1", R, 2, [("recv_credit", MAXU), ("recv_credit", MAXU), ("send_item", "a")]),
    case("kind 1: a wider window from the start, then CREDIT 8 as always", R, 1,
         [("widen", 4)] + [("recv_item", i) for i in range(20)] + rep("consumed", 8) + [("recv_item", i) for i in range(20, 28)] + [("recv_item", 28)]),
    case("kind 3: no wider window after DONE of the input", R, 3, [("recv_item", "a"), "recv_done", ("widen", 4), ("finish", "ok"), ("widen", 4)]),
    case("kind 2: no wider window without the input", R, 2, [("widen", 4), ("finish", 1)]),
]

doc = {
    "comment": [
        "Alligator v2, state machine of a call (SPEC 6.2, 6.3, Appendix E; PLANUNG 4.1). The expectations come from an independent model outside the three implementations.",
        "Each case starts in state open with the initial windows from 6.3 (16 credits per existing stream direction) and call ID 5.",
        "role: caller or callee. kind: bit field from 6 (1 = input, 2 = output).",
        "Events of the caller: send_item (arg), send_done, recv_item (arg), recv_credit (n), recv_done (result), recv_error (code), cancel, consumed (application has consumed an item), widen (n; the receiver of a fast stream grants n more than the initial window, 5.7), conn_lost.",
        "Events of the callee: recv_item, recv_done, recv_credit, recv_error, send_item, finish (result), fail (code), consumed, widen (n), conn_lost.",
        "After each step: send = frames as arrays per 6.1 (the callee's DONE always with a result, even null), app = notification to the application (item, result, error with code, cancel = abort the handler, input_done) or null, local = blocked (no credit) / invalid (not allowed in this state or with this kind) or null, state, out = credits for sending, in = items that may still be received.",
        "States: open, input_closed, aborting (caller only), closed. For the caller, closed means: ID free.",
        "A receiver grants CREDIT 8 after 8 consumed items as long as the direction is open. Credits and allowed items saturate at 2^53 − 1.",
    ],
    "window": WINDOW,
    "refill": REFILL,
    "id": ID,
    "cases": cases,
}
out = sys.argv[1]
with open(out, "w", encoding="utf-8", newline="\n") as f:
    json.dump(doc, f, ensure_ascii=False, indent=1)
    f.write("\n")
print(len(cases), "cases")
