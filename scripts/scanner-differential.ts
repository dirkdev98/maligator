import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { parseModule, parseScript } from "meriyah";
import { NameTable } from "../src/compiler/frontend/names.ts";
import { Scanner } from "../src/compiler/frontend/scanner.ts";
import {
	isContextualKeyword,
	isIdentifierOrKeyword,
	Token,
} from "../src/compiler/frontend/tokens.ts";
import { TEST262_METADATA } from "../src/test262/constants.ts";
import { extractFrontmatterFromSource } from "../src/test262/frontmatter.ts";
import type { ParserGoal } from "./parser-conformance.ts";

const root = path.resolve(import.meta.dirname, "..");
const usage = `Usage: node scripts/scanner-differential.ts [options] [DIR...]

Compares the new scanner's token boundaries with Meriyah's token stream, and lists the errors
it reports in files Meriyah accepts.

  --test262            include the Test262 corpus
  --corpus PATH        Test262 corpus checkout (default: the pinned revision in the cache)
  --filter TEXT        only paths containing TEXT
  --limit N            print at most N disagreements (default 30)
  DIR...               directories to walk`;

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		test262: { type: "boolean" },
		corpus: { type: "string" },
		filter: { type: "string" },
		limit: { type: "string" },
		help: { type: "boolean" },
	},
});
if (values.help || (!values.test262 && positionals.length === 0)) {
	console.log(usage);
	process.exit(values.help ? 0 : 2);
}
const limit = Number(values.limit ?? 30);

/** Meriyah's internal phase bits: `import defer` and `import source`, as the compiler sets them. */
const IMPORT_PHASE_FEATURES = 2 | 4;

interface OracleToken {
	kind: string;
	start: number;
	end: number;
}

/** Parses as `scripts/parser-conformance-meriyah.ts` does; returns undefined when Meriyah rejects. */
function meriyahTokens(text: string, goal: ParserGoal): Array<OracleToken> | undefined {
	const tokens: Array<OracleToken> = [];
	const options = {
		loc: true,
		ranges: true,
		lexical: true,
		features: IMPORT_PHASE_FEATURES,
		onToken: (kind: string, start: number, end: number) => {
			tokens.push({ kind, start, end });
		},
	};
	try {
		if (goal === "module") parseModule(text, options);
		else if (goal === "commonjs")
			parseScript(text, { ...options, globalReturn: true, webcompat: true });
		else
			parseScript(text, {
				...options,
				webcompat: true,
				impliedStrict: goal === "strict",
			});
	} catch {
		return undefined;
	}
	// Meriyah reports a directive's `;` again after re-reading the prologue, out of order.
	tokens.sort((a, b) => a.start - b.start || a.end - b.end);
	const unique = tokens.filter((token, index) => {
		const previous = tokens[index - 1];
		return (
			previous === undefined ||
			token.start !== previous.start ||
			token.end !== previous.end
		);
	});
	// Meriyah reports a PrivateIdentifier as `#` and then its name; the grammar has one token.
	const merged: Array<OracleToken> = [];
	for (let index = 0; index < unique.length; index++) {
		const token = unique[index]!;
		const next = unique[index + 1];
		if (
			text[token.start] === "#" &&
			token.end === token.start + 1 &&
			next?.start === token.end
		) {
			merged.push({ kind: "PrivateName", start: token.start, end: next.end });
			index++;
		} else merged.push(token);
	}
	return merged;
}

const tokenNames = new Map<number, string>(
	Object.entries(Token).map(([name, value]) => [value as number, name]),
);

/**
 * The token class both parsers agree on. Identifiers and keywords share one class: Meriyah
 * reports contextual words such as `yield` or `let` as either, depending on the grammar.
 */
function scannerClass(kind: Token): string {
	switch (kind) {
		case Token.NumericLiteral:
			return "number";
		case Token.BigIntLiteral:
			return "bigint";
		case Token.StringLiteral:
			return "string";
		case Token.RegExpLiteral:
			return "regexp";
		case Token.NoSubstitutionTemplate:
		case Token.TemplateHead:
		case Token.TemplateMiddle:
		case Token.TemplateTail:
			return "template";
		case Token.PrivateName:
			return "private";
		default:
			return isIdentifierOrKeyword(kind) || isContextualKeyword(kind)
				? "word"
				: "punctuator";
	}
}

/** Meriyah's `onToken` kind names mapped to the shared classes; unknown names skip the check. */
function oracleClass(kind: string): string | undefined {
	switch (kind) {
		case "NumericLiteral":
			return "number";
		case "BigIntLiteral":
			return "bigint";
		case "StringLiteral":
			return "string";
		case "RegularExpression":
			return "regexp";
		case "Template":
		case "TemplateLiteral":
			return "template";
		case "PrivateField":
		case "PrivateIdentifier":
		case "PrivateName":
			return "private";
		case "Identifier":
		case "Keyword":
		case "BooleanLiteral":
		case "NullLiteral":
			return "word";
		case "Punctuator":
			return "punctuator";
		default:
			return undefined;
	}
}

interface Disagreement {
	group: string;
	file: string;
	offset: number;
	scanner: string;
	oracle: string;
	excerpt: string;
}

interface ScanError {
	message: string;
	file: string;
	offset: number;
	excerpt: string;
}

const disagreements: Array<Disagreement> = [];
/** Errors in files Meriyah accepts: each is a scanner bug, or an early error Meriyah misses. */
const scanErrors: Array<ScanError> = [];
const counts = { files: 0, rejected: 0, tokens: 0, disagreeingFiles: 0 };

