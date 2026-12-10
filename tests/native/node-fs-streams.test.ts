import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	hostInstallerSymbol,
	NODE_FS_READ_STREAM_INSTALLER,
} from "../../src/compiler/frontend/host-modules.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	buildNativeBinaryResult,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

it("reads a file with only the named createReadStream import", () => {
	const outDir = mkdtempSync(path.join(tmpdir(), "mal-fs-read-stream-"));
	try {
		// Only a source-closed program narrows the import to the read-stream installer.
		// The harness default enables eval, which installs the complete fs module next to
		// Fetch and HTTP, links the URL parser through them, and bakes the eval compiler
		// into a production runtime.
		const { binaryPath, programImage } = buildNativeBinaryResult({
			fixture: "tests/local/node-fs-read-stream.mjs",
			name: "node-fs-read-stream",
			mainFile: HOST_MAIN,
			production: true,
			config: resolveBuildConfig({ engine: { eval: false, realms: false } }),
			outDir,
		});
		const installers = programImage.runtime.hostInstalls.map(
			({ installer }) => installer,
		);
		expect(installers).toContain(NODE_FS_READ_STREAM_INSTALLER);
		expect(installers).not.toContain(hostInstallerSymbol("node:fs"));
		expect(runToStdout(binaryPath).trim()).toBe(
			readFileSync("bench/size/hello.txt", "utf8").trim(),
		);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});

it("matches Node for fs vector IO, directory handles, file write streams, and the remaining fs/promises operations", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-fs-streams-test-"));
	const fixture = "tests/local/node-fs-streams.mjs";
	try {
		const expected = execFileSync(process.execPath, [fixture], {
			encoding: "utf8",
		}).trim();
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-fs-streams",
			outDir: directory,
			mainFile: HOST_MAIN,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			for (const env of [{}, STRESS_ENV]) {
				expect(runToStdout(binary, { env }).trim()).toBe(expected);
			}
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("matches Node for batched write stream writes, positions, failures, and destroy during a write", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-fs-write-batches-test-"));
	const fixture = "tests/local/node-fs-write-stream-batches.mjs";
	try {
		const expected = execFileSync(process.execPath, [fixture], {
			encoding: "utf8",
		}).trim();
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-fs-write-stream-batches",
			outDir: directory,
			mainFile: HOST_MAIN,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			for (const env of [{}, STRESS_ENV]) {
				expect(runToStdout(binary, { env }).trim()).toBe(expected);
			}
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("matches Node for fs stream open, finish, end, destroy, and close ordering", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-fs-lifecycle-test-"));
	const fixture = "tests/local/node-fs-stream-lifecycle.mjs";
	try {
		const expected = execFileSync(process.execPath, [fixture], {
			encoding: "utf8",
		}).trim();
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-fs-stream-lifecycle",
			outDir: directory,
			mainFile: HOST_MAIN,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			for (const env of [{}, STRESS_ENV]) {
				expect(runToStdout(binary, { env }).trim()).toBe(expected);
			}
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("keeps the named filesystem binding when getBuiltinModule loads the complete module", () => {
	const outDir = mkdtempSync(path.join(tmpdir(), "mal-fs-builtin-"));
	try {
		const binary = buildNativeBinary({
			fixture: "tests/local/node-fs-builtin-after-import.mjs",
			name: "node-fs-builtin-after-import",
			mainFile: HOST_MAIN,
			evalEnabled: false,
			outDir,
		});
		const env = { ...STRESS_ENV, MAL_TEST_FS_BUILTIN: "node:fs" };
		expect(runToStdout(binary, { env }).trim()).toBe("true function");
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});

it("gives filesystem timestamps local Date behavior without a global Date read", () => {
	const outDir = mkdtempSync(path.join(tmpdir(), "mal-fs-stats-date-"));
	try {
		const binary = buildNativeBinary({
			fixture: "tests/local/node-fs-stats-date.mjs",
			name: "node-fs-stats-date",
			mainFile: HOST_MAIN,
			evalEnabled: false,
			outDir,
		});
		const env = { ...STRESS_ENV, TZ: "America/New_York" };
		expect(runToStdout(binary, { env }).trim()).toBe("300 240");
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
