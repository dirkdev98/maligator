import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { maligatorCacheDirectory } from "../src/cache-root.ts";
import { TEST262_METADATA } from "../src/test262/constants.ts";
import { extractFrontmatterFromSource } from "../src/test262/frontmatter.ts";
import type { Test262Output } from "../src/test262/types.ts";

type Relevance =
	| "common application behavior"
	| "specialized behavior"
	| "legacy or staging";
const relevanceOrder: Record<Relevance, number> = {
	"common application behavior": 0,
	"specialized behavior": 1,
	"legacy or staging": 2,
};

function directoryRelevance(directory: string): Relevance {
	if (/^(annexB|staging)\//.test(directory)) return "legacy or staging";
	if (
		/^language\/(expressions|statements|module-code|import)$/.test(directory) ||
		/^built-ins\/(Array|Date|JSON|Map|Object|Promise|RegExp|Set|String|TypedArray)$/.test(
			directory,
		) ||
		/^intl402\/(Collator|DateTimeFormat|Locale|NumberFormat)$/.test(directory)
	) {
		return "common application behavior";
	}
	return "specialized behavior";
}

function add(groups: Map<string, Array<string>>, key: string, file: string): void {
	const members = groups.get(key);
	if (members === undefined) groups.set(key, [file]);
	else members.push(file);
}

function rank(groups: Map<string, Array<string>>) {
	return [...groups]
		.map(([name, paths]) => ({ name, count: paths.length, paths }))
		.sort(
			(left, right) =>
				right.count - left.count || left.name.localeCompare(right.name, "en"),
		);
}

function failureMessages(reportPath: string, baseline: Test262Output) {
	const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
		corpus?: { revision?: string };
		variant?: string;
		failures?: Array<{ reason: string; count: number; samples: Array<string> }>;
	};
	if (report.corpus?.revision !== baseline.sha || !Array.isArray(report.failures)) {
		throw new Error(
			`Expected a detailed Test262 variant report for ${baseline.sha}: ${reportPath}`,
		);
	}
	return {
		report: reportPath,
		variant: report.variant,
		groups: report.failures.map(({ reason, count, samples }) => ({
			reason,
			observations: count,
			baselineFailureSamples: [...new Set(samples)].filter(
				(path) => baseline.results[path] === "FAILED",
			),
		})),
	};
}

const { values } = parseArgs({
	options: {
		baseline: { type: "string", default: TEST262_METADATA.outputFile },
		corpus: { type: "string" },
		report: { type: "string", multiple: true },
		output: { type: "string", default: ".cache/test262-failure-clusters/report.json" },
		help: { type: "boolean", short: "h" },
	},
});
if (values.help) {
	console.log(
		"Usage: node scripts/test262-failure-clusters.ts [--baseline FILE] [--corpus DIR] [--report VARIANT_JSON …] [--output FILE]",
	);
	process.exit(0);
}

const baseline = JSON.parse(readFileSync(values.baseline, "utf8")) as Test262Output;
if (!/^[\da-f]{40}$/.test(baseline.sha) || !baseline.results) {
	throw new Error(`Expected a Test262 baseline: ${values.baseline}`);
}
const corpus = resolve(
	values.corpus ?? join(maligatorCacheDirectory(), "test262-corpora", baseline.sha),
);
const failures = Object.keys(baseline.results).filter(
	(file) => baseline.results[file] === "FAILED",
);
const directories = new Map<string, Array<string>>();
const features = new Map<string, Array<string>>();
let frontmatterRead = 0;
for (const file of failures) {
	const parts = file.split("/");
	const family = parts[1] === "annexB" ? parts.slice(1, 4) : parts.slice(1, 3);
	add(directories, family.join("/"), file);
	const sourcePath = resolve(corpus, file);
	if (!relative(corpus, sourcePath).startsWith("test/")) {
		throw new Error(`Invalid Test262 path: ${file}`);
	}
	let source: string;
	try {
		source = readFileSync(sourcePath, "utf8");
	} catch (error) {
		if (!values.corpus && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
		throw error;
	}
	frontmatterRead++;
	const metadata = extractFrontmatterFromSource(file, source).frontmatter;
	for (const feature of new Set(metadata.features)) add(features, feature, file);
}

const directoryGroups = rank(directories).map((group) => ({
	...group,
	relevance: directoryRelevance(group.name),
}));
const messages = (values.report ?? []).map((report) => failureMessages(report, baseline));
const output = resolve(values.output);
mkdirSync(dirname(output), { recursive: true });
writeFileSync(
	output,
	`${JSON.stringify(
		{
			baseline: resolve(values.baseline),
			revision: baseline.sha,
			failures: failures.length,
			frontmatter: { corpus, filesRead: frontmatterRead },
			directoriesByCount: directoryGroups,
			directoriesByRelevance: directoryGroups
				.toSorted((a, b) => relevanceOrder[a.relevance] - relevanceOrder[b.relevance])
				.map(({ name }) => name),
			relevanceBasis: "Heuristic based on the prevalence of the API in application code",
			featuresByCount: rank(features),
			failureMessages: messages,
			failureMessagesBasis:
				"Normalized diagnostic buckets from the supplied variants. Counts include all observations in a variant, and the runner retains only samples. A shared message suggests a cause to investigate.",
		},
		null,
		2,
	)}\n`,
);
console.log(output);
