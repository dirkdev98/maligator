import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	buildsEvalFixtures,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { defaultProductEvalConfig } from "../helpers/native-eval-config.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const manifest = (fields: object) => JSON.stringify(fields);

/** A package whose class and state show which instance of it a module got. */
const shapes = (version: string) => ({
	"package.json": manifest({
		name: "shapes",
		version,
		exports: { ".": "./index.mjs", "./state": "./state.cjs" },
	}),
	"index.mjs": `export { default as state } from "./state.cjs";
export class Shape { version = ${JSON.stringify(version)}; }
`,
	"state.cjs": "exports.count = 0;\n",
});

/** A package that leaves the choice of its `shapes` to whoever installs it. */
const panel = {
	"package.json": manifest({
		name: "panel",
		version: "1.0.0",
		exports: "./index.mjs",
		peerDependencies: { shapes: "*" },
	}),
	"index.mjs": `import { Shape } from "shapes";
export class Panel { shape = new Shape(); }
`,
};

/** What the program is built from, and what is installed as `orbit` where it runs. */
const PROGRAM = {
	"orbit/package.json": manifest({ name: "orbit", version: "2.0.0", type: "module" }),
	"orbit/lib/api.js": `export const registry = [];
export const register = (name) => registry.push(name);
`,
	"orbit/cli.mjs": `import { rmSync, writeFileSync } from "node:fs";
import { createRequire, Module } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { registry } from "./lib/api.js";
import { Panel } from "panel";
import { Shape, state } from "shapes";

globalThis.log = [];
const project = process.cwd();
const at = (file) => path.join(project, file);
const load = (file, options) => import(pathToFileURL(at(file)).href, options);
const require = createRequire(at("index.js"));
const relative = (value) => String(value)
	.replaceAll(pathToFileURL(project).href, "<project>").replaceAll(project, "<project>");
const diagnosticPaths = ${/<project>\/[^\s'"|]+/g};
const messageOf = (lines) => lines.join("|");
const pathsOf = (lines) => [...new Set(messageOf(lines).match(diagnosticPaths) ?? [])].sort();
const failure = async (run, details = pathsOf) => {
	try {
		return ["returned", await run()];
	} catch (error) {
		const lines = relative(error.message).split("\\n").filter((line) => !line.includes("orbit"));
		return [error.name, error.code, details(lines)];
	}
};
const reply = (file, options) => new Promise((resolve, reject) => {
	const worker = new Worker(file, options);
	worker.once("message", resolve);
	worker.once("error", reject);
});
let compiled = 0;
/** Compiles more code than the plan cache holds, none of it twice, and collects what that leaves. */
const churn = () => {
	for (const end = compiled + 80; compiled < end; compiled++)
		module_._compile("exports.at = () => " + compiled + ";", at("churn/" + compiled + ".js"));
	(globalThis.__mal_collect_garbage ?? globalThis.gc)();
};
const module_ = new Module(at("churn/index.js"), null);

const cases = {
	"a config imports a sibling, JSON, TypeScript and a linked Node module": async () =>
		(await load("orbit.config.mjs")).default,
	"a TypeScript config": async () => (await load("orbit.config.ts")).default,
	"CommonJS by import and require": async () => {
		const namespace = await load("common/index.cjs");
		return [Object.keys(namespace), namespace.default === require("./common/index.cjs"),
			namespace.sum(2, 3), namespace.default.data, namespace.default.typed, namespace.default.self];
	},
	"require of an ES module": () => {
		const namespace = require("./orbit.config.mjs");
		return [namespace.default.sibling, Object.prototype.toString.call(namespace)];
	},
	"module objects": () => {
		const { info } = require("./common/index.cjs");
		return info();
	},
	"JSON with and without its attribute": async () => [
		(await load("data.json", { with: { type: "json" } })).default,
		require("./data"),
		await failure(() => load("data.json")),
		await failure(() => load("sibling.mjs", { with: { type: "json" } })),
	],
	"a plugin that shares the packages of the program": async () => {
		const plugin = (await load("node_modules/orbit-plugin/index.mjs")).default;
		plugin.register();
		const before = state.count++;
		return [plugin.Shape === Shape, new plugin.Shape() instanceof Shape, plugin.count() - before,
			plugin.required() === state, registry];
	},
	"a plugin with another version of a package": async () => {
		const plugin = (await load("node_modules/orbit-old-plugin/index.mjs")).default;
		return [plugin.Shape === Shape, new plugin.Shape().version, plugin.state === state,
			plugin.required() === plugin.state];
	},
	"two installations of one version": async () => {
		const [one, two] = await Promise.all(["one", "two"].map(async (parent) =>
			(await load("copies/" + parent + "/index.mjs"))));
		one.state.count = 5;
		return [one.Badge === two.Badge, new one.Badge() instanceof two.Badge, two.state.count];
	},
	"an own installation of the version the program holds": async () => {
		const plugin = (await load("copies/three/index.mjs"));
		return [plugin.Shape === Shape, new plugin.Shape().version, plugin.state === state];
	},
	"two links to one file": async () => {
		const [one, two] = await Promise.all([load("links/one/index.mjs"), load("links/two/index.mjs")]);
		return [one === two, require("./links/one/state.cjs") === require("./links/two/state.cjs"),
			relative(one.url), one.name];
	},
	"a plugin with its own copy of a peer": async () => {
		const plugin = await load("node_modules/orbit-own-peer-plugin/index.mjs");
		const own = new plugin.Panel().shape;
		return [plugin.Panel === Panel, own instanceof plugin.Shape, own instanceof Shape, own.version,
			new Panel().shape.version];
	},
	"a peer is the one beside the plugin": async () =>
		(await load("node_modules/orbit-peer-plugin/index.mjs")).peer,
	"query strings and fragments": async () => {
		const files = ["sibling.mjs", "sibling.mjs?1", "sibling.mjs?1", "sibling.mjs?2", "sibling.mjs#1"];
		const loaded = await Promise.all(files.map((file) => import(pathToFileURL(project) + "/" + file)));
		return [loaded.map((namespace) => loaded.indexOf(namespace)), loaded.map(({ url }) => relative(url))];
	},
	"reload after a require.cache delete": () => {
		const file = require.resolve("./reload.cjs");
		const first = require(file);
		const next = first.next;
		churn();
		const same = require(file) === first;
		delete require.cache[file];
		churn();
		const second = require(file);
		return [same, second === first, next(), next(), second.next(), first.next()];
	},
	"a saved export after its plan left the cache": async () => {
		const { lazy } = await load("saved.mjs");
		const { later } = require("./saved.cjs");
		churn();
		const values = [lazy(3)(4), later(5)()];
		churn();
		const after = [lazy(1)(2), later(6)()];
		// Compiling it again shows in the cache's counters whether it still held the plan.
		delete require.cache[require.resolve("./saved.cjs")];
		require("./saved.cjs");
		return [...values, ...after];
	},
	"a replaced require.cache entry": () => {
		const file = require.resolve("./common/data.json");
		const old = require.cache[file];
		require.cache[file] = { exports: "replaced" };
		const result = require(file);
		require.cache[file] = old;
		return [result, require(file) === old?.exports];
	},
	"two imports of one file at once": async () => {
		const [one, two] = await Promise.all([load("race/slow.mjs"), load("race/slow.mjs")]);
		return [one === two, one.runs()];
	},
	"a cycle with top-level await": async () => {
		const [one, two] = await Promise.all([load("race/a.mjs"), load("race/a.mjs")]);
		const { seen } = await load("race/b.mjs");
		return [one === two, one.seen(), seen(), log.splice(0)];
	},
	"both ends of a cycle with top-level await at once": async () => {
		const loaded = await Promise.all([load("race/left.mjs"), load("race/right.mjs")]);
		return loaded.map(({ seen, runs }) => [seen(), runs()]);
	},
	"a CommonJS cycle": () => [require("./cycle/a.cjs"), log.splice(0)],
	"an ES module that requires itself through CommonJS": () => failure(() => load("cycle/self.mjs")),
	"top-level await cannot be required": async () => {
		const [name, code] = await failure(() => require("./race/slow-required.mjs"));
		return [name, code];
	},
	"JSON with a query or a fragment is read again": async () => {
		const json = { with: { type: "json" } };
		const versions = [];
		const read = (suffix) => import(pathToFileURL(at("changing.json")).href + suffix, json);
		for (const [version, suffix] of ["", "?t=2", "?t=2", "#t"].entries()) {
			writeFileSync(at("changing.json"), JSON.stringify({ version }));
			versions.push((await read(suffix)).default);
		}
		writeFileSync(at("changing.json"), "{");
		const { name, message } = await read("?bad").catch((error) => error);
		return [versions, versions[1] === versions[2], require("./changing.json") === versions[0],
			name, relative(message).split(":")[0]];
	},
	"a request keeps the file it found": () => {
		for (const file of ["kept", "kept.js"]) rmSync(at(file), { force: true });
		writeFileSync(at("kept.js"), "module.exports = { from: 'kept.js' };");
		const first = require("./kept");
		writeFileSync(at("kept"), "module.exports = { from: 'kept' };");
		const second = require("./kept");
		delete require.cache[at("kept.js")];
		const third = require("./kept");
		return [first === second, first === third, third];
	},
	"an imports entry that names a built-in": async () => {
		const { names, resolved } = await load("builtin-imports.mjs");
		return [names, resolved, (await load("builtin-imports.cjs")).default.imported()];
	},
	"stack frames": async () => {
		const frame = (stack) => /[^ (]+:\\d+:\\d+/.exec(stack.split("\\n")[1])[0]
			.replace(project, "<project>");
		return [frame(require("./frames.cjs").stack), frame((await load("frames.mjs")).stack)];
	},
	"a directory of a package": () => failure(() => load("imports-directory.mjs"),
		([first]) => pathsOf([first])),
	"modules in data URLs": async () => {
		const json = { with: { type: "json" } };
		const script = (text) => "data:text/javascript," + encodeURIComponent(text);
		const { default: value, meta } = await import(script(
			"import { basename } from 'node:path'; import more from 'data:text/javascript;base64,ZXhwb3J0IGRlZmF1bHQgIsOpIjs=';"
			+ "export default [basename('/a/b'), more]; export const meta = [Object.keys(import.meta).sort(), import.meta.resolve('node:fs')];"));
		const state = script("export default {}");
		return [value, meta, (await import(state)).default === (await import(state)).default,
			(await import('data:application/json,{"a":[1]}', json)).default,
			(await import("data:application/json;base64,eyJiIjoyfQ==", json)).default,
			...await Promise.all([
				failure(() => import('data:application/json,{"a":1}')),
				failure(() => import(script("export default 1"), json)),
				failure(() => import("data:text/plain,x")),
				failure(() => import("data:text/javascript")),
				failure(() => import(script("import './sibling.mjs'"))),
				failure(() => import(script("throw new RangeError('from data')")), messageOf),
				failure(() => import("data:application/json,{", json)),
			])];
	},
	"code compiled as a module": () => {
		const created = new Module(at("made/index.js"), null);
		created.filename = at("made/index.js");
		created.paths = Module._nodeModulePaths(at("made"));
		const result = created._compile(
			"exports.data = require('../data.json'); exports.at = [__filename, __dirname, require.resolve('../sibling.mjs')]; return this === exports;",
			created.filename);
		return [result, created.exports.data, created.exports.at.map(relative), created.children.length];
	},
	"resolution": async () => [
		relative(require.resolve("./common")),
		relative(require.resolve("tools")),
		relative(require.resolve("tools/deep/file")),
		relative(require.resolve("tools", { paths: [at("copies/one")] })),
		require.resolve("path"),
		require.resolve.paths("tools").slice(0, 2).map(relative),
		(await load("resolve.mjs")).urls.map(relative),
	],
	"eval in a loaded module": async () => (await load("evaluated.mjs")).results,
	"a worker from an ES module": () => reply(at("worker.mjs"), { workerData: { count: 2 } }),
	"a worker from a CommonJS file": () => reply(pathToFileURL(at("worker.cjs"))),
	"a worker's URL has no query or fragment": () => reply(new URL("meta-worker.mjs?a=1#b", pathToFileURL(project + "/"))),
	"a worker from TypeScript": () => reply(at("worker.ts")),
	"a worker started by a loaded module": async () => (await load("starts-worker.mjs")).answer,
	"a missing worker file": () => failure(() => reply(at("absent-worker.mjs"))),
	"a missing file": async () => [
		await failure(() => load("absent.mjs")),
		await failure(() => require("./absent")),
		await failure(() => load("needs-absent.mjs")),
	],
	"a missing package": async () => [
		await failure(() => load("needs-package.mjs")),
		await failure(() => require("./needs-package.cjs")),
		await failure(() => import("./never-there.mjs").catch((error) => { throw { ...error, name: error.name, message: "", code: error.code }; })),
	],
	"files that do not load": async () => [
		(await failure(() => load("broken.mjs")))[0],
		(await failure(() => require("./broken.cjs")))[0],
		(await failure(() => load("bad-link.mjs")))[0],
		await failure(() => load("throws.mjs"), messageOf),
		await failure(() => load("throws.mjs"), messageOf),
		await failure(() => require("./throws.cjs"), messageOf),
		require.cache[at("throws.cjs")] === undefined,
		(await failure(() => load("common")))[1],
	],
	"a required imports entry that names a built-in": () => require("./builtin-requires.cjs"),
	"a package that only the program has": async () => {
		const loaded = await import(pathToFileURL(path.join(project, "../alone/index.mjs")).href);
		return [loaded.Shape === Shape, loaded.state === state];
	},
	"a Node module the program does not link": async () => [
		await failure(() => load("needs-zlib.mjs"), messageOf),
		await failure(() => require("./needs-zlib.cjs"), messageOf),
	],
	"package subpaths that exports hides": () => failure(() => require("tools/hidden.js")),
	"import.meta of a loaded module": async () => {
		const { meta } = await load("meta.mjs");
		return [relative(meta.url), relative(meta.filename), relative(meta.dirname), meta.main];
	},
	"live bindings and star exports": async () => {
		const namespace = await load("live/index.mjs");
		const before = namespace.value;
		namespace.raise();
		return [before, namespace.value, Object.keys(namespace), namespace.nested.value];
	},
};
const chosen = process.env.DISK_MODULES_CASES?.split("|") ?? Object.keys(cases);
for (const [name, run] of Object.entries(cases)) {
	if (!chosen.includes(name)) continue;
	let result;
	try {
		result = JSON.stringify(await run());
	} catch (error) {
		result = "threw " + relative(error?.stack ?? error);
	}
	console.log(name + "\\t" + relative(result));
}
`,
};

