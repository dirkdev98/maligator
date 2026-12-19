import { createCipheriv } from "node:crypto";
import * as a from "./arm64.ts";
import { type EncodedText, encodeText, type Layout } from "./layout.ts";
import {
	type ObjectRelocation,
	RELOC,
	SECTION_FLAGS,
	writeObject,
} from "./macho-object.ts";
import { encodeFunction, type Program } from "./program.ts";

/**
 * The three inputs of the publication image. `main.o` is fixed hand-assembled
 * code, `gen.o` holds the generated functions and `data.o` is the fixed pack that
 * brings the image to its target size.
 *
 * Generated code links in one of two forms. The prepared form carries final text
 * bytes with every internal branch resolved, so ld copies one atom and relocates
 * only helper calls. The relocatable form gives every function its own atom and
 * every call its own relocation, which is the work a conventional full link does.
 */

const MINIMUM_OS = [15, 0] as const;

/** `_gen_meta` layout: output template, function count, depth, then the offset table. */
export const META = {
	template: 0,
	templateBytes: 32,
	count: 32,
	depth: 36,
	table: 48,
} as const;

export const GENERATION_ID_BYTES = 16;

export function generationTemplate(id: string): Buffer {
	if (id.length !== GENERATION_ID_BYTES)
		throw new Error(`generation id '${id}' is not 16 bytes`);
	const template = Buffer.alloc(META.templateBytes);
	template.write(`gen=${id} sum=`, 0, "latin1");
	return template;
}

