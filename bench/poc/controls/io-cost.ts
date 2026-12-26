/**
 * What an unchanged build can afford in file I/O: reading and hashing 12,180 64-byte
 * records as single files or packed 64 to a file, reading and hashing an executable of
 * the historical 134,055,688-byte size, and publishing a 4 KiB edit of it by a full
 * sequential write, a full copy plus patch, or a filesystem clone plus patch.
 * Every publication ends in an atomic rename. Digests are checked outside the timings.
 *
 *   nice -n 15 node bench/poc/controls/io-cost.ts [--rounds=11] [--warmups=2]
 *
 * Needs about 400 MB of scratch space under .cache/poc/controls/. The filesystem cache
 * stays warm across rounds, as in the first Linux run.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { captureRunManifest, writeResult } from "../manifest.ts";
import { integerFlag, median, runCommand, scratchRoot } from "./command.ts";

type IoMethod = "write" | "copy" | "clone" | "spawn";

const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

export function sampleIoPublication(
	method: IoMethod,
	files: { readonly live: string; readonly staged: string },
	expected: string,
	publish: () => void,
	measure: (row: string, work: () => void) => void,
) {
	const row = method === "spawn" ? "spawn baseline" : `publish by ${method}`;
	try {
		measure(row, publish);
	} catch (error) {
		fs.rmSync(files.staged, { force: true });
		return { row, error: String(error) };
	}
	// The spawn control measures process startup and has no output file.
	if (method !== "spawn" && digest(fs.readFileSync(files.live)) !== expected)
		throw new Error(`${method} published wrong bytes`);
	return undefined;
}

function main() {
	const rounds = integerFlag("rounds", 11);
	const warmups = integerFlag("warmups", 2);

	const imageBytes = 134_055_688;
	const recordCount = 12_180;
	const recordBytes = 64;
	const packedRecords = 64;
	const patchOffset = 64 * 1024 * 1024;
	const packedFiles = Math.ceil(recordCount / packedRecords);

	fs.mkdirSync(scratchRoot, { recursive: true });
	const directory = fs.mkdtempSync(path.join(scratchRoot, "io-cost-"));
	const file = (name: string) => path.join(directory, name);
	const source = file("base");
	const staged = file("stage");
	const live = file("live");

	// libuv implements COPYFILE_FICLONE_FORCE only through Linux's FICLONE ioctl and returns
	// ENOSYS on macOS, so APFS clones go through clonefile(2) in `cp -c`.
	function cloneFile(from: string, to: string) {
		if (process.platform !== "darwin") {
			fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE_FORCE);
			return;
		}
		const cloned = spawnSync("/bin/cp", ["-c", "--", from, to], { encoding: "utf8" });
		if (cloned.status !== 0) throw new Error(`cp -c failed: ${cloned.stderr}`);
	}
	const samples = new Map<string, Array<number>>();
	const failures: Array<{ readonly row: string; readonly error: string }> = [];

	function measure<T>(row: string, keep: boolean, work: () => T): T {
		const started = performance.now();
		const answer = work();
		const elapsed = performance.now() - started;
		if (keep) samples.set(row, [...(samples.get(row) ?? []), elapsed]);
		return answer;
	}

	function patchAndPublish(patch: Uint8Array) {
		const descriptor = fs.openSync(staged, "r+");
		try {
			if (
				fs.writeSync(descriptor, patch, 0, patch.length, patchOffset) !== patch.length
			) {
				throw new Error("short patch write");
			}
			// macOS fsync does not issue F_FULLFSYNC, so this flush is weaker than Linux fsync.
			fs.fsyncSync(descriptor);
		} finally {
			fs.closeSync(descriptor);
		}
		fs.renameSync(staged, live);
	}

	try {
		const records = Buffer.alloc(recordCount * recordBytes, 82);
		const patch = Buffer.alloc(4096, 73);
		const base = Buffer.alloc(imageBytes, 35);
		fs.writeFileSync(source, base, { flush: true });
		const original = digest(base);
		patch.copy(base, patchOffset);
		const expected = digest(base);
		for (let index = 0; index < recordCount; index++) {
			fs.writeFileSync(
				file(String(index)),
				records.subarray(index * recordBytes, (index + 1) * recordBytes),
			);
		}
		for (let index = 0; index < recordCount; index += packedRecords) {
			fs.writeFileSync(
				file(`s${index}`),
				records.subarray(index * recordBytes, (index + packedRecords) * recordBytes),
			);
		}
		const readRecords = (step: number) => {
			const parts: Array<Buffer> = [];
			for (let index = 0; index < recordCount; index += step) {
				parts.push(fs.readFileSync(file(step === 1 ? String(index) : `s${index}`)));
			}
			return digest(Buffer.concat(parts));
		};
		const publish: Record<IoMethod, () => void> = {
			write: () => {
				fs.writeFileSync(staged, base, { flush: true });
				fs.renameSync(staged, live);
			},
			copy: () => {
				fs.copyFileSync(source, staged);
				patchAndPublish(patch);
			},
			clone: () => {
				cloneFile(source, staged);
				patchAndPublish(patch);
			},
			// The clone row includes one process launch on macOS; this row measures that launch alone.
			spawn: () => {
				const launched = spawnSync("/usr/bin/true");
				if (launched.status !== 0) throw new Error("spawn baseline failed");
			},
		};
		const methods: Array<IoMethod> =
			process.platform === "darwin"
				? ["write", "copy", "clone", "spawn"]
				: ["write", "copy", "clone"];
		const recordsDigest = digest(records);
		for (let round = -warmups; round < rounds; round++) {
			const keep = round >= 0;
			// Alternate access order and rotate publication order so no row always runs first.
			for (const step of round % 2 === 0 ? [64, 1] : [1, 64]) {
				const answer = measure(
					`read ${step === 1 ? recordCount : packedFiles} files`,
					keep,
					() => readRecords(step),
				);
				if (answer !== recordsDigest)
					throw new Error(`record digest mismatch at step ${step}`);
			}
			const whole = measure("read and hash image", keep, () =>
				digest(fs.readFileSync(source)),
			);
			if (whole !== original) throw new Error("image digest mismatch");
			const shift = ((round % methods.length) + methods.length) % methods.length;
			for (const method of [...methods.slice(shift), ...methods.slice(0, shift)]) {
				const failure = sampleIoPublication(
					method,
					{ live, staged },
					expected,
					publish[method],
					(row, work) => measure(row, keep, work),
				);
				if (keep && failure !== undefined) failures.push(failure);
			}
		}
		if (digest(fs.readFileSync(source)) !== original)
			throw new Error("base image changed");
	} finally {
		const usage = runCommand("df", ["/bin/df", "-k", directory]).stdout.trim();
		fs.rmSync(directory, { recursive: true, force: true });
		process.stdout.write(`${usage}\n`);
	}

	const rows = [...samples].map(([row, values]) => {
		const sorted = [...values].sort((left, right) => left - right);
		return {
			row,
			samples: values,
			min: sorted[0],
			median: median(values),
			max: sorted.at(-1),
		};
	});
	const reference = {
		host: "Linux x86-64, Node 24.24.0, warm cache, 2 warmups and 11 rounds",
		medianMs: {
			[`read ${recordCount} files`]: 41.45,
			[`read ${packedFiles} files`]: 2.65,
			"read and hash image": 132.8,
			"publish by write": 59.09,
			"publish by copy": 66.69,
		},
		rangeMs: {
			[`read ${recordCount} files`]: [33.92, 65.74],
			[`read ${packedFiles} files`]: [1.25, 7.54],
			"read and hash image": [123.14, 172.46],
			"publish by write": [57.75, 68.97],
			"publish by copy": [57.01, 154.89],
		},
		clone: "forced reflink rejected by the filesystem",
	};
	const filesystem = runCommand("mount", ["/sbin/mount"])
		.stdout.split("\n")
		.find(
			(line) => line.startsWith("/dev/") && line.includes(" on /System/Volumes/Data "),
		);
	const manifest = captureRunManifest("controls-io-cost", {
		rounds,
		warmups,
		imageBytes,
		recordCount,
		recordBytes,
		packedRecords,
		...(filesystem === undefined ? {} : { filesystem }),
	});
	writeResult(manifest, { rows, failures, reference });
	for (const { row, min, median: middle, max } of rows) {
		process.stdout.write(
			`${row}: min / median / max ${[min, middle, max].map((value) => value?.toFixed(2)).join(" / ")} ms\n`,
		);
	}
	for (const failure of failures)
		process.stdout.write(`failed ${failure.row}: ${failure.error}\n`);
}

if (import.meta.main) main();
