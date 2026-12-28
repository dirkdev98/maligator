import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { editLeaf, leafConstants, moduleFile } from "../../bench/poc/scaling/graph.ts";
import { storedHead } from "../../bench/poc/scaling/harness.ts";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import { BuildSession, build as buildImage } from "../../src/driver/build.ts";
import { Trace } from "../../src/driver/trace.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	expectControlBytes,
	matchesNode,
	outputs,
	preparedPack,
	project,
	removeProjects,
	save,
	scratchRoot,
	withRebuilds,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

const MODULES = 32;
const EDITED = moduleFile(5);
const INPUT = "7";

/** Writes `files` (path to text) into a fresh ESM package whose entry is `main.js`. */
function program(files: Readonly<Record<string, string>>): Project {
	const root = scratchRoot();
	const source = path.join(root, "graph");
	mkdirSync(path.join(root, "out"));
	const all = { "package.json": '{ "type": "module" }\n', ...files };
	for (const [file, text] of Object.entries(all)) {
		mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
		writeFileSync(path.join(source, file), text);
	}
	return {
		root,
		graph: {
			root: source,
			entry: path.join(source, "main.js"),
			files: Object.keys(all),
			leaves: [],
			sourceBytes: 0,
		},
		options: { leaves: 0, modules: Object.keys(files).length, variant: "wide", terms: 0 },
		store: path.join(root, "store"),
		output: path.join(root, "out", "app"),
	};
}

/**
 * Modules of independent private leaves; each module exports the sum of its leaves and
 * the entry prints the sum of them all. Leaf `j` returns `x + (j + 1)`, so
 * rewriting `leaf0` of one module to `x + 9` raises the checksum by exactly 8. A call in
 * each leaf keeps `sum` from copying it. `beside` adds files and what the entry does with
 * them.
 */
function wideProgram(
	leavesPerModule: number,
	modules = MODULES,
	beside: { readonly files: Readonly<Record<string, string>>; readonly main: string } = {
		files: {},
		main: "",
	},
): Project {
	const files: Record<string, string> = { ...beside.files };
	const leaves = Array.from({ length: leavesPerModule }, (_, index) => `leaf${index}`);
	const bodies = leaves.map(
		(name, index) => `function ${name}(x) {\n\treturn x.valueOf() + ${index + 1};\n}\n`,
	);
	const calls = leaves.map((name) => `${name}(x)`).join(" + ");
	for (let module = 0; module < modules; module++)
		files[moduleFile(module)] =
			`${bodies.join("\n")}\nexport function sum(x) {\n\treturn ${calls};\n}\n`;
	const imports = Array.from(
		{ length: modules },
		(_, module) => `import { sum as s${module} } from "./${moduleFile(module)}";`,
	);
	const sums = Array.from({ length: modules }, (_, module) => `s${module}(n)`);
	files["main.js"] =
		`${imports.join("\n")}\n\nconst n = Number(process.argv[2]);\nconsole.log(${sums.join(" + ")});\n${beside.main}`;
	return program(files);
}

function rewrite(target: Project, file: string, edit: (text: string) => string): void {
	const absolute = path.join(target.graph.root, file);
	const before = readFileSync(absolute, "utf8");
	const after = edit(before);
	if (after === before) throw new Error(`the edit left ${file} unchanged`);
	writeFileSync(absolute, after);
}

function traced(
	target: Project,
	pack: string,
	args: ReadonlyArray<string> = [],
): TraceDocument {
	const result = build(target, pack, args);
	if (result.status !== 0 || !result.trace?.ok)
		throw new Error(`build failed (${result.status}):\n${result.stderr}`);
	return result.trace;
}

function checksum(executable: string): number {
	const result = spawnSync(executable, [INPUT], { encoding: "utf8" });
	if (result.status !== 0) throw new Error(`${executable} exited ${result.status}`);
	return Number(result.stdout);
}

function nodeChecksum(target: Project): number {
	const result = spawnSync(process.execPath, [target.graph.entry, INPUT], {
		encoding: "utf8",
	});
	return Number(result.stdout);
}

