//! Dates in UTC without a library: ISO 8601 out and in.

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Days since 1970-01-01 → (year, month, day) (proleptic Gregorian calendar).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = i64::from(m);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + i64::from(d) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// `2027-03-01T12:00:00.000Z` (like `Date.toISOString`).
pub fn iso_ms(ms: i64) -> String {
    let (days, rest) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    let (y, mo, d) = civil_from_days(days);
    format!(
        "{y:04}-{mo:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        rest / 3_600_000,
        rest / 60_000 % 60,
        rest / 1000 % 60,
        rest % 1000
    )
}

/// `2027-03-01T12:00:00Z`, without milliseconds.
pub fn iso_s(ms: i64) -> String {
    let s = iso_ms(ms);
    format!("{}Z", &s[..19])
}

fn num(s: &str) -> Option<u32> {
    (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .then(|| s.parse().ok())
        .flatten()
}

/// `2027-03-01` (midnight UTC), `2027-03-01T12:00`, `…:00`, `…:00.123`, with `Z` or
/// `+01:00`; without a zone the time counts as UTC.
pub fn parse_date_ms(s: &str) -> Option<i64> {
    let (date, time) = match s.split_once(['T', ' ']) {
        Some((d, t)) => (d, Some(t)),
        None => (s, None),
    };
    let mut ds = date.split('-');
    let (y, m, d) = (ds.next()?, ds.next()?, ds.next()?);
    if ds.next().is_some() || y.len() != 4 || m.len() != 2 || d.len() != 2 {
        return None;
    }
    let (y, m, d) = (num(y)? as i64, num(m)?, num(d)?);
    if !(1..=12).contains(&m) || d == 0 || d > 31 {
        return None;
    }
    let mut ms = days_from_civil(y, m, d) * 86_400_000;
    if civil_from_days(days_from_civil(y, m, d)) != (y, m, d) {
        return None;
    }
    let Some(t) = time else { return Some(ms) };
    let (clock, offset_min) = if let Some(c) = t.strip_suffix('Z') {
        (c, 0i64)
    } else if let Some(i) = t.rfind(['+', '-']) {
        let (c, z) = t.split_at(i);
        let sign = if z.starts_with('-') { -1 } else { 1 };
        let (h, mi) = z[1..].split_once(':')?;
        let (h, mi) = (
            num(h).filter(|_| h.len() == 2)?,
            num(mi).filter(|_| mi.len() == 2)?,
        );
        if h > 23 || mi > 59 {
            return None;
        }
        (c, sign * (i64::from(h) * 60 + i64::from(mi)))
    } else {
        (t, 0)
    };
    let (hms, frac) = match clock.split_once('.') {
        Some((a, f)) => (a, Some(f)),
        None => (clock, None),
    };
    let parts: Vec<&str> = hms.split(':').collect();
    if !(2..=3).contains(&parts.len()) || parts.iter().any(|p| p.len() != 2) {
        return None;
    }
    let h = num(parts[0])?;
    let mi = num(parts[1])?;
    let sec = parts.get(2).map(|x| num(x)).unwrap_or(Some(0))?;
    if h > 23 || mi > 59 || sec > 59 {
        return None;
    }
    ms += (i64::from(h) * 3600 + i64::from(mi) * 60 + i64::from(sec)) * 1000;
    if let Some(f) = frac {
        let digits: String = f.chars().take(3).collect();
        if f.is_empty() || !f.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        ms += i64::from(num(&format!("{digits:0<3}"))?);
    }
    Some(ms - offset_min * 60_000)
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAR_1: i64 = 1_803_859_200_000; // 2027-03-01T00:00:00Z

    #[test]
    fn iso_out() {
        assert_eq!(iso_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_ms(-1), "1969-12-31T23:59:59.999Z");
        assert_eq!(iso_ms(MAR_1 + 43_200_123), "2027-03-01T12:00:00.123Z");
        assert_eq!(iso_ms(1_835_395_200_000), "2028-02-29T00:00:00.000Z");
        assert_eq!(iso_ms(-11_670_998_400_000), "1600-02-29T00:00:00.000Z");
        assert_eq!(iso_ms(253_402_300_799_999), "9999-12-31T23:59:59.999Z");
        assert_eq!(iso_s(1_797_854_400_999), "2026-12-21T12:00:00Z");
    }

    #[test]
    fn dates_in() {
        assert_eq!(parse_date_ms("2027-03-01"), Some(MAR_1));
        assert_eq!(parse_date_ms("2027-03-01T12:00"), Some(MAR_1 + 43_200_000));
        assert_eq!(
            parse_date_ms("2027-03-01 12:00:00"),
            Some(MAR_1 + 43_200_000)
        );
        assert_eq!(
            parse_date_ms("2027-03-01T12:00:00Z"),
            Some(MAR_1 + 43_200_000)
        );
        assert_eq!(
            parse_date_ms("2027-03-01T12:00:00.123Z"),
            Some(MAR_1 + 43_200_123)
        );
        assert_eq!(
            parse_date_ms("2027-03-01T12:00:00.1Z"),
            Some(MAR_1 + 43_200_100)
        );
        assert_eq!(
            parse_date_ms("2027-03-01T12:00:00.12345"),
            Some(MAR_1 + 43_200_123)
        );
        assert_eq!(
            parse_date_ms("2027-03-01T11:00:00+01:00"),
            Some(1_803_895_200_000)
        );
        assert_eq!(
            parse_date_ms("2027-03-01T12:00:00-02:30"),
            Some(1_803_911_400_000)
        );
        assert_eq!(
            parse_date_ms("2027-03-01T00:30+01:00"),
            Some(MAR_1 - 1_800_000)
        );
        assert_eq!(parse_date_ms("2028-02-29"), Some(1_835_395_200_000));
        assert_eq!(parse_date_ms("1969-12-31T23:59:59.999Z"), Some(-1));
    }

    #[test]
    fn invalid_dates() {
        for s in [
            "",
            "abc",
            "2027",
            "2027-03",
            "2027-3-1",
            "27-03-01",
            "2027-03-01-02",
            "2027-00-01",
            "2027-13-01",
            "2027-03-00",
            "2027-03-32",
            "2027-02-29",
            "2027-04-31",
            "2027-03-01T",
            "2027-03-01T12",
            "2027-03-01T1:00",
            "2027-03-01T24:00",
            "2027-03-01T12:60",
            "2027-03-01T12:00:60",
            "2027-03-01T12:00:00:00",
            "2027-03-01T12:00:00.",
            "2027-03-01T12:00:00.1a",
            "2027-03-01T12:00:00X",
            "2027-03-01T12:00:00+0100",
            "2027-03-01T12:00:00+1:00",
            "2027-03-01T12:00:00+24:00",
            "2027-03-01T12:00:00+01:60",
            "2027-03-01T12:00:00+aa:00",
            "+027-03-01",
            "2027-03-01T+1:00:00",
            "２０２７-03-01",
        ] {
            assert_eq!(parse_date_ms(s), None, "{s}");
        }
    }

    #[test]
    fn round_trips() {
        let mut ms = -86_400_000 * 365 * 400;
        while ms < 86_400_000 * 365 * 400 {
            let s = iso_ms(ms);
            assert_eq!(parse_date_ms(&s), Some(ms), "{s}");
            assert_eq!(
                parse_date_ms(&iso_s(ms)),
                Some(ms.div_euclid(1000) * 1000),
                "{s}"
            );
            ms += 86_400_000 * 13 + 3_723_457;
        }
        let now = now_ms();
        assert_eq!(parse_date_ms(&iso_ms(now)), Some(now));
    }
}
