import { spawn, spawnSync } from "node:child_process";
import {
	closeSync,
	createWriteStream,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { createConnection, createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mode = process.env.MAL_FD_STDIO_CASE;
const asynchronous = mode === "async" || mode === "crossed-async";
const node = process.env.MAL_FD_CHILD_NODE || process.execPath;
const script =
	'const fs = require("node:fs"); const input = fs.readFileSync(0, "utf8"); fs.writeSync(1, input + "stdout"); fs.writeSync(2, "stderr");';

async function launch(stdio) {
	if (!asynchronous) {
		const result = spawnSync(node, ["-e", script], { stdio });
		return [
			result.status,
			result.signal,
			result.stdout,
			result.stderr,
			result.error?.code,
		];
	}
	const child = spawn(node, ["-e", script], { stdio });
	let error;
	child.on("error", (value) => {
		error = value.code;
	});
	const result = await new Promise((resolve) => {
		child.on("close", (code, signal) => resolve([code, signal]));
	});
	return [...result, child.stdout, child.stderr, error];
}

const once = (emitter, event) =>
	new Promise((resolve) => emitter.once(event, (...values) => resolve(values)));
const text = async (stream) => {
	let result = "";
	for await (const chunk of stream) result += chunk;
	return result;
};
const shell = (command, stdio) => spawn("/bin/sh", ["-c", command], { stdio });

/** Runs `use` with the path of a file it may write. */
async function withFile(use) {
	const directory = mkdtempSync(join(tmpdir(), "mal-fd-stdio-"));
	try {
		await use(join(directory, "file"));
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

const pastStandardStreams = {
	async extra() {
		const duplex = shell("read line <&3; echo got $line >&3; echo five >&5", [
			"ignore",
			"ignore",
			"inherit",
			"pipe",
			"ignore",
			"overlapped",
		]);
		console.log(duplex.stdio.map((stream) => stream instanceof Socket));
		duplex.stdio[3].write("asked\n");
		console.log(await Promise.all([text(duplex.stdio[3]), text(duplex.stdio[5])]));

		// 'close' waits for the extra streams too, which nobody has to read.
		const unread = shell("echo unread >&3", ["ignore", "ignore", "inherit", "pipe"]);
		console.log(await once(unread, "close"));

		const closed = shell("(echo x >&3) 2>/dev/null || echo closed >&4", [
			"ignore",
			"ignore",
			"inherit",
			"ignore",
			"pipe",
		]);
		console.log(await text(closed.stdio[4]));

		await withFile(async (path) => {
			const fd = openSync(path, "w+");
			const child = shell("echo four >&4; echo three >&3", [
				"ignore",
				"ignore",
				"inherit",
				fd,
				{ fd },
			]);
			await once(child, "close");
			const { status } = spawnSync("/bin/sh", ["-c", "echo sync >&3"], {
				stdio: ["ignore", "ignore", "inherit", fd],
			});
			// Not one of this program's descriptors: they are close-on-exec.
			const inherit = Array.from({ length: fd + 1 }, () => "ignore").with(fd, "inherit");
			// Some shells redirect only to one-digit descriptors, so Node writes here.
			const write = `require("node:fs").writeSync(${fd}, "inherited\\n")`;
			const inherited = spawn(node, ["-e", write], { stdio: inherit });
			await once(inherited, "close");
			closeSync(fd);
			console.log(child.stdio, status, readFileSync(path, "utf8"));
		});
	},
	async streams() {
		const first = shell("echo one; echo two", ["ignore", "pipe", "inherit"]);
		const second = spawn("cat", { stdio: [first.stdout, "pipe", "inherit"] });
		console.log(await text(second.stdout));
		first.stdout.destroy();

		// The parent leaves alone what arrives before the child gets to read it.
		const early = shell("sleep 0.1; echo deep >&3", [
			"ignore",
			"ignore",
			"inherit",
			"pipe",
		]);
		const late = spawn("/bin/sh", ["-c", "sleep 0.3; cat"], {
			stdio: [early.stdio[3], "pipe", "inherit"],
		});
		console.log(await text(late.stdout));

		await withFile(async (path) => {
			const file = createWriteStream(path);
			await once(file, "open");
			await once(
				shell("echo out; echo extra >&3", ["ignore", file, "inherit", file]),
				"close",
			);
			console.log(readFileSync(path, "utf8"));
			file.destroy();
		});

		const server = createServer((socket) => {
			const child = shell("sleep 0.2; read line; echo the child got $line", [
				socket,
				socket,
				"inherit",
			]);
			child.on("close", () => socket.destroy());
		});
		await once(server.listen(0, "127.0.0.1"), "listening");
		const client = createConnection(server.address().port, "127.0.0.1");
		client.write("a line\n");
		console.log(await text(client));
		server.close();
	},
	async captured() {
		const run = (command, options) => {
			const { output, status, error } = spawnSync("/bin/sh", ["-c", command], options);
			console.log(output, status, error?.code);
		};
		const stdio = ["pipe", "pipe", "ignore", "pipe", "ignore", "pipe"];
		run("cat >&3; echo five >&5", { input: "asked", stdio });
		run("echo three >&3", { encoding: "utf8", stdio });
		// More than a pipe holds, on two descriptors at once.
		run("head -c 300000 /dev/zero >&3; head -c 300000 /dev/zero | wc -c", {
			stdio: ["ignore", "pipe", "ignore", "pipe"],
		});
		run("echo 123456789 >&3; sleep 5", {
			maxBuffer: 4,
			stdio: ["ignore", "pipe", "ignore", "pipe"],
		});
	},
	async refused() {
		for (const stdio of [
			["ignore", "ignore", "ignore", {}],
			["ignore", true],
			["ignore", "ignore", "ignore", "bogus"],
			["bogus"],
			"bogus",
			5,
			["ignore", "ignore", "ignore", 200],
			["ipc", "ignore", "ignore", "ipc"],
		]) {
			try {
				shell("true", stdio);
				console.log("spawned");
			} catch (error) {
				console.log(error.name, error.code, error.message);
			}
		}
	},
};

if (mode in pastStandardStreams) {
	await pastStandardStreams[mode]();
} else if (mode === "crossed-sync" || mode === "crossed-async") {
	const result = await launch(["ignore", 2, 1]);
	if (result[0] !== 0 || result[1] !== null || result[4] !== undefined)
		throw new Error(JSON.stringify(result));
} else {
	const directory = mkdtempSync(join(tmpdir(), "mal-fd-stdio-"));
	const descriptors = [];
	try {
		const input = join(directory, "input");
		const output = join(directory, "output");
		const errors = join(directory, "errors");
		writeFileSync(input, "input:");
		descriptors.push(openSync(input, "r"), openSync(output, "w"), openSync(errors, "w"));
		const fds =
			mode === "fractional" ? descriptors.map((fd) => fd + 0.5) : [...descriptors];
		if (mode === "shared") fds[2] = fds[1];
		if (mode === "closed") closeSync(descriptors.pop());
		const result = await launch(fds);
		if (mode === "closed") {
			console.log(JSON.stringify(result));
		} else {
			writeSync(descriptors[1], ":parent");
			writeSync(descriptors[2], ":parent");
			console.log(
				JSON.stringify([
					result,
					readFileSync(output, "utf8"),
					readFileSync(errors, "utf8"),
				]),
			);
		}
	} finally {
		for (const descriptor of descriptors) closeSync(descriptor);
		rmSync(directory, { recursive: true, force: true });
	}
}
