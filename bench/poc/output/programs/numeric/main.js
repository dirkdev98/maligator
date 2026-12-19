const n = Number(process.argv[2]);
let state = 1;
let sum = 0;
for (let i = 0; i < n; i++) {
	state = (state * 75 + 74) % 65537;
	if (state % 3 === 0) sum = (sum + state * (i % 7)) % 1000000007;
	else sum = (sum + state - (state % 4)) % 1000000007;
}
console.log(sum);
