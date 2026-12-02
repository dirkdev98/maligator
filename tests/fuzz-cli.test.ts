import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { batch, batchSucceeded, discoveryCase } from "../scripts/fuzz/batch.ts";
import { familyNames, generate } from "../scripts/fuzz/generator.ts";
import type { Program } from "../scripts/fuzz/generator.ts";
import { writeProgram } from "../scripts/fuzz/program.ts";
import { classify, compare, FuzzDeadlineError } from "../scripts/fuzz/runner.ts";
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

function execute(program: Program, args: Array<string> = [], temporaryRoot?: string) {
	const cwd = mkdtempSync(join(tmpdir(), "maligator-fuzz-test-"));
	try {
		writeProgram(program, cwd);
		const child = spawnSync(process.execPath, ["case.mjs", ...args], {
			cwd,
			env: temporaryRoot
				? {
						...process.env,
						TMPDIR: temporaryRoot,
						TMP: temporaryRoot,
						TEMP: temporaryRoot,
					}
				: process.env,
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
	const seed = 1373736335;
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
	const output = runNode(generate(91588799));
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
	const program = generate(2056866302);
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
	const seed = 1508323100;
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
	const sample = measure(generate(1756503990));
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(
			`after.order=utf16:${utf16("get,chain,micro,delay,right,resolve,done,left")}\n`,
		);
		expect(output).toContain(`after.settled=utf16:${utf16("ok:11,ok:12")}\n`);
		expect(output).toContain("after.result=number:12\n");
	}
});

it("loads both Node built-ins in a combined single-file program", () => {
	const sample = measure(generate(2331951016, [66, 24, 23, 3, 4, 1, 4, 3, 1]));
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`after.left.result=utf16:${utf16("'two words'")}\n`);
		expect(output).toContain(`after.right.result=utf16:${utf16(".js")}\n`);
	}
});

it("reduces a shared Buffer write while retaining the changed backing bytes on replay", async () => {
	const seed = 2307249043;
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
	const program = generate(3992172193, [66, 18, 17, 4, 4, 0, 1, 1, 1, 2, 2, 0, 3, 1, 0]);
	const measured = measure(program);
	for (const output of [measured.stdout, measured.stderr]) {
		expect(output).toContain("before.left.result=number:7\n");
		expect(output).toContain("after.left.result=number:-7\n");
		expect(output).toContain("before.right.result=number:4\n");
		expect(output).toContain("after.right.result=number:4\n");
	}
});

it("reduces a module graph while preserving a disagreement that depends on its JSON input", async () => {
	const seed = 489891341;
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
	const seed = 1515047397;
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
	const measured = measure(generate(1874783856, [66, 36, 36, 0, 3, 0, 0, 1, 1, 1, 2, 1]));
	for (const output of [measured.stdout, measured.stderr]) {
		expect(output).toContain("before.left.parameter=number:2\n");
		expect(output).toContain("after.left.parameter=number:7\n");
		expect(output).toContain(`after.right.result=utf16:${utf16("undefined")}\n`);
	}
});

it("observes every object after the in-memory pipeline finishes in both workloads", () => {
	const measured = measure(generate(2082863000));
	for (const output of [measured.stdout, measured.stderr]) {
		expect(output).toContain("after.chunks=number:3\n");
		expect(output).toContain(`after.result=utf16:${utf16("0|x|false")}\n`);
	}
});

it("reduces a delegated return while preserving the yield from its finally block", async () => {
	const seed = 4046350982;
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
	const sample = measure(generate(1684542187));
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`after.descriptorReads=utf16:${utf16("1020b0")}\n`);
		expect(output).toContain(`after.result=utf16:${utf16("1,2,b")}\n`);
	}
});

