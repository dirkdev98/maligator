import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import type { AnalyzeOptions } from "../../src/compiler/analyzed-module.ts";
import { CompileError } from "../../src/compiler/diagnostics.ts";
import { familyInputs } from "../../src/compiler/facts.ts";
import { BuildSession, build as buildImage } from "../../src/driver/build.ts";
import type { BuildOptions } from "../../src/driver/build.ts";
import { FamilyBatchClient, runFamilyAssignment } from "../../src/driver/family-batch.ts";
import { SourceProfile } from "../../src/driver/frontend-trace.ts";
import type { FrontendTrace } from "../../src/driver/frontend-trace.ts";
import { JobHandler } from "../../src/driver/job.ts";
import { Scheduler } from "../../src/driver/pool.ts";
import {
	FAMILY_IDLE,
	FAMILY_SLOTS,
	FIRST_FAMILY_SLOT,
} from "../../src/driver/protocol.ts";
import type { CompileRequest, OutputRequest } from "../../src/driver/protocol.ts";
import { Trace } from "../../src/driver/trace.ts";
import { sha256 } from "../../src/store/store.ts";

const cli = path.resolve(import.meta.dirname, "../../src/driver/cli.ts");
const MAIN = [
	'import dependency from "./dep.cts";',
	'import "./worker.mts";',
	'import { embedFile } from "maligator:assets";',
	'const payload = embedFile("./payload.txt");',
	'const words: string = "café";',
	"console.log(words, dependency, payload.text());",
].join("\n");
const DEP =
	'const answer: number = require("./answer.json").value; module.exports = answer;\n';
const JSON_SOURCE = '{"value":42}';
const MODULE =
	'function read(message: string) { return message.length; }\nconsole.log(read("hello"));\n';
const CONFIG = 'export default { entry: "./main.ts" };\n';

type Report = ReturnType<FrontendTrace["report"]>;
type Stats = {
	readonly ok: boolean;
	readonly frontend?: Report;
	readonly recordsWork?: Trace["recordsWork"];
};

function project(files: Readonly<Record<string, string>> = {}): string {
	const root = realpathSync(mkdtempSync(path.join(tmpdir(), "maligator-frontend-test-")));
	for (const [file, text] of Object.entries(files))
		writeFileSync(path.join(root, file), text);
	return root;
}

function clean(root: string) {
	rmSync(root, { force: true, recursive: true });
}

function build(root: string, entry: string, ...flags: Array<string>): Stats {
	const result = spawnSync(
		process.execPath,
		[
			cli,
			"build",
			entry,
			"-o",
			"program.img",
			"--product",
			"portable",
			"--store",
			"store",
			"--trace",
			"trace.json",
			"--trace-brief",
			...flags,
		],
		{ cwd: root, encoding: "utf8" },
	);
	expect(result.error).toBeUndefined();
	const trace = JSON.parse(readFileSync(path.join(root, "trace.json"), "utf8")) as Stats;
	expect(result.status, result.stderr).toBe(trace.ok ? 0 : 1);
	return trace;
}

