import { CoreEditor } from "./core-editor.ts";
import { coreAccessorHints, directStringIndex } from "./core-instance-method-hints.ts";
import {
	CORE_ACCESSOR_CANDIDATES_ATTRIBUTE,
	CORE_GUARDED_INLINE_FALLBACK_ATTRIBUTE,
} from "./core-internal-attributes.ts";
import { buildCoreControlFlow, coreTerminatorInput } from "./core-ir-control-flow.ts";
import type {
	CoreBlockId,
	CoreFunctionId,
	CoreInstructionId,
	CoreValueId,
} from "./core-ir.ts";
import { coreReadAccessorSummary } from "./core-read-accessors.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

// The finite-target call dispatch takes at most four guesses.
const MAX_NAMED_ACCESSOR_CANDIDATES = 4;

interface AccessorSite {
	readonly instruction: CoreInstructionId;
	readonly targets: ReadonlyArray<CoreFunctionId>;
	readonly kind: "getter" | "setter" | "has-instance";
	readonly stringIndex?: number;
}

function accessorSites(
	program: CoreProgram,
	fn: CoreFunctionStore,
	hints: ReturnType<typeof coreAccessorHints>,
	accessible: (target: CoreFunctionId) => boolean,
): Array<AccessorSite> {
	const sites: Array<AccessorSite> = [];
	let loopBlocks: Set<CoreBlockId> | undefined;
	const inLoop = (instruction: CoreInstructionId) => {
		loopBlocks ??= new Set(
			buildCoreControlFlow(program, fn.id).loops.flatMap((loop) => [...loop.blocks]),
		);
		return loopBlocks.has(fn.instructionBlock(instruction));
	};
	for (const instruction of fn.instructionIds()) {
		const header = fn.instructionHeader(instruction);
		if (typeof header === "string") continue;
		const opcode = header.opcode;
		if (
			(opcode !== "binary" || hints.hasInstanceTarget === undefined) &&
			opcode !== "loadPropertyStatic" &&
			opcode !== "loadSuperProperty" &&
			opcode !== "storePropertyStatic"
		)
			continue;
		const attributes = fn.instructionAttributes(instruction);
		if (
			attributes[CORE_GUARDED_INLINE_FALLBACK_ATTRIBUTE] === true ||
			fn.instructionEffectRefinement(instruction) !== undefined ||
			fn.instructionKind(fn.blockTerminator(fn.instructionBlock(instruction))) === "guard"
		)
			continue;
		if (opcode === "binary") {
			if (attributes.operator !== "instanceof" || hints.hasInstanceTarget === undefined)
				continue;
			const rhs = fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + 1);
			const target = hints.hasInstanceTarget(fn, rhs);
			if (target !== undefined && inLoop(instruction))
				sites.push({ instruction, targets: [target], kind: "has-instance" });
			continue;
		}
		const setter = opcode === "storePropertyStatic";
		const start = fn.kernel.instructionOperandStart(instruction);
		const superRead = opcode === "loadSuperProperty";
		const stringIndex = superRead
			? directStringIndex(fn, fn.kernel.operandAt(start + 1))
			: attributes.stringIndex;
		if (typeof stringIndex !== "number") continue;
		const receiverTarget = setter
			? hints.receiverSetter(fn, fn.kernel.operandAt(start), stringIndex)
			: hints.receiverGetter(fn, fn.kernel.operandAt(start), stringIndex);
		let targets: ReadonlyArray<CoreFunctionId> | undefined =
			receiverTarget === undefined ? undefined : [receiverTarget];
		if (targets === undefined) {
			// Every Array, String and TypedArray reads `length` as its own value, and the
			// native loop planners bound their regions by those loads, so a class getter of
			// that name rarely repays a probe on a receiver nothing else identifies.
			if (
				superRead ||
				!inLoop(instruction) ||
				hints.ordinary.has(stringIndex) ||
				program.stringConstantText(stringIndex) === "length"
			)
				continue;
			// The call dispatches over the candidates behind callee checks, so each one has
			// to inline; a name more classes share keeps the site's own access.
			targets = (setter ? hints.setters : hints.getters).get(stringIndex);
			if (
				targets === undefined ||
				targets.length > MAX_NAMED_ACCESSOR_CANDIDATES ||
				!targets.every(accessible)
			)
				continue;
		}
		if (
			attributes.knownOwnSlot !== undefined ||
			(!setter &&
				fn.valueRepresentation(
					fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction)),
				) !== "boxed")
		)
			continue;
		sites.push({ instruction, targets, stringIndex, kind: setter ? "setter" : "getter" });
	}
	return sites;
}

