import { z } from 'zod';

import type { Log } from '@apify/log';

import { parseArgument } from './utils.js';

const sinceOptionsSchema = z
    .object({ since: z.date().optional(), fromStart: z.boolean().optional() })
    .refine(({ since, fromStart }) => since === undefined || fromStart === undefined, {
        error: 'Pass only one of `since` and `fromStart`',
    });

/**
 * Returns the time to redirect the log from, given `since` and the deprecated `fromStart` option. `undefined` means
 * the whole log. A set `fromStart` is reported as deprecated: `true` means the whole log, `false` the log from now on.
 * @throws {ArgumentValidationError} When both options are set, or `since` is not a valid `Date`.
 * @internal
 */
export function resolveStreamedLogSince(
    options: { since?: Date; fromStart?: boolean },
    logger: Log,
    optionsName: string,
): Date | undefined {
    const { since, fromStart } = parseArgument(
        { since: options.since, fromStart: options.fromStart },
        sinceOptionsSchema,
        optionsName,
    );
    if (fromStart === undefined) return since;

    logger.deprecated('The `fromStart` option is deprecated and will be removed in v4. Use `since` instead.');
    return fromStart ? undefined : new Date();
}
