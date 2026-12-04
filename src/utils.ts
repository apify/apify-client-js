import type { Readable } from 'node:stream';

import { z } from 'zod';

import type { ApifyApiError } from './apify_api_error.js';
import { NotFoundError } from './apify_api_error.js';
import { parseArgument } from '@apify/validations';
import type { ApifyResponse } from './http_clients/index.js';
import { ResponseValidationError } from './response_validation_error.js';
import type { ListOfRequests, RequestQueueClientListRequestsOptions } from './resource_clients/request_queue.js';
import type { WebhookUpdateData } from './resource_clients/webhook.js';

// @ts-ignore if we enable `resolveJsonModule`, we end up with a `src` folder in `dist`
import packageJson from '../package.json' with { type: 'json' };

/**
 * Smallest request body, in bytes, that is worth compressing. A smaller body already fits in a single network
 * packet, so compressing it costs CPU time without saving a round trip, and the compression format itself can
 * make it larger.
 * @internal
 */
export const MIN_COMPRESS_BYTES = 1024;

const textEncoder = new TextEncoder();

// Only the version, so a bundler can drop the rest of the manifest.
export const { version } = packageJson;

/** Media type prefixes whose payloads carry their own compression, so compressing the request body is wasted work. */
const ALREADY_COMPRESSED_MEDIA_TYPE_PREFIXES = ['audio/', 'image/', 'video/'];

/** Exact media types whose payloads carry their own compression. */
const ALREADY_COMPRESSED_MEDIA_TYPES = new Set([
    'application/epub+zip',
    'application/gzip',
    'application/java-archive',
    'application/vnd.android.package-archive',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.rar',
    'application/x-7z-compressed',
    'application/x-bzip',
    'application/x-bzip2',
    'application/x-gzip',
    'application/x-rar-compressed',
    'application/x-xz',
    'application/x-zip-compressed',
    'application/zip',
    'application/zstd',
    'font/woff',
    'font/woff2',
]);

/** Uncompressed media types that sit under an already-compressed prefix, so compressing them still pays off. */
const COMPRESSIBLE_MEDIA_TYPES = new Set([
    'audio/aiff',
    'audio/basic',
    'audio/l16',
    'audio/l24',
    'audio/midi',
    'audio/vnd.wave',
    'audio/wav',
    'audio/wave',
    'audio/x-aiff',
    'audio/x-wav',
    'image/bmp',
    'image/tiff',
    'image/vnd.adobe.photoshop',
    'image/vnd.microsoft.icon',
    'image/x-icon',
    'image/x-ms-bmp',
]);

/** Structured syntax suffixes marking a media type as text even under an already-compressed prefix (`image/svg+xml`). */
const COMPRESSIBLE_MEDIA_TYPE_SUFFIXES = ['+json', '+xml'];

export { parseArgument };

/**
 * Accepts any non-null, non-array object as a predicate for `z.custom()`.
 * @internal
 */
export function isNonArrayObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Matches any plain object, letting unknown keys through - for payloads whose shape the API
 * validates itself. A `z.custom()` predicate rather than an object schema, so parsing returns
 * the value itself instead of a copy.
 * @internal
 */
export const anyObjectSchema = z.custom<Record<string, unknown>>(isNonArrayObject, {
    error: 'Invalid input: expected an object',
});

// Zod installs its English locale as a module-level side effect but ships `"sideEffects": false`, so
// any tree-shaking bundler drops it and every message degrades to a bare "Invalid input". Passing it
// in per parse keeps them intact without reaching into the zod config the whole process shares.
const { localeError } = z.locales.en();

const RESPONSE_ENVELOPE_SCHEMA = z.object({ data: z.unknown() });

/**
 * Turns a JSON API response into the value a resource method returns: unwraps the `data` envelope and validates the
 * result against `schema`, one of the schemas generated from the OpenAPI specification. The validated copy is what
 * callers get, so it is the schema's output -- unknown fields and unknown enum values included, since the schemas let
 * both through, date-time fields turned into `Date` objects, and URL fields normalized, since `z.url()` hands back the
 * parsed URL's serialization.
 *
 * Throws {@link ResponseValidationError} when the response does not match the specification.
 * @internal
 */
export function parseResponse<R>(response: ApifyResponse, schema: z.ZodType): R {
    const { method = 'GET', url = '' } = response.config;
    const envelope = RESPONSE_ENVELOPE_SCHEMA.safeParse(response.data, { error: localeError });
    if (!envelope.success) {
        throw new ResponseValidationError(envelope.error, response.data, { method, url });
    }
    const { data } = envelope.data;
    const result = schema.safeParse(data, { error: localeError });
    if (!result.success) {
        throw new ResponseValidationError(result.error, data, { method, url });
    }
    return result.data as R;
}

/**
 * Swallows a 404 Not Found API error and rethrows anything else.
 */
