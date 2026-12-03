import { URLPattern as NodeURLPattern } from "node:url";
const pattern = new URLPattern(
	"https://:host.example.test/books/:id([a-z]+){/:edition}?",
	{ ignoreCase: true },
);
console.log(NodeURLPattern === URLPattern, pattern.hasRegExpGroups, pattern.pathname);
for (const path of ["/BOOKS/ABC", "/books/abc/paper", "/music/abc"]) {
	const match = pattern.exec(path, "https://shop.example.test");
	console.log(pattern.test(path, "https://shop.example.test"), JSON.stringify(match));
}
const input = {
	get pathname() {
		console.log("read pathname");
		return "/books/42";
	},
	extra: 1,
};
console.log(JSON.stringify(new URLPattern({ pathname: "/books/:id" }).exec(input)));
