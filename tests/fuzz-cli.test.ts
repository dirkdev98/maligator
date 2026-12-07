import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { batch, batchSucceeded, discoveryCase } from "../scripts/fuzz/batch.ts";
import {
	asyncCallPaths,
	callPaths,
	expressionForms,
	familyNames,
	generate,
	interleavedWork,
	laterCallPaths,
	laterConsumers,
	laterReadContexts,
	loopShapes,
	readContexts,
	resultConsumers,
	stateForms,
} from "../scripts/fuzz/generator.ts";
import type { Program } from "../scripts/fuzz/generator.ts";
import { writeProgram } from "../scripts/fuzz/program.ts";
import { classify, compare, FuzzDeadlineError } from "../scripts/fuzz/runner.ts";
import type { CaseResult } from "../scripts/fuzz/runner.ts";
import { shrink } from "../scripts/fuzz/shrink.ts";
import { loadBuildConfig } from "../src/build-config.ts";

function* generatedCases(limit = 1024) {
	for (let i = 1; i <= limit; i++) {
		const seed = Math.imul(i, 2654435761) >>> 0;
		yield { seed, program: generate(seed) };
	}
}

const cases = [...generatedCases()];
// Most cases combine operations, so a family's first single-operation case can come late.
const representatives = familyNames.map((family) => {
	for (const entry of generatedCases(131_072))
		if (entry.program.family === family) return entry;
	throw new Error(`No generated representative for ${family}`);
});

function findCase(
	family: string,
	operation: string,
	transitionKind: string,
	matches: (program: Program) => boolean = () => true,
) {
	for (const { seed, program: drawn } of generatedCases(131_072)) {
		if (drawn.caseParts![0]!.family !== family) continue;
		const program = firstOperation(seed, drawn);
		if (
			program.family === family &&
			program.operation === operation &&
			program.transitionKind === transitionKind &&
			matches(program)
		)
			return { seed, program };
	}
	throw new Error(`No generated case for ${family} / ${operation} / ${transitionKind}`);
}

// Most cases combine operations; the seed's fixed choices pick the first one.
function firstOperation(seed: number, program: Program) {
	if (!program.dropChoices!.length) return program;
	const recipe = [...program.choices];
	for (const slot of program.dropChoices!.slice(1)) recipe[slot] = 0;
	return generate(seed, recipe);
}

function pairedCase(left: Program, right: Program) {
	const leftFamily = familyNames.indexOf(left.family);
	const rightFamily = familyNames
		.filter((family) => family !== left.family)
		.indexOf(right.family);
	const recipe = [
		familyNames.indexOf("combined"),
		leftFamily,
		rightFamily,
		left.choices[1]!,
		right.choices[1]!,
		...left.choices.slice(left.fixedChoices, left.shapeChoices![0]),
		...right.choices.slice(right.fixedChoices, right.shapeChoices![0]),
		// Plain reads called directly without interleaved work or a consumer, in the
		// shortest plain loop.
		...Array<number>(8).fill(0),
	];
	// Each recipe entry may only reduce the original choice at that position.
	for (const { seed, program } of generatedCases(131_072)) {
		if (program.family !== "combined") continue;
		try {
			return generate(seed, recipe);
		} catch (error) {
			if (
				!(error instanceof Error) ||
				error.message !== "Invalid reduction recipe for seed"
			)
				throw error;
		}
	}
	throw new Error(`No combined recipe for ${left.operation} and ${right.operation}`);
}

function execute(program: Program, args: Array<string> = [], temporaryRoot?: string) {
	const cwd = mkdtempSync(join(tmpdir(), "maligator-fuzz-test-"));
	try {
		writeProgram(program, cwd);
		const child = spawnSync(process.execPath, ["case.mjs", ...args], {
			cwd,
			env: temporaryRoot
				? {
						...process.env,
						TMPDIR: temporaryRoot,
						TMP: temporaryRoot,
						TEMP: temporaryRoot,
					}
				: process.env,
			encoding: "utf8",
			timeout: 2000,
		});
		expect(child.status, child.error?.message ?? child.stderr).toBe(0);
		return child;
	} finally {
		rmSync(cwd, { force: true, recursive: true });
	}
}

function runNode(program: Program) {
	return execute(program).stdout;
}

function measure(program: Program) {
	return execute(program, ["measure", "64", "128"]);
}

function utf16(text: string) {
	return text
		.split("")
		.map((c) => c.charCodeAt(0).toString(16).padStart(4, "0"))
		.join("");
}

it("observes property-key coercion before a proxy reads the converted key", () => {
	const sample = measure(
		findCase("builtin-reflect", "Reflect.get", "a0-object-2+a1-key-2").program,
	);
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain("before.result=number:2\n");
		expect(output).toContain("after.result=undefined:undefined\n");
		expect(output).toContain(`after.trace=utf16:${utf16("kg")}\n`);
	}
});

it("observes the rounded Float16Array element and its stored bits after a halfway tie", () => {
	const sample = measure(
		findCase("float16", "(half[0] = value, half[0])", "halfway-to-even").program,
	);
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain("before.bits=number:14336\n");
		expect(output).toContain("after.result=number:1.001953125\n");
		expect(output).toContain("after.bits=number:15362\n");
	}
});

it("observes the patched iterator helper and restores it after both workloads", () => {
	const program = findCase(
		"iterator-helpers",
		"mapped().drop(1).toArray()",
		"patch-map",
		(p) => p.transition?.includes("+ 5") === true,
	).program;
	const sample = measure({
		...program,
		source: `const saved = Iterator.prototype.map;\n${program.source}\nconsole.log(Iterator.prototype.map === saved);`,
	});
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`before.result=utf16:${utf16("3,4")}\n`);
		expect(output).toContain(`after.result=utf16:${utf16("8,9")}\n`);
	}
	expect(sample.stdout.trimEnd().split("\n").at(-1)).toBe("true");
});

it.each([
	["disposeSync()", "inner,outer"],
	["disposeAsync()", "last,outer"],
] as const)(
	"observes disposal order after a disposer throws in %s",
	(operation, order) => {
		const sample = measure(
			findCase("resource-stack", operation, "throw-from-disposer").program,
		);
		for (const output of [sample.stdout, sample.stderr]) {
			expect(output).toContain(`before.result=utf16:${utf16(order)}\n`);
			expect(output).toContain("after.error=string:RangeError\n");
			expect(output).toContain(`after.disposalOrder=utf16:${utf16(order)}\n`);
		}
	},
);

it.each([
	["aes-256-gcm", "07d449b6", "557b0cf1da4c15da87a78b661568e1cc"],
	["aes-256-cbc", "857d6f2777062304584a409bad6c9c95", undefined],
] as const)(
	"records the ciphertext and recovered bytes using %s",
	(algorithm, encrypted, tag) => {
		const sample = measure(
			findCase(
				"cipher-roundtrip",
				`roundTrip("${algorithm}")`,
				"binary-message",
				(p) => p.transition?.includes("[0, 2, 128, 255]") === true,
			).program,
		);
		for (const output of [sample.stdout, sample.stderr]) {
			expect(output).toContain(`after.result=utf16:${utf16("000280ff")}\n`);
			expect(output).toContain(`after.ciphertext=utf16:${utf16(encrypted)}\n`);
			expect(output).toContain(
				`after.tag=${tag ? `utf16:${utf16(tag)}` : "undefined:undefined"}\n`,
			);
		}
	},
);

it("records decompressed bytes after the last input chunk", () => {
	const sample = measure(
		findCase(
			"zlib-stream",
			"roundTripChunks()",
			"split-binary-chunks",
			(p) => p.transition?.includes("[0, 7]") === true,
		).program,
	);
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`before.result=utf16:${utf16("72656564")}\n`);
		expect(output).toContain(`after.result=utf16:${utf16("000780ff")}\n`);
	}
});

it("keeps the SHA-256 digest when the same bytes arrive in two stream writes", () => {
	const sample = measure(
		findCase("crypto-hash", "streamDigest()", "split-hash-input").program,
	);
	const digest = utf16(
		"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
	);
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain("before.chunks=number:1\n");
		expect(output).toContain("after.chunks=number:2\n");
		expect(output).toContain(`before.result=utf16:${digest}\n`);
		expect(output).toContain(`after.result=utf16:${digest}\n`);
	}
});

