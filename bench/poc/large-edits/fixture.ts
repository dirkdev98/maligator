import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { matchesOracle, oracle } from "../scaling/harness.ts";

const editModule = "lib/m1.js";
const captureModule = "pair.js";

// Keep the initial source identical across benchmark runs.
const programSha256 = "4d5ce7e0bf776bb0776fe0804fb91173095e5ffb2540120c59ca6bb9fd978eae";
const inputs = [["7"], ["-3"], ["123456"]];

export function fixture(scratch: string) {
	// The archive preserves source bytes and the file order used by the digest.
	const archive = readFileSync(new URL("./program.json.br", import.meta.url));
	const program = JSON.parse(brotliDecompressSync(archive).toString("utf8")) as {
		readonly files: ReadonlyArray<readonly [name: string, text: string]>;
		readonly functions: number;
		readonly modules: number;
		readonly depthGuard: number;
	};
	const root = path.join(scratch, "program");
	mkdirSync(path.join(root, "lib"), { recursive: true });
	const hash = createHash("sha256");
	let sourceBytes = 0;
	for (const [file, text] of program.files) {
		writeFileSync(path.join(root, file), text, { flag: "wx" });
		hash.update(file).update("\0").update(text);
		sourceBytes += Buffer.byteLength(text);
	}
	const sourceSha256 = hash.digest("hex");
	if (sourceSha256 !== programSha256)
		throw new Error(`fixture program differs from the pinned one: ${sourceSha256}`);
	const entry = path.join(root, "main.js");
	const module = path.join(root, editModule);
	const pair = path.join(root, captureModule);
	const originalModule = readFileSync(module, "utf8");
	const firstFunction = originalModule.indexOf("function f3(");
	if (firstFunction < 0) throw new Error("fixture module has no insertion anchor");
	const main = readFileSync(entry, "utf8");
	writeFileSync(
		entry,
		'import { editProbe } from "./lib/m1.js";\nimport { pair } from "./pair.js";\n' +
			main +
			"const [first, sibling] = pair(2, 7);\nconsole.log(editProbe(n), first(), sibling());\n",
	);

	/** Too large for a caller to copy, so an edit of `privateStep` reaches no other function. */
	const privateWork = scrambling(8);
	function moduleSource(expression = "return n + 1000;", inserted = false, callee = 3) {
		const probes = [
			`function privateStep(n) { ${privateWork} ${expression} }`,
			"function positionProbe(n) { return n * 2; }",
			`function callTarget(n) { return n + ${callee}; }`,
			"export function editProbe(n) { return privateStep(n) + positionProbe(n) + callTarget(n); }",
			...(inserted ? ["function inserted(n) {", "\treturn n - 1;", "}"] : []),
		];
		return (
			originalModule.slice(0, firstFunction) +
			probes.join("\n") +
			"\n" +
			originalModule.slice(firstFunction)
		);
	}
	const fixtureEvidence = {
		functions: program.functions,
		modules: program.modules,
		sourceSha256,
		sourceBytes,
		depthGuard: program.depthGuard,
		editModule,
		captureModule,
	};
	return { entry, module, pair, moduleSource, fixtureEvidence };
}

export function captureSource(moved = false, value = 0) {
	const body = moved ? `(false ? a : 0) + c + ${value}` : `a + c + ${value}`;
	return `export function pair(a, c) {
	const f = () => ${body};
	const g = () => c * 10;
	return [f, g];
}
`;
}

function scrambling(steps: number) {
	return Array.from(
		{ length: steps },
		(_, index) => `n = (n * 3 + ${index + 2}) % 1000003;`,
	).join(" ");
}

export function growthExpression(steps: number) {
	return `${scrambling(steps)} return n + 3000;`;
}

export function checkProduct(entry: string, output: string, allInputs = true) {
	const expected = oracle(entry, allInputs ? inputs : inputs.slice(0, 1));
	if (expected.some((value) => value.status !== 0))
		throw new Error(`Node oracle failed: ${JSON.stringify(expected)}`);
	const parity = matchesOracle(output, expected);
	const siblingReturns70 = expected.every(({ stdout }) =>
		stdout.trimEnd().endsWith(" 70"),
	);
	return { expected, ...parity, siblingReturns70 };
}
