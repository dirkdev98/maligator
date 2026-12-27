import { BodyFlag, BodyReader, Header, HirOp, OperandKind, OPERATIONS } from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import type { NameTable } from "./names.ts";
import { seekConsumer } from "./outer-uses.ts";

/**
 * The operations whose value the function returns from inside of an expression, so that the
 * expression has no value: by index, the position of the `Return` that is for. They are the calls
 * of the function itself, which become a jump to its start, and the regions around those.
 */
export type TailCalls = ReadonlyMap<number, number>;

/** Which bindings of a function are about the function itself, by the operand of a use. */
export interface OwnNames {
	/** Whether it is spelled as the function is. */
	readonly isSpelled: (operand: number) => boolean;
	/** Whether it always is the function. */
	readonly isSelf: (operand: number) => boolean;
}

/**
 * The tail calls of a strict function that is an expression, or undefined if it has none. As in
 * the production frontend, a call of something else with the name of the function counts for
 * whether it has any, though it stays a call.
 */
export function tailCalls(
	written: FunctionHir,
	names: NameTable,
	{ isSpelled, isSelf }: OwnNames,
): TailCalls | undefined {
	const reader = new BodyReader(written.body, names);
	/** By the index of a call with the name of the function: where it has that. */
	const calls = new Map<number, number>();
	/** By the operation that ends a region of a value: the one that starts it. */
	const starts = new Map<number, number>();
	const returns: Array<number> = [];
	while (reader.next()) {
		const { op, operand, pc } = reader;
		switch (op) {
			case HirOp.CalleeBinding:
				if (!isSpelled(operand)) break;
				seekConsumer(reader);
				calls.set(reader.pc, pc);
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

	let isLoop = false;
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
			} else if (calls.has(pc)) {
				isLoop = true;
				markAround(values, index);
			}
		}

		function markAround(
			values: ReadonlyArray<{ readonly pc: number; readonly around: number }>,
			call: number,
		): void {
			let { pc, around } = values[call]!;
			const callee = calls.get(pc)!;
			reader.seek(callee);
			let isTail = isSelf(reader.operand);
			if (isTail) for (const at of [pc, callee]) tails.set(at, position);
			while (around >= 0) {
				({ pc, around } = values[around]!);
				reader.seek(pc);
				// Only a region returns the value itself that something else in it has.
				if (reader.op === HirOp.Comma && !isTail) continue;
				if (tails.has(pc)) break;
				isTail = true;
				for (let at: number | undefined = pc; at !== undefined; at = starts.get(at))
					tails.set(at, position);
			}
		}
	}
	return isLoop && !mentionsArguments(written, names) ? tails : undefined;
}

/**
 * Whether a function with `arguments` of its own has that name for a property, in itself or in an
 * arrow function in it. The production frontend takes that for a use of the arguments, which
 * have to stay those of the first call.
 */
function mentionsArguments(written: FunctionHir, names: NameTable): boolean {
	const isArrow = ({ body }: FunctionHir) => (body[Header.flags]! & BodyFlag.arrow) !== 0;
	if (isArrow(written)) return false;
	const functions = [written];
	for (const { body, functions: inner } of functions) {
		const reader = new BodyReader(body, names);
		while (reader.next())
			if (
				OPERATIONS[reader.op]!.operand === OperandKind.name &&
				reader.op !== HirOp.String &&
				reader.name(reader.operand) === "arguments"
			)
				return true;
		functions.push(...inner.filter(isArrow));
	}
	return false;
}
