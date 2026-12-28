import { isDeepStrictEqual } from "node:util";
import type { ESTree } from "meriyah";
import type { ImportRecord } from "../../src/compiler/analyzed-module.ts";
import { traverseEstree } from "../../src/compiler/estree-traversal.ts";
import { boundNames } from "../../src/compiler/lexical-binding.ts";
import type { lowerModuleDeclarations } from "../../src/compiler/source.ts";
import {
	controlGrammar,
	erasedSource,
	observe,
	sourceLines,
} from "./frontend-evidence.ts";
import type { SourceInput } from "./frontend-evidence.ts";

type LoweredModule = ReturnType<typeof lowerModuleDeclarations>;

export const CONSTANT_REQUEST = "request-that-the-control-does-not-follow";
export const RESOLVED_FILE = "file-that-the-code-only-resolves";

interface Request {
	/** What the code asks for, if that is the same each time. */
	readonly text: string | undefined;
	/** Whether the control sees the request as it is written. */
	readonly isLiteral: boolean;
	readonly isImport: boolean;
	readonly isResolve: boolean;
	/** Whether it calls the path that a `resolve` gives, which always throws. */
	readonly isOfText: boolean;
	/** Whether it calls the `require` of the file, which has requests of its own. */
	readonly isOfFile: boolean;
}

/** The nodes that have variables of their own. All other declarations are in the one around. */
const SCOPES = new Set([
	"Program",
	"BlockStatement",
	"StaticBlock",
	"SwitchStatement",
	"ForStatement",
	"ForInStatement",
	"ForOfStatement",
	"CatchClause",
	"FunctionDeclaration",
	"FunctionExpression",
	"ArrowFunctionExpression",
	"ClassExpression",
]);

/** What each call and `import()` of a program asks for, by where its first argument starts. */
function writtenRequests(program: ESTree.Program): ReadonlyMap<number, Request> {
	const parents = new Map<ESTree.Node, ESTree.Node>();
	/** The value of each variable, by its scope and name. One without a single constant has none. */
	const variables = new Map<ESTree.Node, Map<string, ESTree.Expression | undefined>>();
	const declare = (
		from: ESTree.Node | undefined,
		names: Iterable<string>,
		value?: ESTree.Expression,
	) => {
		let scope = from;
		while (scope !== undefined && !SCOPES.has(scope.type)) scope = parents.get(scope);
		if (scope === undefined) return;
		const known = variables.get(scope) ?? new Map<string, undefined>();
		for (const name of names) known.set(name, known.has(name) ? undefined : value);
		variables.set(scope, known);
	};
	traverseEstree(program, (node, { parent }) => {
		if (parent !== null) parents.set(node, parent);
		if ("params" in node && Array.isArray(node.params))
			for (const parameter of node.params) declare(node, boundNames(parameter));
		switch (node.type) {
			case "VariableDeclaration":
				for (const { id, init } of node.declarations) {
					if (node.kind === "const" && id.type === "Identifier" && init)
						declare(node, [id.name], init);
					else declare(node, boundNames(id));
					// Every scope that a `var` leaves can have it, so none of them has a constant.
					if (node.kind !== "var") continue;
					for (let at = parents.get(node); at !== undefined; at = parents.get(at)) {
						if (SCOPES.has(at.type)) declare(at, boundNames(id));
						if ("params" in at) break;
					}
				}
				break;
			case "FunctionDeclaration":
			case "ClassDeclaration":
				if (node.id) declare(parent ?? undefined, [node.id.name]);
				break;
			case "FunctionExpression":
			case "ClassExpression":
				if (node.id) declare(node, [node.id.name]);
				break;
			case "CatchClause":
				if (node.param) declare(node, boundNames(node.param));
				break;
			case "ImportSpecifier":
			case "ImportDefaultSpecifier":
			case "ImportNamespaceSpecifier":
				declare(program, [node.local.name]);
				break;
		}
	});
	const scopeOf = (node: ESTree.Node, name: string) => {
		let scope: ESTree.Node | undefined = node;
		while (scope !== undefined && !variables.get(scope)?.has(name))
			scope = parents.get(scope);
		return scope;
	};
	const textOf = (
		node: ESTree.Node,
		within: ReadonlySet<ESTree.Node>,
	): string | undefined => {
		switch (node.type) {
			case "Literal":
				return typeof node.value === "string" ? node.value : undefined;
			case "TemplateLiteral": {
				let text = "";
				for (const [index, { value }] of node.quasis.entries()) {
					const expression = node.expressions[index];
					const next = expression === undefined ? "" : textOf(expression, within);
					if (next === undefined || typeof value.cooked !== "string") return undefined;
					text += value.cooked + next;
				}
				return text;
			}
			case "BinaryExpression": {
				if (node.operator !== "+") return undefined;
				const left = textOf(node.left, within);
				const right = textOf(node.right, within);
				return left === undefined || right === undefined ? undefined : left + right;
			}
			case "Identifier": {
				const scope = scopeOf(node, node.name);
				const value = scope && variables.get(scope)!.get(node.name);
				return value === undefined || within.has(value)
					? undefined
					: textOf(value, new Set([...within, value]));
			}
			default:
				return undefined;
		}
	};
	const requests = new Map<number, Request>();
	traverseEstree(program, (node) => {
		const isImport = node.type === "ImportExpression";
		if (!isImport && node.type !== "CallExpression") return;
		const request = isImport ? node.source : node.arguments[0];
		if (request === undefined) return;
		requests.set(request.start!, {
			text: textOf(request, new Set()),
			isLiteral: request.type === "Literal",
			isImport,
			isResolve: !isImport && isResolve(node.callee),
			isOfText:
				!isImport &&
				node.callee.type === "CallExpression" &&
				isResolve(node.callee.callee),
			isOfFile:
				!isImport &&
				node.callee.type === "Identifier" &&
				node.callee.name === "require" &&
				scopeOf(node, "require") === undefined,
		});
	});
	return requests;
}

