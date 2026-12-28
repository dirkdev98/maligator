import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { BuildSession, build as buildImage } from "../../src/driver/build.ts";
import type { BuildOptions } from "../../src/driver/build.ts";
import { SourceProfile } from "../../src/driver/frontend-trace.ts";
import type { FrontendTrace } from "../../src/driver/frontend-trace.ts";
import { JobHandler } from "../../src/driver/job.ts";
import { Scheduler } from "../../src/driver/pool.ts";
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
			["candidate-module", "commonjs", bytes],
			["candidate-module", "module", bytes],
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
			"type-erasure": zero,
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
			reportShape: false,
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

test("carries scheduler-owned source across failed rebuilds", async () => {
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
		let total = 0;
		for (const name of ["first", "second", "third"]) {
			const source = `import "./${name}-missing.mjs";\nconsole.log("café");\n`;
			writeFileSync(entry, source);
			total += source.length;
			const trace = new Trace(true);
			await expect(buildImage(options, trace, session)).rejects.toThrow();
			expect(trace.frontend?.report().peakResidentSourceCodeUnits).toBe(total);
		}
	} finally {
		await session.close();
		clean(root);
	}
});

test("releasing one module lowers residency for the next build and keeps the earlier peak", async () => {
	const root = project();
	const scheduler = new Scheduler({
		storeRoot: path.join(root, "store"),
		policy: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
	});
	const original = new Trace(true);
	const first = 'console.log("café");';
	const second = 'console.log("still here");';
	try {
		scheduler.begin(original);
		for (const [moduleId, text] of [
			["first.mjs", first],
			["second.mjs", second],
		] as const) {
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
					reportShape: false,
				},
				{ costUs: 1 },
			);
			expect(reply.ok).toBe(true);
		}
		scheduler.release(0, { moduleId: "first.mjs", digest: sha256(first) });
		const next = new Trace(true);
		scheduler.begin(next);
		expect(original.frontend?.report().peakResidentSourceCodeUnits).toBe(
			first.length + second.length,
		);
		expect(next.frontend?.report().peakResidentSourceCodeUnits).toBe(second.length);
	} finally {
		await scheduler.close();
		clean(root);
	}
});
