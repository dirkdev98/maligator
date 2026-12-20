import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	build,
	buildsNative,
	cleanCopy,
	executableDigest,
	matchesNode,
	preparedPack,
	project,
	removeProjects,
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
