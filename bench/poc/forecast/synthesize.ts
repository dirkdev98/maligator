import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { analyzeModule } from "../../../src/compiler/compile.ts";
import type { LegacyGraph } from "../fixtures/legacy-graph/graph.ts";
import { seededRandom } from "./sample.ts";
import type { GraphSample } from "./sample.ts";

/**
 * Turns a graph sample into a JavaScript program in the subset the PoC compiler
 * accepts: function declarations, `let`/`const` locals, arithmetic, comparisons,
 * `if`/`else`, `for`, direct calls, named relative imports and exports, and arrow
 * closures over their creator's bindings.
 *
 * Every sampled function becomes `f<index>(x, d)` in `lib/m<module>.js`, keeping its
 * legacy index and module. Its body is generated to a target size: arithmetic
 * statements over four rotating locals, `if`/`else` and counted loops in the mix that
 * matches its legacy block count, and one call per legacy call site to the sampled
 * callee. Sizes are calibrated against the compiler's own SSA operation counts, so a
 * function with N legacy Core instructions (constructed, before optimization) gets
 * about N optimized SSA operations. Legacy Core and this SSA are different IRs; the
 * mapping matches scale, and the run reports the achieved sizes next to the targets.
 *
 * Calls run only while the depth argument is below a guard, so recursion and cycles
 * terminate and the dynamic work stays bounded; the guard is the largest depth that
 * keeps the estimated executed operations under a budget. Each module exports a
 * driver that calls every function in it at depth 0 through a tree of aggregators,
 * and drivers call the drivers of the modules they import along a spanning tree, so
 * each function runs at least once and discovery follows the sampled import graph.
 * Every value folds into one printed checksum modulo a prime, so a miscompiled
 * function or a wrong call target changes the output.
 *
 * What the subset cannot express is generated around and counted in `dropped`:
 * async functions and generators become plain functions, open (dynamic) call sites
 * are left to the arithmetic that fills the body, and a function with captures
 * becomes an owner wrapper (counted as scaffolding) around a closure that carries the
 * legacy body and reads every captured binding, since the graph records capture
 * counts but not which function owns which closure.
 */

const MODULUS = 1_000_003;
/** Calls per aggregator, as in the scaling graphs; keeps every driver family small. */
const PART_WIDTH = 32;
/** Estimated executed SSA operations the guard may allow across all inputs of one run. */
const DYNAMIC_BUDGET = 150_000_000;
const MAX_DEPTH = 3;
const LOCALS = ["t0", "t1", "t2", "t3"] as const;

export interface Calibration {
	/**
	 * SSA operations and blocks of an empty body with one to four rotating locals,
	 * prologue and fold included; small legacy functions get fewer locals.
	 */
	readonly base: ReadonlyArray<{ readonly operations: number; readonly blocks: number }>;
	readonly arithmetic: number;
	readonly branch: { readonly operations: number; readonly blocks: number };
	readonly loop: { readonly operations: number; readonly blocks: number };
	/** The depth guard around a function's calls. */
	readonly guard: { readonly operations: number; readonly blocks: number };
	readonly call: number;
	/** Operations a closure spends reading one captured binding. */
	readonly capture: number;
}

export interface FunctionShape {
	readonly index: number;
	readonly module: number;
	readonly targetOperations: number;
	readonly targetBlocks: number;
	readonly captures: number;
	readonly callSites: number;
	/** Whether the legacy body lives in a closure family named `f<index>/inner`. */
	readonly closure: boolean;
}

export interface SynthesizedProgram {
	readonly root: string;
	readonly entry: string;
	readonly files: ReadonlyArray<string>;
	readonly sourceBytes: number;
	readonly sourceSha256: string;
	readonly depthGuard: number;
	/** Modules the entry imports directly. */
	readonly roots: ReadonlyArray<number>;
	readonly estimatedDynamicOperations: number;
	readonly calibration: Calibration;
	readonly functions: ReadonlyArray<FunctionShape>;
	readonly scaffolding: {
		readonly drivers: number;
		readonly aggregators: number;
		readonly closureOwners: number;
		readonly rootModules: number;
	};
	readonly dropped: {
		readonly asyncAsPlainFunctions: number;
		readonly generatorsAsPlainFunctions: number;
		readonly openCallSitesAsArithmetic: number;
		/** Legacy closure environments of their own; owners here carry only their closure's slots. */
		readonly environmentSlotsNotModeled: number;
		/** Functions whose call sites and captures alone exceed the legacy size. */
		readonly functionsOverTarget: number;
		readonly operationsOverTarget: number;
	};
}

