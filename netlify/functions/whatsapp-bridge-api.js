/* =====================================================================
   NETLIFY FUNCTION — API PUENTE WHATSAPP MULTI-CLIENTE (whatsapp-bridge-api.js)
   =====================================================================
   Autenticado con Authorization: Bearer <WHATSAPP_BRIDGE_SECRET>
   - GET ?action=poll: entrega en una sola llamada los comandos pendientes
     (_whatsapp_bridge_commands) y mensajes manuales (_whatsapp_bridge_outbox).
   - GET ?action=list_active_sessions: lista workspaces con sesión activa para
     restaurar automáticamente al reiniciar el contenedor.
   - GET ?action=load_auth&workspaceId=...: devuelve las llaves Baileys de
     _whatsapp_bridge_sessions/{workspaceId}/auth.
   - POST action=incoming: guarda mensaje entrante en workspaces/{workspaceId},
     ejecuta runPresaleEngine y devuelve replies[].
   - POST action=sync_status: publica estado + QR en workspaces/{workspaceId}/settings/whatsapp
     y en _whatsapp_bridge_sessions/{workspaceId}.
   - POST action=save_auth: guarda/borra llaves Baileys en Firestore.
   - POST action=clear_auth: elimina credenciales Baileys del workspace.
   ===================================================================== */

'use strict';

const crypto = require('crypto');
const { FieldValue } = require('firebase-admin/firestore');
const firebaseAdmin = require('./_firebase-admin');
const {
    jsonResponse,
    nowHHMM,
    sanitizeTelegramText,
    sendAndSaveBotReply,
    runPresaleEngine,
    UNSUPPORTED_MEDIA_REPLY
} = require('./_telegram-engine');
const {
    normalizeDigits,
    normalizeWhatsAppRecipient,
    phonesMatch
} = require('./_whatsapp-client');

function getBearerToken(headers) {
    if (!headers || typeof headers !== 'object') return '';
    const raw = headers.authorization || headers.Authorization || '';
    const match = String(raw).match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : '';
}

