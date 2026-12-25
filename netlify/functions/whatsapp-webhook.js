/* =====================================================================
   NETLIFY FUNCTION — WEBHOOK WHATSAPP CLOUD API (RECEPTOR + DEBOUNCE QSTASH)
   (whatsapp-webhook.js)
   =====================================================================
   - GET: Verificación de suscripción de Meta (hub.mode, hub.verify_token, hub.challenge).
   - POST:
     · Verifica firma X-Hub-Signature-256 si WHATSAPP_APP_SECRET está configurado.
     · Recibe mensajes entrantes de WhatsApp Cloud API (texto, imagen, audio/voz,
       botones/interactivos). Ignora statuses, stickers y reacciones con 200 OK.
     · Deduplica por lastWaMessageId / waMessageId.
     · Guarda el mensaje en Cloud Firestore (esquema exacto CRMStore / chats.js).
     · Si el lead tiene aiPaused === true, guarda el mensaje sin responder.
     · Para video / document responde aviso fijo amable sin gastar IA.
     · Agrupación de mensajes (debounce 8s vía Upstash QStash -> whatsapp-process-batch),
       con fallback inmediato a runPresaleEngine si QStash falla o no está configurado.
   ===================================================================== */

'use strict';

const { FieldValue } = require('firebase-admin/firestore');
const firebaseAdmin = require('./_firebase-admin');
const {
    jsonResponse,
    nowHHMM,
    fetchWithTimeout,
    sendAndSaveBotReply,
    runPresaleEngine,
    UNSUPPORTED_MEDIA_REPLY
} = require('./_telegram-engine');
const {
    normalizeDigits,
    normalizeWhatsAppRecipient,
    phonesMatch,
    verifyMetaWebhookSignature,
    markWhatsAppMessageAsRead,
    whatsappChannelAdapter
} = require('./_whatsapp-client');

const QSTASH_PUBLISH_TIMEOUT_MS = 1500;
const QSTASH_DEBOUNCE_DELAY = '8s';
const QSTASH_RETRIES = '1';

function textResponse(statusCode, body) {
    return {
        statusCode,
        headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store'
        },
        body: String(body == null ? '' : body)
    };
}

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

function extractIncomingWhatsAppContent(msg) {
    if (!msg || typeof msg !== 'object') {
        return { ignored: true };
    }

    const type = String(msg.type || '').toLowerCase();

    if (type === 'sticker' || type === 'reaction' || type === 'unsupported' || type === 'system') {
        return { ignored: true };
    }

    if (type === 'text' && msg.text && typeof msg.text.body === 'string' && msg.text.body.trim()) {
        return {
            ignored: false,
            kind: 'text',
            text: msg.text.body.trim(),
            mediaMeta: null
        };
    }

    if (type === 'button' && msg.button && typeof msg.button.text === 'string' && msg.button.text.trim()) {
        return {
            ignored: false,
            kind: 'text',
            text: msg.button.text.trim(),
            mediaMeta: null
        };
    }

    if (type === 'interactive' && msg.interactive && typeof msg.interactive === 'object') {
        const btnReply = msg.interactive.button_reply && msg.interactive.button_reply.title;
        const listReply = msg.interactive.list_reply && msg.interactive.list_reply.title;
        const interactiveText = String(btnReply || listReply || '').trim();
        if (interactiveText) {
            return {
                ignored: false,
                kind: 'text',
                text: interactiveText,
                mediaMeta: null
            };
        }
        return { ignored: true };
    }

    if (type === 'image' && msg.image && typeof msg.image.id === 'string' && msg.image.id.trim()) {
        const caption = typeof msg.image.caption === 'string' ? msg.image.caption.trim() : '';
        return {
            ignored: false,
            kind: 'photo',
            text: caption ? `📷 Imagen: ${caption}` : '📷 Imagen enviada',
            mediaMeta: {
                kind: 'photo',
                fileId: msg.image.id.trim(),
                mimeType: (typeof msg.image.mime_type === 'string' && msg.image.mime_type.trim()) || 'image/jpeg',
                fileSize: 0,
                duration: 0,
                caption,
                tooLarge: false
            }
        };
    }

    if (type === 'audio' && msg.audio && typeof msg.audio.id === 'string' && msg.audio.id.trim()) {
        const isVoice = msg.audio.voice === true;
        return {
            ignored: false,
            kind: isVoice ? 'voice' : 'audio',
            text: isVoice ? '🎤 Nota de voz' : '🎵 Audio enviado',
            mediaMeta: {
                kind: isVoice ? 'voice' : 'audio',
                fileId: msg.audio.id.trim(),
                mimeType: (typeof msg.audio.mime_type === 'string' && msg.audio.mime_type.trim()) || 'audio/ogg',
                fileSize: 0,
                duration: 0,
                caption: '',
                tooLarge: false
            }
        };
    }

    if (type === 'video' || type === 'document') {
        const mediaObj = msg[type] || {};
        const caption = typeof mediaObj.caption === 'string' ? mediaObj.caption.trim() : '';
        const fallbackLabel = type === 'video' ? '🎬 Video enviado' : '📄 Documento enviado';
        return {
            ignored: false,
            kind: type,
            text: caption ? `${fallbackLabel}: ${caption}` : fallbackLabel,
            mediaMeta: {
                kind: type,
                unsupported: true
            }
        };
    }

    return { ignored: true };
}

