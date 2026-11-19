import assert from 'node:assert/strict';
import test from 'node:test';
import { AlegraApiError } from '../build/alegra-api.js';
import { createInvoiceService, formatInvoiceError } from '../build/invoice-service.js';

const client = { id: '89', name: 'Cliente Ficticio S.A.S.', identification: '900123456', status: 'active' };
const template = {
    id: '30',
    name: 'Facturación electrónica',
    prefix: 'FV',
    documentType: 'invoice',
    status: 'active',
    autoincrement: true,
    isDefault: true,
    nextInvoiceNumber: 100,
    maxInvoiceNumber: 999,
    isElectronic: true,
};
const item = {
    id: '74',
    name: 'Desarrollo Cloud',
    reference: 'SERV-CLOUD-DEV',
    description: 'Servicio ficticio de desarrollo cloud',
    status: 'active',
    tax: [],
};
const input = {
    clientId: '89',
    date: '2026-11-18',
    dueDate: '2026-12-18',
    paymentForm: 'CREDIT',
    paymentMethod: 'CASH',
    numberTemplateId: '30',
    anotation: 'REF-TEST-127',
    items: [{
        id: '74',
        name: 'Desarrollo Cloud',
        reference: 'SERV-CLOUD-DEV',
        description: 'Servicio ficticio',
        price: 9_650_000,
        quantity: 1,
        tax: [],
    }],
};

function createdInvoice(overrides = {}) {
    return {
        id: '501',
        idGlobal: 'v2-501',
        numberTemplate: { id: '30', prefix: 'FV', number: 100 },
        status: 'draft',
        client,
        date: input.date,
        dueDate: input.dueDate,
        items: [{
            id: '74',
            name: 'Desarrollo Cloud',
            description: 'Servicio ficticio',
            reference: 'SERV-CLOUD-DEV',
            price: 9_650_000,
            quantity: 1,
            tax: [],
        }],
        subtotal: 9_650_000,
        taxTotal: 0,
        discountTotal: 0,
        total: 9_650_000,
        balance: 9_650_000,
        paymentForm: 'CREDIT',
        paymentMethod: 'CASH',
        emissionStatus: 'PENDING',
        anotation: input.anotation,
        ...overrides,
    };
}

function fixtureRequest({ overrides = {}, onRequest } = {}) {
    const calls = [];
    const request = async (operation) => {
        calls.push(operation);
        const specific = onRequest?.(operation);
        if (specific instanceof Promise) return specific;
        if (specific !== undefined) return specific;
        let value;
        if (operation.endpoint === 'contacts' && operation.method === 'get') {
            value = operation.id ? client : { metadata: { total: 1 }, data: [client] };
        } else if (operation.endpoint === 'number-templates' && operation.method === 'get') {
            value = [template];
        } else if (operation.endpoint === 'items' && operation.method === 'get') {
            value = item;
        } else if (operation.endpoint === 'company' && operation.method === 'get') {
            value = { currency: { code: 'COP' } };
        } else if (operation.endpoint === 'invoices' && operation.method === 'get' && operation.id) {
            value = createdInvoice({ status: 'open', ...overrides.existingInvoice });
        } else if (operation.endpoint === 'invoices' && operation.method === 'get') {
            value = [];
        } else if (operation.endpoint === 'invoices' && operation.method === 'post' && operation.action === 'stamp') {
            value = { data: [{ id: '501', success: true, message: 'Emitida' }] };
        } else if (operation.endpoint === 'invoices' && operation.method === 'post' && operation.action === 'void') {
            value = { code: 200, message: 'Anulada' };
        } else if (operation.endpoint === 'invoices' && operation.method === 'post' && operation.action === 'email') {
            value = { code: 200, message: 'Enviada' };
        } else if (operation.endpoint === 'invoices' && operation.method === 'post' && operation.action === 'preview') {
            value = { pdfUrl: 'https://example.test/preview.pdf' };
        } else if (operation.endpoint === 'invoices' && operation.method === 'post') {
            value = createdInvoice({ status: operation.queryParams.status });
        } else if (operation.endpoint === 'invoices' && operation.method === 'put') {
            value = createdInvoice({ status: 'open' });
        } else if (operation.endpoint === 'taxes' && operation.method === 'get') {
            value = { id: operation.id, name: 'IVA', percentage: 19, status: 'active', type: 'IVA' };
        } else {
            throw new Error(`Unexpected request: ${JSON.stringify(operation)}`);
        }
        return { status: 200, statusText: 'OK', body: JSON.stringify(value) };
    };
    return { calls, request };
}

