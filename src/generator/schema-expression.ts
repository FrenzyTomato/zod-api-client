import type { OpenAPIV3 } from "openapi-types";
import type { ObjectMode } from "../config/types.js";
import type { Schema } from "../openapi/types.js";
import { tryMergeObjectAllOf } from "./merge-recursive-all-of.js";

interface RenderedSchema {
  expression: string;
  unconstrained: boolean;
  references?: Set<string>;
  annotation?: (typeOf: (schema: RenderedSchema) => string) => string;
}

const withReferences = (
  expression: string,
  members: RenderedSchema[],
  annotation: NonNullable<RenderedSchema["annotation"]>,
): RenderedSchema => {
  const references = new Set(members.flatMap((member) => [...(member.references ?? [])]));
  return { expression, unconstrained: false, ...(references.size && { references, annotation }) };
};

const wrap = (schema: RenderedSchema, expression: string, constructor: string): RenderedSchema => ({
  expression,
  unconstrained: false,
  references: schema.references,
  annotation: schema.annotation ? (typeOf) => `z.${constructor}<${typeOf(schema)}>` : undefined,
});

const unknownSchema = (): RenderedSchema => ({
  expression: "z.unknown()",
  unconstrained: true,
});

const withNullable = (rendered: RenderedSchema, schema: OpenAPIV3.SchemaObject): RenderedSchema =>
  schema.nullable && !rendered.unconstrained
    ? wrap(rendered, `${rendered.expression}.nullable()`, "ZodNullable")
    : rendered;

const unique = (schemas: RenderedSchema[]): RenderedSchema[] => {
  const expressions = new Set<string>();
  return schemas.filter((schema) => {
    if (expressions.has(schema.expression)) return false;
    expressions.add(schema.expression);
    return true;
  });
};

const renderUnion = (schemas: RenderedSchema[]): RenderedSchema => {
  if (schemas.some((schema) => schema.unconstrained)) return unknownSchema();
  const members = unique(schemas);
  if (members.length === 1) return members[0];
  return withReferences(
    `z.union([${members.map((schema) => schema.expression).join(", ")}])`,
    members,
    (typeOf) => `z.ZodUnion<readonly [${members.map(typeOf).join(", ")}]>`,
  );
};

const renderIntersection = (schemas: RenderedSchema[], preserveNestedIssues = false): RenderedSchema => {
  const members = unique(schemas.filter((schema) => !schema.unconstrained));
  if (members.length === 0) return unknownSchema();
  if (members.length === 1) return members[0];
  const operands = preserveNestedIssues
    ? members.map((member) => ({ ...member, expression: `${member.expression}.check(preserveNestedObjectIssues)` }))
    : members;
  return operands.slice(1).reduce(
    (left, right) =>
      withReferences(
        `z.intersection(${left.expression}, ${right.expression})`,
        [left, right],
        (typeOf) => `z.ZodIntersection<${typeOf(left)}, ${typeOf(right)}>`,
      ),
    operands[0],
  );
};

const renderConstant = (value: unknown, location: string): string => {
  if (value === null) return "z.null()";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return `z.literal(${JSON.stringify(value)})`;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "z.array(z.never()).length(0)";
    return `z.tuple([${value.map((item, index) => renderConstant(item, `${location}[${index}]`)).join(", ")}])`;
  }
  if (typeof value === "object") {
    const properties = Object.entries(value).map(
      ([name, property]) => `${JSON.stringify(name)}: ${renderConstant(property, `${location}.${name}`)}`,
    );
    return `z.object({${properties.join(", ")}}).strict()`;
  }
  throw new Error(`${location}: enum contains unsupported value ${String(value)}`);
};

export interface RenderOptions {
  objects?: ObjectMode;
  onAllOfFallback?: (location: string) => void;
  resolveReference?: (ref: string) => Schema | undefined;
  binaryAsFile?: boolean;
  reference?: (ref: string, binaryAsFile?: boolean) => string | undefined;
  // Only component declarations can have type inference cycles.
  declareSchema?: (expression: string, type?: string) => string;
  declarationType?: (annotation: string) => void;
  eagerReference?: (name: string) => void;
  useRecursiveCatchall?: () => void;
}

