import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { generateDocumentation } from "./generate-documentation.ts";
import { generatePlatformApi } from "./generate-platform-api.ts";
import { updateSite } from "./site-data.ts";

export async function generateSite(): Promise<void> {
	updateSite();
	await generatePlatformApi();
	await generateDocumentation();
	console.log("[site-update] Generated Overview, Compatibility and plain documentation.");
}

if (
	process.argv[1] !== undefined &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	await generateSite();
}
