/* =====================================================================
   CRM INTELIGENTE — PUENTE WHATSAPP MULTI-CLIENTE (BAILEYS + FIRESTORE)
   (whatsapp-bridge/index.js)
   =====================================================================
   - Multi-tenant real: maneja múltiples workspaces en paralelo (1 sesión
     aislada por cada empresa cliente del CRM).
   - Persistencia de sesión en Firestore vía whatsapp-bridge-api.js:
     funciona en contenedores gratuitos con disco efímero (Render Free,
     Koyeb, Fly.io) y en VPS/Oracle Always Free sin perder la vinculación.
   - Publica estado y QR en tiempo real a workspaces/{workspaceId}/settings/whatsapp
     para que el cliente escanee el QR DIRECTO dentro de Ajustes del CRM.
   - Endpoint GET /health para monitoreo 24/7.
   ===================================================================== */

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const pino = require('pino');
const QRCode = require('qrcode');
const { initializeApp, getApps, cert } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { Boom } = require('@hapi/boom');
const {
    default: makeWASocket,
    initAuthCreds,
    BufferJSON,
    proto,
    DisconnectReason,
    fetchLatestBaileysVersion,
    downloadMediaMessage
} = require('@whiskeysockets/baileys');

process.on('unhandledRejection', (err) => {
    console.error('[Bridge] unhandledRejection ignorado:', (err && err.stack) || err);
});
process.on('uncaughtException', (err) => {
    console.error('[Bridge] uncaughtException capturado:', (err && err.stack) || err);
});

function loadDotEnv(envPath) {
    if (!fs.existsSync(envPath)) return;
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const idx = line.indexOf('=');
        if (idx === -1) continue;
        const key = line.slice(0, idx).trim();
        const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
        if (key && !process.env[key]) process.env[key] = val;
    }
}

loadDotEnv(path.join(__dirname, '.env'));

const CRM_API_URL = (process.env.CRM_API_URL || 'https://proyecto-crm-ia.netlify.app/.netlify/functions/whatsapp-bridge-api').trim();
const BRIDGE_SECRET = (process.env.WHATSAPP_BRIDGE_SECRET || '').trim();
const BRIDGE_PORT = Number(process.env.PORT || process.env.BRIDGE_PORT || 3099);
const DEBOUNCE_MS = Math.max(1000, Number(process.env.DEBOUNCE_MS || 5000));
const MAX_MEDIA_BYTES = 2 * 1024 * 1024;

if (!BRIDGE_SECRET) {
    console.error('[Bridge] Falta WHATSAPP_BRIDGE_SECRET.');
    process.exit(1);
}

