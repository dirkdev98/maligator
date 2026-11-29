import { readFileSync } from "node:fs";
import type { ESTree } from "meriyah";
import {
	CoreFeedbackCalls,
	CoreFeedbackEntries,
	coreFeedbackPositionKey,
	CoreFeedbackTargets,
} from "../compiler/core/core-feedback.ts";
import type {
	CoreFeedback,
	CoreFeedbackProjection,
	CoreFeedbackSource,
} from "../compiler/core/core-feedback.ts";
import { forEachEstreeChild } from "../compiler/frontend/estree-traversal.ts";
import type {
	SemanticFile,
	SemanticProgram,
} from "../compiler/frontend/semantic-analysis.ts";
import { collectSourceFunctionOrigins } from "../compiler/frontend/source-function-origins.ts";
import {
	hashCanonicalProfileJson,
	SourceProfileIdentities,
} from "../source-profile-identity.ts";
import { FEEDBACK_ENTRY_KINDS } from "./dump.ts";
import type {
	FeedbackEntryKind,
	FeedbackShape,
	FeedbackSiteValue,
	FeedbackTargets,
} from "./dump.ts";
import {
	combineSiteValues,
	FEEDBACK_FORMAT,
	feedbackPropertyPart,
	sortedEntryKinds,
} from "./feedback-file.ts";
import { feedbackModuleKey } from "./project.ts";

const MAX_SHAPES = 4;
const MAX_TARGETS = 4;
// The bucket of the largest count a 64-bit counter holds.
const MAX_COUNT = 64;
const SHA256 = /^[0-9a-f]{64}$/;
const TARGET = /^(?:builtin:.+|fn:[0-9a-f]{64}:[0-9a-f]{64})$/s;
const SITE_KEY = /^(0|[1-9]\d*):([a-z][a-z-]*):(.+)$/s;
const FLAGS = /^w?e?c?a?$/;
// Ops a production build attaches; recorded ops it can't use yet stay out of the
// projection, so recording them changes no build identity.
const APPLIED_OPS: ReadonlySet<string> = new Set([
	"get",
	"set",
	"call",
	"construct",
	"entry",
]);
const ENTRY_KINDS: ReadonlySet<string> = new Set(FEEDBACK_ENTRY_KINDS);
const COUNTED_OPS: ReadonlySet<string> = new Set(["call", "construct"]);

export class FeedbackFileError extends Error {
	constructor(file: string, location: string, message: string) {
		super(`${file}: ${location === "" ? "" : `${location}: `}${message}`);
		Object.defineProperty(this, "name", {
			value: "FeedbackFileError",
			configurable: true,
		});
	}
}

interface FeedbackFunctionEntry {
	readonly revision: string;
	/** Applied site key to its value combined over every unit. */
	readonly sites: ReadonlyMap<string, FeedbackSiteValue>;
}

type Reader = (location: string, message: string) => never;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readShape(value: unknown, location: string, fail: Reader): FeedbackShape {
	if (!Array.isArray(value)) fail(location, "a shape is a list of keys");
	return value.map((key: unknown, index): string | readonly [string, string] => {
		if (typeof key === "string") return key;
		if (
			Array.isArray(key) &&
			key.length === 2 &&
			typeof key[0] === "string" &&
			typeof key[1] === "string" &&
			FLAGS.test(key[1])
		)
			return [key[0], key[1]];
		return fail(`${location}[${index}]`, "a key is a name or [name, flags]");
	});
}

function readShapes(
	value: unknown,
	location: string,
	fail: Reader,
): ReadonlyArray<FeedbackShape> {
	if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SHAPES)
		fail(location, `shapes lists 1 to ${MAX_SHAPES} shapes`);
	return value.map((shape, index) => readShape(shape, `${location}[${index}]`, fail));
}

function readTargets(
	entry: Record<string, unknown>,
	location: string,
	fail: Reader,
): FeedbackTargets {
	if (entry.targetsMegamorphic !== undefined) {
		if (entry.targetsMegamorphic !== true) fail(location, "targetsMegamorphic is true");
		if (entry.targets !== undefined)
			fail(location, "an entry holds targets or targetsMegamorphic, not both");
		return { targetsMegamorphic: true };
	}
	const targets = entry.targets;
	if (targets === undefined) return {};
	if (
		!Array.isArray(targets) ||
		targets.length === 0 ||
		targets.length > MAX_TARGETS ||
		!targets.every((name) => typeof name === "string" && TARGET.test(name))
	)
		fail(
			`${location}.targets`,
			`lists 1 to ${MAX_TARGETS} builtin:<id> or fn:<origin>:<revision> names`,
		);
	return { targets: [...new Set(targets as Array<string>)].sort() };
}

