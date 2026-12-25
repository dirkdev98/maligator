// A rest parameter is an array, whose iteration is inlined.
function sum(...values) {
	let total = 0;
	for (const value of values) total += value;
	return total;
}

let total = 0;
for (let round = 0; round < 10_000; round++) total += sum(round, 1, 2);
console.log(total);
