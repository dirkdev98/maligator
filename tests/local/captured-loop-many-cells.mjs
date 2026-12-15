function makeFive(initial, observe) {
	let a = 0,
		b = 0,
		c = 0,
		d = 0,
		e = initial;
	const read = () => e;

	return function loopFive(n, stops) {
		for (let i = 0; i < n; i++) {
			a += i + 1;
			b += a;
			c += b;
			d += c;
			e += d;
			if (i === stops[i]) {
				observe(read);
				return;
			}
		}
		observe(read);
	};
}

function makeEight(callBeforeLoop) {
	let a = 0,
		b = 0,
		c = 0,
		d = 0,
		e = 0,
		f = 0,
		g = 0,
		h = 0;
	const seed = (value) => {
		h = value;
	};

	return function loopEight(values, n, initial) {
		callBeforeLoop(seed, initial);
		for (let i = 0; i < n; i++) {
			a += values[i];
			b += a;
			c += b;
			d += c;
			e += d;
			f += e;
			g += f;
			h += g;
		}
		return h;
	};
}

function printObservation(read) {
	console.log(read());
}

process.stdout.write("after loop ");
makeFive(10, printObservation)(5, [-1, -1, -1, -1, -1]);

process.stdout.write("side exit ");
makeFive(10, printObservation)(5, [-1, -1, 2]);

process.stdout.write("overflow ");
makeFive(2147483640, printObservation)(4, [-1, -1, -1, -1]);

const eight = makeEight((seed, value) => seed(value));
console.log("seeded eight", eight([1, 2, 3, 4], 4, 17));
console.log("reseeded eight", eight([4, 3, 2, 1], 4, -11));
