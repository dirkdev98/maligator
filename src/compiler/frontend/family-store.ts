import { PositionName } from "../abi.ts";
import { rebasePositions } from "../analysis.ts";
import { COMMONJS_WRAPPER, ENTRY_LAUNCHER, MODULE_BODY } from "../graph.ts";
import { COPIED_POSITIONS, NO_SOURCE, sourceOffsetOf } from "../ir.ts";
import type { FamilyIr, PositionTable } from "../ir.ts";
import type { LimitsProfile } from "../limits.ts";
import { optimizeFamily } from "../lowered-declaration.ts";
import type {
	OptimizeDeclarationInputs,
	OptimizedFamily,
} from "../lowered-declaration.ts";
import type { OptimizedDeclaration } from "../module-outline.ts";
import { canonicalHostSpecifier, hostImportSlot } from "../node-host.ts";
import { VerificationError } from "../verify-ssa.ts";
import {
	copiedBindings,
	familyKey,
	identifyFamily,
	placeInterface,
} from "./family-identity.ts";
import type { Digest, FamilyIdentity } from "./family-identity.ts";
import { newWork } from "./family-work.ts";
import type { FamilyReuseWork } from "./family-work.ts";
import { familyInput } from "./family.ts";
import type { FamilyInput, FamilyProduct, MadeFamily, ModuleContext } from "./family.ts";
import { BodyReader, Header, HirOp, operationSet } from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import { lowerFamily } from "./lower.ts";
import type { NameTable } from "./names.ts";
import { Rejection } from "./rejection.ts";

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
		// Admission has to give the same answer when a transferred family loses
		// aliases to objects in another family.
		const entries = [...this.declarations].reverse();
		this.declarations.clear();
		let used = 64;
		function admit(key: string, value: object): boolean {
			const size = entrySize + stringSize(key) + retainedSize(value);
			if (used + size > bytes) return false;
			used += size;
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

/** Charges ownership by record content. Packed columns share a backing store within one IR. */
function retainedSize(root: unknown): number {
	let bytes = 0;
	const pending: Array<unknown> = [root];
	while (pending.length > 0) {
		const value = pending.pop();
		if (typeof value === "string") bytes += stringSize(value);
		if (typeof value !== "object" || value === null) continue;
		if (ArrayBuffer.isView(value)) {
			bytes += 96 + value.buffer.byteLength;
		} else if (value instanceof Map) {
			bytes += 64 + entrySize * value.size;
			for (const [key, item] of value) pending.push(key, item);
		} else if (value instanceof Set) {
			bytes += 64 + entrySize * value.size;
			for (const item of value) pending.push(item);
		} else if (Array.isArray(value)) {
			bytes += 32 + 8 * value.length;
			for (const item of value) pending.push(item);
		} else {
			const fields = Object.values(value);
			bytes += 32 + 8 * fields.length;
			let buffers: Set<ArrayBufferLike> | undefined;
			for (const item of fields) {
				if (ArrayBuffer.isView(item)) {
					bytes += 64;
					if (!(buffers ??= new Set()).has(item.buffer)) {
						bytes += item.buffer.byteLength + 32;
						buffers.add(item.buffer);
					}
				} else pending.push(item);
			}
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

/** A family of a walk that is lowered. If the walk stores it, `keep` gets the outcome of optimizing it. */
interface LoweredOnly {
	readonly family: string;
	readonly origin: number;
	readonly ir: FamilyIr;
	readonly keep: ((own: OptimizedFamily) => void) | undefined;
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

export type FamilyOutcome = CompiledFamily | Rejection | VerificationError;

export function tryCompileFamily(
	input: FamilyInput,
	context: ModuleContext,
	names: NameTable,
	limits: LimitsProfile,
	lap?: (stage: string) => void,
	optimize?: boolean,
): FamilyOutcome {
	try {
		return compileFamily(input, context, names, limits, lap, optimize);
	} catch (error) {
		if (error instanceof Rejection || error instanceof VerificationError) return error;
		throw error;
	}
}

export interface FamilyTask {
	readonly input: FamilyInput;
	readonly optimize: boolean;
}

interface ReadyFamily extends FamilyTask {
	readonly finish: (outcome: FamilyOutcome, optimizeLater?: boolean) => void;
}

export interface FamilyBatchTicket {
	readonly result: Promise<ReadonlyArray<FamilyOutcome> | undefined>;
	takeBack(): boolean;
}

export interface FamilyBatches {
	readonly minimumUs: number;
	room(): number;
	offer(
		tasks: ReadonlyArray<FamilyTask>,
		context: ModuleContext,
		names: NameTable,
		limits: LimitsProfile,
		costUs: number,
	): FamilyBatchTicket | undefined;
	/** Throws once the build was cancelled. */
	check(): void;
	/** Whether the owner held its event loop long enough for replies to wait on it. */
	isSliceOver(): boolean;
	/** Gives the event loop a turn when the slice is over, and checks for a cancellation then. */
	pause(): Promise<void>;
	waited(ms: number): void;
	cancelPending(): void;
}

const FUNCTIONS = operationSet([HirOp.Function]);

const NO_BINDINGS: ReadonlyArray<string | undefined> = [];

/** By the code of a family, and by the index of a function in that: the operation that makes it. */
function linksOf(
	{ written, fields }: FamilyInput,
	names: NameTable,
): ReadonlyMap<FunctionHir, ReadonlyMap<number, number>> {
	const links = new Map<FunctionHir, Map<number, number>>();
	for (const code of [written, ...fields]) {
		const found = new Map<number, number>();
		const reader = new BodyReader(code.body, names);
		while (reader.nextOf(FUNCTIONS)) found.set(reader.operand, reader.pc);
		links.set(code, found);
	}
	return links;
}

/**
 * Walks children only after their maker supplied the sealed interface.
 *
 * What the walk lowers itself is only optimized once something asks for that, in one go. Going back
 * and forth between the two for each function makes lowering much slower, as neither has its code
 * and data at hand then. A module that is lowered as a whole first can still optimize one
 * declaration after the other, and then doesn't have all of its families in memory twice.
 */
export function pendingFamilies(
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
	}> = [{ input: root, bindings: NO_BINDINGS }];
	let failures:
		| Map<
				string,
				{ readonly origin: number; readonly error: Rejection | VerificationError }
		  >
		| undefined;
	let started: Set<string> | undefined;
	const unoptimized: Array<LoweredOnly> = [];
	const isStored = capture !== undefined || opened !== undefined;

	function fail(family: string, origin: number, error: Rejection | VerificationError) {
		(failures ??= new Map()).set(family, { origin, error });
	}

	function next(localOnly = false): ReadyFamily | undefined {
		for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
			const { input, bindings } = next;
			const { family } = input.interface;
			if (products.has(family) || started?.has(family) || failures?.has(family))
				throw new Error(`Two functions have the family ${family}`);
			if (!localOnly) (started ??= new Set()).add(family);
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

			if (completed !== undefined) {
				const product = { ...completed.product, work: newWork() };
				if (work !== undefined) work.ssaReused++;
				let own = completed.optimized;
				if (own === undefined && (only?.optimize.has(family) ?? true))
					own = optimizeFamily(product.ir, limits, lap);
				finish(product, own);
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
				const optimize = only?.optimize.has(family) ?? true;
				if (!localOnly) return { input, optimize, finish: compiled };
				compiled(tryCompileFamily(input, context, names, limits, lap, false), optimize);
			} else {
				const { product } = record;
				let own: OptimizedFamily | undefined = record.optimized;
				if (record.optimization !== optimization) {
					if (work !== undefined) work.misses.optimization++;
					own =
						(only?.optimize.has(family) ?? true)
							? optimizeFamily(product.ir, limits, lap)
							: undefined;
				}
				finish(product, own);
			}

			function compiled(outcome: FamilyOutcome, optimizeLater = false): void {
				if (outcome instanceof Rejection || outcome instanceof VerificationError)
					fail(family, input.origin, outcome);
				else finish(outcome.product, outcome.optimized, optimizeLater);
			}

			function finish(
				product: FamilyProduct,
				own: OptimizedFamily | undefined,
				optimizeLater = false,
			): void {
				const children =
					opened === undefined
						? undefined
						: (completed?.children ??
							new Map(product.made.map((child) => [child.interface.family, child])));
				const isWhole = product.rejections.length === 0;
				if (isWhole && own === undefined) opened?.set(family, { product, children });
				const needed =
					only === undefined
						? product.made
						: Array.from(only.children.get(family) ?? [], (name) =>
								children?.get(name),
							).filter((child) => child !== undefined);
				products.set(family, only === undefined ? product : { ...product, made: needed });
				const keep = isStored
					? (later: OptimizedFamily) => {
							if (isWhole) opened?.set(family, { product, optimized: later, children });
							if (capture !== undefined && identity !== undefined)
								records.set(family, {
									identity,
									product,
									optimized: later,
									optimization,
								});
						}
					: undefined;
				if (own !== undefined) {
					optimized.set(family, own);
					keep?.(own);
				} else if (optimizeLater && isWhole)
					unoptimized.push({ family, origin: input.origin, ir: product.ir, keep });
				if (needed.length === 0) return;
				// Only an identity has the bindings in it.
				const links = identity === undefined ? undefined : linksOf(input, names);
				for (const made of needed)
					pending.push({
						input: familyInput(input, made, names),
						bindings:
							links === undefined
								? NO_BINDINGS
								: copiedBindings(input, made, links, names, bindings),
					});
			}
		}
		return undefined;
	}

	/** Lowers a family that nobody else does. */
	function local({ input, optimize, finish }: ReadyFamily): void {
		finish(tryCompileFamily(input, context, names, limits, lap, false), optimize);
	}

	/** Optimizes what this walk has lowered so far. */
	function optimizeLowered(): void {
		for (const { family, origin, ir, keep } of unoptimized.splice(0))
			try {
				const own = optimizeFamily(ir, limits, lap);
				optimized.set(family, own);
				keep?.(own);
			} catch (error) {
				if (!(error instanceof VerificationError)) throw error;
				fail(family, origin, error);
			}
	}

	/**
	 * Each family once it is optimized, and what to store of it. The records are in the order of the
	 * walk, whoever lowered them and whether they were optimized or reused, as the ones that come
	 * first are kept if there isn't room for all.
	 */
	function result() {
		optimizeLowered();
		if (records.size === 0) return { optimized, records };
		const order: Array<string> = [root.interface.family];
		const sortedRecords = new Map<string, StoredFamily>();
		for (let family = order.pop(); family !== undefined; family = order.pop()) {
			const product = products.get(family);
			if (product === undefined) continue;
			const record = records.get(family);
			if (record !== undefined) sortedRecords.set(family, record);
			for (const {
				interface: { family: child },
			} of product.made)
				order.push(child);
		}
		return { optimized, records: sortedRecords };
	}

	/**
	 * Lets go of what the families say of those in them, once they are joined. A module has all of
	 * its declarations lowered at once, so this would otherwise stay until the last is optimized.
	 */
	function forget(): void {
		if (!isStored) products.clear();
	}

	return {
		next,
		local,
		optimizeLowered,
		products,
		forget,
		/** By family, what went wrong so far. */
		failures: () => failures,
		result,
		context,
		names,
		limits,
		hasPending: () => pending.length > 0,
	};
}

export type FamilyWalk = ReturnType<typeof pendingFamilies>;

export function runPendingFamilies(walk: FamilyWalk): void {
	walk.next(true);
}

type Ready = {
	readonly walk: FamilyWalk;
	readonly task: ReadyFamily;
	readonly costUs: number;
};

function familyCostUs({ input }: FamilyTask): number {
	let operations = input.written.body[Header.operations]!;
	for (const { body } of input.fields) operations += body[Header.operations]!;
	// Estimated from the driver's 100 µs per source parenthesis, spread over a
	// typical call/branch's HIR and excluding the driver's 40% emission share.
	// Batch CPU, HIR operation count and codec time in the trace price this guess.
	return 10 * operations;
}

/** Owns readiness across declarations as well as within a declaration. */
export async function runFamilyBatches(
	walks: ReadonlyArray<FamilyWalk>,
	batches: FamilyBatches,
): Promise<void> {
	const active = new Set(walks);
	const ready: Array<Ready> = [];
	const replay: Array<Ready> = [];
	const running = new Map<FamilyBatchTicket, ReadonlyArray<Ready>>();
	const completed: Array<
		readonly [FamilyBatchTicket, ReadonlyArray<FamilyOutcome> | undefined]
	> = [];
	function refill(walk: FamilyWalk): void {
		const task = walk.next();
		if (task !== undefined) ready.push({ walk, task, costUs: familyCostUs(task) });
	}
	function accept(
		ticket: FamilyBatchTicket,
		results: ReadonlyArray<FamilyOutcome> | undefined,
	): void {
		const items = running.get(ticket);
		if (items === undefined) return;
		running.delete(ticket);
		for (const [index, item] of items.entries()) {
			// A refused or lost attempt is pure work. Replay it once here
			// without asking any other participant to try that input again.
			if (results === undefined) replay.push(item);
			else {
				item.task.finish(results[index]!);
				active.add(item.walk);
			}
		}
	}
	const lowered = new Set<FamilyWalk>();
	let loweredUs = 0;
	function local({ walk, task, costUs }: Ready): void {
		walk.local(task);
		active.add(walk);
		lowered.add(walk);
		loweredUs += costUs;
		if (loweredUs >= batches.minimumUs) optimizeLowered();
	}
	function optimizeLowered(): void {
		for (const walk of lowered) walk.optimizeLowered();
		lowered.clear();
		loweredUs = 0;
	}

	// All declarations are already selected in source order. The first miss of
	// each can be sent together, and completion exposes its children immediately.
	while (active.size > 0 || ready.length > 0 || replay.length > 0 || running.size > 0) {
		batches.check();
		for (const [ticket, results] of completed.splice(0)) accept(ticket, results);
		let room = batches.room();
		if (room > 0) {
			// The owner keeps the first, so only what comes after that can be lent.
			let wantUs = batches.minimumUs * room;
			for (const { costUs } of ready.slice(1)) wantUs -= costUs;
			for (const walk of active) {
				if (wantUs <= 0 || batches.isSliceOver()) break;
				active.delete(walk);
				while (walk.hasPending()) {
					const from = ready.length;
					refill(walk);
					if (from > 0 && ready.length > from) wantUs -= ready.at(-1)!.costUs;
					if (wantUs <= 0 || batches.isSliceOver()) {
						if (walk.hasPending()) active.add(walk);
						break;
					}
				}
			}
			// A batch always leaves one ready miss for the owner when there is one.
			// Keep the remainder in readiness order so a refused offer can run locally.
			while (room-- > 0 && ready.length > 1) {
				const first = ready.at(-1)!;
				const items: Array<Ready> = [];
				let costUs = 0;
				for (let at = ready.length - 1; at > 0; at--) {
					const item = ready[at]!;
					if (item.walk.context !== first.walk.context) break;
					items.push(item);
					costUs += item.costUs;
					if (costUs >= batches.minimumUs) break;
				}
				if (costUs < batches.minimumUs) break;
				const ticket = batches.offer(
					items.map(({ task }) => task),
					first.walk.context,
					first.walk.names,
					first.walk.limits,
					costUs,
				);
				if (ticket === undefined) break;
				ready.length -= items.length;
				running.set(ticket, items);
				void ticket.result.then((results) => {
					completed.push([ticket, results]);
				});
			}
		}
		const walk = active.values().next().value;
		if (ready.length === 0 && replay.length === 0 && walk !== undefined) {
			active.delete(walk);
			refill(walk);
		}
		const item = replay.pop() ?? ready.pop();
		if (item !== undefined) local(item);
		else if (loweredUs > 0) optimizeLowered();
		else if (active.size === 0 && running.size > 0) {
			// A posted message is immutable, but ownership is still in its claim cell.
			// If a worker already acquired it, only its reply or loss can end the wait.
			const ticket = [...running.keys()].find((candidate) => candidate.takeBack());
			if (ticket !== undefined) accept(ticket, undefined);
			else {
				const began = performance.now();
				await Promise.race([...running.keys()].map(({ result }) => result));
				batches.waited(performance.now() - began);
			}
		}
		await batches.pause();
	}
	optimizeLowered();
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

export function declarationSummaryInputs(
	{
		hostInitializers,
		imports,
		optionalInitializer,
		initializesImports,
		moduleCells,
		loaded,
	}: OptimizeDeclarationInputs,
	name: string,
	kind: "module" | "function",
	lateTableReads: ReadonlyArray<string>,
): ReadonlyArray<unknown> {
	const members = [kind === "module" ? moduleCells : undefined, lateTableReads];
	if (name === MODULE_BODY)
		return [...members, [...hostInitializers], optionalInitializer];
	if (name === ENTRY_LAUNCHER) return [...members, initializesImports];
	if (name === COMMONJS_WRAPPER) {
		const required = new Set<string>();
		for (const { require } of imports) {
			if (require === undefined) continue;
			const specifier = canonicalHostSpecifier(require);
			if (hostImportSlot(specifier, "default") >= 0) required.add(specifier);
		}
		return [...members, [...required], loaded];
	}
	return members;
}

export function optimizationKey(
	digest: Digest,
	inputs: OptimizeDeclarationInputs,
	summaryInputs: ReadonlyArray<unknown>,
): string {
	const { limits, runtimeSource, contracts, mutablePrimordials, id, role } = inputs;
	return familyKey(digest, [
		"declaration-optimization-v2",
		limits,
		runtimeSource,
		contracts,
		mutablePrimordials,
		id,
		role,
		summaryInputs,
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
