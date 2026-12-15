import type { CoreEditor } from "./core-editor.ts";
import { coreTerminatorInput } from "./core-ir-control-flow.ts";
import type { CoreControlFlow, CoreNaturalLoop } from "./core-ir-control-flow.ts";
import { coreInstructionEffects } from "./core-ir-opcodes.ts";
import { coreRepresentationCanWiden } from "./core-ir.ts";
import type {
	AppendCoreInstructionOptions,
	CoreBlockId,
	CoreEdge,
	CoreExceptionHandler,
	CoreInstructionId,
	CoreValueId,
} from "./core-ir.ts";
import { literalDefinition, literalResult } from "./core-literal-graph.ts";
import * as Op from "./core-opcode-ids.ts";
import type { CoreFunctionStore } from "./core-store.ts";

const MAX_TRACE_INSTRUCTIONS = 48;
const MAX_CARRIED_CELLS = 4;
const MAX_SECTION_CELLS = 4;
const comparisons = new Set(["<", "<=", ">", ">=", "===", "!=="]);
const arithmetic = new Set(["+", "-", "*"]);
const numericUnary = new Set(["+", "-", "increment", "decrement"]);
const otherConstants = new Set([
	Op.createString,
	Op.createUndefined,
	Op.createNull,
	Op.createBoolean,
]);

function parameters(fn: CoreFunctionStore, block: CoreBlockId) {
	const start = fn.kernel.blockParameterStart(block);
	return Array.from({ length: fn.kernel.blockParameterCount(block) }, (_, i) =>
		fn.kernel.blockParameterValue(start + i),
	);
}

function operands(fn: CoreFunctionStore, instruction: CoreInstructionId) {
	const start = fn.kernel.instructionOperandStart(instruction);
	return Array.from({ length: fn.kernel.instructionOperandCount(instruction) }, (_, i) =>
		fn.kernel.operandAt(start + i),
	);
}

function blockHandler(
	fn: CoreFunctionStore,
	block: CoreBlockId,
): CoreExceptionHandler | undefined {
	const handler = fn.kernel.blockHandlerBlock(block);
	if (handler === undefined) return;
	const start = fn.kernel.blockHandlerArgumentStart(block);
	return {
		block: handler,
		arguments: Array.from(
			{ length: fn.kernel.blockHandlerArgumentCount(block) },
			(_, i) => fn.kernel.handlerArgumentAt(start + i),
		),
	};
}

function nullishTest(fn: CoreFunctionStore, id: CoreInstructionId) {
	if (fn.instructionCode(id) !== Op.binary) return;
	const operator = fn.instructionAttributes(id).operator;
	if (operator !== "==" && operator !== "!=") return;
	const [left, right] = operands(fn, id);
	for (const [literal, subject] of [
		[left!, right!],
		[right!, left!],
	] as const) {
		const definition = literalDefinition(fn, literal);
		if (definition === undefined) continue;
		const op = fn.instructionCode(definition);
		if (op === Op.createNull || op === Op.createUndefined)
			return { subject, negated: operator === "==" };
	}
	return;
}

function closureGuard(op: number) {
	return op === Op.guardFunctionIndex || op === Op.guardClosureEnvironment;
}

interface Step {
	readonly block: CoreBlockId;
	readonly next: CoreEdge;
	readonly condition?: CoreValueId;
	readonly negated?: boolean;
	readonly nonNull?: CoreValueId;
	readonly instructions: ReadonlyArray<CoreInstructionId>;
}

interface Cell {
	readonly attributes: { readonly functionIndex: number; readonly index: number };
	read: boolean;
	written: boolean;
	incoming: boolean;
}

interface Trace {
	readonly trace: Array<Step>;
	readonly captureKeys: ReadonlyMap<CoreInstructionId, string>;
	readonly cells: Map<string, Cell>;
	readonly integer: boolean;
}

interface WholeLoop extends Trace {
	readonly entry: CoreEdge;
	readonly headerParameters: Array<CoreValueId>;
	readonly returnValue?: CoreValueId;
}

interface Section extends Trace {
	readonly tail: CoreInstructionId;
}

function sameHandler(
	left: CoreExceptionHandler | undefined,
	right: CoreExceptionHandler | undefined,
) {
	return (
		left?.block === right?.block &&
		(left === undefined ||
			(right !== undefined &&
				left.arguments.length === right.arguments.length &&
				left.arguments.every((v, i) => v === right.arguments[i])))
	);
}

