import type { ESTree } from "meriyah";
import { forEachEstreeChild } from "./estree-traversal.ts";
import type {
	Binding,
	Scope,
	SemanticFile,
	SemanticProgram,
} from "./semantic-analysis.ts";

type SourceFunction =
	| ESTree.FunctionDeclaration
	| ESTree.FunctionExpression
	| ESTree.ArrowFunctionExpression;

interface SourceSnapshot {
	readonly contents: string;
	readonly moduleKey: string;
	readonly portability: "portable" | "checkout";
	readonly goal: "script" | "module";
	readonly commonjs: boolean;
}

export type SourceFunctionOrigin =
	| {
			readonly status: "unknown";
			readonly reason: string;
	  }
	| {
			readonly status: "captured";
			readonly source: SourceSnapshot;
			readonly portability: "portable" | "checkout";
			readonly declaration: string;
			readonly start: number;
			readonly end: number;
			readonly strict: boolean;
			readonly kind: SourceFunction["type"] | "Program";
			readonly async: boolean;
			readonly generator: boolean;
			readonly bindings: ReadonlyArray<string>;
			readonly classSource?: string;
	  };

export interface SourceFunctionOriginOptions {
	/** Unique resolved-module keys from the build owner; physical paths are the fallback. */
	readonly moduleKeys?: ReadonlyMap<string, string>;
	/** Capture declaration and storage correspondence while the frontend still owns the bindings. */
	readonly recordReferences?: (references: SourceRecordReferences) => void;
	readonly profile?: boolean;
}

export type SourceRecordOrigin =
	| {
			readonly status: "known";
			readonly key: string;
			/** The key this declaration had while no sibling shared its role. */
			readonly ambiguousKey?: string;
			readonly contents: string;
			readonly start: number;
			readonly end: number;
			/**
			 * Spans of the fields of a method's class, by their unique static or instance
			 * key. A constructor inlines field initializers outside its own span.
			 */
			readonly fields?: ReadonlyMap<string, readonly [start: number, end: number]>;
	  }
	| {
			readonly status: "unknown";
			readonly reason: string;
			readonly key?: string;
	  };

export interface SourceRecordReferences {
	readonly functions: ReadonlyMap<number, SourceRecordOrigin>;
	readonly globals: ReadonlyMap<number, string>;
	readonly captured: ReadonlyMap<number, ReadonlyMap<number, string>>;
	readonly captureScopes: ReadonlyMap<number, string>;
	readonly commonJSModules: ReadonlyMap<number, string>;
	readonly calls: ReadonlyMap<number, string>;
}

export interface SourceFunctionOrigins {
	get(file: SemanticFile, node: ESTree.Node): SourceFunctionOrigin | undefined;
	call(file: SemanticFile, node: ESTree.Node): number | undefined;
	callSites(): ReadonlyArray<SourceCallSite>;
	recordOrigin(
		file: SemanticFile,
		node: ESTree.Node,
		variant?: string,
	): SourceRecordOrigin;
	bindingKey(binding: Binding): string | undefined;
	classKey(node: ESTree.Node): string | undefined;
	moduleKey(path: string): string | undefined;
	callKey(file: SemanticFile, node: ESTree.Node): string | undefined;
	recordCalls(): ReadonlyMap<number, string>;
}

export interface SourceCallSite {
	readonly owner: SourceFunctionOrigin | undefined;
	readonly kind: "call" | "construct" | "super" | "tagged-template";
	readonly start: number | undefined;
	readonly end: number | undefined;
	readonly file: string;
	readonly line: number;
	readonly column: number;
	readonly lowered: boolean;
}

/**
 * A function or class named by its syntactic position inside its container: the
 * nearest enclosing function or class, or the module. Siblings that share a role
 * are told apart by their source order, so every name is unique within its module.
 */
interface NameNode {
	readonly role: Role;
	readonly recordRole?: Role;
	readonly container: NameNode | undefined;
	/** The declaration's own source span, which tells record siblings apart by text. */
	readonly span?: readonly [start: number, end: number];
	path?: ReadonlyArray<Role>;
	recordPath?: ReadonlyArray<Role>;
	/** The text-free path that siblings sharing this declaration's role made ambiguous. */
	recordAmbiguousPath?: ReadonlyArray<Role>;
	recordFailure?: string;
}

type Role = ReadonlyArray<unknown>;

interface FunctionDraft {
	readonly source: SourceSnapshot;
	readonly name: NameNode;
	readonly parent: FunctionDraft | undefined;
	readonly node: SourceFunction | ESTree.Program;
	readonly start: number | undefined;
	readonly end: number | undefined;
	readonly strict: boolean;
	dynamic: boolean;
	recordDynamic?: boolean;
	readonly references: Set<Binding>;
	readonly async: boolean;
	readonly generator: boolean;
	readonly classSource?: string;
	readonly classContext?: ClassContext;
	origin?: SourceFunctionOrigin;
}

