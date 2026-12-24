import postgres from "postgres";
const s = postgres({ host: "127.0.0.1", port: 1, max: 1, connect_timeout: 1 });
try {
	await s`select 1`;
} catch (e) {
	console.log(e.code);
}
await s.end();
