#!/usr/bin/env node

import { developmentInstallation, runCli } from "./cli-commands.ts";
import { stripDefinitionTypes } from "./definition-module.ts";

await runCli(process.argv.slice(2), {
	stripTypes: stripDefinitionTypes,
	installation: developmentInstallation(import.meta.dirname),
});
