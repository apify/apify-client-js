import type { TimeoutOptions } from 'apify-client';
import { ApifyClient } from 'apify-client';
import { describe, expect, test, vi } from 'vitest';

import type * as utils from '../src/utils.js';

// These tests drive the client with synthetic response bodies, so the schema check the resource clients run on
// every response is skipped: the bodies are shaped for the mechanics under test, not for the API's schemas.
vi.mock('../src/utils', async (importOriginal) => {
    const actual = await importOriginal<typeof utils>();
    return {
        ...actual,
        parseResponse: (response: { data: { data: unknown } }) => response.data.data,
    };
});

const range = (start: number, end: number, step = 1) => {
    // Inclusive range, ordered based on start and end values
    return Array.from(
        {
            length: Math.abs(end - start),
        },
        (_, i) => {
            const number = start + Math.sign(end - start) * step * i;
            return { id: number.toString(), key: number.toString() };
        },
    );
};

// The client caps `chunkSize` at the endpoint's page size, and always makes at least one request, even
// for an empty result.
const expectedRequestCount = (itemCount: number, chunkSize: number | undefined, maxItemsPerPage: number) =>
    Math.max(Math.ceil(itemCount / Math.min(chunkSize || Infinity, maxItemsPerPage)), 1);

// An offset-paginated listing ends on a page that scans no rows, unless the caller's `limit` is reached first.
const expectedOffsetRequestCount = (itemCount: number, options: ListOptions, maxItemsPerPage: number) =>
    Math.ceil(itemCount / Math.min(options.chunkSize || Infinity, maxItemsPerPage)) +
    (itemCount === options.limit ? 0 : 1);

const noOptions = [
    {
        testName: 'No options',
        userDefinedOptions: {},
        expectedItems: range(0, 2500),
    },
];

const limitPaginationOptions = [
    {
        testName: 'User limit',
        userDefinedOptions: { limit: 1100 },
        expectedItems: range(0, 1100),
    },
    {
        testName: 'Out of range limit',
        userDefinedOptions: { limit: 3000 },
        expectedItems: range(0, 2500),
    },
];

const limitChunkSizePaginationOptions = [
    {
        testName: 'User chunkSize',
        userDefinedOptions: { chunkSize: 100 },
        expectedItems: range(0, 2500),
    },
    {
        testName: 'User limit, user chunkSize',
        userDefinedOptions: { limit: 1100, chunkSize: 100 },
        expectedItems: range(0, 1100),
    },
    {
        testName: 'User limit, chunkSize larger than limit',
        userDefinedOptions: { limit: 50, chunkSize: 100 },
        expectedItems: range(0, 50),
    },
];

const offsetPaginationOptions = [
    {
        testName: 'User offset',
        userDefinedOptions: { offset: 1000 },
        expectedItems: range(1000, 2500),
    },
    {
        testName: 'User offset, user limit',
        userDefinedOptions: { offset: 1000, limit: 1100 },
        expectedItems: range(1000, 2100),
    },
    {
        testName: 'User out of range offset',
        userDefinedOptions: { offset: 3000 },
        expectedItems: [],
    },
];

const descPaginationOptions = [
    {
        testName: 'User offset, user limit, descending',
        userDefinedOptions: { offset: 1000, limit: 1100, desc: true },
        expectedItems: range(1500, 400),
    },
];

interface ListOptions extends TimeoutOptions {
    offset?: number;
    limit?: number;
    desc?: boolean;
    unnamed?: boolean;
    chunkSize?: number;
    exclusiveStartKey?: string;
    cursor?: string;
}

interface TestOption {
    testName: string;
    userDefinedOptions: ListOptions;
    expectedItems: { id: string; key: string }[];
}

interface ListableClient {
    constructor: { name: string };
    list?: (opts: ListOptions) => AsyncIterable<any> & Promise<any>;
    listItems?: (opts: ListOptions) => AsyncIterable<any> & Promise<any>;
    listKeys?: (opts: ListOptions) => AsyncIterable<any> & Promise<any>;
}

function generateTestCases<TClient extends ListableClient>(resourceClients: TClient[], testOptions: TestOption[]) {
    return resourceClients.flatMap((resourceClient: TClient) =>
        testOptions.map((testOption: TestOption) => ({
            resourceClient,
            clientName: resourceClient.constructor.name,
            ...testOption,
        })),
    );
}

