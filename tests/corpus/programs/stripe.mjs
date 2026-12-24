import Stripe from "stripe";
const s = new Stripe("sk_test_x");
console.log(typeof s.customers.create);
