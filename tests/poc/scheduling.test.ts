import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { callTargets, canonicalRecords } from "../../bench/poc/scaling/determinism.ts";
import { LIMITS } from "../../src/compiler/limits.ts";
import {
	build,
	buildsNative,
	DRIVER_HOSTS,
	driverFor,
	executableDigest,
	hostTarget,
	preparedPack,
	project,
	removeProjects,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

/**
 * The same sources and output in a new store. The output path stays because the
 * product record's key includes it.
 */
function inNewStore(target: Project, name: string): Project {
	return { ...target, store: path.join(target.root, `store-${name}`) };
}

/** What must not depend on job order, timing, worker count or the driver's host. */
function outcome(
	target: Project,
	pack: string,
	args: ReadonlyArray<string>,
	driver: string | undefined,
) {
	const { status, trace } = build(target, pack, args, driver);
	return {
		status,
		diagnostics: trace!.diagnostics ?? [],
		records: canonicalRecords(target.store),
		executable: executableDigest(target),
		rejected: ((trace!.details.rejectedReplies ?? []) as Array<{ reason: string }>).map(
			(entry) => entry.reason,
		),
	};
}

const PERTURBATIONS = [
	["--perturb", "1", "--workers", "3", "--coordinator-compiles"],
	["--perturb", "2", "--workers", "1"],
	["--perturb", "3", "--workers", "7"],
];

/** `callTargets` decodes arm64 Mach-O branches only. */
const decodesCalls = hostTarget === "aarch64-apple-darwin";

describe.skipIf(!buildsNative).each(DRIVER_HOSTS)("scheduling on the %s host", (host) => {
	let pack = "";
	let driver: string | undefined;
	beforeAll(() => {
		pack = preparedPack();
		driver = driverFor(host, pack);
	}, 30 * 60_000);

	test("perturbed job order and worker counts reproduce records and the executable", () => {
		const target = project({ variant: "cycle" });
		const reference = outcome(target, pack, ["--workers", "0"], driver);
		expect(reference.status).toBe(0);
		for (const [index, args] of PERTURBATIONS.entries()) {
			const copy = inNewStore(target, String(index));
			const { rejected: _rejected, ...observed } = outcome(copy, pack, args, driver);
			const { rejected: _reference, ...expected } = reference;
			expect(observed, args.join(" ")).toEqual(expected);
		}
	});

	test.skipIf(!decodesCalls)(
		"every call between compiled families lands on its callee",
		() => {
			// The linker drops a family whose calls all became copies, and `callTargets` looks up
			// every family. With a term per operation a copy may have, no leaf is copied.
			const target = project({ variant: "cycle", terms: LIMITS.standard.copy });
			const { status, trace } = build(target, pack, ["--workers", "0"], driver);
			expect(status).toBe(0);
			const { calls, wrong } = callTargets(target.store, trace!, target.output);
			expect(calls).toBeGreaterThan(0);
			expect(wrong).toBe(0);
		},
	);

	test("two rejected modules report the same diagnostics whatever the job order", () => {
		const target = project();
		for (const module of ["lib/m02.js", "lib/m05.js"]) {
			const file = path.join(target.graph.root, module);
			writeFileSync(
				file,
				readFileSync(file, "utf8").replace(/\n\treturn (t\d+);\n/, "\n\treturn $1 +;\n"),
			);
		}
		const reference = outcome(target, pack, ["--workers", "0"], driver);
		expect(reference.status).toBe(1);
		expect(
			reference.diagnostics.map((entry) => (entry as { file: string }).file),
		).toEqual(["lib/m02.js", "lib/m05.js"]);
		expect(reference.executable).toBeUndefined();
		for (const [index, args] of PERTURBATIONS.entries()) {
			const copy = inNewStore(target, String(index));
			expect(outcome(copy, pack, args, driver).diagnostics, args.join(" ")).toEqual(
				reference.diagnostics,
			);
		}
	});

	test("a job that waits behind a slow one runs once, on a participant without work", () => {
		const target = project({ variant: "wide" });
		const reference = outcome(target, pack, ["--workers", "0"], driver);
		expect(reference.status).toBe(0);
		// Which participant runs dry first also depends on the host's speed. Each of these seeds
		// holds jobs up for the longest delay, and one of them has to leave a job waiting.
		let takenBack = 0;
		for (let seed = 24; takenBack === 0 && seed < 24 + 12 * 32; seed += 32) {
			const copy = inNewStore(target, `taken-back-${seed}`);
			const { status, stderr, trace } = build(
				copy,
				pack,
				["--perturb", String(seed), "--workers", "1", "--coordinator-compiles"],
				driver,
			);
			expect(status, stderr).toBe(0);
			takenBack = trace!.counters.jobsTakenBack!;
			expect(new Set(trace!.jobs.map(({ job }) => job)).size).toBe(trace!.jobs.length);
			expect(trace!.counters.modulesCompiledAgain).toBe(0);
			expect(executableDigest(copy)).toBe(reference.executable);
		}
		expect(takenBack).toBeGreaterThan(0);
	});

	test("duplicated late replies are rejected and do not change the executable", () => {
		const target = project();
		const reference = outcome(target, pack, ["--workers", "0"], driver);
		expect(reference.status).toBe(0);
		const copy = inNewStore(target, "faulted");
		const faulted = outcome(
			copy,
			pack,
			["--workers", "3", "--fault", "duplicate-late-reply"],
			driver,
		);
		expect(faulted.status).toBe(0);
		expect(new Set(faulted.rejected)).toEqual(new Set(["no outstanding job"]));
		expect(faulted.executable).toBe(reference.executable);
		expect(faulted.records).toBe(reference.records);
	});
});
