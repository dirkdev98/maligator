import type { CoreInstructionId, CoreValueId } from "./core-ir.ts";
import type { CoreStaticValue, CoreStaticValueAnalysis } from "./core-static-values.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

// CreateArrayFromList or ArrayCreate builds these results in the builtin's realm.
// The copies that static array copies and singleton `flat` iteration describe exactly
// (`toReversed`, `with`, `toSpliced`, `slice`, `concat`, `flat`, `flatMap`) stay out:
// their receiver often looks escaped until its own method load resolves, and an early
// contents-free description lets method resolution commit before those exact folds run.
const LIST_RESULTS = new Set([
	"Object.keys",
	"Object.values",
	"Object.entries",
	"Object.getOwnPropertyNames",
	"Object.getOwnPropertySymbols",
	"Reflect.ownKeys",
	"Array.prototype.toSorted",
]);

// ArraySpeciesCreate builds these results from the receiver's `constructor`.
const SPECIES_RESULTS = new Set([
	"Array.prototype.map",
	"Array.prototype.filter",
	"Array.prototype.splice",
]);

/**
 * Describes the result of a builtin that always returns a new intrinsic Array, with
 * unknown length and elements. Its methods are then the Array prototype's until the
 * array escapes. Every user callback or coercion such a builtin runs either precedes
 * the allocation or never receives the result, so the array has no own named keys
 * when the call returns. The caller must prove a canonical call in the locked single
 * realm.
 */
export function coreStaticFreshArrayResult(
	program: CoreProgram,
	fn: CoreFunctionStore,
	analysis: CoreStaticValueAnalysis,
	instruction: CoreInstructionId,
	value: CoreValueId,
	operation: string,
	receiver: CoreValueId,
	args: ReadonlyArray<CoreValueId>,
): CoreStaticValue | undefined {
	const dependencies = new Set(["primordials.locked", "realm.current"]);
	if (operation === "String.prototype.split") {
		// A separator with a `@@split` method returns whatever that method returns.
		const separator =
			args[0] === undefined ? undefined : analysis.queryAt(args[0], instruction);
		if (separator !== undefined) {
			if (separator.kind !== "known") return undefined;
			if (separator.brand !== "undefined" && separator.brand !== "null") {
				const splitter = analysis.inherited(separator, { symbol: "%Symbol.split%" });
				if (splitter?.kind !== "absent") return undefined;
				for (const dependency of splitter.dependencies) dependencies.add(dependency);
			}
		}
	} else if (SPECIES_RESULTS.has(operation)) {
		// The locked intrinsic Array constructor keeps its default species getter.
		const source = analysis.queryAt(receiver, instruction);
		if (
			source.kind !== "known" ||
			source.brand !== "array" ||
			source.prototype.kind !== "intrinsic" ||
			source.prototype.id !== "Array.prototype"
		)
			return undefined;
		const constructor = analysis.inherited(source, "constructor");
		if (
			constructor?.kind !== "descriptor" ||
			constructor.resolution?.value?.[0] !== "Array" ||
			constructor.resolution.getter !== undefined
		)
			return undefined;
		for (const dependency of constructor.dependencies) dependencies.add(dependency);
	} else if (!LIST_RESULTS.has(operation)) return undefined;
	const prototype = { kind: "intrinsic", id: "Array.prototype" } as const;
	return {
		kind: "known",
		value,
		description: program.staticDescriptions.intern({
			kind: "array",
			prototype,
			length: null,
			properties: [],
			ownKeysComplete: false,
			unknownOwnKeys: { numeric: true, named: ["length"], symbols: false },
		}),
		brand: "array",
		exactBrand: "Array",
		prototype,
		identity: { kind: "fresh-per-evaluation", function: fn.id, value },
		state: "initial-allocation",
		operands: [],
		allocationIdentities: [],
		environmentDependencies: [...dependencies],
	};
}
