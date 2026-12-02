const file = new File([new Uint8Array([0, 17, 34, 51, 255])], "sample.bin", {
	type: "application/octet-stream",
});
for (const bounds of [
	[],
	[1.5, 3.5, "Text/PLAIN"],
	[-2.5, undefined, "invalid\n"],
	[-Infinity, Infinity],
	[4, 1],
	[NaN, null],
]) {
	const slice = file.slice(...bounds);
	console.log(
		JSON.stringify([
			Object.getPrototypeOf(slice) === Blob.prototype,
			slice.type,
			[...(await slice.bytes())],
		]),
	);
}
const order = [];
const start = {
	valueOf() {
		order.push("start");
		return 0;
	},
};
const end = {
	valueOf() {
		order.push("end");
		return 1;
	},
};
const type = {
	toString() {
		order.push("type");
		return "TEXT/PLAIN";
	},
};
file.slice(start, end, type);
try {
	Blob.prototype.slice.call({}, start);
} catch (error) {
	order.push(error.name);
}
console.log(order.join(","));
