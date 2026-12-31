import { spawnSync } from "node:child_process";
import {
	closeSync,
	openSync,
	statSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { requireBuild, WatchProcess } from "../../bench/poc/scaling/harness.ts";
import type { WatchMessage } from "../../bench/poc/scaling/harness.ts";
import { build as driverBuild, BuildSession } from "../../src/driver/build.ts";
import type { BuildOptions } from "../../src/driver/build.ts";
import { Trace } from "../../src/driver/trace.ts";
import { watchBuilds } from "../../src/driver/watch.ts";
import { kept, mark } from "./incremental-testing.ts";
import {
	build,
	cleanCopy,
	controlBuild,
	executableDigest,
	LEAF_INPUTS,
	LEAF_MAIN,
	leafModule,
	matchesNode,
	patchesMachO,
	preparedPack,
	removeProjects,
	sourceProject,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

const INPUTS = [["7"], ["-3"], ["0"]];

/**
 * `step` with `statements` extra lines of work, so its code grows with the count. It
 * comes last, so that growing it moves no other declaration to another line. Its calls
 * keep it from being copied, so its own callers call it, while they copy `twice`.
 */
function lib(statements = 0, added = false): string {
	const work = Array.from(
		{ length: statements },
		(_, index) => `\tn = (n * 3 + ${index + 2}) % 1000003;\n`,
	).join("");
	return `${kept}function twice(n) { return n * 2; }
${added ? "function added(n) { return n - 1; }\n" : ""}export function probe(n) { return step(n) + twice(n) + step(n + 1)${added ? " + added(n)" : ""}; }
function step(n) {\n\t${mark}\n${work}\treturn twice(n) + 1000;\n}
`;
}

function program(): Project {
	return sourceProject({
		"main.js": `import { probe } from "./lib.js";
import { pair } from "./pair.js";
const n = Number(process.argv[2]);
const [first, second] = pair(n, 3);
console.log(probe(n), first(), second());
`,
		"lib.js": lib(),
		"pair.js": `export function pair(a, c) {
	const f = () => a + c + 1;
	const g = () => c * 10;
	return [f, g];
}
`,
	});
}

function siteModule(label: string, extra = ""): string {
	return `export function step(n) {
	${extra}
	if (n < 0) return missingWeatherStation(n);
	return { reading: ${JSON.stringify(label)} + n };
}
`;
}

function siteProgram(module: string): Project {
	return sourceProject({
		"main.js": `import { step } from "./lib.js";
import { neighbor } from "./neighbor.js";
const n = Number(process.argv[2]);
if (n === 0) neighbor();
else console.log(step(n).reading);
`,
		"lib.js": module,
		"neighbor.js": `export function neighbor() { return missingWeatherReport(); }\n`,
	});
}

interface Publication {
	readonly path: "link" | "patch" | "kept";
	readonly because?: string;
	readonly moved?: ReadonlyArray<string>;
	readonly incomingFixups?: number;
}

/** Rewrites a source file and returns the build that published it. */
async function save(
	watcher: WatchProcess,
	target: Project,
	file: string,
	text: string,
): Promise<WatchMessage & { publication: Publication }> {
	const absolute = path.join(target.graph.root, file);
	const after = watcher.messages.length;
	writeFileSync(absolute, text);
	const report = await watcher.next(
		(message) =>
			message.type === "build" &&
			((message.changedInputs as Array<string> | undefined) ?? []).includes(absolute),
		after,
		60_000,
	);
	expect(report?.ok, JSON.stringify(report)).toBe(true);
	return report as WatchMessage & { publication: Publication };
}

function isValidlySigned(target: Project): boolean {
	return spawnSync("codesign", ["-v", target.output]).status === 0;
}

function run(command: string, args: ReadonlyArray<string>) {
	// A damaged image can loop forever instead of crashing.
	const result = spawnSync(command, args, { encoding: "utf8", timeout: 10_000 });
	if (result.error !== undefined) throw result.error;
	const { status, signal, stdout, stderr } = result;
	return { status, signal, stdout, stderr };
}

function observations(command: string, prefix: ReadonlyArray<string> = []) {
	return INPUTS.map((args) => run(command, [...prefix, ...args]));
}

function nodeObservations(target: Project) {
	const results = observations(process.execPath, [target.graph.entry]);
	for (const { status } of results) expect(status).toBe(0);
	return results;
}

/** Whether the executable prints what a clean production build of the same sources prints. */
function behavesLikeCleanBuild(target: Project, pack: string): boolean {
	const clean = cleanCopy(target);
	requireBuild("clean build", build(clean, pack));
	return (
		JSON.stringify(observations(target.output)) ===
		JSON.stringify(observations(clean.output))
	);
}

async function withWatch(
	target: Project,
	pack: string,
	use: (watcher: WatchProcess) => Promise<void>,
): Promise<void> {
	const watcher = new WatchProcess({
		entry: target.graph.entry,
		output: target.output,
		store: target.store,
		pack,
	});
	try {
		const initial = await watcher.build(0, 60_000);
		expect(initial.ok).toBe(true);
		expect((initial.publication as Publication).path).toBe("link");
		await use(watcher);
	} finally {
		await watcher.quit();
	}
}

describe.skipIf(!patchesMachO)("watch patches the previous executable", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("an equal-size edit is patched and runs like Node", async () => {
		const target = program();
		await withWatch(target, pack, async (watcher) => {
			const report = await save(watcher, target, "lib.js", lib().replace("1000", "2000"));
			expect(report.publication.path).toBe("patch");
			expect(report.counters?.linkJobs).toBe(0);
			expect(isValidlySigned(target)).toBe(true);
			expect(observations(target.output)).toEqual(nodeObservations(target));
		});
	});

	test("an edit that adds fields in another order is patched and runs like Node", async () => {
		const track = (fields: string) => `class Track {
	constructor(n) { ${fields} }
}
export function lengthOf(n) {
	const track = new Track(n);
	let sum = 0;
	for (let turn = 0; turn < 3; turn++) sum += track.end * 10 - track.start + track.gap;
	return sum;
}
`;
		const target = sourceProject({
			"main.js": `import { lengthOf } from "./lib.js";
console.log(lengthOf(Number(process.argv[2])));
`,
			"lib.js": track("this.start = n; this.end = 4; this.gap = 1;"),
		});
		await withWatch(target, pack, async (watcher) => {
			const report = await save(
				watcher,
				target,
				"lib.js",
				track("this.gap = 1; this.end = 4; this.start = n;"),
			);
			expect(report.publication.path, report.publication.because).toBe("patch");
			expect(observations(target.output)).toEqual(nodeObservations(target));
		});
		requireBuild("production build", build(target, pack));
		const clean = cleanCopy(target);
		requireBuild("clean build", build(clean, pack));
		expect(executableDigest(target)).toBe(executableDigest(clean));
	});

	const shortSites = siteModule("temperature: ");
	const moreSites = siteModule(
		"temperature: ",
		'console.log("Reading the outdoor sensor");',
	);
	test.each([
		{
			edit: "grows",
			before: shortSites,
			after: moreSites,
			output: "Reading the outdoor sensor\ntemperature: 7\n",
		},
		{ edit: "shrinks", before: moreSites, after: shortSites, output: "temperature: 7\n" },
	])("watch patches an edit that $edit site data", async ({ before, after, output }) => {
		const target = siteProgram(before);
		await withWatch(target, pack, async (watcher) => {
			const report = await save(watcher, target, "lib.js", after);
			expect(report.publication.path, report.publication.because).toBe("patch");
			expect(report.counters).toMatchObject({ patchJobs: 1, linkJobs: 0 });
			const clean = controlBuild(target, pack);
			const actual = run(target.output, ["7"]);
			expect(actual).toMatchObject({ status: 0, stdout: output, stderr: "" });
			expect(actual).toEqual(run(clean.output, ["7"]));
		});
	});

	test("site data reuses reserve space across edits and links when it runs out", async () => {
		const target = siteProgram(shortSites);
		await withWatch(target, pack, async (watcher) => {
			for (const size of [8, 24, 48, 72]) {
				const label = "a".repeat(size * 1024);
				const report = await save(watcher, target, "lib.js", siteModule(label));
				if (size === 72) {
					expect(report.publication.path).toBe("link");
					expect(report.publication.because).toMatch(
						/no free space in the site data reserve/,
					);
					expect(report.counters).toMatchObject({ patchJobs: 0, linkJobs: 1 });
				} else {
					expect(report.publication.path, report.publication.because).toBe("patch");
					expect(report.counters).toMatchObject({ patchJobs: 1, linkJobs: 0 });
				}
				const clean = controlBuild(target, pack);
				const actual = run(target.output, ["7"]);
				expect(actual).toMatchObject({ status: 0, stdout: `${label}7\n`, stderr: "" });
				expect(actual).toEqual(run(clean.output, ["7"]));
			}
		});
	});

	test.each([
		{ family: "edited", input: "-3", name: "missingWeatherStation", frame: "lib.js:3:" },
		{
			family: "unchanged",
			input: "0",
			name: "missingWeatherReport",
			frame: "neighbor.js:1:",
		},
	])(
		"the $family family reports the same error after site data moves",
		async ({ input, name, frame }) => {
			const target = siteProgram(shortSites);
			await withWatch(target, pack, async (watcher) => {
				const report = await save(watcher, target, "lib.js", moreSites);
				expect(report.publication.path, report.publication.because).toBe("patch");
				const clean = controlBuild(target, pack);
				const actual = run(target.output, [input]);
				expect(actual.status).toBe(1);
				expect(actual.stderr).toContain(`ReferenceError: ${name} is not defined`);
				expect(actual.stderr).toContain(frame);
				expect(actual).toEqual(run(clean.output, [input]));
			});
		},
	);

	test("an edit of a copied body is patched in the function and in its callers", async () => {
		const target = program();
		await withWatch(target, pack, async (watcher) => {
			const edited = lib().replace("n * 2", "n * 5");
			const report = await save(watcher, target, "lib.js", edited);
			expect(report.publication.path).toBe("patch");
			expect(isValidlySigned(target)).toBe(true);
			expect(observations(target.output)).toEqual(nodeObservations(target));
		});
	});

	test("an edit of a callback is patched in the entry for Numbers that a builtin calls", async () => {
		const order = (by: string) =>
			`const by = (a, b) => ${by};
const down = (a, b) => b - a;
export const order = (list) => list.toSorted(down).concat(list.sort(by)).join();\n`;
		const target = sourceProject({
			"main.js": `import { order } from "./order.js";
const n = Number(process.argv[2]);
console.log(order([n, 5, 1, -4, 12]), order(["3", n, "1"]));
`,
			"order.js": order("a - b"),
		});
		await withWatch(target, pack, async (watcher) => {
			const before = nodeObservations(target);
			expect(observations(target.output)).toEqual(before);
			const grown = order("a > b ? (b * 3 - a * 3) : (b - a)");
			const report = await save(watcher, target, "order.js", grown);
			expect(report.publication.path).toBe("patch");
			expect(isValidlySigned(target)).toBe(true);
			const after = nodeObservations(target);
			expect(after).not.toEqual(before);
			expect(observations(target.output)).toEqual(after);
			expect(behavesLikeCleanBuild(target, pack)).toBe(true);
		});
	});

	test("a function that outgrows its place moves and its callers follow it", async () => {
		const target = program();
		await withWatch(target, pack, async (watcher) => {
			const grown = await save(watcher, target, "lib.js", lib(24));
			expect(grown.publication.path).toBe("patch");
			expect(grown.publication.moved?.length).toBeGreaterThan(0);
			expect(grown.publication.incomingFixups).toBeGreaterThan(0);
			expect(isValidlySigned(target)).toBe(true);
			expect(behavesLikeCleanBuild(target, pack)).toBe(true);

			// Grows again where it moved to, then shrinks back into its new place.
			for (const statements of [40, 3]) {
				const report = await save(watcher, target, "lib.js", lib(statements));
				expect(report.publication.path).toBe("patch");
				expect(isValidlySigned(target)).toBe(true);
				expect(matchesNode(target)).toBe(true);
			}
			expect(behavesLikeCleanBuild(target, pack)).toBe(true);
		});
	});

	test("a private leaf that moves is called, calls and throws as in the control", async () => {
		const target = sourceProject({ "lib.js": leafModule(), "main.js": LEAF_MAIN });
		await withWatch(target, pack, async (watcher) => {
			const report = await save(watcher, target, "lib.js", leafModule(24));
			expect(report.publication.path).toBe("patch");
			expect(report.publication.moved?.length).toBeGreaterThan(0);
			expect(report.publication.incomingFixups).toBeGreaterThan(0);
			expect(report.counters).toMatchObject({
				moduleVisits: 0,
				bodyOpens: 1,
				bodyLoads: 1,
				emissions: 1,
			});
			expect(isValidlySigned(target)).toBe(true);

			const control = controlBuild(target, pack);
			const print = (command: string, args: ReadonlyArray<string>) =>
				spawnSync(command, args, { encoding: "utf8", timeout: 10_000 }).stdout;
			for (const input of LEAF_INPUTS)
				expect(print(target.output, [input])).toBe(print(control.output, [input]));
			const frames = (printed: string) =>
				printed.split("\n").filter((line) => line.includes("/lib.js:"));
			for (const [input, depth] of [
				["-3", 3],
				["0", 2],
			] as const) {
				const thrown = frames(print(target.output, [input]));
				expect(thrown).toHaveLength(depth);
				expect(thrown).toEqual(
					frames(print(process.execPath, [target.graph.entry, input])),
				);
			}
		});
	});

	test("a closure edit that moves a sibling family keeps both callable", async () => {
		const target = program();
		await withWatch(target, pack, async (watcher) => {
			const report = await save(
				watcher,
				target,
				"pair.js",
				`export function pair(a, c) {
	const f = () => (a * 7 + c * 5 + 11) % 1000003 + (a - c) * 3;
	const g = () => c * 10;
	return [f, g];
}
`,
			);
			expect(report.publication.path).toBe("patch");
			expect(isValidlySigned(target)).toBe(true);
			expect(behavesLikeCleanBuild(target, pack)).toBe(true);
		});
	});

	test("an edit that shrinks the entry body leaves the runtime code after it intact", async () => {
		const target = program();
		await withWatch(target, pack, async (watcher) => {
			const report = await save(
				watcher,
				target,
				"main.js",
				`import { probe } from "./lib.js";
import { pair } from "./pair.js";
const n = Number(process.argv[2]);
const [first] = pair(n, 3);
console.log(probe(n), first());
`,
			);
			expect(report.publication.path).toBe("patch");
			expect(isValidlySigned(target)).toBe(true);
			expect(behavesLikeCleanBuild(target, pack)).toBe(true);
		});
	});

	test("an edit that adds a function links instead and reports why", async () => {
		const target = program();
		await withWatch(target, pack, async (watcher) => {
			const added = await save(watcher, target, "lib.js", lib(0, true));
			expect(added.publication.path).toBe("link");
			expect(added.publication.because).toMatch(/families of .*lib\.js changed/);
			expect(matchesNode(target)).toBe(true);

			// The relinked executable is patched again.
			const next = await save(
				watcher,
				target,
				"lib.js",
				lib(0, true).replace("1000", "3000"),
			);
			expect(next.publication.path).toBe("patch");
			expect(isValidlySigned(target)).toBe(true);
			expect(behavesLikeCleanBuild(target, pack)).toBe(true);
		});
	});

	test("a damaged executable is relinked, not patched", async () => {
		const target = program();
		await withWatch(target, pack, async (watcher) => {
			const fd = openSync(target.output, "r+");
			try {
				writeSync(
					fd,
					Buffer.alloc(64, 0xff),
					0,
					64,
					Math.floor(statSync(target.output).size / 2),
				);
			} finally {
				closeSync(fd);
			}
			const report = await save(watcher, target, "lib.js", lib().replace("1000", "4000"));
			expect(report.publication.path).toBe("link");
			expect(report.publication.because).toBeDefined();
			expect(isValidlySigned(target)).toBe(true);
			expect(behavesLikeCleanBuild(target, pack)).toBe(true);
		});
	});

	const developmentBuild = (target: Project): BuildOptions => ({
		entry: target.graph.entry,
		output: target.output,
		store: target.store,
		pack,
		placement: "development",
		stripped: true,
		schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
		persistence: "full",
	});

	test.each<readonly [name: string, edit: (target: Project) => void]>([
		[
			"when it would replace it",
			({ graph }) =>
				writeFileSync(path.join(graph.root, "lib.js"), lib().replace("1000", "2000")),
		],
		["when nothing changed", () => undefined],
	])(
		"a build cancelled right before it publishes leaves the last product %s",
		async (_, edit) => {
			const target = program();
			const options = developmentBuild(target);
			const session = new BuildSession();
			await driverBuild(options, new Trace(), session);
			const last = executableDigest(target);
			edit(target);
			const trace = new Trace();
			const stage = trace.stage.bind(trace);
			trace.stage = (name, run) => {
				if (name === "publish") session.cancel();
				return stage(name, run);
			};
			await expect(driverBuild(options, trace, session)).rejects.toThrow("was cancelled");
			await session.close();
			expect(executableDigest(target)).toBe(last);
		},
	);

	test("a modeled executable can patch in the first use of a runtime helper", async () => {
		const before = "export function probe(value, kind) { return value === kind; }\n";
		const target = sourceProject({
			"main.js": `import { probe } from "./lib.js";
console.log(probe(JSON.parse(process.argv[2]), Array));
`,
			"lib.js": before,
		});
		const options = developmentBuild(target);
		const session = new BuildSession();
		const controller = new AbortController();
		const edited = Promise.withResolvers<Trace>();
		const watching = watchBuilds(
			{
				options,
				session: () => session,
				async rebuild(trigger) {
					const trace = new Trace();
					await driverBuild(options, trace, session);
					if (trigger.reason !== "start") edited.resolve(trace);
					return true;
				},
			},
			controller.signal,
		);
		await vi.waitFor(() => expect(session.image).toBeDefined(), 60_000);
		writeFileSync(
			path.join(target.graph.root, "lib.js"),
			before.replace("===", "instanceof"),
		);
		const trace = await edited.promise;
		controller.abort();
		await watching.done;
		expect(trace.details.publication).toMatchObject({ path: "patch" });
		expect(trace.stages.map(({ name }) => name)).not.toContain("model-image");
		expect(run(target.output, ["[]"])).toMatchObject({ status: 0, stdout: "true\n" });
	});

	test("a restarted session can grow site data already in the reserve", async () => {
		const target = siteProgram(shortSites);
		const options = developmentBuild(target);
		const first = new BuildSession();
		await driverBuild(options, new Trace(), first);
		first.settle();
		writeFileSync(path.join(target.graph.root, "lib.js"), moreSites);
		const growth = new Trace();
		await driverBuild(options, growth, first);
		expect(growth.details.publication).toMatchObject({ path: "patch" });
		first.settle();
		await first.close();

		writeFileSync(
			path.join(target.graph.root, "lib.js"),
			siteModule(
				"outdoor temperature: ",
				'console.log("Reading the outdoor sensor again");',
			),
		);
		const second = new BuildSession();
		const trace = new Trace();
		await driverBuild(options, trace, second);
		await second.close();
		expect(trace.details.publication).toMatchObject({ path: "patch" });
		expect(second.image?.indexSource).toEqual({ kind: "loaded" });
		expect(behavesLikeCleanBuild(target, pack)).toBe(true);
	});

	test("a touch that changes no bytes settles without a build", async () => {
		const target = program();
		await withWatch(target, pack, async (watcher) => {
			const file = path.join(target.graph.root, "lib.js");
			const after = watcher.messages.length;
			const stat = statSync(file);
			utimesSync(file, stat.atime, new Date(stat.mtimeMs + 1000));
			const settled = await watcher.next(
				(message) =>
					message.type === "settled" && !!message.trigger?.events.includes(file),
				after,
				10_000,
			);
			expect(settled).toBeDefined();
			expect(
				watcher.messages.slice(after).some((message) => message.type === "build"),
			).toBe(false);
		});
	});

	test("a production build after a patched watch session is byte-identical to a clean build", async () => {
		const target = siteProgram(shortSites);
		await withWatch(target, pack, async (watcher) => {
			expect((await save(watcher, target, "lib.js", moreSites)).publication.path).toBe(
				"patch",
			);
		});
		const production = requireBuild("production build", build(target, pack));
		expect(production.mode).not.toBe("unchanged");
		const clean = cleanCopy(target);
		requireBuild("clean build", build(clean, pack));
		expect(executableDigest(target)).toBe(executableDigest(clean));
	});
});
