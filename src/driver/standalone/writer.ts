import { readFileSync } from "node:fs";
import * as path from "node:path";
import { ELF_DEFINITION_SECTION } from "../../compiler/abi.ts";
import { readElf } from "../../compiler/x64/elf.ts";
import type { ElfImage, ElfSection, ElfSymbol } from "../../compiler/x64/elf.ts";
import { sha256 } from "../../store/store.ts";
import { INSTALLER_ROWS_OFFSET, installerTable } from "../image/installers.ts";
import type { RuntimePack } from "../pack.ts";
import {
	DYNAMIC_SIZE,
	DynamicTag,
	PROGRAM_HEADER_SIZE,
	EM_X86_64,
	ElfType,
	RELA_SIZE,
	Relocation,
	SECTION_HEADER_SIZE,
	SHN_LORESERVE,
	SYMBOL_SIZE,
	SectionFlag,
	SectionType,
	SegmentType,
	SymbolBinding,
	SymbolType,
	alignUp,
	congruentOffset,
	content,
	cString,
	readDynamic,
	readRela,
	readSymbol,
	relocationName,
	view,
	writeProgramHeader,
	writeRela,
	writeSectionHeader,
	writeSectionTableLocation,
	writeSymbol,
} from "./elf.ts";
import type { ProgramHeader, RelaEntry, SectionHeader, SymbolEntry } from "./elf.ts";
import {
	APPLICATION_ROLES,
	APPLICATION_SYMBOLS,
	ENTRY,
	REGION_ALIGNMENT,
	StringTable,
} from "./stub.ts";
import type { ApplicationSymbol, RegionRole } from "./stub.ts";
import { loadTemplate, preparedTemplates, standaloneTemplateRoot } from "./template.ts";
import type { LoadedTemplate, PreparedTemplate } from "./template.ts";

/**
 * An input or a request the standalone writer does not support. Strict standalone
 * output never falls back to a linker: the build fails with this reason, and the
 * full linker stays an explicit choice.
 */
export class StandaloneRejection extends Error {
	override readonly name = "StandaloneRejection";
}

export function isStandaloneRejection(error: unknown): error is StandaloneRejection {
	return error instanceof StandaloneRejection;
}

const LINKER_HINT = "build with --link linker to link it with the full linker";

export interface StandaloneRequest {
	readonly pack: RuntimePack;
	/** Module archives in link order, as the build verified them. */
	readonly inputs: ReadonlyArray<string>;
	/** Family symbols in their required text order. */
	readonly order: ReadonlyArray<string>;
	/** What the program's stack traces name files relative to; see `sourceRoot`. */
	readonly sourceRoot: string;
	/** The installers the program's table names, in table order; see `selectInstallers`. */
	readonly installers: ReadonlyArray<string>;
	/** Where prepared templates live; `standaloneTemplateRoot()` by default. */
	readonly templates?: string;
}

export interface StandaloneReport {
	readonly template: string;
	readonly installers: ReadonlyArray<string>;
	readonly codeBytes: number;
	readonly dataBytes: number;
	readonly rodataBytes: number;
	readonly relocations: number;
	readonly objects: number;
}

/**
 * Writes the x86-64 Linux executable of an application from the smallest prepared
 * template of its pack that fits it, without a linker. Only objects the compiler
 * emits are accepted: code, definition rows and property sites, referencing each
 * other and the template's fixed imports through PC-relative and absolute
 * relocations. Anything else is rejected with the reason.
 */
export function writeStandaloneExecutable(request: StandaloneRequest): {
	readonly bytes: Uint8Array;
	readonly report: StandaloneReport;
} {
	const { pack } = request;
	if (pack.target !== "x86_64-unknown-linux-gnu")
		throw new StandaloneRejection(
			`standalone output writes x86_64-unknown-linux-gnu executables, not ${pack.target}`,
		);
	const application = readApplication(request.inputs);
	const layout = layOut(application, request.order, request.installers);
	const root = new TextEncoder().encode(`${request.sourceRoot}\0`);
	const template = selectTemplate(
		preparedTemplates(pack, request.templates ?? standaloneTemplateRoot()),
		application,
		layout,
		root.length,
		pack.identity,
	);
	const codeBytes = layout.code.length;
	const dataBytes = layout.data.length;
	const bytes = writeExecutable(template, application, layout, root);
	return {
		bytes,
		report: {
			template: template.record.id,
			installers: layout.installers,
			codeBytes,
			dataBytes,
			rodataBytes: RELA_SIZE * layout.relocationCount + root.length,
			relocations: layout.relocationCount,
			objects: application.objects.length,
		},
	};
}

type ContentRole = "code" | "rows" | "sites";

const CONTENT_SECTIONS: Readonly<
	Record<string, { readonly role: ContentRole; readonly flags: ReadonlyArray<number> }>
