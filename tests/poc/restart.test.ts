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
	buildsNative,
	cleanCopy,
	damagedLinkInputs,
	executableDigest,
	hostTarget,
	linkCommand,
	matchesNode,
	preparedPack,
	project,
	recordValue,
	removeProjects,
	storeName,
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

function records(target: Project, kind: string, area = "records"): Array<string> {
	const directory = path.join(target.store, area, kind);
	return readdirSync(directory).map((file) => path.join(directory, file));
}

interface Head {
	readonly modules: ReadonlyArray<{
		readonly id: string;
		readonly bucket: { readonly archive: string };
	}>;
}

function head(target: Project): Head {
	return recordValue<Head>(records(target, "product")[0]!);
}

interface RecordedIdentity {
	readonly mtimeNs: string;
}

/** The local record of the file identities the last build verified. */
function identitiesFile(target: Project): string {
	return records(target, "identities", "local")[0]!;
}

function identities(target: Project): {
	readonly product: { readonly identity: RecordedIdentity };
	readonly archives: Readonly<Record<string, RecordedIdentity>>;
} {
	return recordValue(identitiesFile(target));
}

/** The bucket archive the product head lists for `moduleId`. */
function bucketFile(target: Project, moduleId: string): string {
	const { archive } = head(target).modules.find(
		(module) => module.id === moduleId,
	)!.bucket;
	return path.join(target.store, "segments", archive.slice(0, 2), archive.slice(2));
}

/** Flips a byte near the end of `file` in place, keeping its inode and size. */
function flipByte(file: string): void {
	const bytes = readFileSync(file);
	bytes[bytes.length - 9] = bytes[bytes.length - 9]! ^ 0xff;
	writeFileSync(file, bytes);
}

/**
 * A whole second, which `utimes` sets exactly, so a file can get its recorded
 * modification time back after a write.
 */
const WHOLE_SECOND = Math.floor(Date.now() / 1000) - 3600;

function setWholeSecond(file: string): void {
	utimesSync(file, WHOLE_SECOND, WHOLE_SECOND);
}

function stagingEntries(target: Project): Array<string> {
	return readdirSync(path.dirname(target.output)).filter((entry) =>
		entry.startsWith(".app."),
	);
}

describe.skipIf(!buildsNative)("restart reuse", () => {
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
			const record = recordValue<{ outline: { id: string } }>(file);
			if (record.outline.id === leaf.file) writeFileSync(file, "{ truncated");
		}
		editSameSize(target, leaf);
		expect(build(target, pack).status).toBe(0);
		expect(matchesNode(target)).toBe(true);
	});

	test("a damaged bucket that holds its module's only copy is detected and the module re-emitted before linking", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const before = executableDigest(target);
		flipByte(bucketFile(target, "lib/m01.js"));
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
		flipByte(bucketFile(target, "lib/m04.js"));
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

/**
 * Linux stamps the identity record a build writes with the change time of the product
 * it just published, so by the racy-clean rule the next build hashes the product once
 * before it trusts it.
 */
const trustsJustPublished = hostTarget === "aarch64-apple-darwin";

describe.skipIf(!buildsNative)("file identities", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test.skipIf(!trustsJustPublished)(
		"a restart after running the product trusts it without reading it",
		() => {
			const target = project();
			expect(build(target, pack).status).toBe(0);
			expect(matchesNode(target)).toBe(true);
			const { trace } = build(target, pack);
			expect(trace!.mode).toBe("unchanged");
			expect(trace!.counters.productBytesHashed).toBe(0);
			expect(trace!.counters.productBytesTrusted).toBe(statSync(target.output).size);
		},
	);

	test("a product touched without a byte change is hashed once and trusted after", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		setWholeSecond(target.output);
		const touched = build(target, pack).trace!;
		expect(touched.mode).toBe("unchanged");
		expect(touched.counters.productBytesHashed).toBe(statSync(target.output).size);
		expect(build(target, pack).trace!.counters.productBytesHashed).toBe(0);
	});

	test("a product byte flipped under its recorded modification time is relinked", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const published = executableDigest(target);
		setWholeSecond(target.output);
		expect(build(target, pack).status).toBe(0);
		flipByte(target.output);
		setWholeSecond(target.output);
		expect(String(statSync(target.output, { bigint: true }).mtimeNs)).toBe(
			identities(target).product.identity.mtimeNs,
		);
		const { trace } = build(target, pack);
		expect(trace!.mode).toBe("relinked");
		expect(executableDigest(target)).toBe(published);
	});

	test("a product changed no earlier than its identity was recorded is hashed instead of trusted", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const changed = statSync(target.output).ctimeMs / 1000;
		utimesSync(identitiesFile(target), changed - 10, changed - 10);
		const { trace } = build(target, pack);
		expect(trace!.mode).toBe("unchanged");
		expect(trace!.counters.productBytesTrusted).toBe(0);
	});

	test("an edit trusts the archives of every module it did not open", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const modules = head(target).modules.length;
		editSameSize(target, leafIn(target, "lib/m03.js"));
		const { trace } = build(target, pack);
		expect(trace!.counters.bodyOpens).toBe(1);
		expect(trace!.counters.linkInputsVerified).toBe(0);
		expect(trace!.counters.linkInputsTrusted).toBe(modules - 1);
		expect(matchesNode(target)).toBe(true);
	});

	test("an archive byte flipped under its recorded modification time is caught before linking", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const archive = bucketFile(target, "lib/m01.js");
		setWholeSecond(archive);
		editSameSize(target, leafIn(target, "lib/m04.js"));
		expect(build(target, pack).status).toBe(0);
		flipByte(archive);
		setWholeSecond(archive);
		expect(String(statSync(archive, { bigint: true }).mtimeNs)).toBe(
			identities(target).archives[storeName(archive)]!.mtimeNs,
		);
		editSameSize(target, leafIn(target, "lib/m05.js"));
		const result = build(target, pack);
		expect(result.status).toBe(0);
		expect(damagedLinkInputs(linkCommand(result, target.store)!)).toEqual([]);
		const clean = cleanCopy(target);
		expect(build(clean, pack).status).toBe(0);
		expect(executableDigest(target)).toBe(executableDigest(clean));
	});
});
