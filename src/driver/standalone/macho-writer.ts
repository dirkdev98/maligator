import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import {
	DEFINITION_SECTION,
	DEFINITION_SEGMENT,
	SITE_SECTION,
	SITE_SEGMENT,
} from "../../compiler/abi.ts";
import { ENTRY_SYMBOL } from "../../compiler/graph.ts";
import { encodeAddLow, encodeAdrp, isAddImm } from "../image/arm64.ts";
import {
	signatureWithPageHashes,
	adHocSignatureSize,
	PAGE_HASH_SIZE,
	pageHash,
	readCodeDirectory,
	signatureTraits,
	slotOf,
} from "../image/codesign.ts";
import { INSTALLER_ROWS_OFFSET, installerTable } from "../image/installers.ts";
import {
	LINKER_HINT,
	StandaloneRejection,
	codeOrder,
	extract,
	readArchive,
} from "./application.ts";
import type { StandaloneReport, StandaloneRequest } from "./application.ts";
import { MACHO_APPLICATION_SYMBOLS, templateLayout } from "./macho-template.ts";
import type { TemplateLayout } from "./macho-template.ts";
import {
	Arm64Relocation,
	LoadCommand,
	SectionType,
	SymbolType,
	WEAK_SYMBOL,
	alignTo,
	buildExportTrie,
	chainRebases,
	encodeName,
	isBind,
	objectEnd,
	readChainedFixups,
	readExportTrie,
	readFunctionStarts,
	readMachObject,
	readNlist,
	regularExport,
	relocationsOf,
	segmentStarts,
	viewOf,
	writeChainedFixups,
	writeFunctionStarts,
	writeNlist,
} from "./macho.ts";
import type {
	MachObject,
	MachRelocation,
	MachSection,
	MachSymbol,
	Nlist,
} from "./macho.ts";
import type { ApplicationSymbol } from "./stub.ts";
import { loadTemplate, preparedTemplates, standaloneTemplateRoot } from "./template.ts";
import type { MachOTemplateRecord, PreparedTemplate } from "./template.ts";

/** Segments start on arm64's 16 KiB pages. */
const SEGMENT_ALIGN = 0x4000;
const BRANCH_REACH = 2 ** 27;

/**
 * Writes the arm64 Mach-O executable of an application from the prepared template
 * of its pack that links its installers, without a linker. Code and the source
 * root fill `__MAL_TEXT`, definition rows, property sites and the installer table
 * fill `__MAL_DATA`, the runtime's references to them are retargeted, and
 * `__LINKEDIT` is rebuilt: chained fixups gain the application's rebases, the
 * export trie, function starts and symbol table its symbols, and a new UUID and ad
 * hoc signature come last, as `ld` writes them.
 */
export function writeMachOExecutable(request: StandaloneRequest): {
	readonly bytes: Uint8Array;
	readonly report: StandaloneReport;
} {
	const { prefix, tail, report } = assembleMachO(request);
	const bytes = new Uint8Array(prefix.length + tail.length);
	bytes.set(prefix);
	bytes.set(tail, prefix.length);
	return { bytes, report };
}

/** Writes into a private staging path that the caller will publish by rename. */
export async function stageMachOExecutable(
	request: StandaloneRequest,
	staged: string,
): Promise<StandaloneReport> {
	const { prefix, tail, report } = assembleMachO(request);
	const file = await open(staged, "wx", 0o755);
	try {
		const buffers = [prefix, tail];
		for (let position = 0; buffers.length > 0;) {
			const { bytesWritten } = await file.writev(buffers, position);
			if (bytesWritten === 0) throw new Error(`could not write ${staged}`);
			position += bytesWritten;
			let remaining = bytesWritten;
			while (buffers.length > 0 && remaining >= buffers[0]!.length)
				remaining -= buffers.shift()!.length;
			if (remaining > 0) buffers[0] = buffers[0]!.subarray(remaining);
		}
	} finally {
		await file.close();
	}
	return report;
}

function assembleMachO(request: StandaloneRequest) {
	const { pack } = request;
	const application = readApplication(request.inputs);
	const layout = layOut(application, request.order, request.installers);
	const prepared = selectTemplate(
		preparedTemplates(
			pack,
			request.templates ?? standaloneTemplateRoot(),
			request.ffiTemplate,
		),
		application,
		layout,
		pack.identity,
		request.ffiTemplate,
	);
	const template = loadTemplate(prepared);
	const root = encodeName(`${request.sourceRoot}\0`);
	const written = writeExecutable(
		template,
		application,
		layout,
		root,
		request.identifier,
	);
	return {
		prefix: written.prefix,
		tail: written.tail,
		report: {
			template: template.record.id,
			installers: layout.installers,
			codeBytes: layout.code.length,
			dataBytes: layout.data.length,
			rodataBytes: root.length,
			relocations: written.rebases,
			objects: application.objects.length,
		},
	};
}