> = {
	".text": { role: "code", flags: [SectionFlag.alloc | SectionFlag.execute] },
	[ELF_DEFINITION_SECTION]: {
		role: "rows",
		flags: [
			SectionFlag.alloc | SectionFlag.write | SectionFlag.retain,
			SectionFlag.alloc | SectionFlag.write,
		],
	},
	".data": { role: "sites", flags: [SectionFlag.alloc | SectionFlag.write] },
};

/** The relocations each role may carry. */
const RELOCATIONS: Readonly<Record<ContentRole, ReadonlySet<number>>> = {
	code: new Set([Relocation.plt32, Relocation.pc32]),
	rows: new Set([Relocation.abs64]),
	sites: new Set([Relocation.abs64]),
};

const REGION_OF: Readonly<Record<ContentRole, "code" | "data">> = {
	code: "code",
	rows: "data",
	sites: "data",
};

interface ApplicationObject {
	readonly label: string;
	readonly elf: ElfImage;
	readonly sections: ReadonlyMap<ContentRole, ElfSection>;
	readonly roles: ReadonlyMap<number, ContentRole>;
	/** Global definitions, and undefined globals in symbol table order. */
	readonly defines: ReadonlyArray<string>;
	readonly undefineds: ReadonlyArray<string>;
}

interface Application {
	/** Objects the entry reaches, in the order a linker extracts them. */
	readonly objects: ReadonlyArray<ApplicationObject>;
	readonly definitions: ReadonlyMap<string, ApplicationObject>;
	/** Runtime symbols the objects reference, with the first object referencing each. */
	readonly imports: ReadonlyMap<string, ApplicationObject>;
	readonly relocationCount: number;
}

function readApplication(inputs: ReadonlyArray<string>): Application {
	const members = inputs.flatMap((input) => readArchive(input).map(readObject));
	// Like a linker reading archives: an object joins only when the entry reaches it,
	// depth first in symbol table order, and the first archive defining a name wins.
	const lazy = new Map<string, ApplicationObject>();
	for (const member of members)
		for (const name of member.defines) if (!lazy.has(name)) lazy.set(name, member);
	const objects: Array<ApplicationObject> = [];
	const extracted = new Set<ApplicationObject>();
	const definitions = new Map<string, ApplicationObject>();
	const extract = (member: ApplicationObject) => {
		objects.push(member);
		extracted.add(member);
		for (const name of member.defines) {
			const other = definitions.get(name);
			if (other !== undefined)
				throw new StandaloneRejection(
					`${name} is defined by both ${other.label} and ${member.label}`,
				);
			definitions.set(name, member);
		}
	};
	const entry = lazy.get(ENTRY);
	if (entry === undefined)
		throw new StandaloneRejection(`no input defines ${ENTRY}, the application's entry`);
	extract(entry);
	const stack = [{ member: entry, next: 0 }];
	while (stack.length > 0) {
		const frame = stack.at(-1)!;
		const name = frame.member.undefineds[frame.next++];
		if (name === undefined) {
			stack.pop();
			continue;
		}
		const member = lazy.get(name);
		if (member === undefined || extracted.has(member)) continue;
		extract(member);
		stack.push({ member, next: 0 });
	}
	const imports = new Map<string, ApplicationObject>();
	for (const object of objects)
		for (const name of object.undefineds)
			if (!definitions.has(name) && !imports.has(name)) imports.set(name, object);
	let relocationCount = 0;
	for (const object of objects)
		for (const role of ["rows", "sites"] as const) {
			const section = object.sections.get(role);
			if (section !== undefined)
				relocationCount += object.elf.relocations(section.index).length;
		}
	return {
		objects,
		definitions,
		imports,
		relocationCount,
	};
}

const ARCHIVE_MAGIC = "!<arch>\n";
const MEMBER_HEADER = 60;

/** The members of a module archive the store wrote, each named by its payload's digest. */
function readArchive(
	file: string,
): Array<{ readonly label: string; readonly bytes: Uint8Array }> {
	const bytes = readFileSync(file);
	const ascii = (at: number, length: number) => bytes.toString("latin1", at, at + length);
	const reject = (message: string): never => {
		throw new StandaloneRejection(`${file}: ${message}`);
	};
	if (ascii(0, ARCHIVE_MAGIC.length) !== ARCHIVE_MAGIC) reject("not a module archive");
	const members: Array<{ readonly label: string; readonly bytes: Uint8Array }> = [];
	for (let at = ARCHIVE_MAGIC.length; at < bytes.length;) {
		const name = ascii(at, 16).trimEnd();
		const size = Number(ascii(at + 48, 10).trimEnd());
		const nameLength = Number(name.slice(3));
		if (
			at + MEMBER_HEADER > bytes.length ||
			ascii(at + 58, 2) !== "`\n" ||
			!name.startsWith("#1/") ||
			!Number.isInteger(size) ||
			!Number.isInteger(nameLength) ||
			nameLength > size ||
			at + MEMBER_HEADER + size > bytes.length
		)
			reject(`member at byte ${at} is not one the store writes`);
		const data = bytes.subarray(at + MEMBER_HEADER, at + MEMBER_HEADER + size);
		const digest = ascii(at + MEMBER_HEADER, nameLength).replace(/\0+$/, "");
		const label = `${path.basename(file)}(${digest.slice(0, 16)})`;
		members.push({
			label,
			bytes: verifiedPayload(data.subarray(nameLength), digest, label),
		});
		at += MEMBER_HEADER + size + (size % 2);
	}
	return members;
}

