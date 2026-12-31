import { expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import type { ModuleOutline } from "../../src/compiler/analyzed-module.ts";
import type { ReadKey } from "../../src/compiler/exports.ts";
import { resolveCalls } from "../../src/compiler/facts.ts";
import { resolveSpecifier } from "../../src/compiler/graph.ts";
import { LIMITS } from "../../src/compiler/limits.ts";
import { changedAnswers } from "../../src/compiler/program-index.ts";
import { sha256 } from "./program.ts";

/** More calls than a function that always makes them may have to be copied into its callers. */
const marked = (body: string) =>
	`${"mark();".repeat(LIMITS.standard.calling + 1)} ${body}`;

const TOKENS = {
	"two Numbers": marked("return { start: s | 0, end: s + 1 | 0 }"),
	"two other Numbers": marked("return { start: s | 0, end: s + 2 | 0 }"),
	"a string field": marked("return { start: s | 0, end: `${s}` }"),
	"a field less": marked("return { start: s | 0 }"),
	"a field more": marked("return { start: s | 0, end: s | 0, next: 0 }"),
	"a getter": marked("return { start: s | 0, get end() { return s } }"),
	"a Number": marked("return s | 0"),
	"a string": marked("return `${s}`"),
	nothing: marked(""),
	"an instance": marked("return new Token(s)"),
	"an instance without the field": marked("return new Bare(s)"),
	"an instance with a getter": marked("return new Getting(s)"),
	"only a throw": marked("throw s"),
	"only itself": marked("return token(s)"),
	"itself or a record": marked("return s < 0 ? token(-s) : { start: 0, end: 1 }"),
	"a small body": "return { start: s | 0, end: 1 }",
	"arithmetic on its parameter": marked("return s * s - 1"),
	"an unknown value": marked("return s"),
	"only a call back": marked("return pass(s)"),
	"a call back or two Numbers": marked(
		"if (s < 0) return { start: 0, end: 1 }; return pass(s)",
	),
	"a call back or a string field": marked(
		'if (s < 0) return { start: 0, end: "" }; return pass(s)',
	),
	"a call back or a field less": marked("if (s < 0) return { start: 0 }; return pass(s)"),
	"a call back or a string": marked("if (s < 0) return `${s}`; return pass(s)"),
};

const PASSES = {
	"only the call": marked("return token(s)"),
	"the call, copied": "return token(s)",
	"the call or a field less": marked("if (s < 0) return { start: 0 }; return token(s)"),
	"the call or equal fields": marked(
		"if (s < 0) return { start: 0, end: 1 }; return token(s)",
	),
	"the call or a string field": marked(
		'if (s < 0) return { start: 0, end: "" }; return token(s)',
	),
	"the call or a field more": marked(
		"if (s < 0) return { start: 0, end: 1, next: 0 }; return token(s)",
	),
	"the call or a Number": marked("if (s < 0) return 0; return token(s)"),
	"the call or nothing": marked("if (s < 0) return; return token(s)"),
	"the call or an instance": marked("if (s < 0) return new Token(s); return token(s)"),
	"the call or an instance without the field": marked(
		"if (s < 0) return new Bare(s); return token(s)",
	),
	"the call or a throw": marked("if (s < 0) throw s; return token(s)"),
	"the call or itself": marked("if (s < 0) return pass(-s); return token(s)"),
	"a result that is read first": marked("const made = token(s); made.end; return made"),
	"only an object": marked("return { start: 0, end: 1 }"),
	"only an object, a field less": marked("return { start: 0 }"),
	"a Number": marked("return s | 0"),
	"a string": marked("return `${s}`"),
	nothing: marked("token(s)"),
	"an instance": marked("return new Token(s)"),
	"an instance without the field": marked("return new Bare(s)"),
	"an instance with a getter": marked("return new Getting(s)"),
	"an instance or an object": marked(
		"return s < 0 ? new Token(s) : { start: 0, end: 1 }",
	),
	"only itself": marked("return pass(s)"),
	"only a throw": marked("throw s"),
	"a small body": "return s - 1",
	"arithmetic on its parameter": marked("return s * s - 1"),
};

const READERS = {
	"a field compared": "return pass(s).end === undefined",
	"a field added to": "return pass(s).end + 1",
	"two fields": "const made = pass(s); return made.start + made.end",
	"a field after another name": "const made = pass(s); made.next; return made.end + 1",
	"only kinds": "return pass(s) + 1",
	"kinds and fields": "const made = pass(s); return made ? made.end + 1 : 0",
	"a method call": "return pass(s).end.toFixed()",
	"a Number passed": "return pass(+s)",
	"a Number passed and kinds": "return pass(+s) + 1",
	"a Number passed and a field": "return pass(+s).end + 1",
	"a constant passed": "return pass(1).end + 1",
	"a result passed on": "return pass(s)",
};

const CLASSES = `class Token { constructor(at) { this.start = at | 0; this.end = 1 } start = 0; end = 0 }
class Bare { start = 0 }
class Getting { start = 0; get end() { return 1 } }
`;

function outlinesOf(
	id: string,
	bodies: Readonly<Record<string, string>>,
	source: (body: string) => string,
): ReadonlyMap<string, ModuleOutline> {
	return new Map(
		Object.entries(bodies).map(([name, body]) => [
			name,
			analyzeModule(id, "dependency", source(body), { digest: sha256 }).outline,
		]),
	);
}

const tokens = outlinesOf(
	"token.js",
	TOKENS,
	(body) => `import { pass } from "./pass.js"
function mark() {}
${CLASSES}export function token(s) { ${body} }
`,
);
const passes = outlinesOf(
	"pass.js",
	PASSES,
	(body) => `import { token } from "./token.js"
function mark() {}
${CLASSES}export function pass(s) { ${body} }
`,
);
const readers = outlinesOf(
	"reader.js",
	READERS,
	(body) => `import { pass } from "./pass.js"\nexport function read(s) { ${body} }\n`,
);

interface Resolved {
	readonly answer: string;
	/** What it asked of each module, which a build asks again after an edit. */
	readonly reads: ReadonlyMap<string, ReadonlySet<ReadKey>>;
}

function resolve(...modules: ReadonlyArray<ModuleOutline>): Resolved {
	const [reader] = modules;
	const outlines = new Map(modules.map((outline) => [outline.id, outline]));
	const reads = new Map(modules.map(({ id }) => [id, new Set<ReadKey>()]));
	const scope = {
		exportsOf: (id: string) => outlines.get(id)?.exports,
		resolve: resolveSpecifier,
		outlineOf: (id: string) => outlines.get(id),
		read: (id: string, key: ReadKey) => void reads.get(id)!.add(key),
	};
	const answer = reader!.families.map(({ calls }) => resolveCalls(scope, reader!, calls));
	return { answer: JSON.stringify(answer), reads };
}

/** Every edit of a module from one of its bodies to another. */
function editsOf(outlines: ReadonlyMap<string, ModuleOutline>) {
	return [...outlines].flatMap(([from, before]) =>
		[...outlines]
			.filter(([to]) => to !== from)
			.map(([to, after]) => ({ from, to, before, after })),
	);
}

test.each([
	["pass.js", passes],
	["token.js", tokens],
])("no body of %s changes the interface that importers compare", (_, outlines) => {
	// Such a change reaches importers by itself, so it would hide a missing read below.
	const interfaces = [...outlines.values()].map(({ exports }) => JSON.stringify(exports));
	expect(new Set(interfaces).size).toBe(1);
});

test("an edit that changes what a call resolves to changes an answer its reader asked for", () => {
	const passEdits = editsOf(passes);
	const tokenEdits = editsOf(tokens);
	const missed: Array<string> = [];
	const differing = new Set<string>();
	for (const [reading, reader] of readers) {
		const programs = new Map<string, Resolved>();
		for (const [pass, passOutline] of passes)
			for (const [token, tokenOutline] of tokens)
				programs.set(`${pass}/${token}`, resolve(reader, passOutline, tokenOutline));
		const check = (
			from: string,
			to: string,
			{ before, after }: { before: ModuleOutline; after: ModuleOutline },
		) => {
			const { answer, reads } = programs.get(from)!;
			if (answer === programs.get(to)!.answer) return;
			differing.add(reading);
			const asked = new Map([...reads.get(before.id)!].map((key) => [key, true]));
			if (changedAnswers(before, after, asked).changed.length === 0)
				missed.push(`${reading}: ${from} -> ${to}`);
		};
		for (const edit of passEdits)
			for (const token of tokens.keys())
				check(`${edit.from}/${token}`, `${edit.to}/${token}`, edit);
		for (const edit of tokenEdits)
			for (const pass of passes.keys())
				check(`${pass}/${edit.from}`, `${pass}/${edit.to}`, edit);
	}
	expect(missed).toEqual([]);
	expect([...differing]).toEqual([...readers.keys()]);
});

test("moving a method to a prototype changes an answer that its callers asked for", () => {
	const outline = (id: string, source: string) =>
		analyzeModule(id, "dependency", source, { digest: sha256 }).outline;
	const run = `function run(s) { ${marked("return s + 1")} }`;
	const reader = outline("reader.js", "export function read(o, s) { return o.run(s) }");
	const before = outline(
		"method.js",
		`function mark() {} const made = {}; made.run = ${run};`,
	);
	const after = outline(
		"method.js",
		`function mark() {} function Made() {} Made.prototype.run = ${run};`,
	);
	const read = (method: ModuleOutline) => {
		const asked = new Map<ReadKey, true>();
		const scope = {
			exportsOf: (id: string) => (id === method.id ? method : reader).exports,
			resolve: resolveSpecifier,
			outlineOf: (id: string) => (id === method.id ? method : reader),
			storing: () => [method.id],
			read: (id: string, key: ReadKey) => void (id === method.id && asked.set(key, true)),
		};
		const targets = reader.families.map(({ calls }) =>
			resolveCalls(scope, reader, calls),
		);
		return { answer: JSON.stringify(targets), asked };
	};
	const { answer, asked } = read(before);
	expect(answer).not.toBe(read(after).answer);
	expect(changedAnswers(before, after, asked).changed).not.toEqual([]);
});
