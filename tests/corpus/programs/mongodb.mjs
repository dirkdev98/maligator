import { MongoClient, ObjectId, BSON } from "mongodb";
console.log(
	new ObjectId("0123456789abcdef01234567").toHexString(),
	BSON.deserialize(BSON.serialize({ a: 1 })),
);