const renderEnum = (values: unknown[], location: string): RenderedSchema => {
  if (values.length === 0) throw new Error(`${location}: enum must contain at least one value`);
  const literals = [...new Set(values.map((value, index) => renderConstant(value, `${location}[${index}]`)))];
  return {
    expression: literals.length === 1 ? literals[0] : `z.union([${literals.join(", ")}])`,
    unconstrained: false,
  };
};

const renderString = (schema: OpenAPIV3.SchemaObject): string => {
  let expression = "z.string()";
  if (schema.minLength !== undefined) expression += `.min(${schema.minLength})`;
  if (schema.maxLength !== undefined) expression += `.max(${schema.maxLength})`;
  if (schema.pattern !== undefined) expression += `.regex(new RegExp(${JSON.stringify(schema.pattern)}))`;
  switch (schema.format) {
    case "email":
      expression += ".email()";
      break;
    case "uri":
    case "url":
      expression += ".url()";
      break;
    case "uuid":
      expression += ".uuid()";
      break;
    case "date":
      expression += String.raw`.regex(/^\d{4}-\d{2}-\d{2}$/)`;
      break;
    case "date-time":
      expression += ".datetime({ offset: true })";
      break;
  }
  return expression;
};

const renderNumber = (schema: OpenAPIV3.SchemaObject, integer: boolean): string => {
  let expression = integer ? "z.number().int()" : "z.number()";
  if (schema.minimum !== undefined) {
    expression += schema.exclusiveMinimum ? `.gt(${schema.minimum})` : `.min(${schema.minimum})`;
  }
  if (schema.maximum !== undefined) {
    expression += schema.exclusiveMaximum ? `.lt(${schema.maximum})` : `.max(${schema.maximum})`;
  }
  if (schema.multipleOf !== undefined) expression += `.multipleOf(${schema.multipleOf})`;
  return expression;
};

const inferSchemaType = (schema: OpenAPIV3.SchemaObject, location: string): string | undefined => {
  if (schema.type) return schema.type;

  const inferred = new Set<string>();
  if (
    schema.properties ||
    schema.required ||
    schema.additionalProperties !== undefined ||
    schema.minProperties !== undefined ||
    schema.maxProperties !== undefined
  ) {
    inferred.add("object");
  }
  if (
    ("items" in schema && schema.items !== undefined) ||
    schema.minItems !== undefined ||
    schema.maxItems !== undefined ||
    schema.uniqueItems !== undefined
  ) {
    inferred.add("array");
  }
  if (schema.minLength !== undefined || schema.maxLength !== undefined || schema.pattern !== undefined) {
    inferred.add("string");
  }
  if (
    schema.minimum !== undefined ||
    schema.maximum !== undefined ||
    schema.exclusiveMinimum !== undefined ||
    schema.exclusiveMaximum !== undefined ||
    schema.multipleOf !== undefined
  ) {
    inferred.add("number");
  }
  if (schema.format) {
    if (["int32", "int64", "float", "double"].includes(schema.format)) inferred.add("number");
    else if (
      ["byte", "binary", "date", "date-time", "password", "email", "uuid", "uri", "url"].includes(schema.format)
    ) {
      inferred.add("string");
    } else {
      throw new Error(`${location}: schema format ${schema.format} requires an explicit type`);
    }
  }

  if (inferred.size > 1) throw new Error(`${location}: schema constraints require an explicit type`);
  return inferred.values().next().value as string | undefined;
};

const requiredValue = (expression?: string): string => {
  const required = 'z.custom<{} | null>((value) => value !== undefined, "Required value is missing")';
  return expression ? `z.intersection(${required}, ${expression})` : required;
};