function initFirestoreAdmin() {
    const projectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
    const clientEmail = (process.env.FIREBASE_CLIENT_EMAIL || '').trim();
    const rawPrivateKey = process.env.FIREBASE_PRIVATE_KEY || '';
    const privateKey = rawPrivateKey.replace(/^["']|["']$/g, '').replace(/\\n/g, '\n').trim();

    const missing = [];
    if (!projectId) missing.push('FIREBASE_PROJECT_ID');
    if (!clientEmail) missing.push('FIREBASE_CLIENT_EMAIL');
    if (!privateKey) missing.push('FIREBASE_PRIVATE_KEY');

    if (missing.length > 0) {
        console.error(`[Bridge] Faltan variables obligatorias de Firebase Admin: ${missing.join(', ')}. Configúralas para habilitar los listeners en tiempo real (onSnapshot) sin polling.`);
        process.exit(1);
    }

    if (getApps().length === 0) {
        initializeApp({
            credential: cert({
                projectId,
                clientEmail,
                privateKey
            })
        });
    }

    return getFirestore();
}

const firestoreDb = initFirestoreAdmin();

const sessions = new Map(); // workspaceId -> SessionState
const globalLogs = [];

function logEvent(workspaceId, text) {
    const time = new Date().toLocaleTimeString('es-MX', { hour12: false });
    const prefix = workspaceId ? `[${time}][${String(workspaceId).slice(0, 8)}]` : `[${time}]`;
    const entry = `${prefix} ${text}`;
    console.log(entry);
    globalLogs.unshift(entry);
    if (globalLogs.length > 40) globalLogs.pop();
}

async function apiGet(query) {
    const res = await fetch(`${CRM_API_URL}?${query}`, {
        method: 'GET',
        headers: { 'Authorization': `Bearer ${BRIDGE_SECRET}` }
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok === false) {
        throw new Error((data && data.error) || `HTTP ${res.status}`);
    }
    return data;
}

async function apiPost(payload) {
    const res = await fetch(CRM_API_URL, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${BRIDGE_SECRET}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok === false) {
        throw new Error((data && data.error) || `HTTP ${res.status}`);
    }
    return data;
}

function extractDigitsFromJid(jid) {
    return String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

function unwrapMessageContent(msg) {
    if (!msg || !msg.message) return null;
    let m = msg.message;
    if (m.ephemeralMessage && m.ephemeralMessage.message) m = m.ephemeralMessage.message;
    if (m.viewOnceMessage && m.viewOnceMessage.message) m = m.viewOnceMessage.message;
    if (m.viewOnceMessageV2 && m.viewOnceMessageV2.message) m = m.viewOnceMessageV2.message;
    return m;
}

// Persistencia remota en Firestore para Baileys (sobrevive reinicios en contenedores gratuitos)
async function useRemoteFirestoreAuthState(workspaceId) {
    const loaded = await apiGet(`action=load_auth&workspaceId=${encodeURIComponent(workspaceId)}`);
    const rawKeys = loaded.keys || {};
    const store = new Map();

    for (const [k, serialized] of Object.entries(rawKeys)) {
        try {
            store.set(k, JSON.parse(serialized, BufferJSON.reviver));
        } catch (e) {
            // Ignorar llave corrupta
        }
    }

    let pendingUpdates = {};
    let flushTimer = null;

    const flushUpdates = async () => {
        flushTimer = null;
        const toSend = pendingUpdates;
        pendingUpdates = {};
        if (Object.keys(toSend).length === 0) return;
        try {
            await apiPost({ action: 'save_auth', workspaceId, updates: toSend });
        } catch (err) {
            logEvent(workspaceId, `Error guardando auth en Firestore: ${err.message}`);
        }
    };

    const scheduleFlush = () => {
        if (flushTimer) return;
        flushTimer = setTimeout(flushUpdates, 600);
    };

    const creds = store.get('creds') || initAuthCreds();

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const data = {};
                    for (const id of ids) {
                        let value = store.get(`${type}-${id}`);
                        if (type === 'app-state-sync-key' && value) {
                            value = proto.Message.AppStateSyncKeyData.fromObject(value);
                        }
                        if (value !== undefined) data[id] = value;
                    }
                    return data;
                },
                set: async (data) => {
                    for (const category of Object.keys(data)) {
                        for (const id of Object.keys(data[category])) {
                            const value = data[category][id];
                            const key = `${category}-${id}`;
                            if (value !== null && value !== undefined) {
                                store.set(key, value);
                                pendingUpdates[key] = JSON.stringify(value, BufferJSON.replacer);
                            } else {
                                store.delete(key);
                                pendingUpdates[key] = null;
                            }
                        }
                    }
                    scheduleFlush();
                }
            }
        },
        saveCreds: async () => {
            store.set('creds', creds);
            pendingUpdates.creds = JSON.stringify(creds, BufferJSON.replacer);
            scheduleFlush();
        },
        flushNow: flushUpdates
    };
}

async function syncWorkspaceStatus(workspaceId, patch) {
    try {
        await apiPost(Object.assign({ action: 'sync_status', workspaceId }, patch));
    } catch (err) {
        logEvent(workspaceId, `No se pudo sincronizar estado: ${err.message}`);
    }
}

