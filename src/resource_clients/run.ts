import { z } from 'zod';

import type { RUN_GENERAL_ACCESS } from '@apify/consts';
import { ACT_JOB_TERMINAL_STATUSES } from '@apify/consts';
import { LEVELS, Log } from '@apify/log';

import type { ApiClientOptionsWithOptionalResourcePath } from '../base/api_client.js';
import { ResourceClient } from '../base/resource_client.js';
import type { ApifyRequestConfig, ApifyResponse } from '../http_clients/index.js';
import type { TimeoutOptions } from '../timeouts.js';
import * as schemas from '../schemas.js';
import { resolveStreamedLogSince } from '../streamed_log_since.js';
import { optionalSignalSchema, optionalTimeoutSchema, timeoutOptionsSchema, timeoutOptionsShape } from '../timeouts.js';
import { runtime } from '#runtime';
import type { PaginatedList, PaginationOptions } from '../utils.js';
import { anyObjectSchema, paginationOptionsShape, parseArgument, parseResponse } from '../utils.js';
import type { ActorInput, Run } from './actor.js';
import { DatasetClient } from './dataset.js';
import { KeyValueStoreClient } from './key_value_store.js';
import { LogClient, LoggerActorRedirect, StreamedLog } from './log.js';
import { RequestQueueClient } from './request_queue.js';

const RUN_CHARGE_IDEMPOTENCY_HEADER = 'idempotency-key';

const getOptionsSchema = z.strictObject({ waitForFinish: z.number().optional(), ...timeoutOptionsShape });
const abortOptionsSchema = z.strictObject({ gracefully: z.boolean().optional(), ...timeoutOptionsShape });
const targetActorIdSchema = z.string();
const metamorphOptionsSchema = z.strictObject({
    contentType: z.string().optional(),
    build: z.string().optional(),
    ...timeoutOptionsShape,
});
const resurrectOptionsSchema = z.strictObject({
    build: z.string().optional(),
    memory: z.number().optional(),
    runTimeoutSecs: z.number().optional(),
    maxItems: z.number().optional(),
    maxTotalChargeUsd: z.number().optional(),
    restartOnError: z.boolean().optional(),
    ...timeoutOptionsShape,
});
const chargeOptionsSchema = z.strictObject({
    eventName: z.string(),
    count: z.number().default(1),
    idempotencyKey: z.string().optional(),
    requestId: z.string().optional(),
    ...timeoutOptionsShape,
});
const waitForFinishOptionsSchema = z.strictObject({ waitSecs: z.number().optional(), ...timeoutOptionsShape });
const iterateDatasetItemsOptionsSchema = z.strictObject({
    clean: z.boolean().optional(),
    fields: z.array(z.string()).optional(),
    omit: z.array(z.string()).optional(),
    ...paginationOptionsShape,
    skipEmpty: z.boolean().optional(),
    skipHidden: z.boolean().optional(),
    unwind: z.array(z.string()).optional(),
    pollIntervalSecs: z.number().min(0).optional(),
    ...timeoutOptionsShape,
});

const DEFAULT_ITERATE_CHUNK_SIZE = 1000;

/**
 * Client for managing a specific Actor run.
 *
 * Provides methods to get run details, abort, metamorph, resurrect, wait for completion,
 * and access the run's dataset, key-value store, request queue, and logs.
 *
 * @example
 * ```javascript
 * const client = new ApifyClient({ token: 'my-token' });
 * const runClient = client.run('my-run-id');
 *
 * // Get run details
 * const run = await runClient.get();
 *
 * // Wait for the run to finish
 * const finishedRun = await runClient.waitForFinish();
 *
 * // Access the run's dataset
 * const { items } = await runClient.dataset().listItems();
 * ```
 *
 * @see https://docs.apify.com/platform/actors/running/runs-and-builds
 */
