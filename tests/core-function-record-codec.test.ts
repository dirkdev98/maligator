import { crc32 } from "node:zlib";
import { expect, it } from "vitest";
import { CoreEditor } from "../src/compiler/core/core-editor.ts";
import { lowerSemanticProgramToCore } from "../src/compiler/core/core-frontend.ts";
import {
	CoreFunctionRecordCodecError,
	decodeCoreFunctionRecord,
	encodeCoreFunctionRecord,
} from "../src/compiler/core/core-function-record-codec.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";

function construct(source: string) {
	const { program } = lowerSemanticProgramToCore(
		analyzeSourceAndRunSemanticAnalysis(source, "/entry.js"),
		{ sourceOrigins: {} },
	);
	program.finalizeConstructionGeneration();
	return program;
}

function smallestRecord() {
	const program = construct("globalThis.value = 42");
	return program.function([...program.functionIds()][0]!).functionRecord();
}

it.each([
	[
		"an async generator with a handler, switch and closure",
		`
		async function* inspect(value, select) {
			const finish = (result) => [value, result];
			try {
				const next = await select(value);
				yield next;
				switch (next) {
					case 0: return finish("zero");
					case "label": return finish("string");
					default: return finish(next);
				}
			} catch (error) {
				yield finish(error);
			}
		}
		globalThis.inspect = inspect;
		`,
	],
	[
		"an async function with a tagged template and BigInt",
		"globalThis.inspect = async (tag, value) => tag`head${await value}tail` + 7n;",
	],
])("rebuilds the original function stores for %s", (_, source) => {
	const program = construct(source);
	for (const id of program.functionIds()) {
		const original = program.function(id).functionRecord();
		const decoded = decodeCoreFunctionRecord(encodeCoreFunctionRecord(original));
		expect(program.rebuildFunctionRecord(decoded).functionRecord()).toStrictEqual(
			original,
		);
	}
});

it("preserves payload edge values and distinguishes holes from undefined", () => {
	const program = construct("globalThis.inspect = () => -0");
	const id = [...program.functionIds()][0]!;
	const editor = CoreEditor.open(program, id);
	const absent = new Array<unknown>(4);
	absent[1] = undefined;
	absent[2] = null;
	absent[3] = { ["__proto__"]: "\udc00" };
	const value = {
		utf16: "\ufeff\ud800A\udc00",
		numbers: [0, -0, NaN, -Infinity, Infinity, 4_294_967_296],
		bigints: [0n, 123456789123456789n, -987654321987654321n],
		absent,
		map: new Map([[undefined, new Set([0n, 1n])]]),
	};
	const fact = editor.addFact({
		kind: "opaque-data",
		value,
		claims: [],
		validity: { kind: "asserted", source: "fixture" },
		obligations: [],
		origin: "fixture",
	});
	editor.commit();
	const original = program.function(id).functionRecord();
	const rebuilt = program.rebuildFunctionRecord(
		decodeCoreFunctionRecord(encodeCoreFunctionRecord(original)),
	);
	expect(rebuilt.fact(fact).value).toStrictEqual(value);
});

it("preserves abandoned slots and sparse range buckets after editing", () => {
	const program = construct("globalThis.inspect = () => 1");
	const id = [...program.functionIds()][0]!;
	const original = program.function(id);
	const editor = CoreEditor.open(program, id);
	const before = original.blockTerminator(original.entry);
	const first = editor.insertInstruction(original.entry, before, "createNumber", [], {
		attributes: { value: 1 },
	});
	const use = editor.insertInstruction(
		original.entry,
		before,
		"binary",
		[first.outputs[0]!, first.outputs[0]!],
		{ attributes: { operation: "+" } },
	);
	editor.removeInstruction(use.instruction);
	editor.removeInstruction(first.instruction);
	editor.commit();

	const record = original.functionRecord();
	expect(
		program
			.rebuildFunctionRecord(decodeCoreFunctionRecord(encodeCoreFunctionRecord(record)))
			.functionRecord(),
	).toStrictEqual(record);
});