/** The ELF object a padded member holds, once its bytes match the digest naming it. */
function verifiedPayload(padded: Uint8Array, digest: string, label: string): Uint8Array {
	const data = view(padded);
	if (padded.length < 64 || data.getUint32(0, false) !== 0x7f454c46)
		throw new StandaloneRejection(`${label}: not an ELF object; ${LINKER_HINT}`);
	const tableEnd = Number(data.getBigUint64(40, true)) + 64 * data.getUint16(60, true);
	let end = tableEnd;
	if (tableEnd <= padded.length)
		for (let index = 0; index < data.getUint16(60, true); index++) {
			const header = Number(data.getBigUint64(40, true)) + 64 * index;
			if (data.getUint32(header + 4, true) === SectionType.nobits) continue;
			end = Math.max(
				end,
				Number(data.getBigUint64(header + 24, true)) +
					Number(data.getBigUint64(header + 32, true)),
			);
		}
	const payload = padded.subarray(0, end);
	if (end > padded.length || sha256(payload) !== digest)
		throw new StandaloneRejection(`${label}: the object is damaged; build again`);
	return payload;
}

function readObject(member: {
	readonly label: string;
	readonly bytes: Uint8Array;
}): ApplicationObject {
	let { label } = member;
	const reject = (message: string): never => {
		throw new StandaloneRejection(`${label}: ${message}`);
	};
	let elf: ElfImage;
	try {
		elf = readElf(member.bytes);
	} catch (error) {
		return reject(`${(error as Error).message}; ${LINKER_HINT}`);
	}
	if (elf.type !== ElfType.relocatable || elf.machine !== EM_X86_64)
		reject(`not an x86-64 relocatable object; ${LINKER_HINT}`);
	const sections = new Map<ContentRole, ElfSection>();
	const roles = new Map<number, ContentRole>();
	for (const section of elf.sections) {
		if (section.index === 0) continue;
		const allocated = (section.flags & SectionFlag.alloc) !== 0;
		if (
			!allocated &&
			(section.type === SectionType.symtab || section.type === SectionType.strtab)
		)
			continue;
		if (!allocated && section.type === SectionType.rela) continue;
		if (section.name === ".note.GNU-stack" && !allocated) {
			if ((section.flags & SectionFlag.execute) !== 0)
				reject("asks for an executable stack");
			continue;
		}
		const expected = CONTENT_SECTIONS[section.name];
		if (
			expected === undefined ||
			section.type !== SectionType.progbits ||
			!expected.flags.includes(section.flags) ||
			sections.has(expected.role)
		)
			reject(`${foreignSection(section)}; ${LINKER_HINT}`);
		const region = REGION_OF[expected!.role];
		if (section.align > REGION_ALIGNMENT[region])
			reject(
				`section ${section.name} needs ${section.align}-byte alignment, more than the ${REGION_ALIGNMENT[region]} bytes of the template's ${region} region`,
			);
		sections.set(expected!.role, section);
		roles.set(section.index, expected!.role);
	}
	for (const section of elf.sections) {
		if (section.type !== SectionType.rela) continue;
		const role = roles.get(section.info);
		if (role === undefined)
			reject(`section ${section.name} relocates a section it may not`);
	}

	const defines: Array<string> = [];
	const undefineds: Array<string> = [];
	elf.symbols.forEach((symbol, index) => {
		if (
			index === 0 ||
			symbol.type === SymbolType.section ||
			symbol.type === SymbolType.file
		)
			return;
		if (symbol.binding !== SymbolBinding.local && symbol.binding !== SymbolBinding.global)
			reject(
				`symbol ${symbol.name} has binding ${symbol.binding}, which the standalone writer does not resolve; ${LINKER_HINT}`,
			);
		if (symbol.type === SymbolType.tls)
			reject(`symbol ${symbol.name} is thread-local; ${LINKER_HINT}`);
		if (
			symbol.type !== SymbolType.none &&
			symbol.type !== SymbolType.object &&
			symbol.type !== SymbolType.function
		)
			reject(
				`symbol ${symbol.name} has type ${symbol.type}, which the standalone writer does not resolve; ${LINKER_HINT}`,
			);
		if (symbol.section === 0) {
			if (symbol.binding === SymbolBinding.local)
				reject(`local symbol ${symbol.name} is undefined`);
			undefineds.push(symbol.name);
			return;
		}
		if (symbol.section >= SHN_LORESERVE || !roles.has(symbol.section))
			reject(
				`symbol ${symbol.name} is defined outside the sections the standalone writer places`,
			);
		if (symbol.binding === SymbolBinding.global) defines.push(symbol.name);
	});
	for (const [role, section] of sections)
		for (const relocation of elf.relocations(section.index)) {
			const width = relocation.type === Relocation.abs64 ? 8 : 4;
			if (!RELOCATIONS[role].has(relocation.type))
				reject(
					`relocation ${relocationName(relocation.type)} at ${section.name}+0x${relocation.offset.toString(16)} against ${relocation.symbol.name || "a section"} is not one the standalone writer applies; ${LINKER_HINT}`,
				);
			if (relocation.offset < 0 || relocation.offset + width > section.size)
				reject(
					`relocation at ${section.name}+0x${relocation.offset.toString(16)} lies outside its section`,
				);
		}
	if (defines.length > 0) label = `${defines[0]} in ${label}`;
	return { label, elf, sections, roles, defines, undefineds };
}