type ContentRole = "code" | "rows" | "sites";

const CONTENT_SECTIONS: Readonly<Record<string, ContentRole>> = {
	"__TEXT,__text": "code",
	[`${DEFINITION_SEGMENT},${DEFINITION_SECTION}`]: "rows",
	[`${SITE_SEGMENT},${SITE_SECTION}`]: "sites",
};

const OBJECT_COMMANDS: ReadonlySet<number> = new Set([
	LoadCommand.segment64,
	LoadCommand.symtab,
	LoadCommand.dysymtab,
	LoadCommand.buildVersion,
]);

interface ApplicationObject {
	readonly label: string;
	readonly object: MachObject;
	readonly sections: ReadonlyMap<ContentRole, MachSection>;
	/** Section ordinal to role. */
	readonly roles: ReadonlyMap<number, ContentRole>;
	readonly relocations: ReadonlyMap<ContentRole, ReadonlyArray<MachRelocation>>;
	readonly defines: ReadonlyArray<string>;
	readonly undefineds: ReadonlyArray<string>;
}

interface Application {
	readonly objects: ReadonlyArray<ApplicationObject>;
	readonly definitions: ReadonlyMap<string, ApplicationObject>;
	readonly imports: ReadonlyMap<string, ApplicationObject>;
}

function readApplication(inputs: ReadonlyArray<string>): Application {
	const members = inputs.flatMap((input) =>
		readArchive(input, machOPayloadEnd).map(readObject),
	);
	return extract(members, ENTRY_SYMBOL);
}

function machOPayloadEnd(padded: Uint8Array, label: string): number {
	if (padded.length < 32 || viewOf(padded).getUint32(0, true) !== 0xfeedfacf)
		throw new StandaloneRejection(`${label}: not a Mach-O object; ${LINKER_HINT}`);
	return objectEnd(padded);
}

function readObject(member: {
	readonly label: string;
	readonly bytes: Uint8Array;
}): ApplicationObject {
	let { label } = member;
	const reject = (message: string): never => {
		throw new StandaloneRejection(`${label}: ${message}`);
	};
	let object: MachObject;
	try {
		object = readMachObject(member.bytes);
	} catch (error) {
		return reject(`${(error as Error).message}; ${LINKER_HINT}`);
	}
	const command = object.commands.find((kind) => !OBJECT_COMMANDS.has(kind));
	if (command !== undefined)
		reject(
			`has load command 0x${command.toString(16)}, which the standalone writer does not read; ${LINKER_HINT}`,
		);
	const sections = new Map<ContentRole, MachSection>();
	const roles = new Map<number, ContentRole>();
	for (const section of object.sections) {
		const role = CONTENT_SECTIONS[`${section.segment},${section.name}`];
		if (role === undefined || section.type !== SectionType.regular || sections.has(role))
			reject(`${foreignSection(section)}; ${LINKER_HINT}`);
		if (section.align > SEGMENT_ALIGN)
			reject(
				`section ${section.segment},${section.name} needs ${section.align}-byte alignment, more than a segment has`,
			);
		sections.set(role!, section);
		roles.set(section.ordinal, role!);
	}

	const defines: Array<string> = [];
	const undefineds: Array<string> = [];
	for (const symbol of object.symbols) {
		if ((symbol.type & SymbolType.stab) !== 0) continue;
		const kind = symbol.type & SymbolType.typeMask;
		const external = (symbol.type & SymbolType.external) !== 0;
		if (
			(symbol.type & SymbolType.privateExternal) !== 0 ||
			(symbol.desc & WEAK_SYMBOL) !== 0
		)
			reject(
				`symbol ${symbol.name} is private or weak, which the standalone writer does not resolve; ${LINKER_HINT}`,
			);
		if (kind === SymbolType.undefined) {
			if (!external) reject(`local symbol ${symbol.name} is undefined`);
			if (symbol.value !== 0)
				reject(`symbol ${symbol.name} is a common symbol; ${LINKER_HINT}`);
			undefineds.push(symbol.name);
			continue;
		}
		if (kind !== SymbolType.section || !roles.has(symbol.section))
			reject(
				`symbol ${symbol.name} is defined outside the sections the standalone writer places`,
			);
		if (external) defines.push(symbol.name);
	}

	const relocations = new Map<ContentRole, ReadonlyArray<MachRelocation>>();
	for (const [role, section] of sections) {
		const list = relocationsOf(object, section);
		const view = viewOf(object.bytes);
		const location = (relocation: MachRelocation) =>
			`${section.segment},${section.name}+0x${relocation.address.toString(16)}`;
		for (const relocation of list) {
			const width = 2 ** relocation.length;
			if (relocation.address < 0 || relocation.address + width > section.size)
				reject(`relocation at ${location(relocation)} lies outside its section`);
			const symbol = relocation.external ? object.symbols[relocation.symbol] : undefined;
			const expected = expectedForm(role, relocation, view, section.offset);
			if (
				symbol === undefined ||
				(symbol.type & SymbolType.stab) !== 0 ||
				expected !== undefined
			)
				reject(
					`relocation ${relocationName(relocation)} at ${location(relocation)}${symbol === undefined ? "" : ` against ${symbol.name}`} is not one the standalone writer applies${expected ? ` (${expected})` : ""}; ${LINKER_HINT}`,
				);
		}
		relocations.set(role, list);
	}
	if (defines.length > 0) label = `${defines[0]} in ${label}`;
	return { label, object, sections, roles, relocations, defines, undefineds };
}

