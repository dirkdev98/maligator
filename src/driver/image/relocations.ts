import { isDirectEntryPrelude } from "../../compiler/arm64/assembler.ts";
import { ARM64_DIRECT_ENTRY } from "../../compiler/direct-entry.ts";
import type { Store } from "../../store/store.ts";
import * as a from "./arm64.ts";

/**
 * The relocation index of a published development image: for every family, where
 * its code lies and the code sites that refer to other code or data (its relocation
 * sources), and for every family the sites that refer to it (its incoming
 * references). A patch that moves a family repairs exactly the sites the index lists
 * instead of scanning code for calls, and a family shifted unchanged is re-placed
 * from its own sites without reading its object.
 *
 * Binding the index to the image verifies its actual targets, using the emitter's
 * offsets when available. Under the code generator's invariants a BL is
 * only emitted for a call to a symbol and an ADRP is always followed by the ADD that
 * completes its address, and valid code never contains a zero word, which encodes
 * UDF #0, so a family ends at its last nonzero word. A BL that does not land on a
 * symbol, such as one through a branch island, makes the image unindexable.
 *
 * Each published generation's index is persisted in the store under the product
 * digest, so a restarted session reads it instead of decoding the image. A missing,
 * damaged or foreign index is recomputed; a patch also checks every site it rewrites
 * against the bytes on disk and every changed family's sites against its previous
 * object, and recomputes the index when one disagrees.
 */

/** A BL: a 26-bit word displacement. */
export const BRANCH = 1;
/** An ADRP at the site and the ADD that completes the address in the next word. */
export const PAGE = 2;
/** A BL to the fixed interior entry of a compiled family. */
export const DIRECT_BRANCH = 3;
export type SiteKind = typeof BRANCH | typeof PAGE | typeof DIRECT_BRANCH;

export function branchEntryOffset(kind: SiteKind): number {
	return kind === DIRECT_BRANCH ? ARM64_DIRECT_ENTRY : 0;
}

export interface Site {
	/** Byte offset of the site within its family's code. */
	readonly offset: number;
	readonly kind: SiteKind;
	/** The family the site refers to, or -1 for a fixed `address` outside the program. */
	readonly target: number;
	readonly address: number;
}

export interface Reference {
	readonly source: number;
	readonly offset: number;
	readonly kind: SiteKind;
}

/** The index disagrees with the image it claims to describe. */
export class StaleIndex extends Error {}

/** The program's text as the image holds it, which an index is decoded from. */
export interface ProgramText {
	readonly digest: string;
	/** Defined text symbols between the reserve and the end marker that are families. */
	readonly families: ReadonlyArray<{ readonly name: string; readonly address: number }>;
	/** Sorted, unique start addresses of every symbol in a section of code. */
	readonly textStarts: Float64Array;
	/** The first byte that may hold a family and the address of the end marker. */
	readonly start: number;
	readonly end: number;
	readonly read: (address: number, length: number) => Buffer;
}

export class RelocationIndex {
	/** The product whose code the index describes; moves with each committed patch. */
	digest: string;
	readonly names: ReadonlyArray<string>;
	readonly byName: ReadonlyMap<string, number>;
	/** Where each family's code starts and how many bytes it has. */
	readonly start: Float64Array;
	readonly size: Uint32Array;
	readonly #siteStart: Uint32Array;
	readonly #offset: Uint32Array;
	readonly #kind: Uint8Array;
	readonly #target: Int32Array;
	readonly #address: Float64Array;
	readonly #source: Uint32Array;
	readonly #incomingStart: Uint32Array;
	readonly #incoming: Uint32Array;
	/** Families a patch re-emitted, whose sites replace the decoded ones. */
	readonly #replaced = new Map<number, ReadonlyArray<Site>>();
	/** References from replaced families, by target. */
	readonly #replacedIncoming = new Map<number, Array<Reference>>();

