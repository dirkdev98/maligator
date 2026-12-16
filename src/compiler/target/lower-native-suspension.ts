import type { NativeBodyFacts } from "./native-body-facts.ts";
import type { NativeFunctionPlan } from "./program-image.ts";
import type { BytecodeFunction } from "./runtime-image.ts";
import {
	vmExceptionHandlerTargets,
	vmInstructionReadRegisters,
	vmInstructionWriteRegisters,
} from "./runtime-image.ts";

export interface NativeSuspensionPoint {
	readonly instructionIp: number;
	// Array position is the persistent slot owned by this suspension point.
	readonly registers: ReadonlyArray<number>;
	readonly replayIps?: ReadonlyArray<number>;
	// Scalar slots can stay populated until the paired await reuses them.
	readonly skipRestoreSlots?: ReadonlyArray<number>;
	readonly skipSaveSlots?: ReadonlyArray<number>;
}

export interface NativeSuspensionPlan {
	readonly points: ReadonlyArray<NativeSuspensionPoint>;
	/** Calls whose result identity is confined to the immediately following await. */
	readonly immediateAwaitCalls: ReadonlyArray<number>;
	readonly slotCount: number;
	/**
	 * A resumed activation reads `this` from its suspended frame, so the frame keeps the
	 * receiver only when some resume can reach a `LOAD_THIS`. Arrows and direct eval read
	 * an implicit binding stored at entry, and a `this` held across a suspension is a
	 * spilled register.
	 */
	readonly retainsReceiver: boolean;
}

export function nativeSuspensionIps(fn: BytecodeFunction): Array<number> {
	const ips: Array<number> = [];
	for (const [ip, { opcode }] of fn.instructions.entries()) {
		if (opcode === "GENERATOR_START" || opcode === "YIELD" || opcode === "AWAIT")
			ips.push(ip);
	}
	return ips;
}

