import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { Op } from "../../../src/compiler/ir.ts";
import { analyzeModule } from "../../../src/compiler/source.ts";
import type { ModuleOutline } from "../../../src/compiler/source.ts";
import { sha256, Store } from "../../../src/store/store.ts";
import { pairedSummary, writeResult } from "../manifest.ts";
import { driverCommand, matchesOracle, median, round } from "../scaling/harness.ts";
import type { TraceDocument } from "../scaling/harness.ts";
import {
	captureModule,
	captureSource,
	checkProduct,
	compilerFingerprint,
	editModule,
	fixture,
	growthExpression,
	setup,
} from "./fixture.ts";

const rows = [
	{ name: "cold", budgetMs: 4000 },
	{ name: "private expression", budgetMs: 500 },
	{ name: "insert declaration", budgetMs: 500 },
	{ name: "remove capture reader", budgetMs: 500 },
	{ name: "inlined callee", budgetMs: 1000 },
	{ name: "restore capture", budgetMs: 500 },
] as const;
const totalBudgetMs = 7000;
const sibling = `${captureModule}#pair/g`;

const {
	manifest,
	scratch,
	pack,
	driver,
	samples: repeats,
	compilerSha256,
} = setup("sequence", { option: "repeats", standard: 5 });
const timed: Array<{ sourceSha256: string; rows: Array<ReturnType<typeof timedRow>> }> =
	[];
const diagnostics: Array<ReturnType<typeof tracedRow>> = [];
const restart: Array<ReturnType<typeof restartChecks>> = [];
let fixtureEvidence: ReturnType<typeof fixture>["fixtureEvidence"] | undefined;
let failure: string | undefined;

interface Target {
	readonly output: string;
	readonly store: string;
}
function target(name: string): Target {
	return {
		output: path.join(scratch, name, "app"),
		store: path.join(scratch, name, "store"),
	};
}
function build(
	entry: string,
	target: Target,
	persist: "full" | "off",
	traceFile?: string,
) {
	const [command, prefix] = driverCommand({ driver });
	const argv = [
		...prefix,
		"build",
		entry,
		"-o",
		target.output,
		"--pack",
		pack,
		"--store",
		target.store,
		"--persist",
		persist,
		...(traceFile === undefined ? [] : ["--trace", traceFile]),
	];
	const start = performance.now();
	const result = spawnSync(command, argv, {
		encoding: "utf8",
		timeout: 120_000,
	});
	const wallMs = performance.now() - start;
	if (result.error) throw result.error;
	return { status: result.status, stderr: result.stderr, wallMs };
}

function requireBuild(
	entry: string,
	target: Target,
	persist: "full" | "off",
	traceFile?: string,
) {
	const result = build(entry, target, persist, traceFile);
	if (result.status !== 0) throw new Error(result.stderr);
	return result;
}

const digest = (file: string) =>
	createHash("sha256").update(readFileSync(file)).digest("hex");
type Program = ReturnType<typeof fixture>;
type Version = { readonly module: string; readonly pair: string };

function versions(program: Program): Array<Version> {
	const changed = growthExpression(5);
	return [
		{ module: program.moduleSource(), pair: captureSource() },
		{ module: program.moduleSource(changed), pair: captureSource() },
		{ module: program.moduleSource(changed, true), pair: captureSource() },
		{ module: program.moduleSource(changed, true), pair: captureSource(true) },
		{ module: program.moduleSource(changed, true, 4), pair: captureSource(true) },
		{ module: program.moduleSource(changed, true, 4), pair: captureSource() },
	];
}

function apply(program: Program, version: Version, previous?: Version) {
	if (version.module !== previous?.module) writeFileSync(program.module, version.module);
	if (version.pair !== previous?.pair) writeFileSync(program.pair, version.pair);
}

function timedRow(program: Program, full: Target, off: Target, rep: number, row: number) {
	const offFirst = (rep + row) % 2 !== 0;
	const first = offFirst
		? requireBuild(program.entry, off, "off")
		: requireBuild(program.entry, full, "full");
	const second = offFirst
		? requireBuild(program.entry, full, "full")
		: requireBuild(program.entry, off, "off");
	const parity = checkProduct(program.entry, full.output);
	const clean = matchesOracle(off.output, parity.expected);
	const fullDigest = digest(full.output);
	const cleanDigest = digest(off.output);
	return {
		fullMs: (offFirst ? second : first).wallMs,
		offMs: (offFirst ? first : second).wallMs,
		order: offFirst ? ["off", "full"] : ["full", "off"],
		fullDigest,
		cleanDigest,
		cleanIdentical: fullDigest === cleanDigest,
		parity,
		clean,
	};
}

