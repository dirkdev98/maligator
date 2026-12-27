/**
 * Why a source has no HIR:
 *
 * - `syntax`: ECMAScript rejects the text, for its grammar or for an early error. Never for
 *   valid code, and within syntax that the frontend implements never anything else.
 * - `unsupported`: the parser stopped at syntax, or found a lookup, that it doesn't implement
 *   yet. That says nothing about whether the text is valid, before or after that place.
 * - `limit`: the text goes past what the encoding or the call stack holds, valid or not.
 */
export type RejectionKind = "syntax" | "unsupported" | "limit";

export class Rejection extends Error {
	readonly kind: RejectionKind;
	/** The UTF-16 offsets in the source of what is rejected. */
	readonly start: number;
	readonly end: number;
	/**
	 * Whether the grammar of types rejects it, and not that of JavaScript. A build reports such
	 * a file as one that it can't erase, also if only a dynamic import loads it.
	 */
	readonly inTypes: boolean;

	constructor(
		kind: RejectionKind,
		message: string,
		start: number,
		end: number,
		inTypes = false,
	) {
		super(message);
		this.name = "Rejection";
		this.kind = kind;
		this.start = start;
		this.end = end;
		this.inTypes = inTypes;
	}
}
