let inexactPowers = 0;
for (let exponent = -1074; exponent < 1024; exponent++)
	if (Math.log2(2 ** exponent) !== exponent) inexactPowers++;
console.log(Math.exp(1) === Math.E, Math.exp(-1) === 1 / Math.E, inexactPowers);
