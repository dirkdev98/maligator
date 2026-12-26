// Callbacks written at the call while the program changes what the array methods build on.
const log = [];
const note = (...values) => log.push(JSON.stringify(values));

function visit(list) {
	const seen = [];
	list.forEach((item, at) => {
		seen.push(at, item);
	});
	return seen;
}
const doubled = (list) => list.map((item) => item + item);
const kept = (list) => list.filter((item) => item !== 1);
const firstOf = (list) => list.find((item) => typeof item === "string");
const total = (list) => list.reduce((sum, item) => sum + item, "");

function all(name, list) {
	note(name, visit(list), doubled(list), kept(list), firstOf(list) ?? null, total(list));
}

const holes = [1, , 3];
all("holes", holes);
Object.prototype[1] = "inherited";
all("element of Object.prototype", holes);
delete Object.prototype[1];
Array.prototype[1] = "nearer";
all("element of Array.prototype", holes);
delete Array.prototype[1];
all("holes again", holes);

// A callback fills a hole through the prototype after the loop started.
note(
	"during",
	holes.map((item, at) => {
		if (at === 0) Array.prototype[1] = "late";
		return item;
	}),
);
delete Array.prototype[1];

const { map, forEach } = Array.prototype;
Array.prototype.map = function (callback) {
	return ["replaced", callback(20, 0, this)];
};
all("another map", holes);
Array.prototype.map = map;
Array.prototype.map = Array.prototype.filter;
all("another builtin in the map slot", holes);
Array.prototype.map = map;
Array.prototype.forEach = function (callback) {
	forEach.call(this, (item, at) => callback(item, at + 100, this));
};
all("another forEach", holes);
Array.prototype.forEach = forEach;

class Made {
	constructor(length) {
		this.made = length ?? "none";
	}
}
Array.prototype.constructor = { [Symbol.species]: Made };
note("species", doubled(holes) instanceof Made, kept(holes) instanceof Made);
Array.prototype.constructor = Array;
note("species again", Array.isArray(doubled(holes)), Array.isArray(kept(holes)));

const foreign = Object.setPrototypeOf([1, 2, 3], {
	__proto__: Array.prototype,
	map: () => "own chain",
});
note("another prototype", doubled(foreign), visit(foreign));
console.log(log.join("\n"));
