// Appends that share one buffer must never let one result observe another's bytes.
function grow(seed, count, piece) {
	let text = seed;
	for (let index = 0; index < count; index++) text += piece(index);
	return text;
}

const lines = [];
for (const length of [16, 17, 31, 32, 33]) {
	const bytes = Array.from({ length }, (_, i) => 0xc0 + i);
	const part = String.fromCharCode(...bytes);
	lines.push(part + "!", "?" + part, "(".concat(part, ")"));
}
const base = grow("start:", 80, (index) => `${index},`);
const left = base + "LEFT";
const right = base + "RIGHT";
const leftAgain = left + "!";
lines.push(
	`branches ${left.slice(-12)} ${right.slice(-12)} ${leftAgain.slice(-6)} ${base.length}`,
);

const frozen = base.slice(0);
const extended = base + "-more";
lines.push(
	`slice ${frozen === base} ${frozen.length} ${extended.endsWith("-more")} ${frozen.endsWith(",")}`,
);

const wide = grow("latin:", 180, (index) => (index === 140 ? "☃" : "x"));
lines.push(
	`encoding ${wide.length} ${wide.indexOf("☃")} ${wide.charCodeAt(146)} ${wide.at(-1)}`,
);

const widened = grow("w:", 180, (index) => String.fromCharCode(97 + (index % 26)));
const unit = widened.charCodeAt(30);
const afterWiden = widened + "é" + "tail";
lines.push(`widen ${unit} ${afterWiden.slice(-5)} ${afterWiden.length}`);

const keys = new Map();
for (let round = 0; round < 3; round++)
	keys.set(
		grow("key", 30, (index) => index % 10),
		round,
	);
lines.push(`hash ${keys.size} ${keys.get(grow("key", 30, (index) => index % 10))}`);

// A key that grows can take over the hash it had. A copy made of its units has its own.
const grown = new Map();
let missing = 0;
for (const pieces of [
	["a", "bcd", "\u00e9", "0123456789".repeat(3), "e"],
	["a", "\u2603", "\u00e9f", "0123456789".repeat(3)],
]) {
	let key = "key ";
	for (let index = 0; index < 40; index++) {
		key += index === 25 ? key : pieces[index % pieces.length];
		grown.set(key, index);
		if (grown.get(key.split("").join("")) !== index) missing++;
	}
}
lines.push(`grown keys ${grown.size} ${missing}`);

const object = {};
object[grow("prop", 25, () => "p")] = 7;
lines.push(
	`property ${Object.keys(object)[0].length} ${object["prop" + "p".repeat(25)]}`,
);

let churn = "";
const kept = [];
for (let index = 0; index < 3000; index++) {
	churn += String(index % 7);
	if (index % 500 === 0) kept.push(churn);
	if (index % 97 === 0) [].push({ index, text: `t${index}` });
}
lines.push(
	`churn ${churn.length} ${kept.map((text) => text.length).join(",")} ${kept[3].slice(-4)}`,
);

console.log(lines.join("\n"));
