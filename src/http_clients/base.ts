import type { Readable } from 'node:stream';

import { z } from 'zod';

import { APIFY_ENV_VARS } from '@apify/consts';
import type { Log } from '@apify/log';
import log from '@apify/log';

import { ApifyApiError } from '../apify_api_error.js';
import { maybeParseBody } from '../body_parser.js';
import type { HttpCompressor } from '../http_compressors/base.js';
import type { HttpCompressionAlgorithm } from '../http_compressors/resolve.js';
import { resolveCompressor } from '../http_compressors/resolve.js';
import { InvalidResponseBodyError } from '../invalid_response_body_error.js';
import type { HttpMethod } from '../models.js';
import { Statistics } from '../statistics.js';
import type { Timeout, TimeoutTier } from '../timeouts.js';
import {
    DEFAULT_TIMEOUT_LONG_SECS,
    DEFAULT_TIMEOUT_MAX_SECS,
    DEFAULT_TIMEOUT_MEDIUM_SECS,
    DEFAULT_TIMEOUT_SHORT_SECS,
} from '../timeouts.js';
import { runtime } from '#runtime';
import {
    asArray,
    getEnv,
    isAnyStream,
    isBlob,
    isBuffer,
    isCompressibleContentType,
    isStream,
    isWebStream,
    MIN_COMPRESS_BYTES,
    parseArgument,
    sleep,
    toBytes,
    version,
} from '../utils.js';
import type { TypedArray } from '../utils.js';

export type { HttpMethod } from '../models.js';

export const DEFAULT_MAX_RETRIES = 8;

export const DEFAULT_MIN_DELAY_BETWEEN_RETRIES_MILLIS = 500;

const RATE_LIMIT_EXCEEDED_STATUS_CODE = 429;

const CONTENT_TYPE_JSON = 'application/json';

const CONTENT_TYPE_FORM_URLENCODED = 'application/x-www-form-urlencoded';

/**
 * Bounds of the numeric {@link HttpClientOptions}. `ApifyClientOptions` checks the same bounds and adds the defaults.
 * @internal
 */
export const httpClientOptionsShape = {
    maxRetries: z.number().int().nonnegative(),
    minDelayBetweenRetriesMillis: z.number().nonnegative(),
    timeoutShortSecs: z.number().positive(),
    timeoutMediumSecs: z.number().positive(),
    timeoutLongSecs: z.number().positive(),
    timeoutMaxSecs: z.number().positive(),
};

const httpClientOptionsSchema = z.looseObject(httpClientOptionsShape).partial();

/** Objects whose payload does not live in their own enumerable keys, so JSON serialization loses it. */
const UNSERIALIZABLE_OBJECT_TAGS = new Set(['FormData']);

/**
 * Response headers keyed by lowercase header name. A header the server sent more than once may arrive as an array.
 */
export type HttpResponseHeaders = Record<string, string | string[] | undefined>;

/**
 * A request body as the transport receives it: already serialized, and compressed when that paid off. A `Readable`
 * is passed through untouched and is only available in Node.js. A `Blob` body reaches a Node.js transport as a
 * fresh `Readable` over its bytes for every attempt, and a transport in any other runtime as the `Blob` itself.
 * A web `ReadableStream` body reaches a Node.js transport as a `Readable` too, and a transport in any other
 * runtime as the stream itself.
 */
export type HttpRequestBody =
    | string
    | Buffer
    | ArrayBuffer
    | ArrayBufferView
    | Readable
    | ReadableStream<Uint8Array>
    | Blob;

/**
 * A response body as the transport hands it back: the raw bytes, a web `ReadableStream` or a `Readable` when the
 * request asked for a streamed response, or `undefined` when the response carried no body. The pipeline hands the bytes
 * on as a `Uint8Array` (a `Buffer` in Node.js) and the stream as a web `ReadableStream`, whichever of the
 * types they arrive in.
 */
export type HttpResponseBody = Uint8Array | ArrayBuffer | Readable | ReadableStream<Uint8Array> | undefined;

/**
 * How {@link HttpClient.call} hands back the response body.
 *
 * - `parsed` (the default) decodes it by content type: JSON becomes an object, text and XML become a string, anything
 *   else stays a `Uint8Array`.
 * - `buffer` skips the decoding and hands back the raw bytes as a `Uint8Array`.
 * - `stream` hands back the body unread, as a web `ReadableStream` of `Uint8Array` chunks.
 */
export type ApifyResponseType = 'parsed' | 'buffer' | 'stream';

/**
 * A request as the resource clients hand it to {@link HttpClient.call}.
 */
