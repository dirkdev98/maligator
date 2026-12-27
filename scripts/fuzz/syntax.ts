/** Reproducible choices: the same seed gives the same program on every machine. */
export class Choices {
	#state: number;

	constructor(seed: number) {
		// Seeds next to each other would otherwise start with the same choices.
		let mixed = Math.imul(seed ^ (seed >>> 16) ^ 0x9e3779b9, 0x85ebca6b);
		mixed = Math.imul(mixed ^ (mixed >>> 13), 0xc2b2ae35);
		this.#state = mixed ^ (mixed >>> 16) || 1;
	}

	below(bound: number): number {
		let state = this.#state;
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		this.#state = state;
		return Math.floor(((state >>> 0) / 4294967296) * bound);
	}

	chance(share: number): boolean {
		return this.below(1000) < share * 1000;
	}

	of<T>(options: ReadonlyArray<T>): T {
		return options[this.below(options.length)]!;
	}

	/** One of the makers, each as often as its weight says. */
	weighted<T>(options: ReadonlyArray<readonly [number, T]>): T {
		let left = this.below(options.reduce((sum, [weight]) => sum + weight, 0));
		for (const [weight, option] of options) {
			left -= weight;
			if (left < 0) return option;
		}
		return options.at(-1)![1];
	}
}

export const PROGRAM_GOALS = ["module", "commonjs", "sloppy", "strict"] as const;
export type ProgramGoal = (typeof PROGRAM_GOALS)[number];

export interface ProgramShape {
	readonly goal: ProgramGoal;
	readonly isTyped: boolean;
	/** How many statements and expressions it may have, about. */
	readonly size: number;
	/** What its functions may be, for comparisons that look at one kind of code. */
	readonly withClasses: boolean;
	readonly withSuspension: boolean;
	readonly withDynamicScope: boolean;
	/** Whether it loads modules by more than imports and `require`, which only files can. */
	readonly withLoaders: boolean;
	/** Whether it has constants, and objects of them, that code may read before it runs. */
	readonly withConstants: boolean;
}

interface Scope {
	readonly lexical: Set<string>;
	/** Also those of blocks in it, as a `var` passes every scope on its way to the function. */
	readonly variables: Set<string>;
	readonly around: Scope | undefined;
	readonly isFunction: boolean;
}

interface Place {
	readonly scope: Scope;
	readonly isStrict: boolean;
	readonly isAsync: boolean;
	readonly isGenerator: boolean;
	readonly isProgram: boolean;
	readonly returns: boolean;
	readonly breaks: boolean;
	readonly continues: boolean;
	readonly labels: ReadonlyArray<string>;
	readonly hasArguments: boolean;
	readonly hasNewTarget: boolean;
	readonly hasSuper: boolean;
	readonly callsSuper: boolean;
	readonly privates: ReadonlyArray<string>;
}

const PLAIN_NAMES = ["a", "b", "c", "d", "e"];
/** Names that some rule treats in its own way. */
const SPECIAL_NAMES = [
	"arguments",
	"eval",
	"undefined",
	"require",
	"module",
	"exports",
	"Array",
	"Object",
	"Math",
	"async",
	"of",
	"let",
	"static",
	"yield",
	"await",
	"get",
	"set",
	"globalThis",
	"NaN",
	"type",
	"as",
	"__proto__",
];
const RESERVED_WHEN_STRICT = new Set(["arguments", "eval", "let", "static", "yield"]);
const KEYS = ["p", "q", "length", "a", "b", "next", "constructor", "prototype", "name"];
const BINARY = ["+", "-", "*", "/", "%", "|", "&", "^", "<<", ">>", ">>>"];
const COMPARISONS = ["<", ">", "<=", ">=", "==", "!=", "===", "!==", "in", "instanceof"];
const ASSIGNMENTS = ["=", "=", "=", "+=", "-=", "*=", "|=", ">>>=", "**="];
const LOGICAL_ASSIGNMENTS = ["&&=", "||=", "??="];
const LITERALS = [
	"0",
	"1",
	"5",
	"-1",
	"1.5",
	"2147483648",
	'"s"',
	'"length"',
	'""',
	"null",
	"undefined",
	"true",
	"false",
	"1n",
	"/r/g",
	"`t`",
	"NaN",
];
/** Keys of constant objects: names, places in a list, and numbers that are written as a name too. */
const CONSTANT_KEYS = [
	"a",
	"b",
	"p",
	"length",
	'"a"',
	'"p"',
	"0",
	"1",
	'"0"',
	"0x1",
	"1.5",
	".5",
	'"0.5"',
	"1e309",
	"Infinity",
	"NaN",
	'"-1"',
	"__proto__",
	"toString",
];
const TYPES = [
	"number",
	"string",
	"any",
	"unknown",
	"Array<number>",
	"{ p: string; q?: number }",
	"(a: number) => void",
	"[number, string?]",
	'"s" | 1',
	"readonly string[]",
	"typeof globalThis",
	"T extends infer U ? U : never",
	"`t${string}`",
	"asserts a is string",
	"new () => object",
];
const KNOWN = [
	"Math.random = b",
	"Math.max(a, b)",
	"Object.keys(a)",
	"Object.defineProperty(a, 'p', b)",
	"Object.assign(a, b)",
	"Array.prototype.slice.call(arguments)",
	"[].slice.call(arguments, 1)",
	"Array.isArray(a)",
	"a.push(b)",
	"a.map((a) => a)",
	"a.forEach((b) => a)",
	"String(a)",
	"Number(a)",
	"Symbol.iterator",
	"Promise.resolve(a)",
	"a.apply(this, arguments)",
	"a.call(this, b)",
	"process.env.A",
	"process.getBuiltinModule('fs')",
	"globalThis.a",
	"new Map([[a, b]])",
	"JSON.stringify(a)",
	"Function('a', 'return a')",
	"new URL('./x.js', a)",
];