const renderObject = (
  schema: OpenAPIV3.NonArraySchemaObject,
  location: string,
  stack: Set<OpenAPIV3.SchemaObject>,
  options: RenderOptions,
  looseObject = false,
): RenderedSchema => {
  const required = new Set(schema.required ?? []);
  const typeOf = (schema: RenderedSchema): string =>
    schema.annotation?.(typeOf) ?? `typeof ${options.declareSchema!(schema.expression)}`;
  const properties = Object.entries(schema.properties ?? {}).map(([name, property]) => {
    let rendered = renderSchemaInternal(property, `${location}.properties.${name}`, stack, options);
    if (!required.has(name)) {
      rendered = wrap(rendered, `${rendered.expression}.optional()`, "ZodOptional");
    } else if (rendered.unconstrained) {
      rendered = { expression: requiredValue(), unconstrained: false };
    }
    return [name, rendered] as const;
  });
  for (const name of required) {
    if (!(name in (schema.properties ?? {}))) properties.push([name, { expression: requiredValue(), unconstrained: false }]);
  }
  const shape = properties.map(([name, rendered]) => {
    const key = JSON.stringify(name);
    if (!rendered.references) return `${key}: ${rendered.expression}`;
    const annotation = options.declareSchema ? `: ${typeOf(rendered)}` : "";
    return `get ${key}()${annotation} { return ${rendered.expression}; }`;
  });

  const hasGetters = properties.some(([, property]) => property.references);
  // Naming the shape keeps TypeScript from widening nullable and catchall self references.
  const splitShape = options.declareSchema && hasGetters &&
    (typeof schema.additionalProperties === "object" || (stack.size === 1 && schema.nullable));
  const fields = splitShape ? options.declareSchema!(`{${shape.join(", ")}}`) : `{${shape.join(", ")}}`;
  let expression = `z.object(${fields})`;
  let additional: RenderedSchema | undefined;
  const strict = schema.additionalProperties === false ||
    (!looseObject && options.objects === "strict" && schema.additionalProperties === undefined &&
      Object.keys(schema.properties ?? {}).length > 0);
  if (strict) {
    expression = hasGetters ? `z.strictObject(${fields})` : `${expression}.strict()`;
  } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    additional = renderSchemaInternal(schema.additionalProperties, `${location}.additionalProperties`, stack, options);
    if (hasGetters && options.useRecursiveCatchall) {
      options.useRecursiveCatchall();
      expression = `objectWithCatchall(${fields}, ${additional.expression})`;
    } else {
      expression += `.catchall(${additional.expression})`;
    }
  } else {
    expression = hasGetters ? `z.looseObject(${fields})` : `${expression}.passthrough()`;
  }
  const check = (condition: string, message: string): string => {
    const args = `(value) => Object.keys(value).length ${condition}, ${JSON.stringify(message)}`;
    return hasGetters && options.declareSchema ? `.check(z.refine<object>(${args}))` : `.refine(${args})`;
  };
  if (schema.minProperties !== undefined) expression += check(`>= ${schema.minProperties}`, "Object has too few properties");
  if (schema.maxProperties !== undefined) expression += check(`<= ${schema.maxProperties}`, "Object has too many properties");
  if (splitShape) {
    const config = additional ? `$catchall<${typeOf(additional)}>` : strict ? "$strict" : "$loose";
    const type = `z.ZodObject<typeof ${fields}, z.core.${config}>`;
    if (stack.size === 1) {
      options.declarationType?.(schema.nullable ? `z.ZodNullable<${type}>` : type);
    } else if (!additional?.references) {
      expression = options.declareSchema!(expression, type);
    }
    return { expression, unconstrained: false, references: additional?.references, annotation: () => type };
  }
  if (!additional?.references) return { expression, unconstrained: false };
  const catchall = additional;
  return withReferences(expression, [catchall], (typeOf) => {
    const shape = properties.map(([name, property]) => `${JSON.stringify(name)}: ${typeOf(property)}`);
    return `z.ZodObject<{ ${shape.join("; ")} }, z.core.$catchall<${typeOf(catchall)}>>`;
  });
};

