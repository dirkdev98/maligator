import { verificationEnabled } from "../shared/debug-env.ts";
import {
	validatePropertyIcIndices,
	validateRuntimeFunctionFrame,
	WIRE_CONSTANT_BIGINT,
	WIRE_CONSTANT_STRING,
	WIRE_CONSTANT_TEMPLATE,
	WIRE_CONSTANT_UNSIGNED,
	writeInstruction,
	Writer,
	writeRuntimeFunctionHeader,
	writeRuntimeFunctionPositions,
	writeRuntimeFunctionTables,
} from "./program-image-codec.ts";
import type {
	BytecodeFunction,
	BytecodeInstruction,
	RuntimeConstantRelocation,
} from "./runtime-image.ts";
import {
	visitRuntimeInstructionConstantIndices,
	vmStringValueOperand,
	vmValueOperandStringIndex,
} from "./runtime-image.ts";

/**
 * A converted portable body held as its wire record, from the instruction count through
 * the exception handlers. Constant relocation rewrites the recorded operand values and the
 * image writer copies the bytes between them, so neither walks instruction objects, and
 * the buffers can move between threads by transfer instead of a structured clone.
 */
export interface RuntimeBodyColumns {
	readonly bytes: Uint8Array;
	/** Four entries per renumbered operand: byte start, byte end, kind, current value. */
	readonly constants: Int32Array;
	/** Three entries per capture-slot instruction: IP, byte start, byte end. */
	readonly captures: Int32Array;
	/**
	 * The converted instructions. Relocation rewrites them in place; any other change to
	 * a final body's instructions makes the writer fall back to the objects.
	 */
	readonly instructions: ReadonlyArray<BytecodeInstruction>;
	readonly gcSafepoints: BytecodeFunction["gcSafepoints"];
	readonly handlers: BytecodeFunction["handlers"];
}

// Capture compaction renumbers these slots and may turn a dead store into a MOVE after
// the image is built, so the writer encodes them from the final body.
function namesCaptureSlots(instruction: BytecodeInstruction): boolean {
	return (
		instruction.opcode === "LOAD_CAPTURED" ||
		instruction.opcode === "STORE_CAPTURED" ||
		instruction.opcode === "CREATE_PRIVATE_NAMES"
	);
}

function renumberedOperandCount(instruction: BytecodeInstruction): number {
	let count = 0;
	visitRuntimeInstructionConstantIndices(instruction, (_kind, index) => {
		if (index >= 0) count++;
	});
	if (
		instruction.opcode === "CALL" ||
		instruction.opcode === "CALL_KNOWN" ||
		instruction.opcode === "CONSTRUCT"
	) {
		const named = (operand: number): number =>
			vmValueOperandStringIndex(operand) >= 0 ? 1 : 0;
		if (instruction.opcode !== "CALL_KNOWN") count += named(instruction.callee);
		if (instruction.opcode !== "CONSTRUCT") count += named(instruction.thisValue);
		for (const operand of instruction.arguments) count += named(operand);
	}
	return count;
}

export function encodeRuntimeBodyColumns(fn: BytecodeFunction): RuntimeBodyColumns {
	validatePropertyIcIndices(fn);
	const verify = verificationEnabled();
	const w = new Writer();
	const constants: Array<number> = [];
	const captures: Array<number> = [];
	const { instructions } = fn;
	w.u32(instructions.length);
	w.recordConstants(constants);
	for (let ip = 0; ip < instructions.length; ip++) {
		const instruction = instructions[ip]!;
		const start = w.length;
		const recorded = constants.length;
		writeInstruction(w, instruction);
		if (namesCaptureSlots(instruction)) captures.push(ip, start, w.length);
		if (
			verify &&
			(constants.length - recorded) / 4 !== renumberedOperandCount(instruction)
		)
			throw new Error(
				`Runtime body columns missed a constant operand of ${instruction.opcode}`,
			);
	}
	w.recordConstants(undefined);
	writeRuntimeFunctionTables(w, fn);
	return {
		bytes: w.finish(),
		constants: Int32Array.from(constants),
		captures: Int32Array.from(captures),
		instructions,
		gcSafepoints: fn.gcSafepoints,
		handlers: fn.handlers,
	};
}

function relocated(map: ReadonlyMap<number, number>, index: number): number {
	const mapped = map.get(index);
	if (mapped === undefined)
		throw new Error(`RuntimeImage removed constant ${index} still named by body columns`);
	return mapped;
}

/** Apply a constant relocation to the recorded operand values. */
export function relocateRuntimeBodyColumns(
	columns: RuntimeBodyColumns,
	{ stringOldToNew, bigintOldToNew, templateOldToNew }: RuntimeConstantRelocation,
): void {
	const { constants } = columns;
	for (let entry = 0; entry < constants.length; entry += 4) {
		const kind = constants[entry + 2]! & ~WIRE_CONSTANT_UNSIGNED;
		const value = constants[entry + 3]!;
		constants[entry + 3] =
			kind === WIRE_CONSTANT_STRING
				? relocated(stringOldToNew, value)
				: kind === WIRE_CONSTANT_BIGINT
					? relocated(bigintOldToNew, value)
					: kind === WIRE_CONSTANT_TEMPLATE
						? relocated(templateOldToNew, value)
						: vmStringValueOperand(
								relocated(stringOldToNew, vmValueOperandStringIndex(value)),
							);
	}
}

/** Whether `fn` still has the instructions and tables its columns encode. */
export function runtimeBodyColumnsMatch(
	fn: BytecodeFunction,
	columns: RuntimeBodyColumns,
): boolean {
	const { instructions } = fn;
	const original = columns.instructions;
	if (
		instructions.length !== original.length ||
		fn.gcSafepoints !== columns.gcSafepoints ||
		fn.handlers !== columns.handlers
	)
		return false;
	const { captures } = columns;
	let capture = 0;
	for (let ip = 0; ip < instructions.length; ip++) {
		if (capture < captures.length && captures[capture] === ip) {
			capture += 3;
			continue;
		}
		if (instructions[ip] !== original[ip]) return false;
	}
	return true;
}

/** Write `fn`'s record with its body copied from columns that match it. */
export function writeRuntimeFunctionColumns(
	w: Writer,
	fn: BytecodeFunction,
	columns: RuntimeBodyColumns,
	debug: boolean,
): void {
	validateRuntimeFunctionFrame(fn);
	writeRuntimeFunctionHeader(w, fn, debug);
	const { bytes, constants, captures } = columns;
	let position = 0;
	let constant = 0;
	let capture = 0;
	while (constant < constants.length || capture < captures.length) {
		// Capture-slot instructions carry no constants, so the two span lists never overlap.
		if (
			capture >= captures.length ||
			(constant < constants.length && constants[constant]! < captures[capture + 1]!)
		) {
			w.bytesFrom(bytes, position, constants[constant]!);
			const kind = constants[constant + 2]!;
			const value = constants[constant + 3]!;
			if ((kind & WIRE_CONSTANT_UNSIGNED) !== 0) w.u32(value);
			else w.i32(value);
			position = constants[constant + 1]!;
			constant += 4;
		} else {
			w.bytesFrom(bytes, position, captures[capture + 1]!);
			writeInstruction(w, fn.instructions[captures[capture]!]!);
			position = captures[capture + 2]!;
			capture += 3;
		}
	}
	w.bytesFrom(bytes, position, bytes.length);
	writeRuntimeFunctionPositions(w, fn, debug);
}
