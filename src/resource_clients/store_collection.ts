import { z } from 'zod';

import type { ApiClientSubResourceOptions } from '../base/api_client.js';
import { ResourceCollectionClient } from '../base/resource_collection_client.js';
import type { StoreActor } from '../models.js';
import type { TimeoutOptions } from '../timeouts.js';
import type { PaginatedIterator, PaginatedList, PaginationOptions } from '../utils.js';
import * as schemas from '../schemas.js';
import { timeoutOptionsShape } from '../timeouts.js';
import { paginationOptionsShape, parseArgument } from '../utils.js';

export type { CurrentPricingInfo, StoreActor } from '../models.js';

const filterOptionsShape = {
    category: z.string().optional(),
    username: z.string().optional(),
    pricingModel: z.string().optional(),
    includeUnrunnableActors: z.boolean().optional(),
};

const listOptionsSchema = z.strictObject({
    ...paginationOptionsShape,
    sortBy: z.string().optional(),
    ...filterOptionsShape,
    ...timeoutOptionsShape,
});

// The API answers an empty `search` with the Store listing, so an empty query is not a search.
const searchQuerySchema = z.string().min(1);

const searchOptionsSchema = z.strictObject({
    limit: z.number().positive().optional(),
    ...filterOptionsShape,
    ...timeoutOptionsShape,
});

/**
 * Client for browsing and searching Actors in the Apify Store.
 *
 * The Apify Store contains publicly available Actors that can be used by anyone. The API serves it in two ways,
 * and this client has one method for each:
 *
 * - {@link StoreCollectionClient.list} browses the whole Store in Store order, page by page.
 * - {@link StoreCollectionClient.search} returns the Actors that match a query best, as a single page.
 *
 * @example
 * ```javascript
 * const client = new ApifyClient();
 * const storeClient = client.store();
 *
 * // Go through every Actor published by one user
 * for await (const actor of storeClient.list({ username: 'apify' })) {
 *     console.log(actor.name);
 * }
 *
 * // Find the Actors that match a query best
 * const { items } = await storeClient.search('web scraper');
 * ```
 *
 * @see https://docs.apify.com/platform/actors/publishing
 * @since Added in 2.7.2
 */
export class StoreCollectionClient extends ResourceCollectionClient {
    /**
     * @hidden
     */
    constructor(options: ApiClientSubResourceOptions) {
        super({
            resourcePath: 'store',
            ...options,
        });
    }

    /**
     * Lists Actors from the Apify Store, ordered by their position in the Store.
     *
     * To find Actors by a text query, use {@link StoreCollectionClient.search} instead.
     *
     * Awaiting the return value (as you would with a Promise) will result in a single API call. The amount of fetched
     * items in a single API call is limited.
     * ```javascript
     * const paginatedList = await client.list(options);
     * ```
     *
     * Asynchronous iteration is also supported. This will fetch additional pages if needed until all items are
     * retrieved.
     *
     * ```javascript
     * for await (const singleItem of client.list(options)) {...}
     * ```
     *
     * @param options - Filtering and pagination options.
     * @param options.timeoutSecs - Timeout for each API request. Default is `'medium'`.
     * @returns A paginated iterator of store Actors.
     * @see https://docs.apify.com/api/v2/store-get
     */
    list(options: StoreCollectionListOptions = {}): PaginatedIterator<StoreActor> {
        const parsed = parseArgument(options, listOptionsSchema, 'StoreCollectionListOptions');

        return this.listResourcesPaginated(schemas.ListOfStoreActors(), parsed, 'medium');
    }

    /**
     * Searches the Apify Store and returns the Actors that match the query best, ordered by relevance.
     *
     * The API answers a search with a single page of at most 100 Actors. There is no next page and no way to skip
     * results, and the API does not report how many Actors match the query in total. A result holding as many
     * Actors as {@link StoreCollectionSearchResult.limit} can therefore be cut off: narrow it down with a more
     * specific query or with the `category`, `username` and `pricingModel` options. To go through the whole Store,
     * use {@link StoreCollectionClient.list}.
     *
     * ```javascript
     * const { items } = await client.store().search('instagram posts', { limit: 10 });
     * ```
     *
     * @param query - Text to search for. It can't be an empty string.
     * @param options - Filtering options and the number of results.
     * @param options.timeoutSecs - Timeout for the API request. Default is `'medium'`.
     * @returns The matching Actors, best match first.
     * @see https://docs.apify.com/api/v2/store-get
     */
    async search(query: string, options: StoreCollectionSearchOptions = {}): Promise<StoreCollectionSearchResult> {
        parseArgument(query, searchQuerySchema);
        const parsed = parseArgument(options, searchOptionsSchema, 'StoreCollectionSearchOptions');
        const { timeoutSecs = 'medium', signal, ...params } = parsed;

        const page = await this.listResources<object, PaginatedList<StoreActor>>(
            schemas.ListOfStoreActors(),
            { search: query, ...params },
            timeoutSecs,
            signal,
        );

        // The response has the shape of a listing page, but a search fills its `total` with the number of Actors
        // returned and its `offset` with zero, whatever the query matches. They are left out, as they would read
        // as the number of matches and a position to continue from.
        return { items: page.items, limit: page.limit };
    }
}

/**
 * Filters shared by {@link StoreCollectionClient.list} and {@link StoreCollectionClient.search}.
 */
export interface StoreCollectionFilterOptions {
    /**
     * One or more category IDs, separated by commas and case-insensitive. An Actor has to be in all of them.
     * The API rejects an unknown category.
     */
    category?: string;
    /** Username of the Actor's owner. */
    username?: string;
    /** Pricing model of the Actor: `FREE`, `PRICE_PER_DATASET_ITEM` or `PAY_PER_EVENT`. */
    pricingModel?: string;
    /**
     * By default, the API leaves out Actors that are not safe to run automatically, such as Actors of developers
     * who have not verified their identity. If true, those Actors are included as well.
     * @since Added in 2.23.0
     */
    includeUnrunnableActors?: boolean;
}

/**
 * @since Added in 2.7.2
 */
export interface StoreCollectionListOptions extends StoreCollectionFilterOptions, PaginationOptions, TimeoutOptions {
    /**
     * @deprecated The API ignores this option and returns the Actors in Store order. Sort the results on the client
     * if you need a different order.
     */
    sortBy?: string;
}

/**
 * Options of {@link StoreCollectionClient.search}. There is no `offset`, as the API ignores it for a search.
 */
export interface StoreCollectionSearchOptions extends StoreCollectionFilterOptions, TimeoutOptions {
    /**
     * Maximum number of Actors to return. The API returns at most 100 Actors for a search, which is also the
     * default, and reduces a larger value to 100.
     */
    limit?: number;
}

/**
 * The single page of results that {@link StoreCollectionClient.search} resolves to.
 */
export interface StoreCollectionSearchResult {
    /** The Actors matching the query, best match first. */
    items: StoreActor[];
    /**
     * The maximum number of Actors the API allowed in this result: the requested `limit`, or the API's maximum
     * when no limit or a larger one was requested. With `items.length` equal to it, more Actors may match the
     * query than were returned.
     */
    limit: number;
}