it("compares plain times across midnight after changing the duration", () => {
	const sample = measure(
		findCase(
			"temporal-arithmetic",
			"time.add(delta)",
			"add-minutes",
			(p) => p.transition === "delta = { minutes: 5 };",
		).program,
	);
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`before.result=utf16:${utf16("23:59:31")}\n`);
		expect(output).toContain("before.comparison=number:1\n");
		expect(output).toContain(`after.result=utf16:${utf16("00:04:30")}\n`);
		expect(output).toContain("after.comparison=number:-1\n");
	}
});

it("exports a reduced eval and Intl program with the policy needed to build it", () => {
	const { seed, program: original } = findCase(
		"number-format",
		"formatter.format(evaluated())",
		"larger-integer",
		(p) => p.engine?.primordials === "mutable",
	);
	const recipe = reducedFrom(original, original.fixedChoices!);
	const cwd = mkdtempSync(join(tmpdir(), "maligator-fuzz-export-"));
	try {
		const directory = join(cwd, "reduced");
		execFileSync(process.execPath, [
			"scripts/fuzz.ts",
			"--seed",
			String(seed),
			"--recipe",
			recipe.join(","),
			"--directory",
			directory,
		]);
		expect(loadBuildConfig(undefined, directory).engine).toMatchObject({
			primordials: "mutable",
			eval: true,
			intl: { enabled: true },
		});
		const output = execFileSync(process.execPath, ["case.mjs", "measure", "64", "128"], {
			cwd: directory,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		expect(output).toContain(`before.result=utf16:${utf16("2")}\n`);
		expect(output).toContain(`after.result=utf16:${utf16("13")}\n`);
	} finally {
		rmSync(cwd, { force: true, recursive: true });
	}
});

function observations(program: Program, node: string, production = node): CaseResult {
	const reference = { status: "success", runs: 2, output: node } as const;
	return classify(program, {
		node: reference,
		interpreted: reference,
		development: reference,
		production: { ...reference, output: production },
	});
}

it.each(representatives)(
	"prints the same complete $program.family program from its seed or recorded choices",
	({ seed, program }) => {
		for (const args of [[], ["--recipe", program.choices.join(",")]]) {
			const printed = execFileSync(
				process.execPath,
				["scripts/fuzz.ts", "--seed", String(seed), ...args],
				{ encoding: "utf8" },
			);
			if (program.files)
				expect(JSON.parse(printed)).toEqual({
					"case.mjs": program.source,
					...program.files,
				});
			else expect(printed).toBe(program.source);
		}
	},
);

it("repeats the ordinary and amplified Node observations for every family", () => {
	const covered = new Set<string>();
	for (const { program } of representatives) {
		const sample = () => {
			const { stdout, stderr } = measure(program);
			expect(stderr).toMatch(/^fuzz-time before 64 [\d.e+-]+$/m);
			expect(stderr).toMatch(/^fuzz-time after 128 [\d.e+-]+$/m);
			return {
				output: stdout,
				hotOutput: stderr.replace(/^fuzz-time .*\n/gm, ""),
				status: "success",
				runs: 2,
			} as const;
		};
		const first = sample();
		expect(program.transitionKind).toBeTruthy();
		expect(
			classify(program, {
				node: first,
				production: sample(),
				interpreted: first,
				development: first,
			}).verdict,
		).toBe("agreement");
		covered.add(program.family);
	}
	expect(covered).toEqual(new Set(familyNames));
});

const shapeTables = [
	readContexts,
	callPaths,
	interleavedWork,
	resultConsumers,
	loopShapes,
] as const;

// Reshaping may only lower a recorded choice, so the case must draw the last option of the
// dimension under test; the other dimensions drop to their plain option.
function caseDrawingLastOf(dimension: number, kind: (program: Program) => boolean) {
	const last = shapeTables[dimension]!.length - 1;
	for (const entry of generatedCases(131_072)) {
		const { program } = entry;
		if (
			program.family !== "combined" &&
			kind(program) &&
			program.choices[program.shapeChoices![dimension]!] === last
		)
			return entry;
	}
	throw new Error(`No generated case draws the last option of shape choice ${dimension}`);
}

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

function reshaped(seed: number, program: Program, shape: ReadonlyArray<number>) {
	const recipe = [...program.choices];
	for (const [i, slot] of program.shapeChoices!.entries()) recipe[slot] = shape[i] ?? 0;
	return generate(seed, recipe);
}

function onlyShape(dimension: number, index: number) {
	return shapeTables.map((_, i) => (i === dimension ? index : 0));
}

const scenarioKinds = [
	[
		"synchronous",
		(p: Program) => !p.files && !p.source.includes("async function scenario("),
	],
	["async", (p: Program) => p.source.includes("async function scenario(")],
	["module", (p: Program) => Object.keys(p.files ?? {}).some((f) => f.endsWith(".mjs"))],
] as const;

it.each(scenarioKinds)(
	"keeps the %s scenario's observations under every read context, call path, interleaved work, result consumer and loop form",
	(_, kind) => {
		for (const [dimension, table] of shapeTables.entries()) {
			const { seed, program } = caseDrawingLastOf(dimension, kind);
			const plain = reshaped(seed, program, onlyShape(dimension, 0));
			// Shapes may add their own bookkeeping rows; the scenario's rows must not change.
			const observed = (p: Program) => {
				const { stdout, stderr } = measure(p);
				return [stdout, stderr].map((text) =>
					text.split("\n").filter((row) => plain.labels.includes(row.split("=")[0]!)),
				);
			};
			const expected = observed(plain);
			expect(expected.map((rows) => rows.length)).toEqual([
				plain.labels.length,
				plain.labels.length,
			]);
			for (let index = 1; index < table.length; index++) {
				const shaped = reshaped(seed, program, onlyShape(dimension, index));
				expect(observed(shaped), shaped.shape).toEqual(expected);
			}
		}
	},
);

const carriedTables = [
	["expression", expressionForms],
	["state", stateForms],
] as const;

function carriedSlot(program: Program, dimension: number) {
	const asyncChoices = program.source.includes("async function scenario(") ? 1 : 0;
	return earlierShapeChoices(program).at(
		dimension - carriedTables.length - asyncChoices,
	)!;
}

function caseDrawingLastCarried(dimension: number, kind: (program: Program) => boolean) {
	const last = carriedTables[dimension]![1].length - 1;
	for (const entry of generatedCases(131_072)) {
		const { program } = entry;
		if (
			program.family !== "combined" &&
			kind(program) &&
			program.choices[carriedSlot(program, dimension)] === last
		)
			return entry;
	}
	throw new Error(`No generated case draws the last carried form ${dimension}`);
}

it.each(scenarioKinds)(
	"keeps the %s scenario's observations under every expression form and carried state",
	(_, kind) => {
		for (const [dimension, [label, table]] of carriedTables.entries()) {
			const { seed, program } = caseDrawingLastCarried(dimension, kind);
			const withForm = (index: number) => {
				const recipe = [...program.choices];
				for (const slot of program.shapeChoices!) recipe[slot] = 0;
				recipe[carriedSlot(program, dimension)] = index;
				return generate(seed, recipe);
			};
			const plain = withForm(0);
			const observed = (p: Program) => {
				const { stdout, stderr } = measure(p);
				const rows = [stdout, stderr].map((text) =>
					text.split("\n").filter((row) => plain.labels.includes(row.split("=")[0]!)),
				);
				const own = stderr.split("\n").filter((row) => row.startsWith(`after.${label}=`));
				return { rows, own };
			};
			const expected = observed(plain).rows;
			for (let index = 1; index < table.length; index++) {
				const shaped = withForm(index);
				const { rows, own } = observed(shaped);
				expect(rows, shaped.shape).toEqual(expected);
				expect(own, shaped.shape).toEqual([expect.stringMatching(/=number:-?\d/)]);
			}
		}
	},
);

it("repeats a clock read's consumed and carried checksums across runs", () => {
	const consumerDimension = shapeTables.indexOf(resultConsumers);
	const valueReaders = [
		{
			slot: (p: Program) => p.shapeChoices![consumerDimension]!,
			index: resultConsumers.findIndex((c) => c.name === "typeof-dispatch"),
		},
		{
			slot: (p: Program) => carriedSlot(p, 0),
			index: expressionForms.findIndex((f) => f.name === "ternary-logic"),
		},
		{
			slot: (p: Program) => carriedSlot(p, 1),
			index: stateForms.findIndex((f) => f.name === "threaded-result"),
		},
	];
	for (const { slot, index } of valueReaders) {
		const entry = generatedCases(131_072).find(
			({ program }) =>
				program.operation === "Date.now" && program.choices[slot(program)]! >= index,
		);
		if (!entry) throw new Error("No generated Date.now case reaches the value reader");
		const recipe = [...entry.program.choices];
		for (const shapeSlot of entry.program.shapeChoices!) recipe[shapeSlot] = 0;
		recipe[slot(entry.program)] = index;
		const program = generate(entry.seed, recipe);
		const run = () => {
			const { stdout, stderr } = execute(program, ["measure", "64", "128"]);
			return [stdout, stderr.replaceAll(/^fuzz-time .*$/gm, "")];
		};
		expect(run(), program.shape).toEqual(run());
	}
});

it.each([
	["expression", "void-fallback", 24, 39],
	["state", "changing-record", 37, 58],
] as const)(
	"observes %s values across both phases of %s",
	(label, name, before, after) => {
		const dimension = carriedTables.findIndex(([kind]) => kind === label);
		const { seed, program } = caseDrawingLastCarried(
			dimension,
			(p) => p.family === "integer",
		);
		const recipe = [...program.choices];
		for (const slot of program.shapeChoices!) recipe[slot] = 0;
		recipe[carriedSlot(program, dimension)] = carriedTables[dimension]![1].findIndex(
			(f) => f.name === name,
		);
		const rows = execute(generate(seed, recipe), ["measure", "8", "5"]).stderr.split(
			"\n",
		);
		expect(rows).toContain(`before.${label}=number:${before}`);
		expect(rows).toContain(`after.${label}=number:${after}`);
	},
);

it("dispatches alternating reads through the base method and its override", () => {
	const { seed, program } = caseDrawingLastOf(1, (p) => p.family === "integer");
	const index = callPaths.findIndex((path) => path.name === "overridden-method");
	const shaped = reshaped(seed, program, onlyShape(1, index));
	const rows = execute(shaped, ["measure", "8", "5"]).stderr;
	const work = (phase: string) =>
		Number(new RegExp(`^${phase}\\.work=number:(\\d+)$`, "m").exec(rows)?.[1]);
	expect(work("after") - work("before")).toBe(7);
});

// The warmup loop is the only counted loop with a literal bound.
const warmsUp = (program: Program) =>
	/for \(let i = 0; i < \d+; i\+\+\)/.test(program.source);
// Integer operations throw only after a BigInt transition, and a throwing read leaves a
// context or call path before its counter moves.
const completesEveryRead = (program: Program) =>
	program.family === "integer" && program.transitionKind !== "bigint";

it.each([
	{
		name: "recursive-helper",
		behavior: "adds the depth of each recursive frame",
		next: (work: number) => (work + 2 + 1) | 0,
	},
	{
		name: "deferred-closure",
		behavior: "reads the captured binding after it changed",
		next: (work: number, i: number) => (((work * 3) | 0) + (i & 7) + 2) | 0,
	},
	{
		name: "static-private",
		behavior: "passes the index through the private static method",
		next: (work: number, i: number) => (work + (i & 3)) | 0,
	},
	{
		// Warmups and the before phase run multiples of four reads, so the after phase's
		// i-th read is the getter's (i + 1)-th modulo four.
		name: "carried-getter",
		behavior: "continues the getter's own read count across phases",
		next: (work: number, i: number) => (work + ((i + 1) & 3)) | 0,
	},
	{
		name: "handler-table",
		behavior: "picks the odd handler for odd indices",
		next: (work: number, i: number) => (i & 1 ? (work + 5) | 0 : work),
	},
	{
		name: "constructed-box",
		behavior: "passes the index to the constructor of each box",
		next: (work: number, i: number) => (work + (i & 3)) | 0,
	},
	{
		// The before phase runs eight reads, so the after phase first calls the closures
		// its last two reads stored.
		name: "closure-ring",
		behavior: "calls the closure stored two reads earlier",
		next: (work: number, i: number) => (work + ((i + 6) & 7)) | 0,
	},
	{
		name: "default-initializer",
		behavior: "takes the default for an explicit undefined",
		next: (work: number, i: number) => (work + (i & 1 ? i & 3 : 4)) | 0,
	},
	{
		name: "mutual-recursion",
		behavior: "alternates the reading helper with the index",
		next: (work: number, i: number) =>
			i & 1 ? (((work + 2) | 0) * 3 + 1) | 0 : (work + 1) | 0,
	},
	{
		name: "destructured-default",
		behavior: "adds the index destructured beside the defaulted value",
		next: (work: number, i: number) => (work + (i & 3) + 1) | 0,
	},
	{
		name: "computed-method",
		behavior: "reaches the even computed method from the odd one",
		next: (work: number, i: number) => (work + (i & 1 ? 5 : 0) + (i & 3)) | 0,
	},
	{
		name: "middle-getter",
		behavior: "reads the leaf's step through the inherited middle getter",
		next: (work: number) => (work + 2) | 0,
	},
	{
		name: "brand-check",
		behavior: "reaches the private method only for branded holders",
		next: (work: number, i: number) =>
			i & 1 ? (work + 3 + (i & 3)) | 0 : (work * 3 + 1) | 0,
	},
	{
		name: "relayed-closure",
		behavior: "reads the changed capture through the relayed closure",
		next: (work: number, i: number) =>
			i & 1 ? (((work * 3) | 0) + (((i + 1) & 7) ^ 1)) | 0 : (work + ((i & 7) ^ 1)) | 0,
	},
	{
		name: "two-helpers",
		behavior: "alternates the guarded and the scanning helper",
		next: (work: number, i: number) => (work + (i & 1 ? 5 : i & 3)) | 0,
	},
])("$behavior on every read called via $name", ({ name, next }) => {
	const { seed, program } = caseDrawingLastOf(1, completesEveryRead);
	const index = callPaths.findIndex((path) => path.name === name);
	const rows = execute(reshaped(seed, program, onlyShape(1, index)), [
		"measure",
		"8",
		"5",
	]).stderr;
	const work = (phase: string) =>
		Number(new RegExp(`^${phase}\\.work=number:(-?\\d+)$`, "m").exec(rows)?.[1]);
	let expected = work("before");
	for (let i = 0; i < 5; i++) expected = next(expected, i);
	expect(work("after")).toBe(expected);
});

it("takes the detour after a read whose result and index sum to an odd number", () => {
	// An odd result after the transition makes the route differ from the index's parity.
	const { seed, program } = caseDrawingLastOf(
		1,
		(p) =>
			completesEveryRead(p) &&
			p.operation === "value * -1" &&
			p.transition === "value = 2147483647;",
	);
	const index = callPaths.findIndex((path) => path.name === "result-routed");
	const rows = execute(reshaped(seed, program, onlyShape(1, index)), [
		"measure",
		"8",
		"5",
	]).stderr;
	const observed = (row: string) =>
		Number(new RegExp(`^${row}=number:(\\S+)$`, "m").exec(rows)?.[1]);
	// An integer operation returns the same number on every read of a phase.
	const [before, after] = [observed("before.result"), observed("after.result")];
	let detour = (before + 7) & 1;
	let expected = observed("before.work");
	for (let i = 0; i < 5; i++) {
		if (detour) expected = (expected + (i & 7) + 1) | 0;
		detour = (after + i) & 1;
	}
	expect(observed("after.work")).toBe(expected);
});

it.each([
	{
		name: "labeled-block",
		behavior: "counts the reads that stay in the labeled block",
		count: (reads: number) => Math.ceil(reads / 2),
	},
	{
		name: "counted-rethrow",
		behavior: "counts the signals the inner handler swallows or rethrows",
		count: (reads: number) => {
			let counted = 0;
			for (let turn = 0; turn < reads; turn += 3) counted += turn & 1 ? 4 : 1;
			return counted;
		},
	},
	{
		name: "spin-break",
		behavior: "counts the passes before the nested break",
		count: (reads: number) => {
			let spun = 0;
			for (let turn = 0; turn < reads; turn++) spun += turn % 3;
			return spun;
		},
	},
	{
		name: "shadowed-capture",
		behavior: "reads the changed outer and middle bindings through their closures",
		count: (reads: number) => {
			let shadowed = 0;
			for (let turn = 0; turn < reads; turn++) shadowed += ((turn & 3) ^ 1) * 8 + 5;
			return shadowed;
		},
	},
	{
		name: "catch-destructure",
		behavior: "counts the turns destructured from the thrown records",
		count: (reads: number) => {
			let caught = 0;
			for (let turn = 1; turn < reads; turn += 2) caught += ((turn + 1) & 3) + 1;
			return caught;
		},
	},
	{
		name: "switch-break",
		behavior: "counts the switch cases passed before the labeled break",
		count: (reads: number) => {
			let scanned = 0;
			for (let turn = 0; turn < reads; turn++) scanned += [0, 2, 3][turn % 3]!;
			return scanned;
		},
	},
	{
		name: "else-if-chain",
		behavior: "takes each branch of the else-if chain in turn",
		count: (reads: number) => {
			let branch = 0;
			for (let turn = 0; turn < reads; turn++) branch += [1, 3, 11, 5, 7][turn % 5]!;
			return branch;
		},
	},
	{
		name: "block-class",
		behavior: "declares a new class on every read",
		count: (reads: number) => reads,
	},
])("$behavior across both phases of a $name context", ({ name, count }) => {
	const { seed, program } = caseDrawingLastOf(
		0,
		(p) => completesEveryRead(p) && !warmsUp(p),
	);
	const index = readContexts.findIndex((context) => context.name === name);
	const rows = execute(reshaped(seed, program, onlyShape(0, index)), [
		"measure",
		"8",
		"5",
	]).stderr;
	const context = (phase: string) =>
		Number(new RegExp(`^${phase}\\.context=number:(\\d+)$`, "m").exec(rows)?.[1]);
	expect([context("before"), context("after")]).toEqual([count(8), count(13)]);
});

// The later choices close the recipe, each replacing the option of an earlier shape choice.
const laterTables = [
	{ table: laterReadContexts, earlier: 0 },
	{ table: laterCallPaths, earlier: 1 },
	{ table: laterConsumers, earlier: 3 },
] as const;

// A single-operation case that draws a non-plain earlier option and the last option of
// the later table, reshaped so the named form replaces the earlier option and every other
// shape choice is plain.
function laterShaped(later: number, name: string, kind: (program: Program) => boolean) {
	const { table, earlier } = laterTables[later]!;
	const index = table.findIndex((form) => form.name === name);
	for (const { seed, program } of generatedCases(131_072)) {
		const slots = program.shapeChoices!;
		const slot = slots.at(later - laterTables.length)!;
		if (
			program.family === "combined" ||
			!kind(program) ||
			program.choices[slots[earlier]!]! < 1 ||
			program.choices[slot] !== table.length - 1
		)
			continue;
		const recipe = [...program.choices];
		for (const shapeSlot of slots) recipe[shapeSlot] = 0;
		recipe[slots[earlier]!] = 1;
		recipe[slot] = index;
		return generate(seed, recipe);
	}
	throw new Error(`No generated case draws the last option of later choice ${later}`);
}

it.each([
	{
		name: "var-hoisted",
		behavior: "reads the hoisted bindings the loop left through a later closure",
		count: (reads: number) => {
			let hoisted = 0;
			for (let turn = 0; turn < reads; turn++) hoisted += 9 + (turn & 3);
			return hoisted;
		},
	},
	{
		name: "block-function",
		behavior: "recurses through the block's function before its declaration",
		count: (reads: number) => reads >> 1,
	},
	{
		name: "named-function-expression",
		behavior: "recurses through the function expression's own name",
		count: (reads: number) => {
			let stepped = 0;
			for (let turn = 0; turn < reads; turn++) stepped += turn & 1 ? 3 : 1;
			return stepped;
		},
	},
])("$behavior across both phases of a later $name context", ({ name, count }) => {
	const program = laterShaped(0, name, (p) => completesEveryRead(p) && !warmsUp(p));
	const rows = execute(program, ["measure", "8", "5"]).stderr;
	const context = (phase: string) =>
		Number(new RegExp(`^${phase}\\.context=number:(\\d+)$`, "m").exec(rows)?.[1]);
	expect([context("before"), context("after")]).toEqual([count(8), count(13)]);
});

it.each([
	{
		name: "rest-parameters",
		behavior: "counts the extra arguments gathered into the rest array",
		next: (work: number, i: number) => (work + (i & 1 ? 8 + (i & 7) : i & 3)) | 0,
	},
])("$behavior on every read called via a later $name path", ({ name, next }) => {
	const rows = execute(laterShaped(1, name, completesEveryRead), [
		"measure",
		"8",
		"5",
	]).stderr;
	const work = (phase: string) =>
		Number(new RegExp(`^${phase}\\.work=number:(-?\\d+)$`, "m").exec(rows)?.[1]);
	let expected = work("before");
	for (let i = 0; i < 5; i++) expected = next(expected, i);
	expect(work("after")).toBe(expected);
});

it("folds the tally of each result type through its keys and restarts a large count", () => {
	const program = laterShaped(2, "keyed-tally", completesEveryRead);
	const rows = execute(program, ["measure", "40", "17"]).stderr;
	const consumed = (phase: string) =>
		Number(new RegExp(`^${phase}\\.consumed=number:(-?\\d+)$`, "m").exec(rows)?.[1]);
	// Integer reads return numbers, so the tally keeps one key whose count restarts past 31.
	const tallied = (reads: number) => {
		let sum = 0;
		let count = 0;
		for (let read = 0; read < reads; read++) {
			count++;
			if ((count & 7) !== 0) continue;
			sum = (sum * 3 + count) | 0;
			if (count > 31) count = 0;
		}
		return sum;
	};
	expect([consumed("before"), consumed("after")]).toEqual([tallied(40), tallied(17)]);
});

it("records in the finally block how far each phase's try-wrapped loop got", () => {
	const { seed, program } = caseDrawingLastOf(4, (p) => p.family === "integer");
	const index = loopShapes.findIndex((loop) => loop.name === "try-wrapped");
	const rows = execute(reshaped(seed, program, onlyShape(4, index)), [
		"measure",
		"8",
		"5",
	]).stderr;
	const reached = (phase: string) =>
		Number(new RegExp(`^${phase}\\.loop=number:(\\d+)$`, "m").exec(rows)?.[1]);
	expect([reached("before"), reached("after")]).toEqual([8, 8 * 7 + 5]);
});

it.each([
	{ seed: 1794745296, operation: "collect(false)", rejects: false },
	{ seed: 1522723371, operation: "Promise.reject", rejects: true },
])(
	"preserves $operation through each async call path",
	({ seed, operation, rejects }) => {
		const program = generate(seed);
		const recipe = [...program.choices];
		for (const slot of [...program.shapeChoices!, ...program.dropChoices!])
			recipe[slot] = 0;
		const plain = generate(seed, recipe);
		expect(plain.operation).toBe(operation);
		const args = ["measure", "4", "4"];
		const rows = (p: Program) =>
			execute(p, args)
				.stderr.split("\n")
				.filter((row) => row.includes("="));
		const expected = rows(plain);
		for (const [index, path] of asyncCallPaths.entries()) {
			if (!path.render) continue;
			const shaped = generate(
				seed,
				recipe.with(earlierShapeChoices(program).at(-1)!, index),
			);
			const output = rows(shaped);
			expect(
				output.filter((row) => !row.includes(".resumes=")),
				path.name,
			).toEqual(expected);
			const resumes = output
				.filter((row) => row.includes(".resumes="))
				.map((row) => Number(row.split("number:")[1]));
			const perRead = path.name === "two async frames" ? 2 : 1;
			const onRejection =
				path.name === "await in finally" || path.name === "promise chain";
			expect(resumes[1]! - resumes[0]!, path.name).toBe(
				rejects && !onRejection ? 0 : 4 * perRead,
			);
		}
	},
);

it.each([
	["unwind-finally", 16],
	["sibling-closures", 12],
] as const)("observes the effects of %s across reads", (name, increase) => {
	const { seed, program } = caseDrawingLastOf(0, (p) => p.family === "integer");
	const index = readContexts.findIndex((context) => context.name === name);
	const shaped = reshaped(seed, program, onlyShape(0, index));
	const rows = execute(shaped, ["measure", "8", "8"]).stderr;
	const count = (phase: string) =>
		Number(new RegExp(`^${phase}\\.context=number:(\\d+)$`, "m").exec(rows)?.[1]);
	expect(count("after") - count("before")).toBe(increase);
});

it("reuses a tagged call's template only at the same site", () => {
	const tag = callPaths.findIndex((path) => path.name === "template-tag");
	const single = caseDrawingLastOf(1, (p) => p.family === "integer");
	// Two families drawn by the first choice put the call path after both read contexts.
	const combined = generatedCases(131_072).find(
		({ program }) =>
			program.choices[0] === familyNames.indexOf("combined") &&
			!program.files &&
			!program.source.includes("async function scenario(") &&
			program.shape!.includes("called via template-tag"),
	);
	expect(combined).toBeDefined();
	for (const [entry, slot, expected] of [
		[single, 1, 6],
		[combined!, 2, 0],
	] as const) {
		const shape = onlyShape(slot, tag);
		const rows = execute(reshaped(entry.seed, entry.program, shape), [
			"measure",
			"6",
			"6",
		]).stderr;
		const hits = (phase: string) =>
			Number(new RegExp(`^${phase}\\.work=number:(\\d+)$`, "m").exec(rows)?.[1]);
		expect(hits("after") - hits("before")).toBe(expected);
	}
});

it("keeps independent counters and evaluates the operation once through three nested reads", () => {
	const names = ["return-or-throw", "try-finally", "try-finally"];
	const [inner, middle, outer] = names.map((name) =>
		readContexts.findIndex((c) => c.name === name),
	);
	const shape = [inner!, 0, 0, 0, 0, middle!, outer!, 0, 0];
	const entry = cases.find(
		({ program }) =>
			program.family === "closure-map" &&
			earlierShapeChoices(program).length === shape.length &&
			shape.every((choice, i) => program.choices[program.shapeChoices![i]!]! >= choice),
	);
	expect(entry).toBeDefined();
	const { seed, program } = entry!;
	const plain = generate(seed, reducedFrom(program, program.shapeChoices![0]!));
	const nested = reshaped(seed, plain, shape);
	expect(nested.shape).toBe(`read in ${names.join(" inside ")}`);
	const args = ["measure", "8", "12"];
	const rows = execute(nested, args).stderr.split("\n");
	for (const row of execute(plain, args).stderr.split("\n")) {
		if (plain.labels.includes(row.split("=")[0]!)) expect(rows).toContain(row);
	}
	for (const [phase, count] of [
		["before", 8],
		["after", 20],
	] as const) {
		expect(rows).toContain(`${phase}.context=number:${count / 4}`);
		expect(rows).toContain(`${phase}.context2=number:${count}`);
		expect(rows).toContain(`${phase}.context3=number:${count}`);
	}
});

it("runs the same reads in the same order in every loop form for even and odd counts", () => {
	const loop = shapeTables.indexOf(loopShapes);
	// Index-folding work and a consumer folding every result make each read observable.
	const { seed, program } = caseDrawingLastOf(
		loop,
		(p) =>
			!p.source.includes("async function scenario(") &&
			p.shape!.includes(" work") &&
			p.shape!.includes("consumed by "),
	);
	const recorded = program.shapeChoices!.map((slot) => program.choices[slot]!);
	for (const counts of [
		["1", "7"],
		["64", "129"],
	]) {
		const observed = (index: number) => {
			const shape = recorded.with(loop, index);
			const { stdout, stderr } = execute(reshaped(seed, program, shape), [
				"measure",
				...counts,
			]);
			// A loop form may add its own bookkeeping rows; the reads' rows must not change.
			return [stdout, stderr.replace(/^fuzz-time (\w+) (\d+) .*$/gm, "$1 $2")].map(
				(text) => text.replace(/^\w+\.loop=.*\n/gm, ""),
			);
		};
		const expected = observed(0);
		expect(expected[1]).toContain(`before ${counts[0]}\n`);
		for (let index = 1; index < loopShapes.length; index++)
			expect(observed(index), loopShapes[index]!.name).toEqual(expected);
	}
});

it("folds a work checksum that depends only on the iteration counts", () => {
	const work = shapeTables.indexOf(interleavedWork);
	const operations = ["integer", "string"].map((family) =>
		caseDrawingLastOf(work, (p) => p.family === family),
	);
	for (let index = 1; index < interleavedWork.length; index++) {
		const [first, second] = operations.map(({ seed, program }) => {
			const rows = execute(reshaped(seed, program, onlyShape(work, index)), [
				"measure",
				"8",
				"40",
			]).stderr;
			return ["before", "after"].map(
				(phase) => new RegExp(`^${phase}\\.work=(.+)$`, "m").exec(rows)?.[1],
			);
		});
		const name = interleavedWork[index]!.name;
		expect(first, name).toEqual(second);
		expect(first![0], name).toBeDefined();
		expect(first![1], name).not.toBe(first![0]);
	}
});

it("retains successful RegExp tests when the final global match misses", () => {
	const output = runNode(
		findCase("regexp", "matched(pattern.test(text))", "unmatched-capture").program,
	);
	const hits = (phase: string) =>
		Number(new RegExp(`^${phase}\\.matches=number:(\\d+)$`, "m").exec(output)?.[1]);
	expect(output).toContain("after.result=boolean:false\n");
	expect(hits("after")).toBeGreaterThan(hits("before"));
});

it("reduces a surrogate pair disagreement while retaining its observation on replay", async () => {
	const { seed, program: original } = findCase(
		"string",
		"value.slice(slot, slot + 2)",
		"surrogate-pair",
		(p) => p.caseParts?.[0]?.setup.includes("const slot = 1;") === true,
	);
	const planted = (program: Program) => {
		const output = runNode(program);
		const pair = "after.result=utf16:d83dde80\n";
		const changed = output.includes(pair)
			? output.replace(pair, "after.result=utf16:fffd\n")
			: output.replace(/^before.result=.*$/m, "before.result=undefined:undefined");
		return observations(program, output, changed);
	};
	const originalVerdict = planted(original);
	const reduced = await shrink(seed, original, originalVerdict, (p) =>
		Promise.resolve(planted(p)),
	);
	expect(reduced.program.source.length).toBeLessThan(original.source.length);
	expect(reduced.result.observation).toBe("after.result");
	const replay = generate(seed, reduced.program.choices);
	expect(runNode(replay)).toContain("after.result=utf16:d83dde80\n");
	expect(planted(replay).signature).toBe(reduced.result.signature);
});

it("preserves the original map observations while timing both phases on the same map", () => {
	const { seed, program: original } = findCase(
		"collection",
		"insert()",
		"signed-zero-key",
	);
	const program = generate(seed, reducedFrom(original, original.shapeChoices![0]!));
	const measured = measure(program);
	expect(measured.stdout).toBe(runNode(program));
	expect(measured.stdout).toContain("after.mapped=number:9\n");
	expect(measured.stderr).toContain("after.mapped=number:193\n");
});

it("restores the original push after a timed scenario", () => {
	const program = findCase("builtin", "append()", "replace-push").program;
	const measured = measure({
		...program,
		source: `const originalPush = Array.prototype.push;\n${program.source}\nconsole.log(Array.prototype.push === originalPush);`,
	});
	expect(measured.stdout).toContain("before.first=number:1\n");
	const element = /original.call\(this, (\d+)\)/.exec(program.transition!)?.[1];
	expect(measured.stdout).toContain(`after.first=number:${element}\n`);
	expect(measured.stdout.trimEnd().split("\n").at(-1)).toBe("true");
	expect(measured.stderr).toContain("before.first=number:1\n");
});

it("reduces a JSON indentation disagreement to a replayable recipe", async () => {
	const { seed, program: original } = findCase(
		"json",
		"JSON.stringify(value, replacer, space)",
		"indent",
		(p) => p.shape !== "plain",
	);
	const planted = (program: Program) => {
		const output = runNode(program);
		const observed = output.match(/^after\.result=utf16:.*$/m)?.[0];
		const changed = observed?.includes("000a")
			? output.replace(observed, "after.result=utf16:007b007d")
			: output;
		return observations(program, output, changed);
	};
	const mismatch = planted(original);
	const reduced = await shrink(seed, original, mismatch, (p) =>
		Promise.resolve(planted(p)),
	);
	expect(reduced.program.source.length).toBeLessThan(original.source.length);
	expect(mismatch.observation).toBe("after.result");
	expect(planted(generate(seed, reduced.program.choices)).signature).toBe(
		reduced.result.signature,
	);
});

it("waits for the losing promise and records both settlements after a race", () => {
	const sample = measure(
		findCase(
			"async-order",
			"race()",
			"queued-thenable",
			(p) =>
				p.transition?.includes("resolve(11)") === true &&
				p.caseParts?.[0]?.setup.includes("Promise.resolve(11)") === true,
		).program,
	);
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(
			`after.order=utf16:${utf16("get,chain,micro,delay,right,resolve,done,left")}\n`,
		);
		expect(output).toContain(`after.settled=utf16:${utf16("ok:11,ok:12")}\n`);
		expect(output).toContain("after.result=number:12\n");
	}
});

it("loads both Node built-ins in a combined single-file program", () => {
	const sample = measure(
		pairedCase(
			findCase("node-util", "inspect(text)", "spaces").program,
			findCase("posix-path", "posix.extname(input)", "multiple-extensions").program,
		),
	);
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`after.left.result=utf16:${utf16("'two words'")}\n`);
		expect(output).toContain(`after.right.result=utf16:${utf16(".js")}\n`);
	}
});

