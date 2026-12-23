import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { maligatorCacheDirectory } from "../../src/cache-root.ts";
import { readPack } from "../../src/driver/pack.ts";
import type { RuntimePack } from "../../src/driver/pack.ts";
import {
	DynamicTag,
	Relocation,
	SegmentFlag,
	SegmentType,
	content,
	cString,
	readDynamic,
	readElfFile,
	readRela,
	relocationName,
} from "../../src/driver/standalone/elf.ts";
import {
	fixedImports,
	prepareStandaloneTemplate,
	standaloneTemplateRoot,
} from "../../src/driver/standalone/template.ts";
import { writeStandaloneExecutable } from "../../src/driver/standalone/writer.ts";
import { LINUX_PACK_TARGET, prepareLinuxPack } from "../../src/runtime-pack/prepare.ts";
import { encodeSegment, sha256 } from "../../src/store/store.ts";
import { pinnedZigDownload } from "../../src/toolchain-fetch.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const cli = path.join(repositoryRoot, "src/driver/cli.ts");
const fixture = path.join(repositoryRoot, "bench/poc/fixtures/two-function/main.js");
const INPUTS = [["7"], ["0"], ["-1"], ["-0"], ["1.5"], ["2147483647"], ["abc"], []];
// Preparation cross-compiles the runtime when the artifact cache lacks it.
const PREPARE_TIMEOUT_MS = 20 * 60_000;
const LINKER_HINT = "build with --link linker to link it with the full linker";

// Preparing the pack needs the pinned Zig and Rust's x86-64 Linux standard library;
// the control and the template need ld.lld. Running needs an x86-64 Linux host.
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
const linkable = preparable && spawnSync("ld.lld", ["--version"]).status === 0;
const runnable = process.platform === "linux" && process.arch === "x64";

interface Trace {
	readonly launches: ReadonlyArray<{
		readonly purpose: string;
		readonly argv: Array<string>;
	}>;
	readonly details: { readonly installers: ReadonlyArray<string> };
}

/** What the glibc loader sees of an executable. */
function loaderView(file: string) {
	const bytes = readFileSync(file);
	const elf = readElfFile(bytes);
	const dynamicSegment = elf.segments.find(
		(segment) => segment.type === SegmentType.dynamic,
	)!;
	const dynamic = readDynamic(
		bytes.subarray(dynamicSegment.offset, dynamicSegment.offset + dynamicSegment.filesz),
	);
	const tag = (wanted: number) => dynamic.find((entry) => entry.tag === wanted)?.value;
	const sectionAt = (address: number | undefined) =>
		elf.sections.find((section) => address !== undefined && section.addr === address);
	const DT_NEEDED = 1;
	const DT_STRTAB = 5;
	const DT_FLAGS = 30;
	const DT_FLAGS_1 = 0x6ffffffb;
	const relocations: Record<string, number> = {};
	for (const table of [
		sectionAt(tag(DynamicTag.rela)),
		sectionAt(tag(DynamicTag.jmpRel)),
	])
		for (const entry of table === undefined ? [] : readRela(content(bytes, table)))
			relocations[relocationName(entry.type)] =
				(relocations[relocationName(entry.type)] ?? 0) + 1;
	const interpreter = elf.segments.find(
		(segment) => segment.type === SegmentType.interp,
	)!;
	return {
		type: elf.type,
		interpreter: cString(bytes, interpreter.offset),
		needed: dynamic
			.filter((entry) => entry.tag === DT_NEEDED)
			.map((entry) => cString(bytes, sectionAt(tag(DT_STRTAB))!.offset + entry.value)),
		flags: [tag(DT_FLAGS), tag(DT_FLAGS_1)],
		textRelocations: tag(DynamicTag.textRel) !== undefined,
		writableAndExecutable: elf.segments.some(
			(segment) =>
				(segment.flags & (SegmentFlag.write | SegmentFlag.execute)) ===
				(SegmentFlag.write | SegmentFlag.execute),
		),
		relocations,
	};
}

/**
 * The object each member of a store segment holds. The compiler writes the section
 * table last, so it ends the object; the member's digest name checks that.
 */
