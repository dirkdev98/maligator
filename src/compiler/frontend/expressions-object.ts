import { directSource } from "../capture-transport.ts";
import type { CaptureTransport } from "../capture-transport.ts";
import { emitNamedField } from "../class-emission.ts";
import { isArrayIndex } from "../ir.ts";
import type { LiteralProperty } from "../ir.ts";
import {
	emitObjectClone,
	emitObjectDefinition,
	emitObjectLiteral,
	OBJECT_HOME,
} from "../object-emission.ts";
import { emitRuntime } from "../ssa.ts";
import type { SsaBuilder } from "../ssa.ts";
import { emitString } from "../string-emission.ts";
import type { ClassNames } from "./classes-hidden.ts";
import type { HiddenBinding } from "./family.ts";
import { BodyFlag, FieldKind, Header, HirOp, OperandKind, OPERATIONS } from "./hir.ts";
import type { BodyReader, FunctionHir } from "./hir.ts";

/** Whether the entry gives a function the method form of its name and invocation. */
export function isMethod(kind: number): boolean {
	return kind >= FieldKind.getter && kind <= FieldKind.method;
}

/**
 * Where the object literals start whose fields a spread copies, if it copies nothing else: one
 * literal, those that a conditional chooses from, or one behind `&&`, since no falsy value has
 * properties. They have only fields that a copy has too. The value is what lies between `from`
 * and `end`.
 */
function spreadLiterals(
	reader: BodyReader,
	from: number,
	end: number,
): Array<number> | undefined {
	const literals: Array<number> = [];
	const values = [from, end];
	while (values.length > 0) {
		const last = values.pop()! - 1;
		let pc = values.pop()!;
		reader.seek(pc);
		if (reader.op === HirOp.Object && pc + reader.operand === last) {
			literals.push(pc++);
			while (pc < last) {
				reader.seek(pc);
				pc += reader.operand;
				reader.seek(pc++);
				if (reader.operand !== FieldKind.data && reader.operand !== FieldKind.spread)
					return undefined;
			}
			continue;
		}
		// The operation that ends the value started after all that its test takes.
		for (;;) {
			if (pc > last) return undefined;
			reader.seek(pc);
			const { op, operand } = reader;
			const next = pc + operand;
			if (op === HirOp.Choose) {
				reader.seek(next);
				if (next + reader.operand === last) {
					values.push(pc + 1, next, next + 1, last);
					break;
				}
			} else if (op === HirOp.And && next === last) {
				values.push(pc + 1, last);
				break;
			}
			pc = OPERATIONS[op]!.operand === OperandKind.span ? next + 1 : pc + 1;
		}
	}
	return literals;
}

/** The spelling of a known field is retained until its complete value has been evaluated. */
export class ObjectLiteral {
	readonly needsHome: boolean;
	/** What `super` starts from in its methods, once the object is there. */
	home: HiddenBinding | undefined;
	readonly #builder: SsaBuilder;
	readonly #position: number;
	readonly #properties: Array<LiteralProperty> = [];
	readonly #values: Array<number> = [];
	readonly #reserve: number;
	/** The names that the literal defines right after the spread it starts with. */
	readonly #following = new Set<string>();
	readonly #prefixEnd: number;
	/** Whether its fields go into the object of a literal around it, which only spreads it. */
	readonly isSpread: boolean;
	/** Where the spreads start that copy only such literals, and where those do. */
	#spreads: Set<number> | undefined;
	#declareHome: ((value: number) => HiddenBinding) | undefined;
	#object: number | undefined;
	#name: string | undefined;
	#key: number | undefined;
	#anonymous = false;
	#copiesNothing = false;

	/** `into` is the object that its fields go into, if it is only there to be spread in that. */
	constructor(
		builder: SsaBuilder,
		reader: BodyReader,
		position: number,
		functions: ReadonlyArray<FunctionHir>,
		into?: number,
	) {
		this.#builder = builder;
		this.#position = position;
		this.#object = into;
		this.isSpread = into !== undefined;
		const start = reader.pc;
		const end = start + reader.operand;
		let dynamic = false;
		let needsHome = false;
		let prefixEnd = end;
		let reserve = 0;
		let follows = false;
		for (let field = start + 1; field < end;) {
			reader.seek(field);
			const last = field + reader.operand;
			reader.seek(last);
			const kind = reader.operand;
			if (kind !== FieldKind.spread) reserve++;
			else {
				const literals = spreadLiterals(reader, field + 1, last);
				if (literals !== undefined) {
					this.#spreads ??= new Set();
					this.#spreads.add(field);
					for (const literal of literals) this.#spreads.add(literal);
				}
			}
			if (!needsHome && isMethod(kind)) {
				reader.seek(last - 1);
				const flags = functions[reader.operand]!.body[Header.flags]!;
				needsHome = (flags & BodyFlag.superProperty) !== 0;
			}
			reader.seek(field + 1);
			const name =
				reader.op === HirOp.ObjectName ? reader.name(reader.operand) : undefined;
			const known = name !== undefined && name.isWellFormed();
			if (!known) dynamic = true;
			if (kind === FieldKind.spread) follows = field === start + 1;
			else if (!known || (kind !== FieldKind.data && kind !== FieldKind.method))
				follows = false;
			// An object lists its indices first, whenever it gets them.
			else if (follows && !isArrayIndex(name)) this.#following.add(name);
			if (!known || kind !== FieldKind.data) prefixEnd = Math.min(prefixEnd, field);
			field = last + 1;
		}
		reader.seek(start);
		this.needsHome = needsHome;
		this.#prefixEnd = dynamic || needsHome ? prefixEnd : end;
		this.#reserve = reserve;
	}

	enableHome(names: ClassNames, captures: CaptureTransport): void {
		this.#declareHome = (value) => ({
			name: OBJECT_HOME,
			binding: captures.declare(names.keyOf(OBJECT_HOME), directSource(value)).reference,
		});
	}

	beginField(reader: BodyReader): void {
		this.#name = undefined;
		this.#key = undefined;
		this.#anonymous = false;
		const { pc, operand } = reader;
		this.#copiesNothing = this.#spreads?.has(pc) === true;
		if (pc !== this.#prefixEnd || this.isSpread) return;
		reader.seek(pc + operand);
		const spreadsFirst =
			this.#properties.length === 0 &&
			reader.operand === FieldKind.spread &&
			!this.#copiesNothing;
		reader.seek(pc);
		// In the first-spread form the object is created only after its operand.
		if (!spreadsFirst) this.#create(this.#fixed());
	}

	/** The object that the fields of the literal at `pc` go into, if that is only spread in this one. */
	spreadInto(pc: number): number | undefined {
		return this.#spreads?.has(pc) === true ? this.#object : undefined;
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
			if (this.#copiesNothing) return;
			if (object === undefined)
				this.#create(
					emitObjectClone(
						builder,
						value,
						this.#reserve,
						this.#following,
						position,
						this.#position,
					),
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

	#create(value: number): void {
		this.#object = value;
		// The closure of a method can hold the literal as soon as its prefix creates it.
		this.home = this.#declareHome?.(value);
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
