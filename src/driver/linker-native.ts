import { realpathSync } from "node:fs";
import * as path from "node:path";
import { LINKER_DIGESTS, LINKER_EXECUTABLE, linkerHost } from "../linker-release.ts";
import type { Linker } from "./linker-node.ts";

/** An installation ships its host's linker beside the directory of the CLI itself. */
export function pinnedLinker(): Linker {
	const installation = path.resolve(realpathSync(process.execPath), "../..");
	return {
		path: path.join(installation, "libexec", LINKER_EXECUTABLE),
		digest: LINKER_DIGESTS[linkerHost()].executable,
		remedy: `delete ${installation} and install it again`,
	};
}
