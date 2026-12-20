/* oxlint-disable no-console, typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- The fixture reads JSON dynamically and reports its results through stdout. */
const parsed = JSON.parse('{"rows":[[1,"one"],[2,"two"]]}');
const map = new Map(parsed.rows);
const set = new Set([1, 2, 2]);
const day = new Date(Date.UTC(2020, 3, 5));
console.log(JSON.stringify({ value: map.get(2), size: set.size, day }));
console.log(Math.sqrt(81), String(2n ** 40n));
