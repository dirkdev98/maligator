import { emitNamedField } from "../class-emission.ts";
import type { LiteralProperty } from "../ir.ts";
import {
	emitObjectClone,
	emitObjectDefinition,
	emitObjectLiteral,
} from "../object-emission.ts";
import { emitRuntime } from "../ssa.ts";
import type { SsaBuilder } from "../ssa.ts";
import { emitString } from "./emit.ts";
import { FieldKind, HirOp } from "./hir.ts";
import type { BodyReader } from "./hir.ts";

export { FieldKind } from "./hir.ts";

/** Whether the entry gives a function the method form of its name and invocation. */
export function isMethod(kind: number): boolean {
	return kind >= FieldKind.getter && kind <= FieldKind.method;
}

/** The spelling of a known field is retained until its complete value has been evaluated. */
export class ObjectLiteral {
	readonly #builder: SsaBuilder;
	readonly #position: number;
	readonly #properties: Array<LiteralProperty> = [];
	readonly #values: Array<number> = [];
	readonly #reserve: number;
	readonly #prefixEnd: number;
	#object: number | undefined;
	#name: string | undefined;
	#key: number | undefined;
	#anonymous = false;

	constructor(builder: SsaBuilder, reader: BodyReader, position: number) {
		this.#builder = builder;
		this.#position = position;
		const start = reader.pc;
		const end = start + reader.operand;
		let dynamic = false;
		let prefixEnd = end;
		let reserve = 0;
		for (let field = start + 1; field < end;) {
			reader.seek(field);
			const last = field + reader.operand;
			reader.seek(last);
			const kind = reader.operand;
			if (kind !== FieldKind.spread) reserve++;
			reader.seek(field + 1);
			const name =
				reader.op === HirOp.ObjectName ? reader.name(reader.operand) : undefined;
			const known = name !== undefined && name.isWellFormed();
			if (!known) dynamic = true;
			if (!known || kind !== FieldKind.data) prefixEnd = Math.min(prefixEnd, field);
			field = last + 1;
		}
		reader.seek(start);
		this.#prefixEnd = dynamic ? prefixEnd : end;
		this.#reserve = reserve;
	}

	beginField(reader: BodyReader): void {
		this.#name = undefined;
		this.#key = undefined;
		this.#anonymous = false;
		const { pc, operand } = reader;
		if (pc !== this.#prefixEnd) return;
		reader.seek(pc + operand);
		const spreadsFirst =
			this.#properties.length === 0 && reader.operand === FieldKind.spread;
		reader.seek(pc);
		// In the first-spread form the object is created only after its operand.
		if (!spreadsFirst) this.#object = this.#fixed();
	}

	name(name: string, position: number): void {
		this.#name = name;
		if (this.#object !== undefined) this.#key = emitString(this.#builder, name, position);
	}

	key(value: number, position: number): void {
		this.#key = emitRuntime(this.#builder, "key", position, [value]);
	}

	/** The converted key that can name the field value before it finishes evaluating. */
	get computedKey(): number | undefined {
		return this.#name === undefined ? this.#key : undefined;
	}

	functionName(kind: number, anonymous: boolean): string | undefined {
		this.#anonymous = anonymous;
		const name = this.#name;
		if (!isMethod(kind)) return kind === FieldKind.data ? name : undefined;
		if (name === undefined) return "";
		if (kind === FieldKind.getter) return `get ${name}`;
		if (kind === FieldKind.setter) return `set ${name}`;
		return name;
	}

	field(kind: number, value: number, position: number): void {
		const builder = this.#builder;
		const object = this.#object;
		if (kind === FieldKind.spread) {
			if (object === undefined)
				this.#object = emitObjectClone(
					builder,
					value,
					this.#reserve,
					position,
					this.#position,
				);
			else emitRuntime(builder, "objectSpread", position, [object, value]);
			return;
		}
		if (object === undefined) {
			const shape =
				kind === FieldKind.getter
					? "getter"
					: kind === FieldKind.setter
						? "setter"
						: kind === FieldKind.prototype
							? "prototype"
							: "data";
			this.#properties.push({
				kind: shape,
				name: kind === FieldKind.prototype ? "" : this.#name!,
			});
			this.#values.push(value);
		} else if (kind === FieldKind.prototype)
			emitRuntime(builder, "literalProto", position, [object, value]);
		else {
			const computed = this.computedKey;
			if (kind === FieldKind.data && this.#anonymous && computed !== undefined) {
				emitNamedField(builder, object, computed, value, false, position);
				return;
			}
			const definition =
				kind === FieldKind.getter
					? "get"
					: kind === FieldKind.setter
						? "set"
						: kind === FieldKind.method
							? "method"
							: "data";
			emitObjectDefinition(builder, object, this.#key!, value, definition, position);
		}
	}

	finish(): number {
		return this.#object ?? this.#fixed();
	}

	#fixed(): number {
		return emitObjectLiteral(
			this.#builder,
			this.#properties,
			this.#values,
			this.#position,
		);
	}
}
