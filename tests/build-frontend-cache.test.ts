import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import {
	BuildCompilationSession,
	compileBuildFrontend,
} from "../src/build-frontend-cache.ts";
import type { CompiledBuildFrontend } from "../src/build-frontend-cache.ts";
import {
	BUILD_FRONTEND_DIRECTORY,
	LINKED_IMAGE_DIRECTORY,
} from "../src/cache-management.ts";
import { stripCompactTypes } from "../src/compiler/frontend/compact-type-strip.ts";
import { emitProgramTranslationUnits } from "../src/compiler/target/emit-program-image.ts";
import { deserializeRuntimeImage } from "../src/compiler/target/program-image-codec.ts";

function temporaryDirectory(): string {
	return mkdtempSync(path.join(tmpdir(), "mal-build-frontend-cache-"));
}

function write(file: string, source: string): void {
	writeFileSync(file, source);
}

/** A project whose entry imports the CommonJS package `located`; returns the entry. */
function interpretedPackageProject(directory: string, packageSource: string): string {
	const packageDirectory = path.join(directory, "node_modules/located");
	mkdirSync(packageDirectory, { recursive: true });
	write(path.join(directory, "package.json"), `{"type":"module"}\n`);
	write(path.join(packageDirectory, "package.json"), `{"main":"./index.js"}\n`);
	write(path.join(packageDirectory, "index.js"), packageSource);
	const entrypoint = path.join(directory, "entry.mjs");
	write(entrypoint, `import located from "located";\nconsole.log(located);\n`);
	return entrypoint;
}

function compileInterpretedProject(entrypoint: string, cacheDirectory: string) {
	return compileBuildFrontend({
		entrypoint,
		config: resolveBuildConfig({}),
		stripTypes: stripCompactTypes,
		stripperIdentity: "build-fragment-location-test",
		cacheDirectory,
		optimization: "development",
		relocatable: true,
		interpreted: true,
	});
}

function compile(
	entrypoint: string,
	cacheDirectory: string,
	session?: BuildCompilationSession,
	stripperIdentity = "build-frontend-cache-test",
) {
	return compileBuildFrontend({
		entrypoint,
		config: resolveBuildConfig({}),
		stripTypes: stripCompactTypes,
		stripperIdentity,
		cacheDirectory,
		session,
	});
}

/** The manifests of every cached frontend entry, in no particular order. */
function frontendManifests(cacheDirectory: string): Array<string> {
	const entries = path.join(cacheDirectory, BUILD_FRONTEND_DIRECTORY, "entries");
	return readdirSync(entries).flatMap((entrypoint) =>
		readdirSync(path.join(entries, entrypoint)).map((name) =>
			path.join(entries, entrypoint, name),
		),
	);
}

function storedFileStats(file: string) {
	const { size, mtimeMs, ctimeMs, ino, dev } = statSync(file);
	return { size, mtimeMs, ctimeMs, ino, dev };
}

// Root reads files regardless of their permissions.
const unprivileged = process.getuid?.() !== 0;

const artifactDamage = [
	{
		damage: "a wrong length",
		apply: (file: string) =>
			writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from([0])])),
	},
	{ damage: "no file", apply: (file: string) => rmSync(file) },
	{
		damage: "a directory in its place",
		apply: (file: string) => {
			rmSync(file);
			mkdirSync(file);
		},
	},
	...(unprivileged
		? [{ damage: "no read permission", apply: (file: string) => chmodSync(file, 0) }]
		: []),
];

/** Whether some native function of `compiled` carries a `kind` specialization region. */
function specializes(kind: string) {
	return (compiled: CompiledBuildFrontend) =>
		compiled.programImage.native.functions.some((fn) =>
			fn.specializations.some((region) => region.kind === kind),
		);
}

