import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
	DEFINITION_SECTION,
	DEFINITION_SEGMENT,
	FRAMES_SYMBOL,
	HELPERS,
	HELPER_SYMBOLS,
	SOURCE_ROOT_SYMBOL,
} from "../../compiler/abi.ts";
import { ENTRY_SYMBOL } from "../../compiler/graph.ts";
import { writeObject } from "../../compiler/macho.ts";
import { adrpTarget, blTarget, isAddImm, isAdrp } from "../image/arm64.ts";
import { pagesMatch, readCodeDirectory } from "../image/codesign.ts";
import {
	INSTALLER_COUNT_SYMBOL,
	INSTALLER_ROWS_OFFSET,
	INSTALLER_ROWS_SYMBOL,
	installerSymbol,
	installerTable,
} from "../image/installers.ts";
import { memorySource, readMetadata } from "../image/macho.ts";
import { UnwindEntries } from "../image/unwind.ts";
import type { DarwinPack } from "../pack.ts";
import {
	Arm64Relocation,
	LoadCommand,
	SymbolType,
	archiveMembers,
	executableSymbols,
	isBind,
	readChainedFixups,
	readExecutable,
	readMachObject,
	relocationsOf,
	thinSlice,
	viewOf,
	walkChain,
} from "./macho.ts";
import type { Executable, MachObject, MachSection, SegmentCommand } from "./macho.ts";
import type { ApplicationSymbol } from "./stub.ts";

/**
 * A Darwin template is the pack's runtime linked once, with Apple `ld` and the
 * pack's own link recipe, around a stub that places the application in two
 * segments of its own after `__DATA`: `__MAL_TEXT`, read and execute, with the
 * code and the source root, and `__MAL_DATA` with definition rows, property sites
 * and the installer table. Only `__LINKEDIT` follows them, so the writer can size
 * them freely: no runtime address moves, and only the runtime's references to the
 * symbols the application provides change. Those references are found from the
 * relocations of the objects `ld` loaded, placed through its link map.
 *
 * `ld`'s linker optimization hints can rewrite such a reference into a form only
 * valid within 1 MiB, such as ADR; preparation rejects a template where that
 * happened rather than guess a reach.
 */

/** Symbols the runtime takes from the application, by role, with their Mach-O names. */
export const MACHO_APPLICATION_SYMBOLS: Readonly<Record<ApplicationSymbol, string>> = {
	entry: ENTRY_SYMBOL,
	sourceRoot: SOURCE_ROOT_SYMBOL,
	definitionsStart: `section$start$${DEFINITION_SEGMENT}$${DEFINITION_SECTION}`,
	definitionsStop: `section$end$${DEFINITION_SEGMENT}$${DEFINITION_SECTION}`,
	installerCount: INSTALLER_COUNT_SYMBOL,
	installerRows: INSTALLER_ROWS_SYMBOL,
};

const APPLICATION_TEXT_SEGMENT = "__MAL_TEXT";
const APPLICATION_DATA_SEGMENT = "__MAL_DATA";

/**
 * A place in the template that refers to a symbol the application provides, at
 * virtual address `at`: `branch`, a B or BL; `page`, an ADRP; `pageoff`, the ADD
 * or load/store immediate that completes one, scaled by `shift`; `pointer`, a
 * chained rebase, such as a GOT slot `ld` did not relax. Each resolves to the
 * symbol's address plus `addend`.
 */
export type MachOSite =
	| { readonly kind: "branch"; readonly symbol: ApplicationSymbol; readonly at: number }
	| {
			readonly kind: "page";
			readonly symbol: ApplicationSymbol;
			readonly at: number;
			readonly addend: number;
	  }
	| {
			readonly kind: "pointer";
			readonly symbol: ApplicationSymbol;
			readonly at: number;
			readonly addend: number;
	  }
	| {
			readonly kind: "pageoff";
			readonly symbol: ApplicationSymbol;
			readonly at: number;
			readonly addend: number;
			readonly shift: number;
	  };

export interface MachOTemplateFields {
	/** The fixed imports: every runtime symbol an application may reference, by address. */
	readonly imports: Readonly<Record<string, number>>;
	/** The installers whose rows the template links, by name, with each row's address. */
	readonly installers: Readonly<Record<string, number>>;
	readonly sites: ReadonlyArray<MachOSite>;
}

