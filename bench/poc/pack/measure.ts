import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { maligatorCacheDirectory } from "../../../src/cache-root.ts";
import { preparePack } from "../../../src/runtime-pack/prepare.ts";
import { captureRunManifest, repositoryRoot, writeResult } from "../manifest.ts";
import { compileCApplication, linkWithPack } from "./link.ts";

/*
 * Measures the pack the way an application build meets it: `prepare.ts` as its own
 * process, cold against an empty store and warm against a filled one, then repeated
 * links of the two-function stand-in. The runtime archives come from the artifact
 * cache in both, so "cold" there is pack assembly. `--runtime <n>` measures the whole
 * preparation instead: the runtime compiled into an empty Maligator cache with eight
 * shared jobs, then a rerun that may write no object. The pinned toolchain and Cargo's
 * registry stay, since downloading them isn't preparation.
 */
const { values } = parseArgs({
	options: {
		cold: { type: "string", default: "5" },
		warm: { type: "string", default: "10" },
		links: { type: "string", default: "10" },
		runtime: { type: "string", default: "0" },
	},
});
const counts = {
	cold: Number(values.cold),
	warm: Number(values.warm),
	links: Number(values.links),
	runtime: Number(values.runtime),
};
const RUNTIME_JOBS = 8;
const prepareScript = path.join(repositoryRoot, "src/runtime-pack/prepare.ts");
const testApplication = path.join(import.meta.dirname, "test-app", "app.c");

interface PrepareSample {
	readonly wallMs: number;
	readonly hit: boolean;
	readonly phasesMs: Record<string, number>;
	readonly packJson: string;
}

function prepareProcess(
	arguments_: ReadonlyArray<string>,
	environment: NodeJS.ProcessEnv = {},
): PrepareSample {
	const started = performance.now();
	const result = spawnSync(process.execPath, [prepareScript, ...arguments_, "--report"], {
		encoding: "utf8",
		env: { ...process.env, ...environment },
	});
	const wallMs = performance.now() - started;
	if (result.status !== 0) throw new Error(`prepare.ts failed:\n${result.stderr}`);
	const report = JSON.parse(result.stderr.trim().split("\n").at(-1)!) as {
		hit: boolean;
		phasesMs: Record<string, number>;
	};
	return { wallMs, ...report, packJson: result.stdout.trim() };
}

/** Every object and archive below `directory`, with what changes when one is written again. */
function nativeOutputs(directory: string): Map<string, string> {
	const outputs = new Map<string, string>();
	for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile() || !/\.(?:o|a|rlib)$/.test(entry.name)) continue;
		const file = path.join(entry.parentPath, entry.name);
		const { ino, mtimeMs, size } = statSync(file);
		outputs.set(path.relative(directory, file), `${ino} ${mtimeMs} ${size}`);
	}
	return outputs;
}

function prepareRuntime(cache: string) {
	const kept = maligatorCacheDirectory();
	const empty = path.join(cache, path.basename(kept));
	mkdirSync(empty, { recursive: true });
	for (const name of ["zig", "toolchains", "cargo"]) {
		if (existsSync(path.join(kept, name)))
			symlinkSync(path.join(kept, name), path.join(empty, name));
	}
	const environment = {
		MALIGATOR_CACHE_DIR: cache,
		MAL_BUILD_JOBS: String(RUNTIME_JOBS),
	};
	const cold = prepareProcess([], environment);
	if (cold.hit) throw new Error("an empty cache returned a hit");
	const written = nativeOutputs(cache);
	if (written.size === 0) throw new Error("the cold preparation left no native object");
	const rerun = prepareProcess([], environment);
	const after = nativeOutputs(cache);
	const rebuilt = [...after]
		.filter(([file, state]) => written.get(file) !== state)
		.map(([file]) => file);
	if (!rerun.hit || rerun.packJson !== cold.packJson)
		throw new Error("the unchanged rerun prepared another pack");
	return {
		coldMs: cold.wallMs,
		coldPhasesMs: cold.phasesMs,
		rerunMs: rerun.wallMs,
		nativeOutputs: written.size,
		rebuiltOnRerun: rebuilt,
	};
}

