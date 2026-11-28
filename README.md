# MD Vet · Gestión

App web (PC y celular, instalable como app) para la Veterinaria: caja por unidad (Sociedad, Diego, Mariela, B) y consolidado, facturación electrónica ARCA, cuenta corriente de proveedores y conciliaciones de banco, posnet y tarjeta.

## Cómo está armada

| Parte | Dónde vive | Qué hace |
|---|---|---|
| `index.html`, `manifest.json`, `sw.js`, íconos | GitHub Pages | La app (no tiene datos ni claves secretas) |
| Base de datos + usuarios | Supabase, proyecto `mdvet-gestion` (org ASyA, región São Paulo) | Datos, permisos por rol (RLS), auditoría |
| `supabase/functions/arca/index.ts` | Supabase Edge Function `arca` (ya desplegada) | Firma con el certificado (WSAA) y pide el CAE (WSFEv1) |

La clave `sb_publishable_…` que está en `index.html` es pública por diseño. Lo que protege los datos son los permisos de la base: sin usuario habilitado no se ve nada.

### Roles
- **Administrador** (Diego, Mariela): todo.
- **Mostrador**: carga cobros y gastos (incluida B), facturas de proveedores, emite facturas y hace el arqueo. Ve saldos de cajas y posnet y los últimos 7 días de movimientos. No ve resultados, bancos ni conciliaciones. Solo puede corregir lo que cargó en el día y no puede cargar con fecha de más de 3 días atrás.
- **Estudio**: solo lectura y exportación.

Todo alta, cambio o baja queda en la Auditoría (Configuración → Auditoría). Un comprobante con CAE no se puede borrar ni modificar: se anula con nota de crédito.

## Puesta en marcha

### 1. Supabase (dashboard → proyecto `mdvet-gestion`)
1. **Authentication → Sign In / Providers → Email**: desactivar *Allow new users to sign up*. Así nadie se puede registrar solo.
2. **Authentication → Users → Add user**: crear **primero tu usuario**. El primer usuario queda como Administrador automáticamente. Después crear el resto (Diego, Mariela, mostrador) y asignarles el rol desde la app, en Configuración → Usuarios.
3. **Authentication → URL Configuration**: poner la URL de GitHub Pages en *Site URL* y en *Redirect URLs* (sirve para "olvidé mi contraseña").

### 2. GitHub Pages
1. Crear el repositorio `asyaconsultores/mdvet-gestion`.
2. Subir estos archivos a la raíz del repositorio.
3. **Settings → Pages → Deploy from a branch → main / (root)**.

Queda en `https://asyaconsultores.github.io/mdvet-gestion/`. En el celular: abrir la URL → menú → "Agregar a pantalla de inicio".

### 3. Certificados ARCA (uno por CUIT: Sociedad, Diego, Mariela)
Por cada CUIT:

```bash
openssl genrsa -out soc.key 2048
openssl req -new -key soc.key -subj "/C=AR/O=VETERINARIA SA/CN=mdvet/serialNumber=CUIT 30XXXXXXXXX" -out soc.csr
```

- **Homologación (pruebas):** con clave fiscal, en el servicio *WSASS – Autogestión Certificados Homologación*: crear el certificado con el `.csr` y autorizarlo al servicio `wsfe`.
- **Producción:**
  1. En *Administración de Certificados Digitales*: crear el alias, subir el `.csr` y descargar el `.crt`.
  2. En *Administrador de Relaciones de Clave Fiscal*: nueva relación con el servicio *Facturación Electrónica* (WSFE) para ese certificado.
  3. En *Administración de puntos de venta y domicilios*: crear un punto de venta **"RECE para aplicativo y web services"** (distinto del que usan en el portal).
- **Guardar en Supabase** (Edge Functions → Secrets): `ARCA_CERT_SOC` y `ARCA_KEY_SOC` (pegar el contenido completo del `.crt` y del `.key`). Lo mismo con `_DIEGO` y `_MARIELA`.

  El certificado de homologación y el de producción son distintos: al pasar a producción hay que reemplazar los secretos.
- **No subir nunca** `.key` ni `.crt` al repositorio.

### 4. En la app (Configuración)
- **Unidades / ARCA**: CUIT, punto de venta WS, razón social, domicilio, IIBB, inicio de actividades. Para los monotributistas, también la categoría y el tope anual.
- **Logo y datos**: subir el logo, que aparece en la app y en el PDF.
- **Cuentas**: renombrar los bancos con el nombre real.
- **Categorías**: revisar las alícuotas de IVA. Alimento y accesorios están en 21% por defecto.
- Probar "Último comprobante", emitir facturas de prueba en homologación y recién después pasar a **Producción**.

## Lógica contable
- **Estado de resultados por lo devengado** (Resultados → Devengado):
  - Ventas por factura emitida, neta de IVA en la Sociedad. Las notas de crédito restan.
  - Compras por factura recibida, neta del IVA computable si es A.
  - Gastos sin factura de proveedor (sueldos, tasas, B) por lo pagado.
  - Los cobros de facturas y los pagos a proveedores no son resultado: cancelan saldos.
- **Percibido (caja)**: lo cobrado menos lo pagado, para rendir la caja.
- **Saldos a una fecha** (por ejemplo, el 31/12): proveedores pendientes por comprobante, con días de antigüedad (los pagos se imputan a las facturas más antiguas), y facturas de venta a cobrar. Se exporta a Excel.
- **Productos y servicios**: cada uno con su alícuota de IVA (21, 10,5, 27, 5, 2,5, 0 o exento) y precio sugerido. Se importan desde Excel.
- **Posnet**: el cobro entra a "Posnet a acreditar". La liquidación registra aranceles, retenciones (IVA, Ganancias, IIBB/SIRTAC) y la transferencia del neto al banco.
- **Tarjeta de crédito**: es una cuenta con saldo negativo, que es la deuda. Los consumos son egresos y el pago del resumen es una transferencia desde el banco.
- **Conciliación**: se importa el extracto en CSV o Excel, se concilia automáticamente por importe y fecha (±5 días) y lo que quede se concilia a mano.

## Comprobante (PDF)
- Datos del emisor y receptor, CAE y vencimiento, QR (RG 4892).
- "A CONSUMIDOR FINAL" (RG 5700). Desde $10.000.000 la app exige identificar al consumidor final.
- Régimen de Transparencia Fiscal al Consumidor (Ley 27.743, RG 5614): IVA contenido y otros impuestos nacionales indirectos.
- Teléfono gratuito 147 de Defensa del Consumidor CABA (Ley CABA 2696) en comprobantes a consumidores finales.

## WhatsApp
El botón "Enviar por WhatsApp" funciona en PC (WhatsApp Web o Desktop) y en el celular. Sube el PDF a un espacio privado de Supabase y arma el mensaje con un link de descarga que vence a los 60 días. El teléfono queda guardado en el cliente.
