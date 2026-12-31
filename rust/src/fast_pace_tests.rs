//! The pace over a way that is only calculated, in a time of its own. Same tests as in go/fast_pace_test.go and
//! js/src/fast-pace.test.ts.

use super::*;

const SIZE: usize = 1000;
const QUEUE: usize = 128;

/// An application that offers an item each millisecond, and a way with 20 ms in each direction that takes
/// `rate(ms)` bytes a second. Gives back for each item that arrived when that was and how long it waited on
/// the way, and how often `is_slow` was said.
fn run(ms: u64, ahead: Option<u64>, rate: impl Fn(u64) -> f64) -> (Vec<(u64, u64)>, u64) {
    let start = Instant::now();
    let at = |t: u64| start + Duration::from_millis(t);
    let mut p = ahead.map(|x| new_pace(Duration::from_millis(x), start));
    let (mut waiting, mut way) = (0, VecDeque::new());
    let (mut out, mut room, mut slow) = (QUEUE as u64, 0.0, 0);
    let mut credits: VecDeque<u64> = VecDeque::new();
    let mut arrived = vec![];
    for t in 0..ms {
        waiting = QUEUE.min(waiting + 1);
        while credits.front().is_some_and(|x| *x <= t) {
            credits.pop_front();
            out += STEP;
            if let Some(p) = &mut p {
                pace_credit(p, at(t), STEP);
            }
        }
        while waiting > 0 && out > 0 && p.as_ref().is_none_or(|p| may_pace(p, at(t))) {
            waiting -= 1;
            if let Some(p) = &mut p {
                paced(p, at(t), SIZE, (QUEUE as u64, out), waiting > 0);
            }
            out -= 1;
            way.push_back(t);
        }
        slow += u64::from(p.as_ref().is_some_and(|p| is_slow(p, at(t))));
        room = if way.is_empty() {
            0.0
        } else {
            room + rate(t) / 1000.0
        };
        while room >= SIZE as f64 && !way.is_empty() {
            room -= SIZE as f64;
            arrived.push((t + 20, t - way.pop_front().unwrap()));
            if (arrived.len() as u64).is_multiple_of(STEP) {
                credits.push_back(t + 40);
            }
        }
    }
    (arrived, slow)
}

/// The longest wait on the way, and how many bytes a second came through, both from `from` ms on.
fn seen(arrived: &[(u64, u64)], from: u64, to: u64) -> (u64, f64) {
    let of: Vec<_> = arrived
        .iter()
        .filter(|x| (from..to).contains(&x.0))
        .collect();
    let rate = (of.len() * SIZE) as f64 * 1000.0 / (to - from) as f64;
    (of.iter().map(|x| x.1).max().unwrap_or(0), rate)
}

#[test]
fn a_slow_way_does_not_fill_up() {
    let (free, _) = run(5000, None, |_| 125_000.0);
    let (waits, _) = seen(&free, 2000, 5000);
    assert!(waits > 900, "{waits} ms without a pace"); // the whole queue is on the way
    let (paced, slow) = run(5000, Some(50), |_| 125_000.0);
    let (waits, rate) = seen(&paced, 2000, 5000);
    assert!(waits <= 170, "{waits} ms");
    assert!(rate > 115_000.0, "{rate} bytes/s");
    assert!(slow > 2000, "said only for {slow} ms");
}

#[test]
fn a_free_way_is_not_held_up() {
    let (arrived, slow) = run(3000, Some(50), |_| 10_000_000.0);
    let (waits, rate) = seen(&arrived, 500, 3000);
    assert!(waits <= 2 && rate > 990_000.0, "{waits} ms, {rate} bytes/s");
    assert_eq!(slow, 0);
}

#[test]
fn a_way_that_becomes_slower_and_free_again() {
    let rate = |t| {
        if (2000..4000).contains(&t) {
            60_000.0
        } else {
            2_000_000.0
        }
    };
    let (arrived, _) = run(6000, Some(50), rate);
    let (waits, slowly) = seen(&arrived, 2800, 4000);
    assert!(waits < 400, "{waits} ms");
    assert!(slowly > 50_000.0, "{slowly} bytes/s");
    let (waits, fast) = seen(&arrived, 4600, 6000);
    assert!(
        waits <= 20 && fast > 950_000.0,
        "{waits} ms, {fast} bytes/s"
    );
}

/// Items that were under way before the pace began are not confused with later ones.
#[test]
fn older_items_are_confirmed_first() {
    let t = Instant::now();
    let ms = |n| t + Duration::from_millis(n);
    let mut p = new_pace(Duration::from_millis(50), t);
    for i in 0..10 {
        paced(&mut p, ms(100), SIZE, (16, 11 - i), true); // 5 were under way
    }
    pace_credit(&mut p, ms(110), STEP);
    assert_eq!((p.sent.len(), p.bytes), (7, 7 * SIZE));
    pace_credit(&mut p, ms(130), STEP);
    assert_eq!((p.sent.len(), p.bytes), (0, 0));
    assert_eq!(p.last_trip, Duration::from_millis(30));
}