/** Requests that loader programs make: of the modules that load others, of files and of a package. */
const REQUESTS = [
	"node:module",
	"module",
	"loader-kit",
	"node:process",
	"#runtime",
	"node:fs",
	"node:worker_threads",
	"./y.cjs",
	"./y.js",
	"crew",
];
const LOADER_REQUESTS = REQUESTS.slice(0, 5);

/** Random programs of the whole language, with so few names that their scopes meet. */
export function writeProgram(choices: Choices, shape: ProgramShape): string {
	return new ProgramWriter(choices, shape).program();
}

class ProgramWriter {
	readonly #choices: Choices;
	readonly #shape: ProgramShape;
	readonly #names: ReadonlyArray<string>;
	readonly #exported = new Set<string>();
	#left: number;
	#labels = 0;
	#embeds = false;

	constructor(choices: Choices, shape: ProgramShape) {
		this.#choices = choices;
		this.#shape = shape;
		this.#left = shape.size;
		const count = 2 + choices.below(3);
		const names = PLAIN_NAMES.slice(0, count);
		if (choices.chance(0.35)) names[choices.below(count)] = choices.of(SPECIAL_NAMES);
		if (choices.chance(0.1)) names.push(choices.of(SPECIAL_NAMES));
		this.#names = names;
	}

