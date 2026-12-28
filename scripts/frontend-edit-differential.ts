// Compares what a module gives after an edit in the session that compiled the version before
// it, on a worker that only has what was stored of that version, and on one that has nothing.
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import type { FamilySummary, ModuleOutline } from "../src/compiler/analyzed-module.ts";
import { familyInputs } from "../src/compiler/facts.ts";
import type { FamilyInputs } from "../src/compiler/facts.ts";
import { ALIAS_REQUEST_PREFIX } from "../src/compiler/request-names.ts";
import type { RequestAliases } from "../src/compiler/request-names.ts";
import { JobHandler } from "../src/driver/job.ts";
import { keepsCalls } from "../src/driver/protocol.ts";
import type {
	CompileRequest,
	JobReply,
	OutputRequest,
	ResidentRequest,
} from "../src/driver/protocol.ts";
import { sha256, Store } from "../src/store/store.ts";
import { Choices, PROGRAM_GOALS, writeProgram } from "./fuzz/syntax.ts";
import type { ProgramGoal } from "./fuzz/syntax.ts";
import { isMainModule } from "./main-module.ts";

export interface Revision {
	readonly text: string;
	readonly aliases?: RequestAliases;
	readonly reachedEarly?: true;
}

export interface EditedModule {
	readonly file: string;
	readonly goal: ProgramGoal | "detect";
	readonly output: OutputRequest;
	readonly revisions: ReadonlyArray<Revision>;
	/** The steps after which the worker that was restarted takes the place of the first one. */
	readonly restarts?: ReadonlySet<number>;
}

export interface EditDifference {
	/** The index of the revision that gave it. */
	readonly step: number;
	/** What is the same for all differences that look alike. */
	readonly group: string;
	readonly path: string;
	readonly reused: string;
	readonly clean: string;
}

interface Compiled {
	/** All that a build learns, so what has to be equal. */
	readonly told: Readonly<Record<string, unknown>>;
	readonly outline?: ModuleOutline;
	readonly parses: number;
	/** The bodies that came from the version before, and the declarations that were lowered. */
	readonly work: {
		readonly taken: number;
		readonly parsed: number;
		readonly lowered: number;
	};
}

/** Counts how much of the work a run could do without, so that a run which tests nothing shows. */
export interface EditTotals {
	edits: number;
	accepted: number;
	taken: number;
	parsed: number;
	lowered: number;
	loweredCleanly: number;
}

const NO_FACTS: FamilyInputs = { calls: [], constants: [] };
let jobs = 0;

/** What a reply says, without where and in which job it was made. */
function toldBy(reply: JobReply): unknown {
	if (reply.ok) return reply.emitted;
	const { diagnostics, verification, contradiction, error } = reply;
	return { diagnostics, verification, contradiction, error: error?.split("\n", 1)[0] };
}

function compile(
	worker: JobHandler,
	{ file, goal, output }: EditedModule,
	{ text, aliases, reachedEarly }: Revision,
	resident?: ResidentRequest,
	previous: ReadonlyArray<FamilySummary> = [],
): Compiled {
	const source = new TextEncoder().encode(text);
	const isScript = goal === "sloppy" || goal === "strict";
	const request: CompileRequest = {
		type: "compile",
		job: ++jobs,
		moduleId: file,
		role: "entry",
		candidateGoal: isScript ? "detect" : goal,
		...(isScript ? { script: goal } : {}),
		digest: sha256(source),
		source,
		frontendSource: file,
		aliases,
		reachedEarly,
		previous,
		want: [],
		facts: {},
		output,
		resident,
		reportShape: true,
	};
	const shapes: Array<unknown> = [];
	const onShape = (shape: unknown) => shapes.push(shape);
	const parsing = worker.handle(request, onShape);
	const names = parsing.ok ? parsing.commonJSDiscovery?.exports : undefined;
	// A build looks up what the module re-exports, and then has the same worker go on.
	const reply =
		names === undefined
			? parsing
			: worker.handle({ ...request, job: ++jobs, commonJS: names }, onShape);
	const { grammar = [], bodies } = parsing.frontend ?? {};
	const outline = reply.ok ? reply.outline : undefined;
	const emit = (facts: Readonly<Record<string, FamilyInputs>>) =>
		toldBy(
			worker.handle({
				type: "emit",
				job: ++jobs,
				moduleId: file,
				digest: request.digest,
				facts,
				output,
			}),
		);
	const emitted: Array<unknown> = [];
	if (outline !== undefined) {
		const decided: Record<string, FamilyInputs> = {};
		for (const family of outline.families) {
			const inputs = familyInputs(outline, family, keepsCalls(output))?.inputs;
			if (inputs !== undefined) decided[family.name] = inputs;
			// Only a whole program has the others. Without them a family is still lowered and held
			// against its record, and then all versions fail in the same way.
			else emitted.push(emit({ [family.name]: NO_FACTS }));
		}
		emitted.push(emit(decided));
	}
	worker.release([{ moduleId: file, digest: request.digest }]);
	return {
		told: {
			outline,
			...(outline === undefined ? { reply: toldBy(reply) } : { shapes, emitted }),
		},
		outline,
		parses: grammar.length,
		work: {
			taken: bodies?.reusedBodies ?? 0,
			parsed: bodies?.parsedBodies ?? 0,
			lowered: reply.ok ? reply.stats.bodyLoads : 0,
		},
	};
}

