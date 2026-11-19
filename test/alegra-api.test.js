import assert from 'node:assert/strict';
import test from 'node:test';
import { AlegraApiError, requestAlegra, requestAlegraResponse } from '../build/alegra-api.js';

test('encodes an ID and serializes repeated and structured query parameters', async () => {
    process.env.ALEGRA_USER = 'user@example.com';
    process.env.ALEGRA_TOKEN = 'secret-token';
    let capturedUrl;
    let capturedOptions;

    const result = await requestAlegra(
        {
            endpoint: 'items',
            method: 'get',
            id: 'item/42',
            queryParams: {
                tags: ['one', 'two'],
                filter: { active: true },
            },
        },
        async (input, init) => {
            capturedUrl = new URL(input);
            capturedOptions = init;
            return new Response('{"id":42}', { status: 200 });
        },
    );

    assert.equal(capturedUrl.pathname, '/api/v1/items/item%2F42');
    assert.deepEqual(capturedUrl.searchParams.getAll('tags'), ['one', 'two']);
    assert.equal(capturedUrl.searchParams.get('filter'), '{"active":true}');
    assert.equal(capturedOptions.method, 'GET');
    assert.equal(capturedOptions.headers.get('authorization'), `Basic ${Buffer.from('user@example.com:secret-token').toString('base64')}`);
    assert.equal(result, '{\n  "id": 42\n}');
});

test('sends write data as JSON and returns empty success responses clearly', async () => {
    process.env.ALEGRA_USER = 'user@example.com';
    process.env.ALEGRA_TOKEN = 'secret-token';
    let capturedOptions;

    const result = await requestAlegra(
        {
            endpoint: 'contacts',
            method: 'post',
            queryParams: { name: 'Example' },
        },
        async (_input, init) => {
            capturedOptions = init;
            return new Response(null, { status: 204 });
        },
    );

    assert.equal(capturedOptions.method, 'POST');
    assert.equal(capturedOptions.body, '{"name":"Example"}');
    assert.match(result, /devolvió contenido/);
});

test('preserves Alegra HTTP status and the complete original response body', async () => {
    process.env.ALEGRA_USER = 'user@example.com';
    process.env.ALEGRA_TOKEN = 'secret-token';
    const body = 'problem'.repeat(500);

    await assert.rejects(
        requestAlegra(
            { endpoint: 'invoices', method: 'get' },
            async () => new Response(body, { status: 400, statusText: 'Bad Request' }),
        ),
        (error) => {
            assert.ok(error instanceof AlegraApiError);
            assert.equal(error.status, 400);
            assert.equal(error.statusText, 'Bad Request');
            assert.equal(error.body, body);
            assert.equal(error.method, 'GET');
            return true;
        },
    );
});

test('uses only explicit invoice subroutes for preview, stamp, void, and email actions', async () => {
    process.env.ALEGRA_USER = 'user@example.com';
    process.env.ALEGRA_TOKEN = 'secret-token';
    const calls = [];

    await requestAlegraResponse(
        { endpoint: 'invoices', method: 'post', action: 'preview', queryParams: { date: '2026-11-18' } },
        async (input, init) => {
            calls.push({ path: new URL(input).pathname, method: init.method });
            return new Response('{"pdfUrl":"https://example.test/preview"}', { status: 200 });
        },
    );
    await requestAlegraResponse(
        { endpoint: 'invoices', method: 'post', action: 'stamp', queryParams: { ids: ['501'] } },
        async (input, init) => {
            calls.push({ path: new URL(input).pathname, method: init.method });
            return new Response('{"data":[]}', { status: 200 });
        },
    );
    await requestAlegraResponse(
        { endpoint: 'invoices', method: 'post', id: '501', action: 'email', queryParams: { emails: ['fake@example.test'] } },
        async (input, init) => {
            calls.push({ path: new URL(input).pathname, method: init.method });
            return new Response('{"code":200}', { status: 200 });
        },
    );

    assert.deepEqual(calls, [
        { path: '/api/v1/invoices/preview', method: 'POST' },
        { path: '/api/v1/invoices/stamp', method: 'POST' },
        { path: '/api/v1/invoices/501/email', method: 'POST' },
    ]);
});
