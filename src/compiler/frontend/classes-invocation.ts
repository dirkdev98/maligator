import { directSource } from "../capture-transport.ts";
import type { CapturedBinding, CaptureTransport } from "../capture-transport.ts";
import { bindSuperReceiver, emitClassPrototype } from "../class-emission.ts";
import {
	captureInvocation,
	emitInvocationValue,
	emitReceiver,
	readReceiverContext,
	requireReceiver,
} from "../invocation-emission.ts";
import { Op } from "../ir.ts";
import type { SsaBuilder } from "../ssa.ts";
import { readHidden } from "./classes-hidden.ts";
import type {
	CapturedCell,
	Constructed,
	FamilyMember,
	HiddenBinding,
	InheritedInvocation,
} from "./family.ts";
import { BodyFlag, INVOCATION_FLAGS } from "./hir.ts";
import type { Locals } from "./locals.ts";

/** What `Invocation` has to know of the function that it is of. */
export interface Invoked {
	readonly builder: SsaBuilder;
	readonly captures: CaptureTransport;
	readonly locals: Locals;
	/** Its `BodyFlag` bits. */
	readonly flags: number;
	/** Whether it is the code of a module or script, which nothing calls. */
	readonly isProgram: boolean;
	readonly script: boolean;
	/** What it is to a class or to an object with methods. */
	readonly member: FamilyMember | undefined;
	/** What an arrow function has of the function around it. */
	readonly inherited: InheritedInvocation | undefined;
	/** The local with the `this` of a derived constructor. */
	readonly receiverSlot: number | undefined;
	/** For the code of a direct `eval`: what it has of the function that calls it. */
	readonly caller:
		| {
				readonly receiver: (position: number) => number | undefined;
				readonly newTarget: (position: number) => number;
		  }
		| undefined;
}

/** The class whose static elements run, which is their `this`. */
export interface StaticReceiver {
	readonly value: number;
	/** The same for the functions in them. */
	readonly binding: HiddenBinding;
}

/** What a binding for the functions in this one is called, by what it has of the call. */
const KEYS = {
	receiver: "this",
	newTarget: "<new.target>",
	callee: "<callee>",
} as const;

/**
 * What a function reads of the call that runs it: `this`, `new.target`, the function itself and
 * where `super` looks. An arrow function has those of the function around it, which takes them
 * out of its call at its entry for the ones that need them. Only a function that uses any of it
 * has one.
 */
export class Invocation {
	readonly #invoked: Invoked;
	/** Whether its `this` is what it is called on. */
	readonly #hasOwn: boolean;
	/** The object that sloppy code has made of its `this`. */
	#boxed: CapturedBinding | undefined;
	/** What the functions in this one take of the call. */
	readonly #kept = new Map<keyof typeof KEYS, CapturedBinding>();
	/** Set while the code of a static element runs as a part of the function. */
	#static: StaticReceiver | undefined;

	constructor(invoked: Invoked) {
		this.#invoked = invoked;
		this.#hasOwn = !invoked.isProgram && (invoked.flags & BodyFlag.arrow) === 0;
	}

	/** Makes `this` an object once, at the start, for all of the code that shares it. */
	box(position: number): void {
		const { builder, captures } = this.#invoked;
		const value = emitReceiver(builder, "sloppy", position);
		this.#boxed = captures.declare("<receiver>", directSource(value)).reference;
	}