async function extractIncomingPayload(msg, sock, workspaceId) {
    const content = unwrapMessageContent(msg);
    if (!content) return { ignored: true };

    if (content.stickerMessage || content.reactionMessage || content.protocolMessage || content.senderKeyDistributionMessage) {
        return { ignored: true };
    }

    const text =
        (typeof content.conversation === 'string' && content.conversation.trim())
        || (content.extendedTextMessage && typeof content.extendedTextMessage.text === 'string' && content.extendedTextMessage.text.trim())
        || (content.buttonsResponseMessage && content.buttonsResponseMessage.selectedDisplayText)
        || (content.listResponseMessage && content.listResponseMessage.title)
        || '';

    if (text) return { ignored: false, text: text.trim(), media: null };

    if (content.imageMessage) {
        const caption = (content.imageMessage.caption || '').trim();
        const mimeType = content.imageMessage.mimetype || 'image/jpeg';
        const fileLength = Number(content.imageMessage.fileLength || 0);
        if (fileLength > MAX_MEDIA_BYTES) {
            return {
                ignored: false,
                text: caption ? `📷 Imagen: ${caption}` : '📷 Imagen enviada',
                media: { kind: 'photo', mimeType, caption, tooLarge: true }
            };
        }
        try {
            const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
            return {
                ignored: false,
                text: caption ? `📷 Imagen: ${caption}` : '📷 Imagen enviada',
                media: {
                    kind: 'photo',
                    mimeType,
                    caption,
                    fileSize: buf.length,
                    tooLarge: buf.length > MAX_MEDIA_BYTES,
                    base64Data: buf.length <= MAX_MEDIA_BYTES ? buf.toString('base64') : ''
                }
            };
        } catch (err) {
            logEvent(workspaceId, `Error descargando imagen: ${err.message}`);
            return { ignored: false, text: caption ? `📷 Imagen: ${caption}` : '📷 Imagen enviada', media: null };
        }
    }

    if (content.audioMessage) {
        const isVoice = Boolean(content.audioMessage.ptt);
        const mimeType = (content.audioMessage.mimetype || 'audio/ogg').split(';')[0].trim();
        const duration = Number(content.audioMessage.seconds || 0);
        const fileLength = Number(content.audioMessage.fileLength || 0);
        const tooLarge = fileLength > MAX_MEDIA_BYTES || duration > 60;
        if (tooLarge) {
            return {
                ignored: false,
                text: isVoice ? '🎤 Nota de voz' : '🎵 Audio enviado',
                media: { kind: isVoice ? 'voice' : 'audio', mimeType, duration, tooLarge: true }
            };
        }
        try {
            const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
            return {
                ignored: false,
                text: isVoice ? '🎤 Nota de voz' : '🎵 Audio enviado',
                media: {
                    kind: isVoice ? 'voice' : 'audio',
                    mimeType,
                    duration,
                    fileSize: buf.length,
                    tooLarge: buf.length > MAX_MEDIA_BYTES,
                    base64Data: buf.length <= MAX_MEDIA_BYTES ? buf.toString('base64') : ''
                }
            };
        } catch (err) {
            logEvent(workspaceId, `Error descargando audio: ${err.message}`);
            return { ignored: false, text: isVoice ? '🎤 Nota de voz' : '🎵 Audio enviado', media: null };
        }
    }

    if (content.videoMessage || content.documentMessage) {
        const isVideo = Boolean(content.videoMessage);
        return {
            ignored: false,
            text: isVideo ? '🎬 Video enviado' : '📄 Documento enviado',
            media: { kind: isVideo ? 'video' : 'document', unsupported: true }
        };
    }

    return { ignored: true };
}