/** The first place where two values differ, as the path to it and what is there. */
function firstPath(
	left: unknown,
	right: unknown,
	path = "$",
): { path: string; left: unknown; right: unknown } | undefined {
	if (isDeepStrictEqual(left, right)) return undefined;
	if (
		typeof left === "object" &&
		typeof right === "object" &&
		left !== null &&
		right !== null
	)
		for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
			const step = /^\d+$/.test(key) ? `[${key}]` : `.${key}`;
			const found = firstPath(
				(left as Record<string, unknown>)[key],
				(right as Record<string, unknown>)[key],
				path + step,
			);
			if (found !== undefined) return found;
		}
	return { path, left, right };
}

const shown = (value: unknown) => (JSON.stringify(value) ?? "nothing").slice(0, 300);

/** Compiles the revisions one after another, and gives the first difference with a clean job. */
export function differenceAfterEdits(
	module: EditedModule,
	root: string,
	totals?: EditTotals,
): EditDifference | undefined {
	const participant = () => new JobHandler(root, 0);
	const chain = ++jobs;
	let session = participant();
	let before: { readonly stored: string; readonly previous: Compiled } | undefined;
	for (const [step, revision] of module.revisions.entries()) {
		const clean = compile(participant(), module, revision);
		const store = sha256(`${module.file} ${process.pid} ${chain} ${step}`);
		const resident = { keep: true, store, stored: before?.stored } as const;
		const restarted = before === undefined ? undefined : participant();
		const compiled: Array<readonly [string, Compiled]> = [];
		for (const [name, worker] of [
			["session", session],
			["restart", restarted],
		] as const)
			if (worker !== undefined)
				compiled.push([
					name,
					compile(worker, module, revision, resident, before?.previous.outline!.families),
				]);
		for (const [name, { told, parses }] of compiled) {
			const found =
				firstPath(told, clean.told) ??
				// To start over gives the right answer too, but an edit that parses never has to.
				(clean.outline === undefined
					? undefined
					: firstPath(parses, clean.parses, "$.parses"));
			if (found !== undefined)
				return {
					step,
					group: `${name} ${found.path.replace(/\[\d+\]/g, "[]")}`,
					path: found.path,
					reused: shown(found.left),
					clean: shown(found.right),
				};
		}
		const [, { work }] = compiled.at(-1)!;
		if (totals !== undefined && before !== undefined) {
			totals.edits++;
			if (clean.outline !== undefined) {
				totals.accepted++;
				totals.taken += work.taken;
				totals.parsed += work.parsed;
				totals.lowered += work.lowered;
				totals.loweredCleanly += clean.work.lowered;
			}
		}
		if (restarted !== undefined && module.restarts?.has(step)) session = restarted;
		if (clean.outline === undefined) continue;
		while (session.saveNext());
		before = { stored: store, previous: clean };
	}
	return undefined;
}

interface Token {
	readonly text: string;
	readonly start: number;
	readonly end: number;
	readonly kind: "space" | "string" | "number" | "name" | "other";
}

const TOKEN =
	/(?<space>\s+|\/\/.*|\/\*[^]*?\*\/)|(?<string>"(?:[^"\\\n]|\\[^])*"|'(?:[^'\\\n]|\\[^])*')|(?<number>\.?\d[\w.]*)|(?<name>(?:[\p{ID_Start}$_#]|\\u\w{4})(?:[\p{ID_Continue}$]|\\u\w{4})*)|[^]/gu;

