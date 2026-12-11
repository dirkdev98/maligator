import type { ESTree } from "meriyah";
import { staticMemberKey } from "./builtin-module-loads.ts";
import { ESTREE_STOP, traverseEstree } from "./estree-traversal.ts";
import { CRYPTO_GLOBALS } from "./host-modules.ts";
import type { SemanticFile, SemanticProgram } from "./semantic-analysis.ts";

/**
 * The exports a source reads from a host module. Each maps to the strings its reads pass
 * as the first argument of a call, or to null when a read does anything else with it.
 */
export type HostExportReads = ReadonlyMap<string, ReadonlySet<string> | null>;

/** A null module requires its complete object. */
type Uses = Map<string, ReadonlySet<string> | null> | null;

function addRead(
	uses: Map<string, ReadonlySet<string> | null>,
	name: string,
	calls: ReadonlySet<string> | null,
): void {
	const current = uses.get(name);
	if (current === null) return;
	if (calls === null) uses.set(name, null);
	else uses.set(name, new Set([...(current ?? []), ...calls]));
}

/** The string literal a call of `value` passes first, or null for any other read. */
function callLiteral(
	value: ESTree.Node,
	parents: ReadonlyMap<ESTree.Node, ESTree.Node>,
): ReadonlySet<string> | null {
	const call = parents.get(value);
	if (
		(call?.type !== "CallExpression" && call?.type !== "NewExpression") ||
		call.callee !== value
	)
		return null;
	const [argument] = call.arguments;
	return argument?.type === "Literal" && typeof argument.value === "string"
		? new Set([argument.value])
		: null;
}

/** The literals the reads of a local binding call it with, or null for any other read. */
function localCalls(
	file: SemanticFile,
	declaration: ESTree.Node,
	parents: ReadonlyMap<ESTree.Node, ESTree.Node>,
): ReadonlySet<string> | null {
	const binding =
		declaration.type === "Identifier" ? file.nodeToBinding.get(declaration) : undefined;
	if (!binding) return null;
	const literals = new Set<string>();
	for (const usage of binding.usageNodes) {
		if (usage === declaration) continue;
		const calls = callLiteral(usage, parents);
		if (calls === null) return null;
		for (const literal of calls) literals.add(literal);
	}
	return literals;
}

export interface HostExportSelection {
	readonly id: string;
	readonly names: ReadonlyArray<string>;
}

function readMember(
	value: ESTree.Node,
	parents: ReadonlyMap<ESTree.Node, ESTree.Node>,
): string | undefined {
	const member = parents.get(value);
	if (member?.type !== "MemberExpression" || member.object !== value) return undefined;
	let target: ESTree.Node = member;
	for (let parent = parents.get(target); parent; parent = parents.get(target)) {
		switch (parent.type) {
			case "AssignmentExpression":
			case "AssignmentPattern":
			case "ForOfStatement":
			case "ForInStatement":
				if (parent.left === target) return undefined;
				break;
			case "UpdateExpression":
				return undefined;
			case "UnaryExpression":
				if (parent.operator === "delete") return undefined;
				break;
			case "Property":
			case "ObjectPattern":
			case "ArrayPattern":
			case "RestElement":
				target = parent;
				continue;
		}
		break;
	}
	return staticMemberKey(member);
}

/** Whether the source can observe the Crypto object beyond its two random methods. */
export function cryptoGlobalUses(
	program: SemanticProgram,
): "none" | "random" | "complete" {
	let random = false;
	for (const file of program.files) {
		const parents = new Map<ESTree.Node, ESTree.Node>();
		const reads: Array<ESTree.Node> = [];
		const result = traverseEstree(file.ast, (node, { parent }) => {
			if (parent) parents.set(node, parent);
			// A sloppy receiver can expose the global object through a bare function call.
			if (
				node.type === "WithStatement" ||
				(node.type === "ThisExpression" &&
					!(file.nodeToScope.get(node)?.strict ?? file.strict))
			)
				return ESTREE_STOP;
			if (node.type !== "Identifier" || !file.nodeToBinding.get(node)?.undeclared) return;
			if (node.name === "globalThis" || node.name === "global") {
				const name =
					parent?.type === "MemberExpression" && parent.object === node
						? staticMemberKey(parent)
						: undefined;
				if (name === undefined || name === "globalThis" || name === "global")
					return ESTREE_STOP;
				if (CRYPTO_GLOBALS.includes(name)) {
					if (name === "crypto") reads.push(parent!);
					else return ESTREE_STOP;
				}
			} else if (CRYPTO_GLOBALS.includes(node.name)) {
				if (node.name === "crypto") reads.push(node);
				else return ESTREE_STOP;
			}
		});
		if (result === ESTREE_STOP) return "complete";
		for (const read of reads) {
			const name = readMember(read, parents);
			if (name !== "randomUUID" && name !== "getRandomValues") return "complete";
			random = true;
		}
	}
	return random ? "random" : "none";
}

