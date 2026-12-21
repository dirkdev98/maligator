import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STRESS_ENV } from "../../src/test-harness.ts";
import {
	buildEvalProject,
	DRIVER_HOSTS,
	driverFor,
	hostTarget,
	prepareHostPack,
	removeProjects,
	sourceProject,
} from "../poc/support.ts";

afterAll(removeProjects);

const imports = realpathSync("tests/local/eval-import-bindings/main.mjs");

const slots = `const results = [];

function returned() {
	let value = 1;
	const dynamic = eval("next => next === undefined ? value : value = next");
	return [dynamic, () => value, next => { value = next; }];
}

const [dynamic, readNative, writeNative] = returned();
dynamic(2);
results.push(["return", readNative()]);
writeNative(3);
results.push(dynamic());

function thrown() {
	let value = 4;
	const dynamic = eval("() => value");
	try {
		eval("value = 5; throw new RangeError()");
	} catch (error) {
		results.push(["throw", error.name, value]);
		value = 6;
	}
	return dynamic;
}
results.push(thrown()());

async function suspended() {
	let value = 7;
	const dynamic = eval("next => next === undefined ? value : value = next");
	await Promise.resolve().then(() => dynamic(8));
	results.push(["await", value]);
	value = 9;
	results.push(dynamic());
}

function* stopped() {
	let value = 10;
	try {
		yield [eval("next => next === undefined ? value : value = next"), () => value];
	} finally {
		results.push(["cleanup", value]);
		value = 12;
	}
}

suspended().then(() => {
	const iterator = stopped();
	const [dynamic, readNative] = iterator.next().value;
	dynamic(11);
	iterator.return();
	results.push(dynamic());
	dynamic(13);
	results.push(readNative());
	console.log(JSON.stringify(results));
});
`;

describe.skipIf(hostTarget !== "aarch64-apple-darwin")(
	"live eval bindings under collection",
	() => {
		let pack: string;
		let driverPack: string;
		beforeAll(() => {
			pack = prepareHostPack({ realmsEnabled: true, runtimeCompiler: true }).packJson;
			driverPack = prepareHostPack({}).packJson;
		}, 30 * 60_000);

		describe.each(DRIVER_HOSTS)("%s driver", (host) => {
			function compareWithNode(target: ReturnType<typeof sourceProject>) {
				const node = spawnSync(process.execPath, [target.graph.entry], {
					encoding: "utf8",
				});
				expect(node.status, node.stderr).toBe(0);
				expect(node.stdout).not.toBe("");
				buildEvalProject(target, pack, "locked", true, driverFor(host, driverPack));
				const result = spawnSync(target.output, [], {
					encoding: "utf8",
					env: { ...process.env, ...STRESS_ENV },
				});
				expect(result.status, result.stderr).toBe(0);
				expect(result.stdout).toBe(node.stdout);
			}

			it("keeps live imports and namespaces in escaped eval closures", () => {
				const project = sourceProject({});
				compareWithNode({ ...project, graph: { ...project.graph, entry: imports } });
			}, 240_000);

			it("keeps the same live import behavior through nested eval", () => {
				// Wrap each literal eval argument without changing the caller's lexical scope.
				const main = readFileSync(imports, "utf8").replace(
					/\beval\(("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\)/g,
					(call) => `eval(${JSON.stringify(call)})`,
				);
				const project = sourceProject({
					"main.mjs": main,
					"barrel.mjs": readFileSync(join(dirname(imports), "barrel.mjs"), "utf8"),
					"source.mjs": readFileSync(join(dirname(imports), "source.mjs"), "utf8"),
				});
				compareWithNode({
					...project,
					graph: { ...project.graph, entry: join(project.graph.root, "main.mjs") },
				});
			}, 240_000);

			it("shares caller writes across return, throw, await, and cleanup", () => {
				compareWithNode(sourceProject({ "main.js": slots }));
			}, 240_000);
		});
	},
);
