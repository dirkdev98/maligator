import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** Whether `moduleUrl` is the script Node was started with. */
export function isMainModule(moduleUrl: string): boolean {
	return (
		process.argv[1] !== undefined &&
		path.resolve(process.argv[1]) === fileURLToPath(moduleUrl)
	);
}