test('blocks a draft when Alegra cannot guarantee that numbering remains unused', async () => {
    const fake = fixtureRequest();
    const service = createInvoiceService(fake.request);
    await assert.rejects(service.create(input, 'draft'), (error) => {
        assert.equal(error.errorCode, 'DRAFT_NUMBER_RESERVATION_UNVERIFIED');
        assert.equal(error.field, 'numberTemplate');
        return true;
    });
    assert.equal(fake.calls.some((call) => call.endpoint === 'taxes'), false);
    assert.equal(fake.calls.some((call) => call.endpoint === 'invoices' && call.method === 'post'), false);

    const unsafeTemplate = fixtureRequest({
        onRequest(operation) {
            if (operation.endpoint === 'number-templates') {
                return { status: 200, statusText: 'OK', body: JSON.stringify([{ ...template, draftNumberReservationGuaranteed: false }]) };
            }
        },
    });
    await assert.rejects(createInvoiceService(unsafeTemplate.request).create(input, 'draft'), (error) => {
        assert.equal(error.errorCode, 'DRAFT_NUMBER_RESERVATION_UNVERIFIED');
        assert.equal(error.providerResponse.providerGuarantee, false);
        return true;
    });
    assert.equal(unsafeTemplate.calls.some((call) => call.endpoint === 'invoices' && call.method === 'post'), false);
});

test('creates a draft only when Alegra explicitly guarantees no numbering reservation', async () => {
    const fake = fixtureRequest({
        onRequest(operation) {
            if (operation.endpoint === 'number-templates') {
                return { status: 200, statusText: 'OK', body: JSON.stringify([{ ...template, draftNumberReservationGuaranteed: true }]) };
            }
        },
    });
    const result = await createInvoiceService(fake.request).create(input, 'draft');
    const post = fake.calls.find((call) => call.endpoint === 'invoices' && call.method === 'post');

    assert.equal(result.invoice.status, 'draft');
    assert.equal(result.stamped, false);
    assert.equal(result.emailed, false);
    assert.deepEqual(post.queryParams.stamp, { generateStamp: false });
    assert.equal(post.queryParams.status, 'draft');
});

test('creates an open Colombia invoice without stamping and sends the explicit due date', async () => {
    const fake = fixtureRequest();
    const service = createInvoiceService(fake.request);
    const result = await service.create(input, 'open');
    const post = fake.calls.find((call) => call.endpoint === 'invoices' && call.method === 'post');
    const payload = post.queryParams;

    assert.equal(result.created, true);
    assert.equal(result.stamped, false);
    assert.equal(result.emailed, false);
    assert.equal(result.invoice.internalId, '501');
    assert.equal(result.invoice.idV2, 'v2-501');
    assert.equal(result.invoice.number, 'FV100');
    assert.equal(result.invoice.client.identification, '900123456');
    assert.equal(result.invoice.dueDate, input.dueDate);
    assert.equal(result.invoice.termDays, 30);
    assert.equal(payload.status, 'open');
    assert.deepEqual(payload.numberTemplate, { id: '30' });
    assert.deepEqual(payload.client, { id: '89' });
    assert.deepEqual(payload.stamp, { generateStamp: false });
    assert.equal(payload.dueDate, input.dueDate);
    assert.deepEqual(payload.items[0].tax, []);
    assert.equal(fake.calls.some((call) => call.action === 'stamp'), false);
    assert.equal(fake.calls.some((call) => call.action === 'email'), false);
});

