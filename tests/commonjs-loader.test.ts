import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { hostInstallerSymbol } from "../src/compiler/frontend/host-modules.ts";
import { loadEntrypointAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-program.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";

const roots: Array<string> = [];

afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function fixture(files: Record<string, string>) {
	const root = mkdtempSync(path.join(tmpdir(), "maligator-cjs-loader-"));
	roots.push(root);
	for (const [relativePath, source] of Object.entries(files)) {
		const filePath = path.join(root, relativePath);
		mkdirSync(path.dirname(filePath), { recursive: true });
		writeFileSync(filePath, source);
	}
	return root;
}

describe("CommonJS loader lowering", () => {
	it.each([
		["escaped require", "globalThis.load = require;"],
		["eval-exposed require", "globalThis.load = eval('require');"],
	] as const)("omits the Node module installer for %s", (_name, source) => {
		const root = fixture({ "main.cjs": source });
		const program = loadEntrypointAndRunSemanticAnalysis(path.join(root, "main.cjs"), {
			buildConfig: resolveBuildConfig({}),
		});
		const image = compileSemanticProgramToProgramImage(program);
		expect(
			image.runtime.hostInstalls.some(
				({ installer }) => installer === hostInstallerSymbol("node:module"),
			),
		).toBe(false);
	});

	it("rejects top-level await in a synchronously required ES module graph", () => {
		const root = fixture({
			"main.cjs": `require("./dep.mjs");\n`,
			"dep.mjs": `await 0;\nexport default 1;\n`,
		});
		const program = loadEntrypointAndRunSemanticAnalysis(path.join(root, "main.cjs"));

		expect(() => compileSemanticProgramToProgramImage(program)).toThrow(
			/CommonJS cannot synchronously require an ES module graph with top-level await/,
		);
	});

	it("rejects cycles involving a synchronously required ES module", () => {
		const root = fixture({
			"main.cjs": `module.exports = require("./dep.mjs");\n`,
			"dep.mjs": `import main from "./main.cjs";\nexport default main;\n`,
		});
		const program = loadEntrypointAndRunSemanticAnalysis(path.join(root, "main.cjs"));

		expect(() => compileSemanticProgramToProgramImage(program)).toThrow(
			/CommonJS cannot synchronously require a cyclic ES module graph/,
		);
	});
});
