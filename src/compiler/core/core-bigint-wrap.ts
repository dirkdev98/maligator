import { COMPILER_VALUE_KIND_BIGINT } from "../shared/compiler-value-kinds.ts";
import type { CoreControlFlow } from "./core-ir-control-flow.ts";
import type { CoreValueKindAnalysis } from "./core-ir-value-kinds.ts";
import type { CoreBlockId, CoreInstructionId, CoreValueId } from "./core-ir.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

/**
 * A wrapping BigInt chain computes in 64 bits because its only consumer reads the
 * result modulo 2^64. These operators keep that sound: each result's low 64 bits
 * depend only on the operands' low 64 bits, in two's complement for negative values.
 */
const WRAP_OPERATORS: ReadonlySet<string> = new Set(["+", "-", "*", "&", "|", "^"]);

// A Number conversion of a smaller mask is exact.
const MASK_LIMIT = 1n << 53n;

/** How a wrapping chain's single consumer reads its value. */
export type CoreBigIntWrapFinish =
	| { readonly kind: "width"; readonly bits: number; readonly signed: boolean }
	| { readonly kind: "number" };

export interface CoreBigIntWrapLeaf {
	readonly kind: "constant" | "number-source";
	readonly node: CoreInstructionId;
	readonly position: 0 | 1;
	readonly definition: CoreInstructionId;
}

export interface CoreBigIntWrapCarry {
	readonly node: CoreInstructionId;
	readonly position: 0 | 1;
	readonly width: number;
	readonly signed: boolean;
	readonly exitBlock?: CoreBlockId;
}

function operand(fn: CoreFunctionStore, instruction: CoreInstructionId, index: number) {
	return fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + index);
}

