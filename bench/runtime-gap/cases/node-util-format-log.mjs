import { format } from "node:util";
import { runRuntimeGapCase } from "../case-runner.mjs";

const routes = ["/orders", "/tickets"];
const requests = [{ status: 200 }, { status: 404 }];

function logMessages(scale) {
	const entries = 4096 * scale;
	let checksum = 0;
	for (let i = 0; i < entries; i++) {
		const route = routes[i & 1];
		const request = requests[i & 1];
		const access = format("GET %s %d", route, request.status);
		const fields = format("route", route, request.status);
		const body = format("body %j", request);
		const detail = format("response %o", request);
		checksum +=
			access.charCodeAt(access.length - 1) + fields.length + body.length + detail.length;
	}
	return { operations: entries * 4, checksum };
}

runRuntimeGapCase("node-util-format-log", logMessages);
