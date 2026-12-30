"use strict";

var Phase;
(function (phase) {
	phase[(phase["Ready"] = 3)] = "Ready";
	phase[(phase["Done"] = 8)] = "Done";
})(Phase || (Phase = {}));
class Reader {
	read() {
		return () => Phase.Ready;
	}
	shadow(Phase) {
		return Phase.Ready;
	}
}
const reader = new Reader();
const privateReads = [Phase.Done, reader.read()(), reader.shadow({ Ready: 20 })];

let before;
try {
	before = readLate();
} catch (error) {
	before = error.name;
}
var Late;
(function (phase) {
	phase[(phase["Ready"] = 9)] = "Ready";
})(Late || (Late = {}));
function readLate() {
	return Late.Ready;
}

var Mutable;
(function (phase) {
	phase[(phase["Ready"] = 10)] = "Ready";
})(Mutable || (Mutable = {}));
const readMutable = () => Mutable.Ready;
const beforeMutation = readMutable();
let getterCalls = 0;
Object.defineProperty(Mutable, "Ready", {
	get() {
		getterCalls++;
		return 30;
	},
});
const afterMutation = readMutable();

var Escaped;
(function (phase) {
	phase[(phase["Ready"] = 11)] = "Ready";
})(Escaped || (Escaped = {}));
const readEscaped = () => Escaped.Ready;
const beforeEscape = readEscaped();
const escape = (phase) => (phase.Ready = 42);
escape(Escaped);

var Signed;
(function (phase) {
	phase[(phase["-1"] = 5)] = "-1";
	phase[(phase["Below"] = -1)] = "Below";
})(Signed || (Signed = {}));

// `exports` is the wrapper's parameter, which `module.exports` also reaches.
var exports;
(function (phase) {
	phase[(phase["Ready"] = 12)] = "Ready";
})(exports || (exports = {}));
module.exports.Ready = 13;

console.log(
	JSON.stringify({
		"private reads follow lexical binding through nested closures": privateReads,
		"a hoisted reader can run before its enum initializes": [before, readLate()],
		"replacing an enum value with an accessor still calls the getter": [
			beforeMutation,
			afterMutation,
			getterCalls,
		],
		"an alias can change an enum value": [beforeEscape, readEscaped()],
		"a member's name can replace an earlier member": [Signed["-1"], Signed.Below],
		"an enum can add to an object that others hold": exports.Ready,
	}),
);
