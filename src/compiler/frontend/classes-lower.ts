import { directSource } from "../capture-transport.ts";
import type { CapturedBinding, CaptureTransport } from "../capture-transport.ts";
import {
	beginClass,
	emitClassBrand,
	emitClassField,
	emitClassKey,
	emitClassMethod,
	emitNamedField,
	emitPrivateName,
	linkClass,
	privateMethodReceiver,
	recordClassInitializer,
} from "../class-emission.ts";
import type { SuperArguments as SuperMode } from "../class-emission.ts";
import { constantPrivateName, NO_SOURCE, Op } from "../ir.ts";
import { emitRuntime } from "../ssa.ts";
import type { SsaBuilder } from "../ssa.ts";
import { emitString } from "../string-emission.ts";
import { initializeHidden, readHidden } from "./classes-hidden.ts";
import type { ClassNames, OwnHidden } from "./classes-hidden.ts";
import type { Invocation } from "./classes-invocation.ts";
import { ArrayEmission, arrayEntries } from "./expressions-array.ts";
import type {
	FamilyMember,
	FieldCode,
	HiddenBinding,
	InstanceElements,
	InstanceField,
	PrivateName,
} from "./family.ts";
import { ClassFlag, HirOp, MemberFlag, MemberKind } from "./hir.ts";
import type { BodyReader } from "./hir.ts";
import type { Locals } from "./locals.ts";

/** Stands for an operation or a local where there is none. */
const NONE = -1;

/** What the constructor of a class has of that besides being a member of it. */
export interface OwnClass {
	/** The local that has the class for the code in it, or -1. The constructor is that itself. */
	readonly local: number;
	/** Which functions have the values of its fields, by `FieldCode.index`. */
	readonly fields: ReadonlyArray<number>;
}

/** The function that a class is a part of. */
export interface ClassCode {
	readonly builder: SsaBuilder;
	readonly reader: BodyReader;
	readonly captures: CaptureTransport;
	readonly locals: Locals;
	/** The offset in the module that its positions count from. */
	readonly origin: number;
	/** The same for a `ParentOffset` of its functions. */
	readonly parentOrigin: number;
	readonly invocation: Invocation;
	readonly names: ClassNames;
	/** Unique to the function in the program, if it is one that runs once at most. */
	readonly owner: string | undefined;
	/**
	 * Makes a closure of the function of the operation at `pc`, called `name` in a family of that
	 * `label`.
	 */
	member(
		pc: number,
		label: string,
		name: string,
		member: FamilyMember,
		ownClass?: OwnClass,
	): number;
	/** The index of the function that the operation at `pc` makes. */
	writtenAt(pc: number): number;
	/** What the code of that function gets, which is a field of the class in the local `ownClass`. */
	field(pc: number, index: number, ownClass: number): FieldCode;
	/** Whether the function at index `written` of those in the function has no name of its own. */
	isAnonymous(written: number): boolean;
	/** Gives the `var`s of the static block that starts at `start` in the function their first value. */
	enterBlock(start: number): void;
}

/**
 * The definition of a class, which stops for the code from an operation on, up to the end of its
 * region, and goes on with the value of that.
 */
export type ClassTask = Generator<number, void, number>;

/** What a function or class without a name of its own is called. */
export interface InferredName {
	readonly name: string | undefined;
	/** The value of a computed key that is its name, which only running the code tells. */
	readonly key: number | undefined;
}

interface Element {
	/** A `MemberKind`, or `NONE` for a static block. */
	readonly kind: number;
	readonly isStatic: boolean;
	/** Whether a private method can be called on something else than an object that has it. */
	readonly escapes: boolean;
	readonly start: number;
	readonly end: number;
	/** The name in the source, that of a private one with its `#`. */
	readonly name: string | undefined;
	readonly isPrivate: boolean;
	/** The operation that starts a computed key. */
	readonly keyAt: number;
	/** The operation with its function, or that which starts its static code. */
	readonly at: number;
	key: HiddenBinding | undefined;
}

interface PrivateFunction {
	readonly element: Element;
	readonly binding: OwnHidden;
	readonly brand: HiddenBinding | undefined;
}

/**
 * A class that is being defined. Its elements are evaluated in another order than the source has
 * them in: all computed keys first, then the constructor and the methods, then the static
 * elements. The fields of its objects are left to the constructor.
 */
