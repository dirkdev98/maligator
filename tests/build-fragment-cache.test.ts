import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { compileBuildFrontend } from "../src/build-frontend-cache.ts";
import type { CompileBuildFrontendOptions } from "../src/build-frontend-cache.ts";
import { LINKED_IMAGE_DIRECTORY } from "../src/cache-management.ts";
import { stripCompactTypes } from "../src/compiler/frontend/compact-type-strip.ts";
import { deserializeRuntimeImage } from "../src/compiler/target/program-image-codec.ts";
import { FrontendCompilationSession } from "../src/frontend-cache.ts";

const roots: Array<string> = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(files: Record<string, string>) {
	const root = mkdtempSync(path.join(tmpdir(), "mal-application-images-"));
	roots.push(root);
	const write = (name: string, source: string) => {
		const file = path.join(root, name);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, source);
		return file;
	};
	write("package.json", `{"type":"module"}\n`);
	write("node_modules/answer/package.json", `{"type":"module","exports":"./index.js"}\n`);
	write("node_modules/answer/index.js", "export const answer = 42;\n");
	for (const [name, source] of Object.entries(files)) write(name, source);
	return {
		write,
		pruneDependencyReferences: () =>
			rmSync(
				path.join(
					root,
					"cache",
					LINKED_IMAGE_DIRECTORY,
					"dependency-fragments",
					"artifacts",
				),
				{
					recursive: true,
					force: true,
				},
			),
		compile: (
			overrides: Partial<
				Pick<
					CompileBuildFrontendOptions,
					"session" | "config" | "stripTypes" | "stripperIdentity" | "entrypoint"
				>
			> = {},
		) =>
			compileBuildFrontend({
				entrypoint: path.join(root, "entry.mjs"),
				config: resolveBuildConfig({}),
				stripTypes: stripCompactTypes,
				stripperIdentity: "application-images-test",
				cacheDirectory: path.join(root, "cache"),
				optimization: "development",
				relocatable: true,
				interpreted: true,
				...overrides,
			}),
	};
}

const layered = {
	"entry.mjs": `import { answer } from "answer";\nimport { label } from "./label.mjs";\nconsole.log(label(answer));\n`,
	"label.mjs": `import { prefix } from "./prefix.mjs";\nexport const label = (value) => prefix + value;\n`,
	"prefix.mjs": `export const prefix = "answer ";\n`,
};

