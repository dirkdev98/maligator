import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { analyzeModule as analyzeControlModule } from "../../src/compiler/source.ts";
import { BuildSession, build as buildImage } from "../../src/driver/build.ts";
import type { BuildOptions } from "../../src/driver/build.ts";
import { SourceProfile } from "../../src/driver/frontend-trace.ts";
import type { FrontendTrace } from "../../src/driver/frontend-trace.ts";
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
const INNER = " type Message = string; ";
const OUTER = ` namespace Inner {${INNER}} `;
const MODULE = `namespace Outer {${OUTER}}\nconsole.log("hello");\n`;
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

	test("merges the discovery and helper grammar work for one source", () => {
		const source = path.join(root, "main.ts");
		const discovery = report.discovery.find((stats) => stats.source === source)!;
		const compile = report.jobs.find(({ stats }) => stats.source === source)!;
		const bytes = Buffer.byteLength(MAIN);
		expect(discovery.grammar.map(({ goal, bytes }) => [goal, bytes])).toEqual([
			["type-erasure", bytes],
			["commonjs", bytes],
			["module", bytes],
		]);
		const transformedBytes = 317;
		expect(
			compile.stats.grammar.map(({ cause, goal, bytes }) => [cause, goal, bytes]),
		).toEqual([
			["parse", "module", bytes],
			["embed-reparse", "module", transformedBytes],
		]);
		expect(report.sources[source]).toEqual({
			entries: 5,
			bytes: 4 * bytes + transformedBytes,
			rescannedBytes: 3 * bytes + transformedBytes,
		});
	});

	test("counts separate CommonJS discovery and JSON grammar entries", () => {
		const commonjs = report.discovery.find(
			({ source }) => path.basename(source) === "dep.cts",
		);
		expect(commonjs?.grammar.map(({ goal, bytes }) => [goal, bytes])).toEqual([
			["type-erasure", Buffer.byteLength(DEP)],
			["commonjs-discovery", Buffer.byteLength(DEP)],
		]);
		expect(report.grammarEntries.json).toEqual({
			entries: 1,
			bytes: 12,
			rescannedBytes: 0,
		});
	});

	test("counts each nested namespace body offered to type erasure", () => {
		const worker = report.jobs.find(
			({ stats }) => path.basename(stats.source) === "worker.mts",
		)!;
		expect(
			worker.stats.grammar
				.filter(({ goal }) => goal === "type-erasure")
				.map(({ bytes }) => bytes),
		).toEqual([
			Buffer.byteLength(MODULE),
			Buffer.byteLength(OUTER),
			Buffer.byteLength(INNER),
			Buffer.byteLength(INNER),
		]);
		const total =
			Buffer.byteLength(MODULE) + Buffer.byteLength(OUTER) + 2 * Buffer.byteLength(INNER);
		expect(worker.stats.erasureRecognition).toMatchObject({
			entries: 4,
			inputBytes: total,
		});
		expect(worker.stats.erasureRendering).toMatchObject({
			entries: 4,
			inputBytes: total,
			outputBytes: total,
		});
	});

	test("keeps discovery erasure apart from helper jobs", () => {
		const { discovery, inline, helper } = report.erasure;
		expect(discovery.recognition.inputBytes).toBe(
			Buffer.byteLength(MAIN) + Buffer.byteLength(DEP) + Buffer.byteLength(CONFIG),
		);
		expect(
			[discovery, inline, helper].map(({ recognition }) => recognition.entries),
		).toEqual([3, 0, 5]);
		expect({
			discovery: inlineReport.erasure.discovery.recognition.entries,
			inline: inlineReport.erasure.inline.recognition.entries,
			helper: inlineReport.erasure.helper.recognition.entries,
		}).toEqual({ discovery: 3, inline: 5, helper: 0 });
	});

	test("counts ESTree visits for an embedded declaration", () => {
		const compile = report.jobs.find(({ module }) => module === "main.ts");
		expect(compile?.stats.syntaxWalks["parent-aware-inspection"]).toEqual({
			walks: 1,
			nodes: 33,
		});
	});

	test("reports builder, finish and verifier time separately from the other analysis stages", () => {
		const stages = report.analyzeStageMs.helper;
		expect(Object.keys(stages).sort()).toEqual(
			["parse", "identify", "ssa", "finish", "verify", "optimize", "summarize"].sort(),
		);
		for (const stage of ["ssa", "finish", "verify"])
			expect(stages[stage]).toBeGreaterThan(0);
		expect(report.analyzeStageMs.inline).toEqual({});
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
			"embed-screen": { entries: 1, offeredBytes: bytes },
			"locked-writes-screen": { entries: 1, offeredBytes: bytes },
			"line-starts": { entries: 1, offeredBytes: bytes },
			"dynamic-import-screen": { entries: 1, offeredBytes: bytes },
			"worker-screen": { entries: 4, offeredBytes: 4 * bytes },
			"loader-name-screen": { entries: 3, offeredBytes: 3 * bytes },
			"template-screen": { entries: 1, offeredBytes: bytes },
			"import-meta-screen": { entries: 1, offeredBytes: bytes },
			"top-level-await-screen": { entries: 1, offeredBytes: bytes },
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

function deferredLowering(analyze: typeof analyzeModule): SourceProfile {
	const file = "read.mjs";
	const text = "export function read() { var letter = 'café'; return letter; }";
	const original = analyze(file, "entry", text, { digest: sha256 });
	const profile = new SourceProfile(file);
	const resident = analyze(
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

describe("a reused control declaration lowered for emission", () => {
	let profile: SourceProfile;
	beforeAll(() => {
		profile = deferredLowering(analyzeControlModule);
	});

	test("counts the lowering walk and its visited nodes", () => {
		expect(profile.data.syntaxWalks).toEqual({
			"syntax-analysis": { walks: 1, nodes: 6 },
		});
	});

	test("counts both hoisting searches during deferred lowering", () => {
		const bytes = Buffer.byteLength("var letter = 'café'; return letter;");
		expect(profile.data.screens["function-hoisting-screen"]).toEqual({
			entries: 2,
			offeredBytes: 2 * bytes,
		});
	});
});

test("reports deferred lowering separately from initial analysis", () => {
	const { analyzeStageMs, deferredLoweringStageMs } =
		deferredLowering(analyzeModule).data;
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
			rescannedBytes: Buffer.byteLength(text),
		});
		expect(trace.recordsWork).toBeUndefined();
	} finally {
		clean(root);
	}
});

test("counts the overlapping slices searched for a receiver and arguments", () => {
	const inner = "function inner() { return this.value + arguments[0]; }";
	const outer = `function outer() { ${inner} return inner(1); }`;
	const profile = new SourceProfile("nested.js");
	analyzeControlModule(
		"nested.js",
		"entry",
		`${outer}\nouter();`,
		{ script: "sloppy" },
		profile,
	);
	const bytes = Buffer.byteLength(outer) + Buffer.byteLength(inner);
	expect(profile.data.screens["sloppy-receiver-screen"]).toEqual({
		entries: 2,
		offeredBytes: bytes,
	});
	expect(profile.data.screens["arguments-screen"]).toEqual({
		entries: 2,
		offeredBytes: bytes,
	});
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
