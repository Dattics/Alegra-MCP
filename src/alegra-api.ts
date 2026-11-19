import { getAlegraAuthHeaders } from './auth.js';
import { logger } from './logger.js';

export const ALEGRA_ENDPOINTS = [
    'invoices',
    'contacts',
    'items',
    'credit-notes',
    'remissions',
    'purchase-orders',
    'estimates',
    'income-debit-notes',
    'global-invoices',
    'transportation-receipts',
    'recurring-invoices',
    'payments',
    'bills',
    'debit-notes',
    'recurring-payments',
    'warehouses',
    'warehouse-transfers',
    'inventory-adjustments',
    'price-lists',
    'custom-fields',
    'variant-attributes',
    'item-categories',
    'sellers',
    'categories',
    'cost-centers',
    'journals',
    'bank-accounts',
    'reconciliations',
    'taxes',
    'retentions',
    'currencies',
    'terms',
    'company',
    'users',
    'number-templates',
    'webhooks-subscriptions',
    'additional-charges',
] as const;

export type AlegraEndpoint = (typeof ALEGRA_ENDPOINTS)[number];
export type AlegraMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

export type AlegraAction = 'preview' | 'stamp' | 'void' | 'email' | 'open';

export interface AlegraRequest {
    endpoint: AlegraEndpoint;
    method: AlegraMethod;
    id?: string;
    action?: AlegraAction;
    queryParams?: Record<string, unknown>;
}

export class AlegraApiError extends Error {
    readonly providerResponse: unknown;

    constructor(
        message: string,
        readonly status: number,
        readonly statusText: string,
        readonly body: string,
        readonly method: string,
        readonly path: string,
    ) {
        super(message);
        this.name = 'AlegraApiError';
        try {
            this.providerResponse = JSON.parse(body);
        } catch {
            this.providerResponse = body;
        }
    }
}

const BASE_URL = 'https://api.alegra.com/api/v1/';
const REQUEST_TIMEOUT_MS = 30_000;

function appendQueryValue(params: URLSearchParams, key: string, value: unknown): void {
    if (value === null || value === undefined) {
        return;
    }

    if (Array.isArray(value)) {
        for (const item of value) {
            appendQueryValue(params, key, item);
        }
        return;
    }

    const serialized = typeof value === 'object' ? JSON.stringify(value) : String(value);
    if (serialized !== undefined) {
        params.append(key, serialized);
    }
}

export async function requestAlegra(
    request: AlegraRequest,
    fetchImpl: typeof fetch = fetch,
): Promise<string> {
    const result = await requestAlegraResponse(request, fetchImpl);

    if (!result.body) {
        return 'La solicitud se completó correctamente. Alegra no devolvió contenido.';
    }

    try {
        return JSON.stringify(JSON.parse(result.body), null, 2);
    } catch {
        return result.body;
    }
}

export interface AlegraResponse {
    status: number;
    statusText: string;
    body: string;
}

function requestPath(request: AlegraRequest): string {
    const { endpoint, id, action } = request;
    if (!action) {
        return id ? `${endpoint}/${encodeURIComponent(id)}` : endpoint;
    }

    if (endpoint !== 'invoices') {
        throw new Error('Las acciones especiales solo están disponibles para facturas.');
    }

    if (action === 'preview' || action === 'stamp') {
        if (id) {
            throw new Error(`La acción ${action} no acepta un ID de factura.`);
        }
        return `invoices/${action}`;
    }

    if (!id) {
        throw new Error(`La acción ${action} requiere un ID de factura.`);
    }

    return `invoices/${encodeURIComponent(id)}/${action}`;
}

export async function requestAlegraResponse(
    request: AlegraRequest,
    fetchImpl: typeof fetch = fetch,
): Promise<AlegraResponse> {
    const { method, queryParams } = request;
    const path = requestPath(request);
    const url = new URL(path, BASE_URL);

    if (method === 'get' || method === 'delete') {
        for (const [key, value] of Object.entries(queryParams ?? {})) {
            appendQueryValue(url.searchParams, key, value);
        }
    }
    const options: RequestInit = {
        method: method.toUpperCase(),
        headers: getAlegraAuthHeaders(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    };

    if (method === 'post' || method === 'put' || method === 'patch') {
        options.body = JSON.stringify(queryParams ?? {});
    }

    logger.info('Solicitud a Alegra', { method: options.method, endpoint: path });

    const response = await fetchImpl(url, options);
    const body = await response.text();

    logger.info('Respuesta de Alegra', { method: options.method, endpoint: path, status: response.status });

    if (!response.ok) {
        throw new AlegraApiError(
            `La API de Alegra respondió ${response.status} ${response.statusText}`,
            response.status,
            response.statusText,
            body,
            method.toUpperCase(),
            path,
        );
    }

    return { status: response.status, statusText: response.statusText, body };
}
