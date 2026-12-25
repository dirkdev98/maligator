import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

function withPackage(run: (directory: string) => void): void {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "mal-package-errors-")));
	try {
		const packages = join(directory, "node_modules", "sealed");
		mkdirSync(packages, { recursive: true });
		writeFileSync(
			join(packages, "package.json"),
			JSON.stringify({
				exports: {
					".": 42,
					"./public": "./public.cjs",
					"./invalid": "../outside.cjs",
					"./segments": "./../outside.cjs",
					"./array": [false, "./absent.cjs"],
					"./missing": "./absent.cjs",
				},
			}),
		);
		writeFileSync(
			join(directory, "package.json"),
			JSON.stringify({ imports: { "#invalid": "../outside.cjs" } }),
		);
		run(directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

it("matches the errors caught by require, require.resolve and import()", () => {
	withPackage((outDir) => {
		for (const file of ["main.cjs", "dependency.cjs"])
			copyFileSync(
				join("tests/local/package-resolution-errors", file),
				join(outDir, file),
			);
		const fixture = join(outDir, "main.cjs");
		const expected = nodeReferenceOutput([fixture]);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			name: "node-package-resolution-errors",
			config: resolveBuildConfig({ engine: { eval: false, primordials: "mutable" } }),
		});
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary)).toBe(expected);
	});
});

it("names the package, its unexported subpath and the importer in a build error", () => {
	withPackage((outDir) => {
		const fixture = join(outDir, "static-import.mjs");
		writeFileSync(fixture, 'import "sealed/private";\n');
		expect(() =>
			buildNativeBinary({
				fixture,
				outDir,
				name: "unexported",
				config: resolveBuildConfig({ engine: { eval: false, primordials: "mutable" } }),
			}),
		).toThrow(
			/static-import\.mjs[^\n]*sealed\/private[^\n]*subpath '\.\/private'[^\n]*sealed\/package\.json/,
		);
	});
});

it("names the setting when the disk has the module but the program does not", () => {
	withPackage((outDir) => {
		const fixture = join(outDir, "computed.cjs");
		writeFileSync(join(outDir, "present.cjs"), "module.exports = 1;\n");
		writeFileSync(
			fixture,
			`const { createRequire } = require("node:module");
const request = [".", "present.cjs"].join("/");
const show = (error) => console.log(error.code, error.message.split("\\n")[0].replaceAll(__dirname, "<root>"));
try { require(request); } catch (error) { show(error); }
try { createRequire(__filename)(request); } catch (error) { show(error); }
import(request).catch(show);
`,
		);
		const binary = buildNativeBinary({
			fixture,
			outDir,
			name: "present-on-disk",
			config: resolveBuildConfig({ engine: { eval: false } }),
		});
		const advice =
			": the program does not contain it. Set engine.eval to load modules from the disk while it runs.";
		expect(runToStdout(binary).trimEnd().split("\n")).toEqual([
			`MODULE_NOT_FOUND Cannot find module './present.cjs'${advice}`,
			`MODULE_NOT_FOUND Cannot find module './present.cjs'${advice}`,
			`ERR_MODULE_NOT_FOUND Cannot find module '<root>/present.cjs' imported from <root>/computed.cjs${advice}`,
		]);
	});
});
