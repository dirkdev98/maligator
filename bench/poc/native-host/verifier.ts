/**
 * Verifier throughput on Node (B6: 20,000 functions and 1.2 million wire operations
 * in at most 200 ms of verification CPU). Synthetic families get the operation
 * counts of the frozen graph's optimized functions, cycled to the function count and
 * scaled to the operation total, with straight-line code, diamonds with a join phi,
 * loops with a header phi, and calls. The PoC code generator and object writer turn
 * each family into a real object outside the clock; the clock covers `verifySsa`
 * over every family, then `verifyObject` over every object, as `emitFamily` runs
 * them. The first pass of a fresh process is the cold cost a build pays; later
 * passes show the warmed-up cost. Prints one JSON line.
 *
 *   node bench/poc/native-host/verifier.ts [functions] [operations] [passes]
 */
import * as path from "node:path";
import {
	DEFINITION_SECTION,
	DEFINITION_SEGMENT,
	definitionSymbol,
} from "../../../src/compiler/abi.ts";
import { OptionalRevisits } from "../../../src/compiler/analysis.ts";
import { arm64MachO } from "../../../src/compiler/arm64/target.ts";
import { Op } from "../../../src/compiler/ir.ts";
import type { CalleeRef, FamilyIr } from "../../../src/compiler/ir.ts";
import { generate } from "../../../src/compiler/lowering.ts";
import { writeObject } from "../../../src/compiler/macho.ts";
import { definitionRow } from "../../../src/compiler/plan.ts";
import { verifySsa } from "../../../src/compiler/verify-ssa.ts";
import { verifyObject } from "../../../src/compiler/verify.ts";
import { readLegacyGraph } from "../fixtures/legacy-graph/graph.ts";

const functionCount = Number(process.argv[2] ?? "20000");
const operationTotal = Number(process.argv[3] ?? "1200000");
const passes = Number(process.argv[4] ?? "4");
const CALLEES = 16;

function synthesize(index: number, target: number): FamilyIr {
	let state = (Math.imul(index + 1, 0x9e3779b1) ^ 0x27d4eb2f) >>> 0;
	const draw = () => {
		state ^= state << 13;
		state >>>= 0;
		state ^= state >>> 17;
		state ^= state << 5;
		state >>>= 0;
		return state;
	};
	const op: Array<number> = [];
	const a: Array<number> = [];
	const b: Array<number> = [];
	const c: Array<number> = [];
	const operands: Array<number> = [];
	const constants: Array<number> = [];
	const blockStart: Array<number> = [0];
	const emit = (code: number, left = 0, right = 0, count = 0) => {
		op.push(code);
		a.push(left);
		b.push(right);
		c.push(count);
		return op.length - 1;
	};
	const list = (values: ReadonlyArray<number>) => {
		operands.push(...values);
		return operands.length - values.length;
	};
	const endBlock = () => blockStart.push(op.length);
	// Values that dominate the current point; recent ones are the likely operands.
	let available: Array<number> = [];
	const pick = () =>
		available[available.length - 1 - (draw() % Math.min(8, available.length))]!;
	const constant = (value: number) => {
		constants.push(value);
		const result = emit(Op.Number, constants.length - 1);
		available.push(result);
		return result;
	};
	const body = (count: number) => {
		for (let step = 0; step < count; step++) {
			const choice = draw() % 10;
			let value: number;
			if (choice < 2) value = emit(Op.Number, constants.push(draw() & 0xffff) - 1);
			else if (choice < 6)
				value = emit([Op.Add, Op.Sub, Op.Mul, Op.Lt][choice - 2]!, pick(), pick());
			else if (choice < 7) value = emit(Op.StrictEq, pick(), pick());
			else if (choice < 8) value = emit(Op.Not, pick());
			else {
				const args = Array.from({ length: draw() % 4 }, pick);
				value = emit(Op.Call, draw() % CALLEES, list(args), args.length);
			}
			available.push(value);
		}
	};

	available.push(emit(Op.Param, 0), emit(Op.Param, 1));
	constant(1);
	body(1 + (draw() % 3));
	while (op.length < target - 4) {
		const pattern = draw() % 10;
		const block = blockStart.length - 1;
		if (pattern < 4) {
			body(1 + (draw() % 4));
		} else if (pattern < 6) {
			emit(Op.Jump, block + 1, list([]), 0);
			endBlock();
			body(1 + (draw() % 3));
		} else if (pattern < 9) {
			// if (cond) x = ...; else x = ...; join with a phi.
			const outer = available;
			emit(Op.Branch, emit(Op.Lt, pick(), pick()), block + 1, block + 2);
			endBlock();
			available = [...outer];
			body(1 + (draw() % 3));
			emit(Op.Jump, block + 3, list([pick()]), 1);
			endBlock();
			available = [...outer];
			body(1 + (draw() % 3));
			emit(Op.Jump, block + 3, list([pick()]), 1);
			endBlock();
			available = [...outer, emit(Op.Phi)];
		} else {
			// for (let i = start; i < bound; i = i + 1) body
			const start = pick();
			emit(Op.Jump, block + 1, list([start]), 1);
			endBlock();
			const counter = emit(Op.Phi);
			available.push(counter);
			const bound = constant(16);
			emit(Op.Branch, emit(Op.Lt, counter, bound), block + 2, block + 3);
			endBlock();
			const header = available;
			available = [...header];
			body(1 + (draw() % 4));
			const one = constant(1);
			emit(Op.Jump, block + 1, list([emit(Op.Add, counter, one)]), 1);
			endBlock();
			available = header;
		}
	}
	emit(Op.Return, pick());
	endBlock();
	const callees: Array<CalleeRef> = Array.from({ length: CALLEES }, (_, callee) => ({
		kind: "local",
		family: `callee${callee}`,
	}));
	return {
		name: `f${index}`,
		kind: "function",
		params: 2,
		functionName: `f${index}`,
		functionLength: 2,
		constructible: true,
		entry: 0,
		length: op.length,
		op: Uint8Array.from(op),
		a: Int32Array.from(a),
		b: Int32Array.from(b),
		c: Int32Array.from(c),
		position: Int32Array.from(op, (_, at) => at),
		blocks: blockStart.length - 1,
		blockStart: Int32Array.from(blockStart),
		operands: Int32Array.from(operands),
		constants: Float64Array.from(constants),
		callees,
		names: [],
		literals: [],
		bindings: [],
		closures: [],
		constantRefs: [],
	};
}

