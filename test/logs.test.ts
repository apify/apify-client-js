import http from 'node:http';
import type { AddressInfo } from 'node:net';

import log, { Log } from '@apify/log';

import { ApifyClient, FetchHttpClient } from 'apify-client';
import { AxiosHttpClient } from 'apify-client/axios';
import type { Page } from 'puppeteer';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, expectTypeOf, test, vi } from 'vitest';

import type { LogClient } from '../src/resource_clients/log.js';
import { StreamedLog } from '../src/resource_clients/log.js';

import { DEFAULT_OPTIONS, asBrowserResult, Browser, validateRequest } from './_helper.js';
import { mockServer } from './mock_server/server.js';

describe('Log methods', () => {
    let baseUrl: string;
    const browser = new Browser();

    beforeAll(async () => {
        const server = await mockServer.start();
        await browser.start();
        baseUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
        await Promise.all([mockServer.close(), browser.cleanUpBrowser()]);
    });

    let client: ApifyClient;
    let page: Page;
    beforeEach(async () => {
        page = await browser.getInjectedPage(baseUrl, DEFAULT_OPTIONS);
        client = new ApifyClient({
            baseUrl,
            maxRetries: 0,
            ...DEFAULT_OPTIONS,
        });
    });
    afterEach(async () => {
        client = null as unknown as ApifyClient;
        page.close().catch(() => {});
    });

    describe('log(buildOrRunId)', () => {
        test('get() works', async () => {
            const logId = 'some-id';

            const res = await client.log(logId).get();
            expect(res).toBe('get-log');
            validateRequest({ query: {}, params: { logId } });

            const browserRes = await page.evaluate((id) => client.log(id).get(), logId);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { logId } });
        });

        test('get() returns undefined on 404 status code (RECORD_NOT_FOUND)', async () => {
            const logId = '404';

            const res = await client.log(logId).get();
            expect(res).toBeUndefined();
            validateRequest({ query: {}, params: { logId } });

            const browserRes = await page.evaluate((id) => client.log(id).get(), logId);
            expect(browserRes).toBeUndefined();
        });

        test('get({ buffer: true }) returns the log as raw bytes', async () => {
            const logId = 'some-id';

            const res = await client.log(logId).get({ buffer: true });
            expectTypeOf(res).toEqualTypeOf<Uint8Array | undefined>();
            expectTypeOf(() => client.log(logId).get()).returns.resolves.toEqualTypeOf<string | undefined>();
            expect(res).toBeInstanceOf(Buffer);
            expect(new TextDecoder().decode(res)).toBe('get-log');
            validateRequest({ query: {}, params: { logId } });

            const browserRes = await page.evaluate(async (id) => {
                const buffer = await client.log(id).get({ buffer: true });
                return { isUint8Array: buffer instanceof Uint8Array, text: new TextDecoder().decode(buffer) };
            }, logId);
            expect(browserRes).toEqual({ isUint8Array: true, text: 'get-log' });
            validateRequest({ query: {}, params: { logId } });
        });

        test('get({ buffer: true }) passes the raw option to the API', async () => {
            const logId = 'some-id';

            await client.log(logId).get({ buffer: true, raw: true });
            validateRequest({ query: { raw: true }, params: { logId } });
        });

        test('get({ buffer: true }) returns undefined on 404 status code (RECORD_NOT_FOUND)', async () => {
            const logId = '404';

            const res = await client.log(logId).get({ buffer: true });
            expect(res).toBeUndefined();
            validateRequest({ query: {}, params: { logId } });

            const browserRes = await page.evaluate((id) => client.log(id).get({ buffer: true }), logId);
            expect(browserRes).toBeUndefined();
        });

        test('stream() works', async () => {
            const logId = 'some-id';

            const res = await client.log(logId).stream();
            expectTypeOf(res).toEqualTypeOf<ReadableStream<Uint8Array> | undefined>();
            expect(res).toBeInstanceOf(ReadableStream);
            expect(await new Response(res).text()).toBe('get-log');
            validateRequest({ query: { stream: true }, params: { logId } });

            const browserRes = await page.evaluate(async (id) => {
                const stream = await client.log(id).stream();
                return { isWebStream: stream instanceof ReadableStream, text: await new Response(stream).text() };
            }, logId);
            expect(browserRes).toEqual({ isWebStream: true, text: 'get-log' });
            validateRequest({ query: { stream: true }, params: { logId } });
        });

        test('stream() returns undefined on 404 status code', async () => {
            const logId = '404';

            const res = await client.log(logId).stream();
            expect(res).toBeUndefined();
            validateRequest({ query: { stream: true }, params: { logId } });

            const browserRes = await page.evaluate((id) => client.log(id).stream(), logId);
            expect(browserRes).toBeUndefined();
        });
    });
});

