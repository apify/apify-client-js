import { ApifyClient } from 'apify-client';

const client = new ApifyClient({ token: 'MY-APIFY-TOKEN' });
const RECORD_KEY = 'LOG_REDIRECTED_UNTIL';

const runClient = client.run('MY-RUN-ID');
const storeClient = client.keyValueStore('MY-STORE-ID');

// After a restart, continue after the last line redirected before it.
const record = await storeClient.getRecord(RECORD_KEY);
const since = record ? new Date(new Date(String(record.value)).getTime() + 1) : undefined;

const streamedLog = await runClient.getStreamedLog({ since });
streamedLog?.start();
await runClient.waitForFinish();
await streamedLog?.stop();

// Before a restart, save how far the redirection got. Here it is saved once the
// run finishes; save it on your own restart or migration signal instead.
if (streamedLog?.lastRedirectedAt) {
    await storeClient.setRecord({ key: RECORD_KEY, value: streamedLog.lastRedirectedAt.toISOString() });
}
