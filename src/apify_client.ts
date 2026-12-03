import { z } from 'zod';

import { ACTOR_ENV_VARS, ME_USER_NAME_PLACEHOLDER } from '@apify/consts';
import type { Log } from '@apify/log';
import logger from '@apify/log';

import { FetchHttpClient } from './http_clients/fetch.js';
import type { HttpClientOptions } from './http_clients/base.js';
import {
    DEFAULT_MAX_RETRIES,
    DEFAULT_MIN_DELAY_BETWEEN_RETRIES_MILLIS,
    HttpClient,
    httpClientOptionsShape,
    isHttpClientFromAnotherCopy,
} from './http_clients/base.js';
import type { HttpCompressor } from './http_compressors/base.js';
import type { HttpCompressionAlgorithm } from './http_compressors/resolve.js';
import { compressionSchema } from './http_compressors/resolve.js';
import { ActorClient } from './resource_clients/actor.js';
import { ActorCollectionClient } from './resource_clients/actor_collection.js';
import { BuildClient } from './resource_clients/build.js';
import { BuildCollectionClient } from './resource_clients/build_collection.js';
import { DatasetClient } from './resource_clients/dataset.js';
import { DatasetCollectionClient } from './resource_clients/dataset_collection.js';
import { KeyValueStoreClient } from './resource_clients/key_value_store.js';
import { KeyValueStoreCollectionClient } from './resource_clients/key_value_store_collection.js';
import { LogClient } from './resource_clients/log.js';
import type { RequestQueueUserOptions } from './resource_clients/request_queue.js';
import { RequestQueueClient } from './resource_clients/request_queue.js';
import { RequestQueueCollectionClient } from './resource_clients/request_queue_collection.js';
import { RunClient } from './resource_clients/run.js';
import { RunCollectionClient } from './resource_clients/run_collection.js';
import { ScheduleClient } from './resource_clients/schedule.js';
import { ScheduleCollectionClient } from './resource_clients/schedule_collection.js';
import { StoreCollectionClient } from './resource_clients/store_collection.js';
import { TaskClient } from './resource_clients/task.js';
import { TaskCollectionClient } from './resource_clients/task_collection.js';
import { UserClient } from './resource_clients/user.js';
import { WebhookClient } from './resource_clients/webhook.js';
import { WebhookCollectionClient } from './resource_clients/webhook_collection.js';
import { WebhookDispatchClient } from './resource_clients/webhook_dispatch.js';
import { WebhookDispatchCollectionClient } from './resource_clients/webhook_dispatch_collection.js';
import { Statistics } from './statistics.js';
import {
    DEFAULT_TIMEOUT_LONG_SECS,
    DEFAULT_TIMEOUT_MAX_SECS,
    DEFAULT_TIMEOUT_MEDIUM_SECS,
    DEFAULT_TIMEOUT_SHORT_SECS,
} from './timeouts.js';
import { getEnv, parseArgument } from './utils.js';

const DEFAULT_API_URL = 'https://api.apify.com';
const API_VERSION_PATH = '/v2';

function toApiBaseUrl(url: string): string {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/\/+$/, '');
    parsed.pathname = path.endsWith(API_VERSION_PATH) ? path : `${path}${API_VERSION_PATH}`;
    return parsed.href;
}

const clientOptionsSchema = z.strictObject({
    baseUrl: z.string().default(DEFAULT_API_URL),
    compression: compressionSchema.default('brotli'),
    headers: z.record(z.string(), z.string()).optional(),
    publicBaseUrl: z.string().default(DEFAULT_API_URL),
    maxRetries: httpClientOptionsShape.maxRetries.default(DEFAULT_MAX_RETRIES),
    minDelayBetweenRetriesMillis: httpClientOptionsShape.minDelayBetweenRetriesMillis.default(
        DEFAULT_MIN_DELAY_BETWEEN_RETRIES_MILLIS,
    ),
    timeoutShortSecs: httpClientOptionsShape.timeoutShortSecs.default(DEFAULT_TIMEOUT_SHORT_SECS),
    timeoutMediumSecs: httpClientOptionsShape.timeoutMediumSecs.default(DEFAULT_TIMEOUT_MEDIUM_SECS),
    timeoutLongSecs: httpClientOptionsShape.timeoutLongSecs.default(DEFAULT_TIMEOUT_LONG_SECS),
    timeoutMaxSecs: httpClientOptionsShape.timeoutMaxSecs.default(DEFAULT_TIMEOUT_MAX_SECS),
    token: z.string().optional(),
    userAgentSuffix: z.union([z.string(), z.array(z.string())]).optional(),
});
const customHttpClientOptionsSchema = z.strictObject({
    baseUrl: z.string().default(DEFAULT_API_URL),
    publicBaseUrl: z.string().default(DEFAULT_API_URL),
    token: z.string().optional(),
    httpClient: z.instanceof(HttpClient, {
        error: ({ input }) =>
            isHttpClientFromAnotherCopy(input)
                ? 'The HTTP client extends `HttpClient` from another copy of apify-client. Load both from one copy: ' +
                  '`apify-client/browser` and the `browser` export condition resolve to the browser bundle, ' +
                  '`apify-client/axios` builds on the Node.js build, and two installed versions are two copies as well.'
                : undefined,
    }),
});
const resourceIdSchema = z.string().min(1);
const requestQueueOptionsSchema = z.strictObject({
    clientKey: z.string().min(1).optional(),
    timeoutSecs: z.number().positive().optional(),
});

