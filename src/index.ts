#!/usr/bin/env node

import { enableDriverCompileCache } from "./driver/compile-cache.ts";

// Loading the CLI and the compiler costs every command tens of milliseconds, most of
// it Node's type stripping; Node's compile cache keeps both the stripped source and
// the bytecode across processes. The CLI is imported only once it is enabled, so the
// cache covers every module a command reaches.
enableDriverCompileCache();

const [{ runCli }, { stripDefinitionTypes }, { cliInstallation }] = await Promise.all([
	import("./cli-commands.ts"),
	import("./definition-module.ts"),
	import("#cli/installation"),
]);

await runCli(process.argv.slice(2), {
	stripTypes: stripDefinitionTypes,
	installation: cliInstallation(),
});
