import { scanLiteralTemplateSegment } from "../shared/literal-template-data.ts";
import { StaticDescriptionInterner } from "../shared/static-values.ts";
import type { StaticDescription, StaticDescriptionId } from "../shared/static-values.ts";
import type { CoreFunctionId } from "./core-ir.ts";
import type {
	CoreLiteralTemplateSlot,
	CoreProgramTables,
} from "./core-program-tables.ts";
import type {
	CoreChangeDomain,
	CoreProgramChangeDomain,
	CoreProgramFlowDomainMask,
	CoreSourcePosition,
} from "./core-store.ts";

type StringOccurrence = "first" | "last";

interface FunctionChange {
	readonly kind: "function-change";
	readonly functionId: CoreFunctionId;
	readonly domains: ReadonlyArray<CoreChangeDomain>;
	readonly mask: CoreProgramFlowDomainMask;
}

interface ProgramVersionChange {
	readonly kind: "program-versions";
	readonly domains: ReadonlyArray<CoreProgramChangeDomain>;
}

type Operation =
	| FunctionChange
	| ProgramVersionChange
	| {
			readonly kind: "strings";
			readonly start: number;
			readonly values: ReadonlyArray<ReadonlyArray<number>>;
	  }
	| {
			readonly kind: "bigints";
			readonly start: number;
			readonly values: ReadonlyArray<bigint>;
	  }
	| {
			readonly kind: "positions";
			readonly start: number;
			readonly values: ReadonlyArray<CoreSourcePosition>;
	  }
	| {
			readonly kind: "template";
			readonly words: ReadonlyArray<number>;
			readonly cache: boolean;
			readonly slot: CoreLiteralTemplateSlot;
	  }
	| {
			readonly kind: "description";
			readonly id: StaticDescriptionId;
			readonly value: StaticDescription;
	  }
	| {
			readonly kind: "string-slot";
			readonly text: string;
			readonly occurrence: StringOccurrence;
			readonly slot: number | undefined;
	  }
	| {
			readonly kind: "bigint-slot";
			readonly decimal: string;
			readonly slot: number | undefined;
	  };

export function checkCorePrimaryTableIndex(
	index: unknown,
	length: number,
	table: string,
): number {
	if (
		typeof index !== "number" ||
		!Number.isSafeInteger(index) ||
		index < 0 ||
		index >= length
	)
		throw new Error(`Invalid Core primary ${table} index ${String(index)}`);
	return index;
}

interface CorePrimaryPreparedWrites {
	readonly tables: CoreProgramTables | undefined;
	readonly descriptions: StaticDescriptionInterner | undefined;
	readonly changes: ReadonlyArray<FunctionChange | ProgramVersionChange>;
}

/**
 * The serial table prefix is readable throughout a turn. Within each table, IDs after
 * that prefix stand for this turn's appends. Ordinary Core code can still index arrays,
 * pack IDs in template words and compare the IDs it has seen.
 */
export class CorePrimaryProgramWrites {
	readonly #baseTables: CoreProgramTables;
	readonly #baseDescriptions: StaticDescriptionInterner | undefined;
	readonly #now: (() => number) | undefined;
	readonly #operations: Array<Operation> = [];
	readonly #journal: Array<FunctionChange> = [];
	readonly #counts = new Map<string, number>();
	readonly #programVersions: Partial<Record<CoreProgramChangeDomain, number>> = {};
	readonly #functionVersions: Partial<Record<CoreChangeDomain, number>> = {};
	#tables: CoreProgramTables | undefined;
	#descriptions: StaticDescriptionInterner | undefined;
	#stageNs = 0;

	constructor(
		tables: CoreProgramTables,
		descriptions: StaticDescriptionInterner | undefined,
		now?: () => number,
	) {
		this.#baseTables = tables;
		this.#baseDescriptions = descriptions;
		this.#now = now;
	}

	get tables(): CoreProgramTables {
		return this.#tables ?? this.#baseTables;
	}

