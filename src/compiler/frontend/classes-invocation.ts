import type { CaptureBinding } from "../capture-transport.ts";
import { emitClassPrototype } from "../class-emission.ts";
import {
	captureInvocation,
	emitInvocationValue,
	emitReceiver,
	requireReceiver,
} from "../invocation-emission.ts";
import { Op } from "../ir.ts";
import type { SsaBuilder } from "../ssa.ts";
import type { ClassFunction, HiddenBinding } from "./classes-hidden.ts";
import type { EvalCell } from "./dynamic-scope.ts";
import { BodyFlag } from "./hir.ts";
import type { Locals } from "./locals.ts";

/** What `Invocation` has to know of the function that it is of. */
export interface Invoked {
	/** That of the function around it. */
	readonly around: Invocation | undefined;
	readonly builder: SsaBuilder;
	readonly locals: Locals;
	/** Its `BodyFlag` bits. */
	readonly flags: number;
	/** Whether it is the code of a module or script, which nothing calls. */
	readonly isProgram: boolean;
	readonly script: boolean;
	/** What it is to a class or to an object with methods. */
	readonly member?: ClassFunction | undefined;
	/** The local with the `this` of a derived constructor. */
	readonly receiverSlot?: number | undefined;
	/** For the code of a direct `eval`: what it has of the function that calls it. */
	readonly caller?: {
		readonly receiver: (position: number) => number | undefined;
		readonly newTarget: (position: number) => number;
	};
}

/** The class whose static elements run, which is their `this`. */
export interface StaticReceiver {
	readonly value: number;
	/** The same for the functions in them. */
	readonly binding: HiddenBinding;
}

/**
 * What a function reads of the call that runs it: `this`, `new.target`, the function itself and
 * where `super` looks. An arrow function has those of the function around it, which takes them
 * out of its call at its entry once something in it needs them. Only a function that uses any of
 * it has one.
 */
export class Invocation {
	readonly #invoked: Invoked;
	/** Whether its `this` is what it is called on. */
	readonly #hasOwn: boolean;
	#receiver: CaptureBinding | undefined;
	#target: CaptureBinding | undefined;
	#callee: CaptureBinding | undefined;
	/** Set while the code of a static element runs as a part of the function. */
	#static: StaticReceiver | undefined;

	constructor(invoked: Invoked) {
		this.#invoked = invoked;
		this.#hasOwn = !invoked.isProgram && (invoked.flags & BodyFlag.arrow) === 0;
	}

	/** Makes `this` an object once, at the start, for all of the code that shares it. */
	box(position: number): void {
		const { builder } = this.#invoked;
		const variable = builder.newVariable();
		builder.write(variable, emitReceiver(builder, "sloppy", position));
		this.#receiver = { owner: builder, variable, key: "<receiver>" };
	}