/** Why a relocation is not in a form the writer applies, or undefined when it is. */
function expectedForm(
	role: ContentRole,
	relocation: MachRelocation,
	view: DataView,
	sectionOffset: number,
): string | undefined {
	if (!relocation.external) return "it names a section, not a symbol";
	if (role !== "code")
		return relocation.type === Arm64Relocation.unsigned &&
			relocation.length === 3 &&
			!relocation.pcRelative
			? undefined
			: "data takes 64-bit pointers only";
	switch (relocation.type) {
		case Arm64Relocation.branch26:
		case Arm64Relocation.page21:
			return relocation.pcRelative && relocation.length === 2 ? undefined : "malformed";
		case Arm64Relocation.pageoff12:
			if (relocation.pcRelative || relocation.length !== 2) return "malformed";
			return isAddImm(view.getUint32(sectionOffset + relocation.address, true))
				? undefined
				: "only an ADD completes a page address";
		default:
			return "code takes branches and page addresses only";
	}
}

const RELOCATION_NAMES: Readonly<Record<number, string>> = {
	0: "ARM64_RELOC_UNSIGNED",
	1: "ARM64_RELOC_SUBTRACTOR",
	2: "ARM64_RELOC_BRANCH26",
	3: "ARM64_RELOC_PAGE21",
	4: "ARM64_RELOC_PAGEOFF12",
	5: "ARM64_RELOC_GOT_LOAD_PAGE21",
	6: "ARM64_RELOC_GOT_LOAD_PAGEOFF12",
	7: "ARM64_RELOC_POINTER_TO_GOT",
	8: "ARM64_RELOC_TLVP_LOAD_PAGE21",
	9: "ARM64_RELOC_TLVP_LOAD_PAGEOFF12",
	10: "ARM64_RELOC_ADDEND",
};

function relocationName(relocation: MachRelocation): string {
	return RELOCATION_NAMES[relocation.type] ?? `type ${relocation.type}`;
}

function foreignSection(section: MachSection): string {
	const name = `${section.segment},${section.name}`;
	if (
		section.type === SectionType.modInitFunctionPointers ||
		section.type === SectionType.modTermFunctionPointers ||
		section.type === SectionType.initFunctionOffsets
	)
		return `section ${name} registers static constructors or destructors, which an executable written without a linker does not run`;
	if (
		section.type >= SectionType.threadLocalRegular &&
		section.type <= SectionType.threadLocalInitFunctionPointers
	)
		return `section ${name} holds thread-local storage, which the template reserves none of`;
	if (
		name === "__LD,__compact_unwind" ||
		section.name === "__eh_frame" ||
		section.name === "__gcc_except_tab"
	)
		return `section ${name} holds unwind information, which the template's unwind table cannot include`;
	return `section ${name} (type 0x${section.type.toString(16)}) is not one the standalone writer places`;
}

interface Layout {
	/** Code in text order, zero-padded between objects. */
	readonly code: Uint8Array;
	/** Every object's rows, then every object's sites, then the installer table. */
	readonly data: Uint8Array;
	/** Where each object's content sections start, relative to their segment's content. */
	readonly offsets: ReadonlyMap<ApplicationObject, ReadonlyMap<ContentRole, number>>;
	readonly rowsSize: number;
	/** The installers the table names, in table order. */
	readonly installers: ReadonlyArray<string>;
	/** Where the installer table starts, relative to the data. */
	readonly table: number;
	readonly tableRows: ReadonlyArray<{
		readonly offset: number;
		readonly installer: string;
	}>;
}

/**
 * Lays code out in the order a linker given `order` as its order file does, and
 * the data after it. Offsets stay valid at any segment address, since no section
 * needs more alignment than a segment has.
 */