describe('Collection clients list method as async iterable', () => {
    const client = new ApifyClient();
    const maxItemsPerPage = 1000;

    const allCollectionClients = [
        client.store(), // Does not support desc
        client.actor('some-id').builds(),
        client.actor('some-id').runs(),
        client.actors(),
        client.datasets(), // Supports unnamed
        client.keyValueStores(), // Supports unnamed
        client.requestQueues(), // Supports unnamed
        client.schedules(),
        client.tasks(),
        client.webhooks(),
        client.webhookDispatches(),
    ];

    const unnamedPaginationOptions = [
        {
            testName: 'User offset, user limit, descending, unnamed included',
            userDefinedOptions: { offset: 50, limit: 1100, desc: true, unnamed: true },
            expectedItems: range(2550, 1450),
        },
    ];

    // `desc` is left out so that `store()`, which does not support it, can run this case too.
    const chunkSizePaginationOptions = [
        {
            testName: 'User offset, user limit, user chunkSize',
            userDefinedOptions: { offset: 1000, limit: 1100, chunkSize: 100 },
            expectedItems: range(1000, 2100),
        },
    ];

    // Create valid tests cases for each client based on the pagination options it is supporting.
    const noOptionsTestCases = generateTestCases(allCollectionClients, noOptions);

    const commonTestCases = generateTestCases(allCollectionClients, [
        ...limitPaginationOptions,
        ...offsetPaginationOptions,
        ...chunkSizePaginationOptions,
    ]);
    const unnamedTestCases = generateTestCases(
        [client.datasets(), client.keyValueStores(), client.requestQueues()],
        unnamedPaginationOptions,
    );
    const descTestCases = generateTestCases(
        allCollectionClients.slice(1), // without store
        descPaginationOptions,
    );

    test.each([...noOptionsTestCases, ...commonTestCases, ...unnamedTestCases, ...descTestCases] as const)(
        '$clientName: $testName',
        async function handler({
            resourceClient,
            userDefinedOptions,
            expectedItems,
        }: ReturnType<typeof generateTestCases>[0]) {
            const mockedPlatformLogic = async (request: any): Promise<any> => {
                // Simulated platform logic for pagination.
                // There are 2500 normal items in the collection and additional 100 extra items.
                // Items are simple objects with incrementing attributes for easy verification.

                const normalItems = 2500;
                const extraItems = 100; // additional items, for example unnamed

                const totalItems = request.params.unnamed ? normalItems + extraItems : normalItems;

                const offset = request.params.offset ?? 0;
                const limit = request.params.limit ?? 0;
                const desc = request.params.desc ?? false;

                const items = desc ? range(totalItems, 0) : range(0, totalItems);

                if (offset < 0 || limit < 0) {
                    throw new Error('Offset and limit must be non-negative');
                }

                const lowerIndex = Math.min(offset, totalItems);
                const upperIndex = Math.min(offset + (limit || totalItems), totalItems);
                const returnedItemsCount = Math.min(upperIndex - lowerIndex, maxItemsPerPage);

                return {
                    data: {
                        data: {
                            total: totalItems,
                            count: returnedItemsCount,
                            offset,
                            limit: returnedItemsCount,
                            desc: false,
                            items: items.slice(lowerIndex, Math.min(upperIndex, lowerIndex + maxItemsPerPage)),
                        },
                    },
                };
            };

            const mockedClient = vi.spyOn(client.httpClient, 'call').mockImplementation(mockedPlatformLogic as any);

            try {
                const items = [];
                for await (const page of resourceClient.list!(userDefinedOptions)) {
                    items.push(page);
                }
                expect(items).toEqual(expectedItems);
                expect(mockedClient).toHaveBeenCalledTimes(
                    expectedOffsetRequestCount(expectedItems.length, userDefinedOptions, maxItemsPerPage),
                );
                if (Object.keys(userDefinedOptions).length === 0) {
                    expect(mockedClient.mock.calls[0][0].params).toMatchObject({ limit: 1000 });
                }
            } finally {
                mockedClient.mockRestore();
            }
        } as any,
    );
});

