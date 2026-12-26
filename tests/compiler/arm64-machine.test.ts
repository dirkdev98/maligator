import { describe, expect, test } from "vitest";
import * as A from "../../src/compiler/arm64/assembler.ts";
import { Arm64Machine, roles } from "../../src/compiler/arm64/machine.ts";
import { BranchRange } from "../../src/compiler/machine.ts";
import type { Machine } from "../../src/compiler/machine.ts";

const { TAG, T1, VM, D1, D3, D4 } = roles;
/** The machine's scratch register for an aliased quotient. */
const SCRATCH = 17;

function words(emit: (machine: Machine) => void, far = false): Array<number> {
	const machine = new Arm64Machine(far, true);
	emit(machine);
	const { code } = machine.finish();
	const view = new DataView(code.buffer, code.byteOffset, code.byteLength);
	return Array.from({ length: code.length / 4 }, (_, index) =>
		view.getUint32(index * 4, true),
	);
}

/** A conditional branch that skips `count` instructions. */
const skip = (cond: A.Condition, count: number) =>
	(0x54000000 | ((count + 1) << 5) | cond) >>> 0;

/** The words before the label that `emit` branches to, which follows them at once. */
const before = (emit: (machine: Machine, to: number) => void, far = false) =>
	words((machine) => {
		const to = machine.label();
		emit(machine, to);
		machine.bind(to);
	}, far);

describe("moves", () => {
	test("a 64-bit or double move to itself takes no instruction", () => {
		expect(
			words((m) => {
				m.move64(3, 3);
				m.moveDouble(3, 3);
				m.addOffset64(3, 3, 0);
			}),
		).toEqual([]);
	});

	test("a 32-bit move to itself still clears the upper half", () => {
		expect(words((m) => m.move32(3, 3))).toEqual([A.movW(3, 3)]);
	});
});

describe("immediates", () => {
	test("compare up to the largest one, of either sign", () => {
		expect(before((m, to) => m.branch32Immediate("lt", 1, 4095, to))).toEqual([
			A.cmpWImm(1, 4095),
			skip(A.Cond.LT, 0),
		]);
		expect(before((m, to) => m.branch32Immediate("gt", 1, -4095, to))).toEqual([
			A.addsWImm(A.ZR, 1, 4095),
			skip(A.Cond.GT, 0),
		]);
		expect(before((m, to) => m.branch64Immediate("eq", 1, -1, to))).toEqual([
			A.cmnImm(1, 1),
			skip(A.Cond.EQ, 0),
		]);
	});

	test("a larger one is refused", () => {
		expect(() => before((m, to) => m.branch32Immediate("eq", 1, 4096, to))).toThrow(
			RangeError,
		);
		expect(() => words((m) => m.add64Immediate(1, 1, 4096))).toThrow(RangeError);
	});
});

describe("offsets", () => {
	test("the frame is addressed directly up to 32760 bytes and in two steps beyond", () => {
		expect(words((m) => m.loadFrame(1, 32760))).toEqual([A.ldr(1, A.SP, 32760)]);
		const far = 32768 + 8;
		const accesses = [
			[words((m) => m.loadFrame(1, far)), A.ldr],
			[words((m) => m.storeFrameDouble(1, far)), A.strD],
		] as const;
		for (const [code, access] of accesses) {
			expect(code).toHaveLength(2);
			const [address, memory] = code;
			const base = address! & 31;
			const high = (address! & (1 << 22)) !== 0;
			const immediate = (address! >>> 10) & 0xfff;
			const offset = ((memory! >>> 10) & 0xfff) * 8;
			expect(base).not.toBe(A.SP);
			expect(address).toBe((high ? A.addImmHigh : A.addImm)(base, A.SP, immediate));
			expect(memory).toBe(access(1, base, offset));
			expect(immediate * (high ? 4096 : 1) + offset).toBe(far);
		}
	});

	test("an address leaves out the half of its offset that is zero", () => {
		expect(words((m) => m.addOffset64(1, 2, 4095))).toEqual([A.addImm(1, 2, 4095)]);
		expect(words((m) => m.addOffset64(1, 2, 4096))).toEqual([A.addImmHigh(1, 2, 1)]);
		const both = words((m) => m.addOffset64(1, 2, 4097));
		const intermediate = both[0]! & 31;
		expect(intermediate).not.toBe(A.SP);
		expect([
			[A.addImmHigh(intermediate, 2, 1), A.addImm(1, intermediate, 1)],
			[A.addImm(intermediate, 2, 1), A.addImmHigh(1, intermediate, 1)],
		]).toContainEqual(both);
		expect(words((m) => m.addOffset64(1, 2, 0))).toEqual([A.mov(1, 2)]);
	});

	test("an offset below the base or off its scale takes the unscaled form", () => {
		expect(words((m) => m.load64(1, 2, -8))).toEqual([A.ldur(1, 2, -8)]);
		expect(words((m) => m.store32(1, 2, 6))).toEqual([A.sturW(1, 2, 6)]);
	});
});

