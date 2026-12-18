import { expect, test } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { CoreEditor } from "../src/compiler/core/core-editor.ts";
import { lowerSemanticProgramToCore } from "../src/compiler/core/core-frontend.ts";
import { coreFunctionDerivations } from "../src/compiler/core/core-function-derivations.ts";
import { CoreFunctionRecordSymbols } from "../src/compiler/core/core-function-record-symbols.ts";
import { CORE_RECORD_OWN_DATA_EFFECT_FACT } from "../src/compiler/core/core-internal-attributes.ts";
import type { CoreFunctionStore } from "../src/compiler/core/core-store.ts";
import {
	encodeCoreSymbolicFunctionRecord,
	restoreCoreSymbolicFunctionRecord,
} from "../src/compiler/core/core-symbolic-function-record.ts";
import { optimizeCore } from "../src/compiler/core/optimize.ts";
import { parseModule, parseScript } from "../src/compiler/frontend/parser.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import type { SourceRecordReferences } from "../src/compiler/frontend/source-function-origins.ts";
import {
	compilerProgramFactsFromConfig,
	programClosureCertificate,
	withProgramClosure,
} from "../src/compiler/shared/compiler-facts.ts";

const revisionInputs = {
	optionsFingerprint: "fixture-options",
	environmentFingerprint: "fixture-environment",
};

function construct(
	source: string,
	goal: "module" | "script" = "module",
	root = "/a",
	profile = false,
) {
	const file = `${root}/entry.js`;
	const parsed =
		goal === "module" ? parseModule(source) : parseScript(source, { strict: false });
	let references: SourceRecordReferences | undefined;
	const { program } = lowerSemanticProgramToCore(
		analyzeSourceAndRunSemanticAnalysis(source, file, parsed),
		{
			sourceOrigins: {
				moduleKeys: new Map([[file, "application/entry.js"]]),
				profile,
				recordReferences(value) {
					references = value;
				},
			},
		},
	);
	program.finalizeConstructionGeneration();
	if (references === undefined) throw new Error("Missing lowering references");
	const capturedReferences = references;
	const find = (name: string) => {
		for (const id of program.functionIds()) {
			const fn = program.function(id);
			if (program.stringConstantText(fn.metadata.nameStringIndex) === name) return fn;
		}
		throw new Error(`Missing fixture function ${name}`);
	};
	const findSource = (text: string) => {
		const matches = [...program.functionIds()].filter((id) => {
			const origin = capturedReferences.functions.get(id);
			return (
				origin?.status === "known" &&
				origin.key.endsWith('"body"]') &&
				origin.contents.slice(origin.start, origin.end) === text
			);
		});
		if (matches.length === 0) throw new Error(`Missing fixture function ${text}`);
		return matches.map((id) => program.function(id));
	};
	return {
		program,
		find,
		findSource,
		get symbols() {
			return new CoreFunctionRecordSymbols(program, capturedReferences);
		},
	};
}

type Fixture = ReturnType<typeof construct>;

/** Saves the `copy`th function with source `text` and restores it into `edited`. */
function restoreEdited(before: Fixture, edited: Fixture, text: string, copy = 0) {
	const saved = encodeCoreSymbolicFunctionRecord(
		before.symbols,
		before.findSource(text)[copy]!.functionRecord(),
		revisionInputs,
	);
	if (saved.kind !== "encoded") throw new Error(JSON.stringify(saved));
	const fresh = edited.findSource(text)[copy]!;
	const restored = restoreCoreSymbolicFunctionRecord(
		edited.symbols,
		saved.bytes,
		revisionInputs,
	);
	if (restored.kind !== "restored") throw new Error(JSON.stringify(restored));
	return {
		rebuilt: edited.program.rebuildFunctionRecord(restored.record).functionRecord(),
		fresh: fresh.functionRecord(),
	};
}

