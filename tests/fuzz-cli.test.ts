import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { familyNames, generate } from "../scripts/fuzz/generator.ts";
import type { Program } from "../scripts/fuzz/generator.ts";
import { writeProgram } from "../scripts/fuzz/program.ts";
import { classify } from "../scripts/fuzz/runner.ts";
import type { CaseResult } from "../scripts/fuzz/runner.ts";
import { shrink } from "../scripts/fuzz/shrink.ts";
import { loadBuildConfig } from "../src/build-config.ts";

const representatives = new Map<string, number>();
for (let i = 1; representatives.size < familyNames.length && i <= 1024; i++) {
	const seed = Math.imul(i, 2654435761) >>> 0;
	const { family } = generate(seed);
	if (!representatives.has(family)) representatives.set(family, seed);
}
const seeds = [...representatives.values()];

function execute(program: Program, args: Array<string> = []) {
	const cwd = mkdtempSync(join(tmpdir(), "maligator-fuzz-test-"));
	try {
		writeProgram(program, cwd);
		const child = spawnSync(process.execPath, ["case.mjs", ...args], {
			cwd,
			encoding: "utf8",
			timeout: 2000,
		});
		expect(child.status, child.error?.message ?? child.stderr).toBe(0);
		return child;
	} finally {
		rmSync(cwd, { force: true, recursive: true });
	}
}

function runNode(program: Program) {
	return execute(program).stdout;
}

function measure(program: Program) {
	return execute(program, ["measure", "64", "128"]);
}

function utf16(text: string) {
	return text
		.split("")
		.map((c) => c.charCodeAt(0).toString(16).padStart(4, "0"))
		.join("");
}