function extractEchoText(msg) {
    const content = unwrapMessageContent(msg);
    if (!content) return '';

    if (content.stickerMessage || content.reactionMessage || content.protocolMessage || content.senderKeyDistributionMessage) {
        return '';
    }

    const text =
        (typeof content.conversation === 'string' && content.conversation.trim())
        || (content.extendedTextMessage && typeof content.extendedTextMessage.text === 'string' && content.extendedTextMessage.text.trim())
        || (content.buttonsResponseMessage && content.buttonsResponseMessage.selectedDisplayText)
        || (content.listResponseMessage && content.listResponseMessage.title)
        || '';

    if (text) return text.trim();

    if (content.imageMessage) {
        const caption = (content.imageMessage.caption || '').trim();
        return caption ? `📷 Imagen: ${caption}` : '📷 Imagen enviada';
    }
    if (content.audioMessage) {
        return content.audioMessage.ptt ? '🎤 Nota de voz' : '🎵 Audio enviado';
    }
    if (content.videoMessage) {
        const caption = (content.videoMessage.caption || '').trim();
        return caption ? `🎬 Video: ${caption}` : '🎬 Video enviado';
    }
    if (content.documentMessage) {
        const fileName = (content.documentMessage.fileName || '').trim();
        return fileName ? `📄 Documento: ${fileName}` : '📄 Documento enviado';
    }

    return '';
}

async function flushBurst(session, jid) {
    const burst = session.pendingBursts.get(jid);
    if (!burst) return;
    session.pendingBursts.delete(jid);

    const combinedText = burst.texts.join('\n').trim();
    if (!combinedText) return;

    try {
        if (session.sock) {
            await session.sock.sendPresenceUpdate('composing', jid).catch(() => {});
        }

        const data = await apiPost({
            action: 'incoming',
            workspaceId: session.workspaceId,
            from: burst.from,
            jid,
            altJid: burst.altJid || null,
            contactName: burst.contactName,
            text: combinedText,
            waMessageId: burst.lastMsgId,
            media: burst.media,
            skipPhase0: Boolean(burst.media) || burst.count > 1
        });

        const replies = Array.isArray(data.replies) ? data.replies : [];
        for (const replyText of replies) {
            if (!replyText || !session.sock) continue;
            const sent = await session.sock.sendMessage(jid, { text: String(replyText) });
            if (sent && sent.key && sent.key.id) {
                session.recentSentIds.add(sent.key.id);
                setTimeout(() => session.recentSentIds.delete(sent.key.id), 60000);
            }
            session.outboundCount += 1;
            logEvent(session.workspaceId, `IA respondió a ${burst.contactName || burst.from}: "${String(replyText).slice(0, 60)}"`);
        }

        if (session.sock) {
            await session.sock.sendPresenceUpdate('paused', jid).catch(() => {});
        }
    } catch (err) {
        logEvent(session.workspaceId, `Error procesando ráfaga en CRM: ${err.message}`);
    }
}

async function resolveJidForOutbound(session, digits) {
    const clean = String(digits || '').replace(/\D/g, '');
    if (!clean) return '';

    if (session.knownJidsByDigits.has(clean)) {
        return session.knownJidsByDigits.get(clean);
    }

    const candidates = [clean];
    if (/^52\d{10}$/.test(clean)) candidates.unshift(`521${clean.slice(2)}`);
    else if (/^521\d{10}$/.test(clean)) candidates.push(`52${clean.slice(3)}`);

    for (const candidate of candidates) {
        if (session.knownJidsByDigits.has(candidate)) {
            return session.knownJidsByDigits.get(candidate);
        }
        try {
            const [result] = await session.sock.onWhatsApp(`${candidate}@s.whatsapp.net`);
            if (result && result.exists && result.jid) return result.jid;
        } catch (e) {
            // Siguiente candidato
        }
    }
    return `${candidates[0]}@s.whatsapp.net`;
}

async function stopSession(workspaceId, { logout = false } = {}) {
    const existing = sessions.get(workspaceId);
    if (existing) {
        existing.stopped = true;
        if (existing.reconnectTimer) {
            clearTimeout(existing.reconnectTimer);
            existing.reconnectTimer = null;
        }
        for (const b of existing.pendingBursts.values()) {
            clearTimeout(b.timer);
        }
        existing.pendingBursts.clear();
        if (existing.sock) {
            try {
                if (logout) await existing.sock.logout().catch(() => {});
                existing.sock.end(undefined);
            } catch (e) {
                // Ignorar cierre
            }
        }
        sessions.delete(workspaceId);
    }

    if (logout) {
        try {
            await apiPost({ action: 'clear_auth', workspaceId });
        } catch (err) {
            logEvent(workspaceId, `Error limpiando auth en Firestore: ${err.message}`);
        }
        logEvent(workspaceId, 'Sesión desconectada y credenciales eliminadas.');
    }
}

