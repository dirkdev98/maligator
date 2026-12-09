import {
	PerformanceObserver,
	PerformanceResourceTiming,
	performance,
} from "node:perf_hooks";

const mark = performance.markResourceTiming;
const timing = {
	startTime: 3.25,
	endTime: 12.5,
	encodedBodySize: 41,
	decodedBodySize: 99,
	redirectStartTime: 4,
	redirectEndTime: 5,
	postRedirectStartTime: 5,
	finalNetworkRequestStartTime: 6,
	finalNetworkResponseStartTime: 8,
	firstInterimNetworkResponseStartTime: 7,
	finalServiceWorkerStartTime: 0,
	finalConnectionTimingInfo: {
		domainLookupStartTime: 4,
		domainLookupEndTime: 4.5,
		connectionStartTime: 4.5,
		connectionEndTime: 6,
		secureConnectionStartTime: 5,
		ALPNNegotiatedProtocol: "h2",
	},
	renderBlocking: true,
};
const body = { contentType: "text/plain", contentEncoding: "gzip" };
const url = "https://example.test/trees";

function failure(run) {
	try {
		run();
		return "no error";
	} catch (error) {
		return `${error.name} ${error.code} ${error.message.split("\n")[0]}`;
	}
}

function names() {
	return JSON.stringify(
		performance.getEntriesByType("resource").map((entry) => entry.name),
	);
}

const scenario = process.env.RESOURCE_TIMING_CASE;
if (scenario === "entry") {
	const entry = mark(timing, url, "fetch", globalThis, "", body, 207, "cache");
	const earlier = mark(
		{ startTime: 1, endTime: 2 },
		"earlier",
		"fetch",
		globalThis,
		"local",
	);
	console.log(
		JSON.stringify([
			globalThis.performance === performance,
			globalThis.PerformanceResourceTiming === PerformanceResourceTiming,
			entry instanceof PerformanceResourceTiming,
			Object.prototype.toString.call(entry),
			Object.keys(entry),
			entry.entryType,
			entry.detail,
			entry.toJSON(),
			earlier.toJSON(),
			earlier.transferSize,
			names(),
			performance.getEntriesByName(url, "resource")[0] === entry,
			performance.getEntriesByName(url).length,
			performance.getEntries().map((record) => record.name),
		]),
	);
	timing.endTime = 13;
	console.log(JSON.stringify([entry.duration, entry.responseEnd]));
	performance.clearResourceTimings(url);
	console.log(names());
	performance.clearResourceTimings();
	console.log(names());
} else if (scenario === "surface") {
	const prototype = PerformanceResourceTiming.prototype;
	console.log(Object.getOwnPropertyNames(prototype).join(","));
	console.log(
		Object.getOwnPropertyNames(prototype)
			.filter((key) => Object.getOwnPropertyDescriptor(prototype, key).enumerable)
			.join(","),
	);
	console.log(
		Object.getOwnPropertyDescriptor(prototype, "initiatorType").get.name,
		Object.getPrototypeOf(prototype) ===
			Object.getPrototypeOf(performance.mark("m")).__proto__,
		PerformanceResourceTiming.length,
		mark.length,
		performance.clearResourceTimings.length,
		performance.setResourceTimingBufferSize.length,
	);
	const performancePrototype = Object.getPrototypeOf(performance);
	for (const key of [
		"markResourceTiming",
		"clearResourceTimings",
		"setResourceTimingBufferSize",
		"onresourcetimingbufferfull",
	]) {
		const descriptor = Object.getOwnPropertyDescriptor(performancePrototype, key);
		console.log(
			key,
			descriptor.enumerable,
			typeof descriptor.value,
			typeof descriptor.get,
		);
	}
	console.log(performance.onresourcetimingbufferfull);
	console.log(failure(() => new PerformanceResourceTiming()));
	console.log(failure(() => prototype.name));
	console.log(failure(() => prototype.toJSON.call({})));
	console.log(failure(() => mark({}, "bad", "fetch", globalThis, "reload")));
	console.log(failure(() => performance.setResourceTimingBufferSize()));
	console.log(failure(() => performance.clearResourceTimings.call({})));
	console.log(failure(() => performance.setResourceTimingBufferSize.call({}, 3)));
	// undici's finalizeAndReportTiming passes an empty string as the body info.
	const bare = mark.call(
		undefined,
		{ startTime: 2, endTime: 2 },
		"bare",
		"other",
		globalThis,
		"",
		"",
		0,
	);
	console.log(JSON.stringify(bare.toJSON()), String(bare.transferSize));
	const counted = mark(
		{
			get startTime() {
				console.log("read startTime");
				return 1;
			},
			endTime: 3,
		},
		"counted",
		"other",
		globalThis,
		"",
	);
	console.log(counted.duration);
} else if (scenario === "observer") {
	console.log(PerformanceObserver.supportedEntryTypes.includes("resource"));
	mark(
		{ ...timing, startTime: 3n, endTime: 5n },
		url,
		"fetch",
		globalThis,
		"",
		body,
		207,
	);
	await new Promise((resolve) => {
		const observer = new PerformanceObserver((list) => {
			const [entry] = list.getEntries();
			console.log(entry.responseStatus, typeof entry.duration, String(entry.duration));
			observer.disconnect();
			resolve();
		});
		observer.observe({ type: "resource", buffered: true });
	});
	await new Promise((resolve) => {
		const observer = new PerformanceObserver((list, self) => {
			console.log(
				JSON.stringify(list.getEntries().map((entry) => [entry.entryType, entry.name])),
				JSON.stringify(list.getEntriesByType("resource").map((entry) => entry.name)),
				self === observer,
			);
			observer.disconnect();
			resolve();
		});
		observer.observe({ entryTypes: ["resource", "mark"] });
		mark({ startTime: 0.5, endTime: 1 }, "observed", "other", globalThis, "");
		performance.mark("between");
		mark({ startTime: 1e7, endTime: 1e7 }, "also observed", "other", globalThis, "");
	});
} else {
	performance.setResourceTimingBufferSize(1);
	let events = 0;
	const full = new Promise((resolve) => {
		performance.addEventListener("resourcetimingbufferfull", (event) => {
			events++;
			console.log(
				"listener",
				events,
				event.type,
				event.target === performance,
				event.bubbles,
				event.cancelable,
				names(),
			);
			if (events === 1) performance.clearResourceTimings();
			else resolve();
		});
	});
	performance.onresourcetimingbufferfull = function (event) {
		console.log("handler", this === performance, event.type);
	};
	console.log(typeof performance.onresourcetimingbufferfull);
	mark(timing, url, "fetch", globalThis, "", body, 207);
	mark(timing, "overflow", "fetch", globalThis, "", body, 204);
	mark(timing, "dropped", "fetch", globalThis, "", body, 204);
	console.log(names());
	await full;
	console.log(names());
	performance.onresourcetimingbufferfull = null;
	performance.setResourceTimingBufferSize(3);
	mark(timing, "after resize", "fetch", globalThis, "", body, 200);
	console.log(names(), performance.onresourcetimingbufferfull);
}