async function resolveWorkspaceId(db) {
    const candidates = [
        process.env.WHATSAPP_WORKSPACE_ID,
        process.env.DEFAULT_WORKSPACE_ID,
        process.env.TELEGRAM_WORKSPACE_ID
    ];

    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim()) {
            return candidate.trim();
        }
    }

    const snap = await db.collection('workspaces').limit(1).get();
    if (!snap.empty) {
        return snap.docs[0].id;
    }
    return null;
}

async function resolveFirstStageKey(db, workspaceId) {
    try {
        const snap = await db
            .collection('workspaces')
            .doc(workspaceId)
            .collection('stages')
            .get();

        if (!snap.empty) {
            const stages = snap.docs
                .map((doc) => Object.assign({ key: doc.id }, doc.data() || {}))
                .sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
            if (stages[0] && stages[0].key) {
                return String(stages[0].key);
            }
        }
    } catch (err) {
        console.warn('[whatsapp-webhook] No se pudieron leer las etapas, usando "entrantes":', err);
    }
    return 'entrantes';
}

async function findLeadByPhone(leadsCol, fromDigits) {
    // 1. Intento directo por waId exacto (rápido)
    const normalizedRecipient = normalizeWhatsAppRecipient(fromDigits);
    const byWaId = await leadsCol.where('waId', '==', normalizedRecipient).limit(1).get();
    if (!byWaId.empty) {
        const doc = byWaId.docs[0];
        return { ref: doc.ref, id: doc.id, data: doc.data() || {} };
    }

    // 2. Búsqueda tolerante a prefijos (52 vs 521 vs 10 dígitos)
    const snap = await leadsCol.get();
    for (const doc of snap.docs) {
        const data = doc.data() || {};
        if (phonesMatch(data.waId || data.phone, fromDigits)) {
            return { ref: doc.ref, id: doc.id, data };
        }
    }
    return null;
}

