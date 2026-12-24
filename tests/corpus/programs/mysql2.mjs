import m from "mysql2/promise";
try {
	await m.createConnection({ host: "127.0.0.1", port: 1 });
} catch (e) {
	console.log(e.code);
}
console.log(m.format("select ?", [1]));
