// A value used as a computed name is converted to a property key, which calls its own
// `Symbol.toPrimitive` with the value as `this`. Every hook here reaches a service or a global
// through it that the rest of the program doesn't show.
function hooked(pick, hook) {
	Object.defineProperty(pick, Symbol.toPrimitive, { value: hook });
	return pick;
}

const cases = {
	read() {
		const pick = (name) => typeof Intl[name];
		hooked(pick, function () {
			return `k${this("NumberFormat")}`;
		});
		console.log({ kfunction: "found" }[pick]);
	},
	optionalRead() {
		const pick = (name) => typeof Intl[name];
		hooked(pick, function () {
			return `k${this("PluralRules")}`;
		});
		const holder = { kfunction: "found" };
		console.log(holder?.[pick]);
	},
	write() {
		const pick = (name) => typeof Intl[name];
		hooked(pick, function () {
			return `k${this("DisplayNames")}`;
		});
		const holder = {};
		holder[pick] = 1;
		console.log(Object.keys(holder));
	},
	remove() {
		const pick = (name) => typeof Intl[name];
		hooked(pick, function () {
			return `k${this("ListFormat")}`;
		});
		const holder = { kfunction: 1, kundefined: 2 };
		delete holder[pick];
		console.log(Object.keys(holder));
	},
	membership() {
		const pick = (name) => typeof Intl[name];
		hooked(pick, function () {
			return `k${this("Segmenter")}`;
		});
		console.log(pick in { kfunction: 1 });
	},
	methodCall() {
		const pick = (name) => typeof Intl[name];
		hooked(pick, function () {
			return `k${this("RelativeTimeFormat")}`;
		});
		console.log({ kfunction: () => "called", kundefined: () => "missed" }[pick]());
	},
	globalObjectRead() {
		globalThis[Symbol.toPrimitive] = function () {
			return `k${typeof this.structuredClone}`;
		};
		console.log({ kfunction: "found" }[globalThis]);
	},
};

const selected = process.env.MAL_KEY_CASE;
for (const [name, run] of Object.entries(cases))
	if (selected === undefined || selected === name) run();
