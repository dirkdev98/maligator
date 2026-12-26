import dgram from "node:dgram";
import dns from "node:dns";

const server = dgram.createSocket("udp4");
await new Promise((resolve) => server.bind(0, "127.0.0.1", resolve));
dns.setServers([`127.0.0.1:${server.address().port}`]);
try {
	if (process.env.DNS_TEST_SNAPSHOT_FAILURE) {
		const resolver = new dns.promises.Resolver();
		resolver.setServers(Array(9).fill(`127.0.0.1:${server.address().port}`));
		const query = resolver.resolve4("allocation.test").catch((error) => error.message);
		const reverse = resolver.reverse("192.0.2.40").catch((error) => error.message);
		console.log("snapshot", ...(await Promise.all([query, reverse])));
	} else if (process.env.DNS_TEST_PIPE_FAILURE) {
		const resolver = new dns.promises.Resolver();
		resolver.setServers(dns.getServers());
		const rejection = await resolver.resolveTxt("pipe.test").catch((error) => error);
		console.log("pipe", rejection?.code);
	} else {
		const error = await new Promise((resolve) => dns.resolveTxt("poll.test", resolve));
		console.log("callback", error?.code, error?.errno);
		const rejection = await dns.promises.resolveTxt("poll.test").catch((error) => error);
		console.log("promise", rejection?.code, rejection?.errno);
	}
} finally {
	server.close();
}
