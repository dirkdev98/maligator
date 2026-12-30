function weigh(first, last) {
	const weights = [first, undefined, last];
	return weights[0] + (weights[1] ?? 1) + weights[2];
}

let total = 0;
for (let round = 0; round < 10_000; round++) total += weigh(round, 2);
console.log(total);
