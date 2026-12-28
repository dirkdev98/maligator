import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, expect, onTestFinished, test } from "vitest";
import { build, BuildSession } from "../../src/driver/build.ts";
import type { BuildOptions } from "../../src/driver/build.ts";
import { destinationOf } from "../../src/driver/destination.ts";
import { sharedPolicy } from "../../src/driver/pool.ts";
import { Trace } from "../../src/driver/trace.ts";
import { removeProjects, sourceProject } from "./support.ts";

afterAll(removeProjects);

function temporaryDirectory(): string {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-session-"));
	onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

test("a build deletes what a killed one left beside its output, and no file of the user", () => {
	const directory = temporaryDirectory();
	const output = path.join(directory, "app");
	const module = (file: string) =>
		JSON.stringify(path.resolve(import.meta.dirname, "../../src/driver", file));
	spawnSync(process.execPath, [
		"--input-type=module",
		"--eval",
		`import { destinationOf } from ${module("destination.ts")};
import { Trace } from ${module("trace.ts")};
const trace = new Trace();
destinationOf(${JSON.stringify(output)}, trace).stage(trace);
process.kill(process.pid, "SIGKILL");`,
	]);
	const [left] = readdirSync(directory).filter((name) => name.endsWith("-staging"));
	const kept = [".app.20250101.backup", ".app.1.staging"];
	for (const name of kept) mkdirSync(path.join(directory, name));
	const trace = new Trace();
	const staging = path.basename(destinationOf(output, trace).stage(trace));
	expect(left).toBeDefined();
	expect(readdirSync(directory)).toEqual(expect.arrayContaining([...kept, staging]));
	expect(readdirSync(directory)).not.toContain(left);
});

test("a session follows the share of the machine that its command gives it", async () => {
	const session = new BuildSession();
	const policyWith = (builds: number) => {
		const { schedule } = sharedPolicy(builds, 8);
		const options = { schedule, store: temporaryDirectory(), persistence: "full" };
		return { schedule, used: session.scheduler(options as BuildOptions).policy };
	};
	for (const builds of [1, 4, 2]) {
		const { schedule, used } = policyWith(builds);
		expect(used).toEqual(schedule);
	}
	await session.close();
});

test("a session refuses a runtime that replaced the one it started with", () => {
	const session = new BuildSession();
	session.keepsRuntime("/app/pack.json", "first");
	session.keepsRuntime("/app/pack.json", "first");
	expect(() => session.keepsRuntime("/app/pack.json", "second")).toThrow(
		"replaced by another runtime since this command started",
	);
});

test("a build that fails outside a job ends with every job it started answered", async () => {
	const target = sourceProject({
		"main.js":
			'import { tide } from "./tide.js";\nimport { gate } from "./section/gate.js";\nconsole.log(tide(), gate());\n',
		"tide.js": "export const tide = () => 2;\n",
		"section/package.json": '{ "type": "module" }\n',
		"section/gate.js": "export const gate = () => 3;\n",
	});
	const session = new BuildSession();
	onTestFinished(() => session.close());
	const options: BuildOptions = {
		entry: target.graph.entry,
		output: target.output,
		store: target.store,
		product: "portable",
		persistence: "full",
		schedule: { helpers: 1, coordinatorCompiles: false, spawn: "eager" },
	};
	const save = (file: string, text: string) =>
		writeFileSync(path.join(target.graph.root, file), text);
	await build(options, new Trace(), session);
	save("tide.js", "export const tide = () => 4;\n");
	save("section/package.json", "{");
	const failed = new Trace();
	await expect(build(options, failed, session)).rejects.toThrow("package.json");
	expect(failed.counters.jobs).toBeGreaterThan(0);
	expect(failed.jobs).toHaveLength(failed.counters.jobs);
});
