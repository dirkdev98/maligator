import { NO_SOURCE, Op } from "../ir.ts";
import type { FamilyIr } from "../ir.ts";
import { runtime } from "../runtime-operations.ts";
import type { RuntimeName } from "../runtime-operations.ts";
import { SsaBuilder } from "../ssa.ts";
import { BodyFlag, BodyReader, Header, HirOp, Local, OPERATIONS } from "./hir.ts";
import type { SealedBody } from "./hir.ts";
import type { NameTable } from "./names.ts";

/** What a body doesn't say of the family it becomes, as it depends on the code around it. */
export interface Placement {
	readonly family: string;
	/** The offset in the module that the positions of the body count from. */
	readonly origin: number;
	/** Whether the program can't replace a built-in function in the object that has it. */
	readonly fixedBuiltins: boolean;
}

/** Per opcode: the SSA operation of an operator. */
const OPERATORS = OPERATIONS.map((operation) => operation?.ssa && Op[operation.ssa]);

/**
 * Turns a sealed body into SSA in one walk over its operations, with the SSA value of each
 * operand on a stack. A local slot is the variable of that number in the builder.
 */
export function lowerBody(
	body: SealedBody,
	names: NameTable,
	{ family, origin, fixedBuiltins }: Placement,
): FamilyIr {
	const reader = new BodyReader(body, names);
	const parameters = reader.header(Header.parameters);
	const builder = new SsaBuilder({
		name: family,
		kind: "function",
		params: parameters,
		functionName: reader.name(reader.header(Header.name)),
		functionLength: parameters,
		constructible: true,
		fixedBuiltins,
		entry: origin + reader.header(Header.entry),
	});
	const emitRuntime = (name: RuntimeName, position: number, ...operands: Array<number>) =>
		builder.emit(
			Op.Runtime,
			position,
			runtime(name),
			builder.operandList(operands),
			operands.length,
		);

	// Every local is a parameter: no operation initializes any other yet.
	for (let slot = 0; slot < parameters; slot++) {
		const position = origin + reader.local(slot, Local.position);
		builder.write(builder.newVariable(), builder.emit(Op.Param, position, slot));
	}

	const stack = new Int32Array(reader.header(Header.stack));
	let height = 0;
	while (reader.next()) {
		const { op, operand } = reader;
		const position = origin + reader.position;
		switch (op) {
			case HirOp.ReadBinding:
				stack[height++] = builder.read(operand, position);
				break;
			case HirOp.DeleteBinding:
				stack[height++] = builder.emit(Op.Boolean, position, 0);
				break;
			case HirOp.SmallInt:
				stack[height++] = builder.number(operand, position);
				break;
			case HirOp.Number:
				stack[height++] = builder.number(reader.constant(operand), position);
				break;
			case HirOp.String: {
				const text = reader.name(operand);
				stack[height++] = text.isWellFormed()
					? builder.emit(Op.String, position, builder.propertyName(text))
					: emitRuntime(
							"stringCodeUnits",
							position,
							builder.emit(Op.String, position, builder.propertyName(codeUnits(text))),
						);
				break;
			}
			case HirOp.BigInt:
				stack[height++] = emitRuntime(
					"bigintLiteral",
					position,
					builder.emit(Op.String, position, builder.propertyName(reader.name(operand))),
				);
				break;
			case HirOp.Boolean:
				stack[height++] = builder.emit(Op.Boolean, position, operand);
				break;
			case HirOp.Null:
				stack[height++] = builder.emit(Op.Null, position);
				break;
			case HirOp.Undefined:
				stack[height++] = builder.emit(Op.Undefined, position);
				break;
			case HirOp.HasProperty:
			case HirOp.InstanceOf: {
				const right = stack[--height]!;
				stack[height - 1] = emitRuntime(
					op === HirOp.InstanceOf ? "instanceOf" : "hasProperty",
					position,
					stack[height - 1]!,
					right,
				);
				break;
			}
			case HirOp.Drop:
				height--;
				break;
			case HirOp.Return:
				builder.emit(Op.Return, position, stack[--height]);
				break;
			default: {
				const code = OPERATORS[op];
				if (code === undefined) throw new Error(`HIR operation ${op} has no lowering`);
				if (OPERATIONS[op]!.pops === 1)
					stack[height - 1] = builder.emit(code, position, stack[height - 1]);
				else {
					const right = stack[--height]!;
					stack[height - 1] = builder.emit(code, position, stack[height - 1], right);
				}
			}
		}
	}
	if (!builder.terminated)
		builder.emit(Op.Return, NO_SOURCE, builder.emit(Op.Undefined, NO_SOURCE));
	return builder.finish((reader.header(Header.flags) & BodyFlag.strict) !== 0);
}

/**
 * The code units of `text` in hexadecimal. Names reach an image as UTF-8, which has no place
 * for an unpaired surrogate.
 */
function codeUnits(text: string): string {
	let hex = "";
	for (let index = 0; index < text.length; index++)
		hex += text.charCodeAt(index).toString(16).padStart(4, "0");
	return hex;
}
