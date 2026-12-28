import { directSource } from "../capture-transport.ts";
import type { CapturedBinding } from "../capture-transport.ts";
import {
	deleteEnvironmentReference,
	readEnvironmentReference,
	resolveEnvironmentReference,
	testEnvironmentReference,
	writeEnvironmentReference,
} from "../dynamic-name-emission.ts";
import type { EnvironmentReference } from "../dynamic-name-emission.ts";
import { emitString } from "../string-emission.ts";
import type {
	CallerEnvironment,
	DynamicName,
	NameRecord,
	NameUser,
} from "./eval-context.ts";
import { planSpreadCalls } from "./expressions-spread.ts";
import type { SpreadCall } from "./expressions-spread.ts";
import type { BodyReader } from "./hir.ts";

export interface ActiveNameRecord {
	readonly record: NameRecord & { readonly at: CapturedBinding };
	readonly start: number;
}

/** The names of one function that objects can have, which most functions have none of. */
export class DynamicNames {
	readonly #user: NameUser;
	readonly #caller: CallerEnvironment | undefined;
	/** The environments that are open, the outermost first. */
	readonly #records: Array<ActiveNameRecord> = [];
	#objectsMade = 0;
	#variablesMade = 0;
	/** What the assignments found that are still to come, by the value on the stack for each. */
	readonly #targets: Array<{
		readonly found: EnvironmentReference;
		readonly exists?: number;
	}> = [];
	/** The same for those that read the name first. */
	readonly #updating: Array<EnvironmentReference> = [];
	/** By the value of a function that is called next: the object of the `with` that has it. */
	readonly #receivers = new Map<number, number | undefined>();
	#unflattenedCalls: ReadonlyMap<number, SpreadCall> | undefined;

	constructor(user: NameUser, caller: CallerEnvironment | undefined) {
		this.#user = user;
		this.#caller = caller;
	}

	/** Starts the body of the `with` at `start`, which has `value` for its object. */
	enterObject(value: number, start: number): void {
		this.#enter(value, start, true);
	}

	enterVariables(value: number, start: number): void {
		this.#enter(value, start, false);
	}

	#enter(value: number, start: number, isObject: boolean): void {
		const name = isObject ? "<with object>" : "<eval variables>";
		const count = isObject ? ++this.#objectsMade : ++this.#variablesMade;
		const key = count === 1 ? name : `${name}#${count}`;
		// Only the code after this, up to where it is left, has the record.
		const { reference: at } = this.#user.captures.declare(key, directSource(value));
		this.#records.push({ record: { at, isObject }, start });
	}

	leaveObject(): void {
		this.#records.pop();
	}

	get records(): ReadonlyArray<ActiveNameRecord> {
		return this.#records;
	}

	/**
	 * Puts the objects that can have a name ahead of what it stands for otherwise. The scope
	 * that declares it in the function itself starts at `scope`.
	 */
	answer<Answer extends DynamicName["target"] | DynamicName>(
		target: Answer,
		scope: number,
	): Answer | DynamicName {
		let records: Array<NameRecord> | undefined;
		for (let index = this.#records.length - 1; index >= 0; index--) {
			const { record, start } = this.#records[index]!;
			if (scope < start || (scope === start && record.isObject))
				(records ??= []).push(record);
		}
		if (records === undefined) return target;
		return target?.kind === "dynamic"
			? { ...target, records: [...records, ...target.records] }
			: { kind: "dynamic", records, target };
	}

	/** Looks for `name` before the rest of the expression at `position` runs. */
	#find({ records }: DynamicName, text: string, position: number): EnvironmentReference {
		const { builder, captures } = this.#user;
		return resolveEnvironmentReference(
			builder,
			records,
			emitString(builder, text, position),
			position,
			(at) =>
				typeof at === "number"
					? this.#caller!.at(this.#user, at, position)
					: captures.read(at, position),
		);
	}

	/**
	 * Reads a name. With `isUpdate` an assignment to it follows, and with `isCalled` a call.
	 * `other` reads what it stands for if no object has it.
	 */
	read(
		answer: DynamicName,
		name: string,
		position: number,
		{ isUpdate, isCalled }: { readonly isUpdate: boolean; readonly isCalled: boolean },
		other: () => number,
	): number {
		const { builder, strict } = this.#user;
		const found = this.#find(answer, name, position);
		if (isUpdate) this.#updating.push(found);
		const value = readEnvironmentReference(builder, found, position, strict, other);
		if (isCalled) this.#receivers.set(value, found.receiver);
		return value;
	}

	/** What a call of `callee` has for `this`. */
	receiver(callee: number): number | undefined {
		return this.#receivers.get(callee);
	}

	/** Object-backed calls keep the original argument list when resolving the receiver. */
	spread(reader: BodyReader, callee: number, plan: SpreadCall): SpreadCall {
		if (!this.#receivers.has(callee)) return plan;
		const calls = (this.#unflattenedCalls ??= planSpreadCalls(reader, false).atCall);
		return calls.get(plan.pc) ?? plan;
	}

	/**
	 * Finds what an assignment writes to before its value is there. `exists` tells whether there
	 * is a global of that name, if that matters. Returns what stands for it on the stack.
	 */
	target(
		answer: DynamicName,
		name: string,
		position: number,
		exists: (() => number) | undefined,
	): number {
		const { builder } = this.#user;
		const found = this.#find(answer, name, position);
		this.#targets.push({
			found,
			exists: exists && testEnvironmentReference(builder, found, position, exists),
		});
		return FIRST_TARGET - this.#targets.length;
	}

	/** What a `target` found, or undefined for any other value on the stack. */
	targetOf(value: number): { found: EnvironmentReference; exists?: number } | undefined {
		return value < FIRST_TARGET ? this.#targets[FIRST_TARGET - value - 1] : undefined;
	}

	/**
	 * Assigns `value`. Without a `found` it is what the last `read` for an update found, or with
	 * `isNew` what has the name now.
	 */
	write(
		answer: DynamicName,
		name: string,
		value: number,
		position: number,
		{
			found,
			isNew,
			nameAt,
		}: {
			readonly found: EnvironmentReference | undefined;
			readonly isNew: boolean;
			readonly nameAt: number;
		},
		other: () => void,
	): void {
		const { builder, strict } = this.#user;
		found ??= isNew ? this.#find(answer, name, nameAt) : this.#updating.pop()!;
		writeEnvironmentReference(builder, found, position, value, strict, other);
	}

	/** Deletes the name that a `target` found, at `position`. */
	delete(found: EnvironmentReference, position: number, other: () => number): number {
		const { builder } = this.#user;
		return deleteEnvironmentReference(builder, found, position, other);
	}
}

/** Values on the stack below this one stand for the target of an assignment. */
const FIRST_TARGET = -16;
