import { scanLiteralTemplateSegment } from "../shared/literal-template-data.ts";
import type { CoreProgramDataTables, CoreSourcePosition } from "./core-store.ts";

// Only Core-owned snapshots are reusable; frozen caller objects can still contain getters.
const immutableCoreData = new WeakSet<object>();

function freezeCoreData<T extends object>(value: T): Readonly<T> {
	const frozen = Object.freeze(value);
	immutableCoreData.add(frozen);
	return frozen;
}

function snapshotCoreArray<T>(
	values: ReadonlyArray<T>,
	snapshotEntry?: (value: T) => T,
): ReadonlyArray<T> {
	if (immutableCoreData.has(values)) return values;
	return freezeCoreData(
		snapshotEntry === undefined ? [...values] : values.map(snapshotEntry),
	);
}

export function decodeCoreString(units: ReadonlyArray<number>): string {
	let text = "";
	for (let offset = 0; offset < units.length; offset += 1024)
		text += String.fromCharCode(...units.slice(offset, offset + 1024));
	return text;
}

export type CoreConstantOccurrence = "first" | "last";
type ConstantSlots = { readonly first: number; last: number };

export interface CoreLiteralTemplateSlot {
	readonly templateOffset: number;
	readonly cacheSlot?: number;
}

export class CoreProgramTables {
	readonly #parent: CoreProgramTables | undefined;
	readonly #stringConstantTexts: WeakMap<ReadonlyArray<number>, string>;
	#stringConstantSlots: Map<string, ConstantSlots> | undefined;
	#bigintConstantSlots: Map<string, ConstantSlots> | undefined;
	#literalTemplates: Map<string, number> | undefined;
	#templateOffsets: Set<number> | undefined;
	#literalPoolSlots: Map<number, number> | undefined;
	#sourcePositions: ReadonlyArray<CoreSourcePosition> | undefined;
	#appendedSourcePositions: Array<CoreSourcePosition> | undefined;
	stringConstants: ReadonlyArray<ReadonlyArray<number>>;
	bigintConstants: ReadonlyArray<bigint>;
	literalTemplateData: ReadonlyArray<number>;
	globalCount: number;

