/* =====================================================================
   NETLIFY FUNCTION — ENVÍO WHATSAPP CLOUD API (whatsapp-send.js)
   =====================================================================
   Método POST: requiere Authorization: Bearer <Firebase ID Token> y
   recibe { to, text, workspaceId }.
   - Verifica el token con Firebase Admin antes de enviar.
   - Si faltan WHATSAPP_ACCESS_TOKEN o WHATSAPP_PHONE_NUMBER_ID, responde
     200 con { ok: false, configured: false, reason: ... } sin error 500.
   - Si existen, limpia el número `to` (solo dígitos) y envía vía Graph API v21.0
     con timeout de 8 segundos vía AbortController.
   ===================================================================== */

'use strict';

const { getAuth } = require('firebase-admin/auth');
const firebaseAdmin = require('./_firebase-admin');
const { normalizeWhatsAppRecipient, phonesMatch } = require('./_whatsapp-client');

const META_FETCH_TIMEOUT_MS = 8000;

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

    let decoded;
    try {
        firebaseAdmin.initFirebaseAdmin();
        decoded = await getAuth().verifyIdToken(token);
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

    const toDigits = normalizeWhatsAppRecipient(body.to);
    const text = typeof body.text === 'string' ? body.text.trim() : '';

    if (!toDigits || toDigits.length < 10) {
        return jsonResponse(400, {
            ok: false,
            configured: true,
            error: 'Número de destino inválido para WhatsApp.'
        });
    }

    if (!text) {
        return jsonResponse(400, {
            ok: false,
            configured: true,
            error: 'El texto del mensaje es obligatorio.'
        });
    }

    // Modo Puente WhatsApp (Baileys QR multi-workspace): si WHATSAPP_BRIDGE_SECRET está configurado y no se forzó Meta
    const bridgeSecret = typeof process.env.WHATSAPP_BRIDGE_SECRET === 'string'
        ? process.env.WHATSAPP_BRIDGE_SECRET.trim()
        : '';
    if (bridgeSecret && process.env.WHATSAPP_USE_META !== 'true') {
        try {
            const db = firebaseAdmin.db;
            const userSnap = await db.collection('users').doc(decoded.uid).get();
            const userData = userSnap.exists ? (userSnap.data() || {}) : {};
            const userWorkspaceId = typeof userData.workspaceId === 'string' ? userData.workspaceId.trim() : '';

            let workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
            if (!workspaceId) {
                workspaceId = userWorkspaceId || decoded.uid;
            }

            // Validación anti cross-tenant: el usuario autenticado debe pertenecer al workspace
            if (decoded.uid !== workspaceId && userWorkspaceId !== workspaceId) {
                return jsonResponse(403, {
                    ok: false,
                    configured: true,
                    error: 'No tienes permiso para enviar mensajes desde este espacio de trabajo.'
                });
            }

            // Buscar el waJid exacto del lead (soporta tanto @s.whatsapp.net como @lid)
            let resolvedJid = '';
            try {
                const leadsCol = db.collection('workspaces').doc(workspaceId).collection('leads');
                const byWaId = await leadsCol.where('waId', '==', toDigits).limit(1).get();
                if (!byWaId.empty && byWaId.docs[0].data().waJid) {
                    resolvedJid = String(byWaId.docs[0].data().waJid);
                } else {
                    const allSnap = await leadsCol.get();
                    for (const doc of allSnap.docs) {
                        const d = doc.data() || {};
                        if (d.waJid && phonesMatch(d.waId || d.phone, toDigits)) {
                            resolvedJid = String(d.waJid);
                            break;
                        }
                    }
                }
            } catch (lookupErr) {
                console.warn('[whatsapp-send] No se pudo resolver waJid del lead:', lookupErr);
            }

            await db.collection('_whatsapp_bridge_outbox').add({
                workspaceId,
                to: toDigits,
                jid: resolvedJid,
                text,
                status: 'pending',
                createdAt: Date.now()
            });

            return jsonResponse(200, {
                ok: true,
                configured: true,
                via: 'whatsapp-bridge'
            });
        } catch (bridgeErr) {
            console.error('[whatsapp-send] Error encolando mensaje para el puente WhatsApp:', bridgeErr);
            return jsonResponse(500, {
                ok: false,
                configured: true,
                error: (bridgeErr && bridgeErr.message) || 'Error encolando mensaje para WhatsApp.'
            });
        }
    }

    const accessToken = typeof process.env.WHATSAPP_ACCESS_TOKEN === 'string'
        ? process.env.WHATSAPP_ACCESS_TOKEN.trim()
        : '';
    const phoneNumberId = typeof process.env.WHATSAPP_PHONE_NUMBER_ID === 'string'
        ? process.env.WHATSAPP_PHONE_NUMBER_ID.trim()
        : '';

    if (!accessToken || !phoneNumberId) {
        return jsonResponse(200, {
            ok: false,
            configured: false,
            reason: 'WhatsApp Cloud API pendiente de configurar'
        });
    }

    const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}/messages`;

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
                    text: { body: text }
                })
            },
            META_FETCH_TIMEOUT_MS
        );

        let metaResponse = null;
        try {
            metaResponse = await res.json();
        } catch (e) {
            metaResponse = null;
        }

        if (!res.ok) {
            const metaErr = metaResponse && metaResponse.error ? metaResponse.error : null;
            const detail = metaErr && metaErr.message
                ? String(metaErr.message)
                : `Error de Meta Graph API (HTTP ${res.status})`;

            return jsonResponse(res.status, {
                ok: false,
                configured: true,
                error: detail,
                metaResponse
            });
        }

        return jsonResponse(200, {
            ok: true,
            configured: true,
            metaResponse
        });
    } catch (err) {
        console.error('[whatsapp-send] Error enviando mensaje a Meta:', err);
        const isTimeout = err && err.name === 'AbortError';
        return jsonResponse(isTimeout ? 504 : 502, {
            ok: false,
            configured: true,
            error: isTimeout
                ? 'Tiempo de espera agotado al conectar con WhatsApp Cloud API.'
                : ((err && err.message) || 'No se pudo conectar con WhatsApp Cloud API.')
        });
    }
};
