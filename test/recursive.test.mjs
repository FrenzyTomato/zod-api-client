import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { generate } = await jiti.import("../src/generator/index.ts");
const { runCli } = await jiti.import("../src/cli/run.ts");
const testDir = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => path.join(testDir, "fixtures", name);
const tsc = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));

const workspace = async (context) => {
  const directory = await mkdtemp(path.join(testDir, ".generated-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

const cases = [
  {
    fixture: "recursive-node.json",
    flags: ["--path", "/tree", "--lenient"],
    imports: "Node2Schema, NodeSchema, type Node2",
    check: `
type Expected = { label: string; children: Expected[]; parent?: Expected | string | null | undefined };
type Inferred = z.infer<typeof Node2Schema>;
type Check = Expect<Equal<Inferred, Expected>>;
type Exported = Expect<Equal<Node2, Inferred>>;
assert.equal(NodeSchema.treeFormSchema, Node2Schema);
assert.equal(NodeSchema.treeSchema.shape.root, Node2Schema);
const nested = { label: "a", children: [{ label: "b", children: [], parent: null }] };
assert.deepEqual(NodeSchema.treeSchema.parse({ root: nested }), { root: nested });
assert.equal(Node2Schema.safeParse({ label: "a", children: [{ label: 5, children: [] }] }).success, false);
assert.equal(Node2Schema.safeParse({ label: "a", children: [], extra: true }).success, false);
`,
  },
  {
    fixture: "recursive-membership.json",
    imports: "UserSchema, UserMembershipSchema, DefaultSchema",
    check: `
type Expected = { id: string; memberships: Membership[] } | null;
type Membership = { role: string; user?: Expected | undefined };
type Check = Expect<Equal<z.infer<typeof UserSchema>, Expected>>;
type MemberCheck = Expect<Equal<z.infer<typeof UserMembershipSchema>, Membership>>;
assert.equal(DefaultSchema.getUserSchema, UserSchema);
const nested = { id: "1", memberships: [{ role: "owner", user: { id: "2", memberships: [] } }] };
assert.deepEqual(UserSchema.parse(nested), nested);
assert.equal(UserSchema.parse(null), null);
assert.equal(UserSchema.safeParse({ id: "1", memberships: [{ role: "owner", user: { id: 2, memberships: [] } }] }).success, false);
`,
  },
  {
    fixture: "recursive-enterprise.json",
    imports: "EnterpriseSchema, UserSchema, UserMembershipSchema",
    check: `
type Enterprise = { users: User[] };
type User = { memberships: Membership[] };
type Membership = { id: number; enterprise?: Enterprise | undefined };
type Check = Expect<Equal<z.infer<typeof EnterpriseSchema>, Enterprise>>;
type UserCheck = Expect<Equal<z.infer<typeof UserSchema>, User>>;
type MemberCheck = Expect<Equal<z.infer<typeof UserMembershipSchema>, Membership>>;
const nested = { users: [{ memberships: [{ id: 1, enterprise: { users: [] } }] }] };
assert.deepEqual(EnterpriseSchema.parse(nested), nested);
assert.equal(EnterpriseSchema.safeParse({ users: [{ memberships: [{ id: 1, enterprise: { users: [{ memberships: [{ id: "bad" }] }] } }] }] }).success, false);
`,
  },
  {
    fixture: "recursive-swagger2.json",
    imports: "DeviceSchema",
    check: `
type Device = { id: number; parent?: Device | undefined };
type Check = Expect<Equal<z.infer<typeof DeviceSchema>, Device>>;
const nested = { id: 1, parent: { id: 2 } };
assert.deepEqual(DeviceSchema.parse(nested), nested);
assert.equal(DeviceSchema.safeParse({ id: 1, parent: { id: "bad" } }).success, false);
`,
  },
  {
    fixture: "recursive-openapi31.json",
    imports: "SiteSchema",
    check: `
type Site = { name: string; sites: Site[] } | null;
type Check = Expect<Equal<z.infer<typeof SiteSchema>, Site>>;
const nested = { name: "root", sites: [{ name: "child", sites: [null] }] };
assert.deepEqual(SiteSchema.parse(nested), nested);
assert.equal(SiteSchema.safeParse({ name: "root", sites: [{ name: 1, sites: [] }] }).success, false);
`,
  },
  {
    name: "OpenAPI 3.1 recursive reference with a sibling constraint",
    fixture: "recursive-openapi31.json",
    edit(doc) {
      const { Site } = doc.components.schemas;
      Site.type = "object";
      Site.properties.sites.items.minProperties = 3;
      Site.properties.note = { type: "string" };
    },
    imports: "SiteSchema",
    check: `
type Site = z.infer<typeof SiteSchema>;
type Check = Expect<Equal<Site["sites"][number]["name"], string>>;
const nested = { name: "root", sites: [{ name: "child", sites: [], note: "here" }] };
assert.deepEqual(SiteSchema.parse(nested), nested);
assert.equal(SiteSchema.safeParse({ name: "root", sites: [{ name: "child", sites: [] }] }).success, false);
`,
  },
  {
    name: "allOf with a directly referenced cyclic object",
    fixture: "recursive-membership.json",
    edit(doc) {
      doc.components.schemas.User.allOf[1] = { $ref: "#/components/schemas/UserMembership" };
      doc.components.schemas.User.allOf.push({ description: "No additional constraints" });
    },
    imports: "UserSchema, UserMembershipSchema",
    check: `
type User = { id: string; role: string; user?: User | undefined } | null;
type Membership = { role: string; user?: User | undefined };
type Check = Expect<Equal<z.infer<typeof UserSchema>, User>>;
type MembershipCheck = Expect<Equal<z.infer<typeof UserMembershipSchema>, Membership>>;
const nested = { id: "1", role: "admin", user: { id: "2", role: "member" } };
assert.deepEqual(UserSchema.parse(nested), nested);
assert.equal(UserSchema.safeParse({ ...nested, user: { id: "2", role: 123 } }).success, false);
`,
  },
  ...[false, true].map((allStrict) => ({
    name: `allOf additional properties with ${allStrict ? "all strict" : "strict and loose"} members`,
    fixture: "recursive-membership.json",
    edit(doc) {
      const strict = {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: { id: { type: "string" }, next: { $ref: "#/components/schemas/User" } },
      };
      const extra = { type: "object", additionalProperties: !allStrict, properties: { code: { type: "string" } } };
      doc.components.schemas.User = { allOf: [strict, extra] };
      const flat = { ...strict, properties: { id: { type: "string" }, next: { type: "object" } } };
      const operation = structuredClone(doc.paths["/users"].get);
      operation.operationId = "getFlat";
      operation.responses[200].content["application/json"].schema = { allOf: [flat, extra] };
      doc.paths["/flat"] = { get: operation };
    },
    imports: "UserSchema, DefaultSchema",
    check: `
type User = z.infer<typeof UserSchema>;
type Check = Expect<Equal<NonNullable<User["next"]>["id"], string>>;
const allowed = { id: "root", code: "ok", next: { id: "child", code: "ok" } };
assert.deepEqual(UserSchema.parse(allowed), allowed);
assert.deepEqual(DefaultSchema.getFlatSchema.parse(allowed), allowed);
const extra = { ...allowed, extra: true };
assert.equal(UserSchema.safeParse(extra).success, ${!allStrict});
assert.equal(DefaultSchema.getFlatSchema.safeParse(extra).success, ${!allStrict});
assert.equal(UserSchema.safeParse({ id: "root", next: { id: "child", extra: true } }).success, ${!allStrict});
`,
  })),
  {
    name: "recursion through a nested JSON Pointer",
    fixture: "recursive-node.json",
    edit(doc) {
      const { Node, Wrapper } = doc.components.schemas;
      Wrapper.properties.root = {
        type: "object",
        required: ["node"],
        properties: { node: { $ref: "#/components/schemas/Node" } },
      };
      Node.properties.children.items = { $ref: "#/components/schemas/Wrapper/properties/root" };
    },
    imports: "Node2Schema",
    check: `
type Inferred = z.infer<typeof Node2Schema>;
type Nested = Expect<Equal<Inferred["children"][number]["node"], Inferred>>;
const nested = { label: "a", children: [{ node: { label: "b", children: [] } }] };
assert.deepEqual(Node2Schema.parse(nested), nested);
assert.equal(Node2Schema.safeParse({ label: "a", children: [{ node: { label: 5, children: [] } }] }).success, false);
`,
  },
  {
    name: "nested recursive getter on an object with a catchall",
    fixture: "recursive-node.json",
    edit(doc) {
      doc.components.schemas.Node.properties.meta = {
        type: "object",
        additionalProperties: { type: "string" },
        properties: { n: { $ref: "#/components/schemas/Node" } },
      };
    },
    imports: "Node2Schema",
    check: `
type Node = z.infer<typeof Node2Schema>;
type Link = Expect<Equal<NonNullable<Node["meta"]>["n"], Node | undefined>>;
type Extra = Expect<Equal<NonNullable<Node["meta"]>["other"], string>>;
const nested = { label: "root", children: [], meta: { other: "ok", n: { label: "child", children: [] } } };
assert.deepEqual(Node2Schema.parse(nested), nested);
assert.equal(Node2Schema.safeParse({ ...nested, meta: { other: 123 } }).success, false);
assert.equal(Node2Schema.safeParse({ ...nested, meta: { n: { label: 123, children: [] } } }).success, false);
`,
  },
  {
    name: "recursive getter on an object with a catchall and a property bound",
    fixture: "recursive-swagger2.json",
    edit(doc) {
      doc.definitions.Device.additionalProperties = { type: "integer" };
      doc.definitions.Device.minProperties = 1;
    },
    imports: "DeviceSchema",
    check: `
type Device = z.infer<typeof DeviceSchema>;
type Check = Expect<Equal<NonNullable<Device["parent"]>["id"], number>>;
type ExtraCheck = Expect<Equal<Device["other"], number>>;
const nested = { id: 1, parent: { id: 2, other: 3 } };
assert.deepEqual(DeviceSchema.parse(nested), nested);
assert.equal(DeviceSchema.safeParse({ id: 1, parent: { id: 2, other: "bad" } }).success, false);
`,
  },
];

for (const entry of cases) {
  test(`generates, type-checks and parses ${entry.name ?? entry.fixture}`, async (context) => {
    const directory = await workspace(context);
    const output = path.join(directory, "api");
    let error = "";
    let input = fixture(entry.fixture);
    if (entry.edit) {
      const doc = JSON.parse(await readFile(input, "utf8"));
      entry.edit(doc);
      input = path.join(directory, "input.json");
      await writeFile(input, JSON.stringify(doc));
    }
    const exit = await runCli(["generate", input, "-o", output, ...(entry.flags ?? [])], {
      stdout: { write() {} },
      stderr: {
        write(chunk) {
          error += chunk;
        },
      },
    });
    assert.equal(exit, 0, error);
    const components = await readFile(path.join(output, "components.ts"), "utf8");
    assert.match(components, /get \w+\(/);
    assert.doesNotMatch(components, /z\.lazy\(|(?:Label|Wrapper|Identity)Schema/);
    const checker = path.join(directory, "check.ts");
    await writeFile(
      checker,
      `
import assert from "node:assert/strict";
import type { z } from "zod";
import { ${entry.imports} } from "./api/index.js";
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Expect<T extends true> = T;
${entry.check}
`,
    );
    const result = spawnSync(
      process.execPath,
      [tsc, "--noEmit", "--strict", "--skipLibCheck", "--target", "ES2022", "--module", "NodeNext", checker],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
    await jiti.import(checker);
  });
}

test("reports the cycle path for unsupported circular allOf", async (context) => {
  const directory = await workspace(context);
  const input = path.join(directory, "bad.json");
  const doc = JSON.parse(await readFile(fixture("recursive-membership.json"), "utf8"));
  doc.components.schemas.User.allOf.push({ type: "string" });
  await writeFile(input, JSON.stringify(doc));
  await assert.rejects(generate({ input, output: path.join(directory, "api") }), /User.*UserMembership -> User.*allOf/);
});

test("reports the cycle path when no edge can be deferred by a getter", async (context) => {
  const directory = await workspace(context);
  const input = path.join(directory, "bad.json");
  const doc = JSON.parse(await readFile(fixture("recursive-membership.json"), "utf8"));
  doc.components.schemas.User = { type: "array", items: { $ref: "#/components/schemas/UserMembership" } };
  doc.components.schemas.UserMembership = { type: "array", items: { $ref: "#/components/schemas/User" } };
  await writeFile(input, JSON.stringify(doc));
  await assert.rejects(
    generate({ input, output: path.join(directory, "api") }),
    /User -> UserMembership -> User.*object property/,
  );
});

test("reports a pointer path for a recursive inline schema", async (context) => {
  const directory = await workspace(context);
  const input = path.join(directory, "bad.json");
  const doc = JSON.parse(await readFile(fixture("recursive-node.json"), "utf8"));
  const pointer = "#/paths/~1tree/post/requestBody/content/application~1json/schema";
  doc.paths["/tree"].post.requestBody.content["application/json"].schema = {
    type: "array",
    items: { $ref: pointer },
  };
  await writeFile(input, JSON.stringify(doc));
  await assert.rejects(generate({ input, output: path.join(directory, "api") }), (error) =>
    error.message.includes(`${pointer} -> ${pointer}`),
  );
});

test("reports a cyclic binary multipart schema before emitting the wrong type", async (context) => {
  const directory = await workspace(context);
  const input = path.join(directory, "multipart.json");
  const doc = JSON.parse(await readFile(fixture("recursive-node.json"), "utf8"));
  const request = doc.paths["/tree"].post.requestBody;
  request.content = { "multipart/form-data": request.content["application/json"] };
  doc.components.schemas.Node.properties.upload = { type: "string", format: "binary" };
  await writeFile(input, JSON.stringify(doc));
  await assert.rejects(
    generate({ input, output: path.join(directory, "api") }),
    /Node -> Node.*binary multipart fields/,
  );
});

test("lenient generation skips each endpoint with an unsupported recursive schema", async (context) => {
  const directory = await workspace(context);
  const input = path.join(directory, "mixed.json");
  const doc = JSON.parse(await readFile(fixture("recursive-node.json"), "utf8"));
  const { schemas } = doc.components;
  const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
  const response = (schema) => ({ 200: { description: "OK", content: { "application/json": { schema } } } });
  schemas.Node.properties.upload = { type: "string", format: "binary" };
  schemas.BadAllOf = { allOf: [{ type: "object", properties: { next: ref("BadAllOf") } }, { type: "number" }] };
  schemas.BadArray = { type: "array", items: ref("BadArray") };
  doc.paths["/all-of"] = { get: { responses: response(ref("BadAllOf")) } };
  doc.paths["/array"] = { get: { responses: response(ref("BadArray")) } };
  doc.paths["/multipart"] = {
    post: {
      requestBody: { content: { "multipart/form-data": { schema: ref("Node") } } },
      responses: { 204: { description: "No content" } },
    },
  };
  doc.paths["/health"] = { get: { responses: response({ type: "boolean" }) } };
  await writeFile(input, JSON.stringify(doc));

  const output = path.join(directory, "api");
  const result = await generate({ input, output, strict: false });
  assert.equal(result.operationCount, 2);
  assert.deepEqual(
    result.skipped.map(({ operation }) => operation),
    ["GET /all-of", "GET /array", "POST /multipart"],
  );
  assert.match(result.skipped[0].reason, /BadAllOf -> BadAllOf.*allOf/);
  assert.match(result.skipped[1].reason, /BadArray -> BadArray.*object property/);
  assert.match(result.skipped[2].reason, /Node -> Node.*binary multipart/);
  const components = await readFile(path.join(output, "components.ts"), "utf8");
  assert.match(components, /export const Node2Schema/);
  assert.doesNotMatch(components, /BadAllOf|BadArray/);

  const selected = await generate({ input, output, paths: ["/health"] });
  assert.equal(selected.operationCount, 1);
  assert.ok(!selected.files.includes("components.ts"));
  assert.doesNotMatch(await readFile(path.join(output, "index.ts"), "utf8"), /components/);
  await assert.rejects(readFile(path.join(output, "components.ts")), { code: "ENOENT" });

  const skipped = await generate({ input, output, paths: ["/array"], strict: false });
  assert.equal(skipped.operationCount, 0);
  assert.equal(skipped.skipped[0].operation, "GET /array");
  assert.ok(!skipped.files.includes("components.ts"));
});

test("keeps recursive component exports stable when filtering paths with colliding component names", async (context) => {
  const directory = await workspace(context);
  const input = fixture("recursive-export-names.json");
  const upper = { upper: "root", next: { upper: "child" } };
  const lower = { lower: 1, next: { lower: 2 } };

  const full = path.join(directory, "full");
  await generate({ input, output: full });
  const { ItemSchema, Item2Schema } = await jiti.import(path.join(full, "components.ts"));
  assert.deepEqual(ItemSchema.parse(upper), upper);
  assert.deepEqual(Item2Schema.parse(lower), lower);

  for (const [route, name, sample] of [
    ["/a", "ItemSchema", upper],
    ["/b", "Item2Schema", lower],
  ]) {
    const output = path.join(directory, route.slice(1));
    await generate({ input, output, paths: [route] });
    const schemas = await jiti.import(path.join(output, "components.ts"));
    assert.deepEqual(Object.keys(schemas), [name]);
    assert.deepEqual(schemas[name].parse(sample), sample);
  }
});

test("reserves unselected client names for recursive component exports", async (context) => {
  const directory = await workspace(context);
  const input = fixture("recursive-export-names.json");
  const sample = { capacity: 2, next: { capacity: 3 } };

  const full = path.join(directory, "full");
  await generate({ input, output: full });
  const { ShelfSchema, Shelf2Schema } = await jiti.import(path.join(full, "index.ts"));
  assert.ok(ShelfSchema.getUpperSchema);
  assert.deepEqual(Shelf2Schema.parse(sample), sample);

  const selected = path.join(directory, "selected");
  await generate({ input, output: selected, paths: ["/c"], strict: false });
  const schemas = await jiti.import(path.join(selected, "index.ts"));
  assert.ok(!("ShelfSchema" in schemas));
  assert.deepEqual(schemas.Shelf2Schema.parse(sample), sample);

  const doc = JSON.parse(await readFile(input, "utf8"));
  doc.paths["/a"].get.parameters = [{ name: "filter", in: "query", style: "deepObject", schema: { type: "string" } }];
  const lenientInput = path.join(directory, "lenient.json");
  const lenientOutput = path.join(directory, "lenient");
  await writeFile(lenientInput, JSON.stringify(doc));
  const result = await generate({ input: lenientInput, output: lenientOutput, strict: false });
  assert.deepEqual(
    result.skipped.map(({ operation }) => operation),
    ["GET /a"],
  );
  const lenientSchemas = await jiti.import(path.join(lenientOutput, "index.ts"));
  assert.ok(!("ShelfSchema" in lenientSchemas));
  assert.deepEqual(lenientSchemas.Shelf2Schema.parse(sample), sample);
});

// Digests include the bytes and paths of every output file from the previous generator.
const baselines = {
  "capture.har": "279b5d03bbea983a0d666053503a75c99f8b2072739a51e844b6eecc27b1d182",
  "openapi30.yaml": "6f872629a2a1dfcd202b5493c539f367863d8eb9e67f57923b8aca2c5de5eef5",
  "openapi31.json": "39ba7b17e3b17ecbc645ab6825b69d3a4990aaa50f6ebfa48cb038ce9e45fdff",
  "recursive-export-names.json": "47f2512efa1becd65cf5f4e037fa2bc934f278da8557068d54a1a8ba116afecd",
  "postman.json": "e9e4d1a0732da96f83c3eb844fb9a25ed00e3bb60f5113e0c8cf525c8ecb2831",
  "swagger2.json": "ec33ca02393ee21575e2084b699bb3c45491012dce8992e333c9aefd73a09a53",
};

for (const [name, baseline] of Object.entries(baselines)) {
  test(`keeps byte-identical output for ${name}`, async (context) => {
    const output = await workspace(context);
    const options = name === "capture.har" ? { har: { hosts: ["api.example.com"] } } : {};
    const { files } = await generate({ input: fixture(name), output, ...options });
    const hash = createHash("sha256");
    for (const file of [".zod-api-client.json", ...files]) {
      hash
        .update(file + "\0")
        .update(await readFile(path.join(output, file)))
        .update("\0");
    }
    assert.equal(hash.digest("hex"), baseline);
  });
}
