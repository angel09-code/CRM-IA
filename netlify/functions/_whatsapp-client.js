/* =====================================================================
   NETLIFY FUNCTIONS — CLIENTE COMPARTIDO WHATSAPP CLOUD API
   (_whatsapp-client.js)
   =====================================================================
   - Módulo interno (prefijo _ para que Netlify no lo publique como endpoint).
   - Provee envío de mensajes vía Meta Graph API v21.0, descarga de media
     (imágenes y notas de voz/audio), normalización de números (incl. México
     521 -> 52) y verificación opcional de firma X-Hub-Signature-256.
   ===================================================================== */

'use strict';

const crypto = require('crypto');
const {
    fetchWithTimeout,
    sanitizeTelegramText,
    MAX_TELEGRAM_MEDIA_BYTES
} = require('./_telegram-engine');

const META_GRAPH_API_VERSION = 'v21.0';
const WHATSAPP_SEND_TIMEOUT_MS = 8000;
const WHATSAPP_MEDIA_DOWNLOAD_TIMEOUT_MS = 4500;
const WHATSAPP_READ_RECEIPT_TIMEOUT_MS = 1500;

function normalizeDigits(phone) {
    return String(phone || '').replace(/\D/g, '');
}

/**
 * Normaliza un número para envío en Meta WhatsApp Cloud API.
 * En México, los webhooks de Meta suelen reportar móviles como 521 + 10 dígitos,
 * pero tanto en Sandbox (lista permitida +52) como en Producción el envío
 * funciona de forma consistente con 52 + 10 dígitos.
 */
function normalizeWhatsAppRecipient(phone) {
    let digits = normalizeDigits(phone);
    if (/^521\d{10}$/.test(digits)) {
        digits = `52${digits.slice(3)}`;
    } else if (digits.length === 10) {
        digits = `52${digits}`;
    }
    return digits;
}

function phonesMatch(phoneA, phoneB) {
    const a = normalizeDigits(phoneA);
    const b = normalizeDigits(phoneB);
    if (!a || !b) return false;
    if (a === b) return true;
    if (a.length >= 10 && b.length >= 10) {
        return a.slice(-10) === b.slice(-10);
    }
    return false;
}

function getWhatsAppConfig() {
    const accessToken = typeof process.env.WHATSAPP_ACCESS_TOKEN === 'string'
        ? process.env.WHATSAPP_ACCESS_TOKEN.trim()
        : '';
    const phoneNumberId = typeof process.env.WHATSAPP_PHONE_NUMBER_ID === 'string'
        ? process.env.WHATSAPP_PHONE_NUMBER_ID.trim()
        : '';
    return { accessToken, phoneNumberId };
}

function verifyMetaWebhookSignature(rawBodyBuffer, signatureHeader, appSecret) {
    const secret = typeof appSecret === 'string' ? appSecret.trim() : '';
    if (!secret) {
        return { ok: true, skipped: true };
    }

    const header = typeof signatureHeader === 'string' ? signatureHeader.trim() : '';
    if (!header || !header.startsWith('sha256=')) {
        return { ok: false, reason: 'missing_or_malformed_signature' };
    }

    const providedHex = header.slice('sha256='.length).trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(providedHex)) {
        return { ok: false, reason: 'invalid_hex_signature' };
    }

    const bodyBuf = Buffer.isBuffer(rawBodyBuffer)
        ? rawBodyBuffer
        : Buffer.from(String(rawBodyBuffer || ''), 'utf8');
    const expectedHex = crypto
        .createHmac('sha256', secret)
        .update(bodyBuf)
        .digest('hex');

    const a = Buffer.from(expectedHex, 'hex');
    const b = Buffer.from(providedHex, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return { ok: false, reason: 'signature_mismatch' };
    }

    return { ok: true, skipped: false };
}

async function sendWhatsAppMessage(to, text) {
    const { accessToken, phoneNumberId } = getWhatsAppConfig();
    if (!accessToken || !phoneNumberId) {
        console.warn('[whatsapp-client] Faltan WHATSAPP_ACCESS_TOKEN o WHATSAPP_PHONE_NUMBER_ID.');
        return { ok: false, configured: false, error: 'WhatsApp Cloud API pendiente de configurar.' };
    }

    const toDigits = normalizeWhatsAppRecipient(to);
    if (!toDigits || toDigits.length < 10) {
        return { ok: false, configured: true, error: 'Número de destino inválido para WhatsApp.' };
    }

    const cleanText = sanitizeTelegramText(text);
    if (!cleanText) {
        return { ok: false, configured: true, error: 'Texto vacío.' };
    }

    const url = `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${encodeURIComponent(phoneNumberId)}/messages`;

    try {
        const res = await fetchWithTimeout(
            url,
            {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    messaging_product: 'whatsapp',
                    to: toDigits,
                    type: 'text',
                    text: { body: cleanText }
                })
            },
            WHATSAPP_SEND_TIMEOUT_MS
        );

        const data = await res.json().catch(() => null);
        if (!res.ok) {
            const metaErr = data && data.error ? data.error : null;
            const detail = metaErr && metaErr.message
                ? String(metaErr.message)
                : `Error HTTP ${res.status} de Meta Graph API`;
            console.error('[whatsapp-client] Error enviando mensaje a WhatsApp:', detail);
            return {
                ok: false,
                configured: true,
                statusCode: res.status,
                error: detail,
                metaResponse: data
            };
        }

        const waMessageId = data && Array.isArray(data.messages) && data.messages[0] && data.messages[0].id
            ? String(data.messages[0].id)
            : '';

        return {
            ok: true,
            configured: true,
            waMessageId,
            metaResponse: data
        };
    } catch (err) {
        console.error('[whatsapp-client] Excepción enviando mensaje a Meta:', err);
        const isTimeout = Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
        return {
            ok: false,
            configured: true,
            statusCode: isTimeout ? 504 : 502,
            error: isTimeout
                ? 'Tiempo de espera agotado al conectar con WhatsApp Cloud API.'
                : ((err && err.message) || 'Error de red con WhatsApp Cloud API.')
        };
    }
}