async function startSession(workspaceId) {
    if (!workspaceId) return;
    await stopSession(workspaceId, { logout: false });

    const session = {
        workspaceId,
        status: 'starting',
        qrDataUrl: '',
        connectedPhone: '',
        connectedName: '',
        inboundCount: 0,
        outboundCount: 0,
        stopped: false,
        reconnectTimer: null,
        sock: null,
        pendingBursts: new Map(),
        recentSentIds: new Set(),
        knownJidsByDigits: new Map()
    };
    sessions.set(workspaceId, session);

    try {
        const auth = await useRemoteFirestoreAuthState(workspaceId);
        const { version } = await fetchLatestBaileysVersion();

        if (session.stopped) return;

        const sock = makeWASocket({
            version,
            auth: auth.state,
            logger: pino({ level: 'silent' }),
            browser: ['CRM Inteligente', 'Chrome', '1.0.0'],
            markOnlineOnConnect: true
        });
        session.sock = sock;

        sock.ev.on('creds.update', auth.saveCreds);

        sock.ev.on('connection.update', async (update) => {
            if (session.stopped) return;
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                session.status = 'qr';
                try {
                    session.qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
                } catch (e) {
                    session.qrDataUrl = '';
                }
                logEvent(workspaceId, 'Nuevo código QR publicado en Ajustes del CRM.');
                await syncWorkspaceStatus(workspaceId, {
                    status: 'qr',
                    qrDataUrl: session.qrDataUrl,
                    connectedPhone: '',
                    connectedName: '',
                    active: false
                });
            }

            if (connection === 'open') {
                session.status = 'connected';
                session.qrDataUrl = '';
                const me = sock.user || {};
                session.connectedPhone = extractDigitsFromJid(me.id);
                session.connectedName = me.name || 'WhatsApp Conectado';
                await auth.flushNow();
                logEvent(workspaceId, `¡WhatsApp CONECTADO! +${session.connectedPhone} (${session.connectedName})`);
                await syncWorkspaceStatus(workspaceId, {
                    status: 'connected',
                    qrDataUrl: '',
                    connectedPhone: session.connectedPhone,
                    connectedName: session.connectedName,
                    active: true
                });
            }

            if (connection === 'close') {
                const statusCode = lastDisconnect && lastDisconnect.error
                    ? new Boom(lastDisconnect.error).output.statusCode
                    : 0;
                const shouldReconnect = !session.stopped && statusCode !== DisconnectReason.loggedOut;
                logEvent(workspaceId, `Conexión cerrada (código ${statusCode}). Reconectar: ${shouldReconnect}`);

                if (shouldReconnect) {
                    session.status = 'reconnecting';
                    await syncWorkspaceStatus(workspaceId, {
                        status: 'reconnecting',
                        qrDataUrl: '',
                        connectedPhone: session.connectedPhone,
                        connectedName: session.connectedName,
                        active: Boolean(session.connectedPhone)
                    });
                    session.reconnectTimer = setTimeout(() => {
                        if (!session.stopped) startSession(workspaceId);
                    }, 3500);
                } else {
                    await stopSession(workspaceId, { logout: statusCode === DisconnectReason.loggedOut });
                }
            }
        });

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (session.stopped || type !== 'notify' || !Array.isArray(messages)) return;

            for (const msg of messages) {
                if (!msg || !msg.key) continue;
                const jid = msg.key.remoteJid || '';
                if (!jid || jid === 'status@broadcast' || jid.endsWith('@g.us') || jid.endsWith('@newsletter')) continue;
                if (msg.key.id && session.recentSentIds.has(msg.key.id)) continue;

                const altJid = msg.key.remoteJidAlt || msg.key.participantAlt || null;

                // Respuesta enviada manualmente desde el teléfono -> sincronizar al CRM sin disparar IA
                if (msg.key.fromMe === true) {
                    const echoText = extractEchoText(msg);
                    if (!echoText) continue;

                    const targetDigits = extractDigitsFromJid(jid);
                    if (targetDigits) session.knownJidsByDigits.set(targetDigits, jid);
                    if (altJid) {
                        const altDigits = extractDigitsFromJid(altJid);
                        if (altDigits) session.knownJidsByDigits.set(altDigits, jid);
                    }

                    const rawTs = Number(msg.messageTimestamp || 0);
                    const timestamp = rawTs > 0 ? (rawTs < 1e12 ? rawTs * 1000 : rawTs) : Date.now();

                    try {
                        await apiPost({
                            action: 'outbound_echo',
                            workspaceId,
                            jid,
                            altJid,
                            text: echoText,
                            messageId: msg.key.id || '',
                            timestamp
                        });
                        logEvent(workspaceId, `Eco de respuesta desde celular sincronizado (${jid}): "${echoText.slice(0, 60)}"`);
                    } catch (echoErr) {
                        logEvent(workspaceId, `Error sincronizando outbound_echo (${jid}): ${echoErr && echoErr.message ? echoErr.message : echoErr}`);
                    }
                    continue;
                }

                const extracted = await extractIncomingPayload(msg, sock, workspaceId);
                if (!extracted || extracted.ignored) continue;

                const fromDigits = extractDigitsFromJid(msg.key.participant || jid);
                if (!fromDigits) continue;
                session.knownJidsByDigits.set(fromDigits, jid);
                if (altJid) {
                    const altDigits = extractDigitsFromJid(altJid);
                    if (altDigits) session.knownJidsByDigits.set(altDigits, jid);
                }

                const contactName = (msg.pushName && String(msg.pushName).trim()) || `+${fromDigits}`;
                session.inboundCount += 1;
                logEvent(workspaceId, `Entrante de ${contactName} (+${fromDigits}): "${extracted.text.slice(0, 60)}"`);

                sock.readMessages([msg.key]).catch(() => {});

                const existingBurst = session.pendingBursts.get(jid);
                if (existingBurst) {
                    clearTimeout(existingBurst.timer);
                    existingBurst.texts.push(extracted.text);
                    existingBurst.lastMsgId = msg.key.id || existingBurst.lastMsgId;
                    existingBurst.altJid = altJid || existingBurst.altJid || null;
                    existingBurst.count += 1;
                    if (extracted.media) existingBurst.media = extracted.media;
                    existingBurst.timer = setTimeout(() => flushBurst(session, jid), DEBOUNCE_MS);
                } else {
                    session.pendingBursts.set(jid, {
                        from: fromDigits,
                        altJid,
                        contactName,
                        texts: [extracted.text],
                        lastMsgId: msg.key.id || '',
                        media: extracted.media,
                        count: 1,
                        timer: setTimeout(() => flushBurst(session, jid), DEBOUNCE_MS)
                    });
                }
            }
        });
    } catch (err) {
        logEvent(workspaceId, `Error iniciando sesión: ${err.message}`);
        await syncWorkspaceStatus(workspaceId, { status: 'error', qrDataUrl: '', active: false });
    }
}