function restartChecks(program: Program, target: Target, expectedDigest: string) {
	const unchanged = requireBuild(program.entry, target, "full");
	unlinkSync(target.output);
	const recovery = requireBuild(program.entry, target, "full");
	return {
		unchangedMs: unchanged.wallMs,
		recoveryMs: recovery.wallMs,
		recoveredIdentical: digest(target.output) === expectedDigest,
		unchangedMode: unchanged.stderr.split(":", 1)[0],
		recoveryMode: recovery.stderr.split(":", 1)[0],
	};
}

interface FamilyState {
	readonly name: string;
	readonly key: string;
	readonly output: { readonly object: string };
}
interface ModuleRecord {
	readonly outline: ModuleOutline;
	readonly families: ReadonlyArray<FamilyState>;
}
const moduleKeys = (store: Store) =>
	readdirSync(path.join(store.root, "records/module")).map((name) =>
		path.basename(name, ".json"),
	);

function captureRecord(store: Store, keys: ReadonlyArray<string>) {
	for (const key of keys) {
		const record = store.getRecord<ModuleRecord>("module", key);
		if (record?.outline.id === captureModule) return { key, record };
	}
	throw new Error("capture module record missing");
}

/** Where `g` finds the binding that it reads, in the vector that `pair` makes for it. */
function captureSlot(source: string) {
	const module = analyzeModule(captureModule, "dependency", source, { digest: sha256 });
	const layout = module.family("pair").vectors.find((vector) => vector.length > 0);
	const { op, a, b, bindings } = module.family("pair/g");
	const read = op.indexOf(Op.CaptureRead);
	if (layout === undefined || read < 0)
		throw new Error("expected a sibling that reads a capture");
	return { layout, binding: bindings[a[read]!]!, slot: b[read]! };
}

function slotBlindControl(
	program: Program,
	buildTarget: Target,
	previous: ModuleRecord,
	moved: ReturnType<typeof captureRecord>,
) {
	const store = new Store(buildTarget.store);
	const stale = previous.families.find(({ name }) => name === "pair/g");
	const current = moved.record.families.find(({ name }) => name === "pair/g");
	if (!stale || !current || stale.key === current.key)
		throw new Error("expected different keys for the old and moved sibling");
	// Looking up the old sibling after a layout change is the consequence of ignoring its slot in the key.
	store.putRecord("module", moved.key, {
		...moved.record,
		families: moved.record.families.map((family) =>
			family.key === current.key ? { ...family, output: stale.output } : family,
		),
	});
	try {
		const control = { ...buildTarget, output: path.join(scratch, "slot-blind", "app") };
		const traceFile = path.join(scratch, "control-trace.json");
		requireBuild(program.entry, control, "full", traceFile);
		const trace = JSON.parse(readFileSync(traceFile, "utf8")) as TraceDocument;
		const linked = trace.families.find(({ id }) => id === sibling);
		const parity = checkProduct(program.entry, control.output);
		return {
			reusedStaleSibling:
				linked?.object === stale.output.object && linked.action !== "emitted",
			failedAsExpected:
				!parity.ok &&
				parity.mismatches.some(
					({ actualStatus, actual }) =>
						actualStatus !== 0 || !actual.trimEnd().endsWith(" 70"),
				),
			parity,
		};
	} finally {
		store.putRecord("module", moved.key, moved.record);
	}
}

function diagnosticPosition(program: Program, buildTarget: Target, version: Version) {
	const broken = version.module.replace(
		"function f3(x, d) {",
		"function f3(x, d) {\n\tbreak;",
	);
	const line =
		broken.slice(0, broken.indexOf("function f3(x, d) {")).split("\n").length + 1;
	writeFileSync(program.module, broken);
	try {
		const result = build(program.entry, buildTarget, "full");
		const expected = `${editModule}:${line}:7`;
		return {
			expected,
			diagnostic: result.stderr.trim(),
			correct:
				result.status === 1 &&
				result.stderr.includes(expected) &&
				result.stderr.includes("Illegal break statement"),
		};
	} finally {
		writeFileSync(program.module, version.module);
	}
}

function symbolAddress(output: string, symbol: string | undefined) {
	if (symbol === undefined) return null;
	const nm = spawnSync("/usr/bin/nm", ["-n", output], {
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
	});
	if (nm.status !== 0) throw new Error(nm.stderr);
	const row = nm.stdout.split("\n").find((line) => line.endsWith(` ${symbol}`));
	return row?.trim().split(/\s+/, 1)[0] ?? null;
}