test.each([
    { name: 'envVars', resourceClient: new ApifyClient().actor('some-id').version('some-version').envVars() },
    { name: 'versions', resourceClient: new ApifyClient().actor('some-id').versions() },
])('$name().list() iterates the single response of an endpoint without pagination', async ({ resourceClient }) => {
    // The endpoint ignores `offset` and `limit` and returns every item on each call. The mock refuses a second
    // request, so a regression fails fast instead of looping forever.
    const mockedClient = vi.spyOn((resourceClient as any).httpClient, 'call').mockImplementation((async () => {
        if (mockedClient.mock.calls.length > 1) throw new Error('list() asked for a page it should not need');

        return { data: { data: { total: 3, count: 3, offset: 0, limit: 3, desc: false, items: range(0, 3) } } };
    }) as any);

    try {
        const items = [];
        for await (const item of resourceClient.list()) {
            items.push(item);
        }
        expect(items).toEqual(range(0, 3));
        expect(mockedClient).toHaveBeenCalledTimes(1);
    } finally {
        mockedClient.mockRestore();
    }
});

describe('DatasetClient.listItems as async iterable', () => {
    const client = new ApifyClient();
    const maxItemsPerPage = 2500;

    const chunkSizePaginationOptions = [
        {
            testName: 'User offset, user limit, descending, user chunkSize',
            userDefinedOptions: { offset: 1000, limit: 1100, desc: true, chunkSize: 100 },
            expectedItems: range(1500, 400),
        },
    ];

    const testCases = generateTestCases(
        [client.dataset('some-id')],
        [
            ...noOptions,
            ...limitPaginationOptions,
            ...offsetPaginationOptions,
            ...descPaginationOptions,
            ...chunkSizePaginationOptions,
        ],
    );
    test.each(testCases as any)('$testName', async function handler({
        resourceClient,
        userDefinedOptions,
        expectedItems,
    }: any) {
        const mockedPlatformLogic = async (request: any): Promise<any> => {
            // Simulated platform logic for pagination.
            // There are 2500 items in the collection.
            // Items are simple objects with incrementing attributes for easy verification.
            const totalItems = 2500;

            const offset = request.params.offset ? request.params.offset : 0;
            const limit = request.params.limit ? request.params.limit : 0;
            const desc = request.params.desc ? request.params.desc : false;

            const items = range(desc ? totalItems : 0, desc ? 0 : totalItems);

            if (offset < 0 || limit < 0) {
                throw new Error('Offset and limit must be non-negative');
            }

            const lowerIndex = Math.min(offset, totalItems);
            const upperIndex = Math.min(offset + (limit || totalItems), totalItems);
            const returnedItemsCount = Math.min(upperIndex - lowerIndex, maxItemsPerPage);

            return {
                data: items.slice(lowerIndex, Math.min(upperIndex, lowerIndex + maxItemsPerPage)),
                // Only mock pagination related headers
                headers: {
                    'x-apify-pagination-total': totalItems,
                    'x-apify-pagination-offset': offset,
                    'x-apify-pagination-count': returnedItemsCount,
                    'x-apify-pagination-limit': returnedItemsCount,
                    'x-apify-pagination-desc': desc,
                },
            };
        };

        const mockedClient = vi.spyOn(client.httpClient, 'call').mockImplementation(mockedPlatformLogic as any);

        try {
            const items = [];
            for await (const page of resourceClient.listItems(userDefinedOptions)) {
                items.push(page);
            }
            expect(items).toEqual(expectedItems);
            expect(mockedClient).toHaveBeenCalledTimes(
                expectedOffsetRequestCount(
                    expectedItems.length,
                    { chunkSize: 1000, ...userDefinedOptions },
                    maxItemsPerPage,
                ),
            );
        } finally {
            mockedClient.mockRestore();
        }
    } as any);

    // Mimics the API on a dataset whose rows are reshaped before they are returned: `offset` and `limit` pick the
    // scanned window over all rows first, `transform` (a filter, an `unwind`) then decides what gets returned, and
    // `x-apify-pagination-count` still reports the whole window.
    const mockTransformedDataset = (totalRows: number, transform: (rows: ReturnType<typeof range>) => unknown[]) =>
        vi.spyOn(client.httpClient, 'call').mockImplementation((async (request: any) => {
            const offset = request.params.offset ?? 0;
            const scanned = range(offset, Math.min(offset + (request.params.limit || totalRows), totalRows));

            return {
                data: transform(scanned),
                headers: {
                    'x-apify-pagination-total': String(totalRows),
                    'x-apify-pagination-offset': String(offset),
                    'x-apify-pagination-count': String(scanned.length),
                    'x-apify-pagination-limit': String(request.params.limit),
                    'x-apify-pagination-desc': 'false',
                },
            };
        }) as any);

    test('iteration bounds the first request even if the loop stops after one item', async () => {
        const mockedClient = mockTransformedDataset(2500, (rows) => rows);
        try {
            for await (const item of client.dataset('some-id').listItems()) {
                expect(item.id).toBe('0');
                break;
            }
            expect(mockedClient).toHaveBeenCalledTimes(1);
            expect(mockedClient.mock.calls[0][0].params).toMatchObject({ limit: 1000 });
        } finally {
            mockedClient.mockRestore();
        }
    });

    test('await still gets a single uncapped page and reuses it across reads', async () => {
        const mockedClient = mockTransformedDataset(2500, (rows) => rows);
        try {
            const listing = client.dataset('some-id').listItems();
            const page = await listing;
            expect(page.items).toHaveLength(2500);
            expect(await listing).toBe(page);
            expect(mockedClient).toHaveBeenCalledTimes(1);
        } finally {
            mockedClient.mockRestore();
        }
    });

    test('awaited errors are shared by catch and finally', async () => {
        const error = new Error('request failed');
        const mockedClient = vi.spyOn(client.httpClient, 'call').mockRejectedValue(error);
        try {
            const listing = client.dataset('some-id').listItems();
            const done = vi.fn();
            expect(mockedClient).not.toHaveBeenCalled();
            expect(await listing.catch((reason: unknown) => reason)).toBe(error);
            await expect(listing.finally(done)).rejects.toBe(error);
            expect(done).toHaveBeenCalledTimes(1);
            expect(mockedClient).toHaveBeenCalledTimes(1);
        } finally {
            mockedClient.mockRestore();
        }
    });

    test.each([
        { options: { limit: 1100 }, firstPage: 1100, limits: [1000, 100, 1100] },
        { options: { limit: 1500, chunkSize: 1200 }, firstPage: 1200, limits: [1200, 300] },
    ])(
        'iteration and await share a request only for the same page size: $options',
        async ({ options, firstPage, limits }) => {
            const mockedClient = mockTransformedDataset(2500, (rows) => rows);
            try {
                const listing = client.dataset('some-id').listItems(options);
                const items = [];
                for await (const item of listing) items.push(item);
                expect(items).toEqual(range(0, options.limit));
                expect((await listing).items).toHaveLength(firstPage);
                expect(mockedClient.mock.calls.map(([request]) => request.params?.limit)).toEqual(limits);
            } finally {
                mockedClient.mockRestore();
            }
        },
    );

    test('continues past a page whose items were all filtered out', async () => {
        // The first chunk scans 1000 rows and returns none of them; the items behind it must still be yielded.
        const mockedClient = mockTransformedDataset(2000, (rows) => rows.filter(({ id }) => Number(id) >= 1000));

        try {
            const items = [];
            for await (const item of client.dataset('some-id').listItems({ clean: true, chunkSize: 1000 })) {
                items.push(item);
            }
            expect(items).toEqual(range(1000, 2000));
            expect(mockedClient.mock.calls.map(([request]: any) => request.params.offset)).toEqual([
                undefined,
                1000,
                2000,
            ]);
        } finally {
            mockedClient.mockRestore();
        }
    });

    test('advances the offset by the rows scanned rather than the items returned', async () => {
        // Every chunk of two rows returns one. Advancing by `items.length` would make the next page re-scan, and
        // re-yield, a row the previous page already returned.
        const mockedClient = mockTransformedDataset(4, (rows) => rows.filter(({ id }) => Number(id) % 2 === 0));

        try {
            const items = [];
            for await (const item of client.dataset('some-id').listItems({ clean: true, chunkSize: 2 })) {
                items.push(item);
            }
            expect(items).toEqual([...range(0, 1), ...range(2, 3)]);
            expect(mockedClient.mock.calls.map(([request]: any) => request.params.offset)).toEqual([undefined, 2, 4]);
        } finally {
            mockedClient.mockRestore();
        }
    });

    test('advances the offset by the rows scanned when unwind returns more items than rows', async () => {
        // Every row unwinds into three items. Advancing by `items.length` would push the offset past rows the next
        // page has not scanned yet, and skip them.
        const unwind = (rows: ReturnType<typeof range>) =>
            rows.flatMap((row) => ['a', 'b', 'c'].map((part) => ({ ...row, part })));
        const mockedClient = mockTransformedDataset(4, unwind);

        try {
            const items = [];
            for await (const item of client.dataset('some-id').listItems({ unwind: ['parts'], chunkSize: 2 })) {
                items.push(item);
            }
            expect(items).toEqual(unwind(range(0, 4)));
            expect(mockedClient.mock.calls.map(([request]: any) => request.params.offset)).toEqual([undefined, 2, 4]);
        } finally {
            mockedClient.mockRestore();
        }
    });

    test('keeps paging past the first page total when the dataset grows during iteration', async () => {
        // The dataset holds 2 rows when the first page is read and 4 from then on.
        const mockedClient = vi.spyOn(client.httpClient, 'call').mockImplementation((async (request: any) => {
            const totalRows = mockedClient.mock.calls.length > 1 ? 4 : 2;
            const offset = request.params.offset ?? 0;
            const rows = range(offset, Math.min(offset + request.params.limit, totalRows));
            return {
                data: rows,
                headers: {
                    'x-apify-pagination-total': String(totalRows),
                    'x-apify-pagination-count': String(rows.length),
                },
            };
        }) as any);

        try {
            const items = [];
            for await (const item of client.dataset('some-id').listItems({ chunkSize: 2 })) {
                items.push(item);
            }
            expect(items).toEqual(range(0, 4));
            expect(mockedClient.mock.calls.map(([request]: any) => request.params.offset)).toEqual([undefined, 2, 4]);
        } finally {
            mockedClient.mockRestore();
        }
    });

    test('advances by the items returned when x-apify-pagination-count lags behind them', async () => {
        // Right after a push the header can count fewer rows than the page returns, down to none.
        const mockedClient = vi.spyOn(client.httpClient, 'call').mockImplementation((async (request: any) => {
            const offset = request.params.offset ?? 0;
            const rows = range(offset, Math.min(offset + request.params.limit, 4));
            return {
                data: rows,
                headers: { 'x-apify-pagination-total': '4', 'x-apify-pagination-count': '0' },
            };
        }) as any);

        try {
            const items = [];
            for await (const item of client.dataset('some-id').listItems({ chunkSize: 2 })) {
                items.push(item);
            }
            expect(items).toEqual(range(0, 4));
            expect(mockedClient.mock.calls.map(([request]: any) => request.params.offset)).toEqual([undefined, 2, 4]);
        } finally {
            mockedClient.mockRestore();
        }
    });

    test('advances by the items returned when the response has no x-apify-pagination-count header', async () => {
        // A proxy or a mock can strip the header; the iterator must not read its absence as an empty page.
        const mockedClient = vi.spyOn(client.httpClient, 'call').mockImplementation((async (request: any) => {
            const offset = request.params.offset ?? 0;
            return {
                data: range(offset, Math.min(offset + request.params.limit, 4)),
                headers: { 'x-apify-pagination-total': '4' },
            };
        }) as any);

        try {
            const items = [];
            for await (const item of client.dataset('some-id').listItems({ chunkSize: 2 })) {
                items.push(item);
            }
            expect(items).toEqual(range(0, 4));
        } finally {
            mockedClient.mockRestore();
        }
    });
});

