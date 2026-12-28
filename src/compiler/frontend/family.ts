import type { CapturedBinding } from "../capture-transport.ts";
import type { PrivateFunctions } from "../class-emission.ts";
import type { EvalScopeBinding, EvalScopeLayout } from "../eval-scope.ts";
import type { FamilyIr } from "../ir.ts";
import type { LoweredFamily } from "../lowered-declaration.ts";
import type { ModuleBinding } from "../module-names.ts";
import type { CapturedLiteral } from "../ssa.ts";
import { BodyFlag } from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import type { ModuleBodyPlacement, ModulePlacement } from "./module-emission.ts";
import type { NameTable } from "./names.ts";
import type { OuterAnswer } from "./outer-uses.ts";
import { beginBody, newWriter, sealBody } from "./writer.ts";

/**
 * A family is the SSA of one function, and the unit of lowering. The function that makes another
 * one is lowered first and says in a `FamilyInterface` what it decided about that. Together with
 * the HIR of the function and where that is, this is all that lowering takes: nothing in here
 * leads to a builder or to another family, so any family whose maker is done can be lowered by
 * itself, in any order and in any process.
 *
 * Everything in here is plain data that `structuredClone` copies. The literals keep numbers that
 * JSON has no text for, such as -0. Bodies have name numbers of one `NameTable`, which lowering
 * takes as an argument of its own; `detach` and `attach` carry a body to another table.
 */

/**
 * Counts from the start of the function that makes the family, and is negative for what comes
 * ahead of that. Moving that function as a whole then changes no interface.
 */
export type ParentOffset = number;

/** A binding in one of the contexts that a closure can hold. */
export interface CapturedCell {
	readonly context: CapturedBinding;
	/** Which one it is in the context. */
	readonly place: number;
}

/** What a function finds where a local of a function around it was when that made it. */
export type OuterPlace =
	/** The local has this value for as long as the function can run. */
	| { readonly kind: "literal"; readonly literal: CapturedLiteral }
	/** A copy, which the function holds. Nothing checks whether it was initialized. */
	| { readonly kind: "value"; readonly binding: CapturedBinding }
	/** A cell that others can write. Each read checks whether it was initialized. */
	| ({ readonly kind: "cell" } & CapturedCell)
	/** The declaration is still to come whenever the function runs, so any use throws. */
	| { readonly kind: "unset" }
	/** The class that the function is the constructor of, which is the function itself. */
	| { readonly kind: "callee" }
	/** The function has the name and never uses what that stands for. */
	| { readonly kind: "unread" };

/** A name that is a local of a function around the one that uses it. */
export interface OuterLocal {
	readonly kind: "local";
	readonly name: string;
	/** The `LocalKind` of the declaration, which says what an assignment does. */
	readonly local: number;
	readonly at: OuterPlace;
}

/** A constant of a class or an object literal that only code of the compiler can name. */
export interface HiddenBinding {
	/** What an error calls it. */
	readonly name: string;
	/** Its value, or the context that has it at `place`. */
	readonly binding: CapturedBinding;
	/** Set if code can use it before it has a value, which that code then finds out. */
	readonly place?: number;
}

/** What a private name of a class stands for. */
export interface PrivateName<Value = HiddenBinding> {
	/** The name of a field, or the brand of the objects that have the functions. */
	readonly key: Value;
	readonly functions?: PrivateFunctions<Value>;
}

/** Private names, each with its `#`. */
export type PrivateNames = ReadonlyArray<readonly [string, PrivateName]>;

/** What a direct `eval` can name of one scope. */
export interface EvalEnvironment {
	readonly bindings: ReadonlyArray<{
		readonly name: string;
		readonly kind: EvalScopeBinding["kind"];
		readonly cell: CapturedCell;
	}>;
	/** The object of a `with`. */
	readonly object?: CapturedBinding;
	/** The object with the variables that sloppy `eval` has added. */
	readonly variables?: CapturedBinding;
	readonly simpleCatch?: boolean;
	readonly privates?: PrivateNames;
	/** Whether sloppy `eval` in the function itself adds its variables here. */
	readonly isOwn?: boolean;
}

/** The scopes of one function around some code, the innermost first. */
export interface EvalFrame {
	readonly hasWith: boolean;
	readonly environments: ReadonlyArray<EvalEnvironment>;
}

/** What code gets from the functions around it, whichever family it is a part of. */
export interface CodeSurroundings {
	/** By outer slot. */
	readonly answers: ReadonlyArray<OuterAnswer>;
	/** The private names of classes around it that it uses, itself or in a function in it. */
	readonly privates: PrivateNames;
	/** The functions around it, the innermost first, if it or a function in it has a direct `eval`. */
	readonly eval?: ReadonlyArray<EvalFrame>;
}