it.each([
	[3556606302, 5, "try,catch,finally", "undefined:undefined"],
	[4120019840, 3, "try,catch,finally,outer", "boolean:true"],
	[1847245035, 6, "try,catch,finally,outer", "boolean:false"],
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
	[4018482297, 2, 3, 10],
	[2685448064, 4, 10, 17],
	[509419501, 8, 80, 82],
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
	[920237231, 13, "a,value,c"],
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

it("observes the far index before truncation and the dense entries after refill", () => {
	const sample = measure(generate(647514389));
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain("after.result=number:3098.5\n");
		expect(output).toContain("after.length=number:3\n");
		expect(output).toContain(`after.entries=utf16:${utf16("0=0.5,1=2,2=3")}\n`);
	}
});

it.each([
	[2153812117, "router", "number:30", "number:72"],
	[2783159167, "middleware", "number:3", "number:0"],
	[
		3266958022,
		"template-renderer",
		`utf16:${utf16("fir/1/fir")}`,
		`utf16:${utf16("ash/0/ash")}`,
	],
	[
		144100085,
		"json-pipeline",
		`utf16:${utf16('[{"id":1,"value":2}]')}`,
		`utf16:${utf16('[{"id":2,"value":2},{"id":4,"value":0}]')}`,
	],
	[1818281198, "event-machine", "number:1", "number:5"],
] as const)(
	"changes the result for seed %i when the %s input changes shape",
	(seed, _family, before, after) => {
		const sample = measure(generate(seed));
		for (const output of [sample.stdout, sample.stderr]) {
			expect(output).toContain(`before.result=${before}\n`);
			expect(output).toContain(`after.result=${after}\n`);
		}
	},
);

it.each([
	[
		2355180148,
		`utf16:${utf16("AggregateError:RangeError,TypeError")}`,
		"err:RangeError,err:TypeError",
	],
	[3331184479, "number:2", "ok:11,ok:2,err:TypeError"],
] as const)(
	"waits for every thenable after Promise.any settles (seed %i)",
	(seed, result, settled) => {
		const sample = measure(generate(seed));
		for (const output of [sample.stdout, sample.stderr]) {
			expect(output).toContain(`after.result=${result}\n`);
			expect(output).toContain(`after.settled=utf16:${utf16(settled)}\n`);
			expect(output).toContain("after.visits=number:2\n");
		}
	},
);

it("includes the final transform chunk when async iteration drains the stream", () => {
	const sample = measure(generate(392033577));
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`after.result=utf16:${utf16("0|x|false|end")}\n`);
	}
});

it("observes the same DataView word written in opposite byte orders", () => {
	const sample = measure(generate(1443379180));
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`before.bytes=utf16:${utf16("0,152,186,220,254,0,0,0")}\n`);
		expect(output).toContain(`after.bytes=utf16:${utf16("0,254,220,186,152,0,0,0")}\n`);
	}
});

it.each([
	[739151013, 12, 11, 0x78563412],
	[1972178279, 0, 7, 0x12345678],
])(
	"observes the DataView word and both lengths after growth or transfer (seed %i)",
	(seed, original, view, word) => {
		const sample = measure(generate(seed));
		for (const output of [sample.stdout, sample.stderr]) {
			expect(output).toContain(`after.originalLength=number:${original}\n`);
			expect(output).toContain(`after.length=number:${view}\n`);
			expect(output).toContain(`after.result=number:${word}\n`);
		}
	},
);

it.each([
	[3410551764, "91,-1,-1,20,3,92", "91,20,3,2,2,92"],
	[4185105598, "91,18446744073709551612,18446744073709551612,20,3,92", "91,20,3,2,2,92"],
	[1457683801, "91,3,20,18446744073709551615,2,92", "91,18446744073709551615,2,3,20,92"],
] as const)(
	"observes changes to a BigInt subarray through its backing array (seed %i)",
	(seed, before, after) => {
		const sample = measure(generate(seed));
		for (const output of [sample.stdout, sample.stderr]) {
			expect(output).toContain(`before.backing=utf16:${utf16(before)}\n`);
			expect(output).toContain(`after.backing=utf16:${utf16(after)}\n`);
		}
	},
);

it("starts matchAll at the sticky cursor and leaves the original cursor in place", () => {
	const sample = measure(generate(347257637));
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`after.result=utf16:${utf16('[[2,"b","b",null]]')}\n`);
		expect(output).toContain("after.lastIndex=number:2\n");
	}
});

it("passes named captures and match offsets to the replacement after set subtraction", () => {
	const sample = measure(generate(807944467));
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`before.result=utf16:${utf16("[0:a:2][2:b:-]🚀[5:b:-]")}\n`);
		expect(output).toContain(`after.result=utf16:${utf16("[0:a:2]b🚀b")}\n`);
	}
});

