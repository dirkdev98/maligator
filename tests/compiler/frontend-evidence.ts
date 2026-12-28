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
import { Scanner } from "../../src/compiler/frontend/scanner.ts";
import { TokenFlag } from "../../src/compiler/frontend/tokens.ts";
import { isTypeScript, MODULE_BODY } from "../../src/compiler/graph.ts";
import { Op, sourceOffsetOf } from "../../src/compiler/ir.ts";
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
export const DELETED_SUPER_CALL_NAME = "deleted-super-member-call-diagnostic-name";
const CLASS_FIELD_BINDING_ORDER = "derived-constructor-field-binding-order";
const CLASS_PATTERN_BINDING_ORDER = "class-pattern-binding-order";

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

type FunctionNode =
	| ESTree.FunctionDeclaration
	| ESTree.FunctionExpression
	| ESTree.ArrowFunctionExpression;

function isFunction(node: ESTree.Node): node is FunctionNode {
	return (
		node.type === "FunctionDeclaration" ||
		node.type === "FunctionExpression" ||
		node.type === "ArrowFunctionExpression"
	);
}

type CaptureKeyPair = { before: string; after: string; exclusion: string };

function namedClasses(node: ESTree.Node) {
	const classes = new Map<string, Array<ESTree.ClassExpression>>();
	traverseEstree(node, (child) => {
		if (child.type === "ClassExpression") {
			if (child.id !== null) {
				const expressions = classes.get(child.id.name) ?? [];
				expressions.push(child);
				classes.set(child.id.name, expressions);
			}
			return false;
		}
		if (isFunction(child) || child.type === "ClassDeclaration") return false;
	});
	return classes;
}

function classNumberingPairs(root: ESTree.Program, start: number, end: number) {
	const keys = new Map<number, CaptureKeyPair>();
	const parents = new Map<ESTree.Node, ESTree.Node>();
	traverseEstree(root, (node, { parent }) => {
		if (parent !== null) parents.set(node, parent);
		if (node.end! <= start || node.start! >= end) return false;
		if (
			node.type === "VariableDeclarator" &&
			(node.id.type === "ArrayPattern" || node.id.type === "ObjectPattern") &&
			node.init !== null
		) {
			let owner: ESTree.Node = node;
			while (!isFunction(owner) && owner.type !== "Program") owner = parents.get(owner)!;
			const values = namedClasses(node.init);
			for (const [name, pattern] of namedClasses(node.id)) {
				const inputs = values.get(name);
				if (pattern.length !== 1 || inputs?.length !== 1) continue;
				const [value] = inputs;
				const [fallback] = pattern;
				let other = false;
				traverseEstree(owner, (child) => {
					if (child === value || child === fallback) return false;
					if (child.type === "Identifier" && child.name === name) other = true;
				});
				if (other) continue;
				keys.set(value!.start!, {
					before: name,
					after: `${name}#2`,
					exclusion: CLASS_PATTERN_BINDING_ORDER,
				});
				keys.set(fallback!.start!, {
					before: `${name}#2`,
					after: name,
					exclusion: CLASS_PATTERN_BINDING_ORDER,
				});
			}
		}
		if (
			(node.type !== "ClassDeclaration" && node.type !== "ClassExpression") ||
			node.superClass === null
		)
			return;
		const constructor = node.body.body.find(
			(member) => member.type === "MethodDefinition" && member.kind === "constructor",
		);
		if (constructor?.type !== "MethodDefinition" || !constructor.value.body) return;
		for (const member of node.body.body) {
			if (
				member.type !== "PropertyDefinition" ||
				member.static ||
				member.value?.type !== "ClassExpression" ||
				member.value.id === null
			)
				continue;
			const field = member.value;
			const name = field.id!.name;
			let declared = 0;
			let ambiguous = false;
			traverseEstree(node, (child, { parent }) => {
				if (parent !== null) parents.set(child, parent);
				if (child === field) return false;
				if (child.type !== "Identifier" || child.name !== name) return;
				if (
					parent?.type === "VariableDeclarator" &&
					parent.id === child &&
					child.start! > constructor.value.start! &&
					child.end! < constructor.value.end!
				) {
					let owner = parents.get(parent);
					while (owner !== undefined && !isFunction(owner)) owner = parents.get(owner);
					if (owner === constructor.value) declared++;
					else ambiguous = true;
				} else if (parent?.type !== "ArrowFunctionExpression" || parent.body !== child)
					ambiguous = true;
			});
			if (declared === 1 && !ambiguous)
				keys.set(field.start!, {
					before: name,
					after: `${name}#2`,
					exclusion: CLASS_FIELD_BINDING_ORDER,
				});
		}
	});
	return keys;
}