function foreignSection(section: ElfSection): string {
	const constructors =
		/^\.(?:init_array|preinit_array|fini_array|ctors|dtors|init|fini)(?:\.|$)/;
	if (
		section.type === SectionType.initArray ||
		section.type === SectionType.preinitArray ||
		section.type === SectionType.finiArray ||
		constructors.test(section.name)
	)
		return `section ${section.name} registers static constructors or destructors, which an executable written without a linker does not run`;
	if ((section.flags & SectionFlag.tls) !== 0)
		return `section ${section.name} holds thread-local storage, which the template reserves none of`;
	if (section.name.startsWith(".eh_frame") || section.name === ".gcc_except_table")
		return `section ${section.name} holds unwind information, which the template's unwind table cannot include`;
	if (section.type === SectionType.group)
		return `section ${section.name} is a COMDAT group`;
	return `section ${section.name} (type ${section.type}, flags 0x${section.flags.toString(16)}) is not one the standalone writer places`;
}

/**
 * The smallest prepared template that exports every import of the application and
 * fits it; otherwise a rejection naming what no template provides.
 */
function selectTemplate(
	templates: ReadonlyArray<PreparedTemplate>,
	application: Application,
	layout: Layout,
	rootBytes: number,
	packIdentity: string,
): LoadedTemplate {
	const wanted = layout.installers.toSorted().join(",");
	const matching = templates.filter(
		({ record }) => Object.keys(record.installers).toSorted().join(",") === wanted,
	);
	if (matching.length === 0)
		throw new StandaloneRejection(
			`no standalone template of runtime pack ${packIdentity} links exactly the installers this program selects (${layout.installers.join(", ") || "none"}); prepare one with \`node src/driver/standalone/prepare.ts --pack <pack.json> --installers ${layout.installers.join(",") || '""'}\``,
		);
	let reason = "";
	for (const template of matching) {
		const { record } = template;
		const missing = [...application.imports].find(
			([name]) => record.imports[name] === undefined,
		);
		if (missing !== undefined) {
			reason = `${missing[1].label} references ${missing[0]}, which neither the application defines nor the runtime template exports`;
			continue;
		}
		const rodata =
			alignUp(
				record.relocations.end + RELA_SIZE * layout.relocationCount,
				REGION_ALIGNMENT.rodata,
			) +
			rootBytes -
			record.regions.rodata.address;
		const needs: Record<RegionRole, number> = {
			code: layout.code.length,
			rodata,
			data: layout.data.length,
		};
		const overflow = (["code", "rodata", "data"] as const).find(
			(role) => needs[role] > record.regions[role].capacity,
		);
		if (overflow !== undefined) {
			reason = `the application needs ${needs[overflow]} bytes in the ${overflow} region, more than the ${record.regions[overflow].capacity} bytes the largest prepared template reserves`;
			continue;
		}
		return loadTemplate(template);
	}
	throw new StandaloneRejection(reason);
}

interface Layout {
	/** Code in text order, trap-padded between objects. */
	readonly code: Uint8Array;
	/** Every object's rows, then every object's sites, then the installer table. */
	readonly data: Uint8Array;
	/** Where each object's content sections start, relative to their region. */
	readonly offsets: ReadonlyMap<ApplicationObject, ReadonlyMap<ContentRole, number>>;
	readonly rowsSize: number;
	/** The installers the table names, in table order. */
	readonly installers: ReadonlyArray<string>;
	/** Where the installer table starts, relative to the data region. */
	readonly table: number;
	/** The table's row pointers, relative to the data region, with the rows they name. */
	readonly tableRows: ReadonlyArray<{
		readonly offset: number;
		readonly installer: string;
	}>;
	/** Load-time relocations the application adds: its absolute references and table rows. */
	readonly relocationCount: number;
}

