import type { Checkpoints } from "./columns.ts";
import { Before } from "./scanner.ts";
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
	/** Where the last look for those ended. */
	#through = -1;
	/** Per open bracket or template: where it starts, and its token. */
	readonly #delimiters: Array<number> = [];
	#ends: Map<number, number> | undefined;
	#endsThrough = -1;

	readonly #typeFollowers: boolean;

	constructor(typeFollowers = false) {
		this.#typeFollowers = typeFollowers;
	}

	afterParen(scanner: Scanner, checkpoints: Checkpoints): Token | undefined {
		return this.#follower(scanner, checkpoints);
	}

	/** Advances a marked scanner past a bracketed type or binding before the mark is rewound. */
	skipBrackets(scanner: Scanner): boolean {
		const ends = (this.#ends ??= new Map<number, number>());
		const known = ends.get(scanner.tokenStart);
		if (known !== undefined) scanner.pos = known;
		else if (scanner.tokenStart >= this.#endsThrough) {
			ends.clear();
			if (!this.#skim(scanner, false, ends)) return false;
			this.#endsThrough = scanner.pos;
		} else if (!this.#skim(scanner, false)) return false;
		scanner.scan();
		return true;
	}

	arrow(scanner: Scanner, checkpoints: Checkpoints): boolean {
		return this.#follower(scanner, checkpoints) === Token.EqualsGreaterThan;
	}

	assignment(scanner: Scanner, checkpoints: Checkpoints): boolean {
		return this.#follower(scanner, checkpoints) === Token.Equals;
	}

	/** A literal followed by an access can be the receiver of an assignment target. */
	continues(scanner: Scanner, checkpoints: Checkpoints): boolean {
		return this.#follower(scanner, checkpoints) === Token.Dot;
	}

	/**
	 * Whether the head of a loop, whose first token is the current one, is that of a `for in`, of
	 * a `for of`, or of neither, which is `Token.Semicolon`.
	 */
	iteration(scanner: Scanner, checkpoints: Checkpoints, declaration: boolean): Token {
		scanner.mark(checkpoints);
		// The word that starts a declaration is no value for an operator to follow.
		if (!declaration) scanner.pos = scanner.tokenStart;
		const iteration = this.#iteration(scanner);
		scanner.rewind(checkpoints);
		return iteration;
	}

	#iteration(scanner: Scanner): Token {
		let before: number = Before.operator;
		let conditions = 0;
		for (;;) {
			const token = scanner.skim(before, true);
			before = Before.operator;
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
					before = token === Token.TemplateHead ? Before.literal : scanner.tokenStart;
					if (!this.#skim(scanner, false)) return Token.Semicolon;
					break;
				default:
					return Token.Semicolon;
			}
		}
	}

	#follower(scanner: Scanner, checkpoints: Checkpoints): Token | undefined {
		const followers = this.#followers;
		if (scanner.tokenStart >= this.#through) {
			// Clearing makes another table, also if there is nothing in this one.
			if (followers.size > 0) followers.clear();
			scanner.mark(checkpoints);
			this.#skim(scanner, true);
			this.#through = scanner.pos;
			scanner.rewind(checkpoints);
		}
		return followers.get(scanner.tokenStart);
	}

	/** Skims from the current bracket through the one that closes it, if that is there. */
	#skim(scanner: Scanner, notes: boolean, ends?: Map<number, number>): boolean {
		const delimiters = this.#delimiters;
		delimiters.length = 0;
		let { token } = scanner;
		for (;;) {
			let before: number = Before.operator;
			if (
				token === Token.OpenBrace ||
				token === Token.OpenBracket ||
				token === Token.OpenParen ||
				token === Token.TemplateHead
			) {
				delimiters.push(scanner.tokenStart, token);
			} else {
				const open = delimiters.at(-1);
				if (open === Token.TemplateHead && token === Token.CloseBrace) {
					if (!scanner.skimTemplate()) {
						before = Before.literal;
						delimiters.length -= 2;
					}
				} else {
					if (!matches(open, token)) return false;
					before = delimiters.at(-2)!;
					delimiters.length -= 2;
					ends?.set(before, scanner.pos);
					if (notes) this.#note(before, token, scanner.follower(this.#typeFollowers));
				}
				if (delimiters.length === 0) return true;
			}
			token = scanner.skim(before, false);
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
