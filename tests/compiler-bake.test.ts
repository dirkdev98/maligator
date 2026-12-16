import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { ensureCompilerArtifacts, ensureCompilerWire } from "../src/compiler-bake.ts";
import { stripCompactTypes } from "../src/compiler/frontend/compact-type-strip.ts";
import { buildModuleGraph } from "../src/compiler/frontend/module-graph.ts";
import { parseScript } from "../src/compiler/frontend/parser.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import { embeddedCompilerOptions } from "../src/compiler/pipeline/embedded-compiler-options.ts";
import { getPrimordialCatalog } from "../src/compiler/shared/primordial-catalog-data.ts";
import type {
	PrimordialNode,
	PrimordialValue,
} from "../src/compiler/shared/primordial-catalog-types.ts";
import { relativeImportCone } from "../src/source-import-cone.ts";

/**
 * The stripper module is keyed by name, not by import: it erases every compiler
 * source before a bake without the entrypoint ever importing it.
 */
const stripperModule = "compiler/frontend/compact-type-strip.ts";

function compilerFixture(meriyah = "7.1.0"): {
	root: string;
	sourceDirectory: string;
	entrypoint: string;
	stripper: string;
	parser: string;
} {
	const root = mkdtempSync(path.join(os.tmpdir(), "mal-compiler-source-"));
	const sourceDirectory = path.join(root, "src");
	const entrypoint = path.join(sourceDirectory, "entry.mts");
	const stripper = path.join(sourceDirectory, stripperModule);
	mkdirSync(path.dirname(stripper), { recursive: true });
	writeFileSync(
		entrypoint,
		'import { helper } from "./helper.ts";\nexport const compiler = helper;\n',
	);
	writeFileSync(path.join(sourceDirectory, "helper.ts"), "export const helper = 1;\n");
	writeFileSync(stripper, "export const stripCompactTypes = (source) => source;\n");
	const hostOptions = path.join(
		sourceDirectory,
		"compiler/pipeline/embedded-compiler-options.ts",
	);
	mkdirSync(path.dirname(hostOptions), { recursive: true });
	writeFileSync(hostOptions, "export const embeddedCompilerOptions = {};\n");
	writeFileSync(
		path.join(sourceDirectory, "compiler/frontend/parser-clone.ts"),
		"export const cloneParserData = value => value;\n",
	);
	writeFileSync(
		path.join(root, "package.json"),
		JSON.stringify({ dependencies: { meriyah } }),
	);
	const parserDirectory = path.join(root, "node_modules/meriyah");
	mkdirSync(parserDirectory, { recursive: true });
	writeFileSync(
		path.join(parserDirectory, "package.json"),
		JSON.stringify({
			name: "meriyah",
			type: "module",
			exports: "./index.mjs",
		}),
	);
	const parser = path.join(parserDirectory, "index.mjs");
	writeFileSync(parser, "export const parser = 1;\n");
	return { root, sourceDirectory, entrypoint, stripper, parser };
}

