import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { maligatorCacheDirectory } from "../../cache-root.ts";
import {
	ELF_DEFINITION_SECTION,
	FRAMES_SYMBOL,
	HELPERS,
	HELPER_SYMBOLS,
} from "../../compiler/abi.ts";
import { elfSymbol } from "../../compiler/x64/elf.ts";
import { decodeRecord, isMissing, recordKey, sha256 } from "../../store/store.ts";
import { INSTALLER_ROWS_OFFSET, installerSymbol } from "../image/installers.ts";
import type { LinuxPack, RuntimePack } from "../pack.ts";
import {
	Arm64Rela,
	arm64GotPart,
	arm64RelocationName,
	relocateArm64,
} from "./arm64-elf.ts";
import {
	DynamicTag,
	EM_AARCH64,
	EM_X86_64,
	ElfType,
	RELA_SIZE,
	Relocation,
	SECTION_HEADER_SIZE,
	SHN_LORESERVE,
	SYMBOL_SIZE,
	SectionFlag,
	SectionType,
	SegmentFlag,
	SegmentType,
	SymbolBinding,
	SymbolType,
	alignUp,
	content,
	cString,
	elfMachine,
	elfMachineName,
	readDynamic,
	readElfFile,
	readRela,
	readSymbol,
	relocationName,
	view,
	writeSectionHeader,
	writeSectionTableLocation,
	writeSymbol,
} from "./elf.ts";
import type {
	ElfFile,
	ElfMachine,
	ProgramHeader,
	RelaEntry,
	SectionHeader,
	SymbolEntry,
} from "./elf.ts";
import { linkMachOTemplate, machOFixedImports } from "./macho-template.ts";
import type { MachOTemplateFields } from "./macho-template.ts";
import {
	APPLICATION_ROLES,
	APPLICATION_SYMBOLS,
	REGION_ALIGNMENT,
	REGION_NAMES,
	StringTable,
	templateStub,
} from "./stub.ts";
import type { ApplicationSymbol, Capacities, RegionRole } from "./stub.ts";

/**
 * A template is the pack's runtime linked once, with the pack's own link recipe,
 * around a place for an application that the writer later fills without a
 * linker. Deriving it is preparation, like preparing the pack: an application
 * build only reads a prepared template. Its record lists the fixed imports with
 * their addresses and every place where the runtime refers to a symbol the
 * application provides, so the writer can point them at the application. A Mach-O
 * template is described in `macho-template.ts`.
 *
 * An ELF template is linked with `ld.lld` around reserved regions: code at the end
 * of the executable segment, the rebuilt dynamic relocations and the source root at
 * the end of the first read-only segment, and definition rows and property sites
 * before `.bss`. The regions are NOBITS, so they cost address space but no file
 * bytes, and the writer trims what the application does not use. The places that
 * refer to the application come from the relocations `--emit-relocs` keeps; the
 * stored template then drops what that option added, so its symbol table matches
 * a plain link's.
 *
 * A template links the rows of exactly one set of installers, and only a program
 * that selects that set is written from it. A superset is not equivalent: an
 * installer's archive member can replace runtime definitions, as the host
 * installer replaces `mal_poc_after_run` with Node's event loop, so a program
 * written from a larger template would run what its linked control does not.
 */

/** Changes whenever the template layout or record changes meaning. */
export const STANDALONE_WRITER_VERSION = 4;
const TEMPLATE_RECORD_SCHEMA = 1;
const TEMPLATE_KIND = "standalone-template";

/**
 * Address space each region reserves by default. Unused code and read-only
 * capacity becomes a hole between segments; unused data capacity stays mapped as
 * zero pages that nothing touches.
 */
export const DEFAULT_CAPACITIES: Capacities = {
	code: 64 << 20,
	rodata: 8 << 20,
	data: 8 << 20,
};

/** Keeps every displacement between the runtime and the application within 32 bits. */
const MAXIMUM_CAPACITY = 256 << 20;

/**
 * Every symbol an ELF family may reference in the runtime: the compiler's helpers
 * and the frame descriptor; `machOFixedImports` names them for Mach-O.
 */
export function fixedImports(): Array<string> {
	return [...HELPER_SYMBOLS, FRAMES_SYMBOL]
		.filter((symbol) => symbol !== HELPERS.assetHandle)
		.map(elfSymbol)
		.sort();
}

export interface Region {
	/** Section index in the template. */
	readonly section: number;
	readonly address: number;
	readonly capacity: number;
	/** Program header index of the segment it ends or extends. */
	readonly segment: number;
}

/**
 * A place in the template that refers to a symbol the application provides:
 * `rel32`, a PC-relative displacement at `at` with `addend`, which the writer
 * rewrites; `arm64`, an A64 instruction the writer rewrites; `dynamic`, a relative
 * entry of `.rela.dyn` whose addend becomes the symbol's address plus `delta`.
 */
export type TemplateSite =
	| {
			readonly kind: "rel32";
			readonly symbol: ApplicationSymbol;
			readonly at: number;
			readonly addend: number;
	  }
	| {
			readonly kind: "arm64";
			readonly symbol: ApplicationSymbol;
			readonly at: number;
			readonly addend: number;
			readonly type: number;
	  }
	| {
			readonly kind: "dynamic";
			readonly symbol: ApplicationSymbol;
			readonly entry: number;
			readonly delta: number;
	  };

interface TemplateFfi {
	readonly host: boolean;
	readonly modules: ReadonlyArray<{
		readonly id: string;
		readonly source: string;
		readonly exports: ReadonlyArray<string>;
	}>;
}

