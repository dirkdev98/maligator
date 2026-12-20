import { planFamily, sourceDiagnostic } from "./compile.ts";
import type { FamilyInputs } from "./facts.ts";
import { MATH_INTRINSICS, Op } from "./ir.ts";
import type { FamilyIr, LiteralProperty } from "./ir.ts";
import { stageTimer } from "./profile.ts";
import type { StageProfile } from "./profile.ts";
import type { AnalyzedModule } from "./source.ts";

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
 * All integers are little-endian; a string is a u32 byte length and UTF-8 bytes.
 *
 *     image   "MALIMAGE", u32 version, u32 family count, family records
 *     record  u32 byte length of the record, u32 kind (0 module body, 1 function),
 *             u32 parameters, u32 operations, u32 blocks, u32 operand entries,
 *             u32 numbers, u32 callees, u32 names, u32 literals, string symbol,
 *             u8 op[], i32 a[], i32 b[], i32 c[], i32 blockStart[blocks + 1],
 *             i32 operands[], f64 numbers[], string callees[], string names[],
 *             literals[]: u32 entries, then u32 kind and string name per entry
 *
 * Columns follow `FamilyIr`, except that `Call` indexes only the callees the family
 * calls and `MathCall` indexes `names` with the member of `Math` it calls. Callees are
 * symbols, which the runner resolves against the image's families when it loads it,
 * so a record stays valid wherever an edit moves the families around it. The entry
 * is the family whose symbol is `ENTRY_SYMBOL`.
 */
export const PORTABLE_IMAGE_VERSION = 1;

const IMAGE_MAGIC = "MALIMAGE";
const IMAGE_HEADER_SIZE = IMAGE_MAGIC.length + 8;

/** The order of `MalPocLiteralKind`, which the runner hands to the runtime unchanged. */
const LITERAL_KINDS: ReadonlyArray<LiteralProperty["kind"]> = [
	"data",
	"getter",
	"setter",
	"prototype",
];

/**
 * Operations a runner cannot execute yet: a closure needs a runtime function whose
 * entry runs its plan, and the pack can only create functions from definitions that
 * were linked into the executable.
 */
const CLOSURE_OPERATIONS: ReadonlySet<number> = new Set([
	Op.Closure,
	Op.Captures,
	Op.CaptureRead,
	Op.CaptureStore,
	Op.This,
]);

/**
 * Where a family that is or creates a closure reports it: the expression creating the
 * closure. A closure and its owner then name the same place, which the build reports
 * once, whichever of the two is emitted first.
 */
function closureSite(module: AnalyzedModule, ir: FamilyIr): number | undefined {
	if (ir.kind === "closure") {
		const owner = module.outline.families.find(
			(family) => family.name === ir.name,
		)?.owner;
		const creator = owner ? module.family(owner) : undefined;
		return (creator && creationOf(creator, ir.name)) ?? ir.position[0] ?? 0;
	}
	const created = creationOf(ir);
	if (created !== undefined) return created;
	for (let index = 0; index < ir.length; index++)
		if (CLOSURE_OPERATIONS.has(ir.op[index]!)) return ir.position[index];
	return undefined;
}

/** The position of the first `Closure` operation, or of the one creating `name`. */
function creationOf(ir: FamilyIr, name?: string): number | undefined {
	for (let index = 0; index < ir.length; index++) {
		if (ir.op[index] !== Op.Closure) continue;
		if (name === undefined || ir.closures[ir.a[index]!] === name)
			return ir.position[index];
	}
	return undefined;
}

export interface PortableFamily {
	readonly name: string;
	readonly symbol: string;
	/** The family's record, which an image holds verbatim. */
	readonly record: Uint8Array;
	readonly defines: ReadonlyArray<string>;
	/** Symbols of the families it calls, besides itself. */
	readonly references: ReadonlyArray<string>;
}

/** Encodes one family's plan as a portable record. */
export function emitPortableFamily(
	module: AnalyzedModule,
	name: string,
	inputs: FamilyInputs,
	profile?: StageProfile,
): PortableFamily {
	const { ir, symbol, callees } = planFamily(module, name, inputs, profile);
	const lap = stageTimer(profile);
	const closure = closureSite(module, ir);
	if (closure !== undefined)
		throw sourceDiagnostic(
			module,
			closure,
			"closures are not supported in portable images yet",
		);
	const a = Int32Array.from(ir.a.subarray(0, ir.length));
	const names = [...ir.names];
	const nameIndex = new Map(names.map((text, index) => [text, index]));
	const called: Array<string> = [];
	const calleeIndex = new Map<number, number>();
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (op === Op.ConstantRead)
			throw new Error(`${ir.name}: constant read v${index} reached encoding unresolved`);
		if (op === Op.Call) {
			let compact = calleeIndex.get(a[index]!);
			if (compact === undefined) {
				compact = called.length;
				calleeIndex.set(a[index]!, compact);
				called.push(callees[a[index]!]!);
			}
			a[index] = compact;
		} else if (op === Op.MathCall) {
			const member = MATH_INTRINSICS[a[index]!]!.name;
			let entry = nameIndex.get(member);
			if (entry === undefined) {
				entry = names.length;
				nameIndex.set(member, entry);
				names.push(member);
			}
			a[index] = entry;
		}
	}

	const out = new Writer();
	out.u32(0);
	out.u32(ir.kind === "module" ? 0 : 1);
	out.u32(ir.params);
	out.u32(ir.length);
	out.u32(ir.blocks);
	out.u32(ir.operands.length);
	out.u32(ir.constants.length);
	out.u32(called.length);
	out.u32(names.length);
	out.u32(ir.literals.length);
	out.string(symbol);
	out.bytes(ir.op.subarray(0, ir.length));
	out.i32s(a);
	out.i32s(ir.b.subarray(0, ir.length));
	out.i32s(ir.c.subarray(0, ir.length));
	out.i32s(ir.blockStart.subarray(0, ir.blocks + 1));
	out.i32s(ir.operands);
	for (const value of ir.constants) out.f64(value);
	for (const callee of called) out.string(callee);
	for (const text of names) out.string(text);
	for (const literal of ir.literals) {
		out.u32(literal.length);
		for (const property of literal) {
			out.u32(LITERAL_KINDS.indexOf(property.kind));
			out.string(property.name);
		}
	}
	const record = out.finish();
	new DataView(record.buffer).setUint32(0, record.length, true);
	lap("encode");
	return {
		name,
		symbol,
		record,
		defines: [symbol],
		references: called.filter((callee) => callee !== symbol).sort(),
	};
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

/** An image of `records`, which a runner validates completely before running any. */
export function assembleImage(records: ReadonlyArray<Uint8Array>): Uint8Array {
	let size = IMAGE_HEADER_SIZE;
	for (const record of records) size += record.length;
	const image = new Uint8Array(size);
	const view = new DataView(image.buffer);
	for (let index = 0; index < IMAGE_MAGIC.length; index++)
		image[index] = IMAGE_MAGIC.charCodeAt(index);
	view.setUint32(IMAGE_MAGIC.length, PORTABLE_IMAGE_VERSION, true);
	view.setUint32(IMAGE_MAGIC.length + 4, records.length, true);
	let at = IMAGE_HEADER_SIZE;
	for (const record of records) {
		image.set(record, at);
		at += record.length;
	}
	return image;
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
		this.#reserve(8).setFloat64(this.#length - 8, value, true);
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

	string(text: string): void {
		const bytes = encoder.encode(text);
		this.u32(bytes.length);
		this.bytes(bytes);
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
