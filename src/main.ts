#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import { ALEGRA_ENDPOINTS, requestAlegra } from './alegra-api.js';
import {
    createInvoiceService,
    formatInvoiceError,
    type CreateInvoiceInput,
    type UpdateInvoiceInput,
} from './invoice-service.js';
import { logger } from './logger.js';

const endpointSchema = z.enum(ALEGRA_ENDPOINTS)
    .describe('Recurso de Alegra, por ejemplo invoices, contacts o items.');
const idSchema = z.string().min(1).optional()
    .describe('Identificador del registro; omítalo para consultar o crear colecciones.');
const queryParamsSchema = z.record(z.string(), z.unknown()).optional()
    .describe('Parámetros de consulta para GET/DELETE o cuerpo JSON para POST/PUT/PATCH.');

const readInputSchema = z.object({
    endpoint: endpointSchema,
    id: idSchema,
    queryParams: queryParamsSchema,
});

const writeInputSchema = z.object({
    endpoint: endpointSchema,
    method: z.enum(['post', 'put', 'patch'])
        .describe('POST crea; PUT reemplaza; PATCH actualiza parcialmente.'),
    id: idSchema,
    queryParams: queryParamsSchema,
});

const deleteInputSchema = z.object({
    endpoint: endpointSchema,
    id: z.string().min(1).describe('Identificador del registro que se eliminará.'),
    queryParams: queryParamsSchema,
});

const legacyInputSchema = z.object({
    endpoint: endpointSchema,
    method: z.enum(['get', 'post', 'put', 'patch', 'delete']).default('get'),
    id: idSchema,
    queryParams: queryParamsSchema,
});

const paymentMethodSchema = z.enum([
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
]);

const invoiceCreateSchema = z.object({
    clientId: z.string().min(1).optional().describe('ID de un cliente existente y activo.'),
    clientName: z.string().min(1).optional().describe('Nombre exacto de un cliente existente; nunca se crea un cliente.'),
    clientIdentification: z.string().min(1).optional().describe('Identificación exacta del cliente.'),
    date: z.string().describe('Fecha de factura YYYY-MM-DD.'),
    dueDate: z.string().optional().describe('Vencimiento explícito YYYY-MM-DD; no se deriva automáticamente del plazo.'),
    currency: z.string().optional().describe('Código ISO de moneda; por defecto se valida COP.'),
    exchangeRate: z.number().positive().optional(),
    paymentForm: z.enum(['CASH', 'CREDIT'])
        .describe('Forma de pago DIAN: CASH contado o CREDIT crédito; no es el medio de pago.'),
    paymentMethod: paymentMethodSchema
        .describe('Medio/instrumento de pago DIAN, p. ej. CASH, CREDIT_CARD o DEBIT_TRANSFER.'),
    numberTemplateId: z.string().min(1).optional()
        .describe('ID de numeración activa. Si se omite, solo se usa la numeración preferida inequívoca.'),
    sellerId: z.string().min(1).optional(),
    costCenterId: z.string().min(1).optional(),
    observations: z.string().optional(),
    anotation: z.string().optional().describe('Referencia o anotación visible de la factura.'),
    withholding: z.array(z.object({
        id: z.string().min(1),
        amount: z.number().nonnegative().optional(),
    })).optional(),
    items: z.array(z.object({
        id: z.string().min(1).optional(),
        name: z.string().min(1).optional().describe('Nombre exacto del ítem existente.'),
        reference: z.string().min(1).optional(),
        description: z.string().optional(),
        price: z.number().positive(),
        quantity: z.number().positive(),
        discount: z.number().min(0).max(100).optional().describe('Descuento porcentual de la línea.'),
        tax: z.array(z.object({ id: z.string().min(1) })).optional()
            .describe('Impuestos explícitos. [] significa sin impuestos; si se omite se validan los impuestos configurados en el ítem.'),
    })).min(1),
    idempotencyKey: z.string().min(1).max(200).optional()
        .describe('Clave opcional para evitar reintentos duplicados.'),
});

