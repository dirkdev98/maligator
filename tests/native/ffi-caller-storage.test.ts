import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hostPack } from "../poc/support.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const cliEntry = path.join(repositoryRoot, "src/index.ts");

describe("caller-owned C state", () => {
	let project: string;
	beforeAll(() => {
		project = mkdtempSync(path.join(os.tmpdir(), "mal-ffi-caller-storage-"));
		cpSync(path.join(repositoryRoot, "tests/fixtures/ffi-caller-storage"), project, {
			recursive: true,
		});
	});
	afterAll(() => {
		rmSync(project, { recursive: true, force: true });
	});
	it("preserves state lifetime, identity, and alignment", () => {
		const built = spawnSync(process.execPath, [cliEntry, "build", "--production"], {
			cwd: project,
			env: process.env,
			encoding: "utf8",
			timeout: 240_000,
		});
		expect(built.status, built.stderr || built.stdout).toBe(0);
		const binary = built.stdout.trim().split("\n").at(-1)!;
		const executed = spawnSync(binary, [], {
			cwd: project,
			encoding: "utf8",
			timeout: 30_000,
			env: { ...process.env, MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
		});
		expect(executed.status, executed.stderr || executed.stdout).toBe(0);
		expect(executed.stdout.trim()).toBe("caller storage passed");
	}, 300_000);
	it("links a factory-only opaque import", () => {
		const built = spawnSync(
			process.execPath,
			[cliEntry, "build", "opaque-only.ts", "--production"],
			{ cwd: project, encoding: "utf8", timeout: 240_000 },
		);
		expect(built.status, built.stderr || built.stdout).toBe(0);
		const executed = spawnSync(built.stdout.trim().split("\n").at(-1)!, [], {
			cwd: project,
			encoding: "utf8",
			timeout: 30_000,
			env: {
				...process.env,
				MAL_GC_STRESS: "1",
				MAL_GC_VERIFY: "1",
				MAL_GC_AT_EXIT: "1",
			},
		});
		expect(executed.status, executed.stderr || executed.stdout).toBe(0);
	}, 300_000);
	let callbackBinary: string | undefined;
	function buildCallbackBinary(): string {
		writeFileSync(
			path.join(project, "callback-lifetime.ts"),
			`import { run } from "./callbacks.ts";\nawait run(process.argv[2] === "dispose");\n`,
		);
		const built = spawnSync(
			process.execPath,
			[
				cliEntry,
				"build",
				"callback-lifetime.ts",
				"--config",
				"callbacks.build.ts",
				"--production",
			],
			{
				cwd: project,
				env: {
					...process.env,
					MALIGATOR_RUNTIME_PACK: hostPack({ realmsEnabled: true }),
				},
				encoding: "utf8",
				timeout: 240_000,
			},
		);
		expect(built.status, built.stderr || built.stdout).toBe(0);
		return built.stdout.trim().split("\n").at(-1)!;
	}

	it.each(["dispose", "collect"])(
		"releases queued callback work after %s",
		(lifetime) => {
			const binary = (callbackBinary ??= buildCallbackBinary());
			const executed = spawnSync(binary, [lifetime], {
				cwd: project,
				encoding: "utf8",
				timeout: 5000,
				env: { ...process.env, MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1", MAL_HOST_GC: "1" },
			});
			expect(
				executed.status,
				[executed.error?.message, executed.signal, executed.stderr, executed.stdout]
					.filter(Boolean)
					.join("\n"),
			).toBe(0);
			expect(executed.stdout.trim()).toBe("caller callback released");
		},
		300_000,
	);
});