function definition(
	fn: CoreFunctionStore,
	value: CoreValueId,
): CoreInstructionId | undefined {
	if (fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
	const owner = fn.kernel.valueDefinitionOwner(value) as CoreInstructionId;
	return fn.instructionKind(owner) === "operation" ? owner : undefined;
}

function numberConstant(fn: CoreFunctionStore, value: CoreValueId): number | undefined {
	const owner = definition(fn, value);
	if (
		owner === undefined ||
		!["createNumber", "createF64", "createI32"].includes(fn.instructionOpcodeName(owner))
	)
		return undefined;
	const immediate = fn.instructionAttributes(owner).value;
	return typeof immediate === "number" ? immediate : undefined;
}

function bigintConstant(
	program: CoreProgram,
	fn: CoreFunctionStore,
	value: CoreValueId,
): bigint | undefined {
	const owner = definition(fn, value);
	if (owner === undefined || fn.instructionOpcodeName(owner) !== "createBigint")
		return undefined;
	const index = fn.instructionAttributes(owner).bigintIndex;
	return typeof index === "number" ? program.bigintConstants[index] : undefined;
}

export function coreBigIntWrapOperator(operator: unknown): operator is string {
	return typeof operator === "string" && WRAP_OPERATORS.has(operator);
}

/**
 * The chain operands native code reads without a BigInt box: constants, whose low 64
 * bits are known, and `BigInt(n)` calls whose only use is their node. Such a call
 * converts an integral Number straight to bits and runs as before otherwise, so
 * `singleUseBefore` must also place it ahead of its node in the same block.
 */
export function coreBigIntWrapLeaves(
	program: CoreProgram,
	fn: CoreFunctionStore,
	chain: ReadonlyArray<CoreInstructionId>,
	singleUseBefore: (
		value: CoreValueId,
		source: CoreInstructionId,
		node: CoreInstructionId,
	) => boolean,
): ReadonlyArray<CoreBigIntWrapLeaf> {
	const leaves: Array<CoreBigIntWrapLeaf> = [];
	let chainValue: CoreValueId | undefined;
	for (const node of chain.slice(0, -1)) {
		for (const position of [0, 1] as const) {
			const value = operand(fn, node, position);
			if (value === chainValue) continue;
			const source = definition(fn, value);
			if (source === undefined) continue;
			if (bigintConstant(program, fn, value) !== undefined) {
				leaves.push(
					Object.freeze({ kind: "constant", node, position, definition: source }),
				);
				continue;
			}
			if (fn.instructionOpcodeName(source) !== "callKnown") continue;
			const attrs = fn.instructionAttributes(source);
			if (
				attrs.operation === "BigInt" &&
				!attrs.construct &&
				attrs.argumentMode === undefined &&
				fn.kernel.instructionOperandCount(source) === 2 &&
				singleUseBefore(value, source, node)
			) {
				leaves.push(
					Object.freeze({ kind: "number-source", node, position, definition: source }),
				);
			}
		}
		chainValue = fn.kernel.resultAt(fn.kernel.instructionResultStart(node));
	}
	return Object.freeze(leaves);
}

/** Whether a binary operation can be computed modulo 2^64 inside a wrapping chain. */
export function coreBigIntWrapNode(
	fn: CoreFunctionStore,
	kinds: CoreValueKindAnalysis,
	instruction: CoreInstructionId,
): boolean {
	const operator = fn.instructionAttributes(instruction).operator;
	return (
		fn.instructionKind(instruction) === "operation" &&
		fn.instructionOpcodeName(instruction) === "binary" &&
		coreBigIntWrapOperator(operator) &&
		fn.kernel.instructionOperandCount(instruction) === 2 &&
		[0, 1].every(
			(index) =>
				kinds.kindMask(operand(fn, instruction, index)) === COMPILER_VALUE_KIND_BIGINT,
		)
	);
}

/**
 * The consumer `finish` of the chain whose last node `last` produces `value`:
 * `BigInt.asUintN`/`asIntN` with a constant width of at most 64, or `Number` of a
 * mask with a non-negative constant below 2^53, whose value is exactly its low bits.
 */
export function coreBigIntWrapFinish(
	program: CoreProgram,
	fn: CoreFunctionStore,
	last: CoreInstructionId,
	finish: CoreInstructionId,
	value: CoreValueId,
): CoreBigIntWrapFinish | undefined {
	if (
		fn.instructionKind(finish) !== "operation" ||
		fn.instructionOpcodeName(finish) !== "callKnown"
	)
		return undefined;
	const attributes = fn.instructionAttributes(finish);
	if (attributes.construct || attributes.argumentMode !== undefined) return undefined;
	const count = fn.kernel.instructionOperandCount(finish);
	if (
		attributes.operation === "BigInt.asUintN" ||
		attributes.operation === "BigInt.asIntN"
	) {
		const bits = count === 3 ? numberConstant(fn, operand(fn, finish, 1)) : undefined;
		return bits !== undefined &&
			Number.isInteger(bits) &&
			bits >= 1 &&
			bits <= 64 &&
			operand(fn, finish, 2) === value
			? { kind: "width", bits, signed: attributes.operation === "BigInt.asIntN" }
			: undefined;
	}
	if (attributes.operation !== "Number" || count < 2 || operand(fn, finish, 1) !== value)
		return undefined;
	if (fn.instructionAttributes(last).operator !== "&") return undefined;
	const mask = [0, 1]
		.map((index) => bigintConstant(program, fn, operand(fn, last, index)))
		.find(
			(constant) => constant !== undefined && constant >= 0n && constant < MASK_LIMIT,
		);
	return mask === undefined ? undefined : { kind: "number" };
}

/** Certifies that the wrapped result can stay in a native local across the back edge. */
export function coreBigIntWrapCarry(
	program: CoreProgram,
	fn: CoreFunctionStore,
	chain: ReadonlyArray<CoreInstructionId>,
	cfg: CoreControlFlow,
	uses: (
		value: CoreValueId,
	) => ReadonlyArray<{ instruction: CoreInstructionId; position: number }>,
	controlUses: (value: CoreValueId) => ReadonlyArray<CoreBlockId>,
): CoreBigIntWrapCarry | undefined {
	if (fn.isGenerator) return undefined;
	const last = chain.at(-2)!;
	const finish = chain.at(-1)!;
	const kernel = fn.kernel;
	const wrap = coreBigIntWrapFinish(
		program,
		fn,
		last,
		finish,
		kernel.resultAt(kernel.instructionResultStart(last)),
	);
	if (wrap?.kind !== "width") return undefined;
	const result = kernel.resultAt(kernel.instructionResultStart(finish));
	if (uses(result).length !== 0) return undefined;
	const [latch, extraUse] = controlUses(result);
	if (latch === undefined || extraUse !== undefined) return undefined;

	const edges = cfg.successors[latch] ?? [];
	const backEdge = edges.find(
		(edge) =>
			cfg.edges.kind(edge) === "ordinary" && cfg.edges.arguments(edge).includes(result),
	);
	if (backEdge === undefined) return undefined;
	const header = cfg.edges.to(backEdge);
	const loop = cfg.loops.find((candidate) => candidate.header === header);
	const block = fn.instructionBlock(finish);
	if (
		loop?.latches.size !== 1 ||
		!loop.latches.has(latch) ||
		!loop.blocks.has(block) ||
		edges.some(
			(edge) =>
				edge !== backEdge &&
				cfg.edges.kind(edge) === "ordinary" &&
				cfg.edges.to(edge) === header,
		)
	)
		return undefined;

	const parameterIndex = cfg.edges.arguments(backEdge).indexOf(result);
	const parameter = kernel.blockParameterValue(
		kernel.blockParameterStart(header) + parameterIndex,
	);
	const operationUses = uses(parameter);
	const insideUses = operationUses.filter(({ instruction }) =>
		loop.blocks.has(fn.instructionBlock(instruction)),
	);
	const control = controlUses(parameter);
	const leaf = insideUses[0];
	if (
		insideUses.length !== 1 ||
		leaf === undefined ||
		leaf.instruction === finish ||
		!chain.includes(leaf.instruction) ||
		(leaf.position !== 0 && leaf.position !== 1) ||
		operand(fn, leaf.instruction, leaf.position) !== parameter ||
		control.some((source) => loop.blocks.has(source))
	)
		return undefined;

	const suspensions = fn
		.opcodeSites()
		.instructions(
			["generatorStart", "await", "yield"].map(
				(opcode) => fn.registry.require(opcode).id,
			),
		);
	if (
		suspensions.some((instruction) =>
			loop.blocks.has(fn.instructionBlock(instruction)),
		) ||
		[...loop.blocks].some(
			(member) =>
				member !== header &&
				(cfg.predecessors[member] ?? []).some(
					(edge) => !loop.blocks.has(cfg.edges.from(edge)),
				),
		)
	)
		return undefined;

	const outside = [
		...control,
		...operationUses.map(({ instruction }) => fn.instructionBlock(instruction)),
	].filter((source) => !loop.blocks.has(source));
	let exitBlock: CoreBlockId | undefined;
	// Resumable code needs a dedicated boundary for invocation-local carry state.
	if (fn.isAsync || outside.length > 0) {
		// The header can exit with its old parameter, so the finish must be in the body.
		const [exit] = loop.exits;
		if (block === header || loop.exits.length !== 1 || exit?.from !== header)
			return undefined;
		const target = exit.to;
		if (
			cfg.predecessors[target]?.length !== 1 ||
			// The synthetic allocation precedes the target's exception-argument copies.
			kernel.blockHandlerArgumentCount(target) !== 0 ||
			outside.some((source) => !cfg.dominates(target, source))
		)
			return undefined;
		exitBlock = target;
	}

	// Native polls can take declared handlers even where Core proves ordinary operations nonthrowing.
	for (let index = 0; index < fn.handlerBlockCount; index++) {
		const source = fn.handlerBlockAt(index);
		const handler = kernel.blockHandlerBlock(source);
		if (
			handler === undefined ||
			!cfg.reachable.has(source) ||
			!cfg.reachable.has(handler)
		)
			continue;
		if (handler !== header && loop.blocks.has(handler) && !loop.blocks.has(source))
			return undefined;
		if (
			exitBlock !== undefined &&
			cfg.dominates(exitBlock, handler) &&
			!cfg.dominates(exitBlock, source)
		)
			return undefined;
	}

	// A second execution without a header transfer would still see the old parameter.
	const seen = new Set([header]);
	const pending: Array<CoreBlockId> = [];
	const enqueueSuccessors = (from: CoreBlockId): void => {
		for (const edge of cfg.successors[from] ?? []) pending.push(cfg.edges.to(edge));
		const handler = kernel.blockHandlerBlock(from);
		if (handler !== undefined) pending.push(handler);
	};
	enqueueSuccessors(block);
	while (pending.length > 0) {
		const next = pending.pop()!;
		if (seen.has(next) || !loop.blocks.has(next)) continue;
		if (next === block) return undefined;
		seen.add(next);
		enqueueSuccessors(next);
	}
	return Object.freeze({
		node: leaf.instruction,
		position: leaf.position,
		width: wrap.bits,
		signed: wrap.signed,
		...(exitBlock === undefined ? {} : { exitBlock }),
	});
}
