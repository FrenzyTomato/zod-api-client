import { convertObj } from "swagger2openapi";
import type { OpenAPIV3 } from "openapi-types";

const VALUE_KEYS = new Set(["example", "examples", "default", "enum"]);

// Swagger 2 `type: file` has no OpenAPI 3 equivalent other than a binary string.
const rewriteFileTypes = (value: unknown): void => {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) return value.forEach(rewriteFileTypes);
  const object = value as Record<string, unknown>;
  if (object.type === "file") Object.assign(object, { type: "string", format: "binary" });
  for (const [key, child] of Object.entries(object)) {
    if (!VALUE_KEYS.has(key) && !key.startsWith("x-")) rewriteFileTypes(child);
  }
};

export const convertSwagger2 = async (raw: object): Promise<OpenAPIV3.Document> => {
  const { openapi } = await convertObj(raw, { patch: true, warnOnly: true });
  rewriteFileTypes(openapi);
  return openapi as OpenAPIV3.Document;
};
