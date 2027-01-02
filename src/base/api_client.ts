import type { ApifyClient } from '../apify_client.js';
import type { HttpClient } from '../http_clients/index.js';
import type { PaginatedResponse, PaginationOptions } from '../utils.js';
import { DEFAULT_ITERATE_CHUNK_SIZE, minForLimitParam, toPath, toPathSegment } from '../utils.js';

/** @private */
export interface ApiClientOptions {
    baseUrl: string;
    publicBaseUrl: string;
    resourcePath: string;
    apifyClient: ApifyClient;
    httpClient: HttpClient;
    id?: string;
    params?: Record<string, unknown>;
}

export interface ApiClientOptionsWithOptionalResourcePath extends Omit<ApiClientOptions, 'resourcePath'> {
    resourcePath?: string;
}

export type ApiClientSubResourceOptions = Omit<ApiClientOptions, 'resourcePath'>;

/** @private */
export abstract class ApiClient {
    id?: string;

    safeId?: string;

    baseUrl: string;

    /**
     * @since Added in 2.17.0
     */
    publicBaseUrl: string;

    resourcePath: string;

    url: string;

    apifyClient: ApifyClient;

    httpClient: HttpClient;

    params?: Record<string, unknown>;

    constructor(options: ApiClientOptions) {
        const { baseUrl, publicBaseUrl, apifyClient, httpClient, resourcePath, id, params = {} } = options;

        this.id = id;
        this.safeId = id && this.toSafeId(id);
        this.baseUrl = baseUrl;
        this.publicBaseUrl = publicBaseUrl;
        this.resourcePath = resourcePath;
        this.url = id ? `${baseUrl}/${resourcePath}/${toPathSegment(this.safeId!)}` : `${baseUrl}/${resourcePath}`;
        this.apifyClient = apifyClient;
        this.httpClient = httpClient;
        this.params = params;
    }

    protected subResourceOptions<T>(moreOptions?: T): BaseOptions & T {
        const baseOptions: BaseOptions = {
            baseUrl: this.buildUrl(),
            publicBaseUrl: this.publicBaseUrl,
            apifyClient: this.apifyClient,
            httpClient: this.httpClient,
            params: this.buildParams(),
        };
        return { ...baseOptions, ...moreOptions } as BaseOptions & T;
    }

    protected buildUrl(path?: string | string[]): string {
        return path ? `${this.url}/${toPath(path)}` : this.url;
    }

    protected buildPublicUrl(path?: string | string[]): string {
        const url = this.id
            ? `${this.publicBaseUrl}/${this.resourcePath}/${toPathSegment(this.safeId!)}`
            : `${this.publicBaseUrl}/${this.resourcePath}`;
        return path ? `${url}/${toPath(path)}` : url;
    }

    protected buildParams<T>(endpointParams?: T): Record<string, unknown> {
        return { ...this.params, ...endpointParams };
    }

    protected toSafeId(id: string): string {
        return id.replaceAll('/', '~');
    }

    /**
     * Returns async iterator to iterate through all items and Promise that can be awaited to get first page of results.
     */
    protected listPaginatedFromCallback<T extends PaginationOptions, Data, R extends PaginatedResponse<Data>>(
        getPaginatedList: (options?: T) => Promise<R>,
        options: T = {} as T,
    ): AsyncIterable<Data> & Promise<R> {
        // `chunkSize` only sizes this loop's requests; it is not an API parameter, so it must not reach
        // `buildParams()` and the query string. The same goes for `timeoutSecs` and `signal`, which callers take out
        // before calling this, since they also apply to every page request.
        const { chunkSize, ...listOptions } = options;

        const pageLimit = minForLimitParam(options.limit, chunkSize);
        const iterationSize = chunkSize ?? DEFAULT_ITERATE_CHUNK_SIZE;
        const firstPageLimit = minForLimitParam(options.limit, iterationSize);

        // Only iteration gets the default chunk size. Start the shared request immediately when both
        // modes ask for the same page, otherwise defer the potentially unbounded request until awaited.
        const fetchPage = async (limit: number | undefined) => getPaginatedList({ ...listOptions, limit } as T);
        const sharedPage = pageLimit === firstPageLimit ? fetchPage(pageLimit) : undefined;
        let iterationPage = sharedPage;

        // A page of dataset items can return more or fewer items than the rows it scanned (see `PaginatedList.count`).
        // The next offset and the stop condition follow the scanned rows: advancing by `items.length` would re-scan
        // rows after a filter dropped some and skip rows after `unwind` multiplied them, and stopping at an empty page
        // would end the iteration in front of rows a filter hid. The step is the larger of `count` and `items.length`,
        // capped at the rows the request asked for, which keeps an unwound page from advancing past rows the next
        // request would then never read.
        const scannedRows = (page: R, requestedLimit: number | undefined): number => {
            const scanned = Math.max((page as { count?: number }).count ?? 0, page.items.length);
            return requestedLimit ? Math.min(scanned, requestedLimit) : scanned;
        };

        // `total` is not consulted, as it changes when the listed resource grows during the iteration.
        async function* asyncGenerator() {
            let currentPage = await (iterationPage ??= fetchPage(firstPageLimit));
            yield* currentPage.items;
            let pageScanned = scannedRows(currentPage, firstPageLimit);
            let currentOffset = (options.offset ?? 0) + pageScanned;
            let remainingItems = options.limit ? options.limit - pageScanned : undefined;

            while (
                pageScanned > 0 && // Continue only if the last page scanned some rows.
                (remainingItems === undefined || remainingItems > 0)
            ) {
                const requestedLimit = minForLimitParam(remainingItems, iterationSize);
                const newOptions = {
                    ...listOptions,
                    limit: requestedLimit,
                    offset: currentOffset,
                } as T;
                currentPage = await getPaginatedList(newOptions);
                yield* currentPage.items;
                pageScanned = scannedRows(currentPage, requestedLimit);
                currentOffset += pageScanned;
                if (remainingItems !== undefined) remainingItems -= pageScanned;
            }
        }

        if (sharedPage) return Object.assign(sharedPage, { [Symbol.asyncIterator]: asyncGenerator });

        let page: Promise<R> | undefined;
        const getPage = async () => (page ??= fetchPage(pageLimit));
        return {
            [Symbol.asyncIterator]: asyncGenerator,
            [Symbol.toStringTag]: 'Promise',
            then: async (onFulfilled, onRejected) => getPage().then(onFulfilled, onRejected),
            catch: async (onRejected) => getPage().catch(onRejected),
            finally: async (onFinally) => getPage().finally(onFinally),
        };
    }
}

export interface BaseOptions {
    baseUrl: string;
    publicBaseUrl: string;
    apifyClient: ApifyClient;
    httpClient: HttpClient;
    params: Record<string, unknown>;
}