export interface ApifyRequestConfig {
    /** Full URL of the endpoint, without the query string. */
    url: string;
    /** HTTP method. */
    method: HttpMethod;
    /**
     * Query parameters. `undefined` values are dropped, booleans are sent as `1` and `0`, `Date` values as ISO 8601
     * strings and arrays comma-separated.
     */
    params?: Record<string, unknown>;
    /** Per-request headers. They win over the client's default headers, header names compared case-insensitively. */
    headers?: Record<string, string>;
    /**
     * Request body. A plain object or array is serialized to JSON and sent as `application/json`, or form-encoded
     * when a `Content-Type: application/x-www-form-urlencoded` header asks for it. A string, binary value
     * (`Buffer`, `ArrayBuffer`, typed array) or stream (`Readable`, web `ReadableStream`) is sent as it is, and
     * `URLSearchParams` is sent form-encoded. A `Blob` or `File`, such as one from `fs.openAsBlob()`, is streamed
     * without being held in memory, under its own `type` when no `Content-Type` header is set. A `FormData` is
     * rejected with a `TypeError`, since serializing one would send an empty body, and so is a web `ReadableStream`
     * in a browser that cannot send one.
     */
    data?: unknown;
    /**
     * Timeout of the request: a tier name, a number of seconds, or `'noTimeout'`. The client resolves it to the
     * timeout of each attempt in milliseconds, doubling it with every retry up to `timeoutMaxSecs`.
     * @default 'medium'
     */
    timeoutSecs?: Timeout;
    /** @default 'parsed' */
    responseType?: ApifyResponseType;
    /**
     * Serialize function-valued fields of a JSON body to their source instead of dropping them, which is how
     * Actor input carrying page functions reaches the API.
     */
    stringifyFunctions?: boolean;
    /** Give up on the first transport timeout instead of retrying it. */
    doNotRetryTimeouts?: boolean;
    /**
     * How to compress the request body: an {@link HttpCompressor} for this request only, or `false` to send the body
     * uncompressed. Defaults to the client's {@link HttpClient.httpCompressor}.
     * @since Added in 3.0.0
     */
    compression?: HttpCompressor | false;
    /**
     * Header that carries the client's API token for this request. The Apify API reads `Authorization`. Actor
     * servers also accept `X-Apify-Authorization`, which the platform removes before the request reaches the Actor,
     * so the `Authorization` header stays free for the Actor's own authentication. A per-request header of either
     * name still wins.
     * @default 'Authorization'
     * @since Added in 3.0.0
     */
    authorizationHeader?: 'Authorization' | 'X-Apify-Authorization';
    /**
     * Whether an error status throws {@link ApifyApiError}. With `false`, the call resolves to the error response
     * once no retry follows, and a rate limit (429) doesn't count toward the client's statistics, which track the
     * API's rate limits.
     * @default true
     * @since Added in 3.0.0
     */
    throwOnErrorStatus?: boolean;
    /**
     * Status codes to retry. Defaults to rate limits (429) and server errors (5xx).
     * @since Added in 3.0.0
     */
    retryStatusCodes?: readonly number[];
    /**
     * Whether transport errors, timeouts included, are retried. With `false`, the first one fails the call, since the
     * request may have reached the server before it failed.
     * @default true
     * @since Added in 3.0.0
     */
    retryTransportErrors?: boolean;
    /**
     * Whether the transport follows redirects. With `false`, a redirect response is handled like an error status, so
     * headers that carry the token never go to a host the server picked.
     * @default true
     * @since Added in 3.0.0
     */
    followRedirects?: boolean;
    /**
     * Aborts the call. Once the signal aborts, the attempt in flight is ended, no retry follows, and the call
     * rejects with the signal's `reason`.
     */
    signal?: AbortSignal;
}

/**
 * A response as {@link HttpClient.call} resolves to it: a success, or an error response when the request sets
 * {@link ApifyRequestConfig.throwOnErrorStatus} to `false`.
 *
 * @template T - Type of the parsed body.
 */
export interface ApifyResponse<T = any> {
    /** HTTP status code. */
    status: number;
    /** Response headers keyed by lowercase header name. */
    headers: HttpResponseHeaders;
    /** The response body, decoded according to the request's {@link ApifyRequestConfig.responseType}. */
    data: T;
    /** The request this response answers, as it was passed to {@link HttpClient.call}. */
    config: ApifyRequestConfig;
}

/**
 * One prepared request attempt, as {@link HttpClient.sendRequest} receives it from the shared pipeline.
 */
export interface HttpRequest {
    /** HTTP method. */
    method: HttpMethod;
    /** Full request URL with the query string already encoded into it. */
    url: string;
    /** Final request headers, with the client's default headers already merged in. */
    headers: Record<string, string>;
    /** Request body, already serialized and compressed, or `undefined` for a request without one. */
    body?: HttpRequestBody;
    /**
     * Timeout for this attempt in milliseconds, or `undefined` for a request that runs without one, which is what
     * `timeoutSecs: 'noTimeout'` asks for.
     */
    timeoutMillis?: number;
    /** Whether to hand the body back unread as a stream. The caller always gets a web `ReadableStream`. */
    stream: boolean;
    /**
     * Whether to follow redirects. With `false`, return a redirect response as it is: the request carries a token
     * that must not follow a redirect to another host.
     * @since Added in 3.0.0
     */
    followRedirects: boolean;
    /**
     * The caller's abort signal, to hand to the HTTP library alongside the timeout. The pipeline stops retrying
     * once it aborts, so the transport only has to end the request in flight.
     */
    signal?: AbortSignal;
}

/**
 * A response as the transport returns it from {@link HttpClient.sendRequest}, error statuses included.
 */
export interface HttpResponse {
    /** HTTP status code. */
    status: number;
    /** Response headers keyed by lowercase header name. */
    headers: HttpResponseHeaders;
    /** The body as raw bytes, or unread as a stream: a web `ReadableStream`, or a `Readable` the pipeline converts. */
    body: HttpResponseBody;
}

/**
 * Configuration shared by every {@link HttpClient}.
 */
