Use `dev` to keep the compiler session alive while you edit. Each successful rebuild starts a fresh application generation.

## Watch your entry point

From a project with `maligator.build.ts`:

```shell
maligator dev
maligator dev src/index.ts -- first-argument "two words"
```

Everything after `--` reaches the application unchanged. `dev` watches the dependency graph. It reports when the application starts, which files change, and how long a successful rebuild took. A compile failure leaves the last good application running. Fix the error and save again.

Module instances and globals start fresh in each replacement. Store data that must survive a restart in an external resource such as a file or database.

## Report readiness

For an application with asynchronous startup, call [ready](/api/application#ready) after your own resources accept work:

```typescript src/index.ts
import { createServer } from "node:http";
import { ready } from "maligator:application";

createServer((_request, response) => response.end("hello")).listen(
	3000,
	"127.0.0.1",
	() => ready(),
);
```

`ready()` returns `true` under the development supervisor and `false` in a standalone application or ordinary worker. Repeated calls are harmless.

In the process runner, `ready()` reports that the process is supervised. The process opens and closes its own listeners.

## Connections during a restart

The process runner closes the old application's listeners when it stops the process. Requests in progress end with it. Clients can see refused connections until the next process starts listening.

## Inspect a restart

```shell
maligator dev --status
```

The status stream on stderr reports when a generation builds, starts, fails, or exits. For a startup error, check the application's output. For a syntax error, use the [source location and code frame](/guides/troubleshooting#compile-error-locations).

Press Ctrl+C or send SIGTERM to stop the watcher and application. For test reruns, use [application testing](/guides/testing); for a distributable binary, use [production builds](/guides/production).