test('does not create a client when the requested client does not exist', async () => {
    const fake = fixtureRequest({
        onRequest(operation) {
            if (operation.endpoint === 'contacts') {
                throw new AlegraApiError('Not found', 404, 'Not Found', '{"message":"missing"}', 'GET', 'contacts/89');
            }
        },
    });
    const service = createInvoiceService(fake.request);

    await assert.rejects(service.create(input, 'draft'), (error) => {
        assert.equal(error.errorCode, 'CLIENT_NOT_FOUND');
        assert.equal(error.httpStatus, 404);
        assert.equal(error.providerBody, '{"message":"missing"}');
        return true;
    });
    assert.equal(fake.calls.some((call) => call.method === 'post'), false);
});

test('does not create an item when the requested item does not exist', async () => {
    const fake = fixtureRequest({
        onRequest(operation) {
            if (operation.endpoint === 'items') {
                throw new AlegraApiError('Not found', 404, 'Not Found', '{"message":"missing item"}', 'GET', 'items/74');
            }
        },
    });
    const service = createInvoiceService(fake.request);

    await assert.rejects(service.create(input, 'draft'), (error) => {
        assert.equal(error.errorCode, 'ITEM_NOT_FOUND');
        return true;
    });
    assert.equal(fake.calls.some((call) => call.endpoint === 'invoices' && call.method === 'post'), false);
});

test('validates and applies the configured IVA when the item only returns a tax ID', async () => {
    const fake = fixtureRequest({ overrides: {} });
    const ivaInput = {
        ...input,
        dueDate: undefined,
        items: [{ ...input.items[0], price: 10_000, tax: undefined }],
    };
    fake.request = async (operation) => {
        if (operation.endpoint === 'items') {
            fake.calls.push(operation);
            return { status: 200, statusText: 'OK', body: JSON.stringify({ ...item, tax: [{ id: '2' }] }) };
        }
        if (operation.endpoint === 'taxes') {
            fake.calls.push(operation);
            return { status: 200, statusText: 'OK', body: JSON.stringify({ id: '2', name: 'IVA', percentage: 19, status: 'active' }) };
        }
        if (operation.endpoint === 'invoices' && operation.method === 'post' && !operation.action) {
            fake.calls.push(operation);
            return {
                status: 200,
                statusText: 'OK',
                body: JSON.stringify(createdInvoice({
                    status: 'open',
                    date: ivaInput.date,
                    dueDate: undefined,
                    items: [{
                        id: '74',
                        name: 'Desarrollo Cloud',
                        description: 'Servicio ficticio',
                        reference: 'SERV-CLOUD-DEV',
                        price: 10_000,
                        quantity: 1,
                        tax: [{ id: '2', name: 'IVA', percentage: 19, amount: 1_900 }],
                    }],
                    subtotal: 10_000,
                    taxTotal: 1_900,
                    total: 11_900,
                    balance: 11_900,
                })),
            };
        }
        return fixtureRequestBase(fake, operation);
    };
    const service = createInvoiceService(fake.request);

    const result = await service.create(ivaInput, 'open');
    const invoicePost = fake.calls.find((call) => call.endpoint === 'invoices' && call.method === 'post');
    assert.equal(result.invoice.total, 11_900);
    assert.equal(invoicePost.queryParams.status, 'open');
    assert.deepEqual(invoicePost.queryParams.items[0].tax, [{ id: '2' }]);
    assert.ok(fake.calls.some((call) => call.endpoint === 'taxes' && call.id === '2'));
});

