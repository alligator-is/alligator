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
	const bad = alligator.checkSchema(schema, v)
	if (bad) throw alligator.alligatorError("schema", alligator.schemaMessage(bad, place))
	return $typed(v, schema as $Schema) as T
}

//# $Schema
type $Schema = { t: string; items?: $Schema; values?: $Schema; fields?: { [key: string]: $Schema }; elems?: $Schema[] }

//# $typed
/** Floats that travel as integers become numbers again, and every map a `Map`. */
function $typed(v: alligator.Value, s: $Schema | undefined): unknown {
	if (s?.t === "float") return Number(v)
	if (s?.t === "array") return (v as alligator.Value[]).map((x) => $typed(x, s.items))
	if (s?.t === "tuple") return (v as alligator.Value[]).map((x, i) => $typed(x, s.elems?.[i]))
	if (s?.t === "union") return $typed(v, s.elems?.find((e) => !alligator.checkSchema(e as alligator.Value, v)))
	if (s?.t !== "map" && s?.t !== "struct") return v
	const entries: Array<[alligator.MapKey, alligator.Value]> = v instanceof Map ? [...v] : Object.entries(v as object)
	if (s.t === "map") return new Map(entries.map(([k, x]) => [k, $typed(x, s.values)]))
	return Object.fromEntries(entries.map(([k, x]) => [k, $typed(x, s.fields?.[String(k)])]))
}
