import { execFileSync, spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanTestEnvironment } from "../scripts/test-environment.ts";

const cliEntry = resolve("src/index.ts");
const commandTimeoutMs = 300_000;
const ROUNDS = 400;

// No call in `run` has a target the compiler can see: every `bump` is stored under a
// name only JSON.parse knows, `scale` comes out of a Map and `settings` is a
// parameter, so only recorded targets can guard them. `settings.get` would otherwise
// be guessed as Map.prototype.get, and `settings.set` reads `arguments.length`, so
// it has no body entry. `measured(step).bump(step)` and the loop over `sizes(step)`
// put more calls at a plain call's position. Training runs `run` once; the checks
// then call the same sites with another closure of `scale`, a reassigned `bump`, a
// real Map and functions the recording never saw. Steps are objects so no typed
// entry takes the place of a body entry.
const SOURCE = `const { method } = JSON.parse('{"method":"bump"}');
const counterMethods = {};
counterMethods[method] = function (step) {
	this.value += step.size;
	return this.value;
};
function counter(start) {
	const created = Object.create(counterMethods);
	created.value = start;
	return created;
}
function makeScale(factor) {
	return function scale(step) {
		return step.size * factor;
	};
}
const scales = new Map([
	[2, makeScale(2)],
	[3, makeScale(3)],
]);
const steps = [{ size: 1 }, { size: 2 }, { size: 3 }];
function sizes(step) {
	return [step.size, step.size + 1];
}
function measured(step) {
	return counter(step.size);
}
function makeSettings(size) {
	return {
		values: { size },
		get(name) {
			return this.values[name];
		},
		set(name, value) {
			if (arguments.length === 1) return this.values[name];
			this.values[name] = value;
			return this;
		},
	};
}
function run(counter, scale, rounds, settings) {
	let total = 0;
	for (let index = 0; index < rounds; index++) {
		const step = steps[index % steps.length];
		total += counter.bump(step);
		total += scale(step);
		total += measured(step).bump(step);
		for (const size of sizes(step)) total += size;
		settings.set("size", settings.get("size") + step.size);
	}
	return total + settings.get("size");
}
console.log(run(counter(0), scales.get(2), ${ROUNDS}, makeSettings(0)));
if (process.argv[2] === "check") {
	console.log(run(counter(5), scales.get(3), 10, makeSettings(2)));
	counterMethods[method] = function (step) {
		this.value -= step.size;
		return this.value;
	};
	console.log(run(counter(1), scales.get(2), 10, new Map([["size", 1]])));
	const other = {};
	other[method] = (step) => step.size * 7;
	console.log(run(other, (step) => -step.size, 10, makeSettings(4)));
}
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

function perfCounter(stderr: string, name: string, group = "call-cache"): number {
	const line = stderr
		.split("\n")
		.find((candidate) => candidate.startsWith(`[perf-${group}-stats]`));
	return Number(line?.match(new RegExp(`\\b${name}=([0-9]+)`))?.[1] ?? Number.NaN);
}

describe("production builds with recorded call targets", { timeout: 900_000 }, () => {
	let directory: string;
	const runs = new Map<string, SpawnSyncReturns<string>>();

	function build(label: string, feedback: ReadonlyArray<string>) {
		const artifact = join(directory, label);
		invokeCli(
			directory,
			["build", "main.js", "--production", ...feedback, "--artifact", artifact],
			{ ...cleanTestEnvironment(), MAL_PERF_STATS: "1" },
		);
		const binary = join(artifact, "bin", readdirSync(join(artifact, "bin"))[0]!);
		for (const args of [["check"], []]) {
			const result = spawnSync(binary, args, {
				encoding: "utf8",
				env: { ...process.env, MAL_PERF_STATS: "1" },
			});
			expect(result.status, result.stderr).toBe(0);
			runs.set([label, ...args].join(" "), result);
		}
	}

	beforeAll(() => {
		directory = mkdtempSync(join(tmpdir(), "maligator-feedback-targets-"));
		writeFileSync(join(directory, "package.json"), '{ "private": true }\n');
		writeFileSync(join(directory, "main.js"), SOURCE);
		invokeCli(directory, ["run", "main.js", "--feedback", "app.feedback.json"]);
		build("static", []);
		build("recorded", ["--feedback", "app.feedback.json"]);
	}, 900_000);

	afterAll(() => rmSync(directory, { recursive: true, force: true }));

	it("behaves as Node does for other closures, a reassigned method and other callees", () => {
		const expected = execFileSync(
			process.execPath,
			[join(directory, "main.js"), "check"],
			{
				encoding: "utf8",
			},
		);
		expect(runs.get("recorded check")!.stdout).toBe(expected);
	});

	it("enters the recorded targets directly and calls others generically", () => {
		const recorded = runs.get("recorded check")!.stderr;
		const unguarded = runs.get("static check")!.stderr;
		// Five of `run`'s calls have a recorded target and run every round. `bump` and
		// `scale` enter a body entry; `settings.get` has typed entries and `settings.set`
		// reads `arguments`, so they enter the ordinary entry.
		expect(
			perfCounter(unguarded, "probes") - perfCounter(recorded, "probes"),
		).toBeGreaterThanOrEqual(5 * ROUNDS);
		expect(
			perfCounter(recorded, "body_entry_calls") -
				perfCounter(unguarded, "body_entry_calls"),
		).toBeGreaterThanOrEqual(3 * ROUNDS);
		expect(perfCounter(recorded, "guarded_call_misses")).toBeGreaterThan(0);
	});

	it("drops the Map method guess at a site the recording saw call a source function", () => {
		expect(
			perfCounter(runs.get("static")!.stderr, "direct_fallbacks", "map") -
				perfCounter(runs.get("recorded")!.stderr, "direct_fallbacks", "map"),
		).toBeGreaterThanOrEqual(ROUNDS);
	});

	it("never misses a guard when the program runs as it was recorded", () => {
		expect(perfCounter(runs.get("recorded")!.stderr, "guarded_call_misses")).toBe(0);
	});
});
