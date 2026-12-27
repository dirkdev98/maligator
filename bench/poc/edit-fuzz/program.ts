/**
 * A generated multi-module ESM program the edit lane mutates. The model stays inside
 * the source subset the compiler accepts: numbers, `let`, counted loops, `if`,
 * closures, default parameters, `undefined` checks, module constants, and a caught
 * property read of `undefined` whose stack trace makes source positions observable.
 * String literals are outside it. Every function is reachable from `main.js`, so an
 * edit anywhere changes what some input prints.
 */

function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
	};
}

/** Every decision of a run comes from one seeded source, so a seed replays the run. */
export class Choices {
	readonly #next: () => number;

	constructor(seed: number) {
		this.#next = seededRandom(seed);
	}

	/** An integer in `[min, max]`. */
	int(min: number, max: number): number {
		return min + Math.floor(this.#next() * (max - min + 1));
	}

	chance(probability: number): boolean {
		return this.#next() < probability;
	}

	pick<T>(items: ReadonlyArray<T>): T {
		if (items.length === 0) throw new Error("pick from an empty list");
		return items[this.int(0, items.length - 1)]!;
	}

	shuffle<T>(items: ReadonlyArray<T>): Array<T> {
		const copy = [...items];
		for (let index = copy.length - 1; index > 0; index--) {
			const other = this.int(0, index);
			[copy[index], copy[other]] = [copy[other]!, copy[index]!];
		}
		return copy;
	}
}

export type ReturnKind = "int" | "double" | "boolean";
export const RETURN_KINDS: ReadonlyArray<ReturnKind> = ["int", "double", "boolean"];

export interface Helper {
	readonly name: string;
	/** Seed multiplier, seed addend, loop multiplier, even-branch and odd-branch constants. */
	readonly terms: Array<number>;
	loop: number;
	/** Extra statements of work; growing them moves the function out of its placement slack. */
	growth: number;
	/** An earlier helper of the same module whose result this one adds. */
	adds: string | undefined;
	/** A second `let v`: the early error both Node and the compiler must reject. */
	redeclares: boolean;
}

export interface Edge {
	readonly module: number;
	/** Arguments after `n` the call passes; may differ from the callee's parameters. */
	passes: number;
}

/**
 * `D<id>`, a module constant whose initializer reads an imported module's `K` or
 * `D`, so changing one constant must reach every constant derived from it.
 */
export interface Derived {
	from: number;
	reads: "K" | "D";
	factor: number;
	addend: number;
}

export interface Module {
	readonly id: number;
	/** Comment lines above the first declaration. */
	padding: number;
	/** Comment lines between the helpers and the probe. */
	probePadding: number;
	/** Spaces before the probe's throwing read, which move its column. */
	probeIndent: number;
	constant: number;
	/** Always derived from a module this one imports. */
	derived: Derived | undefined;
	helpers: Array<Helper>;
	nextHelper: number;
	parameters: number;
	defaults: boolean;
	returns: ReturnKind;
	mixer: number;
	capturesParameter: boolean;
	/** Modules whose export and constant this one reads; always lower ids, so the graph stays acyclic. */
	imports: Array<Edge>;
	/** Arguments after `n` that `main.js` passes. */
	mainPasses: number;
	/** Imported by `main.js` but not written: a previously missing file. */
	absent: boolean;
}

/** `alias.js`, a symbolic link to one of two variant modules `main.js` imports through it. */
export interface Alias {
	target: "variantA.js" | "variantB.js";
	readonly factors: { "variantA.js": number; "variantB.js": number };
}

export interface Program {
	/** Sorted by id. */
	readonly modules: Array<Module>;
	mainPadding: number;
	alias: Alias | undefined;
	/** Every third module is a CommonJS module, which others import and which requires others. */
	readonly commonJS: boolean;
	/** `main.js` starts `child.mjs`, a worker that shares a module with it. */
	readonly worker: boolean;
	/** `commonjs` makes Node reject every module; a class flips it and back. */
	packageType: "module" | "commonjs";
	/** Above every id ever used; ids below it without a module can be used again. */
	nextId: number;
	/** Counter behind `freshValue`, so edits keep producing values no earlier step used. */
	nextValue: number;
}

export type Entry =
	| { readonly kind: "file"; readonly text: string }
	| { readonly kind: "link"; readonly target: string };

/** Program files by path relative to the package root. */
export type FileMap = ReadonlyMap<string, Entry>;

export const MIN_MODULES = 3;
export const MAX_MODULES = 10;
const MODULUS = 1000003;

function isCommonJS(program: Program, id: number): boolean {
	return program.commonJS && id % 3 === 0;
}

export function moduleFile(program: Program, id: number): string {
	return `m${id}.${isCommonJS(program, id) ? "cjs" : "js"}`;
}

/**
 * A value of `digits` digits that the run has not produced recently, so an edited
 * program is not one an earlier step already built.
 */
export function freshValue(program: Program, digits: number): number {
	const low = 10 ** (digits - 1);
	const span = 9 * low;
	return low + ((program.nextValue++ * 7919 + 13) % span);
}

/** Another value with as many digits as `value`, for edits that keep the file size. */
export function sameWidthValue(program: Program, value: number): number {
	const digits = String(value).length;
	const low = digits === 1 ? 0 : 10 ** (digits - 1);
	const span = 10 ** digits - low;
	let next = low + ((program.nextValue++ * 7919 + value + 1) % span);
	if (next === value) next = low + ((next - low + 1) % span);
	return next;
}

export function liveModules(program: Program): Array<Module> {
	return program.modules.filter((module) => !module.absent);
}

/** Ids of deleted modules, whose file names a new module may take with other contents. */
export function freeIds(program: Program): Array<number> {
	const used = new Set(program.modules.map((module) => module.id));
	return Array.from({ length: program.nextId - 1 }, (_, index) => index + 1).filter(
		(id) => !used.has(id),
	);
}

export function insertModule(program: Program, module: Module): void {
	const index = program.modules.findIndex((other) => other.id > module.id);
	program.modules.splice(index < 0 ? program.modules.length : index, 0, module);
}

/** Removes `D<id>` of `module`; constants derived from it read that module's `K` instead. */
export function clearDerived(program: Program, module: Module): void {
	module.derived = undefined;
	for (const other of program.modules)
		if (other.derived?.from === module.id && other.derived.reads === "D")
			other.derived.reads = "K";
}

/** Derives `D<id>` of `module` from one of its imports, or returns false when it has none. */
export function derive(program: Program, module: Module, choices: Choices): boolean {
	if (module.imports.length === 0) return false;
	const from = choices.pick(module.imports).module;
	const source = program.modules.find((candidate) => candidate.id === from)!;
	module.derived = {
		from,
		reads: source.derived && choices.chance(0.6) ? "D" : "K",
		factor: choices.int(2, 9),
		addend: freshValue(program, 3),
	};
	return true;
}

export function newHelper(module: Module, choices: Choices): Helper {
	const earlier = module.helpers;
	return {
		name: `h${module.id}_${module.nextHelper++}`,
		terms: [
			choices.int(2, 99),
			choices.int(10, 9999),
			choices.int(2, 9),
			choices.int(10, 999),
			choices.int(10, 999),
		],
		loop: choices.int(0, 4),
		growth: choices.int(0, 3),
		adds:
			earlier.length > 0 && choices.chance(0.5) ? choices.pick(earlier).name : undefined,
		redeclares: false,
	};
}

/**
 * A module importing up to two existing ones with lower ids, which `main.js` also
 * imports. Half the time it takes the id, and so the file name, of a deleted module.
 */
export function newModule(program: Program, choices: Choices): Module {
	const free = freeIds(program);
	const id =
		free.length > 0 && choices.chance(0.5) ? choices.pick(free) : program.nextId++;
	const module: Module = {
		id,
		padding: 0,
		probePadding: 0,
		probeIndent: 0,
		constant: choices.int(10, 9999),
		derived: undefined,
		helpers: [],
		nextHelper: 0,
		parameters: choices.int(0, 2),
		defaults: choices.chance(0.5),
		returns: choices.pick<ReturnKind>(["int", "int", "double", "boolean"]),
		mixer: choices.int(2, 97),
		capturesParameter: choices.chance(0.5),
		imports: [],
		mainPasses: 0,
		absent: false,
	};
	module.mainPasses = module.parameters;
	const helpers = choices.int(1, 3);
	for (let index = 0; index < helpers; index++)
		module.helpers.push(newHelper(module, choices));
	const candidates = choices.shuffle(
		liveModules(program).filter((candidate) => candidate.id < id),
	);
	for (const callee of candidates.slice(0, choices.int(0, 2)))
		module.imports.push({ module: callee.id, passes: callee.parameters });
	if (choices.chance(0.4)) derive(program, module, choices);
	return module;
}

export function generate(
	choices: Choices,
	options: {
		readonly modules: number;
		readonly alias: boolean;
		readonly commonJS?: boolean;
		readonly worker?: boolean;
	},
): Program {
	const program: Program = {
		modules: [],
		mainPadding: 0,
		alias: undefined,
		commonJS: options.commonJS === true,
		worker: options.worker === true,
		packageType: "module",
		nextId: 1,
		nextValue: 1,
	};
	for (let index = 0; index < options.modules; index++)
		insertModule(program, newModule(program, choices));
	// Import edits need an edge to remove and a pair to connect from the start.
	const last = program.modules.at(-1)!;
	for (const callee of program.modules.slice(0, 2))
		if (!last.imports.some((edge) => edge.module === callee.id))
			last.imports.push({ module: callee.id, passes: callee.parameters });
	if (options.alias) {
		const factor = choices.int(2, 99);
		program.alias = {
			target: "variantA.js",
			factors: { "variantA.js": factor, "variantB.js": factor },
		};
	}
	return program;
}

function call(name: string, passes: number): string {
	const extra = Array.from({ length: passes }, (_, index) => String(3 + index * 2));
	return `${name}(${["n", ...extra].join(", ")})`;
}

function defaultValue(index: number): number {
	return 4 + index * 5;
}

function renderHelper(helper: Helper): Array<string> {
	const [multiplier, addend, step, even, odd] = helper.terms;
	const lines = [
		`function ${helper.name}(n) {`,
		`\tlet v = n * ${multiplier} + ${addend};`,
	];
	if (helper.redeclares) lines.push("\tlet v = 0;");
	if (helper.loop > 0)
		lines.push(
			`\tfor (let i = 0; i < ${helper.loop}; i = i + 1) v = (v * ${step} + i) % ${MODULUS};`,
		);
	for (let index = 0; index < helper.growth; index++)
		lines.push(`\tv = (v * ${3 + (index % 5)} + ${index + 2}) % ${MODULUS};`);
	lines.push(`\tif (v % 2 === 0) v = v + ${even};`, `\telse v = v - ${odd};`);
	lines.push(helper.adds ? `\treturn v + ${helper.adds}(n);` : "\treturn v;", "}");
	return lines;
}

function renderModule(module: Module, program: Program): string {
	const { id } = module;
	const derives = (callee: number) =>
		program.modules.find((candidate) => candidate.id === callee)?.derived !== undefined;
	const lines: Array<string> = [];
	for (let index = 0; index < module.padding; index++)
		lines.push(`// m${id} shifted ${index + 1}`);
	for (const edge of module.imports)
		lines.push(
			`import { f${edge.module}, K${edge.module}${derives(edge.module) ? `, D${edge.module}` : ""} } from "./${moduleFile(program, edge.module)}";`,
		);
	lines.push(`export const K${id} = ${module.constant};`);
	if (module.derived) {
		const { from, reads, factor, addend } = module.derived;
		lines.push(`export const D${id} = ${reads}${from} * ${factor} + ${addend};`);
	}
	for (const helper of module.helpers) lines.push(...renderHelper(helper));
	for (let index = 0; index < module.probePadding; index++)
		lines.push(`// probe of m${id} shifted ${index + 1}`);
	lines.push(
		`function fail${id}(x) {`,
		"\tconst missing = x > 1 ? undefined : { v: x };",
		`\t${" ".repeat(module.probeIndent)}return missing.v;`,
		"}",
		`export function where${id}(n) {`,
		"\ttry {",
		`\t\treturn fail${id}(n);`,
		"\t} catch (error) {",
		"\t\treturn error.stack;",
		"\t}",
		"}",
	);
	const parameters = Array.from(
		{ length: module.parameters },
		(_, index) => `p${index + 1}`,
	);
	const use = (index: number) =>
		module.defaults
			? parameters[index]!
			: `(${parameters[index]} === undefined ? ${defaultValue(index)} : ${parameters[index]})`;
	const signature = [
		"n",
		...parameters.map((name, index) =>
			module.defaults ? `${name} = ${defaultValue(index)}` : name,
		),
	];
	lines.push(`export function f${id}(${signature.join(", ")}) {`);
	lines.push(
		`\tlet v = ${module.helpers.map((helper) => `${helper.name}(n)`).join(" + ")};`,
	);
	for (let index = 0; index < parameters.length; index++)
		lines.push(`\tv = (v + ${use(index)} * ${index + 2}) % ${MODULUS};`);
	for (const edge of module.imports) {
		lines.push(`\tv = (v * 3 + ${call(`f${edge.module}`, edge.passes)}) % ${MODULUS};`);
		lines.push(`\tv = (v + K${edge.module}) % ${MODULUS};`);
		if (derives(edge.module)) lines.push(`\tv = (v + D${edge.module}) % ${MODULUS};`);
	}
	const captured =
		module.capturesParameter && parameters.length > 0 ? ` + ${use(0)}` : "";
	lines.push(
		`\tconst mix = (x) => (x * ${module.mixer} + v${captured}) % ${MODULUS};`,
		"\tv = mix(v);",
	);
	const result =
		module.returns === "int"
			? "v"
			: module.returns === "double"
				? "v + 0.5"
				: "v % 3 === 0";
	lines.push(`\treturn ${result};`, "}");
	return `${(isCommonJS(program, id) ? commonJSLines(lines) : lines).join("\n")}\n`;
}

/** The CommonJS form of a module, with every declaration on the line it had. */
function commonJSLines(lines: ReadonlyArray<string>): Array<string> {
	const names: Array<string> = [];
	const converted = lines.map((line) =>
		line
			.replace(/^import (.*) from (.*);$/, "const $1 = require($2);")
			.replace(/^export (const|function) (\w+)/, (_, kind: string, name: string) => {
				names.push(name);
				return `${kind} ${name}`;
			}),
	);
	return [...converted, ...names.map((name) => `exports.${name} = ${name};`)];
}

function renderMain(program: Program): string {
	const lines: Array<string> = [];
	for (let index = 0; index < program.mainPadding; index++)
		lines.push(`// main shifted ${index + 1}`);
	for (const { id, derived } of program.modules)
		lines.push(
			`import { f${id}, where${id}, K${id}${derived ? `, D${id}` : ""} } from "./${moduleFile(program, id)}";`,
		);
	if (program.alias) lines.push('import { variant } from "./alias.js";');
	lines.push("const n = Number(process.argv[2]);");
	for (const module of program.modules)
		lines.push(
			`console.log(${call(`f${module.id}`, module.mainPasses)}, K${module.id}${module.derived ? `, D${module.id}` : ""});`,
			`console.log(where${module.id}(n));`,
		);
	if (program.alias)
		lines.push(
			"try {",
			"\tconsole.log(variant(n));",
			"} catch (error) {",
			"\tconsole.log(error.stack);",
			"}",
		);
	if (program.worker) {
		lines.unshift('import { Worker } from "node:worker_threads";');
		lines.push('new Worker(new URL("./child.mjs", import.meta.url));');
	}
	return `${lines.join("\n")}\n`;
}

function renderWorker(program: Program): string {
	const [first] = liveModules(program);
	if (first === undefined) return 'console.log("child");\n';
	return `import { f${first.id}, K${first.id} } from "./${moduleFile(program, first.id)}";
export const C = K${first.id};
console.log("child", f${first.id}(7), C);
`;
}

function renderVariant(factor: number): string {
	return `export function variant(x) {
	const missing = x > 1 ? undefined : { v: x * ${factor} };
	return missing.v;
}
`;
}

export function render(program: Program): FileMap {
	const files = new Map<string, Entry>();
	const file = (text: string): Entry => ({ kind: "file", text });
	files.set("package.json", file(`{ "type": "${program.packageType}" }\n`));
	files.set("main.js", file(renderMain(program)));
	for (const module of program.modules)
		if (!module.absent)
			files.set(moduleFile(program, module.id), file(renderModule(module, program)));
	if (program.worker) files.set("child.mjs", file(renderWorker(program)));
	if (program.alias) {
		for (const variant of ["variantA.js", "variantB.js"] as const)
			files.set(variant, file(renderVariant(program.alias.factors[variant])));
		files.set("alias.js", { kind: "link", target: program.alias.target });
	}
	return files;
}

export function sameEntry(left: Entry | undefined, right: Entry | undefined): boolean {
	if (left === undefined || right === undefined) return left === right;
	if (left.kind === "file") return right.kind === "file" && left.text === right.text;
	return right.kind === "link" && left.target === right.target;
}

export function sameTree(left: FileMap, right: FileMap): boolean {
	return (
		left.size === right.size &&
		[...left].every(([name, entry]) => sameEntry(entry, right.get(name)))
	);
}
