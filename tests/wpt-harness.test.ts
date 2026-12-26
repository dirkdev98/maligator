import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
	classifyWptResults,
	createWptExecutionEnvironment,
	createWptProgram,
	loadPinnedWptTest,
	parseWptExpectations,
	parseWptManifest,
	parseWptMetadata,
	parseWptOutput,
	parseWptPolicy,
	resolveWptScriptPath,
	selectWptExecutionDimensions,
	selectWptManifestEntries,
	shouldAbortWptRun,
	validateWptExpectations,
	WPT_REVISION,
} from "./wpt/harness.ts";
import type {
	WptExecutionKey,
	WptManifestEntry,
	WptPinnedTest,
	WptSubtestResult,
} from "./wpt/harness.ts";
import { withWptServer } from "./wpt/server.ts";

const defaultExecution: WptExecutionKey = {
	path: "url/a.any.js",
	variant: "",
	backend: "compiled",
	mode: "normal",
};

function hash(source: string | Buffer): string {
	return createHash("sha256").update(source).digest("hex");
}

function listFiles(root: string, directory = root): Array<string> {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const absolute = path.join(directory, entry.name);
		if (entry.isDirectory()) return listFiles(root, absolute);
		return entry.isFile()
			? [path.relative(root, absolute).split(path.sep).join("/")]
			: [];
	});
}

function testEntry(
	source: string,
	overrides: Partial<WptManifestEntry> = {},
): WptManifestEntry {
	return {
		path: "url/a.any.js",
		sha256: hash(source),
		target: "server-main",
		modes: ["normal", "gc-stress"],
		metadata: parseWptMetadata(source).declarations,
		includes: [],
		...overrides,
	};
}

function pinnedTest(
	source: string,
	includes: WptPinnedTest["includes"] = [],
): WptPinnedTest {
	return { source, metadata: parseWptMetadata(source), includes };
}

function runProgram(
	source: string,
	options: {
		entry?: WptManifestEntry;
		includes?: WptPinnedTest["includes"];
		variant?: string;
		timeout?: number;
	} = {},
) {
	const entry = options.entry ?? testEntry(source);
	const variant = options.variant ?? parseWptMetadata(source).variants[0] ?? "";
	const execution = { ...defaultExecution, path: entry.path, variant };
	const program = createWptProgram(
		entry,
		pinnedTest(source, options.includes),
		variant,
		options.timeout,
	);
	const stdout = execFileSync("node", ["--input-type=commonjs", "--eval", program], {
		encoding: "utf8",
		timeout: 2_000,
	});
	return { program, ...parseWptOutput(stdout, execution) };
}

function result(overrides: Partial<WptSubtestResult> = {}): WptSubtestResult {
	return {
		...defaultExecution,
		id: 1,
		subtest: "known defect",
		occurrence: 1,
		status: "FAIL",
		message: "still broken",
		...overrides,
	};
}

