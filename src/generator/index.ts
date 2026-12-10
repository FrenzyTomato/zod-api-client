import path from "node:path";
import type { ObjectMode } from "../config/types.js";
import { loadInput } from "../inputs/index.js";
import { formatRenderedFiles, writeGeneratedOutput } from "./output.js";
import { renderClientFiles } from "./render-clients.js";
import { renderIndexFile } from "./render-index.js";
import { filterErrorResponses, renderSchemaFiles, withRenderableErrorResponses } from "./render-schemas.js";

export interface GeneratorOptions {
  input: string;
  output?: string;
  paths?: string[];
  ignoreHeaders?: string[];
  strict?: boolean;
  objects?: ObjectMode;
  har?: { hosts?: string[] };
}

export interface GenerationResult {
  input: string;
  output: string;
  inputHash: string;
  operationCount: number;
  files: string[];
  skipped: Array<{ operation: string; reason: string }>;
  warnings?: string[];
}

export const GENERATOR_VERSION = "0.3.0";

export const generate = async (options: GeneratorOptions): Promise<GenerationResult> => {
  const input = /^https?:\/\//i.test(options.input) ? options.input : path.resolve(options.input);
  const output = path.resolve(options.output ?? "generated-api");
  const renderOptions = { objects: options.objects };
  // Error responses that cannot be rendered are dropped later, so they never skip an operation.
  const { api: loadedApi, skipped } = await loadInput(input, options, (api) =>
    renderSchemaFiles(filterErrorResponses(api, () => false), renderOptions));
  const api = withRenderableErrorResponses(loadedApi, renderOptions);
  const inputHash = api.inputHash;
  const warnings = new Set<string>();
  const schemaFiles = renderSchemaFiles(api, {
    ...renderOptions,
    onAllOfFallback: (location) => warnings.add(`${location}: could not merge allOf. Using an intersection with loose member objects`),
  });
  const files = await formatRenderedFiles([...schemaFiles, ...renderClientFiles(api), renderIndexFile(api)]);
  const marker = await writeGeneratedOutput(output, files, {
    generator: "zod-api-client",
    version: GENERATOR_VERSION,
    inputHash,
  });
  return {
    input,
    output,
    inputHash,
    operationCount: api.groups.reduce((count, group) => count + group.operations.length, 0),
    files: marker.ownedFiles,
    skipped,
    ...(warnings.size ? { warnings: [...warnings] } : {}),
  };
};

export { renderClientFiles } from "./render-clients.js";
export { renderIndexFile } from "./render-index.js";
export { renderSchemaFiles } from "./render-schemas.js";
export { renderZodSchema } from "./schema-expression.js";
export type { RenderedFile } from "./render-schemas.js";
