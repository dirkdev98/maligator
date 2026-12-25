// `vector` always is the declared function, so the loop needs neither a call nor an object.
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
const kind = kinds.get("mirrored");
console.log(kind(7).x);