/** What a project holds when the program runs in it, none of which the build saw. */
const PROJECT = {
	"package.json": manifest({
		name: "sample",
		version: "1.0.0",
		imports: { "#fs": { node: "fs", default: "./absent.js" }, "#node/*": "*" },
	}),
	"data.json": manifest({ answer: 42 }),
	"sibling.mjs": `export const url = import.meta.url;
export default "sibling";
`,
	"orbit.config.mjs": `import path from "node:path";
import data from "./data.json" with { type: "json" };
import sibling from "./sibling.mjs";
import { typed } from "./typed.ts";
import { join } from "path";
export default { sibling, data, typed: typed(20), base: path.basename(import.meta.url), same: join === path.join };
`,
	"orbit.config.ts": `import type { Missing } from "./absent.ts";
import { typed } from "./typed.ts";
interface Config { readonly level: number }
const config: Config = { level: typed<number>(2) };
export default config satisfies Config;
`,
	"typed.ts": `export function typed<Value>(value: Value): Value { return value; }
`,
	"common/index.cjs": `const { join } = require("node:path");
exports.sum = (left, right) => left + right;
exports.data = require("./data");
exports.typed = require("./typed.cts").level;
exports.self = join("a", "b");
exports.info = () => [module.id === __filename, module.loaded, module.children.length, module.parent === undefined,
	require.main === module, module.paths[0].slice(-19),
	["id", "path", "exports", "filename", "loaded", "children", "paths"].every((key) => Object.hasOwn(module, key)), arguments.length];
`,
	"common/index.js": "module.exports = 'index';\n",
	"common/data.json": manifest([1, 2]),
	"common/typed.cts": "const level: number = 7;\nmodule.exports = { level };\n",
	"reload.cjs": `let count = 0;
exports.next = () => ++count;
`,
	"saved.mjs":
		"export const lazy = (left) => (right) => { class Sum { value = left + right; } return new Sum().value; };\n",
	"saved.cjs":
		"exports.later = (value) => function later() { return [value, typeof module, __filename.length > 0]; };\n",
	"race/slow.mjs": `let count = 0;
await new Promise((resolve) => setTimeout(resolve, 5));
count++;
export const runs = () => count;
`,
	"race/slow-required.mjs": "await 0;\nexport default 1;\n",
	"race/a.mjs": `import { b } from "./b.mjs";
log.push("a starts");
await new Promise((resolve) => setTimeout(resolve, 2));
export const a = "a";
log.push("a ends");
export const seen = () => b;
`,
	"race/b.mjs": `import { a } from "./a.mjs";
import "./c.mjs";
log.push("b starts");
await null;
export const b = "b";
log.push("b ends");
export const seen = () => a;
`,
	"race/c.mjs": `import "./a.mjs";
await null;
log.push("c");
`,
	"race/left.mjs": `import { right } from "./right.mjs";
let count = 0;
export const left = "left";
await null;
count++;
export const seen = () => right;
export const runs = () => count;
`,
	"race/right.mjs": `import { left } from "./left.mjs";
let count = 0;
export const right = "right";
await null;
count++;
export const seen = () => left;
export const runs = () => count;
`,
	"cycle/a.cjs": `exports.early = true;
log.push(["b sees", { ...require("./b.cjs") }]);
exports.late = true;
`,
	"cycle/b.cjs": `log.push(["a so far", { ...require("./a.cjs") }]);
exports.name = "b";
`,
	"cycle/self.mjs": `import { createRequire } from "node:module";
createRequire(import.meta.url)("./self.mjs");
`,
	"resolve.mjs": `export const urls = [import.meta.resolve("./sibling.mjs?q"), import.meta.resolve("tools"),
	import.meta.resolve("node:path"), import.meta.resolve("./never.mjs")];
`,
	"evaluated.mjs": `const local = 3;
export const results = [eval("local + 1"), (await eval("import('./sibling.mjs')")).default,
	(await new Function("return import('./sibling.mjs')")()).default];
`,
	"builtin-imports.mjs": `import fs, { existsSync } from "#fs";
import * as path from "#node/path";
import * as original from "node:fs";
const dynamic = await import("#fs");
export const names = [fs === original.default, existsSync === original.existsSync, dynamic === original, path.basename("/a/b")];
export const resolved = import.meta.resolve("#fs");
`,
	"builtin-imports.cjs":
		'exports.imported = async () => (await import("#fs")).default === require("node:fs");\n',
	"builtin-requires.cjs":
		'module.exports = [require("#fs") === require("node:fs"), require("#node/path").basename("/a/b")];\n',
	"frames.cjs": "exports.stack = new Error().stack;\n",
	"frames.mjs": "export const { stack } = new Error();\n",
	"imports-directory.mjs": 'import "tools-directory/lib";\n',
	"node_modules/tools-directory/lib/index.js": "\n",
	"node_modules/tools-directory/package.json": manifest({
		name: "tools-directory",
		version: "1.0.0",
	}),
	"meta-worker.mjs": `import { parentPort } from "node:worker_threads";
const { url, filename, main } = import.meta;
parentPort.postMessage([url.slice(-16), filename.slice(-16), main]);
`,
	"worker.mjs": `import { parentPort, workerData, isMainThread } from "node:worker_threads";
import sibling from "./sibling.mjs";
const { default: data } = await import("./data.json", { with: { type: "json" } });
parentPort.postMessage([sibling, data, workerData, isMainThread, import.meta.main]);
`,
	"worker.cjs": `const { parentPort } = require("node:worker_threads");
parentPort.postMessage([require("./data.json"), require.main === module, module.id, typeof __filename]);
`,
	"worker.ts": `import { parentPort } from "node:worker_threads";
const answer: number = 6;
parentPort!.postMessage(answer);
`,
	"starts-worker.mjs": `import { Worker } from "node:worker_threads";
const worker = new Worker(new URL("./worker.cjs", import.meta.url));
export const answer = await new Promise((resolve) => worker.once("message", resolve));
`,
	"needs-absent.mjs": 'import "./absent.mjs";\n',
	"needs-package.mjs": 'import "absent-package";\n',
	"needs-zlib.mjs": 'export { gzipSync } from "node:zlib";\n',
	"needs-zlib.cjs": 'module.exports = require("zlib");\n',
	"needs-package.cjs": 'require("absent-package");\n',
	"broken.mjs": "export const = 1;\n",
	"broken.cjs": "exports.value = ;\n",
	"bad-link.mjs": 'import { absent } from "./sibling.mjs";\n',
	"throws.mjs": 'throw new RangeError("thrown while it loads");\n',
	"throws.cjs":
		'exports.partial = true;\nthrow new RangeError("thrown while it loads");\n',
	"meta.mjs": `const { url, filename, dirname, main } = import.meta;
export const meta = { url, filename, dirname, main };
`,
	"live/index.mjs": `export * from "./value.mjs";
export * as nested from "./value.mjs";
export { default as standard } from "../sibling.mjs";
`,
	"live/value.mjs": "export let value = 1;\nexport const raise = () => { value++; };\n",
	"node_modules/tools/package.json": manifest({
		name: "tools",
		version: "1.0.0",
		exports: {
			".": { import: "./esm.mjs", require: "./main.js" },
			"./deep/*": "./deep/*.js",
		},
	}),
	"node_modules/tools/main.js": "module.exports = 'tools';\n",
	"node_modules/tools/esm.mjs": "export default 'tools';\n",
	"node_modules/tools/hidden.js": "\n",
	"node_modules/tools/deep/file.js": "\n",
	"node_modules/orbit-plugin/package.json": manifest({
		name: "orbit-plugin",
		version: "1.0.0",
	}),
	"node_modules/orbit-plugin/index.mjs": `import { createRequire } from "node:module";
import { register } from "orbit/lib/api.js";
import { Shape, state } from "shapes";
export default {
	Shape,
	register: () => register("orbit-plugin"),
	count: () => state.count,
	required: () => createRequire(import.meta.url)("shapes/state"),
};
`,
	"node_modules/orbit-old-plugin/package.json": manifest({
		name: "orbit-old-plugin",
		version: "1.0.0",
	}),
	"node_modules/orbit-old-plugin/index.mjs": `import { createRequire } from "node:module";
import { Shape, state } from "shapes";
export default { Shape, state, required: () => createRequire(import.meta.url)("shapes/state") };
`,
	"node_modules/orbit-own-peer-plugin/package.json": manifest({
		name: "orbit-own-peer-plugin",
		version: "1.0.0",
		peerDependencies: { shapes: "*" },
	}),
	"node_modules/orbit-own-peer-plugin/index.mjs":
		'export { Panel } from "panel";\nexport { Shape } from "shapes";\n',
	"node_modules/orbit-peer-plugin/package.json": manifest({
		name: "orbit-peer-plugin",
		version: "1.0.0",
		peerDependencies: { tools: "*" },
	}),
	"node_modules/orbit-peer-plugin/index.mjs":
		'export { default as peer } from "tools";\n',
	"copies/one/node_modules/tools/index.js": "\n",
	"store/linked/index.mjs": `import { name } from "./name.mjs";
export const url = import.meta.url;
export { name };
`,
	"store/linked/name.mjs": 'export const name = "linked";\n',
	"store/linked/state.cjs": "\n",
};

