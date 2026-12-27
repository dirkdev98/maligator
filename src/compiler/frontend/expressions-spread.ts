import { Op } from "../ir.ts";
import { emitRuntime } from "../ssa.ts";
import type { SsaBuilder } from "../ssa.ts";
import { emitString } from "../string-emission.ts";
import { planArrayRead } from "./expressions-array-methods.ts";
import type { ArrayRead } from "./expressions-array-methods.ts";
import { arrayEntries, ArrayEmission } from "./expressions-array.ts";
import { isStringRegExpMethod } from "./expressions-shape.ts";
import { Header, HirOp, OPERATIONS, popsOf } from "./hir.ts";
import type { BodyReader } from "./hir.ts";

interface Argument {
	readonly first: number;
	readonly last: number;
	readonly spreadAt: number | undefined;
}

export interface SpreadCall {
	readonly pc: number;
	readonly method: boolean;
	readonly construct: boolean;
	readonly directEval: boolean;
	readonly position: number;
	readonly nameAt: number;
	readonly arguments: ReadonlyArray<Argument>;
	readonly firstSpread: number;
}

export interface SpreadCalls {
	readonly beforeArguments: ReadonlyMap<number, SpreadCall>;
	readonly atCall: ReadonlyMap<number, SpreadCall>;
	readonly methodChains: ReadonlyMap<
		number,
		ReadonlyArray<{ end: number; position: number }>
	>;
	readonly arrayReads: ReadonlyMap<number, ArrayRead>;
	readonly readArrays: ReadonlyMap<number, number>;
	readonly skippedArguments: ReadonlyMap<number, number>;
	readonly sharedArguments: ReadonlySet<number>;
}

/** Match argument ranges once, before any spread changes the actual lowering stack. */
export function planSpreadCalls(reader: BodyReader, fixedBuiltins: boolean): SpreadCalls {
	const at = reader.pc;
	const beforeArguments = new Map<number, SpreadCall>();
	const atCall = new Map<number, SpreadCall>();
	const starts = new Int32Array(reader.header(Header.stack));
	const ends = new Int32Array(starts.length);
	const methodChains = new Map<number, Array<{ end: number; position: number }>>();
	const arrayReads = new Map<number, ArrayRead>();
	const readArrays = new Map<number, number>();
	const skippedArguments = new Map<number, number>();
	const sharedArguments = new Set<number>();
	const recordArrayRead = (pc: number, read: ArrayRead | undefined) => {
		if (!read) return;
		arrayReads.set(pc, read);
		readArrays.set(read.end, pc);
		if (read.skippedArgument)
			skippedArguments.set(read.skippedArgument.first, read.skippedArgument.last + 1);
	};
	let height = 0;
	let links = -1;
	/** Where each open pattern starts, as an assignment has its value after its pattern. */
	const patterns: Array<number> = [];
	reader.seek(-1);
	while (reader.next()) {
		const { op, operand, pc, position } = reader;
		const effect = OPERATIONS[op]!;
		const pops = popsOf(effect, operand);
		if (op === HirOp.Chain) {
			const end = pc + operand;
			reader.seek(end);
			if (reader.op === HirOp.EndMethodChain) {
				const first = starts[height - 1]!;
				const known = methodChains.get(first);
				const method = { end, position: reader.position };
				if (known) known.push(method);
				else methodChains.set(first, [method]);
			}
			reader.seek(pc);
		}
		if (
			op === HirOp.SpreadCall ||
			op === HirOp.SpreadMethod ||
			op === HirOp.SpreadConstruct ||
			op === HirOp.EvalSpreadCall
		) {
			const construct = op === HirOp.SpreadConstruct;
			const directEval = op === HirOp.EvalSpreadCall;
			const args: Array<Argument> = [];
			const base = height - operand;
			reader.seek(pc - 1);
			const nameAt = reader.position;
			for (let index = base; index < height; index++) {
				const first = starts[index]!;
				const last = ends[index]! - Number(index === height - 1);
				reader.seek(last);
				if (reader.op === HirOp.SpreadArgument) {
					const spreadAt = reader.position;
					if (
						fixedBuiltins &&
						!construct &&
						!directEval &&
						flattened(reader, first, last, args)
					)
						continue;
					args.push({ first, last: last - 1, spreadAt });
				} else args.push({ first, last, spreadAt: undefined });
			}
			const plan = {
				pc,
				method: op === HirOp.SpreadMethod,
				construct,
				directEval,
				position,
				nameAt,
				arguments: args,
				firstSpread: args.findIndex((entry) => entry.spreadAt !== undefined),
			};
			beforeArguments.set(starts[base]!, plan);
			atCall.set(pc, plan);
			if (op === HirOp.SpreadMethod && fixedBuiltins && plan.firstSpread === -1)
				recordArrayRead(
					pc,
					planArrayRead(reader, starts[base - 2]!, ends[base - 1]!, nameAt, args),
				);
			const [first] = args;
			if (
				op === HirOp.SpreadMethod &&
				fixedBuiltins &&
				first &&
				first.spreadAt === undefined &&
				sharesRegExpArgument(reader, ends[base - 1]!, first.last)
			)
				sharedArguments.add(first.last);
			reader.seek(pc);
		}
		if (op === HirOp.CallMethod && fixedBuiltins) {
			reader.seek(pc - 1);
			if (reader.op === HirOp.ArrayMethodText) {
				const start = reader.position;
				const base = height - operand;
				const args: Array<Argument> = [];
				for (let index = base; index < height; index++)
					args.push({
						first: starts[index]!,
						last: ends[index]! - Number(index === height - 1),
						spreadAt: undefined,
					});
				const member = operand === 0 ? pc - 2 : ends[base - 1]!;
				recordArrayRead(
					pc,
					planArrayRead(reader, starts[base - 2]!, member, start, args),
				);
			}
			reader.seek(pc);
		}
		const base = height - pops;
		if (op === HirOp.Pattern) patterns.push(pc);
		const first =
			op === HirOp.EndPattern
				? patterns.pop()!
				: pops === 0
					? op === HirOp.Function && links >= 0
						? links
						: pc
					: starts[base]!;
		height = base;
		for (let made = 0; made < effect.pushes; made++) {
			starts[height] = first;
			ends[height++] = pc;
		}
		if (op === HirOp.Link) {
			if (links < 0) links = pc;
		} else links = -1;
	}
	reader.seek(at);
	return {
		beforeArguments,
		atCall,
		methodChains,
		arrayReads,
		readArrays,
		skippedArguments,
		sharedArguments,
	};
}

