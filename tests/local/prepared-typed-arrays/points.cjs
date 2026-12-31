module.exports = Uint8ClampedArray.from(
	Array.from("abcdefghijklmnopqrstuvwxyz😀éß日本語\0"),
	(point, index) => {
		let shift = 0;
		for (let step = 0; step < 3; step++) shift += step;
		return point.charCodeAt(0) - index + shift + 1.5;
	},
);
