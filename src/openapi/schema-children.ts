import type { OpenAPIV3 } from "openapi-types";
import type { NormalizedOperation, RecursiveSchema, Schema } from "./types.js";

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

export function* operationSchemas(operations: Iterable<NormalizedOperation>): Iterable<Schema> {
  for (const operation of operations) {
    for (const parameters of Object.values(operation.parameters)) {
      for (const parameter of parameters) yield parameter.schema;
    }
    if (operation.requestBody) yield operation.requestBody.schema;
    for (const response of operation.responses) if (response.schema) yield response.schema;
    for (const response of operation.errorResponses) yield* response.schemas;
  }
}

export const reachableRecursiveSchemas = (
  schemas: Iterable<Schema>,
  recursive: ReadonlyMap<string, RecursiveSchema> = new Map(),
): ReadonlyMap<string, RecursiveSchema> => {
  if (!recursive.size) return recursive;
  const seen = new Set<Schema>();
  const reachable = new Set<string>();
  const visit = (schema: Schema): void => {
    if (!schema || typeof schema !== "object" || seen.has(schema)) return;
    seen.add(schema);
    if ("$ref" in schema) {
      const component = recursive.get(schema.$ref);
      if (component) {
        reachable.add(schema.$ref);
        visit(component.schema);
      }
    }
    for (const child of schemaChildren(schema)) visit(child);
  };
  for (const schema of schemas) visit(schema);
  return new Map([...recursive].filter(([ref]) => reachable.has(ref)));
};