function encode(fixture: Fixture, name: string) {
	const result = encodeCoreSymbolicFunctionRecord(
		fixture.symbols,
		fixture.find(name).functionRecord(),
		revisionInputs,
	);
	if (result.kind !== "encoded") throw new Error(JSON.stringify(result));
	return result;
}

const literals = `[${Array.from({ length: 48 }, (_, index) => JSON.stringify(`witness-${index}`)).join(",")}, 123456n]`;
const reader = `
	const total = 17n;
	function make(tag) {
		const prefix = "caught";
		function read(value) {
			switch (value) {
				case "print": return tag\`hello \${prefix}\`;
				case "data": return ${literals};
				default: return [total, prefix, 29n];
			}
		}
		return read;
	}
	globalThis.keep = make;
`;

test("rebuilds the same store after decoding symbolic strings, captures, template words and positions", () => {
	const fixture = construct(reader);
	const original = fixture.find("read").functionRecord();
	const restored = restoreCoreSymbolicFunctionRecord(
		fixture.symbols,
		encode(fixture, "read").bytes,
		revisionInputs,
	);
	expect(restored.kind).toBe("restored");
	if (restored.kind !== "restored") throw new Error(JSON.stringify(restored));
	expect(
		fixture.program.rebuildFunctionRecord(restored.record).functionRecord(),
	).toStrictEqual(original);
});

test("rebuilds the current store after an unrelated function and string shift program IDs", () => {
	const source = construct(reader);
	const edited = construct(
		`function added() { return ["inserted", 19n]; } globalThis.added = added;\n${reader}`,
		"module",
		"/b",
	);
	const original = source.find("read");
	const fresh = edited.find("read");
	expect(original.id).not.toBe(fresh.id);
	expect(source.program.stringConstantSlot("print", "first")).not.toBe(
		edited.program.stringConstantSlot("print", "first"),
	);
	expect(source.program.bigintConstantSlot("123456")).not.toBe(
		edited.program.bigintConstantSlot("123456"),
	);
	const persisted = encode(source, "read");
	const restored = restoreCoreSymbolicFunctionRecord(
		edited.symbols,
		persisted.bytes,
		revisionInputs,
		encode(edited, "read").revision,
	);
	expect(restored.kind).toBe("restored");
	if (restored.kind !== "restored") throw new Error(JSON.stringify(restored));
	expect(
		edited.program.rebuildFunctionRecord(restored.record).functionRecord(),
	).toStrictEqual(fresh.functionRecord());
});

test("reports the referenced capture removed from its lexical owner", () => {
	const source = `
		function createReader() {
			const kept = 17;
			function read() { return kept; }
			return read;
		}
		globalThis.keep = createReader;
	`;
	const edited = construct(
		source.replace("const kept = 17;", "").replace("return kept;", "return 17;"),
	);
	expect(
		restoreCoreSymbolicFunctionRecord(
			edited.symbols,
			encode(construct(source), "read").bytes,
			revisionInputs,
		),
	).toMatchObject({
		kind: "rejected",
		reference: "captured-binding",
		reason: "missing-reference",
	});
});

test("reports the referenced global binding renamed in the module", () => {
	const edited = construct(reader.replaceAll("total", "tally"));
	expect(
		restoreCoreSymbolicFunctionRecord(
			edited.symbols,
			encode(construct(reader), "read").bytes,
			revisionInputs,
		),
	).toMatchObject({
		kind: "rejected",
		reference: "global",
		reason: "missing-reference",
	});
});