	constructor(data: CoreProgramDataTables, parent?: CoreProgramTables) {
		this.#parent = parent;
		this.#stringConstantTexts =
			parent === undefined ? new WeakMap() : parent.#stringConstantTexts;
		if (parent !== undefined) {
			this.stringConstants = parent.stringConstants;
			this.bigintConstants = parent.bigintConstants;
			this.literalTemplateData = parent.literalTemplateData;
			this.globalCount = parent.globalCount;
		} else {
			this.stringConstants = snapshotCoreArray(data.stringConstants ?? [], (units) =>
				snapshotCoreArray(units),
			);
			this.bigintConstants = snapshotCoreArray(data.bigintConstants ?? []);
			this.literalTemplateData = snapshotCoreArray(data.literalTemplateData ?? []);
			this.#sourcePositions = snapshotCoreArray(data.sourcePositions ?? [], (position) =>
				immutableCoreData.has(position) ? position : freezeCoreData({ ...position }),
			);
			this.globalCount = data.globalCount ?? 0;
			if (!Number.isSafeInteger(this.globalCount) || this.globalCount < 0)
				throw new Error(
					`Core global count must be a non-negative safe integer, received ${this.globalCount}`,
				);
		}
	}

	fork(): CoreProgramTables {
		return new CoreProgramTables({}, this);
	}

	stringConstantText(index: number): string {
		const units = this.stringConstants[index];
		if (units === undefined) throw new Error(`Unknown Core string constant ${index}`);
		const cached = this.#stringConstantTexts.get(units);
		if (cached !== undefined) return cached;
		const text = decodeCoreString(units);
		this.#stringConstantTexts.set(units, text);
		return text;
	}

	stringConstantSlot(
		text: string,
		occurrence: CoreConstantOccurrence,
	): number | undefined {
		if (this.#parent !== undefined) {
			const local = this.#stringConstantSlots?.get(text)?.[occurrence];
			return occurrence === "last"
				? (local ?? this.#parent.stringConstantSlot(text, occurrence))
				: (this.#parent.stringConstantSlot(text, occurrence) ?? local);
		}
		if (this.#stringConstantSlots === undefined) {
			this.#stringConstantSlots = new Map();
			for (let index = 0; index < this.stringConstants.length; index++)
				this.#indexStringConstant(index);
		}
		return this.#stringConstantSlots.get(text)?.[occurrence];
	}

	bigintConstantSlot(
		decimal: string,
		occurrence: CoreConstantOccurrence,
	): number | undefined {
		if (this.#parent !== undefined) {
			const local = this.#bigintConstantSlots?.get(decimal)?.[occurrence];
			return occurrence === "last"
				? (local ?? this.#parent.bigintConstantSlot(decimal, occurrence))
				: (this.#parent.bigintConstantSlot(decimal, occurrence) ?? local);
		}
		if (this.#bigintConstantSlots === undefined) {
			this.#bigintConstantSlots = new Map();
			for (let index = 0; index < this.bigintConstants.length; index++)
				indexConstant(
					this.#bigintConstantSlots,
					String(this.bigintConstants[index]!),
					index,
				);
		}
		return this.#bigintConstantSlots.get(decimal)?.[occurrence];
	}

	#indexStringConstant(index: number): void {
		indexConstant(this.#stringConstantSlots!, this.stringConstantText(index), index);
	}

	#templateOffset(key: string): number | undefined {
		if (this.#parent !== undefined)
			return this.#literalTemplates?.get(key) ?? this.#parent.#templateOffset(key);
		if (this.#literalTemplates === undefined) {
			this.#literalTemplates = new Map();
			for (let offset = 0; offset < this.literalTemplateData.length;) {
				const end = scanLiteralTemplateSegment(
					this.literalTemplateData,
					offset,
					"Core template data",
				).endOffset;
				this.#literalTemplates.set(
					this.literalTemplateData.slice(offset, end).join(","),
					offset,
				);
				offset = end;
			}
		}
		return this.#literalTemplates.get(key);
	}

	#poolSlot(offset: number): number | undefined {
		const own = this.#literalPoolSlots?.get(offset);
		return own === undefined && this.#parent !== undefined
			? this.#parent.#poolSlot(offset)
			: own;
	}

	hasTemplateOffset(offset: number): boolean {
		const start = this.#parent?.literalTemplateData.length ?? 0;
		if (offset < start) return this.#parent!.hasTemplateOffset(offset);
		if (this.#templateOffsets === undefined) {
			this.#templateOffsets = new Set();
			for (let at = start; at < this.literalTemplateData.length;) {
				this.#templateOffsets.add(at);
				at = scanLiteralTemplateSegment(
					this.literalTemplateData,
					at,
					"Core template data",
				).endOffset;
			}
		}
		return this.#templateOffsets.has(offset);
	}

	appendLiteralTemplate(
		data: ReadonlyArray<number>,
		cache: boolean,
	): CoreLiteralTemplateSlot {
		const key = data.join(",");
		let templateOffset = this.#templateOffset(key);
		if (templateOffset === undefined) {
			templateOffset = this.literalTemplateData.length;
			this.literalTemplateData = freezeCoreData([...this.literalTemplateData, ...data]);
			(this.#literalTemplates ??= new Map()).set(key, templateOffset);
			this.#templateOffsets?.add(templateOffset);
		}
		if (!cache) return { templateOffset };
		let cacheSlot = this.#poolSlot(templateOffset);
		if (cacheSlot === undefined) {
			cacheSlot = this.globalCount++;
			(this.#literalPoolSlots ??= new Map()).set(templateOffset, cacheSlot);
		}
		return { templateOffset, cacheSlot };
	}

	appendStringConstants(values: ReadonlyArray<ReadonlyArray<number>>): number {
		const start = this.stringConstants.length;
		this.stringConstants = freezeCoreData([
			...this.stringConstants,
			...values.map((units) => snapshotCoreArray(units)),
		]);
		if (this.#parent !== undefined) this.#stringConstantSlots ??= new Map();
		if (this.#stringConstantSlots !== undefined) {
			for (let index = start; index < this.stringConstants.length; index++)
				this.#indexStringConstant(index);
		}
		return start;
	}

	appendBigintConstants(values: ReadonlyArray<bigint>): number {
		const start = this.bigintConstants.length;
		this.bigintConstants = freezeCoreData([...this.bigintConstants, ...values]);
		if (this.#parent !== undefined) this.#bigintConstantSlots ??= new Map();
		if (this.#bigintConstantSlots !== undefined) {
			for (const [offset, value] of values.entries())
				indexConstant(this.#bigintConstantSlots, String(value), start + offset);
		}
		return start;
	}

	get sourcePositions(): ReadonlyArray<CoreSourcePosition> {
		if (this.#sourcePositions !== undefined) return this.#sourcePositions;
		if (this.#appendedSourcePositions === undefined) return this.#parent!.sourcePositions;
		return (this.#sourcePositions = freezeCoreData(
			this.#appendedSourcePositions.slice(),
		));
	}

	get sourcePositionCount(): number {
		return (
			this.#appendedSourcePositions?.length ??
			this.#sourcePositions?.length ??
			this.#parent!.sourcePositionCount
		);
	}

	sourcePositionAt(index: number): CoreSourcePosition | undefined {
		const table = this.#appendedSourcePositions ?? this.#sourcePositions;
		return table === undefined ? this.#parent!.sourcePositionAt(index) : table[index];
	}

	appendSourcePositions(positions: ReadonlyArray<CoreSourcePosition>): number {
		// Own the mutable table without altering any published reader snapshots.
		const table = (this.#appendedSourcePositions ??= [...this.sourcePositions]);
		const start = table.length;
		for (const position of positions.map((position) =>
			immutableCoreData.has(position) ? position : freezeCoreData({ ...position }),
		))
			table.push(position);
		this.#sourcePositions = undefined;
		return start;
	}

	/** Installs a validated fork without retaining it or extending the lookup chain. */
	publish(fork: CoreProgramTables): void {
		this.stringConstants = fork.stringConstants;
		this.bigintConstants = fork.bigintConstants;
		this.literalTemplateData = fork.literalTemplateData;
		this.globalCount = fork.globalCount;
		if (fork.#appendedSourcePositions !== undefined) {
			this.#appendedSourcePositions = fork.#appendedSourcePositions;
			this.#sourcePositions = fork.#sourcePositions;
		}
		publishConstantSlots(this.#stringConstantSlots, fork.#stringConstantSlots);
		publishConstantSlots(this.#bigintConstantSlots, fork.#bigintConstantSlots);
		if (fork.#literalTemplates !== undefined) {
			this.#literalTemplates ??= new Map();
			for (const [key, offset] of fork.#literalTemplates) {
				this.#literalTemplates.set(key, offset);
				this.#templateOffsets?.add(offset);
			}
		}
		if (fork.#literalPoolSlots !== undefined) {
			this.#literalPoolSlots ??= new Map();
			for (const [offset, slot] of fork.#literalPoolSlots)
				this.#literalPoolSlots.set(offset, slot);
		}
	}
}

function indexConstant(
	slotsByValue: Map<string, ConstantSlots>,
	key: string,
	index: number,
) {
	const slots = slotsByValue.get(key);
	if (slots === undefined) slotsByValue.set(key, { first: index, last: index });
	else slots.last = index;
}

function publishConstantSlots(
	owner: Map<string, ConstantSlots> | undefined,
	appended: ReadonlyMap<string, ConstantSlots> | undefined,
): void {
	if (owner === undefined || appended === undefined) return;
	for (const [key, slots] of appended) {
		const previous = owner.get(key);
		if (previous === undefined) owner.set(key, slots);
		else previous.last = slots.last;
	}
}