	constructor(fields: {
		digest: string;
		names: ReadonlyArray<string>;
		start: Float64Array;
		size: Uint32Array;
		siteStart: Uint32Array;
		offset: Uint32Array;
		kind: Uint8Array;
		target: Int32Array;
		address: Float64Array;
		incomingStart?: Uint32Array;
		incoming?: Uint32Array;
	}) {
		this.digest = fields.digest;
		this.names = fields.names;
		this.byName = new Map(fields.names.map((name, index) => [name, index]));
		this.start = fields.start;
		this.size = fields.size;
		this.#siteStart = fields.siteStart;
		this.#offset = fields.offset;
		this.#kind = fields.kind;
		this.#target = fields.target;
		this.#address = fields.address;
		const families = fields.names.length;
		const sites = fields.offset.length;
		this.#source = new Uint32Array(sites);
		for (let family = 0; family < families; family++)
			this.#source.fill(family, fields.siteStart[family], fields.siteStart[family + 1]);
		if (fields.incomingStart && fields.incoming) {
			this.#incomingStart = fields.incomingStart;
			this.#incoming = fields.incoming;
		} else {
			// Counting sort of site ids by target keeps each family's references in source order.
			const start = new Uint32Array(families + 1);
			for (let site = 0; site < sites; site++) {
				const target = fields.target[site]!;
				if (target >= 0) start[target + 1]!++;
			}
			for (let family = 0; family < families; family++)
				start[family + 1]! += start[family]!;
			const cursor = start.slice(0, families);
			const incoming = new Uint32Array(start[families]!);
			for (let site = 0; site < sites; site++) {
				const target = fields.target[site]!;
				if (target >= 0) incoming[cursor[target]!++] = site;
			}
			this.#incomingStart = start;
			this.#incoming = incoming;
		}
	}

	get families(): number {
		return this.names.length;
	}