function segmentObjects(file: string): Array<Uint8Array> {
	const bytes = readFileSync(file);
	const objects: Array<Uint8Array> = [];
	for (let at = "!<arch>\n".length; at < bytes.length;) {
		const nameLength = Number(bytes.toString("latin1", at + 3, at + 16).trim());
		const size = Number(bytes.toString("latin1", at + 48, at + 58).trim());
		const start = at + 60 + nameLength;
		const sectionTable = Number(bytes.readBigUInt64LE(start + 40));
		const object = bytes.subarray(
			start,
			start + sectionTable + 64 * bytes.readUInt16LE(start + 60),
		);
		expect(sha256(object)).toBe(bytes.toString("latin1", at + 60, at + 124));
		objects.push(object);
		at += 60 + size;
	}
	return objects;
}

function withSectionType(object: Uint8Array, name: string, type: number): Uint8Array {
	const changed = Uint8Array.from(object);
	const index = readElfFile(changed).sections.findIndex(
		(section) => section.name === name,
	);
	const sectionTable = Number(Buffer.from(changed).readBigUInt64LE(40));
	new DataView(changed.buffer).setUint32(sectionTable + index * 64 + 4, type, true);
	return changed;
}

function withRelocationType(object: Uint8Array, from: number, to: number): Uint8Array {
	const changed = Uint8Array.from(object);
	const data = new DataView(changed.buffer);
	const table = readElfFile(changed).sections.find(
		(section) => section.name === ".rela.text",
	)!;
	for (let at = table.offset; at < table.offset + table.size; at += 24)
		if (data.getUint32(at + 8, true) === from) {
			data.setUint32(at + 8, to, true);
			return changed;
		}
	throw new Error(`.rela.text has no ${relocationName(from)}`);
}