/** Every symbol a family may reference in the runtime, by Mach-O name. */
export function machOFixedImports(): Array<string> {
	return [...HELPER_SYMBOLS, FRAMES_SYMBOL]
		.filter((symbol) => symbol !== HELPERS.assetHandle)
		.sort();
}

const TRAP = Uint8Array.of(0x20, 0x00, 0x20, 0xd4);

/**
 * The object a template is linked from in place of an application: placeholders
 * for the entry, the source root and an empty installer table, which keeps the
 * pack's default table out.
 */
function machOTemplateStub(pack: DarwinPack): Uint8Array {
	return writeObject({
		text: {
			segment: APPLICATION_TEXT_SEGMENT,
			name: "__text",
			bytes: TRAP,
			relocations: [],
		},
		data: {
			segment: APPLICATION_TEXT_SEGMENT,
			name: "__const",
			bytes: Uint8Array.of(0),
			relocations: [],
		},
		sites: {
			segment: APPLICATION_DATA_SEGMENT,
			name: "__data",
			bytes: installerTable([]).bytes,
			relocations: [],
		},
		symbols: [
			{ name: ENTRY_SYMBOL, section: "text", offset: 0 },
			{ name: SOURCE_ROOT_SYMBOL, section: "data", offset: 0 },
			{ name: INSTALLER_COUNT_SYMBOL, section: "sites", offset: 0 },
			{ name: INSTALLER_ROWS_SYMBOL, section: "sites", offset: INSTALLER_ROWS_OFFSET },
		],
		minimumOs: pack.minimumOs,
		sdk: pack.sdk.version,
	}).bytes;
}

/**
 * Links the template for `pack` with Apple `ld` in `scratch` and derives what the
 * writer needs; any deviation from the shape the writer relies on stops
 * preparation with the reason.
 */
export function linkMachOTemplate(
	pack: DarwinPack,
	imports: ReadonlyArray<string>,
	installers: ReadonlyArray<string>,
	scratch: string,
	options: { readonly linker?: string; readonly environment: NodeJS.ProcessEnv },
): {
	readonly bytes: Uint8Array;
	readonly fields: MachOTemplateFields;
	readonly linker: string;
} {
	const linker = options.linker ?? findLd(options.environment);
	const stub = path.join(scratch, "stub.o");
	writeFileSync(stub, machOTemplateStub(pack));
	const output = path.join(scratch, "template");
	const map = path.join(scratch, "template.map");
	const linked = spawnSync(
		linker,
		[
			"-o",
			output,
			"-map",
			map,
			stub,
			...pack.linkInputs,
			...pack.linkArgs,
			"-segprot",
			APPLICATION_TEXT_SEGMENT,
			"rx",
			"rx",
			// Each import is a root of `-dead_strip`, so the runtime keeps every helper.
			...imports.flatMap((name) => ["-u", name]),
			// Links each installer's member, as a program's table referencing its row does.
			...installers.flatMap((name) => ["-u", installerSymbol(name)]),
		],
		{ encoding: "utf8", env: options.environment },
	);
	if (linked.error !== undefined) throw linked.error;
	if (linked.status !== 0)
		throw new Error(`ld exited with ${linked.status}:\n${linked.stderr}`);
	const version = spawnSync(linker, ["-v"], {
		encoding: "utf8",
		env: options.environment,
	});
	const bytes = readFileSync(output);
	return {
		bytes,
		fields: deriveMachOTemplate(
			bytes,
			readFileSync(map, "utf8"),
			stub,
			imports,
			installers,
		),
		linker: `${version.stderr}${version.stdout}`.trim().split("\n")[0] ?? linker,
	};
}

function findLd(environment: NodeJS.ProcessEnv): string {
	const found = spawnSync("/usr/bin/xcrun", ["--sdk", "macosx", "--find", "ld"], {
		encoding: "utf8",
		env: environment,
	});
	if (found.status !== 0) throw new Error(`xcrun could not find ld:\n${found.stderr}`);
	return found.stdout.trim();
}