/**
 * Lays code out as a linker given `order` as its symbol ordering does: sections
 * with an ordered symbol first, by their earliest one, the rest in extraction order.
 * Offsets stay valid at any region address, since no section needs more alignment
 * than its region has.
 */
function layOut(
	application: Application,
	order: ReadonlyArray<string>,
	installers: ReadonlyArray<string>,
): Layout {
	const priority = new Map(order.map((symbol, index) => [symbol, index]));
	const rank = (object: ApplicationObject) => {
		const code = object.sections.get("code")!;
		let best = order.length;
		for (const symbol of object.elf.symbols)
			if (symbol.section === code.index && symbol.type !== SymbolType.section)
				best = Math.min(best, priority.get(symbol.name) ?? best);
		return best;
	};
	const withCode = application.objects.filter((object) => object.sections.has("code"));
	const ranks = new Map(withCode.map((object) => [object, rank(object)]));
	const codeOrder = withCode.toSorted(
		(left, right) => ranks.get(left)! - ranks.get(right)!,
	);
	const offsets = new Map<ApplicationObject, Map<ContentRole, number>>(
		application.objects.map((object) => [object, new Map()]),
	);
	const pieces = (
		objects: ReadonlyArray<ApplicationObject>,
		roles: ReadonlyArray<ContentRole>,
	) => {
		const placed: Array<{ readonly at: number; readonly bytes: Uint8Array }> = [];
		let size = 0;
		let rowsSize = 0;
		for (const role of roles) {
			for (const object of objects) {
				const section = object.sections.get(role);
				if (section === undefined) continue;
				size = alignUp(size, section.align);
				placed.push({ at: size, bytes: object.elf.content(section) });
				offsets.get(object)!.set(role, size);
				size += section.size;
			}
			if (role === "rows") rowsSize = size;
		}
		return { placed, size, rowsSize };
	};
	const text = pieces(codeOrder, ["code"]);
	const code = new Uint8Array(text.size).fill(0xcc);
	for (const { at, bytes } of text.placed) code.set(bytes, at);
	const definitions = pieces(application.objects, ["rows", "sites"]);
	const table = installerTable(installers);
	const tableAt = alignUp(definitions.size, 8);
	const data = new Uint8Array(tableAt + table.bytes.length);
	for (const { at, bytes } of definitions.placed) data.set(bytes, at);
	data.set(table.bytes, tableAt);
	return {
		code,
		data,
		offsets,
		rowsSize: definitions.rowsSize,
		installers,
		table: tableAt,
		tableRows: table.pointers.map(({ offset }, index) => ({
			offset: tableAt + offset,
			installer: installers[index]!,
		})),
		relocationCount: application.relocationCount + installers.length,
	};
}