function readCount(entry: Record<string, unknown>, location: string, fail: Reader) {
	const count = entry.count;
	if (count === undefined) return {};
	if (
		typeof count !== "number" ||
		!Number.isSafeInteger(count) ||
		count < 0 ||
		count > MAX_COUNT
	)
		fail(`${location}.count`, `is a bucket from 0 to ${MAX_COUNT}`);
	return { count };
}

/** A `call` site's entry, its count and callees, or a `construct` site's count alone. */
function readInvocationValue(
	op: string,
	entry: Record<string, unknown>,
	location: string,
	fail: Reader,
): FeedbackSiteValue {
	for (const field of ["shapes", "mode", "kind", "megamorphic", "dictionary"])
		if (entry[field] !== undefined) fail(location, `a ${op} entry has no ${field}`);
	const count = readCount(entry, location, fail);
	if (op === "construct") {
		if (entry.targets !== undefined || entry.targetsMegamorphic !== undefined)
			fail(location, "a construct entry has no targets");
		if (count.count === undefined) fail(location, "a construct entry holds a count");
		return count;
	}
	const targets = readTargets(entry, location, fail);
	if (
		count.count === undefined &&
		targets.targets === undefined &&
		targets.targetsMegamorphic === undefined
	)
		fail(location, "a call entry holds a count, targets or targetsMegamorphic");
	return { ...count, ...targets };
}

/** An `entry` site's entry: its count bucket and each declared parameter's kinds. */
function readEntryValue(
	entry: Record<string, unknown>,
	location: string,
	fail: Reader,
): FeedbackSiteValue {
	for (const field of [
		"shapes",
		"mode",
		"kind",
		"megamorphic",
		"dictionary",
		"targets",
		"targetsMegamorphic",
	])
		if (entry[field] !== undefined) fail(location, `an entry site has no ${field}`);
	const parameters = entry.parameters;
	if (
		!Array.isArray(parameters) ||
		!parameters.every(
			(kinds) =>
				Array.isArray(kinds) &&
				kinds.length > 0 &&
				kinds.every((kind) => typeof kind === "string" && ENTRY_KINDS.has(kind)),
		)
	)
		fail(
			`${location}.parameters`,
			`lists per parameter 1 or more of ${FEEDBACK_ENTRY_KINDS.join(", ")}`,
		);
	return {
		...readCount(entry, location, fail),
		parameters: (parameters as Array<Array<FeedbackEntryKind>>).map((kinds) =>
			sortedEntryKinds(kinds),
		),
	};
}

function readValue(
	entry: Record<string, unknown>,
	location: string,
	fail: Reader,
): FeedbackSiteValue {
	if (entry.parameters !== undefined) fail(location, "only entry sites hold parameters");
	if (entry.count !== undefined)
		fail(location, "only call, construct and entry sites hold a count");
	return {
		...readPropertyValue(entry, location, fail),
		...readTargets(entry, location, fail),
	};
}

function readPropertyValue(
	entry: Record<string, unknown>,
	location: string,
	fail: Reader,
): FeedbackSiteValue {
	const kind = entry.kind;
	if (kind !== undefined && typeof kind !== "string") fail(location, "kind is a string");
	const kindPart = kind === undefined ? {} : { kind };
	if (entry.megamorphic !== undefined) {
		if (entry.megamorphic !== true) fail(location, "megamorphic is true");
		return { megamorphic: true };
	}
	if (entry.dictionary !== undefined) {
		if (entry.dictionary !== true) fail(location, "dictionary is true");
		return { dictionary: true };
	}
	if (entry.mode !== undefined) {
		if (typeof entry.mode !== "string" || entry.mode === "")
			fail(location, "mode is a name");
		return {
			mode: entry.mode,
			...(entry.shapes === undefined
				? {}
				: { shapes: readShapes(entry.shapes, `${location}.shapes`, fail) }),
			...kindPart,
		};
	}
	if (entry.shapes === undefined)
		fail(location, "an entry holds shapes, a mode, megamorphic or dictionary");
	return {
		shapes: readShapes(entry.shapes, `${location}.shapes`, fail),
		...kindPart,
	};
}

/**
 * Normalized for hashing: what a build applies, a property site's receiver part
 * with shape lists sorted as the writer sorts them, or a call, construct or
 * entry site's count, plus the targets of a plain call or a property load, which
 * `project` reduces to one current function. Undefined for a site that carries
 * nothing applied. An entry's parameter kinds stay out: no build reads them.
 */
