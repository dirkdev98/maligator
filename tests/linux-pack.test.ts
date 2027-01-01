import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LINUX_PACK_TARGET, prepareLinuxPack } from "../src/runtime-pack/prepare.ts";
import type { PreparedLinuxPack } from "../src/runtime-pack/prepare.ts";
import { canLinkLinuxPack } from "./poc/support.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const cli = path.join(repositoryRoot, "src/driver/cli.ts");
const fixture = path.join(repositoryRoot, "bench/poc/fixtures/two-function/main.js");
// Preparation cross-compiles the runtime when the artifact cache lacks it.
const PREPARE_TIMEOUT_MS = 20 * 60_000;

const linkable = canLinkLinuxPack(LINUX_PACK_TARGET);
const runnable = process.platform === "linux";

interface ElfExecutable {
	readonly type: number;
	readonly machine: number;
	readonly interpreter: string | undefined;
	/** Every `GLIBC_x.y[.z]` version the executable needs, as numbers. */
	readonly glibcVersions: ReadonlyArray<ReadonlyArray<number>>;
}

/** The loader contract of an ELF executable: its program interpreter and glibc symbol versions. */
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
	let preparations = 0;
	const onPrepare = () => {
		preparations++;
	};
	let executable: string;

	beforeAll(() => {
		scratch = mkdtempSync(path.join(os.tmpdir(), "mal-linux-pack-test-"));
		store = path.join(scratch, "packs");
		pack = prepareLinuxPack({ store, onPrepare });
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

	it("links a position-independent executable for the glibc loader", () => {
		const elf = readElfExecutable(executable);
		const ET_DYN = 3;
		const expected =
			LINUX_PACK_TARGET === "x86_64-unknown-linux-gnu"
				? { machine: 62, interpreter: "/lib64/ld-linux-x86-64.so.2" }
				: { machine: 183, interpreter: "/lib/ld-linux-aarch64.so.1" };
		expect({
			type: elf.type,
			machine: elf.machine,
			interpreter: elf.interpreter,
		}).toEqual({ type: ET_DYN, ...expected });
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

	it("announces the preparation of a pack, and nothing when it reuses one", () => {
		expect(preparations).toBe(1);
		prepareLinuxPack({ store, onPrepare });
		expect(preparations).toBe(1);
	});

	it("reuses the prepared pack for an unchanged runtime", () => {
		const again = prepareLinuxPack({ store });
		expect({ hit: again.hit, packJson: again.packJson }).toEqual({
			hit: true,
			packJson: pack.packJson,
		});
	});
});
