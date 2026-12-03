import { z } from 'zod';

import { ACT_JOB_STATUSES, META_ORIGINS } from '@apify/consts';
import { Log } from '@apify/log';

import type { ApiClientSubResourceOptions } from '../base/api_client.js';
import { ResourceClient } from '../base/resource_client.js';
import type { ApifyRequestConfig } from '../http_clients/index.js';
import type { Task, TaskPublicConfig } from '../models.js';
import type { TimeoutOptions } from '../timeouts.js';
import type { Dictionary } from '../utils.js';
import * as schemas from '../schemas.js';
import { renamedRunTimeoutShape, timeoutOptionsSchema, timeoutOptionsShape } from '../timeouts.js';
import {
    anyObjectSchema,
    cast,
    isAnyStream,
    parseArgument,
    parseResponse,
    stringifyWebhooksToBase64,
} from '../utils.js';
import { waitForFinishWithLog } from '../wait_for_finish_with_log.js';
import { startWaitingForResources } from '../wait_for_resources.js';
import type { ActorLastRunOptions, ActorStartOptions, Run } from './actor.js';
import { RunClient } from './run.js';
import { RunCollectionClient } from './run_collection.js';
import { WebhookCollectionClient } from './webhook_collection.js';

const inputSchema = anyObjectSchema.optional();
const startOptionsSchema = z.strictObject({
    build: z.string().optional(),
    memory: z.number().optional(),
    runTimeoutSecs: z.number().min(0).optional(),
    ...renamedRunTimeoutShape,
    waitForFinish: z.number().optional(),
    webhooks: z.array(anyObjectSchema).optional(),
    maxItems: z.number().min(0).optional(),
    maxTotalChargeUsd: z.number().min(0).optional(),
    restartOnError: z.boolean().optional(),
    waitForResources: z.union([z.boolean(), z.number().min(0)]).optional(),
    ...timeoutOptionsShape,
});
const callOptionsSchema = z.strictObject({
    build: z.string().optional(),
    memory: z.number().optional(),
    runTimeoutSecs: z.number().min(0).optional(),
    ...renamedRunTimeoutShape,
    waitSecs: z.number().min(0).optional(),
    webhooks: z.array(anyObjectSchema).optional(),
    maxItems: z.number().min(0).optional(),
    maxTotalChargeUsd: z.number().min(0).optional(),
    log: z.union([z.null(), z.instanceof(Log), z.literal('default')]).optional(),
    restartOnError: z.boolean().optional(),
    waitForResources: z.union([z.boolean(), z.number().min(0)]).optional(),
    ...timeoutOptionsShape,
});
const lastRunOptionsSchema = z.strictObject({
    status: z.enum(ACT_JOB_STATUSES).optional(),
    origin: z.enum(META_ORIGINS).optional(),
});

export type { Task, TaskOptions, TaskPublicConfig, TaskStats } from '../models.js';

/**
 * Client for managing a specific Actor task.
 *
 * Tasks are pre-configured Actor runs with saved input and options. This client provides methods
 * to start, call, update, and delete tasks, as well as manage their runs and webhooks.
 *
 * @example
 * ```javascript
 * const client = new ApifyClient({ token: 'my-token' });
 * const taskClient = client.task('my-task-id');
 *
 * // Start a task
 * const run = await taskClient.start();
 *
 * // Call a task and wait for it to finish
 * const finishedRun = await taskClient.call();
 * ```
 *
 * @see https://docs.apify.com/platform/actors/running/tasks
 */
export class TaskClient extends ResourceClient {
    /**
     * @hidden
     */
    constructor(options: ApiClientSubResourceOptions) {
        super({
            resourcePath: 'actor-tasks',
            ...options,
        });
    }

    /**
     * Retrieves the Actor task.
     *
     * @param options - Request options
     * @param options.timeoutSecs - Timeout for the API request. Default is `'short'`.
     * @returns The task object, or `undefined` if it does not exist.
     * @see https://docs.apify.com/api/v2/actor-task-get
     */
    async get(options: TimeoutOptions = {}): Promise<Task | undefined> {
        const { timeoutSecs = 'short', signal } = parseArgument(options, timeoutOptionsSchema, 'TimeoutOptions');

        return this.getResource(schemas.Task(), {}, timeoutSecs, signal);
    }

