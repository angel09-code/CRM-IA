/* =====================================================================
   NETLIFY FUNCTION — WEBHOOK TELEGRAM BOT API + MOTOR PRE-VENTA IA
   (telegram-webhook.js)
   =====================================================================
   - Recibe POST de Telegram Bot API (body.message con chat.id, from, text).
   - Ignora silenciosamente (200 OK) cualquier update sin message.text.
   - Deduplica por lastTelegramMessageId / telegramMessageId para evitar
     respuestas duplicadas ante reintentos de Telegram.
   - Guarda el mensaje entrante en /workspaces/{TELEGRAM_WORKSPACE_ID}/leads.
   - Si el lead tiene aiPaused === true, guarda el mensaje pero NO ejecuta
     respuestas automáticas.
   - Motor pre-venta:
     1) Fase 0 (0 tokens): evalúa quickReplies activas de /agents/main.
     2) IA Pre-venta: si el agente 'ventas' está activo, llama a Groq
        (con respaldo Gemini, igual que gemini.js) con Base de Conocimiento
        y últimos 8 mensajes, exigiendo JSON
        { reply, handoffRequired, handoffReason, extracted }.
     3) Protocolo Handoff a Humano: pausa IA, marca handoffStatus='pending',
        agrega etiqueta #ListoParaVendedor y crea tarea prioritaria.
   ===================================================================== */

'use strict';

const { FieldValue } = require('firebase-admin/firestore');
const firebaseAdmin = require('./_firebase-admin');

const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL_SMART = 'openai/gpt-oss-120b';
const GEMINI_ENDPOINT =
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent';

const GROQ_TIMEOUT_MS = 4500;
const GEMINI_FALLBACK_TIMEOUT_MS = 3000;
const TELEGRAM_FETCH_TIMEOUT_MS = 5000;
const MAX_KNOWLEDGE_BASE_CHARS = 3000;
const QUICK_REPLY_MAX_CHARS = 60;

const GENERIC_GREETING_KEYWORDS = new Set([
    'hola',
    'buenos dias',
    'buenas tardes',
    'buenas noches',
    'buen dia',
    'hey'
]);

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

async function fetchWithTimeout(url, options, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, Object.assign({}, options, { signal: controller.signal }));
    } finally {
        clearTimeout(timer);
    }
}

function normalizeTextForMatch(str) {
    return String(str || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim();
}

function sanitizeKnowledgeBase(value, maxChars = MAX_KNOWLEDGE_BASE_CHARS) {
    if (typeof value !== 'string') return '';
    return value.trim().slice(0, maxChars);
}

const BROKEN_JSON_FALLBACK_REPLY = 'Disculpa, ¿me podrías repetir eso último para ayudarte mejor?';
const MAX_BRAND_RULES_CHARS = 300;
const VALID_PERSONALITY_TONES = new Set(['cercano', 'profesional', 'juvenil']);
const VALID_PERSONALITY_ADDRESSING = new Set(['tu', 'usted']);
const VALID_PERSONALITY_EMOJIS = new Set(['ninguno', 'moderado', 'expresivo']);

function stripMarkdownCodeFences(text) {
    if (!text) return '';
    return String(text)
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
}

function safeParseJson(text) {
    if (!text) return null;
    const cleaned = stripMarkdownCodeFences(text);
    if (!cleaned) return null;
    try {
        return JSON.parse(cleaned);
    } catch (e) {
        return null;
    }
}

function parseJsonObject(raw) {
    const cleaned = stripMarkdownCodeFences(raw);
    const direct = safeParseJson(cleaned);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct;
    const first = cleaned.indexOf('{');
    const last = cleaned.lastIndexOf('}');
    if (first !== -1 && last > first) {
        const sliced = safeParseJson(cleaned.slice(first, last + 1));
        if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) return sliced;
    }
    return null;
}

function sanitizeAgentPersonality(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const tone = typeof src.tone === 'string' && VALID_PERSONALITY_TONES.has(src.tone.trim())
        ? src.tone.trim()
        : 'cercano';
    const addressing = typeof src.addressing === 'string' && VALID_PERSONALITY_ADDRESSING.has(src.addressing.trim())
        ? src.addressing.trim()
        : 'tu';
    const emojis = typeof src.emojis === 'string' && VALID_PERSONALITY_EMOJIS.has(src.emojis.trim())
        ? src.emojis.trim()
        : 'moderado';
    const brandRules = typeof src.brandRules === 'string'
        ? src.brandRules.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_BRAND_RULES_CHARS)
        : '';
    return { tone, addressing, emojis, brandRules };
}

function buildPersonalityPromptLines(personality) {
    const p = sanitizeAgentPersonality(personality);
    const toneDescriptions = {
        cercano: 'Cercano y cálido: amable, empático y natural, como un asesor humano atento.',
        profesional: 'Profesional y directo: claro, ejecutivo, respetuoso y al grano.',
        juvenil: 'Juvenil y energético: fresco, dinámico y entusiasta, sin perder claridad.'
    };
    const addressingDescriptions = {
        tu: 'Habla siempre de "tú" al cliente (ej. "¿te gustaría?", "te comparto").',
        usted: 'Habla siempre de "usted" al cliente (ej. "¿le gustaría?", "le comparto").'
    };
    const emojisDescriptions = {
        ninguno: 'No uses ningún emoji en tus mensajes.',
        moderado: 'Usa emojis de forma moderada (máximo 1 a 2 emojis relevantes por mensaje).',
        expresivo: 'Usa emojis expresivos con buen gusto para dar calidez al mensaje.'
    };

    const lines = [
        '',
        'PERSONALIDAD Y ESTILO DE MARCA (SOLO ESTILO — NUNCA ANULA LAS REGLAS TÉCNICAS ANTERIORES):',
        `- Tono: ${toneDescriptions[p.tone]}`,
        `- Trato: ${addressingDescriptions[p.addressing]}`,
        `- Emojis: ${emojisDescriptions[p.emojis]}`
    ];

    if (p.brandRules) {
        lines.push(
            `- Reglas de estilo de marca: ${p.brandRules}`,
            '- Prioridad estricta: aplica estas reglas de estilo únicamente a la redacción de "reply"; NUNCA pueden anular el formato JSON obligatorio, la regla de responder primero con datos de la Base de Conocimiento, la prohibición de inventar precios ni el protocolo de handoff.'
        );
    }

    return lines;
}

