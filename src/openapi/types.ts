import type { OpenAPIV3 } from "openapi-types";

export type Schema = OpenAPIV3.SchemaObject | OpenAPIV3.ReferenceObject;

export interface RecursiveSchemaDefinition {
  name: string;
  schema: Schema;
  cycle: string;
}

export interface RecursiveSchema extends RecursiveSchemaDefinition {
  exportName: string;
}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type RequestBodyKind = "data" | "form" | "multipart";
export type ResponseBodyKind = "json" | "text" | "empty";

export interface NormalizedParameter {
  name: string;
  argumentName: string;
  location: "path" | "query" | "header" | "cookie";
  required: boolean;
  schema: Schema;
  style?: "form" | "spaceDelimited" | "pipeDelimited";
  explode?: boolean;
}

export interface NormalizedRequestBody {
  mediaType: "application/json" | "application/x-www-form-urlencoded" | "multipart/form-data";
  kind: RequestBodyKind;
  required: boolean;
  schema: Schema;
}

export interface NormalizedResponse {
  status: string;
  body: ResponseBodyKind;
  mediaType?: string;
  schema?: Schema;
}

export interface NormalizedErrorResponse {
  status: string;
  schemas: Schema[];
}

export interface NormalizedOperation {
  method: HttpMethod;
  path: string;
  name: string;
  typeName: string;
  tag: string;
  parameters: {
    path: NormalizedParameter[];
    query: NormalizedParameter[];
    header: NormalizedParameter[];
    cookie: NormalizedParameter[];
  };
  requestBody?: NormalizedRequestBody;
  responses: NormalizedResponse[];
  errorResponses: NormalizedErrorResponse[];
  unvalidatedErrorStatuses?: string[];
}

export interface NormalizedGroup {
  tag: string;
  fileName: string;
  clientName: string;
  operations: NormalizedOperation[];
}

export interface NormalizedApi {
  inputHash: string;
  groups: NormalizedGroup[];
  recursiveSchemas?: ReadonlyMap<string, RecursiveSchema>;
}

export interface NormalizeOptions {
  paths?: string[];
  ignoreHeaders?: string[];
}
