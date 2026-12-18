import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { CoreAnalysisManager } from "../src/compiler/core/core-analysis-manager.ts";
import { CoreFunctionBuilder } from "../src/compiler/core/core-builder.ts";
import { CoreEditor } from "../src/compiler/core/core-editor.ts";
import {
	CORE_LOCAL_VALUE_KIND_ANALYSIS,
	coreValueKindObservation,
} from "../src/compiler/core/core-ir-value-kinds.ts";
import { CORE_NO_EFFECTS } from "../src/compiler/core/core-ir.ts";
import type {
	CoreFunctionId,
	CoreInstructionId,
	CoreValueId,
} from "../src/compiler/core/core-ir.ts";
import { CoreOptimizationReportBuilder } from "../src/compiler/core/core-optimization-report.ts";
import {
	CORE_PROGRAM_VALUE_KIND_ANALYSIS,
	CORE_PROGRAM_FLOW_ANALYSIS,
} from "../src/compiler/core/core-program-flow-analysis.ts";
import type { CoreFunctionStore, CoreProgram } from "../src/compiler/core/core-store.ts";
import { constructSemanticProgramCore } from "../src/compiler/core/semantic-lowering.ts";
import { parseModule } from "../src/compiler/frontend/parser.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import {
	compilerProgramFactsFromConfig,
	programClosureCertificate,
	withProgramClosure,
} from "../src/compiler/shared/compiler-facts.ts";
import {
	COMPILER_VALUE_KIND_BIGINT,
	COMPILER_VALUE_KIND_BOOLEAN,
	COMPILER_VALUE_KIND_NULL,
	COMPILER_VALUE_KIND_NULLISH,
	COMPILER_VALUE_KIND_OBJECT,
	COMPILER_VALUE_KIND_STRING,
	COMPILER_VALUE_KIND_NUMBER,
	COMPILER_VALUE_KIND_TOP,
	COMPILER_VALUE_KIND_UNDEFINED,
} from "../src/compiler/shared/compiler-value-kinds.ts";
import { inspectCoreBlockParameters } from "./helpers/core-inspection.ts";
import { coreFunctionNamed, coreOperations } from "./helpers/core-inspection.ts";
import {
	analysisProgram,
	appendCaller,
	appendLeaf,
	programAnalysisContext,
} from "./helpers/core-program-analysis.ts";

const OBSERVATION_OPERATORS = new Set(["typeof", "!", "===", "!=="]);

it.each(["initialized", "mixed", "before", "reset", "eval", "open", "linked"] as const)(
	"bounds evaluator cell reads conservatively for %s initialization",
	(mode) => {
		const program = analysisProgram();
		const builder = new CoreFunctionBuilder(program);
		const entry = builder.createBlock();
		const load = () =>
			builder.appendInstruction(entry, "loadGlobal", [], {
				attributes: { index: 0 },
			})[0]!;
		const early = mode === "before" ? load() : undefined;
		const [number] = builder.appendInstruction(entry, "createNumber", [], {
			attributes: { value: 0 },
		});
		builder.appendInstruction(entry, "storeGlobal", [number!], {
			attributes: { index: 0 },
		});
		if (mode === "reset") {
			const [empty] = builder.appendInstruction(entry, "createEmpty", []);
			builder.appendInstruction(entry, "storeGlobal", [empty!], {
				attributes: { index: 0 },
			});
		}
		if (mode === "mixed") {
			const [object] = builder.appendInstruction(entry, "createObject", []);
			builder.appendInstruction(entry, "storeGlobal", [object!], {
				attributes: { index: 0 },
			});
		}
		const loaded = early ?? load();
		builder.setTerminator(entry, { kind: "return", value: loaded });
		const functionId = builder.finish(entry).function;
		const base = programAnalysisContext(mode !== "open");
		const manager = new CoreAnalysisManager(
			program,
			{
				...base,
				facts: {
					...base.facts,
					world: {
						...base.facts.world,
						eval: mode === "eval" ? "runtime" : "disabled",
					},
				},
				data: {
					...base.data,
					moduleLexicalSlots: [{ slot: 0, evaluator: functionId }],
					...(mode === "linked"
						? { moduleLinks: { imports: [], exports: [], interfaces: [] } }
						: {}),
				},
			},
			new CoreOptimizationReportBuilder(program),
		);
		expect(
			manager
				.get(CORE_LOCAL_VALUE_KIND_ANALYSIS, {
					scope: "function",
					function: functionId,
				})
				.kindMask(loaded),
		).toBe(
			mode === "initialized"
				? COMPILER_VALUE_KIND_NUMBER
				: mode === "mixed"
					? COMPILER_VALUE_KIND_NUMBER | COMPILER_VALUE_KIND_OBJECT
					: COMPILER_VALUE_KIND_TOP,
		);
	},
);

it("withdraws evaluator numeric cell bounds when another function starts writing", () => {
	const program = analysisProgram();
	const initializer = new CoreFunctionBuilder(program);
	const init = initializer.createBlock();
	const [empty] = initializer.appendInstruction(init, "createEmpty", []);
	const emptyInstruction = initializer.bodyInstructionIds(init)[0]!;
	initializer.appendInstruction(init, "storeGlobal", [empty!], {
		attributes: { index: 0 },
	});
	initializer.setTerminator(init, { kind: "return", value: empty! });
	const initializerId = initializer.finish(init).function;
	const evaluator = new CoreFunctionBuilder(program);
	const entry = evaluator.createBlock();
	const [number] = evaluator.appendInstruction(entry, "createNumber", [], {
		attributes: { value: 0 },
	});
	evaluator.appendInstruction(entry, "storeGlobal", [number!], {
		attributes: { index: 0 },
	});
	const [loaded] = evaluator.appendInstruction(entry, "loadGlobal", [], {
		attributes: { index: 0 },
	});
	evaluator.setTerminator(entry, { kind: "return", value: loaded! });
	const evaluatorId = evaluator.finish(entry).function;
	const base = programAnalysisContext();
	const manager = new CoreAnalysisManager(
		program,
		{
			...base,
			facts: {
				...base.facts,
				world: { ...base.facts.world, eval: "disabled" },
			},
			data: {
				...base.data,
				moduleLexicalSlots: [{ slot: 0, evaluator: evaluatorId }],
			},
		},
		new CoreOptimizationReportBuilder(program),
	);
	const request = { scope: "function", function: evaluatorId } as const;
	expect(manager.get(CORE_LOCAL_VALUE_KIND_ANALYSIS, request).kindMask(loaded!)).toBe(
		COMPILER_VALUE_KIND_NUMBER,
	);
	const edit = CoreEditor.open(program, initializerId);
	edit.replaceInstruction(emptyInstruction, "createObject", []);
	edit.commit();
	expect(manager.get(CORE_LOCAL_VALUE_KIND_ANALYSIS, request).kindMask(loaded!)).toBe(
		COMPILER_VALUE_KIND_TOP,
	);
});

