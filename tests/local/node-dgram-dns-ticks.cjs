"use strict";
const { createSocket } = require("node:dgram");
const dns = require("node:dns");
const loopback = "127.0.0.1";

Promise.resolve().then(() => console.log("promise"));
process.nextTick(() => console.log("first tick"));

switch (process.env.TICK_CASE) {
	case "dns": {
		function single(error, address, family) {
			console.log("single", error, address, family);
		}
		single.bind = null;
		dns.lookup(loopback, single);
		dns.lookup("::1", { all: true }, (error, addresses) =>
			console.log("all", error, JSON.stringify(addresses)),
		);
		dns.promises
			.lookup(loopback)
			.then(({ address }) => console.log("promise lookup", address));
		Promise.resolve().then(() => console.log("after promise lookup"));
		dns.lookup("localhost", (error) => console.log("resolver", error));
		break;
	}
	case "numeric-send": {
		const socket = createSocket("udp4");
		socket.once("message", (data) => {
			console.log("message", data.toString());
			socket.close();
		});
		socket.bind(0, loopback, () => {
			console.log("listening");
			const data = Buffer.from("a");
			socket.send(data, socket.address().port, loopback, function (error, bytes) {
				console.log("sent", error, bytes, this === undefined);
			});
			data[0] = 98;
			process.nextTick(() => {
				data[0] = 99;
				console.log("after send");
			});
		});
		break;
	}
	case "connected-send":
	case "send-size-error": {
		const socket = createSocket("udp4");
		socket.bind(0, loopback, () => {
			socket.connect(socket.address().port, loopback, () => {
				console.log("connect");
				const message =
					process.env.TICK_CASE === "send-size-error" ? Buffer.alloc(65536) : "x";
				socket.send(message, function (error, bytes) {
					console.log("sent", error?.code, bytes, arguments.length);
					socket.close(() => console.log("close"));
				});
				process.nextTick(() => console.log("after send"));
			});
			process.nextTick(() => console.log("after connect"));
		});
		break;
	}
	case "send-error":
	case "connect-error": {
		const socket = createSocket({
			type: "udp4",
			lookup(name, family, done) {
				if (name === loopback) done(null, name, family);
				else done(new Error("lookup failed"));
			},
		});
		socket.bind(0, loopback);
		const port = socket.address().port;
		if (process.env.TICK_CASE === "send-error") {
			socket.send("x", port, "example.invalid", (error) =>
				console.log("callback", error.message),
			);
			socket.once("error", (error) => {
				console.log("error event", error.message);
				socket.close();
			});
			socket.send("x", port, "example.invalid");
		} else {
			socket.connect(port, "example.invalid", (error) => {
				console.log("callback", error.message, socket.listenerCount("connect"));
				socket.close();
			});
			console.log("pending listeners", socket.listenerCount("connect"));
		}
		break;
	}
	case "close-during-bind": {
		const socket = createSocket("udp4");
		socket.once("listening", () => console.log("listening"));
		socket.send("x", 9, loopback, () => console.log("sent"));
		socket.close(() => console.log("close"));
		break;
	}
	default:
		throw new Error("Unknown tick case");
}

process.nextTick(() => console.log("last tick"));
console.log("returned");
