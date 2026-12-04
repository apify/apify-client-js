import type { AddressInfo } from 'node:net';
import { setTimeout as setTimeoutNode } from 'node:timers/promises';

import c from 'ansi-colors';
import { ApifyApiError, ApifyClient, ArgumentValidationError } from 'apify-client';
import type { Page } from 'puppeteer';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { DEFAULT_OPTIONS, asBrowserResult, Browser, validateRequest } from './_helper.js';
import * as fixtures from './mock_server/fixtures.js';
import { mockServer } from './mock_server/server.js';
import { MOCKED_ACTOR_LOGS_PROCESSED } from './mock_server/test_utils.js';

describe('Run methods', () => {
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

    describe('runs()', () => {
        test('list() works single status', async () => {
            const query = {
                limit: 5,
                offset: 3,
                desc: true,
                status: 'SUCCEEDED',
            } as const;

            const res = await client.runs().list(query);
            validateRequest({ query, endpointId: 'list-runs' });

            const browserRes = await page.evaluate((opts) => client.runs().list(opts), query);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query });
        });

        test('list() works multiple statuses', async () => {
            const query = {
                limit: 5,
                offset: 3,
                desc: true,
                status: ['SUCCEEDED' as const, 'FAILED' as const],
            };

            const expectedQuery = {
                ...query,
                status: 'SUCCEEDED,FAILED', // This is what should be sent to the API
            };

            const res = await client.runs().list(query);
            validateRequest({ query: expectedQuery, endpointId: 'list-runs' });

            const browserRes = await page.evaluate((opts) => client.runs().list(opts), query);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: expectedQuery, endpointId: 'list-runs' });
        });

        test('list() allows startedBefore and startedAfter to be passed as Date object', async () => {
            const now = new Date();
            const query = {
                startedBefore: now,
                startedAfter: now,
            };

            const expectedQuery = {
                startedBefore: now.toISOString(),
                startedAfter: now.toISOString(),
            };

            const res = await client.runs().list(query);
            validateRequest({ query: expectedQuery, endpointId: 'list-runs' });

            const browserRes = await page.evaluate((opts) => client.runs().list(opts), query);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: expectedQuery });
        });

        test('list() works with the standby deployment filter', async () => {
            const query = {
                status: 'RUNNING' as const,
                deployment: ['SINGLE_TENANT' as const, 'MULTI_TENANT_OWNER_PAID' as const],
            };

            const expectedQuery = {
                ...query,
                deployment: 'SINGLE_TENANT,MULTI_TENANT_OWNER_PAID',
            };

            const res = await client.runs().list(query);
            validateRequest({ query: expectedQuery, endpointId: 'list-runs' });

            const browserRes = await page.evaluate((opts) => client.runs().list(opts), query);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: expectedQuery, endpointId: 'list-runs' });
        });

        test('list() allows startedBefore and startedAfter to be passed as string', async () => {
            const now = new Date();
            const query = {
                startedBefore: now.toISOString(),
                startedAfter: now.toISOString(),
            };

            const expectedQuery = {
                ...query,
            };

            const res = await client.runs().list(query);
            validateRequest({ query: expectedQuery, endpointId: 'list-runs' });

            const browserRes = await page.evaluate((opts) => client.runs().list(opts), query);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: expectedQuery, endpointId: 'list-runs' });
        });
    });

    describe('run()', () => {
        test('get() works', async () => {
            const runId = 'some-run-id';

            const res = await client.run(runId).get();
            expect(res?.id).toEqual('get-run');
            validateRequest({ query: {}, params: { runId } });

            const browserRes = await page.evaluate((rId) => client.run(rId).get(), runId);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { runId } });
        });

        test('get() returns undefined on 404 status code (RECORD_NOT_FOUND)', async () => {
            const runId = '404';

            const res = await client.run(runId).get();
            expect(res).toBeUndefined();
            validateRequest({ query: {}, params: { runId } });

            const browserRes = await page.evaluate((rId) => client.run(rId).get(), runId);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { runId } });
        });

        test('abort() works', async () => {
            const runId = 'some-run-id';

            const res = await client.run(runId).abort();
            expect(res.id).toEqual('abort-run');
            validateRequest({ query: {}, params: { runId } });

            const browserRes = await page.evaluate((rId) => client.run(rId).abort(), runId);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { runId } });
        });

        test('resurrect() works', async () => {
            const runId = 'some-run-id';

            // The run timeout travels to the API as `timeout`, while the client option is `runTimeoutSecs`.
            const options = { build: 'some-build', memory: 1024, runTimeoutSecs: 400 };
            const query = { build: 'some-build', memory: 1024, timeout: 400 };

            const res = await client.run(runId).resurrect(options);
            expect(res.id).toEqual('resurrect-run');
            validateRequest({ query, params: { runId } });

            const browserRes = await page.evaluate((rId, opts) => client.run(rId).resurrect(opts), runId, options);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query, params: { runId } });
        });

        test('metamorph() works', async () => {
            const runId = 'some-run-id';
            const targetActorId = 'some-target-id';
            const input = { some: 'body' };
            const build = '1.2.0';

            const options = { build };

            const actualQuery = {
                targetActorId,
                build,
            };

            const res = await client.run(runId).metamorph(targetActorId, input, options);
            validateRequest({
                endpointId: 'metamorph-run',
                query: actualQuery,
                params: { runId },
                body: input,
            });

            const browserRes = await page.evaluate(
                (rId, targetId, i, opts) => {
                    return client.run(rId).metamorph(targetId, i, opts);
                },
                runId,
                targetActorId,
                input,
                options,
            );
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({
                query: actualQuery,
                params: { runId },
                body: input,
            });
        });

        test('metamorph() passes contentType through as the request header', async () => {
            const runId = 'some-run-id';
            const targetActorId = 'some-target-id';
            const contentType = 'application/json; charset=utf-8';
            const input = { foo: 'bar' };

            const expectedRequest = {
                query: { targetActorId },
                params: { runId },
                body: { foo: 'bar' },
                additionalHeaders: { 'content-type': contentType },
            };

            const res = await client.run(runId).metamorph(targetActorId, input, { contentType });
            expect(res.id).toEqual('metamorph-run');
            validateRequest(expectedRequest);

            const browserRes = await page.evaluate(
                (rId, tId, i, cType) => {
                    return client.run(rId).metamorph(tId, i, { contentType: cType });
                },
                runId,
                targetActorId,
                input,
                contentType,
            );
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest(expectedRequest);
        });

        test('metamorph() works with functions in input', async () => {
            const runId = 'some-run-id';
            const targetActorId = 'some-target-id';
            const input = {
                foo: 'bar',
                fn: async (a: number, b: number) => a + b,
            };

            const expectedRequest = {
                query: { targetActorId },
                params: { runId },
                body: { foo: 'bar', fn: input.fn.toString() },
                additionalHeaders: { 'content-type': 'application/json' },
            };

            const res = await client.run(runId).metamorph(targetActorId, input);
            expect(res.id).toEqual('metamorph-run');
            validateRequest(expectedRequest);

            const browserRes = await page.evaluate(
                (rId, tId) => {
                    return client.run(rId).metamorph(tId, {
                        foo: 'bar',
                        fn: async (a: number, b: number) => a + b,
                    });
                },
                runId,
                targetActorId,
            );
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest(expectedRequest);
        });

        test('reboot() works', async () => {
            const runId = 'some-run-id';

            const res = await client.run(runId).reboot();
            expect(res.id).toEqual('reboot-run');
            validateRequest({ query: {}, params: { runId } });

            const browserRes = await page.evaluate((rId) => client.run(rId).reboot(), runId);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { runId } });
        });

        test('waitForFinish() works', async () => {
            const runId = 'some-run-id';
            const waitSecs = 0.1;
            const data = { ...fixtures.run, status: 'SUCCEEDED' };
            const body = { data };

            setTimeout(() => mockServer.setResponse({ body }), (waitSecs * 1000) / 2);
            const res = await client.run(runId).waitForFinish({ waitSecs });
            expect(res).toMatchObject({ id: fixtures.run.id, status: 'SUCCEEDED' });
            validateRequest({ query: { waitForFinish: 0 }, params: { runId } });

            const browserRes = await page.evaluate(
                (rId, ws) => client.run(rId).waitForFinish({ waitSecs: ws }),
                runId,
                waitSecs,
            );
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: { waitForFinish: 0 }, params: { runId } });
        });

        test('waitForFinish() resolves immediately with waitSecs: 0', async () => {
            const runId = 'some-run-id';
            const waitSecs = 0;
            const data = { ...fixtures.run, status: 'SUCCEEDED' };
            const body = { data };

            setTimeout(() => mockServer.setResponse({ body }), 10);
            const res = await client.run(runId).waitForFinish({ waitSecs });
            expect(res).toMatchObject({ id: fixtures.run.id, status: 'SUCCEEDED' });
            validateRequest({ query: { waitForFinish: 0 }, params: { runId } });

            const browserRes = await page.evaluate(
                (rId, ws) => client.run(rId).waitForFinish({ waitSecs: ws }),
                runId,
                waitSecs,
            );
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: { waitForFinish: 0 }, params: { runId } });
        });

        test('dataset().get() works', async () => {
            const runId = 'some-run-id';

            const res = await client.run(runId).dataset().get();
            expect(res?.id).toEqual('run-dataset');

            validateRequest({ query: {}, params: { runId } });

            const browserRes = await page.evaluate((rId) => client.run(rId).dataset().get(), runId);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { runId } });
        });

        test('keyValueStore().get() works', async () => {
            const runId = 'some-run-id';

            const res = await client.run(runId).keyValueStore().get();
            expect(res?.id).toEqual('run-keyValueStore');

            validateRequest({ query: {}, params: { runId } });

            const browserRes = await page.evaluate((rId) => client.run(rId).keyValueStore().get(), runId);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { runId } });
        });

        test('requestQueue().get() works', async () => {
            const runId = 'some-run-id';

            const res = await client.run(runId).requestQueue().get();
            expect(res?.id).toEqual('run-requestQueue');

            validateRequest({ query: {}, params: { runId } });

            const browserRes = await page.evaluate((rId) => client.run(rId).requestQueue().get(), runId);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { runId } });
        });

        test('log().get() works', async () => {
            const runId = 'some-run-id';

            const res = await client.run(runId).log().get();
            expect(res).toEqual('run-log');

            validateRequest({ query: {}, params: { runId } });

            const browserRes = await page.evaluate((rId) => client.run(rId).log().get(), runId);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { runId } });
        });

        test('getStreamedLog() returns undefined outside Node.js', async () => {
            const browserRes = await page.evaluate((rId) => client.run(rId).getStreamedLog(), 'redirect-run-id');
            expect(browserRes).toBeUndefined();
        });

        test.each(['dataset', 'keyValueStore', 'requestQueue', 'log'] as const)(
            '%s().get() throws on 404 status code',
            async (method) => {
                const runId = '404';

                const call = client.run(runId)[method]().get();
                await expect(call).rejects.toThrow(ApifyApiError);
                await expect(call).rejects.toMatchObject({ statusCode: 404 });

                await expect(page.evaluate((rId, m) => client.run(rId)[m]().get(), runId, method)).rejects.toThrow();
            },
        );

        test('log().get({ buffer: true }) throws on 404 status code', async () => {
            const runId = '404';

            const call = client.run(runId).log().get({ buffer: true });
            await expect(call).rejects.toThrow(ApifyApiError);
            await expect(call).rejects.toMatchObject({ statusCode: 404 });
        });

        test('dataset().delete() throws on 404 status code', async () => {
            const runId = '404';

            const call = client.run(runId).dataset().delete();
            await expect(call).rejects.toThrow(ApifyApiError);
            await expect(call).rejects.toMatchObject({ statusCode: 404 });
        });

        test('charge() works', async () => {
            const runId = 'some-run-id';

            const res = await client.run(runId).charge({ eventName: 'some-event', requestId: 'some-request-id' });
            expect(res.status).toEqual(200);
            validateRequest({ body: { eventName: 'some-event', count: 1, requestId: 'some-request-id' } });

            // Assert on the error type and the structured issue, since zod owns the wording.
            const error = await client
                .run(runId)
                .charge(undefined as any)
                .catch((err) => err);
            expect(error).toBeInstanceOf(ArgumentValidationError);
            expect(error.issues).toEqual([expect.objectContaining({ code: 'invalid_type', path: [] })]);
        });
    });
});

