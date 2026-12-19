import { expect, test } from "vitest";
import { lowerSemanticProgramToCore } from "../src/compiler/core/core-frontend.ts";
import type {
	CoreDirectEntryPlan,
	CoreOptimizationPlan,
	CorePlanRepresentation,
	CorePlanSpecialization,
} from "../src/compiler/core/core-ir-regions.ts";
import { coreFunctionId, coreInstructionId } from "../src/compiler/core/core-ir.ts";
import { buildCoreSpecializationRecipeTable } from "../src/compiler/core/core-specialization-recipes.ts";
import type { CoreProgram } from "../src/compiler/core/core-store.ts";
import { parseModule } from "../src/compiler/frontend/parser.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import type { SourceRecordReferences } from "../src/compiler/frontend/source-function-origins.ts";
import { compileConstructedCoreToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import { nativeFunctionKeyOrigins } from "../src/compiler/target/native-function-key-origins.ts";
import {
	nativeFunctionKey,
	sealNativeFunctionKeyIdentities,
} from "../src/compiler/target/native-function-key.ts";

function nativeKeys(
	source: string,
	inspect?: (program: CoreProgram, plan: CoreOptimizationPlan) => void,
): ReadonlyMap<string, string | undefined> {
	const semantic = analyzeSourceAndRunSemanticAnalysis(
		source,
		"/native-function-key.mjs",
		parseModule(source),
	);
	let references: SourceRecordReferences | undefined;
	let keys: ReadonlyArray<string | undefined> = [];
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
				receive: (received) => {
					keys = received;
				},
			},
			afterCoreOptimization: (program, _context, _report, plan) =>
				inspect?.(program, plan),
		},
	);
	const names = new Map<string, string | undefined>();
	image.runtime.functions.forEach((fn, index) => {
		const name = String.fromCharCode(
			...(image.runtime.stringConstants[fn.nameStringIndex] ?? []),
		);
		if (name !== "") names.set(name, keys[index]);
	});
	return names;
}

const comparator = `
	function compare(left, right) {
		return left < right ? -1 : left > right ? 1 : 0;
	}
	function order(left, right) {
		const result = compare(left, right);
		return result < 0 ? "before" : result > 0 ? "after" : "same";
	}
	export function main(values) {
		let text = "";
		for (let index = 1; index < values.length; index++)
			text += order(values[index - 1], values[index]);
		return text;
	}
`;

test("an edit that shifts function and string IDs keeps an unchanged function's key", () => {
	const original = nativeKeys(comparator);
	// Source positions key by line and column, so the insertion keeps every line in place.
	const shifted = nativeKeys(
		`function inserted(value) { return value > 0 ? "an inserted literal" : String(value); } globalThis.sink = inserted;${comparator}`,
	);
	expect(shifted.get("order")).toBeDefined();
	expect(shifted.get("order")).toBe(original.get("order"));
	expect(shifted.get("compare")).toBe(original.get("compare"));
});

test("a callee whose result range changes changes its caller's key", () => {
	const original = nativeKeys(comparator);
	const edited = nativeKeys(comparator.replace("? -1 :", "? -2 :"));
	expect(edited.get("compare")).not.toBe(original.get("compare"));
	expect(edited.get("order")).not.toBe(original.get("order"));
});

/** The comparator's optimized Core and plan, with a lookup of its functions by name. */
function optimizedComparator() {
	let optimized: { program: CoreProgram; plan: CoreOptimizationPlan } | undefined;
	nativeKeys(comparator, (program, plan) => {
		optimized = { program, plan };
	});
	const { program, plan } = optimized!;
	const named = (name: string) =>
		[...program.functionIds()].find(
			(id) =>
				program.function(id).metadata.nameStringIndex >= 0 &&
				program.stringConstantText(program.function(id).metadata.nameStringIndex) ===
					name,
		)!;
	return { program, plan, named };
}

test("a callee entry whose ABI changes changes its caller's key", () => {
	const { program, plan, named } = optimizedComparator();
	const caller = named("order");
	const callee = named("compare");
	const call = coreInstructionId(0);
	const key = (parameterRepresentations: ReadonlyArray<CorePlanRepresentation>) => {
		const entry: CoreDirectEntryPlan = {
			id: 0,
			function: callee,
			callSites: [{ caller, instruction: call }],
			parameterRepresentations,
			resultRepresentation: "i32",
			target: "native",
			fallback: "canonical-core",
			cost: { generatedCode: 0, compilerWork: 0, runtimeBenefit: 0 },
		};
		const identities = sealNativeFunctionKeyIdentities(
			program,
			{ ...plan, directEntries: [entry] },
			[...program.functionIds()].map((id) => coreFunctionId(id)),
			[],
		);
		return nativeFunctionKey(identities, {
			fn: program.function(caller),
			flags: 0,
			blockOrder: plan.blockOrders.find((order) => order.function === caller)!.blocks,
			recipeTable: plan.recipes,
			recipeRows: [],
			instructionFacts: [],
			directEntryPlans: [],
			plans: [],
			directEntryTargets: new Map([[call, { target: callee, guarded: false }]]),
			directEntryIds: new Map([[call, 0]]),
			layoutSites: undefined,
			layoutMethodCalls: undefined,
		});
	};
	expect(key(["i32", "i32"])).toBe(key(["i32", "i32"]));
	expect(key(["f64", "i32"])).not.toBe(key(["i32", "i32"]));
});

function recipeRowKey(id: (caller: number) => string, targetName: string): string {
	const { program, plan, named } = optimizedComparator();
	const caller = named("order");
	const target = named(targetName);
	const recipe = {
		id: id(caller),
		kind: "function-call-chain",
		function: caller,
		anchors: [coreInstructionId(0)],
		claimedInstructions: [coreInstructionId(0), coreInstructionId(1)],
		ordinaryBlocks: [],
		exceptionalBlocks: [],
		representation: "tagged",
		requiredRepresentations: [],
		target: "native",
		fallback: "canonical-core",
		semanticProtectors: [],
		targetFunctions: [target],
		admission: { anchor: coreInstructionId(0), mode: "stable" },
		composition: "exclusive",
		cost: { generatedCode: 1, compilerWork: 1, runtimeBenefit: 1 },
		functionCall: {
			property: coreInstructionId(0),
			call: coreInstructionId(1),
			targetFunction: target,
		},
	} as unknown as CorePlanSpecialization;
	const identities = sealNativeFunctionKeyIdentities(
		program,
		plan,
		[...program.functionIds()].map((fn) => coreFunctionId(fn)),
		[],
	);
	return nativeFunctionKey(identities, {
		fn: program.function(caller),
		flags: 0,
		blockOrder: plan.blockOrders.find((order) => order.function === caller)!.blocks,
		recipeTable: buildCoreSpecializationRecipeTable([recipe]),
		recipeRows: [0],
		instructionFacts: [],
		directEntryPlans: [],
		plans: [],
		directEntryTargets: new Map(),
		directEntryIds: new Map(),
		layoutSites: undefined,
		layoutMethodCalls: undefined,
	});
}

test("a recipe row's id, which numbers its function, stays out of the key", () => {
	expect(recipeRowKey((caller) => `function-call-chain:${caller}:0`, "compare")).toBe(
		recipeRowKey((caller) => `function-call-chain:${caller + 7}:0`, "compare"),
	);
});

test("a recipe row whose target function changes changes its function's key", () => {
	expect(recipeRowKey((caller) => `function-call-chain:${caller}:0`, "main")).not.toBe(
		recipeRowKey((caller) => `function-call-chain:${caller}:0`, "compare"),
	);
});
