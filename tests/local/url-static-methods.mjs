const url = URL.createObjectURL(new Blob(["local body"]));
console.log(URL.canParse(url), URL.parse(url)?.protocol, await (await fetch(url)).text());
URL.revokeObjectURL(url);
try {
	await fetch(url);
} catch (error) {
	console.log(error.name);
}
