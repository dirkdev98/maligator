const results = [];

function check(name, condition) {
	results.push([name, !!condition]);
}

function throws(errorConstructor, callback) {
	try {
		callback();
		return false;
	} catch (error) {
		return error instanceof errorConstructor;
	}
}

function rejectsHeaderMutations(headers) {
	return (
		throws(TypeError, () => headers.append("x-guard", "append")) &&
		throws(TypeError, () => headers.delete("location")) &&
		throws(TypeError, () => headers.set("x-guard", "set"))
	);
}

function mutatesHeaders(headers) {
	headers.append("x-mutable", "append");
	headers.set("x-mutable", "set");
	const setWorked = headers.get("x-mutable") === "set";
	headers.delete("x-mutable");
	return setWorked && !headers.has("x-mutable");
}

async function run() {
	const defaults = new Response();
	check(
		"Response metadata defaults",
		defaults.status === 200 &&
			defaults.statusText === "" &&
			defaults.type === "default" &&
			defaults.url === "" &&
			defaults.redirected === false,
	);
	check(
		"Response status uses Web IDL unsigned short conversion",
		new Response(null, { status: 65736.9 }).status === 200 &&
			new Response(null, { status: -65336.9 }).status === 200 &&
			Response.json({}, { status: 65737.9 }).status === 201 &&
			throws(RangeError, () => new Response(null, { status: 65536 })) &&
			throws(RangeError, () => new Response(null, { status: Infinity })) &&
			throws(RangeError, () => new Response(null, { status: NaN })),
	);

	for (const [name, create] of [
		["Response", (init) => new Response(null, init)],
		["Response.json", (init) => Response.json({}, init)],
	]) {
		const order = [];
		const entries = {
			"x-snapshot": {
				toString() {
					order.push("header value");
					return "before";
				},
			},
		};
		const response = create({
			get headers() {
				order.push("headers");
				return entries;
			},
			get status() {
				order.push("status");
				return {
					valueOf() {
						order.push("status value");
						entries["x-snapshot"] = "after";
						return 201;
					},
				};
			},
			get statusText() {
				order.push("statusText");
				return {
					toString() {
						order.push("status text");
						return "Created";
					},
				};
			},
		});
		check(
			name + " converts dictionary members in order and snapshots headers",
			order.join(",") ===
				"headers,header value,status,status value,statusText,status text" &&
				response.status === 201 &&
				response.statusText === "Created" &&
				response.headers.get("x-snapshot") === "before",
		);
		const manyHeaders = {};
		for (let index = 0; index < 16; index++)
			manyHeaders[`x-field-${index}`] = `value-${index}`;
		const collect = globalThis.__mal_collect_garbage;
		const staged = create({
			headers: manyHeaders,
			get status() {
				if (typeof collect === "function") collect();
				return 201;
			},
		});
		check(
			name + " roots a grown header snapshot across status conversion",
			Object.keys(manyHeaders).every(
				(key) => staged.headers.get(key) === manyHeaders[key],
			),
		);
		const statusFailure = {};
		let caughtStatusFailure;
		try {
			create({
				headers: manyHeaders,
				get status() {
					if (typeof collect === "function") collect();
					throw statusFailure;
				},
			});
		} catch (error) {
			caughtStatusFailure = error;
		}
		check(
			name + " preserves an abrupt status getter after staging headers",
			caughtStatusFailure === statusFailure,
		);

		const lateInit = {
			status: {
				valueOf() {
					lateInit.headers = { "x-late": "added" };
					return 200;
				},
			},
		};
		check(
			name + " ignores headers added by status conversion",
			create(lateInit).headers.get("x-late") === null,
		);

		const failureOrder = [];
		check(
			name + " stops dictionary conversion at an invalid header ByteString",
			throws(TypeError, () =>
				create({
					headers: { "x-value": "\u0100" },
					get status() {
						failureOrder.push("status");
						return 200;
					},
				}),
			) && failureOrder.length === 0,
		);
		const validationOrder = [];
		check(
			name + " converts init before validating status and header names",
			throws(RangeError, () =>
				create({
					headers: [["bad name", "value"]],
					status: 0,
					get statusText() {
						validationOrder.push("statusText");
						return "";
					},
				}),
			) && validationOrder.join(",") === "statusText",
		);
		check(
			name + " converts statusText ByteString before validating status",
			throws(TypeError, () => create({ status: 0, statusText: "\u0100" })),
		);
		check(
			name + " rejects primitive init dictionaries",
			[true, 1, "init"].every((value) => throws(TypeError, () => create(value))) &&
				create(null).status === 200 &&
				create(undefined).status === 200,
		);
	}

	const jsonOrder = [];
	Response.json(
		{
			toJSON() {
				jsonOrder.push("data");
				return {};
			},
		},
		{
			get headers() {
				jsonOrder.push("headers");
				return {};
			},
			get status() {
				jsonOrder.push("status");
				return 200;
			},
			get statusText() {
				jsonOrder.push("statusText");
				return "";
			},
		},
	);
	check(
		"Response.json converts init before serializing data",
		jsonOrder.join(",") === "headers,status,statusText,data",
	);

	class DerivedResponse extends Response {}
	const derived = new DerivedResponse("derived", { status: 201 });
	check(
		"Response derives its prototype from newTarget",
		derived instanceof DerivedResponse &&
			derived instanceof Response &&
			Object.getPrototypeOf(derived) === DerivedResponse.prototype,
	);

	const responseGetterNames = [
		"body",
		"bodyUsed",
		"status",
		"ok",
		"statusText",
		"type",
		"url",
		"redirected",
		"headers",
	];
	check(
		"Web IDL getters are enumerable",
		responseGetterNames.every((name) => {
			const descriptor = Object.getOwnPropertyDescriptor(Response.prototype, name);
			return (
				descriptor.enumerable === true &&
				descriptor.configurable === true &&
				typeof descriptor.get === "function" &&
				descriptor.set === undefined
			);
		}) &&
			["body", "bodyUsed"].every(
				(name) =>
					Object.getOwnPropertyDescriptor(Request.prototype, name).enumerable === true,
			),
	);
	const headersGetter = Object.getOwnPropertyDescriptor(
		Response.prototype,
		"headers",
	).get;
	check(
		"Response headers getter validates its receiver",
		throws(TypeError, () => headersGetter.call({})) &&
			throws(TypeError, () => headersGetter.call(new Request("https://example.com/"))),
	);

	const customStatus = new Response(null, { status: 299, statusText: "Fine\t\x80" });
	check("Response honors statusText", customStatus.statusText === "Fine\t\x80");
	check(
		"Response validates statusText reason phrase",
		throws(TypeError, () => new Response(null, { statusText: "bad\nphrase" })) &&
			throws(TypeError, () => new Response(null, { statusText: "bad\u20ac" })),
	);
	check(
		"Response.json honors statusText",
		Response.json({}, { status: 201, statusText: "Made" }).statusText === "Made",
	);

	const errorResponse = Response.error();
	check(
		"Response.error invariants",
		errorResponse.type === "error" &&
			errorResponse.status === 0 &&
			errorResponse.statusText === "" &&
			errorResponse.ok === false &&
			errorResponse.url === "" &&
			errorResponse.redirected === false &&
			errorResponse.body === null &&
			errorResponse.bodyUsed === false &&
			errorResponse.headers instanceof Headers &&
			errorResponse.headers.get("content-type") === null,
	);
	check(
		"Response.error headers are immutable",
		rejectsHeaderMutations(errorResponse.headers) &&
			errorResponse.headers.get("x-guard") === null &&
			[...errorResponse.headers].length === 0,
	);
	const errorHeadersCopy = new Headers(errorResponse.headers);
	check(
		"copying immutable empty headers produces mutable headers",
		mutatesHeaders(errorHeadersCopy),
	);

	check(
		"Response and Request constructor headers are mutable",
		mutatesHeaders(new Response().headers) &&
			mutatesHeaders(new Request("https://example.com/").headers),
	);
	const cookies = [
		["Set-Cookie", "a=1; Path=/"],
		["set-cookie", "b=2; Path=/"],
	];
	const cookieResponse = new Response(null, { headers: cookies });
	check(
		"Response exposes separate cookie headers",
		cookieResponse.headers.getSetCookie().join("|") === "a=1; Path=/|b=2; Path=/",
	);
	const cookieCopy = new Response(null, { headers: cookieResponse.headers });
	cookieResponse.headers.append("set-cookie", "c=3; Path=/");
	check(
		"Response cookies can be appended",
		cookieResponse.headers.getSetCookie().join("|") ===
			"a=1; Path=/|b=2; Path=/|c=3; Path=/",
	);
	cookieResponse.headers.set("set-cookie", "d=4; Path=/");
	check(
		"Response cookies can be replaced",
		cookieResponse.headers.getSetCookie().join("|") === "d=4; Path=/",
	);
	cookieResponse.headers.delete("set-cookie");
	check("Response cookies can be deleted", !cookieResponse.headers.has("set-cookie"));
	check(
		"Response header copies preserve independent cookie lists",
		cookieCopy.headers.getSetCookie().join("|") === "a=1; Path=/|b=2; Path=/",
	);
	check(
		"Response.json preserves cookie headers",
		Response.json({}, { headers: cookies }).headers.getSetCookie().join("|") ===
			"a=1; Path=/|b=2; Path=/",
	);

	check(
		"Response string Content-Type",
		new Response("body").headers.get("content-type") === "text/plain;charset=UTF-8",
	);
	check(
		"Response URLSearchParams Content-Type",
		new Response(new URLSearchParams("a=1")).headers.get("content-type") ===
			"application/x-www-form-urlencoded;charset=UTF-8",
	);
	check(
		"Response explicit Content-Type wins",
		new Response("body", {
			headers: { "content-type": "application/custom" },
		}).headers.get("content-type") === "application/custom",
	);

	check(
		"Request string Content-Type",
		new Request("https://example.com/", { method: "POST", body: "body" }).headers.get(
			"content-type",
		) === "text/plain;charset=UTF-8",
	);
	check(
		"Request URLSearchParams Content-Type",
		new Request("https://example.com/", {
			method: "POST",
			body: new URLSearchParams("a=1"),
		}).headers.get("content-type") === "application/x-www-form-urlencoded;charset=UTF-8",
	);
	check(
		"Request explicit Content-Type wins",
		new Request("https://example.com/", {
			method: "POST",
			body: "body",
			headers: { "content-type": "application/custom" },
		}).headers.get("content-type") === "application/custom",
	);

	const responseOrder = [];
	const orderedResponse = new Response(
		{
			toString() {
				responseOrder.push("body");
				return "converted";
			},
		},
		{
			get headers() {
				responseOrder.push("headers");
				return [];
			},
			get status() {
				responseOrder.push("status");
				return 200;
			},
		},
	);
	check(
		"Response converts the BodyInit union before reading ResponseInit",
		responseOrder.join(",") === "body,headers,status" &&
			(await orderedResponse.text()) === "converted",
	);

	const requestOrder = [];
	const orderedRequest = new Request(
		{
			toString() {
				requestOrder.push("input");
				return " HTTPS://ExAmPle.test:443/a/../b?q=c d#é ";
			},
		},
		{
			get body() {
				requestOrder.push("body");
				return {
					toString() {
						requestOrder.push("body value");
						return "converted";
					},
				};
			},
			get headers() {
				requestOrder.push("headers");
				return new Proxy(
					{ "x-test": "present" },
					{
						ownKeys(headers) {
							requestOrder.push("header names");
							return Reflect.ownKeys(headers);
						},
					},
				);
			},
			get method() {
				requestOrder.push("method");
				return "POST";
			},
			get window() {
				requestOrder.push("window");
				return null;
			},
		},
	);
	check(
		"Request converts each dictionary member before reading the next one",
		requestOrder.join(",") ===
			"input,body,body value,headers,header names,method,window" &&
			orderedRequest.headers.get("x-test") === "present" &&
			(await orderedRequest.text()) === "converted",
	);
	check(
		"Request serializes an absolute URL and accepts relative server targets",
		orderedRequest.url === "https://example.test/b?q=c%20d#%C3%A9" &&
			new Request("/local?next=https://example.test/").url ===
				"/local?next=https://example.test/" &&
			throws(TypeError, () => new Request("https:////user:pwd@example.test")),
	);

	const params = new URLSearchParams("a=b+c");
	params.toString = () => {
		throw new Error("overridden toString");
	};
	check(
		"BodyInit serializes the URLSearchParams list directly",
		(await new Response(params).text()) === "a=b+c" &&
			(await new Request("https://example.test/", {
				method: "POST",
				body: params,
			}).text()) === "a=b+c",
	);

	const mimeResponse = new Response("body", {
		headers: [
			["Content-Type", "text/html; charset=UTF-8"],
			["Content-Type", 'TEXT/HTML; label="A,B"'],
			["Content-Type", "*/*, malformed"],
		],
	});
	check(
		"Body blob uses the last valid MIME type and carries the charset for its essence",
		(await mimeResponse.blob()).type === 'text/html;label="a,b";charset=utf-8',
	);
	const dataResponse = new Response("a=1", {
		headers: [
			["Content-Type", "text/plain"],
			["Content-Type", "application/x-www-form-urlencoded"],
		],
	});
	check(
		"Body formData uses the last valid MIME type",
		(await dataResponse.formData()).get("a") === "1",
	);

	const shared = new SharedArrayBuffer(2);
	check(
		"BodyInit stringifies a bare SharedArrayBuffer",
		(await new Response(shared).text()) === "[object SharedArrayBuffer]",
	);
	check(
		"Node BodyInit stringifies SharedArrayBuffer-backed views",
		// Naming `process` makes this a Node program; one without it rejects these views.
		process.versions.node !== undefined &&
			(await new Response(new Uint8Array(shared)).text()) === "0,0" &&
			(await new Request("https://example.test/", {
				method: "POST",
				body: new DataView(shared),
			}).text()) === "[object DataView]",
	);

	const responseBuffer = new ArrayBuffer(6);
	new Uint8Array(responseBuffer).set([10, 11, 12, 13, 14, 15]);
	const responseView = new DataView(responseBuffer, 2, 3);
	Object.defineProperty(responseView, "byteOffset", { value: 0 });
	Object.defineProperty(responseView, "byteLength", { value: 6 });
	const responseViewBytes = await new Response(responseView).bytes();
	check(
		"Response accepts DataView offset",
		responseViewBytes.length === 3 &&
			responseViewBytes[0] === 12 &&
			responseViewBytes[2] === 14,
	);

	const requestBuffer = new ArrayBuffer(7);
	new Uint8Array(requestBuffer).set([20, 21, 22, 23, 24, 25, 26]);
	const requestViewBytes = await new Request("https://example.com/", {
		method: "POST",
		body: new DataView(requestBuffer, 3, 2),
	}).bytes();
	check(
		"Request accepts DataView offset",
		requestViewBytes.length === 2 &&
			requestViewBytes[0] === 23 &&
			requestViewBytes[1] === 24,
	);

	const emptyTypedBytes = await new Response(new Uint8Array(new ArrayBuffer(0))).bytes();
	const endOffsetBuffer = new ArrayBuffer(4);
	const emptyDataViewBytes = await new Request("https://example.com/", {
		method: "POST",
		body: new DataView(endOffsetBuffer, 4, 0),
	}).bytes();
	check(
		"zero-length body views avoid null pointer arithmetic",
		emptyTypedBytes.length === 0 && emptyDataViewBytes.length === 0,
	);

	const detachedDataViewBuffer = new ArrayBuffer(4);
	const detachedDataView = new DataView(detachedDataViewBuffer, 1, 2);
	detachedDataViewBuffer.transfer();
	const detachedTypedArrayBuffer = new ArrayBuffer(4);
	const detachedTypedArray = new Uint8Array(detachedTypedArrayBuffer, 1, 2);
	detachedTypedArrayBuffer.transfer();
	const detachedArrayBuffer = new ArrayBuffer(4);
	detachedArrayBuffer.transfer();
	check(
		"detached body sources are rejected",
		throws(TypeError, () => new Response(detachedDataView)) &&
			throws(TypeError, () => new Response(detachedArrayBuffer)) &&
			throws(
				TypeError,
				() =>
					new Request("https://example.com/", {
						method: "POST",
						body: detachedTypedArray,
					}),
			),
	);

	const resizableBuffer = new ArrayBuffer(8, { maxByteLength: 8 });
	const outOfBoundsTypedArray = new Uint8Array(resizableBuffer, 4, 4);
	const outOfBoundsDataView = new DataView(resizableBuffer, 4, 4);
	resizableBuffer.resize(2);
	check(
		"out-of-bounds body views are rejected",
		throws(TypeError, () => new Response(outOfBoundsTypedArray)) &&
			throws(
				TypeError,
				() =>
					new Request("https://example.com/", {
						method: "POST",
						body: outOfBoundsDataView,
					}),
			),
	);
	const trackingBodyBuffer = new ArrayBuffer(5, { maxByteLength: 8 });
	new Uint8Array(trackingBodyBuffer).set([30, 31, 32, 33, 34]);
	const trackingBodyView = new DataView(trackingBodyBuffer, 1);
	trackingBodyBuffer.resize(3);
	const trackingBodyBytes = await new Response(trackingBodyView).bytes();
	check(
		"length-tracking DataView body uses its resized window",
		trackingBodyBytes.length === 2 &&
			trackingBodyBytes[0] === 31 &&
			trackingBodyBytes[1] === 32,
	);

	check(
		"Request normalizes standard methods",
		new Request("https://example.com/", { method: "post" }).method === "POST" &&
			new Request("https://example.com/", { method: "deLETe" }).method === "DELETE",
	);
	check(
		"Request preserves extension method case",
		new Request("https://example.com/", { method: "patch" }).method === "patch",
	);
	const url = "https://example.com/";
	const WrappedRequest = new Proxy(Request, {});
	const wrapped = new WrappedRequest(url, { method: "POST", body: "wrapped" });
	check(
		"Request follows a proxy newTarget's prototype",
		(await wrapped.text()) === "wrapped",
	);
	const keepalive = new Request(url, { keepalive: 1 });
	check(
		"Request clone preserves keepalive",
		keepalive.keepalive && keepalive.clone().keepalive,
	);
	check(
		"Request init overrides inherited keepalive",
		!new Request(keepalive, { keepalive: false }).keepalive,
	);
	check(
		"Request rejects streaming uploads with keepalive",
		throws(
			TypeError,
			() =>
				new Request(url, {
					keepalive: true,
					method: "POST",
					duplex: "half",
					body: new ReadableStream(),
				}),
		),
	);
	const upload = new Request(url, {
		method: "POST",
		duplex: "half",
		body: new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array([65]));
				controller.close();
			},
		}),
	});
	check(
		"Request rejects changing a streaming upload to GET before disturbing it",
		throws(TypeError, () => new Request(upload, { method: "GET" })) && !upload.bodyUsed,
	);
	const forwarded = new Request(upload);
	check("Copying a streaming Request immediately disturbs its source", upload.bodyUsed);
	check(
		"A forwarded Request retains the unread upload",
		(await forwarded.text()) === "A",
	);
	const byteRequest = new Request(url, { method: "POST", body: "AB" });
	const originalBody = byteRequest.body;
	const byteClone = byteRequest.clone();
	check(
		"Cloning a byte-backed Request replaces and locks its original stream",
		originalBody.locked && byteRequest.body !== originalBody,
	);
	let branchCanceled = false;
	const cancelBranch = byteRequest.body.cancel().then(() => {
		branchCanceled = true;
	});
	await Promise.resolve();
	check(
		"Canceling one byte-backed Request branch waits for its sibling",
		!branchCanceled,
	);
	const byob = byteClone.body.getReader({ mode: "byob" });
	const chunk = await byob.read(new Uint8Array(2));
	const end = await byob.read(new Uint8Array(2));
	check(
		"A sibling byte-backed Request branch still supports BYOB",
		!chunk.done && chunk.value[0] === 65 && chunk.value[1] === 66 && end.done,
	);
	await cancelBranch;
	const byteForward = new Request(new Request(url, { method: "POST", body: "AB" }));
	check(
		"A Request proxy exposes a default stream even when the source supports BYOB",
		throws(TypeError, () => byteForward.body.getReader({ mode: "byob" })),
	);
	const canceled = new Request(url, {
		method: "POST",
		duplex: "half",
		body: new ReadableStream(),
	});
	await canceled.body.cancel();
	check(
		"Request cannot forward a canceled body after its lock is released",
		throws(TypeError, () => new Request(canceled)),
	);
	const otherStream = new TransformStream();
	check(
		"BodyInit falls back to string conversion for other stream classes",
		(await new Response(otherStream).text()) === "[object TransformStream]",
	);
	const buffered = new Response("contents");
	const blobPromise = buffered.blob();
	check("Buffered body consumption claims the body synchronously", buffered.bodyUsed);
	queueMicrotask(() => buffered.headers.set("content-type", "text/html"));
	check(
		"Buffered body conversion reads the MIME type after the read",
		(await blobPromise).type === "text/html",
	);
	const abortReason = new Error("upload canceled");
	let cancelReason;
	const abortedBody = new ReadableStream({
		cancel(reason) {
			cancelReason = reason;
		},
	});
	const abortedFetch = fetch("http://127.0.0.1:1", {
		method: "POST",
		duplex: "half",
		body: abortedBody,
		signal: AbortSignal.abort(abortReason),
	});
	check(
		"A pre-aborted fetch cancels the upload synchronously",
		cancelReason === abortReason,
	);
	check(
		"A pre-aborted fetch rejects with the same reason as the upload",
		(await abortedFetch.catch((reason) => reason)) === cancelReason &&
			!abortedBody.locked,
	);
	check(
		"Request rejects invalid and forbidden methods",
		throws(
			TypeError,
			() => new Request("https://example.com/", { method: "bad method" }),
		) &&
			throws(
				TypeError,
				() => new Request("https://example.com/", { method: "CONNECT" }),
			) &&
			throws(TypeError, () => new Request("https://example.com/", { method: "trace" })) &&
			throws(TypeError, () => new Request("https://example.com/", { method: "TRACK" })) &&
			throws(TypeError, () => new Request("https://example.com/", { method: "x\u20ac" })),
	);

	const redirect = Response.redirect("https://example.com/a/../b", "303");
	check(
		"Response.redirect validates and serializes URL",
		redirect.status === 303 &&
			redirect.statusText === "" &&
			redirect.type === "default" &&
			redirect.url === "" &&
			redirect.redirected === false &&
			redirect.headers.get("location") === "https://example.com/b",
	);
	check(
		"Response.redirect headers are immutable",
		rejectsHeaderMutations(redirect.headers) &&
			redirect.headers.get("location") === "https://example.com/b" &&
			[...redirect.headers].length === 1 &&
			[...redirect.headers][0].join("=") === "location=https://example.com/b",
	);
	const redirectHeadersCopy = new Headers(redirect.headers);
	redirectHeadersCopy.set("location", "https://example.org/");
	check(
		"copying immutable populated headers preserves entries without the guard",
		redirectHeadersCopy.get("location") === "https://example.org/" &&
			redirect.headers.get("location") === "https://example.com/b",
	);
	check(
		"Response.redirect allows only redirect statuses",
		[301, 302, 303, 307, 308].every(
			(status) => Response.redirect("https://example.com/", status).status === status,
		) &&
			Response.redirect("https://example.com/", undefined).status === 302 &&
			throws(RangeError, () => Response.redirect("https://example.com/", 300)),
	);
	check(
		"Response.redirect rejects invalid URLs",
		throws(TypeError, () => Response.redirect("http://[")),
	);
}

run().then(
	() => {
		let passed = 0;
		for (const [name, result] of results) {
			if (result) passed++;
			else console.log("FAIL: " + name);
		}
		console.log("RESULT " + passed + "/" + results.length);
	},
	(error) => {
		console.log("FAIL: unexpected " + error);
		console.log("RESULT 0/1");
	},
);
