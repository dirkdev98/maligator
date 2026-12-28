import {
	BodyFlag,
	BodyReader,
	Header,
	HirOp,
	INVOCATION_FLAGS,
	LocalKind,
	OperandKind,
	OPERATIONS,
	operationSet,
} from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import type { NameTable } from "./names.ts";
import { Consumers } from "./outer-uses.ts";

/**
 * The operations whose value the function returns from inside of an expression, so that the
 * expression has no value: by index, the position of the `Return` that is for. They are the calls
 * of the function itself, which become a jump to its start, and the regions around those.
 */
export type TailCalls = ReadonlyMap<number, number>;

/**
 * The tail calls of a strict function that is an expression, or undefined if it has none. `isSelf`
 * says whether the binding that a use has for its operand always is the function itself.
 */
function tailCalls(
	written: FunctionHir,
	names: NameTable,
	isSelf: (operand: number) => boolean,
): TailCalls | undefined {
	const reader = new BodyReader(written.body, names);
	// What it reads of its call has to stay that of the first one. An arrow function has none.
	const flags = reader.header(Header.flags);
	const readsCall =
		(flags & BodyFlag.arrow) === 0 &&
		(flags & (INVOCATION_FLAGS | BodyFlag.arguments)) !== 0;
	if (readsCall || !mayCallItself(reader, isSelf)) return undefined;
	/** By the index of a call of the function: where it has the name of that. */
	const calls = new Map<number, number>();
	/** By the operation that ends a region of a value: the one that starts it. */
	const starts = new Map<number, number>();
	const returns: Array<number> = [];
	const consumers = new Consumers();
	while (reader.next()) {
		const { op, operand, pc } = reader;
		switch (op) {
			case HirOp.CalleeBinding:
				if (!isSelf(operand)) break;
				consumers.seek(reader);
				if (reader.op === HirOp.Call) calls.set(reader.pc, pc);
				reader.seek(pc);
				break;
			case HirOp.And:
			case HirOp.Or:
			case HirOp.Coalesce:
			case HirOp.Choose:
			case HirOp.Otherwise:
				starts.set(pc + operand, pc);
				break;
			case HirOp.Return:
				returns.push(pc);
		}
	}
	if (calls.size === 0) return undefined;

	const tails = new Map<number, number>();
	for (const end of returns) {
		reader.seek(end);
		const { position } = reader;
		/** What gives the returned value last, and what does so inside of that. */
		const values = [{ pc: end - 1, around: -1 }];
		for (let index = 0; index < values.length; index++) {
			const { pc } = values[index]!;
			const add = (last: number) => values.push({ pc: last, around: index });
			reader.seek(pc);
			if (reader.op === HirOp.Comma || reader.op === HirOp.EndLogical) add(pc - 1);
			else if (reader.op === HirOp.EndChoose) {
				add(starts.get(pc)! - 1);
				add(pc - 1);
			} else if (calls.has(pc)) markAround(values, index);
		}

		function markAround(
			values: ReadonlyArray<{ readonly pc: number; readonly around: number }>,
			call: number,
		): void {
			let { pc, around } = values[call]!;
			for (const at of [pc, calls.get(pc)!]) tails.set(at, position);
			while (around >= 0) {
				({ pc, around } = values[around]!);
				if (tails.has(pc)) break;
				for (let at: number | undefined = pc; at !== undefined; at = starts.get(at))
					tails.set(at, position);
			}
		}
	}
	return tails.size > 0 ? tails : undefined;
}

/** What only starting the function anew gets right. */
const NEEDS_CALL =
	BodyFlag.async |
	BodyFlag.generator |
	BodyFlag.restParameter |
	BodyFlag.containsDirectEval;

/**
 * The tail calls of a function that finds itself by its own name, or by the constant `self`
 * around it that always is this function. Everything else can call it by a name that changes.
 */
export function selfTails(
	written: FunctionHir,
	names: NameTable,
	self: { readonly name: string; readonly slot?: number } | undefined,
): TailCalls | undefined {
	const flags = written.body[Header.flags]!;
	if ((flags & BodyFlag.strict) === 0 || (flags & NEEDS_CALL) !== 0) return undefined;
	const reader = new BodyReader(written.body, names);
	return tailCalls(written, names, (operand) =>
		operand < 0 ? ~operand === self?.slot : reader.localKind(operand) === LocalKind.self,
	);
}

/** The operations that have something to do once a call after them returns. */
const PROTECTS = operationSet([
	HirOp.Try,
	HirOp.ForIn,
	HirOp.ForOf,
	HirOp.ForAwaitOf,
	HirOp.Using,
	HirOp.AwaitUsing,
]);

/** Whether only the calls among `tails` use the name of the outer `slot`, so nothing reads it. */
export function isOnlyTail(
	{ body }: FunctionHir,
	names: NameTable,
	slot: number,
	tails: TailCalls,
): boolean {
	const reader = new BodyReader(body, names);
	while (reader.next()) {
		const { op, operand, pc } = reader;
		// A call in one of these stays a call.
		if (PROTECTS[op] === 1) return false;
		if (
			operand === ~slot &&
			OPERATIONS[op]!.operand === OperandKind.binding &&
			!tails.has(pc)
		)
			return false;
	}
	return true;
}

/** Whether the function has itself for one of its bindings, which saves the look at its code. */
function mayCallItself(
	reader: BodyReader,
	isSelf: (operand: number) => boolean,
): boolean {
	const locals = reader.header(Header.locals);
	if (locals > 0 && reader.localKind(locals - 1) === LocalKind.self) return true;
	for (let slot = 0; slot < reader.header(Header.outers); slot++)
		if (isSelf(~slot)) return true;
	return false;
}