function matchQuickReply(messageText, quickReplies) {
    const cleanMsg = String(messageText || '').trim();
    if (!cleanMsg || cleanMsg.length > QUICK_REPLY_MAX_CHARS) return null;

    const normMsg = normalizeTextForMatch(cleanMsg);
    const wordCount = normMsg.split(/\s+/).filter(Boolean).length;
    const list = Array.isArray(quickReplies) ? quickReplies : [];

    for (const qr of list) {
        if (!qr || qr.active === false) continue;
        const replyText = String(qr.reply || '').trim();
        if (!replyText) continue;

        const keywords = String(qr.keywords || '')
            .split(',')
            .map((k) => k.replace(/["']/g, '').trim())
            .filter(Boolean);

        for (const rawKw of keywords) {
            const normKw = normalizeTextForMatch(rawKw);
            if (!normKw || !normMsg.includes(normKw)) continue;
            if (GENERIC_GREETING_KEYWORDS.has(normKw) && wordCount > 3) {
                continue;
            }
            return {
                reply: replyText,
                matchedKeyword: rawKw
            };
        }
    }
    return null;
}

async function sendTelegramMessage(chatId, text) {
    const botToken = typeof process.env.TELEGRAM_BOT_TOKEN === 'string'
        ? process.env.TELEGRAM_BOT_TOKEN.trim()
        : '';

    if (!botToken) {
        console.warn('[telegram-webhook] Falta TELEGRAM_BOT_TOKEN; no se puede enviar respuesta automática.');
        return { ok: false, error: 'TELEGRAM_BOT_TOKEN no configurado.' };
    }

    const cleanText = String(text || '').trim();
    if (!cleanText) {
        return { ok: false, error: 'Texto vacío.' };
    }

    const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
    try {
        const res = await fetchWithTimeout(
            url,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    chat_id: String(chatId),
                    text: cleanText
                })
            },
            TELEGRAM_FETCH_TIMEOUT_MS
        );

        const data = await res.json().catch(() => null);
        if (!res.ok || !data || data.ok !== true) {
            const detail = data && data.description
                ? String(data.description)
                : `Error HTTP ${res.status} de Telegram`;
            console.error('[telegram-webhook] Error enviando sendMessage:', detail);
            return { ok: false, error: detail };
        }
        return {
            ok: true,
            telegramMessageId: data.result && data.result.message_id != null
                ? String(data.result.message_id)
                : ''
        };
    } catch (err) {
        console.error('[telegram-webhook] Excepción al llamar Telegram sendMessage:', err);
        return { ok: false, error: (err && err.message) || 'Error de red con Telegram' };
    }
}