test("rebuilds the returned record key fact and its proof digest after string IDs shift", () => {
	const addProof = (fixture: Fixture) => {
		const editor = CoreEditor.open(fixture.program, fixture.find("read").id);
		const key = fixture.program.stringConstantSlot("print", "first");
		if (key === undefined) throw new Error("Missing returned record key");
		const fact = editor.addFact({
			kind: CORE_RECORD_OWN_DATA_EFFECT_FACT,
			value: key,
			claims: [],
			obligations: [],
			validity: { kind: "summary", digest: `${CORE_RECORD_OWN_DATA_EFFECT_FACT}:${key}` },
			origin: "fixture",
		});
		editor.commit();
		return fact;
	};
	const before = construct(reader);
	addProof(before);
	const edited = construct(`function spare() { return "shift"; }\n${reader}`);
	const fact = addProof(edited);
	const restored = restoreCoreSymbolicFunctionRecord(
		edited.symbols,
		encode(before, "read").bytes,
		revisionInputs,
	);
	expect(restored.kind).toBe("restored");
	if (restored.kind !== "restored") throw new Error(JSON.stringify(restored));
	expect(edited.program.rebuildFunctionRecord(restored.record).fact(fact)).toStrictEqual(
		edited.find("read").fact(fact),
	);
});

test("rebuilds a private name after its enclosing function allocates a different capture slot", () => {
	const source = `
		function build() {
			class Box {
				#secret = 42;
				read() { return this.#secret; }
			}
			return Box;
		}
		globalThis.keep = build;
	`;
	const before = construct(source);
	const edited = construct(
		source.replace(
			"class Box",
			`
		class Spare {
			#additional = 8;
			peek() { return this.#additional; }
		}
		globalThis.spare = Spare;
		class Box
	`,
		),
	);
	const original = before.find("read");
	const fresh = edited.find("read");
	const slot = (fn: typeof original) => {
		const load = [...fn.instructionIds()].find(
			(id) =>
				fn.instructionKind(id) === "operation" &&
				fn.instructionOpcodeName(id) === "loadCaptured",
		);
		if (load === undefined) throw new Error("Missing private name capture");
		return fn.instructionAttributes(load).index;
	};
	expect(slot(fresh)).not.toBe(slot(original));
	const restored = restoreCoreSymbolicFunctionRecord(
		edited.symbols,
		encode(before, "read").bytes,
		revisionInputs,
	);
	expect(restored.kind).toBe("restored");
	if (restored.kind !== "restored") throw new Error(JSON.stringify(restored));
	expect(
		edited.program.rebuildFunctionRecord(restored.record).functionRecord(),
	).toStrictEqual(fresh.functionRecord());
});

test("rebuilds a profiled call after another declaration shifts the call-site table", () => {
	const source =
		"function reader(call) { return call('message'); } globalThis.keep = reader;";
	const before = construct(source, "module", "/a", true);
	const edited = construct(
		`function spare(call) { return call('separate'); }\n${source}`,
		"module",
		"/b",
		true,
	);
	const original = before.find("reader").functionRecord();
	const fresh = edited.find("reader").functionRecord();
	const site = (record: typeof original) =>
		record.columns.instructionPayload.find(
			(attributes) => attributes?.sourceCall !== undefined,
		)?.sourceCall;
	expect(site(original)).toBeTypeOf("number");
	expect(site(fresh)).toBeTypeOf("number");
	expect(site(original)).not.toBe(site(fresh));
	const restored = restoreCoreSymbolicFunctionRecord(
		edited.symbols,
		encode(before, "reader").bytes,
		revisionInputs,
	);
	expect(restored.kind).toBe("restored");
	if (restored.kind !== "restored") throw new Error(JSON.stringify(restored));
	expect(
		edited.program.rebuildFunctionRecord(restored.record).functionRecord(),
	).toStrictEqual(fresh);
});

test("rejects a declaration that has two candidates in the current lexical owner", () => {
	const source = "function select() { return 1; } globalThis.keep = select;";
	const edited = construct(`function select() { return 2; } ${source}`, "script");
	expect(
		restoreCoreSymbolicFunctionRecord(
			edited.symbols,
			encode(construct(source, "script"), "select").bytes,
			revisionInputs,
		),
	).toMatchObject({
		kind: "rejected",
		field: "function",
		reference: "function",
		reason: "ambiguous-origin",
	});
});