	/** The relocation sources of `family`'s code, by offset. */
	sites(family: number): ReadonlyArray<Site> {
		const replaced = this.#replaced.get(family);
		if (replaced) return replaced;
		const sites: Array<Site> = [];
		for (let site = this.#siteStart[family]!; site < this.#siteStart[family + 1]!; site++)
			sites.push({
				offset: this.#offset[site]!,
				kind: this.#kind[site] as SiteKind,
				target: this.#target[site]!,
				address: this.#address[site]!,
			});
		return sites;
	}

	/** Every code site that refers to `family`. */
	references(family: number): Array<Reference> {
		const references: Array<Reference> = [];
		for (
			let at = this.#incomingStart[family]!;
			at < this.#incomingStart[family + 1]!;
			at++
		) {
			const site = this.#incoming[at]!;
			const source = this.#source[site]!;
			if (this.#replaced.has(source)) continue;
			references.push({
				source,
				offset: this.#offset[site]!,
				kind: this.#kind[site] as SiteKind,
			});
		}
		const replaced = this.#replacedIncoming.get(family);
		if (replaced) references.push(...replaced);
		return references;
	}

	/** Adopts what a committed patch changed: placements, and the sites of re-emitted families. */
	apply(
		digest: string,
		placed: ReadonlyMap<number, { readonly start: number; readonly size: number }>,
		sites: ReadonlyMap<number, ReadonlyArray<Site>>,
	): void {
		for (const [family, extent] of placed) {
			this.start[family] = extent.start;
			this.size[family] = extent.size;
		}
		for (const [family, list] of sites) {
			for (const site of this.sites(family)) {
				if (site.target < 0) continue;
				const references = this.#replacedIncoming.get(site.target);
				if (references === undefined) continue;
				const kept = references.filter((reference) => reference.source !== family);
				if (kept.length > 0) this.#replacedIncoming.set(site.target, kept);
				else this.#replacedIncoming.delete(site.target);
			}
			this.#replaced.set(family, list);
			for (const site of list) {
				if (site.target < 0) continue;
				const reference = { source: family, offset: site.offset, kind: site.kind };
				const references = this.#replacedIncoming.get(site.target);
				if (references) references.push(reference);
				else this.#replacedIncoming.set(site.target, [reference]);
			}
		}
		this.digest = digest;
	}

	/** The index in its persisted form; see `decodeIndex`. */
	encode(): Uint8Array {
		const families = this.families;
		const siteStart = new Uint32Array(families + 1);
		const lists: Array<ReadonlyArray<Site>> = [];
		for (let family = 0; family < families; family++) {
			const list = this.sites(family);
			lists.push(list);
			siteStart[family + 1] = siteStart[family]! + list.length;
		}
		const sites = siteStart[families]!;
		const offset = new Uint32Array(sites);
		const kind = new Uint8Array(sites);
		const target = new Int32Array(sites);
		const address = new Float64Array(sites);
		let at = 0;
		for (const list of lists) {
			for (const site of list) {
				offset[at] = site.offset;
				kind[at] = site.kind;
				target[at] = site.target;
				address[at] = site.address;
				at++;
			}
		}
		const flat = new RelocationIndex({
			digest: this.digest,
			names: this.names,
			start: this.start,
			size: this.size,
			siteStart,
			offset,
			kind,
			target,
			address,
		});
		return encodeColumns(flat.#columns());
	}

	#columns(): Columns {
		return {
			digest: this.digest,
			names: this.names,
			start: this.start,
			size: this.size,
			siteStart: this.#siteStart,
			offset: this.#offset,
			kind: this.#kind,
			target: this.#target,
			address: this.#address,
			incomingStart: this.#incomingStart,
			incoming: this.#incoming,
		};
	}
}

/** Bytes of code from `start` up to its last nonzero word. */
function codeSize(words: Uint32Array, start: number, end: number): number {
	let last = end;
	while (last > start && words[last - 1] === 0) last--;
	return (last - start) * 4;
}

function contains(sorted: Float64Array, value: number): boolean {
	let low = 0;
	let high = sorted.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (sorted[middle]! < value) low = middle + 1;
		else high = middle;
	}
	return low < sorted.length && sorted[low] === value;
}

/** The emitted text extent and packed word offsets of its link-time relocations. */
export type PublishedText = readonly [size: number, patchSites: string];

/**
 * Decodes the index of `program` from its code, skipping ordinary instructions when
 * the compiler supplied its text relocation sites. Throws `StaleIndex` with the reason
 * the image cannot be indexed.
 */
export function computeIndex(
	program: ProgramText,
	text?: ReadonlyMap<string, PublishedText>,
): RelocationIndex {
	const order = [...program.families].sort((left, right) => left.address - right.address);
	const names = order.map((family) => family.name);
	const familyAt = new Map(order.map((family, index) => [family.address, index]));
	const length = program.end - program.start;
	const bytes = program.read(program.start, length);
	const words =
		bytes.byteOffset % 4 === 0
			? new Uint32Array(bytes.buffer, bytes.byteOffset, length >>> 2)
			: new Uint32Array(Uint8Array.from(bytes).buffer);
	const start = new Float64Array(order.length);
	const size = new Uint32Array(order.length);
	const siteStart = new Uint32Array(order.length + 1);
	const offset: Array<number> = [];
	const kind: Array<number> = [];
	const target: Array<number> = [];
	const address: Array<number> = [];
	for (let family = 0; family < order.length; family++) {
		const at = order[family]!.address;
		const limit = Math.min(
			family + 1 < order.length ? order[family + 1]!.address : program.end,
			nextStart(program.textStarts, at, program.end),
		);
		const first = (at - program.start) >>> 2;
		const bytesOf = codeSize(words, first, (limit - program.start) >>> 2);
		const emitted = text?.get(names[family]!);
		if (text !== undefined && emitted?.[0] !== bytesOf)
			throw new StaleIndex("the compiler's text plan does not match the linked image");
		const sites = emitted === undefined ? undefined : Buffer.from(emitted[1], "base64");
		if (sites !== undefined && sites.length % 4 !== 0)
			throw new StaleIndex("the compiler's relocation offsets are damaged");
		start[family] = at;
		size[family] = bytesOf;
		for (let position = 0; position < (sites?.length ?? bytesOf) / 4; position++) {
			const word =
				first + (sites === undefined ? position : sites.readUInt32LE(position * 4));
			if (word >= first + bytesOf / 4)
				throw new StaleIndex("a compiler relocation lies outside its family");
			const instruction = words[word]!;
			const site = program.start + word * 4;
			let resolved: number | undefined;
			let siteKind: SiteKind;
			if (a.isBl(instruction)) {
				resolved = a.blTarget(instruction, site);
				siteKind = BRANCH;
				const entry = resolved - ARM64_DIRECT_ENTRY;
				if (familyAt.has(entry) && !contains(program.textStarts, resolved)) {
					const first = (entry - program.start) >>> 2;
					if (isDirectEntryPrelude(words[first]!, words[first + 1]!, words[first + 2]!)) {
						resolved = entry;
						siteKind = DIRECT_BRANCH;
					}
				}
				// A call to a body the family's own misses share moves along with its code.
				if (resolved > at && resolved < at + bytesOf) continue;
				if (!familyAt.has(resolved) && !contains(program.textStarts, resolved))
					throw new StaleIndex(
						`the call at 0x${site.toString(16)} does not land on a symbol`,
					);
			} else if (a.isAdrp(instruction)) {
				const add = words[word + 1];
				if (
					add === undefined ||
					!a.isAddImm(add) ||
					((add >>> 5) & 0x1f) !== (instruction & 0x1f) ||
					(add & 0x1f) !== (instruction & 0x1f)
				)
					throw new StaleIndex(
						`the ADRP at 0x${site.toString(16)} is not completed by an ADD`,
					);
				resolved = a.addTarget(add, a.adrpTarget(instruction, site));
				siteKind = PAGE;
			} else {
				if (sites !== undefined)
					throw new StaleIndex(
						"a compiler relocation does not name a linked instruction",
					);
				continue;
			}
			offset.push(site - at);
			kind.push(siteKind);
			const targetFamily = familyAt.get(resolved);
			target.push(targetFamily ?? -1);
			address.push(resolved);
			if (siteKind === PAGE && sites === undefined) position++;
		}
		siteStart[family + 1] = offset.length;
	}
	return new RelocationIndex({
		digest: program.digest,
		names,
		start,
		size,
		siteStart,
		offset: Uint32Array.from(offset),
		kind: Uint8Array.from(kind),
		target: Int32Array.from(target),
		address: Float64Array.from(address),
	});
}

function nextStart(sorted: Float64Array, value: number, otherwise: number): number {
	let low = 0;
	let high = sorted.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (sorted[middle]! <= value) low = middle + 1;
		else high = middle;
	}
	return low < sorted.length ? sorted[low]! : otherwise;
}