function writeExecutable(
	template: LoadedTemplate,
	application: Application,
	layout: Layout,
	root: Uint8Array,
): Uint8Array {
	const { bytes: source, file, record } = template;
	const { regions } = record;
	const sections = file.sections;
	const relaDyn = sections[record.relocations.section]!;
	const relaPlt =
		record.relocations.plt === undefined ? undefined : sections[record.relocations.plt]!;

	// Template symbols: application names may not reuse a runtime definition.
	const symtabIndex = sections.findIndex(
		(section) => section.type === SectionType.symtab,
	);
	const symtab = sections[symtabIndex]!;
	const strtab = sections[symtab.link]!;
	const symbolData = view(content(source, symtab));
	const firstGlobal = symtab.info;
	const symbolCount = symtab.size / SYMBOL_SIZE;
	const reserved = new Set<string>(Object.values(APPLICATION_SYMBOLS));
	for (let index = firstGlobal; index < symbolCount; index++) {
		const symbol = readSymbol(symbolData, index * SYMBOL_SIZE);
		if (symbol.section !== 0)
			reserved.add(cString(source, strtab.offset + symbol.nameOffset));
	}
	reserved.delete(ENTRY);
	for (const [name, object] of application.definitions)
		if (reserved.has(name))
			throw new StandaloneRejection(
				`${object.label} defines ${name}, which the runtime template defines`,
			);

	const baseOf = (object: ApplicationObject, role: ContentRole) =>
		regions[REGION_OF[role]].address + layout.offsets.get(object)!.get(role)!;
	const resolve = (object: ApplicationObject, symbol: ElfSymbol): number => {
		if (symbol.section !== 0) {
			const base = baseOf(object, object.roles.get(symbol.section)!);
			return symbol.type === SymbolType.section ? base : base + symbol.value;
		}
		const owner = application.definitions.get(symbol.name);
		if (owner !== undefined) {
			const definition = owner.elf.symbols.find(
				(candidate) =>
					candidate.name === symbol.name && candidate.binding === SymbolBinding.global,
			)!;
			return resolve(owner, definition);
		}
		return record.imports[symbol.name]!;
	};

	const { relocationCount } = layout;
	const relaSize = relaDyn.size + RELA_SIZE * relocationCount;
	const pltAddress = relaDyn.addr + relaSize;
	const rootAddress = alignUp(pltAddress + (relaPlt?.size ?? 0), REGION_ALIGNMENT.rodata);
	const entryOwner = application.definitions.get(ENTRY)!;
	const entrySymbol = entryOwner.elf.symbols.find(
		(symbol) => symbol.name === ENTRY && symbol.binding === SymbolBinding.global,
	)!;
	const values: Record<ApplicationSymbol, number> = {
		entry: resolve(entryOwner, entrySymbol),
		sourceRoot: rootAddress,
		definitionsStart: regions.data.address,
		definitionsStop: regions.data.address + layout.rowsSize,
		installerCount: regions.data.address + layout.table,
		installerRows: regions.data.address + layout.table + INSTALLER_ROWS_OFFSET,
	};

	const rel32 = (value: number, where: string) => {
		if (value < -(2 ** 31) || value >= 2 ** 31)
			throw new StandaloneRejection(`${where} does not reach its target within 2 GiB`);
		return value;
	};
	const appRelocations: Array<RelaEntry> = [];
	const codeData = view(layout.code);
	const dataData = view(layout.data);
	for (const object of application.objects)
		for (const [role, section] of object.sections) {
			const base = baseOf(object, role);
			for (const relocation of object.elf.relocations(section.index)) {
				const at = base + relocation.offset;
				const target = resolve(object, relocation.symbol) + relocation.addend;
				if (relocation.type === Relocation.abs64) {
					appRelocations.push({
						offset: at,
						type: Relocation.relative,
						symbol: 0,
						addend: target,
					});
					continue;
				}
				const local = at - regions[REGION_OF[role]].address;
				const value = rel32(
					target - at,
					`${object.label}: ${section.name}+0x${relocation.offset.toString(16)}`,
				);
				(role === "code" ? codeData : dataData).setInt32(local, value, true);
			}
		}
	for (const row of layout.tableRows)
		appRelocations.push({
			offset: regions.data.address + row.offset,
			type: Relocation.relative,
			symbol: 0,
			addend: record.installers[row.installer]!,
		});

	// The template's relative relocations lead, so DT_RELACOUNT still counts a prefix.
	const templateEntries = readRela(content(source, relaDyn));
	for (const site of record.sites)
		if (site.kind === "dynamic") {
			const entry = templateEntries[site.entry]!;
			templateEntries[site.entry] = {
				...entry,
				addend: values[site.symbol] + site.delta,
			};
		}
	const entries = [
		...templateEntries.slice(0, record.relocations.relative),
		...appRelocations,
		...templateEntries.slice(record.relocations.relative),
	];

	// Segments keep their addresses; only file offsets move, by whole pages.
	const loads = file.segments.flatMap((segment, index) =>
		segment.type === SegmentType.load ? [{ segment, index }] : [],
	);
	const sized = new Map<number, { filesz: number; memsz: number }>();
	const rodataSegment = file.segments[regions.rodata.segment]!;
	const rootEnd = rootAddress + root.length;
	sized.set(regions.rodata.segment, {
		filesz: rootEnd - rodataSegment.vaddr,
		memsz: rootEnd - rodataSegment.vaddr,
	});
	const codeSegment = file.segments[regions.code.segment]!;
	const codeFilesz =
		layout.code.length > 0
			? regions.code.address + layout.code.length - codeSegment.vaddr
			: codeSegment.filesz;
	sized.set(regions.code.segment, { filesz: codeFilesz, memsz: codeFilesz });
	const dataSegment = file.segments[regions.data.segment]!;
	sized.set(regions.data.segment, {
		filesz:
			layout.data.length > 0
				? regions.data.address + layout.data.length - dataSegment.vaddr
				: dataSegment.filesz,
		memsz: dataSegment.memsz,
	});
	const placedSegments = new Map<number, ProgramHeader>();
	let fileEnd = 0;
	for (const { segment, index } of loads) {
		const size = sized.get(index) ?? { filesz: segment.filesz, memsz: segment.memsz };
		const offset =
			placedSegments.size === 0
				? segment.offset
				: congruentOffset(fileEnd, segment.vaddr, segment.align);
		placedSegments.set(index, { ...segment, offset, ...size });
		fileEnd = offset + size.filesz;
	}
	const shiftOf = (address: number) => {
		const found = loads.find(
			({ segment }) =>
				address >= segment.vaddr && address <= segment.vaddr + segment.memsz,
		);
		if (found === undefined)
			throw new Error(`template address 0x${address.toString(16)} lies in no segment`);
		return placedSegments.get(found.index)!.offset - found.segment.offset;
	};
	const fileOffset = (address: number) => {
		const found = loads.find(
			({ segment, index }) =>
				address >= segment.vaddr &&
				address < segment.vaddr + placedSegments.get(index)!.filesz,
		);
		if (found === undefined)
			throw new Error(`address 0x${address.toString(16)} has no file bytes`);
		return placedSegments.get(found.index)!.offset + address - found.segment.vaddr;
	};

	// Non-allocated sections follow the loadable content, then the section headers.
	const symbols = rebuildSymbols(
		template,
		application,
		layout,
		values,
		root.length,
		resolve,
	);
	const trailing: Array<{
		readonly index: number;
		readonly bytes: Uint8Array;
		offset: number;
	}> = [];
	let size = fileEnd;
	sections.forEach((section, index) => {
		if (index === 0 || (section.flags & SectionFlag.alloc) !== 0) return;
		const bytes =
			index === symtabIndex
				? symbols.symtab
				: index === symtab.link
					? symbols.strtab
					: content(source, section);
		size = alignUp(size, section.addralign);
		trailing.push({ index, bytes, offset: size });
		size += bytes.length;
	});
	const headerOffset = alignUp(size, 8);
	const out = new Uint8Array(headerOffset + sections.length * SECTION_HEADER_SIZE);
	const data = view(out);

	for (const { segment, index } of loads) {
		const placedSegment = placedSegments.get(index)!;
		const copied =
			index === regions.rodata.segment ? relaDyn.offset - segment.offset : segment.filesz;
		out.set(
			source.subarray(segment.offset, segment.offset + copied),
			placedSegment.offset,
		);
	}
	entries.forEach((entry, index) =>
		writeRela(data, fileOffset(relaDyn.addr) + index * RELA_SIZE, entry),
	);
	if (relaPlt !== undefined) out.set(content(source, relaPlt), fileOffset(pltAddress));
	out.set(root, fileOffset(rootAddress));
	const codeFileStart = fileOffset(codeSegment.vaddr) + codeSegment.filesz;
	if (layout.code.length > 0) {
		// Trap padding between the template's last code and the region, as a linker pads text.
		out.fill(0xcc, codeFileStart, fileOffset(regions.code.address));
		out.set(layout.code, fileOffset(regions.code.address));
	}
	if (layout.data.length > 0) out.set(layout.data, fileOffset(regions.data.address));
	for (const site of record.sites)
		if (site.kind === "rel32") {
			const value = values[site.symbol] + site.addend - site.at;
			data.setInt32(
				fileOffset(site.at),
				rel32(value, `the runtime's reference to ${APPLICATION_SYMBOLS[site.symbol]}`),
				true,
			);
		}

	file.segments.forEach((segment, index) => {
		const header =
			placedSegments.get(index) ??
			(segment.type === SegmentType.gnuStack && segment.filesz === 0
				? segment
				: { ...segment, offset: segment.offset + shiftOf(segment.vaddr) });
		writeProgramHeader(
			data,
			file.programHeaderOffset + index * PROGRAM_HEADER_SIZE,
			header,
		);
	});

	const dynamicSegment = file.segments.find(
		(segment) => segment.type === SegmentType.dynamic,
	)!;
	const dynamicAt = fileOffset(dynamicSegment.vaddr);
	readDynamic(
		source.subarray(dynamicSegment.offset, dynamicSegment.offset + dynamicSegment.filesz),
	).forEach((entry, index) => {
		const update: Partial<Record<number, number>> = {
			[DynamicTag.relaSize]: relaSize,
			[DynamicTag.relaCount]: record.relocations.relative + relocationCount,
			...(relaPlt === undefined ? {} : { [DynamicTag.jmpRel]: pltAddress }),
		};
		const value = update[entry.tag];
		if (value !== undefined)
			data.setBigUint64(dynamicAt + index * DYNAMIC_SIZE + 8, BigInt(value), true);
	});

	const offsets = new Map(trailing.map((piece) => [piece.index, piece.offset]));
	for (const piece of trailing) out.set(piece.bytes, piece.offset);
	// Regions become the sections they were reserved for; an empty one still names
	// its place in the file.
	const asProgbits = (
		section: SectionHeader,
		role: RegionRole,
		addr: number,
		sectionSize: number,
	): SectionHeader => {
		const segment = regions[role].segment;
		return {
			...section,
			type: SectionType.progbits,
			addr,
			offset: placedSegments.get(segment)!.offset + addr - file.segments[segment]!.vaddr,
			size: sectionSize,
		};
	};
	sections.forEach((section, index) => {
		let header: SectionHeader;
		if (index === 0) header = section;
		else if ((section.flags & SectionFlag.alloc) === 0)
			header = {
				...section,
				offset: offsets.get(index)!,
				size:
					index === symtabIndex
						? symbols.symtab.length
						: index === symtab.link
							? symbols.strtab.length
							: section.size,
				info: index === symtabIndex ? symbols.firstGlobal : section.info,
			};
		else if (index === record.relocations.section)
			header = { ...section, size: relaSize };
		else if (index === record.relocations.plt)
			header = { ...section, addr: pltAddress, offset: fileOffset(pltAddress) };
		else if (index === regions.rodata.section)
			header = asProgbits(section, "rodata", rootAddress, root.length);
		else if (index === regions.code.section)
			header = asProgbits(section, "code", regions.code.address, layout.code.length);
		else if (index === regions.data.section)
			header = asProgbits(section, "data", regions.data.address, layout.data.length);
		else header = { ...section, offset: section.offset + shiftOf(section.addr) };
		writeSectionHeader(data, headerOffset + index * SECTION_HEADER_SIZE, header);
	});
	writeSectionTableLocation(data, headerOffset, sections.length, file.sectionNames);
	return out;
}