function mayObserveOrChangeState(fn: CoreFunctionStore, instruction: CoreInstructionId) {
	const effects = coreInstructionEffects(fn, instruction);
	return (
		effects.callsUserCode ||
		effects.mayThrow ||
		effects.mayGc ||
		effects.maySuspend ||
		effects.writes.length > 0
	);
}

// Every accepted operation has a non-observable replacement. In particular a generic
// addition, conversion or property read must never be copied into the speculative path.
function traceOperation(
	fn: CoreFunctionStore,
	id: CoreInstructionId,
	cells: Map<string, Cell>,
	captureKeys: Map<CoreInstructionId, string>,
) {
	const op = fn.instructionCode(id);
	const a = fn.instructionAttributes(id);
	if (
		(op === Op.loadCaptured || op === Op.loadProperty || op === Op.loadPropertyStatic) &&
		!["boxed", "i32", "f64"].includes(fn.valueRepresentation(literalResult(fn, id)))
	)
		return;
	switch (op) {
		case Op.loadCaptured:
		case Op.storeCaptured: {
			if (
				typeof a.functionIndex !== "number" ||
				a.functionIndex < 0 ||
				typeof a.index !== "number" ||
				a.index < 0
			)
				return;
			const key = `${a.functionIndex}:${a.index}`;
			captureKeys.set(id, key);
			let cell = cells.get(key);
			if (!cell) {
				cell = {
					attributes: { functionIndex: a.functionIndex, index: a.index },
					read: false,
					written: false,
					incoming: false,
				};
				cells.set(key, cell);
			}
			if (op === Op.loadCaptured) {
				cell.read = true;
				cell.incoming ||= !cell.written;
			} else cell.written = true;
			return "integer";
		}
		case Op.createNumber:
		case Op.createF64:
			return typeof a.value === "number" &&
				(a.value | 0) === a.value &&
				!Object.is(a.value, -0)
				? "integer"
				: "number";
		case Op.binary:
			if (typeof a.operator !== "string") return;
			// Strict equality guards both operands as numbers. Against a constant of another
			// type that guard fails on every call, so the loop could never stay promoted.
			if (
				(a.operator === "===" || a.operator === "!==") &&
				operands(fn, id).some((value) => {
					const definition = literalDefinition(fn, value);
					return (
						definition !== undefined && otherConstants.has(fn.instructionCode(definition))
					);
				})
			)
				return;
			if (a.operator === "+" || comparisons.has(a.operator) || nullishTest(fn, id))
				return "integer";
			return arithmetic.has(a.operator) ? "number" : undefined;
		case Op.unary:
			if (typeof a.operator !== "string" || !numericUnary.has(a.operator)) return;
			return a.operator === "-" ? "number" : "integer";
		case Op.callKnown:
			return a.operation === "Number" &&
				!a.construct &&
				a.argumentMode === undefined &&
				fn.kernel.instructionOperandCount(id) === 2
				? "integer"
				: undefined;
		case Op.loadProperty:
		case Op.loadPropertyStatic:
			return "integer";
		case Op.guardFunctionIndex:
		case Op.guardClosureEnvironment:
			return mayObserveOrChangeState(fn, id) ? undefined : "integer";
		case Op.move: {
			const source = fn.kernel.operandAt(fn.kernel.instructionOperandStart(id));
			return coreRepresentationCanWiden(
				fn.valueRepresentation(source),
				fn.valueRepresentation(literalResult(fn, id)),
			)
				? "integer"
				: undefined;
		}
		default:
			return;
	}
}

