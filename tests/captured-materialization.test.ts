import { expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { CoreAnalysisManager } from "../src/compiler/core/core-analysis-manager.ts";
import { deferCapturedAllocations } from "../src/compiler/core/core-captured-materialization.ts";
import {
	buildCoreControlFlow,
	coreTerminatorInput,
} from "../src/compiler/core/core-ir-control-flow.ts";
import { verifyCoreProgram } from "../src/compiler/core/core-ir-verifier.ts";
import { coreFunctionId } from "../src/compiler/core/core-ir.ts";
import type { CoreValueId } from "../src/compiler/core/core-ir.ts";
import {
	CORE_CONSTRUCTION_ANNOTATION_PASSES,
	CORE_CONSTRUCTION_NORMALIZATION_PASSES,
} from "../src/compiler/core/core-local-passes.ts";
import { CoreOptimizationReportBuilder } from "../src/compiler/core/core-optimization-report.ts";
import { CoreFunctionPassScheduler } from "../src/compiler/core/core-pass-manager.ts";
import { runSemanticAnalysisForGraph } from "../src/compiler/frontend/analyze-module-graph.ts";
import { certifyProgramClosure } from "../src/compiler/frontend/certify-closure.ts";
import { buildModuleGraph } from "../src/compiler/frontend/module-graph.ts";
import { constructSemanticProgramCore } from "../src/compiler/pipeline/compile-core-common.ts";
import {
	compilerProgramFactsFromConfig,
	withProgramClosure,
} from "../src/compiler/shared/compiler-facts.ts";
import { inspectCoreValueDefinition } from "./helpers/core-inspection.ts";

function construct(source: string, evalEnabled = false, strict = true) {
	const config = resolveBuildConfig({ engine: { eval: evalEnabled, realms: false } });
	const graph = buildModuleGraph(strict ? "/capture-cohort.mjs" : "/capture-cohort.cjs", {
		entrySource: source,
		entryGoal: strict ? "module" : "cjs",
		entryStrict: strict,
		buildConfig: config,
	});
	const compilation = constructSemanticProgramCore(
		runSemanticAnalysisForGraph(graph),
		{
			facts: withProgramClosure(
				compilerProgramFactsFromConfig(config),
				certifyProgramClosure(graph, config, {
					relocatableArtifact: false,
					hostWireSplicing: false,
				}),
			),
		},
		(_phase, run) => run(),
	);
	const { program, context } = compilation;
	const report = new CoreOptimizationReportBuilder(program);
	for (const id of program.functionIds()) {
		const analyses = new CoreAnalysisManager(program, context, report);
		new CoreFunctionPassScheduler(program, context, analyses, report, id).runComponent(
			"canonicalize",
			CORE_CONSTRUCTION_ANNOTATION_PASSES,
		);
		new CoreFunctionPassScheduler(program, context, analyses, report, id, {
			localOptimization: true,
		}).runComponent("canonicalize", CORE_CONSTRUCTION_NORMALIZATION_PASSES);
	}
	return compilation;
}

const helpers = `
function first(value) { return value > 0 ? second(value - 1) : 1; }
function second(value) { return value > 0 ? first(value - 1) : 2; }
`;

const indirectHelpers = `
function first(value) { return (() => second(value))(); }
function second(value) { return value; }
`;

it.each([
	{
		name: "short-circuit fast return",
		body: `${helpers} if (!values || values.length === 0) return 0; return first(values.length);`,
		admitted: true,
	},
	{
		name: "indirect closure observer",
		body: `${indirectHelpers} if (!values) return 0; return first(values.length);`,
		admitted: true,
	},
	{
		name: "indirect closure observer returned after the guard",
		body: `${indirectHelpers} if (!values) return 0; return first;`,
		admitted: true,
	},
	{
		name: "indirect closure observer escapes before the guard",
		body: `${indirectHelpers} globalThis.saved = first; if (!values) return 0; return first(values.length);`,
		admitted: false,
	},
	{
		name: "binding read before the guard",
		body: `${helpers} globalThis.saved = first; if (!values) return 0; return second(values.length);`,
		admitted: false,
	},
	{
		name: "external observer before the guard",
		body: `${helpers} globalThis.saved = () => first; if (!values) return 0; return second(values.length);`,
		admitted: false,
	},
	{
		name: "binding reassignment",
		body: `${helpers} if (!values) return 0; first = () => 7; return second(values.length);`,
		admitted: false,
	},
	{
		name: "repeated loop destination",
		body: `${helpers} while (values.next()) { if (values.skip()) continue; values.observe(first); } return 0;`,
		admitted: false,
	},
	{
		name: "exception handler owner",
		body: `${helpers} try { if (!values) return 0; return first(values.length); } catch { return 3; }`,
		admitted: false,
	},
	{
		name: "const bindings in their dead zone",
		body: `const second = () => values.length; const first = () => second; if (!values) return 0; return first;`,
		admitted: true,
	},
	{
		name: "closure passed by one arm of a conditional",
		body: `const second = () => values.length; const first = () => second; return values ? first : 0;`,
		admitted: true,
	},
	{
		name: "binding read after the conditional",
		body: `const second = () => values.length; const first = () => second; const picked = values ? first : 0; globalThis.saved = second; return picked;`,
		admitted: false,
	},
	{
		name: "conditional repeated in a loop",
		body: `const second = () => values.length; const first = () => second; for (const value of values) globalThis.saved = value ? first : 0; return 0;`,
		admitted: false,
	},
])("preserves captured closure admission for $name", ({ body, admitted }) => {
	const compilation = construct(
		`function owner(values) { ${body} } globalThis.owner = owner;`,
	);
	const { program } = compilation;
	const owner = [...program.functionIds()]
		.map((id) => program.function(id))
		.find((fn) => program.stringConstantText(fn.metadata.nameStringIndex) === "owner")!;
	expect(owner).toBeDefined();
	const allocations = [...owner.instructionIds()].filter((instruction) => {
		if (owner.instructionKind(instruction) !== "operation") return false;
		if (owner.instructionOpcodeName(instruction) !== "createFunction") return false;
		const target = owner.instructionAttributes(instruction).functionIndex;
		return (
			typeof target === "number" &&
			["first", "second"].includes(
				program.stringConstantText(
					program.function(coreFunctionId(target)).metadata.nameStringIndex,
				),
			)
		);
	});
	expect(allocations.length).toBeGreaterThan(0);
	const origins = allocations.map((instruction) => owner.instructionBlock(instruction));
	deferCapturedAllocations(compilation);
	for (const [index, instruction] of allocations.entries())
		expect(owner.instructionBlock(instruction) !== origins[index]).toBe(admitted);
	if (admitted) {
		const zero = (value: CoreValueId) => {
			const definition = inspectCoreValueDefinition(owner, value);
			return (
				definition.kind === "instruction" &&
				owner.instructionOpcodeName(definition.instruction) === "createNumber" &&
				owner.instructionAttributes(definition.instruction).value === 0
			);
		};
		const zeroPaths = [...owner.blockIds()].filter((block) => {
			const exit = coreTerminatorInput(owner, owner.blockTerminator(block));
			if (exit.kind === "return") return exit.value !== undefined && zero(exit.value);
			return exit.kind === "jump" && exit.edge.arguments.some(zero);
		});
		expect(zeroPaths.length).toBeGreaterThan(0);
		const flow = buildCoreControlFlow(program, owner.id);
		const reachesZero = new Set(zeroPaths);
		const pending = [...zeroPaths];
		while (pending.length > 0)
			for (const edge of flow.predecessors[pending.pop()!] ?? []) {
				if (reachesZero.has(flow.edges.from(edge))) continue;
				reachesZero.add(flow.edges.from(edge));
				pending.push(flow.edges.from(edge));
			}
		for (const instruction of allocations)
			expect(reachesZero.has(owner.instructionBlock(instruction))).toBe(false);
	}
	verifyCoreProgram(program);
});

it.each([
	{ evalEnabled: true, strict: true, ownerEval: true },
	{ evalEnabled: true, strict: false, ownerEval: true },
])(
	"retains closure initialization with eval=$evalEnabled, strict=$strict and a direct eval in the owner=$ownerEval",
	({ evalEnabled, strict, ownerEval }) => {
		const compilation = construct(
			`function owner(values) { ${helpers} ${ownerEval ? 'eval("0");' : ""} if (!values) return 0; return first(values.length); } globalThis.owner = owner;`,
			evalEnabled,
			strict,
		);
		expect(deferCapturedAllocations(compilation)).toBe(0);
	},
);

it("defers private CommonJS closures past an early return without changing sloppy mode", () => {
	const compilation = construct(
		`function owner(values) { ${helpers} if (!values) return 0; return first(values.length); } globalThis.owner = owner;`,
		false,
		false,
	);
	expect(deferCapturedAllocations(compilation)).toBe(2);
	verifyCoreProgram(compilation.program);
});

it.each([
	{ reach: "run-time code can only be global", extra: "" },
	{ reach: "a direct eval cannot see the owner's closures", extra: ' eval("owner");' },
])("defers closure initialization when $reach", ({ extra }) => {
	const compilation = construct(
		`function owner(values) { ${helpers} if (!values) return 0; return first(values.length); } globalThis.owner = owner;${extra}`,
		true,
	);
	expect(deferCapturedAllocations(compilation)).toBeGreaterThan(0);
	verifyCoreProgram(compilation.program);
});

it("defers a captured suffix rest behind the same early return", () => {
	const compilation = construct(
		`function owner(first, ...values) { if (!first) return 0; return () => values.length; } globalThis.owner = owner;`,
	);
	expect(deferCapturedAllocations(compilation)).toBeGreaterThan(0);
	verifyCoreProgram(compilation.program);
});
