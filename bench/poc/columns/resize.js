const buffer = new ArrayBuffer(8, { maxByteLength: 16 });
const tracking = new Int32Array(buffer);
const owner = { fixed: new Int32Array(buffer, 0, 2) };
tracking[0] = 42;
tracking[1] = -9;

function read(owner, tracking) {
	return [owner.fixed[0], tracking[0], tracking[1]];
}

const before = read(owner, tracking);
buffer.resize(4);
const shrunk = read(owner, tracking);
owner.fixed[0] = 91;
let fillError = "";
try {
	owner.fixed.fill(8);
} catch (error) {
	fillError = error.name;
}
buffer.resize(16);
const grown = read(owner, tracking);
owner.fixed[1] = -7;
console.log(
	JSON.stringify({
		before,
		shrunk: [String(shrunk[0]), shrunk[1], String(shrunk[2])],
		grown,
		fillError,
		fixedLength: owner.fixed.length,
		trackingLength: tracking.length,
		valueAfterWrite: tracking[1],
	}),
);