const ALLOWED_COMMANDS: ReadonlySet<number> = new Set([
	LoadCommand.segment64,
	LoadCommand.symtab,
	LoadCommand.dysymtab,
	LoadCommand.loadDylib,
	LoadCommand.loadWeakDylib,
	LoadCommand.loadDylinker,
	LoadCommand.uuid,
	LoadCommand.codeSignature,
	LoadCommand.functionStarts,
	LoadCommand.dataInCode,
	LoadCommand.sourceVersion,
	LoadCommand.buildVersion,
	LoadCommand.main,
	LoadCommand.rpath,
	LoadCommand.exportsTrie,
	LoadCommand.chainedFixups,
]);

const VM_READ = 1;
const VM_WRITE = 2;
const VM_EXECUTE = 4;

/** The layout facts of a template the writer works from, checked. */
export interface TemplateLayout {
	readonly executable: Executable;
	readonly text: SegmentCommand;
	readonly data: SegmentCommand;
	readonly linkedit: SegmentCommand;
	readonly code: MachSection;
	readonly rodata: MachSection;
	readonly table: MachSection;
}

/** The template's application segments, or the reason it does not have them as the stub asked. */
export function templateLayout(bytes: Uint8Array): TemplateLayout | string {
	const executable = readExecutable(bytes);
	if (typeof executable === "string") return executable;
	const unknown = executable.commands.find(({ kind }) => !ALLOWED_COMMANDS.has(kind));
	if (unknown !== undefined)
		return `has load command 0x${unknown.kind.toString(16)}, which the writer does not rebuild`;
	const { segments } = executable;
	const [text, data, linkedit] = segments.slice(-3);
	if (
		text?.name !== APPLICATION_TEXT_SEGMENT ||
		data?.name !== APPLICATION_DATA_SEGMENT ||
		linkedit?.name !== "__LINKEDIT"
	)
		return `does not end with the ${APPLICATION_TEXT_SEGMENT}, ${APPLICATION_DATA_SEGMENT} and __LINKEDIT segments`;
	if (
		text.sections.map((section) => section.name).join() !== "__text,__const" ||
		data.sections.map((section) => section.name).join() !== "__data"
	)
		return "has application segments with other sections than its stub";
	if (
		text.maxProtection !== (VM_READ | VM_EXECUTE) ||
		text.initialProtection !== (VM_READ | VM_EXECUTE) ||
		data.maxProtection !== (VM_READ | VM_WRITE) ||
		data.initialProtection !== (VM_READ | VM_WRITE)
	)
		return "does not map its application segments with the permissions they need";
	const [code, rodata] = text.sections as [MachSection, MachSection];
	const table = data.sections[0]!;
	if (
		code.address !== text.address ||
		code.offset !== text.fileOffset ||
		table.address !== data.address ||
		text.fileOffset % 0x4000 !== 0 ||
		data.fileOffset !== text.fileOffset + text.fileSize ||
		linkedit.fileOffset !== data.fileOffset + data.fileSize ||
		data.address !== text.address + text.vmSize ||
		linkedit.address !== data.address + data.vmSize
	)
		return "does not lay its application segments out back to back";
	const signature = executable.codeSignature;
	if (signature.offset + signature.size !== bytes.length)
		return "does not end with its code signature";
	const tables = [
		executable.chainedFixups,
		executable.exportsTrie,
		executable.functionStarts,
		executable.dataInCode,
		{ offset: executable.symtab.symbols, size: 16 * executable.symtab.count },
		{ offset: executable.dysymtab.indirect, size: 4 * executable.dysymtab.indirectCount },
		{ offset: executable.symtab.strings, size: executable.symtab.stringSize },
	];
	if (
		tables.some(
			(range) =>
				range.size > 0 &&
				(range.offset < linkedit.fileOffset ||
					range.offset + range.size > signature.offset),
		)
	)
		return "keeps a __LINKEDIT table outside __LINKEDIT";
	const { dysymtab, symtab } = executable;
	if (
		dysymtab.locals !== 0 ||
		dysymtab.externals !== dysymtab.localCount ||
		dysymtab.undefineds !== dysymtab.externals + dysymtab.externalCount ||
		dysymtab.undefineds + dysymtab.undefinedCount !== symtab.count
	)
		return "does not order its symbols as locals, definitions and imports";
	return { executable, text, data, linkedit, code, rodata, table };
}

interface LinkMap {
	readonly objects: ReadonlyMap<number, string>;
	/** Live symbols per object: name to address. */
	readonly live: ReadonlyMap<number, ReadonlyMap<string, number>>;
	readonly dead: ReadonlySet<string>;
}