export class RunClient extends ResourceClient {
    /**
     * @hidden
     */
    constructor(options: ApiClientOptionsWithOptionalResourcePath) {
        super({
            ...options,
            resourcePath: options.resourcePath || 'actor-runs',
        });
    }

    /**
     * Gets the Actor run object from the Apify API.
     *
     * @param options - Get options
     * @param options.waitForFinish - Maximum time to wait (in seconds, max 60s) for the run to finish on the API side before returning. Default is 0 (returns immediately).
     * @param options.timeoutSecs - Timeout for the API request. Default is `'short'`, extended to cover `waitForFinish`
     * when the API is asked to hold the response.
     * @returns The Run object, or `undefined` if it does not exist
     * @see https://docs.apify.com/api/v2/actor-run-get
     *
     * @example
     * ```javascript
     * // Get run status immediately
     * const run = await client.run('run-id').get();
     * console.log(`Status: ${run.status}`);
     *
     * // Wait up to 60 seconds for run to finish
     * const run = await client.run('run-id').get({ waitForFinish: 60 });
     * ```
     */
    async get(options: RunGetOptions = {}): Promise<Run | undefined> {
        const { timeoutSecs, signal, ...params } = parseArgument(options, getOptionsSchema, 'RunGetOptions');

        return this.getResource(
            schemas.Run(),
            params,
            this.timeoutForWaitForFinish(timeoutSecs, 'short', params.waitForFinish),
            signal,
        );
    }

    /**
     * Aborts the Actor run.
     *
     * @param options - Abort options
     * @param options.gracefully - If `true`, the Actor run will abort gracefully - it can send status messages and perform cleanup. Default is `false` (immediate abort).
     * @param options.timeoutSecs - Timeout for the API request. Default is `'medium'`.
     * @returns The updated Run object with `ABORTING` or `ABORTED` status
     * @see https://docs.apify.com/api/v2/actor-run-abort-post
     *
     * @example
     * ```javascript
     * // Abort immediately
     * await client.run('run-id').abort();
     *
     * // Abort gracefully (allows cleanup)
     * await client.run('run-id').abort({ gracefully: true });
     * ```
     */
    async abort(options: RunAbortOptions = {}): Promise<Run> {
        const {
            timeoutSecs = 'medium',
            signal,
            ...params
        } = parseArgument(options, abortOptionsSchema, 'RunAbortOptions');

        const response = await this.httpClient.call({
            url: this.buildUrl('abort'),
            method: 'POST',
            params: this.buildParams(params),
            timeoutSecs,
            signal,
        });

        return parseResponse(response, schemas.Run());
    }

    /**
     * Deletes the Actor run.
     *
     * @param options - Request options
     * @param options.timeoutSecs - Timeout for the API request. Default is `'short'`.
     * @see https://docs.apify.com/api/v2/actor-run-delete
     * @since Added in 2.8.1
     */
    async delete(options: TimeoutOptions = {}): Promise<void> {
        const { timeoutSecs = 'short', signal } = parseArgument(options, timeoutOptionsSchema, 'TimeoutOptions');

        return this.deleteResource(timeoutSecs, signal);
    }