export function catchNotFoundOrThrow(err: ApifyApiError): void {
    if (!(err instanceof NotFoundError)) throw err;
}

/**
 * Like `catchNotFoundOrThrow()`, but swallows the 404 only when the client names its resource by ID.
 *
 * A chained client without an ID, such as `run.dataset()` or `run.log()`, requests a path where a 404 can mean either
 * the parent or the default sub-resource is missing. The response cannot tell the two apart, so the error propagates.
 * @internal
 */
export function catchNotFoundForResourceOrThrow(err: ApifyApiError, resourceId: string | undefined): void {
    if (!resourceId) throw err;
    catchNotFoundOrThrow(err);
}

/**
 * Helper function that converts array of webhooks to base64 string
 */
export function stringifyWebhooksToBase64(webhooks?: readonly WebhookUpdateData[]): string | undefined {
    if (!webhooks) return;
    return bytesToBase64(textEncoder.encode(JSON.stringify(webhooks)));
}

/**
 * Encodes bytes as base64. `btoa()` takes a binary string, and the bytes are turned into one in slices,
 * because spreading them all into a single `String.fromCharCode()` call overflows the argument limit on
 * inputs of a few tens of kilobytes.
 */
export function bytesToBase64(bytes: Uint8Array): string {
    const SLICE_LENGTH = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += SLICE_LENGTH) {
        binary += String.fromCharCode(...bytes.subarray(i, i + SLICE_LENGTH));
    }
    return btoa(binary);
}

/**
 * Concatenates byte chunks into one array.
 */
export function concatBytes(chunks: Uint8Array[]): Uint8Array {
    const result = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.length;
    }
    return result;
}

/**
 * Views a request body as bytes: a string is UTF-8 encoded, binary values are viewed in place. Anything else
 * - a stream, a `Blob`, form data - is `undefined`.
 * @internal
 */
export function toBytes(value: unknown): Uint8Array | undefined {
    if (typeof value === 'string') return textEncoder.encode(value);
    if (!isBuffer(value)) return undefined;
    return ArrayBuffer.isView(value)
        ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
        : new Uint8Array(value);
}

/**
 * Decides whether a request body with the given content type is worth compressing.
 *
 * Images, audio, video and archives already carry their own compression. Running them through brotli, gzip or
 * zstd burns CPU, holds a second full copy of the body in memory, and usually produces output slightly larger than
 * the input. Formats that are raw despite such a media type, for example `image/bmp` or `audio/wav`, are still
 * compressed. A body with no content type is assumed to be compressible.
 * @internal
 */
export function isCompressibleContentType(contentType?: string): boolean {
    if (!contentType) return true;

    // `Content-Type` is case-insensitive and may carry parameters, for example `text/plain; charset=utf-8`.
    const mediaType = contentType.split(';', 1)[0].trim().toLowerCase();

    if (COMPRESSIBLE_MEDIA_TYPES.has(mediaType)) return true;
    if (COMPRESSIBLE_MEDIA_TYPE_SUFFIXES.some((suffix) => mediaType.endsWith(suffix))) return true;

    if (ALREADY_COMPRESSED_MEDIA_TYPES.has(mediaType)) return false;
    return !ALREADY_COMPRESSED_MEDIA_TYPE_PREFIXES.some((prefix) => mediaType.startsWith(prefix));
}

/**
 * Reads an environment variable, on runtimes that have them.
 */
export function getEnv(name: string): string | undefined {
    return typeof process !== 'undefined' ? process.env?.[name] : undefined;
}

/**
 * Returns the UTF-8 byte length of a string.
 */
export function utf8ByteLength(value: string): number {
    return textEncoder.encode(value).byteLength;
}

/**
 * Splits JSON-serialized items into consecutive batches of at most `maxCount` items, each of which fits into a JSON
 * array body - the items joined by commas between brackets - of at most `maxByteLength` bytes. The `byteLength` of an
 * item is the UTF-8 byte length of its serialization. An item too large for a body of its own still gets one, so a
 * caller that cannot send such an item has to reject it beforehand.
 */
export function splitIntoJsonArrayBatches<T extends { byteLength: number }>(
    items: readonly T[],
    { maxCount, maxByteLength }: { maxCount: number; maxByteLength: number },
): T[][] {
    const batches: T[][] = [];
    let batch: T[] = [];
    // One byte for the opening bracket; each item then adds its own bytes plus one for the comma or the closing
    // bracket that follows it.
    let byteLength = 1;
    for (const item of items) {
        if (batch.length > 0 && (batch.length >= maxCount || byteLength + item.byteLength + 1 > maxByteLength)) {
            batches.push(batch);
            batch = [];
            byteLength = 1;
        }
        batch.push(item);
        byteLength += item.byteLength + 1;
    }
    if (batch.length > 0) batches.push(batch);

    return batches;
}