const invoiceUpdateSchema = z.object({
    id: z.string().min(1),
    clientId: z.string().min(1).optional(),
    clientName: z.string().min(1).optional(),
    clientIdentification: z.string().min(1).optional(),
    date: z.string().optional(),
    dueDate: z.string().optional(),
    currency: z.string().optional(),
    exchangeRate: z.number().positive().optional(),
    paymentForm: z.enum(['CASH', 'CREDIT']).optional(),
    paymentMethod: paymentMethodSchema.optional(),
    numberTemplateId: z.string().min(1).optional(),
    sellerId: z.string().min(1).optional(),
    costCenterId: z.string().min(1).optional(),
    observations: z.string().nullable().optional(),
    anotation: z.string().nullable().optional(),
    withholding: z.array(z.object({ id: z.string().min(1), amount: z.number().nonnegative().optional() })).optional(),
    items: z.array(z.object({
        id: z.string().min(1).optional(),
        name: z.string().min(1).optional(),
        reference: z.string().min(1).optional(),
        description: z.string().optional(),
        price: z.number().positive(),
        quantity: z.number().positive(),
        discount: z.number().min(0).max(100).optional(),
        tax: z.array(z.object({ id: z.string().min(1) })).optional(),
    })).min(1).optional(),
});

const invoiceService = createInvoiceService();

function invoiceResult(operation: string, action: () => Promise<unknown>, resourceId?: string) {
    return async () => {
        try {
            const result = await action();
            const resultRecord = typeof result === 'object' && result !== null
                ? result as Record<string, unknown>
                : {};
            const invoiceRecord = typeof resultRecord.invoice === 'object' && resultRecord.invoice !== null
                ? resultRecord.invoice as Record<string, unknown>
                : {};
            logger.info('Auditoría Alegra', {
                operation,
                resource: 'invoices',
                resourceId: resourceId ?? String(invoiceRecord.internalId ?? ''),
                timestamp: new Date().toISOString(),
                result: 'success',
            });
            return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
            const result = formatInvoiceError(error, operation);
            logger.error('Falló operación de factura', {
                operation,
                errorCode: result.errorCode,
                httpStatus: result.httpStatus,
            });
            logger.info('Auditoría Alegra', {
                operation,
                resource: 'invoices',
                resourceId,
                timestamp: new Date().toISOString(),
                result: 'failure',
            });
            return {
                content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
                isError: true,
            };
        }
    };
}

function toolError(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Falló la solicitud a Alegra', {
        error: error instanceof Error ? error.name : 'UnknownError',
    });
    return {
        content: [{ type: 'text' as const, text: `Error: ${message}` }],
        isError: true,
    };
}

