#!/usr/bin/env node

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

/** @param {string} message */
function fail(message) {
	console.error(`error: ${message}`);
	process.exit(1);
}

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

const args = process.argv.slice(2);
// The CLI takes this process over, so its id, signals and exit status are its own.
if (process.execve !== undefined) process.execve(binary, [binary, ...args], process.env);

const child = spawn(binary, args, { stdio: "inherit" });

// Ctrl-C reaches the whole process group, so the CLI gets it as well and must not get it
// twice, while `kill` and process managers signal this process alone. What tells the two
// apart is a second process of the group, which only the first ends. It also ends with its
// standard input, which this process holds.
const startWitness = () =>
	spawn("/bin/cat", { stdio: ["pipe", "ignore", "ignore"] }).once("error", () => {});
let witness = startWitness();
for (const signal of /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]))
	process.on(signal, () => {
		const asked = witness;
		const reachedGroup = () => {
			clearTimeout(forward);
			if (witness === asked) witness = startWitness();
		};
		const forward = setTimeout(() => {
			asked.off("exit", reachedGroup);
			child.kill(signal);
		}, 100);
		if (asked.signalCode === signal) reachedGroup();
		else asked.once("exit", reachedGroup);
	});
child.once("error", (error) => fail(`could not start ${binary}: ${error.message}`));
child.once("exit", (status, signal) => {
	if (signal === null) process.exit(status ?? 1);
	process.removeAllListeners(signal);
	process.kill(process.pid, signal);
});
