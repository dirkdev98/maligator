// process.stdin over a pipe or a file. The scenario comes from argv[2]; the test
// drives stdin and compares stdout and the exit status with Node.

import readline from "node:readline";
import { Writable } from "node:stream";

const scenario = process.argv[2];
const stdin = process.stdin;

function show(label, value) {
	console.log(label, JSON.stringify(value));
}

function trackEvents() {
	const events = [];
	for (const name of ["end", "close"]) stdin.on(name, () => events.push(name));
	process.on("exit", () => show("events", events));
}

const scenarios = {
	"data-utf8"() {
		trackEvents();
		let text = "";
		stdin.setEncoding("utf8");
		stdin.on("data", (chunk) => {
			if (typeof chunk !== "string") throw new TypeError("expected a decoded chunk");
			text += chunk;
		});
		stdin.on("end", () => show("text", text));
	},
	"pause-resume"() {
		trackEvents();
		let text = "";
		stdin.setEncoding("utf8");
		// Pause while nothing is arriving, so reading stops, and resume before the
		// next chunk, which only a restarted read delivers.
		stdin.once("data", () => {
			setTimeout(() => stdin.pause(), 10);
			setTimeout(() => stdin.resume(), 40);
		});
		stdin.on("data", (chunk) => (text += chunk));
		stdin.on("end", () => show("text", text));
	},
	readable() {
		trackEvents();
		let text = "";
		stdin.setEncoding("utf8");
		stdin.on("readable", () => {
			let chunk;
			while ((chunk = stdin.read()) !== null) text += chunk;
		});
		stdin.on("end", () => show("text", text));
	},
	pipe() {
		trackEvents();
		const chunks = [];
		const sink = new Writable({
			write(chunk, encoding, callback) {
				chunks.push(chunk);
				callback();
			},
		});
		sink.on("finish", () => show("piped", Buffer.concat(chunks).toString()));
		stdin.pipe(sink);
	},
	async "async-iterator"() {
		stdin.setEncoding("utf8");
		let text = "";
		for await (const chunk of stdin) text += chunk;
		show("text", text);
	},
	"readline-events"() {
		const lines = readline.createInterface({ input: stdin, crlfDelay: Infinity });
		lines.on("line", (line) => show("line", line));
		lines.on("close", () => console.log("close"));
	},
	async "readline-iterator"() {
		const lines = readline.createInterface({ input: stdin, crlfDelay: Infinity });
		for await (const line of lines) show("line", line);
		console.log("done");
	},
	"touch-only"() {
		show("fd", stdin.fd);
		show("isTTY", stdin.isTTY);
		show("same object", stdin === process.stdin);
	},
	"pause-exits"() {
		stdin.setEncoding("utf8");
		stdin.on("data", (chunk) => show("data", chunk));
		setTimeout(() => {
			stdin.pause();
			console.log("paused");
		}, 200);
	},
	"destroy-exits"() {
		stdin.setEncoding("utf8");
		stdin.on("data", (chunk) => {
			show("data", chunk);
			stdin.destroy();
		});
		stdin.on("close", () => console.log("close"));
	},
};

const run = scenarios[scenario];
if (run === undefined) throw new Error(`unknown scenario ${scenario}`);
await run();
