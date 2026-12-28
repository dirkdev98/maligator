import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, expect, test } from "vitest";
import { storedHead } from "../../bench/poc/scaling/harness.ts";
import { build } from "../../src/driver/build.ts";
import type { BuildOptions } from "../../src/driver/build.ts";
import { Store } from "../../src/store/store.ts";
import { removeProjects, sourceProject } from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

type Target = Pick<Project, "graph" | "output" | "store"> & Pick<BuildOptions, "config">;

/** A portable image takes the same way through the graph as an executable, without a pack. */
async function built({ graph: { entry }, output, store, config }: Target, helpers = 0) {
	const { trace } = await build({
		entry,
		output,
		store,
		...(config === undefined ? {} : { config }),
		product: "portable",
		persistence: "full",
		schedule: { helpers, coordinatorCompiles: helpers === 0, spawn: "eager" },
	});
	return trace;
}

function cleanStore({ store }: Target): string {
	return `${store}-clean`;
}

/** The same sources with an empty store and an output of their own. */
function cleanOf(target: Target): Target {
	const clean = {
		...target,
		output: `${target.output}-clean`,
		store: cleanStore(target),
	};
	rmSync(clean.store, { recursive: true, force: true });
	return clean;
}

/** Builds an edit and compares its image with that of the same sources in an empty store. */
async function builtAsClean(target: Target) {
	const trace = await built(target);
	const clean = cleanOf(target);
	await built(clean);
	expect(readFileSync(target.output).equals(readFileSync(clean.output))).toBe(true);
	return trace;
}

async function failureOf(target: Target): Promise<string> {
	try {
		await built(target);
	} catch (error) {
		return String(error);
	}
	throw new Error("the build did not fail");
}

function save(target: Target, file: string, text: string): void {
	writeFileSync(path.join(target.graph.root, file), text);
}

/** An edit that no module reads, after which a build discovers the graph again. */
function touchManifest(target: Project): void {
	save(target, "package.json", '{ "type": "module", "private": true }\n');
}

function moduleOf(target: Project, id: string) {
	const found = storedHead(target.store).head.modules.find((module) => module.id === id);
	if (found === undefined) throw new Error(`${id} is not in the head`);
	return found;
}

function exportKinds(target: Project, id: string): Record<string, string> {
	return Object.fromEntries(
		moduleOf(target, id).exports.map(({ name, interface: { kind } }) => [name, kind]),
	);
}

const CYCLE = {
	"main.js": 'import { ping } from "./ping.js";\nconsole.log(ping(3));\n',
	"ping.js":
		'import { pong } from "./pong.js";\nexport const ping = (left) => (left > 0 ? pong(left - 1) : "ping");\n',
	"pong.js":
		'import { ping } from "./ping.js";\nexport const pong = (left) => (left > 0 ? ping(left - 1) : "pong");\n',
};

/** `harbour.js` imports `tide.js`, which nothing else does, and `ferry.js` stands apart. */
const CHAIN = {
	"main.js":
		'import "./harbour.js";\nimport { ferry } from "./ferry.js";\nconsole.log(ferry());\n',
	"harbour.js":
		'import { tide } from "./tide.js";\nexport const berths = 4;\nexport const depth = () => tide() + berths;\n',
	"tide.js": "export const tide = () => 2;\n",
	"ferry.js": "export const ferry = () => 5;\n",
};

test.each([0, 2])(
	"a cold build of an import cycle compiles each module once with %s helpers",
	async (helpers) => {
		const { counters } = await built(sourceProject(CYCLE), helpers);
		const modules = Object.keys(CYCLE).length;
		expect(counters).toMatchObject({
			discoveryPasses: 1,
			moduleCompiles: modules,
			modulesCompiledAgain: 0,
			parses: modules,
			graphSeals: 1,
		});
	},
);

test("a module outside every cycle keeps its constants out of cells, whatever it imports", async () => {
	const target = sourceProject({
		"main.js": 'import { add, limit } from "./sum.js";\nconsole.log(add(limit, 1));\n',
		"sum.js":
			'import "./side.js";\nexport const add = (a, b) => a + b;\nexport let limit = 10;\n',
		"side.js": "globalThis.side = true;\n",
	});
	await built(target);
	expect(exportKinds(target, "sum.js")).toEqual({ add: "function", limit: "constant" });
});

