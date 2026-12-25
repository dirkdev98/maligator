// Iterating `arguments` needs the object, which every call then allocates.
function sum() {
	let total = 0;
	for (const value of arguments) total += value;
	return total;
}

let total = 0;
for (let round = 0; round < 10_000; round++) total += sum(round, 1, 2);
console.log(total);