const graph = readLegacyGraph(
	path.join(import.meta.dirname, "../fixtures/legacy-graph/graph.json"),
);
const optimized = graph.functions.optimizedInstructions.map((value, index) =>
	value >= 0 ? value : graph.functions.instructions[index]!,
);
const raw = Array.from(
	{ length: functionCount },
	(_, index) => optimized[index % optimized.length]!,
);
const scale = operationTotal / raw.reduce((sum, value) => sum + value, 0);

const setupStart = performance.now();
const families = raw.map((size, index) =>
	synthesize(index, Math.max(8, Math.round(size * scale))),
);
const calleeSymbols = Array.from(
	{ length: CALLEES },
	(_, index) => `_mal_poc_callee${index}`,
);
const objects = families.map((ir) => {
	const symbol = `_mal_poc_${ir.name}`;
	const definition = definitionSymbol(symbol);
	const machine = generate(
		ir,
		{
			row: definition,
			reported: definition,
			positions: { offsets: new Int32Array(0), rows: new Int32Array(0), names: [] },
			callee: (index) => calleeSymbols[index]!,
			definition: () => {
				throw new Error("synthetic families create no closures");
			},
			calleeRow: () => {
				throw new Error("synthetic families create no function values");
			},
			guards: () => 0,
			revisits: OptionalRevisits.of(ir).left,
			layout: [],
			slots: new Map(),
		},
		arm64MachO("15.0", "26.0", false),
	);
	const written = writeObject({
		text: {
			segment: "__TEXT",
			name: "__text",
			bytes: machine.code,
			relocations: machine.relocations,
		},
		data: {
			segment: DEFINITION_SEGMENT,
			name: DEFINITION_SECTION,
			bytes: definitionRow(ir, {
				file: "synthetic.js",
				origin: { line: 1, column: 0 },
				positionCount: 0,
				positions: machine.codeSize,
				siteCount: machine.siteCount,
				keyCount: machine.keyCount,
			}),
			relocations: [{ offset: 0, symbol, kind: "pointer64" }],
		},
		symbols: [
			{ name: symbol, section: "text", offset: 0 },
			{ name: definition, section: "data", offset: 0 },
		],
		minimumOs: "15.0",
		sdk: "26.0",
	});
	return {
		bytes: written.bytes,
		expectation: {
			symbol,
			definition,
			references: new Set([...calleeSymbols, symbol]),
			frameSize: machine.frameSize,
		},
	};
});
const setupMs = performance.now() - setupStart;

const measure = (work: () => void) => {
	const cpu = process.cpuUsage();
	const thread = process.threadCpuUsage();
	const start = performance.now();
	work();
	const wallMs = performance.now() - start;
	const used = process.cpuUsage(cpu);
	const threadUsed = process.threadCpuUsage(thread);
	return {
		wallMs,
		cpuMs: (used.user + used.system) / 1000,
		mainThreadCpuMs: (threadUsed.user + threadUsed.system) / 1000,
	};
};
const runs = [];
for (let pass = 0; pass < passes; pass++) {
	const ssa = measure(() => {
		for (const ir of families) verifySsa(ir);
	});
	const object = measure(() => {
		for (const entry of objects) verifyObject(entry.bytes, entry.expectation);
	});
	runs.push({ ssa, object });
}

let operations = 0;
let blocks = 0;
let operandEntries = 0;
let objectBytes = 0;
for (const ir of families) {
	operations += ir.length;
	blocks += ir.blocks;
	operandEntries += ir.operands.length;
}
for (const entry of objects) objectBytes += entry.bytes.length;
console.log(
	JSON.stringify({
		functions: families.length,
		operations,
		blocks,
		operandEntries,
		objectBytes,
		largestFunction: Math.max(...families.map((ir) => ir.length)),
		setupMs,
		runs,
	}),
);