/** Dependency structure a build constructed instead of reusing the previous head's. */
function graphWork(trace: TraceDocument) {
	const { counters } = trace;
	return {
		nodesCreated: counters.nodesCreated!,
		importEdgesCopied: counters.importEdgesCopied!,
		linkOrderSteps: counters.linkOrderSteps!,
		linkOrderEntries: counters.linkOrderEntries!,
		indexRebuilds: counters.indexRebuilds!,
		indexUpdates: counters.indexUpdates!,
		moduleVisits: counters.moduleVisits!,
	};
}

/** What an edit parsed, read back and emitted. */
function editWork(trace: TraceDocument) {
	const { counters } = trace;
	return {
		bodyOpens: counters.bodyOpens!,
		moduleRecordReads: counters.moduleRecordReads!,
		emissions: counters.emissions!,
	};
}

/** The modules that a build ran more compile jobs for than for any other. */
function mostCompiled(jobs: TraceDocument["jobs"]): Array<string> {
	const compiles = new Map<string, number>();
	for (const { type, module } of jobs)
		if (type === "compile") compiles.set(module, (compiles.get(module) ?? 0) + 1);
	const most = Math.max(...compiles.values());
	return [...compiles.keys()].filter((module) => compiles.get(module) === most);
}

/** Families whose object digest differs from `before`'s, or that `before` did not have. */
function changedObjects(before: TraceDocument, after: TraceDocument): Array<string> {
	const objects = new Map(before.families.map((family) => [family.id, family.object]));
	return after.families
		.filter((family) => objects.get(family.id) !== family.object)
		.map((family) => family.id);
}

/** Builds in this process so watch edits can share a session. */
async function buildInProcess(
	{ graph, output, store }: Project,
	pack: string,
	session?: BuildSession,
): Promise<Trace> {
	const trace = new Trace(true);
	const schedule = { helpers: 0, coordinatorCompiles: true, spawn: "eager" } as const;
	await buildImage(
		{ entry: graph.entry, output, store, pack, schedule, persistence: "full" },
		trace,
		session,
	);
	// As in a session that nobody edits anything in for a moment.
	session?.settle(true);
	return trace;
}

describe.skipIf(!buildsNative)("R10 edit locality across watch and restart", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	/** What `leaf0` and what is around the functions take, and what one that stays does. */
	const EDIT = { tokens: 20, units: 60 };
	const STAYS = { tokens: 3, units: 20 };

	test.each(
		(["restart", "watch"] as const).flatMap((mode) =>
			[8, 32, 128].map((perModule) => [perModule, mode] as const),
		),
	)(
		"with %i private leaves per module, a leaf edit parses, lowers and emits only that leaf and equals a clean build (%s)",
		async (perModule, mode) => {
			const target = wideProgram(perModule);
			const session = mode === "watch" ? new BuildSession() : undefined;
			try {
				await buildInProcess(target, pack, session);
				const before = checksum(target.output);
				expect(before).toBe(nodeChecksum(target));

				rewrite(target, EDITED, (text) =>
					text.replace("x.valueOf() + 1;", "x.valueOf() + 9;"),
				);
				const { counters, frontend } = await buildInProcess(target, pack, session);
				expect(checksum(target.output)).toBe(before + 8);
				const { scannedUnits, tokens, skippedUnits, savedBytes, ...bodies } =
					frontend!.report().bodies!;
				expect({
					...bodies,
					modulesOpened: counters.bodyOpens,
					recordsRead: counters.moduleRecordReads,
					bodiesLowered: counters.bodyLoads,
					familiesLowered: counters.lowerings,
					familiesEmitted: counters.emissions,
					moduleVisits: counters.moduleVisits,
				}).toEqual({
					parsedBodies: 1,
					// The other leaves and their sum.
					reusedBodies: perModule,
					reboundBodies: 0,
					restoredBodies: perModule + 1,
					// Of the edited module, for the next edit.
					savedVersions: 1,
					unsavedVersions: 0,
					modulesOpened: 1,
					recordsRead: mode === "watch" ? 0 : 1,
					bodiesLowered: 1,
					familiesLowered: 1,
					familiesEmitted: 1,
					moduleVisits: 0,
				});
				expect(tokens).toBeLessThanOrEqual(EDIT.tokens + STAYS.tokens * perModule);
				expect(scannedUnits).toBeLessThanOrEqual(EDIT.units + STAYS.units * perModule);
				expect(skippedUnits).toBeGreaterThan(scannedUnits);
				expect(savedBytes).toBeGreaterThan(0);

				const clean = cleanCopy(target);
				await buildInProcess(clean, pack);
				expect(readFileSync(target.output).equals(readFileSync(clean.output))).toBe(true);
			} finally {
				await session?.close();
			}
		},
		180_000,
	);
});

