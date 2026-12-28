import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { requireBuild, WatchProcess } from "../../bench/poc/scaling/harness.ts";
import type { CliBuild, TraceDocument } from "../../bench/poc/scaling/harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	controlBuild,
	outputs,
	preparedPack,
	removeProjects,
	save,
	scratchRoot,
	sourceProject,
	withRebuilds,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

/** Byte-identical in the root and in `sub/`, so only its real path tells which `value.js` it loads. */
const SELECTOR = `import { value } from "./value.js"
export function current(x) {
	const missing = x > 1 ? undefined : { v: value() };
	return missing.v;
}
`;

const MAIN = `import { current } from "./current.js"
import { left } from "./a.js"
import { right } from "./b.js"
try {
	console.log(current(Number(process.argv[2])), left(), right())
} catch (error) {
	console.log(error.stack)
}
`;

/** Argument 2 throws two calls deep, so the run prints the frames of the module `current.js` reaches. */
const RUNS = [["1"], ["2"]];

/** Replaces `file` in one rename, so a watcher never sees it half written or missing. */
function replace(file: string, text: string): void {
	const temporary = `${file}.tmp`;
	writeFileSync(temporary, text);
	renameSync(temporary, file);
}

function relink(link: string, target: string): void {
	const temporary = `${link}.tmp`;
	symlinkSync(target, temporary);
	renameSync(temporary, link);
}

/** A stack trace reduced to the frames in `root`: function name and location from it. */
function programFrames(stdout: string, root: string): string {
	const base = `${pathToFileURL(realpathSync(root)).href}/`;
	const frames: Array<string> = [];
	for (const line of stdout.split("\n")) {
		const match = /^\s+at (?:(.+) \()?(file:\/\/[^)]+)\)?$/.exec(line);
		if (!match?.[2]?.startsWith(base)) continue;
		// The runtime names an anonymous function `<anonymous>` where Node prints no name.
		const name = match[1] === "<anonymous>" ? "" : (match[1] ?? "");
		frames.push(`${name} ${match[2].slice(base.length)}`.trim());
	}
	return frames.join("\n");
}

/** What each run prints, with a stack trace reduced to its program frames, or how it failed. */
function behaviour(
	command: string,
	prefix: ReadonlyArray<string>,
	root: string,
): Array<string> {
	return RUNS.map((args) => {
		const result = spawnSync(command, [...prefix, ...args], { encoding: "utf8" });
		if (result.status !== 0) return `exit ${result.status}`;
		return result.stdout.includes("\n    at ")
			? programFrames(result.stdout, root)
			: result.stdout;
	});
}

function nodeBehaviour(target: Project): Array<string> {
	return behaviour(process.execPath, [target.graph.entry], target.graph.root);
}

function productBehaviour(target: Project): Array<string> {
	return behaviour(target.output, [], target.graph.root);
}

function diagnosticsOf(result: CliBuild): string {
	return JSON.stringify(result.trace?.diagnostics ?? result.stderr);
}

function moduleIds(trace: TraceDocument): Array<string> {
	return [...new Set(trace.families.map((family) => family.id.split("#")[0]!))].sort();
}

