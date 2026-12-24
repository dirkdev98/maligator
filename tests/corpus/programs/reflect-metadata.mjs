import "reflect-metadata";
const o = {};
Reflect.defineMetadata("k", 1, o);
console.log(Reflect.getMetadata("k", o));
