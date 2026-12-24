import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adHocSignature, signatureTraits } from "../../src/driver/image/codesign.ts";
import { readPack } from "../../src/driver/pack.ts";
import type { RuntimePack } from "../../src/driver/pack.ts";
import { machOFixedImports } from "../../src/driver/standalone/macho-template.ts";
import {
	Arm64Relocation,
	objectEnd,
	readExecutable,
	readMachObject,
} from "../../src/driver/standalone/macho.ts";
import {
	prepareStandaloneTemplate,
	standaloneTemplateRoot,
} from "../../src/driver/standalone/template.ts";
import { writeStandaloneExecutable } from "../../src/driver/standalone/writer.ts";
import { encodeSegment, sha256 } from "../../src/store/store.ts";
import { linksMachO, preparedPack } from "./support.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const cli = path.join(repositoryRoot, "src/driver/cli.ts");
const fixture = path.join(repositoryRoot, "bench/poc/fixtures/two-function/main.js");
const INPUTS = [["7"], ["0"], ["-1"], ["-0"], ["1.5"], ["2147483647"], ["abc"], []];
// Preparing the pack compiles the runtime when the artifact cache lacks it.
const PREPARE_TIMEOUT_MS = 20 * 60_000;
const LINKER_HINT = "build with --link linker to link it with the full linker";
const S_MOD_INIT_FUNC_POINTERS = 0x9;

interface Trace {
	readonly launches: ReadonlyArray<{
		readonly purpose: string;
		readonly argv: Array<string>;
	}>;
	readonly details: { readonly installers: ReadonlyArray<string> };
}

/** What dyld binds for an executable: the libraries it loads and the symbols it imports. */
function loaderView(file: string) {
	const lines = (option: string) =>
		execFileSync("dyld_info", [option, file], { encoding: "utf8" })
			.split("\n")
			.slice(1)
			.map((line) => line.trim())
			.filter((line) => line !== "");
	return {
		dependents: lines("-dependents"),
		imports: lines("-imports")
			.map((line) => line.replace(/^0x[0-9A-Fa-f]+\s+/, ""))
			.sort(),
	};
}

/** The objects of a store segment, each checked against the digest naming its member. */
function segmentObjects(file: string): Array<Uint8Array> {
	const bytes = readFileSync(file);
	const objects: Array<Uint8Array> = [];
	for (let at = "!<arch>\n".length; at < bytes.length;) {
		const nameLength = Number(bytes.toString("latin1", at + 3, at + 16).trim());
		const size = Number(bytes.toString("latin1", at + 48, at + 58).trim());
		const data = bytes.subarray(at + 60 + nameLength, at + 60 + size);
		const object = data.subarray(0, objectEnd(data));
		expect(sha256(object)).toBe(bytes.toString("latin1", at + 60, at + 124));
		objects.push(object);
		at += 60 + size;
	}
	return objects;
}

function withSectionType(object: Uint8Array, name: string, type: number): Uint8Array {
	const changed = Uint8Array.from(object);
	const section = readMachObject(changed).sections.find(
		(candidate) => `${candidate.segment},${candidate.name}` === name,
	)!;
	const view = new DataView(changed.buffer);
	view.setUint32(
		section.header + 64,
		(view.getUint32(section.header + 64, true) & ~0xff) | type,
		true,
	);
	return changed;
}

function withRelocationType(object: Uint8Array, from: number, to: number): Uint8Array {
	const changed = Uint8Array.from(object);
	const text = readMachObject(changed).sections.find(
		(section) => section.segment === "__TEXT" && section.name === "__text",
	)!;
	const view = new DataView(changed.buffer);
	for (let index = 0; index < text.relocationCount; index++) {
		const at = text.relocationOffset + 8 * index + 4;
		const info = view.getUint32(at, true);
		if (info >>> 28 === from) {
			view.setUint32(at, ((info & 0x0fffffff) | (to << 28)) >>> 0, true);
			return changed;
		}
	}
	throw new Error(`__TEXT,__text has no relocation of type ${from}`);
}

