//! State machine of a call (SPEC 6.2, 6.3, Appendix E) as a pure function: state
//! and event yield the new state, the frames to send and a notification to
//! the application. It knows neither connection nor tasks; rpc.rs uses it.

use crate::cbor::Value;
use crate::frames::{Frame, MAX_FRAME_UINT};
use crate::manifest::{KIND_INPUT, KIND_OUTPUT};
use crate::rpc::{
    CODE_BAD_REQUEST, CODE_CANCELED, CODE_CONNECTION_LOST, CODE_INTERNAL, received_code,
    sendable_code,
};

/// Initial window of each stream direction (SPEC 6.3).
pub const STREAM_WINDOW: u64 = 16;
/// After this many processed items the receiver grants new credits.
pub const STREAM_REFILL: u64 = 8;

/// State per Appendix E; `Aborting` exists only on the caller, where `Closed` means: ID free.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CallPhase {
    Open,
    InputClosed,
    Aborting,
    Closed,
}

/// State of a call on one side.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CallState {
    pub callee: bool,
    /// Bit field from SPEC 6: `KIND_INPUT`, `KIND_OUTPUT`.
    pub kind: u8,
    pub id: u64,
    pub phase: CallPhase,
    /// Credits for sending ITEMs.
    pub out: u64,
    /// ITEMs that may still be received.
    pub inn: u64,
    /// processed ITEMs since the last CREDIT
    pub used: u64,
}

/// Events of a call.
#[derive(Clone, Debug, PartialEq)]
pub enum CallEvent {
    SendItem(Value),
    SendDone,
    RecvItem(Value),
    RecvCredit(u64),
    RecvDone(Option<Value>),
    RecvError(u64),
    Cancel,
    /// The application has processed a received ITEM.
    Consumed,
    ConnLost,
    /// The handler returns a result.
    Finish(Value),
    /// The handler fails with a code.
    Fail(u64),
    /// The receiver of a fast stream lets so many more items come at once (SPEC 5.7).
    Widen(u64),
}

/// Notification to the application; `Cancel` = abort the handler.
#[derive(Clone, Debug, PartialEq)]
pub enum AppEvent {
    Item(Value),
    Result(Option<Value>),
    Error(u64),
    Cancel,
    InputDone,
}

/// What is not possible locally.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LocalError {
    /// no credit (SPEC 6.3)
    Blocked,
    /// not allowed in this state or with this kind
    Invalid,
}

/// Result of a step.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CallStep {
    pub send: Vec<Frame>,
    pub app: Option<AppEvent>,
    pub local: Option<LocalError>,
}

/// Creates a call in state `Open` with the initial windows.
pub fn new_call_state(callee: bool, kind: u8, id: u64) -> CallState {
    let (mut sends, mut recvs) = (kind & KIND_INPUT != 0, kind & KIND_OUTPUT != 0); // caller's view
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

/// Is the call still running (`Open` or `InputClosed`)?
pub fn call_active(s: &CallState) -> bool {
    matches!(s.phase, CallPhase::Open | CallPhase::InputClosed)
}

/// Is the own direction open for items (6.2), credits aside?
pub fn may_send_item(s: &CallState) -> bool {
    match s.callee {
        true => call_active(s) && s.kind & KIND_OUTPUT != 0,
        false => s.phase == CallPhase::Open && s.kind & KIND_INPUT != 0,
    }
}

/// Is the direction of the other side open for items, credits aside?
pub fn may_receive_item(s: &CallState) -> bool {
    match s.callee {
        true => s.phase == CallPhase::Open && s.kind & KIND_INPUT != 0,
        false => call_active(s) && s.kind & KIND_OUTPUT != 0,
    }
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

/// Applies an event (Appendix E).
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
                // ABORTING or CLOSED: discard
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
            s.phase = CallPhase::Closed; // ID free, also from ABORTING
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
        CallEvent::Widen(n) => {
            if active && output {
                return grant(s, n);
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
        CallEvent::Widen(n) => {
            if s.phase == CallPhase::Open && input {
                return grant(s, n);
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

/// Counts processed ITEMs and grants new credits after `STREAM_REFILL` (SPEC 6.3).
fn consumed(mut s: CallState) -> (CallState, CallStep) {
    s.used += 1;
    if s.used < STREAM_REFILL {
        return (s, CallStep::default());
    }
    s.used = 0;
    grant(s, STREAM_REFILL)
}

fn grant(mut s: CallState, n: u64) -> (CallState, CallStep) {
    s.inn = add_credit(s.inn, n);
    let send = vec![Frame::Credit { id: s.id, n }];
    (
        s,
        CallStep {
            send,
            ..CallStep::default()
        },
    )
}
