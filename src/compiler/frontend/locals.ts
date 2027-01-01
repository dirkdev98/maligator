import { directSource } from "../capture-transport.ts";
import type {
	CapturedBinding,
	CaptureTransport,
	OwnBinding,
} from "../capture-transport.ts";
import { bindSuperReceiver } from "../class-emission.ts";
import { readReceiverContext } from "../invocation-emission.ts";
import { NO_SOURCE, Op } from "../ir.ts";
import { emitRuntime } from "../ssa.ts";
import type { SsaBuilder } from "../ssa.ts";
import { VerificationError } from "../verify-ssa.ts";
import type { Cell } from "./closure-plan.ts";
import type { FamilyWork } from "./family-work.ts";
import type { CapturedCell, OuterLocal, OuterPlace } from "./family.ts";
import { BodyFlag, Header, HirOp, isLexical, LocalKind, operationSet } from "./hir.ts";
import type { BodyReader } from "./hir.ts";

/** The function that some code is only a part of, as the value of a field is of a constructor. */
export interface HostLocals {
	readonly locals: Locals;
	/** Whether the code runs before all that the function itself has. */
	readonly isAhead: boolean;
}

/** What the locals of a function depend on besides its body. */
export interface LocalsOptions {
	/** Whether its `var`s are those of code outside of it, and no variables of this code. */
	readonly sharesVariables?: boolean;
	readonly host?: HostLocals | undefined;
	/** By slot: the bindings of the module, which are none of this code. */
	readonly elsewhere?: ReadonlyMap<number, unknown> | undefined;
	/** The locals that get the function of a block where that is declared. */
	readonly hoistedTo?: ReadonlySet<number> | undefined;
}

/** The locals of a scope that functions use, and those that hold a context which can change. */
interface KeptLocals {
	readonly shared: Array<OwnBinding>;
	readonly contexts: Array<number>;
}

/** What `#sources` has for a local that has got nothing yet. */
const NOTHING = 0;
const NO_SLOTS: ReadonlySet<number> = new Set();
const UNSET: OuterPlace = { kind: "unset" };
/** What gives a parameter a value, the first time and when the body declares its name again. */
const DECLARES = operationSet([
	HirOp.EndParameters,
	HirOp.InitializeBinding,
	HirOp.DeclareFunction,
]);

/**
 * The locals of a function that is lowered: which have a value yet, where that is, and what the
 * functions in it take.
 *
 * Most locals get one value, at a declaration that everything using them comes after. The HIR says
 * so: nothing assigns them, and they are lexical, a parameter or a function that the plan makes
 * ahead of the first statement that can use it. A lexical that a clause of a `switch` can see
 * without its declaration has a cell. Such a local simply is that value. Any other one has a
 * variable of the builder, which finds out what it is where branches and loops come together. One
 * in a cell has its value in a context instead, and the first local with a cell in the same scope
 * stands for the context.
 *
 * The lowering goes through a function once and in the order of the source, and each way into a
 * scope makes a new context. So what comes after a declaration only runs once its local has a
 * value, and neither that code nor a function made there looks whether it has. The one exception
 * is a clause of a `switch`, which can run without the one before it that has the declaration.
 *
 * Most functions have none in cells and share none, so all that is for those comes when needed.
 */