it("reduces a shared Buffer write while retaining the changed backing bytes on replay", async () => {
	const { seed, program: original } = findCase(
		"buffer-view",
		"view.writeUInt16BE(word, 1)",
		"shared-subarray",
		(p) => p.caseParts?.[0]?.setup.includes("const word = 65244;") === true,
	);
	const planted = (program: Program) => {
		const output = runNode(program);
		const backing = `after.backing=utf16:${utf16("2109fedc042c")}\n`;
		return observations(
			program,
			output,
			output.replace(backing, "after.backing=utf16:\n"),
		);
	};
	const mismatch = planted(original);
	expect(mismatch.observation).toBe("after.backing");
	const reduced = await shrink(seed, original, mismatch, (p) =>
		Promise.resolve(planted(p)),
	);
	expect(reduced.program.source.length).toBeLessThan(original.source.length);
	expect(planted(generate(seed, reduced.program.choices)).signature).toBe(
		reduced.result.signature,
	);
});

it("changes the module binding while the paired async generator keeps its input", () => {
	const program = pairedCase(
		findCase(
			"modules",
			"space.viaPeer()",
			"write-through-namespace",
			(p) =>
				(JSON.parse(p.files!["data.json"]!) as { initial: number }).initial === 7 &&
				p.files?.["state.mjs"]?.includes("return read();") === true,
		).program,
		findCase(
			"async-order",
			"forAwait()",
			"await-value",
			(p) => p.caseParts?.[0]?.setup.includes("Promise.resolve(2)") === true,
		).program,
	);
	const measured = measure(program);
	for (const output of [measured.stdout, measured.stderr]) {
		expect(output).toContain("before.left.result=number:7\n");
		expect(output).toContain("after.left.result=number:-7\n");
		expect(output).toContain("before.right.result=number:4\n");
		expect(output).toContain("after.right.result=number:4\n");
	}
});