interface Columns {
	readonly digest: string;
	readonly names: ReadonlyArray<string>;
	readonly start: Float64Array;
	readonly size: Uint32Array;
	readonly siteStart: Uint32Array;
	readonly offset: Uint32Array;
	readonly kind: Uint8Array;
	readonly target: Int32Array;
	readonly address: Float64Array;
	readonly incomingStart: Uint32Array;
	readonly incoming: Uint32Array;
}

/** "MRIX": the persisted index's first word. */
const MAGIC = 0x5849524d;
/** Bump when the persisted layout changes; any other version is recomputed. */
const VERSION = 1;
const HEADER = 4 + 4 + 32 + 4 + 4 + 4 + 4;

const align8 = (value: number) => Math.ceil(value / 8) * 8;

/**
 * Header (magic, version, product digest, family, site and name byte counts), then
 * 8-byte aligned little-endian columns: per family its start (f64), code size (u32)
 * and first site (u32, one more entry closing the last); per site its offset (u32),
 * kind (u8), target family or -1 (i32) and target address (f64); the incoming
 * references as a first-reference column per family (u32) and site ids (u32); and the
 * family names, NUL-terminated.
 */
function encodeColumns(columns: Columns): Uint8Array {
	const names = Buffer.from(`${columns.names.join("\0")}\0`, "latin1");
	const families = columns.names.length;
	const sites = columns.offset.length;
	const parts: Array<ArrayBufferView> = [
		columns.start,
		columns.size,
		columns.siteStart,
		columns.offset,
		columns.kind,
		columns.target,
		columns.address,
		columns.incomingStart,
		columns.incoming,
		names,
	];
	let total = align8(HEADER);
	for (const part of parts) total = align8(total) + part.byteLength;
	const out = new Uint8Array(align8(total));
	const view = new DataView(out.buffer);
	view.setUint32(0, MAGIC, true);
	view.setUint32(4, VERSION, true);
	out.set(Buffer.from(columns.digest, "hex"), 8);
	view.setUint32(40, families, true);
	view.setUint32(44, sites, true);
	view.setUint32(48, names.length, true);
	view.setUint32(52, columns.incoming.length, true);
	let at = align8(HEADER);
	for (const part of parts) {
		at = align8(at);
		out.set(new Uint8Array(part.buffer, part.byteOffset, part.byteLength), at);
		at += part.byteLength;
	}
	return out;
}

/**
 * Reads a persisted index and checks it is complete and self-consistent for the
 * product `digest`; throws `StaleIndex` with the reason it is not.
 */
