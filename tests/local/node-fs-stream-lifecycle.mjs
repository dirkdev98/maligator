import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mal-fs-lifecycle-")));
const at = (name) => path.join(root, name);
const missing = path.join(root, "missing", "file.txt");
fs.writeFileSync(at("source.txt"), "lifecycle source");

const descriptor = (fd) => {
	if (typeof fd !== "number") return String(fd);
	try {
		fs.fstatSync(fd);
		return "open";
	} catch (error) {
		return error.code;
	}
};

function track(stream, log, tag) {
	let fd;
	stream.on("open", (opened) => {
		fd = opened;
		log.push(`${tag}:open`);
	});
	stream.on("ready", () => log.push(`${tag}:ready`));
	for (const name of ["end", "finish"]) {
		stream.on(name, () =>
			log.push(`${tag}:${name}:${typeof stream.fd}:${descriptor(fd ?? stream.fd)}`),
		);
	}
	stream.on("error", (error) =>
		log.push(
			`${tag}:error:${error.name}:${error.code}:${error.errors?.map((inner) => inner.code).join("+") ?? ""}`,
		),
	);
	return new Promise((resolve) =>
		stream.on("close", () => {
			log.push(`${tag}:close:${stream.fd}:${descriptor(fd)}`);
			resolve();
		}),
	);
}

async function writeLifecycle(log) {
	for (const flush of [false, true]) {
		const stream = fs.createWriteStream(at(`flush-${flush}.txt`), { flush });
		const closed = track(stream, log, `flush=${flush}`);
		stream.end("data");
		await closed;
	}
}

async function destroyBeforeOpen(log) {
	const stream = fs.createWriteStream(at("early.txt"));
	const closed = track(stream, log, "write");
	stream.write("lost", (error) => log.push(`write:callback:${error?.code}`));
	stream.destroy();
	log.push("write:destroy returned");
	process.nextTick(() => log.push("write:tick"));
	await closed;

	const failing = fs.createWriteStream(at("early-error.txt"));
	const failed = track(failing, log, "write-error");
	failing.write("lost", (error) => log.push(`write-error:callback:${error?.code}`));
	failing.destroy(Object.assign(new Error("stop"), { code: "ESTOP" }));
	await failed;

	const unopenable = fs.createWriteStream(missing);
	const refused = track(unopenable, log, "write-missing");
	unopenable.destroy();
	await refused;

	const both = fs.createWriteStream(missing);
	const aggregated = track(both, log, "write-both");
	both.destroy(Object.assign(new Error("stop"), { code: "ESTOP" }));
	await aggregated;

	const reader = fs.createReadStream(at("source.txt"));
	const read = track(reader, log, "read");
	reader.destroy();
	await read;

	const absent = fs.createReadStream(missing);
	const absentClosed = track(absent, log, "read-missing");
	absent.destroy(Object.assign(new Error("stop"), { code: "ESTOP" }));
	await absentClosed;
}

async function readLifecycle(log) {
	const reader = fs.createReadStream(at("source.txt"), { highWaterMark: 5 });
	const closed = track(reader, log, "read-end");
	log.push(`read-end:initial-bytes:${reader.bytesRead}`);
	reader.on("data", (chunk) =>
		log.push(`read-end:data:${chunk.length}:${reader.bytesRead}`),
	);
	await closed;
}

async function borrowedDescriptors(log) {
	const writeFd = fs.openSync(at("borrowed-write.txt"), "w");
	const writer = fs.createWriteStream(null, { fd: writeFd, autoClose: false });
	const finished = new Promise((resolve) => writer.on("finish", resolve));
	writer.end("kept");
	await finished;
	await new Promise((resolve) => setTimeout(resolve, 10));
	log.push(`borrowed write end:${descriptor(writeFd)}:${writer.destroyed}`);
	const writerClosed = new Promise((resolve) => writer.on("close", resolve));
	writer.destroy();
	await writerClosed;
	log.push(`borrowed write destroy:${descriptor(writeFd)}:${writer.fd}`);

	const readFd = fs.openSync(at("source.txt"), "r");
	const reader = fs.createReadStream(null, { fd: readFd, autoClose: false });
	let text = "";
	reader.setEncoding("utf8");
	reader.on("data", (chunk) => (text += chunk));
	await new Promise((resolve) => reader.on("end", resolve));
	await new Promise((resolve) => setTimeout(resolve, 10));
	log.push(`borrowed read end:${text}:${descriptor(readFd)}:${reader.destroyed}`);
	const readerClosed = new Promise((resolve) => reader.on("close", resolve));
	reader.destroy();
	await readerClosed;
	log.push(`borrowed read destroy:${descriptor(readFd)}:${reader.fd}`);
}

async function streamOptions(log) {
	for (const options of [
		"utf8",
		{ encoding: "hex", start: 1, end: 4 },
		{ highWaterMark: 5 },
	]) {
		const reader = fs.createReadStream(at("source.txt"), options);
		const closed = new Promise((resolve) => reader.on("close", resolve));
		const parts = [];
		for await (const chunk of reader)
			parts.push(typeof chunk === "string" ? chunk : `<${chunk.length}>`);
		await closed;
		log.push(`${JSON.stringify(options)}:${parts.join("|")}:${reader.readableEncoding}`);
	}
	const quietReader = fs.createReadStream(at("source.txt"), { emitClose: false });
	const quietWriter = fs.createWriteStream(at("quiet.txt"), { emitClose: false });
	let closes = 0;
	quietReader.on("close", () => closes++);
	quietWriter.on("close", () => closes++);
	quietReader.resume();
	await new Promise((resolve) => quietReader.on("end", resolve));
	await new Promise((resolve) => quietWriter.end("quiet", resolve));
	// A 'close' that should not come cannot be awaited; this only bounds the wait.
	await new Promise((resolve) => setTimeout(resolve, 50));
	log.push(`emitClose false:${closes}:${quietReader.destroyed}:${quietWriter.destroyed}`);
}

try {
	for (const scenario of [
		writeLifecycle,
		destroyBeforeOpen,
		readLifecycle,
		borrowedDescriptors,
		streamOptions,
	]) {
		const log = [];
		await scenario(log);
		console.log(`${scenario.name}: ${log.join(" ")}`);
	}
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}