describe("frontend work through verified records", () => {
	let root: string;
	let report: Report;
	let inlineReport: Report;
	beforeAll(() => {
		root = project({
			"main.ts": MAIN,
			"dep.cts": DEP,
			"answer.json": JSON_SOURCE,
			"worker.mts": MODULE,
			"payload.txt": "payload",
			"package.json": '{"name":"example"}',
			"maligator.build.ts": CONFIG,
		});
		const trace = build(
			root,
			"main.ts",
			"--persist",
			"off",
			"--trace-frontend",
			"--workers",
			"1",
			"--config",
			"maligator.build.ts",
		);
		expect(trace.ok).toBe(true);
		report = trace.frontend!;
		const inline = build(
			root,
			"main.ts",
			"--persist",
			"off",
			"--trace-frontend",
			"--workers",
			"0",
			"--config",
			"maligator.build.ts",
		);
		expect(inline.ok).toBe(true);
		inlineReport = inline.frontend!;
	});
	afterAll(() => clean(root));

	test("counts both grammars in the helper when module format needs detection", () => {
		const source = path.join(root, "main.ts");
		const discovery = report.discovery.find((stats) => stats.source === source)!;
		const compile = report.jobs.find(({ stats }) => stats.source === source)!;
		const bytes = Buffer.byteLength(MAIN);
		expect(discovery.grammar).toEqual([]);
		expect(compile.participant).toBeGreaterThan(0);
		expect(
			compile.stats.grammar.map(({ cause, goal, bytes }) => [cause, goal, bytes]),
		).toEqual([
			["module", "commonjs", bytes],
			["module", "module", bytes],
		]);
		expect(report.sources[source]).toEqual({
			entries: 2,
			bytes: 2 * bytes,
			rescannedBytes: bytes,
		});
	});

	test("counts CommonJS parsing and export discovery in its compile job", () => {
		const compile = report.jobs.find(({ module }) => module === "dep.cts")!;
		expect(compile.stats.grammar.map(({ goal }) => goal)).toEqual([
			"commonjs",
			"commonjs-discovery",
		]);
	});

	test("counts a separate JSON parse", () => {
		expect(report.grammarEntries.json).toEqual({
			entries: 1,
			bytes: Buffer.byteLength(JSON_SOURCE),
			rescannedBytes: Buffer.byteLength(JSON_SOURCE),
		});
	});

	test("counts parsed function bodies", () => {
		const worker = report.jobs.find(({ module }) => module === "worker.mts");
		expect(worker?.stats.bodies?.parsedBodies).toBe(1);
	});

	test("attributes analysis time to the participant that compiled the source", () => {
		for (const stage of ["parse", "ssa", "verify"]) {
			expect(report.analyzeStageMs.helper[stage]).toBeGreaterThan(0);
			expect(inlineReport.analyzeStageMs.inline[stage]).toBeGreaterThan(0);
		}
		expect(report.analyzeStageMs.inline).toEqual({});
		expect(inlineReport.analyzeStageMs.helper).toEqual({});
	});

	test("times the config parse on the coordinator even when compilation runs on a helper", () => {
		const config = report.discovery.find(
			({ source }) => path.basename(source) === "maligator.build.ts",
		);
		const entry = config?.grammar.find(({ cause }) => cause === "definition-module");
		expect(entry).toMatchObject({ goal: "module", bytes: Buffer.byteLength(CONFIG) });
		expect(entry?.ms).toBeGreaterThan(0);
	});
});

describe("a single grammar entry with text screens", () => {
	let root: string;
	let profiled: Stats;
	let ordinary: Stats;
	let image: Buffer;
	const text = 'console.log("café");\n';
	beforeAll(() => {
		root = project({
			"main.mjs": text,
			"package.json": '{"imports":{"#unused":"./unused.mjs"}}',
		});
		profiled = build(
			root,
			"main.mjs",
			"--trace-frontend",
			"--persist",
			"off",
			"--workers",
			"0",
		);
		image = readFileSync(path.join(root, "program.img"));
		ordinary = build(root, "main.mjs", "--persist", "off", "--workers", "0");
		expect(profiled.ok).toBe(true);
		expect(ordinary.ok).toBe(true);
	});
	afterAll(() => clean(root));

	test("leaves all zero-use grammar goals visible and excludes screens from rescans", () => {
		const zero = { entries: 0, bytes: 0, rescannedBytes: 0 };
		expect(profiled.frontend?.grammarEntries).toEqual({
			module: { ...zero, entries: 1, bytes: Buffer.byteLength(text) },
			script: zero,
			commonjs: zero,
			"commonjs-discovery": zero,
			json: zero,
		});
	});

	test("counts bytes offered to each reached text search", () => {
		const bytes = Buffer.byteLength(text);
		expect(profiled.frontend?.screens).toEqual({
			"package-import-screen": { entries: 1, offeredBytes: bytes },
			"schedule-estimate": { entries: 1, offeredBytes: bytes },
		});
	});

	test("keeps the portable image byte-identical with trace collection enabled", () => {
		expect(readFileSync(path.join(root, "program.img"))).toEqual(image);
	});

	test("omits frontend work from an ordinary build trace", () => {
		expect(ordinary).not.toHaveProperty("frontend");
		expect(ordinary).not.toHaveProperty("recordsWork");
	});
});

function deferredLowering(): SourceProfile {
	const file = "read.mjs";
	const text = "export function read() { var letter = 'café'; return letter; }";
	const original = analyzeModule(file, "entry", text, { digest: sha256 });
	const profile = new SourceProfile(file);
	const resident = analyzeModule(
		file,
		"entry",
		text,
		{ digest: sha256, previous: original.outline.families },
		profile,
	);
	profile.finishAnalysis();
	profile.take();
	resident.family("read");
	return profile;
}

