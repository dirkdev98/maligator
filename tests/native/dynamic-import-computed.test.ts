import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("matches Node when a subdirectory imports bundled files by computed specifiers", () => {
	const fixture = "tests/local/dynamic-import-computed.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-dynamic-import-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "dynamic-import-computed",
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted])
			for (const env of [{}, STRESS_ENV])
				expect(runToStdout(binary, { env })).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 300_000);

it("uses the import condition for a bundled package target and excludes computed-only files", () => {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-dynamic-package-"));
	try {
		const fixture = path.join(outDir, "main.mjs");
		const packageDir = path.join(outDir, "node_modules", "fictional-visitor");
		mkdirSync(packageDir, { recursive: true });
		const manifest = path.join(packageDir, "package.json");
		writeFileSync(
			manifest,
			JSON.stringify({
				exports: {
					".": { require: "./require.cjs", import: "./import.mjs" },
					"./extra": "./extra.mjs",
					"./recorded": "./import.mjs",
				},
			}),
		);
		writeFileSync(path.join(packageDir, "require.cjs"), "exports.name = 'require';");
		writeFileSync(path.join(packageDir, "import.mjs"), "export const name = 'import';");
		writeFileSync(
			fixture,
			`import "fictional-visitor/recorded";
const name = "fictional-visitor";
for (const specifier of [name, name + "/recorded", name + "/extra"]) {
	try {
		console.log((await import(specifier)).name);
	} catch (error) {
		console.log(error.code);
	}
}
`,
		);
		const expected = nodeReferenceOutput([fixture]);
		writeFileSync(path.join(packageDir, "extra.mjs"), "export const name = 'extra';");
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "dynamic-import-package",
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted])
			for (const env of [{}, STRESS_ENV])
				expect(runToStdout(binary, { env })).toBe(expected);
		renameSync(manifest, `${manifest}.moved`);
		for (const binary of [pair.compiled, pair.interpreted])
			for (const env of [{}, STRESS_ENV])
				expect(runToStdout(binary, { env })).toBe(
					"ERR_MODULE_NOT_FOUND\nimport\nERR_MODULE_NOT_FOUND\n",
				);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 300_000);
