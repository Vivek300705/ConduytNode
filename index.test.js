import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { Conduyt, KEYED, verifyWebhook } from "./index.js";

let server, conduyt, seen, answers;
before(async () => {
  server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    seen.push({ method: req.method, url: req.url, key: req.headers["idempotency-key"], auth: req.headers.authorization, body });
    const next = answers.shift() ?? { json: { data: {} } };
    if (next.drop) return req.socket.destroy();
    res.writeHead(next.status ?? 200, next.headers).end(next.text ?? JSON.stringify(next.json));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  conduyt = new Conduyt({ apiKey: "cdy_test", baseUrl: `http://127.0.0.1:${server.address().port}/api/v1` });
});
after(() => server.close());
beforeEach(() => ((seen = []), (answers = [])));
const refuse = (status, code, retryAfter = 0) => ({ status, headers: { "retry-after": String(retryAfter) }, json: { error: "no", code } });
const keys = () => seen.map((s) => s.key);

test("the path, the query, the token and the body are sent", async () => {
  await conduyt.patch("/deals/{id}", { params: { id: "a/b" }, query: { x: 1, y: undefined }, body: { title: "T" } });
  assert.deepEqual(seen[0], { method: "PATCH", url: "/api/v1/deals/a%2Fb?x=1", key: undefined, auth: "Bearer cdy_test", body: '{"title":"T"}' });
  await assert.rejects(conduyt.get("/deals/{id}", { params: { id: ".." } }), TypeError);
});