	receiver(position: number): number {
		const { builder, locals, script, caller } = this.#invoked;
		if (this.#static !== undefined) return this.#static.value;
		const owner = this.#hasOwn ? this : this.#owner();
		if (owner === undefined)
			return (
				caller?.receiver(position) ??
				emitReceiver(builder, script ? "global" : "absent", position)
			);
		if (owner.#static !== undefined)
			return owner.#static.binding.read(builder, locals, position);
		if (owner.#isDerived)
			return requireReceiver(builder, this.rawReceiver(position), position);
		if (owner === this && this.#receiver === undefined)
			return emitReceiver(builder, "direct", position);
		return locals.take(
			(owner.#receiver ??= owner.#captured("this", "receiver")),
			position,
		);
	}

	/** Has the code that comes next run with a class for its `this`. Returns what it had before. */
	enterStatic(receiver: StaticReceiver | undefined): StaticReceiver | undefined {
		const before = this.#static;
		this.#static = receiver;
		return before;
	}

	/** Whether the code that runs now is that of a static element. */
	get isStatic(): boolean {
		return this.#static !== undefined;
	}

	/** Whether the `this` here is one that code of the program has, and not that of its caller. */
	get isOwned(): boolean {
		return this.#receiverOwner !== undefined;
	}

	/** Whether `super.name` has an object to look in. */
	get hasSuperHome(): boolean {
		const owner = this.#receiverOwner;
		if (owner === undefined) return false;
		const { member } = owner.#invoked;
		return (
			owner.#static !== undefined ||
			member?.home !== undefined ||
			member?.constructorKind !== undefined
		);
	}

	/** The cell with the `this` of a derived constructor, which `super()` still has to give one. */
	get receiverCell(): EvalCell | undefined {
		const owner = this.#receiverOwner;
		if (owner === undefined || owner.#static !== undefined) return undefined;
		const { locals, receiverSlot } = owner.#invoked;
		return receiverSlot === undefined ? undefined : locals.cell(receiverSlot);
	}

	/** The constructor around this code that `super()` is a call of, which can be this function. */
	get constructed(): ClassFunction {
		return this.#derived().#invoked.member!;
	}

	/** The `this` of a derived constructor as it is, also while it has none yet. */
	rawReceiver(position: number): number {
		const { locals, receiverSlot } = this.#derived().#invoked;
		return this.#invoked.locals.readReceiver(locals, receiverSlot!, position);
	}

	/** Gives the derived constructor the object that `super()` returned. */
	bindReceiver(value: number, position: number): void {
		const { locals, receiverSlot } = this.#derived().#invoked;
		this.#invoked.locals.bindReceiver(locals, receiverSlot!, value, position);
	}

	/** The object that a `super` here reads the prototype of. */
	superHome(position: number): number {
		const { builder, locals } = this.#invoked;
		if (this.#static !== undefined) return this.#static.value;
		const owner = this.#hasOwn ? this : this.#owner();
		if (owner === undefined) throw new Error("A `super` has no function that it is of");
		const home = owner.#static?.binding ?? owner.#invoked.member?.home;
		return home === undefined
			? emitClassPrototype(builder, this.callee(position), position)
			: home.read(builder, locals, position);
	}

	/** The brand that `this` has wherever the code here runs, if any. */
	get brand(): HiddenBinding | undefined {
		if (this.#static !== undefined) return undefined;
		const owner = this.#hasOwn ? this : this.#owner();
		if (owner === undefined || owner.#static !== undefined) return undefined;
		return owner.#invoked.member?.brand;
	}

	/** The function that is called, which for an arrow function is the one around it. */
	callee(position: number): number {
		const { builder, locals } = this.#invoked;
		if (this.#hasOwn) return emitInvocationValue(builder, "callee", position);
		const owner = this.#owner()!;
		return locals.take(
			(owner.#callee ??= owner.#captured("<callee>", "callee")),
			position,
		);
	}

	newTarget(position: number): number {
		const { builder, locals, flags, caller } = this.#invoked;
		// What resumes a function passes the value that it sends where `new.target` was.
		const isLost = (flags & (BodyFlag.async | BodyFlag.generator)) !== 0;
		if (this.#hasOwn && !isLost)
			return emitInvocationValue(builder, "newTarget", position);
		const owner = this.#hasOwn ? this : this.#owner();
		return owner === undefined
			? (caller?.newTarget(position) ?? builder.emit(Op.Undefined, position))
			: locals.take(
					(owner.#target ??= owner.#captured("<new.target>", "newTarget")),
					position,
				);
	}

	get #receiverOwner(): Invocation | undefined {
		return this.#hasOwn || this.#static !== undefined ? this : this.#owner();
	}

	/** The function around this one that has a `this`, which for one with static elements is theirs. */
	#owner(): Invocation | undefined {
		let { around } = this.#invoked;
		while (around !== undefined && !around.#hasOwn && around.#static === undefined)
			around = around.#invoked.around;
		return around;
	}

	get #isDerived(): boolean {
		return this.#invoked.receiverSlot !== undefined;
	}

	#derived(): Invocation {
		const owner = this.#hasOwn ? this : this.#owner();
		if (owner === undefined || !owner.#isDerived)
			throw new Error("A `super()` has no derived constructor around it");
		return owner;
	}

	#captured(key: string, field: "receiver" | "newTarget" | "callee"): CaptureBinding {
		const { builder } = this.#invoked;
		return { owner: builder, variable: captureInvocation(builder, field), key };
	}
}
