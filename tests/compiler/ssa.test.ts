import { expect, test } from "vitest";
import { Op } from "../../src/compiler/ir.ts";
import { SsaBuilder } from "../../src/compiler/ssa.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";

function functionBody(): SsaBuilder {
	return new SsaBuilder({
		name: "f",
		kind: "function",
		params: 0,
		functionName: "f",
		functionLength: 0,
		constructible: true,
		entry: 0,
	});
}

test("a late entry insertion precedes earlier emissions and renumbers their uses", () => {
	const builder = functionBody();
	const value = builder.number(7, 10);
	builder.atEntry(Op.Undefined, 2);
	builder.emit(Op.Return, 20, value);

	const ir = builder.finish(true);
	verifySsa(ir);
	expect(Array.from(ir.op)).toEqual([Op.Undefined, Op.Number, Op.Return]);
	expect(Array.from(ir.position)).toEqual([2, 10, 20]);
	expect(ir.a[ir.op.indexOf(Op.Return)]).toBe(ir.op.indexOf(Op.Number));
});

test("operations after a return do not occupy a block in the final family", () => {
	const builder = functionBody();
	builder.emit(Op.Return, 0, builder.emit(Op.Undefined, 0));
	builder.emit(Op.Return, 1, builder.number(7, 1));

	const ir = builder.finish(true);
	verifySsa(ir);
	expect(ir.blocks).toBe(1);
	expect(Array.from(ir.op)).toEqual([Op.Undefined, Op.Return]);
});

test("the block a branch takes when its condition holds comes first, also when it was made last", () => {
	const builder = functionBody();
	const condition = builder.emit(Op.Undefined, 0);
	const otherwise = builder.newBlock();
	const then = builder.newBlock();
	builder.branch(condition, then, otherwise, 1);
	builder.switchTo(otherwise);
	builder.emit(Op.Return, 2, builder.number(2, 2));
	builder.switchTo(then);
	builder.emit(Op.Return, 3, builder.number(3, 3));

	const ir = builder.finish(true);
	verifySsa(ir);
	const branch = ir.op.indexOf(Op.Branch);
	expect([ir.b[branch], ir.c[branch]]).toEqual([1, 2]);
	expect(Array.from(ir.position)).toEqual([0, 1, 3, 3, 2, 2]);
});

test("callees are numbered in the order the operations first name them", () => {
	const builder = functionBody();
	const first = { kind: "local", family: "first" } as const;
	const second = { kind: "local", family: "second" } as const;
	const earlier = builder.callee(first);
	const later = builder.callee(second);
	builder.emit(Op.FunctionValue, 0, later);
	builder.emit(Op.FunctionValue, 0, earlier);
	builder.emit(Op.Return, 0, builder.emit(Op.FunctionValue, 0, later));

	const ir = builder.finish(true);
	verifySsa(ir);
	expect(ir.callees).toEqual([second, first]);
	expect(Array.from(ir.a.subarray(0, 3))).toEqual([0, 1, 0]);
});

test("a callee that no operation names is left out of the table", () => {
	const builder = functionBody();
	const used = { kind: "local", family: "live" } as const;
	const value = builder.emit(Op.FunctionValue, 0, builder.callee(used));
	builder.callee({ kind: "local", family: "unused" });
	builder.emit(Op.Return, 0, value);

	const ir = builder.finish(true);
	verifySsa(ir);
	expect(ir.callees).toEqual([used]);
});

test("constants are numbered in the order the operations first read them", () => {
	const builder = functionBody();
	const first = { specifier: null, name: "first" };
	const second = { specifier: null, name: "second" };
	const earlier = builder.constantRef(first);
	const later = builder.constantRef(second);
	builder.emit(Op.ConstantRead, 0, later);
	builder.emit(Op.ConstantRead, 0, earlier);
	builder.emit(Op.Return, 0, builder.emit(Op.ConstantRead, 0, later));

	const ir = builder.finish(true);
	verifySsa(ir);
	expect(ir.constantRefs).toEqual([second, first]);
	expect(Array.from(ir.a.subarray(0, 3))).toEqual([0, 1, 0]);
});

test("a constant that no operation reads is left out of the table", () => {
	const builder = functionBody();
	const used = { specifier: null, name: "live" };
	const value = builder.emit(Op.ConstantRead, 0, builder.constantRef(used));
	builder.constantRef({ specifier: null, name: "unused" });
	builder.emit(Op.Return, 0, value);

	const ir = builder.finish(true);
	verifySsa(ir);
	expect(ir.constantRefs).toEqual([used]);
});

test("an operand list that no operation uses is left out of the pool", () => {
	const builder = functionBody();
	const value = builder.number(7, 0);
	builder.operandList([value]);
	builder.emit(Op.Return, 0, value);

	const ir = builder.finish(true);
	verifySsa(ir);
	expect(ir.operands).toHaveLength(0);
});

test("an empty operand list starts where the lists before it end", () => {
	const builder = functionBody();
	const element = builder.number(9, 0);
	const array = builder.emit(Op.Array, 0, 0, builder.operandList([element]), 1);
	builder.emit(Op.Return, 0, array);

	const ir = builder.finish(true);
	verifySsa(ir);
	expect(ir.b[ir.op.indexOf(Op.Return)]).toBe(1);
});
