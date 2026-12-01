import c from 'ansi-colors';
import { z } from 'zod';

import type { Log } from '@apify/log';
import log, { Logger, LogLevel } from '@apify/log';

import type { ApifyApiError } from '../apify_api_error.js';
import type { ApiClientSubResourceOptions } from '../base/api_client.js';
import { ResourceClient } from '../base/resource_client.js';
import type { ApifyRequestConfig } from '../http_clients/index.js';
import { resolveStreamedLogSince } from '../streamed_log_since.js';
import type { TimeoutOptions } from '../timeouts.js';
import { timeoutOptionsShape } from '../timeouts.js';
import { cast, catchNotFoundForResourceOrThrow, concatBytes, parseArgument, sleep } from '../utils.js';

/**
 * Pause before the first reopen of a log stream that ended before the run logged anything. Each further reopen doubles
 * the pause up to `EMPTY_LOG_STREAM_MAX_RETRY_MILLIS`, which bounds the request rate while a run waits long to start,
 * for example for free memory.
 */
const EMPTY_LOG_STREAM_RETRY_MILLIS = 500;

/** Upper bound on the pause between reopens of an empty log stream. */
const EMPTY_LOG_STREAM_MAX_RETRY_MILLIS = 5_000;

/**
 * Pause before reopening a log stream that broke off before its end. A stream that has carried no data for several
 * minutes is cut off even though the run goes on, and fails with a transport error. The stream of a finished log ends
 * without one.
 */
const BROKEN_LOG_STREAM_REOPEN_MILLIS = 1_000;

const logOptionsSchema = z.strictObject({ raw: z.boolean().optional(), ...timeoutOptionsShape });
const logGetOptionsSchema = logOptionsSchema.extend({ buffer: z.boolean().optional() });

/** How long `StreamedLog.stop()` waits for lines already in flight before aborting the log stream request. */
const STOP_GRACE_MILLIS = 1000;

/**
 * Client for accessing Actor run or build logs.
 *
 * Provides methods to retrieve logs as text or stream them in real-time. Logs can be accessed
 * for both running and finished Actor runs and builds.
 *
 * @example
 * ```javascript
 * const client = new ApifyClient({ token: 'my-token' });
 * const runClient = client.run('my-run-id');
 *
 * // Get the log content
 * const log = await runClient.log().get();
 * console.log(log);
 *
 * // Get the log content as raw bytes
 * const logBuffer = await runClient.log().get({ buffer: true });
 *
 * // Stream the log in real-time
 * const stream = await runClient.log().stream();
 * stream.on('line', (line) => console.log(line));
 * ```
 *
 * @see https://docs.apify.com/platform/actors/running/runs-and-builds#logging
 */
export class LogClient extends ResourceClient {
    /**
     * @hidden
     */
    constructor(options: ApiClientSubResourceOptions) {
        super({
            resourcePath: 'logs',
            ...options,
        });
    }

    /**
     * Retrieves the log as a string.
     *
     * The `buffer` option only selects the return type: the bytes come back as a Uint8Array, not decoded to a
     * string. Either way the whole log is downloaded in one response; to read it incrementally, use
     * {@link LogClient.stream}.
     *
     * @param options - Log retrieval options.
     * @param options.raw - If `true`, returns raw log content without any processing. Default is `false`.
     * @param options.buffer - If `true`, the log is returned as a Uint8Array instead of a
     * string. It does not change how the log is fetched.
     * @param options.timeoutSecs - Timeout for the API request. Default is `'long'`.
     * @returns The log content, or `undefined` if it does not exist. A chained client such as `run.log()` throws an
     * `ApifyApiError` on a 404, since the run itself may be what is missing.
     * @see https://docs.apify.com/api/v2/log-get
     */
    async get(options?: LogGetOptions & { buffer?: false }): Promise<string | undefined>;

    async get(options: LogGetOptions & { buffer: true }): Promise<Uint8Array | undefined>;

    async get(options?: LogGetOptions): Promise<string | Uint8Array | undefined>;

    async get(options: LogGetOptions = {}): Promise<string | Uint8Array | undefined> {
        const {
            timeoutSecs = 'long',
            signal,
            buffer,
            ...params
        } = parseArgument(options, logGetOptionsSchema, 'LogGetOptions');

        const requestOpts: ApifyRequestConfig = {
            url: this.buildUrl(),
            method: 'GET',
            params: this.buildParams(params),
            timeoutSecs,
            signal,
        };

        if (buffer) requestOpts.responseType = 'buffer';

        try {
            const response = await this.httpClient.call(requestOpts);
            return cast(response.data);
        } catch (err) {
            catchNotFoundForResourceOrThrow(err as ApifyApiError, this.id);
        }

        return undefined;
    }