function describeText(text: string, start: number, end: number): string {
	return JSON.stringify(text.slice(start, Math.min(end, start + 40)));
}

/**
 * Drives the scanner with Meriyah's token at the same offset as the parser's decisions, and
 * stops at the first disagreement in a file: later tokens would only repeat the drift.
 */
function compare(file: string, text: string, goal: ParserGoal): void {
	const oracle = meriyahTokens(text, goal);
	if (oracle === undefined) {
		counts.rejected++;
		return;
	}
	counts.files++;
	const scanner = new Scanner(text, {
		module: goal === "module",
		names: new NameTable(0),
		onError: (message, start, end) =>
			scanErrors.push({
				message,
				file,
				offset: start,
				excerpt: JSON.stringify(text.slice(Math.max(0, start - 30), end + 30)),
			}),
	});
	for (let index = 0; ; index++) {
		let kind = scanner.scan();
		const expected = oracle[index];
		if (expected !== undefined && scanner.tokenStart === expected.start) {
			if (
				(kind === Token.Slash || kind === Token.SlashEquals) &&
				expected.kind === "RegularExpression"
			)
				kind = scanner.rescanSlash();
			else if (kind === Token.CloseBrace && oracleClass(expected.kind) === "template")
				kind = scanner.rescanTemplateContinuation();
			else if (kind === Token.GreaterThan && expected.end > expected.start + 1)
				kind = scanner.rescanGreaterThan();
		}
		if (kind === Token.EndOfFile && expected === undefined) return;
		counts.tokens++;
		const start = scanner.tokenStart;
		const end = scanner.tokenEnd;
		const actualClass = scannerClass(kind);
		const expectedClass = expected === undefined ? undefined : oracleClass(expected.kind);
		const boundaryMismatch =
			expected === undefined ||
			kind === Token.EndOfFile ||
			start !== expected.start ||
			end !== expected.end;
		// Meriyah's `onToken` labels every token kind it has no name for "Punctuator": BigInt
		// literals, private names and keywords written with escapes.
		const classMismatch =
			expectedClass !== undefined &&
			expectedClass !== actualClass &&
			expectedClass !== "punctuator";
		if (!boundaryMismatch && !classMismatch) continue;
		counts.disagreeingFiles++;
		disagreements.push({
			group: `${tokenNames.get(kind) ?? kind} vs ${expected?.kind ?? "end of input"}`,
			file,
			offset: Math.min(start, expected?.start ?? start),
			scanner: `${tokenNames.get(kind) ?? kind} [${start}, ${end}) ${describeText(text, start, end)}`,
			oracle:
				expected === undefined
					? "end of input"
					: `${expected.kind} [${expected.start}, ${expected.end}) ${describeText(text, expected.start, expected.end)}`,
			excerpt: JSON.stringify(text.slice(Math.max(0, start - 30), start + 30)),
		});
		return;
	}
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

const included = (file: string) =>
	values.filter === undefined || file.includes(values.filter);

if (values.test262) {
	const corpus = path.resolve(values.corpus ?? TEST262_METADATA.path);
	const testRoot = path.join(corpus, "test");
	if (!existsSync(testRoot))
		throw new Error(
			`No Test262 corpus at ${corpus}; prepare it with the test262 runner first`,
		);
	for (const file of walk(testRoot, [])
		.filter((file) => !file.includes("_FIXTURE") && included(file))
		.sort()) {
		const relative = path.relative(corpus, file);
		const source = readFileSync(file, "utf8");
		const { frontmatter } = extractFrontmatterFromSource(relative, source);
		const flags = frontmatter.flags ?? [];
		const goal: ParserGoal = flags.includes("module")
			? "module"
			: flags.includes("onlyStrict")
				? "strict"
				: "sloppy";
		compare(relative, source, goal);
	}
}

for (const directory of positionals) {
	for (const file of walk(path.resolve(directory), []).filter(included).sort()) {
		const source = readFileSync(file, "utf8");
		const relative = path.relative(root, file);
		if (file.endsWith(".mjs")) compare(relative, source, "module");
		else if (file.endsWith(".cjs") || meriyahTokens(source, "commonjs") !== undefined)
			compare(relative, source, "commonjs");
		else compare(relative, source, "module");
	}
}

console.log(
	`files compared: ${counts.files}, rejected by Meriyah: ${counts.rejected}, tokens compared: ${counts.tokens}, scanner errors: ${scanErrors.length}, files with a disagreement: ${counts.disagreeingFiles}`,
);
const groups = new Map<string, Array<Disagreement>>();
for (const entry of disagreements) {
	const group = groups.get(entry.group) ?? [];
	group.push(entry);
	groups.set(entry.group, group);
}
console.log("\nby scanner token vs Meriyah kind:");
for (const [group, entries] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
	const [first] = entries;
	if (first !== undefined)
		console.log(`  ${entries.length}\t${group}\te.g. ${first.file}:${first.offset}`);
}
for (const entry of disagreements.slice(0, limit)) {
	console.log(`\n${entry.file}:${entry.offset}`);
	console.log(`  scanner: ${entry.scanner}`);
	console.log(`  meriyah: ${entry.oracle}`);
	console.log(`  context: ${entry.excerpt}`);
}
if (scanErrors.length > 0) console.log("\nscanner errors in files Meriyah accepts:");
for (const { message, file, offset, excerpt } of scanErrors)
	console.log(`  ${message}\t${file}:${offset}\t${excerpt}`);
process.exit(disagreements.length === 0 && scanErrors.length === 0 ? 0 : 1);