    /**
     * Transforms the Actor run into a run of another Actor (metamorph).
     *
     * This operation preserves the run ID, storages (dataset, key-value store, request queue),
     * and resource allocation. The run effectively becomes a run of the target Actor with new input.
     * This is useful for chaining Actor executions or implementing complex workflows.
     *
     * Only the run itself can metamorph: the client must use the run's own API token, which the run gets
     * in the `APIFY_TOKEN` environment variable. With any other token, the API rejects the request.
     *
     * @param targetActorId - ID or username/name of the target Actor
     * @param input - Input for the target Actor: an object or array serialized to JSON, or raw bytes sent as they
     *                are. Omit it to metamorph without input.
     * @param options - Metamorph options
     * @param options.build - Tag or number of the target Actor's build to run. Default is the target Actor's default build.
     * @param options.timeoutSecs - Timeout for the API request. Default is `'medium'`.
     * @returns The metamorphed Run object (same ID, but now running the target Actor)
     * @see https://docs.apify.com/api/v2/actor-run-metamorph-post
     *
     * @example
     * ```javascript
     * // Inside the run: transform it into another Actor
     * const client = new ApifyClient({ token: process.env.APIFY_TOKEN });
     * const metamorphedRun = await client.run(process.env.ACTOR_RUN_ID).metamorph(
     *   'target-actor-id',
     *   { url: 'https://example.com' }
     * );
     * console.log(`Run ${metamorphedRun.id} is now running ${metamorphedRun.actId}`);
     * ```
     */
    async metamorph(targetActorId: string, input?: ActorInput, options: RunMetamorphOptions = {}): Promise<Run> {
        parseArgument(targetActorId, targetActorIdSchema);
        const parsed = parseArgument(options, metamorphOptionsSchema, 'RunMetamorphOptions');

        const safeTargetActorId = this.toSafeId(targetActorId);

        const params = {
            targetActorId: safeTargetActorId,
            build: parsed.build,
        };

        const request: ApifyRequestConfig = {
            url: this.buildUrl('metamorph'),
            method: 'POST',
            data: input,
            params: this.buildParams(params),
            // Actor input may carry page functions, which plain JSON serialization would drop.
            stringifyFunctions: true,
            timeoutSecs: parsed.timeoutSecs ?? 'medium',
            signal: parsed.signal,
        };

        if (parsed.contentType) {
            request.headers = {
                'content-type': parsed.contentType,
            };
        }

        const response = await this.httpClient.call(request);
        return parseResponse(response, schemas.Run());
    }

    /**
     * Reboots the Actor run.
     *
     * Rebooting restarts the Actor's Docker container while preserving the run ID and storages.
     * This can be useful to recover from certain errors or to force the Actor to restart
     * with a fresh environment.
     *
     * @param options - Request options
     * @param options.timeoutSecs - Timeout for the API request. Default is `'medium'`.
     * @returns The updated Run object
     * @see https://docs.apify.com/api/v2/actor-run-reboot-post
     *
     * @example
     * ```javascript
     * const run = await client.run('run-id').reboot();
     * ```
     * @since Added in 2.8.0
     */
    async reboot(options: TimeoutOptions = {}): Promise<Run> {
        const { timeoutSecs = 'medium', signal } = parseArgument(options, timeoutOptionsSchema, 'TimeoutOptions');

        const request: ApifyRequestConfig = {
            url: this.buildUrl('reboot'),
            method: 'POST',
            timeoutSecs,
            signal,
        };

        const response = await this.httpClient.call(request);
        return parseResponse(response, schemas.Run());
    }

    /**
     * Updates the Actor run with specified fields.
     *
     * @param newFields - Fields to update
     * @param newFields.statusMessage - Custom status message to display (e.g., "Processing page 10/100")
     * @param newFields.isStatusMessageTerminal - If `true`, the status message is final and won't be overwritten. Default is `false`.
     * @param newFields.generalAccess - General resource access level ('FOLLOW_USER_SETTING', 'ANYONE_WITH_ID_CAN_READ' or 'RESTRICTED')
     * @param options - Request options
     * @param options.timeoutSecs - Timeout for the API request. Default is `'short'`.
     * @returns The updated Run object
     *
     * @example
     * ```javascript
     * // Set a status message
     * await client.run('run-id').update({
     *   statusMessage: 'Processing items: 50/100'
     * });
     * ```
     * @since Added in 2.6.0
     */
    async update(newFields: RunUpdateOptions, options: TimeoutOptions = {}): Promise<Run> {
        parseArgument(newFields, anyObjectSchema);
        const { timeoutSecs = 'short', signal } = parseArgument(options, timeoutOptionsSchema, 'TimeoutOptions');

        return this.updateResource(schemas.Run(), newFields, timeoutSecs, signal);
    }

