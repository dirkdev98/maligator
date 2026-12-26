import dgram from "node:dgram";
import dns from "node:dns";

const server = dgram.createSocket("udp4");
await new Promise((resolve) => server.bind(0, "127.0.0.1", resolve));
dns.setServers([`127.0.0.1:${server.address().port}`]);
try {
	const error = await new Promise((resolve) => dns.resolveTxt("poll.test", resolve));
	console.log("callback", error?.code, error?.errno);
	const rejection = await dns.promises.resolveTxt("poll.test").catch((error) => error);
	console.log("promise", rejection?.code, rejection?.errno);
} finally {
	server.close();
}
