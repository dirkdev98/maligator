import { existsSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { LINKER_DIGESTS, LINKER_EXECUTABLE, linkerHost } from "../linker-release.ts";
import type { Linker } from "./linker-node.ts";

/** An installation ships its host's linker beside the directory of the CLI itself. */
export function pinnedLinker(): Linker {
	const installation = path.resolve(realpathSync(process.execPath), "../..");
	return {
		path: path.join(installation, "libexec", LINKER_EXECUTABLE),
		digest: LINKER_DIGESTS[linkerHost()].executable,
		// A package manager keeps a damaged package until its directory is gone. Any other
		// directory can hold more than Maligator, such as the home of someone who copied
		// the executable to `~/bin`.
		remedy: () =>
			path.basename(path.dirname(installation)) === "@maligator" &&
			existsSync(path.join(installation, "package.json"))
				? `delete ${installation} and install it again`
				: "install Maligator again, with all of its files",
	};
}
