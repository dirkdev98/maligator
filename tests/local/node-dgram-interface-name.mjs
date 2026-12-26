import { createSocket } from "node:dgram";
import { once } from "node:events";

const socket = createSocket("udp6");
try {
	socket.bind(0, "::");
	await once(socket, "listening");
	socket.addMembership("ff02::114", "::%test_loopback");
	socket.dropMembership("ff02::114", "::%test_loopback");
} finally {
	await new Promise((resolve) => socket.close(resolve));
}
console.log("IPv6 membership interface PASS");
