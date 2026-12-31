const text = "abcdefghijklmnopqrstuvwxyz😀éß日本語\0";
const table = new Uint16Array(32);

for (let index = 0; index < table.length; index++) table[index] = text.charCodeAt(index);

console.log(JSON.stringify([...table]));
