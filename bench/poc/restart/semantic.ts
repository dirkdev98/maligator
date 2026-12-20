import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { readPack } from "../../../src/driver/pack.ts";
import { sha256 } from "../../../src/store/store.ts";
import {
	completeKey,
	ProgramHarness,
	run,
	runNode,
} from "../../../tests/compiler/program.ts";
import type { KeyFunction } from "../../../tests/compiler/program.ts";
import { cliBuild } from "../scaling/harness.ts";

/**
 * Edits whose effect on other families travels through program facts rather than
 * source text: a capture that moves to another closure slot, and an imported
 * constant redirected to another definition. Each version is built in a new CLI
 * process on one persistent store and compared with Node and with an independent
 * clean build.
 */

export type ProgramVersion = ReadonlyMap<string, string>;

const capturePair = (body: string) =>
	`export function pair(a, c) {\n  const f = () => ${body}\n  const g = () => c * 10\n  return [f, g]\n}\n`;

/**
 * `pair` keeps `a` and `c` in its closure layout while `f` reads `a`; when `f` stops
 * reading it, `c` moves to slot 0, so `g` changes without a change to its text.
 */
export const CAPTURE_SLOT: ReadonlyArray<ProgramVersion> = [
	"a + c",
	"(false ? a : 0) + c",
	"a + c",
].map(
	(body) =>
		new Map([
			[
				"main.js",
				'import { pair } from "./pair.js"\nconst [f, g] = pair(2, 7)\nconsole.log(f(), g())\n',
			],
			["pair.js", capturePair(body)],
		]),
);

/** `STEP` first names a literal, then an equal-valued alias, then a different one. */
export const REDIRECT: ReadonlyArray<ProgramVersion> = [
	"export const STEP = 4\n",
	"export const FOUR = 4\nexport const STEP = FOUR\n",
	"export const FIVE = 5\nexport const STEP = FIVE\n",
].map(
	(base) =>
		new Map([
			[
				"main.js",
				'import { STEP } from "./base.js"\nlet k = 10\nwhile (k > 0) { k = k - STEP }\nconsole.log(k)\n',
			],
			["base.js", base],
		]),
);

export function writeVersion(root: string, version: ProgramVersion): void {
	mkdirSync(root, { recursive: true });
	writeFileSync(path.join(root, "package.json"), '{ "type": "module" }\n');
	for (const [file, text] of version) writeFileSync(path.join(root, file), text);
}

interface StepResult {
	readonly emitted: ReadonlyArray<string>;
	readonly objects: Readonly<Record<string, string>>;
	readonly output: string;
	readonly node: string;
	readonly cleanIdentical: boolean;
	readonly counters: Record<string, number>;
	readonly rediscoverBecause: unknown;
}

/** Builds each version in turn in a new CLI process on one store. */
export function buildVersions(
	versions: ReadonlyArray<ProgramVersion>,
	pack: string,
	scratch: string,
): Array<StepResult> {
	const source = path.join(scratch, "source");
	const output = path.join(scratch, "out", "app");
	return versions.map((version, index) => {
		writeVersion(source, version);
		const entry = path.join(source, "main.js");
		const build = cliBuild({
			entry,
			output,
			store: path.join(scratch, "store"),
			pack,
			traceFile: path.join(scratch, "trace.json"),
		});
		if (build.status !== 0 || !build.trace?.ok)
			throw new Error(`version ${index + 1}:\n${build.stderr}`);
		const clean = path.join(scratch, `clean-${index}`);
		const cleanBuild = cliBuild({
			entry,
			output: path.join(clean, "out", "app"),
			store: path.join(clean, "store"),
			pack,
			traceFile: path.join(clean, "trace.json"),
		});
		const digest = (file: string) =>
			existsSync(file) ? sha256(readFileSync(file)) : undefined;
		const cleanIdentical =
			cleanBuild.status === 0 &&
			digest(path.join(clean, "out", "app")) === digest(output);
		rmSync(clean, { recursive: true, force: true });
		const trace = build.trace;
		return {
			emitted: trace.families
				.filter((family) => family.action === "emitted")
				.map((family) => family.id),
			objects: Object.fromEntries(
				trace.families.map((family) => [family.id, family.object]),
			),
			output: spawnSync(output, [], { encoding: "utf8" }).stdout,
			node: spawnSync(process.execPath, [entry], { encoding: "utf8" }).stdout,
			cleanIdentical,
			counters: trace.counters,
			rediscoverBecause: trace.details.rediscoverBecause,
		};
	});
}

/**
 * The test double for the capture-slot edit: record keys that leave out the slots
 * through which an owner's layout reaches its closures. Built with the compiler's
 * own harness, the edit then reuses the stale `g` and publishes a wrong result,
 * which is why the build's keys must include the layout.
 */
export function slotBlindControl(packFile: string) {
	const pack = readPack(packFile);
	const slotBlind: KeyFunction = (id, role, summary, inputs, target) =>
		completeKey(id, role, summary, { ...inputs, slots: [] }, target);
	const outputs = (keyOf: KeyFunction) => {
		const harness = new ProgramHarness(pack, keyOf);
		try {
			return CAPTURE_SLOT.map((version) => ({
				output: run(harness.build(version, "main.js").executable).stdout,
				node: runNode(version, "main.js").stdout,
			}));
		} finally {
			harness.dispose();
		}
	};
	const blind = outputs(slotBlind);
	const complete = outputs(completeKey);
	return {
		slotBlind: blind,
		complete,
		checks: {
			slotBlindPublishesStaleResult: blind[1]!.output !== blind[1]!.node,
			completeKeyMatchesNode: complete.every((step) => step.output === step.node),
		},
	};
}

export function semanticChecks(pack: string, scratch: string) {
	const capture = buildVersions(CAPTURE_SLOT, pack, path.join(scratch, "capture"));
	const redirect = buildVersions(REDIRECT, pack, path.join(scratch, "redirect"));
	const g = "pair.js#pair/g";
	return {
		captureSlot: {
			steps: capture.map(({ objects: _objects, ...step }) => step),
			checks: {
				matchesNode: capture.every((step) => step.output === step.node),
				cleanIdentical: capture.every((step) => step.cleanIdentical),
				slotMoveChangesUneditedClosure:
					capture[1]!.emitted.includes(g) &&
					capture[1]!.objects[g] !== capture[0]!.objects[g],
				restoredVersionReusesEveryRecord:
					capture[2]!.emitted.length === 0 && capture[2]!.output === capture[0]!.output,
			},
		},
		slotControl: slotBlindControl(pack),
		redirect: {
			steps: redirect.map(({ objects: _objects, ...step }) => step),
			checks: {
				matchesNode: redirect.every((step) => step.output === step.node),
				cleanIdentical: redirect.every((step) => step.cleanIdentical),
				equalValueAliasReemitsOnlyItsReader:
					redirect[1]!.emitted.length === 1 &&
					redirect[1]!.emitted[0] === "main.js#<module>",
				differentValueReemitsOnlyItsReader:
					redirect[2]!.emitted.length === 1 &&
					redirect[2]!.output !== redirect[1]!.output,
			},
		},
	};
}
