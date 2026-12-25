// What the callbacks of write() and end() get from a connection that fails or is destroyed.
import net from "node:net";
import { setTimeout as later } from "node:timers/promises";

let log;
const report = (name) => (error) =>
	log.push(`${name}: ${error && `${error.code} ${error.message}`}`);
const watch = (socket) =>
	socket
		.on("error", report("error"))
		.on("close", (failed) => log.push(`close ${failed}`));
/** More than a loopback connection holds, so these writes are still waiting. */
const large = Buffer.alloc(8 * 1024 * 1024);

/** Resolves with a client whose peer reads nothing, and that peer's side. */
async function connected() {
	const server = net.createServer();
	const accepted = new Promise((resolve) => server.on("connection", resolve));
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const client = watch(net.connect(server.address().port, "127.0.0.1"));
	const peer = (await accepted).on("error", () => {});
	peer.pause();
	if (client.connecting) await new Promise((resolve) => client.once("connect", resolve));
	server.close();
	return { client, peer };
}
const write = (socket) => {
	socket.write(large, report("first"));
	socket.write(large, report("second"));
	socket.end(report("end"));
};

const cases = {
	refused() {
		const socket = watch(net.connect(1, "127.0.0.1"));
		socket.write("a", report("first"));
		socket.write("b", report("second"));
		socket.end("c", report("end"));
	},
	async "written after it was refused"() {
		const socket = watch(net.connect(1, "127.0.0.1"));
		await new Promise((resolve) => socket.once("close", resolve));
		socket.write("a", report("write"));
		socket.end(report("end"));
	},
	"a missing Unix socket"() {
		const socket = watch(net.connect("/nonexistent/socket"));
		socket.write("a", report("write"));
		socket.end(report("end"));
	},
	"a lookup that fails"() {
		const lookup = (_host, _options, callback) =>
			callback(Object.assign(new Error("no address"), { code: "ENOTFOUND" }));
		const socket = watch(net.connect({ port: 1, host: "example.invalid", lookup }));
		socket.write("a", report("write"));
		socket.end(report("end"));
	},
	"ended without a connection"() {
		watch(new net.Socket()).end(report("end"));
	},
	"destroyed while it connects"() {
		const socket = watch(net.connect(1, "127.0.0.1"));
		socket.write("a", report("write"));
		socket.end(report("end"));
		socket.destroy();
	},
	async destroyed() {
		const { client, peer } = await connected();
		write(client);
		await later(5);
		client.destroy();
		peer.destroy();
	},
	async "destroyed with an error"() {
		const { client, peer } = await connected();
		write(client);
		await later(5);
		client.destroy(Object.assign(new Error("given up"), { code: "MINE" }));
		peer.destroy();
	},
	"a callback that throws"() {
		process.once("uncaughtException", report("uncaught"));
		const socket = watch(net.connect(1, "127.0.0.1"));
		socket.write("a", () => {
			throw Object.assign(new Error("from the callback"), { code: "MINE" });
		});
		socket.write("b", report("second"));
		socket.end(report("end"));
	},
};

for (const [name, run] of Object.entries(cases)) {
	log = [];
	await run();
	await later(25);
	console.log(name, JSON.stringify(log, null, "\t"));
}