export function isBuffer(value: unknown): value is Buffer | ArrayBuffer | TypedArray {
    // Tag checks rather than `instanceof`, to also match buffers from another realm. `isView()`
    // additionally covers `DataView`, which is not raw binary content.
    if (ArrayBuffer.isView(value)) return !isTagged(value, 'DataView');
    return isTagged(value, 'ArrayBuffer');
}

/**
 * Whether a value is a `Blob`, a `File` included. Unlike a stream, a blob can be read again for every attempt of a
 * request, so a request with a blob body can be retried.
 */
export function isBlob(value: unknown): value is Blob {
    return isTagged(value, 'Blob') || isTagged(value, 'File');
}

function isTagged(value: unknown, tag: string): boolean {
    return Object.prototype.toString.call(value) === `[object ${tag}]`;
}

/**
 * Whether a value is a web `ReadableStream`, which is what the callers get for a streamed response and may pass
 * on as a request body.
 */
export function isWebStream(value: unknown): value is ReadableStream<Uint8Array> {
    return isTagged(value, 'ReadableStream');
}

export function isStream(value: unknown): value is Readable {
    if (value === null || typeof value !== 'object') return false;
    const { on, pipe } = value as Partial<Readable>;
    return typeof on === 'function' && typeof pipe === 'function';
}

/**
 * Whether a value is a stream of either kind, which a request can send only once.
 */
export function isAnyStream(value: unknown): value is Readable | ReadableStream<Uint8Array> {
    return isStream(value) || isWebStream(value);
}

/**
 * Helper class to create async iterators from paginated list endpoints.
 */
export class RequestQueuePaginationIterator {
    readonly #maxPageLimit: number;

    readonly #getPage: (opts: RequestQueueClientListRequestsOptions) => Promise<ListOfRequests>;

    readonly #limit?: number;

    readonly #cursor?: string;

    constructor(options: RequestQueuePaginationIteratorOptions) {
        this.#maxPageLimit = options.maxPageLimit;
        this.#limit = options.limit;
        this.#cursor = options.cursor;
        this.#getPage = options.getPage;
    }

