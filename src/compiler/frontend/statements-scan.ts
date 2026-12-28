import { extend, lastOf, newIntegers } from "./columns.ts";
import type { Checkpoints } from "./columns.ts";
import { Before, Opens, SkimMode } from "./scanner.ts";
import type { Scanner } from "./scanner.ts";
import { Token } from "./tokens.ts";

/**
 * Looks ahead where only what comes after a bracket says what it opened, before the writer
 * publishes any use of a binding. A look takes in all brackets inside the first one, so that
 * asking about those costs nothing. It skims: the parser scans the same source right after, and
 * reports what is wrong with it.
 */
export class PatternProbe {
	/** What `Scanner.follower` says of the brackets that a look took in, by where they start. */
	readonly #followers = new Map<number, Token | undefined>();
	/** Bounds of the last look of the live parse. */
	#from = -1;
	#through = -1;
	/**
	 * The same for each bracket that a look in a guess took in. A guess goes on to other brackets
	 * before the parser gets into the first ones, which it would have to look at again.
	 */
	#guessed: Map<number, Token | undefined> | undefined;
	/** Saves the enclosing lexical context while scanning each open bracket or template. */
	readonly #delimiters = newIntegers();
	/** Where each bracket ends that was skipped, or that was in one of those. */
	#ends: Map<number, number> | undefined;

	#typeFollowers: boolean;
	#isExact: boolean;
	/** Whether something in a bracket was enough to say that it opens a value. */
	hasGuessed = false;

	constructor(typeFollowers = false, isExact = false) {
		this.#typeFollowers = typeFollowers;
		this.#isExact = isExact;
	}