test("includes goal detection in the module compile job's parse time", async () => {
	const root = project({
		"main.mjs": "function read(x) { return x; } console.log(read(4));",
	});
	const clock = vi.spyOn(SourceProfile.prototype, "now");
	let tick = 0;
	clock.mockImplementation(() => ++tick);
	try {
		const trace = new Trace(true);
		await buildImage(
			{
				entry: path.join(root, "main.mjs"),
				output: path.join(root, "program.img"),
				store: path.join(root, "store"),
				product: "portable",
				persistence: "off",
				schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
			},
			trace,
		);
		const job = trace
			.frontend!.report()
			.jobs.find(({ module }) => module === "main.mjs")!;
		expect(job.stats.grammar[0]?.ms).toBe(1);
		expect(job.stats.analyzeStageMs.parse).toBeGreaterThan(job.stats.grammar[0]!.ms);
	} finally {
		clock.mockRestore();
		clean(root);
	}
});

test("counts function bodies parsed in a script compile job", () => {
	const root = project();
	const text = "function read(x) { return x; } console.log(read(4));";
	const moduleId = "main.js";
	try {
		const reply = new JobHandler(path.join(root, "store"), 0).handle({
			type: "compile",
			job: 1,
			moduleId,
			role: "entry",
			goal: "module",
			script: "sloppy",
			digest: sha256(text),
			source: Buffer.from(text),
			frontendSource: moduleId,
			previous: [],
			want: [],
			facts: {},
			output: { kind: "portable" },
			graphFacts: { reachedEarly: false },
		});
		expect(reply.ok).toBe(true);
		expect(reply.frontend?.grammar[0]?.goal).toBe("script");
		expect(reply.frontend?.bodies?.parsedBodies).toBe(1);
	} finally {
		clean(root);
	}
});

test("reports deferred lowering separately from initial analysis", () => {
	const { analyzeStageMs, deferredLoweringStageMs } = deferredLowering().data;
	expect(analyzeStageMs).toEqual({});
	expect(deferredLoweringStageMs.optimize).toBeGreaterThan(0);
});

test("records an attempted grammar entry when analysis rejects it", () => {
	const text = "const x: number = ;";
	const root = project({ "main.cts": text });
	try {
		const trace = build(
			root,
			"main.cts",
			"--trace-frontend",
			"--workers",
			"1",
			"--persist",
			"off",
		);
		expect(trace.ok).toBe(false);
		expect(trace.frontend?.grammarEntries.commonjs).toEqual({
			entries: 1,
			bytes: Buffer.byteLength(text),
			rescannedBytes: 0,
		});
		expect(trace.recordsWork).toBeUndefined();
	} finally {
		clean(root);
	}
});

test("includes store work already done when an unchanged build reaches records", () => {
	const root = project({ "main.mjs": 'console.log("unchanged");\n' });
	try {
		expect(build(root, "main.mjs", "--workers", "0").ok).toBe(true);
		const trace = build(root, "main.mjs", "--trace-frontend", "--workers", "0");
		const records = trace.recordsWork!;
		const { counters, storeCounters } = records;
		expect(counters.recordReads).toBe(2);
		expect(counters.recordBytesRead).toBe(storeCounters.recordBytesRead);
		expect(counters.bytesHashed).toBe(
			counters.sourceBytesRead +
				counters.inputBytesRechecked +
				counters.productBytesHashed +
				storeCounters.recordBytesRead +
				storeCounters.segmentBytesRead +
				storeCounters.blobBytesRead,
		);
	} finally {
		clean(root);
	}
});

test("a failed build leaves none of its source with the scheduler", async () => {
	const root = project();
	const entry = path.join(root, "main.mjs");
	const session = new BuildSession();
	const options: BuildOptions = {
		entry,
		output: path.join(root, "program.img"),
		store: path.join(root, "store"),
		product: "portable",
		persistence: "off",
		schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
	};
	try {
		for (const name of ["first", "second"]) {
			const source = `import "./${name}-missing.mjs";\nconsole.log("café");\n`;
			writeFileSync(entry, source);
			const trace = new Trace(true);
			await expect(buildImage(options, trace, session)).rejects.toThrow();
			expect(trace.frontend?.report().peakResidentSourceCodeUnits).toBe(source.length);
		}
	} finally {
		await session.close();
		clean(root);
	}
});