it.each([
	[179527637, 7, -8],
	[1963146571, 16, -14],
])(
	"reads an awaited module's reassigned export through its sibling (seed %i)",
	(seed, before, after) => {
		const sample = measure(generate(seed));
		for (const output of [sample.stdout, sample.stderr]) {
			expect(output).toContain(`before.result=number:${before}\n`);
			expect(output).toContain(`after.result=number:${after}\n`);
			expect(output).toContain("after.cycle=number:-8\n");
			expect(output).toContain("after.sameExport=boolean:true\n");
		}
	},
);

it.each([
	[987224706, "café!"],
	[3566719978, "a\0b🚀"],
] as const)(
	"reads the renamed file and removes its temporary directory (seed %i)",
	(seed, content) => {
		const temporaryRoot = mkdtempSync(join(tmpdir(), "mal-fuzz-files-test-"));
		try {
			const sample = execute(generate(seed), ["measure", "2", "3"], temporaryRoot);
			for (const output of [sample.stdout, sample.stderr]) {
				expect(output).toContain(`after.result=utf16:${utf16(content)}\n`);
				expect(output).toContain(`after.size=number:${Buffer.byteLength(content)}\n`);
				expect(output).toContain(`before.names=utf16:${utf16("middle,z-last")}\n`);
				expect(output).toContain(`after.names=utf16:${utf16("a-first,middle")}\n`);
				expect(output).toContain(`after.remaining=utf16:${utf16("middle")}\n`);
			}
			expect(readdirSync(temporaryRoot)).toEqual([]);
		} finally {
			rmSync(temporaryRoot, { recursive: true, force: true });
		}
	},
);

it.each([
	[
		169507974,
		"long key",
		`utf16:${utf16("96dbf5e0a4c1a818f6bd7c31f2fe1b4c5c9a45d6643a12949e08c56ad608c34f")}`,
	],
	[3184541132, "iteration count", `utf16:${utf16("af6e59283be1f7f44f5b2d92aa5835f2")}`],
	[965643257, "changed byte", "boolean:false"],
] as const)(
	"computes the expected value for seed %i with a %s",
	(seed, _input, result) => {
		const sample = measure(generate(seed));
		for (const output of [sample.stdout, sample.stderr])
			expect(output).toContain(`after.result=${result}\n`);
	},
);

it("receives the complete loopback response after the handler changes status and body", () => {
	const sample = measure(generate(2641096001));
	for (const output of [sample.stdout, sample.stderr]) {
		expect(output).toContain(`before.result=utf16:${utf16("/|ok")}\n`);
		expect(output).toContain(`after.result=utf16:${utf16("/items?q=two|créé")}\n`);
		expect(output).toContain("after.status=number:201\n");
	}
});

it("lists cases outside the batch budget as skipped and preserves incomplete coverage", async () => {
	const directory = mkdtempSync(join(tmpdir(), "maligator-fuzz-budget-"));
	try {
		const report = await batch({
			directory,
			base: "batch-deadline",
			count: 2,
			shard: 0,
			shards: 1,
			minutes: 0,
		});
		expect(report.skipped).toEqual(
			[0, 1].map((i) => `Seed ${discoveryCase("batch-deadline", i).seed}`),
		);
		expect(report.exercised).toBe(0);
		expect(report.complete).toBe(false);
		expect(batchSucceeded(report)).toBe(true);
		expect(batchSucceeded({ ...report, problems: ["Engine timed out"] })).toBe(false);
	} finally {
		rmSync(directory, { force: true, recursive: true });
	}
});

it("distinguishes a truncated execution budget from the engine's own timeout", async () => {
	const program = { ...generate(42), source: "setInterval(() => {}, 1000);" };
	await expect(compare(program, false, Date.now() + 150)).rejects.toBeInstanceOf(
		FuzzDeadlineError,
	);
	const result = await compare(program, false, Date.now() + 60_000);
	expect(result.verdict).toBe("inconclusive");
	expect(result.outcomes.node.status).toBe("infrastructure");
	expect(result.outcomes.node.output).toContain("process timed out");
}, 10_000);