export interface HttpClientOptions {
    /** Apify API token, sent as a `Bearer` token in the `Authorization` header. */
    token?: string;
    /** How many times a failed request is retried at most. @default 8 */
    maxRetries?: number;
    /**
     * Lower bound for the delay before the first retry in milliseconds. It doubles with every further retry.
     * @default 500
     */
    minDelayBetweenRetriesMillis?: number;
    /** Duration of the `short` timeout tier, in seconds. @default 5 */
    timeoutShortSecs?: number;
    /** Duration of the `medium` timeout tier, in seconds. @default 30 */
    timeoutMediumSecs?: number;
    /** Duration of the `long` timeout tier, in seconds. @default 360 */
    timeoutLongSecs?: number;
    /** Upper bound for the timeout of a single attempt, in seconds. @default 360 */
    timeoutMaxSecs?: number;
    /**
     * Compression of request bodies: the name of a built-in algorithm, or an {@link HttpCompressor} for a custom
     * quality or algorithm.
     * @default 'brotli'
     */
    compression?: HttpCompressionAlgorithm | HttpCompressor;
    /** Additional headers sent with every request. They win over the built-in defaults. */
    headers?: Record<string, string>;
    /** Statistics the client records its calls into. Created when omitted. */
    stats?: Statistics;
    /** Logger for the retry warnings. Defaults to a child of the `@apify/log` default with an `ApifyClient` prefix. */
    logger?: Log;
    /** Value of the `X-Apify-Workflow-Key` header. Defaults to the `APIFY_WORKFLOW_KEY` environment variable. */
    workflowKey?: string;
    /** @internal */
    userAgentSuffix?: string | string[];
}

/**
 * Base class for the HTTP clients used by {@link ApifyClient}.
 *
 * It holds the shared request pipeline: {@link call} merges the default headers in, serializes and compresses the
 * body, encodes the query parameters, retries transient failures with exponential backoff, grows the timeout with
 * every attempt, decodes the response body by content type, records statistics and converts error statuses to
 * {@link ApifyApiError}. A concrete client only has to implement {@link sendRequest}, the transport that moves one
 * prepared request over the wire, and can override the classification and lifecycle hooks {@link isTimeoutError},
 * {@link isRetryableTransportError} and {@link close}.
 *
 * Overriding {@link call} itself is also supported and bypasses the transport hooks entirely. Such a client has
 * to send the default headers from `defaultHeaders` with every request, otherwise the `Authorization` header never
 * reaches the API. It also has to honor the per-request options {@link ApifyRequestConfig.compression},
 * {@link ApifyRequestConfig.authorizationHeader}, {@link ApifyRequestConfig.throwOnErrorStatus},
 * {@link ApifyRequestConfig.retryStatusCodes}, {@link ApifyRequestConfig.retryTransportErrors} and
 * {@link ApifyRequestConfig.followRedirects}.
 * {@link ActorServerClient.request} relies on them to keep the token away from the Actor's code, to return the
 * server's error responses and to avoid sending a request to the Actor twice. The protected helpers
 * `prepareRequest()`, `buildUrl()` and `computeTimeoutMillis()` stay available to it.
 *
 * @example
 * ```javascript
 * import { ApifyClient, HttpClient } from 'apify-client';
 *
 * class MyFetchHttpClient extends HttpClient {
 *     async sendRequest({ method, url, headers, body, timeoutMillis, followRedirects, signal }) {
 *         const signals = signal ? [signal] : [];
 *         if (timeoutMillis !== undefined) signals.push(AbortSignal.timeout(timeoutMillis));
 *         const response = await fetch(url, {
 *             method,
 *             headers,
 *             body,
 *             redirect: followRedirects ? 'follow' : 'manual',
 *             signal: AbortSignal.any(signals),
 *         });
 *         return {
 *             status: response.status,
 *             headers: Object.fromEntries(response.headers),
 *             body: await response.arrayBuffer(),
 *         };
 *     }
 *
 *     isRetryableTransportError(error) {
 *         // Without this the client gives up on the first connection failure.
 *         return this.isTimeoutError(error) || error instanceof TypeError;
 *     }
 * }
 *
 * const client = ApifyClient.withCustomHttpClient({ token: 'my-token', httpClient: new MyFetchHttpClient() });
 * ```
 */
export abstract class HttpClient {
    /** Statistics of the API calls made through this client. */
    stats: Statistics;

    /** Logger for the retry warnings. */
    logger: Log;

    /** How many times a failed request is retried at most. */
    maxRetries: number;

    /** Lower bound for the delay before the first retry in milliseconds. It doubles with every further retry. */
    minDelayBetweenRetriesMillis: number;

    /** Duration of each timeout tier, in milliseconds. */
    timeoutMillis: Record<TimeoutTier, number>;

    /** Upper bound for the timeout of a single attempt, in milliseconds. */
    timeoutMaxMillis: number;

    /** Compressor the request pipeline runs the bodies worth compressing through. */
    readonly httpCompressor: HttpCompressor;

    /**
     * Headers sent with every request: the `Authorization` header built from the token, the `User-Agent` where the
     * runtime lets a client set one, the `X-Apify-Workflow-Key` when a workflow key is configured, and whatever
     * {@link HttpClientOptions.headers} added.
     */
    protected readonly defaultHeaders: Record<string, string>;

