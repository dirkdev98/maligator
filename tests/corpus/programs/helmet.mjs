import helmet from "helmet";
const h = {};
helmet()({}, { setHeader: (k, v) => (h[k] = v), removeHeader() {} }, () =>
	console.log(Object.keys(h).length),
);
