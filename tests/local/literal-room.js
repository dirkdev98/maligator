// Objects that other code gives more fields. Every line must match Node.

const count = 2000;
const selected = process.env.LITERAL_ROOM_CASE;

/** Prints what a part made, and ends the run when only that part was asked for. */
function report(part, objects) {
	const keys = new Set(objects.map((object) => Object.keys(object).join()));
	const total = objects.reduce((sum, object) => sum + (object.f3 ?? object.id), 0);
	console.log(part, objects.length, total, [...keys].join(" | "));
	if (selected === part) process.exit(0);
}

function complete(object, names, id) {
	for (let at = 0; at < names; at++) object["f" + at] = id + at;
	return object;
}

const made = (create) => Array.from({ length: count }, (_, id) => create(id));

if (selected === undefined || selected === "options")
	report(
		"options",
		made((id) => complete({ id, name: "n" + id }, 14, id)),
	);
if (selected === undefined || selected === "records")
	report(
		"records",
		made((id) => complete({}, 20, id)),
	);
if (selected === undefined || selected === "created") {
	const parent = { inherited: "parent" };
	const records = made((id) => {
		const object = Object.create(parent);
		return complete(object, id % 2 === 0 ? 14 : 16, id);
	});
	console.log(
		"prototypes",
		records.every((record) => Object.getPrototypeOf(record) === parent),
	);
	report("created", records);
}
// Of these only one in forty gets more fields, none of the first ones.
if (selected === undefined || selected === "rare")
	report(
		"rare",
		made((id) => {
			const object = { id };
			return id % 40 === 39 ? complete(object, 12, id) : object;
		}),
	);

/** A field that lies outside of the object's shape. */
class Stamped extends function (object) {
	return object;
} {
	#mark;
	constructor(object, mark) {
		super(object);
		this.#mark = mark;
	}
	static markOf(object) {
		return object.#mark;
	}
}

// Each step makes one of the first objects of a literal another kind of object, between
// fields that make it ask for more room.
const steps = {
	nothing() {},
	accessor(object) {
		Object.defineProperty(object, "computed", {
			configurable: true,
			enumerable: true,
			get() {
				return this.f1 + 1;
			},
		});
	},
	deletion(object) {
		delete object.f1;
	},
	emptying(object) {
		for (const key of Object.keys(object)) delete object[key];
	},
	reparenting(object) {
		Object.setPrototypeOf(object, { inherited: "from its parent" });
	},
	private(object) {
		new Stamped(object, "marked");
	},
	symbols(object) {
		for (let at = 0; at < 6; at++) object[Symbol.for("room" + at)] = at;
	},
	table(object) {
		complete(object, 300, 1);
		for (let at = 7; at < 300; at++) delete object["f" + at];
	},
	assignment(object) {
		Object.assign(object, complete({}, 30, 2));
	},
};
const describe = (object) =>
	[
		JSON.stringify(object),
		object.inherited,
		object[Symbol.for("room5")],
		Object.getOwnPropertySymbols(object).length,
	].join(" ");
for (const [name, step] of Object.entries(steps)) {
	const kept = [];
	for (let id = 0; id < 9; id++) {
		for (const object of [{}, { id }, { id, at: -id, deep: { id } }]) {
			complete(object, id, id);
			step(object);
			complete(object, 2 + id * 6, id);
			kept.push(object);
		}
	}
	console.log(name, kept.map(describe).join("\n"));
	if (name === "private") console.log(kept.map(Stamped.markOf).join());
}
