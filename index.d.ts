import type { components, paths } from "./api.js";

type Method = "get" | "post" | "put" | "patch" | "delete";
export type Schemas = components["schemas"];

/** The paths that have this method. */
type Path<M extends Method> = { [P in keyof paths]: paths[P][M] extends { responses: unknown } ? P : never }[keyof paths];

/** unknown where the API description does not say what comes back. */
type Json<R> = R extends { content: { "application/json": infer T } } ? T : unknown;
type Good<R> = { [S in keyof R & (200 | 201 | 202)]: Json<R[S]> }[keyof R & (200 | 201 | 202)];
type Answer<O> = O extends { responses: infer R } ? Good<R> : never;

type Params<O> = O extends { parameters: { path: infer T } } ? { params: T } : {};
type Query<O> = O extends { parameters: { query: infer T } }
  ? { query: T }
  : O extends { parameters: { query?: infer T } }
    ? { query?: T }
    : {};
type Content<T> = T extends { "application/json": infer B } ? B : never;
type Body<O> = O extends { requestBody: { content: infer T } }
  ? { body: Content<T> }
  : O extends { requestBody?: { content: infer T } }
    ? { body?: Content<T> }
    : {};
/** Only the operations that take an Idempotency-Key. */
type Key<O> = O extends { parameters: { header?: { "Idempotency-Key"?: string } } }
  ? undefined extends O["parameters"]["header"]
    ? NonNullable<O["parameters"]["header"]> extends never
      ? {}
      : { /** Made by the client if you leave it out. 1 to 255 printable ASCII characters. */ idempotencyKey?: string }
    : {}
  : {};
type Options<O> = O extends unknown ? Params<O> & Query<O> & Body<O> & Key<O> : never;
type Args<T> = {} extends T ? [options?: T] : [options: T];
type Call<P extends Path<M>, M extends Method> = Args<Options<paths[P][M]>>;

/** Rows are in data, or in data.data with their page fields beside them. */
type Rows<A> = A extends { data?: infer D } ? (NonNullable<D> extends (infer T)[] ? T : NonNullable<D> extends { data?: infer E } ? (NonNullable<E> extends (infer T)[] ? T : never) : never) : never;
type Item<P extends Path<"get">> = Rows<Answer<paths[P]["get"]>>;
type ListPath = {
  [P in Path<"get">]: paths[P]["get"] extends { parameters: { query?: infer Q } } ? ("page" extends keyof NonNullable<Q> ? ([Item<P>] extends [never] ? never : P) : never) : never;
}[Path<"get">];

export class ConduytError extends Error {
  /** HTTP status. Undefined when there was no answer. */
  status?: number;
  /** Conduyt's own code, or "no_answer" or "bad_signature". */
  code?: string;
  /** True when a write may have gone through all the same. Look for the record before you send it again. */
  mayHaveHappened?: boolean;
  /** The key that was sent last. Use it again only for the same request. */
  idempotencyKey?: string;
  /** Seconds. */
  retryAfter?: number;
  /** The whole error answer. */
  body?: any;
}

export interface ClientOptions {
  /** Starts with cdy_ */
  apiKey: string;
  baseUrl?: string;
  /** Milliseconds for one try. */
  timeout?: number;
  maxRetries?: number;
}

export class Conduyt {
  constructor(options: ClientOptions);
  get<P extends Path<"get">>(path: P, ...options: Call<P, "get">): Promise<Answer<paths[P]["get"]>>;
  post<P extends Path<"post">>(path: P, ...options: Call<P, "post">): Promise<Answer<paths[P]["post"]>>;
  put<P extends Path<"put">>(path: P, ...options: Call<P, "put">): Promise<Answer<paths[P]["put"]>>;
  patch<P extends Path<"patch">>(path: P, ...options: Call<P, "patch">): Promise<Answer<paths[P]["patch"]>>;
  delete<P extends Path<"delete">>(path: P, ...options: Call<P, "delete">): Promise<Answer<paths[P]["delete"]>>;
  /** Every row of a list, one page at a time. */
  all<P extends ListPath>(path: P, ...options: Call<P, "get">): AsyncGenerator<Item<P>, void, void>;
}

/** The operations that take an Idempotency-Key. */
export const KEYED: string[];

export interface WebhookEvent {
  event: string;
  accountId: string;
  timestamp: string;
  data: Record<string, any>;
  /** The same for each try of one delivery, so use it to drop a repeat. */
  deliveryId: string;
  attempt: number;
}
/** Checks a webhook against the raw body and returns it. */
export function verifyWebhook(rawBody: string | Uint8Array, headers: Headers | Record<string, string | string[] | undefined>, secret: string): WebhookEvent;