    /**
     * @param options - Configuration of the pipeline. The retry and timeout options are validated the same way the
     * `ApifyClient` constructor validates them.
     * @throws {ArgumentValidationError} When a retry or timeout option is out of bounds.
     */
    constructor(options: HttpClientOptions = {}) {
        parseArgument(options, httpClientOptionsSchema, 'HttpClientOptions');

        this.stats = options.stats ?? new Statistics();
        this.logger = options.logger ?? log.child({ prefix: 'ApifyClient' });
        this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
        this.minDelayBetweenRetriesMillis =
            options.minDelayBetweenRetriesMillis ?? DEFAULT_MIN_DELAY_BETWEEN_RETRIES_MILLIS;
        this.timeoutMillis = {
            short: (options.timeoutShortSecs ?? DEFAULT_TIMEOUT_SHORT_SECS) * 1000,
            medium: (options.timeoutMediumSecs ?? DEFAULT_TIMEOUT_MEDIUM_SECS) * 1000,
            long: (options.timeoutLongSecs ?? DEFAULT_TIMEOUT_LONG_SECS) * 1000,
        };
        this.timeoutMaxMillis = (options.timeoutMaxSecs ?? DEFAULT_TIMEOUT_MAX_SECS) * 1000;
        this.httpCompressor = resolveCompressor(options.compression ?? 'brotli');

        const defaults: Record<string, string> = {};

        const workflowKey = options.workflowKey || getEnv(APIFY_ENV_VARS.WORKFLOW_KEY);
        if (workflowKey) defaults['X-Apify-Workflow-Key'] = workflowKey;

        // Browsers do not let a page set the header, so it only goes out where the runtime describes its platform.
        if (runtime.platform) {
            const isAtHome = !!getEnv(APIFY_ENV_VARS.IS_AT_HOME);
            let userAgent = `ApifyClient/${version} (${runtime.platform}); isAtHome/${isAtHome}`;
            if (options.userAgentSuffix) userAgent += `; ${asArray(options.userAgentSuffix).join('; ')}`;
            defaults['User-Agent'] = userAgent;
        }

        if (options.token) defaults.Authorization = `Bearer ${options.token}`;

        this.defaultHeaders = mergeHeaders(defaults, options.headers);
    }

    /**
     * Sets the `Authorization` header from the token, unless an authorization header is already configured.
     *
     * @param token - The Apify API token to send as the `Bearer` token.
     */
    setDefaultAuthorization(token: string): void {
        if (getHeader(this.defaultHeaders, 'authorization') === undefined) {
            this.defaultHeaders.Authorization = `Bearer ${token}`;
        }
    }

    /**
     * Whether an error thrown by the transport is a timeout.
     *
     * Recognizes errors named `TimeoutError`, which is what `AbortSignal.timeout()` produces. Transports extend it
     * with the timeout errors their HTTP library throws. The classification is independent of retryability: a
     * timeout the retry loop should retry has to be covered by {@link isRetryableTransportError} too.
     */
    isTimeoutError(error: unknown): boolean {
        return error instanceof Error && error.name === 'TimeoutError';
    }

    /**
     * Whether an error thrown by the transport is worth retrying.
     *
     * The default classifies nothing as retryable, so a transport that does not override it gives up on the first
     * connection failure. Every transport should map its own transient errors here: connection resets, refused
     * connections, timeouts and the like. Error responses are not the transport's concern, the pipeline decides on
     * them from the status code.
     */
    isRetryableTransportError(_error: unknown): boolean {
        return false;
    }

    /**
     * Releases resources owned by the transport, such as a connection pool. The default does nothing.
     */
    async close(): Promise<void> {
        // Nothing to release without a transport of its own.
    }

    /**
     * Sends one prepared request through the underlying HTTP library.
     *
     * The inherited {@link call} needs it, so every transport has to implement it. Let the library's errors
     * propagate unwrapped: {@link call} classifies them through {@link isRetryableTransportError} and
     * {@link isTimeoutError}. Return error responses as they are too, the pipeline turns them into
     * {@link ApifyApiError} and decides whether to retry. Reject when the connection drops before the body is
     * complete: the pipeline takes a returned body as whole and does not retry one that fails to parse. When
     * `request.followRedirects` is `false`, return a redirect response as it is, since the request carries a token.
     *
     * @param request - The request to send, with the headers merged, the body serialized and the query encoded.
     * @returns The response, with the body unread when `request.stream` is set and as raw bytes otherwise.
     */
    async sendRequest(request: HttpRequest): Promise<HttpResponse> {
        throw new Error(
            `Implement sendRequest() to send ${request.method} ${request.url}, or override call() entirely.`,
        );
    }