    /**
     * Updates the task with the specified fields.
     *
     * @param newFields - Fields to update.
     * @param options - Request options
     * @param options.timeoutSecs - Timeout for the API request. Default is `'short'`.
     * @returns The updated task object.
     * @see https://docs.apify.com/api/v2/actor-task-put
     */
    async update(newFields: TaskUpdateData, options: TimeoutOptions = {}): Promise<Task> {
        parseArgument(newFields, anyObjectSchema);
        const { timeoutSecs = 'short', signal } = parseArgument(options, timeoutOptionsSchema, 'TimeoutOptions');

        return this.updateResource(schemas.Task(), newFields, timeoutSecs, signal);
    }

    /**
     * Publishes the task on its public landing page, by setting `isPublic` through
     * {@apilink TaskClient.update}.
     *
     * The task's Actor must be public and the task must have its public display configuration
     * (`publicConfig`) set up first. Requires write permission to both the task and its Actor.
     * Publishing an already published task does nothing.
     *
     * @param options - Request options
     * @param options.timeoutSecs - Timeout for the API request. Default is `'short'`.
     * @returns The task object.
     * @see https://docs.apify.com/api/v2/actor-task-put
     * @since Added in 2.25.0
     */
    async publish(options: TimeoutOptions = {}): Promise<Task> {
        return this.update({ isPublic: true }, options);
    }

    /**
     * Unpublishes the task from its public landing page, by setting `isPublic` through
     * {@apilink TaskClient.update}.
     *
     * The public display configuration (`publicConfig`) is preserved, so the task can be
     * published again without re-entering it. Requires write permission to both the task and its
     * Actor. Unpublishing a task that is not published does nothing.
     *
     * @param options - Request options
     * @param options.timeoutSecs - Timeout for the API request. Default is `'short'`.
     * @returns The task object.
     * @see https://docs.apify.com/api/v2/actor-task-put
     * @since Added in 2.25.0
     */
    async unpublish(options: TimeoutOptions = {}): Promise<Task> {
        return this.update({ isPublic: false }, options);
    }

    /**
     * Deletes the Task.
     *
     * @param options - Request options
     * @param options.timeoutSecs - Timeout for the API request. Default is `'short'`.
     * @see https://docs.apify.com/api/v2/actor-task-delete
     */
    async delete(options: TimeoutOptions = {}): Promise<void> {
        const { timeoutSecs = 'short', signal } = parseArgument(options, timeoutOptionsSchema, 'TimeoutOptions');

        return this.deleteResource(timeoutSecs, signal);
    }