test('StreamedLog redirects the whole log when stop() lands while an empty log stream is being reopened', async () => {
    const lines = [0, 1, 2].map((i) => `2025-01-01T00:00:0${i}.000Z line ${i}\n`);
    const { promise: reopenedStreamGate, resolve: openReopenedStream } = Promise.withResolvers<void>();
    const stream = vi
        .fn()
        .mockResolvedValueOnce(new Blob([]).stream())
        .mockImplementationOnce(async () => {
            await reopenedStreamGate;
            return new Blob(lines).stream();
        });
    const logClient = { stream, get: vi.fn().mockResolvedValue(lines.join('')) } as unknown as LogClient;
    const toLog = new Log();
    const info = vi.spyOn(toLog, 'info').mockImplementation(() => {});

    const streamedLog = new StreamedLog({ toLog, logClient });
    streamedLog.start();
    await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    const stopping = streamedLog.stop();
    openReopenedStream();
    await stopping;

    expect(info.mock.calls).toEqual(lines.map((line) => [line.trim()]));
});

test('StreamedLog redirects the whole log when the stream opened during stop() has already failed', async () => {
    const lines = [0, 1, 2].map((i) => `2025-01-01T00:00:0${i}.000Z line ${i}\n`);
    const { promise: reopenedStreamGate, resolve: openReopenedStream } = Promise.withResolvers<void>();
    const stream = vi
        .fn()
        .mockResolvedValueOnce(new Blob([]).stream())
        .mockImplementationOnce(async () => {
            await reopenedStreamGate;
            return new ReadableStream({ start: (controller) => controller.error(new Error('socket hang up')) });
        });
    const logClient = { stream, get: vi.fn().mockResolvedValue(lines.join('')) } as unknown as LogClient;
    const toLog = new Log();
    const info = vi.spyOn(toLog, 'info').mockImplementation(() => {});

    const streamedLog = new StreamedLog({ toLog, logClient });
    streamedLog.start();
    await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    const stopping = streamedLog.stop();
    openReopenedStream();
    await stopping;

    expect(info.mock.calls).toEqual(lines.map((line) => [line.trim()]));
});

test('StreamedLog doubles the pause between empty log streams up to its cap', async () => {
    vi.useFakeTimers();
    try {
        const streamTimes: number[] = [];
        const stream = vi.fn().mockImplementation(async () => {
            streamTimes.push(Date.now());
            const chunks = streamTimes.length <= 6 ? [] : [Buffer.from('2025-01-01T00:00:00.000Z line\n')];
            return new Blob(chunks).stream();
        });
        const logClient = { stream, get: vi.fn() } as unknown as LogClient;
        const toLog = new Log();
        vi.spyOn(toLog, 'info').mockImplementation(() => {});

        const streamedLog = new StreamedLog({ toLog, logClient });
        streamedLog.start();
        await vi.advanceTimersByTimeAsync(17_500);
        await streamedLog.stop();

        const pauses = streamTimes.slice(1).map((time, i) => time - streamTimes[i]);
        expect(pauses).toEqual([500, 1_000, 2_000, 4_000, 5_000, 5_000]);
    } finally {
        vi.useRealTimers();
    }
});

