import { CompilerUnavailableError } from "../src/compiler-unavailable.ts";

// The site ships as a native server compiled from website/server.mts. Rejecting
// before the deployment record, generated pages and size metadata are refreshed
// leaves the tree untouched when the server cannot be built.
throw new CompilerUnavailableError(
	process.argv.includes("--container") ? "npm run site:container" : "npm run site:build",
);
