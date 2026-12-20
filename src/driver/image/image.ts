import { createHash } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants,
	copyFileSync,
	fstatSync,
	openSync,
	writeSync,
} from "node:fs";
import {
	DEFINITION_SECTION,
	DEFINITION_SEGMENT,
	definitionSymbol,
	SITE_SECTION,
	SITE_SEGMENT,
	SITE_SYMBOL,
} from "../../compiler/abi.ts";
import {
	readMachO,
	relocationsOf,
	RelocationType,
	writeObject,
} from "../../compiler/macho.ts";
import { fileIdentity, identityOf } from "../../store/store.ts";
import type { FileIdentity } from "../../store/store.ts";
import { launch } from "../tools.ts";
import type { Trace } from "../trace.ts";
import * as a from "./arm64.ts";
import {
	PAGE_HASH_SIZE,
	pageHash,
	pagesMatch,
	readCodeDirectory,
	slotOf,
} from "./codesign.ts";
import type { CodeDirectory } from "./codesign.ts";
import {
	chainedPointerFormat,
	fileOffsetOf,
	fileSource,
	findExport,
	findSection,
	memorySource,
	nextGreater,
	paddedUleb,
	readMetadata,
	readSymbols,
	rebaseTarget,
	withRebaseTarget,
} from "./macho.ts";
import type {
	DefinedSymbol,
	ImageMetadata,
	ImageSection,
	PointerFormat,
	Source,
} from "./macho.ts";

/**
 * A resident model of the executable a watch session last published, and the patch
 * that turns it into the next generation without `ld`: each changed family is
 * placed in its slot, grows into free space that follows it, or moves into free
 * space elsewhere; references into and out of moved code are repaired, data rows
 * and site data rewritten, the symbol table and export trie updated, and only the
 * touched pages rehashed into the signature `ld` wrote. The next file is an APFS
 * clone of the previous one with the dirty pages written over it, which the caller
 * publishes with an atomic rename.
 *
 * A patched image places code differently from a clean link of the same sources: a
 * family that grew sits in free space, and vacated bytes are zero, which traps if
 * executed. Call targets, frames and behavior are the same, since every reference to
 * a moved family is rewritten. `LC_FUNCTION_STARTS` keeps the starts `ld` wrote: it
 * is a delta-encoded list a move cannot rewrite in place, and only debuggers read it.
 *
 * A family's slot ends where the next symbol starts. Development links order a
 * marker after the last family, since what follows it, such as the runtime pack's
 * unnamed constant tables, belongs to no symbol a slot could end at; an image without
 * the markers is not patched.
 *
 * The model is exact under the code generator's invariants: a BL is only emitted for
 * a call to a symbol, an ADRP and ADD pair only addresses a definition row or the
 * family's own site data, and a family's symbol is referenced only from families of
 * its own module and of modules importing it, from its definition row and, for the
 * entry body, from the runtime pack. Whatever the model cannot confirm against the
 * bytes on disk makes `prepare` decline with a reason, and the caller links instead.
 */

/** Development links place this zero-filled text first, as the free space growth moves into. */
export const RESERVE_SYMBOL = "_mal_watch_reserve";
/** Development links place this right after the last family, to bound its slot. */
export const END_SYMBOL = "_mal_watch_end";
const ALIGN = 16;
const roundUp = (value: number, to: number) => Math.ceil(value / to) * to;

/** A family whose object differs from the one the published image holds. */
export interface FamilyChange {
	readonly symbol: string;
	readonly previous: Uint8Array;
	readonly next: Uint8Array;
}

export interface PatchRequest {
	readonly changes: ReadonlyArray<FamilyChange>;
	/** Every family whose code may call `symbol`. */
	readonly callers: (symbol: string) => Iterable<string>;
}

export interface PatchStats {
	readonly families: number;
	/** Changed families dead stripping left out of the image, which no change references. */
	readonly stripped: number;
	readonly moved: ReadonlyArray<string>;
	readonly grownInPlace: number;
	readonly incomingFixups: number;
	readonly outgoingFixups: number;
	readonly callersScanned: number;
	readonly pages: number;
	readonly freeBytes: number;
}

export class PatchDeclined extends Error {}

function decline(reason: string): never {
	throw new PatchDeclined(reason);
}

