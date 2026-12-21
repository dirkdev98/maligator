// process.stdin on a terminal. The scenario comes from argv[2]; the test types into a
// pseudo-terminal and compares the transcript, the exit status and the terminal mode
// with Node. A scenario prints "ready" once typing reaches what it tests.

import readline from "node:readline";
import tty from "node:tty";

const scenario = process.argv[2];
const stdin = process.stdin;

function show(label, value) {
	console.log(label, JSON.stringify(value));
}

function showKeys(count, done) {
	let seen = 0;
	stdin.on("keypress", (text, key) => {
		show("keypress", [text, key]);
		if (++seen === count) done();
	});
}

const scenarios = {
	shape() {
		show("ReadStream", stdin instanceof tty.ReadStream);
		show("isTTY", stdin.isTTY);
		show("fd", stdin.fd);
		show("isRaw", stdin.isRaw);
		show("same object", stdin === process.stdin);
		show("raw returns stream", stdin.setRawMode(true) === stdin);
		show("isRaw", stdin.isRaw);
		show("cooked returns stream", stdin.setRawMode(false) === stdin);
		show("isRaw", stdin.isRaw);
		show("ref returns stream", stdin.ref() === stdin && stdin.unref() === stdin);
	},
	"set-encoding-only"() {
		stdin.setEncoding("utf8");
		console.log("done");
	},
	lines() {
		const events = [];
		stdin.setEncoding("utf8");
		stdin.on("data", (chunk) => show("data", chunk));
		for (const name of ["end", "close"]) stdin.on(name, () => events.push(name));
		process.on("exit", () => show("events", events));
		console.log("ready");
	},
	"readline-lines"() {
		const lines = readline.createInterface({ input: stdin });
		lines.on("line", (line) => show("line", line));
		lines.on("close", () => console.log("close"));
		console.log("ready");
	},
	"pause-exits"() {
		stdin.setEncoding("utf8");
		stdin.once("data", (chunk) => {
			show("data", chunk);
			stdin.pause();
		});
		console.log("ready");
	},
	"unref-exits"() {
		stdin.on("data", (chunk) => show("data", String(chunk)));
		stdin.unref();
		console.log("unref");
	},
	"raw-keys"() {
		readline.emitKeypressEvents(stdin);
		stdin.setRawMode(true);
		showKeys(3, () => process.exit(0));
		console.log("ready");
	},
	// Vitest's watch shortcuts: an interface for the escape timeout, keypress events
	// in raw mode, and closing both again before the program ends on its own.
	shortcuts() {
		const lines = readline.createInterface({ input: stdin, escapeCodeTimeout: 50 });
		readline.emitKeypressEvents(stdin, lines);
		stdin.setRawMode(true);
		const onKeypress = (text, key) => {
			show("keypress", [text, key]);
			if (text !== "q") return;
			lines.close();
			stdin.removeListener("keypress", onKeypress);
			stdin.setRawMode(false);
			console.log("closed");
		};
		stdin.on("keypress", onKeypress);
		console.log("ready");
	},
	"raw-until-signal"() {
		stdin.setRawMode(true);
		stdin.resume();
		console.log("ready");
	},
	"raw-then-throw"() {
		stdin.setRawMode(true);
		stdin.resume();
		setTimeout(() => {
			throw new Error("raw mode at an uncaught exception");
		}, 10);
	},
};

const run = scenarios[scenario];
if (run === undefined) throw new Error(`unknown scenario ${scenario}`);
await run();
