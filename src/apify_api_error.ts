import { ApifyClientError } from './apify_client_error.js';
import type { ApifyResponse } from './http_clients/base.js';
import type { ErrorType } from './models.js';
import type { AnyString } from './utils.js';
import { isBuffer } from './utils.js';

export type { ErrorType } from './models.js';

/**
 * Examples of capturing groups for "...at ActorCollectionClient.listResources (/Users/..."
 * 0: "at ActorCollectionClient.listResources ("
 * 1: undefined
 * 2: "ActorCollectionClient"
 * 3: undefined
 * 4: "listResources"
 *
 * The error is created inside the HTTP client's pipeline, whose frames sit above the resource client's. The
 * pipeline's own methods are private, so V8 prints them with a `#` that no method name can match. Its public
 * `call()` prints under the name of the transport's class, which can be anything, so the lookaheads skip a class
 * named after `HttpClient` and the method `call`. A transport named `SomethingClient` whose `call()` override
 * awaits a helper of its own is reported under that helper. `ActorClient.call()` and `TaskClient.call()` reach the
 * pipeline through `start()`, whose frame sits closer to the error and matches first.
 * @private
 */
const CLIENT_METHOD_REGEX =
    /at( async)? (?![A-Za-z]*HttpClient\.)([A-Za-z]+(Collection)?Client)\.(?!call \()([A-Za-z]+) \(/;

/**
 * An `ApifyApiError` is thrown for successful HTTP requests that reach the API,
 * but the API responds with an error response. Typically, those are rate limit
 * errors and internal errors, which are automatically retried, or validation
 * errors, which are thrown immediately, because a correction by the user is
 * needed.
 *
 * The thrown error is an instance of the subclass matching the HTTP status code of the response:
 * {@link InvalidRequestError} (400), {@link UnauthorizedError} (401), {@link ForbiddenError} (403),
 * {@link NotFoundError} (404), {@link ConflictError} (409), {@link RateLimitError} (429) or
 * {@link ServerError} (5xx). Any other status code is thrown as a plain `ApifyApiError`. Every
 * subclass extends `ApifyApiError`, so `instanceof ApifyApiError` matches all of them. Errors that
 * share a status code are told apart by their `type`.
 */
export class ApifyApiError extends ApifyClientError {
    override name: string;

    /**
     * The resource client and the method parsed from the stack trace, such as `ActorClient.getResource`. A public
     * method that delegates to a shared helper of its class is reported under the helper. The value is `unknown`
     * when the stack trace cannot be parsed.
     */
    clientMethod: string;

    /**
     * HTTP status code of the error.
     */
    statusCode: number;

    /**
     * The type of the error, as returned by the API. Typed as the known {@link ErrorType}
     * values for autocompletion, while still accepting any string the API may return.
     */
    type?: ErrorType | AnyString;

    /**
     * Number of the API call attempt.
     */
    attempt: number;

    /**
     * HTTP method of the API call.
     */
    httpMethod?: string;

    /**
     * Full path of the API endpoint (URL excluding origin).
     */
    path?: string;

    /**
     * Original stack trace of the exception. It is replaced
     * by a more informative stack with API call information.
     */
    originalStack: string;

    /**
     * Additional data provided by the API about the error
     * @since Added in 2.9.4
     */
    data?: Record<string, unknown>;

    /**
     * @hidden
     */
    constructor(response: ApifyResponse, attempt: number) {
        let message!: string;
        let type: string | undefined;
        let responseData = response.data;
        let errorData: Record<string, unknown> | undefined;

        // A `responseType: 'buffer'` request (e.g. `downloadItems()`) and a failed streaming request, whose body
        // `HttpClient` has read into a buffer, both arrive unparsed. Parse the body here to get at the error.
        if (isBuffer(responseData)) {
            const body = new TextDecoder().decode(response.data);
            try {
                responseData = JSON.parse(body);
            } catch {
                // A body that is not JSON at all, such as an HTML error page from a proxy, is kept as text.
                responseData = body;
            }
        }

        if (responseData && responseData.error) {
            const { error } = responseData;
            message = error.message;
            type = error.type;
            errorData = error.data;
        } else if (responseData) {
            let dataString;
            try {
                dataString = JSON.stringify(responseData, null, 2);
            } catch {
                dataString = `${responseData}`;
            }
            message = `Unexpected error: ${dataString}`;
        }
        super(message);

        this.name = this.constructor.name;
        this.clientMethod = this.#extractClientAndMethodFromStack();
        this.statusCode = response.status;
        this.type = type;
        this.attempt = attempt;
        this.httpMethod = response.config?.method;
        this.path = this.#safelyParsePathFromResponse(response);

        const stack = this.stack!;

        this.originalStack = stack.slice(stack.indexOf('\n'));
        this.stack = this.#createApiStack();

        this.data = errorData;
    }

    /**
     * Creates the error for a failed response as an instance of the subclass matching its HTTP status code.
     * @hidden
     */
    static fromResponse(response: ApifyResponse, attempt: number): ApifyApiError {
        const ErrorClass =
            ERROR_CLASS_BY_STATUS[response.status] ?? (response.status >= 500 ? ServerError : ApifyApiError);
        return new ErrorClass(response, attempt);
    }

    #safelyParsePathFromResponse(response: ApifyResponse) {
        const urlString = response.config?.url;
        let url;
        try {
            url = new URL(urlString!);
        } catch {
            return urlString;
        }
        return url.pathname + url.search;
    }

    #extractClientAndMethodFromStack() {
        const match = this.stack!.match(CLIENT_METHOD_REGEX);
        if (!match) return 'unknown';
        return `${match[2]}.${match[4]}`;
    }

    /**
     * Creates a better looking and more informative stack that will be printed
     * out when API errors are thrown.
     *
     * Example:
     *
     * NotFoundError: Actor task was not found
     *   clientMethod: TaskClient.start
     *   statusCode: 404
     *   type: record-not-found
     *   attempt: 1
     *   httpMethod: POST
     *   path: /v2/actor-tasks/user~my-task/runs
     */
    #createApiStack() {
        const { name, ...props } = this;

        const stack = Object.entries(props)
            .map(([k, v]) => {
                // Rename originalStack to stack in the stack itself.
                // This is for better readability of errors in log.
                if (k === 'originalStack') k = 'stack';
                return `  ${k}: ${v}`;
            })
            .join('\n');

        return `${name}: ${this.message}\n${stack}`;
    }
}

