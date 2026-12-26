import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { ENTRY_SYMBOL } from "../../src/compiler/graph.ts";
import { PortableEngineFlag, portableImageHeader } from "../../src/compiler/portable.ts";
import { compilePackEntry } from "../../src/runtime-pack/prepare.ts";
import { prepareRunner } from "../../src/runtime-pack/runner.ts";
import {
	buildsNative,
	prepareHostPack,
	removeProjects,
	residentMemoryEnvironment,
	scratchRoot,
	sourceProject,
} from "../poc/support.ts";

const driver = path.resolve(import.meta.dirname, "../../src/driver/cli.ts");
const fixture = path.join(import.meta.dirname, "fixtures/portable-executor.c");

const entry = (label: string, offset: number) => `function helper(n) {
  if (n < 0) throw new Error("${label}");
  return n + ${offset};
}
globalThis.entry = function entry(next, n, last) {
  const box = { value: this.value + 1 };
  return typeof next === "function" ? next.call(box, last, n) + this.value : helper(n) + this.value;
};
`;

const lifetime = `let calls = 0;
function* suspended(value) {
  yield "ready";
  return value.text;
}
async function resumed(value) {
  await 0;
  return value.text;
}
globalThis.entry = function entry(choice) {
  const value = { text: "kept" };
  if (choice === 0) return () => value.text;
  if (choice === 1) return suspended(value);
  if (choice === 2) return new Error("kept");
  if (choice === 3) return resumed(value);
  return ++calls;
};
`;

const constructs = `let calls = 0;
class Probe {
  constructor() {
    this.count = ++calls;
  }
}
globalThis.entry = () => new Probe().count;
`;

afterAll(removeProjects);

function buildImage(source: string, precise: boolean) {
	const project = sourceProject({ "main.js": source });
	execFileSync(process.execPath, [
		driver,
		"build",
		project.graph.entry,
		"--product",
		"portable",
		"--workers",
		"0",
		"--persist",
		"off",
		"-o",
		project.output,
		...(precise ? ["--precise-roots"] : []),
	]);
	return { image: project.output, source: project.graph.entry };
}

function families(image: Buffer) {
	const { recordsOffset, functionCount } = portableImageHeader(image);
	let offset = recordsOffset;
	return Array.from({ length: functionCount }, () => {
		const length = image.readUInt32LE(offset);
		const symbolLength = image.readUInt32LE(offset + 52);
		const start = offset + 56;
		offset += length;
		return { start, symbol: image.toString("utf8", start, start + symbolLength) };
	});
}

function invalidImages(filename: string, root: string): Array<string> {
	const original = readFileSync(filename);
	const version = Buffer.from(original);
	version.writeUInt32LE(version.readUInt32LE(8) + 1, 8);
	const policy = Buffer.from(original);
	policy.writeUInt32LE(
		policy.readUInt32LE(12) ^ PortableEngineFlag.mutablePrimordials,
		12,
	);
	const reference = Buffer.from(original);
	const helper = families(reference).find(({ symbol }) => symbol.endsWith("$helper"));
	if (helper === undefined) throw new Error("fixture must emit a separate helper");
	reference[helper.start] = 0x78;
	return [version, policy, reference, original.subarray(0, -1)].map((bytes, index) => {
		const file = path.join(root, `invalid-${index}.image`);
		writeFileSync(file, bytes);
		return file;
	});
}

function sampleFrames(output: string): Array<string> {
	return output.split("\n").flatMap((line) => {
		const frame = /file:\/\/[^)]+\/graph\/main\.js:\d+:\d+/.exec(line)?.[0];
		return frame === undefined ? [] : [frame];
	});
}

