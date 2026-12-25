// Output through console alone, which needs no part of the Node host.
for (let line = 0; line < 20_000; line++) console.log("out", line);
for (let line = 0; line < 20_000; line++) console.error("err", line);
console.log("end of output");
console.error("end of errors");
