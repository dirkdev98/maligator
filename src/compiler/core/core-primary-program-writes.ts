import { scanLiteralTemplateSegment } from "../shared/literal-template-data.ts";
import { StaticDescriptionInterner } from "../shared/static-values.ts";
import type {
	StaticDescription,
	StaticDescriptionId,
	StaticMember,
	StaticPropertyDescription,
} from "../shared/static-values.ts";
import type { CoreFunctionId } from "./core-ir.ts";
import type {
	CoreConstantOccurrence,
	CoreLiteralTemplateSlot,
	CoreProgramTables,
} from "./core-program-tables.ts";
import type {
	CoreChangeDomain,
	CoreProgramChangeDomain,
	CoreProgramFlowDomainMask,
	CoreSourcePosition,
} from "./core-store.ts";

/**
 * A staged journal entry or version bump: the only writes a primary helper hands back to
 * the owner as data.
 */
export type CorePrimaryPlainChange = FunctionChange | ProgramVersionChange;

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

/**
 * A turn's staged writes as data: the table sizes at dispatch, which split committed IDs
 * from the turn's own, and every operation in order. Replaying it against the committed
 * tables relocates the turn's IDs as the in-memory writes would.
 */
export interface CorePrimaryStagedWrites {
	readonly prefix: Readonly<TableSizes>;
	readonly positionCount: number;
	readonly operations: ReadonlyArray<CorePrimaryStagedOperation>;
	readonly numericReads: ReadonlyArray<{
		readonly table: CorePrimaryTable;
		readonly index: number;
	}>;
}

export type CorePrimaryStagedOperation = Operation;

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
			readonly occurrence: CoreConstantOccurrence;
			readonly slot: number | undefined;
	  }
	| {
			readonly kind: "bigint-slot";
			readonly decimal: string;
			readonly occurrence: CoreConstantOccurrence;
			readonly slot: number | undefined;
	  };

function tableSizes(tables: CoreProgramTables, descriptions: number) {
	return {
		string: tables.stringConstants.length,
		bigint: tables.bigintConstants.length,
		position: tables.sourcePositionCount,
		template: tables.literalTemplateData.length,
		global: tables.globalCount,
		description: descriptions,
	};
}

type TableSizes = ReturnType<typeof tableSizes>;
export type CorePrimaryTable = keyof TableSizes;
export type CorePrimaryWriteConflict = "table-lookup" | "numeric-id";

