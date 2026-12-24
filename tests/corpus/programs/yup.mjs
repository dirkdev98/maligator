import * as y from "yup";
try {
	await y.object({ a: y.string().required() }).validate({});
} catch (e) {
	console.log(e.message);
}