/** The object list and symbols of an `ld -map` file. */
function readLinkMap(text: string): LinkMap {
	const objects = new Map<number, string>();
	const live = new Map<number, Map<string, number>>();
	const dead = new Set<string>();
	let part = "";
	for (const line of text.split("\n")) {
		if (line.startsWith("# ")) {
			if (line.endsWith(":")) part = line.slice(2, -1);
			continue;
		}
		if (part === "Object files") {
			const found = /^\[\s*(\d+)\] (.*)$/.exec(line);
			if (found !== null) objects.set(Number(found[1]), found[2]!);
		} else if (part === "Symbols") {
			const found = /^0x([0-9A-Fa-f]+)\t0x[0-9A-Fa-f]+\t\[\s*(\d+)\] (.*)$/.exec(line);
			if (found === null) continue;
			const file = Number(found[2]);
			let names = live.get(file);
			if (names === undefined) live.set(file, (names = new Map<string, number>()));
			if (!names.has(found[3]!)) names.set(found[3]!, Number.parseInt(found[1]!, 16));
		} else if (part === "Dead Stripped Symbols") {
			const found = /^<<dead>>\s+0x[0-9A-Fa-f]+\t\[\s*(\d+)\] (.*)$/.exec(line);
			if (found !== null) dead.add(`${found[1]}\0${found[2]}`);
		}
	}
	return { objects, live, dead };
}

/**
 * Checks a template `ld` linked from the stub and records its imports, installer
 * rows and every place the runtime refers to an application symbol.
 */
