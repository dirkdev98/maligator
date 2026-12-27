import type { ESTree } from "meriyah";
import { boundNames } from "./lexical-binding.ts";

/**
 * The names in a scope that closures have to share a cell for, by what stands for the scope:
 * its statement list, or the function, loop, `switch`, `catch`, class or static block that
 * declares them. Each comes with the position from which a closure can hold the cell.
 *
 * A closure takes the value of any other name when it is made. That is what it would find
 * in a cell as long as nothing writes to the name afterwards, or from within a closure.
 */
export type CellNames = WeakMap<object, ReadonlyMap<string, number>>;

/**
 * The functions that a statement list declares, by the statement that they are made ahead of.
 * It is the first one that can get at them, also by way of each other, so nothing can tell
 * that they weren't there from the start. What the statements before it do is done by then.
 * Those that something else gets at too are made at the start, under no statement, and one
 * that nothing can get at is missing.
 */
export type LateFunctions = WeakMap<
	ReadonlyArray<ESTree.Statement>,
	ReadonlyMap<ESTree.Statement | undefined, ReadonlySet<string>>
>;

/** What the code seen so far does with a name that it doesn't declare. */
interface Use {
	/** From where a closure that uses it can exist. */
	captured: number;
	/** Where the last write outside any closure is done. */
	written: number;
	/** Whether a write can follow a closure where positions don't tell. */
	cell: boolean;
}

type Uses = Map<string, Use>;

/** Names that a closure can't use before they have their value, and where they get it. */
interface Tied {
	readonly names: ReadonlySet<string>;
	readonly at: number;
}

const NO_NAMES: ReadonlySet<string> = new Set();

/** Whether binding a parameter runs code, which gives the body variables of its own. */
export function hasBindingInitializer(param: ESTree.Node): boolean {
	switch (param.type) {
		case "AssignmentPattern":
			return true;
		case "ArrayPattern":
			return param.elements.some(
				(element) => element !== null && hasBindingInitializer(element),
			);
		case "ObjectPattern":
			return param.properties.some(
				(property) =>
					property.type === "Property" &&
					(property.computed || hasBindingInitializer(property.value)),
			);
		case "RestElement":
			return hasBindingInitializer(param.argument);
		default:
			return false;
	}
}

/** The function that a statement declares, also behind labels. */
export function declaredFunction(
	statement: ESTree.Statement | ESTree.ModuleDeclaration,
): ESTree.FunctionDeclaration | undefined {
	let body = statement;
	while (body.type === "LabeledStatement") body = body.body;
	return body.type === "FunctionDeclaration" ? body : undefined;
}

/** The names that a statement declares for its block, apart from functions. */
export function lexicalNames(statement: ESTree.Node): Array<string> {
	if (statement.type === "ClassDeclaration")
		return statement.id ? [statement.id.name] : [];
	if (statement.type === "VariableDeclaration" && statement.kind !== "var")
		return statement.declarations.flatMap(({ id }) => boundNames(id));
	return [];
}

/** Whether the value of a declaration is a function, which can use its own name. */
export function isFunctionValue(
	node: ESTree.Node | null | undefined,
): node is ESTree.FunctionExpression | ESTree.ArrowFunctionExpression {
	return node?.type === "FunctionExpression" || node?.type === "ArrowFunctionExpression";
}

/**
 * Adds the cells of `root`, a function or the statements of a body, to `cells`, and where it
 * makes functions to `late`. The statements of a body make their own at the start. Returns the
 * names that closures use, of those that they declare or leave to their module.
 */
export function findCells(
	root:
		| ESTree.FunctionDeclaration
		| ESTree.FunctionExpression
		| ESTree.ArrowFunctionExpression
		| ReadonlyArray<ESTree.Statement>,
	cells: CellNames,
	late: LateFunctions,
): ReadonlySet<string> {
	return new CellSearch(cells, late).search(root);
}

