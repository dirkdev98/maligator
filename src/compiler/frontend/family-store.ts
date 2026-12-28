import { PositionName } from "../abi.ts";
import { rebasePositions } from "../analysis.ts";
import { COPIED_POSITIONS, NO_SOURCE, sourceOffsetOf } from "../ir.ts";
import type { FamilyIr, PositionTable } from "../ir.ts";
import type { LimitsProfile } from "../limits.ts";
import { optimizeFamily } from "../lowered-declaration.ts";
import type {
	OptimizeDeclarationInputs,
	OptimizedFamily,
} from "../lowered-declaration.ts";
import type { OptimizedDeclaration } from "../module-outline.ts";
import {
	copiedBindings,
	familyKey,
	identifyFamily,
	placeInterface,
} from "./family-identity.ts";
import type { Digest, FamilyIdentity } from "./family-identity.ts";
import { familyInput, newWork } from "./family.ts";
import type { FamilyInput, FamilyProduct, MadeFamily, ModuleContext } from "./family.ts";
import { BodyReader, HirOp, operationSet } from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import { lowerFamily } from "./lower.ts";
import type { NameTable } from "./names.ts";

export const FAMILY_MISSES = [
	"missing",
	"body",
	"dependencies",
	"optimization",
	"placement",
] as const;

export function newReuseWork() {
	return {
		summaryHits: 0,
		ssaReused: 0,
		positionRebases: 0,
		ssaBuilds: 0,
		reconstructed: 0,
		declarationsReused: 0,
		evictions: 0,
		retainedBytes: 0,
		misses: { missing: 0, body: 0, dependencies: 0, optimization: 0, placement: 0 },
	};
}

export type FamilyReuseWork = ReturnType<typeof newReuseWork>;

const POSITION_NAMES = Object.values(PositionName);

export interface StoredFamily {
	readonly identity: FamilyIdentity;
	readonly product: FamilyProduct;
	readonly optimized: OptimizedFamily;
	readonly optimization: string;
}

export interface StoredDeclaration {
	readonly start: number;
	readonly end: number;
	readonly lines: string;
	readonly identity: string;
	readonly optimization: string;
	readonly families: ReadonlyMap<string, StoredFamily>;
	/** Final SSA and the small tables used to emit it after a summary hit. */
	readonly result?: OptimizedDeclaration;
}

/** A snapshot owned by one participant, published only with an accepted resident version. */
export class FamilyStore {
	readonly declarations = new Map<string, StoredDeclaration>();
	#bytes: number | undefined;

	get bytes(): number {
		return (this.#bytes ??=
			this.declarations.size === 0 ? 0 : retainedSize(this.declarations));
	}

	get families(): number {
		let count = 0;
		for (const { families } of this.declarations.values()) count += families.size;
		return count;
	}

	put(name: string, value: StoredDeclaration): void {
		this.declarations.set(name, value);
		this.#bytes = undefined;
	}

	/** The source and its names have first claim on the participant's resident budget. */
	fit(bytes: number): void {
		if (this.bytes <= bytes) return;
		// Charge shared buffers once for the admitted declarations, and favor recent work.
		const entries = [...this.declarations].reverse();
		const seen = new Set<object>();
		this.declarations.clear();
		let used = 64;
		function admit(key: string, value: object): boolean {
			const added = new Set<object>();
			const size = entrySize + stringSize(key) + retainedSize(value, seen, added);
			if (used + size > bytes) return false;
			used += size;
			for (const object of added) seen.add(object);
			return true;
		}
		for (const [name, declaration] of entries) {
			if (admit(name, declaration)) {
				this.declarations.set(name, declaration);
				continue;
			}
			const { result: _final, families: candidates, ...identity } = declaration;
			const families = new Map<string, StoredFamily>();
			const part = { ...identity, families };
			if (!admit(name, part)) continue;
			for (const [family, record] of candidates)
				if (admit(family, record)) families.set(family, record);
			if (families.size > 0) this.declarations.set(name, part);
		}
		this.#bytes = this.declarations.size === 0 ? 0 : retainedSize(this.declarations);
	}
}

const entrySize = 48;
const stringSize = (text: string) => 24 + 2 * text.length;

/** Backing stores are charged in full. Heap headers and container entries are estimated. */
function retainedSize(
	root: unknown,
	seen = new Set<object>(),
	added = new Set<object>(),
): number {
	let bytes = 0;
	const pending: Array<unknown> = [root];
	while (pending.length > 0) {
		const value = pending.pop();
		if (typeof value === "string") bytes += stringSize(value);
		if (
			typeof value !== "object" ||
			value === null ||
			seen.has(value) ||
			added.has(value)
		)
			continue;
		added.add(value);
		if (ArrayBuffer.isView(value)) {
			bytes += 64;
			if (!seen.has(value.buffer) && !added.has(value.buffer)) {
				bytes += value.buffer.byteLength + 32;
				added.add(value.buffer);
			}
		} else if (value instanceof Map) {
			bytes += 64 + entrySize * value.size;
			for (const [key, item] of value) pending.push(key, item);
		} else if (Array.isArray(value)) {
			bytes += 32 + 8 * value.length;
			for (const item of value) pending.push(item);
		} else {
			const fields = Object.values(value);
			bytes += 32 + 8 * fields.length;
			for (const item of fields) pending.push(item);
		}
	}
	return bytes;
}