    /**
     * Resurrects a finished Actor run, starting it again with the same settings.
     *
     * This creates a new run with the same configuration as the original run. The original
     * run's storages (dataset, key-value store, request queue) are preserved and reused.
     *
     * @param options - Resurrection options (override original run settings)
     * @param options.build - Tag or number of the build to use. If not provided, uses the original run's build.
     * @param options.memory - Memory in megabytes. If not provided, uses the original run's memory.
     * @param options.runTimeoutSecs - Timeout for the resurrected run in seconds. If not provided, uses the original run's timeout.
     * @param options.maxItems - Maximum number of dataset items (pay-per-result Actors).
     * @param options.maxTotalChargeUsd - Maximum cost in USD (pay-per-event Actors).
     * @param options.restartOnError - Whether to restart on error.
     * @param options.timeoutSecs - Timeout for the API request. Default is `'medium'`.
     * @returns The new (resurrected) Run object
     * @see https://docs.apify.com/api/v2/post-resurrect-run
     *
     * @example
     * ```javascript
     * // Resurrect a failed run with more memory
     * const newRun = await client.run('failed-run-id').resurrect({ memory: 2048 });
     * console.log(`New run started: ${newRun.id}`);
     * ```
     */
    async resurrect(options: RunResurrectOptions = {}): Promise<Run> {
        const {
            timeoutSecs = 'medium',
            signal,
            runTimeoutSecs,
            ...params
        } = parseArgument(options, resurrectOptionsSchema, 'RunResurrectOptions');

        const response = await this.httpClient.call({
            url: this.buildUrl('resurrect'),
            method: 'POST',
            // The API's `timeout` parameter bounds the run, not the request.
            params: this.buildParams({ ...params, timeout: runTimeoutSecs }),
            timeoutSecs,
            signal,
        });

        return parseResponse(response, schemas.Run());
    }

    /**
     * Charges the Actor run for a specific event.
     *
     * @param options - Charge options including event name and count.
     * @param options.eventName - **Required.** Name of the event to charge for.
     * @param options.count - Number of times to charge the event. Default is 1.
     * @param options.idempotencyKey - Optional key to ensure the charge is not duplicated. If not provided, one is auto-generated.
     * @param options.requestId - ID of the Server Actor request being charged, from the `X-Actor-Request-ID` header of the incoming request. Required for multi-tenant Server Actor runs.
     * @param options.timeoutSecs - Timeout for the API request. Default is `'short'`.
     * @returns Empty response object.
     * @see https://docs.apify.com/api/v2/post-charge-run
     * @since Added in 2.11.0
     */
    async charge(options: RunChargeOptions): Promise<ApifyResponse<Record<string, never>>> {
        const {
            eventName,
            count,
            idempotencyKey: providedIdempotencyKey,
            timeoutSecs = 'short',
            requestId,
            signal,
        } = parseArgument(options, chargeOptionsSchema, 'RunChargeOptions');

        /** To avoid duplicates during the same milisecond, doesn't need to by crypto-secure. */
        const randomSuffix = (Math.random() + 1).toString(36).slice(3, 8);
        const idempotencyKey = providedIdempotencyKey ?? `${this.id}-${eventName}-${Date.now()}-${randomSuffix}`;

        const request: ApifyRequestConfig = {
            url: this.buildUrl('charge'),
            method: 'POST',
            data: {
                eventName,
                count,
                requestId,
            },
            headers: {
                [RUN_CHARGE_IDEMPOTENCY_HEADER]: idempotencyKey,
            },
            timeoutSecs,
            signal,
        };
        const response = await this.httpClient.call(request);
        return response;
    }

