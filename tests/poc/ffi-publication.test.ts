import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { linuxPackCompiler } from "../../bench/poc/pack/prepare.ts";
import { maligatorCacheDirectory } from "../../src/cache-root.ts";
import {
	buildsNative,
	hostTarget,
	preparedPack,
	removeProjects,
	scratchRoot,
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
	const environment = { ...process.env };
	beforeAll(() => {
		pack = preparedPack();
		if (hostTarget === "x86_64-unknown-linux-gnu") {
			// Every build gets a fresh artifact cache, but keeps the pack's pinned compiler
			// and Zig's global cache: without it, Zig rebuilds the target's libc for every
			// build, about 30 s each.
			environment.ZIG = linuxPackCompiler(hostTarget, environment).tools.zig?.path;
			environment.ZIG_GLOBAL_CACHE_DIR ??= path.join(
				maligatorCacheDirectory(undefined, environment),
				"zig",
				"global",
			);
		}
	}, 20 * 60_000);

	function build(root: string, cache: string) {
		return spawnSync(process.execPath, [cli, "build", "--persist"], {
			cwd: root,
			env: {
				...environment,
				MALIGATOR_CACHE_DIR: cache,
				MALIGATOR_RUNTIME_PACK: pack,
			},
			encoding: "utf8",
			timeout,
		});
	}

	function buildProduct(root: string, cache: string): string {
		const result = build(root, cache);
		expect(result.status, result.error?.message ?? result.stderr).toBe(0);
		return result.stdout.trim();
	}

	test(
		"reordering configured C sources publishes the clean executable",
		() => {
			const { root, configure } = readingsProject();
			const store = scratchRoot();

			configure(["first.c", "second.c"]);
			productBytes(buildProduct(root, store), "42\n");

			configure(["second.c", "first.c"]);
			const reordered = productBytes(buildProduct(root, store), "43\n");
			expect(
				reordered.equals(productBytes(buildProduct(root, scratchRoot()), "43\n")),
			).toBe(true);

			configure(["first.c", "second.c"]);
			const restored = productBytes(buildProduct(root, store), "42\n");
			expect(
				restored.equals(productBytes(buildProduct(root, scratchRoot()), "42\n")),
			).toBe(true);
		},
		timeout,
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
});