interface Extent {
	start: number;
	capacity: number;
}

/** Free text: disjoint, zero-filled ranges, by start and by end so neighbors merge. */
class FreeSpace {
	readonly #byStart: Map<number, number>;
	readonly #byEnd: Map<number, number>;

	constructor(entries: Iterable<readonly [number, number]> = []) {
		this.#byStart = new Map(entries);
		this.#byEnd = new Map(
			[...this.#byStart].map(([start, length]) => [start + length, start]),
		);
	}

	clone(): FreeSpace {
		return new FreeSpace(this.#byStart);
	}

	get bytes(): number {
		let total = 0;
		for (const length of this.#byStart.values()) total += length;
		return total;
	}

	/** Takes `length` bytes at `start` from the range that begins there, when it holds that many. */
	extend(start: number, length: number): boolean {
		const free = this.#byStart.get(start);
		if (free === undefined || free < length) return false;
		this.#remove(start);
		if (free > length) this.#add(start + length, free - length);
		return true;
	}

	/** Takes `length` bytes at an aligned start from the first range that fits them. */
	allocate(length: number): number | undefined {
		for (const [start, free] of this.#byStart) {
			const aligned = roundUp(start, ALIGN);
			if (aligned + length > start + free) continue;
			this.#remove(start);
			if (aligned > start) this.#add(start, aligned - start);
			if (start + free > aligned + length)
				this.#add(aligned + length, start + free - aligned - length);
			return aligned;
		}
		return undefined;
	}

	release(start: number, length: number): void {
		let from = start;
		let to = start + length;
		const before = this.#byEnd.get(from);
		if (before !== undefined) {
			this.#remove(before);
			from = before;
		}
		const after = this.#byStart.get(to);
		if (after !== undefined) {
			this.#remove(to);
			to += after;
		}
		this.#add(from, to - from);
	}

	#add(start: number, length: number): void {
		this.#byStart.set(start, length);
		this.#byEnd.set(start + length, start);
	}

	#remove(start: number): void {
		this.#byEnd.delete(start + this.#byStart.get(start)!);
		this.#byStart.delete(start);
	}
}

interface FamilyObject {
	readonly text: Buffer;
	readonly relocations: ReadonlyArray<{
		readonly offset: number;
		readonly symbol: string;
		readonly type: number;
	}>;
	/** A closure family's definition row. */
	readonly definition: Uint8Array | undefined;
	readonly sites: Uint8Array | undefined;
}

/** The sections a family object may carry, or a reason it carries anything else. */
function parseFamily(bytes: Uint8Array, symbol: string): FamilyObject {
	const object = readMachO(bytes);
	let text: Pick<FamilyObject, "text" | "relocations"> | undefined;
	let definition: Uint8Array | undefined;
	let sites: Uint8Array | undefined;
	for (const section of object.sections) {
		const content = bytes.subarray(section.offset, section.offset + section.size);
		const relocations = relocationsOf(object, section);
		if (relocations.some((relocation) => relocation.symbol === undefined))
			decline(`${symbol} has a section-relative relocation`);
		if (section.segment === "__TEXT" && section.name === "__text") {
			text = {
				text: Buffer.from(content.buffer, content.byteOffset, content.byteLength),
				relocations: relocations.map((relocation) => ({
					offset: relocation.address,
					symbol: relocation.symbol!,
					type: relocation.type,
				})),
			};
		} else if (
			section.segment === DEFINITION_SEGMENT &&
			section.name === DEFINITION_SECTION
		) {
			const [pointer] = relocations;
			if (
				relocations.length !== 1 ||
				pointer!.address !== 0 ||
				pointer!.symbol !== symbol ||
				pointer!.type !== RelocationType.unsigned
			)
				decline(`${symbol} has an unexpected definition row`);
			definition = content;
		} else if (section.segment === SITE_SEGMENT && section.name === SITE_SECTION) {
			if (relocations.length > 0) decline(`${symbol} relocates its site data`);
			sites = content;
		} else decline(`${symbol} has a ${section.segment},${section.name} section`);
	}
	if (text === undefined) decline(`${symbol} has no text`);
	return { ...text, definition, sites };
}

/**
 * Pages of the previous image, read on first use, and the ones a patch changed.
 * Pages end at the code limit, so the signature that follows is never part of one.
 */