async function saveIncomingWhatsAppMessage(db, workspaceId, { from, contactName, text, waMessageId }) {
    const leadsCol = db.collection('workspaces').doc(workspaceId).collection('leads');
    const recipientDigits = normalizeWhatsAppRecipient(from);
    const displayName = (contactName && String(contactName).trim()) || `+${recipientDigits}`;
    const timeStr = nowHHMM();
    const now = Date.now();

    const incomingMsg = {
        id: waMessageId ? `wa-${waMessageId}` : `wa-${now}-${Math.random().toString(36).slice(2, 6)}`,
        sender: 'client',
        text,
        time: timeStr,
        createdAt: now
    };
    if (waMessageId) {
        incomingMsg.waMessageId = String(waMessageId);
    }

    const existing = await findLeadByPhone(leadsCol, from);

    if (existing) {
        const data = existing.data || {};
        const existingMessages = Array.isArray(data.messages) ? data.messages : [];

        // Deduplicación: evitar respuestas duplicadas si Meta reintenta el mismo webhook
        if (
            waMessageId
            && (
                String(data.lastWaMessageId || '') === String(waMessageId)
                || existingMessages.some((m) => m && String(m.waMessageId || '') === String(waMessageId))
            )
        ) {
            return {
                leadId: existing.id,
                leadRef: existing.ref,
                created: false,
                duplicate: true,
                aiPaused: Boolean(data.aiPaused),
                leadData: data
            };
        }

        const updatePayload = {
            messages: FieldValue.arrayUnion(incomingMsg),
            lastMessage: text,
            lastClientMessageAt: now,
            unread: FieldValue.increment(1),
            unreadCount: FieldValue.increment(1),
            waId: recipientDigits,
            updatedAt: now
        };

        if (waMessageId) {
            updatePayload.lastWaMessageId = String(waMessageId);
        }

        if (!data.phone) {
            updatePayload.phone = `+${recipientDigits}`;
        }

        if ((!data.contact || data.contact === 'Sin nombre') && contactName) {
            updatePayload.contact = displayName;
        }

        await existing.ref.update(updatePayload);

        const updatedLeadData = Object.assign({}, data, {
            id: existing.id,
            contact: updatePayload.contact || data.contact,
            phone: updatePayload.phone || data.phone,
            waId: recipientDigits,
            lastWaMessageId: waMessageId ? String(waMessageId) : data.lastWaMessageId,
            messages: existingMessages.concat([incomingMsg])
        });

        return {
            leadId: existing.id,
            leadRef: existing.ref,
            created: false,
            duplicate: false,
            aiPaused: Boolean(data.aiPaused),
            incomingMsgCreatedAt: now,
            leadData: updatedLeadData
        };
    }

    // No existe lead con este número: crearlo en la primera etapa del embudo
    const firstStageKey = await resolveFirstStageKey(db, workspaceId);
    const docRef = leadsCol.doc();

    const newLead = {
        id: docRef.id,
        title: `WhatsApp · ${displayName}`,
        contact: displayName,
        company: 'WhatsApp',
        role: 'Contacto',
        segment: 'prospecto',
        phone: `+${recipientDigits}`,
        waId: recipientDigits,
        lastWaMessageId: waMessageId ? String(waMessageId) : '',
        aiPaused: false,
        email: '',
        channel: 'WhatsApp',
        stageKey: firstStageKey,
        value: 0,
        score: 50,
        hot: false,
        owner: '',
        ownerUid: null,
        ownerName: 'Sin asignar',
        notes: 'Lead creado automáticamente desde WhatsApp Cloud API.',
        aiSummary: '',
        tags: [],
        unread: 1,
        unreadCount: 1,
        lastMessage: text,
        lastClientMessageAt: now,
        messages: [incomingMsg],
        history: [
            {
                type: 'system',
                text: '💬 Lead creado automáticamente desde WhatsApp Cloud API',
                time: timeStr,
                createdAt: now
            }
        ],
        tasks: [],
        suggestions: [],
        createdAt: now,
        updatedAt: now
    };

    await docRef.set(newLead);

    return {
        leadId: docRef.id,
        leadRef: docRef,
        created: true,
        duplicate: false,
        aiPaused: false,
        incomingMsgCreatedAt: now,
        leadData: newLead
    };
}

