import { createElement as h, useState } from "react";
import { renderToString } from "react-dom/server";
const A = () => {
	const [n] = useState(1);
	return h("p", null, "n ", n);
};
console.log(renderToString(h(A)));
