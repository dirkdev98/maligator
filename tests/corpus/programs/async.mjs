import async from "async";
console.log(await async.mapLimit([1, 2, 3], 2, async (x) => x * 2));
