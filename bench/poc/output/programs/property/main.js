const n = Number(process.argv[2]);
const points = [];
for (let i = 0; i < 64; i++) points.push({ x: i, y: i * 2, hits: 0 });
const buckets = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
let sum = 0;
for (let i = 0; i < n; i++) {
	const point = points[i % 64];
	point.hits = point.hits + 1;
	point.x = (point.x + point.y) % 1024;
	buckets[point.x % 16] += point.hits;
	sum = (sum + point.x + buckets[i % 16]) % 1000000007;
}
console.log(sum, points.length, buckets.length);
