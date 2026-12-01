import assert from "node:assert/strict";
import dgram from "node:dgram";
import dns from "node:dns";
import { once } from "node:events";
import net from "node:net";

const loopback = "127.0.0.1";
const records = [{ address: loopback, family: 4 }];
const failure = new Error("service unavailable");
const mode = process.env.MAL_RESOLVER_CASE;

if (mode === "client") {
	const server = net.createServer((socket) => socket.end());
	await new Promise((resolve) => server.listen(0, resolve));
	const port = server.address().port;
	const options = [];
	dns.lookup = function (host, opts, callback) {
		assert.equal(this, undefined);
		assert.equal(host, "peer.example");
		options.push([opts.family, opts.hints, opts.all]);
		if (opts.all) callback(null, records);
		else callback(null, loopback, 4);
	};
	for (const extra of [{}, { autoSelectFamily: false }, { family: "IPv4" }]) {
		const client = net.connect({ host: "peer.example", port, ...extra });
		await once(client, "close");
	}
	assert.deepEqual(options, [
		[undefined, dns.ADDRCONFIG, true],
		[undefined, dns.ADDRCONFIG, undefined],
		[4, 0, undefined],
	]);
	const client = net.connect({ host: loopback, port, lookup: false });
	await once(client, "close");
	await new Promise((resolve) => server.close(resolve));
} else if (mode === "client-error") {
	dns.lookup = () => {
		throw new Error("unexpected default lookup");
	};
	const socket = new net.Socket();
	const seen = [];
	socket.on("lookup", (error, ip, family, host) => seen.push([error, ip, family, host]));
	const error = once(socket, "error");
	socket.connect({
		host: "peer.example",
		port: 80,
		lookup(host, options, done) {
			done(failure);
		},
	});
	assert.deepEqual(seen, [[failure, undefined, undefined, "peer.example"]]);
	assert.equal((await error)[0], failure);
} else if (mode === "listen") {
	const server = net.createServer();
	const calls = [];
	dns.lookup = function (host, options, done) {
		assert.equal(this, dns);
		assert.deepEqual(options, { all: true });
		calls.push([host, done]);
	};
	server.listen(0, "old.example");
	server.listen(0, loopback);
	assert.deepEqual(
		calls.map(([host]) => host),
		["old.example", loopback],
	);
	calls[0][1](failure);
	assert.equal(server.address(), null);
	calls[1][1](null, [{ address: "fe80::1%lo0", family: 6 }, ...records]);
	assert.equal(server.address().address, loopback);
	assert.throws(() => server.listen(0), { code: "ERR_SERVER_ALREADY_LISTEN" });
	await once(server, "listening");
	await new Promise((resolve) => server.close(resolve));
} else if (mode === "udp") {
	const calls = [];
	const socket = dgram.createSocket({
		type: "udp4",
		lookup(host, family, done) {
			assert.equal(this, undefined);
			calls.push([host, family]);
			setImmediate(() => done(null, loopback, family));
		},
	});
	dns.lookup = () => {
		throw new Error("unexpected default lookup");
	};
	const sink = dgram.createSocket("udp4");
	await new Promise((resolve) => sink.bind(0, loopback, resolve));
	const port = sink.address().port;
	const received = once(sink, "message");
	socket.send("discovery", port, "peer.example");
	assert.deepEqual(calls, [["0.0.0.0", 4]]);
	assert.equal((await received)[0].toString(), "discovery");
	await new Promise((resolve, reject) => {
		socket.connect(port, (error) => (error ? reject(error) : resolve()));
	});
	assert.equal(socket.remoteAddress().address, loopback);
	const connected = once(sink, "message");
	socket.send("connected");
	assert.equal((await connected)[0].toString(), "connected");
	assert.deepEqual(calls, [
		["0.0.0.0", 4],
		["peer.example", 4],
		[loopback, 4],
	]);
	socket.close();
	sink.close();
} else if (mode === "udp-error") {
	const socket = dgram.createSocket("udp4");
	await new Promise((resolve) => socket.bind(0, loopback, resolve));
	const calls = [];
	dns.lookup = function (host, family, done) {
		assert.equal(this, dns);
		calls.push([host, family]);
		done(failure);
	};
	for (const operation of ["send", "connect"]) {
		let returned = false;
		const error = new Promise((resolve) => {
			function callback(err) {
				assert.equal(returned, true);
				assert.equal(this, undefined);
				resolve(err);
			}
			if (operation === "send") socket.send("test", 9, "localhost", callback);
			else socket.connect(9, "peer.example", callback);
			returned = true;
		});
		assert.equal(await error, failure);
	}
	const emitted = once(socket, "error");
	socket.send("test", 9, "::1");
	assert.equal((await emitted)[0], failure);
	assert.deepEqual(calls, [
		["localhost", 4],
		["peer.example", 4],
		["::1", 4],
	]);
	socket.close();
} else if (mode === "bind-error") {
	const socket = dgram.createSocket({
		type: "udp6",
		lookup(host, family, done) {
			assert.equal(host, "::");
			assert.equal(family, 6);
			done(failure);
		},
	});
	let observed;
	socket.on("error", (error) => {
		observed = error;
	});
	socket.bind(0);
	assert.equal(observed, failure);
	socket.close();
} else if (mode === "numeric-host") {
	const scoped = "fe80::1%lo0";
	await new Promise((resolve, reject) =>
		dns.lookup(scoped, { all: true }, (error, addresses) => {
			if (error) return reject(error);
			assert.deepEqual(addresses, [{ address: scoped, family: 6 }]);
			resolve();
		}),
	);
	const host = "01.2.3.4";
	const calls = [];
	dns.lookup = (name, options, done) => {
		calls.push(name);
		done(failure);
	};
	const client = net.connect({ host, port: 80 });
	assert.equal((await once(client, "error"))[0], failure);
	const udp = dgram.createSocket("udp4");
	await new Promise((resolve) => udp.bind(0, loopback, resolve));
	const error = await new Promise((resolve) => udp.send("test", 9, host, resolve));
	assert.equal(error, failure);
	assert.deepEqual(calls, [host, host]);
	udp.close();
} else if (mode === "bind-retry") {
	let finishLookup;
	const socket = dgram.createSocket({
		type: "udp4",
		lookup(host, family, done) {
			if (host === "old.example") finishLookup = done;
			else {
				assert.equal(host, "new.example");
				done(null, loopback, family);
			}
		},
	});
	const error = once(socket, "error");
	socket.bind(0, "old.example", () => {
		throw new Error("failed bind callback ran");
	});
	socket.send("stale", 9, "peer.example");
	finishLookup(failure);
	assert.equal((await error)[0], failure);
	let listening = false;
	socket.bind(0, "new.example", () => {
		listening = true;
	});
	assert.equal(listening, true);
	socket.close();
} else if (mode === "validation") {
	for (const lookup of [null, false, 1]) {
		assert.throws(() => dgram.createSocket({ type: "udp4", lookup }), {
			name: "TypeError",
			code: "ERR_INVALID_ARG_TYPE",
		});
	}
	assert.throws(() => net.connect({ host: "peer.example", port: 80, lookup: false }), {
		name: "TypeError",
		code: "ERR_INVALID_ARG_TYPE",
	});
	assert.throws(() => net.connect({ host: loopback, port: 80, autoSelectFamily: 1 }), {
		name: "TypeError",
		code: "ERR_INVALID_ARG_TYPE",
	});
} else {
	throw new Error("unknown resolver case");
}
console.log("socket resolver PASS");
