const buffer = new ArrayBuffer(4);
const owner = { column: new Uint8Array(buffer) };
owner.column[2] = 37;

function read(owner) {
	return owner.column[2];
}

const before = read(owner);
const moved = buffer.transfer();
const detachedRead = read(owner);
owner.column[2] = 91;
let fillError = "";
try {
	owner.column.fill(8);
} catch (error) {
	fillError = error.name;
}
console.log(
	JSON.stringify({
		before,
		detachedRead: String(detachedRead),
		detachedLength: owner.column.length,
		movedValue: new Uint8Array(moved)[2],
		fillError,
	}),
);