// Migración única de auth_info/ local a Firestore si ya existía una sesión vinculada localmente
async function migrateLocalAuthIfPresent(defaultWorkspaceId) {
    const localAuthDir = path.join(__dirname, 'auth_info');
    const credsPath = path.join(localAuthDir, 'creds.json');
    if (!defaultWorkspaceId || !fs.existsSync(credsPath)) return false;

    try {
        const files = fs.readdirSync(localAuthDir).filter((f) => f.endsWith('.json'));
        if (files.length === 0) return false;
        const updates = {};
        for (const file of files) {
            const rawKey = file.replace(/\.json$/, '');
            const content = fs.readFileSync(path.join(localAuthDir, file), 'utf8');
            updates[rawKey] = content;
        }
        await apiPost({ action: 'save_auth', workspaceId: defaultWorkspaceId, updates });
        logEvent(defaultWorkspaceId, `Sesión local (${files.length} archivos) migrada automáticamente a Firestore.`);
        return true;
    } catch (err) {
        logEvent(defaultWorkspaceId, `No se pudo migrar auth_info local: ${err.message}`);
        return false;
    }
}

// Reclamo atómico anti-duplicados: solo procesa si status sigue siendo 'pending'
async function claimPendingDoc(db, docRef) {
    return db.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        if (!snap.exists) return null;
        const data = snap.data() || {};
        if (data.status !== 'pending') return null;
        tx.update(docRef, {
            status: 'processing',
            claimedAt: Date.now()
        });
        return data;
    });
}