it.each([
	["Number", "an edited"],
	["Number", "a new"],
	["String", "an edited"],
	["String", "a new"],
] as const)(
	"withdraws a captured cell's %s kind when %s function stores an Object in it",
	(kind, writer) => {
		const program = analysisProgram();
		const cell = { functionIndex: -1, index: 0 };
		const appendWriter = (opcode: "createNumber" | "createString" | "createObject") => {
			const builder = new CoreFunctionBuilder(program);
			const entry = builder.createBlock();
			const [value] = builder.appendInstruction(entry, opcode, [], {
				attributes:
					opcode === "createNumber"
						? { value: 1 }
						: opcode === "createString"
							? { stringIndex: 0 }
							: {},
			});
			builder.appendInstruction(entry, "storeCaptured", [value!], { attributes: cell });
			builder.setTerminator(entry, { kind: "return", value: value! });
			return {
				function: builder.finish(entry).function,
				value: builder.bodyInstructionIds(entry)[0]!,
			};
		};
		const kindWriter = appendWriter(kind === "Number" ? "createNumber" : "createString");
		const reader = new CoreFunctionBuilder(program);
		const entry = reader.createBlock();
		const [loaded] = reader.appendInstruction(entry, "loadCaptured", [], {
			attributes: cell,
		});
		reader.setTerminator(entry, { kind: "return", value: loaded! });
		const readerId = reader.finish(entry).function;
		const base = programAnalysisContext();
		const manager = new CoreAnalysisManager(
			program,
			{
				...base,
				data: {
					...base.data,
					initializedCapturedReads: [{ function: readerId, owner: -1, index: 0 }],
				},
			},
			new CoreOptimizationReportBuilder(program),
		);
		const request = { scope: "function", function: readerId } as const;
		expect(manager.get(CORE_LOCAL_VALUE_KIND_ANALYSIS, request).kindMask(loaded!)).toBe(
			kind === "Number" ? COMPILER_VALUE_KIND_NUMBER : COMPILER_VALUE_KIND_STRING,
		);
		if (writer === "a new") appendWriter("createObject");
		else {
			const edit = CoreEditor.open(program, kindWriter.function);
			edit.replaceInstruction(kindWriter.value, "createObject", []);
			edit.commit();
		}
		expect(manager.get(CORE_LOCAL_VALUE_KIND_ANALYSIS, request).kindMask(loaded!)).toBe(
			COMPILER_VALUE_KIND_TOP,
		);
	},
);

it.each([
	["|", 0, "an int32"],
	[">>", 1, "an int32"],
	["-", 1, "a Number"],
	[">>>", 0, "a Number"],
	["+", 1, "unknown"],
] as const)(
	"reads a captured counter updated by `(counter + unknown) %s %d` as %s",
	(operator, operand, expected) => {
		const program = analysisProgram();
		const cell = { functionIndex: -1, index: 0 };
		const initializer = new CoreFunctionBuilder(program);
		const start = initializer.createBlock();
		const [zero] = initializer.appendInstruction(start, "createNumber", [], {
			attributes: { value: 0 },
		});
		initializer.appendInstruction(start, "storeCaptured", [zero!], { attributes: cell });
		initializer.setTerminator(start, { kind: "return", value: zero! });
		initializer.finish(start);
		const writer = new CoreFunctionBuilder(program);
		const entry = writer.createBlock();
		const [counter] = writer.appendInstruction(entry, "loadCaptured", [], {
			attributes: cell,
		});
		const [unknown] = writer.appendInstruction(entry, "loadGlobal", [], {
			attributes: { index: 1 },
		});
		const [sum] = writer.appendInstruction(entry, "binary", [counter!, unknown!], {
			attributes: { operator: "+" },
		});
		const [constant] = writer.appendInstruction(entry, "createNumber", [], {
			attributes: { value: operand },
		});
		const [updated] = writer.appendInstruction(entry, "binary", [sum!, constant!], {
			attributes: { operator },
		});
		writer.appendInstruction(entry, "storeCaptured", [updated!], { attributes: cell });
		writer.setTerminator(entry, { kind: "return", value: updated! });
		const writerId = writer.finish(entry).function;
		const reader = new CoreFunctionBuilder(program);
		const block = reader.createBlock();
		const [loaded] = reader.appendInstruction(block, "loadCaptured", [], {
			attributes: cell,
		});
		reader.setTerminator(block, { kind: "return", value: loaded! });
		const readerId = reader.finish(block).function;
		const base = programAnalysisContext();
		const manager = new CoreAnalysisManager(
			program,
			{
				...base,
				data: {
					...base.data,
					initializedCapturedReads: [writerId, readerId].map((function_) => ({
						function: function_,
						owner: -1,
						index: 0,
					})),
				},
			},
			new CoreOptimizationReportBuilder(program),
		);
		const kinds = manager.get(CORE_LOCAL_VALUE_KIND_ANALYSIS, {
			scope: "function",
			function: readerId,
		});
		expect(kinds.kindMask(loaded!)).toBe(
			expected === "unknown" ? COMPILER_VALUE_KIND_TOP : COMPILER_VALUE_KIND_NUMBER,
		);
		expect(kinds.exactScalar(loaded!)).toBe(
			expected === "an int32" ? "int32" : expected === "a Number" ? "number" : undefined,
		);
	},
);

it("revisits callers when a return brand changes without changing the Object kind", () => {
	const program = analysisProgram();
	const builder = new CoreFunctionBuilder(program);
	const entry = builder.createBlock();
	const [value] = builder.appendInstruction(entry, "createArray", []);
	const instruction = builder.bodyInstructionIds(entry)[0]!;
	builder.setTerminator(entry, { kind: "return", value: value! });
	const leaf = builder.finish(entry).function;
	const caller = appendCaller(program, leaf);
	const manager = new CoreAnalysisManager(
		program,
		programAnalysisContext(),
		new CoreOptimizationReportBuilder(program),
	);
	const before = manager.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, {
		scope: "program",
	}).kinds;
	expect(before.summary(caller.function).returnHeapBrand).toBe("Array");
	const edit = CoreEditor.open(program, leaf);
	edit.replaceInstruction(instruction, "createObject", []);
	edit.commit();
	const after = manager.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, { scope: "program" }).kinds;
	expect(after.summary(caller.function).returnKind).toBe(COMPILER_VALUE_KIND_OBJECT);
	expect(after.summary(caller.function).returnHeapBrand).toBeUndefined();
	expect(before.summary(caller.function).returnHeapBrand).toBe("Array");
});

it("withdraws the former await result kind when an async producer changes", () => {
	const entry = "/await-result.mjs";
	const source = `async function produce() { return 'text'; }
		async function observe() { return await produce(); }
		globalThis.observe = observe;`;
	const { program, context } = constructSemanticProgramCore(
		analyzeSourceAndRunSemanticAnalysis(source, entry, parseModule(source)),
		{
			facts: withProgramClosure(
				compilerProgramFactsFromConfig(
					resolveBuildConfig({ engine: { eval: false, primordials: "locked" } }),
				),
				programClosureCertificate(
					{ kind: "whole-program", entry },
					[{ kind: "entry-module", module: entry }],
					[],
				),
			),
		},
	);
	const producer = coreFunctionNamed(program, "produce")!;
	const observer = coreFunctionNamed(program, "observe")!;
	const string = coreOperations(producer).find(
		({ opcode }) => opcode === "createString",
	)!;
	const resumed = coreOperations(observer).find(
		({ opcode }) => opcode === "awaitFulfilled",
	)!.outputs[0]!;
	const manager = new CoreAnalysisManager(
		program,
		context,
		new CoreOptimizationReportBuilder(program),
	);
	const kinds = () =>
		manager.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, { scope: "program" }).kinds;
	const before = kinds();
	expect(before.values(observer.id).kindMask(resumed)).toBe(COMPILER_VALUE_KIND_STRING);

	const editor = CoreEditor.open(program, producer.id);
	editor.replaceInstruction(string.id, "createNumber", [], { attributes: { value: 42 } });
	editor.commit();
	const after = kinds();
	expect(after.summary(producer.id).returnKind).toBe(COMPILER_VALUE_KIND_OBJECT);
	expect(after.values(observer.id).kindMask(resumed)).toBe(COMPILER_VALUE_KIND_NUMBER);
	expect(before.values(observer.id).kindMask(resumed)).toBe(COMPILER_VALUE_KIND_STRING);
});