it("reduces a module graph while preserving a disagreement that depends on its JSON input", async () => {
	const { seed, program: original } = findCase(
		"modules",
		"space.viaPeer()",
		"write-through-commonjs",
		(p) => Object.keys(p.files!).some((name) => name.startsWith("route-")),
	);
	const planted = (program: Program) => {
		const output = runNode(program);
		const expected =
			2 * (JSON.parse(original.files!["data.json"]!) as { initial: number }).initial;
		return observations(
			program,
			output,
			output.replace(`after.live=number:${expected}`, "after.live=number:-1"),
		);
	};
	const mismatch = planted(original);
	const reduced = await shrink(seed, original, mismatch, (p) =>
		Promise.resolve(planted(p)),
	);
	const replay = generate(seed, reduced.program.choices);
	expect(Object.keys(replay.files!).length).toBeLessThan(
		Object.keys(original.files!).length,
	);
	expect(planted(replay).signature).toBe(reduced.result.signature);
});

it("replays a reduced case in which deleting a mapped argument detaches the parameter", async () => {
	const { seed, program: original } = findCase(
		"mapped-arguments",
		"probe(2, 4)",
		"delete-slot",
		(p) => p.files?.["makeProbe.cjs"]?.includes("delete arguments[1]") === true,
	);
	const planted = (program: Program) => {
		const output = runNode(program);
		const detached =
			output.includes("before.throughParameter=number:13\n") &&
			output.includes("after.own=boolean:false\n");
		return observations(
			program,
			output,
			detached
				? output.replace(
						"after.throughParameter=undefined:undefined",
						"after.throughParameter=number:13",
					)
				: output,
		);
	};
	const mismatch = planted(original);
	expect(mismatch.observation).toBe("after.throughParameter");
	const reduced = await shrink(seed, original, mismatch, (p) =>
		Promise.resolve(planted(p)),
	);
	expect(reduced.program.choices).not.toEqual(original.choices);
	expect(planted(generate(seed, reduced.program.choices)).signature).toBe(
		reduced.result.signature,
	);
});