export function lowerNativeSuspension(
	native: NativeFunctionPlan,
	body?: Pick<NativeBodyFacts, "reads" | "writes" | "handlerTargets">,
): NativeSuspensionPlan | undefined {
	if (native.mode !== "resumable") return undefined;
	const fn = native.body;
	if (fn.instructions.length === 0) return suspensionLayout([], [], false);
	const handlers =
		body?.handlerTargets ??
		vmExceptionHandlerTargets(fn.instructions.length, fn.handlers);
	const reads = body?.reads ?? fn.instructions.map(vmInstructionReadRegisters);
	const writes = body?.writes ?? fn.instructions.map(vmInstructionWriteRegisters);
	const readCounts = new Uint32Array(fn.registerCount);
	for (const operands of reads)
		for (const register of operands) if (register >= 0) readCounts[register]!++;
	const immediateAwaitCalls = fn.instructions.flatMap((op, ip) => {
		const next = fn.instructions[ip + 1];
		return (op.opcode === "CALL" ||
			(op.opcode === "CALL_KNOWN" &&
				op.operation === "Promise.resolve" &&
				!op.construct &&
				op.argumentMode === undefined)) &&
			op.arguments.length <= 1 &&
			native.registerRepresentations[op.dst] === "boxed" &&
			readCounts[op.dst] === 1 &&
			next?.opcode === "AWAIT" &&
			next.awaitedSrc === op.dst
			? [ip]
			: [];
	});
	const starts = new Uint8Array(fn.instructions.length);
	starts[0] = 1;
	const mark = (ip: number) => {
		if (!Number.isInteger(ip) || ip < 0 || ip >= starts.length)
			throw new Error("Invalid suspension control-flow target");
		starts[ip] = 1;
	};
	for (const [ip, op] of fn.instructions.entries()) {
		if (op.opcode === "JUMP" || op.opcode === "JUMP_IF") mark(op.targetIp);
		if (handlers[ip] !== undefined) mark(handlers[ip]);
		if (ip > 0 && handlers[ip] !== handlers[ip - 1]) mark(ip);
		if (
			ip + 1 < starts.length &&
			[
				"JUMP",
				"JUMP_IF",
				"RETURN",
				"THROW",
				"TERMINAL_YIELD",
				"GENERATOR_START",
				"YIELD",
				"AWAIT",
			].includes(op.opcode)
		)
			mark(ip + 1);
	}
	const blockStarts = fn.instructions.flatMap((_, ip) => (starts[ip] ? [ip] : []));
	const blockAt = new Int32Array(fn.instructions.length);
	const blocks = blockStarts.map((start, index) => {
		const end = blockStarts[index + 1] ?? fn.instructions.length;
		blockAt.fill(index, start, end);
		const generated = new Set<number>();
		const killed = new Set<number>();
		for (let ip = start; ip < end; ip++) {
			for (const register of reads[ip]!)
				if (register >= 0 && !killed.has(register)) generated.add(register);
			for (const register of writes[ip]!) if (register >= 0) killed.add(register);
		}
		return { start, end, generated: [...generated], killed: [...killed] };
	});
	const successors = blocks.map(({ end }) => {
		const ip = end - 1;
		const op = fn.instructions[ip]!;
		const next: Array<number> = [];
		if (op.opcode === "JUMP" || op.opcode === "JUMP_IF") next.push(blockAt[op.targetIp]!);
		if (
			op.opcode !== "JUMP" &&
			op.opcode !== "RETURN" &&
			op.opcode !== "THROW" &&
			op.opcode !== "TERMINAL_YIELD" &&
			end < fn.instructions.length
		)
			next.push(blockAt[end]!);
		return [...new Set(next)];
	});
	const handlerBlocks = blocks.map(({ start }) =>
		handlers[start] === undefined ? undefined : blockAt[handlers[start]]!,
	);
	const suspensionIps = nativeSuspensionIps(fn);
	const resumed = new Uint8Array(blocks.length);
	const resumes = suspensionIps.flatMap((ip) =>
		ip + 1 < fn.instructions.length ? [blockAt[ip + 1]!] : [],
	);
	while (resumes.length > 0) {
		const block = resumes.pop()!;
		if (resumed[block] !== 0) continue;
		resumed[block] = 1;
		resumes.push(...successors[block]!);
		const handler = handlerBlocks[block];
		if (handler !== undefined) resumes.push(handler);
	}
	const retainsReceiver = blocks.some(({ start, end }, block) => {
		if (resumed[block] === 0) return false;
		for (let ip = start; ip < end; ip++)
			if (fn.instructions[ip]!.opcode === "LOAD_THIS") return true;
		return false;
	});
	const predecessors: Array<Array<number>> = blocks.map(() => []);
	for (const [block, targets] of successors.entries()) {
		for (const target of targets) predecessors[target]!.push(block);
		const handler = handlerBlocks[block];
		if (handler !== undefined && !targets.includes(handler))
			predecessors[handler]!.push(block);
	}
	const wordCount = Math.ceil(fn.registerCount / 32);
	const live = blocks.map(() => new Uint32Array(wordCount));
	const pending = blocks.map((_, block) => block);
	const queued = new Uint8Array(blocks.length).fill(1);
	const scratch = new Uint32Array(wordCount);
	while (pending.length > 0) {
		const block = pending.pop()!;
		queued[block] = 0;
		scratch.fill(0);
		for (const next of successors[block]!)
			for (let word = 0; word < wordCount; word++) scratch[word]! |= live[next]![word]!;
		for (const register of blocks[block]!.killed)
			scratch[register >>> 5]! &= ~(1 << (register & 31));
		for (const register of blocks[block]!.generated)
			scratch[register >>> 5]! |= 1 << (register & 31);
		// Every instruction shares this handler, so its incoming values survive the whole block's definitions.
		const handler = handlerBlocks[block];
		if (handler !== undefined)
			for (let word = 0; word < wordCount; word++)
				scratch[word]! |= live[handler]![word]!;
		if (scratch.every((value, word) => value === live[block]![word])) continue;
		live[block]!.set(scratch);
		for (const predecessor of predecessors[block]!) {
			if (queued[predecessor] !== 0) continue;
			queued[predecessor] = 1;
			pending.push(predecessor);
		}
	}
	const roots = new Map(
		native.gc.safepoints.map((point) => [
			point.instructionIp,
			point.outgoingRootRegisters,
		]),
	);
	const points: Array<NativeSuspensionPoint> = [];
	for (const ip of suspensionIps) {
		const op = fn.instructions[ip]!;
		const registers = new Set<number>();
		const block = blockAt[ip]!;
		const nextBlocks = [...successors[block]!];
		const handler = handlerBlocks[block];
		if (handler !== undefined) nextBlocks.push(handler);
		for (const next of nextBlocks)
			for (let word = 0; word < wordCount; word++) {
				let bits = live[next]![word]!;
				while (bits !== 0) {
					const register = word * 32 + 31 - Math.clz32(bits & -bits);
					if (
						register < fn.registerCount &&
						native.registerRepresentations[register] !== "boxed" &&
						native.registerRepresentations[register] !== "string"
					)
						registers.add(register);
					bits = (bits & (bits - 1)) >>> 0;
				}
			}
		// Only GC-owned heap locals are safe to copy; conservative handler edges can name stale bits.
		for (const register of roots.get(ip) ?? []) registers.add(register);
		if (op.opcode === "YIELD" || op.opcode === "AWAIT") {
			registers.delete(op.valueDst);
			registers.delete(op.modeDst);
		}
		const ordered = [...registers].sort((a, b) => a - b);
		points.push({ instructionIp: ip, registers: ordered });
	}
	return suspensionLayout(points, immediateAwaitCalls, retainsReceiver);
}