it("retains heap-brand proofs across unrelated constant appends", () => {
	const program = analysisProgram();
	const builder = new CoreFunctionBuilder(program);
	const entry = builder.createBlock();
	const [array] = builder.appendInstruction(entry, "createArray", []);
	builder.setTerminator(entry, { kind: "return", value: array! });
	const { function: functionId } = builder.finish(entry);
	const unrelated = appendLeaf(program);
	const manager = new CoreAnalysisManager(
		program,
		programAnalysisContext(),
		new CoreOptimizationReportBuilder(program),
	);
	const request = { scope: "program" } as const;
	const before = manager.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, request).kinds;
	expect(before.values(functionId).heapBrand(array!)).toBe("Array");

	const edit = CoreEditor.open(program, unrelated.function);
	const stringIndex = edit.appendStringConstants([[97]]);
	edit.replaceInstruction(unrelated.valueInstruction, "createString", [], {
		attributes: { stringIndex },
	});
	edit.commit();

	const after = manager.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, request).kinds;
	expect(after.values(functionId)).toBe(before.values(functionId));
	expect(after.values(functionId).heapBrand(array!)).toBe("Array");
});

it("solves newly consumed values without changing an older partial snapshot", () => {
	const program = analysisProgram();
	const builder = new CoreFunctionBuilder(program);
	const entry = builder.createBlock();
	const [seed] = builder.appendInstruction(entry, "createNumber", [], {
		attributes: { value: 3 },
	});
	let unused = seed!;
	for (let index = 0; index < 500; index++) {
		const [next] = builder.appendInstruction(entry, "binary", [unused, seed!], {
			attributes: { operator: "+" },
		});
		unused = next!;
	}
	builder.setTerminator(entry, { kind: "return", value: seed! });
	const fn = builder.finish(entry).function;
	const manager = new CoreAnalysisManager(
		program,
		programAnalysisContext(),
		new CoreOptimizationReportBuilder(program),
	);
	const before = manager
		.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, { scope: "program" })
		.kinds.values(fn);
	expect(before.kindMask(seed!)).toBe(COMPILER_VALUE_KIND_NUMBER);
	expect(() => before.latticeMask(unused)).toThrow("Unrequested program value kind");
	expect(
		manager
			.get(CORE_LOCAL_VALUE_KIND_ANALYSIS, { scope: "function", function: fn })
			.exactScalar(seed!),
	).toBe("int32");
	const editor = CoreEditor.open(program, fn);
	editor.replaceTerminator(entry, { kind: "return", value: unused });
	editor.commit();
	const after = manager.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, { scope: "program" }).kinds;
	expect(after.values(fn).kindMask(unused)).toBe(COMPILER_VALUE_KIND_NUMBER);
	expect(() => before.kindMask(unused)).toThrow("Unrequested program value kind");
	const fresh = new CoreAnalysisManager(
		program,
		programAnalysisContext(),
		new CoreOptimizationReportBuilder(program),
	).get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, { scope: "program" }).kinds;
	expect(after.summary(fn)).toEqual(fresh.summary(fn));
	expect(after.values(fn).kindMask(unused)).toBe(fresh.values(fn).kindMask(unused));
});

it("compares typeof with a long UTF-16 constant without a host argument limit", () => {
	const program = analysisProgram();
	const builder = new CoreFunctionBuilder(program);
	const block = builder.createBlock();
	const stringIndex = builder.editor.appendStringConstants([
		[...Array<number>(1_000_000).fill(120), 0xd800],
	]);
	const [number] = builder.appendInstruction(block, "createNumber", [], {
		attributes: { value: 1 },
	});
	const [type] = builder.appendInstruction(block, "unary", [number!], {
		attributes: { operator: "typeof" },
	});
	const [text] = builder.appendInstruction(block, "createString", [], {
		attributes: { stringIndex },
	});
	const [equal] = builder.appendInstruction(block, "binary", [type!, text!], {
		attributes: { operator: "===" },
	});
	const observation = builder.bodyInstructionIds(block).at(-1)!;
	builder.setTerminator(block, { kind: "return", value: equal! });
	const fn = program.function(builder.finish(block).function);
	expect(
		coreValueKindObservation(program, fn, observation, () => COMPILER_VALUE_KIND_NUMBER),
	).toBe(false);
});

it.each([
	["==", COMPILER_VALUE_KIND_NULL, COMPILER_VALUE_KIND_UNDEFINED, true],
	["!=", COMPILER_VALUE_KIND_NULLISH, COMPILER_VALUE_KIND_UNDEFINED, false],
	["==", COMPILER_VALUE_KIND_OBJECT, COMPILER_VALUE_KIND_NULL, false],
	[
		"!=",
		COMPILER_VALUE_KIND_NUMBER | COMPILER_VALUE_KIND_STRING,
		COMPILER_VALUE_KIND_UNDEFINED,
		true,
	],
	[
		"==",
		COMPILER_VALUE_KIND_NUMBER | COMPILER_VALUE_KIND_UNDEFINED,
		COMPILER_VALUE_KIND_UNDEFINED,
		undefined,
	],
	["==", COMPILER_VALUE_KIND_NUMBER, COMPILER_VALUE_KIND_STRING, undefined],
	["===", COMPILER_VALUE_KIND_UNDEFINED, COMPILER_VALUE_KIND_UNDEFINED, true],
	["!==", COMPILER_VALUE_KIND_NULL, COMPILER_VALUE_KIND_NULL, false],
	["===", COMPILER_VALUE_KIND_NULLISH, COMPILER_VALUE_KIND_UNDEFINED, undefined],
	["===", COMPILER_VALUE_KIND_NUMBER, COMPILER_VALUE_KIND_NUMBER, undefined],
] as const)(
	"decides %s between kinds %i and %i as %s",
	(operator, left, right, expected) => {
		const program = analysisProgram();
		const builder = new CoreFunctionBuilder(program);
		const block = builder.createBlock();
		const [first] = builder.appendInstruction(block, "loadGlobal", [], {
			attributes: { index: 0 },
		});
		const [second] = builder.appendInstruction(block, "loadGlobal", [], {
			attributes: { index: 1 },
		});
		const [compared] = builder.appendInstruction(block, "binary", [first!, second!], {
			attributes: { operator },
		});
		const observation = builder.bodyInstructionIds(block).at(-1)!;
		builder.setTerminator(block, { kind: "return", value: compared! });
		const fn = program.function(builder.finish(block).function);
		expect(
			coreValueKindObservation(program, fn, observation, (value) =>
				value === first ? left : right,
			),
		).toBe(expected);
	},
);

function observations(fn: CoreFunctionStore) {
	return coreOperations(fn).filter(
		({ opcode, attributes }) =>
			opcode === "typeofCompare" ||
			((opcode === "unary" || opcode === "binary") &&
				typeof attributes.operator === "string" &&
				OBSERVATION_OPERATORS.has(attributes.operator)),
	);
}

