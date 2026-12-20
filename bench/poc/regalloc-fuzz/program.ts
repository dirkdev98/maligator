/**
 * Seeded random programs for differential tests of register allocation. A program
 * is a tree, so a reducer can delete statements and simplify expressions while a
 * mismatch persists; `render` turns it into the JavaScript that every backend and
 * Node run.
 *
 * Every function declares more simultaneously live locals than the allocator has
 * registers and folds them all into its result at the end, so values are spilled
 * and live across the calls, loops, handlers and allocations in between. Loops
 * count a counter the body cannot assign, and every function spends shared `fuel`
 * on entry, so a reduced program still terminates.
 */

export const SIZES = ["small", "medium", "large"] as const;
export type Size = (typeof SIZES)[number];

/** Number representation a value is steered towards: int32, int32 that may overflow, double. */
type Kind = "int" | "num" | "double";
type ParamKind = Kind | "object" | "array";

export type Expr =
	| { kind: "literal"; value: number }
	| { kind: "name"; name: string }
	| { kind: "unary"; op: "-" | "~" | "!"; operand: Expr }
	| { kind: "binary"; op: string; left: Expr; right: Expr }
	| { kind: "conditional"; test: Expr; then: Expr; otherwise: Expr }
	/** `fixed` leading arguments stay as they are, such as a recursion's decreasing depth. */
	| { kind: "call"; callee: string; args: Array<Expr>; fixed: number }
	| { kind: "math"; name: string; args: Array<Expr> }
	| { kind: "field"; object: string; field: string }
	/** A field of `object`, or of null where `test` holds. */
	| { kind: "nullable"; test: Expr; object: string; field: string }
	| { kind: "element"; array: string; index: Expr }
	| { kind: "object"; fields: Array<Expr> }
	| { kind: "array"; items: Array<Expr> }
	/** The value at the head of a list, 0 for an empty one. */
	| { kind: "head"; list: string }
	/** The number a handler caught: thrown as is or as an object's `code`. */
	| { kind: "caught"; name: string }
	| { kind: "text"; text: string };

export interface Case {
	/** Undefined for `default`. */
	test: number | undefined;
	body: Array<Stmt>;
	exits: boolean;
}

export type Stmt =
	| { kind: "declare"; constant: boolean; name: string; init: Expr }
	| { kind: "assign"; target: Expr; value: Expr }
	| { kind: "fold"; value: Expr }
	| { kind: "rotate"; names: Array<string> }
	| { kind: "if"; test: Expr; then: Array<Stmt>; otherwise: Array<Stmt> | undefined }
	| {
			kind: "loop";
			form: "for" | "while" | "do";
			counter: string;
			trips: number;
			body: Array<Stmt>;
	  }
	| { kind: "jump"; test: Expr; jump: "break" | "continue" }
	| { kind: "switch"; discriminant: Expr; cases: Array<Case> }
	| {
			kind: "try";
			body: Array<Stmt>;
			handler: { name: string; body: Array<Stmt> } | undefined;
			finalizer: Array<Stmt> | undefined;
	  }
	| { kind: "throw"; test: Expr; value: Expr; boxed: boolean }
	| { kind: "return"; test: Expr | undefined; value: Expr }
	| { kind: "push"; list: string; value: Expr }
	| { kind: "closure"; name: string; param: string; body: Array<Stmt>; result: Expr }
	/** Top level: prints a labeled value, or what its evaluation threw. */
	| { kind: "print"; label: string; value: Expr };

export interface Func {
	name: string;
	params: Array<string>;
	/** Whether `params[0]` is a depth that a recursive call decreases. */
	recursive: boolean;
	/** What a recursive function returns at depth 0. */
	base: Expr | undefined;
	body: Array<Stmt>;
}

export interface Program {
	seed: number;
	size: Size;
	/** Arguments of the runs, each becoming the program's `input`. */
	inputs: Array<string>;
	fuel: number;
	functions: Array<Func>;
	main: Array<Stmt>;
}

const BOUNDS = {
	small: {
		functions: 3,
		locals: [14, 20],
		statements: [4, 7],
		depth: 2,
		trips: 4,
		calls: 3,
	},
	medium: {
		functions: 5,
		locals: [20, 28],
		statements: [6, 10],
		depth: 3,
		trips: 5,
		calls: 5,
	},
	large: {
		functions: 7,
		locals: [28, 40],
		statements: [9, 14],
		depth: 3,
		trips: 6,
		calls: 7,
	},
} as const;

/**
 * Function entries a run may make before every function returns at once. Even all of
 * them nested stay far from the stack limit of Node and of native frames.
 */
