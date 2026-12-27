import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { ResidentBodies } from "../../src/compiler/frontend/resident.ts";
import { BuildSession, buildWithCandidate } from "../../src/driver/build.ts";
import type { BuildOptions } from "../../src/driver/build.ts";
import { JobHandler } from "../../src/driver/job.ts";
import * as records from "../../src/driver/resident-record.ts";
import { Trace } from "../../src/driver/trace.ts";
import { prepareRunner, runnerForImage } from "../../src/runtime-pack/runner.ts";
import { buildsNative, preparedPack } from "../poc/support.ts";

// Only so that a test can take the stored versions away.
vi.mock("../../src/driver/resident-record.ts", { spy: true });

const scratch: Array<string> = [];
afterAll(() => {
	for (const directory of scratch) rmSync(directory, { recursive: true, force: true });
});
afterEach(() => {
	vi.resetAllMocks();
	vi.restoreAllMocks();
});

type Files = Readonly<Record<string, string>>;

/** What a build did for the functions of a program. */
interface Work {
	readonly mode: string;
	readonly jobs: number;
	readonly parsed: number;
	readonly reused: number;
	readonly restored: number;
	readonly lowered: number;
	readonly emitted: number;
}

/** A program that the direct frontend compiles in this process, to a portable image. */
class Program {
	readonly #root = mkdtempSync(path.join(tmpdir(), "mal-locality-"));
	readonly #source = path.join(this.#root, "source");
	readonly image = path.join(this.#root, "app.image");
	readonly store = path.join(this.#root, "store");

	constructor(files: Files) {
		scratch.push(this.#root);
		mkdirSync(this.#source);
		this.save({ "package.json": '{ "type": "module" }\n', ...files });
	}

	save(files: Files): void {
		for (const [file, text] of Object.entries(files))
			writeFileSync(path.join(this.#source, file), text);
	}

	async build(
		session?: BuildSession,
		options: Partial<BuildOptions> = {},
	): Promise<{ readonly work: Work; readonly trace: Trace }> {
		const trace = new Trace(true);
		const { mode } = await buildWithCandidate(
			{
				entry: path.join(this.#source, "main.js"),
				output: this.image,
				store: this.store,
				product: "portable",
				persistence: "full",
				schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
				...options,
			},
			trace,
			session,
		);
		const { counters } = trace;
		const bodies = trace.frontend!.report().bodies;
		return {
			trace,
			work: {
				mode,
				jobs: counters.jobs,
				parsed: bodies?.parsedBodies ?? 0,
				reused: bodies?.reusedBodies ?? 0,
				restored: bodies?.restoredBodies ?? 0,
				lowered: counters.lowerings,
				emitted: counters.portableEmissions,
			},
		};
	}

	/** The image that a build without anything from before makes of the same files. */
	async cleanImage(): Promise<Buffer> {
		const output = path.join(this.#root, "clean.image");
		const store = path.join(this.#root, "clean-store");
		rmSync(store, { recursive: true, force: true });
		await this.build(undefined, { output, store });
		return readFileSync(output);
	}
}

/** The directories stay, which a store expects of the ones that it made. */
function evictBlobs({ store }: Program): void {
	const blobs = readdirSync(path.join(store, "blobs"), {
		recursive: true,
		withFileTypes: true,
	});
	for (const entry of blobs)
		if (entry.isFile()) rmSync(path.join(entry.parentPath, entry.name));
}

const LEAVES = 8;
const leaf = (name: string, add: number) =>
	`function ${name}(x) {\n\treturn x.valueOf() + ${add};\n}\n`;
/** Functions that only their own module calls, with what the first and the last of them add. */
const harbour = (first = 1, last = LEAVES) => {
	const names = Array.from({ length: LEAVES }, (_, index) => `berth${index}`);
	const adds = names.map((_, index) =>
		index === 0 ? first : index === LEAVES - 1 ? last : index + 1,
	);
	const sum = names.map((name) => `${name}(x)`).join(" + ");
	return `${names.map((name, index) => leaf(name, adds[index]!)).join("\n")}
export function sum(x) {
	return ${sum};
}
`;
};
const MAIN = `import { sum } from "./harbour.js";
import { depth } from "./depth.js";
console.log(sum(Number(process.argv[2] ?? 1)) + depth(0));
`;
const FILES = {
	"main.js": MAIN,
	"harbour.js": harbour(),
	"depth.js": "export function depth(x) {\n\treturn x;\n}\n",
};
/** One function parsed, lowered and emitted, and the others of its module taken over. */
const ONE_LEAF = { mode: "built", parsed: 1, reused: LEAVES, lowered: 1, emitted: 1 };

/** Runs `use` with a session that outlives a build, or with none, as after a restart. */
async function inMode(
	mode: "watch" | "restart",
	use: (session: BuildSession | undefined) => Promise<void>,
): Promise<void> {
	if (mode === "restart") {
		await use(undefined);
		return;
	}
	const session = new BuildSession();
	try {
		await use(session);
	} finally {
		await session.close();
	}
}

const modes = ["watch", "restart"] as const;

/** Whether the direct frontend takes a program with `text`. */
function accepts(text: string): boolean {
	const names = new NameTable(0);
	return !(parseProgram(text, { goal: "module", names }) instanceof Rejection);
}

describe("an edit of one private function", () => {
	test.each(modes)("parses, lowers and emits that one (%s)", (mode) =>
		inMode(mode, async (session) => {
			const program = new Program(FILES);
			await program.build(session);
			for (const add of [10, 20]) {
				program.save({ "harbour.js": harbour(add) });
				const { work } = await program.build(session);
				expect(work).toMatchObject(ONE_LEAF);
				expect(readFileSync(program.image)).toEqual(await program.cleanImage());
			}
		}),
	);

	test("reads the store for a module once in a session", () =>
		inMode("watch", async (session) => {
			const program = new Program(FILES);
			await program.build(session);
			const restored: Array<number> = [];
			for (const add of [10, 20, 30]) {
				program.save({ "harbour.js": harbour(add) });
				restored.push((await program.build(session)).work.restored);
			}
			expect(restored).toEqual([LEAVES + 1, 0, 0]);
		}));

	test("goes on from the last version without an error", () =>
		inMode("watch", async (session) => {
			const program = new Program(FILES);
			await program.build(session);
			const image = readFileSync(program.image);
			program.save({ "harbour.js": `${harbour(10)}let` });
			await expect(program.build(session)).rejects.toThrow();
			expect(readFileSync(program.image)).toEqual(image);
			program.save({ "harbour.js": harbour(10) });
			expect((await program.build(session)).work).toMatchObject(ONE_LEAF);
			expect(readFileSync(program.image)).toEqual(await program.cleanImage());
		}));
});

describe("an edit that breaks a function which it doesn't touch", () => {
	const buoy = (field: string) => `class Buoy {
	${field}
	read() {
		return this.#light;
	}
}
console.log(new Buoy().read());
`;

	test.skipIf(!accepts(buoy("#light = 1;"))).each(modes)(
		"fails the build if a method uses a private name that is gone (%s)",
		(mode) =>
			inMode(mode, async (session) => {
				const program = new Program({ "main.js": buoy("#light = 1;") });
				await program.build(session);
				const image = readFileSync(program.image);
				program.save({ "main.js": buoy("light = 1;") });
				await expect(program.build(session)).rejects.toMatchObject({
					diagnostics: [{ earlyError: { name: "SyntaxError" } }],
				});
				expect(readFileSync(program.image)).toEqual(image);
			}),
	);
});

describe("a restart without an edit", () => {
	test("starts no worker and reads no bodies", async () => {
		const program = new Program(FILES);
		await program.build();
		const { work, trace } = await program.build(undefined, {
			schedule: { helpers: 2, coordinatorCompiles: true, spawn: "eager" },
		});
		expect(work).toMatchObject({ mode: "unchanged", jobs: 0, parsed: 0 });
		expect(trace.counters.workerLaunches).toBe(0);
		expect(trace.counters.bodyOpens).toBe(0);
		expect(records.decodeResident).not.toHaveBeenCalled();
	});
});

describe("the store", () => {
	test("gets the bodies of the application's own modules", async () => {
		const main = `import { join } from "node:path";
import note from "./note.txt" with { type: "text" };
console.log(join("a", note));
`;
		await new Program({ "main.js": main, "note.txt": "buoy" }).build();
		const { calls } = vi.mocked(records.encodeResident).mock;
		expect(calls.map(([module]) => module.text)).toEqual([main]);
	});

	test("gets no bodies of a build that keeps nothing", async () => {
		await new Program(FILES).build(undefined, { persistence: "off" });
		expect(records.encodeResident).not.toHaveBeenCalled();
	});
});

describe("a build that was given up for a newer edit", () => {
	/** Edits a function while the build of another edit runs, and builds that too. */
	async function overtaken(): Promise<{
		readonly image: Buffer;
		readonly clean: Buffer;
	}> {
		const program = new Program(FILES);
		const session = new BuildSession();
		try {
			await program.build(session);
			const image = readFileSync(program.image);
			program.save({ "harbour.js": harbour(3) });
			const handle = Reflect.get(JobHandler.prototype, "handle") as JobHandler["handle"];
			const overtake = vi.spyOn(JobHandler.prototype, "handle");
			overtake.mockImplementation(function (this: JobHandler, ...job) {
				const reply = handle.apply(this, job);
				program.save({ "harbour.js": harbour(1, 9) });
				session.notify([]);
				return reply;
			});
			await expect(program.build(session)).rejects.toThrow();
			overtake.mockRestore();
			expect(readFileSync(program.image)).toEqual(image);
			await program.build(session);
			const after = readFileSync(program.image);
			return { image: after, clean: await program.cleanImage() };
		} finally {
			await session.close();
		}
	}

	test("leaves nothing of itself in the next one", async () => {
		const { image, clean } = await overtaken();
		expect(image).toEqual(clean);
	});

	test("would, if the next one didn't compare the text", async () => {
		vi.spyOn(ResidentBodies.prototype, "isSame").mockReturnValue(true);
		const { image, clean } = await overtaken();
		expect(image).not.toEqual(clean);
	});
});

describe("with helpers", () => {
	const HELPERS = { helpers: 2, coordinatorCompiles: false, spawn: "eager" } as const;

	/** Three edits in a session whose jobs go to whichever helper `options` give them to. */
	async function edits(
		options: Partial<BuildOptions>,
		afterwards: (program: Program) => void = () => {},
	): Promise<ReadonlyArray<Work>> {
		const program = new Program(FILES);
		const session = new BuildSession();
		try {
			const built = [await program.build(session, { schedule: HELPERS, ...options })];
			afterwards(program);
			for (const [first, last] of [
				[10, 8],
				[10, 80],
				[20, 80],
			]) {
				program.save({ "harbour.js": harbour(first, last) });
				built.push(await program.build(session, { schedule: HELPERS, ...options }));
				expect(readFileSync(program.image)).toEqual(await program.cleanImage());
			}
			return built.map(({ work }) => work);
		} finally {
			await session.close();
		}
	}

	const SCHEDULES: ReadonlyArray<readonly [string, Partial<BuildOptions>]> = [
		["on whichever gets its job (order 1)", { perturb: 1 }],
		["on whichever gets its job (order 5)", { perturb: 5 }],
		["after one of them was lost", { fault: "kill-worker" }],
	];
	test.each(SCHEDULES)("an edit parses one function %s", async (_, options) => {
		const [, ...built] = await edits(options);
		for (const work of built) expect(work).toMatchObject(ONE_LEAF);
	});

	test("an edit parses all of them where none has a version and nothing is stored", async () => {
		const [, first] = await edits({ perturb: 1 }, evictBlobs);
		expect(first).toMatchObject({
			mode: "built",
			parsed: LEAVES + 1,
			reused: 0,
			emitted: 1,
		});
	});
});

describe.skipIf(!buildsNative)("a program that is edited step by step", () => {
	let runners: ReturnType<typeof prepareRunner>;
	beforeAll(() => {
		runners = prepareRunner(preparedPack());
	}, 30 * 60_000);

	function output(program: Program): string {
		const image = readFileSync(program.image);
		const result = spawnSync(runnerForImage(runners, image), [program.image], {
			encoding: "utf8",
		});
		if (result.status !== 0) throw new Error(result.stderr);
		return result.stdout.trim();
	}

	const nested = (outside: number, name: string, inside: number) =>
		`function outer() {
	const x = ${outside};
	{
		const ${name} = ${inside};
		return function read() {
			return x;
		};
	}
}
console.log(outer()());
`;
	const withDefault = (last: string) =>
		`let x = 1;
function f(read = () => x${last}) {
	var x = 2;
	return read();
}
console.log(f());
`;
	const withBraces = (last: string) =>
		withDefault(last).replace("() => x", "() => {\n\treturn x;\n}");

	test.each(
		modes.flatMap((mode) =>
			(
				[
					[
						"a name that a nearer declaration takes",
						[nested(1, "y", 1), nested(1, "x", 1), nested(2, "x", 1), nested(2, "x", 3)],
						["1", "1", "1", "3"],
					],
					[
						"a parameter that takes the name of a default's outer one",
						[withDefault(""), withDefault(", x"), withDefault(", x = 3")],
						["1", "undefined", "3"],
					],
					[
						"that parameter, with a function that can be taken over",
						[withBraces(""), withBraces(", x"), withBraces(", x = 3")],
						["1", "undefined", "3"],
					],
				] as const
			).map(([edit, versions, outputs]) => ({ mode, edit, versions, outputs })),
		),
	)("prints what each version says: $edit ($mode)", ({ mode, versions, outputs }) =>
		inMode(mode, async (session) => {
			const program = new Program({ "main.js": versions[0] });
			const printed: Array<string> = [];
			for (const version of versions) {
				program.save({ "main.js": version });
				await program.build(session);
				printed.push(output(program));
			}
			expect(printed).toEqual(outputs);
		}),
	);
});
