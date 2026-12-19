import {
	existsSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { editLeaf, leafConstants } from "../../bench/poc/scaling/graph.ts";
import type { LeafLocation } from "../../bench/poc/scaling/graph.ts";
import {
	build,
	canLink,
	cleanCopy,
	executableDigest,
	matchesNode,
	preparedPack,
	project,
	removeProjects,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

/** Rewrites one private leaf with a different constant of the same width, so the file size stays. */
function editSameSize(target: Project, leaf: LeafLocation): void {
	const values = leafConstants(target.options, leaf);
	values[0] = values[0]! < 10 ? (values[0]! + 1) % 10 : 10 + ((values[0]! - 9) % 90);
	editLeaf(target.graph, leaf, values);
}

function leafIn(target: Project, file: string): LeafLocation {
	return target.graph.leaves.find((leaf) => leaf.file === file)!;
}

function records(target: Project, kind: string): Array<string> {
	const directory = path.join(target.store, "records", kind);
	return readdirSync(directory).map((file) => path.join(directory, file));
}

/** Flips a byte near the end of the bucket archive the product head lists for `moduleId`. */
function damageBucket(target: Project, moduleId: string): void {
	const head = JSON.parse(readFileSync(records(target, "product")[0]!, "utf8")) as {
		value: { modules: Array<{ id: string; bucket: { archive: string } }> };
	};
	const { archive } = head.value.modules.find((module) => module.id === moduleId)!.bucket;
	const file = path.join(target.store, "segments", archive.slice(0, 2), archive.slice(2));
	const bytes = readFileSync(file);
	bytes[bytes.length - 9] = bytes[bytes.length - 9]! ^ 0xff;
	writeFileSync(file, bytes);
}

function stagingEntries(target: Project): Array<string> {
	return readdirSync(path.dirname(target.output)).filter((entry) =>
		entry.startsWith(".app."),
	);
}

describe.skipIf(!canLink)("restart reuse", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("a private leaf edit opens only its module and equals an independent clean build", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		editSameSize(target, leafIn(target, "lib/m03.js"));
		const { status, trace } = build(target, pack);
		expect(status).toBe(0);
		expect(trace!.counters.bodyOpens).toBe(1);
		expect(trace!.counters.workerLaunches).toBe(0);
		expect(matchesNode(target)).toBe(true);
		const clean = cleanCopy(target);
		expect(build(clean, pack).status).toBe(0);
		expect(executableDigest(clean)).toBe(executableDigest(target));
	});

	test("a same-size edit whose timestamps are restored is still rebuilt", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const leaf = leafIn(target, "lib/m05.js");
		const file = path.join(target.graph.root, leaf.file);
		const before = statSync(file);
		editSameSize(target, leaf);
		utimesSync(file, before.atimeMs / 1000, before.mtimeMs / 1000);
		const after = statSync(file);
		expect(after.size).toBe(before.size);
		expect(Math.trunc(after.mtimeMs)).toBe(Math.trunc(before.mtimeMs));
		expect(build(target, pack).status).toBe(0);
		expect(matchesNode(target)).toBe(true);
	});

	test("a nearer package.json that makes the modules CommonJS fails the build like Node and keeps the executable", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const before = executableDigest(target);
		writeFileSync(
			path.join(target.graph.root, "lib", "package.json"),
			'{ "type": "commonjs" }\n',
		);
		const { status, trace } = build(target, pack);
		expect(status).toBe(1);
		expect(trace!.diagnostics!.length).toBeGreaterThan(0);
		expect(executableDigest(target)).toBe(before);
	});

	test("a corrupt record of an edited module is recompiled from source", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const leaf = leafIn(target, "lib/m02.js");
		for (const file of records(target, "module")) {
			const record = JSON.parse(readFileSync(file, "utf8")) as {
				value: { outline: { id: string } };
			};
			if (record.value.outline.id === leaf.file) writeFileSync(file, "{ truncated");
		}
		editSameSize(target, leaf);
		expect(build(target, pack).status).toBe(0);
		expect(matchesNode(target)).toBe(true);
	});

	test("a damaged bucket that holds its module's only copy is detected and the module re-emitted before linking", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const before = executableDigest(target);
		damageBucket(target, "lib/m01.js");
		rmSync(target.output);
		const { status, trace } = build(target, pack);
		expect(status).toBe(0);
		expect(trace!.counters.bodyOpens).toBe(1);
		expect(executableDigest(target)).toBe(before);
	});

	test("a damaged bucket whose members are intact elsewhere is rebuilt from them without emitting", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		editSameSize(target, leafIn(target, "lib/m04.js"));
		expect(build(target, pack).status).toBe(0);
		const before = executableDigest(target);
		damageBucket(target, "lib/m04.js");
		rmSync(target.output);
		const { status, trace } = build(target, pack);
		expect(status).toBe(0);
		expect(trace!.counters.emissions).toBe(0);
		expect(executableDigest(target)).toBe(before);
	});

	test("a build killed before publishing keeps the previous executable and the next build reclaims its staging", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const before = executableDigest(target);
		editSameSize(target, leafIn(target, "lib/m04.js"));
		expect(build(target, pack, ["--fault", "kill-before-publish"]).status).toBeNull();
		expect(executableDigest(target)).toBe(before);
		expect(stagingEntries(target)).not.toEqual([]);
		expect(build(target, pack).status).toBe(0);
		expect(stagingEntries(target)).toEqual([]);
		expect(matchesNode(target)).toBe(true);
	});

	test("a build killed after publishing but before persisting is completed by the next build", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		editSameSize(target, leafIn(target, "lib/m06.js"));
		expect(build(target, pack, ["--fault", "kill-after-publish"]).status).toBeNull();
		const published = executableDigest(target);
		expect(build(target, pack).status).toBe(0);
		expect(executableDigest(target)).toBe(published);
		expect(build(target, pack).trace!.mode).toBe("unchanged");
		expect(existsSync(target.output) && matchesNode(target)).toBe(true);
	});
});