function fixtureRequestBase(fake, operation) {
    const base = fixtureRequest();
    return base.request(operation).then((response) => {
        if (!fake.calls.includes(operation)) fake.calls.push(operation);
        return response;
    });
}

test('stops before creating an invoice when the number template is exhausted', async () => {
    const fake = fixtureRequest({
        onRequest(operation) {
            if (operation.endpoint === 'number-templates') {
                return { status: 200, statusText: 'OK', body: JSON.stringify([{
                    ...template,
                    nextInvoiceNumber: 1000,
                    maxInvoiceNumber: 999,
                }]) };
            }
        },
    });
    const service = createInvoiceService(fake.request);

    await assert.rejects(service.create(input, 'draft'), (error) => {
        assert.equal(error.errorCode, 'NUMBER_TEMPLATE_EXHAUSTED');
        return true;
    });
    assert.equal(fake.calls.some((call) => call.endpoint === 'invoices' && call.method === 'post'), false);
});

test('rejects invalid due dates and invalid payment methods before writes', async () => {
    const fake = fixtureRequest();
    const service = createInvoiceService(fake.request);

    await assert.rejects(service.create({ ...input, dueDate: '2026-11-17' }, 'draft'), (error) => {
        assert.equal(error.errorCode, 'INVALID_DUE_DATE');
        assert.equal(error.field, 'dueDate');
        return true;
    });
    await assert.rejects(service.create({ ...input, paymentMethod: 'CREDIT' }, 'draft'), (error) => {
        assert.equal(error.errorCode, 'INVALID_PAYMENT_METHOD');
        assert.deepEqual(error.acceptedValues, [
            'INSTRUMENT_NOT_DEFINED', 'CASH', 'DEBIT_TRANSFER', 'BANK_DEPOSIT', 'ACH_CREDIT', 'ACH_DEBIT',
            'CHECK', 'CREDIT_CARD', 'DEBIT_CARD', 'CREDIT_TRANSFER', 'CREDIT_TRANSFER_BANK',
            'DEBIT_TRANSFER_BANK', 'DEBIT_TRANSFER_INTERBANK', 'PROMISING_NOTE',
        ]);
        return true;
    });
    assert.equal(fake.calls.some((call) => call.method === 'post' || call.method === 'put'), false);
});

test('returns an equivalent recent invoice without creating another', async () => {
    const duplicate = createdInvoice({ id: '499' });
    const fake = fixtureRequest({
        onRequest(operation) {
            if (operation.endpoint === 'invoices' && operation.method === 'get' && !operation.id) {
                return { status: 200, statusText: 'OK', body: JSON.stringify([duplicate]) };
            }
        },
    });
    const service = createInvoiceService(fake.request);
    const result = await service.create(input, 'open');

    assert.equal(result.created, false);
    assert.equal(result.duplicateFound, true);
    assert.equal(result.invoice.internalId, '499');
    assert.equal(fake.calls.some((call) => call.endpoint === 'invoices' && call.method === 'post'), false);
});

test('replays a successful request with the same idempotency key without another POST', async () => {
    const fake = fixtureRequest();
    const service = createInvoiceService(fake.request);
    const keyedInput = { ...input, idempotencyKey: 'fixture-key-1' };
    const first = await service.create(keyedInput, 'open');
    const second = await service.create(keyedInput, 'open');

    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(second.idempotentReplay, true);
    assert.equal(fake.calls.filter((call) => call.endpoint === 'invoices' && call.method === 'post').length, 1);
});

test('preserves Alegra HTTP 400 status and provider body in structured errors', async () => {
    const fake = fixtureRequest({
        onRequest(operation) {
            if (operation.endpoint === 'invoices' && operation.method === 'post') {
                throw new AlegraApiError('Bad request', 400, 'Bad Request', '{"field":"items","message":"invalid"}', 'POST', 'invoices');
            }
        },
    });
    const service = createInvoiceService(fake.request);

    await assert.rejects(service.create(input, 'open'), (error) => {
        const response = formatInvoiceError(error, 'create_invoice');
        assert.equal(response.errorCode, 'ALEGRA_HTTP_400');
        assert.equal(response.httpStatus, 400);
        assert.equal(response.field, 'items');
        assert.deepEqual(response.providerResponse, { field: 'items', message: 'invalid' });
        assert.equal(response.providerBody, '{"field":"items","message":"invalid"}');
        return true;
    });
});

