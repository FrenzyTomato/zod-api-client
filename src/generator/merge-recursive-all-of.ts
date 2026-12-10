import { isDeepStrictEqual } from "node:util";
import type { OpenAPIV3 } from "openapi-types";
import type { RecursiveSchema, Schema } from "../openapi/types.js";

export const tryMergeObjectAllOf = (
  schema: Schema,
  resolveReference: (ref: string) => Schema | undefined,
  strictObjects: boolean,
): OpenAPIV3.NonArraySchemaObject | undefined => {
  const active = new Set<Schema>();
  const incompatible = new Error("allOf must combine compatible object schemas");
  const fail = (): never => {
    throw incompatible;
  };

  const flatten = (member: Schema): OpenAPIV3.NonArraySchemaObject | undefined => {
    if (active.has(member)) return fail();
    active.add(member);
    try {
      if ("$ref" in member) {
        const target = resolveReference(member.$ref);
        if (!target || (strictObjects && Object.keys(member).length > 1)) return fail();
        return flatten(target);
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
      if (
        ((!allOf && !hasOwnShape) || (strictObjects && !own.type)) &&
        (own.format ||
          own.minLength !== undefined ||
          own.maxLength !== undefined ||
          own.pattern !== undefined ||
          own.minimum !== undefined ||
          own.maximum !== undefined ||
          own.multipleOf !== undefined ||
          own.minItems !== undefined ||
          own.maxItems !== undefined ||
          own.uniqueItems !== undefined ||
          (strictObjects && (own.exclusiveMinimum !== undefined || own.exclusiveMaximum !== undefined)))
      )
        return fail();
      if (!allOf) return hasOwnShape ? { ...own, type: "object", nullable } : undefined;
      if (allOf.length === 0) return fail();

      const parts = allOf.map(flatten).filter((part) => part !== undefined);
      if (!hasOwnShape && parts.length === 0) return;
      const properties = new Map<string, Schema>();
      const required = new Set<string>();
      let additionalProperties: OpenAPIV3.NonArraySchemaObject["additionalProperties"];
      let minProperties: number | undefined;
      let maxProperties: number | undefined;
      const shapes = hasOwnShape ? [...parts, own] : parts;
      if (strictObjects && shapes.length > 1 && shapes.some((part) => typeof part.additionalProperties === "object")) {
        // A member's catchall may validate a property defined by a different member.
        return fail();
      }
      for (const part of shapes) {
        for (const [name, property] of Object.entries(part.properties ?? {})) {
          const previous = properties.get(name);
          if (!previous || (strictObjects && isDeepStrictEqual(previous, property))) {
            properties.set(name, property);
          } else {
            const intersection = { allOf: [previous, property] };
            properties.set(name, strictObjects ? flatten(intersection) ?? fail() : intersection);
          }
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
      if (strictObjects) {
        if (shapes.some((part) => part.additionalProperties === true)) additionalProperties = true;
      } else if (additionalProperties === false && shapes.some((part) => part.additionalProperties !== false)) {
        // Zod intersections reject unknown keys only if every member rejects them.
        additionalProperties = undefined;
      }
      return {
        type: "object",
        properties:
          !strictObjects || shapes.some((part) => part.properties !== undefined)
            ? Object.fromEntries(properties)
            : undefined,
        required: [...required],
        additionalProperties,
        minProperties,
        maxProperties,
        nullable: nullable || (!hasOwnShape && parts.every((part) => part.nullable)),
      };
    } finally {
      active.delete(member);
    }
  };

  try {
    return flatten(schema);
  } catch (error) {
    if (error !== incompatible) throw error;
    return undefined;
  }
};

export const mergeRecursiveAllOf = (
  schema: Schema,
  components: ReadonlyMap<string, RecursiveSchema>,
): OpenAPIV3.NonArraySchemaObject => {
  const merged = tryMergeObjectAllOf(schema, (ref) => components.get(ref)?.schema, false);
  if (!merged) throw new Error("allOf must combine compatible object schemas");
  return merged;
};
