// Builds templates whose parts are fractional Numbers and reads the built text.
const count = Number(process.argv[2] ?? 1000);
let checksum = 0;
for (let i = 0; i < count; i++) {
	const text = `p${i * 0.5}:${i / 8}q`;
	checksum = (checksum * 31 + text.charCodeAt(text.length - 2)) | 0;
}
console.log(`template-number-build ${count} ${checksum}`);
