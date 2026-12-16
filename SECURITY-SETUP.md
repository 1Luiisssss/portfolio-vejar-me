# Seguridad y formulario de Ezrynn — configuración pendiente

El sitio estático se publica desde GitHub Pages. GitHub Pages no ejecuta código de servidor, por lo que las rutas /api/* necesitan un backend aparte. Este proyecto usa Cloudflare Workers + Durable Objects y Resend para el envío de correo.

## 1. Revocar la clave Ably expuesta

La clave que estuvo en el JavaScript público debe considerarse comprometida. Eliminarla del último HTML no la invalida y tampoco la borra del historial Git.

1. Entra en https://ably.com/accounts e identifica la aplicación usada por el contador.
2. Revoca/elimina la clave anterior que estuvo publicada.
3. Crea una clave nueva para el servidor. Limita sus capacidades al canal visitors y solo a subscribe y presence.
4. No pegues esa clave en GitHub, HTML, JavaScript público ni en el chat. Guárdala únicamente como secreto de Cloudflare.

## 2. Conectar el Worker

El Worker independiente debe llamarse vejar-api. El archivo wrangler.toml define ese nombre, el Durable Object para limitar solicitudes y las rutas /api/* de vejar.me y www.vejar.me.

En Cloudflare:
1. Abre Workers & Pages → vejar-api → Settings → Builds.
2. Conecta el repositorio 1Luiisssss/portfolio-vejar-me y su rama principal.
3. Comprueba que el comando de compilación esté vacío, el comando de implementación sea npx wrangler deploy y el directorio raíz sea /.
4. Confirma que el despliegue indique vejar-api, no portfolio-vejar-me.

No conectes el repositorio al Worker portfolio-vejar-me.

## 3. Configurar secretos en Cloudflare

En Workers & Pages → vejar-api → Settings → Variables and Secrets, añade como secretos (no como variables de texto plano):

- ABLY_API_KEY: clave nueva y completa de Ably.
- RESEND_API_KEY: API key de Resend.
- RESEND_FROM: remitente autorizado y verificado en Resend, por ejemplo Ezrynn <nombre@tu-dominio-verificado>.
- CONTACT_TO: una dirección de correo existente que puedas recibir.

No se presupone que exista una dirección @vejar.me. Usa una dirección real que controles. No compartas las claves en el chat ni las guardes en GitHub.

## 4. Configurar Resend

1. Crea una cuenta en https://resend.com/.
2. Verifica el dominio remitente que vayas a utilizar siguiendo los registros DNS que Resend indique.
3. Crea una API key y guárdala como secreto RESEND_API_KEY en Cloudflare.
4. Define RESEND_FROM con una dirección de ese dominio verificado.

## 5. Pruebas necesarias

- GET https://vejar.me/api/ably-token debe responder JSON de token sin revelar la clave API.
- El contador debe conectarse y mostrar presencia.
- Enviar el formulario debe generar un correo a CONTACT_TO.
- Probar campos vacíos, correo inválido y más de 5 envíos por hora desde la misma IP.
- Verificar que la clave nueva no aparezca en el código fuente ni en archivos públicos.

## Estado (verificado el 2026-12-16)

- Worker `vejar-api` desplegado desde esta rama (`main`) con las rutas `vejar.me/api/*` y `www.vejar.me/api/*`. El Worker `portfolio-vejar-me` ya no tiene rutas: no debe conectarse a este repositorio en Workers Builds.
- Secretos configurados en `vejar-api` (solo nombres; los valores nunca van en el repo): `ABLY_API_KEY`, `RESEND_API_KEY`, `RESEND_FROM`, `CONTACT_TO`.
- Ably: la clave anterior expuesta en el historial de Git (`Root`) fue revocada el 2026-12-16. La clave activa del servidor es `vejar-api server`, restringida al canal `visitors` (subscribe/presence). Un commit nuevo no invalida una credencial ya expuesta: siempre hay que revocarla en Ably.
- Resend: dominio remitente verificado `mail.vejar.me` (registros DKIM y CNAME de envío en Cloudflare, DMARC `p=none`); los MX/SPF del apex de Namecheap no se modificaron.
- Pruebas realizadas: token de Ably 200 con `clientId` identificado y presencia contando visitantes en el sitio; formulario con correo real entregado; validación 400, honeypot 200, cuerpo oversize 413, OPTIONS 204, origen no permitido 403.

## Notas de implementación del Worker

- Los límites del Durable Object `RateLimiter` van en baldes separados por propósito (`ably` 30/h e `contact` 5/h por IP): no comparten cupo.
- La solicitud de token a Ably incluye `timestamp`, `keyName` y el `clientId` que el SDK envía al endpoint; sin `clientId` Ably rechaza las operaciones de presencia (40161).
- Los errores upstream de Ably/Resend se registran en los logs del Worker solo con código y mensaje, nunca con secretos.
