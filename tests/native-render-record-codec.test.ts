import { expect, test } from "vitest";
import type { NativeRenderRecord } from "../src/compiler/target/native-render-store.ts";
import {
	decodeNativeRenderRecord,
	NativeRenderBytes,
	writeNativeRenderRecord,
} from "../src/native-render-record-codec.ts";

function record(source: string, extra: Record<string, unknown> = {}): NativeRenderRecord {
	return {
		context: "context",
		shape: "shape",
		functions: [["stem", "identity"]],
		self: 0,
		raw: {
			source,
			sourceMap: [{ start: 0, end: 1, positions: [3, -4], precision: "region" }],
			...extra,
		} as unknown as NativeRenderRecord["raw"],
		reads: "reads",
		lookups: [[0, "all"]],
		references: "references",
		callees: "callees",
		tables: [],
	};
}

/** Each record's bytes as `flush` lays them out: back to back in one buffer. */
function encodeAll(records: ReadonlyArray<NativeRenderRecord>): Array<Uint8Array> {
	const out = new NativeRenderBytes();
	const lengths = records.map((value) => writeNativeRenderRecord(value, out));
	let at = 0;
	return lengths.map((length) => out.bytes.slice(at, (at += length)));
}

test("records encoded back to back decode to their own values", () => {
	const long = `static MalValue f(void) {\n${"    x += 1;\n".repeat(64)}}\n`;
	const records = [
		record(long, { declarationSymbols: new Set(["a", "b"]) }),
		record("short", { links: new Map([[1, { base: "string_base", identity: "s" }]]) }),
		record(long, { weight: 0.5, negative: -7, missing: undefined, none: null }),
	];
	expect(encodeAll(records).map((bytes) => decodeNativeRenderRecord(bytes))).toEqual(
		records,
	);
});

test("long strings and long keys survive repetition within one record", () => {
	const text = "é".repeat(300);
	const key = "k".repeat(300);
	const value = record(text, {
		copy: text,
		[key]: text,
		nested: { [key]: [text, text] },
	});
	const [bytes] = encodeAll([value]);
	expect(decodeNativeRenderRecord(bytes!)).toEqual(value);
});

test("a record that cannot be stored leaves the next one intact", () => {
	const out = new NativeRenderBytes();
	expect(() =>
		writeNativeRenderRecord(record("x", { instance: new (class Box {})() }), out),
	).toThrow();
	out.length = 0;
	const value = record("after");
	const length = writeNativeRenderRecord(value, out);
	expect(decodeNativeRenderRecord(out.bytes.slice(0, length))).toEqual(value);
});