test('preserves Alegra HTTP 403 status on update failures', async () => {
    const fake = fixtureRequest({
        onRequest(operation) {
            if (operation.endpoint === 'invoices' && operation.method === 'put') {
                throw new AlegraApiError('Forbidden', 403, 'Forbidden', '{"message":"denied"}', 'PUT', 'invoices/501');
            }
        },
    });
    const service = createInvoiceService(fake.request);

    await assert.rejects(service.update('501', { observations: 'Cambio ficticio' }), (error) => {
        const response = formatInvoiceError(error, 'update_invoice');
        assert.equal(response.httpStatus, 403);
        assert.equal(response.providerBody, '{"message":"denied"}');
        return true;
    });
});

test('does not claim success when Alegra returns a partial create response', async () => {
    const fake = fixtureRequest({
        onRequest(operation) {
            if (operation.endpoint === 'invoices' && operation.method === 'post') {
                return { status: 200, statusText: 'OK', body: JSON.stringify({ id: '501', status: 'draft', total: 9_650_000 }) };
            }
        },
    });
    const service = createInvoiceService(fake.request);

    await assert.rejects(service.create(input, 'open'), (error) => {
        assert.equal(error.errorCode, 'INCONSISTENT_PROVIDER_RESPONSE');
        assert.equal(error.providerResponse.id, '501');
        return true;
    });
});

test('requires explicit confirmation and never sends drafts by email', async () => {
    const fake = fixtureRequest({ overrides: { existingInvoice: { status: 'draft' } } });
    const service = createInvoiceService(fake.request);

    await assert.rejects(service.stamp('501', false), (error) => {
        assert.equal(error.errorCode, 'CONFIRMATION_REQUIRED');
        return true;
    });
    await assert.rejects(service.email('501', ['fake@example.test'], true), (error) => {
        assert.equal(error.errorCode, 'DRAFT_EMAIL_FORBIDDEN');
        return true;
    });
    assert.equal(fake.calls.some((call) => call.action === 'stamp' || call.action === 'email'), false);
});

test('executes confirmed invoice lifecycle actions through explicit Alegra operations', async () => {
    const approveFake = fixtureRequest({ overrides: { existingInvoice: { status: 'draft' } } });
    const approved = await createInvoiceService(approveFake.request).approveDraft('501', true);
    const approvalCall = approveFake.calls.find((call) => call.endpoint === 'invoices' && call.method === 'put');
    assert.equal(approved.invoice.status, 'open');
    assert.deepEqual(approvalCall.queryParams, { status: 'open', stamp: { generateStamp: false } });

    const stampFake = fixtureRequest();
    const stamped = await createInvoiceService(stampFake.request).stamp('501', true);
    const stampCall = stampFake.calls.find((call) => call.action === 'stamp');
    assert.equal(stamped.success, true);
    assert.deepEqual(stampCall.queryParams, { ids: ['501'] });

    const voidFake = fixtureRequest();
    const voided = await createInvoiceService(voidFake.request).voidInvoice('501', 'Anulación ficticia', true);
    assert.equal(voided.success, true);
    assert.equal(voidFake.calls.some((call) => call.action === 'void'), true);

    const emailFake = fixtureRequest();
    const emailed = await createInvoiceService(emailFake.request).email('501', ['fake@example.test'], true);
    assert.equal(emailed.success, true);
    assert.equal(emailFake.calls.some((call) => call.action === 'email'), true);
});
