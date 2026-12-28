// Temporary frontend comparison, removed with the control frontend.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { parseModuleGoal } from "../src/compiler/frontend/module-goal.ts";
import { lowerCandidateModule } from "../src/compiler/frontend/module.ts";
import { NameTable } from "../src/compiler/frontend/names.ts";
import { parseProgram } from "../src/compiler/frontend/parser.ts";
import { Rejection } from "../src/compiler/frontend/rejection.ts";
import { locate, optimizeDeclaration } from "../src/compiler/lowered-declaration.ts";
import type { LoweredDeclaration } from "../src/compiler/lowered-declaration.ts";
import { analyzeLoweredModule, lowerModuleDeclarations } from "../src/compiler/source.ts";
import { hashCompilerSources } from "../src/driver/identity.ts";
import { TEST262_METADATA } from "../src/test262/constants.ts";
import { test262Checkout } from "../src/test262/files.ts";
import { extractFrontmatterFromSource } from "../src/test262/frontmatter.ts";
import { test262RunsInVariant, test262ScriptStrictness } from "../src/test262/policy.ts";
import { parseTest262Manifest } from "../src/test262/selection.ts";
import { test262Expectation } from "../src/test262/verdict.ts";
import {
	analyzeOptions,
	classBindingOrderComparison,
	controlGrammar,
	DELETED_SUPER_CALL_NAME,
	deletedSuperCallComparison,
	detectGoal,
	diagnosticExclusion,
	EMBED_SOURCE_COORDINATES,
	embeddedModuleComparison,
	erasedSource,
	evidenceDigest,
	FOR_IN_SCRIPT_VAR_ORDER,
	firstDifference,
	GOALS,
	loadGoal,
	observe,
	parseCandidate,
	parseOptions,
	reportPath,
	scriptVarOrderComparison,
	sourcePaths,
} from "../tests/compiler/frontend-evidence.ts";
import { argumentsRecordComparison, staticBlockCellComparison } from "../tests/compiler/frontend-evidence-cells.ts";
import { loaderRequestComparison } from "../tests/compiler/frontend-evidence-loaders.ts";
import {
	nestedPatternComparison,
	overwrittenFamilyComparison,
	tagPositionComparison,
} from "../tests/compiler/frontend-evidence-lowering.ts";
import type {
	Goal,
	Outcome,
	Rejected,
	SourceInput,
} from "../tests/compiler/frontend-evidence.ts";
import { topLevelFunctions } from "../tests/compiler/frontend-plans.ts";
import { controlModule, lowered } from "../tests/compiler/frontend-testing.ts";

type LoweredModule = ReturnType<typeof lowerModuleDeclarations>;
type Optimized = ReturnType<typeof optimizeDeclaration>;
type Lower = (input: SourceInput, evalPolicy?: true) => LoweredModule | Rejection;

const lowerControl: Lower = ({ file, text, goal }, evalPolicy) =>
	lowerModuleDeclarations(file, "dependency", text, {
		...analyzeOptions(goal),
		evalPolicy,
	});
const lowerCandidate: Lower = ({ file, text, goal }, evalPolicy) =>
	lowerCandidateModule(file, "dependency", text, { ...analyzeOptions(goal), evalPolicy });

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		help: { type: "boolean" },
		summary: { type: "boolean" },
		functions: { type: "boolean" },
		goal: { type: "string", default: "driver" },
		test262: { type: "boolean" },
		"test262-manifests": { type: "boolean" },
		"test262-records": { type: "boolean" },
		offset: { type: "string" },
		limit: { type: "string" },
	},
});
const goal = values.goal;
const selectedGoal = GOALS.find((each) => each === goal);
if (selectedGoal === undefined && goal !== "driver" && goal !== "all")
	throw new Error("--goal must be driver, all, module, commonjs, sloppy or strict");

if (values.help) {
	console.log(`Usage: node scripts/frontend-compare.ts [--summary] [--functions] [--goal driver|all|module|commonjs|sloppy|strict] [files or directories...]
       node scripts/frontend-compare.ts --test262 [--test262-manifests] [path substring]
       node scripts/frontend-compare.ts --test262-records [--goal all|module|sloppy|strict] [--offset N] [--limit N] [path prefixes...]
The default file selection is src, tests/local and tests/corpus. --functions compares
top-level function excerpts with control module context. The default compares whole files.
Test262 record mode skips parse negatives and enables direct eval lowering.`);
	process.exit(0);
}
const test262Records = values["test262-records"] === true;
if (
	(!values.test262 && !test262Records && values["test262-manifests"]) ||
	(values.test262 && (test262Records || goal !== "driver" || positionals.length > 1)) ||
	((values.test262 || test262Records) && values.functions) ||
	(test262Records && selectedGoal === "commonjs") ||
	(!test262Records && (values.offset !== undefined || values.limit !== undefined))
)
	throw new Error("Invalid Test262 options. See --help for the available selections.");

