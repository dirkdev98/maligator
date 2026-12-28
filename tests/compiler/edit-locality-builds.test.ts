import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { ResidentBodies } from "../../src/compiler/frontend/resident.ts";
import { BuildSession, build } from "../../src/driver/build.ts";
import type { BuildOptions } from "../../src/driver/build.ts";
import { JobHandler } from "../../src/driver/job.ts";
import * as records from "../../src/driver/resident-record.ts";
import { Trace } from "../../src/driver/trace.ts";
import { watchBuilds } from "../../src/driver/watch.ts";
import { prepareRunner, runnerForImage } from "../../src/runtime-pack/runner.ts";
import { Store } from "../../src/store/store.ts";
import { buildsNative, preparedPack } from "../poc/support.ts";

// The files of a worker share their modules, so one before this can have loaded what is mocked.
vi.hoisted(() => vi.resetModules());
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
	/** The versions of modules that it left in the store. */
	readonly saved: number;
	readonly unsaved: number;
}

/** An editable program with its own image and store. */
class Program {
	readonly #root = mkdtempSync(path.join(tmpdir(), "mal-locality-"));
	readonly source = path.join(this.#root, "source");
	readonly image = path.join(this.#root, "app.image");
	readonly store = path.join(this.#root, "store");

	constructor(files: Files) {
		scratch.push(this.#root);
		mkdirSync(this.source);
		this.save({ "package.json": '{ "type": "module" }\n', ...files });
	}

	save(files: Files): void {
		for (const [file, text] of Object.entries(files))
			writeFileSync(path.join(this.source, file), text);
	}

	options(options: Partial<BuildOptions> = {}): BuildOptions {
		return {
			entry: path.join(this.source, "main.js"),
			output: this.image,
			store: this.store,
			product: "portable",
			persistence: "full",
			schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
			...options,
		};
	}

	async build(
		session?: BuildSession,
		options: Partial<BuildOptions> = {},
	): Promise<{ readonly work: Work; readonly trace: Trace }> {
		const trace = new Trace(true);
		const { mode } = await build(this.options(options), trace, session);
		// As in a session that nobody edits anything in for a moment.
		session?.settle(true);
		return { trace, work: workOf(mode, trace) };
	}

	/** The image that a build without anything from before makes of the same files. */
	async cleanImage(options: Partial<BuildOptions> = {}): Promise<Buffer> {
		const output = path.join(this.#root, "clean.image");
		const store = path.join(this.#root, "clean-store");
		rmSync(store, { recursive: true, force: true });
		await this.build(undefined, { ...options, output, store });
		return readFileSync(output);
	}
}

function workOf(mode: string, { counters, frontend }: Trace): Work {
	const { bodies } = frontend!.report();
	return {
		mode,
		jobs: counters.jobs,
		parsed: bodies?.parsedBodies ?? 0,
		reused: bodies?.reusedBodies ?? 0,
		restored: bodies?.restoredBodies ?? 0,
		lowered: counters.lowerings,
		emitted: counters.portableEmissions,
		saved: bodies?.savedVersions ?? 0,
		unsaved: bodies?.unsavedVersions ?? 0,
	};
}

/** The keys that the store of a program has versions of modules under. */
function storedVersions({ store }: Program): ReadonlyArray<string> {
	const directory = path.join(store, "records", "bodies");
	return existsSync(directory)
		? readdirSync(directory).map((file) => path.basename(file, ".json"))
		: [];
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

	test.each(modes)("emits nothing in a CommonJS module once it is undone (%s)", (mode) =>
		inMode(mode, async (session) => {
			const sounding = (add: number) => `${leaf("sound", add)}exports.sound = sound;\n`;
			const program = new Program({
				"main.js": 'import { sound } from "./depth.cjs";\nconsole.log(sound(1));\n',
				"depth.cjs": sounding(1),
			});
			await program.build(session);
			const image = readFileSync(program.image);
			const emitted: Array<number> = [];
			for (const add of [2, 1]) {
				program.save({ "depth.cjs": sounding(add) });
				emitted.push((await program.build(session)).work.emitted);
			}
			expect(emitted).toEqual([1, 0]);
			expect(readFileSync(program.image)).toEqual(image);
		}),
	);

	test.each(modes)(
		"gives a clean build's image once a new name comes first (%s)",
		(mode) =>
			inMode(mode, async (session) => {
				const program = new Program(FILES);
				await program.build(session);
				for (const [file, first] of [
					["harbour.js", "const quay = () => berth0(4);\nexport const tide = quay();\n"],
					["main.js", "const quay = () => sum(4);\nconsole.log(quay());\n"],
				] as const) {
					program.save({ [file]: first + FILES[file] });
					await program.build(session);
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

describe("an edit in a TypeScript module", () => {
	const typed = `interface Berth {
	size: number;
}
function wide<T extends Berth>(berth: T, least: number = 4): boolean {
	return (berth as Berth).size.valueOf() > least;
}
type Side = "port" | "starboard";
function side(size: number): Side {
	return size.valueOf() > 8 ? "port" : "starboard";
}
export function assign(size: number): Side | boolean {
	return wide<Berth>({ size }) && side(size);
}
`;
	const files = {
		"main.js":
			'import { assign } from "./berths.ts";\nconsole.log(assign(Number(process.argv[2] ?? 9)));\n',
		"berths.ts": typed,
	};

	test.each(modes)("parses, lowers and emits only the function it is in (%s)", (mode) =>
		inMode(mode, async (session) => {
			const program = new Program(files);
			await program.build(session);
			for (const least of [40, 50]) {
				program.save({ "berths.ts": typed.replace("> 8", `> ${least}`) });
				const { work } = await program.build(session);
				expect(work).toMatchObject({ parsed: 1, reused: 2, lowered: 1, emitted: 1 });
				expect(readFileSync(program.image)).toEqual(await program.cleanImage());
			}
		}),
	);

	test.each(
		modes.flatMap((mode) =>
			(
				[
					["a member of an interface", "size: number;", "size: number | bigint;", 0],
					["the annotation of a parameter", "least: number", "least: bigint", 1],
				] as const
			).map(([edit, type, other, parsed]) => ({ mode, edit, type, other, parsed })),
		),
	)("lowers and emits nothing for $edit ($mode)", ({ mode, type, other, parsed }) =>
		inMode(mode, async (session) => {
			const program = new Program(files);
			await program.build(session);
			const image = readFileSync(program.image);
			program.save({ "berths.ts": typed.replace(type, other) });
			const { work } = await program.build(session);
			expect(work).toMatchObject({
				parsed,
				reused: 3 - parsed,
				lowered: 0,
				emitted: 0,
			});
			expect(readFileSync(program.image)).toEqual(image);
		}),
	);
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

	test.each(modes)(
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

describe("a build that is given the goals of its scripts", () => {
	test.each(modes)("edits a file as the goal that it was found to have (%s)", (mode) =>
		inMode(mode, async (session) => {
			// The package says CommonJS, which such a build has none of.
			const program = new Program({
				"package.json": '{ "type": "commonjs" }\n',
				"main.mjs": 'import { count } from "./count.js";\nconsole.log(count);\n',
				"count.js": "export const count = 1;\n",
			});
			const options = { entry: path.join(program.source, "main.mjs"), scriptGoals: {} };
			await program.build(session, options);
			program.save({ "count.js": "export const count = 2;\n" });
			await program.build(session, options);
			expect(readFileSync(program.image)).toEqual(await program.cleanImage(options));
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

describe("a build that looks for its modules again", () => {
	/** The modules that `build` had compiled, in the order of their names. */
	async function compiledBy(build: () => Promise<unknown>): Promise<Array<string>> {
		const compiled = new Set<string>();
		const handle = Reflect.get(JobHandler.prototype, "handle");
		const spy = vi.spyOn(JobHandler.prototype, "handle");
		spy.mockImplementation(function (this: JobHandler, ...job) {
			if (job[0].type === "compile") compiled.add(job[0].moduleId);
			return handle.apply(this, job);
		});
		await build();
		spy.mockRestore();
		return [...compiled].sort();
	}

	const main = (...lines: ReadonlyArray<string>) =>
		`import { sum } from "./harbour.js";
import { assign } from "./berths.ts";
import { red } from "./fleet.js";
import { depth } from "./depth.cjs";
${lines.join("\n")}
console.log(sum(1), assign(2), red, depth);
`;
	/** Of a package that leaves it to each text whether that is CommonJS. */
	const files = {
		"package.json": "{}\n",
		"main.js": main(),
		"harbour.js": harbour(),
		"berths.ts": "export const assign = (size: number): number => size * 2;\n",
		"fleet.js": 'module.exports = require("./buoys.js");\n',
		"buoys.js": 'exports.red = "red";\n',
		"depth.cjs": "exports.depth = 4;\n",
		"chart.js": 'console.log("chart");\n',
	};

	test.each(modes)("compiles none that stayed as it was (%s)", (mode) =>
		inMode(mode, async (session) => {
			const program = new Program(files);
			await program.build(session);
			program.save({
				// A new import alone is added to the graph that the build has.
				"package.json": '{ "private": true }\n',
				"main.js": main('import "./chart.js";'),
			});
			const compiled = await compiledBy(() => program.build(session));
			expect(compiled).toEqual(["chart.js", "main.js"]);
			expect(readFileSync(program.image)).toEqual(await program.cleanImage());
		}),
	);

	test.each(modes)("asks for the names that another file has now (%s)", (mode) =>
		inMode(mode, async (session) => {
			const program = new Program(files);
			await program.build(session);
			program.save({
				"main.js": main('import { blue } from "./fleet.js";', "console.log(blue);"),
				"buoys.js": 'exports.red = "red";\nexports.blue = "blue";\n',
			});
			const compiled = await compiledBy(() => program.build(session));
			expect(compiled).toEqual(["buoys.js", "fleet.js", "main.js"]);
			expect(readFileSync(program.image)).toEqual(await program.cleanImage());
		}),
	);

	test.each(modes)("does so after a build that had to look for them twice (%s)", (mode) =>
		inMode(mode, async (session) => {
			// It learns that `both.js` starts a worker after it compiled that as an import.
			const program = new Program({
				...files,
				"main.js": `import { Worker } from "node:worker_threads";
import { add } from "./both.js";
import * as fleet from "./fleet.js";
console.log(add(1), Object.keys(fleet).join());
new Worker(new URL("./both.js", import.meta.url));
`,
				"both.js": "export const add = (n) => n + 1;\n",
			});
			await program.build(session);
			program.save({ "buoys.js": 'exports.red = "red";\nexports.blue = "blue";\n' });
			await program.build(session);
			expect(readFileSync(program.image)).toEqual(await program.cleanImage());
		}),
	);

	test.each(modes)("asks a text what it is once its package doesn't say (%s)", (mode) =>
		inMode(mode, async (session) => {
			const program = new Program({
				"main.js": 'import "./hull.js";\n',
				"hull.js": "console.log(typeof this);\n",
			});
			await program.build(session);
			const image = readFileSync(program.image);
			program.save({ "package.json": "{}\n" });
			const compiled = await compiledBy(() => program.build(session));
			expect(compiled).toContain("hull.js");
			expect(readFileSync(program.image)).toEqual(await program.cleanImage());
			expect(readFileSync(program.image)).not.toEqual(image);
		}),
	);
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

	test("gets them after the product is there", async () => {
		const program = new Program(FILES);
		const published: Array<boolean> = [];
		const saveNext = Reflect.get(JobHandler.prototype, "saveNext");
		vi.spyOn(JobHandler.prototype, "saveNext").mockImplementation(function (
			this: JobHandler,
		) {
			published.push(existsSync(program.image));
			return saveNext.apply(this);
		});
		const { work } = await program.build();
		expect(work).toMatchObject({ saved: 3, unsaved: 0 });
		expect(new Set(published)).toEqual(new Set([true]));
	});

	test("fails no build when it can't take them", async () => {
		const program = new Program(FILES);
		vi.mocked(records.encodeResident).mockImplementation(() => {
			throw new Error("no space left");
		});
		const { work } = await program.build();
		expect(work).toMatchObject({ mode: "built", saved: 0, unsaved: 3 });
		expect(readFileSync(program.image)).toEqual(await program.cleanImage());
	});
});

describe("a restart after a version that was never stored", () => {
	/** Three builds, each of another process, and the second one ends before it stores anything. */
	async function builds(
		between: (program: Program, keys: ReadonlyArray<string>) => void = () => {},
	) {
		const program = new Program(FILES);
		await program.build();
		const [first] = keysOf(program, "harbour.js");
		program.save({ "harbour.js": harbour(10) });
		const save = vi.spyOn(JobHandler.prototype, "saveNext").mockReturnValue(undefined);
		await program.build();
		save.mockRestore();
		const keys = keysOf(program, "harbour.js");
		between(program, [first!, keys.at(-1)!]);
		program.save({ "harbour.js": harbour(20, 80) });
		const { work } = await program.build();
		expect(readFileSync(program.image)).toEqual(await program.cleanImage());
		return { program, work };
	}
	const requested = new Map<string, Array<string>>();
	/** The keys that the jobs for a module were given for its versions, in their order. */
	const keysOf = (_: Program, file: string) => requested.get(file)!;
	beforeEach(() => {
		requested.clear();
		const handle = Reflect.get(JobHandler.prototype, "handle");
		vi.spyOn(JobHandler.prototype, "handle").mockImplementation(function (
			this: JobHandler,
			...job
		) {
			const [request] = job;
			if (request.type === "compile" && request.resident?.store !== undefined) {
				const keys = requested.get(request.moduleId) ?? [];
				requested.set(request.moduleId, [...keys, request.resident.store]);
			}
			return handle.apply(this, job);
		});
	});

	test("parses all of the module, whatever older version is there", async () => {
		const { program, work } = await builds((program, [older, newer]) => {
			expect(storedVersions(program)).toContain(older);
			expect(storedVersions(program)).not.toContain(newer);
		});
		expect(work).toMatchObject({ parsed: LEAVES + 1, reused: 0, restored: 0, saved: 1 });
		program.save({ "harbour.js": harbour(20, 90) });
		expect((await program.build()).work).toMatchObject(ONE_LEAF);
	});

	test("would go on from the older one, if that had the name of the newer one", async () => {
		const { work } = await builds((program, [older, newer]) => {
			const store = new Store(program.store);
			store.putRecord("bodies", newer!, store.getRecord("bodies", older!));
		});
		expect(work).toMatchObject({ parsed: 2, reused: LEAVES - 1, restored: LEAVES + 1 });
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
			const handle = Reflect.get(JobHandler.prototype, "handle");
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

test("attributes deferred saves to the build that compiled the versions", async () => {
	const files = Object.fromEntries(
		Array.from({ length: 34 }, (_, index) => [
			`part${index}.mjs`,
			`export const part = ${index};`,
		]),
	);
	const main = Object.keys(files)
		.map((file) => `import "./${file}";`)
		.join("\n");
	const program = new Program({ ...files, "main.js": main });
	const session = new BuildSession();
	const first = new Trace(true);
	const second = new Trace(true);
	const saved = () => first.frontend!.report().bodies?.savedVersions ?? 0;
	try {
		await build(program.options(), first, session);
		session.settle();
		const reported = saved();
		const unchanged = await build(program.options(), second, session);
		expect(unchanged.mode).toBe("unchanged");
		session.settle(true);
		expect(saved()).toBeGreaterThan(reported);
		expect(saved()).toBe(Object.keys(files).length + 1);
		expect(second.frontend!.report().bodies?.savedVersions ?? 0).toBe(0);
	} finally {
		await session.close();
	}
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
		/** Helpers store what they have after the build, and the next edit can be on another one. */
		const build = async (versions: number) => {
			const built = await program.build(session, { schedule: HELPERS, ...options });
			await vi.waitFor(() => expect(storedVersions(program)).toHaveLength(versions));
			return built;
		};
		try {
			const built = [await build(3)];
			afterwards(program);
			for (const [index, [first, last]] of [
				[10, 8],
				[10, 80],
				[20, 80],
			].entries()) {
				program.save({ "harbour.js": harbour(first, last) });
				built.push(await build(4 + index));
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

test.each([
	["ECMAScript", "export const count = 9;"],
	["CommonJS", "exports.count = 9;"],
])(
	"reuses a detected %s module when a build discovers the graph again",
	async (_, source) => {
		const fixture = new Program({
			"package.json": "{}",
			"main.js": 'import { count } from "./counts.js"; console.log(count);',
			"counts.js": source,
		});
		await fixture.build();
		// Its package still leaves it to each text whether that is CommonJS.
		fixture.save({ "package.json": '{ "private": true }' });
		const { trace } = await fixture.build();
		expect(trace.details.rediscoverBecause).toBeDefined();
		expect(trace.frontend?.report().jobs.map(({ module }) => module)).not.toContain(
			"counts.js",
		);
		expect(readFileSync(fixture.image)).toEqual(await fixture.cleanImage());
	},
);

describe("the loop that the watch command runs", () => {
	test("parses one function for each edit that it sees", async () => {
		const program = new Program(FILES);
		const session = new BuildSession();
		const stop = new AbortController();
		const built: Array<Work> = [];
		const edits = [harbour(10), harbour(20)];
		const watching = watchBuilds(
			{
				options: program.options(),
				session: () => session,
				async rebuild() {
					const trace = new Trace(true);
					const { mode } = await build(program.options(), trace, session);
					built.push(workOf(mode, trace));
					const edit = edits.shift();
					// Once it waits for the next one.
					setTimeout(() => {
						if (edit === undefined) stop.abort();
						else program.save({ "harbour.js": edit });
					}, 50);
					return true;
				},
			},
			stop.signal,
		);
		await watching.done;
		const changed = built.filter(({ mode }) => mode !== "unchanged");
		expect(changed).toMatchObject([
			{ mode: "built", parsed: LEAVES + 2, restored: 0 },
			{ ...ONE_LEAF, restored: LEAVES + 1 },
			{ ...ONE_LEAF, restored: 0 },
		]);
		expect(readFileSync(program.image)).toEqual(await program.cleanImage());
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
						"a module binding added and removed beside unchanged readers",
						[
							"function size() { return typeof missing; } function room() { return typeof empty; } console.log(size(), room());",
							"const missing = 1; function size() { return typeof missing; } function room() { return typeof empty; } console.log(size(), room());",
							"function size() { return typeof missing; } function room() { return typeof empty; } console.log(size(), room());",
						],
						["undefined undefined", "number undefined", "undefined undefined"],
					],
					[
						"the statement boundary after an arrow expression",
						[
							"const read = x => x\n; +1\nconsole.log(read(2));",
							"const read = x => x\n +1\nconsole.log(read(2));",
						],
						["2", "3"],
					],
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
