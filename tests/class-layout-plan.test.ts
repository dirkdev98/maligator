import { expect, test } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { parseModule } from "../src/compiler/frontend/parser.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import {
	compilerProgramFactsFromConfig,
	programClosureCertificate,
	withProgramClosure,
} from "../src/compiler/shared/compiler-facts.ts";
import {
	deserializeCompilerArtifact,
	serializeCompilerArtifact,
} from "../src/compiler/target/compiler-artifact-codec.ts";
import type { ProgramImage } from "../src/compiler/target/program-image.ts";

function compile(source: string): ProgramImage {
	const semantic = analyzeSourceAndRunSemanticAnalysis(
		source,
		"/class-layout-plan.mjs",
		parseModule(source),
	);
	return compileSemanticProgramToProgramImage(semantic);
}

function layoutNames(image: ProgramImage): Array<Array<string>> {
	const text = (index: number) =>
		String.fromCharCode(...(image.runtime.stringConstants[index] ?? []));
	return (image.native.classLayouts ?? []).map((layout) =>
		layout.keys.map((key) => (key < 0 ? "#" : text(key))),
	);
}

function classLayoutSites(image: ProgramImage): Array<string> {
	return image.native.functions.flatMap((fn) =>
		fn.instructions.flatMap((plan, ip) =>
			plan?.kind === "class-layout"
				? [`${fn.body.instructions[ip]!.opcode}:${plan.site.kind}`]
				: [],
		),
	);
}

const source = `
	class Point {
		#tag = 1;
		x = 0;
		constructor(x, y) { this.x = x; this.y = y; }
		norm() { return this.x * this.x + this.y * this.y; }
		tag() { return this.#tag; }
	}
	class Point3 extends Point {
		constructor(x, y, z) { super(x, y); this.z = z; }
		norm() { return super.norm() + this.z * this.z; }
	}
	class Partial {
		constructor(flag) { this.a = 1; if (flag) this.b = 2; this.c = 3; }
		sum() { return this.a + this.c; }
	}
	class Validated {
		constructor(value) {
			if (value < 0) throw new RangeError();
			if (value > 0) this.first = value;
			else this.first = 0;
			this.last = value;
		}
	}
	const points = [new Point(1, 2), new Point3(1, 2, 3), new Partial(true)];
	let total = 0;
	for (const point of points) total += point.norm?.() ?? point.sum();
	globalThis.total = total + points[0].tag();
	globalThis.validated = new Validated(1);
`;

test("class layouts follow constructor key order and stop at conditional keys", () => {
	const image = compile(source);
	expect(layoutNames(image)).toEqual(
		expect.arrayContaining([
			// The class brand precedes its private field.
			["#", "#", "x", "y"],
			["#", "#", "x", "y", "z"],
			["a"],
			["first", "last"],
		]),
	);
});

test("method bodies guard their receiver's fields and methods, constructors do not", () => {
	const image = compile(source);
	const sites = classLayoutSites(image);
	expect(sites).toContain("LOAD_PROPERTY_STATIC:slot");
	expect(sites).toContain("LOAD_PROPERTY_STATIC:method");
	expect(sites).toContain("LOAD_PRIVATE:slot");
	expect(sites.some((site) => site.startsWith("STORE_PROPERTY_STATIC"))).toBe(false);
	const roundTripped = deserializeCompilerArtifact(serializeCompilerArtifact(image));
	expect(roundTripped.native.classLayouts).toEqual(image.native.classLayouts);
	expect(classLayoutSites(roundTripped)).toEqual(sites);
});

test("a name that plain objects own as data keeps its guard only where it is called", () => {
	const image = compile(`
		class Kernel {
			#ops = [1, 2];
			opcode(index) { return this.#ops[index]; }
		}
		const columns = { opcode: [3, 4] };
		function read(kernel, index) { return kernel.opcode(index) + columns.opcode[index]; }
		globalThis.total = read(new Kernel(), 1);
	`);
	const name = (index: number) =>
		String.fromCharCode(...(image.runtime.stringConstants[index] ?? []));
	const read = image.native.functions.find(
		(fn) => name(fn.body.nameStringIndex) === "read",
	)!;
	const sites = read.instructions.flatMap((plan, ip) =>
		plan?.kind === "class-layout"
			? [`${read.body.instructions[ip]!.opcode}:${plan.site.kind}`]
			: [],
	);
	expect(sites).toEqual(["LOAD_PROPERTY_STATIC:method"]);
});

function functionSites(image: ProgramImage, functionName: string) {
	const name = (index: number) =>
		String.fromCharCode(...(image.runtime.stringConstants[index] ?? []));
	const fn = image.native.functions.find(
		(candidate) => name(candidate.body.nameStringIndex) === functionName,
	)!;
	return fn.instructions.flatMap((plan, ip) =>
		plan?.kind === "class-layout" && fn.body.instructions[ip]!.opcode === "CALL"
			? [plan.site]
			: [],
	);
}

