import {
	mkdtempSync,
	openSync,
	closeSync,
	read,
	readSync,
	readv,
	readvSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const root = mkdtempSync(path.join(tmpdir(), "mal-fs-immutable-read-"));
const file = path.join(root, "data");
writeFileSync(file, "abcd");

const immutable = () => new Uint8Array(new ArrayBuffer(4).transferToImmutable());
const describe = (error) => `${error.name} ${error.code} ${error.message}`;
const settle = (run) =>
	new Promise((resolve) => {
		try {
			run((error, count) => resolve(error ? describe(error) : `read ${count}`));
		} catch (error) {
			resolve(describe(error));
		}
	});
const attempt = async (run) => {
	try {
		return `read ${await run()}`;
	} catch (error) {
		return describe(error);
	}
};

const fd = openSync(file, "r");
const handle = await open(file);
const target = immutable();
const views = () => [Buffer.alloc(2), target];
const rows = [
	["readSync", await attempt(() => readSync(fd, target, 0, 4, null))],
	["readSync options", await attempt(() => readSync(fd, target, { position: 0 }))],
	["fs.read", await settle((done) => read(fd, target, 0, 4, null, done))],
	["fs.read options", await settle((done) => read(fd, { buffer: target }, done))],
	["FileHandle.read", await attempt(async () => (await handle.read(target)).bytesRead)],
	["readvSync", await attempt(() => readvSync(fd, views()))],
	["fs.readv", await settle((done) => readv(fd, views(), done))],
	[
		"FileHandle.readv",
		await attempt(async () => (await handle.readv(views())).bytesRead),
	],
	["readSync of no bytes", await attempt(() => readSync(fd, target, 0, 0, null))],
	[
		"readvSync into an empty immutable view",
		await attempt(() =>
			readvSync(fd, [
				Buffer.alloc(1),
				new Uint8Array(new ArrayBuffer(0).transferToImmutable()),
			]),
		),
	],
	["target bytes", [...target].join(",")],
];
const rest = Buffer.alloc(4);
const restCount = readSync(fd, rest, 0, 4, null);
rows.push(["next sequential read", rest.toString("latin1", 0, restCount)]);
for (const [label, outcome] of rows) console.log(`${label}: ${outcome}`);

await handle.close();
closeSync(fd);
rmSync(root, { recursive: true, force: true });