const TABLE_NAMES: Record<CorePrimaryTable, string> = {
	string: "string",
	bigint: "BigInt",
	position: "source position",
	template: "template",
	global: "global slot",
	description: "static description",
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

export class CorePrimaryTableRelocation {
	readonly #prefix: TableSizes;
	readonly #assigned: Partial<Record<CorePrimaryTable, Map<number, number>>> = {};
	readonly #onMove: ((table: CorePrimaryTable) => void) | undefined;
	#movesFunctionReferences = false;

	constructor(prefix: TableSizes, onMove?: (table: CorePrimaryTable) => void) {
		this.#prefix = prefix;
		this.#onMove = onMove;
	}

	get hasStringPrefix(): boolean {
		return this.#prefix.string !== 0;
	}

	get movesFunctionReferences(): boolean {
		return this.#movesFunctionReferences;
	}

	assign(table: CorePrimaryTable, symbolic: number, committed: number): void {
		if (symbolic < this.#prefix[table]) {
			if (committed !== symbolic)
				throw new Error(
					`Core primary replay changed a committed ${TABLE_NAMES[table]} index`,
				);
			return;
		}
		const assigned = (this.#assigned[table] ??= new Map<number, number>());
		const prior = assigned.get(symbolic);
		if (prior === committed) return;
		if (prior !== undefined)
			throw new Error(`Core primary replay changed a staged ${TABLE_NAMES[table]} index`);
		assigned.set(symbolic, committed);
		if (symbolic !== committed) {
			// Static description IDs occur in read effects, outside the function record.
			if (table !== "description") this.#movesFunctionReferences = true;
			this.#onMove?.(table);
		}
	}

	resolve(table: CorePrimaryTable, index: unknown): number {
		const name = TABLE_NAMES[table];
		if (typeof index === "number" && Number.isSafeInteger(index) && index >= 0) {
			if (index < this.#prefix[table]) return index;
			const assigned = this.#assigned[table]?.get(index);
			if (assigned !== undefined) return assigned;
		}
		throw new Error(`Invalid Core primary ${name} index ${String(index)}`);
	}
}

interface CorePrimaryPreparedWrites {
	readonly tables: CoreProgramTables | undefined;
	readonly descriptions: StaticDescriptionInterner | undefined;
	readonly changes: ReadonlyArray<FunctionChange | ProgramVersionChange>;
	readonly relocation: CorePrimaryTableRelocation;
}

/**
 * The serial table prefix is readable throughout a turn. Within each table, IDs after
 * that prefix stand for this turn's appends. Their numeric representation addresses the
 * private tables. Only observations that depend on the absolute number pin an ID.
 */
export class CorePrimaryProgramWrites {
	readonly #baseTables: CoreProgramTables;
	readonly #baseDescriptions: StaticDescriptionInterner | undefined;
	#prefix: TableSizes;
	readonly #now: (() => number) | undefined;
	readonly #operations: Array<Operation> = [];
	readonly #journal: Array<FunctionChange> = [];
	readonly #counts = new Map<string, number>();
	readonly #programVersions: Partial<Record<CoreProgramChangeDomain, number>> = {};
	readonly #functionVersions: Partial<Record<CoreChangeDomain, number>> = {};
	#numericReads: Array<{ table: CorePrimaryTable; index: number }> | undefined;
	#positionCount: number;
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
		this.#prefix = tableSizes(tables, descriptions?.size ?? 0);
		this.#positionCount = this.#prefix.position;
		this.#now = now;
	}

	/**
	 * Writes that replay `staged` at the join. They serve validation and publication only:
	 * their private tables are not rebuilt, so the restored turn's result must come with a
	 * verifier.
	 */
	static restore(
		tables: CoreProgramTables,
		descriptions: StaticDescriptionInterner | undefined,
		staged: CorePrimaryStagedWrites,
		now?: () => number,
	): CorePrimaryProgramWrites {
		const writes = new CorePrimaryProgramWrites(tables, descriptions, now);
		const prefix = staged.prefix;
		for (const table of Object.keys(TABLE_NAMES) as Array<CorePrimaryTable>)
			if (!Number.isSafeInteger(prefix[table]) || prefix[table] < 0)
				throw new Error(`Invalid Core primary ${TABLE_NAMES[table]} prefix`);
		if (
			!Number.isSafeInteger(staged.positionCount) ||
			staged.positionCount < prefix.position
		)
			throw new Error("Invalid Core primary source position count");
		writes.#prefix = { ...prefix };
		writes.#positionCount = staged.positionCount;
		for (const operation of staged.operations) {
			writes.#operations.push(operation);
			if (operation.kind === "function-change") {
				for (const domain of operation.domains)
					writes.#functionVersions[domain] = writes.functionVersion(domain) + 1;
				writes.#journal.push(operation);
			} else if (operation.kind === "program-versions")
				for (const domain of operation.domains)
					writes.#programVersions[domain] = writes.programVersion(domain) + 1;
		}
		for (const { table, index } of staged.numericReads) {
			if (!Object.hasOwn(TABLE_NAMES, table) || !Number.isSafeInteger(index))
				throw new Error("Invalid Core primary numeric table read");
			(writes.#numericReads ??= []).push({ table, index });
		}
		return writes;
	}

	/** The staged writes as data, for the attempt's data form. */
	get staged(): CorePrimaryStagedWrites {
		return {
			prefix: this.#prefix,
			positionCount: this.#positionCount,
			operations: [...this.#operations],
			numericReads: [...(this.#numericReads ?? [])],
		};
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

	/** The function can name every entry visible in its private tables. */
	privateReferences(): CorePrimaryTableRelocation {
		return new CorePrimaryTableRelocation(tableSizes(this.tables, this.descriptionCount));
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

	/**
	 * The staged journal entries and version bumps in order, when the turn staged nothing
	 * else: no table append or lookup, description, or observed table index.
	 */
	get plainChanges(): ReadonlyArray<CorePrimaryPlainChange> | undefined {
		if (this.#numericReads !== undefined) return undefined;
		const changes: Array<CorePrimaryPlainChange> = [];
		for (const operation of this.#operations) {
			if (operation.kind !== "function-change" && operation.kind !== "program-versions")
				return undefined;
			changes.push(operation);
		}
		return changes;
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

	stringSlot(text: string, occurrence: CoreConstantOccurrence): number | undefined {
		const startedAt = this.#now?.();
		const slot = this.tables.stringConstantSlot(text, occurrence);
		this.#count(`lookup:string-${occurrence}`);
		this.#record({ kind: "string-slot", text, occurrence, slot }, startedAt);
		return slot;
	}

	bigintSlot(decimal: string, occurrence: CoreConstantOccurrence): number | undefined {
		const startedAt = this.#now?.();
		const slot = this.tables.bigintConstantSlot(decimal, occurrence);
		this.#count(`lookup:bigint-${occurrence}`);
		this.#record({ kind: "bigint-slot", decimal, occurrence, slot }, startedAt);
		return slot;
	}

	/** Pin an ID before using its numeric value outside the attempt's table namespace. */
	observeNumericIndex(table: CorePrimaryTable, index: number): number {
		if (index >= this.#prefix[table]) (this.#numericReads ??= []).push({ table, index });
		return index;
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
		this.#positionCount = tables.sourcePositionCount;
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

	/** Replay into an unpublished fork, checking reads at their places in the write log. */
	prepare(
		baseTables: CoreProgramTables,
		baseDescriptions: StaticDescriptionInterner | undefined,
		hasFunction: (index: number) => boolean,
	): CorePrimaryPreparedWrites | CorePrimaryWriteConflict {
		let tables: CoreProgramTables | undefined;
		let descriptions: StaticDescriptionInterner | undefined;
		const changes: Array<FunctionChange | ProgramVersionChange> = [];
		const relocation = new CorePrimaryTableRelocation(
			this.#prefix,
			this.#now === undefined ? undefined : (table) => this.#count(`relocate:${table}`),
		);
		// Inlining can reserve a batch with caller links before it has appended all the
		// positions. These are raw appends, so the complete range has one displacement.
		const positionDelta = baseTables.sourcePositionCount - this.#prefix.position;
		for (let index = this.#prefix.position; index < this.#positionCount; index++)
			relocation.assign("position", index, index + positionDelta);
		const sameLookup = (
			table: "string" | "bigint",
			symbolic: number | undefined,
			actual: number | undefined,
		) =>
			symbolic === undefined
				? actual === undefined
				: relocation.resolve(table, symbolic) === actual;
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
					if (!sameLookup("string", operation.slot, actual)) return "table-lookup";
					break;
				}
				case "bigint-slot": {
					const actual = (tables ?? baseTables).bigintConstantSlot(
						operation.decimal,
						operation.occurrence,
					);
					if (!sameLookup("bigint", operation.slot, actual)) return "table-lookup";
					break;
				}
				case "strings": {
					for (const value of operation.values)
						for (const unit of value)
							checkCorePrimaryTableIndex(unit, 0x10000, "string code unit");
					tables ??= baseTables.fork();
					const first = tables.appendStringConstants(operation.values);
					for (let offset = 0; offset < operation.values.length; offset++)
						relocation.assign("string", operation.start + offset, first + offset);
					break;
				}
				case "bigints": {
					for (const value of operation.values)
						if (typeof value !== "bigint")
							throw new Error("Invalid Core primary BigInt constant");
					tables ??= baseTables.fork();
					const first = tables.appendBigintConstants(operation.values);
					for (let offset = 0; offset < operation.values.length; offset++)
						relocation.assign("bigint", operation.start + offset, first + offset);
					break;
				}
				case "positions":
					tables ??= baseTables.fork();
					tables.appendSourcePositions(
						operation.values.map((position, offset) => {
							if (
								!Number.isSafeInteger(position.line) ||
								position.line < 1 ||
								!Number.isSafeInteger(position.column) ||
								position.column < 0
							)
								throw new Error(
									`Invalid Core primary source position ${operation.start + offset}`,
								);
							if (
								position.inlinedFunctionIndex !== undefined &&
								!hasFunction(position.inlinedFunctionIndex)
							)
								throw new Error(
									`Invalid Core primary inline function ${position.inlinedFunctionIndex}`,
								);
							if (position.callerPosId === undefined) return position;
							const callerPosId = relocation.resolve("position", position.callerPosId);
							return callerPosId === position.callerPosId
								? position
								: { ...position, callerPosId };
						}),
					);
					break;
				case "template": {
					tables ??= baseTables.fork();
					const words = [...operation.words];
					const segment = scanLiteralTemplateSegment(words, 0, "Core primary template");
					if (segment.endOffset !== words.length)
						throw new Error("Core primary template append must contain one root");
					for (const { position, index } of segment.stringReferences)
						words[position] = relocation.resolve("string", index);
					for (const { position, index } of segment.bigintReferences)
						words[position] = relocation.resolve("bigint", index);
					const slot = tables.appendLiteralTemplate(words, operation.cache);
					relocation.assign(
						"template",
						operation.slot.templateOffset,
						slot.templateOffset,
					);
					if (operation.slot.cacheSlot !== undefined)
						relocation.assign("global", operation.slot.cacheSlot, slot.cacheSlot!);
					break;
				}
				case "description":
					descriptions ??= new StaticDescriptionInterner(baseDescriptions);
					relocation.assign(
						"description",
						operation.id,
						descriptions.intern(relocateDescription(operation.value, relocation)),
					);
					break;
			}
		}
		for (const { table, index } of this.#numericReads ?? [])
			if (relocation.resolve(table, index) !== index) return "numeric-id";
		return { tables, descriptions, changes, relocation };
	}
}

function relocateDescription(
	value: StaticDescription,
	relocation: CorePrimaryTableRelocation,
): StaticDescription {
	function relocateMember(member: StaticMember): StaticMember {
		if (member.kind !== "constant" && member.kind !== "allocation") return member;
		const description = relocation.resolve(
			"description",
			member.description,
		) as StaticDescriptionId;
		return description === member.description ? member : { ...member, description };
	}
	if (value.kind === "function")
		return { ...value, captures: value.captures.map(relocateMember) };
	if (value.kind !== "array" && value.kind !== "object") return value;
	const properties = value.properties.map((property): StaticPropertyDescription => {
		const { descriptor } = property;
		if (descriptor.kind === "data") {
			const member = relocateMember(descriptor.value);
			return member === descriptor.value
				? property
				: { ...property, descriptor: { ...descriptor, value: member } };
		}
		const get = relocateMember(descriptor.get);
		const set = relocateMember(descriptor.set);
		return get === descriptor.get && set === descriptor.set
			? property
			: { ...property, descriptor: { ...descriptor, get, set } };
	});
	return { ...value, properties };
}
