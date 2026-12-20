import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { decodeRecord, sha256 } from "../../src/store/store.ts";
import {
	build,
	buildsNative,
	matchesNode,
	preparedPack,
	project,
	removeProjects,
} from "./support.ts";

afterAll(removeProjects);

/**
 * Rewrites every local record as if an earlier boot session had made it. Unflushed
 * bytes can be lost in a crash while the identity that vouched for them survives, so
 * a build may trust an identity only within the boot that recorded it.
 */
function recordedBeforeReboot(store: string): void {
	const directory = path.join(store, "local", "identities");
	for (const name of readdirSync(directory)) {
		const file = path.join(directory, name);
		const envelope = decodeRecord(readFileSync(file))!;
		const json = JSON.stringify({ ...envelope, boot: "an earlier boot" });
		writeFileSync(file, `${sha256(json)}\n${json}`);
	}
}

describe.skipIf(!buildsNative)("R11 identities across a reboot", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("the first build after a reboot hashes the executable it would have trusted, and the next trusts it again", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		// Linux stamps the first identity record with the product's own change time, so
		// only the record of the next build vouches for it.
		build(target, pack);
		expect(build(target, pack).trace!.counters.productBytesTrusted).toBeGreaterThan(0);

		recordedBeforeReboot(target.store);
		const rebooted = build(target, pack);
		expect(rebooted.status, rebooted.stderr).toBe(0);
		expect(rebooted.trace!.mode).toBe("unchanged");
		expect(rebooted.trace!.counters.productBytesTrusted).toBe(0);
		expect(rebooted.trace!.counters.productBytesHashed).toBeGreaterThan(0);

		const next = build(target, pack);
		expect(next.trace!.mode).toBe("unchanged");
		expect(next.trace!.counters.productBytesTrusted).toBeGreaterThan(0);
	});

	test("the first relink after a reboot verifies the archives it would have trusted", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		recordedBeforeReboot(target.store);
		rmSync(target.output);

		const relinked = build(target, pack);
		expect(relinked.status, relinked.stderr).toBe(0);
		expect(relinked.trace!.mode).toBe("relinked");
		expect(relinked.trace!.counters.linkInputsTrusted).toBe(0);
		expect(relinked.trace!.counters.linkInputsVerified).toBeGreaterThan(0);
		expect(matchesNode(target)).toBe(true);

		rmSync(target.output);
		expect(build(target, pack).trace!.counters.linkInputsTrusted).toBeGreaterThan(0);
	});
});
