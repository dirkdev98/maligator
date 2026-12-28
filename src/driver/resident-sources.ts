import type { FamilyReuseWork } from "../compiler/frontend/family-store.ts";
import { residentBytes } from "../compiler/frontend/resident.ts";
import type { ResidentModule } from "../compiler/frontend/resident.ts";

/** What a participant keeps of the modules it parsed, over all of them. */
const RETAINED_BYTES = 64 * 1024 * 1024;
/**
 * How many texts one table of names can have names of, also of those that came with it from the
 * store. Nothing takes a name out that later versions no longer have, and nearly every name is a
 * slice of the text it was first in, which an engine keeps all of for it.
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
	/** The key that the store has it under, once that was asked to. */
	readonly storedAs?: string;
	/** How many other texts its table has names of. */
	readonly texts?: number;
}

/** Whether a table with names of `texts` texts is one for the next version to do without. */
export function isCrowded(texts: number): boolean {
	return texts >= TEXTS_PER_TABLE;
}

/** What has to become of an accepted version. */
export interface Retention {
	readonly traceGeneration?: number;
	/** Accepted ranges of participant generations, inclusive. */
	readonly acceptedFamilies?: ReadonlyArray<readonly [number, number]>;
	/** Whether it stays in memory for the next build of the session. */
	readonly keep?: boolean;
	/** The key to store it under. */
	readonly store?: string;
}

interface Held {
	readonly traceGeneration?: number;
	version: EarlierVersion;
	/** Whether it stays when the store has it. */
	readonly isKept: boolean;
	bytes: number;
	/** How many names there were when `texts` was counted. */
	names: number;
	/** How many other texts have names in the table, also of versions that were rejected. */
	texts: number;
	/** How many code units those have that the names may be slices of. */
	units: number;
	/** Whether some names are of its own text, which the next version then has to count. */
	readonly gaveNames: boolean;
}

/**
 * The last accepted version of each module that a participant parsed, for the next version to take
 * functions from, with the families it can take over. It stays between builds, unlike the analyzed
 * module. It doesn't matter which version it is, or of which build, as the parser compares the text
 * of what it takes and lowering compares what each family depends on.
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
	get(
		moduleId: string,
		accepted?: Retention["acceptedFamilies"],
		work?: FamilyReuseWork,
	): EarlierVersion | undefined {
		const held = this.#held.get(moduleId);
		if (held === undefined) return undefined;
		const { names } = held.version.module.parsed;
		if (names.size !== held.names) {
			// A version that nobody accepted left them, whose text is about as long.
			held.names = names.size;
			held.texts++;
			held.units += held.version.module.text.length;
			this.#bytes -= held.bytes;
			this.#bytes += held.bytes = bytesOf(held);
		}
		const texts = held.texts + Number(held.gaveNames);
		if (!isCrowded(held.texts) && held.bytes <= this.#limit) {
			// Now it was used last, so the others make room for it first.
			this.#held.delete(moduleId);
			this.#held.set(moduleId, held);
			this.#makeRoom(work);
			const { module } = held.version;
			const allowed =
				held.traceGeneration === undefined ||
				accepted === undefined ||
				accepted.some(
					([first, last]) =>
						held.traceGeneration! >= first && held.traceGeneration! <= last,
				);
			if (allowed || module.families === undefined) return { ...held.version, texts };
			const { families: _discarded, ...parsedVersion } = module;
			return { ...held.version, module: parsedVersion, texts };
		}
		this.drop(moduleId, work);
		return undefined;
	}

	/** Takes an accepted version in place of the one before it, and drops others that don't fit. */
	keep(
		moduleId: string,
		version: EarlierVersion,
		{ keep, store, traceGeneration }: Retention,
		work?: FamilyReuseWork,
	): void {
		const isUnsaved = store !== undefined && version.storedAs !== store;
		if (!keep && !isUnsaved) return;
		const { module } = version;
		if (!keep && module.families !== undefined) {
			const { families: _discarded, ...parsedVersion } = module;
			version = { ...version, module: parsedVersion };
		}
		const { size } = module.parsed.names;
		const before = this.#held.get(moduleId);
		const isSameTable =
			before?.version.module.parsed.names === version.module.parsed.names;
		this.drop(moduleId);
		const held: Held = {
			version,
			traceGeneration,
			isKept: keep === true,
			bytes: 0,
			names: size,
			texts: isSameTable ? before.texts + Number(before.gaveNames) : (version.texts ?? 0),
			units: isSameTable
				? before.units + (before.gaveNames ? before.version.module.text.length : 0)
				: 0,
			gaveNames: !isSameTable || size !== before.names,
		};
		const { families, ...parsedVersion } = version.module;
		held.bytes = residentBytes(parsedVersion) + BYTES_PER_UNIT * held.units;
		if (families !== undefined) {
			const before = families.families;
			families.fit(this.#limit - held.bytes);
			held.bytes += families.bytes;
			if (work !== undefined) {
				work.evictions += before - families.families;
				work.retainedBytes += families.bytes;
			}
		}
		if (held.bytes > this.#limit) return;
		this.#held.set(moduleId, held);
		if (isUnsaved) this.#unsaved.set(moduleId, store);
		this.#bytes += held.bytes;
		this.#makeRoom(work);
	}

	#makeRoom(work: FamilyReuseWork | undefined): void {
		for (const oldest of this.#held.keys()) {
			if (this.#bytes <= this.#limit) break;
			this.drop(oldest, work);
		}
	}

	/**
	 * The next version that the store doesn't have, with how many texts have names in its table.
	 * From now on it counts as one that the store has.
	 */
	takeUnsaved():
		| {
				readonly key: string;
				readonly module: ResidentModule;
				readonly texts: number;
				readonly traceGeneration?: number;
		  }
		| undefined {
		for (const [moduleId, key] of this.#unsaved) {
			this.#unsaved.delete(moduleId);
			const held = this.#held.get(moduleId)!;
			if (held.isKept) held.version = { ...held.version, storedAs: key };
			else this.drop(moduleId);
			return {
				key,
				module: held.version.module,
				traceGeneration: held.traceGeneration,
				texts: held.texts + Number(held.gaveNames),
			};
		}
		return undefined;
	}

	drop(moduleId: string, work?: FamilyReuseWork): void {
		const held = this.#held.get(moduleId);
		if (held === undefined) return;
		this.#held.delete(moduleId);
		this.#unsaved.delete(moduleId);
		this.#bytes -= held.bytes;
		if (work !== undefined) work.evictions += held.version.module.families?.families ?? 0;
	}
}

function bytesOf({ version, units }: Held): number {
	return residentBytes(version.module) + BYTES_PER_UNIT * units;
}