function sliceBound(
	name: string,
	value: string | undefined,
	minimum: number,
	fallback: number,
) {
	if (value === undefined) return fallback;
	const number = Number(value);
	if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < minimum)
		throw new Error(`--${name} must be an integer of at least ${minimum}`);
	return number;
}

const offset = sliceBound("offset", values.offset, 0, 0);
const limit = sliceBound("limit", values.limit, 1, Infinity);

interface Pair<T = unknown> {
	readonly candidate: Outcome<T>;
	readonly control: Outcome<T>;
}

type CaseStatus =
	| "crash"
	| "bothRejected"
	| "candidateOnly"
	| "controlOnly"
	| "bothAccepted";

function caseStatus({ candidate, control }: Pair): CaseStatus {
	if (candidate.status === "crash" || control.status === "crash") return "crash";
	if (candidate.status === "rejected")
		return control.status === "rejected" ? "bothRejected" : "candidateOnly";
	return control.status === "rejected" ? "controlOnly" : "bothAccepted";
}

function diagnosticAgreement(candidate: Rejected, control: Rejected) {
	const project = (map: (diagnostic: Rejected["diagnostics"][number]) => unknown) =>
		firstDifference(candidate.diagnostics.map(map), control.diagnostics.map(map)) ===
		undefined;
	return {
		kind: candidate.kind === control.kind,
		line: project(({ line }) => line),
		column: project(({ column }) => column),
		phase: project(({ earlyError }) => earlyError?.phase),
		name: project(({ earlyError }) => earlyError?.name),
		message: project(({ message }) =>
			message.replace(/^(?:syntax error|unsupported CommonJS module syntax): /, ""),
		),
	};
}

function verdict(pair: Pair) {
	const status = caseStatus(pair);
	const agreement =
		pair.candidate.status === "rejected" && pair.control.status === "rejected"
			? diagnosticAgreement(pair.candidate, pair.control)
			: undefined;
	const show = (outcome: Outcome<unknown>) =>
		outcome.status === "accepted" ? { status: outcome.status } : outcome;
	return {
		status,
		agreement,
		candidate: show(pair.candidate),
		control: show(pair.control),
	};
}

function emptyTotals() {
	return {
		cases: 0,
		equalBefore: 0,
		equalAfter: 0,
		different: 0,
		candidateOnly: 0,
		controlOnly: 0,
		bothRejected: 0,
		diagnosticsAgree: 0,
		crash: 0,
		noFunctions: 0,
	};
}

type Totals = ReturnType<typeof emptyTotals>;
type Verdict = ReturnType<typeof verdict>;
type RecordRow = Verdict & { readonly before?: string; readonly after?: string };
type WholeComparison = RecordRow & {
	readonly declarations?: ReadonlyArray<{
		readonly name: string;
		readonly before?: string;
		readonly after?: string;
	}>;
	readonly exclusions: ReadonlyArray<string>;
};

function tally(totals: Totals, row: RecordRow) {
	totals.cases++;
	if (row.status === "bothAccepted") {
		totals.equalBefore += Number(row.before === undefined);
		totals.equalAfter += Number(row.after === undefined);
		totals.different += Number(row.before !== undefined || row.after !== undefined);
	} else {
		totals[row.status]++;
		if (row.agreement !== undefined)
			totals.diagnosticsAgree += Number(Object.values(row.agreement).every(Boolean));
	}
}

function failed({
	different,
	candidateOnly,
	controlOnly,
	bothRejected,
	diagnosticsAgree,
	crash,
}: Totals) {
	return (
		different + candidateOnly + controlOnly + bothRejected - diagnosticsAgree + crash > 0
	);
}

const groups = new Map<
	string,
	{ side: string; kind: string; message: string; example: string; count: number }