class Pages {
	readonly #source: Source;
	readonly #directory: CodeDirectory;
	readonly #cache = new Map<number, Buffer>();
	readonly dirty = new Set<number>();

	constructor(source: Source, directory: CodeDirectory) {
		this.#source = source;
		this.#directory = directory;
	}

	page(index: number): Buffer {
		let page = this.#cache.get(index);
		if (page === undefined) {
			const start = index * this.#directory.pageSize;
			page = Buffer.from(
				this.#source(
					start,
					Math.min(this.#directory.pageSize, this.#directory.codeLimit - start),
				),
			);
			this.#cache.set(index, page);
		}
		return page;
	}

	#span(
		offset: number,
		length: number,
		visit: (page: Buffer, at: number, done: number, count: number, index: number) => void,
	): void {
		if (offset < 0 || offset + length > this.#directory.codeLimit)
			decline(`bytes ${offset}+${length} lie outside the signed code`);
		const size = this.#directory.pageSize;
		for (let done = 0; done < length;) {
			const index = Math.floor((offset + done) / size);
			const at = (offset + done) % size;
			const count = Math.min(length - done, size - at);
			visit(this.page(index), at, done, count, index);
			done += count;
		}
	}

	read(offset: number, length: number): Buffer {
		const out = Buffer.allocUnsafe(length);
		this.#span(offset, length, (page, at, done, count) =>
			page.copy(out, done, at, at + count),
		);
		return out;
	}

	write(offset: number, bytes: Uint8Array): void {
		this.#span(offset, bytes.length, (page, at, done, count, index) => {
			page.set(bytes.subarray(done, done + count), at);
			this.dirty.add(index);
		});
	}
}

/** What `prepare` computed: the dirty pages and signature of the next generation, and the model after it. */
export interface PreparedPatch {
	readonly stats: PatchStats;
	readonly pages: ReadonlyMap<number, Buffer>;
	readonly signature: Buffer;
	/** Indices of the rehashed pages, ascending. */
	readonly slots: ReadonlyArray<number>;
	readonly digest: string;
	readonly next: {
		readonly extents: Map<string, Extent>;
		readonly free: FreeSpace;
		readonly addresses: ReadonlyMap<string, number>;
		readonly trie: Buffer | undefined;
		readonly uuid: Buffer;
	};
}

/** The digest a product is recorded under: SHA-256 of its signature region. */
export function signatureDigest(region: Uint8Array): string {
	return createHash("sha256").update(region).digest("hex");
}

function signatureOf(
	source: Source,
	size: number,
): { region: Buffer; directory: CodeDirectory } {
	const metadata = readMetadata(source, size);
	if (typeof metadata === "string") decline(metadata);
	const region = source(metadata.signature.offset, metadata.signature.size);
	const directory = readCodeDirectory(region, metadata.signature.offset);
	if (typeof directory === "string") decline(directory);
	return { region, directory };
}

/**
 * The digest of an executable `ld` or a patch just wrote, from its signature alone.
 * Its page hashes bind every byte before the signature, so the signature names the
 * whole file; `verifiedDigest` checks those hashes against the pages.
 */
export function productDigest(file: string): string {
	const fd = openSync(file, "r");
	try {
		return signatureDigest(signatureOf(fileSource(fd), fstatSync(fd).size).region);
	} catch (error) {
		if (error instanceof PatchDeclined) throw new Error(`${file}: ${error.message}`);
		throw error;
	} finally {
		closeSync(fd);
	}
}

/**
 * Hashes every page of `bytes` against its signature, as the kernel does when pages
 * fault in, and returns the product digest; undefined when the bytes are not an
 * intact executable in `ld`'s signed shape.
 */
export function verifiedDigest(bytes: Uint8Array): string | undefined {
	try {
		const { region, directory } = signatureOf(memorySource(bytes), bytes.length);
		return pagesMatch(bytes, directory) ? signatureDigest(region) : undefined;
	} catch (error) {
		if (error instanceof PatchDeclined || error instanceof RangeError) return undefined;
		throw error;
	}
}

/**
 * A zero-filled text object that a development link orders around the program's
 * families, `RESERVE_SYMBOL` before them or `END_SYMBOL` after them. `-u` keeps it
 * through dead stripping.
 */