test("rebuilds an unnamed callback after a sibling callback takes the same role", () => {
	const callback = "(x) => x + 1";
	const before = construct(
		`globalThis.keep = function run(list) { return (list ?? []).map(${callback}); };`,
	);
	const edited = construct(
		`globalThis.keep = function run(list) {
			if (list === null) return (list ?? []).map((x) => x * 3);
			return (list ?? []).map(${callback});
		};`,
	);
	const { rebuilt, fresh } = restoreEdited(before, edited, callback);
	expect(rebuilt).toStrictEqual(fresh);
});

test("rebuilds the later of two identical callbacks after an unrelated edit", () => {
	const callback = "(x) => x.id";
	const source = `globalThis.keep = function ids(rows) {
		const out = [];
		out.push(rows.map(${callback}));
		out.push(rows.map(${callback}));
		return out;
	};`;
	const edited = construct(`globalThis.added = () => "first";
${source}`);
	const { rebuilt, fresh } = restoreEdited(construct(source), edited, callback, 1);
	expect(rebuilt).toStrictEqual(fresh);
});

test("rebuilds a closure over a loop binding when another loop declares the same name", () => {
	const source = `globalThis.keep = function collect(rows) {
		const readers = [];
		for (const row of rows) readers.push(() => row.left);
		for (const row of rows) readers.push(() => row.right);
		return readers;
	};`;
	const edited = construct(`globalThis.added = () => "first";
${source}`);
	const { rebuilt, fresh } = restoreEdited(construct(source), edited, "() => row.right");
	expect(rebuilt).toStrictEqual(fresh);
});

test("rebuilds a constructor's inlined field initializer after a member is added above the field", () => {
	const source = `class Cache {
		entries = new Map();
		constructor(limit) { this.limit = limit; }
	}
	globalThis.keep = Cache;`;
	const edited = construct(
		source.replace("entries =", "describe() { return 'cache'; } entries ="),
	);
	const constructor = "(limit) { this.limit = limit; }";
	const { rebuilt, fresh } = restoreEdited(construct(source), edited, constructor);
	expect(rebuilt).toStrictEqual(fresh);
});

test.each([
	["direct eval", "function inspect(source) { return eval(source); }"],
	["with", "function inspect(object) { with (object) { return 7; } }"],
])("rejects a function that uses %s", (_, source) => {
	const fixture = construct(`${source} globalThis.keep = inspect;`, "script");
	expect(
		encodeCoreSymbolicFunctionRecord(
			fixture.symbols,
			fixture.find("inspect").functionRecord(),
			revisionInputs,
		),
	).toMatchObject({
		kind: "rejected",
		field: "function",
		reference: "function",
		reason: "dynamic-scope",
	});
});

test("keeps a declaration origin across body revisions", () => {
	const before = encode(construct(reader), "read");
	const after = encode(construct(reader.replace('"print"', '"graph"')), "read");
	expect(after.origin).toBe(before.origin);
	expect(after.revision).not.toBe(before.revision);
});

test("ignores store counters when computing the post-barrier revision", () => {
	const fixture = construct(reader);
	const record = fixture.find("read").functionRecord();
	const result = encodeCoreSymbolicFunctionRecord(
		fixture.symbols,
		{
			...record,
			versions: { ...record.versions, cfg: record.versions.cfg + 1 },
			featureVersion: record.featureVersion + 2,
			liveUseVisits: 17,
		},
		revisionInputs,
	);
	expect(result).toMatchObject({
		kind: "encoded",
		revision: encode(fixture, "read").revision,
	});
});

test("rejects reuse under a different compilation environment", () => {
	const fixture = construct(reader);
	expect(
		restoreCoreSymbolicFunctionRecord(fixture.symbols, encode(fixture, "read").bytes, {
			...revisionInputs,
			environmentFingerprint: "different-world",
		}),
	).toMatchObject({
		kind: "rejected",
		reference: "revision",
		reason: "revision-mismatch",
	});
});