function createServer(): McpServer {
    const server = new McpServer(
        { name: 'Alegra-MCP', version: '2.0.0' },
        { maxToolInputElements: 10_000 },
    );

    server.registerPrompt(
        'ultimas-facturas',
        {
            title: 'Listar las 5 facturas de venta más recientes',
            description: 'Solicita las últimas 5 facturas emitidas.',
        },
        () => ({
            messages: [{
                role: 'user',
                content: { type: 'text', text: 'Muéstrame las últimas 5 facturas de venta.' },
            }],
        }),
    );

    server.registerPrompt(
        'buscar-contacto',
        {
            title: 'Buscar un contacto por su nombre',
            description: 'Busca un cliente específico por nombre.',
        },
        () => ({
            messages: [{
                role: 'user',
                content: { type: 'text', text: 'Encuentra el contacto con el nombre "Cliente Ejemplo S.A.S".' },
            }],
        }),
    );

    server.registerPrompt(
        'detalle-item',
        {
            title: 'Obtener detalles de un ítem por su ID',
            description: 'Recupera un producto o servicio por su identificador.',
        },
        () => ({
            messages: [{
                role: 'user',
                content: { type: 'text', text: 'Obtén los detalles del ítem con ID 15.' },
            }],
        }),
    );

    server.registerPrompt(
        'borrador-factura',
        {
            title: 'Crear un borrador de factura de venta',
            description: 'Prepara un borrador con el cliente y el ítem indicados.',
        },
        () => ({
            messages: [{
                role: 'user',
                content: {
                    type: 'text',
                    text: 'Crea un borrador de factura para el cliente con ID 1, con el ítem de ID 4 (cantidad 2, precio 50000).',
                },
            }],
        }),
    );

    server.registerPrompt(
        'cuentas-bancarias',
        {
            title: 'Listar las cuentas bancarias',
            description: 'Consulta las cuentas bancarias registradas.',
        },
        () => ({
            messages: [{
                role: 'user',
                content: { type: 'text', text: 'Lista todas las cuentas bancarias registradas.' },
            }],
        }),
    );

    server.registerTool(
        'invoice_create_draft',
        {
            title: 'Crear borrador de factura',
            description: 'Valida referencias existentes e intenta crear una factura draft sin emitirla ni enviarla. Se detiene antes del POST si Alegra no garantiza que el borrador no consuma numeración. Nunca crea clientes o ítems.',
            inputSchema: invoiceCreateSchema,
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: true,
            },
        },
        async (input) => invoiceResult('create_invoice_draft', () => invoiceService.create(input as CreateInvoiceInput, 'draft'))(),
    );

    server.registerTool(
        'invoice_create_open',
        {
            title: 'Crear factura abierta',
            description: 'Crea una factura en estado open sin emitirla ni enviarla por correo. Nunca crea clientes o ítems.',
            inputSchema: invoiceCreateSchema,
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: true,
            },
        },
        async (input) => invoiceResult('create_invoice_open', () => invoiceService.create(input as CreateInvoiceInput, 'open'))(),
    );

    server.registerTool(
        'invoice_get',
        {
            title: 'Consultar factura',
            description: 'Consulta una factura por ID y devuelve sus campos principales normalizados.',
            inputSchema: z.object({ id: z.string().min(1) }),
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        },
        async ({ id }) => invoiceResult('get_invoice', () => invoiceService.get(id), id)(),
    );

    server.registerTool(
        'invoice_search',
        {
            title: 'Buscar facturas',
            description: 'Busca facturas por ID, cliente, rango de fecha o número completo; devuelve una lista normalizada.',
            inputSchema: z.object({
                id: z.string().min(1).optional(),
                client: z.string().min(1).optional(),
                dateFrom: z.string().optional(),
                dateTo: z.string().optional(),
                number: z.string().min(1).optional(),
                limit: z.number().int().min(1).max(30).optional(),
            }),
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        },
        async (input) => invoiceResult('search_invoices', () => invoiceService.search(input), input.id)(),
    );

    server.registerTool(
        'invoice_update',
        {
            title: 'Actualizar factura',
            description: 'Valida y actualiza una factura no estampada. Las facturas selladas no se pueden modificar.',
            inputSchema: invoiceUpdateSchema,
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        },
        async ({ id, ...input }) => invoiceResult('update_invoice', () => invoiceService.update(id, input as UpdateInvoiceInput), id)(),
    );

    server.registerTool(
        'invoice_delete_draft',
        {
            title: 'ELIMINAR BORRADOR DE FACTURA',
            description: 'Acción destructiva: elimina únicamente una factura draft no estampada. Requiere confirm=true.',
            inputSchema: z.object({ id: z.string().min(1), confirm: z.boolean() }),
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        },
        async ({ id, confirm }) => invoiceResult('delete_invoice_draft', () => invoiceService.deleteDraft(id, confirm), id)(),
    );

    server.registerTool(
        'invoice_void',
        {
            title: 'ANULAR FACTURA',
            description: 'Acción destructiva: anula una factura mediante el endpoint oficial de Alegra. Requiere causa y confirm=true.',
            inputSchema: z.object({ id: z.string().min(1), cause: z.string().min(1), confirm: z.boolean() }),
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        },
        async ({ id, cause, confirm }) => invoiceResult('void_invoice', () => invoiceService.voidInvoice(id, cause, confirm), id)(),
    );

    server.registerTool(
        'invoice_stamp',
        {
            title: 'EMITIR FACTURA ELECTRÓNICA',
            description: 'Acción irreversible ante la DIAN: estampa electrónicamente una factura mediante Alegra. Solo se ejecuta con confirm=true explícito.',
            inputSchema: z.object({ id: z.string().min(1), confirm: z.boolean() }),
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        },
        async ({ id, confirm }) => invoiceResult('stamp_invoice', () => invoiceService.stamp(id, confirm), id)(),
    );

    server.registerTool(
        'invoice_email',
        {
            title: 'ENVIAR FACTURA POR CORREO',
            description: 'Envía una factura no borrador a las direcciones indicadas. Requiere confirm=true explícito.',
            inputSchema: z.object({
                id: z.string().min(1),
                emails: z.array(z.string().email()).min(1),
                confirm: z.boolean(),
            }),
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        },
        async ({ id, emails, confirm }) => invoiceResult('email_invoice', () => invoiceService.email(id, emails, confirm), id)(),
    );

    server.registerTool(
        'invoice_approve_draft',
        {
            title: 'Aprobar borrador de factura',
            description: 'Cambia un borrador a estado open sin estamparlo ni enviarlo. Requiere confirm=true.',
            inputSchema: z.object({ id: z.string().min(1), confirm: z.boolean() }),
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        },
        async ({ id, confirm }) => invoiceResult('approve_invoice_draft', () => invoiceService.approveDraft(id, confirm), id)(),
    );

    server.registerTool(
        'invoice_preview',
        {
            title: 'Previsualizar factura',
            description: 'Genera la URL de vista previa de un documento sin crear, estampar ni enviar la factura.',
            inputSchema: invoiceCreateSchema.omit({ idempotencyKey: true }),
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        },
        async (input) => invoiceResult('preview_invoice', () => invoiceService.preview(input as CreateInvoiceInput))(),
    );

    server.registerTool(
        'alegra_read',
        {
            title: 'Consultar Alegra',
            description: 'Consulta una colección o un registro de Alegra sin modificar datos.',
            inputSchema: readInputSchema,
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: true,
            },
        },
        async ({ endpoint, id, queryParams }) => {
            try {
                const text = await requestAlegra({ endpoint, method: 'get', id, queryParams });
                return { content: [{ type: 'text' as const, text }] };
            } catch (error) {
                return toolError(error);
            }
        },
    );

    server.registerTool(
        'alegra_write',
        {
            title: 'Crear o actualizar en Alegra',
            description: 'Crea o modifica un registro de Alegra mediante POST, PUT o PATCH.',
            inputSchema: writeInputSchema,
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: true,
            },
        },
        async ({ endpoint, method, id, queryParams }) => {
            try {
                if (endpoint === 'invoices') {
                    return invoiceToolError('UNSAFE_GENERIC_INVOICE_MUTATION', 'Usa las herramientas específicas de facturas para validar y confirmar esta operación.');
                }
                const text = await requestAlegra({ endpoint, method, id, queryParams });
                return { content: [{ type: 'text' as const, text }] };
            } catch (error) {
                return toolError(error);
            }
        },
    );

    server.registerTool(
        'alegra_delete',
        {
            title: 'Eliminar un registro de Alegra',
            description: 'Elimina un registro específico. Requiere el ID del registro.',
            inputSchema: deleteInputSchema,
            annotations: {
                readOnlyHint: false,
                destructiveHint: true,
                idempotentHint: false,
                openWorldHint: true,
            },
        },
        async ({ endpoint, id, queryParams }) => {
            try {
                if (endpoint === 'invoices') {
                    return invoiceToolError('UNSAFE_GENERIC_INVOICE_MUTATION', 'Usa invoice_delete_draft o invoice_void para acciones permitidas sobre facturas.');
                }
                const text = await requestAlegra({ endpoint, method: 'delete', id, queryParams });
                return { content: [{ type: 'text' as const, text }] };
            } catch (error) {
                return toolError(error);
            }
        },
    );

    server.registerTool(
        'AlegraAPI',
        {
            title: 'Alegra API (compatibilidad heredada)',
            description: 'Herramienta heredada. Para nuevas integraciones usa alegra_read, alegra_write o alegra_delete.',
            inputSchema: legacyInputSchema,
            annotations: {
                readOnlyHint: false,
                destructiveHint: true,
                idempotentHint: false,
                openWorldHint: true,
            },
        },
        async ({ endpoint, method, id, queryParams }) => {
            try {
                if (endpoint === 'invoices' && method !== 'get') {
                    return invoiceToolError('UNSAFE_GENERIC_INVOICE_MUTATION', 'Usa las herramientas específicas de facturas para validar y confirmar esta operación.');
                }
                const text = await requestAlegra({
                    endpoint,
                    method,
                    id,
                    queryParams,
                });
                return { content: [{ type: 'text' as const, text }] };
            } catch (error) {
                return toolError(error);
            }
        },
    );

    return server;
}

function invoiceToolError(errorCode: string, message: string) {
    return {
        content: [{
            type: 'text' as const,
            text: JSON.stringify({ success: false, operation: 'invoice_mutation', errorCode, message }),
        }],
        isError: true,
    };
}

logger.info('Iniciando servidor MCP para Alegra');
const handle = serveStdio(createServer, {
    legacy: 'reject',
    onerror: (error) => logger.error('Error de transporte MCP', {
        error: error instanceof Error ? error.message : String(error),
    }),
});

process.on('SIGINT', () => {
    void handle.close();
});

process.on('SIGTERM', () => {
    void handle.close();
});