async function handleCommandDoc(db, docSnap) {
    let cmd;
    try {
        cmd = await claimPendingDoc(db, docSnap.ref);
    } catch (err) {
        logEvent('', `Error reclamando comando ${docSnap.id}: ${err.message}`);
        return;
    }
    if (!cmd) return;

    const workspaceId = typeof cmd.workspaceId === 'string' ? cmd.workspaceId.trim() : '';
    const action = typeof cmd.action === 'string' ? cmd.action.trim().toLowerCase() : '';

    if (!workspaceId) {
        await docSnap.ref.update({ status: 'failed', error: 'missing_workspaceId', failedAt: Date.now() }).catch(() => {});
        return;
    }

    try {
        if (action === 'connect') {
            logEvent(workspaceId, 'Comando en tiempo real recibido: CONECTAR WhatsApp');
            startSession(workspaceId);
        } else if (action === 'disconnect') {
            logEvent(workspaceId, 'Comando en tiempo real recibido: DESCONECTAR WhatsApp');
            await stopSession(workspaceId, { logout: true });
        } else {
            await docSnap.ref.update({ status: 'failed', error: `unknown_action:${action}`, failedAt: Date.now() }).catch(() => {});
            return;
        }
        await docSnap.ref.update({ status: 'dispatched', dispatchedAt: Date.now() }).catch(() => {});
    } catch (err) {
        logEvent(workspaceId, `Error ejecutando comando ${action}: ${err.message}`);
        await docSnap.ref.update({ status: 'failed', error: err.message || 'command_error', failedAt: Date.now() }).catch(() => {});
    }
}

async function handleOutboundDoc(db, docSnap) {
    let item;
    try {
        item = await claimPendingDoc(db, docSnap.ref);
    } catch (err) {
        logEvent('', `Error reclamando mensaje saliente ${docSnap.id}: ${err.message}`);
        return;
    }
    if (!item) return;

    const workspaceId = typeof item.workspaceId === 'string' ? item.workspaceId.trim() : '';
    const text = typeof item.text === 'string' ? item.text.trim() : '';

    if (!text) {
        await docSnap.ref.update({ status: 'failed', error: 'empty_text', failedAt: Date.now() }).catch(() => {});
        return;
    }

    const session = sessions.get(workspaceId)
        || (sessions.size === 1 ? Array.from(sessions.values())[0] : null);

    if (!session || session.status !== 'connected' || !session.sock) {
        logEvent(workspaceId, `Sesión no conectada para enviar mensaje manual a ${item.to}`);
        await docSnap.ref.update({ status: 'failed', error: 'session_not_connected', failedAt: Date.now() }).catch(() => {});
        return;
    }

    try {
        const jid = item.jid || (await resolveJidForOutbound(session, item.to));
        if (!jid) {
            await docSnap.ref.update({ status: 'failed', error: 'invalid_destination', failedAt: Date.now() }).catch(() => {});
            return;
        }

        const sent = await session.sock.sendMessage(jid, { text });
        if (sent && sent.key && sent.key.id) {
            session.recentSentIds.add(sent.key.id);
            setTimeout(() => session.recentSentIds.delete(sent.key.id), 60000);
        }
        session.outboundCount += 1;
        logEvent(session.workspaceId, `Mensaje manual enviado a ${item.to} (${jid}): "${text.slice(0, 60)}"`);
        await docSnap.ref.update({ status: 'dispatched', dispatchedAt: Date.now() }).catch(() => {});
    } catch (err) {
        logEvent(session.workspaceId, `Error enviando mensaje manual a ${item.to}: ${err.message}`);
        await docSnap.ref.update({ status: 'failed', error: err.message || 'send_error', failedAt: Date.now() }).catch(() => {});
    }
}

