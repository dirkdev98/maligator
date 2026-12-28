import { AT_ENTRY, AT_PART, NEVER, sealPlan, VisibleKind } from "./closure-plan.ts";
import type { DraftStep, VisibleScope } from "./closure-plan.ts";
import { grown, lastOf, newIntegers, pushTo } from "./columns.ts";
import {
	Header,
	HirOp,
	Local,
	LocalKind,
	LOCAL_LENGTH,
	OperandKind,
	OPERATIONS,
	OuterFlag,
} from "./hir.ts";
import type { BodyReader } from "./hir.ts";
import {
	addLocal,
	addOuter,
	assignLocal,
	describeOuter,
	kindOfLocal,
	mentionOuter,
	opAt,
	operandAt,
	planBody,
	positionAt,
	positionOfLocal,
	settle,
} from "./writer.ts";
import type { BodyWriter } from "./writer.ts";

/** What the binder answers for a name without a slot, or without one yet. */
export const UNRESOLVED = -1;
/** What it answers for a `var` whose name a lexical declaration around it has. */
export const CONFLICT = -2;

/** By operation: whether it assigns a binding that something else declares. */
const ASSIGNS = new Uint8Array(256);
for (const op of [
	HirOp.WriteBinding,
	HirOp.SetBinding,
	HirOp.UpdateBinding,
	HirOp.SuperCall,
])
	ASSIGNS[op] = 1;

/** By operation: whether it starts a loop over what something has. */
const ITERATES = new Uint8Array(256);
for (const op of [HirOp.ForIn, HirOp.ForOf, HirOp.ForAwaitOf]) ITERATES[op] = 1;

/** What a scope is of, as far as the names in it are concerned. */
export const ScopeKind = {
	/** A list of statements in braces. */
	block: 0,
	/** The parameters of a function, and unless those run code also its body. */
	function: 1,
	/** The body of a function whose parameters run code. */
	body: 2,
	/** The names in the head of a loop, which are others in each round. */
	loop: 3,
	/** All clauses of a `switch`. */
	switch: 4,
	/** A `catch` with only a name, which a `var` in its block can have as well. */
	catchName: 5,
	catchPattern: 6,
	/** The name that a class has for itself. */
	class: 7,
	/** A static block of a class, which has its own `var`s. */
	staticBlock: 8,
	/** What a loop goes over, where the names in its head are there without a value. */
	iterated: 9,
} as const;
export type ScopeKind = (typeof ScopeKind)[keyof typeof ScopeKind];

/** Whether a scope of `kind` has the `var`s in it. */
function hasVariables(kind: number): boolean {
	return (
		kind === ScopeKind.function ||
		kind === ScopeKind.body ||
		kind === ScopeKind.staticBlock
	);
}

/** The columns of a declaration. */
const Row = {
	name: 0,
	slot: 1,
	/** The scope it is in, by how many are around that one. */
	scope: 2,
	/** The declaration that the name had before. */
	shadowed: 3,
	/** The declaration before it in its scope. */
	previous: 4,
	/** Where a `var` or parameter was declared last. `LEXICAL` for any other. */
	variableAt: 5,
	/** The scope in which a use of it is certain, which is its own or none. */
	certainIn: 6,
	/** One more than the last operation that gives it a value, as far as that is certain. */
	written: 7,
	/** `RowFlag` bits. */
	flags: 8,
	/** What it is sorted by among those of its scope: its slot, or that of a parameter it repeats. */
	order: 9,
} as const;
const ROW_LENGTH = 10;
/** Row 0 stands for no declaration, in no scope. */
const FIRST_ROW = ROW_LENGTH;
const NO_SCOPE = -1;
const LEXICAL = -1;

const RowFlag = {
	parameter: 1,
	/** A statement with `var` declares it. */
	variable: 2,
	/** A declaration of a function gives it its value. Its uses say when that has to be there. */
	function: 4,
	/** Some uses were certain before a function turned out to have its name. */
	usedEarly: 8,
	/** A function in a block that another one of its name can replace, in sloppy code. */
	repeatable: 16,
	/** A function that has to be there from the start, whether something uses it or not. */
	madeFirst: 32,
	/** A function that something makes. */
	made: 64,
} as const;

/** The columns of an open scope. */
const Scope = {
	start: 0,
	/** Its last declaration. */
	last: 1,
	/** Where the rows ended before it. */
	rows: 2,
	/** How many operations came before it. */
	index: 3,
	kind: 4,
	/** The first operation of the code that has its names, and where that starts. */
	entry: 5,
	entryStart: 6,
	/** How much there was of each of these before it. */
	captures: 7,
	statements: 8,
	declared: 9,
	hoists: 10,
	/** 1 if a direct `eval` can name what it declares. */
	seesEval: 11,
	/** The operations in it that don't have its names, which only a loop has. */
	gap: 12,
	gapEnd: 13,
} as const;
const SCOPE_LENGTH = 14;

/** The columns of a name. */
const Name = {
	/** Its innermost declaration. */
	row: 0,
	/** One more than the index of the last operation that waits for its slot, or 0. */
	use: 1,
	/** The function that this operation is in, by its number: one more than are around it. */
	function: 2,
	/** Its last capture that is still about an unknown declaration, or 0. */
	capture: 3,
} as const;
const NAME_LENGTH = 4;
const NO_FUNCTION = 0;
/** The number of the function that the program itself is. */
const PROGRAM = 1;

/** A write to a module name at an operation that can be removed by a later rewrite. */
export interface BoundModuleWrite {
	readonly name: number;
	readonly pc: number;
	readonly kind: "root" | "class" | "function";
}

/** What `#waiting` has for a name: that, and its use and function from before this one. */
const WAITING_LENGTH = 3;

/**
 * The columns of a capture: a use of a name by a function that the code makes. Times are four
 * times an offset in the source, so that what happens right after it has one of its own.
 */
const Capture = {
	name: 0,
	/** The capture of the same name before it. */
	previous: 1,
	/** The operation that it is at, which is a `Link` unless its flags say otherwise. */
	op: 2,
	/** The first operation that runs once the function can exist. */
	index: 3,
	time: 4,
	/** `CaptureFlag` bits. */
	flags: 5,
	/** For a use by code of the function itself, one more than its last write, or 0. */
	written: 6,
} as const;
const CAPTURE_LENGTH = 7;
const FIRST_CAPTURE = CAPTURE_LENGTH;

const CaptureFlag = {
	/** The binding can get another value while the function exists. */
	shared: 1,
	/** Nothing ever makes the function. */
	dead: 2,
	/** No operation links the name. It only counts as a use. */
	unlinked: 4,
	/** No function has the name either. */
	mention: 8,
	/** A function in a block has the name, which sloppy code may also give to a `var`. */
	block: 16,
	/** The scope of that `var` is closed. */
	passed: 32,
	/** A `catch` on the way there has the name as well. */
	caught: 64,
} as const;

/** What `#outers` has for each name: that, its first position and `OuterFlag` bits. */
const OUTER_LENGTH = 3;
/** Per open loop: the first operation that runs again, its time, and the captures before it. */
const LOOP_LENGTH = 4;
/** What `#declared` has for a function declaration; see `Declared`. */
const DECLARED_LENGTH = 5;
/** Per function in a block: its name, operation, position, and the scope of its declaration. */
const HOIST_LENGTH = 4;

/** What functions in blocks do with a name of the function around them. */
interface Mention {
	/** Whether the name has a value before such a function runs; see `replaceFirst`. */
	readonly isGiven: boolean;
	/** Whether each of them is in a `catch` that has the name for something else. */
	readonly isCaught: boolean;
}

/** What a function does with a name that counts as used around it as well. */
interface KeptUse {
	readonly name: number;
	/** The first operation and time where something takes it, or `NEVER`. */
	readonly captured: number;
	readonly time: number;
	/** One more than the last operation that gives it a value, or 0. */
	readonly written: number;
	readonly isCell: boolean;
}

/** A function that a statement list declares, while the binder finds out where it is made. */
interface Declared {
	readonly name: number;
	/** Its place among those of the list, by the first declaration of its name. */
	readonly order: number;
	/** Its first `Link`, and its `Function`. */
	first: number;
	op: number;
	/** Its captures, from the first one up to the last. */
	captures: number;
	capturesEnd: number;
	/** The operations before which it has to be there, if any. */
	needed: number;
	/** Those of the same list that it uses, each once per use and in no order. */
	readonly uses: Array<Declared>;
	isMade: boolean;
}

/**
 * The use that waits before `use`. One that isn't earlier is of an operation that was taken back
 * without `withdraw`, and would make the walk along them endless.
 */
function earlier(use: number, before: number): number {
	if (before >= use) throw new Error(`use ${use} of a name waits for ${before}`);
	return before;
}

/** The last of `clauses`, by where they start, that starts at or before the operation `op`. */
function clauseOf(clauses: ReadonlyArray<number>, op: number): number {
	let low = 0;
	let high = clauses.length - 1;
	while (low < high) {
		const middle = (low + high + 1) >> 1;
		if (clauses[middle]! <= op) low = middle;
		else high = middle - 1;
	}
	return low;
}

/**
 * Resolves names while the parser reads them. Each name knows its innermost declaration, which
 * knows the one it shadows. Opening or closing a scope then costs what it declares and nothing
 * for what it doesn't.
 *
 * Only a use directly in the scope that declares its name resolves at once: anywhere deeper, or
 * earlier, a declaration further on in the source can still come between the two. Such a use
 * waits for the scopes around it to close. Its operand has the waiting use of the same name
 * before it, so a scope finds the uses of what it declares and never sees any other.
 *
 * Each function has such uses of its own. What still waits when it closes gets a slot outside
 * it, and that counts as one use by the function around it.
 *
 * It finds the `ClosurePlan` of each function on the way. A name needs a cell if a function that
 * uses it can exist while something else gives it a value. The uses of a name are in the order of
 * the operations, which is that in which the code runs but for loops and what the parser reports
 * as running `ahead`. So the plan falls out of a comparison of indexes when a scope closes. Only
 * captures are written down for it, which a function without others in it has none of.
 *
 * Positions are offsets in the source.
 */