describe("curated WPT harness", () => {
	it("requires schema 2 and an explicit server-main target and modes", () => {
		const source = "test(function() {}, 'ok');";
		const entry = testEntry(source);
		const manifest = parseWptManifest(
			JSON.stringify({
				schemaVersion: 2,
				repository: "https://example.test/wpt.git",
				revision: WPT_REVISION,
				tests: [entry],
			}),
		);
		expect(manifest.tests[0]).toMatchObject({
			path: "url/a.any.js",
			target: "server-main",
			modes: ["normal", "gc-stress"],
		});
		expect(() =>
			parseWptManifest(JSON.stringify({ ...manifest, schemaVersion: 1 })),
		).toThrow("schema 2");
		expect(() =>
			parseWptManifest(
				JSON.stringify({ ...manifest, tests: [{ ...entry, target: "window" }] }),
			),
		).toThrow("target must be server-main");
		expect(() =>
			parseWptManifest(
				JSON.stringify({ ...manifest, tests: [{ ...entry, path: "url/*.js" }] }),
			),
		).toThrow("exact repository-relative path");
		expect(() =>
			parseWptManifest(
				JSON.stringify({
					...manifest,
					tests: [{ ...entry, modes: ["gc-stress", "normal"] }],
				}),
			),
		).toThrow("unique and ordered");
	});

	it("parses only the initial contiguous META block and preserves declaration order", () => {
		const metadata = parseWptMetadata(
			[
				"// META: title=Initial title",
				"// META: global=window,worker",
				"// META: variant=?first#hash",
				"// META: script=../support/first.js",
				"// META: variant=#second",
				"// META: script=/common/second.js",
				"// META: timeout=long",
				"",
				"// META: title=Too late",
			].join("\n"),
		);
		expect(metadata.title).toBe("Initial title");
		expect(metadata.globals).toEqual(["window", "worker"]);
		expect(metadata.variants).toEqual(["?first#hash", "#second"]);
		expect(metadata.scripts).toEqual(["../support/first.js", "/common/second.js"]);
		expect(metadata.timeout).toBe("long");
		expect(metadata.declarations.map((item) => item.name)).toEqual([
			"title",
			"global",
			"variant",
			"script",
			"variant",
			"script",
			"timeout",
		]);
		expect(parseWptMetadata("\n// META: title=Not initial").declarations).toEqual([]);
		expect(parseWptMetadata("test(() => {});\n// META: variant=?late").variants).toEqual([
			"",
		]);
	});

	it("validates variants and repeated metadata contracts", () => {
		expect(() => parseWptMetadata("// META: variant=plain")).toThrow("query/fragment");
		expect(() => parseWptMetadata("// META: variant=?a b")).toThrow("query/fragment");
		expect(() =>
			parseWptMetadata("// META: variant=?same\n// META: variant=?same"),
		).toThrow("duplicate variant");
		expect(() => parseWptMetadata("// META: title=one\n// META: title=two")).toThrow(
			"repeated title",
		);
		expect(() => parseWptMetadata("// META: timeout=short")).toThrow(
			"unsupported timeout metadata",
		);
		expect(() =>
			parseWptMetadata("// META: timeout=long\n// META: timeout=long"),
		).toThrow("repeated timeout metadata");
	});

	it("resolves root-relative and relative scripts without permitting escapes", () => {
		expect(resolveWptScriptPath("test.any.js", "helper.js")).toBe("helper.js");
		expect(resolveWptScriptPath("a/b/test.any.js", "helper.js")).toBe("a/b/helper.js");
		expect(() =>
			resolveWptScriptPath("a/b/test.any.js", "../support/helper.js?x=1"),
		).toThrow("unsafe");
		expect(resolveWptScriptPath("a/b/test.any.js", "/common/helper.js")).toBe(
			"common/helper.js",
		);
		expect(() => resolveWptScriptPath("a/test.any.js", "../../outside.js")).toThrow(
			"escapes the root",
		);
		expect(() =>
			resolveWptScriptPath("a/test.any.js", "https://example.test/a.js"),
		).toThrow("unsafe");
		expect(() => resolveWptScriptPath("a/test.any.js", "//example.test/a.js")).toThrow(
			"unsafe",
		);
		expect(() => resolveWptScriptPath("a/test.any.js", "?query-only")).toThrow("unsafe");
		expect(() => resolveWptScriptPath("a/test.any.js", "helper.js#fragment")).toThrow(
			"unsafe",
		);
		expect(() => resolveWptScriptPath("a/test.any.js", "helper.sub.js")).toThrow(
			"dynamic",
		);
		expect(() => resolveWptScriptPath("a/test.any.js", "generate.py")).toThrow("dynamic");
		expect(() => resolveWptScriptPath("a/test.any.js", "raw.asis")).toThrow("dynamic");
		expect(() => resolveWptScriptPath("a/test.any.js", "%2e%2e/%2e%2e/a.js")).toThrow(
			"escapes the root",
		);
	});

	it("rejects source and support scripts that are missing or differ from their pins", () => {
		const root = mkdtempSync(path.join(tmpdir(), "maligator-wpt-"));
		const source = [
			"// META: script=helper.js",
			"// META: script=/common/root.js",
			"test(function() {}, 'loaded');",
		].join("\n");
		const helper = "globalThis.loaded = ['helper'];";
		const common = "globalThis.loaded.push('root');";
		try {
			mkdirSync(path.join(root, "url"));
			mkdirSync(path.join(root, "common"));
			writeFileSync(path.join(root, "url/a.any.js"), source);
			writeFileSync(path.join(root, "url/helper.js"), helper);
			writeFileSync(path.join(root, "common/root.js"), common);
			const entry = testEntry(source, {
				includes: [
					{ path: "url/helper.js", sha256: hash(helper) },
					{ path: "common/root.js", sha256: hash(common) },
				],
			});
			const loaded = loadPinnedWptTest(root, entry);
			expect(loaded.includes.map((item) => item.path)).toEqual([
				"url/helper.js",
				"common/root.js",
			]);
			expect(() =>
				loadPinnedWptTest(root, {
					...entry,
					metadata: [{ name: "script", value: "/common/root.js" }],
				}),
			).toThrow("metadata differs");
			expect(() =>
				loadPinnedWptTest(root, {
					...entry,
					includes: [
						{ ...entry.includes[0]!, sha256: "0".repeat(64) },
						entry.includes[1]!,
					],
				}),
			).toThrow("SHA-256");
			rmSync(path.join(root, "url/a.any.js"));
			expect(() => loadPinnedWptTest(root, entry)).toThrow(
				"WPT fixture is missing: url/a.any.js",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("loads every curated fixture against its schema-2 metadata pins", () => {
		const manifest = parseWptManifest(
			readFileSync(path.join(import.meta.dirname, "wpt/curated.json"), "utf8"),
		);
		const fixtureRoot = path.join(import.meta.dirname, "wpt/fixtures/wpt");
		for (const entry of manifest.tests) {
			expect(loadPinnedWptTest(fixtureRoot, entry).source.length).toBeGreaterThan(0);
		}
		const registeredFiles = new Set(
			manifest.tests.flatMap((entry) => [
				entry.path,
				...entry.includes.map((include) => include.path),
				...(entry.resources ?? []).map((resource) => resource.path),
			]),
		);
		expect(listFiles(fixtureRoot).sort()).toEqual([...registeredFiles].sort());
	});

	it("resolves relative Request URLs and serves pinned bytes over loopback", async () => {
		const source = `promise_test(async () => {
  const response = await fetch(new Request("binary"));
  assert_equals(response.status, 200);
  assert_array_equals(new Uint8Array(await response.arrayBuffer()), [255, 0, 254]);
}, "read pinned bytes");`;
		const entry = testEntry(source, { server: true });
		const pinned = {
			...pinnedTest(source),
			resources: [{ path: "url/binary", bytes: Buffer.from([255, 0, 254]) }],
		};
		const program = createWptProgram(entry, pinned, "");
		const { result } = await withWptServer(entry, pinned, async (origin) => {
			const { stdout } = await promisify(execFile)("node", ["--eval", program], {
				env: { ...process.env, MAL_WPT_ORIGIN: origin },
				timeout: 2_000,
			});
			return parseWptOutput(stdout, { ...defaultExecution, path: entry.path });
		});
		expect(result.subtests).toMatchObject([{ status: "PASS" }]);
	});

	it("redirects a request with an extension method split across reads", async () => {
		const entry = testEntry("", { server: true });
		const { result } = await withWptServer(entry, pinnedTest(""), async (origin) => {
			const url = new URL(origin);
			const socket = connect(Number(url.port), url.hostname);
			socket.setTimeout(1_000, () => socket.destroy());
			const chunks: Array<Buffer> = [];
			socket.on("data", (chunk: Buffer) => chunks.push(chunk));
			await once(socket, "connect");
			const closed = once(socket, "close");
			socket.write("TES");
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 10);
			});
			socket.end(
				"TING /fetch/api/resources/redirect.py?redirect_status=303&location=method.py HTTP/1.1\r\nHost: localhost\r\n\r\n",
			);
			await closed;
			return Buffer.concat(chunks).toString("ascii");
		});
		expect(result).toMatch(/^HTTP\/1\.1 303 /);
		expect(result).toContain("Location: method.py?");
	});

	it("runs the adapter, includes, and test source in declaration order", () => {
		const source = [
			"// META: script=first.js",
			"// META: script=second.js",
			"test(function() { assert_array_equals(order, ['first', 'second']); }, 'order');",
		].join("\n");
		const entry = testEntry(source, {
			includes: [
				{ path: "url/first.js", sha256: "a".repeat(64) },
				{ path: "url/second.js", sha256: "b".repeat(64) },
			],
		});
		const includes = [
			{
				path: "url/first.js",
				source: "var order = [typeof test === 'function' ? 'first' : 'before adapter'];",
			},
			{ path: "url/second.js", source: "order.push('second');" },
		];
		expect(runProgram(source, { entry, includes }).subtests[0]?.status).toBe("PASS");
	});

	it.each([
		{ mode: "strict", directive: '"use strict";', receiver: "undefined" },
		{ mode: "sloppy", directive: "", receiver: "globalThis" },
	])(
		"preserves $mode test callback receivers without changing support code",
		({ directive, receiver }) => {
			const source = `// META: title=Callback receivers
${directive}
const topLevelReceiver = this;
promise_test(() => {
  const writer = new WritableStream({}, {
    size() {
      assert_equals(this, ${receiver});
      assert_equals(topLevelReceiver, globalThis);
      assert_equals(supportReceiver(), globalThis);
      return 1;
    }
  }).getWriter();
  return writer.write('chunk');
}, 'size callback receiver');
`;
			const parsed = runProgram(source, {
				includes: [
					{
						path: "support.js",
						source: "function supportReceiver() { return this; }",
					},
				],
			});
			expect(parsed.subtests).toMatchObject([{ status: "PASS" }]);
			expect(parsed.harness).toMatchObject({ status: "OK", total: 1 });
		},
	);

	it("expands declared variants with deterministic location and self globals", () => {
		const source = [
			"// META: variant=?query=yes#fragment",
			"// META: variant=#only-hash",
			"test(function() {",
			"  assert_equals(self, globalThis);",
			"  assert_equals(location.pathname, '/url/a.any.js');",
			"  assert_equals(location.search, __expectedSearch);",
			"  assert_equals(location.hash, __expectedHash);",
			"}, 'location');",
		].join("\n");
		const entry = testEntry(source);
		for (const [variant, search, fragment] of [
			["?query=yes#fragment", "?query=yes", "#fragment"],
			["#only-hash", "", "#only-hash"],
		] as const) {
			const include = {
				path: "synthetic.js",
				source: `var __expectedSearch = ${JSON.stringify(search)}; var __expectedHash = ${JSON.stringify(fragment)};`,
			};
			expect(
				runProgram(source, { entry, includes: [include], variant }).subtests[0]?.status,
			).toBe("PASS");
		}
		expect(parseWptMetadata("test(function() {}, 'default');").variants).toEqual([""]);
		expect(parseWptMetadata("test(function() {}, 'default');").globals).toEqual([
			"window",
			"dedicatedworker",
		]);
	});

	it("uses numeric IDs, pinned unnamed suffixes, and explicit-name occurrences", () => {
		const source = [
			"// META: title=Fallback title",
			"test(function() {});",
			"test(function() {});",
			"test(function() {}, 'duplicate');",
			"test(function() {}, 'duplicate');",
		].join("\n");
		const parsed = runProgram(source);
		expect(
			parsed.subtests.map(({ id, subtest, occurrence }) => [id, subtest, occurrence]),
		).toEqual([
			[1, "Fallback title", 1],
			[2, "Fallback title 1", 1],
			[3, "duplicate", 1],
			[4, "duplicate", 2],
		]);
		expect(parsed.harness).toMatchObject({
			status: "ERROR",
			total: 4,
			message: '1 duplicate test name: "duplicate"',
		});
	});

	it("preserves an existing harness error when test names are duplicated", () => {
		const source = [
			"setup(function() { throw new Error('setup failed'); });",
			"test(function() {}, 'duplicate');",
			"test(function() {}, 'duplicate');",
		].join("\n");
		expect(runProgram(source).harness).toMatchObject({
			status: "ERROR",
			message: "setup failed",
		});
	});

	it("supports single-test setup, async callback this, and interval cleanup", () => {
		const single = runProgram(
			[
				"setup({ single_test: true });",
				"setTimeout(assert_unreached, 1000);",
				"var handle = setInterval(function() {",
				"  clearInterval(handle);",
				"  done();",
				"}, 0);",
			].join("\n"),
		);
		expect(single.subtests).toMatchObject([{ status: "PASS" }]);
		expect(single.harness).toMatchObject({ status: "OK", total: 1 });

		const asynchronous = runProgram(
			"async_test(function() { this.step_timeout(function() { this.done(); }, 0); }, 'this');",
		);
		expect(asynchronous.subtests).toMatchObject([{ status: "PASS" }]);
		expect(asynchronous.harness).toMatchObject({ status: "OK", total: 1 });
	});

	it("supports approximate numeric assertions", () => {
		const parsed = runProgram(
			`test(function() { assert_approx_equals(10.25, 10, 0.25); assert_greater_than(3, 2); }, "numeric");
			test(function() { assert_approx_equals(10.5, 10, 0.25); }, "outside epsilon");
			test(function() { assert_greater_than(3, 3); }, "equal operands");`,
		);
		expect(parsed.subtests).toMatchObject([
			{ subtest: "numeric", status: "PASS" },
			{ subtest: "outside epsilon", status: "FAIL" },
			{ subtest: "equal operands", status: "FAIL" },
		]);
	});

	it.each([
		[
			"an extra enumerable property in a nested object",
			"assert_object_equals({ value: { chunk: 1 } }, { value: {} });",
			"unexpected property chunk",
		],
		[
			"unordered numeric comparison",
			"assert_approx_equals(NaN, 10, 0.25);",
			"to be within",
		],
		[
			"normal return instead of throwing null",
			"assert_throws_exactly(null, function() {});",
			"expected exact thrown value",
		],
	])("reports %s as a failed subtest", (_label, assertion, message) => {
		const parsed = runProgram(`test(function() { ${assertion} }, 'assertion');`);
		expect(parsed.subtests).toHaveLength(1);
		expect(parsed.subtests[0]?.status).toBe("FAIL");
		expect(parsed.subtests[0]?.message).toContain(message);
	});

	it("matches an empty BYOB view against undefined like upstream testharness", () => {
		const parsed = runProgram(`
			test(function() {
				assert_object_equals({ value: new Uint8Array(0), done: true }, { value: undefined, done: true });
			}, "closed BYOB read");
		`);
		expect(parsed.subtests).toMatchObject([{ status: "PASS" }]);
	});

	it("compares nested properties without invoking their getters again", () => {
		const parsed = runProgram(`
test(function() {
  function fixture() {
    var reads = 0;
    return { get value() {
      if (++reads > 1) throw new Error("property read again");
      return { nested: true };
    } };
  }
  assert_object_equals(fixture(), fixture());
}, "object getters");
`);
		expect(parsed.subtests).toMatchObject([{ status: "PASS" }]);
	});

	it("supports global timeouts, object assertions, and test cleanup", () => {
		const source = String.raw`
var original = globalThis.ReadableStream;
globalThis.ReadableStream = function Original() {};
test(function(t) {
  var value = globalThis.ReadableStream;
  t.add_cleanup(function() { globalThis.ReadableStream = value; });
  globalThis.ReadableStream = function Replacement() {};
  assert_object_equals({ value: "chunk", done: false }, { value: "chunk", done: false });
}, "cleanup");
promise_test(function() {
  return new Promise(function(resolve) { step_timeout(resolve, 0); });
}, "global timeout");
test(function() {
  assert_equals(globalThis.ReadableStream.name, "Original");
  globalThis.ReadableStream = original;
}, "cleanup restored global");`;
		const parsed = runProgram(source);
		expect(parsed.subtests.map((item) => item.status)).toEqual(["PASS", "PASS", "PASS"]);
		expect(parsed.harness).toMatchObject({ status: "OK", total: 3 });
	});

	it("matches START and RESULT by numeric ID and attributes crashes to that ID", () => {
		const duplicateOutput = [
			'WPT_START {"path":"url/a.any.js","id":8,"subtest":"same","occurrence":1}',
			'WPT_RESULT {"path":"url/a.any.js","id":8,"subtest":"same","occurrence":1,"status":"PASS","message":null}',
			'WPT_START {"path":"url/a.any.js","id":9,"subtest":"same","occurrence":2}',
			'WPT_RESULT {"path":"url/a.any.js","id":9,"subtest":"same","occurrence":2,"status":"FAIL","message":"bad"}',
			'WPT_HARNESS {"path":"url/a.any.js","status":"ERROR","total":2,"message":"1 duplicate test name: \\"same\\""}',
		].join("\n");
		expect(parseWptOutput(duplicateOutput, defaultExecution).subtests).toHaveLength(2);
		expect(() =>
			parseWptOutput(
				duplicateOutput.replace('"id":9,"subtest":"same"', '"id":8,"subtest":"same"'),
				defaultExecution,
			),
		).toThrow("duplicate WPT subtest start");

		const crash = parseWptOutput(
			'WPT_START {"path":"url/a.any.js","id":42,"subtest":"pending","occurrence":1}',
			defaultExecution,
			"CRASH",
		);
		expect(crash.subtests[0]).toMatchObject({
			id: 42,
			subtest: "pending",
			status: "CRASH",
		});
		expect(crash.harness).toMatchObject({
			status: "ERROR",
		});
		const outside = parseWptOutput("diagnostic output", defaultExecution, "CRASH");
		expect(outside.subtests).toEqual([]);
		expect(outside.harness.message).toContain("outside an active");
	});

	it("returns setup exceptions as harness ERROR diagnostics", () => {
		const parsed = runProgram(
			"setup(function() { throw new Error('setup failed'); });\ntest(function() {}, 'still ran');",
		);
		expect(parsed.subtests[0]?.status).toBe("PASS");
		expect(parsed.harness).toEqual({
			path: "url/a.any.js",
			status: "ERROR",
			total: 1,
			message: "setup failed",
		});
	});

	it("retains synchronous step_func failures when the caller swallows the throw", () => {
		const parsed = runProgram(String.raw`
test(function(t) {
  var listener = t.step_func(function() { assert_true(false, "listener failed"); });
  try { listener(); } catch (error) {}
}, "swallowed listener failure");`);
		expect(parsed.subtests[0]).toMatchObject({
			subtest: "swallowed listener failure",
			status: "FAIL",
			message: "listener failed",
		});
		expect(parsed.harness.status).toBe("OK");
	});

	it("supports context step receivers and arguments", () => {
		const parsed = runProgram(String.raw`
promise_test(function(t) {
  var receiver = {};
  var result = t.step(function(a, b) {
    assert_equals(this, receiver);
    return a + b;
  }, receiver, 2, 3);
  assert_equals(result, 5);
  return Promise.resolve();
}, "step context");`);
		expect(parsed.subtests[0]).toMatchObject({
			subtest: "step context",
			status: "PASS",
		});
	});

	it("passes promise_test context and supports rejection assertions", () => {
		const source = String.raw`
var reason = {};
promise_test(function(t) {
  assert_true(typeof t.step_func === "function");
  return promise_rejects_exactly(t, reason, Promise.reject(reason), "exact reason");
}, "exact rejection");
promise_test(function(t) {
  return promise_rejects_exactly(t, reason, Promise.reject({}), "wrong reason");
}, "wrong rejection");
promise_test(function(t) {
  return promise_rejects_js(t, TypeError, Promise.reject(new TypeError("expected")), "JS error");
}, "JS rejection");
promise_test(function(t) {
  return promise_rejects_js(t, TypeError, Promise.reject(new RangeError("wrong")), "wrong JS error");
}, "wrong JS rejection");`;
		const parsed = runProgram(source);
		expect(parsed.subtests.map(({ subtest, status }) => [subtest, status])).toEqual([
			["exact rejection", "PASS"],
			["wrong rejection", "FAIL"],
			["JS rejection", "PASS"],
			["wrong JS rejection", "FAIL"],
		]);
	});

	it("starts async_test callbacks immediately without serializing them", () => {
		const source = String.raw`
var order = [];
async_test(function(t) {
  order.push("async");
  t.step_timeout(t.step_func_done(function() {}), 5);
}, "async context");
test(function() {
  assert_array_equals(order, ["async"]);
}, "sync observes async setup");`;
		const parsed = runProgram(source, { timeout: 50 });
		expect(parsed.subtests).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ subtest: "async context", status: "PASS" }),
				expect.objectContaining({ subtest: "sync observes async setup", status: "PASS" }),
			]),
		);
	});

	it("rejects invalid sync, async, and promise test return contracts", () => {
		for (const [name, source] of [
			["sync return", 'test(function() { return 1; }, "sync return");'],
			[
				"async return",
				'async_test(function(t) { t.done(); return 2; }, "async return");',
			],
		] as const) {
			const parsed = runProgram(source);
			expect(parsed.subtests).toMatchObject([{ subtest: name, status: "PASS" }]);
			expect(parsed.harness.status).toBe("ERROR");
			expect(parsed.harness.message).toContain(name);
		}
		const parsed = runProgram(`promise_test(function() {}, "missing promise");
promise_test(function() { return {}; }, "non-thenable");`);
		expect(parsed.subtests).toMatchObject([
			{ subtest: "missing promise", status: "FAIL" },
			{ subtest: "non-thenable", status: "FAIL" },
		]);
	});

	it("keeps existing sync, async, promise, and assertion APIs green", () => {
		const source = String.raw`
test(function(t) {
  assert_not_equals({}, {});
  assert_throws_js(TypeError, function() { throw new TypeError("bad"); });
  var reason = {};
  assert_throws_exactly(reason, function() { throw reason; });
  t.step_func(function() { assert_true(true); })();
}, "sync context");
async_test(function(t) {
  t.step_timeout(t.step_func_done(function() { assert_false(false); }), 5);
}, "async context");
promise_test(function(t) {
  return Promise.resolve().then(t.step_func(function() { assert_array_equals([1], [1]); }));
}, "promise context");`;
		const parsed = runProgram(source, { timeout: 50 });
		expect(parsed.subtests.map((item) => item.status)).toEqual(["PASS", "PASS", "PASS"]);
	});

	it("selects exact paths and repeatable mode/backend dimensions deterministically", () => {
		const source = "test(function() {}, 'ok');";
		const first = testEntry(source);
		const second = testEntry(source, {
			path: "url/b.any.js",
			modes: ["normal"],
		});
		const entries = [first, second];
		expect(selectWptManifestEntries(entries, [])).toEqual(entries);
		expect(selectWptManifestEntries(entries, [second.path, first.path])).toEqual(entries);
		expect(() => selectWptManifestEntries(entries, ["url/missing.any.js"])).toThrow(
			"not in the curated manifest",
		);
		expect(selectWptExecutionDimensions(first, [], [])).toEqual([
			{ mode: "normal", backend: "compiled" },
			{ mode: "gc-stress", backend: "compiled" },
		]);
		expect(
			selectWptExecutionDimensions(
				first,
				["gc-stress", "normal"],
				["interpreted", "compiled"],
			),
		).toEqual([
			{ mode: "normal", backend: "compiled" },
			{ mode: "normal", backend: "interpreted" },
			{ mode: "gc-stress", backend: "compiled" },
			{ mode: "gc-stress", backend: "interpreted" },
		]);
		expect(() => selectWptExecutionDimensions(second, ["gc-stress"], [])).toThrow(
			"does not support mode gc-stress",
		);
		expect(() => selectWptExecutionDimensions(first, [], ["jit"])).toThrow(
			"compiled or interpreted",
		);
	});

	it("builds isolated normal and GC-stress child environments", () => {
		const inherited = {
			PATH: "/bin",
			MAL_GC_STRESS: "inherited",
			MAL_GC_VERIFY: "inherited",
		};
		expect(createWptExecutionEnvironment(inherited, "normal")).toEqual({ PATH: "/bin" });
		expect(createWptExecutionEnvironment(inherited, "gc-stress")).toEqual({
			PATH: "/bin",
			MAL_GC_STRESS: "1",
			MAL_GC_VERIFY: "1",
		});
	});

	it("parses complete and bail policies with complete as the default", () => {
		expect(parseWptPolicy(undefined)).toBe("complete");
		expect(parseWptPolicy("complete")).toBe("complete");
		expect(parseWptPolicy("bail")).toBe("bail");
		expect(() => parseWptPolicy("fast")).toThrow("bail or complete");
	});

	it("bails only after unexpected, stale, harness, timeout, or crash outcomes", () => {
		const passing = classifyWptResults([result({ status: "PASS" })], []);
		const outcome = {
			harness: {
				path: defaultExecution.path,
				status: "OK" as const,
				total: 1,
				message: null,
			},
			verdicts: passing.results,
			missingExpectations: passing.missing,
		};
		expect(shouldAbortWptRun("bail", outcome)).toBe(false);
		expect(
			shouldAbortWptRun("bail", {
				...outcome,
				verdicts: classifyWptResults([result({ status: "FAIL" })], []).results,
			}),
		).toBe(true);
		expect(
			shouldAbortWptRun("bail", {
				...outcome,
				missingExpectations: [
					{
						...defaultExecution,
						subtest: "stale",
						occurrence: 1,
						status: "FAIL",
						milestone: "W2",
						reason: "known defect",
						revision: WPT_REVISION,
					},
				],
			}),
		).toBe(true);
		expect(
			shouldAbortWptRun("bail", {
				...outcome,
				harness: { ...outcome.harness, status: "ERROR" },
			}),
		).toBe(true);
		expect(
			shouldAbortWptRun("bail", {
				...outcome,
				verdicts: [{ ...passing.results[0]!, status: "TIMEOUT", verdict: "EXPECTED" }],
			}),
		).toBe(false);
		expect(
			shouldAbortWptRun("bail", {
				...outcome,
				verdicts: [{ ...passing.results[0]!, status: "TIMEOUT", verdict: "UNEXPECTED" }],
			}),
		).toBe(true);
		expect(shouldAbortWptRun("bail", { ...outcome, terminalStatus: "TIMEOUT" })).toBe(
			true,
		);
		expect(shouldAbortWptRun("bail", { ...outcome, terminalStatus: "CRASH" })).toBe(true);
		expect(
			shouldAbortWptRun("complete", {
				...outcome,
				harness: { ...outcome.harness, status: "ERROR" },
			}),
		).toBe(false);
	});

	it("isolates expectations by every final execution key", () => {
		const base = {
			path: "url/a.any.js",
			variant: "",
			backend: "compiled" as const,
			mode: "normal" as const,
			subtest: "known defect",
			occurrence: 1,
			status: "FAIL" as const,
			milestone: "W2",
			reason: "known defect",
			revision: WPT_REVISION,
		};
		const expectations = parseWptExpectations(
			JSON.stringify({
				schemaVersion: 2,
				revision: WPT_REVISION,
				expectations: [
					base,
					{ ...base, mode: "gc-stress" },
					{ ...base, backend: "interpreted" },
					{ ...base, variant: "?other" },
					{ ...base, occurrence: 2 },
					{ ...base, subtest: "other" },
				],
			}),
		);
		const classified = classifyWptResults([result()], expectations);
		expect(classified.results[0]?.verdict).toBe("EXPECTED");
		expect(classified.missing).toHaveLength(5);
		expect(
			classifyWptResults([result({ status: "PASS" })], [expectations[0]!]).results[0]
				?.verdict,
		).toBe("UNEXPECTED");
		expect(
			classifyWptResults([result({ occurrence: 2 })], [expectations[0]!]).results[0]
				?.verdict,
		).toBe("UNEXPECTED");
		expect(() =>
			parseWptExpectations(
				JSON.stringify({ schemaVersion: 1, revision: WPT_REVISION, expectations: [] }),
			),
		).toThrow("schema 2");
	});

	it("rejects structurally orphaned expectations", () => {
		const expectation = {
			...result(),
			status: "FAIL" as const,
			milestone: "W2",
			reason: "known defect",
			revision: WPT_REVISION,
		};
		expect(() => validateWptExpectations([expectation], [])).toThrow("not curated");
		expect(() =>
			validateWptExpectations(
				[{ ...expectation, variant: "?missing" }],
				[testEntry("// META: variant=?declared\n")],
			),
		).toThrow("variant is not declared");
		expect(() =>
			validateWptExpectations(
				[{ ...expectation, mode: "gc-stress" }],
				[testEntry("", { modes: ["normal"] })],
			),
		).toThrow("mode is not enabled");
	});
});
