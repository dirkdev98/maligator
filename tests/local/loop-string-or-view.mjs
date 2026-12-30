// A value that a loop reads by `charCodeAt` and by an accessor of a `DataView`.

const view = new DataView(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer);
const both = new DataView(view.buffer);
both.charCodeAt = (at) => at * 10;

function stringFirst(source) {
	let sum = 0;
	for (let at = 0; at < 8; at++)
		sum += typeof source === "string" ? source.charCodeAt(at) : source.getUint8(at);
	return sum;
}
function viewFirst(source) {
	let sum = 0;
	for (let at = 0; at < 8; at++)
		sum += typeof source === "object" ? source.getUint8(at) : source.charCodeAt(at);
	return sum;
}
function always(source) {
	let sum = 0;
	for (let at = 0; at < 8; at++) sum += source.getUint8(at) - source.charCodeAt(at);
	return sum;
}

for (const read of [stringFirst, viewFirst, always])
	for (const source of ["abcdefgh", "\u20acbcdefgh", view, both])
		try {
			console.log(read.name, read(source));
		} catch (error) {
			console.log(read.name, error.constructor.name);
		}
