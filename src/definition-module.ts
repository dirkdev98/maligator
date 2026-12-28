import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { BuildConfigError } from "./build-config-error.ts";
import { readCandidateDefinition } from "./compiler/frontend/entries-definition.ts";
import type { DefinitionHost } from "./definition-program.ts";

/**
 * A schema node: the allowed keys at this level and, per key, either a leaf value
 * validator or a nested object schema. Any key not listed is a hard error — the
 * whole point of a definition is to be small and understandable, so a typo should
 * fail loudly rather than be silently ignored.
 */
export type Leaf = { leaf: (value: unknown, at: string) => void };
export type ObjectSchema = { object: Record<string, Leaf | ObjectSchema> };
type SchemaNode = Leaf | ObjectSchema;

/** A schema violation; `validateDefinition` prefixes it with the definition's label. */
export class SchemaViolation extends Error {}

function isObjectSchema(node: SchemaNode): node is ObjectSchema {
	return "object" in node;
}

export function expect(condition: boolean, at: string, expected: string): void {
	if (!condition) {
		throw new SchemaViolation(`'${at}' must be ${expected}`);
	}
}

export function expectObject(
	value: unknown,
	at: string,
): asserts value is Record<string, unknown> {
	expect(
		typeof value === "object" && value !== null && !Array.isArray(value),
		at,
		"an object",
	);
}

/** Reject keys outside `allowed`, naming the full path of the first offender. */
export function expectKeys(
	value: Record<string, unknown>,
	at: string,
	allowed: ReadonlyArray<string>,
): void {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) {
			throw new SchemaViolation(
				`unknown key '${at === "" ? key : `${at}.${key}`}' (allowed: ${allowed.join(", ")})`,
			);
		}
	}
}

export const booleanLeaf: Leaf = {
	leaf: (value, at) => expect(typeof value === "boolean", at, "a boolean"),
};
export const stringLeaf: Leaf = {
	leaf: (value, at) => expect(typeof value === "string", at, "a string"),
};
export const stringRecordLeaf: Leaf = {
	leaf: (value, at) =>
		expect(
			typeof value === "object" &&
				value !== null &&
				!Array.isArray(value) &&
				Object.entries(value).every(
					([key, entry]) =>
						key.length > 0 && typeof entry === "string" && entry.length > 0,
				),
			at,
			"a record of non-empty string replacements",
		),
};

function validate(value: unknown, schema: SchemaNode, at: string): void {
	if (isObjectSchema(schema)) {
		expectObject(value, at);
		expectKeys(value, at, Object.keys(schema.object));
		for (const [key, child] of Object.entries(value)) {
			validate(child, schema.object[key]!, at === "" ? key : `${at}.${key}`);
		}
	} else {
		schema.leaf(value, at);
	}
}

/** Validate `value` against `schema`, rejecting unknown keys and wrong types. */
export function validateDefinition(
	value: unknown,
	schema: ObjectSchema,
	label: string,
): void {
	try {
		validate(value, schema, "");
	} catch (error) {
		if (error instanceof SchemaViolation) {
			throw new BuildConfigError(`${label}: ${error.message}`);
		}
		throw error;
	}
}

/** The kind of definition module, which fixes the helper it may wrap its value in. */
export interface DefinitionKind {
	/** Diagnostic prefix, such as `maligator.build.ts`. */
	readonly label: string;
	readonly helper: "defineBuild" | "defineLibrary";
}

/**
 * Load a definition module, such as `maligator.build.ts`, and return its default
 * export. A literal export is read without running anything, since compiling a
 * program dominates a command whose definition is plain data. Any other module runs
 * as a program; see `runDefinitionProgram`.
 */
export async function loadDefinition(
	file: string,
	kind: DefinitionKind,
	host: DefinitionHost,
): Promise<unknown> {
	const bytes = readFileSync(file);
	const literal = readCandidateDefinition(bytes.toString("utf8"), kind.helper);
	if (literal !== undefined) {
		host.observe?.([{ path: file, digest: hash("sha256", bytes, "hex") }]);
		return literal.value;
	}
	const { runDefinitionProgram } = await import("./definition-program.ts");
	return await runDefinitionProgram(file, kind.label, host);
}
