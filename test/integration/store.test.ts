import { beforeAll, expect, test } from 'vitest';

import type { ApifyClient, StoreActor } from 'apify-client';

import { makeClient } from './_fixtures.js';

let client: ApifyClient;

beforeAll(() => {
    client = makeClient();
});

test('store().list() returns public Actors', async () => {
    const actorsList = await client.store().list({ limit: 10 });

    expect(actorsList.items.length).toBeGreaterThan(0);
});

test('store().search() returns the best matches as one page', async () => {
    const result = await client.store().search('web scraper', { limit: 5 });

    // The public store holds thousands of scrapers, so the page is always full.
    expect(result.items).toHaveLength(5);
    expect(result.limit).toBe(5);
    for (const actor of result.items) {
        expect(actor.id).toBeTruthy();
        expect(actor.name).toBeTruthy();
        expect(actor.username).toBeTruthy();
    }
});

test('store().search() returns at most 100 Actors, whatever limit it is asked for', async () => {
    const defaultResult = await client.store().search('scraper');
    const largeResult = await client.store().search('scraper', { limit: 1000 });

    expect(defaultResult.limit).toBe(100);
    expect(defaultResult.items).toHaveLength(100);
    expect(largeResult.limit).toBe(100);
    expect(largeResult.items).toHaveLength(100);
});

test('store().search() returns nothing for a query that matches no Actor', async () => {
    const result = await client.store().search('qzxjvkwpqzxjvkwp');

    expect(result.items).toEqual([]);
});

test('store().search() filters by username', async () => {
    const result = await client.store().search('scraper', { limit: 10, username: 'apify' });

    expect(result.items.length).toBeGreaterThan(0);
    for (const actor of result.items) {
        expect(actor.username).toBe('apify');
    }
});

test('store().list() moves the window with offset', async () => {
    const firstPage = await client.store().list({ limit: 5, offset: 0 });
    const secondPage = await client.store().list({ limit: 5, offset: 5 });

    // The public store holds thousands of Actors, so both windows are always full.
    expect(firstPage.items).toHaveLength(5);
    expect(secondPage.items).toHaveLength(5);
    expect(secondPage.items[0].id).not.toBe(firstPage.items[0].id);
});

// `expectItems` marks the models the public store actually carries Actors for. No public Actor is
// priced per dataset item or rented monthly any more, so those filters matching nothing is the correct answer,
// not a failure - there the assertion is only that the client serializes the filter into a request the API accepts.
test.for([
    { pricingModel: 'FREE', expectItems: true },
    { pricingModel: 'FLAT_PRICE_PER_MONTH', expectItems: false },
    { pricingModel: 'PRICE_PER_DATASET_ITEM', expectItems: false },
    { pricingModel: 'PAY_PER_EVENT', expectItems: true },
])('store().list() filters by the $pricingModel pricing model', async ({ pricingModel, expectItems }) => {
    const page = await client.store().list({ limit: 10, pricingModel });

    if (expectItems) {
        expect(page.items.length, `the store should list Actors priced as ${pricingModel}`).toBeGreaterThan(0);
    }
    for (const actor of page.items) {
        if (actor.currentPricingInfo?.pricingModel) {
            expect(actor.currentPricingInfo.pricingModel).toBe(pricingModel);
        }
    }
});

test('store().list() filters by username', async () => {
    const page = await client.store().list({ limit: 10, username: 'apify' });

    expect(page.items.length).toBeGreaterThan(0);
    for (const actor of page.items) {
        expect(actor.username).toBe('apify');
    }
});

// The API accepts `sortBy` for compatibility but ignores it, so the order is not asserted.
test('store().list() accepts the deprecated sortBy', async () => {
    const page = await client.store().list({ limit: 10, sortBy: 'popularity' });

    expect(page.items.length).toBeGreaterThan(0);
});

test('store().list() parses every item on a full first page', async () => {
    const page = await client.store().list({ limit: 100 });

    expect(page.items.length, 'the public store returned an empty page').toBeGreaterThan(0);
    for (const item of page.items) {
        expect(item.id).toBeTruthy();
        expect(item.name).toBeTruthy();
        expect(item.username).toBeTruthy();
    }
});

test('store().list() is async-iterable and yields distinct Actors', async () => {
    const collected: StoreActor[] = [];
    for await (const actor of client.store().list({ limit: 20 })) {
        collected.push(actor);
    }

    expect(collected.length).toBeGreaterThan(0);
    expect(collected.length).toBeLessThanOrEqual(20);

    const seenIds = new Set<string>();
    for (const actor of collected) {
        expect(actor.id).toBeTruthy();
        expect(seenIds, `Actor ${actor.id} was yielded twice`).not.toContain(actor.id);
        seenIds.add(actor.id);
    }
});

test('store().list() iteration keeps the username filter across pages', async () => {
    const collected: StoreActor[] = [];
    for await (const actor of client.store().list({ limit: 15, username: 'apify' })) {
        collected.push(actor);
    }

    expect(collected.length).toBeGreaterThan(0);
    for (const actor of collected) {
        expect(actor.username).toBe('apify');
    }
});