function canonicalValue(
	op: string,
	site: FeedbackSiteValue,
): FeedbackSiteValue | undefined {
	const targets =
		(op === "call" || op === "get") && site.targets !== undefined
			? { targets: site.targets }
			: {};
	if (op === "call") {
		const value = {
			...(site.count === undefined ? {} : { count: site.count }),
			...targets,
		};
		return Object.keys(value).length === 0 ? undefined : value;
	}
	if (op === "construct" || op === "entry")
		return site.count === undefined ? undefined : { count: site.count };
	const value = feedbackPropertyPart(site)!;
	if (!("shapes" in value) || value.shapes === undefined) return { ...value, ...targets };
	const shapes = value.shapes
		.map((shape) => ({ shape, text: JSON.stringify(shape) }))
		.sort((left, right) => (left.text < right.text ? -1 : left.text > right.text ? 1 : 0))
		.map(({ shape }) => shape);
	return { ...value, shapes, ...targets };
}

/**
 * The site as this program applies it: a `fn:` target recorded at another
 * revision, or for a function the program lacks, is stale and dropped, and the
 * targets stay only when exactly one current source function remains, since a
 * call guards on one function.
 */
function currentTargets(
	value: FeedbackSiteValue,
	identities: ReadonlyMap<string, string>,
): FeedbackSiteValue | undefined {
	if (value.targets === undefined) return value;
	const current = value.targets.filter((name) => {
		if (!name.startsWith("fn:")) return true;
		const [, origin, revision] = name.split(":");
		return identities.get(origin!) === revision;
	});
	if (current.length === 1 && current[0]!.startsWith("fn:"))
		return value.targets.length === 1 ? value : { ...value, targets: current };
	const { targets: _recorded, ...rest } = value;
	return Object.keys(rest).length === 0 ? undefined : rest;
}

// The line terminators of the parser's `loc` lines, which source positions use.
// The recorder splits lines the same way to turn positions into site offsets.
function lineStarts(contents: string): Array<number> {
	const starts = [0];
	for (let index = 0; index < contents.length; index++) {
		const code = contents.charCodeAt(index);
		if (code === 13 && contents.charCodeAt(index + 1) === 10) index++;
		if (code === 10 || code === 13 || code === 0x2028 || code === 0x2029)
			starts.push(index + 1);
	}
	return starts;
}

function positionOf(
	starts: ReadonlyArray<number>,
	offset: number,
): { line: number; column: number } {
	let low = 0;
	let high = starts.length - 1;
	while (low < high) {
		const middle = (low + high + 1) >> 1;
		if (starts[middle]! <= offset) low = middle;
		else high = middle - 1;
	}
	return { line: low + 1, column: offset - starts[low]! };
}

/** A matched function's sites, keyed by offset from `start` in a file with these line starts. */
interface MatchedFunctionSites {
	readonly path: string;
	readonly starts: ReadonlyArray<number>;
	readonly start: number;
	readonly sites: ReadonlyMap<string, FeedbackSiteValue>;
}

function propertySitesByPosition(
	functions: ReadonlyArray<MatchedFunctionSites>,
): Map<string, Map<string, FeedbackSiteValue>> {
	const sites = new Map<string, Map<string, FeedbackSiteValue>>();
	for (const fn of functions)
		for (const [siteKey, value] of fn.sites) {
			const [, offset, op, key] = SITE_KEY.exec(siteKey)!;
			if (COUNTED_OPS.has(op!) || op === "entry") continue;
			const { line, column } = positionOf(fn.starts, fn.start + Number(offset));
			const position = coreFeedbackPositionKey(fn.path, line, column);
			let byPosition = sites.get(position);
			if (byPosition === undefined)
				sites.set(position, (byPosition = new Map<string, FeedbackSiteValue>()));
			byPosition.set(`${op}:${key}`, value);
		}
	return sites;
}

// A getter created inside `resolve` would share its closure context and keep
// the semantic program reachable from Core for the whole optimization.
function withPropertySites(
	feedback: Omit<CoreFeedback, "sites">,
	functions: ReadonlyArray<MatchedFunctionSites>,
): CoreFeedback {
	let sites: Map<string, Map<string, FeedbackSiteValue>> | undefined;
	return {
		...feedback,
		get sites() {
			return (sites ??= propertySitesByPosition(functions));
		},
	};
}

/** A node the recorder attributes sites to: a function, or the module body around them. */
function ownsSites(node: ESTree.Node): boolean {
	return (
		node.type === "Program" ||
		node.type === "FunctionDeclaration" ||
		node.type === "FunctionExpression" ||
		node.type === "ArrowFunctionExpression"
	);
}

