import { settleCapture, tieCapture } from "../capture-transport.ts";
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
import { NO_SOURCE, Op } from "../ir.ts";
import { emitRuntime } from "../ssa.ts";
import type { SsaBuilder } from "../ssa.ts";
import { emitString } from "../string-emission.ts";
import { HiddenBinding } from "./classes-hidden.ts";
import type {
	ClassField,
	ClassFunction,
	ClassNames,
	FieldCode,
	InstanceElements,
	PrivateName,
	PrivateScope,
} from "./classes-hidden.ts";
import type { Invocation } from "./classes-invocation.ts";
import { ArrayEmission, arrayEntries } from "./expressions-array.ts";
import { ClassFlag, Header, HirOp, MemberFlag, MemberKind } from "./hir.ts";
import type { BodyReader } from "./hir.ts";
import type { Locals } from "./locals.ts";

/** Stands for an operation or a local where there is none. */
const NONE = -1;

/** The function that a class is a part of. `Made` is a function that it starts to make. */
export interface ClassCode<Made> {
	readonly builder: SsaBuilder;
	readonly reader: BodyReader;
	readonly locals: Locals;
	/** The offset in the module that its positions count from. */
	readonly origin: number;
	readonly invocation: Invocation;
	readonly names: ClassNames;
	/** Starts with the function of the operation at `pc`, called `name` in a family of that `label`. */
	member(pc: number, label: string, name: string, member: ClassFunction): Made;
	/** The code of the operation at `pc`, which a constructor makes a part of itself. */
	field(pc: number): FieldCode;
	/** Whether the function at index `written` of those in the function has no name of its own. */
	isAnonymous(written: number): boolean;
	/** Gives the `var`s of the static block that starts at `start` in the function their first value. */
	enterBlock(start: number): void;
}

/**
 * What the lowering of a class or of the elements of an object waits for: a function that has to
 * be there, whose value comes back, or the code from an operation on, up to the end of its
 * region, whose value comes back too.
 */
export type ClassTask<Made> = Generator<Made | number, void, number>;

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
	readonly binding: HiddenBinding;
	readonly brand: HiddenBinding | undefined;
}

/**
 * A class that is being defined. Its elements are evaluated in another order than the source has
 * them in: all computed keys first, then the constructor and the methods, then the static
 * elements. The fields of its objects are left to the constructor.
 */
export class OpenClass<Made> {
	/** What a private name in the class stands for. What it extends doesn't have those yet. */
	readonly privates = new Map<string, PrivateName<HiddenBinding>>();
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
	readonly #code: ClassCode<Made>;
	readonly #start: number;
	readonly #index: number;
	readonly #inferred: InferredName;
	/** The local with its name for the code in it. */
	#local = NONE;
	/** The binding that holds the context of the hidden ones without a class name to share that of. */
	#context: { readonly holder: HiddenBinding; readonly size: number } | undefined;
	#places = 0;

	/** Starts at the `Class` that the reader is at. */
	constructor(code: ClassCode<Made>, inferred: InferredName, isInStrict: boolean) {
		const { reader, origin } = code;
		this.#code = code;
		this.start = reader.position;
		this.#start = origin + reader.position;
		this.#index = ++code.names.classes;
		this.#inferred = inferred;
		this.end = reader.pc + reader.operand;
		this.isInStrict = isInStrict;
	}

	/** Whether it has a name of its own, which is known once its elements are. */
	get hasName(): boolean {
		return this.#local !== NONE;
	}

	/** Defines the class from its `ClassBody` on, which the reader is at. */
	*define(): ClassTask<Made> {
		const code = this.#code;
		const { builder, reader, locals, origin, invocation, names } = code;
		const index = this.#index;
		const start = this.#start;
		const isShared =
			(reader.operand & (ClassFlag.privateInKey | ClassFlag.containsDirectEval)) !== 0;
		const elements = this.#elements();
		const { functions, instanceBrand, staticBrand } = this.#declarePrivate(
			elements,
			isShared,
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
				key.initialize(builder, emitClassKey(builder, value, origin + reader.position));
				element.key = key;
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
		const value = yield code.member(
			ownConstructor.at,
			`<class ${label || index}>`,
			label,
			{
				constructorKind: definition.constructorKind,
				ownClass: local === NONE ? undefined : locals.share(local),
				instance: {
					position: start,
					brand: instanceBrand,
					fields: elements.filter(isInstanceField).map((element) => this.#field(element)),
				},
			},
		);
		this.value = value;
		const prototype = linkClass(builder, definition, value, inferred.key);
		if (local !== NONE) locals.initialize(local, value);
		const home = this.#declare(`<class ${index} prototype>`);
		home.initialize(builder, prototype);
		const itself = this.#declare(`<class ${index} constructor>`);
		itself.initialize(builder, value);
		for (const { element, binding, brand } of functions) {
			const name = accessorName(element);
			const method = yield code.member(element.at, `<${name}>`, name, {
				home: element.isStatic ? itself : home,
				brand,
			});
			binding.initialize(builder, method);
		}
		if (staticBrand !== undefined)
			emitClassBrand(builder, value, staticBrand.read(builder, locals, start), start);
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
			const method = yield code.member(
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
			} else if (element.kind === MemberKind.field)
				yield* this.#defineStatic(this.#field(element), element.at);
		}
		invocation.enterStatic(before);
		yield this.end;
	}

