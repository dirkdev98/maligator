import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { readMachO, writeObject } from "../../../src/compiler/macho.ts";
import { productDigest } from "../../../src/driver/image/image.ts";
import type { FamilyChange } from "../../../src/driver/image/image.ts";
import { planText } from "../../../src/driver/image/placement.ts";
import type { Placement, TextMarker } from "../../../src/driver/image/placement.ts";
import { readPack } from "../../../src/driver/pack.ts";
import type { DarwinPack } from "../../../src/driver/pack.ts";
import { cliBuild, requireBuild } from "../scaling/harness.ts";

/**
 * Development links of a program the CLI compiled, with the placement under test.
 * The CLI compiles and links a production build; its link command names the module
 * archives and the canonical family order, which are linked here again with
 * `planText`'s markers the way the driver's development link does. Family objects
 * come out of the same archives, so a patch is fed exactly what the driver would.
 */

export interface CompiledProgram {
	/** Module archives in link order. */
	readonly archives: ReadonlyArray<string>;
	/** Family symbols in their canonical text order. */
	readonly order: ReadonlyArray<string>;
	/**
	 * The program's generated link objects besides its archives, such as its
	 * installer table; without the table the pack's default one runs instead.
	 */
	readonly objects: ReadonlyArray<string>;
}

/** Compiles `entry` with a production build into `store`; returns its link inputs. */
export function compile(
	entry: string,
	store: string,
	pack: string,
	scratch: string,
): CompiledProgram {
	mkdirSync(scratch, { recursive: true });
	// Without a product to keep, even an unchanged build links, which names its inputs.
	const output = path.join(scratch, "production", "app");
	rmSync(output, { force: true });
	const trace = requireBuild(
		`compile ${entry}`,
		cliBuild({
			entry,
			output,
			store,
			pack,
			traceFile: path.join(scratch, `trace-${process.hrtime.bigint()}.json`),
		}),
	);
	const launches = (
		trace as { launches?: ReadonlyArray<{ purpose: string; argv: Array<string> }> }
	).launches;
	const argv = launches?.find((launch) => launch.purpose === "link")?.argv;
	if (argv === undefined)
		throw new Error(
			`compiling ${entry} linked nothing: ${JSON.stringify(trace.counters)}`,
		);
	const segments = path.join(path.resolve(store), "segments") + path.sep;
	const blobs = path.join(path.resolve(store), "blobs") + path.sep;
	const orderFile = argv[argv.indexOf("-order_file") + 1]!;
	return {
		archives: argv.filter((argument) => argument.startsWith(segments)),
		order: readFileSync(orderFile, "utf8").trim().split("\n"),
		objects: argv.filter(
			(argument) => argument.startsWith(blobs) && argument !== orderFile,
		),
	};
}

export interface LinkOptions {
	readonly pack: string;
	readonly placement: Placement;
	readonly reserve: number;
	readonly output: string;
	/** Text objects to place between the reserve and the program, in order. */
	readonly before?: ReadonlyArray<TextMarker>;
}

export interface LinkResult {
	readonly digest: string;
	/** `ld`'s user plus system CPU time, from the shell's `time`. */
	readonly cpuMs: number;
	readonly wallMs: number;
}

