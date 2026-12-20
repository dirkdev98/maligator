import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";

const generateAll = path.resolve("scripts/generate-all.ts");

function generate(cwd: string, ...args: Array<string>) {
	return spawnSync(process.execPath, [generateAll, ...args], {
		cwd,
		encoding: "utf8",
		timeout: 60_000,
	});
}

/** A directory holding only the generators' tracked inputs, without any output. */
function withInputsOnly(run: (directory: string) => void) {
	const directory = mkdtempSync(path.join(os.tmpdir(), "mal-generated-contracts-"));
	try {
		cpSync("runtime/src", path.join(directory, "runtime/src"), {
			recursive: true,
			filter: (source) => path.basename(source) !== "generated",
		});
		mkdirSync(path.join(directory, "contracts/primordials"), { recursive: true });
		cpSync(
			"contracts/primordials/native-bindings.json",
			path.join(directory, "contracts/primordials/native-bindings.json"),
		);
		cpSync(".oxfmtrc.json", path.join(directory, ".oxfmtrc.json"));
		run(directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

function listedOutputs(directory: string): Array<string> {
	const listed = generate(directory, "--list");
	expect(listed.status, listed.stderr).toBe(0);
	return listed.stdout.trim().split("\n");
}

it("regenerates every tracked output from contract inputs alone", () => {
	withInputsOnly((directory) => {
		const result = generate(directory);
		expect(result.status, result.stderr).toBe(0);
		for (const file of listedOutputs(directory))
			expect(readFileSync(path.join(directory, file), "utf8"), file).toBe(
				readFileSync(file, "utf8"),
			);
	});
});

it("fails the drift check on stale and obsolete outputs without touching them", () => {
	withInputsOnly((directory) => {
		expect(generate(directory).status).toBe(0);
		const [stale] = listedOutputs(directory);
		const staleFile = path.join(directory, stale!);
		writeFileSync(staleFile, "edited by hand\n");
		const obsolete = "runtime/src/generated/known_native_removed_source_c.inc";
		writeFileSync(path.join(directory, obsolete), '#include "vm.h"\n');

		const check = generate(directory, "--check");
		expect(check.status).toBe(1);
		expect(check.stderr).toContain(stale);
		expect(check.stderr).toContain(obsolete);
		expect(readFileSync(staleFile, "utf8")).toBe("edited by hand\n");
		expect(existsSync(path.join(directory, obsolete))).toBe(true);

		expect(generate(directory).status).toBe(0);
		expect(existsSync(path.join(directory, obsolete))).toBe(false);
		expect(generate(directory, "--check").status).toBe(0);
	});
});