const FUEL = 3000;
const INT_EDGES = [2147483647, -2147483648, 1073741824, 65535, -65536, 0x7fff0000];
const DOUBLE_LITERALS = [0.5, 0.25, 1.5, -0.5, 2.75, -3.125, 0.1, 1e10, -1e-3, 4096.5];

interface Variable {
	readonly name: string;
	readonly kind: Kind;
	readonly assignable: boolean;
}

interface Callee {
	readonly name: string;
	readonly params: ReadonlyArray<ParamKind>;
	readonly recursive: boolean;
}

interface Scope {
	readonly variables: Array<Variable>;
	readonly objects: Array<string>;
	readonly arrays: Array<string>;
	readonly lists: Array<string>;
	readonly caught: Array<string>;
	readonly callees: Array<Callee>;
	/** The function itself when it is recursive, with its depth parameter. */
	readonly self: Callee | undefined;
	loops: number;
	calls: number;
}

class Random {
	#state: number;
	constructor(seed: number) {
		this.#state = seed >>> 0;
	}
	/** An integer in [0, limit). */
	below(limit: number): number {
		this.#state = (this.#state + 0x9e3779b9) >>> 0;
		let mixed = Math.imul(this.#state ^ (this.#state >>> 16), 0x21f0aaad);
		mixed = Math.imul(mixed ^ (mixed >>> 15), 0x735a2d97);
		return ((mixed ^ (mixed >>> 15)) >>> 0) % limit;
	}
	between(low: number, high: number): number {
		return low + this.below(high - low + 1);
	}
	chance(percent: number): boolean {
		return this.below(100) < percent;
	}
	pick<T>(choices: ReadonlyArray<T>): T {
		return choices[this.below(choices.length)]!;
	}
	shuffle<T>(values: Array<T>): Array<T> {
		for (let index = values.length - 1; index > 0; index--) {
			const other = this.below(index + 1);
			[values[index], values[other]] = [values[other]!, values[index]!];
		}
		return values;
	}
	/** One of `choices`, each drawn with its weight. */
	weighted<T>(choices: ReadonlyArray<readonly [number, T]>): T {
		let total = 0;
		for (const [weight] of choices) total += weight;
		let at = this.below(total);
		for (const [weight, choice] of choices) {
			if (at < weight) return choice;
			at -= weight;
		}
		throw new Error("unreachable");
	}
}

const literal = (value: number): Expr => ({ kind: "literal", value });
const name = (text: string): Expr => ({ kind: "name", name: text });
const binary = (op: string, left: Expr, right: Expr): Expr => ({
	kind: "binary",
	op,
	left,
	right,
});
const toInt = (value: Expr): Expr => binary("|", value, literal(0));

/** Generates the program `seed` draws for `size`; the same pair always gives the same program. */
export function generate(seed: number, size: Size): Program {
	const random = new Random(Math.imul(seed, 0x2545f491) ^ SIZES.indexOf(size));
	const bounds = BOUNDS[size];
	let fresh = 0;
	const unique = (prefix: string) => `${prefix}${fresh++}`;

	function intLiteral(): Expr {
		return literal(
			random.weighted([
				[6, () => random.between(-8, 8)],
				[3, () => random.between(100, 5000)],
				[1, () => random.pick(INT_EDGES)],
			])(),
		);
	}
	function doubleLiteral(): Expr {
		return literal(
			random.chance(60)
				? random.pick(DOUBLE_LITERALS)
				: random.between(-64, 64) / 8 + 0.0625,
		);
	}

	function variables(scope: Scope, kind: Kind | undefined): Array<Variable> {
		return scope.variables.filter(
			(variable) => kind === undefined || variable.kind === kind,
		);
	}

	function atom(scope: Scope, kind: Kind): Expr {
		const choices: Array<readonly [number, () => Expr]> = [
			[12, () => (kind === "double" ? doubleLiteral() : intLiteral())],
		];
		const own = variables(scope, kind);
		if (own.length > 0) choices.push([40, () => name(random.pick(own).name)]);
		const any = variables(scope, undefined);
		if (any.length > 0) choices.push([12, () => name(random.pick(any).name)]);
		if (scope.objects.length > 0)
			choices.push(
				[
					8,
					() => ({
						kind: "field",
						object: random.pick(scope.objects),
						field: random.pick(["a", "b", "c"]),
					}),
				],
				// A read of null throws from inside the runtime instead of a throw statement.
				[
					1,
					() => ({
						kind: "nullable",
						test: binary(
							"===",
							binary("&", atomOf(scope, "int"), literal(255)),
							literal(random.below(256)),
						),
						object: random.pick(scope.objects),
						field: random.pick(["a", "b", "c"]),
					}),
				],
			);
		if (scope.arrays.length > 0)
			choices.push([
				8,
				() => ({
					kind: "element",
					array: random.pick(scope.arrays),
					index: atom(scope, "int"),
				}),
			]);
		if (scope.lists.length > 0)
			choices.push([4, () => ({ kind: "head", list: random.pick(scope.lists) })]);
		if (scope.caught.length > 0)
			choices.push([8, () => ({ kind: "caught", name: random.pick(scope.caught) })]);
		choices.push([4, () => name("input")]);
		return random.weighted(choices)();
	}

	/** A variable of `kind`, or the input: an atom that never recurses. */
	function atomOf(scope: Scope, kind: Kind): Expr {
		const own = variables(scope, kind);
		return own.length > 0 && random.chance(90)
			? name(random.pick(own).name)
			: name("input");
	}

	function argument(scope: Scope, kind: ParamKind, depth: number): Expr {
		if (kind === "object")
			return scope.objects.length > 0 && random.chance(70)
				? name(random.pick(scope.objects))
				: {
						kind: "object",
						fields: [
							expression(scope, "int", 0),
							expression(scope, "double", 0),
							atom(scope, "num"),
						],
					};
		if (kind === "array")
			return scope.arrays.length > 0 && random.chance(70)
				? name(random.pick(scope.arrays))
				: {
						kind: "array",
						items: [0, 1, 2, 3].map(() => atom(scope, random.pick(["int", "double"]))),
					};
		// A mismatched kind makes a call site see another representation than the others.
		return expression(
			scope,
			random.chance(10) ? random.pick(["int", "double"]) : kind,
			depth,
		);
	}

	function call(scope: Scope, depth: number): Expr | undefined {
		const options: Array<Callee> = [...scope.callees];
		if (scope.self !== undefined) options.push(scope.self);
		if (options.length === 0 || scope.calls <= 0) return undefined;
		scope.calls--;
		const callee = random.pick(options);
		const args: Array<Expr> = [];
		let fixed = 0;
		// Plain variables in another order than they arrived make the argument moves
		// a permutation, with cycles, of the registers the caller holds them in.
		const permuted = random.chance(35)
			? random.shuffle(scope.variables.slice())
			: undefined;
		callee.params.forEach((kind, index) => {
			if (index === 0 && callee.recursive) {
				if (callee === scope.self) {
					args.push({ kind: "text", text: `n - ${random.between(1, 2)}` });
					fixed = 1;
				} else args.push(literal(random.between(1, 5)));
				return;
			}
			const at = permuted?.findIndex((variable) => variable.kind === kind) ?? -1;
			if (at >= 0) args.push(name(permuted!.splice(at, 1)[0]!.name));
			else args.push(argument(scope, kind, depth - 1));
		});
		return { kind: "call", callee: callee.name, args, fixed };
	}

	function expression(scope: Scope, kind: Kind, depth: number): Expr {
		if (depth <= 0 || random.chance(25)) return atom(scope, kind);
		const next = depth - 1;
		const sub = (as: Kind = kind) => expression(scope, as, next);
		const choices: Array<readonly [number, () => Expr | undefined]> = [];
		if (kind === "int") {
			choices.push(
				[6, () => toInt(binary(random.pick(["+", "-", "*"]), sub(), sub()))],
				[5, () => binary(random.pick(["&", "|", "^"]), sub(), sub())],
				[
					3,
					() => binary(random.pick(["<<", ">>"]), sub(), binary("&", sub(), literal(31))),
				],
				[1, () => toInt(binary(">>>", sub(), literal(random.between(0, 4))))],
				[1, () => ({ kind: "unary", op: "~", operand: sub() })],
				[1, () => ({ kind: "math", name: "imul", args: [sub(), sub()] })],
				[1, () => toInt(binary(random.pick(["/", "%"]), sub("num"), sub()))],
				[1, () => toInt(sub("double"))],
			);
		} else if (kind === "num") {
			choices.push(
				[6, () => binary(random.pick(["+", "-", "*"]), sub("int"), sub())],
				[2, () => binary(">>>", sub("int"), literal(random.between(0, 3)))],
				[1, () => ({ kind: "unary", op: "-", operand: sub() })],
				[
					1,
					() =>
						random.chance(50)
							? { kind: "math", name: "abs", args: [sub()] }
							: { kind: "math", name: random.pick(["max", "min"]), args: [sub(), sub()] },
				],
			);
		} else {
			choices.push(
				[
					5,
					() =>
						binary(
							random.pick(["+", "-", "*"]),
							sub(),
							sub(random.pick(["double", "int"])),
						),
				],
				[2, () => binary("/", sub(), random.chance(80) ? doubleLiteral() : sub())],
				[1, () => binary("%", sub(), sub("int"))],
				[
					2,
					() => ({
						kind: "math",
						name: "sqrt",
						args: [{ kind: "math", name: "abs", args: [sub()] }],
					}),
				],
				[
					2,
					() => ({
						kind: "math",
						name: random.pick(["floor", "ceil", "round", "trunc"]),
						args: [sub()],
					}),
				],
				[1, () => ({ kind: "unary", op: "-", operand: sub() })],
			);
		}
		choices.push(
			[
				2,
				() => ({
					kind: "conditional",
					test: condition(scope, next),
					then: sub(),
					otherwise: sub(),
				}),
			],
			[
				3,
				() => {
					const made = call(scope, depth);
					return made && (kind === "int" ? toInt(made) : made);
				},
			],
		);
		return random.weighted(choices)() ?? atom(scope, kind);
	}

	function condition(scope: Scope, depth: number): Expr {
		if (depth > 0 && random.chance(20))
			return random.chance(50)
				? binary(
						random.pick(["&&", "||"]),
						condition(scope, depth - 1),
						condition(scope, depth - 1),
					)
				: { kind: "unary", op: "!", operand: condition(scope, depth - 1) };
		const kind = random.pick<Kind>(["int", "int", "num", "double"]);
		const left = expression(scope, kind, Math.min(depth, 2));
		if (kind === "int" && random.chance(40))
			return binary(
				random.pick(["===", "!=="]),
				binary("&", left, literal(random.pick([1, 3, 7]))),
				literal(random.between(0, 3)),
			);
		return binary(
			random.pick(["<", "<=", ">", ">=", "===", "!=="]),
			left,
			expression(scope, random.pick<Kind>(["int", "double"]), 1),
		);
	}

	/** A condition that holds about once in `mask + 1` evaluations. */
	function rare(scope: Scope, mask: number): Expr {
		return binary(
			"===",
			binary("&", expression(scope, "int", 1), literal(mask)),
			literal(random.below(mask + 1)),
		);
	}

	/** An assignment that keeps an int variable int32. */
	function assignment(scope: Scope, variable: Variable, depth: number): Stmt {
		const value = expression(scope, variable.kind, depth);
		return {
			kind: "assign",
			target: name(variable.name),
			value: variable.kind === "int" && !isInt(value) ? toInt(value) : value,
		};
	}

	function block(
		scope: Scope,
		count: number,
		depth: number,
		inSwitch: boolean,
	): Array<Stmt> {
		const statements: Array<Stmt> = [];
		const declared: Array<Variable> = [];
		for (let index = 0; index < count; index++) {
			const made = statement(scope, depth, inSwitch);
			statements.push(made);
			if (made.kind === "declare") {
				const variable: Variable = {
					name: made.name,
					kind: isInt(made.init) ? "int" : "double",
					assignable: false,
				};
				scope.variables.push(variable);
				declared.push(variable);
			}
		}
		// Block-scoped temporaries are out of scope after the block.
		for (const variable of declared)
			scope.variables.splice(scope.variables.indexOf(variable), 1);
		return statements;
	}

	/** Statements in a block nested at `depth`, fewer the deeper it is. */
	function nestedCount(depth: number): number {
		return random.between(
			1,
			Math.max(1, Math.ceil(bounds.statements[1] / (bounds.depth - depth + 2))),
		);
	}

	function statement(scope: Scope, depth: number, inSwitch: boolean): Stmt {
		const assignable = scope.variables.filter((variable) => variable.assignable);
		const exprDepth = random.between(1, 3);
		const choices: Array<readonly [number, () => Stmt | undefined]> = [
			[
				24,
				() =>
					assignable.length > 0
						? assignment(scope, random.pick(assignable), exprDepth)
						: undefined,
			],
			[
				8,
				() => {
					const target = random.pick(assignable);
					const made = call(scope, 2);
					if (target === undefined || made === undefined) return undefined;
					return {
						kind: "assign",
						target: name(target.name),
						value: target.kind === "int" ? toInt(made) : made,
					};
				},
			],
			[
				7,
				() => ({
					kind: "fold",
					value: expression(scope, random.pick<Kind>(["int", "double"]), exprDepth),
				}),
			],
			[
				4,
				() => ({
					kind: "declare",
					constant: true,
					name: unique("t"),
					init: expression(scope, random.pick<Kind>(["int", "double"]), exprDepth),
				}),
			],
			[
				4,
				() => {
					const kind = random.pick<Kind>(["int", "num", "double"]);
					const same = assignable.filter((variable) => variable.kind === kind);
					if (same.length < 3) return undefined;
					const names: Array<string> = [];
					const count = random.between(2, Math.min(5, same.length));
					while (names.length < count) {
						const picked = random.pick(same).name;
						if (!names.includes(picked)) names.push(picked);
					}
					return { kind: "rotate", names };
				},
			],
			[
				3,
				() =>
					scope.objects.length > 0
						? {
								kind: "assign",
								target: {
									kind: "field",
									object: random.pick(scope.objects),
									field: random.pick(["a", "b", "c"]),
								},
								value: expression(scope, random.pick<Kind>(["int", "double"]), exprDepth),
							}
						: undefined,
			],
			[
				3,
				() =>
					scope.arrays.length > 0
						? {
								kind: "assign",
								target: {
									kind: "element",
									array: random.pick(scope.arrays),
									index: atom(scope, "int"),
								},
								value: expression(scope, random.pick<Kind>(["int", "double"]), exprDepth),
							}
						: undefined,
			],
			[
				3,
				() =>
					scope.lists.length > 0 && scope.loops > 0
						? {
								kind: "push",
								list: random.pick(scope.lists),
								value: expression(scope, "num", exprDepth),
							}
						: undefined,
			],
			// Growth that leaves int32 after a few iterations, so a loop switches from
			// its int32 version to the double one in the middle, with every local live.
			[
				3,
				() => {
					const growing = assignable.filter((variable) => variable.kind === "num");
					if (growing.length === 0 || scope.loops === 0) return undefined;
					const target = random.pick(growing).name;
					return {
						kind: "assign",
						target: name(target),
						value: binary(
							"+",
							binary("*", name(target), literal(random.pick([3, 257, 65537]))),
							atomOf(scope, "int"),
						),
					};
				},
			],
			[
				2,
				() => ({
					kind: "throw",
					test: rare(scope, 63),
					value: expression(scope, "int", 1),
					boxed: random.chance(50),
				}),
			],
			[
				1,
				() => ({
					kind: "return",
					test: rare(scope, 15),
					value: expression(scope, random.pick<Kind>(["int", "double"]), 1),
				}),
			],
		];
		if (scope.loops > 0)
			choices.push([
				6,
				() => ({
					kind: "jump",
					test: condition(scope, 1),
					jump: inSwitch || random.chance(50) ? "continue" : "break",
				}),
			]);
		if (depth > 0) {
			choices.push(
				[
					9,
					() => ({
						kind: "if",
						test: condition(scope, 2),
						then: block(scope, nestedCount(depth), depth - 1, inSwitch),
						otherwise: random.chance(60)
							? block(scope, nestedCount(depth), depth - 1, inSwitch)
							: undefined,
					}),
				],
				[
					8,
					() => {
						const counter = unique(random.pick(["i", "w", "k"]));
						const form = counter.startsWith("i")
							? "for"
							: counter.startsWith("w")
								? "while"
								: "do";
						const trips = random.between(1, bounds.trips);
						const variable: Variable = { name: counter, kind: "int", assignable: false };
						scope.variables.push(variable);
						scope.loops++;
						const body = block(scope, nestedCount(depth) + 1, depth - 1, false);
						scope.loops--;
						scope.variables.splice(scope.variables.indexOf(variable), 1);
						return { kind: "loop", form, counter, trips, body };
					},
				],
				[
					4,
					() => {
						const count = random.between(2, 4);
						const tests = [0, 1, 2, 3].slice(0, count);
						const cases: Array<Case> = tests.map((test) => ({
							test: random.chance(20) ? undefined : test,
							body: block(scope, nestedCount(depth), depth - 1, true),
							exits: random.chance(70),
						}));
						// One default at most, in whatever position it was drawn.
						let seenDefault = false;
						for (const entry of cases) {
							if (entry.test === undefined && seenDefault) entry.test = 9;
							if (entry.test === undefined) seenDefault = true;
						}
						return {
							kind: "switch",
							discriminant: binary("&", expression(scope, "int", 2), literal(3)),
							cases,
						};
					},
				],
				[
					5,
					() => {
						const body = block(scope, nestedCount(depth) + 1, depth - 1, inSwitch);
						let handler: { name: string; body: Array<Stmt> } | undefined;
						if (random.chance(80)) {
							const caught = unique("e");
							scope.caught.push(caught);
							handler = {
								name: caught,
								body: block(scope, nestedCount(depth), depth - 1, inSwitch),
							};
							scope.caught.pop();
						}
						const finalizer =
							handler === undefined || random.chance(40)
								? block(scope, random.between(1, 2), 0, inSwitch).filter(
										(made) =>
											made.kind !== "jump" &&
											made.kind !== "return" &&
											made.kind !== "throw",
									)
								: undefined;
						return { kind: "try", body, handler, finalizer };
					},
				],
			);
		}
		for (;;) {
			const made = random.weighted(choices)();
			if (made !== undefined) return made;
		}
	}

	const functions: Array<Func> = [];
	const callees: Array<Callee> = [];
	const total = bounds.functions + random.below(2);
	for (let index = 0; index < total; index++) {
		fresh = 0;
		const recursive = index > 0 && random.chance(25);
		const arity = random.weighted<number>([
			[2, random.between(0, 3)],
			[3, random.between(4, 8)],
			[4, random.between(9, 12)],
		]);
		const kinds: Array<ParamKind> = [];
		for (let param = 0; param < arity; param++) {
			kinds.push(
				recursive && param === 0
					? "int"
					: random.weighted<ParamKind>([
							[5, "int"],
							[2, "num"],
							[3, "double"],
							[1, "object"],
							[1, "array"],
						]),
			);
		}
		if (recursive && kinds.length === 0) kinds.push("int");
		const params = kinds.map((_, param) =>
			recursive && param === 0 ? "n" : `p${param}`,
		);
		const self: Callee | undefined = recursive
			? { name: `f${index}`, params: kinds, recursive }
			: undefined;
		const scope: Scope = {
			variables: [],
			objects: [],
			arrays: [],
			lists: [],
			caught: [],
			callees: [...callees],
			self,
			loops: 0,
			calls: bounds.calls,
		};
		kinds.forEach((kind, param) => {
			if (kind === "object") scope.objects.push(params[param]!);
			else if (kind === "array") scope.arrays.push(params[param]!);
			else
				scope.variables.push({
					name: params[param]!,
					kind,
					assignable: !(recursive && param === 0),
				});
		});

		const body: Array<Stmt> = [];
		const locals: Array<Variable> = [];
		const localCount = random.between(bounds.locals[0], bounds.locals[1]);
		for (let local = 0; local < localCount; local++) {
			const kind = random.weighted<Kind>([
				[9, "int"],
				[4, "num"],
				[7, "double"],
			]);
			const variable: Variable = { name: `v${local}`, kind, assignable: true };
			// An initializer that reads a parameter or the input cannot fold to a constant.
			let init = expression(scope, kind, random.between(1, 2));
			if (!readsName(init))
				init = binary(random.pick(["+", "-", "^"]), init, atom(scope, kind));
			if (!readsName(init)) init = binary("+", init, name("input"));
			body.push({
				kind: "declare",
				constant: false,
				name: variable.name,
				init: kind === "int" && !isInt(init) ? toInt(init) : init,
			});
			scope.variables.push(variable);
			locals.push(variable);
		}
		for (let made = random.below(3); made > 0; made--) {
			const object = `o${made}`;
			body.push({
				kind: "declare",
				constant: true,
				name: object,
				init: {
					kind: "object",
					fields: [
						expression(scope, "int", 1),
						expression(scope, "double", 1),
						expression(scope, "num", 1),
					],
				},
			});
			scope.objects.push(object);
		}
		for (let made = random.below(3); made > 0; made--) {
			const array = `r${made}`;
			body.push({
				kind: "declare",
				constant: true,
				name: array,
				init: {
					kind: "array",
					items: [0, 1, 2, 3].map(() => atom(scope, random.pick(["int", "double"]))),
				},
			});
			scope.arrays.push(array);
		}
		if (random.chance(50)) {
			body.push({
				kind: "declare",
				constant: false,
				name: "l0",
				init: { kind: "text", text: "null" },
			});
			scope.lists.push("l0");
		}
		for (let made = random.below(3); made > 0; made--) {
			const captured = locals.filter((variable) => variable.kind !== "num");
			if (captured.length === 0) break;
			const target = random.pick(captured);
			const param = `x${made}`;
			const closureScope: Scope = {
				...scope,
				variables: [target, { name: param, kind: "int", assignable: false }],
				callees: [],
				self: undefined,
				loops: 0,
				calls: 0,
			};
			const closure = `c${made}`;
			body.push({
				kind: "closure",
				name: closure,
				param,
				body: [assignment(closureScope, target, 2)],
				result: expression(closureScope, target.kind, 1),
			});
			scope.callees.push({ name: closure, params: ["int"], recursive: false });
		}

		body.push(
			...block(
				scope,
				random.between(bounds.statements[0], bounds.statements[1]),
				bounds.depth,
				false,
			),
		);
		for (const local of locals) body.push({ kind: "fold", value: name(local.name) });
		for (const object of scope.objects)
			body.push({
				kind: "fold",
				value: binary(
					"+",
					{ kind: "field", object, field: "a" },
					{ kind: "field", object, field: "b" },
				),
			});
		for (const array of scope.arrays)
			body.push({
				kind: "fold",
				value: { kind: "element", array, index: literal(random.below(4)) },
			});
		for (const list of scope.lists)
			body.push({ kind: "fold", value: { kind: "head", list } });
		const doubles = locals.filter((variable) => variable.kind === "double");
		body.push({
			kind: "return",
			test: undefined,
			value:
				doubles.length > 0 && random.chance(50)
					? binary("+", name("acc"), name(random.pick(doubles).name))
					: name("acc"),
		});

		const func: Func = {
			name: `f${index}`,
			params,
			recursive,
			base: undefined,
			body,
		};
		if (recursive) {
			// The base case may only read parameters, which hold values before any local does.
			const parameterScope: Scope = {
				...scope,
				variables: scope.variables.filter((variable) => params.includes(variable.name)),
				objects: scope.objects.filter((object) => params.includes(object)),
				arrays: scope.arrays.filter((array) => params.includes(array)),
				lists: [],
				caught: [],
				calls: 0,
			};
			func.base = expression(parameterScope, "int", 1);
		}
		functions.push(func);
		callees.push({ name: func.name, params: kinds, recursive });
	}

	const mainScope: Scope = {
		variables: [],
		objects: [],
		arrays: [],
		lists: [],
		caught: [],
		callees: [],
		self: undefined,
		loops: 0,
		calls: 0,
	};
	const main: Array<Stmt> = [];
	const entries = callees.slice(-random.between(2, 3));
	if (random.chance(40)) entries.unshift(random.pick(callees));
	for (const callee of entries) {
		const args = callee.params.map((kind, index) => {
			if (index === 0 && callee.recursive) return literal(random.between(2, 6));
			if (kind === "object" || kind === "array") return argument(mainScope, kind, 1);
			const scale = kind === "double" ? doubleLiteral() : literal(random.between(-9, 9));
			const sum = binary(
				"+",
				binary("*", name("input"), scale),
				kind === "double" ? doubleLiteral() : intLiteral(),
			);
			return kind === "int" ? toInt(sum) : sum;
		});
		main.push({
			kind: "print",
			label: callee.name,
			value: { kind: "call", callee: callee.name, args, fixed: 0 },
		});
	}
	return {
		seed,
		size,
		inputs: [String(random.between(-40, 40)), `${random.between(-40, 40)}.5`],
		fuel: FUEL,
		functions,
		main,
	};
}

function readsName(value: Expr): boolean {
	switch (value.kind) {
		case "name":
		case "field":
		case "nullable":
		case "element":
		case "head":
		case "caught":
			return true;
		case "unary":
			return readsName(value.operand);
		case "binary":
			return readsName(value.left) || readsName(value.right);
		case "conditional":
			return readsName(value.test) || readsName(value.then) || readsName(value.otherwise);
		case "call":
		case "math":
			return value.args.some(readsName);
		case "object":
			return value.fields.some(readsName);
		case "array":
			return value.items.some(readsName);
		default:
			return false;
	}
}

/** Whether `value` is an int32 by its outermost operator. */
function isInt(value: Expr): boolean {
	if (value.kind === "literal")
		return (
			Number.isInteger(value.value) &&
			(value.value | 0) === value.value &&
			!Object.is(value.value, -0)
		);
	if (value.kind === "binary") return ["|", "&", "^", "<<", ">>"].includes(value.op);
	if (value.kind === "unary") return value.op === "~";
	return value.kind === "math" && value.name === "imul";
}

function number(value: number): string {
	const text = Object.is(value, -0) ? "-0" : String(value);
	return value < 0 || Object.is(value, -0) ? `(${text})` : text;
}

export function renderExpr(expr: Expr): string {
	switch (expr.kind) {
		case "literal":
			return number(expr.value);
		case "name":
			return expr.name;
		case "unary":
			return `(${expr.op}${renderExpr(expr.operand)})`;
		case "binary":
			return `(${renderExpr(expr.left)} ${expr.op} ${renderExpr(expr.right)})`;
		case "conditional":
			return `(${renderExpr(expr.test)} ? ${renderExpr(expr.then)} : ${renderExpr(expr.otherwise)})`;
		case "call":
			return `${expr.callee}(${expr.args.map(renderExpr).join(", ")})`;
		case "math":
			return `Math.${expr.name}(${expr.args.map(renderExpr).join(", ")})`;
		case "field":
			return `${expr.object}.${expr.field}`;
		case "nullable":
			return `(${renderExpr(expr.test)} ? null : ${expr.object}).${expr.field}`;
		case "element":
			return `${expr.array}[${renderExpr(expr.index)} & 3]`;
		case "object":
			return `{ a: ${renderExpr(expr.fields[0]!)}, b: ${renderExpr(expr.fields[1]!)}, c: ${renderExpr(expr.fields[2]!)} }`;
		case "array":
			return `[${expr.items.map(renderExpr).join(", ")}]`;
		case "head":
			return `(${expr.list} === null ? 0 : ${expr.list}.value)`;
		case "caught":
			return `(typeof ${expr.name} === "object" ? ${expr.name}.code : ${expr.name})`;
		case "text":
			return expr.text;
	}
}

function renderBlock(statements: ReadonlyArray<Stmt>, indent: string): string {
	return statements.map((statement) => renderStmt(statement, indent)).join("");
}

function braces(statements: ReadonlyArray<Stmt>, indent: string): string {
	return `{\n${renderBlock(statements, `${indent}\t`)}${indent}}`;
}

function renderStmt(statement: Stmt, indent: string): string {
	const line = (text: string) => `${indent}${text}\n`;
	switch (statement.kind) {
		case "declare":
			return line(
				`${statement.constant ? "const" : "let"} ${statement.name} = ${renderExpr(statement.init)};`,
			);
		case "assign":
			return line(`${renderExpr(statement.target)} = ${renderExpr(statement.value)};`);
		case "fold":
			// acc * 31 stays below 2 ** 36, so the sum is exact before ToInt32.
			return line(
				`acc = (acc * 31 + ((${renderExpr(statement.value)}) * 4096 | 0)) | 0;`,
			);
		case "rotate": {
			const [first, ...rest] = statement.names;
			const moves = rest.map(
				(next, index) => `${index === 0 ? first : rest[index - 1]} = ${next};`,
			);
			return line(
				`{ const swap = ${first}; ${moves.join(" ")} ${statement.names.at(-1)} = swap; }`,
			);
		}
		case "if":
			return line(
				`if (${renderExpr(statement.test)}) ${braces(statement.then, indent)}${statement.otherwise ? ` else ${braces(statement.otherwise, indent)}` : ""}`,
			);
		case "loop": {
			const { counter, trips } = statement;
			const body = braces(statement.body, indent);
			if (statement.form === "for")
				return line(
					`for (let ${counter} = 0; ${counter} < ${trips}; ${counter}++) ${body}`,
				);
			if (statement.form === "while")
				return (
					line(`let ${counter} = ${trips};`) + line(`while (${counter}-- > 0) ${body}`)
				);
			return (
				line(`let ${counter} = ${trips};`) + line(`do ${body} while (--${counter} > 0);`)
			);
		}
		case "jump":
			return line(`if (${renderExpr(statement.test)}) ${statement.jump};`);
		case "switch": {
			const cases = statement.cases.map(
				(entry) =>
					`${indent}\t${entry.test === undefined ? "default:" : `case ${entry.test}:`} ${braces(entry.body, `${indent}\t`)}${entry.exits ? " break;" : ""}\n`,
			);
			return (
				line(`switch (${renderExpr(statement.discriminant)}) {`) +
				cases.join("") +
				line("}")
			);
		}
		case "try": {
			let text = `try ${braces(statement.body, indent)}`;
			if (statement.handler)
				text += ` catch (${statement.handler.name}) ${braces(statement.handler.body, indent)}`;
			if (statement.finalizer) text += ` finally ${braces(statement.finalizer, indent)}`;
			return line(text);
		}
		case "throw": {
			const value = renderExpr(statement.value);
			return line(
				`if (${renderExpr(statement.test)}) throw ${statement.boxed ? `{ code: ${value} }` : value};`,
			);
		}
		case "return":
			return line(
				statement.test === undefined
					? `return ${renderExpr(statement.value)};`
					: `if (${renderExpr(statement.test)}) return ${renderExpr(statement.value)};`,
			);
		case "push":
			return line(
				`${statement.list} = { value: ${renderExpr(statement.value)}, next: ${statement.list} };`,
			);
		case "closure":
			return (
				line(`const ${statement.name} = (${statement.param}) => {`) +
				renderBlock(statement.body, `${indent}\t`) +
				line(`\treturn ${renderExpr(statement.result)};`) +
				line("};")
			);
		case "print": {
			const label = JSON.stringify(statement.label);
			return line(
				`try { console.log(${label}, ${renderExpr(statement.value)}); } catch (error) { console.log(${label}, "threw", typeof error === "object" ? error.code : error); }`,
			);
		}
	}
}

export function renderFunction(func: Func): string {
	const guard = func.recursive
		? `if (--fuel < 0 || n <= 0) return ${renderExpr(func.base!)};`
		: "if (--fuel < 0) return 1;";
	return `function ${func.name}(${func.params.join(", ")}) {\n\t${guard}\n\tlet acc = 0;\n${renderBlock(func.body, "\t")}}\n`;
}

export function render(program: Program): string {
	return [
		`// regalloc-fuzz seed ${program.seed} size ${program.size}\n`,
		"const input = Number(process.argv[2]);\n",
		`let fuel = ${program.fuel};\n`,
		...program.functions.map(renderFunction),
		renderBlock(program.main, ""),
	].join("");
}
