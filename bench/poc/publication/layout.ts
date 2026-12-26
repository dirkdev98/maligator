import * as a from "./arm64.ts";
import {
	encodeFunction,
	type Program,
	type Shape,
	shapeOf,
	siteCaller,
	siteOrdinal,
} from "./program.ts";

/**
 * Places a program's functions in one text section of fixed capacity and keeps
 * enough of an index to patch a later generation in place: per-function offsets,
 * call sites from the program's reverse index, and range-extension veneers.
 *
 * `tight` packs functions back to back, `grouped` packs runs of `groupSize`
 * functions and rounds each run to `groupAlign`. Both are clean layouts: they are
 * computed from the current sizes alone, so a restarted build reproduces them.
 * `relocate` is the staged watch policy on top of `grouped`: growth that overflows
 * its group moves only the edited function into the free region at the end of the
 * section, which a clean build would not reproduce.
 */

export type Packing = "tight" | "grouped";
export type Policy = Packing | "relocate" | "relocate-early";

export class LayoutCapacityError extends Error {}

export interface LayoutOptions {
	readonly packing: Packing;
	readonly groupSize: number;
	readonly groupAlign: number;
	/** Free bytes at the end of the section for staged relocation and growth. */
	readonly freeBytes: number;
	/** Bytes of code the image places after this section (stubs, runtime). */
	readonly tailBytes: number;
}

export interface Island {
	readonly offset: number;
	readonly capacity: number;
	/** Function index after which the island sits; stable across edits. */
	readonly after: number;
}

export interface Layout {
	readonly options: LayoutOptions;
	readonly offsets: Int32Array;
	/** End of placed code; the free region runs from here to `capacity`. */
	readonly end: number;
	readonly capacity: number;
	readonly freeCursor: number;
	readonly slots?: Int32Array;
	readonly island: Island | undefined;
	/** Veneer slot per far target: a function index, or `-1 - helper`. */
	readonly veneers: ReadonlyMap<number, number>;
}

const PAGE = 4096;
const VENEER = 16;
const roundUp = (value: number, to: number) => Math.ceil(value / to) * to;

/**
 * Helpers sit after this section at link-chosen addresses. A site is routed through
 * a veneer when even the farthest possible helper is out of reach, so the decision
 * never depends on the link result.
 */
function helperFar(layout: Pick<Layout, "capacity" | "options">, site: number): boolean {
	return layout.capacity + layout.options.tailBytes - site >= a.BRANCH26_REACH;
}

export const helperKey = (helper: number) => -1 - helper;

function place(
	program: Program,
	options: LayoutOptions,
	island: { after: number; capacity: number } | undefined,
) {
	const offsets = new Int32Array(program.count);
	let cursor = 0;
	let islandOffset = -1;
	const { groupSize, groupAlign } = options;
	for (let i = 0; i < program.count; i++) {
		if (options.packing === "grouped" && i % groupSize === 0)
			cursor = roundUp(cursor, groupAlign);
		offsets[i] = cursor;
		cursor += program.sizes[i]!;
		const groupEnds = options.packing === "tight" || (i + 1) % groupSize === 0;
		if (island !== undefined && i >= island.after && islandOffset < 0 && groupEnds) {
			cursor = roundUp(cursor, options.packing === "grouped" ? groupAlign : VENEER);
			islandOffset = cursor;
			cursor += island.capacity;
		}
	}
	const end = options.packing === "grouped" ? roundUp(cursor, groupAlign) : cursor;
	return {
		offsets,
		end,
		island: island === undefined ? undefined : { ...island, offset: islandOffset },
	};
}

/** Every call site that needs a veneer under `layout`, as sorted unique keys. */
function farTargets(program: Program, layout: Omit<Layout, "veneers">): Array<number> {
	const keys = new Set<number>();
	for (let i = 0; i < program.count; i++) {
		const shape = shapeOf(program, i);
		const base = layout.offsets[i]!;
		for (let k = 0; k < shape.callSites.length; k++) {
			const callee = program.callees[program.callStart[i]! + k]!;
			if (!a.branchInRange(base + shape.callSites[k]!, layout.offsets[callee]!))
				keys.add(callee);
		}
		for (let h = 0; h < shape.helperSites.length; h++) {
			if (helperFar(layout, base + shape.helperSites[h]!)) {
				keys.add(helperKey(program.helperTargets[program.helperStart[i]! + h]!));
			}
		}
	}
	return [...keys].sort((left, right) => left - right);
}