    /**
     * Waits for the Actor run to finish and returns the finished Run object.
     *
     * The promise resolves when the run reaches a terminal state (`SUCCEEDED`, `FAILED`, `ABORTED`, or `TIMED-OUT`).
     * If `waitSecs` is provided and the timeout is reached, the promise resolves with the unfinished
     * Run object (status will be `RUNNING` or `READY`). The promise is NOT rejected based on run status.
     *
     * Unlike the `waitForFinish` parameter in {@link get}, this method can wait indefinitely
     * by polling the run status. It uses the `waitForFinish` parameter internally (max 60s per call)
     * and continuously polls until the run finishes or the timeout is reached.
     * Rejects with a {@link NotFoundError} if the run keeps returning 404 for 3 seconds.
     *
     * @param options - Wait options
     * @param options.waitSecs - Maximum time to wait for the run to finish, in seconds. If the limit is reached, the returned promise resolves to a run object that will have status `READY` or `RUNNING`. If omitted, waits indefinitely.
     * @param options.timeoutSecs - Timeout for each polling API request. Default is `'noTimeout'`.
     * @returns The Run object (finished or still running if the timeout was reached)
     *
     * @example
     * ```javascript
     * // Wait indefinitely for run to finish
     * const run = await client.run('run-id').waitForFinish();
     * console.log(`Run finished with status: ${run.status}`);
     *
     * // Wait up to 5 minutes
     * const run = await client.run('run-id').waitForFinish({ waitSecs: 300 });
     * if (run.status === 'SUCCEEDED') {
     *   console.log('Run succeeded!');
     * }
     * ```
     */
    async waitForFinish(options: RunWaitForFinishOptions = {}): Promise<Run> {
        const parsed = parseArgument(options, waitForFinishOptionsSchema, 'RunWaitForFinishOptions');

        return this.waitForJobFinish(schemas.Run(), parsed);
    }

    /**
     * Returns a client for the default dataset of this Actor run.
     *
     * A 404 from this client throws an `ApifyApiError`, since the run itself may be what is missing.
     *
     * @returns A client for accessing the run's default dataset
     * @see https://docs.apify.com/api/v2/actor-run-get
     *
     * @example
     * ```javascript
     * // Access run's dataset
     * const { items } = await client.run('run-id').dataset().listItems();
     * ```
     */
    dataset(): DatasetClient {
        return new DatasetClient(
            this.subResourceOptions({
                resourcePath: 'dataset',
            }),
        );
    }

    /**
     * Returns a client for the default key-value store of this Actor run.
     *
     * `get()` and `delete()` throw an `ApifyApiError` on a 404, since the run itself may be what is missing. Record
     * lookups such as `getRecord()` read a 404 as a missing record.
     *
     * @returns A client for accessing the run's default key-value store
     * @see https://docs.apify.com/api/v2/actor-run-get
     *
     * @example
     * ```javascript
     * // Access run's key-value store
     * const output = await client.run('run-id').keyValueStore().getRecord('OUTPUT');
     * ```
     */
    keyValueStore(): KeyValueStoreClient {
        return new KeyValueStoreClient(
            this.subResourceOptions({
                resourcePath: 'key-value-store',
            }),
        );
    }

    /**
     * Returns a client for the default Request queue of this Actor run.
     *
     * `get()` and `delete()` throw an `ApifyApiError` on a 404, since the run itself may be what is missing.
     * `getRequest()` reads a 404 as a missing request.
     *
     * @returns A client for accessing the run's default Request queue
     * @see https://docs.apify.com/api/v2/actor-run-get
     *
     * @example
     * ```javascript
     * // Access run's Request queue
     * const { items } = await client.run('run-id').requestQueue().listHead();
     * ```
     */
    requestQueue(): RequestQueueClient {
        return new RequestQueueClient(
            this.subResourceOptions({
                resourcePath: 'request-queue',
            }),
        );
    }