    /**
     * Starts an Actor task and immediately returns the Run object.
     *
     * @param input - Input overrides for the task. If not provided, the task's saved input is used.
     * @param options - Run options.
     * @param options.build - Tag or number of the Actor build to run (e.g., `'beta'` or `'1.2.345'`).
     * @param options.memory - Memory in megabytes allocated for the run.
     * @param options.runTimeoutSecs - Timeout for the run in seconds. Zero means no timeout.
     * @param options.waitForFinish - Maximum time to wait (in seconds, max 60s) for the run to finish before returning.
     * @param options.webhooks - Webhooks to trigger for specific Actor run events.
     * @param options.maxItems - Maximum number of dataset items (for pay-per-result Actors).
     * @param options.maxTotalChargeUsd - Maximum cost in USD (for pay-per-event Actors).
     * @param options.restartOnError - Whether to restart the run on error.
     * @param options.waitForResources - Retry the start while the account lacks the memory or a concurrent-run slot for
     * the run. `true` retries until the run starts, a number stops retrying after that many seconds.
     * @param options.timeoutSecs - Timeout for the API request. Default is `'medium'`, extended to cover `waitForFinish`
     * when the API is asked to hold the response.
     * @returns The Actor Run object.
     * @see https://docs.apify.com/api/v2/actor-task-runs-post
     */
    async start(input?: Dictionary, options: TaskStartOptions = {}): Promise<Run> {
        parseArgument(input, inputSchema);
        const parsed = parseArgument(options, startOptionsSchema, 'TaskStartOptions');

        const {
            waitForFinish,
            runTimeoutSecs,
            memory,
            build,
            maxItems,
            maxTotalChargeUsd,
            restartOnError,
            waitForResources,
            timeoutSecs,
            signal,
        } = parsed;

        // The API's `timeout` parameter bounds the run, not the request.
        const params = {
            waitForFinish,
            timeout: runTimeoutSecs,
            memory,
            build,
            webhooks: stringifyWebhooksToBase64(parsed.webhooks),
            maxItems,
            maxTotalChargeUsd,
            restartOnError,
        };

        const request: ApifyRequestConfig = {
            url: this.buildUrl('runs'),
            method: 'POST',
            data: input,
            params: this.buildParams(params),
            // Actor input may carry page functions, which plain JSON serialization would drop.
            stringifyFunctions: true,
            headers: {
                'Content-Type': 'application/json',
            },
            timeoutSecs: this.timeoutForWaitForFinish(timeoutSecs, 'medium', waitForFinish),
            signal,
        };

        // A stream input is consumed by the first attempt, so a retry would start the run with an empty input.
        const response = await startWaitingForResources(
            async () => this.httpClient.call(request),
            isAnyStream(input) ? false : waitForResources,
            this.httpClient.logger,
            signal,
        );
        return parseResponse(response, schemas.Run());
    }

    /**
     * Starts a task and waits for it to finish before returning the Run object.
     * It waits indefinitely, unless the `waitSecs` option is provided. In Node.js, it redirects the log of the run
     * to the console or a custom `Log` instance while it waits.
     *
     * @param input - Input overrides for the task. If not provided, the task's saved input is used.
     * @param options - Run and wait options.
     * @param options.build - Tag or number of the Actor build to run.
     * @param options.memory - Memory in megabytes allocated for the run.
     * @param options.runTimeoutSecs - Timeout for the run in seconds.
     * @param options.waitSecs - Maximum time to wait for the run to finish, in seconds. If omitted, waits indefinitely.
     * @param options.log - Log instance for streaming run logs. Use `'default'` for console output, `null` to disable logging, or provide a custom Log instance.
     * @param options.webhooks - Webhooks to trigger for specific Actor run events.
     * @param options.maxItems - Maximum number of dataset items (for pay-per-result Actors).
     * @param options.maxTotalChargeUsd - Maximum cost in USD (for pay-per-event Actors).
     * @param options.restartOnError - Whether to restart the run on error.
     * @param options.waitForResources - Retry the start while the account lacks the memory or a concurrent-run slot for
     * the run. `true` retries until the run starts, a number stops retrying after that many seconds. The time spent
     * retrying doesn't count toward `waitSecs`.
     * @param options.timeoutSecs - Timeout for each API request, the start and every poll alike. Default is `'noTimeout'`.
     * @returns The Actor run object.
     * @see https://docs.apify.com/api/v2/actor-task-runs-post
     */
    async call(input?: Dictionary, options: TaskCallOptions = {}): Promise<Run> {
        parseArgument(input, inputSchema);
        const parsed = parseArgument(options, callOptionsSchema, 'TaskCallOptions');

        const { waitSecs, log, timeoutSecs = 'noTimeout', signal, ...startOptions } = parsed;

        const { id } = await this.start(input, { ...startOptions, timeoutSecs, signal });

        // Calling root client because we need access to top level API.
        // Creating a new instance of RunClient here would only allow
        // setting it up as a nested route under task API.
        const newRunClient = this.apifyClient.run(id);

        return waitForFinishWithLog(newRunClient, { log, waitSecs, timeoutSecs, signal });
    }

