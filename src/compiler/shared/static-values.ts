declare const staticDescriptionBrand: unique symbol;
export type StaticDescriptionId = number & { readonly [staticDescriptionBrand]: true };

export type StaticPrototype =
	| { readonly kind: "intrinsic"; readonly id: string }
	| { readonly kind: "null" }
	| { readonly kind: "operand"; readonly index: number }
	| { readonly kind: "unknown" };

export type StaticMember =
	| { readonly kind: "constant"; readonly description: StaticDescriptionId }
	| {
			readonly kind: "allocation";
			readonly description: StaticDescriptionId;
			readonly identitySlot: number;
	  }
	| { readonly kind: "operand"; readonly index: number }
	| { readonly kind: "hole" | "unknown" };

export interface StaticPropertyDescription {
	readonly key:
		| string
		| { readonly symbolIdentitySlot: number }
		| { readonly symbolOperand: number };
	readonly enumerable: boolean;
	readonly configurable: boolean;
	readonly descriptor:
		| { readonly kind: "data"; readonly writable: boolean; readonly value: StaticMember }
		| {
				readonly kind: "accessor";
				readonly get: StaticMember;
				readonly set: StaticMember;
		  };
}

export interface StaticUnknownOwnKeys {
	readonly numeric: boolean;
	readonly named: ReadonlyArray<string>;
	readonly symbols: boolean;
}

export type StaticDescription =
	| { readonly kind: "undefined" | "null" }
	| { readonly kind: "boolean"; readonly value: boolean }
	| { readonly kind: "number"; readonly low: number; readonly high: number }
	| { readonly kind: "string"; readonly codeUnits: ReadonlyArray<number> }
	| { readonly kind: "bigint"; readonly decimal: string }
	| {
			readonly kind: "symbol";
			readonly description?: string | null;
			readonly registered?: boolean;
			readonly reference?: {
				readonly kind: "well-known" | "registry";
				readonly key: string;
			};
	  }
	| {
			readonly kind: "function";
			readonly codeIdentity: string;
			readonly captures: ReadonlyArray<StaticMember>;
			readonly capturesComplete?: boolean;
	  }
	| {
			readonly kind: "array";
			readonly prototype: StaticPrototype;
			readonly length: number | null;
			readonly properties: ReadonlyArray<StaticPropertyDescription>;
			readonly ownKeysComplete?: boolean;
			readonly unknownOwnKeys?: StaticUnknownOwnKeys;
	  }
	| {
			readonly kind: "object";
			readonly ownKeysComplete?: boolean;
			readonly unknownOwnKeys?: StaticUnknownOwnKeys;
			readonly prototype: StaticPrototype;
			readonly properties: ReadonlyArray<StaticPropertyDescription>;
	  }
	| {
			readonly kind: "engine-payload";
			readonly format: string;
			readonly contentsComplete?: boolean;
			readonly targetContract: string;
			readonly words: ReadonlyArray<number>;
	  };

export interface StaticDescriptionSummary {
	readonly constantContents: boolean;
	readonly operandSlots: ReadonlyArray<number>;
	readonly identitySlots: ReadonlyArray<number>;
}

export class StaticDescriptionInterner {
	readonly #descriptions: Array<StaticDescription> = [];
	readonly #indices = new Map<string, StaticDescriptionId>();
	readonly #summaries: Array<StaticDescriptionSummary> = [];
	readonly #parent: StaticDescriptionInterner | undefined;
	readonly #base: number;
	readonly #onAppend:
		| ((
				id: StaticDescriptionId,
				description: StaticDescription,
				elapsedNs: number,
		  ) => void)
		| undefined;
	readonly #now: (() => number) | undefined;

	constructor(
		parent?: StaticDescriptionInterner,
		onAppend?: (
			id: StaticDescriptionId,
			description: StaticDescription,
			elapsedNs: number,
		) => void,
		now?: () => number,
	) {
		this.#parent = parent;
		this.#base = parent?.size ?? 0;
		this.#onAppend = onAppend;
		this.#now = now;
	}

	get size(): number {
		return this.#base + this.#descriptions.length;
	}

	#find(key: string): StaticDescriptionId | undefined {
		const prior = this.#indices.get(key);
		if (prior !== undefined || this.#parent === undefined) return prior;
		const inherited = this.#parent.#find(key);
		return inherited !== undefined && inherited < this.#base ? inherited : undefined;
	}