function sharesRegExpArgument(
	reader: BodyReader,
	member: number,
	argument: number,
): boolean {
	reader.seek(argument);
	if (
		(reader.op !== HirOp.RegExp && reader.op !== HirOp.RuntimeRegExp) ||
		reader.name(reader.operand).includes("y")
	)
		return false;
	reader.seek(member);
	while (Number(reader.op) === HirOp.Chain || Number(reader.op) === HirOp.ChainLink)
		reader.seek(--member);
	if (
		Number(reader.op) !== HirOp.PeekNamed ||
		!isStringRegExpMethod(reader.name(reader.operand))
	)
		return false;
	reader.seek(--member);
	while (Number(reader.op) === HirOp.Chain || Number(reader.op) === HirOp.ChainLink)
		reader.seek(--member);
	const receiver = Number(reader.op);
	return (
		receiver !== HirOp.RegExp &&
		receiver !== HirOp.RuntimeRegExp &&
		receiver !== HirOp.SharedRegExp
	);
}

function flattened(
	reader: BodyReader,
	first: number,
	last: number,
	args: Array<Argument>,
): boolean {
	reader.seek(first);
	if (reader.op !== HirOp.Array || first + reader.operand !== last - 1) return false;
	reader.seek(last - 1);
	if (reader.operand !== 0) return false;
	reader.seek(first);
	for (const pc of arrayEntries(reader, true)) {
		reader.seek(pc);
		const last = pc + reader.operand;
		const spread = (reader.op as number) === HirOp.ArraySpread;
		reader.seek(last);
		args.push({
			first: pc + 1,
			last: last - 1,
			spreadAt: spread ? reader.position : undefined,
		});
	}
	return true;
}

export class SpreadArguments {
	readonly plan: SpreadCall;
	readonly values: Array<number> = [];
	readonly receiver: number | undefined;
	readonly #builder: SsaBuilder;
	readonly #position: number;
	readonly #array: ArrayEmission | undefined;
	readonly #constructorText: number | undefined;
	#at = 0;
	#iterable: number | undefined;

	constructor(
		builder: SsaBuilder,
		plan: SpreadCall,
		origin: number,
		receiver: number | undefined,
		constructorName: string | undefined,
	) {
		this.plan = plan;
		this.#builder = builder;
		this.#position = origin + plan.position;
		if (plan.directEval) {
			this.#array = new ArrayEmission(builder, this.#position, true);
			return;
		}
		if (plan.firstSpread !== -1) {
			this.receiver =
				receiver ??
				(plan.construct ? undefined : builder.emit(Op.Undefined, this.#position));
			if (plan.construct)
				this.#constructorText = emitString(
					builder,
					constructorName!,
					origin + plan.nameAt,
				);
			if (plan.firstSpread !== plan.arguments.length - 1)
				this.#array = new ArrayEmission(builder, this.#position, true);
		}
	}

	get first(): number {
		return this.plan.arguments[this.#at]?.first ?? this.plan.pc;
	}

	get after(): number {
		return (this.plan.arguments[this.#at]?.last ?? Infinity) + 1;
	}

	get spreadAt(): number | undefined {
		return this.plan.arguments[this.#at]?.spreadAt;
	}

	beginArgument(): void {
		if (this.spreadAt !== undefined) this.#array?.beforeSpread();
	}

	accept(value: number, origin: number): void {
		const spread = this.spreadAt;
		this.#at++;
		if (spread === undefined) {
			if (this.#array) this.#array.value(value);
			else this.values.push(value);
		} else if (this.#array) this.#array.spread(value, origin + spread, "", 0);
		else this.#iterable = value;
	}

	packed(): number {
		return this.#array!.finish();
	}

	finish(callee: number, name: string, origin: number): number {
		const { plan } = this;
		const builder = this.#builder;
		const position = this.#position;
		if (this.#array) {
			const list = this.#array.finish();
			if (plan.construct)
				return emitRuntime(builder, "constructSpread", position, [
					callee,
					this.#constructorText!,
					list,
				]);
			const text = emitString(builder, name, origin + plan.nameAt);
			return emitRuntime(builder, "callSpread", position, [
				callee,
				this.receiver!,
				list,
				text,
			]);
		}
		const text = this.#constructorText ?? emitString(builder, name, origin + plan.nameAt);
		return plan.construct
			? emitRuntime(builder, "constructIterable", position, [
					callee,
					text,
					this.#iterable!,
					...this.values,
				])
			: emitRuntime(builder, "callIterable", position, [
					callee,
					this.receiver!,
					text,
					this.#iterable!,
					...this.values,
				]);
	}
}