export interface FamilyWalkOptions {
	readonly prior?: FamilyStore;
	readonly capture?: FamilyStore;
	readonly digest?: Digest;
	readonly optimization: string;
	readonly limits: LimitsProfile;
	readonly work?: FamilyReuseWork;
	readonly only?: {
		readonly children: ReadonlyMap<string, ReadonlySet<string>>;
		readonly optimize: ReadonlySet<string>;
	};
	readonly lap?: (stage: string) => void;
	readonly opened?: Map<string, PreparedFamily>;
}

export interface CompiledFamily {
	readonly product: FamilyProduct;
	readonly optimized?: OptimizedFamily;
}

export interface PreparedFamily extends CompiledFamily {
	readonly children?: ReadonlyMap<string, MadeFamily>;
}

/** The one-family work a helper can perform, with no access to the owner's store. */
export function compileFamily(
	input: FamilyInput,
	context: ModuleContext,
	names: NameTable,
	limits: LimitsProfile,
	lap?: (stage: string) => void,
	optimize = true,
): CompiledFamily {
	const product = lowerFamily(input, context, names);
	lap?.("ssa");
	return !optimize || product.rejections.length > 0
		? { product }
		: { product, optimized: optimizeFamily(product.ir, limits, lap) };
}

const FUNCTIONS = operationSet([HirOp.Function]);

/** Walks children only after their maker supplied the sealed interface. */
export function runPendingFamilies(
	root: FamilyInput,
	context: ModuleContext,
	names: NameTable,
	{
		prior,
		capture,
		digest,
		optimization,
		limits,
		work,
		lap,
		only,
		opened,
	}: FamilyWalkOptions,
) {
	const previous = prior?.declarations.get(root.interface.declaration);
	const products = new Map<string, FamilyProduct>();
	const optimized = new Map<string, OptimizedFamily>();
	const records = new Map<string, StoredFamily>();
	const pending: Array<{
		input: FamilyInput;
		bindings: ReadonlyArray<string | undefined>;
	}> = [{ input: root, bindings: [] }];
	for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
		const { input, bindings } = next;
		const { family } = input.interface;
		if (products.has(family)) throw new Error(`Two functions have the family ${family}`);
		const completed = opened?.get(family);
		const earlier = previous?.families.get(family);
		const identity =
			digest !== undefined && (earlier !== undefined || capture !== undefined)
				? identifyFamily(input, context, names, digest, bindings)
				: undefined;
		const record =
			completed === undefined && earlier !== undefined && identity !== undefined
				? reuseFamily(earlier, identity, work)
				: undefined;
		if (identity !== undefined) lap?.("family identity and reuse");
		let product: FamilyProduct;
		let own: OptimizedFamily | undefined;
		if (completed !== undefined) {
			product = { ...completed.product, work: newWork() };
			if (work !== undefined) work.ssaReused++;
			own = completed.optimized;
			if (own === undefined && (only?.optimize.has(family) ?? true))
				own = optimizeFamily(product.ir, limits, lap);
		} else if (record === undefined) {
			const miss =
				earlier === undefined
					? "missing"
					: earlier.identity.body !== identity?.body
						? "body"
						: earlier.identity.dependencies !== identity?.dependencies
							? "dependencies"
							: "placement";
			if (work !== undefined) {
				work.misses[miss]++;
				work.ssaBuilds++;
			}
			({ product, optimized: own } = compileFamily(
				input,
				context,
				names,
				limits,
				lap,
				only?.optimize.has(family),
			));
		} else {
			({ product, optimized: own } = record);
			if (record.optimization !== optimization && (only?.optimize.has(family) ?? true)) {
				if (work !== undefined) work.misses.optimization++;
				own = optimizeFamily(product.ir, limits, lap);
			}
		}
		const children =
			opened === undefined
				? undefined
				: (completed?.children ??
					new Map(product.made.map((child) => [child.interface.family, child])));
		if (product.rejections.length === 0)
			opened?.set(family, { product, optimized: own, children });
		const needed =
			only === undefined
				? product.made
				: Array.from(only.children.get(family) ?? [], (name) =>
						children?.get(name),
					).filter((child) => child !== undefined);
		products.set(family, only === undefined ? product : { ...product, made: needed });
		if (own !== undefined) optimized.set(family, own);
		if (capture !== undefined && identity !== undefined && own !== undefined)
			records.set(family, { identity, product, optimized: own, optimization });
		const links = new Map<FunctionHir, Map<number, number>>();
		if (identity !== undefined && needed.length > 0)
			for (const written of [input.written, ...input.fields]) {
				const found = new Map<number, number>();
				const reader = new BodyReader(written.body, names);
				while (reader.nextOf(FUNCTIONS)) found.set(reader.operand, reader.pc);
				links.set(written, found);
			}
		for (const made of needed) {
			pending.push({
				input: familyInput(input, made, names),
				bindings: copiedBindings(input, made, links, names, bindings),
			});
		}
	}
	return { products, optimized, records };
}

