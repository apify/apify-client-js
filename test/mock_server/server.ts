import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import http from 'node:http';
import path from 'node:path';

import type { Dictionary } from 'apify-client';
import bodyParser from 'body-parser';
import compression from 'compression';
import express from 'express';

import { createJsonlSink } from '../../tools/openapi-request-validator/report.mts';
import { createRequestValidator } from '../../tools/openapi-request-validator/validator.mts';
import * as fixtures from './fixtures.js';
// Routers
import { actors } from './routes/actors.js';
import { builds } from './routes/builds.js';
import { datasets } from './routes/datasets.js';
import { external } from './routes/external.js';
import { keyValueStores } from './routes/key_value_stores.js';
import { logs } from './routes/logs.js';
import { requestQueues } from './routes/request_queues.js';
import { runs } from './routes/runs.js';
import { schedules } from './routes/schedules.js';
import { store } from './routes/store.js';
import { tasks } from './routes/tasks.js';
import { users } from './routes/users.js';
import { webhookDispatches } from './routes/webhook_dispatches.js';
import { webhooks } from './routes/webhooks.js';
// Consts
import { MOCKED_ACTOR_LOGS } from './test_utils.js';

const defaultApp = createDefaultApp();

export const mockServer = {
    server: null as Server | null,
    requests: [] as express.Request[],
    response: null as Dictionary<any> | express.Response | null,
    async start(port = 0, app = defaultApp): Promise<Server> {
        app.set('mockServer', this);
        this.server = http.createServer(app);
        return new Promise((resolve, reject) => {
            this.server?.on('error', reject);
            this.server?.on('listening', () => resolve(this.server!));
            this.server?.listen(port);
        });
    },
    async close() {
        return new Promise<void>((resolve, reject) => {
            if (this.server) {
                this.server.close((err) => {
                    if (err) reject(err);
                    resolve();
                });
            }
        });
    },
    getLastRequest() {
        return this.requests.pop();
    },
    getLastRequests(length = 1) {
        return this.requests.slice(-length);
    },
    setResponse(response: Dictionary<any> | express.Response | null) {
        this.response = response;
    },
};

export function createDefaultApp(v2Router = express.Router()) {
    async function streamLogChunks(_: express.Request, res: express.Response) {
        // Asynchronously write each chunk to the response stream
        for (const chunk of MOCKED_ACTOR_LOGS) {
            res.write(chunk);
            // the flush method is added by the compression middleware
            (res as any).flush(); // Flush the buffer and send the chunk immediately
            // Wait for a short period to simulate work being done on the server
            await new Promise((resolve) => {
                setTimeout(resolve, 1);
            });
        }

        // End the response stream once all chunks have been sent
        res.end();
    }
    const app = express();
    // Debugging middleware
    app.use((_, __, next) => {
        next();
    });
    app.use(express.text());
    app.use(express.json({ limit: '9mb' }));
    app.use(express.urlencoded({ extended: false }));
    app.use(bodyParser.raw());
    app.use(express.static(path.join(import.meta.dirname, 'public')));
    app.use(compression());
    app.use('/', (req: express.Request, _: express.Response, next: express.NextFunction) => {
        mockServer.requests.push(req);
        next();
    });
    // With `OPENAPI_SPEC_PATH` set, every request the client sends is also checked against the OpenAPI
    // specification. Findings are appended to `OPENAPI_REPORT_FILE`, see `tools/openapi-request-validator`.
    if (process.env.OPENAPI_SPEC_PATH) {
        const { OPENAPI_SPEC_PATH: specPath, OPENAPI_REPORT_FILE: reportFile } = process.env;
        const validator = createRequestValidator({
            spec: JSON.parse(readFileSync(specPath, 'utf8')),
            onFinding: reportFile ? createJsonlSink(reportFile) : undefined,
        });
        app.use(validator.middleware);
    }
    app.use('/v2', v2Router);
    app.use('/external', external);

    // Attaching V2 routers
    // The Actor whose name prefixes the redirected log lines, and the run that starting it yields.
    v2Router.get('/actors/redirect-actor-id', async (_, res) => {
        res.json({ data: { ...fixtures.actor, id: 'redirect-actor-id', name: 'redirect-actor-name' } });
    });
    v2Router.post('/actors/redirect-actor-id/runs', async (_, res) => {
        res.json({ data: { ...fixtures.run, id: 'redirect-run-id', actId: 'redirect-actor-id' } });
    });
    v2Router.post('/actor-tasks/redirect-task-id/runs', async (_, res) => {
        res.json({ data: { ...fixtures.run, id: 'redirect-run-id', actId: 'redirect-actor-id' } });
    });
    v2Router.use('/actors', actors);
    v2Router.use('/actor-builds', builds);
    v2Router.use('/actor-runs/redirect-run-id/log', streamLogChunks);
    v2Router.use('/actor-runs/redirect-run-id', async (_, res) => {
        res.json({ data: { ...fixtures.run, id: 'redirect-run-id', actId: 'redirect-actor-id', status: 'SUCCEEDED' } });
    });

    v2Router.use('/actor-runs/quiet-run-id/log', async (_: express.Request, res: express.Response) => {
        res.write(`${MOCKED_ACTOR_LOGS[0]}2025-05-13T07:24:13.000Z ACTOR: Unterminated last line.`);
        (res as any).flush();
    });
    v2Router.use('/actor-runs/quiet-run-id', async (_, res) => {
        res.json({ data: { ...fixtures.run, id: 'quiet-run-id', actId: 'redirect-actor-id', status: 'RUNNING' } });
    });

    // The first stream breaks off after three lines, the way a stream of a quiet run is cut off. The later ones
    // carry the whole log.
    let econnresetLogStreams = 0;
    v2Router.use('/actor-runs/econnreset-run-id/log', async (req: express.Request, res: express.Response) => {
        econnresetLogStreams += 1;
        if (econnresetLogStreams > 1) {
            await streamLogChunks(req, res);
            return;
        }
        res.write(MOCKED_ACTOR_LOGS.slice(0, 3).join(''));
        (res as any).flush();
        await new Promise<void>((resolve) => {
            setTimeout(resolve, 10);
        });
        req.socket.destroy();
    });
    v2Router.use('/actor-runs/econnreset-run-id', async (_, res) => {
        res.json({
            data: { ...fixtures.run, id: 'econnreset-run-id', actId: 'redirect-actor-id', status: 'SUCCEEDED' },
        });
    });

    v2Router.use('/actor-runs', runs);
    v2Router.use('/actor-tasks', tasks);
    v2Router.use('/users', users);
    v2Router.use('/logs/redirect-log-id', streamLogChunks);
    v2Router.use('/logs', logs);
    v2Router.use('/datasets', datasets);
    v2Router.use('/key-value-stores', keyValueStores);
    v2Router.use('/request-queues', requestQueues);
    v2Router.use('/webhooks', webhooks);
    v2Router.use('/schedules', schedules);
    v2Router.use('/webhook-dispatches', webhookDispatches);
    v2Router.use('/store', store);

    // Debugging middleware
    app.use((err: Error, _: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(500).json({ error: { message: err.message } });
    });

    app.use((_, res) => {
        res.status(404).json({
            error: {
                type: 'page-not-found',
                message: 'Nothing to do here.',
            },
        });
    });
    return app;
}
