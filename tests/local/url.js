// WHATWG URL / URLSearchParams acceptance fixture.
// Exercises the ada-url-backed URL class + the pure-C URLSearchParams. Runs on the
// host entry; prints one line per check and a final "RESULT <passed>/<total>" the
// runner asserts. Written before the implementation (TDD) to pin exact behavior.

const results = [];
function check(name, ok) {
	results.push([name, !!ok]);
}
function eq(name, got, want) {
	check(name + " (got " + JSON.stringify(got) + ")", got === want);
}

// --- URL parsing + getters ---
const u = new URL("https://user:pass@example.com:8080/p/q?x=1&y=2#frag");
eq("href", u.href, "https://user:pass@example.com:8080/p/q?x=1&y=2#frag");
eq("protocol", u.protocol, "https:");
eq("username", u.username, "user");
eq("password", u.password, "pass");
eq("host", u.host, "example.com:8080");
eq("hostname", u.hostname, "example.com");
eq("port", u.port, "8080");
eq("pathname", u.pathname, "/p/q");
eq("search", u.search, "?x=1&y=2");
eq("hash", u.hash, "#frag");
eq("origin", u.origin, "https://example.com:8080");
eq("toString", u.toString(), u.href);
eq("toJSON", u.toJSON(), u.href);
eq("String()", String(u), u.href);

// Default port is dropped.
eq("default-port-dropped", new URL("https://example.com:443/a").port, "");
eq(
	"default-port-href",
	new URL("https://example.com:443/a").href,
	"https://example.com/a",
);
eq(
	"Latin-1 code units are encoded individually",
	new URL("https://example.com/\xC3\xA9").pathname,
	"/%C3%83%C2%A9",
);

// --- relative resolution via base ---
eq(
	"base-absolute-path",
	new URL("/a/b", "https://example.com/x/y").href,
	"https://example.com/a/b",
);
eq(
	"base-relative-path",
	new URL("q", "https://example.com/dir/").href,
	"https://example.com/dir/q",
);
eq(
	"base-dotdot",
	new URL("../z", "https://example.com/a/b/c").href,
	"https://example.com/a/z",
);

// --- invalid URL throws TypeError ---
let threw = false;
try {
	new URL("not a valid url");
} catch (e) {
	threw = e instanceof TypeError;
}
check("invalid throws TypeError", threw);

// --- URL.canParse ---
check("canParse valid", URL.canParse("https://example.com") === true);
check("canParse invalid", URL.canParse("http://") === false);
check("canParse with base", URL.canParse("/p", "https://example.com") === true);

// --- URL.parse ---
eq("parse length", URL.parse.length, 1);
const parsed = URL.parse.call({}, "/p?q=1", "https://example.com/base");
check("parse generic branded result", parsed instanceof URL);
eq("parse href", parsed.href, "https://example.com/p?q=1");
check("parse fresh result", parsed !== URL.parse(parsed.href));
check("parse associated searchParams", parsed.searchParams === parsed.searchParams);
parsed.searchParams.set("q", "updated");
eq("parse searchParams writes through", parsed.search, "?q=updated");
let parseMissingThrew = false;
try {
	URL.parse();
} catch (error) {
	parseMissingThrew = error instanceof TypeError;
}
check("parse missing URL throws TypeError", parseMissingThrew);
check("parse invalid URL returns null", URL.parse("http://") === null);
check(
	"parse invalid base returns null",
	URL.parse("https://example.com", "not a base") === null,
);
eq(
	"parse explicit undefined base omitted",
	URL.parse("https://example.com/a", undefined).href,
	"https://example.com/a",
);
eq(
	"parse USVString input",
	URL.parse("https://example.com/\ud800").pathname,
	"/%EF%BF%BD",
);

let parseConversionOrder = "";
const parseInput = {
	toString() {
		parseConversionOrder += "u";
		return "/ordered";
	},
};
const parseBase = {
	toString() {
		parseConversionOrder += "b";
		return "https://example.com/";
	},
};
eq("parse conversion result", URL.parse(parseInput, parseBase).pathname, "/ordered");
eq("parse conversion order", parseConversionOrder, "ub");

const parseInputError = {};
let parseBaseConverted = false;
let parseInputThrow;
try {
	URL.parse(
		{
			toString() {
				throw parseInputError;
			},
		},
		{
			toString() {
				parseBaseConverted = true;
				return "https://example.com/";
			},
		},
	);
} catch (error) {
	parseInputThrow = error;
}
check(
	"parse input conversion throw and short-circuit",
	parseInputThrow === parseInputError && !parseBaseConverted,
);

const parseBaseError = {};
let parseBaseThrow;
try {
	URL.parse("/path", {
		toString() {
			throw parseBaseError;
		},
	});
} catch (error) {
	parseBaseThrow = error;
}
check("parse base conversion throw", parseBaseThrow === parseBaseError);

// --- setters reflect in href ---
const s = new URL("https://example.com/a");
s.protocol = "http:";
s.hostname = "other.example";
s.port = "90";
s.pathname = "/z";
s.search = "?k=v";
s.hash = "#h";
eq("setter-protocol", s.protocol, "http:");
eq("setter-hostname", s.hostname, "other.example");
eq("setter-port", s.port, "90");
eq("setter-pathname", s.pathname, "/z");
eq("setter-search", s.search, "?k=v");
eq("setter-hash", s.hash, "#h");
eq("setter-href", s.href, "http://other.example:90/z?k=v#h");
const longPrefix = "x".repeat(300);
s.search = "?q=" + longPrefix + "%C3%A9+ok";
eq(
	"first searchParams read after setting search",
	s.searchParams.get("q"),
	longPrefix + "é ok",
);