    /**
     * Retrieves the Actor task's input object.
     *
     * @param options - Request options
     * @param options.timeoutSecs - Timeout for the API request. Default is `'short'`.
     * @returns The Task's input.
     * @see https://docs.apify.com/api/v2/actor-task-input-get
     */
    async getInput(options: TimeoutOptions = {}): Promise<Dictionary | Dictionary[]> {
        const { timeoutSecs = 'short', signal } = parseArgument(options, timeoutOptionsSchema, 'TimeoutOptions');

        const response = await this.httpClient.call({
            url: this.buildUrl('input'),
            method: 'GET',
            params: this.buildParams(),
            timeoutSecs,
            signal,
        });
        return cast(response.data);
    }

    /**
     * Updates the Actor task's input object.
     *
     * @param newFields - New input data for the task.
     * @param options - Request options
     * @param options.timeoutSecs - Timeout for the API request. Default is `'short'`.
     * @returns The updated task input.
     * @see https://docs.apify.com/api/v2/actor-task-input-put
     */
    async updateInput(
        newFields: Dictionary | Dictionary[],
        options: TimeoutOptions = {},
    ): Promise<Dictionary | Dictionary[]> {
        const { timeoutSecs = 'short', signal } = parseArgument(options, timeoutOptionsSchema, 'TimeoutOptions');

        const response = await this.httpClient.call({
            url: this.buildUrl('input'),
            method: 'PUT',
            params: this.buildParams(),
            data: newFields,
            timeoutSecs,
            signal,
        });

        return cast(response.data);
    }

    /**
     * Returns a client for the last run of this task.
     *
     * @param options - Filter options for the last run.
     * @param options.status - Filter by run status (e.g., `'SUCCEEDED'`, `'FAILED'`, `'RUNNING'`).
     * @param options.origin - Filter by run origin (e.g., `'WEB'`, `'API'`, `'SCHEDULE'`).
     * @returns A client for the last run.
     * @see https://docs.apify.com/api/v2/actor-task-runs-last-get
     */
    lastRun(options: TaskLastRunOptions = {}): RunClient {
        const parsed = parseArgument(options, lastRunOptionsSchema, 'TaskLastRunOptions');

        return new RunClient(
            this.subResourceOptions({
                id: 'last',
                params: this.buildParams(parsed),
                resourcePath: 'runs',
            }),
        );
    }

    /**
     * Returns a client for the Runs of this Task.
     *
     * @returns A client for the task's runs.
     * @see https://docs.apify.com/api/v2/actor-task-runs-get
     */
    runs(): RunCollectionClient {
        return new RunCollectionClient(
            this.subResourceOptions({
                resourcePath: 'runs',
            }),
        );
    }

    /**
     * Returns a client for the Webhooks of this Task.
     *
     * @returns A client for the task's webhooks.
     * @see https://docs.apify.com/api/v2/actor-task-webhooks-get
     */
    webhooks(): WebhookCollectionClient {
        return new WebhookCollectionClient(this.subResourceOptions());
    }
}

/**
 * Fields that can be updated when modifying a Task.
 */
export type TaskUpdateData = Partial<
    Pick<Task, 'name' | 'title' | 'description' | 'options' | 'input' | 'actorStandby' | 'isPublic'>
> & { publicConfig?: Omit<TaskPublicConfig, 'publishedAt'> };

/**
 * Options for filtering the last run of a Task.
 */
export interface TaskLastRunOptions extends ActorLastRunOptions {}

/**
 * Options for starting a Task.
 *
 * Similar to {@link ActorStartOptions} but without contentType (Task input is predefined)
 * and forcePermissionLevel.
 * @since Added in 2.0.4
 */
export type TaskStartOptions = Omit<ActorStartOptions, 'contentType' | 'forcePermissionLevel'>;

/**
 * Options for calling a Task and waiting for it to finish.
 * @since Added in 2.6.2
 */
export interface TaskCallOptions extends Omit<TaskStartOptions, 'waitForFinish'> {
    waitSecs?: number;
    /**
     * `Log` instance that should be used to redirect Actor run logs to.
     * If `undefined` or `'default'` the pre-defined `Log` will be created and used.
     * If `null`, no log redirection will occur.
     * @since Added in 3.0.0
     */
    log?: Log | null | 'default';
}