    /**
     * Returns a client for accessing the log of this Actor run.
     *
     * A 404 from this client throws an `ApifyApiError`, since the run itself may be what is missing.
     *
     * @returns A client for accessing the run's log
     * @see https://docs.apify.com/api/v2/actor-run-get
     *
     * @example
     * ```javascript
     * // Get run log
     * const log = await client.run('run-id').log().get();
     * console.log(log);
     * ```
     */
    log(): LogClient {
        return new LogClient(
            this.subResourceOptions({
                resourcePath: 'log',
            }),
        );
    }

    /**
     * Get StreamedLog for convenient streaming of the run log and their redirection.
     *
     * When the log stream is cut off while the run is still going, for example after the run has logged nothing for
     * several minutes, the stream is reopened and the redirection resumes after the last redirected message.
     *
     * @param options - Streaming options
     * @param options.toLog - Log instance to redirect the run log to. Use `'default'` for a preconfigured one, or `null` to disable the redirection.
     * @param options.since - Redirect only the log messages logged at this time or later. By default, the whole log is redirected.
     * @param options.fromStart - Deprecated, use `since` instead. `true` is the same as no `since`, and `false` the same as `since: new Date()`.
     * @param options.timeoutSecs - Timeout for the API requests that fetch the run and its Actor. Default is `'long'`.
     * @since Added in 2.20.0
     */
    async getStreamedLog(options: GetStreamedLogOptions = {}): Promise<StreamedLog | undefined> {
        parseArgument(options.timeoutSecs, optionalTimeoutSchema);
        parseArgument(options.signal, optionalSignalSchema);
        const since = resolveStreamedLogSince(options, this.httpClient.logger, 'GetStreamedLogOptions');

        const { timeoutSecs = 'long', signal } = options;
        let { toLog } = options;
        if (toLog === null || !runtime.isNode) {
            // Explicitly no logging or not in Node.js
            return undefined;
        }
        if (toLog === undefined || toLog === 'default') {
            // Create default StreamedLog
            // Get actor name and run id
            const runData = await this.get({ timeoutSecs, signal });
            const runId = runData?.id ?? '';

            const actorId = runData?.actId ?? '';
            // `apifyClient.actor()` rejects an empty ID, which is what a run that could not be read leaves here.
            const actorData = actorId ? await this.apifyClient.actor(actorId).get({ timeoutSecs, signal }) : undefined;
            const actorName = actorData?.name ?? '';
            const name = [actorName, `runId:${runId}`].filter(Boolean).join(' ');

            toLog = new Log({ level: LEVELS.DEBUG, prefix: `${name} -> `, logger: new LoggerActorRedirect() });
        }

        return new StreamedLog({ logClient: this.log(), toLog, since, signal });
    }

