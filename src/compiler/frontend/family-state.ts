import { PositionName } from "../abi.ts";
import { CaptureTransport, directSource } from "../capture-transport.ts";
import type { CapturedBinding } from "../capture-transport.ts";
import { fingerprint } from "../fingerprint.ts";
import { NO_SOURCE, Op } from "../ir.ts";
import type { FamilyIr } from "../ir.ts";
import type { RejectName } from "../module-names.ts";
import type { SsaBuilder } from "../ssa.ts";
import { ClassNames } from "./classes-hidden.ts";
import { CallerEnvironment } from "./eval-context.ts";
import { newWork } from "./family-work.ts";
import { CALLER_ENVIRONMENT } from "./family.ts";
import type {
	Constructed,
	FamilyInput,
	FamilyProduct,
	MadeFamily,
	ModuleContext,
	RejectedUse,
} from "./family.ts";
import { BodyFlag, BodyReader, Header, HirOp } from "./hir.ts";
import type { NameTable } from "./names.ts";

/** By position: a text of the source, or undefined if two different ones have that position. */
type Texts = Map<number, string | undefined>;

const NO_TEXTS: ReadonlyMap<number, string | undefined> = new Map();
const encoder = new TextEncoder();

/**
 * How many times the code of a field with functions can be there. Each class in a field of
 * another one multiplies by the number of its `super()`s, which is only little code at first.
 */
const MAX_FIELD_COPIES = 4;
/**
 * How long the name of a family can be for those in it to start with it. With all of the names
 * around it in each, the names would grow with the square of how deep functions are nested.
 */
const LONGEST_PATH = 1000;

/**
 * What there is of one family while it is lowered. The values of the fields that it gives an
 * object are lowered on their own, and share this with the code of the function.
 */
export class FamilyState {
	readonly input: FamilyInput;
	readonly context: ModuleContext;
	readonly names: NameTable;
	readonly builder: SsaBuilder;
	readonly captures: CaptureTransport;
	readonly classNames = new ClassNames();
	readonly work = newWork();
	readonly made: Array<MadeFamily> = [];
	readonly jsonTexts: Array<string> = [];
	/** What the code of a direct `eval` gets from the code that calls it, if the family has that. */
	readonly caller: CallerEnvironment | undefined;
	/** The same for the functions in it. */
	readonly callerBinding: CapturedBinding | undefined;
	/** What a `super()` in it does with the object that it gets. */
	constructed: Constructed | undefined;
	/** Whether each `super()` calls one function for the fields, which this one has to make. */
	readonly sharesFields: boolean;
	/**
	 * By the position of a call: the text of its function. Optimization keeps nearly every call,
	 * so putting this off until something asks would save no texts.
	 */
	#called: Texts | undefined;
	#iterated: Texts | undefined;
	/** By the position of an access that can fail: the private name that is its key. */
	#privates: Texts | undefined;
	readonly #rejections: Array<RejectedUse> = [];
	/** By the name of each function in it: the last number that another one called so got. */
	#numbers: Map<string, number> | undefined;
	#path: string | undefined;
	#anonymous = 0;

	constructor(
		input: FamilyInput,
		context: ModuleContext,
		names: NameTable,
		builder: SsaBuilder,
	) {
		this.input = input;
		this.context = context;
		this.names = names;
		this.builder = builder;
		this.work.families = 1;
		const { family, owner, captures, callerEnvironment, member, invocation } =
			input.interface;
		this.captures = new CaptureTransport(builder, family, owner, captures);
		const { callerLayout } = context;
		if (callerLayout !== undefined) {
			this.callerBinding =
				owner === undefined
					? this.captures.declare(
							CALLER_ENVIRONMENT,
							directSource(builder.emit(Op.Param, NO_SOURCE, 0)),
						).reference
					: callerEnvironment;
			if (this.callerBinding !== undefined)
				this.caller = new CallerEnvironment(callerLayout, this.callerBinding);
		}
		const instance = member?.instance;
		const fields = instance === undefined ? undefined : fieldCopies(input, names);
		this.constructed =
			fields === undefined ? invocation?.constructed : { copies: fields.count, instance };
		this.sharesFields = fields?.isShared === true;
	}

	readonly reject: RejectName = (offset, message) => {
		this.#rejections.push({ offset, message });
	};

	/** The text of the function of each call so far. */
	get called(): ReadonlyMap<number, string | undefined> | undefined {
		return this.#called;
	}

	nameCalled(position: number, text: string): void {
		addText((this.#called ??= new Map()), position, text);
	}

	nameIterated(position: number, text: string): void {
		addText((this.#iterated ??= new Map()), position, text);
	}

	namePrivate(position: number, text: string): void {
		addText((this.#privates ??= new Map()), position, text);
	}

	/** Numbers a function without a name, from the start of this one on. */
	nextAnonymous(): number {
		return ++this.#anonymous;
	}

	/**
	 * Names the family of a function in this one. The names of its neighbors are all that has a
	 * say in that. A label can be any text, so what separates the names is escaped in it.
	 */
	nameOf(label: string): string {
		const { family, declaration } = this.input.interface;
		this.#path ??=
			family.length > LONGEST_PATH
				? `${declaration}/...${fingerprint(encoder.encode(family))}`
				: family;
		const first = `${this.#path}/${label.replace(/[\\/]/g, "\\$&")}`;
		const numbers = (this.#numbers ??= new Map<string, number>());
		let number = numbers.get(first);
		if (number === undefined) {
			numbers.set(first, 1);
			return first;
		}
		let found: string;
		do found = `${first}#${++number}`;
		while (numbers.has(found));
		numbers.set(found, 1);
		// A table of functions can have thousands with one name, and every number before is taken.
		numbers.set(first, number);
		return found;
	}

	finish(ir: FamilyIr): FamilyProduct {
		return {
			ir,
			initializers: this.classNames.initializers,
			names: {
				[PositionName.called]: this.#called ?? NO_TEXTS,
				[PositionName.iterated]: this.#iterated ?? NO_TEXTS,
				[PositionName.private]: this.#privates ?? NO_TEXTS,
			},
			made: this.made,
			rejections: this.#rejections,
			jsonTexts: this.jsonTexts,
			work: this.work,
		};
	}
}

/** Adds a text for a position, which can only have one. */
function addText(texts: Texts, position: number, text: string | undefined): void {
	if (!texts.has(position)) texts.set(position, text);
	else if (texts.get(position) !== text) texts.set(position, undefined);
}

/**
 * What becomes of the fields of a class, given its constructor: how many times the declaration
 * has their code, and whether each `super()` calls one function with it instead.
 */
function fieldCopies(
	{ interface: { member, copies }, written, fields }: FamilyInput,
	names: NameTable,
): { readonly count: number; readonly isShared: boolean } {
	const hasFunctions = fields.some(({ functions }) => functions.length > 0);
	if (member!.constructorKind !== "derived" || !hasFunctions)
		return { count: copies, isShared: false };
	let calls = 0;
	const pending = [written];
	for (const { body, functions } of pending) {
		const reader = new BodyReader(body, names);
		while (reader.next()) {
			const { op } = reader;
			if (op === HirOp.SuperCall || op === HirOp.EvalCall || op === HirOp.EvalSpreadCall)
				calls++;
		}
		for (const inner of functions)
			if ((inner.body[Header.flags]! & BodyFlag.arrow) !== 0) pending.push(inner);
	}
	const count = copies * Math.max(calls, 1);
	const isShared = calls > 1 && count > MAX_FIELD_COPIES;
	return { count: isShared ? copies : count, isShared };
}
