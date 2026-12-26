import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	buildVersions,
	CAPTURE_SLOT,
	REDIRECT,
} from "../../bench/poc/restart/semantic.ts";
import { requireBuild } from "../../bench/poc/scaling/harness.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	executableDigest,
	outputs,
	preparedPack,
	removeProjects,
	save,
	scratchRoot,
	sourceProject,
} from "./support.ts";

afterAll(removeProjects);

const CLOSURE_G = "pair.js#pair/g";

function captureVersions(pack: string) {
	const [original, edit, restored] = CAPTURE_SLOT;
	const target = sourceProject(Object.fromEntries(original!));
	const snapshot = (step: string) => {
		const { families } = requireBuild(step, build(target, pack));
		return { ...outputs(target), families };
	};
	const first = snapshot("first capture slot");
	save(target, Object.fromEntries(edit!));
	const moved = snapshot("moved capture slot");
	const clean = cleanCopy(target);
	requireBuild("clean moved capture slot", build(clean, pack));
	const cleanIdentical = executableDigest(target) === executableDigest(clean);

	save(target, Object.fromEntries(restored!));
	return { first, moved, cleanIdentical, restored: snapshot("restored capture slot") };
}

describe.skipIf(!buildsNative)("edits that travel through program facts", () => {
	let pack = "";
	let capture: ReturnType<typeof captureVersions>;
	beforeAll(() => {
		pack = preparedPack();
		capture = captureVersions(pack);
	}, 30 * 60_000);

	test("a capture moved to another slot re-emits the unedited closure that reads it", () => {
		const { first, moved, cleanIdentical } = capture;
		const original = first.families.find(({ id }) => id === CLOSURE_G);
		const changed = moved.families.find(({ id }) => id === CLOSURE_G);
		expect(moved.product).toBe(moved.node);
		expect(original).toBeDefined();
		expect(changed?.action).toBe("emitted");
		expect(changed?.object).not.toBe(original!.object);
		expect(cleanIdentical).toBe(true);
	});

	test("restoring the first version reuses every record and prints the first result", () => {
		const { first, restored } = capture;
		expect(restored.families.filter(({ action }) => action === "emitted")).toEqual([]);
		expect(restored.product).toBe(first.product);
		expect(restored.product).toBe(restored.node);
	});

	test("an imported constant redirected to another definition re-emits only its reader", () => {
		const steps = buildVersions(REDIRECT, pack, scratchRoot());
		for (const step of steps) expect(step.output).toBe(step.node);
		expect(steps[1]!.emitted).toEqual(["main.js#<module>"]);
		expect(steps[2]!.emitted).toEqual(["main.js#<module>"]);
		expect(steps.every((step) => step.cleanIdentical)).toBe(true);
	});
});