test("rebuilds inlined source locations and their caller chain in the current program", () => {
	const source = `
		function target(value) { return value(); }
		function reader(thunk) { return thunk(); }
		globalThis.keep = [target, reader];
	`;
	const addInlinePosition = (fixture: Fixture) => {
		const target = fixture.find("target");
		const readerFn = fixture.find("reader");
		const first = [...target.instructionIds()].find(
			(id) => target.instructionSourcePosition(id) !== undefined,
		)!;
		const second = [...readerFn.instructionIds()].find(
			(id) =>
				readerFn.instructionKind(id) === "operation" &&
				readerFn.instructionSourcePosition(id) !== undefined,
		)!;
		const callee = fixture.program.sourcePositionAt(
			target.instructionSourcePosition(first)!,
		)!;
		const caller = readerFn.instructionSourcePosition(second)!;
		const editor = CoreEditor.open(fixture.program, readerFn.id);
		const position = editor.appendSourcePositions([
			{
				...callee,
				inlinedFunctionIndex: target.id,
				callerPosId: caller,
			},
		]);
		const opcode = fixture.program.registry.byId(
			readerFn.instructionOpcode(second),
		).opcode;
		const start = readerFn.kernel.instructionOperandStart(second);
		const operands = Array.from(
			{ length: readerFn.kernel.instructionOperandCount(second) },
			(_, index) => readerFn.kernel.operandAt(start + index),
		);
		editor.replaceInstruction(second, opcode, operands, {
			attributes: readerFn.instructionAttributes(second),
			sourcePosition: position,
		});
		editor.commit();
	};
	const before = construct(source);
	addInlinePosition(before);
	const edited = construct(`globalThis.added = () => "first";\n${source}`);
	addInlinePosition(edited);
	const restored = restoreCoreSymbolicFunctionRecord(
		edited.symbols,
		encode(before, "reader").bytes,
		revisionInputs,
	);
	expect(restored.kind).toBe("restored");
	if (restored.kind !== "restored") throw new Error(JSON.stringify(restored));
	expect(
		edited.program.rebuildFunctionRecord(restored.record).functionRecord().columns
			.instructionSourcePosition,
	).toStrictEqual(
		edited.find("reader").functionRecord().columns.instructionSourcePosition,
	);
});

/**
 * Optimizes a closed-world module up to its first primary dispatch, where optimizer-
 * created helpers exist next to the constructed functions.
 */
function optimizeToPrimaryBarrier(source: string) {
	const file = "/a/entry.js";
	const facts = compilerProgramFactsFromConfig(
		resolveBuildConfig({ engine: { eval: false, realms: false, primordials: "locked" } }),
	);
	let references: SourceRecordReferences | undefined;
	const compilation = lowerSemanticProgramToCore(
		analyzeSourceAndRunSemanticAnalysis(source, file, parseModule(source)),
		{
			facts: withProgramClosure(
				facts,
				programClosureCertificate({ kind: "whole-program", entry: file }, [], []),
			),
			sourceOrigins: {
				moduleKeys: new Map([[file, "application/entry.js"]]),
				profile: false,
				recordReferences(value) {
					references = value;
				},
			},
		},
	);
	const barrier = new Error("first primary dispatch");
	try {
		optimizeCore(compilation, {
			mode: "full",
			primaryExecution: {
				mode: "inline",
				roundTripRecord() {
					throw barrier;
				},
			},
		});
		throw new Error("Fixture reached no primary dispatch");
	} catch (error) {
		if (error !== barrier) throw error;
	}
	const { program } = compilation;
	const symbols = new CoreFunctionRecordSymbols(program, references!);
	/** The helper lifted from the `copy`th closure named `name`. */
	const lifted = (name: string, copy = 0) => {
		const helper = [...coreFunctionDerivations(program)].filter(
			([, derivation]) =>
				program.stringConstantText(
					program.function(derivation.target).metadata.nameStringIndex,
				) === name,
		)[copy];
		if (helper === undefined) throw new Error(`No helper lifted from ${name}`);
		return program.function(helper[0]);
	};
	return { program, symbols, lifted };
}

