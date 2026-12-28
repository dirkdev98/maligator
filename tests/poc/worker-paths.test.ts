import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	build,
	buildsNative,
	preparedPack,
	removeProjects,
	sourceProject,
} from "./support.ts";

afterAll(removeProjects);

const started = (worker: string, name: string) =>
	`[${JSON.stringify(name)}, () => new Worker(${worker})]`;

/** Starts each worker in turn and prints what it answers. */
const program = (workers: Readonly<Record<string, string>>) => `
if (isMainThread) {
	const workers = [${Object.entries(workers)
		.map(([name, worker]) => started(worker, name))
		.join(", ")}];
	const next = () => {
		const [name, start] = workers.shift() ?? [];
		if (start) start().once("message", (answer) => { console.log(name, answer); next(); });
	};
	next();
} else parentPort.postMessage("own file");
`;

const answer = (name: string) =>
	`require("node:worker_threads").parentPort.postMessage(${JSON.stringify(name)});\n`;

const WORKERS = {
	"task.cjs": answer("task"),
	"lib/nested.js": answer("nested"),
	"lib/package.json": '{ "type": "commonjs" }\n',
};

const COMMONJS = `
const { isMainThread, parentPort, Worker } = require("worker_threads");
const path = require("path");
const url_1 = require("url");
${program({
	joined: 'path.join(__dirname, "task.cjs")',
	resolved: 'path.resolve(__dirname, "./lib/nested.js")',
	added: '__dirname + "/task.cjs"',
	template: "`${__dirname}/lib/nested.js`",
	required: 'require.resolve("./task.cjs")',
	transpiled: '(0, path.join)(__dirname, "lib", "nested.js")',
	url: 'new URL("./task.cjs", url_1.pathToFileURL(__filename))',
	"working directory": '"./task.cjs"',
	itself: "__filename",
})}`;

const MODULE = `
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort } from "node:worker_threads";
import { Worker } from "./threads.mjs";
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
${program({
	joined: 'join(__dirname, "task.cjs")',
	"import.meta.dirname": 'join(import.meta.dirname, "lib/nested.js")',
	resolved: 'new URL(import.meta.resolve("./task.cjs"))',
	appended: 'fileURLToPath(import.meta.url + "/../task.cjs")',
	itself: "__filename",
	"its own URL": "new URL(import.meta.url)",
})}`;

describe.skipIf(!buildsNative)("a worker's file", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test.each([
		["CommonJS", { "main.js": COMMONJS, "package.json": '{ "type": "commonjs" }\n' }],
		[
			"a module that re-exports Worker",
			{
				"main.js": MODULE,
				"threads.mjs": 'export { Worker } from "node:worker_threads";\n',
			},
		],
	])(
		"is found in every common way to name it from %s",
		(_, files) => {
			const target = sourceProject({ ...WORKERS, ...files });
			build(target, pack);
			const cwd = target.graph.root;
			const node = spawnSync(process.execPath, ["main.js"], { cwd, encoding: "utf8" });
			expect(node.stderr).toBe("");
			expect(node.stdout).toContain("itself own file");
			const native = spawnSync(target.output, { cwd, encoding: "utf8" });
			expect(native.stderr).toBe("");
			expect(native.stdout).toBe(node.stdout);
		},
		120_000,
	);

	test("is found when the program calls createWorkerUrl through another name", () => {
		const target = sourceProject({
			"main.js": `import { createPool, createWorkerUrl } from "maligator:workers";
const api = { declare: createWorkerUrl };
function local() {
	const declare = createWorkerUrl;
	return declare("./second.js", import.meta.url);
}
for (const url of [api.declare("./first.js", import.meta.url), local()]) {
	const pool = createPool(url, { size: 1 });
	console.log(await pool.run("default"));
	await pool.close();
}
`,
			"first.js": 'export default () => "first";\n',
			"second.js": 'export default () => "second";\n',
		});
		build(target, pack);
		const { status, stdout, stderr } = spawnSync(target.output, { encoding: "utf8" });
		expect(status, stderr).toBe(0);
		expect(stdout).toBe("first\nsecond\n");
	}, 120_000);

	test("is found for both when one module starts a thread through each API", () => {
		const target = sourceProject({
			"main.js": `import { once } from "node:events";
import { Worker as NodeWorker } from "node:worker_threads";
import { createWorkerUrl, Worker } from "maligator:workers";
const node = new NodeWorker(new URL("./node-worker.js", import.meta.url));
const [fromNode] = await once(node, "message");
const web = new Worker(createWorkerUrl("./web-worker.js", import.meta.url));
const fromWeb = await new Promise((resolve) => {
	web.port.onmessage = (event) => resolve(event.data);
});
await Promise.all([node.terminate(), web.terminate()]);
console.log(fromNode, fromWeb);
`,
			"node-worker.js":
				'import { parentPort } from "node:worker_threads";\nparentPort.postMessage("node");\n',
			"web-worker.js":
				'import { parentPort } from "maligator:workers";\nparentPort.postMessage("web");\n',
		});
		build(target, pack);
		const { status, stdout, stderr } = spawnSync(target.output, { encoding: "utf8" });
		expect(status, stderr).toBe(0);
		expect(stdout).toBe("node web\n");
	}, 120_000);
});