interface ClassContext {
	readonly name: NameNode;
	readonly source: string | undefined;
	/** Field spans by key; a key two fields share maps to `null`. */
	readonly fields: Map<string, readonly [start: number, end: number] | null>;
}

function isFunction(node: ESTree.Node): node is SourceFunction {
	return (
		node.type === "FunctionDeclaration" ||
		node.type === "FunctionExpression" ||
		node.type === "ArrowFunctionExpression"
	);
}

/** `a.b.c`, `this.x` or `a["b"]`: an access path that names the same place in every edit. */
function accessPath(node: ESTree.Node): string | undefined {
	switch (node.type) {
		case "Identifier":
			return node.name;
		case "ThisExpression":
			return "this";
		case "Super":
			return "super";
		case "MemberExpression": {
			const object = accessPath(node.object);
			if (object === undefined) return undefined;
			const property = propertyName(node.property, node.computed);
			return property === undefined ? undefined : `${object}.${property}`;
		}
		default:
			return undefined;
	}
}

function propertyName(key: ESTree.Node | null, computed: boolean): string | undefined {
	if (key === null) return undefined;
	if (!computed && key.type === "Identifier") return key.name;
	if (!computed && key.type === "PrivateIdentifier") return `#${key.name}`;
	if (
		key.type === "Literal" &&
		(typeof key.value === "string" || typeof key.value === "number")
	)
		return JSON.stringify(String(key.value));
	return undefined;
}

function recordAccessPath(node: ESTree.Node): Role | undefined {
	switch (node.type) {
		case "Identifier":
			return ["identifier", node.name];
		case "ThisExpression":
		case "Super":
			return [node.type];
		case "MemberExpression": {
			const base = recordAccessPath(node.object);
			const key = recordPropertyName(node.property, node.computed);
			return base === undefined || key === undefined ? undefined : ["member", base, key];
		}
		case "CallExpression":
		case "NewExpression": {
			const callee = recordAccessPath(node.callee);
			return callee === undefined ? undefined : [node.type, callee];
		}
		case "ChainExpression":
			return recordAccessPath(node.expression);
		default:
			return undefined;
	}
}

function recordPropertyName(
	key: ESTree.Node | null,
	computed: boolean,
): Role | undefined {
	if (key === null) return undefined;
	if (!computed && key.type === "PrivateIdentifier") return ["private", key.name];
	if (!computed && key.type === "Identifier") return ["public", key.name];
	if (
		key.type === "Literal" &&
		(typeof key.value === "string" || typeof key.value === "number")
	)
		return ["public", String(key.value)];
	if (!computed) return undefined;
	const path = recordAccessPath(key);
	return path === undefined ? undefined : ["computed", path];
}

/**
 * Where the expression at `stack[index]` sits, described by its syntactic
 * position: the binding, assignment target, property, element or call argument
 * it initializes. Object literal and array positions include their own position.
 */
function positionRole(
	stack: ReadonlyArray<ESTree.Node>,
	index: number,
	record = false,
): Role | undefined {
	const node = stack[index]!;
	const parent = stack[index - 1];
	switch (parent?.type) {
		case "VariableDeclarator":
			return parent.init === node && parent.id.type === "Identifier"
				? ["binding", parent.id.name]
				: undefined;
		case "AssignmentExpression":
			return parent.right === node && parent.operator === "="
				? [
						"assignment",
						(record ? recordAccessPath(parent.left) : accessPath(parent.left)) ?? null,
					]
				: undefined;
		case "Property":
			return parent.value === node
				? [
						"property",
						parent.method ? "method" : parent.kind,
						(record
							? recordPropertyName(parent.key, parent.computed)
							: propertyName(parent.key, parent.computed)) ?? null,
						positionRole(stack, index - 2, record) ?? null,
					]
				: undefined;
		case "ArrayExpression":
			return [
				"element",
				parent.elements.indexOf(node as ESTree.Expression),
				positionRole(stack, index - 1, record) ?? null,
			];
		case "CallExpression":
		case "NewExpression": {
			const argument = parent.arguments.indexOf(node as ESTree.Expression);
			return argument < 0
				? record && parent.callee === node
					? ["invoked", parent.type, positionRole(stack, index - 1, record) ?? null]
					: undefined
				: [
						"argument",
						parent.type === "NewExpression" ? "new" : "call",
						(record ? recordAccessPath(parent.callee) : accessPath(parent.callee)) ??
							null,
						argument,
						...(record ? [positionRole(stack, index - 1, record) ?? null] : []),
					];
		}
		case "MemberExpression":
			return record && parent.object === node
				? [
						"receiver",
						recordPropertyName(parent.property, parent.computed) ?? null,
						positionRole(stack, index - 1, record) ?? null,
					]
				: undefined;
		case "ConditionalExpression":
			return record && node !== parent.test
				? [
						"conditional",
						node === parent.consequent ? "consequent" : "alternate",
						positionRole(stack, index - 1, record) ?? null,
					]
				: undefined;
		case "LogicalExpression":
			return record
				? [
						"logical",
						parent.operator,
						node === parent.left ? "left" : "right",
						positionRole(stack, index - 1, record) ?? null,
					]
				: undefined;
		case "ReturnStatement":
			return ["return"];
		case "ArrowFunctionExpression":
			return parent.body === node ? ["return"] : undefined;
		default:
			return undefined;
	}
}