function layOut(
	application: Application,
	order: ReadonlyArray<string>,
	installers: ReadonlyArray<string>,
): Layout {
	const offsets = new Map<ApplicationObject, Map<ContentRole, number>>(
		application.objects.map((object) => [object, new Map()]),
	);
	const place = (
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
				size = alignTo(size, section.align);
				placed.push({
					at: size,
					bytes: object.object.bytes.subarray(
						section.offset,
						section.offset + section.size,
					),
				});
				offsets.get(object)!.set(role, size);
				size += section.size;
			}
			if (role === "rows") rowsSize = size;
		}
		return { placed, size, rowsSize };
	};
	const text = place(
		codeOrder(
			application.objects.filter((object) => object.sections.has("code")),
			order,
			(object) =>
				object.object.symbols
					.filter((symbol) => symbol.section === object.sections.get("code")!.ordinal)
					.map((symbol) => symbol.name),
		),
		["code"],
	);
	const code = new Uint8Array(text.size);
	for (const { at, bytes } of text.placed) code.set(bytes, at);
	const definitions = place(application.objects, ["rows", "sites"]);
	const table = installerTable(installers);
	const tableAt = alignTo(definitions.size, 8);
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
	};
}

interface LoadedTemplate {
	readonly record: MachOTemplateRecord;
	readonly bytes: Uint8Array;
}

/** The prepared template linking exactly the program's installers and exporting its imports. */
function selectTemplate(
	templates: ReadonlyArray<PreparedTemplate>,
	application: Application,
	layout: Layout,
	packIdentity: string,
	ffiTemplate: string | undefined,
): PreparedTemplate<MachOTemplateRecord> {
	const wanted = layout.installers.toSorted().join(",");
	const matching = templates.filter(
		(template): template is PreparedTemplate<MachOTemplateRecord> =>
			template.record.format === "macho" &&
			Object.keys(template.record.installers).toSorted().join(",") === wanted,
	);
	if (matching.length === 0 && ffiTemplate !== undefined)
		throw new StandaloneRejection(
			`FFI template ${ffiTemplate} does not match this runtime pack and installer set (${layout.installers.join(", ") || "none"}); prepare it again with the required --installers`,
		);
	if (matching.length === 0)
		throw new StandaloneRejection(
			`no standalone template of runtime pack ${packIdentity} links exactly the installers this program selects (${layout.installers.join(", ") || "none"}); prepare one with \`node src/driver/standalone/prepare.ts --pack <pack.json> --installers ${layout.installers.join(",") || '""'}\``,
		);
	let reason = "";
	for (const template of matching) {
		const missing = [...application.imports].find(
			([name]) => template.record.imports[name] === undefined,
		);
		if (missing === undefined) return template;
		reason = `${missing[1].label} references ${missing[0]}, which neither the application defines nor the runtime template exports`;
	}
	throw new StandaloneRejection(reason);
}

const TARGET_MASK = (1n << 36n) - 1n;
const PAGE = 4096;

/** A B or BL at `site` to `target`, keeping which; undefined beyond its reach. */
function encodeBranch(word: number, site: number, target: number): number | undefined {
	const delta = target - site;
	if (delta % 4 !== 0 || delta < -BRANCH_REACH || delta >= BRANCH_REACH) return undefined;
	return ((word & 0xfc000000) | ((delta / 4) & 0x3ffffff)) >>> 0;
}

