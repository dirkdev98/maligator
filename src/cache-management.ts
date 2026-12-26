import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statfsSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import * as path from "node:path";
import { writeFileAtomically } from "./atomic-file.ts";
import {
	assertUsableMaligatorCacheRoot,
	COMPILER_STORE_DIRECTORY,
	compilerStoreCacheRoot,
	MALIGATOR_CACHE_LAYOUT,
	maligatorCacheBaseDirectory,
	maligatorCacheDirectory,
} from "./cache-root.ts";
import { DiskFullError, diskFullOr } from "./disk-full.ts";
import { removeAtProcessEnd, removeBeforeProcessEnd } from "./process-scratch.ts";
import { processIsAlive } from "./process-state.ts";
import {
	abandonedStoreTemporary,
	COMPILER_AREAS,
	COMPILER_FAMILY,
	COMPILER_STORE_MARKER,
	COMPILER_TEMPORARY,
	compilerStoreEntries,
} from "./store/inventory.ts";
import { bootTag, isCurrentBoot } from "./store/process.ts";

const GIB = 1024 ** 3;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LEASE_DIRECTORY = ".leases";
const PRUNE_LOCK = ".prune-lock";
const ARTIFACT_READERS = ".artifact-readers-v1";
const ARTIFACT_PUBLICATIONS = ".artifact-publications-v1";
const ARTIFACT_REMOVAL = "artifact-removal";
const PUBLICATION_COMPLETE = "complete";
// Older installations treat these families as unmanaged and never sweep their entries.
export const ARTIFACT_STORE_DIRECTORY = "artifact-store-v3";
export const FRONTEND_ARTIFACT_DIRECTORY = "frontend-v3";
export const BUILD_FRONTEND_DIRECTORY = "build-frontend-v3";
export const LINKED_IMAGE_DIRECTORY = "linked-images-v3";
export const NATIVE_RENDER_DIRECTORY = "native-render-v1";
/** Programs that commands run themselves: a directory per digest, touched on each use. */
export const PROGRAM_DIRECTORY = "programs";
const ACTION_STORES = ["artifact-store-v2", ARTIFACT_STORE_DIRECTORY];
const PINNED_FAMILIES = new Set([
	...ACTION_STORES,
	"frontend-v2",
	FRONTEND_ARTIFACT_DIRECTORY,
	"build-frontend-v2",
	BUILD_FRONTEND_DIRECTORY,
	LINKED_IMAGE_DIRECTORY,
	PROGRAM_DIRECTORY,
]);
const PUBLICATION_SCRATCH = "publication-scratch";
const ZIG_LOCAL = "zig/local";
const ZIG_LOCAL_PRUNE = "zig-local";
const TEST_SUITE_SMOKE_FILE = "test-suite-smoke.json";
/** Prefixes the family of an entry in a directory that this version doesn't write. */
const UNOWNED_FAMILY = "unowned/";
/**
 * Another version may still be in use in a project now and then, and this one knows
 * nothing about how it uses its files, so they go by age alone, whatever the budget.
 */
const UNOWNED_AGE_MS = 30 * DAY;
const GLOBAL_CLEAR_LOCK = ".clear-lock";
const LEASE_HEARTBEAT_MS = 30_000;
const LEASE_STALE_AFTER_MS = 10 * 60 * 1000;
const RUST_WORK_FAMILIES = new Set(["rust", "rust-tests"]);
const RUST_ACTION_FAMILY = "actions/rust-library";
const USAGE_FILE = ".usage.json";
const USAGE_JOURNAL = ".usage-journal";
const PRIVATE_TEST_RESERVATIONS = ".private-test-cache-reserved";
const MAINTENANCE_MARKER = ".maintenance-started";
/** Entries used this recently may belong to a command that is still running. */
const PROTECTION_MS = HOUR;
const LINKED_BINARY_FAMILY = "actions/linked-binary";
/**
 * Linked binaries are most of the cache's growth: each native test links its own, about
 * 100 MB, and every source change makes a tree's earlier ones unreachable. A command runs
 * a copy it materialized from the cache, never the cached file, and relinking costs about
 * half a second, so maintenance evicts them by recency once they sit unused this long,
 * instead of letting an hour of test runs pile up beyond the budget. Programs are as
 * large and as cheap to link again, and a pin keeps the ones that still run.
 */
const LINKED_BINARY_PROTECTION_MS = 2 * MINUTE;
/** Below this much free space maintenance starts at once and protects less. */
const DISK_RESERVE_BYTES = 10 * GIB;
const LOW_DISK_PROTECTION_MS = 10 * MINUTE;
const MAINTENANCE_INTERVAL_MS = DAY;
/** Each run scans the whole cache; while builds keep it over budget, it reruns this often. */
const MAINTENANCE_RETRY_MS = 2 * MINUTE;
/**
 * Test workers hold no lease and can add gigabytes before any command ends, so a process
 * that has published this much checks whether maintenance is due.
 */
const GROWTH_CHECK_BYTES = 64 * 1024 ** 2;
const ROOMY_VOLUME_BYTES = 200 * GIB;

interface CacheFamilyPolicy {
	path: string;
	keep: number;
	entryKind?: "children" | "grandchildren" | "self" | "files";
}

const CACHE_FAMILIES: Array<CacheFamilyPolicy> = [
	{ path: PROGRAM_DIRECTORY, keep: 8 },
	{ path: "build-frontend", keep: 64, entryKind: "grandchildren" },
	{ path: "build-frontend-v2", keep: 64, entryKind: "grandchildren" },
	{ path: BUILD_FRONTEND_DIRECTORY, keep: 64, entryKind: "files" },
	{ path: "build-fragments", keep: 64, entryKind: "grandchildren" },
	{ path: "dependency-fragments", keep: 64, entryKind: "grandchildren" },
	{ path: "test", keep: 64, entryKind: "grandchildren" },
	{ path: "frontend", keep: 512, entryKind: "grandchildren" },
	{ path: "frontend-v2", keep: 512, entryKind: "grandchildren" },
	{ path: FRONTEND_ARTIFACT_DIRECTORY, keep: 512, entryKind: "files" },
	{ path: LINKED_IMAGE_DIRECTORY, keep: 128, entryKind: "files" },
	// One directory per compiler identity; an older compiler's renders never restore.
	{ path: NATIVE_RENDER_DIRECTORY, keep: 2 },
	{ path: "compiler-wire", keep: 2 },
	{ path: "test262-corpora", keep: 2 },
	{ path: "test262-artifacts", keep: 2 },
	// ProgramImages are grouped by compiler generation; retain one complete
	// generation rather than a few hundred arbitrary corpus entries.
	{ path: "test262-program-images", keep: 1 },
	{ path: "test262-wires", keep: 512, entryKind: "grandchildren" },
	{ path: "toolchains", keep: 8 },
	{ path: "runtime-packs", keep: 16 },
	{ path: "portable-runners", keep: 16 },
	{ path: "source-digests", keep: 8 },
	// ThinLTO objects of other versions; each file is independent and safe to remove.
	{ path: "thinlto", keep: 0, entryKind: "grandchildren" },
	{ path: "work", keep: 2, entryKind: "grandchildren" },
];

export interface CacheEntry {
	path: string;
	family: string;
	bytes: number;
	lastUsedMs: number;
}

export interface CacheStatus {
	root: string;
	totalBytes: number;
	managedBytes: number;
	entries: Array<CacheEntry>;
	activeLeases: number;
	activeCommands: Array<ActiveCacheCommand>;
}

export interface ActiveCacheCommand {
	pid: number;
	startedAt: number;
	command: string;
}

export interface CachePruneResult extends CacheStatus {
	targetBytes: number;
	removedBytes: number;
	removed: Array<CacheEntry>;
	dryRun: boolean;
}

export interface CacheClearResult extends CacheStatus {
	removedBytes: number;
	removed: Array<CacheEntry>;
}

export interface CachePruneOptions {
	/** Test-only interruption after one compiler entry has been unlinked. */
	fault?: "stop-after-compiler-removal";
	cacheRoot?: string;
	/** Size to prune back to; defaults to the budget's target. */
	maxBytes?: number;
	minAgeMs?: number;
	/**
	 * Entries used within this window are never removed, even in an emergency. Linked
	 * binaries and programs use a shorter one.
	 */
	protectMs?: number;
	dryRun?: boolean;
	nowMs?: number;
	freeBytes?: number;
	environment?: NodeJS.ProcessEnv;
}

export interface CacheBudget {
	/** Size at which maintenance prunes the cache. */
	maxBytes: number;
	/** Size maintenance prunes back to. */
	targetBytes: number;
}

export interface CacheUsage {
	schema: 1;
	bytes: number;
	measuredAt: number;
	removedBytes: number;
}

export interface CacheLease {
	path?: string;
	release(): void;
}

function cacheRoot(override?: string): string {
	const root = maligatorCacheDirectory(override);
	assertUsableMaligatorCacheRoot(root);
	return root;
}

function globalClearLock(root: string): string | undefined {
	return path.resolve(root) === maligatorCacheDirectory()
		? path.join(maligatorCacheBaseDirectory(), GLOBAL_CLEAR_LOCK)
		: undefined;
}

/**
 * Whether a process is deleting the whole cache. The lock of one that was killed no longer
 * counts. Earlier releases put no owner in it, and no clear takes an hour.
 */