describe('KeyValueStoreClient.listKeys as async iterable', () => {
    const client = new ApifyClient();
    const maxItemsPerPage = 1000;

    const exclusiveStartKeyPaginationOptions = [
        {
            testName: 'exclusiveStartKey',
            userDefinedOptions: { exclusiveStartKey: '1000' },
            expectedItems: range(1001, 2500),
        },
    ];

    const testCases = generateTestCases(
        [client.keyValueStore('some-id')],
        [...limitPaginationOptions, ...limitChunkSizePaginationOptions, ...exclusiveStartKeyPaginationOptions],
    );
    test.each(testCases as any)('$testName', async function handler({
        resourceClient,
        userDefinedOptions,
        expectedItems,
    }: any) {
        const mockedPlatformLogic = async (request: any): Promise<any> => {
            // Simulated platform logic for pagination.
            // There are 2500 items in the collection.
            // Items are simple objects with incrementing attributes for easy verification.
            const totalItems = 2500;

            const exclusiveStartKey = request.params.exclusiveStartKey ? request.params.exclusiveStartKey : null;
            const limit = request.params.limit ? request.params.limit : 0;

            if (limit < 0) {
                throw new Error('Limit must be non-negative');
            }

            const lowerIndex = Math.min(
                request.params.exclusiveStartKey ? Number(request.params.exclusiveStartKey) + 1 : 0,
                totalItems,
            );
            const upperIndex = Math.min(lowerIndex + (limit || totalItems), totalItems, lowerIndex + maxItemsPerPage);
            const items = range(lowerIndex, upperIndex);

            return {
                data: {
                    data: {
                        items,
                        count: items.length,
                        limit: limit || maxItemsPerPage,
                        exclusiveStartKey,
                        isTruncated: false,
                        nextExclusiveStartKey: upperIndex < totalItems ? upperIndex - 1 : null,
                    },
                },
            };
        };

        const mockedClient = vi.spyOn(client.httpClient, 'call').mockImplementation(mockedPlatformLogic as any);

        try {
            const items = [];
            for await (const page of resourceClient.listKeys(userDefinedOptions)) {
                items.push(page);
            }
            expect(items).toEqual(expectedItems);
            expect(mockedClient).toHaveBeenCalledTimes(
                expectedRequestCount(expectedItems.length, userDefinedOptions.chunkSize, maxItemsPerPage),
            );
        } finally {
            mockedClient.mockRestore();
        }
    } as any);

    test('stops when the API omits nextExclusiveStartKey instead of sending null', async () => {
        // An omitted key would leave `exclusiveStartKey` undefined on the next request, so the listing
        // would restart from the first page and iterate forever. The mock refuses a second page rather
        // than answering one, so a regression reports that instead of running the worker out of memory.
        const mockedClient = vi.spyOn(client.httpClient, 'call').mockImplementation((async () => {
            if (mockedClient.mock.calls.length > 1) throw new Error('listKeys asked for a page it should not need');

            return { data: { data: { items: range(0, 3), count: 3, limit: maxItemsPerPage, isTruncated: false } } };
        }) as any);

        try {
            const items = [];
            for await (const item of client.keyValueStore('some-id').listKeys()) {
                items.push(item);
            }
            expect(items).toEqual(range(0, 3));
            expect(mockedClient).toHaveBeenCalledTimes(1);
        } finally {
            mockedClient.mockRestore();
        }
    });
});