describe.skipIf(!buildsNative)("R09 module resolution by real path", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("each edit to links, packages and files gives a clean build, the watch session and a restart Node's behaviour", async () => {
		const target = sourceProject({
			"value.js": "export function value() { return 1 }\n",
			"sub/value.js": "export function value() { return 2 }\n",
			"first.js": SELECTOR,
			"sub/second.js": SELECTOR,
			"shared.js":
				"export function left() { return 3 }\nexport function right() { return 4 }\n",
			"main.js": MAIN,
		});
		const source = target.graph.root;
		symlinkSync("first.js", path.join(source, "current.js"));
		symlinkSync("shared.js", path.join(source, "a.js"));
		symlinkSync("shared.js", path.join(source, "b.js"));

		const watched = cleanCopy(target);
		const watcher = new WatchProcess({
			entry: target.graph.entry,
			output: watched.output,
			store: watched.store,
			pack,
		});

		/**
		 * Waits for the watch session to answer the edit made after message `after`, then
		 * builds a restart on the persisted store and a clean build, and compares all
		 * three with Node.
		 */
		async function check(
			step: string,
			after: number,
			expected: { ok: true } | { ok: false; diagnostic: string },
		): Promise<{ restart: CliBuild; clean: CliBuild; node: Array<string> }> {
			const report = await watcher.next(
				(message) => message.type === "build" && message.ok === expected.ok,
				after,
				30_000,
			);
			expect(report, `${step}: the watch session rebuilds`).toBeDefined();
			const restart = build(target, pack);
			const clean = cleanCopy(target);
			const cleanBuild = build(clean, pack);
			const node = nodeBehaviour(target);
			if (expected.ok) {
				requireBuild(`${step} (restart)`, restart);
				requireBuild(`${step} (clean)`, cleanBuild);
				expect(node, `${step}: Node`).not.toContain("exit 1");
				expect(productBehaviour(clean), `${step}: clean build`).toEqual(node);
				expect(productBehaviour(watched), `${step}: watch session`).toEqual(node);
				expect(productBehaviour(target), `${step}: restart`).toEqual(node);
			} else {
				expect(node, `${step}: Node`).toEqual(RUNS.map(() => "exit 1"));
				for (const [label, result] of [
					["restart", restart],
					["clean", cleanBuild],
				] as const) {
					expect(result.status, `${step}: ${label} fails`).not.toBe(0);
					expect(diagnosticsOf(result), `${step}: ${label}`).toContain(
						expected.diagnostic,
					);
				}
				expect(JSON.stringify(report!.diagnostics), `${step}: watch session`).toContain(
					expected.diagnostic,
				);
			}
			return { restart, clean: cleanBuild, node };
		}

		try {
			const first = await check("first build", 0, { ok: true });
			expect(first.node[0]).toBe("1 3 4\n");
			// Two links to one file load one module, named by its real path.
			expect(moduleIds(first.clean.trace!)).toEqual([
				"first.js",
				"main.js",
				"shared.js",
				"value.js",
			]);
			const intact = requireBuild("intact restart", build(target, pack));
			expect(intact.mode).toBe("unchanged");
			expect(intact.counters).toMatchObject({
				jobs: 0,
				bodyOpens: 0,
				lowerings: 0,
				emissions: 0,
				linkJobs: 0,
			});

			let after = watcher.messages.length;
			relink(path.join(source, "current.js"), "sub/second.js");
			const retarget = await check("link retargeted to identical bytes", after, {
				ok: true,
			});
			expect(retarget.node[0]).toBe("2 3 4\n");
			expect(retarget.node[1]).toContain("sub/second.js:");
			expect(retarget.restart.trace!.mode).toBe("built");
			expect(retarget.restart.trace!.details.changedResolutions).toEqual([
				path.join(source, "current.js"),
			]);

			after = watcher.messages.length;
			replace(path.join(source, "sub/second.js"), `\n\n${SELECTOR}`);
			await check("source location shifted", after, { ok: true });

			after = watcher.messages.length;
			replace(path.join(source, "sub/package.json"), '{ "type": "commonjs" }\n');
			await check("package scope turned CommonJS", after, {
				ok: false,
				diagnostic: "unsupported CommonJS module",
			});

			after = watcher.messages.length;
			replace(path.join(source, "sub/package.json"), '{ "type": "module" }\n');
			await check("package scope back to ESM", after, { ok: true });

			after = watcher.messages.length;
			replace(
				target.graph.entry,
				`import { extra } from "./extra.js"\n${MAIN.replace("left(), right()", "left(), right(), extra()")}`,
			);
			await check("import of a missing file", after, {
				ok: false,
				diagnostic: 'cannot find module \\"./extra.js\\"',
			});

			after = watcher.messages.length;
			replace(path.join(source, "extra.js"), "export function extra() { return 5 }\n");
			const created = await check("missing file created", after, { ok: true });
			expect(created.node[0]).toBe("2 3 4 5\n");
		} finally {
			await watcher.quit();
		}
	}, 240_000);

	test("restarts refresh a resolve-only target that appears and disappears", () => {
		const target = sourceProject({
			"main.js": `import probe from "./probe.cjs"; await probe();`,
			"probe.cjs": `module.exports = async () => {
				const { kind } = await import("orchard-notes");
				try {
					console.log(kind, require.resolve("orchard-notes"));
				} catch (error) {
					console.log(kind, error.code);
				}
			};`,
			"node_modules/orchard-notes/package.json":
				'{"type":"module","exports":{"import":"./label.js","require":"./notes.txt"}}',
			"node_modules/orchard-notes/label.js": 'export const kind = "orchard";',
		});
		const filename = path.join(target.graph.root, "node_modules/orchard-notes/notes.txt");
		const run = (project: Project) =>
			execFileSync(project.output, [], { encoding: "utf8", timeout: 10_000 });
		function buildBoth(step: string) {
			requireBuild(`${step} (restart)`, build(target, pack));
			const clean = cleanCopy(target);
			requireBuild(`${step} (clean)`, build(clean, pack));
			return clean;
		}

		const missing = nodeReferenceOutput([target.graph.entry]);
		const initial = buildBoth("initially missing");
		expect(run(initial)).toBe(missing);
		expect(run(target)).toBe(missing);

		writeFileSync(filename, "pear");
		const present = nodeReferenceOutput([target.graph.entry]);
		const appeared = buildBoth("target appeared");
		// Run after unlinking so a filesystem fallback cannot mask a stale persisted resolution.
		unlinkSync(filename);
		expect(run(appeared)).toBe(present);
		expect(run(target)).toBe(present);

		const disappeared = buildBoth("target disappeared");
		expect(run(disappeared)).toBe(missing);
		expect(run(target)).toBe(missing);
	});

	test("a static graph reports each file that cannot load under that file's own name", () => {
		const target = sourceProject({
			"main.js":
				'import "./syntax.js"\nimport "./data.js"\nimport "./keyed.js"\nimport "./absent.js"\n',
			"syntax.js": 'import "./duplicate.js"\n',
			"duplicate.js": "let twice\nlet twice\n",
			"data.js": '\nimport "./broken.json" with { type: "json" }\n',
			"broken.json": '{\n\t"label": ,\n}\n',
			"keyed.js":
				'import "./duplicate.js"\nimport "./data.js" with { flavor: "plain" }\n',
		});
		const { status, trace } = build(target, pack);
		expect(status).toBe(1);
		expect(
			trace!
				.diagnostics!.map((diagnostic) => {
					const { file, line, column } = diagnostic as {
						file: string;
						line: number;
						column: number;
					};
					return `${file}:${line}:${column}`;
				})
				.sort(),
		).toEqual(["broken.json:2:11", "duplicate.js:2:5", "keyed.js:2:1", "main.js:4:8"]);
	});

	test("an import of JSON only takes a file that is called that", () => {
		const target = sourceProject({
			"main.js":
				'import sizes from "./sizes.js" with { type: "json" }\nconsole.log(sizes)\n',
			"sizes.js": "[42]",
		});
		const { status, trace } = build(target, pack);
		expect(status).toBe(1);
		expect(trace!.diagnostics).toMatchObject([
			{
				file: "main.js",
				line: 1,
				column: 19,
				message: expect.stringContaining('"./sizes.js" is not of type "json"') as string,
			},
		]);
	});

	test("a missing import names the file that other tools take it for", () => {
		const target = sourceProject({
			"main.js":
				'import "./plants"\nimport "./garden/"\nimport "./emitted.js"\nimport "./nowhere"\n',
			"plants.ts": "export {}\n",
			"garden/index.js": "export {}\n",
			"emitted.ts": "export {}\n",
		});
		const diagnostics = build(target, pack).trace!.diagnostics as ReadonlyArray<{
			message: string;
		}>;
		expect(
			diagnostics.map(({ message }) => message.match(/\.\/[\w./-]+/g)).sort(),
		).toEqual([
			["./emitted.js", "./emitted.ts"],
			["./garden/", "./garden/index.js"],
			["./nowhere"],
			["./plants", "./plants.ts"],
		]);
	});

	test("a static graph with a missing and an ambiguous reexport reports both and publishes no program", () => {
		const target = sourceProject({
			"main.js": 'import "./missing.js"\nimport "./ambiguous.js"\n',
			"missing.js": 'export { gone } from "./left.js"\n',
			"ambiguous.js": 'export { shared } from "./stars.js"\n',
			"stars.js": 'export * from "./left.js"\nexport * from "./right.js"\n',
			"left.js": "export const shared = 1\n",
			"right.js": "export const shared = 1\n",
		});
		const { status, trace } = build(target, pack);
		expect(status).toBe(1);
		expect(existsSync(target.output)).toBe(false);
		expect(trace!.diagnostics).toHaveLength(2);
		expect(trace!.diagnostics).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					file: "ambiguous.js",
					earlyError: { phase: "resolution", name: "SyntaxError" },
				}),
				expect.objectContaining({
					file: "missing.js",
					earlyError: { phase: "resolution", name: "SyntaxError" },
				}),
			]),
		);
	});

	test("a module outside the package root is identified, and named in frames, by its real path", () => {
		const workspace = scratchRoot();
		const shared = path.join(workspace, "shared");
		const pkg = path.join(workspace, "pkg");
		mkdirSync(shared);
		mkdirSync(pkg);
		writeFileSync(path.join(shared, "package.json"), '{ "type": "module" }\n');
		writeFileSync(
			path.join(shared, "util.js"),
			'export function util() { return 5 }\nexport function other(n) {\n\tif (n > 1) throw new Error("deep")\n\treturn 6\n}\n',
		);
		writeFileSync(path.join(pkg, "package.json"), '{ "type": "module" }\n');
		symlinkSync("../shared/util.js", path.join(pkg, "link.js"));
		writeFileSync(
			path.join(pkg, "main.js"),
			'import { util } from "../shared/util.js"\nimport { other } from "./link.js"\ntry {\n\tconsole.log(util(), other(Number(process.argv[2])))\n} catch (error) {\n\tconsole.log(error.stack)\n}\n',
		);
		mkdirSync(path.join(workspace, "out"));
		const target: Project = {
			root: workspace,
			graph: {
				root: pkg,
				entry: path.join(pkg, "main.js"),
				files: [],
				leaves: [],
				sourceBytes: 0,
			},
			options: { leaves: 0, modules: 2, variant: "wide", terms: 0 },
			store: path.join(workspace, "store"),
			output: path.join(workspace, "out", "app"),
		};
		const trace = requireBuild("outside the root", build(target, pack));
		expect(moduleIds(trace)).toEqual(["../shared/util.js", "main.js"]);
		expect(behaviour(target.output, [], workspace)).toEqual(
			behaviour(process.execPath, [target.graph.entry], workspace),
		);
	});
});