/** The role of the function or class at the top of `stack` within its container. */
function nameRole(stack: ReadonlyArray<ESTree.Node>, record = false): Role {
	const index = stack.length - 1;
	const node = stack[index]!;
	const parent = stack[index - 1];
	if (node.type === "FunctionDeclaration" && node.id !== null)
		return ["declaration", node.id.name];
	if (node.type === "ClassDeclaration" && node.id !== null)
		return ["class", node.id.name];
	if (parent?.type === "MethodDefinition" && parent.value === node) {
		const key = parent.key;
		if (record)
			return [
				"method",
				parent.static ? "static" : "instance",
				parent.kind,
				"key",
				recordPropertyName(key, parent.computed) ?? null,
			];
		return key !== null &&
			!parent.computed &&
			(key.type === "Identifier" || key.type === "PrivateIdentifier")
			? ["method", parent.static ? "static" : "instance", parent.kind, key.type, key.name]
			: [
					"method",
					parent.static ? "static" : "instance",
					parent.kind,
					"key",
					propertyName(key, parent.computed) ?? null,
				];
	}
	if (parent?.type === "PropertyDefinition" && parent.value === node)
		return [
			"field",
			parent.static ? "static" : "instance",
			(record
				? recordPropertyName(parent.key, parent.computed)
				: propertyName(parent.key, parent.computed)) ?? null,
		];
	if (parent?.type === "VariableDeclarator" && parent.id.type === "Identifier")
		return ["binding", parent.id.name];
	if (parent?.type === "ExportDefaultDeclaration") return ["default-export"];
	if (node.type === "FunctionExpression" && node.id !== null)
		return ["expression", node.id.name];
	if (node.type === "ClassExpression" && node.id !== null)
		return ["class-expression", node.id.name];
	return positionRole(stack, index, record) ?? ["anonymous"];
}

/**
 * Resolve a module's names in pre-order, so containers resolve before their
 * members. The first sibling with a role keeps it; later ones append their
 * ordinal among the siblings that share it.
 */
function resolveNames(names: ReadonlyArray<NameNode>): void {
	const seen = new Map<NameNode | undefined, Map<string, number>>();
	for (const name of names) {
		let roles = seen.get(name.container);
		if (roles === undefined)
			seen.set(name.container, (roles = new Map<string, number>()));
		const text = JSON.stringify(name.role);
		const ordinal = roles.get(text) ?? 0;
		roles.set(text, ordinal + 1);
		name.path = [
			...(name.container?.path ?? []),
			ordinal === 0 ? name.role : [...name.role, ["ordinal", ordinal]],
		];
	}
}

/**
 * Names a declaration by its text without host modules: this frontend is part of the
 * baked eval compiler, which loads with no host installers. Two texts that collide
 * share one copy group, where their order still tells them apart, so 53 bits suffice.
 */
function textDigest(text: string): string {
	let low = 0xdeadbeef;
	let high = 0x41c6ce57;
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		low = Math.imul(low ^ code, 0x9e3779b1);
		high = Math.imul(high ^ code, 0x5f356495);
	}
	low =
		Math.imul(low ^ (low >>> 16), 0x85ebca6b) ^
		Math.imul(high ^ (high >>> 13), 0xc2b2ae35);
	high =
		Math.imul(high ^ (high >>> 16), 0x85ebca6b) ^
		Math.imul(low ^ (low >>> 13), 0xc2b2ae35);
	return (0x1_0000_0000 * (high & 0x1f_ffff) + (low >>> 0)).toString(36);
}

/**
 * Record names must keep naming the same declaration after unrelated edits; an
 * ordinal among siblings would shift onto another function when one is inserted.
 * A role that is named and unique among its siblings is the whole name, which
 * survives edits of the function's own body. An unnamed role, or one its siblings
 * share, adds a digest of the declaration's own text: edits elsewhere never move
 * it, while editing that text renames the function and its nested declarations.
 * Only identical copies, with the same role and text, add their order among
 * themselves. That ordinal moves when an edit adds, removes or reorders a copy in
 * the same container and then pairs a record with another copy of the same text;
 * any reference in which the copies differ is part of the record and its revision.
 */
