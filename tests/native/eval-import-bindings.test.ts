import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

describe.skipIf(hostTarget !== "aarch64-apple-darwin")(
	"module import bindings under collection",
	() => {
		let pack: string;
		let driverPack: string;
		beforeAll(() => {
			pack = prepareHostPack({ realmsEnabled: true, runtimeCompiler: true }).packJson;
			driverPack = prepareHostPack({}).packJson;
		}, 30 * 60_000);

		it.each(DRIVER_HOSTS)(
			"retains live imports and namespaces in eval closures built by the %s driver",
			(host) => {
				const project = sourceProject({});
				const target = {
					...project,
					graph: {
						...project.graph,
						entry: realpathSync("tests/local/eval-import-bindings/main.mjs"),
					},
				};
				buildEvalProject(target, pack, "locked", true, driverFor(host, driverPack));
				const node = spawnSync(process.execPath, [target.graph.entry], {
					encoding: "utf8",
				});
				expect(node.status, node.stderr).toBe(0);
				const result = spawnSync(target.output, [], {
					encoding: "utf8",
					env: { ...process.env, MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				});
				expect(result.status, result.stderr).toBe(0);
				expect(result.stdout).toBe(node.stdout);
			},
			240_000,
		);
	},
);
