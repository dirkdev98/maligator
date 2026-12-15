function makeBreak(initial) {
	let total = initial;
	return function breakLoop(n, stops) {
		for (let i = 0; i < n; i++) {
			total += i + 1;
			if (i === stops[i]) break;
		}
		return total;
	};
}

function makeReturn(initial) {
	let total = initial;
	return function returnLoop(n, stop) {
		for (let i = 0; i < n; i++) {
			total += i + 1;
			if (i !== stop) continue;
			return total;
		}
		return total + 100;
	};
}

function makeObserved(initial, observe) {
	let total = initial;
	const read = () => total;
	return function observedLoop(n, stop) {
		for (let i = 0; i < n; i++) {
			total += i + 1;
			if (i === stop) {
				observe(read);
				return total;
			}
		}
		return total + 100;
	};
}

console.log("break", makeBreak(10)(5, [-1, -1, -1, 3, 4]));
console.log("first iteration", makeBreak(10)(5, [0]));
console.log("strict equality", makeBreak(10)(5, [-1, -1, -1, "3", 4]));
console.log("overflow", makeBreak(2147483644)(5, [-1, -1, -1, 3, 4]));
console.log("return", makeReturn(10)(5, 3));
const observed = [];
const observer = makeObserved(10, (read) => observed.push(read()));
console.log("observed return", observer(5, 3), observed.join(","));