    /**
     * Iterates over the items of the run's default dataset while the run is still producing them.
     *
     * While the run has not finished, each poll yields the rows below the dataset's `itemCount` and then waits up to
     * `pollIntervalSecs` for the run to finish, so the last rows are read as soon as it does. Each page is requested
     * with a `limit` that ends at `itemCount`, so it covers exactly the rows it asks for, whatever the filters or
     * `unwind` do to the items. `itemCount` lags a few seconds behind
     * the pushed items, so once the run reaches a terminal status, the rows past it are read a page at a time until
     * none are left, and the iterator returns. On a `lastRun()` client, the iterator sticks to the run that its first
     * request resolves to.
     *
     * @param options - Iteration options
     * @param options.offset - Number of rows to skip from the beginning. Default is 0.
     * @param options.limit - Maximum number of dataset rows to scan. Fewer items are yielded when filters drop some,
     * more when `unwind` splits a row into several. Default is no limit.
     * @param options.clean - If `true`, returns only non-empty items and skips hidden fields. Default is `false`.
     * @param options.fields - Array of field names to include in the results. Omits all other fields.
     * @param options.omit - Array of field names to exclude from the results.
     * @param options.unwind - Array of field names to unwind. Each array value creates a separate item.
     * @param options.skipEmpty - If `true`, skips empty items. Default is `false`.
     * @param options.skipHidden - If `true`, skips hidden fields (fields starting with `#`). Default is `false`.
     * @param options.chunkSize - Maximum number of dataset rows requested per API call. Default is 1000.
     * @param options.pollIntervalSecs - How long to wait for the run to finish between polls, in seconds. Default is 5.
     * @param options.timeoutSecs - Timeout for each API request. Default is `'long'`.
     * @returns An async iterable of the dataset items
     * @see https://docs.apify.com/api/v2/dataset-items-get
     *
     * @example
     * ```javascript
     * for await (const item of client.run('run-id').iterateDatasetItems()) {
     *     console.log(item);
     * }
     * ```
     */
    async *iterateDatasetItems<Data extends Record<string | number, any> = Record<string | number, unknown>>(
        options: RunIterateDatasetItemsOptions = {},
    ): AsyncGenerator<Data, void, undefined> {
        const {
            offset,
            limit,
            chunkSize,
            pollIntervalSecs = 5,
            timeoutSecs = 'long',
            signal,
            ...itemOptions
        } = parseArgument(options, iterateDatasetItemsOptionsSchema, 'RunIterateDatasetItemsOptions');
        const pageSize = chunkSize || DEFAULT_ITERATE_CHUNK_SIZE;
        let position = offset ?? 0;
        const end = limit ? position + limit : undefined;

        let run = await this.get({ timeoutSecs, signal });
        // A `lastRun()` client resolves `runs/last` on each request, so a newer run would swap the dataset mid-iteration.
        const runClient = run && run.id !== this.id ? this.apifyClient.run(run.id) : this;
        const datasetClient = runClient.dataset() as DatasetClient<Data>;
        const listPage = async (pageOffset: number, pageLimit: number): Promise<PaginatedList<Data>> =>
            datasetClient.listItems({ ...itemOptions, offset: pageOffset, limit: pageLimit, timeoutSecs, signal });

        while (true) {
            const isFinished =
                !run || ACT_JOB_TERMINAL_STATUSES.includes(run.status as (typeof ACT_JOB_TERMINAL_STATUSES)[number]);
            const dataset = await datasetClient.get({ timeoutSecs, signal });
            let itemCount = dataset?.itemCount ?? 0;
            if (end !== undefined) itemCount = Math.min(itemCount, end);

            while (position < itemCount) {
                const pageLimit = Math.min(pageSize, itemCount - position);
                const page = await listPage(position, pageLimit);
                yield* page.items;
                position += pageLimit;
            }

            if (end !== undefined && position >= end) return;
            if (isFinished) break;
            run = await runClient.waitForFinish({ waitSecs: pollIntervalSecs, timeoutSecs, signal });
        }

        const { clean, skipEmpty, unwind } = itemOptions;
        while (true) {
            const pageLimit = end !== undefined ? Math.min(pageSize, end - position) : pageSize;
            const page = await listPage(position, pageLimit);
            yield* page.items;
            // Only an empty page marks the end, as filters can shorten a full one. A page that `clean`, `skipEmpty` or
            // `unwind` emptied past a lagging `itemCount` reports no scanned rows either, so a plain read checks.
            const isEmpty = page.count === 0;
            if (
                isEmpty &&
                (!(clean || skipEmpty || unwind?.length) ||
                    (await datasetClient.listItems({ offset: position, limit: 1, timeoutSecs, signal })).items
                        .length === 0)
            ) {
                return;
            }
            position += pageLimit;
            if (end !== undefined && position >= end) return;
        }
    }
}

/**
 * Options for getting a streamed log.
 * @since Added in 2.20.0
 */
