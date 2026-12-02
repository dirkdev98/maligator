import {
	mkdtempSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import {
	compilerConfigurationIdentity,
	compilerImplementationDigestForRoot,
	compilerProducerImplementationDigestForRoot,
} from "../src/compiler-cache-identity.ts";
import { walkDirectoryTree } from "../src/file-tree.ts";

const temporaryDirectories: Array<string> = [];

function compilerFixture(): {
	sourceRoot: string;
	cacheDirectory: string;
	parser: string;
} {
	const root = mkdtempSync(path.join(tmpdir(), "mal-compiler-identity-"));
	temporaryDirectories.push(root);
	const sourceRoot = path.join(root, "src");
	const cacheDirectory = path.join(root, "cache");
	mkdirSync(path.join(sourceRoot, "compiler"), { recursive: true });
	mkdirSync(path.join(sourceRoot, "testing"), { recursive: true });
	mkdirSync(path.join(sourceRoot, "platform"), { recursive: true });
	writeFileSync(
		path.join(sourceRoot, "platform", "catalog.ts"),
		"export const version = 1;\n",
	);
	writeFileSync(
		path.join(sourceRoot, "platform", "execution.ts"),
		"export const mode = 'run';\n",
	);
	writeFileSync(path.join(sourceRoot, "compiler", "compile.ts"), "export const n = 1;\n");
	writeFileSync(
		path.join(sourceRoot, "build-frontend-cache.ts"),
		'import { n } from "./compiler/compile.ts";\nexport const build = n;\n',
	);
	for (const file of ["node-root-compiler-worker.ts", "native-root-compiler-worker.ts"])
		writeFileSync(path.join(sourceRoot, file), "export const worker = 1;\n");
	writeFileSync(
		path.join(sourceRoot, "testing", "cache.ts"),
		'export const test = "test-only";\n',
	);
	writeFileSync(path.join(sourceRoot, "build-config-error.ts"), "export class E {}\n");
	writeFileSync(
		path.join(sourceRoot, "build-config-values.ts"),
		"export const defaultEval = false;\n",
	);
	writeFileSync(path.join(sourceRoot, "utils.ts"), "export const debug = false;\n");
	writeFileSync(
		path.join(root, "package.json"),
		`${JSON.stringify({ dependencies: { meriyah: "7.1.0" } })}\n`,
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
	return { sourceRoot, cacheDirectory, parser };
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("compiler cache identity", () => {
	it("tracks C model sources without requiring a JavaScript parser installation", () => {
		const fixture = compilerFixture();
		const directory = path.join(fixture.sourceRoot, "ffi");
		mkdirSync(directory);
		const source = path.join(directory, "model-cache.ts");
		writeFileSync(source, "export const model = 1;\n");
		const before = compilerProducerImplementationDigestForRoot(
			"ffi-header-model",
			fixture.sourceRoot,
			fixture.cacheDirectory,
		);
		rmSync(path.dirname(fixture.parser), { recursive: true });
		expect(
			compilerProducerImplementationDigestForRoot(
				"ffi-header-model",
				fixture.sourceRoot,
				fixture.cacheDirectory,
			),
		).toBe(before);
		writeFileSync(source, "export const model = 2;\n");
		expect(
			compilerProducerImplementationDigestForRoot(
				"ffi-header-model",
				fixture.sourceRoot,
				fixture.cacheDirectory,
			),
		).not.toBe(before);
	});
	it("invalidates FFI bindings when the JavaScript contract parser changes", () => {
		const fixture = compilerFixture();
		const directory = path.join(fixture.sourceRoot, "ffi");
		mkdirSync(directory);
		writeFileSync(path.join(directory, "library.ts"), "export const binding = 1;\n");
		const before = compilerProducerImplementationDigestForRoot(
			"ffi-binding",
			fixture.sourceRoot,
			fixture.cacheDirectory,
		);
		writeFileSync(fixture.parser, "export const parser = 2;\n");
		expect(
			compilerProducerImplementationDigestForRoot(
				"ffi-binding",
				fixture.sourceRoot,
				fixture.cacheDirectory,
			),
		).not.toBe(before);
	});
	it("invalidates compiler and producer identities when pinned parser bytes change", () => {
		const fixture = compilerFixture();
		const implementation = compilerImplementationDigestForRoot(
			fixture.sourceRoot,
			fixture.cacheDirectory,
		);
		const producer = compilerProducerImplementationDigestForRoot(
			"build-frontend",
			fixture.sourceRoot,
			fixture.cacheDirectory,
		);
		writeFileSync(fixture.parser, "export const parser = 2;\n");
		expect(
			compilerImplementationDigestForRoot(fixture.sourceRoot, fixture.cacheDirectory),
		).not.toBe(implementation);
		expect(
			compilerProducerImplementationDigestForRoot(
				"build-frontend",
				fixture.sourceRoot,
				fixture.cacheDirectory,
			),
		).not.toBe(producer);
	});

	it("ignores runner sources while invalidating compiler inputs", () => {
		const fixture = compilerFixture();
		const initial = compilerImplementationDigestForRoot(
			fixture.sourceRoot,
			fixture.cacheDirectory,
		);
		mkdirSync(path.join(fixture.sourceRoot, "test262"));
		writeFileSync(
			path.join(fixture.sourceRoot, "test262", "constants.ts"),
			"export const timeout = 30_000;\n",
		);
		expect(
			compilerImplementationDigestForRoot(fixture.sourceRoot, fixture.cacheDirectory),
		).toBe(initial);

		writeFileSync(
			path.join(fixture.sourceRoot, "build-config-values.ts"),
			"export const defaultEval = true;\n",
		);
		const changedConfig = compilerImplementationDigestForRoot(
			fixture.sourceRoot,
			fixture.cacheDirectory,
		);
		expect(changedConfig).not.toBe(initial);

		writeFileSync(
			path.join(fixture.sourceRoot, "compiler", "compile.ts"),
			"export const n = 200;\n",
		);
		expect(
			compilerImplementationDigestForRoot(fixture.sourceRoot, fixture.cacheDirectory),
		).not.toBe(changedConfig);
	});

	it("tracks every runtime source imported from outside the compiler tree", () => {
		const sourceRoot = path.resolve(import.meta.dirname, "../src");
		const compilerRoot = path.join(sourceRoot, "compiler");
		const externalSources = new Set<string>();
		walkDirectoryTree(compilerRoot, ({ fullPath, dirent }) => {
			if (!dirent.name.endsWith(".ts") && !dirent.name.endsWith(".mts")) return;
			const source = readFileSync(fullPath, "utf8");
			const specifiers = [
				...source.matchAll(
					/^\s*(?:import|export)\s+(?!type\b).*?\sfrom\s+["'](\.\.?\/[^"']+)["']/gm,
				),
				...source.matchAll(/^\s*import\s+["'](\.\.?\/[^"']+)["']/gm),
			].map((match) => match[1]!);
			for (const specifier of specifiers) {
				const imported = path.resolve(path.dirname(fullPath), specifier);
				if (!imported.startsWith(`${compilerRoot}${path.sep}`)) {
					externalSources.add(path.relative(sourceRoot, imported));
				}
			}
		});
		expect([...externalSources].sort()).toEqual([
			"build-config-error.ts",
			"build-config-values.ts",
			"platform/catalog.ts",
			"platform/execution.ts",
			"utils.ts",
		]);
	});

	it.each(["catalog.ts", "execution.ts"])(
		"invalidates cached compiler output after %s changes",
		(file) => {
			const fixture = compilerFixture();
			const initial = compilerImplementationDigestForRoot(
				fixture.sourceRoot,
				fixture.cacheDirectory,
			);
			writeFileSync(
				path.join(fixture.sourceRoot, "platform", file),
				"export const changed = true;\n",
			);
			expect(
				compilerImplementationDigestForRoot(fixture.sourceRoot, fixture.cacheDirectory),
			).not.toBe(initial);
		},
	);

	it("invalidates only a producer's transitive source cone", () => {
		const fixture = compilerFixture();
		const initial = compilerProducerImplementationDigestForRoot(
			"build-frontend",
			fixture.sourceRoot,
			fixture.cacheDirectory,
		);
		writeFileSync(
			path.join(fixture.sourceRoot, "testing", "cache.ts"),
			'export const test = "changed outside the build cone";\n',
		);
		expect(
			compilerProducerImplementationDigestForRoot(
				"build-frontend",
				fixture.sourceRoot,
				fixture.cacheDirectory,
			),
		).toBe(initial);

		writeFileSync(
			path.join(fixture.sourceRoot, "compiler", "compile.ts"),
			"export const n = 200;\n",
		);
		expect(
			compilerProducerImplementationDigestForRoot(
				"build-frontend",
				fixture.sourceRoot,
				fixture.cacheDirectory,
			),
		).not.toBe(initial);
	});

	it("preserves the digest of a cold producer when another producer scanned its inputs", () => {
		const { sourceRoot, cacheDirectory } = compilerFixture();
		writeFileSync(
			path.join(sourceRoot, "compiler", "compile.ts"),
			'export { version as n } from "../platform/catalog.ts";\n',
		);
		writeFileSync(
			path.join(sourceRoot, "testing", "cache.ts"),
			'export { n } from "../compiler/compile.ts";\n',
		);
		compilerProducerImplementationDigestForRoot(
			"build-frontend",
			sourceRoot,
			cacheDirectory,
		);

		const digest = (cache: string) =>
			compilerProducerImplementationDigestForRoot("test-frontend", sourceRoot, cache);
		const cold = (name: string) => digest(path.join(path.dirname(cacheDirectory), name));
		const shared = digest(cacheDirectory);
		expect(shared).toBe(cold("cold-before"));

		writeFileSync(
			path.join(sourceRoot, "platform", "catalog.ts"),
			"export const version = 20;\n",
		);
		const changed = digest(cacheDirectory);
		expect(changed).not.toBe(shared);
		expect(changed).toBe(cold("cold-after"));
	});

	it("tracks real imports through templates while ignoring type-only imports, documentation and stale manifests", () => {
		const fixture = compilerFixture();
		const source = [
			'import { n } from "./compiler/compile.ts";',
			'import type { Shape } from "./types.ts";',
			'import "./side.ts";',
			'export { value } from "./exported.ts";',
			'export const docs = `import "./missing-template.ts"; export { x } from "./missing-export.ts"; ${import("./dynamic.ts")}`;',
			'const quoted = "import(\\"./missing-string.ts\\")";',
			'const pattern = /import\\("\\.\\/missing-regex\\.ts"\\)/;',
			'// import "./missing-comment.ts";',
			'const object = { import: (value: string) => value }; object.import("./missing-property.ts");',
		].join("\n");
		writeFileSync(
			path.join(fixture.sourceRoot, "build-frontend-cache.ts"),
			`${source}\n`,
		);
		writeFileSync(
			path.join(fixture.sourceRoot, "types.ts"),
			"export type Shape = { count: 1 };\n",
		);
		for (const dependency of ["side.ts", "exported.ts", "dynamic.ts"]) {
			writeFileSync(
				path.join(fixture.sourceRoot, dependency),
				"export const value = 1;\n",
			);
		}
		const digest = () =>
			compilerProducerImplementationDigestForRoot(
				"build-frontend",
				fixture.sourceRoot,
				fixture.cacheDirectory,
			);
		let previous = digest();
		const manifestDirectory = path.join(fixture.cacheDirectory, "source-digests");
		const manifestPath = path.join(manifestDirectory, readdirSync(manifestDirectory)[0]!);
		const stale = JSON.parse(readFileSync(manifestPath, "utf8")) as {
			schema: number;
			entries: Record<string, { imports: Array<string> }>;
		};
		stale.schema = 1;
		stale.entries["build-frontend-cache.ts"]!.imports = ["./missing-stale.ts"];
		writeFileSync(manifestPath, `${JSON.stringify(stale)}\n`);
		expect(digest()).toBe(previous);
		writeFileSync(
			path.join(fixture.sourceRoot, "types.ts"),
			"export type Shape = { count: 2 };\n",
		);
		expect(digest()).toBe(previous);
		for (const dependency of ["side.ts", "exported.ts", "dynamic.ts"]) {
			writeFileSync(
				path.join(fixture.sourceRoot, dependency),
				"export const value = 2;\n",
			);
			const changed = digest();
			expect(changed, dependency).not.toBe(previous);
			previous = changed;
		}
	});

	it("projects exactly the configuration consumed before native emission", () => {
		const base = JSON.stringify(compilerConfigurationIdentity(resolveBuildConfig({})));
		const nativeOnly = resolveBuildConfig({
			entry: "src/main.ts",
			outputName: "application",
			engine: { intl: { features: ["collator"], languages: ["en"] } },
		});
		expect(JSON.stringify(compilerConfigurationIdentity(nativeOnly))).toBe(base);

		const frontendDimensions = [
			resolveBuildConfig({ modules: { aliases: { package: "./replacement.ts" } } }),
			resolveBuildConfig({ modules: { conditions: ["maligator"] } }),
			resolveBuildConfig({ engine: { primordials: "mutable" } }),
			resolveBuildConfig({ engine: { eval: true } }),
			resolveBuildConfig({ engine: { realms: true } }),
			resolveBuildConfig({ engine: { regexp: false } }),
			resolveBuildConfig({ engine: { temporal: true } }),
			resolveBuildConfig({ engine: { intl: { enabled: true } } }),
		];
		for (const config of frontendDimensions) {
			expect(JSON.stringify(compilerConfigurationIdentity(config))).not.toBe(base);
		}
		expect(
			JSON.stringify(
				compilerConfigurationIdentity(
					resolveBuildConfig({
						engine: { intl: { enabled: true, features: ["collator"] } },
					}),
				),
			),
		).not.toBe(
			JSON.stringify(
				compilerConfigurationIdentity(
					resolveBuildConfig({ engine: { intl: { enabled: true } } }),
				),
			),
		);
	});
});
