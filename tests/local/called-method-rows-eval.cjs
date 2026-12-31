"use strict";
const out = [];
const log = (name, value) => out.push(name + ": " + String(value));
const times = (n, f) => {
	let r;
	for (let i = 0; i < n; i++) r = f(i);
	return r;
};
// Code that `eval` brings.
class Evil {
	say() {
		return "said";
	}
}
const say = (o) => o.say();
const evil = new Evil();
log(
	"eval 0",
	times(20, () => say(evil)),
);
(0, eval)("(p) => { p.say = function () { return 'evaluated'; }; }")(Evil.prototype);
log("eval 1", say(evil) + times(20, () => say(evil)));
console.log(out.join("\n"));