describe("branches", () => {
	test("a machine for far branches reaches any label but a near one through B", () => {
		expect(before((m, to) => m.branch64("eq", 1, 2, to), true)).toEqual([
			A.cmp(1, 2),
			skip(A.Cond.NE, 1),
			0x14000001,
		]);
		expect(before((m, to) => m.branch64("eq", 1, 2, m.near(to)), true)).toEqual([
			A.cmp(1, 2),
			skip(A.Cond.EQ, 0),
		]);
	});

	test("a conditional branch out of reach asks for that machine", () => {
		const body = (m: Machine) => {
			const end = m.label();
			m.branchZero32(1, true, end);
			for (let index = 0; index < 2 ** 18; index++) m.move32(1, 1);
			m.bind(end);
		};
		expect(() => words(body)).toThrow(BranchRange);
		expect(words(body, true)).toHaveLength(2 ** 18 + 2);
	});

	test("only the sign bit is tested for a label that isn't near", () => {
		expect(before((m, to) => m.branchBit(1, 31, true, to))).toEqual([
			A.cmpWImm(1, 0),
			skip(A.Cond.MI, 0),
		]);
		expect(() => before((m, to) => m.branchBit(1, 30, true, to))).toThrow(RangeError);
	});
});

describe("a destination that is an operand", () => {
	test("a constant compares with a register that gave itself up as the temporary", () => {
		const code = before((m, to) => m.branch64Constant("eq", 1, 2n, 1, to));
		const constant = code[0]! & 31;
		expect(constant).not.toBe(1);
		expect(constant).not.toBe(A.ZR);
		expect([
			[A.movz(constant, 2, 0), A.cmp(1, constant), skip(A.Cond.EQ, 0)],
			[A.movz(constant, 2, 0), A.cmp(constant, 1), skip(A.Cond.EQ, 0)],
		]).toContainEqual(code);
	});

	test("a remainder by a constant reads the dividend after its quotient", () => {
		const own = words((m) => m.remainder64Constant(1, 1, 10n));
		const other = words((m) => m.remainder64Constant(2, 1, 10n));
		expect(own.at(-1)).toBe(A.msub(1, SCRATCH, T1, 1));
		expect(other.at(-1)).toBe(A.msub(2, 2, T1, 1));
	});

	test("a pointer that replaces its base is loaded first", () => {
		const code = words((m) => m.embeddedOrPointer(1, 1, 16, 2, 0, 3));
		const compare = code.indexOf(A.cmpWImm(2, 0));
		const load = code.indexOf(A.ldr(3, 1, 16));
		const address = code.indexOf(A.addImm(1, 1, 16));
		const select = code.indexOf(A.csel(1, 1, 3, A.Cond.EQ));
		for (const at of [compare, load, address, select])
			expect(at).toBeGreaterThanOrEqual(0);
		expect(load).toBeLessThan(address);
		expect(compare).toBeLessThan(select);
		expect(address).toBeLessThan(select);
	});

	test("rounding in place keeps the operand until its sign is read", () => {
		const own = words((m) => m.round("round", 2, 2));
		expect(own).toContain(A.fcmpZero(2));
		expect(own.slice(0, 2)).toEqual([A.frintm(D3, 2), A.fsub(D1, 2, D3)]);
		expect(own.at(-1)).toBe(A.fmovD(2, D3));
		expect(own).toContain(A.fadd(D3, D3, D4));
	});

	test("a boolean's temporary may hold the value it compares with", () => {
		expect(words((m) => m.boolean(1, "eq", 64, 1, TAG, TAG)).slice(0, 2)).toEqual([
			A.cmp(1, TAG),
			A.cset(TAG, A.Cond.EQ),
		]);
	});
});

test("a constant is stored through the zero register when it is 0", () => {
	expect(words((m) => m.storeConstant32(0, VM, 8))).toEqual([A.strW(A.ZR, VM, 8)]);
	expect(words((m) => m.storeWithConstant32(1, 0, VM, 8))).toEqual([
		A.stpW(1, A.ZR, VM, 8),
	]);
});
