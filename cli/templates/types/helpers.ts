// What the file of `alligator types --lang ts` brings along, only the blocks it uses. The
// names start with $ because no function made from the name of a method does.
import * as alligator from "alligator"

//# Source Duplex
/** A running call: its items with `for await`, once, then its `result`. `break` cancels it. */
export type Source<Item, Result> = AsyncIterable<Item> & {
	/** The result after the last item; errors of the call as well. */
	readonly result: Promise<Result>
	/** Cancels the call. */
	cancel(): void
}

//# Duplex
/** A running call in both directions. */
export type Duplex<Input, Item, Result> = Source<Item, Result> & {
	/** Sends an item; waits while the other side takes no more. */
	send(value: Input): Promise<void>
	/** Ends the input. */
	close(): Promise<void>
}

//# $source
function $source<Item, Result>(call: alligator.SourceCall, item: alligator.Value, result: alligator.Value): Source<Item, Result> {
	return {
		get result() {
			return call.result.then((v) => $read<Result>(v, result, "result"))
		},
		cancel: () => call.cancel(),
		async *[Symbol.asyncIterator]() {
			for await (const v of call) yield $read<Item>(v, item, "item")
		},
	}
}

//# $duplex
function $duplex<Input, Item, Result>(call: alligator.DuplexCall, item: alligator.Value, result: alligator.Value): Duplex<Input, Item, Result> {
	const source = $source<Item, Result>(call, item, result)
	return Object.assign(source, { send: (v: Input) => call.send($value(v)), close: () => call.close() })
}

//# $values
async function* $values(input: Iterable<unknown> | AsyncIterable<unknown>): AsyncGenerator<alligator.Value> {
	for await (const v of input) yield $value(v)
}

//# $args
function $args(...args: unknown[]): alligator.Value[] {
	return $value(args) as alligator.Value[]
}

//# $value
/** Leaves out what is undefined: fields and the end of a list; in between it is null. */
function $value(v: unknown): alligator.Value {
	if (Array.isArray(v)) {
		const list: unknown[] = v.slice(0, v.findLastIndex((x) => x !== undefined) + 1)
		return list.map((x) => $value(x ?? null))
	}
	if (v instanceof Map) return new Map([...v].map(([k, x]) => [k, $value(x)]))
	if (typeof v !== "object" || v === null || v instanceof Uint8Array) return v as alligator.Value
	const fields = Object.entries(v).filter(([, x]) => x !== undefined)
	return Object.fromEntries(fields.map(([k, x]) => [k, $value(x)]))
}

//# $read
/** Checks what the node sent; it may be another version of it, or not honest. */
function $read<T>(v: alligator.Value, schema: alligator.Value, place: string): T {
	const [value] = $typed(v, schema as $Schema)
	const bad = alligator.checkSchema(schema, value)
	if (bad) throw alligator.alligatorError("schema", alligator.schemaMessage(bad, place))
	return value as T
}

//# $Schema
type $Schema = { t: string; items?: $Schema; values?: $Schema; fields?: { [key: string]: $Schema }; elems?: $Schema[] }

//# $typed
/**
 * The value as the types of this file have it, and how much of it was left out: fields of a
 * struct and elements at the end of a tuple that a newer version of the node has added. A
 * union takes the form that fits and leaves out the least. Floats that travel as integers
 * become numbers again, and every map a `Map`.
 */
function $typed(v: alligator.Value, s: $Schema | undefined): [value: alligator.Value, left: number] {
	let left = 0
	const inner = (x: alligator.Value, s: $Schema | undefined) => {
		const [value, n] = $typed(x, s)
		left += n
		return value
	}
	if (s?.t === "float" && typeof v === "bigint") return [Number(v), 0]
	if (s?.t === "union") {
		let best: [alligator.Value, number] | undefined
		for (const form of s.elems ?? []) {
			const typed = $typed(v, form)
			if ((!best || typed[1] < best[1]) && !alligator.checkSchema(form, typed[0])) best = typed
		}
		return best ?? [v, 0]
	}
	if (Array.isArray(v)) {
		if (s?.t === "array") return [v.map((x) => inner(x, s.items)), left]
		if (s?.t !== "tuple") return [v, 0]
		const elems = s.elems ?? []
		const list = v.slice(0, elems.length).map((x, i) => inner(x, elems[i]))
		return [list, left + v.length - list.length]
	}
	if ((s?.t !== "map" && s?.t !== "struct") || typeof v !== "object" || v === null || v instanceof Uint8Array) return [v, 0]
	const entries: Array<[alligator.MapKey, alligator.Value]> = v instanceof Map ? [...v] : Object.entries(v)
	if (s.t === "map") return [new Map(entries.map(([k, x]) => [k, inner(x, s.values)])), left]
	// other keys than texts are no struct
	if (entries.some(([k]) => typeof k !== "string")) return [v, 0]
	const fields = new Map(Object.entries(s.fields ?? {}))
	const known = entries.filter(([k]) => fields.has(k as string)).map(([k, x]) => [k, inner(x, fields.get(k as string))])
	return [Object.fromEntries(known), left + entries.length - known.length]
}
