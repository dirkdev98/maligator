const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "dir-order-"));
const dir = fs.opendirSync(root, { bufferSize: 2 });
const names = [];
for (const name of ["apple", "birch", "cedar"])
	fs.writeFileSync(path.join(root, name), "");

function read(label, next) {
	dir.read((error, entry) => {
		if (error) throw error;
		if (entry) names.push(entry.name);
		console.log(label, entry ? "entry" : "end");
		setImmediate(next);
	});
	Promise.resolve().then(() => console.log(label, "promise"));
	process.nextTick(() => console.log(label, "tick"));
}

if (process.env.DIR_READ_CASE === "close") {
	dir.read((error, entry) => console.log("in flight", error, entry.isFile()));
	dir.read((error, entry) => console.log("queued", error, entry.isFile()));
	dir.close((error) => {
		console.log("closed", error);
		fs.rmSync(root, { recursive: true });
	});
	for (const op of ["readSync", "closeSync"]) {
		try {
			dir[op]();
		} catch (error) {
			console.log(op, error.code);
		}
	}
} else {
	read("first", () => {
		read("buffered", () => {
			read("refill", () => {
				read("eof", () => {
					console.log("entries", names.sort().join(","));
					dir.closeSync();
					fs.rmSync(root, { recursive: true });
				});
			});
		});
	});
}