/** A position-dependent hit needs a one-to-one, order-preserving map for the old offsets. */
function movement(
	before: FamilyIdentity,
	after: FamilyIdentity,
): ((position: number) => number) | false | undefined {
	const left = before.positions;
	const right = after.positions;
	if (left.length !== right.length) return false;
	if (left.every((position, index) => position === right[index])) return undefined;
	const shift = after.origin - before.origin;
	if (left.every((position, index) => position + shift === right[index]))
		return (position) => position + shift;
	const places = new Map<number, number>();
	for (let index = 0; index < left.length; index++) {
		const from = left[index]!;
		const to = right[index]!;
		if ((places.get(from) ?? to) !== to) return false;
		places.set(from, to);
	}
	let last = -Infinity;
	for (const from of [...places.keys()].sort((a, b) => a - b)) {
		const to = places.get(from)!;
		if (to <= last) return false;
		last = to;
	}
	return (position) => places.get(position) ?? NaN;
}

function reuseFamily(
	before: StoredFamily,
	identity: FamilyIdentity,
	work: FamilyReuseWork | undefined,
): StoredFamily | undefined {
	if (
		before.identity.body !== identity.body ||
		before.identity.dependencies !== identity.dependencies
	)
		return undefined;
	const move = movement(before.identity, identity);
	if (move === false) return undefined;
	const reused = { ...before, identity };
	if (move === undefined) {
		if (work !== undefined) work.ssaReused++;
		return { ...reused, product: { ...before.product, work: newWork() } };
	}
	let known = true;
	const place = (position: number) => {
		if (position === NO_SOURCE) return position;
		const next = move(position);
		if (!Number.isInteger(next)) known = false;
		return next;
	};
	const { product, optimized } = before;
	const { origin } = before.identity;
	const fromParent = (offset: number) => place(origin + offset) - identity.origin;
	const names = { ...product.names };
	for (const kind of POSITION_NAMES)
		if (names[kind].size > 0)
			names[kind] = new Map(
				Array.from(names[kind], ([offset, text]) => [place(offset), text] as const),
			);
	const made = product.made.map((child) => ({
		...child,
		start: fromParent(child.start),
		interface: placeInterface(child.interface, fromParent),
	}));
	const initializers = product.initializers.map(({ start, end, kind }) => ({
		start: place(start),
		end: place(end),
		kind,
	}));
	const rejections = product.rejections.map(({ offset, message }) => ({
		offset: place(offset),
		message,
	}));
	const canPlace = ({ entry, position }: FamilyIr) => {
		const has = (at: number) =>
			at === NO_SOURCE ||
			at >= COPIED_POSITIONS ||
			Number.isInteger(move(sourceOffsetOf(at)));
		return has(entry) && position.every(has);
	};
	if (
		!known ||
		!canPlace(product.ir) ||
		(product.ir !== optimized.ir && !canPlace(optimized.ir))
	)
		return undefined;
	const ir = rebasePositions(product.ir, place);
	const rebased: StoredFamily = {
		...reused,
		product: { ...product, ir, names, made, initializers, rejections, work: newWork() },
		optimized: {
			...optimized,
			ir: product.ir === optimized.ir ? ir : rebasePositions(optimized.ir, place),
		},
	};
	if (work !== undefined) {
		work.ssaReused++;
		work.positionRebases++;
	}
	return rebased;
}

export function optimizationKey(
	digest: Digest | undefined,
	inputs: OptimizeDeclarationInputs,
): string {
	if (digest === undefined) return "";
	const {
		limits,
		runtimeSource,
		loaded,
		mutablePrimordials,
		id,
		role,
		hostInitializers,
		imports,
		lateTables,
		optionalInitializer,
		initializesImports,
		moduleCells,
	} = inputs;
	return familyKey(digest, [
		limits,
		runtimeSource,
		loaded,
		mutablePrimordials,
		id,
		role,
		hostInitializers,
		imports.map(({ require }) => require),
		lateTables,
		optionalInitializer,
		initializesImports,
		moduleCells,
	]);
}

/** Exact declaration hits can open one final family without walking its siblings. */
export function openFinalFamily(
	result: OptimizedDeclaration,
	name: string,
	shift: number,
) {
	const ir = result.lowered.get(name)!;
	const positions = result.positions.get(name)!;
	return {
		ir: shift === 0 ? ir : rebasePositions(ir, (offset) => offset + shift),
		positions: shift === 0 ? positions : movedTable(positions, shift),
		callSites: result.callSites.get(name) ?? [],
		revisits: result.revisits.get(name)!,
		growth: result.growth.get(name)!,
	};
}

function movedTable(table: PositionTable, shift: number): PositionTable {
	// Use the same tagged-position rules as the IR, including rows of copied callbacks.
	return {
		...table,
		offsets: table.offsets.map((position) =>
			position === NO_SOURCE || position >= COPIED_POSITIONS
				? position
				: position + shift,
		),
	};
}