>();
function group(row: Verdict) {
	const side =
		row.status === "candidateOnly"
			? "candidate"
			: row.status === "controlOnly"
				? "control"
				: undefined;
	if (side === undefined) return;
	const rejected = row[side];
	if (rejected.status !== "rejected") return;
	const first = rejected.diagnostics[0];
	if (first === undefined) return;
	const key = JSON.stringify([side, rejected.kind, first.message]);
	const existing = groups.get(key);
	if (existing) existing.count++;
	else
		groups.set(key, {
			side,
			kind: rejected.kind,
			message: first.message,
			example: `${first.file}:${first.line}:${first.column}`,
			count: 1,
		});
}

function optimize(value: LoweredDeclaration, { describesCalls, inputs }: LoweredModule) {
	return optimizeDeclaration(value, inputs, describesCalls);
}

interface OptimizedView {
	readonly record: Optimized;
	readonly summaries: ReadonlyMap<string, Optimized["summaries"][number]>;
}

function optimizedView(record: Optimized): OptimizedView {
	return {
		record,
		summaries: new Map(record.summaries.map((summary) => [summary.name, summary])),
	};
}

function optimizedFamily({ record, summaries }: OptimizedView, name: string) {
	return {
		ir: record.lowered.get(name),
		summary: summaries.get(name),
		positions: record.positions.get(name),
		calls: record.callSites.get(name),
		revisits: record.revisits.get(name),
		growth: record.growth.get(name),
	};
}

function orderedNames(record: LoweredDeclaration) {
	return Object.values(record.names).map((names) => [...names]);
}

function compareRecord(
	input: SourceInput,
	pair: Pair<LoweredDeclaration>,
	context: { candidate: LoweredModule; control: LoweredModule },
) {
	if (pair.candidate.status !== "accepted" || pair.control.status !== "accepted")
		return { ...verdict(pair), families: [] };
	const actual = pair.candidate.value;
	const expected = pair.control.value;
	const candidate = observe(input, () =>
		optimizedView(optimize(actual, context.candidate)),
	);
	const control = observe(input, () =>
		optimizedView(optimize(expected, context.control)),
	);
	if (candidate.status !== "accepted" || control.status !== "accepted")
		return { ...verdict({ candidate, control }), families: [] };

	const names = firstDifference(orderedNames(actual), orderedNames(expected), "$.names");
	const before =
		firstDifference(
			[...actual.families.keys()],
			[...expected.families.keys()],
			"$.families.keys",
		) ??
		names ??
		firstDifference(actual, expected);
	const after = firstDifference(candidate.value.record, control.value.record);
	const families = [];
	for (const name of new Set([...actual.families.keys(), ...expected.families.keys()])) {
		const left = actual.families.get(name);
		const right = expected.families.get(name);
		if (left?.ir.kind !== "function" && right?.ir.kind !== "function") continue;
		families.push({
			name,
			before: firstDifference(left, right) ?? names,
			after: firstDifference(
				optimizedFamily(candidate.value, name),
				optimizedFamily(control.value, name),
			),
		});
	}
	return { ...verdict(pair), before, after, families };
}

function countFunctions(record: LoweredDeclaration): number {
	return [...record.families.values()].filter(({ ir }) => ir.kind === "function").length;
}

function declarationKey({ name, start }: LoweredDeclaration) {
	return `${name}@${start}`;
}

