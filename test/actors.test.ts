import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout } from 'node:timers/promises';

import c from 'ansi-colors';
import type {
    ActorCollectionCreateOptions,
    ActorCollectionListOptions,
    ActorInput,
    ActorRunPricingInfo,
    ActorUpdateOptions,
    ActorVersionUpdateData,
    Version,
    VersionGitHubGist,
    VersionGitRepo,
    VersionSourceCode,
    VersionSourceFiles,
    VersionTarball,
} from 'apify-client';
import {
    ActorListSortBy,
    ActorSourceType,
    ApifyApiError,
    ApifyClient,
    ArgumentValidationError,
    LoggerActorRedirect,
} from 'apify-client';
import express from 'express';
import type { Page } from 'puppeteer';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, expectTypeOf, test, vi } from 'vitest';

import { META_ORIGINS, WEBHOOK_EVENT_TYPES } from '@apify/consts';
import { LEVELS, Log } from '@apify/log';

import { stringifyWebhooksToBase64 } from '../src/utils.js';
import { DEFAULT_OPTIONS, asBrowserResult, Browser, validateRequest } from './_helper.js';
import * as fixtures from './mock_server/fixtures.js';
import { createDefaultApp, mockServer } from './mock_server/server.js';
import { MOCKED_ACTOR_LOGS_PROCESSED, StatusGenerator } from './mock_server/test_utils.js';