function deriveMachOTemplate(
	raw: Uint8Array,
	mapText: string,
	stubPath: string,
	imports: ReadonlyArray<string>,
	installers: ReadonlyArray<string>,
): MachOTemplateFields {
	const fail = (message: string): never => {
		throw new Error(`the prelinked template ${message}`);
	};
	const layout = templateLayout(raw);
	if (typeof layout === "string") return fail(layout);
	const { executable, text, data } = layout;
	const signature = raw.subarray(executable.codeSignature.offset);
	const directory = readCodeDirectory(signature, executable.codeSignature.offset);
	if (typeof directory === "string")
		return fail(`has a code signature ld does not write: ${directory}`);
	if (text.fileOffset % directory.pageSize !== 0 || !pagesMatch(raw, directory))
		fail("has a misaligned application segment or invalid code signature page hashes");

	const applicationEnd = data.address + data.vmSize;
	const inApplication = (address: number) =>
		address >= text.address && address < applicationEnd;
	const symbols = executableSymbols(executable);
	const definitions = new Map<string, number>();
	for (const symbol of symbols)
		if (
			(symbol.type & SymbolType.stab) === 0 &&
			(symbol.type & SymbolType.typeMask) === SymbolType.section &&
			(symbol.type & SymbolType.external) !== 0
		)
			definitions.set(symbol.name, symbol.value);
	const runtimeAddress = (name: string) => {
		const address = definitions.get(name);
		if (address === undefined || inApplication(address))
			return fail(`does not define its import ${name} in the runtime`);
		return address;
	};
	const definitionsSection = executable.sections.find(
		(section) =>
			section.segment === DEFINITION_SEGMENT && section.name === DEFINITION_SECTION,
	);
	if (definitionsSection === undefined)
		fail(
			`has no ${DEFINITION_SEGMENT},${DEFINITION_SECTION} section for the runtime to walk`,
		);
	const values: Record<ApplicationSymbol, number> = {
		entry: definitions.get(ENTRY_SYMBOL) ?? -1,
		sourceRoot: definitions.get(SOURCE_ROOT_SYMBOL) ?? -1,
		definitionsStart: definitionsSection!.address,
		definitionsStop: definitionsSection!.address + definitionsSection!.size,
		installerCount: definitions.get(INSTALLER_COUNT_SYMBOL) ?? -1,
		installerRows: definitions.get(INSTALLER_ROWS_SYMBOL) ?? -1,
	};
	if (
		values.entry !== layout.code.address ||
		values.sourceRoot !== layout.rodata.address ||
		values.installerCount !== layout.table.address ||
		values.installerRows !== layout.table.address + INSTALLER_ROWS_OFFSET
	)
		fail("does not define the application symbols where its stub placed them");

	const fileOffset = (address: number, length: number) => {
		const segment = executable.segments.find(
			(candidate) =>
				address >= candidate.address &&
				address + length <= candidate.address + candidate.fileSize,
		);
		if (segment === undefined)
			return fail(`refers to unmapped address 0x${address.toString(16)}`);
		return segment.fileOffset + address - segment.address;
	};
	const view = viewOf(raw);
	const word = (address: number) => view.getUint32(fileOffset(address, 4), true);
	const pointer = (address: number) => view.getBigUint64(fileOffset(address, 8), true);

	// Every rebase of the template, by address, to confirm pointer sites and that no
	// other pointer leads into the application segments.
	const fixups = readChainedFixups(
		raw.subarray(
			executable.chainedFixups.offset,
			executable.chainedFixups.offset + executable.chainedFixups.size,
		),
	);
	if (typeof fixups === "string") return fail(fixups);
	if (fixups.segments.length !== executable.segments.length)
		fail("has chained fixup starts for another number of segments");
	const rebases = new Map<number, number>();
	executable.segments.forEach((segment, index) => {
		const starts = fixups.segments[index];
		if (starts === undefined) return;
		if (segment === text || segment === data) fail(`has fixups in ${segment.name}`);
		const problem = walkChain(raw, segment, starts, (offset, value) => {
			if (isBind(value)) return;
			// The low bits identify the target segment. The writer preserves the
			// high byte when it retargets a runtime pointer.
			rebases.set(
				segment.address + offset - segment.fileOffset,
				executable.base + Number(value & ((1n << 36n) - 1n)),
			);
		});
		if (problem !== undefined) fail(`has a malformed chain: ${problem}`);
	});

	const sites = findSites(mapText, stubPath, values, {
		word,
		pointer: (address) => {
			pointer(address);
			return rebases.get(address);
		},
		fail,
	});
	if (!sites.some((site) => site.symbol === "entry"))
		fail(`never refers to ${ENTRY_SYMBOL}, so it cannot start an application`);
	const pointerSites = new Set(
		sites.flatMap((site) => (site.kind === "pointer" ? [site.at] : [])),
	);
	for (const [at, target] of rebases)
		if (inApplication(target) && !pointerSites.has(at))
			fail(`points into its application segments from 0x${at.toString(16)} at load time`);

	const metadata = readMetadata(memorySource(raw), raw.length);
	if (typeof metadata === "string") return fail(metadata);
	const unwind = UnwindEntries.read(
		memorySource(raw),
		metadata,
		text.address,
		text.address + text.vmSize,
	);
	if (typeof unwind === "string")
		fail(`has unwind information the writer cannot keep: ${unwind}`);

	return {
		imports: Object.fromEntries(imports.map((name) => [name, runtimeAddress(name)])),
		installers: Object.fromEntries(
			installers.map((name) => [name, runtimeAddress(installerSymbol(name))]),
		),
		sites,
	};
}

interface Access {
	readonly word: (address: number) => number;
	/** The rebase target of the pointer at `address`, or undefined when it is none. */
	readonly pointer: (address: number) => number | undefined;
	readonly fail: (message: string) => never;
}

interface Reference {
	readonly symbol: ApplicationSymbol;
	readonly type: number;
	readonly at: number;
	readonly addend: number;
	readonly label: string;
}

const PAGE = 4096;
/** A reference no single instruction or pointer holds: a difference or a 32-bit value. */
const DIFFERENCE = -1;
const isBranch = (word: number) => (word & 0x7c000000) >>> 0 === 0x14000000;
const isLoadStoreUnsigned = (word: number) => (word & 0x3b000000) >>> 0 === 0x39000000;
const isLoadX = (word: number) => (word & 0xffc00000) >>> 0 === 0xf9400000;
const isAdr = (word: number) => (word & 0x9f000000) >>> 0 === 0x10000000;

/** The scale of a load or store's unsigned immediate, as a shift. */
function loadStoreShift(word: number): number {
	const size = word >>> 30;
	const vector = (word >>> 26) & 1;
	return vector === 1 && size === 0 && ((word >>> 23) & 1) === 1 ? 4 : size;
}

/**
 * The runtime's references to application symbols: the relocations naming them in
 * every object `ld` loaded, placed at the address `ld` gave the atom holding each.
 */
