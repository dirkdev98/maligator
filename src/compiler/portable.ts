import {
	COPIED_ROW_SIZE,
	DefinitionField,
	doubleBits,
	LiteralKind,
	PRIVATE_NAME_FLAG,
} from "./abi.ts";
import { FamilyAnalysis } from "./analysis.ts";
import type { AnalyzedModule } from "./analyzed-module.ts";
import { BUILTINS } from "./builtins.ts";
import type { FamilyInputs } from "./facts.ts";
import { countedCells, familySymbol } from "./graph.ts";
import {
	definesValue,
	isConstantPrivateName,
	mayThrow,
	Op,
	outputRegionWords,
	positionRow,
	runtimeCell,
	isFilledCell,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { RegClass } from "./liveness.ts";
import type { Liveness } from "./liveness.ts";
import { checkEntries, definitionRow, planFamily } from "./plan.ts";
import { encodePositions } from "./positions.ts";
import { stageTimer } from "./profile.ts";
import type { StageProfile } from "./profile.ts";
import { assignSlots } from "./regalloc.ts";
import type { FrameSlots } from "./regalloc.ts";
import { sourceFile } from "./request-names.ts";
import { frameInputRoots, liveRootCandidates, exactRootCandidates } from "./root-map.ts";

/**
 * The portable image: every family's verified plan, encoded for a prebuilt runner
 * instead of lowered to machine code. A runner links the pack's runtime once, at
 * preparation, and executes the plan through the same helpers native code calls, so
 * both products share the handwritten runtime's semantics and differ only in how
 * operations are dispatched. Building an image therefore needs no pack, encoder,
 * linker or signature, and runs on any host that has a runner.
 *
 * The image carries the plan rather than a lower bytecode, because the plan is
 * already verified and every output starts from it; a second instruction set would
 * need its own lowering and verifier before it could be trusted.
 *
 * All integers are little-endian; a string is a u32 byte length and UTF-8 bytes, and
 * `bytes` a u32 length and that many bytes.
 *
 *     image   "MALIMAGE", u32 version, u32 engine flags, u32 family count, string source root,
 *             u32 installer count, installer names (strings), family records
 *     record  u32 byte length of the record, u32 kind (0 module body, 1 function,
 *             2 closure), u32 parameters, u32 operations, u32 blocks, u32 slots, u32 operand entries, u32 numbers, u32 callees,
 *             u32 closures, u32 names, u32 literals, string symbol,
 *             string reported, bytes definition, u8 op[], i32 a[], i32 b[], i32 c[],
 *             i32 position[], i32 slot[], i32 blockStart[blocks + 1], i32 operands[],
 *             f64 numbers[], string callees[], string closures[], string names[],
 *             literals[]: u32 entries, then u32 kind and string name per entry
 *             for precise families: one root row per operation (u32 count, u32 roots[])
 *
 * Columns follow `FamilyIr`, except where an operation needs what the family's
 * inputs resolved: `Call` and `FunctionValue` index only the callees the family
 * names, `Closure` only
 * the closure families it creates, and `MathCall` indexes `names` with the member of
 * `Math` it calls. `Captures` holds the number of slots of its vector in `a`, where zero
 * stands for no vector, `CaptureRead` the slot it reads, and `CaptureStore` the slot it
 * writes, or -1 when no closure reads the binding. A family's `definition` is its
 * `MalPocDefinition` row, entry zero and no state block, since the runner lays out
 * the state its isolates keep itself, followed by its position table, which
 * `positions` locates from the row's start; `position` holds one more than the
 * table row each operation reports, or zero. The source root is
 * `MalPocLaunch.source_root`.
 *
 * `slot` is the word of the frame that holds an operation's value, below `slots`, or -1
 * when it gives none. Values that are never live together share a word, and each different
 * constant keeps one, which the frame starts with. So a frame grows with the values live at
 * once and the constants, and not with the operations. A root row names slots, and above
 * them the inputs of `PortableRoot` and the elements of destructurings and resumptions.
 *
 * Callees and closures are symbols, which the runner resolves against the image's
 * families when it loads it, so a record stays valid wherever an edit moves the
 * families around it. `reported` is the function a private entry's frames name, and
 * empty for every other family, whose frames name itself. The entry is the family whose symbol is `ENTRY_SYMBOL`.
 */
export const PORTABLE_IMAGE_VERSION = 118;

const IMAGE_MAGIC = "MALIMAGE";

export const PortableEngineFlag = {
	mutablePrimordials: 1,
	realms: 2,
	assets: 4,
} as const;

/** Implicit operation inputs follow the slots of a frame and precede the region words. */
export const PortableRoot = {
	arguments: 0,
	captures: 1,
	thisValue: 2,
	newTarget: 3,
	callee: 4,
	entryState: 5,
	elements: 6,
} as const;

const FAMILY_KINDS = { module: 0, function: 1, closure: 2 } as const;

/** A table of the record that `a` indexes: the plan's own entries, then each new one once. */
class Table<Key> {
	readonly entries: Array<Key>;
	readonly #index = new Map<Key, number>();

	constructor(entries: ReadonlyArray<Key> = []) {
		this.entries = [...entries];
		for (const [index, key] of this.entries.entries())
			if (!this.#index.has(key)) this.#index.set(key, index);
	}

	indexOf(key: Key): number {
		let index = this.#index.get(key);
		if (index === undefined) {
			index = this.entries.length;
			this.#index.set(key, index);
			this.entries.push(key);
		}
		return index;
	}
}

export interface PortableFamily {
	readonly name: string;
	readonly symbol: string;
	/** The family's record, which an image holds verbatim. */
	readonly record: Uint8Array;
	/** Where `record` holds its definition row's origin; see `EmittedFamily.origin`. */
	readonly origin: number;
	readonly defines: ReadonlyArray<string>;
	/** Symbols of the families it calls or creates closures of, besides itself. */
	readonly references: ReadonlyArray<string>;
}

/** Encodes one family's plan as a portable record. */
export function emitPortableFamily(
	module: AnalyzedModule,
	name: string,
	inputs: FamilyInputs,
	profile?: StageProfile,
	preciseRoots = false,
): PortableFamily {
	const plan = planFamily(module, name, inputs, {
		profile,
		keepCalls: true,
		keepLoops: true,
	});
	// The image runs on what an entry promises, as machine code does.
	checkEntries(plan);
	const { ir, symbol, reported, callees } = plan;
	const { id, role } = module.outline;
	const lap = stageTimer(profile);
	const op = Uint8Array.from(ir.op.subarray(0, ir.length));
	const a = Int32Array.from(ir.a.subarray(0, ir.length));
	const b = Int32Array.from(ir.b.subarray(0, ir.length));
	const c = Int32Array.from(ir.c.subarray(0, ir.length));
	const names = new Table(ir.names);
	const called = new Table<string>();
	const created = new Table<string>();
	for (let index = 0; index < ir.length; index++) {
		switch (ir.op[index]!) {
			case Op.ConstantRead:
				throw new Error(
					`${ir.name}: constant read v${index} reached encoding unresolved`,
				);
			case Op.ModuleRead:
				a[index] = called.indexOf(callees[a[index]!]!);
				c[index] = isFilledCell(c[index]!)
					? runtimeCell(c[index]!) ^ (1 << 29)
					: runtimeCell(c[index]!);
				break;
			case Op.FunctionValue: {
				const target = callees[a[index]!]!;
				if (
					target === symbol &&
					ir.kind === "closure" &&
					plan.moduleImage?.kind === "exportRegions"
				) {
					// A portable closure always has its actual callee, which owns the same definition.
					op[index] = Op.Invocation;
					a[index] = 1;
				} else a[index] = called.indexOf(target);
				break;
			}
			case Op.Call:
			case Op.ModuleInitialize:
			case Op.ModuleAssign:
				a[index] = called.indexOf(callees[a[index]!]!);
				break;
			// The runner finds any callee through its function object, so a guess about it
			// saves nothing.
			case Op.GuardedCallValue:
			case Op.GuardedCallMethod:
				op[index] = ir.op[index] === Op.GuardedCallValue ? Op.CallValue : Op.CallMethod;
				a[index] = ir.operands[b[index]!++]!;
				c[index]!--;
				break;
			case Op.GetNamed:
				c[index] = 0;
				break;
			case Op.Closure:
				a[index] = created.indexOf(familySymbol(id, role, ir.closures[a[index]!]!));
				c[index] = 0;
				break;
			case Op.MathCall:
				a[index] = names.indexOf(BUILTINS[a[index]!]!.name);
				break;
			case Op.Captures:
				a[index] = ir.vectors[a[index]!]!.length;
				break;
			case Op.CaptureRead:
				a[index] = b[index]!;
				c[index] = 0;
				break;
			case Op.CaptureStore: {
				const vector = ir.vectors[ir.a[ir.c[index]!]!]!;
				a[index] = vector.indexOf(ir.bindings[a[index]!]!);
				break;
			}
		}
	}

	const positions = module.positions(name);
	const { copied = [] } = positions;
	// A callback may be from a function further in, which only the record names then.
	const sources = copied.map((position) => created.indexOf(position.symbol));
	const imageReferences = plan.moduleImage?.references.map((symbol) =>
		created.indexOf(symbol),
	);

	const located = Uint8Array.from(op, (code) =>
		definesValue(code) && !isConstant(code) ? RegClass.general : RegClass.none,
	);
	const analysis = FamilyAnalysis.begin(ir, "portable");
	const live = analysis.liveness;
	const frame = frameSlots(ir, located, live);

	const out = new Writer();
	out.u32(0);
	out.u32(FAMILY_KINDS[ir.kind]);
	out.u32(ir.params);
	out.u32(ir.length);
	out.u32(ir.blocks);
	out.u32(frame.count);
	out.u32(ir.operands.length);
	out.u32(ir.constants.length);
	out.u32(called.entries.length);
	out.u32(created.entries.length);
	out.u32(names.entries.length);
	out.u32(ir.literals.length);
	out.u32(positionRow(positions, ir.entry) + 1);
	out.string(symbol);
	out.string(reported === symbol ? "" : reported);
	const rows = new Int32Array(ir.length);
	// A suspension reports the await it came from. The family's key leaves out where any
	// other operation that can't throw sits, so the record can't depend on it.
	for (let index = 0; index < ir.length; index++)
		if (mayThrow(ir.op[index]!) || ir.op[index] === Op.Suspend)
			rows[index] = positionRow(positions, ir.position[index]!) + 1;
	const table = encodePositions(positions);
	const definition = definitionRow(ir, {
		file: sourceFile(id),
		origin: module.origin(name),
		positionCount: positions.offsets.length,
		positions: 0,
		copied,
		moduleCells: countedCells(name, module.outline.moduleCells),
		...(inputs.moduleGraph ? { moduleRecords: inputs.moduleGraph.length } : {}),
		role,
		workerAliases: inputs.workerAliases,
		moduleImage: plan.moduleImage,
		getterRecipe: plan.getterRecipe,
		imageReferences,
		...(preciseRoots ? { preciseRoots: true } : {}),
		siteCount: 0,
		keyCount: 0,
	});
	// The table follows the row, which has no code of its own once a runner loads it.
	new DataView(definition.buffer).setInt32(
		DefinitionField.positions,
		definition.length,
		true,
	);
	// No address tells the runner which function a copied position comes from.
	for (const [row, source] of sources.entries())
		new DataView(definition.buffer).setBigInt64(
			definition.length - (copied.length - row) * COPIED_ROW_SIZE,
			BigInt(source),
			true,
		);
	out.u32(definition.length + table.length);
	const origin = out.length + DefinitionField.line;
	out.bytes(definition);
	out.bytes(table);
	out.bytes(op);
	out.i32s(a);
	out.i32s(b);
	out.i32s(c);
	out.i32s(rows);
	out.i32s(frame.of);
	out.i32s(ir.blockStart.subarray(0, ir.blocks + 1));
	out.i32s(ir.operands);
	for (const value of ir.constants) out.f64(value);
	for (const callee of called.entries) out.string(callee);
	for (const closure of created.entries) out.string(closure);
	for (const text of names.entries)
		out.string(text, isConstantPrivateName(text) ? PRIVATE_NAME_FLAG : 0);
	for (const literal of ir.literals) {
		out.u32(literal.length);
		for (const property of literal) {
			// The runner hands the kind to the runtime unchanged.
			out.u32(LiteralKind[property.kind]);
			out.string(property.name);
		}
	}
	if (preciseRoots) writePortableRoots(out, ir, located, live, frame);
	// The live ranges are in the buffer of the analysis until here.
	analysis.finish();
	const record = out.finish();
	new DataView(record.buffer).setUint32(0, record.length, true);
	lap("encode");
	return {
		name,
		symbol,
		record,
		origin,
		defines: [symbol],
		references: [...new Set([...called.entries, ...created.entries, reported])]
			.filter((reference) => reference !== symbol)
			.sort(),
	};
}

/** Whether an operation gives the same primitive whenever it runs. */
function isConstant(op: number): boolean {
	return op === Op.Number || op === Op.Boolean || op === Op.Null || op === Op.Undefined;
}

/** What tells one constant from another in a map, which holds -0 and 0 for the same number. */
function constantKey(ir: FamilyIr, index: number): number | string {
	if (ir.op[index] !== Op.Number) return `${ir.op[index]} ${ir.a[index]}`;
	const value = ir.constants[ir.a[index]!]!;
	return Object.is(value, -0) ? "-0" : value;
}

/** The slots of the `located` values, followed by one for each different constant. */
function frameSlots(ir: FamilyIr, located: Uint8Array, live: Liveness): FrameSlots {
	const { count, of } = assignSlots(
		live,
		(value) => located[value] !== RegClass.none,
		[],
	);
	const constants = new Map<number | string, number>();
	for (let index = 0; index < ir.length; index++) {
		if (!isConstant(ir.op[index]!)) continue;
		const key = constantKey(ir, index);
		let slot = constants.get(key);
		if (slot === undefined) constants.set(key, (slot = count + constants.size));
		of[index] = slot;
	}
	return { count: count + constants.size, of };
}

function writePortableRoots(
	out: Writer,
	ir: FamilyIr,
	located: Uint8Array,
	live: Liveness,
	slots: FrameSlots,
): void {
	const reads = Array.from({ length: ir.length }, (_, index) => 2 * index);
	const rows = exactRootCandidates(ir, located, liveRootCandidates(live, reads));
	const regions = new Map<number, number>();
	// `frameInputRoots` counts the words of a region in bytes.
	const elements = slots.count + PortableRoot.elements;
	let words = 0;
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index];
		const count = op === Op.Resume ? ir.a[index]! : outputRegionWords(ir, index);
		if (count === undefined) continue;
		regions.set(index, elements + 8 * words);
		words += count;
	}
	const aux = frameInputRoots(ir, new Set(reads), {
		args: slots.count + PortableRoot.arguments,
		env: slots.count + PortableRoot.captures,
		thisValue: slots.count + PortableRoot.thisValue,
		newTarget: slots.count + PortableRoot.newTarget,
		callee: slots.count + PortableRoot.callee,
		entryState: slots.count + PortableRoot.entryState,
		copiesSnapshot: true,
		region: (producer) => regions.get(producer)!,
	});
	for (const read of reads) {
		const values = rows.get(read)!;
		const inputs = aux.get(read)!;
		out.u32(values.length + inputs.size);
		for (const value of values) out.u32(slots.of[value]!);
		for (const root of inputs)
			out.u32(root < elements ? root : elements + (root - elements) / 8);
	}
}