test("a worker found through a passed-on factory gets its role in the same pass", async () => {
	const target = sourceProject({
		"main.js":
			'import { task } from "./task.js";\nimport { locate } from "./threads.js";\nconsole.log(task(), String(locate("./task.js", import.meta.url)));\n',
		"threads.js": 'export { createWorkerUrl as locate } from "maligator:workers";\n',
		"task.js": "export const task = () => 1;\nexport default task;\n",
	});
	const { counters } = await built(target);
	expect(moduleOf(target, "task.js").role).toBe("worker");
	expect(counters).toMatchObject({ discoveryPasses: 1, modulesCompiledAgain: 1 });
});

test("a build that discovers an unchanged graph again reads one record per module", async () => {
	const target = sourceProject({
		...CHAIN,
		...CYCLE,
		"main.js": `${CHAIN["main.js"]}${CYCLE["main.js"]}`,
	});
	await built(target);
	const modules = storedHead(target.store).head.modules.length;
	touchManifest(target);
	const { counters } = await built(target);
	expect(counters).toMatchObject({
		discoveryPasses: 1,
		moduleCompiles: 0,
		moduleRecordReads: modules,
		recordsKeyedAgain: 0,
	});
});

/** `refund` is exported, and no code of the program mentions it. */
const LEDGER = {
	"main.js": 'import { total } from "./ledger.js";\nconsole.log(total(1));\n',
	"ledger.js":
		"export function total(amount) {\n\treturn amount + 1;\n}\nexport function refund(amount) {\n\treturn -amount;\n}\n",
};
const REFUNDING =
	'import { refund, total } from "./ledger.js";\nconsole.log(total(1), refund(2));\n';

const TIDE_IN_CYCLE =
	'import { berths } from "./harbour.js";\nexport const tide = () => berths - 2;\n';

/** `harbour.js` imports `rope.js` after `tide.js`, so a cycle of those two imports it late. */
const MOORING = {
	...CHAIN,
	"harbour.js":
		'import { tide } from "./tide.js";\nimport { rope } from "./rope.js";\nexport const berths = 4;\nexport const depth = () => tide() + rope;\n',
	"rope.js": "export const rope = 7;\n",
};

test("edits that close and open a cycle place only the modules again whose early reach changes", async () => {
	const target = sourceProject(MOORING);
	await built(target);
	for (const [tide, moduleCompiles, harbour, rope] of [
		[TIDE_IN_CYCLE, 3, { berths: "state", depth: "state" }, "state"],
		[
			// The store still has the others as the first build placed them.
			MOORING["tide.js"],
			1,
			{ berths: "constant", depth: "function" },
			"constant",
		],
	] as const) {
		save(target, "tide.js", tide);
		const { counters } = await builtAsClean(target);
		expect(counters).toMatchObject({
			moduleCompiles,
			modulesCompiledAgain: 0,
			recordsKeyedAgain: 2,
		});
		expect(exportKinds(target, "harbour.js")).toEqual(harbour);
		expect(exportKinds(target, "rope.js")).toEqual({ rope });
	}
});

/** Modules of one directory that ask for the same two packages, of which `fog` is not there. */
const HARBOUR_REQUESTS = {
	"main.js":
		'import { quay } from "./quay.js";\nimport { pier } from "./pier.js";\nconsole.log(quay(), pier());\n',
	"quay.js":
		'import { mast } from "mast";\nexport const quay = () => [mast, import("fog").catch(() => 0)];\n',
	"pier.js":
		'import { mast } from "mast";\nexport const pier = () => [mast, import("fog").catch(() => 0)];\n',
	"node_modules/mast/package.json":
		'{ "name": "mast", "version": "1.0.0", "type": "module", "exports": "./mast.js" }\n',
	"node_modules/mast/mast.js": "export const mast = 3;\n",
};

test("modules of one directory look a request up once, also one that finds nothing", async () => {
	const { counters } = await built(sourceProject(HARBOUR_REQUESTS));
	expect(counters).toMatchObject({ resolutionRequests: 6, resolutionLookups: 4 });
});

