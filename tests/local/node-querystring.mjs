import querystring, {
	decode,
	encode,
	escape,
	parse,
	stringify,
	unescape,
	unescapeBuffer,
} from "node:querystring";

let passed = 0;
let total = 0;

function check(condition, name) {
	total++;
	if (condition) passed++;
	else console.log(`FAIL: ${name}`);
}

check(querystring.parse === parse && parse === decode, "parse aliases");
check(querystring.stringify === stringify && stringify === encode, "stringify aliases");
check(
	parse.length === 4 && stringify.length === 4 && escape.length === 1,
	"function metadata",
);

const parsed = parse("foo=bar&abc=xyz&abc=123");
check(Object.getPrototypeOf(parsed) === null, "parse returns null-prototype object");
check(parsed.foo === "bar" && parsed.abc.join(",") === "xyz,123", "parse pairs");
check(parse("a=>1&&b=>2", "&&", "=>").b === "2", "multi-code-unit separators");
check(parse("&=&=")[""].length === 2, "empty assignments");
check(Object.keys(parse("&&")).length === 0, "empty segments ignored");
check(
	Object.keys(parse("a=1&b=2", "&", "=", { maxKeys: 1 })).length === 1,
	"maxKeys limit",
);
check(
	Object.keys(parse("a=1&b=2", "&", "=", { maxKeys: 0 })).length === 2,
	"maxKeys unlimited",
);
const customDecoded = parse("a+b=c+d", null, null, {
	decodeURIComponent(value) {
		return `[${value}]`;
	},
});
check(customDecoded["[a%20b]"] === "[c%20d]", "custom decoder and plus handling");
check(parse("bad=%GG&utf8=%C3%A9").bad === "%GG", "malformed escape fallback");
check(parse("bad=%GG&utf8=%C3%A9").utf8 === "é", "UTF-8 decode");
const latin1Parsed = parse("café=crème+brûlée&plain=a+b+c");
check(
	latin1Parsed["café"] === "crème brûlée" && latin1Parsed.plain === "a b c",
	"Latin-1 source plus decoding",
);
const utf16Parsed = parse("中=文+字&e=%E4%B8%AD");
check(utf16Parsed["中"] === "文 字" && utf16Parsed.e === "中", "UTF-16 source decoding");
check(
	parse(`long=${"%41".repeat(40)}+x`).long === `${"A".repeat(40)} x`,
	"long percent-encoded component",
);
check(Object.keys(parse("a=1&b=2", "a=1&b=2")).length === 0, "separator equal to source");
const widenedOrder = [];
const widenedParsed = parse("k=café&é=v&z=中", null, null, {
	decodeURIComponent(value) {
		widenedOrder.push(value);
		return decodeURIComponent(value);
	},
});
check(
	widenedOrder.join(",") === "k,café,é,v,z,中" && widenedParsed.z === "中",
	"custom decoder over mixed encodings",
);

check(escape("a b/é") === "a%20b%2F%C3%A9", "escape UTF-8");
check(unescape("a%20b+") === "a b+", "unescape leaves plus by default");
check(unescape("a+b", true) === "a b", "unescape optional space decoding");
const bytes = unescapeBuffer("a%20b+c", true);
check(Buffer.isBuffer(bytes) && bytes.toString() === "a b c", "unescapeBuffer bytes");

check(
	stringify({ foo: "bar", baz: ["qux", "quux"], nil: null }) ===
		"foo=bar&baz=qux&baz=quux&nil=",
	"stringify values and arrays",
);
check(
	stringify({ finite: 1.5, infinite: Infinity, bool: true, big: 2n }) ===
		"finite=1.5&infinite=&bool=true&big=2",
	"stringify primitive policy",
);
check(
	stringify({ a: "x y", b: [1, 2] }, ";;", "=>") === "a=>x%20y;;b=>1;;b=>2",
	"custom separators",
);
check(
	stringify({ a: "b c" }, "&", "=", {
		encodeURIComponent(value) {
			return `<${value}>`;
		},
	}) === "<a>=<b c>",
	"custom encoder",
);
let getterCalls = 0;
const getterObject = {
	get value() {
		getterCalls++;
		return "read";
	},
};
check(stringify(getterObject) === "value=read" && getterCalls === 1, "getter order");
const changing = {
	get a() {
		delete this.b;
		Object.defineProperty(this, "c", { enumerable: false });
		this.d = 4;
		return "x";
	},
	b: 2,
	c: 3,
};
check(
	stringify(changing) === "a=x&b=&c=3",
	"stringify reads each original enumerable key after a getter changes the object",
);
const reordered = new Proxy({ a: 1, b: 2 }, { ownKeys: () => ["b", "a"] });
check(stringify(reordered) === "b=2&a=1", "stringify follows proxy key order");
const callableQuery = Object.assign(() => {}, { field: 1 });
check(stringify(callableQuery) === "", "stringify skips fields on callable inputs");
check(stringify(null) === "" && stringify("text") === "", "non-object stringify");
const manyKeys = {};
for (let i = 0; i < 40; i++) {
	manyKeys[`k${i}`] = i;
	if (i === 20) manyKeys[Symbol("skipped")] = "symbol";
}
check(
	stringify(manyKeys) === Array.from({ length: 40 }, (_, i) => `k${i}=${i}`).join("&"),
	"stringify keeps key order beyond a small key count",
);

let uriError = false;
try {
	escape("\ud800");
} catch (error) {
	uriError = error instanceof URIError;
}
check(uriError, "lone surrogate rejection");

console.log(`RESULT ${passed}/${total}`);