    /**
     * Makes an API request with automatic retries and exponential backoff.
     *
     * Network errors the transport classifies as retryable, rate limits (HTTP 429) and server errors (HTTP 5xx)
     * are retried up to {@link maxRetries} times, and `config.retryStatusCodes` picks other statuses to retry. Any
     * other error status is thrown as {@link ApifyApiError} right away, or returned when `config.throwOnErrorStatus`
     * is `false`. A request whose body is a `Readable` or a web `ReadableStream` is never retried, since part of the
     * stream has already been consumed by the time the failure shows. A `Blob` body is read again for every attempt,
     * so it is retried like any other, unless reading the blob itself fails: that error is thrown right away, with
     * the transport error as its `cause` when that error does not already wrap it. Aborting `config.signal` ends the
     * attempt in flight, skips the remaining retries and rejects the call with the signal's `reason`.
     *
     * @template T - Type of the parsed response body.
     * @param config - The request to make.
     * @returns The successful response, or the error response when `config.throwOnErrorStatus` is `false`.
     * @throws {ApifyApiError} When the API responds with an error status the retries could not fix, unless
     * `config.throwOnErrorStatus` is `false`.
     */
    async call<T = any>(config: ApifyRequestConfig): Promise<ApifyResponse<T>> {
        config.signal?.throwIfAborted();
        this.stats.calls++;

        const { headers, body } = await this.prepareRequest(config);
        const url = this.buildUrl(config.url, config.params);

        try {
            return await this.#retryWithExpBackoff(
                async (stopRetrying, attempt) =>
                    this.#makeRequest<T>({ config, url, headers, body, attempt, stopRetrying }),
                config.signal,
            );
        } catch (error) {
            // A transport may leave the `Readable` opened over a web stream unread, and the stream locked for good.
            if (isWebStream(config.data) && isStream(body)) body.destroy();
            throw error;
        }
    }

    /**
     * Prepares the headers and the body of a request.
     *
     * Merges the client's default headers with the per-request ones, header names compared case-insensitively and the
     * per-request values winning, after moving the default `Authorization` header to `X-Apify-Authorization` when
     * `config.authorizationHeader` asks for it. Serializes an object body to JSON, setting
     * `Content-Type: application/json` unless the caller supplied a content type. Runs the body through
     * {@link httpCompressor}, or the compressor in `config.compression`, unless `config.compression` is `false`, a
     * `Content-Encoding` header is already set, the body is too small, or its content type says the payload is already
     * compressed. A caller-supplied `Content-Encoding` is forwarded as it is, which is how a pre-encoded body is
     * uploaded, and `Content-Encoding: identity` opts a single request out of compression.
     */
    protected async prepareRequest(
        config: ApifyRequestConfig,
    ): Promise<{ headers: Record<string, string>; body: HttpRequestBody | undefined }> {
        let headers = mergeHeaders(
            withAuthorizationHeader(this.defaultHeaders, config.authorizationHeader),
            config.headers,
        );
        let body = serializeBody(config.data, headers, config.stringifyFunctions);

        const compressor = config.compression ?? this.httpCompressor;
        const bytes = compressor && compressibleBytes(body, headers);
        if (bytes) {
            body = await compressor.compress(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
            // Compressing changes the body length, so a `Content-Length` the caller set describes the wrong body
            // and would leave the server waiting for bytes that never arrive.
            headers = mergeHeaders(headers, { 'Content-Encoding': compressor.contentEncoding });
            deleteHeader(headers, 'content-length');
        }

        // A blob reaches a Node.js transport as a stream, which would go out chunked without a known length.
        // Browsers set the header themselves and refuse to let a page set it.
        if (isBlob(body) && runtime.isNode) {
            headers = mergeHeaders(headers, { 'Content-Length': String(body.size) });
        }

        return { headers, body };
    }

    /**
     * Appends the query parameters to the URL. `undefined` values are dropped, booleans are sent as `1` and `0`,
     * `Date` values as ISO 8601 strings and arrays comma-separated.
     */
    protected buildUrl(url: string, params?: Record<string, unknown>): string {
        const pairs: [string, string][] = [];
        for (const [key, value] of Object.entries(params ?? {})) {
            if (value === undefined) continue;
            if (value instanceof Date) pairs.push([key, value.toISOString()]);
            else if (typeof value === 'boolean') pairs.push([key, String(Number(value))]);
            else pairs.push([key, String(value)]);
        }
        if (pairs.length === 0) return url;

        const query = new URLSearchParams(pairs).toString();
        return `${url}${url.includes('?') ? '&' : '?'}${query}`;
    }

    /**
     * Resolves `timeoutSecs` to the number of milliseconds the given attempt gets. A tier name resolves to its
     * configured duration, a number is taken as seconds, and `'noTimeout'` becomes `undefined`. The result doubles
     * with each attempt and is capped at `timeoutMaxMillis`. A requested value above the cap is capped too, which
     * warns once, since it does not take effect in full.
     *
     * @param attempt - Current attempt number, starting at 1.
     * @param timeoutSecs - The request's timeout. Defaults to the `medium` tier.
     */
    protected computeTimeoutMillis(attempt: number, timeoutSecs: Timeout = 'medium'): number | undefined {
        if (timeoutSecs === 'noTimeout') return undefined;

        const requestedMillis = typeof timeoutSecs === 'number' ? timeoutSecs * 1000 : this.timeoutMillis[timeoutSecs];

        if (requestedMillis > this.timeoutMaxMillis) {
            // `warningOnce` keys by message, so each requested value warns once.
            this.logger.warningOnce(
                `The requested timeout of ${requestedMillis / 1000}s exceeds timeoutMaxSecs ` +
                    `(${this.timeoutMaxMillis / 1000}s) and is capped at it. ` +
                    'Raise timeoutMaxSecs on the client to allow longer request timeouts.',
            );
        }

        return Math.min(requestedMillis * 2 ** (attempt - 1), this.timeoutMaxMillis);
    }

    /**
     * Retries `fn` with randomized exponential backoff until it resolves, `stopRetrying()` was called before it
     * threw, the retries are exhausted, or `signal` aborts. The last attempt's error propagates as it is, and an
     * abort throws the signal's `reason`, whether it lands during an attempt or during the wait before the next.
     */
    async #retryWithExpBackoff<T>(
        fn: (stopRetrying: () => void, attempt: number) => Promise<T>,
        signal?: AbortSignal,
    ): Promise<T> {
        let retry = true;
        const stopRetrying = () => {
            retry = false;
        };

        for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
            signal?.throwIfAborted();
            try {
                return await fn(stopRetrying, attempt);
            } catch (err) {
                // A transport that does not honor the signal may still answer the aborted attempt with an error
                // status, and the caller expects the reason for that too.
                signal?.throwIfAborted();
                if (!retry) throw err;
                this.#onRequestRetry(err, attempt);
            }

            // The delay doubles with every attempt and is spread over a random factor between 1 and 2, so that
            // callers that failed together do not come back at the API in lockstep on every retry.
            const delayMillis = this.minDelayBetweenRetriesMillis * 2 ** (attempt - 1) * (1 + Math.random());
            await sleep(delayMillis, signal);
        }

        signal?.throwIfAborted();
        return fn(stopRetrying, this.maxRetries + 1);
    }

    /**
     * Executes one attempt: sends the request, decodes the body and turns an error status into {@link ApifyApiError}.
     * Throws for anything that is not a success, unless `config.throwOnErrorStatus` is `false` and no retry follows,
     * and flags the failure as final through `stopRetrying()` when a retry could not fix it.
     */
    async #makeRequest<T>(options: {
        config: ApifyRequestConfig;
        url: string;
        headers: Record<string, string>;
        body: HttpRequestBody | undefined;
        attempt: number;
        stopRetrying: () => void;
    }): Promise<ApifyResponse<T>> {
        const { config, url, headers, body, attempt, stopRetrying } = options;
        this.stats.requests++;

        const requestIsStream = isAnyStream(config.data);

        // The transport reports a failure of the blob as an error of its own, which may pass as transient.
        let sourceFailure: { error: unknown } | undefined;
        const attemptBody = isBlob(body)
            ? runtime.openBlobBody(body, (error) => {
                  sourceFailure = { error };
              })
            : body;

        let response: HttpResponse;
        try {
            response = await this.sendRequest({
                method: config.method,
                url,
                headers,
                body: attemptBody,
                timeoutMillis: this.computeTimeoutMillis(attempt, config.timeoutSecs),
                stream: config.responseType === 'stream',
                followRedirects: config.followRedirects ?? true,
                signal: config.signal,
            });
        } catch (err) {
            // Every HTTP library reports an abort with an error of its own, so the caller gets the reason instead.
            config.signal?.throwIfAborted();
            if (sourceFailure) {
                // Sending the body again cannot fix its source.
                stopRetrying();
                throw withCause(sourceFailure.error, err);
            }
            this.#handleRequestError(err, config, stopRetrying);
            throw err;
        } finally {
            // A transport may stop reading the body early, for example on an error response sent before the whole
            // body arrived, which would leave the blob's file open.
            if (attemptBody !== body && isStream(attemptBody)) attemptBody.destroy();
        }

        const isError = response.status >= 300;
        const isRetryable = isError && this.#isStatusCodeRetryable(response.status, config.retryStatusCodes);
        // An error response goes back to the caller as it is once no retry follows, which a stream body rules out.
        const shouldReturnError =
            isError &&
            config.throwOnErrorStatus === false &&
            (!isRetryable || requestIsStream || attempt > this.maxRetries);

        // Transports return whichever stream and binary type their HTTP library has, and callers get the web ones.
        if (isStream(response.body)) response.body = runtime.streamToWeb(response.body);

        // A failed streaming request carries the API error body in the stream, so read it and let
        // `ApifyApiError` parse it like any other error body. A body that cannot be read leaves the error
        // without a message, which beats losing the status code to a stream error.
        if (isError && !shouldReturnError && isWebStream(response.body)) {
            response.body = await new Response(response.body).arrayBuffer().catch(() => undefined);
        }

        if (isBuffer(response.body)) response.body = toResponseBytes(response.body);

        let data: unknown;
        try {
            data = this.#parseResponseBody(response, config);
        } catch (err) {
            // The body of a success arrived in full, since a transfer cut short fails in `sendRequest()`, so a
            // retry would get the same body back.
            if (!isError) {
                stopRetrying();
                throw err;
            }
            // An error status is reported by its code, and `ApifyApiError` makes what it can of the raw body.
            data = response.body;
        }

        const apifyResponse: ApifyResponse<T> = {
            status: response.status,
            headers: response.headers,
            data: data as T,
            config,
        };
        if (!isError) return apifyResponse;

        // The statistics track the API's rate limits. Only API calls throw on an error status, so a call with
        // `throwOnErrorStatus: false` is taken for a non-API one and its 429s stay out of the statistics.
        if (response.status === RATE_LIMIT_EXCEEDED_STATUS_CODE && config.throwOnErrorStatus !== false) {
            this.stats.addRateLimitError(attempt);
        }
        if (shouldReturnError) return apifyResponse;

        const apiError = ApifyApiError.fromResponse(apifyResponse, attempt);
        if (!isRetryable) {
            stopRetrying();
        } else if (requestIsStream) {
            this.#informAboutStreamNoRetry();
            stopRetrying();
        }
        throw apiError;
    }

    /**
     * Decodes the response body according to the request's `responseType`. An empty body decodes to `undefined`.
     *
     * @throws {InvalidResponseBodyError} When the body does not parse as its content type claims.
     */
    #parseResponseBody(response: HttpResponse, config: ApifyRequestConfig): unknown {
        const { body } = response;
        if (config.responseType === 'stream' || config.responseType === 'buffer') return body;
        if (body === undefined || !isBuffer(body)) return body;
        if (body.byteLength === 0) return undefined;

        try {
            return maybeParseBody(body, headerValue(response.headers['content-type']) ?? '');
        } catch (err) {
            throw new InvalidResponseBodyError(response, err as Error);
        }
    }

    /**
     * Decides whether a transport error ends the call. Timeouts the request opted out of retrying, any error on a
     * request that retries no transport errors, errors the transport does not classify as retryable and any error on
     * a request with a stream body are final.
     */
    #handleRequestError(err: unknown, config: ApifyRequestConfig, stopRetrying: () => void): void {
        if (config.doNotRetryTimeouts && this.isTimeoutError(err)) {
            stopRetrying();
            return;
        }

        if (config.retryTransportErrors === false || !this.isRetryableTransportError(err)) {
            stopRetrying();
            return;
        }

        if (isAnyStream(config.data)) {
            this.#informAboutStreamNoRetry();
            stopRetrying();
        }
    }

    /**
     * Rate limits (429) and server errors (500+) are retried, unless the request lists its own `retryStatusCodes`.
     * Anything else in 300-499 is a redirect the client cannot follow or invalid input, which repeating the request
     * cannot fix.
     */
    #isStatusCodeRetryable(statusCode: number, retryStatusCodes?: readonly number[]): boolean {
        if (retryStatusCodes) return retryStatusCodes.includes(statusCode);
        return statusCode === RATE_LIMIT_EXCEEDED_STATUS_CODE || statusCode >= 500;
    }

    #informAboutStreamNoRetry(): void {
        this.logger.warningOnce(
            'Request body was a stream - retrying will not work, as part of it was already consumed.',
        );
        this.logger.warningOnce(
            'If you want Apify client to handle retries for you, collect the stream into a buffer before sending it.',
        );
    }

    #onRequestRetry(error: unknown, attempt: number): void {
        if (attempt === Math.round(this.maxRetries / 2)) {
            // A failed `fetch` names the network error only in its `cause`, and Bun gives its errors no stack.
            const { stack, cause } = error as Error;
            const causedBy = cause instanceof Error ? `\nCaused by: ${cause.stack ?? cause}` : '';
            this.logger.warning(
                `API request failed ${attempt} times. Max attempts: ${this.maxRetries + 1}.\nCause:${stack ?? error}${causedBy}`,
            );
        }
    }
}