function digest(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** Operations and blocks per family, as the compiler counts them after its local optimization. */
export function familySizes(id: string, text: string) {
	const { outline } = analyzeModule(id, "dependency", text, { digest });
	return new Map(
		outline.families.map((family) => [
			family.name,
			{ operations: family.operations, blocks: family.blocks },
		]),
	);
}

interface Body {
	readonly locals: number;
	readonly arithmetic: number;
	readonly branches: number;
	readonly loops: number;
	readonly calls: ReadonlyArray<string>;
	readonly captures: number;
}

/** Statements of one generated body; constants come from a per-function generator. */
function bodyLines(
	body: Body,
	depth: string,
	guard: number,
	random: () => number,
	indent: string,
): Array<string> {
	const lines: Array<string> = [];
	const small = (limit: number) => 1 + Math.floor(random() * limit);
	const local = (index: number) => LOCALS[index % body.locals]!;
	const control = body.branches + body.loops;
	const statements = body.arithmetic + control;
	// Spread control statements evenly through the arithmetic, loops every third.
	let placedControl = 0;
	let placedLoops = 0;
	for (let index = 0; index < statements; index++) {
		const target = local(index);
		const first = local(index + 1);
		const second = local(index + 2);
		const wantControl =
			placedControl < control &&
			Math.floor(((index + 1) * control) / statements) > placedControl;
		if (wantControl) {
			const loop =
				placedLoops < body.loops &&
				(body.branches === placedControl - placedLoops ||
					Math.floor(((placedControl + 1) * body.loops) / control) > placedLoops);
			placedControl++;
			if (loop) {
				placedLoops++;
				lines.push(
					`${indent}for (let j = 0; j < ${1 + small(2)}; j = j + 1) {`,
					`${indent}\t${target} = (${target} + j * ${small(9)} + ${first}) % ${MODULUS};`,
					`${indent}}`,
				);
			} else {
				lines.push(
					`${indent}if (${first} % ${2 + small(7)} === ${small(2) - 1}) {`,
					`${indent}\t${target} = (${target} + ${second}) % ${MODULUS};`,
					`${indent}} else {`,
					`${indent}\t${target} = ${target} - ${small(97)};`,
					`${indent}}`,
				);
			}
		} else {
			lines.push(
				`${indent}${target} = (${first} * ${small(9)} + ${second} + ${small(997)}) % ${MODULUS};`,
			);
		}
		if (index === Math.floor(statements / 2)) lines.push(...callLines());
	}
	if (statements === 0) lines.push(...callLines());
	// Captured values are small, so they accumulate without a reduction; the fold reduces.
	for (let capture = 0; capture < body.captures; capture++) {
		const target = local(capture);
		lines.push(`${indent}${target} = ${target} + k${capture};`);
	}
	return lines;

	function callLines(): Array<string> {
		if (body.calls.length === 0) return [];
		return [
			`${indent}if (${depth} < ${guard}) {`,
			// Results are below the modulus and every body reduces its input first, so
			// call results accumulate unreduced until the fold.
			...body.calls.map((callee, site) => {
				const target = local(site);
				const argument = local(site + 1);
				return `${indent}\t${target} = ${target} + ${callee}(${argument}, ${depth} + 1);`;
			}),
			`${indent}}`,
		];
	}
}

function functionSource(
	name: string,
	exported: boolean,
	body: Body,
	guard: number,
	random: () => number,
): string {
	const prefix = exported ? "export " : "";
	const prologue = (input: string, depth: string, indent: string) =>
		[
			`${indent}let t0 = ${input} % 1009;`,
			`${indent}let t1 = t0 + ${1 + Math.floor(random() * 97)};`,
			`${indent}let t2 = t0 * ${2 + Math.floor(random() * 7)};`,
			`${indent}let t3 = ${depth} + 1;`,
		].slice(0, body.locals);
	const fold = (indent: string) =>
		`${indent}return (${LOCALS.slice(0, body.locals)
			.map((name, index) => (index === 0 ? name : `${name} * ${index + 1}`))
			.join(" + ")}) % ${MODULUS};`;
	if (body.captures === 0) {
		return [
			`${prefix}function ${name}(x, d) {`,
			...prologue("x", "d", "\t"),
			...bodyLines(body, "d", guard, random, "\t"),
			fold("\t"),
			"}",
			"",
		].join("\n");
	}
	const captured = Array.from(
		{ length: body.captures },
		(_, capture) => `\tconst k${capture} = x % ${1009 + capture * 2} + ${capture + 1};`,
	);
	return [
		`${prefix}function ${name}(x, d) {`,
		...captured,
		"\tconst inner = (y, e) => {",
		...prologue("y", "e", "\t\t"),
		...bodyLines(body, "e", guard, random, "\t\t"),
		fold("\t\t"),
		"\t};",
		"\treturn inner(x, d);",
		"}",
		"",
	].join("\n");
}

/** Measures each body element by differencing generated probes through the compiler itself. */
export function calibrate(): Calibration {
	const random = () => 0.5;
	const size = (body: Partial<Body>, name = "f") => {
		const text = functionSource(
			name,
			false,
			{
				locals: 4,
				arithmetic: 0,
				branches: 0,
				loops: 0,
				calls: [],
				captures: 0,
				...body,
			},
			1,
			random,
		);
		const sizes = familySizes("probe.js", `${text}\nfunction g(x, d) { return x; }\n`);
		return sizes.get(body.captures ? `${name}/inner` : name)!;
	};
	const n = 60;
	const bases = [1, 2, 3, 4].map((locals) => size({ locals }));
	const base = bases[3]!;
	const per = (body: Partial<Body>) => {
		const measured = size(body);
		return {
			operations: (measured.operations - base.operations) / n,
			blocks: (measured.blocks - base.blocks) / n,
		};
	};
	const oneCall = size({ calls: ["g"] });
	const manyCalls = size({ calls: Array.from({ length: n + 1 }, () => "g") });
	const call = (manyCalls.operations - oneCall.operations) / n;
	return {
		base: bases,
		arithmetic: per({ arithmetic: n }).operations,
		branch: per({ branches: n }),
		loop: per({ loops: n }),
		guard: {
			operations: oneCall.operations - base.operations - call,
			blocks: oneCall.blocks - base.blocks,
		},
		call,
		capture:
			(size({ captures: n + 1 }).operations - size({ captures: 1 }).operations) / n,
	};
}

/** Statement counts that bring a body to its legacy size, as near as the elements allow. */
function planBody(
	calibration: Calibration,
	targetOperations: number,
	targetBlocks: number,
	callSites: number,
	captures: number,
) {
	// The most locals whose empty body still fits; a three-instruction function gets one.
	let locals = 1;
	while (locals < 4 && calibration.base[locals]!.operations <= targetOperations) locals++;
	const base = calibration.base[locals - 1]!;
	const fixedOperations =
		base.operations +
		(callSites > 0 ? calibration.guard.operations + callSites * calibration.call : 0) +
		captures * calibration.capture;
	const fixedBlocks = base.blocks + (callSites > 0 ? calibration.guard.blocks : 0);
	// Two branches per loop, the mix of the legacy code's conditionals and loops is unknown.
	const controlOperations =
		(2 * calibration.branch.operations + calibration.loop.operations) / 3;
	const controlBlocks = (2 * calibration.branch.blocks + calibration.loop.blocks) / 3;
	const room = targetOperations - fixedOperations;
	let control = Math.max(0, Math.round((targetBlocks - fixedBlocks) / controlBlocks));
	control = Math.max(0, Math.min(control, Math.floor(room / controlOperations)));
	const loops = Math.round(control / 3);
	const branches = control - loops;
	const used =
		fixedOperations +
		branches * calibration.branch.operations +
		loops * calibration.loop.operations;
	const arithmetic = Math.max(
		0,
		Math.round((targetOperations - used) / calibration.arithmetic),
	);
	return {
		locals,
		arithmetic,
		branches,
		loops,
		over: Math.max(0, fixedOperations - targetOperations),
	};
}

function moduleFile(module: number): string {
	return `lib/m${module}.js`;
}

/** Weighted sum of calls through aggregators of at most `PART_WIDTH` terms. */
function reduceCalls(
	prefix: string,
	calls: ReadonlyArray<string>,
	output: Array<string>,
): { expression: string; aggregators: number } {
	let aggregators = 0;
	const weighted = (terms: ReadonlyArray<string>) =>
		`(${terms.map((term, index) => `${term} * ${index + 1}`).join(" + ")}) % ${MODULUS}`;
	let level = [...calls];
	for (let depth = 0; level.length > PART_WIDTH; depth++) {
		const above: Array<string> = [];
		for (let first = 0; first < level.length; first += PART_WIDTH) {
			const name = `${prefix}_${depth}_${above.length}`;
			output.push(
				`function ${name}(x) {\n\treturn ${weighted(level.slice(first, first + PART_WIDTH))};\n}\n`,
			);
			aggregators++;
			above.push(`${name}(x)`);
		}
		level = above;
	}
	return { expression: level.length === 0 ? "0" : weighted(level), aggregators };
}

/** Executed operations the depth guard allows, estimated from body sizes and call sites. */
function estimatedDynamicOperations(
	shapes: ReadonlyArray<FunctionShape>,
	sample: GraphSample,
	depth: number,
	inputs: number,
): number {
	const position = new Map(shapes.map((shape, at) => [shape.index, at]));
	// Loops run two or three times, so a body executes somewhat more than its size.
	let cost = shapes.map((shape) => shape.targetOperations * 1.5);
	let total = cost.reduce((sum, value) => sum + value, 0);
	for (let level = 1; level <= depth; level++) {
		const next = new Array<number>(shapes.length).fill(0);
		for (let edge = 0; edge < sample.edges.from.length; edge++) {
			const caller = position.get(sample.edges.from[edge]!)!;
			const callee = position.get(sample.edges.to[edge]!)!;
			next[caller]! += sample.edges.sites[edge]! * cost[callee]!;
		}
		cost = next;
		total += cost.reduce((sum, value) => sum + value, 0);
	}
	return total * inputs;
}

/**
 * Which functions are exported, what each module imports, and the driver tree. Drivers
 * follow a breadth-first spanning tree of the import graph, so each module runs once
 * and a driver call never adds a module edge the sampled calls lack. Modules nothing
 * imports, and one module per otherwise unreachable cycle, are the entry's roots.
 */
export function driverTree(graph: LegacyGraph, sample: GraphSample) {
	const { functions } = graph;
	const exported = new Set<number>();
	const moduleImports = new Map<number, Map<number, Set<string>>>();
	const importName = (caller: number, callee: number, name: string) => {
		const byModule = moduleImports.get(caller) ?? new Map<number, Set<string>>();
		const names = byModule.get(callee) ?? new Set<string>();
		names.add(name);
		byModule.set(callee, names);
		moduleImports.set(caller, byModule);
	};
	for (let edge = 0; edge < sample.edges.from.length; edge++) {
		const caller = functions.module[sample.edges.from[edge]!]!;
		const callee = functions.module[sample.edges.to[edge]!]!;
		if (caller === callee) continue;
		exported.add(sample.edges.to[edge]!);
		importName(caller, callee, `f${sample.edges.to[edge]}`);
	}
	const importers = new Map<number, number>();
	for (const byModule of moduleImports.values())
		for (const callee of byModule.keys())
			importers.set(callee, (importers.get(callee) ?? 0) + 1);
	const children = new Map<number, Array<number>>();
	const visited = new Set<number>();
	const roots: Array<number> = [];
	const explore = (start: number) => {
		roots.push(start);
		visited.add(start);
		const queue = [start];
		while (queue.length > 0) {
			const module = queue.shift()!;
			const callees = [...(moduleImports.get(module)?.keys() ?? [])].sort(
				(a, b) => a - b,
			);
			for (const callee of callees) {
				if (visited.has(callee)) continue;
				visited.add(callee);
				const list = children.get(module) ?? [];
				list.push(callee);
				children.set(module, list);
				queue.push(callee);
			}
		}
	};
	for (const module of sample.modules) if (!importers.has(module)) explore(module);
	for (const module of sample.modules) if (!visited.has(module)) explore(module);
	for (const [parent, list] of children)
		for (const child of list) importName(parent, child, `run_m${child}`);
	return { exported, moduleImports, roots, children };
}

/** Writes the program for `sample` into `root`, which must be empty or absent. */
export function synthesize(
	graph: LegacyGraph,
	sample: GraphSample,
	root: string,
	options: { readonly calibration?: Calibration; readonly inputs: number },
): SynthesizedProgram {
	const calibration = options.calibration ?? calibrate();
	const { functions } = graph;
	const calls = new Map<number, Array<number>>();
	for (let edge = 0; edge < sample.edges.from.length; edge++) {
		const list = calls.get(sample.edges.from[edge]!) ?? [];
		for (let site = 0; site < sample.edges.sites[edge]!; site++)
			list.push(sample.edges.to[edge]!);
		calls.set(sample.edges.from[edge]!, list);
	}
	const shapes: Array<FunctionShape> = sample.functions.map((index) => ({
		index,
		module: functions.module[index]!,
		targetOperations: functions.instructions[index]!,
		targetBlocks: functions.blocks[index]!,
		captures: functions.captures[index]!,
		callSites: calls.get(index)?.length ?? 0,
		closure: functions.captures[index]! > 0,
	}));
	let depthGuard = 1;
	for (let depth = MAX_DEPTH; depth > 1; depth--) {
		if (
			estimatedDynamicOperations(shapes, sample, depth, options.inputs) <= DYNAMIC_BUDGET
		) {
			depthGuard = depth;
			break;
		}
	}

	const { exported, moduleImports, roots, children } = driverTree(graph, sample);

	mkdirSync(path.join(root, "lib"), { recursive: true });
	const files: Array<string> = [];
	const hash = createHash("sha256");
	let sourceBytes = 0;
	const write = (file: string, text: string) => {
		writeFileSync(path.join(root, file), text, { flag: "wx" });
		files.push(file);
		hash.update(file).update("\0").update(text);
		sourceBytes += Buffer.byteLength(text);
	};
	write("package.json", '{ "type": "module" }\n');

	const byModule = new Map<number, Array<FunctionShape>>();
	for (const shape of shapes) {
		const list = byModule.get(shape.module) ?? [];
		list.push(shape);
		byModule.set(shape.module, list);
	}
	let aggregators = 0;
	let functionsOverTarget = 0;
	let operationsOverTarget = 0;
	for (const module of sample.modules) {
		const parts: Array<string> = [];
		for (const [callee, names] of [
			...(moduleImports.get(module) ?? new Map<number, Set<string>>()),
		].sort(([left], [right]) => left - right)) {
			parts.push(
				`import { ${[...names].sort().join(", ")} } from "./${path.basename(moduleFile(callee))}";`,
			);
		}
		if (parts.length > 0) parts.push("");
		for (const shape of byModule.get(module)!) {
			const plan = planBody(
				calibration,
				shape.targetOperations,
				shape.targetBlocks,
				shape.callSites,
				shape.captures,
			);
			if (plan.over > 0) {
				functionsOverTarget++;
				operationsOverTarget += plan.over;
			}
			parts.push(
				functionSource(
					`f${shape.index}`,
					exported.has(shape.index),
					{
						locals: plan.locals,
						arithmetic: plan.arithmetic,
						branches: plan.branches,
						loops: plan.loops,
						calls: (calls.get(shape.index) ?? []).map((callee) => `f${callee}`),
						captures: shape.captures,
					},
					depthGuard,
					seededRandom(sample.seed ^ Math.imul(shape.index + 1, 0x9e3779b1)),
				),
			);
		}
		const reduced = reduceCalls(
			`p${module}`,
			[
				...byModule.get(module)!.map((shape) => `f${shape.index}(x, 0)`),
				...(children.get(module) ?? []).map((child) => `run_m${child}(x)`),
			],
			parts,
		);
		aggregators += reduced.aggregators;
		parts.push(
			`export function run_m${module}(x) {\n\treturn ${reduced.expression};\n}\n`,
		);
		write(moduleFile(module), parts.join("\n"));
	}

	const entryLines = roots.map(
		(module) => `import { run_m${module} } from "./${moduleFile(module)}";`,
	);
	entryLines.push("", "const n = Number(process.argv[2]);", "let s = 0;");
	roots.forEach((module, index) =>
		entryLines.push(`s = (s + run_m${module}(n) * ${index + 1}) % ${MODULUS};`),
	);
	entryLines.push("console.log(s);", "");
	write("main.js", entryLines.join("\n"));

	const flagged = (bit: number) =>
		sample.functions.filter((index) => (functions.flags[index]! & bit) !== 0).length;
	return {
		root,
		entry: path.join(root, "main.js"),
		files,
		sourceBytes,
		sourceSha256: hash.digest("hex"),
		depthGuard,
		roots,
		estimatedDynamicOperations: estimatedDynamicOperations(
			shapes,
			sample,
			depthGuard,
			options.inputs,
		),
		calibration,
		functions: shapes,
		scaffolding: {
			drivers: sample.modules.length,
			aggregators,
			closureOwners: shapes.filter((shape) => shape.closure).length,
			rootModules: roots.length,
		},
		dropped: {
			asyncAsPlainFunctions: flagged(32),
			generatorsAsPlainFunctions: flagged(16),
			openCallSitesAsArithmetic: sample.functions.reduce(
				(sum, index) => sum + functions.openCallSites[index]!,
				0,
			),
			environmentSlotsNotModeled: sample.functions.reduce(
				(sum, index) => sum + functions.environmentSlots[index]!,
				0,
			),
			functionsOverTarget,
			operationsOverTarget,
		},
	};
}
