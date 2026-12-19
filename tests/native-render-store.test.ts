import { expect, test } from "vitest";
import { lowerSemanticProgramToCore } from "../src/compiler/core/core-frontend.ts";
import { parseModule } from "../src/compiler/frontend/parser.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import type { SourceRecordReferences } from "../src/compiler/frontend/source-function-origins.ts";
import { compileConstructedCoreToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import { emitProgramTranslationUnits } from "../src/compiler/target/emit-program-image.ts";
import { nativeFunctionKeyOrigins } from "../src/compiler/target/native-function-key-origins.ts";
import type {
	NativeRenderRecord,
	NativeRenderStore,
	NativeRenderStoreCounts,
} from "../src/compiler/target/native-render-store.ts";
import type { ProgramImage } from "../src/compiler/target/program-image.ts";

interface KeyedBuild {
	readonly image: ProgramImage;
	readonly keys: ReadonlyArray<string | undefined>;
	readonly identities: ReadonlyArray<string | undefined>;
	readonly globals: ReadonlyMap<number, string>;
}

function build(source: string): KeyedBuild {
	const semantic = analyzeSourceAndRunSemanticAnalysis(
		source,
		"/native-render-store.mjs",
		parseModule(source),
	);
	let references: SourceRecordReferences | undefined;
	let keys: ReadonlyArray<string | undefined> = [];
	let identities: ReadonlyArray<string | undefined> = [];
	const image = compileConstructedCoreToProgramImage(
		() =>
			lowerSemanticProgramToCore(semantic, {
				sourceOrigins: {
					recordReferences: (recorded) => {
						references = recorded;
					},
				},
			}),
		{
			nativeFunctionKeys: {
				origins: (program) =>
					references === undefined
						? undefined
						: nativeFunctionKeyOrigins(program, references),
				identities: (received) => {
					identities = received;
				},
				receive: (received) => {
					keys = received;
				},
			},
		},
	);
	return { image, keys, identities, globals: references?.globals ?? new Map() };
}

/** An in-memory store over `records`, reporting the last emission attempt's counts. */
function memoryStore(
	keyed: KeyedBuild,
	records: Map<string, NativeRenderRecord>,
	keys = keyed.keys,
): NativeRenderStore & { counts?: NativeRenderStoreCounts } {
	const store: NativeRenderStore & { counts?: NativeRenderStoreCounts } = {
		keys,
		identities: keyed.identities,
		globals: keyed.globals,
		get: (key) => records.get(key),
		set: (key, record) => records.set(key, record),
		report: (counts) => {
			store.counts = counts;
		},
	};
	return store;
}

function emitted(keyed: KeyedBuild, store?: NativeRenderStore): string {
	return emitProgramTranslationUnits(
		keyed.image,
		store === undefined ? {} : { nativeRenderStore: store },
	)
		.map((unit) => unit.sourceChunks.join(""))
		.join("\n");
}

const program = `
	const prefix = "item:";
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

// An unrelated function and string literal ahead of everything, so later function,
// string and global numbers move. Source positions key by line and column, so the
// insertion keeps every line of the program in place.
const shifted = `function unrelated(value) { return value > 0 ? "shifted literal" : String(value); } globalThis.unrelatedResult = unrelated(1);${program}`;

test("restored renders after an ID-shifting edit emit the C of a build without the store", () => {
	const records = new Map<string, NativeRenderRecord>();
	const original = build(program);
	emitted(original, memoryStore(original, records));

	const edited = build(shifted);
	const store = memoryStore(edited, records);
	expect(emitted(edited, store)).toBe(emitted(edited));
	expect(store.counts!.restored).toBeGreaterThan(0);
});

test("a record under another function's key is rejected", () => {
	const records = new Map<string, NativeRenderRecord>();
	const keyed = build(program);
	emitted(keyed, memoryStore(keyed, records));

	// Every function looks up the record stored for another one, as if keys collided.
	const keys = keyed.keys;
	const collided = keys.map((_key, index) => keys[(index + 1) % keys.length]);
	const store = memoryStore(keyed, records, collided);
	expect(emitted(keyed, store)).toBe(emitted(keyed));
	expect(store.counts!.restored).toBe(0);
});