test("a build finds a package that was missing in the build before it", async () => {
	const target = sourceProject(HARBOUR_REQUESTS);
	await built(target);
	mkdirSync(path.join(target.graph.root, "node_modules/fog"));
	save(
		target,
		"node_modules/fog/package.json",
		'{ "name": "fog", "version": "1.0.0", "type": "module", "exports": "./fog.js" }\n',
	);
	save(target, "node_modules/fog/fog.js", "export const fog = 1;\n");
	await builtAsClean(target);
});

test("a build that has to discover the graph after it opened an edited module doesn't open that again", async () => {
	const target = sourceProject(CHAIN);
	await built(target);
	save(
		target,
		"ferry.js",
		"export const ferry = () => 5;\nexport const load = (name) => import(name);\n",
	);
	const { counters, details } = await built(target);
	expect(details.rediscoverBecause).toBeDefined();
	expect(counters.modulesCompiledAgain).toBe(0);
});

test.each([
	["an unchanged build", undefined],
	["a body edit", LEDGER["ledger.js"].replace("amount + 1", "amount + 2")],
])("%s doesn't read what the modules of the graph mention", async (_build, ledger) => {
	const target = sourceProject(LEDGER);
	await built(target);
	if (ledger !== undefined) save(target, "ledger.js", ledger);
	const { counters, details } = await built(target);
	expect(details.rediscoverBecause).toBeUndefined();
	expect(counters).toMatchObject({ mentionReads: 0, mentionBytesWritten: 0 });
});

test("an edit that mentions another function reads the mentions of the graph once and stores its own", async () => {
	const target = sourceProject(LEDGER);
	await built(target);
	save(target, "main.js", REFUNDING);
	const { counters } = await built(target);
	expect(counters.mentionReads).toBe(1);
	expect(counters.mentionBytesWritten).toBeGreaterThan(0);
});

test("an edit after one that mentioned another function goes by what that one mentions", async () => {
	const target = sourceProject(LEDGER);
	await built(target);
	save(target, "main.js", REFUNDING);
	await built(target);
	save(
		target,
		"ledger.js",
		`${LEDGER["ledger.js"]}export function charge(amount) {\n\treturn amount;\n}\n`,
	);
	const { counters, details } = await built(target);
	expect(details.rediscoverBecause).toBeUndefined();
	expect(counters.unreachedUnits).toBe(1);
});

test("a private cell above an exported one opens no module that reads the exported one", async () => {
	const store = "export let tide = 1;\nexport function rise() {\n\ttide++;\n}\n";
	const target = sourceProject({
		"main.js":
			'import { read } from "./reader.js";\nimport { rise } from "./store.js";\nrise();\nconsole.log(read());\n',
		"reader.js":
			'import { tide } from "./store.js";\nexport function read() {\n\treturn tide;\n}\n',
		"store.js": store,
	});
	await built(target);
	save(
		target,
		"store.js",
		`let marker = 0;\nexport function mark() {\n\treturn ++marker;\n}\nmark();\n${store}`,
	);
	const { counters, details } = await builtAsClean(target);
	expect(details.rediscoverBecause).toBeUndefined();
	expect(counters).toMatchObject({ moduleCompiles: 1, modulesReopened: 0 });
});

const BELL = {
	"main.js": 'import { count } from "./bell.js";\nconsole.log(count(1));\n',
	"bell.js":
		'export function count(tolls) {\n\treturn tolls + 1;\n}\nexport function ring() {\n\treturn Function("return 3")();\n}\n',
};

test("rejected dynamic code fails a build only while an edit makes the program reach it", async () => {
	const project = sourceProject(BELL);
	const config = path.join(project.root, "checked.config.mjs");
	writeFileSync(config, 'export default { engine: { eval: "compile-check" } };\n');
	const target = { ...project, config };
	await built(target);
	save(
		target,
		"main.js",
		'import { count, ring } from "./bell.js";\nconsole.log(count(1), ring());\n',
	);
	const failure = await failureOf(target);
	expect(failure).toContain('engine.eval is "compile-check": Function');
	expect(failure).toBe(await failureOf(cleanOf(target)));
	save(target, "main.js", BELL["main.js"]);
	await builtAsClean(target);
});

