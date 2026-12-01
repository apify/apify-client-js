import type { Log } from '@apify/log';

import type { Run } from './resource_clients/actor.js';
import type { StreamedLog } from './resource_clients/log.js';
import type { RunClient, RunWaitForFinishOptions } from './resource_clients/run.js';

/**
 * Waits for the run to finish and redirects its log to `log` meanwhile, the way `call()` of an Actor or a task does.
 * `'default'` or no value redirects to a `Log` prefixed with the Actor name and the run ID, and `null` waits without
 * any redirection. A failure to set the redirection up never fails the wait, since the run has already started and
 * the caller has to get it: the run is then waited for without the redirection.
 * @internal
 */
export async function waitForFinishWithLog(
    runClient: RunClient,
    options: RunWaitForFinishOptions & { log?: Log | null | 'default' },
): Promise<Run> {
    const { log, ...waitOptions } = options;
    const { signal } = waitOptions;

    let streamedLog: StreamedLog | undefined;
    try {
        streamedLog = await runClient.getStreamedLog({ toLog: log, signal });
    } catch (err) {
        // An aborted call rejects with the reason of its signal, which the wait below takes care of.
        if (!signal?.aborted) {
            const { message, cause } = err as Error;
            const causedBy = cause instanceof Error ? ` (${cause.message})` : '';
            runClient.httpClient.logger.warning(
                `Waiting for run ${runClient.id} without log redirection, which could not be set up: ${message}${causedBy}`,
            );
        }
    }

    streamedLog?.start();
    return runClient.waitForFinish(waitOptions).finally(async () => {
        await streamedLog?.stop();
    });
}
