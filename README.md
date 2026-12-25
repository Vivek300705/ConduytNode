# conduyt-node

Typed Node client for the [Conduyt CRM API](https://conduyt.app/developers). This is an unofficial sample, not made or approved by Conduyt. Node 18 or newer, no dependencies.

It has not been run with a real key yet. See [What was checked](#what-was-checked).

```js
import { Conduyt } from "conduyt-node";

const conduyt = new Conduyt({ apiKey: process.env.CONDUYT_API_KEY });

// Every page, by has_more
for await (const contact of conduyt.all("/contacts", { query: { search: "acme" } })) {
  console.log(contact.id, contact.email);
}

const deal = await conduyt.get("/deals/{id}", { params: { id: "a-deal-id" } });
console.log(deal.data);
```

`get`, `post`, `put`, `patch` and `delete` take a path from the Conduyt docs. All 1,112 operations have types for their path, query, body and answer, made from Conduyt's own [API file](https://conduyt.app/openapi.yaml). Your editor completes the paths. `npm run types` makes the types again after an API change.

## Nothing is sent twice

Conduyt takes an `Idempotency-Key` on ten operations, such as creating a contact, a deal or a task and sending a message or an email. The client sends one by itself and follows the rules in the API file:

| What happens | What the client does |
| --- | --- |
| The answer is lost, or the first try is still running | Asks again with the same key, so Conduyt returns the first result |
| `merge_in_progress`, `gate_busy` and other codes that mean nothing was done | Waits and sends it again |
| `idempotency_claim_held`, `send_not_attempted` | Sends it again with a new key, unless the key was yours |
| `idempotency_outcome_unknown`, `idempotency_key_spent`, a 500 | Stops, with `mayHaveHappened: true` |

Other writes are repeated only after a 429 or a code that means nothing was done.

```js
import { Conduyt, ConduytError } from "conduyt-node";

const conduyt = new Conduyt({ apiKey: process.env.CONDUYT_API_KEY });
try {
  await conduyt.post("/email/send", {
    body: { to: "ada@example.com", subject: "Your quote", html: "<p>Hello</p>", contactId: "a-contact-id" },
    idempotencyKey: "quote-1042",
  });
} catch (error) {
  if (error instanceof ConduytError && error.mayHaveHappened) {
    // Look at the contact's timeline before you send it again
  } else throw error;
}
```

## Webhooks

```js
import { createServer } from "node:http";
import { verifyWebhook } from "conduyt-node";

createServer(async (req, res) => {
  const parts = [];
  for await (const part of req) parts.push(part);
  try {
    const { event, data, deliveryId } = verifyWebhook(Buffer.concat(parts), req.headers, process.env.CONDUYT_WEBHOOK_SECRET);
    console.log(event, data.id, deliveryId); // the same deliveryId again is a repeat
    res.writeHead(204).end();
  } catch {
    res.writeHead(400).end();
  }
}).listen(3000);
```

## Good to know

In the API file, the answers to creating a contact, a deal, a company and a task have no `id`. So `data.id` is not in the types there, although reading the same records has it. 307 operations answer with a general `data` that has no fields described, and TypeScript shows those as `unknown`.

## What was checked

- Tests against a local stand-in server, on Node 18, 20 and 24.
- 12 calls against a mock server (Prism) made from the API file: lists, single records and creating a contact, deal, company, task and email.
- Not checked: any call with a real key.

MIT licence.
