import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { constants } from "node:os";
import tls from "node:tls";

async function closedPort(host) {
	const server = net.createServer();
	await new Promise((resolve) => server.listen(0, host, resolve));
	const port = server.address().port;
	await new Promise((resolve) => server.close(resolve));
	return port;
}

function checkRefusal(error, address, port) {
	assert.ok(error instanceof Error);
	assert.equal(error.message, `connect ECONNREFUSED ${address}:${port}`);
	assert.deepEqual(
		{ ...error },
		{
			errno: -constants.errno.ECONNREFUSED,
			code: "ECONNREFUSED",
			syscall: "connect",
			address,
			port,
		},
	);
}

const ipv6 = "0:0:0:0:0:0:0:1";
const ipv6Port = await closedPort("::1");
const socket = net.connect({
	host: "peer.example",
	port: ipv6Port,
	family: 6,
	lookup(_name, _options, callback) {
		callback(null, ipv6, 6);
	},
});
checkRefusal((await once(socket, "error"))[0], ipv6, ipv6Port);
checkRefusal(
	(await once(http.get({ host: ipv6, port: ipv6Port }), "error"))[0],
	ipv6,
	ipv6Port,
);

const host = "127.0.0.1";
const port = await closedPort(host);
checkRefusal((await once(tls.connect({ host, port }), "error"))[0], host, port);
checkRefusal((await once(https.get({ host, port }), "error"))[0], host, port);

const response = await fetch(`http://${host}:${port}/`).catch((error) => error);
assert.ok(response instanceof TypeError);
assert.equal(response.message, "fetch failed");
checkRefusal(response.cause, host, port);

const ws = new WebSocket(`ws://${host}:${port}/`);
const event = await new Promise((resolve) => ws.addEventListener("error", resolve));
assert.ok(event.error instanceof TypeError);
assert.equal(event.error.message, "");
assert.equal(event.error.cause, undefined);
console.log("connect errors match");
