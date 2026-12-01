const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "fs-order-"));
const file = path.join(root, "sample");
const copy = path.join(root, "copy");
const moved = path.join(root, "moved");
fs.writeFileSync(file, "sample");
const fd = fs.openSync(file, "r+");

const operations = [
	["readFile", (done) => fs.readFile(file, done)],
	["readFile fd", (done) => fs.readFile(fd, done)],
	[
		"readFile missing",
		(done) =>
			fs.readFile(moved, (error) =>
				done(error?.code === "ENOENT" ? null : error || new Error("expected ENOENT")),
			),
	],
	["writeFile", (done) => fs.writeFile(file, "sample", done)],
	["stat", (done) => fs.stat(file, done)],
	["readdir", (done) => fs.readdir(root, done)],
	["readdir recursive", (done) => fs.readdir(root, { recursive: true }, done)],
	[
		"open",
		(done) =>
			fs.open(file, "r", (error, opened) => {
				if (!error) fs.closeSync(opened);
				done(error);
			}),
	],
	[
		"opendir",
		(done) =>
			fs.opendir(root, (error, directory) => {
				if (!error) directory.closeSync();
				done(error);
			}),
	],
	["link", (done) => fs.link(file, path.join(root, "hard"), done)],
	["symlink", (done) => fs.symlink(file, path.join(root, "soft"), done)],
	["readlink", (done) => fs.readlink(path.join(root, "soft"), done)],
	["read", (done) => fs.read(fd, Buffer.alloc(1), 0, 1, 0, done)],
	["read empty", (done) => fs.read(fd, Buffer.alloc(0), 0, 0, 0, done)],
	["write", (done) => fs.write(fd, "s", 0, done)],
	["close", (done) => fs.close(fd, done)],
	["access", (done) => fs.access(file, done)],
	["mkdir", (done) => fs.mkdir(path.join(root, "sub"), done)],
	["copyFile", (done) => fs.copyFile(file, copy, done)],
	["rename", (done) => fs.rename(copy, moved, done)],
	["rm", (done) => fs.rm(moved, done)],
	[
		"ReadStream",
		(done, trace) => {
			const stream = fs.createReadStream(file, { highWaterMark: 3 });
			function record(event) {
				trace.push(event);
				Promise.resolve().then(() => trace.push(event + " promise"));
				process.nextTick(() => trace.push(event + " tick"));
			}
			stream.on("open", () => record("open"));
			stream.on("data", (chunk) => {
				record(chunk.toString());
				if (chunk.toString() === "ple") done(null);
			});
		},
	],
	["promises.readFile", (done) => fs.promises.readFile(file).then(() => done(null))],
];

function run(index) {
	if (index === operations.length) {
		process.once("uncaughtException", (error, origin) => {
			console.log("readFile throw", origin, error.message);
			fs.rmSync(root, { recursive: true });
		});
		fs.readFile(file, () => {
			throw new Error("callback failed");
		});
		return;
	}
	const [label, start] = operations[index];
	const trace = [];
	let remaining = 4;
	function phase(event) {
		trace.push(event);
		if (--remaining !== 0) return;
		console.log(label + "\t" + trace.join("|"));
		setImmediate(() => run(index + 1));
	}
	start((error) => {
		if (error) throw error;
		trace.push("callback");
		Promise.resolve().then(() => trace.push("inner promise"));
		process.nextTick(() => trace.push("inner tick"));
		setTimeout(() => phase("inner timer"), 0);
		setImmediate(() => phase("inner immediate"));
	}, trace);
	Promise.resolve().then(() => trace.push("outer promise"));
	process.nextTick(() => trace.push("outer tick"));
	setImmediate(() => phase("outer immediate"));
	setTimeout(() => phase("outer timer"), 0);
}
run(0);
