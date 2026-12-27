import { Op } from "../ir.ts";
import { emitRuntime } from "../ssa.ts";
import type { SsaBuilder } from "../ssa.ts";
import type { ControlFlow } from "./control-flow.ts";
import { HirOp, OPERATIONS, popsOf } from "./hir.ts";
import type { BodyReader } from "./hir.ts";
import type { ModuleBodyPlacement } from "./module-emission.ts";

export interface KeyLoop {
	readonly value: number;
	readonly breakTarget: number;
	readonly continueTarget: number;
}

/** A resource declaration can require cleanup around earlier statements in its own list. */
interface StartingDisposal {
	readonly kind: DisposalKind;
	readonly at: number;
	/** Where the scope of its names starts, as `localScope` has it. */
	readonly start: number;
}

export class Resources {
	/** By operation, the scopes that start before it, with the outermost one last. */
	readonly #before = new Map<number, Array<StartingDisposal>>();
	readonly #active: Array<DisposalScope> = [];
	readonly #builder: SsaBuilder;
	readonly #flow: ControlFlow;

	constructor(
		builder: SsaBuilder,
		flow: ControlFlow,
		reader: BodyReader,
		origin: number,
		module?: ModuleBodyPlacement,
	) {
		this.#builder = builder;
		this.#flow = flow;
		const { pc } = reader;
		const kinds = new Map<number, DisposalKind>();
		const starts = new Map<number, number>();
		reader.seek(-1);
		while (reader.next()) {
			const { op, operand } = reader;
			if (op === HirOp.AwaitUsing || op === HirOp.Using) {
				if (op === HirOp.AwaitUsing) kinds.set(operand, "await using");
				else if (!kinds.has(operand)) kinds.set(operand, "using");
				// The next operation gives the resource to its name.
				reader.next();
				starts.set(operand, reader.localScope(reader.operand));
			} else if (op === HirOp.EndDisposal) {
				const kind = kinds.get(reader.pc)!;
				// The scope of a module starts with the first statement that is left in its body.
				let first = operand;
				for (;;) {
					const next = module?.skip.get(first);
					if (next === undefined || next > reader.pc) break;
					first = next;
				}
				const scopes = this.#before.get(first);
				const at = Math.max(origin + reader.position, module?.entry ?? 0);
				const scope = { kind, at, start: starts.get(reader.pc)! };
				if (scopes === undefined) this.#before.set(first, [scope]);
				else scopes.push(scope);
			}
		}
		reader.seek(pc);
	}

	/** The operations that a scope starts before. */
	get starts(): ReadonlyMap<number, unknown> {
		return this.#before;
	}

	/** Starts the scopes before the operation at `pc`, but not those that start after `last`. */
	enter(pc: number, last = Infinity): void {
		const scopes = this.#before.get(pc);
		if (scopes === undefined) return;
		const flow = this.#flow;
		while (scopes.length > 0 && scopes.at(-1)!.start <= last) {
			const { kind, at } = scopes.pop()!;
			this.#active.push(
				beginDisposal(this.#builder, (flow.protections ??= []), kind, at),
			);
		}
	}

	register(kind: DisposalKind, value: number, position: number): void {
		registerResource(this.#builder, this.#active.at(-1)!, kind, value, position);
	}

	finish(): void {
		const flow = this.#flow;
		finishDisposal(
			this.#builder,
			flow.protections!,
			this.#active.pop()!,
			flow.terminalReturn,
		);
	}
}

export function beginKeyLoop(
	builder: SsaBuilder,
	object: number,
	position: number,
): KeyLoop {
	const keys = emitRuntime(builder, "forInKeys", position, [object]);
	const length = builder.emit(
		Op.GetNamed,
		position,
		keys,
		builder.propertyName("length"),
	);
	const index = builder.newVariable();
	builder.write(index, builder.number(0, position));
	const header = builder.enterLoop(position);
	const test = builder.newBlock();
	const body = builder.newBlock();
	const exit = builder.newBlock();
	const current = builder.read(index, position);
	builder.branch(builder.emit(Op.Lt, position, current, length), test, exit, position);
	builder.seal(test);
	builder.switchTo(test);
	const key = builder.emit(Op.GetElement, position, keys, current);
	builder.write(
		index,
		builder.emit(Op.Add, position, current, builder.number(1, position)),
	);
	const present = emitRuntime(builder, "forInHas", position, [object, keys, key]);
	builder.branch(present, body, header, position);
	builder.seal(body);
	builder.switchTo(body);
	return { value: key, breakTarget: exit, continueTarget: header };
}

export function finishKeyLoop(
	builder: SsaBuilder,
	loop: KeyLoop,
	position: number,
): void {
	builder.jump(loop.continueTarget, position);
	builder.seal(loop.continueTarget);
	builder.seal(loop.breakTarget);
	builder.switchTo(loop.breakTarget);
}

export interface EntriesInput {
	readonly receiver: number;
	readonly call: number;
	readonly at: number;
}

/** The locked Object.entries loop acquires directly from the argument. */
export function entriesInput(
	reader: BodyReader,
	source: number,
	end: number,
	isGlobal: (operand: number) => boolean,
): EntriesInput | undefined {
	const { pc } = reader;
	reader.seek(end - 1);
	const { op, operand } = reader;
	if (op !== HirOp.CallMethod || operand !== 1) {
		reader.seek(pc);
		return undefined;
	}
	const at = reader.position;
	for (let missing = 1; missing > 0;) {
		reader.seek(reader.pc - 1);
		const operation = OPERATIONS[reader.op]!;
		missing += popsOf(operation, reader.operand) - operation.pushes;
	}
	const callee = reader.pc - 1;
	reader.seek(source);
	do reader.next();
	while (reader.op === HirOp.LoopTdz);
	const receiver = reader.pc;
	const isObject =
		reader.op === HirOp.ReadBinding &&
		reader.bindingName(reader.operand) === "Object" &&
		isGlobal(reader.operand);
	reader.next();
	const entries =
		isObject &&
		reader.pc === callee &&
		(reader.op as number) === HirOp.PeekNamed &&
		reader.name(reader.operand) === "entries";
	reader.seek(pc);
	return entries ? { receiver, call: end - 1, at } : undefined;
}
import { beginDisposal, finishDisposal, registerResource } from "../disposal-emission.ts";
import type { DisposalKind, DisposalScope } from "../disposal-emission.ts";