/**
 * Thrown when the Apify API responds with HTTP 400 Bad Request, typically because the request
 * failed validation.
 */
export class InvalidRequestError extends ApifyApiError {}

/**
 * Thrown when the Apify API responds with HTTP 401 Unauthorized, because the token is missing
 * or invalid.
 */
export class UnauthorizedError extends ApifyApiError {}

/**
 * Thrown when the Apify API responds with HTTP 403 Forbidden, because the token lacks the
 * permission for the operation.
 */
export class ForbiddenError extends ApifyApiError {}

/**
 * Thrown when the Apify API responds with HTTP 404 Not Found.
 */
export class NotFoundError extends ApifyApiError {}

/**
 * Thrown when the Apify API responds with HTTP 409 Conflict.
 */
export class ConflictError extends ApifyApiError {}

/**
 * Thrown when the Apify API responds with HTTP 429 Too Many Requests. The client retries such
 * requests, so the error surfaces once the retries are exhausted.
 */
export class RateLimitError extends ApifyApiError {}

/**
 * Thrown when the Apify API responds with an HTTP 5xx status. The client retries such requests,
 * so the error surfaces once the retries are exhausted.
 */
export class ServerError extends ApifyApiError {}

const ERROR_CLASS_BY_STATUS: Partial<Record<number, typeof ApifyApiError>> = {
    400: InvalidRequestError,
    401: UnauthorizedError,
    403: ForbiddenError,
    404: NotFoundError,
    409: ConflictError,
    429: RateLimitError,
};
