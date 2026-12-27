import { Op } from "../ir.ts";
import { emitRuntime } from "../ssa.ts";
import type { SsaBuilder } from "../ssa.ts";
import { emitString } from "../string-emission.ts";
import { arrayEntries } from "./expressions-array.ts";
import { isArrayReader } from "./expressions-shape.ts";
import { HirOp } from "./hir.ts";
import type { BodyReader } from "./hir.ts";

interface MethodArgument {
	readonly first: number;
	readonly last: number;
}

export interface ArrayRead {
	readonly end: number;
	readonly name: string;
	readonly start: number;
	readonly elementOps: ReadonlyArray<number>;
	readonly argumentCanBeNaN: boolean;
	readonly separator?: string;
	readonly skippedArgument?: MethodArgument;
}

/**
 * How the method that is called on a literal array can read its entries without the array. Nothing
 * else can see that, unless reading an entry looks elsewhere: a hole asks the prototype and a
 * spread its iterator. A separator that isn't a literal could run code as it becomes a string.
 */
export function planArrayRead(
	reader: BodyReader,
	array: number,
	member: number,
	start: number,
	args: ReadonlyArray<MethodArgument>,
): ArrayRead | undefined {
	reader.seek(member);
	if (reader.op !== HirOp.PeekNamed) return undefined;
	const name = reader.name(reader.operand);
	if (!isArrayReader(name)) return undefined;
	reader.seek(array);
	if (Number(reader.op) !== HirOp.Array || array + reader.operand !== member - 1)
		return undefined;
	const entries = arrayEntries(reader, true);
	if (entries.length === 0 || entries.length > 8) return undefined;
	const elementOps: Array<number> = [];
	for (const at of entries) {
		reader.seek(at);
		if ((reader.op as number) !== HirOp.ArrayValue) return undefined;
		reader.seek(at + reader.operand - 1);
		elementOps.push(reader.op);
	}
	const [arg] = args;
	let separator: string | undefined;
	let argumentCanBeNaN = false;
	if (name === "join") {
		if (args.length > 1) return undefined;
		if (arg === undefined) separator = ",";
		else {
			reader.seek(arg.last);
			if ((reader.op as number) !== HirOp.String) return undefined;
			separator = reader.name(reader.operand);
		}
	} else {
		if (args.length !== 1) return undefined;
		reader.seek(arg!.last);
		argumentCanBeNaN = canBeNaN(reader.op);
	}
	return {
		end: member - 1,
		name,
		start,
		elementOps,
		argumentCanBeNaN,
		separator,
		skippedArgument: name === "join" ? arg : undefined,
	};
}

function canBeNaN(op: number): boolean {
	return (
		!(op >= HirOp.SmallInt && op <= HirOp.Null) &&
		op !== HirOp.RegExp &&
		op !== HirOp.RuntimeRegExp &&
		op !== HirOp.SharedRegExp &&
		op !== HirOp.ReceiverRegExp &&
		op !== HirOp.Template &&
		op !== HirOp.EndTemplate &&
		op !== HirOp.TemplateString
	);
}

function canBeNullish(op: number): boolean {
	return (
		op === HirOp.Null ||
		op === HirOp.RuntimeRegExp ||
		(canBeNaN(op) &&
			!(op >= HirOp.Add && op <= HirOp.StrictNe) &&
			op !== HirOp.HasProperty &&
			op !== HirOp.HasPrivate &&
			op !== HirOp.InstanceOf)
	);
}

export function emitArrayRead(
	builder: SsaBuilder,
	read: ArrayRead,
	values: ReadonlyArray<number>,
	sought: number | undefined,
	position: number,
	origin: number,
): number {
	const separator = read.separator;
	if (separator !== undefined) {
		const parts: Array<number> = [];
		const start = origin + read.start;
		for (const [index, value] of values.entries()) {
			if (index > 0 && separator !== "")
				parts.push(emitString(builder, separator, start));
			let text = value;
			if (canBeNullish(read.elementOps[index]!)) {
				const result = builder.newVariable();
				builder.write(result, value);
				const empty = builder.newBlock();
				const join = builder.newBlock();
				builder.branch(
					builder.emit(Op.IsNullish, position, value),
					empty,
					join,
					position,
				);
				builder.seal(empty);
				builder.switchTo(empty);
				builder.write(result, emitString(builder, "", start));
				builder.jump(join, position);
				builder.seal(join);
				builder.switchTo(join);
				text = builder.read(result, position);
			}
			parts.push(emitRuntime(builder, "templatePart", position, [text]));
		}
		return parts.length === 1
			? builder.emit(Op.ToString, position, parts[0])
			: emitRuntime(builder, "templateConcat", position, parts);
	}

	const result = builder.newVariable();
	const join = builder.newBlock();
	const isIndex = read.name === "indexOf";
	const compare = (equal: number, index: number) => {
		const found = builder.newBlock();
		const next = builder.newBlock();
		builder.branch(equal, found, next, position);
		builder.seal(found);
		builder.switchTo(found);
		builder.write(
			result,
			isIndex ? builder.number(index, position) : builder.emit(Op.Boolean, position, 1),
		);
		builder.jump(join, position);
		builder.seal(next);
		builder.switchTo(next);
	};
	for (const [index, value] of values.entries())
		compare(builder.emit(Op.StrictEq, position, value, sought), index);
	const others = values.filter((_, index) => canBeNaN(read.elementOps[index]!));
	if (!isIndex && others.length > 0 && read.argumentCanBeNaN) {
		const nans = builder.newBlock();
		const missing = builder.newBlock();
		builder.branch(
			builder.emit(Op.StrictNe, position, sought, sought),
			nans,
			missing,
			position,
		);
		builder.seal(nans);
		builder.switchTo(nans);
		for (const value of others)
			compare(builder.emit(Op.StrictNe, position, value, value), 0);
		builder.jump(missing, position);
		builder.seal(missing);
		builder.switchTo(missing);
	}
	builder.write(
		result,
		isIndex ? builder.number(-1, position) : builder.emit(Op.Boolean, position, 0),
	);
	builder.jump(join, position);
	builder.seal(join);
	builder.switchTo(join);
	return builder.read(result, position);
}