    /**
     * Retrieves the log as a web ReadableStream of Uint8Array chunks.
     *
     * @param options - Log retrieval options.
     * @param options.raw - If `true`, returns raw log content without any processing. Default is `false`.
     * @param options.timeoutSecs - Timeout for the API request. Default is `'long'`.
     * @returns The log content as a web ReadableStream, or `undefined` if it does not exist. A chained client such as
     * `run.log()` throws an `ApifyApiError` on a 404, since the run itself may be what is missing.
     * @see https://docs.apify.com/api/v2/log-get
     */
    async stream(options: LogOptions = {}): Promise<ReadableStream<Uint8Array> | undefined> {
        const { timeoutSecs = 'long', signal, raw } = parseArgument(options, logOptionsSchema, 'LogOptions');

        const params = {
            stream: true,
            raw,
        };

        const requestOpts: ApifyRequestConfig = {
            url: this.buildUrl(),
            method: 'GET',
            params: this.buildParams(params),
            responseType: 'stream',
            timeoutSecs,
            signal,
        };

        try {
            const response = await this.httpClient.call(requestOpts);
            return cast(response.data);
        } catch (err) {
            catchNotFoundForResourceOrThrow(err as ApifyApiError, this.id);
        }

        return undefined;
    }
}

/**
 * @since Added in 2.20.0
 */
export interface LogOptions extends TimeoutOptions {
    /** @default false */
    raw?: boolean;
}

/**
 * Options for {@link LogClient.get}.
 */
export interface LogGetOptions extends LogOptions {
    /**
     * If `true`, the log is returned as a Uint8Array instead of a string. It only selects
     * the return type; to read the log incrementally, use {@link LogClient.stream}.
     * @default false
     */
    buffer?: boolean;
}

/**
 * Logger for redirected actor logs.
 * @since Added in 2.20.0
 */
export class LoggerActorRedirect extends Logger {
    constructor(options = {}) {
        super({ skipTime: true, level: LogLevel.DEBUG, ...options });
    }

    override _log(level: LogLevel, message: string, data?: any, exception?: unknown, opts: Record<string, any> = {}) {
        if (level > this.options.level) {
            return;
        }
        if (data || exception) {
            throw new Error('Redirect logger does not use other arguments than level and message');
        }
        let { prefix } = opts;
        prefix = prefix ? `${prefix}` : '';

        let maybeDate = '';
        if (!this.options.skipTime) {
            maybeDate = `${new Date().toISOString().replace('Z', '').replace('T', ' ')} `;
        }

        const line = `${c.gray(maybeDate)}${c.cyan(prefix)}${message || ''}`;

        // All redirected logs are logged at info level to avid any console specific formating for non-info levels,
        // which have already been applied once to the original log. (For example error stack traces etc.)
        this._outputWithConsole(LogLevel.INFO, line);
        return line;
    }
}

/**
 * Helper class for redirecting streamed Actor logs to another log.
 *
 * When the log stream is cut off while the run is still going, for example after the run has logged nothing for
 * several minutes, the stream is reopened and the redirection resumes after the last redirected message.
 * @since Added in 2.20.0
 */
export class StreamedLog {
    #destinationLog: Log;
    #streamBuffer: Uint8Array[] = [];
    #decoder = new TextDecoder();
    #splitMarker = /(?:\n|^)(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)/g;
    #since: Date | undefined;
    #receivedData = false;
    #lastRedirectedAt: Date | undefined;
    // How many redirected messages carry `#lastRedirectedAt`. Several messages can share a millisecond.
    #redirectedAtLastTimestamp = 0;
    // A reopened stream replays the messages before `#replayedUntil`, and the first `#replaySkipCount` messages at it.
    #replayedUntil: Date | undefined;
    #replaySkipCount = 0;

    #logClient: LogClient;
    #signal: AbortSignal | undefined;
    #streamingTask: Promise<void> | null = null;
    #stopLogging = false;
    #stopController = new AbortController();
    #wakeController = new AbortController();

    constructor(options: StreamedLogOptions) {
        const { toLog, logClient, signal } = options;
        this.#destinationLog = toLog;
        this.#logClient = logClient;
        this.#signal = signal;
        this.#since = resolveStreamedLogSince(options, log, 'StreamedLogOptions');
    }