export class Binder {
	#names = new Int32Array(512);
	#rows = new Int32Array(256);
	#rowsEnd = FIRST_ROW;
	#scopes = new Int32Array(8 * SCOPE_LENGTH);
	/** The innermost scope. */
	#scope = NO_SCOPE;
	/** The innermost function, by its number. */
	#level = NO_FUNCTION;
	/** By function: the scope with its `var`s, and what waited and what was captured before it. */
	readonly #functionScopes = [NO_SCOPE];
	/** Those with the `var`s of what is around the open static blocks. */
	readonly #variableScopes: Array<number> = [];
	readonly #waitingBefore = [0];
	readonly #capturesBefore = [FIRST_CAPTURE];
	/** The names that uses wait for, and some that they no longer do; see `WAITING_LENGTH`. */
	readonly #waiting = newIntegers();
	#captures = new Int32Array(32 * CAPTURE_LENGTH);
	#capturesEnd = FIRST_CAPTURE;
	/** Per statement of the open lists: its first operation and where it starts. */
	readonly #statements = newIntegers();
	readonly #loops = newIntegers();
	/** The names of open patterns. */
	readonly #held = newIntegers();
	readonly #declared: Array<number> = [];
	/** The functions in blocks that sloppy code may also give to a `var`. */
	readonly #hoists: Array<number> = [];
	/** By function: the steps of its plan so far, and the `var`s for functions in blocks. */
	readonly #steps: Array<Array<DraftStep> | undefined> = [];
	readonly #hoisted: Array<Array<number> | undefined> = [];
	readonly #visible: Array<Array<VisibleScope> | undefined> = [];
	/** What the closures of the outermost function use of its own names, once that is closed. */
	capturedSlots: Array<number> = [];
	moduleWrites: Array<BoundModuleWrite> = [];
	#classElements = 0;
	/** Deferred uses still need the region they occurred in when they resolve. */
	#classWrites: Set<number> | undefined;
	#writingLinks: Map<number, number> | undefined;
	/** The names that the function which closed last uses from outside it; see `OUTER_LENGTH`. */
	readonly #outers = newIntegers();
	/** How many of those have a slot. The rest only count as uses. */
	#outerSlots = 0;
	/**
	 * Whether the `var`s and functions of the program are those of code outside of it, as in
	 * sloppy `eval` and scripts.
	 */
	sharesVariables = false;
	/** Whether the program makes all of its functions before its first statement, as `eval` does. */
	makesAllFirst = false;

	constructor() {
		this.#rows[Row.scope] = NO_SCOPE;
		this.#rows[Row.certainIn] = UNRESOLVED;
		this.#rows[Row.variableAt] = LEXICAL;
	}

	/**
	 * Forgets the last program, whose names are the first `count` of their table. All of its scopes
	 * are closed.
	 */
	reset(count: number): void {
		this.#names.fill(0, 0, count * NAME_LENGTH);
		this.capturedSlots = [];
		this.moduleWrites = [];
		this.#classElements = 0;
		this.#classWrites = undefined;
		this.#writingLinks = undefined;
		this.sharesVariables = false;
		this.makesAllFirst = false;
	}

	/** How many names it has room for. */
	get size(): number {
		return this.#names.length / NAME_LENGTH;
	}

