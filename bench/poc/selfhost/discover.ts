/**
 * The discovery loop of the self-hosting probe. It compiles a scratch copy of an
 * entry and every module it imports with the new compiler and answers each
 * diagnostic with one workaround on the rejected node, in the copy and never in
 * `src/compiler`, until the copy compiles or no diagnostic has a workaround. The
 * compiler skips the operands of a node it rejects, so every workaround keeps those
 * operands in place and the next round reports what they need in turn. Workarounds
 * only have to keep the compiler going; the copy stops computing the same thing
 * after the first one. Every edit is recorded, so a diagnostic in any round maps
 * back to its position in the original source.
 *
 * Workarounds exist for the constructs the probed sources contain. A diagnostic
 * without one is reported as unhandled, and the loop goes on with the others.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import * as path from "node:path";
import { parseModule } from "meriyah";

export interface Diagnostic {
	readonly file: string;
	readonly line: number;
	readonly column: number;
	readonly message: string;
}

export interface Location {
	readonly file: string;
	readonly line: number;
	readonly column: number;
}

interface Node {
	readonly type: string;
	readonly start: number;
	readonly end: number;
	readonly [field: string]: unknown;
}

/** Replacement text: literal, or a copy of a range of the text before the edit. */
type Piece = string | { readonly from: number; readonly to: number };

interface Edit {
	readonly start: number;
	readonly end: number;
	readonly pieces: ReadonlyArray<Piece>;
}

const isNode = (value: unknown): value is Node =>
	typeof value === "object" &&
	value !== null &&
	typeof (value as { type?: unknown }).type === "string" &&
	typeof (value as { start?: unknown }).start === "number";

const get = (node: Node, field: string) => node[field] as Node;
const getOptional = (node: Node, field: string) => node[field] as Node | null | undefined;
const list = (node: Node, field: string) => node[field] as ReadonlyArray<Node>;
const nameOf = (node: Node) => node.name as string;
const copy = (node: { start: number; end: number }): Piece => ({
	from: node.start,
	to: node.end,
});
/** `[a, b, …]` over copies of `nodes`, which keeps each of them evaluated. */
const arrayOf = (nodes: ReadonlyArray<Node>): Array<Piece> => [
	"[",
	...nodes.flatMap((node, index) => (index === 0 ? [copy(node)] : [", ", copy(node)])),
	"]",
];

function children(node: Node): Array<Node> {
	const out: Array<Node> = [];
	for (const [key, value] of Object.entries(node)) {
		if (key === "loc") continue;
		if (Array.isArray(value)) {
			for (const item of value) if (isNode(item)) out.push(item);
		} else if (isNode(value)) out.push(value);
	}
	return out;
}

interface Parsed {
	readonly program: Node;
	readonly parents: ReadonlyMap<Node, Node>;
	/** Nodes by start offset, outermost first. */
	readonly byStart: ReadonlyMap<number, ReadonlyArray<Node>>;
}

function parse(text: string): Parsed {
	const program = parseModule(text, { ranges: true, loc: true }) as unknown as Node;
	const parents = new Map<Node, Node>();
	const byStart = new Map<number, Array<Node>>();
	const visit = (node: Node) => {
		const entries = byStart.get(node.start);
		if (entries) entries.push(node);
		else byStart.set(node.start, [node]);
		for (const child of children(node)) {
			parents.set(child, node);
			visit(child);
		}
	};
	visit(program);
	return { program, parents, byStart };
}

function applyEdits(text: string, edits: ReadonlyArray<Edit>): string {
	let out = "";
	let cursor = 0;
	for (const edit of edits) {
		out += text.slice(cursor, edit.start);
		for (const piece of edit.pieces)
			out += typeof piece === "string" ? piece : text.slice(piece.from, piece.to);
		cursor = edit.end;
	}
	return out + text.slice(cursor);
}

/** The offset before `edits` of `offset` after them; literal text maps to its edit's start. */
function mapBack(edits: ReadonlyArray<Edit>, offset: number): number {
	let before = 0;
	let after = 0;
	for (const edit of edits) {
		const run = edit.start - before;
		if (offset < after + run) return before + (offset - after);
		after += run;
		for (const piece of edit.pieces) {
			const length = typeof piece === "string" ? piece.length : piece.to - piece.from;
			if (offset < after + length)
				return typeof piece === "string" ? edit.start : piece.from + (offset - after);
			after += length;
		}
		before = edit.end;
	}
	return before + (offset - after);
}

/** Whether two edits touch the same text, or one copies text the other replaces. */
function conflicts(left: Edit, right: Edit): boolean {
	const overlaps = (
		a: { start: number; end: number },
		b: { start: number; end: number },
	) => a.start < b.end && b.start < a.end;
	const inside = (point: number, range: Edit) => point > range.start && point < range.end;
	const copies = (edit: Edit) =>
		edit.pieces.flatMap((piece) =>
			typeof piece === "string" ? [] : [{ start: piece.from, end: piece.to }],
		);
	return (
		overlaps(left, right) ||
		(left.start === left.end && inside(left.start, right)) ||
		(right.start === right.end && inside(right.start, left)) ||
		copies(left).some((range) => overlaps(range, right)) ||
		copies(right).some((range) => overlaps(range, left))
	);
}

export function lineStarts(text: string): Array<number> {
	const starts = [0];
	for (let index = 0; index < text.length; index++)
		if (text.charCodeAt(index) === 10) starts.push(index + 1);
	return starts;
}

/** One source of the probe: its original text and its current scratch copy. */
export class ScratchFile {
	/** Repository-relative path of the original. */
	readonly source: string;
	/** Scratch-relative path; a `.ts` module moves to `.js` once its importer names it so. */
	path: string;
	text: string;
	readonly #history: Array<ReadonlyArray<Edit>> = [];
	readonly #originalLines: ReadonlyArray<number>;
	#parsed: Parsed | undefined;
	#names = 0;

	constructor(source: string, original: string) {
		this.source = source;
		this.path = source;
		this.text = original;
		this.#originalLines = lineStarts(original);
	}

