import type { CaptureBinding } from "../capture-transport.ts";
import {
	captureInvocation,
	emitInvocationValue,
	emitReceiver,
} from "../invocation-emission.ts";
import { Op } from "../ir.ts";
import type { SsaBuilder } from "../ssa.ts";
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
}

/**
 * What a function reads of the call that runs it: `this`, `new.target` and the function itself.
 * An arrow function has those of the function around it, which takes them out of its call at
 * its entry once something in it needs them. Only a function that uses any of it has one.
 */
export class Invocation {
	readonly #invoked: Invoked;
	/** Whether its `this` is what it is called on. */
	readonly #hasOwn: boolean;
	#receiver: CaptureBinding | undefined;
	#target: CaptureBinding | undefined;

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
		const { builder, locals, script } = this.#invoked;
		if (this.#hasOwn)
			return this.#receiver === undefined
				? emitReceiver(builder, "direct", position)
				: locals.take(this.#receiver, position);
		const owner = this.#owner();
		return owner === undefined
			? emitReceiver(builder, script ? "global" : "absent", position)
			: locals.take(
					(owner.#receiver ??= owner.#captured("this", "receiver")),
					position,
				);
	}

	newTarget(position: number): number {
		const { builder, locals, flags } = this.#invoked;
		// What resumes a function passes the value that it sends where `new.target` was.
		const isLost = (flags & (BodyFlag.async | BodyFlag.generator)) !== 0;
		if (this.#hasOwn && !isLost) return emitInvocationValue(builder, "newTarget", position);
		const owner = this.#hasOwn ? this : this.#owner();
		return owner === undefined
			? builder.emit(Op.Undefined, position)
			: locals.take(
					(owner.#target ??= owner.#captured("<new.target>", "newTarget")),
					position,
				);
	}

	/** The function around this one that has a `this`. */
	#owner(): Invocation | undefined {
		let { around } = this.#invoked;
		while (around !== undefined && !around.#hasOwn) around = around.#invoked.around;
		return around;
	}

	#captured(key: string, field: "receiver" | "newTarget"): CaptureBinding {
		const { builder } = this.#invoked;
		return { owner: builder, variable: captureInvocation(builder, field), key };
	}
}
