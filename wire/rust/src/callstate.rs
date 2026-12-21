//! Zustandsautomat eines Aufrufs (SPEC 6.2, 6.3, Anhang E) als reine Funktion: Zustand
//! und Ereignis ergeben den neuen Zustand, die zu sendenden Frames und eine Meldung an
//! die Anwendung. Er kennt weder Verbindung noch Tasks; rpc.rs setzt ihn ein.

use crate::cbor::Value;
use crate::frames::{Frame, MAX_FRAME_UINT};
use crate::manifest::{KIND_INPUT, KIND_OUTPUT};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_CANCELED, CODE_CONNECTION_LOST, CODE_INTERNAL, received_code,
    sendable_code,
};

/// Startfenster jeder Stream-Richtung (SPEC 6.3).
pub const STREAM_WINDOW: u64 = 16;
/// Nach so vielen verarbeiteten Items vergibt der Empfänger neue Credits.
pub const STREAM_REFILL: u64 = 8;

/// Zustand nach Anhang E; `Aborting` gibt es nur beim Aufrufer, `Closed` heißt dort: ID frei.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CallPhase {
    Open,
    InputClosed,
    Aborting,
    Closed,
}

/// Zustand eines Aufrufs auf einer Seite.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CallState {
    pub callee: bool,
    /// Bitfeld aus SPEC 6: `KIND_INPUT`, `KIND_OUTPUT`.
    pub kind: u8,
    pub id: u64,
    pub phase: CallPhase,
    /// Credits zum Senden von ITEMs.
    pub out: u64,
    /// ITEMs, die noch empfangen werden dürfen.
    pub inn: u64,
    /// verarbeitete ITEMs seit dem letzten CREDIT
    pub used: u64,
}

/// Ereignisse eines Aufrufs.
#[derive(Clone, Debug, PartialEq)]
pub enum CallEvent {
    SendItem(Value),
    SendDone,
    RecvItem(Value),
    RecvCredit(u64),
    RecvDone(Option<Value>),
    RecvError(u64),
    Cancel,
    /// Die Anwendung hat ein empfangenes ITEM verarbeitet.
    Consumed,
    ConnLost,
    /// Der Handler liefert ein Ergebnis.
    Finish(Value),
    /// Der Handler scheitert mit einem Code.
    Fail(u64),
}

/// Meldung an die Anwendung; `Cancel` = Handler abbrechen.
#[derive(Clone, Debug, PartialEq)]
pub enum AppEvent {
    Item(Value),
    Result(Option<Value>),
    Error(u64),
    Cancel,
    InputDone,
}

/// Was lokal nicht geht.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LocalError {
    /// kein Credit (SPEC 6.3)
    Blocked,
    /// in diesem Zustand oder bei diesem kind nicht erlaubt
    Invalid,
}

/// Ergebnis eines Schritts.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CallStep {
    pub send: Vec<Frame>,
    pub app: Option<AppEvent>,
    pub local: Option<LocalError>,
}

/// Legt einen Aufruf im Zustand `Open` mit den Startfenstern an.
pub fn new_call_state(callee: bool, kind: u8, id: u64) -> CallState {
    let (mut sends, mut recvs) = (kind & KIND_INPUT != 0, kind & KIND_OUTPUT != 0); // Sicht des Aufrufers
    if callee {
        std::mem::swap(&mut sends, &mut recvs);
    }
    let w = |on: bool| if on { STREAM_WINDOW } else { 0 };
    CallState {
        callee,
        kind,
        id,
        phase: CallPhase::Open,
        out: w(sends),
        inn: w(recvs),
        used: 0,
    }
}

/// Läuft der Aufruf noch (`Open` oder `InputClosed`)?
pub fn call_active(s: &CallState) -> bool {
    matches!(s.phase, CallPhase::Open | CallPhase::InputClosed)
}

fn add_credit(a: u64, n: u64) -> u64 {
    a.saturating_add(n).min(MAX_FRAME_UINT)
}

fn local(e: LocalError) -> CallStep {
    CallStep {
        local: Some(e),
        ..CallStep::default()
    }
}

fn error_frame(id: u64, code: u64) -> Frame {
    Frame::Error {
        id,
        code,
        message: None,
    }
}

/// Wendet ein Ereignis an (Anhang E).
pub fn step_call(s: CallState, e: CallEvent) -> (CallState, CallStep) {
    if s.callee {
        step_callee(s, e)
    } else {
        step_caller(s, e)
    }
}

