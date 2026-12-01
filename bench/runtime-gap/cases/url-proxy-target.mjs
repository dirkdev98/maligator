import { runRuntimeGapCase } from "../case-runner.mjs";

const base = new URL("https://upstream.test:8443/");
const requests = [
	"https://public.test/orders/42?page=2&tag=blue%20sky",
	"https://public.test/tickets/7?sort=date&tag=red+oak",
];

function run(scale) {
	const operations = 8192 * scale;
	let checksum = 0;
	for (let i = 0; i < operations; i++) {
		const incoming = new URL(requests[i & 1]);
		const target = new URL(incoming.pathname + incoming.search, base);
		checksum += target.href.charCodeAt(35 + (i & 7));
	}
	return { checksum, operations };
}

runRuntimeGapCase("url-proxy-target", run);
