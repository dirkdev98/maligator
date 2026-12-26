import { spawnSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { WatchProcess } from "../../bench/poc/scaling/harness.ts";
import { SOURCE_NODE_MODULES } from "../../contracts/runtime/host-modules.ts";
import { locatePack } from "../../src/application-build.ts";
import type { EvalPolicy } from "../../src/build-config-values.ts";
import type { Diagnostic } from "../../src/compiler/diagnostics.ts";
import { build as buildProduct } from "../../src/driver/build.ts";
import { readPackManifest } from "../../src/driver/pack.ts";
import type { JobSpan } from "../../src/driver/trace.ts";
import { developmentInstallation } from "../../src/installation-node.ts";
import { prepareRunner } from "../../src/runtime-pack/runner.ts";
import {
	RUNTIME_COMPILER_SYMBOLS,
	runtimeCompilerSymbols,
} from "../helpers/native-symbols.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	DRIVER_HOSTS,
	driverFor,
	executableDigest,
	exited,
	hostTarget,
	outputs,
	prepareHostEvalPack,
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
const MISSING_COMPONENT = "is a runtime pack without the runtime compiler component";
const BLOCK_FUNCTION = "if (true) { function Function(x) { return x + 1; } }";
/** Reads a parameter, a capture and an own property on both sides of a direct eval. */
const EXPOSED = `function exposed(x, code) {
	const own = { value: x }
	const read = () => [x, typeof x]
	const before = [x + 1, own.value, read()]
	eval(code)
	return [before, x + 1, own.value, typeof x, read()]
}
for (const code of ["x = 'changed'", "own.value = 'changed'", "var own = 1", "0"]) {
	try { console.log(exposed(7, code)) } catch (error) { console.log(error.name) }
}
`;
const CASE_1 = `const run = (0, eval);
try {
	console.log(run("1; if (true) { 6 * 7 }"));
} catch (error) {
	console.log(error.name);
}
`;
/**
 * The nine runtime eval cases, each a CommonJS module, whose function code is sloppy
 * as a Script's is. `visible` marks a direct call of the global eval or Function,
 * which `"compile-check"` rejects; an alias or a parameter named eval is not one.
 * `output` is what Node prints for the case.
 */
const EV_CASES = [
	{
		name: "case-1",
		visible: false,
		output: "42 true\ntrue\n",
		source: `const run = (0, eval)
console.log(run("1; if (true) { 6 * 7 }"), run("var __empty") === undefined)
const o = { toString() { throw 1 } }
console.log(run(o) === o)
`,
	},
	{
		name: "case-2",
		visible: true,
		output: "[2,2,8,8]\n",
		source: `globalThis.__mg = 8
function choose() {
  let __mg = 1
  const other = eval
  return [(eval)("++__mg"), __mg, other("__mg"), eval?.("__mg")]
}
console.log(JSON.stringify(choose()))
delete globalThis.__mg
`,
	},
	{
		name: "case-3",
		visible: false,
		output: "5 ordinary-x\n",
		source: `function invoke(eval) {
  let x = 5
  return eval("x")
}
console.log(invoke(globalThis.eval), invoke(s => "ordinary-" + s))
`,
	},
	{
		name: "case-4",
		visible: true,
		output: "3 10 4 4\n",
		source: `function make(v) {
  let x = v
  const inc = eval("() => ++x")
  return [inc, () => x]
}
const [a, read] = make(2)
const [b] = make(9)
console.log(a(), b(), a(), read())
`,
	},
	{
		name: "case-5",
		visible: true,
		output: '[[4,"undefined"],"undefined"]\n',
		source: `function sloppy() {
  eval("var a = 4; let b = 5")
  return [a, typeof b]
}
function strict() {
  "use strict"
  eval("var a = 4")
  return typeof a
}
console.log(JSON.stringify([sloppy(), strict()]))
`,
	},
	{
		name: "case-6",
		visible: true,
		output: "9\n",
		source: `class Base { value() { return 7 } }
class C extends Base {
  #n = 2
  read() { return eval("super.value() + this.#n") }
}
console.log(new C().read())
`,
	},
	{
		name: "case-7",
		visible: true,
		output: "SyntaxError 3\n",
		source: `let n = 0
for (let i = 0; i < 3; i++) eval("n++")
try { eval("n++; let x; let x") } catch (e) { console.log(e.name, n) }
`,
	},
	{
		name: "case-8",
		visible: true,
		output: "15 true true\n",
		source: `globalThis.__mg = 12
function build() {
  let __mg = 2
  return Function("p", "return p + __mg")
}
const a = build(), b = build()
console.log(a(3), a !== b, a.prototype !== b.prototype)
delete globalThis.__mg
`,
	},
	{
		name: "case-9",
		visible: true,
		output: "x|return x|x|return x\n",
		source: `const log = []
const mark = s => ({ toString() { log.push(s); return s } })
for (let i = 0; i < 2; i++) Function(mark("x"), mark("return x"))
console.log(log.join("|"))
`,
	},
] as const;

/** Runs every case, so a case that throws reports its error and the next one still runs. */
const EV_CASES_MAIN = `for (const [name, load] of [
${EV_CASES.map(({ name }) => `	[${JSON.stringify(name)}, () => require(${JSON.stringify(`./${name}.cjs`)})],`).join("\n")}
]) {
	try { load(); } catch (error) { console.log(name, error.name); }
}
`;

function evCasesProject(): Project {
	const project = sourceProject({
		"main.cjs": EV_CASES_MAIN,
		...Object.fromEntries(EV_CASES.map(({ name, source }) => [`${name}.cjs`, source])),
	});
	return {
		...project,
		graph: { ...project.graph, entry: path.join(project.graph.root, "main.cjs") },
	};
}

/** The pack the product selects for `engine` on this host, through the checkout's installation. */
function productPack(engine: { eval: EvalPolicy; realms?: boolean }): Promise<string> {
	const { MALIGATOR_RUNTIME_PACK: _override, ...environment } = process.env;
	return locatePack(
		{
			environment,
			projectRoot: process.cwd(),
			runtimePack: developmentInstallation(path.resolve(import.meta.dirname, "../../src"))
				.runtimePack,
			report() {},
		},
		hostTarget!,
		engine,
	);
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
		let evalPack: string;
		let runner: string;
		let driver: string | undefined;
		beforeAll(() => {
			pack = preparedPack();
			packIdentity = readPackManifest(pack).identity;
			evalPack = prepareHostEvalPack();
			({ runner } = prepareRunner(evalPack));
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
			async () => {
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
				expect(await runtimeCompilerSymbols(target.output)).toEqual([]);
				expect(outputs(target).product).toBe("EvalError\n");

				writeConfig(config, "compile-check");
				const checked = run(component);
				expect(checked.status, checked.stderr).toBe(0);
				expect(executableDigest(target)).toBe(disabled);

				writeConfig(config, true);
				const enabled = run(component);
				expect(enabled.status, enabled.stderr).toBe(0);
				expect(await runtimeCompilerSymbols(target.output)).toEqual(
					RUNTIME_COMPILER_SYMBOLS,
				);
				expect(outputs(target)).toEqual({ product: "42\n", node: "42\n" });

				writeConfig(config, false);
				const withoutComponent = run(plain);
				expect(withoutComponent.status, withoutComponent.stderr).toBe(0);
				expect(executableDigest(target)).toBe(disabled);
			},
			20 * 60_000,
		);

		test("an eval-enabled portable image takes the runtime compiler from --pack, as the build API does", async () => {
			const target = sourceProject({ "main.js": CASE_1 });
			const config = path.join(target.graph.root, "maligator.build.ts");
			writeConfig(config, true);
			const cli = build(
				target,
				evalPack,
				["--product", "portable", "--realms", "--config", config, "--workers", "0"],
				driver,
			);
			expect(cli.status, cli.stderr).toBe(0);
			const image = path.join(target.root, "api.image");
			await buildProduct({
				entry: target.graph.entry,
				output: image,
				product: "portable",
				pack: evalPack,
				realms: true,
				config,
				store: path.join(target.root, "api-store"),
				schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
				persistence: "off",
			});
			for (const output of [target.output, image]) {
				const result = spawnSync(runner, [output], { encoding: "utf8" });
				expect(result.status, result.stderr).toBe(0);
				expect(result.stdout).toBe("42\n");
			}
		});

		test("a direct eval changes what the reads after it see, natively and portably", () => {
			const target = sourceProject({ "main.cjs": EXPOSED });
			const entry = path.join(target.graph.root, "main.cjs");
			const config = path.join(target.graph.root, "maligator.build.ts");
			writeConfig(config, true);
			const project = { ...target, graph: { ...target.graph, entry } };
			const compile = (output: string, args: ReadonlyArray<string>) => {
				const built = build(
					{ ...project, output },
					evalPack,
					[...args, "--realms", "--config", config, "--workers", "0"],
					driver,
				);
				expect(built.status, built.stderr).toBe(0);
				return output;
			};
			const native = compile(target.output, []);
			const precise = compile(`${target.output}-precise`, ["--precise-roots"]);
			const image = compile(`${target.output}.image`, ["--product", "portable"]);
			// The runtime compiler allocates too much to collect at every allocation.
			const env = { ...process.env, MAL_GC_STRESS: "1000", MAL_GC_VERIFY: "1" };
			const run = (command: string, args: ReadonlyArray<string>) => {
				const result = spawnSync(command, args, { encoding: "utf8", env });
				expect(result.status, result.stderr).toBe(0);
				expect(result.stderr).toBe("");
				return result.stdout;
			};
			const node = run(process.execPath, [entry]);
			expect({
				native: run(native, []),
				precise: run(precise, []),
				portable: run(runner, [image]),
			}).toEqual({ native: node, precise: node, portable: node });
		});

		if (host === "native") {
			test("the compiled driver is eval-free", async () => {
				expect(driver).toBeDefined();
				expect(await runtimeCompilerSymbols(driver!)).toEqual([]);
			});
		}

		test(
			"the nine eval cases run, fail at run time or fail the build as the configured policy says",
			async () => {
				const target = evCasesProject();
				const config = path.join(target.graph.root, "maligator.build.ts");
				const run = (pack: string) =>
					build(target, pack, ["--config", config, "--workers", "0"], driver);

				writeConfig(config, false);
				const off = run(await productPack({ eval: false }));
				expect(off.status, off.stderr).toBe(0);
				expect(await runtimeCompilerSymbols(target.output)).toEqual([]);
				expect(outputs(target).product).toBe(
					EV_CASES.map(({ name }) => `${name} EvalError\n`).join(""),
				);

				writeConfig(config, "compile-check");
				const checked = run(await productPack({ eval: "compile-check" }));
				expect(checked.status).toBe(1);
				const rejected = new Set(
					[
						...checked.stderr.matchAll(
							/(case-\d)\.cjs:\d+:\d+: .*engine\.eval is "compile-check"/g,
						),
					].map((match) => match[1]),
				);
				expect([...rejected].sort()).toEqual(
					EV_CASES.filter(({ visible }) => visible).map(({ name }) => name),
				);

				writeConfig(config, true);
				const enabled = run(await productPack({ eval: true }));
				expect(enabled.status, enabled.stderr).toBe(0);
				expect(await runtimeCompilerSymbols(target.output)).toEqual(
					RUNTIME_COMPILER_SYMBOLS,
				);
				const expected = EV_CASES.map(({ output }) => output).join("");
				expect(outputs(target)).toEqual({ product: expected, node: expected });
			},
			30 * 60_000,
		);

		test(
			"an eval-enabled program loads a source built-in it does not import without compiling it",
			async () => {
				const target = sourceProject({
					"main.js": [
						"const key = process.argv[2];",
						"console.log(typeof process.getBuiltinModule(key).describe, typeof (await import(key)).describe);",
						"",
					].join("\n"),
				});
				const config = path.join(target.graph.root, "maligator.build.ts");
				writeConfig(config, true);
				const result = build(
					target,
					await productPack({ eval: true }),
					["--config", config, "--workers", "0"],
					driver,
				);
				expect(result.status, result.stderr).toBe(0);
				const builtins = [...SOURCE_NODE_MODULES.values()].map((source) => `${source}#`);
				expect(
					result.trace?.families
						.map(({ id }) => id)
						.filter((id) => builtins.some((builtin) => id.includes(builtin))),
				).toEqual([]);
				expect(outputs(target, ["node:test"])).toEqual({
					product: "function function\n",
					node: "function function\n",
				});
			},
			30 * 60_000,
		);

		test("code compiled at run time imports the only module of a program, however it was built", () => {
			const alone = `console.log("ran");
eval("import('./main.js')").then(
	(namespace) => console.log(Object.keys(namespace).join()),
	(error) => console.log(error.code),
);
export const x = 1;
`;
			const target = sourceProject({
				"main.js": `${alone}import "./side.js";\n`,
				"side.js": 'console.log("side");\n',
			});
			const config = path.join(target.root, "maligator.build.ts");
			writeConfig(config, true);
			const run = (project: Project, ...args: Array<string>) => {
				const result = build(
					project,
					evalPack,
					["--config", config, "--realms", ...args],
					driver,
				);
				expect(result.status, result.stderr).toBe(0);
				const { product, node } = outputs(project);
				expect(product).toBe(node);
				return readFileSync(project.output);
			};
			run(target);
			writeFileSync(target.graph.entry, alone);
			const edited = run(target);
			for (const args of [["--workers", "0", "--persist", "off"], []])
				expect(run(cleanCopy(target), ...args).equals(edited), args.join(" ")).toBe(true);
		});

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
