import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect } from "vitest";
import { build } from "../../src/driver/build.ts";
import type { BuildOptions } from "../../src/driver/build.ts";
import { automaticPolicy } from "../../src/driver/pool.ts";
import { prepareRunner, runnerForImage } from "../../src/runtime-pack/runner.ts";
import { buildsNarrow, buildsNative, preparedPack } from "../poc/support.ts";
import { repositoryRoot } from "./program.ts";

/**
 * Register allocation checked against a spill-only frame: each fixture compiles to a
 * native executable with allocated registers, one that keeps every value in its frame
 * slot, one with forced loop homes, and on arm64 two with x64's register pressure.
 * A portable image exercises the verified plan without native code. These products
 * agree with Node on output and process termination.
 */

const INPUTS = [["7"], ["0"], ["-3"], ["2.5"], ["2147483647"], ["abc"], []];
// Only a program that hangs, such as one with a miscompiled loop, should reach this. Under
// collector stress a correct one takes seconds of processor time, and on a shared CI
// machine several times that on the clock.
export const RUN_TIMEOUT_MS = 60_000;

const scratch: Array<string> = [];
export let pack = "";
export let runners: ReturnType<typeof prepareRunner>;

/** Each file registers its own hooks because the full-only workers reuse modules. */
export function setupAllocationTests(): void {
	if (!buildsNative) return;
	const audit = process.env.MAL_VERIFY_LOOP_HOMES;
	beforeAll(() => {
		process.env.MAL_VERIFY_LOOP_HOMES = "1";
		pack = preparedPack();
		runners = prepareRunner(pack);
	}, 30 * 60_000);
	afterAll(() => {
		if (audit === undefined) delete process.env.MAL_VERIFY_LOOP_HOMES;
		else process.env.MAL_VERIFY_LOOP_HOMES = audit;
		for (const directory of scratch.splice(0))
			rmSync(directory, { recursive: true, force: true });
	});
}

export function workspace(
	source: string | Record<string, string>,
	entryName = "main.js",
) {
	const root = mkdtempSync(path.join(tmpdir(), "mal-allocation-"));
	scratch.push(root);
	mkdirSync(path.join(root, "source"));
	const entry = path.join(root, "source", entryName);
	writeFileSync(path.join(root, "source", "package.json"), '{ "type": "module" }\n');
	const files = typeof source === "string" ? { [entryName]: source } : source;
	for (const [name, text] of Object.entries(files)) {
		const file = path.join(root, "source", name);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, text);
	}
	return { root, entry, store: path.join(root, "store") };
}

export type Workspace = ReturnType<typeof workspace>;
type FixtureBuildOptions = BuildOptions & { readonly output: string };

/** Reuse the compiler in the Vitest fork, with a fresh build session per product. */
export async function buildFixtureProducts(
	builds: ReadonlyArray<FixtureBuildOptions>,
): Promise<void> {
	for (const options of builds) {
		try {
			await build(options);
		} catch (error) {
			throw new Error(`building ${options.output} failed`, { cause: error });
		}
	}
}

/** Reopen the store in a fresh process for tests that exercise persisted state. */
export function buildFixtureProductsAfterRestart(
	builds: ReadonlyArray<FixtureBuildOptions>,
): void {
	const module = (name: string) =>
		JSON.stringify(pathToFileURL(path.join(repositoryRoot, "src/driver", name)).href);
	const source = `
import { readFileSync } from "node:fs";
import { enableDriverCompileCache } from ${module("compile-cache.ts")};
enableDriverCompileCache();
const { build } = await import(${module("build.ts")});
for (const options of JSON.parse(readFileSync(0, "utf8"))) {
  try {
    await build(options);
  } catch (error) {
    throw new Error(\`building \${options.output} failed\`, { cause: error });
  }
}
`;
	// File-backed compiler helpers inherit flags and reject an explicit eval input mode.
	const built = spawnSync(process.execPath, ["--eval", source], {
		encoding: "utf8",
		input: JSON.stringify(builds),
	});
	expect(built.status, built.stderr).toBe(0);
}

