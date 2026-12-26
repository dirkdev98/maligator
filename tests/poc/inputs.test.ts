import {
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, describe, expect, test } from "vitest";
import { isCompileError } from "../../src/compiler/diagnostics.ts";
import { build, BuildSession } from "../../src/driver/build.ts";
import { readInputState, settled, unchangedInput } from "../../src/driver/inputs.ts";
import { Trace } from "../../src/driver/trace.ts";
import { cleanCopy, removeProjects, scratchRoot, sourceProject } from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

const FILES = {
	"value.js": "export const value = 1\n",
	"other.js": "export const value = 2\n",
	"lib/part.js": "export const part = 3\n",
	"main.js":
		'import { value } from "./value.js"\nimport { part } from "./lib/part.js"\nconsole.log(value + part)\n',
};

/** Longer than a changed file takes to settle, so that reading it once is enough. */
const SETTLED_MS = 300;

/** Builds as a new process does, which knows only what the store holds. */
async function newProcess(
	target: Project,
	trace = new Trace(),
	session?: BuildSession,
): Promise<Trace> {
	await build(
		{
			entry: target.graph.entry,
			output: target.output,
			product: "portable",
			store: target.store,
			schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
			persistence: "full",
		},
		trace,
		session,
	);
	return trace;
}

/** A program that one build published after its sources settled. */
async function published(): Promise<Project> {
	const target = sourceProject(FILES);
	await delay(SETTLED_MS);
	await newProcess(target);
	return target;
}

function source(target: Project, file: string): string {
	return path.join(target.graph.root, file);
}

function sourceBytes(target: Project, ...files: ReadonlyArray<string>): number {
	return files.reduce((total, file) => total + statSync(source(target, file)).size, 0);
}

function readBytes({ counters }: Trace): number {
	return counters.sourceBytesRead + counters.inputBytesRechecked;
}

/** The local record of the store's one product. */
function identitiesFile(target: Project): string {
	const directory = path.join(target.store, "local", "identities");
	return path.join(directory, readdirSync(directory)[0]!);
}

