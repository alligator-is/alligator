//! The pace over a way that is only calculated, in a time of its own. Same tests as in go/fast_pace_test.go and
//! js/src/fast-pace.test.ts.

use super::*;
use crate::callstate::STREAM_WINDOW;

const SIZE: usize = 1000;
const QUEUE: usize = 128;

/// `run_over` with 20 ms in each direction.
fn run(ms: u64, ahead: Option<u64>, rate: impl Fn(u64) -> f64) -> (Vec<(u64, u64)>, Vec<u64>) {
    run_over(ms, (QUEUE, 0), ahead, rate, |_| 20)
}

/// An application that offers an item each millisecond, or with `pictures` above 0 so many each 33 ms, and a way with
/// `one_way(ms)` in each direction that takes `rate(ms)` bytes a second. Gives back for each item that arrived when
/// that was and how long it waited on the way, and when `tells_slow` was said.
fn run_over(
    ms: u64,
    (queue, pictures): (usize, usize),
    ahead: Option<u64>,
    rate: impl Fn(u64) -> f64,
    one_way: impl Fn(u64) -> u64,
) -> (Vec<(u64, u64)>, Vec<u64>) {
    let start = Instant::now();
    let at = |t: u64| start + Duration::from_millis(t);
    let mut p = ahead.map(|x| new_pace(Duration::from_millis(x), start));
    let (mut waiting, mut way) = (VecDeque::new(), VecDeque::new()); // `waiting`: since when
    let window = STREAM_WINDOW.max(queue as u64);
    let (mut out, mut room, mut slow) = (window, 0.0, vec![]);
    let mut credits: VecDeque<u64> = VecDeque::new();
    let mut arrived = vec![];
    for t in 0..ms {
        while credits.front().is_some_and(|x| *x <= t) {
            credits.pop_front();
            out += STEP;
            if let Some(p) = &mut p {
                pace_credit(p, at(t), STEP);
            }
        }
        let offered = match pictures {
            0 => 1,
            n if t.is_multiple_of(33) => n,
            _ => 0,
        };
        for i in 0..=offered {
            if i > 0 {
                waiting.push_back(t);
            }
            if waiting.len() > queue {
                waiting.pop_front();
                if let Some(p) = &mut p {
                    p.dropped_at = Some(at(t));
                }
            }
            while !waiting.is_empty() && out > 0 && p.as_ref().is_none_or(|p| may_pace(p, at(t))) {
                waiting.pop_front();
                if let Some(p) = &mut p {
                    paced(p, at(t), SIZE, window - out, !waiting.is_empty());
                }
                out -= 1;
                way.push_back(t);
            }
        }
        let waits = Duration::from_millis(waiting.front().map_or(0, |since| t - since));
        if p.as_ref().is_some_and(|p| tells_slow(p, at(t), waits)) {
            slow.push(t);
        }
        room = if way.is_empty() {
            0.0
        } else {
            room + rate(t) / 1000.0
        };
        while room >= SIZE as f64 && !way.is_empty() {
            room -= SIZE as f64;
            arrived.push((t + one_way(t), t - way.pop_front().unwrap()));
            if (arrived.len() as u64).is_multiple_of(STEP) {
                credits.push_back(t + 2 * one_way(t));
            }
        }
        if way.is_empty() {
            room = 0.0; // what the way could have taken is over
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

/// So long four of five waited on the way at most.
fn most_wait(arrived: &[(u64, u64)], from: u64, to: u64) -> u64 {
    let of = arrived.iter().filter(|x| (from..to).contains(&x.0));
    let mut waited: Vec<_> = of.map(|x| x.1).collect();
    waited.sort_unstable();
    waited[waited.len() * 4 / 5]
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
    assert!(slow.len() > 2000, "said only for {} ms", slow.len());
}

#[test]
fn a_free_way_is_not_held_up() {
    let (arrived, slow) = run(3000, Some(50), |_| 10_000_000.0);
    let (waits, rate) = seen(&arrived, 500, 3000);
    assert!(waits <= 2 && rate > 990_000.0, "{waits} ms, {rate} bytes/s");
    assert_eq!(slow.len(), 0);
}

#[test]
fn a_way_that_becomes_slower_and_free_again() {
    let rate = |t| {
        if (2000..7000).contains(&t) {
            60_000.0
        } else {
            2_000_000.0
        }
    };
    let (arrived, _) = run(9000, Some(50), rate);
    // Until then what was on the way has gone through.
    let (waits, slowly) = seen(&arrived, 5000, 7000);
    let most = most_wait(&arrived, 5000, 7000);
    assert!(most < 200 && waits < 400, "{most} ms, at most {waits} ms");
    assert!(slowly > 58_000.0, "{slowly} bytes/s");
    let (waits, fast) = seen(&arrived, 7600, 9000);
    assert!(
        waits <= 20 && fast > 950_000.0,
        "{waits} ms, {fast} bytes/s"
    );
}

/// For how many ms the way was slow from then on.
fn slow_from(slow: &[u64], from: u64) -> usize {
    slow.iter().filter(|t| **t >= from).count()
}

/// From one network to another: the CREDITs take longer, but nothing waits on the way.
#[test]
fn a_way_that_becomes_longer() {
    let one_way = |t| if t < 3000 { 20 } else { 60 };
    let (arrived, slow) = run_over(10_000, (QUEUE, 0), Some(50), |_| 10_000_000.0, one_way);
    let (waits, rate) = seen(&arrived, 5000, 10_000);
    assert!(waits <= 2 && rate > 990_000.0, "{waits} ms, {rate} bytes/s");
    assert_eq!(slow_from(&slow, 5000), 0);
}

/// Over WLAN hardly a trip is as short as the quickest. The CREDITs are late then, but nothing waits here.
#[test]
fn a_free_way_whose_trip_varies_is_not_slow() {
    for (ahead, by) in [(20, 20), (50, 30)] {
        for of in [(QUEUE, 0), (1, 1)] {
            let one_way = |t| 20 + t * 7 % by;
            let (_, slow) = run_over(10_000, of, Some(ahead), |_| 10_000_000.0, one_way);
            let late = slow_from(&slow, 1000);
            assert_eq!(late, 0, "{ahead} ms ahead, up to {by} ms longer, {of:?}");
        }
    }
}

/// With a short queue the oldest is dropped before it gets old here.
#[test]
fn a_slow_way_is_said_with_a_short_queue_too() {
    for queue in [1, 4] {
        for part in [0.3, 0.9] {
            let slowly = part * (SIZE * 3 * 1000) as f64 / 33.0;
            let rate = |t| if t < 3000 { 10_000_000.0 } else { slowly };
            let (_, slow) = run_over(10_000, (queue, 3), Some(50), rate, |_| 20);
            let (before, then) = (slow.len() - slow_from(&slow, 3000), slow_from(&slow, 5000));
            assert!(
                before == 0 && then > 4000,
                "queue {queue}, {part} of what is sent: {before} ms, then {then} ms"
            );
        }
    }
}

/// What is known about the way without anything on it counts only for a time; it has to be looked at again.
#[test]
fn a_way_that_stays_slow_does_not_fill_up_later() {
    let rate = |t| if t < 2000 { 2_000_000.0 } else { 40_000.0 };
    let (arrived, slow) = run(60_000, Some(50), rate);
    let (_, rate) = seen(&arrived, 40_000, 60_000);
    let most = most_wait(&arrived, 40_000, 60_000);
    assert!(most <= 300 && rate > 38_000.0, "{most} ms, {rate} bytes/s");
    assert!(slow_from(&slow, 40_000) > 19_000);
}

/// The longer the way, the later the sender learns what it did. It must not send too much, then nothing, and again.
#[test]
fn a_way_that_is_far_and_slow_does_not_run_dry() {
    for (ahead, one_way, slowly) in [
        (50, 50, 125_000.0),
        (50, 100, 60_000.0),
        (50, 100, 250_000.0),
        (20, 100, 125_000.0),
        (20, 100, 250_000.0),
    ] {
        let rate = |t| if t < 3000 { 5.0 * slowly } else { slowly };
        let (arrived, _) = run_over(20_000, (QUEUE, 0), Some(ahead), rate, |_| one_way);
        let (_, rate) = seen(&arrived, 8000, 20_000);
        let most = most_wait(&arrived, 8000, 20_000);
        assert!(
            rate > 0.97 * slowly && most <= 135,
            "{ahead} ms ahead, {one_way} ms, {slowly} bytes/s: {rate} bytes/s, {most} ms"
        );
    }
}

/// Two things at once: the way is slow, and then it becomes longer, too. The sender has to tell one from the other.
#[test]
fn a_way_that_becomes_slower_and_then_longer() {
    for (queue, ahead, before, slowly, least) in [
        (128, 60, 30, 60_000.0, 58_000.0),
        (128, 60, 60, 60_000.0, 58_000.0),
        (128, 20, 60, 125_000.0, 121_000.0),
        (24, 50, 60, 60_000.0, 58_000.0),
        (24, 60, 30, 125_000.0, 121_000.0),
        (16, 50, 30, 60_000.0, 58_000.0),
    ] {
        let rate = |t| if t < 3000 { 5.0 * slowly } else { slowly };
        let one_way = |t| if t < 8000 { before } else { 2 * before };
        let (arrived, _) = run_over(40_000, (queue, 0), Some(ahead), rate, one_way);
        let (_, rate) = seen(&arrived, 28_000, 40_000);
        let most = most_wait(&arrived, 28_000, 40_000);
        assert!(
            rate > least && most <= 200,
            "queue {queue}, {ahead} ms ahead, {before} ms, {slowly} bytes/s: {rate} bytes/s, {most} ms"
        );
    }
}

/// To see how long the way is now, the sender lets less out for a moment. Pictures must not stand still because of
/// that.
#[test]
fn pictures_keep_coming_while_the_sender_looks() {
    for rate in [500_000.0, 1_250_000.0] {
        let one_way = |t| if t < 3000 { 20 } else { 60 };
        let (arrived, slow) = run_over(10_000, (QUEUE, 10), Some(50), |_| rate, one_way);
        let at: Vec<_> = arrived.iter().map(|x| x.0).filter(|t| *t >= 3200).collect();
        let pause = at.windows(2).map(|x| x[1] - x[0]).max().unwrap();
        let late = slow_from(&slow, 8500);
        assert!(
            pause < 120 && late == 0,
            "{rate} bytes/s: nothing for {pause} ms, slow for {late} ms"
        );
    }
}

/// Where 8 items take long, holding back for a look costs a pause. So nothing is held back at first: `slow` is said all
/// the time.
#[test]
fn the_sender_waits_with_a_look_that_would_cost_a_pause() {
    let rate = |t| if t < 2000 { 2_000_000.0 } else { 37_500.0 };
    let (_, slow) = run(9000, Some(50), rate);
    let then = slow_from(&slow, 6000);
    let first = slow_from(&slow, 3000) - then;
    assert!(
        first > 2900 && then < 2000,
        "slow for {first} ms, then for {then} ms"
    );
}

/// If hardly anything is under way by itself for a moment, the look costs nothing.
#[test]
fn the_sender_sees_a_longer_way_without_holding_back() {
    let one_way = |t| if t < 3000 { 60 } else { 120 };
    let (_, slow) = run_over(12_000, (QUEUE, 3), Some(50), |_| 500_000.0, one_way);
    let first = slow_from(&slow, 3500) - slow_from(&slow, 4500);
    let late = slow_from(&slow, 6000);
    assert!(
        first == 1000 && late == 0,
        "slow for {first} ms, later for {late} ms"
    );
}

/// An application that stops is not told for ever that the way is slow.
#[test]
fn slow_ends_without_items() {
    let t = Instant::now();
    let ms = |n| t + Duration::from_millis(n);
    let mut p = new_pace(Duration::from_millis(50), t);
    for i in 0..24 {
        paced(&mut p, ms(0), SIZE, i, true);
    }
    for at in [40, 200, 360] {
        pace_credit(&mut p, ms(at), STEP);
    }
    assert_eq!(
        [361, 859, 860].map(|t| is_slow(&p, ms(t))),
        [true, true, false]
    );
    let half = Duration::from_millis(25);
    assert_eq!(
        [Duration::ZERO, half - Duration::from_nanos(1), half].map(|x| tells_slow(&p, ms(361), x)),
        [false, false, true]
    );
    p.holds = true; // now the sender itself lets less out, to see how long the way is
    assert!(!tells_slow(&p, ms(361), Duration::from_secs(1)));
    p.holds = false;
    for i in 0..8 {
        paced(&mut p, ms(1000), SIZE, i, true);
    }
    // those do not arrive
    assert_eq!(
        [1065, 1066, 9000].map(|t| is_slow(&p, ms(t))),
        [false, true, true]
    );
}

/// The library confirms 8 items at a time, another one may confirm more with one CREDIT.
#[test]
fn one_credit_for_all_while_the_sender_looks() {
    let start = Instant::now();
    let ms = Duration::from_millis;
    let (mut p, mut now) = (new_pace(ms(50), start), start);
    let send = |p: &mut Pace, now| {
        while p.sent.len() < 64 && may_pace(p, now) {
            paced(p, now, SIZE, 0, true);
        }
    };
    for _ in 0..40 {
        send(&mut p, now);
        now += ms(10);
        pace_credit(&mut p, now, STEP);
    }
    let looks = |p: &Pace| {
        let l = p.look.as_ref().filter(|l| l.forced && l.before > 0);
        l.is_some_and(|l| p.sent.len() >= l.before + 16)
    };
    while !looks(&p) {
        assert!(now - start < ms(30_000), "no look");
        send(&mut p, now);
        now += ms(5);
        if p.sent.len() >= 8 && now - p.sent[7].at >= ms(300) {
            pace_credit(&mut p, now, STEP);
        }
    }
    let all = p.sent.len() as u64;
    pace_credit(&mut p, now, all);
    assert_eq!(p.look.as_ref().map(|l| l.before), Some(0));
    assert!(may_pace(&p, now));
    send(&mut p, now);
    assert!(p.sent.len() >= 8, "{} under way", p.sent.len()); // the next CREDIT can come
}

/// Before the first look no CREDIT has come, so nothing can have waited.
#[test]
fn the_first_look_sees_a_longer_trip() {
    let t = Instant::now();
    let ms = |n| t + Duration::from_millis(n);
    let mut p = new_pace(Duration::from_millis(50), t);
    for i in 0..16 {
        paced(&mut p, ms(i / 8 * 250), SIZE, 0, false);
    }
    pace_credit(&mut p, ms(300), STEP); // 300 ms
    pace_credit(&mut p, ms(310), STEP); // 60 ms
    assert_eq!(p.longer, Some(Duration::from_millis(300)));
}

#[test]
fn only_what_may_still_be_the_best_is_kept() {
    let t = Instant::now();
    let mut p = new_pace(Duration::from_millis(50), t);
    for i in 0..80_000 {
        let at = t + Duration::from_micros(100) * i; // 10 a millisecond
        paced(&mut p, at, SIZE, 0, false);
        if i % 8 == 7 {
            pace_credit(&mut p, at + Duration::from_millis(5 + u64::from(i % 3)), 8);
        }
    }
    let kept = (p.trips.len(), p.rates.len(), p.lately.len());
    assert!(kept.0 < 5 && kept.1 < 50 && kept.2 < 400, "{kept:?}");
}

#[test]
fn which_credits_only_widen_the_window() {
    for (n, under_way, window, queue, only) in [
        (48, 10, 16, Some(64), true),
        (4, 10, 16, Some(24), true), // a queue of 24: two for 4
        (4, 10, 20, Some(24), true),
        (4, 10, 24, Some(24), false), // more than the queue
        (8, 10, 16, Some(24), false),
        (8, 7, 16, Some(24), true), // for more than are under way
        (8, 7, 16, Some(16), false),
        (0, 10, 16, Some(64), true),
        (48, 10, 16, None, true),
        (8, 10, 16, None, false),
        (16, 16, 16, Some(1), false),
    ] {
        let got = widens(n, under_way, window, queue);
        assert_eq!(
            got, only,
            "{n} with {under_way} of {window}, queue {queue:?}"
        );
    }
}

/// Items that were under way before the pace began are not confused with later ones.
#[test]
fn older_items_are_confirmed_first() {
    let t = Instant::now();
    let ms = |n| t + Duration::from_millis(n);
    let mut p = new_pace(Duration::from_millis(50), t);
    for i in 0..10 {
        paced(&mut p, ms(100), SIZE, 5 + i, true); // 5 were under way
    }
    pace_credit(&mut p, ms(110), STEP);
    assert_eq!((p.sent.len(), p.bytes), (7, 7 * SIZE));
    pace_credit(&mut p, ms(130), STEP);
    assert_eq!((p.sent.len(), p.bytes), (0, 0));
    assert_eq!(p.last_trip, Duration::from_millis(30));
}

/// The largest CREDIT a frame can carry.
const MAX_CREDIT: u64 = (1 << 53) - 1;

/// A receiver that gives credits without end and confirms late: the sender still keeps no more than a `queue` can have
/// under way, and goes on with the next CREDIT (FQ33).
#[test]
fn credits_without_end() {
    let mut now = Instant::now();
    let mut p = new_pace(Duration::MAX, now);
    assert_eq!(p.ahead, Duration::from_secs(60));
    let send = |p: &mut Pace, now| {
        for _ in 0..10_000 {
            if !may_pace(p, now) {
                break;
            }
            paced(p, now, SIZE, 0, true);
        }
        p.sent.len()
    };
    assert_eq!(send(&mut p, now), FIRST, "at first");
    now += Duration::from_secs(1);
    pace_credit(&mut p, now, FIRST as u64);
    assert_eq!(send(&mut p, now), MAX_FAST_QUEUE, "without a CREDIT");
    now += Duration::from_secs(1);
    pace_credit(&mut p, now, STEP);
    assert_eq!(p.sent.len(), MAX_FAST_QUEUE - 8);
    assert_eq!(send(&mut p, now), MAX_FAST_QUEUE, "and again");
}

/// Any CREDITs at any time: nothing breaks, the sender keeps little, and it goes on as soon as all is confirmed (FQ33).
#[test]
fn random_credits() {
    let mut x = 1_u32;
    let mut random = |n: u32| {
        // the same numbers in all three languages
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        x % n
    };
    let ms = |n: u32| Duration::from_millis(n.into());
    let mut most = 0;
    for run in 0..300 {
        let mut now = Instant::now();
        let mut p = new_pace(ms([0, 50, 1000, 100_000][random(4) as usize]), now);
        for _ in 0..500 {
            now += ms([0, 1, 3, 10, 40, 400][random(6) as usize]);
            let (offered, before) = (random(40), random(20));
            for i in 0..offered {
                if !may_pace(&p, now) {
                    break;
                }
                let size = 1 + random(1024) as usize;
                paced(&mut p, now, size, before.into(), i + 1 < offered);
            }
            tells_slow(&p, now, ms(random(100)));
            most = most.max(p.sent.len());
            if random(3) > 0 {
                let n = [0, 1, 7, 8, 9, 256, MAX_CREDIT][random(7) as usize];
                pace_credit(&mut p, now, n);
            }
            assert_eq!(p.sent.iter().map(|s| s.size).sum::<usize>(), p.bytes);
            let kept = (p.sent.len(), p.trips.len(), p.rates.len());
            let little = kept.0 <= MAX_FAST_QUEUE && kept.1 <= 500 && kept.2 <= 500;
            assert!(little, "run {run}: {kept:?}");
        }
        pace_credit(&mut p, now, MAX_CREDIT);
        for i in 0..LEAST {
            // so that the next CREDIT can come
            assert!(may_pace(&p, now), "run {run} stands still after {i}");
            paced(&mut p, now, SIZE, 0, true);
        }
    }
    assert!(most >= 100, "at most {most} under way, that tests little");
}
