import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, test } from "vitest";

test.each(["0", "1"])(
	"the Node helper reports ready with NODE_DISABLE_COMPILE_CACHE=%s",
	(disabled) => {
		const directory = mkdtempSync(path.join(tmpdir(), "mal-worker-ready-"));
		try {
			const timing = JSON.parse(
				execFileSync(
					process.execPath,
					["bench/poc/native-host/worker-ready.ts", directory],
					{
						encoding: "utf8",
						timeout: 5_000,
						env: {
							...process.env,
							NODE_DISABLE_COMPILE_CACHE: disabled,
							NODE_COMPILE_CACHE: path.join(directory, "cache"),
						},
					},
				),
			) as { spawnToReplyMs: number };
			expect(timing.spawnToReplyMs).toBeGreaterThan(0);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);