it("exports a reduced eval and Intl program with the policy needed to build it", () => {
	const seed = 2431568747;
	const original = generate(seed);
	const recipe = [...original.choices].fill(0, original.fixedChoices);
	const cwd = mkdtempSync(join(tmpdir(), "maligator-fuzz-export-"));
	try {
		const directory = join(cwd, "reduced");
		execFileSync(process.execPath, [
			"scripts/fuzz.ts",
			"--seed",
			String(seed),
			"--recipe",
			recipe.join(","),
			"--directory",
			directory,
		]);
		expect(loadBuildConfig(undefined, directory).engine).toMatchObject({
			primordials: "mutable",
			eval: true,
			intl: { enabled: true },
		});
		const output = execFileSync(process.execPath, ["case.mjs", "measure", "64", "128"], {
			cwd: directory,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		expect(output).toContain(`before.result=utf16:${utf16("2")}\n`);
		expect(output).toContain(`after.result=utf16:${utf16("13")}\n`);
	} finally {
		rmSync(cwd, { force: true, recursive: true });
	}
});

function observations(program: Program, node: string, production = node): CaseResult {
	const reference = { status: "success", runs: 2, output: node } as const;
	return classify(program, {
		node: reference,
		interpreted: reference,
		development: reference,
		production: { ...reference, output: production },
	});
}

it.each(seeds)(
	"prints the same complete program from seed %i or its recorded choices",
	(seed) => {
		const program = generate(seed);
		for (const args of [[], ["--recipe", program.choices.join(",")]]) {
			const printed = execFileSync(
				process.execPath,
				["scripts/fuzz.ts", "--seed", String(seed), ...args],
				{ encoding: "utf8" },
			);
			if (program.files)
				expect(JSON.parse(printed)).toEqual({
					"case.mjs": program.source,
					...program.files,
				});
			else expect(printed).toBe(program.source);
		}
	},
);

it("repeats the ordinary and amplified Node observations for every family", () => {
	const covered = new Set<string>();
	for (const seed of seeds) {
		const program = generate(seed);
		const sample = () => {
			const { stdout, stderr } = measure(program);
			expect(stderr).toMatch(/^fuzz-time before 64 [\d.e+-]+$/m);
			expect(stderr).toMatch(/^fuzz-time after 128 [\d.e+-]+$/m);
			return {
				output: stdout,
				hotOutput: stderr.replace(/^fuzz-time .*\n/gm, ""),
				status: "success",
				runs: 2,
			} as const;
		};
		const first = sample();
		expect(program.transitionKind).toBeTruthy();
		expect(
			classify(program, {
				node: first,
				production: sample(),
				interpreted: first,
				development: first,
			}).verdict,
		).toBe("agreement");
		covered.add(program.family);
	}
	expect(covered).toEqual(new Set(familyNames));
});

it("retains successful RegExp tests when the final global match misses", () => {
	const output = runNode(generate(330677027));
	const hits = (phase: string) =>
		Number(new RegExp(`^${phase}\\.matches=number:(\\d+)$`, "m").exec(output)?.[1]);
	expect(output).toContain("after.result=boolean:false\n");
	expect(hits("after")).toBeGreaterThan(hits("before"));
});

it("reduces a surrogate pair disagreement while retaining its observation on replay", async () => {
	const seed = 4062971958;
	const original = generate(seed);
	const planted = (program: Program) => {
		const output = runNode(program);
		const pair = "after.result=utf16:d83dde80\n";
		const changed = output.includes(pair)
			? output.replace(pair, "after.result=utf16:fffd\n")
			: output.replace(/^before.result=.*$/m, "before.result=undefined:undefined");
		return observations(program, output, changed);
	};
	const originalVerdict = planted(original);
	const reduced = await shrink(seed, original, originalVerdict, (p) =>
		Promise.resolve(planted(p)),
	);
	expect(reduced.program.source.length).toBeLessThan(original.source.length);
	expect(reduced.result.observation).toBe("after.result");
	const replay = generate(seed, reduced.program.choices);
	expect(runNode(replay)).toContain("after.result=utf16:d83dde80\n");
	expect(planted(replay).signature).toBe(originalVerdict.signature);
});

it("preserves the original map observations while timing both phases on the same map", () => {
	const program = generate(2595383427, [8, 2, 0, 0, 0]);
	const measured = measure(program);
	expect(measured.stdout).toBe(runNode(program));
	expect(measured.stdout).toContain("after.mapped=number:9\n");
	expect(measured.stderr).toContain("after.mapped=number:193\n");
});

it("restores the original push after a timed scenario", () => {
	const program = generate(2616082615);
	const measured = measure({
		...program,
		source: `const originalPush = Array.prototype.push;\n${program.source}\nconsole.log(Array.prototype.push === originalPush);`,
	});
	expect(measured.stdout).toContain("before.first=number:1\n");
	expect(measured.stdout).toContain("after.first=number:2\n");
	expect(measured.stdout.trimEnd().split("\n").at(-1)).toBe("true");
	expect(measured.stderr).toContain("before.first=number:1\n");
});

it("reduces a JSON indentation disagreement to a replayable recipe", async () => {
	const seed = 11444366;
	const original = generate(seed);
	const planted = (program: Program) => {
		const output = runNode(program);
		const observed = output.match(/^after\.result=utf16:.*$/m)?.[0];
		const changed = observed?.includes("000a")
			? output.replace(observed, "after.result=utf16:007b007d")
			: output;
		return observations(program, output, changed);
	};
	const mismatch = planted(original);
	const reduced = await shrink(seed, original, mismatch, (p) =>
		Promise.resolve(planted(p)),
	);
	expect(reduced.program.source.length).toBeLessThan(original.source.length);
	expect(mismatch.observation).toBe("after.result");
	expect(planted(generate(seed, reduced.program.choices)).signature).toBe(
		mismatch.signature,
	);
});

it("waits for the losing promise and records both settlements after a race", () => {
	const sample = measure(generate(126730397));
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(
			`after.order=utf16:${utf16("get,chain,micro,delay,right,resolve,done,left")}\n`,
		);
		expect(output).toContain(`after.settled=utf16:${utf16("ok:11,ok:12")}\n`);
		expect(output).toContain("after.result=number:12\n");
	}
});

it("loads both Node built-ins in a combined single-file program", () => {
	const sample = measure(generate(3893888496, [56, 24, 23, 3, 4, 1, 4, 3, 1]));
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`after.left.result=utf16:${utf16("'two words'")}\n`);
		expect(output).toContain(`after.right.result=utf16:${utf16(".js")}\n`);
	}
});

