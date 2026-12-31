import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hostPack } from "../poc/support.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
describe("one-shot C close completions", () => {
	let project: string;
	let uvProject: string;
	beforeAll(() => {
		project = mkdtempSync(path.join(os.tmpdir(), "mal-ffi-close-callback-"));
		cpSync(path.join(repositoryRoot, "tests/fixtures/ffi-close-callback"), project, {
			recursive: true,
		});
		uvProject = path.join(project, "libuv");
		cpSync(path.join(repositoryRoot, "tests/fixtures/ffi-libuv-close"), uvProject, {
			recursive: true,
		});
	});
	afterAll(() => rmSync(project, { recursive: true, force: true }));
	const triplet = `${process.arch === "arm64" ? "aarch64" : "x86_64"}-linux-gnu`;
	const installed = {
		includeDirs: ["/usr/include"],
		libraryDirs: [`/usr/lib/${triplet}`],
		libraries: ["uv"],
	};
	it.each([
		{ from: "pkg-config's shared library", find: { pkgConfig: "libuv" }, link: "shared" },
		...(process.platform === "linux"
			? [
					{ from: "the distribution's archive", find: installed, link: "static" },
					{ from: "the distribution's shared library", find: installed, link: "shared" },
				]
			: []),
	])(
		"closes real libuv timer storage from an active callback with $from",
		({ find, link }) => {
			writeFileSync(
				path.join(uvProject, "maligator.build.ts"),
				`export default ${JSON.stringify({ entry: "main.ts", ffi: { uv: { contract: "uv.ffi.ts", find, link } } })};\n`,
			);
			const built = spawnSync(
				process.execPath,
				[path.join(repositoryRoot, "src/index.ts"), "build", "--production"],
				{ cwd: uvProject, env: process.env, encoding: "utf8", timeout: 240_000 },
			);
			expect(built.status, built.stderr || built.stdout).toBe(0);
			const executed = spawnSync(built.stdout.trim().split("\n").at(-1)!, [], {
				cwd: uvProject,
				encoding: "utf8",
				timeout: 10_000,
				env: {
					...process.env,
					MAL_GC_STRESS: "1",
					MAL_GC_VERIFY: "1",
					MAL_GC_AT_EXIT: "1",
				},
			});
			expect(executed.status, executed.stderr || executed.stdout).toBe(0);
			expect(executed.stdout.trim()).toBe("libuv close passed");
		},
		300_000,
	);
	const binaries = new Map<string, string>();
	function binaryFor(entry: string): string {
		const existing = binaries.get(entry);
		if (existing !== undefined) return existing;
		const built = spawnSync(
			process.execPath,
			[path.join(repositoryRoot, "src/index.ts"), "build", entry, "--production"],
			{
				cwd: project,
				env: {
					...process.env,
					MALIGATOR_RUNTIME_PACK: hostPack({
						primordials: "mutable",
						realmsEnabled: true,
					}),
				},
				encoding: "utf8",
				timeout: 240_000,
			},
		);
		expect(built.status, built.stderr || built.stdout).toBe(0);
		const binary = built.stdout.trim().split("\n").at(-1)!;
		binaries.set(entry, binary);
		return binary;
	}
	for (const [entry, mode] of [
		["main.ts", ""],
		["combined.ts", ""],
		["async.ts", ""],
		["shutdown.ts", ""],
		["shutdown-keyed.ts", ""],
		["async-shutdown.ts", "running"],
		["async-shutdown.ts", "queued"],
	] as const) {
		it(`retains close storage through ${entry} ${mode}`, () => {
			const binary = binaryFor(entry);
			const executed = spawnSync(binary, [mode], {
				cwd: project,
				encoding: "utf8",
				timeout: 10_000,
				env: {
					...process.env,
					MAL_GC_STRESS: "1",
					MAL_GC_VERIFY: "1",
					MAL_GC_AT_EXIT: "1",
					MAL_HOST_GC: "1",
				},
			});
			const succeeds =
				entry === "main.ts" || entry === "combined.ts" || entry === "async.ts";
			const diagnostic = JSON.stringify({
				entry,
				mode,
				error: executed.error?.message,
				code:
					executed.error !== undefined && "code" in executed.error
						? executed.error.code
						: undefined,
				signal: executed.signal,
				stdout: executed.stdout,
				stderr: executed.stderr,
			});
			expect(executed.error, diagnostic).toBeUndefined();
			expect(executed.status, diagnostic).toBe(succeeds ? 0 : 1);
			if (succeeds)
				expect(executed.stdout.trim()).toBe(
					entry === "async.ts"
						? "async close callbacks passed"
						: entry === "combined.ts"
							? "combined close callbacks passed"
							: "close callbacks passed",
				);
			else expect(executed.stderr).toContain("close shutdown requested");
			expect(executed.stderr).not.toMatch(
				/runtime error:|AddressSanitizer|UndefinedBehaviorSanitizer/,
			);
		}, 300_000);
	}
});
