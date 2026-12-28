import {
	emitClosure,
	readCapture,
	settleCapture,
	tieCapture,
} from "../capture-transport.ts";
import type { CaptureBinding } from "../capture-transport.ts";
import { bindSuperReceiver } from "../class-emission.ts";
import { readReceiverContext } from "../invocation-emission.ts";
import { NO_SOURCE, Op } from "../ir.ts";
import { emitRuntime } from "../ssa.ts";
import type { SsaBuilder } from "../ssa.ts";
import { VerificationError } from "../verify-ssa.ts";
import type { Cell } from "./closure-plan.ts";
import { BodyFlag, Header, isLexical, LocalKind } from "./hir.ts";
import type { BodyReader } from "./hir.ts";

/** What a name stands for in a function that uses a local of one around it. */
export interface OuterLocal extends CaptureBinding {
	readonly kind: "local";
	readonly locals: Locals;
	readonly slot: number;
}

/** The function that some code is only a part of, as the value of a field is of a constructor. */
export interface HostLocals {
	readonly locals: Locals;
	/** Whether the code runs before all that the function itself has. */
	readonly isAhead: boolean;
}

/** The locals of a scope that functions use, and those that hold a context which can change. */
interface KeptLocals {
	readonly shared: Array<OuterLocal>;
	readonly contexts: Array<number>;
}

const NOTHING: ReadonlySet<CaptureBinding> = new Set();

/**
 * The locals of a function that is lowered: which have a value yet, where that is, and what the
 * functions in it take. The value of a local slot is a variable of the builder, numbered from
 * `#base` on. One in a cell has its value in a context instead, which the variable of the first
 * local with a cell in the same scope holds.
 *
 * Most functions have none in cells and share none, so all that is for those comes when needed.
 */
export class Locals {
	readonly #builder: SsaBuilder;
	readonly #reader: BodyReader;
	/** That of the function around it. */
	readonly #enclosing: SsaBuilder | undefined;
	/** Whether its `var`s are those of code outside of it, and no variables of this code. */
	readonly #sharesVariables: boolean;
	/** The variable of the first slot. */
	readonly #base: number;
	/** By slot: 1 for a local that has no value yet, wherever the code is that runs then. */
	#unset: Uint8Array | undefined;
	/** By slot: one more than the slot whose variable holds the context of its cell, or 0. */
	#contexts: Int32Array | undefined;
	/** By slot that holds a context: the operation with the size of that. */
	#sizes: Int32Array | undefined;
	/** By slot: which one it is in its context. */
	#places: Int32Array | undefined;
	#capturedAt: Float64Array | undefined;
	#shared: Map<number, OuterLocal> | undefined;
	/** By scope of a block or loop. */
	#kept: Map<number, KeptLocals> | undefined;
	/** By slot: the bindings of the module, which are none of this code. */
	readonly #elsewhere: ReadonlyMap<number, unknown> | undefined;
	/** By slot: which declaration of its name it is. Empty if no name has two. */
	#numbers: Int32Array | undefined;
	/** What it takes itself when it is made, in the order of the first use. */
	#captures: Set<CaptureBinding> | undefined;
	/** By name: how many declarations of it the function has before those of this code. */
	#before: Map<string, number> | undefined;
	/** The same for all code that is a part of this function. */
	#parts: Map<string, number> | undefined;
	/** By name: how many declarations of it this code has. */
	#counts: Map<string, number> | undefined;