	get descriptions(): StaticDescriptionInterner {
		return (this.#descriptions ??= new StaticDescriptionInterner(
			this.#baseDescriptions,
			(id, value, elapsedNs) => {
				this.#operations.push({ kind: "description", id, value });
				this.#count("append:static-descriptions");
				this.#stageNs += elapsedNs;
			},
			this.#now,
		));
	}

	get descriptionCount(): number {
		return (this.#descriptions ?? this.#baseDescriptions)?.size ?? 0;
	}

	get stageNs(): number {
		return this.#stageNs;
	}

	get counts(): ReadonlyMap<string, number> {
		return this.#counts;
	}

	get journal(): ReadonlyArray<FunctionChange> {
		return this.#journal;
	}

	#count(kind: string): void {
		if (this.#now !== undefined)
			this.#counts.set(kind, (this.#counts.get(kind) ?? 0) + 1);
	}

	#record(operation: Operation, startedAt: number | undefined): void {
		this.#operations.push(operation);
		if (startedAt !== undefined) this.#stageNs += this.#now!() - startedAt;
	}

	programVersion(domain: CoreProgramChangeDomain): number {
		return this.#programVersions[domain] ?? 0;
	}

	functionVersion(domain: CoreChangeDomain): number {
		return this.#functionVersions[domain] ?? 0;
	}

	recordFunctionChange(
		functionId: CoreFunctionId,
		domains: ReadonlySet<CoreChangeDomain>,
		mask: CoreProgramFlowDomainMask,
	): void {
		const startedAt = this.#now?.();
		const change: FunctionChange = {
			kind: "function-change",
			functionId,
			domains: [...domains],
			mask,
		};
		for (const domain of change.domains)
			this.#functionVersions[domain] = this.functionVersion(domain) + 1;
		this.#journal.push(change);
		this.#count("function-journal");
		this.#record(change, startedAt);
	}

	bumpVersions(domains: ReadonlySet<CoreProgramChangeDomain>): void {
		if (domains.size === 0) return;
		const startedAt = this.#now?.();
		for (const domain of domains) {
			this.#programVersions[domain] = this.programVersion(domain) + 1;
			this.#count(`version:${domain}`);
		}
		this.#record({ kind: "program-versions", domains: [...domains] }, startedAt);
	}

	stringSlot(text: string, occurrence: StringOccurrence): number | undefined {
		const startedAt = this.#now?.();
		const slot = this.tables.stringConstantSlot(text, occurrence);
		this.#count(`lookup:string-${occurrence}`);
		this.#record({ kind: "string-slot", text, occurrence, slot }, startedAt);
		return slot;
	}

	bigintSlot(decimal: string): number | undefined {
		const startedAt = this.#now?.();
		const slot = this.tables.bigintConstantSlot(decimal);
		this.#count("lookup:bigint-last");
		this.#record({ kind: "bigint-slot", decimal, slot }, startedAt);
		return slot;
	}

	#editTables(): CoreProgramTables {
		return (this.#tables ??= this.#baseTables.fork());
	}

	appendStrings(values: ReadonlyArray<ReadonlyArray<number>>): number {
		const startedAt = this.#now?.();
		const tables = this.#editTables();
		const start = tables.appendStringConstants(values);
		this.#count("append:string-constants");
		this.#record(
			{ kind: "strings", start, values: tables.stringConstants.slice(start) },
			startedAt,
		);
		return start;
	}

	appendBigints(values: ReadonlyArray<bigint>): number {
		const startedAt = this.#now?.();
		const tables = this.#editTables();
		const start = tables.appendBigintConstants(values);
		this.#count("append:bigint-constants");
		this.#record(
			{ kind: "bigints", start, values: tables.bigintConstants.slice(start) },
			startedAt,
		);
		return start;
	}

	appendPositions(positions: ReadonlyArray<CoreSourcePosition>): number {
		const startedAt = this.#now?.();
		const tables = this.#editTables();
		const start = tables.appendSourcePositions(positions);
		const values = new Array<CoreSourcePosition>(positions.length);
		for (let offset = 0; offset < positions.length; offset++) {
			const position = tables.sourcePositionAt(start + offset);
			if (position !== undefined) values[offset] = position;
		}
		this.#count("append:source-positions");
		this.#record({ kind: "positions", start, values }, startedAt);
		return start;
	}

	appendTemplate(words: ReadonlyArray<number>, cache: boolean): CoreLiteralTemplateSlot {
		const startedAt = this.#now?.();
		const tables = this.#editTables();
		const before = tables.literalTemplateData.length;
		const globals = tables.globalCount;
		const slot = tables.appendLiteralTemplate(words, cache);
		if (tables.literalTemplateData.length !== before)
			this.#count("append:literal-templates");
		if (tables.globalCount !== globals) this.#count("append:global-slots");
		this.#record({ kind: "template", words: [...words], cache, slot }, startedAt);
		return slot;
	}

	/**
	 * Replay into an unpublished fork before changing the owner. Core uses pool IDs as
	 * ordinary numbers during optimization. Keep an attempt only when every observed ID
	 * resolves to the same number, including identities retained by shared proofs.
	 */
	prepare(
		baseTables: CoreProgramTables,
		baseDescriptions: StaticDescriptionInterner | undefined,
		hasFunction: (index: number) => boolean,
	): CorePrimaryPreparedWrites | undefined {
		let tables: CoreProgramTables | undefined;
		let descriptions: StaticDescriptionInterner | undefined;
		const changes: Array<FunctionChange | ProgramVersionChange> = [];
		for (const operation of this.#operations) {
			switch (operation.kind) {
				case "function-change":
				case "program-versions":
					changes.push(operation);
					break;
				case "string-slot": {
					const actual = (tables ?? baseTables).stringConstantSlot(
						operation.text,
						operation.occurrence,
					);
					if (actual !== operation.slot) return undefined;
					break;
				}
				case "bigint-slot": {
					const actual = (tables ?? baseTables).bigintConstantSlot(operation.decimal);
					if (actual !== operation.slot) return undefined;
					break;
				}
				case "strings":
					for (const value of operation.values)
						for (const unit of value)
							checkCorePrimaryTableIndex(unit, 0x10000, "string code unit");
					tables ??= baseTables.fork();
					if (tables.appendStringConstants(operation.values) !== operation.start)
						return undefined;
					break;
				case "bigints":
					for (const value of operation.values)
						if (typeof value !== "bigint")
							throw new Error("Invalid Core primary BigInt constant");
					tables ??= baseTables.fork();
					if (tables.appendBigintConstants(operation.values) !== operation.start)
						return undefined;
					break;
				case "positions":
					tables ??= baseTables.fork();
					if (tables.appendSourcePositions(operation.values) !== operation.start)
						return undefined;
					break;
				case "template": {
					tables ??= baseTables.fork();
					const words = [...operation.words];
					const segment = scanLiteralTemplateSegment(words, 0, "Core primary template");
					if (segment.endOffset !== words.length)
						throw new Error("Core primary template append must contain one root");
					for (const { position, index } of segment.stringReferences)
						words[position] = checkCorePrimaryTableIndex(
							index,
							tables.stringConstants.length,
							"string",
						);
					for (const { position, index } of segment.bigintReferences)
						words[position] = checkCorePrimaryTableIndex(
							index,
							tables.bigintConstants.length,
							"BigInt",
						);
					const slot = tables.appendLiteralTemplate(words, operation.cache);
					if (
						slot.templateOffset !== operation.slot.templateOffset ||
						slot.cacheSlot !== operation.slot.cacheSlot
					)
						return undefined;
					break;
				}
				case "description":
					descriptions ??= new StaticDescriptionInterner(baseDescriptions);
					if (descriptions.intern(operation.value) !== operation.id) return undefined;
					break;
			}
		}
		if (tables !== undefined) {
			for (
				let index = baseTables.sourcePositionCount;
				index < tables.sourcePositionCount;
				index++
			) {
				const position = tables.sourcePositionAt(index);
				if (position === undefined) continue;
				if (
					!Number.isSafeInteger(position.line) ||
					position.line < 1 ||
					!Number.isSafeInteger(position.column) ||
					position.column < 0
				)
					throw new Error(`Invalid Core primary source position ${index}`);
				if (position.callerPosId !== undefined)
					checkCorePrimaryTableIndex(
						position.callerPosId,
						tables.sourcePositionCount,
						"caller position",
					);
				if (
					position.inlinedFunctionIndex !== undefined &&
					!hasFunction(position.inlinedFunctionIndex)
				)
					throw new Error(
						`Invalid Core primary inline function ${position.inlinedFunctionIndex}`,
					);
			}
		}
		return { tables, descriptions, changes };
	}
}
