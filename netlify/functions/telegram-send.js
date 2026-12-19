/* =====================================================================
   NETLIFY FUNCTION — ENVÍO TELEGRAM BOT API (telegram-send.js)
   =====================================================================
   Método POST: requiere Authorization: Bearer <Firebase ID Token> y
   recibe { chatId, text }.
   - Verifica el Firebase ID Token con Firebase Admin antes de enviar.
   - Usa exclusivamente process.env.TELEGRAM_BOT_TOKEN.
   - Llama a https://api.telegram.org/bot<TOKEN>/sendMessage.
   - Devuelve { ok: true } o el error legible de Telegram.
   ===================================================================== */

'use strict';

const { getAuth } = require('firebase-admin/auth');
const firebaseAdmin = require('./_firebase-admin');

const TELEGRAM_FETCH_TIMEOUT_MS = 8000;

function jsonResponse(statusCode, body) {
    return {
        statusCode,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store'
        },
        body: JSON.stringify(body)
    };
}

function getBearerToken(headers) {
    if (!headers || typeof headers !== 'object') return '';
    const raw = headers.authorization || headers.Authorization || '';
    const match = String(raw).match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : '';
}

async function fetchWithTimeout(url, options, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, Object.assign({}, options, { signal: controller.signal }));
    } finally {
        clearTimeout(timer);
    }
}

exports.handler = async (event) => {
    const method = (event.httpMethod || '').toUpperCase();

    if (method === 'OPTIONS') {
        return { statusCode: 204, body: '' };
    }

    if (method !== 'POST') {
        return jsonResponse(405, {
            ok: false,
            error: 'Método no permitido. Usa POST.'
        });
    }

    const token = getBearerToken(event.headers);
    if (!token) {
        return jsonResponse(401, {
            ok: false,
            error: 'Token de autenticación requerido.'
        });
    }

    try {
        firebaseAdmin.initFirebaseAdmin();
        await getAuth().verifyIdToken(token);
    } catch (err) {
        if (err && err.code === 'MISSING_FIREBASE_ENV') {
            return jsonResponse(500, {
                ok: false,
                error: 'Configuración de autenticación del servidor incompleta.'
            });
        }
        return jsonResponse(401, {
            ok: false,
            error: 'Token de autenticación inválido o expirado.'
        });
    }

    let body;
    try {
        body = JSON.parse(event.body || '{}');
    } catch (err) {
        return jsonResponse(400, {
            ok: false,
            error: 'Cuerpo JSON inválido.'
        });
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return jsonResponse(400, {
            ok: false,
            error: 'Cuerpo JSON inválido.'
        });
    }

    const botToken = typeof process.env.TELEGRAM_BOT_TOKEN === 'string'
        ? process.env.TELEGRAM_BOT_TOKEN.trim()
        : '';

    if (!botToken) {
        return jsonResponse(500, {
            ok: false,
            error: 'TELEGRAM_BOT_TOKEN no está configurado en el servidor.'
        });
    }

    const chatId = body.chatId !== undefined && body.chatId !== null
        ? String(body.chatId).trim()
        : '';
    const text = typeof body.text === 'string' ? body.text.trim() : '';

    if (!chatId) {
        return jsonResponse(400, {
            ok: false,
            error: 'El parámetro chatId es obligatorio.'
        });
    }

    if (!text) {
        return jsonResponse(400, {
            ok: false,
            error: 'El texto del mensaje es obligatorio.'
        });
    }

    const url = `https://api.telegram.org/bot${botToken}/sendMessage`;

    try {
        const res = await fetchWithTimeout(
            url,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    chat_id: chatId,
                    text
                })
            },
            TELEGRAM_FETCH_TIMEOUT_MS
        );

        let tgResponse = null;
        try {
            tgResponse = await res.json();
        } catch (e) {
            tgResponse = null;
        }

        if (!res.ok || !tgResponse || tgResponse.ok !== true) {
            const detail = tgResponse && tgResponse.description
                ? String(tgResponse.description)
                : `Error de Telegram Bot API (HTTP ${res.status})`;

            return jsonResponse(res.ok ? 502 : res.status, {
                ok: false,
                error: detail
            });
        }

        return jsonResponse(200, {
            ok: true
        });
    } catch (err) {
        console.error('[telegram-send] Error enviando mensaje a Telegram:', err);
        const isTimeout = err && err.name === 'AbortError';
        return jsonResponse(isTimeout ? 504 : 502, {
            ok: false,
            error: isTimeout
                ? 'Tiempo de espera agotado al conectar con Telegram Bot API.'
                : ((err && err.message) || 'No se pudo conectar con Telegram Bot API.')
        });
    }
};
