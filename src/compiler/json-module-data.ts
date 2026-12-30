import { ORDINARY_SHAPED_FIELDS } from "./abi.ts";
import { isArrayIndex } from "./object-emission.ts";

const NON_ASCII = /[\u0080-\u{10ffff}]/u;

function word(value: number): string {
	let text = "";
	while (value >= 64) {
		text += String.fromCharCode((value & 63) | 64);
		value >>>= 6;
	}
	return text + String.fromCharCode(value);
}

/**
 * Places decoded JSON strings and record shapes in family data, so each isolate
 * can construct fresh module values without parsing the source text again.
 */
export function jsonModuleData(value: unknown, limit: number): string | undefined {
	const keys = new Map<string, number>();
	const values = new Map<string, number>();
	const shapes = new Map<string, number>();
	const records: Array<ReadonlyArray<number>> = [];
	const body: Array<string> = [];

	const intern = (table: Map<string, number>, text: string) => {
		const previous = table.get(text);
		if (previous !== undefined) return previous;
		const index = table.size;
		table.set(text, index);
		return index;
	};

	const emit = (item: unknown, depth: number): boolean => {
		if (depth > 32) return false;
		if (item === null || typeof item === "boolean")
			body.push(item === null ? "n" : item ? "t" : "f");
		else if (typeof item === "string" && !NON_ASCII.test(item))
			body.push("s", word(intern(values, item)));
		else if (Array.isArray(item)) {
			body.push("a", word(item.length));
			for (const entry of item) if (!emit(entry, depth + 1)) return false;
		} else if (typeof item === "object" && item !== null) {
			const entries = Object.entries(item);
			const keyIds: Array<number> = [];
			for (const [key] of entries) {
				if (NON_ASCII.test(key) || isArrayIndex(key)) return false;
				keyIds.push(intern(keys, key));
			}
			const record = keyIds.length > 0 && keyIds.length <= ORDINARY_SHAPED_FIELDS;
			if (record) {
				const signature = keyIds.join(",");
				let shape = shapes.get(signature);
				if (shape === undefined) {
					shape = records.length;
					records.push(keyIds);
					shapes.set(signature, shape);
				}
				body.push("r", word(shape));
			} else body.push("o", word(keyIds.length));
			for (const [index, [, entry]] of entries.entries()) {
				if (!record) body.push(word(keyIds[index]!));
				if (!emit(entry, depth + 1)) return false;
			}
		} else return false;
		return true;
	};

	if (!emit(value, 0)) return undefined;
	const parts = ["1", word(keys.size), word(values.size), word(records.length)];
	for (const table of [keys, values]) {
		for (const text of table.keys()) parts.push(word(text.length), text);
	}
	for (const fields of records) parts.push(word(fields.length), ...fields.map(word));
	const data = parts.concat(body).join("");
	return data.length < limit ? data : undefined;
}
