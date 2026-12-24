import { createContext, runInContext, runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { discoveryCase, discoveryShards } from "../scripts/fuzz/batch.ts";
import { builtinFamilies } from "../scripts/fuzz/builtins/families.ts";
import {
	builtinMembers,
	intrinsicOwners,
	oracleUnavailable,
} from "../scripts/fuzz/builtins/manifest.ts";
import {
	callPaths,
	expressionForms,
	familyNames,
	generate,
	laterCallPaths,
	laterConsumers,
	laterReadContexts,
	loopShapes,
	programSize,
	programSizeCeiling,
	readContexts,
	sides,
} from "../scripts/fuzz/generator.ts";
import type { Program, ProgramSize, ScaffoldSize } from "../scripts/fuzz/generator.ts";
import { decisions, issueBody, issueTitle } from "../scripts/fuzz/issues.ts";
import type { Finding, Issue, Report } from "../scripts/fuzz/issues.ts";
import {
	confirmation,
	perfSignature,
	screens,
	slowdownThresholds,
} from "../scripts/fuzz/perf.ts";
import type { Measurement, Pair } from "../scripts/fuzz/perf.ts";
import { buildConfig, programText } from "../scripts/fuzz/program.ts";
import { closureComment } from "../scripts/fuzz/resolution.ts";
import { classify, comparisonWorkload, digest } from "../scripts/fuzz/runner.ts";
import type { CaseResult } from "../scripts/fuzz/runner.ts";
import { shrink, shrinkSlowdown } from "../scripts/fuzz/shrink.ts";

function seedFor(matches: (p: Program) => boolean) {
	for (let i = 1; i <= 131072; i++) {
		const seed = Math.imul(i, 2654435761) >>> 0;
		if (matches(generate(seed))) return seed;
	}
	throw new Error("No matching fuzz case");
}

const urlSeed = seedFor(
	(p) =>
		p.family === "url" &&
		p.operation === "params.toString()" &&
		p.transition === 'url.search = "?a=two+words&b=%2B";',
);
const evalSeed = seedFor((p) => !!p.engine?.eval);

// Zeroes every choice from `start` on that a reduction may lower, which also drops all but
// the first operation.
function reducedFrom(program: Program, start: number) {
	const kept = new Set(program.operationChoices);
	return program.choices.map((choice, slot) =>
		slot < start || kept.has(slot) ? choice : 0,
	);
}

// The shape choices drawn before the two size choices that open multi-operation draws.
function earlierShapeChoices(program: Program) {
	const sizes = program.operationChoices![0]! - 2;
	return program.shapeChoices!.filter((slot) => slot < sizes);
}

function sampleOutput(program: Program) {
	return program.labels.map((label) => `${label}=undefined:undefined\n`).join("");
}

function observations(program: Program, node: string, production = node): CaseResult {
	const reference = { status: "success", runs: 2, output: node } as const;
	return classify(program, {
		node: reference,
		interpreted: reference,
		development: reference,
		production: { ...reference, output: production },
	});
}

it("accounts for the standard callable and accessor descriptors exposed by Node", () => {
	const globals =
		`eval isFinite isNaN parseFloat parseInt decodeURI decodeURIComponent encodeURI encodeURIComponent
		escape unescape AggregateError Array ArrayBuffer AsyncDisposableStack BigInt BigInt64Array BigUint64Array Boolean
		DataView Date DisposableStack Error EvalError FinalizationRegistry Float16Array Float32Array Float64Array
		Function Int8Array Int16Array Int32Array Iterator Map Number Object Promise Proxy RangeError ReferenceError
		RegExp Set SharedArrayBuffer String SuppressedError Symbol SyntaxError TypeError Uint8Array Uint8ClampedArray
		Uint16Array Uint32Array URIError WeakMap WeakRef WeakSet Atomics JSON Math Reflect`.split(
			/\s+/,
		);
	const expected = new Set<string>();
	const symbols = new Map(
		Object.getOwnPropertyNames(Symbol).flatMap((name) => {
			const value: unknown = Reflect.get(Symbol, name);
			return typeof value === "symbol" ? [[value, name] as const] : [];
		}),
	);
	function inspect(owner: string, value: object) {
		for (const key of Reflect.ownKeys(value)) {
			if (typeof key === "symbol" && !symbols.has(key)) continue;
			const name = typeof key === "symbol" ? `@${symbols.get(key)!}` : key;
			const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
			const id = `${owner}.${name}`;
			if (typeof descriptor.value === "function") expected.add(id);
			if (descriptor.get) expected.add(`get ${id}`);
			if (descriptor.set) expected.add(`set ${id}`);
		}
	}
	for (const name of globals) {
		const value = Object.getOwnPropertyDescriptor(globalThis, name)?.value as
			| object
			| undefined;
		if (!value) continue;
		if (typeof value === "function") expected.add(`globalThis.${name}`);
		inspect(name, value);
		const proto = Object.getOwnPropertyDescriptor(value, "prototype")?.value as
			| object
			| undefined;
		if (proto) inspect(`${name}.prototype`, proto);
	}
	for (const [owner, expression] of Object.entries(intrinsicOwners))
		inspect(owner, runInNewContext(expression) as object);
	const scheduled = new Set(builtinFamilies.flatMap((f) => f.operations));
	expect(
		builtinMembers
			.filter((m) => m.excluded === oracleUnavailable && expected.has(m.id))
			.map((m) => m.id),
	).toEqual([]);
	const accounted = builtinMembers
		.filter((m) => scheduled.has(m.id) || m.excluded?.trim())
		.map((m) => m.id);
	expect(accounted.length).toBe(new Set(accounted).size);
	expect([...expected].filter((id) => !accounted.includes(id))).toEqual([]);
});

it("replays each family's operation as its scenario choices are reduced", () => {
	const covered = new Set<string>();
	const operations = new Set<string>();
	for (let i = 1; i <= 1024; i++) {
		const seed = Math.imul(i, 2654435761) >>> 0;
		const original = generate(seed);
		const key = JSON.stringify([original.family, original.operation]);
		if (operations.has(key)) continue;
		operations.add(key);
		const recipe = [...original.choices];
		const operationSlots = new Set([
			...original.operationChoices!,
			...original.dropChoices!,
		]);
		for (let slot = recipe.length - 1; slot >= original.fixedChoices!; slot--) {
			if (operationSlots.has(slot)) continue;
			recipe[slot] = 0;
			const replay = generate(seed, recipe);
			expect([replay.family, replay.operation, replay.choices]).toEqual([
				original.family,
				original.operation,
				recipe,
			]);
		}
		covered.add(original.family);
	}
	expect(covered).toEqual(new Set(familyNames));
});

// The label prefix that names each shape choice, in recipe order.
const shapeKinds = [
	["read context", "read in "],
	["call path", "called via "],
	["interleaved work", "with "],
	["result consumer", "consumed by "],
	["loop form", "in a"],
] as const;

const shapedSeed = seedFor(
	(p) =>
		p.family !== "combined" &&
		p.shapeChoices!.every((slot, i) =>
			i < shapeKinds.length ? p.choices[slot]! > 0 : p.choices[slot] === 0,
		),
);

function plainShape(seed: number) {
	const program = generate(seed);
	const recipe = [...program.choices];
	for (const slot of program.shapeChoices!) recipe[slot] = 0;
	return generate(seed, recipe);
}

function divergentResult(program: Program, diverges = true): CaseResult {
	const output = sampleOutput(program);
	return observations(
		program,
		output,
		diverges
			? output.replace("after.result=undefined:undefined", "after.result=boolean:true")
			: output,
	);
}

it("reduces a divergence that every shape shows to the plain shape", async () => {
	const original = generate(shapedSeed);
	const { program } = await shrink(shapedSeed, original, divergentResult(original), (p) =>
		Promise.resolve(divergentResult(p)),
	);
	expect(program.shape).toBe("plain");
});

function showsShape(program: Program, prefix: string) {
	return program.shape!.split(", ").find((part) => part.startsWith(prefix));
}

it.each(shapeKinds.map(([kind, prefix], dimension) => ({ kind, prefix, dimension })))(
	"keeps only the $kind a divergence needs",
	async ({ prefix, dimension }) => {
		const needsShape = (p: Program) => divergentResult(p, !!showsShape(p, prefix));
		const original = generate(shapedSeed);
		const { program } = await shrink(shapedSeed, original, needsShape(original), (p) =>
			Promise.resolve(needsShape(p)),
		);
		const recipe = [...original.choices];
		for (const [i, slot] of original.shapeChoices!.entries())
			recipe[slot] = i === dimension ? 1 : 0;
		expect(program.shape).toBe(generate(shapedSeed, recipe).shape);
	},
);

it("replays a saved single-context recipe with its recorded source digest", () => {
	const program = generate(2060778819, [25, 0, 1, 1, 14, 8, 0, 3, 0, 0, 2]);
	expect(digest(programText(program))).toBe(
		"316035da7ae555697294c5eaa4168f6772838eb5c054b705a694410214902e14",
	);
});

it("replays a saved nested-context recipe from before expression and state forms", () => {
	const program = generate(2719180108, [8, 1, 0, 22, 2, 0, 0, 0, 0, 0, 23, 15]);
	expect(program.shape).toBe(
		"read in default-parameter inside object-getter inside class-private, called via helpers-2",
	);
	expect(digest(programText(program))).toBe(
		"118d9d1b42f68b1dfe577a8bf6d2f196ca2a57a82199bbc2b4bd2a50e546d19d",
	);
});

it("keeps the original receiver and arguments in contexts allowed for frame-sensitive operations", () => {
	for (const context of [...readContexts, ...laterReadContexts].filter(
		(context) => !context.moves,
	)) {
		const read = context.render("", "this === holder && arguments[0] === holder");
		const result: unknown = runInNewContext(`"use strict"; const holder = {}; ${read}
			holder.read = read; holder.read(holder);`);
		expect(result, context.name).toBe(true);
	}
});

it("keeps a component's receiver on call paths allowed for receiver-sensitive operations", () => {
	for (const path of [...callPaths, ...laterCallPaths].filter((path) => !path.detaches)) {
		const target = "holder.read";
		const result: unknown = runInNewContext(`"use strict"; let ctxWork = 0, i = 0;
			const holder = { read() { return this === holder && arguments.length === 0; } };
			${path.setup?.([target], [(result) => result]) ?? ""} ${path.call(target, 0)};`);
		expect(result, path.name).toBe(true);
	}
});

it.each([
	{ name: "paired-do-while", sites: 2, firstSiteReads: 6 },
	{ name: "try-paired", sites: 2, firstSiteReads: 4 },
	{ name: "state-machine", sites: 2, firstSiteReads: 5 },
	{ name: "catch-bound", sites: 2, firstSiteReads: 4 },
	{ name: "op-dispatch", sites: 3, firstSiteReads: 3 },
])(
	"spreads the reads of a $name loop over its $sites read sites",
	({ name, sites: siteCount, firstSiteReads }) => {
		const loop = loopShapes.find((shape) => shape.name === name)!;
		const sites: Array<TemplateStringsArray> = [];
		runInNewContext(loop.render("record(site`read`);"), {
			iterations: 8,
			site: (strings: TemplateStringsArray) => strings,
			record: (strings: TemplateStringsArray) => sites.push(strings),
		});
		expect(new Set(sites).size).toBe(siteCount);
		expect(sites.filter((site) => site === sites[0]).length).toBe(firstSiteReads);
	},
);

it("replays the recorded source and phase signature of an expression and state recipe", () => {
	const program = generate(147926525, [43, 2, 2, 5, 10, 11, 4, 0, 2, 2, 1, 0, 0, 2, 1]);
	expect(digest(programText(program))).toBe(
		"e20c7a367183c4d1c9daf3a2038d0b19771610396ef3fe4dccf635782238ef9c",
	);
	expect(perfSignature(program, "after")).toBe(
		"8f0d0249727459008df95425e11299e41fbbcbf7d0a0db78bb3d7029935c6705",
	);
});

it("replays an async recipe recorded before async paths with its source and signature", () => {
	const program = generate(3491202083, [17, 0, 1, 1, 0, 5, 0, 0, 0, 2, 1, 0, 0]);
	expect(digest(programText(program))).toBe(
		"c5989f972003e18e9e1052a0349b13640c6c396e975043405a5e9da9101e4f1a",
	);
	expect(perfSignature(program, "after")).toBe(
		"cce465f4ad71406f125c883154c9c9862ce13733c80432fef0501c9cd251b7dc",
	);
});

it("replays a work recipe recorded before allocating work with its source and signature", () => {
	const program = generate(2644178003, [54, 0, 0, 2, 0, 2, 4, 1, 0, 1, 1, 0, 0]);
	expect(program.shape).toBe(
		"called via helpers-2, with push-pop work, consumed by typeof-dispatch",
	);
	expect(digest(programText(program))).toBe(
		"6ea3edb59a185732cc7260347621c4d38b2e1035f396df1b4bbf1127d568b9c4",
	);
	expect(perfSignature(program, "after")).toBe(
		"230a53de5e90a20b6e7c0ccf4265b7d0db3822e33f296b083e257395fbe27ab8",
	);
});

it("replays a tagged, unrolled loop with its recorded source and phase signature", () => {
	const program = generate(3668339987, [83, 55, 0, 3, 0, 0, 0, 12, 4, 4, 4, 1, 0, 0, 4]);
	expect(digest(programText(program))).toBe(
		"6658133a2dcf4110589b5c3393408ffaa8c7bb03fd8b16bc8756bfaa068c4794",
	);
	expect(perfSignature(program, "after")).toBe(
		"4c2e9708cdc5fbf2b65731b569a453c51019eb56d8b572532f1ae7132858a303",
	);
});

it("replays an overridden-method, paired do-while recipe with its recorded source and phase signature", () => {
	const program = generate(3668339987, [83, 55, 0, 3, 0, 0, 0, 13, 4, 4, 5, 1, 0, 0, 5]);
	expect(program.shape).toBe(
		"called via overridden-method, with push-pop work, consumed by nullish-check, in a paired-do-while loop, carrying changing-record state",
	);
	expect(digest(programText(program))).toBe(
		"1536a399726782b182f17ba18aa7ae69b54dc21b39956f245f2873f8f7afda44",
	);
	expect(perfSignature(program, "after")).toBe(
		"0aab19c4dcfbf432f0373cab31eb38765acfe623ab4998cc72e17cb5be90f581",
	);
});

it("replays a deferred-closure, switch-fallthrough recipe with its recorded source and phase signature", () => {
	const program = generate(8047, [42, 2, 0, 3, 7, 15, 1, 2, 7, 3, 1, 0, 32, 0, 5]);
	expect(program.shape).toBe(
		"read in nested-blocks inside sibling-closures, called via deferred-closure, with object-literal work, consumed by compare-previous, in a switch-fallthrough loop, carrying changing-record state",
	);
	expect(digest(programText(program))).toBe(
		"c6419b5ef4e45640f93444a6d7ae02625972423a876b5bec43bb187d995670c0",
	);
	expect(perfSignature(program, "after")).toBe(
		"f725fea08ec66c190e508262884b1bae699a3d2cbd1b6ab097b17053aa8c6f2c",
	);
});

it("replays a labeled-block, carried-getter recipe with its recorded source and phase signature", () => {
	const program = generate(7996, [42, 0, 1, 2, 33, 17, 0, 3, 0, 2, 0, 0, 0, 7, 7]);
	expect(program.shape).toBe(
		"read in labeled-block, called via carried-getter, consumed by truthiness, with destructuring-defaults expressions, carrying optional-record state",
	);
	expect(digest(programText(program))).toBe(
		"ff3b35d981c7f9d12860d3e74150f344704f93b1544865393acc4a812c136f20",
	);
	expect(perfSignature(program, "after")).toBe(
		"aab01e7b99ec1d5b5f090727e70614d54e34b4831b91c62b779f214d0b70905d",
	);
});

it("replays a nested-return, try-wrapped recipe with its recorded source and phase signature", () => {
	const program = generate(39941, [33, 0, 1, 1, 36, 19, 0, 2, 12, 3, 1, 0, 0, 8, 6]);
	expect(program.shape).toBe(
		"read in nested-return, called via constructed-box, consumed by compare-previous, in a try-wrapped loop, with template-fold expressions, carrying logical-record state",
	);
	expect(digest(programText(program))).toBe(
		"8567b768fccaa84ebf3465234d78e9326bec9a887694621ee98630d0eded788c",
	);
	expect(perfSignature(program, "after")).toBe(
		"1c4671129593d7c97e77517dd656836db93723888aa634767080166d4a1010d3",
	);
});

it("replays a default-initializer, catch-bound recipe with its recorded source and phase signature", () => {
	const program = generate(4100, [22, 4, 0, 3, 21, 21, 0, 0, 13, 2, 2, 31, 0, 10, 0]);
	expect(program.shape).toBe(
		"read in immediate-closure inside unwind-finally, called via default-initializer, in a catch-bound loop, with view-assignment expressions",
	);
	expect(digest(programText(program))).toBe(
		"9ffd17a03c3b78cb4d3a903c732c5067bd23dda858df43140768da23057ae978",
	);
	expect(perfSignature(program, "after")).toBe(
		"dc97d9aa0bd60ea979cfd5a5b270104fc41ecd191ee1fffdef576345c80f3e57",
	);
});

it("replays a shadowed-capture, middle-getter, op-dispatch recipe with its recorded source and phase signature", () => {
	const program = generate(8047, [42, 2, 0, 3, 8, 26, 1, 2, 14, 3, 1, 0, 37, 0, 7]);
	expect(program.shape).toBe(
		"read in comma-conditional inside shadowed-capture, called via middle-getter, with object-literal work, consumed by compare-previous, in an op-dispatch loop, carrying optional-record state",
	);
	expect(digest(programText(program))).toBe(
		"e6766cf16e6e0b74bfe02d4175e92ef1d60beceb73995575b813777b4c6f2c77",
	);
	expect(perfSignature(program, "after")).toBe(
		"4bac758a8bf180515eb5be1d325fc1fc6fceecbcb147f56d65884d37c911ca80",
	);
});

it("replays a catch-destructure, brand-check, optional-links recipe with its recorded source and phase signature", () => {
	const program = generate(1409422832, [64, 0, 1, 1, 7, 27, 0, 4, 0, 0, 2, 38, 0, 13, 0]);
	expect(program.shape).toBe(
		"read in nested-blocks inside catch-destructure, called via brand-check, consumed by nullish-check, with optional-links expressions",
	);
	expect(digest(programText(program))).toBe(
		"c151a49299e421875bfb2c12e2c3ed66059349381d3aedbd163c943476c57a13",
	);
	expect(perfSignature(program, "after")).toBe(
		"4147a3857da3a8527f437a95ad04dbbec4da929d266e0ae257e2be27075f9075",
	);
});

it("replays a scaffolded-read, wide-receiver, three-operation recipe with its recorded source and phase signature", () => {
	const program = generate(
		782112701,
		[
			32, 2, 1, 0, 31, 2, 3, 0, 1, 1, 4, 5, 3, 1, 7, 25, 0, 69, 0, 2, 1, 3, 0, 0, 32, 2,
			42, 0, 0, 0, 1, 1, 1,
		],
	);
	expect(program.shape).toBe(
		"right read in do-while inside sibling-closures, third read in scaffolded-25, called via receivers-6, with array-literal work, consumed by truthiness, with comma-sequence expressions, carrying changing-record state",
	);
	expect(digest(programText(program))).toBe(
		"41876a73bea15638501c34099cb7543f582206e1d19a37dbf1f20a7cc7ef4297",
	);
	expect(perfSignature(program, "after")).toBe(
		"38f44c0c3cbaa159d18708fc2f45a31264cc3f7cfb169134db6033df63856d06",
	);
});

it("replays a helper-calling scaffolded read and helper recipe with its recorded source and phase signature", () => {
	const program = generate(
		1576117052,
		[
			30, 0, 2, 0, 42, 30, 0, 1, 11, 1, 0, 0, 0, 0, 0, 5, 2, 3, 66, 6, 0, 2, 9, 0, 0, 0,
			1, 1, 1,
		],
	);
	expect(program.shape).toBe(
		"left read in scaffolded-35-calls, right read in optional-holder, called via scaffolded-helper-35-calls, consumed by typeof-dispatch, in a state-machine loop",
	);
	expect(digest(programText(program))).toBe(
		"e4460ff1934bc8cf2c2cfe5d5b2c5c92eb2bf3e777cbd63d7c38ed9fb1da18e9",
	);
	expect(perfSignature(program, "after")).toBe(
		"1a6701ea4a01f4f1ade09e3ce00361174957e33c3aaa0e4e19b642255885f896",
	);
});

it("replays a helper-calling scaffolded read, seven-receiver, three-operation recipe with its recorded source and phase signature", () => {
	const program = generate(
		782112701,
		[
			32, 2, 1, 0, 31, 2, 3, 0, 1, 1, 4, 5, 4, 2, 7, 25, 0, 69, 0, 2, 1, 3, 0, 0, 32, 2,
			42, 0, 0, 0, 1, 1, 1, 1,
		],
	);
	expect(program.shape).toBe(
		"right read in do-while inside sibling-closures, third read in scaffolded-30-calls, called via receivers-7, with array-literal work, consumed by truthiness, with comma-sequence expressions, carrying changing-record state",
	);
	expect(digest(programText(program))).toBe(
		"b0b7f5e92289609b3083cb1286b07647133ba9d2bb446c826c5d2cc2d6c09895",
	);
	expect(perfSignature(program, "after")).toBe(
		"a6581b80a8cb6ab24f10f5a4f3315f7052a82d59800c9a22fbc2903f55f5d6b9",
	);
});

it("replays a mixed helper-calling scaffolded read, two-helper, two-operation recipe with its recorded source and phase signature", () => {
	const program = generate(
		2192218355,
		[
			77, 44, 0, 0, 24, 29, 0, 2, 4, 3, 1, 0, 0, 0, 0, 0, 1, 3, 47, 1, 0, 0, 2, 42, 0, 0,
			0, 1, 1, 1, 1,
		],
	);
	expect(program.shape).toBe(
		"left read in switch-middle-default, right read in scaffolded-10-calls-mixed, called via two-helpers, consumed by compare-previous, in an unrolled loop",
	);
	expect(digest(programText(program))).toBe(
		"43e599e77fd8207a30e5dc290cd70dd952120d72241296130a923eed507ffb3d",
	);
	expect(perfSignature(program, "after")).toBe(
		"d9bab5e36b6c7f01e154b355381d663919b006eb3bad6177022552af9a417c6d",
	);
});

it("replays a block-function, rest-parameter, keyed-tally recipe with its recorded source and phase signature", () => {
	const program = generate(
		4055616904,
		[
			46, 0, 3, 0, 41, 23, 0, 4, 13, 0, 1, 0, 0, 0, 0, 4, 0, 4, 28, 1, 0, 0, 0, 0, 1, 1,
			0, 0, 2, 1, 1,
		],
	);
	expect(program.shape).toBe(
		"left read in block-function, called via rest-parameters, consumed by keyed-tally, in a catch-bound loop",
	);
	expect(digest(programText(program))).toBe(
		"415aa79b1efb991dff731dd58031e137c2e24dc71a0a0640a1353fee669a626c",
	);
	expect(perfSignature(program, "after")).toBe(
		"69850f61bf890e569c967b98fe5eac0b3d01ba5c7fca502ad47094412269d072",
	);
});

it("replays a block-function, constructor-fields, keyed-tally recipe with its recorded source and phase signature", () => {
	const program = generate(
		4055616904,
		[
			46, 0, 3, 0, 41, 23, 0, 4, 13, 0, 1, 0, 0, 0, 0, 4, 0, 4, 28, 1, 0, 0, 0, 0, 1, 1,
			0, 0, 2, 2, 1,
		],
	);
	expect(program.shape).toBe(
		"left read in block-function, called via constructor-fields, consumed by keyed-tally, in a catch-bound loop",
	);
	expect(digest(programText(program))).toBe(
		"f72b6bd66dbf65d3d0bd9bc13bbde8cd28517916024a898a1f11804d6d532363",
	);
	expect(perfSignature(program, "after")).toBe(
		"c751aa8db46c2475fa1f55df7c4860e229be2622fdf8d42806048b4ebb228426",
	);
});

it("replays a following block-function, block-function-helper recipe with its recorded source and phase signature", () => {
	const program = generate(
		2563011894,
		[
			73, 1, 2, 0, 5, 5, 0, 9, 3, 1, 0, 0, 1, 0, 7, 67, 2, 60, 0, 1, 0, 2, 0, 34, 0, 0, 0,
			1, 1, 1, 1, 1, 3, 3, 0, 2,
		],
	);
	expect(program.shape).toBe(
		"third read in block-function, called via block-function-helper, with young-into-old work, in a comma-update loop",
	);
	expect(digest(programText(program))).toBe(
		"f68ba1d2c144ff029f4754779c959b77a47177d8a8456e76df52dfe7e59ff154",
	);
	expect(perfSignature(program, "after")).toBe(
		"4cbb9434df2ab71f7207b1fc083e78e4cf70932d5d6f96f3f3517332892a432c",
	);
});

it("replays a following block-function, named-expression-helper recipe with its recorded source and phase signature", () => {
	const program = generate(
		3041712678,
		[
			80, 71, 0, 4, 3, 0, 1, 0, 25, 1, 2, 8, 0, 2, 0, 2, 1, 0, 6, 20, 1, 0, 1, 3, 0, 0, 0,
			1, 1, 1, 1, 2, 4, 1, 2,
		],
	);
	expect(program.shape).toBe(
		"right read in block-function, called via named-expression-helper, with object-literal work, consumed by keyed-tally, in a generator-driven loop, carrying ring-buffer state",
	);
	expect(digest(programText(program))).toBe(
		"3b7e0c66f35e0f85443c4244b1b47a464423ebb0cc03c489dc4a2eaef807140c",
	);
	expect(perfSignature(program, "after")).toBe(
		"9d9a220d1579b1c71613b7fbc4676d9c14aca396a0d1a3888f8f92d0f02a179e",
	);
});

it("replays a constructor-method, compare-previous, paired-do-while recipe with its recorded source and phase signature", () => {
	const program = generate(
		1405319865,
		[58, 0, 2, 0, 0, 16, 0, 2, 5, 1, 0, 8, 0, 0, 0, 2, 1, 0, 0, 5, 0, 2],
	);
	expect(program.shape).toBe(
		"called via constructor-method, consumed by compare-previous, in a paired-do-while loop, with template-fold expressions",
	);
	expect(digest(programText(program))).toBe(
		"22a21ca922732d3ddcf8471783ca5fe4c8fab87551f08cdb47727e2e7f4e3f71",
	);
	expect(perfSignature(program, "after")).toBe(
		"df640e84da96f0572a0c795a7a279d884c41e1a6dfddce16103e1b3a36c0312e",
	);
});

it("replays a catch-destructure, initialized-fields, mode-switch recipe with its recorded source and phase signature", () => {
	const program = generate(
		961172695,
		[
			3, 3, 1, 0, 18, 1, 2, 7, 0, 1, 0, 4, 0, 2, 4, 79, 84, 0, 0, 1, 38, 0, 0, 0, 1, 1, 1,
			1, 3, 6, 0, 0,
		],
	);
	expect(program.shape).toBe(
		"right read in catch-destructure, called via initialized-fields, with object-literal work, consumed by compare-previous, in a switch-fallthrough loop, carrying mode-switch state",
	);
	expect(digest(programText(program))).toBe(
		"7a2db446bb205a99f6680143465540b684f8c49d27edda1813421bec6f4114bf",
	);
	expect(perfSignature(program, "after")).toBe(
		"67b741b80a5f50d9ecb5e69d3f45dd822be12319e6033d0109e3aaab0d70471d",
	);
});

it("replays a block-function, held-local, catch-bound recipe with its recorded source and phase signature", () => {
	const program = generate(
		4055616904,
		[
			46, 0, 3, 0, 41, 23, 0, 4, 13, 0, 1, 0, 0, 0, 0, 4, 0, 4, 28, 1, 0, 0, 0, 0, 1, 1,
			0, 0, 2, 7, 1, 2,
		],
	);
	expect(program.shape).toBe(
		"left read in block-function, called via held-local, consumed by keyed-tally, in a catch-bound loop",
	);
	expect(digest(programText(program))).toBe(
		"6326f3237ad298acfb7e3205f6bd01c10569a1d3c408d5e3121f57d87d86ca5e",
	);
	expect(perfSignature(program, "after")).toBe(
		"641fb276a38219ad87caac0c84215ca6eadc58bc5db37df4b6200e7d6a2be37d",
	);
});

it("replays a static-field, array-literal, keyed-tally recipe with its recorded source and phase signature", () => {
	const program = generate(
		2070971350,
		[3, 0, 1, 0, 0, 26, 2, 2, 0, 1, 2, 0, 0, 2, 2, 1, 0, 0, 1, 8, 1, 0],
	);
	expect(program.shape).toBe(
		"called via static-field, with array-literal work, consumed by keyed-tally",
	);
	expect(digest(programText(program))).toBe(
		"f3093eb98c35bde6513a05fa322e360dfe47e327b7b1fa4131b497a0a7c6ccf3",
	);
	expect(perfSignature(program, "after")).toBe(
		"7c23076226fb5c6163e990f586f5f533b58702164e14d1b0e475767b9d30e71a",
	);
});

it("replays a var-hoisted, private-accessor, unrolled recipe with its recorded source and phase signature", () => {
	const program = generate(
		796135283,
		[
			42, 4, 1, 2, 30, 3, 1, 1, 4, 1, 0, 0, 0, 0, 0, 4, 2, 4, 82, 16, 0, 0, 0, 0, 1, 1, 0,
			0, 1, 9, 1, 2,
		],
	);
	expect(program.shape).toBe(
		"left read in var-hoisted, called via private-accessor, with object-literal work, consumed by keyed-tally, in an unrolled loop",
	);
	expect(digest(programText(program))).toBe(
		"59f44d2211bad203d4deae82bc2e3a280b49de72d3ba18171cfe12533983bdb2",
	);
	expect(perfSignature(program, "after")).toBe(
		"5f1d82d0eadc49c707e9d40c5b3453d0ec320734e0d1c269dd4895b25b9fe794",
	);
});

it("replays a class-static, derived-constructor recipe with its recorded source and phase signature", () => {
	const program = generate(
		648208758,
		[14, 5, 6, 14, 22, 0, 0, 0, 2, 2, 0, 0, 0, 0, 5, 1, 1, 0, 1, 0, 0, 10, 0, 3],
	);
	expect(program.shape).toBe("read in class-static, called via derived-constructor");
	expect(digest(programText(program))).toBe(
		"bbac1df0ff7c990afa677130ef8e2b7dc98edfb0ed732821087cd9fafe0fe45d",
	);
	expect(perfSignature(program, "after")).toBe(
		"7dd88133012d310b60b6a7195363c996fe8f3d4174379fae5cbef58ed7ab7e35",
	);
});

it("replays a block-function, derived-prefix, labeled-rows recipe with its recorded source and phase signature", () => {
	const program = generate(
		2845525184,
		[75, 0, 2, 40, 16, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0, 3, 0, 1, 0, 0, 0, 2, 11, 1, 0],
	);
	expect(program.shape).toBe(
		"read in block-function, called via derived-prefix, in a labeled-rows loop",
	);
	expect(digest(programText(program))).toBe(
		"05bd23cf796f151ca518d7823f4c4e876270145b9e2393406ec63fde7e577e3d",
	);
	expect(perfSignature(program, "after")).toBe(
		"85e10cdcff6d7df2ef4e03c4aea68848193f989e783d8067c8f6c793b083dc06",
	);
});

it("replays a derived-method, string-concat recipe with its recorded source and phase signature", () => {
	const program = generate(
		2858864944,
		[40, 16, 0, 0, 18, 3, 0, 0, 1, 0, 0, 0, 5, 2, 5, 6, 5, 1, 0, 1, 1, 0, 0, 1, 12, 0, 3],
	);
	expect(program.shape).toBe("called via derived-method, with string-concat work");
	expect(digest(programText(program))).toBe(
		"8dcc55c96dae9c505548256427c04aa50dc7368ee370cdc53bcebcadd37734a9",
	);
	expect(perfSignature(program, "after")).toBe(
		"4f7802cf5bfd3381d58b07ec7ecb18c2e1698a31663fd5826a8b8d2af2d2de84",
	);
});

it("keeps every program size step within its ceiling", () => {
	for (const [bound, step] of Object.entries(programSize))
		expect(step, bound).toBeLessThanOrEqual(
			programSizeCeiling[bound as keyof ProgramSize],
		);
});

const sampledPrograms = Array.from({ length: 3200 }, (_, i) =>
	generate(Math.imul(i + 1, 2654435761) >>> 0),
);

it("keeps generated programs within the program size step", () => {
	for (const program of sampledPrograms) {
		const { shape } = program;
		expect(program.caseParts!.length).toBeLessThanOrEqual(programSize.operations);
		for (const [, layers] of shape!.matchAll(/read in ([^,]+)/g))
			expect(layers!.split(" inside ").length).toBeLessThanOrEqual(
				programSize.readLayers,
			);
		for (const [, statements] of shape!.matchAll(/scaffolded(?:-helper)?-(\d+)/g))
			expect(Number(statements)).toBeLessThanOrEqual(programSize.scaffoldingStatements);
		for (const [, receivers] of shape!.matchAll(/receivers-(\d+)/g))
			expect(Number(receivers)).toBeLessThanOrEqual(programSize.receiverTypes);
	}
});

it("draws each kind of scaffolding and receiver sites up to the program size step", () => {
	const largest = new Map<string, number>();
	for (const program of sampledPrograms)
		for (const [, label, n, kind] of program.shape!.matchAll(
			/(scaffolded|receivers)(?:-helper)?-(\d+)((?:-[a-z]+)*)/g,
		)) {
			const key = `${label}${kind}`;
			largest.set(key, Math.max(largest.get(key) ?? 0, Number(n)));
		}
	expect(Object.fromEntries(largest)).toEqual({
		scaffolded: programSize.scaffoldingStatements,
		"scaffolded-calls": programSize.scaffoldingStatements,
		"scaffolded-mixed": programSize.scaffoldingStatements,
		"scaffolded-calls-mixed": programSize.scaffoldingStatements,
		receivers: programSize.receiverTypes,
	});
});

it("keeps about a third of cases to one operation and draws a third less often than a second", () => {
	const counts = sampledPrograms.map((program) => program.caseParts!.length);
	const single = counts.filter((n) => n === 1).length / counts.length;
	expect(single).toBeGreaterThan(0.25);
	expect(single).toBeLessThan(0.42);
	expect(counts.filter((n) => n === 3).length).toBeLessThan(
		counts.filter((n) => n === 2).length,
	);
});

const tripleSeed = seedFor((p) => p.caseParts!.length === 3);

it("labels each operation's observations with its own part", () => {
	const program = generate(tripleSeed);
	for (const part of program.caseParts!)
		expect(program.operation).toContain(`${part.family}: `);
	for (const side of sides.slice(0, 3)) {
		expect(program.labels).toContain(`before.${side}.result`);
		expect(program.labels).toContain(`after.${side}.error`);
	}
});

it("drops an operation through its drop choice and keeps the others' labels", () => {
	const program = generate(tripleSeed);
	const recipe = [...program.choices];
	recipe[program.dropChoices![1]!] = 0;
	const reduced = generate(tripleSeed, recipe);
	const [left, dropped, third] = program.caseParts!;
	expect(reduced.caseParts).toEqual([left, third]);
	expect(reduced.operation).not.toContain(`${dropped!.family}: `);
	expect(reduced.labels.filter((label) => label.endsWith(".result"))).toEqual([
		"before.left.result",
		"before.right.result",
		"after.left.result",
		"after.right.result",
	]);
});

it("names the remaining operation alone once the others are dropped", () => {
	const program = generate(tripleSeed);
	const recipe = [...program.choices];
	for (const slot of program.dropChoices!.slice(0, 2)) recipe[slot] = 0;
	const reduced = generate(tripleSeed, recipe);
	expect(reduced.family).toBe(program.caseParts![2]!.family);
	expect(reduced.caseParts).toEqual([program.caseParts![2]]);
	expect(reduced.labels).toContain("after.result");
});

// Diverges at the result of the part that runs the given family, wherever it sits.
function divergesIn(family: string) {
	return (program: Program) => {
		const index = program.caseParts!.findIndex((part) => part.family === family);
		const output = sampleOutput(program);
		if (index < 0) return observations(program, output);
		const label =
			program.caseParts!.length > 1 ? `after.${sides[index]!}.result` : "after.result";
		return observations(
			program,
			output,
			output.replace(`${label}=undefined:undefined`, `${label}=boolean:true`),
		);
	};
}

it("reduces a divergence in one operation of a multi-operation case to that operation", async () => {
	const original = generate(tripleSeed);
	const culprit = original.caseParts![1]!.family;
	const compare = divergesIn(culprit);
	const { program } = await shrink(tripleSeed, original, compare(original), (p) =>
		Promise.resolve(compare(p)),
	);
	expect(program.family).toBe(culprit);
	expect(program.shape).toBe("plain");
});

it("drops the operations a slowdown doesn't need", async () => {
	const original = generate(tripleSeed);
	const culprit = original.caseParts![2]!.family;
	const needs = (p: Program) =>
		slowdownResult(
			p,
			p.caseParts!.some((part) => part.family === culprit),
		);
	const { program } = await shrinkSlowdown(
		tripleSeed,
		original,
		needs(original),
		"after",
		(p) => Promise.resolve(needs(p)),
	);
	expect(program.family).toBe(culprit);
	expect(program.shape).toBe("plain");
});

it("keeps the slowdown of two operations that only shows together", async () => {
	const original = generate(tripleSeed);
	const pair = original.caseParts!.slice(1).map((part) => part.family);
	const needs = (p: Program) =>
		slowdownResult(
			p,
			pair.every((family) => p.caseParts!.some((part) => part.family === family)),
		);
	const { program } = await shrinkSlowdown(
		tripleSeed,
		original,
		needs(original),
		"after",
		(p) => Promise.resolve(needs(p)),
	);
	expect(program.caseParts!.map((part) => part.family)).toEqual(pair);
});

it.each([5, 6, 7])("cycles one call site through %i receiver layouts", (receivers) => {
	const path = callPaths.find((p) => p.name === "receivers")!;
	const layouts: unknown = runInNewContext(`"use strict"; let ctxWork = 0, reads = 0;
		const read = () => ++reads;
		${path.setup!(["read"], [(result) => result], { statements: 10, receivers })}
		const seen = new Set();
		for (let i = 0; i < ${2 * receivers}; i++) {
			const receiver = ctxReceivers0[i % ctxReceivers0.length];
			seen.add(Object.getPrototypeOf(receiver) === Object.prototype ? Object.keys(receiver).join() : receiver.constructor);
			${path.call("read", 0)};
		}
		[seen.size, reads];`);
	expect(layouts).toEqual([receivers, 2 * receivers]);
});

// Runs a scaffolded read context or call path six times and returns its checksum;
// `replace` runs after the scaffolding's declarations.
function scaffoldingChecksum(
	kind: string,
	size: ScaffoldSize,
	operation: string,
	replace = "",
) {
	const code =
		kind === "read context"
			? `${readContexts.find((c) => c.name === "scaffolded")!.render("", operation, size)}
				const call = () => read(); const checksum = () => ctxScaffolded;`
			: `let ctxWork = 0; function read() { return ${operation}; }
				${callPaths.find((p) => p.name === "scaffolded-helper")!.setup!(["read"], [(r) => r], size)}
				const call = () => ctxScaffoldedHelper0(i); const checksum = () => ctxWork;`;
	return runInNewContext(`"use strict"; let i = 0; ${code} ${replace}
		for (; i < 6; i++) try { call(); } catch {}
		checksum();`) as unknown;
}

it.each(
	["read context", "call path"].flatMap((kind) =>
		[false, true].flatMap((calls) =>
			[false, true].map((mixed) => ({ kind, calls, mixed })),
		),
	),
)(
	"adds the same scaffolding checksum through a $kind when its read throws, with calls $calls and mixed $mixed",
	({ kind, calls, mixed }) => {
		const size = { statements: 15, receivers: 5, calls, mixed };
		const checksum = scaffoldingChecksum(
			kind,
			size,
			"(() => { throw new TypeError(); })()",
		);
		expect(checksum).toBe(scaffoldingChecksum(kind, size, "7"));
		expect(checksum).not.toBe(0);
	},
);

it.each([
	{ kind: "read context", mix: "ctxReadMix" },
	{ kind: "call path", mix: "ctxPathMix" },
])(
	"folds the step helpers' results into the $kind scaffolding checksum",
	({ kind, mix }) => {
		const size = { statements: 15, receivers: 5, calls: true };
		const identitySteps = Array.from(
			{ length: 5 },
			(_, i) => `${mix}Step${i} = (acc) => acc;`,
		);
		expect(scaffoldingChecksum(kind, size, "7")).not.toBe(
			scaffoldingChecksum(kind, size, "7", identitySteps.join(" ")),
		);
	},
);

// The later choices come in this order, each replacing the option of an earlier shape
// choice of a single-operation case. Only the choice for the operations after the first
// follows them.
const laterKinds = [
	{ kind: "read context", table: laterReadContexts, earlier: 0, label: "read in " },
	{ kind: "call path", table: laterCallPaths, earlier: 1, label: "called via " },
	{ kind: "result consumer", table: laterConsumers, earlier: 3, label: "consumed by " },
] as const;

function laterSlot(program: Program, later: number) {
	return program.shapeChoices!.at(later - laterKinds.length - 1)!;
}

const followingSlot = (program: Program) => program.shapeChoices!.at(-1)!;

// A seed's program as drawn before the later forms existed.
function withoutLaterForms(seed: number) {
	const program = generate(seed);
	const later = new Set(program.shapeChoices!.slice(-laterKinds.length - 1));
	return generate(
		seed,
		program.choices.map((choice, slot) => (later.has(slot) ? 0 : choice)),
	);
}

// The helper-calling and mixed-representation choices come right before the later ones.
function scaffoldingKindSlot(program: Program, kind: "calls" | "mixed") {
	return program.shapeChoices!.at((kind === "calls" ? -3 : -2) - laterKinds.length)!;
}

const callingSeed = 1576117052;

it("names helper-calling scaffolding in the shape until its choice is zeroed", () => {
	const program = withoutLaterForms(callingSeed);
	const recipe = program.choices.with(scaffoldingKindSlot(program, "calls"), 0);
	expect(program.shape).toContain("scaffolded-35-calls");
	expect(generate(callingSeed, recipe).shape).toBe(
		program.shape!.replaceAll("-35-calls", "-35"),
	);
});

const mixedSeed = seedFor((p) => /scaffolded(?:-helper)?-\d+-mixed/.test(p.shape!));

it("restores int32-only scaffolding when the mixed-representation choice is zeroed", () => {
	const program = withoutLaterForms(mixedSeed);
	const slot = scaffoldingKindSlot(program, "mixed");
	const zeroed = generate(mixedSeed, program.choices.with(slot, 0));
	expect(program.shape).toContain("-mixed");
	expect(zeroed.shape).toBe(program.shape!.replaceAll("-mixed", ""));
	expect(programText(zeroed)).toBe(
		programText(generate(mixedSeed, program.choices.slice(0, slot))),
	);
});

function laterForm(program: Program, later: number) {
	const { label, table } = laterKinds[later]!;
	return table.slice(1).find((form) => program.shape!.includes(`${label}${form.name}`));
}

// A single-operation case whose only nonzero later choice is `later`, with the earlier
// choice it replaces plain or not.
function seedDrawingLater(later: number, replaces: boolean) {
	return seedFor(
		(p) =>
			p.family !== "combined" &&
			laterKinds.every((_, k) => p.choices[laterSlot(p, k)]! > 0 === (k === later)) &&
			p.choices[p.shapeChoices![laterKinds[later]!.earlier]!]! > 0 === replaces,
	);
}

const laterCases = laterKinds.map(({ kind }, later) => ({ kind, later }));

it.each(laterCases)(
	"names a later $kind in place of the earlier one until its choice is zeroed",
	({ later }) => {
		const seed = seedDrawingLater(later, true);
		const program = generate(seed);
		const form = laterForm(program, later);
		const zeroed = generate(seed, program.choices.with(laterSlot(program, later), 0));
		expect(form).toBeDefined();
		expect(laterForm(zeroed, later)).toBeUndefined();
		expect(programText(zeroed)).toBe(
			programText(generate(seed, program.choices.slice(0, laterSlot(program, 0)))),
		);
	},
);

it.each(laterCases)(
	"keeps a plain $kind plain whatever its later choice draws",
	({ later }) => {
		const seed = seedDrawingLater(later, false);
		const program = generate(seed);
		expect(programText(program)).toBe(
			programText(generate(seed, program.choices.slice(0, laterSlot(program, 0)))),
		);
	},
);

it.each(laterCases)(
	"reduces a divergence that needs a later $kind to that form alone",
	async ({ later }) => {
		const seed = seedDrawingLater(later, true);
		const original = generate(seed);
		const label = `${laterKinds[later]!.label}${laterForm(original, later)!.name}`;
		const needsForm = (p: Program) => divergentResult(p, p.shape!.includes(label));
		const { program } = await shrink(seed, original, needsForm(original), (p) =>
			Promise.resolve(needsForm(p)),
		);
		expect(program.shape).toBe(label);
	},
);

const followingSides = new RegExp(`\\b(?:${sides.slice(1).join("|")}) read in ([a-z-]+)`);

// The later context around an operation after the first, if the shape names one.
function followingForm(program: Program) {
	const name = followingSides.exec(program.shape!)?.[1];
	return laterReadContexts.slice(1).find((form) => form.name === name);
}

it("names a later context around a following operation until its choice is zeroed", () => {
	const seed = seedFor((p) => followingForm(p) !== undefined);
	const program = generate(seed);
	const zeroed = generate(seed, program.choices.with(followingSlot(program), 0));
	expect(followingForm(zeroed)).toBeUndefined();
	expect(programText(zeroed)).toBe(
		programText(generate(seed, program.choices.slice(0, followingSlot(program)))),
	);
});

it("keeps the plain reads of following operations plain whatever their later choice draws", () => {
	const seed = seedFor(
		(p) =>
			p.caseParts!.length > 1 &&
			p.choices[followingSlot(p)]! > 0 &&
			!/\b(?:right|third|fourth) read in /.test(p.shape!),
	);
	const program = generate(seed);
	expect(programText(program)).toBe(
		programText(generate(seed, program.choices.slice(0, followingSlot(program)))),
	);
});

it("reduces a divergence that needs a later context around a following operation to that operation and form", async () => {
	const seed = seedFor((p) => followingForm(p) !== undefined);
	const original = generate(seed);
	const label = `read in ${followingForm(original)!.name}`;
	const part = followingSides.exec(original.shape!)![0].split(" ")[0]!;
	const family =
		original.caseParts![sides.indexOf(part as (typeof sides)[number])]!.family;
	const needsForm = (p: Program) =>
		p.shape!.includes(label) ? divergesIn(family)(p) : observations(p, sampleOutput(p));
	const { program } = await shrink(seed, original, needsForm(original), (p) =>
		Promise.resolve(needsForm(p)),
	);
	expect([program.family, program.shape]).toEqual([family, label]);
});

it.each([
	{ name: "switch-true", view: 2, i: 0, added: 1 },
	{ name: "switch-true", view: 5, i: 1, added: 2 },
	{ name: "switch-true", view: 21, i: 0, added: 30 },
	{ name: "switch-true", view: 6, i: 7, added: 7 },
	{ name: "switch-true", view: 20, i: 2, added: 28 },
	{ name: "optional-links", view: 0, i: 4, added: 12 },
	{ name: "optional-links", view: 3, i: 1, added: 3 },
	{ name: "optional-links", view: 0, i: 1, added: 0 },
	{ name: "optional-links", view: 0, i: 2, added: 0 },
	{ name: "optional-links", view: 0, i: 3, added: 3 },
])(
	"adds $added in a $name step for view $view at index $i",
	({ name, view, i, added }) => {
		const form = expressionForms.find((f) => f.name === name)!;
		const folded: unknown = runInNewContext(
			`"use strict"; ${form.setup} ${form.step(["view"])} ${form.observe}`,
			{ view, i },
		);
		expect(folded).toBe(added);
	},
);

it("runs every loop form's reads once in index order", () => {
	for (const loop of loopShapes) {
		for (let iterations = 0; iterations < 10; iterations++) {
			const reads: Array<number> = [];
			runInNewContext(`${loop.setup ?? ""} ${loop.render("record(i);")}`, {
				iterations,
				record: (index: number) => reads.push(index),
			});
			expect(reads, `${loop.name} with ${iterations} iterations`).toEqual(
				Array.from({ length: iterations }, (_, i) => i),
			);
		}
	}
});

// Runs the program's untimed scenario in Node, optionally with the NativeFunction form
// that builds without retained source text return from `Function.prototype.toString`.
function observeWithSourceText(program: Program, nativeForm: boolean) {
	let output = "";
	const context = createContext({
		console: { log: (line: string) => (output += `${line}\n`), error: () => {} },
		performance,
		process: { argv: [] },
	});
	if (nativeForm)
		runInContext(
			"Function.prototype.toString = function () { return `function ${this.name}() { [native code] }`; };",
			context,
		);
	runInContext(programText(program), context);
	return output;
}

it("keeps a consumed function's observations independent of its retained source text", () => {
	const program = generate(3138503142, [77, 55, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0]);
	expect(program.operation).toBe("Function.prototype.toString");
	expect(observeWithSourceText(program, true)).toBe(
		observeWithSourceText(program, false),
	);
});

it("routes reads of a function's source text independently of its retained source text", () => {
	const routed = callPaths.findIndex((path) => path.name === "result-routed");
	const program = generate(2961580105, [77, 55, 0, 0, 0, routed, 0, 0, 0, 3, 1, 0, 0]);
	expect(program.operation).toBe("Function.prototype.toString");
	expect(program.shape).toBe("called via result-routed");
	expect(observeWithSourceText(program, true)).toBe(
		observeWithSourceText(program, false),
	);
});

it("keeps the signatures of generators without shapes for plain-shape findings", () => {
	const plain = plainShape(shapedSeed);
	const historical = { ...plain, shape: undefined, shapeChoices: undefined };
	expect(perfSignature(plain, "after")).toBe(perfSignature(historical, "after"));
	expect(divergentResult(plain).signature).toBe(divergentResult(historical).signature);
});

it("files a shaped finding apart from the plain shape of the same case", () => {
	const shaped = generate(shapedSeed);
	const plain = plainShape(shapedSeed);
	expect(perfSignature(shaped, "after")).not.toBe(perfSignature(plain, "after"));
	expect(divergentResult(shaped).signature).not.toBe(divergentResult(plain).signature);
});

it("accepts UTF-16 only as complete code units in value observations", () => {
	const program = generate(42);
	const output = sampleOutput(program).replace(
		"after.result=undefined:undefined",
		"after.result=utf16:d83dde80",
	);
	expect(observations(program, output).verdict).toBe("agreement");
	for (const invalid of ["utf16:d83", "utf16:d83d-de80", "utf16:🚀", "string:🚀"]) {
		const malformed = output.replace(
			"after.result=utf16:d83dde80",
			`after.result=${invalid}`,
		);
		expect(observations(program, malformed).verdict).toBe("inconclusive");
	}
	const encodedError = output.replace(
		"after.error=undefined:undefined",
		"after.error=utf16:0061",
	);
	expect(observations(program, encodedError).verdict).toBe("inconclusive");
});

it("accepts a null result while rejecting an opaque object's printed representation", () => {
	const program = generate(42);
	const output = sampleOutput(program).replace(
		"after.result=undefined:undefined",
		"after.result=object:null",
	);
	expect(observations(program, output).verdict).toBe("agreement");
	expect(
		observations(program, output.replace("object:null", "object:[object Object]"))
			.verdict,
	).toBe("inconclusive");
});

it.each(["AggregateError", "SuppressedError"])(
	"classifies a thrown %s as a disagreement with a plain Error",
	(name) => {
		const program = generate(42);
		const node = sampleOutput(program).replace(
			"after.error=undefined:undefined",
			`after.error=string:${name}`,
		);
		expect(observations(program, node, node.replace(name, "Error"))).toMatchObject({
			verdict: "divergence",
			observation: "after.error",
		});
	},
);

const tested = "a".repeat(40);
const success = {
	status: "success",
	output: sampleOutput(generate(42)),
	runs: 2,
} as const;
const agreed = classify(generate(42), {
	node: success,
	production: success,
	interpreted: success,
	development: success,
});
function finding(seed: number): Finding {
	const p = generate(seed);
	const signature = digest(String(seed));
	return {
		repro: {
			seed,
			signature,
			digest: digest(programText(p)),
			recipe: p.choices,
			generator: tested,
		},
		source: p.source,
		files: p.files,
		caseParts: p.caseParts,
		workload: `${p.family} / ${p.operation}`,
		transitionKind: p.transitionKind,
		transition: p.transition,
		result: {
			...agreed,
			verdict: "divergence",
			signature,
			observation: "after.result",
			outcomes: {
				...agreed.outcomes,
				production: { ...success, output: "after.result=number:0\n" },
			},
			groups: [["node", "interpreted", "development"], ["production"]],
		},
	};
}
function report(...seeds: Array<number>): Report {
	return {
		tested,
		node: "Node",
		run: "123",
		link: "https://example.invalid/run",
		complete: true,
		findings: seeds.map(finding),
		replays: [],
	};
}
function issue(seed: number, state: Issue["state"] = "open", run = "previous"): Issue {
	return {
		number: seed,
		state,
		body: issueBody(finding(seed), { ...report(), run }),
	};
}

it("replays each engine policy when all reducible choices are zeroed", () => {
	for (const [primordials, dynamic, intl, temporal = false] of [
		["locked", false, false],
		["mutable", false, false],
		["locked", true, false],
		["mutable", true, false],
		["locked", false, true],
		["mutable", false, true],
		["locked", true, true],
		["mutable", true, true],
		["locked", false, false, true],
	] as const) {
		const seed = seedFor(
			(p) =>
				p.engine?.primordials === primordials &&
				p.engine.eval === dynamic &&
				p.engine.intl === intl &&
				p.engine.temporal === temporal &&
				!p.engine.realms,
		);
		const program = generate(seed);
		const reduced = generate(seed, reducedFrom(program, program.fixedChoices!));
		for (const p of [program, reduced]) {
			const result = observations(p, sampleOutput(p));
			expect(result.config.engine).toMatchObject({
				primordials,
				eval: dynamic,
				intl: { enabled: intl },
				realms: false,
				temporal,
			});
			expect(issueBody({ ...finding(seed), result }, report())).toContain(
				JSON.stringify(result.config),
			);
		}
	}
});

it.each([undefined, "mutable"] as const)(
	"replays the historical %s primordial override",
	(primordials) => {
		expect(
			buildConfig({ ...generate(42), primordials, engine: undefined }).engine,
		).toEqual({
			primordials: primordials ?? "locked",
			eval: false,
			realms: false,
			regexp: true,
			temporal: false,
			intl: { enabled: false, languages: "all" },
		});
	},
);

it("deduplicates a finding across shards and after an issue was filed", () => {
	expect(decisions([], report(1, 1)).map((d) => d.action)).toEqual(["create"]);
	expect(decisions([issue(1)], report(1, 1))).toEqual([
		{ action: "duplicate", number: 1 },
	]);
});

it("deduplicates a three-operation finding after its issue was filed", () => {
	expect(decisions([issue(tripleSeed)], report(tripleSeed))).toEqual([
		{ action: "duplicate", number: tripleSeed },
	]);
});

it("records a closed signature as a recurrence", () => {
	expect(decisions([issue(2, "closed")], report(2))).toEqual([
		{ action: "recurrence", number: 2 },
	]);
});

it("files every new correctness finding regardless of the existing backlog and run history", () => {
	const open = Array.from({ length: 10 }, (_, n) => issue(n, "open", "123"));
	const candidates = report(10, 11, 12, 13);
	expect(decisions(open, candidates)).toEqual(
		candidates.findings.map((finding) => ({ action: "create", finding })),
	);
});

it("reports a production crash where Node completes as a finding", () => {
	const program = generate(42);
	const output = program.labels.map((label) => `${label}=number:1\n`).join("");
	const node = { status: "success", runs: 2, output } as const;
	const crashed = classify(program, {
		node,
		production: {
			status: "execution failure",
			runs: 1,
			output: "Error: process terminated by SIGSEGV: ",
		},
		interpreted: node,
		development: node,
	});
	expect(crashed).toMatchObject({
		verdict: "divergence",
		observation: "production.SIGSEGV",
	});
});

it("files a repeated divergence even when other cases were inconclusive", () => {
	expect(decisions([], { ...report(2), complete: false }).map((d) => d.action)).toEqual([
		"create",
	]);
});

it("closes only the recorded case after stable agreement on every configuration", () => {
	const replay = { number: 1, repro: finding(1).repro, result: agreed };
	const close = (entry: typeof replay) =>
		decisions([issue(1)], { ...report(), replays: [entry] });
	expect(close(replay)).toEqual([{ action: "close", number: 1 }]);
	expect(
		close({ ...replay, repro: { ...replay.repro, digest: digest("different source") } }),
	).toEqual([]);
	expect(
		close({
			...replay,
			result: {
				...agreed,
				outcomes: {
					...agreed.outcomes,
					interpreted: { status: "unexecuted", output: "", runs: 0 },
				},
			},
		}),
	).toEqual([]);
	expect(
		close({
			...replay,
			result: {
				...agreed,
				outcomes: { ...agreed.outcomes, development: { ...success, runs: 1 } },
			},
		}),
	).toEqual([]);
});

it("classifies disagreement in the amplified loop as a correctness finding", () => {
	const program = generate(seedFor((p) => p.labels.includes("after.mapped")));
	const output = sampleOutput(program);
	const reference = { status: "success", runs: 2, output, hotOutput: output } as const;
	const production = {
		...reference,
		hotOutput: output.replace(/^after.mapped=.*$/m, "after.mapped=number:-1"),
	};
	expect(
		classify(program, {
			node: reference,
			production,
			interpreted: reference,
			development: reference,
		}),
	).toMatchObject({ verdict: "divergence", observation: "hot.after.mapped" });
});

function samplePair(node: number, production: number): Pair {
	return {
		node: { before: 2, after: node },
		production: { before: 2, after: production },
	};
}

const slow = samplePair(1, slowdownThresholds.after);
const fast = samplePair(1, slowdownThresholds.after - 0.01);

function series(...pairs: Array<Pair>): Measurement {
	return { iterations: { before: 1024, after: 4096 }, screen: slow, pairs };
}

function slowdownResult(program: Program, confirmed = true): CaseResult {
	const pair = confirmed ? slow : fast;
	return {
		...observations(program, sampleOutput(program)),
		measurement: { ...series(pair, pair, pair, pair), screen: pair },
	};
}

it("files a slowdown that the plain shape also shows under the plain shape", async () => {
	const original = generate(shapedSeed);
	const { program } = await shrinkSlowdown(
		shapedSeed,
		original,
		slowdownResult(original),
		"after",
		(p) => Promise.resolve(slowdownResult(p)),
	);
	expect(program.shape).toBe("plain");
});

it.each(shapeKinds.map(([kind, prefix]) => ({ kind, prefix })))(
	"keeps only the $kind a slowdown needs",
	async ({ prefix }) => {
		const needsShape = (p: Program) => slowdownResult(p, !!showsShape(p, prefix));
		const original = generate(shapedSeed);
		const { program } = await shrinkSlowdown(
			shapedSeed,
			original,
			needsShape(original),
			"after",
			(p) => Promise.resolve(needsShape(p)),
		);
		expect(program.shape).toBe(showsShape(original, prefix));
	},
);

const carriedKinds = [
	["expression form", " expressions"],
	["carried state", " state"],
] as const;

const carriedSeed = seedFor(
	(p) =>
		p.family === "integer" &&
		p.shape!.includes(" work") &&
		carriedKinds.every(([, suffix]) => showsCarried(p, suffix)),
);

function showsCarried(program: Program, suffix: string) {
	return program.shape!.split(", ").find((part) => part.endsWith(suffix));
}

it.each(carriedKinds.map(([kind, suffix], i) => ({ kind, suffix, i })))(
	"keeps only the $kind a divergence needs",
	async ({ suffix, i }) => {
		const needsForm = (p: Program) => divergentResult(p, !!showsCarried(p, suffix));
		const original = generate(carriedSeed);
		const { program } = await shrink(carriedSeed, original, needsForm(original), (p) =>
			Promise.resolve(needsForm(p)),
		);
		const recipe = [...original.choices];
		for (const slot of original.shapeChoices!) recipe[slot] = 0;
		recipe[earlierShapeChoices(original).at(i - carriedKinds.length)!] = 1;
		expect(program.shape).toBe(generate(carriedSeed, recipe).shape);
	},
);

it.each(carriedKinds.map(([kind, suffix]) => ({ kind, suffix })))(
	"keeps only the $kind a slowdown needs",
	async ({ suffix }) => {
		const needsForm = (p: Program) => slowdownResult(p, !!showsCarried(p, suffix));
		const original = generate(carriedSeed);
		const { program } = await shrinkSlowdown(
			carriedSeed,
			original,
			needsForm(original),
			"after",
			(p) => Promise.resolve(needsForm(p)),
		);
		expect(program.shape).toBe(showsCarried(original, suffix));
	},
);

it("drops the async path when the slowdown also occurs on the direct read", async () => {
	const seed = seedFor((p) => p.shape!.includes("async read via "));
	const original = generate(seed);
	const { program } = await shrinkSlowdown(
		seed,
		original,
		slowdownResult(original),
		"after",
		(p) => Promise.resolve(slowdownResult(p)),
	);
	expect(program.shape).toBe("plain");
});

it("keeps the order of the nested contexts a slowdown needs", async () => {
	const seed = seedFor(
		(p) => p.family !== "combined" && p.shape!.split(" inside ").length === 3,
	);
	const original = generate(seed);
	const read = showsShape(original, "read in ")!;
	const required = read.split(" inside ").slice(1).join(" inside ");
	const compare = (p: Program) => slowdownResult(p, !!p.shape?.includes(required));
	const { program } = await shrinkSlowdown(
		seed,
		original,
		compare(original),
		"after",
		(p) => Promise.resolve(compare(p)),
	);
	expect(program.shape).toBe(`read in ${required}`);
	expect(generate(seed, program.choices).shape).toBe(program.shape);
});

it("shrinks a slowdown's scaffolding to the smallest size that still shows it", async () => {
	const statements = (p: Program) =>
		[...p.shape!.matchAll(/scaffolded(?:-helper)?-(\d+)-calls/g)].map(([, n]) =>
			Number(n),
		);
	const needs = (p: Program) =>
		slowdownResult(
			p,
			statements(p).some((n) => n >= 30),
		);
	const original = withoutLaterForms(callingSeed);
	const { program } = await shrinkSlowdown(
		callingSeed,
		original,
		needs(original),
		"after",
		(p) => Promise.resolve(needs(p)),
	);
	expect(statements(original)).toEqual([35, 35]);
	expect(statements(program)).toEqual([30]);
});

it("screens each phase at the inclusive slowdown threshold", () => {
	expect(screens(slow, "before")).toBe(false);
	expect(screens(slow, "after")).toBe(true);
	expect(screens(fast, "after")).toBe(false);
});

it("holds the warm phase to its own stricter threshold", () => {
	const warm = (production: number): Pair => ({
		node: { before: 1, after: 1 },
		production: { before: production, after: 1 },
	});
	expect(screens(warm(slowdownThresholds.before), "before")).toBe(true);
	expect(screens(warm(slowdownThresholds.before - 0.01), "before")).toBe(false);
	const confirmed = warm(slowdownThresholds.before);
	expect(confirmation(series(confirmed, confirmed, confirmed, confirmed), "before")).toBe(
		"cliff",
	);
});

it("requires a measurable Node phase on the screen and every confirmation pair", () => {
	const tiny = samplePair(0.99, slowdownThresholds.after);
	expect(screens(tiny, "after")).toBe(false);
	expect(confirmation(series(slow, slow, tiny, slow), "after")).toBe("inconclusive");
	expect(confirmation(series(slow, slow, slow, slow), "after")).toBe("cliff");
});

it("closes a fixed phase whose Node sample dips below the timing floor", () => {
	const recovered = samplePair(1.05, 0.5);
	const shortNode = samplePair(0.98, 0.56);
	expect(confirmation(series(recovered, recovered, shortNode, recovered), "after")).toBe(
		"under",
	);
});

it("requires every fresh pair on the same side of the threshold", () => {
	expect(confirmation(series(slow, slow, slow), "after")).toBe("inconclusive");
	expect(confirmation(series(slow, fast, slow, slow), "after")).toBe("inconclusive");
	expect(confirmation(series(fast, fast, fast, fast), "after")).toBe("under");
});

it("rejects noisy confirmations even if every paired ratio meets the threshold", () => {
	const longer = samplePair(2, 2 * slowdownThresholds.after);
	expect(confirmation(series(slow, slow, longer, slow), "after")).toBe("inconclusive");
});

it("decides noisy samples when every cross pairing stays on one side of the threshold", () => {
	const recovered = samplePair(1, 1.2);
	const slowNode = samplePair(1.6, 1.2);
	expect(confirmation(series(recovered, recovered, slowNode, recovered), "after")).toBe(
		"under",
	);
	const cliff = samplePair(1, 5);
	const slowNodeCliff = samplePair(1.6, 5);
	expect(confirmation(series(cliff, cliff, slowNodeCliff, cliff), "after")).toBe("cliff");
});

it("groups literal variants of the same operation, phase and transition", () => {
	const seed = seedFor(
		(p) =>
			p.family === "array" &&
			p.operation === "Object.hasOwn(value, slot)" &&
			p.transitionKind === "truncate" &&
			p.choices[3]! > 0,
	);
	const original = generate(seed);
	const choices = [...original.choices];
	choices[2] = 0;
	choices[3] = 0;
	const variant = generate(seed, choices);
	const signature = perfSignature(original, "after");
	expect(original.source).not.toBe(variant.source);
	expect(perfSignature(variant, "after")).toBe(signature);
	const operation = [...choices];
	operation[1] = 0;
	expect(perfSignature(generate(seed, operation), "after")).not.toBe(signature);
	const different = [...choices];
	different[4] = 0;
	expect(perfSignature(generate(seed, different), "after")).not.toBe(signature);
	expect(perfSignature(original, "before")).not.toBe(signature);
});

function slowdown(
	seed: number,
	m: Measurement = series(...Array<Pair>(4).fill(slow)),
): Finding {
	const original = finding(seed);
	const program = generate(seed);
	return {
		...original,
		repro: {
			...original.repro,
			phase: "after",
			iterations: m.iterations,
			signature: perfSignature(generate(seed), "after"),
		},
		result: { ...observations(program, sampleOutput(program)), measurement: m },
	};
}

it.each([
	["before", "warm, before replace-search"],
	["after", "after replace-search"],
] as const)("names the %s slowdown by its transition", (phase, label) => {
	const entry = slowdown(urlSeed);
	const finding = { ...entry, repro: { ...entry.repro, phase } };
	expect(issueTitle(finding)).toBe(`Fuzz slowdown in url / params.toString() ${label}`);
	const body = issueBody(finding, report());
	expect(body).toContain(`| ${label} | `);
	expect(body).toContain('url.search = "?a=two+words&b=%2B";');
});

it("names a shaped slowdown's shape after its transition", () => {
	const { shape } = generate(shapedSeed);
	const entry = { ...slowdown(urlSeed), shape };
	expect(issueTitle(entry)).toBe(
		`Fuzz slowdown in url / params.toString() after replace-search, ${shape}`,
	);
	expect(issueBody(entry, report())).toContain(`**Shape**\n\n${shape}.`);
});

it.each([finding, slowdown])(
	"shows the setup, operation and transition ahead of the runnable program",
	(makeFinding) => {
		const entry = makeFinding(urlSeed);
		const [excerpt, runnable] = issueBody(entry, report()).split(
			"<summary>Full runnable program</summary>",
		);
		expect(excerpt).toContain(entry.caseParts![0]!.setup);
		expect(excerpt).toContain("\nparams.toString()\n");
		expect(excerpt).toContain('url.search = "?a=two+words&b=%2B";');
		expect(excerpt).not.toContain("function sample(");
		expect(runnable).toContain(entry.source);
	},
);

it("includes the sibling module sources alongside the code under test", () => {
	const entry = finding(seedFor((p) => !!p.files));
	const [excerpt] = issueBody(entry, report()).split("## Result");
	expect(excerpt).toContain("### Case modules");
	for (const [file, source] of Object.entries(entry.files!)) {
		expect(excerpt).toContain(`\`${file}\``);
		expect(excerpt).toContain(source.trimEnd());
	}
});

it("keeps eval cases in discovery at a lower frequency than unrestricted draws", () => {
	let unrestricted = 0,
		selected = 0;
	for (let index = 0; index < 2048; index++) {
		const seed = Number.parseInt(
			digest(JSON.stringify(["selection", index])).slice(0, 8),
			16,
		);
		if (generate(seed).engine?.eval) unrestricted++;
		if (discoveryCase("selection", index).program.engine?.eval) selected++;
	}
	expect(selected).toBeGreaterThan(0);
	expect(selected).toBeLessThan(unrestricted);
});

it("shares each cold eval build within a shard and balances the ordinary cases", () => {
	const input = generate(42);
	const mutable = {
		...input,
		engine: { primordials: "mutable", eval: true, intl: false },
	} as const;
	const locked = {
		...mutable,
		engine: { ...mutable.engine, primordials: "locked" },
	} as const;
	const ordinary = { ...mutable, engine: { ...mutable.engine, eval: false } };
	const draw = [
		mutable,
		locked,
		locked,
		mutable,
		ordinary,
		ordinary,
		ordinary,
		ordinary,
	].map((program, index) => ({ index, seed: index, program }));
	const assignments = discoveryShards(draw, 2);
	expect(assignments.flat().sort((a, b) => a.index - b.index)).toEqual(draw);
	for (const entries of assignments) {
		expect(entries.length).toBe(draw.length / assignments.length);
		const engines = entries
			.filter(({ program }) => program.engine?.eval)
			.map(({ program }) => JSON.stringify(buildConfig(program).engine));
		expect(new Set(engines).size).toBe(1);
	}
});

it("runs new eval cases for ordinary observations without calibrating a screen", () => {
	expect(comparisonWorkload(generate(evalSeed))).toEqual({ args: [], screen: false });
});

it("keeps recorded eval loop counts available for correctness replay", () => {
	expect(comparisonWorkload(generate(evalSeed), { before: 64, after: 128 })).toEqual({
		args: ["measure", "64", "128"],
		screen: false,
	});
});

it("files an eval disagreement while ignoring a confirmed slowdown on the same case", () => {
	const seed = evalSeed;
	const slow = slowdown(seed);
	const difference = finding(seed);
	difference.result.config = slow.result.config;
	expect(decisions([], { ...report(), findings: [slow, difference] })).toEqual([
		{ action: "create", finding: difference },
	]);
});

it("closes a recorded eval slowdown only after its amplified observations agree", () => {
	const entry = slowdown(evalSeed);
	const { outcomes } = entry.result;
	const replay = {
		number: 8,
		repro: entry.repro,
		result: {
			...entry.result,
			measurement: undefined,
			iterations: entry.repro.iterations,
			outcomes: {
				...outcomes,
				node: { ...outcomes.node, hotOutput: outcomes.node.output },
				production: { ...outcomes.production, hotOutput: outcomes.production.output },
			},
		},
	};
	const previous: Issue = {
		number: 8,
		state: "open",
		category: "fuzz-perf",
		body: issueBody(entry, report()),
	};
	const close = (items: Report["replays"]) =>
		decisions([previous], { ...report(), replays: items });
	expect(close([replay])).toEqual([{ action: "close", number: 8 }]);
	expect(
		close([{ ...replay, result: { ...replay.result, verdict: "divergence" } }]),
	).toEqual([]);
	expect(
		close([{ ...replay, result: { ...replay.result, iterations: undefined } }]),
	).toEqual([]);
});

it("files only confirmed performance findings with agreeing observations", () => {
	const cliff = slowdown(42);
	const partial = slowdown(42, series(slow));
	const actions = (f: Finding) =>
		decisions([], { ...report(), findings: [f] }).map((d) => d.action);
	expect(actions(cliff)).toEqual(["create"]);
	expect(actions(partial)).toEqual([]);
	for (const verdict of ["divergence", "inconclusive"] as const) {
		expect(actions({ ...cliff, result: { ...cliff.result, verdict } })).toEqual([]);
	}
});

function openSlowdowns(count: number): Array<Issue> {
	return Array.from({ length: count }, (_, number) => ({
		number,
		state: "open",
		category: "fuzz-perf",
		body: null,
	}));
}

it.each([0, 7])("files slowdowns up to eight open with %i already open", (open) => {
	const findings = Array.from({ length: 9 }, (_, i) =>
		slowdown(Math.imul(i + 1, 2654435761) >>> 0),
	);
	expect(
		decisions([...openSlowdowns(open), issue(23)], { ...report(), findings }),
	).toEqual(
		findings.map((finding, i) => ({ action: open + i < 8 ? "create" : "cap", finding })),
	);
});

it("uses the slot a recovered slowdown frees in the same reconciliation", () => {
	const fixed = slowdown(42),
		next = slowdown(0);
	const existing: Issue = { number: 8, state: "open", body: issueBody(fixed, report()) };
	const recovered = series(...Array<Pair>(4).fill(fast));
	const replay = {
		number: existing.number,
		repro: fixed.repro,
		result: { ...agreed, measurement: recovered },
	};
	expect(
		decisions([...openSlowdowns(7), existing], {
			...report(),
			findings: [next],
			replays: [replay],
		}),
	).toEqual([
		{ action: "close", number: existing.number },
		{ action: "create", finding: next },
	]);
});

it("files correctness findings before slowdowns", () => {
	const cliffs = [42, 0, 902076528].map((seed) => slowdown(seed));
	const divergence = finding(7);
	const candidates = { ...report(), findings: [...cliffs, divergence] };
	expect(decisions([], candidates)).toEqual(
		[divergence, ...cliffs].map((finding) => ({ action: "create", finding })),
	);
});

it("closes a performance issue only when its recorded phase and iteration counts recover", () => {
	const cliff = slowdown(42);
	const existing: Issue = {
		...issue(1),
		category: "fuzz-perf",
		body: issueBody(cliff, report()),
	};
	const replay = (m: Measurement) =>
		decisions([existing], {
			...report(),
			replays: [
				{
					number: existing.number,
					repro: cliff.repro,
					result: { ...agreed, measurement: m },
				},
			],
		}).map((d) => d.action);
	const under = series(...Array<Pair>(4).fill(fast));
	expect(replay(under)).toEqual(["close"]);
	expect(replay({ ...under, pairs: [] })).toEqual([]);
	expect(replay({ ...under, iterations: { before: 64, after: 64 } })).toEqual([]);
	expect(replay(cliff.result.measurement!)).toEqual([]);
});

it("keeps a closed performance signature closed on rediscovery", () => {
	const cliff = slowdown(42);
	const existing: Issue = {
		...issue(1, "closed"),
		category: "fuzz-perf",
		body: issueBody(cliff, report()),
	};
	expect(decisions([existing], { ...report(), findings: [cliff] })).toEqual([
		{ action: "recurrence", number: 1 },
	]);
});

it.each([
	[undefined, "f4918c8ac9858f83b2c0307536179d6bd283bc7c20ba34b53074721f43611f4a"],
	[
		{ "input.json": "2\n" },
		"4b98c8a24bd4a9f7ae941f5ea1c3b105e84dae4be641d41789ac36e00d2f3f2e",
	],
] as const)("preserves the recorded replay digest for files %j", (files, expected) => {
	expect(digest(programText({ source: "export const value = 2;\n", files }))).toBe(
		expected,
	);
});

it("hashes every path and file in a module case independently of insertion order", () => {
	const entry = generate(42);
	const files = { "input.json": "1", "reader.cjs": "module.exports = 2;" };
	const hash = (extra: Record<string, string>) =>
		digest(programText({ ...entry, files: extra }));
	expect(hash(files)).toBe(
		hash({ "reader.cjs": files["reader.cjs"], "input.json": "1" }),
	);
	expect(hash(files)).not.toBe(hash({ ...files, "input.json": "2" }));
	expect(hash(files)).not.toBe(
		hash({ "moved.json": "1", "reader.cjs": files["reader.cjs"] }),
	);
	expect(hash(files)).not.toBe(digest(programText({ ...entry, source: "", files })));
});

it("reports the four-engine agreement and configuration that closed a correctness issue", () => {
	const entry = finding(42);
	const comment = closureComment(
		issue(42),
		{ number: 42, repro: entry.repro, result: agreed },
		report(),
		"https://example.invalid/repo",
	);
	expect(comment).toContain(
		"Node (2 runs), production (2 runs), interpreted (2 runs), development (2 runs)",
	);
	expect(comment).toContain(JSON.stringify(agreed.config));
	expect(comment).toContain(report().link);
});

it("compares the filed slowdown with the replay medians and the ratios of the original pairs", () => {
	const filed = samplePair(2, 10);
	const entry = slowdown(urlSeed, {
		...series(...Array<Pair>(4).fill(filed)),
		screen: filed,
	});
	const measurement = series(
		samplePair(2, 6),
		samplePair(3, 5),
		samplePair(2.5, 6),
		samplePair(2.5, 7),
	);
	const previous = {
		number: 42,
		state: "open" as const,
		body: issueBody(entry, report()),
	};
	const comment = closureComment(
		previous,
		{
			number: 42,
			repro: entry.repro,
			transitionKind: entry.transitionKind,
			result: { ...entry.result, measurement },
		},
		report(),
		"https://example.invalid/repo",
	);
	expect(comment).toContain("| warm, before replace-search | 1024 | 2.000 | 2.000 |");
	expect(comment).toContain(
		"| after replace-search | 4096 | 2.500 | 6.000 | 3.00x, 1.67x, 2.40x, 2.80x |",
	);
	expect(comment).toContain(
		"| after replace-search | 4096 | 2.000 | 10.000 | 2.000 to 2.000 | 10.000 to 10.000 | 5.00x, 5.00x, 5.00x, 5.00x |",
	);
});

it("reports the engines actually compared when an eval slowdown closes on agreement", () => {
	const entry = slowdown(evalSeed);
	const skipped = { status: "unexecuted", runs: 0, output: "" } as const;
	const result = {
		...entry.result,
		measurement: undefined,
		outcomes: {
			node: success,
			production: { ...success, runs: 1 },
			interpreted: skipped,
			development: skipped,
		},
	};
	const comment = closureComment(
		issue(42),
		{ number: 42, repro: entry.repro, transitionKind: "replace-binding", result },
		report(),
		"https://example.invalid/repo",
	);
	expect(comment).toContain(
		"Node (2 runs), production (1 run) at the recorded configuration",
	);
	expect(comment).toContain("after replace-binding: 4096 iterations");
});

it("starts the fix range at the last confirmed duplicate or recurrence", () => {
	const entry = finding(42);
	const previous = issue(42);
	const failedAgain = "b".repeat(40);
	const updated = {
		...previous,
		body: `<!-- fuzz-last-failure ${failedAgain} -->\n\n${previous.body}`,
	};
	const comment = closureComment(
		updated,
		{ number: 42, repro: entry.repro, result: agreed },
		{ ...report(), tested: failedAgain },
		"https://example.invalid/repo",
	);
	expect(comment).toContain(`https://example.invalid/repo/commit/${failedAgain}`);
});