describe("normal build frontend cache", () => {
	it.each([
		{ previous: "missing", wasDirectory: false },
		{ previous: "a directory", wasDirectory: true },
	])("re-resolves a preferred file that was previously $previous", ({ wasDirectory }) => {
		const root = temporaryDirectory();
		try {
			const entrypoint = path.join(root, "entry.mjs");
			const preferred = path.join(root, "value");
			write(path.join(root, "package.json"), '{"type":"module"}\n');
			write(entrypoint, 'import { value } from "./importer.mjs"; console.log(value);\n');
			write(path.join(root, "importer.mjs"), 'export { value } from "./value";\n');
			write(`${preferred}.mjs`, 'export const value = "old";\n');
			if (wasDirectory) mkdirSync(preferred);
			const cacheDirectory = path.join(root, "cache");
			const session = new BuildCompilationSession();
			const before = compile(entrypoint, cacheDirectory, session);
			expect(before.dependencies).toContain(`${preferred}.mjs`);
			if (wasDirectory) rmSync(preferred, { recursive: true });
			write(preferred, 'export const value = "new";\n');
			const changed = compile(entrypoint, cacheDirectory, session);
			expect(changed.dependencies).toContain(preferred);
			expect(changed.wire).not.toEqual(before.wire);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("resolves changed package exports from a persisted importer", () => {
		const root = temporaryDirectory();
		try {
			const entrypoint = path.join(root, "entry.mjs");
			const cacheDirectory = path.join(root, "cache");
			const packageDirectory = path.join(root, "node_modules/example-dependency");
			mkdirSync(packageDirectory, { recursive: true });
			const manifest = path.join(packageDirectory, "package.json");
			const first = path.join(packageDirectory, "first.mjs");
			const second = path.join(packageDirectory, "second.mjs");
			write(entrypoint, 'import { value } from "./importer.mjs"; console.log(value);\n');
			write(
				path.join(root, "importer.mjs"),
				'export { value } from "example-dependency";\n',
			);
			write(first, 'export const value = "first";\n');
			write(second, 'export const value = "second";\n');
			write(manifest, '{"exports":"./first.mjs"}\n');
			expect(compile(entrypoint, cacheDirectory).dependencies).toContain(first);

			write(manifest, '{"exports":"./second.mjs"}\n');
			const edited = compile(entrypoint, cacheDirectory);
			expect(edited.dependencies).toContain(second);
			expect(edited.wire).toEqual(compile(entrypoint, path.join(root, "cold")).wire);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("refreshes import.meta.resolve when a retained importer's symlink is retargeted", () => {
		const root = temporaryDirectory();
		try {
			const entrypoint = path.join(root, "entry.mjs");
			const cacheDirectory = path.join(root, "cache");
			const session = new BuildCompilationSession();
			const link = path.join(root, "selected.mjs");
			write(entrypoint, 'import { url } from "./importer.mjs"; console.log(url);\n');
			write(
				path.join(root, "importer.mjs"),
				'export const url = import.meta.resolve("./selected.mjs");\n',
			);
			write(path.join(root, "first.mjs"), "export {};\n");
			write(path.join(root, "second.mjs"), "export {};\n");
			symlinkSync("first.mjs", link);
			const before = compile(entrypoint, cacheDirectory, session);

			rmSync(link);
			symlinkSync("second.mjs", link);
			const edited = compile(entrypoint, cacheDirectory, session);
			expect(edited.wire).not.toEqual(before.wire);
			expect(edited.wire).toEqual(compile(entrypoint, path.join(root, "cold")).wire);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each(["persisted", "retained"] as const)(
		"keeps a lazily loaded builtin after a leaf edit with %s module loads",
		(reuse) => {
			const root = temporaryDirectory();
			try {
				const entrypoint = path.join(root, "entry.mjs");
				const cacheDirectory = path.join(root, "cache");
				const session = reuse === "retained" ? new BuildCompilationSession() : undefined;
				const leaf = path.join(root, "revision.mjs");
				write(
					entrypoint,
					`import { load } from "./loader.mjs";
import { revision } from "./revision.mjs";
console.log(typeof load().test, revision);
`,
				);
				write(
					path.join(root, "loader.mjs"),
					'export const load = () => process.getBuiltinModule("node:test");\n',
				);
				write(leaf, "export const revision = 0;\n");
				const options = {
					entrypoint,
					config: resolveBuildConfig({ engine: { eval: false } }),
					stripTypes: stripCompactTypes,
					stripperIdentity: "build-frontend-cache-test",
					cacheDirectory,
					session,
				};
				compileBuildFrontend(options);

				write(leaf, "export const revision = 1;\n");
				session?.invalidate(leaf);
				const edited = compileBuildFrontend(options);

				expect(edited.moduleParses.hits).toBeGreaterThan(0);
				expect(
					deserializeRuntimeImage(edited.wire).sourceBuiltinProviders.map(({ id }) => id),
				).toContain("node:test");
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{
			evalEnabled: false,
			primordials: "locked",
			source: "console.log(42);\n",
			kind: "known",
		},
		{
			evalEnabled: true,
			primordials: "locked",
			source: 'console.log(eval("42"));\n',
			kind: "known",
		},
		{
			evalEnabled: true,
			primordials: "mutable",
			source: 'console.log(eval("42"));\n',
			kind: "unknown",
		},
	] as const)(
		"retains the $kind source closure with eval $evalEnabled and $primordials primordials on cache hits",
		({ evalEnabled, primordials, source, kind }) => {
			const root = temporaryDirectory();
			try {
				const entrypoint = path.join(root, "entry.mjs");
				write(entrypoint, source);
				const options = {
					entrypoint,
					cacheDirectory: path.join(root, "cache"),
					config: resolveBuildConfig({ engine: { eval: evalEnabled, primordials } }),
					stripTypes: stripCompactTypes,
					stripperIdentity: "cached-source-closure",
				};
				const cold = compileBuildFrontend(options);
				const warm = compileBuildFrontend(options);
				expect(cold.cache).toBe("miss");
				expect(warm.cache).toBe("hit");
				expect(cold.closure.sourceClosure.kind).toBe(kind);
				expect(warm.closure).toEqual(cold.closure);
				expect(warm.wire).toEqual(cold.wire);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it("restores the runtime wire, native translation units, and build report on a frontend cache hit", () => {
		const root = temporaryDirectory();
		try {
			const entrypoint = path.join(root, "entry.ts");
			write(path.join(root, "package.json"), `{"type":"module"}\n`);
			write(path.join(root, "answer.ts"), `export const answer: number = 42;\n`);
			write(entrypoint, `import { answer } from "./answer.ts";\nconsole.log(answer);\n`);
			const options = {
				entrypoint,
				cacheDirectory: path.join(root, "cache"),
				config: resolveBuildConfig({}),
				stripperIdentity: "build-frontend-cache-test",
			};
			const cold = compileBuildFrontend({ ...options, stripTypes: stripCompactTypes });
			const warm = compileBuildFrontend({
				...options,
				stripTypes(_source, file) {
					throw new Error(`Cache hit reparsed ${file}`);
				},
			});

			expect(warm.cache).toBe("hit");
			expect(warm.wire).toEqual(cold.wire);
			expect(emitProgramTranslationUnits(warm.programImage)).toEqual(
				emitProgramTranslationUnits(cold.programImage),
			);
			expect(warm.runtimeArtifacts).toEqual(cold.runtimeArtifacts);
			expect(warm.imageStats).toEqual(cold.imageStats);
			expect(cold.optimizationDetails?.length).toBeGreaterThan(0);
			expect(warm.optimizationDetails).toEqual(cold.optimizationDetails);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("provides an optimization plan for profiling with instrumentation off by default", () => {
		const root = temporaryDirectory();
		const cacheDirectory = path.join(root, "cache");
		const entrypoint = path.join(root, "entry.mjs");
		write(path.join(root, "package.json"), `{"type":"module"}\n`);
		write(entrypoint, `export const answer = 42;\n`);
		const compiled = compileBuildFrontend({
			entrypoint,
			config: resolveBuildConfig({}),
			stripTypes: stripCompactTypes,
			stripperIdentity: "build-frontend-cache-test",
			cacheDirectory,
			forceCompile: true,
			profile: true,
		});

		expect(compiled.optimizationReport?.instrumentation).toBe("off");
		expect(compiled.optimizationPlan).toBeDefined();
	});

	it("collects full optimizer diagnostics only when requested", () => {
		const root = temporaryDirectory();
		const entrypoint = path.join(root, "entry.mjs");
		write(path.join(root, "package.json"), `{"type":"module"}\n`);
		write(entrypoint, `export const answer = 42;\n`);
		const compiled = compileBuildFrontend({
			entrypoint,
			config: resolveBuildConfig({}),
			stripTypes: stripCompactTypes,
			stripperIdentity: "build-frontend-cache-instrumentation-test",
			cacheDirectory: path.join(root, "cache"),
			forceCompile: true,
			coreInstrumentation: "full",
		});

		expect(compiled.optimizationReport?.instrumentation).toBe("full");
		expect(compiled.optimizationReport?.phases.length).toBeGreaterThan(0);
		expect(compiled.optimizationReport?.passes.length).toBeGreaterThan(0);
	});

	it("does not turn instrumentation on for an optimization callback", () => {
		const root = temporaryDirectory();
		const entrypoint = path.join(root, "entry.mjs");
		write(path.join(root, "package.json"), `{"type":"module"}\n`);
		write(entrypoint, `export const answer = 42;\n`);
		let instrumentation: string | undefined;
		compileBuildFrontend({
			entrypoint,
			config: resolveBuildConfig({}),
			stripTypes: stripCompactTypes,
			stripperIdentity: "build-frontend-cache-callback-test",
			cacheDirectory: path.join(root, "cache"),
			forceCompile: true,
			afterCoreOptimization(_program, _context, report) {
				instrumentation = report.instrumentation;
			},
		});

		expect(instrumentation).toBe("off");
	});

	it("separates cache entries by module aliases", () => {
		const root = temporaryDirectory();
		const cacheDirectory = path.join(root, "cache");
		const entrypoint = path.join(root, "entry.mjs");
		write(path.join(root, "package.json"), `{"type":"module"}\n`);
		write(path.join(root, "first.mjs"), `export const answer = 1;\n`);
		write(path.join(root, "second.mjs"), `export const answer = 2;\n`);
		write(entrypoint, `import { answer } from "answer";\nconsole.log(answer);\n`);
		const run = (target: string) =>
			compileBuildFrontend({
				entrypoint,
				config: resolveBuildConfig({
					modules: { aliases: { answer: target } },
				}),
				stripTypes: stripCompactTypes,
				stripperIdentity: "build-frontend-cache-test",
				cacheDirectory,
			});

		expect(run("./first.mjs").cache).toBe("miss");
		expect(run("./first.mjs").cache).toBe("hit");
		expect(run("./second.mjs").cache).toBe("miss");
	});

	it("keeps a profiled compile out of the unprofiled cache entry", () => {
		const root = temporaryDirectory();
		const cacheDirectory = path.join(root, "cache");
		const entrypoint = path.join(root, "entry.mjs");
		write(path.join(root, "package.json"), `{"type":"module"}\n`);
		write(
			entrypoint,
			`function sum(values) {
				let total = 0;
				for (let i = 0; i < values.length; i++) total += values[i] * 2;
				return total;
			}
			console.log(sum(new Float64Array([1, 2, 3])));\n`,
		);
		const profiled = compileBuildFrontend({
			entrypoint,
			config: resolveBuildConfig({}),
			stripTypes: stripCompactTypes,
			stripperIdentity: "build-frontend-cache-test",
			cacheDirectory,
			profile: true,
		});
		expect(profiled.fragmentCompilerArtifacts).toBeUndefined();
		const plain = compile(entrypoint, cacheDirectory);
		expect(plain.cache).toBe("miss");
		expect(plain.fragmentCompilerArtifacts).toHaveLength(1);
		expect(
			plain.programImage.native.functions.some(
				(fn) => (fn.storage?.numericLoopRegions.length ?? 0) > 0,
			),
		).toBe(true);
		expect(compile(entrypoint, cacheDirectory).cache).toBe("hit");
	});

	it.each([false, true])(
		"preserves source identities in repeated profiles with relocatable compilation %s",
		(relocatable) => {
			const root = temporaryDirectory();
			try {
				const entrypoint = path.join(root, "entry.mjs");
				write(
					entrypoint,
					"function read(object) { return object.value; } read(globalThis);\n",
				);
				const options = {
					entrypoint,
					cacheDirectory: path.join(root, "cache"),
					config: resolveBuildConfig({}),
					stripTypes: stripCompactTypes,
					stripperIdentity: "build-frontend-cache-test",
					optimization: "development" as const,
					profile: true,
					relocatable,
				};
				const cold = compileBuildFrontend(options);
				const repeated = compileBuildFrontend(options);
				for (const compiled of [cold, repeated]) {
					expect(
						compiled.programImage.diagnostics.sourceCallSites?.length,
					).toBeGreaterThan(0);
					expect(
						compiled.programImage.diagnostics.profileFunctions?.some(
							(origin) => origin !== undefined,
						),
					).toBe(true);
					expect(compiled.programImage.profiling?.sites.length).toBeGreaterThan(0);
				}
				expect(repeated.programImage.diagnostics).toEqual(cold.programImage.diagnostics);
				expect(repeated.wire).toEqual(cold.wire);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it("stores and replays structured primordial diagnostics", () => {
		const root = temporaryDirectory();
		const cacheDirectory = path.join(root, "cache");
		const entrypoint = path.join(root, "entry.js");
		write(entrypoint, `Math.extra = 1;\n`);

		const cold = compile(entrypoint, cacheDirectory);
		const warm = compile(entrypoint, cacheDirectory);
		expect(cold.cache).toBe("miss");
		expect(warm.cache).toBe("hit");
		expect(cold.diagnostics).toHaveLength(1);
		expect(cold.diagnostics[0]?.code).toBe("primordial.mutation");
		expect(warm.diagnostics).toEqual(cold.diagnostics);
	});

	it("invalidates a changed wire identity before exposing a lazy artifact handle", () => {
		const root = temporaryDirectory();
		const cacheDirectory = path.join(root, "cache");
		const entrypoint = path.join(root, "entry.ts");
		write(path.join(root, "package.json"), `{"type":"module"}\n`);
		write(entrypoint, `console.log(42);\n`);

		const cold = compile(entrypoint, cacheDirectory);
		const warm = compile(entrypoint, cacheDirectory);
		expect(warm.cache).toBe("hit");
		const artifact = warm.runtimeArtifacts[0]!;
		const times = statSync(artifact.path);
		writeFileSync(artifact.path, new Uint8Array(artifact.size));
		utimesSync(artifact.path, times.atime, times.mtime);

		const repaired = compile(entrypoint, cacheDirectory);
		expect(repaired.cache).toBe("miss");
		expect(repaired.wire).toEqual(cold.wire);
	});

	it.each(artifactDamage)(
		"recompiles over a runtime artifact with $damage",
		({ apply }) => {
			const root = temporaryDirectory();
			try {
				const cacheDirectory = path.join(root, "cache");
				const entrypoint = path.join(root, "entry.mjs");
				write(entrypoint, `console.log(42);\n`);
				const cold = compile(entrypoint, cacheDirectory);
				apply(cold.runtimeArtifacts[0]!.path);

				const repaired = compile(entrypoint, cacheDirectory);
				expect(repaired.cache).toBe("miss");
				expect(repaired.wire).toEqual(cold.wire);
				expect(compile(entrypoint, cacheDirectory).cache).toBe("hit");
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{
			kind: "runtime wire bytes",
			target: (frontend: CompiledBuildFrontend) => frontend.runtimeArtifacts[0]!.path,
			read: (frontend: CompiledBuildFrontend) => frontend.wire,
		},
		{
			kind: "runtime wire paths",
			target: (frontend: CompiledBuildFrontend) => frontend.runtimeArtifacts[0]!.path,
			read: (frontend: CompiledBuildFrontend) =>
				readFileSync(frontend.runtimeArtifacts[0]!.path),
		},
		{
			kind: "compiler fragment paths",
			target: (frontend: CompiledBuildFrontend) =>
				frontend.fragmentCompilerArtifacts![0]!.path,
			read: (frontend: CompiledBuildFrontend) =>
				readFileSync(frontend.fragmentCompilerArtifacts![0]!.path),
		},
	])("recomputes when corruption is discovered reading $kind", ({ target, read }) => {
		const root = temporaryDirectory();
		try {
			const cacheDirectory = path.join(root, "cache");
			const entrypoint = path.join(root, "entry.mjs");
			write(entrypoint, "console.log('cached frontend');\n");
			const original = compile(entrypoint, cacheDirectory);
			const expected = read(original);
			const cached = compile(entrypoint, cacheDirectory);
			expect(cached.cache).toBe("hit");
			const file = target(original);
			writeFileSync(file, Buffer.alloc(statSync(file).size));

			expect(read(cached)).toEqual(expected);
			expect(cached.cache).toBe("miss");
			expect(compile(entrypoint, cacheDirectory).cache).toBe("hit");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("recomputes a compiler image whose recorded stat still matches when its bytes are read", () => {
		const root = temporaryDirectory();
		try {
			const cacheDirectory = path.join(root, "cache");
			const entrypoint = path.join(root, "entry.mjs");
			write(entrypoint, "console.log('cached compiler image');\n");
			const original = compile(entrypoint, cacheDirectory);
			const [file] = frontendManifests(cacheDirectory);
			const { path: artifact, size } = original.fragmentCompilerArtifacts![0]!;
			writeFileSync(artifact, Buffer.alloc(size));
			const stats = storedFileStats(artifact);
			const manifest = JSON.parse(readFileSync(file!, "utf8")) as {
				compilerArtifact: object;
				fragmentCompilerArtifacts: Array<object>;
			};
			// Model corruption below the filesystem layer, where all recorded stats still match.
			for (const identity of [
				manifest.compilerArtifact,
				...manifest.fragmentCompilerArtifacts,
			])
				Object.assign(identity, stats);
			writeFileSync(file!, JSON.stringify(manifest));

			const cached = compile(entrypoint, cacheDirectory);
			expect(cached.wire).toEqual(original.wire);
			expect(cached.cache).toBe("hit");
			expect(cached.programImage.runtime).toEqual(original.programImage.runtime);
			expect(cached.cache).toBe("miss");
			expect(compile(entrypoint, cacheDirectory).cache).toBe("hit");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each(["runtime", "compiler"] as const)(
		"recomputes when a cached worker's %s image is corrupt at consumption",
		(kind) => {
			const root = temporaryDirectory();
			try {
				const cacheDirectory = path.join(root, "cache");
				const entrypoint = path.join(root, "entry.mjs");
				write(
					entrypoint,
					`
					import { Worker } from "node:worker_threads";
					new Worker(new URL("./worker.mjs", import.meta.url));
				`,
				);
				write(path.join(root, "worker.mjs"), "console.log('cached worker');\n");
				const original = compile(entrypoint, cacheDirectory);
				const read = (frontend: CompiledBuildFrontend) => {
					const worker = frontend.workerImages[0]!;
					return kind === "runtime" ? worker.wire : worker.image.runtime;
				};
				const expected = read(original);
				const [manifest] = frontendManifests(cacheDirectory);
				const { workerArtifacts } = JSON.parse(readFileSync(manifest!, "utf8")) as {
					workerArtifacts: Array<Record<typeof kind, { path: string; size: number }>>;
				};
				const cached = compile(entrypoint, cacheDirectory);
				expect(cached.cache).toBe("hit");
				const { path: file, size } = workerArtifacts[0]![kind];
				writeFileSync(file, Buffer.alloc(size));

				expect(read(cached)).toEqual(expected);
				expect(cached.cache).toBe("miss");
				expect(compile(entrypoint, cacheDirectory).cache).toBe("hit");
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it("keeps artifacts an unparsable manifest shares with a healthy entry", () => {
		const root = temporaryDirectory();
		try {
			const cacheDirectory = path.join(root, "cache");
			const entrypoint = path.join(root, "entry.mjs");
			write(entrypoint, `console.log(42);\n`);
			// Only the cache identity differs, so both entries name the same artifacts.
			compile(entrypoint, cacheDirectory, undefined, "damaged");
			const [damaged] = frontendManifests(cacheDirectory);
			const healthy = compile(entrypoint, cacheDirectory, undefined, "healthy");
			writeFileSync(damaged!, readFileSync(damaged!, "utf8").slice(0, 100));

			expect(compile(entrypoint, cacheDirectory, undefined, "damaged").cache).toBe(
				"miss",
			);
			const restored = compile(entrypoint, cacheDirectory, undefined, "healthy");
			expect(restored.cache).toBe("hit");
			expect(restored.wire).toEqual(healthy.wire);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("recompiles a cached worker whose runtime artifact descriptor is missing", () => {
		const root = temporaryDirectory();
		try {
			const cacheDirectory = path.join(root, "cache");
			const entrypoint = path.join(root, "entry.mjs");
			write(
				entrypoint,
				`import { Worker } from "node:worker_threads";
new Worker(new URL("./worker.mjs", import.meta.url));\n`,
			);
			write(path.join(root, "worker.mjs"), `console.log("worker");\n`);
			const cold = compile(entrypoint, cacheDirectory);
			const expected = cold.workerImages[0]!.wire;
			const [manifest] = frontendManifests(cacheDirectory);
			const record = JSON.parse(readFileSync(manifest!, "utf8")) as {
				workerArtifacts: Array<{ runtime: unknown }>;
			};
			record.workerArtifacts[0]!.runtime = null;
			writeFileSync(manifest!, JSON.stringify(record));

			const recompiled = compile(entrypoint, cacheDirectory);
			expect(recompiled.cache).toBe("miss");
			expect(recompiled.workerImages[0]!.wire).toEqual(expected);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([
		{
			retained: "literal template storage",
			source: readFileSync(path.resolve("tests/local/literal-template.js"), "utf-8"),
			optimized: (compiled: CompiledBuildFrontend) =>
				compiled.programImage.native.functions.some(
					(fn) => (fn.storage?.arrayInitializations.length ?? 0) > 0,
				),
		},
		{
			retained: "String.split projection regions",
			source: `function project(value) {
				const fields = value.split(";");
				return fields[1] + fields[0] + fields.length;
			}
			globalThis.project = project;
			globalThis.result = project("alpha;beta");\n`,
			optimized: specializes("string-split-projection"),
		},
		{
			retained: "indexed-length loops inside exception handlers",
			source: `function frame(name, action) {
				try {
					return action();
				} catch (error) {
					return error.stack.split("\\n").find((text) => text.includes(name));
				}
			}
			globalThis.result = frame("at", () => { throw new Error("failed"); });\n`,
			engine: { primordials: "locked", eval: false, realms: false } as const,
			optimized: specializes("indexed-length-loop"),
		},
		{
			retained: "RegExp.exec projection regions",
			source: `function parse(regexp, value) {
				const match = regexp.exec(value);
				if (match === null) return -1;
				return Number(match[1]);
			}
			globalThis.result = parse(/([0-9]+)/, "42");\n`,
			optimized: specializes("regexp-exec-projection"),
		},
		{
			retained: "String.slice Number regions",
			source: `function parse(value) { return Number(value.slice(1)); }
			globalThis.parse = parse;
			globalThis.result = parse("x42");\n`,
			optimized: specializes("string-span"),
		},
		{
			retained: "RegExp iterator projection regions",
			source: `function total(value, regexp) {
				let sum = 0;
				for (const match of value.matchAll(regexp)) sum += Number(match[1]);
				return sum;
			}
			globalThis.result = total("1 2 3", /([0-9]+)/g);\n`,
			optimized: specializes("regexp-iterator-projection"),
		},
		{
			retained: "fresh dense indexed-fill reserves",
			source: `function fill() { const array = []; for (let i = 0; i < 1000; i++) array[i] = i; return array; }
			globalThis.result = fill().length;\n`,
			// The reserve leaves no structured fact in the image, only its runtime call.
			optimized: (compiled: CompiledBuildFrontend) =>
				emitProgramTranslationUnits(compiled.programImage).some((unit) =>
					unit.sourceChunks
						.join("")
						.includes("mal_vm_try_fresh_dense_indexed_fill_reserve"),
				),
		},
	])("retains $retained across a frontend cache hit", ({ source, engine, optimized }) => {
		const root = temporaryDirectory();
		try {
			const entrypoint = path.join(root, "entry.js");
			write(path.join(root, "package.json"), `{"type":"module"}\n`);
			write(entrypoint, source);
			const options = {
				entrypoint,
				config: resolveBuildConfig(engine === undefined ? {} : { engine }),
				stripTypes: stripCompactTypes,
				stripperIdentity: "build-frontend-cache-test",
				cacheDirectory: path.join(root, "cache"),
			};

			const cold = compileBuildFrontend(options);
			const warm = compileBuildFrontend(options);

			expect(cold.cache).toBe("miss");
			expect(warm.cache).toBe("hit");
			expect(optimized(cold)).toBe(true);
			expect(emitProgramTranslationUnits(warm.programImage)).toEqual(
				emitProgramTranslationUnits(cold.programImage),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("invalidates changed sources and package-resolution inputs", () => {
		const root = temporaryDirectory();
		const cacheDirectory = path.join(root, "cache");
		const entrypoint = path.join(root, "entry.ts");
		const dependency = path.join(root, "answer.ts");
		const packagePath = path.join(root, "package.json");
		write(packagePath, `{"type":"module"}\n`);
		write(dependency, `export const answer = 42;\n`);
		write(entrypoint, `import { answer } from "./answer.ts";\nvoid answer;\n`);

		expect(compile(entrypoint, cacheDirectory).cache).toBe("miss");
		expect(compile(entrypoint, cacheDirectory).cache).toBe("hit");

		write(dependency, `export const answer = 43;\n`);
		expect(compile(entrypoint, cacheDirectory).cache).toBe("miss");
		expect(compile(entrypoint, cacheDirectory).cache).toBe("hit");

		write(packagePath, `{"type":"module","private":true}\n`);
		expect(compile(entrypoint, cacheDirectory).cache).toBe("miss");
	});

	it.each([
		{ mode: "a one-shot command", retained: false },
		{ mode: "a watched session", retained: true },
	])("re-resolves an import whose resolved file is deleted in $mode", ({ retained }) => {
		const root = temporaryDirectory();
		try {
			const entrypoint = path.join(root, "entry.mjs");
			const first = path.join(root, "value.js");
			const fallback = path.join(root, "value.ts");
			write(path.join(root, "package.json"), '{"type":"module"}\n');
			write(entrypoint, 'import { value } from "./value"; console.log(value);\n');
			write(first, 'export const value = "first";\n');
			write(fallback, 'export const value = "fallback";\n');
			const cacheDirectory = path.join(root, "cache");
			const session = retained ? new BuildCompilationSession() : undefined;
			const before = compile(entrypoint, cacheDirectory, session);
			expect(before.dependencies).toContain(first);

			rmSync(first);
			session?.invalidate(first);
			const after = compile(entrypoint, cacheDirectory, session);
			expect(after.cache).toBe("miss");
			expect(after.dependencies).toContain(fallback);
			expect(after.wire).not.toEqual(before.wire);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("recompiles a watched build after its package link is retargeted", () => {
		const root = temporaryDirectory();
		try {
			const entrypoint = path.join(root, "entry.mjs");
			const link = path.join(root, "node_modules/linked");
			write(path.join(root, "package.json"), '{"type":"module"}\n');
			write(entrypoint, 'import linked from "linked"; console.log(linked);\n');
			for (const target of ["first", "second"]) {
				mkdirSync(path.join(root, "links", target), { recursive: true });
				write(
					path.join(root, "links", target, "package.json"),
					'{"type":"module","exports":"./index.js"}\n',
				);
				write(
					path.join(root, "links", target, "index.js"),
					`export default "${target}";\n`,
				);
			}
			mkdirSync(path.dirname(link));
			symlinkSync("../links/first", link);
			const cacheDirectory = path.join(root, "cache");
			const session = new BuildCompilationSession();
			const before = compile(entrypoint, cacheDirectory, session);

			rmSync(link);
			symlinkSync("../links/second", link);
			session.invalidate(link);
			const after = compile(entrypoint, cacheDirectory, session);
			expect(after.cache).toBe("miss");
			expect(after.wire).not.toEqual(before.wire);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("invalidates a retained build when a platform module's bytes change", () => {
		const root = temporaryDirectory();
		try {
			const entrypoint = path.join(root, "entry.mjs");
			const platformSourceRoot = path.join(root, "platform");
			const source = path.join(platformSourceRoot, "fs", "runtime.ts");
			mkdirSync(path.dirname(source), { recursive: true });
			write(entrypoint, 'import { file } from "maligator:fs"; console.log(file());\n');
			write(source, 'export function file() { return "before"; }\n');
			const options = {
				entrypoint,
				platformSourceRoot,
				config: resolveBuildConfig({}),
				stripTypes: stripCompactTypes,
				stripperIdentity: "platform-source-edit",
				cacheDirectory: path.join(root, "cache"),
				session: new BuildCompilationSession(),
			};
			const before = compileBuildFrontend(options).wire;
			expect(compileBuildFrontend(options).cache).toBe("hit");

			write(source, 'export function file() { return "edited"; }\n');
			const changed = compileBuildFrontend(options);
			expect(changed.cache).toBe("miss");
			expect(changed.wire).not.toEqual(before);
			expect(compileBuildFrontend(options).cache).toBe("hit");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("invalidates a build when a text or bytes import's file changes", () => {
		const root = temporaryDirectory();
		try {
			const cacheDirectory = path.join(root, "cache");
			const entrypoint = path.join(root, "entry.mjs");
			const text = path.join(root, "message.txt");
			const bytes = path.join(root, "blob.bin");
			write(path.join(root, "package.json"), `{"type":"module"}\n`);
			write(text, "first\n");
			writeFileSync(bytes, new Uint8Array([0xff, 0x00, 0x80]));
			write(
				entrypoint,
				`import message from "./message.txt" with { type: "text" };
import blob from "./blob.bin" with { type: "bytes" };
console.log(message, blob.length);
`,
			);

			const first = compile(entrypoint, cacheDirectory);
			expect(first.cache).toBe("miss");
			expect(compile(entrypoint, cacheDirectory).cache).toBe("hit");

			write(text, "second\n");
			const edited = compile(entrypoint, cacheDirectory);
			expect(edited.cache).toBe("miss");
			expect(edited.wire).not.toEqual(first.wire);
			expect(compile(entrypoint, cacheDirectory).cache).toBe("hit");

			writeFileSync(bytes, new Uint8Array([0xff, 0x00, 0x81]));
			expect(compile(entrypoint, cacheDirectory).cache).toBe("miss");
			expect(compile(entrypoint, cacheDirectory).cache).toBe("hit");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("reuses unchanged module parses across forced edit compilations", () => {
		const root = temporaryDirectory();
		const cacheDirectory = path.join(root, "cache");
		const entrypoint = path.join(root, "entry.ts");
		const dependency = path.join(root, "answer.ts");
		const session = new BuildCompilationSession();
		write(path.join(root, "package.json"), `{"type":"module"}\n`);
		write(dependency, `export const answer = 1;\n`);
		write(entrypoint, `import { answer } from "./answer.ts";\nvoid answer;\n`);
		const options = {
			entrypoint,
			config: resolveBuildConfig({}),
			stripTypes: stripCompactTypes,
			stripperIdentity: "build-frontend-cache-test",
			cacheDirectory,
			session,
			forceCompile: true,
			optimization: "development" as const,
		};

		expect(compileBuildFrontend(options).moduleParses).toEqual({ hits: 0, misses: 2 });
		expect(compileBuildFrontend(options).moduleParses).toEqual({ hits: 2, misses: 0 });

		write(dependency, `export const answer = 2;\n`);
		session.invalidate(dependency);
		expect(compileBuildFrontend(options).moduleParses).toEqual({ hits: 1, misses: 1 });
	});

	it("reuses module parses from an earlier command and still compiles their code", () => {
		const root = temporaryDirectory();
		const entrypoint = path.join(root, "entry.ts");
		const dependency = path.join(root, "answer.ts");
		write(path.join(root, "package.json"), `{"type":"module"}\n`);
		write(dependency, `export const answer = 41;\n`);
		write(
			entrypoint,
			`import { answer } from "./answer.ts";\nconsole.log(answer + 1);\n`,
		);
		const options = {
			entrypoint,
			config: resolveBuildConfig({}),
			stripTypes: stripCompactTypes,
			stripperIdentity: "build-frontend-cache-test",
			cacheDirectory: path.join(root, "cache"),
			forceCompile: true,
			optimization: "development" as const,
		};

		const first = compileBuildFrontend(options);
		expect(first.moduleParses).toEqual({ hits: 0, misses: 2 });
		const reused = compileBuildFrontend(options);
		expect(reused.moduleParses).toEqual({ hits: 2, misses: 0 });
		expect(reused.wire).toEqual(first.wire);

		write(dependency, `export const answer = 1;\n`);
		const edited = compileBuildFrontend(options);
		expect(edited.moduleParses).toEqual({ hits: 1, misses: 1 });
		expect(edited.wire).not.toEqual(first.wire);
	});

	it("reuses a dependency base while recompiling an edited application fragment", () => {
		const root = temporaryDirectory();
		const cacheDirectory = path.join(root, "cache");
		const entrypoint = path.join(root, "entry.mjs");
		const dependencyDirectory = path.join(root, "node_modules/example-dependency");
		const session = new BuildCompilationSession();
		mkdirSync(dependencyDirectory, { recursive: true });
		write(path.join(root, "package.json"), `{"type":"module"}\n`);
		write(
			path.join(dependencyDirectory, "package.json"),
			`{"type":"module","exports":"./index.mjs"}\n`,
		);
		write(
			path.join(dependencyDirectory, "index.mjs"),
			`export let answer = 41;\nanswer++;\n`,
		);
		write(
			entrypoint,
			`import { answer } from "example-dependency";\nconsole.log(answer, 0);\n`,
		);
		const options = {
			entrypoint,
			config: resolveBuildConfig({}),
			stripTypes: stripCompactTypes,
			stripperIdentity: "build-fragment-cache-test",
			cacheDirectory,
			session,
			optimization: "development" as const,
			relocatable: true,
		};

		const cold = compileBuildFrontend(options);
		expect(cold.wires).toHaveLength(2);
		expect(cold.fragmentArtifacts).toEqual({ hits: 0, misses: 2 });

		write(
			entrypoint,
			`import { answer } from "example-dependency";\nconsole.log(answer, 1);\n`,
		);
		session.invalidate(entrypoint);
		const changed = compileBuildFrontend(options);
		expect(changed.fragmentArtifacts).toEqual({ hits: 1, misses: 1 });
		expect(changed.wires).toHaveLength(2);
		expect(changed.wires![0]).toEqual(cold.wires![0]);
		expect(changed.wires![1]).not.toEqual(cold.wires![1]);

		write(
			path.join(dependencyDirectory, "index.mjs"),
			`export let answer = 42;\nanswer++;\n`,
		);
		session.invalidate(path.join(dependencyDirectory, "index.mjs"));
		const changedDependency = compileBuildFrontend(options);
		expect(changedDependency.fragmentArtifacts).toEqual({ hits: 1, misses: 1 });
		expect(changedDependency.wires![0]).not.toEqual(changed.wires![0]);
		expect(changedDependency.wires![1]).toEqual(changed.wires![1]);
	});

	it("rebuilds a corrupt dependency fragment when the application changes", () => {
		const root = temporaryDirectory();
		try {
			const cacheDirectory = path.join(root, "cache");
			const entrypoint = interpretedPackageProject(root, "module.exports = 42;\n");
			const original = compileInterpretedProject(entrypoint, cacheDirectory);
			const { path: fragment, size } = original.runtimeArtifacts.at(-2)!;
			const expected = original.wires!.at(-2);
			writeFileSync(fragment, Buffer.alloc(size));
			const stats = storedFileStats(fragment);
			const dependencies = path.join(
				cacheDirectory,
				LINKED_IMAGE_DIRECTORY,
				"dependency-fragments",
			);
			let altered = 0;
			for (const name of readdirSync(dependencies, {
				recursive: true,
				encoding: "utf8",
			})) {
				if (!name.endsWith(".json")) continue;
				const file = path.join(dependencies, name);
				const source = readFileSync(file, "utf8");
				const previous = altered;
				const record = JSON.stringify(JSON.parse(source), (_key, value: unknown) => {
					if (
						typeof value !== "object" ||
						value === null ||
						!("path" in value) ||
						value.path !== fragment
					)
						return value;
					// Preserve the expected digest while modelling silent damage.
					altered++;
					return { ...value, ...stats };
				});
				if (altered !== previous) writeFileSync(file, record);
			}
			expect(altered).toBeGreaterThan(0);
			write(entrypoint, 'import located from "located"; console.log(located + 1);\n');

			const repaired = compileInterpretedProject(entrypoint, cacheDirectory);
			expect(repaired.wires!.at(-2)).toEqual(expected);
			expect(compileInterpretedProject(entrypoint, cacheDirectory).cache).toBe("hit");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps dependency fragments for an unforced build after a forced whole-image compile", () => {
		const root = temporaryDirectory();
		const entrypoint = path.join(root, "entry.mjs");
		const dependencyDirectory = path.join(root, "node_modules/example-dependency");
		mkdirSync(dependencyDirectory, { recursive: true });
		write(path.join(root, "package.json"), `{"type":"module"}\n`);
		write(
			path.join(dependencyDirectory, "package.json"),
			`{"type":"module","exports":"./index.mjs"}\n`,
		);
		write(
			path.join(dependencyDirectory, "index.mjs"),
			`export let answer = 41;\nanswer++;\n`,
		);
		write(
			entrypoint,
			`import { answer } from "example-dependency";\nconsole.log(answer);\n`,
		);
		const options = {
			entrypoint,
			config: resolveBuildConfig({}),
			stripTypes: stripCompactTypes,
			stripperIdentity: "build-fragment-cache-test",
			cacheDirectory: path.join(root, "cache"),
			optimization: "development" as const,
			relocatable: true,
		};

		const forced = compileBuildFrontend({ ...options, forceCompile: true });
		expect(forced.runtimeArtifacts).toHaveLength(1);
		const unforced = compileBuildFrontend(options);

		expect(unforced.runtimeArtifacts).toHaveLength(2);
		expect(unforced.fragmentArtifacts).toEqual({ hits: 0, misses: 2 });
	});

	it("replays a cached dependency diagnostic after editing the application", () => {
		const root = temporaryDirectory();
		try {
			const entrypoint = path.join(root, "entry.mjs");
			const dependencyDirectory = path.join(root, "node_modules/example-dependency");
			const dependency = path.join(dependencyDirectory, "index.mjs");
			const session = new BuildCompilationSession();
			const applicationSource = (version: number) =>
				`import { answer } from "example-dependency";\nconsole.log(answer, ${version});\n`;
			const sources = new Map([
				[dependency, `Math.extra = 1;\nexport const answer = 42;\n`],
				[entrypoint, applicationSource(0)],
			]);
			mkdirSync(dependencyDirectory, { recursive: true });
			write(path.join(root, "package.json"), `{"type":"module"}\n`);
			write(
				path.join(dependencyDirectory, "package.json"),
				`{"type":"module","exports":"./index.mjs"}\n`,
			);
			for (const [file, source] of sources) write(file, source);

			const options = {
				entrypoint,
				config: resolveBuildConfig({}),
				stripTypes: stripCompactTypes,
				stripperIdentity: "build-fragment-diagnostics-test",
				cacheDirectory: path.join(root, "cache"),
				session,
				optimization: "development" as const,
				relocatable: true,
			};
			const cold = compileBuildFrontend(options);
			expect(cold.wires).toHaveLength(sources.size);
			expect(cold.fragmentArtifacts).toEqual({ hits: 0, misses: sources.size });
			expect(cold.diagnostics).toContainEqual(
				expect.objectContaining({ code: "primordial.mutation", path: dependency }),
			);

			write(entrypoint, applicationSource(1));
			session.invalidate(entrypoint);
			const changed = compileBuildFrontend(options);
			expect(changed.wires).toHaveLength(sources.size);
			expect(changed.fragmentArtifacts).toEqual({ hits: sources.size - 1, misses: 1 });
			expect(changed.diagnostics).toEqual(cold.diagnostics);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("shares independent dependency islands across entrypoints and invalidates only one island", () => {
		const root = temporaryDirectory();
		const cacheDirectory = path.join(root, "cache");
		const firstEntry = path.join(root, "first.mjs");
		const secondEntry = path.join(root, "second.mjs");
		const alphaDirectory = path.join(root, "node_modules/alpha");
		const betaDirectory = path.join(root, "node_modules/beta");
		const alpha = path.join(alphaDirectory, "index.mjs");
		const session = new BuildCompilationSession();
		mkdirSync(alphaDirectory, { recursive: true });
		mkdirSync(betaDirectory, { recursive: true });
		write(path.join(root, "package.json"), `{"type":"module"}\n`);
		write(
			path.join(alphaDirectory, "package.json"),
			`{"type":"module","exports":"./index.mjs"}\n`,
		);
		write(
			path.join(betaDirectory, "package.json"),
			`{"type":"module","exports":"./index.mjs"}\n`,
		);
		write(alpha, `export const alpha = 1;\n`);
		write(path.join(betaDirectory, "index.mjs"), `export const beta = 2;\n`);
		write(
			firstEntry,
			`import { alpha } from "alpha";\nimport { beta } from "beta";\nconsole.log(alpha, beta);\n`,
		);
		write(secondEntry, `import { beta } from "beta";\nconsole.log(beta);\n`);
		const options = (entrypoint: string) => ({
			entrypoint,
			config: resolveBuildConfig({}),
			stripTypes: stripCompactTypes,
			stripperIdentity: "build-fragment-island-test",
			cacheDirectory,
			session,
			optimization: "development" as const,
			relocatable: true,
			dependencyWorker: {
				tool: process.execPath,
				args: [path.resolve("src/index.ts")],
			},
		});

		const combined = compileBuildFrontend(options(firstEntry));
		expect(combined.wires).toHaveLength(3);
		expect(combined.fragmentArtifacts).toEqual({ hits: 0, misses: 3 });

		const betaOnly = compileBuildFrontend(options(secondEntry));
		expect(betaOnly.wires).toHaveLength(2);
		expect(betaOnly.fragmentArtifacts).toEqual({ hits: 1, misses: 1 });
		expect(betaOnly.wires![0]).toEqual(combined.wires![1]);

		write(alpha, `export const alpha = 3;\n`);
		session.invalidate(alpha);
		const changedAlpha = compileBuildFrontend(options(firstEntry));
		expect(changedAlpha.fragmentArtifacts).toEqual({ hits: 2, misses: 1 });
		expect(changedAlpha.wires![0]).not.toEqual(combined.wires![0]);
		expect(changedAlpha.wires![1]).toEqual(combined.wires![1]);
		expect(changedAlpha.wires![2]).toEqual(combined.wires![2]);
	});

	it("recompiles a dependency importer when its exported names change", () => {
		const root = temporaryDirectory();
		const cacheDirectory = path.join(root, "cache");
		const entrypoint = path.join(root, "entry.mjs");
		const local = path.join(root, "local.mjs");
		const dependencyDirectory = path.join(root, "node_modules/example-dependency");
		const dependency = path.join(dependencyDirectory, "index.mjs");
		const session = new BuildCompilationSession();
		mkdirSync(dependencyDirectory, { recursive: true });
		write(path.join(root, "package.json"), `{"type":"module"}\n`);
		write(
			path.join(dependencyDirectory, "package.json"),
			`{"type":"module","exports":"./index.mjs"}\n`,
		);
		write(dependency, `export const answer = 42;\n`);
		write(local, `export const revision = 0;\n`);
		write(
			entrypoint,
			`import { answer } from "example-dependency";\nimport { revision } from "./local.mjs";\nconsole.log(answer, revision);\n`,
		);
		const options = {
			entrypoint,
			config: resolveBuildConfig({}),
			stripTypes: stripCompactTypes,
			stripperIdentity: "build-fragment-linkage-test",
			cacheDirectory,
			session,
			optimization: "development" as const,
			relocatable: true,
		};
		const rebuild = (file: string, source: string) => {
			write(file, source);
			session.invalidate(file);
			return compileBuildFrontend(options).fragmentArtifacts;
		};

		const cold = compileBuildFrontend(options);
		const images = cold.runtimeArtifacts.length;
		expect(cold.fragmentArtifacts).toEqual({ hits: 0, misses: images });
		expect(rebuild(local, `export const revision = 1;\n`)).toEqual({
			hits: images - 1,
			misses: 1,
		});
		expect(rebuild(dependency, `export const answer = 43;\n`)).toEqual({
			hits: images - 1,
			misses: 1,
		});
		expect(
			rebuild(dependency, `export const answer = 43;\nexport const added = true;\n`),
		).toEqual({ hits: images - 2, misses: 2 });
	});

	it("links namespace imports across the dependency boundary", () => {
		const root = temporaryDirectory();
		const cacheDirectory = path.join(root, "cache");
		const entrypoint = path.join(root, "entry.mjs");
		const dependencyDirectory = path.join(root, "node_modules/example-dependency");
		const dependency = path.join(dependencyDirectory, "index.mjs");
		mkdirSync(dependencyDirectory, { recursive: true });
		write(path.join(root, "package.json"), `{"type":"module"}\n`);
		write(
			path.join(dependencyDirectory, "package.json"),
			`{"type":"module","exports":"./index.mjs"}\n`,
		);
		write(dependency, `export const answer = 42;\n`);
		write(
			entrypoint,
			`import * as dependency from "example-dependency";\nglobalThis.dependency = dependency;\n`,
		);

		const compiled = compileBuildFrontend({
			entrypoint,
			config: resolveBuildConfig({}),
			stripTypes: stripCompactTypes,
			stripperIdentity: "build-fragment-fallback-test",
			cacheDirectory,
			optimization: "development",
			relocatable: true,
		});

		expect(deserializeRuntimeImage(compiled.wire).moduleLinks?.imports).toContainEqual(
			expect.objectContaining({ module: dependency, kind: "namespace" }),
		);
	});

	it("keeps interpreted images free of native plans and out of native builds", () => {
		const root = temporaryDirectory();
		const cacheDirectory = path.join(root, "cache");
		const entrypoint = path.join(root, "entry.mjs");
		const dependencyDirectory = path.join(root, "node_modules/example-dependency");
		mkdirSync(dependencyDirectory, { recursive: true });
		write(path.join(root, "package.json"), `{"type":"module"}\n`);
		write(
			path.join(dependencyDirectory, "package.json"),
			`{"type":"module","exports":"./index.mjs"}\n`,
		);
		write(path.join(dependencyDirectory, "index.mjs"), `export const answer = 42;\n`);
		write(
			entrypoint,
			`import { answer } from "example-dependency";\nconsole.log(answer);\n`,
		);
		const options = {
			entrypoint,
			config: resolveBuildConfig({}),
			stripTypes: stripCompactTypes,
			stripperIdentity: "build-fragment-interpreted-test",
			cacheDirectory,
			optimization: "development" as const,
			relocatable: true,
		};

		const interpretedOptions = { ...options, interpreted: true };
		compileBuildFrontend(interpretedOptions);
		const interpreted = compileBuildFrontend(interpretedOptions);
		expect(interpreted.cache).toBe("hit");
		expect(interpreted.fragmentCompilerArtifacts).toBeUndefined();
		expect(() => interpreted.programImage).toThrow(/no native program image/);
		expect(
			readdirSync(cacheDirectory, { recursive: true, encoding: "utf8" }).filter((file) =>
				file.endsWith(".malc"),
			),
		).toEqual([]);

		const native = compileBuildFrontend(options);
		expect(native.cache).toBe("miss");
		expect(native.fragmentCompilerArtifacts).toHaveLength(native.runtimeArtifacts.length);
		expect(native.programImage.native.functions.length).toBeGreaterThan(0);
	});

	it("reuses an interpreted dependency image at another project location", () => {
		const root = temporaryDirectory();
		const cacheDirectory = path.join(root, "cache");
		const first = interpretedPackageProject(
			path.join(root, "first"),
			`module.exports = { dirname: __dirname };\n`,
		);
		const second = interpretedPackageProject(
			path.join(root, "second-location"),
			`module.exports = { dirname: __dirname };\n`,
		);

		const compiledFirst = compileInterpretedProject(first, cacheDirectory);
		const compiledSecond = compileInterpretedProject(second, cacheDirectory);

		expect(compiledFirst.fragmentArtifacts).toEqual({ hits: 0, misses: 3 });
		expect(compiledSecond.fragmentArtifacts).toEqual({ hits: 1, misses: 2 });
		const [packageRoot, island] = compiledSecond.wires!.map(deserializeRuntimeImage);
		const secondModules = path.join(path.dirname(second), "node_modules");
		expect(packageRoot!.moduleLinks!.exports.map((link) => link.module)).toEqual([
			path.join(secondModules, ".maligator-package-root.mjs"),
			path.join(secondModules, ".maligator-package-root.mjs"),
		]);
		for (const link of [
			...island!.moduleLinks!.imports,
			...island!.moduleLinks!.exports,
		]) {
			expect(link.module.startsWith(`${secondModules}${path.sep}`)).toBe(true);
		}
	});

	it("keeps a dependency image that names its own location to that location", () => {
		const root = temporaryDirectory();
		const cacheDirectory = path.join(root, "cache");
		const locatedSource = (project: string) =>
			`module.exports = ${JSON.stringify(path.join(project, "node_modules"))};\n`;
		const first = interpretedPackageProject(
			path.join(root, "first"),
			locatedSource(path.join(root, "first")),
		);
		const second = interpretedPackageProject(
			path.join(root, "second"),
			locatedSource(path.join(root, "first")),
		);

		compileInterpretedProject(first, cacheDirectory);
		expect(compileInterpretedProject(second, cacheDirectory).fragmentArtifacts).toEqual({
			hits: 0,
			misses: 3,
		});
		write(first, `import located from "located";\nconsole.log(located, 1);\n`);
		expect(compileInterpretedProject(first, cacheDirectory).fragmentArtifacts).toEqual({
			hits: 2,
			misses: 1,
		});
	});

	it("links a dependency export that a dependency function reassigns", () => {
		const root = temporaryDirectory();
		const cacheDirectory = path.join(root, "cache");
		const entrypoint = path.join(root, "entry.mjs");
		const dependencyDirectory = path.join(root, "node_modules/example-dependency");
		const dependency = path.join(dependencyDirectory, "index.mjs");
		mkdirSync(dependencyDirectory, { recursive: true });
		write(path.join(root, "package.json"), `{"type":"module"}\n`);
		write(
			path.join(dependencyDirectory, "package.json"),
			`{"type":"module","exports":"./index.mjs"}\n`,
		);
		write(
			dependency,
			`export let answer = 42;\nexport function update() { answer++; }\n`,
		);
		write(
			entrypoint,
			`import { answer, update } from "example-dependency";\nupdate();\nconsole.log(answer);\n`,
		);

		const compiled = compileBuildFrontend({
			entrypoint,
			config: resolveBuildConfig({}),
			stripTypes: stripCompactTypes,
			stripperIdentity: "build-fragment-live-binding-test",
			cacheDirectory,
			optimization: "development",
			relocatable: true,
			dependencyWorker: {
				tool: process.execPath,
				args: [path.resolve("src/index.ts")],
			},
		});

		const binding = {
			module: dependency,
			kind: "binding",
			name: "answer",
		};
		const providerExports = compiled.wires
			?.slice(0, -1)
			.flatMap((wire) => deserializeRuntimeImage(wire).moduleLinks?.exports ?? []);
		expect(providerExports).toContainEqual(expect.objectContaining(binding));
		expect(deserializeRuntimeImage(compiled.wire).moduleLinks?.imports).toContainEqual(
			expect.objectContaining(binding),
		);
	});

	it("does not reuse policy-unchecked portable output for a checked native build", () => {
		const root = temporaryDirectory();
		const cacheDirectory = path.join(root, "cache");
		const entrypoint = path.join(root, "entry.js");
		write(entrypoint, `eval("1");\n`);
		const options = {
			entrypoint,
			config: resolveBuildConfig({ engine: { eval: "compile-check" } }),
			stripTypes: stripCompactTypes,
			stripperIdentity: "build-frontend-cache-test",
			cacheDirectory,
		};

		expect(compileBuildFrontend({ ...options, enforcePolicies: false }).cache).toBe(
			"miss",
		);
		expect(() => compileBuildFrontend(options)).toThrow(/dynamic code is rejected/);
	});

	it("does not mix development and full optimization artifacts", () => {
		const root = temporaryDirectory();
		const cacheDirectory = path.join(root, "cache");
		const entrypoint = path.join(root, "entry.js");
		write(entrypoint, `console.log(40 + 2);\n`);
		const options = {
			entrypoint,
			config: resolveBuildConfig({}),
			stripTypes: stripCompactTypes,
			stripperIdentity: "build-frontend-cache-test",
			cacheDirectory,
		};

		expect(compileBuildFrontend({ ...options, optimization: "development" }).cache).toBe(
			"miss",
		);
		expect(compileBuildFrontend({ ...options, optimization: "development" }).cache).toBe(
			"hit",
		);
		expect(compileBuildFrontend({ ...options, optimization: "full" }).cache).toBe("miss");
		expect(compileBuildFrontend({ ...options, optimization: "development" }).cache).toBe(
			"hit",
		);
	});
});