async function publishBatchToQStash({ workspaceId, leadId, chatId, batchId }) {
    const qstashToken = typeof process.env.QSTASH_TOKEN === 'string' ? process.env.QSTASH_TOKEN.trim() : '';
    const qstashUrl = typeof process.env.QSTASH_URL === 'string'
        ? process.env.QSTASH_URL.trim().replace(/\/+$/, '')
        : '';
    const siteUrl = typeof process.env.URL === 'string'
        ? process.env.URL.trim().replace(/\/+$/, '')
        : '';

    if (!qstashToken || !qstashUrl || !siteUrl) {
        return { ok: false, reason: 'unconfigured' };
    }

    const destinationUrl = `${siteUrl}/.netlify/functions/whatsapp-process-batch`;
    const publishEndpoint = `${qstashUrl}/v2/publish/${destinationUrl}`;

    try {
        const res = await fetchWithTimeout(
            publishEndpoint,
            {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${qstashToken}`,
                    'Content-Type': 'application/json',
                    'Upstash-Delay': QSTASH_DEBOUNCE_DELAY,
                    'Upstash-Retries': QSTASH_RETRIES
                },
                body: JSON.stringify({
                    workspaceId,
                    leadId,
                    chatId,
                    batchId
                })
            },
            QSTASH_PUBLISH_TIMEOUT_MS
        );

        if (!res.ok) {
            const errBody = await res.text().catch(() => '');
            return {
                ok: false,
                reason: `http_${res.status}`,
                error: errBody.slice(0, 200) || `Error HTTP ${res.status} en QStash`
            };
        }

        return { ok: true };
    } catch (err) {
        const isTimeout = Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
        return {
            ok: false,
            reason: isTimeout ? 'timeout' : 'network_error',
            error: (err && err.message) || 'Error conectando con QStash'
        };
    }
}

exports.handler = async (event) => {
    const method = (event.httpMethod || '').toUpperCase();

    if (method === 'OPTIONS') {
        return { statusCode: 204, body: '' };
    }

    // 1. Verificación del webhook de Meta (GET)
    if (method === 'GET') {
        const params = event.queryStringParameters || {};
        const mode = params['hub.mode'];
        const token = params['hub.verify_token'];
        const challenge = params['hub.challenge'];
        const expectedToken = typeof process.env.WHATSAPP_VERIFY_TOKEN === 'string'
            ? process.env.WHATSAPP_VERIFY_TOKEN.trim()
            : '';

        if (mode === 'subscribe' && expectedToken && token === expectedToken) {
            return textResponse(200, challenge || '');
        }
        return textResponse(403, 'Forbidden');
    }

    // 2. Recepción de eventos de WhatsApp Cloud API (POST)
    if (method !== 'POST') {
        return jsonResponse(405, { ok: false, error: 'Método no permitido.' });
    }

    const rawBodyBuffer = event.isBase64Encoded
        ? Buffer.from(event.body || '', 'base64')
        : Buffer.from(event.body || '', 'utf8');

    // Verificación opcional de firma X-Hub-Signature-256 (activa automáticamente si existe WHATSAPP_APP_SECRET)
    const sigCheck = verifyMetaWebhookSignature(
        rawBodyBuffer,
        getHeaderCaseInsensitive(event.headers, 'X-Hub-Signature-256'),
        process.env.WHATSAPP_APP_SECRET
    );
    if (!sigCheck.ok) {
        console.warn(`[whatsapp-webhook] Firma X-Hub-Signature-256 inválida (${sigCheck.reason}).`);
        return jsonResponse(401, { ok: false, error: 'Firma inválida.' });
    }

    let payload;
    try {
        payload = JSON.parse(rawBodyBuffer.toString('utf8') || '{}');
    } catch (err) {
        console.warn('[whatsapp-webhook] Payload JSON inválido:', err);
        return jsonResponse(200, { ok: true, ignored: true });
    }

    const entry = Array.isArray(payload.entry) ? payload.entry[0] : null;
    const change = entry && Array.isArray(entry.changes) ? entry.changes[0] : null;
    const value = change && change.value && typeof change.value === 'object' ? change.value : null;

    if (!value) {
        return jsonResponse(200, { ok: true, ignored: true });
    }

    const messages = Array.isArray(value.messages) ? value.messages : [];
    const statuses = Array.isArray(value.statuses) ? value.statuses : [];

    // Si solo es actualización de estado (sent/delivered/read/failed) sin mensajes entrantes
    if (messages.length === 0) {
        if (statuses.length > 0) {
            const summary = statuses.map((s) => ({
                id: s && s.id,
                status: s && s.status,
                recipient_id: s && s.recipient_id,
                errors: s && s.errors ? s.errors : undefined
            }));
            console.log('[whatsapp-webhook] status_update:', JSON.stringify(summary));

            const failedItems = statuses.filter((s) => s && s.status === 'failed');
            if (failedItems.length > 0) {
                try {
                    const db = firebaseAdmin.db;
                    const workspaceId = await resolveWorkspaceId(db);
                    if (workspaceId) {
                        const leadsCol = db.collection('workspaces').doc(workspaceId).collection('leads');
                        for (const item of failedItems) {
                            const recipient = normalizeDigits(item.recipient_id);
                            const errObj = Array.isArray(item.errors) && item.errors[0] ? item.errors[0] : {};
                            const code = errObj.code != null ? String(errObj.code) : 'desconocido';
                            const title = errObj.title || errObj.message || 'Error de entrega en Meta';
                            const details = errObj.error_data && errObj.error_data.details ? String(errObj.error_data.details) : '';
                            const noteText = `⚠️ WhatsApp no entregó el mensaje (código ${code}): ${title}${details ? ` — ${details}` : ''}`;

                            if (recipient) {
                                const lead = await findLeadByPhone(leadsCol, recipient);
                                if (lead) {
                                    await lead.ref.update({
                                        lastDeliveryError: { code, title, details, at: Date.now() },
                                        history: FieldValue.arrayUnion({
                                            id: `wa-err-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                                            type: 'system',
                                            text: noteText,
                                            time: nowHHMM(),
                                            createdAt: Date.now()
                                        }),
                                        updatedAt: Date.now()
                                    });
                                }
                            }
                        }
                    }
                } catch (statusErr) {
                    console.warn('[whatsapp-webhook] No se pudo guardar error de entrega en Firestore:', statusErr);
                }
            }
        }
        return jsonResponse(200, { ok: true, ignored: statuses.length > 0 ? 'status_update' : 'no_messages' });
    }

    const msg = messages[0];
    const incoming = extractIncomingWhatsAppContent(msg);
    if (!incoming || incoming.ignored) {
        return jsonResponse(200, { ok: true, ignored: 'unsupported_or_ignored_event' });
    }

    const from = normalizeDigits(msg.from);
    const text = incoming.text;
    const mediaMeta = incoming.mediaMeta;
    const waMessageId = msg.id ? String(msg.id).trim() : '';

    if (!from || !text) {
        return jsonResponse(200, { ok: true, ignored: 'empty_message' });
    }

    const chatId = normalizeWhatsAppRecipient(from);
    console.log('[whatsapp-webhook] incoming:', JSON.stringify({ from, chatId, type: msg.type, waMessageId }));
    const contacts = Array.isArray(value.contacts) ? value.contacts : [];
    const contactName = contacts[0] && contacts[0].profile && contacts[0].profile.name
        ? String(contacts[0].profile.name).trim()
        : '';

    try {
        const db = firebaseAdmin.db;
        const workspaceId = await resolveWorkspaceId(db);

        if (!workspaceId) {
            console.warn('[whatsapp-webhook] No se encontró ningún workspace en Firestore.');
            return jsonResponse(200, { ok: true, warning: 'no_workspace_found' });
        }

        const result = await saveIncomingWhatsAppMessage(db, workspaceId, {
            from,
            contactName,
            text,
            waMessageId
        });

        // Deduplicación: responder 200 OK de inmediato sin disparar automatizaciones
        if (result.duplicate) {
            return jsonResponse(200, {
                ok: true,
                workspaceId,
                leadId: result.leadId,
                created: false,
                duplicate: true
            });
        }

        // Best-effort: marcar como leído en WhatsApp
        if (waMessageId) {
            await markWhatsAppMessageAsRead(waMessageId);
        }

        // Si el lead tiene IA pausada, no ejecutar ninguna respuesta automática
        if (result.aiPaused === true) {
            return jsonResponse(200, {
                ok: true,
                workspaceId,
                leadId: result.leadId,
                created: result.created,
                duplicate: false,
                autoReply: 'skipped_ai_paused'
            });
        }

        // Aviso fijo para video / document (sin IA ni QStash)
        if (mediaMeta && mediaMeta.unsupported) {
            const sent = await sendAndSaveBotReply(
                chatId,
                result.leadRef,
                UNSUPPORTED_MEDIA_REPLY,
                'bot-media',
                whatsappChannelAdapter
            );
            return jsonResponse(200, {
                ok: true,
                workspaceId,
                leadId: result.leadId,
                created: result.created,
                duplicate: false,
                autoReply: sent.ok ? 'unsupported_media' : 'unsupported_media_send_failed'
            });
        }

        // Intento de agrupación (debounce 8s vía QStash)
        const batchId = `${Date.now()}-${waMessageId || Math.random().toString(36).slice(2, 8)}`;
        const hasQStashConfig = Boolean(
            typeof process.env.QSTASH_TOKEN === 'string' && process.env.QSTASH_TOKEN.trim()
            && typeof process.env.QSTASH_URL === 'string' && process.env.QSTASH_URL.trim()
            && typeof process.env.URL === 'string' && process.env.URL.trim()
        );

        let batchQueued = false;
        let queuedMediaMeta = mediaMeta;

        if (hasQStashConfig) {
            const batchPatch = {
                pendingBatchId: batchId,
                updatedAt: Date.now()
            };
            // Solo guardar metadatos de media si este mensaje trae media (NUNCA borrar pendingMedia previo en mensajes de texto)
            if (mediaMeta && !mediaMeta.unsupported) {
                batchPatch.pendingMedia = {
                    kind: mediaMeta.kind,
                    fileId: mediaMeta.fileId,
                    mimeType: mediaMeta.mimeType,
                    fileSize: Number(mediaMeta.fileSize) || 0,
                    duration: Number(mediaMeta.duration) || 0,
                    caption: mediaMeta.caption || '',
                    tooLarge: Boolean(mediaMeta.tooLarge),
                    exceedsLimit: Boolean(mediaMeta.tooLarge),
                    waMessageId,
                    createdAt: result.incomingMsgCreatedAt || Date.now()
                };
            }

            await result.leadRef.update(batchPatch);

            const qstashRes = await publishBatchToQStash({
                workspaceId,
                leadId: result.leadId,
                chatId,
                batchId
            });

            if (qstashRes.ok) {
                batchQueued = true;
                return jsonResponse(200, {
                    ok: true,
                    workspaceId,
                    leadId: result.leadId,
                    created: result.created,
                    duplicate: false,
                    autoReply: 'queued_batch',
                    batchId
                });
            }

            // Fallback obligatorio: QStash falló o dio timeout -> limpiar pendingBatchId/pendingMedia y responder de inmediato
            console.warn(
                `[whatsapp-webhook] QStash falló (${qstashRes.reason}: ${qstashRes.error || 'sin detalle'}). Ejecutando motor pre-venta inmediato...`
            );
            if (!queuedMediaMeta && result.leadData && result.leadData.pendingMedia) {
                const pm = result.leadData.pendingMedia;
                queuedMediaMeta = {
                    kind: pm.kind,
                    fileId: pm.fileId,
                    mimeType: pm.mimeType,
                    fileSize: Number(pm.fileSize) || 0,
                    duration: Number(pm.duration) || 0,
                    caption: pm.caption || '',
                    tooLarge: Boolean(pm.tooLarge || pm.exceedsLimit),
                    waMessageId: pm.waMessageId || '',
                    createdAt: Number(pm.createdAt) || 0
                };
            }
            await result.leadRef.update({
                pendingBatchId: FieldValue.delete(),
                pendingMedia: FieldValue.delete()
            }).catch((cleanErr) => {
                console.warn('[whatsapp-webhook] No se pudo limpiar pendingBatchId/pendingMedia tras fallo de QStash:', cleanErr && cleanErr.message ? cleanErr.message : cleanErr);
            });
        }

        if (!batchQueued) {
            let engineOutcome = { autoReply: 'none' };
            try {
                engineOutcome = await runPresaleEngine(db, workspaceId, {
                    chatId,
                    text,
                    telegramMessageId: waMessageId,
                    incomingMsgCreatedAt: result.incomingMsgCreatedAt,
                    mediaMeta: queuedMediaMeta,
                    leadId: result.leadId,
                    leadRef: result.leadRef,
                    leadData: result.leadData,
                    channelAdapter: whatsappChannelAdapter
                });
            } catch (engineErr) {
                console.error('[whatsapp-webhook] Error en motor pre-venta:', engineErr);
                engineOutcome = {
                    autoReply: 'error',
                    error: (engineErr && engineErr.message) || 'Error en motor pre-venta'
                };
            }

            return jsonResponse(200, Object.assign({
                ok: true,
                workspaceId,
                leadId: result.leadId,
                created: result.created,
                duplicate: false
            }, engineOutcome));
        }

        return jsonResponse(200, { ok: true, workspaceId, leadId: result.leadId });
    } catch (err) {
        console.error('[whatsapp-webhook] Error procesando mensaje entrante:', err);
        // Responder siempre 200 a Meta para evitar reintentos infinitos
        return jsonResponse(200, { ok: false, error: (err && err.message) || 'Error interno' });
    }
};
