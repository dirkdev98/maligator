// Atomics.wait on the program's main thread, which Node lets block.
const cells = new Int32Array(new SharedArrayBuffer(4));
console.log(Atomics.wait(cells, 0, 1, 0));
console.log(Atomics.wait(cells, 0, 0, 5));
