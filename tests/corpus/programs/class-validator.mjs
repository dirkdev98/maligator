import { validate, IsEmail, registerDecorator } from "class-validator";
class A {
	e = "x";
}
IsEmail()(A.prototype, "e");
console.log((await validate(new A())).map((e) => e.constraints));