/**
 * The official JavaScript client for the Apify API.
 *
 * Provides programmatic access to all Apify platform resources including Actors, runs, datasets,
 * key-value stores, request queues, and more. Works in both Node.js and browser environments.
 *
 * @example
 * ```javascript
 * import { ApifyClient } from 'apify-client';
 *
 * const client = new ApifyClient({ token: 'my-token' });
 *
 * // Start an Actor and wait for it to finish
 * const run = await client.actor('my-actor-id').call();
 *
 * // Fetch dataset items
 * const { items } = await client.dataset(run.defaultDatasetId).listItems();
 * ```
 *
 * @see https://docs.apify.com/api/v2
 */
export class ApifyClient {
    baseUrl: string;

    /**
     * @since Added in 2.17.0
     */
    publicBaseUrl: string;

    token?: string;

    /**
     * Statistics of the API calls made through the client. With a custom HTTP client, this is the client's own
     * `stats` object, so it only reflects what that client records.
     */
    stats: Statistics;

    logger: Log;

    #httpClient?: HttpClient;

    /** Configuration of the default HTTP client, applied when no custom one is set. */
    readonly #httpClientOptions: HttpClientOptions;

    /**
     * Creates a client that sends its requests through the built-in {@link FetchHttpClient}, configured from
     * `options`: the API token, retries, the timeout tiers, request compression and default headers. The HTTP
     * client itself is created when {@link httpClient} is first read. To send the requests through a custom HTTP
     * client, use {@link ApifyClient.withCustomHttpClient} instead.
     *
     * @param options - Configuration of the client and of its HTTP client.
     * @throws {ArgumentValidationError} When an option is unknown or has an invalid value.
     */
    constructor(options: ApifyClientOptions = {}) {
        const parsed = parseArgument(options, clientOptionsSchema, 'ApifyClientOptions');

        const {
            baseUrl,
            compression,
            headers,
            publicBaseUrl,
            maxRetries,
            minDelayBetweenRetriesMillis,
            timeoutShortSecs,
            timeoutMediumSecs,
            timeoutLongSecs,
            timeoutMaxSecs,
            token,
        } = parsed;

        this.baseUrl = toApiBaseUrl(baseUrl);
        this.publicBaseUrl = toApiBaseUrl(publicBaseUrl);
        this.token = token;
        this.stats = new Statistics();
        this.logger = logger.child({ prefix: 'ApifyClient' });
        this.#httpClientOptions = {
            stats: this.stats,
            maxRetries,
            minDelayBetweenRetriesMillis,
            compression,
            headers,
            timeoutShortSecs,
            timeoutMediumSecs,
            timeoutLongSecs,
            timeoutMaxSecs,
            logger: this.logger,
            token: this.token,
            userAgentSuffix: parsed.userAgentSuffix,
        };
    }

    /**
     * Creates an `ApifyClient` that sends its requests through a custom HTTP client.
     *
     * The custom client owns its transport configuration: retries, timeouts, default headers and whatever its
     * transport needs are set on the client itself. This is also how the built-in {@link FetchHttpClient} is
     * configured beyond what the constructor options offer, for example with a `fetch` function of your own, and
     * how the axios-based client from `apify-client/axios` is brought back. The token is set as the client's
     * `Authorization` header, unless the client already has one configured.
     *
     * @param options - The token, the API URLs and the HTTP client to use.
     * @returns A client whose {@link httpClient} is the given one.
     *
     * @example
     * ```javascript
     * import { ApifyClient, HttpClient } from 'apify-client';
     *
     * class MyHttpClient extends HttpClient {
     *     async sendRequest({ method, url, headers, body, timeoutMillis, stream, signal }) {
     *         // Send the request with the HTTP library of your choice and return { status, headers, body }.
     *     }
     * }
     *
     * const client = ApifyClient.withCustomHttpClient({ token: 'my-token', httpClient: new MyHttpClient() });
     * ```
     */
    static withCustomHttpClient(options: ApifyClientCustomHttpClientOptions): ApifyClient {
        const { httpClient, ...rest } = parseArgument(
            options,
            customHttpClientOptionsSchema,
            'ApifyClientCustomHttpClientOptions',
        );

        const client = new ApifyClient(rest);
        client.httpClient = httpClient;
        return client;
    }

    /**
     * The HTTP client the requests go through: the custom one when set through
     * {@link ApifyClient.withCustomHttpClient}, and otherwise a {@link FetchHttpClient} configured from the
     * constructor options, created on first access. Assigning a client applies {@link token} to it through
     * {@link HttpClient.setDefaultAuthorization} and points {@link stats} at its statistics, so the counters keep
     * tracking the calls the client actually makes. Resource clients hold on to the HTTP client they were created
     * with, so assign before reaching for them. Assigning does not close the client it replaces, so call
     * {@link HttpClient.close} on one that owns connections yourself.
     */
    get httpClient(): HttpClient {
        this.#httpClient ??= new FetchHttpClient(this.#httpClientOptions);
        return this.#httpClient;
    }

    set httpClient(httpClient: HttpClient) {
        if (this.token) httpClient.setDefaultAuthorization(this.token);
        this.#httpClient = httpClient;
        this.stats = httpClient.stats;
    }

    #subClientOptions() {
        return {
            baseUrl: this.baseUrl,
            publicBaseUrl: this.publicBaseUrl,
            apifyClient: this,
            httpClient: this.httpClient,
        };
    }

    /**
     * Returns a client for managing Actors in your account.
     *
     * Provides access to the Actor collection, allowing you to list, create, and search for Actors.
     *
     * @returns A client for the Actors collection
     * @see https://docs.apify.com/api/v2/acts-get
     */
    actors(): ActorCollectionClient {
        return new ActorCollectionClient(this.#subClientOptions());
    }

    /**
     * Returns a client for a specific Actor.
     *
     * Use this to get, update, delete, start, or call an Actor, as well as manage its builds,
     * runs, versions, and webhooks.
     *
     * @param id - Actor ID or username/name
     * @returns A client for the specific Actor
     * @see https://docs.apify.com/api/v2/act-get
     *
     * @example
     * ```javascript
     * // Call an Actor and wait for it to finish
     * const run = await client.actor('apify/web-scraper').call({ url: 'https://example.com' });
     * ```
     */
    actor(id: string): ActorClient {
        parseArgument(id, resourceIdSchema);

        return new ActorClient({
            id,
            ...this.#subClientOptions(),
        });
    }

    /**
     * Returns a client for managing Actor builds in your account.
     *
     * Lists all builds across all of your Actors.
     *
     * @returns A client for Actor builds collection
     * @see https://docs.apify.com/api/v2/actor-builds-get
     * @since Added in 2.9.0
     */
    builds(): BuildCollectionClient {
        return new BuildCollectionClient(this.#subClientOptions());
    }

    /**
     * Returns a client for a specific Actor build.
     *
     * Use this to get details about a build, wait for it to finish, or access its logs.
     *
     * @param id - Build ID
     * @returns A client for the specified build
     * @see https://docs.apify.com/api/v2/actor-build-get
     */
    build(id: string): BuildClient {
        parseArgument(id, resourceIdSchema);

        return new BuildClient({
            id,
            ...this.#subClientOptions(),
        });
    }

    /**
     * Returns a client for managing datasets in your account.
     *
     * Datasets store structured data results from Actor runs. Use this to list or create datasets.
     *
     * @returns A client for the Datasets collection
     * @see https://docs.apify.com/api/v2/datasets-get
     */
    datasets(): DatasetCollectionClient {
        return new DatasetCollectionClient(this.#subClientOptions());
    }

    /**
     * Returns a client for a specific dataset.
     *
     * Use this to read, write, and manage items in the dataset. Datasets contain structured
     * data stored as individual items (records).
     *
     * @template Data - Type of items stored in the dataset
     * @param id - Dataset ID or name
     * @returns A client for the specific Dataset
     * @see https://docs.apify.com/api/v2/dataset-get
     *
     * @example
     * ```javascript
     * // Push items to a dataset
     * await client.dataset('my-dataset').pushItems([
     *   { url: 'https://example.com', title: 'Example' },
     *   { url: 'https://test.com', title: 'Test' }
     * ]);
     *
     * // Retrieve items
     * const { items } = await client.dataset('my-dataset').listItems();
     * ```
     */
    dataset<Data extends Record<string | number, any> = Record<string | number, unknown>>(
        id: string,
    ): DatasetClient<Data> {
        parseArgument(id, resourceIdSchema);

        return new DatasetClient({
            id,
            ...this.#subClientOptions(),
        });
    }

    /**
     * Returns a client for managing key-value stores in your account.
     *
     * Key-value stores are used to store arbitrary data records or files.
     *
     * @returns A client for the Key-value stores collection
     * @see https://docs.apify.com/api/v2/key-value-stores-get
     */
    keyValueStores(): KeyValueStoreCollectionClient {
        return new KeyValueStoreCollectionClient(this.#subClientOptions());
    }

    /**
     * Returns a client for a specific key-value store.
     *
     * Use this to read, write, and delete records in the store. Key-value stores can hold
     * any type of data including text, JSON, images, and other files.
     *
     * @param id - Key-value store ID or name
     * @returns A client for the specific key-value store
     * @see https://docs.apify.com/api/v2/key-value-store-get
     *
     * @example
     * ```javascript
     * // Save a record
     * await client.keyValueStore('my-store').setRecord({ key: 'OUTPUT', value: { foo: 'bar' } });
     *
     * // Get a record
     * const record = await client.keyValueStore('my-store').getRecord('OUTPUT');
     * ```
     */
    keyValueStore(id: string): KeyValueStoreClient {
        parseArgument(id, resourceIdSchema);

        return new KeyValueStoreClient({
            id,
            ...this.#subClientOptions(),
        });
    }

    /**
     * Returns a client for accessing logs of an Actor build or run.
     *
     * @param buildOrRunId - Build ID or run ID
     * @returns A client for accessing logs
     * @see https://docs.apify.com/api/v2/log-get
     */
    log(buildOrRunId: string): LogClient {
        parseArgument(buildOrRunId, resourceIdSchema);

        return new LogClient({
            id: buildOrRunId,
            ...this.#subClientOptions(),
        });
    }

    /**
     * Returns a client for managing request queues in your account.
     *
     * Request queues store URLs to be crawled, along with their metadata.
     *
     * @returns A client for the Request queues collection
     * @see https://docs.apify.com/api/v2/request-queues-get
     */
    requestQueues(): RequestQueueCollectionClient {
        return new RequestQueueCollectionClient(this.#subClientOptions());
    }

    /**
     * Returns a client for a specific request queue.
     *
     * Use this to add, retrieve, and manage requests in the queue. Request queues are used
     * by web crawlers to manage URLs that need to be visited.
     *
     * @param id - Request queue ID or name
     * @param options - Configuration options for the request queue client
     * @returns A client for the specific Request queue
     * @see https://docs.apify.com/api/v2/request-queue-get
     *
     * @example
     * ```javascript
     * // Add requests to a queue
     * const queue = client.requestQueue('my-queue');
     * await queue.addRequest({ url: 'https://example.com', uniqueKey: 'example' });
     *
     * // Get and lock the next request
     * const { items } = await queue.listAndLockHead({ lockSecs: 60 });
     * ```
     */
    requestQueue(id: string, options: RequestQueueUserOptions = {}): RequestQueueClient {
        parseArgument(id, resourceIdSchema);
        const parsed = parseArgument(options, requestQueueOptionsSchema, 'RequestQueueUserOptions');

        const apiClientOptions = {
            id,
            ...this.#subClientOptions(),
        };
        return new RequestQueueClient(apiClientOptions, parsed);
    }

    /**
     * Returns a client for managing Actor runs in your account.
     *
     * Lists all runs across all of your Actors.
     *
     * @returns A client for the run collection
     * @see https://docs.apify.com/api/v2/actor-runs-get
     * @since Added in 2.9.0
     */
    runs(): RunCollectionClient {
        return new RunCollectionClient({
            ...this.#subClientOptions(),
            resourcePath: 'actor-runs',
        });
    }

    /**
     * Returns a client for a specific Actor run.
     *
     * Use this to get details about a run, wait for it to finish, abort it, or access its
     * dataset, key-value store, and request queue.
     *
     * @param id - Run ID
     * @returns A client for the specified run
     * @see https://docs.apify.com/api/v2/actor-run-get
     *
     * @example
     * ```javascript
     * // Wait for a run to finish
     * const run = await client.run('run-id').waitForFinish();
     *
     * // Access run's dataset
     * const { items } = await client.run('run-id').dataset().listItems();
     * ```
     */
    run(id: string): RunClient {
        parseArgument(id, resourceIdSchema);

        return new RunClient({
            id,
            ...this.#subClientOptions(),
        });
    }

    /**
     * Returns a client for managing Actor tasks in your account.
     *
     * Tasks are pre-configured Actor runs with stored input that can be executed repeatedly.
     *
     * @returns A client for the task collection
     * @see https://docs.apify.com/api/v2/actor-tasks-get
     */
    tasks(): TaskCollectionClient {
        return new TaskCollectionClient(this.#subClientOptions());
    }

    /**
     * Returns a client for a specific Actor task.
     *
     * Use this to get, update, delete, or run a task with pre-configured input.
     *
     * @param id - Task ID or username/task-name
     * @returns A client for the specified task
     * @see https://docs.apify.com/api/v2/actor-task-get
     *
     * @example
     * ```javascript
     * // Run a task and wait for it to finish
     * const run = await client.task('my-task').call();
     * ```
     */
    task(id: string): TaskClient {
        parseArgument(id, resourceIdSchema);

        return new TaskClient({
            id,
            ...this.#subClientOptions(),
        });
    }

    /**
     * Returns a client for managing schedules in your account.
     *
     * Schedules automatically start Actor or task runs at specified times.
     *
     * @returns A client for the Schedules collection
     * @see https://docs.apify.com/api/v2/schedules-get
     */
    schedules(): ScheduleCollectionClient {
        return new ScheduleCollectionClient(this.#subClientOptions());
    }

    /**
     * Returns a client for a specific schedule.
     *
     * Use this to get, update, or delete a schedule.
     *
     * @param id - Schedule ID
     * @returns A client for the specific Schedule
     * @see https://docs.apify.com/api/v2/schedule-get
     */
    schedule(id: string): ScheduleClient {
        parseArgument(id, resourceIdSchema);

        return new ScheduleClient({
            id,
            ...this.#subClientOptions(),
        });
    }

    /**
     * Returns a client for accessing user data.
     *
     * By default, returns information about the current user (determined by the API token).
     *
     * @param id - User ID or username. Defaults to 'me' (current user)
     * @returns A client for the user
     * @see https://docs.apify.com/api/v2/user-get
     */
    user(id = ME_USER_NAME_PLACEHOLDER): UserClient {
        parseArgument(id, resourceIdSchema);

        return new UserClient({
            id,
            ...this.#subClientOptions(),
        });
    }

    /**
     * Returns a client for managing webhooks in your account.
     *
     * Webhooks notify external services when specific events occur (e.g., Actor run finishes).
     *
     * @returns A client for the Webhooks collection
     * @see https://docs.apify.com/api/v2/webhooks-get
     */
    webhooks(): WebhookCollectionClient {
        return new WebhookCollectionClient(this.#subClientOptions());
    }

    /**
     * Returns a client for a specific webhook.
     *
     * Use this to get, update, delete, or test a webhook.
     *
     * @param id - Webhook ID
     * @returns A client for the specific webhook
     * @see https://docs.apify.com/api/v2/webhook-get
     */
    webhook(id: string): WebhookClient {
        parseArgument(id, resourceIdSchema);

        return new WebhookClient({
            id,
            ...this.#subClientOptions(),
        });
    }

    /**
     * Returns a client for viewing webhook dispatches in your account.
     *
     * Webhook dispatches represent individual invocations of webhooks.
     *
     * @returns A client for the webhook dispatches collection
     * @see https://docs.apify.com/api/v2/webhook-dispatches-get
     */
    webhookDispatches(): WebhookDispatchCollectionClient {
        return new WebhookDispatchCollectionClient(this.#subClientOptions());
    }

    /**
     * Returns a client for a specific webhook dispatch.
     *
     * @param id - Webhook dispatch ID
     * @returns A client for the specific webhook dispatch
     * @see https://docs.apify.com/api/v2/webhook-dispatch-get
     */
    webhookDispatch(id: string): WebhookDispatchClient {
        parseArgument(id, resourceIdSchema);

        return new WebhookDispatchClient({
            id,
            ...this.#subClientOptions(),
        });
    }

    /**
     * Returns a client for browsing Actors in Apify Store.
     *
     * Use this to search and retrieve information about public Actors.
     *
     * @returns A client for the Apify Store
     * @see https://docs.apify.com/api/v2/store-get
     * @since Added in 2.7.2
     */
    store(): StoreCollectionClient {
        return new StoreCollectionClient(this.#subClientOptions());
    }

    /**
     * Sets a status message for the current Actor run.
     *
     * This is a convenience method that updates the status message of the run specified by
     * the `ACTOR_RUN_ID` environment variable. Only works when called from within an Actor run.
     *
     * @param message - The status message to set
     * @param options - Additional options for the status message
     * @throws {Error} If `ACTOR_RUN_ID` environment variable is not set
     * @since Added in 2.7.0
     */
    async setStatusMessage(message: string, options?: SetStatusMessageOptions): Promise<void> {
        const runId = getEnv(ACTOR_ENV_VARS.RUN_ID);
        if (!runId) {
            throw new Error(`Environment variable ${ACTOR_ENV_VARS.RUN_ID} is not set!`);
        }
        await this.run(runId).update({
            statusMessage: message,
            ...options,
        });
    }
}

/**
 * Options for {@apilink ApifyClient.setStatusMessage}. Structurally identical to crawlee's
 * `SetStatusMessageOptions`, so the client stays a drop-in `StorageClient` implementation
 * without a dependency on the crawlee packages.
 */
export interface SetStatusMessageOptions {
    /** If true, the status message is marked as the final one for the run. */
    isStatusMessageTerminal?: boolean;

    /** The log level for the status message. */
    level?: 'DEBUG' | 'INFO' | 'WARNING' | 'ERROR';
}

/**
 * Configuration options for ApifyClient.
 */
export interface ApifyClientOptions {
    /**
     * URL of the Apify API, with or without the `/v2` version path, which is appended when missing.
     * @default https://api.apify.com
     */
    baseUrl?: string;
    /**
     * Compression of request bodies: the name of a built-in algorithm, or an {@link HttpCompressor} for a custom
     * quality or algorithm. Bodies are compressed only in Node.js, and only when they are large enough to benefit
     * and their content type does not already carry its own compression.
     * @default 'brotli'
     */
    compression?: HttpCompressionAlgorithm | HttpCompressor;
    /**
     * Additional headers sent with every request, such as an integration platform marker. They win over the
     * built-in defaults, and a header set on a single call wins over them.
     */
    headers?: Record<string, string>;
    /**
     * Publicly accessible URL of the Apify API, used in the URLs the client generates. Like `baseUrl`, with or
     * without the `/v2` version path.
     * @default https://api.apify.com
     * @since Added in 2.17.0
     */
    publicBaseUrl?: string;
    /** @default 8 */
    maxRetries?: number;
    /** @default 500 */
    minDelayBetweenRetriesMillis?: number;
    /**
     * Duration of the `short` timeout tier, in seconds: simple metadata reads and writes.
     * @default 5
     */
    timeoutShortSecs?: number;
    /**
     * Duration of the `medium` timeout tier, in seconds: listing, batch and trigger operations.
     * @default 30
     */
    timeoutMediumSecs?: number;
    /**
     * Duration of the `long` timeout tier, in seconds: downloads, uploads and streaming.
     * @default 360
     */
    timeoutLongSecs?: number;
    /**
     * Cap on the timeout of a single request attempt, in seconds. It bounds the doubling of the timeout across
     * retries, and caps tier and per-call timeouts alike, so raise it to allow a request timeout above 360 s.
     * @default 360
     */
    timeoutMaxSecs?: number;
    token?: string;
    /**
     * @since Added in 2.10.0
     */
    userAgentSuffix?: string | string[];
}

/**
 * Configuration options for {@link ApifyClient.withCustomHttpClient}. Retries, timeouts and headers are configured
 * on the HTTP client itself.
 */
export interface ApifyClientCustomHttpClientOptions {
    /**
     * URL of the Apify API, with or without the `/v2` version path, which is appended when missing.
     * @default https://api.apify.com
     */
    baseUrl?: string;
    /**
     * Publicly accessible URL of the Apify API, used in the URLs the client generates. Like `baseUrl`, with or
     * without the `/v2` version path.
     * @default https://api.apify.com
     */
    publicBaseUrl?: string;
    /** Set as the HTTP client's `Authorization` header, unless it already has one. */
    token?: string;
    /** The HTTP client to send the requests through. */
    httpClient: HttpClient;
}