describe("compiler wire provisioning", () => {
	it.each(["portable", "native"])(
		"reuses the %s eval wire only for compatible catalog refreshes",
		(backend) => {
			const fixture = compilerFixture();
			const entrypoint = path.join(
				fixture.sourceDirectory,
				"compiler/pipeline/eval-compiler-entry.mts",
			);
			const shared = path.join(fixture.sourceDirectory, "compiler/shared");
			const catalogFile = path.join(shared, "primordial-catalog-data.ts");
			const nodes = getPrimordialCatalog().nodes as Array<PrimordialNode | null>;
			const newNode = (id: string, value: PrimordialValue): PrimordialNode => [
				id,
				-1,
				0,
				null,
				[["value", 0, value, -1, -1]],
				[],
			];
			const slot = nodes.length;
			try {
				mkdirSync(shared, { recursive: true });
				writeFileSync(entrypoint, 'import "../shared/primordial-catalog-data.ts";');
				writeFileSync(path.join(shared, "primordial-catalog-contract.ts"), "");
				let bakes = 0;
				const source = "21 * 2;";
				const program =
					backend === "native"
						? compileSemanticProgramToProgramImage(
								analyzeSourceAndRunSemanticAnalysis(
									source,
									"eval-compiler-fixture.js",
									parseScript(source, { strict: false }),
								),
							)
						: undefined;
				const input = {
					kind: "source" as const,
					sourceDirectory: fixture.sourceDirectory,
					entrypoint,
					cacheRoot: path.join(fixture.root, "cache"),
					bake: () => new Uint8Array([++bakes]),
					bakeProgram:
						program === undefined
							? undefined
							: () => {
									bakes++;
									return program;
								},
				};
				const refresh = (id: string, value: PrimordialValue) => {
					nodes[slot] = newNode(id, value);
					writeFileSync(catalogFile, `${JSON.stringify(nodes[slot])};`);
					return ensureCompilerWire(input);
				};
				const first = refresh("Fixture", ["runtime", "object"]);
				expect(refresh("Fixture", ["runtime", "symbol"])).toBe(first);
				const staticValue = refresh("Fixture", ["string", "symbol"]);
				expect(staticValue).not.toBe(first);
				expect(refresh("RenamedFixture", ["string", "symbol"])).not.toBe(staticValue);
				expect(bakes).toBe(3);
			} finally {
				nodes.length = slot;
				rmSync(fixture.root, { recursive: true, force: true });
			}
		},
	);

	it("rebakes source when pinned parser bytes change", () => {
		const fixture = compilerFixture();
		try {
			let count = 0;
			const input = {
				kind: "source" as const,
				sourceDirectory: fixture.sourceDirectory,
				entrypoint: fixture.entrypoint,
				cacheRoot: path.join(fixture.root, "cache"),
				bake: () => new Uint8Array([++count]),
			};
			const first = ensureCompilerWire(input);
			expect(ensureCompilerWire(input)).toBe(first);
			writeFileSync(fixture.parser, "export const parser = 2;\n");
			expect(ensureCompilerWire(input)).not.toBe(first);
			expect(count).toBe(2);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it.each([
		"compiler/pipeline/embedded-compiler-options.ts",
		"compiler/frontend/parser-clone.ts",
	])("invalidates cached wire when the private host dependency changes: %s", (file) => {
		const fixture = compilerFixture();
		try {
			let count = 0;
			const input = {
				kind: "source" as const,
				sourceDirectory: fixture.sourceDirectory,
				entrypoint: fixture.entrypoint,
				cacheRoot: path.join(fixture.root, "cache"),
				bake: () => new Uint8Array([++count]),
			};
			const first = ensureCompilerWire(input);
			writeFileSync(
				path.join(fixture.sourceDirectory, file),
				"export const changed = true;\n",
			);
			expect(ensureCompilerWire(input)).not.toBe(first);
			expect(count).toBe(2);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});
	it("rebuilds a portable wire when only the bootstrap producer's dependency changes", () => {
		const fixture = compilerFixture();
		try {
			const producer = path.join(fixture.sourceDirectory, "bootstrap.ts");
			const dependency = path.join(fixture.sourceDirectory, "encoder.ts");
			writeFileSync(producer, 'export * from "./encoder.ts";\n');
			writeFileSync(dependency, "export const encoder = 1;\n");
			const input = {
				kind: "source" as const,
				sourceDirectory: fixture.sourceDirectory,
				entrypoint: fixture.entrypoint,
				cacheRoot: path.join(fixture.root, "cache"),
				producer,
				bake: () => readFileSync(dependency),
			};
			expect(readFileSync(ensureCompilerWire(input), "utf8")).toBe(
				"export const encoder = 1;\n",
			);
			writeFileSync(dependency, "export const encoder = 2;\n");
			expect(readFileSync(ensureCompilerWire(input), "utf8")).toBe(
				"export const encoder = 2;\n",
			);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("uses the configured user cache for source bakes without an explicit cache root", () => {
		const fixture = compilerFixture();
		const cacheDirectory = path.join(fixture.root, "user-cache");
		const moduleUrl = pathToFileURL(path.resolve("src/compiler-bake.ts")).href;
		try {
			const wirePath = execFileSync(
				process.execPath,
				[
					"--input-type=module",
					"--eval",
					`
					import { ensureCompilerWire } from ${JSON.stringify(moduleUrl)};
					process.stdout.write(ensureCompilerWire({
						kind: "source",
						sourceDirectory: process.env.SOURCE_DIRECTORY,
						entrypoint: process.env.ENTRYPOINT,
						bake: () => new Uint8Array([77, 65, 76]),
					}));
					`,
				],
				{
					cwd: fixture.root,
					encoding: "utf8",
					env: {
						...process.env,
						MALIGATOR_CACHE_DIR: cacheDirectory,
						SOURCE_DIRECTORY: fixture.sourceDirectory,
						ENTRYPOINT: fixture.entrypoint,
					},
				},
			);
			const relative = path.relative(cacheDirectory, wirePath);
			expect(path.isAbsolute(relative)).toBe(false);
			expect(relative.startsWith(`..${path.sep}`)).toBe(false);
			expect(readFileSync(wirePath)).toEqual(Buffer.from([77, 65, 76]));
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("uses only the explicit source root, independent of cwd", () => {
		const fixture = compilerFixture();
		const cacheRoot = path.join(fixture.root, "wire-cache");
		const moduleUrl = pathToFileURL(path.resolve("src/compiler-bake.ts")).href;
		const script = `
			import { ensureCompilerWire } from ${JSON.stringify(moduleUrl)};
			process.stdout.write(ensureCompilerWire({
				kind: "source",
				sourceDirectory: process.env.SOURCE_DIRECTORY,
				entrypoint: process.env.ENTRYPOINT,
				cacheRoot: process.env.CACHE_ROOT,
				bake: () => new Uint8Array([77, 65, 76]),
			}));
		`;
		const invoke = (cwd: string): string =>
			execFileSync(process.execPath, ["--input-type=module", "--eval", script], {
				cwd,
				encoding: "utf-8",
				env: {
					...process.env,
					SOURCE_DIRECTORY: fixture.sourceDirectory,
					ENTRYPOINT: fixture.entrypoint,
					CACHE_ROOT: cacheRoot,
				},
			});
		const firstCwd = mkdtempSync(path.join(os.tmpdir(), "mal-compiler-cwd-a-"));
		const secondCwd = mkdtempSync(path.join(os.tmpdir(), "mal-compiler-cwd-b-"));

		expect(invoke(firstCwd)).toBe(invoke(secondCwd));
	});

	it("bakes lazily and invalidates dependency, entrypoint, and source identity", () => {
		const fixture = compilerFixture();
		const cacheRoot = path.join(fixture.root, "wire-cache");
		let bakeCount = 0;
		const sourceInput = () => ({
			kind: "source" as const,
			sourceDirectory: fixture.sourceDirectory,
			entrypoint: fixture.entrypoint,
			cacheRoot,
			bake: () => {
				bakeCount++;
				return new Uint8Array([bakeCount]);
			},
		});

		const first = ensureCompilerWire(sourceInput());
		expect(ensureCompilerWire(sourceInput())).toBe(first);
		expect(bakeCount).toBe(1);

		writeFileSync(
			path.join(fixture.root, "package.json"),
			JSON.stringify({ dependencies: { meriyah: "7.2.0" } }),
		);
		const dependencyChanged = ensureCompilerWire(sourceInput());
		expect(dependencyChanged).not.toBe(first);
		expect(bakeCount).toBe(2);

		writeFileSync(
			fixture.stripper,
			"export const stripCompactTypes = (source) => source.trim();\n",
		);
		const stripperChanged = ensureCompilerWire(sourceInput());
		expect(stripperChanged).not.toBe(dependencyChanged);

		writeFileSync(
			path.join(fixture.sourceDirectory, "helper.ts"),
			"export const helper = 2;\n",
		);
		const sourceChanged = ensureCompilerWire(sourceInput());
		expect(sourceChanged).not.toBe(stripperChanged);
		expect(bakeCount).toBe(4);

		writeFileSync(fixture.entrypoint, "export const compiler = 2;\n");
		const entrypointSourceChanged = ensureCompilerWire(sourceInput());
		expect(entrypointSourceChanged).not.toBe(sourceChanged);

		const alternateEntrypoint = path.join(fixture.sourceDirectory, "alternate.mts");
		writeFileSync(alternateEntrypoint, "export const compiler = 2;\n");
		const primaryWithAlternatePresent = ensureCompilerWire(sourceInput());
		expect(primaryWithAlternatePresent).toBe(entrypointSourceChanged);
		const entrypointChanged = ensureCompilerWire({
			...sourceInput(),
			entrypoint: alternateEntrypoint,
		});
		expect(entrypointChanged).not.toBe(primaryWithAlternatePresent);
		expect(bakeCount).toBe(6);
	});

	it("keys source bakes to the imported compiler cone", () => {
		const fixture = compilerFixture();
		const cacheRoot = path.join(fixture.root, "wire-cache");
		const unrelated = path.join(fixture.sourceDirectory, "unrelated.ts");
		writeFileSync(unrelated, "export const unrelated = 1;\n");
		let bakeCount = 0;
		const sourceInput = () => ({
			kind: "source" as const,
			sourceDirectory: fixture.sourceDirectory,
			entrypoint: fixture.entrypoint,
			cacheRoot,
			bake: () => new Uint8Array([++bakeCount]),
		});

		const first = ensureCompilerWire(sourceInput());
		writeFileSync(unrelated, "export const unrelated = 2;\n");
		expect(ensureCompilerWire(sourceInput())).toBe(first);
		expect(bakeCount).toBe(1);

		writeFileSync(
			path.join(fixture.sourceDirectory, "helper.ts"),
			'import { unrelated } from "./unrelated.ts";\nexport const helper = unrelated;\n',
		);
		const helperChanged = ensureCompilerWire(sourceInput());
		expect(helperChanged).not.toBe(first);
		writeFileSync(unrelated, "export const unrelated = 3;\n");
		expect(ensureCompilerWire(sourceInput())).not.toBe(helperChanged);
		expect(bakeCount).toBe(3);
	});

	it("records each source bake hit as the bake's last use", () => {
		const fixture = compilerFixture();
		const input = {
			kind: "source" as const,
			sourceDirectory: fixture.sourceDirectory,
			entrypoint: fixture.entrypoint,
			cacheRoot: path.join(fixture.root, "wire-cache"),
			bake: () => new Uint8Array([0x4d, 1]),
		};
		const record = path.join(path.dirname(ensureCompilerWire(input)), "artifact.json");
		const earlier = new Date(Date.now() - 86_400_000);
		utimesSync(record, earlier, earlier);

		ensureCompilerWire(input);

		expect(statSync(record).mtimeMs).toBeGreaterThan(earlier.getTime());
	});

	it("does not key source bakes to modules reached only through type imports", () => {
		const fixture = compilerFixture();
		const cacheRoot = path.join(fixture.root, "wire-cache");
		const types = path.join(fixture.sourceDirectory, "types.ts");
		writeFileSync(types, "export interface Shape { size: number }\n");
		writeFileSync(
			path.join(fixture.sourceDirectory, "helper.ts"),
			[
				'import type { Shape } from "./types.ts";',
				'export type { Shape as Exported } from "./types.ts";',
				"export const helper = (shape: Shape) => shape.size;",
				"",
			].join("\n"),
		);
		let bakeCount = 0;
		const sourceInput = () => ({
			kind: "source" as const,
			sourceDirectory: fixture.sourceDirectory,
			entrypoint: fixture.entrypoint,
			cacheRoot,
			bake: () => new Uint8Array([++bakeCount]),
		});

		const first = ensureCompilerWire(sourceInput());
		writeFileSync(types, "export interface Shape { size: number; name: string }\n");

		expect(ensureCompilerWire(sourceInput())).toBe(first);
		expect(bakeCount).toBe(1);
	});

	// Parsing the eval compiler's module graph grows with it and shares a busy runner.
	it("discovers the compiler-owned modules loaded by the eval compiler graph", () => {
		const sourceDirectory = path.resolve("src");
		const entrypoints = [
			"compiler/pipeline/eval-compiler-entry.mts",
			"compiler/frontend/compact-type-strip.ts",
			"compiler/pipeline/embedded-compiler-options.ts",
			"compiler/frontend/parser-clone.ts",
		];
		const manifest = path.join(
			mkdtempSync(path.join(os.tmpdir(), "mal-compiler-cone-")),
			"cone.json",
		);
		try {
			const keyed = new Set(
				relativeImportCone(sourceDirectory, entrypoints, manifest).map(([file]) => file),
			);
			const loaded = entrypoints.slice(0, 2).flatMap((entrypoint) => [
				...buildModuleGraph(path.join(sourceDirectory, entrypoint), {
					...embeddedCompilerOptions(sourceDirectory),
					stripTypes: stripCompactTypes,
					entryGoal: "module",
				}).modules.values(),
			]);
			const unkeyed = loaded
				.filter((module) => !module.host && !module.virtual)
				.map((module) => path.relative(sourceDirectory, module.path))
				.filter((file) => !file.startsWith("..") && !keyed.has(file));
			expect(loaded.length).toBeGreaterThan(100);
			expect(unkeyed).toEqual([]);
		} finally {
			rmSync(path.dirname(manifest), { recursive: true, force: true });
		}
	});

	it("deduplicates equivalent bytes and prebuilt content", () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "mal-compiler-content-"));
		const cacheRoot = path.join(root, "wire-cache");
		const bytes = new Uint8Array([0x4d, 0x41, 0x4c]);
		const firstPrebuilt = path.join(root, "first.malw");
		const secondPrebuilt = path.join(root, "second.malw");
		writeFileSync(firstPrebuilt, bytes);
		writeFileSync(secondPrebuilt, bytes);

		const fromBytes = ensureCompilerWire({ kind: "bytes", bytes, cacheRoot });
		const fromFirstPath = ensureCompilerWire({
			kind: "prebuilt",
			path: firstPrebuilt,
			cacheRoot,
		});
		const fromSecondPath = ensureCompilerWire({
			kind: "prebuilt",
			path: secondPrebuilt,
			cacheRoot,
		});

		expect(fromFirstPath).toBe(fromBytes);
		expect(fromSecondPath).toBe(fromBytes);
	});

	it("publishes and repairs a native companion without rebaking the wire separately", () => {
		const fixture = compilerFixture();
		const cacheRoot = path.join(fixture.root, "wire-cache");
		const nativeHostSource = path.join(
			fixture.sourceDirectory,
			"compiler",
			"native-host.ts",
		);
		writeFileSync(nativeHostSource, "export const nativeHost = 1;\n");
		const source = "function add(a, b) { return a + b; } add(20, 22);";
		const semantic = analyzeSourceAndRunSemanticAnalysis(
			source,
			"native-compiler-fixture.js",
			parseScript(source, { strict: false }),
		);
		const program = compileSemanticProgramToProgramImage(semantic);
		let programBakes = 0;
		const input = () => ({
			kind: "source" as const,
			sourceDirectory: fixture.sourceDirectory,
			entrypoint: fixture.entrypoint,
			cacheRoot,
			bake: () => {
				throw new Error("wire-only bake should not run");
			},
			bakeProgram: () => {
				programBakes++;
				return program;
			},
		});
		const portableWire = ensureCompilerWire({
			kind: "source",
			sourceDirectory: fixture.sourceDirectory,
			entrypoint: fixture.entrypoint,
			cacheRoot,
			bake: () => new Uint8Array([0x4d, 0x41, 0x4c]),
		});

		const first = ensureCompilerArtifacts(input());
		expect(first.wirePath).not.toBe(portableWire);
		expect(first.nativeSourcePaths.length).toBeGreaterThan(1);
		expect(programBakes).toBe(1);
		expect(ensureCompilerArtifacts(input())).toEqual(first);
		expect(programBakes).toBe(1);

		writeFileSync(first.nativeSourcePaths[1]!, "corrupt\n");
		const repaired = ensureCompilerArtifacts(input());
		expect(repaired.wirePath).toBe(first.wirePath);
		expect(readFileSync(repaired.nativeSourcePaths[1]!, "utf-8")).not.toBe("corrupt\n");
		expect(programBakes).toBe(2);

		writeFileSync(nativeHostSource, "export const nativeHost = 2;\n");
		expect(ensureCompilerArtifacts(input()).wirePath).not.toBe(first.wirePath);
		expect(programBakes).toBe(3);
	});

	it("replaces empty hits atomically and rejects empty wires", () => {
		const fixture = compilerFixture();
		const cacheRoot = path.join(fixture.root, "wire-cache");
		let bakeCount = 0;
		const input = {
			kind: "source" as const,
			sourceDirectory: fixture.sourceDirectory,
			entrypoint: fixture.entrypoint,
			cacheRoot,
			bake: () => {
				bakeCount++;
				return new Uint8Array([0x4d, bakeCount]);
			},
		};
		const wirePath = ensureCompilerWire(input);
		writeFileSync(wirePath, new Uint8Array());

		expect(ensureCompilerWire(input)).toBe(wirePath);
		expect(bakeCount).toBe(2);
		expect(readFileSync(wirePath)).toEqual(Buffer.from([0x4d, 2]));
		expect(
			readdirSync(path.dirname(wirePath)).filter((name) => name.startsWith(".publish-")),
		).toEqual([]);
		expect(() =>
			ensureCompilerWire({ kind: "bytes", bytes: new Uint8Array(), cacheRoot }),
		).toThrow("compiler wire must not be empty");
	});

	it("recovers content-addressed and source entries from digest corruption", () => {
		const fixture = compilerFixture();
		const cacheRoot = path.join(fixture.root, "wire-cache");
		const bytes = new Uint8Array([0x4d, 0x41, 0x4c]);
		const contentPath = ensureCompilerWire({ kind: "bytes", bytes, cacheRoot });
		writeFileSync(contentPath, new Uint8Array([1, 2, 3]));
		expect(ensureCompilerWire({ kind: "bytes", bytes, cacheRoot })).toBe(contentPath);
		expect(readFileSync(contentPath)).toEqual(Buffer.from(bytes));

		let bakeCount = 0;
		const sourceInput = () => ({
			kind: "source" as const,
			sourceDirectory: fixture.sourceDirectory,
			entrypoint: fixture.entrypoint,
			cacheRoot,
			bake: () => new Uint8Array([0x4d, ++bakeCount]),
		});
		const sourcePath = ensureCompilerWire(sourceInput());
		writeFileSync(sourcePath, new Uint8Array([9, 9]));
		expect(ensureCompilerWire(sourceInput())).toBe(sourcePath);
		expect(bakeCount).toBe(2);

		writeFileSync(path.join(path.dirname(sourcePath), "artifact.json"), "{}");
		expect(ensureCompilerWire(sourceInput())).toBe(sourcePath);
		expect(ensureCompilerWire(sourceInput())).toBe(sourcePath);
		expect(bakeCount).toBe(3);
	});
});
