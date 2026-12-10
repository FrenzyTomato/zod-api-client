import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { ActionBase, ApiHttpError, ResponseValidationError } from "zod-api-client/runtime";
import { parse } from "yaml";
import { z } from "zod";

const jiti = createJiti(import.meta.url);
const { generate } = await jiti.import("../src/generator/index.ts");
const { runCli } = await jiti.import("../src/cli/run.ts");
const testDir = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => path.join(testDir, "fixtures", name);
const strictInput = fixture("strict-objects.yaml");

const workspace = async (context) => {
  const directory = await mkdtemp(path.join(testDir, ".generated-"));
  context.after(() => rm(directory, { force: true, recursive: true }));
  return directory;
};

async function assertTypeChecks(directory, source) {
  const checker = path.join(directory, "check.ts");
  await writeFile(checker, source);
  const tsc = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
  const result = spawnSync(
    process.execPath,
    [tsc, "--noEmit", "--strict", "--skipLibCheck", "--target", "ES2022", "--module", "NodeNext", checker],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
}

test("strict objects validate request and response fields while preserving explicit maps and bare objects", async (context) => {
  const output = await workspace(context);
  await generate({ input: strictInput, output, objects: "strict" });
  const { createApiClient, ObjectsSchema, TreeSchema } = await jiti.import(path.join(output, "index.ts"));
  const input = {
    total: 1,
    data: [{ id: "item" }],
    free: { name: "free", extra: true },
    lookup: { count: 1 },
    bare: { extra: true },
    empty: { extra: true },
    closed: { name: "closed" },
  };
  assert.deepEqual(ObjectsSchema.getPageSchema.parse(input), input);
  assert.equal(ObjectsSchema.getPageQuerySchema.safeParse({ unknown: true }).success, false);
  const client = createApiClient(transport(200, JSON.stringify(input)), {
    baseURL: "https://example.test",
    validateRequests: true,
  });
  assert.deepEqual(
    await client.objects.getPage({
      body: { id: "item" },
      headers: { "x-doc": "header" },
      cookies: { custom: "cookie" },
    }),
    input,
  );
  assert.equal(ObjectsSchema.getPageSchema.safeParse({ ...input, extra: true }).success, false);
  assert.equal(ObjectsSchema.getPageSchema.safeParse({ ...input, data: [{ id: "item", extra: true }] }).success, false);
  assert.equal(ObjectsSchema.getPageSchema.safeParse({ ...input, lookup: { count: "one" } }).success, false);
  assert.equal(ObjectsSchema.getPageSchema.safeParse({ ...input, closed: { extra: true } }).success, false);
  assert.equal(ObjectsSchema.getPageFormSchema.safeParse({ id: "item", extra: true }).success, false);
  assert.deepEqual(ObjectsSchema.getConflictingSchema.parse({ value: 3, extra: true }), { value: 3, extra: true });
  assert.equal(ObjectsSchema.getConflictingSchema.safeParse({ value: 10 }).success, false);
  assert.equal(ObjectsSchema.getNonObjectSiblingSchema.safeParse({ id: "item" }).success, false);
  const overlap = { details: { left: "a", right: "b" } };
  assert.deepEqual(ObjectsSchema.getOverlapSchema.parse(overlap), overlap);
  assert.equal(
    ObjectsSchema.getOverlapSchema.safeParse({ details: { ...overlap.details, extra: true } }).success,
    false,
  );
  assert.deepEqual(TreeSchema.parse({ id: "root", child: { id: "child" } }), { id: "root", child: { id: "child" } });
  assert.equal(TreeSchema.safeParse({ id: "root", child: { id: "child", extra: true } }).success, false);
  assert.deepEqual(ObjectsSchema.getFallbackTreeSchema.parse({ id: "root", extra: true }), { id: "root", extra: true });
  assert.equal(
    ObjectsSchema.getFallbackTreeSchema.safeParse({ id: "root", child: { id: "child", extra: true } }).success,
    false,
  );
  assert.match(await readFile(path.join(output, "components.ts"), "utf8"), /z\.core\.\$strict/);
  await assertTypeChecks(
    output,
    `
import type { Tree } from "./index.js";
type Expect<T extends true> = T;
type Fields = Expect<string extends keyof NonNullable<Tree> ? false : true>;
type Child = Expect<NonNullable<Tree>["child"] extends Tree | undefined ? true : false>;
`,
  );
});

test("strict allOf fallbacks keep nested objects strict and report the location", async (context) => {
  const output = await workspace(context);
  let stderr = "";
  const code = await runCli(["generate", strictInput, "--strict-objects", "--path", "/fallback", "-o", output], {
    stdout: { write() {} },
    stderr: {
      write(message) {
        stderr += message;
      },
    },
  });
  assert.equal(code, 0, stderr);
  const { ObjectsSchema } = await jiti.import(path.join(output, "index.ts"));
  const valid = { extra: true, data: [{ id: "known" }] };
  assert.deepEqual(ObjectsSchema.getFallbackSchema.parse(valid), valid);
  assert.equal(ObjectsSchema.getFallbackSchema.safeParse({ data: [{ id: "known", extra: true }] }).success, false);
  assert.match(stderr, /Warning: GET \/fallback response 200 .*allOf.*intersection/i);
});

test("config and CLI set strict objects independently of lenient operation filtering", async (context) => {
  const directory = await workspace(context);
  const run = async (name, objects, flags = []) => {
    const config = path.join(directory, `${name}.config.ts`);
    const output = path.join(directory, name);
    await writeFile(config, `export default ${JSON.stringify({ input: strictInput, objects })}`);
    let error = "";
    const code = await runCli(["generate", "-c", config, "-o", output, ...flags], {
      stdout: { write() {} },
      stderr: {
        write(message) {
          error += message;
        },
      },
    });
    return { code, error, output, config };
  };

  for (const result of [await run("config", "strict"), await run("flag", "loose", ["--strict-objects", "--lenient"])]) {
    assert.equal(result.code, 0, result.error);
    const { ObjectsSchema } = await jiti.import(path.join(result.output, "index.ts"));
    assert.equal(ObjectsSchema.getPageFormSchema.safeParse({ id: "item", extra: true }).success, false);
  }
  const invalid = await run("invalid", "other");
  assert.equal(invalid.code, 1);
  assert.ok(invalid.error.includes(invalid.config));
  assert.match(invalid.error, /objects.*loose.*strict/);
});

function transport(status, body, contentType = "application/json") {
  return {
    send: async ({ url }) => ({
      status,
      url,
      headers: { "Content-Type": contentType },
      body: new TextEncoder().encode(body),
    }),
  };
}

test("generated clients select exact, range and default JSON error schemas", async (context) => {
  const directory = await workspace(context);
  const output = path.join(directory, "api");
  await generate({ input: fixture("error-responses.yaml"), output });
  const { createApiClient, DevicesSchema } = await jiti.import(path.join(output, "index.ts"));
  assert.deepEqual(Object.keys(DevicesSchema.getDeviceErrorSchemas), ["404", "4XX", "5XX", "default"]);
  assert.ok(!("getStatusErrorSchemas" in DevicesSchema));

  await assertTypeChecks(
    directory,
    `
import type { DevicesSchema } from "./api/index.js";
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Expect<T extends true> = T;
type ErrorKinds = Expect<Equal<DevicesSchema.GetDeviceErrorBody["kind"], "missing" | "gone" | "client" | "server" | "other">>;
type Success = Expect<Equal<DevicesSchema.GetDeviceResponse, string>>;
`,
  );
  const options = { baseURL: "https://example.test" };
  const client = (status, body, media, validateErrorResponses) =>
    createApiClient(transport(status, body, media), { ...options, validateErrorResponses }).devices;
  for (const [status, kind, wrong] of [
    [404, "missing", "client"],
    [401, "client", "other"],
    [502, "server", "other"],
    [302, "other", "missing"],
  ]) {
    await assert.rejects(client(status, JSON.stringify({ kind }), "application/problem+json").getDevice(), (error) => {
      assert.ok(error instanceof ApiHttpError);
      assert.equal(error.status, status);
      assert.deepEqual(error.body, { kind });
      return true;
    });
    await assert.rejects(client(status, JSON.stringify({ kind: wrong })).getDevice(), (error) => {
      assert.ok(error instanceof ResponseValidationError);
      assert.match(error.message, /error response.*documented schema/i);
      assert.equal(error.status, status);
      assert.equal(error.url, "https://example.test/device");
      assert.deepEqual(error.body, { kind: wrong });
      const [issue] = error.issues;
      if (status === 404) {
        assert.equal(issue.code, "invalid_union");
        assert.ok(issue.errors.every((branch) => branch[0].path[0] === "kind"));
      } else {
        assert.equal(issue.path[0], "kind");
      }
      assert.ok(error.cause instanceof Error);
      return true;
    });
  }
  for (const [body, media] of [
    ['{"kind":"missing"}', "text/plain"],
    ["", "application/json"],
    ["not-json", "application/json"],
  ]) {
    await assert.rejects(client(404, body, media).getDevice(), ResponseValidationError);
  }
  await assert.rejects(client(404, '{"kind":"wrong"}', "application/json", false).getDevice(), ApiHttpError);
  await assert.rejects(client(418, "plain text", "text/plain").getStatus(), {
    name: "ApiHttpError",
    body: "plain text",
  });
  await assert.rejects(client(403, '{"kind":"unexpected"}').getStatus(), {
    name: "ApiHttpError",
    body: { kind: "unexpected" },
  });
  await assert.rejects(client(404, '{"kind":"gone"}').getDevice(), { name: "ApiHttpError", body: { kind: "gone" } });
  await assert.rejects(client(409, '{"message":"duplicate","cause":{"message":"root"}}').getRecursive(), {
    name: "ApiHttpError",
    body: { message: "duplicate", cause: { message: "root" } },
  });
  await assert.rejects(
    client(409, '{"message":"duplicate","cause":{"message":2}}').getRecursive(),
    ResponseValidationError,
  );
  await assert.rejects(client(413, '"too large"').getRecursive(), { name: "ApiHttpError", body: "too large" });
  assert.equal(await client(200, '"ready"').getDevice(), "ready");
});

test("unsupported error statuses leave the operation and its other error schemas usable", async (context) => {
  const directory = await workspace(context);
  const doc = parse(await readFile(fixture("error-responses.yaml"), "utf8"));
  doc.openapi = "3.1.0";
  doc.components.schemas.BadCycle = { type: "array", items: { $ref: "#/components/schemas/BadCycle" } };
  const responses = doc.paths["/status"].get.responses;
  responses["404"] = {
    description: "Unsupported schema",
    content: {
      "application/json": { schema: { not: { type: "string" } } },
      "application/problem+json": { schema: { type: "integer" } },
    },
  };
  for (const [status, schema] of [
    [405, true],
    [406, false],
  ]) {
    responses[status] = { description: "Boolean schema", content: { "application/json": { schema } } };
  }
  responses["409"] = {
    description: "Unsupported component",
    content: { "application/json": { schema: { $ref: "#/components/schemas/BadCycle" } } },
  };
  responses["500"] = {
    description: "Valid schema",
    content: { "application/json": { schema: { type: "string" } } },
  };
  responses["4XX"] = {
    description: "Valid client-error range",
    content: { "application/json": { schema: { type: "integer" } } },
  };
  responses["5XX"] = {
    description: "Unsupported server-error range",
    content: { "application/json": { schema: { not: { type: "string" } } } },
  };
  responses.default = {
    description: "Valid default",
    content: { "application/json": { schema: { type: "boolean" } } },
  };
  doc.paths["/status-only"] = {
    get: {
      tags: ["devices"],
      operationId: "getStatusOnly",
      responses: { 204: responses["204"], 404: responses["404"] },
    },
  };
  const input = path.join(directory, "input.json");
  await writeFile(input, JSON.stringify(doc));

  for (const strict of [true, false]) {
    const output = path.join(directory, String(strict));
    const result = await generate({ input, output, strict });
    assert.equal(result.operationCount, 4);
    assert.deepEqual(result.skipped, []);
    const { createApiClient, DevicesSchema } = await jiti.import(path.join(output, "index.ts"));
    assert.deepEqual(Object.keys(DevicesSchema.getStatusErrorSchemas), ["500", "4XX", "default"]);
    assert.ok(!("getStatusOnlyErrorSchemas" in DevicesSchema));
    const components = await readFile(path.join(output, "components.ts"), "utf8");
    assert.doesNotMatch(components, /BadCycleSchema/);
    const client = createApiClient(transport(404, '{"legacy":true}'), { baseURL: "https://example.test" });
    await assert.rejects(client.devices.getStatus(), { name: "ApiHttpError", body: { legacy: true } });
    await assert.rejects(client.devices.getStatusOnly(), { name: "ApiHttpError", body: { legacy: true } });
    for (const status of [405, 406]) {
      const booleanError = createApiClient(transport(status, '"legacy"'), { baseURL: "https://example.test" });
      await assert.rejects(booleanError.devices.getStatus(), { name: "ApiHttpError", body: "legacy" });
    }
    const serverError = createApiClient(transport(503, '"legacy"'), { baseURL: "https://example.test" });
    await assert.rejects(serverError.devices.getStatus(), { name: "ApiHttpError", body: "legacy" });
    const exactError = createApiClient(transport(500, "false"), { baseURL: "https://example.test" });
    await assert.rejects(exactError.devices.getStatus(), ResponseValidationError);
  }
});

test("validated API errors carry the schema's parsed output", async () => {
  const api = new ActionBase(transport(400, '{"code":"  INVALID "}'), { baseURL: "https://example.test" });
  await assert.rejects(
    api.get("/device", {
      errorSchemas: { 400: z.object({ code: z.string().trim() }) },
    }),
    { name: "ApiHttpError", code: "INVALID", body: { code: "INVALID" } },
  );
});