/** A package whose `exports` names `file`, one of the two it has. */
function fixturePackage(file: "a.js" | "b.js"): string {
	return `${JSON.stringify({ name: "fixture-pkg", type: "module", exports: `./${file}` })}\n`;
}

const MANIFEST = "node_modules/fixture-pkg/package.json";

/** Prints where the package lies, or why it is not found. */
const QUERY = `try {
	console.log(import.meta.resolve("fixture-pkg"))
} catch (error) {
	console.log(error.code)
}
`;

describe.skipIf(!buildsNative)("inputs that an edit adds or drops", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	function expectCorrect(target: Project): void {
		const { product, node } = outputs(target);
		expect(product).toBe(node);
		expect(
			readFileSync(target.output).equals(controlBuild(target, pack).executable),
		).toBe(true);
	}

	const queried = (main: string) =>
		sourceProject({
			"main.js": main,
			[MANIFEST]: fixturePackage("a.js"),
			"node_modules/fixture-pkg/a.js": "",
			"node_modules/fixture-pkg/b.js": "",
		});

	test.each(["restart", "watch"] as const)(
		"on %s, a package query that an edit adds follows a later edit of the manifest",
		async (mode) => {
			const target = queried("console.log(0)\n");
			await withRebuilds(mode, target, pack, async (rebuild) => {
				await rebuild(() => save(target, { "main.js": QUERY }));
				expectCorrect(target);
				await rebuild(() => save(target, { [MANIFEST]: fixturePackage("b.js") }));
				expect(outputs(target).product).toContain("/fixture-pkg/b.js");
				expectCorrect(target);
			});
		},
	);

	test.each(["restart", "watch"] as const)(
		"on %s, a query that an edit adds for a missing package finds it once it appears",
		async (mode) => {
			const target = sourceProject({
				"main.js": "console.log(0)\n",
				"staged/fixture-pkg/package.json": fixturePackage("a.js"),
				"staged/fixture-pkg/a.js": "",
			});
			await withRebuilds(mode, target, pack, async (rebuild) => {
				await rebuild(() => save(target, { "main.js": QUERY }));
				expect(outputs(target).product).toBe("ERR_MODULE_NOT_FOUND\n");
				await rebuild(() => {
					const packages = path.join(target.graph.root, "node_modules");
					renameSync(path.join(target.graph.root, "staged"), packages);
					return path.join(packages, "fixture-pkg");
				});
				expect(outputs(target).product).toContain("/fixture-pkg/a.js");
				expectCorrect(target);
			});
		},
	);

	test("a query that an edit removed costs one rediscovery and is no input after it", async () => {
		const target = queried(QUERY);
		await withRebuilds("restart", target, pack, async (rebuild) => {
			await rebuild(() => save(target, { "main.js": "console.log(0)\n" }));
			const dropped = await rebuild(() =>
				save(target, { [MANIFEST]: fixturePackage("b.js") }),
			);
			expect(dropped.counters).toMatchObject({ emissions: 0, linkJobs: 0 });
			expectCorrect(target);
			const later = await rebuild(() =>
				save(target, { [MANIFEST]: fixturePackage("a.js") }),
			);
			expect(later.mode).toBe("unchanged");
			expectCorrect(target);
		});
	});

	test("a queried manifest stays an input when a module turns out to be a worker's entry too", async () => {
		const target = queried(`import { Worker } from "node:worker_threads";
import "./job.js";
new Worker(new URL("./job.js", import.meta.url));
`);
		save(target, { "job.js": QUERY });
		await withRebuilds("restart", target, pack, async (rebuild) => {
			await rebuild(() => save(target, { [MANIFEST]: fixturePackage("b.js") }));
			expect(outputs(target).product).toContain("/fixture-pkg/b.js");
			expectCorrect(target);
		});
	});
});