describe.skipIf(!buildsNative)("R10 edit locality on 32 modules", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test.each([8, 32, 128])(
		"with %i private leaves per module, a leaf edit lowers and emits only that leaf and equals a clean build",
		(perModule) => {
			const target = wideProgram(perModule);
			const cold = traced(target, pack);
			const before = checksum(target.output);
			expect(before).toBe(nodeChecksum(target));

			rewrite(target, EDITED, (text) =>
				text.replace(
					"function leaf0(x) {\n\treturn x.valueOf() + 1;",
					"function leaf0(x) {\n\treturn x.valueOf() + 9;",
				),
			);
			const edit = traced(target, pack);
			const after = checksum(target.output);
			expect(after).toBe(before + 8);
			expect(after).toBe(nodeChecksum(target));
			const changed = changedObjects(cold, edit);
			expect({
				changed,
				objectsChanged: edit.counters.objectsChanged,
				bodyLoads: edit.counters.bodyLoads,
				lowerings: edit.counters.lowerings,
				emissions: edit.counters.emissions,
				moduleVisits: edit.counters.moduleVisits,
				rediscoverBecause: edit.details.rediscoverBecause ?? null,
			}).toEqual({
				changed: [`${EDITED}#leaf0`],
				objectsChanged: 1,
				bodyLoads: 1,
				lowerings: 1,
				emissions: 1,
				moduleVisits: 0,
				rediscoverBecause: null,
			});
			// Keys are computed for the edited module's families only, never the program's.
			expect(edit.counters.familyVisits).toBeLessThanOrEqual(perModule + 1);

			expectControlBytes(target, pack);
		},
	);

	test("a declaration inserted before unrelated functions emits only itself and its caller, and reuses every other record", () => {
		const target = wideProgram(8);
		const cold = traced(target, pack);
		const before = checksum(target.output);
		rewrite(
			target,
			EDITED,
			(text) =>
				`function inserted(x) {\n\treturn x.valueOf() + 3;\n}\n\n${text.replace("return leaf0(x)", "return inserted(x) + leaf0(x)")}`,
		);
		const edit = traced(target, pack);
		expect(checksum(target.output)).toBe(before + Number(INPUT) + 3);
		expect({
			changed: changedObjects(cold, edit),
			bodyLoads: edit.counters.bodyLoads,
			lowerings: edit.counters.lowerings,
			emissions: edit.counters.emissions,
		}).toEqual({
			changed: [`${EDITED}#inserted`, `${EDITED}#sum`],
			bodyLoads: 2,
			lowerings: 2,
			emissions: 2,
		});
		const reused = edit.families.filter((family) => family.action !== "emitted").length;
		expect(reused / edit.families.length).toBeGreaterThanOrEqual(0.99);

		expectControlBytes(target, pack);
	});

	test("an edit beside a loop whose closures each capture their iteration reuses the loop and its closures", () => {
		const target = program({
			"main.js": `function capture() {
	const values = [];
	for (let i = 0; i !== 3; ++i) values.push(() => i);
	return values.map((read) => read()).join("");
}
function unrelated(x) {
	const factor = 2;
	return [x].map((value) => value * factor)[0];
}
console.log(Number(capture() + unrelated(Number(process.argv[2]))));
`,
		});
		const cold = traced(target, pack);
		expect(checksum(target.output)).toBe(1214);
		rewrite(target, "main.js", (text) =>
			text.replace("const factor = 2;", "const other = 1, factor = other + 2;"),
		);
		const edit = traced(target, pack);
		expect(checksum(target.output)).toBe(1221);
		const emitted = edit.families.filter((family) => family.action === "emitted");
		expect(emitted.length).toBeGreaterThan(0);
		expect(emitted.every(({ id }) => id.startsWith("main.js#unrelated"))).toBe(true);
		expect(
			changedObjects(cold, edit).some((id) => id.startsWith("main.js#capture")),
		).toBe(false);

		rewrite(target, "main.js", (text) => text.replace("let i", "var i"));
		traced(target, pack);
		expect(checksum(target.output)).toBe(33321);
	});

	test("declaring a name an unedited function resolved as a global re-lowers and re-emits that function", () => {
		const target = program({
			"main.js":
				'import { next } from "./lib.js";\n\nconsole.log(next(Number(process.argv[2])));\n',
			"lib.js": "export function next(x) {\n\treturn Number(x) + 1;\n}\n",
		});
		traced(target, pack);
		expect(checksum(target.output)).toBe(8);
		rewrite(
			target,
			"lib.js",
			(text) => `function Number(x) {\n\treturn 41;\n}\n\n${text}`,
		);
		const edit = traced(target, pack);
		expect(checksum(target.output)).toBe(nodeChecksum(target));
		expect(
			edit.families
				.filter((family) => family.action === "emitted")
				.map((family) => family.id),
		).toContain("lib.js#next");
	});
});

