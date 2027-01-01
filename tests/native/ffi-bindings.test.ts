import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeExecutableFixture } from "../helpers/executable-fixture.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const cliEntry = path.join(repositoryRoot, "src/index.ts");
const fixture = path.join(repositoryRoot, "tests/fixtures/ffi-shapes");

/** The fixture program's results, which do not depend on how the library was linked. */
const EXPECTED_RESULTS = [
	'add {"x":4,"y":6.5}',
	"area 12",
	'getters {"x":4,"y":3} 6',
	'mixed {"min":{"x":-2,"y":2},"max":{"x":1,"y":5}}',
	'other shapes [{"x":1,"y":2},{"x":1,"y":2},{"x":5,"y":1}]',
	"contains true false",
	"mode both null",
	"total 9007199254740994",
	"sum 6 twice 42 times max 192 negative -3 unsigned 4294967296",
	'constants 1.4 2.5 4294967296 {"x":0,"y":0}',
	"canvas Sketch null [object ShapesCanvas] open 1",
	"canvases after using 0",
	"text bytes 6,7,4,300",
	"text runes 6,5,1,300 Grüße",
	"log 8 3 points 13 origin at 2.5",
	"join one,two,three 93",
	"fill 4 0,1,2,3 TypeError true",
	"listen 1,2,3 listener failed 2 0",
	'read 3 [{"x":0,"y":0},{"x":1,"y":2},{"x":3,"y":4}] 9,8,7,6',
	"immutable checksum 6",
	"visit 7 rejected Visited",
	"lend true Lender rejected",
	'lend literals 11,12 10,4 5,7 7 10 {"x":10,"y":14}',
	"lend either 3 5 5",
	"pack 0 3 4,5,6 -1",
	"replaced a1:failure 1,b2,b3 handler failed",
	"per handle true:2x3,Second 4,again 6 10,105,-1",
	"lookup 5,7,-2,-1 rejected",
	"same handle true",
	"closed through either 0 true",
	"bitmap 3x2 sum 24 live 1",
	"bitmaps after free 0",
	"shared after dispose 4",
	'parse {"result":0,"point":{"x":3,"y":4}} -1',
	'scale {"point":{"x":3,"y":6}}',
	'bounds {"result":0,"box":{"min":{"x":-2,"y":3},"max":{"x":1,"y":5}}} -1',
	"checksum 256 24",
	"render 8 0,1,2,3,4,5,6,7",
	'corners [{"x":0,"y":0},{"x":4,"y":0},{"x":4,"y":3},{"x":0,"y":3}]',
	"describe (1.5, -2)",
	"created 0 Created",
	"allocations 0 canvases 0",
	"each 2 0:1,1:3",
	"integrate 9.0000",
	"fold 18",
	"callback threw stop here after 1 call",
];

function cli(cwd: string, args: Array<string>, env: NodeJS.ProcessEnv = process.env) {
	const result = spawnSync(process.execPath, [cliEntry, ...args], {
		cwd,
		env,
		encoding: "utf-8",
		timeout: 600_000,
	});
	expect(result.status, result.stderr || result.stdout).toBe(0);
	return result;
}

function bindingResults(lines: ReadonlyArray<string>): Array<string> {
	return lines
		.slice(0, EXPECTED_RESULTS.length)
		.map((line) =>
			line
				.replace(/^(visit \d+ )\S.*( Visited)$/, "$1rejected$2")
				.replace(/^(lend true Lender |lookup 5,7,-2,-1 )\S.*$/, "$1rejected"),
		);
}

function outputLines(stdout: string): Array<string> {
	return stdout.split("\n").filter((line) => line !== "");
}

