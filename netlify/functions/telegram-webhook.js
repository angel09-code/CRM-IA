/* =====================================================================
   NETLIFY FUNCTION — WEBHOOK TELEGRAM BOT API (RECEPTOR + DEBOUNCE QSTASH)
   (telegram-webhook.js)
   =====================================================================
   - Recibe POST de Telegram Bot API (texto, photo, voice, audio, etc.).
   - Ignora silenciosamente (200 OK) stickers y updates sin contenido válido.
   - Deduplica por lastTelegramMessageId / telegramMessageId.
   - Guarda el mensaje entrante en /workspaces/{TELEGRAM_WORKSPACE_ID}/leads.
   - Si el lead tiene aiPaused === true, guarda el mensaje sin responder.
   - Para video / video_note / document responde aviso fijo amable sin IA.
   - Agrupación de mensajes (debounce 8s vía Upstash QStash):
     · Guarda pendingBatchId (y pendingMedia solo si este mensaje trae media,
       sin sobrescribir pendingMedia existente en mensajes de texto).
     · Publica en QStash hacia /.netlify/functions/telegram-process-batch.
     · Fallback obligatorio: si faltan variables de QStash o la publicación
       falla/expira (1500 ms), limpia pendingBatchId/pendingMedia y ejecuta
       runPresaleEngine de inmediato.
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
    UNSUPPORTED_MEDIA_REPLY,
    MAX_TELEGRAM_MEDIA_BYTES,
    MAX_TELEGRAM_AUDIO_SECONDS
} = require('./_telegram-engine');

const QSTASH_PUBLISH_TIMEOUT_MS = 1500;
const QSTASH_DEBOUNCE_DELAY = '8s';
const QSTASH_RETRIES = '1';

function extractIncomingTelegramContent(message) {
    if (!message || typeof message !== 'object') {
        return { ignored: true };
    }

    // Stickers: ignorar silenciosamente
    if (message.sticker) {
        return { ignored: true };
    }

    if (typeof message.text === 'string' && message.text.trim()) {
        return {
            ignored: false,
            kind: 'text',
            text: message.text.trim(),
            mediaMeta: null
        };
    }

    const caption = typeof message.caption === 'string' ? message.caption.trim() : '';

    if (Array.isArray(message.photo) && message.photo.length > 0) {
        const validPhotos = message.photo.filter((p) => p && typeof p.file_id === 'string' && p.file_id.trim());
        if (validPhotos.length === 0) {
            return { ignored: true };
        }
        const underLimit = validPhotos.filter((p) => {
            const size = Number(p.file_size) || 0;
            return size === 0 || size <= MAX_TELEGRAM_MEDIA_BYTES;
        });
        let chosen = null;
        let tooLarge = false;
        if (underLimit.length > 0) {
            // Elegir la resolución más grande <= 2 MB (evitando el tamaño máximo si supera límite)
            underLimit.sort((a, b) => {
                const sizeDiff = (Number(b.file_size) || 0) - (Number(a.file_size) || 0);
                if (sizeDiff !== 0) return sizeDiff;
                return ((Number(b.width) || 0) * (Number(b.height) || 0)) - ((Number(a.width) || 0) * (Number(a.height) || 0));
            });
            chosen = underLimit[0];
        } else {
            chosen = validPhotos[0];
            tooLarge = true;
        }
        return {
            ignored: false,
            kind: 'photo',
            text: caption ? `[📷 Foto] ${caption}` : '[📷 Foto]',
            mediaMeta: {
                kind: 'photo',
                fileId: chosen.file_id.trim(),
                mimeType: 'image/jpeg',
                fileSize: Number(chosen.file_size) || 0,
                duration: 0,
                caption,
                tooLarge
            }
        };
    }

    if (message.voice && typeof message.voice === 'object' && typeof message.voice.file_id === 'string' && message.voice.file_id.trim()) {
        const fileSize = Number(message.voice.file_size) || 0;
        const duration = Number(message.voice.duration) || 0;
        const mimeType = typeof message.voice.mime_type === 'string' && message.voice.mime_type.trim()
            ? message.voice.mime_type.trim()
            : 'audio/ogg';
        return {
            ignored: false,
            kind: 'voice',
            text: caption ? `[🎤 Nota de voz] ${caption}` : '[🎤 Nota de voz]',
            mediaMeta: {
                kind: 'voice',
                fileId: message.voice.file_id.trim(),
                mimeType,
                fileSize,
                duration,
                caption,
                tooLarge: fileSize > MAX_TELEGRAM_MEDIA_BYTES || duration > MAX_TELEGRAM_AUDIO_SECONDS
            }
        };
    }

    if (message.audio && typeof message.audio === 'object' && typeof message.audio.file_id === 'string' && message.audio.file_id.trim()) {
        const fileSize = Number(message.audio.file_size) || 0;
        const duration = Number(message.audio.duration) || 0;
        const mimeType = typeof message.audio.mime_type === 'string' && message.audio.mime_type.trim()
            ? message.audio.mime_type.trim()
            : 'audio/mpeg';
        return {
            ignored: false,
            kind: 'audio',
            text: caption ? `[🎵 Audio] ${caption}` : '[🎵 Audio]',
            mediaMeta: {
                kind: 'audio',
                fileId: message.audio.file_id.trim(),
                mimeType,
                fileSize,
                duration,
                caption,
                tooLarge: fileSize > MAX_TELEGRAM_MEDIA_BYTES || duration > MAX_TELEGRAM_AUDIO_SECONDS
            }
        };
    }

    if (message.video || message.video_note || message.document) {
        const label = message.video
            ? '[🎥 Video]'
            : (message.video_note ? '[🎥 Videomensaje]' : '[📄 Documento]');
        return {
            ignored: false,
            kind: 'unsupported_media',
            text: caption ? `${label} ${caption}` : label,
            mediaMeta: {
                kind: 'unsupported',
                unsupported: true
            }
        };
    }

    return { ignored: true };
}

function resolveTelegramContactName(from, chatId) {
    if (from && typeof from === 'object') {
        const fullName = [from.first_name, from.last_name]
            .filter((part) => typeof part === 'string' && part.trim())
            .map((part) => part.trim())
            .join(' ');
        if (fullName) {
            return fullName;
        }
        if (typeof from.username === 'string' && from.username.trim()) {
            return `@${from.username.trim()}`;
        }
    }
    return `Telegram ${chatId}`;
}

async function saveIncomingTelegramMessage(db, workspaceId, { chatId, contactName, username, text, telegramMessageId }) {
    const leadsCol = db.collection('workspaces').doc(workspaceId).collection('leads');
    const now = Date.now();
    const timeStr = nowHHMM();

    const incomingMsg = {
        id: telegramMessageId ? `tg-${telegramMessageId}` : `tg-${now}`,
        sender: 'client',
        text,
        time: timeStr,
        createdAt: now
    };
    if (telegramMessageId) {
        incomingMsg.telegramMessageId = String(telegramMessageId);
    }

    const existingSnap = await leadsCol
        .where('telegramChatId', '==', chatId)
        .limit(1)
        .get();

    if (!existingSnap.empty) {
        const doc = existingSnap.docs[0];
        const data = doc.data() || {};
        const existingMessages = Array.isArray(data.messages) ? data.messages : [];

        // Deduplicación: evitar respuestas duplicadas si Telegram reintenta el mismo update
        if (
            telegramMessageId
            && (
                String(data.lastTelegramMessageId || '') === String(telegramMessageId)
                || existingMessages.some((m) => m && String(m.telegramMessageId || '') === String(telegramMessageId))
            )
        ) {
            return {
                leadId: doc.id,
                leadRef: doc.ref,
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
            unreadCount: FieldValue.increment(1),
            unread: FieldValue.increment(1),
            telegramUsername: username || '',
            updatedAt: now
        };

        if (telegramMessageId) {
            updatePayload.lastTelegramMessageId = String(telegramMessageId);
        }

        if ((!data.contact || data.contact === 'Sin nombre') && contactName) {
            updatePayload.contact = contactName;
        }

        await doc.ref.update(updatePayload);

        const updatedLeadData = Object.assign({}, data, {
            id: doc.id,
            contact: updatePayload.contact || data.contact,
            lastTelegramMessageId: telegramMessageId ? String(telegramMessageId) : data.lastTelegramMessageId,
            messages: existingMessages.concat([incomingMsg])
        });

        return {
            leadId: doc.id,
            leadRef: doc.ref,
            created: false,
            duplicate: false,
            aiPaused: Boolean(data.aiPaused),
            incomingMsgCreatedAt: now,
            leadData: updatedLeadData
        };
    }

    const docRef = leadsCol.doc();
    const newLead = {
        id: docRef.id,
        title: `Telegram · ${contactName}`,
        contact: contactName,
        company: 'Telegram',
        role: 'Contacto',
        segment: 'prospecto',
        phone: '',
        email: '',
        channel: 'telegram',
        telegramChatId: chatId,
        telegramUsername: username || '',
        lastTelegramMessageId: telegramMessageId ? String(telegramMessageId) : '',
        aiPaused: false,
        stageKey: 'entrantes',
        value: 0,
        score: 50,
        hot: false,
        owner: '',
        ownerUid: null,
        ownerName: 'Sin asignar',
        notes: username
            ? `Prospecto creado automáticamente desde Telegram (@${username}).`
            : 'Prospecto creado automáticamente desde Telegram.',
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
                text: '✈️ Prospecto creado automáticamente desde Telegram Bot',
                time: timeStr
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

    const destinationUrl = `${siteUrl}/.netlify/functions/telegram-process-batch`;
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

    if (method !== 'POST') {
        return jsonResponse(405, { ok: false, error: 'Método no permitido. Usa POST.' });
    }

    let payload;
    try {
        payload = JSON.parse(event.body || '{}');
    } catch (err) {
        console.warn('[telegram-webhook] Payload JSON inválido:', err);
        return jsonResponse(200, { ok: true, ignored: true });
    }

    const message = payload && typeof payload === 'object' ? payload.message : null;
    const incoming = extractIncomingTelegramContent(message);
    if (!incoming || incoming.ignored) {
        return jsonResponse(200, { ok: true, ignored: true });
    }

    const text = incoming.text;
    const mediaMeta = incoming.mediaMeta;
    const rawChatId = message.chat && message.chat.id;
    if (!text || rawChatId === undefined || rawChatId === null || String(rawChatId).trim() === '') {
        return jsonResponse(200, { ok: true, ignored: true });
    }

    const workspaceId = typeof process.env.TELEGRAM_WORKSPACE_ID === 'string'
        ? process.env.TELEGRAM_WORKSPACE_ID.trim()
        : '';

    if (!workspaceId) {
        console.warn('[telegram-webhook] Falta la variable de entorno TELEGRAM_WORKSPACE_ID.');
        return jsonResponse(200, { ok: false, error: 'TELEGRAM_WORKSPACE_ID no configurado.' });
    }

    const chatId = String(rawChatId);
    const from = message.from && typeof message.from === 'object' ? message.from : {};
    const contactName = resolveTelegramContactName(from, chatId);
    const username = typeof from.username === 'string' ? from.username.trim() : '';
    const telegramMessageId = message.message_id != null ? String(message.message_id) : '';

    try {
        const db = firebaseAdmin.db;
        const result = await saveIncomingTelegramMessage(db, workspaceId, {
            chatId,
            contactName,
            username,
            text,
            telegramMessageId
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

        // Aviso fijo para video / video_note / document (sin IA ni QStash)
        if (mediaMeta && mediaMeta.unsupported) {
            const sent = await sendAndSaveBotReply(chatId, result.leadRef, UNSUPPORTED_MEDIA_REPLY, 'bot-media');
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
        const batchId = `${Date.now()}-${telegramMessageId || Math.random().toString(36).slice(2, 8)}`;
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
                    telegramMessageId,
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
                `[telegram-webhook] QStash falló (${qstashRes.reason}: ${qstashRes.error || 'sin detalle'}). Ejecutando motor pre-venta inmediato...`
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
                    telegramMessageId: pm.telegramMessageId || '',
                    createdAt: Number(pm.createdAt) || 0
                };
            }
            await result.leadRef.update({
                pendingBatchId: FieldValue.delete(),
                pendingMedia: FieldValue.delete()
            }).catch((cleanErr) => {
                console.warn('[telegram-webhook] No se pudo limpiar pendingBatchId/pendingMedia tras fallo de QStash:', cleanErr && cleanErr.message ? cleanErr.message : cleanErr);
            });
        }

        if (!batchQueued) {
            let engineOutcome = { autoReply: 'none' };
            try {
                engineOutcome = await runPresaleEngine(db, workspaceId, {
                    chatId,
                    text,
                    telegramMessageId,
                    incomingMsgCreatedAt: result.incomingMsgCreatedAt,
                    mediaMeta: queuedMediaMeta,
                    leadId: result.leadId,
                    leadRef: result.leadRef,
                    leadData: result.leadData
                });
            } catch (engineErr) {
                console.error('[telegram-webhook] Error en motor pre-venta:', engineErr);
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
        console.error('[telegram-webhook] Error procesando mensaje entrante:', err);
        // Responder 200 a Telegram para evitar reintentos en bucle
        return jsonResponse(200, {
            ok: false,
            error: (err && err.message) || 'Error interno al procesar el webhook de Telegram.'
        });
    }
};