/**
 * The length a record declares, so a reader can drop the padding its store adds,
 * or undefined when the bytes cannot hold a record of that length.
 */
export function portableRecordLength(bytes: Uint8Array): number | undefined {
	if (bytes.length < 4) return undefined;
	const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true);
	return length >= 4 && length <= bytes.length ? length : undefined;
}

/**
 * An image of `records`, which a runner validates completely before running any.
 * The runner's pack must match the policy used to lower these records.
 * Frames name files under `sourceRoot`, as `MalPocLaunch.source_root` describes.
 */
export function assembleImage(
	records: ReadonlyArray<Uint8Array>,
	sourceRoot: string,
	installers: ReadonlyArray<string>,
	mutablePrimordials: boolean,
	realms: boolean,
	assets?: Uint8Array,
): Uint8Array {
	const header = new Writer();
	header.bytes(encoder.encode(IMAGE_MAGIC));
	header.u32(PORTABLE_IMAGE_VERSION);
	header.u32(
		(mutablePrimordials ? PortableEngineFlag.mutablePrimordials : 0) |
			(realms ? PortableEngineFlag.realms : 0) |
			(assets === undefined ? 0 : PortableEngineFlag.assets),
	);
	header.u32(records.length);
	header.string(sourceRoot);
	header.u32(installers.length);
	for (const name of installers) header.string(name);
	const bytes = header.finish();

	let size = bytes.length + (assets?.length ?? 0);
	for (const record of records) size += record.length;
	const image = new Uint8Array(size);
	image.set(bytes);
	let at = bytes.length;
	if (assets !== undefined) {
		image.set(assets, at);
		at += assets.length;
	}
	for (const record of records) {
		image.set(record, at);
		at += record.length;
	}
	return image;
}

