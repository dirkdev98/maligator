import { execFileSync, spawnSync } from "node:child_process";
import {
	cpSync,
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
import { WatchProcess } from "../../bench/poc/scaling/harness.ts";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import { PACK_ABI_VERSION } from "../../src/compiler/abi.ts";
import {
	Assembler as ArmAssembler,
	movzW,
	RET,
} from "../../src/compiler/arm64/assembler.ts";
import { EM_AARCH64, writeElfObject } from "../../src/compiler/elf.ts";
import { writeObject } from "../../src/compiler/macho.ts";
import { Assembler as X64Assembler, RAX } from "../../src/compiler/x64/assembler.ts";
import {
	PACK_HOST_IMPORT_SLOTS,
	PACK_MANIFEST_SCHEMA,
	packFile,
	readPack,
} from "../../src/driver/pack.ts";
import type { PackFile, RuntimePack } from "../../src/driver/pack.ts";
import { prepareRunner } from "../../src/runtime-pack/runner.ts";
import { Store } from "../../src/store/store.ts";
import {
	build,
	buildsNative,
	executableDigest,
	exited,
	linkCommand,
	preparedPack,
	prepareHostPack,
	recordFiles,
	removeProjects,
	sourceProject,
	startBuild,
	stopped,
} from "./support.ts";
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
	const relative = (file: string) => path.relative(directory, file);
	const manifest = path.join(directory, "pack.json");
	writeFileSync(
		manifest,
		JSON.stringify({
			schema: PACK_MANIFEST_SCHEMA,
			abiVersion: PACK_ABI_VERSION,
			hostImportSlots: PACK_HOST_IMPORT_SLOTS,
			target: "x86_64-unknown-linux-gnu",
			glibc: "2.31",
			cpu: "x86-64",
			identity: "0".repeat(64),
			linkInputs: [relative(files.startup), relative(files.archive)],
			linkArgs: ["--as-needed", { file: relative(files.stub) }],
			installers: [],
			intlData: { path: "intl/index.json", size: 0, sha256: "0".repeat(64) },
			files: Object.values(files).map((file) => packFile(directory, relative(file))),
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

test.each(["linkInputs", "linkArgs"] as const)(
	"rejects an unrecorded file in %s",
	(field) => {
		const { manifest } = linuxPack();
		const unrecorded = "lib/libextra.a";
		writeFileSync(path.join(path.dirname(manifest), unrecorded), "extra");
		rewriteManifest(manifest, (value) => {
			const operands = value[field] as Array<unknown>;
			operands.push(field === "linkInputs" ? unrecorded : { file: unrecorded });
		});
		expect(() => readPack(manifest)).toThrow(`${unrecorded} has no recorded digest`);
	},
);

test("hashes a trusted file again once it is rewritten, and names its damage", () => {
	const { manifest, files } = linuxPack();
	const store = new Store(path.join(scratch, "store"));
	readPack(manifest, { store });
	writeFileSync(files.startup, "y".repeat(statSync(files.startup).size));
	expect(() => readPack(manifest, { store })).toThrow(`${files.startup} is damaged`);
});

test("rejects a changed recorded size even when the file is trusted", () => {
	const { manifest, files } = linuxPack();
	const store = new Store(path.join(scratch, "store"));
	readPack(manifest, { store });
	rewriteManifest(manifest, (value) => {
		const entry = (value.files as Array<{ path: string; size: number }>).find(
			({ path: file }) => file === "objects/crt1.o",
		)!;
		entry.size--;
	});
	expect(() => readPack(manifest, { store })).toThrow(`${files.startup} is damaged`);
});

describe.skipIf(!buildsNative)("a damaged prepared pack", () => {
	let store: string;
	let packJson: string;
	let target: Project;

	beforeAll(() => {
		store = mkdtempSync(path.join(os.tmpdir(), "mal-pack-integrity-store-"));
		prepareHostPack({ store });
		target = sourceProject({
			"main.js": "const n = Number(process.argv[2]);\nconsole.log(n + 1, n * 2);\n",
		});
	}, 30 * 60_000);

	// Each test damages the pack, so the next one starts from a sound preparation.
	beforeEach(() => {
		packJson = prepareHostPack({ store }).packJson;
	}, 5 * 60_000);

	afterAll(() => {
		removeProjects();
		if (store !== undefined) rmSync(store, { recursive: true, force: true });
	});

	test("an intact rebuild skips hashing pack files and skips linking", () => {
		expect(build(target, packJson).status).toBe(0);
		const restarted = build(target, packJson);
		const { trace } = restarted;
		expect(linkCommand(restarted, target.store)).toBeUndefined();
		const recorded = readPack(packJson).files.length;
		expect({
			mode: trace!.mode,
			hashed: trace!.counters.packBytesVerified,
			trusted: trace!.counters.packFilesTrusted,
		}).toEqual({ mode: "unchanged", hashed: 0, trusted: recorded });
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

	test("replaces a previously verified pack whose image archive was damaged", () => {
		expect(prepareHostPack({ store }).hit).toBe(true);
		truncateSync(path.join(path.dirname(packJson), "lib", "libmal_poc_image.a"), 0);
		const prepared = prepareHostPack({ store });
		expect({ hit: prepared.hit, packJson: prepared.packJson }).toEqual({
			hit: false,
			packJson,
		});
		expect(build(target, packJson).status).toBe(0);
	});
});

describe.skipIf(!buildsNative)("the pack of an eval-enabled program", () => {
	let store: string;

	beforeAll(() => {
		store = mkdtempSync(path.join(os.tmpdir(), "mal-pack-integrity-eval-"));
	});

	afterAll(() => {
		removeProjects();
		if (store !== undefined) rmSync(store, { recursive: true, force: true });
	});

	test(
		"links an unchanged program again when it selects another compiler archive",
		() => {
			const { packJson } = prepareHostPack({
				store,
				realmsEnabled: true,
				runtimeCompiler: true,
			});
			const directory = path.join(scratch, "pack");
			cpSync(path.dirname(packJson), directory, { recursive: true });
			const manifest = path.join(directory, "pack.json");
			const target = sourceProject({ "main.js": "console.log(1);\n" });
			const config = path.join(target.root, "eval.config.mjs");
			writeFileSync(config, "export default { engine: { eval: true } };\n");
			const run = () => build(target, manifest, ["--realms", "--config", config]);
			const first = run();
			expect(first.status, first.stderr).toBe(0);

			// The other archive has no installer for `eval`, which only a link can notice.
			rewriteManifest(manifest, (value) => {
				const [archive] = value.linkInputs as Array<string>;
				value.runtimeCompiler = { ...(value.runtimeCompiler as object), archive };
			});
			expect(run().status).toBe(1);
		},
		30 * 60_000,
	);

	test(
		"lends a portable image only its manifest, so a damaged compiler archive stops the runner instead",
		() => {
			const { packJson } = prepareHostPack({
				store,
				realmsEnabled: true,
				runtimeCompiler: true,
			});
			const target = sourceProject({ "main.js": 'console.log((0, eval)("6 * 7"));\n' });
			const config = path.join(target.root, "eval.config.mjs");
			writeFileSync(config, "export default { engine: { eval: true } };\n");
			const args = ["--product", "portable", "--realms", "--config", config];
			const first = build(target, packJson, args);
			expect(first.status, first.stderr).toBe(0);
			const image = readFileSync(target.output);

			const archive = readPack(packJson).runtimeCompiler!.archive;
			truncateSync(archive, statSync(archive).size - 1);
			const rebuilt = build(
				{ ...target, store: path.join(target.root, "clean-store") },
				packJson,
				args,
			);
			expect(rebuilt.status, rebuilt.stderr).toBe(0);
			expect(readFileSync(target.output).equals(image)).toBe(true);
			expect(() => prepareRunner(packJson)).toThrow(`${archive} is damaged`);
		},
		30 * 60_000,
	);
});

/** A strong main replaces the pack's weak entry point on both linkers. */
function exitMain(pack: RuntimePack, status: number): Uint8Array {
	if (pack.target === "x86_64-unknown-linux-gnu") {
		const assembly = new X64Assembler();
		assembly.movImm(RAX, BigInt(status));
		assembly.ret();
		const { code, relocations } = assembly.finish();
		return writeElfObject({
			text: { bytes: code, relocations },
			symbols: [{ name: "main", section: "text", offset: 0, size: code.length }],
		}).bytes;
	}
	const assembly = new ArmAssembler();
	assembly.emit(movzW(0, status));
	assembly.emit(RET);
	const { code, relocations } = assembly.finish();
	if (pack.target === "aarch64-unknown-linux-gnu")
		return writeElfObject({
			machine: EM_AARCH64,
			text: { bytes: code, relocations: [] },
			symbols: [{ name: "main", section: "text", offset: 0, size: code.length }],
		}).bytes;
	return writeObject({
		text: { segment: "__TEXT", name: "__text", bytes: code, relocations },
		symbols: [{ name: "_main", section: "text", offset: 0 }],
		minimumOs: pack.minimumOs,
		sdk: pack.sdk.version,
	}).bytes;
}

function packWithReplaceableMain(original: string, initialStatus = 0) {
	const directory = path.join(scratch, "pack");
	cpSync(path.dirname(original), directory, { recursive: true });
	const manifest = path.join(directory, "pack.json");
	const pack = readPack(manifest);
	const main = "objects/fixture-main.o";
	writeFileSync(path.join(directory, main), exitMain(pack, initialStatus));
	rewriteManifest(manifest, (value) => {
		(value.linkArgs as Array<unknown>).push({ file: main });
		(value.files as Array<PackFile>).push(packFile(directory, main));
	});
	const mainFile = path.join(directory, main);
	const replaceMain = (status = 23) => {
		writeFileSync(mainFile, exitMain(pack, status));
		rewriteManifest(manifest, (value) => {
			value.files = (value.files as Array<PackFile>).map((entry) =>
				entry.path === main ? packFile(directory, main) : entry,
			);
		});
	};
	return { manifest, mainFile, replaceMain };
}

function exitStatus(target: Project): number | null {
	return spawnSync(target.output).status;
}

function expectReplacement(target: Project, manifest: string): void {
	const reused = exitStatus(target);
	const clean = build(
		{ ...target, store: path.join(target.root, "clean-store") },
		manifest,
	);
	expect(clean.status, clean.stderr).toBe(0);
	expect({ reused, clean: exitStatus(target) }).toEqual({ reused: 23, clean: 23 });
}

describe.skipIf(!buildsNative)("same-identity pack replacement", () => {
	let original: string;

	beforeAll(() => {
		original = preparedPack();
	}, 30 * 60_000);

	afterAll(removeProjects);

	test("a fresh process relinks when a file named only by the link arguments changes", () => {
		const target = sourceProject({ "main.js": "export const answer = 42;\n" });
		const { manifest, replaceMain } = packWithReplaceableMain(original);
		const first = build(target, manifest);
		expect(first.status, first.stderr).toBe(0);
		expect(exitStatus(target)).toBe(0);

		replaceMain();
		const restarted = build(target, manifest);
		expect(restarted.status, restarted.stderr).toBe(0);
		expectReplacement(target, manifest);
	});

	test("a resident watcher relinks when a file named only by the link arguments changes", async () => {
		const target = sourceProject({ "main.js": "export const answer = 42;\n" });
		const { manifest, replaceMain } = packWithReplaceableMain(original);
		const watcher = new WatchProcess({
			entry: target.graph.entry,
			output: target.output,
			store: target.store,
			pack: manifest,
			args: ["--placement", "production"],
		});
		try {
			expect((await watcher.build(0)).ok).toBe(true);
			expect(exitStatus(target)).toBe(0);

			replaceMain();
			const after = watcher.messages.length;
			await watcher.command("rebuild");
			expect((await watcher.build(after)).ok).toBe(true);
		} finally {
			await watcher.quit();
		}
		expectReplacement(target, manifest);
	});
});

describe.skipIf(!buildsNative)("pack changes during publication", () => {
	let original: string;

	beforeAll(() => {
		original = preparedPack();
	}, 30 * 60_000);

	afterAll(removeProjects);

	test.each(["damaged", "replaced"] as const)(
		"preserves the published executable and cache head when a link operand is %s",
		async (change) => {
			const target = sourceProject({
				"main.js": 'import { answer } from "./leaf.js"; console.log(answer);',
				"leaf.js": "export const answer = 7;",
			});
			const { manifest, mainFile, replaceMain } = packWithReplaceableMain(original, 23);
			const first = build(target, manifest);
			expect(first.status, first.stderr).toBe(0);
			const previous = executableDigest(target);
			const heads = recordFiles(target.store, "product");
			expect(heads).toHaveLength(1);
			expect(exitStatus(target)).toBe(23);

			writeFileSync(path.join(target.graph.root, "leaf.js"), "export const answer = 11;");
			const paused = startBuild(target, manifest, ["--fault", "stop-before-publish"]);
			try {
				await stopped(paused.child, 10_000);
				if (change === "damaged") truncateSync(mainFile, 0);
				else replaceMain(41);
				paused.child.kill("SIGCONT");
				const { code } = await exited(paused.child);
				const trace = JSON.parse(readFileSync(paused.traceFile, "utf8")) as TraceDocument;
				const observed = {
					code,
					digest: executableDigest(target),
					status: exitStatus(target),
				};
				expect(observed).toEqual({ code: 1, digest: previous, status: 23 });
				expect(trace.error).toContain(mainFile);
				expect(recordFiles(target.store, "product")).toEqual(heads);
			} finally {
				if (paused.child.exitCode === null && paused.child.signalCode === null) {
					paused.child.kill("SIGKILL");
					await exited(paused.child);
				}
			}
		},
	);
});