export function run(
	command: string,
	args: ReadonlyArray<string>,
	env?: NodeJS.ProcessEnv,
) {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		timeout: RUN_TIMEOUT_MS,
		...(env && { env: { ...process.env, ...env } }),
	});
	return { stdout: result.stdout, status: result.status, signal: result.signal };
}

export function fixtureOptions(space: Workspace, preciseRoots = false) {
	return {
		entry: space.entry,
		store: space.store,
		persistence: "full",
		schedule: automaticPolicy(),
		...(preciseRoots ? { preciseRoots: true as const } : {}),
	} as const;
}

function nativeAllocationProducts(
	space: Workspace,
	runtimePack = pack,
	preciseRoots = false,
) {
	const native = {
		...fixtureOptions(space, preciseRoots),
		product: "native",
		pack: runtimePack,
	} as const;
	return [
		{ ...native, output: path.join(space.root, "allocated") },
		{ ...native, output: path.join(space.root, "spill-only"), allocation: "spill-only" },
	] as const;
}

export function portableProduct(
	space: Workspace,
	preciseRoots = false,
	primordials?: BuildOptions["primordials"],
) {
	return {
		...fixtureOptions(space, preciseRoots),
		product: "portable",
		output: path.join(space.root, "app.image"),
		...(primordials === undefined ? {} : { primordials }),
	} satisfies FixtureBuildOptions;
}

export async function buildNative(space: Workspace, output: string) {
	await buildFixtureProducts([
		{ ...fixtureOptions(space), product: "native", pack, output },
	]);
	return output;
}

export function buildNativeAfterRestart(space: Workspace, output: string): string {
	buildFixtureProductsAfterRestart([
		{ ...fixtureOptions(space), product: "native", pack, output },
	]);
	return output;
}

export async function buildPortable(space: Workspace) {
	const image = portableProduct(space);
	await buildFixtureProducts([image]);
	return image.output;
}

export async function buildNativeAndPortable(
	source: string | Record<string, string>,
	entry?: string,
) {
	const space = workspace(source, entry);
	const [allocated, spillOnly] = nativeAllocationProducts(space);
	const image = portableProduct(space);
	await buildFixtureProducts([allocated, spillOnly, image]);
	return {
		space,
		allocated: allocated.output,
		spillOnly: spillOnly.output,
		image: image.output,
	};
}

export function buildAll(
	source: string | Record<string, string>,
	entry?: string,
	mutablePack?: string,
	preciseRoots = false,
) {
	return buildProducts(workspace(source, entry), mutablePack, preciseRoots);
}

/** Different backend and allocation modes of one fixture share a store. */
async function buildProducts(
	space: Workspace,
	mutablePack?: string,
	preciseRoots = false,
) {
	const [allocated, spillOnly] = nativeAllocationProducts(
		space,
		mutablePack ?? pack,
		preciseRoots,
	);
	const loopHomes = path.join(space.root, "loop-homes");
	const products: Array<FixtureBuildOptions> = [
		allocated,
		spillOnly,
		{
			...allocated,
			output: loopHomes,
			allocation: "loop-homes",
			persistence: "off",
			schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
		},
	];
	const narrow = buildsNarrow
		? {
				narrow: path.join(space.root, "narrow"),
				narrowSpillOnly: path.join(space.root, "narrow-spill-only"),
			}
		: undefined;
	if (narrow !== undefined) {
		const common = {
			...allocated,
			persistence: "off",
			schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
		} as const;
		products.push(
			{ ...common, output: narrow.narrow, allocation: "narrow" },
			{ ...common, output: narrow.narrowSpillOnly, allocation: "narrow-spill-only" },
		);
	}
	const image = portableProduct(
		space,
		preciseRoots,
		mutablePack === undefined ? undefined : "mutable",
	);
	products.push(image);
	await buildFixtureProducts(products);
	return {
		space,
		allocated: allocated.output,
		spillOnly: spillOnly.output,
		loopHomes,
		...narrow,
		image: image.output,
	};
}

