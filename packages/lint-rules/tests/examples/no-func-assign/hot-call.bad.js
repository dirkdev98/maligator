// `vector` is reassigned below, so every call of it stays a call and allocates its result.
function vector(x) {
	return { x, y: 1 };
}

function mirrored(x) {
	return { x: -x, y: -1 };
}

const kinds = new Map([["mirrored", mirrored]]);
let total = 0;
for (let step = 0; step < 10_000; step++) {
	const { x, y } = vector(step);
	total += x + y;
}
console.log(total);
vector = kinds.get("mirrored");
console.log(vector(7).x);
