#!/usr/bin/env node

import { accessSync, constants, existsSync } from "node:fs";
import { createRequire } from "node:module";

/** @param {string} message */
function fail(message) {
	console.error(`error: ${message}`);
	process.exit(1);
}

if (process.execve === undefined)
	fail(
		`the npm package of Maligator needs Node.js 22.15 or later, and this is ${process.version}`,
	);

// The program that starts a Linux executable. A missing one is reported as if the
// executable itself was missing, so it is looked up first.
/** @type {Record<string, string | undefined>} */
const hosts = {
	"darwin-arm64": undefined,
	"linux-arm64": "/lib/ld-linux-aarch64.so.1",
	"linux-x64": "/lib64/ld-linux-x86-64.so.2",
};

const host = `${process.platform}-${process.arch}`;
if (!(host in hosts))
	fail(
		`Maligator does not run on ${host}; it runs on macOS on arm64, and on Linux on arm64 and x64`,
	);
const loader = hosts[host];
if (loader !== undefined && !existsSync(loader))
	fail(
		"Maligator needs a Linux distribution with glibc 2.31 or later, such as Debian 11 or Ubuntu 20.04",
	);

const packageName = `@maligator/cli-${host}`;
let binary = "";
try {
	binary = createRequire(import.meta.url).resolve(`${packageName}/bin/maligator`);
} catch {
	fail(
		`${packageName} is not installed; install @maligator/cli again, with optional dependencies`,
	);
}

// Node.js 22 and 24 abort with a stack trace when they can't start a program.
try {
	accessSync(binary, constants.X_OK);
} catch {
	fail(`${binary} can't be executed; install @maligator/cli again`);
}
// The CLI takes this process over, so its id, signals and exit status are its own.
process.execve(binary, [binary, ...process.argv.slice(2)], process.env);
