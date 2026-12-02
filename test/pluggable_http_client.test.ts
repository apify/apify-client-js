import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';

import type { ApifyRequestConfig, ApifyResponse, HttpRequest, HttpResponse } from 'apify-client';
import {
    ApifyClient,
    ArgumentValidationError,
    FetchHttpClient,
    HttpClient,
    InvalidResponseBodyError,
    NotFoundError,
    ServerError,
} from 'apify-client';
import { AxiosHttpClient } from 'apify-client/axios';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { usesAxios } from './_helper.js';

/** The built-in transports, for the tests that hold for both of them. */
const builtInClients = [
    { name: 'FetchHttpClient', Client: FetchHttpClient },
    { name: 'AxiosHttpClient', Client: AxiosHttpClient },
];

/** A custom client that replaces `call()` entirely and records what the resource clients hand it. */
class FakeHttpClient extends HttpClient {
    calls: ApifyRequestConfig[] = [];

    override async call<T>(config: ApifyRequestConfig): Promise<ApifyResponse<T>> {
        this.calls.push(config);
        return { status: 200, headers: { 'content-type': 'text/plain' }, data: 'hello' as T, config };
    }
}

/** A hooks-only client: implements `sendRequest()` over `node:http` and inherits the shared pipeline. */
class NodeHttpClient extends HttpClient {
    override async sendRequest(request: HttpRequest): Promise<HttpResponse> {
        return new Promise((resolve, reject) => {
            const options = { method: request.method, headers: request.headers, timeout: request.timeoutMillis };
            const req = http.request(request.url, options, (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () =>
                    resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }),
                );
                res.on('error', reject);
            });
            req.on('error', reject);
            req.on('timeout', () =>
                req.destroy(Object.assign(new Error('Request timed out'), { name: 'TimeoutError' })),
            );
            req.end(request.body as string | Buffer | undefined);
        });
    }

    override isRetryableTransportError(error: unknown): boolean {
        return error instanceof Error && 'code' in error && error.code === 'ECONNRESET';
    }
}

/** A client that classifies every transport error as retryable, to exercise the retry loop with mocked transports. */
class RetryingHttpClient extends NodeHttpClient {
    override isRetryableTransportError(): boolean {
        return true;
    }
}

const okResponse = (body: unknown = { data: { id: 'abc' } }) => ({
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(body)),
});

/** A blob whose read fails with `error`, as a file blob does when the file changes on disk. */
const failingBlob = (error: Error) =>
    new (class extends Blob {
        override stream() {
            return new ReadableStream<Uint8Array<ArrayBuffer>>({ pull: (controller) => controller.error(error) });
        }
    })(['x']);