fn step_caller(mut s: CallState, e: CallEvent) -> (CallState, CallStep) {
    let input = s.kind & KIND_INPUT != 0;
    let output = s.kind & KIND_OUTPUT != 0;
    let active = call_active(&s);
    let mut r = CallStep::default();
    match e {
        CallEvent::SendItem(value) => {
            if s.phase != CallPhase::Open || !input {
                return (s, local(LocalError::Invalid));
            }
            if s.out == 0 {
                return (s, local(LocalError::Blocked));
            }
            s.out -= 1;
            r.send.push(Frame::Item { id: s.id, value });
        }
        CallEvent::SendDone => {
            if s.phase != CallPhase::Open || !input {
                return (s, local(LocalError::Invalid));
            }
            s.phase = CallPhase::InputClosed;
            r.send.push(Frame::Done {
                id: s.id,
                result: None,
            });
        }
        CallEvent::RecvItem(value) => {
            if !active {
                // ABBRUCH oder ZU: verwerfen
            } else if !output || s.inn == 0 {
                s.phase = CallPhase::Aborting;
                r.send.push(error_frame(s.id, CODE_BAD_REQUEST));
                r.app = Some(AppEvent::Error(CODE_BAD_REQUEST));
            } else {
                s.inn -= 1;
                r.app = Some(AppEvent::Item(value));
            }
        }
        CallEvent::RecvCredit(n) => {
            if s.phase == CallPhase::Open && input {
                s.out = add_credit(s.out, n);
            }
        }
        CallEvent::RecvDone(value) => {
            if active {
                r.app = Some(AppEvent::Result(value));
            }
            s.phase = CallPhase::Closed; // ID frei, auch aus ABBRUCH
        }
        CallEvent::RecvError(code) => {
            if active {
                r.app = Some(AppEvent::Error(received_code(code)));
            }
            s.phase = CallPhase::Closed;
        }
        CallEvent::Cancel => {
            if active {
                s.phase = CallPhase::Aborting;
                r.send.push(error_frame(s.id, CODE_CANCELED));
            }
        }
        CallEvent::Consumed => {
            if active && output {
                return consumed(s);
            }
        }
        CallEvent::ConnLost => {
            if active {
                r.app = Some(AppEvent::Error(CODE_CONNECTION_LOST));
            }
            s.phase = CallPhase::Closed;
        }
        CallEvent::Finish(_) | CallEvent::Fail(_) => return (s, local(LocalError::Invalid)),
    }
    (s, r)
}

fn step_callee(mut s: CallState, e: CallEvent) -> (CallState, CallStep) {
    let input = s.kind & KIND_INPUT != 0;
    let output = s.kind & KIND_OUTPUT != 0;
    let active = call_active(&s);
    let mut r = CallStep::default();
    match e {
        CallEvent::RecvItem(value) => {
            if !active {
            } else if !input || s.phase == CallPhase::InputClosed || s.inn == 0 {
                s.phase = CallPhase::Closed;
                r.send.push(error_frame(s.id, CODE_BAD_REQUEST));
                r.app = Some(AppEvent::Cancel);
            } else {
                s.inn -= 1;
                r.app = Some(AppEvent::Item(value));
            }
        }
        CallEvent::RecvDone(_) => {
            if s.phase == CallPhase::Open && input {
                s.phase = CallPhase::InputClosed;
                r.app = Some(AppEvent::InputDone);
            }
        }
        CallEvent::RecvCredit(n) => {
            if active && output {
                s.out = add_credit(s.out, n);
            }
        }
        CallEvent::RecvError(_) => {
            if active {
                s.phase = CallPhase::Closed;
                r.send.push(error_frame(s.id, CODE_CANCELED));
                r.app = Some(AppEvent::Cancel);
            }
        }
        CallEvent::SendItem(value) => {
            if !active || !output {
                return (s, local(LocalError::Invalid));
            }
            if s.out == 0 {
                return (s, local(LocalError::Blocked));
            }
            s.out -= 1;
            r.send.push(Frame::Item { id: s.id, value });
        }
        CallEvent::Finish(value) => {
            if !active {
                return (s, local(LocalError::Invalid));
            }
            s.phase = CallPhase::Closed;
            r.send.push(Frame::Done {
                id: s.id,
                result: Some(value),
            });
        }
        CallEvent::Fail(code) => {
            if !active {
                return (s, local(LocalError::Invalid));
            }
            s.phase = CallPhase::Closed;
            let code = if sendable_code(code) {
                code
            } else {
                CODE_INTERNAL
            };
            r.send.push(error_frame(s.id, code));
        }
        CallEvent::Consumed => {
            if s.phase == CallPhase::Open && input {
                return consumed(s);
            }
        }
        CallEvent::ConnLost => {
            if active {
                r.app = Some(AppEvent::Cancel);
            }
            s.phase = CallPhase::Closed;
        }
        CallEvent::SendDone | CallEvent::Cancel => return (s, local(LocalError::Invalid)),
    }
    (s, r)
}

/// Zählt verarbeitete ITEMs und vergibt nach `STREAM_REFILL` neue Credits (SPEC 6.3).
fn consumed(mut s: CallState) -> (CallState, CallStep) {
    s.used += 1;
    if s.used < STREAM_REFILL {
        return (s, CallStep::default());
    }
    s.used = 0;
    s.inn = add_credit(s.inn, STREAM_REFILL);
    let send = vec![Frame::Credit {
        id: s.id,
        n: STREAM_REFILL,
    }];
    (
        s,
        CallStep {
            send,
            ..CallStep::default()
        },
    )
}