/** A probe hit calls the method the receiver actually supplied. A miss evaluates the original operation once. */
function exposeAccessorSite(
	fn: CoreFunctionStore,
	editor: CoreEditor,
	site: AccessorSite,
) {
	const { instruction } = site;
	const block = fn.instructionBlock(instruction);
	const originalTerminator = fn.blockTerminator(block);
	const sourcePosition = fn.instructionSourcePosition(instruction);
	const operandStart = fn.kernel.instructionOperandStart(instruction);
	const operands = Array.from(
		{ length: fn.kernel.instructionOperandCount(instruction) },
		(_, i) => fn.kernel.operandAt(operandStart + i),
	);
	const instance = site.kind === "has-instance";
	const lookup = operands[instance ? 1 : 0]!;
	const receiver =
		fn.instructionOpcodeName(instruction) === "loadSuperProperty" ? operands[2]! : lookup;
	const argument = instance
		? operands[0]
		: site.kind === "setter"
			? operands[1]
			: undefined;
	const result =
		site.kind === "setter"
			? undefined
			: fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
	const tail: Array<CoreInstructionId> = [];
	for (
		let next = fn.instructionNext(instruction);
		next !== undefined && next !== originalTerminator;
		next = fn.instructionNext(next)
	)
		tail.push(next);
	const call = editor.createBlock();
	const fallback = editor.createBlock();
	const join = editor.createBlock(
		result === undefined ? [] : [{ representation: fn.valueRepresentation(result) }],
	);
	const handler = fn.kernel.blockHandlerBlock(block);
	if (handler !== undefined) {
		const start = fn.kernel.blockHandlerArgumentStart(block);
		const args = Array.from(
			{ length: fn.kernel.blockHandlerArgumentCount(block) },
			(_, index) => fn.kernel.handlerArgumentAt(start + index),
		);
		for (const created of [call, fallback, join])
			editor.setHandler(created, handler, args);
	}
	for (const moved of tail) editor.moveInstruction(moved, join);
	const joined: Array<CoreValueId> = [];
	if (result !== undefined) {
		joined.push(fn.kernel.blockParameterValue(fn.kernel.blockParameterStart(join)));
		editor.replaceValueUses(result, joined[0]!);
	}
	editor.setTerminator(join, {
		...coreTerminatorInput(fn, originalTerminator),
		sourcePosition: fn.instructionSourcePosition(originalTerminator),
	});
	editor.removeInstruction(originalTerminator);
	editor.moveInstruction(instruction, fallback);
	editor.replaceInstruction(
		instruction,
		fn.instructionOpcodeName(instruction),
		operands,
		{
			attributes: {
				...fn.instructionAttributes(instruction),
				[CORE_GUARDED_INLINE_FALLBACK_ATTRIBUTE]: true,
			},
			sourcePosition,
		},
	);
	editor.setTerminator(fallback, {
		kind: "jump",
		edge: { block: join, arguments: result === undefined ? [] : [result] },
		sourcePosition,
	});
	const key = editor.appendInstruction(block, "createUndefined", [], { sourcePosition })
		.outputs[0]!;
	const [accessor, found] = editor.appendInstruction(block, "probeRead", [lookup, key], {
		attributes: {
			readKind: site.kind,
			...(site.stringIndex === undefined ? {} : { stringIndex: site.stringIndex }),
			[CORE_ACCESSOR_CANDIDATES_ATTRIBUTE]: site.targets,
		},
		outputRepresentations: ["boxed", "boolean"],
		sourcePosition,
	}).outputs;
	editor.setTerminator(block, {
		kind: "branch",
		condition: found!,
		consequent: { block: call, arguments: [] },
		alternate: { block: fallback, arguments: [] },
		sourcePosition,
	});
	let value = editor.appendInstruction(
		call,
		"call",
		argument === undefined ? [accessor!, receiver] : [accessor!, receiver, argument],
		{ outputRepresentations: ["boxed"], sourcePosition },
	).outputs[0]!;
	if (instance) {
		const negated = editor.appendInstruction(call, "unary", [value], {
			attributes: { operator: "!" },
			outputRepresentations: ["boolean"],
			sourcePosition,
		}).outputs[0]!;
		value = editor.appendInstruction(call, "unary", [negated], {
			attributes: { operator: "!" },
			outputRepresentations: [fn.valueRepresentation(result!)],
			sourcePosition,
		}).outputs[0]!;
	}
	editor.setTerminator(call, {
		kind: "jump",
		edge: { block: join, arguments: result === undefined ? [] : [value] },
		sourcePosition,
	});
}