it("reads the new with-object binding from a sloppy closure after the transition", () => {
	const { program } = findCase("sloppy-script", "scoped()", "shadow-outer-binding");
	const { stdout, stderr } = measure(program);
	for (const output of [stdout, stderr]) {
		const before = /^before\.result=number:(\d+)$/m.exec(output);
		expect(before).not.toBeNull();
		expect(output).toContain(`after.result=number:${Number(before![1]) + 1}\n`);
	}
});

it("loads both CommonJS helpers while changing the left mapped argument", () => {
	const measured = measure(
		pairedCase(
			findCase("mapped-arguments", "probe(2, 4)", "write-slot", (p) => {
				const probe = p.files?.["makeProbe.cjs"];
				return (
					probe?.includes("function(first, second)") === true &&
					probe.includes("arguments[0] = 7;")
				);
			}).program,
			findCase("sloppy-script", "implicit()", "create-global").program,
		),
	);
	for (const output of [measured.stdout, measured.stderr]) {
		expect(output).toContain("before.left.parameter=number:2\n");
		expect(output).toContain("after.left.parameter=number:7\n");
		expect(output).toContain(`after.right.result=utf16:${utf16("undefined")}\n`);
	}
});

it("observes every object after the in-memory pipeline finishes in both workloads", () => {
	const measured = measure(
		findCase("stream", "collectPipeline()", "mixed-fields").program,
	);
	for (const output of [measured.stdout, measured.stderr]) {
		expect(output).toContain("after.chunks=number:3\n");
		expect(output).toContain(`after.result=utf16:${utf16("0|x|false")}\n`);
	}
});