const badges = {
	"package.json": manifest({ name: "badges", version: "3.0.0", exports: "./index.mjs" }),
	"index.mjs": "export class Badge {}\nexport const state = { count: 0 };\n",
};

function writeTree(root: string, files: Record<string, string>): void {
	for (const [name, text] of Object.entries(files)) {
		const file = path.join(root, name);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, text);
	}
}

const SAVED = "a saved export after its plan left the cache";
/** Node has every module; a program only those it links. */
const UNLINKED = "a Node module the program does not link";
const ONLY_HELD = "a package that only the program has";
/** Node 26 looks for a file under the name of the built-in and throws. */
const REQUIRED_IMPORT = "a required imports entry that names a built-in";
const NOT_AS_NODE = [UNLINKED, ONLY_HELD, REQUIRED_IMPORT];

const caseNames = [
	"a config imports a sibling, JSON, TypeScript and a linked Node module",
	"a TypeScript config",
	"CommonJS by import and require",
	"require of an ES module",
	"module objects",
	"JSON with and without its attribute",
	"a plugin that shares the packages of the program",
	"a plugin with another version of a package",
	"two installations of one version",
	"an own installation of the version the program holds",
	"two links to one file",
	"a plugin with its own copy of a peer",
	"a peer is the one beside the plugin",
	"query strings and fragments",
	"reload after a require.cache delete",
	"a saved export after its plan left the cache",
	"a replaced require.cache entry",
	"two imports of one file at once",
	"a cycle with top-level await",
	"both ends of a cycle with top-level await at once",
	"a CommonJS cycle",
	"an ES module that requires itself through CommonJS",
	"top-level await cannot be required",
	"JSON with a query or a fragment is read again",
	"a request keeps the file it found",
	"an imports entry that names a built-in",
	"stack frames",
	"a directory of a package",
	"modules in data URLs",
	"code compiled as a module",
	"resolution",
	"eval in a loaded module",
	"a worker from an ES module",
	"a worker from a CommonJS file",
	"a worker's URL has no query or fragment",
	"a worker from TypeScript",
	"a worker started by a loaded module",
	"a missing worker file",
	"a missing file",
	"a missing package",
	"files that do not load",
	"package subpaths that exports hides",
	"import.meta of a loaded module",
	"live bindings and star exports",
];

