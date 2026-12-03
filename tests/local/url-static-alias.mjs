const url = new URL("https://example.test/a");
const constructor = url.constructor;
const parse = constructor.parse;
console.log(parse("/b", url)?.href);