test("a released module no longer counts towards the residency peak of its build", async () => {
	const root = project();
	const scheduler = new Scheduler({
		storeRoot: path.join(root, "store"),
		policy: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
	});
	const trace = new Trace(true);
	const first = 'console.log("café");';
	const second = 'console.log("still here");';
	const shorter = "console.log(1);";
	async function compile(moduleId: string, text: string) {
		const { reply } = await scheduler.run(
			{
				type: "compile",
				job: scheduler.nextJob(),
				moduleId,
				role: "entry",
				goal: "module",
				digest: sha256(text),
				source: Buffer.from(text),
				frontendSource: moduleId,
				previous: [],
				want: [],
				facts: {},
				output: { kind: "portable" },
				graphFacts: { reachedEarly: false },
			},
			{ costUs: 1 },
		);
		expect(reply.ok).toBe(true);
	}
	try {
		scheduler.begin(trace);
		await compile("first.mjs", first);
		await compile("second.mjs", second);
		scheduler.release(0, { moduleId: "first.mjs", digest: sha256(first) });
		await compile("shorter.mjs", shorter);
		expect(trace.frontend?.report().peakResidentSourceCodeUnits).toBe(
			first.length + second.length,
		);
	} finally {
		await scheduler.close();
		clean(root);
	}
});

/** These tests run on Node, whose helpers get no families in a build. */
const FAMILY_BATCH_US = 8_000;

/** The build makes the directory of its store before any participant writes to it. */
function storeIn(root: string, name = "store"): string {
	const directory = path.join(root, name);
	mkdirSync(directory);
	return directory;
}

function splitDeclaration(count = 64, steps = 28): string {
	const arms = Array.from({ length: count }, (_, family) => {
		const branches = Array.from(
			{ length: steps },
			(_, step) =>
				`if (x & ${step + 1}) x += salt + ${family + step}; else x ^= ${family - step};`,
		).join("\n");
		return `function arm${family}(x) { ${branches} return x; }`;
	}).join(",\n");
	return `export function split(seed) {
		const salt = seed & 31;
		const branches = [${arms}];
		return branches[seed & ${count - 1}](seed);
	}
	console.log(split(21));`;
}

function familyRequest(scheduler: Scheduler, source: string): CompileRequest {
	return {
		type: "compile",
		job: scheduler.nextJob(),
		moduleId: "main.mjs",
		role: "entry",
		goal: "module",
		digest: sha256(source),
		source: Buffer.from(source),
		frontendSource: "main.mjs",
		previous: [],
		want: null,
		facts: {},
		output: { kind: "portable" },
		resident: { keep: true, traceGeneration: scheduler.generation },
		graphFacts: { reachedEarly: false },
	};
}

