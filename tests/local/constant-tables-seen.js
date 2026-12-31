// Literals of constants that code only looks something up in, while a prototype has something for
// the key. A getter sees the literal, which has to be another one each time.
const own = (key) => ({ a: 1, b: 2 })[key];
const listed = (key) => ["a", "b", "c", "d", "e"][key];
console.log(own("a"), own("spy"), listed(7), listed(2), own(3));
const seen = [];
Object.defineProperty(Object.prototype, "spy", {
	configurable: true,
	get() {
		seen.push(this);
		if (typeof this === "object") this.a = 100 + seen.length;
		return this;
	},
});
Object.defineProperty(Array.prototype, "7", {
	configurable: true,
	get() {
		seen.push(this);
		this[0] = "changed";
		return "seven";
	},
});
console.log(
	own("spy") === own("spy"),
	own("spy") !== seen[0],
	own("a"),
	seen.length,
	seen.map((it) => Object.entries(it).join(";")).join(" "),
);
console.log(listed(7), listed(0), listed("7"), listed(3), seen.at(-1).length);
delete Object.prototype.spy;
delete Array.prototype[7];
Object.prototype.later = "inherited";
console.log(own("later"), own("spy"), listed("later"), listed(7));
delete Object.prototype.later;
console.log(own("later"), listed("later"));
Object.prototype[3] = "three";
console.log(own(3), own("3"), listed(3), [own(4)].length);
delete Object.prototype[3];
console.log(own(3), listed(9));

// What a getter does to a literal is there for the next read of the same one.
const pair = (one, other) => {
	const table = { a: 1, b: 2 };
	return [table[one], table[other]];
};
const elements = (one, other) => {
	const table = [1, 2, 3, 4];
	return [table[one], table[other]];
};
function inLoop(keys) {
	const found = [];
	for (let round = 0; round < 2; round++) {
		const table = { a: 1, b: 2 };
		for (const key of keys) found.push(table[key]);
	}
	return found;
}
function fromLoop(keys) {
	const found = [];
	for (const key of keys) found.push({ a: 1, b: 2 }[key]);
	return found;
}
for (const prototype of [Object.prototype, Array.prototype])
	Object.defineProperty(prototype, "spy", {
		configurable: true,
		get() {
			this.a = this[0] = 42;
			return this;
		},
	});
const same = (values) => values.map((value) => values.indexOf(value)).join();
for (const read of [pair, elements]) {
	console.log(same(read("spy", "spy")), read("spy", "a")[1], read("spy", 0)[1]);
}
for (const read of [inLoop, fromLoop]) {
	console.log(
		same(read(["spy", "spy", "b"])),
		read(["a", "spy", "a"]).map(Number).join(),
	);
}
delete Object.prototype.spy;
delete Array.prototype.spy;
