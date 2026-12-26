import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import ts from "typescript-v6-api";
import { describe, expect, it } from "vitest";
import { BUILD_CONFIG_NAME } from "../src/build-config.ts";
import { CliUsageError, MALIGATOR_VERSION, parseCliArgs } from "../src/cli.ts";
import { PACK_ABI_VERSION } from "../src/compiler/abi.ts";
import {
	PACK_HOST_IMPORT_SLOTS,
	PACK_MANIFEST_SCHEMA,
	PACK_TARGETS,
} from "../src/driver/pack.ts";
import { pinnedZigDownload } from "../src/toolchain-fetch.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const cliEntry = path.join(repoRoot, "src/index.ts");

function invokeCli(
	args: Array<string>,
	cwd = repoRoot,
	env: NodeJS.ProcessEnv = process.env,
) {
	return spawnSync(process.execPath, [cliEntry, ...args], {
		cwd,
		env,
		encoding: "utf-8",
	});
}

function tmpdir(): string {
	return mkdtempSync(path.join(os.tmpdir(), "mal-cli-"));
}

describe("parseCliArgs", () => {
	it("parses ffi inspect and rejects incomplete invocations", () => {
		expect(
			parseCliArgs(["ffi", "inspect", "raylib", "--json", "--config", "c.ts"]),
		).toEqual({
			kind: "ffi",
			action: "inspect",
			library: "raylib",
			json: true,
			configPath: "c.ts",
		});
		expect(() => parseCliArgs(["ffi", "inspect"])).toThrow("requires a library name");
		expect(() => parseCliArgs(["ffi", "list"])).toThrow("ffi requires 'inspect'");
		expect(() => parseCliArgs(["ffi", "inspect", "a", "b"])).toThrow(
			"unexpected argument 'b'",
		);
	});

	it("checks every C library unless one is selected and updates only on request", () => {
		expect(parseCliArgs(["ffi", "check"])).toEqual({
			kind: "ffi",
			action: "check",
			json: false,
			update: false,
		});
		expect(
			parseCliArgs([
				"ffi",
				"check",
				"shapes",
				"--update",
				"--json",
				"--out",
				"native/ffi.json",
				"--target",
				"aarch64-apple-darwin",
			]),
		).toEqual({
			kind: "ffi",
			action: "check",
			library: "shapes",
			update: true,
			json: true,
			outPath: "native/ffi.json",
			target: "aarch64-apple-darwin",
		});
		expect(() => parseCliArgs(["ffi", "inspect", "shapes", "--update"])).toThrow(
			"unknown option",
		);
		expect(() => parseCliArgs(["ffi", "types", "--update"])).toThrow("unknown option");
		expect(() => parseCliArgs(["ffi", "check", "shapes", "sketch"])).toThrow(
			"unexpected argument",
		);
	});

	it("opts into host sanitizer probes with a bounded process deadline", () => {
		expect(
			parseCliArgs([
				"ffi",
				"check",
				"--probe",
				"ffi.test.ts",
				"--probe-timeout",
				"2000",
				"--update",
			]),
		).toMatchObject({
			action: "check",
			update: true,
			probe: { path: "ffi.test.ts", timeoutMs: 2000 },
		});
		expect(() => parseCliArgs(["ffi", "check", "--probe-timeout", "100"])).toThrow(
			"requires --probe",
		);
	});

	it("streams dev status and requires explicit test isolation for parallel execution", () => {
		expect(parseCliArgs(["dev", "--status"])).toMatchObject({
			kind: "dev",
			status: true,
		});
		expect(parseCliArgs(["test", "--concurrency", "3", "--isolate"])).toMatchObject({
			isolation: "file",
			executionConcurrency: 3,
		});
		expect(() => parseCliArgs(["run", "--status"])).toThrow("unknown option");
		expect(() => parseCliArgs(["test", "--concurrency", "2"])).toThrow(
			"requires --isolate",
		);
		expect(parseCliArgs(["test", "--watch", "--watch-failed", "--status"])).toMatchObject(
			{ watch: true, watchFailed: true, status: true },
		);
		expect(() => parseCliArgs(["test", "--watch-failed"])).toThrow("requires --watch");
		expect(() => parseCliArgs(["test", "--status"])).toThrow("requires --watch");
	});
	it("parses build options around an optional entry", () => {
		const command = parseCliArgs([
			"build",
			"--config",
			"other.json",
			"src/main.ts",
			"--production",
			"--target",
			"x86_64-unknown-linux-gnu",
			"--artifact",
			"dist/release",
		]);
		expect(command).toMatchObject({
			kind: "build",
			entry: "src/main.ts",
			configPath: "other.json",
			production: true,
			target: "x86_64-unknown-linux-gnu",
			artifactDirectory: "dist/release",
		});
	});

	it("creates artifacts of production builds only", () => {
		expect(() => parseCliArgs(["build", "--artifact", "dist/release"])).toThrow(
			"build --artifact requires --production",
		);
	});

	it("preserves run arguments after the separator verbatim", () => {
		expect(
			parseCliArgs(["run", "src/main.ts", "--", "--flag", "two words", "-x"]),
		).toEqual({
			kind: "run",
			entry: "src/main.ts",
			verbose: false,
			programArgs: ["--flag", "two words", "-x"],
		});
		expect(parseCliArgs(["run", "src/main.ts", "--verbose"])).toMatchObject({
			kind: "run",
			verbose: true,
		});
	});

	it("parses the retained development loop with run-compatible arguments", () => {
		expect(
			parseCliArgs(["dev", "src/main.ts", "--verbose", "--", "--flag", "two words"]),
		).toEqual({
			kind: "dev",
			entry: "src/main.ts",
			verbose: true,
			programArgs: ["--flag", "two words"],
		});
	});

	it("parses first-class test selection and execution controls", () => {
		expect(
			parseCliArgs([
				"test",
				"src/router",
				"src/cache.test.ts",
				"--run",
				"router > parameters",
				"--shuffle",
				"18492",
				"--repeat",
				"10",
				"--bail",
			]),
		).toEqual({
			kind: "test",
			paths: ["src/router", "src/cache.test.ts"],
			nameFilter: "router > parameters",
			shuffle: 18492,
			repeat: 10,
			bail: true,
			timeoutMs: 5000,
		});
		expect(parseCliArgs(["test", "--shuffle"])).toMatchObject({
			kind: "test",
			shuffle: true,
		});
	});

	it("profiles only what build writes", () => {
		expect(parseCliArgs(["build", "src/main.ts", "--profile"])).toMatchObject({
			kind: "build",
			production: false,
			profile: true,
		});
		expect(() => parseCliArgs(["run", "src/main.ts", "--profile"])).toThrow(
			"unknown option '--profile'",
		);
	});

	it.each(["build", "run", "dev", "test"])(
		"takes a number of cores and a cold compile for %s",
		(command) => {
			expect(parseCliArgs([command, "--jobs", "2", "--no-cache"])).toMatchObject({
				kind: command,
				jobs: 2,
				noCache: true,
			});
			expect(() => parseCliArgs([command, "--jobs", "0"])).toThrow("--jobs");
		},
	);

	it("takes no arguments for ffi setup", () => {
		expect(parseCliArgs(["ffi", "setup"])).toEqual({ kind: "ffi", action: "setup" });
		expect(() => parseCliArgs(["ffi", "setup", "gauge"])).toThrow(CliUsageError);
	});

	it("parses verbose doctor output", () => {
		expect(parseCliArgs(["doctor"])).toEqual({ kind: "doctor", verbose: false });
		expect(parseCliArgs(["doctor", "--verbose"])).toEqual({
			kind: "doctor",
			verbose: true,
		});
		expect(
			parseCliArgs(["doctor", "--target", "aarch64-unknown-linux-gnu", "--verbose"]),
		).toEqual({
			kind: "doctor",
			target: "aarch64-unknown-linux-gnu",
			verbose: true,
		});
	});

	it("parses cache status and conservative prune controls", () => {
		expect(parseCliArgs(["cache", "status"])).toEqual({
			kind: "cache",
			action: "status",
			dryRun: false,
			verbose: false,
		});
		expect(
			parseCliArgs([
				"cache",
				"prune",
				"--dry-run",
				"--verbose",
				"--max-gb",
				"2.5",
				"--min-age-days",
				"3",
			]),
		).toEqual({
			kind: "cache",
			action: "prune",
			dryRun: true,
			verbose: true,
			maxBytes: 2.5 * 1024 ** 3,
			minAgeMs: 3 * 24 * 60 * 60 * 1000,
		});
		expect(parseCliArgs(["cache", "clear", "--all"])).toEqual({
			kind: "cache",
			action: "clear",
			dryRun: false,
			verbose: false,
		});
		expect(() => parseCliArgs(["cache", "clear"])).toThrow(
			"cache clear requires '--all'",
		);
	});

	it.each([
		[[], "missing command"],
		[["compile"], "unknown command 'compile'"],
		[["build", "--config"], "option '--config' requires a value"],
		[["build", "one.ts", "two.ts"], "unexpected argument 'two.ts'"],
		[["run", "one.ts", "two.ts"], "unexpected argument 'two.ts'"],
		[["test", "--repeat", "0"], "requires a positive integer"],
	])("rejects malformed arguments %#", (args, message) => {
		expect(() => parseCliArgs(args)).toThrow(CliUsageError);
		expect(() => parseCliArgs(args)).toThrow(message);
	});
});