function splitCost(source: string): number {
	return 100 * (source.match(/\(/g)?.length ?? 0) + source.length / 20;
}

async function warmFamilyHelpers(scheduler: Scheduler, helpers: number): Promise<void> {
	if (helpers === 0) return;
	scheduler.begin(new Trace());
	const source = "export const warmed = true;";
	await Promise.all(
		Array.from({ length: helpers }, (_, index) =>
			scheduler.run(
				{
					...familyRequest(scheduler, source),
					moduleId: `warm-${index}.mjs`,
					frontendSource: undefined,
					resident: undefined,
					want: [],
				},
				{ owner: index + 1, costUs: splitCost(source) },
			),
		),
	);
	scheduler.releaseAll();
}

test("a declaration lowered on several participants emits the same records as alone", async () => {
	const source = splitDeclaration();
	const root = project();
	try {
		async function run(helpers: number, perturb?: number) {
			const scheduler = new Scheduler({
				storeRoot: storeIn(root, `store-${helpers}`),
				policy: { helpers, coordinatorCompiles: true, spawn: "eager" },
				familyBatchUs: FAMILY_BATCH_US,
				perturb,
			});
			const trace = new Trace(true);
			try {
				await warmFamilyHelpers(scheduler, helpers);
				scheduler.begin(trace);
				const { reply } = await scheduler.run(familyRequest(scheduler, source), {
					owner: helpers <= 1 ? 0 : undefined,
					costUs: splitCost(source),
				});
				const worked = trace.familyBatches.filter(
					({ declarations, families, outcome }) =>
						declarations.includes("split") &&
						(families ?? 0) > 0 &&
						outcome === "returned",
				);
				return {
					worked,
					outline: reply.outline,
					artifacts: reply.emitted.map(({ name, object, inputs }) => ({
						name,
						object,
						inputs,
					})),
					retained: trace.frontend?.report().familyReuse?.retainedBytes,
					lowerings: trace.counters.lowerings,
				};
			} finally {
				await scheduler.close();
			}
		}

		const { worked, ...expected } = await run(0);
		expect(worked).toEqual([]);
		expect(expected.artifacts.some(({ name }) => name.includes("arm"))).toBe(true);
		expect(expected.retained).toBeGreaterThan(0);
		for (const [helpers, seed] of [
			[1, 1],
			[3, 19],
			[7, 42],
		] as const) {
			const { worked, ...result } = await run(helpers, seed);
			expect(worked.some(({ participant, owner }) => participant !== owner)).toBe(true);
			expect(result).toEqual(expected);
		}
	} finally {
		clean(root);
	}
}, 60_000);

test("idle participants emit native families from a module on another worker", async () => {
	const source = splitDeclaration(64, 64);
	const root = project();
	const output: OutputRequest = {
		kind: "native",
		target: { arch: "arm64", format: "elf" },
	};
	try {
		async function run(helpers: number) {
			const scheduler = new Scheduler({
				storeRoot: storeIn(root, `native-${helpers}`),
				policy: { helpers, coordinatorCompiles: true, spawn: "eager" },
				familyBatchUs: FAMILY_BATCH_US,
			});
			try {
				await warmFamilyHelpers(scheduler, helpers);
				const trace = new Trace();
				scheduler.begin(trace);
				const compile = familyRequest(scheduler, source);
				const owner = helpers === 0 ? 0 : 1;
				const {
					reply: { outline },
				} = await scheduler.run({ ...compile, output, want: [] }, { owner, costUs: 1 });
				const facts = Object.fromEntries(
					outline!.families.map((summary) => [
						summary.name,
						familyInputs(outline!, summary, false)!.inputs,
					]),
				);
				const { reply } = await scheduler.run(
					{
						type: "emit",
						job: scheduler.nextJob(),
						moduleId: compile.moduleId,
						digest: compile.digest,
						output,
						facts,
					},
					{ owner, costUs: splitCost(source) },
				);
				return { segment: reply.segment?.digest, batches: trace.familyBatches };
			} finally {
				await scheduler.close();
			}
		}

		const solo = await run(0);
		const parallel = await run(4);
		expect(solo.segment).toBeDefined();
		expect(parallel.segment).toBe(solo.segment);
		expect(
			parallel.batches.some(
				({ stage, outcome }) => stage === "emit" && outcome === "returned",
			),
		).toBe(true);
	} finally {
		clean(root);
	}
}, 60_000);

test("a job too short to split offers no families to waiting helpers", async () => {
	const source = splitDeclaration();
	const root = project();
	const scheduler = new Scheduler({
		storeRoot: storeIn(root),
		policy: { helpers: 3, coordinatorCompiles: true, spawn: "eager" },
		familyBatchUs: FAMILY_BATCH_US,
	});
	try {
		await warmFamilyHelpers(scheduler, 3);
		const trace = new Trace();
		scheduler.begin(trace);
		const { reply } = await scheduler.run(familyRequest(scheduler, source), {
			owner: 0,
			costUs: FAMILY_BATCH_US,
		});
		expect(reply.emitted.length).toBeGreaterThan(0);
		expect(trace.counters.familyBatchesOffered).toBe(0);
	} finally {
		await scheduler.close();
		clean(root);
	}
}, 60_000);

test("a job behind the queue of the helper that opened its module runs on one without work", async () => {
	const root = project();
	const scheduler = new Scheduler({
		storeRoot: storeIn(root),
		policy: { helpers: 2, coordinatorCompiles: false, spawn: "eager" },
	});
	try {
		const trace = new Trace();
		scheduler.begin(trace);
		const ran = await Promise.all(
			Array.from({ length: 4 }, (_, berth) =>
				scheduler.run(
					{
						...familyRequest(scheduler, `export const berth = ${berth};`),
						moduleId: `berth-${berth}.mjs`,
						frontendSource: undefined,
						resident: undefined,
						want: [],
					},
					{ costUs: 1_000_000, opener: { participant: 1, elsewhereUs: 1_250_000 } },
				),
			),
		);
		const elsewhere = ran.filter(({ participant }) => participant !== 1);
		expect(elsewhere.length).toBeGreaterThan(0);
		expect(trace.counters.jobsTakenOver).toBe(elsewhere.length);
	} finally {
		await scheduler.close();
		clean(root);
	}
}, 60_000);

test("cancelling while a batch returns leaves no partial family snapshot for the next build", async () => {
	const source = splitDeclaration();
	const root = project();
	const scheduler = new Scheduler({
		storeRoot: storeIn(root),
		policy: { helpers: 3, coordinatorCompiles: true, spawn: "eager" },
		familyBatchUs: FAMILY_BATCH_US,
	});
	try {
		const trace = new Trace(true);
		const finish = trace.finishFamilyBatch.bind(trace);
		let cancelled = false;
		trace.finishFamilyBatch = (identity, reply) => {
			finish(identity, reply);
			if (!cancelled && reply?.output !== undefined) {
				cancelled = true;
				scheduler.cancelFamilies();
			}
		};
		await warmFamilyHelpers(scheduler, 3);
		scheduler.begin(trace);
		const cancelledGeneration = scheduler.generation;
		const placement = { owner: 0, costUs: splitCost(source) };
		await expect(
			scheduler.run(familyRequest(scheduler, source), placement),
		).rejects.toThrow("was cancelled");
		expect(trace.familyBatches.some(({ outcome }) => outcome === "returned")).toBe(true);
		const next = new Trace(true);
		scheduler.begin(next);
		const request = familyRequest(scheduler, source);
		const { reply } = await scheduler.run(
			{
				...request,
				// Admit the old generation as a probe. There must be no partial record to reuse.
				resident: {
					...request.resident,
					acceptedFamilies: [[cancelledGeneration, cancelledGeneration]],
				},
			},
			placement,
		);
		expect(reply.emitted.length).toBeGreaterThan(0);
		expect(next.frontend?.report().familyReuse?.ssaReused).toBe(0);
	} finally {
		await scheduler.close();
		clean(root);
	}
}, 60_000);

test("remote diagnostic results are reported in source order", async () => {
	const source = `function report() {
		function first() { return lostFirst; }
		function second() { return lostSecond; }
		return [first, second];
	}
	report();`;
	const options: AnalyzeOptions = {
		script: "strict",
		evalCode: {
			strict: true,
			context: "module",
			environments: [
				{
					bindings: [
						{ name: "lostFirst", kind: "immutable", location: { kind: "unsupported" } },
						{ name: "lostSecond", kind: "immutable", location: { kind: "unsupported" } },
					],
				},
			],
		},
	};
	const slots = new Int32Array(
		new SharedArrayBuffer(
			(FAMILY_SLOTS + FIRST_FAMILY_SLOT) * Int32Array.BYTES_PER_ELEMENT,
		),
	);
	Atomics.store(slots, FAMILY_IDLE, 2);
	const remote: Array<string> = [];
	const client = new FamilyBatchClient(
		{ session: "test", generation: 1, job: 1, attempt: 1 },
		slots,
		1,
		// A slice that ends while the owner lowers would leave it nothing to lend.
		Infinity,
		(offer) => {
			const request = structuredClone(
				{
					familyBatch: offer.familyOffer,
					claim: offer.claim,
					input: offer.input,
				},
				{ transfer: [...offer.input.buffers] },
			);
			const reply = runFamilyAssignment(request, slots, () => {});
			for (const result of reply.output?.results ?? [])
				if ("product" in result)
					remote.push(...result.product.rejections.map(({ message }) => message));
			// The owner can finish another family before adopting this one.
			setImmediate(() =>
				client.receive(
					structuredClone(reply, { transfer: [...(reply.output?.buffers ?? [])] }),
				),
			);
			return true;
		},
	);
	let serial: ReadonlyArray<{ readonly message: string }> = [];
	try {
		analyzeModule("main.js", "entry", source, options);
	} catch (error) {
		if (!(error instanceof CompileError)) throw error;
		serial = error.diagnostics;
	}
	try {
		await expect(
			analyzeModule("main.js", "entry", source, options, undefined, {}, client),
		).rejects.toMatchObject({ diagnostics: serial });
		expect(serial.map(({ message }) => message)).toEqual([
			"unsupported direct eval binding `lostFirst`",
			"unsupported direct eval binding `lostSecond`",
		]);
		expect(remote.length).toBeGreaterThan(0);
	} finally {
		client.close();
	}
});
