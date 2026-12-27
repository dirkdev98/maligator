import type { Checkpoints } from "./columns.ts";
import type { Scanner } from "./scanner.ts";
import { isIdentifierOrKeyword, Token } from "./tokens.ts";

/** Probe only the ambiguous cover grammar before the writer publishes any binding uses. */
export class PatternProbe {
	readonly #assigned = new Set<number>();
	readonly #arrows = new Set<number>();
	readonly #delimiters: Array<number> = [];
	#continued: Set<number> | undefined;
	#through = -1;

	arrow(scanner: Scanner, checkpoints: Checkpoints): boolean {
		this.#cover(scanner, checkpoints);
		return this.#arrows.has(scanner.tokenStart);
	}

	iteration(scanner: Scanner, checkpoints: Checkpoints, declaration: boolean): Token {
		scanner.mark(checkpoints);
		try {
			if (declaration) scanner.scan();
			let previous: Token = Token.OpenParen;
			let conditions = 0;
			for (;;) {
				const { token, tokenStart } = scanner;
				if (
					token === Token.Semicolon ||
					token === Token.EndOfFile ||
					token === Token.CloseParen
				)
					return Token.Semicolon;
				if (
					conditions === 0 &&
					(token === Token.In || token === Token.Of) &&
					endsOperand(previous)
				)
					return token;
				if (token === Token.Question) conditions++;
				else if (token === Token.Colon && conditions > 0) conditions--;
				if (
					token === Token.OpenParen ||
					token === Token.OpenBracket ||
					token === Token.OpenBrace ||
					token === Token.TemplateHead
				) {
					this.#scan(scanner, false);
					if (scanner.tokenStart === tokenStart) return Token.Semicolon;
					previous = Token.CloseParen;
					continue;
				}
				if (
					(token === Token.Slash || token === Token.SlashEquals) &&
					!endsOperand(previous)
				)
					scanner.rescanSlash();
				previous = scanner.token;
				scanner.scan();
			}
		} finally {
			scanner.rewind(checkpoints);
		}
	}

	assignment(scanner: Scanner, checkpoints: Checkpoints): boolean {
		this.#cover(scanner, checkpoints);
		return this.#assigned.has(scanner.tokenStart);
	}

	/** A literal followed by an access can be the receiver of an assignment target. */
	continues(scanner: Scanner, checkpoints: Checkpoints): boolean {
		this.#cover(scanner, checkpoints);
		return this.#continued?.has(scanner.tokenStart) ?? false;
	}

	#cover(scanner: Scanner, checkpoints: Checkpoints): void {
		if (scanner.tokenStart < this.#through) return;
		this.#assigned.clear();
		this.#arrows.clear();
		this.#continued?.clear();
		scanner.mark(checkpoints);
		try {
			this.#scan(scanner, true);
			this.#through = scanner.tokenStart;
		} finally {
			scanner.rewind(checkpoints);
		}
	}

	#scan(scanner: Scanner, cover: boolean): void {
		const delimiters = this.#delimiters;
		delimiters.length = 0;
		let previous: Token = Token.OpenParen;
		do {
			let { token } = scanner;
			if (token === Token.EndOfFile) return;
			if (
				(token === Token.Slash || token === Token.SlashEquals) &&
				!endsOperand(previous)
			)
				token = scanner.rescanSlash();
			if (
				token === Token.OpenBrace ||
				token === Token.OpenBracket ||
				token === Token.OpenParen ||
				token === Token.TemplateHead
			) {
				delimiters.push(scanner.tokenStart, token);
			} else if (
				token === Token.CloseBrace ||
				token === Token.CloseBracket ||
				token === Token.CloseParen
			) {
				const open = delimiters.at(-1);
				if (token === Token.CloseBrace && open === Token.TemplateHead) {
					if (scanner.rescanTemplateContinuation() === Token.TemplateTail)
						delimiters.length -= 2;
					token = scanner.token;
				} else {
					if (!matches(open, token)) return;
					delimiters.pop();
					const from = delimiters.pop()!;
					const following = scanner.scan();
					if (cover) {
						if (following === Token.Equals && open !== Token.OpenParen)
							this.#assigned.add(from);
						else if (open !== Token.OpenParen && continuesLiteral(following))
							(this.#continued ??= new Set<number>()).add(from);
						else if (
							following === Token.EqualsGreaterThan &&
							open === Token.OpenParen &&
							!scanner.hasPrecedingLineBreak()
						)
							this.#arrows.add(from);
					}
					previous = token;
					continue;
				}
			}
			previous = token;
			scanner.scan();
		} while (delimiters.length > 0);
	}
}

function continuesLiteral(token: Token): boolean {
	return (
		token === Token.Dot ||
		token === Token.OpenBracket ||
		token === Token.OpenParen ||
		token === Token.QuestionDot ||
		token === Token.NoSubstitutionTemplate ||
		token === Token.TemplateHead ||
		token === Token.Exclamation ||
		token === Token.LessThan ||
		token === Token.LessThanLessThan
	);
}

function matches(open: number | undefined, close: Token): boolean {
	return (
		(open === Token.OpenBrace && close === Token.CloseBrace) ||
		(open === Token.OpenBracket && close === Token.CloseBracket) ||
		(open === Token.OpenParen && close === Token.CloseParen)
	);
}

function endsOperand(token: Token): boolean {
	if (
		token === Token.Return ||
		token === Token.Throw ||
		token === Token.Case ||
		token === Token.In ||
		token === Token.Instanceof ||
		token === Token.Typeof ||
		token === Token.Void ||
		token === Token.Delete ||
		token === Token.New
	)
		return false;
	return (
		isIdentifierOrKeyword(token) ||
		token === Token.PrivateName ||
		(token >= Token.NumericLiteral && token <= Token.NoSubstitutionTemplate) ||

		token === Token.TemplateTail ||
		token === Token.CloseParen ||
		token === Token.CloseBracket ||
		token === Token.CloseBrace ||
		token === Token.PlusPlus ||
		token === Token.MinusMinus
	);
}
