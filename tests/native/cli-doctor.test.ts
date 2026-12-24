import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";

const repository = path.resolve(import.meta.dirname, "../..");

it("doctor reads the headers of a C library with the compiler", () => {
	const project = mkdtempSync(path.join(os.tmpdir(), "mal-doctor-"));
	const write = (name: string, text: string) =>
		writeFileSync(path.join(project, name), text);
	const doctor = () =>
		spawnSync(process.execPath, [path.join(repository, "src/index.ts"), "doctor"], {
			cwd: project,
			encoding: "utf8",
		}).stdout;
	try {
		write(
			"maligator.build.ts",
			'export default { ffi: { gauge: { contract: "gauge.ffi.ts" } } };\n',
		);
		write(
			"gauge.ffi.ts",
			'export default { headers: ["gauge.h"], find: [{ sources: ["gauge.c"], includeDirs: ["."] }] };\n',
		);
		write("gauge.c", '#include "gauge.h"\nint gauge_read(void) { return 7; }\n');
		write("gauge.h", "int gauge_read(void;\n");
		expect(doctor()).toMatch(
			/^\[missing\] C library gauge: .*headers do not compile[^[]*gauge\.h:1/m,
		);
		write("gauge.h", "int gauge_read(void);\n");
		expect(doctor()).toContain("[ok] C library gauge: from its sources");
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
}, 300_000);
