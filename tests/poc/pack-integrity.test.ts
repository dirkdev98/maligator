import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";
import { preparePack } from "../../bench/poc/pack/prepare.ts";
import { PACK_ABI_VERSION } from "../../src/compiler/abi.ts";
import { packFile, readPack } from "../../src/driver/pack.ts";
import type { PackCounter } from "../../src/driver/pack.ts";
import { Store } from "../../src/store/store.ts";
import { build, canLink, removeProjects, sourceProject } from "./support.ts";
import type { Project } from "./support.ts";

let scratch: string;

beforeEach(() => {
	scratch = mkdtempSync(path.join(os.tmpdir(), "mal-pack-integrity-"));
});

afterEach(() => {
	rmSync(scratch, { recursive: true, force: true });
});

/** A Linux pack of small stand-in files: a startup object, an archive and a glibc stub. */
function linuxPack() {
	const directory = path.join(scratch, "pack");
	const files = {
		startup: path.join(directory, "objects", "crt1.o"),
		archive: path.join(directory, "lib", "libmal_runtime.a"),
		stub: path.join(directory, "lib", "libc.so.6"),
	};
	for (const [name, file] of Object.entries(files)) {
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, `${name} bytes\n`.repeat(64));
	}
	const manifest = path.join(directory, "pack.json");
	writeFileSync(
		manifest,
		JSON.stringify({
			abiVersion: PACK_ABI_VERSION,
			target: "x86_64-unknown-linux-gnu",
			identity: "0".repeat(64),
			linkInputs: [files.startup, files.archive],
			linkArgs: ["--as-needed", files.stub],
			files: Object.values(files).map((file) => packFile(file)),
		}),
	);
	return { manifest, files };
}

function rewriteManifest(
	manifest: string,
	change: (value: Record<string, unknown>) => void,
) {
	const value = JSON.parse(readFileSync(manifest, "utf8")) as Record<string, unknown>;
	change(value);
	writeFileSync(manifest, JSON.stringify(value));
}

function countingTrust(store: Store) {
	const counts: Partial<Record<PackCounter, number>> = {};
	return {
		counts,
		trust: {
			store,
			count(counter: PackCounter, amount: number) {
				counts[counter] = (counts[counter] ?? 0) + amount;
			},
		},
	};
}

test("names a damaged glibc stub that only the link arguments mention", () => {
	const { manifest, files } = linuxPack();
	writeFileSync(files.stub, "x".repeat(statSync(files.stub).size));
	expect(() => readPack(manifest)).toThrow(`${files.stub} is damaged`);
});

test("rejects a manifest that records no file digests", () => {
	const { manifest } = linuxPack();
	rewriteManifest(manifest, (value) => delete value.files);
	expect(() => readPack(manifest)).toThrow("not a runtime pack manifest");
});

test("rejects a link input the manifest records no digest for", () => {
	const { manifest, files } = linuxPack();
	const unrecorded = path.join(path.dirname(files.archive), "libextra.a");
	writeFileSync(unrecorded, "extra");
	rewriteManifest(manifest, (value) => {
		value.linkInputs = [...(value.linkInputs as Array<string>), unrecorded];
	});
	expect(() => readPack(manifest)).toThrow(`${unrecorded} has no recorded digest`);
});

test("trusts pack files unchanged since a verified read instead of hashing them again", () => {
	const { manifest, files } = linuxPack();
	const store = new Store(path.join(scratch, "store"));
	const first = countingTrust(store);
	readPack(manifest, first.trust);
	const second = countingTrust(store);
	readPack(manifest, second.trust);
	expect([first.counts, second.counts]).toEqual([
		{
			packFilesVerified: Object.keys(files).length,
			packBytesVerified: Object.values(files).reduce(
				(total, file) => total + statSync(file).size,
				0,
			),
		},
		{ packFilesTrusted: Object.keys(files).length },
	]);
});

test("hashes a trusted file again once it is rewritten, and names its damage", () => {
	const { manifest, files } = linuxPack();
	const store = new Store(path.join(scratch, "store"));
	readPack(manifest, { store });
	writeFileSync(files.startup, "y".repeat(statSync(files.startup).size));
	expect(() => readPack(manifest, { store })).toThrow(`${files.startup} is damaged`);
});

describe.skipIf(!canLink)("a damaged prepared pack", () => {
	let store: string;
	let packJson: string;
	let target: Project;

	beforeAll(() => {
		store = mkdtempSync(path.join(os.tmpdir(), "mal-pack-integrity-store-"));
		preparePack({ store });
		target = sourceProject({
			"main.js": "const n = Number(process.argv[2]);\nconsole.log(n + 1, n * 2);\n",
		});
	}, 30 * 60_000);

	// Each test damages the pack, so the next one starts from a sound preparation.
	beforeEach(() => {
		packJson = preparePack({ store }).packJson;
	}, 5 * 60_000);

	afterAll(() => {
		removeProjects();
		if (store !== undefined) rmSync(store, { recursive: true, force: true });
	});

	test("stops the next build before linking, and the previous executable survives", () => {
		expect(build(target, packJson).status).toBe(0);
		const previous = readFileSync(target.output);
		const object = path.join(path.dirname(packJson), "objects", "pack_main.o");
		truncateSync(object, statSync(object).size - 1);
		const damaged = build(target, packJson);
		expect({ status: damaged.status, named: damaged.stderr.includes(object) }).toEqual({
			status: 1,
			named: true,
		});
		expect(readFileSync(target.output).equals(previous)).toBe(true);
		expect(execFileSync(target.output, ["7"], { encoding: "utf8" })).toBe("8 14\n");
	});

	test("is replaced by the next preparation, which the build then links against", () => {
		truncateSync(path.join(path.dirname(packJson), "lib", "libmal_poc_image.a"), 0);
		const prepared = preparePack({ store });
		expect({ hit: prepared.hit, packJson: prepared.packJson }).toEqual({
			hit: false,
			packJson,
		});
		expect(build(target, packJson).status).toBe(0);
	});
});
