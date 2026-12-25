# Contexto del Proyecto — CRM Inteligente

## 1. Resumen y Stack Tecnológico
- **Frontend:** HTML / CSS / JavaScript vanilla (`index.html`, `dashboard.html`, `pipeline.html`, `chats.html`, `contacts.html`, `ai-agents.html`, `settings.html`, `onboarding.html`, `privacidad.html`).
- **Base de datos y Auth:** Firebase Authentication + Cloud Firestore (`firebase-config.js`, `firestore.rules`, `crmStore.js`).
  - Arquitectura **multi-tenant SaaS** aislada por `workspaces/{workspaceId}` (`leads`, `stages`, `agents/main`, `settings`, `members`, `presence`).
- **Backend / Serverless:** Netlify Functions (`netlify/functions/`, bundler `esbuild`, sitio `proyecto-crm-ia`, URL: `https://proyecto-crm-ia.netlify.app`).
- **IA Pre-venta:** Motor compartido (`netlify/functions/_telegram-engine.js` + `_ai-client.js`) con Gemini + respaldo Groq, Fase 0 (respuestas rápidas por palabra clave), Base de Conocimiento, personalidad de marca, transcripción ciega de notas de voz, visión de imágenes, extracción de datos estructurados y traspaso automático a asesor humano (`handoffStatus`, `aiPaused`, tareas y cambio de etapa).

---

## 2. Canales Integrados

### A. Telegram Bot API
- `netlify/functions/telegram-webhook.js` + `telegram-process-batch.js` + `telegram-send.js` + `_telegram-engine.js`.
- Debounce de 8 s vía Upstash QStash con verificación JWT (`Upstash-Signature`) y fallback inmediato.

### B. WhatsApp — Modo 1: Puente Multi-Cliente por Código QR (Activo en Producción)
Diseñado para vender el CRM a clientes sin requerir verificación comercial en Meta ni empresa constituida:
- **Panel integrado en el CRM:** `settings.html` → pestaña **💬 WhatsApp** (`sec-whatsapp`, solo Administradores). Escucha en tiempo real `workspaces/{workspaceId}/settings/whatsapp` (`window.firebaseDB`) para mostrar estado (`Desconectado`, `Escanea el QR`, `Conectado: +52...`), visor del QR y botones **Conectar / Desconectar**.
- **Gestión autenticada:** `netlify/functions/whatsapp-manage.js` (verifica Firebase ID Token + rol Admin del `workspaceId` y encola comandos en `_whatsapp_bridge_commands`).
- **API del puente multi-tenant:** `netlify/functions/whatsapp-bridge-api.js` (protegida con `Authorization: Bearer <WHATSAPP_BRIDGE_SECRET>`):
  - `GET ?action=poll`: entrega comandos pendientes (`_whatsapp_bridge_commands`) y mensajes manuales salientes (`_whatsapp_bridge_outbox`) en una sola llamada.
  - `GET ?action=list_active_sessions`: lista sesiones activas para restauración automática tras reinicios.
  - `GET ?action=load_auth&workspaceId=...` / `POST action=save_auth` / `POST action=clear_auth`: persistencia de sesiones Baileys en Firestore (`_whatsapp_bridge_sessions/{workspaceId}/auth`, inaccesible para clientes web).
  - `POST action=sync_status`: actualiza estado y QR en `workspaces/{workspaceId}/settings/whatsapp`.
  - `POST action=incoming`: guarda mensaje entrante (texto, imagen, audio/nota de voz) en `workspaces/{workspaceId}/leads`, ejecuta `runPresaleEngine` y devuelve `replies[]`.
- **Envío manual desde Conversaciones:** `netlify/functions/whatsapp-send.js` valida pertenencia del usuario autenticado al `workspaceId` (anti cross-tenant), resuelve el `waJid` exacto del lead (soporta `@s.whatsapp.net` y `@lid`) y encola el mensaje en `_whatsapp_bridge_outbox`.
- **Servicio Puente (`whatsapp-bridge/`):**
  - `whatsapp-bridge/index.js`: servicio Node.js con `@whiskeysockets/baileys` multi-tenant (`Map<workspaceId, Session>`), debounce de 5 s, soporte `@lid`, persistencia de credenciales en Firestore y endpoint `GET /health`.
  - `whatsapp-bridge/Dockerfile` y `whatsapp-bridge/DEPLOY_GRATIS.md`: listo para desplegar 24/7 en **Render Free** (\$0) u **Oracle Cloud Always Free** (\$0 permanente).
  - `.netlifyignore` excluye `whatsapp-bridge/` para nunca publicar archivos del puente en Netlify.

### C. WhatsApp — Modo 2: Meta WhatsApp Cloud API Oficial (Listo para Plan Empresa)
- `netlify/functions/_whatsapp-client.js`, `whatsapp-webhook.js`, `whatsapp-process-batch.js`, `whatsapp-send.js`.
- App en Meta for Developers: **CRM Inteligente** (App ID `1163925296122792`, Phone Number ID `1533617336497472`, Webhook verificado en `https://proyecto-crm-ia.netlify.app/.netlify/functions/whatsapp-webhook`, campo `messages` suscrito, Política de Privacidad en `https://proyecto-crm-ia.netlify.app/privacidad.html`).
- **Nota:** La cuenta de pruebas de Meta (`+1 555 188 0635`) tiene restricción de salida por verificación empresarial pendiente (`CRM Estudios`). Cuando se verifique el negocio o se use en Plan Empresa, basta definir `WHATSAPP_USE_META=true` y un token permanente en Netlify.

---

## 3. Variables de Entorno en Netlify (`proyecto-crm-ia`)
- **Firebase Admin:** `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`
- **IA:** `GEMINI_API_KEY`, `GEMINI_MODEL`, `GROQ_API_KEY`, `GROQ_MODEL`
- **QStash:** `QSTASH_TOKEN`, `QSTASH_URL`, `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY`
- **Workspaces:** `DEFAULT_WORKSPACE_ID`, `TELEGRAM_WORKSPACE_ID`
- **Telegram:** `TELEGRAM_BOT_TOKEN`
- **WhatsApp Puente QR:** `WHATSAPP_BRIDGE_SECRET`
- **WhatsApp Meta Cloud API:** `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_ACCESS_TOKEN`, *(opcional)* `WHATSAPP_APP_SECRET`, `WHATSAPP_USE_META`