/**
 * A validated maligator-feedback-v1 file, reduced to what a production build
 * applies: per function origin its recorded revision and, per applied site, the
 * value every unit's entries combine to.
 */
export class ProductionFeedback implements CoreFeedbackSource {
	readonly #root: string;
	readonly #functions: ReadonlyMap<string, FeedbackFunctionEntry>;

	private constructor(
		root: string,
		functions: ReadonlyMap<string, FeedbackFunctionEntry>,
	) {
		this.#root = root;
		this.#functions = functions;
	}

	/**
	 * Read `file`, whose module keys are relative to `root` (see
	 * `feedbackProjectRoot`). A file that can't be read or breaks the format
	 * throws `FeedbackFileError`.
	 */
	static read(file: string, root: string): ProductionFeedback {
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch (error) {
			throw new FeedbackFileError(
				file,
				"",
				`cannot be read (${error instanceof Error ? error.message : String(error)})`,
			);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch (error) {
			throw new FeedbackFileError(
				file,
				"",
				`is not JSON (${error instanceof Error ? error.message : String(error)})`,
			);
		}
		return ProductionFeedback.parse(parsed, root, file);
	}

	private static parse(parsed: unknown, root: string, file: string): ProductionFeedback {
		const fail: Reader = (location, message) => {
			throw new FeedbackFileError(file, location, message);
		};
		if (!isRecord(parsed)) fail("", "is not a feedback file");
		if (parsed.format !== FEEDBACK_FORMAT) fail("format", `is not ${FEEDBACK_FORMAT}`);
		const units = parsed.units;
		if (!Array.isArray(units) || !units.every((unit) => typeof unit === "string"))
			fail("units", "is a list of unit names");
		if (!isRecord(parsed.functions)) fail("functions", "is an object of functions");
		const functions = new Map<string, FeedbackFunctionEntry>();
		for (const [origin, fn] of Object.entries(parsed.functions)) {
			const at = `functions.${origin}`;
			if (!SHA256.test(origin)) fail(at, "a function key is an origin hash");
			if (!isRecord(fn)) fail(at, "is an object");
			if (typeof fn.module !== "string") fail(`${at}.module`, "is a module key");
			if (typeof fn.revision !== "string" || !SHA256.test(fn.revision))
				fail(`${at}.revision`, "is a revision hash");
			if (typeof fn.start !== "number" || !Number.isSafeInteger(fn.start) || fn.start < 0)
				fail(`${at}.start`, "is a source offset");
			if (!isRecord(fn.sites)) fail(`${at}.sites`, "is an object of sites");
			const sites = new Map<string, FeedbackSiteValue>();
			for (const [siteKey, entries] of Object.entries(fn.sites)) {
				const siteAt = `${at}.sites.${siteKey}`;
				const parts = SITE_KEY.exec(siteKey);
				if (parts === null) fail(siteAt, "a site key is <offset>:<op>:<key>");
				if (!Array.isArray(entries) || entries.length === 0)
					fail(siteAt, "is a non-empty list of entries");
				const seen = new Set<number>();
				let combined: FeedbackSiteValue | undefined;
				for (const [index, entry] of entries.entries()) {
					const entryAt = `${siteAt}[${index}]`;
					if (!isRecord(entry)) fail(entryAt, "is an object");
					const entryUnits = entry.units;
					if (!Array.isArray(entryUnits) || entryUnits.length === 0)
						fail(`${entryAt}.units`, "is a non-empty list of unit indices");
					for (const unit of entryUnits) {
						if (
							typeof unit !== "number" ||
							!Number.isSafeInteger(unit) ||
							unit < 0 ||
							unit >= units.length
						)
							fail(`${entryAt}.units`, `names no unit: ${String(unit)}`);
						if (seen.has(unit))
							fail(`${entryAt}.units`, `unit ${unit} appears twice at this site`);
						seen.add(unit);
					}
					const value = COUNTED_OPS.has(parts[2]!)
						? readInvocationValue(parts[2]!, entry, entryAt, fail)
						: parts[2] === "entry"
							? readEntryValue(entry, entryAt, fail)
							: readValue(entry, entryAt, fail);
					combined = combined === undefined ? value : combineSiteValues(combined, value);
				}
				const applied = APPLIED_OPS.has(parts[2]!)
					? canonicalValue(parts[2]!, combined!)
					: undefined;
				if (applied !== undefined) sites.set(siteKey, applied);
			}
			functions.set(origin, { revision: fn.revision, sites });
		}
		return new ProductionFeedback(root, functions);
	}

	/**
	 * Name every source function as the recorder does (origins captured with this
	 * file's module keys, the module body included), match the file, and key each
	 * matched site by its source position, where Core instructions find it.
	 */
	resolve(semantic: SemanticProgram): CoreFeedback {
		const origins = collectSourceFunctionOrigins(semantic, {
			moduleKeys: new Map(
				semantic.files.map((file) => [
					file.path,
					feedbackModuleKey(this.#root, file.path),
				]),
			),
		});
		const resolver = new SourceProfileIdentities();
		const identities = new Map<string, string>();
		const located = new Map<
			string,
			{ file: SemanticFile; start: number; node: ESTree.Node }
		>();
		for (const file of semantic.files) {
			const visit = (node: ESTree.Node) => {
				if (ownsSites(node)) {
					const origin = origins.get(file, node);
					const identity = resolver.functionIdentity(origin);
					if (identity.status === "known" && origin?.status === "captured") {
						identities.set(identity.origin, identity.revision);
						located.set(identity.origin, { file, start: origin.start, node });
					}
				}
				forEachEstreeChild(node, visit);
			};
			visit(file.ast);
		}
		const projection = this.project(identities);
		const calls = new CoreFeedbackCalls();
		const targetNodes = new Map<string, ESTree.Node>();
		const entryNodes = new Map<ESTree.Node, number>();
		const starts = new Map<SemanticFile, ReadonlyArray<number>>();
		// Property sites stay keyed by offset until a method call's target lookup
		// reads them, so a build that never asks keeps no position index.
		const propertySites: Array<MatchedFunctionSites> = [];
		let recordedSites = 0;
		for (const [origin, functionSites] of projection.functions) {
			const { file, start, node } = located.get(origin)!;
			let fileStarts = starts.get(file);
			if (fileStarts === undefined)
				starts.set(file, (fileStarts = lineStarts(file.contents)));
			let properties = 0;
			for (const [siteKey, value] of functionSites) {
				const [, offset, op] = SITE_KEY.exec(siteKey)!;
				if (op === "entry") {
					if (value.count !== undefined) entryNodes.set(node, value.count);
					continue;
				}
				const target = value.targets?.[0];
				if (target !== undefined) {
					const [, targetOrigin] = target.split(":");
					targetNodes.set(target, located.get(targetOrigin!)!.node);
				}
				if (!COUNTED_OPS.has(op!)) {
					properties++;
					continue;
				}
				const { line, column } = positionOf(fileStarts, start + Number(offset));
				if (value.count !== undefined)
					calls.setCount(
						file.path,
						line,
						column,
						op as "call" | "construct",
						value.count,
					);
				if (target !== undefined) calls.setTarget(file.path, line, column, target);
			}
			if (properties === 0) continue;
			recordedSites += properties;
			propertySites.push({
				path: file.path,
				starts: fileStarts,
				start,
				sites: functionSites,
			});
		}
		return withPropertySites(
			{
				projection,
				identities,
				recordedSites,
				calls,
				targets: new CoreFeedbackTargets(targetNodes),
				entries: new CoreFeedbackEntries(entryNodes),
			},
			propertySites,
		);
	}

	/**
	 * Match the file against a program's source functions, origin to revision. A
	 * function recorded at another revision is stale and contributes nothing; the
	 * hash covers only the matched, combined sites, so feedback that matches
	 * nothing has none.
	 */
	project(identities: ReadonlyMap<string, string>): CoreFeedbackProjection {
		const functions = new Map<string, ReadonlyMap<string, FeedbackSiteValue>>();
		let matched = 0;
		let stale = 0;
		let absent = 0;
		for (const [origin, fn] of this.#functions) {
			const revision = identities.get(origin);
			if (revision === undefined) absent++;
			else if (revision !== fn.revision) stale++;
			else {
				matched++;
				let sites: ReadonlyMap<string, FeedbackSiteValue> = fn.sites;
				for (const [siteKey, value] of fn.sites) {
					if (value.targets === undefined) continue;
					const current = currentTargets(value, identities);
					if (current === value) continue;
					if (sites === fn.sites) sites = new Map(fn.sites);
					const edited = sites as Map<string, FeedbackSiteValue>;
					if (current === undefined) edited.delete(siteKey);
					else edited.set(siteKey, current);
				}
				if (sites.size > 0) functions.set(origin, sites);
			}
		}
		const sorted = [...functions.keys()].sort();
		return {
			hash:
				sorted.length === 0
					? undefined
					: hashCanonicalProfileJson({
							format: FEEDBACK_FORMAT,
							functions: Object.fromEntries(
								sorted.map((origin) => [
									origin,
									Object.fromEntries(functions.get(origin)!),
								]),
							),
						}),
			functions,
			matched,
			stale,
			absent,
		};
	}
}