describe.skipIf(!buildsNative)("portable plans registered into a live VM", () => {
	for (const precise of [false, true]) {
		const mode = precise ? "precise" : "conservative";
		let lifetimeImage: ReturnType<typeof buildImage> | undefined;
		const buildLifetimeImage = () => (lifetimeImage ??= buildImage(lifetime, precise));
		test(`independent families reenter and unwind with ${mode} roots`, () => {
			const root = scratchRoot();
			const a = buildImage(entry("A", 10), precise);
			const b = buildImage(entry("B", 20), precise);
			const symbolsA = families(readFileSync(a.image)).map(({ symbol }) => symbol);
			const symbolsB = families(readFileSync(b.image)).map(({ symbol }) => symbol);
			const helper = symbolsA.find((symbol) => symbol.endsWith("$helper"));
			expect(helper).toBeDefined();
			expect(symbolsA).toContain(ENTRY_SYMBOL);
			expect(symbolsB).toEqual(expect.arrayContaining([ENTRY_SYMBOL, helper]));
			const needsPath = buildImage(
				'import { basename } from "node:path"; globalThis.entry = () => basename("a/b");',
				precise,
			);
			const out = run(a.image, [
				"reentry",
				a.image,
				b.image,
				...invalidImages(b.image, root),
				needsPath.image,
			]);
			const oracle = execFileSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`await import(process.argv[1]);
				const a = globalThis.entry;
				await import(process.argv[2]);
				const b = globalThis.entry;
				try { a.call({ value: 2 }, b, -1, a); } catch (e) { console.log(e.stack); }`,
					a.source,
					b.source,
				],
				{ encoding: "utf8" },
			);
			expect(sampleFrames(oracle)).toHaveLength(4);
			expect(sampleFrames(out)).toEqual(sampleFrames(oracle));
		}, 60000);

		test(`closures, continuations and lazy stacks retain their own plans with ${mode} roots`, () => {
			const plan = buildLifetimeImage();
			const other = buildImage('globalThis.entry = () => "another plan";', precise);
			const output = run(
				plan.image,
				["lifetime", plan.image, other.image],
				residentMemoryEnvironment(),
			);
			expect(output).toMatch(/^ready\nkept\nkept\nkept\nError: kept\n/);
			const oracle = execFileSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					"await import(process.argv[1]); console.log(globalThis.entry(2).stack);",
					plan.source,
				],
				{ encoding: "utf8" },
			);
			expect(sampleFrames(oracle)).toHaveLength(1);
			expect(sampleFrames(output)).toEqual(sampleFrames(oracle));
		}, 60000);

		test(`an isolate's plan counts once until its last closure is reclaimed with ${mode} roots`, () => {
			const plan = buildLifetimeImage();
			expect(run(plan.image, ["accounting", plan.image])).toMatch(
				/^kept\nplan \d+ bytes, registration \d+ bytes\n$/,
			);
		}, 60000);

		test(`a registered plan constructs its own class in each VM with ${mode} roots`, () => {
			const plan = buildImage(constructs, precise);
			expect(run(plan.image, ["isolation", plan.image])).toBe(
				"surviving isolate called its plan\n",
			);
		}, 60000);

		test(`a shared plan survives a second VM's teardown with ${mode} roots`, () => {
			const plan = buildLifetimeImage();
			expect(run(plan.image, ["isolation", plan.image])).toBe(
				"surviving isolate called its plan\n",
			);
		}, 60000);
	}
});

let fixtureRunner: string | undefined;
function run(
	startup: string,
	args: ReadonlyArray<string>,
	environment: NodeJS.ProcessEnv = {},
): string {
	if (fixtureRunner === undefined) {
		const sanitizer =
			process.env.MAL_ASAN === "1"
				? "asan"
				: process.env.MAL_UBSAN === "1"
					? "ubsan"
					: "none";
		const pack = prepareHostPack({ sanitizer }).packJson;
		const object = path.join(scratchRoot(), "fixture.o");
		compilePackEntry(pack, fixture, object);
		fixtureRunner = prepareRunner(pack, readFileSync(object)).runner;
	}
	return execFileSync(fixtureRunner, [startup, ...args], {
		encoding: "utf8",
		env: { ...process.env, ...environment, MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
	});
}