function resolveRecordNames(names: ReadonlyArray<NameNode>, contents: string): void {
	const count = (
		counts: Map<NameNode | undefined, Map<string, number>>,
		name: NameNode,
		key: string,
	): void => {
		let siblings = counts.get(name.container);
		if (siblings === undefined)
			counts.set(name.container, (siblings = new Map<string, number>()));
		siblings.set(key, (siblings.get(key) ?? 0) + 1);
	};
	const repeated = (
		counts: Map<NameNode | undefined, Map<string, number>>,
		name: NameNode,
		key: string,
	): boolean => counts.get(name.container)!.get(key)! > 1;
	// Roles and elements compare by their JSON text, written once per name.
	const roleKeys = names.map((name) => JSON.stringify(name.recordRole!));
	const roles = new Map<NameNode | undefined, Map<string, number>>();
	names.forEach((name, index) => count(roles, name, roleKeys[index]!));
	const elements = new Array<Role | undefined>(names.length);
	const elementKeys = new Array<string | undefined>(names.length);
	const texts = new Map<NameNode | undefined, Map<string, number>>();
	names.forEach((name, index) => {
		const role = name.recordRole!;
		let element: Role | undefined = role;
		let elementKey: string | undefined = roleKeys[index];
		if (repeated(roles, name, roleKeys[index]!) || !recordRoleIsNamed(role)) {
			element =
				name.span === undefined
					? undefined
					: [...role, ["text", textDigest(contents.slice(name.span[0], name.span[1]))]];
			elementKey = element === undefined ? undefined : JSON.stringify(element);
		}
		elements[index] = element;
		elementKeys[index] = elementKey;
		if (elementKey !== undefined) count(texts, name, elementKey);
	});
	const copies = new Map<NameNode | undefined, Map<string, number>>();
	// Pre-order: every container has its path and failure before its members.
	names.forEach((name, index) => {
		const role = name.recordRole!;
		let element = elements[index];
		const elementKey = elementKeys[index];
		if (
			element !== undefined &&
			elementKey !== undefined &&
			repeated(texts, name, elementKey)
		) {
			let seen = copies.get(name.container);
			if (seen === undefined)
				copies.set(name.container, (seen = new Map<string, number>()));
			const ordinal = seen.get(elementKey) ?? 0;
			seen.set(elementKey, ordinal + 1);
			element = [...element, ["copy", ordinal]];
		}
		const containerPath = name.container?.recordPath ?? [];
		name.recordPath = [...containerPath, element ?? role];
		if (repeated(roles, name, roleKeys[index]!))
			name.recordAmbiguousPath = [...containerPath, role];
		const failure =
			name.container?.recordFailure ??
			(element === undefined ? "missing-source-span" : undefined);
		if (failure !== undefined) name.recordFailure = failure;
	});
}

function uniqueFields(
	fields: ReadonlyMap<string, readonly [start: number, end: number] | null>,
): ReadonlyMap<string, readonly [start: number, end: number]> {
	const unique = new Map<string, readonly [start: number, end: number]>();
	for (const [key, span] of fields) if (span !== null) unique.set(key, span);
	return unique;
}

function recordRoleIsNamed(role: Role): boolean {
	switch (role[0]) {
		case "anonymous":
			return false;
		case "assignment":
			return role[1] !== null;
		case "receiver":
			return role[1] !== null;
		case "field":
		case "property":
		case "argument":
			return role[2] !== null;
		case "method":
			return role[4] !== null;
		default:
			return true;
	}
}

/**
 * Names a block, loop, catch or switch scope inside its function the way record
 * names tell siblings apart: by its own text, then by its order among identical
 * copies. An offset would shift onto another scope when an edit inserts code above.
 */
function recordBlockScopeElements(
	scopes: ReadonlyArray<Scope>,
	contents: string,
	offsets: ReadonlyArray<number>,
	owners: ReadonlyMap<ESTree.Node, FunctionDraft | undefined>,
): ReadonlyMap<Scope, Role> {
	const groups = new Map<
		FunctionDraft | undefined,
		Map<string, { element: Role; scopes: Array<{ scope: Scope; start: number }> }>
	>();
	for (const scope of scopes) {
		const node = scope.node;
		const owner = owners.get(node);
		if (
			node.type === "Program" ||
			node.type === "ClassDeclaration" ||
			node.type === "ClassExpression" ||
			node === owner?.node ||
			node === owner?.node.body
		)
			continue;
		const start = sourceOffset(offsets, node.loc?.start);
		const end = sourceOffset(offsets, node.loc?.end);
		if (start === undefined || end === undefined) continue;
		const element: Role = [node.type, ["text", textDigest(contents.slice(start, end))]];
		const key = JSON.stringify(element);
		let byText = groups.get(owner);
		if (byText === undefined)
			groups.set(
				owner,
				(byText = new Map<
					string,
					{ element: Role; scopes: Array<{ scope: Scope; start: number }> }
				>()),
			);
		let entry = byText.get(key);
		if (entry === undefined) byText.set(key, (entry = { element, scopes: [] }));
		entry.scopes.push({ scope, start });
	}
	const elements = new Map<Scope, Role>();
	for (const byText of groups.values())
		for (const { element, scopes: group } of byText.values()) {
			group.sort((left, right) => left.start - right.start);
			group.forEach(({ scope }, ordinal) =>
				elements.set(
					scope,
					group.length === 1 ? element : [...element, ["copy", ordinal]],
				),
			);
		}
	return elements;
}

