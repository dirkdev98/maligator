import { Op } from "../ir.ts";
import type { ModuleCell } from "../module-names.ts";
import { MAX_STRING_CONCAT_INPUTS } from "../runtime-operations.ts";
import { beginCachedSite, finishCachedSite } from "../site-emission.ts";
import { emitRuntime } from "../ssa.ts";
import type { SsaBuilder } from "../ssa.ts";
import { emitString } from "../string-emission.ts";
import { HirOp } from "./hir.ts";
import type { BodyReader } from "./hir.ts";

/** Template conversion and length checks happen before the following substitution runs. */
export class TemplateLiteral {
	readonly #builder: SsaBuilder;
	readonly #position: number;
	readonly #parts: Array<number> = [];
	readonly #onlySubstitution: boolean;
	#length: number;

	constructor(builder: SsaBuilder, reader: BodyReader, position: number, origin: number) {
		this.#builder = builder;
		this.#position = position;
		const start = reader.pc;
		const end = start + reader.operand;
		reader.next();
		const head = reader.name(reader.operand);
		const headPosition = origin + reader.position;
		reader.next();
		const tail = reader.pc + reader.operand + 1;
		reader.seek(tail);
		this.#onlySubstitution =
			head === "" && tail + 1 === end && reader.name(reader.operand) === "";
		if (!this.#onlySubstitution && head !== "")
			this.#parts.push(emitString(builder, head, headPosition));
		this.#length = this.#onlySubstitution ? 0 : builder.number(head.length, position);
		reader.seek(start);
	}

	substitution(
		value: number,
		reader: BodyReader,
		position: number,
		origin: number,
	): void {
		const builder = this.#builder;
		if (this.#onlySubstitution) {
			this.#parts.push(builder.emit(Op.ToString, position, value));
			return;
		}
		const at = reader.pc;
		reader.next();
		const text = reader.name(reader.operand);
		const textPosition = origin + reader.position;
		reader.next();
		const more = reader.op === HirOp.TemplateExpression;
		reader.seek(at);
		const part = emitRuntime(builder, "templatePart", position, [value]);
		if (more)
			this.#length = emitRuntime(builder, "templateLength", this.#position, [
				this.#length,
				part,
				builder.number(text.length, this.#position),
			]);
		const parts = this.#parts;
		parts.push(part);
		if (text !== "") parts.push(emitString(builder, text, textPosition));
		if (more && parts.length >= MAX_STRING_CONCAT_INPUTS - 1) {
			const prefix = emitRuntime(builder, "templateConcat", this.#position, parts);
			parts.length = 1;
			parts[0] = prefix;
		}
	}

	finish(): number {
		return this.#onlySubstitution
			? this.#parts[0]!
			: emitRuntime(this.#builder, "templateConcat", this.#position, this.#parts);
	}
}

/** Builds the cached site using spans to skip over the substitution expressions. */
export function emitTemplateSite(
	builder: SsaBuilder,
	reader: BodyReader,
	cell: ModuleCell,
	position: number,
	origin: number,
): number {
	const at = reader.pc;
	const end = at + reader.operand;
	const site = beginCachedSite(builder, cell, position);
	const strings = (raw: boolean): number => {
		const values: Array<number> = [];
		for (let quasi = at + 1; quasi < end;) {
			reader.seek(quasi + Number(raw));
			values.push(
				reader.op === HirOp.TemplateInvalid
					? builder.emit(Op.Undefined, position)
					: emitString(builder, reader.name(reader.operand), origin + reader.position),
			);
			quasi += 2;
			if (quasi < end) {
				reader.seek(quasi);
				quasi += reader.operand + 1;
			}
		}
		return builder.emit(
			Op.Array,
			position,
			0,
			builder.operandList(values),
			values.length,
		);
	};
	const value = emitRuntime(builder, "templateObject", position, [
		strings(false),
		strings(true),
	]);
	reader.seek(at);
	return finishCachedSite(builder, site, value);
}
