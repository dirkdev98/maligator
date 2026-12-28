function blank(source: string, start: number, end: number): string {
	let text = "";
	let keep = start;
	for (let at = start; at < end; at++) {
		const ch = source.charCodeAt(at);
		if (
			ch === 32 ||
			(ch >= 9 && ch <= 13) ||
			ch === 0xa0 ||
			ch === 0x1680 ||
			(ch >= 0x2000 && ch <= 0x200a) ||
			ch === 0x2028 ||
			ch === 0x2029 ||
			ch === 0x202f ||
			ch === 0x205f ||
			ch === 0x3000 ||
			ch === 0xfeff
		)
			continue;
		text += source.slice(keep, at);
		if (ch < 0x80) text += " ";
		else if (ch < 0x800) text += "\u00a0";
		else if (
			ch >= 0xd800 &&
			ch <= 0xdbff &&
			at + 1 < end &&
			source.charCodeAt(at + 1) >= 0xdc00 &&
			source.charCodeAt(at + 1) <= 0xdfff
		) {
			text += " \ufeff";
			at++;
		} else text += "\u2002";
		keep = at + 1;
	}
	return keep === start ? source.slice(start, end) : text + source.slice(keep, end);
}

interface TypeEditColumns {
	readonly ranges: ReadonlyArray<number>;
	/** Where the last token before each range ends, for one that comes after a value. */
	readonly before: ReadonlyArray<number>;
	readonly replacements: ReadonlyArray<string | undefined>;
}

/** Original-offset ranges and their optional ASCII replacement, stored only on TS inputs. */
export class TypeEdits {
	readonly #ranges: Array<number> = [];
	readonly #before: Array<number> = [];
	readonly #replacements: Array<string | undefined> = [];
	/** How many edits there were where a line break ended the value of a field, or -1. */
	#sinceValue = -1;

	get length(): number {
		return this.#replacements.length;
	}

	get columns(): TypeEditColumns {
		return {
			ranges: this.#ranges,
			before: this.#before,
			replacements: this.#replacements,
		};
	}

	static of({ ranges, before, replacements }: TypeEditColumns): TypeEdits {
		const edits = new TypeEdits();
		for (let index = 0; index < replacements.length; index++)
			edits.add(
				ranges[index * 2]!,
				ranges[index * 2 + 1]!,
				replacements[index],
				before[index],
			);
		return edits;
	}

	add(start: number, end: number, replacement?: string, before = start): void {
		if (start === end && replacement === undefined) return;
		this.#ranges.push(start, end);
		this.#before.push(before);
		this.#replacements.push(replacement);
	}

	/** Where a value that ends at `end` ends without the types that it ends with. */
	endWithout(end: number): number {
		const ranges = this.#ranges;
		for (let index = this.length - 1; ranges[index * 2 + 1] === end; index--) {
			// A type can leave a semicolon.
			const { length } = this.#replacements[index] ?? "";
			if (length > 0) return ranges[index * 2]! + length;
			end = this.#before[index]!;
		}
		return end;
	}

	/** Whether the last edit is that of all code from `start` to `end`, which leaves nothing. */
	erases(start: number, end: number): boolean {
		return (
			this.#ranges.at(-2) === start &&
			this.#ranges.at(-1) === end &&
			this.#replacements.at(-1) === undefined
		);
	}

	/** Says that a line break ended the value of a field. */
	endValue(): void {
		this.#sinceValue = this.length;
	}

	/**
	 * Says that a member starts which stays. A value ahead of it could go on with that if it
	 * `continues` one, now that no type is between them. The first of those leaves a semicolon then.
	 */
	startMember(continues: boolean): void {
		const from = this.#sinceValue;
		this.#sinceValue = -1;
		if (from < 0 || from === this.length || !continues) return;
		const ranges = this.#ranges;
		let first = from;
		for (let index = from + 1; index < this.length; index++) {
			const later = ranges[index * 2]! - ranges[first * 2]!;
			if (later < 0 || (later === 0 && ranges[index * 2 + 1]! >= ranges[first * 2 + 1]!))
				first = index;
		}
		this.#replacements[first] ??= ";";
	}

	rewind(length: number): void {
		this.#ranges.length = length * 2;
		this.#before.length = length;
		this.#replacements.length = length;
	}

	render(source: string): string {
		return this.erase(source).text;
	}

	erase(source: string): ErasedText {
		const ranges = this.#ranges;
		const order = this.#replacements.map((_, index) => index);
		// A declaration can be found to have no runtime body after its inner edits.
		order.sort((a, b) => {
			const start = ranges[a * 2]!;
			const offset = start - ranges[b * 2]!;
			if (offset !== 0) return offset;
			const aEnd = ranges[a * 2 + 1]!;
			const bEnd = ranges[b * 2 + 1]!;
			if (aEnd === start && bEnd !== start) return -1;
			if (bEnd === start && aEnd !== start) return 1;
			return bEnd - aEnd || (aEnd === start ? a - b : b - a);
		});
		let at = 0;
		let result = "";
		const added: Array<number> = [];
		for (const i of order) {
			const start = ranges[i * 2]!;
			const end = ranges[i * 2 + 1]!;
			if (start < at) continue;
			const replacement = this.#replacements[i] ?? "";
			result +=
				source.slice(at, start) +
				replacement +
				blank(source, Math.min(end, start + replacement.length), end);
			if (replacement.length > end - start) added.push(start, result.length - end);
			at = end;
		}
		return new ErasedText(
			at === 0 && result === "" ? source : result + source.slice(at),
			added,
		);
	}
}

/** What is left of a source without its types. */
export class ErasedText {
	readonly text: string;
	/** Where an edit left more than it took, and how much more there is of the text from there on. */
	readonly #added: ReadonlyArray<number>;

	constructor(text: string, added: ReadonlyArray<number> = []) {
		this.text = text;
		this.#added = added;
	}

	/** The code that was from `start` to `end` in the source. */
	slice(start: number, end: number): string {
		return this.text.slice(this.#offsetOf(start), this.#offsetOf(end));
	}

	#offsetOf(at: number): number {
		const added = this.#added;
		let low = 0;
		let high = added.length / 2;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (added[2 * middle]! < at) low = middle + 1;
			else high = middle;
		}
		return low === 0 ? at : at + added[2 * low - 1]!;
	}
}
