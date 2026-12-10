import SwaggerParser from "@apidevtools/swagger-parser";
import type { OpenAPIV3 } from "openapi-types";
import type { RecursiveSchemaDefinition } from "../openapi/types.js";

type JsonObject = Record<string, unknown>;

const visitObjects = (value: unknown, visit: (object: JsonObject) => void, seen = new WeakSet<object>()): void => {
  if (value === null || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (!Array.isArray(value)) visit(value as JsonObject);
  for (const child of Object.values(value)) visitObjects(child, visit, seen);
};

const escapeToken = (token: string): string => token.replace(/~/g, "~0").replace(/\//g, "~1");

const refTokens = (ref: unknown): string[] | undefined => {
  if (ref === "#") return [];
  if (typeof ref !== "string" || !ref.startsWith("#/")) return;
  return ref
    .slice(2)
    .split("/")
    .map((token) => {
      try {
        token = decodeURIComponent(token);
      } catch {}
      return token.replace(/~1/g, "/").replace(/~0/g, "~");
    });
};

const canonicalRef = (ref: unknown): string | undefined => {
  const tokens = refTokens(ref);
  if (tokens) return `#/${tokens.map(escapeToken).join("/")}`;
};

const schemaRef = (name: string): string => `#/components/schemas/${escapeToken(name)}`;

const pointerTarget = (document: OpenAPIV3.Document, tokens: string[]): unknown =>
  tokens.reduce<unknown>(
    (node, token) =>
      node && typeof node === "object" && Object.hasOwn(node, token) ? (node as JsonObject)[token] : undefined,
    document,
  );

const findCycles = (edges: Map<string, Set<string>>): Map<string, string[]> => {
  const cycles = new Map<string, string[]>();
  const indices = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const active = new Set<string>();
  const stack: string[] = [];

  const visit = (ref: string): void => {
    const index = indices.size;
    indices.set(ref, index);
    lowLinks.set(ref, index);
    active.add(ref);
    stack.push(ref);
    for (const target of edges.get(ref)!) {
      if (!indices.has(target)) {
        visit(target);
        lowLinks.set(ref, Math.min(lowLinks.get(ref)!, lowLinks.get(target)!));
      } else if (active.has(target)) {
        lowLinks.set(ref, Math.min(lowLinks.get(ref)!, indices.get(target)!));
      }
    }
    if (lowLinks.get(ref) !== index) return;

    const component = new Set<string>();
    let member: string;
    do {
      member = stack.pop()!;
      active.delete(member);
      component.add(member);
    } while (member !== ref);
    if (component.size === 1 && !edges.get(ref)!.has(ref)) return;

    for (const start of component) {
      const seen = new Set([start]);
      const path = (current: string): string[] | undefined => {
        for (const target of edges.get(current)!) {
          if (target === start) return [current, start];
          if (!component.has(target) || seen.has(target)) continue;
          seen.add(target);
          const rest = path(target);
          if (rest) return [current, ...rest];
        }
      };
      cycles.set(start, path(start)!);
    }
  };

  for (const ref of edges.keys()) if (!indices.has(ref)) visit(ref);
  return cycles;
};

// Used only when a reference cycles through locations outside components.schemas.
const remainingCycle = (document: OpenAPIV3.Document): string | undefined => {
  const active = new Map<object, number>();
  const seen = new WeakSet<object>();
  const refs: string[] = [];
  const visit = (value: unknown): string | undefined => {
    if (value === null || typeof value !== "object") return;
    const start = active.get(value);
    if (start !== undefined) {
      const path = refs.slice(start);
      if (path.length > 0) return [...path, path[0]].join(" -> ");
      return;
    }
    if (seen.has(value)) return;
    seen.add(value);
    active.set(value, refs.length);
    const ref = (value as JsonObject).$ref;
    const tokens = refTokens(ref);
    if (tokens) {
      refs.push(ref as string);
      const cycle = visit(pointerTarget(document, tokens));
      if (cycle) return cycle;
      refs.pop();
    }
    for (const child of Object.values(value)) {
      const cycle = visit(child);
      if (cycle) return cycle;
    }
    active.delete(value);
  };
  return visit(document);
};

export const dereferenceSchemas = async (document: OpenAPIV3.Document): Promise<Map<string, RecursiveSchemaDefinition>> => {
  const entries = Object.entries(document.components?.schemas ?? {});
  const names = new Map(entries.map(([name]) => [schemaRef(name), name]));
  const edges = new Map<string, Set<string>>();
  for (const [name, schema] of entries) {
    const targets = new Set<string>();
    const seen = new WeakSet<object>();
    const collect = (object: JsonObject): void => {
      const tokens = refTokens(object.$ref);
      if (!tokens?.length) return;
      const ref = `#/${tokens.map(escapeToken).join("/")}`;
      if (names.has(ref)) targets.add(ref);
      else visitObjects(pointerTarget(document, tokens), collect, seen);
    };
    visitObjects(schema, collect, seen);
    edges.set(schemaRef(name), targets);
  }
  const cycles = findCycles(edges);

  // Swagger Parser follows only string refs. Keeping the marker in the same
  // slot also preserves it when an extended reference produces a shallow copy.
  const preserved = new WeakMap<object, string>();
  if (cycles.size > 0) {
    visitObjects(document, (object) => {
      const ref = canonicalRef(object.$ref);
      if (!ref || !cycles.has(ref)) return;
      const marker = {};
      preserved.set(marker, ref);
      object.$ref = marker;
    });
  }

  try {
    await SwaggerParser.dereference(document, {
      dereference: { circular: false },
      resolve: { http: false },
    });
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith("Circular $ref pointer")) throw error;
    const hash = error.message.indexOf("#");
    const detail = hash === -1 ? error.message : `at ${error.message.slice(hash)}`;
    const cycle = remainingCycle(document);
    throw new Error(
      `Unsupported schema cycle ${cycle ?? detail}: recursive refs must target component schemas`,
    );
  }

  if (cycles.size > 0) {
    visitObjects(document, (object) => {
      const marker = object.$ref;
      if (marker && typeof marker === "object" && preserved.has(marker)) object.$ref = preserved.get(marker);
    });
  }

  const recursive = new Map<string, RecursiveSchemaDefinition>();
  for (const [ref, name] of names) {
    const cycle = cycles.get(ref);
    if (cycle) {
      recursive.set(ref, {
        name,
        schema: document.components!.schemas![name],
        cycle: cycle.map((member) => names.get(member)!).join(" -> "),
      });
    }
  }
  return recursive;
};