function writeExecutable(
	template: LoadedTemplate,
	application: Application,
	layout: Layout,
	root: Uint8Array,
	identifier: string,
) {
	const { bytes: source, record } = template;
	const facts: TemplateLayout | string = templateLayout(source);
	if (typeof facts === "string") throw new Error(`the prepared template ${facts}`);
	const { executable, text, data, linkedit } = facts;
	const { base, dysymtab } = executable;
	const signature = source.subarray(executable.codeSignature.offset);
	const directory = readCodeDirectory(signature, executable.codeSignature.offset);
	if (typeof directory === "string")
		throw new Error(`the prepared template's signature: ${directory}`);
	const traits = signatureTraits(signature);
	const { pageSize: hashedPage } = directory;
	if (text.fileOffset % hashedPage !== 0 || text.fileOffset > directory.codeLimit)
		throw new Error(
			"the prepared template's runtime does not end on a signed page boundary",
		);
	const dirtyPages = new Set<number>();
	const markDirty = (at: number, length: number) => {
		for (
			let page = Math.floor(at / hashedPage);
			page <= Math.floor((at + length - 1) / hashedPage);
			page++
		)
			dirtyPages.add(page);
	};
	const sourceView = viewOf(source);
	const text8 = Buffer.from(source.buffer, source.byteOffset, source.byteLength);
	const templateSymbols = Array.from({ length: dysymtab.externalCount }, (_, index) => {
		const entry = readNlist(
			sourceView,
			executable.symtab.symbols + 16 * (dysymtab.externals + index),
		);
		const at = executable.symtab.strings + entry.name;
		return { entry, name: text8.toString("utf8", at, text8.indexOf(0, at)) };
	});

	// Application names may not reuse a runtime definition.
	const reserved = new Set([
		...templateSymbols.map(({ name }) => name),
		...Object.values(MACHO_APPLICATION_SYMBOLS),
	]);
	reserved.delete(ENTRY_SYMBOL);
	for (const [name, object] of application.definitions)
		if (reserved.has(name))
			throw new StandaloneRejection(
				`${object.label} defines ${name}, which the runtime template defines`,
			);

	const codeAddress = text.address;
	const rootAddress = alignTo(codeAddress + layout.code.length, facts.rodata.align);
	const textSize = alignTo(rootAddress + root.length - text.address, SEGMENT_ALIGN);
	const dataAddress = text.address + textSize;
	const dataSize = alignTo(layout.data.length, SEGMENT_ALIGN);
	const dataFileOffset = text.fileOffset + textSize;
	const linkeditFileOffset = dataFileOffset + dataSize;

	const baseOf = (object: ApplicationObject, role: ContentRole) =>
		(role === "code" ? codeAddress : dataAddress) +
		layout.offsets.get(object)!.get(role)!;
	const sectionAddress = (object: ApplicationObject, symbol: MachSymbol): number => {
		const role = object.roles.get(symbol.section)!;
		return baseOf(object, role) + symbol.value - object.sections.get(role)!.address;
	};
	const definitionAddresses = new Map<string, number>();
	for (const object of application.objects)
		for (const symbol of object.object.symbols)
			if (
				(symbol.type & SymbolType.typeMask) === SymbolType.section &&
				(symbol.type & SymbolType.external) !== 0 &&
				application.definitions.get(symbol.name) === object &&
				!definitionAddresses.has(symbol.name)
			)
				definitionAddresses.set(symbol.name, sectionAddress(object, symbol));
	const addressOf = (object: ApplicationObject, symbol: MachSymbol) =>
		(symbol.type & SymbolType.typeMask) === SymbolType.section
			? sectionAddress(object, symbol)
			: (definitionAddresses.get(symbol.name) ?? record.imports[symbol.name]!);

	const codeView = viewOf(layout.code);
	const segmentData = new Uint8Array(dataSize);
	segmentData.set(layout.data);
	const dataView = viewOf(segmentData);
	const rebases: Array<{ offset: number; target: number }> = [];
	for (const object of application.objects)
		for (const [role, section] of object.sections) {
			const sectionBase = baseOf(object, role);
			for (const relocation of object.relocations.get(role)!) {
				const symbol = object.object.symbols[relocation.symbol]!;
				const target = addressOf(object, symbol);
				const at = sectionBase + relocation.address;
				if (relocation.type === Arm64Relocation.unsigned) {
					const offset = at - dataAddress;
					rebases.push({
						offset,
						target: target + Number(dataView.getBigInt64(offset, true)) - base,
					});
					continue;
				}
				const local = at - codeAddress;
				const word = codeView.getUint32(local, true);
				const encoded =
					relocation.type === Arm64Relocation.branch26
						? encodeBranch(word, at, target)
						: relocation.type === Arm64Relocation.page21
							? encodeAdrp(word, at, target)
							: encodeAddLow(word, target);
				if (encoded === undefined) {
					const where = `${object.label}: ${section.segment},${section.name}+0x${relocation.address.toString(16)}`;
					throw new StandaloneRejection(
						`${where} does not reach ${symbol.name} within ${relocation.type === Arm64Relocation.branch26 ? "128 MiB" : "4 GiB"}`,
					);
				}
				codeView.setUint32(local, encoded, true);
			}
		}
	for (const row of layout.tableRows)
		rebases.push({
			offset: row.offset,
			target: record.installers[row.installer]! - base,
		});
	rebases.sort((left, right) => left.offset - right.offset);

	const fixups = readChainedFixups(
		source.subarray(
			executable.chainedFixups.offset,
			executable.chainedFixups.offset + executable.chainedFixups.size,
		),
	);
	if (typeof fixups === "string") throw new Error(`the prepared template ${fixups}`);
	const pageSize =
		fixups.segments.find((starts) => starts !== undefined)?.pageSize ?? SEGMENT_ALIGN;
	const pageStarts = chainRebases(segmentData, pageSize, rebases);
	const chainedFixups = writeChainedFixups({
		...fixups,
		segments: fixups.segments.map((starts, index) =>
			index === data.index && rebases.length > 0
				? segmentStarts(pageSize, dataAddress - base, pageStarts)
				: starts,
		),
	});

	// The runtime's references to the application symbols.
	const entryOwner = application.definitions.get(ENTRY_SYMBOL)!;
	const values: Record<ApplicationSymbol, number> = {
		entry: addressOf(
			entryOwner,
			entryOwner.object.symbols.find((symbol) => symbol.name === ENTRY_SYMBOL)!,
		),
		sourceRoot: rootAddress,
		definitionsStart: dataAddress,
		definitionsStop: dataAddress + layout.rowsSize,
		installerCount: dataAddress + layout.table,
		installerRows: dataAddress + layout.table + INSTALLER_ROWS_OFFSET,
	};
	const prefix = source.subarray(0, text.fileOffset);
	const outView = viewOf(prefix);
	const runtimeOffset = (address: number, length: number) => {
		const segment = executable.segments.find(
			(candidate) =>
				candidate !== text &&
				candidate !== data &&
				address >= candidate.address &&
				address + length <= candidate.address + candidate.fileSize,
		);
		if (
			segment === undefined ||
			segment.fileOffset + address - segment.address + length > prefix.length
		)
			throw new Error(
				`the prepared template has a site at unmapped 0x${address.toString(16)}`,
			);
		return segment.fileOffset + address - segment.address;
	};
	for (const site of record.sites) {
		const value = values[site.symbol] + (site.kind === "branch" ? 0 : site.addend);
		const name = MACHO_APPLICATION_SYMBOLS[site.symbol];
		if (site.kind === "pointer") {
			const at = runtimeOffset(site.at, 8);
			const raw = outView.getBigUint64(at, true);
			if (isBind(raw))
				throw new Error(
					`the prepared template binds its site at 0x${site.at.toString(16)}`,
				);
			outView.setBigUint64(at, (raw & ~TARGET_MASK) | BigInt(value - base), true);
			markDirty(at, 8);
			continue;
		}
		const at = runtimeOffset(site.at, 4);
		const word = outView.getUint32(at, true);
		let encoded: number | undefined;
		if (site.kind === "branch") encoded = encodeBranch(word, site.at, value);
		else if (site.kind === "page") encoded = encodeAdrp(word, site.at, value);
		else if (site.shift === 0) encoded = encodeAddLow(word, value);
		else if (value % (1 << site.shift) === 0)
			encoded = ((word & ~(0xfff << 10)) | (((value % PAGE) >> site.shift) << 10)) >>> 0;
		if (encoded === undefined)
			throw new StandaloneRejection(
				`the runtime's reference to ${name} at 0x${site.at.toString(16)} does not reach it at 0x${value.toString(16)}`,
			);
		outView.setUint32(at, encoded, true);
		markDirty(at, 4);
	}

	// Exports: the stub's placeholders move, the application's externals join.
	const moved = new Map<string, number>(
		(Object.entries(MACHO_APPLICATION_SYMBOLS) as Array<[ApplicationSymbol, string]>).map(
			([role, name]) => [name, values[role]],
		),
	);
	const symbolsOf = (object: ApplicationObject) =>
		object.object.symbols.filter(
			(symbol) =>
				(symbol.type & SymbolType.stab) === 0 &&
				(symbol.type & SymbolType.typeMask) === SymbolType.section,
		);
	const externals = application.objects.flatMap((object) =>
		symbolsOf(object)
			.filter(
				(symbol) =>
					(symbol.type & SymbolType.external) !== 0 && symbol.name !== ENTRY_SYMBOL,
			)
			.map((symbol) => ({ object, symbol, address: addressOf(object, symbol) })),
	);
	const exportsTrie = buildExportTrie([
		...readExportTrie(
			source.subarray(
				executable.exportsTrie.offset,
				executable.exportsTrie.offset + executable.exportsTrie.size,
			),
		).map((entry) => {
			const address = moved.get(entry.name);
			return address === undefined
				? entry
				: { name: entry.name, terminal: regularExport(address - base) };
		}),
		...externals.map(({ symbol, address }) => ({
			name: symbol.name,
			terminal: regularExport(address - base),
		})),
	]);

	const functionStarts = writeFunctionStarts(
		[
			...readFunctionStarts(
				source.subarray(
					executable.functionStarts.offset,
					executable.functionStarts.offset + executable.functionStarts.size,
				),
				base,
			).filter((address) => address < text.address),
			...new Set(
				application.objects
					.flatMap((object) => {
						const code = object.sections.get("code");
						return code === undefined
							? []
							: symbolsOf(object)
									.filter((symbol) => symbol.section === code.ordinal)
									.map((symbol) => addressOf(object, symbol));
					})
					.sort((left, right) => left - right),
			),
		],
		base,
	);
	const dataInCode = source.subarray(
		executable.dataInCode.offset,
		executable.dataInCode.offset + executable.dataInCode.size,
	);

	// Symbols: locals, then definitions sorted by name, then imports, as `ld` orders them.
	const strings: Array<Uint8Array> = [
		source.subarray(
			executable.symtab.strings,
			executable.symtab.strings + executable.symtab.stringSize,
		),
	];
	let stringSize = executable.symtab.stringSize;
	const addString = (name: string) => {
		const bytes = encodeName(`${name}\0`);
		strings.push(bytes);
		stringSize += bytes.length;
		return stringSize - bytes.length;
	};
	const sectionOf = (object: ApplicationObject, symbol: MachSymbol) =>
		object.roles.get(symbol.section) === "code"
			? facts.code.ordinal
			: facts.table.ordinal;
	const locals: Array<Nlist> = application.objects.flatMap((object) =>
		symbolsOf(object)
			.filter((symbol) => (symbol.type & SymbolType.external) === 0)
			.map((symbol) => ({
				name: addString(symbol.name),
				type: SymbolType.section,
				section: sectionOf(object, symbol),
				desc: 0,
				value: addressOf(object, symbol),
			})),
	);
	const definitions = [
		...templateSymbols.map(({ entry, name }, index) => {
			const address = moved.get(name);
			return {
				old: dysymtab.externals + index,
				name: encodeName(name),
				entry: address === undefined ? entry : { ...entry, value: address },
			};
		}),
		...externals.map(({ object, symbol, address }) => ({
			old: -1,
			name: encodeName(symbol.name),
			entry: {
				name: addString(symbol.name),
				type: SymbolType.section | SymbolType.external,
				section: sectionOf(object, symbol),
				desc: 0,
				value: address,
			},
		})),
	].sort((left, right) => Buffer.compare(left.name, right.name));
	const localCount = dysymtab.localCount + locals.length;
	const undefinedStart = localCount + definitions.length;
	const newIndex = new Map<number, number>(
		definitions.flatMap(({ old }, index) => (old < 0 ? [] : [[old, localCount + index]])),
	);
	const symbolCount = undefinedStart + dysymtab.undefinedCount;
	const symtab = new Uint8Array(16 * symbolCount);
	symtab.set(
		source.subarray(
			executable.symtab.symbols,
			executable.symtab.symbols + 16 * dysymtab.localCount,
		),
	);
	const symtabView = viewOf(symtab);
	locals.forEach((entry, index) =>
		writeNlist(symtabView, 16 * (dysymtab.localCount + index), entry),
	);
	definitions.forEach(({ entry }, index) =>
		writeNlist(symtabView, 16 * (localCount + index), entry),
	);
	symtab.set(
		source.subarray(
			executable.symtab.symbols + 16 * dysymtab.undefineds,
			executable.symtab.symbols + 16 * executable.symtab.count,
		),
		16 * undefinedStart,
	);
	const indirect = new Uint8Array(4 * dysymtab.indirectCount);
	const indirectView = viewOf(indirect);
	const INDIRECT_FLAGS = 0xc0000000;
	for (let index = 0; index < dysymtab.indirectCount; index++) {
		const old = sourceView.getUint32(dysymtab.indirect + 4 * index, true);
		const remapped =
			(old & INDIRECT_FLAGS) !== 0
				? old
				: old < dysymtab.localCount
					? old
					: old < dysymtab.undefineds
						? newIndex.get(old)!
						: undefinedStart + old - dysymtab.undefineds;
		indirectView.setUint32(4 * index, remapped, true);
	}
	const stringTable = new Uint8Array(alignTo(stringSize, 8));
	let stringAt = 0;
	for (const piece of strings) {
		stringTable.set(piece, stringAt);
		stringAt += piece.length;
	}

	// `__LINKEDIT`, in the order `ld` writes it, with the signature last.
	let cursor = linkeditFileOffset;
	const place = (bytes: Uint8Array, align: number) => {
		cursor = alignTo(cursor, align);
		const at = cursor;
		cursor += bytes.length;
		return { at, bytes };
	};
	const pieces = {
		chainedFixups: place(chainedFixups, 8),
		exportsTrie: place(exportsTrie, 8),
		functionStarts: place(functionStarts, 8),
		dataInCode: place(dataInCode, 8),
		symtab: place(symtab, 8),
		indirect: place(indirect, 4),
		strings: place(stringTable, 8),
	};
	const signatureAt = alignTo(cursor, 16);
	const signatureSize = adHocSignatureSize(signatureAt, identifier, traits);
	const fileSize = signatureAt + signatureSize;
	const tail = new Uint8Array(fileSize - prefix.length);
	tail.set(layout.code);
	tail.set(root, rootAddress - text.address);
	tail.set(segmentData, dataFileOffset - prefix.length);
	for (const piece of Object.values(pieces))
		tail.set(piece.bytes, piece.at - prefix.length);

	const u32 = (at: number, value: number) => {
		outView.setUint32(at, value, true);
		markDirty(at, 4);
	};
	const u64 = (at: number, value: number) => {
		outView.setBigUint64(at, BigInt(value), true);
		markDirty(at, 8);
	};
	const segment = (
		command: number,
		address: number,
		size: number,
		fileOffset: number,
		fileSize: number,
	) => {
		u64(command + 24, address);
		u64(command + 32, size);
		u64(command + 40, fileOffset);
		u64(command + 48, fileSize);
	};
	const section = (header: number, address: number, size: number, offset: number) => {
		u64(header + 32, address);
		u64(header + 40, size);
		u32(header + 48, offset);
	};
	segment(text.command, text.address, textSize, text.fileOffset, textSize);
	section(facts.code.header, codeAddress, layout.code.length, text.fileOffset);
	section(
		facts.rodata.header,
		rootAddress,
		root.length,
		text.fileOffset + rootAddress - text.address,
	);
	segment(data.command, dataAddress, dataSize, dataFileOffset, dataSize);
	section(facts.table.header, dataAddress, layout.data.length, dataFileOffset);
	const linkeditSize = fileSize - linkeditFileOffset;
	segment(
		linkedit.command,
		dataAddress + dataSize,
		alignTo(linkeditSize, SEGMENT_ALIGN),
		linkeditFileOffset,
		linkeditSize,
	);
	const table = (command: number, piece: { at: number; bytes: Uint8Array }) => {
		u32(command + 8, piece.at);
		u32(command + 12, piece.bytes.length);
	};
	table(executable.chainedFixups.command, pieces.chainedFixups);
	table(executable.exportsTrie.command, pieces.exportsTrie);
	table(executable.functionStarts.command, pieces.functionStarts);
	table(executable.dataInCode.command, pieces.dataInCode);
	u32(executable.symtab.command + 8, pieces.symtab.at);
	u32(executable.symtab.command + 12, symbolCount);
	u32(executable.symtab.command + 16, pieces.strings.at);
	u32(executable.symtab.command + 20, stringTable.length);
	u32(dysymtab.command + 12, localCount);
	u32(dysymtab.command + 16, localCount);
	u32(dysymtab.command + 20, definitions.length);
	u32(dysymtab.command + 24, undefinedStart);
	u32(dysymtab.command + 56, pieces.indirect.at);
	u32(executable.codeSignature.command + 8, signatureAt);
	u32(executable.codeSignature.command + 12, signatureSize);

	// A new identity for new contents, in the form `ld` gives it: MD5-based, version
	// 3. It digests the page hashes the signature needs anyway, taken with the UUID
	// zeroed, so only the pages holding it are hashed twice.
	prefix.fill(0, executable.uuid, executable.uuid + 16);
	markDirty(executable.uuid, 16);
	const runtimePages = prefix.length / hashedPage;
	const code = tail.subarray(0, signatureAt - prefix.length);
	const hashRuntimePage = (page: number) =>
		pageHash(prefix.subarray(page * hashedPage, (page + 1) * hashedPage));
	// Preparation verifies these slots, and the image digest binds them
	// together with the runtime bytes. Only pages in place with no writes reuse one.
	const pages = Math.ceil(signatureAt / hashedPage);
	const hashes = new Uint8Array(pages * PAGE_HASH_SIZE);
	hashes.set(signature.subarray(directory.slots, slotOf(directory, runtimePages)));
	for (const page of dirtyPages) hashes.set(hashRuntimePage(page), page * PAGE_HASH_SIZE);
	for (let page = runtimePages; page < pages; page++) {
		const at = (page - runtimePages) * hashedPage;
		hashes.set(pageHash(code.subarray(at, at + hashedPage)), page * PAGE_HASH_SIZE);
	}
	const uuid = createHash("md5").update(hashes).digest();
	uuid[6] = (uuid[6]! & 0x0f) | 0x30;
	uuid[8] = (uuid[8]! & 0x3f) | 0x80;
	prefix.set(uuid, executable.uuid);
	for (
		let page = Math.floor(executable.uuid / hashedPage);
		page <= Math.floor((executable.uuid + 15) / hashedPage);
		page++
	)
		hashes.set(hashRuntimePage(page), page * PAGE_HASH_SIZE);
	tail.set(signatureWithPageHashes(signatureAt, identifier, traits, hashes), code.length);
	return { prefix, tail, rebases: rebases.length };
}
