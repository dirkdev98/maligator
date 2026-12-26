import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { loadBuildConfig } from "../../src/build-config.ts";
import { build as driverBuild } from "../../src/driver/build.ts";
import { FFI_NATIVE_LINK_REQUIRED } from "../../src/ffi/module-contract.ts";
import { prepareNativeFfi } from "../../src/ffi/native.ts";
import { developmentInstallation } from "../../src/installation-node.ts";
import { writeExecutableFixture } from "../helpers/executable-fixture.ts";
import {
	buildsNative,
	preparedPack,
	removeProjects,
	scratchRoot,
	withSharedZigCache,
} from "./support.ts";

const cli = path.resolve(import.meta.dirname, "../../src/index.ts");
const timeout = 120_000;

function readingsProject() {
	const root = realpathSync(scratchRoot());
	const write = (file: string, text: string) =>
		writeFileSync(path.join(root, file), text);
	write("package.json", '{"name":"readings","type":"module"}\n');
	write(
		"main.mjs",
		'import { reading } from "maligator:ffi/readings"; console.log(reading());\n',
	);
	write("readings.ffi.ts", 'export default { headers: ["reading.h"] };\n');
	write("reading.h", "int reading(void);\n");
	// Both linkers select the first weak definition, making source order observable.
	write("first.c", "__attribute__((weak)) int reading(void) { return 42; }\n");
	write("second.c", "__attribute__((weak)) int reading(void) { return 43; }\n");
	return {
		root,
		configure: (sources: ReadonlyArray<string>, name = "readings") => {
			write(
				"maligator.build.ts",
				`export default ${JSON.stringify({
					entry: "main.mjs",
					engine: { eval: false, realms: false },
					ffi: {
						[name]: {
							contract: "readings.ffi.ts",
							find: { includeDirs: ["."], sources },
						},
					},
				})};\n`,
			);
		},
	};
}

function productBytes(executable: string, output: string): Buffer {
	const result = spawnSync(executable, { encoding: "utf8", timeout });
	expect(result.status, result.error?.message ?? result.stderr).toBe(0);
	expect(result.stdout).toBe(output);
	return readFileSync(executable);
}

afterAll(removeProjects);

describe.skipIf(!buildsNative)("FFI executable publication", () => {
	let pack: string;
	let environment: NodeJS.ProcessEnv;
	beforeAll(() => {
		pack = preparedPack();
		environment = withSharedZigCache(process.env);
	}, 20 * 60_000);

	function build(root: string, cache: string, overrides: NodeJS.ProcessEnv = {}) {
		return spawnSync(process.execPath, [cli, "build"], {
			cwd: root,
			env: {
				...environment,
				MALIGATOR_CACHE_DIR: cache,
				MALIGATOR_RUNTIME_PACK: pack,
				...overrides,
			},
			encoding: "utf8",
			timeout,
		});
	}

	function buildProduct(
		root: string,
		cache: string,
		overrides?: NodeJS.ProcessEnv,
	): string {
		const result = build(root, cache, overrides);
		expect(result.status, result.error?.message ?? result.stderr).toBe(0);
		return result.stdout.trim();
	}

	test(
		"reordering configured C sources publishes the clean executable",
		() => {
			const { root, configure } = readingsProject();
			const store = scratchRoot();

			configure(["first.c", "second.c"]);
			const first = productBytes(buildProduct(root, store), "42\n");

			configure(["second.c", "first.c"]);
			const reordered = productBytes(buildProduct(root, store), "43\n");
			expect(
				reordered.equals(productBytes(buildProduct(root, scratchRoot()), "43\n")),
			).toBe(true);

			configure(["first.c", "second.c"]);
			const restored = productBytes(buildProduct(root, store), "42\n");
			expect(restored.equals(first)).toBe(true);
		},
		timeout,
	);

	test(
		"a C library compiles again only after its headers, sources or libraries change",
		() => {
			const { root, configure } = readingsProject();
			const write = (file: string, text: string) =>
				writeFileSync(path.join(root, file), text);
			write("first.c", '#include "reading.h"\nint reading(void) { return READING; }\n');
			write("reading.h", "#define READING 42\nint reading(void);\n");
			configure(["first.c"]);
			const starts = path.join(root, "starts");
			const variable = process.platform === "darwin" ? "CC" : "ZIG";
			const compiler = path.join(root, "compiler");
			writeExecutableFixture(
				compiler,
				`#!/bin/sh
compiling=
source=
for arg do
	case "$arg" in
		-c) compiling=yes ;;
		first.c|*/first.c) source=yes ;;
	esac
done
if [ "$compiling" = yes ] && [ "$source" = yes ]; then
	echo start >> '${starts}'
fi
exec '${environment[variable] ?? "/usr/bin/clang"}' "$@"
`,
			);
			const store = scratchRoot();
			const buildCountingStarts = (output: string) => {
				writeFileSync(starts, "");
				productBytes(buildProduct(root, store, { [variable]: compiler }), output);
				return readFileSync(starts, "utf8").split("\n").length - 1;
			};

			expect(buildCountingStarts("42\n")).toBeGreaterThan(0);
			expect(buildCountingStarts("42\n")).toBe(0);
			write(
				"main.mjs",
				'import { reading } from "maligator:ffi/readings"; console.log("now", reading());\n',
			);
			expect(buildCountingStarts("now 42\n")).toBe(0);
			write("reading.h", "#define READING 43\nint reading(void);\n");
			expect(buildCountingStarts("now 43\n")).toBeGreaterThan(0);
			write("first.c", "int reading(void) { return 44; }\n");
			expect(buildCountingStarts("now 44\n")).toBeGreaterThan(0);
			expect(buildCountingStarts("now 44\n")).toBe(0);
		},
		2 * timeout,
	);

	test(
		"renaming a configured FFI module fails when the old name is still imported",
		() => {
			const { root, configure } = readingsProject();
			const store = scratchRoot();
			configure(["first.c"]);
			const executable = buildProduct(root, store);
			const previous = productBytes(executable, "42\n");

			configure(["first.c"], "weather");
			const result = build(root, store);
			expect(result.status, result.error?.message ?? result.stderr).toBe(1);
			expect(result.stderr).toContain("maligator:ffi/readings");
			expect(productBytes(executable, "42\n").equals(previous)).toBe(true);
		},
		timeout,
	);

	test(
		"a portable image of a program with a C library fails without writing one",
		async () => {
			const { root, configure } = readingsProject();
			configure(["first.c"]);
			const installation = developmentInstallation(
				path.resolve(import.meta.dirname, "../../src"),
			);
			const host = {
				projectRoot: root,
				runtimePack: installation.runtimePack,
				environment,
				report: () => {},
			};
			const config = await loadBuildConfig(undefined, host);
			const ffi = await prepareNativeFfi(config, host, pack);
			if (ffi === undefined) throw new Error("expected a prepared C library");
			const output = path.join(root, "readings.image");
			await expect(
				driverBuild({
					entry: path.join(root, "main.mjs"),
					output,
					product: "portable",
					ffi,
					store: scratchRoot(),
					schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
					persistence: "off",
				}),
			).rejects.toThrow(FFI_NATIVE_LINK_REQUIRED);
			expect(existsSync(output)).toBe(false);
		},
		timeout,
	);
});