export function markerObject(
	symbol: typeof RESERVE_SYMBOL | typeof END_SYMBOL,
	bytes: number,
	minimumOs: string,
	sdk: string,
): Uint8Array {
	return writeObject({
		text: {
			segment: "__TEXT",
			name: "__text",
			bytes: new Uint8Array(Math.max(bytes, ALIGN)),
			relocations: [],
		},
		symbols: [{ name: symbol, section: "text", offset: 0 }],
		minimumOs,
		sdk,
	}).bytes;
}

export class PublishedImage {
	readonly path: string;
	#identity: FileIdentity;
	#digest: string;
	readonly #metadata: ImageMetadata;
	readonly #directory: CodeDirectory;
	#signature: Buffer;
	readonly #symbols: Map<string, DefinedSymbol>;
	readonly #textStarts: Float64Array;
	readonly #text: ImageSection;
	/** From the reserve to the end marker: the families and the free space between them. */
	readonly #program: { readonly start: number; readonly end: number };
	readonly #sites: ImageSection | undefined;
	readonly #pointerFormat: PointerFormat | undefined;
	#trie: Buffer | undefined;
	#uuid: Buffer;
	#extents = new Map<string, Extent>();
	#free: FreeSpace;
	/** Generations this model published since `ld` linked the image it opened. */
	generations = 0;
	/** Text the program needs besides the reserve, as `ld` laid it out. */
	readonly unreservedTextBytes: number;

