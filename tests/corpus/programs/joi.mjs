import Joi from "joi";
console.log(Joi.object({ a: Joi.number().min(3) }).validate({ a: 1 }).error?.message);
