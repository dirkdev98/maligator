import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildsEvalFixtures, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";
import {
	buildEvalProject,
	DRIVER_HOSTS,
	driverFor,
	prepareHostEvalPack,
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

describe.skipIf(!buildsEvalFixtures())("live eval bindings under collection", () => {
	let importReference: string;
	let nestedReference: string;
	let slotsReference: string;
	let nestedFiles: Record<string, string>;
	let pack: string;
	let driverPack: string;
	beforeAll(() => {
		importReference = nodeReferenceOutput([imports]);
		const source = readFileSync(imports, "utf8");
		let nestedCalls = 0;
		const main = source.replace(
			/\beval\(("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\)/g,
			(call) => {
				nestedCalls++;
				return `eval(${JSON.stringify(call)})`;
			},
		);
		expect(nestedCalls).toBe(18);
		nestedFiles = {
			"main.mjs": main,
			"barrel.mjs": readFileSync(join(dirname(imports), "barrel.mjs"), "utf8"),
			"source.mjs": readFileSync(join(dirname(imports), "source.mjs"), "utf8"),
		};
		const nested = sourceProject(nestedFiles);
		nestedReference = nodeReferenceOutput([join(nested.graph.root, "main.mjs")]);
		slotsReference = nodeReferenceOutput([
			sourceProject({ "main.js": slots }).graph.entry,
		]);
		for (const reference of [importReference, nestedReference, slotsReference])
			expect(reference).not.toBe("");
		pack = prepareHostEvalPack();
		driverPack = prepareHostPack({}).packJson;
	}, 30 * 60_000);

	describe.each(DRIVER_HOSTS)("%s driver", (host) => {
		function compareWithNode(target: ReturnType<typeof sourceProject>, expected: string) {
			buildEvalProject(target, pack, "locked", true, driverFor(host, driverPack));
			const result = spawnSync(target.output, [], {
				encoding: "utf8",
				env: { ...process.env, ...STRESS_ENV },
			});
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toBe(expected);
		}

		it("keeps live imports and namespaces in escaped eval closures", () => {
			const project = sourceProject({});
			compareWithNode(
				{ ...project, graph: { ...project.graph, entry: imports } },
				importReference,
			);
		}, 240_000);

		it("keeps the same live import behavior through nested eval", () => {
			const project = sourceProject(nestedFiles);
			compareWithNode(
				{
					...project,
					graph: { ...project.graph, entry: join(project.graph.root, "main.mjs") },
				},
				nestedReference,
			);
		}, 240_000);

		it("shares caller writes across return, throw, await, and cleanup", () => {
			compareWithNode(sourceProject({ "main.js": slots }), slotsReference);
		}, 240_000);
	});
});