	receiver(position: number): number {
		const { builder, captures, script, caller, inherited, receiverSlot } = this.#invoked;
		if (this.#static !== undefined) return this.#static.value;
		if (!this.#hasOwn && inherited === undefined)
			return (
				caller?.receiver(position) ??
				emitReceiver(builder, script ? "global" : "absent", position)
			);
		if (receiverSlot !== undefined || inherited?.receiver?.kind === "derived")
			return requireReceiver(builder, this.rawReceiver(position), position);
		if (inherited !== undefined)
			return captures.read(needed(inherited.receiver, "`this`").binding, position);
		return this.#boxed === undefined
			? emitReceiver(builder, "direct", position)
			: captures.read(this.#boxed, position);
	}

	/** Has the code that comes next run with a class for its `this`. Returns what it had before. */
	enterStatic(receiver: StaticReceiver | undefined): StaticReceiver | undefined {
		const before = this.#static;
		this.#static = receiver;
		return before;
	}

	/** Whether the code that runs now is the value of a field or a static element of a class. */
	get isInitializer(): boolean {
		return this.#static !== undefined || this.#invoked.inherited?.isInitializer === true;
	}

	/** Whether the `this` here is one that code of the program has, and not that of its caller. */
	get isOwned(): boolean {
		return (
			this.#hasOwn || this.#static !== undefined || this.#invoked.inherited !== undefined
		);
	}

	/** Whether `super.name` has an object to look in. */
	get hasSuperHome(): boolean {
		const { member, inherited } = this.#invoked;
		return (
			this.#static !== undefined ||
			member?.home !== undefined ||
			member?.constructorKind !== undefined ||
			inherited?.home !== undefined
		);
	}

	/** The cell with the `this` of a derived constructor, which `super()` still has to give one. */
	get receiverCell(): CapturedCell | undefined {
		const { locals, receiverSlot, inherited } = this.#invoked;
		if (this.#static !== undefined) return undefined;
		if (receiverSlot !== undefined) return locals.cell(receiverSlot);
		const receiver = inherited?.receiver;
		return receiver?.kind === "derived" && receiver.place !== undefined
			? { context: receiver.binding, place: receiver.place }
			: undefined;
	}

	/** The `this` of a derived constructor as it is, also while it has none yet. */
	rawReceiver(position: number): number {
		const { builder, captures, locals, receiverSlot, inherited } = this.#invoked;
		if (receiverSlot !== undefined) return locals.readReceiver(receiverSlot, position);
		const { binding, place } = derived(inherited);
		const value = captures.read(binding, position);
		return place === undefined
			? value
			: readReceiverContext(builder, value, place, position);
	}

	/** Gives the derived constructor the object that `super()` returned. */
	bindReceiver(value: number, position: number): void {
		const { builder, captures, locals, receiverSlot, inherited } = this.#invoked;
		if (receiverSlot !== undefined) {
			locals.bindReceiver(receiverSlot, value, position);
			return;
		}
		const { binding, place } = derived(inherited);
		if (place === undefined)
			throw new Error("An arrow function with a `super()` has a copy of `this`");
		bindSuperReceiver(builder, captures.read(binding, position), place, value, position);
	}

	/** The object that a `super` here reads the prototype of. */
	superHome(position: number): number {
		const { builder, captures, member, inherited } = this.#invoked;
		if (this.#static !== undefined) return this.#static.value;
		const home =
			inherited === undefined
				? (member?.home ?? "prototype")
				: needed(inherited.home, "`super`");
		return home === "prototype"
			? emitClassPrototype(builder, this.callee(position), position)
			: readHidden(builder, captures, home, position);
	}

	/** The brand that `this` has wherever the code here runs, if any. */
	get brand(): HiddenBinding | undefined {
		const { member, inherited } = this.#invoked;
		return this.#static === undefined ? (inherited ?? member)?.brand : undefined;
	}

	/** The function that is called, which for an arrow function is the one around it. */
	callee(position: number): number {
		const { builder, captures, inherited } = this.#invoked;
		return this.#hasOwn
			? emitInvocationValue(builder, "callee", position)
			: captures.read(needed(inherited?.callee, "the constructor"), position);
	}

	/** Where the functions in this one find what `callee` gives. */
	get sharedCallee(): CapturedBinding {
		return this.#hasOwn
			? this.#keep("callee")
			: needed(this.#invoked.inherited?.callee, "the constructor");
	}

	newTarget(position: number): number {
		const { builder, captures, flags, caller, inherited } = this.#invoked;
		if (!this.#hasOwn)
			return inherited === undefined
				? (caller?.newTarget(position) ?? builder.emit(Op.Undefined, position))
				: captures.read(needed(inherited.newTarget, "`new.target`"), position);
		// What resumes a function passes the value that it sends where `new.target` was.
		const isLost = (flags & (BodyFlag.async | BodyFlag.generator)) !== 0;
		return isLost
			? captures.read(this.#keep("newTarget"), position)
			: emitInvocationValue(builder, "newTarget", position);
	}

	/**
	 * What an arrow function with the `BodyFlag` bits `flags` has of this, or undefined if that is
	 * the `this` of the program. The flags say what it uses, itself or in an arrow function in it.
	 * `constructed` is what a `super()` in this function does, for one that can have it, and the
	 * code that makes the arrow function can be a part of a class that `isInitializer`.
	 */
	inherit(
		flags: number,
		constructed: Constructed | undefined,
		isInitializer: boolean,
	): InheritedInvocation | undefined {
		if (!this.isOwned) return undefined;
		const { locals, receiverSlot, member, inherited } = this.#invoked;
		const found: {
			-readonly [Field in keyof InheritedInvocation]: InheritedInvocation[Field];
		} = {};
		if (isInitializer && (flags & BodyFlag.containsDirectEval) !== 0)
			found.isInitializer = true;
		if ((flags & INVOCATION_FLAGS) === 0) return found;
		if (this.#static !== undefined) {
			const { binding } = this.#static;
			if ((flags & BodyFlag.readsReceiver) !== 0)
				found.receiver = { kind: "value", binding: binding.binding! };
			if ((flags & BodyFlag.superProperty) !== 0) found.home = binding;
			return found;
		}
		const callsSuper = (flags & BodyFlag.superCall) !== 0 && constructed !== undefined;
		if (callsSuper) found.constructed = constructed;
		if (callsSuper || (flags & BodyFlag.readsReceiver) !== 0) {
			found.receiver =
				inherited === undefined
					? receiverSlot === undefined
						? { kind: "value", binding: this.#boxed ?? this.#keep("receiver") }
						: { kind: "derived", ...locals.shareReceiver(receiverSlot) }
					: inherited.receiver;
			const { brand } = this;
			if (brand !== undefined) found.brand = brand;
		}
		if (callsSuper || (flags & BodyFlag.readsNewTarget) !== 0)
			found.newTarget =
				inherited === undefined ? this.#keep("newTarget") : inherited.newTarget;
		if (callsSuper || (flags & BodyFlag.superProperty) !== 0)
			found.home =
				inherited === undefined
					? (member?.home ??
						(member?.constructorKind === undefined ? undefined : "prototype"))
					: inherited.home;
		if (callsSuper || found.home === "prototype") found.callee = this.sharedCallee;
		return found;
	}

	#keep(field: keyof typeof KEYS): CapturedBinding {
		const known = this.#kept.get(field);
		if (known !== undefined) return known;
		const { builder, captures } = this.#invoked;
		const value = captureInvocation(builder, field);
		const { reference } = captures.declare(KEYS[field], directSource(value));
		this.#kept.set(field, reference);
		return reference;
	}
}

/** What the function around an arrow function gave it, as it says that it uses that. */
function needed<Value>(value: Value | undefined, name: string): Value {
	if (value === undefined)
		throw new Error(`An arrow function uses ${name} and doesn't have it`);
	return value;
}

function derived(inherited: InheritedInvocation | undefined) {
	const receiver = inherited?.receiver;
	if (receiver?.kind !== "derived")
		throw new Error("A `super()` has no derived constructor around it");
	return receiver;
}
