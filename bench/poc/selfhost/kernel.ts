/**
 * The encoder batch the self-hosting probe compiles: the PoC's A64 encoder and
 * Mach-O object writer over one pseudo-random function per instruction count, the
 * same draw as `bench/poc/native-host/encode.ts`, so both produce the same objects
 * for the same sizes. It keeps to the real `src/compiler` sources and leaves input,
 * hashing and output to the host entry, so a construct the new compiler rejects in
 * this module or below belongs to the kernel rather than to host services.
 */
import {
	addImm,
	addsW,
	asr,
	Assembler,
	cmnImm,
	cmp,
	Cond,
	cset,
	FP,
	ldpPost,
	ldr,
	LR,
	movSp,
	RET,
	SP,
	smull,
	stpPre,
	str,
	subImm,
	tstByte,
} from "../../../src/compiler/arm64/assembler.ts";
import { writeObject } from "../../../src/compiler/macho.ts";

// NaN-boxing tags of the shape the code generator materializes for value constants.
const CONSTANTS = [
	0xfff9000000000000n,
	0xfffa000000000000n,
	0xfffb000000000001n,
	0x0000000000000000n,
	0x7ff8000000000000n,
	0x0001000000000002n,
];
const HELPERS = Array.from({ length: 48 }, (_, index) => `_mal_poc_helper_${index}`);

export function encodeFunction(index: number, words: number): Uint8Array {
	let state = (Math.imul(index + 1, 0x9e3779b1) ^ 0x5bd1e995) >>> 0;
	const next = () => {
		state ^= state << 13;
		state >>>= 0;
		state ^= state >>> 17;
		state ^= state << 5;
		state >>>= 0;
		return state;
	};
	const asm = new Assembler();
	asm.emit(stpPre(FP, LR, SP, -16));
	asm.emit(movSp(FP, SP));
	asm.emit(subImm(SP, SP, 64));
	// Forward branches target `pending`, bound a few instructions later; backward
	// branches target the last bound label, so every displacement stays local.
	let pending = asm.label();
	let previous = -1;
	let bindAt = 8;
	while (asm.offset < words * 4) {
		const draw = next();
		const reg = draw & 15;
		const other = (draw >>> 4) & 15;
		switch ((draw >>> 8) % 12) {
			case 0:
				asm.emit(ldr(reg, SP, ((draw >>> 12) & 7) * 8));
				break;
			case 1:
				asm.emit(str(reg, SP, ((draw >>> 12) & 7) * 8));
				break;
			case 2:
				asm.emit(addImm(reg, other, (draw >>> 12) & 0xfff));
				break;
			case 3:
				asm.emit(asr(16, reg, 48));
				asm.emit(cmnImm(16, 7));
				asm.bcond(Cond.NE, pending);
				break;
			case 4:
				asm.movConstant(reg, CONSTANTS[(draw >>> 12) % CONSTANTS.length]!);
				break;
			case 5:
				asm.movInt32(reg, (draw | 0) >> ((draw >>> 12) & 15));
				break;
			case 6:
				asm.bl(HELPERS[(draw >>> 12) % HELPERS.length]!);
				break;
			case 7:
				asm.address(reg, HELPERS[(draw >>> 12) % HELPERS.length]!);
				break;
			case 8:
				asm.emit(addsW(reg, other, 9));
				asm.emit(smull(other, reg, 10));
				break;
			case 9:
				asm.emit(cmp(reg, other));
				asm.bcond(Cond.LT, pending);
				break;
			case 10:
				if (previous >= 0) asm.b(previous);
				else asm.cbzW(reg, pending);
				break;
			default:
				asm.emit(cset(reg, Cond.GE));
				asm.emit(tstByte(reg));
				break;
		}
		if (asm.offset >= bindAt * 4) {
			asm.bind(pending);
			previous = pending;
			pending = asm.label();
			bindAt = asm.offset / 4 + 4 + (draw >>> 28);
		}
	}
	asm.bind(pending);
	asm.emit(movSp(SP, FP));
	asm.emit(ldpPost(FP, LR, SP, 16));
	asm.emit(RET);
	const { code, relocations } = asm.finish();
	return writeObject({
		text: { segment: "__TEXT", name: "__text", bytes: code, relocations },
		symbols: [{ name: `_mal_poc_f${index}`, section: "text", offset: 0 }],
		minimumOs: "15.0",
		sdk: "26.0",
	}).bytes;
}

/** Encodes functions `first` up to `end` of `sizes`, one object each, in order. */
export function encodeBatch(
	sizes: ReadonlyArray<number>,
	first: number,
	end: number,
): Array<Uint8Array> {
	const objects: Array<Uint8Array> = [];
	for (let index = first; index < end; index++)
		objects.push(encodeFunction(index, sizes[index]!));
	return objects;
}
