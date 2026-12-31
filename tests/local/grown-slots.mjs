// Objects whose fields don't fit in their cells get one more from a site that has only stored to
// objects that have it.
const shared = { kind: "grown" };
function grown(count) {
	const object = Object.create(shared);
	for (let i = 0; i < count; i++) object["f" + i] = i;
	return object;
}
const counts = [2, 4, 5, 6, 8, 10, 12, 16, 20];
for (let round = 0; round < 3; round++) {
	const marked = counts.map(grown);
	for (const object of marked) object.mark = "first";
	const others = counts.map(grown);
	for (const object of [...marked, ...others, ...marked]) object.mark = round;
	for (const object of [...marked, ...others])
		console.log(object.kind, object.mark, object.f0, Object.entries(object).join(" "));
}
