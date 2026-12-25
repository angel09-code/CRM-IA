# Despliegue 24/7 del Puente WhatsApp Multi-Cliente (Costo $0)

Este servicio (`whatsapp-bridge/`) gestiona múltiples cuentas de WhatsApp (una por cliente/workspace) y guarda todas las sesiones en **Firestore** a través de tu CRM en Netlify, por lo que **no pierde los códigos QR vinculados al reiniciarse**.

---

## Variables de entorno necesarias en el servidor

| Variable | Valor |
|---|---|
| `CRM_API_URL` | `https://proyecto-crm-ia.netlify.app/.netlify/functions/whatsapp-bridge-api` |
| `WHATSAPP_BRIDGE_SECRET` | El mismo valor configurado en Netlify (`Environment variables`) |
| `FIREBASE_PROJECT_ID` | ID del proyecto de Firebase (mismo valor que en Netlify) |
| `FIREBASE_CLIENT_EMAIL` | Correo de la cuenta de servicio Firebase Admin (mismo valor que en Netlify) |
| `FIREBASE_PRIVATE_KEY` | Llave privada de Firebase Admin (mismo valor que en Netlify; soporta `\n` escapados) |
| `PORT` | `3099` *(Render/Koyeb lo inyectan automáticamente)* |
| `DEBOUNCE_MS` | `5000` |

---

## Opción A — Render Free ($0, sin tarjeta, 3 minutos)
1. Sube tu repositorio a GitHub (la carpeta `whatsapp-bridge/` incluye `.gitignore` para nunca subir `.env` ni `auth_info/`).
2. Entra a [dashboard.render.com](https://dashboard.render.com/) → **New → Web Service** → conecta tu repo `crm-ia`.
3. Configura:
   - **Root Directory:** `whatsapp-bridge`
   - **Runtime:** `Docker` (detecta automáticamente `whatsapp-bridge/Dockerfile`)
   - **Instance Type:** `Free` ($0/mes)
4. Agrega las variables de entorno `CRM_API_URL`, `WHATSAPP_BRIDGE_SECRET`, `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL` y `FIREBASE_PRIVATE_KEY`.
5. Haz clic en **Create Web Service**.
6. *(Opcional para evitar suspensión a los 15 min de inactividad)* Crea un monitor gratuito en [uptimerobot.com](https://uptimerobot.com/) que haga ping cada 5 minutos a `https://<tu-servicio>.onrender.com/health`.

---

## Opción B — Oracle Cloud Always Free ($0 permanente, 24/7 sin suspensión)
1. Crea una cuenta gratuita en [cloud.oracle.com](https://cloud.oracle.com/) (Always Free incluye VM ARM 4 vCPU / 24 GB RAM sin límite de tiempo ni suspensión).
2. Crea una instancia Ubuntu y abre SSH.
3. Instala Docker y ejecuta:
   ```bash
   git clone https://github.com/angel09-code/crm-ia.git
   cd crm-ia/whatsapp-bridge
   docker build -t crm-wa-bridge .
   docker run -d --restart always --name crm-wa-bridge \
     -p 3099:3099 \
     -e CRM_API_URL="https://proyecto-crm-ia.netlify.app/.netlify/functions/whatsapp-bridge-api" \
     -e WHATSAPP_BRIDGE_SECRET="<TU_SECRETO_DE_NETLIFY>" \
     -e FIREBASE_PROJECT_ID="<TU_FIREBASE_PROJECT_ID>" \
     -e FIREBASE_CLIENT_EMAIL="<TU_FIREBASE_CLIENT_EMAIL>" \
     -e FIREBASE_PRIVATE_KEY="<TU_FIREBASE_PRIVATE_KEY>" \
     crm-wa-bridge
   ```
4. Verifica en `http://<IP_PUBLICA>:3099/health` que responda `{"ok":true}`.

---

## Cómo lo usan tus clientes dentro del CRM
1. Tu cliente entra a **Ajustes → 💬 WhatsApp** dentro del CRM (`https://proyecto-crm-ia.netlify.app/settings.html#whatsapp`).
2. Hace clic en **📱 Conectar WhatsApp (QR)**.
3. Escanea el código QR desde su celular y queda conectado 24/7 en su propio workspace.
