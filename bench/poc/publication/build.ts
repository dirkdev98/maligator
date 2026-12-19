import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import * as a from "./arm64.ts";
import { type CodeDirectory, readCodeDirectory, writeSignature } from "./codesign.ts";
import {
	cleanLayout,
	type EncodedText,
	encodeText,
	type Layout,
	type LayoutOptions,
	mergeRanges,
	nextLayout,
	patchText,
	type Policy,
	type Range,
	type TextPatch,
} from "./layout.ts";
import {
	fileOffsetOf,
	type ImageLayout,
	parseImage,
	symbolAddress,
} from "./macho-image.ts";
import {
	GENERATION_ID_BYTES,
	generatedObject,
	type GeneratedForm,
	generationTemplate,
	mainObject,
	META,
	packObject,
} from "./objects.ts";
import { editFunction, generateProgram, Model, type Program } from "./program.ts";

export interface Toolchain {
	readonly ld: string;
	readonly sdkPath: string;
	readonly sdkVersion: string;
}

export function darwinToolchain(): Toolchain {
	if (process.platform !== "darwin" || process.arch !== "arm64") {
		throw new Error("the publication experiments need native arm64 Node on macOS");
	}
	const xcrun = (...args: Array<string>) =>
		execFileSync("/usr/bin/xcrun", ["--sdk", "macosx", ...args], {
			encoding: "utf8",
		}).trim();
	return {
		ld: xcrun("--find", "ld"),
		sdkPath: xcrun("--show-sdk-path"),
		sdkVersion: xcrun("--show-sdk-version"),
	};
}

/** Extra link inputs for the real runtime pack, after the generated objects. */
export interface RuntimePack {
	readonly inputs: ReadonlyArray<string>;
	readonly helpers: ReadonlyArray<string>;
	/** Deployment target the archives were compiled for. */
	readonly minimumOs: string;
}

/**
 * libSystem functions standing in for runtime helpers when no runtime pack is
 * linked. Generated code only branches to them on never-taken slow paths, so they
 * cost relocations, stubs and binds but never run.
 */
export const SYSTEM_HELPERS: ReadonlyArray<string> = [
	"_malloc",
	"_free",
	"_calloc",
	"_realloc",
	"_memcpy",
	"_memmove",
	"_memset",
	"_memcmp",
	"_strlen",
	"_strcmp",
	"_strncmp",
	"_strchr",
	"_abort",
	"_qsort",
	"_bsearch",
	"_snprintf",
	"_strtod",
	"_strtol",
	"_fmod",
	"_floor",
	"_ceil",
	"_pow",
	"_exp",
	"_log",
	"_sin",
	"_cos",
	"_atan2",
	"_clock_gettime",
	"_getenv",
	"_mmap",
	"_munmap",
	"_madvise",
	"_nanosleep",
	"_sched_yield",
	"_getpid",
	"_open",
	"_close",
	"_fstat",
	"_lseek",
	"_ftruncate",
	"_rename",
	"_unlink",
	"_mkdir",
	"_rmdir",
	"_pthread_mutex_lock",
	"_pthread_mutex_unlock",
	"_pthread_self",
	"_arc4random",
];

export interface ImageOptions {
	readonly seed: number;
	/** Generated code bytes; the historical CLI had 26,486,112 bytes of `__text`. */
	readonly textBytes: number;
	/** Whole-image target; the pack fills what code and metadata leave. */
	readonly imageBytes: number;
	readonly depth: number;
	readonly layout: LayoutOptions;
	readonly runtime?: RuntimePack;
}

export function linkArguments(
	toolchain: Toolchain,
	inputs: ReadonlyArray<string>,
	output: string,
	runtime: RuntimePack | undefined,
): Array<string> {
	// Function starts and local symbols would list every generated function; the
	// patcher keeps neither current, so both links leave them out.
	return [
		"-arch",
		"arm64",
		"-platform_version",
		"macos",
		runtime?.minimumOs ?? "15.0",
		toolchain.sdkVersion,
		"-syslibroot",
		toolchain.sdkPath,
		"-e",
		"_main",
		"-x",
		"-no_function_starts",
		"-o",
		output,
		...inputs,
		...(runtime?.inputs ?? []),
		"-lSystem",
	];
}

/**
 * Generated code links first: `main` and the runtime then sit next to the stubs,
 * within branch reach even when generated text exceeds 128 MiB. `main` reaches
 * generated code through ADRP and BLR, which have no such limit.
 */
export function linkOrder(
	generated: string,
	objects: { readonly main: string; readonly pack: string },
): Array<string> {
	return [generated, objects.main, objects.pack];
}

export function link(
	toolchain: Toolchain,
	inputs: ReadonlyArray<string>,
	output: string,
	runtime: RuntimePack | undefined,
): void {
	execFileSync(toolchain.ld, linkArguments(toolchain, inputs, output, runtime), {
		stdio: ["ignore", "ignore", "pipe"],
		maxBuffer: 64 * 1024 * 1024,
	});
}

