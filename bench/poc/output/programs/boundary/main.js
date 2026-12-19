const n = Number(process.argv[2]);
let sum = 0;
for (let i = 0; i < n; i++) {
	sum = sum + Math.sqrt(i) + Math.floor(i / 3) + Math.max(i % 5, 2);
}
console.log(Math.round(sum));