	*#defineStatic(field: ClassField, at: number): ClassTask<Made> {
		const code = this.#code;
		recordClassInitializer(code.names.initializers, field.start, field.end, true);
		const key = readKey(code, field);
		const around = this.field;
		this.field = { name: field.name, key: field.name === undefined ? key : undefined };
		const value = yield at + 1;
		this.field = around;
		// The reader is at the end of the value.
		const { reader } = code;
		const anonymous = anonymousValue(reader, (written) => code.isAnonymous(written));
		defineField(code.builder, field, this.value, key, value, anonymous);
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
	#declarePrivate(elements: ReadonlyArray<Element>, isShared: boolean) {
		const functions: Array<PrivateFunction> = [];
		const parts = new Map<
			string,
			Partial<Record<"method" | "get" | "set", HiddenBinding>>
		>();
		let instanceBrand: HiddenBinding | undefined;
		let staticBrand: HiddenBinding | undefined;
		const index = this.#index;
		for (const element of elements) {
			const { name, kind, isStatic, isPrivate } = element;
			if (!isPrivate || name === undefined) continue;
			const label = `<private ${name.slice(1)}>`;
			if (kind === MemberKind.field) {
				element.key = this.#declareName(label, element.start);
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
			known[part] = binding;
			functions.push({
				element,
				binding,
				brand: privateMethodReceiver(part, brand, element.escapes),
			});
		}
		return { functions, instanceBrand, staticBrand };
	}

	#declareName(name: string, position: number): HiddenBinding {
		const { builder } = this.#code;
		const binding = this.#declare(name);
		binding.initialize(builder, emitPrivateName(builder, position));
		return binding;
	}

	/** A binding for the class alone, with the name of that in one context if it is in a cell. */
	#declare(name: string, isCell = false): HiddenBinding {
		const { builder, names, locals } = this.#code;
		const variable = {
			owner: builder,
			variable: builder.newVariable(),
			key: names.keyOf(name),
		};
		if (!isCell) return new HiddenBinding(name, variable);
		const local = this.#local;
		const shared = local === NONE ? undefined : locals.cell(local)?.context;
		if (shared !== undefined) {
			// The name of the class is the first in it.
			const place = ++this.#places;
			locals.resize(local, place + 1);
			return new HiddenBinding(name, shared, place);
		}
		const place = this.#places++;
		if (this.#context === undefined) {
			const size = builder.number(1, NO_SOURCE);
			this.#context = { holder: new HiddenBinding(name, variable, place), size };
			builder.write(
				variable.variable,
				emitRuntime(builder, "newContext", NO_SOURCE, [size]),
			);
			return this.#context.holder;
		}
		builder.setNumber(this.#context.size, this.#places);
		return new HiddenBinding(name, this.#context.holder.variable, place);
	}

	/**
	 * Lets the functions of the class use its name and private `functions` before those are there,
	 * as none of them runs until then. What this returns hands them out.
	 */
	#tie(functions: ReadonlyArray<PrivateFunction>): () => void {
		const { locals } = this.#code;
		const local = this.#local;
		const isTied = local !== NONE && locals.tie(local);
		const tied = functions.filter(({ binding }) => !binding.isCell);
		for (const { binding } of tied) tieCapture(binding.variable);
		return () => {
			if (isTied) locals.settle(local);
			for (const { binding } of tied) settleCapture(binding.variable);
		};
	}

	#field(element: Element): ClassField {
		const { start, end, name, key, isPrivate, isStatic, at } = element;
		const value = isStatic || at === NONE ? undefined : this.#code.field(at);
		return {
			start,
			end: value === undefined ? end : value.origin + value.written.body[Header.length]!,
			name,
			key,
			isPrivate,
			value,
		};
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

function readKey(
	{ builder, locals }: Pick<ClassCode<unknown>, "builder" | "locals">,
	{ name, key, start }: Pick<ClassField, "name" | "key" | "start">,
): number {
	return key === undefined
		? emitString(builder, name!, start)
		: key.read(builder, locals, start);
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
	{ name, isPrivate, start }: ClassField,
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
export interface InstanceCode<Made> {
	readonly builder: SsaBuilder;
	readonly locals: Locals;
	readonly names: ClassNames;
	/** Starts with the value of `field`, whose key is `key` in this function. */
	value(field: ClassField, key: number): Made;
	/** What the value that came back from there is. */
	readonly anonymous: AnonymousValue;
}

/** What `name`, with its `#`, stands for in `scope`, if a class of the program declares it. */
export function privateNameIn(
	scope: PrivateScope,
	name: string,
): PrivateName | undefined {
	for (let at: PrivateScope | undefined = scope; at !== undefined; at = at.privatesAround)
		for (let index = at.classes.length - 1; index >= 0; index--) {
			const found = at.classes[index]!.privates.get(name);
			if (found !== undefined) return found;
		}
	return undefined;
}

/** Gives the object `receiver` the brand and the fields that its class has for it. */
export function* initializeInstance<Made>(
	code: InstanceCode<Made>,
	{ position, brand, fields }: InstanceElements,
	receiver: number,
): ClassTask<Made> {
	const { builder, locals, names } = code;
	if (brand !== undefined)
		emitClassBrand(builder, receiver, brand.read(builder, locals, position), position);
	for (const field of fields) {
		recordClassInitializer(names.initializers, field.start, field.end, false);
		const key = readKey(code, field);
		const value =
			field.value === undefined
				? builder.emit(Op.Undefined, field.start)
				: yield code.value(field, key);
		const anonymous = field.value === undefined ? undefined : code.anonymous;
		defineField(builder, field, receiver, key, value, anonymous);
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