export function generationId(label: string, generation: number): string {
	const id = `${label}-${generation}`
		.slice(-GENERATION_ID_BYTES)
		.padStart(GENERATION_ID_BYTES, "0");
	if (id.length !== GENERATION_ID_BYTES) throw new Error(`bad generation id ${id}`);
	return id;
}

/** Everything a resident publisher keeps about the generation on disk. */
export interface Generation {
	readonly program: Program;
	readonly layout: Layout;
	readonly id: string;
	/** Complete image bytes, signature included once signed. */
	readonly image: Buffer;
	readonly directory: CodeDirectory;
	readonly textOffset: number;
	readonly metaOffset: number;
	readonly uuidOffset: number;
	/** Text-relative helper addresses, decoded from the linked image. */
	readonly helpers: Int32Array;
}

export interface BaseImage extends Generation {
	readonly path: string;
	readonly layoutImage: ImageLayout;
	readonly objects: {
		readonly main: string;
		readonly pack: string;
		readonly generated: string;
	};
	readonly linkMs: number;
	readonly packBytes: number;
}

const SIGNATURE_PAGE = 4096;

function packBytesFor(options: ImageOptions, layout: Layout, program: Program): number {
	const signature = 32 * Math.ceil(options.imageBytes / SIGNATURE_PAGE) + SIGNATURE_PAGE;
	const fixed = 64 * 1024 + layout.capacity + META.table + 4 * program.count + signature;
	return Math.max(
		SIGNATURE_PAGE,
		Math.floor((options.imageBytes - fixed) / SIGNATURE_PAGE) * SIGNATURE_PAGE,
	);
}

/**
 * Links generation zero from the prepared form and proves the pieces agree before
 * any timing: ld's text equals this module's encoding of the same layout, and the
 * in-process signer reproduces ld's signature byte for byte.
 */
export function buildBase(
	work: string,
	toolchain: Toolchain,
	options: ImageOptions,
	label: string,
): BaseImage {
	mkdirSync(work, { recursive: true });
	const program = generateProgram({
		seed: options.seed,
		textBytes: options.textBytes,
		helpers: options.runtime?.helpers ?? SYSTEM_HELPERS,
		depth: options.depth,
	});
	const layout = cleanLayout(program, options.layout);
	const id = generationId(label, 0);
	const objects = {
		main: path.join(work, "main.o"),
		pack: path.join(work, "pack.o"),
		generated: path.join(work, `${label}-0.o`),
	};
	const packBytes = packBytesFor(options, layout, program);
	const unresolved = encodeText(program, layout, undefined);
	writeFileSync(objects.main, mainObject());
	writeFileSync(objects.pack, packObject(packBytes));
	writeFileSync(
		objects.generated,
		generatedObject(program, layout, id, "prepared", unresolved),
	);
	const output = path.join(work, label);
	const started = performance.now();
	link(toolchain, linkOrder(objects.generated, objects), output, options.runtime);
	const linkMs = performance.now() - started;
	const generation = readLinkedGeneration(output, program, layout, id, unresolved);
	return {
		...generation,
		path: output,
		layoutImage: parseImage(generation.image),
		objects,
		linkMs,
		packBytes,
	};
}

export function readLinkedGeneration(
	output: string,
	program: Program,
	layout: Layout,
	id: string,
	unresolved: EncodedText,
): Generation {
	const image = readFileSync(output);
	const layoutImage = parseImage(image);
	const textOffset = fileOffsetOf(
		layoutImage,
		symbolAddress(layoutImage, "_gen_text_start"),
	);
	const metaOffset = fileOffsetOf(layoutImage, symbolAddress(layoutImage, "_gen_meta"));
	const helpers = decodeHelpers(program, unresolved, image, textOffset);
	const directory = readCodeDirectory(image, layoutImage.codeSignature);
	const generation = {
		program,
		layout,
		id,
		image,
		directory,
		textOffset,
		metaOffset,
		uuidOffset: layoutImage.uuidOffset,
		helpers,
	};
	checkAgainstCleanEncoding(generation);
	const resigned = Buffer.from(image);
	writeSignature(resigned, directory);
	if (!resigned.equals(image)) throw new Error("in-process signature differs from ld's");
	return generation;
}

/** Reads back where ld sent each helper branch (a stub or a runtime function). */
function decodeHelpers(
	program: Program,
	encoded: EncodedText,
	image: Buffer,
	textOffset: number,
): Int32Array {
	const helpers = new Int32Array(program.helperNames.length).fill(-1);
	for (const site of [...encoded.helperSites, ...encoded.veneerRelocations]) {
		if (helpers[site.helper] !== -1) continue;
		const word = image.readUInt32LE(textOffset + site.offset);
		helpers[site.helper] = a.branch26Target(word, site.offset);
	}
	return helpers;
}