it("reduces a delegated return while preserving the yield from its finally block", async () => {
	const { seed, program: original } = findCase(
		"generator-delegation",
		"close()",
		"replace-delegate-method",
		(p) => p.transition?.includes("yield 8;") === true,
	);
	const planted = (program: Program) => {
		const output = runNode(program);
		const yielded = `after.result=utf16:${utf16("yield=8,return=")}`;
		return observations(
			program,
			output,
			output.replace(yielded, `after.result=utf16:${utf16("return=")}`),
		);
	};
	const mismatch = planted(original);
	expect(mismatch.observation).toBe("after.result");
	const reduced = await shrink(seed, original, mismatch, (p) =>
		Promise.resolve(planted(p)),
	);
	const replay = generate(seed, reduced.program.choices);
	expect(replay.source.length).toBeLessThan(original.source.length);
	expect(planted(replay).signature).toBe(reduced.result.signature);
});

it("observes descriptor conversion order before any property is installed", () => {
	const sample = measure(findCase("object-keys", "define()", "index-first").program);
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`after.descriptorReads=utf16:${utf16("1020b0")}\n`);
		expect(output).toContain(`after.result=utf16:${utf16("1,2,b")}\n`);
	}
});

it.each([
	["catch", 0, "try,catch,finally", "undefined:undefined"],
	["rethrow", 0, "try,catch,finally,outer", "boolean:true"],
	["replace", 1, "try,catch,finally,outer", "boolean:false"],
] as const)(
	"preserves the completion and error identity through finally in %s mode",
	(mode, replacement, trace, sameError) => {
		const { program } = findCase("control", `handle("${mode}")`, "normal-to-throw");
		const code = Number(
			/throw new CaseError\((\d+)\)/.exec(program.caseParts![0]!.setup)?.[1],
		);
		const result = code + replacement;
		const sample = measure(program);
		expect(sample.stderr).toContain("after.caught=number:128\n");
		for (const output of [sample.stdout, sample.stderr]) {
			expect(output).toContain(`before.trace=utf16:${utf16("try,finally")}\n`);
			expect(output).toContain(`before.result=number:1\n`);
			expect(output).toContain(`after.result=number:${result}\n`);
			expect(output).toContain(`after.trace=utf16:${utf16(trace)}\n`);
			expect(output).toContain(`after.sameError=${sameError}\n`);
		}
	},
);

