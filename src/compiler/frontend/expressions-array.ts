import { Op } from "../ir.ts";
import { emitRuntime } from "../ssa.ts";
import type { SsaBuilder } from "../ssa.ts";
import { emitString } from "../string-emission.ts";
import { HirOp } from "./hir.ts";
import type { BodyReader } from "./hir.ts";

/** Entry positions that remain after expanding literal spreads with built-in iteration. */
export function arrayEntries(reader: BodyReader, flatten: boolean): Array<number> {
	const start = reader.pc;
	let end = start + reader.operand;
	const entries: Array<number> = [];
	let resumes: Array<number> | undefined;
	for (let pc = start + 1; ;) {
		if (pc === end) {
			if (!resumes?.length) break;
			pc = resumes.pop()!;
			end = resumes.pop()!;
			continue;
		}
		reader.seek(pc);
		const { op, operand } = reader;
		if (op === HirOp.ArrayHoles) {
			entries.push(pc++);
			continue;
		}
		const next = pc + operand + 1;
		if (flatten && op === HirOp.ArraySpread) {
			reader.seek(pc + 1);
			if (reader.op === HirOp.Array && pc + 1 + reader.operand === next - 2) {
				reader.seek(next - 2);
				if (reader.operand === 0) {
					(resumes ??= []).push(end, next);
					end = next - 2;
					pc += 2;
					continue;
				}
			}
		}
		entries.push(pc);
		pc = next;
	}
	reader.seek(start);
	return entries;
}

export class ArrayEmission {
	readonly #builder: SsaBuilder;
	readonly #position: number;
	readonly #argumentsArray: boolean;
	readonly #pending: Array<number> = [];
	#array: number | undefined;

	constructor(builder: SsaBuilder, position: number, argumentsArray = false) {
		this.#builder = builder;
		this.#position = position;
		this.#argumentsArray = argumentsArray;
	}

	value(value: number): void {
		this.#pending.push(value);
	}

	/** A literal read that consumes every entry before the array could be observed. */
	get values(): ReadonlyArray<number> {
		return this.#pending;
	}

	/** Argument arrays exist before the first spread operand is evaluated. */
	beforeSpread(): void {
		if (this.#argumentsArray) this.#start();
	}

	spread(iterable: number, position: number, name: string, remaining: number): void {
		const builder = this.#builder;
		if (this.#array === undefined) {
			this.#array = emitRuntime(builder, "arrayFrom", position, [
				iterable,
				emitString(builder, name, position),
				builder.number(remaining, this.#position),
				...this.#pending,
			]);
			this.#pending.length = 0;
			return;
		}
		this.#flush();
		emitRuntime(builder, "arraySpread", position, [
			this.#array,
			iterable,
			this.#argumentsArray
				? builder.emit(Op.Undefined, this.#position)
				: emitString(builder, name, position),
		]);
	}

	holes(count: number): void {
		this.#start();
		this.#flush();
		emitRuntime(this.#builder, "arrayAppendHoles", this.#position, [
			this.#array!,
			this.#builder.number(count, this.#position),
		]);
	}

	finish(): number {
		this.#start();
		this.#flush();
		return this.#array!;
	}

	#start(): void {
		if (this.#array !== undefined) return;
		const builder = this.#builder;
		this.#array = builder.emit(
			Op.Array,
			this.#position,
			0,
			builder.operandList(this.#pending),
			this.#pending.length,
		);
		this.#pending.length = 0;
	}

	#flush(): void {
		if (this.#pending.length === 0) return;
		emitRuntime(this.#builder, "arrayAppend", this.#position, [
			this.#array!,
			...this.#pending,
		]);
		this.#pending.length = 0;
	}
}

/** Looks ahead over entry spans, never through an operand that is evaluated by this literal. */
export class ArrayLiteral extends ArrayEmission {
	readonly #entries: ReadonlyArray<number>;
	readonly #end: number;
	#next = 0;
	#values = 0;
	#spread = false;

	constructor(
		builder: SsaBuilder,
		reader: BodyReader,
		position: number,
		flatten: boolean,
	) {
		super(builder, position);
		this.#end = reader.pc + reader.operand;
		this.#entries = arrayEntries(reader, flatten);
		const start = reader.pc;
		for (const entry of this.#entries) {
			reader.seek(entry);
			if (reader.op === HirOp.ArrayValue) this.#values++;
		}
		reader.seek(start);
	}

	beginItem(spread: boolean): void {
		this.#spread = spread;
		if (!spread) this.#values--;
	}

	get spreadsItem(): boolean {
		return this.#spread;
	}

	spreadItem(value: number, position: number, name: string): void {
		this.spread(value, position, name, this.#values);
	}

	advance(reader: BodyReader): void {
		reader.seek((this.#entries[this.#next++] ?? this.#end) - 1);
	}
}