/** The value of a field, which is a part of the constructor that gives it to an object. */
export interface FieldCode extends CodeSurroundings {
	/** Its index in `FamilyInput.fields`. */
	readonly index: number;
	readonly start: ParentOffset;
}

export interface InstanceField {
	readonly start: ParentOffset;
	/** Where one without a value ends. For another one the body of the value tells. */
	readonly end?: ParentOffset;
	/** What an anonymous function in it is called, which for a computed key only running it tells. */
	readonly name?: string;
	/** The value of a computed key, or a private name. */
	readonly key?: HiddenBinding;
	readonly isPrivate: boolean;
	readonly value?: FieldCode;
}

/** What a class gives its objects besides what the code of its constructor does. */
export interface InstanceElements {
	/** Where the class starts. */
	readonly position: ParentOffset;
	/** What says that an object has the private methods. */
	readonly brand?: HiddenBinding;
	readonly fields: ReadonlyArray<InstanceField>;
}

/** What a function is to the class or the object literal that has it. */
export interface FamilyMember {
	readonly constructorKind?: "base" | "derived";
	/** The object that `super` starts from. A constructor finds that by itself. */
	readonly home?: HiddenBinding;
	/** The brand that all objects have that the function is called on. It is only compared. */
	readonly brand?: HiddenBinding;
	/** Set for each constructor. */
	readonly instance?: InstanceElements;
}

/** What a `super()` does with the object that it gets, for code that isn't the constructor's own. */
export interface Constructed {
	/** How many times the declaration has the code of the fields. */
	readonly copies: number;
	/** The function that gives an object its fields, for a class with too many copies of those. */
	readonly shared?: CapturedBinding;
	readonly instance?: InstanceElements;
}

/**
 * What an arrow function has of the call that runs the function around it. Each field is only there
 * if the arrow function uses it, itself or in one in it.
 */
export interface InheritedInvocation {
	/** Its `this`. That of a derived constructor has no value until `super()` returned. */
	readonly receiver?:
		| { readonly kind: "value"; readonly binding: CapturedBinding }
		| {
				readonly kind: "derived";
				readonly binding: CapturedBinding;
				/** Which one it is in the context that `binding` then is. */
				readonly place?: number;
		  };
	readonly newTarget?: CapturedBinding;
	readonly callee?: CapturedBinding;
	/** What `super` starts from: this, or the `prototype` of the callee. */
	readonly home?: HiddenBinding | "prototype";
	/** The brand that the `this` is known to have. It is only compared. */
	readonly brand?: HiddenBinding;
	/** What a `super()` is a call for. */
	readonly constructed?: Constructed;
	/** Whether it runs as the value of a field or as a static element, for a direct `eval`. */
	readonly isInitializer?: boolean;
}

/** A function without code in the source, which does a part of what a constructor does. */
export type FamilyPart =
	/** What the code of an `eval` calls for its `super()`. */
	| "super"
	/** Gives the object that a `super()` returned its fields. */
	| "fields";

/**
 * All that the function that makes a family decides about it, without the HIR of the family or
 * where that is. It stays the same when an edit only moves code, or changes something else in the
 * maker, and then what was lowered with it stays good.
 */
export interface FamilyInterface extends CodeSurroundings {
	/** The name of the family, which no other one in the declaration has. */
	readonly family: string;
	/** The family that the declaration starts with. */
	readonly declaration: string;
	/** The family that makes it. The first one of a declaration has none. */
	readonly owner?: string;
	/** What its closures hold, in the order of their vector. See `capturesOf`. */
	readonly captures: ReadonlyArray<CapturedBinding>;
	/** What stacks call it if it has no name itself. */
	readonly name: string;
	/** Whether it has the form of a method, which is no constructor. */
	readonly isMethod: boolean;
	/** The `const` around it that always is this function, with the outer slot of that if it uses it. */
	readonly self?: { readonly name: string; readonly slot?: number };
	readonly member?: FamilyMember;
	/** Set for an arrow function, unless the `this` around it is that of the program. */
	readonly invocation?: InheritedInvocation;
	/** What the code of a direct `eval` got from its caller, if the family uses any of that. */
	readonly callerEnvironment?: CapturedBinding;
	/** How many times the declaration has the same code as this. */
	readonly copies: number;
	readonly part?: FamilyPart;
}

/** All of one family that lowering takes, besides the module. */
export interface FamilyInput {
	readonly interface: FamilyInterface;
	readonly written: FunctionHir;
	/** The values of the fields that it gives an object, by `FieldCode.index`. */
	readonly fields: ReadonlyArray<FunctionHir>;
	/** The offset in the module that the positions of the body count from. */
	readonly origin: number;
	/** The same for each `ParentOffset`. */
	readonly parentOrigin: number;
	/** Set if the family is the body of the module. */
	readonly program?: ModuleBodyPlacement;
	/** The name that a lifted constant of the module gives its function. */
	readonly functionName?: string;
}