describe.skipIf(!linksMachO)("standalone aarch64-apple-darwin executables", () => {
	let scratch: string;
	let pack: RuntimePack;
	let packJson: string;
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
	const segmentInputs = () =>
		linkerArgv.filter((argument) =>
			argument.startsWith(path.join(scratch, "store", "segments") + path.sep),
		);
	/** Writes the application with one extra archive before its own, as a build would. */
	const writeWith = (objects: ReadonlyArray<Uint8Array>) => {
		const extra = path.join(
			scratch,
			`extra-${sha256(Buffer.concat(objects)).slice(0, 12)}.a`,
		);
		writeFileSync(extra, encodeSegment(objects).bytes);
		return () =>
			writeStandaloneExecutable({
				pack,
				inputs: [extra, ...segmentInputs()],
				order: [],
				sourceRoot: "file:///app/",
				installers,
				identifier: "app",
				templates: standaloneTemplateRoot({ MALIGATOR_CACHE_DIR: cacheDirectory }),
			});
	};
	const firstApplicationObject = () => segmentObjects(segmentInputs()[0]!)[0]!;

	beforeAll(() => {
		scratch = mkdtempSync(path.join(os.tmpdir(), "mal-standalone-macho-test-"));
		packJson = preparedPack();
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

	it("carries an ad hoc signature that strict verification accepts", () => {
		expect(
			spawnSync("codesign", ["--verify", "--strict", standalone], { encoding: "utf8" }),
		).toMatchObject({ status: 0, stderr: "" });
	});

	it("signs exactly as ld does for the same bytes", () => {
		const bytes = readFileSync(control);
		const executable = readExecutable(bytes);
		if (typeof executable === "string") throw new Error(executable);
		const signatureAt = executable.codeSignature.offset;
		const signed = adHocSignature(
			bytes.subarray(0, signatureAt),
			path.basename(control),
			signatureTraits(bytes.subarray(signatureAt)),
		);
		expect(Buffer.from(signed).equals(bytes.subarray(signatureAt))).toBe(true);
	});

	it("binds the ld control's libraries and every symbol the control imports", () => {
		const standaloneView = loaderView(standalone);
		const controlView = loaderView(control);
		expect(standaloneView.dependents).toEqual(controlView.dependents);
		// The template keeps every runtime helper alive, so it may also bind libc
		// symbols that only helpers this program never calls need.
		expect(standaloneView.imports).toEqual(expect.arrayContaining(controlView.imports));
	});

	it.each(INPUTS.map((args) => ({ args })))(
		"prints what Node prints for $args",
		({ args }) => {
			const run = (command: string, argv: ReadonlyArray<string>) => {
				const result = spawnSync(command, argv, { encoding: "utf8" });
				return { stdout: result.stdout, status: result.status };
			};
			expect(run(standalone, args)).toEqual(run(process.execPath, [fixture, ...args]));
		},
	);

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

	it("writes an unchanged program again when another template is the one that fits", () => {
		const written = (directory: string, cache: string) => {
			const output = path.join(scratch, directory, "app");
			const result = build(output, "standalone", { MALIGATOR_CACHE_DIR: cache });
			expect(result.status, result.stderr).toBe(0);
			return readFileSync(output);
		};
		const other = cacheWithTemplate({
			imports: machOFixedImports().filter((name) => !name.includes("await")),
		});
		const before = written("rebuilt", cacheDirectory);
		const clean = written("clean", other);
		expect(clean.equals(before)).toBe(false);
		expect(written("rebuilt", other).equals(clean)).toBe(true);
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
		expect(machOFixedImports()).toContain(missing?.[1]);
	});

	it("rejects an archive member that is not a Mach-O object", () => {
		const foreign = new TextEncoder().encode("not an object\n\0\0");
		expect(writeWith([foreign])).toThrow(
			`(${sha256(foreign).slice(0, 16)}): not a Mach-O object; ${LINKER_HINT}`,
		);
	});

	it("rejects an object that registers static constructors", () => {
		const object = withSectionType(
			firstApplicationObject(),
			"__TEXT,__text",
			S_MOD_INIT_FUNC_POINTERS,
		);
		expect(writeWith([object])).toThrow(
			`section __TEXT,__text registers static constructors or destructors, which an executable written without a linker does not run; ${LINKER_HINT}`,
		);
	});

	it("rejects a relocation the writer does not apply", () => {
		const object = withRelocationType(
			firstApplicationObject(),
			Arm64Relocation.branch26,
			Arm64Relocation.gotLoadPage21,
		);
		expect(writeWith([object])).toThrow(
			/relocation ARM64_RELOC_GOT_LOAD_PAGE21 at __TEXT,__text\+0x[0-9a-f]+ against \S+ is not one the standalone writer applies \(code takes branches and page addresses only\); build with --link linker/,
		);
	});
});
