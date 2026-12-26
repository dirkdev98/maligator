export function u16(value) {
	return [value >> 8, value & 0xff];
}

export function u32(value) {
	return [
		(value >>> 24) & 0xff,
		(value >>> 16) & 0xff,
		(value >>> 8) & 0xff,
		value & 0xff,
	];
}

export function readQuestion(query) {
	let offset = 12;
	const labels = [];
	while (query[offset] !== 0) {
		labels.push(
			query.subarray(offset + 1, offset + 1 + query[offset]).toString("latin1"),
		);
		offset += query[offset] + 1;
	}
	return {
		name: labels.join(".").toLowerCase(),
		type: query.readUInt16BE(offset + 1),
		end: offset + 5,
	};
}

export function dnsReply(query, question, records, rcode = 0) {
	const header = [
		...query.subarray(0, 2),
		0x81,
		0x80 | rcode,
		...u16(1),
		...u16(records.length),
		0,
		0,
		0,
		0,
	];
	const answers = records.flatMap((rdata, index) => [
		0xc0,
		0x0c,
		...u16(question.type),
		...u16(1),
		...u32(60 + index),
		...u16(rdata.length),
		...rdata,
	]);
	return Buffer.from([...header, ...query.subarray(12, question.end), ...answers]);
}