/**
 * The template's symbol table with the application symbols the writer defined
 * moved to their places, and the application's own symbols added, locals before
 * globals as the format requires.
 */
function rebuildSymbols(
	template: LoadedTemplate,
	application: Application,
	layout: Layout,
	values: Readonly<Record<ApplicationSymbol, number>>,
	rootLength: number,
	resolve: (object: ApplicationObject, symbol: ElfSymbol) => number,
): {
	readonly symtab: Uint8Array;
	readonly strtab: Uint8Array;
	readonly firstGlobal: number;
} {
	const { bytes: source, file, record } = template;
	const symtab = file.sections.find((section) => section.type === SectionType.symtab)!;
	const strings = new StringTable(content(source, file.sections[symtab.link]!));
	const templateSymbols = content(source, symtab);
	const firstGlobal = symtab.info;
	const regionSection: Record<ContentRole, number> = {
		code: record.regions.code.section,
		rows: record.regions.data.section,
		sites: record.regions.data.section,
	};
	const locals: Array<SymbolEntry> = [];
	const globals: Array<SymbolEntry> = [];
	for (const object of application.objects)
		for (const symbol of object.elf.symbols) {
			if (
				symbol.section === 0 ||
				symbol.type === SymbolType.section ||
				symbol.type === SymbolType.file
			)
				continue;
			if (symbol.name === ENTRY && symbol.binding === SymbolBinding.global) continue;
			(symbol.binding === SymbolBinding.local ? locals : globals).push({
				nameOffset: strings.add(symbol.name),
				binding: symbol.binding,
				type: symbol.type,
				other: 0,
				section: regionSection[object.roles.get(symbol.section)!],
				value: resolve(object, symbol),
				size: symbol.size,
			});
		}
	const count = templateSymbols.length / SYMBOL_SIZE + locals.length + globals.length;
	const out = new Uint8Array(count * SYMBOL_SIZE);
	const data = view(out);
	out.set(templateSymbols.subarray(0, firstGlobal * SYMBOL_SIZE));
	locals.forEach((symbol, index) =>
		writeSymbol(data, (firstGlobal + index) * SYMBOL_SIZE, symbol),
	);
	out.set(
		templateSymbols.subarray(firstGlobal * SYMBOL_SIZE),
		(firstGlobal + locals.length) * SYMBOL_SIZE,
	);
	globals.forEach((symbol, index) =>
		writeSymbol(
			data,
			(templateSymbols.length / SYMBOL_SIZE + locals.length + index) * SYMBOL_SIZE,
			symbol,
		),
	);
	const entryOwner = application.definitions.get(ENTRY)!;
	const entrySize = entryOwner.elf.symbols.find((symbol) => symbol.name === ENTRY)!.size;
	const moved: Record<
		ApplicationSymbol,
		{ value: number; size: number; section: number }
	> = {
		entry: { value: values.entry, size: entrySize, section: record.regions.code.section },
		sourceRoot: {
			value: values.sourceRoot,
			size: rootLength,
			section: record.regions.rodata.section,
		},
		definitionsStart: {
			value: values.definitionsStart,
			size: 0,
			section: record.regions.data.section,
		},
		definitionsStop: {
			value: values.definitionsStop,
			size: 0,
			section: record.regions.data.section,
		},
		installerCount: {
			value: values.installerCount,
			size: 4,
			section: record.regions.data.section,
		},
		installerRows: {
			value: values.installerRows,
			size: layout.data.length - layout.table - INSTALLER_ROWS_OFFSET,
			section: record.regions.data.section,
		},
	};
	for (const role of APPLICATION_ROLES) {
		const index = record.symbols[role];
		const at = (index < firstGlobal ? index : index + locals.length) * SYMBOL_SIZE;
		writeSymbol(data, at, { ...readSymbol(data, at), ...moved[role] });
	}
	return {
		symtab: out,
		strtab: strings.bytes(),
		firstGlobal: firstGlobal + locals.length,
	};
}
