import { beforeAll, expect, test } from 'vitest';

import type { ApifyClient } from 'apify-client';

import { createBuiltActor, makeClient } from './_fixtures.js';
import { getRandomResourceName, NO_LOG_REDIRECT } from './_utils.js';

const HELLO_WORLD_ACTOR = 'apify/hello-world';

let client: ApifyClient;

beforeAll(() => {
    client = makeClient();
});

test('get() returns the log of an Actor run as a string', async () => {
    const run = await client.actor(HELLO_WORLD_ACTOR).call(undefined, NO_LOG_REDIRECT);
    const runClient = client.run(run.id);

    try {
        const log = await runClient.log().get();

        expect(typeof log).toBe('string');
        expect(log!.length).toBeGreaterThan(0);
    } finally {
        await runClient.delete();
    }
});

test('get({ raw: true }) returns the log without the client-side processing', async () => {
    const run = await client.actor(HELLO_WORLD_ACTOR).call(undefined, NO_LOG_REDIRECT);
    const runClient = client.run(run.id);

    try {
        const rawLog = await runClient.log().get({ raw: true });

        expect(typeof rawLog).toBe('string');
        expect(rawLog!.length).toBeGreaterThan(0);
    } finally {
        await runClient.delete();
    }
});

test('get({ buffer: true }) returns the log of an Actor run as raw bytes', async () => {
    const run = await client.actor(HELLO_WORLD_ACTOR).call(undefined, NO_LOG_REDIRECT);
    const runClient = client.run(run.id);

    try {
        const logBuffer = await runClient.log().get({ buffer: true });

        expect(logBuffer).toBeInstanceOf(Buffer);
        expect(logBuffer!.length).toBeGreaterThan(0);
    } finally {
        await runClient.delete();
    }
});

test('get() returns the log of a build', async () => {
    // The API serves a build log only to a user who can write to or build the Actor, so the builds of a
    // public Actor such as `apify/hello-world` have no log the test user can read.
    const actorId = await createBuiltActor(client, getRandomResourceName('actor'), [
        { name: 'main.js', format: 'TEXT', content: 'console.log("Hello")' },
    ]);
    const actorClient = client.actor(actorId);

    try {
        const buildsPage = await actorClient.builds().list({ limit: 1 });
        expect(buildsPage.items.length, 'the built Actor should have one build').toBe(1);

        const log = await client.build(buildsPage.items[0].id).log().get();

        expect(typeof log).toBe('string');
        expect(log!.length).toBeGreaterThan(0);
    } finally {
        await actorClient.delete();
    }
});

test('stream() returns a readable stream of the run log', async () => {
    const run = await client.actor(HELLO_WORLD_ACTOR).call(undefined, NO_LOG_REDIRECT);
    const runClient = client.run(run.id);

    try {
        const stream = await runClient.log().stream();
        expect(stream, 'stream() returned nothing in a Node.js environment').toBeDefined();

        const chunks: Buffer[] = [];
        for await (const chunk of stream!) {
            chunks.push(Buffer.from(chunk));
        }

        expect(Buffer.concat(chunks).length).toBeGreaterThan(0);
    } finally {
        await runClient.delete();
    }
});