export interface GetStreamedLogOptions extends TimeoutOptions {
    toLog?: Log | null | 'default';
    /**
     * Redirect only the log messages logged at this time or later. By default, the whole log is redirected.
     * Redirecting only the recent messages can be useful for long-running Actors, such as Server Actors.
     */
    since?: Date;
    /**
     * @deprecated Use `since` instead. `true` is the same as no `since`, and `false` the same as `since: new Date()`.
     * Will be removed in v4.
     */
    fromStart?: boolean;
}

/**
 * Options for getting a Run.
 */
export interface RunGetOptions extends TimeoutOptions {
    waitForFinish?: number;
}

/**
 * Options for aborting a Run.
 */
export interface RunAbortOptions extends TimeoutOptions {
    gracefully?: boolean;
}

/**
 * Options for metamorphing a Run into another Actor.
 */
export interface RunMetamorphOptions extends TimeoutOptions {
    /**
     * Content type of the request body, which becomes the content type of the run's `INPUT` record.
     * Without it, an input is serialized to JSON and sent as `application/json`. Pairing an object
     * with `application/x-www-form-urlencoded` form-encodes it instead.
     */
    contentType?: string;
    build?: string;
}

/**
 * Options for updating a Run.
 * @since Added in 2.6.0
 */
export interface RunUpdateOptions {
    statusMessage?: string;
    /**
     * @since Added in 2.6.3
     */
    isStatusMessageTerminal?: boolean;
    /**
     * @since Added in 2.12.2
     */
    generalAccess?: RUN_GENERAL_ACCESS | null;
}

/**
 * Options for resurrecting a finished Run.
 */
export interface RunResurrectOptions extends TimeoutOptions {
    build?: string;
    memory?: number;
    /** Timeout for the resurrected run in seconds. If not provided, the run keeps its original timeout. */
    runTimeoutSecs?: number;
    /**
     * @since Added in 2.12.1
     */
    maxItems?: number;
    /**
     * @since Added in 2.12.1
     */
    maxTotalChargeUsd?: number;
    /**
     * @since Added in 2.19.0
     */
    restartOnError?: boolean;
}

/**
 * Options for charging events in a pay-per-event Actor run.
 * @since Added in 2.11.0
 */
export interface RunChargeOptions extends TimeoutOptions {
    /** Name of the event to charge. Must be defined in the Actor's pricing info else the API will throw. */
    eventName: string;
    /** Defaults to 1 */
    count?: number;
    /** Defaults to runId-eventName-timestamp */
    idempotencyKey?: string;
    /**
     * ID of the Server Actor request being charged, taken from the `X-Actor-Request-ID` header of the incoming request.
     * Required for multi-tenant Server Actor runs, where it maps the charge to the caller's account instead of the account that started the run.
     * Ignored elsewhere.
     */
    requestId?: string;
}

/**
 * Options for waiting for a Run to finish.
 */
export interface RunWaitForFinishOptions extends TimeoutOptions {
    /**
     * Maximum time to wait for the run to finish, in seconds.
     * If the limit is reached, the returned promise is resolved to a run object that will have
     * status `READY` or `RUNNING`. If `waitSecs` omitted, the function waits indefinitely.
     */
    waitSecs?: number;
}

/**
 * Options for iterating over the items of a run's default dataset while the run is still producing them.
 */
export interface RunIterateDatasetItemsOptions extends PaginationOptions, TimeoutOptions {
    /** Maximum number of dataset rows requested per API call. Default is 1000. */
    chunkSize?: number;
    /** If `true`, returns only non-empty items and skips hidden fields. */
    clean?: boolean;
    /** Field names to include in the items. Omits all other fields. */
    fields?: string[];
    /** Field names to exclude from the items. */
    omit?: string[];
    /** If `true`, skips empty items. */
    skipEmpty?: boolean;
    /** If `true`, skips hidden fields (fields starting with `#`). */
    skipHidden?: boolean;
    /** Field names to unwind. Each array value creates a separate item. */
    unwind?: string[];
    /** How long to wait for the run to finish between polls, in seconds. Default is 5. */
    pollIntervalSecs?: number;
}