function tracedRow(
	program: Program,
	buildTarget: Target,
	row: number,
	version: Version,
	previous?: TraceDocument,
	oldCapture?: ModuleRecord,
	initialKeys: ReadonlySet<string> = new Set(),
) {
	const traceFile = path.join(scratch, "build-trace.json");
	requireBuild(program.entry, buildTarget, "full", traceFile);
	const trace = JSON.parse(readFileSync(traceFile, "utf8")) as TraceDocument;
	const prior = new Set(previous?.families.map(({ id }) => id));
	const current = new Set(trace.families.map(({ id }) => id));
	const eligible = trace.families.filter(({ id }) => prior.has(id));
	const reused = eligible.filter(({ action }) => action !== "emitted").length;
	const find = (name: string) => trace.families.find(({ id }) => id === name);
	const emitted = trace.families.filter(({ action }) => action === "emitted");
	const positionTarget = find(`${editModule}#positionProbe`);
	const caller = find(`${editModule}#editProbe`);
	const link =
		row <= 1
			? {
					positionTarget: positionTarget?.symbol,
					positionTargetAddress: symbolAddress(
						buildTarget.output,
						positionTarget?.symbol,
					),
					callerObject: caller?.object,
					privateTextBytes: find(`${editModule}#privateStep`)?.textSize,
				}
			: undefined;
	const store = new Store(buildTarget.store);
	const parity = checkProduct(program.entry, buildTarget.output);
	const productDigest = digest(buildTarget.output);
	const capture =
		row === 0 || row === 3 || row === 5
			? captureRecord(
					store,
					moduleKeys(store).filter(
						(key) => row === 0 || (row === 3) !== initialKeys.has(key),
					),
				)
			: undefined;
	const captureEvidence = capture
		? {
				...captureSlot(version.pair),
				sibling: find(sibling),
				...(row === 3 && oldCapture
					? { control: slotBlindControl(program, buildTarget, oldCapture, capture) }
					: {}),
			}
		: undefined;
	const positions =
		row === 2 ? diagnosticPosition(program, buildTarget, version) : undefined;
	const { lowerings, emissions, objectsChanged, moduleVisits, linkJobs } = trace.counters;
	return {
		trace,
		capture,
		evidence: {
			row: rows[row]!.name,
			mode: trace.mode,
			counters: { lowerings, emissions, objectsChanged, moduleVisits, linkJobs },
			families: trace.families.length,
			unrelatedRecordsMissingFromTrace: [...prior].filter((id) => !current.has(id))
				.length,
			recordsReused: {
				reused,
				eligible: eligible.length,
				rate: eligible.length ? reused / eligible.length : null,
			},
			emitted: row === 0 ? undefined : emitted.map(({ id }) => id),
			productDigest,
			parity,
			link,
			capture: captureEvidence,
			positions,
		},
	};
}

try {
	const program = fixture(scratch);
	fixtureEvidence = program.fixtureEvidence;
	const source = versions(program);
	for (let rep = 0; rep < repeats; rep++) {
		console.log(`sequence pair ${rep + 1}/${repeats}`);
		const full = target("full");
		const off = target("off");
		const pair = {
			sourceSha256: compilerFingerprint(),
			rows: [] as Array<ReturnType<typeof timedRow>>,
		};
		timed.push(pair);
		for (const [row, version] of source.entries()) {
			apply(program, version, source[row - 1]);
			pair.rows.push(timedRow(program, full, off, rep, row));
		}
		restart.push(restartChecks(program, full, pair.rows.at(-1)!.fullDigest));
		for (const output of [full, off])
			rmSync(path.dirname(output.output), { recursive: true, force: true });
	}
	console.log("sequence traced replay");
	const replay = target("traced");
	const store = new Store(replay.store);
	let initialKeys = new Set<string>();
	for (const [row, version] of source.entries()) {
		apply(program, version, source[row - 1]);
		const result = tracedRow(
			program,
			replay,
			row,
			version,
			diagnostics[row - 1]?.trace,
			diagnostics[0]?.capture?.record,
			initialKeys,
		);
		diagnostics.push(result);
		if (row === 2) initialKeys = new Set(moduleKeys(store));
	}
} catch (error) {
	failure = String(error);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}