describe('Actor methods', () => {
    let baseUrl: string;
    const browser = new Browser();

    beforeAll(async () => {
        const server = (await mockServer.start()) as Server;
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
        // purge the client instance to avoid sharing state between tests
        client = null as any;
        page.close().catch(() => {});
        // Reset the shared mock response, also when a test fails, so it does not leak into later tests.
        mockServer.setResponse(null);
    });

    describe('actors()', () => {
        test('list() works', async () => {
            const opts = {
                limit: 5,
                offset: 3,
                desc: true,
                my: true,
                sortBy: 'createdAt',
            } satisfies ActorCollectionListOptions;
            // Both spellings compile, and the enum member holds the same value.
            const withEnumMember: ActorCollectionListOptions = { ...opts, sortBy: ActorListSortBy.CREATED_AT };
            expect(withEnumMember).toEqual(opts);

            const res = await client.actors().list(opts);
            validateRequest({
                endpointId: 'list-actors',
                query: opts,
            });

            const browserRes = await page.evaluate((options) => client.actors().list(options), opts);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: opts });
        });

        test('create() works', async () => {
            const actor: ActorCollectionCreateOptions = { name: 'my-actor', isPublic: true };

            const res = await client.actors().create(actor);
            validateRequest({ query: {}, params: {}, body: actor, endpointId: 'create-actor' });
            const browserRes = await page.evaluate((opts) => client.actors().create(opts), actor);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: {}, body: actor, endpointId: 'create-actor' });
        });
    });

    describe('actor(id)', () => {
        test('update() works', async () => {
            const actorId = 'some-user/some-id';
            const newFields: ActorCollectionCreateOptions = { isPublic: true };

            const res = await client.actor(actorId).update(newFields);
            expect(res.id).toEqual('update-actor');
            validateRequest({ query: {}, params: { actorId: 'some-user~some-id' }, body: newFields });

            const browserRes = await page.evaluate((id, opts) => client.actor(id).update(opts), actorId, newFields);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { actorId: 'some-user~some-id' }, body: newFields });
        });

        test('update() sends pricingInfos and exampleRunInput', async () => {
            const actorId = 'some-id';
            const startedAt = new Date('2026-01-01T00:00:00.000Z');
            const pricingInfo = {
                pricingModel: 'PRICE_PER_DATASET_ITEM',
                unitName: 'result',
                pricePerUnitUsd: 0.001,
                apifyMarginPercentage: 0.2,
                createdAt: startedAt,
                startedAt,
            } satisfies ActorRunPricingInfo;
            const newFields: ActorUpdateOptions = {
                pricingInfos: [pricingInfo],
                exampleRunInput: { body: '{"url":"https://example.com"}', contentType: 'application/json' },
            };
            const expectedBody = {
                ...newFields,
                pricingInfos: [
                    { ...pricingInfo, createdAt: startedAt.toISOString(), startedAt: startedAt.toISOString() },
                ],
            };

            const res = await client.actor(actorId).update(newFields);
            validateRequest({ query: {}, params: { actorId }, body: expectedBody, endpointId: 'update-actor' });

            const browserRes = await page.evaluate((id, opts) => client.actor(id).update(opts), actorId, newFields);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { actorId }, body: expectedBody, endpointId: 'update-actor' });
        });

        test('get() works', async () => {
            const actorId = 'some-id';

            const res = await client.actor(actorId).get();
            expect(res?.id).toEqual('get-actor');
            validateRequest({ query: {}, params: { actorId } });

            const browserRes = await page.evaluate((id) => client.actor(id).get(), actorId);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { actorId } });
        });

        test('get() returns undefined on 404 status code (RECORD_NOT_FOUND)', async () => {
            const actorId = '404';

            const res = await client.actor(actorId).get();
            expect(res).toBeUndefined();
            validateRequest({ query: {}, params: { actorId } });

            const browserRes = await page.evaluate((id) => client.actor(id).get(), actorId);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { actorId } });
        });

        test('defaultBuild() works', async () => {
            const actorId = 'some-id';

            const defaultBuildClient = await client.actor(actorId).defaultBuild();
            const res = await defaultBuildClient.get();
            expect(res?.id).toEqual('get-build');
            validateRequest({ query: {}, params: { buildId: 'default-build-get' } });

            const browserRes = await page.evaluate(async (id) => {
                const dbc = await client.actor(id).defaultBuild();
                return dbc.get();
            }, actorId);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { buildId: 'default-build-get' } });
        });

        test('delete() works', async () => {
            const actorId = '204';
            const res = await client.actor(actorId).delete();
            expect(res).toBeUndefined();
            validateRequest({ query: {}, params: { actorId } });

            await page.evaluate((id) => client.actor(id).delete(), actorId);
            validateRequest({ query: {}, params: { actorId } });
        });

        test('start() works', async () => {
            const actorId = 'some-id';
            const input = { some: 'body' };

            // The run timeout travels to the API as `timeout`, while the client option is `runTimeoutSecs`.
            const options = { runTimeoutSecs: 120, memory: 256, build: '1.2.0' };
            const query = { timeout: 120, memory: 256, build: '1.2.0' };

            const res = await client.actor(actorId).start(input, options);
            expect(res.id).toEqual('run-actor');
            validateRequest({ query, params: { actorId }, body: input });

            const browserRes = await page.evaluate(
                (id, i, opts) => client.actor(id).start(i, opts),
                actorId,
                input,
                options,
            );
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query, params: { actorId }, body: input });
        });

        test('start() passes contentType through as the request header', async () => {
            const actorId = 'some-id';
            const contentType = 'application/json; charset=utf-8';
            const input = { some: 'body' };

            const res = await client.actor(actorId).start(input, { contentType });
            expect(res.id).toEqual('run-actor');
            validateRequest({
                params: { actorId },
                body: { some: 'body' },
                additionalHeaders: { 'content-type': contentType },
            });

            const browserRes = await page.evaluate((id, i, opts) => client.actor(id).start(i, opts), actorId, input, {
                contentType,
            });
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({
                params: { actorId },
                body: { some: 'body' },
                additionalHeaders: { 'content-type': contentType },
            });
        });

        test('start() encodes the input for a non-JSON contentType', async () => {
            const actorId = 'some-id';
            const contentType = 'application/x-www-form-urlencoded';
            const input = { some: 'body' };

            const res = await client.actor(actorId).start(input, { contentType });
            expect(res.id).toEqual('run-actor');
            // The mock server parses the form-encoded body back into an object.
            validateRequest({
                params: { actorId },
                body: { some: 'body' },
                additionalHeaders: { 'content-type': contentType },
            });

            const browserRes = await page.evaluate((id, i, opts) => client.actor(id).start(i, opts), actorId, input, {
                contentType,
            });
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({
                params: { actorId },
                body: { some: 'body' },
                additionalHeaders: { 'content-type': contentType },
            });
        });

        test('start() sends a Buffer input as its raw bytes', async () => {
            const actorId = 'some-id';
            const contentType = 'application/json';
            const input = Buffer.from(JSON.stringify({ some: 'body' }));

            const res = await client.actor(actorId).start(input, { contentType });
            expect(res.id).toEqual('run-actor');
            validateRequest({
                params: { actorId },
                body: { some: 'body' },
                additionalHeaders: { 'content-type': contentType },
            });
        });

        test('ActorInput accepts plain objects, arrays of them and raw bytes, but no other objects', () => {
            interface InterfaceInput {
                url: string;
            }
            type AliasInput = { url: string };

            expectTypeOf<{ url: string }>().toExtend<ActorInput>();
            expectTypeOf<AliasInput>().toExtend<ActorInput>();
            expectTypeOf<AliasInput[]>().toExtend<ActorInput>();
            expectTypeOf<readonly AliasInput[]>().toExtend<ActorInput>();
            expectTypeOf<Buffer>().toExtend<ActorInput>();
            expectTypeOf<Uint8Array>().toExtend<ActorInput>();
            expectTypeOf<ArrayBuffer>().toExtend<ActorInput>();

            expectTypeOf<InterfaceInput>().not.toExtend<ActorInput>();
            expectTypeOf<Date>().not.toExtend<ActorInput>();
            expectTypeOf<Map<string, unknown>>().not.toExtend<ActorInput>();
            expectTypeOf<Set<unknown>>().not.toExtend<ActorInput>();
            expectTypeOf<() => void>().not.toExtend<ActorInput>();
            expectTypeOf<string>().not.toExtend<ActorInput>();
            expectTypeOf<string[]>().not.toExtend<ActorInput>();
        });

        test('start() works with functions in input', async () => {
            const actorId = 'some-id';
            const input = {
                foo: 'bar',
                fn: async (a: number, b: number) => a + b,
            };

            const expectedRequestProps = {
                params: { actorId },
                body: { foo: 'bar', fn: input.fn.toString() },
                additionalHeaders: { 'content-type': 'application/json' },
                endpointId: 'run-actor',
            };

            const res = await client.actor(actorId).start(input);
            validateRequest(expectedRequestProps);

            const browserRes = await page.evaluate((id) => {
                return client.actor(id).start({
                    foo: 'bar',
                    fn: async (a: number, b: number) => a + b,
                });
            }, actorId);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest(expectedRequestProps);
        });

        test('start() with webhook works', async () => {
            const actorId = 'some-id';
            const webhooks = [
                {
                    eventTypes: [WEBHOOK_EVENT_TYPES.ACTOR_RUN_CREATED],
                    requestUrl: 'https://example.com/run-created',
                },
                {
                    eventTypes: [WEBHOOK_EVENT_TYPES.ACTOR_RUN_SUCCEEDED],
                    requestUrl: 'https://example.com/run-succeeded',
                },
            ];

            const res = await client.actor(actorId).start(undefined, { webhooks });
            expect(res.id).toEqual('run-actor');
            validateRequest({ query: { webhooks: stringifyWebhooksToBase64(webhooks) }, params: { actorId } });

            const browserRes = await page.evaluate((id, opts) => client.actor(id).start(undefined, opts), actorId, {
                webhooks,
            });
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: { webhooks: stringifyWebhooksToBase64(webhooks) }, params: { actorId } });
        });

        test('start() with max items works', async () => {
            const actorId = 'some-id';

            const res = await client.actor(actorId).start(undefined, { maxItems: 100 });
            expect(res.id).toEqual('run-actor');
            validateRequest({ query: { maxItems: 100 }, params: { actorId } });

            const browserRes = await page.evaluate((id, opts) => client.actor(id).start(undefined, opts), actorId, {
                maxItems: 100,
            });
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: { maxItems: 100 }, params: { actorId } });
        });

        test('call() works', async () => {
            const actorId = 'some-id';
            const input = { some: 'body' };
            const runTimeoutSecs = 120;
            const memory = 256;
            const build = '1.2.0';
            const runId = 'started-run-id';
            const data = { ...fixtures.run, id: runId, actId: actorId, status: 'SUCCEEDED' };
            const body = { data };
            const waitSecs = 1;

            mockServer.setResponse({ body });
            const res = await client.actor(actorId).call(input, {
                memory,
                runTimeoutSecs,
                build,
                waitSecs,
                log: null,
            });

            expect(res).toMatchObject({ id: runId, actId: actorId, status: 'SUCCEEDED' });
            validateRequest({ query: { waitForFinish: waitSecs }, params: { runId } });
            validateRequest({
                query: {
                    timeout: runTimeoutSecs,
                    memory,
                    build,
                },
                params: { actorId },
                body: input,
            });

            const callBrowserRes = await page.evaluate(
                (id, i, opts) => client.actor(id).call(i, opts),
                actorId,
                input,
                {
                    memory,
                    runTimeoutSecs,
                    build,
                    waitSecs,
                },
            );
            expect(callBrowserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: { waitForFinish: waitSecs }, params: { runId } });
            validateRequest({
                query: {
                    timeout: runTimeoutSecs,
                    memory,
                    build,
                },
                params: { actorId },
                body: input,
            });
        });

        test('call() works with maxItems', async () => {
            const actorId = 'some-id';
            const runId = 'started-run-id';
            const data = { ...fixtures.run, id: runId, actId: actorId, status: 'SUCCEEDED' };
            const body = { data };
            const waitSecs = 1;
            const maxItems = 100;

            mockServer.setResponse({ body });
            const res = await client.actor(actorId).call(undefined, { waitSecs, maxItems, log: null });

            expect(res).toMatchObject({ id: runId, actId: actorId, status: 'SUCCEEDED' });
            validateRequest({ query: { waitForFinish: waitSecs }, params: { runId } });
            validateRequest({ query: { maxItems }, params: { actorId } });

            const callBrowserRes = await page.evaluate(
                (id, i, opts) => client.actor(id).call(i, opts),
                actorId,
                undefined,
                {
                    waitSecs,
                    maxItems,
                },
            );
            expect(callBrowserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: { waitForFinish: waitSecs }, params: { runId } });
            validateRequest({ query: { maxItems }, params: { actorId } });
        });

        test('validateInput() works', async () => {
            const actorId = 'some-id';
            const input = { some: 'body' };

            mockServer.setResponse({ body: { valid: true } });
            const res = await client.actor(actorId).validateInput(input);
            expect(res).toBe(true);
            validateRequest({ params: { actorId }, body: input, endpointId: 'validate-input' });

            const browserRes = await page.evaluate((id, i) => client.actor(id).validateInput(i), actorId, input);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ params: { actorId }, body: input, endpointId: 'validate-input' });
        });

        test('validateInput() works with build option', async () => {
            const actorId = 'some-id';
            const input = { some: 'body' };
            const build = 'beta';

            mockServer.setResponse({ body: { valid: true } });
            const res = await client.actor(actorId).validateInput(input, { build });
            expect(res).toBe(true);
            validateRequest({ query: { build }, params: { actorId }, body: input, endpointId: 'validate-input' });

            const browserRes = await page.evaluate(
                (id, i, opts) => client.actor(id).validateInput(i, opts),
                actorId,
                input,
                { build },
            );
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: { build }, params: { actorId }, body: input, endpointId: 'validate-input' });
        });

        test('validateInput() works with functions in input', async () => {
            const actorId = 'some-id';
            const input = {
                foo: 'bar',
                fn: async (a: number, b: number) => a + b,
            };

            const expectedRequestProps = {
                params: { actorId },
                body: { foo: 'bar', fn: input.fn.toString() },
                additionalHeaders: { 'content-type': 'application/json' },
                endpointId: 'validate-input',
            };

            mockServer.setResponse({ body: { valid: true } });
            const res = await client.actor(actorId).validateInput(input);
            expect(res).toBe(true);
            validateRequest(expectedRequestProps);

            const browserRes = await page.evaluate((id) => {
                return client.actor(id).validateInput({
                    foo: 'bar',
                    fn: async (a: number, b: number) => a + b,
                });
            }, actorId);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest(expectedRequestProps);
        });

        test('validateInput() throws when the API responds with an error', async () => {
            const actorId = 'some-id';
            const input = { some: 'body' };

            mockServer.setResponse({ statusCode: 404 });
            await expect(client.actor(actorId).validateInput(input)).rejects.toThrow();
            validateRequest({ params: { actorId }, body: input, endpointId: 'validate-input' });

            await expect(page.evaluate((id, i) => client.actor(id).validateInput(i), actorId, input)).rejects.toThrow();
            validateRequest({ params: { actorId }, body: input, endpointId: 'validate-input' });
        });

        test('build() works', async () => {
            const actorId = 'some-id';

            const version = '0.0';
            const options = {
                betaPackages: true,
                waitForFinish: 120,
                tag: 'latest',
                useCache: true,
            };

            const res = await client.actor(actorId).build(version, options);
            expect(res.id).toEqual('build-actor');
            validateRequest({ query: { version, ...options }, params: { actorId } });

            const browserRes = await page.evaluate(
                (aId, v, opts) => client.actor(aId).build(v, opts),
                actorId,
                version,
                options,
            );
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: { version, ...options }, params: { actorId } });
        });

        describe('lastRun()', () => {
            test('get() returns undefined on 404 status code (RECORD_NOT_FOUND)', async () => {
                const actorId = '404';

                const res = await client.actor(actorId).lastRun().get();
                expect(res).toBeUndefined();
                validateRequest({ query: {}, params: { actorId } });

                const browserRes = await page.evaluate((aId) => client.actor(aId).lastRun().get(), actorId);
                expect(browserRes).toBeUndefined();
            });

            test('dataset().get() throws on 404 status code', async () => {
                const actorId = '404';

                const call = client.actor(actorId).lastRun().dataset().get();
                await expect(call).rejects.toThrow(ApifyApiError);
                await expect(call).rejects.toMatchObject({ statusCode: 404 });

                await expect(
                    page.evaluate((aId) => client.actor(aId).lastRun().dataset().get(), actorId),
                ).rejects.toThrow();
            });

            test.each(['get', 'dataset', 'keyValueStore', 'requestQueue', 'log'] as const)(
                '%s() works',
                async (method) => {
                    const actorId = 'some-actor-id';
                    const requestedStatus = 'TIMING-OUT';

                    const lastRunClient = client
                        .actor(actorId)
                        .lastRun({ status: requestedStatus, origin: META_ORIGINS.API });
                    const res = method === 'get' ? await lastRunClient.get() : await lastRunClient[method]().get();

                    const endpointIdMap = {
                        get: 'last-run-get',
                        dataset: 'last-run-dataset',
                        keyValueStore: 'last-run-keyValueStore',
                        requestQueue: 'last-run-requestQueue',
                        log: 'last-run-log',
                    } as const;
                    validateRequest({
                        query: { status: requestedStatus, origin: META_ORIGINS.API },
                        params: { actorId },
                        endpointId: endpointIdMap[method],
                    });

                    const browserRes = await page.evaluate(
                        (aId, mthd) => {
                            const lrc = client.actor(aId).lastRun();
                            if (mthd === 'get') return lrc.get();
                            return lrc[mthd]().get();
                        },
                        actorId,
                        method,
                    );
                    expect(browserRes).toEqual(asBrowserResult(res));
                    validateRequest({ query: {}, params: { actorId } });
                },
            );
        });

        test('builds().list() works', async () => {
            const actorId = 'some-id';

            const query = {
                limit: 5,
                offset: 3,
                desc: true,
            };

            const res = await client.actor(actorId).builds().list(query);
            validateRequest({
                query,
                params: { actorId },
                endpointId: 'list-builds',
            });

            const browserRes = await page.evaluate(
                (aId, opts) => client.actor(aId).builds().list(opts),
                actorId,
                query,
            );
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query, params: { actorId } });
        });

        test('runs().list() works', async () => {
            const actorId = 'some-id';

            const query = {
                limit: 5,
                offset: 3,
                desc: true,
            };

            const res = await client.actor(actorId).runs().list(query);
            validateRequest({
                query,
                params: { actorId },
                endpointId: 'list-runs',
            });

            const browserRes = await page.evaluate((aId, opts) => client.actor(aId).runs().list(opts), actorId, query);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query, params: { actorId } });
        });

        describe('versions()', () => {
            test('list() works', async () => {
                const actorId = 'some-id';

                const res = await client.actor(actorId).versions().list();
                validateRequest({
                    query: {},
                    params: { actorId },
                    endpointId: 'list-actor-versions',
                });

                const browserRes = await page.evaluate((id) => client.actor(id).versions().list(), actorId);
                expect(browserRes).toEqual(asBrowserResult(res));
                validateRequest({
                    query: {},
                    params: { actorId },
                    endpointId: 'list-actor-versions',
                });
            });

            test('create() works with a source type given as a plain string or an enum member', async () => {
                const actorId = 'some-id';
                const actorVersion = {
                    versionNumber: '0.0',
                    gitRepoUrl: 'https://github.com/user/repo.git',
                    sourceType: 'GIT_REPO',
                } as const;
                // Both spellings compile, and the enum member holds the same value, so one round-trip
                // covers them both.
                const withEnumMember: Version = { ...actorVersion, sourceType: ActorSourceType.GitRepo };
                expect(withEnumMember).toEqual(actorVersion);

                const res = await client.actor(actorId).versions().create(actorVersion);
                validateRequest({
                    query: {},
                    params: { actorId },
                    body: actorVersion,
                    endpointId: 'create-actor-version',
                });

                const browserRes = await page.evaluate(
                    (id, opts) => client.actor(id).versions().create(opts),
                    actorId,
                    actorVersion,
                );
                expect(browserRes).toEqual(asBrowserResult(res));
                validateRequest({ query: {}, params: { actorId }, body: actorVersion });
            });

            test('create() sends `actorPath` on a multi-file version and reads it back', async () => {
                const actorId = 'some-id';
                const actorVersion = {
                    versionNumber: '0.0',
                    sourceType: ActorSourceType.SourceFiles,
                    sourceFiles: [{ name: 'actors/x/src/main.js', format: 'TEXT', content: '' }],
                    actorPath: 'actors/x',
                } satisfies Version;
                mockServer.setResponse({ body: { data: { ...fixtures.version, actorPath: 'actors/x' } } });

                const res = await client.actor(actorId).versions().create(actorVersion);
                validateRequest({
                    query: {},
                    params: { actorId },
                    body: actorVersion,
                    endpointId: 'create-actor-version',
                });
                expect(res).toMatchObject({ sourceType: 'SOURCE_FILES', actorPath: 'actors/x' });
            });

            test('`actorPath` is typed on the multi-file and tarball variants only', () => {
                expectTypeOf<VersionSourceFiles['actorPath']>().toEqualTypeOf<string | null | undefined>();
                expectTypeOf<VersionTarball['actorPath']>().toEqualTypeOf<string | null | undefined>();
                expectTypeOf<VersionGitRepo>().not.toHaveProperty('actorPath');
                expectTypeOf<VersionGitHubGist>().not.toHaveProperty('actorPath');
                expectTypeOf<VersionSourceCode>().not.toHaveProperty('actorPath');
            });
        });

        describe('version()', () => {
            test('get() works', async () => {
                const actorId = 'some-id';
                const versionNumber = '0.0';

                const res = await client.actor(actorId).version(versionNumber).get();
                validateRequest({
                    query: {},
                    params: { actorId, versionNumber },
                    endpointId: 'get-actor-version',
                });

                const browserRes = await page.evaluate(
                    (id, vn) => client.actor(id).version(vn).get(),
                    actorId,
                    versionNumber,
                );
                expect(browserRes).toEqual(asBrowserResult(res));
                validateRequest({ query: {}, params: { actorId, versionNumber } });
            });

            test('get() works if version did not exist', async () => {
                const actorId = '404';
                const versionNumber = '0.0';

                const res = await client.actor(actorId).version(versionNumber).get();
                expect(res).toBeUndefined();
                validateRequest({ query: {}, params: { actorId, versionNumber } });

                const browserRes = await page.evaluate(
                    (id, vn) => client.actor(id).version(vn).get(),
                    actorId,
                    versionNumber,
                );
                expect(browserRes).toEqual(asBrowserResult(res));
                validateRequest({ query: {}, params: { actorId, versionNumber } });
            });

            test('rejects an empty version number', async () => {
                // An empty ID makes `ApiClient` build the collection URL, so the client would address
                // every version instead of one, and a 404 could not be read as a missing version.
                const call = () => client.actor('some-id').version('');
                expect(call).toThrow(ArgumentValidationError);
                expect(call).toThrow('Too small');
            });

            test('update() works', async () => {
                const actorId = 'some-user/some-id';
                const versionNumber = '0.0';
                const newFields = {
                    versionNumber: '0.0',
                    gitRepoUrl: 'https://github.com/user/repo.git',
                    sourceType: ActorSourceType.GitRepo,
                } as const;

                const res = await client.actor(actorId).version(versionNumber).update(newFields);
                validateRequest({
                    query: {},
                    params: { actorId: 'some-user~some-id', versionNumber },
                    body: newFields,
                    endpointId: 'update-actor-version',
                });

                const browserRes = await page.evaluate(
                    (id, vn, nf) => client.actor(id).version(vn).update(nf),
                    actorId,
                    versionNumber,
                    newFields,
                );
                expect(browserRes).toEqual(asBrowserResult(res));
                validateRequest({
                    query: {},
                    params: { actorId: 'some-user~some-id', versionNumber },
                    body: newFields,
                });
            });

            test('update() works with a subset of the version fields', async () => {
                const actorId = 'some-id';
                const versionNumber = '0.0';
                const newFields = { buildTag: 'latest' };

                const res = await client.actor(actorId).version(versionNumber).update(newFields);
                validateRequest({
                    query: {},
                    params: { actorId, versionNumber },
                    body: newFields,
                    endpointId: 'update-actor-version',
                });

                const browserRes = await page.evaluate(
                    (id, vn, nf) => client.actor(id).version(vn).update(nf),
                    actorId,
                    versionNumber,
                    newFields,
                );
                expect(browserRes).toEqual(asBrowserResult(res));
                validateRequest({ query: {}, params: { actorId, versionNumber }, body: newFields });
            });

            test('get() passes `actorPath` through', async () => {
                const actorId = 'some-id';
                const versionNumber = '0.0';
                mockServer.setResponse({ body: { data: { ...fixtures.version, actorPath: 'actors/x' } } });

                const res = await client.actor(actorId).version(versionNumber).get();
                validateRequest({ query: {}, params: { actorId, versionNumber }, endpointId: 'get-actor-version' });
                expect(res).toMatchObject({ sourceType: 'SOURCE_FILES', actorPath: 'actors/x' });
            });

            test('update() sends `actorPath` on a tarball version', async () => {
                const actorId = 'some-id';
                const versionNumber = '0.0';
                const newFields = {
                    sourceType: ActorSourceType.Tarball,
                    tarballUrl: 'https://example.com/source.zip',
                    actorPath: 'actors/x',
                } satisfies ActorVersionUpdateData;
                mockServer.setResponse({
                    body: { data: { ...fixtures.version, sourceType: 'TARBALL', actorPath: 'actors/x' } },
                });

                const res = await client.actor(actorId).version(versionNumber).update(newFields);
                validateRequest({
                    query: {},
                    params: { actorId, versionNumber },
                    body: newFields,
                    endpointId: 'update-actor-version',
                });
                expect(res).toMatchObject({ sourceType: 'TARBALL', actorPath: 'actors/x' });
            });

            test('update() sends `actorPath: null` to remove the path', async () => {
                const actorId = 'some-id';
                const versionNumber = '0.0';
                const newFields = { actorPath: null } satisfies ActorVersionUpdateData;

                await client.actor(actorId).version(versionNumber).update(newFields);
                validateRequest({
                    query: {},
                    params: { actorId, versionNumber },
                    body: newFields,
                    endpointId: 'update-actor-version',
                });
            });

            test('`actorPath: null` is accepted by an update of a multi-file or tarball version only', () => {
                type UpdateFor<SourceType> = Extract<ActorVersionUpdateData, { sourceType?: SourceType }>;
                expectTypeOf<UpdateFor<'SOURCE_FILES'>['actorPath']>().toEqualTypeOf<string | null | undefined>();
                expectTypeOf<UpdateFor<'TARBALL'>['actorPath']>().toEqualTypeOf<string | null | undefined>();
                expectTypeOf<UpdateFor<'GIT_REPO'>>().not.toHaveProperty('actorPath');
                expectTypeOf<UpdateFor<'GITHUB_GIST'>>().not.toHaveProperty('actorPath');
                expectTypeOf<UpdateFor<'SOURCE_CODE'>>().not.toHaveProperty('actorPath');
            });

            test('delete() works', async () => {
                const actorId = '204';
                const versionNumber = '0.0';

                const res = await client.actor(actorId).version(versionNumber).delete();
                expect(res).toBeUndefined();
                validateRequest({ query: {}, params: { actorId, versionNumber } });

                const browserRes = await page.evaluate(
                    (id, vn) => client.actor(id).version(vn).delete(),
                    actorId,
                    versionNumber,
                );
                expect(browserRes).toEqual(asBrowserResult(res));
                validateRequest({ query: {}, params: { actorId, versionNumber } });
            });
        });

        describe('envVars()', () => {
            test('list() works', async () => {
                const actorId = 'some-id';
                const versionNumber = '0.1';

                const res = await client.actor(actorId).version(versionNumber).envVars().list();
                validateRequest({
                    query: {},
                    params: { actorId, versionNumber },
                    endpointId: 'list-actor-env-vars',
                });

                const browserRes = await page.evaluate(
                    (aId, vn) => client.actor(aId).version(vn).envVars().list(),
                    actorId,
                    versionNumber,
                );
                expect(browserRes).toEqual(asBrowserResult(res));
                validateRequest({ query: {}, params: { actorId, versionNumber } });
            });

            test('create() works', async () => {
                const actorId = 'some-id';
                const versionNumber = '0.1';
                const actorEnvVar = {
                    name: 'TEST_ENV_VAR',
                    value: '123',
                } as const;

                const res = await client.actor(actorId).version(versionNumber).envVars().create(actorEnvVar);
                validateRequest({
                    query: {},
                    params: { actorId, versionNumber },
                    body: actorEnvVar,
                    endpointId: 'create-actor-env-var',
                });

                const browserRes = await page.evaluate(
                    (aId, vn, ev) => client.actor(aId).version(vn).envVars().create(ev),
                    actorId,
                    versionNumber,
                    actorEnvVar,
                );
                expect(browserRes).toEqual(asBrowserResult(res));
                validateRequest({ query: {}, params: { actorId, versionNumber }, body: actorEnvVar });
            });
        });

        describe('envVar()', () => {
            test('get() works', async () => {
                const actorId = 'some-id';
                const versionNumber = '0.0';
                const envVarName = 'TEST_ENV_VAR';

                const res = await client.actor(actorId).version(versionNumber).envVar(envVarName).get();
                validateRequest({
                    query: {},
                    params: { actorId, versionNumber, envVarName },
                    endpointId: 'get-actor-env-var',
                });

                const browserRes = await page.evaluate(
                    (aId, vn, evn) => client.actor(aId).version(vn).envVar(evn).get(),
                    actorId,
                    versionNumber,
                    envVarName,
                );
                expect(browserRes).toEqual(asBrowserResult(res));
                validateRequest({ query: {}, params: { actorId, versionNumber, envVarName } });
            });

            test('get() works if envVar did not exist', async () => {
                const actorId = '404'; // this will make the mock API return 404. Must be the first param.
                const versionNumber = '0.0';
                const envVarName = 'TEST_ENV_VAR';

                const res = await client.actor(actorId).version(versionNumber).envVar(envVarName).get();
                expect(res).toBeUndefined();
                validateRequest({ query: {}, params: { actorId, versionNumber, envVarName } });

                const browserRes = await page.evaluate(
                    (aId, vn, evn) => client.actor(aId).version(vn).envVar(evn).get(),
                    actorId,
                    versionNumber,
                    envVarName,
                );
                expect(browserRes).toEqual(asBrowserResult(res));
                validateRequest({ query: {}, params: { actorId, versionNumber, envVarName } });
            });

            test('rejects an empty environment variable name', async () => {
                const call = () => client.actor('some-id').version('0.0').envVar('');
                expect(call).toThrow(ArgumentValidationError);
                expect(call).toThrow('Too small');
            });

            test('update() works', async () => {
                const actorId = 'some-user/some-id';
                const versionNumber = '0.0';
                const envVarName = 'TEST_UPDATE_ENV_VAR';
                const envVar = {
                    name: 'TEST_UPDATE_ENV_VAR',
                    value: '123',
                };

                const res = await client.actor(actorId).version(versionNumber).envVar(envVarName).update(envVar);
                validateRequest({
                    query: {},
                    params: { actorId: 'some-user~some-id', versionNumber, envVarName },
                    body: envVar,
                    endpointId: 'update-actor-env-var',
                });

                const browserRes = await page.evaluate(
                    (id, vn, evn, uev) => client.actor(id).version(vn).envVar(evn).update(uev),
                    actorId,
                    versionNumber,
                    envVarName,
                    envVar,
                );
                expect(browserRes).toEqual(asBrowserResult(res));
                validateRequest({
                    query: {},
                    params: { actorId: 'some-user~some-id', versionNumber, envVarName },
                    body: envVar,
                });
            });

            test('delete() works', async () => {
                const actorId = '204';
                const versionNumber = '0.0';
                const envVarName = 'TEST_ENV_VAR_TO_DELETE';

                const res = await client.actor(actorId).version(versionNumber).envVar(envVarName).delete();
                expect(res).toBeUndefined();
                validateRequest({ query: {}, params: { actorId, versionNumber, envVarName } });

                const browserRes = await page.evaluate(
                    (id, vn, evn) => client.actor(id).version(vn).envVar(evn).delete(),
                    actorId,
                    versionNumber,
                    envVarName,
                );
                expect(browserRes).toEqual(asBrowserResult(res));
                validateRequest({ query: {}, params: { actorId, versionNumber, envVarName } });
            });
        });

        test('webhooks().list() works', async () => {
            const actorId = 'some-act-id';
            const query = {
                limit: 5,
                offset: 3,
                desc: true,
            };

            const res = await client.actor(actorId).webhooks().list(query);
            validateRequest({
                query,
                params: { actorId },
                endpointId: 'list-webhooks',
            });

            const browserRes = await page.evaluate(
                (id, opts) => client.actor(id).webhooks().list(opts),
                actorId,
                query,
            );
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query, params: { actorId } });
        });
    });
});