async function markWhatsAppMessageAsRead(waMessageId) {
    const { accessToken, phoneNumberId } = getWhatsAppConfig();
    if (!accessToken || !phoneNumberId || !waMessageId) return;

    const url = `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${encodeURIComponent(phoneNumberId)}/messages`;
    try {
        await fetchWithTimeout(
            url,
            {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    messaging_product: 'whatsapp',
                    status: 'read',
                    message_id: String(waMessageId)
                })
            },
            WHATSAPP_READ_RECEIPT_TIMEOUT_MS
        );
    } catch (e) {
        // Best-effort: nunca interrumpir el flujo por un fallo en read receipt
    }
}

async function downloadWhatsAppMedia(mediaId, timeoutMs = WHATSAPP_MEDIA_DOWNLOAD_TIMEOUT_MS) {
    const { accessToken } = getWhatsAppConfig();
    if (!accessToken) {
        return { ok: false, reason: 'missing_token', error: 'WHATSAPP_ACCESS_TOKEN no configurado.' };
    }

    if (!mediaId) {
        return { ok: false, reason: 'missing_media_id', error: 'Falta mediaId.' };
    }

    const effectiveTimeout = Math.max(timeoutMs || 0, WHATSAPP_MEDIA_DOWNLOAD_TIMEOUT_MS);
    const startedAt = Date.now();
    const getRemainingMs = () => Math.max(300, effectiveTimeout - (Date.now() - startedAt));

    try {
        const metaUrl = `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${encodeURIComponent(String(mediaId))}`;
        const metaRes = await fetchWithTimeout(
            metaUrl,
            {
                method: 'GET',
                headers: { 'Authorization': `Bearer ${accessToken}` }
            },
            getRemainingMs()
        );
        const metaData = await metaRes.json().catch(() => null);

        if (!metaRes.ok || !metaData || !metaData.url) {
            const detail = metaData && metaData.error && metaData.error.message
                ? String(metaData.error.message)
                : `Error obteniendo metadata de media (HTTP ${metaRes.status})`;
            return { ok: false, reason: 'meta_lookup_failed', error: detail };
        }

        const reportedSize = Number(metaData.file_size) || 0;
        if (reportedSize > MAX_TELEGRAM_MEDIA_BYTES) {
            return {
                ok: false,
                reason: 'too_large',
                error: `Archivo supera ${MAX_TELEGRAM_MEDIA_BYTES} bytes.`
            };
        }

        const fileRes = await fetchWithTimeout(
            String(metaData.url),
            {
                method: 'GET',
                headers: { 'Authorization': `Bearer ${accessToken}` }
            },
            getRemainingMs()
        );

        if (!fileRes.ok) {
            return {
                ok: false,
                reason: 'download_failed',
                error: `Error descargando media de WhatsApp (HTTP ${fileRes.status})`
            };
        }

        const headerLen = Number(fileRes.headers.get('content-length')) || 0;
        if (headerLen > MAX_TELEGRAM_MEDIA_BYTES) {
            return {
                ok: false,
                reason: 'too_large',
                error: `Content-Length supera ${MAX_TELEGRAM_MEDIA_BYTES} bytes.`
            };
        }

        const arrayBuffer = await fileRes.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);
        if (buffer.length === 0) {
            return { ok: false, reason: 'empty_file', error: 'Archivo descargado vacío.' };
        }
        if (buffer.length > MAX_TELEGRAM_MEDIA_BYTES) {
            return {
                ok: false,
                reason: 'too_large',
                error: `Archivo descargado supera ${MAX_TELEGRAM_MEDIA_BYTES} bytes.`
            };
        }

        const resolvedMime = (typeof metaData.mime_type === 'string' && metaData.mime_type.trim())
            || (fileRes.headers.get('content-type') || '').split(';')[0].trim()
            || '';

        return {
            ok: true,
            base64Data: buffer.toString('base64'),
            mimeType: resolvedMime,
            byteLength: buffer.length
        };
    } catch (err) {
        const isTimeout = Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
        console.warn('[whatsapp-client] Error descargando media de WhatsApp:', err && err.message ? err.message : err);
        return {
            ok: false,
            reason: isTimeout ? 'timeout' : 'network_error',
            error: (err && err.message) || 'Error descargando archivo de WhatsApp.'
        };
    }
}

const whatsappChannelAdapter = {
    channelName: 'WhatsApp',
    messageIdField: 'waMessageId',
    sendMessage: sendWhatsAppMessage,
    downloadMedia: downloadWhatsAppMedia
};

module.exports = {
    META_GRAPH_API_VERSION,
    normalizeDigits,
    normalizeWhatsAppRecipient,
    phonesMatch,
    getWhatsAppConfig,
    verifyMetaWebhookSignature,
    sendWhatsAppMessage,
    markWhatsAppMessageAsRead,
    downloadWhatsAppMedia,
    whatsappChannelAdapter
};
