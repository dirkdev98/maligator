Serve HTTP with `maligator:http`: a `fetch` handler takes a `Request` and returns a `Response`, as in other Fetch API servers.

## Start a listener

```typescript maligator.build.ts
import { defineBuild } from "@maligator/cli";

export default defineBuild({ entry: "src/index.ts" });
```

{{example:http.ts}}

Save the example as `src/index.ts` and run `maligator dev`. Once it prints the
listening address, send requests from a second terminal.

```shell
curl http://127.0.0.1:3000/
curl -i http://127.0.0.1:3000/missing
```

The first request returns `hello`; the second returns status 404. [ready](/api/application#ready) reports startup completion to the development supervisor after the listener has started.

`serve` throws for invalid options and when it cannot bind, such as a port in use. Port `0` lets the OS choose; `server.port` and `server.url` report the result. Bind `127.0.0.1` for a listener only this machine reaches.

## Handle failures and shut down

A handler that throws or rejects reaches the `error` handler. Without one, the server logs the error and answers a plain 500, so clients never see its details:

```typescript src/index.ts
import { serve } from "maligator:http";

serve({
	port: 3000,
	fetch: () => {
		throw new Error("unavailable");
	},
	error: (error) => new Response(`failed: ${String(error)}`, { status: 503 }),
});
```

If a response body stream fails after headers are sent, the client receives a truncated body and the server logs the error through `console.error`. The `error` handler can supply a response only before headers are sent. A client that disconnects cancels the body stream instead, which is not logged.

`server.close()` stops accepting connections and fulfills once in-flight requests have finished. `await using` closes the server at the end of its scope, and a `signal` option closes it when an `AbortSignal` aborts.

## Serve files

`serveAsset` turns a [declared asset](/guides/assets) into a handler. It sets the media type, an `ETag` and `Cache-Control`, answers `If-None-Match` with 304, honours a single `Range`, and serves a directory's `index.html` for paths that end in `/`:

```typescript src/index.ts
import { embedDirectory } from "maligator:assets";
import { serve, serveAsset } from "maligator:http";

const site = serveAsset(embedDirectory("../public"), {
	fallback: "index.html",
	immutable: ["assets/**"],
});
serve({ port: 3000, fetch: site });
```

`fallback` answers paths that name no file, as a client-side router expects. `immutable` marks content-hashed files as cacheable forever; other files revalidate. `prefix` serves the directory below a path, such as `/static`. A build stores Brotli and gzip copies of the text files a program serves and picks one by `Accept-Encoding`.

When `serveAsset` is the whole handler, the server answers in native code without running JavaScript for each request. Call the handler from your own `fetch` to combine it with routes:

```typescript src/index.ts
import { embedDirectory } from "maligator:assets";
import { serve, serveAsset } from "maligator:http";

const files = serveAsset(embedDirectory("../web/dist"), { fallback: "index.html" });

serve({
	port: 3000,
	fetch(request) {
		const { pathname } = new URL(request.url);
		if (pathname.startsWith("/api/")) return Response.json({ path: pathname });
		return files(request);
	},
});
```

## Develop a frontend behind the server

A declaration with a [watcher](/guides/assets#produce-files-with-a-build-step) serves from its dev server while the watcher runs: `serveAsset` forwards each request to the watcher's `url`, so the page, the API and the frontend's live updates share one origin. Point the dev server's hot-reload socket at its own port, such as Vite's `server.hmr.clientPort`, because the forwarding answers plain requests. A build embeds the produced files instead.

## Make requests

You can call the global `fetch` or import it from `maligator:http`. It streams request and response bodies, follows redirects, decodes gzip, deflate, Brotli and Zstandard bodies, including stacked codings such as `gzip, zstd`, and stops when its `AbortSignal` fires. Run the listener above before trying this client.

```typescript
const response = await fetch("http://127.0.0.1:3000/", {
	signal: AbortSignal.timeout(5000),
});
console.log(response.status, await response.text());
```

As in Deno and Node, a server has no browser context: `fetch` enforces no CORS, keeps no cookies or HTTP cache, sends no referrer, and resolves `redirect: "manual"` with the 3xx response itself. A network failure rejects with a `TypeError` whose `cause` says what failed. HTTPS requests offer HTTP/2 and share one connection per origin when the server accepts it, and fall back to HTTP/1.1 otherwise; plain `http:` requests use HTTP/1.1. A request the server refused or never processed is sent again when its body is not a stream. A request with `integrity` metadata resolves only once the whole body arrived and its SHA-256, SHA-384 or SHA-512 digest matched, and rejects with a `TypeError` otherwise; only such a request buffers its body.

Concurrent requests to a new origin wait for the first one's handshake and then share its connection. Requests above the server's stream limit queue in order until a stream frees up. An idle HTTP/2 connection stays open until the server closes it, as services such as Apple Push Notifications expect, and doesn't keep the process alive. A request on a connection that has been silent for 10 seconds waits for a PING to come back first, and moves to a new connection when none does within 10 seconds. Set `MAL_FETCH_HTTP2=0` in the environment to keep `fetch` on HTTP/1.1, for example when a server's HTTP/2 support misbehaves; `node:http2` is unaffected.

## Use node:http

Import `createServer` from `node:http` to use Node’s request and response streams.

```typescript src/index.ts
import { createServer } from "node:http";
import { ready } from "maligator:application";

createServer((_request, response) => {
	response.writeHead(200, { "content-type": "text/plain" });
	response.end("hello");
}).listen(3000, "127.0.0.1", () => ready());
```

For an `upgrade` or `connect` event, the listener takes ownership of the socket and receives the unread bytes in `head`. With no server listener, an upgrade is handled as an ordinary HTTP request and a CONNECT closes the connection.

## Use node:http2

`node:http2` provides Node’s HTTP/2 sessions and streams for clients and servers. `createSecureServer` negotiates `h2` through ALPN and, with `allowHTTP1: true`, answers HTTP/1.1 clients through the same request handler. `createServer` speaks cleartext HTTP/2 only, as in Node. Use `connect` when a service requires HTTP/2 itself or when you need streams, trailers or pushed responses on one session. Its options pass through to `tls.connect`, so PEM `ca`, `cert` and `key` options, or a PKCS#12 `pfx` file with its `passphrase`, present a client certificate to servers that require one. A `pfx` file loads when Node's would: AES and 3DES encryption load, while the RC2 of `openssl pkcs12 -legacy` and macOS Keychain exports fails with Node's `ERR_CRYPTO_UNSUPPORTED_OPERATION`. Re-export such a file with OpenSSL 3 to use it. Link the module with a literal specifier such as `import http2 from "node:http2"` or `require("http2")`. See [runtime module loading](/guides/build-configuration#load-modules-at-run-time) for computed names.

```typescript src/index.ts
import { readFileSync } from "node:fs";
import { createSecureServer } from "node:http2";
import { ready } from "maligator:application";

createSecureServer(
	{ key: readFileSync("key.pem"), cert: readFileSync("cert.pem"), allowHTTP1: true },
	(_request, response) => {
		response.writeHead(200, { "content-type": "text/plain" });
		response.end("hello");
	},
).listen(3000, "127.0.0.1", () => ready());
```

Use one of these examples at a time on port 3000. Consult [Compatibility](/compatibility) for supported Node and Web APIs before using a framework. Continue with [production builds](/guides/production) for packaging.