it.each([
	[2, "sumFields()", 3, 1],
	[4, "sumFields()", 10, 1],
	[8, "sumMethods()", 80, 2],
] as const)(
	"reads %i receiver layouts after a field moves to the end of its key order",
	(width, operation, before, factor) => {
		const { program } = findCase("shape", operation, `reinsert-field-${width}-layouts`);
		const increment = Number(/saved \+ (\d+)/.exec(program.transition!)?.[1]);
		const after = before + increment * factor;
		const sample = measure(program);
		for (const output of [sample.stdout, sample.stderr]) {
			expect(output).toContain(`before.records=number:${width}\n`);
			expect(output).toContain(`before.result=number:${before}\n`);
			expect(output).toContain(`after.result=number:${after}\n`);
			expect(output).toContain(`after.keys=utf16:${utf16("bias,factor,score,value")}\n`);
		}
	},
);

it("sums every record after a warm single-layout site starts seeing eight layouts", () => {
	const sample = measure(findCase("shape", "readWarm()", "warm-to-8-layouts").program);
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain("before.records=number:1\n");
		expect(output).toContain("before.result=number:2\n");
		expect(output).toContain("after.records=number:8\n");
		expect(output).toContain("after.result=number:49\n");
	}
});

it.each([
	["delete-middle", 13, "a,value,c"],
	["accessor-sibling", -2147483636, "a,b,value,c"],
	["prototype-dictionary", 17, "a,b,value,c"],
] as const)(
	"reads own and inherited fields after a record or its prototype turns into a dictionary (%s)",
	(transition, result, keys) => {
		const sample = measure(
			findCase(
				"shape",
				"readDictionary()",
				transition,
				(p) =>
					transition !== "accessor-sibling" ||
					p.transition?.includes("return -2147483648;") === true,
			).program,
		);
		for (const output of [sample.stdout, sample.stderr]) {
			expect(output).toContain("before.result=number:13\n");
			expect(output).toContain(`after.result=number:${result}\n`);
			expect(output).toContain(`after.keys=utf16:${utf16(keys)}\n`);
		}
	},
);

it("keeps insertion order when deleting from a record grown to 52 properties", () => {
	const sample = measure(
		findCase("shape", "readDictionary()", "many-properties").program,
	);
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain("after.result=number:13\n");
		expect(output).toContain(
			`after.keys=utf16:${utf16("a,b,value,c,extra0,extra1,extra2,extra4,")}`,
		);
	}
});

it("observes the far index before truncation and the dense entries after refill", () => {
	const sample = measure(
		findCase(
			"array-mutation",
			"truncateRefill()",
			"sparse-write",
			(p) =>
				p.transition?.includes("distance = 1024") === true &&
				p.transition.includes("input = [7,"),
		).program,
	);
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain("after.result=number:3098.5\n");
		expect(output).toContain("after.length=number:3\n");
		expect(output).toContain(`after.entries=utf16:${utf16("0=0.5,1=2,2=3")}\n`);
	}
});

it.each([
	[
		"router",
		"routeBatch()",
		"mixed-requests",
		"number:30",
		(p: Program) => `number:${30 + Number(/\/item\/(\d+)/.exec(p.transition!)?.[1])}`,
	],
	["middleware", "handleRequest()", "denied-request", "number:3", () => "number:0"],
	[
		"template-renderer",
		"render()",
		"accessor-field",
		`utf16:${utf16("fir/1/fir")}`,
		(p: Program) => {
			const name = /return "([^"]+)"/.exec(p.transition!)?.[1];
			return `utf16:${utf16(`${name}/0/${name}`)}`;
		},
	],
	[
		"json-pipeline",
		"transformRows()",
		"nested-records",
		`utf16:${utf16('[{"id":1,"value":2}]')}`,
		(p: Program) => {
			const n = Number(/"value":(\d+)/.exec(p.transition!)?.[1]);
			return `utf16:${utf16(
				JSON.stringify([
					{ id: 2, value: n },
					{ id: 4, value: 0 },
				]),
			)}`;
		},
	],
	[
		"event-machine",
		"runEvents()",
		"stopped-state",
		"number:1",
		(p: Program) => `number:${/data: \{ n: (\d+)/.exec(p.transition!)?.[1]}`,
	],
] as const)(
	"changes the %s result when the input changes shape",
	(family, operation, transition, before, expectedAfter) => {
		const { program } = findCase(family, operation, transition);
		const after = expectedAfter(program);
		const sample = measure(program);
		for (const output of [sample.stdout, sample.stderr]) {
			expect(output).toContain(`before.result=${before}\n`);
			expect(output).toContain(`after.result=${after}\n`);
		}
	},
);

it.each([
	[
		"all-rejected",
		`utf16:${utf16("AggregateError:RangeError,TypeError")}`,
		"err:RangeError,err:TypeError",
	],
	["mixed-thenables", "number:2", "ok:11,ok:2,err:TypeError"],
] as const)(
	"waits for every thenable after Promise.any settles (%s)",
	(transition, result, settled) => {
		const sample = measure(
			findCase(
				"async-batch",
				"firstFulfilled()",
				transition,
				(p) =>
					transition !== "mixed-thenables" ||
					p.transition?.includes("deferred(11)") === true,
			).program,
		);
		for (const output of [sample.stdout, sample.stderr]) {
			expect(output).toContain(`after.result=${result}\n`);
			expect(output).toContain(`after.settled=utf16:${utf16(settled)}\n`);
			expect(output).toContain("after.visits=number:2\n");
		}
	},
);

it("includes the final transform chunk when async iteration drains the stream", () => {
	const sample = measure(
		findCase("stream", "collectTransform()", "mixed-fields").program,
	);
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`after.result=utf16:${utf16("0|x|false|end")}\n`);
	}
});