/** The words of a text, near enough to edit it: a part that is read wrong is an edit as well. */
function tokensOf(text: string): Array<Token> {
	return Array.from(text.matchAll(TOKEN), ({ 0: found, index, groups }) => ({
		text: found,
		start: index,
		end: index + found.length,
		kind:
			(["space", "string", "number", "name"] as const).find(
				(kind) => groups?.[kind] !== undefined,
			) ?? "other",
	}));
}

const WORDS = new Set(
	"async await break case catch class const continue debugger default delete do else enum export extends false finally for from function if import in instanceof let new null of return static super switch this throw true try typeof var void while with yield".split(
		" ",
	),
);
const NAMES = [
	"a",
	"b",
	"f",
	"eval",
	"arguments",
	"require",
	"module",
	"Object",
	"Number",
];
const REQUESTS = [
	"node:module",
	"node:process",
	"node:fs",
	"./x.js",
	"/x.js",
	"maligator:ffi",
];

interface Draft {
	readonly revision: Revision;
	readonly tokens: ReadonlyArray<Token>;
	/** Where the parts of the program start, by what stands at the start of a line. */
	readonly parts: ReadonlyArray<number>;
	readonly isTyped: boolean;
	readonly choices: Choices;
}

type Edit = (draft: Draft) => string | Revision | undefined;

const METHOD =
	/(?<=[{};,]\s*)(?<kind>(?:(?:static|get|set|async) |\*)*)(?<name>#?[\w$]+)(?<parameters>\([^(){}]*\)(?:: \w+)?) \{/g;

const LONGER_WITHOUT_TYPES = /"north" as const;|\[-2 as number \*\* 2\]|\n文 => 1/;

const replaced = (
	text: string,
	{ start, end }: Pick<Token, "start" | "end">,
	by: string,
) => text.slice(0, start) + by + text.slice(end);

function oneOf<T>(choices: Choices, options: ReadonlyArray<T>): T | undefined {
	return options.length === 0 ? undefined : choices.of(options);
}

const namesIn = ({ tokens }: Draft) =>
	tokens.filter(({ kind, text }) => kind === "name" && !WORDS.has(text));

/** A name of the program, most often one that its first level declares. */
function nameIn(draft: Draft): string {
	const { revision, choices } = draft;
	const declared = Array.from(
		revision.text.matchAll(
			/^(?:export )?(?:default )?(?:async )?(?:let|const|var|function\*?|class|enum) ([\w$]+)/gm,
		),
		([, name]) => name!,
	);
	if (choices.chance(0.15)) return choices.of(NAMES);
	return (
		(choices.chance(0.7) ? oneOf(choices, declared) : undefined) ??
		oneOf(choices, namesIn(draft))?.text ??
		choices.of(NAMES)
	);
}

function valueIn(draft: Draft): string {
	const { choices } = draft;
	return choices.of([
		"1",
		'"north"',
		"{ p: 1 }",
		"(x) => x",
		"function () {}",
		"require",
		'createRequire("/x.js")',
		"import.meta.url",
		nameIn(draft),
		nameIn(draft),
	]);
}

/** The text with a statement at the start of a part, or of a block somewhere in it. */
function withStatement(draft: Draft, statement: string): string {
	const { revision, tokens, parts, choices } = draft;
	const blocks = tokens
		.filter(({ text }) => text !== " ")
		.filter(
			({ text }, index, all) => text === "{" && /^[)>]$/.test(all[index - 1]?.text ?? ""),
		);
	const at = choices.chance(0.4) ? oneOf(choices, blocks)?.end : undefined;
	const start = at ?? choices.of([...parts, revision.text.length]);
	return replaced(
		revision.text,
		{ start, end: start },
		at === undefined
			? `${start > 0 && start === revision.text.length ? "\n" : ""}${statement}\n`
			: ` ${statement}`,
	);
}

