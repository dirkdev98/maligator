import url, { format, URL, Url, URLSearchParams, urlToHttpOptions } from "node:url";
const results = [];
const params = new URLSearchParams("a=1&a=2&x=%C3%A9");
results.push([
	"constructors",
	URL === globalThis.URL,
	URLSearchParams === globalThis.URLSearchParams,
	url.URLSearchParams === URLSearchParams,
	new URL("https://example.com?a=1").searchParams instanceof URLSearchParams,
	params.getAll("a"),
	params.get("x"),
]);
function record(label, value) {
	try {
		const options = urlToHttpOptions(value);
		results.push([
			label,
			Object.getPrototypeOf(options) === null,
			Reflect.ownKeys(options).map((k) => [String(k), options[k]]),
		]);
	} catch (error) {
		results.push([label, error.name, error.code]);
	}
}
for (const value of [
	new URL("http://example.com/"),
	new URL("https://user%3Aname:p%40ss@[::1]:8443/a?b=1#x"),
	new URL("file:///a"),
	new URL("https://xn--bcher-kva.example/%E2%82%AC"),
	{},
	[],
	{
		hostname: "[::1]",
		pathname: "/p",
		search: "?x",
		port: "",
		username: "",
		password: "",
		protocol: "http:",
		hash: "#h",
		href: "custom",
		extra: 3,
		[Symbol("key")]: 7,
	},
	{ hostname: "name", port: 123n, pathname: 0, search: false },
	{ hostname: "name", port: undefined, username: undefined, password: "yes" },
	{ hostname: "name", port: "", username: "%ff", password: "" },
	undefined,
	null,
	"x",
	3,
	true,
	1n,
	Symbol("x"),
	function f() {},
])
	record("case", value);
const observations = [];
const original = {
	hostname: "[::1]",
	pathname: "/p",
	port: "80",
	username: "u",
	password: "p",
	search: "?q",
	protocol: "http:",
	hash: "#h",
	href: "x",
	extra: 1,
};
const proxy = new Proxy(original, {
	get(t, k, r) {
		observations.push("get:" + String(k));
		return Reflect.get(t, k, r);
	},
	ownKeys(t) {
		observations.push("keys");
		return Reflect.ownKeys(t);
	},
	getOwnPropertyDescriptor(t, k) {
		observations.push("desc:" + String(k));
		return Reflect.getOwnPropertyDescriptor(t, k);
	},
});
record("proxy", proxy);
results.push(["observations", observations]);
const sentinel = {};
try {
	urlToHttpOptions({
		get hostname() {
			throw sentinel;
		},
	});
} catch (e) {
	results.push(["throw", e === sentinel]);
}
const ntObservations = [];
const target = new Proxy(function Target() {}, {
	get(t, k) {
		ntObservations.push(String(k));
		return Reflect.get(t, k);
	},
});
const instance = Reflect.construct(
	urlToHttpOptions,
	[new URL("http://example.com")],
	target,
);
results.push(["construct", Object.getPrototypeOf(instance) === null, ntObservations]);

const formatted = {};
const query = { "key &": ["one two", "é#?=+"], omitted: [], enabled: true };
formatted.query = format({
	protocol: "https",
	hostname: "example.com",
	pathname: "a?#",
	query,
});
formatted.emptyQuery = format({ pathname: "/a", query: {} });
formatted.emptySearch = format({ pathname: "/a", search: "", query });
formatted.explicitSearch = format({ pathname: "/a", search: "chosen=1#2", query });
formatted.prefixedSearch = format({ pathname: "/a", search: "?chosen=1", query });
formatted.stringQuery = format({ pathname: "/a", query: "ignored=1" });
const legacy = new Url();
legacy.pathname = "/a";
legacy.query = query;
formatted.prototype = legacy.format();

try {
	format({
		search: "?chosen=1",
		query: {
			get value() {
				throw new Error("query getter");
			},
		},
	});
} catch (error) {
	formatted.queryError = error.message;
}

formatted.host = format({
	protocol: "https",
	host: "chosen.example:81",
	get hostname() {
		throw new Error("hostname getter");
	},
	get port() {
		throw new Error("port getter");
	},
	pathname: "a",
	query,
});
formatted.ipv6 = format({
	protocol: "http:",
	hostname: "::1",
	port: 81,
	pathname: "a",
	query,
});
formatted.bracketed = format({
	protocol: "http:",
	hostname: "[::1]",
	port: 0,
	pathname: "a",
});
formatted.noHost = format({ protocol: "https", port: 81, pathname: "a" });
formatted.file = format({ protocol: "file", pathname: "/a" });
formatted.slashes = format({
	protocol: "custom",
	slashes: true,
	host: "example.com",
	pathname: "a",
});
formatted.custom = format({
	protocol: "custom",
	hostname: "example.com",
	port: 81,
	pathname: "/a",
});

const whatwg = new URL("https://user%3Aname:p%40ss@bücher.example:8443/a?b=1#c");
formatted.defaults = format(whatwg);
for (const name of ["auth", "fragment", "search", "unicode"]) {
	formatted[name] = [format(whatwg, { [name]: false }), format(whatwg, { [name]: true })];
}
formatted.combined = format(whatwg, { auth: 0, fragment: "", search: false, unicode: 1 });
formatted.nullish = format(whatwg, { auth: null, search: undefined });
formatted.afterOptions = whatwg.href;
try {
	format(whatwg, []);
} catch (error) {
	formatted.invalidOptions = [error.name, error.code];
}
const bareSuffixes = new URL("https://example.com/?#");
formatted.bareSearch = format(bareSuffixes, { fragment: false });
formatted.bareFragment = format(bareSuffixes, { search: false });
formatted.opaque = format(new URL("custom:user@example.com?a#b"), {
	auth: false,
	search: false,
});
formatted.nonSpecial = format(new URL("git+ssh://user@xn--bcher-kva.example:81/a"), {
	auth: false,
	unicode: true,
});
console.log(JSON.stringify({ httpOptions: results, formatted }));
