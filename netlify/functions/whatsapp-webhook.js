/* =====================================================================
   NETLIFY FUNCTION — WEBHOOK WHATSAPP CLOUD API (whatsapp-webhook.js)
   =====================================================================
   - GET: Verificación de suscripción de Meta (hub.mode, hub.verify_token, hub.challenge)
   - POST: Recepción de mensajes entrantes de WhatsApp Cloud API y guardado
     en Cloud Firestore usando el esquema exacto de CRMStore / chats.js / pipeline.js.
   ===================================================================== */

'use strict';

const firebaseAdmin = require('./_firebase-admin');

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

function nowHHMM() {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
}

function normalizeDigits(phone) {
    return String(phone || '').replace(/\D/g, '');
}

function phonesMatch(phoneA, phoneB) {
    const a = normalizeDigits(phoneA);
    const b = normalizeDigits(phoneB);
    if (!a || !b) return false;
    if (a === b) return true;
    // Coincidencia tolerante a prefijos de país (ej. 52 vs 521 vs 10 dígitos locales)
    if (a.length >= 10 && b.length >= 10) {
        return a.slice(-10) === b.slice(-10);
    }
    return false;
}

async function resolveWorkspaceId(db) {
    const envWorkspace = typeof process.env.DEFAULT_WORKSPACE_ID === 'string'
        ? process.env.DEFAULT_WORKSPACE_ID.trim()
        : '';
    if (envWorkspace) {
        return envWorkspace;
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
    const snap = await leadsCol.get();
    for (const doc of snap.docs) {
        const data = doc.data() || {};
        if (phonesMatch(data.phone, fromDigits)) {
            return { ref: doc.ref, id: doc.id, data };
        }
    }
    return null;
}

async function saveIncomingMessage(db, workspaceId, { from, contactName, text, waMessageId }) {
    const leadsCol = db.collection('workspaces').doc(workspaceId).collection('leads');
    const cleanDigits = normalizeDigits(from);
    const displayName = (contactName && String(contactName).trim()) || `+${cleanDigits}`;
    const timeStr = nowHHMM();
    const now = Date.now();

    const incomingMsg = {
        sender: 'client',
        text,
        time: timeStr
    };
    if (waMessageId) {
        incomingMsg.waMessageId = String(waMessageId);
    }

    const existing = await findLeadByPhone(leadsCol, cleanDigits);

    if (existing) {
        const existingMessages = Array.isArray(existing.data.messages)
            ? existing.data.messages.slice()
            : [];

        // Evitar duplicados si Meta reintenta el mismo webhook
        if (waMessageId && existingMessages.some((m) => m && m.waMessageId === String(waMessageId))) {
            return { leadId: existing.id, created: false, duplicate: true };
        }

        existingMessages.push(incomingMsg);
        const nextUnread = (Number(existing.data.unread) || 0) + 1;

        const updatePayload = {
            messages: existingMessages,
            lastMessage: text,
            unread: nextUnread,
            unreadCount: nextUnread,
            updatedAt: now
        };

        // Si el lead no tenía nombre real y Meta envió el nombre del perfil, actualizarlo
        if ((!existing.data.contact || existing.data.contact === 'Sin nombre') && contactName) {
            updatePayload.contact = displayName;
        }

        await existing.ref.set(updatePayload, { merge: true });
        return { leadId: existing.id, created: false, duplicate: false };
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
        phone: `+${cleanDigits}`,
        email: '',
        channel: 'WhatsApp',
        stageKey: firstStageKey,
        value: 0,
        score: 50,
        hot: false,
        owner: 'Admin',
        notes: 'Lead creado automáticamente desde WhatsApp Cloud API.',
        aiSummary: '',
        tags: [],
        unread: 1,
        unreadCount: 1,
        lastMessage: text,
        messages: [incomingMsg],
        history: [
            {
                type: 'system',
                text: '💬 Lead creado automáticamente desde WhatsApp Cloud API',
                time: timeStr
            }
        ],
        tasks: [],
        suggestions: [],
        createdAt: now,
        updatedAt: now
    };

    await docRef.set(newLead);
    return { leadId: docRef.id, created: true, duplicate: false };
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
        const expectedToken = process.env.WHATSAPP_VERIFY_TOKEN;

        if (mode === 'subscribe' && expectedToken && token === expectedToken) {
            return textResponse(200, challenge || '');
        }
        return textResponse(403, 'Forbidden');
    }

    // 2. Recepción de eventos de WhatsApp Cloud API (POST)
    if (method !== 'POST') {
        return jsonResponse(405, { ok: false, error: 'Método no permitido.' });
    }

    let payload;
    try {
        payload = JSON.parse(event.body || '{}');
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

    // Si solo es actualización de estado (sent/delivered/read) sin mensajes entrantes
    if (messages.length === 0) {
        return jsonResponse(200, { ok: true, ignored: statuses.length > 0 ? 'status_update' : 'no_messages' });
    }

    const msg = messages[0];
    if (!msg || msg.type !== 'text' || !msg.text || typeof msg.text.body !== 'string') {
        return jsonResponse(200, { ok: true, ignored: 'non_text_message' });
    }

    const from = normalizeDigits(msg.from);
    const text = msg.text.body.trim();
    if (!from || !text) {
        return jsonResponse(200, { ok: true, ignored: 'empty_message' });
    }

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

        const result = await saveIncomingMessage(db, workspaceId, {
            from,
            contactName,
            text,
            waMessageId: msg.id || ''
        });

        return jsonResponse(200, Object.assign({ ok: true, workspaceId }, result));
    } catch (err) {
        console.error('[whatsapp-webhook] Error procesando mensaje entrante:', err);
        // Responder siempre 200 a Meta para evitar reintentos infinitos
        return jsonResponse(200, { ok: false, error: (err && err.message) || 'Error interno' });
    }
};
