import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';

import { ApifyClient, ArgumentValidationError } from 'apify-client';
import type { Page } from 'puppeteer';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, test, vi } from 'vitest';

import { STORAGE_OWNERSHIP_FILTER } from '@apify/consts';

import { DEFAULT_OPTIONS, asBrowserResult, Browser, validateRequest } from './_helper.js';
import { mockServer } from './mock_server/server.js';

describe('Key-Value Store methods', () => {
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
        // Navigate to localhost address to ensure secure context e.g. for Web Crypto API
        page = await browser.getInjectedPage(baseUrl, DEFAULT_OPTIONS, baseUrl);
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

    describe('keyValueStores()', () => {
        test('list() works', async () => {
            const opts = {
                limit: 5,
                offset: 3,
                desc: true,
                unnamed: true,
                ownership: STORAGE_OWNERSHIP_FILTER.OWNED_BY_ME,
            };

            const res = await client.keyValueStores().list(opts);
            validateRequest({ query: opts, endpointId: 'list-stores' });

            const browserRes = await page.evaluate((options) => client.keyValueStores().list(options), opts);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: opts, endpointId: 'list-stores' });
        });

        test('getOrCreate() works without name', async () => {
            const res = await client.keyValueStores().getOrCreate();
            expect(res.id).toEqual('get-or-create-store');
            validateRequest({});

            const browserRes = await page.evaluate((n) => client.keyValueStores().getOrCreate(n), undefined);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({});
        });

        test('getOrCreate() works with name', async () => {
            const name = 'some-id-2';

            const res = await client.keyValueStores().getOrCreate(name);
            expect(res.id).toEqual('get-or-create-store');
            validateRequest({ query: { name } });

            const browserRes = await page.evaluate((n) => client.keyValueStores().getOrCreate(n), name);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: { name } });
        });
    });

    describe('keyValueStore(id)', () => {
        test('get() works', async () => {
            const storeId = 'some-id';

            const res = await client.keyValueStore(storeId).get();
            expect(res?.id).toEqual('get-store');
            validateRequest({ query: {}, params: { storeId } });

            const browserRes = await page.evaluate((id) => client.keyValueStore(id).get(), storeId);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { storeId } });
        });

        test('get() returns undefined on 404 status code (RECORD_NOT_FOUND)', async () => {
            const storeId = '404';

            const res = await client.keyValueStore(storeId).get();
            expect(res).toBeUndefined();
            validateRequest({ query: {}, params: { storeId } });

            const browserRes = await page.evaluate((id) => client.keyValueStore(id).get(), storeId);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { storeId } });
        });

        test('delete() works', async () => {
            const storeId = '204';
            const res = await client.keyValueStore(storeId).delete();
            expect(res).toBeUndefined();
            validateRequest({ query: {}, params: { storeId } });

            const browserRes = await page.evaluate((id) => client.keyValueStore(id).delete(), storeId);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { storeId } });
        });

        test('update() works', async () => {
            const storeId = 'some-id';
            const store = { name: 'my-name' };

            const res = await client.keyValueStore(storeId).update(store);
            expect(res.id).toEqual('update-store');
            validateRequest({ query: {}, params: { storeId }, body: store });

            const browserRes = await page.evaluate((id, opts) => client.keyValueStore(id).update(opts), storeId, store);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { storeId }, body: store });
        });

        test('listKeys() works', async () => {
            const storeId = 'some-id';

            const query = {
                limit: 10,
                exclusiveStartKey: 'fromKey',
                collection: 'my-collection',
                prefix: 'my-prefix',
            };

            const res = await client.keyValueStore(storeId).listKeys(query);
            validateRequest({ query, params: { storeId }, endpointId: 'list-keys' });

            const browserRes = await page.evaluate(
                (id, opts) => client.keyValueStore(id).listKeys(opts),
                storeId,
                query,
            );
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query, params: { storeId } });
        });

        test('listKeys() passes signature', async () => {
            const storeId = 'some-id';

            const query = {
                limit: 10,
                exclusiveStartKey: 'fromKey',
                collection: 'my-collection',
                prefix: 'my-prefix',
                signature: 'some-signature',
            };

            await client.keyValueStore(storeId).listKeys(query);
            validateRequest({ query, params: { storeId } });

            await page.evaluate((id, opts) => client.keyValueStore(id).listKeys(opts), storeId, query);
            validateRequest({ query, params: { storeId } });
        });

        test('recordExists() works', async () => {
            const key = 'some-key';
            const storeId = 'some-id';

            const expectedBody = null;
            const expectedContentType = 'application/json; charset=utf-8';
            const expectedHeaders = {
                'content-type': expectedContentType,
            };

            mockServer.setResponse({ headers: expectedHeaders, body: expectedBody, status: 200 });

            const res = await client.keyValueStore(storeId).recordExists(key);
            const expectedResult = true;

            expect(res).toEqual(expectedResult);
            validateRequest({ query: {}, params: { storeId, key } });

            const browserRes = await page.evaluate((id, k) => client.keyValueStore(id).recordExists(k), storeId, key);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { storeId, key } });
        });

        test('recordExists() works with a missing record', async () => {
            const key = 'missing-key';
            const storeId = 'some-id';

            const expectedBody = null;
            const expectedContentType = 'application/json; charset=utf-8';
            const expectedHeaders = {
                'content-type': expectedContentType,
            };

            mockServer.setResponse({ headers: expectedHeaders, body: expectedBody, statusCode: 404 });

            const res = await client.keyValueStore(storeId).recordExists(key);
            const expectedResult = false;

            expect(res).toEqual(expectedResult);
            validateRequest({ query: {}, params: { storeId, key } });

            const browserRes = await page.evaluate((id, k) => client.keyValueStore(id).recordExists(k), storeId, key);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: {}, params: { storeId, key } });
        });

        test('getRecord() works', async () => {
            const key = 'some-key';
            const storeId = 'some-id';

            const expectedBody = 'hello-world';
            const expectedContentType = 'text/plain; charset=utf-8';
            const expectedHeaders = {
                'content-type': expectedContentType,
            };

            mockServer.setResponse({ headers: expectedHeaders, body: expectedBody });

            const res = await client.keyValueStore(storeId).getRecord(key);
            const expectedResult = {
                key,
                value: expectedBody,
                contentType: expectedContentType,
            };
            expect(res).toEqual(expectedResult);
            validateRequest({ query: { attachment: 'true' }, params: { storeId, key } });

            const browserRes = await page.evaluate((id, k) => client.keyValueStore(id).getRecord(k), storeId, key);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: { attachment: 'true' }, params: { storeId, key } });
        });

        test('getRecord() rejects the removed disableRedirect option', async () => {
            const call = async () =>
                client.keyValueStore('some-id').getRecord('some-key', { disableRedirect: true } as any);

            await expect(call()).rejects.toThrow(ArgumentValidationError);
            await expect(call()).rejects.toThrow('Unrecognized key: "disableRedirect"');
        });

        test('getRecord() parses JSON', async () => {
            const key = 'some-key';
            const storeId = 'some-id';

            const expectedBody = { foo: 'bar', baz: [1, 2] };
            const expectedContentType = 'application/json; charset=utf-8';
            const expectedHeaders = {
                'content-type': expectedContentType,
            };

            mockServer.setResponse({ headers: expectedHeaders, body: expectedBody });

            const res = await client.keyValueStore(storeId).getRecord(key);
            expect(res?.value).toEqual(expectedBody);
            validateRequest({ query: { attachment: 'true' }, params: { storeId, key } });

            const browserRes = await page.evaluate((id, k) => client.keyValueStore(id).getRecord(k), storeId, key);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: { attachment: 'true' }, params: { storeId, key } });
        });

        test('getRecord() returns buffer when selected', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            const options = {
                buffer: true,
            };

            const body = { foo: 'bar', baz: [1, 2] };
            const expectedBody = JSON.stringify(body);
            const expectedContentType = 'application/json; charset=utf-8';
            const expectedHeaders = {
                'content-type': expectedContentType,
            };

            mockServer.setResponse({ headers: expectedHeaders, body });
            const expectedResult = {
                key,
                value: expectedBody,
                contentType: expectedContentType,
            };

            const res = await client.keyValueStore(storeId).getRecord(key, options);
            expect(res?.value).toBeInstanceOf(Buffer);
            res!.value = (res!.value as unknown as Buffer).toString();

            expect(res).toEqual(expectedResult);
            validateRequest({ query: { attachment: 'true' }, params: { storeId, key } });

            const browserRes = await page.evaluate(
                async (id, k, opts) => {
                    const r = await client.keyValueStore(id).getRecord(k, opts);
                    const decoder = new TextDecoder();
                    if (!r) throw new Error('Expected a record response');
                    r.value = decoder.decode(r.value as unknown as BufferSource);
                    return r as any;
                },
                storeId,
                key,
                options,
            );
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: { attachment: 'true' }, params: { storeId, key } });
        });

        test('getRecord() returns buffer for non-text content-types', async () => {
            const key = 'some-key';
            const storeId = 'some-id';

            const body = 'abcxyz';
            const expectedContentType = 'image/png; charset=utf-8';
            const expectedHeaders = {
                'content-type': expectedContentType,
            };

            mockServer.setResponse({ headers: expectedHeaders, body });
            const expectedResult = {
                key,
                value: body,
                contentType: expectedContentType,
            };

            const res = await client.keyValueStore(storeId).getRecord(key);
            expect(res?.value).toBeInstanceOf(Buffer);
            res!.value = (res!.value as unknown as Buffer).toString();
            expect(res).toEqual(expectedResult);
            validateRequest({ query: { attachment: 'true' }, params: { storeId, key } });

            const browserRes = await page.evaluate(
                async (id, k, opts) => {
                    const r = await client.keyValueStore(id).getRecord(k, opts);
                    const decoder = new TextDecoder();
                    if (!r) throw new Error('Expected a record response');
                    r.value = decoder.decode(r.value as unknown as BufferSource);
                    return r;
                },
                storeId,
                key,
                {},
            );
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: { attachment: 'true' }, params: { storeId, key } });
        });

        test('getRecord() correctly returns stream', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            const options = {
                stream: true,
            };

            const body = { foo: 'bar', baz: [1, 2] };
            const expectedBody = JSON.stringify(body);
            const expectedContentType = 'application/json; charset=utf-8';
            const expectedHeaders = {
                'content-type': expectedContentType,
            };

            mockServer.setResponse({ headers: expectedHeaders, body });
            const expectedResult = {
                key,
                value: expectedBody,
                contentType: expectedContentType,
            };

            const res = await client.keyValueStore(storeId).getRecord(key, options);

            expect(res?.value).toBeInstanceOf(ReadableStream);
            res!.value = await new Response(res!.value as unknown as ReadableStream).text();
            expect(res).toEqual(expectedResult);
            validateRequest({ query: { attachment: 'true' }, params: { storeId, key } });

            const browserRes = await page.evaluate(
                async (id, k, opts) => {
                    const record = await client.keyValueStore(id).getRecord(k, opts);
                    const stream = record!.value as unknown as ReadableStream;
                    const isWebStream = stream instanceof ReadableStream;
                    return { ...record, isWebStream, value: await new Response(stream).text() };
                },
                storeId,
                key,
                options,
            );
            expect(browserRes).toEqual({ ...expectedResult, isWebStream: true });
            validateRequest({ query: { attachment: 'true' }, params: { storeId, key } });
        });

        test('getRecord() correctly passes signature', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            const options = {
                signature: 'some-signature',
            };

            const body = { foo: 'bar', baz: [1, 2] };
            const expectedContentType = 'application/json; charset=utf-8';
            const expectedHeaders = {
                'content-type': expectedContentType,
            };

            mockServer.setResponse({ headers: expectedHeaders, body });
            await client.keyValueStore(storeId).getRecord(key, options);
            validateRequest({ query: { signature: 'some-signature', attachment: 'true' }, params: { storeId, key } });
        });

        test('getRecord() returns undefined on 404 status code (RECORD_NOT_FOUND)', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            const body = { a: 'foo', b: ['bar1', 'bar2'] };

            mockServer.setResponse({ body, statusCode: 404 });

            const res = await client.keyValueStore(storeId).getRecord(key);
            expect(res).toBeUndefined();
            validateRequest({ query: { attachment: 'true' }, params: { storeId, key } });

            const browserRes = await page.evaluate((id, k) => client.keyValueStore(id).getRecord(k), storeId, key);
            expect(browserRes).toEqual(asBrowserResult(res));
            validateRequest({ query: { attachment: 'true' }, params: { storeId, key } });
        });

        test('setRecord() works with text', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            const value = 'someValue';
            const expectedHeaders = {
                'content-type': 'text/plain; charset=utf-8',
            };

            const res = await client.keyValueStore(storeId).setRecord({ key, value });
            expect(res).toBeUndefined();
            validateRequest({ params: { storeId, key }, body: value, additionalHeaders: expectedHeaders });

            const browserRes = await page.evaluate(
                (id, k, v) => client.keyValueStore(id).setRecord({ key: k, value: v }),
                storeId,
                key,
                value,
            );
            expect(browserRes).toBeUndefined();
            validateRequest({ params: { storeId, key }, body: value, additionalHeaders: expectedHeaders });
        });

        test('setRecord() works with object', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            const value = { foo: 'bar', one: 1 };
            const expectedHeaders = {
                'content-type': 'application/json; charset=utf-8',
            };

            const res = await client.keyValueStore(storeId).setRecord({ key, value });
            expect(res).toBeUndefined();
            validateRequest({ params: { storeId, key }, body: value, additionalHeaders: expectedHeaders });

            const browserRes = await page.evaluate(
                (id, k, v) => client.keyValueStore(id).setRecord({ key: k, value: v }),
                storeId,
                key,
                value,
            );
            expect(browserRes).toBeUndefined();
            validateRequest({ params: { storeId, key }, body: value, additionalHeaders: expectedHeaders });
        });

        test.each([
            { name: 'undefined', value: undefined },
            { name: 'a symbol', value: Symbol('nope') },
            { name: 'a bigint', value: 1n },
            { name: 'a function', value: () => {} },
            { name: 'NaN', value: Number.NaN },
            { name: 'Infinity', value: Infinity },
        ])('setRecord() rejects $name, which cannot be serialized to JSON', async ({ value }) => {
            const call = client.keyValueStore('some-id').setRecord({ key: 'some-key', value: value as any });

            await expect(call).rejects.toThrow(ArgumentValidationError);
            await expect(call).rejects.toThrow('Expected a JSON-serializable value, binary data, or a stream');
        });

        test('setRecord() works with custom timeout options', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            const value = { foo: 'bar', one: 1 };
            const expectedHeaders = {
                'content-type': 'application/json; charset=utf-8',
            };

            const res = await client.keyValueStore(storeId).setRecord(
                { key, value },
                {
                    timeoutSecs: 1,
                    doNotRetryTimeouts: true,
                },
            );
            expect(res).toBeUndefined();
            validateRequest({ params: { storeId, key }, body: value, additionalHeaders: expectedHeaders });

            const browserRes = await page.evaluate(
                (id, k, v) =>
                    client.keyValueStore(id).setRecord(
                        { key: k, value: v },
                        {
                            timeoutSecs: 1,
                            doNotRetryTimeouts: true,
                        },
                    ),
                storeId,
                key,
                value,
            );
            expect(browserRes).toBeUndefined();
            validateRequest({ params: { storeId, key }, body: value, additionalHeaders: expectedHeaders });
        });

        test('setRecord() works with buffer', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            const data = 'special chars 🤖✅';
            const value = Buffer.from(data);
            const expectedHeaders = {
                'content-type': 'application/octet-stream',
            };

            const res = await client.keyValueStore(storeId).setRecord({ key, value });
            expect(res).toBeUndefined();
            validateRequest({ params: { storeId, key }, body: value, additionalHeaders: expectedHeaders });

            const browserRes = await page.evaluate(
                async (id, k, d) => {
                    const encoder = new TextEncoder();
                    const v = encoder.encode(d);
                    return client.keyValueStore(id).setRecord({ key: k, value: v });
                },
                storeId,
                key,
                data,
            );
            expect(browserRes).toBeUndefined();
            validateRequest({ params: { storeId, key }, body: value, additionalHeaders: expectedHeaders });
        });

        test('setRecord() works with an ArrayBuffer', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            const data = 'special chars \u{1F916}\u2705';
            const value = new TextEncoder().encode(data);
            const expectedHeaders = {
                'content-type': 'application/octet-stream',
            };

            const res = await client.keyValueStore(storeId).setRecord({ key, value: value.buffer });
            expect(res).toBeUndefined();
            validateRequest({ params: { storeId, key }, body: Buffer.from(data), additionalHeaders: expectedHeaders });

            const browserRes = await page.evaluate(
                async (id, k, d) => {
                    const encoded = new TextEncoder().encode(d);
                    return client.keyValueStore(id).setRecord({ key: k, value: encoded.buffer });
                },
                storeId,
                key,
                data,
            );
            expect(browserRes).toBeUndefined();
            validateRequest({ params: { storeId, key }, body: Buffer.from(data), additionalHeaders: expectedHeaders });
        });

        test('setRecord() works with a readable stream', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            const data = 'special chars \u{1F916}\u2705';
            const value = Readable.from([Buffer.from(data)]);
            const expectedHeaders = {
                'content-type': 'application/octet-stream',
            };

            // Streams are Node-only, so there is no browser leg here.
            const res = await client.keyValueStore(storeId).setRecord({ key, value });
            expect(res).toBeUndefined();
            validateRequest({ params: { storeId, key }, body: Buffer.from(data), additionalHeaders: expectedHeaders });
        });

        test.each([undefined, 'application/json', 'text/plain'])(
            'setRecord() works with a web stream and content type %s',
            async (contentType) => {
                const key = 'some-key';
                const storeId = 'some-id';
                const data = '{"special":"chars \u{1F916}\u2705"}';
                const value = new Response(data).body!;

                const res = await client.keyValueStore(storeId).setRecord({ key, value, contentType });
                expect(res).toBeUndefined();
                validateRequest({
                    params: { storeId, key },
                    body: contentType ? (contentType === 'text/plain' ? data : JSON.parse(data)) : Buffer.from(data),
                    additionalHeaders: { 'content-type': contentType ?? 'application/octet-stream' },
                });
            },
        );

        test('setRecord() with a web stream fails in a browser over HTTP/1.1 without sending anything', async () => {
            const requests = mockServer.requests.length;

            // Chromium streams a request body over HTTP/2 or later only, and the mock server speaks HTTP/1.1.
            const error = await page.evaluate(async () => {
                const value = new Response('streamed').body!;
                return client
                    .keyValueStore('some-id')
                    .setRecord({ key: 'some-key', value, contentType: 'text/plain' })
                    .then(
                        () => undefined,
                        (err: Error) => err.name,
                    );
            });

            expect(error).toBe('TypeError');
            expect(mockServer.requests.length).toBe(requests);
        });

        test('setRecord() stores the stream that getRecord() returned', async () => {
            const storeId = 'some-id';
            const data = 'special chars \u{1F916}\u2705';
            mockServer.setResponse({ headers: { 'content-type': 'text/plain; charset=utf-8' }, body: data });

            const record = await client.keyValueStore(storeId).getRecord('source', { stream: true });
            expect(record?.value).toBeInstanceOf(ReadableStream);
            await client
                .keyValueStore(storeId)
                .setRecord({ key: 'copy', value: record!.value, contentType: record!.contentType });

            validateRequest({
                params: { storeId, key: 'copy' },
                body: data,
                additionalHeaders: { 'content-type': 'text/plain; charset=utf-8' },
            });
        });

        test('setRecord() sends a Blob under its own type', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            const data = 'special chars \u{1F916}\u2705';
            const expectedHeaders = {
                'content-type': 'text/plain',
            };

            const res = await client
                .keyValueStore(storeId)
                .setRecord({ key, value: new Blob([data], { type: 'text/plain' }) });
            expect(res).toBeUndefined();
            validateRequest({ params: { storeId, key }, body: data, additionalHeaders: expectedHeaders });

            const browserRes = await page.evaluate(
                async (id, k, d) =>
                    client.keyValueStore(id).setRecord({ key: k, value: new Blob([d], { type: 'text/plain' }) }),
                storeId,
                key,
                data,
            );
            expect(browserRes).toBeUndefined();
            validateRequest({ params: { storeId, key }, body: data, additionalHeaders: expectedHeaders });
        });

        test('setRecord() sends a Blob without a type as binary data', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            const value = new Blob([Buffer.from([1, 2, 3])]);

            await client.keyValueStore(storeId).setRecord({ key, value });
            validateRequest({
                params: { storeId, key },
                body: Buffer.from([1, 2, 3]),
                additionalHeaders: { 'content-type': 'application/octet-stream' },
            });
        });

        test('setRecord() works with pre-stringified JSON', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            const contentType = 'application/json; charset=utf-8';
            const value = JSON.stringify({ foo: 'bar', one: 1 });
            const expectedHeaders = {
                'content-type': contentType,
            };

            const res = await client.keyValueStore(storeId).setRecord({ key, value, contentType });
            expect(res).toBeUndefined();
            validateRequest({ params: { storeId, key }, body: JSON.parse(value), additionalHeaders: expectedHeaders });

            const browserRes = await page.evaluate(
                (id, k, v, ct) => client.keyValueStore(id).setRecord({ key: k, value: v, contentType: ct }),
                storeId,
                key,
                value,
                contentType,
            );
            expect(browserRes).toBeUndefined();
            validateRequest({ params: { storeId, key }, body: JSON.parse(value), additionalHeaders: expectedHeaders });
        });

        test('setRecord() uploads compressed buffer in node context', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            const value = [];
            for (let i = 0; i < 100000; i++) {
                value.push(Math.random().toString(36).substring(7));
            }
            const contentType = 'application/json; charset=utf-8';

            const res = await client.keyValueStore(storeId).setRecord({ key, value });
            expect(res).toBeUndefined();
            validateRequest({
                params: { storeId, key },
                body: value,
                additionalHeaders: {
                    'content-type': contentType,
                    'content-encoding': 'br',
                },
            });

            const browserRes = await page.evaluate(
                (id, k, v) => client.keyValueStore(id).setRecord({ key: k, value: v }),
                storeId,
                key,
                value,
            );
            expect(browserRes).toBeUndefined();
            validateRequest({
                params: { storeId, key },
                body: value,
                additionalHeaders: {
                    'content-type': contentType,
                },
            });
        });

        test.each([
            { name: 'a PNG', contentType: 'image/png' },
            { name: 'a ZIP archive', contentType: 'application/zip' },
            { name: 'a web font', contentType: 'font/woff2' },
        ])('setRecord() sends $name uncompressed', async ({ contentType }) => {
            const key = 'some-key';
            const storeId = 'some-id';
            // Well above the 1 KiB compression threshold and trivially compressible, so an unchanged
            // content length is proof the body was not run through the compressor.
            const value = Buffer.alloc(4096, 'a');

            const res = await client.keyValueStore(storeId).setRecord({ key, value, contentType });
            expect(res).toBeUndefined();

            const request = mockServer.getLastRequest();
            expect(request?.headers['content-type']).toBe(contentType);
            expect(request?.headers['content-encoding']).toBeUndefined();
            expect(request?.headers['content-length']).toBe(String(value.length));
        });

        test.each([
            { name: 'SVG under a compressed prefix', contentType: 'image/svg+xml' },
            { name: 'a raw bitmap under a compressed prefix', contentType: 'image/bmp' },
            { name: 'unknown binary', contentType: 'application/octet-stream' },
        ])('setRecord() compresses $name', async ({ contentType }) => {
            const key = 'some-key';
            const storeId = 'some-id';
            const value = Buffer.alloc(4096, 'a');

            const res = await client.keyValueStore(storeId).setRecord({ key, value, contentType });
            expect(res).toBeUndefined();

            const request = mockServer.getLastRequest();
            expect(request?.headers['content-type']).toBe(contentType);
            expect(request?.headers['content-encoding']).toBe('br');
        });

        test('setRecord() forwards contentEncoding and sends a pre-compressed buffer as it is', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            // Large enough that the gzipped bytes stay above the 1 KiB compression threshold.
            const value = { foo: 'bar', items: Array.from({ length: 5000 }, (_, i) => `item-${i}`) };
            const compressed = gzipSync(JSON.stringify(value));

            const res = await client.keyValueStore(storeId).setRecord({
                key,
                value: compressed,
                contentType: 'application/json',
                contentEncoding: 'gzip',
            });
            expect(res).toBeUndefined();

            // The mock server inflates the body, so it reads back as the original value only if the client did
            // not compress the gzipped bytes a second time.
            validateRequest({
                params: { storeId, key },
                body: value,
                additionalHeaders: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
            });
        });

        test('setRecord() forwards contentEncoding with a readable stream', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            const data = 'special chars \u{1F916}\u2705';
            const value = Readable.from([gzipSync(data)]);

            const res = await client.keyValueStore(storeId).setRecord({ key, value, contentEncoding: 'gzip' });
            expect(res).toBeUndefined();
            validateRequest({
                params: { storeId, key },
                body: Buffer.from(data),
                additionalHeaders: { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip' },
            });
        });

        test('setRecord() forwards contentEncoding with a web stream', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            const data = 'special chars \u{1F916}\u2705';
            const value = new Response(gzipSync(data)).body!;

            const res = await client.keyValueStore(storeId).setRecord({ key, value, contentEncoding: 'gzip' });
            expect(res).toBeUndefined();
            validateRequest({
                params: { storeId, key },
                body: Buffer.from(data),
                additionalHeaders: { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip' },
            });
        });

        test('setRecord() forwards contentEncoding with a Blob', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            const data = 'special chars \u{1F916}✅';
            const value = new Blob([gzipSync(data)], { type: 'text/plain' });

            const res = await client.keyValueStore(storeId).setRecord({ key, value, contentEncoding: 'gzip' });
            expect(res).toBeUndefined();
            validateRequest({
                params: { storeId, key },
                body: data,
                additionalHeaders: { 'content-type': 'text/plain', 'content-encoding': 'gzip' },
            });
        });

        test('setRecord() sends a string uncompressed with identity contentEncoding', async () => {
            const key = 'some-key';
            const storeId = 'some-id';
            // Well above the 1 KiB compression threshold and trivially compressible.
            const value = 'a'.repeat(4096);

            const res = await client.keyValueStore(storeId).setRecord({ key, value, contentEncoding: 'identity' });
            expect(res).toBeUndefined();

            const request = mockServer.getLastRequest();
            expect(request?.headers['content-encoding']).toBe('identity');
            expect(request?.headers['content-length']).toBe(String(value.length));
        });

        test('setRecord() matches identity contentEncoding case-insensitively', async () => {
            const res = await client
                .keyValueStore('some-id')
                .setRecord({ key: 'some-key', value: 'plain text', contentEncoding: 'IDENTITY' });
            expect(res).toBeUndefined();

            expect(mockServer.getLastRequest()?.headers['content-encoding']).toBe('IDENTITY');
        });

        test.each([
            { name: 'a string', value: 'plain text' },
            { name: 'an object', value: { foo: 'bar' } },
            { name: 'a number', value: 42 },
        ])('setRecord() rejects $name with a compressing contentEncoding', async ({ value }) => {
            const call = client.keyValueStore('some-id').setRecord({ key: 'some-key', value, contentEncoding: 'gzip' });

            await expect(call).rejects.toThrow(TypeError);
            await expect(call).rejects.toThrow('Content-Encoding: gzip');
        });

        test('setRecord() rejects a blank contentEncoding', async () => {
            const call = client
                .keyValueStore('some-id')
                .setRecord({ key: 'some-key', value: Buffer.from('data'), contentEncoding: '  ' });

            await expect(call).rejects.toThrow(ArgumentValidationError);
        });

        test('setRecord() rejects contentEncoding in a browser', async () => {
            const call = page.evaluate(
                (id, k) =>
                    client.keyValueStore(id).setRecord({
                        key: k,
                        value: new TextEncoder().encode('data'),
                        contentEncoding: 'identity',
                    }),
                'some-id',
                'some-key',
            );

            await expect(call).rejects.toThrow('The contentEncoding option can only be used in Node.js environment.');
        });

        test('deleteRecord() works', async () => {
            const key = 'some-key';
            const storeId = '204';

            const res = await client.keyValueStore(storeId).deleteRecord(key);
            expect(res).toBeUndefined();
            validateRequest({ query: {}, params: { storeId, key } });

            const browserRes = await page.evaluate((id, k) => client.keyValueStore(id).deleteRecord(k), storeId, key);
            expect(browserRes).toBeUndefined();
            validateRequest({ query: {}, params: { storeId, key } });
        });

        describe('getRecordPublicUrl()', () => {
            it.each([
                ['https://custom.public.url/', 'custom.public.url'],
                [undefined, 'api.apify.com'],
            ])('respects publicBaseUrl client option (%s)', async (publicBaseUrl, expectedHostname) => {
                const storeId = 'some-id';
                const key = 'some-key';

                client = new ApifyClient({
                    baseUrl,
                    publicBaseUrl,
                    ...DEFAULT_OPTIONS,
                });

                const res = await client.keyValueStore(storeId).getRecordPublicUrl(key);

                const url = new URL(res);
                expect(url.hostname).toBe(expectedHostname);
                expect(url.pathname).toBe(`/v2/key-value-stores/${storeId}/records/${key}`);
            });

            it('should include a signature in the URL when the caller has permission to access the signing secret key', async () => {
                const storeId = 'id-with-secret-key';
                const key = 'some-key';
                const res = await client.keyValueStore(storeId).getRecordPublicUrl(key);

                const url = new URL(res);
                expect(url.searchParams.get('signature')).toBeDefined();
                expect(url.pathname).toBe(`/v2/key-value-stores/${storeId}/records/${key}`);

                const browserRes = await page.evaluate(
                    (sId, k) => client.keyValueStore(sId).getRecordPublicUrl(k),
                    storeId,
                    key,
                );
                expect(browserRes).toEqual(asBrowserResult(res));
            });

            it('should not include a signature in the URL when the caller lacks permission to access the signing secret key', async () => {
                const storeId = 'some-id';
                const key = 'some-key';
                const res = await client.keyValueStore(storeId).getRecordPublicUrl(key);

                const url = new URL(res);
                expect(url.searchParams.get('signature')).toBeNull();
                expect(url.pathname).toBe(`/v2/key-value-stores/${storeId}/records/${key}`);

                const browserRes = await page.evaluate(
                    (sId, k) => client.keyValueStore(sId).getRecordPublicUrl(k),
                    storeId,
                    key,
                );
                expect(browserRes).toEqual(asBrowserResult(res));
            });
        });

        describe('createKeysPublicUrl()', () => {
            it.each([
                ['https://custom.public.url/', 'custom.public.url'],
                [undefined, 'api.apify.com'],
            ])('respects publicBaseUrl client option (%s)', async (publicBaseUrl, expectedHostname) => {
                const storeId = 'some-id';

                client = new ApifyClient({
                    baseUrl,
                    publicBaseUrl,
                    ...DEFAULT_OPTIONS,
                });

                const res = await client.keyValueStore(storeId).createKeysPublicUrl();

                const url = new URL(res);
                expect(url.hostname).toBe(expectedHostname);
                expect(url.pathname).toBe(`/v2/key-value-stores/${storeId}/keys`);
            });

            it('should include a signature in the URL when the caller has permission to access the signing secret key', async () => {
                const storeId = 'id-with-secret-key';
                const res = await client.keyValueStore(storeId).createKeysPublicUrl();

                const url = new URL(res);
                expect(url.searchParams.get('signature')).toBeDefined();
                expect(url.pathname).toBe(`/v2/key-value-stores/${storeId}/keys`);

                const browserRes = await page.evaluate((id) => client.keyValueStore(id).createKeysPublicUrl(), storeId);
                expect(browserRes).toEqual(asBrowserResult(res));
            });

            it('should not include a signature in the URL when the caller lacks permission to access the signing secret key', async () => {
                const storeId = 'some-id';
                const res = await client.keyValueStore(storeId).createKeysPublicUrl();

                const url = new URL(res);
                expect(url.searchParams.get('signature')).toBeNull();
                expect(url.pathname).toBe(`/v2/key-value-stores/${storeId}/keys`);

                const browserRes = await page.evaluate((id) => client.keyValueStore(id).createKeysPublicUrl(), storeId);
                expect(browserRes).toEqual(asBrowserResult(res));
            });

            it('includes provided options (e.g., limit and prefix) as query parameters', async () => {
                const storeId = 'id-with-secret-key';
                const res = await client.keyValueStore(storeId).createKeysPublicUrl({ limit: 10, prefix: 'prefix' });
                const keysPublicUrl = new URL(res);

                expect(keysPublicUrl.searchParams.get('limit')).toBe('10');
                expect(keysPublicUrl.searchParams.get('prefix')).toBe('prefix');
                expect(keysPublicUrl.searchParams.get('signature')).toBeDefined();
                expect(keysPublicUrl.pathname).toBe(`/v2/key-value-stores/${storeId}/keys`);
            });

            it.each([
                [1.001, 1001],
                [1.0001, 1000],
                [0.0001, 1],
            ])('signs a whole number of milliseconds for expiresInSecs %s', async (expiresInSecs, expiresInMillis) => {
                const now = Date.now();
                vi.useFakeTimers({ toFake: ['Date'], now });

                try {
                    const res = await client.keyValueStore('id-with-secret-key').createKeysPublicUrl({ expiresInSecs });

                    const signature = new URL(res).searchParams.get('signature')!;
                    const [, expiresAt, ...rest] = Buffer.from(signature, 'base64url').toString().split('.');
                    expect(expiresAt).toBe(String(now + expiresInMillis));
                    expect(rest).toHaveLength(1);
                } finally {
                    vi.useRealTimers();
                }
            });

            it.each([0, -1])('rejects a non-positive expiresInSecs (%s)', async (expiresInSecs) => {
                const res = client.keyValueStore('id-with-secret-key').createKeysPublicUrl({ expiresInSecs });

                await expect(res).rejects.toThrow(ArgumentValidationError);
                await expect(res).rejects.toThrow('at `expiresInSecs`');
            });
        });
    });
});
