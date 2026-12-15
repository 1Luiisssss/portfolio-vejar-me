# Seguridad y formulario de Ezrynn — configuración pendiente

El sitio estático se publica desde GitHub Pages. GitHub Pages no ejecuta código de servidor, por lo que las rutas /api/* necesitan un backend aparte. Este proyecto usa Cloudflare Workers + Durable Objects y Resend para el envío de correo.

## 1. Revocar la clave Ably expuesta (urgente)

La clave que estuvo en el JavaScript público debe considerarse comprometida. Eliminarla del último HTML no la invalida y tampoco la borra del historial Git.

1. Entra en https://ably.com/accounts e identifica la aplicación usada por el contador.
2. Revoca/elimina la clave anterior que estuvo publicada.
3. Crea una clave nueva para el servidor. Limita sus capacidades al canal visitors y solo a subscribe y presence (el token que emite el Worker también limita esos permisos).
4. No pegues esa clave en GitHub, HTML, JavaScript público ni en el chat.

## 2. Preparar Cloudflare Worker

1. Añade vejar.me a Cloudflare y verifica que el DNS esté activo. Para usar la ruta del Worker, el registro DNS del dominio debe estar proxied por Cloudflare.
2. Instala Wrangler localmente: npm install -g wrangler.
3. En la raíz del repositorio ejecuta wrangler login y luego wrangler deploy.
4. En Workers & Pages → vejar-api → Settings → Domains & Routes, añade la ruta vejar.me/api/*.
5. Configura los secretos del Worker desde la terminal (no los guardes en archivos del repositorio):

   wrangler secret put ABLY_API_KEY
   wrangler secret put RESEND_API_KEY
   wrangler secret put RESEND_FROM
   wrangler secret put CONTACT_TO

- ABLY_API_KEY: clave nueva y completa de Ably, solo en el Worker.
- RESEND_API_KEY: API key de Resend.
- RESEND_FROM: remitente verificado en Resend, por ejemplo Ezrynn <contacto@vejar.me> (solo después de verificar el dominio).
- CONTACT_TO: dirección que recibirá los mensajes, luis@vejar.me.

## 3. Configurar Resend

1. Crea una cuenta en https://resend.com/.
2. Verifica vejar.me como dominio remitente siguiendo los registros DNS que Resend indique.
3. Crea una API key y guárdala como secreto RESEND_API_KEY en Cloudflare.
4. Configura RESEND_FROM con una dirección del dominio verificado.

## 4. Pruebas necesarias

- GET https://vejar.me/api/ably-token debe responder JSON de token sin revelar la clave API.
- El contador debe conectarse y mostrar presencia.
- Enviar el formulario debe generar un correo en luis@vejar.me.
- Probar campos vacíos, correo inválido y más de 5 envíos por hora desde la misma IP.
- Verificar que la clave nueva no aparezca en el código fuente ni en archivos públicos.

## Nota

Hasta desplegar el Worker y configurar los cuatro secretos, los endpoints no estarán operativos. La clave antigua debe revocarse inmediatamente desde Ably; un commit nuevo no puede invalidar una credencial ya expuesta.
