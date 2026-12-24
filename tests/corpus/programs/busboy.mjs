import busboy from "busboy";
const b = busboy({ headers: { "content-type": "multipart/form-data; boundary=x" } });
b.on("field", (n, v) => console.log(n, v));
b.end('--x\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--x--\r\n');
