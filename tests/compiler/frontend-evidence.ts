// Temporary two-frontend evidence plumbing, removed with the control frontend.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, basename, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isParseError, parseModule, parseScript } from "meriyah";
import type { ESTree } from "meriyah";
import { PositionName, ScriptDeclaration } from "../../src/compiler/abi.ts";
import {
	stripCompactTypes,
	TypeScriptStripError,
} from "../../src/compiler/compact-type-strip.ts";
import { CompileError } from "../../src/compiler/diagnostics.ts";
import type { Diagnostic } from "../../src/compiler/diagnostics.ts";
import { EMBED_REQUEST_PREFIX } from "../../src/compiler/embed-requests.ts";
import { traverseEstree } from "../../src/compiler/estree-traversal.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import type { ParseOptions } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { isTypeScript, MODULE_BODY } from "../../src/compiler/graph.ts";
import { Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { boundNames } from "../../src/compiler/lexical-binding.ts";
import { locate } from "../../src/compiler/lowered-declaration.ts";
import type { LoweredDeclaration } from "../../src/compiler/lowered-declaration.ts";
import { loadsCommonJS } from "../../src/compiler/packages.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import { lineStarts } from "../../src/compiler/source-locations.ts";
import { detectsModuleSyntax, nodeSyntaxMessage } from "../../src/compiler/source.ts";
import type { lowerModuleDeclarations } from "../../src/compiler/source.ts";
import type { Goal } from "./frontend-testing.ts";

export { analyzeOptions, GOALS } from "./frontend-testing.ts";
export type { Goal } from "./frontend-testing.ts";

type LoweredModule = ReturnType<typeof lowerModuleDeclarations>;

export const EMBED_SOURCE_COORDINATES = "embed-original-source-coordinates";
export const FOR_IN_SCRIPT_VAR_ORDER = "for-in-script-var-declaration-order";
const ARGUMENTS_LABEL = "arguments-label-in-control";
const CAUGHT_VAR_ARGUMENTS = "caught-var-maps-arguments";
const SHADOWED_ARRAY_SLICE = "literal-array-slice-with-shadowed-array";
export const DELETED_SUPER_CALL_NAME = "deleted-super-member-call-diagnostic-name";
const CLASS_FIELD_BINDING_ORDER = "derived-constructor-field-binding-order";
const CLASS_PATTERN_BINDING_ORDER = "class-pattern-binding-order";
const STATIC_BLOCK_FUNCTION_VAR = "static-block-function-var-cell";

/** Projects the control's appended asset text onto the coordinates of the original source. */
export function embeddedModuleComparison(
	source: string,
	candidate: LoweredModule,
	control: LoweredModule,
) {
	const candidateBody = candidate.declarations.find(({ name }) => name === MODULE_BODY);
	const controlBody = control.declarations.find(({ name }) => name === MODULE_BODY);
	if (
		candidateBody === undefined ||
		controlBody === undefined ||
		controlBody.end <= source.length ||
		!candidate.inputs.imports.some(
			(record) =>
				"specifier" in record &&
				typeof record.specifier === "string" &&
				record.specifier.startsWith(EMBED_REQUEST_PREFIX),
		)
	)
		return undefined;
	return {
		candidate: {
			...candidate,
			declarations: candidate.declarations.map((record) => ({ ...record, identity: "" })),
		},
		control: {
			...control,
			inputs: { ...control.inputs, lineStarts: lineStarts(source) },
			declarations: control.declarations.map((record) => ({
				...record,
				identity: "",
				end: record === controlBody ? candidateBody.end : record.end,
			})),
		},
	};
}

export interface SourceInput {
	readonly file: string;
	readonly text: string;
	readonly goal: Goal;
}

function classNames(node: ESTree.Node) {
	const names = new Set<string>();
	traverseEstree(node, (child) => {
		if (child.type === "ClassExpression" && child.id !== null) names.add(child.id.name);
	});
	return names;
}

function classNumberingNames(root: ESTree.Program, start: number, end: number) {
	const names = new Map<string, string>();
	traverseEstree(root, (node) => {
		if (node.end! <= start || node.start! >= end) return false;
		if (node.start! < start || node.end! > end) return;
		if (
			node.type === "VariableDeclarator" &&
			(node.id.type === "ArrayPattern" || node.id.type === "ObjectPattern") &&
			node.init !== null
		) {
			const value = classNames(node.init);
			for (const name of classNames(node.id))
				if (value.has(name)) names.set(name, CLASS_PATTERN_BINDING_ORDER);
		}
		if (
			(node.type !== "ClassDeclaration" && node.type !== "ClassExpression") ||
			node.superClass === null
		)
			return;
		const fields = new Set<string>();
		const constructor = node.body.body.find(
			(member) => member.type === "MethodDefinition" && member.kind === "constructor",
		);
		if (constructor?.type !== "MethodDefinition" || !constructor.value.body) return;
		for (const member of node.body.body)
			if (
				member.type === "PropertyDefinition" &&
				!member.static &&
				member.value?.type === "ClassExpression" &&
				member.value.id !== null
			)
				fields.add(member.value.id.name);
		if (fields.size === 0) return;
		traverseEstree(constructor.value.body, (child) => {
			if (
				child.type === "FunctionDeclaration" ||
				child.type === "FunctionExpression" ||
				child.type === "ArrowFunctionExpression"
			)
				return false;
			if (
				child.type === "VariableDeclarator" &&
				child.id.type === "Identifier" &&
				fields.has(child.id.name)
			)
				names.set(child.id.name, CLASS_FIELD_BINDING_ORDER);
		});
	});
	return names;
}

/** Reconciles only a consistent renumbering of the known class capture keys. */
export function classBindingOrderComparison(
	input: SourceInput,
	candidate: LoweredDeclaration,
	control: LoweredDeclaration,
) {
	if (!input.text.includes("class") || candidate.families.size !== control.families.size)
		return undefined;
	const spellings = new Map<string, string>();
	const used = new Map<string, string>();
	const changed = new Set<string>();
	const pairs = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) => {
		if (left.length !== right.length) return false;
		for (const [index, before] of right.entries()) {
			const after = left[index]!;
			if (
				(spellings.get(before) ?? after) !== after ||
				(used.get(after) ?? before) !== before
			)
				return false;
			if (before !== after) {
				const name = before.replace(/#\d+$/, "");
				if (name !== after.replace(/#\d+$/, "")) return false;
				changed.add(name);
			}
			spellings.set(before, after);
			used.set(after, before);
		}
		return true;
	};
	for (const [name, { ir }] of control.families) {
		const actual = candidate.families.get(name)?.ir;
		if (
			actual === undefined ||
			!pairs(actual.bindings, ir.bindings) ||
			actual.vectors.length !== ir.vectors.length ||
			!ir.vectors.every((vector, index) => pairs(actual.vectors[index]!, vector))
		)
			return undefined;
	}
	if (changed.size === 0) return undefined;
	const parsed = observe(input, () => controlGrammar(input, input.text));
	if (parsed.status !== "accepted") return undefined;
	const names = classNumberingNames(parsed.value, control.start, control.end);
	const exclusions = new Set<string>();
	for (const name of changed) {
		const exclusion = names.get(name);
		if (exclusion === undefined) return undefined;
		exclusions.add(exclusion);
	}
	const rename = (key: string) => spellings.get(key) ?? key;
	const families = new Map(
		[...control.families].map(([name, family]) => {
			const { ir } = family;
			return [
				name,
				{
					...family,
					ir: {
						...ir,
						bindings: ir.bindings.map(rename),
						vectors: ir.vectors.map((vector) => vector.map(rename)),
					},
				},
			];
		}),
	);
	return { control: { ...control, families }, exclusions };
}

/** An initialized var of a static block's function names performs the same assignment. */
export function staticBlockVarProjections(input: SourceInput) {
	const projected: Array<{ name: string; text: string }> = [];
	const text = input.text;
	if (!/\bstatic\b/.test(text) || !/\bvar\b/.test(text) || !text.includes("function"))
		return projected;
	const parsed = observe(input, () => controlGrammar(input, text));
	if (parsed.status !== "accepted") return projected;
	traverseEstree(parsed.value, (node) => {
		if (node.type !== "StaticBlock") return;
		const functions = new Set(
			node.body.flatMap((statement) =>
				statement.type === "FunctionDeclaration" && statement.id !== null
					? [statement.id.name]
					: [],
			),
		);
		if (functions.size === 0) return;
		traverseEstree(node, (child) => {
			if (
				child.type === "FunctionDeclaration" ||
				child.type === "FunctionExpression" ||
				child.type === "ArrowFunctionExpression" ||
				child.type === "ClassDeclaration" ||
				child.type === "ClassExpression"
			)
				return false;
			if (
				child.type !== "VariableDeclaration" ||
				child.kind !== "var" ||
				child.declarations.length !== 1
			)
				return;
			const declared = child.declarations[0]!;
			if (
				declared.id.type !== "Identifier" ||
				!functions.has(declared.id.name) ||
				declared.init === null
			)
				return;
			const start = child.start!;
			projected.push({
				name: STATIC_BLOCK_FUNCTION_VAR,
				text: `${text.slice(0, start)}   ${text.slice(start + 3)}`,
			});
		});
	});
	return projected;
}

/** A deleted super member does not contribute its property name to a call TypeError. */
export function deletedSuperCallComparison(
	source: string,
	candidate: LoweredDeclaration,
	control: LoweredDeclaration,
): LoweredDeclaration | undefined {
	if (!source.includes("super") || !source.includes("delete")) return undefined;
	const actual = candidate.names[PositionName.called];
	const expected = control.names[PositionName.called];
	let names: Map<number, string | undefined> | undefined;
	for (const [at, text] of expected) {
		if (actual.get(at) !== "(delete (intermediate value))" || text === undefined)
			continue;
		const match =
			/^\(delete \(intermediate value\)\.([$\p{ID_Start}][$\p{ID_Continue}]*)\)$/u.exec(
				text,
			);
		if (match === null) continue;
		const property = match[1]!;
		const beforeCall = source.slice(control.start, at);
		if (
			!new RegExp(
				`\\bdelete\\s+super\\s*\\.\\s*${property.replaceAll("$", "\\$")}\\s*\\)\\s*$`,
				"u",
			).test(beforeCall)
		)
			continue;
		(names ??= new Map(expected)).set(at, actual.get(at));
	}
	return names === undefined
		? undefined
		: { ...control, names: { ...control.names, [PositionName.called]: names } };
}

/** Changes only labels that the control can mistake for uses of its arguments object. */
function relabelArguments(input: SourceInput): string | undefined {
	if (!/arguments|\\u/.test(input.text)) return undefined;
	const parsed = observe(input, () => controlGrammar(input, input.text));
	if (parsed.status !== "accepted") return undefined;
	const labels: Array<{ start: number; end: number }> = [];
	const names = new Set<string>();
	traverseEstree(parsed.value, (node) => {
		if (node.type === "Identifier") names.add(node.name);
		if (
			(node.type === "LabeledStatement" ||
				node.type === "BreakStatement" ||
				node.type === "ContinueStatement") &&
			node.label?.name === "arguments"
		)
			labels.push({ start: node.label.start!, end: node.label.end! });
	});
	if (labels.length === 0) return undefined;
	let replacement = "argumentz";
	for (let suffix = 0; names.has(replacement); suffix++) {
		replacement = `label${suffix.toString(36).padStart(4, "0")}`;
		if (replacement.length > "arguments".length) return undefined;
	}
	let text = input.text;
	for (const { start, end } of labels)
		text = text.slice(0, start) + replacement.padEnd(end - start) + text.slice(end);
	return text;
}

/** Keeps the catch assignment and literal slice call while neutralizing the control's screens. */
export function argumentsSourceProjections(input: SourceInput) {
	const projected: Array<{ name: string; text: string }> = [];
	const relabeled = relabelArguments(input);
	if (relabeled !== undefined) projected.push({ name: ARGUMENTS_LABEL, text: relabeled });
	if (input.goal !== "sloppy" || !input.text.includes("arguments")) return projected;
	const text = input.text;
	if (!/\bcatch\b|\bArray\b/.test(text)) return projected;
	const parsed = observe(input, () => controlGrammar(input, text));
	if (parsed.status !== "accepted") return projected;
	const scopes: Array<
		ESTree.FunctionDeclaration | ESTree.FunctionExpression | ESTree.ArrowFunctionExpression | ESTree.StaticBlock
	> = [];
	const catches: Array<ESTree.CatchClause> = [];
	let arrayDeclaration: ESTree.Identifier | undefined;
	let arrayUses = 0;
	let copiesArguments = false;
	let directEval = false;
	traverseEstree(parsed.value, (node, { parent }) => {
		if (node.type === "Identifier" && node.name === "Array") {
			arrayUses++;
			if (parent?.type === "VariableDeclarator" && parent.id === node)
				arrayDeclaration = node;
		} else if (node.type === "CatchClause") catches.push(node);
		else if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" ||
			node.type === "ArrowFunctionExpression" || node.type === "StaticBlock")
			scopes.push(node);
		else if (node.type === "CallExpression") {
			const { callee, arguments: args } = node;
			directEval ||= callee.type === "Identifier" && callee.name === "eval";
			copiesArguments ||= callee.type === "MemberExpression" && !callee.computed &&
				callee.property.type === "Identifier" && callee.property.name === "call" &&
				callee.object.type === "MemberExpression" && !callee.object.computed &&
				callee.object.property.type === "Identifier" && callee.object.property.name === "slice" &&
				callee.object.object.type === "ArrayExpression" && callee.object.object.elements.length === 0 &&
				args.length === 1 && args[0]?.type === "Identifier" && args[0].name === "arguments";
		}
	});
	const array = arrayDeclaration;
	if (copiesArguments && !directEval && array !== undefined && arrayUses === 1 && !text.includes("Arrax"))
		projected.push({
			name: SHADOWED_ARRAY_SLICE,
			text: `${text.slice(0, array.start)}${"Arrax".padEnd(array.end! - array.start!)}${text.slice(array.end)}`,
		});
	for (const clause of catches) {
		if (clause.param?.type !== "Identifier") continue;
		const name = clause.param.name;
		const owner = scopes.findLast((node) =>
			node.start! < clause.start! && node.end! > clause.end!);
		if (owner === undefined || owner.type === "StaticBlock" || owner.type === "ArrowFunctionExpression" ||
			!owner.params.some((param) => param.type === "Identifier" && param.name === name))
			continue;
		for (const statement of clause.body.body) {
			if (statement.type !== "VariableDeclaration" || statement.kind !== "var" ||
				statement.declarations.length !== 1) continue;
			const declared = statement.declarations[0]!;
			if (declared.id.type !== "Identifier" || declared.id.name !== name ||
				declared.init?.type !== "Identifier" || declared.init.name !== "arguments")
				continue;
			const start = statement.start!;
			projected.push({
				name: CAUGHT_VAR_ARGUMENTS,
				text: `${text.slice(0, start)}   ${text.slice(start + 3)}`,
			});
		}
	}
	return projected;
}

function scriptVarKeys(ir: FamilyIr) {
	const call = ir.op.findIndex(
		(op, index) => op === Op.Runtime && ir.a[index] === runtime("scriptDeclarations"),
	);
	if (call < 0) return [];
	const start = ir.b[call]!;
	const keys = [];
	for (let at = start + 1; at < start + ir.c[call]!; at += 3) {
		const [kind, key, value] = ir.operands.subarray(at, at + 3);
		if (
			kind !== undefined &&
			key !== undefined &&
			value !== undefined &&
			ir.op[kind] === Op.Number &&
			ir.constants[ir.a[kind]!] === ScriptDeclaration.var &&
			ir.op[key] === Op.String &&
			ir.op[value] === Op.Undefined
		)
			keys.push({ key, name: ir.names[ir.a[key]!]! });
	}
	return keys;
}

/**
 * Orders the control's global `var` declarations as written when its for-in walk visits
 * the body before the head. All other references retain their original property names.
 */
export function scriptVarOrderComparison(
	input: SourceInput,
	candidate: LoweredModule,
	control: LoweredModule,
): LoweredModule | undefined {
	if ((input.goal !== "sloppy" && input.goal !== "strict") || !input.text.includes("for"))
		return undefined;
	const actual = candidate.declarations.find(({ name }) => name === MODULE_BODY);
	const expected = control.declarations.find(({ name }) => name === MODULE_BODY);
	const actualIr = actual?.families.get(MODULE_BODY)?.ir;
	const expectedFamily = expected?.families.get(MODULE_BODY);
	if (actualIr === undefined || expected === undefined || expectedFamily === undefined)
		return undefined;
	const expectedIr = expectedFamily.ir;
	if (firstDifference(actualIr.names, expectedIr.names) === undefined) return undefined;
	const actualKeys = scriptVarKeys(actualIr);
	const expectedKeys = scriptVarKeys(expectedIr);
	const actualVars = actualKeys.map(({ name }) => name);
	const expectedVars = expectedKeys.map(({ name }) => name);
	if (firstDifference(actualVars, expectedVars) === undefined) return undefined;
	const parsed = observe(input, () => controlGrammar(input, input.text));
	if (parsed.status !== "accepted") return undefined;
	let forIn = false;
	const declared: Array<{ name: string; at: number }> = [];
	traverseEstree(parsed.value, (node) => {
		switch (node.type) {
			case "FunctionDeclaration":
			case "FunctionExpression":
			case "ArrowFunctionExpression":
			case "ClassDeclaration":
			case "ClassExpression":
				return false;
			case "ForInStatement":
				forIn = true;
				break;
			case "VariableDeclaration":
				if (node.kind === "var")
					for (const { id, start } of node.declarations)
						for (const name of boundNames(id)) declared.push({ name, at: start! });
				break;
		}
	});
	if (!forIn) return undefined;
	const present = new Set(expectedVars);
	const orderOf = () =>
		[...new Set(declared.map(({ name }) => name))].filter((name) => present.has(name));
	if (firstDifference(orderOf(), expectedVars) !== undefined) return undefined;
	declared.sort((a, b) => a.at - b.at);
	if (firstDifference(orderOf(), actualVars) !== undefined) return undefined;
	const moved = new Map<number, string>();
	const movedNames = new Set<string>();
	for (const [index, { key, name }] of expectedKeys.entries()) {
		const other = actualVars[index]!;
		if (name !== other) {
			moved.set(key, other);
			movedNames.add(name);
		}
	}
	const names = expectedIr.names.map((name, index) =>
		movedNames.has(name) && movedNames.has(actualIr.names[index]!)
			? actualIr.names[index]!
			: name,
	);
	const nameIndexes = new Map(names.map((name, index) => [name, index]));
	if (nameIndexes.size !== names.length) return undefined;
	const a = expectedIr.a.slice();
	const b = expectedIr.b.slice();
	for (const [index, op] of expectedIr.op.entries()) {
		switch (op) {
			case Op.String:
				a[index] = nameIndexes.get(moved.get(index) ?? expectedIr.names[a[index]!]!)!;
				break;
			case Op.Global:
			case Op.SetGlobal:
				a[index] = nameIndexes.get(expectedIr.names[a[index]!]!)!;
				break;
			case Op.GetNamed:
			case Op.SetNamed:
			case Op.SetNamedSloppy:
			case Op.ModuleRead:
				b[index] = nameIndexes.get(expectedIr.names[b[index]!]!)!;
				break;
		}
	}
	const families = new Map(expected.families);
	families.set(MODULE_BODY, { ...expectedFamily, ir: { ...expectedIr, names, a, b } });
	return {
		...control,
		declarations: control.declarations.map((record) =>
			record === expected ? { ...record, families } : record,
		),
	};
}

export function evidenceDigest(bytes: Uint8Array | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export function sourcePaths(roots: ReadonlyArray<string>): Array<string> {
	const files = new Set<string>();
	for (const root of roots) {
		const candidates = statSync(root).isDirectory()
			? readdirSync(root, { recursive: true, withFileTypes: true })
					.filter((entry) => entry.isFile())
					.map((entry) => join(entry.parentPath, entry.name))
			: [root];
		for (const file of candidates)
			if (/\.[cm]?[jt]s$/.test(file) && !/\.d\.[cm]?ts$/.test(file))
				files.add(relative(process.cwd(), realpathSync(file)));
	}
	if (!files.size) throw new Error("No JavaScript or TypeScript source files selected");
	return [...files].sort();
}

const packageTypes = new Map<string, unknown>();
function packageType(directory: string): unknown {
	if (packageTypes.has(directory)) return packageTypes.get(directory);
	const manifest = join(directory, "package.json");
	const parent = dirname(directory);
	const type =
		basename(directory) === "node_modules"
			? undefined
			: existsSync(manifest)
				? (JSON.parse(readFileSync(manifest, "utf8")) as { type?: unknown }).type
				: directory === parent
					? undefined
					: packageType(parent);
	packageTypes.set(directory, type);
	return type;
}

export function detectGoal(file: string, text: string): "commonjs" | "module" {
	return detectsModuleSyntax(
		text,
		isTypeScript(file) ? () => stripCompactTypes(text, file) : undefined,
	)
		? "module"
		: "commonjs";
}

export function loadGoal(file: string, text: string): Goal {
	return loadsCommonJS(file, packageType(dirname(resolve(file))), () => detectGoal(file, text) === "module")
		? "commonjs"
		: "module";
}

export function parseOptions(
	{ file, goal }: SourceInput,
	names = new NameTable(0),
): ParseOptions {
	return {
		goal: goal === "module" ? "module" : "script",
		commonJS: goal === "commonjs",
		strict: goal === "strict",
		dialect: isTypeScript(file) ? "typescript" : "javascript",
		names,
	};
}

export function parseCandidate(input: SourceInput) {
	return parseProgram(input.text, parseOptions(input));
}

type TokenVisitor = (kind: string, start: number, end: number) => void;

export function erasedSource({ file, text }: SourceInput): string {
	return isTypeScript(file) ? stripCompactTypes(text, file) : text;
}

export function controlGrammar(
	{ goal }: SourceInput,
	text: string,
	onToken?: TokenVisitor,
): ESTree.Program {
	// Keep the feature bits identical to the control until its grammar entry is shared.
	const options = { loc: true, ranges: true, lexical: true, features: 2 | 4, onToken };
	return goal === "module"
		? parseModule(text, options)
		: parseScript(text, {
				...options,
				webcompat: true,
				globalReturn: goal === "commonjs",
				impliedStrict: goal === "strict",
			});
}

export function sourceLines(text: string): Int32Array {
	return Int32Array.from([
		0,
		...Array.from(
			text.matchAll(/\r\n|[\n\r\u2028\u2029]/g),
			(match) => match.index + match[0].length,
		),
	]);
}

export type Rejected = {
	readonly status: "rejected";
	readonly kind: Rejection["kind"];
	readonly diagnostics: ReadonlyArray<Diagnostic>;
	readonly inTypes?: true;
};

export type Outcome<T> =
	| { readonly status: "accepted"; readonly value: T }
	| Rejected
	| {
			readonly status: "crash";
			readonly name: string;
			readonly message: string;
			readonly stack?: string;
	  };

/** Pairs the known diagnostics at which the candidate retains its token or wording. */
export function diagnosticExclusion(
	input: SourceInput,
	candidate: Rejected,
	control: Rejected,
): string | undefined {
	if (
		candidate.kind !== control.kind ||
		candidate.diagnostics.length !== 1 ||
		control.diagnostics.length !== 1
	)
		return undefined;
	const [left] = candidate.diagnostics;
	const [right] = control.diagnostics;
	if (firstDifference(left!.earlyError, right!.earlyError) !== undefined)
		return undefined;
	const actual = left!.message.replace(
		/^(?:syntax error|unsupported CommonJS module syntax): /,
		"",
	);
	const expected = right!.message.replace(
		/^(?:syntax error|unsupported CommonJS module syntax): /,
		"",
	);
	const lines = sourceLines(input.text);
	const line = lines[left!.line - 1];
	if (line === undefined || left!.column < 1) return undefined;
	const at = line + left!.column - 1;
	const token = input.text.slice(at);
	const samePlace = left!.line === right!.line && left!.column === right!.column;
	if (
		samePlace &&
		/^Unexpected token '[^']+'$/.test(actual) &&
		actual === expected.replace(/^Unexpected token: /, "Unexpected token ")
	)
		return "diagnostic-unexpected-token-wording";
	const spelling =
		/^Unexpected (?:token|identifier) '(#?[$\p{ID_Start}][$\p{ID_Continue}]*)'$/u.exec(
			actual,
		)?.[1];
	if (
		samePlace &&
		spelling !== undefined &&
		token.startsWith(spelling) &&
		expected ===
			(spelling.startsWith("#")
				? "Unexpected token: 'PrivateField'"
				: "Unexpected token: 'identifier'")
	)
		return "diagnostic-unexpected-identifier-wording";
	if (
		samePlace &&
		(actual === "Keyword must not contain escaped characters" ||
			/^Unexpected token '[^']*\\u[^']*'$/.test(actual)) &&
		expected === "Unexpected token: 'escaped keyword'"
	)
		return "diagnostic-escaped-keyword-wording";
	if (
		samePlace &&
		isTypeScript(input.file) &&
		candidate.inTypes === true &&
		left!.earlyError === undefined &&
		["decorator", "auto-accessor", "angle-bracket"].some(
			(feature) =>
				actual.toLowerCase().includes(feature) &&
				right!.message.startsWith("syntax error: ") &&
				expected.toLowerCase().includes(feature),
		)
	)
		return "diagnostic-erasable-types-feature-wording";
	if (actual === expected && /^Duplicate export of '[^']+'$/.test(actual))
		return "diagnostic-duplicate-export-token";
	if (
		/^with\b/.test(token) &&
		/with.*strict/i.test(actual) &&
		/with.*strict/i.test(expected)
	)
		return "diagnostic-strict-with-token";
	if (
		/^__proto__\s*:/.test(token) &&
		/^Duplicate __proto__ fields/.test(actual) &&
		/__proto__/.test(expected)
	)
		return "diagnostic-target-prototype-token";
	if (
		(/^(?:new\s*\.\s*target\b)/.test(token) &&
			actual.includes("new.target") &&
			expected.includes("new.target")) ||
		(/^super\b/.test(token) &&
			/super.*(?:here|outside|function)/i.test(actual) &&
			/super.*(?:here|outside|function)/i.test(expected)) ||
		(/^import\b/.test(token) &&
			actual === "Cannot use import statement outside a module" &&
			/import.*(?:module|script)/i.test(expected))
	)
		return "diagnostic-contextual-keyword-token";
	const atEnd = at === input.text.length;
	if (
		atEnd &&
		actual === "Unexpected end of input" &&
		/^(?:Unexpected (?:end|token)|Expected)/.test(expected)
	)
		return "diagnostic-end-of-input-token";
	return undefined;
}

export function observe<T>(input: SourceInput, run: () => T | Rejection): Outcome<T> {
	const diagnostic = (offset: number, message: string, syntax: boolean): Diagnostic => {
		const { line, column } = locate(sourceLines(input.text), offset);
		return {
			file: input.file,
			line,
			column: column + 1,
			message,
			...(syntax ? { earlyError: { phase: "parse", name: "SyntaxError" } } : {}),
		};
	};
	const rejected = (error: Rejection): Rejected => ({
		status: "rejected",
		kind: error.kind,
		...(error.inTypes ? { inTypes: true } : {}),
		diagnostics: [
			diagnostic(error.start, error.message, error.kind === "syntax" && !error.inTypes),
		],
	});
	try {
		const value = run();
		return value instanceof Rejection ? rejected(value) : { status: "accepted", value };
	} catch (error) {
		if (error instanceof Rejection) return rejected(error);
		if (error instanceof CompileError)
			return {
				status: "rejected",
				kind: error.diagnostics.some(
					({ earlyError }) => earlyError?.name === "SyntaxError",
				)
					? "syntax"
					: "unsupported",
				diagnostics: error.diagnostics,
			};
		if (isParseError(error))
			return {
				status: "rejected",
				kind: "syntax",
				diagnostics: [
					diagnostic(error.start, nodeSyntaxMessage(error, input.text), true),
				],
			};
		if (error instanceof TypeScriptStripError)
			return {
				status: "rejected",
				kind: error.unsupported ? "unsupported" : "syntax",
				diagnostics: [diagnostic(error.offset, error.message, !error.unsupported)],
			};
		return error instanceof Error
			? { status: "crash", name: error.name, message: error.message, stack: error.stack }
			: { status: "crash", name: "Thrown value", message: String(error) };
	}
}

export function reportPath(tool: string): string {
	return join(
		".cache",
		tool,
		`${new Date().toISOString().replaceAll(":", "-")}-${process.pid}`,
	);
}

/**
 * Where two values first differ, or undefined. Maps and sets have an emission order at every
 * depth, which Node's deep equality ignores, so this walks them itself.
 */
export function firstDifference(
	left: unknown,
	right: unknown,
	path = "$",
): string | undefined {
	return (
		orderedDifference(left, right, path) ??
		(isDeepStrictEqual(left, right) ? undefined : path)
	);
}

function orderedDifference(
	left: unknown,
	right: unknown,
	path: string,
): string | undefined {
	if (left === right) return undefined;
	if (
		left === null ||
		right === null ||
		typeof left !== "object" ||
		typeof right !== "object"
	)
		return Object.is(left, right) ? undefined : path;
	if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return path;
	if (left instanceof Map && right instanceof Map) {
		const keys = [...left.keys()];
		if (!isDeepStrictEqual(keys, [...right.keys()])) return `${path}.keys`;
		for (const key of keys) {
			const nested = orderedDifference(
				left.get(key),
				right.get(key),
				`${path}[${JSON.stringify(key)}]`,
			);
			if (nested !== undefined) return nested;
		}
		return undefined;
	}
	if (left instanceof Set && right instanceof Set)
		return orderedDifference([...left], [...right], `${path}.values`);
	if (ArrayBuffer.isView(left) && ArrayBuffer.isView(right)) {
		if (!("length" in left && "length" in right))
			return isDeepStrictEqual(left, right) ? undefined : path;
		if (left.length !== right.length) return `${path}.length`;
		const a = left as NodeJS.TypedArray;
		const b = right as NodeJS.TypedArray;
		for (let index = 0; index < a.length; index++)
			if (!Object.is(a[index], b[index])) return `${path}[${index}]`;
		return undefined;
	}
	const a = left as Record<string, unknown>;
	const b = right as Record<string, unknown>;
	for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
		const at = Array.isArray(left) ? `${path}[${key}]` : `${path}.${key}`;
		if (!Object.hasOwn(a, key) || !Object.hasOwn(b, key)) return at;
		const nested = orderedDifference(a[key], b[key], at);
		if (nested !== undefined) return nested;
	}
	return undefined;
}
