import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, expect, test } from "vitest";
import { lowerSemanticProgramToCore } from "../src/compiler/core/core-frontend.ts";
import { parseModule } from "../src/compiler/frontend/parser.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { compileConstructedCoreToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import { emitProgramTranslationUnits } from "../src/compiler/target/emit-program-image.ts";
import type { NativeRenderRecord } from "../src/compiler/target/native-render-store.ts";
import type { ProgramImage } from "../src/compiler/target/program-image.ts";
import {
	nativeRenderKeyRequest,
	openNativeRenderCache,
} from "../src/native-render-cache.ts";
import type { NativeRenderCache, NativeRenderKeys } from "../src/native-render-cache.ts";

const directories: Array<string> = [];

afterEach(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

function storeDirectory(): string {
	const directory = mkdtempSync(path.join(tmpdir(), "maligator-render-cache-"));
	directories.push(directory);
	return directory;
}

function build(source: string): { image: ProgramImage; keys: NativeRenderKeys } {
	const semantic = analyzeSourceAndRunSemanticAnalysis(
		source,
		"/native-render-cache.mjs",
		parseModule(source),
	);
	const keys = nativeRenderKeyRequest();
	const image = compileConstructedCoreToProgramImage(
		() =>
			lowerSemanticProgramToCore(semantic, {
				sourceOrigins: { recordReferences: keys.request.references! },
			}),
		{ nativeFunctionKeys: keys.request },
	);
	return { image, keys: keys.result()! };
}

/** Emits with a store opened over `directory`, as a fresh process would, then flushes. */
function emitWithStore(
	built: ReturnType<typeof build>,
	directory: string,
): { text: string; store: NativeRenderCache } {
	const store = openNativeRenderCache({ directory, ...built.keys });
	const text = emitted(built.image, store);
	store.flush();
	return { text, store };
}

function emitted(image: ProgramImage, store?: NativeRenderCache): string {
	return emitProgramTranslationUnits(
		image,
		store === undefined ? {} : { nativeRenderStore: store },
	)
		.map((unit) => unit.sourceChunks.join(""))
		.join("\n");
}

const program = `
	const prefix = "item:\\ud800";
	function square(x) { return x * x; }
	function label(value) { return prefix + String(square(value)); }
	function scaled(k) { return (x) => square(x) * k; }
	export function main(values) {
		const triple = scaled(3);
		let text = "";
		for (const value of values) text += label(value) + triple(value);
		globalThis.counter = (globalThis.counter ?? 0) + 1;
		return text;
	}
`;

// Moves later function, string and global numbers while keeping every line in place.
const shifted = `function unrelated(value) { return value > 0 ? "shifted literal" : String(value); } globalThis.unrelatedResult = unrelated(1);${program}`;

function segments(directory: string): Array<string> {
	return readdirSync(directory)
		.filter((name) => name.endsWith(".seg"))
		.map((name) => path.join(directory, name));
}

test("a reopened store restores renders after an ID-shifting edit and emits the same C", () => {
	const directory = storeDirectory();
	emitWithStore(build(program), directory);

	const edited = build(shifted);
	const { text, store } = emitWithStore(edited, directory);
	expect(text).toBe(emitted(edited.image));
	expect(store.stats().counts!.restored).toBeGreaterThan(0);
	expect(store.stats().damaged).toBe(0);
});

test("callers of a function whose body changed restore when what they read about it recurs", () => {
	const directory = storeDirectory();
	const original = build(program);
	const cold = emitWithStore(original, directory).store.stats();

	const edited = build(program.replace("return x * x;", "return x * x + 1;"));
	const before = new Set(original.keys.keys);
	const changed = edited.keys.keys.filter((key) => key !== undefined && !before.has(key));
	const { text, store } = emitWithStore(edited, directory);
	expect(text).toBe(emitted(edited.image));
	expect(changed.length).toBeGreaterThan(0);
	expect(store.stats().counts!.restored).toBe(cold.written - changed.length);
});

test("a render that names a function whose symbol moved to another function emits the same C", () => {
	const directory = storeDirectory();
	const helpers = (firstName: string) => `
		function first() { function ${firstName}(x) { return x + 1; } return ${firstName}; }
		function second() { function helper(x) { return x * 2; } return helper; }
		globalThis.out = [first()(1), second()(2)];
	`;
	emitWithStore(build(helpers("helpex")), directory);

	// Symbols number functions of one name per file in order, so the renamed helper
	// takes the symbol of the one \`second\` returns, whose own key recurs.
	const edited = build(helpers("helper"));
	const { text, store } = emitWithStore(edited, directory);
	expect(text).toBe(emitted(edited.image));
	expect(store.stats().counts!.restored).toBeGreaterThan(0);
});

test("damaged and truncated records are misses and the C stays exact", () => {
	const directory = storeDirectory();
	const original = build(program);
	const cold = emitWithStore(original, directory).store.stats();
	expect(cold.written).toBeGreaterThan(1);
	const [segment] = segments(directory);
	const bytes = readFileSync(segment!);
	// Flip one byte in every record, ahead of the table of contents at the end.
	const records = bytes.length - 16 - cold.written * 24;
	for (let offset = 0; offset < records; offset += 97) bytes[offset]! ^= 0x5a;
	writeFileSync(segment!, bytes);

	const damaged = emitWithStore(original, directory);
	expect(damaged.text).toBe(emitted(original.image));
	expect(damaged.store.stats().damaged).toBeGreaterThan(0);
	expect(damaged.store.stats().counts!.restored).toBe(0);

	for (const file of segments(directory)) {
		const whole = readFileSync(file);
		writeFileSync(file, whole.subarray(0, Math.floor(whole.length / 2)));
	}
	const truncated = emitWithStore(original, directory);
	expect(truncated.text).toBe(emitted(original.image));
	expect(truncated.store.stats().counts!.restored).toBe(0);
});

function record(name: string): NativeRenderRecord {
	return {
		context: name,
		shape: "shape",
		functions: [["stem", "identity"]],
		self: 0,
		raw: null,
		reads: "",
		lookups: [],
		references: "",
		callees: "",
		tables: [],
	};
}

test("compaction folds the segments into one that keeps every record a build used", () => {
	const directory = storeDirectory();
	const keys = Array.from({ length: 12 }, (_, index) =>
		index.toString(16).padStart(16, "0"),
	);
	for (const [round, key] of keys.entries()) {
		const store = openNativeRenderCache({
			directory,
			keys,
			identities: [],
			globals: new Map(),
		});
		for (const earlier of keys.slice(0, round))
			expect(store.get(earlier)?.context).toBe(earlier);
		store.set(key, record(key));
		store.flush();
		expect(segments(directory).length).toBeLessThanOrEqual(8);
	}
	const store = openNativeRenderCache({
		directory,
		keys,
		identities: [],
		globals: new Map(),
	});
	expect(keys.map((key) => store.get(key)?.context)).toEqual(keys);
});