/** Aggregate the families and operations in an image the driver just published. */
export function portableImageCode(image: Uint8Array): {
	functionCount: number;
	instructionCount: number;
} {
	const bytes = new DataView(image.buffer, image.byteOffset, image.byteLength);
	const { functionCount, recordsOffset } = portableImageHeader(image);
	let offset = recordsOffset;
	let instructionCount = 0;
	for (let index = 0; index < functionCount; index++) {
		instructionCount += bytes.getUint32(offset + 16, true);
		offset += bytes.getUint32(offset, true);
	}
	return { functionCount, instructionCount };
}

const encoder = new TextEncoder();

class Writer {
	#bytes = new Uint8Array(1024);
	#view = new DataView(this.#bytes.buffer);
	#length = 0;

	u32(value: number): void {
		this.#reserve(4).setUint32(this.#length - 4, value, true);
	}

	f64(value: number): void {
		this.#reserve(8).setBigUint64(this.#length - 8, doubleBits(value), true);
	}

	i32s(values: Int32Array): void {
		const view = this.#reserve(values.length * 4);
		let at = this.#length - values.length * 4;
		for (const value of values) {
			view.setInt32(at, value, true);
			at += 4;
		}
	}

	bytes(bytes: Uint8Array): void {
		this.#reserve(bytes.length);
		this.#bytes.set(bytes, this.#length - bytes.length);
	}