function bindingReads(
	file: SemanticFile,
	declaration: ESTree.Identifier,
	parents: ReadonlyMap<ESTree.Node, ESTree.Node>,
): Uses {
	const binding = file.nodeToBinding.get(declaration);
	if (!binding) return null;
	const names = new Map<string, ReadonlySet<string> | null>();
	for (const usage of binding.usageNodes) {
		if (usage === declaration) continue;
		const read = readMember(usage, parents);
		if (read !== undefined)
			addRead(names, read, callLiteral(parents.get(usage)!, parents));
		else {
			const tested = testedMember(usage, parents);
			if (tested === undefined) return null;
			addRead(names, tested, new Set());
		}
	}
	return names;
}

/** `"name" in value` observes one export, so feature tests stay static projections. */
function testedMember(
	value: ESTree.Node,
	parents: ReadonlyMap<ESTree.Node, ESTree.Node>,
): string | undefined {
	const test = parents.get(value);
	return test?.type === "BinaryExpression" &&
		test.operator === "in" &&
		test.right === value &&
		test.left.type === "Literal" &&
		typeof test.left.value === "string"
		? test.left.value
		: undefined;
}

function requiredUses(
	file: SemanticFile,
	call: ESTree.CallExpression,
	parents: ReadonlyMap<ESTree.Node, ESTree.Node>,
): Uses {
	const parent = parents.get(call);
	if (parent?.type === "VariableDeclarator" && parent.init === call) {
		if (parent.id.type === "Identifier") return bindingReads(file, parent.id, parents);
		if (parent.id.type !== "ObjectPattern") return null;
		const names = new Map<string, ReadonlySet<string> | null>();
		for (const property of parent.id.properties) {
			if (property.type !== "Property") return null;
			const calls = localCalls(file, property.value, parents);
			if (property.key.type === "Identifier" && !property.computed)
				addRead(names, property.key.name, calls);
			else if (property.key.type === "Literal" && typeof property.key.value === "string")
				addRead(names, property.key.value, calls);
			else return null;
		}
		return names;
	}
	const name = readMember(call, parents);
	return name === undefined
		? null
		: new Map([[name, callLiteral(parents.get(call)!, parents)]]);
}

/** Static projections of a host module in source. An opaque use requires its complete object. */
export function hostExportUses(
	program: SemanticProgram,
	modules: ReadonlySet<string>,
): ReadonlyMap<string, HostExportReads | null> {
	const uses = new Map<string, Uses>();
	const graph = program.graph;
	if (!graph) return uses;
	const observe = (id: string, names: Uses) => {
		let current = uses.get(id);
		if (current === null) return;
		if (names === null) {
			uses.set(id, null);
			return;
		}
		if (current === undefined) uses.set(id, (current = new Map()));
		for (const [name, calls] of names) addRead(current, name, calls);
	};
	for (const file of program.files) {
		const dependencies = (graph.modules.get(file.path)?.dependencies ?? []).filter(
			({ resolvedPath }) => resolvedPath !== null && modules.has(resolvedPath),
		);
		if (dependencies.length === 0) continue;
		const parents = new Map<ESTree.Node, ESTree.Node>();
		const calls: Array<ESTree.CallExpression> = [];
		const imports: Array<ESTree.ImportDeclaration> = [];
		let dynamicScope = false;
		traverseEstree(file.ast, (node, { parent }) => {
			if (parent) parents.set(node, parent);
			if (node.type === "WithStatement") dynamicScope = true;
			if (node.type === "ImportDeclaration") imports.push(node);
			if (
				node.type === "CallExpression" &&
				node.callee.type === "Identifier" &&
				node.callee.name === "require" &&
				node.arguments.length === 1 &&
				file.nodeToBinding.get(node.callee)?.declarationNode === file.ast
			)
				calls.push(node);
		});
		for (const { kind, resolvedPath, specifier } of dependencies) {
			if (dynamicScope || specifier === null) {
				observe(resolvedPath!, null);
				continue;
			}
			if (kind === "require") {
				const matches = calls.filter(
					({ arguments: [argument] }) =>
						argument?.type === "Literal" && argument.value === specifier,
				);
				if (matches.length === 0) observe(resolvedPath!, null);
				for (const call of matches)
					observe(resolvedPath!, requiredUses(file, call, parents));
			} else if (kind === "import") {
				const matches = imports.filter(({ source }) => source.value === specifier);
				if (matches.length === 0) observe(resolvedPath!, null);
				for (const declaration of matches) {
					if (declaration.specifiers.length === 0) observe(resolvedPath!, null);
					for (const entry of declaration.specifiers) {
						const name =
							entry.type === "ImportSpecifier"
								? entry.imported.type === "Identifier"
									? entry.imported.name
									: String(entry.imported.value)
								: undefined;
						observe(
							resolvedPath!,
							name === undefined || name === "default"
								? bindingReads(file, entry.local, parents)
								: new Map([[name, localCalls(file, entry.local, parents)]]),
						);
					}
				}
			} else observe(resolvedPath!, null);
		}
	}
	return uses;
}
