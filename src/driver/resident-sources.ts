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
/**
 * What a version takes for each code unit of its text, nearly always at most, with that text. A
 * job that only leaves one for the store goes by this: counting it means a look at each name.
 */
const UNSAVED_BYTES_PER_UNIT = 5;

/** An accepted version of a module that a later one can take functions from. */
export interface EarlierVersion {
	readonly module: ResidentModule;
	/**
	 * Whether some of its functions may have come from storage, by way of the versions before it.
	 * Nothing checked what is in those, as they were taken over without a look at that.
	 */
	readonly isRestored: boolean;
	/** The key that the store has it under, once that was asked to. */
	readonly storedAs?: string;
}

/** What has to become of an accepted version. */
export interface Retention {
	/** Whether it stays in memory for the next build of the session. */
	readonly keep?: boolean;
	/** The key to store it under. */
	readonly store?: string;
}

interface Held {
	version: EarlierVersion;
	/** Whether it stays when the store has it. */
	readonly isKept: boolean;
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
 *
 * It also has the versions that the store doesn't have yet. One that is dropped before that is
 * lost, which costs a whole parse of its module at the next edit.
 */
export class ResidentSources {
	/** The one that was used last comes last. */
	readonly #held = new Map<string, Held>();
	/** The modules whose version isn't in the store, with the key for it. */
	readonly #unsaved = new Map<string, string>();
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

	/** Takes an accepted version in place of the one before it, and drops others that don't fit. */
	keep(moduleId: string, version: EarlierVersion, { keep, store }: Retention): void {
		const isUnsaved = store !== undefined && version.storedAs !== store;
		if (!keep && !isUnsaved) return;
		const { text, parsed } = version.module;
		const before = this.#held.get(moduleId);
		let texts = 0;
		if (before?.version.module.parsed.names === parsed.names) {
			countTexts(before);
			({ texts } = before);
		}
		this.drop(moduleId);
		const bytes = keep
			? residentBytes(version.module) + texts * BYTES_PER_UNIT * text.length
			: UNSAVED_BYTES_PER_UNIT * text.length;
		if (bytes > this.#limit) return;
		const isKept = keep === true;
		this.#held.set(moduleId, { version, isKept, bytes, names: parsed.names.size, texts });
		if (isUnsaved) this.#unsaved.set(moduleId, store);
		this.#bytes += bytes;
		for (const oldest of this.#held.keys()) {
			if (this.#bytes <= this.#limit) break;
			this.drop(oldest);
		}
	}

	/** The next version that the store doesn't have. From now on it counts as one that it has. */
	takeUnsaved(): { readonly key: string; readonly module: ResidentModule } | undefined {
		for (const [moduleId, key] of this.#unsaved) {
			this.#unsaved.delete(moduleId);
			const held = this.#held.get(moduleId)!;
			if (held.isKept) held.version = { ...held.version, storedAs: key };
			else this.drop(moduleId);
			return { key, module: held.version.module };
		}
		return undefined;
	}

	drop(moduleId: string): void {
		const held = this.#held.get(moduleId);
		if (held === undefined) return;
		this.#held.delete(moduleId);
		this.#unsaved.delete(moduleId);
		this.#bytes -= held.bytes;
	}
}

function countTexts(held: Held): void {
	const { size } = held.version.module.parsed.names;
	if (size === held.names) return;
	held.names = size;
	held.texts++;
}