const renderArray = (
  schema: OpenAPIV3.ArraySchemaObject,
  location: string,
  stack: Set<OpenAPIV3.SchemaObject>,
  options: RenderOptions,
): RenderedSchema => {
  const items = schema.items
    ? renderSchemaInternal(schema.items, `${location}.items`, stack, options)
    : unknownSchema();
  let expression = `z.array(${items.expression})`;
  if (schema.minItems !== undefined) expression += `.min(${schema.minItems})`;
  if (schema.maxItems !== undefined) expression += `.max(${schema.maxItems})`;
  if (schema.uniqueItems) {
    expression += `.refine((items) => new Set(items.map((item) => JSON.stringify(item))).size === items.length, "Array items must be unique")`;
  }
  return wrap(items, expression, "ZodArray");
};

const renderComposition = (
  schema: OpenAPIV3.SchemaObject,
  location: string,
  stack: Set<OpenAPIV3.SchemaObject>,
  options: RenderOptions,
  looseObject: boolean,
): RenderedSchema | undefined => {
  const parts: RenderedSchema[] = [];
  const renderMembers = (
    schemas: Array<OpenAPIV3.ReferenceObject | OpenAPIV3.SchemaObject>,
    keyword: "oneOf" | "anyOf" | "allOf",
  ): RenderedSchema[] => {
    if (schemas.length === 0) throw new Error(`${location}.${keyword}: ${keyword} must contain at least one schema`);
    return schemas.map((member, index) =>
      renderSchemaInternal(
        member,
        `${location}.${keyword}[${index}]`,
        stack,
        options,
        looseObject || keyword === "allOf",
      ),
    );
  };

  if (schema.oneOf) parts.push(renderUnion(renderMembers(schema.oneOf, "oneOf")));
  if (schema.anyOf) parts.push(renderUnion(renderMembers(schema.anyOf, "anyOf")));
  if (schema.allOf) parts.push(renderIntersection(renderMembers(schema.allOf, "allOf"), options.objects === "strict"));
  if (parts.length === 0) return undefined;

  const { oneOf: _oneOf, anyOf: _anyOf, allOf: _allOf, nullable: _nullable, ...sibling } = schema;
  parts.push(renderSchemaInternal(
    sibling as OpenAPIV3.SchemaObject,
    `${location}.siblingConstraints`,
    stack,
    options,
    looseObject || Boolean(schema.allOf),
  ));
  return renderIntersection(parts, options.objects === "strict");
};

const ANNOTATIONS = new Set([
  "allOf", "description", "title", "example", "examples", "default", "deprecated", "readOnly", "writeOnly", "externalDocs",
]);

// OpenAPI 3.0 ignores $ref siblings, so documents annotate a reference by wrapping it in a one-member allOf.
export const annotatedAllOfMember = (schema: Schema): Schema | undefined => {
  if (!("allOf" in schema) || schema.allOf?.length !== 1) return;
  const annotationsOnly = Object.entries(schema).every(([key, value]) =>
    ANNOTATIONS.has(key) || key.startsWith("x-") || (key === "nullable" && typeof value === "boolean"));
  return annotationsOnly ? schema.allOf[0] : undefined;
};

const isObjectSchema = (schema: Schema, options: RenderOptions): boolean => {
  const target = "$ref" in schema ? options.resolveReference?.(schema.$ref) : schema;
  if (!target || "$ref" in target) return false;
  return target.type === "object" ||
    (!target.type && Boolean(target.properties || target.additionalProperties !== undefined || target.required));
};

// Strict mode merges an object allOf into one object, so strictness covers every member's properties.
const renderMergedAllOf = (
  schema: OpenAPIV3.SchemaObject,
  location: string,
  stack: Set<OpenAPIV3.SchemaObject>,
  options: RenderOptions,
  looseObject: boolean,
): RenderedSchema | undefined => {
  const { allOf = [], ...own } = schema;
  if (![own, ...allOf].some((part) => isObjectSchema(part, options))) return;
  const inlined = new Set<OpenAPIV3.SchemaObject>();
  const merged = tryMergeObjectAllOf(schema, (ref) => {
    const target = options.resolveReference?.(ref);
    if (target && !("$ref" in target)) {
      // A component already rendered higher up the chain cannot be inlined again.
      if (stack.has(target)) return undefined;
      inlined.add(target);
    }
    return target;
  }, true);
  if (!merged) {
    options.onAllOfFallback?.(location);
    return;
  }
  for (const target of inlined) stack.add(target);
  try {
    return withNullable(renderObject(merged, location, stack, options, looseObject), merged);
  } finally {
    for (const target of inlined) stack.delete(target);
  }
};

