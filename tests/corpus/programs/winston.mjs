import w from "winston";
w.createLogger({
	format: w.format.json(),
	transports: [new w.transports.Console()],
}).info("hi", { a: 1 });
