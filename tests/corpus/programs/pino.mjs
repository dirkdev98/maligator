import pino from "pino";
const l = pino({ base: null, timestamp: false }, pino.destination({ sync: true }));
l.info({ a: 1 }, "hi");
