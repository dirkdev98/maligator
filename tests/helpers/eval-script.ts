import { spawnSync } from "node:child_process";
import { realpathSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { expect } from "vitest";
import { build as buildApplication } from "../../src/driver/build.ts";
import type { Persistence } from "../../src/driver/build.ts";
import type { Trace } from "../../src/driver/trace.ts";
import { sourceProject } from "../poc/support.ts";
import type { Project } from "../poc/support.ts";

/** Builds `source` as an eval-enabled sloppy Script against a pack with the runtime compiler. */
export async function evalScript(pack: string, source: string): Promise<Project> {
	const target = sourceProject({ "main.js": source });
	await buildEvalScript(target, pack, "off");
	return target;
}

export async function buildEvalScript(
	target: Project,
	pack: string,
	persistence: Persistence,
	trace?: Trace,
): Promise<void> {
	const config = path.join(target.root, "eval.config.mjs");
	writeFileSync(config, "export default { engine: { eval: true } };\n");
	await buildApplication(
		{
			entry: target.graph.entry,
			output: target.output,
			store: target.store,
			pack,
			config,
			realms: true,
			scriptGoals: { [realpathSync(target.graph.entry)]: "sloppy" },
			persistence,
			listFamilies: trace !== undefined,
			schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
		},
		trace,
	);
}

/** What Node prints for the target's entry run as a Script, with `args` before it. */
export function nodeScript(target: Project, args: ReadonlyArray<string> = []): string {
	const reference = spawnSync(
		process.execPath,
		[
			...args,
			"--input-type=commonjs",
			"-e",
			'require("node:vm").runInThisContext(require("node:fs").readFileSync(process.argv[1], "utf8"))',
			target.graph.entry,
		],
		{ encoding: "utf8" },
	);
	expect(reference.status, reference.stderr).toBe(0);
	return reference.stdout;
}