/** Those that keep modules, plans or cycles alive across collections. */
const STRESSED = [
	"a plugin that shares the packages of the program",
	"a plugin with its own copy of a peer",
	"reload after a require.cache delete",
	SAVED,
	"two imports of one file at once",
	"a cycle with top-level await",
	"both ends of a cycle with top-level await at once",
	"a worker from a CommonJS file",
	"live bindings and star exports",
];

function lineOf(output: string, name: string): string {
	const line = output.split("\n").find((candidate) => candidate.startsWith(`${name}\t`));
	if (line === undefined) throw new Error(`no result of "${name}" in:\n${output}`);
	return line;
}

function resultOf(output: string, name: string): unknown {
	const line = lineOf(output, name);
	return JSON.parse(line.slice(name.length + 1));
}

describe.skipIf(!buildsEvalFixtures())("modules a program loads from the disk", () => {
	let root: string;
	let project: string;
	let binary: string;
	let uninstalled: string;
	let expected: string;

	beforeAll(() => {
		root = realpathSync(mkdtempSync(path.join(tmpdir(), "mal-disk-modules-")));
		const build = path.join(root, "build");
		writeTree(build, PROGRAM);
		writeTree(path.join(build, "orbit/node_modules/shapes"), shapes("1.0.0"));
		writeTree(path.join(build, "orbit/node_modules/panel"), panel);
		const built = buildNativeBinary({
			fixture: path.join(build, "orbit/cli.mjs"),
			name: "disk-modules",
			outDir: path.join(root, "out"),
			config: defaultProductEvalConfig(),
		});
		project = path.join(root, "project");
		writeTree(project, PROJECT);
		writeTree(path.join(project, "node_modules"), PROGRAM);
		writeTree(path.join(project, "node_modules/shapes"), shapes("1.0.0"));
		writeTree(path.join(project, "node_modules/panel"), panel);
		for (const plugin of ["orbit-old-plugin", "orbit-own-peer-plugin"])
			writeTree(
				path.join(project, "node_modules", plugin, "node_modules/shapes"),
				shapes("0.9.0"),
			);
		writeTree(
			path.join(project, "node_modules/orbit-own-peer-plugin/node_modules/panel"),
			panel,
		);
		for (const parent of ["one", "two"]) {
			writeTree(path.join(project, "copies", parent, "node_modules/badges"), badges);
			writeTree(path.join(project, "copies", parent), {
				"index.mjs": 'export * from "badges";\n',
			});
		}
		writeTree(path.join(project, "copies/three"), {
			"index.mjs": 'export * from "shapes";\n',
		});
		writeTree(path.join(project, "copies/three/node_modules/shapes"), shapes("1.0.0"));
		mkdirSync(path.join(project, "links"));
		for (const link of ["one", "two"])
			symlinkSync("../store/linked", path.join(project, "links", link));
		binary = path.join(project, "node_modules/orbit/orbit");
		copyFileSync(built, binary);
		uninstalled = path.join(root, "uninstalled/orbit");
		mkdirSync(path.dirname(uninstalled));
		copyFileSync(built, uninstalled);
		// Where the program was built must not matter.
		rmSync(build, { recursive: true });
		expected = nodeReferenceOutput(["--expose-gc", "node_modules/orbit/cli.mjs"], {
			cwd: project,
		});
		expect(
			expected
				.trimEnd()
				.split("\n")
				.filter((line) => line.includes("\t"))
				.map((line) => line.split("\t", 1)[0])
				.sort(),
		).toEqual([...caseNames, ...NOT_AS_NODE].sort());
	}, 600_000);

	afterAll(() => rmSync(root, { recursive: true, force: true }));

	/** What the program prints for `names`; under MAL_HOST_GC it can ask for a collection. */
	function run(
		names: ReadonlyArray<string>,
		env: NodeJS.ProcessEnv = {},
		executable = binary,
	) {
		const { status, stdout, stderr } = spawnSync(executable, {
			cwd: project,
			encoding: "utf8",
			env: {
				...process.env,
				MAL_HOST_GC: "1",
				...env,
				DISK_MODULES_CASES: names.join("|"),
			},
			timeout: 120_000,
		});
		expect(status, stderr).toBe(0);
		return { stdout, stderr };
	}

	it("runs a saved export whose plan the cache dropped", () => {
		const { stdout, stderr } = run([SAVED], {
			MAL_EVAL_PLAN_CACHE: "1",
			MAL_EVAL_PLAN_CACHE_STATS: "1",
		});
		expect(lineOf(stdout, SAVED)).toBe(lineOf(expected, SAVED));
		const report = stderr
			.split("\n")
			.find((line) => line.startsWith('{"evalPlanCache":'))!;
		// Looking up the only repeated compile, saved.cjs, must miss after eviction.
		const { evalPlanCache } = JSON.parse(report) as {
			evalPlanCache: { evicted: number };
		};
		expect(evalPlanCache.evicted).toBeGreaterThan(0);
	});

	it("gives a loaded file the program's own package where the disk has none", () => {
		writeTree(path.join(root, "alone"), { "index.mjs": 'export * from "shapes";\n' });
		expect(lineOf(run([ONLY_HELD]).stdout, ONLY_HELD)).toBe(`${ONLY_HELD}\t[true,true]`);
	});

	it("names the Node module that the program has to import", () => {
		const { stdout } = run([UNLINKED]);
		const [esm, commonjs] = JSON.parse(lineOf(stdout, UNLINKED).split("\t")[1]!) as [
			[string, string, string],
			[string, string, string],
		];
		expect(esm.slice(0, 2)).toEqual(["Error", "ERR_MODULE_NOT_FOUND"]);
		expect(commonjs.slice(0, 2)).toEqual(["Error", "MODULE_NOT_FOUND"]);
		expect(esm[2].split(/\bimport\b/i, 1)[0]).toContain("node:zlib");
		expect(commonjs[2].split("|", 1)[0]).toMatch(/(?<![:\w-])zlib\b/);
		for (const message of [esm[2], commonjs[2]])
			expect(message).toMatch(/import\b[^|]*\bnode:zlib\b/i);
		expect(commonjs[2]).toContain("<project>/needs-zlib.cjs");
		expect(commonjs[2]).toContain("<project>/index.js");
	});

	it("loads the built-in that an imports entry names for require", () => {
		const output = runToStdout(binary, {
			cwd: project,
			env: { DISK_MODULES_CASES: REQUIRED_IMPORT },
		});
		expect(lineOf(output, REQUIRED_IMPORT)).toBe(`${REQUIRED_IMPORT}\t[true,"b"]`);
	});

	describe.each([
		["", () => binary, {}, caseNames],
		[" with the executable outside its package", () => uninstalled, {}, caseNames],
		[" under GC stress", () => binary, STRESS_ENV, STRESSED],
	])("as Node does%s", (_, executable, env, names) => {
		let output: string;
		beforeAll(() => {
			output = run(names, env, executable()).stdout;
		}, 600_000);

		it.each(names)("%s", (name) => {
			expect(resultOf(output, name)).toEqual(resultOf(expected, name));
		});
	});
});