/** Links `program` for development placement into `options.output`. */
export function developmentLink(
	program: CompiledProgram,
	options: LinkOptions,
): LinkResult {
	const pack = readPack(options.pack) as DarwinPack;
	if (pack.target !== "aarch64-apple-darwin")
		throw new Error("development placement links arm64 Mach-O executables only");
	const target = { minimumOs: pack.minimumOs, sdk: pack.sdk.version };
	const before = options.before ?? [];
	const plan = planText(
		[...before.map((marker) => marker.symbol), ...program.order],
		options.reserve,
		options.placement,
		target,
	);
	mkdirSync(path.dirname(options.output), { recursive: true });
	const scratch = mkdtempSync(path.join(path.dirname(options.output), ".link-"));
	try {
		const objects = [...plan.markers, ...before].flatMap((marker, index) => {
			const file = path.join(scratch, `marker-${index}.o`);
			writeFileSync(file, marker.object);
			return [file, "-u", marker.symbol];
		});
		const orderFile = path.join(scratch, "order");
		writeFileSync(orderFile, `${plan.order.join("\n")}\n`);
		const ld = spawnSync("/usr/bin/xcrun", ["--sdk", "macosx", "--find", "ld"], {
			encoding: "utf8",
		}).stdout.trim();
		rmSync(options.output, { force: true });
		const started = performance.now();
		const result = spawnSync(
			"/bin/zsh",
			[
				"-c",
				'TIMEFMT="%mU %mS"; time "$@"',
				"zsh",
				ld,
				"-o",
				options.output,
				"-order_file",
				orderFile,
				...program.archives,
				...program.objects,
				...objects,
				...pack.linkInputs,
				...pack.linkArgs,
			],
			{ encoding: "utf8" },
		);
		const wallMs = performance.now() - started;
		if (result.status !== 0) throw new Error(`ld failed:\n${result.stderr}`);
		return {
			digest: productDigest(options.output),
			cpuMs: childCpuMs(result.stderr),
			wallMs,
		};
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/**
 * A pinned stand-in for program text: `bytes` of NOPs between the reserve and the
 * program, which no call crosses, so the reserve can lie beyond BL reach.
 */
export function nopFiller(pack: string, bytes: number): TextMarker {
	const { minimumOs, sdk } = readPack(pack) as DarwinPack;
	const nops = new Uint8Array(bytes);
	new Uint32Array(nops.buffer).fill(0xd503201f);
	return {
		symbol: "_mal_bench_filler",
		object: writeObject({
			text: { segment: "__TEXT", name: "__text", bytes: nops, relocations: [] },
			symbols: [{ name: "_mal_bench_filler", section: "text", offset: 0 }],
			minimumOs,
			sdk: sdk.version,
		}).bytes,
	};
}

/** User plus system milliseconds from the last line of zsh's `time` with `%mU %mS`. */
export function childCpuMs(stderr: string): number {
	const match = /(\d+)ms (\d+)ms\s*$/.exec(stderr);
	if (!match) throw new Error(`no CPU time in:\n${stderr}`);
	return Number(match[1]) + Number(match[2]);
}

/** User plus system CPU milliseconds of running `command` in a child process. */
export function timedChild(command: string, args: ReadonlyArray<string>): number {
	const result = spawnSync(
		"/bin/zsh",
		["-c", 'TIMEFMT="%mU %mS"; time "$@"', "zsh", command, ...args],
		{ encoding: "utf8" },
	);
	if (result.status !== 0) throw new Error(`${command} failed:\n${result.stderr}`);
	return childCpuMs(result.stderr);
}

/**
 * Every family object in `archives` by the family symbol its text defines. Store
 * segments are `ar` archives whose members are zero-padded to eight bytes; each
 * object is cut at the end of its string table.
 */
export function familyObjects(archives: ReadonlyArray<string>): Map<string, Uint8Array> {
	const objects = new Map<string, Uint8Array>();
	for (const archive of archives) {
		const bytes = readFileSync(archive);
		if (bytes.toString("latin1", 0, 8) !== "!<arch>\n")
			throw new Error(`${archive} is not an archive`);
		for (let at = 8; at + 60 <= bytes.length;) {
			const header = bytes.toString("latin1", at, at + 60);
			const size = Number(header.slice(48, 58).trim());
			const name = header.slice(0, 16).trim();
			const nameLength = name.startsWith("#1/") ? Number(name.slice(3)) : 0;
			const member = bytes.subarray(at + 60 + nameLength, at + 60 + size);
			const view = new DataView(member.buffer, member.byteOffset, member.byteLength);
			let end = member.length;
			for (let command = 32, count = view.getUint32(16, true); count > 0; count--) {
				if (view.getUint32(command, true) === 0x2)
					end = view.getUint32(command + 16, true) + view.getUint32(command + 20, true);
				command += view.getUint32(command + 4, true);
			}
			const object = member.subarray(0, end);
			const symbol = readMachO(object).symbols.find(
				(entry) =>
					(entry.type & 0x0f) === 0x0f && entry.section === 1 && entry.value === 0,
			);
			if (symbol === undefined)
				throw new Error(`a member of ${archive} defines no family`);
			objects.set(symbol.name, object);
			at += 60 + size + (size % 2);
		}
	}
	return objects;
}

/** The families whose objects differ between two compilations of the same program. */
export function familyChanges(
	before: ReadonlyMap<string, Uint8Array>,
	after: ReadonlyMap<string, Uint8Array>,
): Array<FamilyChange> {
	if (before.size !== after.size || [...before.keys()].some((name) => !after.has(name)))
		throw new Error("the edit changed the program's families");
	const changes: Array<FamilyChange> = [];
	for (const [symbol, previous] of before) {
		const next = after.get(symbol)!;
		if (Buffer.compare(previous, next) !== 0) changes.push({ symbol, previous, next });
	}
	return changes;
}