// Large enough that the closure is still a call when captures are lifted.
const liftedBody = Array.from(
	{ length: 20 },
	(_, index) => `(x * ${index + 1} + scale - offset)`,
).join(" + ");

function liftingOwner(name: string) {
	return `
		globalThis.${name} = function ${name}(seed) {
			let scale = seed;
			let offset = seed + 1;
			const step = (x) => ${liftedBody};
			let total = 0;
			for (let index = 0; index < 100; index++) {
				scale = (scale + 1) | 0;
				total += step(index);
			}
			return total;
		};
	`;
}

const lifting = liftingOwner("outer");

function encodeHelper(
	fixture: ReturnType<typeof optimizeToPrimaryBarrier>,
	helper: CoreFunctionStore,
) {
	const result = encodeCoreSymbolicFunctionRecord(
		fixture.symbols,
		helper.functionRecord(),
		revisionInputs,
	);
	if (result.kind !== "encoded") throw new Error(JSON.stringify(result));
	return result;
}

function savedHelper() {
	const fixture = optimizeToPrimaryBarrier(lifting);
	return {
		id: fixture.lifted("step").id,
		...encodeHelper(fixture, fixture.lifted("step")),
	};
}

test("rebuilds a lifted capture helper after an unrelated function shifts program IDs", () => {
	const saved = savedHelper();
	const edited = optimizeToPrimaryBarrier(
		`globalThis.added = (value) => value + 1;\n${lifting}`,
	);
	const restored = restoreCoreSymbolicFunctionRecord(
		edited.symbols,
		saved.bytes,
		revisionInputs,
	);
	if (restored.kind !== "restored") throw new Error(JSON.stringify(restored));
	expect(restored.record.function).not.toBe(saved.id);
	expect(
		edited.program.rebuildFunctionRecord(restored.record).functionRecord(),
	).toStrictEqual(edited.lifted("step").functionRecord());
});

test("rejects a lifted helper's record once the helper takes its captures in another order", () => {
	const scale = "let scale = seed;";
	const offset = "let offset = seed + 1;";
	const reordered = optimizeToPrimaryBarrier(
		lifting.replace(scale, "\0").replace(offset, scale).replace("\0", offset),
	);
	expect(() => reordered.lifted("step")).not.toThrow();
	expect(
		restoreCoreSymbolicFunctionRecord(
			reordered.symbols,
			savedHelper().bytes,
			revisionInputs,
		),
	).toMatchObject({
		kind: "rejected",
		reference: "function",
		reason: "missing-reference",
	});
});

test("rejects a lifted helper's record once its closure is no longer lifted", () => {
	const shared = optimizeToPrimaryBarrier(
		lifting.replace(
			"let total",
			"globalThis.reset = () => { scale = 0; };\n\t\t\tlet total",
		),
	);
	expect(() => shared.lifted("step")).toThrow("No helper lifted from step");
	expect(
		restoreCoreSymbolicFunctionRecord(
			shared.symbols,
			savedHelper().bytes,
			revisionInputs,
		),
	).toMatchObject({
		kind: "rejected",
		reference: "function",
		reason: "missing-reference",
	});
});

test("keeps identical helpers lifted from different owners apart", () => {
	const fixture = optimizeToPrimaryBarrier(
		liftingOwner("first") + liftingOwner("second"),
	);
	const helpers = [fixture.lifted("step", 0), fixture.lifted("step", 1)];
	const restored = helpers.map((helper) =>
		restoreCoreSymbolicFunctionRecord(
			fixture.symbols,
			encodeHelper(fixture, helper).bytes,
			revisionInputs,
		),
	);
	expect(
		restored.map((result) =>
			result.kind === "restored" ? result.record.function : result,
		),
	).toStrictEqual(helpers.map((helper) => helper.id));
});