it("observes the same DataView word written in opposite byte orders", () => {
	const { program } = findCase(
		"buffer-view",
		"data.setUint32(0, word, little)",
		"reverse-endian",
	);
	const setup = program.caseParts![0]!.setup;
	const word = Number(/const word = (\d+)/.exec(setup)?.[1]);
	const little = setup.includes("little = true");
	const bytes = (order: "LE" | "BE") => {
		const buffer = Buffer.alloc(8);
		if (order === "LE") buffer.writeUInt32LE(word, 1);
		else buffer.writeUInt32BE(word, 1);
		return utf16(buffer.join(","));
	};
	const sample = measure(program);
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`before.bytes=utf16:${bytes(little ? "LE" : "BE")}\n`);
		expect(output).toContain(`after.bytes=utf16:${bytes(little ? "BE" : "LE")}\n`);
	}
});

it.each([
	["grow-buffer", 12, 11],
	["transfer-buffer", 0, 7],
] as const)(
	"observes the DataView word and both lengths after %s",
	(transition, original, view) => {
		const { program } = findCase("buffer-view", "data.getUint32(0, little)", transition);
		const word = program.caseParts![0]!.setup.includes("little = true")
			? 0x78563412
			: 0x12345678;
		const sample = measure(program);
		for (const output of [sample.stdout, sample.stderr]) {
			expect(output).toContain(`after.originalLength=number:${original}\n`);
			expect(output).toContain(`after.length=number:${view}\n`);
			expect(output).toContain(`after.result=number:${word}\n`);
		}
	},
);

it.each([
	["overlapSet()", "BigInt64Array", -1, "91,-1,-1,20,3,92", "91,20,3,2,2,92"],
	[
		"overlapCopyWithin()",
		"BigUint64Array",
		-4,
		"91,18446744073709551612,18446744073709551612,20,3,92",
		"91,20,3,2,2,92",
	],
	[
		"sortWindow()",
		"BigUint64Array",
		-1,
		"91,3,20,18446744073709551615,2,92",
		"91,18446744073709551615,2,3,20,92",
	],
] as const)(
	"observes changes to a BigInt subarray through its backing array using %s on a %s",
	(operation, type, first, before, after) => {
		const sample = measure(
			findCase(
				"typed-array",
				operation,
				`${type}-shift-window`,
				(p) => p.caseParts?.[0]?.setup.includes(`[${first}n, 20n`) === true,
			).program,
		);
		for (const output of [sample.stdout, sample.stderr]) {
			expect(output).toContain(`before.backing=utf16:${utf16(before)}\n`);
			expect(output).toContain(`after.backing=utf16:${utf16(after)}\n`);
		}
	},
);

it("starts matchAll at the sticky cursor and leaves the original cursor in place", () => {
	const sample = measure(
		findCase("regexp", "Array.from(text.matchAll(pattern), capture)", "sticky").program,
	);
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`after.result=utf16:${utf16('[[2,"b","b",null]]')}\n`);
		expect(output).toContain("after.lastIndex=number:2\n");
	}
});

it("passes named captures and match offsets to the replacement after set subtraction", () => {
	const sample = measure(
		findCase("regexp", "text.replace(pattern, renderGroup)", "set-subtraction").program,
	);
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`before.result=utf16:${utf16("[0:a:2][2:b:-]🚀[5:b:-]")}\n`);
		expect(output).toContain(`after.result=utf16:${utf16("[0:a:2]b🚀b")}\n`);
	}
});

it.each([
	["readDynamic()", 7, -8],
	["readInterop()", 16, -14],
] as const)(
	"reads an awaited module's reassigned export through its sibling via %s",
	(operation, before, after) => {
		const sample = measure(
			findCase(
				"modules",
				operation,
				"negate-live-export",
				(p) => p.files?.["state.mjs"]?.includes("Promise.resolve(7)") === true,
			).program,
		);
		for (const output of [sample.stdout, sample.stderr]) {
			expect(output).toContain(`before.result=number:${before}\n`);
			expect(output).toContain(`after.result=number:${after}\n`);
			expect(output).toContain("after.cycle=number:-8\n");
			expect(output).toContain("after.sameExport=boolean:true\n");
		}
	},
);

it.each([
	["syncFiles()", "utf8-text", "café"],
	["promiseFiles()", "buffer-content", "a\0b"],
] as const)(
	"reads the renamed file and removes its temporary directory using %s",
	(operation, transition, prefix) => {
		const { program } = findCase("filesystem", operation, transition);
		const suffix = JSON.parse(
			/suffix = (".*");/.exec(program.transition!)![1]!,
		) as string;
		const content = prefix + suffix;
		const temporaryRoot = mkdtempSync(join(tmpdir(), "mal-fuzz-files-test-"));
		try {
			const sample = execute(program, ["measure", "2", "3"], temporaryRoot);
			for (const output of [sample.stdout, sample.stderr]) {
				expect(output).toContain(`after.result=utf16:${utf16(content)}\n`);
				expect(output).toContain(`after.size=number:${Buffer.byteLength(content)}\n`);
				expect(output).toContain(`before.names=utf16:${utf16("middle,z-last")}\n`);
				expect(output).toContain(`after.names=utf16:${utf16("a-first,middle")}\n`);
				expect(output).toContain(`after.remaining=utf16:${utf16("middle")}\n`);
			}
			expect(readdirSync(temporaryRoot)).toEqual([]);
		} finally {
			rmSync(temporaryRoot, { recursive: true, force: true });
		}
	},
);

it.each([
	[
		"long-key",
		"hmac()",
		`utf16:${utf16("96dbf5e0a4c1a818f6bd7c31f2fe1b4c5c9a45d6643a12949e08c56ad608c34f")}`,
	],
	["repeat-derivation", "derive()", `utf16:${utf16("af6e59283be1f7f44f5b2d92aa5835f2")}`],
	["unequal-bytes", "equalBytes()", "boolean:false"],
] as const)(
	"computes the keyed crypto result after %s",
	(transition, operation, result) => {
		const sample = measure(
			findCase("keyed-crypto", operation, transition, (p) =>
				transition === "long-key"
					? p.transition === "key = Buffer.alloc(65, 97);"
					: transition !== "repeat-derivation" || p.transition === "iterations = 3;",
			).program,
		);
		for (const output of [sample.stdout, sample.stderr])
			expect(output).toContain(`after.result=${result}\n`);
	},
);

it("receives the complete loopback response after the handler changes status and body", () => {
	const sample = measure(
		findCase(
			"loopback-http",
			"exchange()",
			"created-response",
			(p) => p.transition?.includes('path = "/items?q=two"') === true,
		).program,
	);
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`before.result=utf16:${utf16("/|ok")}\n`);
		expect(output).toContain(`after.result=utf16:${utf16("/items?q=two|créé")}\n`);
		expect(output).toContain("after.status=number:201\n");
	}
});

it("lists cases outside the batch budget as skipped and preserves incomplete coverage", async () => {
	const directory = mkdtempSync(join(tmpdir(), "maligator-fuzz-budget-"));
	try {
		const report = await batch({
			directory,
			base: "batch-deadline",
			count: 2,
			shard: 0,
			shards: 1,
			minutes: 0,
		});
		expect(report.skipped).toEqual(
			[0, 1].map((i) => `Seed ${discoveryCase("batch-deadline", i).seed}`),
		);
		expect(report.exercised).toBe(0);
		expect(report.complete).toBe(false);
		expect(batchSucceeded(report)).toBe(true);
		expect(batchSucceeded({ ...report, problems: ["Engine timed out"] })).toBe(false);
	} finally {
		rmSync(directory, { force: true, recursive: true });
	}
});

it("distinguishes a truncated execution budget from the engine's own timeout", async () => {
	const program: Program = {
		family: "timer",
		operation: "setInterval",
		choices: [],
		labels: [],
		source: "setInterval(() => {}, 1000);",
	};
	await expect(compare(program, false, Date.now() + 150)).rejects.toBeInstanceOf(
		FuzzDeadlineError,
	);
	const result = await compare(program, false, Date.now() + 60_000);
	expect(result.verdict).toBe("inconclusive");
	expect(result.outcomes.node.status).toBe("infrastructure");
	expect(result.outcomes.node.output).toContain("process timed out");
});