	private constructor(path: string, source: Source, identity: FileIdentity) {
		this.path = path;
		this.#identity = identity;
		const metadata = readMetadata(source, identity.size);
		if (typeof metadata === "string") decline(metadata);
		this.#metadata = metadata;
		const { region, directory } = signatureOf(source, identity.size);
		this.#signature = Buffer.from(region);
		this.#directory = directory;
		this.#digest = signatureDigest(region);
		const symbols = readSymbols(source, metadata);
		this.#symbols = symbols.defined;
		this.#textStarts = symbols.textStarts;
		this.#text =
			findSection(metadata, "__TEXT", "__text") ?? decline("no __text section");
		this.#sites = findSection(metadata, SITE_SEGMENT, SITE_SECTION);
		const definitions = findSection(metadata, DEFINITION_SEGMENT, DEFINITION_SECTION);
		this.#pointerFormat =
			definitions && chainedPointerFormat(source, metadata, definitions.segmentIndex);
		this.#trie =
			metadata.exportsTrie &&
			Buffer.from(source(metadata.exportsTrie.offset, metadata.exportsTrie.size));
		this.#uuid = Buffer.from(source(metadata.uuidOffset, 16));
		// Then every BL within the section reaches every target in it, and no veneer
		// stands between a call and its callee.
		if (this.#text.size >= a.BRANCH_REACH)
			decline("the text section exceeds the branch reach");
		const reserve = this.#symbols.get(RESERVE_SYMBOL);
		const finish = this.#symbols.get(END_SYMBOL);
		if (
			reserve === undefined ||
			finish === undefined ||
			finish.address <= reserve.address
		)
			decline("the executable was not linked for patching");
		this.#program = { start: reserve.address, end: finish.address };
		// The reserve's first bytes stay its own, so its symbol never shares an address
		// with a family moved into it, and a later session finds the free part again.
		const start = reserve.address + ALIGN;
		const limit = nextGreater(this.#textStarts, reserve.address)!;
		this.#free = new FreeSpace(limit > start ? [[start, limit - start]] : []);
		this.unreservedTextBytes = this.#text.size - (limit - reserve.address);
	}

	/**
	 * Models the executable at `file`, which must be the product recorded under
	 * `digest`. Declines with a reason when it is not, or not in a shape a patch handles.
	 */
	static open(file: string, digest: string): PublishedImage {
		const fd = openSync(file, "r");
		try {
			const image = new PublishedImage(
				file,
				fileSource(fd),
				fileIdentity(fstatSync(fd, { bigint: true })),
			);
			if (image.#digest !== digest) decline("the executable is not the recorded product");
			return image;
		} finally {
			closeSync(fd);
		}
	}

	get identity(): FileIdentity {
		return this.#identity;
	}

	get digest(): string {
		return this.#digest;
	}

	get freeBytes(): number {
		return this.#free.bytes;
	}

	/**
	 * Computes the next generation in memory, reading what it needs from the
	 * published file. Throws `PatchDeclined` with the reason a patch cannot produce
	 * it; the model stays unchanged until `commit`.
	 */
	prepare(request: PatchRequest): PreparedPatch {
		const fd = openSync(this.path, "r");
		try {
			if (!sameIdentity(fileIdentity(fstatSync(fd, { bigint: true })), this.#identity))
				decline("the executable changed since it was published");
			return new PatchPlan(
				this,
				request,
				new Pages(fileSource(fd), this.#directory),
			).run();
		} finally {
			closeSync(fd);
		}
	}

	/**
	 * Writes the next generation to `staged`: a clone of the published file with the
	 * prepared pages and their hashes written over it.
	 */
	write(trace: Trace, prepared: PreparedPatch, staged: string): void {
		clone(trace, this.path, staged);
		// Unchanged before and after the clone, so the clone holds the modeled generation.
		const source = identityOf(this.path);
		if (source === undefined || !sameIdentity(source, this.#identity))
			decline("the executable changed while it was patched");
		const fd = openSync(staged, "r+");
		try {
			for (const [index, page] of prepared.pages) {
				writeAll(fd, page, index * this.#directory.pageSize);
				trace.count("patchBytesWritten", page.length);
			}
			const base = this.#metadata.signature.offset;
			const { slots } = prepared;
			for (let i = 0; i < slots.length;) {
				let j = i + 1;
				while (j < slots.length && slots[j] === slots[j - 1]! + 1) j++;
				const from = slotOf(this.#directory, slots[i]!);
				const length = PAGE_HASH_SIZE * (j - i);
				writeAll(fd, prepared.signature.subarray(from, from + length), base + from);
				trace.count("patchBytesWritten", length);
				i = j;
			}
		} finally {
			closeSync(fd);
		}
		accessSync(staged, constants.X_OK);
	}

	/** Adopts a generation once the rename published it with `identity`. */
	commit(prepared: PreparedPatch, identity: FileIdentity): void {
		this.#identity = identity;
		this.#digest = prepared.digest;
		this.#signature = prepared.signature;
		this.#extents = prepared.next.extents;
		this.#free = prepared.next.free;
		for (const [symbol, address] of prepared.next.addresses)
			this.#symbols.get(symbol)!.address = address;
		this.#trie = prepared.next.trie;
		this.#uuid = prepared.next.uuid;
		this.generations++;
	}

	/** Read-only state a plan works from. */
	get state() {
		return {
			metadata: this.#metadata,
			directory: this.#directory,
			signature: this.#signature,
			symbols: this.#symbols,
			textStarts: this.#textStarts,
			text: this.#text,
			program: this.#program,
			sites: this.#sites,
			pointerFormat: this.#pointerFormat,
			trie: this.#trie,
			uuid: this.#uuid,
			extents: this.#extents,
			free: this.#free,
		};
	}
}

type ImageState = PublishedImage["state"];

/** One patch, computed on copies of the model's placement state. */
class PatchPlan {
	readonly #image: ImageState;
	readonly #request: PatchRequest;
	readonly #pages: Pages;
	readonly #extents: Map<string, Extent>;
	readonly #free: FreeSpace;
	/** Where every changed family starts in the next generation. */
	readonly #addresses = new Map<string, number>();
	/** The export trie once a move rewrote an entry. */
	#trie: Buffer | undefined;

	constructor(image: PublishedImage, request: PatchRequest, pages: Pages) {
		this.#image = image.state;
		this.#request = request;
		this.#pages = pages;
		this.#extents = new Map(
			[...this.#image.extents].map(([symbol, extent]) => [symbol, { ...extent }]),
		);
		this.#free = this.#image.free.clone();
	}

	#offset(address: number, length: number): number {
		return (
			fileOffsetOf(this.#image.metadata, address, length) ??
			decline(`address 0x${address.toString(16)} is not in the file`)
		);
	}

	/** A family's slot, from the model or, the first time, from where `ld` placed it. */
	#extent(symbol: string): Extent | undefined {
		const known = this.#extents.get(symbol);
		if (known) return known;
		const address = this.#image.symbols.get(symbol)?.address;
		if (address === undefined) return undefined;
		const { program } = this.#image;
		if (address <= program.start || address >= program.end)
			decline(`${symbol} lies outside the program's text`);
		// A move only lands in free space, which begins at or after a start that existed
		// when the model was built, so the next such start, at most the end marker,
		// bounds every unmoved slot.
		const limit = nextGreater(this.#image.textStarts, address)!;
		const extent = { start: address, capacity: limit - address };
		this.#extents.set(symbol, extent);
		return extent;
	}

	#addressOf(symbol: string): number | undefined {
		return this.#addresses.get(symbol) ?? this.#image.symbols.get(symbol)?.address;
	}

	run(): PreparedPatch {
		const { changes } = this.#request;
		const placed: Array<{
			readonly symbol: string;
			readonly previous: FamilyObject;
			readonly next: FamilyObject;
			readonly from: Extent;
			readonly to: Extent;
		}> = [];
		const moved: Array<string> = [];
		let stripped = 0;
		let grownInPlace = 0;
		for (const change of changes) {
			const next = parseFamily(change.next, change.symbol);
			const slot = this.#extent(change.symbol);
			if (slot === undefined) {
				// Dead stripped from the image, it stays dead unless a change references it.
				stripped++;
				continue;
			}
			const previous = parseFamily(change.previous, change.symbol);
			if (previous.text.length > slot.capacity)
				decline(`${change.symbol} does not fit the slot the image gives it`);
			const from = { ...slot };
			const size = next.text.length;
			if (size > slot.capacity) {
				const grow = roundUp(size - slot.capacity, 4);
				if (this.#free.extend(slot.start + slot.capacity, grow)) {
					slot.capacity += grow;
					grownInPlace++;
				} else {
					if (!change.symbol.startsWith("_mal$"))
						decline(
							`${change.symbol} outgrew its slot and is called from outside the program`,
						);
					slot.capacity = roundUp(size, 4);
					slot.start =
						this.#free.allocate(slot.capacity) ?? decline("free space exhausted");
					moved.push(change.symbol);
				}
			}
			this.#addresses.set(change.symbol, slot.start);
			placed.push({ symbol: change.symbol, previous, next, from, to: slot });
		}

		let outgoing = 0;
		for (const family of placed) outgoing += this.#place(family);
		const changed = new Set(changes.map((change) => change.symbol));
		let incoming = 0;
		let callersScanned = 0;
		for (const symbol of moved) {
			const from = placed.find((family) => family.symbol === symbol)!.from.start;
			for (const caller of this.#request.callers(symbol)) {
				if (changed.has(caller)) continue;
				const slot = this.#extent(caller);
				if (slot === undefined) continue;
				callersScanned++;
				incoming += this.#redirect(caller, slot, symbol, from);
			}
			this.#relocateSymbol(symbol);
		}
		const uuid = this.#nextUuid();
		this.#pages.write(this.#image.metadata.uuidOffset, uuid);

		const signature = Buffer.from(this.#image.signature);
		const slots = [...this.#pages.dirty].sort((left, right) => left - right);
		const pages = new Map<number, Buffer>();
		for (const index of slots) {
			const page = this.#pages.page(index);
			pageHash(page).copy(signature, slotOf(this.#image.directory, index));
			pages.set(index, page);
		}
		return {
			stats: {
				families: placed.length,
				stripped,
				moved,
				grownInPlace,
				incomingFixups: incoming,
				outgoingFixups: outgoing,
				callersScanned,
				pages: slots.length,
				freeBytes: this.#free.bytes,
			},
			pages,
			signature,
			slots,
			digest: signatureDigest(signature),
			next: {
				extents: this.#extents,
				free: this.#free,
				addresses: this.#addresses,
				trie: this.#trie ?? this.#image.trie,
				uuid,
			},
		};
	}

	/**
	 * Writes a changed family's code at its next slot, resolving every relocation of
	 * its object, then its site data and definition row. Returns the references it
	 * resolved.
	 */
	#place(family: {
		symbol: string;
		previous: FamilyObject;
		next: FamilyObject;
		from: Extent;
		to: Extent;
	}): number {
		const { symbol, previous, next, from, to } = family;
		const pages = this.#pages;
		// The bytes on disk must be the previous object as `ld` or an earlier patch placed it.
		const before = pages.read(
			this.#offset(from.start, previous.text.length),
			previous.text.length,
		);
		if (!sameCode(before, previous)) decline(`${symbol} on disk differs from its record`);
		const sites = this.#sitesOf(symbol, previous, from.start, before);
		const code = Buffer.from(next.text);
		for (const relocation of next.relocations) {
			const site = to.start + relocation.offset;
			const word = code.readUInt32LE(relocation.offset);
			const target =
				relocation.symbol === SITE_SYMBOL
					? (sites ?? decline(`${symbol} addresses site data the image lacks`))
					: (this.#addressOf(relocation.symbol) ??
						decline(`${symbol} references ${relocation.symbol}, which the image lacks`));
			let encoded: number | undefined;
			if (relocation.type === RelocationType.branch26) encoded = a.encodeBl(site, target);
			else if (relocation.type === RelocationType.page21 && a.isAdrp(word))
				encoded = a.encodeAdrp(word, site, target);
			else if (relocation.type === RelocationType.pageoff12 && a.isAddImm(word))
				encoded = a.encodeAddLow(word, target);
			else decline(`${symbol} has a relocation a patch cannot apply`);
			code.writeUInt32LE(
				encoded ?? decline(`${symbol} cannot reach ${relocation.symbol}`),
				relocation.offset,
			);
		}
		const at = this.#offset(to.start, to.capacity);
		pages.write(at, code);
		if (to.capacity > code.length)
			pages.write(at + code.length, new Uint8Array(to.capacity - code.length));
		if (to.start !== from.start) {
			pages.write(this.#offset(from.start, from.capacity), new Uint8Array(from.capacity));
			this.#free.release(from.start, from.capacity);
		}
		if (next.sites !== undefined) {
			if (sites === undefined || previous.sites?.length !== next.sites.length)
				decline(`${symbol} changed the size of its site data`);
			pages.write(this.#offset(sites, next.sites.length), next.sites);
		}
		this.#rewriteDefinition(symbol, previous, next, from.start, to.start);
		return next.relocations.length;
	}

	/**
	 * Where a family's site data lies: the target of the ADRP and ADD pair its previous
	 * object relocated against `SITE_SYMBOL`, decoded from the placed code.
	 */
	#sitesOf(
		symbol: string,
		previous: FamilyObject,
		start: number,
		placed: Buffer,
	): number | undefined {
		if (previous.sites === undefined) return undefined;
		const pair = (type: number) =>
			previous.relocations.find(
				(relocation) => relocation.symbol === SITE_SYMBOL && relocation.type === type,
			);
		const page = pair(RelocationType.page21);
		const low = pair(RelocationType.pageoff12);
		if (page === undefined || low === undefined) return undefined;
		const adrp = placed.readUInt32LE(page.offset);
		const add = placed.readUInt32LE(low.offset);
		if (!a.isAdrp(adrp) || !a.isAddImm(add))
			decline(`${symbol} does not address its site data`);
		const address = a.addTarget(add, a.adrpTarget(adrp, start + page.offset));
		const section = this.#image.sites;
		if (
			section === undefined ||
			address < section.address ||
			address + previous.sites.length > section.address + section.size
		)
			decline(`${symbol} site data lies outside ${SITE_SEGMENT},${SITE_SECTION}`);
		return address;
	}

	/**
	 * Rewrites a closure's definition row in place: its entry when it moved, and its
	 * `length`, parameters and name. Rows hold the name, so they differ in size, and
	 * the pack walks the section row by row; a row that changes size needs a link.
	 */
	#rewriteDefinition(
		symbol: string,
		previous: FamilyObject,
		next: FamilyObject,
		from: number,
		to: number,
	): void {
		const row = this.#image.symbols.get(definitionSymbol(symbol));
		if (row === undefined && next.definition === undefined) return;
		if (
			row === undefined ||
			previous.definition === undefined ||
			next.definition === undefined
		)
			decline(`${symbol} changed whether it is a closure`);
		const size = next.definition.length;
		if (previous.definition.length !== size)
			decline(`${symbol} changed the size of its definition row`);
		const format =
			this.#image.pointerFormat ??
			decline("definition rows use an unsupported pointer format");
		const at = this.#offset(row.address, size);
		const current = this.#pages.read(at, size);
		const raw = current.readBigUInt64LE(0);
		if (rebaseTarget(raw, format, this.#image.metadata.base) !== from)
			decline(`the definition row of ${symbol} does not point at it`);
		if (to !== from) {
			const pointer = Buffer.allocUnsafe(8);
			pointer.writeBigUInt64LE(
				withRebaseTarget(raw, format, this.#image.metadata.base, to),
			);
			this.#pages.write(at, pointer);
		}
		const tail = next.definition.subarray(8);
		if (!current.subarray(8).equals(tail)) this.#pages.write(at + 8, tail);
	}

	/** Repoints every call in `caller` that targets `from` at the moved `symbol`. */
	#redirect(caller: string, slot: Extent, symbol: string, from: number): number {
		const to = this.#addresses.get(symbol)!;
		const at = this.#offset(slot.start, slot.capacity);
		const code = this.#pages.read(at, slot.capacity);
		let count = 0;
		for (let word = 0; word + 4 <= code.length; word += 4) {
			const instruction = code.readUInt32LE(word);
			const site = slot.start + word;
			if (!a.isBl(instruction) || a.blTarget(instruction, site) !== from) continue;
			const encoded = a.encodeBl(site, to) ?? decline(`${caller} cannot reach ${symbol}`);
			const bytes = Buffer.allocUnsafe(4);
			bytes.writeUInt32LE(encoded);
			this.#pages.write(at + word, bytes);
			count++;
		}
		return count;
	}

	/** Points the symbol table and export trie at a moved family's new start. */
	#relocateSymbol(symbol: string): void {
		const { metadata, symbols } = this.#image;
		const address = this.#addresses.get(symbol)!;
		const value = Buffer.allocUnsafe(8);
		value.writeBigUInt64LE(BigInt(address));
		this.#pages.write(
			metadata.symtab.symbols + 16 * symbols.get(symbol)!.index + 8,
			value,
		);
		const trie = this.#trie ?? this.#image.trie;
		if (trie === undefined || metadata.exportsTrie === undefined) return;
		const exported = findExport(trie, symbol);
		if (exported === undefined) return;
		const encoded =
			paddedUleb(address - metadata.base, exported.length) ??
			decline(`the export trie cannot hold the new address of ${symbol}`);
		this.#trie ??= Buffer.from(trie);
		this.#trie.set(encoded, exported.at);
		this.#pages.write(metadata.exportsTrie.offset + exported.at, encoded);
	}

	/** A fresh UUID per generation, derived from the previous one and what changed. */
	#nextUuid(): Buffer {
		const hash = createHash("sha256").update(this.#image.uuid);
		for (const change of this.#request.changes) {
			hash.update(change.symbol).update("\0").update(change.next);
			hash.update(String(this.#addresses.get(change.symbol) ?? -1));
		}
		const uuid = Buffer.from(hash.digest().subarray(0, 16));
		// RFC 9562 version 8 (custom) with the standard variant.
		uuid[6] = (uuid[6]! & 0x0f) | 0x80;
		uuid[8] = (uuid[8]! & 0x3f) | 0x80;
		return uuid;
	}
}

/**
 * Whether placed code equals the object's text everywhere a relocation does not
 * apply: relocated words depend on placement, every other word is the record's.
 */
function sameCode(placed: Buffer, object: FamilyObject): boolean {
	const relocated = new Set(object.relocations.map((relocation) => relocation.offset));
	for (let at = 0; at + 4 <= object.text.length; at += 4) {
		if (!relocated.has(at) && placed.readUInt32LE(at) !== object.text.readUInt32LE(at))
			return false;
	}
	return true;
}

export function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.ctimeNs === right.ctimeNs
	);
}

function writeAll(fd: number, bytes: Uint8Array, position: number): void {
	for (let done = 0; done < bytes.length;)
		done += writeSync(fd, bytes, done, bytes.length - done, position + done);
}

/**
 * clonefile(2) through `cp -c`, since Node's copy flags cannot clone on macOS; a
 * file system without clones gets a byte copy.
 */
function clone(trace: Trace, source: string, destination: string): void {
	const result = launch(trace, "clone", "/bin/cp", ["-c", source, destination]);
	if (result.status === 0) return;
	trace.count("cloneFallbacks");
	copyFileSync(source, destination);
}
