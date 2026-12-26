import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, test } from "vitest";
import { buildColumnProgram } from "../bench/poc/columns/run.ts";

test("column builds distinguish a restored compiler edit from a documentation edit", () => {
	const work = mkdtempSync(path.join(tmpdir(), "mal-column-producer-"));
	try {
		const cli = path.join(work, "compiler.mjs");
		const producer = path.join(work, "producer");
		const readme = path.join(work, "README.md");
		const entry = path.join(work, "input.mjs");
		writeFileSync(entry, "console.log(42);");
		writeFileSync(producer, "original-producer");
		writeFileSync(readme, "Documentation before the build");
		writeFileSync(
			cli,
			`
			import { readFileSync, writeFileSync } from "node:fs";
			const flag = (name) => process.argv[process.argv.indexOf(name) + 1];
			const identityFile = new URL("producer", import.meta.url);
			const producer = readFileSync(identityFile, "utf8");
			writeFileSync(identityFile, "original-producer");
			writeFileSync(flag("-o"), "fixture executable");
			writeFileSync(flag("--trace"), JSON.stringify({ details: { producer } }));
		`,
		);
		const options = { work, cli, pack: "unused", compiler: "original-producer" };
		writeFileSync(producer, "changed-producer");
		expect(() => buildColumnProgram("changed", entry, options)).toThrow(
			/changed-producer/,
		);
		writeFileSync(readme, "Updated documentation");
		expect(buildColumnProgram("restored", entry, options).build).toMatchObject({
			status: 0,
			producer: options.compiler,
		});
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
});