describe("command shell", () => {
	it("lists commands in the help overview", () => {
		const result = invokeCli(["--help"]);
		expect(result.status).toBe(0);
		expect(result.stdout).toMatch(/^Usage: maligator <command>/);
		expect(result.stdout).toMatch(/^\s+build\b/m);
		expect(result.stdout).toMatch(/^\s+test\b/m);
		expect(result.stderr).toBe("");
	});

	it.each([
		{ command: ["build"], option: "--artifact", otherOption: "--watch-failed" },
		{ command: ["test"], option: "--timeout", otherOption: "--artifact" },
		{ command: ["cache", "prune"], option: "--dry-run", otherOption: "--all" },
		{ command: ["ffi", "types"], option: "--out", otherOption: "--update" },
	])("shows options specific to $command in help", ({ command, option, otherOption }) => {
		const result = invokeCli([...command, "--help"]);
		expect(result.status).toBe(0);
		expect(result.stdout).toContain(`Usage: maligator ${command.join(" ")}`);
		expect(result.stdout).toContain(option);
		expect(result.stdout).not.toContain(otherOption);
		expect(result.stderr).toBe("");
	});

	it("prints the version without entering the compiler", () => {
		const result = invokeCli(["--version"]);
		expect(result.status).toBe(0);
		expect(result.stdout.trim()).toBe(MALIGATOR_VERSION);
	});

	it("reports usage errors on stderr with status 2", () => {
		const result = invokeCli(["build", "--unknown"]);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("error: unknown option '--unknown' for 'build'");
		expect(result.stderr).toContain("maligator --help");
	});

	it("reports when a project has no discoverable test files", () => {
		const dir = tmpdir();
		try {
			const result = invokeCli(["test"], dir);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("no test files found");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses an artifact directory that holds files before compiling", () => {
		const dir = tmpdir();
		try {
			writeFileSync(path.join(dir, "entry.mjs"), "this is not JavaScript;\n");
			mkdirSync(path.join(dir, "out"));
			writeFileSync(path.join(dir, "out/notes.txt"), "notes");
			const result = invokeCli(
				["build", "entry.mjs", "--production", "--artifact", "out"],
				dir,
			);
			expect(result.status).toBe(1);
			expect(result.stdout).toBe("");
			expect(result.stderr).toMatch(
				/^error: could not create artifact: artifact directory is not empty: .*out$/m,
			);
			expect(readdirSync(dir, { recursive: true }).sort()).toEqual([
				"entry.mjs",
				"out",
				"out/notes.txt",
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("names the targets to choose from when a build asks for another", () => {
		const directory = tmpdir();
		try {
			writeFileSync(path.join(directory, "entry.mjs"), "");
			const result = invokeCli(
				["build", "entry.mjs", "--target", "riscv64gc-unknown-linux-gnu"],
				directory,
			);
			expect(result.status).toBe(1);
			expect(result.stderr).toBe(
				`error: unknown build target 'riscv64gc-unknown-linux-gnu'; pass --target with one of ${PACK_TARGETS.join(", ")}\n`,
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("reports a runtime pack that MALIGATOR_RUNTIME_PACK names but that does not exist", () => {
		const dir = tmpdir();
		try {
			writeFileSync(path.join(dir, "entry.mjs"), 'console.log("unreached");\n');
			const missing = path.join(dir, "missing", "pack.json");
			// An explicit target makes the request the same on every host.
			const result = invokeCli(
				["build", "entry.mjs", "--target", "aarch64-apple-darwin"],
				dir,
				{ ...process.env, MALIGATOR_RUNTIME_PACK: missing },
			);
			expect(result.status).toBe(1);
			expect(result.stdout).toBe("");
			expect(result.stderr).toContain(`no runtime pack at ${missing}`);
			expect(readdirSync(dir)).toEqual(["entry.mjs"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reports a MALIGATOR_RUNTIME_PACK without the runtime compiler for an eval-enabled build", () => {
		const dir = tmpdir();
		try {
			writeFileSync(path.join(dir, "entry.mjs"), 'console.log("unreached");\n');
			writeFileSync(
				path.join(dir, BUILD_CONFIG_NAME),
				"export default { engine: { eval: true } };\n",
			);
			const packs = tmpdir();
			const manifest = path.join(packs, "pack.json");
			writeFileSync(
				manifest,
				JSON.stringify({
					schema: PACK_MANIFEST_SCHEMA,
					abiVersion: PACK_ABI_VERSION,
					hostImportSlots: PACK_HOST_IMPORT_SLOTS,
					target: "aarch64-apple-darwin",
					identity: "plain",
					minimumOs: "14.0",
					sdk: { version: "15.0", path: "/sdk" },
					installers: [],
					intlData: { path: "intl/index.json", size: 0, sha256: "0".repeat(64) },
					linkInputs: [],
					linkArgs: [],
					files: [],
				}),
			);
			const before = readdirSync(dir).sort();
			const result = invokeCli(
				["build", "entry.mjs", "--target", "aarch64-apple-darwin"],
				dir,
				{ ...process.env, MALIGATOR_RUNTIME_PACK: manifest },
			);
			rmSync(packs, { recursive: true, force: true });
			expect(result.status).toBe(1);
			expect(result.stdout).toBe("");
			expect(result.stderr).toContain(
				`${manifest} is a runtime pack without the runtime compiler component, which engine.eval: true needs`,
			);
			expect(readdirSync(dir).sort()).toEqual(before);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects a configured cache root that is a file instead of reporting an empty cache", () => {
		const configured = path.join(tmpdir(), "cache-file");
		writeFileSync(configured, "not a directory\n");

		const result = invokeCli(["cache", "status"], repoRoot, {
			...process.env,
			MALIGATOR_CACHE_DIR: configured,
		});

		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("MALIGATOR_CACHE_DIR");
		expect(result.stderr).toContain(configured);
		expect(result.stderr).toContain("is a file, not a directory");
		expect(result.stderr).toContain("writable directory");
		expect(result.stdout).not.toContain("Total:");
		expect(result.stdout).not.toContain("managed");
	});

	it("reports the Rustup commands that install the pinned Rust", () => {
		const directory = tmpdir();
		const pinnedRust = /^channel = "([^"]+)"$/m.exec(
			readFileSync(path.join(repoRoot, "runtime/rust/rust-toolchain.toml"), "utf8"),
		)?.[1];
		try {
			const result = invokeCli(["doctor"], directory, {
				PATH: directory,
				MALIGATOR_CACHE_DIR: directory,
			});
			expect(result.status).toBe(1);
			expect(result.stdout).toContain("Install Rustup");
			expect(result.stdout).toContain(
				`rustup toolchain install ${pinnedRust} --profile minimal`,
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("names the command that downloads Zig when a Linux build has none", () => {
		const directory = tmpdir();
		try {
			const result = invokeCli(
				["doctor", "--target", "x86_64-unknown-linux-gnu"],
				directory,
				{ PATH: directory, MALIGATOR_CACHE_DIR: directory },
			);
			expect(result.status).toBe(1);
			expect(result.stdout).toContain("Download the pinned Zig: maligator ffi setup");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});

describe("C library setup", () => {
	it("shows the source, size and digest of the Zig it installs", () => {
		const cache = tmpdir();
		try {
			const zig = pinnedZigDownload(
				process.platform,
				process.arch,
				path.join(cache, "v1"),
			)!;
			mkdirSync(zig.directory, { recursive: true });
			writeFileSync(zig.executable, "", { mode: 0o755 });
			const result = invokeCli(["ffi", "setup"], cache, {
				...process.env,
				MALIGATOR_CACHE_DIR: cache,
			});
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toContain(`Source: ${zig.url}\n`);
			expect(result.stdout).toMatch(/^Size: 5\d(?:\.\d+)? MiB$/m);
			expect(result.stdout).toContain(`SHA-256: ${zig.sha256}\n`);
			expect(result.stdout).toContain(`Installed: ${zig.directory}\n`);
		} finally {
			rmSync(cache, { recursive: true, force: true });
		}
	});

	it("doctor needs a C compiler only for a project with C libraries", () => {
		const directory = tmpdir();
		const target = "x86_64-unknown-linux-gnu";
		const doctor = () =>
			invokeCli(["doctor", "--target", target], directory, {
				PATH: directory,
				MALIGATOR_CACHE_DIR: directory,
			}).stdout;
		try {
			expect(doctor()).toContain("[optional] C compiler: ");
			writeFileSync(
				path.join(directory, BUILD_CONFIG_NAME),
				'export default { ffi: { gauge: { contract: "gauge.ffi.ts" } } };\n',
			);
			const missing = doctor();
			expect(missing).toMatch(
				/^\[missing\] C compiler: .*run 'maligator ffi setup' to download it$/m,
			);
			expect(missing).toContain("This project can't build yet.");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("doctor names the source file a C library lacks", () => {
		const directory = tmpdir();
		const target = "x86_64-unknown-linux-gnu";
		try {
			const zig = pinnedZigDownload(
				process.platform,
				process.arch,
				path.join(directory, "v1"),
			)!;
			mkdirSync(zig.directory, { recursive: true });
			writeFileSync(zig.executable, "", { mode: 0o755 });
			writeFileSync(
				path.join(directory, BUILD_CONFIG_NAME),
				'export default { ffi: { gauge: { contract: "gauge.ffi.ts" } } };\n',
			);
			writeFileSync(
				path.join(directory, "gauge.ffi.ts"),
				'export default { headers: ["gauge.h"], find: [{ sources: ["gauge.c"] }] };\n',
			);
			const { stdout } = invokeCli(["doctor", "--target", target], directory, {
				PATH: directory,
				MALIGATOR_CACHE_DIR: directory,
			});
			expect(stdout).toMatch(
				/^\[missing\] C library gauge: cannot find the C library 'gauge'; install it or correct 'find' in its contract: source not found: .*gauge\.c$/m,
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});

it.skipIf(process.getuid?.() === 0)(
	"cache maintain reports a failure when it cannot acquire its lock",
	() => {
		const dir = tmpdir();
		const root = path.join(dir, "v1");
		mkdirSync(root, { mode: 0o500 });
		try {
			const result = invokeCli(["cache", "maintain"], repoRoot, {
				...process.env,
				MALIGATOR_CACHE_DIR: dir,
			});
			expect(result.status, result.stderr).toBe(1);
			expect(result.stderr).toMatch(/EACCES/);
		} finally {
			chmodSync(root, 0o700);
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

describe("maligator init", () => {
	it.each([
		{ form: "string", extendsValue: "./base.json" },
		{ form: "array", extendsValue: ["./base.json"] },
	])(
		"preserves inherited ambient types with the $form form of extends",
		({ extendsValue }) => {
			const dir = tmpdir();
			try {
				mkdirSync(path.join(dir, "node_modules/@maligator"), { recursive: true });
				const ambientTypes = path.join(dir, "node_modules/@types");
				mkdirSync(path.join(ambientTypes, "garden-test"), { recursive: true });
				symlinkSync(
					path.join(repoRoot, "node_modules/@types/node"),
					path.join(ambientTypes, "node"),
				);
				writeFileSync(
					path.join(ambientTypes, "garden-test/index.d.ts"),
					"declare function describe(name: string, callback: () => void): void;\n",
				);
				const cliTypes = path.join(dir, "node_modules/@maligator/cli");
				mkdirSync(cliTypes);
				writeFileSync(
					path.join(cliTypes, "package.json"),
					JSON.stringify({ type: "module", types: "index.d.ts" }),
				);
				writeFileSync(
					path.join(cliTypes, "index.d.ts"),
					`export * from ${JSON.stringify(path.join(repoRoot, "src/public-api.d.ts"))};`,
				);
				writeFileSync(
					path.join(dir, "base.json"),
					JSON.stringify({
						compilerOptions: {
							types: ["node", "garden-test"],
							module: "NodeNext",
							skipLibCheck: true,
						},
					}),
				);
				const tsconfig = path.join(dir, "tsconfig.json");
				writeFileSync(
					tsconfig,
					JSON.stringify({
						extends: extendsValue,
						files: ["existing.ts"],
					}),
				);
				writeFileSync(
					path.join(dir, "existing.ts"),
					`/// <reference types="@maligator/cli" />
import { test } from "maligator:test";
describe("test", () => test("has Node globals", () => { void process.pid; }));
`,
				);
				const result = invokeCli(["init"], dir);
				expect(result.status, result.stderr).toBe(0);
				expect(result.stdout).toContain("triple-slash types reference");
				const parsed = ts.getParsedCommandLineOfConfigFile(
					tsconfig,
					{},
					{
						...ts.sys,
						onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
							throw new Error(
								ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
							);
						},
					},
				)!;
				expect(parsed.options.types).toEqual(["node", "garden-test"]);
				const program = ts.createProgram(parsed.fileNames, {
					...parsed.options,
					noEmit: true,
				});
				expect(
					ts
						.getPreEmitDiagnostics(program)
						.map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, "\n")),
				).toEqual([]);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it.each(["ts", "mts"])(
		"selects the first existing conventional .%s entry",
		(extension) => {
			const dir = tmpdir();
			try {
				mkdirSync(path.join(dir, "src"));
				writeFileSync(
					path.join(dir, `src/main.${extension}`),
					"export const value = 7;\n",
				);
				writeFileSync(path.join(dir, `index.${extension}`), "");
				const result = invokeCli(["init"], dir);
				expect(result.status, result.stderr).toBe(0);
				expect(result.stdout).toContain(`Skipped src/main.${extension}`);
				expect(readFileSync(path.join(dir, BUILD_CONFIG_NAME), "utf8")).toContain(
					`src/main.${extension}`,
				);
				expect(readFileSync(path.join(dir, `src/main.${extension}`), "utf8")).toBe(
					"export const value = 7;\n",
				);
				expect(readdirSync(path.join(dir, "src"))).toEqual([`main.${extension}`]);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it("preserves existing build settings and package type", () => {
		const dir = tmpdir();
		try {
			const configPath = path.join(dir, BUILD_CONFIG_NAME);
			const packagePath = path.join(dir, "package.json");
			const config = 'export default { entry: "entry.ts" };\n';
			const manifest = '{"type":"commonjs","private":true}\n';
			writeFileSync(configPath, config);
			writeFileSync(packagePath, manifest);
			const result = invokeCli(["init"], dir);
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toMatch(/skipped.*maligator\.build\.ts/i);
			expect(result.stdout).toMatch(/skipped.*package\.json/i);
			expect(readFileSync(configPath, "utf8")).toBe(config);
			expect(readFileSync(packagePath, "utf8")).toBe(manifest);
			// The config names the entry, so a starter would only be in the way.
			expect(readdirSync(dir).sort()).toEqual([
				BUILD_CONFIG_NAME,
				"package.json",
				"tsconfig.json",
			]);
			expect(result.stdout).toMatch(/^ {2}maligator run$/m);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("leaves the type of a project with CommonJS files open", () => {
		const dir = tmpdir();
		try {
			const manifest = '{"name":"garden","version":"1.0.0"}\n';
			writeFileSync(path.join(dir, "package.json"), manifest);
			mkdirSync(path.join(dir, "lib"));
			writeFileSync(path.join(dir, "lib/plants.js"), 'module.exports = ["fern"];\n');
			const result = invokeCli(["init"], dir);
			expect(result.status, result.stderr).toBe(0);
			expect(readFileSync(path.join(dir, "package.json"), "utf8")).toBe(manifest);
			expect(result.stdout).toContain(path.join("lib", "plants.js"));
			// A module there needs the extension that says so.
			expect(readdirSync(path.join(dir, "src"))).toContain("index.mts");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("extends existing project metadata without changing its settings", () => {
		const dir = tmpdir();
		try {
			const packagePath = path.join(dir, "package.json");
			const tsconfigPath = path.join(dir, "tsconfig.json");
			writeFileSync(packagePath, '{"name":"garden","private":true}\n');
			writeFileSync(
				tsconfigPath,
				'{\n  "compilerOptions": {\n    // Editor types\n    "types": ["node",],\n  },\n}\n',
			);
			const result = invokeCli(["init"], dir);
			expect(result.status, result.stderr).toBe(0);
			expect(JSON.parse(readFileSync(packagePath, "utf8"))).toEqual({
				name: "garden",
				private: true,
				type: "module",
			});
			const tsconfig = readFileSync(tsconfigPath, "utf8");
			expect(tsconfig).toContain("// Editor types");
			const parsed = ts.parseConfigFileTextToJson(tsconfigPath, tsconfig);
			expect(parsed.error).toBeUndefined();
			expect(parsed.config).toMatchObject({
				compilerOptions: { types: ["node", "@maligator/cli"] },
			});
			expect(invokeCli(["init"], dir).status).toBe(0);
			expect(readFileSync(tsconfigPath, "utf8")).toBe(tsconfig);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