describe('Run actor with redirected logs', () => {
    let baseUrl: string;
    let client: ApifyClient;
    const statusGenerator = new StatusGenerator();
    // Streamed log requests left to answer with an empty body, the way the API answers before a run has logged anything.
    let emptyLogStreams = 0;
    // Reads of the Actor left to reject, which is what makes setting the log redirection up fail.
    let rejectedActorReads = 0;
    // Reads of the Actor left to break off, with no response at all.
    let brokenActorReads = 0;

    beforeAll(async () => {
        // Use custom router for the tests
        const router = express.Router();
        router.get('/actor-runs/redirect-run-id/log', (req, res, next) => {
            if (req.query.stream && emptyLogStreams > 0) {
                emptyLogStreams -= 1;
                res.end();
                return;
            }
            next();
        });
        router.get('/actors/redirect-actor-id', (req, res, next) => {
            if (brokenActorReads > 0) {
                brokenActorReads -= 1;
                req.socket.destroy();
                return;
            }
            if (rejectedActorReads > 0) {
                rejectedActorReads -= 1;
                res.status(403).json({
                    error: { type: 'insufficient-permissions', message: 'Insufficient permissions.' },
                });
                return;
            }
            next();
        });
        // Set up a status generator to simulate run status changes. It will be reset for each test.
        router.get('/actor-runs/redirect-run-id', async (_, res) => {
            // Delay the response to give the actor time to run and produce expected logs
            await setTimeout(10);

            const [status, statusMessage] = statusGenerator.next().value;
            res.json({
                data: { ...fixtures.run, id: 'redirect-run-id', actId: 'redirect-actor-id', status, statusMessage },
            });
        });
        const app = createDefaultApp(router);
        const server = await mockServer.start(undefined, app);
        baseUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
        await mockServer.close();
    });

    beforeEach(async () => {
        client = new ApifyClient({
            baseUrl,
            maxRetries: 0,
            ...DEFAULT_OPTIONS,
        });
    });
    afterEach(async () => {
        // Reset the generator to so that the next test starts fresh
        statusGenerator.reset();
        emptyLogStreams = 0;
        rejectedActorReads = 0;
        brokenActorReads = 0;
        client = null as unknown as ApifyClient;
    });

    const testCases = [
        { expectedPrefix: c.cyan('redirect-actor-name runId:redirect-run-id -> '), logOptions: {} },
        { expectedPrefix: c.cyan('redirect-actor-name runId:redirect-run-id -> '), logOptions: { log: 'default' } },
        {
            expectedPrefix: c.cyan('custom prefix...'),
            logOptions: {
                log: new Log({ level: LEVELS.DEBUG, prefix: 'custom prefix...', logger: new LoggerActorRedirect() }),
            },
        },
    ] as const;

    describe('actor.call - redirected logs', () => {
        test.each(testCases)('logOptions:$logOptions', async ({ expectedPrefix, logOptions }) => {
            const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

            await client.actor('redirect-actor-id').call(undefined, logOptions);

            expect(logSpy.mock.calls).toEqual(MOCKED_ACTOR_LOGS_PROCESSED.map((item) => [expectedPrefix + item]));
            logSpy.mockRestore();
        });

        test('logOptions:{ "log": null }', async () => {
            const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

            await client.actor('redirect-actor-id').call(undefined, { log: null });

            expect(logSpy.mock.calls).toEqual([]);
            logSpy.mockRestore();
        });

        test('redirects the whole log when every log stream is empty until the run finishes', async () => {
            const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
            emptyLogStreams = Infinity;

            await client.actor('redirect-actor-id').call(undefined, { log: 'default' });

            const prefix = c.cyan('redirect-actor-name runId:redirect-run-id -> ');
            expect(logSpy.mock.calls).toEqual(MOCKED_ACTOR_LOGS_PROCESSED.map((item) => [prefix + item]));
            logSpy.mockRestore();
        });
    });

    describe('task.call - redirected logs', () => {
        test.each(testCases)('logOptions:$logOptions', async ({ expectedPrefix, logOptions }) => {
            const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

            await client.task('redirect-task-id').call(undefined, logOptions);

            expect(logSpy.mock.calls).toEqual(MOCKED_ACTOR_LOGS_PROCESSED.map((item) => [expectedPrefix + item]));
            logSpy.mockRestore();
        });

        test('logOptions:{ "log": null }', async () => {
            const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

            await client.task('redirect-task-id').call(undefined, { log: null });

            expect(logSpy.mock.calls).toEqual([]);
            logSpy.mockRestore();
        });
    });

    describe('call - log redirection that cannot be set up', () => {
        test.each([
            { name: 'actor.call', call: async () => client.actor('redirect-actor-id').call() },
            { name: 'task.call', call: async () => client.task('redirect-task-id').call() },
        ])('$name waits for the run without redirecting its log', async ({ call }) => {
            const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
            const warningSpy = vi.spyOn(client.httpClient.logger, 'warning').mockImplementation(() => {});
            rejectedActorReads = 1;

            const run = await call();

            expect(run).toMatchObject({ id: 'redirect-run-id', status: 'SUCCEEDED' });
            expect(logSpy).not.toHaveBeenCalled();
            expect(warningSpy).toHaveBeenCalledExactlyOnceWith(
                'Waiting for run redirect-run-id without log redirection, which could not be set up: Insufficient permissions.',
            );
            logSpy.mockRestore();
            warningSpy.mockRestore();
        });

        test('the warning names the cause of a network failure', async () => {
            const warningSpy = vi.spyOn(client.httpClient.logger, 'warning').mockImplementation(() => {});
            brokenActorReads = 1;

            const run = await client.task('redirect-task-id').call();

            expect(run).toMatchObject({ id: 'redirect-run-id', status: 'SUCCEEDED' });
            expect(warningSpy).toHaveBeenCalledExactlyOnceWith(
                expect.stringMatching(/^Waiting for run redirect-run-id without log redirection, .+: \S/),
            );
            warningSpy.mockRestore();
        });
    });

    describe('run.getStreamedLog - empty log stream', () => {
        test('reopens the log stream when the first one is empty', async () => {
            const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
            emptyLogStreams = 1;

            const streamedLog = await client.run('redirect-run-id').getStreamedLog();
            streamedLog?.start();
            // Only the reopened stream can deliver the log before stop() reads the rest with a plain request.
            await vi.waitFor(() => expect(logSpy).toHaveBeenCalledTimes(MOCKED_ACTOR_LOGS_PROCESSED.length), {
                timeout: 10_000,
            });
            await streamedLog?.stop();

            const prefix = c.cyan('redirect-actor-name runId:redirect-run-id -> ');
            expect(logSpy.mock.calls).toEqual(MOCKED_ACTOR_LOGS_PROCESSED.map((item) => [prefix + item]));
            logSpy.mockRestore();
        });
    });
});