/**
 * Lays out `program` from its sizes alone. A later generation passes the previous
 * section capacity, island position and veneer slots: slots keep their index so
 * unchanged sites that branch through a veneer stay valid, and new far targets
 * append.
 */
export function cleanLayout(
	program: Program,
	options: LayoutOptions,
	previous?: Pick<Layout, "capacity" | "island" | "veneers">,
): Layout {
	const capacity = previous?.capacity;
	const islandAfter = previous?.island?.after;
	let placed = place(program, options, undefined);
	let island: { after: number; capacity: number } | undefined;
	// Text that can exceed the branch reach gets one veneer island near its middle,
	// so every site is within 64 MiB of it. Call veneers reach any function with
	// ADRP; helper veneers branch to the stubs and runtime behind the text.
	if (placed.end + options.freeBytes + options.tailBytes >= a.BRANCH26_REACH) {
		let after = islandAfter ?? 0;
		if (islandAfter === undefined) {
			while (after < program.count - 1 && placed.offsets[after + 1]! < placed.end / 2)
				after++;
		}
		island = { after, capacity: 64 * 1024 };
		placed = place(program, options, island);
	}
	const sectionCapacity = capacity ?? roundUp(placed.end + options.freeBytes, PAGE);
	if (placed.end > sectionCapacity) {
		throw new LayoutCapacityError(
			`layout needs ${placed.end} bytes, section holds ${sectionCapacity}`,
		);
	}
	const partial = {
		options,
		offsets: placed.offsets,
		end: placed.end,
		capacity: sectionCapacity,
		freeCursor: placed.end,
		island: placed.island,
	};
	const veneers = new Map<number, number>(previous?.veneers ?? []);
	if (partial.island !== undefined) {
		for (const key of farTargets(program, partial)) {
			if (!veneers.has(key)) veneers.set(key, veneers.size);
		}
		if (veneers.size * VENEER > partial.island.capacity)
			throw new Error("veneer island overflow");
	}
	return { ...partial, veneers };
}

/** Moves function `index` to the free region; the rest stays where it is. */
export function relocate(layout: Layout, program: Program, index: number): Layout {
	const offset = roundUp(layout.freeCursor, VENEER);
	const freeCursor = offset + program.sizes[index]!;
	if (freeCursor > layout.capacity)
		throw new LayoutCapacityError("free region exhausted");
	const offsets = layout.offsets.slice();
	offsets[index] = offset;
	return { ...layout, offsets, freeCursor, veneers: new Map(layout.veneers) };
}

function groupBounds(layout: Layout, count: number, index: number) {
	const { groupSize } = layout.options;
	const first = Math.floor(index / groupSize) * groupSize;
	const next = Math.min(count, first + groupSize);
	const start = layout.offsets[first]!;
	const boundary = next < count ? layout.offsets[next]! : roundUp(layout.end, PAGE);
	const island = layout.island;
	const limit =
		island !== undefined && island.offset >= start
			? Math.min(boundary, island.offset)
			: boundary;
	return { first, next, start, limit };
}

export interface EditTarget {
	readonly index: number;
	readonly size: number;
	/** Free bytes at the end of the function's group. */
	readonly groupSlack: number;
}

/** Chooses a representative edit whose small growth fits and whose 4 KiB growth overflows. */
export function chooseEditTarget(layout: Layout, program: Program): EditTarget {
	for (let index = Math.floor(program.count * 0.4); index < program.count; index++) {
		const size = program.sizes[index]!;
		if (size < 512 || size > 4096) continue;
		const { next, limit } = groupBounds(layout, program.count, index);
		if (next === program.count) break;
		const last = next - 1;
		const slack = limit - (layout.offsets[last]! + program.sizes[last]!);
		if (slack >= 1024 && slack <= 3584) return { index, size, groupSlack: slack };
	}
	throw new Error("no function qualifies as the edit target");
}

/** Counts moved function starts after a single edit grows by `delta` bytes. */
export function movedFunctions(
	layout: Layout,
	program: Program,
	index: number,
	delta: number,
	policy: Policy,
): number {
	if (policy === "tight") return program.count - 1 - index;
	if (policy === "relocate-early") return Number(delta > 0);
	const { next, limit } = groupBounds(layout, program.count, index);
	const last = next - 1;
	const groupEnd = layout.offsets[last]! + program.sizes[last]!;
	if (groupEnd + delta <= limit) return last - index;
	return policy === "relocate" ? 1 : program.count - 1 - index;
}