test("the list of operations with a key is the one in api.d.ts", () => {
  const api = readFileSync(new URL("api.d.ts", import.meta.url), "utf8").replace(/\/\*\*[^]*?\*\//g, "");
  const names = new Set([...api.slice(api.indexOf("interface operations")).matchAll(/^    (\w+|"[^"]+"): \{([^]*?)^    \};/gm)].filter((m) => m[2].includes('"Idempotency-Key"')).map((m) => m[1].replace(/"/g, "")));
  const found = [];
  for (const [, path, block] of api.slice(0, api.indexOf("interface operations")).matchAll(/^    "(\/[^"]*)": \{([^]*?)^    \};/gm))
    for (const [, method, name] of block.matchAll(/^        (\w+): operations\["([^"]+)"\]/gm)) if (names.has(name)) found.push(`${method.toUpperCase()} ${path}`);
  assert.deepEqual(found.sort(), [...KEYED].sort());
});

test("a lost answer is asked for again with the same key", async () => {
  answers = [{ drop: true }, refuse(409, "idempotency_in_progress"), { status: 201, json: { data: { id: "c1" } } }];
  assert.equal((await conduyt.post("/contacts", { body: { firstName: "Ada" } })).data.id, "c1");
  assert.equal(seen.length, 3);
  assert.equal(new Set(keys()).size, 1);
  assert.match(seen[0].key, /^[\w-]{36}$/);
});

test("an email that is still being processed has no code, only a Retry-After", async () => {
  answers = [{ status: 409, headers: { "retry-after": "0" }, json: { error: "still being processed" } }, { status: 201, json: { data: { id: "m1" } } }];
  assert.equal((await conduyt.post("/email/send", { body: {} })).data.id, "m1");
  assert.equal(new Set(keys()).size, 1);
});

test("a new key is made when Conduyt asks for one, but the caller's own key is never replaced", async () => {
  for (const code of ["idempotency_claim_held", "send_not_attempted"]) {
    seen = [];
    answers = [refuse(503, code), { status: 201, json: { data: {} } }];
    await conduyt.post("/messages", { body: {} });
    assert.equal(new Set(keys()).size, 2);
    seen = [];
    answers = [refuse(503, code)];
    await assert.rejects(conduyt.post("/messages", { body: {}, idempotencyKey: "order-7" }), { code, mayHaveHappened: false, idempotencyKey: "order-7" });
    assert.deepEqual(keys(), ["order-7"]);
  }
});

test("an unknown outcome is never sent again", async () => {
  for (const [status, code] of [[503, "idempotency_outcome_unknown"], [409, "idempotency_key_spent"], [500, undefined]]) {
    seen = [];
    answers = [refuse(status, code)];
    if (!code) answers[0].headers = {};
    await assert.rejects(conduyt.post("/email/send", { body: {} }), { status, code, mayHaveHappened: true });
    assert.equal(seen.length, 1);
  }
});

test("a write without a key is repeated only when nothing happened", async () => {
  answers = [{ drop: true }];
  await assert.rejects(conduyt.post("/companies", { body: {} }), { code: "no_answer", mayHaveHappened: true });
  answers = [{ status: 502, text: "<html>" }];
  await assert.rejects(conduyt.post("/companies", { body: {} }), { status: 502, mayHaveHappened: true });
  assert.equal(seen.length, 2);
  answers = [refuse(429, "api_rate_limited"), refuse(503, "merge_in_progress"), { json: { data: 1 } }];
  assert.equal((await conduyt.post("/companies", { body: {} })).data, 1);
  await assert.rejects(conduyt.post("/companies", { body: {}, idempotencyKey: "k" }), TypeError);
});

test("a refusal is not repeated, and the key stays out of the error", async () => {
  answers = [{ status: 422, json: { error: "formula field", code: "formula_read_only" } }];
  await assert.rejects(conduyt.post("/deals", { body: {} }), (error) => error.code === "formula_read_only" && error.mayHaveHappened === false && !JSON.stringify([error.message, error]).includes("cdy_test"));
  answers = [refuse(429, "rate_limited", 3600)];
  await assert.rejects(conduyt.get("/contacts"), { status: 429, retryAfter: 3600 });
  assert.equal(seen.length, 2);
  assert.throws(() => new Conduyt({ apiKey: "cdy_\n1" }), (error) => !error.message.includes("cdy_"));
});

test("lists are read by has_more, or by totalPages, in both shapes", async () => {
  const read = async (path, options) => {
    const all = [];
    for await (const row of conduyt.all(path, options)) all.push(row);
    return all;
  };
  answers = [{ json: { data: { data: [1, 2], meta: { total: null, has_more: true } } } }, { json: { data: { data: [3], meta: { total: null, has_more: false } } } }];
  assert.deepEqual(await read("/contacts", { query: { search: "a" } }), [1, 2, 3]);
  assert.equal(seen[1].url, "/api/v1/contacts?search=a&page=2");
  answers = [{ json: { data: [1], meta: { page: 1, totalPages: 2 } } }, { json: { data: [2], meta: { page: 2, totalPages: 2 } } }];
  assert.deepEqual(await read("/tags"), [1, 2]);
  answers = [{ json: { data: [1] } }];
  await assert.rejects(read("/tags"), /does not say/);
  answers = [{ json: { data: [], meta: { has_more: true } } }];
  await assert.rejects(read("/tags"), /empty page/);
});

test("a webhook is checked over the raw body", () => {
  const raw = '{"event":"deal.won","accountId":"a","timestamp":"2026-12-25T00:00:00.000Z","data":{"id":"d1"}}';
  const headers = { "x-conduyt-signature": "sha256=" + createHmac("sha256", "whsec_1").update(raw).digest("hex"), "x-conduyt-delivery-id": "dl_1", "x-conduyt-attempt": "2" };
  const event = verifyWebhook(raw, headers, "whsec_1");
  assert.deepEqual([event.event, event.data.id, event.deliveryId, event.attempt], ["deal.won", "d1", "dl_1", 2]);
  assert.equal(verifyWebhook(Buffer.from(raw), new Headers(headers), "whsec_1").attempt, 2);
  assert.throws(() => verifyWebhook(raw + " ", headers, "whsec_1"), { code: "bad_signature" });
  assert.throws(() => verifyWebhook(raw, {}, "whsec_1"), { code: "bad_signature" });
  assert.throws(() => verifyWebhook(raw, headers, ""), TypeError);
});
