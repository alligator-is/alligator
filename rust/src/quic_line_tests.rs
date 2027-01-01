//! When datagrams say that their way is slow (PLANUNG FQ32); over a connection:
//! `datagrams_with_a_short_queue` in fast_beside_tests.rs. Same tests as in go/quic_line_test.go.

use super::*;

fn ms(n: u64) -> Duration {
    Duration::from_millis(n)
}

#[test]
fn stuck_again_and_again() {
    let start = Instant::now();
    // dropped every 20 ms until then, and once more; now; so many are noted
    for (name, until, again, now, stuck, noted) in [
        ("for a moment", 700, 700, 700, false, 8),
        ("for longer", 1100, 1100, 1100, true, 12),
        ("not any more", 1100, 1100, 1400, false, 12),
        ("once more", 100, 2000, 2000, true, 3),
        ("once more, much later", 100, 4000, 4000, false, 1),
    ] {
        let mut l = VecDeque::new();
        for at in (0..=until).step_by(20).chain([again]) {
            note_stuck(&mut l, start + ms(at));
        }
        assert_eq!(stays_stuck(&l, start + ms(now)), stuck, "{name}");
        assert_eq!(l.len(), noted, "{name}");
    }
}

/// Each of it alone also happens where the way is free.
#[test]
fn when_the_way_is_full() {
    let now = Instant::now();
    let (most, less) = (90_000, 40_000); // of 100 000
    // how much longer it takes, and when the last item went out
    for (late, last, fast, lost, stuck, slow) in [
        (60, 0, most, 0, true, true),
        (60, 0, most, 9000, false, true),
        (60, 0, most, 0, false, false),      // a longer way
        (40, 0, most, 9000, true, false),    // over radio
        (60, 0, less, 9000, true, false),    // beside an upload
        (60, 300, most, 9000, false, false), // nothing is sent any more
        (60, 300, most, 0, true, true),      // it is, but the way takes none
    ] {
        let counted = Counted {
            sent: 100_000,
            fast,
            lost,
            lost_packets: 9,
        };
        let l = Line {
            now: counted,
            before: VecDeque::from([(now - ms(500), Counted::default())]),
            fast_at: Some(now - ms(last)),
            late: ms(late),
        };
        assert_eq!(
            full_way(&l, now, stuck),
            slow,
            "{late} {last} {counted:?} {stuck}"
        );
    }
}

#[test]
fn what_went_out_in_the_last_moments() {
    let start = Instant::now();
    let counted = |(sent, fast, lost, lost_packets)| Counted {
        sent,
        fast,
        lost,
        lost_packets,
    };
    let now = start + ms(5000);
    // so long ago, and what was counted then; what is now; most of it is fast, much gets lost
    for (before, x, fast, many) in [
        (
            vec![(900, (1000, 0, 0, 0))],
            (61_000, 30_000, 3100, 3),
            true,
            true,
        ),
        (
            vec![(900, (1000, 0, 0, 0))],
            (61_000, 29_000, 2900, 3),
            false,
            false,
        ),
        (
            vec![(900, (1000, 0, 0, 0))],
            (21_000, 20_000, 2000, 2),
            true,
            false,
        ), // too few to say
        (
            vec![(5000, (0, 0, 0, 0)), (1000, (9000, 9000, 9000, 9))],
            (19_000, 9000, 9000, 9),
            false,
            false,
        ), // long ago
    ] {
        let l = before.iter().map(|(ago, c)| (now - ms(*ago), counted(*c)));
        let x = last_moments(&l.collect(), now, counted(x)).unwrap();
        assert_eq!((mostly_fast(x), loses_many(x)), (fast, many), "{x:?}");
    }
    assert!(last_moments(&VecDeque::new(), now, Counted::default()).is_none());
    let mut l = VecDeque::new();
    for i in 0..100 {
        note_line(&mut l, start + ms(i * 20), Counted::default());
    }
    let first = l[0].0 - start;
    assert!(
        l.len() <= 20 && (ms(800)..=ms(1000)).contains(&first),
        "{} kept, the first of {first:?}",
        l.len()
    );
}