describe('pluggable HTTP client', () => {
    let baseUrl: string;
    let server: http.Server;
    /** Requests the test server received, oldest first. */
    let received: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
    /** How many more requests to `/flaky`, `/broken-json` and `/broken-error` fail before they succeed. */
    let failuresLeft = 0;
    /** Called once a request to `/stalled`, which the server never answers, has arrived. */
    let onStalled: (() => void) | undefined;

    beforeAll(async () => {
        server = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (chunk: Buffer) => chunks.push(chunk));
            req.on('end', () => {
                const body = Buffer.concat(chunks).toString('utf8');
                received.push({ method: req.method!, url: req.url!, headers: req.headers, body });
                const path = req.url!.split('?')[0];
                const json = (status: number, payload: unknown) => {
                    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify(payload));
                };

                if (path === '/flaky' && failuresLeft-- > 0) {
                    json(500, { error: { type: 'internal-error', message: 'Server exploded.' } });
                } else if (path === '/broken-json' && failuresLeft-- > 0) {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end('{"data": ');
                } else if (path === '/broken-error' && failuresLeft-- > 0) {
                    // A gateway's HTML page mislabelled as JSON, so parsing the body fails.
                    res.writeHead(502, { 'content-type': 'application/json' });
                    res.end('<html>Bad Gateway</html>');
                } else if (path === '/missing' || path.endsWith('/records/missing')) {
                    json(404, { error: { type: 'record-not-found', message: 'Not there.' } });
                } else if (path === '/binary') {
                    res.writeHead(200, { 'content-type': 'application/octet-stream' });
                    res.end(Buffer.from([1, 2, 3]));
                } else if (path === '/stalled') {
                    onStalled?.();
                } else {
                    json(200, { data: { method: req.method, url: req.url, headers: req.headers, body } });
                }
            });
        });
        await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
        await new Promise<void>((done) => server.close(() => done()));
    });

    beforeEach(() => {
        received = [];
        failuresLeft = 0;
        onStalled = undefined;
    });

    describe('ApifyClient.withCustomHttpClient()', () => {
        test('uses the given client and exposes its statistics', () => {
            const httpClient = new FakeHttpClient();
            const client = ApifyClient.withCustomHttpClient({ token: 'test_token', httpClient });

            expect(client.httpClient).toBe(httpClient);
            expect(client.stats).toBe(httpClient.stats);
        });

        test('accepts the API URLs alongside the client', () => {
            const client = ApifyClient.withCustomHttpClient({
                baseUrl: 'https://custom.api.example.com/',
                publicBaseUrl: 'https://public.api.example.com',
                httpClient: new FakeHttpClient(),
            });

            expect(client.baseUrl).toBe('https://custom.api.example.com/v2');
            expect(client.publicBaseUrl).toBe('https://public.api.example.com/v2');
        });

        test('rejects a client that does not extend HttpClient', () => {
            const httpClient = { call: async () => ({}) } as unknown as HttpClient;

            expect(() => ApifyClient.withCustomHttpClient({ httpClient })).toThrow(ArgumentValidationError);
            expect(() => ApifyClient.withCustomHttpClient({ httpClient })).not.toThrow('another copy');
        });

        test('says so when the client extends HttpClient from another copy of apify-client', async () => {
            vi.resetModules();
            const otherCopy = await import('apify-client');
            expect(otherCopy.HttpClient).not.toBe(HttpClient);
            class OtherCopyHttpClient extends otherCopy.HttpClient {}

            const call = () =>
                ApifyClient.withCustomHttpClient({ httpClient: new OtherCopyHttpClient() as unknown as HttpClient });

            expect(call).toThrow(ArgumentValidationError);
            expect(call).toThrow('another copy of apify-client');
            expect(() =>
                otherCopy.ApifyClient.withCustomHttpClient({ httpClient: new OtherCopyHttpClient() }),
            ).not.toThrow();
        });

        test('rejects options that configure the default client', () => {
            const call = () =>
                ApifyClient.withCustomHttpClient({ httpClient: new FakeHttpClient(), maxRetries: 3 } as any);

            expect(call).toThrow(ArgumentValidationError);
            expect(call).toThrow('maxRetries');
        });

        test('routes the resource clients through a call()-only client', async () => {
            const httpClient = new FakeHttpClient();
            const client = ApifyClient.withCustomHttpClient({ token: 'test_token', httpClient });

            const record = await client.keyValueStore('my-store').getRecord('my-key');

            expect(record).toEqual({ key: 'my-key', value: 'hello', contentType: 'text/plain' });
            expect(httpClient.calls).toHaveLength(1);
            expect(httpClient.calls[0]).toMatchObject({
                method: 'GET',
                url: 'https://api.apify.com/v2/key-value-stores/my-store/records/my-key',
                params: { attachment: 'true' },
            });
        });

        test('sends the token through a hooks-only client', async () => {
            const client = ApifyClient.withCustomHttpClient({ token: 'outer_token', httpClient: new NodeHttpClient() });

            await client.httpClient.call({ url: `${baseUrl}/echo`, method: 'GET' });

            expect(received[0].headers.authorization).toBe('Bearer outer_token');
        });

        test('keeps the token the client was constructed with', async () => {
            const httpClient = new NodeHttpClient({ token: 'client_token' });
            const client = ApifyClient.withCustomHttpClient({ token: 'outer_token', httpClient });

            await client.httpClient.call({ url: `${baseUrl}/echo`, method: 'GET' });

            expect(received[0].headers.authorization).toBe('Bearer client_token');
        });

        test('does not duplicate a differently cased authorization header', async () => {
            const httpClient = new NodeHttpClient({ headers: { authorization: 'Bearer own_token' } });
            const client = ApifyClient.withCustomHttpClient({ token: 'outer_token', httpClient });

            await client.httpClient.call({ url: `${baseUrl}/echo`, method: 'GET' });

            // Node.js joins repeated request headers with a comma, so a single value proves there was one header.
            expect(received[0].headers.authorization).toBe('Bearer own_token');
        });
    });

    describe('ApifyClient default client', () => {
        test.skipIf(usesAxios)('is a FetchHttpClient created once, on first access', () => {
            const client = new ApifyClient({ token: 'test_token' });

            expect(client.httpClient).toBeInstanceOf(FetchHttpClient);
            expect(client.httpClient).toBe(client.httpClient);
            expect(client.httpClient.stats).toBe(client.stats);
        });

        test('can be swapped through the setter', () => {
            const client = new ApifyClient();
            const httpClient = new FakeHttpClient();

            client.httpClient = httpClient;

            expect(client.httpClient).toBe(httpClient);
            expect(client.stats).toBe(httpClient.stats);
        });

        test('applies the token to a client set through the setter', async () => {
            const client = new ApifyClient({ token: 'outer_token' });

            client.httpClient = new NodeHttpClient();
            await client.httpClient.call({ url: `${baseUrl}/echo`, method: 'GET' });

            expect(received[0].headers.authorization).toBe('Bearer outer_token');
        });

        test('sends the headers option with every request', async () => {
            const client = new ApifyClient({
                token: 'test_token',
                headers: { 'X-Apify-Integration-Platform': 'test' },
            });

            await client.httpClient.call({ url: `${baseUrl}/echo`, method: 'GET' });
            await client.httpClient.call({ url: `${baseUrl}/echo`, method: 'GET' });

            expect(received).toHaveLength(2);
            for (const request of received) {
                expect(request.headers['x-apify-integration-platform']).toBe('test');
                expect(request.headers.authorization).toBe('Bearer test_token');
            }
        });
    });

    describe('HttpClient base', () => {
        test('fails loudly without a transport', async () => {
            class BareHttpClient extends HttpClient {}

            const call = new BareHttpClient().call({ url: 'https://example.com', method: 'GET' });

            await expect(call).rejects.toThrow('Implement sendRequest()');
        });

        test('close() is a no-op by default', async () => {
            await expect(new FakeHttpClient().close()).resolves.toBeUndefined();
        });

        test('recognizes a TimeoutError as a timeout and nothing as retryable', () => {
            const httpClient = new FakeHttpClient();

            expect(httpClient.isTimeoutError(Object.assign(new Error('late'), { name: 'TimeoutError' }))).toBe(true);
            expect(httpClient.isTimeoutError(new Error('late'))).toBe(false);
            expect(
                httpClient.isRetryableTransportError(Object.assign(new Error('reset'), { code: 'ECONNRESET' })),
            ).toBe(false);
        });

        test.each(builtInClients)('$name is an HttpClient', ({ Client }) => {
            expect(new Client()).toBeInstanceOf(HttpClient);
        });

        test.each([
            { name: 'a negative maxRetries', options: { maxRetries: -1 } },
            { name: 'a fractional maxRetries', options: { maxRetries: 1.5 } },
            { name: 'a negative minDelayBetweenRetriesMillis', options: { minDelayBetweenRetriesMillis: -1 } },
            { name: 'a zero timeout tier', options: { timeoutShortSecs: 0 } },
            { name: 'a negative timeout cap', options: { timeoutMaxSecs: -1 } },
        ])('rejects $name like the ApifyClient constructor does', ({ options }) => {
            expect(() => new NodeHttpClient(options)).toThrow(ArgumentValidationError);
            expect(() => new NodeHttpClient(options)).toThrow('HttpClientOptions');
            expect(() => new ApifyClient(options)).toThrow(ArgumentValidationError);
        });
    });

    describe('shared pipeline through a hooks-only client', () => {
        test('retries a server error and sends the default headers every time', async () => {
            failuresLeft = 2;
            const httpClient = new NodeHttpClient({ token: 'hook_token', minDelayBetweenRetriesMillis: 1 });

            const response = await httpClient.call({ url: `${baseUrl}/flaky`, method: 'GET' });

            expect(response.status).toBe(200);
            expect(response.data).toMatchObject({ data: { method: 'GET' } });
            expect(received.map((request) => request.headers.authorization)).toEqual(
                Array(3).fill('Bearer hook_token'),
            );
            expect(received.map((request) => request.headers['user-agent'])).toEqual(
                Array(3).fill(expect.stringMatching(/^ApifyClient\/\d+\.\d+\.\d+ /)),
            );
            expect(httpClient.stats).toMatchObject({ calls: 1, requests: 3 });
        });

        test('throws an ApifyApiError for a non-retryable status after a single attempt', async () => {
            const httpClient = new NodeHttpClient({ token: 'hook_token' });

            const call = httpClient.call({ url: `${baseUrl}/missing`, method: 'GET' });

            await expect(call).rejects.toThrow(NotFoundError);
            await expect(call).rejects.toMatchObject({ statusCode: 404, type: 'record-not-found', httpMethod: 'GET' });
            expect(received).toHaveLength(1);
        });

        test('returns a non-retryable error response after a single attempt with throwOnErrorStatus false', async () => {
            const httpClient = new NodeHttpClient();

            const response = await httpClient.call({
                url: `${baseUrl}/missing`,
                method: 'GET',
                throwOnErrorStatus: false,
            });

            expect(response.status).toBe(404);
            expect(response.data).toEqual({ error: { type: 'record-not-found', message: 'Not there.' } });
            expect(received).toHaveLength(1);
        });

        test('returns the last error response once the retries run out with throwOnErrorStatus false', async () => {
            failuresLeft = 5;
            const httpClient = new NodeHttpClient({ minDelayBetweenRetriesMillis: 1, maxRetries: 2 });

            const response = await httpClient.call({
                url: `${baseUrl}/flaky`,
                method: 'GET',
                throwOnErrorStatus: false,
            });

            expect(response.status).toBe(500);
            expect(received).toHaveLength(3);
        });

        test('returns an error response to a stream request with the body unread', async () => {
            const httpClient = new NodeHttpClient();
            vi.spyOn(httpClient, 'sendRequest').mockResolvedValue({
                status: 404,
                headers: { 'content-type': 'text/plain' },
                body: Readable.from([Buffer.from('Not here')]),
            });

            const response = await httpClient.call({
                url: `${baseUrl}/echo`,
                method: 'GET',
                responseType: 'stream',
                throwOnErrorStatus: false,
            });

            expect(response.data).toBeInstanceOf(ReadableStream);
            expect(await new Response(response.data).text()).toBe('Not here');
        });

        test('retries only the statuses listed in retryStatusCodes', async () => {
            const httpClient = new NodeHttpClient({ minDelayBetweenRetriesMillis: 1 });
            const unavailable = { status: 503, headers: {}, body: Buffer.alloc(0) };
            const sendRequest = vi
                .spyOn(httpClient, 'sendRequest')
                .mockResolvedValueOnce(unavailable)
                .mockResolvedValueOnce(unavailable)
                .mockResolvedValueOnce(okResponse())
                .mockResolvedValueOnce({ status: 500, headers: {}, body: Buffer.alloc(0) });
            const request = { url: `${baseUrl}/echo`, method: 'GET', retryStatusCodes: [503] } as const;

            await expect(httpClient.call(request)).resolves.toMatchObject({ status: 200 });
            expect(sendRequest).toHaveBeenCalledTimes(3);

            await expect(httpClient.call(request)).rejects.toThrow(ServerError);
            expect(sendRequest).toHaveBeenCalledTimes(4);
        });

        test('sends the client authorization in the header chosen by authorizationHeader', async () => {
            const httpClient = new NodeHttpClient({ token: 'hook_token' });
            const request = {
                url: `${baseUrl}/echo`,
                method: 'GET',
                authorizationHeader: 'X-Apify-Authorization',
            } as const;

            await httpClient.call(request);
            await httpClient.call({ ...request, headers: { Authorization: 'Basic own' } });

            expect(received.map(({ headers }) => [headers['x-apify-authorization'], headers.authorization])).toEqual([
                ['Bearer hook_token', undefined],
                ['Bearer hook_token', 'Basic own'],
            ]);
        });

        test('attributes the error to the resource client, not to the transport', async () => {
            // The class name ends in `Client` without ending in `HttpClient`, so only the `#` of the pipeline's
            // private methods keeps its frames from reading as a resource client's.
            class PipelineClient extends NodeHttpClient {}

            const client = ApifyClient.withCustomHttpClient({ baseUrl, httpClient: new PipelineClient() });

            const call = client.keyValueStore('my-store').deleteRecord('missing');

            await expect(call).rejects.toMatchObject({ clientMethod: 'KeyValueStoreClient.deleteRecord' });
        });

        test('attributes the error past a call() override of a client not named after HttpClient', async () => {
            class ImpitClient extends NodeHttpClient {
                override async call<T>(config: ApifyRequestConfig): Promise<ApifyResponse<T>> {
                    // Awaiting keeps this frame on the async stack trace, right above the resource client's.
                    const response = await super.call(config);
                    return response;
                }
            }

            const client = ApifyClient.withCustomHttpClient({ baseUrl, httpClient: new ImpitClient() });

            const call = client.keyValueStore('my-store').deleteRecord('missing');

            await expect(call).rejects.toMatchObject({ clientMethod: 'KeyValueStoreClient.deleteRecord' });
        });

        test('gives up on a transport error the client does not classify as retryable', async () => {
            const httpClient = new NodeHttpClient({ minDelayBetweenRetriesMillis: 1 });
            const sendRequest = vi.spyOn(httpClient, 'sendRequest').mockRejectedValue(new Error('connection lost'));

            await expect(httpClient.call({ url: `${baseUrl}/echo`, method: 'GET' })).rejects.toThrow('connection lost');
            expect(sendRequest).toHaveBeenCalledTimes(1);
        });

        test('retries a transport error the client classifies as retryable', async () => {
            const httpClient = new NodeHttpClient({ minDelayBetweenRetriesMillis: 1 });
            const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
            const sendRequest = vi
                .spyOn(httpClient, 'sendRequest')
                .mockRejectedValueOnce(reset)
                .mockRejectedValueOnce(reset)
                .mockResolvedValueOnce(okResponse());

            const response = await httpClient.call({ url: `${baseUrl}/echo`, method: 'GET' });

            expect(response.data).toEqual({ data: { id: 'abc' } });
            expect(sendRequest).toHaveBeenCalledTimes(3);
        });

        test('grows the timeout with every attempt, capped at timeoutMaxSecs', async () => {
            const httpClient = new RetryingHttpClient({ minDelayBetweenRetriesMillis: 1, timeoutMaxSecs: 5 });
            const sendRequest = vi
                .spyOn(httpClient, 'sendRequest')
                .mockRejectedValueOnce(new Error('nope'))
                .mockRejectedValueOnce(new Error('nope'))
                .mockResolvedValueOnce(okResponse());

            await httpClient.call({ url: `${baseUrl}/echo`, method: 'GET', timeoutSecs: 2 });

            expect(sendRequest.mock.calls.map(([request]) => request.timeoutMillis)).toEqual([2000, 4000, 5000]);
        });

        test("hands the transport undefined instead of a timeout for 'noTimeout'", async () => {
            const httpClient = new NodeHttpClient();
            const sendRequest = vi.spyOn(httpClient, 'sendRequest').mockResolvedValue(okResponse());

            await httpClient.call({ url: `${baseUrl}/echo`, method: 'GET', timeoutSecs: 'noTimeout' });

            expect(sendRequest.mock.calls[0][0]).toHaveProperty('timeoutMillis', undefined);
        });

        test('stops retrying a timeout when the request opts out of it', async () => {
            const timeout = Object.assign(new Error('late'), { name: 'TimeoutError' });
            const httpClient = new RetryingHttpClient({ minDelayBetweenRetriesMillis: 1, maxRetries: 2 });
            const sendRequest = vi.spyOn(httpClient, 'sendRequest').mockRejectedValue(timeout);
            const request = { url: `${baseUrl}/echo`, method: 'GET' } as const;

            await expect(httpClient.call({ ...request, doNotRetryTimeouts: true })).rejects.toThrow('late');
            expect(sendRequest).toHaveBeenCalledTimes(1);

            await expect(httpClient.call(request)).rejects.toThrow('late');
            expect(sendRequest).toHaveBeenCalledTimes(1 + 3);
        });

        test('stops retrying any transport error when the request opts out of it', async () => {
            const httpClient = new RetryingHttpClient({ minDelayBetweenRetriesMillis: 1, maxRetries: 2 });
            const sendRequest = vi.spyOn(httpClient, 'sendRequest').mockRejectedValue(new Error('reset'));
            const request = { url: `${baseUrl}/echo`, method: 'POST' } as const;

            await expect(httpClient.call({ ...request, retryTransportErrors: false })).rejects.toThrow('reset');
            expect(sendRequest).toHaveBeenCalledTimes(1);

            await expect(httpClient.call(request)).rejects.toThrow('reset');
            expect(sendRequest).toHaveBeenCalledTimes(1 + 3);
        });

        test('rejects a call whose signal is already aborted without sending it', async () => {
            const httpClient = new NodeHttpClient();
            const sendRequest = vi.spyOn(httpClient, 'sendRequest');
            const controller = new AbortController();
            controller.abort(new Error('gone'));

            const call = httpClient.call({ url: `${baseUrl}/echo`, method: 'GET', signal: controller.signal });

            await expect(call).rejects.toThrow('gone');
            expect(sendRequest).not.toHaveBeenCalled();
            expect(httpClient.stats.calls).toBe(0);
        });

        test('hands the signal to the transport and rejects with its reason, not with the transport error', async () => {
            const httpClient = new RetryingHttpClient({ minDelayBetweenRetriesMillis: 1 });
            const sendRequest = vi.spyOn(httpClient, 'sendRequest').mockImplementation(
                ({ signal }) =>
                    new Promise((_, reject) => {
                        signal!.addEventListener('abort', () => reject(new Error('transport canceled')));
                    }),
            );
            const controller = new AbortController();
            setTimeout(() => controller.abort(), 10);

            const call = httpClient.call({ url: `${baseUrl}/echo`, method: 'GET', signal: controller.signal });

            await expect(call).rejects.toHaveProperty('name', 'AbortError');
            expect(sendRequest).toHaveBeenCalledTimes(1);
        });

        test('ends the wait before the next retry once the signal aborts', async () => {
            const httpClient = new RetryingHttpClient({ minDelayBetweenRetriesMillis: 60_000 });
            const sendRequest = vi.spyOn(httpClient, 'sendRequest').mockRejectedValue(new Error('nope'));
            const controller = new AbortController();
            setTimeout(() => controller.abort(), 10);

            const call = httpClient.call({ url: `${baseUrl}/echo`, method: 'GET', signal: controller.signal });

            await expect(call).rejects.toHaveProperty('name', 'AbortError');
            expect(sendRequest).toHaveBeenCalledTimes(1);
        });

        test('rejects with the reason when the transport ignores the signal and answers with an error status', async () => {
            const httpClient = new RetryingHttpClient({ minDelayBetweenRetriesMillis: 1 });
            const controller = new AbortController();
            const sendRequest = vi.spyOn(httpClient, 'sendRequest').mockImplementation(async () => {
                controller.abort();
                return { status: 500, headers: {}, body: Buffer.alloc(0) };
            });

            const call = httpClient.call({ url: `${baseUrl}/echo`, method: 'GET', signal: controller.signal });

            await expect(call).rejects.toHaveProperty('name', 'AbortError');
            expect(sendRequest).toHaveBeenCalledTimes(1);
        });

        test.each(builtInClients)('$name ends the request in flight when the signal aborts', async ({ Client }) => {
            const httpClient = new Client();
            const controller = new AbortController();
            onStalled = () => controller.abort();

            const call = httpClient.call({ url: `${baseUrl}/stalled`, method: 'GET', signal: controller.signal });

            await expect(call).rejects.toHaveProperty('name', 'AbortError');
            expect(received.map((request) => request.url)).toEqual(['/stalled']);
            await httpClient.close();
        });

        test('throws InvalidResponseBodyError without retrying a success whose body does not parse', async () => {
            failuresLeft = 1;
            const httpClient = new NodeHttpClient({ minDelayBetweenRetriesMillis: 1 });

            const call = httpClient.call({ url: `${baseUrl}/broken-json`, method: 'GET' });

            await expect(call).rejects.toThrow(InvalidResponseBodyError);
            await expect(call).rejects.toMatchObject({ response: { status: 200, body: Buffer.from('{"data": ') } });
            expect(received).toHaveLength(1);
        });

        test('retries an error status whose body does not parse and throws its ApifyApiError', async () => {
            failuresLeft = 10;
            const httpClient = new NodeHttpClient({ maxRetries: 1, minDelayBetweenRetriesMillis: 1 });

            const call = httpClient.call({ url: `${baseUrl}/broken-error`, method: 'GET' });

            await expect(call).rejects.toThrow(ServerError);
            await expect(call).rejects.toMatchObject({
                statusCode: 502,
                message: 'Unexpected error: "<html>Bad Gateway</html>"',
            });
            expect(received).toHaveLength(2);
        });

        test('encodes the query parameters', async () => {
            const httpClient = new NodeHttpClient();

            await httpClient.call({
                url: `${baseUrl}/echo`,
                method: 'GET',
                params: { yes: true, no: false, skipped: undefined, at: new Date(0), list: ['a', 'b'], n: 1 },
            });

            expect(received[0].url).toBe('/echo?yes=1&no=0&at=1970-01-01T00%3A00%3A00.000Z&list=a%2Cb&n=1');
        });

        test('serializes an object body to JSON and sets the content type', async () => {
            const httpClient = new NodeHttpClient();

            await httpClient.call({ url: `${baseUrl}/echo`, method: 'POST', data: { some: 'body' } });

            expect(received[0].headers['content-type']).toBe('application/json');
            expect(received[0].body).toBe('{"some":"body"}');
        });

        test('keeps functions in a JSON body when asked to', async () => {
            const httpClient = new NodeHttpClient();
            const data = { pageFunction: () => 1 };

            await httpClient.call({ url: `${baseUrl}/echo`, method: 'POST', data });
            await httpClient.call({ url: `${baseUrl}/echo`, method: 'POST', data, stringifyFunctions: true });

            expect(received[0].body).toBe('{}');
            expect(JSON.parse(received[1].body)).toEqual({ pageFunction: data.pageFunction.toString() });
        });

        test.each([
            { name: 'under a JSON content type', headers: { 'content-type': 'application/json; charset=utf-8' } },
            { name: 'without a content type', headers: undefined },
        ])('sends a string body as it is $name', async ({ headers }) => {
            const httpClient = new NodeHttpClient();
            const data = ' [{"a":1}] ';

            await httpClient.call({ url: `${baseUrl}/echo`, method: 'POST', data, headers });

            expect(received[0].body).toBe(data);
        });

        test('form-encodes an object body under a form content type', async () => {
            const httpClient = new NodeHttpClient();

            await httpClient.call({
                url: `${baseUrl}/echo`,
                method: 'POST',
                data: {
                    plain: 'value',
                    flat: ['a', 'b'],
                    startUrls: [{ url: 'https://example.com' }],
                    nested: { deep: 1 },
                    blob: Buffer.from([1, 2, 3, 4]),
                    at: new Date(0),
                    skipped: undefined,
                    nulled: null,
                },
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
            });

            // Items of an array of objects need their own index, otherwise they merge into one on parsing.
            expect(decodeURIComponent(received[0].body)).toBe(
                'plain=value&flat[]=a&flat[]=b&startUrls[0][url]=https://example.com' +
                    '&nested[deep]=1&blob=AQIDBA==&at=1970-01-01T00:00:00.000Z',
            );
        });

        test('sends a URLSearchParams body form-encoded', async () => {
            const httpClient = new NodeHttpClient();

            await httpClient.call({
                url: `${baseUrl}/echo`,
                method: 'POST',
                data: new URLSearchParams({ a: '1', b: 'two words' }),
            });

            expect(received[0].headers['content-type']).toBe('application/x-www-form-urlencoded;charset=utf-8');
            expect(received[0].body).toBe('a=1&b=two+words');
        });

        test('throws instead of sending a FormData as an empty JSON body', async () => {
            const httpClient = new NodeHttpClient();

            const call = httpClient.call({ url: `${baseUrl}/echo`, method: 'POST', data: new FormData() });

            await expect(call).rejects.toThrow(TypeError);
            await expect(call).rejects.toThrow('Unsupported request body type: FormData');
            expect(received).toHaveLength(0);
        });

        test('hands a web stream body to a Node.js transport as a Readable, untouched', async () => {
            const httpClient = new RetryingHttpClient();
            const requests: HttpRequest[] = [];
            const bodies: string[] = [];
            vi.spyOn(httpClient, 'sendRequest').mockImplementation(async (request) => {
                requests.push(request);
                bodies.push(Buffer.concat(await (request.body as Readable).toArray()).toString('utf8'));
                return okResponse();
            });
            // Large enough to be compressed, if it were not a stream.
            const text = 'streamed '.repeat(1000);

            await httpClient.call({ url: `${baseUrl}/echo`, method: 'POST', data: new Response(text).body });

            expect(requests[0].body).toBeInstanceOf(Readable);
            expect(bodies).toEqual([text]);
            expect(Object.keys(requests[0].headers).map((name) => name.toLowerCase())).not.toContain(
                'content-encoding',
            );
        });

        test('rejects a web stream body that is already being read', async () => {
            const httpClient = new RetryingHttpClient();
            const sendRequest = vi.spyOn(httpClient, 'sendRequest');
            const data = new Response('locked').body!;
            data.getReader();

            const call = httpClient.call({ url: `${baseUrl}/echo`, method: 'POST', data });

            await expect(call).rejects.toThrow(TypeError);
            expect(sendRequest).not.toHaveBeenCalled();
        });

        test.each(builtInClients)(
            '$name cancels a web stream body when the connection cannot be made',
            async ({ Client }) => {
                const closed = http.createServer();
                await new Promise<void>((done) => closed.listen(0, '127.0.0.1', done));
                const { port } = closed.address() as AddressInfo;
                await new Promise((done) => closed.close(done));
                const cancel = vi.fn();
                const data = new ReadableStream<Uint8Array>({ cancel });

                const call = new Client({ maxRetries: 0 }).call({
                    url: `http://127.0.0.1:${port}`,
                    method: 'PUT',
                    data,
                });

                await expect(call).rejects.toThrow();
                await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
            },
        );

        test('lets per-request headers override the defaults regardless of casing', async () => {
            const httpClient = new NodeHttpClient({ token: 'default_token', headers: { 'X-Custom': 'default' } });

            await httpClient.call({
                url: `${baseUrl}/echo`,
                method: 'GET',
                headers: { authorization: 'Bearer request_token', 'x-custom': 'request' },
            });

            expect(received[0].headers.authorization).toBe('Bearer request_token');
            expect(received[0].headers['x-custom']).toBe('request');
        });

        test('hands back the raw body for responseType buffer', async () => {
            const httpClient = new NodeHttpClient();

            const response = await httpClient.call({ url: `${baseUrl}/binary`, method: 'GET', responseType: 'buffer' });

            expect(response.data).toEqual(Buffer.from([1, 2, 3]));
        });

        test.each([
            { name: 'an ArrayBuffer', body: new Uint8Array([1, 2, 3]).buffer },
            { name: 'a view into a larger buffer', body: new Uint8Array([0, 1, 2, 3, 4]).subarray(1, 4) },
        ])('hands back $name from the transport as a Buffer', async ({ body }) => {
            const httpClient = new NodeHttpClient();
            vi.spyOn(httpClient, 'sendRequest').mockResolvedValue({ status: 200, headers: {}, body });

            const raw = await httpClient.call({ url: `${baseUrl}/binary`, method: 'GET', responseType: 'buffer' });
            const parsed = await httpClient.call({ url: `${baseUrl}/binary`, method: 'GET' });

            for (const { data } of [raw, parsed]) {
                expect(Buffer.isBuffer(data)).toBe(true);
                expect(data).toEqual(Buffer.from([1, 2, 3]));
            }
        });

        test('reads the error body of a Readable into the ApifyApiError', async () => {
            const httpClient = new NodeHttpClient();
            const error = { error: { type: 'record-not-found', message: 'Not here' } };
            vi.spyOn(httpClient, 'sendRequest').mockResolvedValue({
                status: 404,
                headers: { 'content-type': 'application/json' },
                body: Readable.from([Buffer.from(JSON.stringify(error))]),
            });

            const call = httpClient.call({ url: `${baseUrl}/echo`, method: 'GET', responseType: 'stream' });

            await expect(call).rejects.toMatchObject({ statusCode: 404, type: 'record-not-found' });
        });

        test('hands back a web stream from the transport unread for responseType stream', async () => {
            const httpClient = new NodeHttpClient();
            const { body } = new Response('streamed');
            vi.spyOn(httpClient, 'sendRequest').mockResolvedValue({ status: 200, headers: {}, body: body! });

            const response = await httpClient.call({ url: `${baseUrl}/echo`, method: 'GET', responseType: 'stream' });

            expect(response.data).toBe(body);
        });

        test('reads the error body of a web stream into the ApifyApiError', async () => {
            const httpClient = new NodeHttpClient();
            const error = { error: { type: 'record-not-found', message: 'Not here' } };
            vi.spyOn(httpClient, 'sendRequest').mockResolvedValue({
                status: 404,
                headers: { 'content-type': 'application/json' },
                body: new Response(JSON.stringify(error)).body!,
            });

            const call = httpClient.call({ url: `${baseUrl}/echo`, method: 'GET', responseType: 'stream' });

            await expect(call).rejects.toMatchObject({
                statusCode: 404,
                type: 'record-not-found',
                message: 'Not here',
            });
        });

        test.each([
            { name: 'a Readable', data: () => Readable.from(['chunk']) },
            { name: 'a web stream', data: () => new Response('chunk').body },
        ])('gives up on a request whose body is $name, since part of it is already consumed', async ({ data }) => {
            const httpClient = new RetryingHttpClient({ minDelayBetweenRetriesMillis: 1 });
            const sendRequest = vi.spyOn(httpClient, 'sendRequest').mockRejectedValue(new Error('socket hang up'));
            const warningOnce = vi.spyOn(httpClient.logger, 'warningOnce');

            const call = httpClient.call({ url: `${baseUrl}/echo`, method: 'POST', data: data() });

            await expect(call).rejects.toThrow('socket hang up');
            expect(sendRequest).toHaveBeenCalledTimes(1);
            expect(warningOnce).toHaveBeenCalled();
        });

        test('retries a request whose body is a Blob, reading the whole blob again for every attempt', async () => {
            const httpClient = new RetryingHttpClient({ minDelayBetweenRetriesMillis: 1 });
            const bodies: string[] = [];
            const sendRequest = vi.spyOn(httpClient, 'sendRequest').mockImplementation(async ({ body }) => {
                bodies.push(Buffer.concat(await (body as Readable).toArray()).toString('utf8'));
                if (bodies.length < 3) throw new Error('socket hang up');
                return okResponse();
            });
            const warningOnce = vi.spyOn(httpClient.logger, 'warningOnce');

            const response = await httpClient.call({
                url: `${baseUrl}/echo`,
                method: 'PUT',
                data: new Blob(['blob body'], { type: 'text/plain' }),
            });

            expect(response.data).toEqual({ data: { id: 'abc' } });
            expect(bodies).toEqual(Array(3).fill('blob body'));
            expect(sendRequest.mock.calls[0][0].headers).toMatchObject({
                'Content-Type': 'text/plain',
                'Content-Length': '9',
            });
            expect(warningOnce).not.toHaveBeenCalled();
        });

        test("keeps a caller's content type for a Blob body", async () => {
            const httpClient = new NodeHttpClient();
            const sendRequest = vi.spyOn(httpClient, 'sendRequest').mockResolvedValue(okResponse());

            await httpClient.call({
                url: `${baseUrl}/echo`,
                method: 'PUT',
                data: new Blob(['{}'], { type: 'text/plain' }),
                headers: { 'content-type': 'application/json' },
            });

            expect(sendRequest.mock.calls[0][0].headers['content-type']).toBe('application/json');
        });

        test('throws the error of a Blob that fails to read, with the transport error as its cause', async () => {
            const sourceError = new Error('file changed on disk');
            const httpClient = new RetryingHttpClient({ minDelayBetweenRetriesMillis: 1 });
            const transportError = new Error('socket hang up');
            const sendRequest = vi.spyOn(httpClient, 'sendRequest').mockImplementation(async ({ body }) => {
                await (body as Readable).toArray().catch(() => {});
                throw transportError;
            });

            const call = httpClient.call({ url: `${baseUrl}/echo`, method: 'PUT', data: failingBlob(sourceError) });

            await expect(call).rejects.toBe(sourceError);
            expect(sourceError.cause).toBe(transportError);
            expect(sendRequest).toHaveBeenCalledTimes(1);
        });

        test.each(builtInClients)('$name throws the error of a failing Blob as it is', async ({ Client }) => {
            const sourceError = new Error('file changed on disk');
            const httpClient = new Client({ minDelayBetweenRetriesMillis: 1 });

            const call = httpClient.call({ url: `${baseUrl}/echo`, method: 'PUT', data: failingBlob(sourceError) });

            await expect(call).rejects.toBe(sourceError);
            // The transport error is linked as the cause, unless it already wraps the error of the blob.
            for (let link = sourceError.cause; link instanceof Error; link = link.cause) {
                expect(link).not.toBe(sourceError);
            }
            await httpClient.close();
        });

        test('closes the stream over a Blob body that the transport left unread', async () => {
            const httpClient = new NodeHttpClient();
            const sendRequest = vi.spyOn(httpClient, 'sendRequest').mockResolvedValue(okResponse());

            await httpClient.call({ url: `${baseUrl}/echo`, method: 'PUT', data: new Blob(['unread']) });

            expect((sendRequest.mock.calls[0][0].body as Readable).destroyed).toBe(true);
        });

        test.each(builtInClients)('$name sends a Blob body again after a server error', async ({ Client }) => {
            failuresLeft = 2;
            const httpClient = new Client({ minDelayBetweenRetriesMillis: 1 });

            const response = await httpClient.call({
                url: `${baseUrl}/flaky`,
                method: 'PUT',
                data: new Blob(['x'.repeat(4096)], { type: 'application/octet-stream' }),
            });

            expect(response.status).toBe(200);
            expect(received.map((request) => request.body)).toEqual(Array(3).fill('x'.repeat(4096)));
            expect(received[2].headers).toMatchObject({
                'content-type': 'application/octet-stream',
                'content-length': '4096',
            });
            expect(received[2].headers['content-encoding']).toBeUndefined();
            await httpClient.close();
        });

        test('hands back a Readable from the transport unread, as a web stream, for responseType stream', async () => {
            const httpClient = new NodeHttpClient();
            const body = Readable.from([Buffer.from('streamed')]);
            const sendRequest = vi
                .spyOn(httpClient, 'sendRequest')
                .mockResolvedValue({ status: 200, headers: {}, body });

            const response = await httpClient.call({ url: `${baseUrl}/echo`, method: 'GET', responseType: 'stream' });

            expect(response.data).toBeInstanceOf(ReadableStream);
            expect(body.readableDidRead).toBe(false);
            expect(await new Response(response.data).text()).toBe('streamed');
            expect(sendRequest.mock.calls[0][0].stream).toBe(true);
        });

        test('resolves an empty body to undefined', async () => {
            const httpClient = new NodeHttpClient();
            vi.spyOn(httpClient, 'sendRequest').mockResolvedValue({ status: 204, headers: {}, body: Buffer.alloc(0) });

            const response = await httpClient.call({ url: `${baseUrl}/echo`, method: 'DELETE' });

            expect(response.data).toBeUndefined();
        });
    });
});
