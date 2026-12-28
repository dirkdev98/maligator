import { MemberFlag, MemberKind } from "./hir.ts";
import type { NameTable } from "./names.ts";
import { Rejection } from "./rejection.ts";
import { operandAt, settle } from "./writer.ts";
import type { BodyWriter } from "./writer.ts";

/** The columns of a use. */
const Use = {
	/** The number of the name in the table, with its `#`. */
	name: 0,
	start: 1,
	/** `UseFlag` bits. */
	flags: 2,
} as const;
const USE_LENGTH = 3;

const UseFlag = {
	/** It reads or assigns more than a call right there needs, so a method can get away. */
	escapes: 1,
	/** A class around it declares the name. */
	declared: 2,
} as const;

/** What of a name a class has: one of its accessors, or all that a name can be. */
const Part = { getter: 1, setter: 2, static: 4, whole: 8 } as const;

interface OpenClass {
	/** How many columns of uses there were before the class. */
	readonly from: number;
	/** The same for its elements. What it extends has the names of the classes around it. */
	elements: number;
	/** By name: the `Part` bits of its declarations. */
	declared: Map<number, number> | undefined;
	/** Per method that a name stands for: that name and its `Member`. */
	methods: Array<number> | undefined;
	/** Whether a direct `eval` is anywhere in it. */
	seesEval: boolean;
}

/**
 * The private names of the classes around the current token. A class can use one before it
 * declares that, and a class in it can use it too, so a use is only checked once the class ends.
 */
export class PrivateNames {
	readonly #names: NameTable;
	/** Those that code around the program declares, if it is the code of a direct `eval`. */
	readonly #inherited: ReadonlyArray<string>;
	readonly #classes: Array<OpenClass> = [];
	/** Those in the outermost open class; see `Use`. */
	readonly #uses: Array<number> = [];
	/** How often a name was used or declared so far. */
	count = 0;

	constructor(names: NameTable, inherited: ReadonlyArray<string> = []) {
		this.#names = names;
		this.#inherited = inherited;
	}

	/** Whether a class is around the current token. */
	get isOpen(): boolean {
		return this.#classes.length > 0;
	}

	/** Whether a direct `eval` is in the innermost class. */
	get seesEval(): boolean {
		return this.#classes.at(-1)!.seesEval;
	}

	/** Says that a direct `eval` runs here, whose code can do anything with the private names. */
	markEval(): void {
		const classes = this.#classes;
		for (let index = classes.length - 1; index >= 0 && !classes[index]!.seesEval; index--)
			classes[index]!.seesEval = true;
	}

	/** Starts a class, whose elements come after `startElements`. */
	open(): void {
		const from = this.#uses.length;
		this.#classes.push({
			from,
			elements: from,
			declared: undefined,
			methods: undefined,
			seesEval: false,
		});
	}

	startElements(): void {
		this.#classes.at(-1)!.elements = this.#uses.length;
	}

	/** Declares `name`, which is from `start` to `end`, for a member of `MemberKind` `kind`. */
	declare(
		name: number,
		kind: number,
		isStatic: boolean,
		start: number,
		end: number,
	): void {
		this.count++;
		const declared = (this.#classes.at(-1)!.declared ??= new Map<number, number>());
		const part =
			(kind === MemberKind.getter
				? Part.getter
				: kind === MemberKind.setter
					? Part.setter
					: Part.whole) | (isStatic ? Part.static : 0);
		const known = declared.get(name) ?? 0;
		const isPair =
			((known ^ part) & (Part.getter | Part.setter)) === (Part.getter | Part.setter) &&
			((known | part) & Part.whole) === 0 &&
			((known ^ part) & Part.static) === 0;
		if (known !== 0 && !isPair)
			throw new Rejection(
				"syntax",
				`Identifier '${this.#names.text(name)}' has already been declared`,
				start,
				end,
			);
		declared.set(name, known | part);
	}

	/** Says that the operation `member` takes the method that `name` stands for. */
	method(name: number, member: number): void {
		(this.#classes.at(-1)!.methods ??= []).push(name, member);
	}

	/** Uses `name`, which is at `start`. Unless `called` follows, that lets a method get away. */
	use(name: number, start: number, isTest = false): void {
		this.count++;
		if (this.#classes.length === 0) {
			this.#require(name, start);
			return;
		}
		this.#uses.push(name, start, isTest ? 0 : UseFlag.escapes);
	}

	/** Says that the last use only gives the function of a call. */
	called(): void {
		if (this.#uses.length > 0) this.#uses[this.#uses.length - 1]! &= ~UseFlag.escapes;
	}

	/** Ends the innermost class, whose `Member`s of methods that get away it marks in `writer`. */
	close(writer: BodyWriter): void {
		const { from, elements, declared, methods, seesEval } = this.#classes.pop()!;
		const uses = this.#uses;
		if (methods !== undefined) {
			const escaping = new Set<number>();
			for (let at = from; at < uses.length; at += USE_LENGTH)
				if (uses[at + Use.flags]! & UseFlag.escapes) escaping.add(uses[at + Use.name]!);
			for (let at = 0; at < methods.length; at += 2) {
				const member = methods[at + 1]!;
				if (seesEval || escaping.has(methods[at]!))
					settle(writer, member, operandAt(writer, member) | MemberFlag.escapes);
			}
		}
		if (declared !== undefined)
			for (let at = elements; at < uses.length; at += USE_LENGTH)
				if (declared.has(uses[at + Use.name]!)) uses[at + Use.flags]! |= UseFlag.declared;
		if (this.#classes.length > 0) return;
		for (let at = 0; at < uses.length; at += USE_LENGTH)
			if ((uses[at + Use.flags]! & UseFlag.declared) === 0)
				this.#require(uses[at + Use.name]!, uses[at + Use.start]!);
		uses.length = 0;
	}

	/** Rejects `name`, which no class of the program declares, unless the code around that does. */
	#require(name: number, start: number): void {
		const text = this.#names.text(name);
		if (this.#inherited.includes(text)) return;
		throw new Rejection(
			"syntax",
			`Private field '${text}' must be declared in an enclosing class`,
			start,
			start + text.length,
		);
	}
}