test('StreamedLog reads the whole log when the stop grace period ends while a log stream is connecting', async () => {
    const lines = [0, 1, 2].map((i) => `2025-01-01T00:00:0${i}.000Z line ${i}\n`);
    const stream = vi.fn().mockImplementation(
        async ({ signal }: { signal: AbortSignal }) =>
            new Promise((_, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            }),
    );
    const logClient = { stream, get: vi.fn().mockResolvedValue(lines.join('')) } as unknown as LogClient;
    const toLog = new Log();
    const info = vi.spyOn(toLog, 'info').mockImplementation(() => {});

    const streamedLog = new StreamedLog({ toLog, logClient });
    streamedLog.start();
    await vi.waitFor(() => expect(stream).toHaveBeenCalled());
    await streamedLog.stop();

    expect(info.mock.calls).toEqual(lines.map((line) => [line.trim()]));
});

test('StreamedLog neither reopens nor reads a log that does not exist', async () => {
    const stream = vi.fn().mockResolvedValue(undefined);
    const get = vi.fn();
    const logClient = { stream, get } as unknown as LogClient;

    const streamedLog = new StreamedLog({ toLog: new Log(), logClient });
    streamedLog.start();
    await streamedLog.stop();

    expect(stream).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
});

test('StreamedLog reports a failing one-shot log read and still stops', async () => {
    const stream = vi.fn().mockImplementation(async () => new Blob([]).stream());
    const get = vi.fn().mockRejectedValue(new Error('Simulated log read failure'));
    const logClient = { stream, get } as unknown as LogClient;
    const warning = vi.spyOn(log, 'warning').mockImplementation(() => {});

    try {
        const streamedLog = new StreamedLog({ toLog: new Log(), logClient });
        streamedLog.start();
        await vi.waitFor(() => expect(stream).toHaveBeenCalled());
        await streamedLog.stop();

        expect(get).toHaveBeenCalledTimes(1);
        expect(warning).toHaveBeenCalledWith('Log redirection stopped due to error', expect.any(Error));
    } finally {
        warning.mockRestore();
    }
});

const LINES = [0, 1, 2, 3].map((i) => `2025-01-01T00:00:0${i}.000Z line ${i}\n`);
const LINE_TIMES = [0, 1, 2, 3].map((i) => new Date(`2025-01-01T00:00:0${i}.000Z`));

/** The error a `fetch` response body fails with in Node.js once the connection drops. */
function brokenStreamError(code = 'UND_ERR_SOCKET'): TypeError {
    return new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code }) });
}

/**
 * A log stream that delivers the chunks and then ends, or fails with `error` when one is given. Its `drained` resolves
 * once all the chunks have been read.
 */
function logStreamOf(chunks: string[], error?: Error) {
    const pending = chunks.map((chunk) => new TextEncoder().encode(chunk));
    const { promise: drained, resolve: markDrained } = Promise.withResolvers<void>();
    const logStream = new ReadableStream<Uint8Array>({
        pull(controller) {
            const chunk = pending.shift();
            if (chunk) {
                controller.enqueue(chunk);
                return;
            }
            markDrained();
            if (error) controller.error(error);
            else controller.close();
        },
    });
    return Object.assign(logStream, { drained });
}

/** A `StreamedLog` over the given log streams, opened one after another, with a spy on the redirected messages. */
function streamedLogOver(logStreams: ReturnType<typeof logStreamOf>[], options: { since?: Date } = {}) {
    const stream = vi.fn();
    for (const logStream of logStreams) stream.mockResolvedValueOnce(logStream);
    const logClient = { stream, get: vi.fn(), httpClient: new FetchHttpClient() } as unknown as LogClient;
    const toLog = new Log();
    const info = vi.spyOn(toLog, 'info').mockImplementation(() => {});
    return { streamedLog: new StreamedLog({ toLog, logClient, ...options }), stream, info, logClient };
}