test("a call of a guarded read accessor carries the read its method computes", () => {
	const image = compile(`
		class Store {
			#retired = false;
			#ops;
			#columns;
			constructor(ops, columns) { this.#ops = ops; this.#columns = columns; }
			retire() { this.#retired = true; }
			opcode(id) {
				if (this.#retired) throw new Error("retired");
				const op = this.#ops[id] ?? -1;
				if (op < 0) throw new Error("not an operation");
				return op;
			}
			block(id) {
				if (this.#retired) throw new Error("retired");
				return this.#columns.block[id] ?? 0;
			}
		}
		function read(stores, id) { return stores[id & 1].opcode(id) + stores[0].block(id); }
		globalThis.total = read([new Store([1], { block: [2] })], 0);
	`);
	const sites = functionSites(image, "read");
	expect(sites.map((site) => site.kind)).toEqual(["accessor", "accessor"]);
	const steps = sites.map((site) => site.accessors![0]!.steps.map((step) => step.kind));
	expect(steps[0]).toEqual(
		expect.arrayContaining(["slot", "require", "element", "compare"]),
	);
	expect(steps[1]).toEqual(
		expect.arrayContaining(["slot", "named", "element", "select"]),
	);
	// Each named read gets a cache row of its own.
	expect(sites[1]!.row).toBe(0);
	const roundTripped = deserializeCompilerArtifact(serializeCompilerArtifact(image));
	expect(functionSites(roundTripped, "read")).toEqual(sites);
});

test("a call of a method that validates through a private helper reads the helper's checks too", () => {
	const image = compile(`
		class Store {
			#retired = false;
			#ops;
			constructor(ops) { this.#ops = ops; }
			#require(id) {
				if (this.#retired) throw new Error("retired");
				const op = this.#ops[id] ?? -8;
				if (op === -8)
					throw new Error(\`unknown \${id} (\${typeof id}, \${id * 2}, \${id + 1}, \${id - 1}, \${id / 2}, \${id % 3}) of \${this.#ops.length}\`);
				return op;
			}
			checked(id) {
				const op = this.#require(id);
				if (op < 0) throw new Error("not an operation");
				return op;
			}
		}
		function read(stores, id) { return stores[id & 1].checked(id); }
		globalThis.total = read([new Store([1])], 0);
	`);
	const [site] = functionSites(image, "read");
	expect(site?.kind).toBe("accessor");
	expect(site!.accessors![0]!.steps.map((step) => step.kind)).toEqual(
		expect.arrayContaining(["slot", "require", "element", "compare"]),
	);
});

test("a method that writes or calls on its common path keeps a plain call", () => {
	const image = compile(`
		class Counter {
			#count = 0;
			#ops = [1, 2];
			next(id) { this.#count++; return this.#ops[id]; }
			label(id) { return this.describe(this.#ops[id]); }
			describe(op) { return "op" + op; }
		}
		function read(counters, id) { return counters[0].next(id) + counters[0].label(id); }
		globalThis.total = read([new Counter()], 1);
	`);
	expect(functionSites(image, "read")).toEqual([]);
});

test("class reserves cover the current constructor and its captured heritage", () => {
	const image = compile(`
		function make(value) {
			class Base {
				constructor(x) { if (x < 0) throw new Error(); this.x = x; }
			}
			class Middle extends Base {
				constructor(x) {
					if (x === 0) super(1); else super(x);
					if (x > 0) this.x = x + 1;
					this.y = x;
				}
			}
			class Derived extends Middle {
				constructor(x) { super(x); if (x > 1) this.optional = x; this.z = x; }
			}
			class Grandchild extends Middle {
				constructor(x) { super(x); this.w = x; }
			}
			return [new Base(value), new Middle(value), new Derived(value), new Grandchild(value)];
		}
		globalThis.made = make(1);
	`);
	expect(layoutNames(image)).toEqual(
		expect.arrayContaining([["x"], ["x", "y"], ["x", "y", "w"]]),
	);
	const name = (index: number) =>
		String.fromCharCode(...(image.runtime.stringConstants[index] ?? []));
	const reserves = image.runtime.functions
		.filter((fn) => fn.isClassConstructor)
		.map((fn) => [name(fn.nameStringIndex), fn.constructorSlotReserve]);
	expect(reserves).toEqual(
		expect.arrayContaining([
			["Base", 1],
			["Middle", 2],
			["Derived", 4],
			["Grandchild", 3],
		]),
	);
});

test("a name-guessed method site skips receivers Core proves are Arrays or collections", () => {
	const sourcePath = "/class-layout-brands.mjs";
	const source = `
		class Bag {
			#items = [];
			push(value) { this.#items.push(value); return this; }
			has(value) { return this.#items.includes(value); }
			get(index) { return this.#items[index]; }
		}
		function fill(bag, values) {
			const seen = new Set();
			const list = [];
			const index = new Map();
			for (const value of values) {
				if (seen.has(value) || bag.has(value)) continue;
				seen.add(value);
				list.push(value);
				index.set(value, list.length);
			}
			return index.get(values[0]) + list.length;
		}
		globalThis.total = fill(new Bag().push(3), [1, 2, 1, 3]);
	`;
	const image = compileSemanticProgramToProgramImage(
		analyzeSourceAndRunSemanticAnalysis(source, sourcePath, parseModule(source)),
		{
			facts: withProgramClosure(
				compilerProgramFactsFromConfig(resolveBuildConfig({})),
				programClosureCertificate({ kind: "whole-program", entry: sourcePath }, [], []),
			),
		},
	);
	const name = (index: number) =>
		String.fromCharCode(...(image.runtime.stringConstants[index] ?? []));
	const fill = image.native.functions.find(
		(fn) => name(fn.body.nameStringIndex) === "fill",
	)!;
	const guarded = fill.instructions.flatMap((plan, ip) => {
		const instruction = fill.body.instructions[ip]!;
		return plan?.kind === "class-layout" && instruction.opcode === "LOAD_PROPERTY_STATIC"
			? [name(instruction.stringIndex)]
			: [];
	});
	expect(guarded).toEqual(["has"]);
});
