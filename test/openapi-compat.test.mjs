import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { ActionBase } from "zod-api-client/runtime";
import { parse } from "yaml";

const jiti = createJiti(import.meta.url);
const { generate } = await jiti.import("../src/generator/index.ts");
const testDir = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => path.join(testDir, "fixtures", name);

const workspace = async (context) => {
  const directory = await mkdtemp(path.join(testDir, ".generated-"));
  context.after(() => rm(directory, { force: true, recursive: true }));
  return directory;
};

const recorder = () => {
  const urls = [];
  return {
    urls,
    send: async ({ url }) => {
      urls.push(url);
      return { status: 204, url, headers: {}, body: new Uint8Array() };
    },
  };
};

test("single-member allOf wrappers with annotations render as their member in both object modes", async (context) => {
  const directory = await workspace(context);
  for (const objects of ["loose", "strict"]) {
    const output = path.join(directory, objects);
    const result = await generate({ input: fixture("allof-wrappers.json"), output, objects });
    assert.equal(result.operationCount, 2);
    assert.deepEqual(result.skipped, []);
    assert.equal(result.warnings, undefined);
    const { Device2Schema, DeviceSchema } = await jiti.import(path.join(output, "index.ts"));
    const device = { id: "a", backhaulDevice: { id: "b", backhaulDevice: { id: "c" } }, parent: null };
    assert.deepEqual(Device2Schema.parse(device), device);
    assert.equal(DeviceSchema.getDeviceSchema, Device2Schema);
    assert.deepEqual(Device2Schema.parse({ id: "a", parent: { id: "b", parent: null } }), { id: "a", parent: { id: "b", parent: null } });
    assert.equal(Device2Schema.safeParse({ id: "a", backhaulDevice: { id: 1 } }).success, false);
    const nestedExtra = Device2Schema.safeParse({ id: "a", backhaulDevice: { id: "b", extra: true } }).success;
    assert.equal(nestedExtra, objects === "loose");

    const report = { status: "online", previous: null, owner: { id: "o" } };
    assert.deepEqual(DeviceSchema.reportStatusSchema.parse(report), report);
    assert.deepEqual(DeviceSchema.reportStatusFormSchema.parse(report), report);
    assert.equal(DeviceSchema.reportStatusSchema.safeParse({ status: "unknown" }).success, false);
    assert.equal(DeviceSchema.reportStatusSchema.safeParse({ previous: "unknown" }).success, false);
    assert.equal(DeviceSchema.reportStatusSchema.safeParse({ status: null }).success, false);
    assert.equal(DeviceSchema.reportStatusQuerySchema.safeParse({ status: "unknown" }).success, false);
    assert.equal(DeviceSchema.reportStatusErrorSchemas["404"].safeParse("unknown").success, false);
    assert.equal(DeviceSchema.reportStatusErrorSchemas["404"].parse("offline"), "offline");
    // A non-annotation sibling keeps the allOf handling, which applies `required` to the member.
    assert.equal(DeviceSchema.reportStatusSchema.safeParse({ owner: { name: "n" } }).success, false);
    const ownerExtra = DeviceSchema.reportStatusSchema.safeParse({ owner: { id: "o", extra: true } }).success;
    assert.equal(ownerExtra, objects === "loose");
  }
});

test("a strict allOf merge references a component already being rendered instead of inlining it", async (context) => {
  const directory = await workspace(context);
  const doc = JSON.parse(await readFile(fixture("allof-wrappers.json"), "utf8"));
  doc.components.schemas.Device.properties.peer = {
    allOf: [{ $ref: "#/components/schemas/Device" }, { type: "object", properties: { rank: { type: "integer" } } }],
  };
  const input = path.join(directory, "input.json");
  await writeFile(input, JSON.stringify(doc));
  const output = path.join(directory, "api");
  const result = await generate({ input, output, objects: "strict" });
  assert.ok(result.warnings?.some((warning) => warning.includes("properties.peer")));
  const { Device2Schema } = await jiti.import(path.join(output, "index.ts"));
  assert.deepEqual(Device2Schema.parse({ peer: { id: "p", rank: 1 } }), { peer: { id: "p", rank: 1 } });
  assert.equal(Device2Schema.safeParse({ peer: { id: "p", peer: { id: 1 } } }).success, false);
});

