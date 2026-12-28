import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, expect, test } from "vitest";
import { storedHead } from "../../bench/poc/scaling/harness.ts";
import { build } from "../../src/driver/build.ts";
import { removeProjects, sourceProject } from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

/** A portable image takes the same way through the graph as an executable, without a pack. */
async function built(target: Project, helpers = 0) {
	const { trace } = await build({
		entry: target.graph.entry,
		output: target.output,
		store: target.store,
		product: "portable",
		persistence: "full",
		schedule: { helpers, coordinatorCompiles: helpers === 0, spawn: "eager" },
	});
	return trace;
}

function save(target: Project, file: string, text: string): void {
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

test("a cold build leaves out a function that no code mentions", async () => {
	const { counters } = await built(sourceProject(LEDGER));
	expect(counters.unreachedUnits).toBe(1);
});

test("an edit that calls a function that was left out places its module again on the same graph", async () => {
	const target = sourceProject(LEDGER);
	await built(target);
	save(target, "main.js", REFUNDING);
	const { counters, details } = await built(target);
	expect(details.rediscoverBecause).toBeUndefined();
	expect(counters).toMatchObject({ recordsKeyedAgain: 1, unreachedUnits: 0 });
});

test("an edit that drops the only mention of a function leaves it out on the same graph", async () => {
	const target = sourceProject({ ...LEDGER, "main.js": REFUNDING });
	await built(target);
	save(target, "main.js", LEDGER["main.js"]);
	const { counters, details } = await built(target);
	expect(details.rediscoverBecause).toBeUndefined();
	expect(counters).toMatchObject({ recordsKeyedAgain: 1, unreachedUnits: 1 });
});

test("an edit that closes a cycle places only the modules again that it reaches early", async () => {
	const target = sourceProject(CHAIN);
	await built(target);
	save(
		target,
		"tide.js",
		'import { berths } from "./harbour.js";\nexport const tide = () => berths - 2;\n',
	);
	const { counters } = await built(target);
	// The edited module is bound on the previous graph first, where its new import shows.
	expect(counters.moduleCompiles - counters.modulesCompiledAgain).toBe(2);
	expect(counters.recordsKeyedAgain).toBe(1);
	expect(exportKinds(target, "harbour.js")).toEqual({ berths: "state", depth: "state" });
});
