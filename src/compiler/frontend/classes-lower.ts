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
import { HiddenBinding } from "./classes-hidden.ts";
import type {
	ClassField,
	ClassFunction,
	ClassNames,
	FieldCode,
	InstanceElements,
	PrivateName,
} from "./classes-hidden.ts";
import type { Invocation } from "./classes-invocation.ts";
import { emitString } from "./emit.ts";
import { ArrayEmission, arrayEntries } from "./expressions-array.ts";
import { ClassFlag, Header, HirOp, MemberFlag, MemberKind } from "./hir.ts";
import type { BodyReader, FunctionHir } from "./hir.ts";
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
	/** Gives the `var`s of the static block that starts at `start` in the function their first value. */
	enterBlock(start: number): void;
}

/**
 * What the lowering of a class or of the elements of an object waits for: a function that has to
 * be there, whose value comes back, or the code from an operation on, up to the end of its
 * region, whose value comes back too.
 */
export type ClassTask<Made> = Generator<Made | number, void, number>;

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
	readonly privates = new Map<string, PrivateName>();
	/** The operation that ends the class. */
	readonly end: number;
	/** Whether the code around it is strict, as that of a class always is. */
	readonly isInStrict: boolean;
	/** What it extends, once that is evaluated. */
	parent: number | undefined;
	/** The static field whose value the current code is of. */
	field: { readonly name: string | undefined; readonly key: number | undefined } | undefined;
	/** The class itself, once it is there. */
	value = NONE;
	readonly #code: ClassCode<Made>;
	readonly #start: number;
	readonly #index: number;
	readonly #inferred: { readonly name: string | undefined; readonly key: number | undefined };
	/** The local with its name for the code in it. */
	#local = NONE;
	/** The binding that holds the context of the hidden ones without a class name to share that of. */
	#context: { readonly holder: HiddenBinding; readonly size: number } | undefined;
	#places = 0;

	/** Starts at the `Class` that the reader is at. `inferred` has a name or the key that is one. */
	constructor(
		code: ClassCode<Made>,
		inferred: { readonly name: string | undefined; readonly key: number | undefined },
		isInStrict: boolean,
	) {
		const { reader, origin } = code;
		this.#code = code;
		this.#start = origin + reader.position;
		this.#index = ++code.names.classes;
		this.#inferred = inferred;
		this.end = reader.pc + reader.operand;
		this.isInStrict = isInStrict;
	}

	/** Defines the class from its `ClassBody` on, which the reader is at. */
	*define(): ClassTask<Made> {
		const code = this.#code;
		const { builder, reader, locals, origin, invocation, names } = code;
		const index = this.#index;
		const start = this.#start;
		const isShared = (reader.operand & ClassFlag.privateInKey) !== 0;
		const elements = this.#elements();
		const { functions, instanceBrand, staticBrand } = this.#declarePrivate(elements, isShared);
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
		const label =
			(local === NONE ? this.#inferred.name : reader.bindingName(local)) ?? "";
		const value = yield code.member(ownConstructor.at, `<class ${label || index}>`, label, {
			constructorKind: definition.constructorKind,
			instance: {
				position: start,
				brand: instanceBrand,
				fields: elements.filter(isInstanceField).map((element) => this.#field(element)),
			},
		});
		this.value = value;
		const prototype = linkClass(builder, definition, value, this.#inferred.key);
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
			if (isPrivate || kind === NONE || kind === MemberKind.constructor || kind === MemberKind.field)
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
				kind === MemberKind.getter ? "get" : kind === MemberKind.setter ? "set" : "method",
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
		this.field = { name: field.name, key };
		const value = yield at + 1;
		this.field = around;
		// The reader is at the end of the value.
		const { reader } = code;
		defineField(code.builder, field, this.value, key, value, anonymousValue(reader, code));
	}
}