function isResolve(callee: ESTree.Node): boolean {
	return (
		callee.type === "MemberExpression" &&
		!callee.computed &&
		callee.property.type === "Identifier" &&
		callee.property.name === "resolve"
	);
}

/**
 * Gives the control the requests of the candidate, if what the source says is all that they
 * differ in: a request more has the text that a call or an `import()` there always has, and a
 * file that is resolved instead of loaded is one that no other call names.
 */
export function loaderRequestComparison(
	input: SourceInput,
	candidate: LoweredModule,
	control: LoweredModule,
):
	| { readonly control: LoweredModule; readonly exclusions: ReadonlySet<string> }
	| undefined {
	const actual = candidate.inputs.imports as ReadonlyArray<ImportRecord>;
	const expected = control.inputs.imports as ReadonlyArray<ImportRecord>;
	if (isDeepStrictEqual(actual, expected)) return undefined;
	const text = erasedSource(input);
	const parsed = observe(input, () => controlGrammar(input, text));
	if (parsed.status !== "accepted") return undefined;
	const requests = writtenRequests(parsed.value);
	const lines = sourceLines(text);
	const exclusions = new Set<string>();
	let { initializesImports } = control.inputs;
	let next = 0;
	for (const record of actual) {
		if (isDeepStrictEqual(record, expected[next])) {
			next++;
			continue;
		}
		const request = requests.get(lines[record.line - 1]! + record.column - 1);
		const { resolveOnly, ...loaded } = record;
		const asked = record.require ?? record.specifier;
		if (request === undefined || request.text !== asked) return undefined;
		if (request.isResolve && !resolveOnly) return undefined;
		if (request.isResolve && isDeepStrictEqual(loaded, expected[next])) {
			for (const { text, isResolve, isOfText, isOfFile } of requests.values())
				if (text === asked && !isResolve && !isOfText && !isOfFile) return undefined;
			exclusions.add(RESOLVED_FILE);
			next++;
			continue;
		}
		// The control has each literal request of a call that it knows, so this isn't one.
		if (request.isImport ? request.isLiteral || !record.dynamicOnly : record.dynamic)
			return undefined;
		exclusions.add(CONSTANT_REQUEST);
		initializesImports ||= !resolveOnly && record.createdRequireBase === undefined;
	}
	if (next !== expected.length) return undefined;
	return {
		control: {
			...control,
			inputs: { ...control.inputs, imports: actual, initializesImports },
			outline: (optimized) => {
				const analyzed = control.outline(optimized);
				const { outline } = analyzed;
				return isDeepStrictEqual(outline.imports, expected)
					? { ...analyzed, outline: { ...outline, imports: actual } }
					: analyzed;
			},
		},
		exclusions,
	};
}