/** The layout a policy gives the edited program, starting from `previous`. */
export function nextLayout(
	previous: Layout,
	before: Program,
	program: Program,
	edited: number,
	policy: Policy,
): { layout: Layout; relocated: boolean } {
	const packing: Packing = policy === "tight" ? "tight" : "grouped";
	if (packing !== previous.options.packing)
		throw new Error(`${policy} needs a ${packing} base`);
	if (policy === "relocate-early") {
		const slots = previous.slots ?? before.sizes;
		if (program.sizes[edited]! <= slots[edited]!) {
			return {
				layout: { ...previous, slots, veneers: new Map(previous.veneers) },
				relocated: false,
			};
		}
		const layout = relocate(previous, program, edited);
		const nextSlots = slots.slice();
		nextSlots[edited] = program.sizes[edited]!;
		return { layout: { ...layout, slots: nextSlots }, relocated: true };
	}
	const clean = cleanLayout(program, previous.options, previous);
	if (policy !== "relocate") return { layout: clean, relocated: false };
	const {
		first,
		next,
		start: groupStart,
		limit: groupLimit,
	} = groupBounds(previous, program.count, edited);
	let cursor = groupStart;
	for (let i = first; i < next; i++) cursor += program.sizes[i]!;
	if (cursor <= groupLimit) {
		const offsets = previous.offsets.slice();
		cursor = groupStart;
		for (let i = first; i < next; i++) {
			offsets[i] = cursor;
			cursor += program.sizes[i]!;
		}
		return {
			layout: { ...previous, offsets, veneers: new Map(previous.veneers) },
			relocated: false,
		};
	}
	return { layout: relocate(previous, program, edited), relocated: true };
}

/** Resolves call and helper sites under a layout, allocating veneer slots on demand. */
class Resolver {
	readonly #layout: Layout;
	readonly #veneers: Map<number, number>;
	readonly #helpers: Int32Array | undefined;
	farSites = 0;

	constructor(layout: Layout, helpers: Int32Array | undefined) {
		this.#layout = layout;
		this.#veneers = layout.veneers as Map<number, number>;
		this.#helpers = helpers;
	}