function startFirestoreListeners(db) {
    // Sin orderBy: usa índice automático de campo único (no requiere índices compuestos)
    db.collection('_whatsapp_bridge_commands')
        .where('status', '==', 'pending')
        .onSnapshot(
            (snapshot) => {
                for (const change of snapshot.docChanges()) {
                    if (change.type === 'added') {
                        handleCommandDoc(db, change.doc).catch((err) => {
                            logEvent('', `Error no controlado en comando ${change.doc.id}: ${err.message}`);
                        });
                    }
                }
            },
            (err) => {
                logEvent('', `Error en listener _whatsapp_bridge_commands: ${err && err.message ? err.message : err}`);
            }
        );

    db.collection('_whatsapp_bridge_outbox')
        .where('status', '==', 'pending')
        .onSnapshot(
            (snapshot) => {
                for (const change of snapshot.docChanges()) {
                    if (change.type === 'added') {
                        handleOutboundDoc(db, change.doc).catch((err) => {
                            logEvent('', `Error no controlado en outbox ${change.doc.id}: ${err.message}`);
                        });
                    }
                }
            },
            (err) => {
                logEvent('', `Error en listener _whatsapp_bridge_outbox: ${err && err.message ? err.message : err}`);
            }
        );

    logEvent('', 'Listeners Firestore en tiempo real activos (_whatsapp_bridge_commands y _whatsapp_bridge_outbox).');
}

async function bootstrapSessions() {
    try {
        const data = await apiGet('action=list_active_sessions');
        const activeList = Array.isArray(data.sessions) ? data.sessions : [];

        if (activeList.length > 0) {
            logEvent('', `Restaurando ${activeList.length} sesión(es) activa(s) desde Firestore...`);
            for (const s of activeList) {
                await startSession(s.workspaceId);
            }
        } else if (data.defaultWorkspaceId) {
            const migrated = await migrateLocalAuthIfPresent(data.defaultWorkspaceId);
            if (migrated) {
                await startSession(data.defaultWorkspaceId);
            }
        }
    } catch (err) {
        logEvent('', `Error listando sesiones activas al arrancar: ${err.message}`);
    }
}

const server = http.createServer((req, res) => {
    const summary = Array.from(sessions.values()).map((s) => ({
        workspaceId: s.workspaceId,
        status: s.status,
        connectedPhone: s.connectedPhone,
        inboundCount: s.inboundCount,
        outboundCount: s.outboundCount
    }));

    if (req.url === '/health' || req.url === '/status') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, activeSessions: summary.length, sessions: summary, logs: globalLogs.slice(0, 20) }));
        return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>CRM WhatsApp Bridge Multi-Tenant</title>
<style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;padding:32px;max-width:720px;margin:0 auto;}pre{background:#020617;padding:16px;border-radius:12px;overflow:auto;}</style>
</head>
<body>
  <h1>💬 CRM WhatsApp Bridge Multi-Tenant</h1>
  <p>Gestiona tus conexiones desde <strong>Ajustes → WhatsApp</strong> dentro del CRM.</p>
  <h3>Sesiones activas (${summary.length})</h3>
  <pre>${JSON.stringify(summary, null, 2)}</pre>
  <h3>Eventos recientes</h3>
  <pre>${globalLogs.slice(0, 20).join('\n') || 'Sin eventos aún.'}</pre>
</body></html>`);
});

server.listen(BRIDGE_PORT, () => {
    logEvent('', `Puente Multi-Tenant escuchando en puerto ${BRIDGE_PORT} (/health activo)`);
    bootstrapSessions();
    startFirestoreListeners(firestoreDb);
});
