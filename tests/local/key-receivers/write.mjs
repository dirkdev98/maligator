// A value used as a computed name is converted to a property key, which calls its own
// `Symbol.toPrimitive` with the value as `this`. The hook reaches a service through it that
// the rest of the program doesn't show.
const pick = (name) => typeof Intl[name];
Object.defineProperty(pick, Symbol.toPrimitive, {
	value() {
		return `k${this("DisplayNames")}`;
	},
});
const holder = {};
holder[pick] = 1;
console.log(Object.keys(holder));