export function compactNativeSuspension(
	native: NativeFunctionPlan,
	plan: NativeSuspensionPlan | undefined,
	rematerializedConstantIps: ReadonlyArray<number>,
): NativeSuspensionPlan | undefined {
	if (plan === undefined) return undefined;
	const { instructions, handlers } = native.body;
	const constants = new Map<number, number>();
	for (const ip of rematerializedConstantIps) {
		const op = instructions[ip]!;
		if (!("dst" in op)) throw new Error("Rematerialized constant lacks a destination");
		constants.set(op.dst, ip);
	}
	const jumpTargets = new Set(
		instructions.flatMap((op) =>
			op.opcode === "JUMP" || op.opcode === "JUMP_IF" ? [op.targetIp] : [],
		),
	);
	const points = plan.points.map((point) => {
		const registers = new Set(
			point.registers.filter((register) => !constants.has(register)),
		);
		const replayIps: Array<number> = [];
		if (handlers.length === 0 && instructions[point.instructionIp]!.opcode === "AWAIT") {
			const writes = new Map<number, number>();
			// A straight-line producer must execute before this await on every incoming path.
			for (let ip = point.instructionIp; ip > 0 && !jumpTargets.has(ip);) {
				const op = instructions[--ip]!;
				if (
					op.opcode === "AWAIT" ||
					op.opcode === "YIELD" ||
					op.opcode === "GENERATOR_START" ||
					op.opcode === "JUMP" ||
					op.opcode === "JUMP_IF" ||
					op.opcode === "RETURN" ||
					op.opcode === "THROW" ||
					op.opcode === "TERMINAL_YIELD"
				)
					break;
				for (const register of vmInstructionWriteRegisters(op))
					if (!writes.has(register)) writes.set(register, ip);
			}
			const required = new Set<number>();
			for (const [register, ip] of writes) {
				const op = instructions[ip]!;
				if (
					!registers.has(register) ||
					required.has(register) ||
					native.registerRepresentations[register] !== "number" ||
					op.opcode !== "BINARY" ||
					(op.operator !== "+" && op.operator !== "-" && op.operator !== "*")
				)
					continue;
				const operands = [op.left, op.right];
				if (
					!operands.every((operand) => {
						const constantIp = constants.get(operand);
						if (constantIp !== undefined) {
							const constant = instructions[constantIp]!;
							return (
								constant.opcode === "CREATE_F64" || constant.opcode === "CREATE_NUMBER"
							);
						}
						const rep = native.registerRepresentations[operand];
						return (
							(rep === "int32" || rep === "number") &&
							registers.has(operand) &&
							(writes.get(operand) ?? -1) < ip
						);
					})
				)
					continue;
				// Pin the inputs in the snapshot so replay never depends on another recipe.
				for (const operand of operands) required.add(operand);
				registers.delete(register);
				replayIps.push(ip);
			}
		}
		return {
			...point,
			registers: [...registers],
			...(replayIps.length === 0 ? {} : { replayIps }),
		};
	});
	return suspensionLayout(
		retainScalarSlots(native, points),
		plan.immediateAwaitCalls,
		plan.retainsReceiver,
	);
}