const renderSchemaInternal = (
  schema: Schema,
  location: string,
  stack: Set<OpenAPIV3.SchemaObject>,
  options: RenderOptions,
  looseObject = false,
): RenderedSchema => {
  if (!schema || typeof schema !== "object") throw new Error(`${location}: unsupported schema`);
  const member = annotatedAllOfMember(schema);
  if (member) {
    const rendered = renderSchemaInternal(member, `${location}.allOf[0]`, stack, options, looseObject);
    return withNullable(rendered, schema as OpenAPIV3.SchemaObject);
  }
  if ("$ref" in schema) {
    const target = looseObject && options.objects === "strict" ? options.resolveReference?.(schema.$ref) : undefined;
    let rendered: RenderedSchema;
    // A component already rendered higher up the chain stays a reference.
    if (target && !("$ref" in target) && !stack.has(target) && (!target.type || target.type === "object") &&
      target.additionalProperties === undefined) {
      // A shared component remains strict at its other use sites.
      if (options.binaryAsFile) options.reference?.(schema.$ref, true);
      rendered = renderSchemaInternal(target, location, stack, options, true);
    } else {
      const name = options.reference?.(schema.$ref, options.binaryAsFile);
      if (!name) throw new Error(`${location}: unresolved schema reference ${schema.$ref}`);
      rendered = {
        expression: name,
        unconstrained: false,
        references: new Set([name]),
        annotation: () => `typeof ${name}`,
      };
    }
    const { $ref: _ref, nullable, ...sibling } = schema as OpenAPIV3.ReferenceObject & OpenAPIV3.SchemaObject;
    const constraints = renderSchemaInternal(sibling as OpenAPIV3.SchemaObject, location, stack, options, looseObject);
    return withNullable(renderIntersection([rendered, constraints], options.objects === "strict"), { nullable });
  }
  if (stack.has(schema)) throw new Error(`${location}: circular schemas are not supported`);
  stack.add(schema);
  try {
    if (schema.not) throw new Error(`${location}: not schemas are not supported`);

    if (schema.allOf && options.objects === "strict") {
      const merged = renderMergedAllOf(schema, location, stack, options, looseObject);
      if (merged) return merged;
    }
    const composition = renderComposition(schema, location, stack, options, looseObject);
    if (composition) return withNullable(composition, schema);
    if (schema.enum) return withNullable(renderEnum(schema.enum, `${location}.enum`), schema);

    const type = inferSchemaType(schema, location);
    let expression: string;
    switch (type) {
      case "string":
        expression = options.binaryAsFile && schema.format === "binary" ? "z.custom<UploadFile>()" : renderString(schema);
        break;
      case "number":
        expression = renderNumber(schema, false);
        break;
      case "integer":
        expression = renderNumber(schema, true);
        break;
      case "boolean":
        expression = "z.boolean()";
        break;
      case "null":
        expression = "z.null()";
        break;
      case "array":
        return withNullable(renderArray(schema as OpenAPIV3.ArraySchemaObject, location, stack, options), schema);
      case "object":
        return withNullable(renderObject(schema as OpenAPIV3.NonArraySchemaObject, location, stack, options, looseObject), schema);
      case undefined:
        return unknownSchema();
      default:
        throw new Error(`${location}: unsupported schema type ${String(type)}`);
    }
    return withNullable({ expression, unconstrained: false }, schema);
  } finally {
    stack.delete(schema);
  }
};

export const renderZodSchema = (
  schema: Schema,
  location = "schema",
  options: RenderOptions = {},
): string => {
  const rendered = renderSchemaInternal(schema, location, new Set(), options);
  for (const name of rendered.references ?? []) options.eagerReference?.(name);
  return rendered.expression;
};