describe.skipIf(!linkable)(`standalone ${LINUX_PACK_TARGET} executables`, () => {
	let scratch: string;
	let packJson: string;
	let pack: RuntimePack;
	let cacheDirectory: string;
	let control: string;
	let standalone: string;
	let standaloneTrace: Trace;
	let linkerArgv: Array<string>;
	/** The installers the fixture selects, as the control linked them. */
	let installers: ReadonlyArray<string>;

	const build = (output: string, link: string, environment: NodeJS.ProcessEnv) =>
		spawnSync(
			process.execPath,
			[cli, "build", fixture, "-o", output, "--pack", packJson]
				.concat(["--store", path.join(scratch, "store"), "--link", link])
				.concat(["--trace", `${output}.json`]),
			{ encoding: "utf8", env: { ...process.env, ...environment } },
		);
	/**
	 * A cache holding only a template prepared with `options`, for one build; it links
	 * the fixture's installers unless `options` names others.
	 */
	const cacheWithTemplate = (
		options: Parameters<typeof prepareStandaloneTemplate>[1],
	) => {
		const directory = mkdtempSync(path.join(scratch, "cache-"));
		prepareStandaloneTemplate(pack, {
			installers,
			...options,
			root: standaloneTemplateRoot({ MALIGATOR_CACHE_DIR: directory }),
		});
		return directory;
	};
	/** Writes the application with one extra archive before its own, as a build would. */
	const writeWith = (objects: ReadonlyArray<Uint8Array>) => {
		const extra = path.join(
			scratch,
			`extra-${sha256(Buffer.concat(objects)).slice(0, 12)}.a`,
		);
		writeFileSync(extra, encodeSegment(objects).bytes);
		const segments = path.join(scratch, "store", "segments") + path.sep;
		return () =>
			writeStandaloneExecutable({
				pack,
				inputs: [
					extra,
					...linkerArgv.filter((argument) => argument.startsWith(segments)),
				],
				order: [],
				sourceRoot: "file:///app/",
				installers,
				identifier: "app",
				templates: standaloneTemplateRoot({ MALIGATOR_CACHE_DIR: cacheDirectory }),
			});
	};
	const firstApplicationObject = () =>
		segmentObjects(
			linkerArgv.find((argument) =>
				argument.startsWith(path.join(scratch, "store", "segments") + path.sep),
			)!,
		)[0]!;

	beforeAll(() => {
		scratch = mkdtempSync(path.join(os.tmpdir(), "mal-standalone-elf-test-"));
		packJson = prepareLinuxPack().packJson;
		pack = readPack(packJson);
		control = path.join(scratch, "control");
		standalone = path.join(scratch, "standalone");
		const linked = build(control, "linker", {});
		if (linked.status !== 0)
			throw new Error(`the control build failed:\n${linked.stderr}`);
		const controlTrace = JSON.parse(readFileSync(`${control}.json`, "utf8")) as Trace;
		linkerArgv = controlTrace.launches.find((launch) => launch.purpose === "link")!.argv;
		installers = controlTrace.details.installers;
		cacheDirectory = cacheWithTemplate({});
		const written = build(standalone, "standalone", {
			MALIGATOR_CACHE_DIR: cacheDirectory,
		});
		if (written.status !== 0)
			throw new Error(`the standalone build failed:\n${written.stderr}`);
		standaloneTrace = JSON.parse(readFileSync(`${standalone}.json`, "utf8")) as Trace;
	}, PREPARE_TIMEOUT_MS);

	afterAll(() => {
		if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
	});

	it("writes the executable without launching a linker", () => {
		expect(standaloneTrace.launches.map((launch) => launch.purpose)).not.toContain(
			"link",
		);
	});

	it("leaves the loader the same libraries, flags and relocations as the ld.lld control", () => {
		expect(loaderView(standalone)).toEqual(loaderView(control));
	});

	it.runIf(runnable).each(INPUTS.map((args) => ({ args })))(
		"prints what Node prints for $args",
		({ args }) => {
			expect(execFileSync(standalone, args, { encoding: "utf8" })).toBe(
				execFileSync(process.execPath, [fixture, ...args], { encoding: "utf8" }),
			);
		},
	);

	it("rejects an application larger than every template's code region and publishes nothing", () => {
		const output = path.join(scratch, "overflow");
		const result = build(output, "standalone", {
			MALIGATOR_CACHE_DIR: cacheWithTemplate({ capacities: { code: 64 } }),
		});
		expect({ status: result.status, published: existsSync(output) }).toEqual({
			status: 1,
			published: false,
		});
		expect(result.stderr).toMatch(
			/^standalone output rejected the build: the application needs \d+ bytes in the code region, more than the 64 bytes the largest prepared template reserves\n$/,
		);
	});

	it("rejects a program whose installers no prepared template links exactly and publishes nothing", () => {
		const fewer = installers.slice(1);
		const output = path.join(scratch, "other-installers");
		const result = build(output, "standalone", {
			MALIGATOR_CACHE_DIR: cacheWithTemplate({ installers: fewer }),
		});
		expect({ status: result.status, published: existsSync(output) }).toEqual({
			status: 1,
			published: false,
		});
		expect(result.stderr).toBe(
			`standalone output rejected the build: no standalone template of runtime pack ${pack.identity} links exactly the installers this program selects (${installers.join(", ")}); prepare one with \`node src/driver/standalone/prepare.ts --pack <pack.json> --installers ${installers.join(",")}\`\n`,
		);
	});

	it("rejects a runtime symbol the template does not export and publishes nothing", () => {
		const output = path.join(scratch, "missing-import");
		const result = build(output, "standalone", {
			MALIGATOR_CACHE_DIR: cacheWithTemplate({ imports: [] }),
		});
		expect({ status: result.status, published: existsSync(output) }).toEqual({
			status: 1,
			published: false,
		});
		const missing =
			/^standalone output rejected the build: \S+ in \S+\(\w{16}\) references (\S+), which neither the application defines nor the runtime template exports\n$/.exec(
				result.stderr,
			);
		expect(fixedImports()).toContain(missing?.[1]);
	});

	it("rejects an archive member that is not an x86-64 object", () => {
		const foreign = new TextEncoder().encode("not an object\n\0\0");
		expect(writeWith([foreign])).toThrow(
			`(${sha256(foreign).slice(0, 16)}): not an ELF object; ${LINKER_HINT}`,
		);
	});

	it("rejects an object that registers static constructors", () => {
		const SHT_INIT_ARRAY = 14;
		const object = withSectionType(firstApplicationObject(), ".text", SHT_INIT_ARRAY);
		expect(writeWith([object])).toThrow(
			`section .text registers static constructors or destructors, which an executable written without a linker does not run; ${LINKER_HINT}`,
		);
	});

	it("rejects a relocation the writer does not apply", () => {
		const object = withRelocationType(
			firstApplicationObject(),
			Relocation.plt32,
			Relocation.gotpcrel,
		);
		expect(writeWith([object])).toThrow(
			/relocation R_X86_64_GOTPCREL at \.text\+0x[0-9a-f]+ against \S+ is not one the standalone writer applies; build with --link linker/,
		);
	});
});