/** One function edit: index, new size and new body seed. */
export interface Edit {
	readonly index: number;
	readonly size: number;
	readonly seed: number;
}

export interface NextGeneration extends Generation {
	readonly patch: TextPatch;
	readonly relocated: boolean;
	/** File ranges that differ from the previous generation, signature excluded. */
	readonly dirty: Array<Range>;
	/** Layout, fixups and metadata updates on the in-memory image. */
	readonly layoutMs: number;
}

/**
 * Derives the next generation from `previous` by patching a copy of its image in
 * memory. The copy happens before the clock starts; a resident publisher patches
 * its retained image in place.
 */
export function nextGeneration(
	previous: Generation,
	edit: Edit,
	policy: Policy,
	id: string,
): NextGeneration {
	const image = Buffer.from(previous.image);
	const program = editFunction(previous.program, edit.index, edit.size, edit.seed);
	const started = performance.now();
	const { layout, relocated } = nextLayout(
		previous.layout,
		previous.program,
		program,
		edit.index,
		policy,
	);
	const text = image.subarray(previous.textOffset, previous.textOffset + layout.capacity);
	const patch = patchText(
		text,
		{ program: previous.program, layout: previous.layout },
		{ program, layout },
		edit.index,
		previous.helpers,
	);
	const dirty: Array<Range> = patch.text.map((range) => ({
		offset: previous.textOffset + range.offset,
		length: range.length,
	}));
	for (const i of patch.moved) {
		const at = previous.metaOffset + META.table + 4 * i;
		image.writeUInt32LE(layout.offsets[i]!, at);
		dirty.push({ offset: at, length: 4 });
	}
	generationTemplate(id).copy(image, previous.metaOffset + META.template);
	dirty.push({ offset: previous.metaOffset + META.template, length: META.templateBytes });
	createHash("sha256")
		.update(id)
		.update(previous.image.subarray(previous.uuidOffset, previous.uuidOffset + 16))
		.digest()
		.copy(image, previous.uuidOffset, 0, 16);
	dirty.push({ offset: previous.uuidOffset, length: 16 });
	const layoutMs = performance.now() - started;
	return {
		...previous,
		program,
		layout,
		id,
		image,
		patch,
		relocated,
		dirty: mergeRanges(dirty),
		layoutMs,
	};
}

/** Proves a patched generation equals a clean encoding of its own layout. */
export function checkAgainstCleanEncoding(next: Generation): void {
	const expected = encodeText(next.program, next.layout, next.helpers).bytes;
	const actual = next.image.subarray(
		next.textOffset,
		next.textOffset + next.layout.capacity,
	);
	if (!expected.equals(actual))
		throw new Error(`generation ${next.id} text differs from a clean encoding`);
	for (let i = 0; i < next.program.count; i++) {
		if (
			next.image.readUInt32LE(next.metaOffset + META.table + 4 * i) !==
			next.layout.offsets[i]
		) {
			throw new Error(`generation ${next.id} table entry ${i} is stale`);
		}
	}
}

/** Writes the generated object of a generation for a full link. */
export function writeGeneratedObject(
	file: string,
	generation: Pick<Generation, "program" | "layout" | "id">,
	form: GeneratedForm,
	unresolved?: EncodedText,
): void {
	writeFileSync(
		file,
		generatedObject(
			generation.program,
			generation.layout,
			generation.id,
			form,
			unresolved,
		),
	);
}

export interface LaunchCheck {
	readonly args: ReadonlyArray<string>;
	readonly output: string;
	readonly ms: number;
}

/**
 * Verifies a published image outside any publication clock: `codesign -v`, then
 * launches with each input and compares the output with the model.
 */
export function verifyPublished(
	file: string,
	program: Program,
	id: string,
	inputs: ReadonlyArray<readonly [number, number]>,
	model: Model = new Model(program),
): { codesignMs: number; launches: Array<LaunchCheck> } {
	const started = performance.now();
	const codesign = spawnSync("/usr/bin/codesign", ["-v", file], { encoding: "utf8" });
	const codesignMs = performance.now() - started;
	if (codesign.status !== 0) throw new Error(`codesign -v ${file}: ${codesign.stderr}`);
	const launches: Array<LaunchCheck> = [];
	for (const [start, count] of inputs) {
		const args = [String(start), String(count)];
		const launched = performance.now();
		const run = spawnSync(file, args, { encoding: "utf8" });
		const ms = performance.now() - launched;
		const expected = `gen=${id} sum=${model.checksum(start, count)}\n`;
		if (run.status !== 0 || run.stdout !== expected) {
			throw new Error(
				`${file} ${args.join(" ")}: status ${run.status} signal ${run.signal}, printed ${JSON.stringify(run.stdout)}, expected ${JSON.stringify(expected)}`,
			);
		}
		launches.push({ args, output: run.stdout.trim(), ms });
	}
	return { codesignMs, launches };
}

export function digest(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}
