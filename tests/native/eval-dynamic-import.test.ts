import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	buildsEvalFixtures,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { preparedNativeEvalConfig } from "../helpers/native-eval-config.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

/**
 * Node caches eval code by its text and keeps the first caller's module, so the
 * texts that resolve a relative specifier end in distinct comments.
 */
const FILES = {
	"main.mjs": `import * as path from "node:path";
import * as querystring from "node:querystring";
import test from "node:test";
import vm from "node:vm";
import "./dependency.mjs";
import { helper } from "./nested/helper.mjs";

const id = async (namespace) => (await namespace).id;
const failure = async (run) => {
	try { return typeof await run(); } catch (error) { return error.name + " " + error.code; }
};
const cases = {
	"imports a linked builtin as the namespace of its static import": async () =>
		(await eval('import("node:path")')) === path,
	"imports a linked builtin by its prefixed and bare names from a Function": async () => {
		const load = Function("specifier", "return import(specifier)");
		const [prefixed, bare] = await Promise.all([load("node:querystring"), load("querystring")]);
		return [prefixed === bare, bare === querystring];
	},
	"shares a linked builtin that eval loads first with a later static import": async () => {
		const namespace = await eval('import("node:path/win32")');
		const { win32 } = await import("./static.mjs");
		return [namespace === win32, namespace !== path];
	},
	"reaches a linked source builtin from import() and getBuiltinModule": async () => [
		(await eval('import("node:test")')).default === test,
		eval("process.getBuiltinModule('node:test')") === test,
	],
	"gets a linked builtin from getBuiltinModule": () =>
		eval("process.getBuiltinModule('node:path')") === path.default,
	"gets undefined from getBuiltinModule for an unknown name": () =>
		Function("name", "return process.getBuiltinModule(name)")("node:nope") === undefined,
	"rejects import() of a builtin the program does not link": async () => [
		await failure(() => eval('import("node:zlib")')),
		await failure(() => eval('import("node:http2")')),
	],
	"gets undefined from getBuiltinModule for a builtin the program does not link": () => [
		typeof eval("process.getBuiltinModule('node:zlib')"),
		typeof eval("process.getBuiltinModule('node:http2')"),
	],
	"resolves against the module that called eval": async () => [
		await id(eval("import('./dependency.mjs') // direct")),
		await id((0, eval)("import('./dependency.mjs') // indirect")),
		await id(eval("(0, eval)('import(\\"./dependency.mjs\\") // nested')")),
		await id(["import('./dependency.mjs') // callback"].map(eval)[0]),
	],
	"resolves against the module that called a Function constructor": async () => [
		await id(Function("return import('./dependency.mjs') // Function")()),
		await id((async () => {}).constructor("return import('./dependency.mjs') // async")()),
	],
	"resolves against a helper module in another directory": async () => [
		await id(helper.direct("import('./dependency.mjs') // helper direct")),
		await id(helper.indirect("import('./dependency.mjs') // helper indirect")),
		await id(helper.compile("return import('./dependency.mjs') // helper Function")()),
		await id(helper.indirect("() => import('./dependency.mjs') // helper closure")()),
	],
	"keeps the calling module when a microtask runs eval": async () => [
		await id(Promise.resolve("import('./dependency.mjs') // microtask").then((text) => eval(text))),
		await id(Promise.resolve("return import('./dependency.mjs') // microtask").then((text) => Function(text)())),
	],
	"rejects missing modules": async () => [
		await failure(() => eval("import('maligator-eval-missing-fixture')")),
		await failure(() => eval("import('./missing.mjs')")),
	],
	"throws the early error of code that also imports": () =>
		Function(\`{ let x; try { eval("var x; import('node:path')"); } catch (error) { return error.name; } }\`)(),
	"rejects an incompatible builtin import attribute": () =>
		failure(() => eval('import("node:path", { with: { type: "json" } })')),
	"gives runInThisContext a loader only on request": async () => {
		const load = (options) => vm.runInThisContext("import('path')", options);
		const importModuleDynamically = vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER;
		return [await failure(() => load()), await load({ importModuleDynamically }) === path];
	},
};
for (const [name, run] of Object.entries(cases)) console.log(name + "\\t" + JSON.stringify(await run()));
`,
	"static.mjs": `export * as win32 from "node:path/win32";\n`,
	"dependency.mjs": `export const id = "main dependency";\n`,
	"nested/dependency.mjs": `export const id = "nested dependency";\n`,
	"nested/helper.mjs": `import "./dependency.mjs";
export const helper = {
	direct: (text) => eval(text),
	indirect: (text) => (0, eval)(text),
	compile: (text) => Function(text),
};
`,
	"shadow.mjs": `const load = new ShadowRealm().evaluate(\`(settle) => {
	import("node:path").then(() => settle("loaded"), (error) => settle(error.name + " " + error.code));
}\`);
console.log(await new Promise(load));
`,
};

/**
 * Node loads every builtin on request. A program reaches only the host modules it
 * links, so runtime code that names another one, here a native and a source builtin,
 * gets the missing-module result instead of Node's.
 */
const UNLINKED_BUILTIN_LINES: Record<string, string> = {
	"rejects import() of a builtin the program does not link": JSON.stringify([
		"Error ERR_MODULE_NOT_FOUND",
		"Error ERR_MODULE_NOT_FOUND",
	]),
	"gets undefined from getBuiltinModule for a builtin the program does not link":
		JSON.stringify(["undefined", "undefined"]),
};

const nodeCaseNames = [...FILES["main.mjs"].matchAll(/^\t"(.*)": (?:async )?\(\) =>/gm)]
	.map((match) => match[1]!)
	.filter((name) => !(name in UNLINKED_BUILTIN_LINES));

const caseLine = (output: string, name: string) =>
	output.split("\n").find((line) => line.startsWith(`${name}\t`));

describe.skipIf(!buildsEvalFixtures())(
	"dynamic imports from runtime-compiled code",
	() => {
		let root: string;
		const outputs: Array<string> = [];
		let expected: string;
		const build = (file: string) =>
			buildBackendPairFromOneProgramImage({
				fixture: path.join(root, file),
				name: `eval-dynamic-import-${path.parse(file).name}`,
				outDir: path.join(root, "out"),
				config: preparedNativeEvalConfig(),
			});

		afterAll(() => rmSync(root, { recursive: true, force: true }));
		beforeAll(() => {
			root = mkdtempSync(path.join(tmpdir(), "mal-eval-dynamic-import-"));
			for (const [file, text] of Object.entries(FILES)) {
				mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
				writeFileSync(path.join(root, file), text);
			}
			expected = nodeReferenceOutput(["--no-warnings", path.join(root, "main.mjs")]);
			const { compiled, interpreted } = build("main.mjs");
			for (const binary of [compiled, interpreted])
				outputs.push(runToStdout(binary), runToStdout(binary, { env: STRESS_ENV }));
		}, 600_000);

		it.each(nodeCaseNames)("%s", (name) => {
			const line = caseLine(expected, name);
			expect(line).toBeDefined();
			for (const output of outputs) expect(caseLine(output, name)).toBe(line);
		});

		it.each(Object.entries(UNLINKED_BUILTIN_LINES))("%s", (name, result) => {
			for (const output of outputs)
				expect(caseLine(output, name)).toBe(`${name}\t${result}`);
		});

		it("rejects an import from a ShadowRealm, which has no module loader", () => {
			const { compiled, interpreted } = build("shadow.mjs");
			for (const binary of [compiled, interpreted])
				expect(runToStdout(binary)).toBe(
					"TypeError ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING\n",
				);
		}, 120_000);
	},
);
