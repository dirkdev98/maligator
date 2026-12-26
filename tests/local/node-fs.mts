import fsDefault, {
	Dirent,
	Stats,
	accessSync,
	appendFileSync,
	chmodSync,
	closeSync,
	copyFileSync,
	constants,
	existsSync,
	fstatSync,
	fsyncSync,
	ftruncateSync,
	link as linkCallback,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempDisposableSync,
	mkdtempSync,
	openSync,
	readFile,
	readFileSync,
	readlink as readlinkCallback,
	readlinkSync,
	readSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlink as symlinkCallback,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import fsPromises, {
	appendFile,
	copyFile,
	link,
	lstat,
	mkdir,
	mkdtempDisposable,
	open,
	readFile as readFilePromise,
	readlink,
	readdir,
	rename,
	rm,
	stat,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { pathToFileURL } from "node:url";

const results: Array<[string, boolean]> = [];
function check(name: string, ok: boolean): void {
	results.push([name, !!ok]);
}
function eq(name: string, got: unknown, want: unknown): void {
	check(name, got === want);
}

const suppliedDirent = new Dirent(42, 1, false);
check(
	"Dirent construction preserves the supplied name",
	typeof suppliedDirent.name === "number",
);
check(
	"Dirent construction preserves the supplied parent path",
	typeof suppliedDirent.parentPath === "boolean",
);

function rejectsNul(name: string, operation: () => unknown): void {
	let rejected = false;
	try {
		operation();
	} catch (error) {
		rejected = error instanceof TypeError;
	}
	check(name, rejected);
}

let closeError: NodeJS.ErrnoException | undefined;
try {
	closeSync(0x7fffffff);
} catch (error) {
	closeError = error as NodeJS.ErrnoException;
}
check(
	"closeSync exposes descriptor errors without a fake path",
	closeError?.code === "EBADF" &&
		closeError.syscall === "close" &&
		!("path" in closeError),
);

const root = `/tmp/maligator-node-fs-${Date.now()}`;
const nested = `${root}/a/b`;
const textFile = `${nested}/utf8.txt`;
const byteFile = `${nested}/bytes.bin`;
const copiedFile = `${nested}/copied.txt`;
const renameSource = `${nested}/rename-source.txt`;
const renameDestination = `${nested}/rename-destination.txt`;
const openedFile = `${nested}/opened.txt`;
const persistedDatabase = `${nested}/persisted.sqlite`;

eq("missing does not exist", existsSync(textFile), false);
mkdirSync(nested, { recursive: true });
eq("recursive mkdir creates parents", existsSync(nested), true);
mkdirSync(nested, { recursive: true });
check("recursive mkdir accepts an existing directory", statSync(nested).isDirectory());
check("node:fs default shares constants", fsDefault.constants === constants);
eq("fs constants expose F_OK", constants.F_OK, 0);
eq("fs constants expose R_OK", constants.R_OK, 4);
check("fs constants expose native open flags", constants.O_CREAT > 0);
eq("fs constants have a null prototype", Object.getPrototypeOf(constants), null);
eq(
	"F_OK is immutable",
	Object.getOwnPropertyDescriptor(constants, "F_OK")?.writable,
	false,
);

const openedDescriptor = openSync(openedFile, "w", 0o640);
check("openSync returns a file descriptor", Number.isInteger(openedDescriptor));
closeSync(openedDescriptor);
eq(
	"openSync creates a file with the requested mode",
	statSync(openedFile).mode & 0o777,
	0o640,
);
writeFileSync(openedFile, "abcdef");
accessSync(openedFile);
accessSync(openedFile, constants.R_OK | constants.W_OK);
accessSync(openedFile, 0.9);
let accessCode = "";
let accessSyscall = "";
let accessPath = "";
try {
	accessSync(`${root}/access-missing`, constants.F_OK);
} catch (error) {
	const fsError = error as NodeJS.ErrnoException;
	accessCode = fsError.code ?? "";
	accessSyscall = fsError.syscall ?? "";
	accessPath = fsError.path ?? "";
}
eq("accessSync missing path code", accessCode, "ENOENT");
eq("accessSync missing path syscall", accessSyscall, "access");
eq("accessSync missing path", accessPath, `${root}/access-missing`);

const truncateDescriptor = openSync(openedFile, "r+");
ftruncateSync(truncateDescriptor, 3);
eq("ftruncateSync shrinks an open file", fstatSync(truncateDescriptor).size, 3);
ftruncateSync(truncateDescriptor, 8);
eq("ftruncateSync grows an open file", fstatSync(truncateDescriptor).size, 8);
fsyncSync(truncateDescriptor);
ftruncateSync(truncateDescriptor, -1);
eq(
	"ftruncateSync clamps negative lengths to zero",
	fstatSync(truncateDescriptor).size,
	0,
);
closeSync(truncateDescriptor);

let fsyncDescriptorCode = "";
let fsyncDescriptorPath = false;
try {
	fsyncSync(truncateDescriptor);
} catch (error) {
	const fsError = error as NodeJS.ErrnoException;
	fsyncDescriptorCode = fsError.code ?? "";
	fsyncDescriptorPath = "path" in fsError;
}
eq("fsyncSync exposes descriptor errno", fsyncDescriptorCode, "EBADF");
eq("fsyncSync descriptor errors omit path", fsyncDescriptorPath, false);

writeFileSync(openedFile, "abcdef");
const readDescriptor = openSync(openedFile, "r");
const positionedRead = Buffer.alloc(6);
eq(
	"readSync positional overload returns bytes read",
	readSync(readDescriptor, positionedRead, 1, 3, 1),
	3,
);
eq(
	"readSync positional overload writes at the byte offset",
	positionedRead.toString(),
	"\0bcd\0\0",
);
const sequentialRead = Buffer.alloc(4);
eq(
	"readSync options overload defaults to the descriptor position",
	readSync(readDescriptor, sequentialRead, { offset: 1, length: 2, position: null }),
	2,
);
eq(
	"positioned read leaves the descriptor offset unchanged",
	sequentialRead.toString(),
	"\0ab\0",
);
const dataViewBytes = new Uint8Array(4);
eq(
	"readSync accepts DataView destinations",
	readSync(readDescriptor, new DataView(dataViewBytes.buffer), 1, 2, null),
	2,
);
eq(
	"readSync advances sequential descriptor reads",
	dataViewBytes.join(","),
	"0,99,100,0",
);
const descriptorStat = fstatSync(readDescriptor);
check("fstatSync returns a Stats instance", descriptorStat instanceof Stats);
eq("fstatSync observes descriptor size", descriptorStat.size, 6);
eq(
	"readFileSync starts at the descriptor's current offset",
	readFileSync(readDescriptor, "utf8"),
	"ef",
);
eq("readFileSync leaves a supplied descriptor open", fstatSync(readDescriptor).size, 6);
closeSync(readDescriptor);
const defaultDescriptor = openSync(openedFile);
eq(
	"openSync without flags opens for reading",
	readFileSync(defaultDescriptor, "utf8"),
	"abcdef",
);
closeSync(defaultDescriptor);

let readDescriptorCode = "";
let readDescriptorPath = false;
try {
	readSync(readDescriptor, Buffer.alloc(1), 0, 1, null);
} catch (error) {
	const fsError = error as NodeJS.ErrnoException;
	readDescriptorCode = fsError.code ?? "";
	readDescriptorPath = "path" in fsError;
}
eq("readSync exposes descriptor errno", readDescriptorCode, "EBADF");
eq("readSync descriptor errors omit path", readDescriptorPath, false);

let stringDescriptorRejected = false;
try {
	fstatSync(String(readDescriptor) as unknown as number);
} catch (error) {
	stringDescriptorRejected = error instanceof TypeError;
}
check("descriptor APIs reject numeric strings", stringDescriptorRejected);

const wholeFileWriteDescriptor = openSync(openedFile, "r+");
readSync(wholeFileWriteDescriptor, Buffer.alloc(2), 0, 2, null);
writeFileSync(wholeFileWriteDescriptor, "5a5a", {
	encoding: "hex",
	flag: "wx",
	flush: true,
});
eq(
	"writeFileSync writes encoded strings at a descriptor's current offset",
	readFileSync(openedFile, "utf8"),
	"abZZef",
);
eq(
	"writeFileSync leaves a supplied descriptor open",
	fstatSync(wholeFileWriteDescriptor).size,
	6,
);
closeSync(wholeFileWriteDescriptor);

writeFileSync(openedFile, "abcdef");
const wholeFileAppendDescriptor = openSync(openedFile, "r+");
readSync(wholeFileAppendDescriptor, Buffer.alloc(2), 0, 2, null);
appendFileSync(wholeFileAppendDescriptor, "5959", { encoding: "hex", flag: "ax" });
eq(
	"appendFileSync honors the supplied descriptor mode and offset",
	readFileSync(openedFile, "utf8"),
	"abYYef",
);
closeSync(wholeFileAppendDescriptor);

writeFileSync(textFile, "héllo 😀");
chmodSync(textFile, 0o640);
eq("chmodSync updates mode bits", statSync(textFile).mode & 0o777, 0o640);
writeFileSync(persistedDatabase, "persisted credential");
writeFileSync(persistedDatabase, "", { flag: "a", mode: 0o600 });
eq(
	"writeFileSync append-create options preserve an existing database",
	readFileSync(persistedDatabase, "utf8"),
	"persisted credential",
);
const touchedAt = new Date(1_600_000_000_123);
utimesSync(textFile, touchedAt, touchedAt);
check(
	"utimesSync accepts Date timestamps",
	Math.abs(statSync(textFile).mtimeMs - touchedAt.getTime()) < 1,
);
const touchedSeconds = 1_600_000_000.25;
utimesSync(textFile, touchedSeconds, touchedSeconds);
check(
	"utimesSync accepts numeric seconds",
	Math.abs(statSync(textFile).mtimeMs - touchedSeconds * 1000) < 1,
);
appendFileSync(textFile, " + sync");
eq("appendFileSync appends text", readFileSync(textFile, "utf8"), "héllo 😀 + sync");
await appendFile(textFile, " + promise");
eq(
	"promise appendFile appends text",
	readFileSync(textFile, "utf8"),
	"héllo 😀 + sync + promise",
);
eq(
	"readFileSync decodes UTF-8",
	readFileSync(textFile, "utf8"),
	"héllo 😀 + sync + promise",
);
const textBuffer = readFileSync(textFile);
check("readFileSync returns Buffer without encoding", Buffer.isBuffer(textBuffer));
check(
	"readFileSync returns Buffer for null encoding",
	Buffer.isBuffer(readFileSync(textFile, null)),
);
eq(
	"readFileSync Buffer decodes UTF-8 by default",
	textBuffer.toString(),
	"héllo 😀 + sync + promise",
);

const framed = new Uint8Array([9, 65, 0, 66, 9]);
writeFileSync(byteFile, framed.subarray(1, 4));
eq("readFileSync preserves embedded NUL", readFileSync(byteFile, "utf8"), "A\0B");
const binary = new Uint8Array([0, 0xff, 0xc3, 0x28, 65]);
writeFileSync(byteFile, binary);
const binaryRead = readFileSync(byteFile);
check("readFileSync Buffer inherits from Uint8Array", binaryRead instanceof Uint8Array);
eq("readFileSync preserves binary length", binaryRead.length, binary.length);
check(
	"readFileSync preserves arbitrary bytes",
	binaryRead.every((byte, index) => byte === binary[index]),
);
eq("readFileSync supports hex encoding", readFileSync(byteFile, "hex"), "00ffc32841");
eq(
	"readFileSync supports base64 encoding",
	readFileSync(byteFile, { encoding: "base64" }),
	binaryRead.toString("base64"),
);
writeFileSync(byteFile, "41004200", "hex");
eq("writeFileSync decodes hex input", readFileSync(byteFile, "utf16le"), "AB");
let invalidReadEncodingRejected = false;
try {
	readFileSync(byteFile, "not-an-encoding" as BufferEncoding);
} catch (error) {
	invalidReadEncodingRejected = error instanceof TypeError;
}
check("readFileSync rejects unknown encodings", invalidReadEncodingRejected);
let invalidWriteEncodingRejected = false;
try {
	writeFileSync(byteFile, "data", { encoding: "not-an-encoding" as BufferEncoding });
} catch (error) {
	invalidWriteEncodingRejected = error instanceof TypeError;
}
check("writeFileSync rejects unknown encodings", invalidWriteEncodingRejected);
writeFileSync(byteFile, binary);

const callbackOrder = ["before"];
const asyncText = await new Promise<string>((resolve, reject) => {
	readFile(textFile, "utf8", (error, value) => {
		callbackOrder.push("callback");
		if (error) reject(error);
		else resolve(value);
	});
	callbackOrder.push("after");
});
eq("readFile decodes UTF-8", asyncText, "héllo 😀 + sync + promise");
eq("readFile callback is deferred", callbackOrder.join(","), "before,after,callback");
const asyncBuffer = await new Promise<Buffer>((resolve, reject) => {
	readFile(byteFile, (error, value) => {
		if (error) reject(error);
		else resolve(value);
	});
});
check("readFile returns Buffer without encoding", Buffer.isBuffer(asyncBuffer));
check(
	"readFile Buffer preserves arbitrary bytes",
	asyncBuffer.length === binary.length &&
		asyncBuffer.every((byte, index) => byte === binary[index]),
);
const asyncHex = await new Promise<string>((resolve, reject) => {
	readFile(byteFile, "hex", (error, value) => {
		if (error) reject(error);
		else resolve(value);
	});
});
eq("readFile supports non-UTF-8 encodings", asyncHex, "00ffc32841");
const asyncReadDescriptor = openSync(openedFile, "r");
readSync(asyncReadDescriptor, Buffer.alloc(2), 0, 2, null);
const asyncDescriptorText = await new Promise<string>((resolve, reject) => {
	readFile(asyncReadDescriptor, "utf8", (error, value) => {
		if (error) reject(error);
		else resolve(value);
	});
});
eq(
	"readFile starts at a supplied descriptor's current offset",
	asyncDescriptorText,
	"YYef",
);
eq("readFile leaves a supplied descriptor open", fstatSync(asyncReadDescriptor).size, 6);
closeSync(asyncReadDescriptor);
let invalidAsyncEncodingRejected = false;
try {
	readFile(byteFile, "not-an-encoding" as BufferEncoding, () => undefined);
} catch (error) {
	invalidAsyncEncodingRejected = error instanceof TypeError;
}
check("readFile rejects unknown encodings synchronously", invalidAsyncEncodingRejected);
const asyncMissingCode = await new Promise<string>((resolve) => {
	readFile(`${root}/async-missing`, "utf8", (error) => {
		resolve((error as NodeJS.ErrnoException).code ?? "");
	});
});
eq("readFile reports asynchronous errno", asyncMissingCode, "ENOENT");

const fileStat = statSync(textFile);
check("lstatSync returns a Stats instance", lstatSync(textFile) instanceof Stats);
check("stat returns a Stats instance", fileStat instanceof Stats);
eq(
	"Stats exposes Node numeric fields in property order",
	Object.keys(fileStat).join(","),
	"dev,mode,nlink,uid,gid,rdev,blksize,ino,size,blocks,atimeMs,mtimeMs,ctimeMs,birthtimeMs",
);
check("stat file isFile", fileStat.isFile());
eq("stat file isDirectory", fileStat.isDirectory(), false);
eq("stat file isBlockDevice", fileStat.isBlockDevice(), false);
eq("stat file isCharacterDevice", fileStat.isCharacterDevice(), false);
eq("stat file isFIFO", fileStat.isFIFO(), false);
eq("stat file isSocket", fileStat.isSocket(), false);
eq("stat file isSymbolicLink", fileStat.isSymbolicLink(), false);
check("stat exposes finite mtimeMs", fileStat.mtimeMs > 0 && fileStat.mtimeMs < Infinity);
check(
	"stat exposes four finite millisecond timestamps",
	[fileStat.atimeMs, fileStat.mtimeMs, fileStat.ctimeMs, fileStat.birthtimeMs].every(
		(value) => Number.isFinite(value),
	),
);
eq("Stats dates are lazy", Object.hasOwn(fileStat, "mtime"), false);
const materializedMtime = fileStat.mtime;
check(
	"stat exposes lazy Date timestamps",
	fileStat.atime instanceof Date &&
		materializedMtime instanceof Date &&
		fileStat.ctime instanceof Date &&
		fileStat.birthtime instanceof Date,
);
check("Stats date getter caches identity", fileStat.mtime === materializedMtime);
check("Stats date getter materializes an own property", Object.hasOwn(fileStat, "mtime"));
eq(
	"stat mtime Date rounds sub-millisecond timestamps",
	fileStat.mtime.getTime(),
	Math.round(fileStat.mtimeMs),
);
check("stat exposes mode", fileStat.mode > 0);
check("stat exposes size", fileStat.size > 0);
check("stat exposes identity", fileStat.dev >= 0 && fileStat.ino > 0);
check(
	"stat exposes ownership and allocation metadata",
	[
		fileStat.nlink,
		fileStat.uid,
		fileStat.gid,
		fileStat.rdev,
		fileStat.blksize,
		fileStat.blocks,
	].every((value) => Number.isFinite(value) && value >= 0),
);
eq(
	"stat mode agrees with fs constants",
	fileStat.mode & constants.S_IFMT,
	constants.S_IFREG,
);
const dirStat = statSync(nested);
check("stat directory isDirectory", dirStat.isDirectory());
eq("stat directory isFile", dirStat.isFile(), false);
check("stat character device classification", statSync("/dev/null").isCharacterDevice());

const emptyStats = new Stats();
eq("Stats constructor leaves numeric metadata undefined", emptyStats.size, undefined);
check(
	"Stats constructor timestamps are invalid Dates",
	Number.isNaN(emptyStats.mtime.getTime()),
);

const hardLink = `${nested}/hard-link.txt`;
linkSync(pathToFileURL(textFile), pathToFileURL(hardLink));
eq("linkSync creates the same inode", statSync(hardLink).ino, statSync(textFile).ino);
eq(
	"linkSync preserves file contents",
	readFileSync(hardLink, "utf8"),
	readFileSync(textFile, "utf8"),
);
const callbackHardLink = `${nested}/callback-hard-link.txt`;
await new Promise<void>((resolve, reject) => {
	linkCallback(textFile, callbackHardLink, (error) => {
		if (error) reject(error);
		else resolve();
	});
});
eq(
	"link callback creates a hard link",
	statSync(callbackHardLink).ino,
	statSync(textFile).ino,
);
const promiseHardLink = `${nested}/promise-hard-link.txt`;
await link(textFile, promiseHardLink);
eq(
	"promise link creates a hard link",
	statSync(promiseHardLink).ino,
	statSync(textFile).ino,
);

const symbolicLink = `${nested}/symbolic-link.txt`;
symlinkSync("utf8.txt", pathToFileURL(symbolicLink), "file");
check("symlinkSync creates a symbolic link", lstatSync(symbolicLink).isSymbolicLink());
check("statSync follows a symbolic link", statSync(symbolicLink).isFile());
eq("readlinkSync defaults to UTF-8", readlinkSync(symbolicLink), "utf8.txt");
const symbolicTargetBuffer = readlinkSync(pathToFileURL(symbolicLink), "buffer");
check("readlinkSync supports Buffer results", Buffer.isBuffer(symbolicTargetBuffer));
eq(
	"readlinkSync Buffer preserves target bytes",
	symbolicTargetBuffer.toString(),
	"utf8.txt",
);
eq(
	"readlinkSync supports arbitrary encodings",
	readlinkSync(symbolicLink, "hex"),
	"757466382e747874",
);

const callbackSymbolicLink = `${nested}/callback-symbolic-link.txt`;
await new Promise<void>((resolve, reject) => {
	symlinkCallback("bytes.bin", callbackSymbolicLink, "file", (error) => {
		if (error) reject(error);
		else resolve();
	});
});
const callbackSymbolicTarget = await new Promise<Buffer>((resolve, reject) => {
	readlinkCallback(callbackSymbolicLink, { encoding: "buffer" }, (error, target) => {
		if (error) reject(error);
		else resolve(target);
	});
});
eq(
	"readlink callback supports Buffer results",
	callbackSymbolicTarget.toString(),
	"bytes.bin",
);
const promiseSymbolicLink = `${nested}/promise-symbolic-link.txt`;
await symlink("opened.txt", promiseSymbolicLink);
eq(
	"promise readlink supports encodings",
	await readlink(promiseSymbolicLink, "hex"),
	"6f70656e65642e747874",
);

let invalidSymlinkTypeRejected = false;
try {
	symlinkSync(
		"utf8.txt",
		`${nested}/invalid-symbolic-link`,
		"invalid" as Parameters<typeof symlinkSync>[2],
	);
} catch (error) {
	invalidSymlinkTypeRejected = error instanceof TypeError;
}
check("symlinkSync validates the link type", invalidSymlinkTypeRejected);

const entries = readdirSync(nested, { withFileTypes: true });
let sawText = false;
let sawBytes = false;
for (const entry of entries) {
	if (entry.name === "utf8.txt") {
		sawText =
			entry.isFile() &&
			!entry.isDirectory() &&
			!entry.isBlockDevice() &&
			!entry.isCharacterDevice() &&
			!entry.isFIFO() &&
			!entry.isSocket() &&
			!entry.isSymbolicLink();
	}
	if (entry.name === "bytes.bin") {
		sawBytes = entry.isFile() && !entry.isDirectory();
	}
}
check("readdirSync returns text-file Dirent", sawText);
check("readdirSync returns byte-file Dirent", sawBytes);

check(
	"node:fs/promises default exposes methods",
	fsPromises.lstat === lstat &&
		fsPromises.open === open &&
		fsPromises.readdir === readdir,
);
check("promise lstat returns Stats", (await lstat(textFile)).isFile());
eq(
	"promise readFile decodes UTF-8",
	await readFilePromise(textFile, "utf8"),
	"héllo 😀 + sync + promise",
);
check(
	"promise readFile returns Buffer without encoding",
	Buffer.isBuffer(await readFilePromise(textFile)),
);
const scheduledEncoding: { encoding: "utf8" | null } = { encoding: "utf8" };
const scheduledRead = readFilePromise(textFile, scheduledEncoding);
scheduledEncoding.encoding = null;
check(
	"promise readFile observes the queued encoding lookup",
	Buffer.isBuffer(await scheduledRead),
);

async function hasEncodedFile(path: string) {
	return typeof (await readFilePromise(path, "utf8")) === "string";
}
check("promise readFile has an encoded result", await hasEncodedFile(textFile));
let observationReadRejected = false;
try {
	await hasEncodedFile(`${root}/observation-missing`);
} catch (error) {
	observationReadRejected = (error as NodeJS.ErrnoException).code === "ENOENT";
}
check("observing the result preserves read rejection", observationReadRejected);
const promiseOrder = ["before"];
const promisedEntries = readdir(nested, { withFileTypes: true }).then((value) => {
	promiseOrder.push("fulfilled");
	return value;
});
promiseOrder.push("after");
const promiseEntries = await promisedEntries;
eq(
	"promise readdir defers fulfillment",
	promiseOrder.join(","),
	"before,after,fulfilled",
);
check(
	"promise readdir preserves Dirent results",
	promiseEntries.some((entry) => entry.name === "utf8.txt" && entry.isFile()),
);
const promiseDir = `${root}/promise-dir`;
const promiseSource = `${promiseDir}/source.txt`;
const promiseCopy = `${promiseDir}/copy.txt`;
const promiseRenamed = `${promiseDir}/renamed.txt`;
await mkdir(promiseDir, { recursive: true });
await writeFile(promiseSource, "promise data");
await copyFile(promiseSource, promiseCopy);
eq(
	"promise copyFile copies contents",
	await readFilePromise(promiseCopy, "utf8"),
	"promise data",
);
await rename(promiseCopy, promiseRenamed);
check("promise stat returns Stats", (await stat(promiseRenamed)).isFile());
await rm(promiseRenamed);
eq("promise rm removes files", existsSync(promiseRenamed), false);
let promisedMissingCode = "";
try {
	await readdir(`${root}/promise-missing`);
} catch (error) {
	promisedMissingCode = (error as NodeJS.ErrnoException).code ?? "";
}
eq("promise readdir rejects with errno", promisedMissingCode, "ENOENT");

const fileHandlePath = `${root}/file-handle.txt`;
const fileHandle = await open(fileHandlePath, "w+");
check("FileHandle exposes an open descriptor", fileHandle.fd >= 0);
check(
	"FileHandle close is an enumerable own method",
	Object.keys(fileHandle).includes("close"),
);
const fileHandleBytes = Buffer.from("ABC");
const fileHandleBufferWrite = await fileHandle.write(fileHandleBytes, 1, 2, 0);
check(
	"FileHandle buffer write returns a null-prototype result",
	Object.getPrototypeOf(fileHandleBufferWrite) === null &&
		fileHandleBufferWrite.bytesWritten === 2 &&
		fileHandleBufferWrite.buffer === fileHandleBytes,
);
const fileHandleStringWrite = await fileHandle.write("!", 2, "utf8");
check(
	"FileHandle string write preserves the supplied value",
	Object.getPrototypeOf(fileHandleStringWrite) === null &&
		fileHandleStringWrite.bytesWritten === 1 &&
		fileHandleStringWrite.buffer === "!",
);
const fileHandleReadBuffer = Buffer.alloc(3);
const fileHandleRead = await fileHandle.read(fileHandleReadBuffer, 0, 3, 0);
check(
	"FileHandle positional read returns its buffer without moving the offset",
	Object.getPrototypeOf(fileHandleRead) === null &&
		fileHandleRead.bytesRead === 3 &&
		fileHandleRead.buffer === fileHandleReadBuffer &&
		fileHandleReadBuffer.toString() === "BC!",
);
eq(
	"FileHandle readFile consumes from the current descriptor offset",
	await fileHandle.readFile("utf8"),
	"BC!",
);
await fileHandle.writeFile("?");
await fileHandle.appendFile("+");
eq(
	"FileHandle whole-file writes preserve the descriptor position",
	readFileSync(fileHandlePath, "utf8"),
	"BC!?+",
);
check("FileHandle stat returns Stats", (await fileHandle.stat()).isFile());
await fileHandle.truncate(4);
eq("FileHandle truncate resizes the file", (await fileHandle.stat()).size, 4);
await fileHandle.sync();
await fileHandle.datasync();
const detachedClose = fileHandle.close;
await detachedClose();
eq("FileHandle close invalidates fd", fileHandle.fd, -1);
eq("FileHandle close is idempotent", await detachedClose(), undefined);
let closedHandleCode = "";
let closedHandleSyscall = "";
try {
	await fileHandle.stat();
} catch (error) {
	closedHandleCode = (error as NodeJS.ErrnoException).code ?? "";
	closedHandleSyscall = (error as NodeJS.ErrnoException).syscall ?? "";
}
eq("closed FileHandle rejects with EBADF", closedHandleCode, "EBADF");
eq("closed FileHandle preserves the syscall", closedHandleSyscall, "fstat");

const defaultReadHandle = await open(fileHandlePath);
eq(
	"fs.promises.open defaults flags to read-only",
	await defaultReadHandle.readFile("utf8"),
	"BC!?",
);
await defaultReadHandle.close();

copyFileSync(textFile, copiedFile);
eq(
	"copyFileSync copies contents",
	readFileSync(copiedFile, "utf8"),
	"héllo 😀 + sync + promise",
);
check(
	"realpathSync resolves an existing path",
	realpathSync(copiedFile).endsWith("/a/b/copied.txt"),
);
const temporary = mkdtempSync(`${root}/temporary-`);
check("mkdtempSync creates a unique directory", statSync(temporary).isDirectory());
const textDisposable = mkdtempDisposableSync(`${root}/disposable-`);
check(
	"mkdtempDisposableSync defaults to a text path",
	typeof textDisposable.path === "string",
);
textDisposable.remove();
const disposable = mkdtempDisposableSync(`${root}/disposable-`, "buffer");
check(
	"mkdtempDisposableSync preserves a Buffer path",
	typeof disposable.path === "object",
);
check("mkdtempDisposableSync creates the directory", existsSync(disposable.path));
disposable.remove();
check("mkdtempDisposableSync removes the directory", !existsSync(disposable.path));
const promisedDisposable = await mkdtempDisposable(`${root}/disposable-`, {
	encoding: "buffer",
});
check(
	"mkdtempDisposable preserves a Buffer path",
	typeof promisedDisposable.path === "object",
);
check("mkdtempDisposable creates the directory", existsSync(promisedDisposable.path));
await promisedDisposable.remove();
check("mkdtempDisposable removes the directory", !existsSync(promisedDisposable.path));

writeFileSync(renameSource, "replacement");
writeFileSync(renameDestination, "old");
renameSync(renameSource, renameDestination);
eq("renameSync removes source", existsSync(renameSource), false);
eq(
	"renameSync overwrites destination",
	readFileSync(renameDestination, "utf8"),
	"replacement",
);

let renameCode = "";
let renameSyscall = "";
let renamePath = "";
let renameDest = "";
let renameMessage = "";
try {
	renameSync(renameSource, renameDestination);
} catch (error) {
	const fsError = error as Error & {
		code?: string;
		syscall?: string;
		path?: string;
		dest?: string;
	};
	renameCode = fsError.code ?? "";
	renameSyscall = fsError.syscall ?? "";
	renamePath = fsError.path ?? "";
	renameDest = fsError.dest ?? "";
	renameMessage = fsError.message;
}
eq("renameSync missing source code", renameCode, "ENOENT");
eq("renameSync missing source syscall", renameSyscall, "rename");
eq("renameSync missing source path", renamePath, renameSource);
eq("renameSync missing source dest", renameDest, renameDestination);
check(
	"renameSync missing source message includes both paths",
	renameMessage.includes(renameSource) && renameMessage.includes(renameDestination),
);

rmSync(temporary, { recursive: true, force: true });
eq("rmSync recursively removes a directory", existsSync(temporary), false);
rmSync(`${root}/already-missing`, { recursive: true, force: true });
unlinkSync(copiedFile);
eq("unlinkSync removes a file", existsSync(copiedFile), false);
writeFileSync(copiedFile, "delete me");
await unlink(copiedFile);
eq("promise unlink removes a file", existsSync(copiedFile), false);

let missingCode = "";
let missingSyscall = "";
let missingPath = "";
try {
	statSync(`${root}/missing`);
} catch (error) {
	const fsError = error as { code?: string; syscall?: string; path?: string };
	missingCode = fsError.code ?? "";
	missingSyscall = fsError.syscall ?? "";
	missingPath = fsError.path ?? "";
}
eq("errno error code", missingCode, "ENOENT");
eq("errno error syscall", missingSyscall, "stat");
eq("errno error path", missingPath, `${root}/missing`);

const typedArrayData = new Uint16Array([0x1234, 0xabcd]);
writeFileSync(`${root}/typed-array`, typedArrayData);
const typedArrayBytes = new Uint8Array(typedArrayData.buffer);
const typedArrayReadback = readFileSync(`${root}/typed-array`);
check(
	"writeFileSync accepts every TypedArray byte view",
	typedArrayReadback.length === typedArrayBytes.length &&
		typedArrayReadback.every((byte, index) => byte === typedArrayBytes[index]),
);
const dataViewSource = new Uint8Array([9, 8, 7, 6]);
writeFileSync(`${root}/data-view`, new DataView(dataViewSource.buffer, 1, 2));
eq(
	"writeFileSync honors DataView bounds",
	readFileSync(`${root}/data-view`).join(","),
	"8,7",
);

const bufferedTextPath = Buffer.from(textFile);
check(
	"filesystem PathLike accepts Uint8Array paths",
	statSync(bufferedTextPath).isFile(),
);
eq("existsSync accepts Uint8Array paths", existsSync(bufferedTextPath), true);
const textFileUrl = pathToFileURL(textFile);
check("filesystem PathLike accepts file URL objects", statSync(textFileUrl).isFile());
eq(
	"readFileSync accepts file URL objects",
	readFileSync(textFileUrl, "utf8"),
	"héllo 😀 + sync + promise",
);
const escapedUrlPath = `${nested}/url encoded-😀.txt`;
writeFileSync(escapedUrlPath, "escaped URL path");
eq(
	"file URL PathLike decodes percent-escaped UTF-8",
	readFileSync(pathToFileURL(escapedUrlPath), "utf8"),
	"escaped URL path",
);
const queriedTextFileUrl = new URL(`${textFileUrl.href}?ignored=yes#fragment`);
eq(
	"file URL PathLike ignores query and fragment",
	readFileSync(queriedTextFileUrl, "utf8"),
	"héllo 😀 + sync + promise",
);
eq(
	"existsSync returns false for non-file URL objects",
	existsSync(new URL("https://example.com/not-a-path")),
	false,
);
const encodedSlashUrl = new URL(`${pathToFileURL(nested).href}/encoded%2Fslash`);
eq("existsSync quietly rejects encoded URL slashes", existsSync(encodedSlashUrl), false);
let encodedSlashRejected = false;
try {
	statSync(encodedSlashUrl);
} catch (error) {
	encodedSlashRejected = error instanceof TypeError;
}
check("filesystem operations reject encoded URL slashes", encodedSlashRejected);
eq(
	"existsSync returns false for invalid types",
	existsSync(42 as unknown as string),
	false,
);
let numericPathRejected = false;
try {
	statSync(42 as unknown as string);
} catch (error) {
	numericPathRejected = error instanceof TypeError;
}
check("filesystem operations reject coerced numeric paths", numericPathRejected);

const nulPath = `${root}/nul-prefix\0suffix`;
eq("existsSync returns false for NUL paths", existsSync(nulPath), false);
rejectsNul("readFileSync rejects NUL in path", () => readFileSync(nulPath, "utf8"));
rejectsNul("writeFileSync rejects NUL in path", () => writeFileSync(nulPath, "bad"));
rejectsNul("chmodSync rejects NUL in path", () => chmodSync(nulPath, 0o600));
rejectsNul("statSync rejects NUL in path", () => statSync(nulPath));
rejectsNul("readdirSync rejects NUL in path", () => readdirSync(nulPath));
rejectsNul("mkdirSync rejects NUL in path", () => mkdirSync(nulPath));
eq(
	"NUL path did not truncate to a filesystem prefix",
	existsSync(`${root}/nul-prefix`),
	false,
);

let passed = 0;
for (const [name, ok] of results) {
	if (ok) {
		passed++;
	} else {
		console.log(`FAIL: ${name}`);
	}
}
console.log(`RESULT ${passed}/${results.length}`);
