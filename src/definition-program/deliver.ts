import { writeFileSync } from "node:fs";

/** A property name or array index, from the default export down. */
export type DefinitionPath = ReadonlyArray<string | number>;

/**
 * What a definition program writes to its result file. JSON carries the value; the
 * paths that held `undefined` travel beside it, because JSON would drop those
 * properties and turn those elements into `null`, which a schema reads differently.
 */
export type DefinitionResult =
	| { readonly value: unknown; readonly undefinedAt: ReadonlyArray<DefinitionPath> }
	| { readonly rejected: { readonly at: DefinitionPath; readonly kind: string } }
	| { readonly missingDefault: true }
	| { readonly thrown: { readonly message: string; readonly stack?: string } };

/**
 * The loader names the result file as the first argument. It leaves `process.argv`
 * before the definition module runs, which sees the arguments a program usually gets.
 */
const [resultFile] = process.argv.splice(2, 1);

class Rejected extends Error {
	readonly at: DefinitionPath;
	readonly kind: string;

	constructor(at: DefinitionPath, kind: string) {
		super(kind);
		this.at = at;
		this.kind = kind;
	}
}

function describeObject(value: object): string {
	const prototype = Object.getPrototypeOf(value) as { constructor?: { name?: unknown } };
	const name = prototype.constructor?.name;
	return typeof name === "string" && name !== ""
		? `a ${name}`
		: "an object with a prototype";
}

/** Plain data only: what a definition holds must mean the same once it crossed. */
function encode(root: unknown): DefinitionResult {
	const undefinedAt: Array<DefinitionPath> = [];
	const ancestors = new Set<object>();
	const visit = (value: unknown, at: DefinitionPath): unknown => {
		switch (typeof value) {
			case "string":
			case "boolean":
				return value;
			case "number":
				if (Number.isFinite(value)) return value;
				throw new Rejected(at, String(value));
			case "undefined":
				undefinedAt.push(at);
				return null;
			case "object":
				if (value === null) return null;
				break;
			default:
				throw new Rejected(at, `a ${typeof value}`);
		}
		if (ancestors.has(value)) throw new Rejected(at, "an object that contains itself");
		const prototype: unknown = Object.getPrototypeOf(value);
		if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null)
			throw new Rejected(at, describeObject(value));
		ancestors.add(value);
		const encoded = Array.isArray(value)
			? Array.from(value, (item: unknown, index) => visit(item, [...at, index]))
			: Object.fromEntries(
					Object.keys(value).map((key) => [
						key,
						visit((value as Record<string, unknown>)[key], [...at, key]),
					]),
				);
		ancestors.delete(value);
		return encoded;
	};
	try {
		return { value: visit(root, []), undefinedAt };
	} catch (error) {
		if (error instanceof Rejected)
			return { rejected: { at: error.at, kind: error.kind } };
		throw error;
	}
}

function thrown(error: unknown): DefinitionResult {
	if (error instanceof Error)
		return {
			thrown: {
				message: `${error.name}: ${error.message}`,
				...(typeof error.stack === "string" ? { stack: error.stack } : {}),
			},
		};
	let message: string;
	try {
		message = String(error);
	} catch {
		message = "a value that has no string form";
	}
	return { thrown: { message } };
}

/** Evaluates the definition module through `load` and writes what it gives to the result file. */
export async function deliver(
	load: () => Promise<Record<string, unknown>>,
): Promise<void> {
	let result: DefinitionResult;
	try {
		const namespace = await load();
		result =
			"default" in namespace ? encode(namespace.default) : { missingDefault: true };
	} catch (error) {
		result = thrown(error);
	}
	writeFileSync(resultFile!, JSON.stringify(result));
}