/** Redirects the log streams to their end, passing the pause before each reopen with fake timers. */
async function redirectToEnd(streamedLog: StreamedLog, logStreams: ReturnType<typeof logStreamOf>[]): Promise<void> {
    streamedLog.start();
    for (const logStream of logStreams) {
        await logStream.drained;
        if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(1_000);
    }
    await streamedLog.stop();
}

test('StreamedLog.lastRedirectedAt is undefined before any message', () => {
    const { streamedLog } = streamedLogOver([]);

    expect(streamedLog.lastRedirectedAt).toBeUndefined();
});

test('StreamedLog.lastRedirectedAt ignores the messages skipped for being older than since', async () => {
    const logStreams = [logStreamOf(LINES)];
    const { streamedLog, info } = streamedLogOver(logStreams, { since: new Date(LINE_TIMES[3].getTime() + 1) });

    await redirectToEnd(streamedLog, logStreams);

    expect(info).not.toHaveBeenCalled();
    expect(streamedLog.lastRedirectedAt).toBeUndefined();
});

test('StreamedLog resumes from a saved lastRedirectedAt plus one millisecond', async () => {
    const earlierLogStreams = [logStreamOf(LINES.slice(0, 2))];
    const earlier = streamedLogOver(earlierLogStreams);
    await redirectToEnd(earlier.streamedLog, earlierLogStreams);
    const saved = earlier.streamedLog.lastRedirectedAt!;

    const logStreams = [logStreamOf(LINES)];
    const { streamedLog, info } = streamedLogOver(logStreams, { since: new Date(saved.getTime() + 1) });
    await redirectToEnd(streamedLog, logStreams);

    expect(saved).toEqual(LINE_TIMES[1]);
    expect(info.mock.calls).toEqual(LINES.slice(2).map((line) => [line.trim()]));
    expect(streamedLog.lastRedirectedAt).toEqual(LINE_TIMES[3]);
});

test('StreamedLog applies since to the unterminated last line', async () => {
    const logStreams = [logStreamOf([LINES[0], LINES[1].trimEnd()])];
    const { streamedLog, info } = streamedLogOver(logStreams, { since: new Date(LINE_TIMES[1].getTime() + 1) });

    await redirectToEnd(streamedLog, logStreams);

    expect(info).not.toHaveBeenCalled();
});

test('StreamedLog redirects a message whose first chunk has no end of line', async () => {
    const logStreams = [logStreamOf([LINES[0].slice(0, 27), LINES[0].slice(27)])];
    const { streamedLog, info } = streamedLogOver(logStreams);

    await redirectToEnd(streamedLog, logStreams);

    expect(info.mock.calls).toEqual([[LINES[0].trim()]]);
});