function compareWhole(
	input: SourceInput,
	totals: Totals,
	evalPolicy?: true,
): WholeComparison {
	const pair = {
		candidate: observe(input, () => lowerCandidate(input, evalPolicy)),
		control: observe(input, () => lowerControl(input, evalPolicy)),
	};
	const file = { ...verdict(pair), exclusions: [] };
	if (pair.candidate.status !== "accepted" || pair.control.status !== "accepted") {
		const available =
			pair.candidate.status === "accepted"
				? pair.candidate.value
				: pair.control.status === "accepted"
					? pair.control.value
					: undefined;
		const count =
			available?.declarations.reduce((sum, record) => sum + countFunctions(record), 0) ??
			0;
		totals.cases += count;
		if (file.status !== "bothAccepted") totals[file.status] += count;
		if (
			file.agreement !== undefined &&
			!Object.values(file.agreement).every(Boolean) &&
			pair.candidate.status === "rejected" &&
			pair.control.status === "rejected"
		) {
			const exclusion = diagnosticExclusion(input, pair.candidate, pair.control);
			if (exclusion !== undefined)
				return {
					...file,
					agreement: { ...file.agreement, line: true, column: true, message: true },
					exclusions: [exclusion],
				};
		}
		return file;
	}
	const embedded = embeddedModuleComparison(
		input.text,
		pair.candidate.value,
		pair.control.value,
	);
	const candidate = embedded?.candidate ?? pair.candidate.value;
	const baseline = embedded?.control ?? pair.control.value;
	const reordered = scriptVarOrderComparison(input, candidate, baseline);
	const loaders = loaderRequestComparison(input, candidate, reordered ?? baseline);
	const control = loaders?.control ?? reordered ?? baseline;
	const exclusions: Array<string> = [...(loaders?.exclusions ?? [])];
	if (embedded !== undefined) exclusions.push(EMBED_SOURCE_COORDINATES);
	if (reordered !== undefined) exclusions.push(FOR_IN_SCRIPT_VAR_ORDER);
	const actual = new Map(
		candidate.declarations.map((record) => [declarationKey(record), record]),
	);
	const expected = new Map(
		control.declarations.map((record) => [declarationKey(record), record]),
	);
	const before =
		firstDifference([...actual.keys()], [...expected.keys()], "$.declarations.keys") ??
		firstDifference(candidate.inputs, control.inputs, "$.inputs") ??
		firstDifference(
			candidate.createdRequireSites,
			control.createdRequireSites,
			"$.createdRequireSites",
		);
	const rows = [];
	const projectedDeclarations = new Map<LoweredDeclaration, LoweredDeclaration>();
	const mayDeleteSuper = input.text.includes("super") && input.text.includes("delete");
	for (const name of new Set([...actual.keys(), ...expected.keys()])) {
		const left = actual.get(name);
		const right = expected.get(name);
		if (!left || !right) {
			const count = countFunctions((left ?? right)!);
			totals.cases += count;
			totals.different += count;
			rows.push({
				name,
				before: "$",
				after: "$",
				missing: left ? "control" : "candidate",
			});
			continue;
		}
		const deletedSuper = mayDeleteSuper
			? deletedSuperCallComparison(input.text, left, right)
			: undefined;
		if (deletedSuper !== undefined && !exclusions.includes(DELETED_SUPER_CALL_NAME))
			exclusions.push(DELETED_SUPER_CALL_NAME);
		const compare = (value: LoweredDeclaration) =>
			compareRecord(
				input,
				{
					candidate: { status: "accepted", value: left },
					control: { status: "accepted", value },
				},
				{ candidate, control },
			);
		let reference = deletedSuper ?? right;
		const recordExclusions = (projected: {
			control: LoweredDeclaration;
			exclusions: ReadonlySet<string>;
		}) => {
			reference = projected.control;
			for (const name of projected.exclusions)
				if (!exclusions.includes(name)) exclusions.push(name);
		};
		let row = compare(reference);
		if (
			"before" in row &&
			row.before !== undefined &&
			/\.ir\.(?:bindings|vectors)\[/.test(row.before)
		) {
			const numbered = classBindingOrderComparison(input, left, reference);
			if (numbered !== undefined) {
				recordExclusions(numbered);
				row = compare(reference);
			}
		}
		if ("before" in row && row.before !== undefined && /\.ir\./.test(row.before)) {
			const cells =
				argumentsRecordComparison(input, left, reference) ??
				staticBlockCellComparison(input, left, reference);
			if (cells !== undefined) {
				recordExclusions(cells);
				row = compare(reference);
			}
		}
		if ("before" in row && row.before !== undefined) {
			const lowered =
				overwrittenFamilyComparison(left, reference) ??
				nestedPatternComparison(input, left, reference) ??
				tagPositionComparison(input, left, reference);
			if (lowered !== undefined) {
				recordExclusions(lowered);
				row = compare(reference);
			}
		}
		if (reference !== right) projectedDeclarations.set(right, reference);
		accountFunctions(totals, row, countFunctions(right));
		rows.push({ name, ...row });
	}
	const report = fileRow(file, rows, before);
	if (report.status !== "bothAccepted") return { ...report, exclusions };
	const outlineControl =
		projectedDeclarations.size === 0
			? control
			: {
					...control,
					declarations: control.declarations.map(
						(record) => projectedDeclarations.get(record) ?? record,
					),
				};
	const outlines = {
		candidate: observe(input, () => analyzeLoweredModule(candidate).outline),
		control: observe(input, () => analyzeLoweredModule(outlineControl).outline),
	};
	return {
		...report,
		...verdict(outlines),
		after:
			report.after ??
			(outlines.candidate.status === "accepted" && outlines.control.status === "accepted"
				? firstDifference(outlines.candidate.value, outlines.control.value, "$.outline")
				: undefined),
		exclusions,
	};
}

function accountFunctions(
	totals: Totals,
	row: ReturnType<typeof compareRecord>,
	count: number,
) {
	if (row.status !== "bothAccepted") {
		for (let index = 0; index < count; index++) tally(totals, row);
		return;
	}
	for (const family of row.families) tally(totals, { ...row, ...family });
}

function fileRow<R extends { name: string; before?: string; after?: string }>(
	file: Verdict,
	rows: ReadonlyArray<R & Partial<Verdict>>,
	order?: string,
) {
	const phase = (key: "before" | "after") => {
		const first = rows.find((row) => row[key] !== undefined);
		return first === undefined
			? undefined
			: `$.declarations[${JSON.stringify(first.name)}]${first[key]!.slice(1)}`;
	};
	const failures = rows.filter(
		(row): row is R & Verdict =>
			row.status !== undefined && row.status !== "bothAccepted",
	);
	const crash = failures.find((row) => row.status === "crash");
	const rejection = failures[0];
	return {
		...(crash ?? rejection ?? file),
		before: order ?? phase("before"),
		after: order ?? phase("after"),
		declarations: rows,
	};
}

function compareExcerpts(input: SourceInput, totals: Totals) {
	const reference = observe(input, () => {
		const program = controlGrammar(input, erasedSource(input));
		const options = parseOptions(input);
		const module = controlModule(input.text, options, {
			id: input.file,
			control: analyzeOptions(input.goal),
			program,
		});
		return { module, options, spans: topLevelFunctions(program) };
	});
	if (reference.status !== "accepted")
		return verdict({
			candidate: observe(input, () => parseCandidate(input)),
			control: reference,
		});
	const { module, options, spans } = reference.value;
	const rows = [];
	for (const [start, node] of spans) {
		const control = module.declarations.find(
			(record) =>
				record.start === start &&
				record.families.get(record.name)?.ir.kind === "function",
		);
		if (control === undefined) continue;
		const name = declarationKey(control);
		const candidate = observe(input, () => {
			const found = parseProgram(input.text.slice(start, node.end), options);
			if (found instanceof Rejection) {
				throw new Rejection(
					found.kind,
					found.message,
					start + found.start,
					start + found.end,
				);
			}
			const [written] = found.functions;
			if (!written || found.functions.length !== 1)
				throw new Error("The excerpt did not produce exactly one top-level function");
			const exported = control.families.get(control.name)!.exported;
			const { families, names, ir } = lowered(
				written,
				found.names,
				start,
				module,
				exported,
			);
			return {
				name: ir.name,
				identity: control.identity,
				origin: locate(module.inputs.lineStarts, start),
				start,
				end: start + written.end,
				families,
				names,
			};
		});
		const row = compareRecord(
			input,
			{ candidate, control: { status: "accepted", value: control } },
			{ candidate: module, control: module },
		);
		accountFunctions(totals, row, countFunctions(control));
		group(row);
		rows.push({ name, ...row });
	}
	const file = fileRow(verdict({ candidate: reference, control: reference }), rows);
	if (rows.length === 0) totals.noFunctions++;
	return file;
}

function compareFiles() {
	const roots = positionals.length ? positionals : ["src", "tests/local", "tests/corpus"];
	const byGoal = new Map<Goal, { files: Totals; functions: Totals }>();
	const digest = [];
	const files = [];
	for (const file of sourcePaths(roots)) {
		const text = readFileSync(file, "utf8");
		digest.push([file, evidenceDigest(text)]);
		const detected = observe({ file, text, goal: "module" }, () => loadGoal(file, text));
		if (detected.status !== "accepted" && goal === "driver") {
			files.push({
				file,
				goal: "driver",
				...verdict({ candidate: detected, control: detected }),
			});
			continue;
		}
		const detectionInput: SourceInput = { file, text, goal: "module" };
		const detection = goal === "driver"
			? {
					control: observe(detectionInput, () => detectGoal(file, text)),
					candidate: observe(detectionInput, () =>
						parseModuleGoal(file, text, "detect", new NameTable(0)).format,
					),
				}
			: undefined;
		const goalDifference =
			detection !== undefined &&
			firstDifference(detection.candidate, detection.control) !== undefined;
		const goals =
			goal === "all"
				? GOALS
				: [selectedGoal ?? (detected.status === "accepted" ? detected.value : "module")];
		for (const goal of goals) {
			const stats = byGoal.get(goal) ?? {
				files: emptyTotals(),
				functions: emptyTotals(),
			};
			byGoal.set(goal, stats);
			const input = { file, text, goal };
			const comparison = values.functions
				? compareExcerpts(input, stats.functions)
				: compareWhole(input, stats.functions);
			const row = goalDifference
				? { ...comparison, before: "$.goal", after: "$.goal", detection }
				: comparison;
			const noFunctions =
				values.functions &&
				"declarations" in row &&
				Array.isArray(row.declarations) &&
				row.declarations.length === 0;
			if (noFunctions) stats.files.noFunctions++;
			else tally(stats.files, row);
			if (goalDifference && (row.status !== "bothAccepted" || noFunctions))
				stats.files.different++;
			if (!values.functions || !("declarations" in row)) group(row);
			if (!values.summary && row.status === "crash")
				console.log(`${file} [${goal}] crash`);
			files.push({ file, goal, ...row });
		}
	}
	const totals = [...byGoal].flatMap(([goal, stats]) => [
		{ goal, unit: "file", ...stats.files },
		{ goal, unit: "function", ...stats.functions },
	]);
	console.table(totals);
	if (!values.summary) {
		const examples = files.flatMap((row) =>
			"before" in row &&
			(row.before !== undefined || ("after" in row && row.after !== undefined))
				? [
						{
							file: row.file,
							goal: row.goal,
							before: row.before,
							after: "after" in row ? row.after : undefined,
						},
					]
				: [],
		);
		if (examples.length > 0) console.table(examples.slice(0, 10));
	}
	return {
		failed: totals.some(failed) || files.some((file) => file.goal === "driver"),
		roots,
		goals: goal,
		inputDigest: evidenceDigest(JSON.stringify(digest)),
		totals,
		files,
	};
}

function emptyRecordTotals() {
	return {
		cases: 0,
		parseNegatives: 0,
		compared: 0,
		equal: 0,
		different: 0,
		candidateOnly: 0,
		controlOnly: 0,
		bothRejected: 0,
		diagnosticsDiffer: 0,
		crash: 0,
	};
}

function emptyFileTotals() {
	return {
		selected: 0,
		applicable: 0,
		parseNegatives: 0,
		compared: 0,
		equal: 0,
		different: 0,
		withFindings: 0,
	};
}

function differenceGroup(path: string) {
	return path
		.replace(
			/\["(?:[^"\\]|\\.)*"\](\.(?:identity|start|end|origin|names|families|lowered|positions|summaries|callSites|revisits|growth|ir|owner|exported|initializers))/g,
			"[*]$1",
		)
		.replace(/\[\d+\]/g, "[*]");
}