test("a syntax error in a function that nothing reaches fails an edit like a clean build", async () => {
	const target = sourceProject(BELL);
	await built(target);
	save(
		target,
		"bell.js",
		BELL["bell.js"].replace('return Function("return 3")();', "let a; let a;"),
	);
	const failure = await failureOf(target);
	expect(failure).toContain("bell.js:5");
	expect(failure).toBe(await failureOf(cleanOf(target)));
});

test("a build whose mentions are gone discovers the graph, which the next edit stays on", async () => {
	const target = sourceProject(LEDGER);
	await built(target);
	const { mentions } = storedHead(target.store).head;
	rmSync(new Store(target.store).blobPath(mentions));
	save(target, "main.js", REFUNDING);
	const { details } = await builtAsClean(target);
	expect(details.rediscoverBecause).toBeDefined();
	save(target, "main.js", LEDGER["main.js"]);
	expect((await built(target)).details.rediscoverBecause).toBeUndefined();
});

/** `log.js` loads on demand, and `main.js` awaits it. */
const ON_DEMAND = {
	"main.js": 'import { open } from "./cabin.js";\nconsole.log(await open());\n',
	"cabin.js":
		'export const open = async () => {\n\tconst { entries } = await import("./log.js");\n\treturn entries(1);\n};\n',
	"log.js": "export const entries = (count) => count + 1;\n",
};

test.each([
	["imports another when it runs", "cabin.js", "entries(1)", "entries(2)"],
	["only a dynamic import loads", "log.js", "count + 1", "count + 2"],
])("a body edit of a module that %s keeps the graph", async (_module, file, from, to) => {
	const target = sourceProject(ON_DEMAND);
	await built(target);
	save(target, file, ON_DEMAND[file as keyof typeof ON_DEMAND].replace(from, to));
	const { counters, details } = await builtAsClean(target);
	expect(details.rediscoverBecause).toBeUndefined();
	expect(counters).toMatchObject({ graphSeals: 0, moduleCompiles: 1, moduleVisits: 0 });
});

/** `chart.js` passes on what `coast.js` exports, and one of its two readers takes a star's name. */
const CHARTS = {
	"main.js":
		'import { near } from "./near.js";\nimport { far } from "./far.js";\nconsole.log(near(), far());\n',
	"near.js": 'import { reef } from "./chart.js";\nexport const near = () => reef(1);\n',
	"far.js": 'import { buoy } from "./chart.js";\nexport const far = () => buoy(1);\n',
	"chart.js": 'export { reef } from "./coast.js";\nexport * from "./marks.js";\n',
	"coast.js": "export function reef(depth) {\n\treturn depth + 1;\n}\n",
	"marks.js": "export function buoy(depth) {\n\treturn depth + 2;\n}\n",
};

test.each(["coast.js", "marks.js", "chart.js"] as const)(
	"a new export of %s beside a re-export opens no module that doesn't ask for it",
	async (file) => {
		const target = sourceProject(CHARTS);
		await built(target);
		save(target, file, `${CHARTS[file]}export const shoal = 3;\n`);
		const { counters, details } = await builtAsClean(target);
		expect(details.rediscoverBecause).toBeUndefined();
		expect(counters).toMatchObject({
			graphSeals: 0,
			moduleVisits: 0,
			modulesReopened: 0,
		});
	},
);

test("an export that hides one of a star reopens only the module that reads that name", async () => {
	const target = sourceProject(CHARTS);
	await built(target);
	save(
		target,
		"chart.js",
		`${CHARTS["chart.js"]}export const buoy = (depth) => depth;\n`,
	);
	const { counters, details } = await builtAsClean(target);
	expect(details.rediscoverBecause).toBeUndefined();
	expect(counters).toMatchObject({ moduleVisits: 0, modulesReopened: 1 });
});

test("an import of a module in the program seals the graph again without visiting the others", async () => {
	const target = sourceProject(CHAIN);
	await built(target);
	save(
		target,
		"ferry.js",
		'import { tide } from "./tide.js";\nexport const ferry = () => tide() + 5;\n',
	);
	const { counters, details } = await builtAsClean(target);
	expect(details.rediscoverBecause).toBeUndefined();
	expect(counters).toMatchObject({ graphSeals: 1, moduleCompiles: 1, moduleVisits: 0 });
});

