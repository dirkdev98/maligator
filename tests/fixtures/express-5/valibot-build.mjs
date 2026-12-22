/* oxlint-disable -- This integration fixture intentionally mirrors untyped user code. */

import express from "express";
import { literal, object, parse } from "valibot";

const Ping = object({
	status: literal("ok"),
});

const app = express();

app.get("/ping", (_request, response) => {
	response.json(parse(Ping, { status: "ok" }));
});

const server = app.listen(0, "127.0.0.1", () => {
	console.log(`PORT ${server.address().port}`);
});
