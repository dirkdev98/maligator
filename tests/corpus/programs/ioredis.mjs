import Redis from "ioredis";
const r = new Redis({
	port: 1,
	host: "127.0.0.1",
	lazyConnect: true,
	retryStrategy: () => null,
});
r.on("error", () => {});
try {
	await r.connect();
} catch (e) {
	console.log(e.message);
}