    /**
     * The timestamp of the last redirected log message, or `undefined` if nothing has been redirected yet.
     *
     * To continue the redirection later, for example after the process that redirects the log restarts, save it and
     * pass it plus one millisecond as `since` to {@link RunClient.getStreamedLog}.
     */
    get lastRedirectedAt(): Date | undefined {
        return this.#lastRedirectedAt;
    }

    /**
     * Start log redirection.
     */
    public start(): void {
        if (this.#streamingTask) {
            throw new Error('Streaming task already active');
        }
        this.#stopLogging = false;
        this.#receivedData = false;
        this.#stopController = new AbortController();
        this.#wakeController = new AbortController();
        this.#streamingTask = this.#streamLog();
    }

    /**
     * Stop log redirection. Waits up to one second for lines already in flight, then aborts the log stream request. If
     * no stream has delivered anything yet, reads the whole log in one request instead.
     */
    public async stop(): Promise<void> {
        if (!this.#streamingTask) {
            throw new Error('Streaming task is not active');
        }
        this.#stopLogging = true;
        this.#wakeController.abort();
        const stopController = this.#stopController;
        const abortTimeout = setTimeout(() => stopController.abort(), STOP_GRACE_MILLIS);
        try {
            await this.#streamingTask;
        } catch (err) {
            if (!(err instanceof Error && err.name === 'AbortError')) {
                throw err;
            }
        } finally {
            clearTimeout(abortTimeout);
            this.#streamingTask = null;
        }
    }

