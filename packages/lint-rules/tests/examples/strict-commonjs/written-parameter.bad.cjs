// Without "use strict", `arguments` follows the write to `value`, so every call allocates
// the object that links the two.
function clamp(value, limit) {
	if (value > limit) value = limit;
	return arguments[2] === undefined ? value : value + arguments[2];
}

let total = 0;
for (let value = 0; value < 10_000; value++) total += clamp(value, 100, 1);
module.exports = clamp;
console.log(total);
