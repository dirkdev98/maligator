import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	buildVersions,
	CAPTURE_SLOT,
	REDIRECT,
	slotBlindControl,
} from "../../bench/poc/restart/semantic.ts";
import { buildsNative, hostTarget, preparedPack } from "./support.ts";

const scratch: Array<string> = [];
afterAll(() => {
	for (const directory of scratch) rmSync(directory, { recursive: true, force: true });
});

function directory(): string {
	const created = mkdtempSync(path.join(tmpdir(), "mal-poc-semantic-"));
	scratch.push(created);
	return created;
}

const CLOSURE_G = "pair.js#pair/g";

/** The program harness behind `slotBlindControl` links with Apple `ld`. */
const harnessLinks = hostTarget === "aarch64-apple-darwin";

describe.skipIf(!buildsNative)("edits that travel through program facts", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("a capture moved to another slot re-emits the unedited closure that reads it", () => {
		const [first, moved] = buildVersions(CAPTURE_SLOT.slice(0, 2), pack, directory());
		expect(moved!.output).toBe(moved!.node);
		expect(moved!.emitted).toContain(CLOSURE_G);
		expect(moved!.objects[CLOSURE_G]).not.toBe(first!.objects[CLOSURE_G]);
		expect(moved!.cleanIdentical).toBe(true);
	});

	test("restoring the first version reuses every record and prints the first result", () => {
		const [first, , restored] = buildVersions(CAPTURE_SLOT, pack, directory());
		expect(restored!.emitted).toEqual([]);
		expect(restored!.output).toBe(first!.output);
		expect(restored!.output).toBe(restored!.node);
	});

	test.skipIf(!harnessLinks)(
		"keys that leave out closure slots publish a stale closure after a slot move",
		() => {
			const control = slotBlindControl(pack);
			expect(control.slotBlind[1]!.output).not.toBe(control.slotBlind[1]!.node);
			expect(control.complete.map((step) => step.output)).toEqual(
				control.complete.map((step) => step.node),
			);
		},
	);

	test("an imported constant redirected to another definition re-emits only its reader", () => {
		const steps = buildVersions(REDIRECT, pack, directory());
		for (const step of steps) expect(step.output).toBe(step.node);
		expect(steps[1]!.emitted).toEqual(["main.js#<module>"]);
		expect(steps[2]!.emitted).toEqual(["main.js#<module>"]);
		expect(steps.every((step) => step.cleanIdentical)).toBe(true);
	});
});
