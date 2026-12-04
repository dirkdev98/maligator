// Captured lets that only ever hold Strings, including lone surrogates, next to cells
// that leave String.
const results = [];
const units = (value) =>
	typeof value === "string"
		? [...value].map((part) =>
				part.length === 1 ? part.charCodeAt(0).toString(16) : part,
			)
		: value;
const record = (label, value) =>
	results.push([label, Array.isArray(value) ? value.map(units) : units(value)]);

function makeAppends() {
	let text = "";
	let mixed = "";
	const appendText = (suffix) => (text += suffix);
	const appendMixed = (suffix) => (mixed += suffix);
	const overwrite = () => {
		text = "\ud83d";
		mixed = 7;
	};
	return { appendText, appendMixed, overwrite, read: () => [text, mixed] };
}
const appends = makeAppends();
const beforeOverwrite = [appends.appendText("a"), appends.appendMixed("b")];
appends.overwrite();
record("appends", [
	...beforeOverwrite,
	appends.appendText(1),
	appends.appendText("\udc00"),
	appends.appendMixed(1),
	...appends.read(),
]);

function concatenations() {
	const slot = 2;
	let value = "abc";
	const concatenate = () => {
		let text = "";
		for (let i = 0; i < 3; i++) text += value + (i + slot);
		return text;
	};
	const seen = [concatenate()];
	// A slice of a two-byte parent can hold only Latin-1 units.
	const narrow = ("一" + "b".repeat(100)).slice(1);
	for (const next of ["\ud83d", "\udc00x", "一", "😀", "", "\xe9", narrow]) {
		value = next;
		seen.push(concatenate(), -1 + value, value + -2147483648);
	}
	return seen;
}
record("concatenations", concatenations());

function splits() {
	let text = "aba";
	const split = (limit) => text.split("a", limit).join("|");
	const splitUnits = () => text.split("").join(",");
	const seen = [];
	for (const next of ["aba", "a\udc00a", "\ud83da\ude00", "", "aaa"]) {
		text = next;
		seen.push(split(0), split(1), split(), split(-1), splitUnits(), text.length);
	}
	return seen;
}
record("splits", splits());

function poisoned() {
	let label = "start";
	const read = () => [typeof label, label.length];
	const before = read();
	const poison = () => {
		label = { length: 3 };
	};
	poison();
	return [before, read()];
}
record("poisoned", poisoned());

function temporalDeadZone() {
	const read = () => label.split("").length;
	const caught = [];
	try {
		read();
	} catch (error) {
		caught.push(error.constructor.name);
	}
	let label = "ab";
	return [caught, read()];
}
record("tdz", temporalDeadZone());

function allocating() {
	let log = "";
	const keep = [];
	const visit = (round) => {
		log += round % 3 === 0 ? "\udc00" : String.fromCharCode(97 + (round % 26));
		if (log.length > 64) log = log.slice(32);
		keep.push(log.split("\udc00", 2).join("|"));
		if (keep.length > 64) keep.length = 0;
	};
	for (let round = 0; round < 2000; round++) visit(round);
	return [log, keep.length, keep[keep.length - 1]];
}
record("allocating", allocating());

console.log(JSON.stringify(results));