describe('RequestQueueClient.listKeys as async iterable', () => {
    const client = new ApifyClient();
    const maxItemsPerPage = 10000;

    const cursorPaginationOptions = [
        {
            testName: 'cursor',
            userDefinedOptions: { cursor: 'cursor:1000' },
            expectedItems: range(1000, 2500),
        },
    ];

    const testCases = generateTestCases(
        [client.requestQueue('some-id')],
        [...limitPaginationOptions, ...limitChunkSizePaginationOptions, ...cursorPaginationOptions],
    );
    test.each(testCases as any)('$testName', async function handler({
        resourceClient,
        userDefinedOptions,
        expectedItems,
    }: any) {
        const totalItems = 2500;
        const mockedPlatformLogic = async (request: any): Promise<any> => {
            // Simulated platform logic for pagination.
            // There are 2500 items in the collection.
            // Items are simple objects with incrementing attributes for easy verification.

            const limit = request.params.limit ? request.params.limit : 0;

            if (limit < 0) {
                throw new Error('Limit must be non-negative');
            }

            let effectiveStartIndex = 0;
            if (request.params.cursor) {
                effectiveStartIndex = Number(request.params.cursor.split(':')[1]);
            }

            const lowerIndex = Math.min(effectiveStartIndex, totalItems);
            const upperIndex = Math.min(lowerIndex + (limit || totalItems), totalItems, lowerIndex + maxItemsPerPage);
            const items = range(lowerIndex, upperIndex);

            return {
                data: {
                    data: {
                        items,
                        count: items.length,
                        limit: limit || maxItemsPerPage,
                        cursor: request.params.cursor,
                        nextCursor: upperIndex < totalItems ? `cursor:${upperIndex}` : undefined,
                    },
                },
            };
        };

        const mockedClient = vi.spyOn(client.httpClient, 'call').mockImplementation(mockedPlatformLogic as any);

        try {
            const items = [];
            for await (const page of resourceClient.listRequests(userDefinedOptions)) {
                items.push(page);
            }

            expect(items).toEqual(expectedItems);
            expect(mockedClient).toHaveBeenCalledTimes(
                expectedRequestCount(expectedItems.length, userDefinedOptions.chunkSize, maxItemsPerPage),
            );
        } finally {
            mockedClient.mockRestore();
        }
    } as any);
});

