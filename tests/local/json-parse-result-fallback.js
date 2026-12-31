const flat = '{"id":3,"name":"ab"}';
const fractional = '{"id":3.5,"name":"ab"}';
const miss = process.argv[2] === "miss";
let total = 0;
for (let index = 0; index < 24; index++) {
	const row = JSON.parse(miss && index === 1 ? fractional : flat);
	total += row.id + row.name.length;
}
console.log(total);