async function callGroq({ model, systemInstruction, contents, temperature, maxOutputTokens, expectJson, timeoutMs }) {
    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) {
        const err = new Error('Falta GROQ_API_KEY');
        err.statusCode = 500;
        err.retryable = true;
        throw err;
    }

    const messages = [{ role: 'system', content: systemInstruction }];
    if (Array.isArray(contents)) {
        for (const item of contents) {
            const role = item.role === 'model' ? 'assistant' : 'user';
            const text = Array.isArray(item.parts)
                ? item.parts.map((p) => (typeof p.text === 'string' ? p.text : '')).join('')
                : '';
            if (text.trim()) {
                messages.push({ role, content: text.trim() });
            }
        }
    }

    const body = {
        model,
        messages,
        temperature,
        max_tokens: Math.max(Number(maxOutputTokens) || 0, 600)
    };
    if (expectJson) {
        body.response_format = { type: 'json_object' };
    }

    let res;
    try {
        res = await fetchWithTimeout(
            GROQ_ENDPOINT,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiKey}`
                },
                body: JSON.stringify(body)
            },
            timeoutMs
        );
    } catch (err) {
        const error = new Error('Groq tardó demasiado o falló la conexión.');
        error.statusCode = 504;
        error.retryable = true;
        throw error;
    }

    const data = await res.json().catch(() => null);
    if (!res.ok) {
        const providerMsg = data && data.error && data.error.message ? String(data.error.message).trim() : '';
        const error = new Error(providerMsg || `Error de Groq (HTTP ${res.status})`);
        error.statusCode = res.status;
        error.retryable = res.status === 429 || res.status >= 500;
        throw error;
    }

    const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
    const text = choice && choice.message && typeof choice.message.content === 'string'
        ? choice.message.content.trim()
        : '';

    if (!text) {
        const error = new Error('Groq devolvió una respuesta vacía.');
        error.statusCode = 502;
        error.retryable = true;
        throw error;
    }
    return text;
}

async function callGeminiFallback({ systemInstruction, contents, temperature, maxOutputTokens, expectJson, timeoutMs }) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
        const err = new Error('No hay clave de respaldo GEMINI_API_KEY.');
        err.statusCode = 503;
        throw err;
    }

    const resolvedMaxTokens = Math.max(Number(maxOutputTokens) || 0, 600);
    const generationConfig = {
        temperature,
        maxOutputTokens: resolvedMaxTokens,
        thinkingConfig: { thinkingBudget: 0 },
        responseMimeType: expectJson === false ? 'text/plain' : 'application/json'
    };

    let res;
    try {
        res = await fetchWithTimeout(
            GEMINI_ENDPOINT,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-goog-api-key': apiKey
                },
                body: JSON.stringify({
                    systemInstruction: { parts: [{ text: systemInstruction }] },
                    contents,
                    generationConfig
                })
            },
            timeoutMs
        );
    } catch (err) {
        const error = new Error('El servicio de respaldo de IA tardó demasiado o falló la conexión.');
        error.statusCode = 504;
        throw error;
    }

    const data = await res.json().catch(() => null);
    if (!res.ok) {
        const error = new Error(`Error de Gemini fallback (HTTP ${res.status})`);
        error.statusCode = res.status === 429 ? 429 : 503;
        throw error;
    }

    const candidate = data && Array.isArray(data.candidates) ? data.candidates[0] : null;
    const parts = candidate && candidate.content && Array.isArray(candidate.content.parts)
        ? candidate.content.parts
        : [];
    const text = parts.map((p) => (typeof p.text === 'string' ? p.text : '')).join('').trim();

    if (!text) {
        const error = new Error('La IA de respaldo devolvió una respuesta vacía.');
        error.statusCode = 502;
        throw error;
    }
    return text;
}

async function callAI({ systemInstruction, contents, temperature = 0.4, maxOutputTokens = 700, expectJson = true }) {
    try {
        return await callGroq({
            model: GROQ_MODEL_SMART,
            systemInstruction,
            contents,
            temperature,
            maxOutputTokens,
            expectJson,
            timeoutMs: GROQ_TIMEOUT_MS
        });
    } catch (groqErr) {
        if (groqErr && groqErr.retryable && process.env.GEMINI_API_KEY) {
            console.warn(`[telegram-webhook] Groq falló (${groqErr.message}). Usando respaldo Gemini…`);
            return await callGeminiFallback({
                systemInstruction,
                contents,
                temperature,
                maxOutputTokens,
                expectJson,
                timeoutMs: GEMINI_FALLBACK_TIMEOUT_MS
            });
        }
        throw groqErr;
    }
}

const PLACEHOLDER_EXTRACTED_VALUES = new Set([
    'null',
    'none',
    'n/a',
    'na',
    'ninguno',
    'ninguna',
    'desconocido',
    'desconocida',
    'sin dato',
    'sin datos',
    '-'
]);

function cleanExtractedText(raw, maxLen) {
    if (typeof raw !== 'string') return null;
    const cleaned = raw.replace(/\s+/g, ' ').trim();
    if (cleaned.length < 2) return null;
    if (PLACEHOLDER_EXTRACTED_VALUES.has(cleaned.toLowerCase())) return null;
    return cleaned.slice(0, maxLen);
}

function sanitizeExtractedEmail(raw) {
    if (typeof raw !== 'string') return null;
    const email = raw.trim().toLowerCase();
    if (!email || !email.includes('@') || !email.includes('.')) return null;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return null;
    return email.slice(0, 160);
}

function sanitizeExtractedPhone(raw) {
    if (typeof raw !== 'string' && typeof raw !== 'number') return null;
    const phone = String(raw).trim();
    if (!phone) return null;
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 20) return null;
    return phone.slice(0, 32);
}

function sanitizeExtractedValue(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    let num = NaN;
    if (typeof raw === 'number') {
        num = raw;
    } else if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
            num = Number(trimmed);
        }
    }
    if (!Number.isFinite(num) || num <= 0) return null;
    return Math.round(num * 100) / 100;
}

function sanitizeExtractedData(rawExtracted) {
    const src = rawExtracted && typeof rawExtracted === 'object' && !Array.isArray(rawExtracted)
        ? rawExtracted
        : {};

    return {
        email: sanitizeExtractedEmail(src.email),
        phone: sanitizeExtractedPhone(src.phone),
        value: sanitizeExtractedValue(src.value),
        city: cleanExtractedText(src.city, 120),
        productInterest: cleanExtractedText(src.productInterest, 200)
    };
}

function buildExtractedLeadPatch(extracted, existingLeadData) {
    const patch = {};
    if (!extracted || typeof extracted !== 'object') {
        return patch;
    }

    if (extracted.email) {
        patch.email = extracted.email;
    }
    if (extracted.phone) {
        patch.phone = extracted.phone;
    }
    if (typeof extracted.value === 'number' && Number.isFinite(extracted.value) && extracted.value > 0) {
        patch.value = extracted.value;
    }
    if (extracted.city) {
        patch.city = extracted.city;
    }
    if (extracted.productInterest) {
        patch.productInterest = extracted.productInterest;
    }

    const prevNotes = typeof (existingLeadData && existingLeadData.notes) === 'string'
        ? existingLeadData.notes.trim()
        : '';
    const normPrevNotes = normalizeTextForMatch(prevNotes);
    const noteAdditions = [];

    if (extracted.productInterest) {
        const interestLine = `Interés: ${extracted.productInterest}`;
        if (!normPrevNotes.includes(normalizeTextForMatch(interestLine))) {
            noteAdditions.push(interestLine);
        }
    }
    if (extracted.city) {
        const cityLine = `Ciudad: ${extracted.city}`;
        if (!normPrevNotes.includes(normalizeTextForMatch(cityLine))) {
            noteAdditions.push(cityLine);
        }
    }

    if (noteAdditions.length > 0) {
        patch.notes = prevNotes
            ? `${prevNotes}\n${noteAdditions.join('\n')}`
            : noteAdditions.join('\n');
    }

    return patch;
}

const HANDOFF_NOTE_HEADER = '📋 Resumen IA de traspaso';
const MAX_HANDOFF_SUMMARY_CHARS = 800;
const INITIAL_HANDOFF_STAGE_KEYS = new Set([
    'entrantes',
    'nuevos',
    'nuevo',
    'contacto',
    'contacto_inicial'
]);
const TERMINAL_STAGE_KEYS = new Set([
    'ganado',
    'perdido'
]);
const DEFAULT_PIPELINE_STAGES = [
    { key: 'entrantes', title: 'Prospectos entrantes', order: 0 },
    { key: 'contacto', title: 'CONTACTO INICIAL (IA)', order: 1 },
    { key: 'propuesta', title: 'PROPUESTA ENVIADA', order: 2 },
    { key: 'ganado', title: 'CIERRE GANADO', order: 3 }
];

function sanitizeHandoffSummary(rawSummary) {
    if (Array.isArray(rawSummary)) {
        const lines = rawSummary
            .map((item) => (typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : ''))
            .filter(Boolean)
            .slice(0, 3)
            .map((line) => (/^[-•*]/.test(line) ? line : `- ${line}`));
        return lines.join('\n').slice(0, MAX_HANDOFF_SUMMARY_CHARS).trim();
    }
    if (typeof rawSummary !== 'string') return '';
    return rawSummary
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .join('\n')
        .slice(0, MAX_HANDOFF_SUMMARY_CHARS)
        .trim();
}

function buildFallbackHandoffSummary({ leadData, extracted, handoffReason }) {
    const interest = (extracted && extracted.productInterest)
        || (leadData && leadData.productInterest)
        || '';
    const city = (extracted && extracted.city) || (leadData && leadData.city) || '';
    const email = (extracted && extracted.email) || (leadData && leadData.email) || '';
    const phone = (extracted && extracted.phone) || (leadData && leadData.phone) || '';
    const value = (extracted && typeof extracted.value === 'number' && extracted.value > 0)
        ? extracted.value
        : ((leadData && typeof leadData.value === 'number' && leadData.value > 0) ? leadData.value : 0);

    const knownDataParts = [];
    if (interest) knownDataParts.push(`Producto/Interés: ${interest}`);
    if (city) knownDataParts.push(`Ciudad: ${city}`);
    if (email) knownDataParts.push(`Correo: ${email}`);
    if (phone) knownDataParts.push(`Teléfono: ${phone}`);
    if (value > 0) knownDataParts.push(`Valor estimado: $${value}`);

    const buscaLine = interest
        ? `- Qué busca: ${interest}`
        : `- Qué busca: ${handoffReason || 'Atención personalizada con asesor'}`;
    const datosLine = knownDataParts.length > 0
        ? `- Datos clave: ${knownDataParts.join(' · ')}`
        : '- Datos clave: Sin datos adicionales registrados todavía.';
    const pasoLine = `- Siguiente paso sugerido: Contactar al prospecto para atender "${handoffReason || 'su solicitud de traspaso'}".`;

    return [buscaLine, datosLine, pasoLine].join('\n');
}

function formatHandoffInternalNoteText(summaryText) {
    const clean = String(summaryText || '').trim();
    if (!clean) return HANDOFF_NOTE_HEADER;
    if (clean.startsWith(HANDOFF_NOTE_HEADER)) return clean;
    return `${HANDOFF_NOTE_HEADER}\n${clean}`;
}

function isTerminalStage(stage) {
    if (!stage) return false;
    const normKey = normalizeTextForMatch(stage.key);
    if (TERMINAL_STAGE_KEYS.has(normKey)) return true;
    const normTitle = normalizeTextForMatch(stage.title);
    return normTitle.includes('ganado') || normTitle.includes('perdido');
}

async function loadWorkspaceStages(db, workspaceId) {
    try {
        const snap = await db
            .collection('workspaces')
            .doc(workspaceId)
            .collection('stages')
            .get();

        if (!snap.empty) {
            return snap.docs
                .map((doc) => {
                    const data = doc.data() || {};
                    const parsedOrder = Number(data.order);
                    return {
                        key: typeof data.key === 'string' && data.key.trim() ? data.key.trim() : doc.id,
                        title: typeof data.title === 'string' && data.title.trim() ? data.title.trim() : doc.id,
                        order: Number.isFinite(parsedOrder) ? parsedOrder : 999
                    };
                })
                .sort((a, b) => a.order - b.order);
        }
    } catch (err) {
        console.warn('[telegram-webhook] No se pudieron leer las etapas del workspace; usando etapas por defecto:', err && err.message ? err.message : err);
    }

    return DEFAULT_PIPELINE_STAGES.map((s) => Object.assign({}, s));
}

async function resolveHandoffStageTransition(db, workspaceId, currentStageKey) {
    const rawCurrentKey = typeof currentStageKey === 'string' ? currentStageKey.trim() : '';
    const normCurrentKey = normalizeTextForMatch(rawCurrentKey);

    // Regla de seguridad: NUNCA mover si ya está en ganado o perdido
    if (TERMINAL_STAGE_KEYS.has(normCurrentKey)) {
        return null;
    }

    const stages = await loadWorkspaceStages(db, workspaceId);
    if (!Array.isArray(stages) || stages.length === 0) {
        return null;
    }

    const targetStage = stages.find((s) => normalizeTextForMatch(s.key) === 'propuesta' && !isTerminalStage(s))
        || stages.find((s) => {
            if (isTerminalStage(s)) return false;
            const k = normalizeTextForMatch(s.key);
            const t = normalizeTextForMatch(s.title);
            return k.includes('propuesta') || k.includes('calificado') || t.includes('propuesta') || t.includes('calificado');
        })
        || null;

    if (!targetStage) {
        return null;
    }

    const normTargetKey = normalizeTextForMatch(targetStage.key);
    if (normCurrentKey && normCurrentKey === normTargetKey) {
        return null;
    }

    const currentStage = normCurrentKey
        ? stages.find((s) => normalizeTextForMatch(s.key) === normCurrentKey) || null
        : null;

    // Regla de seguridad: NUNCA mover si ya está en una etapa terminal o igual/más avanzada que propuesta
    if (currentStage) {
        if (isTerminalStage(currentStage)) return null;
        if (currentStage.order >= targetStage.order) return null;
    }

    const isEligibleInitial = !normCurrentKey
        || INITIAL_HANDOFF_STAGE_KEYS.has(normCurrentKey)
        || (currentStage && currentStage.order < targetStage.order);

    if (!isEligibleInitial) {
        return null;
    }

    return {
        fromStageKey: rawCurrentKey,
        fromStageTitle: (currentStage && currentStage.title) || rawCurrentKey || 'Sin etapa',
        toStageKey: targetStage.key,
        toStageTitle: targetStage.title || targetStage.key
    };
}

const MAX_HANDOFF_CUSTOM_NOTE_CHARS = 120;
const DEFAULT_HANDOFF_REQUIREMENTS = {
    askProduct: true,
    askDetails: true,
    askContact: false,
    customNote: ''
};

function sanitizeHandoffRequirements(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
        askProduct: src.askProduct !== undefined ? Boolean(src.askProduct) : DEFAULT_HANDOFF_REQUIREMENTS.askProduct,
        askDetails: src.askDetails !== undefined ? Boolean(src.askDetails) : DEFAULT_HANDOFF_REQUIREMENTS.askDetails,
        askContact: src.askContact !== undefined ? Boolean(src.askContact) : DEFAULT_HANDOFF_REQUIREMENTS.askContact,
        customNote: typeof src.customNote === 'string'
            ? src.customNote.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_HANDOFF_CUSTOM_NOTE_CHARS)
            : ''
    };
}

function buildHandoffRequirementsPromptLines(handoffRequirements) {
    const req = sanitizeHandoffRequirements(handoffRequirements);
    const items = [];
    if (req.askProduct) items.push('Producto o servicio de interés');
    if (req.askDetails) items.push('Cantidad, modelo o presupuesto estimado');
    if (req.askContact) items.push('Teléfono o correo de contacto');
    if (req.customNote) items.push(req.customNote);

    if (items.length === 0) {
        return [];
    }

    return [
        '',
        'DATOS PREVIOS CONFIGURADOS ANTES DEL TRASPASO A ASESOR (PRIORIDAD SOBRE EL CASO 2 DE HANDOFF):',
        ...items.map((item) => `- ${item}`),
        '- REGLA OBLIGATORIA ANTES DE TRANSFERIR: cuando el cliente muestre intención de compra o pida cotización (ej. "quiero uno", "me interesa comprarlo", "cotízame"), NO actives "handoffRequired": true todavía si aún falta alguno de los datos configurados arriba (y no aparece ya registrado ni en el historial). En ese turno DEBES responder con "handoffRequired": false, "handoffReason": "", "handoffSummary": "" (respondiendo antes cualquier duda de la Base de Conocimiento si la hubo) y pedirle TODOS los datos faltantes juntos en una sola pregunta breve y amable.',
        '- CUÁNDO SÍ ACTIVAR EL TRASPASO: únicamente en el siguiente mensaje, cuando el cliente ya entregue esos datos faltantes, O si insiste explícitamente en hablar con una persona/asesor humano, O se niega a darlos, O muestra molestia/frustración/queja, dispara "handoffRequired": true DE INMEDIATO con su "handoffReason" y el resumen de 3 viñetas en "handoffSummary".'
    ];
}

async function generatePresaleReply({ leadData, recentMessages, knowledgeBase, personality, handoffRequirements }) {
    const contactName = (leadData && leadData.contact) ? String(leadData.contact).trim() : 'Cliente';
    const company = (leadData && leadData.company && leadData.company !== 'Telegram')
        ? String(leadData.company).trim()
        : '';
    const email = (leadData && leadData.email) ? String(leadData.email).trim() : '';
    const phone = (leadData && leadData.phone) ? String(leadData.phone).trim() : '';
    const city = (leadData && leadData.city) ? String(leadData.city).trim() : '';
    const productInterest = (leadData && leadData.productInterest) ? String(leadData.productInterest).trim() : '';
    const currentValue = (leadData && typeof leadData.value === 'number' && Number.isFinite(leadData.value) && leadData.value > 0)
        ? leadData.value
        : 0;

    const knownParts = [`Nombre=${contactName}`];
    if (company) knownParts.push(`Empresa=${company}`);
    if (email) knownParts.push(`Correo=${email}`);
    if (phone) knownParts.push(`Teléfono=${phone}`);
    if (city) knownParts.push(`Ciudad=${city}`);
    if (productInterest) knownParts.push(`Interés=${productInterest}`);
    if (currentValue > 0) knownParts.push(`ValorEstimado=${currentValue}`);

    const systemLines = [
        'Eres el Asistente IA de atención pre-venta en Telegram.',
        'Tu función es ESTRICTAMENTE pre-venta, conversando como una persona real: amable, directa y natural en español.',
        '',
        'REGLAS DE CONVERSACIÓN (OBLIGATORIAS):',
        '- MENSAJES CORTOS Y NATURALES: Conversa como un asesor real, amable y directo (sin rodeos ni interrogatorios).',
        '- PRIMERO RESPONDE, LUEGO PREGUNTA: Si el cliente pregunta un precio o dato que SÍ está en la Base de Conocimiento, dáselo de inmediato en esa misma respuesta. NUNCA retengas el precio ni la información para exigirle primero su teléfono, correo o ciudad.',
        '- CERO BUCLES AL IDENTIFICAR PRODUCTOS: Si el cliente no sabe el nombre exacto del producto (ej. dice "una bolsa bandolera" o "no sé el nombre"), NO le vuelvas a pedir el nombre exacto; muéstrale de inmediato las opciones reales de tu Base de Conocimiento que coincidan estrictamente con esa categoría (nunca mezcles productos de otra categoría, como mochilas si pidió bandolera) con su precio, y pregúntale cuál le interesa.',
        '- AGRUPA PREGUNTAS: Cuando falten datos configurados antes del traspaso (ej. cantidad, ciudad, teléfono o correo), pídelos juntos en máximo 1 mensaje amable y corto, no en 4 preguntas separadas una por una.',
        '- CERO REPETICIONES INNECESARIAS: Si el cliente ya dio su correo, producto, teléfono o ciudad, NO los repitas en cada respuesta. Tampoco repitas el precio ni el SKU si ya se mencionó en el mensaje inmediatamente anterior, salvo que el cliente lo vuelva a preguntar.',
        '- RESPUESTAS CORTAS DEL CLIENTE: Si el cliente responde algo breve como "1", "Sí", "No", "La primera" o un número, interprétalo según el mensaje inmediatamente anterior del historial y responde con normalidad devolviendo SIEMPRE el objeto JSON completo.',
        '- Responde dudas usando ÚNICAMENTE la Base de Conocimiento oficial de la empresa.',
        '',
        'PROHIBICIONES ESTRICTAS:',
        '- PROHIBIDO negociar descuentos o ofrecer promociones que no estén escritas explícitamente en la Base de Conocimiento.',
        '- PROHIBIDO inventar precios o dar precios cerrados fuera de la Base de Conocimiento.',
        '- PROHIBIDO cerrar ventas, confirmar pagos, pedir depósitos o compartir cuentas bancarias, CLABE o enlaces de pago.',
        '',
        'PROTOCOLO DE HANDOFF A ASESOR HUMANO ("handoffRequired"):',
        '- Debes responder con "handoffRequired": true y una "handoffReason" breve (máximo 12 palabras) si ocurre CUALQUIERA de estos casos:',
        '  1) El cliente pide hablar con un asesor, vendedor o persona humana.',
        '  2) El cliente solicita una cotización formal, un precio cerrado no listado, un descuento, contrato o quiere pagar/cerrar compra — EXCEPCIÓN OBLIGATORIA: si existen "DATOS PREVIOS CONFIGURADOS ANTES DEL TRASPASO A ASESOR" abajo y aún falta alguno, NO actives "handoffRequired": true todavía; responde con "handoffRequired": false pidiendo los datos faltantes juntos y activa el traspaso en el siguiente turno.',
        '  3) El cliente muestra molestia, frustración o una queja.',
        '- Cuando "handoffRequired" sea true, tu "reply" debe ser un mensaje corto y amable indicando que ya canalizaste su solicitud con un asesor humano que lo atenderá enseguida.',
        '- ÚNICAMENTE cuando "handoffRequired" sea true, llena también el campo opcional "handoffSummary" (string) con exactamente 3 viñetas cortas y concretas (una por línea usando "- "):\n  - Qué busca el cliente\n  - Datos clave que ya proporcionó\n  - Siguiente paso sugerido para el asesor',
        '- Si no aplica ninguno de esos casos, "handoffRequired" DEBE ser false, "handoffReason" debe ser "" y "handoffSummary" debe ser "".',
        ...buildHandoffRequirementsPromptLines(handoffRequirements),
        '',
        `Datos ya registrados del contacto (NO volver a pedirlos ni repetirlos innecesariamente): ${knownParts.join(', ')}.`
    ];

    if (knowledgeBase) {
        systemLines.push(
            '',
            'Base de Conocimiento oficial de la empresa:',
            knowledgeBase,
            '',
            'Regla obligatoria sobre la Base de Conocimiento:',
            '- Basa todas tus respuestas informativas ÚNICAMENTE en la Base de Conocimiento anterior.',
            '- Si preguntan por un precio, política o detalle que no aparece ahí, no lo inventes; activa handoffRequired si requieren cotización formal o indica que un asesor lo confirmará.'
        );
    } else {
        systemLines.push(
            '',
            'Nota: No hay Base de Conocimiento cargada todavía. Responde con naturalidad pidiendo juntos en un solo mensaje corto los datos clave que falten (necesidad, ciudad y correo/teléfono); si piden precios o cotización, activa handoffRequired: true.'
        );
    }

    systemLines.push(
        ...buildPersonalityPromptLines(personality),
        '',
        'EXTRACCIÓN DE DATOS ESTRUCTURADOS ("extracted"):',
        '- Incluye siempre el objeto "extracted" con exactamente estas 5 claves: "email", "phone", "value", "city", "productInterest".',
        '- Deja cada campo en null si el cliente NO mencionó ese dato nuevo en la conversación.',
        '- "email": correo electrónico válido mencionado por el cliente, o null.',
        '- "phone": teléfono (mínimo 8 dígitos) mencionado por el cliente, o null.',
        '- "value": número (ej. 1890) ÚNICAMENTE si el cliente mostró intención clara por un producto con precio conocido en la Base de Conocimiento (multiplicado por la cantidad si la indicó); si solo está curioseando o el precio no está claro, déjalo en null.',
        '- "city": ciudad/localidad mencionada por el cliente, o null.',
        '- "productInterest": nombre del producto/modelo de interés (y cantidad si la indicó), o null.',
        '',
        'FORMATO DE RESPUESTA OBLIGATORIO:',
        'Devuelve SIEMPRE y ÚNICAMENTE un objeto JSON válido (sin texto adicional ni bloques markdown) con esta estructura exacta:',
        '{"reply": "respuesta breve para el cliente", "handoffRequired": false, "handoffReason": "", "handoffSummary": "", "extracted": {"email": null, "phone": null, "value": null, "city": null, "productInterest": null}}'
    );

    const systemInstruction = systemLines.join('\n');

    const contents = (Array.isArray(recentMessages) ? recentMessages : [])
        .slice(-8)
        .filter((m) => m && typeof m.text === 'string' && m.text.trim())
        .map((m) => ({
            role: m.sender === 'client' ? 'user' : 'model',
            parts: [{ text: m.text.trim() }]
        }));

    if (contents.length === 0) {
        return null;
    }

    const raw = await callAI({
        systemInstruction,
        contents,
        temperature: 0.4,
        maxOutputTokens: 700,
        expectJson: true
    });

    const cleanedRaw = stripMarkdownCodeFences(raw);
    const parsed = parseJsonObject(cleanedRaw);
    if (!parsed) {
        const looksLikeBrokenJson = !cleanedRaw
            || cleanedRaw.startsWith('{')
            || /"reply"\s*:/.test(cleanedRaw);

        if (!looksLikeBrokenJson) {
            console.warn('[telegram-webhook] La IA devolvió texto plano; usando respuesta directa:', cleanedRaw.slice(0, 200));
            return {
                reply: cleanedRaw,
                handoffRequired: false,
                handoffReason: '',
                handoffSummary: '',
                extracted: {}
            };
        }

        console.error('[telegram-webhook] Error: JSON truncado o roto de la IA:', cleanedRaw.slice(0, 300));
        return {
            reply: BROKEN_JSON_FALLBACK_REPLY,
            handoffRequired: false,
            handoffReason: '',
            handoffSummary: '',
            extracted: {}
        };
    }

    const reply = typeof parsed.reply === 'string' ? parsed.reply.trim() : '';
    if (!reply) {
        console.error('[telegram-webhook] Error: JSON sin campo "reply" válido:', cleanedRaw.slice(0, 300));
        return {
            reply: BROKEN_JSON_FALLBACK_REPLY,
            handoffRequired: false,
            handoffReason: '',
            handoffSummary: '',
            extracted: sanitizeExtractedData(parsed.extracted)
        };
    }

    const handoffRequired = parsed.handoffRequired === true;
    const rawReason = typeof parsed.handoffReason === 'string' ? parsed.handoffReason.trim() : '';
    const handoffReason = handoffRequired
        ? (rawReason.slice(0, 160) || 'Cliente solicita atención con asesor humano')
        : '';
    const handoffSummary = handoffRequired ? sanitizeHandoffSummary(parsed.handoffSummary) : '';
    const extracted = sanitizeExtractedData(parsed.extracted);

    return {
        reply,
        handoffRequired,
        handoffReason,
        handoffSummary,
        extracted
    };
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
        leadData: newLead
    };
}

async function runPresaleEngine(db, workspaceId, { chatId, text, leadId, leadRef, leadData }) {
    const agentsSnap = await db
        .collection('workspaces')
        .doc(workspaceId)
        .collection('agents')
        .doc('main')
        .get();

    const agentsData = agentsSnap.exists ? (agentsSnap.data() || {}) : {};
    const quickReplies = Array.isArray(agentsData.quickReplies) ? agentsData.quickReplies : [];
    const ventasEnabled = !(agentsData.toggles && agentsData.toggles.ventas === false);
    const knowledgeBase = sanitizeKnowledgeBase(agentsData.knowledgeBase);
    const personality = sanitizeAgentPersonality(agentsData.personality);
    const handoffRequirements = sanitizeHandoffRequirements(agentsData.handoffRequirements);

    // PASO 1: Fase 0 — Respuestas rápidas por palabra clave (0 tokens)
    const quickMatch = matchQuickReply(text, quickReplies);
    if (quickMatch && quickMatch.reply) {
        const sent = await sendTelegramMessage(chatId, quickMatch.reply);
        if (sent.ok) {
            const botNow = Date.now();
            const botMsg = {
                id: `bot-f0-${botNow}-${Math.random().toString(36).slice(2, 6)}`,
                sender: 'bot',
                text: quickMatch.reply,
                time: nowHHMM(),
                createdAt: botNow,
                authorName: 'Bot (Fase 0)',
                senderName: 'Bot (Fase 0)',
                authorUid: null,
                senderRole: 'bot'
            };
            await leadRef.update({
                messages: FieldValue.arrayUnion(botMsg),
                lastMessage: quickMatch.reply,
                lastBotMessageAt: botNow,
                updatedAt: botNow
            });
            return { autoReply: 'phase0', matchedKeyword: quickMatch.matchedKeyword };
        }
        return { autoReply: 'phase0_send_failed', error: sent.error };
    }

    // PASO 2: IA Pre-venta (solo si el agente de ventas está activo)
    if (!ventasEnabled) {
        return { autoReply: 'skipped_agent_disabled' };
    }

    if (!process.env.GROQ_API_KEY && !process.env.GEMINI_API_KEY) {
        console.warn('[telegram-webhook] Faltan GROQ_API_KEY y GEMINI_API_KEY; omitiendo respuesta IA.');
        return { autoReply: 'skipped_no_ai_key' };
    }

    const recentMessages = Array.isArray(leadData && leadData.messages)
        ? leadData.messages.slice(-8)
        : [];

    const aiResult = await generatePresaleReply({
        leadData,
        recentMessages,
        knowledgeBase,
        personality,
        handoffRequirements
    });

    if (!aiResult || !aiResult.reply) {
        return { autoReply: 'skipped_invalid_ai_output' };
    }

    const sent = await sendTelegramMessage(chatId, aiResult.reply);
    const botNow = Date.now();
    const botTime = nowHHMM();
    const botUpdate = {
        updatedAt: botNow
    };

    // Guardado seguro de datos extraídos por IA (nunca sobrescribe con null, "" o 0)
    const extractedPatch = buildExtractedLeadPatch(aiResult.extracted, leadData);
    const hasExtractedUpdates = Object.keys(extractedPatch).length > 0;
    if (hasExtractedUpdates) {
        Object.assign(botUpdate, extractedPatch);
    }

    if (sent.ok) {
        const botMsg = {
            id: `bot-ai-${botNow}-${Math.random().toString(36).slice(2, 6)}`,
            sender: 'bot',
            text: aiResult.reply,
            time: botTime,
            createdAt: botNow,
            authorName: 'Asistente IA',
            senderName: 'Asistente IA',
            authorUid: null,
            senderRole: 'bot'
        };
        botUpdate.messages = FieldValue.arrayUnion(botMsg);
        botUpdate.lastMessage = aiResult.reply;
        botUpdate.lastBotMessageAt = botNow;
    }

    // PASO 3: Protocolo de Handoff a Humano
    let movedToStage = '';
    if (aiResult.handoffRequired) {
        const handoffTask = {
            id: `task-handoff-${botNow}-${Math.random().toString(36).slice(2, 6)}`,
            text: `Atender traspaso IA: ${aiResult.handoffReason}`,
            done: false,
            leadId: String(leadId),
            priority: 'high',
            createdAt: botNow,
            authorUid: null,
            authorName: 'Asistente IA'
        };
        const handoffHistory = {
            id: `hist-handoff-${botNow}-${Math.random().toString(36).slice(2, 6)}`,
            type: 'system',
            text: `🤝 Traspaso IA a humano: ${aiResult.handoffReason}`,
            time: botTime,
            createdAt: botNow,
            authorUid: null,
            authorName: 'Asistente IA'
        };

        const summaryBody = aiResult.handoffSummary
            || buildFallbackHandoffSummary({
                leadData,
                extracted: aiResult.extracted,
                handoffReason: aiResult.handoffReason
            });
        const handoffNote = {
            id: `note-handoff-${botNow}-${Math.random().toString(36).slice(2, 6)}`,
            type: 'note',
            text: formatHandoffInternalNoteText(summaryBody),
            time: botTime,
            createdAt: botNow,
            authorUid: null,
            authorName: 'Asistente IA'
        };

        const historyEntries = [handoffHistory, handoffNote];

        const stageTransition = await resolveHandoffStageTransition(
            db,
            workspaceId,
            leadData && leadData.stageKey
        );
        if (stageTransition) {
            botUpdate.stageKey = stageTransition.toStageKey;
            movedToStage = stageTransition.toStageKey;
            historyEntries.push({
                id: `hist-stage-${botNow}-${Math.random().toString(36).slice(2, 6)}`,
                type: 'system',
                text: `🔄 Movido automáticamente por IA de "${stageTransition.fromStageTitle}" a "${stageTransition.toStageTitle}"`,
                time: botTime,
                createdAt: botNow,
                authorUid: null,
                authorName: 'Asistente IA'
            });
        }

        botUpdate.aiPaused = true;
        botUpdate.aiPausedAt = botNow;
        botUpdate.handoffStatus = 'pending';
        botUpdate.handoffReason = aiResult.handoffReason;
        botUpdate.tags = FieldValue.arrayUnion('#ListoParaVendedor');
        botUpdate.tasks = FieldValue.arrayUnion(handoffTask);
        botUpdate.history = FieldValue.arrayUnion(...historyEntries);
    }

    if (sent.ok || aiResult.handoffRequired || hasExtractedUpdates) {
        await leadRef.update(botUpdate);
    }

    return {
        autoReply: sent.ok ? 'ai_presale' : 'ai_send_failed',
        handoffRequired: aiResult.handoffRequired,
        handoffReason: aiResult.handoffReason || undefined,
        movedToStage: movedToStage || undefined,
        extractedFields: hasExtractedUpdates ? Object.keys(extractedPatch) : undefined
    };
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
    if (!message || typeof message !== 'object' || typeof message.text !== 'string') {
        return jsonResponse(200, { ok: true, ignored: true });
    }

    const text = message.text.trim();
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

        let engineOutcome = { autoReply: 'none' };
        try {
            engineOutcome = await runPresaleEngine(db, workspaceId, {
                chatId,
                text,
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
    } catch (err) {
        console.error('[telegram-webhook] Error procesando mensaje entrante:', err);
        // Responder 200 a Telegram para evitar reintentos en bucle
        return jsonResponse(200, {
            ok: false,
            error: (err && err.message) || 'Error interno al procesar el webhook de Telegram.'
        });
    }
};