export class Locals {
	/** Whether any but the parameters has a value from the start, as `var`s and functions do. */
	readonly hasHoisted: boolean;
	readonly #builder: SsaBuilder;
	readonly #reader: BodyReader;
	readonly #captures: CaptureTransport;
	readonly #work: FamilyWork;
	readonly #sharesVariables: boolean;
	/** By slot: `NOTHING`, one more than its variable, or the opposite of its only value. */
	readonly #sources: Int32Array;
	/** By slot: 1 for a local that has no value yet, wherever the code is that runs then. */
	#unset: Uint8Array | undefined;
	/** By slot: 1 for a cell that has a value wherever code from here on uses it. */
	#filled: Uint8Array | undefined;
	/** The cells that have no value until they get the function of their declaration. */
	#awaiting: Set<number> | undefined;
	/** The cells of names that a `switch` declares, which are never in `#filled`. */
	#ofClauses: Set<number> | undefined;
	/** By slot: one more than the slot that stands for the context of its cell, or 0. */
	#contexts: Int32Array | undefined;
	/** By slot that stands for a context: the operation with the size of that. */
	#sizes: Int32Array | undefined;
	/** By slot: which one it is in its context. */
	#places: Int32Array | undefined;
	#capturedAt: Float64Array | undefined;
	#shared: Map<number, OwnBinding> | undefined;
	/** By scope of a block or loop. */
	#kept: Map<number, KeptLocals> | undefined;
	readonly #elsewhere: ReadonlyMap<number, unknown> | undefined;
	readonly #hoistedTo: ReadonlySet<number>;
	/** The parameters that get a value more than once without an assignment. */
	#redeclared: ReadonlySet<number> | undefined;
	/** By slot: which declaration of its name it is. Empty if no name has two. */
	#numbers: Int32Array | undefined;
	/** By name: how many declarations of it the function has before those of this code. */
	#before: Map<string, number> | undefined;
	/** The same for all code that is a part of this function. */
	#parts: Map<string, number> | undefined;
	/** By name: how many declarations of it this code has. */
	#counts: Map<string, number> | undefined;