describe('StreamedLog over a log stream that breaks off', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    test.each([
        { name: 'a dropped connection', error: brokenStreamError() },
        { name: 'a body timeout', error: brokenStreamError('UND_ERR_BODY_TIMEOUT') },
    ])('reopens the stream after $name and skips the redirected lines', async ({ error }) => {
        // Two messages share the last redirected millisecond, and only the first one arrived before the break.
        const sameMillisecond = LINES[1].replace('line 1', 'line 1b');
        const logStreams = [
            logStreamOf([LINES[0], LINES[1]], error),
            logStreamOf([LINES[0], LINES[1], sameMillisecond, LINES[2]]),
        ];
        const { streamedLog, stream, info } = streamedLogOver(logStreams);

        await redirectToEnd(streamedLog, logStreams);

        expect(stream).toHaveBeenCalledTimes(2);
        expect(info.mock.calls).toEqual([LINES[0], LINES[1], sameMillisecond, LINES[2]].map((line) => [line.trim()]));
        expect(streamedLog.lastRedirectedAt).toEqual(LINE_TIMES[2]);
    });

    test('drops the unterminated last line, which the reopened stream delivers in full', async () => {
        const logStreams = [
            logStreamOf([LINES[0], LINES[1].slice(0, 30)], brokenStreamError()),
            logStreamOf([LINES[0], LINES[1]]),
        ];
        const { streamedLog, info } = streamedLogOver(logStreams);

        await redirectToEnd(streamedLog, logStreams);

        expect(info.mock.calls).toEqual([LINES[0], LINES[1]].map((line) => [line.trim()]));
    });

    test('stops when the reopened stream breaks off before the last redirected line', async () => {
        const warning = vi.spyOn(log, 'warning').mockImplementation(() => {});
        const logStreams = [
            logStreamOf([LINES[0], LINES[1]], brokenStreamError()),
            logStreamOf([LINES[0]], brokenStreamError()),
        ];
        const { streamedLog, stream, info } = streamedLogOver(logStreams);

        await redirectToEnd(streamedLog, logStreams);

        expect(stream).toHaveBeenCalledTimes(2);
        expect(info.mock.calls).toEqual([LINES[0], LINES[1]].map((line) => [line.trim()]));
        expect(warning).toHaveBeenCalledExactlyOnceWith(
            'Log redirection stopped: the reopened log stream broke off again before it reached the last redirected line',
            expect.any(TypeError),
        );
    });

    test.each([
        { name: 'an error that is not a transport one', chunks: [LINES[0]], error: new Error('Simulated failure') },
        { name: 'a dropped connection before any data', chunks: [], error: brokenStreamError() },
    ])('does not reopen the stream after $name', async ({ chunks, error }) => {
        const warning = vi.spyOn(log, 'warning').mockImplementation(() => {});
        const logStreams = [logStreamOf(chunks, error)];
        const { streamedLog, stream } = streamedLogOver(logStreams);

        await redirectToEnd(streamedLog, logStreams);

        expect(stream).toHaveBeenCalledTimes(1);
        expect(warning).toHaveBeenCalledExactlyOnceWith('Log redirection stopped due to error', error);
    });
});

test("StreamedLog opens log streams with timeoutSecs: 'noTimeout' and keeps default timeout on one-shot get fallback", async () => {
    const logStreams = [logStreamOf([LINES[0]])];
    const { streamedLog, stream } = streamedLogOver(logStreams);

    await redirectToEnd(streamedLog, logStreams);

    expect(stream).toHaveBeenCalledExactlyOnceWith({
        raw: true,
        timeoutSecs: 'noTimeout',
        signal: expect.any(AbortSignal),
    });

    const emptyStream = vi.fn().mockResolvedValue(new Blob([]).stream());
    const get = vi.fn().mockResolvedValue(LINES[0]);
    const fallbackClient = { stream: emptyStream, get } as unknown as LogClient;
    const toLog = new Log();
    vi.spyOn(toLog, 'info').mockImplementation(() => {});

    const fallbackLog = new StreamedLog({ toLog, logClient: fallbackClient });
    fallbackLog.start();
    await vi.waitFor(() => expect(emptyStream).toHaveBeenCalledTimes(1));
    await fallbackLog.stop();

    expect(emptyStream).toHaveBeenCalledWith({
        raw: true,
        timeoutSecs: 'noTimeout',
        signal: expect.any(AbortSignal),
    });
    expect(get).toHaveBeenCalledExactlyOnceWith({ raw: true, signal: undefined });
});

