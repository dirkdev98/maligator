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
	DefinitionField,
	definitionSymbol,
	SITE_SECTION,
	SITE_SEGMENT,
	SITE_SYMBOL,
} from "../../compiler/abi.ts";
import { isSubImm32 } from "../../compiler/arm64/assembler.ts";
import { isLayoutSymbol } from "../../compiler/layout-symbols.ts";
import {
	MACHO_PATH_SECTION,
	readMachO,
	relocationsOf,
	RelocationType,
} from "../../compiler/macho.ts";
import { isMachoPathReference, rowPointers } from "../../compiler/verify.ts";
import type { RowTargets } from "../../compiler/verify.ts";
import { fileIdentity, identityOf, sameIdentity } from "../../store/store.ts";
import type { FileIdentity, Store } from "../../store/store.ts";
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
import {
	END_SYMBOL,
	GROUP_PREFIX,
	isPinned,
	MARKER_BYTES,
	RESERVE_SYMBOL,
	SITE_ALIGN,
	SITE_RESERVE_BYTES,
	SITE_RESERVE_SECTION,
	SITE_RESERVE_SEGMENT,
} from "./placement.ts";
import {
	branchEntryOffset,
	DIRECT_BRANCH,
	BRANCH,
	computeIndex,
	loadIndex,
	PAGE,
	persistIndex,
	StaleIndex,
} from "./relocations.ts";
import type {
	IndexSource,
	ProgramText,
	PublishedText,
	Reference,
	RelocationIndex,
	Site,
	SiteKind,
} from "./relocations.ts";
import { UnwindEntries } from "./unwind.ts";

export { END_SYMBOL, RESERVE_SYMBOL };

/**
 * A resident model of the executable a watch session last published, and the patch
 * that turns it into the next generation without `ld`: each changed family is
 * placed in its slot, grows into free space that follows it, repacks its group, or
 * moves into free space within branch reach of everything that refers to it. The
 * relocation index (`relocations.ts`) names every site that refers to a family that
 * moved, data rows and site data are rewritten, the symbol table and export trie
 * updated, and only the touched pages rehashed into the signature `ld` wrote. The
 * next file is an APFS clone of the previous one with the dirty pages written over
 * it, which the caller publishes with an atomic rename.
 *
 * Program text runs from the reserve to the end marker (see `placement.ts`). A
 * family occupies its code; every other byte there, except the markers' own, is
 * zero and free. Under grouped placement a group's free tail is its slack: growth
 * that fits it repacks the members after the edited family, which reproduces the
 * layout a clean link of the new sizes gets. Anything else that does not fit in
 * place moves the family into free space, which a clean link places differently;
 * vacated bytes are zero, which traps if executed. Call targets, frames and behavior
 * are the same either way, since every reference to a moved family is rewritten.
 * The unwind table follows a repack too (`unwind.ts`). `LC_FUNCTION_STARTS` keeps the
 * starts `ld` wrote: it is a delta-encoded list a move cannot rewrite in place, and
 * only debuggers read it.
 *
 * The model is exact under the code generator's invariants: a BL is only emitted for
 * a call to a symbol, an ADRP and ADD pair only addresses a definition row or the
 * family's own site data, and a family's symbol is referenced only from families,
 * from its definition row and, for the entry body, from the runtime pack. Whatever
 * the model cannot confirm against the bytes on disk makes `prepare` decline with a
 * reason, and the caller links instead.
 */

const ALIGN = 16;
/** `ld` places family code at 4-byte alignment, so a repacked group does too. */
const CODE_ALIGN = 4;
const SITE_HEADER = SITE_ALIGN;
const roundUp = (value: number, to: number) => Math.ceil(value / to) * to;

/** A family whose object differs from the one the published image holds. */
export interface FamilyChange {
	readonly symbol: string;
	readonly previous: Uint8Array;
	readonly next: Uint8Array;
}

interface PatchRequest {
	readonly changes: ReadonlyArray<FamilyChange>;
}

/**
 * `in-place`: no family changed address. `shifted`: growth or shrinkage repacked a
 * group, so members after the edited family moved within it. `moved`: a family left
 * its place for free space elsewhere.
 */
type PatchOutcome = "in-place" | "shifted" | "moved";

interface PatchStats {
	readonly outcome: PatchOutcome;
	readonly families: number;
	/** Changed families dead stripping left out of the image, which no change references. */
	readonly stripped: number;
	readonly moved: ReadonlyArray<string>;
	/** Unchanged families a repack placed at another address in their group. */
	readonly shifted: number;
	readonly grownInPlace: number;
	/** Sites in unmoved code repointed at a family that moved. */
	readonly incomingFixups: number;
	/** Sites resolved in code written at its new place: changed and moved families'. */
	readonly outgoingFixups: number;
	/** Definition rows rewritten, for a moved closure or a changed one's fields. */
	readonly rows: number;
	readonly pages: number;
	readonly freeBytes: number;
	/** Whether the index had to be decoded again because it disagreed with the image. */
	readonly indexRecomputed: boolean;
}

export class PatchDeclined extends Error {}

function decline(reason: string): never {
	throw new PatchDeclined(reason);
}

/**
 * Free image space: disjoint, non-adjacent, zero-filled ranges by ascending start,
 * so neighbors merge and a range query is a binary search.
 */
class FreeSpace {
	readonly #starts: Array<number>;
	readonly #ends: Array<number>;

	constructor(starts: Array<number> = [], ends: Array<number> = []) {
		this.#starts = starts;
		this.#ends = ends;
	}

