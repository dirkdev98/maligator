import { spawnSync } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { WatchProcess } from "../../bench/poc/scaling/harness.ts";
import type { EvalPolicy } from "../../src/build-config-values.ts";
import type { Diagnostic } from "../../src/compiler/diagnostics.ts";
import { readPackManifest } from "../../src/driver/pack.ts";
import type { JobSpan } from "../../src/driver/trace.ts";
import {
	build,
	buildsNative,
	DRIVER_HOSTS,
	driverFor,
	executableDigest,
	exited,
	hostTarget,
	outputs,
	prepareHostPack,
	preparedPack,
	recordFiles,
	removeProjects,
	sourceProject,
	startBuild,
	stopped,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

const DORMANT_SITE = {
	"main.js": 'import "./child.js"; console.log("ready");',
	"child.js": 'if (false) eval("2 + 3");',
};
const RUNTIME_GATE = `
const indirect = eval;
const object = { eval(value) { return value + 1; } };
console.log(object.eval(4));
for (const compile of [
	() => indirect("2 + 3"),
	() => (function* () {}).constructor("yield 5"),
	() => (async function () {}).constructor("return 5"),
	() => (async function* () {}).constructor("yield 5"),
]) {
	try { compile(); } catch (error) { console.log(error.name); }
}
`;
const DISABLED_OUTPUT = "5\nEvalError\nEvalError\nEvalError\nEvalError\n";
const STATIC_DIAGNOSTIC = 'engine.eval is "compile-check": eval';
const MISSING_COMPONENT = "does not provide a compatible runtime compiler component";
const BLOCK_FUNCTION = "if (true) { function Function(x) { return x + 1; } }";
const CASE_1 = `const run = (0, eval);
try {
	console.log(run("1; if (true) { 6 * 7 }"));
} catch (error) {
	console.log(error.name);
}
`;
/** Symbols only the runtime compiler component defines. */
const COMPONENT_SYMBOLS = ["_mal_poc_installer_eval", "_mal_portable_plan_load"];

function componentSymbols(target: Project): Array<string> {
	const symbols = spawnSync("nm", ["-gj", target.output], { encoding: "utf8" });
	if (symbols.status !== 0) throw new Error(symbols.stderr);
	const defined = new Set(symbols.stdout.split("\n"));
	return COMPONENT_SYMBOLS.filter((symbol) => defined.has(symbol));
}

function writeConfig(file: string, evalPolicy?: EvalPolicy, regexp = true): void {
	const pending = `${file}.next`;
	writeFileSync(
		pending,
		`export default ${JSON.stringify({ engine: { eval: evalPolicy, regexp } })};\n`,
	);
	renameSync(pending, file);
}

describe.skipIf(!buildsNative).each(DRIVER_HOSTS)(
	"eval policy on the %s host",
	(host) => {
		let pack: string;
		let packIdentity: string;
		let driver: string | undefined;
		beforeAll(() => {
			pack = preparedPack();
			packIdentity = readPackManifest(pack).identity;
			driver = driverFor(host, pack);
		}, 30 * 60_000);

		test.each([
			{ name: "Function", nested: false },
			{ name: "eval", nested: false },
			{ name: "Function", nested: true },
			{ name: "eval", nested: true },
		])(
			"accepts sloppy CommonJS block function $name (nested = $nested)",
			({ name, nested }) => {
				const body = `${BLOCK_FUNCTION.replace("Function", name)} console.log(${name}(6));`;
				const target = sourceProject({
					"main.js": 'import "./block.cjs";',
					"block.cjs": nested ? `function run() { ${body} } run();` : body,
				});
				const config = path.join(target.graph.root, "maligator.build.ts");
				writeConfig(config, "compile-check");
				const result = build(
					target,
					pack,
					["--config", config, "--workers", "0"],
					driver,
				);
				expect(result.status, result.stderr).toBe(0);
				expect(outputs(target)).toEqual({ product: "7\n", node: "7\n" });
			},
		);

		test("reports the global call outside a strict CommonJS block function's scope", () => {
			const target = sourceProject({
				"main.js": 'import "./block.cjs";',
				"block.cjs": `"use strict"; ${BLOCK_FUNCTION} console.log(Function(6));`,
			});
			const config = path.join(target.graph.root, "maligator.build.ts");
			writeConfig(config, "compile-check");
			const result = build(target, pack, ["--config", config, "--workers", "0"], driver);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain('engine.eval is "compile-check": Function');
		});

		test("a previously successful build cannot bypass compile-check or enable runtime compilation", () => {
			const target = sourceProject(DORMANT_SITE);
			const config = path.join(target.graph.root, "maligator.build.ts");
			const run = () =>
				build(
					target,
					pack,
					["--config", config, "--workers", "2", "--perturb", "41"],
					driver,
				);
			writeConfig(config, false);
			const off = run();
			expect(off.status, off.stderr).toBe(0);
			expect(off.trace?.details.runtimePack).toBe(packIdentity);
			const published = executableDigest(target);

			writeConfig(config, "compile-check");
			const checked = run();
			expect(checked.status).toBe(1);
			expect(checked.stderr).toContain(STATIC_DIAGNOSTIC);
			expect(checked.trace?.details.runtimePack).toBe(packIdentity);
			const worker = checked.trace?.jobs.find(
				(job) => job.type === "compile" && job.module === "child.js",
			);
			expect(worker?.evalPolicy).toBe("compile-check");
			expect(worker?.participant).toBeGreaterThan(0);
			expect(checked.trace?.counters.recordWrites).toBe(0);
			expect(executableDigest(target)).toBe(published);

			writeConfig(config, true);
			const enabled = run();
			expect(enabled.status).toBe(1);
			expect(enabled.stderr).toContain(MISSING_COMPONENT);
			expect(enabled.trace?.details.runtimePack).toBe(packIdentity);
			expect(enabled.trace?.jobs).toEqual([]);
			expect(executableDigest(target)).toBe(published);

			writeConfig(config, false);
			const restored = run();
			expect(restored.status, restored.stderr).toBe(0);
			expect(restored.trace?.mode).toBe("unchanged");
			expect(restored.trace?.jobs).toEqual([]);
			expect(restored.trace?.counters.linkJobs).toBe(0);
			expect(outputs(target).product).toBe("ready\n");
		});

		test("compile-check has separate records and uses the same disabled executable", () => {
			const target = sourceProject({ "main.js": RUNTIME_GATE });
			const config = path.join(target.graph.root, "maligator.build.ts");
			const run = (...args: Array<string>) =>
				build(target, pack, ["--config", config, ...args], driver);

			writeConfig(config);
			const before = run("--workers", "0");
			expect(before.status, before.stderr).toBe(0);
			expect(before.trace?.details.evalPolicy).toBe(false);
			const disabled = executableDigest(target);
			const moduleKeys = recordFiles(target.store, "module").map(({ file }) => file);

			writeConfig(config, "compile-check");
			const checked = run("--workers", "2", "--perturb", "89");
			expect(checked.status, checked.stderr).toBe(0);
			expect(checked.trace?.details.runtimePack).toBe(before.trace?.details.runtimePack);
			expect(checked.trace?.counters.parses).toBeGreaterThan(0);
			expect(checked.trace?.counters.portableEmissions).toBe(0);
			expect(
				recordFiles(target.store, "module").some(
					({ file }) => !moduleKeys.includes(file),
				),
			).toBe(true);
			expect(executableDigest(target)).toBe(disabled);
			expect(outputs(target).product).toBe(DISABLED_OUTPUT);

			const warm = run("--workers", "0");
			expect(warm.status, warm.stderr).toBe(0);
			expect(warm.trace?.mode).toBe("unchanged");
			expect(warm.trace?.counters.bodyOpens).toBe(0);
			expect(warm.trace?.counters.workerLaunches).toBe(0);
			expect(warm.trace?.counters.linkJobs).toBe(0);
		});

		test.skipIf(hostTarget !== "aarch64-apple-darwin")(
			"only an eval-enabled build links the pack's runtime compiler component",
			() => {
				const component = prepareHostPack({
					realmsEnabled: true,
					runtimeCompiler: true,
				}).packJson;
				const plain = prepareHostPack({ realmsEnabled: true }).packJson;
				const target = sourceProject({ "main.js": CASE_1 });
				const config = path.join(target.graph.root, "maligator.build.ts");
				const run = (pack: string) =>
					build(target, pack, ["--config", config, "--realms", "--workers", "0"], driver);

				writeConfig(config, false);
				const off = run(component);
				expect(off.status, off.stderr).toBe(0);
				const disabled = executableDigest(target);
				expect(componentSymbols(target)).toEqual([]);
				expect(outputs(target).product).toBe("EvalError\n");

				writeConfig(config, "compile-check");
				const checked = run(component);
				expect(checked.status, checked.stderr).toBe(0);
				expect(executableDigest(target)).toBe(disabled);

				writeConfig(config, true);
				const enabled = run(component);
				expect(enabled.status, enabled.stderr).toBe(0);
				expect(componentSymbols(target)).toEqual(COMPONENT_SYMBOLS);
				expect(outputs(target)).toEqual({ product: "42\n", node: "42\n" });

				writeConfig(config, false);
				const withoutComponent = run(plain);
				expect(withoutComponent.status, withoutComponent.stderr).toBe(0);
				expect(executableDigest(target)).toBe(disabled);
			},
			20 * 60_000,
		);

		test("runtime compilation requires RegExp in the requested engine", () => {
			const target = sourceProject(DORMANT_SITE);
			const config = path.join(target.graph.root, "maligator.build.ts");
			writeConfig(config, true, false);
			const result = build(target, pack, ["--config", config, "--workers", "0"], driver);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("needs the RegExp engine");
		});

		test("cancelling a compile-check job preserves the previous executable and reusable records", async () => {
			const target = sourceProject({ "main.js": 'console.log("previous");' });
			const config = path.join(target.graph.root, "maligator.build.ts");
			const initial = build(target, pack, ["--workers", "0"], driver);
			expect(initial.status, initial.stderr).toBe(0);
			const previous = executableDigest(target);
			const records = () =>
				["module", "product"].flatMap((kind) => recordFiles(target.store, kind));
			const saved = records();

			writeFileSync(target.graph.entry, 'console.log("checked");');
			writeConfig(config, "compile-check");
			const args = ["--config", config, "--workers", "1"];
			const { child } = startBuild(
				target,
				pack,
				[...args, "--fault", "stop-in-dispatch"],
				driver,
			);
			try {
				await stopped(child, 10_000);
			} finally {
				child.kill("SIGKILL");
				await exited(child);
			}
			expect(child.signalCode).toBe("SIGKILL");
			expect(executableDigest(target)).toBe(previous);
			expect(records()).toEqual(saved);

			const following = build(target, pack, args, driver);
			expect(following.status, following.stderr).toBe(0);
			expect(following.trace?.counters.parses).toBeGreaterThan(0);
			expect(outputs(target).product).toBe("checked\n");
		});

		test("watch rechecks a policy edit even after losing its file notification", async () => {
			const target = sourceProject(DORMANT_SITE);
			const file = path.join(target.graph.root, "maligator.build.ts");
			writeConfig(file, false);
			const watcher = new WatchProcess({
				entry: target.graph.entry,
				output: target.output,
				store: target.store,
				pack,
				...(driver === undefined ? {} : { driver }),
				args: ["--config", file, "--workers", "1", "--placement", "production"],
			});
			try {
				const first = await watcher.build(0);
				expect(first.ok, watcher.stderr).toBe(true);
				const published = executableDigest(target);
				await watcher.command("drop-events");
				const change = async (policy: EvalPolicy) => {
					const after = watcher.messages.length;
					writeConfig(file, policy);
					const report = await watcher.next(
						(message) => message.type === "build" && message.evalPolicy === policy,
						after,
						10_000,
					);
					expect(report, watcher.stderr).toBeDefined();
					expect(report?.trigger?.events).toContain(file);
					expect(executableDigest(target)).toBe(published);
					return report!;
				};
				const checked = await change("compile-check");
				expect(checked.ok).toBe(false);
				expect(checked.runtimePack).toBe(packIdentity);
				const diagnostic = (
					checked.diagnostics as ReadonlyArray<Diagnostic> | undefined
				)?.find(({ file }) => file === "child.js");
				expect(diagnostic?.message).toContain(STATIC_DIAGNOSTIC);
				const worker = (checked.jobs as ReadonlyArray<JobSpan>).find(
					(job) => job.module === "child.js",
				);
				expect(worker?.evalPolicy).toBe("compile-check");
				expect(worker?.participant).toBeGreaterThan(0);

				const enabled = await change(true);
				expect(enabled.ok).toBe(false);
				expect(enabled.error).toContain(MISSING_COMPONENT);
				expect(enabled.jobs).toEqual([]);

				const recovered = await change(false);
				expect(recovered.ok).toBe(true);
				expect(recovered.mode).toBe("unchanged");
				expect(recovered.jobs).toEqual([]);
			} finally {
				await watcher.quit();
			}
		}, 40_000);
	},
);
