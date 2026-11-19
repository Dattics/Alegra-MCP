import { AlegraApiError, requestAlegraResponse, type AlegraRequest, type AlegraResponse } from './alegra-api.js';

type JsonRecord = Record<string, unknown>;
type RequestAlegra = (request: AlegraRequest) => Promise<AlegraResponse>;

export class InvoiceWorkflowError extends Error {
    constructor(
        readonly errorCode: string,
        message: string,
        readonly field?: string,
        readonly acceptedValues?: string[],
        readonly providerResponse?: unknown,
        readonly httpStatus?: number,
        readonly providerBody?: string,
    ) {
        super(message);
        this.name = 'InvoiceWorkflowError';
    }
}

export interface InvoiceItemInput {
    id?: string;
    name?: string;
    reference?: string;
    description?: string;
    price: number;
    quantity: number;
    discount?: number;
    tax?: Array<{ id: string }>;
}

export interface CreateInvoiceInput {
    clientId?: string;
    clientName?: string;
    clientIdentification?: string;
    date: string;
    dueDate?: string;
    currency?: string;
    exchangeRate?: number;
    paymentForm: 'CASH' | 'CREDIT';
    paymentMethod: string;
    numberTemplateId?: string;
    sellerId?: string;
    costCenterId?: string;
    observations?: string;
    anotation?: string;
    withholding?: Array<{ id: string; amount?: number }>;
    items: InvoiceItemInput[];
    idempotencyKey?: string;
}

export interface InvoiceQuery {
    id?: string;
    client?: string;
    dateFrom?: string;
    dateTo?: string;
    number?: string;
    limit?: number;
}

export type UpdateInvoiceInput = Partial<CreateInvoiceInput> & {
    observations?: string | null;
    anotation?: string | null;
};

const PAYMENT_FORMS = ['CASH', 'CREDIT'];
const PAYMENT_METHODS = [
    'INSTRUMENT_NOT_DEFINED',
    'CASH',
    'DEBIT_TRANSFER',
    'BANK_DEPOSIT',
    'ACH_CREDIT',
    'ACH_DEBIT',
    'CHECK',
    'CREDIT_CARD',
    'DEBIT_CARD',
    'CREDIT_TRANSFER',
    'CREDIT_TRANSFER_BANK',
    'DEBIT_TRANSFER_BANK',
    'DEBIT_TRANSFER_INTERBANK',
    'PROMISING_NOTE',
];
function isRecord(value: unknown): value is JsonRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
    if (typeof value === 'string' || typeof value === 'number') {
        return String(value);
    }
    return undefined;
}

function numberValue(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
        return Number(value);
    }
    return undefined;
}

function recordArray(value: unknown): JsonRecord[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value.filter(isRecord);
}

function normalizeText(value: string): string {
    return value.normalize('NFKC').trim().toLocaleLowerCase();
}

