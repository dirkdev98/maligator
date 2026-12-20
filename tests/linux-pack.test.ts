import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LINUX_PACK_TARGET, prepareLinuxPack } from "../bench/poc/pack/prepare.ts";
import type { PreparedLinuxPack } from "../bench/poc/pack/prepare.ts";
import { maligatorCacheDirectory } from "../src/cache-root.ts";
import { readPack } from "../src/driver/pack.ts";
import { pinnedZigDownload } from "../src/toolchain-fetch.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const cli = path.join(repositoryRoot, "src/driver/cli.ts");
const fixture = path.join(repositoryRoot, "bench/poc/fixtures/two-function/main.js");
// Preparation cross-compiles the runtime when the artifact cache lacks it.
const PREPARE_TIMEOUT_MS = 20 * 60_000;

function succeeds(command: string, args: ReadonlyArray<string>, cwd?: string): boolean {
	return spawnSync(command, args, { cwd, encoding: "utf8" }).status === 0;
}

// Preparing needs the pinned Zig and Rust's x86-64 Linux standard library; linking
// needs ld.lld. Running needs an x86-64 Linux host.
const pinnedZig = pinnedZigDownload(
	process.platform,
	process.arch,
	maligatorCacheDirectory(),
)?.executable;
const preparable =
	(process.env.ZIG !== undefined || (pinnedZig !== undefined && existsSync(pinnedZig))) &&
	spawnSync("rustup", ["target", "list", "--installed"], {
		cwd: path.join(repositoryRoot, "runtime/rust"),
		encoding: "utf8",
	})
		.stdout?.split("\n")
		.includes(LINUX_PACK_TARGET) === true;
const linkable = preparable && succeeds("ld.lld", ["--version"]);
const runnable = process.platform === "linux" && process.arch === "x64";

interface ElfExecutable {
	readonly type: number;
	readonly machine: number;
	readonly interpreter: string | undefined;
	/** Every `GLIBC_x.y[.z]` version the executable needs, as numbers. */
	readonly glibcVersions: ReadonlyArray<ReadonlyArray<number>>;
}

/** The loader contract of an x86-64 ELF executable: its program interpreter and glibc symbol versions. */
function readElfExecutable(file: string): ElfExecutable {
	const bytes = readFileSync(file);
	const u64 = (at: number) => Number(bytes.readBigUInt64LE(at));
	const programHeaders = u64(32);
	let interpreter: string | undefined;
	for (let index = 0; index < bytes.readUInt16LE(56); index++) {
		const header = programHeaders + index * bytes.readUInt16LE(54);
		const PT_INTERP = 3;
		if (bytes.readUInt32LE(header) === PT_INTERP) {
			const start = u64(header + 8);
			interpreter = bytes.toString("latin1", start, bytes.indexOf(0, start));
		}
	}
	const sectionHeaders = u64(40);
	const section = (index: number) => sectionHeaders + index * 64;
	const SHT_GNU_VERNEED = 0x6ffffffe;
	const glibcVersions: Array<Array<number>> = [];
	for (let index = 0; index < bytes.readUInt16LE(60); index++) {
		if (bytes.readUInt32LE(section(index) + 4) !== SHT_GNU_VERNEED) continue;
		const strings = u64(section(bytes.readUInt32LE(section(index) + 40)) + 24);
		const name = (offset: number) =>
			bytes.toString("latin1", strings + offset, bytes.indexOf(0, strings + offset));
		// Elf64_Verneed entries, each followed by its Elf64_Vernaux names.
		let need = u64(section(index) + 24);
		for (let left = bytes.readUInt32LE(section(index) + 44); left > 0; left--) {
			let aux = need + bytes.readUInt32LE(need + 8);
			for (let count = bytes.readUInt16LE(need + 2); count > 0; count--) {
				const version = /^GLIBC_([\d.]+)$/.exec(name(bytes.readUInt32LE(aux + 8)));
				if (version !== null) glibcVersions.push(version[1]!.split(".").map(Number));
				aux += bytes.readUInt32LE(aux + 12);
			}
			need += bytes.readUInt32LE(need + 12);
		}
	}
	return {
		type: bytes.readUInt16LE(16),
		machine: bytes.readUInt16LE(18),
		interpreter,
		glibcVersions,
	};
}