function median(samples: ReadonlyArray<number>): number {
	const sorted = [...samples].sort((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1
		? sorted[middle]!
		: (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function summary(samples: ReadonlyArray<number>) {
	return {
		medianMs: median(samples),
		minMs: Math.min(...samples),
		maxMs: Math.max(...samples),
		samplesMs: samples,
	};
}

function packFiles(directory: string): Array<{ file: string; bytes: number }> {
	return readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => {
			const file = path.join(entry.parentPath, entry.name);
			return { file: path.relative(directory, file), bytes: statSync(file).size };
		})
		.sort((left, right) => right.bytes - left.bytes);
}

const manifest = captureRunManifest("pack", { counts });
const scratch = mkdtempSync(path.join(os.tmpdir(), "mal-poc-pack-measure-"));
if (counts.runtime > 0) {
	try {
		const runs = Array.from({ length: counts.runtime }, (_, index) => {
			const cache = path.join(scratch, `cache-${index}`);
			const run = prepareRuntime(cache);
			rmSync(cache, { recursive: true, force: true });
			console.log(
				`runtime pack ${index + 1}/${counts.runtime}: cold ${Math.round(run.coldMs)} ms, rerun ${Math.round(run.rerunMs)} ms, ${run.rebuiltOnRerun.length} of ${run.nativeOutputs} objects rebuilt`,
			);
			return run;
		});
		writeResult(manifest, {
			jobs: RUNTIME_JOBS,
			cold: summary(runs.map(({ coldMs }) => coldMs)),
			rerun: summary(runs.map(({ rerunMs }) => rerunMs)),
			objectsRebuiltOnRerun: runs.reduce(
				(total, { rebuiltOnRerun }) => total + rebuiltOnRerun.length,
				0,
			),
			runs,
		});
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	process.exit(0);
}
try {
	// Builds the runtime archives into the artifact cache first if they are missing.
	preparePack({ store: path.join(scratch, "warmup") });

	const cold = Array.from({ length: counts.cold }, (_, index) => {
		const sample = prepareProcess(["--store", path.join(scratch, `cold-${index}`)]);
		if (sample.hit) throw new Error("a fresh store returned a hit");
		return sample;
	});
	const store = path.join(scratch, "cold-0");
	const warm = Array.from({ length: counts.warm }, () => {
		const sample = prepareProcess(["--store", store]);
		if (!sample.hit) throw new Error("a filled store missed");
		return sample;
	});

	const packJson = cold[0]!.packJson;
	const prepared = preparePack({ store });
	const { pack } = prepared;
	const files = packFiles(path.dirname(packJson));

	const object = path.join(scratch, "app.o");
	compileCApplication(prepared, testApplication, object);
	const executable = path.join(scratch, "app");
	const links = Array.from({ length: counts.links }, () =>
		linkWithPack(pack, [object], executable),
	);
	const diagnostics = [...new Set(links.map((link) => link.stderr))];
	const output = execFileSync(executable, ["7"], { encoding: "utf8" });
	if (output !== "8 14\n")
		throw new Error(`linked app printed ${JSON.stringify(output)}`);

	writeResult(manifest, {
		pack: {
			identity: pack.identity,
			minimumOs: pack.minimumOs,
			sdk: pack.sdk.version,
			totalBytes: files.reduce((total, { bytes }) => total + bytes, 0),
			files,
		},
		prepare: {
			cold: {
				...summary(cold.map(({ wallMs }) => wallMs)),
				phasesMs: cold.map(({ phasesMs }) => phasesMs),
			},
			warm: {
				...summary(warm.map(({ wallMs }) => wallMs)),
				phasesMs: warm.map(({ phasesMs }) => phasesMs),
			},
		},
		link: {
			command: links[0]!.command.map((argument) =>
				argument.replaceAll(store, "<store>").replaceAll(scratch, "<work>"),
			),
			...summary(links.map(({ durationMs }) => durationMs)),
			diagnostics,
			executableBytes: statSync(executable).size,
			output,
		},
	});
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
