import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { driverPath } from "../../bench/poc/scaling/harness.ts";
import { prepareRunner, runnerForImage } from "../../src/runtime-pack/runner.ts";
import {
	buildsNative,
	evaluatesSource,
	prepareHostEvalPack,
	preparedPack,
} from "../poc/support.ts";
import { NESTED_EXPRESSIONS, nestedExpression } from "./nesting.ts";
import { repositoryRoot } from "./program.ts";

const FIXTURES = path.join("tests", "fixtures", "self-host");
const PROBE = path.join(FIXTURES, "probe.ts");
const DRIVER = path.join("src", "driver", "cli.ts");

/**
 * Sources of the compiler that together have what the frontend is made of: classes with private
 * members, generators, patterns, templates, regular expressions, large tables and long functions.
 */
const SOURCES = [
	"arm64/assembler.ts",
	"commonjs-exports.ts",
	"diagnostics.ts",
	"dynamic-source.ts",
	"facts.ts",
	"frontend/binder.ts",
	"frontend/columns.ts",
	"frontend/control-flow.ts",
	"frontend/expressions-shape.ts",
	"frontend/hir.ts",
	"frontend/names.ts",
	"frontend/scanner.ts",
	"frontend/value-text.ts",
	"global-reach.ts",
	"macho.ts",
	"module-loader.ts",
	"packages.ts",
	"portable.ts",
	"regalloc.ts",
	"ssa.ts",
	"verify-ssa.ts",
].map((file) => path.join("src", "compiler", file));

const PROGRAM = `const words = new Map<string, number>();
for (const word of "a b a c b a".split(" ")) words.set(word, (words.get(word) ?? 0) + 1);
console.log([...words].map(([word, count]) => \`\${word}: \${count}\`).join(", "));
`;

describe.skipIf(!buildsNative)("the frontend on Maligator's own runtime", () => {
	const scratch = mkdtempSync(path.join(tmpdir(), "mal-self-host-"));
	const nested = path.join(scratch, "nested");
	let pack = "";
	let onNode = "";
	let sources: ReadonlyArray<string> = [];
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));

	function run(command: string, words: ReadonlyArray<string>): string {
		const { status, stdout, stderr } = spawnSync(command, words, {
			cwd: repositoryRoot,
			encoding: "utf8",
			maxBuffer: 2 ** 28,
		});
		expect(status, stderr).toBe(0);
		return stdout;
	}

	/** The words after a product of the driver, which leaves it at `output`. */
	const built = (entry: string, output: string, ...options: ReadonlyArray<string>) => [
		"build",
		entry,
		"-o",
		output,
		"--pack",
		pack,
		...options,
	];
	const buildOnNode = (
		entry: string,
		output: string,
		...options: ReadonlyArray<string>
	) => run(process.execPath, [DRIVER, ...built(entry, output, ...options)]);

	beforeAll(() => {
		pack = preparedPack();
		const kinds = Object.keys(NESTED_EXPRESSIONS) as Array<
			keyof typeof NESTED_EXPRESSIONS
		>;
		const files = kinds.map((kind, index) => {
			const file = `${nested}-${index}.js`;
			writeFileSync(file, nestedExpression(kind, 5_001));
			return file;
		});
		sources = [...SOURCES, ...files];
		onNode = run(process.execPath, [PROBE, ...sources]);
	}, 30 * 60_000);

	test(
		"makes of each source what it makes on Node, as an executable",
		() => {
			const probe = path.join(scratch, "probe");
			buildOnNode(PROBE, probe);
			expect(run(probe, sources)).toBe(onNode);
		},
		10 * 60_000,
	);

	test(
		"makes of each source what it makes on Node, as a portable image",
		() => {
			const image = path.join(scratch, "probe.image");
			buildOnNode(PROBE, image, "--product", "portable");
			const runner = runnerForImage(prepareRunner(pack), readFileSync(image));
			expect(run(runner, [image, ...sources])).toBe(onNode);
		},
		10 * 60_000,
	);

	test.runIf(evaluatesSource)(
		"keeps the compiler in a program apart from the one that its eval runs",
		() => {
			const entry = path.join(FIXTURES, "evaluate.ts");
			const program = path.join(scratch, "evaluate");
			const config = path.join(scratch, "eval.config.mjs");
			writeFileSync(config, "export default { engine: { eval: true } };\n");
			run(process.execPath, [
				DRIVER,
				"build",
				entry,
				"-o",
				program,
				"--pack",
				prepareHostEvalPack(),
				"--config",
				config,
			]);
			expect(run(program, [])).toBe(run(process.execPath, [entry]));
		},
		10 * 60_000,
	);

	test(
		"links the program that it links on Node",
		() => {
			const compiler = driverPath(scratch, "compiler");
			buildOnNode(DRIVER, compiler);
			const entry = path.join(scratch, "words.ts");
			writeFileSync(entry, PROGRAM);
			// The linker takes the identifier of the code signature from the file name.
			const [first, second] = ["node", "native"].map((host) =>
				path.join(mkdtempSync(path.join(scratch, `${host}-`)), "words"),
			) as [string, string];
			buildOnNode(entry, first);
			run(compiler, built(entry, second));
			expect(readFileSync(second).equals(readFileSync(first))).toBe(true);
			expect(run(second, [])).toBe(run(process.execPath, [entry]));
		},
		10 * 60_000,
	);
});
