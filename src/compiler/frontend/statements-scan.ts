import type { Checkpoints } from "./columns.ts";
import { Before, SkimMode } from "./scanner.ts";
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
	readonly #followers = new Map<number, Token>();
	/** Bounds of the last look, which can run ahead of the live parse in a signature. */
	#from = -1;
	#through = -1;
	/** Saves the enclosing lexical context while scanning each open bracket or template. */
	readonly #delimiters: Array<number> = [];
	#ends: Map<number, number> | undefined;
	#endsFrom = -1;
	#endsThrough = -1;

	readonly #typeFollowers: boolean;

	constructor(typeFollowers = false) {
		this.#typeFollowers = typeFollowers;
	}

	afterParen(scanner: Scanner, checkpoints: Checkpoints, mode = 0): Token | undefined {
		return this.#follower(scanner, checkpoints, mode);
	}

	/** Advances a marked scanner past a bracketed type or binding before the mark is rewound. */
	skipBrackets(scanner: Scanner, mode = 0): boolean {
		const ends = (this.#ends ??= new Map<number, number>());
		const known = ends.get(scanner.tokenStart);
		if (known !== undefined) scanner.pos = known;
		else if (scanner.tokenStart < this.#endsFrom || scanner.tokenStart >= this.#endsThrough) {
			ends.clear();
			this.#endsFrom = scanner.tokenStart;
			if (!this.#skim(scanner, false, this.#mode(mode), ends)) return false;
			this.#endsThrough = scanner.pos;
		} else if (!this.#skim(scanner, false, this.#mode(mode))) return false;
		scanner.scan();
		return true;
	}

	arrow(scanner: Scanner, checkpoints: Checkpoints, mode = 0): boolean {
		return this.#follower(scanner, checkpoints, mode) === Token.EqualsGreaterThan;
	}

	assignment(scanner: Scanner, checkpoints: Checkpoints, mode = 0): boolean {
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
	iteration(scanner: Scanner, checkpoints: Checkpoints, declaration: boolean, mode = 0): Token {
		scanner.mark(checkpoints);
		// The word that starts a declaration is no value for an operator to follow.
		if (!declaration) scanner.pos = scanner.tokenStart;
		const iteration = this.#iteration(scanner, this.#mode(mode));
		scanner.rewind(checkpoints);
		return iteration;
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
					if (!this.#skim(scanner, false, scanner.skimInside)) return Token.Semicolon;
					break;
				default:
					return Token.Semicolon;
			}
		}
	}

	#follower(scanner: Scanner, checkpoints: Checkpoints, mode: number): Token | undefined {
		const followers = this.#followers;
		if (scanner.tokenStart < this.#from || scanner.tokenStart >= this.#through) {
			// Clearing makes another table, also if there is nothing in this one.
			if (followers.size > 0) followers.clear();
			scanner.mark(checkpoints);
			this.#from = scanner.tokenStart;
			this.#through = this.#skim(scanner, true, this.#mode(mode)) ? scanner.pos : this.#from + 1;
			scanner.rewind(checkpoints);
		}
		return followers.get(scanner.tokenStart);
	}

	/** Skims from the current bracket through the one that closes it, if that is there. */
	#skim(scanner: Scanner, notes: boolean, inside: number, ends?: Map<number, number>): boolean {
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
				delimiters.push(scanner.tokenStart, token, before, after, angles, questions);
				angles = 0;
				questions = 0;
			} else {
				const open = delimiters.at(-5);
				before = delimiters.at(-3)!;
				angles = delimiters.at(-2)!;
				questions = delimiters.at(-1)!;
				if (open === Token.TemplateHead && token === Token.CloseBrace) {
					if (scanner.skimTemplate()) {
						before = delimiters.at(-4)!;
						angles = 0;
						questions = 0;
					} else delimiters.length -= 6;
				} else {
					if (!matches(open, token)) return false;
					const start = delimiters.at(-6)!;
					delimiters.length -= 6;
					ends?.set(start, scanner.pos);
					if (notes) this.#note(start, token, scanner.follower(this.#typeFollowers));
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

	#note(from: number, close: Token, follower: Token | undefined): void {
		if (
			follower !== undefined &&
			(close !== Token.CloseParen || follower === Token.EqualsGreaterThan ||
				follower === Token.Colon || follower === Token.OpenBrace)
		)
			this.#followers.set(from, follower);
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