/** `ui` reaches `react` only through `core`, which it requires. */
const toolkit = (react: string, unpublished: string) => ({
	"ui/package.json": manifest({ name: "ui", version: "1.0.0" }),
	"ui/index.js": 'exports.react = require("core").react;\n',
	"core/package.json": manifest({ name: "core", version: "1.0.0" }),
	"core/index.js": 'exports.react = require("react");\n',
	"react/package.json": manifest({ name: "react", version: react }),
	"react/index.js": `exports.version = ${JSON.stringify(react)};\n`,
	"private/package.json": manifest({ name: "private", version: "0.0.0", private: true }),
	"private/index.js": `module.exports = ${JSON.stringify(unpublished)};\n`,
	"utils/package.json": manifest({
		name: "utils",
		version: "0.0.0",
		description: unpublished,
	}),
	"utils/index.js": `module.exports = ${JSON.stringify(unpublished)};\n`,
});

describe.skipIf(!buildsEvalFixtures()).each([
	["", (name: string) => ({ name, version: "1.0.0" })],
	[", neither with a name", (name: string) => ({ private: true, description: name })],
])(
	"a program whose packages are installed only in the project it runs in%s",
	(_, describes) => {
		let root: string;
		let binary: string;
		let expected: string;

		beforeAll(() => {
			root = realpathSync(mkdtempSync(path.join(tmpdir(), "mal-disk-peers-")));
			writeTree(path.join(root, "cli"), {
				"package.json": manifest(describes("cli")),
				"main.mjs": `import path from "node:path";
import { pathToFileURL } from "node:url";
import ui from "ui";
import own from "private";
import utils from "utils";
import config from "./config.mjs";
const { default: project } = await import(pathToFileURL(path.resolve("plugin.mjs")).href);
console.log(JSON.stringify([ui.react.version, own, utils, config, project.config]));
console.log(JSON.stringify([project.ui.react.version, project.ui.react === project.react, project.own, project.utils]));
if (process.env.SHARED) console.log(JSON.stringify([project.ui === ui, project.react === ui.react]));
`,
				"config.mjs": 'export default "program";\n',
			});
			writeTree(path.join(root, "cli/node_modules"), toolkit("17.0.0", "program"));
			const built = buildNativeBinary({
				fixture: path.join(root, "cli/main.mjs"),
				name: "disk-peers",
				outDir: path.join(root, "out"),
				config: defaultProductEvalConfig(),
			});
			binary = path.join(root, "bin/cli");
			mkdirSync(path.dirname(binary));
			copyFileSync(built, binary);
			for (const [name, react] of [
				["other-peer", "18.0.0"],
				["same-peer", "17.0.0"],
			] as const) {
				writeTree(path.join(root, name, "node_modules"), toolkit(react, "project"));
				writeTree(path.join(root, name), {
					"package.json": manifest(describes(name)),
					"plugin.mjs": `import own from "private";
import react from "react";
import ui from "ui";
import utils from "utils";
import config from "./config.mjs";
export default { config, own, react, ui, utils };
`,
					"config.mjs": 'export default "project";\n',
				});
			}
			expected = nodeReferenceOutput([path.join(root, "cli/main.mjs")], {
				cwd: path.join(root, "other-peer"),
			});
		}, 600_000);

		afterAll(() => rmSync(root, { recursive: true, force: true }));

		it.each(["../bin/cli", "bin/cli", "node_modules/cli/bin/cli"])(
			"loads the project's packages when they or their peers differ, run as %s",
			(executable) => {
				const cwd = path.join(root, "other-peer");
				const file = path.join(cwd, executable);
				mkdirSync(path.dirname(file), { recursive: true });
				if (file !== binary) copyFileSync(binary, file);
				expect(runToStdout(file, { cwd })).toBe(expected);
			},
		);

		it("shares a package whose peers are the program's, but none that isn't published", () => {
			expect(
				runToStdout(binary, {
					cwd: path.join(root, "same-peer"),
					env: { SHARED: "1" },
				})
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line) as unknown),
			).toEqual([
				["17.0.0", "program", "program", "program", "project"],
				["17.0.0", true, "project", "project"],
				[true, true],
			]);
		});
	},
);

