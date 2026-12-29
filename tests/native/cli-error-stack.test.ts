import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";

const cli = path.resolve(import.meta.dirname, "../../src/index.ts");

it.each([0, 65536])(
	"formats a package's captured stack with %i leading columns",
	(leadingColumns) => {
		const cwd = mkdtempSync(path.join(tmpdir(), "mal-cli-error-stack-"));
		const options = { cwd, encoding: "utf8" as const, timeout: 120_000 };
		try {
			const dependency = path.join(cwd, "node_modules", "stack-fixture");
			mkdirSync(dependency, { recursive: true });
			writeFileSync(
				path.join(dependency, "package.json"),
				JSON.stringify({ name: "stack-fixture", version: "1.0.0", main: "index.cjs" }),
			);
			const packageSource = `exports.formatStack = function () {
	const target = {};
	const limit = Error.stackTraceLimit;
	const prepare = Error.prepareStackTrace;
	Error.stackTraceLimit = 1;
	Error.prepareStackTrace = (value, frames) =>
		value === target && frames[0].getColumnNumber() > ${leadingColumns}
			? "captured " + frames.length + " at line " + frames[0].getLineNumber()
			: "wrong target or position";
	try {
		${" ".repeat(leadingColumns)}Error.captureStackTrace(target);
		return target.stack;
	} finally {
		Error.prepareStackTrace = prepare;
		Error.stackTraceLimit = limit;
	}
};
`;
			writeFileSync(path.join(dependency, "index.cjs"), packageSource);
			writeFileSync(
				path.join(cwd, "app.mjs"),
				'import { formatStack } from "stack-fixture";\nconsole.log(formatStack());\n',
			);
			const config = "maligator.build.mts";
			writeFileSync(path.join(cwd, config), 'export default { entry: "app.mjs" };\n');

			const expected = execFileSync(process.execPath, ["app.mjs"], options);
			const captureLine =
				packageSource
					.split("\n")
					.findIndex((line) => line.includes("Error.captureStackTrace(target)")) + 1;
			expect(captureLine).toBeGreaterThan(0);
			expect(expected).toBe(`captured 1 at line ${captureLine}\n`);
			expect(
				execFileSync(process.execPath, [cli, "run", "--config", config], options),
			).toBe(expected);
			const binary = execFileSync(
				process.execPath,
				[cli, "build", "--production", "--config", config],
				options,
			);
			expect(execFileSync(binary.trim(), [], options)).toBe(expected);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	},
	300_000,
);

it("reports the recursive caller when stack reservation fails", () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "mal-cli-wide-stack-"));
	const options = { cwd, encoding: "utf8" as const, timeout: 90_000 };
	try {
		const recur = "	return 1 + wide(n + 1);";
		const source = [
			"const target = { run(value) { return value; } };",
			'const call = Object.getOwnPropertyDescriptor(target, "run").value;',
			"function wide(n) {",
			// A vector call needs enough stack space to trigger the reservation check.
			`	call(${Array<string>(9_000).fill("n").join(",")});`,
			recur,
			"}",
			"try { wide(0); } catch (error) { console.log(error.stack); }",
		];
		writeFileSync(path.join(cwd, "wide.mjs"), source.join("\n"));
		const binary = execFileSync(
			process.execPath,
			[cli, "build", "--production", "wide.mjs"],
			options,
		).trim();
		const [error, frame] = execFileSync(binary, [], options).split("\n");
		expect(error).toBe("RangeError: Maximum call stack size exceeded");
		const line = source.indexOf(recur) + 1;
		expect(frame).toMatch(
			new RegExp(`^    at wide \\(.*[\\/]wide\\.mjs:${line}:\\d+\\)$`),
		);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}, 120_000);
