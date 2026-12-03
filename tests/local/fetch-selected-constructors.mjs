const file = new File(["café"], "menu.txt", { type: "text/plain", lastModified: 37 });
const request = new Request("https://example.test/menu", { method: "POST", body: file });
console.log(
	file.name,
	file.lastModified,
	request.method,
	request.headers.get("content-type"),
);
console.log(await request.text());