describe.skipIf(!buildsEvalFixtures()).each([
	[
		"a version",
		{
			"package.json": manifest({ name: "workspace", version: "1.0.0" }),
			"app/package.json": manifest({ name: "app", private: true }),
		},
	],
	["a name", { "app/package.json": manifest({ private: true }) }],
	["a package.json", {}],
])("an application without %s", (_, manifests) => {
	let root: string;
	let binary: string;

	const references = new Map<string, string>();

	beforeAll(() => {
		root = realpathSync(mkdtempSync(path.join(tmpdir(), "mal-disk-application-")));
		const workspace = path.join(root, "workspace");
		writeTree(workspace, {
			...manifests,
			"app/main.mjs": `import { readdirSync } from "node:fs";
import registry from "./registry.cjs";
import { Base, state } from "./lib/state.js";
import { pool } from "server";
import seen from "shared";
const routes = readdirSync("routes").sort();
const paths = [(file) => "./routes/" + file, (file) => new URL("routes/" + file, "file://" + process.cwd() + "/").href];
const loaded = await Promise.all(routes.map((file, at) => import(paths[at](file))));
console.log(loaded.map(({ default: Route }) => new Route() instanceof Base), state.count, registry.names, seen, pool);
console.log(loaded.map(({ place }) => place));
`,
			"app/node_modules/shared/package.json": manifest({ name: "shared", private: true }),
			"app/node_modules/shared/index.js": "module.exports = [];\n",
			"app/lib/package.json": manifest({ type: "module" }),
			"app/lib/state.js": "export const state = { count: 0 };\nexport class Base {}\n",
			"app/registry.cjs": "exports.names = [];\n",
			"packages/server/package.json": manifest({ name: "server", private: true }),
			"packages/server/index.js": 'exports.pool = require("db").pool;\n',
			"packages/db/package.json": manifest({ name: "db", private: true }),
			"packages/db/index.js": "exports.pool = [];\n",
			...Object.fromEntries(
				["one", "two"].map((name) => [
					`app/routes/${name}.mjs`,
					`import registry from "../registry.cjs";
import { Base, state } from "../lib/state.js";
import { pool } from "../../packages/db/index.js";
import seen from "shared";
state.count++;
pool.push("${name}");
seen.push("${name}");
registry.names.push("${name}");
export const place = "workspace";
export default class extends Base {}
`,
				]),
			),
		});
		// Only the package that needs another finds it, as pnpm links a workspace.
		symlinkSync("../../packages/server", path.join(workspace, "app/node_modules/server"));
		mkdirSync(path.join(workspace, "packages/server/node_modules"));
		symlinkSync("../../db", path.join(workspace, "packages/server/node_modules/db"));
		binary = buildNativeBinary({
			fixture: path.join(workspace, "app/main.mjs"),
			name: "application",
			outDir: path.join(workspace, "app/dist"),
			config: defaultProductEvalConfig(),
		});
		const deployed = path.join(root, "deployed");
		cpSync(workspace, deployed, { recursive: true, verbatimSymlinks: true });
		for (const route of ["one", "two"]) {
			const file = path.join(deployed, "app/routes", `${route}.mjs`);
			writeFileSync(
				file,
				readFileSync(file, "utf8").replace('"workspace"', '"deployed"'),
			);
		}
		mkdirSync(path.join(root, "bin"));
		copyFileSync(binary, path.join(root, "bin/application"));
		for (const tree of ["workspace", "deployed"])
			references.set(
				tree,
				nodeReferenceOutput(["main.mjs"], {
					cwd: path.join(root, tree, "app"),
				}),
			);
	}, 600_000);

	afterAll(() => rmSync(root, { recursive: true, force: true }));

	it.each([
		["workspace", "dist/application"],
		["workspace", "../../bin/application"],
		["deployed", "dist/application"],
	])(
		"shares its modules with the routes it loads from the disk in %s, run as %s",
		(tree, file) => {
			const cwd = path.join(root, tree, "app");
			expect(runToStdout(path.join(cwd, file), { cwd })).toBe(references.get(tree));
		},
	);
});