interface TemplateIdentity {
	readonly writer: typeof STANDALONE_WRITER_VERSION;
	readonly id: string;
	readonly pack: { readonly identity: string; readonly key: string };
	/** The linker that derived the template; provenance only. */
	readonly linker: string;
	readonly ffi?: TemplateFfi;
	readonly image: { readonly size: number; readonly sha256: string };
	/** The fixed imports: every runtime symbol an application may reference, by address. */
	readonly imports: Readonly<Record<string, number>>;
	/** The installers whose rows the template links, by name, with each row's address. */
	readonly installers: Readonly<Record<string, number>>;
}

export interface MachOTemplateRecord extends TemplateIdentity, MachOTemplateFields {
	readonly format: "macho";
}

export type TemplateRecord = ElfTemplateRecord | MachOTemplateRecord;

export interface ElfTemplateRecord extends TemplateIdentity {
	readonly format: "elf";
	readonly capacities: Capacities;
	readonly regions: Readonly<Record<RegionRole, Region>>;
	readonly relocations: {
		readonly section: number;
		/** `.rela.plt`, which follows `.rela.dyn` and moves behind it as it grows. */
		readonly plt: number | undefined;
		readonly relative: number;
		/** Where the two tables end, which the read-only region follows. */
		readonly end: number;
	};
	/** Symbol table indices of the symbols the writer defines. */
	readonly symbols: Readonly<Record<ApplicationSymbol, number>>;
	readonly sites: ReadonlyArray<TemplateSite>;
}

export interface PreparedTemplate<Record extends TemplateRecord = TemplateRecord> {
	readonly directory: string;
	readonly record: Record;
}

/** Where prepared templates live: the Maligator cache unless `MALIGATOR_CACHE_DIR` moves it. */
export function standaloneTemplateRoot(
	environment: NodeJS.ProcessEnv = process.env,
): string {
	return path.join(
		maligatorCacheDirectory(undefined, environment),
		"standalone-templates",
		`v${STANDALONE_WRITER_VERSION}`,
	);
}

/**
 * The original recipe keeps pack-owned paths relative when the same template is
 * opened against a copy of the pack.
 */
function packKey(pack: RuntimePack): string {
	const { linkInputs, linkArgs, files } = pack.recipe;
	return recordKey(
		pack.identity,
		pack.target,
		linkInputs,
		linkArgs,
		files.map(({ path, size, sha256 }) => [path, size, sha256]),
	);
}

export interface PrepareTemplateOptions {
	/** Address space an ELF template reserves per region; a Mach-O template needs none. */
	readonly capacities?: Partial<Capacities>;
	/** Compiled bindings and native objects that preparation links into this template. */
	readonly ffi?: TemplateFfi & {
		readonly inputs: ReadonlyArray<string>;
		readonly imports: ReadonlyArray<string>;
	};
	/** The fixed imports the template exports; every helper and the frame descriptor by default. */
	readonly imports?: ReadonlyArray<string>;
	/**
	 * The installers a program written from the template selects, exactly; every
	 * installer the pack carries by default, the selection of a program that reads
	 * `globalThis`.
	 */
	readonly installers?: ReadonlyArray<string>;
	readonly root?: string;
	/** The linker to run: `ld.lld` from PATH for ELF and Apple `ld` through `xcrun` by default. */
	readonly linker?: string;
	readonly environment?: NodeJS.ProcessEnv;
}

/**
 * Derives the template for `pack` with its linker, verifies it and stores it, or
 * returns the stored one. Only preparation runs the linker.
 */
