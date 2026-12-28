import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { fileGoal, parseModuleGoal } from "../src/compiler/frontend/module-goal.ts";
import { NameTable } from "../src/compiler/frontend/names.ts";
import { TEST262_METADATA } from "../src/test262/constants.ts";
import { extractFrontmatterFromSource } from "../src/test262/frontmatter.ts";
import type { Test262Variant } from "../src/test262/policy.ts";
import { test262RunsInVariant } from "../src/test262/policy.ts";

/** The goal a source text is parsed with, as the compiler chooses it. */
export type ParserGoal = "module" | "sloppy" | "strict" | "commonjs";

/**
 * A parser adapter module exports `parse`. It returns when the parser accepts the text and
 * throws an error carrying a UTF-16 `offset` and a `message` when the parser rejects it. With
 * `unsupported: true` on that error, the parser stopped at syntax it doesn't implement, which
 * is no verdict: such a text is counted, and never a finding. Anything else it throws is a
 * crash: a finding in every mode, so that a parser failing on a text never passes for one that
 * rejects it.
 */
export type ParserAdapter = (text: string, goal: ParserGoal) => void;

type Outcome =
	| { kind: "accepted" }
	| { kind: "rejected" | "unsupported"; offset: number; message: string }
	| { kind: "crashed"; message: string };

interface Finding {
	key: string;
	kind: string;
	detail: string;
	expected?: string;
	features?: Array<string>;
}

const root = path.resolve(import.meta.dirname, "..");
const usage = `Usage: node scripts/parser-conformance.ts <test262|differential> [options]

  --control PATH       reference adapter module, required in differential mode
  --candidate PATH     adapter under test (default scripts/parser-conformance-frontend.ts)
  --expectations PATH  JSON {"<key>": "<reason>"} of known findings that do not fail the run
  --filter TEXT        test262: only paths containing TEXT
  --corpus PATH        test262: corpus checkout (default: the pinned revision in the cache)
  --output DIR         report directory (default .cache/parser-conformance/<mode>-<time>)
  --limit N            print at most N findings (default 20)
  --plan=json          print what would run and exit
  DIR...               differential: directories to walk`;

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		control: { type: "string" },
		candidate: { type: "string" },
		expectations: { type: "string" },
		filter: { type: "string" },
		corpus: { type: "string" },
		output: { type: "string" },
		limit: { type: "string" },
		plan: { type: "string" },
		help: { type: "boolean" },
	},
});
const [mode, ...directories] = positionals;
if (values.help || (mode !== "test262" && mode !== "differential")) {
	console.log(usage);
	process.exit(values.help ? 0 : 2);
}
if (values.plan !== undefined && values.plan !== "json")
	throw new Error("Use --plan=json");

const controlPath =
	values.control === undefined ? undefined : path.resolve(values.control);
if (mode === "differential" && controlPath === undefined)
	throw new Error("Differential mode requires --control PATH");
const candidatePath = path.resolve(
	values.candidate ?? path.join(root, "scripts/parser-conformance-frontend.ts"),
);
const limit = Number(values.limit ?? 20);
const output = path.resolve(
	values.output ?? path.join(root, ".cache/parser-conformance", `${mode}-${Date.now()}`),
);

function run(adapter: ParserAdapter, text: string, goal: ParserGoal): Outcome {
	try {
		adapter(text, goal);
		return { kind: "accepted" };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (
			error === null ||
			typeof error !== "object" ||
			!("offset" in error) ||
			typeof error.offset !== "number"
		)
			return { kind: "crashed", message };
		const unsupported = "unsupported" in error && error.unsupported === true;
		return {
			kind: unsupported ? "unsupported" : "rejected",
			offset: error.offset,
			message,
		};
	}
}

async function loadAdapter(file: string): Promise<ParserAdapter> {
	const module = (await import(pathToFileURL(file).href)) as { parse?: unknown };
	if (typeof module.parse !== "function")
		throw new Error(`${file} does not export parse()`);
	return module.parse as ParserAdapter;
}

function walk(directory: string, files: Array<string>): Array<string> {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const full = path.join(directory, entry.name);
		if (entry.isDirectory()) {
			if (entry.name !== "node_modules" && entry.name !== ".git") walk(full, files);
		} else if (/\.(?:m|c)?js$/.test(entry.name)) files.push(full);
	}
	return files;
}

/** The package type that Node's resolution reads for a `.js` file: the nearest package.json. */
function packageType(file: string): string | undefined {
	for (let directory = path.dirname(file); ; directory = path.dirname(directory)) {
		const manifest = path.join(directory, "package.json");
		if (existsSync(manifest)) {
			try {
				return (JSON.parse(readFileSync(manifest, "utf8")) as { type?: string }).type;
			} catch {
				return undefined;
			}
		}
		if (path.dirname(directory) === directory) return undefined;
	}
}

/** The goal the compiler gives a file: extension first, then the package type, then its syntax. */
function goalFor(file: string, text: string): ParserGoal {
	const goal = fileGoal(file, packageType(file));
	return goal === "detect"
		? parseModuleGoal(file, text, goal, new NameTable(0)).format
		: goal;
}

function describe(outcome: Outcome): string {
	switch (outcome.kind) {
		case "accepted":
			return "accepted";
		case "crashed":
			return `crashed: ${outcome.message}`;
		default:
			return `${outcome.kind} at ${outcome.offset}: ${outcome.message}`;
	}
}

const expectations: Record<string, string> =
	values.expectations === undefined
		? {}
		: (JSON.parse(readFileSync(values.expectations, "utf8")) as Record<string, string>);
const findings: Array<Finding> = [];
/** Per goal: how often the candidate had each outcome. */
const outcomes: Partial<Record<ParserGoal, Record<Outcome["kind"], number>>> = {};

