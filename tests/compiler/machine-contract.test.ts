import { expect, test } from "vitest";
import {
	ARRAY_CLASS,
	BIGINT_CLASS,
	boxNumber,
	CALLABLE_CLASS,
	INT32_CLASS,
	OBJECT_CLASS,
	STRING_CLASS,
	SYMBOL_CLASS,
	Value,
} from "../../src/compiler/abi.ts";
import type { Relocation } from "../../src/compiler/arm64/assembler.ts";
import { Arm64Machine, roles as arm64Roles } from "../../src/compiler/arm64/machine.ts";
import type {
	DoubleRelation,
	Logical,
	Machine,
	Relation,
	Roles,
	Rounding,
	Shift,
	SwappedKind,
} from "../../src/compiler/machine.ts";
import { FIXED_ELEMENTS, Reach } from "../../src/compiler/machine.ts";
import type { X64Relocation } from "../../src/compiler/x64/assembler.ts";
import { roles as x64Roles, X64Machine } from "../../src/compiler/x64/machine.ts";
import { executeProbes, PROBE_VM, registers } from "./machine-contract-harness.ts";
import type { Architecture, Probe, Word } from "./machine-contract-harness.ts";

const encoded = new DataView(new ArrayBuffer(8));
function bits(value: number): bigint {
	encoded.setFloat64(0, value, true);
	return encoded.getBigUint64(0, true);
}

function double(value: number): Word {
	return Number.isNaN(value) ? "nan" : bits(value);
}

const BOXED_CLASSES = [
	INT32_CLASS,
	STRING_CLASS,
	SYMBOL_CLASS,
	BIGINT_CLASS,
	OBJECT_CLASS,
	ARRAY_CLASS,
	CALLABLE_CLASS,
];

const TAKEN_CLASSES = [
	STRING_CLASS,
	BIGINT_CLASS,
	OBJECT_CLASS,
	ARRAY_CLASS,
	CALLABLE_CLASS,
];

const tagged = (value: number) => 0xfedc_ba98_0000_0000n | BigInt(value >>> 0);
const u32 = (value: bigint) => BigInt.asUintN(32, value);
const i32 = (value: bigint) => BigInt.asIntN(32, value);
const i64 = (value: bigint) => BigInt.asIntN(64, value);

type Values = ReadonlyArray<readonly [number, Word]>;
type Registers = ReadonlyArray<number>;
type Emit = (m: Machine<Relocation | X64Relocation>) => void;

interface Clobbers {
	readonly registers: Registers;
	/** The ones that an operand may be in, or a destination. */
	readonly operands?: Registers;
	readonly to?: Registers;
	/** What holds a promised value after the operation, though it is listed. */
	readonly keeps?: Values;
}

interface Target {
	readonly arch: Architecture;
	readonly machine: () => Machine<Relocation | X64Relocation>;
	readonly roles: Roles;
	/** Registers that no operation lists. */
	readonly left: number;
	readonly right: number;
	readonly dest: number;
	readonly marker: number;
	readonly skip: Registers;
	/** The double registers that operands are in, by the number that a probe gives them. */
	readonly doubleOperand: (name: number) => number;
}

const X64: Target = {
	arch: "x64",
	machine: () => new X64Machine(),
	roles: x64Roles,
	left: x64Roles.CELL,
	right: x64Roles.ROW,
	dest: 3,
	marker: x64Roles.LOADED,
	skip: [4, 14 + 16, 15 + 16],
	doubleOperand: (name) => name,
};

/** Operands in registers that hold values between operations, which other encodings name. */
const X64_ALLOCATED: Target = {
	...X64,
	left: 12,
	right: 15,
	dest: 14,
	doubleOperand: (name) => (name < 7 ? name + 5 : 4),
};

const ARM64: Target = {
	arch: "arm64",
	machine: () => new Arm64Machine(Reach.short, true),
	roles: arm64Roles,
	left: 7,
	right: 8,
	dest: 13,
	marker: 24,
	skip: [17, 18, 30, 31 + 30, 31 + 31],
	doubleOperand: (name) => name,
};

/** Without the instruction for ToInt32, which the first ARMv8 processors don't have. */
const ARM64_BASELINE: Target = {
	...ARM64,
	machine: () => new Arm64Machine(Reach.short, false),
};

