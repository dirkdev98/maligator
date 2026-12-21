function read(head, ...values) {
	return [head, values[-0], values[1], values[2]].map(String).join(",");
}

function readArguments(head, ...values) {
	arguments[1] = "changed";
	return values[0].name + ":" + String(arguments[1]);
}

function escape(...values) {
	return values;
}

function readAfterCall(call, ...values) {
	return values[0].name + call() + values[1].name;
}

function readMissing(...values) {
	return values[2] + ":" + values[0];
}

const saved = [];
Object.defineProperty(Array.prototype, "2", {
	configurable: true,
	get() {
		saved.push(this);
		this[0] = "updated";
		return "get";
	},
});
let missing;
let present;
try {
	missing = readMissing("original");
	present = readMissing("own", "middle", "last");
} finally {
	delete Array.prototype[2];
}

console.log(read());
console.log(read("head", undefined, "middle", "last"));
console.log(read("head", 1, 2, 3, 4));
console.log(readArguments("head", { name: "original" }));
console.log(escape(1, 2, 3, 4).join(","));
console.log(readAfterCall(() => ":", { name: "left" }, { name: "right" }));
console.log(missing, present, saved.length, Array.isArray(saved[0]), saved[0][0]);
