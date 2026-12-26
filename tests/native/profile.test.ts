import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN } from "../../src/test-harness.ts";

const directory = mkdtempSync(path.join(os.tmpdir(), "mal-profile-"));
const captureIdentity = "b".repeat(64);
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function readCapture(file: string) {
	const bytes = readFileSync(file);
	expect(bytes.subarray(0, 8).toString()).toBe("MALPROF7");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	expect(view.getUint32(8, true)).toBe(7);
	const recordCount = view.getUint32(12, true);
	const frameCount = view.getUint32(16, true);
	expect(bytes.byteLength).toBe(84 + recordCount * 40 + frameCount * 8);
	const records = Array.from({ length: recordCount }, (_, index) => {
		const offset = 84 + index * 40;
		const retainedFrames = view.getUint32(offset + 36, true);
		expect(view.getUint32(offset + 32, true) + retainedFrames).toBeLessThanOrEqual(
			frameCount,
		);
		return {
			kind: view.getUint8(offset),
			omittedFrames: view.getUint32(offset + 4, true) & 0x3fffffff,
			timestamp: view.getBigUint64(offset + 8, true),
			value: view.getBigUint64(offset + 16, true),
			retainedFrames,
		};
	});
	return { view, records, frameCount, workerCpuFlag: view.getUint32(80, true) };
}

