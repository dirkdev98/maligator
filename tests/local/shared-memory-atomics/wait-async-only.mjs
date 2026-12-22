const cells = new Int32Array(new SharedArrayBuffer(16));
const { async, value } = Atomics.waitAsync(cells, 0, 0);
console.log(async, Atomics.notify(cells, 0));
value.then((result) => console.log(result));