describe('StreamedLog over a real idle HTTP log stream', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    test.each([
        {
            name: 'FetchHttpClient',
            createHttpClient: () => new FetchHttpClient({ timeoutLongSecs: 0.08, timeoutMaxSecs: 0.08, maxRetries: 0 }),
        },
        {
            name: 'AxiosHttpClient',
            createHttpClient: () => new AxiosHttpClient({ timeoutLongSecs: 0.08, timeoutMaxSecs: 0.08, maxRetries: 0 }),
        },
    ])('$name keeps redirecting past timeoutLongSecs without dropping or reopening', async ({ createHttpClient }) => {
        let requestCount = 0;
        const { promise: done, resolve: markDone } = Promise.withResolvers<void>();
        const server = http.createServer((_req, res) => {
            requestCount += 1;
            res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
            res.flushHeaders();
            res.write(LINES[0]);
            const timer = setTimeout(() => {
                if (!res.destroyed) {
                    res.end(LINES[1], () => markDone());
                }
            }, 250);
            res.on('close', () => clearTimeout(timer));
        });
        await new Promise<void>((resolve) => {
            server.listen(0, '127.0.0.1', resolve);
        });

        const httpClient = createHttpClient();
        const warning = vi.spyOn(log, 'warning').mockImplementation(() => {});
        try {
            const { port } = server.address() as AddressInfo;
            const client = ApifyClient.withCustomHttpClient({
                baseUrl: `http://127.0.0.1:${port}`,
                token: 'test_token',
                httpClient,
            });
            const toLog = new Log();
            const info = vi.spyOn(toLog, 'info').mockImplementation(() => {});
            const streamedLog = new StreamedLog({ toLog, logClient: client.log('idle-run') });

            streamedLog.start();
            await done;
            await vi.waitFor(() => expect(info).toHaveBeenCalledTimes(2), { timeout: 2_000 });
            await streamedLog.stop();

            expect(requestCount).toBe(1);
            expect(info.mock.calls).toEqual([[LINES[0].trim()], [LINES[1].trim()]]);
            expect(warning).not.toHaveBeenCalled();
        } finally {
            await httpClient.close?.();
            server.closeAllConnections();
            await new Promise<void>((resolve) => {
                server.close(() => resolve());
            });
        }
    });

    test.each([
        {
            name: 'FetchHttpClient',
            createHttpClient: () => new FetchHttpClient({ timeoutLongSecs: 0.08, timeoutMaxSecs: 0.08, maxRetries: 0 }),
        },
        {
            name: 'AxiosHttpClient',
            createHttpClient: () => new AxiosHttpClient({ timeoutLongSecs: 0.08, timeoutMaxSecs: 0.08, maxRetries: 0 }),
        },
    ])('$name still aborts an idle stream when an external signal aborts', async ({ createHttpClient }) => {
        const { promise: firstChunkSent, resolve: markFirstChunkSent } = Promise.withResolvers<void>();
        const { promise: requestClosed, resolve: markRequestClosed } = Promise.withResolvers<void>();
        const server = http.createServer((req, res) => {
            res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
            res.flushHeaders();
            res.write(LINES[0], () => markFirstChunkSent());
            req.on('close', () => markRequestClosed());
        });
        await new Promise<void>((resolve) => {
            server.listen(0, '127.0.0.1', resolve);
        });

        const httpClient = createHttpClient();
        try {
            const { port } = server.address() as AddressInfo;
            const client = ApifyClient.withCustomHttpClient({
                baseUrl: `http://127.0.0.1:${port}`,
                token: 'test_token',
                httpClient,
            });
            const toLog = new Log();
            const info = vi.spyOn(toLog, 'info').mockImplementation(() => {});
            const controller = new AbortController();
            const streamedLog = new StreamedLog({
                toLog,
                logClient: client.log('aborted-run'),
                signal: controller.signal,
            });

            streamedLog.start();
            await firstChunkSent;
            await vi.waitFor(() => expect(info).toHaveBeenCalledTimes(1), { timeout: 2_000 });
            controller.abort(new Error('caller cancelled'));
            await requestClosed;
            await streamedLog.stop();

            expect(info.mock.calls).toEqual([[LINES[0].trim()]]);
        } finally {
            await httpClient.close?.();
            server.closeAllConnections();
            await new Promise<void>((resolve) => {
                server.close(() => resolve());
            });
        }
    });
});