	constructor(
		builder: SsaBuilder,
		reader: BodyReader,
		enclosing: SsaBuilder | undefined,
		sharesVariables = false,
		host?: HostLocals,
		elsewhere?: ReadonlyMap<number, unknown>,
	) {
		this.#builder = builder;
		this.#elsewhere = elsewhere;
		this.#sharesVariables = sharesVariables;
		this.#reader = reader;
		this.#enclosing = enclosing;
		const count = reader.header(Header.locals);
		const tdzParameters =
			reader.header(Header.flags) &
			(BodyFlag.parameterDefaults | BodyFlag.parameterPatterns)
				? reader.header(Header.parameters)
				: 0;
		let base = 0;
		for (let slot = 0; slot < count; slot++) {
			const variable = builder.newVariable();
			if (slot === 0) base = variable;
			if (
				slot < tdzParameters ||
				isLexical(reader.localKind(slot)) ||
				!reader.isOwnLocal(slot)
			)
				(this.#unset ??= new Uint8Array(count))[slot] = 1;
		}
		this.#base = base;
		if (host !== undefined) {
			this.#captures = host.locals.#captures ??= new Set();
			if (count > 0) this.#numberAmong(host);
		}
	}

	/** Has the numbers of its names go on from those of the code that comes before it. */
	#numberAmong({ locals, isAhead }: HostLocals): void {
		const parts = (locals.#parts ??= new Map<string, number>());
		if (isAhead) locals.#before = parts;
		else if (locals.#counts === undefined)
			locals.#countNames((locals.#counts = new Map<string, number>()));
		// A class can have as many fields as names, so this only looks at those of this code.
		const before = (this.#before = new Map<string, number>());
		const reader = this.#reader;
		for (let slot = 0; slot < reader.header(Header.locals); slot++) {
			const name = reader.bindingName(slot);
			before.set(
				name,
				(parts.get(name) ?? 0) + (isAhead ? 0 : (locals.#counts!.get(name) ?? 0)),
			);
		}
		this.#countNames(parts);
	}

	#countNames(counts: Map<string, number>): void {
		const reader = this.#reader;
		for (let slot = 0; slot < reader.header(Header.locals); slot++) {
			const name = reader.bindingName(slot);
			counts.set(name, (counts.get(name) ?? 0) + 1);
		}
	}

	/** Makes the context of a scope for its `cells`. */
	enter(cells: ReadonlyArray<Cell>): void {
		const count = this.#reader.header(Header.locals);
		const contexts = (this.#contexts ??= new Int32Array(count));
		const places = (this.#places ??= new Int32Array(count));
		const capturedAt = (this.#capturedAt ??= new Float64Array(count));
		const [{ slot: first }] = cells as readonly [Cell];
		const isBlock = !this.#reader.isOwnLocal(first);
		if (
			isBlock &&
			contexts[first] === 0 &&
			this.#reader.localKind(first) === LocalKind.let
		)
			this.#keptOf(first).contexts.push(first);
		for (const [place, { slot, captured }] of cells.entries()) {
			// Code that is written once can be lowered twice, and enters its scope again then.
			if (contexts[slot] === 0 && !this.#reader.isOwnLocal(slot) && this.isSet(slot))
				this.#fail(`${this.#key(slot)} has a value before the context of its cell`);
			contexts[slot] = first + 1;
			places[slot] = place;
			capturedAt[slot] = captured;
		}
		const size = this.#builder.number(cells.length, NO_SOURCE);
		(this.#sizes ??= new Int32Array(count))[first] = size;
		this.#builder.write(
			this.#base + first,
			emitRuntime(this.#builder, "newContext", NO_SOURCE, [size]),
		);
	}

	/** The context that holds the cell of a local of the function itself. */
	context(slot: number, position: number): number {
		return this.#builder.read(this.#base + this.#contexts![slot]! - 1, position);
	}

	/** Gives the context that holds the cell of a local room for `count` values. */
	resize(slot: number, count: number): void {
		this.#builder.setNumber(this.#sizes![this.#contexts![slot]! - 1]!, count);
	}

	/** Where the cell of a local is, for code that looks it up by its name. */
	cell(
		slot: number,
	): { readonly context: CaptureBinding; readonly slot: number } | undefined {
		return this.hasCell(slot)
			? { context: this.share(this.#contexts![slot]! - 1), slot: this.#places![slot]! }
			: undefined;
	}

	hasCell(slot: number): boolean {
		return this.#contexts !== undefined && this.#contexts[slot] !== 0;
	}

	/** The iterator can run ahead of this binding only when it cannot observe the write. */
	canBatchPattern(slot: number, assignment: boolean, at: number): boolean {
		if (slot < 0 || this.#elsewhere?.has(slot)) return false;
		if (!assignment) return !this.hasCell(slot) || this.#capturedAt![slot]! > at;
		if (this.#reader.header(Header.flags) & BodyFlag.containsDirectEval) return false;
		const kind = this.#reader.localKind(slot);
		return this.isPlainInput(slot) && kind !== LocalKind.const && kind !== LocalKind.self;
	}

	isPlainInput(slot: number): boolean {
		return (
			slot >= 0 &&
			!this.#elsewhere?.has(slot) &&
			!this.hasCell(slot) &&
			this.#unset?.[slot] !== 1
		);
	}

	/** Gives a local its first value. */
	initialize(slot: number, value: number): void {
		if (this.#unset !== undefined) this.#unset[slot] = 0;
		if (this.hasCell(slot))
			emitRuntime(
				this.#builder,
				"initializeContext",
				NO_SOURCE,
				this.#cellOperands(this, slot, NO_SOURCE, value),
			);
		else this.#write(slot, value);
	}

	/** Gives the function of a declaration to its local, which may have had a value already. */
	declareFunction(slot: number, value: number, strict: boolean): void {
		if (this.#unset?.[slot] === 1) this.initialize(slot, value);
		else this.assign(this, slot, value, NO_SOURCE, strict);
	}

	/** Reads a local of the function or of one around it, which `owner` has. */
	read(owner: Locals, slot: number, position: number): number {
		if (!owner.hasCell(slot))
			return owner.#hasValue(slot, this)
				? this.#readVariable(owner, slot, position)
				: this.#uninitialized(owner, slot, position);
		const name = this.#nameOf(owner, slot, position);
		return emitRuntime(
			this.#builder,
			"readContext",
			position,
			this.#cellOperands(owner, slot, position, name),
		);
	}

	/** Assigns `value` in `strict` code to a local that `owner` has. */
	assign(
		owner: Locals,
		slot: number,
		value: number,
		position: number,
		strict: boolean,
	): void {
		const builder = this.#builder;
		const kind = owner.#reader.localKind(slot);
		const isCell = owner.hasCell(slot);
		if (kind === LocalKind.self) {
			if (strict) emitRuntime(builder, "assignConstant", position, []);
		} else if (!isCell && owner.#unset?.[slot] === 1)
			this.#uninitialized(owner, slot, position);
		else if (kind === LocalKind.const) {
			// One that has no value yet is the error that comes first.
			if (isCell) this.read(owner, slot, position);
			emitRuntime(builder, "assignConstant", position, []);
		} else if (isCell) {
			const operands = this.#cellOperands(owner, slot, position, value);
			operands.push(this.#nameOf(owner, slot, position));
			emitRuntime(builder, "assignContext", position, operands);
		} else if (owner === this) this.#write(slot, value);
		else this.#fail(`it assigns a copy of ${owner.#key(slot)}, which needs a cell`);
	}

	/**
	 * Reads the `this` of a derived constructor, which `owner` has. Until `super()` returned that
	 * is a value of its own, which the use of it has to check.
	 */
	readReceiver(owner: Locals, slot: number, position: number): number {
		if (!owner.hasCell(slot)) return this.#readVariable(owner, slot, position);
		const context = this.#readVariable(owner, owner.#contexts![slot]! - 1, position);
		return readReceiverContext(this.#builder, context, owner.#places![slot]!, position);
	}

	/** Gives the `this` of a derived constructor, which `owner` has, what `super()` returned. */
	bindReceiver(owner: Locals, slot: number, value: number, position: number): void {
		if (!owner.hasCell(slot)) {
			if (owner !== this)
				this.#fail(`it binds a copy of ${owner.#key(slot)}, which needs a cell`);
			this.#write(slot, value);
			return;
		}
		const context = this.#readVariable(owner, owner.#contexts![slot]! - 1, position);
		bindSuperReceiver(this.#builder, context, owner.#places![slot]!, value, position);
	}

	/** What a use of the local stands for in the functions in this one. */
	share(slot: number): OuterLocal {
		let shared = this.#shared?.get(slot);
		if (shared === undefined) {
			shared = {
				kind: "local",
				locals: this,
				slot,
				owner: this.#builder,
				variable: this.#base + slot,
				key: this.#key(slot),
				awaited: undefined,
				taken: false,
			};
			(this.#shared ??= new Map()).set(slot, shared);
			if (!this.#reader.isOwnLocal(slot)) this.#keptOf(slot).shared.push(shared);
		}
		return shared;
	}

	/**
	 * Lets functions use the local before it has a value, as none of them runs until then. It
	 * needs a `settle` once it has one. Returns whether it does, which one in a cell doesn't.
	 */
	tie(slot: number): boolean {
		if (this.hasCell(slot)) return false;
		tieCapture(this.share(slot));
		return true;
	}

	settle(slot: number): void {
		if (!this.hasCell(slot)) settleCapture(this.share(slot));
	}

	/** Reads what no local is for: a `binding` that this function has or one around it. */
	take(binding: CaptureBinding, position: number): number {
		const builder = this.#builder;
		if (binding.owner === builder) return builder.read(binding.variable, position);
		return readCapture(
			builder,
			this.#enclosing,
			(this.#captures ??= new Set()),
			binding,
			position,
		);
	}

	/** Makes the function whose locals are `made`, once that is lowered. */
	close(made: Locals, position: number): number {
		const builder = this.#builder;
		return emitClosure(
			builder,
			this.#enclosing,
			(this.#captures ??= new Set()),
			made.#builder.name,
			made.#captures ?? NOTHING,
			position,
		);
	}

	/**
	 * Gives the next round of a loop variables of its own, which start as those of this round.
	 * The loop is the scope at `scope`, and the round starts at `position`.
	 */
	startRound(scope: number, position: number): void {
		const kept = this.#kept?.get(scope);
		if (kept === undefined) return;
		const builder = this.#builder;
		for (const shared of kept.shared) shared.taken = false;
		for (const slot of kept.contexts) {
			const variable = this.#base + slot;
			const context = builder.read(variable, position);
			builder.write(variable, emitRuntime(builder, "copyContext", position, [context]));
		}
	}

	/** What the functions made in a round keep of the scope of `slot`, which is no own local. */
	#keptOf(slot: number): KeptLocals {
		const scope = this.#reader.localScope(slot);
		const known = (this.#kept ??= new Map<number, KeptLocals>()).get(scope);
		if (known !== undefined) return known;
		const kept = { shared: [], contexts: [] };
		this.#kept.set(scope, kept);
		return kept;
	}

	/** Whether the function has given the local a value. */
	isSet(slot: number): boolean {
		return this.#unset?.[slot] !== 1;
	}

	/** Whether a local without a cell has its value by the time that the code of `user` runs. */
	#hasValue(slot: number, user: Locals): boolean {
		return (
			this.#unset?.[slot] !== 1 ||
			(user !== this && this.#shared?.get(slot)?.awaited !== undefined)
		);
	}

	#readVariable(owner: Locals, slot: number, position: number): number {
		if (owner === this) return this.#builder.read(this.#base + slot, position);
		return readCapture(
			this.#builder,
			this.#enclosing,
			(this.#captures ??= new Set()),
			owner.share(slot),
			position,
		);
	}

	#write(slot: number, value: number): void {
		if (this.#shared?.get(slot)?.taken)
			this.#fail(`${this.#key(slot)} changes after a function took it`);
		this.#builder.write(this.#base + slot, value);
	}

	#fail(rule: string): never {
		throw new VerificationError(`the closure plan of ${this.#builder.name}`, rule);
	}

	/** Where the cell of a local is, for an operation on it that also takes `value`. */
	#cellOperands(
		owner: Locals,
		slot: number,
		position: number,
		value: number,
	): Array<number> {
		return [
			this.#readVariable(owner, owner.#contexts![slot]! - 1, position),
			this.#builder.number(owner.#places![slot]!, position),
			value,
		];
	}

	#uninitialized(owner: Locals, slot: number, position: number): number {
		return emitRuntime(this.#builder, "uninitialized", position, [
			this.#nameOf(owner, slot, position),
		]);
	}

	#nameOf(owner: Locals, slot: number, position: number): number {
		const name = this.#builder.propertyName(owner.#reader.bindingName(slot));
		return this.#builder.emit(Op.String, position, name);
	}

	/** The name of a local, with a number from the second declaration of that name on. */
	#key(slot: number): string {
		const name = this.#reader.bindingName(slot);
		const number =
			((this.#numbers ??= declarationNumbers(
				this.#reader,
				this.#sharesVariables,
				this.#elsewhere,
			))[slot] ?? 1) + (this.#before?.get(name) ?? 0);
		return number === 1 ? name : `${name}#${number}`;
	}
}

/**
 * By local slot: which declaration of its name it is, in the order in which a function gets to
 * their scopes, without those from `elsewhere`. Empty if that is the first one for all.
 */
function declarationNumbers(
	reader: BodyReader,
	sharesVariables: boolean,
	elsewhere: ReadonlyMap<number, unknown> | undefined,
): Int32Array {
	const count = reader.header(Header.locals);
	const seen = new Int32Array(reader.header(Header.names));
	/** Those of blocks and of the statements, whose scopes don't open in the order of slots. */
	const inner: Array<number> = [];
	let isRepeated = false;
	for (let slot = 0; slot < count; slot++) {
		const kind = reader.localKind(slot);
		if (sharesVariables && kind === LocalKind.blockFunction) continue;
		if (elsewhere?.has(slot)) continue;
		if (isLexical(kind) || !reader.isOwnLocal(slot)) inner.push(slot);
		if (++seen[reader.localName(slot)]! > 1) isRepeated = true;
	}
	if (!isRepeated) return new Int32Array();
	const numbers = new Int32Array(count);
	seen.fill(0);
	const self = count - 1;
	if (reader.localKind(self) === LocalKind.self)
		numbers[self] = ++seen[reader.localName(self)]!;
	const own = seen.slice();
	for (let slot = 0; slot < count; slot++) {
		const name = reader.localName(slot);
		if (slot === self && own[name] === 1) continue;
		// Two parameters of one name are the same variable.
		if (sharesVariables && reader.localKind(slot) === LocalKind.blockFunction) continue;
		if (elsewhere?.has(slot)) continue;
		if (!isLexical(reader.localKind(slot)) && reader.isOwnLocal(slot))
			seen[name] = numbers[slot] = own[name]! + 1;
	}
	const scopeOf = (slot: number) =>
		reader.isOwnLocal(slot) ? -1 : reader.localScope(slot);
	inner.sort((left, right) => scopeOf(left) - scopeOf(right));
	for (const slot of inner) numbers[slot] = ++seen[reader.localName(slot)]!;
	return numbers;
}