	program(): string {
		const { goal } = this.#shape;
		const isModule = goal === "module";
		const place: Place = {
			scope: scopeIn(undefined, true),
			isStrict: goal === "module" || goal === "strict",
			isAsync: isModule && this.#shape.withSuspension,
			isGenerator: false,
			isProgram: true,
			returns: goal === "commonjs",
			breaks: false,
			continues: false,
			labels: [],
			hasArguments: goal === "commonjs",
			hasNewTarget: goal === "commonjs",
			hasSuper: false,
			callsSuper: false,
			privates: [],
		};
		const body: Array<string> = [];
		if (!isModule && this.#choices.chance(0.04)) body.push('"use strict";');
		if (isModule && this.#shape.withLoaders && this.#choices.chance(0.25)) {
			this.#embeds = true;
			body.push(
				'import { embedDirectory, embedFile as file } from "maligator:assets";',
				'import * as assets from "maligator:assets";',
			);
		}
		do body.push(this.#programItem(place));
		while (this.#left > 0 && body.length < 12);
		return body.join("\n");
	}

	#programItem(place: Place): string {
		const { goal } = this.#shape;
		if (this.#shape.withLoaders && this.#choices.chance(0.35))
			return this.#loaderItem(place);
		if (this.#shape.withConstants && this.#choices.chance(0.6))
			return this.#constantItem(place);
		if (goal === "module" && this.#choices.chance(0.3)) return this.#moduleItem(place);
		if (goal === "commonjs" && this.#choices.chance(0.2))
			return this.#commonJsItem(place);
		return this.#statement(place, true);
	}

	#moduleItem(place: Place): string {
		const choices = this.#choices;
		const file = `"./${choices.of(["x", "y"])}.js"`;
		const exported = () => {
			const name = choices.of([...this.#names, "p", "q", "r"]);
			if (this.#exported.has(name) && !choices.chance(0.03)) return undefined;
			this.#exported.add(name);
			return name;
		};
		return choices.weighted<() => string>([
			[2, () => `import ${this.#lexicalName(place)} from ${file};`],
			[2, () => `import * as ${this.#lexicalName(place)} from ${file};`],
			[
				2,
				() =>
					`import { ${choices.of(["p", "default"])} as ${this.#lexicalName(place)} } from ${file};`,
			],
			[1, () => `import ${file};`],
			[
				2,
				() => {
					const name = this.#lexicalName(place);
					return `import { ${name} } from ${file};`;
				},
			],
			[
				3,
				() => {
					const known = [...place.scope.lexical, ...place.scope.variables];
					const local = known.length > 0 ? choices.of(known) : this.#name(place);
					const name = exported();
					return name === undefined ? ";" : `export { ${local} as ${name} };`;
				},
			],
			[
				1,
				() => {
					const name = exported();
					return name === undefined ? ";" : `export { p as ${name} } from ${file};`;
				},
			],
			[1, () => `export * from ${file};`],
			[
				1,
				() => {
					const name = exported();
					return name === undefined ? ";" : `export * as ${name} from ${file};`;
				},
			],
			[
				3,
				() => {
					if (this.#exported.has("default") && !choices.chance(0.03)) return ";";
					this.#exported.add("default");
					return choices.weighted<() => string>([
						[3, () => `export default ${this.#assignment(place)};`],
						[2, () => `export default ${this.#function(place, "expression")}`],
						[
							this.#shape.withClasses ? 2 : 0,
							() => `export default ${this.#class(place, true)}`,
						],
					])();
				},
			],
			[
				5,
				() => {
					const before = new Set([...place.scope.lexical, ...place.scope.variables]);
					const text = this.#declaration(place);
					const added = [...place.scope.lexical, ...place.scope.variables].filter(
						(name) => !before.has(name),
					);
					if (added.length === 0 || added.some((name) => this.#exported.has(name)))
						return text;
					for (const name of added) this.#exported.add(name);
					return `export ${text}`;
				},
			],
			[1, () => `(${this.#operand(place)}, import.meta.url);`],
			[1, () => `import(${file}).then((${this.#name(place)}) => ${this.#name(place)});`],
		])();
	}

	#loaderItem(place: Place): string {
		const choices = this.#choices;
		const isModule = this.#shape.goal === "module";
		const file = JSON.stringify(choices.of(LOADER_REQUESTS));
		const kind = choices.of(["const", "const", "let", "var"]);
		const name = () =>
			kind === "var" ? this.#variableName(place) : this.#lexicalName(place);
		const taken = () =>
			choices.of([
				() => name(),
				() => `{ createRequire: ${name()} }`,
				() => `{ getBuiltinModule: ${name()} }`,
				() => `{ default: ${name()} }`,
			])();
		const made = () => `${kind} ${name()} = ${this.#loading(place)};`;
		if (isModule)
			return choices.of<() => string>([
				() => `import { createRequire as ${this.#lexicalName(place)} } from ${file};`,
				() => `import { getBuiltinModule as ${this.#lexicalName(place)} } from ${file};`,
				() => `import ${this.#lexicalName(place)} from ${file};`,
				() => `import * as ${this.#lexicalName(place)} from ${file};`,
				() => `export { ${choices.of(["createRequire", "Module"])} as p } from ${file};`,
				() => `export * from ${file};`,
				() => `${kind} ${taken()} = await import(${file});`,
				made,
				made,
				() => `export ${made()}`,
			])();
		return choices.of<() => string>([
			() => `${kind} ${taken()} = require(${file});`,
			() => `exports.p = ${this.#loading(place)};`,
			made,
			made,
		])();
	}

	/** A constant, a use of one from a function, or what makes it none after all. */
	#constantItem(place: Place): string {
		const choices = this.#choices;
		const isModule = this.#shape.goal === "module";
		const known = [...place.scope.lexical, ...place.scope.variables];
		const name = known.length > 0 ? choices.of(known) : this.#name(place);
		const read = () => {
			const key = choices.of(CONSTANT_KEYS);
			return `${name}${/^[a-z_]+$/i.test(key) && choices.chance(0.8) ? `.${key}` : `[${key}]`}`;
		};
		return choices.weighted<() => string>([
			[
				8,
				() => {
					const kind = choices.of(["const", "const", "let", "var"]);
					const value = this.#constant(place, 2);
					const before = new Set(this.#exported);
					const declared =
						kind === "var" ? this.#variableName(place) : this.#lexicalName(place);
					this.#exported.add(declared);
					const isExported = isModule && !before.has(declared) && choices.chance(0.4);
					if (this.#shape.isTyped && choices.chance(0.2))
						return `${isExported ? "export " : ""}enum ${declared} { ${this.#members(place)} }`;
					return `${isExported ? "export " : ""}${kind} ${declared} = ${value};`;
				},
			],
			[3, () => `function ${this.#lexicalName(place)}() { return ${read()}; }`],
			[2, () => `${this.#name(place)}(() => ${read()});`],
			[1, () => `${this.#name(place)}(${read()});`],
			[1, () => `${name} = ${this.#constant(place, 1)};`],
			[1, () => `(() => { ${name} = ${this.#constant(place, 1)}; })();`],
			[1, () => `${read()} = ${this.#constant(place, 1)};`],
			[0.5, () => `[${name}] = [${this.#constant(place, 1)}];`],
			[0.5, () => `delete ${read()};`],
			[0.5, () => `var ${this.#variableName(place)};`],
			[0.5, () => `for (${name} of []);`],
			[isModule ? 0.5 : 0, () => `export default ${name};`],
			[1, () => this.#statement(place, true)],
		])();
	}

	/** What code can know before the program runs, or nearly so. */
	#constant(place: Place, depth: number): string {
		const choices = this.#choices;
		const part = () => this.#constant(place, depth - 1);
		if (depth <= 0) return choices.chance(0.6) ? choices.of(LITERALS) : this.#name(place);
		const object = () => {
			const items = Array.from({ length: 1 + choices.below(4) }, () =>
				choices.weighted([
					[12, `${choices.of(CONSTANT_KEYS)}: ${part()}`],
					[1, `${choices.of(CONSTANT_KEYS)}() { return ${part()}; }`],
					[0.5, `get ${choices.of(CONSTANT_KEYS)}() { return ${part()}; }`],
					[0.5, `[${part()}]: ${part()}`],
					[0.5, this.#name(place).replace(/^(?:arguments|eval)$/, "a")],
				]),
			);
			return `{ ${items.join(", ")} }`;
		};
		return choices.weighted<() => string>([
			[6, object],
			[2, () => `Object.freeze(${object()})`],
			[4, part],
			[1, () => `${part()} ${choices.of([...BINARY, ...COMPARISONS])} ${part()}`],
			[1, () => `(${part()} ? ${part()} : ${part()})`],
			[1, () => `${choices.of(["!", "~", "typeof ", "void ", "- "])}${part()}`],
			[1, () => `[${part()}, ${part()}]`],
			[1, () => `(() => ${part()})`],
			[1, () => `\`t${"$"}{${part()}}\``],
		])();
	}

	#members(place: Place): string {
		const count = 1 + this.#choices.below(3);
		return Array.from({ length: count }, () => {
			const name = this.#choices.of(["A", "B", "p", '"q"', '"0"']);
			return this.#choices.chance(0.6)
				? `${name} = ${this.#choices.of(["1", "-1", "1.5", '"s"', "A", "A | 2", "p.length", this.#name(place)])}`
				: name;
		}).join(", ");
	}

	/** An expression that can make a loader, hand it on or load with it. */
	#loading(place: Place): string {
		const choices = this.#choices;
		const isModule = this.#shape.goal === "module";
		const a = this.#name(place);
		const request = choices.chance(0.2)
			? this.#name(place)
			: JSON.stringify(choices.of(REQUESTS));
		const base = isModule
			? choices.of(["import.meta.url", '"/x.js"', "b"])
			: "__filename";
		if (this.#embeds && choices.chance(0.6))
			return choices.weighted([
				[8, () => 'embedDirectory("./public")'],
				[8, () => 'file("./a.txt")'],
				[4, () => 'assets.embedFile("./a.txt")'],
				[2, () => 'assets.embedDirectory("./public", { dot: true })'],
				[2, () => 'embedDirectory("./public", { include: ["*.css"], exclude: [] })'],
				[2, () => 'file(`./a.txt`, { build: { command: ["make"] } })'],
				// None of these is one that a build can do.
				[0.1, () => choices.of(["file", "assets", `file(${a})`, 'file?.("./a.txt")'])],
			])();
		return choices.of([
			`${a}(${base})`,
			`${a}(${base})(${request})`,
			`${a}.createRequire(${base})`,
			`${a}.default.createRequire(${base})`,
			`${a}(${request})`,
			`${a}(${request})`,
			`${a}.resolve(${request})`,
			`${a}.getBuiltinModule(${request})`,
			`${a}.getBuiltinModule`,
			`process.getBuiltinModule(${request})`,
			`import(${request})`,
			`(${a} || ${this.#name(place)})`,
			`({ p: ${a} })`,
			`new Worker(new URL(${request}, ${base}))`,
			`new Worker(${a}.resolve(${request}))`,
			isModule ? `import.meta.resolve(${request})` : `require(${request})`,
			isModule ? "import.meta" : `require.resolve(${request})`,
			isModule ? `new URL(${request}, import.meta.url)` : "require",
			isModule ? a : "module.require",
		]);
	}

	#commonJsItem(place: Place): string {
		const choices = this.#choices;
		const file = `"./${choices.of(["x", "y"])}.cjs"`;
		return choices.of<() => string>([
			() => `const ${this.#lexicalName(place)} = require(${file});`,
			() => `var ${this.#variableName(place)} = require(${file});`,
			() => `const { ${this.#lexicalName(place)} } = require(${file});`,
			() => `module.exports = ${this.#assignment(place)};`,
			() => `exports.${choices.of(KEYS)} = ${this.#assignment(place)};`,
			() => `module.exports.${choices.of(KEYS)} = ${this.#assignment(place)};`,
			() => `module.require(${file});`,
			() => `Object.defineProperty(exports, "__esModule", { value: true });`,
			() => `if (${this.#expression(place)}) require(${file});`,
			() => `module.exports = { ${this.#name(place)}, p: require(${file}) };`,
		])();
	}

	#name(place: Place): string {
		const { of } = { of: <T>(options: ReadonlyArray<T>) => this.#choices.of(options) };
		if (place.hasArguments && this.#choices.chance(0.05)) return "arguments";
		const name = of(this.#names);
		return this.#mayUse(place, name) || this.#choices.chance(0.01)
			? name
			: of(PLAIN_NAMES);
	}

	#mayUse(place: Place, name: string): boolean {
		if (name === "await") return !place.isAsync && this.#shape.goal !== "module";
		if (name === "yield") return !place.isGenerator && !place.isStrict;
		if (name === "arguments") return place.hasArguments || !place.isStrict;
		return !place.isStrict || name === "eval" || !RESERVED_WHEN_STRICT.has(name);
	}

	#bindable(place: Place, isFree: (name: string) => boolean): string {
		const isBindable = (name: string) =>
			this.#mayUse(place, name) &&
			(!place.isStrict || !RESERVED_WHEN_STRICT.has(name)) &&
			isFree(name);
		const drawn = this.#choices.of(this.#names);
		if (isBindable(drawn) || this.#choices.chance(0.01)) return drawn;
		const free = [...this.#names, ...PLAIN_NAMES, "f", "g", "h", "i", "j"].filter(
			isBindable,
		);
		return free.length > 0 ? this.#choices.of(free.slice(0, 5)) : "z";
	}

	#lexicalName(place: Place): string {
		const { scope } = place;
		const name = this.#bindable(
			place,
			(name) =>
				name !== "let" &&
				!scope.lexical.has(name) &&
				!scope.variables.has(name) &&
				(this.#shape.goal !== "commonjs" ||
					!place.isProgram ||
					!["module", "exports", "require"].includes(name)),
		);
		scope.lexical.add(name);
		return name;
	}

	#variableName(place: Place): string {
		const passed: Array<Scope> = [];
		for (let scope: Scope | undefined = place.scope; scope; scope = scope.around) {
			passed.push(scope);
			if (scope.isFunction) break;
		}
		const name = this.#bindable(place, (name) =>
			passed.every(({ lexical }) => !lexical.has(name)),
		);
		for (const { variables } of passed) variables.add(name);
		return name;
	}

	#statements(place: Place, most: number): string {
		const count = this.#choices.below(most + 1);
		const body: Array<string> = [];
		for (let index = 0; index < count; index++) body.push(this.#statement(place, true));
		return body.join(" ");
	}

	#block(place: Place, most = 3): string {
		return `{ ${this.#statements(inBlock(place), most)} }`;
	}

	/** A statement where no declaration may stand, as after `if (a)`. */
	#part(place: Place): string {
		return this.#choices.chance(0.6)
			? this.#block(place)
			: this.#statement({ ...place, isProgram: false }, false);
	}

	#statement(place: Place, mayDeclare: boolean): string {
		if (--this.#left <= 0) return `${this.#leaf(place)};`;
		const choices = this.#choices;
		const nested = { ...place, isProgram: false };
		const looping = { ...nested, breaks: true, continues: true };
		return choices.weighted<() => string>([
			[
				mayDeclare ? 12 : 2,
				() => (mayDeclare ? this.#declaration(place) : this.#var(place)),
			],
			[10, () => this.#expressionStatement(place)],
			[3, () => this.#block(nested)],
			[
				4,
				() =>
					`if (${this.#expression(place)}) ${this.#part(nested)}${choices.chance(0.4) ? ` else ${this.#part(nested)}` : ""}`,
			],
			[4, () => this.#for(looping)],
			[1, () => `while (${this.#expression(place)}) ${this.#part(looping)}`],
			[1, () => `do ${this.#part(looping)} while (${this.#expression(place)});`],
			[4, () => this.#try(nested)],
			[2, () => this.#switch(nested)],
			[
				place.returns ? 3 : 0,
				() => (choices.chance(0.8) ? `return ${this.#expression(place)};` : "return;"),
			],
			[1, () => `throw ${this.#expression(place)};`],
			[place.breaks ? 2 : 0, () => "break;"],
			[place.continues ? 2 : 0, () => "continue;"],
			[place.labels.length > 0 ? 1 : 0, () => `break ${choices.of(place.labels)};`],
			[
				1,
				() => {
					const label = `l${this.#labels++}`;
					return `${label}: ${this.#part({ ...nested, labels: [...place.labels, label] })}`;
				},
			],
			[
				!place.isStrict && this.#shape.withDynamicScope ? 2 : 0,
				() => `with (${this.#expression(place)}) ${this.#part(nested)}`,
			],
			[1, () => ";"],
			[
				!place.isStrict ? 1 : 0,
				() =>
					mayDeclare
						? this.#functionDeclaration(place)
						: `if (${this.#name(place)}) function ${this.#lexicalName({ ...nested, scope: scopeIn(place.scope, false) })}() {}`,
			],
			[
				this.#shape.isTyped && mayDeclare ? 2 : 0,
				() =>
					choices.of([
						`interface I { p: ${choices.of(TYPES)}; m(): void }`,
						`type T = ${choices.of(TYPES)};`,
						"declare const z: number;",
						"declare function y(a: number): void;",
						"interface I<T> extends Array<T> {}",
					]),
			],
		])();
	}

	#expressionStatement(place: Place): string {
		const text = this.#expression(place);
		return /^(?:function|class|async|let|\{)/.test(text) ? `(${text});` : `${text};`;
	}

	#var(place: Place): string {
		return `var ${this.#declarators(place, () => this.#variableName(place), false)};`;
	}

	#declarators(place: Place, name: () => string, needsValue: boolean): string {
		const one = () => {
			const isPattern = this.#choices.chance(0.2);
			const target = isPattern ? this.#bindingPattern(place, name, 2) : name();
			const type = this.#type(0.3);
			if (!isPattern && !needsValue && this.#choices.chance(0.3))
				return `${target}${type}`;
			return `${target}${type} = ${this.#assignment(place)}`;
		};
		return this.#choices.chance(0.2) ? `${one()}, ${one()}` : one();
	}

	#type(share: number): string {
		return this.#shape.isTyped && this.#choices.chance(share)
			? `: ${this.#choices.of(TYPES.slice(0, 11))}`
			: "";
	}

	#declaration(place: Place): string {
		const lexical = () => this.#lexicalName(place);
		return this.#choices.weighted<() => string>([
			[6, () => this.#var(place)],
			[4, () => `let ${this.#declarators(place, lexical, false)};`],
			[4, () => `const ${this.#declarators(place, lexical, true)};`],
			[6, () => this.#functionDeclaration(place)],
			[this.#shape.withClasses ? 3 : 0, () => this.#class(place, false)],
			[
				this.#shape.withSuspension && !(place.isProgram && this.#shape.goal !== "module")
					? 1
					: 0,
				() => `using ${lexical()} = ${this.#assignment(place)};`,
			],
		])();
	}

	#functionDeclaration(place: Place): string {
		// At the top of a function a declaration may repeat a `var`; in a block it's lexical.
		const name =
			place.scope.isFunction && !(place.isProgram && this.#shape.goal === "module")
				? this.#variableName(place)
				: this.#lexicalName(place);
		return this.#function(place, "declaration", name);
	}

	#for(place: Place): string {
		const choices = this.#choices;
		const head = inBlock(place);
		const kind = choices.of(["var", "var", "let", "const", ""]);
		const name = () =>
			kind === "var" ? this.#variableName(head) : this.#lexicalName(head);
		const isEach = choices.chance(0.55);
		if (isEach) {
			const target =
				kind === ""
					? this.#assertedTarget(place)
					: `${kind} ${choices.chance(0.25) ? this.#bindingPattern(head, name, 2) : name()}`;
			const isAwait = place.isAsync && choices.chance(0.2);
			const isOf = isAwait || choices.chance(0.6);
			const rows = isOf ? this.#assignment(head) : this.#expression(head);
			const text = target.replace(/^(let|async)\b(?=$|[.[])/, "($1)");
			return `for${isAwait ? " await" : ""} (${text} ${isOf ? "of" : "in"} ${rows}) ${this.#part(head)}`;
		}
		const start =
			kind === ""
				? choices.chance(0.5)
					? ""
					: `(${this.#expression(head)})`
				: `${kind} ${this.#declarators(head, name, kind === "const")}`;
		const test = choices.chance(0.7) ? this.#expression(head) : "";
		const update = choices.chance(0.6) ? this.#expression(head) : "";
		return `for (${start}; ${test}; ${update}) ${this.#part(head)}`;
	}

	#try(place: Place): string {
		const choices = this.#choices;
		const text = `try ${this.#block(place)}`;
		const final = () => ` finally ${this.#block(place)}`;
		if (choices.chance(0.2)) return text + final();
		const caught = inBlock(place);
		const simple = this.#bindable(caught, () => true);
		const parameter = choices.weighted<() => string>([
			[2, () => ""],
			[
				5,
				// A `var` may repeat a simple parameter, so only the body's own block knows it.
				() =>
					` (${simple}${this.#shape.isTyped && choices.chance(0.3) ? ": unknown" : ""})`,
			],
			[2, () => ` (${this.#bindingPattern(caught, () => this.#lexicalName(caught), 2)})`],
		])();
		const body = ` catch${parameter} ${this.#block(caught)}`;
		return text + body + (choices.chance(0.25) ? final() : "");
	}

	#switch(place: Place): string {
		const inside = { ...inBlock(place), breaks: true };
		const cases: Array<string> = [];
		const count = this.#choices.below(4);
		const fallback = this.#choices.below(5);
		for (let index = 0; index < count; index++)
			cases.push(
				`${index === fallback ? "default" : `case ${this.#expression(inside)}`}: ${this.#statements(inside, 2)}`,
			);
		return `switch (${this.#expression(place)}) { ${cases.join(" ")} }`;
	}

	/** A pattern that declares, with `name` for each binding. */
	#bindingPattern(place: Place, name: () => string, depth: number): string {
		return this.#pattern(place, depth, name);
	}

	#pattern(place: Place, depth: number, name: () => string): string {
		const choices = this.#choices;
		const element = (): string => {
			const target =
				depth > 0 && choices.chance(0.2) ? this.#pattern(place, depth - 1, name) : name();
			return choices.chance(0.3) ? `${target} = ${this.#assignment(place)}` : target;
		};
		const count = 1 + choices.below(2);
		if (choices.chance(0.45)) {
			const items: Array<string> = [];
			for (let index = 0; index < count; index++)
				items.push(choices.chance(0.1) ? "" : element());
			if (choices.chance(0.2)) items.push(`...${name()}`);
			return `[${items.join(", ")}]`;
		}
		const items: Array<string> = [];
		for (let index = 0; index < count; index++) {
			const isShort = choices.chance(0.5);
			if (isShort) {
				const target = name();
				items.push(
					!/^\w+$/.test(target)
						? `p: ${target}`
						: choices.chance(0.3)
							? `${target} = ${this.#assignment(place)}`
							: target,
				);
			} else items.push(`${this.#key(place)}: ${element()}`);
		}
		if (choices.chance(0.15)) items.push(`...${name()}`);
		return `{ ${items.join(", ")} }`;
	}

	#key(place: Place): string {
		const choices = this.#choices;
		return choices.weighted<() => string>([
			[6, () => choices.of(KEYS)],
			[1, () => '"s"'],
			[1, () => "0"],
			[2, () => `[${this.#assignment(place)}]`],
		])();
	}

	/** What an assignment may have on its left. */
	#target(place: Place): string {
		const choices = this.#choices;
		return choices.weighted<() => string>([
			[7, () => this.#assignable(place)],
			[2, () => `${this.#operand(place)}.${choices.of(KEYS)}`],
			[1, () => `${this.#operand(place)}[${this.#expression(place)}]`],
			[
				place.privates.length > 0 ? 1 : 0,
				() => `${this.#name(place)}.#${choices.of(place.privates)}`,
			],
			[place.hasSuper ? 1 : 0, () => `super.${choices.of(KEYS)}`],
		])();
	}

	/** A target in a pattern or a loop, where TypeScript also takes one with an assertion. */
	#assertedTarget(place: Place): string {
		const target = this.#target(place);
		if (!this.#shape.isTyped || !this.#choices.chance(0.1)) return target;
		// Without its type `for (async as any of rows)` is no loop any more.
		if (target === "async") return `(${target} as any)`;
		return this.#choices.of([
			`${target} as any`,
			`(${target} as any)`,
			`${target} satisfies any`,
			`${target}!`,
		]);
	}

	#assignable(place: Place): string {
		const name = this.#name(place);
		return place.isStrict && (name === "arguments" || name === "eval") ? "a" : name;
	}

	#leaf(place: Place): string {
		return this.#choices.chance(0.7) ? this.#name(place) : this.#choices.of(LITERALS);
	}

	#arguments(place: Place): string {
		const count = this.#choices.below(3);
		const items: Array<string> = [];
		for (let index = 0; index < count; index++)
			items.push(`${this.#choices.chance(0.1) ? "..." : ""}${this.#assignment(place)}`);
		return items.join(", ");
	}

	/** An expression that can stand next to an operator or before a `.` without parentheses. */
	#operand(place: Place): string {
		if (this.#left <= 0 || this.#choices.chance(0.6)) return this.#name(place);
		const text = this.#assignment(place);
		return /^[\w$]+$/.test(text) && !/^\d/.test(text) ? text : `(${text})`;
	}

	#expression(place: Place): string {
		return this.#choices.chance(0.05)
			? `${this.#assignment(place)}, ${this.#assignment(place)}`
			: this.#assignment(place);
	}

