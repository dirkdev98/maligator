import { residentBytes } from "../compiler/frontend/resident.ts";
import type { ResidentModule } from "../compiler/frontend/resident.ts";

/** What a participant keeps of the modules it parsed, over all of them. */
const RETAINED_BYTES = 64 * 1024 * 1024;
/**
 * How many texts one table of names can have names of. Nearly every name is a slice of the text
 * it was first in, and an engine keeps all of that text for it.
 */
const TEXTS_PER_TABLE = 16;
const BYTES_PER_UNIT = 2;

/** An accepted version of a module that a later one can take functions from. */
export interface EarlierVersion {
	readonly module: ResidentModule;
	/**
	 * Whether some of its functions may have come from storage, by way of the versions before it.
	 * Nothing checked what is in those, as they were taken over without a look at that.
	 */
	readonly isRestored: boolean;
}

interface Held {
	readonly version: EarlierVersion;
	readonly bytes: number;
	/** How many names there were when `texts` was counted. */
	names: number;
	/** How many other texts the names may hold on to, also of versions that were rejected. */
	texts: number;
}

/**
 * The last accepted version of each module that a participant parsed, for the next version to take
 * functions from. A version stays between builds, unlike the analyzed module, and holds none of
 * that: only text and bodies. It doesn't matter which version it is, or of which build, as the
 * parser compares the text of what it takes.
 */
export class ResidentSources {
	/** The one that was used last comes last. */
	readonly #held = new Map<string, Held>();
	readonly #limit: number;
	#bytes = 0;

	constructor(limit = RETAINED_BYTES) {
		this.#limit = limit;
	}

	/** How much memory the versions hold on to. */
	get bytes(): number {
		return this.#bytes;
	}

	/** The version to parse the next one with, which adds the names of that to the same table. */
	get(moduleId: string): EarlierVersion | undefined {
		const held = this.#held.get(moduleId);
		if (held === undefined) return undefined;
		countTexts(held);
		if (held.texts < TEXTS_PER_TABLE) return held.version;
		this.drop(moduleId);
		return undefined;
	}

	/** Keeps an accepted version in place of the one before it, and drops others that don't fit. */
	keep(moduleId: string, version: EarlierVersion): void {
		const { text, parsed } = version.module;
		const before = this.#held.get(moduleId);
		let texts = 0;
		if (before?.version.module.parsed.names === parsed.names) {
			countTexts(before);
			({ texts } = before);
		}
		this.drop(moduleId);
		const bytes = residentBytes(version.module) + texts * BYTES_PER_UNIT * text.length;
		if (bytes > this.#limit) return;
		this.#held.set(moduleId, { version, bytes, names: parsed.names.size, texts });
		this.#bytes += bytes;
		for (const oldest of this.#held.keys()) {
			if (this.#bytes <= this.#limit) break;
			this.drop(oldest);
		}
	}

	drop(moduleId: string): void {
		const held = this.#held.get(moduleId);
		if (held === undefined) return;
		this.#held.delete(moduleId);
		this.#bytes -= held.bytes;
	}
}

function countTexts(held: Held): void {
	const { size } = held.version.module.parsed.names;
	if (size === held.names) return;
	held.names = size;
	held.texts++;
}
