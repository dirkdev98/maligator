import fs from "node:fs";
import net from "node:net";

// AF_UNIX paths have a small platform limit; the harness supplies a private cwd.
const socketPath = `mal-net-unix-${process.pid}.sock`;
console.log("private cwd", process.cwd() === process.env.MAL_SOCKET_CWD);
fs.rmSync(socketPath, { force: true });
const log = [];
const clientLog = [];
let serverCloses = 0;

const server = net.createServer((socket) => {
	log.push(
		`connection ${socket.remoteAddress} ${socket.remotePort} ${socket.remoteFamily}`,
	);
	socket.on("data", (chunk) => socket.end(`echo:${chunk}`));
	socket.on("close", () => serverCloses++);
});
server.listen(socketPath, () => log.push("listening event"));
console.log(
	"listen",
	server.listening,
	server.address() === socketPath,
	fs.statSync(socketPath).isSocket(),
);

await new Promise((resolve) => server.once("listening", resolve));

await new Promise((resolve) => {
	const second = net.createServer();
	second.on("error", (error) => {
		console.log(
			"in use",
			error.code,
			error.syscall,
			error.address === socketPath,
			error.port,
			typeof error.errno,
			error.message === `listen EADDRINUSE: address already in use ${socketPath}`,
		);
		resolve();
	});
	second.listen({ path: socketPath });
});

await new Promise((resolve) => {
	const client = net.connect(socketPath, () => {
		clientLog.push(`client connect ${client.remoteAddress} ${client.remotePort}`);
		client.write("hello");
	});
	client.on("data", (chunk) => clientLog.push(`client data ${chunk}`));
	client.on("close", () => {
		clientLog.push("client close");
		resolve();
	});
});

await new Promise((resolve) => {
	const client = net.createConnection({ path: socketPath }, () => {
		clientLog.push("options connect");
		client.end("again");
	});
	client.on("data", (chunk) => clientLog.push(`options data ${chunk}`));
	client.on("close", resolve);
});

await new Promise((resolve) => server.close(resolve));
console.log("closed, path exists", fs.existsSync(socketPath), serverCloses);

await new Promise((resolve) => {
	const missing = net.createConnection({ path: socketPath });
	missing.on("error", (error) => {
		console.log(
			"missing",
			error.code,
			error.syscall,
			error.address === socketPath,
			error.message === `connect ENOENT ${socketPath}`,
		);
	});
	missing.on("close", (hadError) => {
		console.log("missing close", hadError);
		resolve();
	});
});

console.log(log.join("\n"));
console.log(clientLog.join("\n"));

const longPath = "é".repeat(80);
for (const syscall of ["listen", "connect"]) {
	await new Promise((resolve) => {
		const handle =
			syscall === "listen"
				? net.createServer().listen(longPath)
				: net.connect({ path: longPath });
		handle.on("error", (error) => {
			console.log(
				"long path",
				error.code,
				error.syscall,
				error.errno,
				error.address === longPath,
				error.port,
				error.message,
			);
			if (syscall === "listen") resolve();
		});
		if (syscall === "connect")
			handle.on("close", (hadError) => {
				console.log("long path close", hadError);
				resolve();
			});
	});
}