describe.skipIf(!buildsNative)("R10 edit work as the module graph grows", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	// An entry that awaits at top level evaluates the program through module records,
	// which an edit that keeps every module's imports and body leaves as they were.
	test.each(["a synchronous", "an awaiting"])(
		"with %s entry, a private leaf edit reads, orders and emits as much at 8, 32 and 128 modules and equals a clean build",
		(entry) => {
			// The normal command lists no families; the trace only reports its counters.
			const brief = ["--trace-brief"];
			const runs = [8, 32, 128].map((modules) => {
				const target = project({ modules, leaves: 4 * modules });
				if (entry === "an awaiting")
					rewrite(target, "main.js", (text) =>
						text.replace(
							"const n = Number(process.argv[2]);",
							"const n = await Promise.resolve(Number(process.argv[2]));",
						),
					);
				const cold = traced(target, pack, brief);
				const leaf = target.graph.leaves.find((entry) => entry.file === EDITED)!;
				const values = leafConstants(target.options, leaf);
				values[0] = values[0]! + 1;
				editLeaf(target.graph, leaf, values);
				const edit = traced(target, pack, brief);
				expect(matchesNode(target)).toBe(true);

				expectControlBytes(target, pack);
				return { cold: graphWork(cold), edit: { ...graphWork(edit), ...editWork(edit) } };
			});
			expect(runs.map((run) => run.edit)).toEqual(runs.map(() => runs[0]!.edit));
			// The edited module is the one node; the graph, its order and its index are the previous head's.
			expect(runs[0]!.edit).toMatchObject({
				nodesCreated: 1,
				importEdgesCopied: 0,
				linkOrderSteps: 0,
				linkOrderEntries: 0,
				indexRebuilds: 0,
				indexUpdates: 0,
				moduleVisits: 0,
				bodyOpens: 1,
				moduleRecordReads: 1,
			});
			// The same counters grow with a cold build's graph, so the edit's stay put by reusing it.
			for (const counter of [
				"nodesCreated",
				"linkOrderSteps",
				"linkOrderEntries",
			] as const) {
				const cold = runs.map((run) => run.cold[counter]);
				expect(cold).toEqual([...cold].sort((left, right) => left - right));
				expect(new Set(cold).size).toBe(cold.length);
			}
		},
		180_000,
	);

	test.each(["restart", "watch"] as const)(
		"a private edit visits only affected graph entries and installer summaries at 100 and 1,000 modules (%s)",
		async (mode) => {
			for (const modules of [100, 1_000]) {
				const target = wideProgram(1, modules);
				rewrite(target, EDITED, (text) =>
					text.replace("valueOf() + 1;", "valueOf() + new Map().size + 1;"),
				);
				await withRebuilds(
					mode,
					target,
					pack,
					async (rebuildAfter) => {
						const file = path.join(target.graph.root, EDITED);
						const edit = readFileSync(file, "utf8").replace(
							"valueOf() + new Map().size + 1;",
							"valueOf() + 9;",
						);
						const { counters } = await rebuildAfter(() =>
							save(target, { [EDITED]: edit }),
						);
						expect(counters).toMatchObject({
							changedModuleVisits: 1,
							graphChangeVisits: 2,
							installerSummaryVisits: 1,
						});
						expect(checksum(target.output)).toBe(nodeChecksum(target));
						const clean = cleanCopy(target);
						traced(clean, pack, ["--workers", "0", "--trace-brief"]);
						expect(readFileSync(target.output).equals(readFileSync(clean.output))).toBe(
							true,
						);
						expect(storedHead(target.store).head).toEqual(storedHead(clean.store).head);
					},
					["--placement", "production", "--workers", "0", "--trace-brief"],
				);
			}
		},
		180_000,
	);

	test.each(["restart", "watch"] as const)(
		"an edited linked manifest takes one path lookup at 100 and 1,000 modules (%s)",
		async (mode) => {
			for (const modules of [100, 1_000]) {
				const manifest = "shared/library.json";
				const packageFile = (entry: string) =>
					JSON.stringify({ name: "linked", exports: { "./manifest": entry } });
				const target = wideProgram(1, modules, {
					files: {
						[manifest]: packageFile("./package.json"),
						"node_modules/library/other.json": '{ "name": "other" }\n',
					},
					main: `import manifest from "library/manifest" with { type: "json" };
console.log(manifest.name);
`,
				});
				symlinkSync(
					"../../shared/library.json",
					path.join(target.graph.root, "node_modules/library/package.json"),
				);
				const file = realpathSync(path.join(target.graph.root, manifest));
				const counts = path.join(target.root, "manifest-lookups");
				writeFileSync(counts, "");
				const probe = path.join(target.root, "manifest-lookups.mjs");
				// The driver has no manifest counter. Its index stores true for each linked path.
				writeFileSync(
					probe,
					`import { appendFileSync } from "node:fs";
const hasOwn = Object.hasOwn;
Object.hasOwn = (record, key) => {
	const found = hasOwn(record, key);
	if (found && key === ${JSON.stringify(file)} && record[key] === true)
		appendFileSync(${JSON.stringify(counts)}, "1");
	return found;
};
`,
				);
				const args = ["--placement", "production", "--workers", "0", "--trace-brief"];
				const options = [
					process.env.NODE_OPTIONS,
					`--import=${pathToFileURL(probe).href}`,
				]
					.filter(Boolean)
					.join(" ");
				vi.stubEnv("NODE_OPTIONS", options);
				try {
					await withRebuilds(
						mode,
						target,
						pack,
						async (rebuildAfter) => {
							expect(outputs(target, [INPUT]).product).toMatch(/\nlinked\n$/);
							await rebuildAfter(() =>
								save(target, { [manifest]: packageFile("./other.json") }),
							);
							expect(readFileSync(counts, "utf8")).toBe("1");
							const { product, node } = outputs(target, [INPUT]);
							expect(product).toMatch(/\nother\n$/);
							expect(product).toBe(node);
							const clean = cleanCopy(target);
							traced(clean, pack, args);
							expect(readFileSync(target.output).equals(readFileSync(clean.output))).toBe(
								true,
							);
							expect(storedHead(target.store).head).toEqual(storedHead(clean.store).head);
						},
						args,
					);
				} finally {
					vi.unstubAllEnvs();
				}
			}
		},
		180_000,
	);

	test.each(["restart", "watch"] as const)(
		"a failed dynamic import forgets its old reads and can be repaired from either file (%s)",
		async (mode) => {
			const provider =
				"export function value(x) { return x }\nexport function other() { return 1 }\n";
			const compute = "export function g(x) { return value(x) + 1 }";
			const good = `import { value, other } from "./provider.mjs";
${compute}
console.log("late", g(1), typeof other);
`;
			const broken = `import { value, missing } from "./provider.mjs";
${compute}
console.log("late", g(1), missing);
`;
			const target = program({
				"main.js": `import { other } from "./provider.mjs";
console.log(typeof other);
try { await import("./late.mjs"); } catch (error) { console.log(error.name); }
`,
				"provider.mjs": provider,
				"late.mjs": good,
			});
			await withRebuilds(
				mode,
				target,
				pack,
				async (rebuildAfter) => {
					await rebuildAfter(() => save(target, { "late.mjs": broken }));
					expect(outputs(target).product).toBe("function\nSyntaxError\n");
					const revised = provider.replace("return x", "return x + 3");
					const { counters } = await rebuildAfter(() =>
						save(target, { "provider.mjs": revised }),
					);
					expect(outputs(target).product).toBe("function\nSyntaxError\n");
					expectControlBytes(target, pack);
					expect(counters.modulesReopened).toBe(0);
					await rebuildAfter(() => save(target, { "late.mjs": good }));
					expect(outputs(target).product).toBe("function\nlate 5 function\n");
					await rebuildAfter(() => save(target, { "late.mjs": broken }));
					await rebuildAfter(() =>
						save(target, { "provider.mjs": `${revised}export const missing = 7;\n` }),
					);
					expect(outputs(target).product).toBe("function\nlate 5 7\n");
				},
				["--placement", "production", "--workers", "0", "--trace-brief"],
			);
		},
		180_000,
	);

	test.each([0, 2])(
		"a module that is imported before it turns out to start a worker is the only one compiled twice (%i helpers)",
		(helpers) => {
			const target = wideProgram(1, 128, {
				files: {
					"both.js": `import { isMainThread } from "node:worker_threads";
import { sum } from "./${moduleFile(0)}";
export const add = (n) => sum(n);
if (!isMainThread) console.log("worker", add(1));
`,
				},
				main: `import { Worker } from "node:worker_threads";
import { add } from "./both.js";
console.log("main", add(1));
new Worker(new URL("./both.js", import.meta.url));
`,
			});
			const { counters, jobs } = traced(target, pack, ["--workers", String(helpers)]);
			// A module that changes hands between being opened and being placed is parsed again.
			expect(counters.parses! - counters.jobsTakenOver!).toBe(target.options.modules + 1);
			expect(mostCompiled(jobs)).toEqual(["both.js"]);
			const { product, node } = outputs(target);
			expect(product).toBe(node);
			expectControlBytes(target, pack);
		},
		180_000,
	);

	// Neither is reached by an edit of a leaf, so its cost can't depend on them.
	const BESIDE = {
		"a CommonJS dependency": {
			files: { "dependency.cjs": "exports.one = (n) => n + 1\n" },
			main: 'import { one } from "./dependency.cjs"\none(n)\n',
		},
		"a worker entry": {
			files: { "child.mjs": 'import { sum } from "./lib/m00.js"\nsum(1)\n' },
			main: `import { Worker } from "node:worker_threads"
new Worker(new URL("./child.mjs", import.meta.url))
`,
		},
	};
	test.each(
		(Object.keys(BESIDE) as Array<keyof typeof BESIDE>).flatMap((beside) =>
			(["restart", "watch"] as const).map((mode) => [beside, mode] as const),
		),
	)(
		"with %s beside 128 modules, each leaf edit visits no module, emits that leaf and equals a clean build (%s)",
		async (beside, mode) => {
			const target = wideProgram(1, 128, BESIDE[beside]);
			await withRebuilds(mode, target, pack, async (rebuildAfter) => {
				let expected = nodeChecksum(target);
				for (const file of [EDITED, moduleFile(100)]) {
					const text = readFileSync(path.join(target.graph.root, file), "utf8");
					const { counters, details } = await rebuildAfter(() =>
						save(target, { [file]: text.replace("valueOf() + 1;", "valueOf() + 9;") }),
					);
					expect({
						moduleVisits: counters.moduleVisits,
						emissions: counters.emissions,
						rediscoverBecause: details.rediscoverBecause ?? null,
					}).toEqual({ moduleVisits: 0, emissions: 1, rediscoverBecause: null });
					expected += 8;
					expect(checksum(target.output)).toBe(expected);
					expectControlBytes(target, pack, file);
				}
			});
		},
		180_000,
	);
});
