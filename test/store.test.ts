import type { AddressInfo } from 'node:net';

import type { StoreCollectionListOptions, StoreCollectionSearchOptions } from 'apify-client';
import { ApifyClient, ArgumentValidationError } from 'apify-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';

import { DEFAULT_OPTIONS, asBrowserResult, Browser, validateRequest } from './_helper.js';
import * as fixtures from './mock_server/fixtures.js';
import { mockServer } from './mock_server/server.js';

describe('Store', () => {
    let baseUrl: string | undefined;
    const browser = new Browser();

    beforeAll(async () => {
        const server = await mockServer.start();
        await browser.start();
        baseUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
        await Promise.all([mockServer.close(), browser.cleanUpBrowser()]);
    });

    let client: ApifyClient | undefined;
    let page: any;
    beforeEach(async () => {
        page = await browser.getInjectedPage(baseUrl, DEFAULT_OPTIONS);
        client = new ApifyClient({
            baseUrl,
            maxRetries: 0,
            ...DEFAULT_OPTIONS,
        });
    });
    afterEach(async () => {
        client = undefined;
        page.close().catch(() => {});
    });

    test('list() works', async () => {
        const opts = {
            limit: 5,
            offset: 3,
            category: 'my category',
            username: 'my username',
            pricingModel: 'my pricing model',
            includeUnrunnableActors: true,
        };

        const res: any = client && (await client.store().list(opts));
        expect(res.items).toHaveLength(1);
        validateRequest({ query: opts });

        const browserRes: any = await page.evaluate(
            async (options: StoreCollectionListOptions) => client && client.store().list(options),
            opts,
        );
        expect(browserRes).toEqual(asBrowserResult(res));
        validateRequest({ query: opts });
    });

    test.each([
        { reason: 'a search query', options: { search: 'my search' } },
        { reason: 'sortBy', options: { sortBy: 'popularity' } },
    ])('list() rejects $reason', ({ options }) => {
        const requestCount = mockServer.requests.length;

        expect(() => client!.store().list(options as StoreCollectionListOptions)).toThrow(ArgumentValidationError);
        expect(mockServer.requests).toHaveLength(requestCount);
    });

    test('search() works', async () => {
        const opts = {
            search: 'my search',
            limit: 5,
            category: 'my category',
            username: 'my username',
            pricingModel: 'my pricing model',
            includeUnrunnableActors: true,
        };

        const res = await client!.store().search(opts);
        expect(res.items).toHaveLength(1);
        validateRequest({ query: opts });

        const browserRes: any = await page.evaluate(
            async (options: StoreCollectionSearchOptions) => client && client.store().search(options),
            opts,
        );
        expect(browserRes).toEqual(asBrowserResult(res));
        validateRequest({ query: opts });
    });

    test('search() sends one request, with the query alone by default', async () => {
        const requestCount = mockServer.requests.length;

        await client!.store().search({ search: 'my search' });

        expect(mockServer.requests).toHaveLength(requestCount + 1);
        validateRequest({ query: { search: 'my search' } });
    });

    test('search() resolves to the items and the limit the API applied, without the listing fields', async () => {
        const res = await client!.store().search({ search: 'my search' });

        expect(Object.keys(res).sort()).toEqual(['items', 'limit']);
        expect(res.items).toHaveLength(fixtures.storeActorList.items.length);
        expect(res.limit).toBe(fixtures.storeActorList.limit);
    });

    test.each([
        { reason: 'a missing query', options: {} },
        { reason: 'an empty query', options: { search: '' } },
        { reason: 'an offset', options: { search: 'my search', offset: 5 } },
        { reason: 'a chunk size', options: { search: 'my search', chunkSize: 5 } },
        { reason: 'sortBy', options: { search: 'my search', sortBy: 'popularity' } },
        { reason: 'a limit of zero', options: { search: 'my search', limit: 0 } },
    ])('search() rejects $reason', async ({ options }) => {
        const requestCount = mockServer.requests.length;

        const search = client!.store().search(options as StoreCollectionSearchOptions);

        await expect(search).rejects.toThrow(ArgumentValidationError);
        expect(mockServer.requests).toHaveLength(requestCount);
    });
});