	/** `flag` is a bit above any length, which only the names of a family can have. */
	string(text: string, flag = 0): void {
		const bytes = encoder.encode(text);
		this.u32(bytes.length + flag);
		this.bytes(bytes);
	}

	get length(): number {
		return this.#length;
	}

	finish(): Uint8Array {
		return this.#bytes.slice(0, this.#length);
	}

	#reserve(bytes: number): DataView {
		const needed = this.#length + bytes;
		if (needed > this.#bytes.length) {
			const grown = new Uint8Array(Math.max(needed, this.#bytes.length * 2));
			grown.set(this.#bytes.subarray(0, this.#length));
			this.#bytes = grown;
			this.#view = new DataView(grown.buffer);
		}
		this.#length = needed;
		return this.#view;
	}
}

/** Reads the installer names and the first family offset without decoding any plan. */
export function portableImageHeader(image: Uint8Array): {
	functionCount: number;
	mutablePrimordials: boolean;
	realms: boolean;
	installers: ReadonlyArray<string>;
	recordsOffset: number;
} {
	const bytes = new DataView(image.buffer, image.byteOffset, image.byteLength);
	const decoder = new TextDecoder();
	if (decoder.decode(image.subarray(0, IMAGE_MAGIC.length)) !== IMAGE_MAGIC)
		throw new Error("not a portable image");
	let offset = IMAGE_MAGIC.length;
	const word = () => {
		const value = bytes.getUint32(offset, true);
		offset += 4;
		return value;
	};
	if (word() !== PORTABLE_IMAGE_VERSION) throw new Error("an image of another version");
	const flags = word();
	if (
		flags &
		~(
			PortableEngineFlag.mutablePrimordials |
			PortableEngineFlag.realms |
			PortableEngineFlag.assets
		)
	)
		throw new Error("invalid image engine flags");
	const functionCount = word();
	const rootLength = word();
	offset += rootLength;
	const count = word();
	const installers: Array<string> = [];
	for (let index = 0; index < count; index++) {
		const length = word();
		const end = offset + length;
		if (end > image.byteLength) throw new RangeError("truncated installer table");
		installers.push(decoder.decode(image.subarray(offset, end)));
		offset = end;
	}
	if (flags & PortableEngineFlag.assets) {
		const size = word();
		offset += size;
		if (offset > image.byteLength) throw new RangeError("truncated asset table");
	}
	return {
		functionCount,
		mutablePrimordials: (flags & PortableEngineFlag.mutablePrimordials) !== 0,
		realms: (flags & PortableEngineFlag.realms) !== 0,
		installers,
		recordsOffset: offset,
	};
}