    /**
     * Get log stream from response and redirect it to another log.
     *
     * The API serves the log of a run that has not logged anything yet as an empty stream that ends at once, so the
     * stream is reopened until the first bytes arrive. A stream that broke off after it had delivered data is reopened
     * too. A stream that ends without an error after delivering data carried the whole log of a finished run.
     */
    async #streamLog(): Promise<void> {
        const signal = this.#signal
            ? AbortSignal.any([this.#signal, this.#stopController.signal])
            : this.#stopController.signal;
        try {
            let retryMillis = EMPTY_LOG_STREAM_RETRY_MILLIS;
            for (;;) {
                if (this.#stopLogging) {
                    // A stream opened this late would be cut after its first chunk. If no stream has delivered
                    // anything yet, fetch the log in one request instead.
                    if (!this.#receivedData) {
                        // `signal` is aborted once the stop grace period ends, which would cut this read short.
                        const logContent = await this.#logClient.get({ raw: true, signal: this.#signal });
                        this.#streamBuffer.push(new TextEncoder().encode(logContent ?? ''));
                        this.#logBufferContent();
                    }
                    return;
                }
                let logStream: ReadableStream<Uint8Array> | undefined;
                try {
                    logStream = await this.#logClient.stream({ raw: true, signal });
                } catch (err) {
                    // The stop grace period ended while the stream was connecting.
                    if (this.#stopLogging && !this.#signal?.aborted) continue;
                    throw err;
                }
                if (!logStream) {
                    return;
                }
                if (this.#stopLogging) {
                    // Cancelling a stream that has already failed rejects with its error.
                    await logStream.cancel().catch(() => {});
                    continue;
                }
                const brokeOff = await this.#redirectLogStream(logStream, signal);
                if (this.#receivedData && !brokeOff) {
                    return;
                }
                const wake = AbortSignal.any([signal, this.#wakeController.signal]);
                if (this.#receivedData) {
                    await sleep(BROKEN_LOG_STREAM_REOPEN_MILLIS, wake);
                } else {
                    await sleep(retryMillis, wake);
                    retryMillis = Math.min(retryMillis * 2, EMPTY_LOG_STREAM_MAX_RETRY_MILLIS);
                }
            }
        } catch (err) {
            if (signal.aborted) return;
            log.warning(`Log redirection stopped due to error`, err as Error);
        }
    }

    /**
     * Redirect one log stream until it ends or redirection is stopped. Return whether it broke off and has to be
     * opened again.
     */
    async #redirectLogStream(logStream: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<boolean> {
        // A chunk may end in the middle of a line. The incomplete rest waits here for the next chunk.
        let remainder = new Uint8Array();

        try {
            for await (const chunk of logStream) {
                if (chunk.length) {
                    this.#receivedData = true;
                }
                const chunkWithRemainder = new Uint8Array(remainder.length + chunk.length);
                chunkWithRemainder.set(remainder, 0);
                chunkWithRemainder.set(chunk, remainder.length);

                // Everything before the last end of line is complete.
                const lastCompleteMessageIndex = chunkWithRemainder.lastIndexOf(0x0a);
                if (lastCompleteMessageIndex === -1) {
                    remainder = chunkWithRemainder;
                } else {
                    remainder = chunkWithRemainder.slice(lastCompleteMessageIndex);
                    this.#streamBuffer.push(chunkWithRemainder.slice(0, lastCompleteMessageIndex));
                    this.#logBufferContent();
                }

                // Keep processing the new data until stopped
                if (this.#stopLogging) {
                    break;
                }
            }
        } catch (err) {
            // An aborted stream still redirects its unterminated last line below.
            if (!signal.aborted) {
                if (!this.#receivedData || this.#stopLogging || !this.#isBrokenRead(err)) throw err;
                if (this.#replayCaughtUp()) {
                    log.debug('Log stream broke off, reopening it', err as Error);
                    this.#prepareReopen();
                    return true;
                }
                log.warning(
                    'Log redirection stopped: the reopened log stream broke off again before it reached the last redirected line',
                    err as Error,
                );
            }
        }

        // Maybe it is incomplete, maybe it is the last message without an end of line.
        this.#streamBuffer.push(remainder);
        this.#logBufferContent();
        return false;
    }

    /**
     * Whether `error`, thrown while reading the stream, means the transport cut the stream off. A timeout counts,
     * since an HTTP library ends a stream that has carried no data for a while with one.
     */
    #isBrokenRead(error: unknown): boolean {
        return this.#logClient.httpClient.isRetryableTransportError(error);
    }

    /**
     * Make the reopened stream redirect only the messages after the last redirected one. The API cannot continue a log
     * stream from a given point, so the reopened stream replays the log from its start.
     */
    #prepareReopen(): void {
        this.#replayedUntil = this.#lastRedirectedAt;
        this.#replaySkipCount = this.#redirectedAtLastTimestamp;
    }

    /** Whether the current stream got at least as far as the stream before it. */
    #replayCaughtUp(): boolean {
        return this.#replayedUntil === undefined || this.#replaySkipCount === 0;
    }

    /** Whether a message of a reopened stream was already redirected before the stream was reopened. */
    #isReplayed(logTime: Date): boolean {
        if (this.#replayedUntil === undefined) return false;
        if (logTime < this.#replayedUntil) return true;
        if (logTime.getTime() === this.#replayedUntil.getTime() && this.#replaySkipCount > 0) {
            this.#replaySkipCount -= 1;
            return true;
        }
        this.#replayedUntil = undefined;
        return false;
    }

    #rememberRedirected(logTime: Date): void {
        if (logTime.getTime() === this.#lastRedirectedAt?.getTime()) {
            this.#redirectedAtLastTimestamp += 1;
        } else {
            this.#lastRedirectedAt = logTime;
            this.#redirectedAtLastTimestamp = 1;
        }
    }

    /**
     * Parse the buffer and log complete messages.
     */
    #logBufferContent(): void {
        const allParts = this.#decoder.decode(concatBytes(this.#streamBuffer)).split(this.#splitMarker).slice(1);
        // Parse the buffer parts into complete messages
        const messageMarkers = allParts.filter((_, i) => i % 2 === 0);
        const messageContents = allParts.filter((_, i) => i % 2 !== 0);
        this.#streamBuffer = [];

        messageMarkers.forEach((marker, index) => {
            const decodedMarker = marker;
            const decodedContent = messageContents[index];
            const logTime = new Date(decodedMarker);
            if (this.#isReplayed(logTime)) {
                return;
            }
            // Log only relevant messages. Ignore too old log messages.
            if (this.#since && logTime < this.#since) {
                return;
            }
            const message = decodedMarker + decodedContent;

            // Original log level information is not available. Log all on info level. Log level could be guessed for
            // some logs, but for any multiline logs such guess would be probably correct only for the first line.
            this.#destinationLog.info(message.trim());
            this.#rememberRedirected(logTime);
        });
    }
}

/**
 * @since Added in 2.20.0
 */
export interface StreamedLogOptions {
    /** Log client used to communicate with the Apify API. */
    logClient: LogClient;
    /** Log to which the Actor run logs will be redirected. */
    toLog: Log;
    /**
     * Redirect only the log messages logged at this time or later. By default, the whole log is redirected.
     * Redirecting only the recent messages can be useful for long-running Actors, such as Server Actors.
     */
    since?: Date;
    /**
     * Whether to redirect all logs from Actor run start (even logs from the past).
     * @deprecated Use `since` instead. `true` is the same as no `since`, and `false` the same as `since: new Date()`.
     * Will be removed in v4.
     */
    fromStart?: boolean;
    /** Ends the log stream once it aborts. */
    signal?: AbortSignal;
}