// --- URLSearchParams: parse + read ---
const p = new URLSearchParams("a=1&b=2&a=3");
eq("usp-get-first", p.get("a"), "1");
check("usp-getAll", JSON.stringify(p.getAll("a")) === JSON.stringify(["1", "3"]));
check("usp-has", p.has("b") === true && p.has("z") === false);
eq("usp-toString", p.toString(), "a=1&b=2&a=3");

// leading '?' is stripped
eq("usp-leading-q", new URLSearchParams("?x=1").get("x"), "1");

// percent + plus decoding
const dec = new URLSearchParams("x=a%20b&y=%26&z=a+b");
eq("usp-decode-pct", dec.get("x"), "a b");
eq("usp-decode-amp", dec.get("y"), "&");
eq("usp-decode-plus", dec.get("z"), "a b");

// --- URLSearchParams: mutation ---
const m = new URLSearchParams("a=1&b=2&a=3");
m.append("c", "4");
eq("usp-append", m.toString(), "a=1&b=2&a=3&c=4");
m.set("a", "9"); // replaces first, removes the rest
eq("usp-set", m.toString(), "a=9&b=2&c=4");
m.delete("b");
eq("usp-delete", m.toString(), "a=9&c=4");

// --- URLSearchParams: encoding on serialize (form-urlencoded) ---
const enc = new URLSearchParams();
enc.set("m", "a b&c=d");
eq("usp-encode", enc.toString(), "m=a+b%26c%3Dd");

// --- URLSearchParams from object ---
eq("usp-from-object", new URLSearchParams({ p: "1", q: "2" }).toString(), "p=1&q=2");

// --- URLSearchParams sort (stable by key) ---
const so = new URLSearchParams("c=1&a=2&b=3&a=0");
so.sort();
eq("usp-sort", so.toString(), "a=2&a=0&b=3&c=1");
const sortedLater = new URLSearchParams("b=1&a=2");
eq("usp-before-sort", sortedLater.toString(), "b=1&a=2");
sortedLater.sort();
eq("usp-sort after serializing", sortedLater.toString(), "a=2&b=1");

// --- URLSearchParams iteration ---
let iterated = "";
for (const [k, v] of new URLSearchParams("a=1&b=2")) {
	iterated += k + "=" + v + ";";
}
eq("usp-iterate", iterated, "a=1;b=2;");

let keys = "";
for (const k of new URLSearchParams("a=1&b=2").keys()) keys += k;
eq("usp-keys", keys, "ab");

let forEachOut = "";
new URLSearchParams("a=1&b=2").forEach((v, k) => {
	forEachOut += k + ":" + v + ";";
});
eq("usp-forEach", forEachOut, "a:1;b:2;");

const associated = new URL("https://x.com/path?old=1");
associated.href = "https://x.com/path?a=1&b=2#frag";
const associatedParams = associated.searchParams;
check("url-searchParams-stable", associatedParams === associated.searchParams);
check(
	"url-searchParams prototype",
	Object.getPrototypeOf(associatedParams) === URLSearchParams.prototype,
);
eq("url-searchParams-get", associatedParams.get("a"), "1");
associatedParams.append("c", "café noir");
eq("url-searchParams-to-url", associated.search, "?a=1&b=2&c=caf%C3%A9+noir");
associated.search = "?x=3&x=4";
check("url-search-to-params identity", associated.searchParams === associatedParams);
eq("url-search-to-params", associatedParams.toString(), "x=3&x=4");
associated.href = "https://other.example/next?href=updated#tail";
check("url-href-to-params identity", associated.searchParams === associatedParams);
eq("url-href-to-params", associatedParams.toString(), "href=updated");
associatedParams.set("href", "written back");
eq(
	"url-params-set href",
	associated.href,
	"https://other.example/next?href=written+back#tail",
);
associatedParams.delete("href");
eq("url-params-empty removes query", associated.href, "https://other.example/next#tail");

associatedParams.set("safe", "1");
const hrefBeforeInvalid = associated.href;
const paramsBeforeInvalid = associatedParams.toString();
let invalidHrefThrew = false;
try {
	associated.href = "not a valid URL";
} catch (e) {
	invalidHrefThrew = e instanceof TypeError;
}
check("url-invalid-href throws TypeError", invalidHrefThrew);
eq("url-invalid-href unchanged", associated.href, hrefBeforeInvalid);
check("url-invalid-href params identity", associated.searchParams === associatedParams);
eq("url-invalid-href params unchanged", associatedParams.toString(), paramsBeforeInvalid);

associated.search = "?direct=1";
eq("url-search direct sync", associatedParams.toString(), "direct=1");
associated.search = "";
eq("url-empty-search clears params", associatedParams.toString(), "");
eq("url-empty-search removes query", associated.href, "https://other.example/next#tail");

const live = new URLSearchParams("a=1&b=2");
const liveEntries = live.entries();
live.append("c", "3");
eq("usp-live-first", liveEntries.next().value.join("="), "a=1");
live.delete("b");
eq("usp-live-observes mutation", liveEntries.next().value.join("="), "c=3");
check("usp-live-done", liveEntries.next().done);

// Keep only the params object reachable while stress GC runs through allocations;
// its traced back-reference must retain the URL handle used for write-back.
function retainedSearchParams() {
	const url = new URL("https://retained.example/?start=1");
	return url.searchParams;
}
const retained = retainedSearchParams();
for (let i = 0; i < 80; i++) retained.append("k" + i, "v" + i);
eq("url-searchParams retained URL", retained.get("k79"), "v79");
eq("url-searchParams retained write-back", retained.toString().slice(-7), "k79=v79");

// --- summary ---
let passed = 0;
for (const [name, ok] of results) {
	if (ok) passed++;
	else console.log("FAIL: " + name);
}
console.log("RESULT " + passed + "/" + results.length);