export async function agreeWithNode(
	source: string | Record<string, string>,
	env?: NodeJS.ProcessEnv | Array<NodeJS.ProcessEnv | undefined>,
	inputs: ReadonlyArray<ReadonlyArray<string>> = INPUTS,
	entry?: string,
	preciseRoots = false,
	nodeFlags: ReadonlyArray<string> = [],
) {
	const built = await buildAll(source, entry, undefined, preciseRoots);
	compareWithNode(built, env, inputs, (args) =>
		run(process.execPath, [...nodeFlags, built.space.entry, ...args]),
	);
}

export async function agreeWithNodeInBothRootModes(
	source: string | Record<string, string>,
	conservativeInputs: ReadonlyArray<ReadonlyArray<string>>,
	preciseInputs: ReadonlyArray<ReadonlyArray<string>>,
	stress: NodeJS.ProcessEnv,
	entry?: string,
	stressConservative = false,
) {
	const space = workspace(source, entry);
	const references = new Map<string, ReturnType<typeof run>>();
	const node = (args: ReadonlyArray<string>) => {
		const key = JSON.stringify(args);
		const expected = references.get(key) ?? run(process.execPath, [space.entry, ...args]);
		references.set(key, expected);
		return expected;
	};
	compareWithNode(
		await buildProducts(space),
		stressConservative ? [undefined, stress] : undefined,
		conservativeInputs,
		node,
	);
	compareWithNode(
		await buildProducts(space, undefined, true),
		stress,
		preciseInputs,
		node,
	);
}

export function compareWithNode(
	{ space, image, ...executables }: Awaited<ReturnType<typeof buildAll>>,
	env?: NodeJS.ProcessEnv | Array<NodeJS.ProcessEnv | undefined>,
	inputs: ReadonlyArray<ReadonlyArray<string>> = INPUTS,
	node = (args: ReadonlyArray<string>) => run(process.execPath, [space.entry, ...args]),
) {
	const runner = runnerForImage(runners, readFileSync(image));
	const environments = Array.isArray(env) ? env : [env];
	for (const args of inputs) {
		const expected = node(args);
		// A program that hangs is stopped in Node and in the products, which then agree.
		expect(expected.signal, `Node ${args.join(" ")}`).not.toBe("SIGTERM");
		for (const environment of environments) {
			const label = `${args.join(" ")} ${JSON.stringify(environment) ?? "default environment"}`;
			for (const [mode, executable] of Object.entries(executables))
				expect(run(executable, args, environment), `${mode} ${label}`).toEqual(expected);
			expect(run(runner, [image, ...args], environment), `portable ${label}`).toEqual(
				expected,
			);
		}
	}
}

export function report(command: string, args: ReadonlyArray<string>) {
	const { status, stdout, stderr } = spawnSync(command, args, {
		encoding: "utf8",
		timeout: RUN_TIMEOUT_MS,
	});
	return { status, stdout, stderr };
}

/** Runs each product once, keeping the status and both streams of a failing program. */
export function runProducts({
	space: _,
	image,
	...executables
}: Awaited<ReturnType<typeof buildAll>>) {
	const products = Object.entries(executables).map(
		([mode, executable]) => [mode, report(executable, [])] as const,
	);
	return {
		...Object.fromEntries(products),
		reference: report(runnerForImage(runners, readFileSync(image)), [image]),
	};
}

/** Uses of an object by a name that the compiled code only has as a value. */
export const propertyQueries = `const n = +process.argv[2]
const read = (object, name) => object[name]
const has = (object, name) => name in object
const owns = (object, name) => Object.hasOwn(object, name)
const write = (object, name, value) => { object[name] = value; return object }
const attempt = (run) => { try { return run() } catch (error) { return error.name } }
const listed = (object) => { const seen = []; for (const name of Object.keys(object)) seen.push(name, object[name]); return seen }
const walked = (object) => { const seen = []; for (const name in object) seen.push(name, object[name]); return seen }
const named = (object) => { const seen = []; for (const name in object) if (Object.hasOwn(object, name)) seen.push(name); return seen }
const twice = (run) => { run(); run(); return run() }
const about = (object, name) => twice(() => [read(object, name), has(object, name), owns(object, name)])
const all = (object) => twice(() => [listed(object), walked(object), named(object), Object.keys(object), Object.entries(object)])
`;