/** A family that another one makes, and where to find its HIR in that. */
export interface MadeFamily {
	readonly interface: FamilyInterface;
	/** Its index among the functions of its maker, or of `field`. A part of a constructor has none. */
	readonly function?: number;
	/** The index in `FamilyInput.fields` of the value that makes it, if a field does. */
	readonly field?: number;
	/** For a constructor: the index of each of its field values, in the same place as `function`. */
	readonly fields?: ReadonlyArray<number>;
	readonly start: ParentOffset;
}

/** A use of a name that has no lowering, at an offset in the module. Its family then means nothing. */
export interface RejectedUse {
	readonly offset: number;
	readonly message: string;
}

/** What lowering did, to see how much of the work the facts of the HIR save. */
export interface FamilyWork {
	families: number;
	/** Reads of a binding that found its only value, without a search through the blocks. */
	directReads: number;
	/** Reads of a variable, which the builder looks up. */
	builderReads: number;
	/** Functions whose locals were searched for those that have a value from the start. */
	hoistSearches: number;
	/** Functions whose locals can't have any of those. */
	skippedHoistSearches: number;
}

/** What one family is lowered to. */
export interface FamilyProduct {
	readonly ir: FamilyIr;
	/** The parts of the source that run for a class, in the order in which the code gets to them. */
	readonly initializers: LoweredFamily["initializers"];
	/** Names of this family only. Of a position with two different ones nothing says either. */
	readonly names: LoweredFamily["names"];
	/** The families that it makes, in the order in which it does. */
	readonly made: ReadonlyArray<MadeFamily>;
	/** For the caller to report, in the order of the families. */
	readonly rejections: ReadonlyArray<RejectedUse>;
	/** The texts that the family hands to the parser of JSON modules, for the caller to check. */
	readonly jsonTexts: ReadonlyArray<string>;
	readonly work: Readonly<FamilyWork>;
}

/** What lowering reads of the module, the same for all families in it. */
export interface ModuleContext {
	readonly module?: ModulePlacement;
	/** Module state, in declaration order, when it is addressable by a direct eval. */
	readonly evalModuleScope?: ReadonlyMap<string, ModuleBinding>;
	/** Whether the program can't replace a built-in function in the object that has it. */
	readonly fixedBuiltins: boolean;
	/** Whether the module is a script, whose `var`s and functions `delete` can find. */
	readonly script: boolean;
	/** For the code of a direct `eval`: what there is around the call. */
	readonly callerLayout?: EvalScopeLayout;
	/** Whether the module is the code of an `eval`. */
	readonly isEval?: boolean;
	/**
	 * By the offset in the module of a call that makes a `require` function: the file that this
	 * one looks from.
	 */
	readonly createdRequires: ReadonlyMap<number, string>;
}

const NO_CAPTURES: ReadonlyArray<CapturedBinding> = [];
const NO_FIELDS: ReadonlyArray<FunctionHir> = [];

/** How `eval` in the code of a direct `eval` gets to its caller: the argument of the program. */
export const CALLER_ENVIRONMENT = "<eval environment>";

export function isSameBinding(left: CapturedBinding, right: CapturedBinding): boolean {
	return left.key === right.key && left.owner === right.owner;
}

/** Whether both are the same constant. Of those in one context only the place tells them apart. */
export function isSameHidden(left: HiddenBinding, right: HiddenBinding): boolean {
	return left.place === right.place && isSameBinding(left.binding, right.binding);
}

/** How many bindings a look at each other one still is less work for than a map of them. */
const FEW_CAPTURES = 16;

/** Collects bindings in the order in which they come first. */
class CaptureList {
	readonly #found: Array<CapturedBinding> = [];
	#names: Set<string> | undefined;