function compareTest262Record(input: SourceInput) {
	return compareWhole(input, emptyTotals(), true);
}

function recordSweep(
	selection: ReadonlyArray<string>,
	corpus: Omit<ReturnType<typeof test262Checkout>, "files">,
) {
	const stats = new Map<Goal, ReturnType<typeof emptyRecordTotals>>();
	const directoryStats = new Map<
		string,
		Map<Goal, ReturnType<typeof emptyRecordTotals>>
	>();
	const directoryFiles = new Map<string, ReturnType<typeof emptyFileTotals>>();
	const pathGroups = new Map<string, number>();
	const exclusions = new Map<string, Set<string>>();
	const findings = [];
	const files = emptyFileTotals();
	for (const path of selection) {
		const { frontmatter, source: text } = extractFrontmatterFromSource(
			path,
			readFileSync(join(corpus.path, path), "utf8"),
		);
		const directory = path.split("/").slice(0, -1).slice(0, 3).join("/");
		const directoryFileCounts = directoryFiles.get(directory) ?? emptyFileTotals();
		directoryFiles.set(directory, directoryFileCounts);
		const directories =
			directoryStats.get(directory) ??
			new Map<Goal, ReturnType<typeof emptyRecordTotals>>();
		directoryStats.set(directory, directories);
		let applicable = false;
		let parseNegative = false;
		let compared = false;
		let different = false;
		let hasFindings = false;
		for (const variant of ["strict", "sloppy"] as const) {
			const metadata = { frontmatter };
			if (!test262RunsInVariant(metadata, variant)) continue;
			const goal = frontmatter.flags?.includes("module")
				? "module"
				: test262ScriptStrictness(metadata, variant)
					? "strict"
					: "sloppy";
			if (selectedGoal !== undefined && selectedGoal !== goal) continue;
			applicable = true;
			const counts = stats.get(goal) ?? emptyRecordTotals();
			stats.set(goal, counts);
			const directoryCounts = directories.get(goal) ?? emptyRecordTotals();
			directories.set(goal, directoryCounts);
			counts.cases++;
			directoryCounts.cases++;
			if (test262Expectation(metadata).phase === "parse") {
				counts.parseNegatives++;
				directoryCounts.parseNegatives++;
				parseNegative = true;
				continue;
			}
			const row = compareTest262Record({ file: path, text, goal });
			const first = row.before ?? row.after;
			const diagnosticsDiffer =
				row.agreement !== undefined && !Object.values(row.agreement).every(Boolean);
			for (const totals of [counts, directoryCounts]) {
				if (row.declarations !== undefined) totals.compared++;
				if (row.status === "bothAccepted") {
					if (first === undefined) totals.equal++;
					else totals.different++;
				} else totals[row.status]++;
				totals.diagnosticsDiffer += Number(diagnosticsDiffer);
			}
			for (const name of row.exclusions) {
				const paths = exclusions.get(name) ?? new Set<string>();
				paths.add(path);
				exclusions.set(name, paths);
			}
			if (row.declarations !== undefined) {
				compared = true;
				different ||= first !== undefined || row.status !== "bothAccepted";
			}
			if (
				first === undefined &&
				(row.status === "bothAccepted" ||
					(row.status === "bothRejected" && !diagnosticsDiffer))
			)
				continue;
			hasFindings = true;
			const groupKey =
				first === undefined
					? row.status === "bothRejected"
						? "$.diagnostics"
						: `$.${row.status}`
					: differenceGroup(first);
			pathGroups.set(groupKey, (pathGroups.get(groupKey) ?? 0) + 1);
			group(row);
			findings.push({ path, goal, directory, group: groupKey, ...row });
		}
		for (const counts of [files, directoryFileCounts]) {
			counts.selected++;
			counts.applicable += Number(applicable);
			counts.parseNegatives += Number(parseNegative);
			counts.compared += Number(compared);
			counts.equal += Number(compared && !different);
			counts.different += Number(different);
			counts.withFindings += Number(hasFindings);
		}
	}
	const totals = [...stats].map(([goal, count]) => ({ goal, ...count }));
	console.table(totals);
	console.log(
		`Files: ${files.selected} selected, ${files.applicable} applicable, ${files.compared} compared, ${files.withFindings} with findings`,
	);
	const differenceGroups = [...pathGroups]
		.map(([path, count]) => ({ path, count }))
		.sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
	if (differenceGroups.length) console.table(differenceGroups.slice(0, 15));
	return {
		totals,
		directories: [...directoryStats].map(([directory, goals]) => ({
			directory,
			files: directoryFiles.get(directory),
			goals: [...goals].map(([goal, count]) => ({ goal, ...count })),
		})),
		files,
		exclusions: [...exclusions].map(([name, paths]) => ({
			name,
			count: paths.size,
			paths: [...paths],
		})),
		differenceGroups,
		findings,
		differs: findings.length > 0,
	};
}