export class OpenClass {
	/** What a private name in the class stands for. What it extends doesn't have those yet. */
	readonly privates = new Map<string, PrivateName>();
	/** Where it starts in the function. */
	readonly start: number;
	/** The operation that ends the class. */
	readonly end: number;
	/** Whether the code around it is strict, as that of a class always is. */
	readonly isInStrict: boolean;
	/** What it extends, once that is evaluated. */
	parent: number | undefined;
	/** The static field whose value the current code is of. */
	field: InferredName | undefined;
	/** The class itself, once it is there. */
	value = NONE;
	readonly #code: ClassCode;
	readonly #start: number;
	readonly #index: number;
	readonly #isInLoop: boolean;
	readonly #inferred: InferredName;
	/** The local with its name for the code in it. */
	#local = NONE;
	/** The binding that holds the context of the hidden ones without a class name to share that of. */
	#context: { readonly binding: CapturedBinding; readonly size: number } | undefined;
	#places = 0;

	/** Starts at the `Class` that the reader is at. */
	constructor(code: ClassCode, inferred: InferredName, isInStrict: boolean) {
		const { reader, origin } = code;
		this.#code = code;
		this.start = reader.position;
		this.#start = origin + reader.position;
		this.#index = ++code.names.classes;
		this.#isInLoop = code.owner !== undefined && code.names.isInLoop(reader);
		this.#inferred = inferred;
		this.end = reader.pc + reader.operand;
		this.isInStrict = isInStrict;
	}

	/** Whether it has a name of its own, which is known once its elements are. */
	get hasName(): boolean {
		return this.#local !== NONE;
	}

	/** Defines the class from its `ClassBody` on, which the reader is at. */
	*define(): ClassTask {
		const code = this.#code;
		const { builder, reader, captures, locals, origin, invocation, names } = code;
		const index = this.#index;
		const start = this.#start;
		const hasEval = (reader.operand & ClassFlag.containsDirectEval) !== 0;
		const isShared = hasEval || (reader.operand & ClassFlag.privateInKey) !== 0;
		const elements = this.#elements();
		const { functions, instanceBrand, staticBrand } = this.#declarePrivate(
			elements,
			isShared,
			hasEval,
		);
		const definition = beginClass(builder, this.parent, start);
		let ownConstructor!: Element;
		let count = 0;
		for (const element of elements) {
			const { kind, keyAt, isPrivate } = element;
			if (kind === MemberKind.constructor) {
				ownConstructor = element;
				continue;
			}
			if (isPrivate && kind !== MemberKind.field) continue;
			if (keyAt !== NONE) {
				const key = this.#declare(`<class ${index} key ${count}>`);
				const value = yield keyAt + 1;
				const converted = emitClassKey(builder, value, origin + reader.position);
				initializeHidden(builder, captures, key, converted);
				element.key = key.hidden;
			}
			count++;
		}

		const settle = this.#tie(functions);
		const local = this.#local;
		// Its own name counts, or else the one that it gets from what it is assigned to.
		const inferred =
			local === NONE
				? this.#inferred
				: { name: reader.bindingName(local), key: undefined };
		const label = inferred.name ?? "";
		const functionsOfFields: Array<number> = [];
		const fields = elements
			.filter(isInstanceField)
			.map((element) => this.#instanceField(element, functionsOfFields));
		const value = code.member(
			ownConstructor.at,
			`<class ${label || index}>`,
			label,
			{
				constructorKind: definition.constructorKind,
				instance: {
					position: start - code.parentOrigin,
					brand: instanceBrand,
					fields,
				},
			},
			{ local, fields: functionsOfFields },
		);
		this.value = value;
		const prototype = linkClass(builder, definition, value, inferred.key);
		if (local !== NONE) locals.initialize(local, value);
		const declareHome = (part: string, object: number) => {
			const home = this.#declare(`<class ${index} ${part}>`);
			initializeHidden(builder, captures, home, object);
			return home.hidden;
		};
		const home = declareHome("prototype", prototype);
		const itself = declareHome("constructor", value);
		for (const { element, binding, brand } of functions) {
			const name = accessorName(element);
			const method = code.member(element.at, `<${name}>`, name, {
				home: element.isStatic ? itself : home,
				brand,
			});
			initializeHidden(builder, captures, binding, method);
		}
		if (staticBrand !== undefined)
			emitClassBrand(
				builder,
				value,
				readHidden(builder, captures, staticBrand, start),
				start,
			);
		settle();

		for (const element of elements) {
			const { kind, isPrivate, isStatic } = element;
			if (
				isPrivate ||
				kind === NONE ||
				kind === MemberKind.constructor ||
				kind === MemberKind.field
			)
				continue;
			const name = accessorName(element);
			const method = code.member(
				element.at,
				`<${element.name === undefined ? element.key!.name : name}>`,
				name,
				{ home: isStatic ? itself : home },
			);
			emitClassMethod(
				builder,
				isStatic ? value : prototype,
				readKey(code, element),
				method,
				kind === MemberKind.getter
					? "get"
					: kind === MemberKind.setter
						? "set"
						: "method",
				element.start,
			);
		}
		const before = invocation.enterStatic({ value, binding: itself });
		for (const element of elements) {
			if (!element.isStatic) continue;
			if (element.kind === NONE) {
				recordClassInitializer(names.initializers, element.start, element.end, true);
				code.enterBlock(element.start - origin);
				yield element.at + 1;
			} else if (element.kind === MemberKind.field) yield* this.#defineStatic(element);
		}
		invocation.enterStatic(before);
		yield this.end;
	}