/**
 * Reads each scope once and leaves what it doesn't declare to the one around it. Positions
 * stand for the order in which code runs, and what runs ahead of code that is written before
 * it moves to the front. Only loops go back. Where the order is too hard to tell, a name gets
 * a cell that it could do without.
 */
class CellSearch {
	readonly #cells: CellNames;
	readonly #late: LateFunctions;
	#uses: Uses = new Map();
	/** The `var` names of the function so far. */
	#variables = new Set<string>();
	/** Functions in its blocks, which sloppy code also assigns to a `var` when it gets there. */
	#blockFunctions = new Set<string>();

	constructor(cells: CellNames, late: LateFunctions) {
		this.#cells = cells;
		this.#late = late;
	}

	search(root: Parameters<typeof findCells>[0]): ReadonlySet<string> {
		const captured = new Set<string>();
		if ("type" in root) this.#function(root);
		else
			this.#variableScope(() => {
				const names = this.#body(root, -1, "start");
				for (const [name, use] of this.#uses)
					if (use.captured < Infinity) captured.add(name);
				return names;
			}, [root]);
		return captured;
	}

	#use(name: string): Use {
		let use = this.#uses.get(name);
		if (use === undefined) {
			use = { captured: Infinity, written: -Infinity, cell: false };
			this.#uses.set(name, use);
		}
		return use;
	}

	#write(name: string, at: number): void {
		const use = this.#use(name);
		use.written = Math.max(use.written, at);
	}

	/** What `read` uses, apart from what the code around it does. */
	#within(read: () => void): Uses {
		const outer = this.#uses;
		this.#uses = new Map();
		read();
		const uses = this.#uses;
		this.#uses = outer;
		return uses;
	}

	#add(uses: Uses): void {
		// The smaller one goes into the other, so that deep nesting stays cheap.
		let added = uses;
		if (uses.size > this.#uses.size) {
			added = this.#uses;
			this.#uses = uses;
		}
		for (const [name, use] of added) {
			const known = this.#uses.get(name);
			if (known === undefined) {
				this.#uses.set(name, use);
				continue;
			}
			known.captured = Math.min(known.captured, use.captured);
			known.written = Math.max(known.written, use.written);
			known.cell ||= use.cell;
		}
	}

	/** Reads code that runs at `position`, ahead of what is written between the two. */
	#ahead(position: number, read: () => void): void {
		const uses = this.#within(read);
		for (const use of uses.values())
			if (use.captured > position && use.captured < Infinity) use.captured = position;
		this.#add(uses);
	}

	/** Reads code that declares `names`, and keeps those of its cells under `keys`. */
	#scope(
		names: ReadonlySet<string>,
		keys: ReadonlyArray<object>,
		read: () => void,
	): void {
		if (names.size === 0) read();
		else this.#add(this.#resolved(this.#within(read), names, keys));
	}

	#resolved(uses: Uses, names: Iterable<string>, keys: ReadonlyArray<object>): Uses {
		const cells = new Map<string, number>();
		for (const name of names) {
			const use = uses.get(name);
			if (use === undefined) continue;
			uses.delete(name);
			if (use.cell || use.captured < use.written) cells.set(name, use.captured);
		}
		if (cells.size > 0) for (const key of keys) this.#cells.set(key, cells);
		return uses;
	}

	/** Reads code that runs again, in which `fresh` names stand for new variables each time. */
	#loop(position: number, read: () => void, fresh = NO_NAMES): void {
		const uses = this.#within(read);
		for (const [name, use] of uses) {
			if (use.captured === Infinity || use.written === -Infinity || fresh.has(name))
				continue;
			use.cell = true;
			use.captured = Math.min(use.captured, position);
		}
		this.#add(uses);
	}

	/** Reads what `var` declarations are hoisted to. `read` gives the names besides those. */
	#variableScope(read: () => Iterable<string>, keys: ReadonlyArray<object>): void {
		const variables = this.#variables;
		const blockFunctions = this.#blockFunctions;
		this.#variables = new Set();
		this.#blockFunctions = new Set();
		let names: Iterable<string> = [];
		const uses = this.#within(() => {
			names = read();
		});
		const kept: Uses = new Map();
		for (const name of this.#blockFunctions) {
			const use = uses.get(name);
			if (use === undefined) continue;
			// Strict code has no such variable, and then the name belongs further out.
			if (!this.#variables.has(name)) kept.set(name, { ...use });
			use.cell ||= use.captured < Infinity;
		}
		const declared = new Set([...names, ...this.#variables, ...this.#blockFunctions]);
		this.#variables = variables;
		this.#blockFunctions = blockFunctions;
		this.#add(this.#resolved(uses, declared, keys));
		this.#add(kept);
	}

	/** What a function uses of the code around it. */
	#function(
		node:
			| ESTree.FunctionDeclaration
			| ESTree.FunctionExpression
			| ESTree.ArrowFunctionExpression,
	): Uses {
		const { params, body } = node;
		const separate = params.some(hasBindingInitializer);
		const names = new Set(params.flatMap(boundNames));
		if (node.type !== "ArrowFunctionExpression") names.add("arguments").add("this");
		const statements = body?.type === "BlockStatement" ? body.body : undefined;
		const uses = this.#within(() =>
			this.#variableScope(
				() => {
					if (names.has("arguments")) this.#write("arguments", node.start ?? 0);
					for (const param of params) this.#pattern(param, param.end ?? 0);
					if (statements === undefined) this.#visit(body);
					else if (separate)
						this.#variableScope(
							() => this.#body(statements, body?.start ?? 0, "use"),
							[statements],
						);
					else
						for (const name of this.#body(statements, body?.start ?? 0, "use", names))
							names.add(name);
					return names;
				},
				statements === undefined || separate ? [node] : [node, statements],
			),
		);
		// Nothing but the function itself writes to the name of a function expression.
		if (node.type === "FunctionExpression" && node.id) uses.delete(node.id.name);
		return uses;
	}

	/** Has a closure that is made at `createdAt` use what its code does. */
	#capture(uses: Uses, createdAt: number, tied?: Tied): void {
		for (const [name, { written, cell }] of uses) {
			const use = this.#use(name);
			const at = tied?.names.has(name) === true ? tied.at : createdAt;
			use.captured = Math.min(use.captured, at);
			use.cell ||= cell || written > -Infinity;
		}
	}

	/**
	 * Reads the statements of a function or a block. Gives the names that they declare. Their
	 * functions are made at the `start`, where that is `before`, or else ahead of the first
	 * `use`. A function in a block is used where it is declared: sloppy code gives it to a
	 * `var` there. Those that replace what is in `params` are made at the start.
	 */
	#body(
		statements: ReadonlyArray<ESTree.Statement>,
		before: number,
		made: "start" | "use" | "declaration or use",
		params = NO_NAMES,
	): Set<string> {
		const names = new Set(statements.flatMap(lexicalNames));
		const functions = this.#declaredFunctions(statements);
		if (functions.size === 0) {
			this.#visit(statements);
			return names;
		}
		const declarationOrder = new Map<string, number>();
		for (const name of functions.keys()) {
			names.add(name);
			declarationOrder.set(name, declarationOrder.size);
		}
		const waiting = new Map(functions);
		const first = this.#make(
			waiting,
			made === "start"
				? functions.keys()
				: [...params].filter((name) => functions.has(name)),
			before,
			declarationOrder,
		);
		const late = new Map<ESTree.Statement | undefined, ReadonlySet<string>>([
			[undefined, first],
		]);
		for (const statement of statements) {
			const start = statement.start ?? 0;
			const declared = declaredFunction(statement);
			let uses: Uses | undefined;
			if (declared === undefined) uses = this.#within(() => this.#visit(statement));
			else if (made !== "declaration or use") continue;
			const batch = this.#make(
				waiting,
				uses?.keys() ?? [declared!.id!.name],
				start,
				declarationOrder,
			);
			if (batch.size > 0) late.set(statement, batch);
			if (uses) this.#add(uses);
		}
		if (made !== "start") this.#late.set(statements, late);
		return names;
	}

	/** What the functions of a statement list use, by the name that they share. */
	#declaredFunctions(statements: ReadonlyArray<ESTree.Statement>): Map<string, Uses> {
		const functions = new Map<string, Uses>();
		for (const statement of statements) {
			const node = declaredFunction(statement);
			if (node !== undefined) functions.set(node.id!.name, this.#function(node));
		}
		return functions;
	}

	/**
	 * Makes the functions among `names`, and those that they use, right after a position. They
	 * only find each other once the last one is there.
	 */
	#make(
		waiting: Map<string, Uses>,
		names: Iterable<string>,
		after: number,
		declarationOrder?: ReadonlyMap<string, number>,
	): Set<string> {
		const batch = new Map<string, Uses>();
		if (waiting.size === 0) return new Set();
		const take = (found: Iterable<string>) => {
			for (const name of found) {
				const uses = waiting.get(name);
				if (uses === undefined) continue;
				waiting.delete(name);
				batch.set(name, uses);
			}
		};
		take(names);
		for (const uses of batch.values()) take(uses.keys());
		// A statement's unrelated names can change the order in which its use maps merge.
		const made = new Set(
			declarationOrder && batch.size > 1
				? [...batch.keys()].sort(
						(left, right) => declarationOrder.get(left)! - declarationOrder.get(right)!,
					)
				: batch.keys(),
		);
		for (const name of made) {
			this.#write(name, after + 0.5);
			this.#capture(batch.get(name)!, after + 0.25, { names: made, at: after + 0.75 });
		}
		return made;
	}

	#block(
		statements: ReadonlyArray<ESTree.Statement>,
		before: number,
		key: object = statements,
	): void {
		const names = new Set(statements.flatMap(lexicalNames));
		const functions = statements.flatMap(
			(statement) => declaredFunction(statement)?.id?.name ?? [],
		);
		this.#scope(new Set([...names, ...functions]), [key], () => {
			this.#body(statements, before, "declaration or use");
		});
		this.#blocked(functions);
	}

	/** Has sloppy code also give functions of a block to a `var`, which counts as a use. */
	#blocked(functions: ReadonlyArray<string>): void {
		for (const name of functions) {
			this.#blockFunctions.add(name);
			this.#use(name);
		}
	}

	/** Reads a pattern that writes to its names. All count as written once it is done. */
	#pattern(node: ESTree.Node | null, at: number): void {
		switch (node?.type) {
			case undefined:
				return;
			case "Identifier":
				this.#write(node.name, at);
				return;
			case "AssignmentPattern":
				this.#value(node.right!, node.left);
				this.#pattern(node.left, at);
				return;
			case "RestElement":
				this.#pattern(node.argument, at);
				return;
			case "ArrayPattern":
				for (const element of node.elements) this.#pattern(element, at);
				return;
			case "ObjectPattern":
				for (const property of node.properties) {
					if (property.type !== "Property") {
						this.#pattern(property, at);
						continue;
					}
					if (property.computed) this.#visit(property.key);
					this.#pattern(property.value, at);
				}
				return;
			default:
				this.#visit(node);
		}
	}

	/** Reads what `target` is given, which runs ahead of the defaults of a pattern. */
	#value(node: ESTree.Node, target: ESTree.Node): void {
		if (target.type === "ArrayPattern" || target.type === "ObjectPattern")
			this.#ahead(target.start ?? 0, () => this.#visit(node));
		else this.#visit(node);
	}

	#declaration(node: ESTree.VariableDeclaration): void {
		for (const { id, init, end = 0 } of node.declarations) {
			if (node.kind === "var")
				for (const name of boundNames(id)) this.#variables.add(name);
			if (id.type === "Identifier" && isFunctionValue(init))
				this.#capture(this.#function(init), init.start ?? 0, {
					names: new Set([id.name]),
					at: end,
				});
			else if (init) this.#value(init, id);
			if (init || node.kind !== "var") this.#pattern(id, end);
		}
	}

	#visit(node: unknown): void {
		if (Array.isArray(node)) {
			for (const child of node) this.#visit(child);
			return;
		}
		if (node === null || typeof node !== "object" || !("type" in node)) return;
		const syntax = node as ESTree.Node;
		switch (syntax.type) {
			case "Identifier":
				this.#use(syntax.name);
				return;
			case "ThisExpression":
			case "Super":
				this.#use("this");
				return;
			case "Literal":
			case "BreakStatement":
			case "ContinueStatement":
			case "MetaProperty":
				return;
			case "ArrowFunctionExpression":
			case "FunctionExpression":
				this.#capture(this.#function(syntax), syntax.start ?? 0);
				return;
			case "FunctionDeclaration":
				// The body of an `if`, which gets a block of its own.
				this.#block([syntax], syntax.start ?? 0, syntax.id!);
				return;
			case "ClassDeclaration":
			case "ClassExpression":
				this.#class(syntax);
				if (syntax.type === "ClassDeclaration" && syntax.id)
					this.#write(syntax.id.name, syntax.end ?? 0);
				return;
			case "VariableDeclaration":
				this.#declaration(syntax);
				return;
			case "AssignmentExpression":
				this.#pattern(syntax.left, syntax.end ?? 0);
				this.#value(syntax.right, syntax.left);
				return;
			case "UpdateExpression":
				this.#pattern(syntax.argument, syntax.end ?? 0);
				return;
			case "CallExpression":
				this.#visit(syntax.callee);
				this.#visit(syntax.arguments);
				if (syntax.callee.type === "Super") this.#write("this", syntax.end ?? 0);
				return;
			case "MemberExpression":
				this.#visit(syntax.object);
				if (syntax.computed) this.#visit(syntax.property);
				return;
			case "Property":
				if (syntax.computed) this.#visit(syntax.key);
				this.#visit(syntax.value);
				return;
			case "LabeledStatement":
				this.#visit(syntax.body);
				return;
			case "BlockStatement":
				this.#block(syntax.body, syntax.start ?? 0);
				return;
			case "WhileStatement":
			case "DoWhileStatement":
				this.#loop(syntax.start ?? 0, () => {
					this.#visit(syntax.test);
					this.#visit(syntax.body);
				});
				return;
			case "ForStatement":
				this.#for(syntax);
				return;
			case "ForInStatement":
			case "ForOfStatement":
				this.#forEach(syntax);
				return;
			case "SwitchStatement":
				this.#switch(syntax);
				return;
			case "CatchClause": {
				const { param, body } = syntax;
				const names = new Set(param ? boundNames(param) : []);
				this.#scope(names, [syntax], () => {
					if (param) this.#pattern(param, param.end ?? 0);
					this.#visit(body);
				});
				return;
			}
		}
		const fields = syntax as unknown as Record<string, unknown>;
		for (const key in fields) {
			const child = fields[key];
			if (child !== null && typeof child === "object" && key !== "loc")
				this.#visit(child);
		}
	}

	#for(node: ESTree.ForStatement): void {
		const { init, test, update, body } = node;
		const names = new Set(init ? lexicalNames(init) : []);
		this.#scope(names, [node], () => {
			this.#visit(init);
			// A round starts with a copy of its variables, to which the update writes. The
			// closures of the round before keep theirs.
			this.#loop(
				node.start ?? 0,
				() => {
					const tested = this.#within(() => this.#visit(test));
					for (const use of tested.values())
						if (update && use.written > -Infinity) use.written = update.end ?? 0;
					this.#add(tested);
					this.#visit(update);
					this.#visit(body);
				},
				names,
			);
		});
	}

	#forEach(node: ESTree.ForInStatement | ESTree.ForOfStatement): void {
		const { left, right, body, start = 0 } = node;
		const names = new Set(lexicalNames(left));
		// What it walks finds the names of the loop without a value, forever.
		this.#scope(names, [], () => this.#ahead(start, () => this.#visit(right)));
		this.#loop(start, () =>
			this.#scope(names, [node], () => {
				const at = left.end ?? 0;
				if (left.type === "VariableDeclaration")
					for (const { id, init } of left.declarations) {
						if (left.kind === "var")
							for (const name of boundNames(id)) this.#variables.add(name);
						this.#visit(init);
						this.#pattern(id, at);
					}
				else this.#pattern(left, at);
				this.#visit(body);
			}),
		);
	}

	#switch(node: ESTree.SwitchStatement): void {
		const { discriminant, cases } = node;
		const entered = discriminant.end ?? 0;
		this.#visit(discriminant);
		const statements = cases.flatMap(({ consequent }) => consequent);
		const lexical = new Set(statements.flatMap(lexicalNames));
		const functions = statements.flatMap(
			(statement) => declaredFunction(statement)?.id?.name ?? [],
		);
		this.#scope(new Set([...lexical, ...functions]), [node], () => {
			this.#make(this.#declaredFunctions(statements), functions, entered);
			for (const { test, consequent } of cases) {
				const uses = this.#within(() => {
					this.#ahead(entered + 1, () => this.#visit(test));
					for (const statement of consequent)
						if (declaredFunction(statement) === undefined) this.#visit(statement);
				});
				// Another clause can run without the one that declares a name, and only a cell
				// tells that it has no value then.
				const own = new Set(consequent.flatMap(lexicalNames));
				for (const [name, use] of uses)
					if (lexical.has(name) && !own.has(name)) use.cell = true;
				this.#add(uses);
			}
		});
		this.#blocked(functions);
	}

	/**
	 * Reads a class, whose keys all run first. Then come its functions, its value, and at
	 * last what is static.
	 */
	#class(node: ESTree.ClassDeclaration | ESTree.ClassExpression): void {
		const { id, superClass, body, start = 0, end = 0 } = node;
		const names = new Set(id ? [id.name] : []);
		const tied: Tied = { names, at: end };
		this.#scope(names, [node], () => {
			for (const name of names) this.#write(name, end);
			this.#visit(superClass);
			for (const element of body.body) {
				if (element.type === "StaticBlock") {
					this.#member(tied, undefined, () =>
						this.#variableScope(
							() => this.#body(element.body, element.start ?? 0, "use"),
							[element, element.body],
						),
					);
					continue;
				}
				if (element.type !== "MethodDefinition" && element.type !== "PropertyDefinition")
					continue;
				if (element.computed) this.#ahead(start, () => this.#visit(element.key));
				const { value } = element;
				if (element.type === "MethodDefinition")
					this.#capture(this.#function(element.value), start, tied);
				else if (value)
					this.#member(tied, element.static ? undefined : start, () =>
						this.#visit(value),
					);
			}
		});
	}

	/**
	 * Reads code of a class that has its own `this`. The constructor, which is made at
	 * `createdAt`, runs it for each instance, and the class itself runs what is static.
	 */
	#member(tied: Tied, createdAt: number | undefined, read: () => void): void {
		const uses = this.#within(read);
		uses.delete("this");
		if (createdAt !== undefined) {
			this.#capture(uses, createdAt, tied);
			return;
		}
		for (const name of tied.names) {
			const use = uses.get(name);
			if (use !== undefined) use.captured = Math.max(use.captured, tied.at);
		}
		this.#add(uses);
	}
}
