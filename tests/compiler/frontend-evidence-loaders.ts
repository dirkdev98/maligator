import { isDeepStrictEqual } from "node:util";
import type { ESTree } from "meriyah";
import { analyzeLoweredModule } from "../../src/compiler/analyzed-module.ts";
import type { ImportRecord } from "../../src/compiler/analyzed-module.ts";
import { traverseEstree } from "../../src/compiler/estree-traversal.ts";
import { MODULE_BODY } from "../../src/compiler/graph.ts";
import { boundNames } from "../../src/compiler/lexical-binding.ts";
import { canonicalHostSpecifier } from "../../src/compiler/node-host.ts";
import { aliasedRequest } from "../../src/compiler/request-names.ts";
import { lowerModuleDeclarations } from "../../src/compiler/source.ts";
import type { AnalyzeOptions } from "../../src/compiler/source.ts";
import {
	analyzeOptions,
	controlGrammar,
	erasedSource,
	observe,
	sourceLines,
} from "./frontend-evidence.ts";
import type { SourceInput } from "./frontend-evidence.ts";

type LoweredModule = ReturnType<typeof lowerModuleDeclarations>;

export const CONSTANT_REQUEST = "request-that-the-control-does-not-follow";
export const RESOLVED_FILE = "file-that-the-code-only-resolves";
const WORKERS = "node:worker_threads";