test("an import of a new module visits only the modules that the program didn't have", async () => {
	const target = sourceProject(CHAIN);
	await built(target);
	save(target, "rope.js", "export const rope = () => 7;\n");
	save(
		target,
		"deck.js",
		'import { rope } from "./rope.js";\nexport const deck = () => rope();\n',
	);
	save(
		target,
		"ferry.js",
		'import { deck } from "./deck.js";\nexport const ferry = () => deck() + 5;\n',
	);
	const { counters, details } = await builtAsClean(target);
	expect(details.rediscoverBecause).toBeUndefined();
	expect(counters).toMatchObject({ graphSeals: 1, moduleCompiles: 3, moduleVisits: 2 });
});

test("an edit goes by the graph that the edit before it changed", async () => {
	const target = sourceProject(CHAIN);
	await built(target);
	save(
		target,
		"ferry.js",
		'import { berths } from "./harbour.js";\nexport const ferry = () => berths;\n',
	);
	await built(target);
	save(target, "harbour.js", CHAIN["harbour.js"].replace("berths = 4", "berths = 6"));
	const { counters, details } = await builtAsClean(target);
	expect(details.rediscoverBecause).toBeUndefined();
	expect(counters).toMatchObject({ graphSeals: 0, moduleVisits: 0 });
	expect(counters.modulesReopened).toBeGreaterThan(0);
});

test("a changed import that names no file fails like a clean build until the file is there", async () => {
	const target = sourceProject(CHAIN);
	await built(target);
	save(target, "ferry.js", 'import "./wreck.js";\nexport const ferry = () => 5;\n');
	const failure = await failureOf(target);
	expect(failure).toContain("./wreck.js");
	expect(failure).toBe(await failureOf(cleanOf(target)));
	save(target, "wreck.js", "globalThis.wreck = true;\n");
	await builtAsClean(target);
});

test("a URL doesn't keep a module in the graph once only that module starts threads", async () => {
	const target = sourceProject({
		"main.js":
			'import "./crew.js";\nconsole.log(new URL("./crew.js", import.meta.url).protocol);\n',
		"crew.js":
			'import { Worker } from "maligator:workers";\nexport const crew = () => Worker;\n',
	});
	await built(target);
	save(
		target,
		"main.js",
		'console.log(new URL("./crew.js", import.meta.url).protocol);\n',
	);
	await builtAsClean(target);
	expect(storedHead(target.store).head.modules.map(({ id }) => id)).toEqual(["main.js"]);
});

test("a module that only a module leaving the graph asks for is no part of the product", async () => {
	const target = sourceProject(CHAIN);
	await built(target);
	save(target, "main.js", 'import { ferry } from "./ferry.js";\nconsole.log(ferry());\n');
	save(target, "harbour.js", 'import "./rope.js";\nexport const berths = 4;\n');
	save(target, "rope.js", "globalThis.rope = 7;\n");
	const { counters, details } = await builtAsClean(target);
	expect(details.rediscoverBecause).toBeUndefined();
	expect(counters.graphSeals).toBe(1);
	save(target, "rope.js", "globalThis.rope = 8;\n");
	expect((await built(target)).details.mode).toBe("unchanged");
});

/** `marks.js` reads an object that code can change once it holds a namespace with that module. */
const HELD_NAMESPACE = {
	"main.js":
		'import { hold } from "./hold.js";\nimport { read } from "./marks.js";\nconst held = hold();\nif (held.mark) held.mark.depth = 9;\nconsole.log(read());\n',
	"hold.js": 'import * as chart from "./chart.js";\nexport const hold = () => chart;\n',
	"chart.js": 'export * from "./coast.js";\n',
	"coast.js": "export const reef = 1;\n",
	"marks.js":
		"export const mark = { depth: 2 };\nexport function read() {\n\treturn mark.depth;\n}\n",
};

test("a passed-on namespace lets out the objects of a module that a star now leads to", async () => {
	const target = sourceProject(HELD_NAMESPACE);
	await built(target);
	save(target, "chart.js", 'export * from "./marks.js";\n');
	await builtAsClean(target);
	save(target, "chart.js", HELD_NAMESPACE["chart.js"]);
	await builtAsClean(target);
});