	#assignment(place: Place): string {
		if (--this.#left <= 0) return this.#leaf(place);
		const choices = this.#choices;
		const a = () => this.#operand(place);
		return choices.weighted<() => string>([
			[14, () => this.#name(place)],
			[6, () => choices.of(LITERALS)],
			[8, () => this.#assign(place)],
			[
				4,
				() => {
					const target = this.#target(place);
					const operator = choices.of(["++", "--"]);
					return choices.chance(0.5) ? `${operator}${target}` : `${target}${operator}`;
				},
			],
			[4, () => `${a()} ${choices.of(BINARY)} ${a()}`],
			[3, () => `${a()} ${choices.of(COMPARISONS)} ${a()}`],
			[3, () => `${a()} ${choices.of(["&&", "||", "??"])} ${a()}`],
			[2, () => `${a()} ? ${this.#assignment(place)} : ${this.#assignment(place)}`],
			[
				3,
				() => {
					const operator = choices.of([
						"!",
						"-",
						"+",
						"~",
						"typeof ",
						"void ",
						"delete ",
					]);
					const operand = a();
					return operator === "delete " && place.isStrict
						? `delete ${operand}.p`
						: `${operator}${operand}`;
				},
			],
			[8, () => `${a()}(${this.#arguments(place)})`],
			[4, () => `${a()}.${choices.of(KEYS)}(${this.#arguments(place)})`],
			[5, () => `${a()}.${choices.of(KEYS)}`],
			[2, () => `${a()}[${this.#expression(place)}]`],
			[
				2,
				() =>
					`${a()}?.${choices.of([choices.of(KEYS), "(b)", "[a]", "p.q", "p?.(a)", "p[b]"])}`,
			],
			[2, () => `new ${a()}(${this.#arguments(place)})`],
			[4, () => this.#object(place)],
			[
				3,
				() => {
					const items = this.#arguments(place);
					return `[${items}${choices.chance(0.05) ? ",," : ""}]`;
				},
			],
			[1, () => `\`t\${${this.#expression(place)}}u\``],
			[1, () => `${a()}\`t\${${this.#expression(place)}}\``],
			[8, () => this.#arrow(place)],
			[6, () => this.#function(place, "expression")],
			[this.#shape.withClasses ? 3 : 0, () => this.#class(place, true)],
			[2, () => "this"],
			[
				place.hasArguments ? 3 : 0,
				() =>
					choices.of([
						"arguments",
						"arguments[0]",
						"arguments.length",
						"arguments[0] = b",
					]),
			],
			[place.hasNewTarget ? 1 : 0, () => "new.target"],
			[
				place.hasSuper ? 3 : 0,
				() => `super.${choices.of(KEYS)}${choices.of(["", "(a)", "()"])}`,
			],
			[place.callsSuper ? 4 : 0, () => `super(${this.#arguments(place)})`],
			[
				place.privates.length > 0 ? 3 : 0,
				() => {
					const name = `#${choices.of(place.privates)}`;
					return choices.of([
						`this.${name}`,
						`a.${name}`,
						`this.${name} = b`,
						`(${name} in b)`,
						`a.${name}()`,
					]);
				},
			],
			[place.isGenerator ? 4 : 0, () => `(yield ${this.#assignment(place)})`],
			[place.isGenerator ? 1 : 0, () => `(yield* ${this.#operand(place)})`],
			[place.isAsync ? 4 : 0, () => `(await ${this.#operand(place)})`],
			[
				this.#shape.withDynamicScope ? 1 : 0,
				() => `eval(${choices.of(['"a"', '"var b"', this.#name(place), '"b = 1"'])})`,
			],
			[3, () => choices.of(KNOWN)],
			[this.#shape.withLoaders ? 10 : 0, () => this.#loading(place)],
			[
				this.#shape.isTyped ? 4 : 0,
				() =>
					choices.of([
						`(${a()} as ${choices.of(TYPES.slice(0, 11))})`,
						`(${a()} satisfies any)`,
						`${a()}!`,
						`${a()}<number>(${this.#arguments(place)})`,
						`(<T>(a: T) => ${this.#name(place)})`,
						`(${a()} as const)`,
					]),
			],
		])();
	}

	#assign(place: Place): string {
		const choices = this.#choices;
		if (choices.chance(0.25)) {
			const pattern = this.#pattern(place, 1, () => this.#assertedTarget(place));
			return `(${pattern} = ${this.#assignment(place)})`;
		}
		const operator = choices.of(choices.chance(0.15) ? LOGICAL_ASSIGNMENTS : ASSIGNMENTS);
		return `(${this.#target(place)} ${operator} ${this.#assignment(place)})`;
	}

	#object(place: Place): string {
		const choices = this.#choices;
		const items: Array<string> = [];
		const count = choices.below(3);
		for (let index = 0; index < count; index++)
			items.push(
				choices.weighted<() => string>([
					[3, () => this.#name(place).replace(/^(?:arguments|eval)$/, "a")],
					[4, () => `${this.#key(place)}: ${this.#assignment(place)}`],
					[4, () => this.#method(place, this.#key(place), { hasSuper: true })],
					[1, () => `...${this.#assignment(place)}`],
					[index === 0 ? 1 : 0, () => `__proto__: ${this.#assignment(place)}`],
				])(),
			);
		return `({ ${items.join(", ")} })`;
	}

	#method(
		place: Place,
		key: string,
		{
			hasSuper,
			isConstructor = false,
			callsSuper = false,
		}: {
			hasSuper: boolean;
			isConstructor?: boolean;
			callsSuper?: boolean;
		},
	): string {
		const choices = this.#choices;
		const kind = isConstructor
			? "method"
			: choices.weighted([
					[6, "method"],
					[2, "get"],
					[2, "set"],
					[this.#shape.withSuspension ? 1 : 0, "async"],
					[this.#shape.withSuspension ? 1 : 0, "generator"],
				] as const);
		const inside: Place = {
			...place,
			scope: scopeIn(place.scope, true),
			isProgram: false,
			isAsync: kind === "async",
			isGenerator: kind === "generator",
			returns: true,
			breaks: false,
			continues: false,
			labels: [],
			hasArguments: true,
			hasNewTarget: true,
			hasSuper,
			callsSuper,
		};
		const parameters =
			kind === "get"
				? ""
				: kind === "set"
					? this.#lexicalOrVar(inside)
					: this.#parameters(inside);
		const prefix = {
			method: "",
			get: "get ",
			set: "set ",
			async: "async ",
			generator: "*",
		}[kind];
		return `${prefix}${key}(${parameters}) ${this.#body(inside)}`;
	}

	#lexicalOrVar(place: Place): string {
		return this.#variableName(place);
	}

	#parameters(place: Place): string {
		const choices = this.#choices;
		const count = choices.weighted([
			[3, 0],
			[5, 1],
			[3, 2],
			[1, 3],
		] as const);
		const isSimple = choices.chance(0.65);
		const items: Array<string> = [];
		const used = new Set<string>();
		const name = () => {
			for (let turn = 0; turn < 4; turn++) {
				const drawn = this.#variableName(place);
				if (used.has(drawn) && !(isSimple && !place.isStrict && choices.chance(0.2)))
					continue;
				used.add(drawn);
				return drawn;
			}
			const last = `p${used.size}`;
			used.add(last);
			place.scope.variables.add(last);
			return last;
		};
		for (let index = 0; index < count; index++) {
			if (isSimple)
				items.push(
					name() +
						(this.#shape.isTyped && choices.chance(0.1) ? "?" : "") +
						this.#type(0.3),
				);
			else {
				const target = choices.chance(0.4) ? this.#pattern(place, 1, name) : name();
				items.push(
					`${target}${this.#type(0.2)}${choices.chance(0.6) ? ` = ${this.#assignment(place)}` : ""}`,
				);
			}
		}
		if (!isSimple && choices.chance(0.2)) items.push(`...${name()}`);
		return items.join(", ");
	}

	#body(place: Place): string {
		const directive =
			!place.isStrict && this.#choices.chance(0.03) ? '"use strict"; ' : "";
		const inside = directive === "" ? place : { ...place, isStrict: true };
		return `{ ${directive}${this.#statements(inside, 4)} }`;
	}

	#function(place: Place, form: "declaration" | "expression", declared?: string): string {
		const choices = this.#choices;
		const isAsync = this.#shape.withSuspension && choices.chance(0.15);
		const isGenerator = this.#shape.withSuspension && choices.chance(0.15);
		const inside: Place = {
			...place,
			scope: scopeIn(place.scope, true),
			isProgram: false,
			isAsync,
			isGenerator,
			returns: true,
			breaks: false,
			continues: false,
			labels: [],
			hasArguments: true,
			hasNewTarget: true,
			hasSuper: false,
			callsSuper: false,
		};
		const own =
			declared ??
			(form === "expression" && choices.chance(0.35)
				? this.#bindable(inside, () => true)
				: "");
		const parameters = this.#parameters(inside);
		return `${isAsync ? "async " : ""}function${isGenerator ? "*" : ""} ${own}(${parameters})${this.#type(0.1)} ${this.#body(inside)}`;
	}

	#arrow(place: Place): string {
		const choices = this.#choices;
		const isAsync = this.#shape.withSuspension && choices.chance(0.15);
		const inside: Place = {
			...place,
			scope: scopeIn(place.scope, true),
			isProgram: false,
			isAsync,
			isGenerator: false,
			returns: true,
			breaks: false,
			continues: false,
			labels: [],
		};
		const parameters = this.#parameters(inside);
		const head =
			/^\w+$/.test(parameters) && choices.chance(0.5) ? parameters : `(${parameters})`;
		if (choices.chance(0.55)) {
			const value = this.#assignment(inside);
			return `(${isAsync ? "async " : ""}${head} => ${value.startsWith("{") ? `(${value})` : value})`;
		}
		return `(${isAsync ? "async " : ""}${head} => ${this.#body(inside)})`;
	}

	#class(place: Place, isExpression: boolean): string {
		const choices = this.#choices;
		const strict = { ...place, isStrict: true, isProgram: false };
		const name = isExpression
			? choices.chance(0.5)
				? this.#bindable(strict, () => true)
				: ""
			: this.#lexicalName(strict);
		const isDerived = choices.chance(0.35);
		const heritage = isDerived ? ` extends ${this.#operand(strict)}` : "";
		const privates = [...new Set(["p", "q"].filter(() => choices.chance(0.35)))];
		const inside: Place = {
			...strict,
			scope: scopeIn(place.scope, false),
			privates: [...place.privates, ...privates],
			breaks: false,
			continues: false,
			labels: [],
			returns: false,
		};
		const members: Array<string> = privates.map((each) =>
			choices.chance(0.5)
				? `${choices.chance(0.2) ? "static " : ""}#${each} = ${this.#fieldValue(inside)};`
				: `#${each}() ${this.#body({ ...inside, scope: scopeIn(inside.scope, true), returns: true, hasArguments: true, hasNewTarget: true, hasSuper: true, callsSuper: false, isAsync: false, isGenerator: false })}`,
		);
		if (choices.chance(0.35))
			members.push(
				this.#method(inside, "constructor", {
					hasSuper: true,
					isConstructor: true,
					callsSuper: isDerived,
				}),
			);
		const count = choices.below(3);
		for (let index = 0; index < count; index++) {
			const prefix = choices.chance(0.25) ? "static " : "";
			const key = this.#key(inside).replace(
				/^(?:constructor|prototype|name|length)$/,
				"p",
			);
			members.push(
				choices.weighted<() => string>([
					[4, () => prefix + this.#method(inside, key, { hasSuper: true })],
					[
						3,
						() =>
							`${prefix}${key}${this.#type(0.3)}${choices.chance(0.7) ? ` = ${this.#fieldValue(inside)}` : ""};`,
					],
					[
						1,
						() =>
							`static { ${this.#statements({ ...inside, scope: scopeIn(inside.scope, true), hasArguments: false, hasNewTarget: true, hasSuper: true, callsSuper: false, isAsync: false, isGenerator: false }, 3)} }`,
					],
				])(),
			);
		}
		return `class ${name}${heritage} { ${members.join(" ")} }`;
	}

	#fieldValue(place: Place): string {
		return this.#assignment({
			...place,
			hasArguments: false,
			hasNewTarget: true,
			hasSuper: true,
			callsSuper: false,
			isAsync: false,
			isGenerator: false,
		});
	}
}

function scopeIn(around: Scope | undefined, isFunction: boolean): Scope {
	return { lexical: new Set(), variables: new Set(), around, isFunction };
}

function inBlock(place: Place): Place {
	return { ...place, scope: scopeIn(place.scope, false), isProgram: false };
}
