import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { stripCompactTypes } from "../src/compiler/frontend/compact-type-strip.ts";
import {
	LITERAL_ONLY_SOURCE_HOST_MODULES,
	SOURCE_HOST_MODULES,
} from "../src/compiler/frontend/host-modules.ts";
import { linkModules } from "../src/compiler/frontend/linker.ts";
import {
	absentProbesUnchanged,
	buildModuleGraph,
	groupAbsentProbes,
	moduleResolutionInputUnchanged,
	ModuleParseCache,
	resolutionInputsBeyondFiles,
} from "../src/compiler/frontend/module-graph.ts";
import type {
	ModuleGraph,
	ModuleResolutionInput,
} from "../src/compiler/frontend/module-graph.ts";
import { loadEntrypointAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-program.ts";

const defaultConfig = resolveBuildConfig({});
const evalConfig = resolveBuildConfig({ engine: { eval: true } });

test.each([
	["static-node-test.mjs", 'import { test } from "node:test"; globalThis.test = test;'],
	["dynamic-node-test.mjs", 'globalThis.test = import("node:test");'],
	["require-node-test.cjs", 'module.exports = require("node:test");'],
	[
		"create-require-node-test.mjs",
		'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); globalThis.test = require("node:test");',
	],
])("loads the effectful Node source builtin through %s", (file, source) => {
	write(file, source);
	const graph = buildModuleGraph(path.join(root, file));
	const builtin = graph.modules.get("node:test");
	expect(builtin?.goal).toBe("module");
	expect(builtin?.host).toBeUndefined();
	expect(builtin?.platform).toBeUndefined();
	expect(builtin?.sourcePath).toMatch(/testing\/node-test\.ts$/);
});

test("keeps the bare test package separate from the prefix-only builtin", () => {
	write(
		"bare-test-package/node_modules/test/package.json",
		'{"name":"test","type":"module","exports":"./index.js"}',
	);
	write(
		"bare-test-package/node_modules/test/index.js",
		'export const value = "package";',
	);
	write(
		"bare-test-package/main.mjs",
		'import { value } from "test"; globalThis.value = value;',
	);
	const graph = buildModuleGraph(path.join(root, "bare-test-package/main.mjs"), {
		buildConfig: defaultConfig,
	});
	expect(
		graph.modules.has(path.join(root, "bare-test-package/node_modules/test/index.js")),
	).toBe(true);
	expect(graph.modules.has("node:test")).toBe(false);
});

test("retains a literal source builtin without adding an eager evaluation edge", () => {
	const entry = path.join(root, "lazy-source-provider.mjs");
	write(
		"lazy-source-provider.mjs",
		'globalThis.load = () => process.getBuiltinModule("node:test");',
	);
	const graph = buildModuleGraph(entry, { buildConfig: defaultConfig });
	expect(graph.sourceBuiltinProviders).toContain("node:test");
	expect(graph.evaluationOrder).not.toContain("node:test");
	expect(
		graph.modules
			.get(entry)
			?.dependencies.some((entry) => entry.resolvedPath === "node:test"),
	).toBe(false);
});

test.each([
	["node:test", ["node:test"]],
	["node:url", []],
])(
	"retains only the source providers needed by a finite import of %s or node:path",
	(id, providers) => {
		const file = "finite-computed-import.mjs";
		write(file, `import(process.argv[2] ? ${JSON.stringify(id)} : "node:path");`);
		const graph = buildModuleGraph(path.join(root, file), { buildConfig: defaultConfig });
		expect(graph.sourceBuiltinProviders).toEqual(providers);
	},
);

test("retains every generally available source provider for an unbounded import", () => {
	const file = "unbounded-computed-import.mjs";
	write(file, "import(process.argv[2]);");
	const graph = buildModuleGraph(path.join(root, file), { buildConfig: defaultConfig });
	expect(graph.sourceBuiltinProviders).toEqual(
		[...SOURCE_HOST_MODULES.keys()].filter(
			(id) => !LITERAL_ONLY_SOURCE_HOST_MODULES.has(id),
		),
	);
});

test.each([
	["bare-http2-import.mjs", 'import http2 from "http2"; globalThis.http2 = http2;'],
	["bare-http2-require.cjs", 'module.exports = require("http2");'],
	[
		"bare-http2-create-require.mjs",
		'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); globalThis.http2 = require("http2");',
	],
])("loads the bare http2 spelling as node:http2 through %s", (file, source) => {
	write(file, source);
	const graph = buildModuleGraph(path.join(root, file), {
		buildConfig: defaultConfig,
		stripTypes: stripCompactTypes,
	});
	expect(graph.modules.get("node:http2")?.sourcePath).toMatch(/http2\/node-http2\.ts$/);
	expect(graph.modules.has("http2")).toBe(false);
});

test.each([
	[
		"a computed require",
		"computed-builtin-loader.mjs",
		'import { createRequire } from "node:module"; globalThis.load = (name) => createRequire(import.meta.url)(name);',
		defaultConfig,
	],
	[
		"evaluated source",
		"evaluated-builtin-loader.mjs",
		"globalThis.run = (source) => eval(source);",
		evalConfig,
	],
])(
	"leaves node:http2 out of a program that names built-ins only through %s",
	(_, file, source, buildConfig) => {
		write(file, source);
		const graph = buildModuleGraph(path.join(root, file), {
			buildConfig,
			stripTypes: stripCompactTypes,
		});
		expect(graph.sourceBuiltinProviders).toContain("node:test");
		expect(graph.modules.has("node:http2")).toBe(false);
	},
);

test("keeps a literal node:http2 in a program that evaluates source", () => {
	write(
		"evaluated-literal-http2.mjs",
		'globalThis.run = (source) => eval(source); globalThis.load = () => process.getBuiltinModule("node:http2");',
	);
	const graph = buildModuleGraph(path.join(root, "evaluated-literal-http2.mjs"), {
		buildConfig: evalConfig,
		stripTypes: stripCompactTypes,
	});
	expect(graph.sourceBuiltinProviders).toContain("node:http2");
});

test.each([
	["identity-static.mjs", 'import { test } from "node:test"; globalThis.test = test;'],
	["identity-dynamic.mjs", 'globalThis.test = import("node:test");'],
	["identity-required.cjs", 'module.exports = require("node:test");'],
	[
		"identity-builtin-call.mjs",
		'globalThis.load = () => process.getBuiltinModule("node:test");',
	],
])(
	"parses bundled TypeScript with an identity application stripper through %s",
	(file, source) => {
		write(file, source);
		const graph = buildModuleGraph(path.join(root, file), {
			buildConfig: defaultConfig,
			stripTypes: (source) => source,
		});
		const builtin = graph.modules.get("node:test");
		expect(builtin?.loadError).toBeUndefined();
		expect(builtin?.sourcePath).toMatch(/testing\/node-test\.ts$/);
	},
);

test.each(["worker", "dynamic", "required"] as const)(
	"discovers runtime source providers from a %s root before sealing its owner",
	(kind) => {
		const entry = path.join(root, `provider-${kind}-owner.mjs`);
		const child = path.join(
			root,
			`provider-${kind}-child.${kind === "required" ? "cjs" : "mjs"}`,
		);
		write(
			path.basename(child),
			'globalThis.load = () => process.getBuiltinModule("node:test");',
		);
		write(
			path.basename(entry),
			kind === "worker"
				? `import { Worker, createWorkerUrl } from "maligator:workers"; globalThis.worker = new Worker(createWorkerUrl(${JSON.stringify(`./${path.basename(child)}`)}, import.meta.url));`
				: "export const value = 1;",
		);
		const graph = buildModuleGraph(entry, {
			buildConfig: defaultConfig,
			stripTypes: stripCompactTypes,
			...(kind === "dynamic" ? { dynamicImportCandidates: [child] } : {}),
			...(kind === "required" ? { requiredRoots: [child] } : {}),
		});
		expect(graph.modules.has(child)).toBe(true);
		expect(graph.sourceBuiltinProviders).toContain("node:test");
		expect(graph.evaluationOrder).not.toContain("node:test");
	},
);

test.each([".", ".."])(
	"resolves require(%s) as a relative directory without package export restrictions",
	(specifier) => {
		write(
			"relative-directory/package.json",
			'{"main":"./index.cjs","exports":{"./public":"./public.cjs"}}',
		);
		write("relative-directory/index.cjs", "module.exports = 42;");
		const file =
			specifier === "."
				? "relative-directory/current.cjs"
				: "relative-directory/nested/parent.cjs";
		write(file, `module.exports = require(${JSON.stringify(specifier)});`);
		const graph = buildModuleGraph(path.join(root, file), { buildConfig: defaultConfig });
		expect(graph.modules.get(graph.entry)?.dependencies[0]?.resolvedPath).toBe(
			path.join(root, "relative-directory/index.cjs"),
		);
	},
);

let root: string;

function write(relativePath: string, contents: string) {
	const full = path.join(root, relativePath);
	mkdirSync(path.dirname(full), { recursive: true });
	writeFileSync(full, contents);
}

beforeAll(() => {
	// A hermetic fixture tree in a temp dir: relative imports, a re-export, a
	// dynamic import, a node_modules package with an `exports` map, and a cycle.
	// Module identities are real paths, and the system temporary directory can be a link.
	root = realpathSync(mkdtempSync(path.join(tmpdir(), "maligator-graph-")));

	write(
		"entry.mjs",
		`import { a } from "./a.mjs";
import { b } from "./b.mjs";
import { dep } from "pkg";
export { a as reA } from "./a.mjs";
async function load() {
	return (await import("./dynamic.mjs")).value;
}
globalThis.sink = [a, b, dep, load];
`,
	);
	write(
		"a.mjs",
		`import { b } from "./b.mjs";
import { cycleA } from "./cycle-a.mjs";
export const a = b + cycleA;
`,
	);
	write("b.mjs", `export const b = 1;\n`);
	write("dynamic.mjs", `export const value = 42;\n`);
	write(
		"cycle-a.mjs",
		`import { cycleB } from "./cycle-b.mjs";
export const cycleA = cycleB + 1;
`,
	);
	write(
		"cycle-b.mjs",
		`import { cycleA } from "./cycle-a.mjs";
export const cycleB = 2;
`,
	);
	write(
		"node_modules/pkg/package.json",
		JSON.stringify({ name: "pkg", type: "module", exports: { ".": "./index.mjs" } }),
	);
	write("node_modules/pkg/index.mjs", `export const dep = "dep";\n`);

	// A small CommonJS tree: a top-level require, a nested (in-function) require,
	// and a computed require (statically unresolvable).
	write(
		"cjs-entry.cjs",
		`const b = require("./cjs-b.cjs");
function lazy(name) {
	return require("./cjs-c.cjs");
}
const dyn = require(name);
module.exports = [b, lazy, dyn];
`,
	);
	write("cjs-b.cjs", `exports.b = 1;\n`);
	write("cjs-c.cjs", `module.exports = function () { return 2; };\n`);
});

afterAll(() => {
	if (root) {
		rmSync(root, { recursive: true, force: true });
	}
});

const rel = (absolute: string) => path.relative(root, absolute);
const pkgIndex = path.join("node_modules", "pkg", "index.mjs");

function depSummary(graph: ModuleGraph, modulePath: string) {
	return graph.modules
		.get(path.join(root, modulePath))!
		.dependencies.map((dependency) => ({
			specifier: dependency.specifier,
			kind: dependency.kind,
			resolved: dependency.resolvedPath ? rel(dependency.resolvedPath) : null,
		}));
}

test("discovers every reachable module, including dynamic + node_modules targets", () => {
	const graph = buildModuleGraph(path.join(root, "entry.mjs"));

	const discovered = new Set([...graph.modules.keys()].map(rel));
	expect(discovered).toEqual(
		new Set([
			"entry.mjs",
			"a.mjs",
			"b.mjs",
			"dynamic.mjs",
			"cycle-a.mjs",
			"cycle-b.mjs",
			pkgIndex,
		]),
	);
});

test("separates cached script parses by initial strictness", () => {
	const parseCache = new ModuleParseCache();
	const entry = path.join(root, "strictness.js");
	const options = {
		entryGoal: "script" as const,
		entrySource: "function f() { return this; }",
		parseCache,
	};
	const sloppy = buildModuleGraph(entry, { ...options, entryStrict: false });
	const strict = buildModuleGraph(entry, { ...options, entryStrict: true });
	expect(sloppy.modules.get(entry)!.parsed.strict).toBe(false);
	expect(strict.modules.get(entry)!.parsed.strict).toBe(true);
	expect(() =>
		buildModuleGraph(entry, {
			...options,
			entryStrict: false,
			entrySource: '"use strict"; with ({}) {}',
		}),
	).toThrow(SyntaxError);
});

test("detects .js entry goals from the nearest package type", () => {
	write("commonjs-package/package.json", JSON.stringify({ type: "commonjs" }));
	write("commonjs-package/entry.js", `module.exports = require("./dependency.js");\n`);
	write("commonjs-package/dependency.js", `module.exports = 42;\n`);
	write("module-ancestor/package.json", JSON.stringify({ type: "module" }));
	write(
		"module-ancestor/default-package/package.json",
		JSON.stringify({ name: "default-package" }),
	);
	write("module-ancestor/default-package/entry.js", `module.exports = 42;\n`);
	write("module-package/package.json", JSON.stringify({ type: "module" }));
	write("module-package/entry.js", `export const value = 42;\n`);

	const commonjs = buildModuleGraph(path.join(root, "commonjs-package/entry.js"));
	const defaultCommonjs = buildModuleGraph(
		path.join(root, "module-ancestor/default-package/entry.js"),
	);
	const module = buildModuleGraph(path.join(root, "module-package/entry.js"));

	expect(commonjs.modules.get(commonjs.entry)!.goal).toBe("cjs");
	expect(
		commonjs.modules.get(path.join(root, "commonjs-package/dependency.js"))!.goal,
	).toBe("cjs");
	expect(commonjs.modules.size).toBe(2);
	expect(defaultCommonjs.modules.get(defaultCommonjs.entry)!.goal).toBe("cjs");
	expect(module.modules.get(module.entry)!.goal).toBe("module");
});

test("detects module syntax in .js and .ts files of an untyped package", () => {
	const directory = "untyped-package";
	const file = (name: string) => path.join(root, directory, name);
	write(`${directory}/package.json`, JSON.stringify({ name: "untyped-package" }));
	write(
		`${directory}/entry.js`,
		'import "./commonjs.js";\nimport "./typed.ts";\nawait import("./awaits.js");\n',
	);
	write(`${directory}/commonjs.js`, 'module.exports = require("./required.js");\n');
	write(`${directory}/required.js`, "export const value = 1;\n");
	write(`${directory}/typed.ts`, "export const value: number = 1;\n");
	write(`${directory}/awaits.js`, "globalThis.value = await Promise.resolve(1);\n");

	const graph = buildModuleGraph(file("entry.js"), { stripTypes: stripCompactTypes });
	const goals = Object.fromEntries(
		["entry.js", "commonjs.js", "required.js", "typed.ts", "awaits.js"].map((name) => [
			name,
			graph.modules.get(file(name))!.goal,
		]),
	);

	expect(goals).toEqual({
		"entry.js": "module",
		"commonjs.js": "cjs",
		"required.js": "module",
		"typed.ts": "module",
		"awaits.js": "module",
	});
});

test("keeps module syntax a CommonJS parse error under an explicit commonjs type", () => {
	write("explicit-commonjs/package.json", JSON.stringify({ type: "commonjs" }));
	write("explicit-commonjs/entry.js", "export const value = 1;\n");

	expect(() => buildModuleGraph(path.join(root, "explicit-commonjs/entry.js"))).toThrow(
		/module goal/,
	);
});

test("reports the module goal's error for an untyped file with module syntax", () => {
	write("untyped-module-error/package.json", JSON.stringify({ name: "module-error" }));
	write("untyped-module-error/entry.js", "export const value = 1;\nwith ({}) {}\n");

	expect(() =>
		buildModuleGraph(path.join(root, "untyped-module-error/entry.js")),
	).toThrow(/with statement/);
});

test("refreshes entry and dependency goals after package type changes with a retained parse cache", () => {
	const directory = "changing-package-type";
	const entry = path.join(root, directory, "entry.js");
	const dependency = path.join(root, directory, "dependency.js");
	const leaf = path.join(root, directory, "leaf.cjs");
	const parseCache = new ModuleParseCache();
	write(`${directory}/entry.js`, 'require("./dependency.js");');
	write(`${directory}/dependency.js`, 'require("./leaf.cjs");');
	write(`${directory}/leaf.cjs`, "module.exports = 42;");

	for (const type of ["module", "commonjs", "module"]) {
		write(`${directory}/package.json`, JSON.stringify({ type }));
		const graph = buildModuleGraph(entry, { parseCache });
		expect(graph.modules.get(entry)!.goal).toBe(type === "module" ? "module" : "cjs");
		expect(new Set(graph.modules.keys())).toEqual(
			new Set(type === "module" ? [entry] : [entry, dependency, leaf]),
		);
		if (type === "commonjs") expect(graph.modules.get(dependency)!.goal).toBe("cjs");
	}
});

test("re-resolves a retained module's import when a file starts shadowing its target", () => {
	const directory = "shadowed-target";
	const entry = path.join(root, directory, "entry.mjs");
	const middle = path.join(root, directory, "middle.mjs");
	const parseCache = new ModuleParseCache();
	write(`${directory}/entry.mjs`, `import "./middle.mjs";\n`);
	write(`${directory}/middle.mjs`, `import "./target";\n`);
	write(`${directory}/target/index.mjs`, `export {};\n`);
	const target = () =>
		buildModuleGraph(entry, { parseCache }).modules.get(middle)!.dependencies[0]!
			.resolvedPath;

	expect(target()).toBe(path.join(root, directory, "target/index.mjs"));
	write(`${directory}/target.mjs`, `export {};\n`);
	expect(target()).toBe(path.join(root, directory, "target.mjs"));
	rmSync(path.join(root, directory, "target.mjs"));
	expect(target()).toBe(path.join(root, directory, "target/index.mjs"));
});

test("re-resolves a retained module's package import after the package exports change", () => {
	const directory = "retained-package-exports";
	const entry = path.join(root, directory, "entry.mjs");
	const middle = path.join(root, directory, "middle.mjs");
	const packageDirectory = `${directory}/node_modules/retained-exports`;
	const parseCache = new ModuleParseCache();
	write(`${directory}/entry.mjs`, `import "./middle.mjs";\n`);
	write(`${directory}/middle.mjs`, `import "retained-exports";\n`);
	write(`${packageDirectory}/before.mjs`, `export {};\n`);
	write(`${packageDirectory}/after.mjs`, `export {};\n`);

	for (const target of ["before", "after", "before"]) {
		write(
			`${packageDirectory}/package.json`,
			JSON.stringify({ type: "module", exports: `./${target}.mjs` }),
		);
		const graph = buildModuleGraph(entry, { parseCache });
		expect(graph.modules.get(middle)!.dependencies[0]!.resolvedPath).toBe(
			path.join(root, packageDirectory, `${target}.mjs`),
		);
		expect(graph.modules.has(path.join(root, packageDirectory, `${target}.mjs`))).toBe(
			true,
		);
	}
});

test("restores persisted module loads in a new process until their inputs change", () => {
	const directory = "persisted-loads";
	const entry = path.join(root, directory, "entry.mjs");
	const middle = path.join(root, directory, "middle.mjs");
	write(`${directory}/entry.mjs`, `import "./middle.mjs";\n`);
	write(`${directory}/middle.mjs`, `import "./target";\nexport const middle = 1;\n`);
	write(`${directory}/target/index.mjs`, `export {};\n`);
	let persisted = { parses: {}, loads: {} };
	/** A walk by a fresh process that starts from what earlier walks persisted. */
	const walk = () => {
		const parseCache = new ModuleParseCache();
		parseCache.usePersisted(persisted.parses, persisted.loads);
		const graph = buildModuleGraph(entry, { parseCache });
		persisted = parseCache.takePersistedChanges() ?? persisted;
		return { graph, parses: parseCache.statistics() };
	};

	expect(walk().parses).toEqual({ hits: 0, misses: 3 });
	const restored = walk();
	expect(restored.parses).toEqual({ hits: 3, misses: 0 });
	expect(restored.graph.modules.get(middle)!.parsed.ast.body).toHaveLength(2);

	write(`${directory}/target.mjs`, `export {};\n`);
	expect(walk().graph.modules.get(middle)!.dependencies[0]!.resolvedPath).toBe(
		path.join(root, directory, "target.mjs"),
	);
	write(`${directory}/middle.mjs`, `export const middle = 2;\n`);
	const edited = walk().graph;
	expect(edited.modules.get(middle)!.dependencies).toEqual([]);
	expect(edited.modules.has(path.join(root, directory, "target.mjs"))).toBe(false);
});

test("re-analyses a retained module after its source changes", () => {
	const directory = "retained-source";
	const entry = path.join(root, directory, "entry.mjs");
	const middle = path.join(root, directory, "middle.mjs");
	const parseCache = new ModuleParseCache();
	write(`${directory}/entry.mjs`, `import "./middle.mjs";\n`);
	write(`${directory}/first.mjs`, `export {};\n`);
	write(`${directory}/second.mjs`, `export {};\n`);
	write(`${directory}/middle.mjs`, `import "./first.mjs";\n`);
	expect(
		buildModuleGraph(entry, { parseCache }).modules.has(
			path.join(root, directory, "first.mjs"),
		),
	).toBe(true);

	write(`${directory}/middle.mjs`, `import "./second.mjs"; // edited\n`);
	const edited = buildModuleGraph(entry, { parseCache });
	expect(edited.modules.get(middle)!.source).toContain("second");
	expect(edited.modules.has(path.join(root, directory, "first.mjs"))).toBe(false);
	expect(edited.modules.has(path.join(root, directory, "second.mjs"))).toBe(true);
});

test("refreshes package boundaries after missing, removed and malformed metadata", () => {
	const directory = "changing-package-boundary";
	const entry = path.join(root, directory, "nested/entry.js");
	const metadata = `${directory}/nested/package.json`;
	write(`${directory}/package.json`, JSON.stringify({ type: "module" }));
	write(`${directory}/nested/entry.js`, "globalThis.value = 1;");
	const goal = () => buildModuleGraph(entry).modules.get(entry)!.goal;

	expect(goal()).toBe("module");
	write(metadata, JSON.stringify({ type: "commonjs" }));
	expect(goal()).toBe("cjs");
	rmSync(path.join(root, metadata));
	expect(goal()).toBe("module");
	write(metadata, "{");
	expect(goal()).toBe("module");
	write(metadata, JSON.stringify({ type: "commonjs" }));
	expect(goal()).toBe("cjs");
});

test.each(["main", "exports"] as const)(
	"refreshes package %s targets for bare and directory imports between graph builds",
	(field) => {
		const name = `changing-package-${field}`;
		const directory = `node_modules/${name}`;
		const entry = path.join(root, `${name}.mjs`);
		const parseCache = new ModuleParseCache();
		write(`${name}.mjs`, `import "${name}"; import "./${directory}";`);
		write(`${directory}/before.mjs`, 'export default "before";');
		write(`${directory}/after.mjs`, 'export default "after";');

		for (const target of ["before", "after"]) {
			write(
				`${directory}/package.json`,
				JSON.stringify({ type: "module", [field]: `./${target}.mjs` }),
			);
			const graph = buildModuleGraph(entry, { parseCache });
			expect(
				graph.modules
					.get(entry)!
					.dependencies.map((dependency) => dependency.resolvedPath),
			).toEqual(Array(2).fill(path.join(root, directory, `${target}.mjs`)));
		}
	},
);

test("explicit entry goals and goal-specific extensions take precedence over package type", () => {
	write("goal-precedence/package.json", JSON.stringify({ type: "module" }));
	write("goal-precedence/entry.js", `globalThis.value = 1;\n`);
	write("goal-precedence/explicit-module.js", `export const value = 1;\n`);
	write("goal-precedence/forced.cjs", `module.exports = 1;\n`);
	write("goal-precedence/forced.mjs", `export const value = 1;\n`);

	const explicitScript = buildModuleGraph(path.join(root, "goal-precedence/entry.js"), {
		entryGoal: "script",
	});
	const override = buildModuleGraph(
		path.join(root, "goal-precedence/explicit-module.js"),
		{
			entryGoal: "script",
			goalOverride: "module",
		},
	);
	const cjs = buildModuleGraph(path.join(root, "goal-precedence/forced.cjs"));
	const module = buildModuleGraph(path.join(root, "goal-precedence/forced.mjs"));

	expect(explicitScript.modules.get(explicitScript.entry)!.goal).toBe("script");
	expect(override.modules.get(override.entry)!.goal).toBe("module");
	expect(cjs.modules.get(cjs.entry)!.goal).toBe("cjs");
	expect(module.modules.get(module.entry)!.goal).toBe("module");
});

test("traverses the complete pinned Express initialization graph", () => {
	const entry = path.resolve("tests/fixtures/express-5/app.js");
	const graph = buildModuleGraph(entry, { buildConfig: defaultConfig });

	expect(graph.modules.has("node:http")).toBe(true);
	for (const name of [
		"URL",
		"Url",
		"fileURLToPath",
		"format",
		"parse",
		"pathToFileURL",
		"urlToHttpOptions",
	]) {
		expect(graph.modules.get("node:url")?.host?.named).toContain(name);
	}
	expect(graph.modules.get("node:querystring")?.host?.named).toEqual(
		expect.arrayContaining([
			"decode",
			"encode",
			"escape",
			"parse",
			"stringify",
			"unescape",
			"unescapeBuffer",
		]),
	);
	for (const name of ["Socket", "connect", "createConnection", "isIP"]) {
		expect(graph.modules.get("node:net")?.host?.named).toContain(name);
	}
});

test("requires an explicit stripper for TypeScript and applies it across the graph", () => {
	write("typed-entry.mts", `import { value } from "./typed-dep.ts";\nvalue;\n`);
	write("typed-dep.ts", `export const value: number = 1;\n`);

	expect(() => buildModuleGraph(path.join(root, "typed-entry.mts"))).toThrow(
		/BuildModuleGraphOptions\.stripTypes/,
	);
	const seen: Array<string> = [];
	const graph = buildModuleGraph(path.join(root, "typed-entry.mts"), {
		dependencyGoalOverride: "module",
		stripTypes(source, filePath) {
			seen.push(path.basename(filePath));
			return stripCompactTypes(source, filePath);
		},
	});
	expect(seen).toEqual(["typed-entry.mts", "typed-dep.ts"]);
	expect(
		graph.modules.get(path.join(root, "typed-dep.ts"))!.parsed.ast.body,
	).toHaveLength(1);
});

test("parses Node-compatible erasable TypeScript through the compact product path", () => {
	write(
		"compact-entry.mts",
		`import { value, type Value } from "./compact-dep.ts";
interface Dependencies {
	readonly value: Value;
}
const select = <Selected,>({ value }: Dependencies): Selected =>
	value as Selected;
select<Value>({ value });
`,
	);
	write(
		"compact-dep.ts",
		`export type Value = { readonly name: string };
export const value: Value = { name: "compact" };
`,
	);

	const graph = buildModuleGraph(path.join(root, "compact-entry.mts"), {
		dependencyGoalOverride: "module",
		stripTypes: stripCompactTypes,
	});
	expect(graph.modules.size).toBe(2);
});

test("strips catalog source types by physical path while preserving virtual module identity", () => {
	write("typed-platform/workers/package.json", JSON.stringify({ type: "module" }));
	write(
		"typed-platform-entry.mjs",
		`import { createPool } from "maligator:workers"; createPool({ value: 41 });`,
	);
	write(
		"typed-platform/workers/runtime.ts",
		`import type { PoolOptions } from "./types-only.ts";
import { increment } from "./helper.ts";
export function createPool(options: PoolOptions): number {
	return increment(options.value);
}
`,
	);
	write(
		"typed-platform/workers/helper.ts",
		`export function increment(value: number): number { return value + 1; }`,
	);
	const entry = path.join(root, "typed-platform-entry.mjs");
	const platformSourceRoot = path.join(root, "typed-platform");
	const runtimePath = path.join(platformSourceRoot, "workers/runtime.ts");
	const helperPath = path.join(platformSourceRoot, "workers/helper.ts");
	expect(() => buildModuleGraph(entry, { platformSourceRoot })).toThrow(
		/TypeScript module 'maligator:workers' requires BuildModuleGraphOptions\.stripTypes/,
	);
	const stripped: Array<string> = [];
	const graph = buildModuleGraph(entry, {
		platformSourceRoot,
		stripTypes(source, filePath) {
			stripped.push(filePath);
			return stripCompactTypes(source, filePath);
		},
	});
	expect(stripped).toEqual([runtimePath, helperPath]);
	expect(graph.modules.get("maligator:workers")).toMatchObject({
		path: "maligator:workers",
		sourcePath: runtimePath,
		dependencies: [
			{ kind: "import", specifier: "./helper.ts", resolvedPath: helperPath },
		],
	});
	expect(graph.modules.has(helperPath)).toBe(true);
	expect(graph.modules.size).toBe(3);
});

test("records dependency specifiers, kinds, and resolutions", () => {
	const graph = buildModuleGraph(path.join(root, "entry.mjs"));

	expect(depSummary(graph, "entry.mjs")).toEqual([
		{ specifier: "./a.mjs", kind: "import", resolved: "a.mjs" },
		{ specifier: "./b.mjs", kind: "import", resolved: "b.mjs" },
		{ specifier: "pkg", kind: "import", resolved: pkgIndex },
		{ specifier: "./a.mjs", kind: "export", resolved: "a.mjs" },
		{ specifier: "./dynamic.mjs", kind: "dynamic", resolved: "dynamic.mjs" },
	]);
});

test("evaluation order puts static dependencies before dependents, entry last", () => {
	const graph = buildModuleGraph(path.join(root, "entry.mjs"));
	const order = graph.evaluationOrder.map(rel);

	expect(order.at(-1)).toBe("entry.mjs");

	const before = (earlier: string, later: string) =>
		order.indexOf(earlier) < order.indexOf(later);
	expect(before("b.mjs", "a.mjs")).toBe(true);
	expect(before("a.mjs", "entry.mjs")).toBe(true);
	expect(before("b.mjs", "entry.mjs")).toBe(true);
	expect(before(pkgIndex, "entry.mjs")).toBe(true);

	// A dynamically imported module is evaluated when import() runs, not as part
	// of the static evaluation order.
	expect(order).not.toContain("dynamic.mjs");
});

test("detects the cycle as a strongly-connected component", () => {
	const graph = buildModuleGraph(path.join(root, "entry.mjs"));

	const cycleSets = graph.cycles.map((component) => new Set(component.map(rel)));
	expect(cycleSets).toContainEqual(new Set(["cycle-a.mjs", "cycle-b.mjs"]));
});

test("extracts require() dependencies from a CommonJS module", () => {
	const graph = buildModuleGraph(path.join(root, "cjs-entry.cjs"));

	expect(graph.modules.get(graph.entry)!.goal).toBe("cjs");
	expect(depSummary(graph, "cjs-entry.cjs")).toEqual([
		{ specifier: "./cjs-b.cjs", kind: "require", resolved: "cjs-b.cjs" },
		// Nested in a function body, still discovered by the whole-tree walk.
		{ specifier: "./cjs-c.cjs", kind: "require", resolved: "cjs-c.cjs" },
		// Computed `require(name)` — unresolvable statically.
		{ specifier: null, kind: "require", resolved: null },
	]);

	// Resolved require edges are static, so they order dependencies before the
	// entry; the computed one does not participate.
	const order = graph.evaluationOrder.map(rel);
	expect(order.at(-1)).toBe("cjs-entry.cjs");
	expect(order.indexOf("cjs-b.cjs")).toBeLessThan(order.indexOf("cjs-entry.cjs"));
});

test("retains a missing literal require caught in the same execution context", () => {
	write(
		"optional-require.cjs",
		`function probe() {
	try {
		return require("missing-optional-package");
	} catch (error) {
		return error;
	}
}
module.exports = probe();
`,
	);
	const graph = buildModuleGraph(path.join(root, "optional-require.cjs"));
	expect(graph.modules.get(graph.entry)!.dependencies).toContainEqual(
		expect.objectContaining({
			specifier: "missing-optional-package",
			kind: "require",
			resolvedPath: null,
			catchableMissing: true,
		}),
	);
});

test("rejects missing requires not dynamically protected by a catch", () => {
	write(
		"optional-nested-function.cjs",
		`try {
	const later = () => require("missing-from-nested-function");
	globalThis.later = later;
} catch {}
`,
	);
	expect(() => buildModuleGraph(path.join(root, "optional-nested-function.cjs"))).toThrow(
		/Cannot resolve 'missing-from-nested-function'/,
	);

	write(
		"optional-finally.cjs",
		`try {
	require("missing-from-try-finally");
} finally {}
`,
	);
	expect(() => buildModuleGraph(path.join(root, "optional-finally.cjs"))).toThrow(
		/Cannot resolve 'missing-from-try-finally'/,
	);
});

test("resolves node: CommonJS built-ins to their canonical host identity", () => {
	write("cjs-node.cjs", `module.exports = require("node:path");\n`);
	const graph = buildModuleGraph(path.join(root, "cjs-node.cjs"), {
		buildConfig: defaultConfig,
	});
	expect(graph.modules.get(graph.entry)!.dependencies[0]!.resolvedPath).toBe("node:path");
	expect(graph.modules.get("node:path")?.host?.id).toBe("node:path");
});

test("canonicalizes bare CommonJS built-ins to the same node: host module", () => {
	write("cjs-bare-path.cjs", `module.exports = require("path");\n`);
	const graph = buildModuleGraph(path.join(root, "cjs-bare-path.cjs"), {
		buildConfig: defaultConfig,
	});
	expect(graph.modules.get(graph.entry)!.dependencies[0]!.resolvedPath).toBe("node:path");
	expect(
		[...graph.modules.keys()].filter((modulePath) => modulePath === "node:path"),
	).toHaveLength(1);
});

test("loads JSON an ES module imports as a module whose only export is its value", () => {
	write(
		"json-import.mjs",
		`import data from "./imported.json" with { type: "json" };\nglobalThis.sink = data;\n`,
	);
	write("imported.json", `{"answer":42}\n`);
	write(
		"json-named.mjs",
		`import { answer } from "./imported.json" with { type: "json" };\nglobalThis.sink = answer;\n`,
	);
	const jsonPath = path.join(root, "imported.json");

	const graph = buildModuleGraph(path.join(root, "json-import.mjs"));

	expect(graph.modules.get(jsonPath)?.goal).toBe("module");
	expect(() =>
		linkModules(loadEntrypointAndRunSemanticAnalysis(path.join(root, "json-named.mjs"))),
	).toThrow("does not export 'answer'");
});

test("loads JSON a CommonJS module requires as a CommonJS module", () => {
	write("cjs-json.cjs", `module.exports = require("./data.json");\n`);
	write("data.json", `{"answer":42,"__proto__":{"own":true}}\n`);
	const graph = buildModuleGraph(path.join(root, "cjs-json.cjs"));
	const jsonPath = path.join(root, "data.json");

	expect(graph.modules.get(jsonPath)?.goal).toBe("cjs");
	expect(graph.modules.get(jsonPath)?.source).toBe(
		`{"answer":42,"__proto__":{"own":true}}\n`,
	);
	expect(graph.modules.get(jsonPath)?.parsed.ast.body).toHaveLength(1);
});

test("links a file imported as text or bytes apart from its JavaScript module", () => {
	write(
		"data-import.mjs",
		`import code from "./data-target.mjs";
import text from "./data-target.mjs" with { type: "text" };
import bytes from "./data-target.mjs" with { type: "bytes" };
export { default as again } from "./data-target.mjs" with { type: "text" };
globalThis.sink = [code, text, bytes, import("./data-target.mjs", { with: { type: "text" } })];
`,
	);
	write("data-target.mjs", `export default "code";\n`);
	const entry = path.join(root, "data-import.mjs");
	const target = path.join(root, "data-target.mjs");

	const graph = buildModuleGraph(entry);
	const targets = graph.modules
		.get(entry)!
		.dependencies.map((dependency) => dependency.resolvedPath);

	expect(new Set(targets).size).toBe(3);
	expect(targets.filter((resolved) => resolved === target)).toHaveLength(1);
	expect(targets.at(-1)).toBe(targets[1]);
	for (const resolved of new Set(targets)) {
		expect(graph.modules.get(resolved!)?.dependencies).toEqual([]);
	}
	expect(() => linkModules(loadEntrypointAndRunSemanticAnalysis(entry))).not.toThrow();
});

test("rejects a text import of a host module", () => {
	write(
		"data-host.mjs",
		`import text from "node:path" with { type: "text" };\nvoid text;\n`,
	);

	expect(() =>
		buildModuleGraph(path.join(root, "data-host.mjs"), { buildConfig: defaultConfig }),
	).toThrow("only files hold data modules");
});

test("records unresolved dynamic imports without adding graph nodes", () => {
	write(
		"unresolved-dynamic.mjs",
		`import("./missing.mjs");\nconst name = "./also-missing.mjs";\nimport(name);\n`,
	);
	const graph = buildModuleGraph(path.join(root, "unresolved-dynamic.mjs"));

	expect(depSummary(graph, "unresolved-dynamic.mjs")).toEqual([
		{ specifier: "./missing.mjs", kind: "dynamic", resolved: null },
		{ specifier: null, kind: "dynamic", resolved: null },
	]);
	// A computed import may load a source builtin by name, so those providers join.
	expect(
		[...graph.modules.keys()].filter((id) => !id.startsWith("node:")).map(rel),
	).toEqual(["unresolved-dynamic.mjs"]);
});

test("still rejects an unresolved static import", () => {
	write("unresolved-static.mjs", `import "./missing.mjs";\n`);
	expect(() => buildModuleGraph(path.join(root, "unresolved-static.mjs"))).toThrow(
		SyntaxError,
	);
});

test("resolves packages with the node condition unless the build replaces the conditions", () => {
	// Declaration order lists `node` before `import`, so `node` wins WHEN active.
	write(
		"node_modules/ordered/package.json",
		JSON.stringify({
			type: "module",
			exports: { browser: "./browser.mjs", node: "./node.mjs", import: "./import.mjs" },
		}),
	);
	write("node_modules/ordered/browser.mjs", `export const selected = "browser";\n`);
	write("node_modules/ordered/node.mjs", `export const selected = "node";\n`);
	write("node_modules/ordered/import.mjs", `export const selected = "import";\n`);
	write("ordered-entry.mjs", `import { selected } from "ordered";\n`);
	const resolved = (conditions?: Array<string>) =>
		depSummary(
			buildModuleGraph(path.join(root, "ordered-entry.mjs"), {
				buildConfig: resolveBuildConfig(conditions ? { modules: { conditions } } : {}),
			}),
			"ordered-entry.mjs",
		)[0]?.resolved;

	expect(resolved()).toBe(path.join("node_modules", "ordered", "node.mjs"));
	expect(resolved(["maligator"])).toBe(
		path.join("node_modules", "ordered", "import.mjs"),
	);
	expect(resolved(["browser"])).toBe(path.join("node_modules", "ordered", "browser.mjs"));
});

test("selects package export conditions by dependency kind", () => {
	write(
		"node_modules/dual/package.json",
		JSON.stringify({
			type: "module",
			exports: { import: "./import.mjs", require: "./require.cjs" },
		}),
	);
	write("node_modules/dual/import.mjs", `export default "import";\n`);
	write("node_modules/dual/require.cjs", `module.exports = "require";\n`);
	write("dual-import.mjs", `import value from "dual";\nglobalThis.sink = value;\n`);
	write("dual-require.cjs", `module.exports = require("dual");\n`);

	expect(
		depSummary(buildModuleGraph(path.join(root, "dual-import.mjs")), "dual-import.mjs"),
	).toEqual([
		{
			specifier: "dual",
			kind: "import",
			resolved: path.join("node_modules", "dual", "import.mjs"),
		},
	]);
	expect(
		depSummary(buildModuleGraph(path.join(root, "dual-require.cjs")), "dual-require.cjs"),
	).toEqual([
		{
			specifier: "dual",
			kind: "require",
			resolved: path.join("node_modules", "dual", "require.cjs"),
		},
	]);
});

test("does not fall back to main when package exports blocks the root", () => {
	write(
		"node_modules/blocked/package.json",
		JSON.stringify({
			type: "module",
			exports: { "./feature": "./feature.mjs" },
			main: "./main.mjs",
		}),
	);
	write("node_modules/blocked/feature.mjs", `export const feature = 1;\n`);
	write("node_modules/blocked/main.mjs", `export const fallback = 1;\n`);
	write("blocked-entry.mjs", `import "blocked";\n`);

	expect(() => buildModuleGraph(path.join(root, "blocked-entry.mjs"))).toThrow(
		/not exported by blocked/,
	);
});

test("resolves wildcard package exports", () => {
	write(
		"node_modules/pattern/package.json",
		JSON.stringify({ type: "module", exports: { "./dist/*": "./dist/*.js" } }),
	);
	write("node_modules/pattern/dist/feature.js", `export const value = 42;\n`);
	write("pattern.mjs", `import { value } from "pattern/dist/feature";\nvalue;\n`);

	const graph = buildModuleGraph(path.join(root, "pattern.mjs"));
	expect(graph.modules.get(graph.entry)!.dependencies[0]!.resolvedPath).toBe(
		path.join(root, "node_modules/pattern/dist/feature.js"),
	);
});

test.each([
	["import", "index.mjs", 'import "linked-only";\n'],
	["require", "index.cjs", 'require("linked-only");\n'],
])(
	"a package's %s does not find a package only under node_modules/node_modules",
	(kind, file, source) => {
		const directory = `link-walk-${kind}`;
		write(`${directory}/node_modules/node_modules/linked-only/index.js`, "");
		write(`${directory}/node_modules/consumer/${file}`, source);
		write(`${directory}/entry.mjs`, `import "consumer/${file}";\n`);

		expect(() => buildModuleGraph(path.join(root, directory, "entry.mjs"))).toThrow(
			/cannot find package 'linked-only'/,
		);
	},
);

function linkAt(target: string, relativePath: string) {
	mkdirSync(path.dirname(path.join(root, relativePath)), { recursive: true });
	symlinkSync(target, path.join(root, relativePath));
}

test("re-resolves a retained module after its package link is retargeted", () => {
	const directory = path.join(root, "retargeted-link");
	const entry = path.join(directory, "entry.mjs");
	write("retargeted-link/store/v1/index.mjs", "export {};\n");
	write("retargeted-link/store/v2/index.mjs", "export {};\n");
	write("retargeted-link/middle.mjs", 'import "linked";\n');
	write("retargeted-link/entry.mjs", 'import "./middle.mjs";\n');
	const retarget = (version: string) => {
		rmSync(path.join(directory, "node_modules/linked"), { force: true });
		linkAt(`../store/${version}`, "retargeted-link/node_modules/linked");
	};
	const parseCache = new ModuleParseCache();
	const resolvedPackage = (graph: ReturnType<typeof buildModuleGraph>) =>
		path.relative(
			directory,
			graph.modules.get(path.join(directory, "middle.mjs"))!.dependencies[0]!
				.resolvedPath!,
		);

	retarget("v1");
	const graph = buildModuleGraph(entry, { parseCache });
	expect(resolvedPackage(graph)).toBe("store/v1/index.mjs");
	retarget("v2");
	// What a cached build keeps after checking its module files.
	const published = resolutionInputsBeyondFiles(
		graph.resolutionInputs,
		graph.modules.keys(),
	);
	expect(published.every(moduleResolutionInputUnchanged)).toBe(false);
	expect(resolvedPackage(buildModuleGraph(entry, { parseCache }))).toBe(
		"store/v2/index.mjs",
	);
});

test("a cached build checks a package link rather than each path through it", () => {
	const directory = path.join(root, "link-checks");
	write(
		"link-checks/store/linked/package.json",
		JSON.stringify({
			type: "module",
			exports: { ".": "./index.mjs", "./other": "./other.mjs" },
		}),
	);
	write("link-checks/store/linked/index.mjs", "export {};\n");
	write("link-checks/store/linked/other.mjs", "export {};\n");
	write("link-checks/entry.mjs", 'import "linked";\nimport "linked/other";\n');
	linkAt("../store/linked", "link-checks/node_modules/linked");

	const graph = buildModuleGraph(path.join(directory, "entry.mjs"));
	const published = resolutionInputsBeyondFiles(graph.resolutionInputs, [
		...graph.modules.keys(),
		path.join(directory, "store/linked/package.json"),
	]);
	const packageLink = path.join(directory, "node_modules/linked");
	expect(
		published.map(([key]) => key.slice(5)).filter((file) => file.startsWith(packageLink)),
	).toEqual([packageLink]);
});

test("a package inside node_modules finds its nested and sibling dependencies", () => {
	write("sibling-walk/node_modules/sibling/index.js", "");
	write("sibling-walk/node_modules/consumer/node_modules/nested/index.js", "");
	write(
		"sibling-walk/node_modules/consumer/index.mjs",
		'import "nested";\nimport "sibling";\n',
	);
	write("sibling-walk/entry.mjs", 'import "consumer";\n');

	const graph = buildModuleGraph(path.join(root, "sibling-walk/entry.mjs"));
	expect(
		depSummary(graph, "sibling-walk/node_modules/consumer/index.mjs").map(
			(dependency) => dependency.resolved,
		),
	).toEqual([
		"sibling-walk/node_modules/consumer/node_modules/nested/index.js",
		"sibling-walk/node_modules/sibling/index.js",
	]);
});

function resolvedDependency(entry: string): string {
	const graph = buildModuleGraph(path.join(root, entry));
	return path.relative(
		root,
		graph.modules.get(graph.entry)!.dependencies[0]!.resolvedPath!,
	);
}

function writePackage(name: string, manifest: object, files: Record<string, string>) {
	write(
		`node_modules/${name}/package.json`,
		JSON.stringify({ type: "module", ...manifest }),
	);
	for (const [file, source] of Object.entries(files))
		write(`node_modules/${name}/${file}`, source);
}

test("a null exports target hides the subpaths a broader pattern exposes", () => {
	writePackage(
		"hidden",
		{ exports: { "./*": "./src/*.js", "./internal/*": null } },
		{ "src/public.js": "export {};\n", "src/internal/secret.js": "export {};\n" },
	);
	write("hidden-public.mjs", `import "hidden/public";\n`);
	write("hidden-internal.mjs", `import "hidden/internal/secret";\n`);

	expect(resolvedDependency("hidden-public.mjs")).toBe(
		"node_modules/hidden/src/public.js",
	);
	expect(() => buildModuleGraph(path.join(root, "hidden-internal.mjs"))).toThrow(
		/not exported by hidden/,
	);
});

test("a matching condition with a null target stops condition matching", () => {
	writePackage(
		"no-import",
		{ exports: { import: null, default: "./index.js" } },
		{ "index.js": "export {};\n" },
	);
	write("no-import.mjs", `import "no-import";\n`);

	expect(() => buildModuleGraph(path.join(root, "no-import.mjs"))).toThrow(
		/not exported by no-import/,
	);
});

test("the most specific exports pattern decides without falling back", () => {
	writePackage(
		"specific",
		{ exports: { "./feature/*": "./generic/*.js", "./feature/fast/*": "./fast/*.js" } },
		{ "generic/fast/a.js": "export {};\n", "fast/a.js": "export {};\n" },
	);
	write("specific.mjs", `import "specific/feature/fast/a";\n`);

	expect(resolvedDependency("specific.mjs")).toBe("node_modules/specific/fast/a.js");
});

test("rejects exports targets that leave the package", () => {
	writePackage("escape", { exports: { "./*": "./*/../../outside.js" } }, {});
	write("escape.mjs", `import "escape/x";\n`);

	expect(() => buildModuleGraph(path.join(root, "escape.mjs"))).toThrow(
		/invalid package target/,
	);
});

test("rejects exports that mix subpaths and conditions", () => {
	writePackage(
		"mixed",
		{ exports: { ".": "./index.js", import: "./index.js" } },
		{ "index.js": "export {};\n" },
	);
	write("mixed.mjs", `import "mixed";\n`);

	expect(() => buildModuleGraph(path.join(root, "mixed.mjs"))).toThrow(/mix subpaths/);
});

test("an exports fallback array skips invalid targets", () => {
	writePackage(
		"fallback",
		{ exports: { ".": ["../outside.js", "./index.js"] } },
		{ "index.js": "export {};\n" },
	);
	write("fallback.mjs", `import "fallback";\n`);

	expect(resolvedDependency("fallback.mjs")).toBe("node_modules/fallback/index.js");
});

test("resolves package imports to package files and other packages", () => {
	writePackage(
		"imported-dep",
		{ exports: { "./*": "./lib/*.js" } },
		{
			"lib/tool.js": "export {};\n",
		},
	);
	write(
		"imports-scope/package.json",
		JSON.stringify({
			type: "module",
			imports: { "#config": { import: "./config.js" }, "#dep/*": "imported-dep/*" },
		}),
	);
	write("imports-scope/config.js", "export {};\n");
	write("imports-scope/local.mjs", `import "#config";\n`);
	write("imports-scope/external.mjs", `import "#dep/tool";\n`);
	write("imports-scope/missing.mjs", `import "#absent";\n`);

	expect(resolvedDependency("imports-scope/local.mjs")).toBe("imports-scope/config.js");
	expect(resolvedDependency("imports-scope/external.mjs")).toBe(
		"node_modules/imported-dep/lib/tool.js",
	);
	expect(() => buildModuleGraph(path.join(root, "imports-scope/missing.mjs"))).toThrow(
		/package import '#absent' is not defined/,
	);
});

test("a package imports its own name through its exports", () => {
	write(
		"self-package/package.json",
		JSON.stringify({
			name: "self-package",
			type: "module",
			exports: { "./util": "./util.js" },
		}),
	);
	write("self-package/util.js", "export {};\n");
	write("self-package/main.mjs", `import "self-package/util";\n`);

	expect(resolvedDependency("self-package/main.mjs")).toBe("self-package/util.js");
});

test("resolves supported node:* imports to virtual host modules without reading from disk", () => {
	write(
		"node-host.mjs",
		`import { join } from "node:path";\nimport { readFileSync } from "node:fs";\nglobalThis.sink = [join, readFileSync];\n`,
	);
	const graph = buildModuleGraph(path.join(root, "node-host.mjs"), {
		buildConfig: defaultConfig,
	});

	// The importer's edges carry the canonical specifier as the resolved identity.
	const entry = graph.modules.get(path.join(root, "node-host.mjs"))!;
	expect(entry.dependencies).toEqual([
		expect.objectContaining({
			specifier: "node:path",
			kind: "import",
			resolvedPath: "node:path",
		}),
		expect.objectContaining({
			specifier: "node:fs",
			kind: "import",
			resolvedPath: "node:fs",
		}),
	]);

	// Virtual records keyed by specifier, marked host, with no on-disk source.
	const pathMod = graph.modules.get("node:path")!;
	expect(pathMod.host?.id).toBe("node:path");
	expect(pathMod.goal).toBe("module");
	expect(pathMod.source).toBe("");
	expect(pathMod.dependencies).toEqual([]);

	// Static host imports still order before their dependent (entry last).
	expect(graph.evaluationOrder).toContain("node:path");
	expect(graph.evaluationOrder.indexOf("node:path")).toBeLessThan(
		graph.evaluationOrder.indexOf(path.join(root, "node-host.mjs")),
	);
});

test("canonicalizes the promise-based filesystem submodule", () => {
	write(
		"fs-promises.mjs",
		`import fsPromises, { readdir } from "fs/promises";\n` +
			`globalThis.sink = [fsPromises, readdir];\n`,
	);
	const graph = buildModuleGraph(path.join(root, "fs-promises.mjs"), {
		buildConfig: defaultConfig,
	});
	expect(graph.modules.get(graph.entry)!.dependencies[0]!.resolvedPath).toBe(
		"node:fs/promises",
	);
	expect(graph.modules.get("node:fs/promises")?.host).toMatchObject({
		hasDefault: true,
		installer: "mal_host_install_node_fs_promises",
	});
	expect(graph.modules.get("node:fs/promises")?.host?.named).toContain("readdir");
});

test("links optional child-process backends while rejecting unknown unused imports", () => {
	write(
		"optional-child-process.mjs",
		`import { fork } from "node:child_process"; export function subprocess(file) { return fork(file); }`,
	);
	const supported = loadEntrypointAndRunSemanticAnalysis(
		path.join(root, "optional-child-process.mjs"),
		{ buildConfig: defaultConfig },
	);
	expect(() => linkModules(supported)).not.toThrow();
	write("unknown-child-process.mjs", `import { missing } from "node:child_process";`);
	const unknown = loadEntrypointAndRunSemanticAnalysis(
		path.join(root, "unknown-child-process.mjs"),
		{ buildConfig: defaultConfig },
	);
	expect(() => linkModules(unknown)).toThrow(
		/node:child_process does not export 'missing'/,
	);
});

test("links unmodified Tinypool's thread bootstrap and optional backend imports", () => {
	const program = loadEntrypointAndRunSemanticAnalysis(
		path.resolve("tests/local/tinypool-workers/main.mjs"),
		{ buildConfig: defaultConfig, stripTypes: stripCompactTypes },
	);
	expect(() => linkModules(program)).not.toThrow();
	expect(
		program.files.some((file) => file.path.endsWith("tinypool/dist/entry/worker.js")),
	).toBe(true);
});

test("resolves a node:* import without configuration", () => {
	write("node-default.mjs", `import { join } from "node:path";\n`);
	const graph = buildModuleGraph(path.join(root, "node-default.mjs"));
	expect(graph.modules.get("node:path")?.host?.id).toBe("node:path");
});

test("resolves a toolchain-owned virtual ESM module", () => {
	write(
		"virtual-entry.mts",
		`import { test } from "maligator:test"; test("ok", () => {});`,
	);
	const graph = buildModuleGraph(path.join(root, "virtual-entry.mts"), {
		stripTypes: (source) => source,
		virtualModules: new Map([
			[
				"maligator:test",
				{
					source: `export function test(name, callback) { callback(name); }\n`,
				},
			],
		]),
	});

	expect(graph.evaluationOrder).toEqual(["maligator:test", graph.entry]);
	expect(graph.modules.get("maligator:test")).toMatchObject({
		path: "maligator:test",
		goal: "module",
		virtual: true,
		dependencies: [],
	});
});

test("toolchain source transforms preserve original module identities", () => {
	const entry = path.join(root, "transformed-entry.mjs");
	write("transformed-entry.mjs", `globalThis.events.push("body");\n`);
	const graph = buildModuleGraph(entry, {
		transformSource: {
			files: new Set([entry]),
			transform: (source) => `globalThis.events.push("before");${source}`,
		},
	});
	const record = graph.modules.get(entry)!;
	expect(record.source).toBe(`globalThis.events.push("body");\n`);
	expect(record.parsed.ast.body).toHaveLength(2);
});

test("parse caches distinguish transformed source from the on-disk module", () => {
	const entry = path.join(root, "cached-transformed-entry.mjs");
	write("cached-transformed-entry.mjs", `globalThis.events.push("body");\n`);
	const parseCache = new ModuleParseCache();
	const plain = buildModuleGraph(entry, { parseCache });
	const transformed = buildModuleGraph(entry, {
		parseCache,
		transformSource: {
			files: new Set([entry]),
			transform: (source) => `globalThis.events.push("before");${source}`,
		},
	});

	expect(plain.modules.get(entry)!.parsed.ast.body).toHaveLength(1);
	expect(transformed.modules.get(entry)!.parsed.ast.body).toHaveLength(2);
	expect(parseCache.statistics()).toEqual({ hits: 0, misses: 2 });
});

test("rejects an unknown node:* built-in clearly", () => {
	write("node-unknown.mjs", `import "node:repl";\n`);
	expect(() =>
		buildModuleGraph(path.join(root, "node-unknown.mjs"), { buildConfig: defaultConfig }),
	).toThrow(/unknown node built-in module 'node:repl'/);
});

test("canonicalizes a bare ESM path specifier to the host built-in", () => {
	write("bare-path.mjs", `import { join } from "path";\njoin;\n`);
	const graph = buildModuleGraph(path.join(root, "bare-path.mjs"), {
		buildConfig: defaultConfig,
	});
	expect(graph.modules.get(graph.entry)!.dependencies[0]!.resolvedPath).toBe("node:path");
});

test("applies an exact module alias before resolution", () => {
	write("aliased.mjs", `export const answer = 42;\n`);
	write("alias-entry.mjs", `import { answer } from "package-entry";\nanswer;\n`);
	const graph = buildModuleGraph(path.join(root, "alias-entry.mjs"), {
		buildConfig: resolveBuildConfig({
			modules: { aliases: { "package-entry": "./aliased.mjs" } },
		}),
	});
	expect(graph.modules.get(graph.entry)?.dependencies[0]?.resolvedPath).toBe(
		path.join(root, "aliased.mjs"),
	);
});

test("gives supported bare assert precedence over npm packages", () => {
	write("node_modules/assert/package.json", `{"main":"index.js"}\n`);
	write("node_modules/assert/index.js", `module.exports = "npm-shadow";\n`);
	write("bare-assert.cjs", `module.exports = require("assert");\n`);
	const graph = buildModuleGraph(path.join(root, "bare-assert.cjs"), {
		buildConfig: defaultConfig,
	});
	expect(graph.modules.get(graph.entry)!.dependencies[0]!.resolvedPath).toBe(
		"node:assert",
	);
});

test("does not treat prefix-only node:test as a bare core module", () => {
	write("bare-test.cjs", `module.exports = require("test");\n`);
	expect(() =>
		buildModuleGraph(path.join(root, "bare-test.cjs"), { buildConfig: defaultConfig }),
	).toThrow(/Cannot resolve 'test'/);
});

test("canonicalizes node:process and bare process to the shared host module", () => {
	write(
		"node-process.mjs",
		`import process, { emitWarning, env } from "node:process";\n` +
			`globalThis.sink = [process, emitWarning, env];\n`,
	);
	const graph = buildModuleGraph(path.join(root, "node-process.mjs"), {
		buildConfig: defaultConfig,
	});
	expect(graph.modules.get("node:process")?.host).toEqual(
		expect.objectContaining({
			hasDefault: true,
			installer: "mal_host_install_process",
		}),
	);

	write("bare-process.cjs", `module.exports = require("process");\n`);
	const bareGraph = buildModuleGraph(path.join(root, "bare-process.cjs"), {
		buildConfig: defaultConfig,
	});
	expect(bareGraph.modules.get(bareGraph.entry)!.dependencies[0]!.resolvedPath).toBe(
		"node:process",
	);
});

test("a literal dynamic import of a supported node:* resolves to its host module", () => {
	write(
		"dyn-node.mjs",
		`async function f() {\n\treturn import("node:crypto");\n}\nglobalThis.sink = f;\n`,
	);
	const graph = buildModuleGraph(path.join(root, "dyn-node.mjs"), {
		buildConfig: defaultConfig,
	});
	expect(graph.modules.get(graph.entry)?.dependencies).toEqual([
		expect.objectContaining({
			specifier: "node:crypto",
			kind: "dynamic",
			resolvedPath: "node:crypto",
		}),
	]);
	expect(graph.modules.get("node:crypto")?.host?.id).toBe("node:crypto");
});

test("a literal dynamic import of an unknown node:* is rejected, not deferred", () => {
	write("dyn-unknown.mjs", `import("node:repl");\n`);
	expect(() =>
		buildModuleGraph(path.join(root, "dyn-unknown.mjs"), { buildConfig: defaultConfig }),
	).toThrow(/unknown node built-in module 'node:repl'/);
});

test("a computed dynamic import of a node: string is deferred (only literals are checked)", () => {
	write("dyn-computed.mjs", `const m = "node:zlib";\nimport(m);\n`);
	const graph = buildModuleGraph(path.join(root, "dyn-computed.mjs"), {
		buildConfig: defaultConfig,
	});
	const entry = graph.modules.get(path.join(root, "dyn-computed.mjs"))!;
	expect(entry.dependencies).toEqual([
		{ specifier: null, kind: "dynamic", resolvedPath: null },
	]);
});

/** Resolution inputs of `<name>/entry.mjs`, which imports `./lib/value` and finds `lib/value.mjs`. */
function probedGraph(name: string): ReadonlyArray<ModuleResolutionInput> {
	write(`${name}/lib/value.mjs`, "export const value = 1;\n");
	write(
		`${name}/entry.mjs`,
		'import { value } from "./lib/value"; console.log(value);\n',
	);
	return buildModuleGraph(path.join(root, name, "entry.mjs")).resolutionInputs;
}

// A walk that starts well after the fixture was written lets its directories vouch for probes.
const settledWalk = () => Date.now() + 60_000;

test("grouped absent probes see a file created where one of them looked", () => {
	const grouped = groupAbsentProbes(probedGraph("absent-created"), settledWalk());
	expect(grouped.absent.every(absentProbesUnchanged)).toBe(true);
	write("absent-created/lib/value.js", "export const value = 2;\n");
	expect(grouped.absent.every(absentProbesUnchanged)).toBe(false);
});

test("grouped absent probes hold after an unrelated entry changes their directory", () => {
	const grouped = groupAbsentProbes(probedGraph("absent-unrelated"), settledWalk());
	write("absent-unrelated/lib/notes.txt", "unrelated\n");
	expect(grouped.absent.every(absentProbesUnchanged)).toBe(true);
});

test("a probe through a dangling link sees the link's target appear", () => {
	mkdirSync(path.join(root, "absent-link/lib"), { recursive: true });
	mkdirSync(path.join(root, "absent-link/elsewhere"));
	symlinkSync(
		path.join(root, "absent-link/elsewhere/value.js"),
		path.join(root, "absent-link/lib/value.js"),
	);
	const grouped = groupAbsentProbes(probedGraph("absent-link"), settledWalk());
	const unchanged = () =>
		grouped.inputs.every(moduleResolutionInputUnchanged) &&
		grouped.absent.every(absentProbesUnchanged);
	expect(unchanged()).toBe(true);
	write("absent-link/elsewhere/value.js", "export const value = 2;\n");
	expect(unchanged()).toBe(false);
});

test("regrouping with the previous groups gives the groups a fresh grouping gives", () => {
	const inputs = probedGraph("absent-carried");
	const walk = settledWalk();
	const previous = groupAbsentProbes(inputs, walk);
	expect(previous.absent).not.toEqual([]);
	expect(groupAbsentProbes(inputs, walk, previous.absent)).toEqual(previous);
});

test("regrouping checks the entries of a directory changed since the previous grouping", () => {
	const previous = groupAbsentProbes(probedGraph("absent-regrouped"), settledWalk());
	mkdirSync(path.join(root, "absent-regrouped/elsewhere"));
	symlinkSync(
		path.join(root, "absent-regrouped/elsewhere/value.js"),
		path.join(root, "absent-regrouped/lib/value.js"),
	);
	const regrouped = groupAbsentProbes(
		probedGraph("absent-regrouped"),
		settledWalk(),
		previous.absent,
	);
	const unchanged = () =>
		regrouped.inputs.every(moduleResolutionInputUnchanged) &&
		regrouped.absent.every(absentProbesUnchanged);
	expect(unchanged()).toBe(true);
	write("absent-regrouped/elsewhere/value.js", "export const value = 2;\n");
	expect(unchanged()).toBe(false);
});

test("keeps the probes of a directory changed after the walk started as single observations", () => {
	const grouped = groupAbsentProbes(probedGraph("absent-recent"), Date.now());
	expect(grouped.absent.map(([directory]) => directory)).not.toContain(
		path.join(root, "absent-recent/lib"),
	);
});