describe('Redirect run logs', () => {
    let baseUrl: string;

    beforeAll(async () => {
        // Ensure that the tests that use characters like á are correctly decoded in console.
        process.stdout.setDefaultEncoding('utf8');
        const server = await mockServer.start();
        baseUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
        await mockServer.close();
    });

    let client: ApifyClient;
    beforeEach(async () => {
        client = new ApifyClient({
            baseUrl,
            maxRetries: 0,
            ...DEFAULT_OPTIONS,
        });
    });
    afterEach(async () => {
        client = null as unknown as ApifyClient;
    });

    const testCases = [
        { since: undefined, expected: MOCKED_ACTOR_LOGS_PROCESSED },
        { since: new Date('2025-05-13T07:24:12.686Z'), expected: MOCKED_ACTOR_LOGS_PROCESSED.slice(1) },
    ];

    describe('run.getStreamedLog', () => {
        test.each(testCases)('getStreamedLog since:$since', async ({ since, expected }) => {
            const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
            const streamedLog = await client.run('redirect-run-id').getStreamedLog({ since });

            streamedLog?.start();
            // Wait some time to accumulate logs
            await setTimeoutNode(1000);
            await streamedLog?.stop();

            const loggerPrefix = c.cyan('redirect-actor-name runId:redirect-run-id -> ');
            expect(logSpy.mock.calls).toEqual(expected.map((item) => [loggerPrefix + item]));
            expect(streamedLog?.lastRedirectedAt).toEqual(new Date('2025-05-13T07:28:14.132Z'));
            logSpy.mockRestore();
        });

        test('getStreamedLog rejects the removed fromStart option', async () => {
            // @ts-expect-error `fromStart` was replaced by `since`.
            await expect(client.run('redirect-run-id').getStreamedLog({ fromStart: false })).rejects.toThrow(
                ArgumentValidationError,
            );
        });
    });

    describe('run.getStreamedLog missing run', () => {
        test('logs warning instead of throwing when the run log answers 404', async () => {
            const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const streamedLog = await client.run('404').getStreamedLog();
            streamedLog?.start();
            await expect(streamedLog?.stop()).resolves.not.toThrow();
            expect(
                warnSpy.mock.calls.some(
                    ([msg]) => typeof msg === 'string' && msg.includes('Log redirection stopped due to error'),
                ),
            ).toBe(true);
            warnSpy.mockRestore();
        });
    });

    describe('run.getStreamedLog quiet run', () => {
        test('stop() returns while the log stream stays open without new lines', async () => {
            const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
            const streamedLog = await client.run('quiet-run-id').getStreamedLog();
            streamedLog!.start();
            await vi.waitFor(() => expect(logSpy).toHaveBeenCalled());

            const stopped = streamedLog!.stop().then(() => 'stopped');
            const timedOut = setTimeoutNode(5000, 'timed out');
            await expect(Promise.race([stopped, timedOut])).resolves.toBe('stopped');
            expect(logSpy.mock.calls.at(-1)?.[0]).toContain('2025-05-13T07:24:13.000Z ACTOR: Unterminated last line.');
            logSpy.mockRestore();
        });
    });

    describe('run.getStreamedLog ECONNRESET', () => {
        test('reopens the log stream that broke off and redirects each line once', async () => {
            const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
            const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const streamedLog = await client.run('econnreset-run-id').getStreamedLog();
            streamedLog?.start();
            await vi.waitFor(() => expect(logSpy).toHaveBeenCalledTimes(MOCKED_ACTOR_LOGS_PROCESSED.length), {
                timeout: 10_000,
            });
            await streamedLog?.stop();

            const loggerPrefix = c.cyan('redirect-actor-name runId:econnreset-run-id -> ');
            expect(logSpy.mock.calls).toEqual(MOCKED_ACTOR_LOGS_PROCESSED.map((item) => [loggerPrefix + item]));
            expect(warnSpy).not.toHaveBeenCalled();
            logSpy.mockRestore();
            warnSpy.mockRestore();
        });
    });
});
