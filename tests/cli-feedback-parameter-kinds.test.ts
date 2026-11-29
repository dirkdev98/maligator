import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanTestEnvironment } from "../scripts/test-environment.ts";

const cliEntry = resolve("src/index.ts");
const commandTimeoutMs = 300_000;
const ROUNDS = 2000;

// `step` and `tick` are stored under names only JSON.parse knows, so the development
// build can't inline them and records their entries; the run passes `step` int32
// values only.
const SOURCE = `const { name, tickName } = JSON.parse('{"name":"step","tickName":"tick"}');
const kernels = {};
kernels[name] = function (index, scale) {
	let total = 0;
	for (let k = 0; k < 4; k++) total += ((index * scale + k) % 7) / 2;
	return total;
};
kernels[tickName] = function () {
	return 1;
};
function run(rounds) {
	const step = kernels[name];
	const tick = kernels[tickName];
	let sum = 0;
	for (let i = 0; i < rounds; i++) sum += step(i, 3) + tick();
	return sum;
}
console.log(run(${ROUNDS}));
`;

function invokeCli(
	cwd: string,
	args: ReadonlyArray<string>,
	env = cleanTestEnvironment(),
) {
	const result = spawnSync(process.execPath, [cliEntry, ...args], {
		cwd,
		env,
		encoding: "utf8",
		timeout: commandTimeoutMs,
	});
	expect(result.error, result.stderr).toBeUndefined();
	expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
	return result;
}

interface FeedbackFile {
	functions: Record<string, { sites: Record<string, Array<Record<string, unknown>>> }>;
}

describe("recorded parameter kinds", { timeout: 900_000 }, () => {
	let directory: string;

	beforeAll(() => {
		directory = mkdtempSync(join(tmpdir(), "maligator-feedback-kinds-"));
		writeFileSync(join(directory, "package.json"), '{ "private": true }\n');
		writeFileSync(join(directory, "main.js"), SOURCE);
		invokeCli(directory, ["run", "main.js", "--feedback", "app.feedback.json"]);
	}, 900_000);

	afterAll(() => rmSync(directory, { recursive: true, force: true }));

	function recorded(): FeedbackFile {
		return JSON.parse(
			readFileSync(join(directory, "app.feedback.json"), "utf8"),
		) as FeedbackFile;
	}

	const entries = () =>
		Object.values(recorded().functions).flatMap((fn) => fn.sites["0:entry:*"] ?? []);

	it("records the kinds each parameter held at entry", () => {
		expect(entries()).toContainEqual({
			units: [0],
			count: ROUNDS.toString(2).length,
			parameters: [["int32"], ["int32"]],
		});
	});

	it("counts the entries of a function without parameters", () => {
		expect(entries()).toContainEqual({
			units: [0],
			count: ROUNDS.toString(2).length,
			parameters: [],
		});
	});

	const build = (feedback: string, ...args: ReadonlyArray<string>) =>
		invokeCli(directory, [
			"build",
			"main.js",
			"--production",
			"--feedback",
			feedback,
			"--print",
			...args,
		]);

	it("builds the same program whatever kinds the parameters held", () => {
		const file = recorded();
		for (const fn of Object.values(file.functions))
			for (const entry of fn.sites["0:entry:*"] ?? [])
				entry.parameters = (entry.parameters as Array<unknown>).map(() => ["object"]);
		writeFileSync(join(directory, "kinds.feedback.json"), `${JSON.stringify(file)}\n`);
		expect(build("app.feedback.json").stdout).toBe(build("kinds.feedback.json").stdout);
	});

	it("hands recorded entry counts to the production build", () => {
		const { stdout, stderr } = build("app.feedback.json", "--core-report", "counters");
		const tally = /(\d+) recorded entries/.exec(`${stdout}${stderr}`);
		expect(tally).not.toBeNull();
		expect(Number(tally![1])).toBeGreaterThan(0);
	});
});