// A registered symbol is shared by every copy of the client, unlike the `HttpClient` class itself.
const HTTP_CLIENT_BRAND = Symbol.for('apify-client.HttpClient');
Object.defineProperty(HttpClient.prototype, HTTP_CLIENT_BRAND, { value: true });

/**
 * Whether the value is an `HttpClient` from another copy of apify-client, which fails `instanceof HttpClient` here.
 * @internal
 */
export function isHttpClientFromAnotherCopy(value: unknown): boolean {
    return typeof value === 'object' && value !== null && !(value instanceof HttpClient) && HTTP_CLIENT_BRAND in value;
}

/**
 * Looks a header up by name, compared case-insensitively.
 */
function getHeader(headers: Record<string, string>, name: string): string | undefined {
    const wanted = name.toLowerCase();
    const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === wanted);
    return key === undefined ? undefined : headers[key];
}

/**
 * Merges two header records, header names compared case-insensitively. A header from `override` replaces a
 * same-named header in `base` whatever the casing of either, and keeps the casing it was passed with.
 */
export function mergeHeaders(base: Record<string, string>, override?: Record<string, string>): Record<string, string> {
    const merged = { ...base };
    for (const [key, value] of Object.entries(override ?? {})) {
        for (const existing of Object.keys(merged)) {
            if (existing.toLowerCase() === key.toLowerCase()) delete merged[existing];
        }
        merged[key] = value;
    }
    return merged;
}

