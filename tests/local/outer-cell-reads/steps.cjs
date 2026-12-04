exports.step = (value) => value + 1;
exports.scale = (value) => value * 2;
if (globalThis.outerCellReadsTriple) exports.scale = (value) => value * 3;

exports.aliasedReads = function (value) {
	const args = arguments;
	const readAliased = (write) => {
		const before = value;
		write(args);
		return `${before},${value}`;
	};
	return readAliased((list) => {
		list[0] = value + 1;
	});
};
