const log = [];
function part(name, text) {
	return {
		toString() {
			log.push("text " + name);
			return text;
		},
		valueOf() {
			log.push("value " + name);
			return 0;
		},
	};
}
function read(name, value) {
	log.push("read " + name);
	return value;
}

function chain(a, b, c) {
	return "".concat(read("a", a), " ").concat(read("b", b), "-", read("c", c)).concat("!");
}

function guarded(a, b) {
	let made = "none";
	try {
		made = "<".concat(a, ">");
		made = made + "[".concat(b, "]").concat(a);
	} catch (error) {
		return made + " " + error.name;
	}
	return made;
}

function* paused(a) {
	return ""
		.concat(yield "first", "/")
		.concat(yield a, "/")
		.concat(a);
}

function branches(a, b) {
	return "".concat(a ? "yes" : b, ":").concat(a || b ? "any" : "none").length;
}

for (let round = 0; round < 3; round++) {
	console.log(chain(part("a", "A"), part("b", "é"), part("c", "界\ud800")));
	console.log(log.splice(0).join(","));
}
for (const values of [
	[1, -0, 1.5],
	[null, undefined, true],
	[[1, [2, 3]], {}, 10n ** 20n],
	["", "", ""],
	["x".repeat(40), 2 ** 53, "y".repeat(40)],
])
	console.log(chain(...values));
log.length = 0;

console.log(guarded("a", 1));
console.log(guarded("a", Symbol("b")));
console.log(guarded(Symbol("a"), "b"));
console.log(guarded("a", { toString: null, valueOf: null }));

const steps = paused(7);
console.log(steps.next().value, steps.next("x").value, steps.next("y").value);
console.log(branches(1, 0), branches(0, 1), branches(0, ""));

const list = [1, 2, 3];
console.log("none".concat(), "".concat(), "".concat(...list, "end"), "a"?.concat?.("b"));
console.log("".concat.length, "".concat.call("x", 1), typeof "a".concat);
console.log("lone ".concat("surrogate \ud83d").concat("\ude00"));