    async *[Symbol.asyncIterator](): AsyncIterator<ListOfRequests> {
        let nextCursor = this.#cursor;
        let iterateItemCount = 0;
        while (true) {
            const pageLimit = this.#limit
                ? Math.min(this.#maxPageLimit, this.#limit - iterateItemCount)
                : this.#maxPageLimit;

            const page: ListOfRequests = await this.#getPage({
                limit: pageLimit,
                cursor: nextCursor,
            });
            // There are no more pages to iterate
            if (page.items.length === 0) return;
            yield page;
            iterateItemCount += page.items.length;
            // Limit reached stopping to iterate
            if ((this.#limit && iterateItemCount >= this.#limit) || !page.nextCursor) return;

            nextCursor = page.nextCursor;
        }
    }
}

/**
 * Options for creating a pagination iterator.
 */
export interface RequestQueuePaginationIteratorOptions {
    maxPageLimit: number;
    getPage: (opts: RequestQueueClientListRequestsOptions) => Promise<ListOfRequests>;
    limit?: number;
    cursor?: string;
}

/**
 * Standard pagination options for API requests.
 */
export interface PaginationOptions {
    /** Position of the first returned entry. */
    offset?: number;
    /** Maximum number of entries requested. */
    limit?: number;
    /** Maximum number of items returned in one API response. Relevant in the context of asyncIterator, the iterator
     * will fetch results in chunks of this size from API and yield them one by one. It will stop fetching once the
     * limit is reached or once all items from API have been fetched.
     *
     * Chunk size is usually limited by API. Minimum of those two limits will be used.
     *
     * Without `chunkSize`, each request gets the API's default page size, capped by the remaining `limit`. Dataset
     * items have no default limit, so iterating `DatasetClient.listItems()` without `chunkSize` loads the whole
     * dataset, or all `limit` items, in one response. Pass `chunkSize` to iterate a large dataset.
     * @since Added in 2.21.0
     * */
    chunkSize?: number;
}

/**
 * The smaller of two page limits, for the `limit` query parameter. The API treats a `limit` of 0 as unset, so 0 here
 * means no limit and loses to any other value.
 * @internal
 */
export function minForLimitParam(a: number | undefined, b: number | undefined): number | undefined {
    if (a === 0) a = undefined;
    if (b === 0) b = undefined;
    if (a === undefined) return b;
    if (b === undefined) return a;
    return Math.min(a, b);
}

/**
 * Schema shape of {@link PaginationOptions}, to spread into every paginating client's list schema. One
 * copy stops it drifting from the interface.
 * @internal
 */
export const paginationOptionsShape = {
    limit: z.number().min(0).optional(),
    offset: z.number().min(0).optional(),
    chunkSize: z.number().positive().optional(),
};

/**
 * Standard paginated response format.
 *
 * @template Data - The type of items in the response
 */
export interface PaginatedResponse<Data> {
    /** Total count of entries. */
    total: number;
    /** Entries. */
    items: Data[];
}

/**
 * Paginated list with detailed pagination information.
 *
 * Used primarily for Dataset items and other list operations that support
 * offset-based pagination and field transformations.
 *
 * @template Data - The type of items in the list
 */
export interface PaginatedList<Data> extends PaginatedResponse<Data> {
    /**
     * Number of entries on this page. On a page from {@link DatasetClient.listItems}, the number of dataset rows the
     * API scanned for it, or the number of items returned when that is larger. Filters (`clean`, `skipEmpty`) can
     * leave it above `items.length`. The next page starts at `offset + Math.min(count, limit)`; the cap matters only
     * with `unwind`, which can return more items than the rows scanned.
     */
    count: number;
    /** Position of the first returned entry in the dataset. */
    offset: number;
    /** Maximum number of dataset entries requested. */
    limit: number;
    /** Should the results be in descending order. */
    desc: boolean;
}

/**
 * Type representing both a Promise of a paginated list and an async iterable.
 *
 * Allows both awaiting the first page and iterating through all pages.
 *
 * @template T - The type of items in the paginated list
 */
export type PaginatedIterator<T> = Promise<PaginatedList<T>> & AsyncIterable<T>;

export function cast<T>(input: unknown): T {
    return input as T;
}

export function asArray<T>(value: T | T[]): T[] {
    if (Array.isArray(value)) {
        return value;
    }

    return [value];
}

/**
 * Generic dictionary type (key-value map).
 *
 * @template T - The type of values in the dictionary
 * @since Added in 2.0.4
 */
export type Dictionary<T = unknown> = Record<PropertyKey, T>;

/**
 * Utility type that makes specific keys optional while preserving union types.
 *
 * @template T - The base type
 * @template K - Keys to make optional
 */
export type DistributiveOptional<T, K extends keyof T> = T extends any ? Omit<T, K> & Partial<Pick<T, K>> : never;

/**
 * Adds query parameters to a given URL based on the provided options object.
 */
export function applyQueryParamsToUrl(
    url: URL,
    options?: Record<string, string | number | boolean | string[] | undefined>,
) {
    for (const [key, value] of Object.entries(options ?? {})) {
        // skip undefined values
        if (value === undefined) continue;
        // join array values with a comma
        if (Array.isArray(value)) {
            url.searchParams.set(key, value.join(','));
            continue;
        }
        url.searchParams.set(key, String(value));
    }
    return url;
}

const pathSegmentSchema = z
    .string()
    .nonempty()
    .refine((v) => v !== '.' && v !== '..', { error: 'URL path must not contain dot segments' });

/**
 * Percent-encodes a caller-supplied URL path segment so it cannot restructure the request path.
 *
 * Empty strings and dot segments are rejected instead of encoded, because URL parsers resolve
 * dot segments after decoding - `records/%2E%2E` collapses to the parent endpoint just like `records/..`.
 */
export function toPathSegment(value: string): string {
    const valueParsed = parseArgument(value, pathSegmentSchema);
    return encodeURIComponent(valueParsed);
}

/**
 * Builds a URL path from segments. A plain string is used as-is, so literal paths such as
 * `requests/batch` keep their separators; an array has each of its segments encoded individually.
 */
export function toPath(path: string | string[]): string {
    return Array.isArray(path) ? path.map(toPathSegment).join('/') : path;
}

/**
 * Resolves after `millis`, or right away once `signal` aborts.
 * @internal
 */
export async function sleep(millis: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        if (signal?.aborted) {
            resolve();
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, millis);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * Any string, written so that a union with string literals keeps suggesting the literals.
 * @since Added in 3.0.0
 */
export type AnyString = string & {};

/**
 * Any valid JSON value.
 * @since Added in 3.0.0
 */
export type JsonValue =
    | string
    | number
    | boolean
    | null
    | { [Key in string]: JsonValue }
    | JsonValue[]
    | readonly JsonValue[];

/**
 * Any JSON object.
 * @internal
 */
export type JsonObject = { [Key in string]: JsonValue };

/**
 * Any JSON array.
 * @internal
 */
export type JsonArray = JsonValue[] | readonly JsonValue[];

/**
 * Any typed array, such as `Uint8Array` or `Float64Array`.
 * @since Added in 3.0.0
 */
export type TypedArray =
    | Int8Array
    | Uint8Array
    | Uint8ClampedArray
    | Int16Array
    | Uint16Array
    | Int32Array
    | Uint32Array
    | Float32Array
    | Float64Array
    | BigInt64Array
    | BigUint64Array;
