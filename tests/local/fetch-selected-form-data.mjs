const original = new Response(
	"--demo\r\n" +
		'Content-Disposition: form-data; name="upload"; filename="menu.txt"\r\n' +
		"Content-Type: text/plain\r\n\r\n" +
		"café\r\n--demo--\r\n",
	{ headers: { "content-type": "multipart/form-data; boundary=demo" } },
);
const form = await original.formData();
form.append("tag", "keep");
const replay = await new Response(form).formData();
const file = replay.get("upload");
console.log(file.name, file.type, await file.text(), replay.get("tag"));
