import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { artifactDigest } from "../src/artifact-store.ts";
import { resolveBuildConfig } from "../src/build-config.ts";
import { runSemanticAnalysisForGraph } from "../src/compiler/frontend/analyze-module-graph.ts";
import { INTRINSIC_INSTALLERS } from "../src/compiler/frontend/engine-components.ts";
import { linkModules } from "../src/compiler/frontend/linker.ts";
import { buildModuleGraph } from "../src/compiler/frontend/module-graph.ts";
import { prepareWasmSource, wasmCompileOptions } from "../src/wasm-source.ts";

const root = path.resolve(import.meta.dirname, "..");
const config = resolveBuildConfig({
	engine: { eval: false, realms: false, temporal: false, intl: { enabled: false } },
});
const directories: Array<string> = [];

afterEach(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

function fixture(files: Record<string, string>) {
	const directory = mkdtempSync(path.join(os.tmpdir(), "mal-wasm-source-"));
	directories.push(directory);
	for (const name of ["src", "node_modules", "package.json"])
		symlinkSync(path.join(root, name), path.join(directory, name));
	for (const [name, source] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
		writeFileSync(path.join(directory, name), source);
	}
	return {
		directory,
		prepare: (entry = "entry.mjs") =>
			prepareWasmSource(directory, entry, config, path.join(directory, "cache")),
	};
}

describe("Wasm source cache identity", () => {
	it("shares identical module programs and emitted C across checkout paths", () => {
		const files = {
			"entry.mjs": 'import { value } from "./dep.mjs"; globalThis.value = () => value;',
			"dep.mjs": 'export const value = "portable";',
		};
		const first = fixture(files).prepare();
		const second = fixture(files).prepare();
		expect(second.sourceIdentity).toBe(first.sourceIdentity);
		expect(second.compilerHash).toBe(first.compilerHash);
		expect(second.producer).toBe(first.producer);
		expect(
			second.compile(() => {}).map((unit) => artifactDigest(unit.sourceChunks.join(""))),
		).toEqual(
			first.compile(() => {}).map((unit) => artifactDigest(unit.sourceChunks.join(""))),
		);
	});

	it("distinguishes entrypoints reaching the same module set", () => {
		const project = fixture({
			"a.mjs": 'import "./b.mjs"; globalThis.value = () => "a";',
			"b.mjs": 'import "./a.mjs"; globalThis.value = () => "b";',
		});
		expect(project.prepare("a.mjs").sourceIdentity).not.toBe(
			project.prepare("b.mjs").sourceIdentity,
		);
	});

	it("keeps observable import.meta URLs in identity and generated program data", () => {
		const files = { "entry.mjs": "globalThis.url = () => import.meta.url;" };
		const firstProject = fixture(files);
		const secondProject = fixture(files);
		const first = firstProject.prepare();
		const second = secondProject.prepare();
		expect(second.sourceIdentity).not.toBe(first.sourceIdentity);
		expect(
			second.compile(() => {}).map((unit) => artifactDigest(unit.sourceChunks.join(""))),
		).not.toEqual(
			first.compile(() => {}).map((unit) => artifactDigest(unit.sourceChunks.join(""))),
		);
	});

	it("refreshes package goals for unchanged source text between builds", () => {
		const files = {
			"entry.mjs": 'import "./dep/entry.js";',
			"dep/entry.js": "globalThis.value = 1;",
			"dep/package.json": '{"type":"module"}',
		};
		const project = fixture(files);
		const first = project.prepare();
		writeFileSync(
			path.join(project.directory, "dep/package.json"),
			'{"type":"commonjs"}',
		);
		const second = project.prepare();
		expect(second.sourceIdentity).not.toBe(first.sourceIdentity);
	});
});

describe("Wasm reactor capabilities", () => {
	it.each([
		["fetch", "globalThis.run = () => fetch('/items');"],
		["Buffer", "globalThis.run = () => globalThis['Buffer'];"],
		["process", "globalThis.run = () => typeof process;"],
		["setTimeout", "globalThis.run = () => setTimeout(() => {}, 0);"],
		["node:fs", "import 'node:fs';"],
		["node:test", "globalThis.run = () => import('node:test');"],
	])("diagnoses %s at compile time", (name, source) => {
		const project = fixture({ "entry.mjs": source });
		expect(() => project.prepare().compile(() => {})).toThrow(
			`Host API '${name}' is unavailable on wasm32-wasip1`,
		);
	});

	// The linker rejects host APIs before Core runs, so the check needs no full compile.
	it("links the explorer's embedded compiler without unavailable host APIs", () => {
		const graph = buildModuleGraph(
			path.join(root, "src/explorer/wasm-entry.mts"),
			wasmCompileOptions(root, config),
		);
		expect(() => linkModules(runSemanticAnalysisForGraph(graph))).not.toThrow();
	});

	it("links language components for computed global reads", () => {
		const project = fixture({
			"entry.mjs": "globalThis.read = (key) => globalThis[key];",
		});
		const units = project.prepare().compile(() => {});
		const installers = units.flatMap((unit) =>
			[...unit.sourceChunks.join("").matchAll(/\.installer = (\w+)/g)].map(
				(match) => match[1],
			),
		);
		expect(installers.sort()).toEqual(
			[
				...INTRINSIC_INSTALLERS,
				"mal_host_install_regexp",
				"mal_host_install_unicode_normalization",
			].sort(),
		);
	});
});
