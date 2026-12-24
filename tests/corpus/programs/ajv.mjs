import Ajv from "ajv";
const v = new Ajv.default().compile({ type: "object", required: ["a"] });
console.log(v({}), v.errors?.[0].message);
