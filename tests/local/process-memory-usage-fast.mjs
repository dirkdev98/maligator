function check(value, message) {
	if (!value) throw new Error(message);
}

const baseline = process.memoryUsage().arrayBuffers;
// This size uses an external store even after a clone chooses its own backing.
const fixedLength = 384;

function transferManagedBacking() {
	const length = 300;
	const source = new ArrayBuffer(length);
	new Uint8Array(source)[length - 1] = 97;
	check(
		process.memoryUsage().arrayBuffers === baseline,
		"small fixed backing uses heap memory",
	);
	const copy = structuredClone(source, { transfer: [source] });
	check(
		source.byteLength === 0 &&
			copy.byteLength === length &&
			new Uint8Array(copy)[length - 1] === 97 &&
			process.memoryUsage().arrayBuffers === baseline,
		"transferring the managed backing preserves its contents without reserving external bytes",
	);
}

function exercise() {
	const source = new ArrayBuffer(512, { maxByteLength: 1024 });
	check(
		process.memoryUsage().arrayBuffers === baseline + 1024,
		"resizable buffer counts reserved capacity",
	);
	source.resize(16);
	check(
		process.memoryUsage().arrayBuffers === baseline + 1024,
		"resize retains backing capacity",
	);
	const moved = source.transferToFixedLength(fixedLength);
	check(
		source.byteLength === 0 && moved.byteLength === fixedLength,
		"store moved to fixed buffer",
	);
	check(
		process.memoryUsage().arrayBuffers === baseline + 1024,
		"move preserves one backing owner",
	);
	const copied = structuredClone(moved);
	check(
		process.memoryUsage().arrayBuffers === baseline + 1024 + fixedLength,
		"clone adds one destination backing",
	);
	const transferred = structuredClone(copied, { transfer: [copied] });
	const usage = process.memoryUsage();
	check(
		copied.byteLength === 0 && transferred.byteLength === fixedLength,
		"clone transfer detached source",
	);
	check(
		usage.arrayBuffers === baseline + 1024 + fixedLength &&
			usage.external >= usage.arrayBuffers &&
			usage.heapTotal >= usage.heapUsed,
		"serialization moves the backing without changing total ownership",
	);
	check(
		moved.byteLength === fixedLength && new Uint8Array(moved)[0] === 0,
		"moved backing remains live",
	);
	check(transferred.byteLength === fixedLength, "transferred backing remains live");
}

transferManagedBacking();
exercise();
const collect = globalThis.__mal_collect_garbage;
check(typeof collect === "function", "host GC hook is available");
collect();
check(
	process.memoryUsage().arrayBuffers <= baseline,
	"collection releases ordinary backings",
);
console.log("process-memory-usage-fast PASS");