export function sourceLineOffsets(contents: string): ReadonlyArray<number> {
	const offsets = [0];
	for (let index = 0; index < contents.length; index++) {
		const code = contents.charCodeAt(index);
		if (code === 13 && contents.charCodeAt(index + 1) === 10) index++;
		if (code === 10 || code === 13 || code === 0x2028 || code === 0x2029) {
			offsets.push(index + 1);
		}
	}
	return offsets;
}

function sourceOffset(
	offsets: ReadonlyArray<number>,
	position: { line: number; column: number } | undefined,
): number | undefined {
	if (position === undefined) return undefined;
	const line = offsets[position.line - 1];
	return line === undefined ? undefined : line + position.column;
}

function isOwnedBy(owner: FunctionDraft | undefined, fn: FunctionDraft): boolean {
	for (let current = owner; current !== undefined; current = current.parent) {
		if (current === fn) return true;
	}
	return false;
}

/** Capture before lowering mutates bindings; only compact immutable records escape into Core. */
export function collectSourceFunctionOrigins(
	semantic: SemanticProgram,
	options: SourceFunctionOriginOptions,
): SourceFunctionOrigins {
	const drafts = new Map<SemanticFile, Map<ESTree.Node, FunctionDraft>>();
	const recordReferences = options.recordReferences !== undefined;
	const profile = options.profile !== false;
	const recordModules = new Map<string, string>();
	const ambiguousModules = new Set<string>();
	const recordLineOffsets = new Map<SemanticFile, ReadonlyArray<number>>();
	const recordClasses = new Map<
		ESTree.Node,
		{
			source: SourceSnapshot;
			name: NameNode;
			parent: FunctionDraft | undefined;
			start: number | undefined;
			end: number | undefined;
			recordDynamic: boolean;
		}
	>();
	const recordBindings = new Map<Binding, string>();
	const bindingsByKey = new Map<string, Binding | null>();
	const bindingRecords = new Map<
		Binding,
		{
			file: SemanticFile;
			owner: FunctionDraft | undefined;
			key: string | undefined;
			portability: "portable" | "checkout";
		}
	>();
	const scopes: Array<{
		file: SemanticFile;
		source: SourceSnapshot;
		offsets: ReadonlyArray<number>;
		owners: Map<ESTree.Node, FunctionDraft | undefined>;
		classes: Map<ESTree.Node, ClassContext | undefined>;
	}> = [];
	const moduleKeys = new Set<string>();
	const calls: Array<{
		file: SemanticFile;
		node: ESTree.Node;
		owner: FunctionDraft | undefined;
		kind: SourceCallSite["kind"];
		start: number | undefined;
		end: number | undefined;
		lowered: boolean;
	}> = [];
	const callIds = new Map<ESTree.Node, number>();

	for (const file of semantic.files) {
		const supplied = options.moduleKeys?.get(file.path);
		const moduleKey = supplied ?? file.path;
		if (moduleKey.length === 0 || moduleKeys.has(moduleKey)) {
			if (profile)
				throw new Error("Source origins require unique nonempty resolved-module keys");
			ambiguousModules.add(moduleKey);
		}
		moduleKeys.add(moduleKey);
		if (recordReferences) recordModules.set(file.path, moduleKey);
		const source: SourceSnapshot = Object.freeze({
			contents: file.contents,
			moduleKey,
			portability: supplied === undefined ? "checkout" : "portable",
			goal: file.type,
			commonjs: file.commonjs === true,
		});
		const offsets = sourceLineOffsets(source.contents);
		if (recordReferences) recordLineOffsets.set(file, offsets);
		const functions = new Map<ESTree.Node, FunctionDraft>();
		const owners = new Map<ESTree.Node, FunctionDraft | undefined>();
		const classes = new Map<ESTree.Node, ClassContext | undefined>();
		const scopeNodes = new Set(file.scopes.map((scope) => scope.node));
		drafts.set(file, functions);
		scopes.push({ file, source, offsets, owners, classes });
		const names: Array<NameNode> = [];
		const stack: Array<ESTree.Node> = [];
		// The module body owns the sites outside every function, also of a CommonJS
		// module, whose wrapper function exists only after lowering.
		const moduleBody: FunctionDraft = {
			source,
			name: {
				role: ["module"],
				container: undefined,
				path: [["module"]],
				recordPath: [["module"]],
			},
			parent: undefined,
			node: file.ast,
			start: 0,
			end: source.contents.length,
			strict: file.strict,
			dynamic: file.evalDirect === true || file.hasDirectEval.has(file.ast),
			references: new Set(),
			async: false,
			generator: false,
		};
		functions.set(file.ast, moduleBody);
		const reference = (node: ESTree.Node, owner: FunctionDraft | undefined): void => {
			if (file.withDynamicNodes.has(node)) {
				if (owner === undefined) moduleBody.dynamic = true;
				for (let fn = owner; fn !== undefined; fn = fn.parent) fn.dynamic = true;
			}
			if (!profile) return;
			const binding = file.nodeToBinding.get(node);
			if (binding !== undefined) {
				moduleBody.references.add(binding);
				for (let fn = owner; fn !== undefined; fn = fn.parent) fn.references.add(binding);
			}
		};
		const visit = (
			node: ESTree.Node,
			owner: FunctionDraft | undefined,
			container: NameNode | undefined,
			classContext: ClassContext | undefined,
		): void => {
			// Leaves are most of the tree and name no function, scope or call site, so
			// they only mark dynamic scopes and binding references.
			switch (node.type) {
				case "Identifier":
				case "Literal":
				case "ThisExpression":
				case "TemplateElement":
				case "PrivateIdentifier":
				case "Super":
					reference(node, owner);
					return;
			}
			stack.push(node);
			if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
				const start = sourceOffset(offsets, node.loc?.start);
				const end = sourceOffset(offsets, node.loc?.end);
				container = {
					role: nameRole(stack),
					recordRole: recordReferences ? nameRole(stack, true) : undefined,
					container,
					...(start === undefined || end === undefined ? {} : { span: [start, end] }),
				};
				names.push(container);
				if (recordReferences)
					recordClasses.set(node, {
						source,
						name: container,
						parent: owner,
						start,
						end,
						recordDynamic: stack.some((ancestor) => ancestor.type === "WithStatement"),
					});
				classContext = {
					name: container,
					source:
						start === undefined || end === undefined
							? undefined
							: source.contents.slice(start, end),
					fields: new Map(),
				};
			}
			if (isFunction(node)) {
				const start = sourceOffset(offsets, node.loc?.start);
				const end = sourceOffset(offsets, node.loc?.end);
				container = {
					role: nameRole(stack),
					recordRole: recordReferences ? nameRole(stack, true) : undefined,
					container,
					...(start === undefined || end === undefined ? {} : { span: [start, end] }),
				};
				names.push(container);
				owner = {
					source,
					name: container,
					parent: owner,
					node,
					start,
					end,
					strict:
						(node.body === null || node.body === undefined
							? undefined
							: file.nodeToScope.get(node.body)?.strict) ?? file.strict,
					dynamic: file.evalDirect === true || file.hasDirectEval.has(node),
					recordDynamic:
						recordReferences &&
						stack.some((ancestor) => ancestor.type === "WithStatement"),
					references: new Set(),
					async: node.async === true,
					generator: node.type !== "ArrowFunctionExpression" && node.generator === true,
					classSource: classContext?.source,
					...(stack.at(-2)?.type === "MethodDefinition" ? { classContext } : {}),
				};
				functions.set(node, owner);
			}
			if (
				recordReferences &&
				node.type === "PropertyDefinition" &&
				classContext !== undefined &&
				stack.at(-2)?.type === "ClassBody"
			) {
				const name = recordPropertyName(node.key, node.computed);
				const start = sourceOffset(offsets, node.loc?.start);
				const end = sourceOffset(offsets, node.loc?.end);
				if (name !== undefined && start !== undefined && end !== undefined) {
					const key = JSON.stringify([node.static ? "static" : "instance", name]);
					classContext.fields.set(
						key,
						classContext.fields.has(key) ? null : [start, end],
					);
				}
			}
			if (scopeNodes.has(node)) {
				owners.set(node, owner);
				classes.set(node, classContext);
			}
			// Without a profile, only tagged templates' cache slots name their call site.
			if (
				node.type === "TaggedTemplateExpression" ||
				(profile && (node.type === "CallExpression" || node.type === "NewExpression"))
			) {
				callIds.set(node, calls.length);
				const start = sourceOffset(offsets, node.loc?.start);
				const end = sourceOffset(offsets, node.loc?.end);
				calls.push({
					file,
					node,
					owner,
					kind:
						node.type === "NewExpression"
							? "construct"
							: node.type === "TaggedTemplateExpression"
								? "tagged-template"
								: (node.callee as ESTree.Node).type === "Super"
									? "super"
									: "call",
					start:
						start === undefined || owner?.start === undefined
							? undefined
							: start - owner.start,
					end:
						end === undefined || owner?.start === undefined
							? undefined
							: end - owner.start,
					lowered: false,
				});
			}
			reference(node, owner);
			if (recordReferences && node.type === "WithStatement")
				(owner ?? moduleBody).recordDynamic = true;
			forEachEstreeChild(node, (child) => visit(child, owner, container, classContext));
			stack.pop();
		};
		visit(file.ast, undefined, undefined, undefined);
		if (profile) resolveNames(names);
		if (recordReferences) resolveRecordNames(names, source.contents);
	}

	for (const { file, source, offsets, owners, classes } of scopes) {
		const blockElements = recordReferences
			? recordBlockScopeElements(file.scopes, source.contents, offsets, owners)
			: undefined;
		for (const scope of file.scopes) {
			const owner = owners.get(scope.node);
			const classContext = classes.get(scope.node);
			const offset = sourceOffset(offsets, scope.node.loc?.start);
			const scopeRole =
				scope.node.type === "Program"
					? "module"
					: scope.node === owner?.node
						? "parameters"
						: scope.node === owner?.node.body
							? "body"
							: scope.node.type === "ClassDeclaration" && classContext !== undefined
								? [
										"class",
										JSON.stringify([source.moduleKey, ...(classContext.name.path ?? [])]),
									]
								: offset === undefined
									? undefined
									: [scope.node.type, offset - (owner?.start ?? 0)];
			const knownOwner = owners.has(scope.node) && scopeRole !== undefined;
			let dynamic = false;
			for (let parent: Scope | null = scope; parent !== null; parent = parent.parent) {
				if (parent.dynamic === true) dynamic = true;
			}
			// The JSON of a binding's key up to its scope, without the closing bracket; the
			// binding's own fields complete the same array text.
			let recordScopeKey: string | undefined;
			if (
				recordReferences &&
				!ambiguousModules.has(source.moduleKey) &&
				!dynamic &&
				knownOwner
			) {
				const container =
					scope.node.type === "ClassDeclaration" || scope.node.type === "ClassExpression"
						? classContext?.name
						: owner?.name;
				if (
					container === undefined ||
					(container.recordPath !== undefined && container.recordFailure === undefined)
				)
					recordScopeKey = JSON.stringify([
						source.moduleKey,
						container?.recordPath ?? [["module"]],
						typeof scopeRole === "string"
							? scopeRole
							: (blockElements!.get(scope) ?? scope.node.type),
					]).slice(0, -1);
			}
			for (const binding of scope.bindings) {
				if (recordScopeKey !== undefined && !binding.imported) {
					const key = `${recordScopeKey},${JSON.stringify([
						binding.name,
						binding.kind,
						binding.implicit ?? null,
						binding.immutableSelfReference === true,
					]).slice(1)}`;
					const previous = bindingsByKey.get(key);
					if (previous === undefined || previous === binding) {
						bindingsByKey.set(key, binding);
						recordBindings.set(binding, key);
					} else {
						bindingsByKey.set(key, null);
					}
				}
				if (profile)
					bindingRecords.set(binding, {
						file,
						owner,
						portability: source.portability,
						key:
							knownOwner && binding.imported !== true
								? JSON.stringify([
										source.moduleKey,
										source.portability,
										source.goal,
										source.commonjs,
										owner === undefined
											? null
											: JSON.stringify([source.moduleKey, ...owner.name.path!]),
										scopeRole,
										binding.name,
										binding.kind,
										binding.implicit ?? null,
										binding.undeclared === true,
										binding.immutableSelfReference === true,
										dynamic,
									])
								: undefined,
					});
			}
		}
	}

	const result: SourceFunctionOrigins = {
		call(file, node) {
			if (!profile) return undefined;
			const id = callIds.get(node);
			if (id === undefined || calls[id]!.file !== file) return undefined;
			calls[id]!.lowered = true;
			return id;
		},
		callSites() {
			if (!profile) return [];
			return Object.freeze(
				calls.map((call) =>
					Object.freeze({
						owner:
							call.owner === undefined
								? undefined
								: result.get(call.file, call.owner.node),
						kind: call.kind,
						start: call.start,
						end: call.end,
						file: call.file.path,
						line: call.node.loc?.start.line ?? 0,
						column: call.node.loc?.start.column ?? 0,
						lowered: call.lowered,
					}),
				),
			);
		},
		get(file, node) {
			if (!profile) return undefined;
			const draft = drafts.get(file)?.get(node);
			if (draft === undefined) return undefined;
			if (draft.origin !== undefined) return draft.origin;
			const missing = (reason: string): SourceFunctionOrigin => {
				const origin = Object.freeze({ status: "unknown" as const, reason });
				draft.origin = origin;
				return origin;
			};
			for (
				let parent: FunctionDraft | undefined = draft;
				parent !== undefined;
				parent = parent.parent
			) {
				if (parent.dynamic) return missing("dynamic-scope");
			}
			if (draft.start === undefined || draft.end === undefined)
				return missing("missing-source-span");
			const bindings: Array<string> = [];
			let portability = draft.source.portability;
			for (const binding of draft.references) {
				const record = bindingRecords.get(binding);
				// The module body's source covers every binding its module declares.
				if (
					draft.node === file.ast
						? record?.file === file
						: isOwnedBy(record?.owner, draft)
				)
					continue;
				if (record?.key === undefined) return missing("unmapped-binding-owner");
				if (record.portability === "checkout") portability = "checkout";
				bindings.push(record.key);
			}
			const origin: SourceFunctionOrigin = Object.freeze({
				status: "captured",
				source: draft.source,
				portability,
				declaration: JSON.stringify([draft.source.moduleKey, ...draft.name.path!]),
				start: draft.start,
				end: draft.end,
				strict: draft.strict,
				kind: draft.node.type,
				async: draft.async,
				generator: draft.generator,
				bindings: Object.freeze(bindings.sort()),
				...(draft.classSource === undefined ? {} : { classSource: draft.classSource }),
			});
			draft.origin = origin;
			return origin;
		},
		recordOrigin(file, node, variant = "body") {
			const fn = drafts.get(file)?.get(node);
			const draft = fn ?? recordClasses.get(node);
			const roles = draft?.name.recordPath;
			if (
				draft === undefined ||
				roles === undefined ||
				draft.source.moduleKey !== recordModules.get(file.path)
			)
				return { status: "unknown", reason: "unmapped-owner" };
			const key = JSON.stringify([draft.source.moduleKey, roles, variant]);
			const reject = (reason: string): SourceRecordOrigin => ({
				status: "unknown",
				reason,
				key,
			});
			if (ambiguousModules.has(draft.source.moduleKey)) return reject("ambiguous-module");
			if (draft.recordDynamic) return reject("dynamic-scope");
			for (let parent = fn ?? draft.parent; parent; parent = parent.parent) {
				if (parent.dynamic || parent.recordDynamic) return reject("dynamic-scope");
			}
			if (draft.name.recordFailure !== undefined) return reject(draft.name.recordFailure);
			if (draft.start === undefined || draft.end === undefined)
				return reject("missing-source-span");
			const ambiguous = draft.name.recordAmbiguousPath;
			return {
				status: "known",
				key,
				...(ambiguous === undefined
					? {}
					: {
							ambiguousKey: JSON.stringify([draft.source.moduleKey, ambiguous, variant]),
						}),
				contents: draft.source.contents,
				start: draft.start,
				end: draft.end,
				...(fn?.classContext === undefined
					? {}
					: { fields: uniqueFields(fn.classContext.fields) }),
			};
		},
		bindingKey(binding) {
			const key = recordBindings.get(binding);
			return key !== undefined && bindingsByKey.get(key) === binding ? key : undefined;
		},
		classKey(node) {
			const entry = recordClasses.get(node);
			const roles = entry?.name.recordPath;
			return entry === undefined ||
				ambiguousModules.has(entry.source.moduleKey) ||
				roles === undefined ||
				entry.name.recordFailure !== undefined
				? undefined
				: JSON.stringify([entry.source.moduleKey, roles]);
		},
		moduleKey(path) {
			const key = recordModules.get(path) ?? options.moduleKeys?.get(path);
			return key === undefined || ambiguousModules.has(key) ? undefined : key;
		},
		callKey(file, node) {
			const id = callIds.get(node);
			if (id === undefined) return undefined;
			const site = calls[id]!;
			if (site.file !== file) return undefined;
			const owner = result.recordOrigin(file, site.owner?.node ?? file.ast);
			if (owner.status !== "known") return undefined;
			const start = node.loc?.start;
			const end = node.loc?.end;
			if (start === undefined || end === undefined) return undefined;
			const offsets = recordLineOffsets.get(file);
			if (offsets === undefined) return undefined;
			const first = sourceOffset(offsets, start);
			const last = sourceOffset(offsets, end);
			return first === undefined || last === undefined
				? undefined
				: JSON.stringify([owner.key, site.kind, first - owner.start, last - owner.start]);
		},
		recordCalls() {
			const resultCalls = new Map<number, string>();
			for (let id = 0; id < calls.length; id++) {
				const site = calls[id]!;
				if (!site.lowered) continue;
				const key = result.callKey(site.file, site.node);
				if (key !== undefined) resultCalls.set(id, key);
			}
			return resultCalls;
		},
	};
	return result;
}