	/**
	 * The syntax tree of the text, with any TypeScript blanked first: the compiler
	 * accepts erasable TypeScript, so a copy keeps its types, and blanking them keeps
	 * every offset a diagnostic names.
	 */
	get parsed(): Parsed {
		this.#parsed ??= parse(
			this.source.endsWith(".ts")
				? stripTypeScriptTypes(this.text, { mode: "strip" })
				: this.text,
		);
		return this.#parsed;
	}

	/** A module-level name no source uses. */
	freshName(prefix: string): string {
		return `$${prefix}${++this.#names}`;
	}

	/** Strips erasable TypeScript, which blanks it and so keeps every offset. */
	stripTypes(): void {
		this.text = stripTypeScriptTypes(this.text, { mode: "strip" });
		this.#parsed = undefined;
	}

	apply(edits: ReadonlyArray<Edit>): void {
		const sorted = [...edits].sort(
			(left, right) => left.start - right.start || left.end - right.end,
		);
		this.text = applyEdits(this.text, sorted);
		this.#history.push(sorted);
		this.#parsed = undefined;
	}

	offsetOf(line: number, column: number): number {
		return lineStarts(this.text)[line - 1]! + column - 1;
	}

	originalLocation(offset: number): Location {
		let at = offset;
		for (let index = this.#history.length - 1; index >= 0; index--)
			at = mapBack(this.#history[index]!, at);
		let line = 0;
		while (line + 1 < this.#originalLines.length && this.#originalLines[line + 1]! <= at)
			line++;
		return {
			file: this.source,
			line: line + 1,
			column: at - this.#originalLines[line]! + 1,
		};
	}
}

/** Repository-relative paths of `entry` and every module it imports by relative path. */
export function importClosure(root: string, entry: string): Array<string> {
	const seen: Array<string> = [];
	const pending = [entry];
	while (pending.length > 0) {
		const file = pending.shift()!;
		if (seen.includes(file)) continue;
		seen.push(file);
		const text = stripTypeScriptTypes(readFileSync(path.join(root, file), "utf8"), {
			mode: "strip",
		});
		for (const statement of list(parse(text).program, "body")) {
			if (statement.type !== "ImportDeclaration") continue;
			const specifier = String(get(statement, "source").value);
			if (specifier.startsWith("./") || specifier.startsWith("../"))
				pending.push(path.posix.join(path.posix.dirname(file), specifier));
		}
	}
	return seen;
}

const SUPPORTED_BINARY = new Set([
	"+",
	"-",
	"*",
	"/",
	"%",
	"<",
	"<=",
	">",
	">=",
	"==",
	"!=",
	"===",
	"!==",
]);
const SUPPORTED_ASSIGNMENT = new Set(["=", "+=", "-=", "*=", "/=", "%="]);
const SUPPORTED_UNARY = new Set(["-", "!", "+"]);
const FUNCTION_TYPES = new Set([
	"FunctionDeclaration",
	"FunctionExpression",
	"ArrowFunctionExpression",
]);
const LOOP_TYPES = new Set([
	"ForStatement",
	"ForInStatement",
	"ForOfStatement",
	"WhileStatement",
	"DoWhileStatement",
]);

/** A report label for a construct key. */
export function labelOf(key: string): string {
	const [kind, ...rest] = key.split(":");
	const detail = rest.join(":");
	switch (kind) {
		case "typescript":
			return "erasable TypeScript syntax (annotations, interfaces, type aliases, `as`, `!`)";
		case "import-ts-extension":
			return "relative import with a `.ts` extension";
		case "import-host":
			return `import of host module \`${detail}\``;
		case "module-function-const":
			return "module-level `const` bound to an arrow function";
		case "module-state":
			return "module-level `const` with a non-constant initializer";
		case "class":
			return "class declaration";
		case "private-name":
			return "private name (`#field`, `#method`)";
		case "literal":
			return `${detail} literal`;
		case "template":
			return "template literal";
		case "new":
			return "`new` expression";
		case "binary":
			return `binary operator \`${detail}\``;
		case "unary":
			return `unary operator \`${detail}\``;
		case "assign":
			return `compound assignment \`${detail}\``;
		case "statement":
			return detail === "ForOfStatement" ? "`for…of` loop" : "`switch` statement";
		case "global":
			return `global \`${detail}\``;
		case "unknown":
			return `unknown binding \`${detail}\``;
		case "function-value":
			return "function declaration used as a value";
		case "object-pattern":
			return "object destructuring in a declaration";
		case "param":
			return `parameter form ${detail}`;
		case "spread-argument":
			return "spread argument";
		case "array-spread":
			return "array spread element";
		case "optional-chain":
			return "optional chaining";
		case "closure-in-closure":
			return "closure created inside a closure";
		case "closure-in-loop":
			return "closure created inside a loop body";
		case "captured-assignment":
			return "assignment to a captured binding";
		default:
			return key;
	}
}

/** Whether the compiler would accept `node` as a module constant's initializer. */
function isConstantInitializer(node: Node, constants: ReadonlySet<string>): boolean {
	switch (node.type) {
		case "Literal":
			return typeof node.value === "number" || typeof node.value === "boolean";
		case "Identifier":
			return constants.has(nameOf(node)) || node.name === "undefined";
		case "UnaryExpression":
			return (
				SUPPORTED_UNARY.has(node.operator as string) &&
				isConstantInitializer(get(node, "argument"), constants)
			);
		case "BinaryExpression":
			return (
				SUPPORTED_BINARY.has(node.operator as string) &&
				isConstantInitializer(get(node, "left"), constants) &&
				isConstantInitializer(get(node, "right"), constants)
			);
		case "ConditionalExpression":
			return ["test", "consequent", "alternate"].every((field) =>
				isConstantInitializer(get(node, field), constants),
			);
		default:
			return false;
	}
}

function boundNames(pattern: Node | null | undefined, out: Set<string>): void {
	if (!pattern) return;
	switch (pattern.type) {
		case "Identifier":
			out.add(nameOf(pattern));
			return;
		case "ObjectPattern":
			for (const property of list(pattern, "properties"))
				boundNames(
					property.type === "RestElement"
						? get(property, "argument")
						: get(property, "value"),
					out,
				);
			return;
		case "ArrayPattern":
			for (const element of list(pattern, "elements")) boundNames(element, out);
			return;
		case "RestElement":
			boundNames(get(pattern, "argument"), out);
			return;
		case "AssignmentPattern":
			boundNames(get(pattern, "left"), out);
			return;
	}
}

/** Names a function or the module declares, without entering nested functions. */
function declaredNames(scope: Node): Set<string> {
	const names = new Set<string>();
	if (scope.type !== "Program")
		for (const param of list(scope, "params")) boundNames(param, names);
	const visit = (node: Node) => {
		switch (node.type) {
			case "VariableDeclarator":
				boundNames(get(node, "id"), names);
				break;
			case "FunctionDeclaration":
			case "ClassDeclaration":
				names.add(nameOf(get(node, "id")));
				break;
			case "CatchClause":
				boundNames(getOptional(node, "param"), names);
				break;
			case "ImportSpecifier":
			case "ImportDefaultSpecifier":
			case "ImportNamespaceSpecifier":
				names.add(nameOf(get(node, "local")));
				return;
		}
		if (node !== scope && FUNCTION_TYPES.has(node.type)) return;
		for (const child of children(node)) visit(child);
	};
	visit(scope.type === "Program" ? scope : get(scope, "body"));
	return names;
}

/** Whether an Identifier is read or written as a binding, not a property name or declaration. */
function isReference(node: Node, parent: Node | undefined): boolean {
	switch (parent?.type) {
		case undefined:
			return true;
		case "MemberExpression":
			return parent.object === node || parent.computed === true;
		case "Property":
			return parent.value === node || (parent.key === node && parent.computed === true);
		case "PropertyDefinition":
		case "MethodDefinition":
			return parent.key !== node || parent.computed === true;
		case "VariableDeclarator":
			return parent.init === node;
		case "FunctionDeclaration":
		case "FunctionExpression":
		case "ArrowFunctionExpression":
		case "ClassDeclaration":
			return parent.body === node;
		case "AssignmentPattern":
			return parent.right === node;
		case "ImportSpecifier":
		case "ImportDefaultSpecifier":
		case "ImportNamespaceSpecifier":
		case "ExportSpecifier":
		case "LabeledStatement":
		case "BreakStatement":
		case "ContinueStatement":
		case "CatchClause":
		case "ArrayPattern":
		case "RestElement":
			return false;
		default:
			return true;
	}
}

/** Whether `identifier` names a binding its module or an enclosing function declares. */
function isDeclared(parsed: Parsed, identifier: Node): boolean {
	for (let node = parsed.parents.get(identifier); node; node = parsed.parents.get(node))
		if (
			(FUNCTION_TYPES.has(node.type) || node === parsed.program) &&
			declaredNames(node).has(nameOf(identifier))
		)
			return true;
	return false;
}

/** Names of a module's top-level function declarations, exported or not. */
export function topLevelFunctions(text: string): Set<string> {
	const names = new Set<string>();
	for (const statement of list(parse(text).program, "body")) {
		const declaration =
			statement.type === "ExportNamedDeclaration"
				? getOptional(statement, "declaration")
				: statement;
		if (declaration?.type === "FunctionDeclaration")
			names.add(nameOf(get(declaration, "id")));
	}
	return names;
}

export interface Occurrence {
	readonly key: string;
	readonly offset: number;
	/** What varies within the construct, such as the constructor a `new` calls. */
	readonly detail?: string;
}

/**
 * Every occurrence of the constructs the subset lacks in one stripped module, by
 * syntax and scope alone. It counts what the compiler cannot show: it skips the
 * operands of a node it rejects and the bodies of rejected closures, stops a module
 * at its first module-level rejection, and a workaround can take a construct along
 * with the one it answers, as a class rewrite takes its private names.
 */
export function census(
	source: string,
	text: string,
	role: "entry" | "dependency",
	isFunction: (module: string, name: string) => boolean,
): Array<Occurrence> {
	const { program, parents } = parse(text);
	const found: Array<Occurrence> = [];
	const add = (key: string, node: { start: number }, detail?: string) =>
		found.push({ key, offset: node.start, ...(detail === undefined ? {} : { detail }) });
	const slice = (node: Node) => text.slice(node.start, node.end);
	const moduleNames = declaredNames(program);
	const moduleFunctions = topLevelFunctions(text);
	const imports = new Map<string, { module: string; name: string }>();
	const declarations: Array<{ statement: Node; declaration: Node | null | undefined }> =
		[];
	for (const statement of list(program, "body")) {
		if (statement.type === "ImportDeclaration") {
			const specifier = String(get(statement, "source").value);
			if (!specifier.startsWith("./") && !specifier.startsWith("../"))
				add(`import-host:${specifier}`, statement);
			else if (specifier.endsWith(".ts")) add("import-ts-extension", statement);
			for (const clause of list(statement, "specifiers"))
				if (clause.type === "ImportSpecifier")
					imports.set(nameOf(get(clause, "local")), {
						module: path.posix.join(path.posix.dirname(source), specifier),
						name: nameOf(get(clause, "imported")),
					});
		} else
			declarations.push({
				statement,
				declaration:
					statement.type === "ExportNamedDeclaration"
						? getOptional(statement, "declaration")
						: statement,
			});
	}

	if (role === "dependency") {
		const constDeclarators = declarations.flatMap(({ declaration }) =>
			declaration?.type === "VariableDeclaration" && declaration.kind === "const"
				? list(declaration, "declarations").filter(
						(declarator) =>
							get(declarator, "id").type === "Identifier" &&
							getOptional(declarator, "init"),
					)
				: [],
		);
		// As the compiler decides it: a `const` is a module constant once every name its
		// initializer reads is one.
		const constants = new Set<string>(imports.keys());
		for (let changed = true; changed;) {
			changed = false;
			for (const declarator of constDeclarators) {
				const name = nameOf(get(declarator, "id"));
				if (
					!constants.has(name) &&
					isConstantInitializer(get(declarator, "init"), constants)
				) {
					constants.add(name);
					changed = true;
				}
			}
		}
		for (const { declaration } of declarations) {
			if (declaration?.type === "ClassDeclaration") add("class", declaration);
			if (declaration?.type !== "VariableDeclaration") continue;
			for (const declarator of list(declaration, "declarations")) {
				const name = nameOf(get(declarator, "id"));
				const init = getOptional(declarator, "init");
				if (declaration.kind === "const" && constants.has(name)) continue;
				if (init?.type === "ArrowFunctionExpression")
					add("module-function-const", declaration, name);
				else
					add(
						"module-state",
						declaration,
						`${name} = ${
							init?.type === "NewExpression" || init?.type === "CallExpression"
								? `${init.type === "NewExpression" ? "new " : ""}${slice(get(init, "callee"))}(…)`
								: (init?.type ?? "uninitialized")
						}`,
					);
			}
		}
	}

	interface Scope {
		readonly names: ReadonlySet<string>;
		readonly closure: boolean;
	}
	const scopes: Array<Scope> = [];
	const resolve = (name: string): Scope | "module" | undefined => {
		for (let index = scopes.length - 1; index >= 0; index--)
			if (scopes[index]!.names.has(name)) return scopes[index];
		return moduleNames.has(name) ? "module" : undefined;
	};
	const isSupportedGlobalUse = (name: string, parent: Node | undefined, node: Node) =>
		name === "undefined" ||
		name === "Math" ||
		(name === "Number" && parent?.type === "CallExpression" && parent.callee === node) ||
		((name === "console" || name === "process") &&
			parent?.type === "MemberExpression" &&
			nameOf(get(parent, "property")) === (name === "console" ? "log" : "argv"));

	const visit = (node: Node, inLoopBody: boolean): void => {
		const parent = parents.get(node);
		switch (node.type) {
			case "Literal":
				if (parent?.type === "ImportDeclaration") break;
				if (
					parent?.type === "Property" &&
					parent.key === node &&
					parent.computed !== true
				)
					break;
				if (typeof node.value === "string") add("literal:string", node);
				else if (typeof node.value === "bigint") add("literal:bigint", node);
				break;
			case "TemplateLiteral":
				add("template", node);
				break;
			case "NewExpression":
				add("new", node, slice(get(node, "callee")));
				break;
			case "BinaryExpression":
				if (!SUPPORTED_BINARY.has(node.operator as string))
					add(`binary:${node.operator as string}`, node);
				break;
			case "UnaryExpression":
				if (!SUPPORTED_UNARY.has(node.operator as string))
					add(`unary:${node.operator as string}`, node);
				break;
			case "AssignmentExpression":
				if (!SUPPORTED_ASSIGNMENT.has(node.operator as string))
					add(`assign:${node.operator as string}`, node);
				break;
			case "ChainExpression":
				add("optional-chain", node);
				break;
			case "PrivateIdentifier":
				add("private-name", node, `#${nameOf(node)}`);
				break;
			case "ForOfStatement":
			case "SwitchStatement":
				add(`statement:${node.type}`, node);
				break;
			case "VariableDeclarator":
				if (get(node, "id").type === "ObjectPattern")
					add("object-pattern", get(node, "id"));
				break;
			case "SpreadElement":
				if (parent?.type === "CallExpression" || parent?.type === "NewExpression")
					add("spread-argument", node);
				else if (parent?.type === "ArrayExpression") add("array-spread", node);
				break;
			case "Identifier": {
				if (!isReference(node, parent)) break;
				const name = nameOf(node);
				const scope = resolve(name);
				if (scope === undefined) {
					if (!isSupportedGlobalUse(name, parent, node))
						add(name in globalThis ? `global:${name}` : `unknown:${name}`, node);
				} else if (scope === "module") {
					const callee =
						(parent?.type === "CallExpression" || parent?.type === "NewExpression") &&
						parent.callee === node;
					const imported = imports.get(name);
					if (
						!callee &&
						(moduleFunctions.has(name) ||
							(imported !== undefined && isFunction(imported.module, imported.name)))
					)
						add("function-value", node, name);
				} else if (
					scope !== scopes[scopes.length - 1] &&
					((parent?.type === "AssignmentExpression" && parent.left === node) ||
						(parent?.type === "UpdateExpression" && parent.argument === node))
				)
					add("captured-assignment", node, name);
				break;
			}
		}

		if (FUNCTION_TYPES.has(node.type)) {
			const current = scopes[scopes.length - 1];
			if (node.type !== "FunctionDeclaration" && current) {
				if (current.closure) add("closure-in-closure", node);
				else if (inLoopBody) add("closure-in-loop", node);
			}
			for (const param of list(node, "params"))
				if (param.type !== "Identifier" && param.type !== "AssignmentPattern")
					add(`param:${param.type}`, param);
			scopes.push({
				names: declaredNames(node),
				closure: node.type !== "FunctionDeclaration" || current !== undefined,
			});
			for (const child of children(node)) visit(child, false);
			scopes.pop();
			return;
		}
		for (const child of children(node))
			visit(
				child,
				inLoopBody ||
					(LOOP_TYPES.has(node.type) && node.body === child && scopes.length > 0),
			);
	};
	visit(program, false);
	return found;
}

/**
 * The erasable TypeScript forms of one module: each run of text that type stripping
 * blanks, with runs separated only by whitespace merged, classified by how it starts.
 */
export function typeScriptCensus(original: string): Array<Occurrence> {
	const stripped = stripTypeScriptTypes(original, { mode: "strip" });
	const runs: Array<{ start: number; end: number }> = [];
	for (let index = 0; index < original.length; index++) {
		if (original[index] === stripped[index]) continue;
		const last = runs[runs.length - 1];
		if (last && /^\s*$/.test(original.slice(last.end, index))) last.end = index + 1;
		else runs.push({ start: index, end: index + 1 });
	}
	const forms: ReadonlyArray<readonly [RegExp, string]> = [
		[/^export\s+interface\b/, "exported interface"],
		[/^export\s+type\b/, "exported type alias"],
		[/^interface\b/, "interface"],
		[/^type\b/, "type alias"],
		[/^import\s+type\b/, "type-only import"],
		[/^as\s+const\b/, "`as const`"],
		[/^as\b/, "`as` assertion"],
		[/^!/, "non-null assertion"],
		[/^</, "type arguments or parameters"],
		[/^\??:/, "type annotation"],
	];
	return runs.map((run) => {
		const text = original.slice(run.start, run.end);
		const form = forms.find(([pattern]) => pattern.test(text))?.[1] ?? "other";
		return { key: "typescript", offset: run.start, detail: form };
	});
}

interface Workaround {
	readonly kind: "workaround";
	readonly construct: string;
	readonly edits: ReadonlyArray<Edit>;
	/** Runs once the edits are applied, such as moving a module to the path its importer now names. */
	readonly after?: () => void;
}

type Resolution =
	| Workaround
	| { readonly kind: "strip"; readonly construct: string }
	| { readonly kind: "unhandled"; readonly construct: string; readonly reason: string }
	| { readonly kind: "cascade"; readonly reason: string };

/** The workaround for one diagnostic in `file`, given every file of the copy. */
function resolve(
	files: ReadonlyArray<ScratchFile>,
	file: ScratchFile,
	diagnostic: Diagnostic,
	stripped: boolean,
): Resolution {
	const { message } = diagnostic;
	const unhandled = (construct: string, reason: string): Resolution => ({
		kind: "unhandled",
		construct,
		reason,
	});
	if (message.startsWith("syntax error:"))
		return !stripped && file.source.endsWith(".ts")
			? { kind: "strip", construct: "typescript" }
			: unhandled(`message:${message}`, "a syntax error in plain JavaScript");
	const parsed = file.parsed;
	const { byStart, parents } = parsed;
	const text = file.text;
	const offset = file.offsetOf(diagnostic.line, diagnostic.column);
	const at = (predicate: (node: Node) => boolean) =>
		(byStart.get(offset) ?? []).find(predicate);
	const ofType = (...types: Array<string>) => at((node) => types.includes(node.type));
	const named = (name: string) =>
		at((node) => node.type === "Identifier" && node.name === name);
	const workaround = (
		construct: string,
		edits: ReadonlyArray<Edit>,
		after?: () => void,
	): Resolution => ({
		kind: "workaround",
		construct,
		edits,
		...(after ? { after } : {}),
	});
	let match: RegExpExecArray | null;

	if ((match = /^unsupported import specifier "(.+)": only relative/.exec(message))) {
		const specifier = match[1]!;
		const literal = ofType("Literal");
		const statement = literal && parents.get(literal);
		if (!literal || statement?.type !== "ImportDeclaration")
			return unhandled("import", "no import declaration at the diagnostic");
		if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
			const stubs = list(statement, "specifiers").map(
				(clause) => `function ${nameOf(get(clause, "local"))}() { return 0; }`,
			);
			return workaround(`import-host:${specifier}`, [
				{ start: statement.start, end: statement.end, pieces: [stubs.join(" ")] },
			]);
		}
		const target = path.posix.join(path.posix.dirname(file.source), specifier);
		const module = files.find((candidate) => candidate.source === target);
		if (!module || !specifier.endsWith(".ts"))
			return unhandled("import", `relative specifier ${specifier}`);
		return workaround(
			"import-ts-extension",
			[
				{
					start: literal.start,
					end: literal.end,
					pieces: [JSON.stringify(specifier.replace(/\.ts$/, ".js"))],
				},
			],
			() => {
				module.path = module.source.replace(/\.ts$/, ".js");
			},
		);
	}

	if (/^unsupported (exported )?module-level `const`/.test(message)) {
		const declaration = ofType("VariableDeclaration");
		const declarator = declaration && list(declaration, "declarations")[0];
		const init = declarator && getOptional(declarator, "init");
		if (
			!declaration ||
			list(declaration, "declarations").length !== 1 ||
			get(declarator!, "id").type !== "Identifier" ||
			!init
		)
			return unhandled("module-state", "not a single named, initialized binding");
		const name = nameOf(get(declarator!, "id"));
		if (init.type === "ArrowFunctionExpression") {
			// `const f = (…) => e;` as `function f(…) { return e; }`.
			const params = list(init, "params");
			const body = get(init, "body");
			const arrow = text.indexOf("=>", params.at(-1)?.end ?? init.start);
			return workaround("module-function-const", [
				{
					start: declaration.start,
					end: declaration.end,
					pieces: [
						`function ${name}`,
						...(text[init.start] === "("
							? [{ from: init.start, to: arrow }]
							: ["(", copy(params[0]!), ")"]),
						...(body.type === "BlockStatement"
							? [" ", copy(body)]
							: ["{ return ", copy(body), "; }"]),
					],
				},
			]);
		}
		// The binding becomes a module constant; its initializer moves to a function.
		const statement =
			parents.get(declaration)?.type === "ExportNamedDeclaration"
				? parents.get(declaration)!
				: declaration;
		return workaround("module-state", [
			{ start: init.start, end: init.end, pieces: ["0"] },
			{
				start: statement.end,
				end: statement.end,
				pieces: [`\nfunction ${name}$init() { return `, copy(init), "; }"],
			},
		]);
	}

	if (message.startsWith("unsupported export form")) {
		const statement = ofType("ExportNamedDeclaration");
		const declaration = statement && getOptional(statement, "declaration");
		if (declaration?.type !== "ClassDeclaration")
			return unhandled("export-form", "an export other than a class");
		return rewriteClass(declaration);
	}

	if ((match = /^unsupported (string|bigint) literal$/.exec(message))) {
		const literal = ofType("Literal");
		if (!literal)
			return unhandled(`literal:${match[1]!}`, "no literal at the diagnostic");
		return workaround(`literal:${match[1]!}`, [
			{ start: literal.start, end: literal.end, pieces: ["0"] },
		]);
	}

	if (message === "unsupported expression NewExpression") {
		const node = ofType("NewExpression")!;
		const callee = get(node, "callee");
		const args = list(node, "arguments");
		// A global constructor stays, so the next round reports it; one the module
		// declares is a class the class workaround already answers.
		const local = callee.type === "Identifier" && isDeclared(parsed, callee);
		return workaround("new", [
			{
				start: node.start,
				end: node.end,
				pieces: arrayOf(local ? args : [callee, ...args]),
			},
		]);
	}

	if (message === "unsupported expression TemplateLiteral") {
		const node = ofType("TemplateLiteral")!;
		const expressions = list(node, "expressions");
		return workaround("template", [
			{
				start: node.start,
				end: node.end,
				pieces: expressions.length === 0 ? ["0"] : arrayOf(expressions),
			},
		]);
	}

	if (message === "unsupported expression ChainExpression") {
		const edits: Array<Edit> = [];
		for (
			let node: Node | undefined = get(ofType("ChainExpression")!, "expression");
			node;
		) {
			const inner: Node | undefined =
				node.type === "MemberExpression"
					? get(node, "object")
					: node.type === "CallExpression"
						? get(node, "callee")
						: undefined;
			if (inner && node.optional === true) {
				const position = text.indexOf("?.", inner.end);
				edits.push({
					start: position,
					end: position + 2,
					pieces: [node.type === "MemberExpression" && node.computed !== true ? "." : ""],
				});
			}
			node = inner;
		}
		return workaround("optional-chain", edits);
	}

	if (
		(match = /^unsupported (unary|binary) operator `(.+)`$/.exec(message)) ||
		(match = /^unsupported (assignment) operator `(.+)`$/.exec(message))
	) {
		const [, kind, operator] = match as unknown as [string, string, string];
		const type =
			kind === "unary"
				? "UnaryExpression"
				: kind === "binary"
					? "BinaryExpression"
					: "AssignmentExpression";
		const key = kind === "assignment" ? `assign:${operator}` : `${kind}:${operator}`;
		const node = at(
			(candidate) => candidate.type === type && candidate.operator === operator,
		);
		if (!node) return unhandled(key, "no operator node at the diagnostic");
		// The outermost of a chain such as `a | b | c` is reported first; `+` keeps both
		// operands evaluated.
		const position =
			kind === "unary"
				? node.start
				: operatorAt(text, get(node, "left").end, get(node, "right").start, operator);
		if (position === undefined) return unhandled(key, "operator not found");
		return workaround(key, [
			{
				start: position,
				end: position + operator.length,
				pieces: [kind === "assignment" ? "+=" : operator === "~" ? "-" : "+"],
			},
		]);
	}

	if (message === "unsupported statement ForOfStatement") {
		// `for (const x of xs) body` as `{ const x = (xs); body }`, inside
		// `do … while (false)` when the body breaks out of the loop.
		const node = ofType("ForOfStatement")!;
		const left = get(node, "left");
		const right = get(node, "right");
		const body = get(node, "body");
		const loop = breaksOut(body);
		return workaround("statement:ForOfStatement", [
			{ start: node.start, end: left.start, pieces: [loop ? "do { " : "{ "] },
			{ start: left.end, end: right.start, pieces: [" = ("] },
			{ start: right.end, end: body.start, pieces: ["); "] },
			{ start: body.end, end: body.end, pieces: [loop ? " } while (false);" : " }"] },
		]);
	}

	if (message === "unsupported statement SwitchStatement") {
		// `do { const $s = (d); if ($s === (t)) { … } … } while (false);`. A test the
		// optimizer cannot fold keeps every case reachable: the compiler fails on some
		// unreachable reads instead of dropping them.
		const node = ofType("SwitchStatement")!;
		const discriminant = get(node, "discriminant");
		const value = file.freshName("switch");
		const edits: Array<Edit> = [
			{ start: node.start, end: discriminant.start, pieces: [`do { const ${value} = (`] },
			{
				start: discriminant.end,
				end: text.indexOf("{", discriminant.end) + 1,
				pieces: [");"],
			},
			{ start: node.end - 1, end: node.end, pieces: ["} while (false);"] },
		];
		for (const branch of list(node, "cases")) {
			const test = getOptional(branch, "test");
			const colon = test
				? operatorAt(text, test.end, text.length, ":")
				: text.indexOf(":", branch.start);
			if (colon === undefined)
				return unhandled("statement:SwitchStatement", "no case colon");
			if (test) {
				edits.push({
					start: branch.start,
					end: test.start,
					pieces: [`if (${value} === (`],
				});
				edits.push({ start: test.end, end: colon + 1, pieces: [")) {"] });
			} else edits.push({ start: branch.start, end: colon + 1, pieces: ["{"] });
			edits.push({ start: branch.end, end: branch.end, pieces: [" }"] });
		}
		return workaround("statement:SwitchStatement", edits);
	}

	if (message === "unsupported binding pattern ObjectPattern") {
		const node = ofType("ObjectPattern")!;
		const values = list(node, "properties").map((property) =>
			property.type === "Property" && property.computed !== true
				? get(property, "value")
				: undefined,
		);
		if (values.includes(undefined))
			return unhandled("object-pattern", "a rest element or computed key");
		return workaround("object-pattern", [
			{ start: node.start, end: node.end, pieces: arrayOf(values as Array<Node>) },
		]);
	}

	if (message === "unsupported parameter form RestElement") {
		const node = ofType("RestElement")!;
		return workaround("param:RestElement", [
			{ start: node.start, end: node.start + 3, pieces: [] },
		]);
	}

	if (
		(match = /^unsupported reference to unknown binding `(.+)`$/.exec(message)) ||
		(match = /^unsupported use of global `(.+)` as a value$/.exec(message))
	) {
		const name = match[1]!;
		const node = named(name);
		if (!node) return unhandled(`global:${name}`, "no identifier at the diagnostic");
		// The binding of a declaration rejected this round, such as a destructuring
		// pattern or rest parameter, resolves once that is worked around.
		if (isDeclared(parsed, node))
			return { kind: "cascade", reason: `\`${name}\` has a rejected declaration` };
		return workaround(name in globalThis ? `global:${name}` : `unknown:${name}`, [
			{ start: node.start, end: node.end, pieces: ["Math"] },
		]);
	}

	if ((match = /^unsupported use of function `(.+)` as a value$/.exec(message))) {
		const node = named(match[1]!);
		if (!node) return unhandled("function-value", "no identifier at the diagnostic");
		return workaround("function-value", [
			{ start: node.start, end: node.end, pieces: ["0"] },
		]);
	}

	if (
		message === "unsupported closure inside a closure" ||
		message === "unsupported closure inside a loop"
	) {
		const node = ofType("ArrowFunctionExpression", "FunctionExpression");
		if (!node || node.async === true || node.generator === true)
			return unhandled("closure", "no plain closure at the diagnostic");
		return workaround(
			message.endsWith("closure") ? "closure-in-closure" : "closure-in-loop",
			lift(file, node),
		);
	}

	if ((match = /^unsupported assignment to captured binding `(.+)`$/.exec(message))) {
		// The write only reads its target: `x = e` becomes `e`, `x op= e` becomes
		// `x op (e)` and `x++` becomes `x`.
		const target = named(match[1]!);
		const write = target && parents.get(target);
		if (!target || !write)
			return unhandled("captured-assignment", "no target at the diagnostic");
		if (write.type === "AssignmentExpression" && write.left === target) {
			const right = get(write, "right");
			const operator = write.operator as string;
			return workaround(
				"captured-assignment",
				operator === "="
					? [{ start: write.start, end: right.start, pieces: [] }]
					: [
							{
								start: write.start,
								end: right.start,
								pieces: [copy(target), ` ${operator.slice(0, -1)} (`],
							},
							{ start: right.end, end: right.end, pieces: [")"] },
						],
			);
		}
		if (write.type === "UpdateExpression")
			return workaround("captured-assignment", [
				{ start: write.start, end: write.end, pieces: [copy(target)] },
			]);
		return unhandled("captured-assignment", "no write around the target");
	}

	if (
		message === "unsupported spread argument" ||
		message === "unsupported array hole or spread element"
	) {
		const node = ofType("SpreadElement");
		const key =
			message === "unsupported spread argument" ? "spread-argument" : "array-spread";
		if (!node) return unhandled(key, "an array hole");
		return workaround(key, [{ start: node.start, end: node.start + 3, pieces: [] }]);
	}

	return unhandled(`message:${message}`, "no workaround for this diagnostic");
}

/**
 * Moves a closure the compiler rejects to a new top-level function, so its body is
 * still compiled. The bindings it reads from enclosing functions become leading
 * parameters, and the closure's own place takes `0`.
 */
function lift(file: ScratchFile, closure: Node): Array<Edit> {
	const { parents } = file.parsed;
	const inner = declaredNames(closure);
	const outer = new Set<string>();
	for (let node = parents.get(closure); node; node = parents.get(node))
		if (FUNCTION_TYPES.has(node.type))
			for (const name of declaredNames(node)) outer.add(name);
	const free: Array<string> = [];
	const visit = (node: Node) => {
		const name = node.type === "Identifier" ? nameOf(node) : "";
		if (
			name &&
			isReference(node, parents.get(node)) &&
			!inner.has(name) &&
			outer.has(name) &&
			!free.includes(name)
		)
			free.push(name);
		for (const child of children(node)) visit(child);
	};
	visit(get(closure, "body"));
	const body = get(closure, "body");
	const parameters = [...free, ...list(closure, "params").map(copy)].flatMap(
		(piece, index) => (index === 0 ? [piece] : [", ", piece]),
	);
	return [
		{ start: closure.start, end: closure.end, pieces: ["0"] },
		{
			start: file.text.length,
			end: file.text.length,
			pieces: [
				`\nfunction ${file.freshName("lift")}(`,
				...parameters,
				") ",
				...(body.type === "BlockStatement"
					? [copy(body)]
					: ["{ return ", copy(body), "; }"]),
				"\n",
			],
		},
	];
}

/**
 * A class as a factory function returning an object literal: instance fields become
 * properties, methods and accessors stay, and private names become public ones.
 */
function rewriteClass(declaration: Node): Resolution {
	const body = get(declaration, "body");
	if (getOptional(declaration, "superClass"))
		return { kind: "unhandled", construct: "class", reason: "a class with `extends`" };
	const edits: Array<Edit> = [
		{
			start: declaration.start,
			end: body.start + 1,
			pieces: [`function ${nameOf(get(declaration, "id"))}() { return {`],
		},
		{ start: body.end - 1, end: body.end, pieces: ["}; }"] },
	];
	const renamed = new Set<number>();
	const rename = (node: Node) => {
		if (node.type === "PrivateIdentifier" && !renamed.has(node.start)) {
			edits.push({ start: node.start, end: node.start + 1, pieces: ["_"] });
			renamed.add(node.start);
		}
		for (const child of children(node)) rename(child);
	};
	for (const member of list(body, "body")) {
		if (
			member.static === true ||
			member.computed === true ||
			member.kind === "constructor" ||
			(member.type !== "PropertyDefinition" && member.type !== "MethodDefinition")
		)
			return {
				kind: "unhandled",
				construct: "class",
				reason: `class member ${member.type}`,
			};
		const key = get(member, "key");
		const value = getOptional(member, "value");
		rename(key);
		if (member.type === "MethodDefinition")
			edits.push({ start: member.end, end: member.end, pieces: [","] });
		else if (value) {
			edits.push({ start: key.end, end: value.start, pieces: [": "] });
			edits.push({ start: value.end, end: member.end, pieces: [","] });
		} else edits.push({ start: key.end, end: member.end, pieces: [": undefined,"] });
		if (value) rename(value);
	}
	return { kind: "workaround", construct: "class", edits };
}

/** Whether `body` has a `break` or `continue` that leaves the loop around it. */
function breaksOut(body: Node): boolean {
	const visit = (node: Node, nested: boolean): boolean => {
		if (
			(node.type === "BreakStatement" || node.type === "ContinueStatement") &&
			!getOptional(node, "label")
		)
			return !nested;
		if (FUNCTION_TYPES.has(node.type)) return false;
		const inner = nested || LOOP_TYPES.has(node.type) || node.type === "SwitchStatement";
		return children(node).some((child) => visit(child, inner));
	};
	return visit(body, false);
}

/** The offset of `operator` after `from`, past only whitespace, parentheses and comments. */
function operatorAt(
	text: string,
	from: number,
	to: number,
	operator: string,
): number | undefined {
	let index = from;
	while (index < to) {
		if (/[\s()]/.test(text[index]!)) index++;
		else if (text.startsWith("//", index)) index = text.indexOf("\n", index);
		else if (text.startsWith("/*", index)) index = text.indexOf("*/", index) + 2;
		else return text.startsWith(operator, index) ? index : undefined;
	}
	return undefined;
}

export interface BuildAttempt {
	readonly status: number | null;
	readonly wallMs: number;
	readonly diagnostics: ReadonlyArray<Diagnostic>;
	readonly stderrTail: string;
}

export interface ReportedDiagnostic {
	readonly round: number;
	readonly message: string;
	/** Where the diagnostic points in the original source. */
	readonly at: Location;
	readonly construct: string;
	readonly resolution: "workaround" | "strip" | "deferred" | "unhandled" | "cascade";
	readonly reason?: string;
}

export interface DiscoveryRound {
	readonly round: number;
	readonly status: number | null;
	readonly wallMs: number;
	readonly diagnostics: number;
	readonly applied: number;
	readonly deferred: number;
	readonly unhandled: number;
	readonly cascades: number;
}

export interface Discovery {
	/**
	 * `compiles` once every construct is worked around; `stalled` when a round applies
	 * no workaround; `build-error` when the compiler fails without diagnostics.
	 */
	readonly outcome: "compiles" | "stalled" | "round-limit" | "build-error";
	readonly rounds: ReadonlyArray<DiscoveryRound>;
	readonly diagnostics: ReadonlyArray<ReportedDiagnostic>;
	readonly stderrTail?: string;
}

/** Builds the scratch copy under `root` round by round; `files[0]` is the entry. */
export function discover(options: {
	readonly root: string;
	readonly files: ReadonlyArray<ScratchFile>;
	readonly build: (entry: string) => BuildAttempt;
	readonly maxRounds: number;
}): Discovery {
	const { root, files, build, maxRounds } = options;
	const rounds: Array<DiscoveryRound> = [];
	const reported: Array<ReportedDiagnostic> = [];
	const written = new Map<ScratchFile, { path: string; text: string }>();
	let stripped = false;
	rmSync(root, { recursive: true, force: true });
	mkdirSync(root, { recursive: true });
	writeFileSync(path.join(root, "package.json"), '{ "type": "module" }\n');
	for (let round = 0; round < maxRounds; round++) {
		for (const file of files) {
			const last = written.get(file);
			if (last?.path === file.path && last.text === file.text) continue;
			if (last && last.path !== file.path) rmSync(path.join(root, last.path));
			mkdirSync(path.dirname(path.join(root, file.path)), { recursive: true });
			writeFileSync(path.join(root, file.path), file.text);
			written.set(file, { path: file.path, text: file.text });
		}
		const attempt = build(path.join(root, files[0]!.path));
		const counts = { applied: 0, deferred: 0, unhandled: 0, cascades: 0 };
		const finish = (outcome: Discovery["outcome"] | undefined): Discovery | undefined => {
			rounds.push({
				round,
				status: attempt.status,
				wallMs: attempt.wallMs,
				diagnostics: attempt.diagnostics.length,
				...counts,
			});
			return outcome === undefined
				? undefined
				: {
						outcome,
						rounds,
						diagnostics: reported,
						...(outcome === "build-error" ? { stderrTail: attempt.stderrTail } : {}),
					};
		};
		if (attempt.status === 0) return finish("compiles")!;
		if (attempt.diagnostics.length === 0) return finish("build-error")!;
		const pending = new Map<
			ScratchFile,
			{ edits: Array<Edit>; after: Array<() => void> }
		>();
		let strip = false;
		for (const diagnostic of attempt.diagnostics) {
			const file = files.find((candidate) => candidate.path === diagnostic.file);
			if (!file)
				throw new Error(`a diagnostic names ${diagnostic.file}, outside the copy`);
			const base = {
				round,
				message: diagnostic.message,
				at: file.originalLocation(file.offsetOf(diagnostic.line, diagnostic.column)),
			};
			let resolution: Resolution;
			try {
				resolution = resolve(files, file, diagnostic, stripped);
			} catch (error) {
				resolution = {
					kind: "unhandled",
					construct: `message:${diagnostic.message}`,
					reason: `workaround failed: ${String(error)}`,
				};
			}
			if (resolution.kind === "cascade") {
				counts.cascades++;
				reported.push({
					...base,
					construct: "",
					resolution: "cascade",
					reason: resolution.reason,
				});
			} else if (resolution.kind === "unhandled") {
				counts.unhandled++;
				reported.push({ ...base, ...resolution, resolution: "unhandled" });
			} else if (resolution.kind === "strip") {
				strip = true;
				counts.applied++;
				reported.push({ ...base, construct: resolution.construct, resolution: "strip" });
			} else {
				const entry = pending.get(file) ?? { edits: [], after: [] };
				if (
					resolution.edits.some((edit) =>
						entry.edits.some((other) => conflicts(edit, other)),
					)
				) {
					counts.deferred++;
					reported.push({
						...base,
						construct: resolution.construct,
						resolution: "deferred",
					});
					continue;
				}
				entry.edits.push(...resolution.edits);
				if (resolution.after) entry.after.push(resolution.after);
				pending.set(file, entry);
				counts.applied++;
				reported.push({
					...base,
					construct: resolution.construct,
					resolution: "workaround",
				});
			}
		}
		// A syntax error stops a module at parsing, so a round that strips types has
		// nothing else to work around.
		if (strip) {
			for (const file of files) file.stripTypes();
			stripped = true;
		}
		for (const [file, { edits, after }] of pending) {
			file.apply(edits);
			for (const action of after) action();
		}
		if (counts.applied === 0) return finish("stalled")!;
		finish(undefined);
	}
	return { outcome: "round-limit", rounds, diagnostics: reported };
}