function retainScalarSlots(
	native: NativeFunctionPlan,
	points: ReadonlyArray<NativeSuspensionPoint>,
): ReadonlyArray<NativeSuspensionPoint> {
	const { instructions, handlers } = native.body;
	if (points.length < 2 || handlers.length !== 0) return points;
	const successors = instructions.map((op, ip) => {
		switch (op.opcode) {
			case "JUMP":
				return [op.targetIp];
			case "JUMP_IF":
				return ip + 1 < instructions.length ? [op.targetIp, ip + 1] : [op.targetIp];
			case "RETURN":
			case "THROW":
			case "TERMINAL_YIELD":
				return [];
			default:
				return ip + 1 < instructions.length ? [ip + 1] : [];
		}
	});
	const predecessors: Array<Array<number>> = instructions.map(() => []);
	for (const [ip, targets] of successors.entries())
		for (const target of targets) predecessors[target]!.push(ip);
	const suspensionIps = new Set(points.map((point) => point.instructionIp));
	const layout = points.map((point) => ({
		...point,
		skipRestoreSlots: [] as Array<number>,
		skipSaveSlots: [] as Array<number>,
	}));
	for (let index = 0; index + 1 < layout.length; index++) {
		const source = layout[index]!;
		const target = layout[index + 1]!;
		if (
			instructions[source.instructionIp]!.opcode !== "AWAIT" ||
			instructions[target.instructionIp]!.opcode !== "AWAIT"
		)
			continue;
		const candidates = source.registers.flatMap((register, slot) => {
			const rep = native.registerRepresentations[register];
			return (rep === "int32" || rep === "number" || rep === "boolean") &&
				target.registers[slot] === register
				? [slot]
				: [];
		});
		if (candidates.length === 0) continue;

		// All executions reaching the second await must enter through this resume.
		// Other exits may unwind, provided they never need the deferred local.
		const visited = new Set([source.instructionIp]);
		const pending = [source.instructionIp + 1];
		let complete = true;
		while (pending.length !== 0) {
			const ip = pending.pop()!;
			if (visited.has(ip)) continue;
			visited.add(ip);
			if (ip === target.instructionIp) continue;
			const next = successors[ip]!;
			if (suspensionIps.has(ip) || next.some((successor) => successor <= ip)) {
				complete = false;
				break;
			}
			pending.push(...next);
		}
		if (
			!complete ||
			!visited.has(target.instructionIp) ||
			[...visited].some(
				(ip) =>
					ip !== source.instructionIp &&
					predecessors[ip]!.some((predecessor) => !visited.has(predecessor)),
			)
		)
			continue;
		const touched = new Set([
			...vmInstructionWriteRegisters(instructions[source.instructionIp]!),
			...(source.replayIps ?? []).flatMap((ip) =>
				vmInstructionReadRegisters(instructions[ip]!),
			),
			...vmInstructionReadRegisters(instructions[target.instructionIp]!),
		]);
		for (const ip of visited) {
			if (ip === source.instructionIp || ip === target.instructionIp) continue;
			for (const register of vmInstructionReadRegisters(instructions[ip]!))
				touched.add(register);
			for (const register of vmInstructionWriteRegisters(instructions[ip]!))
				touched.add(register);
		}
		for (const slot of candidates) {
			if (touched.has(source.registers[slot]!)) continue;
			source.skipRestoreSlots.push(slot);
			target.skipSaveSlots.push(slot);
		}
	}
	return layout.map(({ skipRestoreSlots, skipSaveSlots, ...point }) => ({
		...point,
		...(skipRestoreSlots.length === 0 ? {} : { skipRestoreSlots }),
		...(skipSaveSlots.length === 0 ? {} : { skipSaveSlots }),
	}));
}

function suspensionLayout(
	points: ReadonlyArray<NativeSuspensionPoint>,
	immediateAwaitCalls: ReadonlyArray<number>,
	retainsReceiver: boolean,
): NativeSuspensionPlan {
	const spills = points.reduce(
		(count, point) => Math.max(count, point.registers.length),
		0,
	);
	return {
		points,
		immediateAwaitCalls,
		slotCount: spills,
		retainsReceiver,
	};
}
