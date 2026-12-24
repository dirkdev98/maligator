import OpenAI from "openai";
const c = new OpenAI({ apiKey: "x", baseURL: "http://127.0.0.1:1", maxRetries: 0 });
try {
	await c.models.list();
} catch (e) {
	console.log(e.constructor.name);
}
