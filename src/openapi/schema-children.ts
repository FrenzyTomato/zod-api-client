import type { OpenAPIV3 } from "openapi-types";
import type { Schema } from "./types.js";

export const schemaChildren = (schema: Schema): Schema[] => {
  // OpenAPI 3.1 references can also carry their own schema constraints.
  const object = schema as OpenAPIV3.SchemaObject;
  const children = [
    ...Object.values(object.properties ?? {}),
    ...(object.allOf ?? []),
    ...(object.anyOf ?? []),
    ...(object.oneOf ?? []),
  ];
  if ("items" in object && object.items) children.push(object.items);
  if (typeof object.additionalProperties === "object") children.push(object.additionalProperties);
  if (object.not) children.push(object.not);
  return children;
};