it("reduces a shared Buffer write while retaining the changed backing bytes on replay", async () => {
	const seed = 3702554841;
	const original = generate(seed);
	const planted = (program: Program) => {
		const output = runNode(program);
		const backing = `after.backing=utf16:${utf16("2109fedc042c")}\n`;
		return observations(
			program,
			output,
			output.replace(backing, "after.backing=utf16:\n"),
		);
	};
	const mismatch = planted(original);
	expect(mismatch.observation).toBe("after.backing");
	const reduced = await shrink(seed, original, mismatch, (p) =>
		Promise.resolve(planted(p)),
	);
	expect(reduced.program.source.length).toBeLessThan(original.source.length);
	expect(planted(generate(seed, reduced.program.choices)).signature).toBe(
		mismatch.signature,
	);
});

it("changes the module binding while the paired async generator keeps its input", () => {
	const program = generate(3931979435);
	const measured = measure(program);
	for (const output of [measured.stdout, measured.stderr]) {
		expect(output).toContain("before.left.result=number:7\n");
		expect(output).toContain("after.left.result=number:-7\n");
		expect(output).toContain("before.right.result=number:4\n");
		expect(output).toContain("after.right.result=number:4\n");
	}
});

it("reduces a module graph while preserving a disagreement that depends on its JSON input", async () => {
	const seed = 1063501081;
	const original = generate(seed);
	const planted = (program: Program) => {
		const output = runNode(program);
		return observations(
			program,
			output,
			output.replace("after.live=number:14", "after.live=number:-1"),
		);
	};
	const mismatch = planted(original);
	const reduced = await shrink(seed, original, mismatch, (p) =>
		Promise.resolve(planted(p)),
	);
	const replay = generate(seed, reduced.program.choices);
	expect(Object.keys(replay.files!).length).toBeLessThan(
		Object.keys(original.files!).length,
	);
	expect(planted(replay).signature).toBe(mismatch.signature);
});

it("replays a reduced case in which deleting a mapped argument detaches the parameter", async () => {
	const seed = 811945267;
	const original = generate(seed);
	const planted = (program: Program) => {
		const output = runNode(program);
		const detached =
			output.includes("before.throughParameter=number:13\n") &&
			output.includes("after.own=boolean:false\n");
		return observations(
			program,
			output,
			detached
				? output.replace(
						"after.throughParameter=undefined:undefined",
						"after.throughParameter=number:13",
					)
				: output,
		);
	};
	const mismatch = planted(original);
	expect(mismatch.observation).toBe("after.throughParameter");
	const reduced = await shrink(seed, original, mismatch, (p) =>
		Promise.resolve(planted(p)),
	);
	expect(reduced.program.choices).not.toEqual(original.choices);
	expect(planted(generate(seed, reduced.program.choices)).signature).toBe(
		mismatch.signature,
	);
});

it("loads both CommonJS helpers while changing the left mapped argument", () => {
	const measured = measure(generate(1571884430));
	for (const output of [measured.stdout, measured.stderr]) {
		expect(output).toContain("before.left.parameter=number:2\n");
		expect(output).toContain("after.left.parameter=number:7\n");
		expect(output).toContain(`after.right.result=utf16:${utf16("undefined")}\n`);
	}
});

it("observes every object after the in-memory pipeline finishes in both workloads", () => {
	const measured = measure(generate(1552583898));
	for (const output of [measured.stdout, measured.stderr]) {
		expect(output).toContain("after.chunks=number:3\n");
		expect(output).toContain(`after.result=utf16:${utf16("0|x|false")}\n`);
	}
});

