# Alegra MCP

Servidor local del [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) para consultar y administrar recursos de la API de Alegra.
Usa el SDK TypeScript v2 y el transporte estándar `stdio`. Solo acepta el protocolo moderno MCP `2026-07-28`; los clientes legacy son rechazados.
La salida estándar queda reservada para el protocolo.

## Requisitos

- Node.js 20 o posterior.
- Usuario y token de API de Alegra.

## Configuración en un cliente MCP

Configura las credenciales como variables de entorno del proceso. Por ejemplo, en VS Code:

```json
{
  "servers": {
    "Alegra": {
      "command": "npx",
      "args": ["-y", "@juancsanchez/alegra-mcp"],
      "env": {
        "ALEGRA_USER": "su-correo@dominio.com",
        "ALEGRA_TOKEN": "su_token_de_api"
      }
    }
  }
}
```

Consulta la documentación del cliente MCP para conocer su formato exacto de configuración. No guardes credenciales en el repositorio ni compartas el archivo de configuración.

## Herramientas

- `alegra_read`: consulta colecciones y registros. Marcada como solo lectura.
- `alegra_write`, `alegra_delete` y `AlegraAPI`: CRUD de otros recursos; las mutaciones de `invoices` se rechazan para evitar saltarse validaciones y confirmaciones.
- `invoice_create_draft` y `invoice_create_open`: separan facturas `draft` y `open`; no emiten ni envían correo. En el borrador se envía `stamp.generateStamp: false` solo si Alegra garantiza que no se consume numeración. La API actual no expone esa garantía, por lo que la herramienta devuelve `DRAFT_NUMBER_RESERVATION_UNVERIFIED` y no envía el `POST`. La factura `open` sí se puede crear sin emitir.
- `invoice_get` e `invoice_search`: consultan por ID o filtran por cliente, fechas y número completo. Devuelven campos normalizados (ID interno/V2, número, estado, cliente/NIT, fechas, ítems, subtotal, impuestos, descuentos, total, saldo, pagos, emisión y CUFE), con `incomplete` si faltan datos esenciales.
- `invoice_update`: valida referencias y totales antes de actualizar y bloquea facturas estampadas.
- `invoice_approve_draft`: cambia explícitamente un borrador a `open`, sin estamparlo.
- `invoice_preview`: solicita una vista previa sin crear una factura.
- `invoice_delete_draft` y `invoice_void`: acciones destructivas separadas; la eliminación solo acepta borradores no estampados y la anulación usa el endpoint oficial.
- `invoice_stamp` y `invoice_email`: acciones independientes que exigen `confirm: true`. Estampar es una emisión electrónica ante la DIAN; enviar correo tiene efecto externo. Nunca se realizan al crear.

Las herramientas de creación resuelven únicamente clientes e ítems ya existentes y activos. No crean registros de catálogo; si la coincidencia del cliente o ítem no es única o exacta, informan candidatos y detienen el flujo. También verifican plantilla activa y consecutivo disponible, vigencia de fechas, moneda de la empresa, impuestos y sumas antes de enviar el `POST`. Alegra documenta que la numeración automática asigna el siguiente consecutivo, pero no documenta que los borradores lo dejen intacto; por seguridad, la creación de borradores falla cerrada hasta que pueda verificarse esa garantía.

### Campos colombianos

- `paymentForm` es la **forma de pago de la DIAN**: `CASH` (contado) o `CREDIT` (crédito).
- `paymentMethod` es el **medio o instrumento de pago**, p. ej. `CASH`, `CREDIT_CARD` o `DEBIT_TRANSFER`; no representa crédito frente a contado.
- `numberTemplate` es la plantilla de numeración existente, con prefijo y siguiente consecutivo. Si no se indica ID, se exige una numeración preferida inequívoca.
- `dueDate` se envía literalmente cuando se proporciona; no se calcula automáticamente a partir de un plazo. Para solicitar “30 días”, el llamador debe proporcionar la fecha de vencimiento calculada.
- Cada línea acepta `tax: []` para excluir impuestos o una lista de IDs de impuestos activos. Si `tax` se omite, se validan y usan los impuestos configurados en el ítem de Alegra.
- `withholding` se traduce al atributo `retentions` de la API. Se admiten `seller`, `client`, `costCenter`, `observations` y `anotation`.
- Los estados internos admitidos en el flujo son `draft`, `open`, `closed` y `void`. El estampado se informa por separado mediante el estado de emisión, CUFE y `stamped`.

Los errores de factura son JSON estructurado con `success: false`, `operation`, `errorCode`, `message` y, cuando aplica, `field`, `acceptedValues`, `httpStatus`, `providerResponse` y el cuerpo original `providerBody`. Las respuestas de éxito no incluyen el objeto crudo completo de contacto o factura.

Las herramientas de creación aceptan `idempotencyKey` opcional y buscan duplicados recientes por cliente, fecha, referencia, ítems, cantidades y total antes de crear. La clave evita reintentos concurrentes/repetidos dentro del proceso MCP; la búsqueda en Alegra cubre reintentos posteriores. Si la consulta de posibles duplicados llega al límite documentado de Alegra o no permite descartar duplicados, la operación falla de forma segura.

Los recursos admitidos incluyen facturas, contactos, ítems, notas crédito, órdenes de compra, pagos, bodegas, cuentas bancarias, impuestos y otros recursos disponibles en la API de Alegra.

Para `GET` y `DELETE`, `queryParams` se convierte en parámetros URL. Para `POST`, `PUT` y `PATCH`, `queryParams` se envía como cuerpo JSON. Los logs de auditoría de facturas registran operación, recurso, ID, timestamp y resultado, sin parámetros, cuerpos de factura ni credenciales.

## Desarrollo

```bash
npm install
npm test
npm start
```

`npm run build` compila el servidor en `build/`. Las pruebas ejercitan la construcción de URLs, autenticación, cuerpos JSON, errores HTTP y la aceptación del protocolo moderno junto con el rechazo de clientes legacy, sin conectarse a una cuenta real de Alegra.