interface Request {
	/** What the code asks for, if that is the same each time. */
	readonly text: string | undefined;
	/** Whether the control sees the request as it is written. */
	readonly isLiteral: boolean;
	readonly isImport: boolean;
	readonly isResolve: boolean;
	/** Whether it calls the path that a `resolve` gives, which always throws. */
	readonly isOfText: boolean;
	/**
	 * Whether what it calls comes from outside of the program, by a name that the program gives
	 * no value. That includes the `require` of the file and that of `module`, which have
	 * requests of their own.
	 */
	readonly isOfHost: boolean;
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
	/** The names that can get a value without a declaration, also as a member of the global object. */
	const assigned = new Set<string>();
	let hasWith = false;
	const assign = (target: ESTree.Node) => {
		if (target.type === "VariableDeclaration") return;
		traverseEstree(target, (node, { parent }) => {
			const isObject = parent?.type === "MemberExpression" && node === parent.object;
			if (node.type === "Identifier" && !isObject) assigned.add(node.name);
		});
	};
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
			case "AssignmentExpression":
			case "ForInStatement":
			case "ForOfStatement":
				assign(node.left);
				break;
			case "WithStatement":
				hasWith = true;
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
	const isOfHost = (callee: ESTree.Node): boolean =>
		callee.type === "Identifier"
			? !hasWith &&
				!assigned.has(callee.name) &&
				scopeOf(callee, callee.name) === undefined
			: callee.type === "MemberExpression" &&
				!callee.computed &&
				callee.property.type === "Identifier" &&
				callee.property.name === "require" &&
				!assigned.has("require") &&
				callee.object.type === "Identifier" &&
				callee.object.name === "module" &&
				isOfHost(callee.object);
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
			isOfHost: !isImport && isOfHost(node.callee),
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
 * file that is resolved instead of loaded is one that no other call names. A module of the host
 * that such a request names is one that the body of the module starts.
 */
export function loaderRequestComparison(
	input: SourceInput,
	candidate: LoweredModule,
	control: LoweredModule,
	options: AnalyzeOptions = analyzeOptions(input.goal),
):
	| { readonly control: LoweredModule; readonly exclusions: ReadonlySet<string> }
	| undefined {
	const actual = candidate.inputs.imports as ReadonlyArray<ImportRecord>;
	const expected = control.inputs.imports as ReadonlyArray<ImportRecord>;
	const hosts = [...candidate.inputs.hostInitializers].filter(
		(host) => !control.inputs.hostInitializers.has(host),
	);
	const resolved = resolvedPackages(input, candidate);
	const known = resolvedPackages(input, control);
	const packages = resolved.filter((name) => !known.includes(name));
	if (hosts.length === 0 && packages.length === 0 && isDeepStrictEqual(actual, expected))
		return undefined;
	const text = erasedSource(input);
	const parsed = observe(input, () => controlGrammar(input, text));
	if (parsed.status !== "accepted") return undefined;
	const requests = writtenRequests(parsed.value);
	const targetOf = ({ text: request, isImport }: Request) =>
		request && aliasedRequest(options.aliases, request, isImport ? "import" : "require");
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
		if (request === undefined || targetOf(request) !== asked) return undefined;
		if (record.written !== undefined && record.written !== request.text) return undefined;
		if (request.isResolve && !resolveOnly) return undefined;
		if (request.isResolve && isDeepStrictEqual(loaded, expected[next])) {
			for (const other of requests.values())
				if (
					targetOf(other) === asked &&
					!other.isResolve &&
					!other.isOfText &&
					!other.isOfHost
				)
					return undefined;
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
	const named = new Set(
		Array.from(requests.values(), (request) => {
			const target = request.isResolve ? undefined : targetOf(request);
			return target && canonicalHostSpecifier(target);
		}),
	);
	if (!hosts.every((host) => named.has(host))) return undefined;
	if (known.length + packages.length !== resolved.length) return undefined;
	for (const name of packages) {
		const isNamed = [...requests.values()].some(
			({ text: request, isImport, isOfHost }) =>
				request !== undefined &&
				!isImport &&
				!isOfHost &&
				aliasedRequest(options.aliases, request, "import") === name,
		);
		if (!isNamed) return undefined;
	}
	if (hosts.length + packages.length > 0) exclusions.add(CONSTANT_REQUEST);
	const hostInitializers = new Set([...control.inputs.hostInitializers, ...hosts]);
	const startsWorkers = hosts.includes(WORKERS);
	initializesImports ||= startsWorkers;
	return {
		control: {
			...control,
			declarations:
				hosts.length === 0
					? control.declarations
					: withHosts(input, control, hostInitializers, options),
			inputs: {
				...control.inputs,
				hostInitializers,
				imports: actual,
				initializesImports,
			},
			outline: (optimized) => {
				const analyzed = control.outline(optimized);
				const outline = {
					...analyzed.outline,
					...(startsWorkers ? { nodeWorkers: true as const } : {}),
					...(packages.length > 0 ? { importMetaSpecifiers: resolved } : {}),
				};
				return isDeepStrictEqual(outline.imports, expected)
					? { ...analyzed, outline: { ...outline, imports: actual } }
					: { ...analyzed, outline };
			},
		},
		exclusions,
	};
}

/** The packages that `import.meta.resolve` can be asked for. */
function resolvedPackages({ text }: SourceInput, module: LoweredModule) {
	if (!/\bmeta\b[^]*\bresolve\b/.test(text)) return [];
	return analyzeLoweredModule(module).outline.importMetaSpecifiers ?? [];
}

/** The control's declarations with the identity that its module has if that starts `hosts`. */
function withHosts(
	{ file, text }: SourceInput,
	control: LoweredModule,
	hosts: ReadonlySet<string>,
	options: AnalyzeOptions,
): LoweredModule["declarations"] {
	const known = [...control.inputs.hostInitializers].sort();
	const { declarations } = lowerModuleDeclarations(file, control.inputs.role, text, {
		...options,
		digest: (bytes) => {
			const facts = JSON.parse(new TextDecoder().decode(bytes)) as Array<unknown>;
			const at = facts.findLastIndex((fact) => isDeepStrictEqual(fact, known));
			if (facts[3] !== MODULE_BODY || at < 0) return "";
			facts[at] = [...hosts].sort();
			return options.digest?.(new TextEncoder().encode(JSON.stringify(facts))) ?? "";
		},
	});
	const identity = declarations.find(({ name }) => name === MODULE_BODY)?.identity;
	return control.declarations.map((record) =>
		record.name === MODULE_BODY && identity !== undefined
			? { ...record, identity }
			: record,
	);
}
