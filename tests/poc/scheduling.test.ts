import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { callTargets, canonicalRecords } from "../../bench/poc/scaling/determinism.ts";
import {
	build,
	canLink,
	executableDigest,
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

/** What must not depend on job order, timing or worker count. */
function outcome(target: Project, pack: string, args: ReadonlyArray<string>) {
	const { status, trace } = build(target, pack, args);
	return {
		status,
		diagnostics: trace!.diagnostics ?? [],
		records: canonicalRecords(target.store),
		calls: status === 0 ? callTargets(target.store, trace!, target.output) : undefined,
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

describe.skipIf(!canLink)("scheduling", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("perturbed job order and worker counts reproduce records, call targets and the executable", () => {
		const target = project({ variant: "cycle" });
		const reference = outcome(target, pack, ["--workers", "0"]);
		expect(reference.status).toBe(0);
		expect(reference.calls!.wrong).toBe(0);
		for (const [index, args] of PERTURBATIONS.entries()) {
			const copy = inNewStore(target, String(index));
			const { rejected: _rejected, ...observed } = outcome(copy, pack, args);
			const { rejected: _reference, ...expected } = reference;
			expect(observed, args.join(" ")).toEqual(expected);
		}
	});

	test("two rejected modules report the same diagnostics whatever the job order", () => {
		const target = project();
		for (const module of ["lib/m02.js", "lib/m05.js"]) {
			const file = path.join(target.graph.root, module);
			writeFileSync(
				file,
				readFileSync(file, "utf8").replace(
					/\n\treturn (t\d+);\n/,
					"\n\treturn $1 ** 2;\n",
				),
			);
		}
		const reference = outcome(target, pack, ["--workers", "0"]);
		expect(reference.status).toBe(1);
		expect(
			reference.diagnostics.map((entry) => (entry as { file: string }).file),
		).toEqual(["lib/m02.js", "lib/m05.js"]);
		expect(reference.executable).toBeUndefined();
		for (const [index, args] of PERTURBATIONS.entries()) {
			const copy = inNewStore(target, String(index));
			expect(outcome(copy, pack, args).diagnostics, args.join(" ")).toEqual(
				reference.diagnostics,
			);
		}
	});

	test("duplicated late replies and shapes are rejected and do not change the executable", () => {
		const target = project();
		const reference = outcome(target, pack, ["--workers", "0"]);
		const copy = inNewStore(target, "faulted");
		const faulted = outcome(copy, pack, [
			"--workers",
			"3",
			"--fault",
			"duplicate-late-reply",
		]);
		expect(faulted.rejected.length).toBeGreaterThan(0);
		expect(new Set(faulted.rejected)).toEqual(
			new Set(["no outstanding job", "shape: no outstanding job"]),
		);
		expect(faulted.executable).toBe(reference.executable);
		expect(faulted.records).toBe(reference.records);
	});
});