test("a module that left the graph stays an input while `require.resolve` names its file", async () => {
	const target = sourceProject({
		"main.js":
			'import "./buoy.js";\nimport lookup from "./lookup.cjs";\nconsole.log(lookup.find());\n',
		"buoy.js": "globalThis.buoy = true;\n",
		"lookup.cjs": 'exports.find = () => require.resolve("./buoy.js");\n',
	});
	await built(target);
	save(
		target,
		"main.js",
		'import lookup from "./lookup.cjs";\nconsole.log(lookup.find());\n',
	);
	await builtAsClean(target);
	rmSync(path.join(target.graph.root, "buoy.js"));
	await builtAsClean(target);
});

test.each([
	["before", 'import "tides";\nimport lookup from "./lookup.cjs";\n'],
	["after", 'import lookup from "./lookup.cjs";\nimport "tides";\n'],
])(
	"an import of a JSON file fails like a clean build when it stands %s a module that requires that file",
	async (_place, imports) => {
		const print = "console.log(lookup.read());\n";
		const target = sourceProject({
			"main.js": `import lookup from "./lookup.cjs";\n${print}`,
			"lookup.cjs": 'exports.read = () => require("tides").high;\n',
			"node_modules/tides/package.json":
				'{ "name": "tides", "version": "1.0.0", "exports": "./tides.json" }\n',
			"node_modules/tides/tides.json": '{ "high": 4 }\n',
		});
		await built(target);
		save(target, "main.js", imports + print);
		const failure = await failureOf(target);
		expect(failure).toContain("unsupported module format");
		expect(failure).toBe(await failureOf(cleanOf(target)));
	},
);

test("a request that keeps the path of its importer leads each module to itself", async () => {
	const self = 'export const self = () => import("file:?self");\n';
	const target = sourceProject({
		"main.js": `import { self as other } from "./ferry.js";\n${self}console.log(await self(), await other());\n`,
		"ferry.js": self,
		"rope.js": "globalThis.rope = 7;\n",
	});
	await built(target);
	const targets = () =>
		["main.js", "ferry.js"].map(
			(id) =>
				moduleOf(target, id).imports.find(({ specifier }) => specifier === "file:?self")
					?.module,
		);
	expect(targets()).toEqual(["main.js", "ferry.js"]);
	save(target, "ferry.js", `import "./rope.js";\n${self}`);
	await builtAsClean(target);
	expect(targets()).toEqual(["main.js", "ferry.js"]);
});

test("a graph sealed again leaves out the functions that a clean build does behind an ambiguous star", async () => {
	const target = sourceProject({
		"main.js":
			'import * as chart from "./chart.js";\nconsole.log(Object.keys(chart).join());\n',
		"chart.js": 'export * from "./port.js";\nexport * from "./starboard.js";\n',
		"port.js": 'export { left as side } from "./sides.js";\n',
		"starboard.js": 'export { right as side } from "./sides.js";\n',
		"sides.js":
			"export function left(depth) {\n\treturn depth - 1;\n}\nexport function right(depth) {\n\treturn depth + 1;\n}\n",
		"rope.js": "globalThis.rope = 7;\n",
	});
	await built(target);
	save(
		target,
		"main.js",
		'import "./rope.js";\nimport * as chart from "./chart.js";\nconsole.log(Object.keys(chart).join());\n',
	);
	await builtAsClean(target);
});

test("modules that start threads are listed in the order that an edit gives their imports", async () => {
	const starting = (file: string) =>
		`import { Worker } from "node:worker_threads";\nexport const start = () => new Worker(new URL("./${file}", import.meta.url));\n`;
	const main = (...files: ReadonlyArray<string>) =>
		[
			...files.map((file, at) => `import { start as start${at} } from "./${file}";\n`),
			"console.log(typeof start0, typeof start1);\n",
		].join("");
	const target = sourceProject({
		"main.js": main("bow.js", "stern.js"),
		"bow.js": starting("anchor.js"),
		"stern.js": starting("rudder.js"),
		"anchor.js": "globalThis.anchor = 1;\n",
		"rudder.js": "globalThis.rudder = 2;\n",
	});
	await built(target);
	save(target, "main.js", main("stern.js", "bow.js"));
	const { details } = await builtAsClean(target);
	expect(details.rediscoverBecause).toBeUndefined();
	const workers = storedHead(target.store).head.workers;
	expect(workers).toHaveLength(2);
	expect(workers).toEqual(storedHead(cleanStore(target)).head.workers);
});
