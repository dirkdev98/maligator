import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseModule } from "meriyah";
import type { ESTree } from "meriyah";
import { BuildConfigError } from "./build-config-error.ts";
import { HELPER_MODULE } from "./build-config-values.ts";
import { stripCompactTypes } from "./compiler/compact-type-strip.ts";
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
export const stringArrayLeaf: Leaf = {
	leaf: (value, at) =>
		expect(
			Array.isArray(value) && value.every((item) => typeof item === "string"),
			at,
			"an array of strings",
		),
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

export { stripCompactTypes as stripDefinitionTypes } from "./compiler/compact-type-strip.ts";

/** Parse a definition module with the early errors a module body must satisfy. */
export function parseDefinitionModule(source: string): ESTree.Program {
	return parseModule(source, {
		next: true,
		loc: true,
		lexical: true,
		validateRegex: true,
	});
}

/** The kind of definition module, which fixes the helper it may wrap its value in. */
export interface DefinitionKind {
	/** Diagnostic prefix, such as `maligator.build.ts`. */
	readonly label: string;
	readonly helper: "defineBuild" | "defineLibrary";
}

/**
 * The value of a definition expression built only from literals and a call of the
 * imported `helper`, or undefined when evaluating it could run code or depend on
 * other bindings.
 */
function definitionData(
	node: ESTree.Node,
	helper: string | undefined,
): { value: unknown } | undefined {
	switch (node.type) {
		case "Literal":
			return node.value === null ||
				typeof node.value === "string" ||
				typeof node.value === "number" ||
				typeof node.value === "boolean"
				? { value: node.value }
				: undefined;
		case "TemplateLiteral":
			return node.expressions.length === 0 && node.quasis[0]?.value.cooked !== undefined
				? { value: node.quasis[0].value.cooked }
				: undefined;
		case "UnaryExpression":
			return node.operator === "-" &&
				node.argument.type === "Literal" &&
				typeof node.argument.value === "number"
				? { value: -node.argument.value }
				: undefined;
		case "ArrayExpression": {
			const value: Array<unknown> = [];
			for (const element of node.elements) {
				const item = element === null ? undefined : definitionData(element, helper);
				if (item === undefined) return undefined;
				value.push(item.value);
			}
			return { value };
		}
		case "ObjectExpression": {
			const value: Record<string, unknown> = {};
			for (const property of node.properties) {
				if (
					property.type !== "Property" ||
					property.kind !== "init" ||
					property.computed ||
					property.method ||
					property.shorthand
				)
					return undefined;
				const key =
					property.key.type === "Identifier"
						? property.key.name
						: property.key.type === "Literal" &&
							  (typeof property.key.value === "string" ||
									typeof property.key.value === "number")
							? String(property.key.value)
							: undefined;
				// `__proto__: value` sets the prototype rather than defining a property.
				if (key === undefined || key === "__proto__") return undefined;
				const item = definitionData(property.value, helper);
				if (item === undefined) return undefined;
				value[key] = item.value;
			}
			return { value };
		}
		case "CallExpression": {
			// meriyah types CallExpression.callee as `any`.
			const callee = node.callee as ESTree.Node;
			return helper !== undefined &&
				callee.type === "Identifier" &&
				callee.name === helper &&
				node.arguments.length === 1 &&
				node.arguments[0]!.type !== "SpreadElement"
				? definitionData(node.arguments[0]!, helper)
				: undefined;
		}
		default:
			return undefined;
	}
}

function isHelperImport(statement: ESTree.ImportDeclaration, helper: string): boolean {
	const [specifier, ...others] = statement.specifiers;
	return (
		statement.source.value === HELPER_MODULE &&
		others.length === 0 &&
		specifier?.type === "ImportSpecifier" &&
		specifier.imported.type === "Identifier" &&
		specifier.imported.name === helper &&
		specifier.local.name === helper
	);
}

/**
 * The default export of a module that holds only the helper import and a literal
 * default export, read from its syntax tree; undefined for any other module, which
 * may run code to compute its value.
 */
export function readLiteralDefinition(
	source: string,
	file: string,
	helper: string,
): { value: unknown } | undefined {
	let ast: ESTree.Program;
	try {
		ast = parseDefinitionModule(stripCompactTypes(source, file));
	} catch {
		// The compiler reports the error with its place once the module runs as a program.
		return undefined;
	}
	let imported = false;
	let declaration: ESTree.Node | undefined;
	for (const statement of ast.body) {
		if (
			statement.type === "ImportDeclaration" &&
			!imported &&
			isHelperImport(statement, helper)
		)
			imported = true;
		else if (statement.type === "ExportDefaultDeclaration" && declaration === undefined)
			declaration = statement.declaration;
		else return undefined;
	}
	return declaration === undefined
		? undefined
		: definitionData(declaration, imported ? helper : undefined);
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
	const literal = readLiteralDefinition(bytes.toString("utf8"), file, kind.helper);
	if (literal !== undefined) {
		host.observe?.([{ path: file, digest: hash("sha256", bytes, "hex") }]);
		return literal.value;
	}
	const { runDefinitionProgram } = await import("./definition-program.ts");
	return await runDefinitionProgram(file, kind.label, host);
}