function clearIsActive(lock: string | undefined): boolean {
	if (lock === undefined) return false;
	try {
		const { mtimeMs } = statSync(lock);
		const owner = readdirSync(lock).find((name) => LOCK_OWNER.test(name));
		return owner === undefined ? Date.now() - mtimeMs < HOUR : ownerIsAlive(owner);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

function compilerStoreClearLock(store: string): string | undefined {
	const real = realpathSync(store);
	const version = path.dirname(real);
	return path.basename(real) === COMPILER_STORE_DIRECTORY &&
		path.basename(version) === MALIGATOR_CACHE_LAYOUT
		? path.join(path.dirname(version), GLOBAL_CLEAR_LOCK)
		: undefined;
}

function treeSize(target: string, visit?: (stats: Stats) => void): number {
	let stats;
	try {
		stats = lstatSync(target);
	} catch {
		return 0;
	}
	visit?.(stats);
	if (!stats.isDirectory()) return stats.size;
	let total = 0;
	for (const child of readdirSync(target))
		total += treeSize(path.join(target, child), visit);
	return total;
}

function entry(target: string, family: string): CacheEntry {
	const stats = statSync(target);
	return {
		path: target,
		family,
		bytes: treeSize(target),
		lastUsedMs: Math.max(stats.atimeMs, stats.mtimeMs, stats.birthtimeMs),
	};
}

function visibleChildren(directory: string): Array<string> {
	return readdirSync(directory, { withFileTypes: true })
		.filter((item) => !item.name.startsWith("."))
		.map((item) => path.join(directory, item.name));
}

function familyEntries(root: string, policy: CacheFamilyPolicy): Array<CacheEntry> {
	const familyPath = path.join(root, policy.path);
	if (policy.path === PROGRAM_DIRECTORY) return programEntries(familyPath);
	if (policy.entryKind === "files")
		return fileEntries(familyPath, () => policy.path, true);
	if (!existsSync(familyPath)) return [];
	if (policy.entryKind === "self") return [entry(familyPath, policy.path)];
	const children = visibleChildren(familyPath);
	if (policy.entryKind !== "grandchildren") {
		return children.map((target) => entry(target, policy.path));
	}
	return children.flatMap((directory) => {
		try {
			return visibleChildren(directory).map((target) => entry(target, policy.path));
		} catch {
			return [entry(directory, policy.path)];
		}
	});
}

function publicationScratchOwner(file: string): number | undefined {
	const match = /^\.(?:publish|claim)-([1-9]\d*)-/.exec(path.basename(file));
	return match === null ? undefined : Number(match[1]);
}

/** Reading a directory, as a scan does, can change its access time, so only its use counts. */
function programLastUsedMs(target: string): number {
	return statSync(target, { throwIfNoEntry: false })?.mtimeMs ?? 0;
}

function programEntries(directory: string): Array<CacheEntry> {
	if (!existsSync(directory)) return [];
	return readdirSync(directory).flatMap((name) => {
		const target = path.join(directory, name);
		if (name.startsWith("."))
			return publicationScratchOwner(name) === undefined
				? []
				: [entry(target, PUBLICATION_SCRATCH)];
		return [
			{
				path: target,
				family: PROGRAM_DIRECTORY,
				bytes: treeSize(target),
				lastUsedMs: programLastUsedMs(target),
			},
		];
	});
}

function walkFiles(
	directory: string,
	visit: (file: string, temporary: boolean) => void,
	includePublicationScratch: boolean,
): void {
	let children;
	try {
		children = readdirSync(directory, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	for (const item of children) {
		const target = path.join(directory, item.name);
		if (item.name.startsWith(".")) {
			if (includePublicationScratch && publicationScratchOwner(item.name) !== undefined)
				visit(target, true);
		} else if (item.isDirectory()) walkFiles(target, visit, includePublicationScratch);
		else if (item.isFile()) visit(target, false);
	}
}

function fileEntries(
	directory: string,
	family: (file: string) => string,
	includePublicationScratch: boolean,
): Array<CacheEntry> {
	const entries: Array<CacheEntry> = [];
	walkFiles(
		directory,
		(file, temporary) => {
			try {
				entries.push(entry(file, temporary ? PUBLICATION_SCRATCH : family(file)));
			} catch (error) {
				// Publication can rename a staged file while the inventory is reading it.
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		},
		includePublicationScratch,
	);
	return entries;
}

function actionEntries(
	root: string,
	includePublicationScratch = false,
): Array<CacheEntry> {
	const actionsRoot = path.join(root, "actions");
	return fileEntries(
		actionsRoot,
		(file) => {
			const relative = path.relative(actionsRoot, file).split(path.sep);
			return `actions/${relative[0] ?? "unknown"}`;
		},
		includePublicationScratch,
	);
}

function blobEntries(root: string, includePublicationScratch = false): Array<CacheEntry> {
	return fileEntries(
		path.join(root, "blobs", "sha256"),
		() => "blobs",
		includePublicationScratch,
	);
}

/** An entry that was last used when any file in it was. */
function treeEntry(target: string, family: string): CacheEntry {
	let lastUsedMs = 0;
	const bytes = treeSize(target, (stats) => {
		// This scan updates the access time of directories, but not of files.
		lastUsedMs = Math.max(
			lastUsedMs,
			stats.mtimeMs,
			stats.birthtimeMs,
			stats.isFile() ? stats.atimeMs : 0,
		);
	});
	return { path: target, family, bytes, lastUsedMs };
}

const zigOutputEntry = (target: string) => treeEntry(target, ZIG_LOCAL);

/** What other versions left in directories that no family of this one owns. */
function unownedEntries(root: string): Array<CacheEntry> {
	if (!existsSync(root)) return [];
	return visibleChildren(root)
		.filter(
			(directory) =>
				!MANAGED_ROOTS.has(path.basename(directory)) &&
				lstatSync(directory).isDirectory(),
		)
		.flatMap((directory) =>
			readdirSync(directory).map((name) =>
				treeEntry(path.join(directory, name), UNOWNED_FAMILY + path.basename(directory)),
			),
		);
}

function zigEntries(root: string): Array<CacheEntry> {
	const directory = path.join(root, "zig");
	if (!existsSync(directory)) return [];
	if (!lstatSync(directory).isDirectory()) return [entry(directory, "zig")];
	return visibleChildren(directory).flatMap((cache) => {
		const family = `zig/${path.basename(cache)}`;
		if (family !== ZIG_LOCAL || !lstatSync(cache).isDirectory())
			return [entry(cache, family)];
		return visibleChildren(cache).flatMap((item) =>
			path.basename(item) === "o" && lstatSync(item).isDirectory()
				? visibleChildren(item).map(zigOutputEntry)
				: [entry(item, family)],
		);
	});
}

type CacheLeaseRecord = ActiveCacheCommand;

function activeCacheCommands(
	root: string,
	cleanStale: boolean,
): Array<ActiveCacheCommand> {
	const directory = path.join(root, LEASE_DIRECTORY);
	if (!existsSync(directory)) return [];
	const active: Array<ActiveCacheCommand> = [];
	for (const name of readdirSync(directory)) {
		if (name.startsWith(".")) continue;
		const leasePath = path.join(directory, name);
		try {
			const record = JSON.parse(readFileSync(leasePath, "utf8")) as CacheLeaseRecord;
			const heartbeatIsRecent =
				Date.now() - statSync(leasePath).mtimeMs <= LEASE_STALE_AFTER_MS;
			if (
				Number.isInteger(record.pid) &&
				typeof record.startedAt === "number" &&
				typeof record.command === "string" &&
				// A blocking Zig invocation can outlive the heartbeat window.
				(heartbeatIsRecent || record.command === ZIG_LOCAL) &&
				processIsAlive(record.pid)
			) {
				active.push(record);
			} else if (cleanStale) rmSync(leasePath, { force: true });
		} catch {
			if (cleanStale) rmSync(leasePath, { force: true });
		}
	}
	return active.sort((left, right) => left.startedAt - right.startedAt);
}

function managedEntries(root: string): Array<CacheEntry> {
	if (existsSync(path.join(root, COMPILER_STORE_MARKER)))
		return compilerStoreEntries(root);
	return [
		...compilerStoreEntries(path.join(root, COMPILER_STORE_DIRECTORY)),
		...CACHE_FAMILIES.flatMap((policy) => familyEntries(root, policy)),
		...zigEntries(root),
		...unownedEntries(root),
		...actionEntries(root),
		...blobEntries(root),
		...ACTION_STORES.flatMap((name) => {
			const store = path.join(root, name);
			const includePublicationScratch = name === ARTIFACT_STORE_DIRECTORY;
			return [
				...actionEntries(store, includePublicationScratch),
				...blobEntries(store, includePublicationScratch),
			];
		}),
	];
}

const MANAGED_ROOTS = new Set([
	...CACHE_FAMILIES.map((policy) => policy.path.split("/")[0]!),
	"actions",
	"blobs",
	...ACTION_STORES,
	COMPILER_STORE_DIRECTORY,
	"zig",
]);

const pinnedFiles = new Set<string>();
const pinWait = new Int32Array(new SharedArrayBuffer(4));

/**
 * Pins live in append-only reader journals named `<pid>-<uuid>`: one per isolate and
 * cache root, plus one per compiler request a worker runs for a scope. `+<key>` pins an
 * artifact and `-<key>` drops one such pin; a key stays pinned while a live process's
 * journal holds more of the first. An append costs a fraction of the directory that
 * each pin used to create and remove, which dominated a warm `run`'s cache check.
 */
interface ReaderJournal {
	readonly file: string;
	readonly clearLock: string | undefined;
}

const readerId = `${process.pid}-${randomUUID()}`;
const readerJournals = new Map<string, ReaderJournal>();

function readerJournal(root: string): ReaderJournal {
	let journal = readerJournals.get(root);
	if (journal === undefined) {
		journal = {
			file: path.join(root, ARTIFACT_READERS, readerId),
			clearLock: globalClearLock(root),
		};
		readerJournals.set(root, journal);
		removeAtProcessEnd(journal.file);
	}
	return journal;
}

function appendReaderRecords(file: string, records: string): void {
	if (records === "") return;
	try {
		appendFileSync(file, records);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		mkdirSync(path.dirname(file), { recursive: true });
		appendFileSync(file, records);
	}
}

export interface CacheArtifactScope {
	readonly root: string;
	readonly id: string;
}

export interface TransferredCacheArtifactScope extends CacheArtifactScope {
	readonly borrowed: ReadonlyArray<string>;
}

export type CacheArtifactScopeReceipt = Array<
	readonly [file: string, newPinKey?: string]
>;

interface ScopedArtifactPin {
	readonly file: string;
	readonly key: string;
	readers: number;
}

interface CacheArtifactScopeGroup {
	pins: Map<string, ScopedArtifactPin>;
	scopes: number;
}

interface OwnedCacheArtifactScope {
	group: CacheArtifactScopeGroup;
	pins: Map<string, ScopedArtifactPin>;
	borrowed?: Array<ScopedArtifactPin>;
	closed: boolean;
}

const artifactScopeGroups = new Map<string, CacheArtifactScopeGroup>();
const ownedArtifactScopes = new WeakMap<CacheArtifactScope, OwnedCacheArtifactScope>();
const scopedArtifactPins = new AsyncLocalStorage<{
	root: string;
	pin(file: string): void;
}>();

/** The journal of the scope's current worker request; the scope id comes from a message. */
function transferJournal(scope: CacheArtifactScope): string {
	if (!/^[1-9]\d*-[0-9a-f-]{36}$/.test(scope.id))
		throw new Error("invalid Maligator cache artifact scope");
	return path.join(scope.root, ARTIFACT_READERS, scope.id);
}

/** Hold cache paths until the owner of the prepared generation joins its consumers. */
export function createCacheArtifactScope(
	root = maligatorCacheDirectory(),
): CacheArtifactScope {
	const scope = { root: path.resolve(root), id: `${process.pid}-${randomUUID()}` };
	let group = artifactScopeGroups.get(scope.root);
	if (group === undefined) {
		group = { pins: new Map(), scopes: 0 };
		artifactScopeGroups.set(scope.root, group);
	}
	group.scopes++;
	ownedArtifactScopes.set(scope, { group, pins: new Map(), closed: false });
	return scope;
}

function openArtifactScope(scope: CacheArtifactScope): OwnedCacheArtifactScope {
	const owned = ownedArtifactScopes.get(scope);
	if (owned === undefined || owned.closed)
		throw new Error("cache artifact scope is closed");
	return owned;
}

/**
 * Returns the record that adopts a pin a worker registered under `newPinKey`; its
 * transfer journal holds the artifact until the owner has appended that record.
 */
function retainScopedArtifact(
	scope: CacheArtifactScope,
	owned: OwnedCacheArtifactScope,
	file: string,
	newPinKey?: string,
): string {
	let record = "";
	let pin = owned.group.pins.get(file);
	if (pin === undefined) {
		const key = newPinKey ?? artifactPinKey(scope.root, file);
		if (newPinKey === undefined) {
			const journal = readerJournal(scope.root);
			registerArtifactPins(scope.root, [key], journal.file, journal.clearLock);
		} else record = `+${key}\n`;
		pin = { file, key, readers: 0 };
		owned.group.pins.set(file, pin);
	}
	if (!owned.pins.has(file)) {
		pin.readers++;
		owned.pins.set(file, pin);
	}
	return record;
}

/** Returns the record that drops the pin once its last reader releases it. */
function releaseScopedArtifact(
	group: CacheArtifactScopeGroup,
	pin: ScopedArtifactPin,
): string {
	if (pin.readers > 1) {
		pin.readers--;
		return "";
	}
	group.pins.delete(pin.file);
	return `-${pin.key}\n`;
}

/** Record the paths used by a generation compiled in its owner's isolate. */
export function withCacheArtifactScope<T>(
	scope: CacheArtifactScope | undefined,
	use: () => T,
): T {
	if (scope === undefined) return use();
	const owned = openArtifactScope(scope);
	return scopedArtifactPins.run(
		{
			root: scope.root,
			pin(file) {
				if (!owned.pins.has(file)) retainScopedArtifact(scope, owned, file);
			},
		},
		use,
	);
}

/** Lend existing pins until the worker replies or has stopped running the request. */
export function transferCacheArtifactScope(
	scope: CacheArtifactScope | undefined,
): TransferredCacheArtifactScope | undefined {
	if (scope === undefined) return undefined;
	const owned = openArtifactScope(scope);
	if (owned.borrowed !== undefined)
		throw new Error("cache artifact scope already transferred");
	// The owner removes the worker's journal when it settles the transfer, or exits.
	removeAtProcessEnd(transferJournal(scope));
	const borrowed = [...owned.group.pins.values()];
	for (const pin of borrowed) pin.readers++;
	owned.borrowed = borrowed;
	return { ...scope, borrowed: borrowed.map(({ file }) => file) };
}

export function withTransferredCacheArtifactScope<T extends object>(
	scope: TransferredCacheArtifactScope | undefined,
	use: () => T,
): T & { artifactPins?: CacheArtifactScopeReceipt } {
	if (scope === undefined) return use();
	const borrowed = new Set(scope.borrowed);
	const pins = new Map<string, string | undefined>();
	const journal = transferJournal(scope);
	const clearLock = globalClearLock(scope.root);
	return scopedArtifactPins.run(
		{
			root: scope.root,
			pin(file) {
				if (pins.has(file)) return;
				let key: string | undefined;
				if (!borrowed.has(file)) {
					key = artifactPinKey(scope.root, file);
					registerArtifactPins(scope.root, [key], journal, clearLock);
				}
				pins.set(file, key);
			},
		},
		() => ({ ...use(), artifactPins: [...pins] }),
	);
}

function finishClosedArtifactScope(
	scope: CacheArtifactScope,
	owned: OwnedCacheArtifactScope,
): void {
	ownedArtifactScopes.delete(scope);
	if (--owned.group.scopes === 0) artifactScopeGroups.delete(scope.root);
}

/** Adopt the worker's pins before returning its loan. An absent receipt discards the work. */
export function settleCacheArtifactScopeTransfer(
	scope: CacheArtifactScope | undefined,
	receipt: CacheArtifactScopeReceipt | undefined,
): void {
	if (scope === undefined) return;
	const owned = ownedArtifactScopes.get(scope);
	if (owned?.borrowed === undefined) return;
	const journal = readerJournal(scope.root).file;
	if (receipt !== undefined && !owned.closed) {
		let adopted = "";
		for (const [file, newPinKey] of receipt)
			adopted += retainScopedArtifact(scope, owned, file, newPinKey);
		appendReaderRecords(journal, adopted);
	}
	removeBeforeProcessEnd(transferJournal(scope));
	let released = "";
	for (const pin of owned.borrowed) released += releaseScopedArtifact(owned.group, pin);
	owned.borrowed = undefined;
	appendReaderRecords(journal, released);
	if (owned.closed) finishClosedArtifactScope(scope, owned);
}

export function releaseCacheArtifactScope(scope: CacheArtifactScope): void {
	const owned = ownedArtifactScopes.get(scope);
	if (owned === undefined || owned.closed) return;
	let released = "";
	for (const pin of owned.pins.values())
		released += releaseScopedArtifact(owned.group, pin);
	owned.pins.clear();
	owned.closed = true;
	appendReaderRecords(readerJournal(scope.root).file, released);
	if (owned.borrowed === undefined) finishClosedArtifactScope(scope, owned);
}

function pinDirectory(root: string, key: string, family: string): string {
	return path.join(root, family, key);
}

function removalPath(owner: string): string {
	return path.join(owner, ARTIFACT_REMOVAL);
}

function artifactPinKey(root: string, file: string): string {
	return hash("sha256", path.relative(root, file), "hex");
}

/** The pin key of the artifact a live sweep is removing, if any. */
function retiringArtifactKey(root: string): string | undefined {
	if (!existsSync(path.join(root, PRUNE_LOCK))) return undefined;
	try {
		const owner = pruneOwner(root);
		if (owner !== undefined && !ownerIsAlive(path.basename(owner))) return undefined;
		const [pid, retiringKey] = readFileSync(
			removalPath(owner ?? path.join(root, PRUNE_LOCK)),
			"utf8",
		).split("\n");
		return processIsAlive(Number(pid)) ? retiringKey : undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function retiringArtifact(root: string, key: string): boolean {
	return retiringArtifactKey(root) === key;
}

/**
 * A sweep writes its removal marker before it reads the journals, so either it sees
 * this record or the check after it sees the marker and waits for the removal.
 */
function registerArtifactPins(
	root: string,
	keys: ReadonlyArray<string>,
	journal: string,
	clearLock: string | undefined,
): void {
	appendReaderRecords(journal, keys.map((key) => `+${key}\n`).join(""));
	try {
		if (clearIsActive(clearLock)) throw new Error("Maligator cache clear is active");
		waitForArtifactRemoval(root, keys);
	} catch (error) {
		appendReaderRecords(journal, keys.map((key) => `-${key}\n`).join(""));
		throw error;
	}
}

function waitForArtifactRemoval(root: string, keys: ReadonlyArray<string>): void {
	for (;;) {
		const retiring = retiringArtifactKey(root);
		if (retiring === undefined || !keys.includes(retiring)) return;
		Atomics.wait(pinWait, 0, 0, 10);
	}
}

const COMPILER_PIN_NAME = /^(\d+)-[0-9a-f-]{36}\.([a-z0-9]+)$/;

function readerIsAlive(name: string): boolean {
	const compiler = COMPILER_PIN_NAME.exec(name);
	if (compiler !== null && !isCurrentBoot(compiler[2]!)) return false;
	const pid = Number(name.split("-", 1)[0]);
	return pid > 0 && processIsAlive(pid);
}

/** Opens one journal shared by the coordinator and the helpers of a compiler build. */
export function beginCompilerStorePins(store: string): string {
	const name = `${process.pid}-${randomUUID()}.${bootTag()}`;
	const directory = path.join(store, ARTIFACT_READERS);
	const file = path.join(directory, name);
	mkdirSync(store, { recursive: true });
	const clear = compilerStoreClearLock(store);
	if (clearIsActive(clear)) throw new Error("Maligator cache clear is active");
	mkdirSync(directory, { recursive: true });
	const marker = path.join(store, COMPILER_STORE_MARKER);
	if (!existsSync(marker)) writeFileSync(marker, "");
	writeFileSync(file, "", { flag: "wx" });
	removeAtProcessEnd(file);
	try {
		if (clearIsActive(clear))
			throw new Error("Maligator cache clear started concurrently");
	} catch (error) {
		removeBeforeProcessEnd(file);
		throw error;
	}
	return name;
}

export function endCompilerStorePins(store: string, name: string): void {
	removeBeforeProcessEnd(path.join(store, ARTIFACT_READERS, name));
}

export function pinCompilerArtifacts(
	store: string,
	files: ReadonlyArray<string>,
	name: string,
): void {
	if (!COMPILER_PIN_NAME.test(name)) throw new Error("invalid compiler store pin");
	const keys = files.map((file) => artifactPinKey(store, file));
	// A failed build can close its journal while a helper is still unwinding.
	const descriptor = openSync(
		path.join(store, ARTIFACT_READERS, name),
		constants.O_WRONLY | constants.O_APPEND,
	);
	try {
		writeFileSync(descriptor, keys.map((key) => `+${key}\n`).join(""));
	} finally {
		closeSync(descriptor);
	}
	waitForArtifactRemoval(store, keys);
}

/**
 * Keep a versioned cache path available through external consumers such as the linker.
 * Register before validating or opening the path. A sweep already committed to removal
 * must finish first so validation observes the post-sweep state.
 */
export function pinCacheArtifact(root: string, file: string): boolean {
	return pinCacheArtifacts(root, [file]);
}

/**
 * `pinCacheArtifact` for several paths under one root. They share one journal append and
 * one check for a clear or a sweep, the cost of pinning a single path.
 */
export function pinCacheArtifacts(root: string, files: ReadonlyArray<string>): boolean {
	try {
		holdCacheArtifacts(root, files);
		return true;
	} catch {
		return false;
	}
}

/** `pinCacheArtifacts` for a caller that can't go on without, and says why. */
export function holdCacheArtifacts(root: string, files: ReadonlyArray<string>): void {
	const unpinned = [
		...new Set(
			files.map((file) => path.resolve(file)).filter((file) => !pinnedFiles.has(file)),
		),
	];
	if (unpinned.length === 0) return;
	const scoped = scopedArtifactPins.getStore();
	if (
		scoped !== undefined &&
		(root === scoped.root || path.resolve(root) === scoped.root)
	) {
		for (const file of unpinned) scoped.pin(file);
		return;
	}
	const journal = readerJournal(root);
	registerArtifactPins(
		root,
		unpinned.map((file) => artifactPinKey(root, file)),
		journal.file,
		journal.clearLock,
	);
	for (const file of unpinned) pinnedFiles.add(file);
}

function registerPublicationPin(root: string, key: string, name: string): string {
	const clear = globalClearLock(root);
	if (clearIsActive(clear)) throw new Error("Maligator cache clear is active");
	const marker = path.join(pinDirectory(root, key, ARTIFACT_PUBLICATIONS), name);
	mkdirSync(marker, { recursive: true });
	try {
		if (clearIsActive(clear))
			throw new Error("Maligator cache clear started concurrently");
		while (retiringArtifact(root, key)) Atomics.wait(pinWait, 0, 0, 10);
		return marker;
	} catch (error) {
		rmSync(marker, { recursive: true, force: true });
		throw error;
	}
}

/**
 * Fence the manifest rename and hand its already pinned edges over to the sweep's
 * next inventory. A sweep that missed the manifest must see its publication pins,
 * even if the publisher has exited by the time the sweep gets to those paths.
 */
export function withCachePublicationPins(
	root: string,
	file: string,
	edges: ReadonlyArray<string>,
	publish: () => void,
): void {
	const name = `${process.pid}-${randomUUID()}`;
	const markers: Array<string> = [];
	try {
		for (const target of new Set([file, ...edges].map((target) => path.resolve(target))))
			markers.push(registerPublicationPin(root, artifactPinKey(root, target), name));
		publish();
	} finally {
		const sweeping = existsSync(path.join(root, PRUNE_LOCK));
		for (const marker of markers) {
			if (sweeping) writeFileSync(path.join(marker, PUBLICATION_COMPLETE), "");
			else {
				rmSync(marker, { recursive: true, force: true });
				removeEmptyPinDirectory(path.dirname(marker));
			}
		}
	}
}

/** Limit private test fixture stores that live under their runner's disposable root. */
export function privateTestCacheLimit(root: string): number | undefined {
	const testRoot = process.env.MAL_TEST_CACHE_ROOT;
	const configured = process.env.MAL_TEST_CACHE_MAX_BYTES;
	if (testRoot === undefined || configured === undefined) return undefined;
	const relative = path.relative(testRoot, root);
	if (
		relative === ".." ||
		relative.startsWith(`..${path.sep}`) ||
		path.isAbsolute(relative)
	)
		return undefined;
	const limit = Number(configured);
	if (!Number.isSafeInteger(limit) || limit <= 0)
		throw new RangeError("MAL_TEST_CACHE_MAX_BYTES must be a positive integer");
	return limit;
}

/** Charge each staged write under the store lock. Recount when reservations fill it. */
export function reservePrivateTestCacheSpace(
	root: string,
	bytes: number,
	limit: number,
): void {
	const file = path.join(root, PRIVATE_TEST_RESERVATIONS);
	let reserved: number;
	try {
		reserved = Number(readFileSync(file, "utf8"));
	} catch {
		reserved = Number.NaN;
	}
	if (!Number.isSafeInteger(reserved) || reserved < 0 || reserved + bytes > limit)
		reserved = treeSize(root);
	if (reserved + bytes > limit)
		throw new Error(
			`private test cache at '${root}' cannot stage ${bytes} bytes within its ${limit}-byte limit`,
		);
	// An interrupted write or a replacement can leave unused reservations. The
	// next recount drops them after the publisher's store lock has been released.
	writeFileAtomically(file, String(reserved + bytes));
}

function pinEntries(directory: string): Array<string> {
	try {
		return readdirSync(directory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

function removeEmptyPinDirectory(directory: string): void {
	try {
		// A reader registering during this scan may have made the bucket nonempty.
		rmdirSync(directory);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
	}
}

function livePublicationPins(directory: string, clean: boolean): boolean {
	let pinned = false;
	for (const name of pinEntries(directory)) {
		const marker = path.join(directory, name);
		const pid = Number(name.split("-", 1)[0]);
		if (
			pid > 0 &&
			processIsAlive(pid) &&
			!existsSync(path.join(marker, PUBLICATION_COMPLETE))
		)
			pinned = true;
		else if (clean) rmSync(marker, { recursive: true, force: true });
	}
	if (clean && !pinned) removeEmptyPinDirectory(directory);
	return pinned;
}

interface JournalPosition {
	inode: number;
	offset: number;
	readonly counts: Map<string, number>;
}

/** Counts the complete records appended since `position`; a writer may be mid-append. */
function readJournal(file: string, position: JournalPosition): void {
	let descriptor: number;
	try {
		descriptor = openSync(file, "r");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		position.offset = 0;
		position.counts.clear();
		return;
	}
	try {
		const stats = fstatSync(descriptor);
		if (stats.ino !== position.inode) {
			position.inode = stats.ino;
			position.offset = 0;
			position.counts.clear();
		}
		if (stats.size <= position.offset) return;
		const bytes = Buffer.allocUnsafe(stats.size - position.offset);
		const length = readSync(descriptor, bytes, 0, bytes.length, position.offset);
		const text = bytes.toString("latin1", 0, length);
		const end = text.lastIndexOf("\n") + 1;
		for (const record of text.slice(0, end).split("\n")) {
			if (record === "") continue;
			const key = record.slice(1);
			position.counts.set(
				key,
				(position.counts.get(key) ?? 0) + (record[0] === "+" ? 1 : -1),
			);
		}
		position.offset += end;
	} finally {
		closeSync(descriptor);
	}
}

/** The keys live readers of one cache root pin, reread incrementally during a sweep. */
class ArtifactReaders {
	readonly #directory: string;
	readonly #journals = new Map<string, JournalPosition>();

	constructor(root: string) {
		this.#directory = path.join(root, ARTIFACT_READERS);
	}

	pinned(key: string): boolean {
		for (const name of pinEntries(this.#directory)) {
			if (!readerIsAlive(name)) continue;
			let position = this.#journals.get(name);
			if (position === undefined) {
				position = { inode: -1, offset: 0, counts: new Map() };
				this.#journals.set(name, position);
			}
			readJournal(path.join(this.#directory, name), position);
			if ((position.counts.get(key) ?? 0) > 0) return true;
		}
		return false;
	}
}

/** Removes the pins of exited processes and reports whether live ones remain. */
function sweepArtifactPins(root: string): boolean {
	let live = false;
	const readers = path.join(root, ARTIFACT_READERS);
	for (const name of pinEntries(readers)) {
		const file = path.join(readers, name);
		if (!readerIsAlive(name)) {
			rmSync(file, { recursive: true, force: true });
			continue;
		}
		const position: JournalPosition = { inode: -1, offset: 0, counts: new Map() };
		readJournal(file, position);
		// A compiler build also fences clear before it has encountered its first artifact.
		if (
			COMPILER_PIN_NAME.test(name) ||
			[...position.counts.values()].some((count) => count > 0)
		)
			live = true;
	}
	const publications = path.join(root, ARTIFACT_PUBLICATIONS);
	for (const key of pinEntries(publications))
		if (livePublicationPins(path.join(publications, key), true)) live = true;
	return live;
}

/** The current sweeper owns the removal marker under its existing cache-wide lock. */
function removeCacheArtifact(
	root: string,
	file: string,
	dryRun: boolean,
	readers: ArtifactReaders,
	owner: string,
	hasPublicationPins = true,
	stopAfterUnlink = false,
): boolean {
	const key = artifactPinKey(root, file);
	const publications = pinDirectory(root, key, ARTIFACT_PUBLICATIONS);
	if (dryRun)
		return (
			!readers.pinned(key) &&
			(!hasPublicationPins || !livePublicationPins(publications, false))
		);
	const removal = removalPath(owner);
	writeFileAtomically(removal, `${process.pid}\n${key}\n`);
	try {
		// A completed publication can still be absent from this sweep's inventory.
		if (
			readers.pinned(key) ||
			(hasPublicationPins && pinEntries(publications).length > 0)
		)
			return false;
		rmSync(file, { recursive: hasPublicationPins, force: true });
		if (stopAfterUnlink) process.kill(process.pid, "SIGSTOP");
		return true;
	} finally {
		rmSync(removal, { force: true });
	}
}

/**
 * Removes programs in `programs/` that a command replaced, at once rather than with the
 * next prune, except one that a live process holds. A sweep that is running removes the
 * others instead.
 */
export function discardPrograms(root: string, files: ReadonlyArray<string>): void {
	let owner: string;
	try {
		owner = acquirePruneLock(root);
	} catch {
		return;
	}
	try {
		const readers = new ArtifactReaders(root);
		for (const file of files)
			removeCacheArtifact(root, path.dirname(file), false, readers, owner);
	} finally {
		releasePruneLock(owner);
	}
}

function unmanagedBytes(root: string): number {
	if (!existsSync(root)) return 0;
	const compiler = existsSync(path.join(root, COMPILER_STORE_MARKER));
	// Dot entries are the cache's own leases, locks and usage records.
	return readdirSync(root, { withFileTypes: true })
		.filter(
			(item) =>
				!item.name.startsWith(".") &&
				(compiler ? !COMPILER_AREAS.includes(item.name) : !item.isDirectory()),
		)
		.reduce((total, { name }) => total + treeSize(path.join(root, name)), 0);
}

/** Read the live command leases without walking the artifact store. */
export function inspectActiveCacheCommands(
	cacheRootOverride?: string,
): Array<ActiveCacheCommand> {
	return activeCacheCommands(cacheRoot(cacheRootOverride), false);
}

export function inspectMaligatorCache(cacheRootOverride?: string): CacheStatus {
	const root = cacheRoot(cacheRootOverride);
	const entries = managedEntries(root);
	const activeCommands = activeCacheCommands(root, false);
	const managedBytes = entries.reduce((total, item) => total + item.bytes, 0);
	return {
		root,
		totalBytes: managedBytes + unmanagedBytes(root),
		managedBytes,
		entries,
		activeLeases: activeCommands.length,
		activeCommands,
	};
}

export function createCacheLease(
	command: string,
	cacheRootOverride?: string,
): CacheLease {
	const root = cacheRoot(cacheRootOverride);
	const directory = path.join(root, LEASE_DIRECTORY);
	const leasePath = path.join(directory, `${process.pid}-${randomUUID()}.json`);
	const clearLockPath = globalClearLock(root);
	if (clearIsActive(clearLockPath)) {
		throw new Error("Maligator cache clear is active; retry the command shortly");
	}
	try {
		writeFileAtomically(
			leasePath,
			`${JSON.stringify({ pid: process.pid, startedAt: Date.now(), command } satisfies CacheLeaseRecord)}\n`,
		);
	} catch (error) {
		// What the command writes next finds the disk just as full, and ends it.
		if (diskFullOr(error) instanceof DiskFullError) return { release() {} };
		const code = (error as NodeJS.ErrnoException).code;
		process.stderr.write(
			`warning: unable to write Maligator cache lease in '${directory}'${code === undefined ? "" : ` (${code})`}; continuing without cache coordination. Set MALIGATOR_CACHE_DIR to a writable directory to restore cache coordination.\n`,
		);
		return { release() {} };
	}
	try {
		if (clearIsActive(clearLockPath))
			throw new Error("Maligator cache clear started concurrently; retry the command");
	} catch (error) {
		rmSync(leasePath, { force: true });
		throw error;
	}
	if (startCacheMaintenanceIfDue(root, { lowDiskOnly: true })) {
		process.stderr.write(
			`Maligator cache: less than ${formatCacheBytes(DISK_RESERVE_BYTES)} free on its volume; trimming it in the background.\n`,
		);
	}
	removeAtProcessEnd(leasePath);
	const heartbeat = setInterval(() => {
		try {
			const now = new Date();
			utimesSync(leasePath, now, now);
		} catch {
			// A concurrent maintenance failure or external removal must not abort the command.
		}
	}, LEASE_HEARTBEAT_MS);
	const hostTimer = heartbeat as unknown as { unref?: () => void };
	hostTimer.unref?.();
	let released = false;
	return {
		path: leasePath,
		release() {
			if (released) return;
			released = true;
			clearInterval(heartbeat);
			removeBeforeProcessEnd(leasePath);
			startCacheMaintenanceIfDue(root);
		},
	};
}

const zigLocalLeases = new Map<string, CacheLease>();

/** Reserve the shared local cache through the final compiler or linker invocation. */
export function reserveZigLocalCache(root: string, directory: string | undefined): void {
	if (
		directory === undefined ||
		path.resolve(directory) !== path.join(root, ZIG_LOCAL) ||
		zigLocalLeases.has(root)
	)
		return;
	const lease = createCacheLease(ZIG_LOCAL, root);
	if (lease.path === undefined) {
		throw new Error(
			"Unable to reserve the shared Zig cache. Set ZIG_LOCAL_CACHE_DIR to a writable directory outside the Maligator cache.",
		);
	}
	try {
		// Publish the lease first so a prune that starts after this check sees it.
		const wait = new Int32Array(new SharedArrayBuffer(4));
		for (;;) {
			let owner: number;
			try {
				const lock = path.join(
					pruneOwner(root) ?? path.join(root, PRUNE_LOCK),
					ZIG_LOCAL_PRUNE,
				);
				owner = Number(readFileSync(lock, "utf8"));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
				throw error;
			}
			if (!Number.isInteger(owner) || owner <= 0 || !processIsAlive(owner)) break;
			Atomics.wait(wait, 0, 0, 50);
		}
	} catch (error) {
		lease.release();
		throw error;
	}
	if (zigLocalLeases.size === 0) process.once("exit", releaseZigLocalCaches);
	zigLocalLeases.set(root, lease);
}

/** For a process that becomes another program, which keeps its id but runs no exit listener. */
export function releaseZigLocalCaches(): void {
	for (const lease of zigLocalLeases.values()) lease.release();
	zigLocalLeases.clear();
}

class CacheMaintenanceBusy extends Error {}
class CacheClearActive extends Error {}

const LOCK_OWNER = /^owner-(\d+)-([a-z0-9]+)-[0-9a-f-]{36}$/;

/** The name of the entry in a lock directory by which others see that its owner lives. */
const newLockOwner = () => `owner-${process.pid}-${bootTag()}-${randomUUID()}`;

function ownerIsAlive(name: string): boolean {
	const owner = LOCK_OWNER.exec(name);
	return owner !== null && isCurrentBoot(owner[2]!) && processIsAlive(Number(owner[1]));
}

function pruneOwner(root: string): string | undefined {
	const lock = path.join(root, PRUNE_LOCK);
	const owner = pinEntries(lock).find((name) => LOCK_OWNER.test(name));
	return owner === undefined ? undefined : path.join(lock, owner);
}

const PRUNE_CLAIM = /^\.prune-(recover-)?(owner-.+)$/;

function interruptedPruneRecovery(root: string): boolean {
	return pinEntries(root).some((name) => {
		const claim = PRUNE_CLAIM.exec(name);
		return claim?.[1] !== undefined && !ownerIsAlive(claim[2]!);
	});
}

/**
 * Releases before the owner protocol held the cache with an ownerless `.prune-lock`
 * and removed it only when the prune finished, so one killed midway left it behind
 * and blocked every later prune. The owner protocol never leaves an ownerless lock
 * without a claim beside it, and no prune holds the cache for an hour.
 */
function abandonedPruneLock(root: string, nowMs: number): boolean {
	try {
		return (
			pruneOwner(root) === undefined &&
			!pinEntries(root).some((name) => {
				const claim = PRUNE_CLAIM.exec(name);
				return claim !== null && (claim[1] !== undefined || ownerIsAlive(claim[2]!));
			}) &&
			nowMs - statSync(path.join(root, PRUNE_LOCK)).mtimeMs >= HOUR
		);
	} catch {
		return false;
	}
}

function retireAbandonedPruneLock(root: string): void {
	if (!abandonedPruneLock(root, Date.now())) return;
	// A claim name lets the next prune sweep the directory if this process dies
	// while deleting it. Only one contender's rename succeeds.
	const retired = path.join(
		root,
		`.prune-owner-${process.pid}-${bootTag()}-${randomUUID()}`,
	);
	try {
		renameSync(path.join(root, PRUNE_LOCK), retired);
	} catch {
		return;
	}
	rmSync(retired, { recursive: true, force: true });
}

function releasePruneLock(owner: string): void {
	const lock = path.dirname(owner);
	const claim = path.join(path.dirname(lock), `.prune-${path.basename(owner)}`);
	// Release the owner and its directory together, even if the process is killed
	// before it can clean up the claim.
	renameSync(lock, claim);
	rmSync(claim, { recursive: true, force: true });
}

function acquirePruneLock(root: string): string {
	const lock = path.join(root, PRUNE_LOCK);
	const defaultClear = globalClearLock(root);
	if (clearIsActive(defaultClear))
		throw new CacheClearActive("Maligator cache clear is active");
	mkdirSync(root, { recursive: true });
	const clear = defaultClear ?? compilerStoreClearLock(root);
	if (clearIsActive(clear)) throw new CacheClearActive("Maligator cache clear is active");
	retireAbandonedPruneLock(root);
	const previous = pruneOwner(root);
	const recovering =
		previous !== undefined
			? !ownerIsAlive(path.basename(previous))
			: existsSync(lock) && interruptedPruneRecovery(root);
	if (existsSync(lock) && !recovering)
		throw new CacheMaintenanceBusy("Maligator cache maintenance is already active");

	const id = newLockOwner();
	const claim = path.join(root, `.prune-${recovering ? "recover-" : ""}${id}`);
	const owner = path.join(lock, id);
	try {
		mkdirSync(path.join(claim, id), { recursive: true });
		// Its uniquely named child is the only part a second contender can retire.
		// A recovery claim lets the next sweep take over if this one dies after that unlink.
		if (previous !== undefined) rmSync(previous, { recursive: true, force: true });
		renameSync(claim, lock);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (!recovering || pruneOwner(root) !== undefined)
			rmSync(claim, { recursive: true, force: true });
		if (code === "ENOTEMPTY" || code === "EEXIST")
			throw new CacheMaintenanceBusy("Maligator cache maintenance is already active");
		throw error;
	}
	try {
		if (clearIsActive(clear))
			throw new CacheClearActive("Maligator cache clear started concurrently");
		for (const name of pinEntries(root)) {
			const pending = PRUNE_CLAIM.exec(name);
			if (pending !== null && !ownerIsAlive(pending[2]!))
				rmSync(path.join(root, name), { recursive: true, force: true });
		}
		return owner;
	} catch (error) {
		releasePruneLock(owner);
		throw error;
	}
}

function actionBlobDigests(file: string): Array<string> {
	try {
		const manifest = JSON.parse(readFileSync(file, "utf8")) as {
			schema?: unknown;
			outputs?: unknown;
		};
		if (manifest.schema !== 1 || !Array.isArray(manifest.outputs)) return [];
		return manifest.outputs.flatMap((output) => {
			if (typeof output !== "object" || output === null) return [];
			const digest = (output as { digest?: unknown }).digest;
			return typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest) ? [digest] : [];
		});
	} catch {
		return [];
	}
}

function actionBlobFiles(root: string, action: string): Array<string> {
	const family = path.relative(root, action).split(path.sep, 1)[0]!;
	const store = ACTION_STORES.includes(family) ? path.join(root, family) : root;
	return actionBlobDigests(action).map((digest) =>
		path.join(store, "blobs", "sha256", digest.slice(0, 2), digest.slice(2)),
	);
}

function retainedPerFamily(entries: Array<CacheEntry>, keep: number): Set<string> {
	return new Set(
		[...entries]
			.sort((left, right) => right.lastUsedMs - left.lastUsedMs)
			.slice(0, keep)
			.map((item) => item.path),
	);
}

function lastUsedMs(target: string): number {
	try {
		const stats = statSync(target);
		return Math.max(stats.atimeMs, stats.mtimeMs, stats.birthtimeMs);
	} catch {
		return 0;
	}
}

/** When the entry that a scan found was last used by now. */
function currentUseMs({ path: target, family }: CacheEntry): number {
	if (family === PROGRAM_DIRECTORY) return programLastUsedMs(target);
	return family.startsWith(UNOWNED_FAMILY)
		? treeEntry(target, family).lastUsedMs
		: lastUsedMs(target);
}

/** Scratch ownership stays with its process until the process exits. */
function scratchOwner(candidate: CacheEntry): number | undefined {
	if (candidate.family === PUBLICATION_SCRATCH)
		return publicationScratchOwner(candidate.path);
	if (candidate.family !== "work") return undefined;
	const pid = /^(\d+)-/.exec(path.basename(candidate.path))?.[1];
	return pid === undefined ? undefined : Number(pid);
}

function pruneLocked(
	root: string,
	owner: string,
	before: CacheStatus,
	options: Pick<CachePruneOptions, "fault"> &
		Required<
			Pick<CachePruneOptions, "maxBytes" | "minAgeMs" | "protectMs" | "nowMs" | "dryRun">
		>,
): CachePruneResult {
	const { maxBytes, minAgeMs, protectMs, nowMs, dryRun } = options;
	let projectedBytes = before.totalBytes;
	const emergency = before.totalBytes > maxBytes * 2;
	const removed: Array<CacheEntry> = [];
	const removedPaths = new Set<string>();
	const readers = new ArtifactReaders(root);
	const actions = before.entries.filter((candidate) =>
		candidate.family.startsWith("actions/"),
	);
	const actionEdges = new Map(
		actions.map((action) => [action.path, new Set(actionBlobFiles(root, action.path))]),
	);
	const linkedBinaryBlobs = new Set(
		actions
			.filter((candidate) => candidate.family === LINKED_BINARY_FAMILY)
			.flatMap((candidate) => [...actionEdges.get(candidate.path)!]),
	);
	const protectionMs = (candidate: CacheEntry): number =>
		candidate.family === LINKED_BINARY_FAMILY ||
		candidate.family === PROGRAM_DIRECTORY ||
		linkedBinaryBlobs.has(candidate.path)
			? Math.min(protectMs, LINKED_BINARY_PROTECTION_MS)
			: protectMs;
	const recordRemoval = (candidate: CacheEntry): void => {
		removedPaths.add(candidate.path);
		removed.push(candidate);
		projectedBytes -= candidate.bytes;
	};
	// Commands keep running while maintenance does, so a candidate that a command used
	// after the scan stays; any read that still races a removal sees an ordinary miss.
	const remove = (candidate: CacheEntry): boolean => {
		if (removedPaths.has(candidate.path)) return false;
		const staged = candidate.family === PUBLICATION_SCRATCH;
		if (!staged && !dryRun && nowMs - currentUseMs(candidate) < protectionMs(candidate))
			return false;
		if (
			!staged &&
			PINNED_FAMILIES.has(path.relative(root, candidate.path).split(path.sep, 1)[0]!)
		) {
			if (!removeCacheArtifact(root, candidate.path, dryRun, readers, owner))
				return false;
		} else if (!dryRun) rmSync(candidate.path, { recursive: true, force: true });
		recordRemoval(candidate);
		return true;
	};
	const eligible = (candidate: CacheEntry) => {
		const owner = scratchOwner(candidate);
		if (owner !== undefined && processIsAlive(owner)) return false;
		const age = nowMs - candidate.lastUsedMs;
		return age >= protectionMs(candidate) && (emergency || age >= minAgeMs);
	};

	// A crashed command leaves its scratch behind; it is garbage regardless of budget.
	for (const candidate of before.entries) {
		const owner = scratchOwner(candidate);
		if (
			owner !== undefined &&
			!processIsAlive(owner) &&
			(candidate.family === PUBLICATION_SCRATCH ||
				nowMs - candidate.lastUsedMs >= protectMs)
		)
			remove(candidate);
	}
	for (const candidate of before.entries)
		if (
			candidate.family.startsWith(UNOWNED_FAMILY) &&
			nowMs - candidate.lastUsedMs >= UNOWNED_AGE_MS
		)
			remove(candidate);

	const blobs = before.entries.filter((candidate) => candidate.family === "blobs");
	const blobByPath = new Map(blobs.map((candidate) => [candidate.path, candidate]));
	const references = new Map<string, number>();
	for (const files of actionEdges.values()) {
		for (const file of files) {
			references.set(file, (references.get(file) ?? 0) + 1);
		}
	}

	for (const blob of blobs
		.filter((candidate) => !references.has(candidate.path))
		.filter(eligible)
		.sort((left, right) => left.lastUsedMs - right.lastUsedMs)) {
		if (projectedBytes <= maxBytes) break;
		remove(blob);
	}

	const ordinary = before.entries.filter(
		(candidate) =>
			candidate.family !== "blobs" && !candidate.family.startsWith("actions/"),
	);
	const rustWork = (candidate: CacheEntry) =>
		candidate.family === "work" &&
		RUST_WORK_FAMILIES.has(path.basename(path.dirname(candidate.path)));
	const pruneOrdinaryFamily = (family: Array<CacheEntry>, keep: number) => {
		const retained = retainedPerFamily(family, keep);
		for (const candidate of family
			.filter((item) => !retained.has(item.path) && eligible(item))
			.sort((left, right) => left.lastUsedMs - right.lastUsedMs)) {
			if (projectedBytes <= maxBytes) break;
			remove(candidate);
		}
	};
	for (const policy of CACHE_FAMILIES) {
		pruneOrdinaryFamily(
			ordinary.filter(
				(candidate) => candidate.family === policy.path && !rustWork(candidate),
			),
			policy.keep,
		);
	}

	const zigOutputs = path.join(root, ZIG_LOCAL, "o");
	const zigCandidates = ordinary
		.filter((item) => path.dirname(item.path) === zigOutputs && eligible(item))
		.sort((left, right) => left.lastUsedMs - right.lastUsedMs);
	if (projectedBytes > maxBytes && zigCandidates.length > 0) {
		const lock = path.join(owner, ZIG_LOCAL_PRUNE);
		const trash = path.join(owner, "zig-local-trash");
		if (!dryRun) writeFileAtomically(lock, String(process.pid));
		try {
			if (
				!activeCacheCommands(root, false).some((lease) => lease.command === ZIG_LOCAL)
			) {
				// Zig can report a cache hit even when the output is missing. Its
				// private manifest format varies by version, so detach the manifest
				// store before evicting outputs. Delete the detached data after Zig
				// can open the cache again.
				const manifestPath = path.join(root, ZIG_LOCAL, "h");
				let first = true;
				for (const candidate of zigCandidates) {
					if (!dryRun) {
						const { lastUsedMs } = zigOutputEntry(candidate.path);
						if (lastUsedMs === 0 || nowMs - lastUsedMs < protectMs) continue;
					}
					if (first) {
						if (!dryRun) {
							mkdirSync(path.join(trash, "o"), { recursive: true });
							if (existsSync(manifestPath))
								renameSync(manifestPath, path.join(trash, "h"));
						}
						const manifests = ordinary.find((item) => item.path === manifestPath);
						if (manifests !== undefined) recordRemoval(manifests);
						first = false;
					}
					if (!dryRun)
						renameSync(
							candidate.path,
							path.join(trash, "o", path.basename(candidate.path)),
						);
					recordRemoval(candidate);
					if (projectedBytes <= maxBytes) break;
				}
			}
		} finally {
			if (!dryRun) rmSync(lock, { force: true });
		}
	}

	// Linked binaries are the cheapest entries to rebuild per byte, so they go first.
	const actionFamilies = [...new Set(actions.map((candidate) => candidate.family))].sort(
		(left, right) =>
			Number(right === LINKED_BINARY_FAMILY) - Number(left === LINKED_BINARY_FAMILY),
	);
	const pruneActionFamily = (familyName: string) => {
		const family = actions.filter((candidate) => candidate.family === familyName);
		const retained = retainedPerFamily(family, 8);
		for (const candidate of family
			.filter((item) => !retained.has(item.path) && eligible(item))
			.sort((left, right) => left.lastUsedMs - right.lastUsedMs)) {
			if (projectedBytes <= maxBytes) break;
			if (!remove(candidate)) continue;
			for (const file of actionEdges.get(candidate.path)!) {
				const remaining = (references.get(file) ?? 1) - 1;
				references.set(file, remaining);
				const blob = blobByPath.get(file);
				if (remaining === 0 && blob !== undefined) remove(blob);
			}
		}
	};
	for (const familyName of actionFamilies) {
		if (familyName !== RUST_ACTION_FAMILY) pruneActionFamily(familyName);
	}
	// Cargo products change less often than compiler work and generated actions.
	pruneOrdinaryFamily(ordinary.filter(rustWork), 2);
	for (const familyName of actionFamilies) {
		if (familyName === RUST_ACTION_FAMILY) pruneActionFamily(familyName);
	}

	const compiler = before.entries.filter((candidate) =>
		candidate.family.startsWith(COMPILER_FAMILY),
	);
	const nestedStore = path.join(root, COMPILER_STORE_DIRECTORY);
	let nestedOwner: string | undefined;
	try {
		if (
			existsSync(path.join(nestedStore, COMPILER_STORE_MARKER)) ||
			compiler.some((candidate) => candidate.path.startsWith(nestedStore + path.sep))
		) {
			try {
				nestedOwner = acquirePruneLock(nestedStore);
			} catch (error) {
				if (!(error instanceof CacheMaintenanceBusy)) throw error;
			}
			if (nestedOwner !== undefined && !dryRun) sweepArtifactPins(nestedStore);
		}
		const nestedReaders = new ArtifactReaders(nestedStore);
		for (const candidate of compiler
			.filter(
				(candidate) =>
					projectedBytes > maxBytes || candidate.family === COMPILER_TEMPORARY,
			)
			.sort(
				(left, right) =>
					left.lastUsedMs - right.lastUsedMs || left.path.localeCompare(right.path),
			)) {
			const nested = candidate.path.startsWith(nestedStore + path.sep);
			const compilerOwner = nested ? nestedOwner : owner;
			if (compilerOwner === undefined) continue;
			if (candidate.family === COMPILER_TEMPORARY) {
				if (
					!abandonedStoreTemporary(
						path.basename(candidate.path),
						candidate.lastUsedMs,
						nowMs,
					)
				)
					continue;
				if (!dryRun) rmSync(candidate.path, { force: true });
			} else {
				if (
					projectedBytes <= maxBytes ||
					(minAgeMs > 0 && nowMs - candidate.lastUsedMs < minAgeMs)
				)
					continue;
				if (
					!removeCacheArtifact(
						nested ? nestedStore : root,
						candidate.path,
						dryRun,
						nested ? nestedReaders : readers,
						compilerOwner,
						false,
						options.fault === "stop-after-compiler-removal",
					)
				)
					continue;
			}
			recordRemoval(candidate);
		}
	} finally {
		if (nestedOwner !== undefined) releasePruneLock(nestedOwner);
	}

	if (!dryRun && removed.some((candidate) => scratchOwner(candidate) === undefined)) {
		// The smoke marker means its native/runtime prerequisites are warm. Any
		// real artifact removal invalidates that premise, so the next gate must
		// use its cold-start fuse instead of reporting a false warm timeout.
		rmSync(path.join(root, TEST_SUITE_SMOKE_FILE), { force: true });
	}
	const removedBytes = removed.reduce((total, item) => total + item.bytes, 0);
	return {
		...before,
		totalBytes: Math.max(0, projectedBytes),
		managedBytes: Math.max(0, before.managedBytes - removedBytes),
		entries: before.entries.filter((item) => !removedPaths.has(item.path)),
		targetBytes: maxBytes,
		removedBytes,
		removed,
		dryRun,
	};
}

/**
 * Re-measures the cache around `measure`: growth recorded while it runs lands in a
 * fresh journal, so the next estimate starts from this measurement.
 */
function remeasure(
	root: string,
	nowMs: number,
	measure: () => { bytes: number; removedBytes: number },
): void {
	const journal = path.join(root, USAGE_JOURNAL);
	const rotated = `${journal}.${process.pid}-${randomUUID()}`;
	try {
		renameSync(journal, rotated);
	} catch {
		// Nothing was recorded since the last measurement.
	}
	const { bytes, removedBytes } = measure();
	writeFileAtomically(
		path.join(root, USAGE_FILE),
		`${JSON.stringify({ schema: 1, bytes, measuredAt: nowMs, removedBytes } satisfies CacheUsage)}\n`,
	);
	for (const name of readdirSync(root))
		if (name.startsWith(`${USAGE_JOURNAL}.`))
			rmSync(path.join(root, name), { force: true });
}

export function pruneMaligatorCache(options: CachePruneOptions = {}): CachePruneResult {
	const root = cacheRoot(options.cacheRoot);
	const nowMs = options.nowMs ?? Date.now();
	const dryRun = options.dryRun ?? false;
	const lockPath = acquirePruneLock(root);
	try {
		if (!dryRun) {
			activeCacheCommands(root, true);
			sweepArtifactPins(root);
		}
		let result: CachePruneResult | undefined;
		const prune = () => {
			const before = inspectMaligatorCache(root);
			const freeBytes = options.freeBytes ?? volumeFreeBytes(root);
			result = pruneLocked(root, lockPath, before, {
				maxBytes:
					options.maxBytes ??
					cacheBudget(freeBytes + before.totalBytes, options.environment).targetBytes,
				minAgeMs: options.minAgeMs ?? DEFAULT_CACHE_MIN_AGE_MS,
				protectMs: options.protectMs ?? PROTECTION_MS,
				nowMs,
				dryRun,
				...(options.fault === undefined ? {} : { fault: options.fault }),
			});
			return { bytes: result.totalBytes, removedBytes: result.removedBytes };
		};
		if (dryRun) prune();
		else remeasure(root, nowMs, prune);
		return result!;
	} finally {
		releasePruneLock(lockPath);
	}
}

export interface CacheMaintenanceResult {
	budget: CacheBudget;
	freeBytes: number;
	measuredBytes: number;
	pruned?: CachePruneResult;
}

/**
 * What background maintenance does: measure the cache, remove the scratch of finished
 * processes and, when it is over budget or its volume is short of space, prune it back.
 * Returns nothing if a maintenance, prune or clear holds the cache.
 */
export function maintainMaligatorCache(
	options: Pick<
		CachePruneOptions,
		"cacheRoot" | "nowMs" | "freeBytes" | "environment"
	> = {},
): CacheMaintenanceResult | undefined {
	const root = cacheRoot(options.cacheRoot);
	let lockPath: string;
	try {
		lockPath = acquirePruneLock(root);
	} catch (error) {
		if (error instanceof CacheMaintenanceBusy || error instanceof CacheClearActive)
			return undefined;
		throw error;
	}
	try {
		const nowMs = options.nowMs ?? Date.now();
		const freeBytes = options.freeBytes ?? volumeFreeBytes(root);
		activeCacheCommands(root, true);
		sweepArtifactPins(root);
		let result: CacheMaintenanceResult | undefined;
		remeasure(root, nowMs, () => {
			const before = inspectMaligatorCache(root);
			const budget = cacheBudget(freeBytes + before.totalBytes, options.environment);
			const lowDisk = freeBytes < DISK_RESERVE_BYTES;
			result = { budget, freeBytes, measuredBytes: before.totalBytes };
			const shortfall = lowDisk ? 2 * DISK_RESERVE_BYTES - freeBytes : 0;
			// Within budget, pruning to the current size removes only finished processes'
			// scratch, which leaks whenever a process is killed before its exit cleanup.
			result.pruned = pruneLocked(root, lockPath, before, {
				maxBytes:
					before.totalBytes <= budget.maxBytes && !lowDisk
						? before.totalBytes
						: Math.max(0, Math.min(budget.targetBytes, before.totalBytes - shortfall)),
				minAgeMs: 0,
				protectMs: lowDisk ? LOW_DISK_PROTECTION_MS : PROTECTION_MS,
				nowMs,
				dryRun: false,
			});
			return {
				bytes: result.pruned.totalBytes,
				removedBytes: result.pruned.removedBytes,
			};
		});
		return result;
	} finally {
		releasePruneLock(lockPath);
	}
}

/**
 * The size at which maintenance prunes and the size it prunes back to. A volume with
 * room to spare lets one cache hold several projects' work. The cache's own bytes
 * count as available so the tier does not flip as the cache fills the volume.
 */
export function cacheBudget(
	availableBytes: number,
	environment: NodeJS.ProcessEnv = process.env,
): CacheBudget {
	const configured = environment.MALIGATOR_CACHE_MAX_GB;
	if (configured !== undefined && configured !== "") {
		const gib = Number(configured);
		if (!Number.isFinite(gib) || gib <= 0)
			throw new Error(
				`MALIGATOR_CACHE_MAX_GB must be a positive number of GiB, got '${configured}'`,
			);
		return { maxBytes: gib * GIB, targetBytes: 0.75 * gib * GIB };
	}
	return availableBytes >= ROOMY_VOLUME_BYTES
		? { maxBytes: 100 * GIB, targetBytes: 40 * GIB }
		: { maxBytes: 20 * GIB, targetBytes: 15 * GIB };
}

export function volumeFreeBytes(root: string): number {
	let directory = path.resolve(root);
	while (!existsSync(directory) && path.dirname(directory) !== directory)
		directory = path.dirname(directory);
	const stats = statfsSync(directory);
	return stats.bavail * stats.bsize;
}

export function readCacheUsage(root: string): CacheUsage | undefined {
	try {
		const usage = JSON.parse(
			readFileSync(path.join(root, USAGE_FILE), "utf8"),
		) as Partial<CacheUsage>;
		return usage.schema === 1 &&
			typeof usage.bytes === "number" &&
			typeof usage.measuredAt === "number" &&
			typeof usage.removedBytes === "number"
			? (usage as CacheUsage)
			: undefined;
	} catch {
		return undefined;
	}
}

let uncheckedGrowthBytes = 0;

/** Notes bytes a command added, so the size estimate stays current without a scan. */
export function recordCacheGrowth(root: string, bytes: number): void {
	try {
		appendFileSync(path.join(root, USAGE_JOURNAL), `${bytes}\n`);
	} catch {
		// The next scheduled measurement corrects a missed record.
		return;
	}
	uncheckedGrowthBytes += bytes;
	if (uncheckedGrowthBytes < GROWTH_CHECK_BYTES) return;
	uncheckedGrowthBytes = 0;
	startCacheMaintenanceIfDue(root);
}

/** The last measurement plus recorded growth, or nothing before the first measurement. */
export function estimateCacheBytes(root: string): number | undefined {
	const usage = readCacheUsage(root);
	if (usage === undefined) return undefined;
	let recorded = 0;
	try {
		for (const line of readFileSync(path.join(root, USAGE_JOURNAL), "utf8").split("\n")) {
			const bytes = Number(line);
			if (line !== "" && Number.isSafeInteger(bytes) && bytes > 0) recorded += bytes;
		}
	} catch {
		// No growth recorded since the measurement.
	}
	return usage.bytes + recorded;
}

let maintenanceCommand: ReadonlyArray<string> | undefined;

/** How this host invokes its own CLI; the product binary is its own CLI. */
export function setCacheMaintenanceCommand(command: ReadonlyArray<string>): void {
	maintenanceCommand = command;
}

function launchMaintenance(): void {
	const [executable, ...args] = maintenanceCommand ?? [
		process.execPath,
		path.join(import.meta.dirname, "index.ts"),
	];
	// Through a shell that ends at once, so it is no child of this process, which may become
	// an application that would never collect it. `set -m` gives it a process group.
	spawnSync(
		"/bin/sh",
		["-c", 'set -m; "$0" "$@" &', executable!, ...args, "cache", "maintain"],
		{ stdio: "ignore" },
	);
}

export interface CacheMaintenanceTrigger {
	/** Only start for a volume short of space, as at the start of a command. */
	lowDiskOnly?: boolean;
	nowMs?: number;
	freeBytes?: number;
	environment?: NodeJS.ProcessEnv;
}

/**
 * Starts background maintenance of the user's cache when it is due. Costs a free-space
 * query and two small reads, and never delays or fails the calling command. CI runners
 * are discarded after each job and save their cache explicitly, so they opt out.
 */
export function startCacheMaintenanceIfDue(
	root: string,
	trigger: CacheMaintenanceTrigger = {},
): boolean {
	try {
		const environment = trigger.environment ?? process.env;
		if (
			environment.MALIGATOR_CACHE_MAINTENANCE === "off" ||
			environment.CI === "true" ||
			path.resolve(root) !== maligatorCacheDirectory(undefined, environment)
		)
			return false;
		const nowMs = trigger.nowMs ?? Date.now();
		const freeBytes = trigger.freeBytes ?? volumeFreeBytes(root);
		let due = freeBytes < DISK_RESERVE_BYTES;
		if (!due && trigger.lowDiskOnly !== true) {
			const usage = readCacheUsage(root);
			const estimate = estimateCacheBytes(root);
			due =
				usage === undefined ||
				estimate === undefined ||
				nowMs - usage.measuredAt >= MAINTENANCE_INTERVAL_MS ||
				estimate > cacheBudget(freeBytes + estimate, environment).maxBytes;
		}
		if (!due) return false;
		const owner = pruneOwner(root);
		if (
			owner === undefined
				? existsSync(path.join(root, PRUNE_LOCK)) &&
					!interruptedPruneRecovery(root) &&
					!abandonedPruneLock(root, Date.now())
				: ownerIsAlive(path.basename(owner))
		)
			return false;
		const marker = path.join(root, MAINTENANCE_MARKER);
		if (existsSync(marker) && nowMs - statSync(marker).mtimeMs < MAINTENANCE_RETRY_MS)
			return false;
		writeFileSync(marker, `${process.pid}\n`);
		launchMaintenance();
		return true;
	} catch {
		return false;
	}
}

/** Accounts for a published build and runs the normal maintenance policy for its store. */
export function maintainCompilerStoreAfterBuild(
	store: string,
	writtenBytes: number,
): void {
	const root = compilerStoreCacheRoot(store);
	if (writtenBytes > 0) recordCacheGrowth(root, writtenBytes);
	if (root === maligatorCacheDirectory()) {
		startCacheMaintenanceIfDue(root);
		return;
	}
	if (process.env.MALIGATOR_CACHE_MAINTENANCE === "off" || process.env.CI === "true")
		return;
	const estimate = estimateCacheBytes(root);
	const freeBytes = volumeFreeBytes(root);
	if (
		estimate === undefined ||
		freeBytes < DISK_RESERVE_BYTES ||
		estimate > cacheBudget(freeBytes + estimate).maxBytes
	)
		maintainMaligatorCache({ cacheRoot: root, freeBytes });
}

/** Takes the lock of a clear, also from a process that was killed, and returns its release. */
function acquireClearLock(base: string): () => void {
	const lock = path.join(base, GLOBAL_CLEAR_LOCK);
	const busy = "Maligator cache clear is already active";
	if (clearIsActive(lock)) throw new Error(busy);
	// The lock comes and goes with its owner in it. A rename replaces only an empty
	// directory, so of two processes that take it over, the second finds the first's.
	const claim = path.join(base, `${GLOBAL_CLEAR_LOCK}-${process.pid}-${randomUUID()}`);
	try {
		mkdirSync(path.join(claim, newLockOwner()), { recursive: true });
		for (const owner of pinEntries(lock))
			if (!ownerIsAlive(owner))
				rmSync(path.join(lock, owner), { recursive: true, force: true });
		renameSync(claim, lock);
	} catch (error) {
		rmSync(claim, { recursive: true, force: true });
		const { code } = error as NodeJS.ErrnoException;
		throw code === "ENOTEMPTY" || code === "EEXIST" ? new Error(busy) : error;
	}
	return () => {
		renameSync(lock, claim);
		rmSync(claim, { recursive: true, force: true });
	};
}

/** Delete all layout generations without attempting to interpret their formats. */
export function clearAllMaligatorCaches(cacheBaseOverride?: string): CacheClearResult {
	const base = path.resolve(cacheBaseOverride ?? maligatorCacheBaseDirectory());
	assertUsableMaligatorCacheRoot(base);
	mkdirSync(base, { recursive: true });
	const release = acquireClearLock(base);
	try {
		const children = readdirSync(base)
			.filter((name) => name !== GLOBAL_CLEAR_LOCK)
			.map((name) => path.join(base, name));
		let active = 0;
		let pinned = false;
		for (const child of children) {
			if (!statSync(child).isDirectory()) continue;
			const store = path.join(child, COMPILER_STORE_DIRECTORY);
			for (const root of [child, store]) {
				const owner = pruneOwner(root);
				if (
					owner !== undefined
						? ownerIsAlive(path.basename(owner))
						: existsSync(path.join(root, PRUNE_LOCK)) && !interruptedPruneRecovery(root)
				)
					throw new Error("Maligator cache prune is active");
				pinned = sweepArtifactPins(root) || pinned;
			}
			active += activeCacheCommands(child, true).length;
		}
		if (pinned) throw new Error("Refusing to clear while Maligator artifacts are in use");
		if (active > 0) {
			throw new Error(
				`Refusing to clear while ${active} Maligator command${active === 1 ? " is" : "s are"} active`,
			);
		}
		const removed = children.map((child) => entry(child, path.basename(child)));
		for (const child of children) rmSync(child, { recursive: true, force: true });
		return {
			root: base,
			totalBytes: 0,
			managedBytes: 0,
			entries: [],
			activeLeases: 0,
			activeCommands: [],
			removedBytes: removed.reduce((total, candidate) => total + candidate.bytes, 0),
			removed,
		};
	} finally {
		release();
	}
}

export function touchCacheEntry(target: string): void {
	try {
		const now = new Date();
		utimesSync(target, now, now);
	} catch {
		// Recency tracking is best-effort.
	}
}

export const DEFAULT_CACHE_MIN_AGE_MS = DAY;

export function formatCacheBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
	if (bytes < GIB) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
	return `${(bytes / GIB).toFixed(2)} GiB`;
}
