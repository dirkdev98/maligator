// Replacing a built-in method throws in the default build, which locks the originals.
const round = Math.round;
Math.round = (value) => round(value) + 0;

console.log(Math.round(2.4), Math.round(-0.4));
