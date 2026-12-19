import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { captureRunManifest, writeResult } from "../manifest.ts";
import { compileCApplication, linkWithPack } from "./link.ts";
import { preparePack } from "./prepare.ts";
import type { RuntimePack } from "./prepare.ts";

/*
 * Measures the pack the way an application build meets it: `prepare.ts` as its own
 * process, cold against an empty store and warm against a filled one, then repeated
 * links of the two-function stand-in. The runtime archives come from the artifact
 * cache either way, so "cold" here is pack assembly, not a runtime build.
 */
const { values } = parseArgs({
	options: {
		cold: { type: "string", default: "5" },
		warm: { type: "string", default: "10" },
		links: { type: "string", default: "10" },
	},
});
const counts = {
	cold: Number(values.cold),
	warm: Number(values.warm),
	links: Number(values.links),
};
const prepareScript = path.join(import.meta.dirname, "prepare.ts");
const testApplication = path.join(import.meta.dirname, "test-app", "app.c");

interface PrepareSample {
	readonly wallMs: number;
	readonly hit: boolean;
	readonly phasesMs: Record<string, number>;
	readonly packJson: string;
}

function prepareProcess(store: string): PrepareSample {
	const started = performance.now();
	const result = spawnSync(
		process.execPath,
		[prepareScript, "--store", store, "--report"],
		{
			encoding: "utf8",
		},
	);
	const wallMs = performance.now() - started;
	if (result.status !== 0) throw new Error(`prepare.ts failed:\n${result.stderr}`);
	const report = JSON.parse(result.stderr.trim().split("\n").at(-1)!) as {
		hit: boolean;
		phasesMs: Record<string, number>;
	};
	return { wallMs, ...report, packJson: result.stdout.trim() };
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
try {
	// Builds the runtime archives into the artifact cache first if they are missing.
	preparePack({ store: path.join(scratch, "warmup") });

	const cold = Array.from({ length: counts.cold }, (_, index) => {
		const sample = prepareProcess(path.join(scratch, `cold-${index}`));
		if (sample.hit) throw new Error("a fresh store returned a hit");
		return sample;
	});
	const store = path.join(scratch, "cold-0");
	const warm = Array.from({ length: counts.warm }, () => {
		const sample = prepareProcess(store);
		if (!sample.hit) throw new Error("a filled store missed");
		return sample;
	});

	const packJson = cold[0]!.packJson;
	const pack = JSON.parse(readFileSync(packJson, "utf8")) as RuntimePack;
	const prepared = preparePack({ store });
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
