import { spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { decodeBranch26, isBl } from "../../../src/compiler/arm64/assembler.ts";
import {
	findSection,
	readMachO,
	relocationsOf,
	sectionContent,
	symbolAddress,
	wordAt,
} from "../../../src/compiler/macho.ts";
import { launchLogIsToolFree } from "../../../src/driver/tools.ts";
import { segmentPayload, sha256, Store } from "../../../src/store/store.ts";
import { buildRecord } from "../build-record.ts";
import type { BuildRecord } from "../build-record.ts";
import {
	captureRunManifest,
	pairedSummary,
	repositoryRoot,
	writeResult,
} from "../manifest.ts";
import type { TraceDocument } from "../scaling/harness.ts";

/**
 * PoC section 2, first deliverable: two workers emit two functions that run in one
 * executable; a fresh process reuses the result; edits change the output, move the
 * untouched function and repair the call to it. Every build is a fresh
 * CLI process against the same store, checked against Node on the same inputs.
 *
 *   node bench/poc/two-function/run.ts [--pack <pack.json>] [--repeats N] [--pairs N]
 *
 * Without --pack the runtime pack is prepared first and that time is reported apart
 * from every application build. --pairs alternates cold builds with two workers and
 * with in-process compilation, each in a fresh store.
 */

const { values } = parseArgs({
	options: {
		pack: { type: "string" },
		repeats: { type: "string", default: "1" },
		pairs: { type: "string", default: "0" },
		"max-growth": { type: "string", default: "64" },
		keep: { type: "boolean", default: false },
	},
});
const repeats = Number(values.repeats);
if (!Number.isSafeInteger(repeats) || repeats < 1)
	throw new Error("--repeats must be a positive safe integer");
const pairs = Number(values.pairs);
const maxGrowth = Number(values["max-growth"]);
const cli = path.join(repositoryRoot, "src/driver/cli.ts");
const fixture = path.join(repositoryRoot, "bench/poc/fixtures/two-function");
const INPUTS: ReadonlyArray<ReadonlyArray<string>> = [
	["7"],
	["0"],
	["-1"],
	["-0"],
	["1.5"],
	["2147483647"],
	["-2147483648"],
	["1e308"],
	["abc"],
	[],
];

const checks: Array<{ name: string; ok: boolean; detail?: unknown }> = [];
function check(name: string, ok: boolean, detail?: unknown): boolean {
	checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
	process.stdout.write(
		`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : ` ${JSON.stringify(detail)}`}\n`,
	);
	return ok;
}

function preparePack(): { packJson: string; preparation: unknown } {
	if (values.pack)
		return { packJson: path.resolve(values.pack), preparation: { provided: true } };
	const started = performance.now();
	const result = spawnSync(
		process.execPath,
		[path.join(repositoryRoot, "src/runtime-pack/prepare.ts"), "--report"],
		{ encoding: "utf8", maxBuffer: 64 * 1024 ** 2 },
	);
	const wallMs = performance.now() - started;
	if (result.status !== 0) throw new Error(`pack preparation failed:\n${result.stderr}`);
	const report = result.stderr.trim().split("\n").at(-1) ?? "{}";
	return {
		packJson: result.stdout.trim().split("\n").at(-1)!,
		preparation: { wallMs, report: JSON.parse(report) as unknown },
	};
}

interface TraceFile {
	/** The build's record, reduced from the whole document when it was read. */
	readonly record: BuildRecord;
	readonly ok: boolean;
	readonly mode: string;
	readonly product: { path: string; digest: string; size: number };
	readonly timings: Record<string, number>;
	readonly stages: ReadonlyArray<{ name: string; startMs: number; endMs: number }>;
	readonly counters: Record<string, number>;
	readonly launches: ReadonlyArray<{
		purpose: string;
		argv: ReadonlyArray<string>;
		durationMs: number;
	}>;
	readonly workerThreads: ReadonlyArray<{
		threadId: number;
		startMs: number;
		readyMs?: number;
	}>;
	readonly jobs: ReadonlyArray<Record<string, unknown>>;
	readonly families: ReadonlyArray<{
		id: string;
		symbol: string;
		action: string;
		worker?: number;
		object: string;
		segment: string;
		offset: number;
		objectSize: number;
		text: string;
		textSize: number;
	}>;
	readonly details: Record<string, unknown>;
}

interface Workspace {
	readonly root: string;
	readonly source: string;
	readonly store: string;
	readonly output: string;
	readonly packJson: string;
}

function buildOnce(
	workspace: Workspace,
	label: string,
	workers = 2,
): { wallMs: number; trace: TraceFile } {
	const traceFile = path.join(workspace.root, "traces", `${label}.json`);
	const started = performance.now();
	const result = spawnSync(
		process.execPath,
		[
			cli,
			"build",
			path.join(workspace.source, "main.js"),
			"-o",
			workspace.output,
			"--pack",
			workspace.packJson,
			"--store",
			workspace.store,
			"--workers",
			String(workers),
			"--trace",
			traceFile,
		],
		{ encoding: "utf8" },
	);
	const wallMs = performance.now() - started;
	if (result.status !== 0)
		throw new Error(`${label}: build failed (${result.status}):\n${result.stderr}`);
	// This experiment reads its families as native ones, a narrower type than the record's.
	const text = readFileSync(traceFile, "utf8");
	const record = buildRecord(JSON.parse(text) as TraceDocument, { label, wallMs });
	return {
		wallMs,
		trace: { ...(JSON.parse(text) as Omit<TraceFile, "record">), record },
	};
}

function oracle(
	source: string,
): Array<{ args: ReadonlyArray<string>; stdout: string; status: number | null }> {
	return INPUTS.map((args) => {
		const result = spawnSync(process.execPath, [path.join(source, "main.js"), ...args], {
			encoding: "utf8",
		});
		return { args, stdout: result.stdout, status: result.status };
	});
}

function matchesOracle(executable: string, expected: ReturnType<typeof oracle>) {
	const mismatches = expected.flatMap(({ args, stdout, status }) => {
		const result = spawnSync(executable, [...args], { encoding: "utf8" });
		return result.stdout === stdout && result.status === status
			? []
			: [
					{
						args,
						expected: stdout,
						actual: result.stdout,
						status: result.status,
						stderr: result.stderr,
					},
				];
	});
	return { ok: mismatches.length === 0, inputs: expected.length, mismatches };
}

function codesignValid(executable: string): boolean {
	return spawnSync("/usr/bin/codesign", ["-v", executable]).status === 0;
}

/** Where each compiled family sits in the executable and what main's calls resolve to. */
function layout(workspace: Workspace, trace: TraceFile) {
	const image = readMachO(readFileSync(workspace.output));
	const store = new Store(workspace.store);
	const addressOf = (symbol: string) => {
		const address = symbolAddress(image, symbol);
		if (address === undefined)
			throw new Error(`${symbol} is missing from the executable`);
		return address;
	};
	const objectOf = (family: TraceFile["families"][number]) => {
		const segment = store.readSegment(family.segment);
		const object =
			segment &&
			segmentPayload(segment, {
				offset: family.offset,
				length: family.objectSize,
				digest: family.object,
			});
		if (!object) throw new Error(`object of ${family.id} is missing from the store`);
		return object;
	};
	const families = Object.fromEntries(
		trace.families.map((family) => {
			const object = readMachO(objectOf(family));
			const text = sectionContent(object, findSection(object, "__TEXT", "__text"));
			return [
				family.id,
				{
					symbol: family.symbol,
					address: addressOf(family.symbol),
					textSize: family.textSize,
					object: family.object,
					unplacedTextSha256: sha256(text),
					traceText: family.text,
				},
			];
		}),
	);
	const main = trace.families.find((family) => family.id === "main.js#<module>")!;
	const mainObject = readMachO(objectOf(main));
	const mainAddress = families[main.id]!.address;
	const calls = relocationsOf(mainObject, findSection(mainObject, "__TEXT", "__text"))
		.filter((relocation) => relocation.symbol?.startsWith("_mal$"))
		.map((relocation) => {
			const pc = mainAddress + relocation.address;
			const word = wordAt(image, pc);
			const target = isBl(word) ? decodeBranch26(word, pc) : undefined;
			return {
				callee: relocation.symbol!,
				pc,
				word: `0x${word.toString(16).padStart(8, "0")}`,
				target,
				calleeAddress: addressOf(relocation.symbol!),
			};
		});
	const text = findSection(image, "__TEXT", "__text");
	return { textSection: { address: text.address, size: text.size }, families, calls };
}

/** Byte ranges that differ between two executables of equal size. */
function byteDiff(before: Uint8Array, after: Uint8Array) {
	if (before.length !== after.length) {
		return { sameSize: false, beforeSize: before.length, afterSize: after.length };
	}
	const ranges: Array<[number, number]> = [];
	for (let index = 0; index < before.length; index++) {
		if (before[index] === after[index]) continue;
		const last = ranges.at(-1);
		if (last && index - last[1] <= 16) last[1] = index + 1;
		else ranges.push([index, index + 1]);
	}
	const image = readMachO(after);
	const loadCommandsEnd =
		32 +
		new DataView(after.buffer, after.byteOffset, after.byteLength).getUint32(20, true);
	// Zerofill sections keep a file offset but own no file bytes.
	const zerofill = new Set([0x01, 0x0c, 0x12]);
	const owner = (offset: number) => {
		if (offset < loadCommandsEnd) return "load commands";
		const section = image.sections.find(
			(candidate) =>
				!zerofill.has(candidate.flags & 0xff) &&
				offset >= candidate.offset &&
				offset < candidate.offset + candidate.size,
		);
		if (section) return `${section.segment},${section.name}`;
		return (
			image.segments.find(
				(segment) =>
					offset >= segment.fileOffset && offset < segment.fileOffset + segment.fileSize,
			)?.name ?? "outside every segment"
		);
	};
	return {
		sameSize: true,
		changedBytes: ranges.reduce((sum, [start, end]) => sum + (end - start), 0),
		ranges: ranges.map(([start, end]) => ({ start, end, in: owner(start) })),
	};
}

function summarizeBuild(
	label: string,
	wallMs: number,
	trace: TraceFile,
	extra: Record<string, unknown> = {},
) {
	const tools = launchLogIsToolFree(trace.launches);
	check(`${label}: launch log holds only ld and xcrun`, tools.ok, tools.tools);
	return {
		label,
		wallMs,
		record: trace.record,
		mode: trace.mode,
		timings: trace.timings,
		stages: trace.stages.map((stage) => ({
			name: stage.name,
			ms: stage.endMs - stage.startMs,
		})),
		counters: trace.counters,
		launches: trace.launches,
		workerThreads: trace.workerThreads,
		jobs: trace.jobs,
		families: trace.families.map((family) => ({
			id: family.id,
			action: family.action,
			worker: family.worker,
			object: family.object,
			text: family.text,
			textSize: family.textSize,
		})),
		product: trace.product,
		details: trace.details,
		...extra,
	};
}

function writeLeft(workspace: Workspace, body: string, imports = ""): void {
	writeFileSync(
		path.join(workspace.source, "left.js"),
		`${imports}export function left(n) { return ${body} }\n`,
	);
}

function scenario(packJson: string, repeat: number) {
	const root = mkdtempSync(path.join(tmpdir(), "maligator-two-function-"));
	const workspace: Workspace = {
		root,
		source: path.join(root, "source"),
		store: path.join(root, "store"),
		output: path.join(root, "out", "app"),
		packJson,
	};
	mkdirSync(path.dirname(workspace.output), { recursive: true });
	cpSync(fixture, workspace.source, { recursive: true });
	const builds: Array<ReturnType<typeof summarizeBuild>> = [];
	const label = (name: string) => `#${repeat} ${name}`;
	try {
		const expectedCold = oracle(workspace.source);
		check(
			label("node oracle prints 8 14 for 7"),
			expectedCold[0]!.stdout === "8 14\n",
			expectedCold[0],
		);

		const cold = buildOnce(workspace, "cold");
		const coldBytes = readFileSync(workspace.output);
		const coldLayout = layout(workspace, cold.trace);
		const emittedBy = new Map(
			cold.trace.families.map((family) => [family.id, family.worker]),
		);
		check(
			label("cold: three families emitted"),
			cold.trace.counters.emissions === 3,
			cold.trace.counters,
		);
		check(
			label("cold: left and right emitted on different worker threads"),
			emittedBy.get("left.js#left") !== undefined &&
				emittedBy.get("right.js#right") !== undefined &&
				emittedBy.get("left.js#left") !== emittedBy.get("right.js#right") &&
				emittedBy.get("left.js#left") !== 0,
			Object.fromEntries(emittedBy),
		);
		const coldRun = matchesOracle(workspace.output, expectedCold);
		check(
			label("cold: executable matches Node on every input"),
			coldRun.ok,
			coldRun.mismatches,
		);
		check(label("cold: ad hoc signature verifies"), codesignValid(workspace.output));
		check(
			label("cold: main's calls target left and right"),
			coldLayout.calls.every((call) => call.target === call.calleeAddress),
			coldLayout.calls,
		);
		builds.push(
			summarizeBuild("cold", cold.wallMs, cold.trace, {
				layout: coldLayout,
				run: coldRun,
			}),
		);

		const unchanged = buildOnce(workspace, "unchanged");
		const zeroWork = [
			"bodyOpens",
			"parses",
			"lowerings",
			"emissions",
			"workerLaunches",
			"jobs",
			"linkJobs",
			"toolLaunches",
		];
		check(
			label("unchanged: zero body opens, parses, emissions, workers, links and tools"),
			unchanged.trace.mode === "unchanged" &&
				zeroWork.every((name) => unchanged.trace.counters[name] === 0),
			unchanged.trace.counters,
		);
		check(
			label("unchanged: executable bytes untouched"),
			Buffer.compare(readFileSync(workspace.output), coldBytes) === 0,
		);
		builds.push(summarizeBuild("unchanged", unchanged.wallMs, unchanged.trace));

		rmSync(workspace.output);
		const relinked = buildOnce(workspace, "missing-executable");
		check(
			label("missing executable: reassembled with zero emissions and one link"),
			relinked.trace.mode === "relinked" &&
				relinked.trace.counters.emissions === 0 &&
				relinked.trace.counters.parses === 0 &&
				relinked.trace.counters.workerLaunches === 0 &&
				relinked.trace.counters.linkJobs === 1,
			relinked.trace.counters,
		);
		check(
			label("missing executable: reassembled bytes equal the cold executable"),
			Buffer.compare(readFileSync(workspace.output), coldBytes) === 0,
		);
		const relinkedRun = matchesOracle(workspace.output, expectedCold);
		check(
			label("missing executable: matches Node"),
			relinkedRun.ok,
			relinkedRun.mismatches,
		);
		builds.push(summarizeBuild("missing-executable", relinked.wallMs, relinked.trace));

		writeLeft(workspace, "n + 3");
		const expectedEdit = oracle(workspace.source);
		check(
			label("node oracle prints 10 14 for 7 after the edit"),
			expectedEdit[0]!.stdout === "10 14\n",
		);
		const edit = buildOnce(workspace, "edit-n+3");
		const editLayout = layout(workspace, edit.trace);
		const editBytes = readFileSync(workspace.output);
		const actions = Object.fromEntries(
			edit.trace.families.map((family) => [family.id, family.action]),
		);
		check(
			label("edit n + 3: only left emitted, one parse, others reused"),
			edit.trace.counters.emissions === 1 &&
				edit.trace.counters.parses === 1 &&
				actions["left.js#left"] === "emitted" &&
				actions["right.js#right"] !== "emitted" &&
				actions["main.js#<module>"] !== "emitted",
			{ counters: edit.trace.counters, actions },
		);
		const editRun = matchesOracle(workspace.output, expectedEdit);
		check(label("edit n + 3: executable matches Node"), editRun.ok, editRun.mismatches);
		builds.push(
			summarizeBuild("edit-n+3", edit.wallMs, edit.trace, {
				layout: editLayout,
				run: editRun,
				executableDiffFromCold: byteDiff(coldBytes, editBytes),
			}),
		);

		// Link order follows evaluation order. Making right a dependency of left moves
		// right ahead of the growing body, so right and main cannot move in lockstep.
		const growth: Array<unknown> = [];
		const leftBefore = editLayout.families["left.js#left"]!;
		const rightBefore = editLayout.families["right.js#right"]!;
		const callBefore = editLayout.calls.find(
			(call) => call.callee === rightBefore.symbol,
		)!;
		let moved:
			| {
					terms: number;
					layout: ReturnType<typeof layout>;
			  }
			| undefined;
		for (let terms = 1; terms <= maxGrowth && !moved; terms++) {
			writeLeft(workspace, `n + 3${" + 0".repeat(terms)}`, 'import "./right.js";\n');
			const expected = oracle(workspace.source);
			const grown = buildOnce(workspace, `grow-${terms}`);
			const grownLayout = layout(workspace, grown.trace);
			const run = matchesOracle(workspace.output, expected);
			check(label(`grow +${terms}: executable matches Node`), run.ok, run.mismatches);
			check(
				label(`grow +${terms}: only left emitted`),
				grown.trace.counters.emissions === 1 &&
					grown.trace.families.every(
						(family) => (family.id === "left.js#left") === (family.action === "emitted"),
					),
				grown.trace.counters,
			);
			growth.push(
				summarizeBuild(`grow-${terms}`, grown.wallMs, grown.trace, {
					layout: grownLayout,
				}),
			);
			if (
				grownLayout.families["left.js#left"]!.textSize > leftBefore.textSize &&
				grownLayout.families["right.js#right"]!.address !== rightBefore.address
			) {
				moved = { terms, layout: grownLayout };
			}
		}
		let proof: unknown;
		if (check(label("growing left moves right"), moved !== undefined)) {
			const after = moved!.layout;
			const rightAfter = after.families["right.js#right"]!;
			const rightCold = coldLayout.families["right.js#right"]!;
			const callAfter = after.calls.find((call) => call.callee === rightCold.symbol)!;
			proof = {
				growthTerms: moved!.terms,
				right: {
					object: { cold: rightCold.object, moved: rightAfter.object },
					unplacedTextSha256: {
						cold: rightCold.unplacedTextSha256,
						moved: rightAfter.unplacedTextSha256,
					},
					address: { before: rightBefore.address, after: rightAfter.address },
				},
				left: {
					textSize: {
						before: leftBefore.textSize,
						after: after.families["left.js#left"]!.textSize,
					},
				},
				mainObject: {
					cold: coldLayout.families["main.js#<module>"]!.object,
					moved: after.families["main.js#<module>"]!.object,
				},
				callToRight: { before: callBefore, after: callAfter },
			};
			check(
				label("moved right: unplaced object and text bytes identical to the cold build"),
				rightAfter.object === rightCold.object &&
					rightAfter.unplacedTextSha256 === rightCold.unplacedTextSha256 &&
					rightAfter.unplacedTextSha256 === rightAfter.traceText,
				proof,
			);
			check(
				label("moved right: its displacement from main's call site changed"),
				rightAfter.address - callAfter.pc !== rightBefore.address - callBefore.pc,
			);
			check(
				label("moved right: main's BL decodes to right's new address"),
				callAfter.target === rightAfter.address &&
					callBefore.target === rightBefore.address &&
					callAfter.word !== callBefore.word,
				{ callBefore, callAfter },
			);
			check(
				label(
					"moved right: main's unplaced object is unchanged (the linker repaired the call)",
				),
				after.families["main.js#<module>"]!.object ===
					coldLayout.families["main.js#<module>"]!.object,
			);
		}

		// An independent clean build of the final source in its own store must match.
		const clean: Workspace = {
			...workspace,
			store: path.join(root, "clean-store"),
			output: path.join(root, "clean", "app"),
		};
		mkdirSync(path.dirname(clean.output), { recursive: true });
		const cleanBuild = buildOnce(clean, "independent-clean");
		check(
			label("independent clean build is byte-identical to the incremental product"),
			Buffer.compare(readFileSync(clean.output), readFileSync(workspace.output)) === 0,
		);
		builds.push(summarizeBuild("independent-clean", cleanBuild.wallMs, cleanBuild.trace));

		const restart = buildOnce(workspace, "unchanged-after-edits");
		check(
			label("unchanged after edits: zero work"),
			restart.trace.mode === "unchanged" &&
				zeroWork.every((name) => restart.trace.counters[name] === 0),
			restart.trace.counters,
		);
		builds.push(summarizeBuild("unchanged-after-edits", restart.wallMs, restart.trace));
		check(label("final executable signature verifies"), codesignValid(workspace.output));
		return { root: values.keep ? root : undefined, builds, growth, proof };
	} finally {
		if (!values.keep) rmSync(root, { recursive: true, force: true });
	}
}

function coldPairs(packJson: string) {
	const timings = { workers: [] as Array<number>, inProcess: [] as Array<number> };
	const records = { workers: [] as Array<number>, inProcess: [] as Array<number> };
	const raw: Array<unknown> = [];
	const root = mkdtempSync(path.join(tmpdir(), "maligator-two-function-pairs-"));
	try {
		for (let pair = 0; pair < pairs; pair++) {
			// Alternate which arm runs first so drift does not favour one arm.
			const order = pair % 2 === 0 ? [2, 0] : [0, 2];
			for (const workers of order) {
				const directory = path.join(root, `${pair}-${workers}`);
				const workspace: Workspace = {
					root: directory,
					source: path.join(directory, "source"),
					store: path.join(directory, "store"),
					output: path.join(directory, "out", "app"),
					packJson,
				};
				mkdirSync(path.dirname(workspace.output), { recursive: true });
				cpSync(fixture, workspace.source, { recursive: true });
				const { wallMs, trace } = buildOnce(workspace, "cold", workers);
				const arm = workers === 0 ? "inProcess" : "workers";
				timings[arm].push(wallMs);
				records[arm].push(trace.timings.throughRecordsMs!);
				raw.push({
					pair,
					workers,
					wallMs,
					timings: trace.timings,
					counters: trace.counters,
				});
				rmSync(directory, { recursive: true, force: true });
			}
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	return {
		raw,
		wall: pairedSummary(timings.inProcess, timings.workers),
		throughRecords: pairedSummary(records.inProcess, records.workers),
	};
}

const { packJson, preparation } = preparePack();
const manifest = captureRunManifest(
	"two-function",
	{ packPreparation: preparation, inputs: INPUTS, repeats, pairs },
	{ pack: packJson },
);
const scenarios = Array.from({ length: repeats }, (_, repeat) =>
	scenario(packJson, repeat),
);
const pairResults = pairs > 0 ? coldPairs(packJson) : undefined;
const failed = checks.filter((entry) => !entry.ok);
writeResult(manifest, {
	ok: failed.length === 0,
	checks,
	scenarios,
	...(pairResults ? { coldPairsWorkersMinusInProcess: pairResults } : {}),
});
if (failed.length > 0) {
	process.stdout.write(`${failed.length} check(s) failed; first: ${failed[0]!.name}\n`);
	process.exitCode = 1;
}