/**
 * Class accessors run through each access site's rooted miss path and a generic
 * call. Receiver origins nominate getters on constructed and literal objects,
 * including a super lookup on the current prototype of a captured home object.
 * Without a receiver hint a name in a loop repays the probe only when the few
 * accessors of that name can all expand inline behind their callee checks.
 *
 * Class definitions also nominate an own @@hasInstance method for a loop test.
 * Exposing again after inlining reaches sites a callee carried into a caller's loop.
 * Each site retains a marked fallback to prevent repeated exposure.
 */
export class CoreAccessorCallExposure {
	readonly #program: CoreProgram;
	readonly #hints: ReturnType<typeof coreAccessorHints>;
	readonly #small = new Map<CoreFunctionId, boolean>();

	constructor(program: CoreProgram) {
		this.#program = program;
		this.#hints = coreAccessorHints(program);
	}

	/** Exposes implicit calls in the supplied functions and returns the functions it changed. */
	expose(functions: Iterable<CoreFunctionId>): Array<CoreFunctionId> {
		const hints = this.#hints;
		if (
			hints.getters.size === 0 &&
			hints.setters.size === 0 &&
			hints.hasInstanceTarget === undefined
		)
			return [];
		const program = this.#program;
		const changed: Array<CoreFunctionId> = [];
		for (const functionId of functions) {
			const fn = program.function(functionId);
			const sites = accessorSites(program, fn, hints, (target) =>
				this.#accessible(target),
			);
			if (sites.length === 0) continue;
			const editor = CoreEditor.open(program, functionId);
			for (const site of sites) exposeAccessorSite(fn, editor, site);
			editor.commit();
			changed.push(functionId);
		}
		return changed;
	}

	// A name alone justifies a loop probe only when the accessor can expand inline:
	// a straight-line getter, which takes no arguments, or setter, which takes one.
	#accessible(target: CoreFunctionId): boolean {
		let admitted = this.#small.get(target);
		if (admitted === undefined) {
			const accessor = this.#program.function(target);
			const cfg = buildCoreControlFlow(this.#program, target);
			admitted =
				coreReadAccessorSummary(accessor, cfg) !== undefined ||
				(accessor.parameterCount <= 1 &&
					cfg.reachable.size <= 2 &&
					cfg.loops.length === 0 &&
					[...accessor.instructionIds()].length <= 12);
			this.#small.set(target, admitted);
		}
		return admitted;
	}
}