it.each([128, 32768, 0x8000_0000])(
	"preserves source-position ID %i when decoding an unaligned byte view",
	(position) => {
		const original = smallestRecord();
		const record = {
			...original,
			columns: {
				...original.columns,
				instructionSourcePosition: original.columns.instructionSourcePosition.map(
					() => position,
				),
			},
		};
		const wire = encodeCoreFunctionRecord(record);
		const inherited = new Uint8Array(wire.length + 3);
		inherited.set(wire, 1);
		expect(
			decodeCoreFunctionRecord(inherited.subarray(1, wire.length + 1)),
		).toStrictEqual(record);
	},
);

// Version 1 has a magic and version word, four tagged sections and a CRC-32 footer.
// Recomputing the checksum lets malformed fixtures exercise section validation.
function sectionOffsets(wire: Uint8Array): Array<number> {
	const view = new DataView(wire.buffer);
	const offsets: Array<number> = [];
	for (
		let offset = 8;
		offset < wire.length - 4;
		offset += 8 + view.getUint32(offset + 4, true)
	)
		offsets.push(offset);
	return offsets;
}

function addChecksum(body: Uint8Array): Uint8Array {
	const wire = new Uint8Array(body.length + 4);
	wire.set(body);
	new DataView(wire.buffer).setUint32(body.length, crc32(body), true);
	return wire;
}

function replaceWord(wire: Uint8Array, offset: number, value: number): Uint8Array {
	const body = wire.slice(0, -4);
	new DataView(body.buffer).setUint32(offset, value, true);
	return addChecksum(body);
}

it("rejects a bit flip that leaves the record structurally readable", () => {
	const wire = encodeCoreFunctionRecord(smallestRecord());
	const offset = Buffer.from(wire).indexOf(Buffer.from("/entry.js", "utf16le"));
	expect(offset).toBeGreaterThanOrEqual(0);
	wire[offset + 2] = wire[offset + 2]! ^ 1;
	expect(() => decodeCoreFunctionRecord(wire)).toThrow(CoreFunctionRecordCodecError);
});

it.each([
	["header", 0],
	["numeric columns", 1],
	["payload columns", 2],
	["free ranges", 3],
])("rejects truncation at the %s boundary", (_, section) => {
	const wire = encodeCoreFunctionRecord(smallestRecord());
	const offset = sectionOffsets(wire)[section]!;
	expect(() => decodeCoreFunctionRecord(addChecksum(wire.subarray(0, offset)))).toThrow(
		CoreFunctionRecordCodecError,
	);
});

it("rejects truncation between the final section and the checksum", () => {
	const wire = encodeCoreFunctionRecord(smallestRecord());
	expect(() => decodeCoreFunctionRecord(wire.subarray(0, -4))).toThrow(
		CoreFunctionRecordCodecError,
	);
});

it.each<[string, (wire: Uint8Array) => Uint8Array]>([
	["unknown version", (wire) => replaceWord(wire, 4, 0xffff_ffff)],
	["unknown section", (wire) => replaceWord(wire, 8, 0xffff_ffff)],
	["inflated section length", (wire) => replaceWord(wire, 12, 0xffff_ffff)],
	[
		"overlong section",
		(wire) => replaceWord(wire, 12, new DataView(wire.buffer).getUint32(12, true) + 1),
	],
	[
		"inflated numeric count",
		(wire) => replaceWord(wire, sectionOffsets(wire)[1]! + 9, 0xffff_ffff),
	],
	[
		"inflated payload count",
		(wire) => replaceWord(wire, sectionOffsets(wire)[2]! + 8, 0xffff_ffff),
	],
	[
		"unknown value tag",
		(wire) => {
			const body = wire.slice(0, -4);
			body[sectionOffsets(wire)[2]! + 12] = 0xff;
			return addChecksum(body);
		},
	],
	["trailing bytes", (wire) => addChecksum(wire.slice(0, -3))],
])("rejects a valid checksum with %s", (_, makeMalformed) => {
	const wire = makeMalformed(encodeCoreFunctionRecord(smallestRecord()));
	expect(() => decodeCoreFunctionRecord(wire)).toThrow(CoreFunctionRecordCodecError);
});

it("rejects a decoded extent past the operand column", () => {
	const record = smallestRecord();
	const invalid = {
		...record,
		columns: {
			...record.columns,
			instructionOperandStart: record.columns.instructionOperandStart.map(
				() => record.columns.operands.length + 1,
			),
		},
	};
	expect(() => decodeCoreFunctionRecord(encodeCoreFunctionRecord(invalid))).toThrow(
		CoreFunctionRecordCodecError,
	);
});