/** Reconciles only a consistent renumbering of the known class capture keys. */
export function classBindingOrderComparison(
	input: SourceInput,
	candidate: LoweredDeclaration,
	control: LoweredDeclaration,
) {
	if (!input.text.includes("class") || candidate.families.size !== control.families.size)
		return undefined;
	const parsed = observe(input, () => controlGrammar(input, erasedSource(input)));
	if (parsed.status !== "accepted") return undefined;
	const keys = classNumberingPairs(parsed.value, control.start, control.end);
	if (keys.size === 0) return undefined;
	const exclusions = new Set<string>();
	const families = new Map(control.families);
	for (const [name, { ir }] of control.families) {
		const actual = candidate.families.get(name)?.ir;
		if (actual === undefined) return undefined;
		const bindings = new Map<number, CaptureKeyPair>();
		const vectors = new Map<number, Map<string, string>>();
		for (const [index, op] of ir.op.entries()) {
			if (op !== Op.CaptureStore) continue;
			const [slot, value, vector] = [ir.a[index]!, ir.b[index]!, ir.c[index]!];
			if (ir.bindings[slot] === actual.bindings[slot]) continue;
			const key = keys.get(sourceOffsetOf(ir.position[value]!));
			if (
				key === undefined ||
				ir.op[value] !== Op.Closure ||
				ir.op[vector] !== Op.Captures ||
				ir.bindings[slot] !== key.before ||
				actual.bindings[slot] !== key.after
			)
				return undefined;
			bindings.set(slot, key);
			const renames = vectors.get(vector) ?? new Map<string, string>();
			renames.set(key.before, key.after);
			vectors.set(vector, renames);
			exclusions.add(key.exclusion);
		}
		if (bindings.size === 0) continue;
		if (ir.op.some((op, index) => op === Op.CaptureRead && bindings.has(ir.a[index]!)))
			return undefined;
		const lists = new Map<number, ReadonlyArray<string>>();
		for (const [index, op] of ir.op.entries()) {
			const list = ir.a[index]!;
			if (op === Op.Captures) {
				const renames = vectors.get(index);
				const entry = ir.vectors[list]!.map((key) => renames?.get(key) ?? key);
				if (lists.has(list) && firstDifference(lists.get(list), entry) !== undefined)
					return undefined;
				lists.set(list, entry);
			} else if (op === Op.Closure) {
				const renames = vectors.get(ir.b[index]!);
				if (renames === undefined) continue;
				const childName = ir.closures[list]!;
				const child = families.get(childName);
				if (child?.owner !== name) return undefined;
				families.set(childName, {
					...child,
					ir: {
						...child.ir,
						bindings: child.ir.bindings.map((key) => renames.get(key) ?? key),
					},
				});
			}
		}
		const family = families.get(name)!;
		families.set(name, {
			...family,
			ir: {
				...family.ir,
				bindings: family.ir.bindings.map((key, slot) => bindings.get(slot)?.after ?? key),
				vectors: ir.vectors.map((vector, list) => lists.get(list) ?? vector),
			},
		});
	}
	return exclusions.size === 0
		? undefined
		: { control: { ...control, families }, exclusions };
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
	return loadsCommonJS(
		file,
		packageType(dirname(resolve(file))),
		() => detectGoal(file, text) === "module",
	)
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

const TYPE_FEATURES = [
	["Decorators are unsupported", "decorators", "@"],
	[
		"Auto-accessor class fields are unsupported",
		"auto-accessor class fields",
		"accessor",
	],
	[
		"Angle-bracket type assertions are outside the erasable TypeScript dialect",
		"angle-bracket type assertions",
		"<",
	],
] as const;

function diagnosticOffset(text: string, lines: Int32Array, { line, column }: Diagnostic) {
	const start = lines[line - 1];
	if (start === undefined || column < 1) return -1;
	const offset = start + column - 1;
	return offset < (lines[line] ?? text.length + 1) ? offset : -1;
}

function diagnosticToken(input: SourceInput, at: number) {
	const scanner = new Scanner(input.text, {
		module: input.goal === "module",
		names: new NameTable(0),
		onError: () => {},
	});
	scanner.pos = at;
	scanner.scan();
	return {
		start: scanner.tokenStart,
		end: scanner.pos,
		text: input.text.slice(scanner.tokenStart, scanner.pos),
		escaped: (scanner.flags & TokenFlag.Escaped) !== 0,
	};
}

function diagnosticDisplacement(
	input: SourceInput,
	at: number,
	later: number,
	actual: string,
	expected: string,
) {
	const text = input.text;
	const tokens: Array<{ start: number; end: number; text: string }> = [];
	const parsed = observe(input, () =>
		controlGrammar(input, erasedSource(input), (_, start, end) => {
			tokens.push({ start, end, text: text.slice(start, end) });
		}),
	);
	if (parsed.status !== "rejected") return undefined;
	const original = parsed.diagnostics[0];
	if (
		original === undefined ||
		original.message !== expected ||
		diagnosticOffset(text, sourceLines(text), original) !== later
	)
		return undefined;
	const last = tokens.findLast(({ start }) => start < later);
	const next = diagnosticToken(input, later);
	const token = diagnosticToken(input, at);
	if (token.start !== at) return undefined;
	const following = diagnosticToken(input, token.end);
	if (
		last?.start === at &&
		token.text === "with" &&
		following.start === later &&
		next.text === "(" &&
		actual === "Strict mode code may not include a with statement" &&
		actual === expected
	)
		return "diagnostic-strict-with-token";
	if (
		last?.start === at &&
		following.start === later &&
		((token.text === "super" &&
			actual === "'super' keyword unexpected here" &&
			(((next.text === "." || next.text === "[") &&
				expected === "Member access on super must be in a method") ||
				(next.text === "(" &&
					expected ===
						'Calls to super must be in the "constructor" method of a class expression or class declaration that has a superclass'))) ||
			(token.text === "import" &&
				input.goal !== "module" &&
				actual === "Cannot use import statement outside a module" &&
				expected === "The import keyword can only be used with the module goal"))
	)
		return "diagnostic-contextual-keyword-token";
	if (
		token.text === "new" &&
		following.text === "." &&
		last?.start === following.start &&
		tokens.some(({ start, text }) => start === at && text === "new") &&
		diagnosticToken(input, following.end).start === later &&
		next.text === "target" &&
		actual === "new.target expression is not allowed here" &&
		expected === "new.target only allowed within functions or static blocks"
	)
		return "diagnostic-contextual-keyword-token";
	if (
		last?.start === at &&
		(next.text === "}" || next.text === ",") &&
		following.start === later &&
		actual === expected &&
		actual === `Duplicate export of '${token.text}'`
	)
		return "diagnostic-duplicate-export-token";
	if (
		at === text.length &&
		tokens.at(-1)?.start === later &&
		diagnosticToken(input, tokens.at(-1)!.end).start === at &&
		actual === "Unexpected end of input" &&
		expected === "Unexpected token: 'end of source'"
	)
		return "diagnostic-end-of-input-token";
	if (
		token.text === "__proto__" &&
		following.text === ":" &&
		actual === "Duplicate __proto__ fields are not allowed in object literals" &&
		expected === "Property name __proto__ appears more than once in object literal"
	) {
		const duplicate = tokens.findIndex(({ start }) => start === at);
		const previous = tokens[duplicate - 1]?.text;
		if (previous !== "{" && previous !== ",") return undefined;
		let depth = 0;
		let precedingKeys = 0;
		for (let index = duplicate - 1; index >= 0; index--) {
			const word = tokens[index]!.text;
			if (word === "}" || word === "]" || word === ")") depth++;
			if (word === "{" || word === "[" || word === "(") {
				if (depth === 0) break;
				depth--;
			}
			if (
				depth === 0 &&
				word === "__proto__" &&
				tokens[index + 1]?.text === ":" &&
				(tokens[index - 1]?.text === "{" || tokens[index - 1]?.text === ",")
			)
				precedingKeys++;
		}
		if (precedingKeys === 1) return "diagnostic-target-prototype-token";
	}
	return undefined;
}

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
	if (
		left === undefined ||
		right === undefined ||
		left.file !== input.file ||
		right.file !== input.file ||
		firstDifference(left.earlyError, right.earlyError) !== undefined
	)
		return undefined;
	const prefix =
		/^(?:syntax error|unsupported (?:CommonJS module |TypeScript )?syntax): /;
	const actual = left.message.replace(prefix, "");
	const expected = right.message.replace(prefix, "");
	const lines = sourceLines(input.text);
	const at = diagnosticOffset(input.text, lines, left);
	const later = diagnosticOffset(input.text, lines, right);
	if (at < 0 || later < 0) return undefined;
	if (at !== later) return diagnosticDisplacement(input, at, later, actual, expected);
	const token = diagnosticToken(input, at);
	if (token.start !== at) return undefined;
	if (
		token.text !== "" &&
		actual === `Unexpected token '${token.text}'` &&
		expected === `Unexpected token: '${token.text}'`
	)
		return "diagnostic-unexpected-token-wording";
	if (
		/^#?[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(token.text) &&
		(actual === `Unexpected token '${token.text}'` ||
			actual === `Unexpected identifier '${token.text}'`) &&
		expected ===
			(token.text.startsWith("#")
				? "Unexpected token: 'PrivateField'"
				: "Unexpected token: 'identifier'")
	)
		return "diagnostic-unexpected-identifier-wording";
	if (
		token.escaped &&
		(actual === "Keyword must not contain escaped characters" ||
			actual === `Unexpected token '${token.text}'`) &&
		expected === "Unexpected token: 'escaped keyword'"
	)
		return "diagnostic-escaped-keyword-wording";
	if (
		candidate.kind === "unsupported" &&
		isTypeScript(input.file) &&
		candidate.inTypes === true &&
		left.earlyError === undefined &&
		TYPE_FEATURES.some(
			([message, reason, spelling]) =>
				actual === message &&
				token.text === spelling &&
				right.message ===
					`syntax error: invalid TypeScript, ${reason} in ${input.file} at offset ${at}`,
		)
	)
		return "diagnostic-erasable-types-feature-wording";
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