	#veneer(key: number): number {
		const island = this.#layout.island;
		if (island === undefined)
			throw new Error("branch out of range without a veneer island");
		let slot = this.#veneers.get(key);
		if (slot === undefined) {
			slot = this.#veneers.size;
			if ((slot + 1) * VENEER > island.capacity)
				throw new Error("veneer island overflow");
			this.#veneers.set(key, slot);
		}
		this.farSites++;
		return island.offset + VENEER * slot;
	}

	call = (site: number, callee: number): number => {
		const target = this.#layout.offsets[callee]!;
		return a.branchInRange(site, target) ? target : this.#veneer(callee);
	};

	helper = (site: number, helper: number): number | undefined => {
		if (helperFar(this.#layout, site)) return this.#veneer(helperKey(helper));
		return this.#helpers?.[helper];
	};

	/**
	 * Writes the veneer for `key`. A helper veneer is a plain `b`: ld cannot apply
	 * ADRP+ADD relocations to a dylib import, and the island sits mid-text, within
	 * reach of the stubs and runtime functions behind the generated section. Without
	 * a known helper address the branch stays zero for the linker.
	 */
	encodeVeneer(key: number, out: Buffer, relocations?: Array<VeneerRelocation>): void {
		const island = this.#layout.island!;
		const at = island.offset + VENEER * this.#veneers.get(key)!;
		if (key < 0) {
			const target = this.#helpers?.[-1 - key];
			if (target !== undefined && !a.branchInRange(at, target)) {
				throw new Error(`helper ${-1 - key} is out of reach of the veneer island`);
			}
			out.writeUInt32LE(target === undefined ? a.B_BASE : a.b(at, target), at);
			out.writeUInt32LE(a.brk(1), at + 4);
			out.writeUInt32LE(a.brk(1), at + 8);
			out.writeUInt32LE(a.brk(1), at + 12);
			if (target === undefined) relocations?.push({ offset: at, helper: -1 - key });
			return;
		}
		const target = this.#layout.offsets[key]!;
		out.writeUInt32LE(a.adrp(16, Math.floor(target / PAGE) - Math.floor(at / PAGE)), at);
		out.writeUInt32LE(a.addImm(16, 16, target & 0xfff, true), at + 4);
		out.writeUInt32LE(a.br(16), at + 8);
		out.writeUInt32LE(a.brk(1), at + 12);
	}
}

export interface VeneerRelocation {
	readonly offset: number;
	readonly helper: number;
}

export interface EncodedText {
	readonly bytes: Buffer;
	/** Helper BL sites left for the linker (`helpers` unknown at encode time). */
	readonly helperSites: Array<{ offset: number; helper: number }>;
	readonly veneerRelocations: Array<VeneerRelocation>;
}

/**
 * Encodes every function and veneer of a layout. With `helpers` (text-relative
 * helper addresses from a linked image) the result is final; without, helper
 * branches and helper veneers are left for the linker to relocate.
 */
export function encodeText(
	program: Program,
	layout: Layout,
	helpers: Int32Array | undefined,
): EncodedText {
	const bytes = Buffer.alloc(layout.capacity);
	const resolver = new Resolver(layout, helpers);
	const helperSites: Array<{ offset: number; helper: number }> = [];
	for (let i = 0; i < program.count; i++) {
		encodeFunction(
			program,
			i,
			layout.offsets[i]!,
			bytes,
			resolver.call,
			(site, helper) => {
				const target = resolver.helper(site, helper);
				if (target === undefined) helperSites.push({ offset: site, helper });
				return target;
			},
		);
	}
	const veneerRelocations: Array<VeneerRelocation> = [];
	for (const key of layout.veneers.keys())
		resolver.encodeVeneer(key, bytes, veneerRelocations);
	return { bytes, helperSites, veneerRelocations };
}

export interface Range {
	offset: number;
	length: number;
}

/** Sorts and merges byte ranges in place. */
export function mergeRanges(ranges: Array<Range>): Array<Range> {
	ranges.sort((left, right) => left.offset - right.offset);
	const merged: Array<Range> = [];
	for (const range of ranges) {
		const last = merged.at(-1);
		if (last !== undefined && range.offset <= last.offset + last.length) {
			last.length = Math.max(last.length, range.offset + range.length - last.offset);
		} else {
			merged.push({ ...range });
		}
	}
	return merged;
}

export interface TextPatch {
	/** Text-relative byte ranges whose content differs from the previous generation. */
	readonly text: Array<Range>;
	/** Functions whose start moved. */
	readonly moved: Array<number>;
	readonly movedBytes: number;
	readonly incomingFixups: number;
	readonly outgoingFixups: number;
	readonly zeroedBytes: number;
	readonly veneersWritten: number;
	readonly veneersAdded: number;
	/** Re-encoded sites that branch through a veneer. */
	readonly farSites: number;
}

/**
 * Applies the next generation to `text` in place using the layout index: copy each
 * moved function and re-encode its outgoing sites, re-encode incoming sites whose
 * callee moved, zero vacated bytes and rewrite affected veneers. Only the edited
 * function is encoded from scratch. Unchanged functions are never read.
 */
export function patchText(
	text: Buffer,
	before: { program: Program; layout: Layout },
	after: { program: Program; layout: Layout },
	edited: number,
	helpers: Int32Array,
): TextPatch {
	const { program, layout } = after;
	const resolver = new Resolver(layout, helpers);
	const ranges: Array<Range> = [];
	const moved: Array<number> = [];
	for (let i = 0; i < program.count; i++) {
		if (layout.offsets[i] !== before.layout.offsets[i]) moved.push(i);
	}
	const islandMoved = layout.island?.offset !== before.layout.island?.offset;
	const rewritten = new Set<number>(moved);
	rewritten.add(edited);
	let movedBytes = 0;
	let outgoing = 0;
	const shapes = new Map<number, Shape>();
	const shape = (i: number) => {
		let found = shapes.get(i);
		if (found === undefined) {
			found = shapeOf(program, i);
			shapes.set(i, found);
		}
		return found;
	};
	// Copy moved bodies before writing any of them: in a shifted run the old and new
	// extents overlap, so each source must be read from the previous generation.
	const sources = new Map<number, Buffer>();
	for (const i of moved) {
		if (i === edited) continue;
		const from = before.layout.offsets[i]!;
		sources.set(i, Buffer.from(text.subarray(from, from + program.sizes[i]!)));
	}
	const zero: Array<Range> = [];
	for (const i of rewritten) {
		zero.push({ offset: before.layout.offsets[i]!, length: before.program.sizes[i]! });
	}
	const occupied: Array<Range> = [];
	for (const i of rewritten) {
		const at = layout.offsets[i]!;
		const size = program.sizes[i]!;
		occupied.push({ offset: at, length: size });
		ranges.push({ offset: at, length: size });
		if (i === edited) {
			encodeFunction(program, i, at, text, resolver.call, resolver.helper, shape(i));
			outgoing += shape(i).callSites.length + shape(i).helperSites.length;
			continue;
		}
		movedBytes += size;
		sources.get(i)!.copy(text, at);
		const s = shape(i);
		for (let k = 0; k < s.callSites.length; k++) {
			const site = at + s.callSites[k]!;
			const callee = program.callees[program.callStart[i]! + k]!;
			text.writeUInt32LE(a.bl(site, resolver.call(site, callee)), site);
			outgoing++;
		}
		for (let h = 0; h < s.helperSites.length; h++) {
			const site = at + s.helperSites[h]!;
			const helper = program.helperTargets[program.helperStart[i]! + h]!;
			text.writeUInt32LE(a.bl(site, resolver.helper(site, helper)!), site);
			outgoing++;
		}
		// Guards branch within the function, so their displacement survives the move.
	}
	let incoming = 0;
	for (const j of moved) {
		for (let c = program.callerStart[j]!; c < program.callerStart[j + 1]!; c++) {
			const caller = siteCaller(program.callerSites[c]!);
			if (rewritten.has(caller)) continue;
			const site =
				layout.offsets[caller]! +
				shape(caller).callSites[siteOrdinal(program.callerSites[c]!)]!;
			text.writeUInt32LE(a.bl(site, resolver.call(site, j)), site);
			ranges.push({ offset: site, length: 4 });
			incoming++;
		}
	}
	// A moved island invalidates every site that branches through it, wherever it is.
	let rerouted = 0;
	if (islandMoved) {
		for (let i = 0; i < program.count; i++) {
			if (rewritten.has(i)) continue;
			const s = shape(i);
			const at = layout.offsets[i]!;
			for (let k = 0; k < s.callSites.length; k++) {
				const site = at + s.callSites[k]!;
				const callee = program.callees[program.callStart[i]! + k]!;
				if (a.branchInRange(site, layout.offsets[callee]!)) continue;
				text.writeUInt32LE(a.bl(site, resolver.call(site, callee)), site);
				ranges.push({ offset: site, length: 4 });
				rerouted++;
			}
			for (let h = 0; h < s.helperSites.length; h++) {
				const site = at + s.helperSites[h]!;
				if (!helperFar(layout, site)) continue;
				const helper = program.helperTargets[program.helperStart[i]! + h]!;
				text.writeUInt32LE(a.bl(site, resolver.helper(site, helper)!), site);
				ranges.push({ offset: site, length: 4 });
				rerouted++;
			}
		}
		const old = before.layout.island!;
		zero.push({ offset: old.offset, length: old.capacity });
		// The new island overlaps shifted bodies or old veneers; its unused slots are
		// padding in a clean encoding, and every used slot is rewritten below.
		const island = layout.island!;
		text.fill(0, island.offset, island.offset + island.capacity);
		ranges.push({ offset: island.offset, length: island.capacity });
	}
	if (layout.island !== undefined) {
		occupied.push({ offset: layout.island.offset, length: layout.island.capacity });
	}
	// Vacated bytes become padding, as a clean encoding of this layout would have.
	let zeroedBytes = 0;
	const taken = mergeRanges(occupied);
	for (const range of mergeRanges(zero)) {
		let start = range.offset;
		const end = range.offset + range.length;
		for (const used of taken) {
			if (used.offset + used.length <= start || used.offset >= end) continue;
			if (used.offset > start) {
				text.fill(0, start, used.offset);
				ranges.push({ offset: start, length: used.offset - start });
				zeroedBytes += used.offset - start;
			}
			start = Math.max(start, used.offset + used.length);
		}
		if (start < end) {
			text.fill(0, start, end);
			ranges.push({ offset: start, length: end - start });
			zeroedBytes += end - start;
		}
	}
	let veneersWritten = 0;
	for (const [key] of layout.veneers) {
		const stale =
			islandMoved || !before.layout.veneers.has(key) || (key >= 0 && rewritten.has(key));
		if (!stale) continue;
		resolver.encodeVeneer(key, text);
		const at = layout.island!.offset + VENEER * layout.veneers.get(key)!;
		ranges.push({ offset: at, length: VENEER });
		veneersWritten++;
	}
	return {
		text: mergeRanges(ranges),
		moved,
		movedBytes,
		incomingFixups: incoming + rerouted,
		outgoingFixups: outgoing,
		zeroedBytes,
		veneersWritten,
		veneersAdded: [...layout.veneers.keys()].filter(
			(key) => !before.layout.veneers.has(key),
		).length,
		farSites: resolver.farSites,
	};
}