function findSites(
	mapText: string,
	stubPath: string,
	values: Readonly<Record<ApplicationSymbol, number>>,
	access: Access,
): Array<MachOSite> {
	const map = readLinkMap(mapText);
	const roles = new Map(
		(Object.entries(MACHO_APPLICATION_SYMBOLS) as Array<[ApplicationSymbol, string]>).map(
			([role, name]) => [name, role],
		),
	);
	const archives = new Map<string, ReturnType<typeof archiveMembers>>();
	const references: Array<Reference> = [];
	for (const [index, file] of map.objects) {
		if (index === 0 || file === stubPath) continue;
		const member = /^(.*\.a)\((.+)\)$/.exec(file);
		let candidates: Array<Uint8Array>;
		if (member !== null) {
			let members = archives.get(member[1]!);
			if (members === undefined)
				archives.set(
					member[1]!,
					(members = archiveMembers(thinSlice(readFileSync(member[1]!)))),
				);
			candidates = members
				.filter(({ name }) => name === member[2])
				.map(({ bytes }) => bytes);
		} else if (file.endsWith(".o")) candidates = [readFileSync(file)];
		else continue;
		const objects = candidates
			.map((bytes) => readMachObject(thinSlice(bytes)))
			.filter((object) => object.symbols.some((symbol) => roles.has(symbol.name)));
		if (objects.length === 0) continue;
		if (candidates.length !== 1)
			access.fail(`links ${file}, which its archive holds ${candidates.length} times`);
		references.push(
			...objectReferences(objects[0]!, file, map.live.get(index), (name) =>
				map.dead.has(`${index}\0${name}`),
			).flatMap((reference) => {
				const role = roles.get(reference.name);
				return role === undefined ? [] : [{ ...reference, symbol: role }];
			}),
		);
	}

	const sites: Array<MachOSite> = [];
	const pointers = new Set<number>();
	const pointerSite = (
		symbol: ApplicationSymbol,
		at: number,
		addend: number,
		where: string,
	) => {
		if (access.pointer(at) !== values[symbol] + addend)
			access.fail(`has no rebase to ${MACHO_APPLICATION_SYMBOLS[symbol]} for ${where}`);
		if (pointers.has(at)) return;
		pointers.add(at);
		sites.push({ kind: "pointer", symbol, at, addend });
	};
	// A GOT load's ADRP addresses the slot's page, which its LDR completes.
	const gotPages = new Map<ApplicationSymbol, Set<number>>();
	for (const reference of references) {
		if (reference.type !== Arm64Relocation.gotLoadPage21) continue;
		const instruction = access.word(reference.at);
		if (
			isAdrp(instruction) &&
			adrpTarget(instruction, reference.at) !==
				Math.floor(values[reference.symbol] / PAGE) * PAGE
		) {
			const pages = gotPages.get(reference.symbol) ?? new Set();
			pages.add(adrpTarget(instruction, reference.at));
			gotPages.set(reference.symbol, pages);
		}
	}
	for (const reference of references) {
		const { symbol, at, addend, type } = reference;
		const target = values[symbol] + addend;
		const where = `${reference.label} at 0x${at.toString(16)}`;
		if (type === DIFFERENCE)
			access.fail(
				`refers to ${MACHO_APPLICATION_SYMBOLS[symbol]} from ${where} in a value the writer cannot retarget`,
			);
		if (type === Arm64Relocation.unsigned) {
			pointerSite(symbol, at, addend, where);
			continue;
		}
		const instruction = access.word(at);
		const unexpected = (): never => {
			if (isAdr(instruction) || instruction === 0xd503201f)
				access.fail(
					`refers to ${MACHO_APPLICATION_SYMBOLS[symbol]} from ${where} through an instruction a linker optimization hint rewrote, which only reaches 1 MiB`,
				);
			return access.fail(
				`refers to ${MACHO_APPLICATION_SYMBOLS[symbol]} from ${where} with relocation type ${type} on instruction 0x${instruction.toString(16)}, which the writer cannot retarget`,
			);
		};
		switch (type) {
			case Arm64Relocation.branch26:
				if (!isBranch(instruction) || blTarget(instruction, at) !== target) unexpected();
				sites.push({ kind: "branch", symbol, at });
				break;
			case Arm64Relocation.page21:
			case Arm64Relocation.gotLoadPage21:
				if (!isAdrp(instruction)) unexpected();
				if (adrpTarget(instruction, at) === Math.floor(target / PAGE) * PAGE)
					sites.push({ kind: "page", symbol, at, addend });
				else if (type !== Arm64Relocation.gotLoadPage21) unexpected();
				break;
			case Arm64Relocation.pageoff12:
			case Arm64Relocation.gotLoadPageoff12: {
				const immediate = (instruction >>> 10) & 0xfff;
				if (isAddImm(instruction) && immediate === target % PAGE) {
					sites.push({ kind: "pageoff", symbol, at, addend, shift: 0 });
					break;
				}
				if (type === Arm64Relocation.gotLoadPageoff12 && isLoadX(instruction)) {
					const pages = [...(gotPages.get(symbol) ?? [])];
					if (pages.length !== 1)
						access.fail(
							`loads ${MACHO_APPLICATION_SYMBOLS[symbol]} from ${where} through ${pages.length} GOT pages`,
						);
					pointerSite(symbol, pages[0]! + immediate * 8, 0, where);
					break;
				}
				const shift = loadStoreShift(instruction);
				if (
					type !== Arm64Relocation.pageoff12 ||
					!isLoadStoreUnsigned(instruction) ||
					immediate << shift !== target % PAGE
				)
					unexpected();
				sites.push({ kind: "pageoff", symbol, at, addend, shift });
				break;
			}
			default:
				unexpected();
		}
	}
	return sites;
}