function contract(target: Target) {
	const { gp, fp } = registers(target.arch);
	const { left, right, dest, marker, roles, doubleOperand: operand } = target;
	const [d0, d1, d2, d3] = [operand(0), operand(1), operand(2), operand(3)];
	const { TAG: tag, T1: count, RET: result, T2: quotient, DIVIDEND: dividend } = roles;
	const argument2 = roles.ARGS[2];
	const arm = target.arch === "arm64";
	const probes: Array<Probe> = [];
	const skipped = new Set<string>();
	const operationOf = (name: string) => name.split(" ", 1)[0]!;

	function add(
		name: string,
		inputs: Values,
		outputs: Values,
		clobbers: Registers | Clobbers,
		emit: Emit,
		initialMemory: ReadonlyMap<number, bigint> = new Map(),
		memory: ReadonlyMap<number, Word> = new Map(),
	): void {
		const {
			registers,
			operands = [],
			to = [],
			keeps = [],
		}: Clobbers = "registers" in clobbers ? clobbers : { registers: clobbers };
		const isRefused = (values: Values, allowed: Registers) =>
			values.some(
				([register]) => registers.includes(register) && !allowed.includes(register),
			);
		if (isRefused(inputs, operands) || isRefused(outputs, to)) {
			skipped.add(operationOf(name));
			return;
		}
		const input: Array<Word> = Array.from({ length: gp + fp }, (_, register) =>
			register < gp
				? 0x7654_3210_0000_0000n | BigInt(register + 1)
				: bits(register + 0.125),
		);
		input[roles.VM] = PROBE_VM;
		for (const [register, value] of inputs) input[register] = value;
		const output: Array<Word | undefined> = [...input];
		for (const register of [...target.skip, ...registers]) output[register] = undefined;
		for (const [register, value] of [...outputs, ...keeps]) output[register] = value;
		const m = target.machine();
		emit(m);
		m.returnFromShared();
		probes.push({
			name,
			code: m.finish(),
			input,
			output,
			memory,
			initialMemory,
		});
	}

	function branch(
		name: string,
		inputs: Values,
		taken: boolean,
		clobbers: Registers | Clobbers,
		emit: (m: Machine<Relocation | X64Relocation>, exit: number) => void,
		outputs: Values = [],
	): void {
		add(
			name,
			[...inputs, [marker, 0n]],
			[...outputs, [marker, taken ? 1n : 0n]],
			clobbers,
			(m) => {
				const yes = m.label();
				const done = m.label();
				emit(m, m.near(yes));
				m.jump(done);
				m.bind(yes);
				m.constant64(marker, 1n);
				m.bind(done);
			},
		);
	}

	const integers = [
		[dest, left, right],
		[left, left, right],
		[right, left, right],
		[dest, left, left],
		[left, left, left],
		[count, count, right],
		[right, count, right],
		[count, left, count],
		[tag, count, tag],
		[count, count, tag],
		[dest, tag, count],
		[dest, result, quotient],
		[dest, quotient, result],
		[quotient, result, quotient],
		[quotient, result, count],
		[result, result, count],
		[quotient, dividend, count],
		[result, dividend, right],
	] as const;
	const fpOverlaps = [
		[4, 0, 1],
		[0, 0, 1],
		[1, 0, 1],
		[4, 0, 0],
		[0, 0, 0],
		[3, 3, 1],
	] as const;
	const floatPairs = [
		[7.25, 2.5],
		[-2.5, 0],
		[0, -0],
		[-0, 0],
		[-0, -0],
		[NaN, 1],
		[1, NaN],
		[Infinity, -Infinity],
		[Number.MIN_VALUE, -Number.MIN_VALUE],
	] as const;
	const ints = [
		[tagged(-14), tagged(3)],
		[tagged(-0x80000000), tagged(-1)],
		[tagged(0x7fffffff), tagged(1)],
		[0x8000_0000_0000_0000n, -1n],
		[0x7fff_ffff_ffff_ffffn, 33n],
		[tagged(17), tagged(32)],
	] as const;

	for (const [out, a, b] of integers)
		for (const [x, y] of ints) {
			const p = a === b ? x : y;
			const inputs: Values = [
				[a, x],
				[b, p],
			];
			const desc = `${out},${a},${b} ${x},${p}`;
			const binary = (
				name: string,
				value: Word,
				emit: Emit,
				clobbers: Registers | Clobbers = [],
			) => add(`${name} ${desc}`, inputs, [[out, value]], clobbers, emit);
			binary("add64", x + p, (m) => m.add64(out, a, b));
			binary("sub64", x - p, (m) => m.sub64(out, a, b));
			binary("multiply64", x * p, (m) => m.multiply64(out, a, b));
			binary("and32", u32(x & p), (m) => m.and32(out, a, b));
			binary("or32", u32(x | p), (m) => m.or32(out, a, b));
			binary("xor32", u32(x ^ p), (m) => m.xor32(out, a, b));
			if (out !== b) binary("xor64", x ^ p, (m) => m.xor64(out, a, b));
			for (const by of [16, 32, 48])
				binary(
					`xorRotated64 ${by}`,
					x ^ ((BigInt.asUintN(64, p) >> BigInt(by)) | (p << BigInt(64 - by))),
					(m) => m.xorRotated64(out, a, b, by),
					[tag],
				);
			for (const by of [1, 13, 31]) {
				const amount = BigInt(by);
				binary(
					`rotateRight32 of two ${by}`,
					u32((u32(p) >> amount) | (u32(x) << (32n - amount))),
					(m) => m.rotateRight32(out, a, b, by),
					[tag],
				);
				for (const [kind, shifted] of [
					["left", p << amount],
					["right", i32(p) >> amount],
					["rightUnsigned", u32(p) >> amount],
				] satisfies Array<[Shift, bigint]>)
					for (const [op, value] of [
						["and", x & shifted],
						["or", x | shifted],
						["xor", x ^ shifted],
					] satisfies Array<[Logical, bigint]>)
						binary(
							`logicalShifted32 ${op} ${kind} ${by}`,
							u32(value),
							(m) => m.logicalShifted32(op, out, a, b, kind, by),
							[tag],
						);
			}
			binary("add64Index", x + u32(p), (m) => m.add64Index(out, a, b), [tag]);
			for (const [op, sign] of [
				["add", 1n],
				["sub", -1n],
			] as const)
				for (const [signed, half] of [
					[true, i32(p)],
					[false, u32(p)],
				] as const)
					binary(
						`arithmeticExtended64 ${op} ${signed}`,
						x + sign * half,
						(m) => m.arithmeticExtended64(op, out, a, b, signed),
						[tag],
					);
			const rest = i32(x) - i32(p);
			if (out !== b)
				binary("sub32OrZero", rest < 0n ? 0n : u32(rest), (m) =>
					m.sub32OrZero(out, a, b),
				);
			for (const shift of [0, 1, 3, 4, 7])
				binary(
					`add64Shifted ${shift}`,
					x + (p << BigInt(shift)),
					(m) => m.add64Shifted(out, a, b, shift),
					{
						registers: shift > 3 ? [tag] : [],
						operands: a === tag && out !== tag && b !== tag ? [tag] : [],
					},
				);
			for (const kind of ["left", "right", "rightUnsigned"] as const) {
				const distance = u32(p) & 31n;
				const shifted =
					kind === "left"
						? x << distance
						: kind === "right"
							? i32(x) >> distance
							: u32(x) >> distance;
				binary(
					`shift32 ${kind}`,
					u32(shifted),
					(m) => m.shift32(kind, out, a, b),
					b === count ? [tag] : [tag, count],
				);
			}
			const divided: Clobbers = {
				registers: [quotient, result, argument2],
				operands: a === result && b !== result ? [result] : [],
				to: [quotient, result, argument2],
				keeps: a === dividend && out !== a ? [[a, x]] : [],
			};
			if (i32(p) !== 0n)
				binary(
					"remainder32",
					u32(i32(x) % i32(p)),
					(m) => m.remainder32(out, a, b),
					divided,
				);
			if (i64(p) !== 0n)
				binary("remainder64", i64(x) % i64(p), (m) => m.remainder64(out, a, b), divided);
			for (const [op, exact] of [
				["add32", i32(x) + i32(p)],
				["sub32", i32(x) - i32(p)],
				["multiply32", i32(x) * i32(p)],
			] as const) {
				const overflow = i32(exact) !== exact;
				const value =
					op === "multiply32" && (overflow || exact < 0n) ? { low32: exact } : u32(exact);
				binary(op, value, (m) => m[op](out, a, b));
				const wraps = op !== "multiply32";
				if (wraps ? op === "sub32" && out === b : out === a || out === b) continue;
				branch(
					`${op} checked ${desc}`,
					inputs,
					overflow,
					overflow && !wraps ? [out] : [],
					(m, exit) => m[op](out, a, b, exit),
					overflow && !wraps ? [] : [[out, value]],
				);
			}
		}

	for (const [out, a, b] of fpOverlaps.map(
		([out, a, b]) => [operand(out), operand(a), operand(b)] as const,
	))
		for (const [x, y] of floatPairs) {
			const p = a === b ? x : y;
			for (const [op, value] of [
				["addDouble", x + p],
				["subDouble", x - p],
				["multiplyDouble", x * p],
				["divideDouble", x / p],
				["minDouble", Math.min(x, p)],
				["maxDouble", Math.max(x, p)],
			] as const) {
				add(
					`${op} ${out},${a},${b} ${bits(x)},${bits(p)}`,
					[
						[gp + a, bits(x)],
						[gp + b, bits(p)],
					],
					[[gp + out, double(value)]],
					[],
					(m) => m[op](out, a, b),
				);
			}
		}

	const floats = [
		NaN,
		Infinity,
		-Infinity,
		0,
		-0,
		Number.MIN_VALUE,
		-Number.MIN_VALUE,
		-2.5000000000000004,
		-2.5,
		-0.5,
		-0.49999999999999994,
		0.49999999999999994,
		0.5,
		1.5,
		2.5,
		254.5,
		255.5,
		-(2 ** 31),
		2 ** 31 - 1,
		2 ** 31,
		2 ** 52 - 0.5,
		2 ** 53,
		-(2 ** 63),
		2 ** 63,
		2 ** 63 + 2048,
		-(2 ** 63 + 2048),
		2 ** 83 + 2 ** 31,
		2 ** 84 + 2 ** 32,
	];
	for (const x of floats) {
		for (const [out, a] of (
			[
				[4, 3],
				[3, 3],
				[0, 0],
				[1, 4],
				[2, 0],
				[7, 6],
			] as const
		).map(([out, a]) => [operand(out), operand(a)] as const)) {
			for (const kind of ["floor", "ceil", "trunc", "round"] satisfies Array<Rounding>) {
				add(
					`round ${kind} ${out},${a} of ${bits(x)}`,
					[[gp + a, bits(x)]],
					[[gp + out, double(Math[kind](x))]],
					[tag, gp + 1, gp + 3, gp + 4],
					(m) => m.round(kind, out, a),
				);
			}
			for (const [op, value] of [
				["negateDouble", -x],
				["absDouble", Math.abs(x)],
				["sqrtDouble", Math.sqrt(x)],
				["roundToSingle", Math.fround(x)],
			] as const)
				add(
					`${op} ${out},${a} of ${bits(x)}`,
					[[gp + a, bits(x)]],
					[[gp + out, double(value)]],
					[],
					(m) => m[op](out, a),
				);
		}
		for (const out of [dest, tag, count]) {
			for (const from of [d0, d3]) {
				const single = new DataView(new ArrayBuffer(4));
				single.setFloat32(0, x);
				if (!Number.isNaN(x))
					add(
						`doubleToSingleBits ${out},${from} of ${bits(x)}`,
						[[gp + from, bits(x)]],
						[[out, BigInt(single.getUint32(0))]],
						{ registers: [gp + 3], operands: [gp + 3] },
						(m) => m.doubleToSingleBits(out, from),
					);
				add(
					`singleBitsToDouble ${from},${out} of ${bits(x)}`,
					[[out, 0xffff_ffff_0000_0000n | BigInt(single.getUint32(0))]],
					[[gp + from, double(Math.fround(x))]],
					[],
					(m) => m.singleBitsToDouble(from, out),
				);
				add(
					`bitsToDouble ${from},${out} of ${bits(x)}`,
					[[out, bits(x)]],
					[[gp + from, double(x)]],
					[],
					(m) => m.bitsToDouble(from, out),
				);
			}
			add(
				`toInt32 ${out} of ${bits(x)}`,
				[[gp + d3, bits(x)]],
				[[out, u32(BigInt(x | 0))]],
				{ registers: [tag, count, gp, gp + 1], to: [count] },
				(m) => m.toInt32(out, d3),
			);
			const exact = Number.isInteger(x) && x >= -(2 ** 63) && x < 2 ** 63;
			branch(
				`toInt64Exact ${out} of ${bits(x)}`,
				[[gp + d0, bits(x)]],
				!exact,
				exact ? [tag, gp + 3] : [tag, gp + 3, out],
				(m, fail) => m.toInt64Exact(out, d0, fail),
				exact ? [[out, BigInt(x)]] : [],
			);
			const clamped = new Uint8ClampedArray([x])[0]!;
			add(
				`clampToUint8 ${out} of ${bits(x)}`,
				[[gp + d3, bits(x)]],
				[[out, BigInt(clamped)]],
				[tag],
				(m) => m.clampToUint8(out, d3),
			);
			add(
				`box ${out} of ${bits(x)}`,
				[[gp + d0, bits(x)]],
				[[out, boxNumber(x)]],
				[tag],
				(m) => m.box(out, d0),
			);
		}
	}

	for (const rawNaN of [0x7ff8_1234_5678_9abcn, 0xfff0_0000_0000_0012n])
		add(
			`box canonicalizes NaN ${rawNaN.toString(16)}`,
			[[gp + d2, rawNaN]],
			[[dest, Value.nan]],
			[tag],
			(m) => m.box(dest, d2),
		);

	const words = [
		0n,
		1n,
		-1n,
		0x7fff_ffffn,
		0x8000_0000n,
		0xffff_ffffn,
		tagged(0),
		tagged(-3),
		0x8000_0000_0000_0000n,
		0x7fff_ffff_ffff_ffffn,
		-0x7fff_fff9n,
		14n,
		-1000n,
	];
	for (const [out, a] of [
		[dest, left],
		[left, left],
		[tag, left],
		[dest, tag],
		[tag, tag],
		[dest, count],
		[count, result],
		[quotient, result],
		[quotient, dividend],
		[result, dividend],
	]) {
		for (const x of words) {
			const input: Values = [[a!, x]];
			const cx = `${out},${a} of ${x}`;
			const to = out!;
			const from = a!;
			const unary = (
				name: string,
				value: Word,
				emit: Emit,
				clobbers: Registers | Clobbers = [],
			) => add(`${name} ${cx}`, input, [[to, value]], clobbers, emit);
			unary("move32", u32(x), (m) => m.move32(to, from));
			unary("move64", x, (m) => m.move64(to, from));
			unary("signExtend64", i32(x), (m) => m.signExtend64(to, from));
			unary("zero", 0n, (m) => m.zero(to));
			unary("constant32", u32(x), (m) => m.constant32(to, Number(i32(x))));
			unary("constant64", x, (m) => m.constant64(to, x));
			unary("not32", u32(~x), (m) => m.not32(to, from));
			unary("negate32", u32(-x), (m) => m.negate32(to, from));
			unary("negate64", -x, (m) => m.negate64(to, from));
			const min = i32(x) === -0x8000_0000n;
			branch(
				`negate32 checked ${cx}`,
				input,
				min,
				min ? [to] : [],
				(m, exit) => m.negate32(to, from, exit),
				min ? [] : [[to, u32(-x)]],
			);
			add(
				`tagInt32 ${cx}`,
				[[from, u32(x)]],
				[[to, Value.int32Tag | u32(x)]],
				[tag],
				(m) => m.tagInt32(to, from),
			);
			unary("boxInt32", Value.int32Tag | u32(x), (m) => m.boxInt32(to, from), [tag]);
			unary("payload", x & Value.payload, (m) => m.payload(to, from));
			const pointer = x & Value.payload;
			add(
				`boxPointerOrZero ${cx}`,
				[[from, pointer]],
				[[to, pointer === 0n ? 0n : (0xfffdn << 48n) | pointer]],
				[],
				(m) => m.boxPointerOrZero(to, from),
			);
			for (const kind of ["i16", "u16", "i32", "i64"] satisfies Array<SwappedKind>) {
				const swapped = new DataView(new ArrayBuffer(8));
				swapped.setBigUint64(0, BigInt.asUintN(64, x), true);
				const value = {
					i16: () => u32(BigInt(swapped.getInt16(0))),
					u16: () => BigInt(swapped.getUint16(0)),
					i32: () => BigInt(swapped.getUint32(0)),
					i64: () => swapped.getBigUint64(0),
				}[kind]();
				unary(`swapBytes ${kind}`, value, (m) => m.swapBytes(kind, to, from));
			}
			for (const by of [1, 13, 31])
				for (const kind of ["left", "right", "rightUnsigned"] satisfies Array<Shift>) {
					const shifted = { left: x << BigInt(by), right: i32(x) >> BigInt(by) };
					unary(
						`shift32Immediate ${kind} ${by}`,
						u32(kind === "rightUnsigned" ? u32(x) >> BigInt(by) : shifted[kind]),
						(m) => m.shift32Immediate(kind, to, from, by),
					);
				}
			for (const by of [1, 13, 31])
				unary(
					`rotateRight32 ${by}`,
					u32((u32(x) >> BigInt(by)) | (u32(x) << BigInt(32 - by))),
					(m) => m.rotateRight32(to, from, from, by),
					[tag],
				);
			for (const [at, bits] of [
				[0, 8],
				[3, 1],
				[8, 24],
				[31, 1],
			] as const)
				unary(
					`extractBits32 ${at} ${bits}`,
					(u32(x) >> BigInt(at)) & ((1n << BigInt(bits)) - 1n),
					(m) => m.extractBits32(to, from, at, bits),
				);
			for (const [at, bits, above] of [
				[0, 8, 0x300],
				[8, 8, 0xff00],
				[31, 1, 2],
				[17, 15, 0x8000],
			] as const)
				unary(
					`placeBits32 ${at} ${bits} ${above}`,
					((u32(x) >> BigInt(at)) & ((1n << BigInt(bits)) - 1n)) | BigInt(above),
					(m) => m.placeBits32(to, from, at, bits, above),
					[tag],
				);
			for (const mask of [1, 0xff, 0xff00, ~7, 0xf0f0f0f0, 0x8000_0001, 0x1234_5678]) {
				const by = BigInt(mask);
				for (const [op, value] of [
					["and", x & by],
					["or", x | by],
					["xor", x ^ by],
				] satisfies Array<[Logical, bigint]>)
					unary(`logical32Immediate ${op} ${mask}`, u32(value), (m) => {
						const isEncoded = m.logical32Immediate(op, to, from, mask | 0);
						// Only ARM64 has masks that no instruction can hold.
						expect(isEncoded).toBe(!arm || mask !== 0x1234_5678);
						if (!isEncoded) m.constant32(to, Number(i32(value)));
					});
			}
			for (const shift of [0, 1, 31, 32, 63])
				unary(`shiftRight64 ${shift}`, BigInt.asUintN(64, x) >> BigInt(shift), (m) =>
					m.shiftRight64(to, from, shift),
				);
			for (const count of arm ? [1, 12, 31] : [1, 12, 31, 32])
				unary(`lowBits32 ${count}`, x & ((1n << BigInt(count)) - 1n), (m) =>
					m.lowBits32(to, from, count),
				);
			unary("addOffset64 at the upper limit", x + 0x7fff_ffffn, (m) =>
				m.addOffset64(to, from, 0x7fff_ffff),
			);
			for (const imm of [0, 1, 127, 128, 4095]) {
				unary(`add64Immediate ${imm}`, x + BigInt(imm), (m) =>
					m.add64Immediate(to, from, imm),
				);
				unary(`sub64Immediate ${imm}`, x - BigInt(imm), (m) =>
					m.sub64Immediate(to, from, imm),
				);
				unary(`addOffset64 ${imm}`, x + BigInt(imm), (m) => m.addOffset64(to, from, imm));
				const sum = i32(x) + BigInt(imm);
				const difference = i32(x) - BigInt(imm);
				const overflowAdd = i32(sum) !== sum;
				const overflowSub = i32(difference) !== difference;
				const negative = i32(sum) < 0n;
				const borrow = u32(x) < BigInt(imm);
				unary(`add32Immediate ${imm}`, u32(sum), (m) => m.add32Immediate(to, from, imm));
				unary(`sub32Immediate ${imm}`, u32(difference), (m) =>
					m.sub32Immediate(to, from, imm),
				);
				branch(
					`add32Immediate checked ${imm} ${cx}`,
					input,
					overflowAdd,
					[],
					(m, exit) => m.add32Immediate(to, from, imm, exit),
					[[to, u32(sum)]],
				);
				branch(
					`sub32Immediate checked ${imm} ${cx}`,
					input,
					overflowSub,
					[],
					(m, exit) => m.sub32Immediate(to, from, imm, exit),
					[[to, u32(difference)]],
				);
				branch(
					`add32UnlessNegative ${imm} ${cx}`,
					input,
					negative,
					negative ? [to] : [],
					(m, exit) => m.add32UnlessNegative(to, from, imm, exit),
					negative ? [] : [[to, u32(sum)]],
				);
				branch(
					`sub32UnlessBorrow ${imm} ${cx}`,
					input,
					borrow,
					borrow ? [to] : [],
					(m, exit) => m.sub32UnlessBorrow(to, from, imm, exit),
					borrow ? [] : [[to, u32(difference)]],
				);
			}
			for (const divisor of [1, 2, 3, 7, 1000, 0x4000_0001, 0x7fff_ffff, 0x8000_0000]) {
				for (const signed of i32(x) < 0n ? [true] : [false, true])
					unary(
						`remainder32Constant ${divisor} ${signed}`,
						{ low32: (signed ? i32(x) : u32(x)) % BigInt(divisor) },
						(m) => m.remainder32Constant(to, from, divisor, signed),
						{
							registers: [tag, count, quotient, result, argument2],
							to: [quotient, result, argument2],
						},
					);
			}
			for (const divisor of [1n, 2n, 7n, 0x8000_0000n, 2n ** 53n - 1n])
				unary(
					`remainder64Constant ${divisor}`,
					i64(x) % divisor,
					(m) => m.remainder64Constant(to, from, divisor),
					{
						registers: [count, result, argument2],
						operands: [result],
						to: [result, argument2],
					},
				);
		}
	}

	const relations: ReadonlyArray<Relation> = [
		"eq",
		"ne",
		"lt",
		"le",
		"gt",
		"ge",
		"lo",
		"ls",
		"hi",
		"hs",
	];
	function compare(op: Relation, bits: 32 | 64, a: bigint, b: bigint): boolean {
		const unsigned = op === "lo" || op === "ls" || op === "hi" || op === "hs";
		const x = unsigned ? BigInt.asUintN(bits, a) : BigInt.asIntN(bits, a);
		const y = unsigned ? BigInt.asUintN(bits, b) : BigInt.asIntN(bits, b);
		switch (op) {
			case "eq":
				return x === y;
			case "ne":
				return x !== y;
			case "lo":
			case "lt":
				return x < y;
			case "ls":
			case "le":
				return x <= y;
			case "hi":
			case "gt":
				return x > y;
			case "hs":
			case "ge":
				return x >= y;
		}
	}
	const boolean = (value: boolean) => (value ? Value.true : Value.false);
	for (const relation of relations)
		for (const [x, y] of [
			[tagged(1), 1n],
			[-1n, 1n],
			[1n, -1n],
			[0n, 0n],
			[tagged(-1), -1n],
		] as const) {
			const inputs: Values = [
				[left, x],
				[right, y],
			];
			for (const size of [32, 64] as const) {
				const cx = `${relation} ${size} ${x},${y}`;
				const taken = compare(relation, size, x, y);
				branch(`branch ${cx}`, inputs, taken, [], (m, exit) =>
					size === 32
						? m.branch32(relation, left, right, exit)
						: m.branch64(relation, left, right, exit),
				);
				branch(`branchImmediate ${cx}`, inputs, taken, [], (m, exit) =>
					size === 32
						? m.branch32Immediate(relation, left, Number(y), exit)
						: m.branch64Immediate(relation, left, Number(y), exit),
				);
				for (const [out, temp] of [
					[left, right],
					[right, left],
					[dest, right],
					[dest, tag],
				] as const) {
					add(
						`boolean ${out},${temp} ${cx}`,
						inputs,
						[[out, boolean(taken)]],
						{ registers: [temp], operands: [temp] },
						(m) => m.boolean(out, relation, size, left, right, temp),
					);
					add(
						`booleanImmediate ${out},${temp} ${cx}`,
						inputs,
						[[out, boolean(taken)]],
						{ registers: [temp], operands: [temp] },
						(m) => m.booleanImmediate(out, relation, size, left, Number(y), temp),
					);
				}
				const arms = [left, right, dest, tag];
				if (size === 32)
					for (const to of [left, right, dest]) {
						const output: Values = [[to, taken ? 1n : 0n]];
						add(`flag32 ${to} ${cx}`, inputs, output, [], (m) =>
							m.flag32(to, relation, left, right),
						);
						add(`flag32Immediate ${to} ${cx}`, inputs, output, [], (m) =>
							m.flag32Immediate(to, relation, left, Number(y)),
						);
					}
				for (const [yes, no] of [
					[left, right],
					[right, left],
					[dest, tag],
					[right, right],
				] as const)
					for (const to of arms) {
						const values = new Map([
							...inputs,
							[dest, 0x1_0000_1111n],
							[tag, 0x2_0000_2222n],
						]);
						const output: Values = [[to, values.get(taken ? yes : no)!]];
						add(`select64 ${to},${yes},${no} ${cx}`, [...values], output, [], (m) =>
							m.select64(to, relation, size, left, right, yes, no),
						);
						add(
							`select64Immediate ${to},${yes},${no} ${cx}`,
							[...values],
							output,
							[],
							(m) => m.select64Immediate(to, relation, size, left, Number(y), yes, no),
						);
					}
			}
		}

	for (const x of [
		0n,
		-1n,
		tagged(0),
		tagged(0x100),
		tagged(0xff),
		Value.true,
		Value.int32Tag,
		0x8000_0000_0000_0000n,
	]) {
		for (const when of [false, true]) {
			for (const [set, clear] of [
				[0, 8],
				[16, 8],
				[16, 0],
			] as const) {
				const flags = Number(BigInt.asUintN(64, x) >> 32n);
				const index = i32(x) + (when ? 1n : -1n);
				branch(
					`branchUnlessCounted ${set} ${clear} ${when} of ${x}`,
					[
						[dest, x],
						[left, index],
					],
					BigInt.asUintN(32, x) <= BigInt.asUintN(32, index) ||
						(flags & set) !== set ||
						(flags & clear) !== 0,
					[tag],
					(m, exit) => m.branchUnlessCounted(dest, left, set, clear, exit),
				);
			}
		}
		for (const a of [left, tag]) {
			const input: Values = [[a, x]];
			for (const when of [false, true]) {
				branch(
					`branchZero32 ${when} of ${x}`,
					input,
					when === (u32(x) === 0n),
					[],
					(m, exit) => m.branchZero32(a, when, exit),
				);
				branch(
					`branchZero64 ${when} of ${x}`,
					input,
					when === (x === 0n),
					[],
					(m, exit) => m.branchZero64(a, when, exit),
				);
				const nonzero = (x & 255n) !== 0n;
				branch(`branchByte ${when} of ${x}`, input, when === nonzero, [], (m, exit) =>
					m.branchByte(a, when, exit),
				);
				for (const valueClass of [INT32_CLASS, -7])
					branch(
						`branchClass ${valueClass} ${when} of ${x}`,
						input,
						when === (BigInt(valueClass & 0xffff) === BigInt.asUintN(64, x) >> 48n),
						[tag],
						(m, exit) => m.branchClass(a, valueClass, when, exit),
					);
				branch(
					`branchInt32 ${when} of ${x}`,
					input,
					when === (BigInt.asUintN(64, x) >> 32n === Value.int32Tag >> 32n),
					[tag],
					(m, exit) => m.branchInt32(a, when, exit),
				);
				for (const bit of [0, 31, 32, 63])
					branch(
						`branchBit ${bit} ${when} of ${x}`,
						input,
						when === (((x >> BigInt(bit)) & 1n) !== 0n),
						[],
						(m, exit) => m.branchBit(a, bit, when, exit),
					);
				for (const other of [-x, -x ^ 1n])
					branch(
						`branchNegation64 ${when} of ${x} and ${other}`,
						[...input, [left === a ? dest : left, other]],
						when === (other === -x),
						{ registers: [a], operands: [a] },
						(m, exit) => m.branchNegation64(a, left === a ? dest : left, when, exit),
					);
				branch(
					`branchTest32 ${when} of ${x}`,
					input,
					when === ((x & 0x8000_0003n) !== 0n),
					[],
					(m, exit) => m.branchTest32(a, 0x8000_0003, when, exit),
				);
			}
			branch(`branchNegative32 of ${x}`, input, i32(x) < 0n, [], (m, exit) =>
				m.branchNegative32(a, exit),
			);
			branch(
				`branchUnlessNumber of ${x}`,
				input,
				BigInt.asUintN(64, x) >= 0xfff9_0000_0000_0000n,
				[tag],
				(m, exit) => m.branchUnlessNumber(a, exit),
			);
			branch(
				`branchUnlessIndex of ${x}`,
				input,
				BigInt.asUintN(64, x) >> 31n !== Value.int32Tag >> 31n,
				[tag],
				(m, exit) => m.branchUnlessIndex(a, exit),
			);
			for (const relation of ["eq", "ne"] as const)
				for (const constant of [x, x ^ 1n, 0n, -1n]) {
					const taken = (relation === "eq") === (constant === x);
					for (const temp of [tag, count, a])
						branch(
							`branch64Constant ${relation} ${constant} with ${a} = ${x}, ${temp}`,
							input,
							taken,
							{
								registers: [tag, temp],
								operands: a === tag ? [] : [temp],
							},
							(m, exit) => m.branch64Constant(relation, a, constant, temp, exit),
						);
				}
			for (const constant of new Set([x, x ^ 1n, 0n, -1n])) {
				add(
					`replaceConstant64 ${constant} with ${a} = ${x}`,
					input,
					[[a, x === constant ? Value.true : x]],
					[tag],
					(m) => m.replaceConstant64(a, constant, Value.true),
				);
			}
			for (const out of new Set([dest, a]))
				add(
					`leadingZeros32 ${out} of ${x}`,
					input,
					[[out, BigInt(Math.clz32(Number(BigInt.asUintN(32, x))))]],
					[],
					(m) => m.leadingZeros32(out, a),
				);
			if (x !== 0n && a !== tag) {
				let position = 0;
				while (((x >> BigInt(position)) & 1n) === 0n) position++;
				add(
					`takeLowestBit64 of ${x}`,
					input,
					[
						[dest, BigInt(position)],
						[a, BigInt.asUintN(64, x) & BigInt.asUintN(64, x - 1n)],
					],
					[tag],
					(m) => m.takeLowestBit64(dest, a),
				);
			}
			add(`zeroUnless64 of ${x}`, input, [[dest, x === 0n ? 0n : 19n]], [], (m) => {
				m.constant64(dest, 19n);
				m.zeroUnless64(dest, a);
			});
			add(`zeroUnless64 self of ${x}`, input, [[a, x]], [], (m) => m.zeroUnless64(a, a));
		}
	}

	const doubleRelations: ReadonlyArray<DoubleRelation> = [
		"eq",
		"ne",
		"lt",
		"le",
		"gt",
		"ge",
	];
	function compareDouble(relation: DoubleRelation, a: number, b: number): boolean {
		switch (relation) {
			case "eq":
				return a === b;
			case "ne":
				return a !== b;
			case "lt":
				return a < b;
			case "le":
				return a <= b;
			case "gt":
				return a > b;
			case "ge":
				return a >= b;
		}
	}
	for (const [x, y] of [...floatPairs, [2, 7], [NaN, NaN]] as const) {
		const input: Values = [
			[gp + d0, bits(x)],
			[gp + d1, bits(y)],
		];
		for (const relation of doubleRelations)
			for (const negated of [true, false]) {
				const cx = `${relation} ${negated} ${bits(x)},${bits(y)}`;
				const taken = compareDouble(relation, x, y) !== negated;
				branch(`branchDouble ${cx}`, input, taken, [], (m, exit) =>
					m.branchDouble({ relation, negated }, d0, d1, exit),
				);
				add(`booleanDouble ${cx}`, input, [[dest, boolean(taken)]], [tag], (m) =>
					m.booleanDouble(dest, { relation, negated }, d0, d1, tag),
				);
			}
	}
	for (const x of floats) {
		branch(`branchDoubleFalsy of ${bits(x)}`, [[gp + d0, bits(x)]], !x, [], (m, exit) =>
			m.branchDoubleFalsy(d0, exit),
		);
		add(`constantDouble of ${bits(x)}`, [], [[gp + d0, double(x)]], [tag], (m) =>
			m.constantDouble(d0, x),
		);
		add(`moveDouble of ${bits(x)}`, [[gp + d1, bits(x)]], [[gp + d0, bits(x)]], [], (m) =>
			m.moveDouble(d0, d1),
		);
		add(
			`moveDouble self of ${bits(x)}`,
			[[gp + d1, bits(x)]],
			[[gp + d1, bits(x)]],
			[],
			(m) => m.moveDouble(d1, d1),
		);
		if (Number.isFinite(x) && Math.trunc(x) >= -(2 ** 31) && Math.trunc(x) < 2 ** 31)
			add(
				`truncateToInt32 of ${bits(x)}`,
				[[gp + d1, bits(x)]],
				[[dest, u32(BigInt(Math.trunc(x)))]],
				[],
				(m) => m.truncateToInt32(dest, d1),
			);
		for (const a of [left, tag]) {
			add(
				`unbox ${a} of ${bits(x)}`,
				[[a, boxNumber(x)]],
				[[gp + d3, double(x)]],
				[tag],
				(m) => m.unbox(d3, a),
			);
			add(
				`doubleToBits ${a} of ${bits(x)}`,
				[[gp + d3, bits(x)]],
				[[a, bits(x)]],
				[],
				(m) => m.doubleToBits(a, d3),
			);
		}
	}
	for (const x of words)
		for (const a of [left, tag]) {
			for (const [op, value] of [
				["int32ToDouble", i32(x)],
				["uint32ToDouble", u32(x)],
				["int64ToDouble", i64(x)],
			] as const)
				add(
					`${op} ${a} of ${x}`,
					[[a, x]],
					[[gp + d0, bits(Number(value))]],
					op === "uint32ToDouble" ? [tag] : [],
					(m) => m[op](d0, a),
				);
		}

	const fixture = 0x817e_f461_dc88_b7d1n;
	const shape = 0x0fff_7f12_3456_7890n;
	const read = new Map([[64, fixture]]);
	const pointer = (address: number): Word => ({ address });
	function directOffset(width: number, offset: number, unscaled: boolean): boolean {
		const bytes = width / 8;
		return (
			!arm ||
			(unscaled && offset >= -256 && offset <= 255) ||
			(offset >= 0 && offset % bytes === 0 && offset / bytes <= 4095)
		);
	}
	for (const offset of [
		-0x8001, -129, -128, -1, 0, 127, 128, 4095, 4096, 32760, 32768, 0x12345, 0xff_fff8,
	]) {
		for (const [out, base] of [
			[dest, left],
			[left, left],
		] as const) {
			const inputs: Values = [[base, pointer(64 - offset)]];
			if (offset > 0 && (!arm || offset % 8 === 0))
				add(
					`loadFar64 ${out},${base} at ${offset}`,
					inputs,
					[[out, fixture]],
					[],
					(m) => m.loadFar64(out, base, offset),
					read,
				);
			for (const width of [8, 16, 32, 64] as const) {
				if (!directOffset(width, offset, width === 64)) continue;
				add(
					`load${width} ${out},${base} at ${offset}`,
					inputs,
					[[out, BigInt.asUintN(width, fixture)]],
					[],
					(m) => m[`load${width}`](out, base, offset),
					read,
				);
			}
		}
		if (offset >= 0 && offset < 4096 && directOffset(64, offset, false))
			for (const [first, second, base] of [
				[dest, right, left],
				[left, right, left],
				[dest, left, left],
			] as const)
				add(
					`loadPair64 ${first},${second},${base} at ${offset}`,
					[[base, pointer(64 - offset)]],
					[
						[first, fixture],
						[second, ~fixture & 0xffff_ffff_ffff_ffffn],
					],
					[],
					(m) => m.loadPair64(first, second, base, offset),
					new Map([...read, [72, ~fixture & 0xffff_ffff_ffff_ffffn]]),
				);
		if (offset >= 0 && offset < 4096 && directOffset(64, offset, false))
			for (const [form, row, other] of [
				["negated", BigInt.asUintN(64, -shape), BigInt.asUintN(64, ~shape)],
				["complemented", BigInt.asUintN(64, ~shape), BigInt.asUintN(64, -shape)],
			] as const)
				for (const [first, second, word] of [
					[shape, 7n, row],
					[shape + (1n << 62n), 7n, row],
					[shape + (1n << 63n), 7n, row],
					[shape + 1n, 7n, row],
					[2n * shape, 7n, row],
					[shape, 8n, row],
					[shape + 8n, 7n, row],
					[shape, 7n, other],
					[shape, 7n, shape],
					[shape, 7n, 0n],
				] as const)
					add(
						`branchUnlessPairAt ${form} of ${first} and ${second} with ${word} at ${offset}`,
						[
							[left, first],
							[right, second],
							[tag, pointer(64 - offset)],
							[marker, 0n],
						],
						[
							[
								marker,
								(first & ~(1n << 62n)) === shape && second === 7n && word === row
									? 0n
									: 1n,
							],
						],
						{ registers: [tag, dest], operands: [tag] },
						(m) => {
							const unlike = m.label();
							const done = m.label();
							m.branchUnlessPairAt(
								form,
								left,
								right,
								tag,
								offset,
								62,
								dest,
								m.near(unlike),
							);
							m.jump(done);
							m.bind(unlike);
							m.constant64(marker, 1n);
							m.bind(done);
						},
						new Map([
							[64, word],
							[72, 7n],
						]),
					);
		for (const width of [32, 64] as const) {
			if (!directOffset(width, offset, true)) continue;
			const data = 0x8877_6655_4433_2211n;
			const result = width === 32 ? (fixture & 0xffff_ffff_0000_0000n) | u32(data) : data;
			add(
				`store${width} at ${offset}`,
				[
					[left, pointer(64 - offset)],
					[right, data],
				],
				[],
				[],
				(m) => m[`store${width}`](right, left, offset),
				read,
				new Map([[64, result]]),
			);
		}
		if (!arm || offset >= 0)
			add(
				`storeRelease64 at ${offset}`,
				[
					[left, pointer(64 - offset)],
					[right, Value.true],
				],
				[],
				[tag],
				(m) => m.storeRelease64(right, left, offset),
				read,
				new Map([[64, Value.true]]),
			);
	}
	for (const [out, base, index] of [
		[dest, left, right],
		[left, left, right],
		[right, left, right],
		[tag, left, right],
		[dest, tag, right],
		[dest, left, tag],
	] as const) {
		const indexValue = tagged(3);
		const taggedIndex: Values = index === tag ? [[tag, { low32: indexValue }]] : [];
		for (const [kind, size, signed] of [
			["i8", 1, true],
			["u8", 1, false],
			["i16", 2, true],
			["u16", 2, false],
			["i32", 4, true],
			["word", 8, false],
		] as const) {
			const input: Values = [
				[base, pointer(64 - size * 3)],
				[index, indexValue],
			];
			const payload = signed
				? BigInt.asIntN(size * 8, fixture)
				: BigInt.asUintN(size * 8, fixture);
			add(
				`load indexed ${kind} ${out},${base},${index}`,
				input,
				[
					...(out === index ? [] : taggedIndex),
					[out, size === 8 ? fixture : u32(payload)],
				],
				{ registers: [tag], operands: index === tag ? [tag] : [], to: [tag] },
				(m) =>
					size === 8
						? m.loadIndexed64(out, base, index)
						: m.loadInteger(kind, out, base, index),
				read,
			);
			for (const from of [out, index]) {
				if (from === base && size !== 8) continue;
				const value = from === index ? indexValue : Value.true;
				const storeInput: Values = from === base ? input : [...input, [from, value]];
				const mask = (1n << BigInt(size * 8)) - 1n;
				const stored =
					from === base ? pointer(64 - size * 3) : (fixture & ~mask) | (value & mask);
				add(
					`store indexed ${kind} ${from},${base},${index}`,
					storeInput,
					taggedIndex,
					{
						registers: [tag],
						operands: index === tag && from !== tag ? [tag] : [],
						to: [tag],
					},
					(m) =>
						size === 8
							? m.storeIndexed64(from, base, index)
							: m.storeInteger(size, from, base, index),
					read,
					new Map([[64, stored]]),
				);
			}
		}
		for (const size of [4, 8] as const) {
			for (const x of [1 / 3, -0, -Infinity, 2.5, 2 ** 128, Number.MIN_VALUE]) {
				encoded.setFloat32(0, x, true);
				const floatBits = BigInt(encoded.getUint32(0, true));
				const data =
					size === 8 ? bits(x) : floatBits | (fixture & 0xffff_ffff_0000_0000n);
				const inputs: Values = [
					[base, pointer(64 - size * 3)],
					[index, indexValue],
				];
				const cx = `Float${size * 8} ${base},${index} ${bits(x)}`;
				add(
					`load ${cx}`,
					inputs,
					[...taggedIndex, [gp + d3, double(size === 8 ? x : Math.fround(x))]],
					{ registers: [tag], operands: index === tag ? [tag] : [], to: [tag] },
					(m) => m.loadFloat(size, d3, base, index),
					new Map([[64, data]]),
				);
				add(
					`store ${cx}`,
					[...inputs, [gp + d3, bits(x)]],
					taggedIndex,
					{
						registers: [tag, gp + 3],
						operands: index === tag ? [tag, gp + 3] : [gp + 3],
						to: [tag],
					},
					(m) => m.storeFloat(size, d3, base, index),
					read,
					new Map([[64, data]]),
				);
			}
		}
	}
	for (const fixed of [0, 3, FIXED_ELEMENTS - 1])
		for (const [out, base] of [
			[dest, left],
			[left, left],
		] as const) {
			const value = Value.true;
			for (const [kind, size, signed] of [
				["i8", 1, true],
				["u8", 1, false],
				["i16", 2, true],
				["u16", 2, false],
				["i32", 4, false],
				["word", 8, false],
			] as const) {
				const width = size * 8;
				const loaded = signed
					? u32(BigInt.asIntN(width, fixture))
					: BigInt.asUintN(width, fixture);
				const at: Values = [[base, pointer(64 - size * fixed)]];
				add(
					`load element ${fixed} ${kind} ${out},${base}`,
					at,
					[[out, loaded]],
					[tag],
					(m) =>
						size === 8
							? m.loadIndexed64(out, base, { fixed })
							: m.loadInteger(kind, out, base, { fixed }),
					read,
				);
				if (out === base || signed) continue;
				const mask = (1n << BigInt(width)) - 1n;
				add(
					`store element ${fixed} ${kind} ${out},${base}`,
					[...at, [out, value]],
					[],
					[tag],
					(m) =>
						size === 8
							? m.storeIndexed64(out, base, { fixed })
							: m.storeInteger(size, out, base, { fixed }),
					read,
					new Map([[64, (fixture & ~mask) | (value & mask)]]),
				);
			}
			if (out === base) continue;
			for (const size of [4, 8] as const) {
				const x = -2.5;
				encoded.setFloat32(0, x, true);
				const floatBits = BigInt(encoded.getUint32(0, true));
				const data =
					size === 8 ? bits(x) : floatBits | (fixture & 0xffff_ffff_0000_0000n);
				const at: Values = [[base, pointer(64 - size * fixed)]];
				add(
					`load element ${fixed} Float${size * 8} ${base}`,
					at,
					[[gp + d3, double(x)]],
					[tag],
					(m) => m.loadFloat(size, d3, base, { fixed }),
					new Map([[64, data]]),
				);
				add(
					`store element ${fixed} Float${size * 8} ${base}`,
					[...at, [gp + d3, bits(x)]],
					[],
					{ registers: [tag, gp + 3], operands: [gp + 3] },
					(m) => m.storeFloat(size, d3, base, { fixed }),
					read,
					new Map([[64, data]]),
				);
			}
		}
	for (const [kind, size] of [
		["u8", 1],
		["u16", 2],
		["i32", 4],
		["word", 8],
	] as const) {
		const source = { address: 64, sameIndexScale: size };
		for (const out of [left, dest])
			add(
				`load indexed ${kind} with identical base and index into ${out}`,
				[[left, source]],
				[[out, BigInt.asUintN(size * 8, fixture)]],
				[tag],
				(m) =>
					size === 8
						? m.loadIndexed64(out, left, left)
						: m.loadInteger(kind, out, left, left),
				read,
			);
		if (size === 8)
			add(
				"store indexed with source, base and index in one register",
				[[left, source]],
				[],
				[tag],
				(m) => m.storeIndexed64(left, left, left),
				read,
				new Map([[64, source]]),
			);
		const largeIndex = 0x8000_0001;
		add(
			`load indexed ${kind} with an unsigned high index`,
			[
				[left, pointer(64 - largeIndex * size)],
				[right, tagged(largeIndex)],
			],
			[[dest, BigInt.asUintN(size * 8, fixture)]],
			[tag],
			(m) =>
				size === 8
					? m.loadIndexed64(dest, left, right)
					: m.loadInteger(kind, dest, left, right),
			read,
		);
	}
	if (arm) {
		const inputs: Values = [
			[left, pointer(58)],
			[right, tagged(3)],
		];
		for (const [half, value] of [
			[0x0001, 2 ** -24],
			[0x8000, -0],
			[0x3e00, 1.5],
			[0xfc00, -Infinity],
			[0x7e00, NaN],
		] as const) {
			const stored = (fixture & 0xffff_ffff_ffff_0000n) | BigInt(half);
			add(
				`load Float16 ${half}`,
				inputs,
				[[gp + d3, double(value)]],
				[tag],
				(m) => m.loadFloat(2, d3, left, right),
				new Map([[64, stored]]),
			);
			add(
				`store Float16 ${half}`,
				[...inputs, [gp + d3, bits(value)]],
				[],
				{ registers: [tag, gp + 3], operands: [gp + 3] },
				(m) => m.storeFloat(2, d3, left, right),
				read,
				new Map([[64, stored]]),
			);
		}
	}

	const constant = 0xff77_66c2;
	add(
		"storeConstant32 writes its low 32 bits",
		[[left, pointer(64)]],
		[],
		[tag],
		(m) => m.storeConstant32(constant | 0, left, 0),
		read,
		new Map([[64, (fixture & 0xffff_ffff_0000_0000n) | BigInt(constant)]]),
	);
	add(
		"storeZero64 clears the whole word",
		[[left, pointer(64)]],
		[],
		[],
		(m) => m.storeZero64(left, 0),
		read,
		new Map([[64, 0n]]),
	);
	add(
		"storeZeroPair64 clears two words",
		[[left, pointer(64)]],
		[],
		[],
		(m) => m.storeZeroPair64(left, 0),
		read,
		new Map([
			[64, 0n],
			[72, 0n],
		]),
	);
	add(
		"storePair64 keeps the base when it is also a value",
		[
			[left, pointer(64)],
			[right, fixture],
		],
		[],
		[],
		(m) => m.storePair64(right, left, left, 0),
		read,
		new Map([
			[64, fixture],
			[72, pointer(64)],
		]),
	);
	for (const out of [dest, left, right, tag])
		for (const isEmbedded of [false, true])
			add(
				`embeddedOrPointer ${out}, embedded=${isEmbedded}`,
				[
					[left, pointer(32)],
					[right, tagged(isEmbedded ? 8 : 7)],
				],
				[[out, isEmbedded ? pointer(64) : fixture]],
				[tag],
				(m) => m.embeddedOrPointer(out, left, 32, right, 8, tag),
				read,
			);

	add(
		"symbolAddress materializes its linked address",
		[],
		[[dest, pointer(0)]],
		[],
		(m) => {
			m.symbolAddress(dest, "_memory");
			m.load64(dest, dest, 0);
		},
	);

	for (const valueClass of BOXED_CLASSES)
		for (const taken of TAKEN_CLASSES) {
			const payload = 0x1234_5678_9abcn;
			const value = (BigInt(valueClass & 0xffff) << 48n) | payload;
			branch(
				`takeClass ${taken} of ${valueClass}`,
				[[left, value]],
				taken !== valueClass,
				valueClass === taken ? [tag] : [tag, dest],
				(m, exit) => m.takeClass(dest, left, taken, exit),
				valueClass === taken ? [[dest, payload]] : [],
			);
			if (valueClass === taken) continue;
			for (const other of BOXED_CLASSES) {
				if (other === taken) continue;
				branch(
					`branchMissedClass ${other} after ${taken} of ${valueClass}`,
					[[left, value]],
					other === valueClass,
					[tag, dest],
					(m, exit) => {
						const missed = m.label();
						m.takeClass(dest, left, taken, missed);
						m.bind(missed);
						m.branchMissedClass(taken, other, true, exit);
					},
				);
			}
		}

	const boxed = (valueClass: number, payload: bigint) =>
		(BigInt(valueClass & 0xffff) << 48n) | payload;
	for (const [name, text, index, both] of [
		["a string and an int32", STRING_CLASS, boxed(INT32_CLASS, 7n), true],
		["a string and -1", STRING_CLASS, boxed(INT32_CLASS, 0xffff_ffffn), true],
		["a string and a double", STRING_CLASS, 0x3ff8_0000_0000_0000n, false],
		["two strings", STRING_CLASS, boxed(STRING_CLASS, 64n), false],
		["an object and an int32", OBJECT_CLASS, boxed(INT32_CLASS, 7n), false],
		["two int32s", INT32_CLASS, boxed(INT32_CLASS, 7n), false],
	] as const)
		branch(
			`takeStringAt of ${name}`,
			[
				[left, boxed(text, 0x1234_5678_9abcn)],
				[right, index],
			],
			!both,
			both ? [tag] : [tag, dest],
			(m, exit) => m.takeStringAt(dest, left, right, exit),
			both ? [[dest, 0x1234_5678_9abcn]] : [],
		);
	for (const [a, limit, b, leaves] of [
		[4, 5, 9, false],
		[4, 5, 8, true],
		[5, 5, 9, true],
		[6, 5, 9, true],
		[-1, 5, 9, true],
		[0, 0, 9, true],
	] as const)
		branch(
			`branch32UnlessBelowAnd of ${a}, ${limit} and ${b}`,
			[
				[left, tagged(a)],
				[right, tagged(limit)],
				[dest, tagged(b)],
			],
			leaves,
			[tag],
			(m, exit) => m.branch32UnlessBelowAnd(left, right, dest, 9, exit),
		);

	const vmInput: Values = [[roles.VM, pointer(64)]];
	// Below and above every stack: Linux ARM64 places one near the top of 48-bit addresses.
	for (const limit of [0n, 0xffff_ffff_ff00n]) {
		add(
			`frame checks against ${limit}`,
			[...vmInput, [roles.ARGS[0], pointer(64)]],
			[
				[left, limit === 0n ? 1n : 0n],
				[right, limit === 0n ? 0n : 1n],
			],
			[tag, roles.T0],
			(m) => {
				const fits = m.label();
				const below = m.label();
				const done = m.label();
				m.zero(left);
				m.zero(right);
				m.branchIfFrameFits(0, 8192, fits);
				m.branchStackBelow(0, below);
				m.jump(done);
				m.bind(fits);
				m.constant64(left, 1n);
				m.jump(done);
				m.bind(below);
				m.constant64(right, 1n);
				m.bind(done);
			},
			new Map([[64, limit]]),
		);
	}

	for (const offset of [16, 4096])
		add(
			`saveRegisters and restoreRegisters at ${offset}`,
			[
				[left, 0x1111n],
				[right, 0x2222n],
				[marker, 0x3333n],
			],
			[
				[left, 0x2222n],
				[right, 0x3333n],
				[marker, 0x1111n],
			],
			[],
			(m) => {
				m.enterFrame();
				m.allocateFrame(offset + 32);
				m.saveRegisters([left, right, marker], offset);
				m.restoreRegisters([marker, left, right], offset);
				m.leaveFrame();
			},
		);

	for (const [value, factor] of arm
		? [
				[-2147483648, -1],
				[2147483647, -1],
				[-7, 0],
				[-7, 1],
			]
		: [
				[-2147483648, -1],
				[2147483647, -1],
				[-7, 0],
				[-7, 1],
				[65536, 65536],
				[7, -2147483648],
				[7, 1024],
			]) {
		const exact = BigInt(value!) * BigInt(factor!);
		const overflow = i32(exact) !== exact;
		branch(
			`multiply32Immediate checked ${value} by ${factor}`,
			[[left, tagged(value!)]],
			overflow,
			overflow ? [dest] : [],
			(m, exit) => m.multiply32Immediate(dest, left, factor!, exit),
			overflow ? [] : [[dest, u32(exact)]],
		);
	}

	for (const value of [0n, 1n, 0x100n])
		add(
			`branchByteAt reads only the addressed byte of ${value}`,
			[...vmInput, [marker, 0n]],
			[[marker, (value & 255n) !== 0n ? 1n : 0n]],
			[tag],
			(m) => {
				const done = m.label();
				m.branchByteAt(roles.VM, 0, false, m.near(done));
				m.constant64(marker, 1n);
				m.bind(done);
			},
			new Map([[64, value]]),
		);

	if (!arm)
		add(
			"frame operands keep their slot and branch on signed overflow",
			[
				[left, 2147483647n],
				[right, 1n],
			],
			[
				[left, 2147483647n],
				[right, 1n],
				[dest, 2147483646n],
				[marker, Value.true],
			],
			[],
			(m) => {
				const overflow = m.label();
				const done = m.label();
				m.enterFrame();
				m.allocateFrame(32);
				m.storeFrame(right, 16);
				m.arithmeticFrame!("add", 32, dest, left, 16, overflow);
				m.zero(marker);
				m.jump(done);
				m.bind(overflow);
				m.arithmeticFrame!("sub", 32, dest, left, 16);
				m.booleanFrame!(marker, "gt", 32, dest, 16);
				m.loadFrame(right, 16);
				m.bind(done);
				m.leaveFrame();
			},
		);

	for (const size of [64, 4096 + 64])
		for (const shared of [false, true])
			for (const leave of [false, true]) {
				const value = 0x8877_6655_4433_2211n;
				add(
					`frame slots of ${size}, shared ${shared}, exits ${leave}`,
					[...vmInput, [left, value], [gp + d1, bits(-0)]],
					[
						[dest, value],
						[right, 0n],
						[gp + d3, bits(-0)],
						[marker, shared && leave ? 0n : 1n],
					],
					[tag, count],
					(m) => {
						const body = m.label();
						const epilogue = m.label();
						m.enterFrame();
						m.allocateFrame(size);
						m.storeFrame(left, 16);
						m.storeFrameZero(24);
						m.storeFrameDouble(d1, 32);
						m.zero(marker);
						if (shared) m.callLocal(body);
						else {
							m.loadFrame(dest, 16);
							m.frameAddress(count, 24);
							m.load64(right, count, 0);
							m.loadFrameDouble(d3, 32);
						}
						m.constant64(marker, 1n);
						m.bind(epilogue);
						m.leaveFrame();
						if (shared) {
							m.bind(body);
							m.beginShared();
							m.loadFrame(dest, 16);
							m.frameAddress(count, 24);
							m.load64(right, count, 0);
							m.loadFrameDouble(d3, 32);
							m.leaveSharedUnlessZero(0, m.near(epilogue));
							m.returnFromShared();
						}
					},
					new Map([[64, leave ? 7n : 0x100n]]),
				);
			}

	{
		const args = arm ? [0, 1, 2, 3, 4, 5, 6, 7] : [7, 6, 2, 1, 8, 9];
		const incoming = [0x1234_5678_8765_4321n, 0x8765_4321_1234_5678n];
		for (const [position, value] of (arm ? [] : incoming).entries())
			add(
				`storeIncomingArgument stack position ${position + 6}`,
				[],
				[[dest, value]],
				[],
				(m) => {
					m.enterFrame();
					m.allocateFrame(32);
					m.storeIncomingArgument(position + 6, 16);
					m.loadFrame(dest, 16);
					m.leaveFrame();
				},
			);
		for (const [position, register] of args.entries())
			add(
				`storeIncomingArgument register position ${position}`,
				[[register, fixture]],
				[[dest, fixture]],
				[],
				(m) => {
					m.enterFrame();
					m.allocateFrame(32);
					m.storeIncomingArgument(position, 16);
					m.loadFrame(dest, 16);
					m.leaveFrame();
				},
			);
		for (let position = 0; position < 8; position++) {
			const replaced = Value.true;
			add(
				`replaceIncomingArgument position ${position}`,
				[],
				position < args.length
					? [
							[dest, replaced],
							[args[position]!, replaced],
						]
					: [[dest, replaced]],
				[],
				(m) => {
					m.enterFrame();
					m.allocateFrame(32);
					m.replaceIncomingArgument(position, replaced);
					m.storeIncomingArgument(position, 16);
					m.loadFrame(dest, 16);
					m.leaveFrame();
				},
			);
		}
		for (const stackArguments of [false, true])
			for (const shared of stackArguments ? [false] : [false, true]) {
				// A helper returns the XOR of its arguments and its stack
				// misalignment. Each position has distinct, nonzero bits.
				const values = [
					0x100n,
					0x200n,
					0x400n,
					0x800n,
					0x1000n,
					0x2000n,
					0x4000n,
					0x8000_0000_0000_0000n,
				];
				const output: Array<readonly [number, Word]> = args
					.slice(0, stackArguments ? 8 : 6)
					.map((r, i) => [r, values[i]!] as const)
					.filter(([r]) => r !== result);
				const used = stackArguments ? values : values.slice(0, 6);
				const helper = stackArguments ? "_contract_args" : "_contract_register_args";
				const registerXor = values.slice(0, 6).reduce((sum, value) => sum ^ value, 0n);
				const checksum = stackArguments
					? ((registerXor ^ values[6]!) << 1n) ^ values[7]!
					: registerXor;
				output.push([result, checksum]);
				add(
					`helper arguments shared=${shared} stack=${stackArguments}`,
					[
						[dest, values[0]!],
						[marker, values[6]!],
					],
					output,
					[
						...(arm ? [tag] : []),
						// A call of an address has it in a register of its own.
						...(shared || stackArguments || roles.T0 === result ? [] : [roles.T0]),
					],
					(m) => {
						const stage = () => {
							m.passArgument(0, dest);
							for (let position = 1; position < used.length; position++) {
								if (position === 6 && !arm) m.passArgument(position, marker);
								else m.passArgumentConstant(position, used[position]!);
							}
						};
						m.enterFrame();
						m.allocateFrame(32);
						if (shared) {
							const body = m.label();
							m.callLocal(body);
							m.leaveFrame();
							m.bind(body);
							m.beginShared();
							stage();
							m.callFromShared(helper);
							m.returnFromShared();
						} else {
							stage();
							if (stackArguments) m.call(helper);
							else {
								m.symbolAddress(roles.T0, helper);
								m.callRegister(roles.T0);
							}
							m.leaveFrame();
						}
					},
				);
			}
	}

	const executed = new Set(probes.map(({ name }) => operationOf(name)));
	expect(
		[...skipped].filter((operation) => !executed.has(operation)),
		"operations that only ran with refused registers",
	).toEqual([]);
	return probes;
}

const runsArm64 = process.arch === "arm64" && process.env.MAL_MACHINE_ZIG === undefined;

test.each(
	runsArm64
		? [
				{ operands: "scratch", target: ARM64 },
				{ operands: "baseline", target: ARM64_BASELINE },
			]
		: [
				{ operands: "scratch", target: X64 },
				{ operands: "allocated", target: X64_ALLOCATED },
			],
)(
	"machine operations on $operands registers obey the executed register contract",
	({ target }) => {
		executeProbes(target.arch, contract(target));
	},
);
