/* =====================================================================
   NETLIFY FUNCTION — PROCESADOR DE RÁFAGAS WHATSAPP (UPSTASH QSTASH)
   (whatsapp-process-batch.js)
   =====================================================================
   - Acepta únicamente POST firmado con Upstash-Signature (JWT HS256).
   - Verifica firma (CURRENT / NEXT signing key), iss, exp, nbf, sub y
     hash SHA-256 base64url del body crudo. Devuelve 401 si es inválida.
   - Ejecuta transacción en Firestore:
     · Si el lead no existe, aiPaused === true o pendingBatchId !== batchId,
       responde 200 { ok: true, skipped: true }.
     · Si coincide, borra pendingBatchId y pendingMedia atómicamente dentro
       de la misma transacción y ejecuta runPresaleEngine con whatsappChannelAdapter.
   ===================================================================== */

'use strict';

const { FieldValue } = require('firebase-admin/firestore');
const firebaseAdmin = require('./_firebase-admin');
const {
    jsonResponse,
    runPresaleEngine,
    verifyQStashSignature
} = require('./_telegram-engine');
const { whatsappChannelAdapter } = require('./_whatsapp-client');

function getHeaderCaseInsensitive(headers, targetName) {
    if (!headers || typeof headers !== 'object') return '';
    const lowerTarget = String(targetName || '').toLowerCase();
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === lowerTarget) {
            return String(headers[key] || '').trim();
        }
    }
    return '';
}

function getExpectedFunctionUrl(event) {
    const siteUrl = typeof process.env.URL === 'string'
        ? process.env.URL.trim().replace(/\/+$/, '')
        : '';
    if (siteUrl) {
        return `${siteUrl}/.netlify/functions/whatsapp-process-batch`;
    }
    if (event && typeof event.rawUrl === 'string' && event.rawUrl.trim()) {
        return event.rawUrl.trim().split('?')[0];
    }
    return '';
}

exports.handler = async (event) => {
    const method = (event.httpMethod || '').toUpperCase();

    if (method === 'OPTIONS') {
        return { statusCode: 204, body: '' };
    }

    if (method !== 'POST') {
        return jsonResponse(405, { ok: false, error: 'Método no permitido. Usa POST.' });
    }

    const rawBodyBuffer = event.isBase64Encoded
        ? Buffer.from(event.body || '', 'base64')
        : Buffer.from(event.body || '', 'utf8');

    const signature = getHeaderCaseInsensitive(event.headers, 'Upstash-Signature');
    const expectedUrl = getExpectedFunctionUrl(event);

    const verification = verifyQStashSignature({
        signature,
        rawBodyBuffer,
        expectedUrl,
        currentSigningKey: process.env.QSTASH_CURRENT_SIGNING_KEY,
        nextSigningKey: process.env.QSTASH_NEXT_SIGNING_KEY
    });

    if (!verification.ok) {
        console.warn(`[whatsapp-process-batch] Firma Upstash-Signature inválida (${verification.reason}).`);
        return jsonResponse(401, { ok: false, error: 'Firma inválida.' });
    }

    let payload;
    try {
        payload = JSON.parse(rawBodyBuffer.toString('utf8') || '{}');
    } catch (err) {
        return jsonResponse(400, { ok: false, error: 'Cuerpo JSON inválido.' });
    }

    const workspaceId = payload && typeof payload.workspaceId === 'string' ? payload.workspaceId.trim() : '';
    const leadId = payload && typeof payload.leadId === 'string' ? payload.leadId.trim() : '';
    const chatId = payload && payload.chatId !== undefined && payload.chatId !== null ? String(payload.chatId).trim() : '';
    const batchId = payload && typeof payload.batchId === 'string' ? payload.batchId.trim() : '';

    if (!workspaceId || !leadId || !chatId || !batchId) {
        return jsonResponse(400, { ok: false, error: 'Faltan parámetros obligatorios (workspaceId, leadId, chatId, batchId).' });
    }

    try {
        const db = firebaseAdmin.db;
        const leadRef = db
            .collection('workspaces')
            .doc(workspaceId)
            .collection('leads')
            .doc(leadId);

        const txResult = await db.runTransaction(async (tx) => {
            const snap = await tx.get(leadRef);
            if (!snap.exists) {
                return { process: false, reason: 'lead_not_found' };
            }

            const data = snap.data() || {};
            if (data.aiPaused === true) {
                return { process: false, reason: 'ai_paused' };
            }

            if (String(data.pendingBatchId || '') !== batchId) {
                return { process: false, reason: 'batch_superseded' };
            }

            const capturedMedia = data.pendingMedia && typeof data.pendingMedia === 'object'
                ? Object.assign({}, data.pendingMedia)
                : null;

            tx.update(leadRef, {
                pendingBatchId: FieldValue.delete(),
                pendingMedia: FieldValue.delete()
            });

            const cleanLeadData = Object.assign({}, data, { id: snap.id });
            delete cleanLeadData.pendingBatchId;
            delete cleanLeadData.pendingMedia;

            return {
                process: true,
                leadData: cleanLeadData,
                pendingMedia: capturedMedia
            };
        });

        if (!txResult.process) {
            return jsonResponse(200, {
                ok: true,
                skipped: true,
                reason: txResult.reason,
                workspaceId,
                leadId,
                batchId
            });
        }

        const messages = Array.isArray(txResult.leadData.messages) ? txResult.leadData.messages : [];
        let burstClientCount = 0;
        let lastClientMsg = null;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            const m = messages[i];
            if (m && m.sender === 'client') {
                if (!lastClientMsg) lastClientMsg = m;
                burstClientCount += 1;
            } else {
                break;
            }
        }

        const latestText = lastClientMsg && typeof lastClientMsg.text === 'string'
            ? lastClientMsg.text.trim()
            : '';

        const pm = txResult.pendingMedia;
        const mediaMeta = pm && pm.fileId
            ? {
                kind: pm.kind,
                fileId: pm.fileId,
                mimeType: pm.mimeType,
                fileSize: Number(pm.fileSize) || 0,
                duration: Number(pm.duration) || 0,
                caption: pm.caption || '',
                tooLarge: Boolean(pm.tooLarge || pm.exceedsLimit),
                waMessageId: pm.waMessageId || '',
                createdAt: Number(pm.createdAt) || 0
            }
            : null;

        // Si la ráfaga contiene multimedia o más de 1 mensaje nuevo del cliente, saltar Fase 0
        const skipPhase0 = Boolean(mediaMeta) || burstClientCount > 1;

        const engineOutcome = await runPresaleEngine(db, workspaceId, {
            chatId,
            text: latestText,
            telegramMessageId: (mediaMeta && mediaMeta.waMessageId)
                || (lastClientMsg && lastClientMsg.waMessageId)
                || '',
            incomingMsgCreatedAt: (mediaMeta && mediaMeta.createdAt)
                || (lastClientMsg && lastClientMsg.createdAt)
                || Date.now(),
            mediaMeta,
            skipPhase0,
            leadId,
            leadRef,
            leadData: txResult.leadData,
            channelAdapter: whatsappChannelAdapter
        });

        return jsonResponse(200, Object.assign({
            ok: true,
            skipped: false,
            workspaceId,
            leadId,
            batchId,
            burstClientCount
        }, engineOutcome));
    } catch (err) {
        console.error('[whatsapp-process-batch] Error procesando batch:', err);
        return jsonResponse(500, {
            ok: false,
            error: (err && err.message) || 'Error interno procesando el batch de WhatsApp.'
        });
    }
};
