/**
 * When a node publishes its entries in the DHT (SPEC 2.4, PLANUNG DH13, DB11), without network,
 * clock and randomness:
 *
 * - The entry of today goes out at once, after `DHT_PUBLISH_MS` again, and at once when the
 *   addresses have changed.
 * - From 23:00 UTC the entry of tomorrow goes out too, at a random time before midnight, never
 *   together with the one of today: nothing shows that the two belong together.
 * - If no server has taken an entry, it goes out again after 1, 2, 4 … 10 min.
 *
 * Same in Go (`dht_schedule.go`) and Rust (`dht_schedule.rs`), checked with
 * vectors/dht-search.json.
 */

/** An entry goes out again after ¾ of its `ttl`. */
export const DHT_PUBLISH_MS = 2_700_000;
/** First and longest waiting time after a failure of publishing. */
export const DHT_RETRY_MIN_MS = 60_000;
export const DHT_RETRY_MAX_MS = 600_000;
/** First waiting time when no start contact has answered: in a network that starts all at once, they may only be a little late. */
export const DHT_START_RETRY_MS = 5_000;
const DAY_MS = 86_400_000;
/** The entry of tomorrow goes out in the last hour of a day; yesterday is searched in the first one. */
export const DHT_DAY_OVERLAP_MS = 3_600_000;

/** The days with an entry of the node: when it goes out next, failures in a row, whether it is out. */
export type DhtSchedule = Map<number, { due: number; fails: number; out: boolean }>;

/** Waiting time after `fails` failures in a row (from 1): 1, 2, 4, 8, 10, 10 … min. */
export const dhtRetryMs = (fails: number): number => Math.min(DHT_RETRY_MIN_MS * 2 ** Math.min(fails - 1, 10), DHT_RETRY_MAX_MS);

/** Waiting time after `fails` attempts in a row without a start contact (from 1): 5, 10, 20, 40 s … 10 min. */
export const dhtStartRetryMs = (fails: number): number => Math.min(DHT_START_RETRY_MS * 2 ** Math.min(fails - 1, 10), DHT_RETRY_MAX_MS);

/** Day of the DHT: `floor(Unix time / 86400)`. */
export const dhtDay = (nowMs: number): number => Math.floor(nowMs / DAY_MS);

/** The days under whose keys a search looks: today, in the first hour also yesterday. */
export function dhtSearchDays(nowMs: number): number[] {
	const day = dhtDay(nowMs);
	return nowMs - day * DAY_MS < DHT_DAY_OVERLAP_MS ? [day, day - 1] : [day];
}

/** A time until midnight, `random` in [0, 1). */
const beforeMidnight = (nowMs: number, random: number) => nowMs + Math.floor(random * ((dhtDay(nowMs) + 1) * DAY_MS - nowMs));

/** The day whose entry has to go out now, one at a time; undefined: none. `random` in [0, 1). */
export function dhtScheduleDue(s: DhtSchedule, nowMs: number, random: number): number | undefined {
	const today = dhtDay(nowMs);
	const late = (today + 1) * DAY_MS - nowMs <= DHT_DAY_OVERLAP_MS;
	const days = late ? [today, today + 1] : [today];
	for (const day of s.keys()) if (!days.includes(day)) s.delete(day);
	if (!s.has(today)) s.set(today, { due: nowMs, fails: 0, out: false });
	if (late && !s.has(today + 1)) s.set(today + 1, { due: beforeMidnight(nowMs, random), fails: 0, out: false });
	return days.find((day) => {
		const e = s.get(day)!;
		// nothing waits longer than an hour: the clock was set back
		return e.due <= nowMs || e.due > nowMs + DHT_DAY_OVERLAP_MS;
	});
}

/** The entry of a day went out; `ok`: at least one server has taken it. */
export function dhtScheduleDone(s: DhtSchedule, day: number, nowMs: number, ok: boolean): void {
	const e = s.get(day);
	if (!e) return;
	e.fails = ok ? 0 : e.fails + 1;
	e.out ||= ok;
	e.due = nowMs + (ok ? DHT_PUBLISH_MS : dhtRetryMs(e.fails));
}

/** The addresses have changed: today's entry goes out at once, tomorrow's, if it is out, at another random time. */
export function dhtScheduleChanged(s: DhtSchedule, nowMs: number, random: number): void {
	const today = dhtDay(nowMs);
	const a = s.get(today);
	if (a) s.set(today, { ...a, due: nowMs, fails: 0 });
	const b = s.get(today + 1);
	if (b?.out) s.set(today + 1, { ...b, due: beforeMidnight(nowMs, random), fails: 0 });
}