function count(goal: ParserGoal, { kind }: Outcome): void {
	outcomes[goal] ??= { accepted: 0, rejected: 0, unsupported: 0, crashed: 0 };
	outcomes[goal][kind]++;
}

if (mode === "test262") {
	const corpus = path.resolve(values.corpus ?? TEST262_METADATA.path);
	const testRoot = path.join(corpus, "test");
	if (values.plan === "json") {
		console.log(
			JSON.stringify(
				{
					mode,
					corpus,
					filter: values.filter ?? null,
					candidate: candidatePath,
					output,
					exists: existsSync(testRoot),
				},
				null,
				2,
			),
		);
		process.exit(0);
	}
	if (!existsSync(testRoot))
		throw new Error(
			`No Test262 corpus at ${corpus}; prepare it with the test262 runner first`,
		);
	const candidate = await loadAdapter(candidatePath);
	const files = walk(testRoot, [])
		.filter(
			(file) =>
				!file.includes("_FIXTURE") &&
				(values.filter === undefined || file.includes(values.filter)),
		)
		.sort();
	for (const file of files) {
		const relative = path.relative(corpus, file);
		const source = readFileSync(file, "utf8");
		const { frontmatter } = extractFrontmatterFromSource(relative, source);
		const flags = frontmatter.flags ?? [];
		const negative = frontmatter.negative?.phase === "parse";
		const variants: Array<Test262Variant> = (["sloppy", "strict"] as const).filter(
			(variant) => test262RunsInVariant({ frontmatter }, variant),
		);
		for (const variant of variants) {
			const goal: ParserGoal = flags.includes("module")
				? "module"
				: variant === "strict" && !flags.includes("raw")
					? "strict"
					: "sloppy";
			const outcome = run(candidate, source, goal);
			count(goal, outcome);
			if (
				outcome.kind === "unsupported" ||
				outcome.kind === (negative ? "rejected" : "accepted")
			)
				continue;
			findings.push({
				key: `${relative}:${variant}`,
				kind:
					outcome.kind === "crashed"
						? "crash"
						: negative
							? "unexpected-acceptance"
							: "unexpected-rejection",
				detail: describe(outcome),
				features: frontmatter.features ?? [],
			});
		}
	}
} else {
	if (directories.length === 0)
		throw new Error("differential mode needs at least one directory");
	const roots = directories.map((directory) => path.resolve(directory));
	if (values.plan === "json") {
		console.log(
			JSON.stringify(
				{
					mode,
					directories: roots,
					control: controlPath,
					candidate: candidatePath,
					output,
				},
				null,
				2,
			),
		);
		process.exit(0);
	}
	const control = await loadAdapter(controlPath!);
	const candidate = await loadAdapter(candidatePath);
	for (const directory of roots) {
		if (!statSync(directory).isDirectory())
			throw new Error(`${directory} is not a directory`);
		for (const file of walk(directory, []).sort()) {
			const text = readFileSync(file, "utf8");
			const goal = goalFor(file, text);
			const expected = run(control, text, goal);
			const actual = run(candidate, text, goal);
			count(goal, actual);
			const kind = differenceBetween(expected, actual);
			if (kind !== undefined)
				findings.push({
					key: `${path.relative(root, file)}:${goal}`,
					kind,
					detail: describe(actual),
					expected: describe(expected),
				});
		}
	}
}

/** What is wrong with the candidate's outcome next to the control's, if anything. */
function differenceBetween(expected: Outcome, actual: Outcome): string | undefined {
	if (actual.kind === "crashed") return "crash";
	if (expected.kind === "crashed") return "control-crash";
	if (actual.kind === "unsupported" || expected.kind === "unsupported") return undefined;
	if (actual.kind !== expected.kind)
		return actual.kind === "accepted" ? "candidate-accepts" : "candidate-rejects";
	return actual.kind === "rejected" &&
		expected.kind === "rejected" &&
		actual.offset !== expected.offset
		? "offset"
		: undefined;
}

const unexpected = findings.filter((finding) => expectations[finding.key] === undefined);
const totals = { accepted: 0, rejected: 0, unsupported: 0, crashed: 0 };
for (const byKind of Object.values(outcomes))
	for (const kind of Object.keys(totals) as Array<keyof typeof totals>)
		totals[kind] += byKind[kind];
const checked = Object.values(totals).reduce((sum, total) => sum + total, 0);
const counts: Record<string, number> = {};
for (const finding of findings) counts[finding.kind] = (counts[finding.kind] ?? 0) + 1;
mkdirSync(output, { recursive: true });
const report = path.join(output, "report.json");
writeFileSync(
	report,
	`${JSON.stringify({ mode, control: controlPath, candidate: candidatePath, checked, totals, outcomes, counts, unexpected: unexpected.length, findings }, null, "\t")}\n`,
);
console.log(
	`${mode}: ${checked} parses, ${findings.length} findings, ${unexpected.length} unexpected`,
);
for (const [scope, byKind] of [["all", totals], ...Object.entries(outcomes)] as const)
	console.log(
		`  ${scope}: ${Object.entries(byKind)
			.map(([kind, total]) => `${total} ${kind}`)
			.join(", ")}`,
	);
for (const [kind, total] of Object.entries(counts)) console.log(`  ${kind}: ${total}`);
for (const finding of unexpected.slice(0, limit))
	console.log(
		`  ${finding.kind} ${finding.key}: ${finding.detail}${finding.expected ? ` (control: ${finding.expected})` : ""}`,
	);
console.log(`Report: ${report}`);
process.exitCode = unexpected.length === 0 ? 0 : 1;
