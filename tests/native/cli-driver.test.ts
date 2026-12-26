import { spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { RUNTIME_PACK_OVERRIDE } from "../../src/application-build.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const driverConfig = path.join(repositoryRoot, "tests/local/cli-web-driver.build.ts");
// The configuration needs mutable primordials; the pack the suite names has locked ones.
const environment = { ...process.env, [RUNTIME_PACK_OVERRIDE]: undefined };

function childDiagnostic({
	status,
	error,
	signal,
	stderr,
	stdout,
}: SpawnSyncReturns<string>) {
	if (status !== null) return stderr || stdout;
	return [error?.message, `signal=${signal ?? "none"}`, stderr || stdout]
		.filter(Boolean)
		.join("\n");
}

describe("Node CLI native driver integration", () => {
	it("runs web-platform callbacks through the selected host event-loop driver", () => {
		const result = spawnSync(
			process.execPath,
			[
				path.join(repositoryRoot, "src/index.ts"),
				"run",
				"tests/local/cli-web-driver.js",
				"--config",
				driverConfig,
			],
			{
				cwd: repositoryRoot,
				env: environment,
				encoding: "utf-8",
				timeout: 120_000,
			},
		);

		expect(result.status, childDiagnostic(result)).toBe(0);
		expect(result.stdout).toContain("CLI_EVENT_LOOP_CALLBACK");
	});
});

it("matches production console and rejection behavior for web-only programs", () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "mal-cli-web-parity-"));
	const entry = path.join(cwd, "web-only.mjs");
	const cli = path.join(repositoryRoot, "src/index.ts");
	const options = {
		cwd,
		env: environment,
		encoding: "utf8" as const,
		timeout: 120_000,
	};
	try {
		writeFileSync(
			entry,
			`console.log("web", { host: new URL("https://example.com").host });
Promise.reject("web-only rejection");
setTimeout(() => console.log("timer ran"), 1);
`,
		);
		const built = spawnSync(
			process.execPath,
			[cli, "build", entry, "--config", driverConfig, "--production"],
			options,
		);
		expect(built.status, childDiagnostic(built)).toBe(0);
		const native = spawnSync(built.stdout.trim(), [], options);
		const development = spawnSync(
			process.execPath,
			[cli, "run", entry, "--config", driverConfig],
			options,
		);
		expect(native.status, childDiagnostic(native)).toBe(0);
		expect(development.status, childDiagnostic(development)).toBe(native.status);
		expect(native.stdout).toContain("timer ran");
		expect(development.stdout).toBe(native.stdout);
		expect(native.stderr).toContain("Uncaught (in promise) web-only rejection");
		expect(development.stderr).toContain("Uncaught (in promise) web-only rejection");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}, 300_000);