export function prepareStandaloneTemplate(
	pack: RuntimePack,
	options: PrepareTemplateOptions = {},
): PreparedTemplate & { readonly hit: boolean } {
	const format = pack.target === "aarch64-apple-darwin" ? "macho" : "elf";
	if (pack.recipe.linkArgs.some((arg) => typeof arg !== "string" && "directory" in arg))
		throw new Error(
			"a standalone template cannot embed an absolute search path into its pack",
		);
	const capacities = { ...DEFAULT_CAPACITIES, ...options.capacities };
	for (const [role, capacity] of Object.entries(capacities))
		if (!Number.isSafeInteger(capacity) || capacity <= 0 || capacity > MAXIMUM_CAPACITY)
			throw new Error(`the ${role} capacity must be between 1 byte and 256 MiB`);
	const imports = [
		...new Set([
			...(options.imports ?? (format === "elf" ? fixedImports() : machOFixedImports())),
			...(options.ffi?.imports ?? []),
		]),
	].sort();
	const installers = installerSet(pack, options.installers ?? pack.installers);
	const key = packKey(pack);
	const native = options.ffi;
	const ffi = native && { host: native.host, modules: native.modules };
	const id = recordKey(
		STANDALONE_WRITER_VERSION,
		key,
		format === "elf" ? capacities : format,
		imports,
		installers,
		...(native === undefined
			? []
			: [ffi, native.inputs.map((file) => sha256(readFileSync(file)))]),
	);
	const templatePack =
		native === undefined
			? pack
			: { ...pack, linkInputs: [...native.inputs, ...pack.linkInputs] };
	const root = options.root ?? standaloneTemplateRoot(options.environment);
	const directory = path.join(root, pack.identity, id);
	const existing = readTemplateRecord(directory);
	if (existing?.id === id) {
		try {
			verifyTemplateBytes(directory, existing);
			return { directory, record: existing, hit: true };
		} catch {
			// A damaged template is derived again below.
		}
	}

	const scratch = mkdtempSync(path.join(os.tmpdir(), "mal-standalone-template-"));
	try {
		const environment = options.environment ?? process.env;
		const identity: Pick<TemplateIdentity, "writer" | "id" | "pack" | "ffi"> = {
			writer: STANDALONE_WRITER_VERSION,
			id,
			pack: { identity: pack.identity, key },
			...(ffi === undefined ? {} : { ffi }),
		};
		let bytes: Uint8Array;
		let record: TemplateRecord;
		if (templatePack.target !== "aarch64-apple-darwin") {
			const linked = linkElfTemplate(
				templatePack,
				capacities,
				imports,
				installers,
				scratch,
				{
					linker: options.linker ?? "ld.lld",
					environment,
				},
			);
			bytes = linked.elf;
			record = {
				...identity,
				format: "elf",
				linker: linked.linker,
				image: { size: bytes.length, sha256: sha256(bytes) },
				capacities,
				...linked.record,
			};
		} else {
			const linked = linkMachOTemplate(templatePack, imports, installers, scratch, {
				...(options.linker === undefined ? {} : { linker: options.linker }),
				environment,
			});
			bytes = linked.bytes;
			record = {
				...identity,
				format: "macho",
				linker: linked.linker,
				image: { size: bytes.length, sha256: sha256(bytes) },
				...linked.fields,
			};
		}
		const staging = path.join(scratch, "staged");
		mkdirSync(staging);
		writeFileSync(path.join(staging, imageFile(record)), bytes);
		writeFileSync(path.join(staging, "template.json"), encodeTemplateRecord(record));
		mkdirSync(path.dirname(directory), { recursive: true });
		rmSync(directory, { recursive: true, force: true });
		try {
			renameSync(staging, directory);
		} catch (error) {
			// A concurrent preparation published the same template first.
			const raced = readTemplateRecord(directory);
			if (raced?.id !== id) throw error;
			return { directory, record: raced, hit: true };
		}
		return { directory, record, hit: false };
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/** Links an ELF template in `scratch` with `--emit-relocs` and derives its record. */
function linkElfTemplate(
	pack: LinuxPack,
	capacities: Capacities,
	imports: ReadonlyArray<string>,
	installers: ReadonlyArray<string>,
	scratch: string,
	options: { readonly linker: string; readonly environment: NodeJS.ProcessEnv },
) {
	const { linker, environment } = options;
	const stub = path.join(scratch, "stub.o");
	const machine = elfMachine(pack.target);
	writeFileSync(stub, templateStub(capacities, machine));
	const output = path.join(scratch, "template");
	const linked = spawnSync(
		linker,
		[
			"-o",
			output,
			// Keeps the runtime's relocations, which locate its references to the application.
			"--emit-relocs",
			// AArch64 relaxations can change the instruction under a retained relocation.
			...(machine === EM_AARCH64 ? ["--no-relax"] : []),
			stub,
			...pack.linkInputs,
			...pack.linkArgs,
			// Each import is a root of `--gc-sections`, so the runtime keeps every helper.
			...imports.flatMap((name) => ["-u", name]),
			// Links each installer's member, as a program's table referencing its row does.
			...installers.flatMap((name) => ["-u", elfSymbol(installerSymbol(name))]),
		],
		{ encoding: "utf8", env: environment },
	);
	if (linked.error !== undefined) {
		if ((linked.error as NodeJS.ErrnoException).code === "ENOENT")
			throw new Error(
				`${linker} is not on PATH; preparing a standalone template needs it`,
			);
		throw linked.error;
	}
	if (linked.status !== 0)
		throw new Error(`${linker} exited with ${linked.status}:\n${linked.stderr}`);
	const version = spawnSync(linker, ["--version"], {
		encoding: "utf8",
		env: environment,
	});
	return {
		...deriveTemplate(readFileSync(output), capacities, imports, installers, machine),
		linker: version.stdout.trim().split("\n")[0] ?? linker,
	};
}

/**
 * `requested` in the pack's table order, once each names an installer the pack
 * carries.
 */
export function installerSet(
	pack: RuntimePack,
	requested: ReadonlyArray<string>,
): Array<string> {
	const unknown = requested.find((name) => !pack.installers.includes(name));
	if (unknown !== undefined)
		throw new Error(
			`runtime pack ${pack.identity} has no installer named ${unknown}; it carries ${pack.installers.join(", ")}`,
		);
	return pack.installers.filter((name) => requested.includes(name));
}

/** Every intact template prepared for `pack` under `root`, smallest first. */
export function preparedTemplates(
	pack: RuntimePack,
	root: string,
	ffiTemplate?: string,
): Array<PreparedTemplate> {
	const packDirectory = path.join(root, pack.identity);
	let entries: Array<string>;
	try {
		entries = readdirSync(packDirectory);
	} catch (error) {
		if (isMissing(error)) return [];
		throw error;
	}
	const key = packKey(pack);
	const templates: Array<PreparedTemplate> = [];
	for (const entry of entries.sort()) {
		const directory = path.join(packDirectory, entry);
		const record = readTemplateRecord(directory);
		if (
			record === undefined ||
			record.id !== entry ||
			record.pack.key !== key ||
			(record.ffi === undefined ? ffiTemplate !== undefined : ffiTemplate !== entry)
		)
			continue;
		templates.push({ directory, record });
	}
	const size = ({ record }: PreparedTemplate) =>
		record.format === "elf"
			? record.capacities.code + record.capacities.rodata + record.capacities.data
			: record.image.size;
	return templates.sort((left, right) => size(left) - size(right));
}

/** The template's bytes, once they match the record's size and digest. */
export function loadTemplate<Record extends TemplateRecord>(
	template: PreparedTemplate<Record>,
): PreparedTemplate<Record> & { readonly bytes: Uint8Array } {
	return { ...template, bytes: verifyTemplateBytes(template.directory, template.record) };
}

function imageFile(record: TemplateRecord): string {
	return record.format === "elf" ? "template.elf" : "template.macho";
}

function verifyTemplateBytes(directory: string, record: TemplateRecord): Uint8Array {
	const file = path.join(directory, imageFile(record));
	let bytes: Uint8Array;
	try {
		bytes = readFileSync(file);
	} catch (error) {
		if (isMissing(error))
			throw new Error(`${file} is missing; prepare the standalone template again`);
		throw error;
	}
	const digest = sha256(bytes);
	if (bytes.length !== record.image.size || digest !== record.image.sha256)
		throw new Error(
			`${file} is damaged: it has ${bytes.length} bytes with SHA-256 ${digest}, the template recorded ${record.image.size} bytes with ${record.image.sha256}; prepare the standalone template again`,
		);
	return bytes;
}

function encodeTemplateRecord(record: TemplateRecord): Uint8Array {
	const json = JSON.stringify({
		schema: TEMPLATE_RECORD_SCHEMA,
		kind: TEMPLATE_KIND,
		key: record.id,
		value: record,
	});
	return new TextEncoder().encode(`${sha256(json)}\n${json}`);
}

export function readTemplateRecord(directory: string): TemplateRecord | undefined {
	let bytes: Uint8Array;
	try {
		bytes = readFileSync(path.join(directory, "template.json"));
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
	const envelope = decodeRecord<TemplateRecord>(bytes);
	if (
		envelope?.schema !== TEMPLATE_RECORD_SCHEMA ||
		envelope.kind !== TEMPLATE_KIND ||
		envelope.value.writer !== STANDALONE_WRITER_VERSION ||
		envelope.key !== envelope.value.id
	)
		return undefined;
	return envelope.value;
}

type DerivedRecord = Omit<
	ElfTemplateRecord,
	"writer" | "id" | "pack" | "linker" | "capacities" | "image" | "format"
>;

/**
 * Checks that a template linked with `--emit-relocs` has the shape the writer
 * relies on, records what the writer needs, and trims what that option added.
 * Any deviation stops preparation with the reason, since a writer working from a
 * misread template would publish a broken executable.
 */
export function deriveTemplate(
	raw: Uint8Array,
	capacities: Capacities,
	imports: ReadonlyArray<string>,
	installers: ReadonlyArray<string>,
	machine: ElfMachine = EM_X86_64,
): { readonly elf: Uint8Array; readonly record: DerivedRecord } {
	const fail = (message: string): never => {
		throw new Error(`the prelinked template ${message}`);
	};
	const file = readElfFile(raw);
	if (file.type !== ElfType.shared || file.machine !== machine)
		fail(`is not a position-independent ${elfMachineName(machine)} executable`);
	const arm64 = machine === EM_AARCH64;
	const dynamicTypes = arm64 ? Arm64Rela : Relocation;
	const { sections, segments } = file;
	const optionalSection = (name: string): number | undefined => {
		const found = sections.flatMap((section, index) =>
			section.name === name ? [index] : [],
		);
		if (found.length > 1) fail(`has ${found.length} sections named ${name}`);
		return found[0];
	};
	const sectionNamed = (name: string): number =>
		optionalSection(name) ?? fail(`has no section named ${name}`);

	const loads = segments.flatMap((segment, index) =>
		segment.type === SegmentType.load ? [{ ...segment, index }] : [],
	);
	const pageSize = loads[0]?.align ?? 0;
	loads.forEach((segment, position) => {
		if (
			segment.align !== pageSize ||
			pageSize < 4096 ||
			(pageSize & (pageSize - 1)) !== 0
		)
			fail("has loadable segments without one common page alignment");
		if (
			segment.offset % pageSize !== segment.vaddr % pageSize ||
			segment.filesz > segment.memsz
		)
			fail(`has a malformed loadable segment ${segment.index}`);
		const previous = loads[position - 1];
		if (
			previous !== undefined &&
			(segment.vaddr < previous.vaddr + previous.memsz ||
				segment.offset < previous.offset + previous.filesz)
		)
			fail("has overlapping or unordered loadable segments");
	});
	const relro = segments.find((segment) => segment.type === 0x6474e552);
	const allocated = (section: SectionHeader) => (section.flags & SectionFlag.alloc) !== 0;
	const segmentOf = (address: number) =>
		loads.find(
			(segment) => segment.vaddr <= address && address < segment.vaddr + segment.memsz,
		);
	const sectionsIn = (segment: ProgramHeader) =>
		sections.filter(
			(section) =>
				allocated(section) &&
				section.addr >= segment.vaddr &&
				section.addr < segment.vaddr + segment.memsz,
		);

	const regionFlags: Record<RegionRole, number> = {
		code: SectionFlag.alloc | SectionFlag.execute,
		rodata: SectionFlag.alloc,
		data: SectionFlag.alloc | SectionFlag.write,
	};
	const segmentFlags: Record<RegionRole, number> = {
		code: SegmentFlag.read | SegmentFlag.execute,
		rodata: SegmentFlag.read,
		data: SegmentFlag.read | SegmentFlag.write,
	};
	const region = (role: RegionRole): Region => {
		const index = sectionNamed(REGION_NAMES[role]);
		const section = sections[index]!;
		const permissions = SectionFlag.alloc | SectionFlag.write | SectionFlag.execute;
		if (
			section.type !== SectionType.nobits ||
			(section.flags & permissions) !== regionFlags[role] ||
			section.size !== capacities[role] ||
			section.addr % REGION_ALIGNMENT[role] !== 0
		)
			fail(`reserves its ${role} region differently than requested`);
		const segment = segmentOf(section.addr);
		if (segment === undefined || segment.flags !== segmentFlags[role])
			fail(`places its ${role} region outside a segment with its permissions`);
		return {
			section: index,
			address: section.addr,
			capacity: section.size,
			segment: segment!.index,
		};
	};
	const regions: Record<RegionRole, Region> = {
		code: region("code"),
		rodata: region("rodata"),
		data: region("data"),
	};
	const regionEnd = (role: RegionRole) => regions[role].address + regions[role].capacity;
	const insideRegion = (address: number) =>
		(Object.keys(regions) as Array<RegionRole>).find(
			(role) => address >= regions[role].address && address < regionEnd(role),
		);
	const segmentAt = (role: RegionRole) => segments[regions[role].segment]!;

	// Code and read-only regions end their segments, so the writer can trim them.
	for (const role of ["code", "rodata"] as const) {
		const segment = segmentAt(role);
		if (
			regionEnd(role) !== segment.vaddr + segment.memsz ||
			segment.vaddr + segment.filesz > regions[role].address ||
			sectionsIn(segment).some(
				(section) =>
					sections.indexOf(section) !== regions[role].section &&
					section.addr + section.size > regions[role].address,
			)
		)
			fail(`does not end a segment with its ${role} region`);
	}
	// The data region starts the zero-filled part of the last segment, before `.bss`,
	// once aligned.
	const data = segmentAt("data");
	if (
		data !== segments[loads.at(-1)!.index] ||
		regions.data.address !== alignUp(data.vaddr + data.filesz, REGION_ALIGNMENT.data) ||
		sectionsIn(data).some(
			(section) =>
				section.addr > regions.data.address && section.type !== SectionType.nobits,
		) ||
		(relro !== undefined &&
			regions.data.address < relro.vaddr + relro.memsz &&
			regions.data.address >= relro.vaddr)
	)
		fail(
			"does not start the zero-filled part of its last writable segment with the data region",
		);
	if (
		!(
			regions.rodata.segment < regions.code.segment &&
			regions.code.segment < regions.data.segment
		)
	)
		fail("orders its regions differently than the writer expects");

	// `.rela.dyn` and `.rela.plt` end the read-only segment's file content right before
	// the region, so `.rela.dyn` can grow over `.rela.plt`, which moves behind it.
	const relaIndex = sectionNamed(".rela.dyn");
	const relaDyn = sections[relaIndex]!;
	const pltIndex = optionalSection(".rela.plt");
	const relaPlt = pltIndex === undefined ? undefined : sections[pltIndex];
	const rodataSegment = segmentAt("rodata");
	const tablesEnd =
		relaPlt === undefined ? relaDyn.addr + relaDyn.size : relaPlt.addr + relaPlt.size;
	if (
		relaDyn.type !== SectionType.rela ||
		relaDyn.entsize !== RELA_SIZE ||
		segmentOf(relaDyn.addr) !==
			loads.find((segment) => segment.index === regions.rodata.segment) ||
		(relaPlt !== undefined &&
			(relaPlt.type !== SectionType.rela ||
				relaPlt.addr !== relaDyn.addr + relaDyn.size)) ||
		tablesEnd !== rodataSegment.vaddr + rodataSegment.filesz ||
		relaDyn.offset - rodataSegment.offset !== relaDyn.addr - rodataSegment.vaddr ||
		sectionsIn(rodataSegment).some(
			(section) =>
				section !== relaDyn &&
				section !== relaPlt &&
				sections.indexOf(section) !== regions.rodata.section &&
				section.addr + section.size > relaDyn.addr,
		)
	)
		fail(
			"does not end its read-only segment with .rela.dyn, .rela.plt and the read-only region",
		);

	const dynamicSegment = segments.find((segment) => segment.type === SegmentType.dynamic);
	if (dynamicSegment === undefined) fail("has no dynamic segment");
	const dynamic = readDynamic(
		raw.subarray(dynamicSegment!.offset, dynamicSegment!.offset + dynamicSegment!.filesz),
	);
	const tag = (wanted: number) => dynamic.find((entry) => entry.tag === wanted)?.value;
	for (const forbidden of [DynamicTag.rel, DynamicTag.relr, DynamicTag.textRel])
		if (tag(forbidden) !== undefined)
			fail(`has dynamic tag ${forbidden}, which the writer cannot rebuild`);
	if (
		tag(DynamicTag.rela) !== relaDyn.addr ||
		tag(DynamicTag.relaSize) !== relaDyn.size ||
		tag(DynamicTag.relaEntry) !== RELA_SIZE ||
		(relaPlt !== undefined &&
			(tag(DynamicTag.jmpRel) !== relaPlt.addr ||
				tag(DynamicTag.pltRelSize) !== relaPlt.size ||
				tag(DynamicTag.pltRel) !== DynamicTag.rela))
	)
		fail("has dynamic tags that disagree with its relocation sections");
	const relative = tag(DynamicTag.relaCount);
	const entries = readRela(content(raw, relaDyn));
	if (
		relative === undefined ||
		entries.slice(0, relative).some((entry) => entry.type !== dynamicTypes.relative) ||
		entries[relative]?.type === dynamicTypes.relative
	)
		fail("does not lead .rela.dyn with exactly DT_RELACOUNT relative relocations");

	// Symbols: the fixed imports and the application symbols the writer redefines.
	const own = symbolTable(raw, file, fail);
	const runtimeAddress = (name: string) => {
		const symbol = own.definition(name);
		const section = sections[symbol.section];
		if (
			section === undefined ||
			!allocated(section) ||
			insideRegion(symbol.value) !== undefined
		)
			fail(`defines its import ${name} outside the runtime`);
		return symbol.value;
	};
	const importAddresses = Object.fromEntries(
		imports.map((name) => [name, runtimeAddress(name)]),
	);
	const installerRows = Object.fromEntries(
		installers.map((name) => [name, runtimeAddress(elfSymbol(installerSymbol(name)))]),
	);
	const symbols = Object.fromEntries(
		APPLICATION_ROLES.map((role) => [
			role,
			own.definition(APPLICATION_SYMBOLS[role]).index,
		]),
	) as Record<ApplicationSymbol, number>;
	const anchor = sectionNamed(ELF_DEFINITION_SECTION);
	const symbolOf = (role: ApplicationSymbol) => own.read(symbols[role]);
	if (
		symbolOf("entry").value !== regions.code.address ||
		symbolOf("sourceRoot").value !== regions.rodata.address ||
		symbolOf("definitionsStart").section !== anchor ||
		symbolOf("definitionsStop").section !== anchor ||
		symbolOf("installerCount").value !== regions.data.address ||
		symbolOf("installerRows").value !== regions.data.address + INSTALLER_ROWS_OFFSET
	)
		fail("does not define the application symbols where its stub placed them");

	const applicationSymbol = new Map(
		APPLICATION_ROLES.map((role) => [symbols[role], role] as const),
	);
	const regionNamed = (section: SectionHeader | undefined) =>
		(Object.keys(REGION_NAMES) as Array<RegionRole>).find(
			(role) => section?.name === REGION_NAMES[role],
		);

	// Every runtime reference to an application symbol becomes a site; any other
	// reference into a region would read bytes the writer replaces.
	const fileOffset = (address: number) => {
		const segment = segmentOf(address);
		if (segment === undefined || address >= segment.vaddr + segment.filesz)
			fail(`refers to unmapped address 0x${address.toString(16)}`);
		return segment!.offset + address - segment!.vaddr;
	};
	const rawData = view(raw);
	const dynamicEntry = (slot: number, addend: number) => {
		const index = entries.findIndex((entry) => entry.offset === slot);
		const entry = entries[index];
		if (entry?.type !== dynamicTypes.relative || entry.addend !== addend)
			return undefined;
		if (rawData.getBigUint64(fileOffset(slot), true) !== 0n)
			fail(`applies its dynamic relocation at 0x${slot.toString(16)} in place`);
		return index;
	};
	const sites: Array<TemplateSite> = [];
	const recorded = new Map<number, Extract<TemplateSite, { kind: "dynamic" }>>();
	const recordDynamic = (site: Extract<TemplateSite, { kind: "dynamic" }>) => {
		const previous = recorded.get(site.entry);
		// Several loads can share a GOT slot if they continue to address the same bytes.
		if (previous === undefined) {
			recorded.set(site.entry, site);
			sites.push(site);
		} else if (previous.symbol !== site.symbol || previous.delta !== site.delta)
			fail(
				`shares the relative relocation for ${APPLICATION_SYMBOLS[site.symbol]} with another application symbol`,
			);
	};
	const got = new Map<ApplicationSymbol, Map<number, Array<RelaEntry>>>();
	for (const table of sections) {
		if (table.type !== SectionType.rela || allocated(table)) continue;
		const target = sections[table.info];
		if (target === undefined || !allocated(target)) continue;
		for (const relocation of readRela(content(raw, table))) {
			const at = relocation.offset;
			const name = applicationSymbol.get(relocation.symbol);
			const symbol = own.read(relocation.symbol);
			if (name === undefined) {
				const role =
					regionNamed(sections[symbol.section]) ??
					(symbol.type === SymbolType.section || symbol.section === 0
						? undefined
						: insideRegion(symbol.value));
				if (role !== undefined)
					fail(`refers to its ${role} region at 0x${at.toString(16)}`);
				continue;
			}
			if (
				arm64 &&
				(relocation.type === Arm64Rela.gotPage || relocation.type === Arm64Rela.gotLoad)
			) {
				const part = arm64GotPart(
					rawData.getUint32(fileOffset(at), true),
					at,
					relocation.type,
				);
				const target = symbol.value + relocation.addend;
				const targets = got.get(name) ?? new Map<number, Array<RelaEntry>>();
				const slots = targets.get(target) ?? entries;
				targets.set(
					target,
					slots.filter(
						(entry) =>
							entry.type === Arm64Rela.relative &&
							entry.addend === target &&
							(relocation.type === Arm64Rela.gotPage
								? entry.offset - (entry.offset % 4096) === part
								: entry.offset % 4096 === part),
					),
				);
				got.set(name, targets);
				continue;
			}
			const site = arm64
				? classifyArm64Site(name, relocation, symbol.value, {
						word: () => rawData.getUint32(fileOffset(at), true),
						dynamicEntry,
						fail,
					})
				: classifySite(name, relocation, symbol.value, {
						displacement: () => rawData.getInt32(fileOffset(at), true),
						dynamicEntry,
						fail,
					});
			if (site.kind === "dynamic") recordDynamic(site);
			else sites.push(site);
		}
	}
	// The empty definition table's bounds initially have the same address. Both
	// halves of each GOT reference identify which slot belongs to which bound.
	for (const [symbol, targets] of got)
		for (const [target, slots] of targets) {
			const slot = slots.length === 1 ? slots[0] : undefined;
			const entry = slot && dynamicEntry(slot.offset, target);
			if (entry === undefined)
				return fail(
					`does not resolve ${APPLICATION_SYMBOLS[symbol]} to a unique GOT slot`,
				);
			recordDynamic({
				kind: "dynamic",
				symbol,
				entry,
				delta: target - symbolOf(symbol).value,
			});
		}
	if (!sites.some((site) => site.symbol === "entry"))
		fail(
			`never refers to ${APPLICATION_SYMBOLS.entry}, so it cannot start an application`,
		);
	const checkDynamic = (list: ReadonlyArray<RelaEntry>, allowAppReferences = false) =>
		list.forEach((entry, index) => {
			if (insideRegion(entry.offset) !== undefined)
				fail(`relocates its region at 0x${entry.offset.toString(16)} at load time`);
			const pointsIn =
				(entry.type === dynamicTypes.relative || entry.type === dynamicTypes.irelative) &&
				insideRegion(entry.addend) !== undefined;
			if (pointsIn && !(allowAppReferences && recorded.has(index)))
				fail(`points into its region from 0x${entry.offset.toString(16)} at load time`);
		});
	checkDynamic(entries, true);
	if (relaPlt !== undefined) checkDynamic(readRela(content(raw, relaPlt)));
	checkUnwind(raw, sections, regions.code, fail);

	const trimmed = trimTemplate(raw, file, fail);
	const remapped = (role: RegionRole) => ({
		...regions[role],
		section: trimmed.section(regions[role].section),
	});
	return {
		elf: trimmed.bytes,
		record: {
			imports: importAddresses,
			installers: installerRows,
			regions: {
				code: remapped("code"),
				rodata: remapped("rodata"),
				data: remapped("data"),
			},
			relocations: {
				section: trimmed.section(relaIndex),
				plt: pltIndex === undefined ? undefined : trimmed.section(pltIndex),
				relative: relative!,
				end: tablesEnd,
			},
			symbols: Object.fromEntries(
				APPLICATION_ROLES.map((role) => [role, trimmed.symbol(symbols[role])]),
			) as Record<ApplicationSymbol, number>,
			sites,
		},
	};
}

/** Reads a template's symbol table and finds the one definition of a name. */
function symbolTable(raw: Uint8Array, file: ElfFile, fail: (message: string) => never) {
	const symtab = file.sections.find((section) => section.type === SectionType.symtab);
	if (symtab === undefined) return fail("has no symbol table");
	const strtab = file.sections[symtab.link]!;
	const data = view(content(raw, symtab));
	const read = (index: number) => readSymbol(data, index * SYMBOL_SIZE);
	const name = (index: number) => cString(raw, strtab.offset + read(index).nameOffset);
	const definitions = new Map<string, Array<number>>();
	for (let index = 1; index < symtab.size / SYMBOL_SIZE; index++) {
		const symbol = read(index);
		if (
			symbol.section === 0 ||
			symbol.section >= SHN_LORESERVE ||
			symbol.type === SymbolType.section
		)
			continue;
		const list = definitions.get(name(index)) ?? [];
		list.push(index);
		definitions.set(name(index), list);
	}
	const definition = (wanted: string) => {
		const found = definitions.get(wanted) ?? [];
		const globals = found.filter((index) => read(index).binding !== SymbolBinding.local);
		const chosen = globals.length > 0 ? globals : found;
		if (chosen.length !== 1) fail(`defines ${wanted} ${chosen.length} times`);
		return { index: chosen[0]!, ...read(chosen[0]!) };
	};
	return { read, definition };
}

function classifySite(
	symbol: ApplicationSymbol,
	relocation: RelaEntry,
	value: number,
	access: {
		readonly displacement: () => number;
		readonly dynamicEntry: (slot: number, addend: number) => number | undefined;
		readonly fail: (message: string) => never;
	},
): TemplateSite {
	const at = relocation.offset;
	const where = `${relocationName(relocation.type)} to ${APPLICATION_SYMBOLS[symbol]} at 0x${at.toString(16)}`;
	switch (relocation.type) {
		case Relocation.pc32:
		case Relocation.plt32:
			if (access.displacement() !== value + relocation.addend - at)
				access.fail(`does not hold the resolved ${where}`);
			return { kind: "rel32", symbol, at, addend: relocation.addend };
		case Relocation.gotpcrel:
		case Relocation.gotpcrelx:
		case Relocation.rexGotpcrelx: {
			// The linker relaxed the load to a direct reference, or kept a GOT slot.
			const target = at + access.displacement() - relocation.addend;
			if (target === value)
				return { kind: "rel32", symbol, at, addend: relocation.addend };
			const entry = access.dynamicEntry(target, value);
			if (entry === undefined)
				return access.fail(`resolves ${where} to neither the symbol nor its GOT slot`);
			return { kind: "dynamic", symbol, entry, delta: 0 };
		}
		case Relocation.abs64: {
			const entry = access.dynamicEntry(at, value + relocation.addend);
			if (entry === undefined)
				return access.fail(`has no relative relocation for ${where}`);
			return { kind: "dynamic", symbol, entry, delta: relocation.addend };
		}
		default:
			return access.fail(`refers with ${where}, which the writer cannot rewrite`);
	}
}

function classifyArm64Site(
	symbol: ApplicationSymbol,
	relocation: RelaEntry,
	value: number,
	access: {
		readonly word: () => number;
		readonly dynamicEntry: (slot: number, addend: number) => number | undefined;
		readonly fail: (message: string) => never;
	},
): TemplateSite {
	const { offset: at, type, addend } = relocation;
	const target = value + addend;
	const where = `${arm64RelocationName(type)} to ${APPLICATION_SYMBOLS[symbol]} at 0x${at.toString(16)}`;
	if (type === Arm64Rela.pointer64) {
		const entry = access.dynamicEntry(at, target);
		if (entry === undefined)
			return access.fail(`has no relative relocation for ${where}`);
		return { kind: "dynamic", symbol, entry, delta: addend };
	}
	const word = access.word();
	try {
		if (relocateArm64(word, at, target, type, where) === word)
			return { kind: "arm64", symbol, at, addend, type };
	} catch (error) {
		return access.fail(`has an unsupported reference: ${(error as Error).message}`);
	}
	return access.fail(`does not hold the resolved ${where}`);
}

/**
 * The template's unwind table must not cover the code region: the application's
 * families carry no unwind information, as with a full link, and a stale entry
 * would describe code the writer replaced.
 */
function checkUnwind(
	raw: Uint8Array,
	sections: ReadonlyArray<SectionHeader>,
	code: Region,
	fail: (message: string) => never,
): void {
	const header = sections.find((section) => section.name === ".eh_frame_hdr");
	if (header === undefined) return;
	const bytes = content(raw, header);
	const data = view(bytes);
	const DW_EH_PE_udata4 = 0x03;
	const DW_EH_PE_datarel_sdata4 = 0x3b;
	if (
		bytes[0] !== 1 ||
		((bytes[1] ?? 0) & 0x0f) !== 0x0b ||
		bytes[2] !== DW_EH_PE_udata4 ||
		bytes[3] !== DW_EH_PE_datarel_sdata4
	)
		fail("has an .eh_frame_hdr encoding the writer does not read");
	const count = data.getUint32(8, true);
	for (let index = 0; index < count; index++) {
		const location = header.addr + data.getInt32(12 + index * 8, true);
		if (location >= code.address && location < code.address + code.capacity)
			fail(`has unwind information for its code region at 0x${location.toString(16)}`);
	}
}

/**
 * The template as a plain link writes it: without the static relocation sections
 * `--emit-relocs` adds, and without the section symbols and assembler temporaries
 * (`.L` names) it keeps only for those relocations. The other non-allocated
 * sections and the section header table follow the loadable content again.
 */
function trimTemplate(
	raw: Uint8Array,
	file: ElfFile,
	fail: (message: string) => never,
): {
	readonly bytes: Uint8Array;
	readonly section: (index: number) => number;
	readonly symbol: (index: number) => number;
} {
	const dropped = (section: SectionHeader) =>
		(section.type === SectionType.rela || section.type === SectionType.rel) &&
		(section.flags & SectionFlag.alloc) === 0;
	const kept = file.sections.flatMap((section, index) =>
		dropped(section) ? [] : [index],
	);
	const sectionIndex = new Map(kept.map((old, index) => [old, index]));
	const section = (index: number) =>
		sectionIndex.get(index) ?? fail(`links to dropped section ${index}`);

	const symtabIndex = file.sections.findIndex(
		(header) => header.type === SectionType.symtab,
	);
	const symtab = file.sections[symtabIndex]!;
	if (symtab.link === file.sectionNames)
		fail("shares its symbol names with its section names");
	const symbols = view(content(raw, symtab));
	const strtabOffset = file.sections[symtab.link]!.offset;
	const strings = new StringTable();
	const symbolIndex = new Map<number, number>();
	const entries: Array<SymbolEntry> = [];
	let firstGlobal = 0;
	for (let index = 0; index < symtab.size / SYMBOL_SIZE; index++) {
		const symbol = readSymbol(symbols, index * SYMBOL_SIZE);
		const name = cString(raw, strtabOffset + symbol.nameOffset);
		if (
			index > 0 &&
			symbol.binding === SymbolBinding.local &&
			(symbol.type === SymbolType.section || name.startsWith(".L"))
		)
			continue;
		symbolIndex.set(index, entries.length);
		entries.push({
			...symbol,
			nameOffset: name === "" ? 0 : strings.add(name),
			section:
				symbol.section > 0 && symbol.section < SHN_LORESERVE
					? section(symbol.section)
					: symbol.section,
		});
		if (index < symtab.info) firstGlobal = entries.length;
	}
	const symtabBytes = new Uint8Array(entries.length * SYMBOL_SIZE);
	entries.forEach((entry, index) =>
		writeSymbol(view(symtabBytes), index * SYMBOL_SIZE, entry),
	);
	const replaced = new Map([
		[symtabIndex, symtabBytes],
		[symtab.link, strings.bytes()],
	]);

	const loadEnd = Math.max(
		...file.segments
			.filter((segment) => segment.type === SegmentType.load)
			.map((segment) => segment.offset + segment.filesz),
	);
	const pieces: Array<{
		readonly index: number;
		readonly offset: number;
		readonly bytes: Uint8Array;
	}> = [];
	let size = loadEnd;
	for (const old of kept) {
		const header = file.sections[old]!;
		if (old === 0 || (header.flags & SectionFlag.alloc) !== 0) continue;
		const bytes = replaced.get(old) ?? content(raw, header);
		size = alignUp(size, header.addralign);
		pieces.push({ index: old, offset: size, bytes });
		size += bytes.length;
	}
	const headerOffset = alignUp(size, 8);
	const bytes = new Uint8Array(headerOffset + kept.length * SECTION_HEADER_SIZE);
	bytes.set(raw.subarray(0, loadEnd));
	for (const piece of pieces) bytes.set(piece.bytes, piece.offset);
	const placed = new Map(pieces.map((piece) => [piece.index, piece]));
	const data = view(bytes);
	kept.forEach((old, index) => {
		const header = file.sections[old]!;
		const piece = placed.get(old);
		writeSectionHeader(data, headerOffset + index * SECTION_HEADER_SIZE, {
			...header,
			offset: piece?.offset ?? header.offset,
			size: piece?.bytes.length ?? header.size,
			link: header.link === 0 ? 0 : section(header.link),
			info:
				old === symtabIndex
					? firstGlobal
					: (header.flags & SectionFlag.infoLink) !== 0
						? section(header.info)
						: header.info,
		});
	});
	writeSectionTableLocation(data, headerOffset, kept.length, section(file.sectionNames));
	return {
		bytes,
		section,
		symbol: (index) =>
			symbolIndex.get(index) ?? fail(`drops symbol ${index}, which the writer needs`),
	};
}