describe("C library bindings", () => {
	let project: string;
	let runOutput: Array<string>;

	beforeAll(() => {
		project = mkdtempSync(path.join(os.tmpdir(), "mal-ffi-bindings-"));
		cpSync(fixture, project, { recursive: true });
		runOutput = outputLines(cli(project, ["run"]).stdout);
	}, 600_000);

	afterAll(() => {
		rmSync(project, { recursive: true, force: true });
	});

	it("passes structs, integers, strings, and constants by value", () => {
		expect(bindingResults(runOutput)).toEqual(EXPECTED_RESULTS);
	});

	it("rejects arguments that do not convert exactly", () => {
		const rejections = runOutput.filter(
			(line) => line.startsWith("rejected") || line === "accepted",
		);
		expect(
			rejections.map((line) =>
				/^rejected (TypeError|RangeError): (\w+): ([\w.]+)\b/.exec(line)?.slice(1),
			),
		).toEqual([
			["TypeError", "shapes_each", "visit"],
			["TypeError", "shapes_checksum", "data"],
			["TypeError", "shapes_checksum", "data"],
			["TypeError", "shapes_bounds", "points.y"],
			["TypeError", "shapes_bitmap_sum", "bitmap"],
			["TypeError", "shapes_canvas_title", "canvas"],
			["RangeError", "shapes_twice", "value"],
			["TypeError", "shapes_twice", "value"],
			["TypeError", "shapes_total", "a"],
			["TypeError", "shapes_add", "a.y"],
			["TypeError", "shapes_text_bytes", "text"],
			["RangeError", "shapes_log_count", "arg2"],
			["TypeError", "shapes_fill", "data"],
			["TypeError", "shapes_area", "box.y"],
			["TypeError", "shapes_area", "box.y"],
		]);
	});

	it("preserves loop-carried struct values and prior identities under GC stress", () => {
		writeFileSync(
			path.join(project, "struct-loop.build.ts"),
			`export default ${JSON.stringify({
				entry: "struct-loop.ts",
				ffi: { shapes: { contract: "shapes.ffi.ts" } },
			})};\n`,
		);
		const built = cli(project, [
			"build",
			"--production",
			"--config",
			"struct-loop.build.ts",
		]);
		const binary = outputLines(built.stdout).at(-1)!;
		const executed = spawnSync(binary, [], {
			cwd: project,
			encoding: "utf8",
			timeout: 300_000,
			env: { ...process.env, MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
		});
		expect(executed.status, executed.stderr || executed.stdout).toBe(0);
		expect(outputLines(executed.stdout)).toEqual(["ffi struct recurrence passed"]);
	}, 300_000);

	it("releases a dropped handle with collect when the garbage collector reclaims it", () => {
		writeFileSync(
			path.join(project, "collect.build.ts"),
			`export default ${JSON.stringify({
				entry: "collect.ts",
				ffi: { shapes: { contract: "shapes.ffi.ts" } },
			})};\n`,
		);
		const executed = cli(project, ["run", "--config", "collect.build.ts"], {
			...process.env,
			MAL_HOST_GC: "1",
		});
		expect(outputLines(executed.stdout)).toEqual([
			"open before collection 1",
			"open after collection 0",
		]);
	}, 600_000);

	it("runs async twins on a worker thread, keeping what they use pinned", () => {
		writeFileSync(
			path.join(project, "async.build.ts"),
			`export default ${JSON.stringify({
				entry: "async.ts",

				ffi: { shapes: { contract: "shapes.ffi.ts" } },
			})};\n`,
		);
		const executed = cli(project, ["run", "--config", "async.build.ts"]);
		expect(outputLines(executed.stdout)).toEqual([
			"async checksum 256",
			"async describe (1.5, -2)",
			'async parse {"result":0,"point":{"x":3,"y":4}}',
			'async add {"x":4,"y":6}',
			'async arrays one,two {"result":0,"box":{"min":{"x":1,"y":0},"max":{"x":3,"y":2}}}',
			"async title Async null",
			"async hold 26 TypeError,TypeError,TypeError 4",
			"async rejected shapes_checksum_async: data expects an ArrayBuffer or a view",
			"queued 0 9:event 9,1:event 1,2:event 2,3:event 3",
			"ticks 1,2",
			"async lent TypeError",
			"later 7:event 7",
		]);
	}, 600_000);

	it("runs tests that import the library", () => {
		const executed = cli(project, ["test", "shapes.test.ts"]);
		expect(executed.stdout).toContain("2 passed");
	}, 600_000);

	it("returns the same results from run as from a production binary", () => {
		const built = cli(project, ["build", "--production"]);
		const binary = outputLines(built.stdout).at(-1)!;
		const executed = spawnSync(binary, [], { encoding: "utf-8", timeout: 60_000 });
		expect(executed.status, executed.stderr).toBe(0);
		expect(outputLines(executed.stdout)).toEqual(runOutput);
	}, 600_000);

	it("links a static archive built without PIC", () => {
		const directory = path.join(project, "static");
		mkdirSync(directory);
		const object = path.join(directory, "shapes.o");
		const compiled = spawnSync(
			process.env.CC ?? "cc",
			[
				// An ELF executable accepts PIE relocations that a shared object cannot use.
				process.platform === "linux" ? "-fPIE" : "-fno-pic",
				"-I",
				"include",
				"-c",
				"src/shapes.c",
				"-o",
				object,
			],
			{ cwd: project, encoding: "utf-8" },
		);
		expect(compiled.status, compiled.stderr).toBe(0);
		const archived = spawnSync(
			process.env.AR ?? "ar",
			["rcs", path.join(directory, "libshapes.a"), object],
			{ encoding: "utf-8" },
		);
		expect(archived.status, archived.stderr).toBe(0);
		writeFileSync(
			path.join(project, "static.build.ts"),
			`export default ${JSON.stringify({
				entry: "main.ts",
				ffi: {
					shapes: {
						contract: "shapes.ffi.ts",
						find: {
							includeDirs: ["include"],
							libraryDirs: ["static"],
							libraries: ["shapes"],
						},
					},
				},
			})};\n`,
		);
		const executed = cli(project, ["run", "--config", "static.build.ts"]);
		expect(outputLines(executed.stdout)).toEqual(runOutput);
	}, 300_000);

	it("links a shared library and loads it from where it was found", () => {
		const libraryDirectory = path.join(project, "lib");
		mkdirSync(libraryDirectory);
		const extension = process.platform === "darwin" ? "dylib" : "so";
		const compiled = spawnSync(
			process.env.CC ?? "cc",
			[
				"-shared",
				"-fPIC",
				"-I",
				path.join(project, "include"),
				path.join(project, "src/shapes.c"),
				"-o",
				path.join(libraryDirectory, `libshapes.${extension}`),
			],
			{ encoding: "utf-8" },
		);
		expect(compiled.status, compiled.stderr).toBe(0);
		writeFileSync(
			path.join(project, "shared.build.ts"),
			`export default ${JSON.stringify({
				entry: "main.ts",
				ffi: {
					shapes: {
						contract: "shapes.ffi.ts",
						find: {
							includeDirs: ["include"],
							libraryDirs: ["lib"],
							libraries: ["shapes"],
						},
						link: "shared",
					},
				},
			})};\n`,
		);
		const executed = cli(project, ["run", "--config", "shared.build.ts"]);
		expect(bindingResults(outputLines(executed.stdout))).toEqual(EXPECTED_RESULTS);
	}, 600_000);

	it.runIf(process.platform === "darwin")(
		"links the frameworks that pkg-config passes to the linker, weak ones as weak",
		() => {
			writeFileSync(
				path.join(project, "include/clock.h"),
				"double clock_epoch(void);\nint clock_types_known(void);\n",
			);
			writeFileSync(
				path.join(project, "src/clock.c"),
				`#include "clock.h"
#include <CoreFoundation/CoreFoundation.h>
#include <CoreServices/CoreServices.h>
double clock_epoch(void) { return kCFAbsoluteTimeIntervalSince1970; }
int clock_types_known(void) { return &kUTTypeImage != NULL; }
`,
			);
			const pkgConfig = path.join(project, "pkg-config");
			writeExecutableFixture(
				pkgConfig,
				`#!/bin/sh
case "$1" in
--modversion) echo 1.0;;
--cflags) echo;;
*) echo '-Wl,-framework,CoreFoundation -Wl,-weak_framework,CoreServices';;
esac
`,
			);
			writeFileSync(
				path.join(project, "clock.ts"),
				'import { clock_epoch, clock_types_known } from "maligator:ffi/clock";\nconsole.log(clock_epoch(), clock_types_known());\n',
			);
			writeFileSync(
				path.join(project, "clock.build.ts"),
				`export default ${JSON.stringify({
					entry: "clock.ts",
					ffi: {
						clock: {
							contract: "clock.ffi.ts",
							find: {
								pkgConfig: "clock",
								includeDirs: ["include"],
								sources: ["src/clock.c"],
							},
							link: "static",
						},
					},
				})};\n`,
			);
			writeFileSync(
				path.join(project, "clock.ffi.ts"),
				`export default ${JSON.stringify({ headers: ["clock.h"], find: [] })};\n`,
			);
			const built = cli(project, ["build", "--config", "clock.build.ts"], {
				...process.env,
				PKG_CONFIG: pkgConfig,
			});
			const program = outputLines(built.stdout).at(-1)!;
			const executed = spawnSync(program, [], { encoding: "utf-8" });
			expect(outputLines(executed.stdout), executed.stderr).toEqual(["978307200 1"]);
			const libraries = spawnSync("otool", ["-L", program], { encoding: "utf-8" }).stdout;
			expect(libraries).toMatch(/\/CoreFoundation \((?!.*\bweak\b)/);
			expect(libraries).toMatch(/\/CoreServices \(.*\bweak\b/);
		},
		300_000,
	);

	it("honors kept callbacks reached through another C library", () => {
		writeFileSync(
			path.join(project, "cross-library.build.ts"),
			`export default ${JSON.stringify({
				entry: "cross-library.ts",
				ffi: {
					shapes: { contract: "shapes.ffi.ts" },
					bridge: { contract: "bridge.ffi.ts" },
				},
			})};\n`,
		);
		const executed = cli(project, ["run", "--config", "cross-library.build.ts"]);
		expect(outputLines(executed.stdout)).toEqual([
			"bridge pin 6 TypeError 3 false",
			"bridge released 3 0",
			"bridge threw bridge failed",
		]);
	}, 300_000);
});