describe("interpreted application images", () => {
	it("reuses every other image when a leaf edit keeps the same exported names", () => {
		const { write, compile } = project(layered);
		const original = compile();
		expect(original.runtimeArtifacts.length).toBeGreaterThan(1);

		write("prefix.mjs", `export const prefix = "the answer ";\n`);
		const edited = compile();

		expect(edited.fragmentArtifacts).toEqual({
			hits: original.runtimeArtifacts.length - 1,
			misses: 1,
		});
		expect(edited.wires).not.toEqual(original.wires);
	});

	it.each([
		["prefix.mjs", 'export const prefix = "the answer ";'],
		["suffix.mjs", 'export const suffix = ".";'],
		["shout.mjs", "export const shout = (text) => text.toUpperCase() + '!';"],
	])(
		"reuses the importer when %s changes alongside a package with a computed require",
		(leaf, source) => {
			const { write, compile } = project({
				...layered,
				"entry.mjs": `
					import { answer } from "answer";
					import { label } from "./label.mjs";
					import { shout } from "./shout.mjs";
					import { suffix } from "./suffix.mjs";
					console.log(shout(label(answer)) + suffix);
				`,
				"shout.mjs": "export const shout = (text) => text.toUpperCase();",
				"suffix.mjs": 'export const suffix = "!";',
				"node_modules/answer/package.json": '{"exports":"./index.cjs"}',
				"node_modules/answer/index.cjs": `
					exports.load = (name) => require(name);
					exports.answer = typeof process.getBuiltinModule("node:test").test === "function" ? 42 : 0;
				`,
			});
			const original = compile();

			write(leaf, source);
			const edited = compile();

			expect(edited.fragmentArtifacts?.misses).toBe(1);
			expect(edited.runtimeArtifacts.at(-1)!.digest).toBe(
				original.runtimeArtifacts.at(-1)!.digest,
			);
		},
	);

	it("reuses resolved dependency images across sessions on a project-only edit", () => {
		const { write, compile, pruneDependencyReferences } = project(layered);
		compile();
		pruneDependencyReferences();

		write("prefix.mjs", `export const prefix = "the answer ";\n`);

		expect(compile().fragmentArtifacts?.misses).toBe(1);
	});

	it("republishes a missing dependency artifact before loading the image set", () => {
		const { compile } = project(layered);
		const original = compile();
		const wires = original.wires;
		rmSync(original.runtimeArtifacts[0]!.path);

		const rebuilt = compile();

		expect(rebuilt.fragmentArtifacts?.misses).toBe(1);
		expect(rebuilt.wires).toEqual(wires);
	});

	it("refreshes the dependency images after a path in node_modules is invalidated", () => {
		const { write, compile, pruneDependencyReferences } = project(layered);
		const session = new FrontendCompilationSession();
		compile({ session });
		pruneDependencyReferences();

		session.invalidate(write("node_modules/answer/README.txt", "Package update\n"));
		session.invalidate(write("prefix.mjs", `export const prefix = "the answer ";\n`));

		expect(compile({ session }).fragmentArtifacts?.misses).toBeGreaterThan(1);
	});

	it("refreshes the dependency images when a lockfile changes between sessions", () => {
		const { write, compile, pruneDependencyReferences } = project(layered);
		write("package-lock.json", `{"lockfileVersion":3}\n`);
		compile();
		pruneDependencyReferences();

		write("package-lock.json", `{"lockfileVersion":3,"packages":{}}\n`);
		write("prefix.mjs", `export const prefix = "the answer ";\n`);

		expect(compile().fragmentArtifacts?.misses).toBeGreaterThan(1);
	});

	it("recompiles a dependency whose package export redirects to an already loaded module", () => {
		const packageExports = (target: string) =>
			JSON.stringify({
				type: "module",
				exports: { ".": "./index.js", "./choice": target },
			});
		const { write, compile } = project({
			...layered,
			"node_modules/answer/package.json": packageExports("./first.js"),
			"node_modules/answer/index.js": `
				import "./first.js";
				import "./second.js";
				export { answer } from "answer/choice";
			`,
			"node_modules/answer/first.js": "export const answer = 41;\n",
			"node_modules/answer/second.js": "export const answer = 42;\n",
		});
		const first = compile();

		write("node_modules/answer/package.json", packageExports("./second.js"));
		const second = compile();

		expect(second.fragmentArtifacts?.misses).toBe(1);
		expect(second.runtimeArtifacts.map(({ digest }) => digest)).not.toEqual(
			first.runtimeArtifacts.map(({ digest }) => digest),
		);
	});

	it("refreshes the dependency images after the build configuration changes", () => {
		const { write, compile, pruneDependencyReferences } = project(layered);
		const session = new FrontendCompilationSession();
		compile({ session });
		pruneDependencyReferences();

		session.invalidate(write("prefix.mjs", `export const prefix = "the answer ";\n`));

		const rebuilt = compile({
			session,
			config: resolveBuildConfig({ outputName: "different" }),
		});
		expect(rebuilt.fragmentArtifacts?.misses).toBeGreaterThan(1);
	});

	it("refreshes the dependency images after the frontend toolchain identity changes", () => {
		const { compile } = project(layered);
		const session = new FrontendCompilationSession();
		compile({ session });

		const rebuilt = compile({ session, stripperIdentity: "next-stripper" });

		expect(rebuilt.fragmentArtifacts?.hits).toBe(0);
	});

	it("recompiles the edited module and its direct importer when its exported names change", () => {
		const { write, compile } = project(layered);
		compile();

		write("prefix.mjs", `export const prefix = "answer ";\nexport const suffix = "!";\n`);

		expect(compile().fragmentArtifacts?.misses).toBe(2);
	});

	it("keeps modules joined by import() in one application image", () => {
		const split = project(layered).compile();
		const joined = project({
			...layered,
			"label.mjs": `export const label = (value) => "answer " + value;\nexport const load = () => import("./prefix.mjs");\n`,
		}).compile();

		expect(joined.fragmentFallback).toBeUndefined();
		expect(joined.runtimeArtifacts.length).toBeLessThan(split.runtimeArtifacts.length);
		expect(joined.fragmentArtifacts?.misses).toBe(joined.runtimeArtifacts.length);
	});

	it("keeps eager CommonJS package loads in the image that initializes require.main", () => {
		const { write, compile } = project({
			"bridge.mjs": `import main from "answer";\nexport default main;\n`,
			"node_modules/answer/index.cjs": `module.exports = require.main;\n`,
			"node_modules/answer/package.json": `{"exports":"./index.cjs"}\n`,
		});
		const entrypoint = write(
			"entry.cjs",
			`console.log(require("./bridge.mjs").default === module);\n`,
		);

		expect(compile({ entrypoint }).runtimeArtifacts).toHaveLength(1);
	});

	it.each(["retained", "persisted"] as const)(
		"keeps a suspending dependency with the application after a leaf edit with %s loads",
		(cache) => {
			const { write, compile } = project({
				...layered,
				"node_modules/answer/index.js":
					"export const answer = 42; export const ready = async () => await 0;",
			});
			const options = {
				session: cache === "retained" ? new FrontendCompilationSession() : undefined,
			};
			expect(compile(options).runtimeArtifacts.length).toBeGreaterThan(1);

			const dependency = write(
				"node_modules/answer/index.js",
				"export const answer = 42; { await 0; }",
			);
			options.session?.invalidate(dependency);
			expect(compile(options).runtimeArtifacts).toHaveLength(1);

			const leaf = write("prefix.mjs", 'export const prefix = "result ";');
			options.session?.invalidate(leaf);
			expect(compile(options).runtimeArtifacts).toHaveLength(1);

			write("node_modules/answer/index.js", "export const answer = 42;");
			options.session?.invalidate(dependency);
			expect(compile(options).runtimeArtifacts.length).toBeGreaterThan(1);
		},
	);

	it.each([
		{ syntax: "for await", code: "for await (const _ of [42]) {}" },
		{ syntax: "await using", code: "await using resource = null;" },
	])("keeps dependencies that suspend in $syntax with the application", ({ code }) => {
		const { write, compile } = project({
			...layered,
			"node_modules/answer/index.js": `export const answer = 42; { ${code} }`,
		});
		expect(compile().runtimeArtifacts).toHaveLength(1);

		write("prefix.mjs", 'export const prefix = "result ";');
		expect(compile().runtimeArtifacts).toHaveLength(1);
	});

	it("keeps a suspending dependency with the application when resolution conditions change", () => {
		const { compile } = project({
			...layered,
			"node_modules/answer/index.js": "export const answer = 42; await 0;",
		});
		expect(compile().runtimeArtifacts).toHaveLength(1);

		const config = resolveBuildConfig({ modules: { conditions: ["preview"] } });
		const rebuilt = compile({ config });

		expect(rebuilt.moduleParses.hits).toBeGreaterThan(0);
		expect(rebuilt.runtimeArtifacts).toHaveLength(1);
	});

	it("keeps a dependency with the application when a different TypeScript stripper adds top-level await", () => {
		const { compile } = project({
			...layered,
			"node_modules/answer/package.json": '{"type":"module","exports":"./index.mts"}',
			"node_modules/answer/index.mts": "export const answer: number = 42; /* end */",
		});
		const session = new FrontendCompilationSession();
		expect(
			compile({
				session,
				stripTypes: (source, file) => stripCompactTypes(source, file),
				stripperIdentity: "plain",
			}).runtimeArtifacts.length,
		).toBeGreaterThan(1);

		expect(
			compile({
				session,
				stripTypes: (source, file) =>
					stripCompactTypes(source, file).replace("/* end */", "await 0;"),
				stripperIdentity: "suspending",
			}).runtimeArtifacts,
		).toHaveLength(1);
	});

	it("reuses the dependency images of a CommonJS application on an entry edit", () => {
		const { write, compile } = project({
			"node_modules/answer/index.cjs": `module.exports = require.main;\n`,
			"node_modules/answer/package.json": `{"exports":"./index.cjs"}\n`,
		});
		const entrypoint = write("entry.cjs", `console.log(require("answer") === module);\n`);
		compile({ entrypoint });

		write("entry.cjs", `console.log(require("answer") !== module);\n`);

		expect(compile({ entrypoint }).fragmentArtifacts?.misses).toBe(1);
	});

	it("keeps modules before the first top-level await separate from the suspending suffix", () => {
		const suspending = project({
			"entry.mjs": `
				import { before } from "./before.mjs";
				import { suspends } from "./suspends.mjs";
				import { after } from "./after.mjs";
				console.log(before, suspends, after);
			`,
			"before.mjs": `export let before = "before";\n`,
			"suspends.mjs": `await null;\nexport let suspends = "suspends";\n`,
			"after.mjs": `export let after = "after";\n`,
		}).compile();

		const imports = deserializeRuntimeImage(suspending.wire).moduleLinks?.imports;
		expect(imports?.map(({ name }) => name)).toEqual(["before"]);
	});

	it("groups the modules of a large application into fewer images that an edit recompiles one at a time", () => {
		const modules = 160;
		const chain = (index: number, revision: number) =>
			index === 0
				? `export const value0 = ${revision};\n`
				: `import { value${index - 1} } from "./m${index - 1}.mjs";\nexport const value${index} = value${index - 1} + 1;\n`;
		const { write, compile } = project({
			...Object.fromEntries(
				Array.from({ length: modules }, (_, index) => [`m${index}.mjs`, chain(index, 0)]),
			),
			"entry.mjs": `import { value${modules - 1} } from "./m${modules - 1}.mjs";\nconsole.log(value${modules - 1});\n`,
		});
		const cold = compile();
		expect(cold.runtimeArtifacts.length).toBeLessThan(modules / 2);

		write("m0.mjs", chain(0, 1));

		expect(compile().fragmentArtifacts?.misses).toBe(1);
	});
});
