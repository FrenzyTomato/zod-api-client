import { operationSchemas, reachableRecursiveSchemas, schemaChildren } from "../openapi/schema-children.js";
import type { NormalizedApi, NormalizedErrorResponse, NormalizedOperation, NormalizedParameter, RecursiveSchema, Schema } from "../openapi/types.js";
import { mergeRecursiveAllOf } from "./merge-recursive-all-of.js";
import { annotatedAllOfMember, renderZodSchema } from "./schema-expression.js";
import type { RenderOptions } from "./schema-expression.js";

export interface RenderedFile {
  path: string;
  content: string;
}

const renderParameterObject = (
  parameters: NormalizedParameter[],
  operation: NormalizedOperation,
  suffix: string,
  options: RenderOptions,
): string => {
  const properties = parameters.map((parameter) => {
    let expression = renderZodSchema(
      parameter.schema,
      `${operation.method} ${operation.path} ${parameter.location} parameter ${parameter.name}`,
      options,
    );
    if (!parameter.required) expression += ".optional()";
    return `${JSON.stringify(parameter.name)}: ${expression}`;
  });
  const constructor = options.objects === "strict" && suffix === "Query" ? "strictObject" : "object";
  return `export const ${operation.name}${suffix}Schema = z.${constructor}({${properties.join(", ")}});`;
};

const hasRequest = (operation: NormalizedOperation): boolean =>
  Boolean(
    operation.requestBody ||
      operation.parameters.query.length ||
      operation.parameters.header.length ||
      operation.parameters.cookie.length,
  );

const renderErrorResponse = (
  operation: NormalizedOperation,
  { status, schemas }: NormalizedErrorResponse,
  options: RenderOptions,
): string => {
  const expressions = schemas.map((schema) =>
    renderZodSchema(schema, `${operation.method} ${operation.path} error response ${status}`, options),
  );
  const unique = [...new Set(expressions)];
  return unique.length === 1 ? unique[0] : `z.union([${unique.join(", ")}])`;
};

const renderOperation = (operation: NormalizedOperation, options: RenderOptions): string => {
  const output: string[] = [];
  if (operation.parameters.path.length > 0) {
    output.push(renderParameterObject(operation.parameters.path, operation, "Path", options));
    output.push(`export type ${operation.typeName}Path = z.infer<typeof ${operation.name}PathSchema>;`);
  }
  if (operation.parameters.query.length > 0) {
    output.push(renderParameterObject(operation.parameters.query, operation, "Query", options));
    output.push(`export type ${operation.typeName}Query = z.infer<typeof ${operation.name}QuerySchema>;`);
  }
  if (operation.parameters.header.length > 0) {
    output.push(renderParameterObject(operation.parameters.header, operation, "Headers", options));
    output.push(`export type ${operation.typeName}Headers = z.infer<typeof ${operation.name}HeadersSchema>;`);
  }
  if (operation.parameters.cookie.length > 0) {
    output.push(renderParameterObject(operation.parameters.cookie, operation, "Cookies", options));
    output.push(`export type ${operation.typeName}Cookies = z.infer<typeof ${operation.name}CookiesSchema>;`);
  }
  if (operation.requestBody) {
    output.push(
      `export const ${operation.name}FormSchema = ${renderZodSchema(operation.requestBody.schema, `${operation.method} ${operation.path} request body`, { ...options, binaryAsFile: operation.requestBody.kind === "multipart" })};`,
    );
    output.push(`export type ${operation.typeName}Form = z.infer<typeof ${operation.name}FormSchema>;`);
  }
  if (hasRequest(operation)) {
    const requestProperties: string[] = [];
    if (operation.parameters.query.length > 0) {
      const required = operation.parameters.query.some((parameter) => parameter.required);
      requestProperties.push(`query: ${operation.name}QuerySchema${required ? "" : ".optional()"}`);
    }
    if (operation.parameters.header.length > 0) {
      const required = operation.parameters.header.some((parameter) => parameter.required);
      requestProperties.push(`headers: ${operation.name}HeadersSchema${required ? "" : ".optional()"}`);
    }
    if (operation.parameters.cookie.length > 0) {
      const required = operation.parameters.cookie.some((parameter) => parameter.required);
      requestProperties.push(`cookies: ${operation.name}CookiesSchema${required ? "" : ".optional()"}`);
    }
    if (operation.requestBody) {
      requestProperties.push(
        `body: ${operation.name}FormSchema${operation.requestBody.required ? "" : ".optional()"}`,
      );
    }
    output.push(`export const ${operation.name}RequestSchema = z.object({${requestProperties.join(", ")}});`);
    output.push(`export type ${operation.typeName}RequestType = z.infer<typeof ${operation.name}RequestSchema>;`);
  }

  const bodyResponses = operation.responses.filter((response) => response.body !== "empty");
  if (bodyResponses.length > 0) {
    const schemas = bodyResponses.map((response) =>
      renderZodSchema(
        response.schema ?? {},
        `${operation.method} ${operation.path} response ${response.status}${response.mediaType ? ` ${response.mediaType}` : ""}`,
        options,
      ),
    );
    if (operation.responses.some((response) => response.body === "empty")) schemas.push("z.undefined()");
    const expression = schemas.length === 1 ? schemas[0] : `z.union([${schemas.join(", ")}])`;
    output.push(`export const ${operation.name}Schema = ${expression};`);
    output.push(`export type ${operation.typeName}Response = z.infer<typeof ${operation.name}Schema>;`);
  }
  if (operation.errorResponses.length > 0) {
    const name = `${operation.name}ErrorSchemas`;
    const properties = operation.errorResponses.map((response) =>
      `${JSON.stringify(response.status)}: ${renderErrorResponse(operation, response, options)}`,
    );
    output.push(`export const ${name} = {${properties.join(", ")}};`);
    output.push(`export type ${operation.typeName}ErrorBody = z.infer<(typeof ${name})[keyof typeof ${name}]>;`);
  }
  return output.join("\n");
};

