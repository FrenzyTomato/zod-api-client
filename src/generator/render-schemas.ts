import { toPascalCase } from "../openapi/naming.js";
import type { NormalizedApi, NormalizedOperation, NormalizedParameter, RecursiveSchema, Schema } from "../openapi/types.js";
import { mergeRecursiveAllOf } from "./merge-recursive-all-of.js";
import { renderZodSchema } from "./schema-expression.js";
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
  return `export const ${operation.name}${suffix}Schema = z.object({${properties.join(", ")}});`;
};

const hasRequest = (operation: NormalizedOperation): boolean =>
  Boolean(
    operation.requestBody ||
      operation.parameters.query.length ||
      operation.parameters.header.length ||
      operation.parameters.cookie.length,
  );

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
  const children = [...Object.values(schema.properties ?? {}), ...(schema.allOf ?? []), ...(schema.anyOf ?? []), ...(schema.oneOf ?? [])];
  if ("items" in schema && schema.items) children.push(schema.items);
  if (typeof schema.additionalProperties === "object") children.push(schema.additionalProperties);
  return children.some((child) => containsBinary(child, components, seen));
};

export const renderSchemaFiles = (api: NormalizedApi): RenderedFile[] => {
  const files: RenderedFile[] = [];
  const names = new Map<string, string>();
  const components = api.recursiveSchemas;
  if (components?.size) {
    const reserved = new Set(["ApiClient", ...api.groups.flatMap((group) => [group.clientName, `${group.clientName}Schema`])]);
    for (const [ref, component] of components) {
      const base = toPascalCase(component.name, "Component");
      let name = base;
      for (let suffix = 2; reserved.has(name) || reserved.has(`${name}Schema`); suffix++) name = `${base}${suffix}`;
      reserved.add(name);
      reserved.add(`${name}Schema`);
      names.set(ref, `${name}Schema`);
    }

    const declarations = new Map<string, string>();
    const declareSchema = (expression: string): string => {
      const previous = declarations.get(expression);
      if (previous) return previous;
      const name = `schema${declarations.size + 1}`;
      declarations.set(expression, name);
      return name;
    };
    let usesRecursiveCatchall = false;
    const named = new Map<string, { expression: string; type: string; dependencies: Set<string>; componentName: string }>();
    for (const [ref, component] of components) {
      const dependencies = new Set<string>();
      const location = `Recursive schema ${component.name} (${component.cycle})`;
      try {
        const schema = "allOf" in component.schema && component.schema.allOf
          ? mergeRecursiveAllOf(component.schema, components)
          : component.schema;
        let type = "";
        const expression = renderZodSchema(schema, component.name, {
          reference: (ref) => names.get(ref),
          declareSchema,
          declarationType: (annotation) => { type = `: ${annotation}`; },
          eagerReference: (name) => dependencies.add(name),
          useRecursiveCatchall: () => { usesRecursiveCatchall = true; },
        });
        named.set(names.get(ref)!, { expression, type, dependencies, componentName: component.name });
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
    const helpers = [...declarations].map(([expression, name]) => `const ${name} = ${expression};`);
    if (usesRecursiveCatchall) {
      helpers.unshift(`const objectWithCatchall = <Shape extends z.core.$ZodShape, Catchall extends z.ZodType>(
  shape: Shape, catchall: Catchall,
) => new z.ZodObject({ type: "object", shape, catchall }) as z.ZodObject<Shape, z.core.$catchall<Catchall>>;`);
    }
    files.push({
      path: "components.ts",
      content: `import { z } from "zod";

${[...helpers, ...body].join("\n\n")}
`,
    });
  }

  for (const group of api.groups) {
    const imports = new Set<string>();
    const reference = (ref: string, binaryAsFile?: boolean): string | undefined => {
      const name = names.get(ref);
      if (!name) return;
      const component = components!.get(ref)!;
      if (binaryAsFile && containsBinary(component.schema, components!)) {
        throw new Error(`Recursive schema ${component.name} (${component.cycle}): binary multipart fields require a media-specific schema`);
      }
      // Operation identifiers can share a leading underscore followed by a digit.
      const local = /^_\d/.test(name) ? `Component${name}` : name;
      imports.add(local === name ? name : `${name} as ${local}`);
      return local;
    };
    const body = group.operations.map((operation) => renderOperation(operation, { reference })).join("\n\n");
    const componentImport = imports.size ? `import { ${[...imports].join(", ")} } from "../components.js";\n` : "";
    const uploadImport = body.includes("z.custom<UploadFile>") ? 'import type { UploadFile } from "zod-api-client/runtime";\n' : "";
    files.push({
      path: `schemas/${group.fileName}.ts`,
      content: `import { z } from "zod";\n${uploadImport}${componentImport}\nexport namespace ${group.clientName}Schema {\n${body}\n}\n`,
    });
  }
  return files;
};