function planTrace(
	fn: CoreFunctionStore,
	loop: CoreNaturalLoop,
	cfg: CoreControlFlow,
	start?: CoreInstructionId,
): (Trace & { tail?: CoreInstructionId }) | undefined {
	const entry = start === undefined ? loop.header : fn.instructionBlock(start);
	const handler = blockHandler(fn, entry);
	if (start === undefined && handler) return;
	const seen = new Set<CoreBlockId>();
	const steps: Array<Step> = [];
	const slots = new Map<string, Cell>();
	const captureKeys = new Map<CoreInstructionId, string>();
	let block = entry;
	let count = 0;
	let integer = true;
	function finish(): Trace | undefined {
		const cells = new Map([...slots].filter(([, cell]) => cell.written));
		if (
			(start !== undefined && cells.size > MAX_SECTION_CELLS) ||
			![...cells.values()].some((cell) => cell.read)
		)
			return;
		return { trace: steps, cells, integer, captureKeys };
	}
	while (loop.blocks.has(block) && !seen.has(block) && cfg.dominates(entry, block)) {
		if (!sameHandler(handler, blockHandler(fn, block))) return;
		seen.add(block);
		const end = coreTerminatorInput(fn, fn.blockTerminator(block));
		const body = [...fn.bodyInstructionIds(block)];
		const instructions =
			block === entry && start !== undefined ? body.slice(body.indexOf(start)) : body;
		if (
			block === entry &&
			start !== undefined &&
			handler?.arguments.some((value) => {
				const definition = literalDefinition(fn, value);
				return definition !== undefined && instructions.includes(definition);
			})
		)
			return;
		for (const [i, id] of instructions.entries()) {
			if (++count > MAX_TRACE_INSTRUCTIONS) return;
			// A zero-trip exit may have executed the header. Its effects cannot be deferred to the latch.
			if (
				start === undefined &&
				block === loop.header &&
				fn.instructionCode(id) === Op.storeCaptured
			)
				return;
			const kind = traceOperation(fn, id, slots, captureKeys);
			if (kind === undefined) {
				// Join before the observer. Since entry dominates every trace block and
				// does not dominate the successor, only explicit edge arguments can escape.
				if (
					start === undefined ||
					fn.kernel.instructionResultCount(id) !== 0 ||
					fn.instructionEffectRefinement(id) !== undefined ||
					i !== instructions.length - 1 ||
					end.kind !== "jump" ||
					cfg.dominates(entry, end.edge.block) ||
					seen.has(end.edge.block)
				)
					return;
				if (!mayObserveOrChangeState(fn, id)) return;
				steps.push({ block, next: end.edge, instructions: instructions.slice(0, i) });
				const plan = finish();
				return plan && plan.cells.size >= 2 ? { ...plan, tail: id } : undefined;
			}
			integer &&= kind === "integer";
		}
		let next: CoreEdge;
		if (end.kind === "jump") {
			next = end.edge;
			steps.push({ block, next, instructions });
		} else if (end.kind === "branch") {
			const condition = literalDefinition(fn, end.condition);
			const consequentInside = loop.blocks.has(end.consequent.block);
			const alternateInside = loop.blocks.has(end.alternate.block);
			let nonNull: CoreValueId | undefined;
			let negated = false;
			if (start === undefined && block === loop.header) {
				if (condition === undefined || alternateInside || !consequentInside) return;
			} else if (start === undefined && consequentInside !== alternateInside) {
				// Replay from the original header to take the exit with this iteration's writes.
				negated = alternateInside;
			} else {
				if (condition === undefined) return;
				if (!closureGuard(fn.instructionCode(condition))) {
					const test = nullishTest(fn, condition);
					if (!test) return;
					negated = test.negated;
					nonNull = test.subject;
				}
			}
			next = negated ? end.alternate : end.consequent;
			steps.push({
				block,
				next,
				condition: end.condition,
				nonNull,
				negated,
				instructions,
			});
		} else return;
		block = next.block;
	}
	return start === undefined && block === entry ? finish() : undefined;
}

function capturedLoopTrace(
	fn: CoreFunctionStore,
	loop: CoreNaturalLoop,
	cfg: CoreControlFlow,
): WholeLoop | undefined {
	const headerExit = loop.exits.find(({ from }) => from === loop.header);
	if (
		!loop.canonical ||
		loop.preheader === undefined ||
		loop.blocks.size > 12 ||
		loop.latches.size !== 1 ||
		headerExit === undefined
	)
		return;
	const entry = coreTerminatorInput(fn, fn.blockTerminator(loop.preheader));
	if (entry.kind !== "jump" || entry.edge.block !== loop.header) return;
	const headerParameters = parameters(fn, loop.header);
	if (
		headerParameters.length > 6 ||
		headerParameters.some(
			(v) => !["boxed", "f64", "i32"].includes(fn.valueRepresentation(v)),
		)
	)
		return;
	const plan = planTrace(fn, loop, cfg);
	if (
		!plan ||
		(!plan.integer && headerParameters.some((v) => fn.valueRepresentation(v) === "i32"))
	)
		return;
	const exit = headerExit.to;
	const end = coreTerminatorInput(fn, fn.blockTerminator(exit));
	const returnValue =
		end.kind === "return" &&
		fn.blockFirstInstruction(exit) === fn.blockTerminator(exit) &&
		fn.kernel.blockParameterCount(exit) === 0
			? end.value
			: undefined;
	return { ...plan, entry: entry.edge, headerParameters, returnValue };
}