describe("inputs across processes", () => {
	test("an unchanged program is found again without reading a source or writing a record", async () => {
		const trace = await newProcess(await published());
		expect(trace.details.mode).toBe("unchanged");
		expect(readBytes(trace)).toBe(0);
		expect(trace.counters.sourceChecksTrusted).toBeGreaterThan(0);
		expect(trace.counters.recordWrites).toBe(0);
		expect(trace.counters.imageWrites).toBe(0);
		expect(trace.counters.jobs).toBe(0);
	});

	test("an edit reads only the edited source and the manifest that decides its format", async () => {
		const target = await published();
		const previous = readFileSync(target.output);
		writeFileSync(
			source(target, "main.js"),
			FILES["main.js"].replace("value + part", "value * part"),
		);
		await delay(SETTLED_MS);
		const { counters, details } = await newProcess(target);
		expect(details.changedInputs).toEqual([source(target, "main.js")]);
		expect(counters.sourceBytesRead).toBeLessThanOrEqual(
			sourceBytes(target, "main.js", "package.json"),
		);
		const clean = cleanCopy(target);
		await newProcess(clean);
		const edited = readFileSync(target.output);
		expect(edited.equals(previous)).toBe(false);
		expect(edited.equals(readFileSync(clean.output))).toBe(true);
	});

	test("a source touched without a byte change is read once and trusted after", async () => {
		const target = await published();
		const file = source(target, "value.js");
		utimesSync(file, 1_700_000_000, 1_700_000_000);
		await delay(SETTLED_MS);
		const touched = await newProcess(target);
		expect(touched.details.mode).toBe("unchanged");
		expect(readBytes(touched)).toBe(statSync(file).size);
		expect(readBytes(await newProcess(target))).toBe(0);
	});

	test("an edit that keeps the size and the modification time is built", async () => {
		const target = await published();
		const file = source(target, "value.js");
		utimesSync(file, 1_700_000_000, 1_700_000_000);
		await newProcess(target);
		const before = statSync(file);
		writeFileSync(file, "export const value = 9\n");
		utimesSync(file, 1_700_000_000, 1_700_000_000);
		const after = statSync(file);
		expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs]);
		const trace = await newProcess(target);
		expect(trace.details.mode).toBe("built");
		expect(trace.details.changedInputs).toEqual([file]);
	});

	test.each([
		{
			change: "replaced by a file with older times",
			apply: (target: Project) => {
				const staged = source(target, "staged.js");
				writeFileSync(staged, "export const value = 8\n");
				utimesSync(staged, 1_600_000_000, 1_600_000_000);
				renameSync(staged, source(target, "value.js"));
			},
			noticed: "value.js",
		},
		{
			change: "retargeted to a file read before",
			apply: (target: Project) => {
				rmSync(source(target, "value.js"));
				symlinkSync("other.js", source(target, "value.js"));
			},
			noticed: "value.js",
		},
		{
			change: "added where there was none",
			apply: (target: Project) =>
				writeFileSync(source(target, "lib/package.json"), '{ "type": "module" }\n'),
			noticed: "lib/package.json",
		},
	])("an input $change is noticed", async ({ apply, noticed }) => {
		const target = await published();
		apply(target);
		const trace = await newProcess(target);
		expect(trace.details.changedInputs).toContain(source(target, noticed));
	});

	test("a removed source fails the build", async () => {
		const target = await published();
		rmSync(source(target, "value.js"));
		await expect(newProcess(target)).rejects.toSatisfy(
			(error: unknown) =>
				isCompileError(error) &&
				error.diagnostics.some(
					({ earlyError, message }) =>
						earlyError?.code === "ERR_MODULE_NOT_FOUND" &&
						/["']\.\/value\.js["']/.test(message),
				),
		);
	});

	test.each([
		{ state: "missing", spoil: (file: string) => rmSync(file) },
		{
			state: "damaged",
			spoil: (file: string) => writeFileSync(file, readFileSync(file).subarray(0, -9)),
		},
	])("a $state record costs one read of each source", async ({ spoil }) => {
		const target = await published();
		spoil(identitiesFile(target));
		const trace = await newProcess(target);
		expect(trace.details.mode).toBe("unchanged");
		expect(trace.counters.sourceBytesRead).toBe(
			sourceBytes(target, "value.js", "lib/part.js", "main.js", "package.json"),
		);
		expect(readBytes(await newProcess(target))).toBe(0);
	});

	/** Edits `file` once the build has validated its inputs, and before it uses any. */
	function editedAfterValidation(file: string): Trace {
		return new (class extends Trace {
			override stage<T>(name: string, run: () => T): T {
				const result = super.stage(name, run);
				if (name === "validate-inputs") writeFileSync(file, "export const value = 6\n");
				return result;
			}
		})();
	}

	test("a source that changes after an unchanged build trusted it fails the build", async () => {
		const target = await published();
		const before = readFileSync(target.output);
		const file = source(target, "value.js");
		await expect(newProcess(target, editedAfterValidation(file))).rejects.toThrow(
			`${file} changed during the build`,
		);
		expect(readFileSync(target.output)).toEqual(before);
		expect((await newProcess(target)).details.changedInputs).toEqual([file]);
	});

	test("a build that read half a save says that the source changed, not what was wrong with it", async () => {
		const target = await published();
		const file = source(target, "value.js");
		writeFileSync(file, "");
		await expect(newProcess(target, editedAfterValidation(file))).rejects.toThrow(
			`${file} changed during the build`,
		);
	});

	test("a source that changes between trusting it and reading its bytes fails the build", async () => {
		const target = await published();
		const before = readFileSync(target.output);
		const file = source(target, "value.js");
		// Another manifest has the build discover the graph again, which reads every source.
		writeFileSync(
			source(target, "package.json"),
			'{ "type": "module", "name": "app" }\n',
		);
		const trace = editedAfterValidation(file);
		await expect(newProcess(target, trace)).rejects.toThrow(
			`${file} changed during the build`,
		);
		expect(trace.details.rediscoverBecause).toEqual([source(target, "package.json")]);
		expect(trace.counters.jobs).toBe(0);
		expect(readFileSync(target.output)).toEqual(before);
	});

	test("a session that starts from the record of an earlier process notices an edit while idle", async () => {
		const target = await published();
		const session = new BuildSession();
		try {
			expect(readBytes(await newProcess(target, undefined, session))).toBe(0);
			expect(session.changedInputs()).toEqual([]);
			writeFileSync(source(target, "value.js"), "export const value = 5\n");
			expect(session.changedInputs()).toEqual([source(target, "value.js")]);
		} finally {
			await session.close();
		}
	});
});

describe("when an identity vouches for a file", () => {
	test("a write of the same size right after a read is never missed", () => {
		const file = path.join(scratchRoot(), "source.js");
		for (let writes = 0; writes < 100; writes++) {
			writeFileSync(file, String(writes % 2));
			const known = readInputState(file);
			writeFileSync(file, String((writes + 1) % 2));
			expect(unchangedInput(file, known)).toBe(false);
		}
	});

	const SECOND = 1_000_000_000n;
	const changed = 1_800_000_000n * SECOND;

	test.each([
		{
			stamp: "a precise change time",
			ctimeNs: changed + 1n,
			afterMs: 250,
			trusted: false,
		},
		{
			stamp: "a precise change time",
			ctimeNs: changed + 1n,
			afterMs: 251,
			trusted: true,
		},
		{ stamp: "a whole second", ctimeNs: changed, afterMs: 2_000, trusted: false },
		{ stamp: "a whole second", ctimeNs: changed, afterMs: 2_001, trusted: true },
		{
			stamp: "a time ahead of the clock",
			ctimeNs: changed + 9n,
			afterMs: -1,
			trusted: false,
		},
	])("$stamp read $afterMs ms later: $trusted", ({ ctimeNs, afterMs, trusted }) => {
		expect(settled(ctimeNs, Number(changed / 1_000_000n) + afterMs)).toBe(trusted);
	});
});