	/** Opens a scope that starts at `start`, before the next operation of `writer`. */
	openScope(writer: BodyWriter, start: number, kind: ScopeKind = ScopeKind.block): void {
		const at = ++this.#scope * SCOPE_LENGTH;
		if (at === this.#scopes.length) this.#scopes = grown(this.#scopes, at + 1);
		const scopes = this.#scopes;
		scopes[at + Scope.start] = start;
		scopes[at + Scope.last] = 0;
		scopes[at + Scope.rows] = this.#rowsEnd;
		scopes[at + Scope.index] = writer.length;
		scopes[at + Scope.kind] = kind;
		scopes[at + Scope.entry] = writer.length;
		scopes[at + Scope.entryStart] = start;
		scopes[at + Scope.captures] = this.#capturesEnd;
		scopes[at + Scope.statements] = this.#statements.length;
		scopes[at + Scope.declared] = this.#declared.length;
		scopes[at + Scope.hoists] = this.#hoists.length;
		scopes[at + Scope.seesEval] = 0;
		scopes[at + Scope.gapEnd] = 0;
	}

	/** Has the code of the innermost scope start with the next operation, at `start`. */
	enterScope(writer: BodyWriter, start = this.scopeStart): void {
		const at = this.#scope * SCOPE_LENGTH;
		this.#scopes[at + Scope.entry] = writer.length;
		this.#scopes[at + Scope.entryStart] = start;
	}

	/** Opens the scope with the parameters and `var`s of a function, which starts at `start`. */
	openFunction(writer: BodyWriter, start: number): void {
		this.openScope(writer, start, ScopeKind.function);
		const level = ++this.#level;
		this.#functionScopes[level] = this.#scope;
		this.#waitingBefore[level] = this.#waiting.length;
		this.#capturesBefore[level] = this.#capturesEnd;
		this.#steps[level] = undefined;
		this.#hoisted[level] = undefined;
		this.#visible[level] = undefined;
	}

	/**
	 * Goes on with the body of a function whose parameters run code, at its `start`. Its `var`s
	 * are then others than the parameters, as that code can keep those. `closeFunction` closes it.
	 */
	openBody(writer: BodyWriter, start: number): void {
		this.openScope(writer, start, ScopeKind.body);
		this.#functionScopes[this.#level] = this.#scope;
	}

	/** Opens the scope of a static block, which runs as a part of the innermost function. */
	openStaticBlock(writer: BodyWriter, start: number): void {
		this.#variableScopes.push(this.#functionScopes[this.#level]!);
		this.openScope(writer, start, ScopeKind.staticBlock);
		this.#functionScopes[this.#level] = this.#scope;
	}

	closeStaticBlock(writer: BodyWriter): void {
		this.closeScope(writer);
		this.#functionScopes[this.#level] = this.#variableScopes.pop()!;
	}

	enterClassElements(): void {
		if (this.#level === PROGRAM) this.#classElements++;
	}

	leaveClassElements(): void {
		if (this.#level === PROGRAM) this.#classElements--;
	}

	/** Where the innermost scope starts. */
	get scopeStart(): number {
		return this.#scopes[this.#scope * SCOPE_LENGTH + Scope.start]!;
	}

	/** What `addLocal` takes for a local of the innermost scope. */
	get localScope(): number | undefined {
		return this.#blockAt(this.#scope);
	}

	/** What `addLocal` takes for a `var` of the innermost function. */
	get variableScope(): number | undefined {
		return this.#blockAt(this.#functionScopes[this.#level]!);
	}

	#blockAt(scope: number): number | undefined {
		const at = scope * SCOPE_LENGTH;
		return this.#scopes[at + Scope.kind] === ScopeKind.function
			? undefined
			: this.#scopes[at + Scope.start]!;
	}

	/** Whether the innermost scope isn't that of a function. */
	get isInBlock(): boolean {
		return this.#scope !== this.#functionScopes[this.#level];
	}

	/** Starts the next statement of a list, at `start` and with the next operation. */
	startStatement(writer: BodyWriter, start: number): void {
		pushTo(this.#statements, writer.length);
		pushTo(this.#statements, start);
	}

	/** Starts the next clause of the `switch` whose scope is the innermost one, with its test. */
	startClause(writer: BodyWriter): void {
		// It starts a statement too, so the last one before an operation tells its clause.
		pushTo(this.#statements, writer.length);
		pushTo(this.#statements, CLAUSE);
	}

	/**
	 * Says that a direct `eval` runs here, or a function that has one in it. It can use every name
	 * that is there, also of what a scope declares further on. So all of those get cells, and the
	 * functions of declarations are there from the start.
	 */
	markEval(): void {
		const scopes = this.#scopes;
		for (let scope = this.#scope; scope > NO_SCOPE; scope--) {
			const at = scope * SCOPE_LENGTH;
			if (scopes[at + Scope.seesEval] === 1) return;
			scopes[at + Scope.seesEval] = 1;
			// The names in the head of the loop are others once it runs.
			if (scopes[at + Scope.kind] === ScopeKind.iterated) scope--;
		}
	}

	/** Gives the uses in the scope that wait for what it declares their slot in `writer`. */
	closeScope(writer: BodyWriter): void {
		const rows = this.#rows;
		const names = this.#names;
		const scopes = this.#scopes;
		const scope = this.#scope * SCOPE_LENGTH;
		const index = scopes[scope + Scope.index]!;
		const isPlanned =
			this.#capturesEnd > scopes[scope + Scope.captures]! ||
			this.#declared.length > scopes[scope + Scope.declared]! ||
			scopes[scope + Scope.kind] === ScopeKind.switch ||
			scopes[scope + Scope.seesEval] === 1;
		if (isPlanned) this.#planScope(writer);
		if (scopes[scope + Scope.kind] === ScopeKind.iterated) {
			scopes[scope - SCOPE_LENGTH + Scope.gap] = index;
			scopes[scope - SCOPE_LENGTH + Scope.gapEnd] = writer.length;
		}
		if (this.#hoists.length > scopes[scope + Scope.hoists]!) this.#passHoists();
		for (let row = scopes[scope + Scope.last]!; row !== 0;) {
			const name = rows[row + Row.name]! * NAME_LENGTH;
			if (names[name + Name.function] === this.#level) {
				let use = names[name + Name.use]!;
				const slot = rows[row + Row.slot]!;
				while (use > index) {
					const pc = use - 1;
					const op = opAt(writer, pc);
					if (ASSIGNS[op] === 1) assignLocal(writer, slot);
					if (this.#level === PROGRAM)
						this.#moduleUse(writer, rows[row + Row.name]!, op, pc, slot);
					use = earlier(use, settle(writer, pc, slot));
				}
				names[name + Name.use] = use;
			}
			names[name + Name.row] = rows[row + Row.shadowed]!;
			row = rows[row + Row.previous]!;
		}
		this.#statements.length = scopes[scope + Scope.statements]!;
		if (isPlanned) this.#mentionFunctions(writer);
		this.#scope--;
	}

	/**
	 * Adds the `var`s of the innermost function for functions in its blocks, which sloppy code
	 * has unless something around the function can't be a `var` of its name. They are its last
	 * locals but for the name of the function itself.
	 */
	declareBlockFunctions(writer: BodyWriter): void {
		const scope = this.#functionScopes[this.#level]!;
		const at = scope * SCOPE_LENGTH;
		const hoists = this.#hoists;
		const from = this.#scopes[at + Scope.hoists]!;
		if (hoists.length === from) return;
		const parameters =
			this.#scopes[at + Scope.kind] === ScopeKind.body ? scope - 1 : scope;
		const hoisted: Array<number> = [];
		// Uses of such a name are those of a name from outside the program then, as its `var` is.
		const shared =
			this.sharesVariables && this.#level === PROGRAM
				? new Map<number, number>()
				: undefined;
		for (let hoist = from; hoist < hoists.length; hoist += HOIST_LENGTH) {
			const name = hoists[hoist]!;
			const row = this.#rowOf(name);
			if (this.#isParameter(row, parameters)) continue;
			let slot = shared?.get(name);
			if (slot !== undefined) {
				hoisted.push(hoists[hoist + 1]!, slot);
				continue;
			}
			if (this.#rows[row + Row.scope]! < parameters) {
				const position = hoists[hoist + 2]!;
				slot = addLocal(
					writer,
					name,
					LocalKind.blockFunction,
					position,
					this.variableScope,
				);
				if (shared === undefined) this.#declareIn(scope, name, slot, position, 0);
				else shared.set(name, slot);
			} else if (this.#rows[row + Row.variableAt] === LEXICAL) continue;
			else slot = this.#rows[row + Row.slot]!;
			hoisted.push(hoists[hoist + 1]!, slot);
		}
		hoists.length = from;
		if (hoisted.length > 0) this.#hoisted[this.#level] = hoisted;
	}

	/**
	 * Closes the scope of a function. Each name that it uses and doesn't declare gets one slot
	 * outside it, whatever is around the function. But for `self`, which a function expression
	 * calls itself: that has the local at `selfSlot`.
	 */
	closeFunction(writer: BodyWriter, self: number, selfSlot: number): void {
		this.declareBlockFunctions(writer);
		if (this.#scopes[this.#scope * SCOPE_LENGTH + Scope.kind] === ScopeKind.body) {
			this.closeScope(writer);
			this.#functionScopes[this.#level] = this.#scope;
		}
		// Not when a block closes: a `var` in it has its row among those of the block.
		this.#rowsEnd = this.#scopes[this.#scope * SCOPE_LENGTH + Scope.rows]!;
		this.closeScope(writer);
		const names = this.#names;
		const waiting = this.#waiting;
		const outers = this.#outers;
		const before = this.#waitingBefore[this.#level]!;
		const captures = this.#capturesBefore[this.#level]!;
		const hasCaptures = this.#capturesEnd > captures;
		outers.length = 0;
		for (let index = before; index < waiting.length; index += WAITING_LENGTH) {
			const name = waiting.values[index]!;
			const at = name * NAME_LENGTH;
			let use = names[at + Name.use]!;
			names[at + Name.use] = waiting.values[index + 1]!;
			names[at + Name.function] = waiting.values[index + 2]!;
			// A scope declared the name, or it was a label.
			if (use === 0) continue;
			let first = positionAt(writer, use - 1);
			const operand = name === self ? selfSlot : addOuter(writer, name, first);
			let flags = 0;
			do {
				const pc = use - 1;
				first = Math.min(first, positionAt(writer, pc));
				const op = opAt(writer, pc);
				if (ASSIGNS[op] === 1) flags |= OuterFlag.assigned | OuterFlag.shared;
				if (op !== HirOp.Link && op !== HirOp.RequireName) flags |= OuterFlag.used;
				if (this.#level === PROGRAM) this.#moduleUse(writer, name, op, pc, operand);
				use = earlier(use, settle(writer, pc, operand));
			} while (use !== 0);
			if (operand >= 0) {
				if (flags & OuterFlag.assigned) assignLocal(writer, operand);
				continue;
			}
			if (hasCaptures) flags |= this.#captureFlags(name, captures);
			describeOuter(writer, operand, first, flags);
			this.#addOuter(name, first, flags);
		}
		waiting.length = before;
		this.#outerSlots = outers.length / OUTER_LENGTH;
		if (hasCaptures) this.#dropCaptures(writer, captures, self);
		const steps = this.#steps[this.#level];
		const hoisted = this.#hoisted[this.#level];
		const visible = this.#visible[this.#level];
		if (visible !== undefined && self >= 0)
			visible.push({
				start: 0,
				from: 0,
				to: writer.length,
				kind: VisibleKind.self,
				slots: [selfSlot],
			});
		if (steps !== undefined || hoisted !== undefined || visible !== undefined)
			planBody(
				writer,
				sealPlan(steps ?? [], hoisted ?? NO_FUNCTIONS, visible ?? [], 4 * writer.start),
			);
		this.#level--;
	}

	/**
	 * Closes the scope that `openBody` opened, if any. What the function declares from here on is
	 * there for its parameters as well. All blocks have to be closed.
	 */
	closeBody(writer: BodyWriter): void {
		if (this.#scopes[this.#scope * SCOPE_LENGTH + Scope.kind] !== ScopeKind.body) return;
		this.declareBlockFunctions(writer);
		this.closeScope(writer);
		this.#functionScopes[this.#level] = this.#scope;
	}

	/** Has the function of `reader`, which is at `start`, count as the one that closed last. */
	recall(reader: BodyReader, start: number): void {
		this.#outers.length = 0;
		this.#outerSlots = reader.header(Header.outers);
		const count = this.#outerSlots + reader.header(Header.mentions);
		for (let slot = 0; slot < count; slot++)
			this.#addOuter(
				reader.tableName(reader.outerName(slot)),
				start + reader.outerPosition(slot),
				reader.outerFlags(slot),
			);
	}

	#addOuter(name: number, position: number, flags: number): void {
		const outers = this.#outers;
		pushTo(outers, name);
		pushTo(outers, position);
		pushTo(outers, flags);
	}

	/** How many outer slots the function has that closed last. */
	get outers(): number {
		return this.#outerSlots;
	}

	/** The name of an outer slot of that function. */
	outerName(slot: number): number {
		return this.#outers.values[OUTER_LENGTH * slot]!;
	}

	/** Where it uses that name first. */
	outerPosition(slot: number): number {
		return this.#outers.values[OUTER_LENGTH * slot + 1]!;
	}

	/**
	 * Has the function that closed last use its outer names from the innermost scope on, whose
	 * `Link`s are the last operations. The `Function` that makes it is at `start` and comes next.
	 */
	capture(writer: BodyWriter, start: number): void {
		const outers = this.#outers;
		const index = writer.length;
		const links = index - this.#outerSlots;
		for (let slot = 0; OUTER_LENGTH * slot < outers.length; slot++) {
			const flags = outers.values[OUTER_LENGTH * slot + 2]!;
			const isLinked = slot < this.#outerSlots;
			const name = outers.values[OUTER_LENGTH * slot]!;
			if (
				this.#level === PROGRAM &&
				isLinked &&
				(flags & (OuterFlag.assigned | OuterFlag.shared)) !== 0
			) {
				const pc = links + slot;
				if (this.#names[name * NAME_LENGTH + Name.use] === pc + 1)
					(this.#writingLinks ??= new Map()).set(pc, index);
				else if (isModuleBinding(writer, operandAt(writer, pc)))
					this.moduleWrites.push({ name, pc: index, kind: "function" });
			}
			this.#addCapture(
				name,
				isLinked ? links + slot : index,
				index,
				4 * start,
				(flags & OuterFlag.shared ? CaptureFlag.shared : 0) |
					(flags & OuterFlag.used ? 0 : CaptureFlag.dead) |
					(isLinked ? 0 : CaptureFlag.unlinked),
			);
		}
	}

	/**
	 * Says that the function declaration `name`, whose name is at `position`, is complete: its
	 * `Function` is the last operation but one. In a block of `sloppy` code, a `var` can get it.
	 */
	declareFunction(
		writer: BodyWriter,
		name: number,
		position: number,
		sloppy: boolean,
	): void {
		const op = writer.length - 2;
		const captures = this.#outers.length / OUTER_LENGTH;
		this.#declared.push(
			name,
			op - this.#outerSlots,
			op,
			this.#capturesEnd - captures * CAPTURE_LENGTH,
			this.#capturesEnd,
		);
		if (!sloppy || !this.isInBlock) return;
		this.#rows[this.#rowOf(name) + Row.flags]! |= RowFlag.repeatable;
		this.#hoists.push(name, op, position, this.#scope);
	}

	/** Has the function declaration `name` of the innermost scope be there from the start. */
	makeFirst(name: number): void {
		this.#rows[this.#rowOf(name) + Row.flags]! |= RowFlag.madeFirst;
	}

	/**
	 * Says that `name` has a value in the innermost function, all of whose blocks are closed,
	 * before a function in one of those gets it.
	 */
	replaceFirst(name: number): void {
		const captures = this.#captures;
		let entry = this.#names[name * NAME_LENGTH + Name.capture] ?? 0;
		for (
			const mark = this.#capturesBefore[this.#level]!;
			entry >= mark;
			entry = captures[entry + Capture.previous]!
		)
			if (captures[entry + Capture.flags]! & CaptureFlag.block)
				captures[entry + Capture.flags]! |= CaptureFlag.shared;
	}

	/** How many captures there are so far, for `ahead`, `tie` and `release`. */
	get captures(): number {
		return this.#capturesEnd;
	}

	/** How many names the open patterns have so far. */
	get held(): number {
		return this.#held.length;
	}

	/**
	 * Says that the code since `mark`, which are captures from before it, runs ahead of the
	 * operation `index` at `position`.
	 */
	ahead(mark: number, index: number, position: number): void {
		const captures = this.#captures;
		for (let at = mark; at < this.#capturesEnd; at += CAPTURE_LENGTH) {
			if (captures[at + Capture.flags]! & CaptureFlag.mention) continue;
			captures[at + Capture.index] = Math.min(captures[at + Capture.index]!, index);
			captures[at + Capture.time] = Math.min(captures[at + Capture.time]!, 4 * position);
		}
	}

	/**
	 * Says that no function made since `mark`, and before `until`, runs before `name` has its
	 * value, which the last operation has given it, at `end`.
	 */
	tie(
		writer: BodyWriter,
		mark: number,
		name: number,
		end: number,
		until = this.#capturesEnd,
	): void {
		const captures = this.#captures;
		for (let at = mark; at < until; at += CAPTURE_LENGTH) {
			if (captures[at + Capture.name] !== name) continue;
			captures[at + Capture.index] = writer.length;
			captures[at + Capture.time] = 4 * end;
		}
	}

	/** Says that a pattern gives `name` a value, which counts as done with the whole pattern. */
	hold(name: number): void {
		pushTo(this.#held, name);
	}

	/** Ends a pattern, with the `captures` and `held` from before it. */
	release(mark: number, held: number): void {
		if (this.#capturesEnd > mark)
			for (let index = held; index < this.#held.length; index++) {
				const name = this.#held.values[index]!;
				if (!this.#isOwnClassName(name)) this.#share(name, mark, NEVER, NEVER);
			}
		this.#held.length = held;
	}

	/** Starts code that runs again, in a loop that is at `start`. */
	openLoop(writer: BodyWriter, start: number): void {
		const loops = this.#loops;
		pushTo(loops, writer.length);
		pushTo(loops, 4 * start);
		pushTo(loops, this.#capturesEnd);
		pushTo(loops, 0);
	}

	/** Goes from the test of a `for` to its update. */
	startUpdate(writer: BodyWriter): void {
		this.#loops.values[this.#loops.length - 1] = writer.length;
	}

	/**
	 * Ends the update of a `for`. The next round tests a copy of the variables that this one
	 * leaves, so what the test writes to them comes after the functions of the update.
	 */
	endUpdate(writer: BodyWriter): void {
		const loops = this.#loops;
		const tested = lastOf(loops, LOOP_LENGTH);
		const updated = lastOf(loops);
		if (this.#capturesEnd === lastOf(loops, 2)) return;
		if (!this.#hasNames(loops.length - LOOP_LENGTH)) return;
		const written = this.#writtenIn(writer, tested, updated);
		const rows = this.#rows;
		for (
			let row = this.#scopes[this.#scope * SCOPE_LENGTH + Scope.last]!;
			row !== 0;
			row = rows[row + Row.previous]!
		)
			if (
				written.has(rows[row + Row.slot]!) ||
				this.#awaitsWrite(writer, rows[row + Row.name]!, tested, updated)
			)
				rows[row + Row.written] = writer.length;
	}

	/** The slots that operations from `index` on, and before `end`, are known to give a value. */
	#writtenIn(writer: BodyWriter, index: number, end: number): ReadonlySet<number> {
		const slots = new Set<number>();
		let waiting: ReadonlySet<number> | undefined;
		for (let op = index; op < end; op++) {
			const code = opAt(writer, op);
			if (ASSIGNS[code] === 0 && code !== HirOp.InitializeBinding) continue;
			waiting ??= this.#waitingFrom(writer, index);
			if (!waiting.has(op)) slots.add(operandAt(writer, op));
		}
		return slots;
	}

	/** Whether one of those operations assigns `name` and still waits for its slot. */
	#awaitsWrite(writer: BodyWriter, name: number, index: number, end: number): boolean {
		const at = name * NAME_LENGTH;
		if (this.#names[at + Name.function] !== this.#level) return false;
		let use = this.#names[at + Name.use]!;
		for (; use > index; use = operandAt(writer, use - 1))
			if (use <= end && ASSIGNS[opAt(writer, use - 1)] === 1) return true;
		return false;
	}

	/** Whether the innermost scope has the names of the loop at `loop`, and not of one around it. */
	#hasNames(loop: number): boolean {
		const scope = this.#scope * SCOPE_LENGTH;
		return (
			this.#scopes[scope + Scope.kind] === ScopeKind.loop &&
			// The scope is of a `for` from its start on, or else of what the loop goes over.
			(this.#loops.values[loop + 1] === 4 * this.#scopes[scope + Scope.start]! ||
				this.#loops.values[loop] === this.#scopes[scope + Scope.index])
		);
	}

	/** Ends code that runs again: a function of one round sees what the next ones write. */
	closeLoop(writer: BodyWriter): void {
		const loops = this.#loops;
		const at = loops.length - LOOP_LENGTH;
		const from = loops.values[at]!;
		const time = loops.values[at + 1]!;
		const mark = loops.values[at + 2]!;
		const isHead = this.#hasNames(at);
		loops.length = at;
		if (this.#capturesEnd === mark) return;
		const captures = this.#captures;
		// What a loop goes over runs once, before all rounds, though it is among their operations.
		const iterates = ITERATES[opAt(writer, from - 1)] === 1;
		const head = iterates ? from - 1 + operandAt(writer, from - 1) : NEVER;
		const body = iterates ? head + operandAt(writer, head) : NEVER;
		// What a loop assigns to comes before its head.
		let target: ReadonlySet<number> | undefined;
		const isTarget = (slot: number) =>
			(target ??= this.#writtenIn(writer, from, head)).has(slot);
		for (
			let entry = this.#capturesEnd - CAPTURE_LENGTH;
			entry >= mark;
			entry -= CAPTURE_LENGTH
		) {
			const name = captures[entry + Capture.name]!;
			// The last capture of a name stands for all of them.
			if (this.#names[name * NAME_LENGTH + Name.capture] !== entry) continue;
			const isFresh = isHead && this.#rows[this.#rowOf(name) + Row.scope] === this.#scope;
			if (isFresh || !this.#isWritten(writer, name, from, head, body, isTarget)) continue;
			if (this.#isOwnClassName(name)) {
				let last = entry;
				while (
					last >= mark &&
					captures[last + Capture.op]! > head &&
					captures[last + Capture.op]! <= body
				)
					last = captures[last + Capture.previous]!;
				if (last < mark) continue;
			}
			this.#share(name, mark, from, time);
		}
	}

	/** Whether `name` is that of an open class for itself, which code in it can't change. */
	#isOwnClassName(name: number): boolean {
		const scope = this.#rows[this.#rowOf(name) + Row.scope]! * SCOPE_LENGTH;
		return this.#scopes[scope + Scope.kind] === ScopeKind.class;
	}

	/**
	 * Declares `name` in the innermost scope, as `slot` of what the scope belongs to: a
	 * parameter at `variableAt`, or something lexical. The last declaration of a name holds.
	 * Returns whether the scope has another one, or a `var` of that name inside it, which is
	 * up to the parser to allow.
	 */
	declare(name: number, slot: number, variableAt = LEXICAL, isFunction = false): boolean {
		const rows = this.#rows;
		const row = this.#rowOf(name);
		const scope = rows[row + Row.scope]!;
		const at = this.#scope * SCOPE_LENGTH;
		const start = this.#scopes[at + Scope.start]!;
		const kind = this.#scopes[at + Scope.kind];
		let variable = row;
		while (this.#isCaughtBy(variable)) variable = rows[variable + Row.shadowed]!;
		// The name of a function is from the scope around it, though further on than its start. The
		// parameters of a CommonJS wrapper are at the start of the file, where a block can be too.
		const isTaken =
			scope === this.#scope ||
			(rows[variable + Row.scope]! >= this.#functionScopes[this.#level]! &&
				rows[variable + Row.variableAt]! > start) ||
			// The block of a `catch` can't declare its parameter again.
			(kind === ScopeKind.block && scope === this.#scope - 1 && this.#isCatch(scope)) ||
			(kind === ScopeKind.body && scope === this.#scope - 1 && variableAt === LEXICAL);
		const order =
			scope === this.#scope && variableAt !== LEXICAL ? rows[row + Row.order]! : slot;
		const declared = this.#declareIn(
			this.#scope,
			name,
			slot,
			variableAt,
			variableAt === LEXICAL ? (isFunction ? RowFlag.function : 0) : RowFlag.parameter,
		);
		this.#rows[declared + Row.order] = order;
		return isTaken;
	}

	/** The slot of a function in the innermost scope, a block, that another one can replace. */
	blockFunction(name: number): number {
		const row = this.#rowOf(name);
		return this.#rows[row + Row.scope] === this.#scope &&
			this.#rows[row + Row.flags]! & RowFlag.repeatable
			? this.#rows[row + Row.slot]!
			: UNRESOLVED;
	}

	/**
	 * The slot that the function already has for a `var` of `name` at `position`, or for a
	 * function of its statements. Without one, `declareVariable` has to follow, unless the answer
	 * is a `CONFLICT`.
	 */
	variable(name: number, position: number, isFunction = false): number {
		const rows = this.#rows;
		let row = this.#rowOf(name);
		while (this.#isCaughtBy(row)) row = rows[row + Row.shadowed]!;
		if (rows[row + Row.scope]! < this.#functionScopes[this.#level]!) return UNRESOLVED;
		if (rows[row + Row.variableAt] === LEXICAL) return CONFLICT;
		rows[row + Row.variableAt] = position;
		if (!isFunction) rows[row + Row.flags]! |= RowFlag.variable;
		else if ((rows[row + Row.flags]! & RowFlag.function) === 0) {
			rows[row + Row.flags]! |= RowFlag.function | RowFlag.usedEarly;
			rows[row + Row.certainIn] = UNRESOLVED;
		}
		return rows[row + Row.slot]!;
	}

	/** Declares `name` in the scope of the function, from any scope in it. */
	declareVariable(
		name: number,
		slot: number,
		position: number,
		isFunction = false,
	): void {
		this.#declareIn(
			this.#functionScopes[this.#level]!,
			name,
			slot,
			position,
			isFunction ? RowFlag.function : RowFlag.variable,
		);
	}

	/** Declares the object of the arguments, once all blocks of the function are closed. */
	declareArguments(name: number, slot: number, start: number): void {
		this.#declareIn(this.#functionScopes[this.#level]!, name, slot, start, 0);
	}

	/**
	 * Declares the `this` of a derived constructor, all of whose blocks are closed. Its cell comes
	 * before those of the parameters.
	 */
	declareReceiver(name: number, slot: number, start: number): void {
		const scope = this.#functionScopes[this.#level]!;
		const row = this.#declareIn(scope, name, slot, start, RowFlag.variable);
		this.#rows[row + Row.order] = -1;
	}

	/** Whether `name` is that of a `catch` around the current token, which a `var` can repeat. */
	isCaught(name: number): boolean {
		return this.#isCaughtBy(this.#rowOf(name));
	}

	/** Whether a use in the innermost function, all of whose blocks are closed, waits for `name`. */
	awaits(name: number): boolean {
		const at = name * NAME_LENGTH;
		return (
			this.#names[at + Name.function] === this.#level && this.#names[at + Name.use] !== 0
		);
	}

	/** The slot of `name` if the innermost function has declared it around the current token. */
	ownSlot(name: number): number {
		const row = this.#rowOf(name);
		return this.#rows[row + Row.scope]! >= this.#functionScopes[this.#level]!
			? this.#rows[row + Row.slot]!
			: UNRESOLVED;
	}

	/** The slot of `name` if it is certain, for a use in the innermost scope. */
	resolve(name: number): number {
		const row = this.#rowOf(name);
		return this.#rows[row + Row.certainIn] === this.#scope
			? this.#rows[row + Row.slot]!
			: UNRESOLVED;
	}

	/** The operand of the next operation `op` of `writer`, which uses `name`. */
	use(writer: BodyWriter, op: HirOp, name: number): number {
		const row = this.#rowOf(name);
		const moduleWrite = this.#level === PROGRAM && writesBinding(op);
		if (this.#rows[row + Row.certainIn] !== this.#scope) {
			if (moduleWrite && this.#classElements > 0)
				(this.#classWrites ??= new Set()).add(writer.length);
			return this.wait(name, writer.length);
		}
		const slot = this.#rows[row + Row.slot]!;
		if (ASSIGNS[op] === 1) {
			this.#rows[row + Row.written] = writer.length + 1;
			assignLocal(writer, slot);
		}
		if (moduleWrite && isModuleBinding(writer, slot))
			this.moduleWrites.push({
				name,
				pc: writer.length,
				kind: this.#classElements > 0 ? "class" : "root",
			});
		return slot;
	}

	#moduleUse(
		writer: BodyWriter,
		name: number,
		op: number,
		pc: number,
		slot: number,
	): void {
		if (!isModuleBinding(writer, slot)) return;
		if (writesBinding(op))
			this.moduleWrites.push({
				name,
				pc,
				kind: this.#classWrites?.has(pc) ? "class" : "root",
			});
		else if (op === HirOp.Link) {
			const closure = this.#writingLinks?.get(pc);
			if (closure !== undefined)
				this.moduleWrites.push({ name, pc: closure, kind: "function" });
		}
	}

	/** Says that the last operation is the declaration of `name` that gives it a value, at `end`. */
	initialized(writer: BodyWriter, name: number, end: number): void {
		const row = this.#rowOf(name);
		// Nothing can use a local that the binder doesn't know.
		if (row === 0) return;
		const index = writer.length - 1;
		this.#rows[row + Row.written] = index + 1;
		this.assigned(writer, name, end);
		// It is a use of the function that has the same name.
		if (this.#rows[row + Row.flags]! & RowFlag.function) this.#mention(name, index);
	}

	/** Says that the last operation gives `name` a value at `end`, in the declaration of it. */
	assigned(writer: BodyWriter, name: number, end: number): void {
		// A resource is registered first, which reads its method, and a getter for that can call it.
		const made = writer.length - 2;
		if (made < 0 || opAt(writer, made) !== HirOp.Function) return;
		// An object of a `with` can get the value instead, and then nothing gives it to the name.
		if (opAt(writer, writer.length - 1) === HirOp.SetBinding) return;
		const captures = this.#outers.length / OUTER_LENGTH;
		this.tie(writer, this.#capturesEnd - captures * CAPTURE_LENGTH, name, end);
	}

	/** Makes the operation at index `use` wait for the slot of `name`. Returns its operand. */
	wait(name: number, use: number): number {
		const at = this.#nameAt(name);
		const names = this.#names;
		const isFirst = names[at + Name.function] !== this.#level;
		const before = isFirst ? 0 : names[at + Name.use]!;
		if (isFirst) {
			const waiting = this.#waiting;
			pushTo(waiting, name);
			pushTo(waiting, names[at + Name.use]!);
			pushTo(waiting, names[at + Name.function]!);
			names[at + Name.function] = this.#level;
		}
		names[at + Name.use] = use + 1;
		return before;
	}

	/** Forgets the last use of `name`, at index `use` with `operand`, if that waits. */
	withdraw(name: number, use: number, operand: number): void {
		const at = name * NAME_LENGTH;
		const isWaiting =
			this.#names[at + Name.function] === this.#level &&
			this.#names[at + Name.use] === use + 1;
		if (isWaiting) this.#names[at + Name.use] = operand;
	}

	#rowOf(name: number): number {
		return this.#names[name * NAME_LENGTH + Name.row] ?? 0;
	}

	/** Where the columns of `name` are, for which it makes room. */
	#nameAt(name: number): number {
		const at = name * NAME_LENGTH;
		if (at >= this.#names.length) this.#names = grown(this.#names, at + NAME_LENGTH);
		return at;
	}

	#declareIn(
		scope: number,
		name: number,
		slot: number,
		variableAt: number,
		flags: number,
	): number {
		const at = this.#nameAt(name) + Name.row;
		const row = this.#rowsEnd;
		this.#rowsEnd += ROW_LENGTH;
		if (this.#rowsEnd > this.#rows.length) this.#rows = grown(this.#rows, this.#rowsEnd);
		const rows = this.#rows;
		const last = scope * SCOPE_LENGTH + Scope.last;
		// A `var` goes below the parameters of `catch` that hide it.
		let hidden = 0;
		let shadowed = this.#names[at]!;
		while (scope !== this.#scope && this.#isCaughtBy(shadowed)) {
			hidden = shadowed;
			shadowed = rows[shadowed + Row.shadowed]!;
		}
		const isCertain =
			(flags & RowFlag.function) === 0 &&
			this.#scopes[scope * SCOPE_LENGTH + Scope.kind] !== ScopeKind.switch;
		rows[row + Row.name] = name;
		rows[row + Row.slot] = slot;
		rows[row + Row.scope] = scope;
		rows[row + Row.shadowed] = shadowed;
		rows[row + Row.previous] = this.#scopes[last]!;
		rows[row + Row.variableAt] = variableAt;
		rows[row + Row.certainIn] = isCertain ? scope : UNRESOLVED;
		rows[row + Row.written] = 0;
		rows[row + Row.flags] = flags;
		rows[row + Row.order] = slot;
		this.#scopes[last] = row;
		if (hidden === 0) this.#names[at] = row;
		else rows[hidden + Row.shadowed] = row;
		return row;
	}

	#isCatch(scope: number): boolean {
		const kind = this.#scopes[scope * SCOPE_LENGTH + Scope.kind];
		return kind === ScopeKind.catchName || kind === ScopeKind.catchPattern;
	}

	/** Whether `row`, or one that it shadows, is a parameter of the function whose are in `scope`. */
	#isParameter(row: number, scope: number): boolean {
		const rows = this.#rows;
		for (let at = row; rows[at + Row.scope]! >= scope; at = rows[at + Row.shadowed]!)
			if (rows[at + Row.flags]! & RowFlag.parameter) return true;
		return false;
	}

	/** Whether `row` is the parameter of a `catch` in the innermost function that is only a name. */
	#isCaughtBy(row: number): boolean {
		const scope = this.#rows[row + Row.scope]!;
		return (
			scope > this.#functionScopes[this.#level]! &&
			this.#scopes[scope * SCOPE_LENGTH + Scope.kind] === ScopeKind.catchName
		);
	}

	#addCapture(
		name: number,
		op: number,
		index: number,
		time: number,
		flags: number,
		written = 0,
	): void {
		const at = this.#nameAt(name) + Name.capture;
		const entry = this.#capturesEnd;
		this.#capturesEnd += CAPTURE_LENGTH;
		if (this.#capturesEnd > this.#captures.length)
			this.#captures = grown(this.#captures, this.#capturesEnd);
		const captures = this.#captures;
		captures[entry + Capture.name] = name;
		captures[entry + Capture.previous] = this.#names[at]!;
		captures[entry + Capture.op] = op;
		captures[entry + Capture.index] = index;
		captures[entry + Capture.time] = time;
		captures[entry + Capture.flags] = flags;
		captures[entry + Capture.written] = written;
		this.#names[at] = entry;
	}

	/** Counts something at the operation `op` as a use of `name`, which no operation is for. */
	#mention(name: number, op: number, block = 0): void {
		const flags = CaptureFlag.mention | CaptureFlag.unlinked | block;
		this.#addCapture(name, op, NEVER, NEVER, flags);
	}

	/**
	 * Whether something gives `name` a value in the innermost function, from operation `from` on
	 * and not from `head` up to `body`.
	 */
	#isWritten(
		writer: BodyWriter,
		name: number,
		from: number,
		head: number,
		body: number,
		isTarget: (slot: number) => boolean,
	): boolean {
		const at = name * NAME_LENGTH;
		const row = this.#rowOf(name);
		const isOwn = this.#rows[row + Row.scope]! >= this.#functionScopes[this.#level]!;
		const written = isOwn ? this.#rows[row + Row.written]! : 0;
		if (written > from) {
			if (written <= head || written > body) return true;
			// That is only the last one.
			if (isTarget(this.#slotOf(row))) return true;
		}
		if (this.#names[at + Name.function] !== this.#level) return false;
		let use = this.#names[at + Name.use]!;
		while (use > from) {
			const isInHead = use > head && use <= body;
			if (!isInHead && ASSIGNS[opAt(writer, use - 1)] === 1) return true;
			use = operandAt(writer, use - 1);
		}
		return false;
	}

	/** Has the captures of `name` since `mark` need a cell, from `index` and `time` on. */
	#share(name: number, mark: number, index: number, time: number): void {
		const captures = this.#captures;
		let entry = this.#names[name * NAME_LENGTH + Name.capture] ?? 0;
		for (; entry >= mark; entry = captures[entry + Capture.previous]!) {
			const flags = captures[entry + Capture.flags]!;
			if (flags & CaptureFlag.dead || captures[entry + Capture.index] === NEVER) continue;
			captures[entry + Capture.flags] = flags | CaptureFlag.shared;
			captures[entry + Capture.index] = Math.min(captures[entry + Capture.index]!, index);
			captures[entry + Capture.time] = Math.min(captures[entry + Capture.time]!, time);
		}
	}

	/** `OuterFlag` bits for what the captures of `name` since `mark` say of it. */
	#captureFlags(name: number, mark: number): number {
		const captures = this.#captures;
		let result = 0;
		let entry = this.#names[name * NAME_LENGTH + Name.capture]!;
		for (; entry >= mark; entry = captures[entry + Capture.previous]!) {
			const flags = captures[entry + Capture.flags]!;
			if (flags & CaptureFlag.dead) continue;
			result |= OuterFlag.used;
			if (captures[entry + Capture.written]! > 0 || flags & CaptureFlag.shared)
				result |= OuterFlag.shared;
		}
		return result;
	}

	/**
	 * Forgets the captures since `mark` when their function closes. Names that have no operation
	 * here, but that count as used, go on as such in the function around it.
	 */
	#dropCaptures(writer: BodyWriter, mark: number, self: number): void {
		const captures = this.#captures;
		const names = this.#names;
		const outers = this.#outers;
		// Those with a slot, which leaves only the others to find below.
		for (let outer = 0; outer < outers.length; outer += OUTER_LENGTH)
			this.#dropCapturesOf(outers.values[outer]!, mark);
		if (self >= 0) this.#dropCapturesOf(self, mark);
		for (
			let entry = this.#capturesEnd - CAPTURE_LENGTH;
			entry >= mark;
			entry -= CAPTURE_LENGTH
		) {
			const name = captures[entry + Capture.name]!;
			if (names[name * NAME_LENGTH + Name.capture] !== entry) continue;
			const flags = this.#captureFlags(name, mark);
			if (flags !== 0) {
				this.#addOuter(name, writer.start, flags);
				mentionOuter(writer, name, flags);
			}
			this.#dropCapturesOf(name, mark);
		}
		this.#capturesEnd = mark;
	}

	#dropCapturesOf(name: number, mark: number): void {
		const at = name * NAME_LENGTH + Name.capture;
		let before = this.#names[at] ?? 0;
		while (before >= mark) before = this.#captures[before + Capture.previous]!;
		this.#names[at] = before;
	}

	/** Takes the uses of the innermost scope apart, before those get their slots. */
	#planScope(writer: BodyWriter): void {
		const rows = this.#rows;
		const names = this.#names;
		const captures = this.#captures;
		const scope = this.#scope * SCOPE_LENGTH;
		const kind = this.#scopes[scope + Scope.kind]!;
		const index = this.#scopes[scope + Scope.index]!;
		const mark = this.#scopes[scope + Scope.captures]!;
		const isOfFunction = hasVariables(kind);
		const seesEval = this.#scopes[scope + Scope.seesEval] === 1;
		// The scope starts before its first statement, also where both are at the same operation.
		const firstStep = this.#steps[this.#level]?.length ?? 0;
		const first = this.#makeFunctions(writer);
		const mentioned = isOfFunction ? this.#blockFunctions(mark) : undefined;
		const kept: Array<KeptUse> = [];
		const variables: Array<number> = [];
		const cells: Array<number> = [];
		const clauses = kind === ScopeKind.switch ? this.#clauseStarts() : undefined;
		for (
			let row = this.#scopes[scope + Scope.last]!;
			row !== 0;
			row = rows[row + Row.previous]!
		) {
			const name = rows[row + Row.name]!;
			// Of two parameters with one name nothing can use the first.
			if (this.#rowOf(name) !== row) continue;
			const at = name * NAME_LENGTH;
			let written = rows[row + Row.written]!;
			let isCell =
				seesEval ||
				(clauses !== undefined && this.#crossesClauses(writer, row, index, clauses));
			let captured = NEVER;
			// Nothing tells when the code of an `eval` hands out a function that has it.
			let time = seesEval ? 4 * writer.start : NEVER;
			let entry = names[at + Name.capture]!;
			for (; entry >= mark; entry = captures[entry + Capture.previous]!) {
				const flags = captures[entry + Capture.flags]!;
				if (flags & CaptureFlag.mention) {
					captures[entry + Capture.flags] = flags | CaptureFlag.caught;
					continue;
				}
				if (flags & CaptureFlag.dead) continue;
				if (flags & CaptureFlag.shared) isCell = true;
				captured = Math.min(captured, captures[entry + Capture.index]!);
				time = Math.min(time, captures[entry + Capture.time]!);
				written = Math.max(written, captures[entry + Capture.written]!);
			}
			names[at + Name.capture] = entry;
			if (
				captured !== NEVER &&
				kind === ScopeKind.function &&
				this.#level === NO_FUNCTION + 1
			)
				this.capturedSlots.push(rows[row + Row.slot]!);
			const flags = rows[row + Row.flags]!;
			// What nothing makes isn't used further out either.
			const isUnused = (flags & (RowFlag.function | RowFlag.made)) === RowFlag.function;
			const mention = isUnused ? undefined : mentioned?.get(name);
			const isUsed =
				captured !== NEVER ||
				(names[at + Name.function] === this.#level && names[at + Name.use]! > index);
			// Where only such functions make the `var`, a `catch` takes that use for its own name.
			const isTaken =
				mention?.isCaught &&
				!isUsed &&
				kindOfLocal(writer, rows[row + Row.slot]!) === LocalKind.blockFunction;
			const isGiven = isTaken ? undefined : mention?.isGiven;
			const matters = isGiven !== undefined || (!isCell && captured !== NEVER);
			if (matters && names[at + Name.function] === this.#level) {
				let use = names[at + Name.use]!;
				while (use > index && ASSIGNS[opAt(writer, use - 1)] !== 1)
					use = operandAt(writer, use - 1);
				if (use > index) written = Math.max(written, use);
			}
			if (isGiven !== undefined) {
				// A function is there before anything takes it.
				if (isGiven || flags & (RowFlag.made | RowFlag.parameter))
					written = Math.max(written, index, 1);
				if ((flags & RowFlag.variable) === 0)
					kept.push({ name, captured, time, written, isCell });
				// Nothing here follows when the `var` gets its value.
				isCell ||= captured !== NEVER;
			}
			if (!isCell && (captured === NEVER || captured >= written)) continue;
			// Nothing gives these a value, also not what assigns to them.
			if (kind === ScopeKind.iterated && !seesEval) continue;
			// The functions of a static block are there with what is lexical in it.
			const isVariable =
				isOfFunction &&
				rows[row + Row.variableAt] !== LEXICAL &&
				(kind !== ScopeKind.staticBlock ||
					kindOfLocal(writer, rows[row + Row.slot]!) === LocalKind.variable);
			(isVariable ? variables : cells).push(row, time);
		}
		const step = this.#scopes[scope + Scope.entry]!;
		const start = this.#scopes[scope + Scope.start]!;
		const ownCells = this.#sorted(writer, variables);
		const blockCells = this.#sorted(writer, cells);
		if (ownCells.length > 0)
			this.#addStep({
				at: kind === ScopeKind.function ? AT_ENTRY : AT_PART,
				start,
				cells: ownCells,
				functions: [],
			});
		if (blockCells.length > 0 || first.length > 0)
			this.#addStep(
				{
					at: step,
					start,
					cells: blockCells,
					functions: first,
					...(first.length > 0 && { isStart: true }),
				},
				firstStep,
			);
		if (seesEval) this.#show(writer, ownCells, blockCells);
		for (const { name, captured, time, written, isCell } of kept) {
			const flags = CaptureFlag.unlinked | (isCell ? CaptureFlag.shared : 0);
			this.#addCapture(name, index, captured, time, flags, written);
		}
	}

	/** Notes what a direct `eval` can name in the innermost scope, given the cells of that. */
	#show(
		writer: BodyWriter,
		variables: ReadonlyArray<number>,
		lexical: ReadonlyArray<number>,
	): void {
		const visible = (this.#visible[this.#level] ??= []);
		const scopes = this.#scopes;
		const scope = this.#scope * SCOPE_LENGTH;
		const kind = scopes[scope + Scope.kind]!;
		const isOfFunction = hasVariables(kind);
		const add = (
			kind: VisibleKind,
			start: number,
			from: number,
			to: number,
			cells: ReadonlyArray<number>,
		) => {
			const slots = cells.filter((_, index) => index % 2 === 0);
			visible.push({ start: start - writer.start, from, to, slots, kind });
		};
		const start = scopes[scope + (isOfFunction ? Scope.entryStart : Scope.start)]!;
		const from = scopes[scope + (isOfFunction ? Scope.entry : Scope.index)]!;
		const to = writer.length;
		if (lexical.length > 0) {
			const lexicalKind =
				kind === ScopeKind.catchName ? VisibleKind.catchName : VisibleKind.lexical;
			const gapEnd = scopes[scope + Scope.gapEnd]!;
			if (gapEnd > 0) add(lexicalKind, start, from, scopes[scope + Scope.gap]!, lexical);
			add(lexicalKind, start, gapEnd > 0 ? gapEnd : from, to, lexical);
		}
		if (isOfFunction)
			add(
				VisibleKind.variables,
				scopes[scope + Scope.start]!,
				scopes[scope + Scope.index]!,
				to,
				variables,
			);
	}

	#addStep(step: Omit<DraftStep, "depth">, at?: number): void {
		const steps = (this.#steps[this.#level] ??= []);
		steps.splice(at ?? steps.length, 0, { ...step, depth: this.#scope });
	}

	/** The slot and time of each cell, in the order in which the scope declares them. */
	#sorted(writer: BodyWriter, cells: ReadonlyArray<number>): ReadonlyArray<number> {
		if (cells.length === 0) return cells;
		if (cells.length === 2) return [this.#slotOf(cells[0]!), cells[1]!];
		const rows = this.#rows;
		const found = Array.from({ length: cells.length / 2 }, (_, index) => {
			const row = cells[2 * index]!;
			const slot = this.#slotOf(row);
			const kind = kindOfLocal(writer, slot);
			const isParameter = (rows[row + Row.flags]! & RowFlag.parameter) !== 0;
			return {
				slot,
				time: cells[2 * index + 1]!,
				rank: isParameter ? 0 : DECLARED_ORDER.indexOf(kind) + 1,
				// A function that turned out to be a `var` too has a slot from before that one.
				order:
					kind === LocalKind.variable && !isParameter
						? positionOfLocal(writer, slot)
						: rows[row + Row.order]!,
			};
		});
		found.sort((left, right) => left.rank - right.rank || left.order - right.order);
		return found.flatMap(({ slot, time }) => [slot, time]);
	}

	#slotOf(row: number): number {
		return this.#rows[row + Row.slot]!;
	}

	/**
	 * Whether a clause of a `switch` uses the lexical `row` that another one declares. Only a cell
	 * tells then that it has no value yet.
	 */
	#crossesClauses(
		writer: BodyWriter,
		row: number,
		index: number,
		clauses: ReadonlyArray<number>,
	): boolean {
		const rows = this.#rows;
		if (rows[row + Row.flags]! & RowFlag.function) return false;
		const name = rows[row + Row.name]!;
		const at = name * NAME_LENGTH;
		const mark = this.#scopes[this.#scope * SCOPE_LENGTH + Scope.captures]!;
		// Its declaration is in the clause that gives it a value, which each clause does itself.
		const own = clauseOf(clauses, rows[row + Row.written]! - 1);
		const isElsewhere = (op: number) =>
			clauseOf(clauses, op) !== own && this.#declaredAt(op) < 0;
		const dead = this.#deadLinks(writer, name, mark);
		if (this.#names[at + Name.function] === this.#level) {
			let use = this.#names[at + Name.use]!;
			for (; use > index; use = operandAt(writer, use - 1))
				if (
					isElsewhere(use - 1) &&
					// It reads the member of `module`, not the variable.
					opAt(writer, use - 1) !== HirOp.RequireName &&
					!dead?.has(use - 1)
				)
					return true;
		}
		const captures = this.#captures;
		let entry = this.#names[at + Name.capture]!;
		for (; entry >= mark; entry = captures[entry + Capture.previous]!) {
			const flags = captures[entry + Capture.flags]!;
			if ((flags & CaptureFlag.unlinked) === 0 || flags & CaptureFlag.dead) continue;
			if (isElsewhere(captures[entry + Capture.op]!)) return true;
		}
		return false;
	}

	/** Where each clause of the innermost scope, a `switch`, starts. */
	#clauseStarts(): ReadonlyArray<number> {
		const statements = this.#statements;
		const starts: Array<number> = [];
		const from = this.#scopes[this.#scope * SCOPE_LENGTH + Scope.statements]!;
		for (let at = from; at < statements.length; at += 2)
			if (statements.values[at + 1] === CLAUSE) starts.push(statements.values[at]!);
		return starts;
	}

	/** The statement of the innermost list that the operation `op` is in, by its place. */
	#statementOf(op: number): number {
		const statements = this.#statements;
		let low = this.#scopes[this.#scope * SCOPE_LENGTH + Scope.statements]! / 2;
		let high = statements.length / 2 - 1;
		while (low < high) {
			const middle = (low + high + 1) >> 1;
			if (statements.values[2 * middle]! <= op) low = middle;
			else high = middle - 1;
		}
		return 2 * low;
	}

	/** Which function declaration of the innermost scope links or makes at `op`, or -1. */
	#declaredAt(op: number): number {
		const declared = this.#declared;
		const from = this.#scopes[this.#scope * SCOPE_LENGTH + Scope.declared]!;
		let low = from / DECLARED_LENGTH;
		let high = declared.length / DECLARED_LENGTH - 1;
		while (low <= high) {
			const middle = (low + high) >> 1;
			if (op < declared[DECLARED_LENGTH * middle + 1]!) high = middle - 1;
			else if (op > declared[DECLARED_LENGTH * middle + 2]!) low = middle + 1;
			else return DECLARED_LENGTH * middle;
		}
		return -1;
	}

	/**
	 * Finds where the functions are made that the innermost scope declares: ahead of the first
	 * statement that can get at them, also by way of each other. Nothing can then tell that they
	 * weren't there from the start, and what comes before it needs no cells for them. Returns the
	 * operations of those that have to be there from the start.
	 */
	#makeFunctions(writer: BodyWriter): ReadonlyArray<number> {
		const declared = this.#declared;
		const scope = this.#scope * SCOPE_LENGTH;
		const from = this.#scopes[scope + Scope.declared]!;
		if (declared.length === from) return NO_FUNCTIONS;
		const kind = this.#scopes[scope + Scope.kind]!;
		const isList = hasVariables(kind);
		const makesAll =
			kind === ScopeKind.function && this.makesAllFirst && this.#level === PROGRAM;
		const functions = new Map<number, Declared>();
		for (let at = from; at < declared.length; at += DECLARED_LENGTH) {
			const [name, first, op, captures, capturesEnd] = declared.slice(
				at,
				at + DECLARED_LENGTH,
			) as [number, number, number, number, number];
			const before = functions.get(name);
			if (before === undefined)
				functions.set(name, {
					name,
					order: op,
					first,
					op,
					captures,
					capturesEnd,
					// One in a block is there for its `var` where it is declared at the latest.
					needed: isList ? NEVER : first,
					uses: [],
					isMade: false,
				});
			else {
				// Only the last one of a name is ever made.
				this.#drop(before);
				const order = makesAll ? op : before.order;
				Object.assign(before, { order, first, op, captures, capturesEnd });
			}
		}
		const start = this.#scopes[scope + Scope.entryStart]!;
		const entry = this.#scopes[scope + Scope.entry]!;
		const isEarly =
			kind === ScopeKind.switch || makesAll || this.#scopes[scope + Scope.seesEval] === 1;
		const first = isEarly ? [...functions.values()] : [];
		if (!isEarly) {
			this.#findUses(writer, functions);
			for (const each of functions.values())
				if (
					this.#rows[this.#rowOf(each.name) + Row.flags]! &
					(RowFlag.parameter | RowFlag.madeFirst)
				)
					first.push(each);
		}
		this.#makeBatch(first, entry, start);
		const needed = [...functions.values()].filter((each) => !each.isMade);
		needed.sort((left, right) => left.needed - right.needed);
		const batches: Array<{ batch: ReadonlyArray<Declared>; position: number }> = [];
		for (let at = 0; at < needed.length && needed[at]!.needed !== NEVER;) {
			const statement = this.#statementOf(needed[at]!.needed);
			const batch: Array<Declared> = [];
			for (; at < needed.length; at++) {
				const each = needed[at]!;
				if (each.needed === NEVER || this.#statementOf(each.needed) !== statement) break;
				if (!each.isMade) batch.push(each);
			}
			if (batch.length === 0) continue;
			const index = this.#statements.values[statement]!;
			const position = this.#statements.values[statement + 1]!;
			this.#makeBatch(batch, index, position);
			batches.push({ batch, position });
			this.#addStep({
				at: index,
				start: position,
				cells: [],
				functions: batch.map(({ op }) => op),
			});
		}
		for (const each of functions.values()) if (!each.isMade) this.#drop(each);
		const mark = this.#scopes[scope + Scope.captures]!;
		for (const { batch, position } of batches) this.#shareEarlier(batch, mark, position);
		return first.map(({ op }) => op);
	}

	/** Nothing ever makes `declared`, so what it uses says nothing. */
	#drop({ captures: from, capturesEnd }: Declared): void {
		for (let entry = from; entry < capturesEnd; entry += CAPTURE_LENGTH)
			this.#captures[entry + Capture.flags]! |= CaptureFlag.dead;
	}

	/**
	 * Adds to `batch` what its functions use, and has them all be there right before the
	 * operation `index` at `position`. They can only use each other once the last one is there.
	 * They are made in the order of their declarations, which an edit of a use can't change.
	 */
	#makeBatch(batch: Array<Declared>, index: number, position: number): void {
		for (const each of batch) each.isMade = true;
		for (const { uses } of batch)
			for (const used of uses)
				if (!used.isMade) {
					used.isMade = true;
					batch.push(used);
				}
		batch.sort((left, right) => left.order - right.order);
		const captures = this.#captures;
		const made = new Set(batch.map(({ name }) => name));
		for (const name of made) this.#rows[this.#rowOf(name) + Row.flags]! |= RowFlag.made;
		for (const { captures: from, capturesEnd } of batch)
			for (let entry = from; entry < capturesEnd; entry += CAPTURE_LENGTH) {
				const isTied = made.has(captures[entry + Capture.name]!);
				captures[entry + Capture.index] = index;
				captures[entry + Capture.time] = 4 * position + (isTied ? 3 : 1);
			}
	}

	/**
	 * Has what takes one of `batch` at `position`, right before those are made, find it later. A
	 * class that starts the statement does, as its functions count as made where it starts. All
	 * functions have to be made, since only then their own captures have the right time.
	 */
	#shareEarlier(batch: ReadonlyArray<Declared>, mark: number, position: number): void {
		const captures = this.#captures;
		for (const { name } of batch) {
			let entry = this.#names[name * NAME_LENGTH + Name.capture]!;
			for (; entry >= mark; entry = captures[entry + Capture.previous]!)
				if (captures[entry + Capture.time]! <= 4 * position)
					captures[entry + Capture.flags]! |= CaptureFlag.shared;
		}
	}

	/** Finds the first use of each of `functions`, and which of them use each other. */
	#findUses(writer: BodyWriter, functions: ReadonlyMap<number, Declared>): void {
		const names = this.#names;
		const rows = this.#rows;
		const captures = this.#captures;
		const scope = this.#scope * SCOPE_LENGTH;
		const index = this.#scopes[scope + Scope.index]!;
		const mark = this.#scopes[scope + Scope.captures]!;
		const add = (used: Declared, at: number) => {
			const by = this.#declaredAt(at);
			if (by < 0) {
				used.needed = Math.min(used.needed, at);
				return;
			}
			const user = functions.get(this.#declared[by]!)!;
			// One that another declaration replaces uses nothing.
			if (user.op === this.#declared[by + 2]) user.uses.push(used);
		};
		const early = new Map<
			number,
			{ each: Declared; dead: ReadonlySet<number> | undefined }
		>();
		let earlyEnd = 0;
		for (const each of functions.values()) {
			const at = each.name * NAME_LENGTH;
			const dead = this.#deadLinks(writer, each.name, mark);
			if (names[at + Name.function] === this.#level)
				for (
					let use = names[at + Name.use]!;
					use > index;
					use = operandAt(writer, use - 1)
				)
					if (!dead?.has(use - 1)) add(each, use - 1);
			let entry = names[at + Name.capture]!;
			for (; entry >= mark; entry = captures[entry + Capture.previous]!)
				if (captures[entry + Capture.flags]! & CaptureFlag.unlinked)
					add(each, captures[entry + Capture.op]!);
			const row = this.#rowOf(each.name);
			if (rows[row + Row.flags]! & RowFlag.usedEarly) {
				early.set(rows[row + Row.slot]!, { each, dead });
				earlyEnd = Math.max(earlyEnd, each.first);
			}
		}
		// A `catch` ends the captures of its name, but a function in its block replaces this one.
		const hoisted = hasVariables(this.#scopes[scope + Scope.kind]!)
			? this.#hoisted[this.#level]
			: undefined;
		if (hoisted !== undefined) {
			const bySlot = new Map<number, Declared>();
			for (const each of functions.values())
				bySlot.set(this.#slotOf(this.#rowOf(each.name)), each);
			for (let at = 0; at < hoisted.length; at += 2) {
				const replaced = bySlot.get(hoisted[at + 1]!);
				if (replaced !== undefined) add(replaced, hoisted[at]!);
			}
		}
		if (early.size > 0) {
			const waiting = this.#waitingFrom(writer, index);
			for (let op = index; op < earlyEnd; op++) {
				const { operand } = OPERATIONS[opAt(writer, op)]!;
				if (operand !== OperandKind.binding && operand !== OperandKind.local) continue;
				if (waiting.has(op)) continue;
				const used = early.get(operandAt(writer, op));
				if (used === undefined || opAt(writer, op) === HirOp.DeclareFunction) continue;
				if (!used.dead?.has(op)) add(used.each, op);
			}
		}
	}

	/** The operations from `index` on whose operand isn't a slot yet. */
	#waitingFrom(writer: BodyWriter, index: number): ReadonlySet<number> {
		const operations = new Set<number>();
		const waiting = this.#waiting;
		const from = this.#waitingBefore[this.#level]!;
		for (let at = from; at < waiting.length; at += WAITING_LENGTH) {
			let use = this.#names[waiting.values[at]! * NAME_LENGTH + Name.use]!;
			for (; use > index; use = operandAt(writer, use - 1)) operations.add(use - 1);
		}
		return operations;
	}

	/** The operations that link `name` for functions that nothing makes, if there are any. */
	#deadLinks(
		writer: BodyWriter,
		name: number,
		mark: number,
	): ReadonlySet<number> | undefined {
		const captures = this.#captures;
		let dead: Set<number> | undefined;
		let entry = this.#names[name * NAME_LENGTH + Name.capture]!;
		for (; entry >= mark; entry = captures[entry + Capture.previous]!) {
			if ((captures[entry + Capture.flags]! & CaptureFlag.dead) === 0) continue;
			const op = captures[entry + Capture.op]!;
			if (opAt(writer, op) === HirOp.Link) (dead ??= new Set()).add(op);
		}
		return dead;
	}

	/**
	 * Has the functions of the block that just closed count as uses of their names around it,
	 * where sloppy code may give them to a `var`.
	 */
	#mentionFunctions(writer: BodyWriter): void {
		const scope = this.#scope * SCOPE_LENGTH;
		const from = this.#scopes[scope + Scope.declared]!;
		if (!hasVariables(this.#scopes[scope + Scope.kind]!))
			for (let at = from; at < this.#declared.length; at += DECLARED_LENGTH)
				this.#mention(this.#declared[at]!, writer.length - 1, CaptureFlag.block);
		if (this.#declared.length > from) this.#declared.length = from;
	}

	/**
	 * The names of functions in blocks that the innermost scope, one of a function, declares.
	 * Unless a statement with `var` declares such a name, it also counts as used further out.
	 */
	#blockFunctions(mark: number): ReadonlyMap<number, Mention> | undefined {
		const captures = this.#captures;
		let mentioned: Map<number, Mention> | undefined;
		for (let entry = mark; entry < this.#capturesEnd; entry += CAPTURE_LENGTH) {
			const flags = captures[entry + Capture.flags]!;
			if ((flags & CaptureFlag.block) === 0 || flags & CaptureFlag.passed) continue;
			captures[entry + Capture.flags] = flags | CaptureFlag.passed;
			const name = captures[entry + Capture.name]!;
			// Without a declaration here it goes further out by itself.
			if (this.#rows[this.#rowOf(name) + Row.scope] !== this.#scope) continue;
			const before = (mentioned ??= new Map<number, Mention>()).get(name);
			mentioned.set(name, {
				isGiven: (flags & CaptureFlag.shared) !== 0 || before?.isGiven === true,
				isCaught: (flags & CaptureFlag.caught) !== 0 && before?.isCaught !== false,
			});
		}
		return mentioned;
	}

	/**
	 * Has the functions in blocks of the innermost scope go on to the one around it, but for
	 * those that can't be a `var` out there as this scope has their name for something else.
	 */
	#passHoists(): void {
		const scope = this.#scope;
		const at = scope * SCOPE_LENGTH;
		const kind = this.#scopes[at + Scope.kind]!;
		// One that declares nothing has no functions either and hides no name.
		if (hasVariables(kind) || this.#scopes[at + Scope.last] === 0) return;
		const hoists = this.#hoists;
		const from = this.#scopes[at + Scope.hoists]!;
		const inner: Array<number> = [];
		// Those of the scope itself come before those of blocks in it.
		let end = from;
		for (let hoist = from; hoist < hoists.length; hoist += HOIST_LENGTH) {
			const name = hoists[hoist]!;
			const op = hoists[hoist + 1]!;
			const position = hoists[hoist + 2]!;
			if (hoists[hoist + 3] === scope) {
				hoists[end++] = name;
				hoists[end++] = op;
				hoists[end++] = position;
				hoists[end++] = PASSED;
			} else if (
				kind === ScopeKind.catchName ||
				this.#rows[this.#rowOf(name) + Row.scope] !== scope
			)
				inner.push(name, op, position, PASSED);
		}
		if (hoists.length > end) hoists.length = end;
		// A block can have more of them than a call can have arguments.
		for (const word of inner) hoists.push(word);
	}
}

function writesBinding(op: number): boolean {
	return (
		op === HirOp.WriteBinding || op === HirOp.SetBinding || op === HirOp.UpdateBinding
	);
}

function isModuleBinding(writer: BodyWriter, slot: number): boolean {
	return slot < 0 || writer.locals[slot * LOCAL_LENGTH + Local.scope]! < 0;
}

const NO_FUNCTIONS: ReadonlyArray<number> = [];
/** The kinds of locals that a scope declares after others, in that order. */
const DECLARED_ORDER: ReadonlyArray<number> = [
	LocalKind.variable,
	LocalKind.function,
	LocalKind.blockFunction,
];
/** Where a statement would start, for the start of a clause. */
const CLAUSE = -1;
/** The scope of a function in a block that is closed. */
const PASSED = -1;