function sectionNames(file: string): Array<string> {
	const bytes = readFileSync(file);
	const headers = Number(bytes.readBigUInt64LE(40));
	const header = (index: number) => headers + index * bytes.readUInt16LE(58);
	const names = Number(bytes.readBigUInt64LE(header(bytes.readUInt16LE(62)) + 24));
	return Array.from({ length: bytes.readUInt16LE(60) }, (_, index) => {
		const start = names + bytes.readUInt32LE(header(index));
		return bytes.toString("latin1", start, bytes.indexOf(0, start));
	});
}

function newerThan(
	version: ReadonlyArray<number>,
	floor: ReadonlyArray<number>,
): boolean {
	for (let index = 0; index < Math.max(version.length, floor.length); index++) {
		const difference = (version[index] ?? 0) - (floor[index] ?? 0);
		if (difference !== 0) return difference > 0;
	}
	return false;
}

describe.skipIf(!linkable)(`${LINUX_PACK_TARGET} runtime pack`, () => {
	let scratch: string;
	let store: string;
	let pack: PreparedLinuxPack;
	let executable: string;

	beforeAll(() => {
		scratch = mkdtempSync(path.join(os.tmpdir(), "mal-linux-pack-test-"));
		store = path.join(scratch, "packs");
		pack = prepareLinuxPack({ store });
		executable = path.join(scratch, "two-function");
		const built = spawnSync(
			process.execPath,
			[
				cli,
				"build",
				fixture,
				"-o",
				executable,
				"--pack",
				pack.packJson,
				"--store",
				path.join(scratch, "store"),
			],
			{ encoding: "utf8" },
		);
		if (built.status !== 0) throw new Error(`the driver build failed:\n${built.stderr}`);
	}, PREPARE_TIMEOUT_MS);

	afterAll(() => {
		if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
	});

	it("is a manifest the driver reads for its target", () => {
		expect(readPack(pack.packJson).target).toBe(LINUX_PACK_TARGET);
	});

	it("links a position-independent x86-64 executable for the glibc loader", () => {
		const elf = readElfExecutable(executable);
		const ET_DYN = 3;
		const EM_X86_64 = 62;
		expect({
			type: elf.type,
			machine: elf.machine,
			interpreter: elf.interpreter,
		}).toEqual({
			type: ET_DYN,
			machine: EM_X86_64,
			interpreter: "/lib64/ld-linux-x86-64.so.2",
		});
	});

	it("needs no glibc symbol newer than the pack's glibc", () => {
		const floor = pack.pack.glibc.split(".").map(Number);
		const { glibcVersions } = readElfExecutable(executable);
		expect(glibcVersions.length).toBeGreaterThan(0);
		expect(glibcVersions.filter((version) => newerThan(version, floor))).toEqual([]);
	});

	it("links without the runtime's debug information", () => {
		expect(sectionNames(executable).filter((name) => name.startsWith(".debug_"))).toEqual(
			[],
		);
	});

	it
		.runIf(runnable)
		.each([["7"], ["1.5"], ["-0"], ["abc"], []].map((args) => ({ args })))(
		"prints what Node prints for $args",
		({ args }) => {
			expect(execFileSync(executable, args, { encoding: "utf8" })).toBe(
				execFileSync(process.execPath, [fixture, ...args], { encoding: "utf8" }),
			);
		},
	);

	it("reuses the prepared pack for an unchanged runtime", () => {
		const again = prepareLinuxPack({ store });
		expect({ hit: again.hit, packJson: again.packJson }).toEqual({
			hit: true,
			packJson: pack.packJson,
		});
	});
});