test("lenient mode skips operations whose schemas cannot be rendered", async (context) => {
  const directory = await workspace(context);
  for (const objects of ["loose", "strict"]) {
    const output = path.join(directory, objects);
    const result = await generate({ input: fixture("file-type.yaml"), output, strict: false, objects });
    assert.equal(result.operationCount, 1);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0].operation, "POST /upload");
    assert.match(result.skipped[0].reason, /request body\.properties\.file: unsupported schema type file/);
    const { FilesSchema } = await jiti.import(path.join(output, "index.ts"));
    assert.equal(FilesSchema.getStatusSchema.parse("ok"), "ok");
    assert.ok(!("getStatusErrorSchemas" in FilesSchema));
  }
  await assert.rejects(
    generate({ input: fixture("file-type.yaml"), output: path.join(directory, "strict-run") }),
    { message: "POST /upload request body.properties.file: unsupported schema type file" },
  );
});

test("Swagger 2 file fields become binary multipart fields", async (context) => {
  const output = await workspace(context);
  const result = await generate({ input: fixture("file-type-swagger2.json"), output });
  assert.equal(result.operationCount, 1);
  const schemas = await readFile(path.join(output, "schemas", "files.ts"), "utf8");
  assert.match(schemas, /attachments: z\.array\(z\.custom<UploadFile>\(\)\)\.optional\(\)/);
});

test("the runtime serializes each OpenAPI 3.0 query style", async () => {
  const transport = recorder();
  const api = new ActionBase(transport, { baseURL: "https://example.test" });
  const send = (params, querySerialization) => api.get("/q", { params, querySerialization });
  const form = { style: "form", explode: false };
  await send({ name: ["a,b", "c d", "e|f"] });
  await send({ name: ["a,b", "c d", "e|f"] }, { name: form });
  await send({ name: { k1: "v,1", "k 2": 2, skipped: undefined } }, { name: form });
  await send({ name: ["a b", "c,d", "e|f"] }, { name: { style: "spaceDelimited", explode: false } });
  await send({ name: ["a|b", "c d", "e,f"] }, { name: { style: "pipeDelimited", explode: false } });
  await send({ name: "a|b c", other: ["x"] }, { name: { style: "pipeDelimited", explode: false }, other: form });
  await send({ name: [] }, { name: form });
  assert.deepEqual(transport.urls, [
    "https://example.test/q?name=a%2Cb&name=c+d&name=e%7Cf",
    "https://example.test/q?name=a%2Cb,c+d,e%7Cf",
    "https://example.test/q?name=k1,v%2C1,k+2,2",
    "https://example.test/q?name=a+b%20c%2Cd%20e%7Cf",
    "https://example.test/q?name=a%7Cb|c+d|e%2Cf",
    "https://example.test/q?name=a%7Cb+c&other=x",
    "https://example.test/q",
  ]);
  await assert.rejects(send({ name: { k: "v" } }, { name: { style: "pipeDelimited", explode: false } }), {
    name: "TypeError",
    message: "Query parameter name cannot serialize an object with style pipeDelimited",
  });
});

test("generated clients pass non-default query styles and reject unsupported ones", async (context) => {
  const directory = await workspace(context);
  const output = path.join(directory, "lenient");
  const result = await generate({ input: fixture("query-styles.yaml"), output, strict: false });
  assert.equal(result.operationCount, 2);
  assert.deepEqual(result.skipped, [
    { operation: "GET /deep", reason: "GET /deep: object parameter filter in query is not supported" },
    {
      operation: "GET /exploded-pipes",
      reason: "GET /exploded-pipes: parameter ids uses unsupported query style pipeDelimited with explode=true",
    },
    { operation: "GET /space-object", reason: "GET /space-object: object parameter color in query is not supported" },
    { operation: "GET /header-style", reason: "GET /header-style: parameter X-Ids uses unsupported header style form" },
  ]);
  const client = await readFile(path.join(output, "clients", "search.ts"), "utf8");
  assert.equal(client.match(/querySerialization/g).length, 1);

  const transport = recorder();
  const { createApiClient, SearchSchema } = await jiti.import(path.join(output, "index.ts"));
  const api = createApiClient(transport, { baseURL: "https://example.test", validateRequests: true });
  await api.search.search({
    query: {
      tags: ["a", "b,c"],
      color: { R: 100, G: "2|0" },
      words: ["x y", "z"],
      ids: ["1", "2"],
      repeated: ["r", "s"],
      single: "p|q",
    },
  });
  await api.search.plain({ query: { tags: ["a", "b"] } });
  assert.deepEqual(transport.urls, [
    "https://example.test/search?repeated=r&repeated=s&single=p%7Cq&tags=a,b%2Cc&color=R,100,G,2%7C0&words=x+y%20z&ids=1|2",
    "https://example.test/plain?tags=a&tags=b",
  ]);
  assert.equal(SearchSchema.searchQuerySchema.safeParse({ tags: "a,b" }).success, false);
  assert.equal(SearchSchema.searchQuerySchema.safeParse({ color: { R: "x" } }).success, false);

  await assert.rejects(
    generate({ input: fixture("query-styles.yaml"), output: path.join(directory, "strict") }),
    { message: "GET /deep: object parameter filter in query is not supported" },
  );
});