function decodeIndex(bytes: Uint8Array, digest: string): RelocationIndex {
	const fail = (reason: string): never => {
		throw new StaleIndex(reason);
	};
	if (bytes.length < HEADER) fail("the index is truncated");
	const copy = new Uint8Array(bytes);
	const view = new DataView(copy.buffer);
	if (view.getUint32(0, true) !== MAGIC) fail("the index has no index header");
	if (view.getUint32(4, true) !== VERSION) fail("the index has another layout version");
	const recorded = Buffer.from(copy.subarray(8, 40)).toString("hex");
	if (recorded !== digest) fail("the index describes another product");
	const families = view.getUint32(40, true);
	const sites = view.getUint32(44, true);
	const nameBytes = view.getUint32(48, true);
	const incomingCount = view.getUint32(52, true);
	let at = align8(HEADER);
	const take = <T>(
		make: (buffer: ArrayBuffer, offset: number, length: number) => T,
		length: number,
		width: number,
	): T => {
		at = align8(at);
		if (at + length * width > copy.length) fail("the index is truncated");
		const value = make(copy.buffer, at, length);
		at += length * width;
		return value;
	};
	const f64 = (length: number) =>
		take((buffer, offset, count) => new Float64Array(buffer, offset, count), length, 8);
	const u32 = (length: number) =>
		take((buffer, offset, count) => new Uint32Array(buffer, offset, count), length, 4);
	const start = f64(families);
	const size = u32(families);
	const siteStart = u32(families + 1);
	const offset = u32(sites);
	const kind = take((buffer, o, count) => new Uint8Array(buffer, o, count), sites, 1);
	const target = take((buffer, o, count) => new Int32Array(buffer, o, count), sites, 4);
	const address = f64(sites);
	const incomingStart = u32(families + 1);
	const incoming = u32(incomingCount);
	const nameBlock = take(
		(buffer, o, count) => new Uint8Array(buffer, o, count),
		nameBytes,
		1,
	);
	const names = Buffer.from(nameBlock).toString("latin1").split("\0");
	if (names.pop() !== "" || names.length !== families)
		fail("the index names are damaged");

	if (siteStart[0] !== 0 || siteStart[families] !== sites)
		fail("the site table is damaged");
	for (let family = 0; family < families; family++) {
		if (siteStart[family + 1]! < siteStart[family]!) fail("the site table is damaged");
		const bytesOf = size[family]!;
		if (bytesOf % 4 !== 0 || !Number.isSafeInteger(start[family]))
			fail("a family extent is damaged");
		for (let site = siteStart[family]!; site < siteStart[family + 1]!; site++) {
			const reach =
				kind[site] === PAGE
					? 8
					: kind[site] === BRANCH || kind[site] === DIRECT_BRANCH
						? 4
						: fail("a site kind is damaged");
			if (offset[site]! % 4 !== 0 || offset[site]! + reach > bytesOf)
				fail("a site lies outside its family");
			if (target[site]! < -1 || target[site]! >= families)
				fail("a site target is damaged");
		}
	}
	if (incomingStart[0] !== 0 || incomingStart[families] !== incoming.length)
		fail("the incoming table is damaged");
	for (let family = 0; family < families; family++) {
		if (incomingStart[family + 1]! < incomingStart[family]!)
			fail("the incoming table is damaged");
		for (let at2 = incomingStart[family]!; at2 < incomingStart[family + 1]!; at2++) {
			const site = incoming[at2]!;
			if (site >= sites || target[site] !== family)
				fail("an incoming reference is damaged");
		}
	}
	let referenced = 0;
	for (let site = 0; site < sites; site++) if (target[site]! >= 0) referenced++;
	if (referenced !== incoming.length) fail("the incoming table is incomplete");
	return new RelocationIndex({
		digest,
		names,
		start: Float64Array.from(start),
		size: Uint32Array.from(size),
		siteStart,
		offset,
		kind,
		target,
		address,
		incomingStart,
		incoming,
	});
}

const RECORD_KIND = "relocation-index";

/** How a model came by its index. */
export type IndexSource =
	| { readonly kind: "loaded" }
	| { readonly kind: "computed" }
	| { readonly kind: "emitted" }
	| { readonly kind: "recomputed"; readonly reason: string };

/**
 * The persisted index of product `digest`: undefined when none is recorded, or the
 * reason the recorded one cannot be used, damaged or describing another product.
 */
export function loadIndex(
	store: Store,
	digest: string,
): { index: RelocationIndex } | { reason: string } | undefined {
	const record = store.getRecord<{ blob: string }>(RECORD_KIND, digest);
	if (record === undefined) return undefined;
	if (typeof record.blob !== "string") return { reason: "the index record is damaged" };
	let bytes: Uint8Array | undefined;
	try {
		bytes = store.readBlob(record.blob);
	} catch {
		return { reason: "the index record is damaged" };
	}
	if (bytes === undefined) return { reason: "the stored index failed verification" };
	try {
		return { index: decodeIndex(bytes, digest) };
	} catch (error) {
		if (error instanceof StaleIndex) return { reason: error.message };
		throw error;
	}
}

/** Persists `index` under its product's digest. Returns the bytes written. */
export function persistIndex(store: Store, index: RelocationIndex): number {
	const bytes = index.encode();
	const blob = store.putBlob(bytes);
	store.putRecord(RECORD_KIND, index.digest, { blob: blob.digest });
	return bytes.length;
}
