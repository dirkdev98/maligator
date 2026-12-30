// Loops whose counter starts at a Number from outside them, which can be below zero.

function remainders(text, from, until) {
	let sum = 0;
	for (let at = from; at < until; at++)
		sum += (text.charCodeAt(at % 5) | 0) * 3 + (text.charCodeAt(at + 1) | 0);
	return sum;
}
function distances(text, from, until) {
	let sum = 0;
	for (let at = from; at < until; at++)
		sum += (text.charCodeAt(at % until) | 0) + (text.charCodeAt(until - at) | 0);
	return sum;
}
for (const from of [-10, -7, -2, -0, 0, 3, -(2 ** 31)])
	console.log(
		from,
		remainders("defghijklmnop", from, Math.min(from + 16, 6)),
		distances("defghijklmnop", from, Math.min(from + 16, 6)),
	);
