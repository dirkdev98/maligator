import pg from "pg";
const c = new pg.Client({ host: "127.0.0.1", port: 1 });
try {
	await c.connect();
} catch (e) {
	console.log(e.code);
}
