// Own accessors at sites that meet one, two and more shapes than they keep, whatever halves
// the accessors have. The shape of an object doesn't say that.
const lines = [];
const show = (label, value) => lines.push(`${label}: ${value}`);
const attempt = (run) => {
	try {
		return String(run());
	} catch (error) {
		return error.name;
	}
};
const keep = (value) => ({ value, filler: [value, value] });
const withFields = (count, attributes) => {
	const object = { at: 0 };
	for (let i = 0; i < count; i++) object[`f${i}`] = i;
	return Object.defineProperty(object, "x", { configurable: true, ...attributes });
};
const halves = {
	pair: {
		get() {
			return this.at;
		},
		set(value) {
			this.at = keep(value).value;
		},
	},
	getter: { get: () => -1 },
	setter: {
		set(value) {
			this.at = value;
		},
	},
	neither: { get: undefined, set: undefined },
	native: { get: Object.prototype.valueOf, set: Object.prototype.valueOf },
	proxy: {
		get: new Proxy(() => "proxy", {}),
		set: new Proxy(function (value) {
			this.at = value;
		}, {}),
	},
	bound: {
		get: function () {
			return this.at;
		}.bind({ at: "bound" }),
		set: function (value) {
			this.at = value;
		}.bind({}),
	},
	throws: {
		get() {
			throw new RangeError("get");
		},
		set() {
			throw new RangeError("set");
		},
	},
};
const sites = {
	1: {
		read: (object) => object.x,
		loose: (object, value) => (object.x = value),
		strict(object, value) {
			"use strict";
			return (object.x = value);
		},
	},
	2: {
		read: (object) => object.x,
		loose: (object, value) => (object.x = value),
		strict(object, value) {
			"use strict";
			return (object.x = value);
		},
	},
	9: {
		read: (object) => object.x,
		loose: (object, value) => (object.x = value),
		strict(object, value) {
			"use strict";
			return (object.x = value);
		},
	},
};
for (const [shapes, { read, loose, strict }] of Object.entries(sites))
	for (const [name, half] of Object.entries(halves)) {
		const objects = Array.from({ length: Number(shapes) }, (_, i) => withFields(i, half));
		const seen = { read: new Set(), loose: new Set(), strict: new Set() };
		for (let i = 0; i < 120; i++) {
			const object = objects[i % objects.length];
			seen.loose.add(attempt(() => loose(object, i & 3)));
			seen.strict.add(attempt(() => strict(object, i & 1)));
			seen.read.add(attempt(() => typeof read(object)));
		}
		const results = Object.entries(seen).map(([kind, set]) => `${kind} ${[...set]}`);
		show(
			`${name} of ${shapes}`,
			[...results, objects.map((object) => object.at)].join(" | "),
		);
	}

const set = (object, value) => {
	object.x = value;
	return object.x;
};
const refuse = (object, value) => {
	"use strict";
	object.x = value;
	return object.x;
};
const warm = (object) => {
	for (let i = 0; i < 100; i++) set(object, refuse(object, i));
	return object;
};
const frozen = Object.freeze(warm(withFields(0, halves.pair)));
show("frozen", [set(frozen, 1), attempt(() => refuse(frozen, 1))]);
const above = warm(withFields(1, halves.pair));
const below = Object.create(above);
show("prototype", [set(below, "below"), above.at, set(above, "above"), below.at]);
const changed = warm(withFields(0, halves.pair));
Object.defineProperty(changed, "x", { get: () => "other", set() {} });
show("another pair", [set(changed, 1), refuse(changed, 2)]);
Object.defineProperty(changed, "x", { set: undefined });
show("without its setter", [set(changed, 1), attempt(() => refuse(changed, 2))]);
Object.defineProperty(changed, "x", { value: "data", writable: true });
show("data", [changed.x, set(changed, 1), refuse(changed, 2)]);
const outgrown = warm(withFields(40, halves.pair));
show("outgrown", [set(outgrown, 1), refuse(outgrown, 2)]);
for (const holder of [[], new Map(), () => {}, /x/]) {
	Object.defineProperty(holder, "x", halves.pair);
	warm(holder);
	show("other holder", [set(holder, 1), refuse(holder, 2)]);
}
console.log(lines.join("\n"));
