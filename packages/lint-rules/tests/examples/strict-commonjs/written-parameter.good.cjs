"use strict";
// Strict `arguments` keeps what the caller passed, so no call needs the object.
function clamp(value, limit) {
	if (value > limit) value = limit;
	return arguments[2] === undefined ? value : value + arguments[2];
}

let total = 0;
for (let value = 0; value < 10_000; value++) total += clamp(value, 100, 1);
module.exports = clamp;
console.log(total);