const complete = timed.filter(({ rows }) => rows.length === 6);
const fullTotals = complete.map(({ rows }) =>
	rows.reduce((total, row) => total + row.fullMs, 0),
);
const offTotals = complete.map(({ rows }) =>
	rows.reduce((total, row) => total + row.offMs, 0),
);
const trace = diagnostics.map(({ evidence }) => evidence);
const [cold, privateEdit, insertion, removal, inlined, restored] = trace;
/** `callTarget`, the caller that holds a copy of it, and the entry, which holds that caller's. */
const inliners = new Set([
	`${editModule}#callTarget`,
	`${editModule}#editProbe`,
	"main.js#<main>",
]);
const privateLink = cold?.link && privateEdit?.link;
const requirements = [
	cold?.parity.ok === true,
	privateEdit?.emitted?.length === 1 &&
		privateEdit.emitted[0] === `${editModule}#privateStep` &&
		privateLink &&
		cold.link?.positionTargetAddress !== null &&
		privateLink.positionTargetAddress !== null &&
		privateLink.positionTargetAddress !== cold.link?.positionTargetAddress &&
		privateLink.callerObject === cold.link?.callerObject,
	(insertion?.recordsReused.rate ?? 0) >= 0.99 &&
		insertion?.unrelatedRecordsMissingFromTrace === 0 &&
		insertion.positions?.correct === true,
	cold?.capture?.slot === 1 &&
		removal?.capture?.slot === 0 &&
		removal.capture.sibling?.action === "emitted" &&
		removal.capture.sibling.object !== cold.capture.sibling?.object &&
		removal.parity.siblingReturns70 &&
		removal.parity.ok &&
		removal.capture.control?.reusedStaleSibling &&
		removal.capture.control.failedAsExpected,
	inlined?.parity.ok === true &&
		inlined.emitted?.includes(`${editModule}#editProbe`) === true &&
		inlined.emitted.every((id) => inliners.has(id)),
	restored?.capture?.slot === cold?.capture?.slot &&
		restored?.parity.siblingReturns70 &&
		restored.parity.ok &&
		restored.capture?.sibling?.object === cold?.capture?.sibling?.object,
];
const summary = rows.map((row, index) => {
	const measurements = timed.flatMap(({ rows }) => (rows[index] ? [rows[index]!] : []));
	const fullMedianMs = measurements.length
		? round(median(measurements.map(({ fullMs }) => fullMs)))
		: null;
	const offMedianMs = measurements.length
		? round(median(measurements.map(({ offMs }) => offMs)))
		: null;
	const sameOutput =
		measurements.length === repeats &&
		measurements.every(
			({ parity, clean, cleanIdentical, fullDigest }) =>
				parity.ok &&
				clean.ok &&
				cleanIdentical &&
				fullDigest === trace[index]?.productDigest,
		) &&
		trace[index]?.parity.ok === true;
	return {
		...row,
		fullMedianMs,
		offMedianMs,
		sameOutput,
		status:
			fullMedianMs === null
				? "incomplete"
				: fullMedianMs <= row.budgetMs && sameOutput && requirements[index]
					? "pass"
					: "fail",
		evidencePassed: requirements[index] === true,
	};
});
const endingSha256 = compilerFingerprint();
const sourceStable =
	endingSha256 === compilerSha256 &&
	timed.every(({ sourceSha256 }) => sourceSha256 === compilerSha256);
const fullMedianMs = fullTotals.length ? round(median(fullTotals)) : null;
const offMedianMs = offTotals.length ? round(median(offTotals)) : null;
writeResult(manifest, {
	fixture: fixtureEvidence,
	sourceStable,
	endingSha256,
	rows: summary,
	completeSequence: {
		fullMedianMs,
		offMedianMs,
		budgetMs: totalBudgetMs,
		belowBudget: fullMedianMs !== null && fullMedianMs <= totalBudgetMs,
		fasterThanOff:
			fullMedianMs !== null && offMedianMs !== null && fullMedianMs < offMedianMs,
		fullTotals,
		offTotals,
		paired: fullTotals.length ? pairedSummary(offTotals, fullTotals) : null,
	},
	firstFailingCase: failure ?? summary.find(({ status }) => status !== "pass")?.name,
	trace,
	timed,
	restart: {
		unchanged: {
			medianMs: round(median(restart.map((row) => row.unchangedMs))),
			budgetMs: 100,
		},
		recovery: {
			medianMs: round(median(restart.map((row) => row.recoveryMs))),
			budgetMs: 400,
		},
		runs: restart,
	},
	failure,
});
for (const { name, fullMedianMs, offMedianMs, status, evidencePassed } of summary)
	console.log(
		`${name}: ${fullMedianMs} ms, reuse off ${offMedianMs} ms, ${status}, evidence ${evidencePassed ? "passed" : "failed"}`,
	);
if (failure) {
	console.error(failure);
	process.exitCode = 1;
}
