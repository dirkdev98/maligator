import { expect, test } from "vitest";
import { compact, indexPhis, Op, toGraph } from "../../src/compiler/ir.ts";
import { SsaBuilder } from "../../src/compiler/ssa.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";

function functionBody(params = 0): SsaBuilder {
	return new SsaBuilder({
		name: "f",
		kind: "function",
		params,
		functionName: "f",
		functionLength: params,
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

test.each([
	["collapses equal inputs", true],
	["keeps distinct inputs in predecessor order", false],
] as const)("a late predecessor %s", (_, equal) => {
	const builder = functionBody(1);
	const condition = builder.emit(Op.Param, 1, 0);
	const first = builder.number(7, 2);
	const second = equal ? first : builder.number(11, 3);
	const variable = builder.newVariable();
	const left = builder.newBlock();
	const right = builder.newBlock();
	const join = builder.newBlock();
	builder.branch(condition, left, right, 4);

	builder.switchTo(left);
	builder.seal(left);
	builder.write(variable, first);
	builder.jump(join, 5);
	builder.switchTo(join);
	const read = builder.read(variable, 6);
	builder.emit(Op.Return, 7, read);

	builder.switchTo(right);
	builder.seal(right);
	builder.write(variable, second);
	builder.jump(join, 8);
	builder.seal(join);
	expect(builder.resolve(read)).toBe(equal ? first : read);
	if (equal) expect(builder.literalOf(read)).toEqual({ op: Op.Number, number: 7 });

	const ir = builder.finish(true);
	for (const revision of [ir, compact(toGraph(ir))]) {
		verifySsa(revision);
		const result = revision.a[revision.op.indexOf(Op.Return)]!;
		expect(revision.position[revision.op.indexOf(Op.Return)]).toBe(7);
		if (equal) {
			expect(revision.op[result]).toBe(Op.Number);
			expect(revision.constants[revision.a[result]!]).toBe(7);
		} else {
			expect(revision.op[result]).toBe(Op.Phi);
			const { phiStart, phiValues } = indexPhis(revision);
			expect(
				Array.from(
					phiValues.subarray(phiStart[result], phiStart[result + 1]),
					(value) => revision.constants[revision.a[value]!],
				),
			).toEqual([7, 11]);
		}
	}
});

function joinWith(
	builder: SsaBuilder,
	variable: number,
	condition: number,
	value: number,
): number {
	const unchanged = builder.newBlock();
	const set = builder.newBlock();
	const join = builder.newBlock();
	builder.branch(condition, unchanged, set, 0);
	builder.switchTo(unchanged);
	builder.seal(unchanged);
	builder.jump(join, 0);
	builder.switchTo(set);
	builder.seal(set);
	builder.write(variable, value);
	builder.jump(join, 0);
	builder.switchTo(join);
	builder.seal(join);
	return builder.read(variable, 0);
}

test.each([
	["rechecks dependent joins when the loop's value forwards", true],
	["keeps distinct inputs when the loop carries another value", false],
] as const)("%s", (_, staysEqual) => {
	const builder = functionBody(1);
	const condition = builder.emit(Op.Param, 0, 0);
	const value = builder.number(7, 0);
	const next = staysEqual ? value : builder.number(11, 0);
	const variable = builder.newVariable();
	builder.write(variable, value);
	const loop = builder.enterLoop(0);
	const initial = builder.read(variable, 0);
	const one = joinWith(builder, variable, condition, value);
	const two = joinWith(builder, variable, condition, value);
	expect([initial, one, two].map((phi) => builder.operation(phi))).toEqual([
		Op.Phi,
		Op.Phi,
		Op.Phi,
	]);

	const back = builder.newBlock();
	const exit = builder.newBlock();
	builder.branch(condition, back, exit, 0);
	builder.switchTo(back);
	builder.seal(back);
	builder.write(variable, next);
	builder.jump(loop, 0);
	builder.seal(loop);
	builder.switchTo(exit);
	builder.seal(exit);
	builder.emit(Op.Return, 0, two);

	const ir = builder.finish(true);
	verifySsa(ir);
	expect(Array.from(ir.op).filter((op) => op === Op.Phi)).toHaveLength(
		staysEqual ? 0 : 3,
	);
	const result = ir.a[ir.op.indexOf(Op.Return)]!;
	expect(ir.op[result]).toBe(staysEqual ? Op.Number : Op.Phi);
	if (staysEqual) expect(ir.constants[ir.a[result]!]).toBe(7);
});

test("captured literals survive cloning and keep their original payloads", () => {
	const owner = functionBody();
	const child = functionBody();
	const values = [
		owner.number(-0, 0),
		owner.emit(Op.String, 0, owner.propertyName("sample")),
		owner.emit(Op.Boolean, 0, 1),
		owner.emit(Op.Null, 0),
		owner.emit(Op.Undefined, 0),
	];
	const copied = values.map((value) =>
		child.emitLiteral(structuredClone(owner.literalOf(value)!), 5),
	);
	const list = child.emit(Op.Array, 5, 0, child.operandList(copied), copied.length);
	child.emit(Op.Return, 5, list);
	const ir = child.finish(true);
	verifySsa(ir);
	expect(Array.from(ir.op.subarray(0, 5))).toEqual([
		Op.Number,
		Op.String,
		Op.Boolean,
		Op.Null,
		Op.Undefined,
	]);
	expect(Object.is(ir.constants[ir.a[0]!], -0)).toBe(true);
	expect(ir.names[ir.a[1]!]).toBe("sample");
	expect(ir.a[2]).toBe(1);
});

test("a function that is built after the rewrite of a shorter one keeps all of its operations", () => {
	function numbers(count: number) {
		const builder = functionBody();
		for (let at = 1; at < count; at++) builder.number(at, at);
		builder.emit(Op.Return, count, builder.number(count, count));
		return builder.finish(false);
	}
	const shorter = numbers(550);
	// Holds the columns that grew with the first function, so the rewrite gets others.
	const around = functionBody();
	compact(toGraph(shorter));

	const longer = numbers(600);
	verifySsa(longer);
	expect(longer.length).toBe(601);
	around.emit(Op.Return, 0, around.number(1, 0));
	expect(around.finish(false).length).toBe(2);
});