class Assembler {
	readonly #words: Array<number> = [];
	readonly #labels = new Map<string, number>();
	readonly #pending: Array<{
		at: number;
		label: string;
		encode: (from: number, to: number) => number;
	}> = [];
	readonly relocations: Array<ObjectRelocation> = [];

	get pc() {
		return this.#words.length * 4;
	}

	put(...words: Array<number>) {
		this.#words.push(...words);
	}

	label(name: string) {
		this.#labels.set(name, this.pc);
	}

	branch(label: string, encode: (from: number, to: number) => number) {
		this.#pending.push({ at: this.pc, label, encode });
		this.#words.push(0);
	}

	address(rd: number, symbol: string) {
		this.relocations.push({
			offset: this.pc,
			symbol,
			type: RELOC.page21,
			pcrel: true,
			length: 2,
		});
		this.put(a.adrp(rd, 0));
		this.relocations.push({
			offset: this.pc,
			symbol,
			type: RELOC.pageoff12,
			pcrel: false,
			length: 2,
		});
		this.put(a.addImm(rd, rd, 0, true));
	}

	callExternal(symbol: string) {
		this.relocations.push({
			offset: this.pc,
			symbol,
			type: RELOC.branch26,
			pcrel: true,
			length: 2,
		});
		this.put(a.BL_BASE);
	}

	finish(): Buffer {
		for (const { at, label, encode } of this.#pending) {
			const to = this.#labels.get(label);
			if (to === undefined) throw new Error(`undefined label ${label}`);
			this.#words[at / 4] = encode(at, to);
		}
		const out = Buffer.alloc(this.#words.length * 4);
		for (const [index, word] of this.#words.entries())
			out.writeUInt32LE(word >>> 0, index * 4);
		return out;
	}
}

/**
 * `main(argc, argv)`: `image [start [count [serve]]]` prints
 * `gen=<id> sum=<hex>` for the FNV-1a style fold of functions `start..start+count`
 * (indices modulo the function count). With a fourth argument it repeats the
 * computation for every byte read from stdin until EOF, which keeps an old
 * generation running and executing its code while a new one is published.
 */
export function mainObject(): Buffer {
	const m = new Assembler();
	const FRAME = 144;
	const BUFFER = 96;
	m.label("main");
	m.put(a.stpPre(29, 30, a.SP, -FRAME), a.movFromSp(29));
	for (let r = 19, at = 16; r <= 27; r += 2, at += 16) m.put(a.stp(r, r + 1, a.SP, at));
	m.put(a.movReg(19, 0), a.movReg(20, 1, true));
	m.address(24, "_gen_meta");
	m.address(26, "_gen_text_start");
	m.put(a.ldrImm(25, 24, META.count, false), a.movz(21, 0), a.movReg(22, 25));
	m.put(a.cmpImm(19, 2));
	m.branch("parsed", (f, t) => a.bCond(a.COND.lt, f, t));
	m.put(a.ldrImm(0, 20, 8));
	m.branch("parse", a.bl);
	m.put(a.movReg(21, 0), a.cmpImm(19, 3));
	m.branch("parsed", (f, t) => a.bCond(a.COND.lt, f, t));
	m.put(a.ldrImm(0, 20, 16));
	m.branch("parse", a.bl);
	m.put(a.movReg(22, 0));
	m.label("parsed");

	m.label("round");
	const offset = 0xcbf29ce484222325n;
	for (let shift = 0; shift < 64; shift += 16) {
		const part = Number((offset >> BigInt(shift)) & 0xffffn);
		m.put(
			shift === 0
				? a.movz(23, part, 0, true)
				: a.movk(23, part, shift as 16 | 32 | 48, true),
		);
	}
	m.put(a.movz(27, 0));
	m.label("loop");
	m.put(a.cmpReg(27, 22));
	m.branch("done", (f, t) => a.bCond(a.COND.hs, f, t));
	m.put(
		a.addReg(28, 21, 27),
		a.udiv(9, 28, 25),
		a.msub(28, 9, 25, 28),
		a.addImm(10, 24, META.table, true),
		a.ldrWordIndexed(10, 10, 28),
		a.addReg(10, 26, 10, 0, true),
		a.movz(0, 0x79b9),
		a.movk(0, 0x9e37, 16),
		a.eorReg(0, 28, 0),
		a.ldrImm(1, 24, META.depth, false),
		a.blr(10),
		a.eorReg(23, 23, 0, 0, true),
		a.movz(9, 0x01b3, 0, true),
		a.movk(9, 0x0100, 32, true),
		a.mul(23, 23, 9, true),
		a.addImm(27, 27, 1),
	);
	m.branch("loop", a.b);
	m.label("done");

	m.put(a.addImm(9, a.SP, BUFFER, true));
	m.put(
		a.ldp(10, 11, 24, 0),
		a.stp(10, 11, 9, 0),
		a.ldp(10, 11, 24, 16),
		a.stp(10, 11, 9, 16),
	);
	m.put(a.movReg(10, 23, true), a.movz(11, 0), a.addImm(13, 9, 25, true));
	m.label("hex");
	m.put(a.lsrImm(12, 10, 60, true), a.cmpImm(12, 10));
	m.branch("digit", (f, t) => a.bCond(a.COND.lo, f, t));
	m.put(a.addImm(12, 12, "a".charCodeAt(0) - 10));
	m.branch("store", a.b);
	m.label("digit");
	m.put(a.addImm(12, 12, "0".charCodeAt(0)));
	m.label("store");
	m.put(
		a.strbIndexed(12, 13, 11),
		a.lslImm64(10, 10, 4),
		a.addImm(11, 11, 1),
		a.cmpImm(11, 16),
	);
	m.branch("hex", (f, t) => a.bCond(a.COND.lo, f, t));
	m.put(a.movz(12, 10), a.strbImm(12, 9, 41));
	m.put(a.movz(0, 1), a.movReg(1, 9, true), a.movz(2, 42));
	m.callExternal("_write");

	m.put(a.cmpImm(19, 4));
	m.branch("exit", (f, t) => a.bCond(a.COND.lt, f, t));
	m.put(a.movz(0, 0), a.addImm(1, a.SP, BUFFER, true), a.movz(2, 1));
	m.callExternal("_read");
	m.put(a.cmpImm(0, 0, true));
	m.branch("exit", (f, t) => a.bCond(a.COND.le, f, t));
	m.branch("round", a.b);
	m.label("exit");
	m.put(a.movz(0, 0));
	for (let r = 19, at = 16; r <= 27; r += 2, at += 16) m.put(a.ldp(r, r + 1, a.SP, at));
	m.put(a.ldpPost(29, 30, a.SP, FRAME), a.RET);

	// parse(x0: decimal string) -> w0
	m.label("parse");
	m.put(a.movReg(9, 0, true), a.movz(0, 0), a.movz(11, 10));
	m.label("digitLoop");
	m.put(a.ldrbImm(10, 9, 0));
	m.branch("parsedNumber", (f, t) => a.cbz(10, f, t));
	m.put(
		a.subImm(10, 10, "0".charCodeAt(0)),
		a.madd(0, 0, 11, 10),
		a.addImm(9, 9, 1, true),
	);
	m.branch("digitLoop", a.b);
	m.label("parsedNumber");
	m.put(a.RET);

	const text = m.finish();
	return writeObject({
		sections: [
			{
				segment: "__TEXT",
				name: "__text",
				alignLog2: 2,
				flags: SECTION_FLAGS.pureInstructions,
				data: text,
				relocations: m.relocations,
			},
		],
		symbols: [
			{ name: "_main", section: 0, offset: 0, external: true },
			{ name: "_gen_meta", external: true },
			{ name: "_gen_text_start", external: true },
			{ name: "_write", external: true },
			{ name: "_read", external: true },
		],
		subsectionsViaSymbols: true,
		minimumOs: MINIMUM_OS,
	});
}

export type GeneratedForm = "prepared" | "relocatable";

function metaSection(program: Program, layout: Layout, id: string, form: GeneratedForm) {
	const meta = Buffer.alloc(META.table + 4 * program.count);
	generationTemplate(id).copy(meta, META.template);
	meta.writeUInt32LE(program.count, META.count);
	meta.writeUInt32LE(program.depth, META.depth);
	const relocations: Array<ObjectRelocation> = [];
	for (let i = 0; i < program.count; i++) {
		const at = META.table + 4 * i;
		if (form === "prepared") {
			meta.writeUInt32LE(layout.offsets[i]!, at);
		} else {
			relocations.push(
				{
					offset: at,
					symbol: "_gen_text_start",
					type: RELOC.subtractor,
					pcrel: false,
					length: 2,
				},
				{ offset: at, symbol: `_f${i}`, type: RELOC.unsigned, pcrel: false, length: 2 },
			);
		}
	}
	return { meta, relocations };
}

/**
 * The generated-code object of one generation. The prepared form takes the text
 * from `encoded` when the caller already encoded it without helper addresses.
 */
export function generatedObject(
	program: Program,
	layout: Layout,
	id: string,
	form: GeneratedForm,
	encoded: EncodedText = encodeText(program, layout, undefined),
): Buffer {
	const helperSymbol = (h: number) => program.helperNames[h]!;
	const relocations: Array<ObjectRelocation> = [];
	let text: Buffer;
	if (form === "prepared") {
		text = encoded.bytes;
		for (const site of encoded.helperSites) {
			relocations.push({
				offset: site.offset,
				symbol: helperSymbol(site.helper),
				type: RELOC.branch26,
				pcrel: true,
				length: 2,
			});
		}
		for (const veneer of encoded.veneerRelocations) {
			relocations.push({
				offset: veneer.offset,
				symbol: helperSymbol(veneer.helper),
				type: RELOC.branch26,
				pcrel: true,
				length: 2,
			});
		}
	} else {
		text = relocatableText(program, layout, relocations);
	}
	const { meta, relocations: metaRelocations } = metaSection(program, layout, id, form);
	const symbols = [
		{ name: "_gen_text_start", section: 0, offset: 0, external: true },
		{ name: "_gen_meta", section: 1, offset: 0, external: true },
		...program.helperNames.map((name) => ({ name, external: true })),
	];
	if (form === "relocatable") {
		for (let i = 0; i < program.count; i++) {
			symbols.push({
				name: `_f${i}`,
				section: 0,
				offset: layout.offsets[i]!,
				external: false,
			});
		}
		if (layout.island !== undefined) {
			symbols.push({
				name: "_gen_island",
				section: 0,
				offset: layout.island.offset,
				external: false,
			});
		}
		if (layout.end < layout.capacity) {
			symbols.push({
				name: "_gen_free",
				section: 0,
				offset: layout.end,
				external: false,
			});
		}
	}
	return writeObject({
		sections: [
			{
				segment: "__TEXT",
				name: "__text",
				alignLog2: 12,
				flags: SECTION_FLAGS.pureInstructions | SECTION_FLAGS.noDeadStrip,
				data: text,
				relocations,
			},
			{
				segment: "__TEXT",
				name: "__const",
				alignLog2: 4,
				flags: SECTION_FLAGS.noDeadStrip,
				data: meta,
				relocations: metaRelocations,
			},
		],
		symbols,
		subsectionsViaSymbols: form === "relocatable",
		minimumOs: MINIMUM_OS,
	});
}

/**
 * Text in which every call and helper branch is a relocation for ld to resolve.
 * ld adds range-extension islands itself here, so the layout's own veneers stay
 * unused padding.
 */
function relocatableText(
	program: Program,
	layout: Layout,
	relocations: Array<ObjectRelocation>,
): Buffer {
	const text = Buffer.alloc(layout.capacity);
	const call = (site: number, callee: number) => {
		relocations.push({
			offset: site,
			symbol: `_f${callee}`,
			type: RELOC.branch26,
			pcrel: true,
			length: 2,
		});
		return site;
	};
	const helper = (site: number, h: number) => {
		const symbol = program.helperNames[h]!;
		relocations.push({
			offset: site,
			symbol,
			type: RELOC.branch26,
			pcrel: true,
			length: 2,
		});
		return undefined;
	};
	for (let i = 0; i < program.count; i++) {
		encodeFunction(program, i, layout.offsets[i]!, text, call, helper);
	}
	return text;
}

/** Pseudo-random bytes, so the pack neither compresses nor deduplicates. */
export function packObject(bytes: number): Buffer {
	const cipher = createCipheriv(
		"aes-128-ctr",
		Buffer.alloc(16, 0x4d),
		Buffer.alloc(16, 0),
	);
	const data = Buffer.concat([cipher.update(Buffer.alloc(bytes)), cipher.final()]);
	return writeObject({
		sections: [
			{
				segment: "__TEXT",
				name: "__mal_js",
				alignLog2: 12,
				flags: SECTION_FLAGS.noDeadStrip,
				data,
			},
		],
		symbols: [{ name: "_gen_pack", section: 0, offset: 0, external: true }],
		subsectionsViaSymbols: false,
		minimumOs: MINIMUM_OS,
	});
}
