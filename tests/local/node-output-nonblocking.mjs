// More output than a pipe holds, followed at once by the end of the program.
const [lines, last] = [20_000, "x".repeat(300_000)];
for (let line = 0; line < lines; line++) console.log("out", line);
process.stdout.write(`${last}\n`);
for (let line = 0; line < lines; line++) console.error("err", line);
process.stderr.write(`${last}\n`);
console.log("end of output");
console.error("end of errors");