function safeEqual(a, b) {
    const bufA = Buffer.from(String(a || ''), 'utf8');
    const bufB = Buffer.from(String(b || ''), 'utf8');
    if (bufA.length !== bufB.length || bufA.length === 0) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function sanitizeDocKey(key) {
    return String(key || '').replace(/[\/\\]/g, '__').slice(0, 240);
}

async function resolveFallbackWorkspaceId(db) {
    const candidates = [
        process.env.WHATSAPP_WORKSPACE_ID,
        process.env.DEFAULT_WORKSPACE_ID,
        process.env.TELEGRAM_WORKSPACE_ID
    ];
    for (const c of candidates) {
        if (typeof c === 'string' && c.trim()) return c.trim();
    }
    const snap = await db.collection('workspaces').limit(1).get();
    if (!snap.empty) return snap.docs[0].id;
    return null;
}

async function resolveFirstStageKey(db, workspaceId) {
    try {
        const snap = await db.collection('workspaces').doc(workspaceId).collection('stages').get();
        if (!snap.empty) {
            const stages = snap.docs
                .map((doc) => Object.assign({ key: doc.id }, doc.data() || {}))
                .sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
            if (stages[0] && stages[0].key) return String(stages[0].key);
        }
    } catch (e) {
        // Fallback silencioso
    }
    return 'entrantes';
}

async function findLeadByPhone(leadsCol, fromDigits) {
    const normalized = normalizeWhatsAppRecipient(fromDigits);
    const byWaId = await leadsCol.where('waId', '==', normalized).limit(1).get();
    if (!byWaId.empty) {
        const doc = byWaId.docs[0];
        return { ref: doc.ref, id: doc.id, data: doc.data() || {} };
    }
    const snap = await leadsCol.get();
    for (const doc of snap.docs) {
        const data = doc.data() || {};
        if (phonesMatch(data.waId || data.phone, fromDigits)) {
            return { ref: doc.ref, id: doc.id, data };
        }
    }
    return null;
}

async function saveIncomingBridgeMessage(db, workspaceId, { from, contactName, text, waMessageId, jid }) {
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
        if (jid) updatePayload.waJid = String(jid);
        if (waMessageId) updatePayload.lastWaMessageId = String(waMessageId);
        if (!data.phone) updatePayload.phone = `+${recipientDigits}`;
        if ((!data.contact || data.contact === 'Sin nombre') && contactName) {
            updatePayload.contact = displayName;
        }

        await existing.ref.update(updatePayload);

        return {
            leadId: existing.id,
            leadRef: existing.ref,
            created: false,
            duplicate: false,
            aiPaused: Boolean(data.aiPaused),
            incomingMsgCreatedAt: now,
            leadData: Object.assign({}, data, {
                id: existing.id,
                contact: updatePayload.contact || data.contact,
                phone: updatePayload.phone || data.phone,
                waId: recipientDigits,
                messages: existingMessages.concat([incomingMsg])
            })
        };
    }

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
        waJid: jid ? String(jid) : '',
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
        notes: 'Lead creado automáticamente desde WhatsApp.',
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
                text: '💬 Lead creado automáticamente desde WhatsApp',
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

exports.handler = async (event) => {
    const method = (event.httpMethod || '').toUpperCase();
    if (method === 'OPTIONS') return { statusCode: 204, body: '' };

    const expectedSecret = typeof process.env.WHATSAPP_BRIDGE_SECRET === 'string'
        ? process.env.WHATSAPP_BRIDGE_SECRET.trim()
        : '';
    if (!expectedSecret) {
        return jsonResponse(503, { ok: false, error: 'WHATSAPP_BRIDGE_SECRET no configurado en Netlify.' });
    }

    const token = getBearerToken(event.headers);
    if (!safeEqual(token, expectedSecret)) {
        return jsonResponse(401, { ok: false, error: 'No autorizado.' });
    }

    try {
        const db = firebaseAdmin.db;
        const params = event.queryStringParameters || {};

        if (method === 'GET') {
            const action = String(params.action || 'poll').trim().toLowerCase();

            // 1. Poll unificado: comandos (connect/disconnect) + mensajes manuales salientes
            if (action === 'poll' || action === 'poll_outbound') {
                const now = Date.now();
                const [cmdSnap, outSnap] = await Promise.all([
                    db.collection('_whatsapp_bridge_commands').where('status', '==', 'pending').limit(10).get(),
                    db.collection('_whatsapp_bridge_outbox').where('status', '==', 'pending').limit(15).get()
                ]);

                const commands = [];
                const outbound = [];
                const batch = db.batch();
                let hasWrites = false;

                for (const doc of cmdSnap.docs) {
                    const d = doc.data() || {};
                    commands.push({
                        id: doc.id,
                        workspaceId: d.workspaceId || '',
                        action: d.action || ''
                    });
                    batch.update(doc.ref, { status: 'dispatched', dispatchedAt: now });
                    hasWrites = true;
                }

                for (const doc of outSnap.docs) {
                    const d = doc.data() || {};
                    outbound.push({
                        id: doc.id,
                        workspaceId: d.workspaceId || '',
                        to: d.to || '',
                        jid: d.jid || '',
                        text: d.text || ''
                    });
                    batch.update(doc.ref, { status: 'dispatched', dispatchedAt: now });
                    hasWrites = true;
                }

                if (hasWrites) {
                    await batch.commit();
                }

                return jsonResponse(200, { ok: true, commands, outbound, items: outbound });
            }

            // 2. Listar workspaces con sesión activa para reconexión automática al arrancar
            if (action === 'list_active_sessions') {
                const snap = await db.collection('_whatsapp_bridge_sessions').where('active', '==', true).get();
                const sessions = snap.docs.map((doc) => {
                    const d = doc.data() || {};
                    return {
                        workspaceId: d.workspaceId || doc.id,
                        connectedPhone: d.connectedPhone || '',
                        status: d.status || 'reconnecting'
                    };
                });
                const fallbackWorkspaceId = await resolveFallbackWorkspaceId(db);
                return jsonResponse(200, { ok: true, sessions, defaultWorkspaceId: fallbackWorkspaceId || '' });
            }

            // 3. Cargar llaves de autenticación Baileys de un workspace
            if (action === 'load_auth') {
                const workspaceId = String(params.workspaceId || '').trim();
                if (!workspaceId) {
                    return jsonResponse(400, { ok: false, error: 'workspaceId requerido.' });
                }
                const authSnap = await db.collection('_whatsapp_bridge_sessions').doc(workspaceId).collection('auth').get();
                const keys = {};
                for (const doc of authSnap.docs) {
                    const d = doc.data() || {};
                    if (typeof d.rawKey === 'string' && typeof d.data === 'string') {
                        keys[d.rawKey] = d.data;
                    }
                }
                return jsonResponse(200, { ok: true, workspaceId, keys });
            }

            return jsonResponse(400, { ok: false, error: 'Acción GET desconocida.' });
        }

        if (method !== 'POST') {
            return jsonResponse(405, { ok: false, error: 'Método no permitido.' });
        }

        let body;
        try {
            body = JSON.parse(event.body || '{}');
        } catch (e) {
            return jsonResponse(400, { ok: false, error: 'JSON inválido.' });
        }

        const postAction = String(body.action || 'incoming').trim().toLowerCase();

        // A. Sincronizar estado y QR en Firestore (visible en tiempo real en settings.html)
        if (postAction === 'sync_status') {
            const workspaceId = String(body.workspaceId || '').trim();
            if (!workspaceId) return jsonResponse(400, { ok: false, error: 'workspaceId requerido.' });

            const now = Date.now();
            const status = String(body.status || 'disconnected');
            const qrDataUrl = typeof body.qrDataUrl === 'string' ? body.qrDataUrl : '';
            const connectedPhone = typeof body.connectedPhone === 'string' ? body.connectedPhone : '';
            const connectedName = typeof body.connectedName === 'string' ? body.connectedName : '';
            const active = typeof body.active === 'boolean' ? body.active : (status === 'connected');

            await Promise.all([
                db.collection('workspaces').doc(workspaceId).collection('settings').doc('whatsapp').set({
                    mode: 'qr',
                    status,
                    qrDataUrl,
                    connectedPhone,
                    connectedName,
                    updatedAt: now
                }, { merge: true }),
                db.collection('_whatsapp_bridge_sessions').doc(workspaceId).set({
                    workspaceId,
                    status,
                    connectedPhone,
                    connectedName,
                    active,
                    updatedAt: now
                }, { merge: true })
            ]);

            return jsonResponse(200, { ok: true, workspaceId, status });
        }

        // B. Guardar/eliminar llaves de sesión Baileys en Firestore
        if (postAction === 'save_auth') {
            const workspaceId = String(body.workspaceId || '').trim();
            const updates = body.updates && typeof body.updates === 'object' ? body.updates : null;
            if (!workspaceId || !updates) {
                return jsonResponse(400, { ok: false, error: 'workspaceId y updates requeridos.' });
            }

            const authCol = db.collection('_whatsapp_bridge_sessions').doc(workspaceId).collection('auth');
            const entries = Object.entries(updates);
            const now = Date.now();

            // Escribir en lotes de hasta 400 operaciones
            for (let i = 0; i < entries.length; i += 400) {
                const slice = entries.slice(i, i + 400);
                const batch = db.batch();
                for (const [rawKey, serializedVal] of slice) {
                    const docRef = authCol.doc(sanitizeDocKey(rawKey));
                    if (serializedVal === null || serializedVal === undefined) {
                        batch.delete(docRef);
                    } else {
                        batch.set(docRef, { rawKey, data: String(serializedVal), updatedAt: now });
                    }
                }
                await batch.commit();
            }

            return jsonResponse(200, { ok: true, workspaceId, count: entries.length });
        }

        // C. Limpiar sesión Baileys de un workspace (al desconectar)
        if (postAction === 'clear_auth') {
            const workspaceId = String(body.workspaceId || '').trim();
            if (!workspaceId) return jsonResponse(400, { ok: false, error: 'workspaceId requerido.' });

            const authCol = db.collection('_whatsapp_bridge_sessions').doc(workspaceId).collection('auth');
            const snap = await authCol.get();
            for (let i = 0; i < snap.docs.length; i += 400) {
                const batch = db.batch();
                snap.docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
                await batch.commit();
            }

            const now = Date.now();
            await Promise.all([
                db.collection('_whatsapp_bridge_sessions').doc(workspaceId).set({
                    workspaceId,
                    status: 'disconnected',
                    connectedPhone: '',
                    connectedName: '',
                    active: false,
                    updatedAt: now
                }, { merge: true }),
                db.collection('workspaces').doc(workspaceId).collection('settings').doc('whatsapp').set({
                    mode: 'qr',
                    status: 'disconnected',
                    qrDataUrl: '',
                    connectedPhone: '',
                    connectedName: '',
                    updatedAt: now
                }, { merge: true })
            ]);

            return jsonResponse(200, { ok: true, workspaceId, cleared: snap.size });
        }

        // D. Mensaje entrante de WhatsApp -> guardar en Firestore + ejecutar IA Pre-venta
        const workspaceId = (typeof body.workspaceId === 'string' && body.workspaceId.trim())
            || (await resolveFallbackWorkspaceId(db));
        if (!workspaceId) {
            return jsonResponse(500, { ok: false, error: 'No se encontró ningún workspace en Firestore.' });
        }

        const from = normalizeDigits(body.from);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        const contactName = typeof body.contactName === 'string' ? body.contactName.trim() : '';
        const waMessageId = body.waMessageId ? String(body.waMessageId).trim() : '';
        const jid = body.jid ? String(body.jid).trim() : '';
        const media = body.media && typeof body.media === 'object' ? body.media : null;
        const skipPhase0 = Boolean(body.skipPhase0);

        if (!from || !text) {
            return jsonResponse(400, { ok: false, error: 'Faltan campos obligatorios (from, text).' });
        }

        const result = await saveIncomingBridgeMessage(db, workspaceId, {
            from,
            contactName,
            text,
            waMessageId,
            jid
        });

        if (result.duplicate) {
            return jsonResponse(200, {
                ok: true,
                workspaceId,
                leadId: result.leadId,
                duplicate: true,
                replies: []
            });
        }

        if (result.aiPaused === true) {
            return jsonResponse(200, {
                ok: true,
                workspaceId,
                leadId: result.leadId,
                created: result.created,
                autoReply: 'skipped_ai_paused',
                replies: []
            });
        }

        const collectedReplies = [];
        const bridgeAdapter = {
            channelName: 'WhatsApp',
            messageIdField: 'waMessageId',
            sendMessage: async (_chatId, replyText) => {
                const clean = sanitizeTelegramText(replyText);
                if (!clean) return { ok: false, error: 'Texto vacío.' };
                collectedReplies.push(clean);
                return { ok: true, waMessageId: `bridge-${Date.now()}` };
            },
            downloadMedia: async () => {
                if (media && media.base64Data) {
                    return {
                        ok: true,
                        base64Data: media.base64Data,
                        mimeType: media.mimeType || 'application/octet-stream'
                    };
                }
                return { ok: false, reason: 'no_media', error: 'Sin contenido multimedia adjunto.' };
            }
        };

        let mediaMeta = null;
        if (media) {
            if (media.unsupported) {
                await sendAndSaveBotReply(from, result.leadRef, UNSUPPORTED_MEDIA_REPLY, 'bot-media', bridgeAdapter);
                return jsonResponse(200, {
                    ok: true,
                    workspaceId,
                    leadId: result.leadId,
                    created: result.created,
                    autoReply: 'unsupported_media',
                    replies: collectedReplies
                });
            }
            mediaMeta = {
                kind: media.kind || 'photo',
                fileId: waMessageId || 'inline',
                mimeType: media.mimeType || 'image/jpeg',
                fileSize: Number(media.fileSize) || 0,
                duration: Number(media.duration) || 0,
                caption: media.caption || '',
                tooLarge: Boolean(media.tooLarge),
                waMessageId,
                createdAt: result.incomingMsgCreatedAt
            };
        }

        const engineOutcome = await runPresaleEngine(db, workspaceId, {
            chatId: normalizeWhatsAppRecipient(from),
            text,
            telegramMessageId: waMessageId,
            incomingMsgCreatedAt: result.incomingMsgCreatedAt,
            mediaMeta,
            skipPhase0,
            leadId: result.leadId,
            leadRef: result.leadRef,
            leadData: result.leadData,
            channelAdapter: bridgeAdapter
        });

        return jsonResponse(200, Object.assign({
            ok: true,
            workspaceId,
            leadId: result.leadId,
            created: result.created,
            replies: collectedReplies
        }, engineOutcome));
    } catch (err) {
        console.error('[whatsapp-bridge-api] Error:', err);
        return jsonResponse(500, {
            ok: false,
            error: (err && err.message) || 'Error interno en whatsapp-bridge-api.'
        });
    }
};
