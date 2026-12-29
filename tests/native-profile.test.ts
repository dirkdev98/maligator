import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";
import {
	formatProfile,
	INSTRUMENTATION_ARGUMENTS,
	instrumentedFunctions,
	parseProfile,
	profileFit,
	withoutUnreachedFunctions,
	withRunsOfEveryShape,
	withUnreachedFunctions,
} from "../src/native-profile.ts";
import type { ProfiledFunction } from "../src/native-profile.ts";
import { verifyElfObjects } from "../src/runtime-pack/elf-objects.ts";
import { verifyMachObjects } from "../src/runtime-pack/mach-objects.ts";
import { hostTarget } from "./poc/support.ts";

const clang = process.env.CC ?? "clang";
const buildsPacks = hostTarget !== undefined;

let directory: string;

beforeEach(() => {
	directory = mkdtempSync(path.join(os.tmpdir(), "maligator-profile-test-"));
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

const LAMP = `
static int dim(int level) { return level > 3 ? 3 : level; }
int lamp(int level) { return level < 0 ? 0 : dim(level); }
int spare(int level) { while (level > 9) level -= 9; return level; }
`;

function compile(
	source: string,
	args: ReadonlyArray<string>,
	outputDirectory = directory,
): string {
	const file = path.join(outputDirectory, "lamp.c");
	const output = path.join(outputDirectory, "lamp.out");
	writeFileSync(file, source);
	execFileSync(clang, ["-O2", ...args, file, "-o", output]);
	return output;
}

function compiledFunctions(
	source: string,
	outputDirectory = directory,
): Array<ProfiledFunction> {
	return instrumentedFunctions(
		readFileSync(compile(source, INSTRUMENTATION_ARGUMENTS, outputDirectory), "utf8"),
	);
}

function named(functions: ReadonlyArray<ProfiledFunction>, name: string) {
	return functions.filter((entry) => entry.name === name);
}

function reach(functions: ReadonlyArray<ProfiledFunction>) {
	return functions.map((entry) => ({
		...entry,
		counters: entry.counters.map(() => "5"),
	}));
}

test.runIf(buildsPacks)(
	"identifies functions as the counts a program writes do",
	{ timeout: 60_000 },
	() => {
		const main = `${LAMP}int main(void) { return lamp(2) + spare(12) == 5 ? 0 : 1; }`;
		const program = compile(main, ["-fprofile-instr-generate"]);
		const raw = path.join(directory, "lamp.profraw");
		execFileSync(program, { env: { ...process.env, LLVM_PROFILE_FILE: raw } });
		const major = /version (\d+)/.exec(
			execFileSync(clang, ["--version"], { encoding: "utf8" }),
		)![1];
		const [tool, ...args] =
			process.platform === "darwin"
				? ["xcrun", "llvm-profdata"]
				: [`llvm-profdata-${major}`];
		const text = execFileSync(tool, [...args, "merge", "--text", "-o", "-", raw], {
			encoding: "utf8",
		});
		const identity = ({ name, hash, counters }: ProfiledFunction) =>
			`${name} ${hash} ${counters.length}`;

		expect(parseProfile(text).map(identity).sort()).toEqual(
			compiledFunctions(main).map(identity).sort(),
		);
	},
);

test("a function no training reached is not stale", () => {
	const functions = [
		{ name: "lamp.c:dim", hash: "10", counters: ["0", "0"] },
		{ name: "lamp", hash: "11", counters: ["0", "0"] },
		{ name: "spare", hash: "12", counters: ["0", "0"] },
	];
	const trained = reach(named(functions, "lamp"));
	const profile = withoutUnreachedFunctions(withUnreachedFunctions(trained, functions));

	expect(profile).toEqual(trained);
	expect(profileFit(functions, profile)).toEqual({
		trained: 1,
		unreached: 2,
		stale: [],
	});
});

test("each shape of a function counts the runs of all its shapes", () => {
	const dim = { name: "lamp.c:dim", hash: "7", counters: ["3", "1", "0"] };
	const elsewhere = { name: "lamp.c:dim", hash: "0", counters: ["6"] };
	const unused = { name: "lamp.c:dim", hash: "8", counters: ["0", "0"] };
	const lamp = { name: "lamp", hash: "7", counters: ["9", "9"] };

	expect(withRunsOfEveryShape([dim, elsewhere, unused, lamp])).toEqual([
		{ ...dim, counters: ["9", "3", "0"] },
		{ ...elsewhere, counters: ["9"] },
		unused,
		lamp,
	]);
});

describe.runIf(buildsPacks)("profile fit across control-flow shapes", () => {
	const body = "return level > 3 ? 3 : level;";
	let scratch: string;
	let here: Array<ProfiledFunction>;
	let there: Array<ProfiledFunction>;

	beforeAll(() => {
		scratch = mkdtempSync(path.join(os.tmpdir(), "maligator-profile-shapes-"));
		here = compiledFunctions(LAMP, scratch);
		there = compiledFunctions(LAMP.replace(body, "return level;"), scratch);
	});
	afterAll(() => {
		if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
	});

	test("names the functions whose control flow changed", () => {
		expect(profileFit(there, reach(here))).toEqual({
			trained: 2,
			unreached: 0,
			stale: ["lamp.c:dim"],
		});
	});

	test("a shape that only another target reached is not stale, while a new one is", () => {
		const profile = withoutUnreachedFunctions([
			...withUnreachedFunctions([], here),
			...withUnreachedFunctions(reach(named(there, "lamp.c:dim")), []),
		]);

		expect(profileFit(here, profile).stale).toEqual([]);
		expect(
			profileFit(compiledFunctions(LAMP.replace(body, "while (level) level--;")), profile)
				.stale,
		).toEqual(["lamp.c:dim"]);
	});
});

test("reads back the profile it writes", () => {
	const functions = [
		{ name: "lamp.c:dim", hash: "18446744073709551615", counters: ["7", "0"] },
		{ name: "lamp", hash: "24", counters: ["1"] },
	];
	expect(parseProfile(formatProfile(functions))).toEqual(functions);
});

test("rejects a profile whose counts are cut off", () => {
	const text = formatProfile([{ name: "lamp", hash: "24", counters: ["1", "2"] }]);
	expect(() => parseProfile(text.replace("\n2\n", "\n"))).toThrow(
		"unexpected record for lamp",
	);
});

test.runIf(buildsPacks)("only a training pack may hold instrumented code", () => {
	const object = compile(LAMP, ["-fprofile-instr-generate", "-c"]);
	const verify = (instrumented: boolean) =>
		hostTarget === "aarch64-apple-darwin"
			? verifyMachObjects(object, instrumented)
			: verifyElfObjects(object, hostTarget!, instrumented);

	expect(() => verify(false)).toThrow("profile instrumentation is unsupported");
	expect(verify(true)).toBe(1);
});