function compileRecursiveObservation(
	sourceClosed: boolean,
	published = false,
): {
	readonly program: CoreProgram;
	readonly valueKindFolds: number;
	readonly waves: number;
	readonly programFlowResolves: number;
	readonly callerEditSessions: number;
	readonly callerLocalOptimizations: number;
} {
	const sourcePath = published
		? "core-program-value-kinds.js"
		: "core-program-value-kinds.mjs";
	const source = `function observe(text, absent, count) {
			if (count > 0) return observe(text, absent, count - 1);
			return typeof text === "string" && text !== 1 && !absent;
		}
		globalThis.result = observe("value", null, globalThis.count);`;
	const semantic = analyzeSourceAndRunSemanticAnalysis(
		source,
		sourcePath,
		published ? undefined : parseModule(source),
	);
	let optimized: CoreProgram | undefined;
	let valueKindFolds = 0;
	let waves = 0;
	let programFlowResolves = 0;
	let callerEditSessions = 0;
	let callerLocalOptimizations = 0;
	compileSemanticProgramToProgramImage(semantic, {
		coreInstrumentation: "counters",
		...(sourceClosed
			? {
					facts: withProgramClosure(
						compilerProgramFactsFromConfig(
							resolveBuildConfig({ engine: { eval: false } }),
						),
						programClosureCertificate(
							{ kind: "whole-program", entry: sourcePath },
							[{ kind: "entry-module", module: sourcePath }],
							[],
						),
					),
				}
			: {}),
		afterCoreOptimization(program, _context, report) {
			optimized = program;
			valueKindFolds = report.transforms.valueKindFolds;
			waves = report.transforms.waves;
			programFlowResolves = report.transforms.programFlowResolves;
			callerEditSessions = report.transforms.callerEditSessions;
			callerLocalOptimizations = report.transforms.callerLocalOptimizations;
		},
	});
	return {
		program: optimized!,
		valueKindFolds,
		waves,
		programFlowResolves,
		callerEditSessions,
		callerLocalOptimizations,
	};
}