describe("production profile recorder", () => {
	let binary: string;
	let deepStackBinary: string;
	let longRunningBinary: string;
	let phaseBinary: string;
	let backgroundWorkersBinary: string;
	let dnsWorkersBinary: string;
	let sqliteWorkersBinary: string;

	beforeAll(() => {
		binary = buildNativeBinary({
			fixture: "tests/local/profile.js",
			name: "profile-recorder",
			compiled: true,
			profileEnabled: true,
			outDir: directory,
		});
		deepStackBinary = buildNativeBinary({
			fixture: "tests/local/profile-deep-stack.js",
			name: "profile-deep-stack",
			compiled: true,
			profileEnabled: true,
			outDir: directory,
		});
		longRunningBinary = buildNativeBinary({
			fixture: "tests/local/profile-long-running.js",
			name: "profile-long-running",
			compiled: true,
			profileEnabled: true,
			mainFile: HOST_MAIN,
			outDir: directory,
		});
		phaseBinary = buildNativeBinary({
			fixture: "tests/local/profile-phases.js",
			name: "profile-phases",
			compiled: true,
			profileEnabled: true,
			outDir: directory,
		});
		backgroundWorkersBinary = buildNativeBinary({
			fixture: "tests/local/profile-background-workers.mjs",
			name: "profile-background-workers",
			compiled: true,
			profileEnabled: true,
			mainFile: HOST_MAIN,
			outDir: directory,
		});
		dnsWorkersBinary = buildNativeBinary({
			fixture: "tests/local/profile-dns-workers.mjs",
			name: "profile-dns-workers",
			compiled: true,
			profileEnabled: true,
			mainFile: HOST_MAIN,
			outDir: directory,
		});
		sqliteWorkersBinary = buildNativeBinary({
			fixture: "tests/local/profile-sqlite-workers.mjs",
			name: "profile-sqlite-workers",
			compiled: true,
			profileEnabled: true,
			mainFile: HOST_MAIN,
			outDir: directory,
		});
	}, 600_000);

	it("captures bounded logical CPU stacks in the versioned raw format", () => {
		const capture = path.join(directory, "capture.bin");
		const result = spawnSync(binary, [], {
			env: {
				...process.env,
				MAL_PROFILE_CAPTURE: capture,
				MAL_PROFILE_IDENTITY: captureIdentity,
			},
			encoding: "utf-8",
		});
		expect(result.status).toBe(0);
		expect(existsSync(capture)).toBe(true);
		const { view, records, frameCount, workerCpuFlag } = readCapture(capture);
		expect(frameCount).toBeGreaterThan(0);
		expect(view.getBigUint64(40, true)).toBe(524_288n);
		expect(Buffer.from(view.buffer, view.byteOffset + 48, 32).toString("hex")).toBe(
			captureIdentity,
		);
		expect(workerCpuFlag).toBe(0);
		expect(records.some((record) => record.kind === 1)).toBe(true);
	});

	it("accounts for every omitted frame in a deep logical stack", () => {
		const depth = 320;
		const capture = path.join(directory, "deep-stack.bin");
		const result = spawnSync(deepStackBinary, [String(depth)], {
			env: {
				...process.env,
				MAL_PROFILE_CAPTURE: capture,
				MAL_PROFILE_IDENTITY: captureIdentity,
				MAL_PROFILE_INTERVAL_US: "1000",
			},
			encoding: "utf-8",
		});
		expect(result.status, result.stderr).toBe(0);
		const { records } = readCapture(capture);
		const deepSamples = records.filter(
			(record) => record.kind === 1 && record.omittedFrames > 0,
		);
		expect(deepSamples.length).toBeGreaterThan(0);
		const deepest = Math.max(
			...deepSamples.map((sample) => sample.retainedFrames + sample.omittedFrames),
		);
		// The loop samples inside descend(0), with every recursive caller and the module entry live.
		expect(deepest).toBe(depth + 2);
	});

	it("marks background CPU workers in the capture metadata", () => {
		const capture = path.join(directory, "background-workers.bin");
		const result = spawnSync(backgroundWorkersBinary, [], {
			env: {
				...process.env,
				MAL_PROFILE_CAPTURE: capture,
				MAL_PROFILE_IDENTITY: captureIdentity,
				MAL_PROFILE_INTERVAL_US: "1000",
			},
			encoding: "utf8",
		});
		expect(result).toMatchObject({ status: 0, stdout: "done\n", stderr: "" });
		expect(readCapture(capture).workerCpuFlag).toBe(1);
	});

	it("marks DNS worker captures even when resolution is brief", () => {
		const capture = path.join(directory, "dns-workers.bin");
		const result = spawnSync(dnsWorkersBinary, [], {
			env: {
				...process.env,
				MAL_PROFILE_CAPTURE: capture,
				MAL_PROFILE_IDENTITY: captureIdentity,
			},
			encoding: "utf8",
		});
		expect(result).toMatchObject({ status: 0, stdout: "done\n", stderr: "" });
		expect(readCapture(capture).workerCpuFlag).toBe(1);
	});

	it("marks SQLite sorting captures as possibly containing worker CPU", () => {
		const capture = path.join(directory, "sqlite-workers.bin");
		const result = spawnSync(sqliteWorkersBinary, [], {
			env: {
				...process.env,
				MAL_PROFILE_CAPTURE: capture,
				MAL_PROFILE_IDENTITY: captureIdentity,
			},
			encoding: "utf8",
		});
		expect(result).toMatchObject({ status: 0, stdout: "done\n", stderr: "" });
		expect(readCapture(capture).workerCpuFlag).toBe(1);
	});

	it("flushes a valid capture before a development-style termination", async () => {
		const capture = path.join(directory, "terminated.bin");
		const child = spawn(longRunningBinary, [], {
			env: {
				...process.env,
				MAL_PROFILE_CAPTURE: capture,
				MAL_PROFILE_IDENTITY: captureIdentity,
				MAL_PROFILE_INTERVAL_US: "1000",
			},
			stdio: ["ignore", "pipe", "ignore"],
		});
		const exited = new Promise<NodeJS.Signals | null>((resolve, reject) => {
			child.once("error", reject);
			child.once("exit", (_code, exitSignal) => resolve(exitSignal));
		});
		const ready = new Promise<void>((resolve, reject) => {
			child.stdout.setEncoding("utf8");
			child.stdout.once("data", (output: string) => {
				if (output.includes("profile-ready")) resolve();
				else reject(new Error(`unexpected profile readiness output: ${output}`));
			});
		});
		await Promise.race([
			ready,
			exited.then(() => {
				throw new Error("profile process exited before readiness");
			}),
		]);
		child.kill("SIGTERM");
		const signal = await exited;
		expect(signal).toBe("SIGTERM");
		expect(readCapture(capture).records.some((record) => record.kind === 1)).toBe(true);
	});

	it("records explicitly nested phase boundaries on the monotonic timeline", () => {
		const capture = path.join(directory, "phases.bin");
		const result = spawnSync(phaseBinary, [], {
			env: {
				...process.env,
				MAL_PROFILE_CAPTURE: capture,
				MAL_PROFILE_IDENTITY: captureIdentity,
			},
			encoding: "utf-8",
		});
		expect(result.status, result.stderr).toBe(0);
		const phases = readCapture(capture).records.filter(
			({ kind }) => kind === 5 || kind === 6,
		);
		expect(phases.map(({ kind, value }) => [kind, value])).toEqual([
			[5, 1n],
			[5, 2n],
			[6, 2n],
			[6, 1n],
		]);
		for (let index = 1; index < phases.length; index++) {
			expect(phases[index]!.timestamp).toBeGreaterThanOrEqual(
				phases[index - 1]!.timestamp,
			);
		}
	});
});
