import type { OpenAPIV3 } from "openapi-types";
import type { RecursiveSchema, Schema } from "../openapi/types.js";

export const mergeRecursiveAllOf = (
  schema: Schema,
  components: ReadonlyMap<string, RecursiveSchema>,
): OpenAPIV3.NonArraySchemaObject => {
  const active = new Set<Schema>();
  const fail = (): never => {
    throw new Error("allOf must combine compatible object schemas");
  };

  const flatten = (member: Schema): OpenAPIV3.NonArraySchemaObject | undefined => {
    if (active.has(member)) return fail();
    active.add(member);
    try {
      if ("$ref" in member) {
        const target = components.get(member.$ref);
        if (!target) return fail();
        return flatten(target.schema);
      }

      const { allOf, nullable, ...own } = member;
      if (own.not || own.oneOf || own.anyOf || own.enum || (own.type && own.type !== "object") || "items" in own)
        return fail();
      const hasOwnShape =
        own.type ||
        own.properties ||
        own.required ||
        own.additionalProperties !== undefined ||
        own.minProperties !== undefined ||
        own.maxProperties !== undefined;
      if (!allOf) {
        if (hasOwnShape) return { ...own, type: "object", nullable };
        if (
          own.format ||
          own.minLength !== undefined ||
          own.maxLength !== undefined ||
          own.pattern !== undefined ||
          own.minimum !== undefined ||
          own.maximum !== undefined ||
          own.multipleOf !== undefined ||
          own.minItems !== undefined ||
          own.maxItems !== undefined ||
          own.uniqueItems !== undefined
        )
          return fail();
        return;
      }
      if (allOf.length === 0) return fail();

      const parts = allOf.map(flatten).filter((part) => part !== undefined);
      if (!hasOwnShape && parts.length === 0) return;
      const properties = new Map<string, Schema>();
      const required = new Set<string>();
      let additionalProperties: OpenAPIV3.NonArraySchemaObject["additionalProperties"];
      let minProperties: number | undefined;
      let maxProperties: number | undefined;
      const shapes = hasOwnShape ? [...parts, own] : parts;
      for (const part of shapes) {
        for (const [name, property] of Object.entries(part.properties ?? {})) {
          const previous = properties.get(name);
          properties.set(name, previous ? { allOf: [previous, property] } : property);
        }
        for (const name of part.required ?? []) required.add(name);
        const additional = part.additionalProperties;
        if (additional === false || (additional && typeof additional === "object")) {
          if (additionalProperties !== undefined && additionalProperties !== additional) return fail();
          additionalProperties = additional;
        }
        if (part.minProperties !== undefined) minProperties = Math.max(minProperties ?? 0, part.minProperties);
        if (part.maxProperties !== undefined) maxProperties = Math.min(maxProperties ?? Infinity, part.maxProperties);
      }
      return {
        type: "object",
        properties: Object.fromEntries(properties),
        required: [...required],
        // Zod intersections reject unknown keys only if every member rejects them.
        additionalProperties:
          additionalProperties === false && shapes.some((part) => part.additionalProperties !== false)
            ? undefined
            : additionalProperties,
        minProperties,
        maxProperties,
        nullable: nullable || (!hasOwnShape && parts.every((part) => part.nullable)),
      };
    } finally {
      active.delete(member);
    }
  };

  return flatten(schema) ?? fail();
};