const EDITS: Readonly<Record<string, readonly [weight: number, Edit]>> = {
	swap: [
		4,
		({ revision: { text }, parts, choices }) => {
			const [first, second] = [
				choices.below(parts.length),
				choices.below(parts.length),
			].sort((a, b) => a - b) as [number, number];
			if (first === second) return undefined;
			const part = (index: number) => text.slice(parts[index], parts[index + 1]);
			return (
				text.slice(0, parts[first]) +
				part(second).replace(/\n?$/, "\n") +
				text.slice(parts[first + 1], parts[second]) +
				part(first) +
				text.slice(parts[second + 1] ?? text.length)
			);
		},
	],
	literal: [
		5,
		({ revision: { text }, tokens, choices }) => {
			const token = oneOf(
				choices,
				tokens.filter(({ kind }) => kind === "string" || kind === "number"),
			);
			if (token === undefined) return undefined;
			const isSameWidth = choices.chance(0.5);
			const by =
				token.kind === "number"
					? isSameWidth
						? String(choices.below(9) + 1).padEnd(token.text.length, "0")
						: choices.of(["7", "42", "1.25", "4294967296", "3n"])
					: isSameWidth
						? `"${"n".repeat(token.text.length - 2)}"`
						: JSON.stringify(choices.of([...REQUESTS, "", "s", "use strict"]));
			return replaced(text, token, by);
		},
	],
	template: [
		2,
		({ revision: { text }, choices }) => {
			const sites = Array.from(text.matchAll(/`(?=[^`$\\]*[`$])[^`$\\]*/g), (match) => ({
				start: match.index + 1,
				end: match.index + match[0].length,
			}));
			const site = oneOf(choices, sites);
			return site && replaced(text, site, choices.of(["", "t", "south", "é"]));
		},
	],
	type: [
		4,
		({ revision: { text }, tokens, isTyped, choices }) => {
			if (!isTyped) return undefined;
			const words = tokens.filter(({ kind }) => kind !== "space");
			const types = words.filter(
				({ kind }, index) =>
					kind === "name" && /^(?::|as|<)$/.test(words[index - 1]?.text ?? ""),
			);
			const token = oneOf(choices, types);
			if (token === undefined) return undefined;
			const width = token.text.length;
			const same = [
				...words.map(({ text }) => text),
				"number",
				"string",
				"symbol",
				"any",
			].filter(
				(name) => name.length === width && /^\w/.test(name) && name !== token.text,
			);
			return replaced(
				text,
				token,
				(choices.chance(0.7) ? oneOf(choices, same) : undefined) ??
					choices.of(["bigint", "Array<string>", "typeof a"]),
			);
		},
	],
	// What is left of a type can be longer than the type, which moves the text behind it. The first
	// edit of a module puts such types in, and the next one changes what a function behind them ends
	// with, as that is where a slice of the text would be cut short.
	longer: [
		5,
		(draft) => {
			const { revision, isTyped, choices } = draft;
			if (!isTyped) return undefined;
			const { text } = revision;
			const before = text.search(LONGER_WITHOUT_TYPES);
			if (before < 0)
				return withStatement(
					draft,
					`${choices.of(['"north" as const;', "void [-2 as number ** 2];", "void ((): \n文 => 1);"])}\n`.repeat(
						1 + choices.below(12),
					),
				);
			const last = oneOf(
				choices,
				Array.from(
					text.slice(before).matchAll(/(?<=\breturn )(?:[\w$]+|"[^"\n]*")(?=;?\s*\})/g),
				),
			);
			if (last === undefined) return undefined;
			const start = before + last.index;
			return replaced(
				text,
				{ start, end: start + last[0].length },
				String(choices.below(9) + 1).padEnd(last[0].length, "0"),
			);
		},
	],
	// A call with an escape in its name is one of the function around it unless that spells the
	// name in another place, where a type doesn't count.
	spelling: [
		3,
		({ revision: { text }, choices }) => {
			const name = oneOf(
				choices,
				Array.from(
					text.matchAll(/\\u(\w{4})(\w*)\(/g),
					([, code, rest]) => String.fromCharCode(parseInt(code!, 16)) + rest,
				),
			);
			const type = oneOf(
				choices,
				Array.from(text.matchAll(/(?<=\blet \w+: )\w+/g)).filter(
					([written]) => written.length === name?.length,
				),
			);
			if (name === undefined || type === undefined) return undefined;
			const { 0: written, index } = type;
			return replaced(
				text,
				{ start: index, end: index + written.length },
				written === name ? "q".repeat(name.length) : name,
			);
		},
	],
	// What stands in front of a method decides what its parameters can be, which its body may not
	// show. So one edit writes types that not every kind of method has, and another the kind.
	method: [
		6,
		({ revision: { text }, isTyped, choices }) => {
			const method = oneOf(
				choices,
				Array.from(text.matchAll(METHOD)).filter(
					({ groups }) => !WORDS.has(groups!["name"]!),
				),
			);
			if (method === undefined) return undefined;
			const { kind, name, parameters } = method.groups as Record<string, string>;
			const start = method.index;
			const withKind = !isTyped || choices.chance(0.6);
			return replaced(
				text,
				{ start, end: start + method[0].length },
				withKind
					? `${choices.of(["", "get ", "set ", "async ", "*", "static "])}${name}${parameters} {`
					: `${kind}${name}${choices.of(["(a: number)", "(a?: string)", "(this: any, a)", "()", "(a = 1)"])}${choices.of(["", ": void", ": any"])} {`,
			);
		},
	],
	// Moves all of the file, and the first function away from offset 0.
	above: [
		2,
		({ revision: { text }, choices }) =>
			`${choices.of(["var q = 1;", '"ship";', "// ship", "/* é */"])}\n${text}`,
	],
	assign: [
		5,
		(draft) => {
			const name = nameIn(draft);
			const value = valueIn(draft);
			return withStatement(
				draft,
				draft.choices.of([
					`${name} = ${value};`,
					`${name} = ${value};`,
					`${name}++;`,
					`[${name}] = [${value}];`,
					`({ p: ${name} } = b);`,
					`for (${name} of []);`,
					`(() => { ${name} = ${value}; });`,
					`${name}(${value});`,
					`export { ${name} as q${draft.choices.below(9)} };`,
				]),
			);
		},
	],
	declare: [
		6,
		(draft) => {
			const name = nameIn(draft);
			const request = JSON.stringify(draft.choices.of(REQUESTS));
			return withStatement(
				draft,
				draft.choices.of([
					`var ${name};`,
					`let ${name};`,
					`let ${name} = ${valueIn(draft)};`,
					`const ${name} = ${valueIn(draft)};`,
					`export const ${name} = 3;`,
					`function ${name}() { return ${valueIn(draft)}; }`,
					`class ${name} {}`,
					`import { ${name} } from ${request};`,
					`import { createRequire as ${name} } from "node:module";`,
					`import * as ${name} from ${request};`,
					`const ${name} = require(${request});`,
					...(draft.isTyped
						? [
								`enum ${name} { p = 4, q }`,
								`type ${name} = string;`,
								`interface ${name} {}`,
							]
						: []),
				]),
			);
		},
	],
	evaluate: [
		2,
		(draft) =>
			withStatement(
				draft,
				draft.choices.of([
					'eval("a");',
					'(0, eval)("a");',
					"arguments;",
					"import.meta.url;",
					'import("./x.js");',
					"with (a) b;",
					"await 1;",
				]),
			),
	],
	directive: [
		2,
		(draft) => {
			const { revision, choices } = draft;
			const directive = /(["'])use strict\1;?/.exec(revision.text);
			if (directive !== null && choices.chance(0.7))
				return replaced(
					revision.text,
					{ start: directive.index, end: directive.index + directive[0].length },
					"",
				);
			return choices.chance(0.4)
				? `"use strict";\n${revision.text}`
				: withStatement(draft, '"use strict";');
		},
	],
	rename: [
		5,
		(draft) => {
			const { revision, choices } = draft;
			const used = namesIn(draft);
			const token = oneOf(choices, used);
			if (token === undefined) return undefined;
			const by = nameIn(draft);
			if (choices.chance(0.5)) return replaced(revision.text, token, by);
			return used
				.filter(({ text }) => text === token.text)
				.reduceRight((text, each) => replaced(text, each, by), revision.text);
		},
	],
	escape: [
		1,
		(draft) => {
			const token = oneOf(draft.choices, namesIn(draft));
			if (token === undefined || /^[#\\]/.test(token.text)) return undefined;
			const [first] = token.text;
			const escaped = `\\u${first!.charCodeAt(0).toString(16).padStart(4, "0")}`;
			return replaced(
				draft.revision.text,
				token,
				escaped + token.text.slice(first!.length),
			);
		},
	],
	keyword: [
		3,
		({ revision: { text }, tokens, choices }) => {
			const by: Readonly<Record<string, ReadonlyArray<string>>> = {
				const: ["let", "var"],
				let: ["const", "var"],
				var: ["let", "const"],
				function: ["async function", "function*", "export function"],
				export: [""],
				async: [""],
			};
			const token = oneOf(
				choices,
				tokens.filter((each) => Object.hasOwn(by, each.text)),
			);
			return token && replaced(text, token, choices.of(by[token.text]!));
		},
	],
	remove: [
		2,
		({ revision: { text }, parts, choices }) => {
			const index = choices.below(parts.length);
			return text.slice(0, parts[index]) + text.slice(parts[index + 1] ?? text.length);
		},
	],
	space: [
		3,
		({ revision: { text }, tokens, choices }) => {
			const token = oneOf(choices, tokens);
			return (
				token &&
				replaced(
					text,
					{ start: token.start, end: token.start },
					choices.of([" ", "\n", "/* é */", "\n\n// ship\n"]),
				)
			);
		},
	],
	alias: [
		4,
		({ revision, tokens, choices }) => {
			const words = tokens.filter(({ kind }) => kind !== "space");
			const written = oneOf(
				choices,
				words.filter(
					({ kind, text }, index) =>
						kind === "string" &&
						!text.includes("\\") &&
						/^(?:\(|from|import)$/.test(words[index - 1]?.text ?? ""),
				),
			)?.text.slice(1, -1);
			if (written === undefined) return undefined;
			const { [written]: _, ...others } = revision.aliases ?? {};
			const builtin = choices.of(REQUESTS);
			return {
				...revision,
				aliases: choices.of<RequestAliases>([
					others,
					{ ...others, [written]: builtin },
					{ ...others, [written]: ALIAS_REQUEST_PREFIX + written },
					{ ...others, [written]: { import: builtin } },
					{ ...others, [written]: { require: builtin } },
				]),
			};
		},
	],
	cycle: [
		1,
		({ revision: { reachedEarly, ...revision } }) =>
			reachedEarly ? revision : { ...revision, reachedEarly: true },
	],
};

function draftOf(revision: Revision, isTyped: boolean, choices: Choices): Draft {
	const { text } = revision;
	const parts = [0];
	for (const { index } of text.matchAll(/\n(?=[^\s})\]*/])/g)) parts.push(index + 1);
	return { revision, tokens: tokensOf(text), parts, isTyped, choices };
}

/** A program with functions of its own, which is what a version can hand on. */
function writeModule(choices: Choices, goal: ProgramGoal, isTyped: boolean): string {
	const shape = {
		goal,
		isTyped,
		size: 4 + choices.below(30),
		withClasses: choices.chance(0.4),
		withSuspension: choices.chance(0.35),
		withDynamicScope: choices.chance(0.12),
		withLoaders: (goal === "module" || goal === "commonjs") && choices.chance(0.4),
		withConstants: choices.chance(0.2),
	};
	const parts = writeProgram(choices, shape).split("\n");
	const withEmbeds = goal === "module" && choices.chance(0.1);
	if (withEmbeds) parts.push('import { embedFile } from "maligator:assets";');
	const isStrict = goal === "module" || goal === "strict";
	for (let left = 1 + choices.below(4); left > 0; left--) {
		const name = choices.chance(0.7) ? `f${left}` : choices.of(["a", "b", "f", "g"]);
		const body = writeProgram(choices, {
			...shape,
			goal: isStrict ? "strict" : "sloppy",
			size: 2 + choices.below(12),
		}).replaceAll("\n", "\n\t");
		const isExpression = choices.chance(0.25);
		const head =
			(goal === "module" && choices.chance(0.3) ? "export " : "") +
			(isExpression ? `const ${name} = function` : "function");
		const type = isTyped ? `: ${choices.of(["number", "string", "f1", "f2"])}` : "";
		const parameters = choices.of(["", `a${type}`, `a${type}, b`, `b${type} = a`]);
		const request = JSON.stringify(choices.of(REQUESTS));
		const escapedCall = `\\u${name.charCodeAt(0).toString(16).padStart(4, "0")}${name.slice(1)}(b)`;
		const drawn = choices.of([
			"a",
			"() => b",
			"() => a--",
			"tag`north`",
			`a(${request})`,
			`import(${request})`,
			...(withEmbeds ? ['embedFile("x.txt")', 'embedFile("y.txt")'] : []),
			`${name}(b)`,
			escapedCall,
		]);
		const result = isTyped && isExpression && choices.chance(0.4) ? escapedCall : drawn;
		const local = isTyped
			? `\tlet t: ${choices.of([name, "q".repeat(name.length)])};\n`
			: "";
		// It takes the place of the parameter, or of a `var` in the body.
		const inner = choices.chance(0.2) ? "\tfunction a() {}\n" : "";
		const written = `${head} ${name}(${parameters}) {\n${local}${inner}\t${body}\n\treturn ${result};\n}${isExpression ? ";" : ""}`;
		parts.splice(choices.chance(0.2) ? 0 : choices.below(parts.length + 1), 0, written);
	}
	if (isTyped && choices.chance(0.4))
		parts.push(
			"class Typed { p(a?: number): void {} q(this: any, a) { return a; } r(a: string): any { return () => a; } }",
		);
	return `${parts.join("\n")}\n`;
}

export interface EditCase extends EditedModule {
	readonly edits: ReadonlyArray<string>;
}

/** A module and the edits of it that `seed` stands for. */
export function writeEdits(seed: number, files: ReadonlyArray<string> = []): EditCase {
	const choices = new Choices(seed);
	const from = oneOf(choices, files);
	const goal = choices.of(PROGRAM_GOALS);
	const isTyped = from === undefined ? choices.chance(0.35) : from.endsWith("ts");
	const isFile = goal === "module" || goal === "commonjs";
	const extension = isTyped ? "ts" : "js";
	const withEval = choices.chance(0.3);
	const revisions: Array<Revision> = [
		{
			text:
				from === undefined
					? writeModule(choices, goal, isTyped)
					: readFileSync(from, "utf8"),
		},
	];
	const edits: Array<string> = [];
	const restarts = new Set<number>();
	const drawn = Object.entries(EDITS).map(
		([name, [weight, edit]]) => [weight, { name, edit }] as const,
	);
	for (let left = 1 + choices.below(4); left > 0; left--) {
		if (choices.chance(0.3)) restarts.add(revisions.length);
		if (revisions.length > 1 && choices.chance(0.15)) {
			revisions.push(choices.of(revisions));
			edits.push("undo");
			continue;
		}
		let revision = revisions.at(-1)!;
		const made: Array<string> = [];
		for (let changes = choices.chance(0.25) ? 2 : 1; changes > 0; changes--) {
			const { name, edit } = choices.weighted(drawn);
			const next = edit(draftOf(revision, isTyped, choices));
			if (next === undefined) continue;
			revision = typeof next === "string" ? { ...revision, text: next } : next;
			made.push(name);
		}
		revisions.push(revision);
		edits.push(made.join(" and ") || "none");
	}
	return {
		file: `case.${extension}`,
		goal: isFile && (from !== undefined || choices.chance(0.1)) ? "detect" : goal,
		output: {
			kind: "portable",
			...(withEval ? { evalPolicy: true } : {}),
			...(choices.chance(0.05) ? { mutablePrimordials: true } : {}),
		},
		revisions,
		edits,
		restarts,
	};
}

const MOST_PAIRS = 2 ** 24;

/** The words of two texts in one row, each with which of the two have it: 1, 2 or both. */
function merged(
	before: string,
	after: string,
): Array<readonly [text: string, sides: number]> {
	const [left, right] = [tokensOf(before), tokensOf(after)].map((tokens) =>
		tokens.map(({ text }) => text),
	) as [Array<string>, Array<string>];
	// Two large texts differ in more than a table of all their pairs could tell.
	if (left.length * right.length > MOST_PAIRS)
		return [
			...left.map((text) => [text, 1] as const),
			...right.map((text) => [text, 2] as const),
		];
	const width = right.length + 1;
	const common = new Uint16Array((left.length + 1) * width);
	for (let i = left.length - 1; i >= 0; i--)
		for (let j = right.length - 1; j >= 0; j--)
			common[i * width + j] =
				left[i] === right[j]
					? common[(i + 1) * width + j + 1]! + 1
					: Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
	const words: Array<readonly [string, number]> = [];
	for (let i = 0, j = 0; i < left.length || j < right.length;) {
		if (i < left.length && j < right.length && left[i] === right[j]) {
			words.push([left[i++]!, 3]);
			j++;
		} else if (
			j === right.length ||
			(i < left.length && common[(i + 1) * width + j]! >= common[i * width + j + 1]!)
		)
			words.push([left[i++]!, 1]);
		else words.push([right[j++]!, 2]);
	}
	return words;
}

/** Where the bracket at `at` closes. */
function closingOf(
	words: ReadonlyArray<readonly [text: string, sides: number]>,
	at: number,
): number | undefined {
	let depth = 0;
	for (let index = at; index < words.length; index++) {
		const [text] = words[index]!;
		if (/^[({[]$/.test(text)) depth++;
		else if (/^[)}\]]$/.test(text)) depth--;
		if (depth === 0) return index === at ? undefined : index;
	}
	return undefined;
}

/** The smallest first and second version found with the same difference, or all if those lack it. */
function reduced(
	{ edits, ...found }: EditCase,
	difference: EditDifference,
	root: string,
	until: number,
): { readonly module: EditedModule; readonly edits: string } {
	const { step, group } = difference;
	const [before, after] = [found.revisions[step - 1]!, found.revisions[step]!];
	const isSame = (module: EditedModule) =>
		differenceAfterEdits(module, root)?.group === group;
	const pair = { ...found, revisions: [before, after], restarts: new Set<number>() };
	if (!isSame(pair))
		return {
			module: { ...found, revisions: found.revisions.slice(0, step + 1) },
			edits: edits.slice(0, step).join(", "),
		};
	let words = merged(before.text, after.text);
	const moduleOf = (from: typeof words): EditedModule => {
		const side = (mask: number) =>
			from.flatMap(([text, sides]) => (sides & mask ? [text] : [])).join("");
		return {
			...pair,
			revisions: [
				{ ...before, text: side(1) },
				{ ...after, text: side(2) },
			],
		};
	};
	const attempt = (next: typeof words) => {
		if (next.length === words.length || performance.now() >= until) return false;
		if (!isSame(moduleOf(next))) return false;
		words = next;
		return true;
	};
	for (let size = words.length >> 1; size > 0;) {
		let hasChanged = false;
		for (let at = 0; at < words.length;)
			if (attempt(words.toSpliced(at, size))) hasChanged = true;
			else at += size;
		if (size > 1) {
			size >>= 1;
			continue;
		}
		// Nothing goes on its own then, but a pair of brackets can, with or without its content.
		for (let at = 0; at < words.length; at++) {
			const end = closingOf(words, at);
			if (end === undefined) continue;
			if (
				attempt(words.toSpliced(at, end - at + 1)) ||
				attempt(words.toSpliced(end, 1).toSpliced(at, 1))
			)
				hasChanged = true;
		}
		if (!hasChanged || performance.now() >= until) break;
	}
	return { module: moduleOf(words), edits: edits[step - 1]! };
}

function sourceFiles(roots: ReadonlyArray<string>): Array<string> {
	return roots.flatMap((root) =>
		readdirSync(root, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile() && /(?<!\.d)\.[cm]?[jt]s$/.test(entry.name))
			.map((entry) => join(entry.parentPath, entry.name))
			.sort(),
	);
}

function main() {
	const { values } = parseArgs({
		options: {
			help: { type: "boolean" },
			seed: { type: "string", default: "1" },
			count: { type: "string", default: "5000" },
			seconds: { type: "string", default: "45" },
			from: { type: "string" },
			most: { type: "string", default: "12" },
		},
	});
	if (values.help) {
		console.log(`Usage: node scripts/frontend-edit-differential.ts [options]

  --seed N       the first seed; each module has the next one (default 1)
  --count N      how many modules, each with a few edits (default 5000)
  --seconds N    stop earlier after this time (default 45)
  --from DIRS    edit the sources in these directories, with commas between them,
                 instead of modules that are written for it
  --most N       stop after so many findings (default 12)`);
		return;
	}
	const files = values.from === undefined ? [] : sourceFiles(values.from.split(","));
	const first = Number(values.seed);
	const until = performance.now() + Number(values.seconds) * 1000;
	const totals: EditTotals = {
		edits: 0,
		accepted: 0,
		taken: 0,
		parsed: 0,
		lowered: 0,
		loweredCleanly: 0,
	};
	const seen = new Map<string, number>();
	const findings: Array<Record<string, unknown>> = [];
	let seed = first;
	let modules = 0;
	const root = mkdtempSync(join(tmpdir(), "mal-edits-"));
	try {
		new Store(root);
		for (; seed < first + Number(values.count) && performance.now() < until; seed++) {
			modules++;
			const written = writeEdits(seed, files);
			const difference = differenceAfterEdits(written, root, totals);
			if (difference === undefined) continue;
			const times = seen.get(difference.group) ?? 0;
			seen.set(difference.group, times + 1);
			// One cause has many modules, so a group gets a few of them reduced and not all.
			if (times >= 2) continue;
			const { module, edits } = reduced(
				written,
				difference,
				root,
				performance.now() + 5000,
			);
			const { goal, file, output, revisions } = module;
			findings.push({ seed, edits, goal, file, output, revisions, ...difference });
			if (findings.length >= Number(values.most)) break;
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	console.log(`${modules} modules from seed ${first}: ${JSON.stringify(totals)}`);
	for (const [group, times] of seen) console.log(`${times}x ${group}`);
	for (const finding of findings) console.log(`\n${JSON.stringify(finding, null, 1)}`);
	const directory = join(".cache", "frontend-edits");
	mkdirSync(directory, { recursive: true });
	const report = join(
		directory,
		`${values.from?.replace(/\W+/g, "-") ?? "written"}-${first}.json`,
	);
	writeFileSync(
		report,
		JSON.stringify(
			{ seed: first, modules, totals, groups: Object.fromEntries(seen), findings },
			null,
			2,
		),
	);
	console.log(`\n${report}`);
	process.exitCode = Number(seen.size > 0);
}

if (isMainModule(import.meta.url)) main();
