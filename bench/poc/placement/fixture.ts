import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";

/**
 * A generated program for placement experiments: `modules` modules of `leaves` leaf
 * functions each, aggregated through partial sums into one printed checksum. Every
 * module imports the previous one's `edge`, so families are called from their own
 * module and from importers, and each module exports a closure maker whose
 * definition row a patch must keep pointing at its code. Weights differ by call
 * position, so a call bound to the wrong target changes the output.
 *
 * A leaf's body is `heavy` statements of about 216 bytes of arm64 each and `light`
 * ones of 16 bytes each, which lets an edit grow or shrink one family by a chosen
 * amount; `seed` changes a constant without changing the code size.
 */

export interface LeafShape {
	readonly heavy: number;
	readonly light: number;
	readonly seed: number;
}

export interface FixtureOptions {
	readonly modules: number;
	readonly leaves: number;
	readonly shape: LeafShape;
}

export const DEFAULT_FIXTURE: FixtureOptions = {
	modules: 24,
	leaves: 40,
	shape: { heavy: 3, light: 2, seed: 0 },
};

/** Calls per partial sum, which keeps every family inside the code generator's frame limit. */
const PART_WIDTH = 16;

export function moduleFile(module: number): string {
	return `lib/m${String(module).padStart(2, "0")}.js`;
}

/** The family symbol of leaf `leaf` in module `module`, as the compiler names it. */
export function leafSymbol(module: number, leaf: number): string {
	return `_mal$lib_2fm${String(module).padStart(2, "0")}_2ejs$f${leaf}`;
}

/**
 * One line holds a leaf's whole body, so an edit that reshapes one leaf leaves the
 * source positions of every other family in the module where they were: a moved
 * declaration changes its family's definition row, which a placement experiment
 * would otherwise count as a change.
 */
function leaf(module: number, index: number, shape: LeafShape): string {
	const statements: Array<string> = [];
	for (let i = 0; i < shape.heavy; i++)
		statements.push(
			`n = (n * 3 + ${(module * 7 + index * 3 + i + shape.seed) % 97}) % 1000003;`,
		);
	for (let i = 0; i < shape.light; i++)
		statements.push(`n = n * 3 + ${(index + i) % 11};`);
	if (index === 0 && module > 0) statements.push("n = n + previous(n % 7);");
	return `function f${index}(n) {\n\t${statements.join(" ")}\n\treturn n % 1000003 + ${index};\n}\n`;
}

/** The source of module `module`, with `shapes` overriding the shape of single leaves. */
export function moduleSource(
	options: FixtureOptions,
	module: number,
	shapes: ReadonlyMap<number, LeafShape> = new Map(),
): string {
	let text =
		module > 0
			? `import { edge as previous } from "./${path.basename(moduleFile(module - 1))}";\n\n`
			: "";
	for (let index = 0; index < options.leaves; index++)
		text += leaf(module, index, shapes.get(index) ?? options.shape);
	const parts: Array<string> = [];
	for (let start = 0; start < options.leaves; start += PART_WIDTH) {
		const calls = [];
		for (let index = start; index < Math.min(start + PART_WIDTH, options.leaves); index++)
			calls.push(`f${index}(n) * ${(index % 5) + 1}`);
		parts.push(`part${parts.length}`);
		text += `function ${parts.at(-1)}(n) {\n\treturn (${calls.join(" + ")}) % 1000003;\n}\n`;
	}
	text += `export function edge(n) {\n\treturn n * ${module + 2} + 1;\n}\n`;
	text += `export function scale(k) {\n\treturn (n) => (n * k + ${module}) % 1000003;\n}\n`;
	text += `export function sum(n) {\n\treturn (${parts.map((part, at) => `${part}(n) * ${at + 1}`).join(" + ")}) % 1000003;\n}\n`;
	return text;
}

function mainSource(options: FixtureOptions): string {
	let text = "";
	for (let module = 0; module < options.modules; module++)
		text += `import { sum as sum${module}, scale as scale${module} } from "./${moduleFile(module)}";\n`;
	text += "const n = Number(process.argv[2]);\nlet total = 0;\n";
	for (let module = 0; module < options.modules; module++)
		text += `total = (total * 31 + sum${module}(n) + scale${module}(${module + 1})(n)) % 1000003;\n`;
	text += "console.log(total);\n";
	return text;
}

/** Writes the program under `root` and returns its entry. */
export function writeFixture(root: string, options: FixtureOptions): string {
	mkdirSync(path.join(root, "lib"), { recursive: true });
	writeFileSync(path.join(root, "package.json"), '{ "type": "module" }\n');
	for (let module = 0; module < options.modules; module++)
		writeFileSync(path.join(root, moduleFile(module)), moduleSource(options, module));
	const entry = path.join(root, "main.js");
	writeFileSync(entry, mainSource(options));
	return entry;
}

/** Rewrites module `module` with leaf `index` in `shape`. */
export function editLeaf(
	root: string,
	options: FixtureOptions,
	module: number,
	index: number,
	shape: LeafShape,
): void {
	writeFileSync(
		path.join(root, moduleFile(module)),
		moduleSource(options, module, new Map([[index, shape]])),
	);
}
