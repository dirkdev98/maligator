import { doubleBits, ORDINARY_SHAPED_FIELDS } from "./abi.ts";
import { isArrayIndex, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { moduleDictionarySlots } from "./module-dictionary.ts";

const NON_ASCII = /[\u0080-\u{10ffff}]/u;
const MAX_DEPTH = 32;
export const MODULE_DATA_ASSIGNMENT = 8;
export const MODULE_DATA_ACCESSOR = 16;
export const MODULE_DATA_EXISTING = 32;

function word(value: number): string {
	let text = "";
	while (value >= 64) {
		text += String.fromCharCode((value & 63) | 64);
		value >>>= 6;
	}
	return text + String.fromCharCode(value);
}

/** Gives separately evaluated module regions one ordered attachment. */
export function moduleDataRegions(
	regions: ReadonlyArray<{ data: string; references: ReadonlyArray<string> }>,
): string {
	return [
		"2",
		word(regions.length),
		...regions.flatMap(({ data, references }) => [
			word(data.length),
			word(references.length),
			data,
		]),
	].join("");
}

/** Checks the helper's captured native before decoding a descriptor region. */
export function guardDescriptorCaptures(
	guards: ReadonlyArray<readonly [number, number]>,
): string {
	return [
		"B",
		word(guards.length),
		...guards.flatMap(([input, slot]) => [word(input), word(slot)]),
	].join("");
}

/** Keys in the plan's shape and dictionary rows use the ordinary string path. */
export function moduleDataKey(name: string): boolean {
	return !NON_ASCII.test(name) && !isArrayIndex(name);
}

/** Ordinary data definitions may also use stored integer indices. */
export function moduleDataProperty(name: string): boolean {
	return !NON_ASCII.test(name);
}

/** Whether the plan can carry this primitive without a runtime input. */
export function moduleDataPrimitive(value: unknown): boolean {
	return typeof value !== "string" || !NON_ASCII.test(value);
}

/** Serializes decoded values and allocation recipes independently of their isolate. */
export class ModuleData {
	readonly #keys = new Map<string, number>();
	readonly #values = new Map<string, number>();
	readonly #shapes = new Map<string, number>();
	readonly #records: Array<ReadonlyArray<number>> = [];
	readonly #body: Array<string> = [];
	#references = 0;

	primitive(value: string | number | boolean | null | undefined): boolean {
		if (value === undefined) this.#body.push("u");
		else if (value === null || typeof value === "boolean")
			this.#body.push(value === null ? "n" : value ? "t" : "f");
		else if (typeof value === "string") {
			if (!moduleDataPrimitive(value)) return false;
			this.#body.push("s", word(this.#intern(this.#values, value)));
		} else if (value === (value | 0) && !Object.is(value, -0)) {
			this.#body.push("i", word(((value << 1) ^ (value >> 31)) >>> 0));
		} else {
			const bits = doubleBits(value);
			this.#body.push("d", word(Number(bits & 0xffff_ffffn)), word(Number(bits >> 32n)));
		}
		return true;
	}

	input(index: number, captures = false): void {
		this.#body.push(captures ? "Q" : "x", word(index));
	}

	inputProperty(index: number, property: string): void {
		this.#body.push("X", word(index));
		if (isArrayIndex(property)) this.#body.push(word(1), word(Number(property)));
		else this.#body.push(word(this.#intern(this.#keys, property) * 2));
	}

	array(count: number): void {
		this.#body.push("a", word(count));
	}

	nullPrototype(): void {
		this.#body.push("N");
	}

	collection(map: boolean, count: number): void {
		this.#body.push(map ? "M" : "S");
		this.array(count);
	}

	environment(count: number): void {
		this.#body.push("e", word(count));
	}

	contextSlot(): void {
		this.#body.push("E");
	}

	uninitializedSlot(): void {
		this.#body.push("h");
	}

	closure(reference: number, early = false): void {
		this.#body.push(early ? "G" : "F", word(reference));
	}

	object(fields: ReadonlyArray<string>, value: (index: number) => boolean): boolean {
		const indexed = fields.some(isArrayIndex);
		if (!indexed && fields.length > 0 && fields.length <= ORDINARY_SHAPED_FIELDS) {
			const keys = fields.map((field) => this.#intern(this.#keys, field));
			const signature = keys.join(",");
			let shape = this.#shapes.get(signature);
			if (shape === undefined) {
				shape = this.#records.length;
				this.#records.push(keys);
				this.#shapes.set(signature, shape);
			}
			this.#body.push("r", word(shape));
			for (let index = 0; index < keys.length; index++) if (!value(index)) return false;
		} else {
			const slots =
				fields.length > ORDINARY_SHAPED_FIELDS
					? moduleDictionarySlots(fields)
					: undefined;
			const tag = indexed
				? slots === undefined
					? "j"
					: "k"
				: slots === undefined
					? "o"
					: "p";
			this.#body.push(tag, word(fields.length));
			for (const [index, field] of fields.entries()) {
				if (indexed && isArrayIndex(field)) this.#body.push(word(1), word(Number(field)));
				else this.#body.push(word(this.#intern(this.#keys, field) * (indexed ? 2 : 1)));
				if (slots !== undefined) this.#body.push(word(slots[index]!));
				if (!value(index)) return false;
			}
		}
		return true;
	}

	describedObject(
		fields: ReadonlyArray<string>,
		flags: (key: string) => number,
		value: (index: number) => boolean,
		guarded: boolean,
	): boolean {
		this.#body.push(guarded ? "P" : "D", word(fields.length));
		for (const [index, field] of fields.entries()) {
			if (isArrayIndex(field)) this.#body.push(word(1), word(Number(field)));
			else this.#body.push(word(this.#intern(this.#keys, field) * 2));
			this.#body.push(word(flags(field)));
			if (!guarded && !value(index)) return false;
		}
		return !guarded || fields.every((_, index) => value(index));
	}

	save(): number {
		const index = this.#references++;
		this.#body.push("c", word(index));
		return index;
	}

	reference(index: number): void {
		this.#body.push("v", word(index));
	}

	finish(limit: number): string | undefined {
		const parts = [
			"2",
			word(this.#keys.size),
			word(this.#values.size),
			word(this.#records.length),
			word(this.#references),
		];
		for (const table of [this.#keys, this.#values]) {
			for (const text of table.keys()) parts.push(word(text.length), text);
		}
		for (const fields of this.#records)
			parts.push(word(fields.length), ...fields.map(word));
		const data = parts.concat(this.#body).join("");
		return data.length < limit ? data : undefined;
	}

	#intern(table: Map<string, number>, text: string): number {
		const previous = table.get(text);
		if (previous !== undefined) return previous;
		const index = table.size;
		table.set(text, index);
		return index;
	}
}

/**
 * What a plan that is one object or array of constants has under a key of its own. Without
 * such a key it depends on the prototype, and the answer is undefined.
 */
export function moduleConstantAt(
	data: string,
	key: unknown,
): { readonly value: string | number | boolean | null | undefined } | undefined {
	let at = 1;
	const word = () => {
		let value = 0;
		for (let scale = 1; ; scale *= 64) {
			const unit = data.charCodeAt(at++);
			value += (unit & 63) * scale;
			if (unit < 64) return value;
		}
	};
	const [keys, values, shapes] = [word(), word(), word(), word()];
	const texts = Array.from({ length: keys + values }, () => {
		const length = word();
		return data.slice(at, (at += length));
	});
	const names = Array.from({ length: shapes }, () =>
		Array.from({ length: word() }, () => texts[word()]),
	);
	const isObject = data[at++] === "r";
	const count = word();
	const wanted = isObject ? names[count]!.indexOf(String(key)) : Number(key);
	if (
		isObject
			? wanted < 0
			: typeof key !== "number" || !(Number.isInteger(key) && key >= 0 && key < count)
	)
		return undefined;
	for (let index = 0; ; index++) {
		const kind = data[at++];
		const value =
			kind === "s"
				? texts[keys + word()]
				: kind === "i"
					? unfold(word())
					: kind === "d"
						? doubleOf(word(), word())
						: kind === "n"
							? null
							: kind === "u"
								? undefined
								: kind === "t";
		if (index === wanted) return { value };
	}
}

/** The integer that `primitive` made a word without a sign of. */
function unfold(word: number): number {
	return (word >>> 1) ^ -(word & 1);
}

function doubleOf(low: number, high: number): number {
	const view = new DataView(new ArrayBuffer(8));
	view.setUint32(0, high);
	view.setUint32(4, low);
	return view.getFloat64(0);
}

export function writeModuleConstant(
	data: ModuleData,
	ir: FamilyIr,
	index: number,
): boolean {
	const operand = ir.a[index]!;
	switch (ir.op[index]) {
		case Op.String:
			return data.primitive(ir.names[operand]);
		case Op.Number:
			return data.primitive(ir.constants[operand]);
		case Op.Boolean:
			return data.primitive(operand !== 0);
		case Op.Null:
			return data.primitive(null);
		case Op.Undefined:
			return data.primitive(undefined);
		default:
			return false;
	}
}

/** Reuses the parsed JSON tree without putting source or parser work into the image. */
export function jsonModuleData(value: unknown, limit: number): string | undefined {
	const data = new ModuleData();
	const emit = (item: unknown, depth: number): boolean => {
		if (depth > MAX_DEPTH) return false;
		if (
			item === null ||
			typeof item === "boolean" ||
			typeof item === "string" ||
			typeof item === "number"
		) {
			return data.primitive(item);
		}
		if (Array.isArray(item)) {
			data.array(item.length);
			return item.every((entry) => emit(entry, depth + 1));
		}
		if (typeof item !== "object" || item === null) return false;
		const entries = Object.entries(item);
		const fields = entries.map(([key]) => key);
		return (
			fields.every(moduleDataProperty) &&
			data.object(fields, (index) => emit(entries[index]![1], depth + 1))
		);
	};
	return emit(value, 0) ? data.finish(limit) : undefined;
}