test('chunkSize sizes each request without being sent as a query parameter', async () => {
    const client = new ApifyClient();
    const totalItems = 250;
    const seenParams: Record<string, any>[] = [];

    const mockedClient = vi.spyOn(client.httpClient, 'call').mockImplementation((async (request: any) => {
        seenParams.push(request.params);

        const offset = request.params.offset ?? 0;
        const upperIndex = Math.min(offset + (request.params.limit || totalItems), totalItems);

        return {
            data: {
                data: {
                    total: totalItems,
                    count: upperIndex - offset,
                    offset,
                    limit: upperIndex - offset,
                    desc: false,
                    items: range(offset, upperIndex),
                },
            },
        };
    }) as any);

    try {
        const items = [];
        for await (const item of client.actors().list({ chunkSize: 100 })) {
            items.push(item);
        }

        expect(items).toEqual(range(0, totalItems));
        // Every request asks for 100 items, the last one finding none left - so `chunkSize` did size them.
        expect(seenParams.map((params) => params.limit)).toEqual([100, 100, 100, 100]);
        // It drives client-side iteration only, though, so the API must never see it.
        for (const params of seenParams) {
            expect(params).not.toHaveProperty('chunkSize');
        }
    } finally {
        mockedClient.mockRestore();
    }
});

test.each([
    {
        name: 'listKeys',
        list: (client: ApifyClient, options: { limit?: number; chunkSize: number }) =>
            client.keyValueStore('some-id').listKeys(options),
        page: (items: ReturnType<typeof range>, upperIndex: number, totalItems: number) => ({
            items,
            count: items.length,
            isTruncated: upperIndex < totalItems,
            nextExclusiveStartKey: upperIndex < totalItems ? String(upperIndex - 1) : null,
        }),
        startIndex: (params: Record<string, any>) =>
            params.exclusiveStartKey === undefined ? 0 : Number(params.exclusiveStartKey) + 1,
    },
    {
        name: 'listRequests',
        list: (client: ApifyClient, options: { limit?: number; chunkSize: number }) =>
            client.requestQueue('some-id').listRequests(options),
        // The RQ API returns a cursor whenever the page is full, even when no requests follow it.
        page: (items: ReturnType<typeof range>, upperIndex: number, _totalItems: number, limit: number) => ({
            items,
            count: items.length,
            nextCursor: items.length === limit ? `cursor:${upperIndex}` : undefined,
        }),
        startIndex: (params: Record<string, any>) =>
            params.cursor === undefined ? 0 : Number(params.cursor.split(':')[1]),
    },
])(
    '$name() chunkSize sizes each request without being sent as a query parameter',
    async ({ list, page, startIndex }) => {
        const client = new ApifyClient();
        const totalItems = 250;
        const seenParams: Record<string, any>[] = [];

        const mockedClient = vi.spyOn(client.httpClient, 'call').mockImplementation((async (request: any) => {
            seenParams.push(request.params);

            const lowerIndex = Math.min(startIndex(request.params), totalItems);
            const upperIndex = Math.min(lowerIndex + (request.params.limit || totalItems), totalItems);

            return {
                data: { data: page(range(lowerIndex, upperIndex), upperIndex, totalItems, request.params.limit) },
            };
        }) as any);

        try {
            const items = [];
            for await (const item of list(client, { chunkSize: 100 })) {
                items.push(item);
            }
            expect(items).toEqual(range(0, totalItems));
            expect(seenParams.map((params) => params.limit)).toEqual([100, 100, 100]);

            const limitedItems = [];
            for await (const item of list(client, { limit: 230, chunkSize: 100 })) {
                limitedItems.push(item);
            }
            expect(limitedItems).toEqual(range(0, 230));
            // The last request asks only for what is left of `limit`.
            expect(seenParams.slice(3).map((params) => params.limit)).toEqual([100, 100, 30]);

            expect(seenParams.some((params) => 'chunkSize' in params)).toBe(false);
        } finally {
            mockedClient.mockRestore();
        }
    },
);