	add(binding: CapturedBinding | undefined): void {
		if (binding === undefined) return;
		const found = this.#found;
		if (found.length < FEW_CAPTURES) {
			for (const each of found)
				if (each === binding || isSameBinding(each, binding)) return;
		} else {
			const nameOf = ({ owner, key }: CapturedBinding) => `${owner}\0${key}`;
			this.#names ??= new Set(found.map(nameOf));
			const { size } = this.#names;
			if (this.#names.add(nameOf(binding)).size === size) return;
		}
		found.push(binding);
	}

	addHidden(hidden: HiddenBinding | undefined): void {
		this.add(hidden?.binding);
	}

	addAnswer(answer: OuterAnswer): void {
		if (answer.kind === "dynamic") {
			for (const { at } of answer.records) if (typeof at !== "number") this.add(at);
			if (answer.target !== undefined) this.addAnswer(answer.target);
		} else if (answer.kind === "local") {
			if (answer.at.kind === "value") this.add(answer.at.binding);
			else if (answer.at.kind === "cell") this.add(answer.at.context);
		}
	}

	addPrivates(privates: PrivateNames): void {
		for (const [, { key, functions = {} }] of privates) {
			this.addHidden(key);
			this.addHidden(functions.method);
			this.addHidden(functions.get);
			this.addHidden(functions.set);
		}
	}

	addSurroundings({ answers, privates, eval: frames = [] }: CodeSurroundings): void {
		for (const answer of answers) this.addAnswer(answer);
		this.addPrivates(privates);
		for (const { environments } of frames)
			for (const { bindings, object, variables, privates: names } of environments) {
				for (const { cell } of bindings) this.add(cell.context);
				this.add(object);
				this.add(variables);
				if (names !== undefined) this.addPrivates(names);
			}
	}

	addInstance(instance: InstanceElements | undefined): void {
		if (instance === undefined) return;
		this.addHidden(instance.brand);
		for (const { key, value } of instance.fields) {
			this.addHidden(key);
			if (value !== undefined) this.addSurroundings(value);
		}
	}

	finish(): ReadonlyArray<CapturedBinding> {
		return this.#found.length === 0 ? NO_CAPTURES : this.#found;
	}
}

/**
 * What the closures of a family hold: the bindings that its interface has, each once. Those of the
 * outer slots come first, in the order of the slots. The maker of the family only names what the
 * HIR of that uses, itself or in a function in it, so nothing is held that nothing reads.
 */
export function capturesOf(
	made: CodeSurroundings &
		Pick<FamilyInterface, "invocation" | "member" | "callerEnvironment">,
): ReadonlyArray<CapturedBinding> {
	const { answers, privates, invocation, member, callerEnvironment } = made;
	if (
		invocation === undefined &&
		member === undefined &&
		callerEnvironment === undefined &&
		privates.length === 0 &&
		made.eval === undefined &&
		answers.every(({ kind }) => kind !== "local" && kind !== "dynamic")
	)
		return NO_CAPTURES;
	const found = new CaptureList();
	found.addSurroundings(made);
	if (invocation !== undefined) {
		const { receiver, newTarget, callee, home, constructed } = invocation;
		found.add(receiver?.binding);
		found.add(newTarget);
		found.add(callee);
		if (home !== "prototype") found.addHidden(home);
		found.add(constructed?.shared);
		found.addInstance(constructed?.instance);
	}
	found.addHidden(member?.home);
	found.addInstance(member?.instance);
	found.add(callerEnvironment);
	return found.finish();
}

/** The input for the family that `parent` made, given the HIR that `parent` has now. */
export function familyInput(
	parent: FamilyInput,
	made: MadeFamily,
	names: NameTable,
): FamilyInput {
	const { interface: given, field, fields, function: index, start } = made;
	const maker = field === undefined ? parent.written : parent.fields[field]!;
	return {
		interface: given,
		written:
			index === undefined ? writtenPart(given.part!, names) : maker.functions[index]!,
		fields:
			fields?.map((each) => maker.functions[each]!) ??
			// The code of a `super()` in an arrow function gives the fields of the constructor.
			(given.invocation?.constructed?.instance === undefined ? NO_FIELDS : parent.fields),
		origin: parent.origin + start,
		parentOrigin: parent.origin,
	};
}

/** The HIR of a function that isn't in the source. It has no operations. */
function writtenPart(part: FamilyPart, names: NameTable): FunctionHir {
	const writer = newWriter(names);
	beginBody(writer, names.intern(""), 0);
	const body = sealBody(writer, {
		flags: BodyFlag.arrow | BodyFlag.strict,
		parameters: part === "super" ? 2 : 1,
		entry: 0,
		end: 0,
		functions: 0,
	});
	return { body, functions: [] };
}

/** The same instance elements for a function that starts at another offset, given both. */
export function rebaseInstance(
	instance: InstanceElements,
	from: number,
	to: number,
): InstanceElements {
	const shift = from - to;
	if (shift === 0) return instance;
	return {
		...instance,
		position: instance.position + shift,
		fields: instance.fields.map((field) => ({
			...field,
			start: field.start + shift,
			...(field.end === undefined ? {} : { end: field.end + shift }),
			...(field.value === undefined
				? {}
				: { value: { ...field.value, start: field.value.start + shift } }),
		})),
	};
}

export function newWork(): FamilyWork {
	return {
		families: 0,
		directReads: 0,
		builderReads: 0,
		hoistSearches: 0,
		skippedHoistSearches: 0,
	};
}

export function addWork(to: FamilyWork, work: Readonly<FamilyWork>): void {
	to.families += work.families;
	to.directReads += work.directReads;
	to.builderReads += work.builderReads;
	to.hoistSearches += work.hoistSearches;
	to.skippedHoistSearches += work.skippedHoistSearches;
}
