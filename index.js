import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const MAX_WAIT_MS = 61_000;

// The operations that take an Idempotency-Key. A test compares this list with api.d.ts.
export const KEYED = [
  "POST /contacts",
  "POST /deals",
  "POST /tasks",
  "POST /messages",
  "POST /email/send",
  "POST /email/send-bulk",
  "POST /bulk/contacts/tag",
  "POST /billing/addons",
  "PATCH /billing/addons",
  "POST /deals/{id}/partner-pushes",
];

// What Conduyt's API file says about each code
const NOTHING_HAPPENED = ["deal_not_persisted", "merge_in_progress", "snapshot_unstable", "gate_busy", "sandbox_marker_unavailable", "contact_lookup_failed", "reply_to_lookup_failed", "pre_wire_failure_unrecorded", "idempotency_conflict_retry"];
const NEEDS_NEW_KEY = ["idempotency_claim_held", "send_not_attempted"];
const MAY_HAVE_HAPPENED = ["idempotency_outcome_unknown", "idempotency_key_spent", "idempotency_in_progress"];

export class ConduytError extends Error {
  constructor(message, { cause, ...fields } = {}) {
    super(message, { cause });
    this.name = "ConduytError";
    Object.assign(this, fields);
  }
}

const segment = (name, value) => {
  const text = String(value ?? "");
  if (!text || text === "." || text === "..") throw new TypeError(`"${name}" is missing or not usable in a path`);
  return encodeURIComponent(text);
};

export class Conduyt {
  #apiKey;
  constructor({ apiKey, baseUrl = "https://conduyt.app/api/v1", timeout = 60_000, maxRetries = 3 } = {}) {
    // fetch prints a header value it can't send in its error, so a bad key is stopped here
    if (!/^[\x21-\x7e]+$/.test(apiKey ?? "")) throw new TypeError("apiKey is missing or has characters that a key can't have");
    this.#apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.timeout = timeout;
    this.maxRetries = maxRetries;
  }

  get(path, options) {
    return this.#request("GET", path, options);
  }
  post(path, options) {
    return this.#request("POST", path, options);
  }
  put(path, options) {
    return this.#request("PUT", path, options);
  }
  patch(path, options) {
    return this.#request("PATCH", path, options);
  }
  delete(path, options) {
    return this.#request("DELETE", path, options);
  }

  /** Every row of a list, one page at a time. */
  async *all(path, { query, ...options } = {}) {
    for (let page = Number(query?.page ?? 1); ; page++) {
      const { data, meta: outer } = await this.#request("GET", path, { ...options, query: { ...query, page } });
      const rows = Array.isArray(data) ? data : data.data;
      const meta = (Array.isArray(data) ? outer : (data.meta ?? data.pagination)) ?? {};
      yield* rows;
      // total can be null or a lower bound, so it is never used
      const more = meta.has_more ?? (meta.totalPages === undefined ? undefined : page < meta.totalPages);
      if (more === undefined) throw new ConduytError(`GET ${path} does not say if there are more pages after page ${page}`);
      if (!more) return;
      if (!rows.length) throw new ConduytError(`GET ${path} gave an empty page ${page}, but says there are more`);
    }
  }

  async #request(method, path, { params, query, body, idempotencyKey } = {}) {
    const url = new URL(this.baseUrl + path.replace(/\{(\w+)\}/g, (_, name) => segment(name, params?.[name])));
    for (const [name, value] of Object.entries(query ?? {})) if (value != null) url.searchParams.set(name, value);
    const call = `${method} ${path}`;
    const keyed = KEYED.includes(call);
    if (idempotencyKey !== undefined && !keyed) throw new TypeError(`${call} takes no idempotencyKey`);
    let key = keyed ? (idempotencyKey ?? randomUUID()) : undefined;
    const payload = body === undefined ? undefined : JSON.stringify(body);

    for (let attempt = 0; ; attempt++) {
      let res, text;
      try {
        res = await fetch(url, {
          method,
          redirect: "error",
          headers: {
            authorization: `Bearer ${this.#apiKey}`,
            accept: "application/json",
            ...(payload !== undefined && { "content-type": "application/json" }),
            ...(key && { "idempotency-key": key }),
          },
          body: payload,
          signal: AbortSignal.timeout(this.timeout),
        });
        text = await res.text();
      } catch (cause) {
        // With the same key Conduyt answers a repeat with the first result and doesn't run it again
        if ((method === "GET" || keyed) && attempt < this.maxRetries) {
          await sleep(1000 * 2 ** attempt);
          continue;
        }
        throw new ConduytError(`No answer from ${call}`, { code: "no_answer", mayHaveHappened: method !== "GET", idempotencyKey: key, cause });
      }
      let answer;
      try {
        answer = text ? JSON.parse(text) : undefined;
      } catch {}
      if (res.ok && (answer !== undefined || !text)) return answer;

      const retryAfter = seconds(res.headers.get("retry-after")) ?? seconds(answer?.retryAfter);
      // POST /email/send says "still being processed" without a code, but with a Retry-After
      const code = answer?.code ?? (keyed && res.status === 409 && retryAfter !== undefined ? "idempotency_in_progress" : undefined);
      const nothing = res.status === 429 || NOTHING_HAPPENED.includes(code);
      // A caller's own key is never replaced: the caller may be using it to avoid a double
      const renew = keyed && idempotencyKey === undefined && NEEDS_NEW_KEY.includes(code);
      const again = nothing || renew || code === "idempotency_in_progress" || (method === "GET" ? res.status >= 500 : keyed && !code && (res.status === 502 || res.status === 504));
      const wait = (retryAfter ?? 2 ** attempt) * 1000;
      if (again && wait <= MAX_WAIT_MS && attempt < this.maxRetries) {
        if (renew) key = randomUUID();
        await sleep(wait);
        continue;
      }
      const unsure = MAY_HAVE_HAPPENED.includes(code) || ((res.ok || res.status >= 500) && !nothing && !NEEDS_NEW_KEY.includes(code));
      throw new ConduytError(`${call} answered ${res.status}: ${answer?.error ?? "not the JSON that was expected"}`, {
        status: res.status,
        code,
        body: answer,
        retryAfter,
        mayHaveHappened: method !== "GET" && unsure,
        idempotencyKey: key,
      });
    }
  }
}

const seconds = (value) => (value != null && value !== "" && Number(value) >= 0 ? Number(value) : undefined);

/** Checks a webhook against the raw body and returns it. */
export function verifyWebhook(rawBody, headers, secret) {
  if (!secret) throw new TypeError("secret is missing");
  const get = (name) => (typeof headers.get === "function" ? headers.get(name) : headers[name]) ?? "";
  const expected = Buffer.from("sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"));
  const given = Buffer.from(String(get("x-conduyt-signature")));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new ConduytError("The webhook signature is wrong", { code: "bad_signature" });
  return { ...JSON.parse(rawBody.toString()), deliveryId: get("x-conduyt-delivery-id"), attempt: Number(get("x-conduyt-attempt")) };
}