const containsBinary = (
  schema: Schema,
  components: ReadonlyMap<string, RecursiveSchema>,
  seen = new Set<Schema>(),
): boolean => {
  if (seen.has(schema)) return false;
  seen.add(schema);
  if ("$ref" in schema) {
    const target = components.get(schema.$ref);
    return Boolean(target && containsBinary(target.schema, components, seen));
  }
  if (schema.type === "string" && schema.format === "binary") return true;
  return schemaChildren(schema).some((child) => containsBinary(child, components, seen));
};

// Zod intersections can suppress a key issue when only one member reports it.
const nestedObjectIssueCheck = `const preserveNestedObjectIssues = z.superRefine((_, ctx) => {
  for (const [index, issue] of ctx.issues.entries()) {
    if (issue.code === "unrecognized_keys" && issue.path?.length) {
      ctx.issues[index] = {
        code: "custom",
        input: issue.input,
        path: issue.path,
        message: issue.message ?? "Unrecognized object keys: " + issue.keys.join(", "),
      };
    }
  }
}, { when: ({ issues }) => issues.some((issue) => issue.code === "unrecognized_keys" && issue.path?.length) });`;

type SchemaFileOptions = Pick<RenderOptions, "objects" | "onAllOfFallback">;

const renderComponentFile = (
  components: ReadonlyMap<string, RecursiveSchema> | undefined,
  options: SchemaFileOptions,
): RenderedFile | undefined => {
  if (!components?.size) return;
  const schemaOptions = { ...options, resolveReference: (ref: string) => components.get(ref)?.schema };
  const declarations = new Map<string, { name: string; type?: string }>();
  const declareSchema = (expression: string, type?: string): string => {
    const previous = declarations.get(expression);
    if (previous) return previous.name;
    const name = `schema${declarations.size + 1}`;
    declarations.set(expression, { name, type });
    return name;
  };
  let usesRecursiveCatchall = false;
  const named = new Map<string, { expression: string; type: string; dependencies: Set<string>; componentName: string }>();
  for (const component of components.values()) {
    const dependencies = new Set<string>();
    const location = `Recursive schema ${component.name} (${component.cycle})`;
    try {
      const schema = options.objects !== "strict" && "allOf" in component.schema && component.schema.allOf &&
        !annotatedAllOfMember(component.schema)
        ? mergeRecursiveAllOf(component.schema, components)
        : component.schema;
      let type = "";
      const expression = renderZodSchema(schema, component.name, {
        ...schemaOptions,
        reference: (ref) => components.get(ref)?.exportName,
        declareSchema,
        declarationType: (annotation) => { type = `: ${annotation}`; },
        eagerReference: (name) => dependencies.add(name),
        useRecursiveCatchall: () => { usesRecursiveCatchall = true; },
      });
      named.set(component.exportName, { expression, type, dependencies, componentName: component.name });
    } catch (error) {
      throw new Error(`${location}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const body: string[] = [];
  const active = new Set<string>();
  const emitted = new Set<string>();
  const emit = (name: string): void => {
    if (emitted.has(name)) return;
    if (active.has(name)) {
      const path = [...active];
      const cycle = [...path.slice(path.indexOf(name)), name].map((member) => named.get(member)!.componentName);
      throw new Error(`Unsupported schema cycle ${cycle.join(" -> ")}: recursion requires an object property`);
    }
    const { expression, type, dependencies } = named.get(name)!;
    active.add(name);
    for (const dependency of dependencies) emit(dependency);
    active.delete(name);
    emitted.add(name);
    const typeName = name.slice(0, -"Schema".length);
    body.push(`export const ${name}${type} = ${expression};
export type ${typeName} = z.infer<typeof ${name}>;`);
  };
  for (const name of named.keys()) emit(name);
  const helpers = [...declarations].map(
    ([expression, { name, type }]) => `const ${name}${type ? `: ${type}` : ""} = ${expression};`,
  );
  if (usesRecursiveCatchall) {
    helpers.unshift(`const objectWithCatchall = <Shape extends z.core.$ZodShape, Catchall extends z.ZodType>(
  shape: Shape, catchall: Catchall,
) => new z.ZodObject({ type: "object", shape, catchall }) as z.ZodObject<Shape, z.core.$catchall<Catchall>>;`);
  }
  if ([...helpers, ...body].some((code) => code.includes(".check(preserveNestedObjectIssues)"))) {
    helpers.unshift(nestedObjectIssueCheck);
  }
  return {
    path: "components.ts",
    content: `import { z } from "zod";

${[...helpers, ...body].join("\n\n")}
`,
  };
};

export const filterErrorResponses = (
  api: NormalizedApi,
  keep: (operation: NormalizedOperation, response: NormalizedErrorResponse) => boolean,
): NormalizedApi => {
  let changed = false;
  const groups = api.groups.map((group) => ({
    ...group,
    operations: group.operations.map((operation) => {
      const dropped: string[] = [];
      const errorResponses = operation.errorResponses.filter((response) => {
        if (keep(operation, response)) return true;
        dropped.push(response.status);
        return false;
      });
      if (dropped.length === 0) return operation;
      changed = true;
      // A discarded exact code or range must not be validated by a broader schema.
      const remaining = new Set(errorResponses.map((response) => response.status));
      const unvalidatedErrorStatuses = dropped.filter((status) =>
        status !== "default" && (remaining.has("default") ||
          (/^\d{3}$/.test(status) && remaining.has(`${status[0]}XX`))),
      );
      return { ...operation, errorResponses, unvalidatedErrorStatuses };
    }),
  }));
  if (!changed) return api;
  const schemas = operationSchemas(groups.flatMap((group) => group.operations));
  const recursiveSchemas = reachableRecursiveSchemas(schemas, api.recursiveSchemas);
  return { ...api, groups, recursiveSchemas };
};

export const withRenderableErrorResponses = (
  api: NormalizedApi,
  options: Pick<RenderOptions, "objects">,
): NormalizedApi => filterErrorResponses(api, (operation, response) => {
  try {
    const components = reachableRecursiveSchemas(response.schemas, api.recursiveSchemas);
    renderErrorResponse(operation, response, {
      ...options,
      reference: (ref) => components.get(ref)?.exportName,
      resolveReference: (ref) => components.get(ref)?.schema,
    });
    renderComponentFile(components, options);
    return true;
  } catch {
    return false;
  }
});

export const renderSchemaFiles = (api: NormalizedApi, options: SchemaFileOptions = {}): RenderedFile[] => {
  const files: RenderedFile[] = [];
  const components = api.recursiveSchemas;
  const schemaOptions = { ...options, resolveReference: (ref: string) => components?.get(ref)?.schema };
  const componentFile = renderComponentFile(components, options);
  if (componentFile) files.push(componentFile);
  for (const group of api.groups) {
    const imports = new Set<string>();
    const reference = (ref: string, binaryAsFile?: boolean): string | undefined => {
      const component = components?.get(ref);
      if (!component) return;
      const name = component.exportName;
      if (binaryAsFile && containsBinary(component.schema, components!)) {
        throw new Error(`Recursive schema ${component.name} (${component.cycle}): binary multipart fields require a media-specific schema`);
      }
      // Operation identifiers can share a leading underscore followed by a digit.
      const local = /^_\d/.test(name) ? `Component${name}` : name;
      imports.add(local === name ? name : `${name} as ${local}`);
      return local;
    };
    const body = group.operations.map((operation) => renderOperation(operation, { ...schemaOptions, reference })).join("\n\n");
    const componentImport = imports.size ? `import { ${[...imports].join(", ")} } from "../components.js";\n` : "";
    const uploadImport = body.includes("z.custom<UploadFile>") ? 'import type { UploadFile } from "zod-api-client/runtime";\n' : "";
    const nestedCheck = body.includes(".check(preserveNestedObjectIssues)") ? `${nestedObjectIssueCheck}\n\n` : "";
    files.push({
      path: `schemas/${group.fileName}.ts`,
      content: `import { z } from "zod";\n${uploadImport}${componentImport}\n${nestedCheck}export namespace ${group.clientName}Schema {\n${body}\n}\n`,
    });
  }
  return files;
};
