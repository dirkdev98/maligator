// `Celsius` can be either class, so every call of `toKelvin` finds its method at run time.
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

console.log(totalKelvin(10_000), Celsius.toKelvin(50));
Celsius = Fahrenheit;
console.log(Celsius.toKelvin(50));
