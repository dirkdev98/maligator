import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	readFileSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prepareRunner, runnerForImage } from "../../src/runtime-pack/runner.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	controlBuild,
	executableDigest,
	matchesNode,
	patchesMachO,
	preparedPack,
	project,
	removeProjects,
	sourceProject,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

/** A trailing comment changes the module's bytes and none of its code. */
function appendComment(target: Project, file: string): void {
	appendFileSync(path.join(target.graph.root, file), "// reviewed\n");
}

describe.skipIf(!buildsNative)("links that would reproduce the product", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("an edit that leaves every link input unchanged keeps the verified executable without linking", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const before = executableDigest(target);
		appendComment(target, "lib/m02.js");
		const { status, trace } = build(target, pack);
		expect(status).toBe(0);
		expect(trace!.mode).toBe("built");
		expect(trace!.counters.linkJobs).toBe(0);
		expect(executableDigest(target)).toBe(before);
		const clean = cleanCopy(target);
		expect(build(clean, pack).status).toBe(0);
		expect(executableDigest(clean)).toBe(before);
		expect(build(target, pack).trace!.mode).toBe("unchanged");
	});

	test("an edit in code that a constant removes links the installers a clean build selects", () => {
		const removed = (global: string) => `const enabled = false;
function next(n) { if (enabled) ${global}; return n + 1; }
console.log(next(1));
`;
		const target = sourceProject({ "main.js": removed("Set") });
		expect(build(target, pack).status).toBe(0);
		writeFileSync(target.graph.entry, removed("Map"));
		expect(build(target, pack).status).toBe(0);
		const clean = cleanCopy(target);
		expect(build(clean, pack).status).toBe(0);
		expect(executableDigest(target)).toBe(executableDigest(clean));
	});

	test.each([
		{ product: "production executable", args: [] },
		{ product: "portable image", args: ["--product", "portable"] },
		...(patchesMachO
			? [{ product: "development executable", args: ["--placement", "development"] }]
			: []),
	])(
		"a $product whose source root moved to identical files names the new root in stack traces",
		({ args }) => {
			const main = "console.log(new Error('here').stack)\n";
			const files = sourceProject({
				"first/package.json": '{ "type": "module" }\n',
				"first/main.js": main,
				"second/package.json": '{ "type": "module" }\n',
				"second/main.js": main,
			});
			const link = path.join(files.graph.root, "current");
			const target = {
				...files,
				graph: { ...files.graph, entry: path.join(link, "main.js") },
			};
			symlinkSync("first", link);
			expect(build(target, pack, args).status).toBe(0);
			unlinkSync(link);
			symlinkSync("second", link);
			const { status, stderr, trace } = build(target, pack, args);
			expect(status, stderr).toBe(0);
			expect(trace!.families.filter(({ action }) => action === "emitted")).toEqual([]);
			const image = readFileSync(target.output);
			expect(image.equals(controlBuild(target, pack, args).executable)).toBe(true);
			const portable = args.includes("portable");
			const command = portable
				? runnerForImage(prepareRunner(pack), image)
				: target.output;
			const run = spawnSync(command, portable ? [target.output] : [], {
				encoding: "utf8",
			});
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toMatch(/second\/main\.js:\d+:\d+/);
			expect(run.stdout).not.toContain("first/main.js");
		},
	);

	test("an edit that leaves every link input unchanged links when the executable is not the recorded product", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const before = executableDigest(target);
		const bytes = readFileSync(target.output);
		bytes[bytes.length - 9] = bytes[bytes.length - 9]! ^ 0xff;
		writeFileSync(target.output, bytes);
		appendComment(target, "lib/m02.js");
		const { status, trace } = build(target, pack);
		expect(status).toBe(0);
		expect(trace!.counters.linkJobs).toBe(1);
		expect(executableDigest(target)).toBe(before);
		expect(matchesNode(target)).toBe(true);
	});
});