/**
 * Moves the `Authorization` header of `headers` to the header named `name`, or returns `headers` unchanged when
 * `name` is `Authorization`.
 */
function withAuthorizationHeader(
    headers: Record<string, string>,
    name: ApifyRequestConfig['authorizationHeader'] = 'Authorization',
): Record<string, string> {
    const authorization = getHeader(headers, 'authorization');
    if (name === 'Authorization' || authorization === undefined) return headers;
    const moved = { ...headers };
    deleteHeader(moved, 'authorization');
    return mergeHeaders(moved, { [name]: authorization });
}

/**
 * Removes a header by name, compared case-insensitively.
 */
function deleteHeader(headers: Record<string, string>, name: string): void {
    const wanted = name.toLowerCase();
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === wanted) delete headers[key];
    }
}

/**
 * Views a serialized body as the bytes to compress, or `undefined` when compressing it would not pay off: the
 * caller already labeled the body with a `Content-Encoding`, its content type carries its own compression, it is
 * a stream or a blob, it is smaller than {@link MIN_COMPRESS_BYTES}, or the runtime has no compression to offer.
 */
function compressibleBytes(body: HttpRequestBody | undefined, headers: Record<string, string>): Uint8Array | undefined {
    if (body === undefined || !runtime.isNode) return undefined;
    if (getHeader(headers, 'content-encoding') !== undefined) return undefined;
    if (!isCompressibleContentType(getHeader(headers, 'content-type'))) return undefined;

    const bytes = toBytes(body);
    return bytes && bytes.byteLength >= MIN_COMPRESS_BYTES ? bytes : undefined;
}