	constructor(
		builder: SsaBuilder,
		reader: BodyReader,
		captures: CaptureTransport,
		work: FamilyWork,
		{
			sharesVariables = false,
			host,
			elsewhere,
			hoistedTo = NO_SLOTS,
		}: LocalsOptions = {},
	) {
		this.#builder = builder;
		this.#reader = reader;
		this.#captures = captures;
		this.#work = work;
		this.#sharesVariables = sharesVariables;
		this.#elsewhere = elsewhere;
		this.#hoistedTo = hoistedTo;
		const count = reader.header(Header.locals);
		const tdzParameters =
			reader.header(Header.flags) &
			(BodyFlag.parameterDefaults | BodyFlag.parameterPatterns)
				? reader.header(Header.parameters)
				: 0;
		const parameters = reader.header(Header.parameters);
		let hasHoisted = false;
		this.#sources = new Int32Array(count);
		for (let slot = 0; slot < count; slot++) {
			const kind = reader.localKind(slot);
			if (slot < tdzParameters || isLexical(kind) || !reader.isOwnLocal(slot))
				(this.#unset ??= new Uint8Array(count))[slot] = 1;
			if (slot >= parameters && isHoisted(kind)) hasHoisted = true;
		}
		this.hasHoisted = hasHoisted;
		if (host !== undefined && count > 0) this.#numberAmong(host);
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

	/** Makes the context of a scope for its `cells`, which can be that of all clauses of a `switch`. */
	enter(cells: ReadonlyArray<Cell>, isSwitch = false): void {
		const count = this.#reader.header(Header.locals);
		const contexts = (this.#contexts ??= new Int32Array(count));
		const places = (this.#places ??= new Int32Array(count));
		const capturedAt = (this.#capturedAt ??= new Float64Array(count));
		const [{ slot: first }] = cells as readonly [Cell];
		const isBlock = !this.#reader.isOwnLocal(first);
		if (isBlock && this.#reader.localKind(first) === LocalKind.let)
			this.#keptOf(first).contexts.push(first);
		for (const [place, { slot, captured }] of cells.entries()) {
			if (!this.#reader.isOwnLocal(slot) && this.isSet(slot))
				this.#fail(`${this.#key(slot)} has a value before the context of its cell`);
			contexts[slot] = first + 1;
			places[slot] = place;
			capturedAt[slot] = captured;
			if (isSwitch) (this.#ofClauses ??= new Set()).add(slot);
		}
		const size = this.#builder.number(cells.length, NO_SOURCE);
		(this.#sizes ??= new Int32Array(count))[first] = size;
		// The scope starts here, so this comes ahead of all code in it.
		this.#setSource(
			first,
			directSource(emitRuntime(this.#builder, "newContext", NO_SOURCE, [size])),
		);
	}

	/** The context that holds the cell of a local of the function itself. */
	context(slot: number, position: number): number {
		return this.#valueOf(this.#contexts![slot]! - 1, position);
	}

	/** Gives the context that holds the cell of a local room for `count` values. */
	resize(slot: number, count: number): void {
		this.#builder.setNumber(this.#sizes![this.#contexts![slot]! - 1]!, count);
	}

	/** Where the cell of a local is, for code that looks it up by its name. */
	cell(slot: number): CapturedCell | undefined {
		return this.hasCell(slot)
			? {
					context: this.#own(this.#contexts![slot]! - 1).reference,
					place: this.#places![slot]!,
				}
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

	/** Whether the local is the one value that it gets, so that nothing has to come before that. */
	isSingle(slot: number): boolean {
		const reader = this.#reader;
		switch (reader.localKind(slot)) {
			case LocalKind.self:
			case LocalKind.const:
				return true;
			case LocalKind.let:
			case LocalKind.function:
				return !reader.isAssigned(slot) && !this.#hoistedTo.has(slot);
			case LocalKind.variable:
				return (
					slot < reader.header(Header.parameters) &&
					reader.isOwnLocal(slot) &&
					!reader.isAssigned(slot) &&
					!(this.#redeclared ??= redeclaredParameters(reader, this.#hoistedTo)).has(slot)
				);
			default:
				return false;
		}
	}

	/** Gives a local its first value. */
	initialize(slot: number, value: number): void {
		if (this.#unset !== undefined) this.#unset[slot] = 0;
		if (!this.hasCell(slot)) {
			this.#write(slot, value);
			return;
		}
		emitRuntime(this.#builder, "initializeContext", NO_SOURCE, [
			...this.#cellOf(slot, NO_SOURCE),
			value,
		]);
		if (!this.#ofClauses?.has(slot)) this.#fill(slot);
	}

	/**
	 * Leaves a local without a value until `declareFunction`, as the plan makes the function of
	 * a declaration ahead of all that can use it. Returns whether the local can do that.
	 */
	awaitFunction(slot: number): boolean {
		if (this.#reader.localKind(slot) !== LocalKind.function) return false;
		if (!this.hasCell(slot)) return this.isSingle(slot);
		(this.#awaiting ??= new Set()).add(slot);
		this.#fill(slot);
		return true;
	}

	/** Gives the function of a declaration to its local, which may have had a value already. */
	declareFunction(slot: number, value: number, strict: boolean): void {
		if (
			this.#unset?.[slot] === 1 ||
			this.#awaiting?.has(slot) ||
			(!this.hasCell(slot) && this.isSingle(slot))
		)
			this.initialize(slot, value);
		else this.assign(slot, value, NO_SOURCE, strict);
	}

	read(slot: number, position: number): number {
		if (this.hasCell(slot))
			return emitRuntime(this.#builder, "readContext", position, [
				...this.#cellOf(slot, position),
				...this.#nameUnless(
					this.#isFilled(slot),
					this.#reader.bindingName(slot),
					position,
				),
			]);
		return this.isSet(slot)
			? this.#valueOf(slot, position)
			: this.#uninitialized(this.#reader.bindingName(slot), position);
	}

	/** Assigns `value` in `strict` code to a local. */
	assign(slot: number, value: number, position: number, strict: boolean): void {
		const builder = this.#builder;
		const kind = this.#reader.localKind(slot);
		const isCell = this.hasCell(slot);
		if (kind === LocalKind.self) {
			if (strict) emitRuntime(builder, "assignConstant", position, []);
		} else if (!isCell && !this.isSet(slot))
			this.#uninitialized(this.#reader.bindingName(slot), position);
		else if (kind === LocalKind.const) {
			// One that has no value yet is the error that comes first.
			if (isCell && !this.#isFilled(slot)) this.read(slot, position);
			emitRuntime(builder, "assignConstant", position, []);
		} else if (isCell)
			emitRuntime(builder, "assignContext", position, [
				...this.#cellOf(slot, position),
				value,
				...this.#nameUnless(
					this.#isFilled(slot),
					this.#reader.bindingName(slot),
					position,
				),
			]);
		else this.#write(slot, value);
	}

	/** Reads a local of a function around this one, given what this one knows of it. */
	readOuter({ name, at }: OuterLocal, position: number): number {
		const builder = this.#builder;
		switch (at.kind) {
			case "literal":
				return builder.emitLiteral(at.literal, position);
			case "value":
				return this.#captures.read(at.binding, position);
			case "cell":
				return emitRuntime(builder, "readContext", position, [
					...this.#outerCell(at, position),
					...this.#nameUnless(at.isSet, name, position),
				]);
			case "unset":
				return this.#uninitialized(name, position);
			default:
				return this.#fail(`it reads ${name}, which is ${at.kind} for it`);
		}
	}

	/** Assigns `value` in `strict` code to such a local. */
	assignOuter(outer: OuterLocal, value: number, position: number, strict: boolean): void {
		const { name, local, at } = outer;
		const builder = this.#builder;
		if (local === LocalKind.self) {
			if (strict) emitRuntime(builder, "assignConstant", position, []);
		} else if (at.kind === "unset") this.#uninitialized(name, position);
		else if (local === LocalKind.const) {
			// One that has no value yet is the error that comes first.
			if (at.kind === "cell" && !at.isSet) this.readOuter(outer, position);
			emitRuntime(builder, "assignConstant", position, []);
		} else if (at.kind === "cell")
			emitRuntime(builder, "assignContext", position, [
				...this.#outerCell(at, position),
				value,
				...this.#nameUnless(at.isSet, name, position),
			]);
		else this.#fail(`it assigns a copy of ${name}, which needs a cell`);
	}

	/**
	 * Reads the `this` of a derived constructor. Until `super()` returned that is a value of its
	 * own, which the use of it has to check.
	 */
	readReceiver(slot: number, position: number): number {
		return this.hasCell(slot)
			? readReceiverContext(
					this.#builder,
					this.context(slot, position),
					this.#places![slot]!,
					position,
				)
			: this.#valueOf(slot, position);
	}

	/** Gives the `this` of a derived constructor what `super()` returned. */
	bindReceiver(slot: number, value: number, position: number): void {
		if (this.hasCell(slot))
			bindSuperReceiver(
				this.#builder,
				this.context(slot, position),
				this.#places![slot]!,
				value,
				position,
			);
		else this.#write(slot, value);
	}

	/** Where an arrow function that is made now finds the `this` of a derived constructor. */
	shareReceiver(slot: number): {
		readonly binding: CapturedBinding;
		readonly place?: number;
	} {
		const cell = this.cell(slot);
		return cell === undefined
			? { binding: this.#own(slot).reference }
			: { binding: cell.context, place: cell.place };
	}

	/** What the local stands for in a function that is made now, at `position`. */
	share(slot: number, position: number): OuterLocal {
		const reader = this.#reader;
		return {
			kind: "local",
			name: reader.bindingName(slot),
			local: reader.localKind(slot),
			at: this.#placeOf(slot, position),
		};
	}

	#placeOf(slot: number, position: number): OuterPlace {
		const cell = this.cell(slot);
		if (cell !== undefined)
			return { kind: "cell", ...cell, ...(this.#isFilled(slot) ? { isSet: true } : {}) };
		const shared = this.#shared?.get(slot);
		if (shared?.awaited !== undefined)
			return { kind: "value", binding: shared.reference };
		if (!this.isSet(slot)) return UNSET;
		// Nothing can call a function that has this name ahead of the declaration that gives it one.
		if (this.#sources[slot] === NOTHING)
			return { kind: "literal", literal: { op: Op.Undefined, immediate: 0 } };
		const own = this.#own(slot);
		const literal = this.#captures.literalOf(own, position);
		return literal === undefined
			? { kind: "value", binding: own.reference }
			: { kind: "literal", literal };
	}

	/**
	 * Lets functions use the local before it has a value, as none of them runs until then. It
	 * needs a `settle` once it has one. Returns whether it does, which one in a cell doesn't.
	 */
	tie(slot: number): boolean {
		if (this.hasCell(slot)) return false;
		this.#captures.tie(this.#own(slot));
		return true;
	}

	settle(slot: number): void {
		if (!this.hasCell(slot)) this.#captures.settle(this.#own(slot));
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
			const context = this.#valueOf(slot, position);
			const copy = emitRuntime(builder, "copyContext", position, [context]);
			// The code up to here had the one of the first round, and each round has another one.
			if (this.#sources[slot]! <= NOTHING) this.#setSource(slot, builder.newVariable());
			builder.write(this.#sources[slot]! - 1, copy);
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

	#fill(slot: number): void {
		(this.#filled ??= new Uint8Array(this.#reader.header(Header.locals)))[slot] = 1;
	}

	#isFilled(slot: number): boolean {
		return this.#filled?.[slot] === 1;
	}

	/** The binding that the functions in this one have for the local, or for the context it stands for. */
	#own(slot: number): OwnBinding {
		const known = this.#shared?.get(slot);
		if (known !== undefined) return known;
		const source = this.#sources[slot]!;
		const own = this.#captures.declare(
			this.#key(slot),
			source === NOTHING ? undefined : source > 0 ? source - 1 : source,
		);
		(this.#shared ??= new Map()).set(slot, own);
		if (!this.#reader.isOwnLocal(slot)) this.#keptOf(slot).shared.push(own);
		return own;
	}

	/** Has the local be a variable or, given a `directSource`, a value. */
	#setSource(slot: number, source: number): void {
		this.#sources[slot] = source < 0 ? source : source + 1;
		const shared = this.#shared?.get(slot);
		if (shared !== undefined) shared.source = source;
	}

	/** What the local has, or the context that it stands for. */
	#valueOf(slot: number, position: number): number {
		const source = this.#sources[slot]!;
		if (source < 0) {
			this.#work.directReads++;
			return this.#builder.resolve(~source);
		}
		this.#work.builderReads++;
		return this.#builder.read(this.#variableOf(slot), position);
	}

	#variableOf(slot: number): number {
		if (this.#sources[slot] === NOTHING)
			this.#setSource(slot, this.#builder.newVariable());
		return this.#sources[slot]! - 1;
	}

	#write(slot: number, value: number): void {
		if (this.#shared?.get(slot)?.taken)
			this.#fail(`${this.#key(slot)} changes after a function took it`);
		if (!this.isSingle(slot)) this.#builder.write(this.#variableOf(slot), value);
		else if (this.#sources[slot] === NOTHING) this.#setSource(slot, directSource(value));
		else this.#fail(`${this.#key(slot)} gets a second value, though nothing assigns it`);
	}

	#fail(rule: string): never {
		throw new VerificationError(`the closure plan of ${this.#builder.name}`, rule);
	}

	/** Where the cell of a local is, for an operation on it. */
	#cellOf(slot: number, position: number): [number, number] {
		return [
			this.context(slot, position),
			this.#builder.number(this.#places![slot]!, position),
		];
	}

	#outerCell({ context, place }: CapturedCell, position: number): [number, number] {
		return [
			this.#captures.read(context, position),
			this.#builder.number(place, position),
		];
	}

	#uninitialized(name: string, position: number): number {
		return emitRuntime(this.#builder, "uninitialized", position, [
			this.#nameOf(name, position),
		]);
	}

	/** What a use of a cell takes to say that it has no value, unless it `isSet`. */
	#nameUnless(isSet: boolean | undefined, name: string, position: number): Array<number> {
		return isSet ? [] : [this.#nameOf(name, position)];
	}

	#nameOf(name: string, position: number): number {
		return this.#builder.emit(Op.String, position, this.#builder.propertyName(name));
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

function isHoisted(kind: number): boolean {
	return (
		kind === LocalKind.variable ||
		kind === LocalKind.function ||
		kind === LocalKind.blockFunction
	);
}

/** Those that the body gives a value again because it declares their name too, as a `var` can. */
function redeclaredParameters(
	reader: BodyReader,
	hoistedTo: ReadonlySet<number>,
): ReadonlySet<number> {
	const { pc } = reader;
	const parameters = reader.header(Header.parameters);
	const formals =
		BodyFlag.parameterDefaults | BodyFlag.parameterPatterns | BodyFlag.restParameter;
	// Without any of these the function has no operations that give the parameters a value.
	let isBody = (reader.header(Header.flags) & formals) === 0;
	let found: Set<number> | undefined;
	const add = (slot: number) => {
		if (slot >= 0 && slot < parameters) (found ??= new Set()).add(slot);
	};
	for (const slot of hoistedTo) add(slot);
	reader.seek(-1);
	while (reader.nextOf(DECLARES))
		if (reader.op === HirOp.EndParameters) isBody = true;
		else if (isBody) add(reader.operand);
	reader.seek(pc);
	return found ?? NO_SLOTS;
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
