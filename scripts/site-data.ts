import { execFileSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { NODE_SURFACE } from "../contracts/runtime/node-surface.generated.ts";
import { nodeSurfaceStatus } from "../contracts/runtime/node-surface.ts";
import type { NodeMember } from "../contracts/runtime/node-surface.ts";
import { CommandProgress } from "../src/command-progress.ts";
import knownCorpusFailures from "../tests/corpus/known-failures.json" with { type: "json" };
import { renderSiteTemplate } from "../website/templates/layout.ts";

const TEST262_FILE = "scripts/test262.json";
const BENCH_FILE = "bench/baseline.json";
const SITE_FILE = "website/index.html";
const COMPATIBILITY_FILE = "website/compatibility.html";
const WPT_FILE = "tests/wpt/curated.json";
const WPT_EXPECTATIONS_FILE = "tests/wpt/expectations.json";
const MASCOT_FILE = "website/mascot.webp";
export const SITE_META_FILE = "website/site-meta.json";
const FORMATTER = path.resolve("node_modules/.bin/oxfmt");
export const TEST262_HISTORY_START = "2026-06-07T00:00:00Z";

interface DatedPoint {
	date: string;
}

interface Test262File {
	sha: string;
	summary: Record<string, number>;
}

export interface Test262Point extends DatedPoint {
	commit: string;
	corpus: string;
	passed: number;
	failed: number;
	skipped: number;
	percent: number;
}

const JAVASCRIPT_MODES = [
	"closed-compiled",
	"open-compiled",
	"closed-interpreted",
	"open-interpreted",
] as const;
type JavascriptMode = (typeof JAVASCRIPT_MODES)[number];

export interface JavascriptSiteMetrics {
	workload: "javascript-v1";
	runs: number;
	nativeBuild: {
		optimizationFlags: Array<string>;
		lto: boolean;
		strip: boolean;
		compilerVersion: string;
		target: string;
	};
	closedCompiledMs: number;
	openCompiledMs: number;
	closedInterpretedMs: number;
	openInterpretedMs: number;
}

export interface JavascriptPoint extends DatedPoint, JavascriptSiteMetrics {
	commit: string;
	source?: BenchmarkSource;
	preview?: boolean;
}

interface BenchmarkSource {
	commit: string;
	dirty?: boolean;
}

export interface SelfCompileMetrics {
	world: "closed";
	maligatorMs: number;
	nodeMs: number;
	maligatorPhases: SelfCompilePhases;
	nodePhases: SelfCompilePhases;
	runs: number;
	units: number;
	maligatorCodeUnits: number;
	nodeCodeUnits: number;
	platform: string;
	arch: string;
	nodeVersion: string;
}

interface SelfCompilePhases {
	graphMs: number;
	semanticMs: number;
	constructCoreMs?: number;
	optimizeCoreMs?: number;
	coreToExecutionMs?: number;
	executionToImageMs?: number;
	/** Historical schema retained only for the committed pre-replacement sample. */
	lowerSemanticMs?: number;
	optimizeMs?: number;
	regallocMs?: number;
	lowerMs?: number;
	emitMs: number;
	writeMs: number;
}

export interface SelfCompilePoint extends DatedPoint, SelfCompileMetrics {
	commit: string;
	source?: BenchmarkSource;
	preview?: boolean;
}

function selfCompileMetrics(point: SelfCompileMetrics): SelfCompileMetrics {
	return {
		world: point.world,
		maligatorMs: point.maligatorMs,
		nodeMs: point.nodeMs,
		maligatorPhases: point.maligatorPhases,
		nodePhases: point.nodePhases,
		runs: point.runs,
		units: point.units,
		maligatorCodeUnits: point.maligatorCodeUnits,
		nodeCodeUnits: point.nodeCodeUnits,
		platform: point.platform,
		arch: point.arch,
		nodeVersion: point.nodeVersion,
	};
}

interface BenchmarkFile {
	schema?: number;
	source?: unknown;
	javascript?: unknown;
	selfCompile?: object;
}

/** What the pages say about the native server that serves them. */
export interface SiteMeta {
	/** Its size without the files it embeds. */
	serverBytes: number;
	binaryPlatform: string;
	binaryProfile: string;
}

export interface GitRevision<T> {
	commit: string;
	date: string;
	value: T;
}

export function summarizeTest262(
	summary: Readonly<Record<string, number>>,
): Pick<Test262Point, "passed" | "failed" | "skipped" | "percent"> {
	const passed = summary.PASSED ?? 0;
	const skipped = summary.SKIPPED ?? 0;
	const failed = Object.entries(summary).reduce(
		(total, [status, count]) =>
			status === "PASSED" || status === "SKIPPED" ? total : total + count,
		0,
	);
	const total = passed + failed + skipped;
	return {
		passed,
		failed,
		skipped,
		percent: total === 0 ? 0 : (passed / total) * 100,
	};
}

export function isoWeekKey(value: string): string {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) throw new Error(`invalid history date '${value}'`);
	const day = date.getUTCDay() || 7;
	date.setUTCDate(date.getUTCDate() + 4 - day);
	const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
	const week = Math.ceil(((date.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
	return `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export function latestPerWeek<T extends DatedPoint>(points: ReadonlyArray<T>): Array<T> {
	const result = new Map<string, T>();
	for (const point of [...points].sort((a, b) => a.date.localeCompare(b.date))) {
		result.set(isoWeekKey(point.date), point);
	}
	return [...result.values()];
}

/** Keep the first point and every later point whose measured value changed. */
export function changesOnly<T>(
	points: ReadonlyArray<T>,
	valueOf: (point: T) => unknown,
): Array<T> {
	const result: Array<T> = [];
	let previous: string | undefined;
	let hasPrevious = false;
	for (const point of points) {
		const current = JSON.stringify(valueOf(point));
		if (!hasPrevious || current !== previous) result.push(point);
		previous = current;
		hasPrevious = true;
	}
	return result;
}

export function since<T extends DatedPoint>(
	points: ReadonlyArray<T>,
	start: string,
): Array<T> {
	const startTime = new Date(start).getTime();
	if (Number.isNaN(startTime)) throw new Error(`invalid history start '${start}'`);
	return points.filter((point) => new Date(point.date).getTime() >= startTime);
}

function git(args: Array<string>, maxBuffer = 64 * 1024 * 1024): string {
	return execFileSync("git", args, {
		encoding: "utf8",
		maxBuffer,
		stdio: ["ignore", "pipe", "ignore"],
	});
}

function history<T>(file: string): Array<GitRevision<T>> {
	const log = git(["log", "--follow", "--format=%H%x09%cI", "--", file]).trim();
	if (log === "") return [];
	const revisions: Array<GitRevision<T>> = [];
	for (const row of log.split("\n")) {
		const [commit, date] = row.split("\t");
		if (commit === undefined || date === undefined) continue;
		try {
			revisions.push({
				commit,
				date,
				value: JSON.parse(git(["show", `${commit}:${file}`])) as T,
			});
		} catch {
			// --follow can include the pre-rename boundary where this exact path is absent.
		}
	}
	return revisions.reverse();
}

export function test262History(): Array<Test262Point> {
	return latestPerWeek(
		since(
			history<Test262File>(TEST262_FILE).map(({ commit, date, value }) => ({
				commit: commit.slice(0, 8),
				date,
				corpus: value.sha.slice(0, 8),
				...summarizeTest262(value.summary),
			})),
			TEST262_HISTORY_START,
		),
	);
}

function currentCommit(): string {
	return git(["rev-parse", "--short=8", "HEAD"]).trim();
}

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null
		? (value as Record<string, unknown>)
		: undefined;
}

// The first GitHub-runner baseline predates `source.recorder`; its source digest names it.
const LEGACY_CI_SOURCE_DIGESTS: ReadonlySet<string> = new Set([
	"4449052bf96a94e355771ec49fc4318ea42393aaea1e2eb4f4429a8dc1d4c391",
]);

/** Baselines measured on CI runners, which the site's workstation series leaves out. */
export function recordedOnCi(value: unknown): boolean {
	const source = record(record(value)?.source);
	return (
		source?.recorder === "github-actions" ||
		(typeof source?.digest === "string" && LEGACY_CI_SOURCE_DIGESTS.has(source.digest))
	);
}

function benchmarkSource(value: unknown): BenchmarkSource | undefined {
	const source = record(record(value)?.source);
	if (typeof source?.commit !== "string" || !/^[a-f0-9]{40}$/i.test(source.commit)) {
		return undefined;
	}
	return {
		commit: source.commit,
		...(typeof source.dirty === "boolean" ? { dirty: source.dirty } : {}),
	};
}

export function javascriptMetricsForSite(
	value: unknown,
): JavascriptSiteMetrics | undefined {
	const baseline = record(value);
	const javascript = record(baseline?.javascript);
	const nativeBuild = record(javascript?.nativeBuild);
	const modes = record(javascript?.modes);
	if (
		baseline?.schema !== 3 ||
		javascript?.workload !== "javascript-v1" ||
		typeof javascript.runs !== "number" ||
		!Number.isInteger(javascript.runs) ||
		javascript.runs <= 0 ||
		nativeBuild?.mode !== "production" ||
		!Array.isArray(nativeBuild.optimizationFlags) ||
		!nativeBuild.optimizationFlags.every((flag) => typeof flag === "string") ||
		typeof nativeBuild.lto !== "boolean" ||
		typeof nativeBuild.strip !== "boolean" ||
		typeof nativeBuild.compilerVersion !== "string" ||
		typeof nativeBuild.target !== "string" ||
		modes === undefined
	) {
		return undefined;
	}
	const wallMs = new Map<JavascriptMode, number>();
	for (const mode of JAVASCRIPT_MODES) {
		const metrics = record(modes[mode]);
		const [world, backend] = mode.split("-");
		if (
			typeof metrics?.wallMs !== "number" ||
			!Number.isFinite(metrics.wallMs) ||
			metrics.wallMs <= 0 ||
			metrics.world !== world ||
			metrics.backend !== backend
		) {
			return undefined;
		}
		wallMs.set(mode, metrics.wallMs);
	}
	return {
		workload: "javascript-v1",
		runs: javascript.runs,
		nativeBuild: {
			optimizationFlags: [...nativeBuild.optimizationFlags],
			lto: nativeBuild.lto,
			strip: nativeBuild.strip,
			compilerVersion: nativeBuild.compilerVersion,
			target: nativeBuild.target,
		},
		closedCompiledMs: wallMs.get("closed-compiled")!,
		openCompiledMs: wallMs.get("open-compiled")!,
		closedInterpretedMs: wallMs.get("closed-interpreted")!,
		openInterpretedMs: wallMs.get("open-interpreted")!,
	};
}

function javascriptSiteMetrics(point: JavascriptPoint): JavascriptSiteMetrics {
	const {
		commit: _commit,
		date: _date,
		source: _source,
		preview: _preview,
		...metrics
	} = point;
	return metrics;
}

export function collectJavascriptHistory(
	revisions: ReadonlyArray<GitRevision<unknown>>,
	current: unknown,
	previewCommit: string,
	previewDate: Date,
): Array<JavascriptPoint> {
	const committed: Array<JavascriptPoint> = changesOnly<JavascriptPoint>(
		revisions.flatMap(({ commit, date, value }) => {
			const metrics = recordedOnCi(value) ? undefined : javascriptMetricsForSite(value);
			return metrics === undefined
				? []
				: [
						{
							commit: commit.slice(0, 8),
							date,
							source: benchmarkSource(value),
							...metrics,
						},
					];
		}),
		javascriptSiteMetrics,
	);
	const currentMetrics = recordedOnCi(current)
		? undefined
		: javascriptMetricsForSite(current);
	const latest = committed.at(-1);
	if (
		currentMetrics !== undefined &&
		JSON.stringify(latest === undefined ? undefined : javascriptSiteMetrics(latest)) !==
			JSON.stringify(currentMetrics)
	) {
		committed.push({
			commit: previewCommit,
			date: previewDate.toISOString(),
			preview: true,
			source: benchmarkSource(current),
			...currentMetrics,
		});
	}
	return committed;
}

export function javascriptHistory(
	previewDate = statSync(BENCH_FILE).mtime,
): Array<JavascriptPoint> {
	const current = JSON.parse(readFileSync(BENCH_FILE, "utf8")) as unknown;
	return collectJavascriptHistory(
		history<unknown>(BENCH_FILE),
		current,
		currentCommit(),
		previewDate,
	);
}

/** The charted records time the emission of C sources; a record without them is of another workload. */
function emitsC(
	value: BenchmarkFile,
): value is BenchmarkFile & { selfCompile: SelfCompileMetrics } {
	return value.selfCompile !== undefined && "units" in value.selfCompile;
}

export function collectSelfCompileHistory(
	revisions: ReadonlyArray<GitRevision<BenchmarkFile>>,
	current: BenchmarkFile,
	previewCommit: string,
	previewDate: Date,
): Array<SelfCompilePoint> {
	const committed: Array<SelfCompilePoint> = changesOnly(
		revisions
			.filter(
				(
					revision,
				): revision is GitRevision<BenchmarkFile & { selfCompile: SelfCompileMetrics }> =>
					emitsC(revision.value) && !recordedOnCi(revision.value),
			)
			.map(({ commit, date, value }) => ({
				commit: commit.slice(0, 8),
				date,
				source: benchmarkSource(value),
				...value.selfCompile,
			})),
		selfCompileMetrics,
	);
	const currentMetrics =
		emitsC(current) && !recordedOnCi(current) ? current.selfCompile : undefined;
	if (currentMetrics !== undefined) {
		const latest = committed.at(-1);
		const comparable = latest === undefined ? undefined : selfCompileMetrics(latest);
		if (
			JSON.stringify(comparable) !== JSON.stringify(selfCompileMetrics(currentMetrics))
		) {
			committed.push({
				commit: previewCommit,
				date: previewDate.toISOString(),
				preview: true,
				source: benchmarkSource(current),
				...currentMetrics,
			});
		}
	}
	return committed;
}

export function selfCompileHistory(
	previewDate = statSync(BENCH_FILE).mtime,
): Array<SelfCompilePoint> {
	return collectSelfCompileHistory(
		history<BenchmarkFile>(BENCH_FILE),
		JSON.parse(readFileSync(BENCH_FILE, "utf8")) as BenchmarkFile,
		currentCommit(),
		previewDate,
	);
}

function replaceRegion(
	source: string,
	name: string,
	body: string,
	file = SITE_FILE,
): string {
	const start = `<!-- ${name}:start -->`;
	const end = `<!-- ${name}:end -->`;
	const startIndex = source.indexOf(start);
	const endIndex = source.indexOf(end);
	if (startIndex < 0 || endIndex < startIndex) {
		throw new Error(`${file} is missing the ${name} generated region`);
	}
	return `${source.slice(0, startIndex)}${start}\n${body}\n${end}${source.slice(endIndex + end.length)}`;
}

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

const nodeStatusLabels = {
	implemented: ["partial", "Implemented"],
	throwing: ["stub", "Throws when called"],
	absent: ["absent", "Absent"],
} as const;

type NodeStatus = keyof typeof nodeStatusLabels;

const nodeModuleNotes: Readonly<Record<string, string>> = {
	"node:cluster": "Cluster workers are unavailable.",
	"node:domain": "Domains are unavailable.",
	"node:fs/promises": "lchmod is implemented on macOS and throws on Linux.",
	"node:inspector": "The inspector and its protocol domains are unavailable.",
	"node:v8": "V8 serialization and profiling are unavailable.",
	"node:vm": "Running source strings requires engine.eval.",
};

/** The names of a module per status. A name says how it is reached where that matters. */
function nodeMembersByStatus(
	id: string,
	members: ReadonlyArray<NodeMember>,
): Map<NodeStatus, Array<string>> {
	const views = new Map<string, Map<string, NodeStatus>>();
	for (const member of members) {
		const [[view, ...properties]] = member;
		const name = properties.join(".").replace(".prototype.", "#");
		const statuses = views.get(name) ?? new Map<string, NodeStatus>();
		statuses.set(view, nodeSurfaceStatus(id, member));
		views.set(name, statuses);
	}
	const byStatus = new Map<NodeStatus, Array<string>>();
	for (const [name, statuses] of views) {
		const same = new Set(statuses.values()).size === 1;
		for (const [view, status] of statuses) {
			const names = byStatus.get(status) ?? [];
			const label = same ? name : `${name} (${view === "named" ? "import" : "require"})`;
			if (!names.includes(label)) names.push(label);
			byStatus.set(status, names);
		}
	}
	return byStatus;
}

function nodeCompatibilityHtml(): string {
	return Object.entries(NODE_SURFACE)
		.map(([id, members]) => {
			const byStatus = nodeMembersByStatus(id, members);
			const rows = Object.entries(nodeStatusLabels)
				.flatMap(([status, [style, label]]) => {
					const names = byStatus.get(status as NodeStatus);
					if (names === undefined) return [];
					const list = names.map((name) => `<code>${escapeHtml(name)}</code>`).join(", ");
					return `<tr><td><span class="status ${style}">${label}</span></td><td>${list}</td></tr>`;
				})
				.join("\n");
			const note = nodeModuleNotes[id];
			return `<section class="inventory-group module-group" aria-labelledby="${escapeHtml(id)}">
	<div class="inventory-heading">
		<h3 id="${escapeHtml(id)}"><code>${escapeHtml(id)}</code></h3>
		${note ? `<span>${escapeHtml(note)}</span>` : ""}
	</div>
	<div class="table-wrap">
		<table>
			<thead><tr><th>Status</th><th>Names</th></tr></thead>
			<tbody>${rows}</tbody>
		</table>
	</div>
</section>`;
		})
		.join("\n");
}

function nodeCorpusHtml(): string {
	const rows = Object.entries(knownCorpusFailures)
		.map(
			([name, reason]) =>
				`<tr><td><code class="api-name">${escapeHtml(name)}</code></td><td>${escapeHtml(reason)}</td></tr>`,
		)
		.join("\n");
	return `<section class="inventory-group module-group" aria-labelledby="node-corpus">
	<div class="inventory-heading"><h3 id="node-corpus">Known application differences</h3></div>
	<div class="table-wrap">
		<table>
			<thead><tr><th>Package</th><th>Reason</th></tr></thead>
			<tbody>${rows}</tbody>
		</table>
	</div>
</section>`;
}

interface WptManifest {
	revision: string;
	tests: Array<{ path: string }>;
}

interface WptExpectations {
	expectations: Array<unknown>;
}

interface WptApi {
	name: string;
	tests: Array<string>;
}

interface WptDomain {
	id: string;
	name: string;
	apis: Array<WptApi>;
}

const WPT_DOMAINS: Array<WptDomain> = [
	{
		id: "dom",
		name: "DOM events and aborts",
		apis: [
			{ name: "AbortSignal#any", tests: ["dom/abort/AbortSignal.any.js"] },
			{ name: "AbortSignal#timeout", tests: ["dom/abort/timeout.any.js"] },
			{ name: "AbortSignal#event", tests: ["dom/abort/event.any.js"] },
			{
				name: "EventTarget#addEventListener",
				tests: ["dom/events/AddEventListenerOptions-once.any.js"],
			},
			{
				name: "Event#constructor",
				tests: ["dom/events/Event-constructors.any.js"],
			},
			{ name: "Event#isTrusted", tests: ["dom/events/Event-isTrusted.any.js"] },
		],
	},
	{
		id: "encoding",
		name: "Encoding",
		apis: [
			{
				name: "TextDecoder#decode",
				tests: [
					"encoding/api-basics.any.js",
					"encoding/api-surrogates-utf8.any.js",
					"encoding/textdecoder-arguments.any.js",
					"encoding/textdecoder-byte-order-marks.any.js",
					"encoding/textdecoder-fatal.any.js",
					"encoding/textdecoder-fatal-streaming.any.js",
					"encoding/textdecoder-ignorebom.any.js",
				],
			},
			{
				name: "TextEncoder#encode",
				tests: ["encoding/textencoder-utf16-surrogates.any.js"],
			},
		],
	},
	{
		id: "fetch",
		name: "Fetch",
		apis: [
			{
				name: "fetch",
				tests: [
					"fetch/api/basic/error-after-response.any.js",
					"fetch/api/basic/request-head.any.js",
					"fetch/api/basic/request-headers-nonascii.any.js",
					"fetch/api/basic/response-null-body.any.js",
					"fetch/api/basic/stream-response.any.js",
					"fetch/api/basic/stream-safe-creation.any.js",
					"fetch/api/basic/text-utf8.any.js",
				],
			},
			{
				name: "fetch redirects",
				tests: [
					"fetch/api/redirect/redirect-count.any.js",
					"fetch/api/redirect/redirect-method.any.js",
				],
			},
			{
				name: "Headers#constructor",
				tests: [
					"fetch/api/headers/header-setcookie.any.js",
					"fetch/api/headers/headers-basic.any.js",
					"fetch/api/headers/headers-casing.any.js",
					"fetch/api/headers/headers-combine.any.js",
					"fetch/api/headers/headers-errors.any.js",
					"fetch/api/headers/headers-normalize.any.js",
					"fetch/api/headers/headers-structure.any.js",
				],
			},
			{
				name: "Request#constructor",
				tests: [
					"fetch/api/request/forbidden-method.any.js",
					"fetch/api/request/request-constructor-init-body-override.any.js",
					"fetch/api/request/request-error.any.js",
					"fetch/api/request/request-init-002.any.js",
					"fetch/api/request/request-init-priority.any.js",
					"fetch/api/request/request-init-stream.any.js",
					"fetch/api/request/request-headers.any.js",
					"fetch/api/request/request-structure.any.js",
				],
			},
			{
				name: "Request#clone",
				tests: ["fetch/api/request/request-clone-readable-stream-body.any.js"],
			},
			{
				name: "Request#arrayBuffer",
				tests: [
					"fetch/api/request/request-consume.any.js",
					"fetch/api/request/request-consume-empty.any.js",
				],
			},
			{
				name: "Request#signal",
				tests: ["fetch/api/abort/request.any.js"],
			},
			{
				name: "Response#constructor",
				tests: [
					"fetch/api/response/response-from-stream.any.js",
					"fetch/api/response/response-init-001.any.js",
					"fetch/api/response/response-init-002.any.js",
					"fetch/api/response/response-init-contenttype.any.js",
					"fetch/api/response/response-stream-bad-chunk.any.js",
				],
			},
			{
				name: "Response#arrayBuffer",
				tests: [
					"fetch/api/response/response-consume-empty.any.js",
					"fetch/api/response/response-consume-stream.any.js",
				],
			},
			{
				name: "Response#error",
				tests: [
					"fetch/api/response/response-error.any.js",
					"fetch/api/response/response-error-from-stream.any.js",
					"fetch/api/response/response-static-error.any.js",
				],
			},
			{
				name: "Response#body",
				tests: [
					"fetch/api/response/response-cancel-stream.any.js",
					"fetch/api/response/response-stream-disturbed-1.any.js",
					"fetch/api/response/response-stream-disturbed-2.any.js",
					"fetch/api/response/response-stream-disturbed-3.any.js",
					"fetch/api/response/response-stream-disturbed-4.any.js",
					"fetch/api/response/response-stream-disturbed-5.any.js",
					"fetch/api/response/response-stream-disturbed-6.any.js",
					"fetch/api/response/response-stream-disturbed-by-pipe.any.js",
				],
			},
			{
				name: "Response#blob",
				tests: ["fetch/api/body/mime-type.any.js"],
			},
			{
				name: "Response#clone",
				tests: ["fetch/api/response/response-clone.any.js"],
			},
			{
				name: "Response#formData",
				tests: ["fetch/api/body/formdata.any.js"],
			},
			{
				name: "Response#headers",
				tests: ["fetch/api/response/response-headers-guard.any.js"],
			},
			{
				name: "Response#json",
				tests: [
					"fetch/api/response/json.any.js",
					"fetch/api/response/response-static-json.any.js",
				],
			},
			{
				name: "Response#textStream",
				tests: ["fetch/api/body/textstream.any.js"],
			},
			{
				name: "Response#redirect",
				tests: ["fetch/api/response/response-static-redirect.any.js"],
			},
		],
	},
	{
		id: "timers",
		name: "Timers",
		apis: [
			{
				name: "setTimeout",
				tests: ["html/webappapis/timers/negative-settimeout.any.js"],
			},
			{
				name: "clearTimeout",
				tests: ["html/webappapis/timers/cleartimeout-clearinterval.any.js"],
			},
			{
				name: "setInterval",
				tests: [
					"html/webappapis/timers/missing-timeout-setinterval.any.js",
					"html/webappapis/timers/negative-setinterval.any.js",
				],
			},
			{
				name: "clearInterval",
				tests: ["html/webappapis/timers/clearinterval-from-callback.any.js"],
			},
		],
	},
	{
		id: "streams",
		name: "Streams",
		apis: [
			{
				name: "ReadableStream#constructor",
				tests: [
					"streams/readable-streams/bad-strategies.any.js",
					"streams/readable-streams/bad-underlying-sources.any.js",
					"streams/readable-streams/constructor.any.js",
					"streams/readable-streams/count-queuing-strategy-integration.any.js",
					"streams/readable-streams/floating-point-total-queue-size.any.js",
					"streams/readable-streams/general.any.js",
					"streams/readable-streams/patched-global.any.js",
					"streams/readable-streams/reentrant-strategies.any.js",
					"streams/readable-streams/templated.any.js",
				],
			},
			{
				name: "ReadableStream byte sources",
				tests: [
					"streams/readable-byte-streams/general.any.js",
					"streams/readable-byte-streams/patched-global.any.js",
					"streams/readable-byte-streams/templated.any.js",
				],
			},
			{
				name: "ReadableStreamBYOBReader#read",
				tests: [
					"streams/readable-byte-streams/bad-buffers-and-views.any.js",
					"streams/readable-byte-streams/read-min.any.js",
				],
			},
			{
				name: "ReadableByteStreamController#byobRequest",
				tests: ["streams/readable-byte-streams/construct-byob-request.any.js"],
			},
			{
				name: "ReadableByteStreamController#enqueue",
				tests: ["streams/readable-byte-streams/enqueue-with-detached-buffer.any.js"],
			},
			{
				name: "ReadableStreamBYOBRequest#respond",
				tests: ["streams/readable-byte-streams/respond-after-enqueue.any.js"],
			},
			{
				name: "ReadableStream#pipeTo",
				tests: [
					"streams/piping/abort.any.js",
					"streams/piping/general-addition.any.js",
					"streams/piping/close-propagation-backward.any.js",
					"streams/piping/close-propagation-forward.any.js",
					"streams/piping/error-propagation-backward.any.js",
					"streams/piping/error-propagation-forward.any.js",
					"streams/piping/flow-control.any.js",
					"streams/piping/general.any.js",
					"streams/piping/multiple-propagation.any.js",
					"streams/piping/then-interception.any.js",
					"streams/piping/throwing-options.any.js",
				],
			},
			{
				name: "ReadableStream#pipeThrough",
				tests: [
					"streams/piping/pipe-through.any.js",
					"streams/piping/transform-streams.any.js",
				],
			},
			{
				name: "ReadableStream#cancel",
				tests: ["streams/readable-streams/cancel.any.js"],
			},
			{
				name: "ReadableStream#getReader",
				tests: ["streams/readable-streams/default-reader.any.js"],
			},
			{
				name: "ReadableStream#tee",
				tests: [
					"streams/readable-byte-streams/crashtests/tee-locked-stream.any.js",
					"streams/readable-byte-streams/tee.any.js",
					"streams/readable-streams/tee.any.js",
				],
			},
			{
				name: "ReadableStream#values / @@asyncIterator",
				tests: ["streams/readable-streams/async-iterator.any.js"],
			},
			{
				name: "ReadableStream.from",
				tests: ["streams/readable-streams/from.any.js"],
			},
			{
				name: "WritableStream#constructor",
				tests: [
					"streams/writable-streams/bad-strategies.any.js",
					"streams/writable-streams/bad-underlying-sinks.any.js",
					"streams/writable-streams/byte-length-queuing-strategy.any.js",
					"streams/writable-streams/count-queuing-strategy.any.js",
					"streams/writable-streams/floating-point-total-queue-size.any.js",
					"streams/writable-streams/constructor.any.js",
					"streams/writable-streams/properties.any.js",
					"streams/writable-streams/reentrant-strategy.any.js",
					"streams/writable-streams/start.any.js",
				],
			},
			{
				name: "WritableStream#abort",
				tests: ["streams/writable-streams/aborting.any.js"],
			},
			{
				name: "WritableStream#close",
				tests: ["streams/writable-streams/close.any.js"],
			},
			{
				name: "WritableStream#error",
				tests: ["streams/writable-streams/error.any.js"],
			},
			{
				name: "WritableStream#write",
				tests: ["streams/writable-streams/write.any.js"],
			},
			{
				name: "WritableStream#writer",
				tests: ["streams/writable-streams/general.any.js"],
			},
			{
				name: "CountQueuingStrategy#constructor",
				tests: ["streams/queuing-strategies.any.js"],
			},
			{
				name: "TransformStream#constructor",
				tests: [
					"streams/transform-streams/general.any.js",
					"streams/transform-streams/lipfuzz.any.js",
					"streams/transform-streams/patched-global.any.js",
					"streams/transform-streams/properties.any.js",
					"streams/transform-streams/reentrant-strategies.any.js",
					"streams/transform-streams/strategies.any.js",
				],
			},
			{
				name: "TransformStream backpressure",
				tests: ["streams/transform-streams/backpressure.any.js"],
			},
			{
				name: "TransformStream errors",
				tests: ["streams/transform-streams/errors.any.js"],
			},
			{
				name: "Transformer#cancel",
				tests: ["streams/transform-streams/cancel.any.js"],
			},
			{
				name: "Transformer#flush",
				tests: ["streams/transform-streams/flush.any.js"],
			},
			{
				name: "TransformStreamDefaultController#terminate",
				tests: ["streams/transform-streams/terminate.any.js"],
			},
			{
				name: "TransformStream transfer",
				tests: ["streams/transferable/transform-stream-members.any.js"],
			},
		],
	},
	{
		id: "url",
		name: "URL",
		apis: [
			{ name: "URL#searchParams", tests: ["url/url-searchparams.any.js"] },
			{ name: "URL#canParse", tests: ["url/url-statics-canparse.any.js"] },
			{ name: "URL#parse", tests: ["url/url-statics-parse.any.js"] },
			{ name: "URL#toJSON", tests: ["url/url-tojson.any.js"] },
			{
				name: "URLSearchParams#constructor",
				tests: ["url/urlencoded-parser.any.js", "url/urlsearchparams-constructor.any.js"],
			},
			{ name: "URLSearchParams#append", tests: ["url/urlsearchparams-append.any.js"] },
			{ name: "URLSearchParams#delete", tests: ["url/urlsearchparams-delete.any.js"] },
			{ name: "URLSearchParams#forEach", tests: ["url/urlsearchparams-foreach.any.js"] },
			{ name: "URLSearchParams#get", tests: ["url/urlsearchparams-get.any.js"] },
			{ name: "URLSearchParams#getAll", tests: ["url/urlsearchparams-getall.any.js"] },
			{ name: "URLSearchParams#has", tests: ["url/urlsearchparams-has.any.js"] },
			{ name: "URLSearchParams#set", tests: ["url/urlsearchparams-set.any.js"] },
			{ name: "URLSearchParams#size", tests: ["url/urlsearchparams-size.any.js"] },
			{ name: "URLSearchParams#sort", tests: ["url/urlsearchparams-sort.any.js"] },
			{
				name: "URLSearchParams#toString",
				tests: ["url/urlsearchparams-stringifier.any.js"],
			},
		],
	},
	{
		id: "urlpattern",
		name: "URL Pattern",
		apis: [
			{
				name: "URLPattern#constructor",
				tests: ["urlpattern/urlpattern-constructor.any.js"],
			},
			{
				name: "URLPattern#hasRegExpGroups",
				tests: ["urlpattern/urlpattern-hasregexpgroups.any.js"],
			},
			{
				name: "URLPattern#exec",
				tests: ["urlpattern/urlpattern.https.any.js"],
			},
		],
	},
	{
		id: "hr-time",
		name: "High Resolution Time",
		apis: [
			{ name: "performance#now", tests: ["hr-time/monotonic-clock.any.js"] },
			{ name: "performance#timeOrigin", tests: ["hr-time/basic.any.js"] },
		],
	},
];

function wptCompatibilityHtml(manifest: WptManifest): string {
	const manifestPaths = new Set(manifest.tests.map((test) => test.path));
	const catalogPaths = WPT_DOMAINS.flatMap((domain) => domain.apis).flatMap(
		(api) => api.tests,
	);
	const missing = catalogPaths.filter((pathname) => !manifestPaths.has(pathname));
	const uncatalogued = [...manifestPaths].filter(
		(pathname) => !catalogPaths.includes(pathname),
	);
	if (missing.length > 0 || uncatalogued.length > 0) {
		throw new Error(
			`compatibility WPT catalog drift: missing=${missing.join(",")} uncatalogued=${uncatalogued.join(",")}`,
		);
	}
	return WPT_DOMAINS.map(
		(domain) => `<section class="inventory-group" aria-labelledby="wpt-${domain.id}">
	<div class="inventory-heading">
		<h3 id="wpt-${domain.id}">${escapeHtml(domain.name)}</h3>
		<span>${domain.apis.length} API ${domain.apis.length === 1 ? "slice" : "slices"}</span>
	</div>
	<div class="table-wrap">
		<table>
			<thead><tr><th>API</th><th>Status</th></tr></thead>
			<tbody>
${domain.apis
	.map(
		(api) => `				<tr>
					<td><code class="api-name">${escapeHtml(api.name)}</code></td>
					<td><span class="status partial">Partial implementation</span></td>
				</tr>`,
	)
	.join("\n")}
			</tbody>
		</table>
	</div>
</section>`,
	).join("\n");
}

function updateCompatibility(): void {
	const manifest = JSON.parse(readFileSync(WPT_FILE, "utf8")) as WptManifest;
	const expectations = JSON.parse(
		readFileSync(WPT_EXPECTATIONS_FILE, "utf8"),
	) as WptExpectations;
	let html = renderSiteTemplate(
		readFileSync("website/templates/compatibility.html", "utf8"),
		"compatibility",
	);
	html = replaceRegion(
		html,
		"compatibility-summary",
		`<strong>${manifest.tests.length}</strong><span>fully passing WPT files</span>
<strong>${Object.keys(NODE_SURFACE).length}</strong><span>recognized Node.js modules</span>
<strong>${expectations.expectations.length}</strong><span>suppressed WPT failures</span>`,
		COMPATIBILITY_FILE,
	);
	html = replaceRegion(
		html,
		"node-compatibility",
		`${nodeCompatibilityHtml()}\n${nodeCorpusHtml()}`,
		COMPATIBILITY_FILE,
	);
	html = replaceRegion(
		html,
		"wpt-compatibility",
		wptCompatibilityHtml(manifest),
		COMPATIBILITY_FILE,
	);
	html = replaceRegion(
		html,
		"wpt-revision",
		`<code>${escapeHtml(manifest.revision)}</code>`,
		COMPATIBILITY_FILE,
	);
	writeFileSync(COMPATIBILITY_FILE, html);
	formatSiteFiles([COMPATIBILITY_FILE]);
}

function jsonScript(value: unknown): string {
	return JSON.stringify(value).replaceAll("<", "\\u003c");
}

export function formatSiteFiles(files: Array<string>): void {
	execFileSync(FORMATTER, files, { stdio: "ignore" });
}

export function updateSite(): void {
	const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
		version: string;
	};
	const meta = JSON.parse(readFileSync(SITE_META_FILE, "utf8")) as SiteMeta;
	const test262 = test262History();
	const javascript = javascriptHistory();
	const selfCompile = selfCompileHistory();
	const data = {
		version: packageJson.version,
		test262,
		javascript,
		selfCompile,
		binary: meta,
	};
	let html = renderSiteTemplate(
		readFileSync("website/templates/index.html", "utf8"),
		"overview",
	);
	html = replaceRegion(
		html,
		"site-data",
		`<script id="site-data" type="application/json">${jsonScript(data)}</script>`,
	);
	const mascot = readFileSync(MASCOT_FILE).toString("base64");
	html = replaceRegion(
		html,
		"mascot",
		`<img class="mascot" src="data:image/webp;base64,${mascot}" alt="A focused Belgian Malinois with a mischievous expression" width="768" height="768">`,
	);
	writeFileSync(SITE_FILE, html);
	formatSiteFiles([SITE_FILE]);
	updateCompatibility();
}

const isMain =
	process.argv[1] !== undefined &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const progress = new CommandProgress("site-update");
	progress.stage(1, 1, "update site history and compatibility data");
	updateSite();
	progress.stagePassed(1, 1, "update site history and compatibility data");
	progress.complete();
}