function requireDate(value: string, field: string): Date {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        throw new InvoiceWorkflowError('INVALID_DATE', `${field} debe tener formato YYYY-MM-DD`, field);
    }
    const date = new Date(`${value}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
        throw new InvoiceWorkflowError('INVALID_DATE', `${field} no es una fecha válida`, field);
    }
    return date;
}

function getId(value: unknown): string | undefined {
    if (isRecord(value)) {
        return stringValue(value.id);
    }
    return stringValue(value);
}

function invoiceNumber(raw: JsonRecord): string | undefined {
    const templateValue = Array.isArray(raw.numberTemplate)
        ? raw.numberTemplate[0]
        : raw.numberTemplate;
    const template = isRecord(templateValue) ? templateValue : {};
    const fullNumber = stringValue(template.fullNumber) ?? stringValue(raw.fullNumber);
    if (fullNumber) {
        return fullNumber;
    }
    const prefix = stringValue(template.prefix) ?? '';
    const number = stringValue(template.number) ?? stringValue(raw.number);
    return number ? `${prefix}${number}` : undefined;
}

function dueInDays(date: unknown, dueDate: unknown): number | null {
    if (typeof date !== 'string' || typeof dueDate !== 'string') {
        return null;
    }
    const from = Date.parse(`${date}T00:00:00.000Z`);
    const to = Date.parse(`${dueDate}T00:00:00.000Z`);
    if (!Number.isFinite(from) || !Number.isFinite(to)) {
        return null;
    }
    return Math.round((to - from) / 86_400_000);
}

function normalizedItem(item: JsonRecord): JsonRecord {
    return {
        id: stringValue(item.id),
        name: stringValue(item.name),
        description: stringValue(item.description),
        reference: stringValue(item.reference),
        quantity: numberValue(item.quantity),
        price: numberValue(item.price),
        discount: numberValue(item.discount) ?? 0,
        tax: recordArray(item.tax).map((tax) => ({
            id: stringValue(tax.id),
            name: stringValue(tax.name),
            percentage: numberValue(tax.percentage),
            amount: numberValue(tax.amount),
            type: stringValue(tax.type),
        })),
        subtotal: numberValue(item.subtotal),
        total: numberValue(item.total),
    };
}

export function normalizeInvoice(value: unknown): JsonRecord {
    if (!isRecord(value)) {
        throw new InvoiceWorkflowError(
            'INCONSISTENT_PROVIDER_RESPONSE',
            'Alegra devolvió una factura con un formato inesperado',
            undefined,
            undefined,
            value,
        );
    }
    const raw = value;
    const client = isRecord(raw.client) ? raw.client : {};
    const total = numberValue(raw.total);
    const id = stringValue(raw.id) ?? stringValue(raw.idLocal);
    const missing: string[] = [];
    if (!id) missing.push('id');
    if (total === undefined) missing.push('total');
    const withholdingTotal = numberValue(raw.retentionTotal) ?? numberValue(raw.withholdingTotal);
    const totalPaid = numberValue(raw.totalPaid) ?? 0;
    const items = recordArray(raw.items).map(normalizedItem);
    const calculatedSubtotal = items.reduce((sum, item) => {
        const subtotal = numberValue(item.subtotal)
            ?? ((numberValue(item.price) ?? 0) * (numberValue(item.quantity) ?? 0));
        return sum + subtotal;
    }, 0);
    const calculatedDiscounts = items.reduce((sum, item) => {
        const subtotal = (numberValue(item.price) ?? 0) * (numberValue(item.quantity) ?? 0);
        return sum + subtotal * ((numberValue(item.discount) ?? 0) / 100);
    }, 0);
    const calculatedTaxes = items.reduce((sum, item) => {
        const itemTaxes = recordArray(item.tax).reduce((taxTotal, tax) => {
            const amount = numberValue(tax.amount);
            if (amount !== undefined) {
                return taxTotal + amount;
            }
            const percentage = numberValue(tax.percentage) ?? 0;
            const base = (numberValue(item.price) ?? 0) * (numberValue(item.quantity) ?? 0)
                * (1 - (numberValue(item.discount) ?? 0) / 100);
            return taxTotal + base * percentage / 100;
        }, 0);
        return sum + itemTaxes;
    }, 0);
    const normalized = {
        internalId: id ?? null,
        idV2: stringValue(raw.idGlobal) ?? stringValue(raw.idV2) ?? null,
        number: invoiceNumber(raw) ?? null,
        status: stringValue(raw.status) ?? null,
        client: {
            id: getId(raw.client) ?? null,
            name: stringValue(client.name) ?? null,
            identification: stringValue(client.identification) ?? stringValue(client.identificationNumber) ?? null,
        },
        date: stringValue(raw.date) ?? null,
        dueDate: stringValue(raw.dueDate) ?? null,
        termDays: dueInDays(raw.date, raw.dueDate),
        items,
        subtotal: numberValue(raw.subtotal) ?? numberValue(raw.subtotalBeforeDiscount) ?? calculatedSubtotal,
        taxes: numberValue(raw.taxTotal) ?? numberValue(raw.tax) ?? calculatedTaxes,
        discounts: numberValue(raw.discountTotal) ?? numberValue(raw.discounts) ?? calculatedDiscounts,
        withholding: withholdingTotal,
        total,
        balance: numberValue(raw.balance) ?? (total === undefined ? null : total - totalPaid),
        paymentForm: stringValue(raw.paymentForm) ?? null,
        paymentMethod: stringValue(raw.paymentMethod) ?? null,
        emissionStatus: stringValue(raw.emissionStatus) ?? null,
        stamped: typeof raw.stamp === 'boolean'
            ? raw.stamp
            : Boolean(
                stringValue(raw.cufe)
                ?? stringValue(raw.CUFE)
                ?? stringValue(raw.uuid)
                ?? stringValue(raw.emissionStatus)?.startsWith('STAMPED_'),
            ),
        cufe: stringValue(raw.cufe) ?? stringValue(raw.CUFE) ?? stringValue(raw.uuid) ?? null,
        incomplete: missing,
        meaning: 'Campos resumidos de la factura; incomplete indica datos esenciales que Alegra no incluyó.',
    };
    Object.defineProperty(normalized, 'providerResponse', { value: raw, enumerable: false });
    return normalized;
}

export function createInvoiceService(requestAlegra: RequestAlegra = requestAlegraResponse) {
    const idempotentCalls = new Map<string, { fingerprint: string; result: Promise<JsonRecord> }>();

    async function call(requestArg: AlegraRequest): Promise<unknown> {
        let response: AlegraResponse;
        try {
            response = await requestAlegra(requestArg);
        } catch (error) {
            if (error instanceof AlegraApiError) {
                const providerObject = isRecord(error.providerResponse) ? error.providerResponse : {};
                const providerErrors = recordArray(providerObject.errors);
                const providerField = stringValue(providerObject.field)
                    ?? stringValue(providerErrors[0]?.field);
                const errorCode = error.status === 404 && requestArg.endpoint === 'contacts'
                    ? 'CLIENT_NOT_FOUND'
                    : error.status === 404 && requestArg.endpoint === 'items'
                        ? 'ITEM_NOT_FOUND'
                        : error.status === 404 && requestArg.endpoint === 'invoices' && requestArg.id
                            ? 'INVOICE_NOT_FOUND'
                            : `ALEGRA_HTTP_${error.status}`;
                throw new InvoiceWorkflowError(
                    errorCode,
                    error.message,
                    providerField,
                    undefined,
                    error.providerResponse,
                    error.status,
                    error.body,
                );
            }
            throw error;
        }
        if (!response.body) {
            return null;
        }
        try {
            return JSON.parse(response.body) as unknown;
        } catch {
            throw new InvoiceWorkflowError(
                'INVALID_PROVIDER_RESPONSE',
                'Alegra devolvió una respuesta que no es JSON',
                undefined,
                undefined,
                response.body,
                response.status,
            );
        }
    }

    async function findByNameOrId(
        endpoint: 'contacts' | 'items',
        id: string | undefined,
        name: string | undefined,
        identification?: string,
    ): Promise<JsonRecord> {
        if (id) {
            const result = await call({ endpoint, method: 'get', id });
            if (!isRecord(result)) {
                throw new InvoiceWorkflowError(
                    endpoint === 'contacts' ? 'CLIENT_NOT_FOUND' : 'ITEM_NOT_FOUND',
                    `No se encontró el registro ${id} en Alegra`,
                    endpoint === 'contacts' ? 'client' : 'item',
                    undefined,
                    result,
                );
            }
            return result;
        }
        if (!name && !identification) {
            throw new InvoiceWorkflowError(
                'MISSING_REFERENCE',
                'Indica el ID, nombre o identificación del cliente y el nombre, referencia o ID del ítem.',
            );
        }
        const query = endpoint === 'items' ? (name ?? identification) : (name ?? identification);
        const result = await call({
            endpoint,
            method: 'get',
            queryParams: endpoint === 'contacts'
                ? { query, name, identification, type: 'client', status: 'active', metadata: true, limit: 30 }
                : { query, name, limit: 30 },
        });
        const values = recordArray(isRecord(result) ? result.data : result);
        const totalMatches = isRecord(result) && isRecord(result.metadata)
            ? numberValue(result.metadata.total)
            : undefined;
        const needle = normalizeText(name ?? identification ?? '');
        const matches = values.filter((entry) => {
            const entryName = stringValue(entry.name) ?? '';
            const entryReference = stringValue(entry.reference) ?? '';
            const entryIdentification = stringValue(entry.identification) ?? '';
            return [entryName, entryReference, entryIdentification]
                .some((candidate) => normalizeText(candidate) === needle);
        });
        if ((values.length >= 30 || (totalMatches !== undefined && totalMatches > values.length)) && matches.length === 1) {
            throw new InvoiceWorkflowError(
                'REFERENCE_CHECK_INCOMPLETE',
                'Alegra alcanzó el límite de resultados; no se puede descartar que haya otra coincidencia.',
                endpoint === 'contacts' ? 'client' : 'item',
                undefined,
                { returned: values.length },
            );
        }
        if (matches.length !== 1) {
            const candidates = values
                .filter((entry) => [entry.name, entry.reference, entry.identification]
                    .some((candidate) => typeof candidate === 'string'
                        && normalizeText(candidate).includes(needle)))
                .slice(0, 10)
                .map((entry) => ({
                    id: stringValue(entry.id),
                    name: stringValue(entry.name),
                    reference: stringValue(entry.reference),
                    identification: stringValue(entry.identification),
                    tax: recordArray(entry.tax).map((tax) => ({
                        id: stringValue(tax.id),
                        name: stringValue(tax.name),
                        percentage: numberValue(tax.percentage),
                    })),
                }));
            const isClient = endpoint === 'contacts';
            throw new InvoiceWorkflowError(
                matches.length > 1 ? 'AMBIGUOUS_REFERENCE' : isClient ? 'CLIENT_NOT_FOUND' : 'ITEM_NOT_FOUND',
                matches.length > 1
                    ? 'La referencia coincide con varios registros; selecciona uno por ID.'
                    : isClient
                        ? 'No se encontró un cliente con esa identificación o nombre exacto. No se crearon clientes.'
                        : 'No se encontró un ítem con nombre o referencia exactos. No se crearon ítems.',
                isClient ? 'client' : 'item',
                undefined,
                { candidates },
            );
        }
        return matches[0];
    }

    function assertActive(record: JsonRecord, field: string, label: string): void {
        const status = stringValue(record.status)?.toLowerCase();
        const active = record.active;
        if (status === 'inactive' || active === false) {
            throw new InvoiceWorkflowError(`${label.toUpperCase()}_INACTIVE`, `El ${label} está inactivo`, field);
        }
        if (status !== 'active' && active !== true) {
            throw new InvoiceWorkflowError(
                `${label.toUpperCase()}_STATUS_UNVERIFIED`,
                `Alegra no confirmó que el ${label} esté activo`,
                field,
                undefined,
                record,
            );
        }
    }

    async function resolveTemplate(id: string | undefined, date: string): Promise<JsonRecord> {
        const result = await call({
            endpoint: 'number-templates',
            method: 'get',
            queryParams: { documentType: 'invoice', limit: 30 },
        });
        const templates = recordArray(result)
            .filter((entry) => stringValue(entry.documentType) === 'invoice');
        if (templates.length >= 30) {
            throw new InvoiceWorkflowError(
                'NUMBER_TEMPLATE_CHECK_INCOMPLETE',
                'Alegra alcanzó el límite de numeraciones; no se puede garantizar que la selección sea inequívoca.',
                'numberTemplate',
                undefined,
                { returned: templates.length },
            );
        }
        const selected = id
            ? templates.filter((entry) => stringValue(entry.id) === id)
            : templates.filter((entry) => entry.isDefault === true && entry.status === 'active');
        if (selected.length !== 1) {
            throw new InvoiceWorkflowError(
                selected.length > 1 ? 'AMBIGUOUS_NUMBER_TEMPLATE' : 'NUMBER_TEMPLATE_UNAVAILABLE',
                selected.length > 1
                    ? 'Hay varias plantillas de numeración elegibles; especifica el ID.'
                    : 'No se encontró una plantilla activa y preferida inequívoca para facturas.',
                'numberTemplate',
                undefined,
                { candidates: templates },
            );
        }
        const template = selected[0];
        if (template.status !== 'active') {
            throw new InvoiceWorkflowError('NUMBER_TEMPLATE_INACTIVE', 'La plantilla de numeración está inactiva.', 'numberTemplate');
        }
        if (template.autoincrement !== true) {
            throw new InvoiceWorkflowError(
                'NUMBER_TEMPLATE_MANUAL',
                'La plantilla requiere numeración manual; se detuvo porque no se asignan consecutivos automáticamente.',
                'numberTemplate',
                undefined,
                template,
            );
        }
        const startDate = stringValue(template.startDate);
        const endDate = stringValue(template.endDate);
        if ((startDate && date < startDate) || (endDate && date > endDate)) {
            throw new InvoiceWorkflowError('NUMBER_TEMPLATE_OUT_OF_RANGE', 'La fecha no está dentro de la vigencia de la numeración.', 'date');
        }
        const nextNumber = numberValue(template.nextInvoiceNumber);
        const maxNumber = numberValue(template.maxInvoiceNumber);
        if (nextNumber === undefined) {
            throw new InvoiceWorkflowError(
                'NUMBER_TEMPLATE_UNVERIFIED',
                'Alegra no devolvió el siguiente consecutivo; no se puede comprobar que la numeración esté disponible.',
                'numberTemplate',
                undefined,
                template,
            );
        }
        if (maxNumber !== undefined && nextNumber > maxNumber) {
            throw new InvoiceWorkflowError(
                'NUMBER_TEMPLATE_EXHAUSTED',
                'La numeración está agotada.',
                'numberTemplate',
                undefined,
                template,
            );
        }
        return template;
    }

    async function resolveInvoiceItems(inputs: InvoiceItemInput[]): Promise<{
        payload: JsonRecord[];
        subtotal: number;
        taxes: number;
        discounts: number;
    }> {
        if (!inputs.length) {
            throw new InvoiceWorkflowError('ITEM_REQUIRED', 'La factura debe incluir al menos un ítem', 'items');
        }
        let subtotal = 0;
        let taxes = 0;
        let discounts = 0;
        const payload: JsonRecord[] = [];
        for (const input of inputs) {
            if (input.quantity <= 0 || !Number.isFinite(input.quantity)) {
                throw new InvoiceWorkflowError('INVALID_QUANTITY', 'La cantidad debe ser mayor que cero', 'items.quantity');
            }
            if (input.price <= 0 || !Number.isFinite(input.price)) {
                throw new InvoiceWorkflowError('INVALID_PRICE', 'El precio debe ser mayor que cero', 'items.price');
            }
            const record = await findByNameOrId('items', input.id, input.name, input.reference);
            assertActive(record, 'items', 'item');
            const exactRequestedName = input.name
                ? normalizeText(stringValue(record.name) ?? '') === normalizeText(input.name)
                : true;
            const exactRequestedReference = input.reference
                ? normalizeText(stringValue(record.reference) ?? '') === normalizeText(input.reference)
                : true;
            if (!exactRequestedName || !exactRequestedReference) {
                throw new InvoiceWorkflowError(
                    'ITEM_MISMATCH',
                    'El ítem de Alegra no coincide exactamente con el nombre o la referencia solicitados.',
                    'items',
                    undefined,
                    { candidate: record },
                );
            }
            const itemTax = recordArray(record.tax);
            const taxInput = input.tax;
            const taxesForInvoice = await Promise.all((taxInput ?? itemTax).map(async (taxInputValue) => {
                const taxId = isRecord(taxInputValue)
                    ? stringValue(taxInputValue.id)
                    : undefined;
                if (!taxId) {
                    throw new InvoiceWorkflowError('TAX_CONFIGURATION_INVALID', 'El impuesto del ítem no contiene un ID válido.', 'items.tax');
                }
                const embeddedTax: JsonRecord = isRecord(taxInputValue) ? taxInputValue : { id: taxId };
                const resolvedTax = stringValue(embeddedTax.status) && numberValue(embeddedTax.percentage) !== undefined
                    ? embeddedTax
                    : await call({ endpoint: 'taxes', method: 'get', id: taxId });
                if (!isRecord(resolvedTax)) {
                    throw new InvoiceWorkflowError('TAX_NOT_FOUND', `No se encontró el impuesto ${taxId}`, 'items.tax');
                }
                assertActive(resolvedTax, 'items.tax', 'impuesto');
                return resolvedTax;
            }));
            const taxIds = taxesForInvoice.map((tax) => {
                const taxId = stringValue(tax.id);
                const percentage = numberValue(tax.percentage);
                if (!taxId || percentage === undefined || percentage < 0) {
                    throw new InvoiceWorkflowError(
                        'TAX_CONFIGURATION_INVALID',
                        'Alegra no devolvió una configuración válida para el impuesto del ítem.',
                        'items.tax',
                        undefined,
                        tax,
                    );
                }
                return { id: taxId, percentage };
            });
            const lineSubtotal = input.price * input.quantity;
            const discount = lineSubtotal * ((input.discount ?? 0) / 100);
            if (discount < 0 || discount > lineSubtotal) {
                throw new InvoiceWorkflowError('INVALID_DISCOUNT', 'El descuento debe estar entre 0% y 100%', 'items.discount');
            }
            const taxableAmount = lineSubtotal - discount;
            subtotal += lineSubtotal;
            discounts += discount;
            taxes += taxIds.reduce((sum, tax) => sum + taxableAmount * tax.percentage / 100, 0);
            payload.push({
                id: stringValue(record.id),
                name: stringValue(record.name),
                description: input.description ?? stringValue(record.description) ?? '',
                reference: stringValue(record.reference) ?? '',
                price: input.price,
                quantity: input.quantity,
                discount: input.discount ?? 0,
                tax: taxIds.map(({ id }) => ({ id })),
            });
        }
        return { payload, subtotal, taxes, discounts };
    }

    async function verifyCurrency(code: string | undefined, exchangeRate: number | undefined): Promise<JsonRecord | undefined> {
        const currencyCode = code ?? 'COP';
        const companyValue = await call({ endpoint: 'company', method: 'get' });
        if (!isRecord(companyValue)) {
            throw new InvoiceWorkflowError(
                'CURRENCY_UNVERIFIED',
                'No fue posible verificar la moneda de la empresa.',
                'currency',
                undefined,
                companyValue,
            );
        }
        const baseCurrency = isRecord(companyValue.currency)
            ? stringValue(companyValue.currency.code)
            : stringValue(companyValue.currencyCode);
        if (!baseCurrency) {
            throw new InvoiceWorkflowError(
                'CURRENCY_UNVERIFIED',
                'Alegra no devolvió la moneda base de la empresa; no se puede validar la moneda de factura.',
                'currency',
                undefined,
                companyValue,
            );
        }
        if (currencyCode === baseCurrency) {
            return undefined;
        }
        if (!exchangeRate || exchangeRate <= 0) {
            throw new InvoiceWorkflowError(
                'EXCHANGE_RATE_REQUIRED',
                'La moneda indicada difiere de la moneda de la empresa; debes proporcionar una tasa de cambio positiva.',
                'exchangeRate',
            );
        }
        const currencies = await call({ endpoint: 'currencies', method: 'get', queryParams: { code: currencyCode, limit: 30 } });
        const match = recordArray(currencies).find((currency) => stringValue(currency.code) === currencyCode);
        if (!match || (match.status !== undefined && match.status !== 'active')) {
            throw new InvoiceWorkflowError('CURRENCY_INVALID', `La moneda ${currencyCode} no está disponible en Alegra`, 'currency');
        }
        return { code: currencyCode, exchangeRate };
    }

    async function resolveClient(input: CreateInvoiceInput): Promise<JsonRecord> {
        const client = await findByNameOrId(
            'contacts',
            input.clientId,
            input.clientName,
            input.clientIdentification,
        );
        assertActive(client, 'client', 'cliente');
        return client;
    }

    async function requireActiveRecord(
        endpoint: 'sellers' | 'cost-centers' | 'retentions',
        id: string,
        field: string,
        label: string,
    ): Promise<JsonRecord> {
        const value = await call({ endpoint, method: 'get', id });
        if (!isRecord(value)) {
            throw new InvoiceWorkflowError(`${field.toUpperCase()}_NOT_FOUND`, `No se encontró el ${label} ${id}`, field, undefined, value);
        }
        assertActive(value, field, label);
        return value;
    }

    function fingerprint(payload: JsonRecord): string {
        return JSON.stringify(payload);
    }

    async function findDuplicate(
        input: CreateInvoiceInput,
        clientId: string,
        items: JsonRecord[],
        total: number,
    ): Promise<JsonRecord | undefined> {
        const result = await call({
            endpoint: 'invoices',
            method: 'get',
            queryParams: { client_id: clientId, date: input.date, limit: 30 },
        });
        const invoices = recordArray(isRecord(result) ? result.data : result);
        if (invoices.length >= 30) {
            throw new InvoiceWorkflowError(
                'DUPLICATE_CHECK_INCOMPLETE',
                'Alegra alcanzó el límite de resultados al buscar duplicados; la creación se detuvo de forma segura.',
                undefined,
                undefined,
                { returned: invoices.length },
            );
        }
        const match = invoices.find((candidate) => {
            const client = getId(candidate.client);
            const candidateTotal = numberValue(candidate.total);
            const candidateItems = recordArray(candidate.items);
            const sameItems = candidateItems.length === items.length
                && candidateItems.every((entry, index) => {
                    const expected = items[index];
                    return stringValue(entry.id) === stringValue(expected.id)
                        && numberValue(entry.quantity) === numberValue(expected.quantity)
                        && numberValue(entry.price) === numberValue(expected.price);
                });
            return client === clientId
                && candidate.date === input.date
                && (input.anotation === undefined || candidate.anotation === input.anotation)
                && sameItems
                && candidateTotal !== undefined
                && Math.abs(candidateTotal - total) <= 0.01;
        });
        return match ? normalizeInvoice(match) : undefined;
    }

    async function prepare(input: CreateInvoiceInput, status: 'draft' | 'open'): Promise<{
        client: JsonRecord;
        template: JsonRecord;
        items: JsonRecord[];
        expectedTotal: number;
        payload: JsonRecord;
    }> {
        requireDate(input.date, 'date');
        if (input.dueDate) {
            const due = requireDate(input.dueDate, 'dueDate');
            if (due < requireDate(input.date, 'date')) {
                throw new InvoiceWorkflowError('INVALID_DUE_DATE', 'La fecha de vencimiento no puede ser anterior a la fecha de factura', 'dueDate');
            }
        }
        if (!PAYMENT_FORMS.includes(input.paymentForm)) {
            throw new InvoiceWorkflowError('INVALID_PAYMENT_FORM', 'La forma de pago no es válida', 'paymentForm', PAYMENT_FORMS);
        }
        if (!PAYMENT_METHODS.includes(input.paymentMethod)) {
            throw new InvoiceWorkflowError('INVALID_PAYMENT_METHOD', 'El medio de pago no es válido para Colombia', 'paymentMethod', PAYMENT_METHODS);
        }
        const client = await resolveClient(input);
        const template = await resolveTemplate(input.numberTemplateId, input.date);
        const itemResult = await resolveInvoiceItems(input.items);
        const currency = await verifyCurrency(input.currency, input.exchangeRate);
        const seller = input.sellerId
            ? await requireActiveRecord('sellers', input.sellerId, 'seller', 'vendedor')
            : undefined;
        const costCenter = input.costCenterId
            ? await requireActiveRecord('cost-centers', input.costCenterId, 'costCenter', 'centro de costo')
            : undefined;
        const retentions = input.withholding
            ? await Promise.all(input.withholding.map(async (retention) => {
                await requireActiveRecord('retentions', retention.id, 'withholding', 'retención');
                return retention;
            }))
            : undefined;
        const expectedTotal = itemResult.subtotal - itemResult.discounts + itemResult.taxes;
        const clientId = stringValue(client.id);
        const templateId = stringValue(template.id);
        if (!clientId) {
            throw new InvoiceWorkflowError('CLIENT_ID_MISSING', 'Alegra no devolvió el ID del cliente activo', 'client', undefined, client);
        }
        if (!templateId) {
            throw new InvoiceWorkflowError('NUMBER_TEMPLATE_ID_MISSING', 'Alegra no devolvió el ID de la numeración activa', 'numberTemplate', undefined, template);
        }
        const payload: JsonRecord = {
            date: input.date,
            ...(input.dueDate ? { dueDate: input.dueDate } : {}),
            status,
            client: { id: clientId },
            numberTemplate: { id: templateId },
            paymentForm: input.paymentForm,
            paymentMethod: input.paymentMethod,
            items: itemResult.payload,
            stamp: { generateStamp: false },
            ...(currency ? { currency } : {}),
            ...(seller ? { seller: { id: stringValue(seller.id) } } : {}),
            ...(costCenter ? { costCenter: { id: stringValue(costCenter.id) } } : {}),
            ...(retentions ? { retentions } : {}),
            ...(input.observations !== undefined ? { observations: input.observations } : {}),
            ...(input.anotation !== undefined ? { anotation: input.anotation } : {}),
        };
        return { client, template, items: itemResult.payload, expectedTotal, payload };
    }

    async function create(input: CreateInvoiceInput, status: 'draft' | 'open'): Promise<JsonRecord> {
        const { client, template, items, expectedTotal, payload: invoicePayload } = await prepare(input, status);
        const clientId = stringValue(client.id) as string;
        if (status === 'draft' && template.draftNumberReservationGuaranteed !== true) {
            throw new InvoiceWorkflowError(
                'DRAFT_NUMBER_RESERVATION_UNVERIFIED',
                'Alegra no documenta que crear un borrador preserve el siguiente consecutivo. No se envió el POST para evitar reservar numeración; usa la vista previa o espera una garantía verificable de Alegra.',
                'numberTemplate',
                undefined,
                {
                    id: template.id,
                    nextInvoiceNumber: template.nextInvoiceNumber,
                    providerGuarantee: template.draftNumberReservationGuaranteed ?? null,
                },
            );
        }
        const key = input.idempotencyKey?.trim();
        const requestFingerprint = fingerprint(invoicePayload);
        if (key) {
            const previous = idempotentCalls.get(key);
            if (previous) {
                if (previous.fingerprint !== requestFingerprint) {
                    throw new InvoiceWorkflowError(
                        'IDEMPOTENCY_KEY_REUSED',
                        'La clave de idempotencia ya se utilizó con datos diferentes.',
                        'idempotencyKey',
                    );
                }
                const result = await previous.result;
                return { ...result, duplicateFound: true, created: false, idempotentReplay: true };
            }
        }

        const operation = async (): Promise<JsonRecord> => {
            const duplicate = await findDuplicate(input, clientId, items, expectedTotal);
            if (duplicate) {
                return {
                    success: true,
                    operation: `create_invoice_${status}`,
                    created: false,
                    duplicateFound: true,
                    readyForReview: duplicate.status === 'draft',
                    invoice: duplicate,
                };
            }
            const created = await call({ endpoint: 'invoices', method: 'post', queryParams: invoicePayload });
            const normalized = normalizeInvoice(created);
            const createdRecord = isRecord(created) ? created : {};
            const createdClient = getId(createdRecord.client);
            const createdItems = recordArray(createdRecord.items);
            const itemsMatch = createdItems.length === items.length
                && createdItems.every((entry, index) => stringValue(entry.id) === stringValue(items[index].id));
            const responseComplete = Boolean(
                normalized.internalId
                && normalized.number
                && normalized.total !== null
                && createdRecord.status === status
                && createdRecord.date === input.date
                && createdClient === clientId
                && itemsMatch
                && (!input.dueDate || createdRecord.dueDate === input.dueDate)
                && isRecord(createdRecord.client)
                && typeof createdRecord.client.name === 'string',
            );
            if (!responseComplete) {
                throw new InvoiceWorkflowError(
                    'INCONSISTENT_PROVIDER_RESPONSE',
                    'Alegra pudo procesar la solicitud, pero su respuesta no confirma los campos de la factura solicitados. Consulta la factura antes de reintentar.',
                    undefined,
                    undefined,
                    created,
                );
            }
            const returnedTotal = numberValue(normalized.total);
            if (returnedTotal === undefined || Math.abs(returnedTotal - expectedTotal) > 0.01) {
                throw new InvoiceWorkflowError(
                    'INCONSISTENT_TOTAL',
                    'El total devuelto por Alegra no coincide con subtotal + impuestos - descuentos; no se reintentó la creación.',
                    'total',
                    undefined,
                    { expectedTotal, invoice: created },
                );
            }
            const result = {
                success: true,
                operation: `create_invoice_${status}`,
                created: true,
                duplicateFound: false,
                readyForReview: status === 'draft',
                stamped: false,
                emailed: false,
                invoice: normalized,
            };
            return result;
        };

        if (!key) {
            return operation();
        }
        const resultPromise = operation();
        idempotentCalls.set(key, { fingerprint: requestFingerprint, result: resultPromise });
        try {
            return await resultPromise;
        } catch (error) {
            idempotentCalls.delete(key);
            throw error;
        }
    }

    async function get(id: string): Promise<JsonRecord> {
        const result = await call({ endpoint: 'invoices', method: 'get', id });
        return normalizeInvoice(result);
    }

    async function search(query: InvoiceQuery): Promise<JsonRecord> {
        if (query.id) {
            return { success: true, operation: 'get_invoice', invoice: await get(query.id) };
        }
        const queryParams: Record<string, unknown> = {
            limit: Math.min(query.limit ?? 30, 30),
        };
        if (query.client) {
            if (/^\d+$/.test(query.client)) {
                queryParams.client_id = query.client;
            } else {
                queryParams.client_name = query.client;
            }
        }
        if (query.dateFrom) {
            requireDate(query.dateFrom, 'dateFrom');
            queryParams.date_afterOrNow = query.dateFrom;
        }
        if (query.dateTo) {
            requireDate(query.dateTo, 'dateTo');
            queryParams.date_beforeOrNow = query.dateTo;
        }
        if (query.number) {
            queryParams['numberTemplate_fullNumber'] = query.number;
        }
        const result = await call({ endpoint: 'invoices', method: 'get', queryParams });
        const records = recordArray(isRecord(result) ? result.data : result);
        return {
            success: true,
            operation: 'search_invoices',
            count: records.length,
            invoices: records.map(normalizeInvoice),
        };
    }

    async function update(id: string, input: UpdateInvoiceInput): Promise<JsonRecord> {
        const existing = await get(id);
        const provider = isRecord(existing.providerResponse) ? existing.providerResponse : {};
        if (existing.stamped) {
            throw new InvoiceWorkflowError('SEALED_INVOICE', 'No se puede modificar una factura estampada', 'id');
        }
        const status = stringValue(provider.status);
        if (status !== 'draft' && status !== 'open') {
            throw new InvoiceWorkflowError('INVOICE_NOT_EDITABLE', 'Solo se pueden modificar facturas draft u open', 'status', ['draft', 'open']);
        }
        const effectiveDate = input.date ?? stringValue(provider.date);
        if (input.date) requireDate(input.date, 'date');
        const effectiveDueDate = input.dueDate ?? stringValue(provider.dueDate);
        if (effectiveDueDate) {
            const due = requireDate(effectiveDueDate, 'dueDate');
            if (effectiveDate && due < requireDate(effectiveDate, 'date')) {
                throw new InvoiceWorkflowError('INVALID_DUE_DATE', 'La fecha de vencimiento no puede ser anterior a la fecha de factura', 'dueDate');
            }
        }
        if (input.paymentForm && !PAYMENT_FORMS.includes(input.paymentForm)) {
            throw new InvoiceWorkflowError('INVALID_PAYMENT_FORM', 'La forma de pago no es válida', 'paymentForm', PAYMENT_FORMS);
        }
        if (input.paymentMethod && !PAYMENT_METHODS.includes(input.paymentMethod)) {
            throw new InvoiceWorkflowError('INVALID_PAYMENT_METHOD', 'El medio de pago no es válido para Colombia', 'paymentMethod', PAYMENT_METHODS);
        }
        const currentClientId = getId(provider.client);
        const currentTemplateId = getId(provider.numberTemplate)
            ?? getId(recordArray(provider.numberTemplate)[0]);
        const currentItems = recordArray(provider.items).map((item) => {
            const itemId = stringValue(item.id);
            const price = numberValue(item.price);
            const quantity = numberValue(item.quantity);
            if (!itemId || price === undefined || quantity === undefined) {
                throw new InvoiceWorkflowError(
                    'INVOICE_INCOMPLETE',
                    'Alegra no devolvió los ítems, precios o cantidades actuales; no se puede validar la actualización.',
                    'items',
                    undefined,
                    provider,
                );
            }
            return {
                id: itemId,
                name: stringValue(item.name),
                reference: stringValue(item.reference),
                description: stringValue(item.description),
                price,
                quantity,
                discount: numberValue(item.discount) ?? 0,
                tax: recordArray(item.tax).map((tax) => ({ id: stringValue(tax.id) ?? '' })),
            };
        });
        const paymentForm = input.paymentForm ?? stringValue(provider.paymentForm);
        const paymentMethod = input.paymentMethod ?? stringValue(provider.paymentMethod);
        if (paymentForm !== 'CASH' && paymentForm !== 'CREDIT') {
            throw new InvoiceWorkflowError('PAYMENT_FORM_UNVERIFIED', 'Alegra no devolvió una forma de pago válida para validar la actualización.', 'paymentForm');
        }
        if (!paymentMethod) {
            throw new InvoiceWorkflowError('PAYMENT_METHOD_UNVERIFIED', 'Alegra no devolvió el medio de pago para validar la actualización.', 'paymentMethod');
        }
        const currentCurrency = isRecord(provider.currency) ? stringValue(provider.currency.code) : undefined;
        const validated = await prepare({
            clientId: input.clientId ?? currentClientId,
            clientName: input.clientName,
            clientIdentification: input.clientIdentification,
            date: effectiveDate ?? '',
            dueDate: input.dueDate ?? stringValue(provider.dueDate),
            currency: input.currency ?? currentCurrency,
            exchangeRate: input.exchangeRate
                ?? (isRecord(provider.currency) ? numberValue(provider.currency.exchangeRate) : undefined),
            paymentForm,
            paymentMethod,
            numberTemplateId: input.numberTemplateId ?? currentTemplateId,
            sellerId: input.sellerId ?? getId(provider.seller),
            costCenterId: input.costCenterId ?? getId(provider.costCenter),
            observations: input.observations === undefined ? stringValue(provider.observations) : input.observations ?? undefined,
            anotation: input.anotation === undefined ? stringValue(provider.anotation) : input.anotation ?? undefined,
            withholding: input.withholding ?? recordArray(provider.retentions).map((retention) => ({
                id: stringValue(retention.id) ?? '',
                amount: numberValue(retention.amount),
            })),
            items: input.items ?? currentItems,
        }, status);
        const patch: JsonRecord = {};
        if (input.date) patch.date = input.date;
        if (input.dueDate) patch.dueDate = input.dueDate;
        if (input.paymentForm) patch.paymentForm = input.paymentForm;
        if (input.paymentMethod) patch.paymentMethod = input.paymentMethod;
        if (input.numberTemplateId) {
            const template = await resolveTemplate(input.numberTemplateId, effectiveDate ?? new Date().toISOString().slice(0, 10));
            patch.numberTemplate = { id: stringValue(template.id) };
        }
        if (input.observations !== undefined) patch.observations = input.observations;
        if (input.anotation !== undefined) patch.anotation = input.anotation;
        if (input.sellerId) patch.seller = { id: input.sellerId };
        if (input.costCenterId) patch.costCenter = { id: input.costCenterId };
        if (input.clientId || input.clientName || input.clientIdentification) {
            patch.client = { id: stringValue(validated.payload.client && isRecord(validated.payload.client) ? validated.payload.client.id : undefined) };
        }
        if (input.items) {
            patch.items = validated.payload.items;
        }
        if (input.withholding) patch.retentions = validated.payload.retentions;
        if (input.currency || input.exchangeRate) {
            if (input.currency) {
                patch.currency = validated.payload.currency ?? { code: input.currency };
            } else if (validated.payload.currency) {
                patch.currency = validated.payload.currency;
            }
        }
        if (Object.keys(patch).length === 0) {
            throw new InvoiceWorkflowError('EMPTY_UPDATE', 'Indica al menos un campo para actualizar.');
        }
        const updated = await call({ endpoint: 'invoices', method: 'put', id, queryParams: patch });
        const invoice = normalizeInvoice(updated);
        if (input.items && (numberValue(invoice.total) === undefined
            || Math.abs((numberValue(invoice.total) ?? 0) - validated.expectedTotal) > 0.01)) {
            throw new InvoiceWorkflowError(
                'INCONSISTENT_TOTAL',
                'Alegra devolvió un total distinto al subtotal + impuestos - descuentos validado; consulta la factura antes de reintentar.',
                'total',
                undefined,
                updated,
            );
        }
        if (Array.isArray(invoice.incomplete) && invoice.incomplete.length > 0) {
            throw new InvoiceWorkflowError(
                'INCONSISTENT_PROVIDER_RESPONSE',
                'Alegra aceptó la actualización, pero devolvió una respuesta parcial. Consulta la factura antes de reintentar.',
                undefined,
                undefined,
                updated,
            );
        }
        return { success: true, operation: 'update_invoice', invoice };
    }

    async function approveDraft(id: string, confirm: boolean): Promise<JsonRecord> {
        if (!confirm) {
            throw new InvoiceWorkflowError('CONFIRMATION_REQUIRED', 'Confirma explícitamente que deseas aprobar este borrador.', 'confirm');
        }
        const existing = await get(id);
        const provider = isRecord(existing.providerResponse) ? existing.providerResponse : {};
        if (provider.status !== 'draft') {
            throw new InvoiceWorkflowError('DRAFT_ONLY_APPROVAL', 'Solo se pueden aprobar facturas en estado draft.', 'status', ['draft']);
        }
        if (existing.stamped) {
            throw new InvoiceWorkflowError('SEALED_INVOICE', 'No se puede aprobar un borrador ya estampado.', 'id');
        }
        const result = await call({
            endpoint: 'invoices',
            method: 'put',
            id,
            queryParams: { status: 'open', stamp: { generateStamp: false } },
        });
        const invoice = normalizeInvoice(result);
        return { success: true, operation: 'approve_invoice_draft', stamped: false, invoice };
    }

    async function deleteDraft(id: string, confirm: boolean): Promise<JsonRecord> {
        if (!confirm) {
            throw new InvoiceWorkflowError('CONFIRMATION_REQUIRED', 'Confirma explícitamente que deseas eliminar este borrador.', 'confirm');
        }
        const invoice = await get(id);
        const provider = isRecord(invoice.providerResponse) ? invoice.providerResponse : {};
        if (provider.status !== 'draft') {
            throw new InvoiceWorkflowError('DRAFT_ONLY_DELETE', 'Alegra solo permite eliminar facturas en estado draft.', 'status', ['draft']);
        }
        if (invoice.stamped) {
            throw new InvoiceWorkflowError('SEALED_INVOICE', 'No se puede eliminar una factura electrónica estampada.', 'id');
        }
        const result = await call({ endpoint: 'invoices', method: 'delete', id });
        return { success: true, operation: 'delete_invoice_draft', id, providerResponse: result };
    }

    async function voidInvoice(id: string, cause: string, confirm: boolean): Promise<JsonRecord> {
        if (!confirm) {
            throw new InvoiceWorkflowError('CONFIRMATION_REQUIRED', 'Confirma explícitamente la anulación de la factura.', 'confirm');
        }
        if (!cause.trim()) {
            throw new InvoiceWorkflowError('VOID_CAUSE_REQUIRED', 'Indica la causa de anulación.', 'cause');
        }
        const existing = await get(id);
        if (existing.status === 'void') {
            throw new InvoiceWorkflowError('INVOICE_ALREADY_VOID', 'La factura ya está anulada.', 'id');
        }
        const result = await call({ endpoint: 'invoices', method: 'post', id, action: 'void', queryParams: { cause } });
        return { success: true, operation: 'void_invoice', id, providerResponse: result };
    }

    async function stamp(id: string, confirm: boolean): Promise<JsonRecord> {
        if (!confirm) {
            throw new InvoiceWorkflowError('CONFIRMATION_REQUIRED', 'Confirma explícitamente la emisión electrónica ante la DIAN.', 'confirm');
        }
        const existing = await get(id);
        if (existing.status !== 'draft' && existing.status !== 'open') {
            throw new InvoiceWorkflowError('INVOICE_NOT_STAMPABLE', 'Solo se pueden emitir facturas draft u open.', 'status', ['draft', 'open']);
        }
        if (existing.stamped) {
            throw new InvoiceWorkflowError('INVOICE_ALREADY_STAMPED', 'La factura ya aparece como emitida electrónicamente.', 'id');
        }
        const result = await call({ endpoint: 'invoices', method: 'post', action: 'stamp', queryParams: { ids: [id] } });
        const data = isRecord(result) ? recordArray(result.data) : [];
        const item = data.find((entry) => stringValue(entry.id) === id);
        if (!item || item.success !== true) {
            throw new InvoiceWorkflowError(
                'STAMP_FAILED',
                stringValue(item?.message) ?? 'Alegra no confirmó la emisión de la factura.',
                undefined,
                undefined,
                result,
            );
        }
        return { success: true, operation: 'stamp_invoice', id, providerResponse: item };
    }

    async function email(id: string, emails: string[], confirm: boolean): Promise<JsonRecord> {
        if (!confirm) {
            throw new InvoiceWorkflowError('CONFIRMATION_REQUIRED', 'Confirma explícitamente el envío por correo.', 'confirm');
        }
        if (!emails.length) {
            throw new InvoiceWorkflowError('EMAIL_REQUIRED', 'Indica al menos una dirección de correo.', 'emails');
        }
        const invoice = await get(id);
        if (invoice.status === 'draft') {
            throw new InvoiceWorkflowError('DRAFT_EMAIL_FORBIDDEN', 'Los borradores no se envían por correo.', 'id');
        }
        const result = await call({
            endpoint: 'invoices',
            method: 'post',
            id,
            action: 'email',
            queryParams: { emails },
        });
        return { success: true, operation: 'email_invoice', id, providerResponse: result };
    }

    async function preview(input: CreateInvoiceInput): Promise<JsonRecord> {
        const { payload } = await prepare(input, 'draft');
        const result = await call({
            endpoint: 'invoices',
            method: 'post',
            action: 'preview',
            queryParams: payload,
        });
        return { success: true, operation: 'preview_invoice', preview: result };
    }

    return { create, get, search, update, deleteDraft, voidInvoice, stamp, email, approveDraft, preview };
}

export function formatInvoiceError(error: unknown, operation: string): JsonRecord {
    if (error instanceof InvoiceWorkflowError) {
        return {
            success: false,
            operation,
            errorCode: error.errorCode,
            message: error.message,
            ...(error.field ? { field: error.field } : {}),
            ...(error.acceptedValues ? { acceptedValues: error.acceptedValues } : {}),
            ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
            ...(error.providerResponse !== undefined ? { providerResponse: error.providerResponse } : {}),
            ...(error.providerBody !== undefined ? { providerBody: error.providerBody } : {}),
        };
    }
    if (error instanceof AlegraApiError) {
        return {
            success: false,
            operation,
            errorCode: `ALEGRA_HTTP_${error.status}`,
            message: error.message,
            httpStatus: error.status,
            providerResponse: error.providerResponse,
            providerBody: error.body,
        };
    }
    return {
        success: false,
        operation,
        errorCode: 'INTERNAL_ERROR',
        message: error instanceof Error ? error.message : String(error),
    };
}