	intern(description: StaticDescription): StaticDescriptionId {
		const startedAt = this.#now?.();
		const key = JSON.stringify(description);
		const prior = this.#find(key);
		if (prior !== undefined) return prior;
		const operands = new Set<number>();
		const identities = new Set<number>();
		let complete =
			!("ownKeysComplete" in description && description.ownKeysComplete === false) &&
			!(description.kind === "function" && description.capturesComplete === false);
		if (description.kind === "engine-payload" && description.contentsComplete === false)
			complete = false;
		const member = (value: StaticMember) => {
			if (value.kind === "unknown") complete = false;
			if (value.kind === "operand") operands.add(value.index);
			if (value.kind === "allocation") identities.add(value.identitySlot);
			if (value.kind === "constant" || value.kind === "allocation") {
				const kind = this.description(value.description).kind;
				const identityBearing = ["array", "object", "function", "symbol"].includes(kind);
				if (value.kind === "constant" && identityBearing)
					throw new Error("Identity-bearing members require allocation bindings");
				if (value.kind === "allocation" && !identityBearing && kind !== "engine-payload")
					throw new Error("Primitive members do not have allocation identities");
				const child = this.summary(value.description);
				complete &&= child.constantContents;
				for (const slot of child.operandSlots) operands.add(slot);
				for (const slot of child.identitySlots) identities.add(slot);
			}
		};

		if (description.kind === "function") description.captures.forEach(member);
		if (description.kind === "object" || description.kind === "array")
			for (const property of description.properties) {
				if (typeof property.key !== "string")
					if ("symbolOperand" in property.key) operands.add(property.key.symbolOperand);
					else identities.add(property.key.symbolIdentitySlot);
				if (property.descriptor.kind === "data") member(property.descriptor.value);
				else {
					member(property.descriptor.get);
					member(property.descriptor.set);
				}
			}
		if (
			(description.kind === "array" || description.kind === "object") &&
			description.prototype.kind === "operand"
		)
			operands.add(description.prototype.index);
		for (const slot of [...operands, ...identities])
			if (!Number.isSafeInteger(slot) || slot < 0)
				throw new Error("Invalid static description binding slot");
		// Copy the owned recipe; callers cannot mutate an interned description through their input.
		const copy = JSON.parse(key) as StaticDescription;
		const freeze = (value: unknown): void => {
			if (value === null || typeof value !== "object") return;
			for (const child of Object.values(value)) freeze(child);
			Object.freeze(value);
		};
		freeze(copy);
		const id = this.size as StaticDescriptionId;
		this.#indices.set(key, id);
		this.#descriptions.push(copy);
		this.#summaries.push(
			Object.freeze({
				constantContents: complete && operands.size === 0,
				operandSlots: Object.freeze([...operands].sort((a, b) => a - b)),
				identitySlots: Object.freeze([...identities].sort((a, b) => a - b)),
			}),
		);
		this.#onAppend?.(id, copy, startedAt === undefined ? 0 : this.#now!() - startedAt);
		return id;
	}

	description(id: StaticDescriptionId): StaticDescription {
		if (id < this.#base) return this.#parent!.description(id);
		const description = this.#descriptions[id - this.#base];
		if (description === undefined) throw new Error(`Unknown static description ${id}`);
		return description;
	}

	summary(id: StaticDescriptionId): StaticDescriptionSummary {
		if (id < this.#base) return this.#parent!.summary(id);
		const summary = this.#summaries[id - this.#base];
		if (summary === undefined) throw new Error(`Unknown static description ${id}`);
		return summary;
	}

	/** Publishes a validated fork whose inherited prefix is still current. */
	publish(fork: StaticDescriptionInterner): void {
		for (const [key, id] of fork.#indices) this.#indices.set(key, id);
		for (const description of fork.#descriptions) this.#descriptions.push(description);
		for (const summary of fork.#summaries) this.#summaries.push(summary);
	}
}

const numberDescriptionBits = new DataView(new ArrayBuffer(8));

export function staticNumberDescription(
	value: number,
): Extract<StaticDescription, { kind: "number" }> {
	// The synchronous write/read sequence returns scalar words, never the reusable view.
	numberDescriptionBits.setFloat64(0, value, true);
	return {
		kind: "number",
		low: numberDescriptionBits.getUint32(0, true),
		high: numberDescriptionBits.getUint32(4, true),
	};
}