/**
 * Sets `cause` on an error that has none, and returns the error. A `cause` that already wraps the error, as an axios
 * error wraps the error of its request body, is left out, since linking it would make the chain circular.
 */
function withCause(error: unknown, cause: unknown): unknown {
    if (!(error instanceof Error) || error.cause !== undefined) return error;
    const seen = new Set<unknown>();
    for (let link = cause; link instanceof Error && !seen.has(link); link = link.cause) {
        if (link === error) return error;
        seen.add(link);
    }
    error.cause = cause;
    return error;
}

/** Views response bytes as a `Uint8Array` without copying them: a `Buffer` in Node.js, which v2 callers rely on. */
function toResponseBytes(body: Uint8Array | ArrayBuffer): Uint8Array {
    if (runtime.isNode && Buffer.isBuffer(body)) return body;
    const bytes = toBytes(body)!;
    return runtime.isNode ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : bytes;
}

function headerValue(value: string | string[] | undefined): string | undefined {
    return Array.isArray(value) ? value[0] : value;
}

function mediaType(contentType: string | undefined): string | undefined {
    return contentType?.split(';', 1)[0].trim().toLowerCase();
}

function isJsonContentType(contentType: string | undefined): boolean {
    return mediaType(contentType) === CONTENT_TYPE_JSON;
}

/**
 * Serializes a request body and sets the `Content-Type` header a JSON body needs. Binary bodies become a `Buffer`
 * in Node.js, sharing the memory of the value passed in, so the compressor can handle them.
 */
function serializeBody(
    data: unknown,
    headers: Record<string, string>,
    stringifyFunctions?: boolean,
): HttpRequestBody | undefined {
    if (data === undefined || data === null) return undefined;
    if (isStream(data)) return data;
    if (isWebStream(data)) return runtime.openStreamBody(data);

    if (isBlob(data)) {
        if (getHeader(headers, 'content-type') === undefined && data.type) headers['Content-Type'] = data.type;
        return data;
    }

    if (isBuffer(data)) {
        // The axios Node.js adapter refuses a body that is neither a `Buffer`, an `ArrayBuffer` nor a string.
        if (!runtime.isNode || Buffer.isBuffer(data)) return data;
        return ArrayBuffer.isView(data)
            ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
            : Buffer.from(data);
    }

    // A string body is already serialized and goes out as it is. Parsing a JSON one to check that it is valid
    // would cost about as much as serializing it did, for a body assembled from thousands of requests.
    if (typeof data === 'string') return data;

    if (typeof data === 'object') {
        if (data instanceof URLSearchParams) {
            if (getHeader(headers, 'content-type') === undefined) {
                headers['Content-Type'] = `${CONTENT_TYPE_FORM_URLENCODED};charset=utf-8`;
            }
            return data.toString();
        }

        // Refusing these is louder than the empty body the JSON fallback below would send.
        const tag = objectTag(data);
        if (UNSERIALIZABLE_OBJECT_TAGS.has(tag)) {
            throw new TypeError(`Unsupported request body type: ${tag}`);
        }

        if (getHeader(headers, 'content-type') === undefined) headers['Content-Type'] = CONTENT_TYPE_JSON;
        const contentType = getHeader(headers, 'content-type');
        if (mediaType(contentType) === CONTENT_TYPE_FORM_URLENCODED) return toFormUrlEncoded(data);
        const withFunctions = stringifyFunctions && isJsonContentType(contentType);
        return JSON.stringify(data, withFunctions ? stringifyFunctionReplacer : undefined);
    }

    throw new TypeError(`Unsupported request body type: ${typeof data}`);
}

function objectTag(value: object): string {
    return Object.prototype.toString.call(value).slice('[object '.length, -1);
}

function stringifyFunctionReplacer(_key: string, value: unknown): unknown {
    return typeof value === 'function' ? value.toString() : value;
}

/**
 * Form-encodes an object the way HTML forms and axios do: nested objects as `key[sub]`, arrays of plain values as
 * repeated `key[]`, arrays holding objects or arrays as indexed `key[0]`, binary values base64-encoded, dates in
 * ISO 8601, and `null` and `undefined` fields left out.
 */
function toFormUrlEncoded(data: object): string {
    const params = new URLSearchParams();
    const append = (key: string, value: unknown) => {
        if (value === undefined || value === null) return;
        if (value instanceof Date) params.append(key, value.toISOString());
        else if (isBuffer(value)) params.append(key, binaryToBase64(value));
        else if (Array.isArray(value)) {
            // An item spanning several fields needs its own index, otherwise the items merge into one on the
            // receiving side: `list[]=` twice reads back as a single object with an array-valued field.
            const indexed = value.some(spansSeveralFields);
            value.forEach((item, index) => append(indexed ? `${key}[${index}]` : `${key}[]`, item));
        } else if (typeof value === 'object') {
            Object.entries(value).forEach(([sub, item]) => append(`${key}[${sub}]`, item));
        } else params.append(key, String(value));
    };
    Object.entries(data).forEach(([key, value]) => append(key, value));
    return params.toString();
}

function spansSeveralFields(value: unknown): boolean {
    if (Array.isArray(value)) return true;
    return typeof value === 'object' && value !== null && !(value instanceof Date) && !isBuffer(value);
}

function binaryToBase64(value: Buffer | ArrayBuffer | TypedArray): string {
    const buffer = ArrayBuffer.isView(value)
        ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        : Buffer.from(value);
    return buffer.toString('base64');
}