	clone(): FreeSpace {
		return new FreeSpace([...this.#starts], [...this.#ends]);
	}

	get bytes(): number {
		let total = 0;
		for (let i = 0; i < this.#starts.length; i++)
			total += this.#ends[i]! - this.#starts[i]!;
		return total;
	}

	/** The index of the last range starting at or before `address`, or -1. */
	#floor(address: number): number {
		let low = 0;
		let high = this.#starts.length;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (this.#starts[middle]! <= address) low = middle + 1;
			else high = middle;
		}
		return low - 1;
	}

	isFree(start: number, length: number): boolean {
		const at = this.#floor(start);
		return at >= 0 && this.#ends[at]! >= start + length;
	}

	/** Takes `[start, start + length)`, which must be free. */
	take(start: number, length: number): void {
		if (length === 0) return;
		const at = this.#floor(start);
		if (at < 0 || this.#ends[at]! < start + length)
			throw new Error(`space at 0x${start.toString(16)} is not free`);
		const from = this.#starts[at]!;
		const to = this.#ends[at]!;
		const pieces: Array<[number, number]> = [];
		if (from < start) pieces.push([from, start]);
		if (start + length < to) pieces.push([start + length, to]);
		this.#starts.splice(at, 1, ...pieces.map((piece) => piece[0]));
		this.#ends.splice(at, 1, ...pieces.map((piece) => piece[1]));
	}

	/** Removes every free byte in `[from, to)`. */
	clear(from: number, to: number): void {
		let at = Math.max(0, this.#floor(from));
		while (at < this.#starts.length && this.#starts[at]! < to) {
			const start = Math.max(from, this.#starts[at]!);
			const end = Math.min(to, this.#ends[at]!);
			if (start < end) {
				this.take(start, end - start);
				at = Math.max(0, this.#floor(from));
				continue;
			}
			at++;
		}
	}

	release(start: number, length: number): void {
		if (length <= 0) return;
		let from = start;
		let to = start + length;
		let at = this.#floor(start);
		if (at >= 0 && this.#ends[at]! > start)
			throw new Error(`space at 0x${start.toString(16)} is already free`);
		const next = at + 1;
		if (next < this.#starts.length && this.#starts[next]! < to)
			throw new Error(`space at 0x${start.toString(16)} overlaps free space`);
		let remove = 0;
		if (next < this.#starts.length && this.#starts[next] === to) {
			to = this.#ends[next]!;
			remove++;
		}
		if (at >= 0 && this.#ends[at] === from) {
			from = this.#starts[at]!;
			remove++;
		} else at = next;
		this.#starts.splice(at, remove, from);
		this.#ends.splice(at, remove, to);
	}

	/**
	 * Takes `length` bytes at an aligned start within `[low, high]`, the one closest
	 * to `prefer`, or returns undefined when no free range holds them there.
	 */
	allocate(
		length: number,
		low: number,
		high: number,
		prefer: number,
		alignment = ALIGN,
	): number | undefined {
		let best: number | undefined;
		for (let i = 0; i < this.#starts.length; i++) {
			const first = Math.max(
				roundUp(this.#starts[i]!, alignment),
				roundUp(low, alignment),
			);
			const last = Math.min(this.#ends[i]! - length, high);
			if (first > last) continue;
			const near = Math.min(Math.max(roundUp(prefer, alignment), first), last);
			const candidate = near - (near % alignment);
			if (candidate < first) continue;
			if (best === undefined || Math.abs(candidate - prefer) < Math.abs(best - prefer))
				best = candidate;
		}
		if (best !== undefined) this.take(best, length);
		return best;
	}
}

/**
 * Each occupied slot begins with its payload size, so the allocator can be rebuilt
 * after a restart even when the relocation index is missing.
 */
function siteSpace(source: Source, section: ImageSection | undefined): FreeSpace {
	const free = new FreeSpace();
	if (section === undefined) return free;
	if (section.address % SITE_ALIGN !== 0 || section.size !== SITE_RESERVE_BYTES)
		decline("the site data reserve has an unexpected layout");
	const bytes = source(section.fileOffset, section.size);
	let cursor = 0;
	for (let at = 0; at < bytes.length;) {
		const size = bytes.readUInt32LE(at);
		if (size === 0) {
			at += SITE_ALIGN;
			continue;
		}
		if (size % SITE_ALIGN !== 0 || at + SITE_HEADER + size > bytes.length)
			decline("the site data reserve has an invalid slot size");
		free.release(section.address + cursor, at - cursor);
		at += SITE_HEADER + size;
		cursor = at;
	}
	free.release(section.address + cursor, bytes.length - cursor);
	return free;
}

interface FamilyObject {
	readonly text: Buffer;
	readonly relocations: ReadonlyArray<{
		readonly addend?: number;
		readonly offset: number;
		readonly symbol: string;
		readonly type: number;
	}>;
	/** A closure family's definition row. */
	readonly definition: Uint8Array | undefined;
	/** The other definition rows its own points at. */
	readonly rows: RowTargets;
	readonly file: Buffer | undefined;
	readonly sites: Uint8Array | undefined;
}

/** The sections a family object may carry, or a reason it carries anything else. */
function parseFamily(bytes: Uint8Array, symbol: string): FamilyObject {
	const object = readMachO(bytes);
	let text: Pick<FamilyObject, "text" | "relocations"> | undefined;
	let definition: Uint8Array | undefined;
	let rows: RowTargets = { copied: [] };
	let sites: Uint8Array | undefined;
	let file: Buffer | undefined;
	for (const section of object.sections) {
		const content = bytes.subarray(section.offset, section.offset + section.size);
		const relocations = relocationsOf(object, section);
		if (relocations.some((relocation) => relocation.symbol === undefined))
			decline(`${symbol} has a section-relative relocation`);
		if (section.segment === "__TEXT" && section.name === "__text") {
			text = {
				text: Buffer.from(content.buffer, content.byteOffset, content.byteLength),
				relocations: relocations.map((relocation) => ({
					...(relocation.addend === undefined ? {} : { addend: relocation.addend }),
					offset: relocation.address,
					symbol: relocation.symbol!,
					type: relocation.type,
				})),
			};
		} else if (
			section.segment === DEFINITION_SEGMENT &&
			section.name === DEFINITION_SECTION
		) {
			// A section lists its relocations from its end, so the row's entry comes last.
			const paths = relocations.filter(
				(relocation) => relocation.address === DefinitionField.file,
			);
			if (!isMachoPathReference(paths, definitionSymbol(symbol)))
				decline(`${symbol} has an unexpected file reference`);
			const placed = relocations
				.filter((relocation) => relocation.address !== DefinitionField.file)
				.reverse();
			const others = placed.slice(1);
			const numbers =
				others[0]?.address === DefinitionField.numbers
					? others.shift()!.symbol
					: undefined;
			const iteratorNext =
				others[0]?.address === DefinitionField.iteratorNext
					? others.shift()!.symbol
					: undefined;
			rows = {
				copied: others.map((relocation) => relocation.symbol!),
				numbers,
				iteratorNext,
			};
			if (
				placed.length === 0 ||
				rowPointers(content.length, symbol, rows).some(
					(pointer, index) =>
						placed[index]!.address !== pointer.offset ||
						placed[index]!.symbol !== pointer.symbol ||
						placed[index]!.type !== RelocationType.unsigned,
				)
			)
				decline(`${symbol} has an unexpected definition row`);
			definition = content;
		} else if (section.segment === "__TEXT" && section.name === MACHO_PATH_SECTION) {
			if (relocations.length > 0) decline(`${symbol} relocates its file name`);
			file = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
		} else if (section.segment === SITE_SEGMENT && section.name === SITE_SECTION) {
			if (relocations.length > 0) decline(`${symbol} relocates its site data`);
			if (content.length === 0 || content.length % SITE_ALIGN !== 0)
				decline(`${symbol} has an invalid site data size`);
			sites = content;
		} else decline(`${symbol} has a ${section.segment},${section.name} section`);
	}
	if (text === undefined) decline(`${symbol} has no text`);
	return { ...text, definition, rows, file, sites };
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
		readonly placed: ReadonlyMap<
			number,
			{ readonly start: number; readonly size: number }
		>;
		readonly sites: ReadonlyMap<number, ReadonlyArray<Site>>;
		readonly free: FreeSpace;
		readonly siteFree: FreeSpace;
		readonly addresses: ReadonlyMap<string, number>;
		readonly trie: Buffer | undefined;
		readonly uuid: Buffer;
		readonly unwind: UnwindEntries | undefined;
	};
}

/** The digest a product is recorded under: SHA-256 of its signature region. */
function signatureDigest(region: Uint8Array): string {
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

/** A group's members lie in `[start, end)`; its free tail is its slack. */
interface Group {
	readonly start: number;
	readonly end: number;
}

interface OpenOptions {
	/**
	 * Where `open` looks for the relocation index of the published generation.
	 * An open without a store decodes the index from the image.
	 */
	readonly store?: Store;
	/** Text and relocation sites carried out of family emission. */
	readonly text?: () => ReadonlyMap<string, PublishedText>;
}

export class PublishedImage {
	#path: string;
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
	/** Starts of the group markers, ascending; empty under compact placement. */
	readonly #markers: Float64Array;
	readonly #groups: ReadonlyArray<Group>;
	readonly #sites: ImageSection | undefined;
	readonly #siteReserve: ImageSection | undefined;
	readonly #pointerFormat: PointerFormat | undefined;
	#trie: Buffer | undefined;
	#uuid: Buffer;
	#unwind: UnwindEntries | undefined;
	#index: RelocationIndex;
	/** The last index this model loaded from or saved to a store. */
	#persisted: { digest: string; root: string } | undefined;
	#free: FreeSpace;
	#siteFree: FreeSpace;
	/** How this model came by its relocation index, most recently. */
	indexSource: IndexSource;
	/** Generations this model published since `ld` linked the image it opened. */
	generations = 0;
	/** Text the program needs besides the reserve, as `ld` laid it out. */
	readonly unreservedTextBytes: number;

	private constructor(
		file: string,
		source: Source,
		identity: FileIdentity,
		digest: string,
		options: OpenOptions,
	) {
		this.#path = file;
		this.#identity = identity;
		const metadata = readMetadata(source, identity.size);
		if (typeof metadata === "string") decline(metadata);
		this.#metadata = metadata;
		const { region, directory } = signatureOf(source, identity.size);
		this.#signature = Buffer.from(region);
		this.#directory = directory;
		this.#digest = signatureDigest(region);
		if (this.#digest !== digest) decline("the executable is not the recorded product");
		const symbols = readSymbols(source, metadata);
		this.#symbols = symbols.defined;
		this.#textStarts = symbols.textStarts;
		this.#text =
			findSection(metadata, "__TEXT", "__text") ?? decline("no __text section");
		this.#sites = findSection(metadata, SITE_SEGMENT, SITE_SECTION);
		this.#siteReserve = findSection(metadata, SITE_RESERVE_SEGMENT, SITE_RESERVE_SECTION);
		this.#siteFree = siteSpace(source, this.#siteReserve);
		const definitions = findSection(metadata, DEFINITION_SEGMENT, DEFINITION_SECTION);
		this.#pointerFormat =
			definitions && chainedPointerFormat(source, metadata, definitions.segmentIndex);
		this.#trie =
			metadata.exportsTrie &&
			Buffer.from(source(metadata.exportsTrie.offset, metadata.exportsTrie.size));
		this.#uuid = Buffer.from(source(metadata.uuidOffset, 16));
		const reserve = this.#symbols.get(RESERVE_SYMBOL);
		const finish = this.#symbols.get(END_SYMBOL);
		if (
			reserve === undefined ||
			finish === undefined ||
			finish.address <= reserve.address
		)
			decline("the executable was not linked for patching");
		const unwind = UnwindEntries.read(source, metadata, reserve.address, finish.address);
		if (typeof unwind === "string") decline(unwind);
		this.#unwind = unwind;
		// The reserve's first bytes stay its own, so its symbol never shares an address
		// with a family moved into it, and a later session finds the free part again.
		this.#program = { start: reserve.address + MARKER_BYTES, end: finish.address };
		const markers: Array<number> = [];
		const families: Array<{ name: string; address: number }> = [];
		for (const [name, symbol] of this.#symbols) {
			if (symbol.address < this.#program.start || symbol.address >= this.#program.end)
				continue;
			if (name.startsWith(GROUP_PREFIX)) markers.push(symbol.address);
			else families.push({ name, address: symbol.address });
		}
		this.#markers = Float64Array.from(markers).sort();
		const known = new Set([...markers, ...families.map((family) => family.address)]);
		for (const start of this.#textStarts) {
			if (start >= this.#program.start && start < this.#program.end && !known.has(start))
				decline(
					`a symbol at 0x${start.toString(16)} in the program's text is neither a family nor a marker`,
				);
		}
		this.#groups = [...this.#markers].map((start, index) => ({
			start: start + MARKER_BYTES,
			end: this.#markers[index + 1] ?? this.#program.end,
		}));
		const program: ProgramText = {
			digest,
			families,
			textStarts: this.#textStarts,
			start: this.#program.start,
			end: this.#program.end,
			read: (address, length) => source(this.#offset(address, length), length),
		};
		const store = options.store;
		const loaded = store === undefined ? undefined : loadIndex(store, digest);
		if (store && loaded && "index" in loaded && this.#matches(loaded.index, families)) {
			this.#index = loaded.index;
			this.#persisted = { digest, root: store.root };
			this.indexSource = { kind: "loaded" };
		} else {
			const emitted = options.text?.();
			let indexed: RelocationIndex | undefined;
			if (emitted !== undefined && emitted.size > 0) {
				try {
					indexed = computeIndex(program, emitted);
				} catch (error) {
					if (!(error instanceof StaleIndex)) throw error;
				}
			}
			this.#index = indexed ?? indexOf(program);
			this.indexSource =
				indexed !== undefined
					? { kind: "emitted" }
					: loaded === undefined
						? { kind: "computed" }
						: {
								kind: "recomputed",
								reason:
									"reason" in loaded
										? loaded.reason
										: "the index disagrees with the image's symbols",
							};
		}
		this.#free = this.#freeSpace(this.#index);
		this.unreservedTextBytes =
			this.#text.size -
			(nextGreater(this.#textStarts, reserve.address)! - reserve.address);
	}

	/**
	 * Models the executable at `file`, which must be the product recorded under
	 * `digest`. Declines with a reason when it is not, or not in a shape a patch handles.
	 */
	static open(file: string, digest: string, options: OpenOptions = {}): PublishedImage {
		const fd = openSync(file, "r");
		try {
			return new PublishedImage(
				file,
				fileSource(fd),
				fileIdentity(fstatSync(fd, { bigint: true })),
				digest,
				options,
			);
		} finally {
			closeSync(fd);
		}
	}

	/** Where the generation it models was published. */
	get path(): string {
		return this.#path;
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

	/** Absolute addresses of the code sites that refer to `symbol`, by kind. */
	references(symbol: string): Array<{ source: string; address: number; kind: SiteKind }> {
		const family = this.#index.byName.get(symbol);
		if (family === undefined) return [];
		return this.#index.references(family).map((reference) => ({
			source: this.#index.names[reference.source]!,
			address: this.#index.start[reference.source]! + reference.offset,
			kind: reference.kind,
		}));
	}

	/** The relocation sources of `symbol`'s code: offsets, kinds and targets by name or address. */
	sites(
		symbol: string,
	): Array<{ offset: number; kind: SiteKind; target: string | number }> | undefined {
		const family = this.#index.byName.get(symbol);
		if (family === undefined) return undefined;
		return this.#index.sites(family).map((site) => ({
			offset: site.offset,
			kind: site.kind,
			target: site.target >= 0 ? this.#index.names[site.target]! : site.address,
		}));
	}

	/** Where `symbol`'s code lies in the published generation. */
	extent(symbol: string): { start: number; size: number } | undefined {
		const family = this.#index.byName.get(symbol);
		if (family === undefined) return undefined;
		return { start: this.#index.start[family]!, size: this.#index.size[family]! };
	}

	/** Under grouped placement, the group `symbol` lies in and the free bytes after its last member. */
	group(symbol: string): { start: number; end: number; slack: number } | undefined {
		const family = this.#index.byName.get(symbol);
		if (family === undefined) return undefined;
		const start = this.#index.start[family]!;
		const group = this.#groups.find((entry) => start >= entry.start && start < entry.end);
		if (group === undefined) return undefined;
		let used = group.start;
		for (let other = 0; other < this.#index.families; other++) {
			const at = this.#index.start[other]!;
			if (at >= group.start && at < group.end)
				used = Math.max(used, at + this.#index.size[other]!);
		}
		return { ...group, slack: group.end - used };
	}

	/**
	 * Saves the published generation's relocation index through the current build's
	 * store. The model stays warm across builds, whose artifact pins are scoped by
	 * generation. A restarted session can load the saved index from the store.
	 */
	persistIndex(store: Store): number {
		if (this.#persisted?.digest === this.#digest && this.#persisted.root === store.root)
			return 0;
		const bytes = persistIndex(store, this.#index);
		this.#persisted = { digest: this.#digest, root: store.root };
		return bytes;
	}

	/**
	 * Computes the next generation in memory, reading what it needs from the
	 * published file. Throws `PatchDeclined` with the reason a patch cannot produce
	 * it; the model stays unchanged until `commit`. An index that disagrees with the
	 * image is decoded again from the image, once.
	 */
	prepare(request: PatchRequest): PreparedPatch {
		const fd = openSync(this.#path, "r");
		try {
			if (!sameIdentity(fileIdentity(fstatSync(fd, { bigint: true })), this.#identity))
				decline("the executable changed since it was published");
			const source = fileSource(fd);
			const plan = (recomputed: boolean) =>
				new PatchPlan(
					this,
					request,
					new Pages(source, this.#directory),
					recomputed,
				).run();
			try {
				return plan(false);
			} catch (error) {
				if (!(error instanceof StaleIndex)) throw error;
				this.#index = indexOf(this.#programText(source));
				this.#free = this.#freeSpace(this.#index);
				this.indexSource = { kind: "recomputed", reason: error.message };
			}
			try {
				return plan(true);
			} catch (error) {
				if (error instanceof StaleIndex) decline(error.message);
				throw error;
			}
		} finally {
			closeSync(fd);
		}
	}

	/**
	 * Writes the next generation to `staged`: a clone of the published file with the
	 * prepared pages and their hashes written over it.
	 */
	write(trace: Trace, prepared: PreparedPatch, staged: string): void {
		clone(trace, this.#path, staged);
		// Unchanged before and after the clone, so the clone holds the modeled generation.
		const source = identityOf(this.#path);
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

	/** Adopts a generation once the rename published it at `file` with `identity`. */
	commit(prepared: PreparedPatch, file: string, identity: FileIdentity): void {
		this.#path = file;
		this.#identity = identity;
		this.#digest = prepared.digest;
		this.#signature = prepared.signature;
		this.#index.apply(prepared.digest, prepared.next.placed, prepared.next.sites);
		this.#free = prepared.next.free;
		this.#siteFree = prepared.next.siteFree;
		for (const [symbol, address] of prepared.next.addresses)
			this.#symbols.get(symbol)!.address = address;
		this.#trie = prepared.next.trie;
		this.#uuid = prepared.next.uuid;
		this.#unwind = prepared.next.unwind;
		this.generations++;
	}

	/** Read-only state a plan works from. */
	get state() {
		return {
			metadata: this.#metadata,
			directory: this.#directory,
			signature: this.#signature,
			symbols: this.#symbols,
			groups: this.#groups,
			markers: this.#markers,
			sites: this.#sites,
			siteReserve: this.#siteReserve,
			pointerFormat: this.#pointerFormat,
			trie: this.#trie,
			uuid: this.#uuid,
			unwind: this.#unwind,
			index: this.#index,
			free: this.#free,
			siteFree: this.#siteFree,
		};
	}

	#offset(address: number, length: number): number {
		return (
			fileOffsetOf(this.#metadata, address, length) ??
			decline(`address 0x${address.toString(16)} is not in the file`)
		);
	}

	#programText(source: Source): ProgramText {
		const families: Array<{ name: string; address: number }> = [];
		for (const [name, symbol] of this.#symbols) {
			if (
				symbol.address >= this.#program.start &&
				symbol.address < this.#program.end &&
				!name.startsWith(GROUP_PREFIX)
			)
				families.push({ name, address: symbol.address });
		}
		return {
			digest: this.#digest,
			families,
			textStarts: this.#textStarts,
			start: this.#program.start,
			end: this.#program.end,
			read: (address, length) => source(this.#offset(address, length), length),
		};
	}

	/** Whether a persisted index names exactly the image's families, where the symbol table puts them. */
	#matches(
		index: RelocationIndex,
		families: ReadonlyArray<{ readonly name: string; readonly address: number }>,
	): boolean {
		if (index.families !== families.length) return false;
		for (const family of families) {
			const at = index.byName.get(family.name);
			if (at === undefined || index.start[at] !== family.address) return false;
		}
		return true;
	}

	/** Program text no family or marker occupies, which the code invariants keep zero. */
	#freeSpace(index: RelocationIndex): FreeSpace {
		const occupied: Array<[number, number]> = [];
		for (let family = 0; family < index.families; family++) {
			if (index.size[family]! > 0)
				occupied.push([index.start[family]!, index.start[family]! + index.size[family]!]);
		}
		for (const marker of this.#markers) occupied.push([marker, marker + MARKER_BYTES]);
		occupied.sort((left, right) => left[0] - right[0]);
		const starts: Array<number> = [];
		const ends: Array<number> = [];
		let cursor = this.#program.start;
		for (const [start, end] of occupied) {
			if (start < cursor) decline("families overlap in the program's text");
			if (start > cursor) {
				starts.push(cursor);
				ends.push(start);
			}
			cursor = end;
		}
		if (cursor < this.#program.end) {
			starts.push(cursor);
			ends.push(this.#program.end);
		}
		return new FreeSpace(starts, ends);
	}
}

function indexOf(program: ProgramText): RelocationIndex {
	try {
		return computeIndex(program);
	} catch (error) {
		if (error instanceof StaleIndex) decline(error.message);
		throw error;
	}
}

type ImageState = PublishedImage["state"];

interface ChangedFamily {
	readonly family: number;
	readonly symbol: string;
	readonly previous: FamilyObject;
	readonly next: FamilyObject;
}

/** One patch, computed on copies of the model's placement state. */
class PatchPlan {
	readonly #image: ImageState;
	readonly #request: PatchRequest;
	readonly #pages: Pages;
	readonly #index: RelocationIndex;
	readonly #free: FreeSpace;
	readonly #siteFree: FreeSpace;
	readonly #recomputed: boolean;
	/** Next start and size of every family this patch places, changed or not. */
	readonly #placed = new Map<number, { start: number; size: number }>();
	readonly #moved = new Set<number>();
	/** The export trie once a move rewrote an entry. */
	#trie: Buffer | undefined;

	constructor(
		image: PublishedImage,
		request: PatchRequest,
		pages: Pages,
		recomputed: boolean,
	) {
		this.#image = image.state;
		this.#request = request;
		this.#pages = pages;
		this.#index = this.#image.index;
		this.#free = this.#image.free.clone();
		this.#siteFree = this.#image.siteFree.clone();
		this.#recomputed = recomputed;
	}

	#offset(address: number, length: number): number {
		return (
			fileOffsetOf(this.#image.metadata, address, length) ??
			decline(`address 0x${address.toString(16)} is not in the file`)
		);
	}

	#start(family: number): number {
		return this.#placed.get(family)?.start ?? this.#index.start[family]!;
	}

	#size(family: number): number {
		return this.#placed.get(family)?.size ?? this.#index.size[family]!;
	}

	#group(address: number): Group | undefined {
		const { groups, markers } = this.#image;
		let low = 0;
		let high = markers.length;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (markers[middle]! <= address) low = middle + 1;
			else high = middle;
		}
		const group = groups[low - 1];
		return group && address >= group.start && address < group.end ? group : undefined;
	}

	run(): PreparedPatch {
		const changed: Array<ChangedFamily> = [];
		let stripped = 0;
		for (const change of this.#request.changes) {
			const family = this.#index.byName.get(change.symbol);
			if (family === undefined) {
				if (this.#image.symbols.has(change.symbol))
					decline(`${change.symbol} lies outside the program's text`);
				// Dead stripped from the image, it stays dead unless a change references it.
				stripped++;
				continue;
			}
			const previous = parseFamily(change.previous, change.symbol);
			this.#checkIndexed(family, change.symbol, previous);
			changed.push({
				family,
				symbol: change.symbol,
				previous,
				next: parseFamily(change.next, change.symbol),
			});
		}
		const before = { get: (family: number) => this.#index.start[family] };
		let grownInPlace = 0;
		for (const { family, symbol, next } of changed) {
			const start = this.#start(family);
			const size = this.#size(family);
			const length = next.text.length;
			const group = this.#group(start);
			if (length === size || (length < size && group === undefined)) {
				this.#free.release(start + length, size - length);
				this.#placed.set(family, { start, size: length });
			} else if (length > size && this.#free.isFree(start + size, length - size)) {
				this.#free.take(start + size, length - size);
				this.#placed.set(family, { start, size: length });
				grownInPlace++;
			} else if (group !== undefined && this.#repack(group, family, length)) {
				if (length > size) grownInPlace++;
			} else {
				if (isPinned(symbol))
					decline(`${symbol} outgrew its slot and is called from outside the program`);
				this.#move(family, symbol, next);
			}
		}

		const relocated = new Set<number>(changed.map((change) => change.family));
		const shifted: Array<number> = [];
		for (const [family, extent] of this.#placed) {
			if (relocated.has(family)) continue;
			relocated.add(family);
			if (extent.start !== before.get(family)) shifted.push(family);
		}
		const addressChanged = [...this.#placed.keys()].filter(
			(family) => this.#start(family) !== before.get(family),
		);

		// Everything is read before anything is written, so code that moves over code
		// that also moves is copied from the previous generation.
		const copies = new Map<number, Buffer>();
		for (const family of shifted)
			copies.set(family, this.#readPlaced(family, before.get(family)!));
		const placedChanges = changed.map((change) => ({
			...change,
			sitesAt: this.#placedSites(change, before.get(change.family)!),
		}));
		for (const family of relocated) {
			const from = before.get(family)!;
			const to = this.#start(family);
			const size = this.#index.size[family]!;
			if (to !== from) this.#pages.write(this.#offset(from, size), new Uint8Array(size));
		}

		let outgoing = 0;
		const sites = new Map<number, ReadonlyArray<Site>>();
		for (const change of placedChanges) {
			const result = this.#place(change, before.get(change.family)!, change.sitesAt);
			outgoing += result.resolved;
			sites.set(change.family, result.sites);
		}
		for (const family of shifted) outgoing += this.#copy(family, copies.get(family)!);

		let incoming = 0;
		for (const family of addressChanged) {
			for (const reference of this.#index.references(family)) {
				if (relocated.has(reference.source)) continue;
				incoming += this.#redirect(reference, before.get(family)!, this.#start(family));
			}
		}

		let rows = 0;
		for (const change of placedChanges)
			rows += this.#rewriteDefinition(change, before.get(change.family)!);
		for (const family of shifted)
			rows += this.#repointDefinition(family, before.get(family)!);

		const addresses = new Map<string, number>();
		for (const family of addressChanged) {
			addresses.set(this.#index.names[family]!, this.#start(family));
			this.#relocateSymbol(family);
		}
		const shifts = addressChanged
			.filter((family) => !this.#moved.has(family))
			.map((family) => [before.get(family)!, this.#start(family)] as const);
		const unwind = this.#image.unwind?.shift(shifts, this.#pages);
		if (typeof unwind === "string") decline(unwind);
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
		const moved = [...this.#moved].map((family) => this.#index.names[family]!);
		return {
			stats: {
				outcome: moved.length > 0 ? "moved" : shifted.length > 0 ? "shifted" : "in-place",
				families: changed.length,
				stripped,
				moved,
				shifted: shifted.length,
				grownInPlace,
				incomingFixups: incoming,
				outgoingFixups: outgoing,
				rows,
				pages: slots.length,
				freeBytes: this.#free.bytes,
				indexRecomputed: this.#recomputed,
			},
			pages,
			signature,
			slots,
			digest: signatureDigest(signature),
			next: {
				placed: this.#placed,
				sites,
				free: this.#free,
				siteFree: this.#siteFree,
				addresses,
				trie: this.#trie ?? this.#image.trie,
				uuid,
				unwind,
			},
		};
	}

	/**
	 * Requires the index to describe `family` as its previous object: the same code
	 * size and the same relocations, so the sites it lists for unchanged code can be
	 * trusted as well.
	 */
	#checkIndexed(family: number, symbol: string, previous: FamilyObject): void {
		if (previous.text.length !== this.#index.size[family])
			throw new StaleIndex(
				`the index gives ${symbol} ${this.#index.size[family]} bytes, its record ${previous.text.length}`,
			);
		const expected = this.#objectSites(previous);
		const indexed = this.#index.sites(family);
		const same =
			expected.length === indexed.length &&
			expected.every((site, at) => {
				const other = indexed[at]!;
				return (
					site.offset === other.offset &&
					site.kind === other.kind &&
					(site.target >= 0
						? site.target === other.target
						: other.target < 0 &&
							(site.address === undefined || site.address === other.address))
				);
			});
		if (!same) throw new StaleIndex(`the index lists other relocations for ${symbol}`);
	}

	/**
	 * The sites of an object's code: its BRANCH26 relocations, and each PAGE21 with
	 * the PAGEOFF12 in the next word. Targets are families by name, or the address of a
	 * fixed symbol; site data has no single address, so it is left undefined.
	 */
	#objectSites(object: FamilyObject): Array<{
		offset: number;
		kind: SiteKind;
		target: number;
		address: number | undefined;
		symbol: string;
	}> {
		const low = new Map<number, string>();
		for (const relocation of object.relocations)
			if (relocation.type === RelocationType.pageoff12)
				low.set(relocation.offset, relocation.symbol);
		const sites: Array<{
			offset: number;
			kind: SiteKind;
			target: number;
			address: number | undefined;
			symbol: string;
		}> = [];
		for (const relocation of object.relocations) {
			let kind: SiteKind;
			if (relocation.type === RelocationType.branch26)
				kind = relocation.addend === undefined ? BRANCH : DIRECT_BRANCH;
			else if (relocation.type === RelocationType.page21) {
				if (low.get(relocation.offset + 4) !== relocation.symbol)
					decline(`a PAGE21 at ${relocation.offset} has no PAGEOFF12 after it`);
				low.delete(relocation.offset + 4);
				kind = PAGE;
			} else if (relocation.type === RelocationType.pageoff12) continue;
			else decline(`a relocation of type ${relocation.type} cannot be patched`);
			if (
				relocation.symbol === SITE_SYMBOL &&
				(kind !== PAGE || object.sites === undefined)
			)
				decline("a family has an invalid relocation to its site data");
			const target = this.#index.byName.get(relocation.symbol) ?? -1;
			sites.push({
				offset: relocation.offset,
				kind,
				target,
				address:
					target >= 0 || relocation.symbol === SITE_SYMBOL
						? undefined
						: (this.#image.symbols.get(relocation.symbol)?.address ??
								decline(`the image lacks ${relocation.symbol}`)) +
							(kind === PAGE ? (relocation.addend ?? 0) : 0),
				symbol: relocation.symbol,
			});
		}
		if ([...low.values()].includes(SITE_SYMBOL))
			decline("a PAGEOFF12 to site data has no PAGE21 before it");
		return sites.sort((left, right) => left.offset - right.offset);
	}

	/**
	 * Repacks `group` behind `family` at `length` bytes: every member after it follows
	 * at the next aligned address, as a clean link places them. Declines nothing; false
	 * when the members no longer fit the group.
	 */
	#repack(group: Group, family: number, length: number): boolean {
		const start = this.#start(family);
		const members: Array<number> = [];
		for (let other = 0; other < this.#index.families; other++) {
			const at = this.#start(other);
			if (other !== family && at > start && at < group.end) members.push(other);
		}
		members.sort((left, right) => this.#start(left) - this.#start(right));
		let cursor = roundUp(start + length, CODE_ALIGN);
		const next: Array<[number, number]> = [];
		for (const member of members) {
			next.push([member, cursor]);
			cursor = roundUp(cursor + this.#size(member), CODE_ALIGN);
		}
		// Grouped placement gives a pinned family a group of its own; whatever else put
		// one behind `family` cannot be shifted, so the family moves instead.
		if (
			cursor > group.end ||
			next.some(
				([member, at]) =>
					at !== this.#start(member) && isPinned(this.#index.names[member]!),
			)
		)
			return false;
		this.#free.clear(start, group.end);
		this.#placed.set(family, { start, size: length });
		for (const [member, at] of next)
			this.#placed.set(member, { start: at, size: this.#size(member) });
		this.#free.release(cursor, group.end - cursor);
		return true;
	}

	/**
	 * Moves `family` into free space from which every BL to and from it reaches,
	 * preferring the place closest to where it was.
	 */
	#move(family: number, symbol: string, next: FamilyObject): void {
		const from = this.#start(family);
		const size = this.#size(family);
		const length = roundUp(next.text.length, CODE_ALIGN);
		// A BL reaches `target - site` in [-BRANCH_REACH, BRANCH_REACH - 4].
		let low = -Infinity;
		let high = Infinity;
		for (const reference of this.#index.references(family)) {
			if (reference.kind === PAGE) continue;
			const site =
				this.#start(reference.source) +
				reference.offset -
				branchEntryOffset(reference.kind);
			low = Math.max(low, site - a.BRANCH_REACH);
			high = Math.min(high, site + a.BRANCH_REACH - 4);
		}
		for (const relocation of next.relocations) {
			if (relocation.type !== RelocationType.branch26) continue;
			const target = this.#index.byName.get(relocation.symbol);
			if (target === family) continue;
			const address =
				target !== undefined
					? this.#start(target)
					: this.#image.symbols.get(relocation.symbol)?.address;
			if (address === undefined) continue;
			const entry = address + (relocation.addend ?? 0);
			low = Math.max(low, entry - relocation.offset - a.BRANCH_REACH + 4);
			high = Math.min(high, entry - relocation.offset + a.BRANCH_REACH);
		}
		this.#free.release(from, size);
		const start =
			this.#free.allocate(length, low, high, from) ??
			decline(`no free text within branch reach of every call to and from ${symbol}`);
		this.#placed.set(family, { start, size: next.text.length });
		this.#moved.add(family);
	}

	/** An unchanged family's code where it lies now, checked against its indexed sites. */
	#readPlaced(family: number, from: number): Buffer {
		const size = this.#index.size[family]!;
		const code = this.#pages.read(this.#offset(from, size), size);
		for (const site of this.#index.sites(family)) {
			const target = site.target >= 0 ? this.#index.start[site.target]! : site.address;
			if (decodeSite(code, site, from) !== target)
				throw new StaleIndex(
					`${this.#index.names[family]} at +${site.offset} does not refer where the index says`,
				);
		}
		return code;
	}

	/** Places a shifted family's code at its next start, re-resolving each of its sites. */
	#copy(family: number, code: Buffer): number {
		const to = this.#start(family);
		const sites = this.#index.sites(family);
		for (const site of sites) {
			const target = site.target >= 0 ? this.#start(site.target) : site.address;
			encodeSite(code, site, to, target, this.#index.names[family]!);
		}
		this.#pages.write(this.#offset(to, code.length), code);
		return sites.length;
	}

	/** The site data address a changed family's placed code points at, before it changes. */
	#placedSites(change: ChangedFamily, from: number): number | undefined {
		const { previous, symbol } = change;
		const before = this.#pages.read(
			this.#offset(from, previous.text.length),
			previous.text.length,
		);
		// The bytes on disk must be the previous object as `ld` or an earlier patch placed it.
		if (!sameCode(before, previous)) decline(`${symbol} on disk differs from its record`);
		let address: number | undefined;
		for (const relocation of previous.relocations) {
			if (relocation.symbol !== SITE_SYMBOL || relocation.type !== RelocationType.page21)
				continue;
			const target = decodeSite(before, { offset: relocation.offset, kind: PAGE }, from);
			if (target === undefined || (address !== undefined && target !== address))
				decline(`${symbol} has inconsistent references to its site data`);
			address = target;
		}
		if (address === undefined) return undefined;
		const bytes = previous.sites!;
		const reserved = this.#inSiteReserve(address);
		const section = reserved ? this.#image.siteReserve : this.#image.sites;
		if (
			section === undefined ||
			address % SITE_ALIGN !== 0 ||
			address < section.address + (reserved ? SITE_HEADER : 0) ||
			address + bytes.length > section.address + section.size
		)
			decline(`${symbol} site data lies outside its section`);
		if (
			reserved &&
			this.#pages
				.read(this.#offset(address - SITE_HEADER, SITE_HEADER), SITE_HEADER)
				.readUInt32LE(0) !== bytes.length
		)
			decline(`${symbol} has an unexpected site data slot size`);
		if (
			!this.#pages.read(this.#offset(address, bytes.length), bytes.length).equals(bytes)
		)
			decline(`${symbol} site data on disk differs from its record`);
		return address;
	}

	#inSiteReserve(address: number): boolean {
		const section = this.#image.siteReserve;
		return (
			section !== undefined &&
			address >= section.address &&
			address < section.address + section.size
		);
	}

	/**
	 * The linker owns the layout of its data section. Only the watch reserve can
	 * give a vacated slot to another family.
	 */
	#writeSites(
		change: ChangedFamily,
		from: number | undefined,
		bytes: Uint8Array | undefined,
	): number | undefined {
		const previous = change.previous.sites;
		if (from !== undefined) {
			const size = previous!.length;
			const reserved = this.#inSiteReserve(from);
			if (
				bytes !== undefined &&
				(bytes.length === size || (!reserved && bytes.length < size))
			) {
				if (Buffer.compare(previous!, bytes) !== 0)
					this.#pages.write(this.#offset(from, bytes.length), bytes);
				return from;
			}
			if (reserved) {
				const start = from - SITE_HEADER;
				const length = SITE_HEADER + size;
				this.#siteFree.release(start, length);
				this.#pages.write(this.#offset(start, length), new Uint8Array(length));
			}
		}
		if (bytes === undefined) return undefined;
		const reserve = this.#image.siteReserve;
		if (reserve === undefined) decline("the executable has no site data reserve");
		const length = SITE_HEADER + bytes.length;
		const start =
			this.#siteFree.allocate(
				length,
				reserve.address,
				Infinity,
				from === undefined ? reserve.address : from - SITE_HEADER,
				SITE_ALIGN,
			) ??
			decline(
				`no free space in the site data reserve for ${change.symbol} (${bytes.length} bytes)`,
			);
		const slot = Buffer.alloc(length);
		slot.writeUInt32LE(bytes.length, 0);
		slot.set(bytes, SITE_HEADER);
		this.#pages.write(this.#offset(start, length), slot);
		return start + SITE_HEADER;
	}

	/**
	 * Places a changed family's site data and code, and records the resolved
	 * relocations for the next generation's index.
	 */
	#place(
		change: ChangedFamily,
		from: number,
		previousSites: number | undefined,
	): { resolved: number; sites: Array<Site> } {
		const { symbol, next, family } = change;
		const pages = this.#pages;
		const to = this.#start(family);
		const code = Buffer.from(next.text);
		const objectSites = this.#objectSites(next);
		const sitesAt = this.#writeSites(
			change,
			previousSites,
			objectSites.some(({ symbol }) => symbol === SITE_SYMBOL) ? next.sites : undefined,
		);
		for (const relocation of next.relocations) {
			const site = to + relocation.offset;
			const word = code.readUInt32LE(relocation.offset);
			if (isLayoutSymbol(relocation.symbol)) {
				if (relocation.type !== RelocationType.pageoff12 || !isSubImm32(word))
					decline(`${symbol} has a relocation a patch cannot apply`);
				// No object of the program has a layout that it was not linked with.
				const value = this.#image.symbols.get(relocation.symbol)?.address ?? 0;
				code.writeUInt32LE((word | (value << 10)) >>> 0, relocation.offset);
				continue;
			}
			const targetFamily = this.#index.byName.get(relocation.symbol);
			const target =
				relocation.symbol === SITE_SYMBOL
					? (sitesAt ?? decline(`${symbol} addresses site data the image lacks`))
					: targetFamily !== undefined
						? this.#start(targetFamily)
						: (this.#image.symbols.get(relocation.symbol)?.address ??
							decline(
								`${symbol} references ${relocation.symbol}, which the image lacks`,
							));
			let encoded: number | undefined;
			if (relocation.type === RelocationType.branch26)
				encoded = a.encodeBl(site, target + (relocation.addend ?? 0));
			else if (relocation.type === RelocationType.page21 && a.isAdrp(word))
				encoded = a.encodeAdrp(word, site, target + (relocation.addend ?? 0));
			else if (relocation.type === RelocationType.pageoff12 && a.isLowHalf(word))
				encoded = a.encodeLow(word, target + (relocation.addend ?? 0));
			else decline(`${symbol} has a relocation a patch cannot apply`);
			code.writeUInt32LE(
				encoded ?? decline(`${symbol} cannot reach ${relocation.symbol}`),
				relocation.offset,
			);
		}
		const size = this.#index.size[family]!;
		const at = this.#offset(to, code.length);
		pages.write(at, code);
		// The old tail of a family that shrank in place is free now, so zero.
		if (to === from && size > code.length)
			pages.write(
				this.#offset(to + code.length, size - code.length),
				new Uint8Array(size - code.length),
			);
		const sites = objectSites.map((site) => ({
			offset: site.offset,
			kind: site.kind,
			target: site.target,
			address: site.target >= 0 ? this.#start(site.target) : (site.address ?? sitesAt!),
		}));
		return { resolved: next.relocations.length, sites };
	}

	/**
	 * Rewrites a changed closure's definition row in place: its entry when it moved,
	 * and its `length`, parameters and name. Rows hold the name, so they differ in
	 * size, and the pack walks the section row by row; a row that changes size needs a
	 * link. So does one that names other rows than before, since a pointer is a link of
	 * the image's fixup chain. Returns 1 when it wrote the row.
	 */
	#rewriteDefinition(change: ChangedFamily, from: number): number {
		const { symbol, previous, next, family } = change;
		const row = this.#image.symbols.get(definitionSymbol(symbol));
		if (row === undefined && next.definition === undefined) return 0;
		if (
			row === undefined ||
			previous.definition === undefined ||
			next.definition === undefined
		)
			decline(`${symbol} changed whether it is a closure`);
		if (
			previous.file === undefined ||
			next.file === undefined ||
			!previous.file.equals(next.file)
		)
			decline(`${symbol} changed its source file`);
		const size = next.definition.length;
		if (previous.definition.length !== size)
			decline(`${symbol} changed the size of its definition row`);
		if (
			previous.rows.numbers !== next.rows.numbers ||
			previous.rows.iteratorNext !== next.rows.iteratorNext ||
			previous.rows.copied.length !== next.rows.copied.length ||
			previous.rows.copied.some((from, index) => from !== next.rows.copied[index])
		)
			decline(`the definition row of ${symbol} names other rows`);
		const at = this.#offset(row.address, size);
		const current = this.#pages.read(at, size);
		const pointed = this.#repoint(symbol, at, current, from, this.#start(family));
		const tail = Buffer.from(next.definition.subarray(8));
		// The row stays at its linked address, so it can still reach the same string.
		current.copy(
			tail,
			DefinitionField.file - 8,
			DefinitionField.file,
			DefinitionField.file + 4,
		);
		for (const { offset } of rowPointers(size, symbol, next.rows).slice(1))
			current.copy(tail, offset - 8, offset, offset + 8);
		if (current.subarray(8).equals(tail)) return pointed;
		this.#pages.write(at + 8, tail);
		return 1;
	}

	/** Points an unchanged closure's definition row at its next start. */
	#repointDefinition(family: number, from: number): number {
		const symbol = this.#index.names[family]!;
		const row = this.#image.symbols.get(definitionSymbol(symbol));
		if (row === undefined) return 0;
		const at = this.#offset(row.address, 8);
		return this.#repoint(symbol, at, this.#pages.read(at, 8), from, this.#start(family));
	}

	#repoint(
		symbol: string,
		at: number,
		current: Buffer,
		from: number,
		to: number,
	): number {
		const format =
			this.#image.pointerFormat ??
			decline("definition rows use an unsupported pointer format");
		const raw = current.readBigUInt64LE(0);
		if (rebaseTarget(raw, format, this.#image.metadata.base) !== from)
			decline(`the definition row of ${symbol} does not point at it`);
		if (to === from) return 0;
		const pointer = Buffer.allocUnsafe(8);
		pointer.writeBigUInt64LE(
			withRebaseTarget(raw, format, this.#image.metadata.base, to),
		);
		this.#pages.write(at, pointer);
		return 1;
	}

	/** Repoints one indexed site in code that stays where it is. */
	#redirect(reference: Reference, from: number, to: number): number {
		const start = this.#start(reference.source);
		const length = reference.kind === PAGE ? 8 : 4;
		const at = this.#offset(start + reference.offset, length);
		const code = this.#pages.read(at, length);
		const site = { offset: 0, kind: reference.kind, target: -1, address: from };
		const name = this.#index.names[reference.source]!;
		if (decodeSite(code, site, start + reference.offset) !== from)
			throw new StaleIndex(
				`${name} at +${reference.offset} does not refer where the index says`,
			);
		encodeSite(code, site, start + reference.offset, to, name);
		this.#pages.write(at, code);
		return 1;
	}

	/** Points the symbol table and export trie at a family's next start. */
	#relocateSymbol(family: number): void {
		const { metadata, symbols } = this.#image;
		const symbol = this.#index.names[family]!;
		const address = this.#start(family);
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
			const family = this.#index.byName.get(change.symbol);
			hash.update(change.symbol).update("\0").update(change.next);
			hash.update(String(family === undefined ? -1 : this.#start(family)));
		}
		const uuid = Buffer.from(hash.digest().subarray(0, 16));
		// RFC 9562 version 8 (custom) with the standard variant.
		uuid[6] = (uuid[6]! & 0x0f) | 0x80;
		uuid[8] = (uuid[8]! & 0x3f) | 0x80;
		return uuid;
	}
}

/** The address the site at `site.offset` of `code`, placed at `start`, refers to. */
function decodeSite(
	code: Buffer,
	site: Pick<Site, "offset" | "kind">,
	start: number,
): number | undefined {
	const word = code.readUInt32LE(site.offset);
	const at = start + site.offset;
	if (site.kind !== PAGE)
		return a.isBl(word) ? a.blTarget(word, at) - branchEntryOffset(site.kind) : undefined;
	const add = code.readUInt32LE(site.offset + 4);
	return a.isAdrp(word) && a.isLowHalf(add)
		? a.lowTarget(add, a.adrpTarget(word, at))
		: undefined;
}

/** Rewrites the site at `site.offset` of `code`, placed at `start`, to refer to `target`. */
function encodeSite(
	code: Buffer,
	site: Site,
	start: number,
	target: number,
	name: string,
): void {
	const at = start + site.offset;
	const word = code.readUInt32LE(site.offset);
	if (site.kind !== PAGE) {
		code.writeUInt32LE(
			a.encodeBl(at, target + branchEntryOffset(site.kind)) ??
				decline(`${name} cannot reach 0x${target.toString(16)}`),
			site.offset,
		);
		return;
	}
	code.writeUInt32LE(
		a.encodeAdrp(word, at, target) ??
			decline(`${name} cannot address 0x${target.toString(16)}`),
		site.offset,
	);
	code.writeUInt32LE(
		a.encodeLow(code.readUInt32LE(site.offset + 4), target),
		site.offset + 4,
	);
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
