import type { CaptureBinding } from "../capture-transport.ts";
import type { PrivateFunctions } from "../class-emission.ts";
import { NO_SOURCE, Op } from "../ir.ts";
import type { LoweredFamily } from "../lowered-declaration.ts";
import { emitRuntime } from "../ssa.ts";
import type { SsaBuilder } from "../ssa.ts";
import type { EvalCell, EvalLayout } from "./dynamic-scope.ts";
import type { FunctionHir } from "./hir.ts";
import type { Locals, OuterLocal } from "./locals.ts";
import type { OuterAnswer } from "./outer-uses.ts";

/** A constant that only code of the compiler can name. */
export interface HiddenValue {
	/** Reads it in the function of `locals`, which can be one in that which has it. */
	read(builder: SsaBuilder, locals: Locals, position: number): number;
}

/**
 * A constant that a class or an object has for the functions in it and that the source has no
 * name for, such as a computed key or the object that `super` starts from.
 */
export class HiddenBinding implements HiddenValue {
	readonly name: string;
	/** Its variable, or the one that holds the context with it. */
	readonly variable: CaptureBinding;
	/** Which one it is in that context. */
	readonly #place: number | undefined;

	constructor(name: string, variable: CaptureBinding, place?: number) {
		this.name = name;
		this.variable = variable;
		this.#place = place;
	}

	/** Whether code can use it before it has a value, which that code then finds out. */
	get isCell(): boolean {
		return this.#place !== undefined;
	}

	/** Where one that is in a cell is. */
	get cell(): EvalCell {
		if (this.#place === undefined) throw new Error(`${this.name} has no cell`);
		return { context: this.variable, slot: this.#place };
	}

	initialize(builder: SsaBuilder, value: number): void {
		const { variable } = this.variable;
		if (this.#place === undefined) builder.write(variable, value);
		else
			emitRuntime(builder, "initializeContext", NO_SOURCE, [
				builder.read(variable, NO_SOURCE),
				builder.number(this.#place, NO_SOURCE),
				value,
			]);
	}

	read(builder: SsaBuilder, locals: Locals, position: number): number {
		if (this.#place === undefined) return locals.take(this.variable, position);
		const name = builder.emit(Op.String, position, builder.propertyName(this.name));
		return emitRuntime(builder, "readContext", position, [
			locals.take(this.variable, position),
			builder.number(this.#place, position),
			name,
		]);
	}
}

/** What a function has of its own for all classes in it, and what those say of it. */
export class ClassNames {
	/** How many classes it has started with. */
	classes = 0;
	readonly initializers: Array<LoweredFamily["initializers"][number]> = [];
	readonly #declared = new Map<string, number>();

	/** The key of the next binding called `name`, which has a number from the second one on. */
	keyOf(name: string): string {
		const number = (this.#declared.get(name) ?? 0) + 1;
		this.#declared.set(name, number);
		return number === 1 ? name : `${name}#${number}`;
	}
}

/** What a private name of a class stands for. */
export interface PrivateName<Value extends HiddenValue = HiddenValue> {
	/** The name of a field, or the brand of the objects that have the functions. */
	readonly key: Value;
	readonly functions?: PrivateFunctions<Value>;
}

/** The private names of a class for the code that is in it. */
export interface PrivateNamesOf {
	/** Where the class starts in its function. */
	readonly start: number;
	/** Whether the class has a name, which has a scope that starts there too. */
	readonly hasName: boolean;
	readonly privates: ReadonlyMap<string, PrivateName<HiddenBinding>>;
}

/** What a function is to the class or object that has it. */
export interface ClassFunction {
	readonly constructorKind?: "base" | "derived";
	/** The object that `super` starts from. A constructor finds it by itself. */
	readonly home?: HiddenBinding;
	/** The brand that all objects have that the function is called on. */
	readonly brand?: HiddenBinding | undefined;
	/** What a constructor gives its object besides what its own code does. */
	readonly instance?: InstanceElements;
	/** The name of its class for the code in that, which a constructor can also find by itself. */
	readonly ownClass?: OuterLocal | undefined;
}

export interface InstanceElements {
	/** Where the class starts. */
	readonly position: number;
	/** What says that the object has the private methods. */
	readonly brand: HiddenBinding | undefined;
	readonly fields: ReadonlyArray<ClassField>;
}

/** A field of a class. Its positions are those in the module. */
export interface ClassField {
	readonly start: number;
	readonly end: number;
	/** What an anonymous function in it is called, which for a computed key only running it tells. */
	readonly name: string | undefined;
	/** The value of a computed key, or a private name. */
	readonly key: HiddenBinding | undefined;
	readonly isPrivate: boolean;
	/** The code of its value, for one that each object has. */
	readonly value: FieldCode | undefined;
}

/** The code of a value that each new object gets, which a constructor runs as a part of itself. */
export interface FieldCode {
	readonly written: FunctionHir;
	readonly origin: number;
	readonly answers: ReadonlyArray<OuterAnswer>;
	/** The code that has the class, and not that of the constructor. */
	readonly scope: PrivateScope;
	/** The operation there that has the value. */
	readonly pc: number;
}

/** Where the private names of the classes around some code are. */
export interface PrivateScope {
	/** The classes that are open in it, from the outside in. */
	readonly classes: ReadonlyArray<PrivateNamesOf>;
	readonly privatesAround: PrivateScope | undefined;
	/** The operation there that has this code, if that or code in it has a direct `eval`. */
	readonly madeAt: number | undefined;
	/** Adds to `layout` what an `eval` at its operation `at` can name of it. */
	show(layout: EvalLayout, at: number, isCurrent: boolean): void;
}