test("operations with only default query styles generate the same client as before", async (context) => {
  const directory = await workspace(context);
  const doc = parse(await readFile(fixture("query-styles.yaml"), "utf8"));
  doc.paths = { "/plain": doc.paths["/plain"] };
  const input = path.join(directory, "input.json");
  await writeFile(input, JSON.stringify(doc));
  const output = path.join(directory, "api");
  await generate({ input, output });
  const client = await readFile(path.join(output, "clients", "search.ts"), "utf8");
  assert.equal(
    client,
    `import { ActionBase } from "zod-api-client/runtime";
import { SearchSchema } from "../schemas/search.js";

export class Search extends ActionBase {
  public async plain(request?: SearchSchema.PlainRequestType): Promise<void> {
    if (request !== undefined) this.validateRequest(SearchSchema.plainRequestSchema, request);
    const $url = \`/plain\`;
    await this.get($url, { params: request?.query });
  }
}
`,
  );
});

test("strict allOf merges count the schema's own object shape", async (context) => {
  const directory = await workspace(context);
  const output = path.join(directory, "strict");
  const result = await generate({ input: fixture("strict-allof-own-shape.yaml"), output, objects: "strict" });
  assert.deepEqual(result.warnings, [
    "GET /conflict response 200 application/json: could not merge allOf. Using an intersection with loose member objects",
  ]);
  const { ShapesSchema } = await jiti.import(path.join(output, "index.ts"));
  assert.deepEqual(ShapesSchema.getOwnSchema.parse({ id: "a" }), { id: "a" });
  assert.equal(ShapesSchema.getOwnSchema.safeParse({ id: "a", extra: true }).success, false);
  assert.deepEqual(ShapesSchema.getEnumSchema.parse({ current: null, previous: "online" }), { current: null, previous: "online" });
  assert.equal(ShapesSchema.getEnumSchema.safeParse({ previous: "unknown" }).success, false);

  const loose = path.join(directory, "loose");
  const { files, warnings } = await generate({ input: fixture("strict-allof-own-shape.yaml"), output: loose });
  assert.equal(warnings, undefined);
  const hash = createHash("sha256");
  for (const file of [".zod-api-client.json", ...files]) {
    hash.update(file + "\0").update(await readFile(path.join(loose, file))).update("\0");
  }
  assert.equal(hash.digest("hex"), "2f405a1859277187fe8964a13952ddd813f9f3800ba52ac29885f44c77bf16b7");
});

test("object query parameters reject untyped additional properties", async (context) => {
  const directory = await workspace(context);
  const message = "GET /open: parameter filter uses unsupported complex object properties";
  await assert.rejects(generate({ input: fixture("query-object-additional.yaml"), output: path.join(directory, "strict") }), {
    message,
  });
  const result = await generate({ input: fixture("query-object-additional.yaml"), output: path.join(directory, "lenient"), strict: false });
  assert.equal(result.operationCount, 1);
  assert.deepEqual(result.skipped, [{ operation: "GET /open", reason: message }]);

  const transport = recorder();
  const api = new ActionBase(transport, { baseURL: "https://example.test" });
  const form = { style: "form", explode: false };
  for (const [key, item] of [["G", { nested: 1 }], ["B", [1, 2]]]) {
    await assert.rejects(api.get("/q", { params: { color: { R: 1, [key]: item } }, querySerialization: { color: form } }), (error) => {
      assert.ok(error instanceof TypeError);
      assert.match(error.message, new RegExp(`parameter color .*key ${key}\\b`));
      return true;
    });
  }
  for (const [style, item] of [["form", { nested: 1 }], ["pipeDelimited", ["b", "c"]]]) {
    const params = { ids: ["a", item] };
    await assert.rejects(api.get("/q", { params, querySerialization: { ids: { style, explode: false } } }), {
      name: "TypeError",
      message: "Query parameter ids cannot serialize the object or array item at index 1",
    });
  }
  assert.deepEqual(transport.urls, []);
  await api.get("/q", { params: { color: { R: 1, G: null, B: undefined } }, querySerialization: { color: form } });
  assert.deepEqual(transport.urls, ["https://example.test/q?color=R,1"]);
});