	/**
	 * Goes on to another source, in which types can or can't be. If `isExact`, only a whole look
	 * says that a bracket opens a value, so that the parser finds the first error in it.
	 */
	reset(typeFollowers: boolean, isExact: boolean): void {
		this.#typeFollowers = typeFollowers;
		this.#isExact = isExact;
		this.hasGuessed = false;
		// Clearing makes another table, also if there is nothing in this one.
		if (this.#followers.size > 0) this.#followers.clear();
		this.#from = this.#through = -1;
		this.#guessed = undefined;
		this.#ends = undefined;
	}

	afterParen(scanner: Scanner, checkpoints: Checkpoints, mode = 0): Token | undefined {
		if (!this.#isExact && !this.#took(scanner.tokenStart)) {
			const { pos } = scanner;
			const isGroup = scanner.opensGroup();
			scanner.pos = pos;
			if (isGroup) {
				this.hasGuessed = true;
				return undefined;
			}
		}
		return this.#follower(scanner, checkpoints, mode);
	}

	/** Advances a marked scanner past a bracketed type or binding before the mark is rewound. */
	skipBrackets(scanner: Scanner, mode = 0): boolean {
		const ends = (this.#ends ??= new Map<number, number>());
		const known = ends.get(scanner.tokenStart);
		if (known !== undefined) scanner.pos = known;
		else if (!this.#skim(scanner, undefined, this.#mode(mode), ends, ends)) return false;
		scanner.scan();
		return true;
	}

	arrow(scanner: Scanner, checkpoints: Checkpoints, mode = 0): boolean {
		return this.#follower(scanner, checkpoints, mode) === Token.EqualsGreaterThan;
	}

	assignment(scanner: Scanner, checkpoints: Checkpoints, mode = 0): boolean {
		if (!this.#took(scanner.tokenStart)) {
			const { pos } = scanner;
			const opens = scanner.opens();
			scanner.pos = pos;
			if (opens === Opens.pattern || opens === Opens.literal)
				return opens === Opens.pattern;
			if (opens !== Opens.unknown && !this.#isExact) {
				this.hasGuessed = true;
				return opens === Opens.target;
			}
		}
		return this.#follower(scanner, checkpoints, mode) === Token.Equals;
	}

	/** A literal followed by an access can be the receiver of an assignment target. */
	continues(scanner: Scanner, checkpoints: Checkpoints, mode = 0): boolean {
		return this.#follower(scanner, checkpoints, mode) === Token.Dot;
	}

	/**
	 * Whether the head of a loop, whose first token is the current one, is that of a `for in`, of
	 * a `for of`, or of neither, which is `Token.Semicolon`.
	 */
	iteration(
		scanner: Scanner,
		checkpoints: Checkpoints,
		declaration: boolean,
		mode = 0,
	): Token {
		scanner.mark(checkpoints);
		// The word that starts a declaration is no value for an operator to follow.
		if (!declaration) scanner.pos = scanner.tokenStart;
		const iteration = this.#iteration(scanner, this.#mode(mode));
		scanner.rewind(checkpoints);
		return iteration;
	}

	/** Whether a look took in the bracket at `start`. */
	#took(start: number): boolean {
		return (
			(start >= this.#from && start < this.#through) || this.#guessed?.has(start) === true
		);
	}

	#mode(mode: number): number {
		return this.#typeFollowers ? mode | SkimMode.types : mode;
	}

	#iteration(scanner: Scanner, mode: number): Token {
		let before = mode | Before.operator;
		let angles = 0;
		let questions = 0;
		let conditions = 0;
		for (;;) {
			const token = scanner.skim(before, true, angles, questions);
			before = scanner.skimAfter;
			angles = scanner.skimAngles;
			questions = scanner.skimQuestions;
			switch (token) {
				case Token.In:
				case Token.Of:
					if (conditions === 0) return token;
					break;
				case Token.Question:
					conditions++;
					break;
				case Token.Colon:
					if (conditions > 0) conditions--;
					break;
				case Token.OpenParen:
				case Token.OpenBracket:
				case Token.OpenBrace:
				case Token.TemplateHead:
					if (!this.#skim(scanner, undefined, scanner.skimInside)) return Token.Semicolon;
					break;
				default:
					return Token.Semicolon;
			}
		}
	}

	#follower(scanner: Scanner, checkpoints: Checkpoints, mode: number): Token | undefined {
		const followers = this.#followers;
		const { tokenStart: start } = scanner;
		if (!this.#took(start)) {
			const isGuess = checkpoints.length > 0;
			const inside = this.#mode(mode);
			const guessed = this.#guessed;
			scanner.mark(checkpoints);
			if (isGuess) {
				const notes = (this.#guessed ??= new Map<number, Token | undefined>());
				const ends = (this.#ends ??= new Map<number, number>());
				if (!this.#skim(scanner, notes, inside, ends, guessed))
					notes.set(start, undefined);
			} else {
				// Clearing makes another table, also if there is nothing in this one.
				if (followers.size > 0) followers.clear();
				this.#from = start;
				this.#through = this.#skim(scanner, followers, inside, this.#ends, guessed)
					? scanner.pos
					: start + 1;
			}
			scanner.rewind(checkpoints);
		}
		return followers.get(start) ?? this.#guessed?.get(start);
	}

	/**
	 * Skims from the current bracket through the one that closes it, if that is there. Those in it
	 * that `known` has are in `ends` too, so that brackets seen from the inside out take one look.
	 */
	#skim(
		scanner: Scanner,
		followers: Map<number, Token | undefined> | undefined,
		inside: number,
		ends?: Map<number, number>,
		known?: ReadonlyMap<number, unknown>,
	): boolean {
		const delimiters = this.#delimiters;
		delimiters.length = 0;
		let { token } = scanner;
		let before = inside;
		let after: number = Before.literal;
		let angles = 0;
		let questions = 0;
		for (;;) {
			if (
				token === Token.OpenBrace ||
				token === Token.OpenBracket ||
				token === Token.OpenParen ||
				token === Token.TemplateHead
			) {
				if (
					known !== undefined &&
					delimiters.length > 0 &&
					known.has(scanner.tokenStart)
				) {
					scanner.pos = ends!.get(scanner.tokenStart)!;
					token = scanner.skim(after, false, angles, questions);
					before = scanner.skimInside;
					after = scanner.skimAfter;
					angles = scanner.skimAngles;
					questions = scanner.skimQuestions;
					continue;
				}
				const at = extend(delimiters, 6);
				const { values } = delimiters;
				values[at] = scanner.tokenStart;
				values[at + 1] = token;
				values[at + 2] = before;
				values[at + 3] = after;
				values[at + 4] = angles;
				values[at + 5] = questions;
				angles = 0;
				questions = 0;
			} else {
				const open = lastOf(delimiters, 5);
				before = lastOf(delimiters, 3);
				angles = lastOf(delimiters, 2);
				questions = lastOf(delimiters);
				if (open === Token.TemplateHead && token === Token.CloseBrace) {
					if (scanner.skimTemplate()) {
						before = lastOf(delimiters, 4);
						angles = 0;
						questions = 0;
					} else delimiters.length -= 6;
				} else {
					if (!matches(open, token)) return false;
					const start = lastOf(delimiters, 6);
					delimiters.length -= 6;
					ends?.set(start, scanner.pos);
					if (followers !== undefined)
						this.#note(followers, start, token, scanner.follower(this.#typeFollowers));
				}
				if (delimiters.length === 0) return true;
			}
			token = scanner.skim(before, false, angles, questions);
			before = scanner.skimInside;
			after = scanner.skimAfter;
			angles = scanner.skimAngles;
			questions = scanner.skimQuestions;
		}
	}

	#note(
		followers: Map<number, Token | undefined>,
		from: number,
		close: Token,
		follower: Token | undefined,
	): void {
		const isAsked =
			follower !== undefined &&
			(close !== Token.CloseParen ||
				follower === Token.EqualsGreaterThan ||
				follower === Token.Colon ||
				follower === Token.OpenBrace);
		if (isAsked) followers.set(from, follower);
		else if (followers === this.#guessed) followers.set(from, undefined);
	}
}

function matches(open: number | undefined, close: Token): boolean {
	return (
		(open === Token.OpenBrace && close === Token.CloseBrace) ||
		(open === Token.OpenBracket && close === Token.CloseBracket) ||
		(open === Token.OpenParen && close === Token.CloseParen)
	);
}

/** `function`, what can come between that and its name, and `eval` or a name with an escape. */
const EVAL_FUNCTION =
	/\bfunction(?:[\s*]|\/\*(?:[^*]|\*(?!\/))*\*\/|(?:\/\/|<!--|-->).*)*(?:eval\b|[a-z]*\\)/g;

/** Where the last function called `eval` can be in `text`, or -1. It also counts one in a string. */
export function lastEvalFunction(text: string): number {
	let last = -1;
	for (const { index } of text.matchAll(EVAL_FUNCTION)) last = index;
	return last;
}