/**
 * Speculate one iteration at a time. Only data probes and primitive arithmetic may
 * precede its commit, so a failed check resumes the original header with exactly the
 * preceding iteration's bindings. The backedge can service another fiber: publish
 * before it and invalidate retained reads if service took place.
 */
export function promoteCapturedLoop(
	fn: CoreFunctionStore,
	loop: CoreNaturalLoop,
	cfg: CoreControlFlow,
	open: () => CoreEditor,
): boolean {
	const whole = capturedLoopTrace(fn, loop, cfg);
	let section: Section | undefined;
	if (!whole && loop.blocks.size <= 32) {
		for (const block of loop.blocks) {
			const start = [...fn.bodyInstructionIds(block)].find(
				(id) => fn.instructionCode(id) === Op.loadCaptured,
			);
			if (start !== undefined) {
				const candidate = planTrace(fn, loop, cfg, start);
				if (candidate?.tail !== undefined)
					section = { ...candidate, tail: candidate.tail };
			}
			if (section) break;
		}
	}
	const plan = whole ?? section;
	if (!plan) return false;
	const { trace, cells, integer, captureKeys } = plan;
	const headerParameters = whole?.headerParameters ?? [];
	const editor = open();
	const handler = section ? blockHandler(fn, trace[0]!.block) : undefined;
	const create = () => {
		const block = editor.createBlock();
		if (handler) editor.setHandler(block, handler.block, handler.arguments);
		return block;
	};
	const first = create();
	const carried = whole
		? [...cells].filter(([, cell]) => cell.incoming).slice(0, MAX_CARRIED_CELLS)
		: [];
	const fastHeader = whole
		? editor.createBlock(
				[...headerParameters, ...carried].map(() => ({
					representation: integer ? "i32" : "f64",
				})),
			)
		: first;
	const locals = parameters(fn, fastHeader);
	const current = new Map<CoreValueId, CoreValueId>();
	const dynamic = new Set<CoreValueId>(locals);
	const scalarCells = new Map<string, CoreValueId>(
		carried.map(([key], i) => [key, locals[headerParameters.length + i]!]),
	);
	let admission = first,
		fast = fastHeader;
	// While set, the trace's header is evaluated once on the entry values in admission.
	let onEntry = false;
	const pure = (value: CoreValueId) => !!whole && !dynamic.has(value);
	const append = (
		hoist: boolean,
		opcode: string,
		args: ReadonlyArray<CoreValueId>,
		options?: AppendCoreInstructionOptions,
	) => {
		const { outputs } = editor.appendInstruction(
			onEntry || (hoist && whole) ? admission : fast,
			opcode,
			args,
			options,
		);
		if (!hoist && !onEntry) for (const value of outputs) dynamic.add(value);
		return outputs;
	};
	const bailout = create();
	if (whole) {
		editor.replaceTerminator(loop.preheader!, {
			kind: "jump",
			edge: { block: first, arguments: [] },
		});
		const fromHeader = headerParameters.map((v, i) =>
			fn.valueRepresentation(v) === fn.valueRepresentation(locals[i]!)
				? locals[i]!
				: editor.appendInstruction(bailout, "move", [locals[i]!], {
						outputRepresentations: [fn.valueRepresentation(v)],
					}).outputs[0]!,
		);
		editor.setTerminator(bailout, {
			kind: "jump",
			edge: { block: loop.header, arguments: fromHeader },
		});
	} else {
		const anchor = trace[0]!.block;
		const original = coreTerminatorInput(fn, fn.blockTerminator(anchor));
		const body = [...fn.bodyInstructionIds(anchor)];
		for (const id of body.slice(body.indexOf(trace[0]!.instructions[0]!)))
			editor.moveInstruction(id, bailout);
		editor.setTerminator(bailout, original);
		editor.replaceTerminator(anchor, {
			kind: "jump",
			edge: { block: first, arguments: [] },
		});
	}
	const check = (hoist: boolean, condition: CoreValueId, negated = false) => {
		const admitted = onEntry || (hoist && !!whole);
		const next = create();
		const success = { block: next, arguments: [] };
		const fallback = admitted ? whole!.entry : { block: bailout, arguments: [] };
		editor.setTerminator(admitted ? admission : fast, {
			kind: "branch",
			condition,
			consequent: negated ? fallback : success,
			alternate: negated ? success : fallback,
		});
		if (admitted) admission = next;
		else fast = next;
	};
	const nonNull = new Set<CoreValueId>();
	const nonNullBranches: Array<{
		value: CoreValueId;
		condition: CoreValueId;
		negated: boolean;
	}> = [];
	const int32 = (n: number) =>
		append(true, "createNumber", [], {
			attributes: { value: n },
			outputRepresentations: ["i32"],
		})[0]!;
	// A failed sum still produces an i32. A section can finish its probes and test all sums before publishing.
	const pendingChecks: Array<CoreValueId> = [];
	const checkedAdd = (left: CoreValueId, right: CoreValueId) => {
		nonNull.add(left);
		nonNull.add(right);
		const hoist = pure(left) && pure(right);
		const [result, success] = append(hoist, "checkedInt32Add", [left, right], {
			outputRepresentations: ["i32", "boolean"],
		});
		if (section) pendingChecks.push(success!);
		else check(hoist, success!);
		return result!;
	};
	const numbers = new Map<CoreValueId, CoreValueId>();
	const number = (value: CoreValueId) => {
		nonNull.add(value);
		const representation = fn.valueRepresentation(value);
		if (representation === (integer ? "i32" : "f64")) return value;
		const prior = numbers.get(value);
		if (prior !== undefined) return prior;
		if (!integer && representation === "i32") {
			const scalar = append(pure(value), "move", [value], {
				outputRepresentations: ["f64"],
			})[0]!;
			numbers.set(value, scalar);
			return scalar;
		}
		if (integer) {
			const definition = literalDefinition(fn, value);
			const literal =
				definition !== undefined &&
				(fn.instructionCode(definition) === Op.createF64 ||
					fn.instructionCode(definition) === Op.createNumber)
					? fn.instructionAttributes(definition).value
					: undefined;
			const scalar =
				typeof literal === "number" &&
				(literal | 0) === literal &&
				!Object.is(literal, -0)
					? int32(literal)
					: checkedAdd(value, int32(0));
			numbers.set(value, scalar);
			return scalar;
		}
		const hoist = pure(value);
		const numeric = append(hoist, "typeofCompare", [value], {
			attributes: { expected: "number", negated: false },
			outputRepresentations: ["boolean"],
		})[0]!;
		check(hoist, numeric);
		const scalar = append(hoist, "unary", [value], {
			attributes: { operator: "+" },
			outputRepresentations: ["f64"],
		})[0]!;
		numbers.set(value, scalar);
		return scalar;
	};
	const initial: Array<CoreValueId> = [];
	if (whole) {
		const epoch = append(true, "readServiceEpoch", [], {
			outputRepresentations: ["f64"],
		})[0]!;
		initial.push(...whole.entry.arguments.map(number));
		for (const [, cell] of carried)
			initial.push(
				number(append(true, "loadCaptured", [], { attributes: cell.attributes })[0]!),
			);
		for (const [i, v] of headerParameters.entries()) current.set(v, locals[i]!);
		check(
			false,
			append(false, "guardServiceEpoch", [epoch], {
				outputRepresentations: ["boolean"],
			})[0]!,
		);
	}
	if (section) {
		for (const [key, cell] of cells)
			if (cell.incoming)
				scalarCells.set(
					key,
					append(false, "loadCaptured", [], { attributes: cell.attributes })[0]!,
				);
	}
	const map = (v: CoreValueId) => current.get(v) ?? v;
	const additions = new Set(
		section && integer
			? trace.flatMap((step) =>
					step.instructions
						.filter(
							(id) =>
								fn.instructionCode(id) === Op.binary &&
								fn.instructionAttributes(id).operator === "+",
						)
						.flatMap((id) => operands(fn, id)),
				)
			: [],
	);
	const captures = new Map<string, CoreValueId>();
	const translate = (id: CoreInstructionId) => {
		const op = fn.instructionCode(id);
		const args = operands(fn, id).map(map);
		const a = fn.instructionAttributes(id);
		let value: CoreValueId;
		if (op === Op.storeCaptured) {
			scalarCells.set(captureKeys.get(id)!, number(args[0]!));
			return;
		}
		if (op === Op.loadCaptured) {
			const key = captureKeys.get(id)!;
			const existing = scalarCells.get(key) ?? captures.get(key);
			if (existing !== undefined) value = existing;
			else {
				const written = cells.has(key);
				value = append(!written, "loadCaptured", [], {
					attributes: { functionIndex: a.functionIndex, index: a.index },
				})[0]!;
				// The latch publishes a new value for each written cell. An admission
				// read for the zero-trip header cannot supply the fast header.
				if (!written) captures.set(key, value);
				else if (!onEntry) scalarCells.set(key, value);
			}
		} else if (op === Op.loadProperty || op === Op.loadPropertyStatic) {
			const hoist = args.every(pure);
			const named = op === Op.loadPropertyStatic;
			nonNull.add(args[0]!);
			if (named) args.push(append(hoist, "createUndefined", [])[0]!);
			const [read, hit] = append(hoist, "probeRead", args, {
				attributes: named
					? { readKind: "named", stringIndex: a.stringIndex }
					: { readKind: "indexed" },
				outputRepresentations: ["boxed", "boolean"],
			});
			check(hoist, hit!);
			value = read!;
		} else if (op === Op.callKnown || (op === Op.unary && a.operator === "+")) {
			const result = literalResult(fn, id);
			const input = args[op === Op.callKnown ? 1 : 0]!;
			// The checked addition rejects every value on which Number could coerce.
			value =
				additions.has(result) &&
				fn.valueUseCount(result) === 1 &&
				fn.kernel.valueHandlerUseCount(result) === 0
					? input
					: number(input);
		} else if (integer && op === Op.binary && a.operator === "+")
			value = checkedAdd(
				pure(args[0]!) ? number(args[0]!) : args[0]!,
				pure(args[1]!) ? number(args[1]!) : args[1]!,
			);
		else if (
			integer &&
			op === Op.unary &&
			(a.operator === "increment" || a.operator === "decrement")
		)
			value = checkedAdd(args[0]!, int32(a.operator === "increment" ? 1 : -1));
		else if (op === Op.binary && nullishTest(fn, id)) {
			value = append(false, "binary", args, {
				attributes: { operator: a.operator },
				outputRepresentations: ["boolean"],
			})[0]!;
		} else if (op === Op.move) value = args[0]!;
		else if (op === Op.createNumber || op === Op.createF64) {
			value = integer
				? int32(Number(a.value))
				: append(true, "createF64", [], {
						attributes: { value: a.value },
						outputRepresentations: ["f64"],
					})[0]!;
		} else if (op === Op.guardClosureEnvironment || op === Op.guardFunctionIndex) {
			value = append(args.every(pure), fn.instructionOpcodeName(id), args, {
				attributes: a,
				outputRepresentations: ["boolean"],
			})[0]!;
		} else {
			const inputs = args.map(number);
			value = append(inputs.every(pure), fn.instructionOpcodeName(id), inputs, {
				attributes: { operator: a.operator },
				outputRepresentations: [
					typeof a.operator === "string" && comparisons.has(a.operator)
						? "boolean"
						: "f64",
				],
			})[0]!;
		}
		current.set(literalResult(fn, id), value);
	};
	/**
	 * A call whose loop runs no iteration should not pay for the body's admission probes
	 * and guards, or for entering the original loop. Admission first evaluates the header
	 * on the entry values. When that exits, a loop that exits to a return returns at once;
	 * any other exit, and a failed probe, runs the original loop from its entry. Results
	 * that do not depend on the header's bindings are reused by the fast header, so an
	 * entered loop probes them once.
	 */
	const entryHeader = new Map<
		CoreInstructionId,
		{ args: ReadonlyArray<CoreValueId>; value: CoreValueId }
	>();
	if (whole) {
		const header = trace[0]!;
		const bind = (values: ReadonlyArray<CoreValueId>) => {
			headerParameters.forEach((v, i) => current.set(v, values[i]!));
			carried.forEach(([key], i) =>
				scalarCells.set(key, values[headerParameters.length + i]!),
			);
		};
		onEntry = true;
		bind(initial);
		for (const id of header.instructions) {
			translate(id);
			if (fn.instructionCode(id) !== Op.loadCaptured)
				entryHeader.set(id, {
					args: operands(fn, id).map(map),
					value: map(literalResult(fn, id)),
				});
		}
		const enter = map(header.condition!);
		if (whole.returnValue !== undefined) {
			const done = editor.createBlock(),
				next = create();
			editor.setTerminator(admission, {
				kind: "branch",
				condition: enter,
				consequent: { block: next, arguments: [] },
				alternate: { block: done, arguments: [] },
			});
			editor.setTerminator(done, { kind: "return", value: map(whole.returnValue) });
			admission = next;
		} else check(true, enter);
		onEntry = false;
		bind(locals);
	}
	for (const step of trace) {
		for (const id of step.instructions) {
			const early = entryHeader.get(id);
			if (
				early !== undefined &&
				early.args.every((v, i) => v === map(operands(fn, id)[i]!))
			)
				current.set(literalResult(fn, id), early.value);
			else translate(id);
		}
		if (step.condition !== undefined) {
			const condition = map(step.condition);
			if (whole?.returnValue !== undefined && step.block === loop.header) {
				const done = editor.createBlock(),
					next = editor.createBlock();
				editor.setTerminator(fast, {
					kind: "branch",
					condition,
					consequent: { block: next, arguments: [] },
					alternate: { block: done, arguments: [] },
				});
				editor.setTerminator(done, { kind: "return", value: map(whole.returnValue) });
				fast = next;
			} else {
				if (section && step.nonNull !== undefined)
					nonNullBranches.push({
						value: map(step.nonNull),
						condition,
						negated: !!step.negated,
					});
				else
					check(step.block !== loop.header && pure(condition), condition, step.negated);
			}
		}
		if (step !== trace.at(-1)) {
			const args = step.next.arguments.map(map);
			parameters(fn, step.next.block).forEach((v, i) => current.set(v, args[i]!));
		}
	}
	const back = whole ? trace.at(-1)!.next.arguments.map((v) => number(map(v))) : [];
	for (const guard of nonNullBranches)
		if (!nonNull.has(guard.value)) check(false, guard.condition, guard.negated);
	const publish = () => {
		if (pendingChecks.length > 0) {
			const valid = pendingChecks.reduce(
				(left, right) =>
					append(false, "binary", [left, right], {
						attributes: { operator: "&" },
						outputRepresentations: ["i32"],
					})[0]!,
			);
			check(false, valid);
		}
		for (const [key, cell] of cells) {
			editor.appendInstruction(fast, "storeCaptured", [scalarCells.get(key)!], {
				attributes: cell.attributes,
			});
		}
	};

	if (whole) {
		publish();
		editor.setTerminator(fast, {
			kind: "jump",
			edge: {
				block: fastHeader,
				arguments: [...back, ...carried.map(([key]) => scalarCells.get(key)!)],
			},
		});
		editor.setTerminator(admission, {
			kind: "jump",
			edge: { block: fastHeader, arguments: initial },
		});
	} else if (section) {
		const last = trace.at(-1)!;
		const args = operands(fn, section.tail);
		const live = [...new Set([...args, ...last.next.arguments])].filter(
			(v) => map(v) !== v,
		);
		const join = editor.createBlock(
			live.map((v) => ({ representation: fn.valueRepresentation(v) })),
		);
		if (handler) editor.setHandler(join, handler.block, handler.arguments);
		const values = parameters(fn, join);
		const merged = (v: CoreValueId) => values[live.indexOf(v)] ?? v;
		editor.moveInstruction(section.tail, join);
		editor.replaceOperands(section.tail, args.map(merged));
		editor.setTerminator(join, {
			kind: "jump",
			edge: { block: last.next.block, arguments: last.next.arguments.map(merged) },
		});
		const original = last.block === trace[0]!.block ? bailout : last.block;
		editor.replaceTerminator(original, {
			kind: "jump",
			edge: { block: join, arguments: live },
		});
		const fastArgs = live.map((v) => {
			const representation = fn.valueRepresentation(v);
			let value = map(v);
			if (representation === "i32" && fn.valueRepresentation(value) !== "i32")
				value = checkedAdd(value, int32(0));
			if (representation === "f64" && fn.valueRepresentation(value) === "boxed")
				value = number(value);
			return fn.valueRepresentation(value) === representation
				? value
				: editor.appendInstruction(fast, "move", [value], {
						outputRepresentations: [representation],
					}).outputs[0]!;
		});
		publish();
		editor.setTerminator(fast, {
			kind: "jump",
			edge: { block: join, arguments: fastArgs },
		});
	}
	return true;
}
