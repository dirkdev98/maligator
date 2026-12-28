import type { FunctionHir } from "./hir.ts";
import type { ResidentModule } from "./resident.ts";
import { Scanner } from "./scanner.ts";
import type { Token } from "./tokens.ts";

/**
 * What traced parses did, with the work on functions that didn't change apart from that on those
 * that did. A function that is taken over is one body, whatever is in it.
 */
export interface ParseWork {
	/** UTF-16 code units that the scanner read, each time that it read them. */
	scannedUnits: number;
	tokens: number;
	/** Functions whose source was read, also those in others. */
	parsedBodies: number;
	/** Functions taken over from an earlier parse, without a look at their source. */
	reusedBodies: number;
	/** UTF-16 code units of those, which no token was made of. */
	skippedUnits: number;
	/** Reused functions that were lowered again, as a name in them stands for something else. */
	reboundBodies: number;
	/** Functions of an earlier parse that came back from storage, wanted or not. */
	restoredBodies: number;
	/** Versions of a module that went into the store, after the reply of the job that parsed them. */
	savedVersions: number;
	/** The bytes that those added to the store. */
	savedBytes: number;
	/** Versions that couldn't be stored, so that a later process parses their module whole. */
	unsavedVersions: number;
}

export function noParseWork(): ParseWork {
	return {
		scannedUnits: 0,
		tokens: 0,
		parsedBodies: 0,
		reusedBodies: 0,
		skippedUnits: 0,
		reboundBodies: 0,
		restoredBodies: 0,
		savedVersions: 0,
		savedBytes: 0,
		unsavedVersions: 0,
	};
}

/** Adds what another parse did to `total`. */
export function addParseWork(total: ParseWork, work: Readonly<ParseWork>): void {
	for (const key of Object.keys(total) as Array<keyof ParseWork>) total[key] += work[key];
}

/** How many of the functions `lowered` have the body that they had in `before`. */
export function reboundAmong(
	before: ResidentModule,
	lowered: Iterable<FunctionHir>,
): number {
	const { functions, program } = before.parsed;
	const bodies = new Set([...functions, ...program.functions].map(({ body }) => body));
	let rebound = 0;
	for (const { body } of lowered) if (bodies.has(body)) rebound++;
	return rebound;
}

/** Counts for a traced parse, so that no other one pays for it per token. */
export class CountingScanner extends Scanner {
	readonly #work: ParseWork;

	constructor(
		text: string,
		options: ConstructorParameters<typeof Scanner>[1],
		work: ParseWork,
	) {
		super(text, options);
		this.#work = work;
	}

	override scan(): Token {
		this.#work.tokens++;
		return this.#counted(() => super.scan());
	}

	override rescanGreaterThan(): Token {
		return this.#counted(() => super.rescanGreaterThan());
	}

	override rescanLessThan(): Token {
		return this.#counted(() => super.rescanLessThan());
	}

	override rescanSlash(): Token {
		return this.#counted(() => super.rescanSlash());
	}

	override rescanTemplateContinuation(): Token {
		return this.#counted(() => super.rescanTemplateContinuation());
	}

	override skim(before: number, head: boolean, angles = 0, questions = 0): Token {
		return this.#counted(() => super.skim(before, head, angles, questions));
	}

	override skimTemplate(): boolean {
		return this.#counted(() => super.skimTemplate());
	}

	override opens(): number {
		return this.#counted(() => super.opens());
	}

	override opensGroup(): boolean {
		return this.#counted(() => super.opensGroup());
	}

	#counted<T>(read: () => T): T {
		const from = this.pos;
		const result = read();
		// Rescanning `<<` as `<` only gives units back that were read before.
		this.#work.scannedUnits += Math.max(0, this.pos - from);
		return result;
	}
}
