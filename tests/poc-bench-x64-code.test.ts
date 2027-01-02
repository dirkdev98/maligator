import { describe, expect, it } from "vitest";
import { measureX64 } from "../bench/poc/native-backends/x64-code.ts";
import { Assembler, Cc, R13, RAX, RCX, RSP } from "../src/compiler/x64/assembler.ts";

const R12 = 12;

function measure(emit: (asm: Assembler) => void) {
	const asm = new Assembler();
	emit(asm);
	asm.ret();
	return measureX64(asm.finish().code);
}

describe("x64 code ceilings", () => {
	it("counts a load that its only use could read from memory", () => {
		const { memoryOperands } = measure((asm) => {
			asm.loadAt(64, RCX, R13, 16);
			asm.alu("add", 64, RAX, RCX);
		});
		expect(memoryOperands).toMatchObject({ loads: 1, fromVm: 1, bytes: 3 });
	});

	it.each<[string, number, (asm: Assembler) => void]>([
		["a bit scan", 1, (asm) => asm.tzcnt(64, RAX, RCX)],
		["the callee of a call", 1, (asm) => asm.callRegister(RCX)],
		["a byte swap", 0, (asm) => asm.bswap(64, RCX)],
	])("lets %s take %d loads from memory", (_, loads, use) => {
		const { memoryOperands } = measure((asm) => {
			asm.loadAt(64, RCX, R13, 16);
			use(asm);
		});
		expect(memoryOperands.loads).toBe(loads);
	});

	it.each<[string, (asm: Assembler) => void]>([
		["a second use", (asm) => asm.alu("sub", 64, RAX, RCX)],
		[
			"a use in a later block",
			(asm) => {
				const skip = asm.label();
				asm.jcc(Cc.e, skip);
				asm.alu("sub", 64, RAX, RCX);
				asm.bind(skip);
			},
		],
	])("leaves a load with %s alone", (_, use) => {
		const { memoryOperands } = measure((asm) => {
			asm.loadAt(64, RCX, R13, 16);
			asm.alu("add", 64, RAX, RCX);
			use(asm);
		});
		expect(memoryOperands.loads).toBe(0);
	});

	it("leaves a load alone when a store may change its address first", () => {
		const { memoryOperands } = measure((asm) => {
			asm.loadAt(64, RCX, R13, 16);
			asm.storeAt(64, R12, 0, RAX);
			asm.alu("add", 64, RAX, RCX);
		});
		expect(memoryOperands.loads).toBe(0);
	});

	it("counts only the remaining savings in code with short and long branches", () => {
		const code = Uint8Array.of(
			0xeb,
			0x00, // short jmp to the next instruction
			0x0f,
			0x84,
			0x05,
			0x00,
			0x00,
			0x00, // near je over the jmp
			0xe9,
			0x80,
			0x00,
			0x00,
			0x00, // near jmp 128 bytes forward
			...new Uint8Array(129).fill(0xc3), // ret
		);
		expect(measureX64(code).branches).toEqual({ long: 2, fitShort: 1, bytes: 4 });
	});

	it("counts frame traffic in loops and reloads of a slot that a register held", () => {
		const { frame } = measure((asm) => {
			const top = asm.label();
			asm.storeAt(64, RSP, 24, R12);
			asm.bind(top);
			asm.loadAt(64, RAX, RSP, 24);
			asm.aluImm("add", 64, RAX, 1);
			asm.loadAt(64, RCX, RSP, 24);
			asm.call("_mal_helper");
			asm.loadAt(64, RCX, RSP, 24);
			asm.jcc(Cc.e, top);
		});
		expect(frame).toEqual({
			loads: 3,
			stores: 1,
			loadsInLoops: 3,
			storesInLoops: 0,
			repeatedLoads: 1,
		});
	});

	it("doesn't take a jump back from code moved out of line for a loop", () => {
		const { frame } = measure((asm) => {
			const cold = asm.label();
			const back = asm.label();
			asm.jcc(Cc.e, cold);
			asm.bind(back);
			asm.loadAt(64, RAX, RSP, 24);
			asm.ret();
			asm.bind(cold);
			asm.jmp(back);
		});
		expect(frame).toMatchObject({ loads: 1, loadsInLoops: 0 });
	});
});