function compareTest262() {
	const manifests = readdirSync("tests")
		.filter((name) => /^test-suite-test262-.*\.txt$/.test(name))
		.map((name) => join("tests", name));
	const manifestPaths = new Set(
		manifests.flatMap((name) => [...parseTest262Manifest(readFileSync(name, "utf8"))]),
	);
	const filter = positionals[0] ?? "";
	const prefixes = positionals.length === 0 ? [""] : positionals;
	const matches = (file: string) =>
		test262Records
			? prefixes.some((prefix) => file.startsWith(prefix))
			: file.includes(filter);
	if (!existsSync(join(TEST262_METADATA.path, ".git"))) {
		console.log(`Pinned Test262 sources unavailable at ${TEST262_METADATA.path}`);
		return {
			failed: true,
			corpus: TEST262_METADATA,
			filter,
			coverage: "sources unavailable",
			manifestPaths: [...manifestPaths].filter(matches),
		};
	}
	const { files, ...corpus } = test262Checkout();
	const matching = files.filter(
		(file) => matches(file) && (!values["test262-manifests"] || manifestPaths.has(file)),
	);
	const missingManifestPaths = values["test262-manifests"]
		? [...manifestPaths].filter((file) => matches(file) && !files.includes(file))
		: [];
	if (test262Records) {
		const selection = matching.slice(offset, offset + limit);
		const result = recordSweep(selection, corpus);
		const missingPrefixes = prefixes.filter((prefix) =>
			!matching.some((file) => file.startsWith(prefix)),
		);
		return {
			...result,
			failed: !selection.length || missingManifestPaths.length > 0 ||
				missingPrefixes.length > 0 || result.differs,
			corpus,
			filter,
			prefixes,
			missingPrefixes,
			offset,
			limit: Number.isFinite(limit) ? limit : undefined,
			matching: matching.length,
			missingManifestPaths,
			manifests: values["test262-manifests"] ? manifests : undefined,
		};
	}
	const selection = matching;
	const totals = {
		files: selection.length,
		variants: 0,
		differences: 0,
		crashes: 0,
		candidateAcceptedParseNegative: 0,
		candidateRejectedPositiveAsSyntax: 0,
		candidateInconclusive: 0,
	};
	const findings = [];
	for (const path of selection) {
		const { frontmatter, source: text } = extractFrontmatterFromSource(
			path,
			readFileSync(join(corpus.path, path), "utf8"),
		);
		const metadata = { frontmatter };
		const flags = frontmatter.flags ?? [];
		const expectedRejection = test262Expectation(metadata).phase === "parse";
		for (const variant of ["strict", "sloppy"] as const) {
			if (!test262RunsInVariant(metadata, variant)) continue;
			const raw = flags.includes("raw");
			const goal = flags.includes("module")
				? "module"
				: test262ScriptStrictness(metadata, variant)
					? "strict"
					: "sloppy";
			const input = { file: path, text, goal } satisfies SourceInput;
			const candidate = observe(input, () => parseCandidate(input));
			const control = observe(input, () => controlGrammar(input, text));
			const row = verdict({ candidate, control });
			const crash = row.status === "crash";
			const differs =
				candidate.status !== control.status ||
				(candidate.status === "rejected" &&
					control.status === "rejected" &&
					candidate.kind !== control.kind);
			const missedNegative = expectedRejection && candidate.status === "accepted";
			const falseSyntax =
				!expectedRejection &&
				candidate.status === "rejected" &&
				candidate.kind === "syntax";
			const inconclusive = candidate.status === "rejected" && candidate.kind !== "syntax";
			totals.variants++;
			totals.differences += Number(differs);
			totals.crashes += Number(crash);
			totals.candidateAcceptedParseNegative += Number(missedNegative);
			totals.candidateRejectedPositiveAsSyntax += Number(falseSyntax);
			totals.candidateInconclusive += Number(inconclusive);
			if (differs || crash || missedNegative || falseSyntax || inconclusive) {
				group(row);
				findings.push({
					path,
					goal,
					variant: raw ? "raw" : goal === "module" ? "module" : variant,
					expectedRejection,
					differs,
					missedNegative,
					falseSyntax,
					inconclusive,
					...row,
				});
			}
		}
	}
	console.table([totals]);
	return {
		failed: !selection.length || missingManifestPaths.length > 0 || findings.length > 0,
		corpus,
		filter,
		missingManifestPaths,
		manifests: values["test262-manifests"] ? manifests : undefined,
		totals,
		findings,
	};
}

const started = performance.now();
const result = values.test262 || test262Records ? compareTest262() : compareFiles();
const rejectionGroups = [...groups.values()].sort(
	(a, b) => b.count - a.count || a.example.localeCompare(b.example),
);
if (rejectionGroups.length)
	console.table(rejectionGroups.slice(0, values.summary ? 10 : 20));
const report = `${reportPath("frontend-compare")}.json`;
mkdirSync(dirname(report), { recursive: true });
const elapsedMs = Math.round(performance.now() - started);
writeFileSync(
	report,
	JSON.stringify(
		{
			schema: 1,
			mode: test262Records
				? "test262-records"
				: values.test262
					? "parse-only"
					: values.functions
						? "functions"
						: "whole",
			node: process.version,
			compiler: hashCompilerSources(),
			elapsedMs,
			rejectionGroups,
			...result,
		},
		null,
		2,
	),
);
console.log(`${report} (${elapsedMs} ms)`);
process.exitCode = Number(result.failed);