it("reduces a delegated return while preserving the yield from its finally block", async () => {
	const seed = 1940249191;
	const original = generate(seed);
	const planted = (program: Program) => {
		const output = runNode(program);
		const yielded = `after.result=utf16:${utf16("yield=8,return=")}`;
		return observations(
			program,
			output,
			output.replace(yielded, `after.result=utf16:${utf16("return=")}`),
		);
	};
	const mismatch = planted(original);
	expect(mismatch.observation).toBe("after.result");
	const reduced = await shrink(seed, original, mismatch, (p) =>
		Promise.resolve(planted(p)),
	);
	const replay = generate(seed, reduced.program.choices);
	expect(replay.source.length).toBeLessThan(original.source.length);
	expect(planted(replay).signature).toBe(mismatch.signature);
});

it("observes descriptor conversion order before any property is installed", () => {
	const sample = measure(generate(4056806069));
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`after.descriptorReads=utf16:${utf16("1020b0")}\n`);
		expect(output).toContain(`after.result=utf16:${utf16("1,2,b")}\n`);
	}
});

it.each([
	[2622658170, 5, "try,catch,finally", "undefined:undefined"],
	[2105892559, 3, "try,catch,finally,outer", "boolean:true"],
	[2466489956, 6, "try,catch,finally,outer", "boolean:false"],
] as const)(
	"preserves the completion and error identity through finally (seed %i)",
	(seed, result, trace, sameError) => {
		const sample = measure(generate(seed));
		expect(sample.stderr).toContain("after.caught=number:128\n");
		for (const output of [sample.stdout, sample.stderr]) {
			expect(output).toContain(`before.trace=utf16:${utf16("try,finally")}\n`);
			expect(output).toContain(`before.result=number:1\n`);
			expect(output).toContain(`after.result=number:${result}\n`);
			expect(output).toContain(`after.trace=utf16:${utf16(trace)}\n`);
			expect(output).toContain(`after.sameError=${sameError}\n`);
		}
	},
);

it.each([
	[395518606, 2, 3, 10],
	[2685448064, 4, 10, 17],
	[3983054745, 8, 80, 82],
])(
	"reads each receiver after a field moves to the end of its key order (seed %i)",
	(seed, width, before, after) => {
		const sample = measure(generate(seed));
		for (const output of [sample.stdout, sample.stderr]) {
			expect(output).toContain(`before.records=number:${width}\n`);
			expect(output).toContain(`before.result=number:${before}\n`);
			expect(output).toContain(`after.result=number:${after}\n`);
			expect(output).toContain(`after.keys=utf16:${utf16("bias,factor,score,value")}\n`);
		}
	},
);

it("sums every record after a warm single-layout site starts seeing eight layouts", () => {
	const sample = measure(generate(535203442));
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain("before.records=number:1\n");
		expect(output).toContain("before.result=number:2\n");
		expect(output).toContain("after.records=number:8\n");
		expect(output).toContain("after.result=number:49\n");
	}
});

it.each([
	[56502658, 13, "a,value,c"],
	[3524746245, -2147483636, "a,b,value,c"],
	[3104502572, 17, "a,b,value,c"],
])(
	"reads own and inherited fields after a record or its prototype turns into a dictionary (seed %i)",
	(seed, result, keys) => {
		const sample = measure(generate(seed));
		for (const output of [sample.stdout, sample.stderr]) {
			expect(output).toContain("before.result=number:13\n");
			expect(output).toContain(`after.result=number:${result}\n`);
			expect(output).toContain(`after.keys=utf16:${utf16(keys)}\n`);
		}
	},
);

it("keeps insertion order when deleting from a record grown to 52 properties", () => {
	const sample = measure(generate(194233041));
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain("after.result=number:13\n");
		expect(output).toContain(
			`after.keys=utf16:${utf16("a,b,value,c,extra0,extra1,extra2,extra4,")}`,
		);
	}
});
