function descend(depth) {
	if (depth === 0) {
		let checksum = 1;
		for (let index = 0; index < 40_000_000; index++) {
			checksum = (Math.imul(checksum, 1_664_525) + 1_013_904_223) >>> 0;
		}
		return checksum;
	}
	return (descend(depth - 1) + depth) >>> 0;
}

console.log(descend(Number(process.argv[2])));
