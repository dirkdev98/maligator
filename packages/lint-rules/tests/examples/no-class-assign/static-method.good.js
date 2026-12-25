// `Celsius` always is the declared class, so the loop calls the method it declares.
class Celsius {
	static toKelvin(degrees) {
		return degrees + 273;
	}
}

class Fahrenheit {
	static toKelvin(degrees) {
		return Math.round(((degrees + 460) * 5) / 9);
	}
}

function totalKelvin(count) {
	let total = 0;
	for (let degrees = 0; degrees < count; degrees++) total += Celsius.toKelvin(degrees);
	return total;
}

let scale = Celsius;
console.log(totalKelvin(10_000), scale.toKelvin(50));
scale = Fahrenheit;
console.log(scale.toKelvin(50));