/**
 * The relocations of `object` that name external symbols, at the address `ld` gave
 * each: the containing atom is the nearest symbol at or before the relocation that
 * the map lists, and a relocation in a dead-stripped atom has no address.
 */
function objectReferences(
	object: MachObject,
	file: string,
	live: ReadonlyMap<string, number> | undefined,
	isDead: (name: string) => boolean,
): Array<{
	readonly name: string;
	readonly type: number;
	readonly at: number;
	readonly addend: number;
	readonly label: string;
}> {
	const view = viewOf(object.bytes);
	const found: Array<{
		name: string;
		type: number;
		at: number;
		addend: number;
		label: string;
	}> = [];
	for (const section of object.sections) {
		if (section.relocationCount === 0) continue;
		const defined = object.symbols
			.filter(
				(symbol) =>
					(symbol.type & SymbolType.stab) === 0 &&
					(symbol.type & SymbolType.typeMask) === SymbolType.section &&
					symbol.section === section.ordinal,
			)
			.sort((left, right) => right.value - left.value);
		let addend = 0;
		let subtracted: string | undefined;
		for (const relocation of relocationsOf(object, section)) {
			if (relocation.type === Arm64Relocation.addend) {
				addend = (relocation.symbol << 8) >> 8;
				continue;
			}
			const pendingAddend = addend;
			addend = 0;
			const name = relocation.external
				? object.symbols[relocation.symbol]?.name
				: undefined;
			if (relocation.type === Arm64Relocation.subtractor) {
				subtracted = name;
				continue;
			}
			const minuend = subtracted;
			subtracted = undefined;
			if (name === undefined && minuend === undefined) continue;
			const address = section.address + relocation.address;
			let placed: number | undefined;
			let atom = "";
			for (const symbol of defined) {
				if (symbol.value > address) continue;
				const start = live?.get(symbol.name);
				if (start !== undefined) {
					placed = start + address - symbol.value;
					atom = symbol.name;
					break;
				}
				if (isDead(symbol.name)) break;
			}
			const label = `${atom || section.name} in ${path.basename(file)}`;
			if (placed === undefined) continue;
			// A difference of two symbols has no single target to retarget.
			if (minuend !== undefined) {
				found.push({ name: minuend, type: DIFFERENCE, at: placed, addend: 0, label });
				if (name !== undefined)
					found.push({ name, type: DIFFERENCE, at: placed, addend: 0, label });
				continue;
			}
			const implicit =
				relocation.type === Arm64Relocation.unsigned && relocation.length === 3
					? Number(view.getBigInt64(section.offset + relocation.address, true))
					: 0;
			found.push({
				name: name!,
				type:
					relocation.type === Arm64Relocation.unsigned && relocation.length !== 3
						? DIFFERENCE
						: relocation.type,
				at: placed,
				addend: pendingAddend + implicit,
				label,
			});
		}
	}
	return found;
}