describe("whole-program Core value kinds", () => {
	it.each(["-", "+", "~", "increment", "decrement", "tonumeric"])(
		"propagates normal-completion %s result kinds across a forward call edge",
		(operator) => {
			for (const unknown of [false, true]) {
				const program = analysisProgram();
				const caller = new CoreFunctionBuilder(program);
				const entry = caller.createBlock();
				const [callee] = caller.appendInstruction(entry, "createFunction", [], {
					attributes: { functionIndex: 1 },
				});
				const [receiver] = caller.appendInstruction(entry, "createUndefined", []);
				const [called] = caller.appendInstruction(entry, "call", [callee!, receiver!]);
				const [result] = caller.appendInstruction(entry, "unary", [called!], {
					attributes: { operator },
				});
				caller.setTerminator(entry, { kind: "return", value: result! });
				const callerId = caller.finish(entry).function;
				const leaf = appendLeaf(program);
				if (unknown) {
					const editor = CoreEditor.open(program, leaf.function);
					editor.replaceInstruction(leaf.valueInstruction, "loadGlobal", [], {
						attributes: { index: 0 },
					});
					editor.commit();
				}
				const manager = new CoreAnalysisManager(
					program,
					programAnalysisContext(),
					new CoreOptimizationReportBuilder(program),
				);
				const kinds = manager.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, {
					scope: "program",
				}).kinds;
				expect(kinds.summary(callerId).returnKind).toBe(
					unknown && operator !== "+"
						? COMPILER_VALUE_KIND_NUMBER | COMPILER_VALUE_KIND_BIGINT
						: COMPILER_VALUE_KIND_NUMBER,
				);
			}
		},
	);

	it("propagates closed primitive kinds through a recursive caller SCC", () => {
		const result = compileRecursiveObservation(true);
		const optimized = result.program;
		const observe = coreFunctionNamed(optimized, "observe")!;
		expect(coreOperations(observe).some(({ opcode }) => opcode === "call")).toBe(true);
		expect(observations(observe)).toEqual([]);
		expect(result.valueKindFolds).toBeGreaterThan(0);
		expect(result.callerEditSessions).toBe(result.callerLocalOptimizations);
		expect(result.programFlowResolves).toBe(result.waves + 1);
		expect(
			coreOperations(observe).some(
				({ opcode, attributes }) =>
					opcode === "createBoolean" && attributes.value === true,
			),
		).toBe(true);
	});

	it.each([
		["every caller omits it", "search(values, 6) + search(values, 7)", false],
		["one caller passes a number", "search(values, 6) + search(values, 7, 1)", true],
	])("decides an optional parameter's nullish default when %s", (_name, calls, kept) => {
		const sourcePath = "optional-parameter.mjs";
		const source = `function search(values, key, offset) {
			let low = offset ?? 0;
			let high = values.length - 1;
			while (low <= high) {
				const middle = low + ((high - low) >> 1);
				if (values[middle] === key) return middle;
				if (values[middle] < key) low = middle + 1;
				else high = middle - 1;
			}
			return ~low;
		}
		const values = globalThis.values ?? [2, 4, 6, 8];
		globalThis.result = ${calls};`;
		let optimized: CoreProgram | undefined;
		compileSemanticProgramToProgramImage(
			analyzeSourceAndRunSemanticAnalysis(source, sourcePath, parseModule(source)),
			{
				facts: withProgramClosure(
					compilerProgramFactsFromConfig(resolveBuildConfig({ engine: { eval: false } })),
					programClosureCertificate({ kind: "whole-program", entry: sourcePath }, [], []),
				),
				afterCoreOptimization(program) {
					optimized = program;
				},
			},
		);
		const search = coreOperations(coreFunctionNamed(optimized!, "search")!);
		expect(
			search.some(
				({ opcode, attributes }) => opcode === "binary" && attributes.operator === "==",
			),
		).toBe(kept);
		expect(search.some(({ opcode }) => opcode === "throwIfTdz")).toBe(false);
	});

	it.each([
		["an async function", "async function produce() { return 1; }"],
		["a generator", "function* produce() { return 1; }"],
		["an async generator", "async function* produce() { return 1; }"],
	])("types a call to %s by the object it returns", (_name, declaration) => {
		const sourcePath = "suspending-result.mjs";
		const source = `${declaration}
function isNumber() { return typeof produce() === "number"; }
globalThis.isNumber = isNumber;
globalThis.result = isNumber();`;
		let optimized: CoreProgram | undefined;
		compileSemanticProgramToProgramImage(
			analyzeSourceAndRunSemanticAnalysis(source, sourcePath, parseModule(source)),
			{
				facts: withProgramClosure(
					compilerProgramFactsFromConfig(resolveBuildConfig({ engine: { eval: false } })),
					programClosureCertificate({ kind: "whole-program", entry: sourcePath }, [], []),
				),
				afterCoreOptimization(program) {
					optimized = program;
				},
			},
		);
		const operations = coreOperations(coreFunctionNamed(optimized!, "isNumber")!);
		const constants = operations.filter(({ opcode }) => opcode === "createBoolean");
		expect(constants.map(({ attributes }) => attributes.value)).toEqual([false]);
		expect(operations.some(({ opcode }) => opcode === "typeofCompare")).toBe(false);
	});

	it("keeps parameter observations when open-world callers may add other kinds", () => {
		const { program: optimized } = compileRecursiveObservation(false);
		const observe = coreFunctionNamed(optimized, "observe")!;
		expect(observations(observe).length).toBeGreaterThan(0);
	});

	it("keeps parameter observations for a function published on the global object", () => {
		const { program, valueKindFolds } = compileRecursiveObservation(true, true);
		expect(observations(coreFunctionNamed(program, "observe")!).length).toBeGreaterThan(
			0,
		);
		expect(valueKindFolds).toBe(0);
	});

	it.each([
		["object property", "globalThis.sink = { callback: observe };"],
		["array element", "globalThis.sink = [observe];"],
		[
			"catch handler",
			"try { JSON.parse('!'); } catch { globalThis.sink = { callback: observe }; }",
		],
		["moved identity", "const alias = observe; globalThis.sink = { alias };"],
		[
			"captured identity",
			"function capture() { const alias = observe; return function expose() { globalThis.sink = alias; }; } globalThis.capture = capture();",
		],
		[
			"script argument",
			"function expose(value) { globalThis.sink = value; } expose(observe);",
		],
		["native argument", "globalThis.sink = new Proxy(observe, {});"],
		[
			"returned identity",
			"function expose() { return observe; } globalThis.sink = expose;",
		],
		[
			"thrown identity",
			"try { throw observe; } catch (value) { globalThis.sink = value; }",
		],
		[
			"yielded identity",
			"function* expose() { yield observe; } globalThis.sink = expose;",
		],
	])(
		"keeps unknown parameter kinds for a callback exposed through an %s",
		(_name, publication) => {
			const sourcePath = "published-callback.mjs";
			const source = `function observe(value) {
			if (globalThis.again) return observe(value);
			return typeof value === "string";
		}
		${publication}
		globalThis.result = observe(1);`;
			let optimized: CoreProgram | undefined;
			compileSemanticProgramToProgramImage(
				analyzeSourceAndRunSemanticAnalysis(source, sourcePath, parseModule(source)),
				{
					facts: withProgramClosure(
						compilerProgramFactsFromConfig(
							resolveBuildConfig({ engine: { eval: false } }),
						),
						programClosureCertificate(
							{ kind: "whole-program", entry: sourcePath },
							[],
							[],
						),
					),
					afterCoreOptimization(program) {
						optimized = program;
					},
				},
			);
			expect(
				observations(coreFunctionNamed(optimized!, "observe")!).length,
			).toBeGreaterThan(0);
		},
	);

	it("widens and narrows callback inputs when publication changes without changing its call edge", () => {
		const program = analysisProgram();
		const caller = new CoreFunctionBuilder(program);
		const entry = caller.createBlock();
		const [callee] = caller.appendInstruction(entry, "createFunction", [], {
			attributes: { functionIndex: 1 },
		});
		const [receiver] = caller.appendInstruction(entry, "createUndefined", []);
		const [argument] = caller.appendInstruction(entry, "createString", [], {
			attributes: { stringIndex: 0 },
		});
		caller.appendInstruction(entry, "rootUse", [callee!]);
		const publication = [...caller.bodyInstructionIds(entry)].at(-1)!;
		const [result] = caller.appendInstruction(entry, "call", [
			callee!,
			receiver!,
			argument!,
		]);
		caller.setTerminator(entry, { kind: "return", value: result! });
		const callerId = caller.finish(entry).function;
		const leaf = new CoreFunctionBuilder(program, { parameterCount: 1 });
		const leafEntry = leaf.createBlock([{ representation: "boxed" }]);
		leaf.setTerminator(leafEntry, {
			kind: "return",
			value: inspectCoreBlockParameters(leaf, leafEntry)[0]!.value,
		});
		const leafId = leaf.finish(leafEntry).function;
		const unrelated = appendLeaf(program);
		const manager = new CoreAnalysisManager(
			program,
			programAnalysisContext(),
			new CoreOptimizationReportBuilder(program),
		);
		expect(
			manager
				.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, { scope: "program" })
				.kinds.summary(leafId).parameterKinds,
		).toEqual([COMPILER_VALUE_KIND_STRING]);
		for (const published of [true, false]) {
			const editor = CoreEditor.open(program, callerId);
			editor.replaceInstruction(
				publication,
				published ? "storeGlobalProperty" : "rootUse",
				[callee!],
				{
					attributes: published ? { nameStringIndex: 0 } : {},
				},
			);
			editor.commit();
			manager.get(CORE_PROGRAM_FLOW_ANALYSIS, { scope: "program" });
			const other = CoreEditor.open(program, unrelated.function);
			other.replaceInstruction(unrelated.valueInstruction, "createBoolean", [], {
				attributes: { value: published },
			});
			other.commit();
			manager.get(CORE_PROGRAM_FLOW_ANALYSIS, { scope: "program" });
			expect(
				manager
					.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, { scope: "program" })
					.kinds.summary(leafId).parameterKinds,
			).toEqual([published ? COMPILER_VALUE_KIND_TOP : COMPILER_VALUE_KIND_STRING]);
		}
	});

	it("updates callback publication when throwing effects or handler edges change", () => {
		const program = analysisProgram();
		const caller = new CoreFunctionBuilder(program);
		const entry = caller.createBlock();
		const protectedBlock = caller.createBlock();
		const normal = caller.createBlock();
		const handler = caller.createBlock([{ role: "exception" }, {}]);
		const [callee] = caller.appendInstruction(entry, "createFunction", [], {
			attributes: { functionIndex: 1 },
		});
		const [receiver] = caller.appendInstruction(entry, "createUndefined", []);
		const [argument] = caller.appendInstruction(entry, "createString", [], {
			attributes: { stringIndex: 0 },
		});
		const [number] = caller.appendInstruction(entry, "createNumber", [], {
			attributes: { value: 1 },
		});
		caller.setTerminator(entry, {
			kind: "jump",
			edge: { block: protectedBlock, arguments: [] },
		});
		caller.appendInstruction(protectedBlock, "unary", [number!], {
			attributes: { operator: "+" },
		});
		const conversion = [...caller.bodyInstructionIds(protectedBlock)][0]!;
		caller.setHandler(protectedBlock, handler, [callee!]);
		caller.setTerminator(protectedBlock, {
			kind: "jump",
			edge: { block: normal, arguments: [] },
		});
		caller.appendInstruction(
			handler,
			"storeGlobalProperty",
			[caller.blockParameterValue(handler, 1)],
			{ attributes: { nameStringIndex: 0 } },
		);
		caller.setTerminator(handler, { kind: "return", value: receiver! });
		const [result] = caller.appendInstruction(normal, "call", [
			callee!,
			receiver!,
			argument!,
		]);
		caller.setTerminator(normal, { kind: "return", value: result! });
		const callerId = caller.finish(entry).function;
		const leaf = new CoreFunctionBuilder(program, { parameterCount: 1 });
		const leafEntry = leaf.createBlock([{}]);
		leaf.setTerminator(leafEntry, {
			kind: "return",
			value: leaf.blockParameterValue(leafEntry, 0),
		});
		const leafId = leaf.finish(leafEntry).function;
		const manager = new CoreAnalysisManager(
			program,
			programAnalysisContext(),
			new CoreOptimizationReportBuilder(program),
		);
		const parameterKinds = () =>
			manager
				.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, { scope: "program" })
				.kinds.summary(leafId).parameterKinds;
		expect(parameterKinds()).toEqual([COMPILER_VALUE_KIND_TOP]);
		const refined = CoreEditor.open(program, callerId);
		const proof = refined.addFact({
			kind: "number-conversion",
			value: true,
			claims: [],
			validity: { kind: "summary", digest: "number-conversion" },
			obligations: [],
			origin: "test",
		});
		refined.setInstructionEffectRefinement(conversion, {
			effects: CORE_NO_EFFECTS,
			proof,
		});
		refined.commit();
		expect(parameterKinds()).toEqual([COMPILER_VALUE_KIND_STRING]);
		const cleared = CoreEditor.open(program, callerId);
		cleared.clearInstructionEffectRefinement(conversion);
		cleared.commit();
		expect(parameterKinds()).toEqual([COMPILER_VALUE_KIND_TOP]);
		const removed = CoreEditor.open(program, callerId);
		removed.clearHandler(protectedBlock);
		removed.commit();
		expect(parameterKinds()).toEqual([COMPILER_VALUE_KIND_STRING]);
		const restored = CoreEditor.open(program, callerId);
		restored.setHandler(protectedBlock, handler, [callee!]);
		restored.commit();
		expect(parameterKinds()).toEqual([COMPILER_VALUE_KIND_TOP]);
	});

	it("keeps the dirty value-kind component small as unrelated functions grow", () => {
		const program = analysisProgram();
		const caller = appendCaller(program, 1);
		const edited = appendLeaf(program);
		const unrelated = Array.from({ length: 64 }, () =>
			appendLeaf(program, "/unrelated.js"),
		);
		const manager = new CoreAnalysisManager(
			program,
			programAnalysisContext(),
			new CoreOptimizationReportBuilder(program),
		);
		const first = manager.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, {
			scope: "program",
		}).kinds;
		const unrelatedValues = first.values(unrelated.at(-1)!.function);

		const editor = CoreEditor.open(program, edited.function);
		editor.replaceInstruction(edited.valueInstruction, "createBoolean", [], {
			attributes: { value: true },
		});
		editor.commit();
		const second = manager.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, {
			scope: "program",
		}).kinds;

		expect(second.statistics).toMatchObject({
			functions: unrelated.length + 2,
			functionsReused: unrelated.length,
			affectedFunctions: 2,
		});
		expect(second.values(unrelated.at(-1)!.function)).toBe(unrelatedValues);
		expect(second.changedFunctions).toEqual(new Set([caller.function, edited.function]));
	});

	it("stops a body edit at an unchanged return in a recursive call cluster", () => {
		const program = analysisProgram();
		const callers = Array.from(
			{ length: 16 },
			(_, index) => appendCaller(program, index + 1).function,
		);
		const builder = new CoreFunctionBuilder(program);
		const entry = builder.createBlock();
		const [callee] = builder.appendInstruction(entry, "createFunction", [], {
			attributes: { functionIndex: callers[0]! },
		});
		const [receiver] = builder.appendInstruction(entry, "createUndefined", []);
		builder.appendInstruction(entry, "call", [callee!, receiver!]);
		const [result] = builder.appendInstruction(entry, "createNumber", [], {
			attributes: { value: 1 },
		});
		const resultInstruction = builder.bodyInstructionIds(entry).at(-1)!;
		builder.setTerminator(entry, { kind: "return", value: result! });
		const edited = builder.finish(entry).function;
		const manager = new CoreAnalysisManager(
			program,
			programAnalysisContext(),
			new CoreOptimizationReportBuilder(program),
		);
		const readKinds = () =>
			manager.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, { scope: "program" }).kinds;
		const initial = readKinds();
		const editor = CoreEditor.open(program, edited);
		editor.replaceInstruction(resultInstruction, "createNumber", [], {
			attributes: { value: 2 },
		});
		editor.commit();

		const updated = readKinds();
		expect(updated.statistics).toMatchObject({
			affectedFunctions: 1,
			functionsReused: callers.length,
		});
		expect(updated.changedFunctions.size).toBe(0);
		for (const caller of callers)
			expect(updated.summary(caller)).toEqual(initial.summary(caller));
	});

	it("re-solves only the functions an edit flows to inside one dependency SCC", () => {
		const program = analysisProgram();
		const length = 8;
		const forwarding = length - 2;
		const auxiliaryTargets = 29;
		// Function i passes a number to function i + 1 and returns its own parameter, so
		// return and argument edges join the chain into one SCC. Only `forwarding`
		// returns its call's result, which the leaf at the end of the chain produces.
		const chain: Array<CoreFunctionId> = [];
		let leafValue: CoreInstructionId | undefined;
		let locallyObserved: CoreValueId | undefined;
		for (let index = 0; index < length; index++) {
			const builder = new CoreFunctionBuilder(program, { parameterCount: 1 });
			const entry = builder.createBlock([{}]);
			if (index === length - 1) {
				const [value] = builder.appendInstruction(entry, "createUndefined", []);
				leafValue = [...builder.bodyInstructionIds(entry)][0];
				builder.setTerminator(entry, { kind: "return", value: value! });
			} else {
				const [receiver] = builder.appendInstruction(entry, "createUndefined", []);
				if (index === forwarding) {
					// Exercise a loop-carried dependency in a function with many call targets.
					for (let offset = 0; offset < auxiliaryTargets; offset++) {
						const [auxiliary] = builder.appendInstruction(entry, "createFunction", [], {
							attributes: { functionIndex: length + offset },
						});
						builder.appendInstruction(entry, "call", [auxiliary!, receiver!]);
					}
				}
				const [callee] = builder.appendInstruction(entry, "createFunction", [], {
					attributes: { functionIndex: index + 1 },
				});
				const [argument] = builder.appendInstruction(entry, "createNumber", [], {
					attributes: { value: index },
				});
				const [result] = builder.appendInstruction(entry, "call", [
					callee!,
					receiver!,
					argument!,
				]);
				if (index === forwarding - 1) {
					locallyObserved = result;
					builder.appendInstruction(entry, "unary", [result!], {
						attributes: { operator: "typeof" },
					});
				}
				const input = builder.blockParameterValue(entry, 0);
				if (index === forwarding) {
					const loop = builder.createBlock([{}]);
					const exit = builder.createBlock();
					const carried = builder.blockParameterValue(loop, 0);
					builder.setTerminator(entry, {
						kind: "jump",
						edge: { block: loop, arguments: [result!] },
					});
					builder.setTerminator(loop, {
						kind: "branch",
						condition: input,
						consequent: { block: loop, arguments: [carried] },
						alternate: { block: exit, arguments: [] },
					});
					builder.setTerminator(exit, { kind: "return", value: carried });
				} else builder.setTerminator(entry, { kind: "return", value: input });
			}
			chain.push(builder.finish(entry).function);
		}
		for (let index = 0; index < auxiliaryTargets; index++) appendLeaf(program);
		const context = programAnalysisContext();
		const read = (analyses: CoreAnalysisManager) =>
			analyses.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, { scope: "program" }).kinds;
		const manager = new CoreAnalysisManager(
			program,
			context,
			new CoreOptimizationReportBuilder(program),
		);
		const first = read(manager);

		const editor = CoreEditor.open(program, chain.at(-1)!);
		editor.replaceInstruction(leafValue!, "createBoolean", [], {
			attributes: { value: true },
		});
		editor.commit();

		const updated = read(manager);
		const fresh = read(
			new CoreAnalysisManager(
				program,
				context,
				new CoreOptimizationReportBuilder(program),
			),
		);
		const dependents = new Set([chain[forwarding]!, chain.at(-1)!]);
		expect(updated.statistics.affectedFunctions).toBe(dependents.size);
		expect(updated.changedFunctions).toEqual(dependents);
		const observer = chain[forwarding - 1]!;
		expect(first.values(observer).kindMask(locallyObserved!)).toBe(
			COMPILER_VALUE_KIND_UNDEFINED,
		);
		expect(updated.values(observer).kindMask(locallyObserved!)).toBe(
			COMPILER_VALUE_KIND_BOOLEAN,
		);
		for (const functionId of chain)
			expect(updated.summary(functionId)).toEqual(fresh.summary(functionId));
	});

	it("retracts a removed argument kind through call-result feedback", () => {
		const program = analysisProgram();
		const caller = new CoreFunctionBuilder(program);
		const entry = caller.createBlock();
		const [callee] = caller.appendInstruction(entry, "createFunction", [], {
			attributes: { functionIndex: 1 },
		});
		const [receiver] = caller.appendInstruction(entry, "createUndefined", []);
		const [seed] = caller.appendInstruction(entry, "createNumber", [], {
			attributes: { value: 42 },
		});
		const [first] = caller.appendInstruction(entry, "call", [callee!, receiver!, seed!]);
		const [result] = caller.appendInstruction(entry, "call", [
			callee!,
			receiver!,
			first!,
		]);
		caller.setTerminator(entry, { kind: "return", value: result! });
		const callerId = caller.finish(entry).function;
		const calleeBuilder = new CoreFunctionBuilder(program, { parameterCount: 1 });
		const body = calleeBuilder.createBlock([{}]);
		calleeBuilder.setTerminator(body, {
			kind: "return",
			value: calleeBuilder.blockParameterValue(body, 0),
		});
		const calleeId = calleeBuilder.finish(body).function;
		const context = programAnalysisContext();
		const createManager = () =>
			new CoreAnalysisManager(
				program,
				context,
				new CoreOptimizationReportBuilder(program),
			);
		const manager = createManager();
		const readKinds = (analyses: CoreAnalysisManager) =>
			analyses.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, { scope: "program" }).kinds;
		expect(readKinds(manager).summary(callerId).returnKind).toBe(
			COMPILER_VALUE_KIND_NUMBER,
		);

		const fn = program.function(callerId);
		const seedInstruction = [...fn.bodyInstructionIds(fn.entry)][2]!;
		const edit = CoreEditor.open(program, callerId);
		edit.replaceInstruction(seedInstruction, "createUndefined", []);
		edit.commit();

		const incremental = readKinds(manager);
		const fresh = readKinds(createManager());
		expect(incremental.summary(calleeId)).toEqual(fresh.summary(calleeId));
		expect(incremental.summary(calleeId).parameterKinds).toEqual([
			COMPILER_VALUE_KIND_UNDEFINED,
		]);
		expect(incremental.summary(callerId).returnKind).toBe(COMPILER_VALUE_KIND_UNDEFINED);
	});

	it("retracts an unchanged warm return when a recursive cycle loses its seed", () => {
		const program = analysisProgram();
		const caller = appendCaller(program, 1).function;
		const builder = new CoreFunctionBuilder(program);
		const entry = builder.createBlock();
		const [callee] = builder.appendInstruction(entry, "createFunction", [], {
			attributes: { functionIndex: caller },
		});
		const [receiver] = builder.appendInstruction(entry, "createUndefined", []);
		const [result] = builder.appendInstruction(entry, "call", [callee!, receiver!]);
		const [seed] = builder.appendInstruction(entry, "createNumber", [], {
			attributes: { value: 42 },
		});
		builder.setTerminator(entry, { kind: "return", value: seed! });
		const edited = builder.finish(entry).function;
		const context = programAnalysisContext();
		const createManager = () =>
			new CoreAnalysisManager(
				program,
				context,
				new CoreOptimizationReportBuilder(program),
			);
		const read = (manager: CoreAnalysisManager) =>
			manager.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, { scope: "program" }).kinds;
		const manager = createManager();
		expect(read(manager).summary(caller).returnKind).toBe(COMPILER_VALUE_KIND_NUMBER);

		const editor = CoreEditor.open(program, edited);
		editor.replaceTerminator(entry, { kind: "return", value: result! });
		editor.commit();

		const updated = read(manager);
		const fresh = read(createManager());
		for (const id of [caller, edited]) {
			expect(updated.summary(id).returnKind).toBe(0);
			expect(updated.summary(id)).toEqual(fresh.summary(id));
		}
	});

	it("re-solves the receiver when a callee changes to strict mode", () => {
		const program = analysisProgram();
		const caller = appendCaller(program, 1).function;
		const builder = new CoreFunctionBuilder(program, { metadata: { strict: false } });
		const entry = builder.createBlock();
		const [receiver] = builder.appendInstruction(entry, "loadThis", []);
		builder.setTerminator(entry, { kind: "return", value: receiver! });
		const callee = builder.finish(entry).function;
		const manager = new CoreAnalysisManager(
			program,
			programAnalysisContext(),
			new CoreOptimizationReportBuilder(program),
		);
		const read = () =>
			manager.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, { scope: "program" }).kinds;
		expect(read().summary(caller).returnKind).toBe(COMPILER_VALUE_KIND_OBJECT);

		const editor = CoreEditor.open(program, callee);
		editor.configureFunction({ metadata: { strict: true } });
		editor.commit();

		expect(read().summary(caller).returnKind).toBe(COMPILER_VALUE_KIND_UNDEFINED);
	});

	it("solves a long return-kind chain with bounded transfers", () => {
		const program = analysisProgram();
		const length = 64;
		for (let index = 0; index < length - 1; index++) appendCaller(program, index + 1);
		appendLeaf(program);
		const manager = new CoreAnalysisManager(
			program,
			programAnalysisContext(),
			new CoreOptimizationReportBuilder(program),
		);
		const kinds = manager.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, {
			scope: "program",
		}).kinds;
		expect(kinds.statistics.functionsEvaluated).toBeLessThanOrEqual(length * 2);
	});

	it.each([false, true])(
		"treats the callees a capped call target drops as published with publication=%s",
		(published) => {
			const program = analysisProgram();
			const caller = new CoreFunctionBuilder(program, { parameterCount: 1 });
			const entry = caller.createBlock([{ representation: "boxed" }]);
			const condition = inspectCoreBlockParameters(caller, entry)[0]!.value;
			const join = caller.createBlock([{ representation: "boxed" }]);
			let decision = entry;
			for (let functionIndex = 1; functionIndex < 5; functionIndex++) {
				const selected = caller.createBlock();
				const alternate = caller.createBlock();
				const [callee] = caller.appendInstruction(selected, "createFunction", [], {
					attributes: { functionIndex },
				});
				caller.setTerminator(selected, {
					kind: "jump",
					edge: { block: join, arguments: [callee!] },
				});
				caller.setTerminator(decision, {
					kind: "branch",
					condition,
					consequent: { block: selected, arguments: [] },
					alternate: { block: alternate, arguments: [] },
				});
				decision = alternate;
			}
			const [lastCallee] = caller.appendInstruction(decision, "createFunction", [], {
				attributes: { functionIndex: 5 },
			});
			caller.setTerminator(decision, {
				kind: "jump",
				edge: { block: join, arguments: [lastCallee!] },
			});
			const [receiver] = caller.appendInstruction(join, "createUndefined", []);
			const [argument] = caller.appendInstruction(join, "createString", [], {
				attributes: { stringIndex: 0 },
			});
			if (published) {
				const [alias] = caller.appendInstruction(join, "move", [
					inspectCoreBlockParameters(caller, join)[0]!.value,
				]);
				caller.appendInstruction(join, "storeGlobalProperty", [alias!], {
					attributes: { nameStringIndex: 0 },
				});
			}
			const [result] = caller.appendInstruction(join, "call", [
				inspectCoreBlockParameters(caller, join)[0]!.value,
				receiver!,
				argument!,
			]);
			caller.setTerminator(join, { kind: "return", value: result! });
			const callerId = caller.finish(entry).function;
			const leaves = Array.from({ length: 5 }, () => {
				const leaf = new CoreFunctionBuilder(program, { parameterCount: 1 });
				const leafEntry = leaf.createBlock([{ representation: "boxed" }]);
				leaf.setTerminator(leafEntry, {
					kind: "return",
					value: inspectCoreBlockParameters(leaf, leafEntry)[0]!.value,
				});
				return leaf.finish(leafEntry).function;
			});
			const manager = new CoreAnalysisManager(
				program,
				programAnalysisContext(),
				new CoreOptimizationReportBuilder(program),
			);
			const kinds = manager.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, {
				scope: "program",
			}).kinds;

			expect(kinds.values(callerId).kindMask(result!)).toBe(COMPILER_VALUE_KIND_TOP);
			for (const leaf of leaves) {
				expect(kinds.summary(leaf).parameterKinds).toEqual([COMPILER_VALUE_KIND_TOP]);
			}
		},
	);

	it("publishes every writer when an escaping shared cell exceeds the target cap", () => {
		const program = analysisProgram();
		const caller = new CoreFunctionBuilder(program);
		const entry = caller.createBlock();
		const [receiver] = caller.appendInstruction(entry, "createUndefined", []);
		for (let functionIndex = 1; functionIndex <= 5; functionIndex++) {
			const [writer] = caller.appendInstruction(entry, "createFunction", [], {
				attributes: { functionIndex },
			});
			caller.appendInstruction(entry, "call", [writer!, receiver!]);
		}
		const [loaded] = caller.appendInstruction(entry, "loadGlobal", [], {
			attributes: { index: 0 },
		});
		caller.appendInstruction(entry, "storeGlobalProperty", [loaded!], {
			attributes: { nameStringIndex: 0 },
		});
		const [argument] = caller.appendInstruction(entry, "createString", [], {
			attributes: { stringIndex: 0 },
		});
		const [result] = caller.appendInstruction(entry, "call", [
			loaded!,
			receiver!,
			argument!,
		]);
		caller.setTerminator(entry, { kind: "return", value: result! });
		caller.finish(entry);
		for (let functionIndex = 6; functionIndex <= 10; functionIndex++) {
			const writer = new CoreFunctionBuilder(program);
			const block = writer.createBlock();
			const [value] = writer.appendInstruction(block, "createFunction", [], {
				attributes: { functionIndex },
			});
			writer.appendInstruction(block, "storeGlobal", [value!], {
				attributes: { index: 0 },
			});
			const [returned] = writer.appendInstruction(block, "createUndefined", []);
			writer.setTerminator(block, { kind: "return", value: returned! });
			writer.finish(block);
		}
		const leaves = Array.from({ length: 5 }, () => {
			const leaf = new CoreFunctionBuilder(program, { parameterCount: 1 });
			const block = leaf.createBlock([{ representation: "boxed" }]);
			leaf.setTerminator(block, {
				kind: "return",
				value: inspectCoreBlockParameters(leaf, block)[0]!.value,
			});
			return leaf.finish(block).function;
		});
		const manager = new CoreAnalysisManager(
			program,
			programAnalysisContext(),
			new CoreOptimizationReportBuilder(program),
		);
		const kinds = manager.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, {
			scope: "program",
		}).kinds;
		for (const leaf of leaves)
			expect(kinds.summary(leaf).parameterKinds).toEqual([COMPILER_VALUE_KIND_TOP]);
	});

	function appendWildcardCaller(program: CoreProgram) {
		const wildcard = new CoreFunctionBuilder(program, { parameterCount: 1 });
		const entry = wildcard.createBlock([{ representation: "boxed" }]);
		const condition = inspectCoreBlockParameters(wildcard, entry)[0]!.value;
		const join = wildcard.createBlock([{ representation: "boxed" }]);
		let decision = entry;
		for (let functionIndex = 1; functionIndex < 5; functionIndex++) {
			const selected = wildcard.createBlock();
			const alternate = wildcard.createBlock();
			const [callee] = wildcard.appendInstruction(selected, "createFunction", [], {
				attributes: { functionIndex },
			});
			wildcard.setTerminator(selected, {
				kind: "jump",
				edge: { block: join, arguments: [callee!] },
			});
			wildcard.setTerminator(decision, {
				kind: "branch",
				condition,
				consequent: { block: selected, arguments: [] },
				alternate: { block: alternate, arguments: [] },
			});
			decision = alternate;
		}
		const [lastCallee] = wildcard.appendInstruction(decision, "createFunction", [], {
			attributes: { functionIndex: 5 },
		});
		wildcard.setTerminator(decision, {
			kind: "jump",
			edge: { block: join, arguments: [lastCallee!] },
		});
		const [receiver] = wildcard.appendInstruction(join, "createUndefined", []);
		const [argument] = wildcard.appendInstruction(join, "createString", [], {
			attributes: { stringIndex: 0 },
		});
		const [result] = wildcard.appendInstruction(join, "call", [
			inspectCoreBlockParameters(wildcard, join)[0]!.value,
			receiver!,
			argument!,
		]);
		wildcard.setTerminator(join, { kind: "return", value: result! });
		const { function: caller } = wildcard.finish(entry);
		for (let index = 0; index < 5; index++) appendLeaf(program);
		return caller;
	}

	it("keeps a function no call reaches out of the any-script aggregate", () => {
		const program = analysisProgram();
		appendWildcardCaller(program);
		const isolatedBuilder = new CoreFunctionBuilder(program, {
			parameterCount: 1,
			metadata: { sourcePath: "/isolated.js" },
		});
		const isolatedEntry = isolatedBuilder.createBlock([{ representation: "boxed" }]);
		isolatedBuilder.appendInstruction(isolatedEntry, "createUndefined", []);
		const [isolatedValueInstruction] = isolatedBuilder.bodyInstructionIds(isolatedEntry);
		isolatedBuilder.setTerminator(isolatedEntry, {
			kind: "return",
			value: inspectCoreBlockParameters(isolatedBuilder, isolatedEntry)[0]!.value,
		});
		const isolated = isolatedBuilder.finish(isolatedEntry);
		const manager = new CoreAnalysisManager(
			program,
			programAnalysisContext(),
			new CoreOptimizationReportBuilder(program),
		);
		const initial = manager.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, {
			scope: "program",
		}).kinds;
		expect(initial.summary(isolated.function).parameterKinds).toEqual([0]);

		const editor = CoreEditor.open(program, isolated.function);
		editor.replaceInstruction(isolatedValueInstruction!, "createUndefined", []);
		editor.commit();
		const updated = manager.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, {
			scope: "program",
		}).kinds;

		expect(updated.statistics).toMatchObject({
			affectedFunctions: 1,
			functionsReused: initial.statistics.functions - 1,
			aggregateRecomputations: 0,
		});
		expect(updated.summary(isolated.function).parameterKinds).toEqual([0]);
	});

	it("retracts wildcard return kinds when the independent saturation witness changes", () => {
		const program = analysisProgram();
		const caller = appendWildcardCaller(program);
		const witness = appendLeaf(program);
		const unrelated = appendLeaf(program);
		const initialEdit = CoreEditor.open(program, witness.function);
		const nameStringIndex = initialEdit.appendStringConstants([[97]]);
		initialEdit.replaceInstruction(witness.valueInstruction, "loadGlobalProperty", [], {
			attributes: { nameStringIndex },
		});
		initialEdit.commit();
		const context = programAnalysisContext();
		const createManager = () =>
			new CoreAnalysisManager(
				program,
				context,
				new CoreOptimizationReportBuilder(program),
			);
		const manager = createManager();
		const readKinds = (analyses = manager) =>
			analyses.get(CORE_PROGRAM_VALUE_KIND_ANALYSIS, { scope: "program" }).kinds;
		const initial = readKinds();
		expect(initial.summary(caller).returnKind).toBe(COMPILER_VALUE_KIND_TOP);

		const otherEdit = CoreEditor.open(program, unrelated.function);
		otherEdit.replaceInstruction(unrelated.valueInstruction, "createNumber", [], {
			attributes: { value: 1 },
		});
		otherEdit.commit();
		const saturated = readKinds();
		expect(saturated.values(caller)).toBe(initial.values(caller));

		const removeWitness = CoreEditor.open(program, witness.function);
		removeWitness.replaceInstruction(witness.valueInstruction, "createUndefined", []);
		removeWitness.commit();
		const updated = readKinds();
		expect(updated.summary(caller).returnKind).toBe(
			COMPILER_VALUE_KIND_NUMBER | COMPILER_VALUE_KIND_UNDEFINED,
		);
		expect(updated.summary(caller)).toEqual(readKinds(createManager()).summary(caller));
	});
});
