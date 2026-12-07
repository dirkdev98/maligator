"use strict";
// `read` is past the size where a direct-entry copy of its body and its own int32
// chains no longer both fit Core's per-function budgets. The chains must stay exact while
// the input it returns doubled turns into a double, -0 or a numeric string.
function scenario(inputs) {
	let calls = 0;
	let value = 1;
	function mix(acc, k) {
		return (acc * 31 + k) | 0;
	}
	function read() {
		let acc = calls & 15;
		acc = (acc + 0 * (calls & 3)) | 0;
		if ((calls + 1) & 1) acc = (acc ^ 7) | 0;
		else acc = (acc + 1) | 0;
		const record2 = { low: acc & 15, high: (acc >>> 4) & 15 };
		for (let step = 0; step < 2; step++) acc = (acc * 3 + step + record2.low) | 0;
		switch ((acc + calls) & 3) {
			case 0:
				acc = (acc + 4) | 0;
				break;
			case 1:
				acc = (acc - record2.high) | 0;
				break;
			default:
				acc = mix(acc, 4);
		}
		acc = (acc + 5 * (calls & 3)) | 0;
		if ((calls + 6) & 1) acc = (acc ^ 42) | 0;
		else acc = (acc + 6) | 0;
		const record7 = { low: acc & 15, high: (acc >>> 4) & 15 };
		for (let step = 0; step < 4; step++) acc = (acc * 3 + step + record7.low) | 0;
		switch ((acc + calls) & 3) {
			case 0:
				acc = (acc + 9) | 0;
				break;
			case 1:
				acc = (acc - record7.high) | 0;
				break;
			default:
				acc = mix(acc, 9);
		}
		acc = (acc + 10 * (calls & 3)) | 0;
		if ((calls + 11) & 1) acc = (acc ^ 77) | 0;
		else acc = (acc + 11) | 0;
		const record12 = { low: acc & 15, high: (acc >>> 4) & 15 };
		for (let step = 0; step < 3; step++) acc = (acc * 3 + step + record12.low) | 0;
		switch ((acc + calls) & 3) {
			case 0:
				acc = (acc + 14) | 0;
				break;
			case 1:
				acc = (acc - record12.high) | 0;
				break;
			default:
				acc = mix(acc, 14);
		}
		acc = (acc + 15 * (calls & 3)) | 0;
		if ((calls + 16) & 1) acc = (acc ^ 112) | 0;
		else acc = (acc + 16) | 0;
		const record17 = { low: acc & 15, high: (acc >>> 4) & 15 };
		for (let step = 0; step < 2; step++) acc = (acc * 3 + step + record17.low) | 0;
		switch ((acc + calls) & 3) {
			case 0:
				acc = (acc + 19) | 0;
				break;
			case 1:
				acc = (acc - record17.high) | 0;
				break;
			default:
				acc = mix(acc, 19);
		}
		acc = (acc + 20 * (calls & 3)) | 0;
		if ((calls + 21) & 1) acc = (acc ^ 147) | 0;
		else acc = (acc + 21) | 0;
		const record22 = { low: acc & 15, high: (acc >>> 4) & 15 };
		for (let step = 0; step < 4; step++) acc = (acc * 3 + step + record22.low) | 0;
		switch ((acc + calls) & 3) {
			case 0:
				acc = (acc + 24) | 0;
				break;
			case 1:
				acc = (acc - record22.high) | 0;
				break;
			default:
				acc = mix(acc, 24);
		}
		acc = (acc + 25 * (calls & 3)) | 0;
		if ((calls + 26) & 1) acc = (acc ^ 182) | 0;
		else acc = (acc + 26) | 0;
		const record27 = { low: acc & 15, high: (acc >>> 4) & 15 };
		for (let step = 0; step < 3; step++) acc = (acc * 3 + step + record27.low) | 0;
		switch ((acc + calls) & 3) {
			case 0:
				acc = (acc + 29) | 0;
				break;
			case 1:
				acc = (acc - record27.high) | 0;
				break;
			default:
				acc = mix(acc, 29);
		}
		acc = (acc + 30 * (calls & 3)) | 0;
		if ((calls + 31) & 1) acc = (acc ^ 217) | 0;
		else acc = (acc + 31) | 0;
		const record32 = { low: acc & 15, high: (acc >>> 4) & 15 };
		for (let step = 0; step < 2; step++) acc = (acc * 3 + step + record32.low) | 0;
		switch ((acc + calls) & 3) {
			case 0:
				acc = (acc + 34) | 0;
				break;
			case 1:
				acc = (acc - record32.high) | 0;
				break;
			default:
				acc = mix(acc, 34);
		}
		calls = (calls + acc + 1) | 0;
		return value * 2;
	}
	let checksum = 0;
	function sample() {
		let last;
		for (let i = 0; i < 2000; i++) {
			last = read();
			checksum = (checksum + calls) | 0;
		}
		return last;
	}
	for (const input of inputs) {
		value = input;
		const last = sample();
		console.log(
			Object.is(last, -0) ? "-0" : typeof last + ":" + String(last),
			calls,
			checksum,
		);
	}
}
scenario([1, 2147483647, 4294967295, -0, 0.5, "7"]);