	*#defineStatic(element: Element): ClassTask {
		const code = this.#code;
		const { name, start, end, at } = element;
		recordClassInitializer(code.names.initializers, start, end, true);
		const key = readKey(code, element);
		const around = this.field;
		this.field = { name, key: name === undefined ? key : undefined };
		const value = yield at + 1;
		this.field = around;
		// The reader is at the end of the value.
		const { reader } = code;
		const anonymous = anonymousValue(reader, (written) => code.isAnonymous(written));
		defineField(code.builder, element, this.value, key, value, anonymous);
	}

	/** The elements from after the `ClassBody` on, in the order of the source. */
	#elements(): ReadonlyArray<Element> {
		const { reader, origin } = this.#code;
		const { pc: body } = reader;
		const elements: Array<Element> = [];
		let name: string | undefined;
		let isPrivate = false;
		let keyAt = NONE;
		let functionAt = NONE;
		const add = (kind: number, flags: number, start: number, end: number, at: number) => {
			const isStatic = (flags & MemberFlag.static) !== 0;
			const escapes = (flags & MemberFlag.escapes) !== 0;
			elements.push({
				kind,
				isStatic,
				escapes,
				start: origin + start,
				end: origin + end,
				name,
				isPrivate,
				keyAt,
				at,
				key: undefined,
			});
			name = undefined;
			isPrivate = false;
			keyAt = NONE;
		};
		while (reader.next() && reader.pc < this.end) {
			const { op, operand, position, pc } = reader;
			switch (op) {
				case HirOp.MemberName:
				case HirOp.PrivateMember:
					name = reader.name(operand);
					isPrivate = op === HirOp.PrivateMember;
					break;
				case HirOp.MemberKey:
					keyAt = pc;
					reader.seek(pc + operand);
					break;
				case HirOp.Function:
					functionAt = pc;
					break;
				case HirOp.Member:
					add(operand & MEMBER_KIND, operand, position, position, functionAt);
					break;
				case HirOp.Field:
					add(MemberKind.field, 0, position, position + operand, NONE);
					break;
				case HirOp.Static: {
					reader.seek(pc + operand);
					const isBlock = reader.op === HirOp.EndStaticBlock;
					add(
						isBlock ? NONE : MemberKind.field,
						MemberFlag.static,
						position,
						reader.position,
						pc,
					);
					break;
				}
				case HirOp.ClassName:
					this.#local = operand;
			}
		}
		reader.seek(body);
		return elements;
	}

	/** Makes the private names, and a brand for each kind of object that has private methods. */
	#declarePrivate(elements: ReadonlyArray<Element>, isShared: boolean, hasEval: boolean) {
		const functions: Array<PrivateFunction> = [];
		const parts = new Map<
			string,
			Partial<Record<"method" | "get" | "set", HiddenBinding>>
		>();
		let instanceBrand: HiddenBinding | undefined;
		let staticBrand: HiddenBinding | undefined;
		const index = this.#index;
		// Each evaluation of a class has private names of its own, and a direct `eval` finds them
		// where the class has them.
		const { owner } = this.#code;
		const isConstant = owner !== undefined && !hasEval && !this.#isInLoop;
		for (const element of elements) {
			const { name, kind, isStatic, isPrivate } = element;
			if (!isPrivate || name === undefined) continue;
			const label = `<private ${name.slice(1)}>`;
			if (kind === MemberKind.field) {
				element.key =
					isConstant && !isStatic
						? { name: label, constant: constantPrivateName(name, `${owner}.${index}`) }
						: this.#declareName(label, element.start);
				this.privates.set(name, { key: element.key });
				continue;
			}
			const brand = isStatic
				? (staticBrand ??= this.#declareName(
						`<class ${index} static brand>`,
						this.#start,
					))
				: (instanceBrand ??= this.#declareName(
						`<class ${index} instance brand>`,
						this.#start,
					));
			let known = parts.get(name);
			if (known === undefined) {
				this.#code.names.keyOf(label);
				parts.set(name, (known = {}));
				this.privates.set(name, { key: brand, functions: known });
			}
			const part =
				kind === MemberKind.getter
					? "get"
					: kind === MemberKind.setter
						? "set"
						: "method";
			const binding = this.#declare(
				`<class ${index} ${accessorName(element)}>`,
				isShared,
			);
			known[part] = binding.hidden;
			functions.push({
				element,
				binding,
				brand: privateMethodReceiver(part, brand, element.escapes),
			});
		}
		return { functions, instanceBrand, staticBrand };
	}

	#declareName(name: string, position: number): HiddenBinding {
		const { builder, captures } = this.#code;
		const binding = this.#declare(name);
		initializeHidden(builder, captures, binding, emitPrivateName(builder, position));
		return binding.hidden;
	}

	/** A binding for the class alone, with the name of that in one context if it is in a cell. */
	#declare(name: string, isCell = false): OwnHidden {
		const { builder, names, captures, locals } = this.#code;
		const key = names.keyOf(name);
		if (!isCell) {
			const own = captures.declare(key);
			return { hidden: { name, binding: own.reference }, own };
		}
		const local = this.#local;
		const shared = local === NONE ? undefined : locals.cell(local)?.context;
		if (shared !== undefined) {
			// The name of the class is the first in it.
			const place = ++this.#places;
			locals.resize(local, place + 1);
			return { hidden: { name, binding: shared, place }, own: undefined };
		}
		const place = this.#places++;
		if (this.#context === undefined) {
			const size = builder.number(1, NO_SOURCE);
			const context = emitRuntime(builder, "newContext", NO_SOURCE, [size]);
			const { reference } = captures.declare(key, directSource(context));
			this.#context = { binding: reference, size };
		} else builder.setNumber(this.#context.size, this.#places);
		return { hidden: { name, binding: this.#context.binding, place }, own: undefined };
	}

	/**
	 * Lets the functions of the class use its name and private `functions` before those are there,
	 * as none of them runs until then. What this returns hands them out.
	 */
	#tie(functions: ReadonlyArray<PrivateFunction>): () => void {
		const { captures, locals } = this.#code;
		const local = this.#local;
		const isTied = local !== NONE && locals.tie(local);
		const tied = functions.flatMap(({ binding: { own } }) => own ?? []);
		for (const own of tied) captures.tie(own);
		return () => {
			if (isTied) locals.settle(local);
			for (const own of tied) captures.settle(own);
		};
	}

	/** Adds the function with the value of a field, if it has one, to `functions`. */
	#instanceField(element: Element, functions: Array<number>): InstanceField {
		const { start, end, name, key, isPrivate, at } = element;
		const code = this.#code;
		const field = { start: start - code.parentOrigin, name, key, isPrivate };
		if (at === NONE) return { ...field, end: end - code.parentOrigin };
		const index = functions.push(code.writtenAt(at)) - 1;
		return { ...field, value: code.field(at, index, this.#local) };
	}
}

const MEMBER_KIND = 7;

function isInstanceField({ kind, isStatic }: Element): boolean {
	return kind === MemberKind.field && !isStatic;
}

/** What a method or accessor is called. Only running the class tells that for a computed key. */
function accessorName({ name, kind }: Element): string {
	if (name === undefined) return "";
	return kind === MemberKind.getter
		? `get ${name}`
		: kind === MemberKind.setter
			? `set ${name}`
			: name;
}

/** What a field is given with. Its `start` is the offset in the module. */
type GivenField = Pick<InstanceField, "name" | "key" | "start" | "isPrivate">;

function readKey(
	{ builder, captures }: Pick<ClassCode, "builder" | "captures">,
	{ name, key, start }: Omit<GivenField, "isPrivate">,
): number {
	return key === undefined
		? emitString(builder, name!, start)
		: readHidden(builder, captures, key, start);
}

/** What the value of a field is if it takes its name from the key: `anonymousValue` tells. */
export type AnonymousValue = "function" | "class" | undefined;

/** Whether the value that ends right before the current operation is a function without a name. */
export function anonymousValue(
	reader: BodyReader,
	isAnonymous: (written: number) => boolean,
): AnonymousValue {
	const { pc } = reader;
	reader.seek(pc - 1);
	const { op, operand } = reader;
	let found: AnonymousValue;
	if (op === HirOp.Function) found = isAnonymous(operand) ? "function" : undefined;
	else if (op === HirOp.EndClass) {
		reader.seek(pc - 2);
		if (reader.op !== HirOp.ClassName) found = "class";
	}
	reader.seek(pc);
	return found;
}

function defineField(
	builder: SsaBuilder,
	{ name, isPrivate, start }: GivenField,
	receiver: number,
	key: number,
	value: number,
	anonymous: AnonymousValue,
): void {
	if (name === undefined && anonymous !== undefined)
		emitNamedField(builder, receiver, key, value, anonymous === "class", start);
	else emitClassField(builder, receiver, key, value, isPrivate, start);
}

/** The function that gives a new object what its class says that it has. */
export interface InstanceCode {
	readonly builder: SsaBuilder;
	readonly captures: CaptureTransport;
	readonly names: ClassNames;
	/** The offset in the module that the positions of the elements count from. */
	readonly parentOrigin: number;
	/** The offset in the module where the source of a value ends. */
	endOf(value: FieldCode): number;
	/** Runs the value of a field that is called `inferred` if it is a function without a name. */
	run(
		value: FieldCode,
		inferred: InferredName,
	): { readonly value: number; readonly anonymous: AnonymousValue };
}

/** Gives the object `receiver` the brand and the fields that its class has for it. */
export function initializeInstance(
	code: InstanceCode,
	{ position, brand, fields }: InstanceElements,
	receiver: number,
): void {
	const { builder, captures, names, parentOrigin } = code;
	const at = parentOrigin + position;
	if (brand !== undefined)
		emitClassBrand(builder, receiver, readHidden(builder, captures, brand, at), at);
	for (const field of fields) {
		const start = parentOrigin + field.start;
		const end =
			field.value === undefined ? parentOrigin + field.end! : code.endOf(field.value);
		recordClassInitializer(names.initializers, start, end, false);
		const { name } = field;
		const given = { name, key: field.key, start, isPrivate: field.isPrivate };
		const key = readKey(code, given);
		if (field.value === undefined) {
			const value = builder.emit(Op.Undefined, start);
			defineField(builder, given, receiver, key, value, undefined);
			continue;
		}
		const isComputed = name === undefined && field.key !== undefined;
		const { value, anonymous } = code.run(field.value, {
			name,
			key: isComputed ? key : undefined,
		});
		defineField(builder, given, receiver, key, value, anonymous);
	}
}

/**
 * The arguments of a `super()`. V8 has the position of the call for what goes wrong as it goes
 * through a last one that is a spread.
 */
export class SuperArguments {
	readonly mode: SuperMode;
	/** What the call takes: each argument, all in one array, or the last one and those before it. */
	values: Array<number> = [];
	readonly #position: number;
	readonly #entries: ReadonlyArray<number>;
	readonly #end: number;
	readonly #array: ArrayEmission | undefined;
	#next = 0;
	#spreads = false;

	/**
	 * Starts at the `Array` with the arguments of the call at `position`. To `flatten` has it take
	 * the elements of an array that is spread, which needs the array iterator of the engine.
	 * What `isPacked` always gets one array.
	 */
	constructor(
		builder: SsaBuilder,
		reader: BodyReader,
		position: number,
		flatten: boolean,
		isPacked = false,
	) {
		this.#position = position;
		this.#end = reader.pc + reader.operand;
		const entries = (this.#entries = arrayEntries(reader, flatten));

		const { pc } = reader;
		const spread = entries.findIndex((entry) => {
			reader.seek(entry);
			return reader.op === HirOp.ArraySpread;
		});
		reader.seek(pc);
		this.mode = isPacked
			? "spread"
			: spread < 0
				? "fixed"
				: spread === entries.length - 1
					? "iterable"
					: "spread";
		if (this.mode === "spread") this.#array = new ArrayEmission(builder, position, true);
	}

	beginItem(spread: boolean): void {
		this.#spreads = spread;
		if (spread) this.#array?.beforeSpread();
	}

	get spreadsItem(): boolean {
		return this.#spreads;
	}

	value(value: number): void {
		if (this.#array === undefined) this.values.push(value);
		else this.#array.value(value);
	}

	spreadItem(value: number, position: number, name: string): void {
		if (this.#array === undefined) this.values.unshift(value);
		else this.#array.spread(value, position, name, 0);
	}

	/** Where the iteration of the current argument is, which is at `position` itself. */
	iteratedAt(position: number): number {
		return this.#array === undefined ? this.#position : position;
	}

	advance(reader: BodyReader): void {
		reader.seek((this.#entries[this.#next++] ?? this.#end) - 1);
	}

	finish(): void {
		if (this.#array !== undefined) this.values = [this.#array.finish()];
	}
}
