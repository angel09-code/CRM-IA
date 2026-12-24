/* =====================================================================
   NETLIFY FUNCTION: CEREBRO IA DUAL (GROQ 20B/120B + RESPALDO GEMINI)
   ===================================================================== */

'use strict';

const aiClient = require('./_ai-client');

const GROQ_MODEL_FAST = 'openai/gpt-oss-20b';
const GROQ_MODEL_SMART = 'openai/gpt-oss-120b';

const FIREBASE_LOOKUP_BASE =
    'https://identitytoolkit.googleapis.com/v1/accounts:lookup';
const DEFAULT_FIREBASE_WEB_API_KEY =
    'AIzaSyC3O9wvaoWEHBuBga0KIb6oDJERTcJT3VA';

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

const FIREBASE_AUTH_TIMEOUT_MS = 2000;
const GROQ_TIMEOUT_MS = 4000;
const GEMINI_FALLBACK_TIMEOUT_MS = 3500;

async function verifyFirebaseToken(idToken) {
    const apiKey = process.env.FIREBASE_WEB_API_KEY || DEFAULT_FIREBASE_WEB_API_KEY;
    const url = `${FIREBASE_LOOKUP_BASE}?key=${encodeURIComponent(apiKey)}`;

    let res;
    try {
        res = await fetchWithTimeout(
            url,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ idToken })
            },
            FIREBASE_AUTH_TIMEOUT_MS
        );
    } catch (err) {
        const error = new Error('No se pudo validar tu sesión con Firebase Auth.');
        error.statusCode = 401;
        throw error;
    }

    let data = null;
    try {
        data = await res.json();
    } catch (e) {
        data = null;
    }

    const user = data && Array.isArray(data.users) ? data.users[0] : null;
    if (!res.ok || !user || !user.localId || user.disabled) {
        const error = new Error('Sesión inválida o expirada. Vuelve a iniciar sesión.');
        error.statusCode = 401;
        throw error;
    }
    return user;
}

function safeParseJson(text) {
    if (!text) return null;
    const cleaned = String(text)
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
    try {
        return JSON.parse(cleaned);
    } catch (e) {
        return null;
    }
}

async function callAI({
    primaryProvider = 'groq',
    tier = 'fast',
    systemInstruction,
    contents,
    temperature = 0.6,
    maxOutputTokens = 300,
    expectJson = false,
    groqTimeoutMs = GROQ_TIMEOUT_MS,
    geminiTimeoutMs = GEMINI_FALLBACK_TIMEOUT_MS
}) {
    const groqModel = tier === 'smart' ? GROQ_MODEL_SMART : GROQ_MODEL_FAST;
    const result = await aiClient.generate({
        primaryProvider,
        groqModel,
        systemInstruction,
        contents,
        temperature,
        maxOutputTokens,
        expectJson,
        groqTimeoutMs,
        geminiTimeoutMs
    });

    if (!result.ok || !result.text) {
        const error = new Error(result.error || 'Error interno procesando la IA.');
        error.statusCode = result.statusCode || 502;
        error.provider = result.provider;
        throw error;
    }

    return result.text;
}

function formatLeadSummaryContext(lead) {
    const l = lead && typeof lead === 'object' ? lead : {};
    const tags = Array.isArray(l.tags) && l.tags.length ? l.tags.join(', ') : 'Sin etiquetas';
    return [
        `Nombre: ${l.contact || 'Sin nombre'}`,
        `Empresa: ${l.company || 'Sin empresa'}`,
        `Canal: ${l.channel || 'WhatsApp'}`,
        `Etapa actual: ${l.stage || l.stageKey || 'Sin etapa'}`,
        `Valor estimado: $${Number(l.value) || 0} MXN`,
        `Etiquetas: ${tags}`,
        `Notas: ${l.notes || 'Sin notas'}`
    ].join('\n');
}

function formatTranscript(messages, limit) {
    const list = Array.isArray(messages) ? messages.slice(-limit) : [];
    if (list.length === 0) return 'Sin mensajes previos.';
    return list
        .map((m) => {
            const role = m.sender === 'client' ? 'Cliente' : m.sender === 'bot' ? 'Bot IA' : 'Asesor';
            return `[${m.time || '--:--'}] ${role}: ${m.text || ''}`;
        })
        .join('\n');
}

const MAX_KNOWLEDGE_BASE_CHARS = 3000;
const MAX_COPILOT_KB_CHARS = 3000;
const MAX_COMPRESS_INPUT_CHARS = 15000;
const MAX_COMPRESS_OUTPUT_CHARS = 2800;

function sanitizeKnowledgeBase(value, maxChars = MAX_KNOWLEDGE_BASE_CHARS) {
    if (typeof value !== 'string') return '';
    return value.trim().slice(0, maxChars);
}

async function handleSuggestReply(payload) {
    const lead = payload.lead || {};
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const knowledgeBase = sanitizeKnowledgeBase(payload.knowledgeBase);

    const systemLines = [
        'Eres el asistente de atención inicial de "CRM Inteligente".',
        'Redacta UNA respuesta cercana, natural y profesional en español para el cliente.',
        'Reglas estrictas:',
        '- Solo entrega información básica y resuelve dudas generales.',
        '- NUNCA inventes precios, tarifas ni cuentas bancarias/CLABE si no aparecen explícitamente en la información oficial de la empresa; si el cliente pide cotización cerrada o compra sin datos oficiales, indícale amablemente que un asesor humano lo atenderá enseguida.',
        '- Máximo 2 o 3 frases claras.',
        '- Devuelve ÚNICAMENTE el texto del mensaje final (sin comillas ni explicaciones).'
    ];

    if (knowledgeBase) {
        systemLines.push(
            '',
            'Información oficial de la empresa:',
            knowledgeBase,
            '',
            'Regla obligatoria sobre la base de conocimiento:',
            '- Basa tus respuestas ÚNICAMENTE en la "Información oficial de la empresa" proporcionada arriba.',
            '- Si el cliente pregunta por precios, cuentas bancarias, políticas o detalles que NO aparecen ahí, no los inventes; indícale amablemente que un asesor humano le confirmará ese dato.'
        );
    }

    const systemInstruction = systemLines.join('\n');

    const prompt = [
        'Datos del lead:',
        formatLeadSummaryContext(lead),
        '',
        'Últimos mensajes de la conversación:',
        formatTranscript(messages, 15)
    ].join('\n');

    const reply = await callAI({
        tier: 'fast',
        systemInstruction,
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        temperature: 0.6,
        maxOutputTokens: 600,
        expectJson: false
    });

    return { ok: true, action: 'suggest_reply', reply };
}

function clampScore(value, fallback) {
    let n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    // Respaldo defensivo: si el modelo devuelve una fracción (0.85), convertir a escala 0-100
    if (n > 0 && n < 1) n = n * 100;
    return Math.max(0, Math.min(100, Math.round(n)));
}

function normalizeTemperature(value) {
    const v = String(value || '').trim().toLowerCase();
    if (v === 'caliente' || v === 'hot') return 'caliente';
    if (v === 'frio' || v === 'frío' || v === 'cold') return 'frio';
    return 'tibio';
}

function extractCleanSummaryFallback(raw) {
    const cleaned = String(raw || '')
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

    if (!cleaned) return '';

    // Si parece JSON truncado o malformado, intentar recuperar únicamente el valor de "summary"
    if (cleaned.startsWith('{') || /"summary"\s*:/.test(cleaned)) {
        const match = cleaned.match(/"summary"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/s);
        if (match && match[1]) {
            const recovered = match[1]
                .replace(/\\n/g, '\n')
                .replace(/\\r/g, '')
                .replace(/\\t/g, ' ')
                .replace(/\\"/g, '"')
                .replace(/\\\\/g, '\\')
                .trim();
            if (recovered && !recovered.startsWith('{')) {
                return recovered.slice(0, 600);
            }
        }
        return '';
    }

    return cleaned.slice(0, 600);
}

async function handleSummarizeLead(payload) {
    const lead = payload.lead || {};
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const notes = Array.isArray(payload.notes) ? payload.notes.slice(-5) : [];

    const systemInstruction = [
        'Eres analista comercial senior en "CRM Inteligente".',
        'Resume el lead y su conversación para que un vendedor lo lea y entienda en 5 segundos.',
        'Responde ÚNICAMENTE con un objeto JSON válido con esta estructura exacta:',
        '{"summary": "• Qué busca: ...\\n• Datos clave: ...\\n• Siguiente paso: ...", "temperature": "caliente|tibio|frio", "score": 85}',
        'Reglas estrictas para "summary":',
        '- Usa exactamente 3 viñetas cortas (máximo 4 solo si existe una objeción crítica), separadas por salto de línea (\\n), empezando cada línea con "• ".',
        '- Viñeta 1: "• Qué busca: <necesidad, producto o servicio concreto en máximo 12 palabras>"',
        '- Viñeta 2: "• Datos clave: <presupuesto, volumen, plazo o urgencia mencionados; si faltan, escribe \'Sin presupuesto/urgencia definidos\'>"',
        '- Viñeta 3: "• Siguiente paso: <acción comercial concreta recomendada para el vendedor>"',
        '- Prohibido escribir introducciones, saludos, relleno o párrafos largos.',
        'Reglas del campo "score": debe ser un número ENTERO del 0 al 100 (por ejemplo 85 para caliente, 55 para tibio, 20 para frío). NUNCA uses una escala de 0 a 1 ni decimales.'
    ].join('\n');

    const notesBlock = notes.length ? `\nNotas internas:\n- ${notes.join('\n- ')}` : '';
    const prompt = [
        'Datos del lead:',
        formatLeadSummaryContext(lead),
        notesBlock,
        '',
        'Historial de conversación:',
        formatTranscript(messages, 20)
    ].join('\n');

    const raw = await callAI({
        tier: 'smart',
        systemInstruction,
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        temperature: 0.3,
        maxOutputTokens: 1000,
        expectJson: true
    });

    const parsed = safeParseJson(raw);
    let summary = '';
    if (parsed && typeof parsed.summary === 'string' && parsed.summary.trim()) {
        summary = parsed.summary.replace(/\\n/g, '\n').trim();
    } else {
        summary = extractCleanSummaryFallback(raw);
    }

    if (!summary || summary.startsWith('{') || /"summary"\s*:/.test(summary)) {
        const error = new Error('No se pudo generar el resumen en este momento. Intenta pulsar "✦ Analizar" nuevamente.');
        error.statusCode = 502;
        throw error;
    }

    const temperature = normalizeTemperature(parsed && parsed.temperature);
    const fallbackScore = temperature === 'caliente' ? 88 : temperature === 'frio' ? 35 : 62;
    const score = clampScore(parsed && parsed.score, fallbackScore);

    return {
        ok: true,
        action: 'summarize_lead',
        summary,
        temperature,
        score,
        hot: temperature === 'caliente' || score >= 80
    };
}

async function handleTestBot(payload) {
    const message = String(payload.message || '').trim();
    if (!message) {
        const error = new Error('Escribe un mensaje de prueba para el bot.');
        error.statusCode = 400;
        throw error;
    }

    const agent = payload.agent && typeof payload.agent === 'object' ? payload.agent : {};
    const steps = Array.isArray(agent.steps) ? agent.steps : [];
    const rules = Array.isArray(agent.rules) ? agent.rules : [];
    const history = Array.isArray(payload.history) ? payload.history.slice(-12) : [];
    const knowledgeBase = sanitizeKnowledgeBase(payload.knowledgeBase);

    const stepsText = steps.length
        ? steps.map((s, i) => `${i + 1}. ${s.heading || ''}${s.prompt ? ` | Prompt: ${s.prompt}` : ''}${s.description ? ` (${s.description})` : ''}`).join('\n')
        : 'Sin pasos definidos.';

    const rulesText = rules.length
        ? rules.map((r) => `- Si menciona ${r.keywords || ''} (canal ${r.channel || 'Todos'}): ${r.action || ''} [etiqueta ${r.tag || ''}]`).join('\n')
        : 'Sin reglas adicionales.';

    const systemLines = [
        `Actúas como el agente IA "${agent.title || 'Agente Comercial CRM'}" en una prueba en vivo (sandbox).`,
        'Sigue estrictamente los pasos configurados del flujo y aplica las reglas por palabra clave cuando apliquen.',
        'Responde en español profesional, natural y conciso (máximo 3 frases).',
        '',
        'Reglas estrictas de veracidad y cobros:',
        '- NUNCA inventes precios, planes, tarifas, enlaces de pago, correos de PayPal ni cuentas bancarias/CLABE si no están escritos explícitamente en la información oficial de la empresa, los pasos o las reglas del agente.',
        '- Tu función es únicamente dar información básica y calificar al prospecto. Si el cliente pide cotización exacta, precios cerrados o datos para depositar/pagar que no aparezcan explícitamente en esa información, indícale amablemente que un asesor humano le enviará la cotización formal enseguida.',
        '',
        'Pasos del flujo configurado:',
        stepsText,
        '',
        'Reglas activas por palabra clave:',
        rulesText
    ];

    if (knowledgeBase) {
        systemLines.push(
            '',
            'Información oficial de la empresa:',
            knowledgeBase,
            '',
            'Regla obligatoria sobre la base de conocimiento:',
            '- Basa tus respuestas ÚNICAMENTE en la "Información oficial de la empresa" proporcionada arriba (además de los pasos del flujo y reglas activas).',
            '- No inventes precios, promociones, políticas ni cuentas bancarias/CLABE si no aparecen explícitamente en esa información.'
        );
    }

    systemLines.push(
        '',
        'Devuelve ÚNICAMENTE un JSON válido con esta forma:',
        '{"reply": "respuesta al cliente", "intent": "intención detectada en máximo 4 palabras", "score": 85, "temperature": "caliente|tibio|frio"}',
        'Reglas estrictas de calificación ("score" y "temperature"):',
        '- "score" debe ser un número ENTERO del 0 al 100 (NUNCA uses una escala de 0 a 1 ni decimales).',
        '- Frío ("frio"): 10 a 40 (saludo simple, curiosidad general o sin intención de compra).',
        '- Tibio ("tibio"): 45 a 79 (pide información, precios o cotización pero todavía NO entrega datos reales de contacto ni de envío).',
        '- Caliente ("caliente"): 85 a 95 (si el cliente pide cotización o quiere avanzar Y ADEMÁS entrega datos reales de contacto o envío como correo electrónico, teléfono o dirección —en este mensaje o en el historial—, su "score" DEBE subir obligatoriamente al rango Caliente de 85 a 95 con "temperature": "caliente", y NUNCA quedarse en Tibio/70).'
    );

    const systemInstruction = systemLines.join('\n');

    const contents = history
        .filter((turn) => turn && typeof turn.text === 'string' && turn.text.trim())
        .map((turn) => ({
            role: turn.role === 'model' ? 'model' : 'user',
            parts: [{ text: turn.text.trim() }]
        }));

    contents.push({
        role: 'user',
        parts: [{ text: message }]
    });

    const raw = await callAI({
        tier: 'smart',
        systemInstruction,
        contents,
        temperature: 0.5,
        maxOutputTokens: 700,
        expectJson: true
    });

    const parsed = safeParseJson(raw);
    const reply = parsed && typeof parsed.reply === 'string' && parsed.reply.trim()
        ? parsed.reply.trim()
        : raw;
    const intent = parsed && typeof parsed.intent === 'string' && parsed.intent.trim()
        ? parsed.intent.trim()
        : 'Consulta comercial';
    const temperature = normalizeTemperature(parsed && parsed.temperature);
    const score = clampScore(parsed && parsed.score, 75);

    return {
        ok: true,
        action: 'test_bot',
        reply,
        intent,
        score,
        temperature
    };
}

function sanitizeCompactLeads(leadsCompact) {
    if (!Array.isArray(leadsCompact)) return [];
    return leadsCompact.slice(0, 80).map((l) => {
        const item = l && typeof l === 'object' ? l : {};
        const rawValue = Number(item.value);
        const value = Number.isFinite(rawValue) && rawValue >= 0 ? Math.round(rawValue * 100) / 100 : 0;
        const rawTasks = item.pendingTasks != null ? item.pendingTasks : item.pendingTasksCount;
        const pendingTasks = Math.max(0, Math.round(Number(rawTasks) || 0));
        return {
            id: String(item.id || '').trim(),
            name: String(item.name || item.contact || 'Sin nombre').trim().slice(0, 80),
            company: String(item.company || '').trim().slice(0, 80),
            stageKey: String(item.stageKey || item.stage || '').trim().slice(0, 40),
            value,
            handoffStatus: String(item.handoffStatus || '').trim().slice(0, 30),
            ownerName: String(item.ownerName || 'Sin asignar').trim().slice(0, 80),
            pendingTasks
        };
    }).filter((l) => l.id);
}

function sanitizeProposedAction(rawAction) {
    if (!rawAction || typeof rawAction !== 'object') return null;
    if (rawAction.type !== 'update_lead') return null;

    const leadId = String(rawAction.leadId || '').trim();
    if (!leadId) return null;

    const rawChanges = rawAction.changes && typeof rawAction.changes === 'object' ? rawAction.changes : {};
    const changes = {};

    if (typeof rawChanges.stage === 'string' && rawChanges.stage.trim()) {
        changes.stage = rawChanges.stage.trim().slice(0, 60);
    }
    if (Array.isArray(rawChanges.addTags)) {
        const addTags = rawChanges.addTags
            .map((t) => String(t || '').trim())
            .filter(Boolean)
            .slice(0, 10);
        if (addTags.length) changes.addTags = addTags;
    }
    if (Array.isArray(rawChanges.removeTags)) {
        const removeTags = rawChanges.removeTags
            .map((t) => String(t || '').trim())
            .filter(Boolean)
            .slice(0, 10);
        if (removeTags.length) changes.removeTags = removeTags;
    }
    if (typeof rawChanges.aiPaused === 'boolean') {
        changes.aiPaused = rawChanges.aiPaused;
    }
    if (rawChanges.value !== undefined && rawChanges.value !== null && rawChanges.value !== '') {
        const numVal = Number(rawChanges.value);
        if (Number.isFinite(numVal) && numVal >= 0) {
            changes.value = Math.round(numVal * 100) / 100;
        }
    }
    if (rawChanges.addTask) {
        if (typeof rawChanges.addTask === 'string' && rawChanges.addTask.trim()) {
            changes.addTask = {
                text: rawChanges.addTask.trim().slice(0, 200),
                priority: 'normal'
            };
        } else if (typeof rawChanges.addTask === 'object') {
            const taskText = String(rawChanges.addTask.text || rawChanges.addTask.title || '').trim().slice(0, 200);
            if (taskText) {
                const rawPriority = String(rawChanges.addTask.priority || '').trim().toLowerCase();
                changes.addTask = {
                    text: taskText,
                    priority: rawPriority === 'high' ? 'high' : 'normal'
                };
            }
        }
    }
    if (rawChanges.resolveHandoff === true) {
        changes.resolveHandoff = true;
    }
    if (typeof rawChanges.ownerName === 'string' && rawChanges.ownerName.trim()) {
        changes.ownerName = rawChanges.ownerName.trim().slice(0, 80);
    }

    if (Object.keys(changes).length === 0) return null;

    const leadName = String(rawAction.leadName || 'Prospecto').trim().slice(0, 80);
    const summary = String(rawAction.summary || `Actualizar datos de ${leadName}`).trim().slice(0, 220);

    return {
        type: 'update_lead',
        leadId,
        leadName,
        changes,
        summary
    };
}

function parseCopilotJson(raw) {
    const direct = safeParseJson(raw);
    if (direct && typeof direct === 'object') return direct;
    const text = String(raw || '');
    const first = text.indexOf('{');
    const last = text.lastIndexOf('}');
    if (first !== -1 && last > first) {
        return safeParseJson(text.slice(first, last + 1));
    }
    return null;
}

async function handleCopilotCommand(payload) {
    const message = String(payload.message || '').trim();
    if (!message) {
        const error = new Error('Escribe una pregunta o instrucción para el asistente.');
        error.statusCode = 400;
        throw error;
    }

    const history = Array.isArray(payload.history) ? payload.history.slice(-6) : [];
    const knowledgeBase = sanitizeKnowledgeBase(payload.knowledgeBase, 1500);
    const leadsCompact = sanitizeCompactLeads(payload.leadsCompact);
    const rawUser = payload.currentUser && typeof payload.currentUser === 'object' ? payload.currentUser : null;
    const currentUser = rawUser
        ? {
            name: String(rawUser.name || '').trim().slice(0, 120),
            email: String(rawUser.email || '').trim().slice(0, 160),
            role: String(rawUser.role || '').trim().slice(0, 80),
            isOwner: Boolean(rawUser.isOwner)
        }
        : null;
    const stagesList = Array.isArray(payload.stages)
        ? payload.stages
            .slice(0, 20)
            .map((s) => `${s.key || ''}: ${s.title || ''}`.trim())
            .filter(Boolean)
        : [];

    const leadsBlock = leadsCompact.length
        ? JSON.stringify(leadsCompact)
        : '[] (No hay prospectos registrados actualmente en el espacio de trabajo.)';

    const stagesBlock = stagesList.length
        ? `\nEtapas disponibles del embudo (key: título):\n- ${stagesList.join('\n- ')}`
        : '\nEtapas estándar del embudo: entrantes (Prospectos entrantes), contacto (CONTACTO INICIAL (IA)), propuesta (PROPUESTA ENVIADA), ganado (CIERRE GANADO).';

    const systemLines = [
        'Eres el Asistente IA interno (Copiloto) de "CRM Inteligente".',
        'Ayudas al equipo humano a consultar el estado del CRM y a preparar cambios sobre prospectos con confirmación humana.',
        'En tus respuestas al usuario usa siempre español natural: di "prospecto/prospectos" (no "lead/leads") y "Interés IA" (no "score").',
        '',
        'Capacidades principales:',
        '1. Consultas y análisis: Responde preguntas claras y ofrece resúmenes exactos sobre prospectos, ventas en proceso (excluyendo ganado/perdido), monto estimado ("value" en MXN), traspasos pendientes ("handoffStatus": "pending"), responsables ("ownerName") y tareas pendientes ("pendingTasks"). Usa EXCLUSIVAMENTE los datos de "Prospectos actuales del CRM". No inventes cifras.',
        '2. Propuesta de acciones con confirmación humana: Si el usuario pide ejecutar una acción sobre un prospecto específico (cambiar etapa, agregar/quitar etiquetas, pausar/reactivar IA, actualizar valor estimado, crear tarea de seguimiento, marcar traspaso como atendido o asignar responsable), devuelve un objeto "proposedAction" con los cambios exactos.',
        '   - NUNCA digas que el cambio ya se realizó o se aplicó. Indica claramente en "reply" que preparaste la propuesta y pídele al usuario que haga clic en "Confirmar cambio".',
        '   - Usa exactamente el "id" del prospecto tal como aparece en la lista.',
        '   - Si hay ambigüedad (más de un prospecto coincide o no existe en la lista), NO inventes un leadId: devuelve "proposedAction": null y pide aclaración.',
        '   - "stage": clave o título exacto de la etapa disponible.',
        '   - "addTags" / "removeTags": etiquetas con prefijo # (ej. "#VIP").',
        '   - "aiPaused": true (pausar) o false (reactivar).',
        '   - "value": número >= 0 para actualizar el valor estimado en MXN.',
        '   - "addTask": {"text": "Descripción de la tarea", "priority": "normal" | "high"}.',
        '   - "resolveHandoff": true para marcar un traspaso pendiente como atendido.',
        '   - "ownerName": nombre exacto del miembro del equipo a asignar.',
        '',
        'Prospectos actuales del CRM (JSON compacto):',
        leadsBlock,
        stagesBlock
    ];

    if (currentUser && (currentUser.name || currentUser.email || currentUser.role)) {
        const ownerTag = currentUser.isOwner ? ' (Propietario del espacio de trabajo)' : '';
        systemLines.push(
            '',
            'Usuario actual conectado (quien te hace esta consulta):',
            `- Nombre: ${currentUser.name || 'No especificado'}`,
            `- Correo: ${currentUser.email || 'No especificado'}`,
            `- Rol: ${currentUser.role || 'No especificado'}${ownerTag}`,
            'Si el usuario pregunta por su nombre, correo o rol, responde directamente usando estos datos reales.'
        );
    }

    if (knowledgeBase) {
        systemLines.push(
            '',
            'Base de Conocimiento oficial de la empresa (resumen):',
            knowledgeBase
        );
    }

    systemLines.push(
        '',
        'FORMATO DE RESPUESTA OBLIGATORIO:',
        'Devuelve SIEMPRE y ÚNICAMENTE un objeto JSON válido (sin texto adicional fuera del JSON ni bloques markdown) con esta estructura exacta:',
        '{"reply": "respuesta clara en español", "proposedAction": null | {"type": "update_lead", "leadId": "...", "leadName": "...", "changes": {"stage": "...", "addTags": ["..."], "removeTags": ["..."], "aiPaused": true, "value": 15000, "addTask": {"text": "...", "priority": "normal"}, "resolveHandoff": true, "ownerName": "..."}, "summary": "Descripción corta del cambio para el humano"}}',
        'Incluye dentro de "changes" únicamente los campos que el usuario pidió modificar. Si no se solicita ninguna modificación, "proposedAction" DEBE ser null.'
    );

    const systemInstruction = systemLines.join('\n');

    const contents = history
        .filter((turn) => turn && typeof turn.text === 'string' && turn.text.trim())
        .map((turn) => ({
            role: turn.role === 'model' || turn.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: turn.text.trim() }]
        }));

    contents.push({
        role: 'user',
        parts: [{ text: message }]
    });

    const raw = await callAI({
        primaryProvider: 'gemini',
        tier: 'fast',
        systemInstruction,
        contents,
        temperature: 0.3,
        maxOutputTokens: 500,
        expectJson: true,
        groqTimeoutMs: 4000,
        geminiTimeoutMs: 3500
    });

    const parsed = parseCopilotJson(raw);
    const reply = parsed && typeof parsed.reply === 'string' && parsed.reply.trim()
        ? parsed.reply.trim()
        : String(raw || 'No pude generar una respuesta clara. Intenta de nuevo.').trim();
    const proposedAction = parsed ? sanitizeProposedAction(parsed.proposedAction) : null;

    return {
        ok: true,
        action: 'copilot_command',
        reply,
        proposedAction
    };
}

const EXTRACT_PLACEHOLDER_VALUES = new Set([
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
    'sin empresa',
    'particular',
    'whatsapp',
    'telegram',
    'instagram',
    'messenger',
    'facebook',
    'tiktok',
    '-'
]);

function sanitizeExtractedCompany(raw) {
    if (typeof raw !== 'string') return '';
    const cleaned = raw.replace(/\s+/g, ' ').trim();
    if (cleaned.length < 2) return '';
    if (EXTRACT_PLACEHOLDER_VALUES.has(cleaned.toLowerCase())) return '';
    return cleaned.slice(0, 120);
}

function sanitizeExtractedEmail(raw) {
    if (typeof raw !== 'string') return '';
    const email = raw.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return '';
    return email.slice(0, 160);
}

function sanitizeExtractedPhone(raw) {
    if (typeof raw !== 'string' && typeof raw !== 'number') return '';
    const phone = String(raw).trim();
    if (!phone) return '';
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 20) return '';
    return phone.slice(0, 32);
}

function sanitizeExtractedValue(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    let num = NaN;
    if (typeof raw === 'number') {
        num = raw;
    } else if (typeof raw === 'string') {
        const cleaned = raw.replace(/[$,\s]/g, '').trim();
        if (/^\d+(?:\.\d+)?$/.test(cleaned)) {
            num = Number(cleaned);
        }
    }
    if (!Number.isFinite(num) || num <= 0) return null;
    return Math.round(num * 100) / 100;
}

async function handleExtractLeadData(payload) {
    const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
    const realMessages = rawMessages
        .filter((m) => m && !m.isInternal && m.type !== 'note' && typeof m.text === 'string' && m.text.trim())
        .slice(-20);

    if (realMessages.length === 0) {
        return {
            ok: true,
            action: 'extract_lead_data',
            data: { company: '', email: '', phone: '', value: null }
        };
    }

    const systemInstruction = [
        'Eres un extractor estricto de datos de contacto para un CRM comercial.',
        'Analiza la conversación y extrae ÚNICAMENTE datos mencionados explícitamente por el cliente.',
        'Responde SIEMPRE y ÚNICAMENTE con un objeto JSON válido con esta estructura exacta (sin texto adicional ni bloques markdown):',
        '{"company": "", "email": "", "phone": "", "value": null}',
        'Reglas estrictas:',
        '- NUNCA inventes, supongas ni completes datos que no aparezcan explícitamente en los mensajes del cliente.',
        '- "company": nombre de la empresa o negocio que el cliente mencionó (ej. "Clínica Dental Norte"). Si no mencionó empresa, devuelve "". No pongas el nombre del canal (WhatsApp, Telegram, etc.).',
        '- "email": correo electrónico válido mencionado por el cliente. Si no mencionó ninguno, devuelve "".',
        '- "phone": número telefónico mencionado por el cliente. Si no mencionó ninguno, devuelve "".',
        '- "value": número positivo (sin símbolo $ ni comas, ej. 15000) ÚNICAMENTE si el cliente indicó un presupuesto, monto de compra o cotización clara; en cualquier otro caso devuelve null.'
    ].join('\n');

    const prompt = [
        'Últimos mensajes reales de la conversación:',
        formatTranscript(realMessages, 20)
    ].join('\n');

    const raw = await callAI({
        tier: 'smart',
        systemInstruction,
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        temperature: 0.1,
        maxOutputTokens: 250,
        expectJson: true
    });

    const parsed = safeParseJson(raw) || {};
    const data = {
        company: sanitizeExtractedCompany(parsed.company),
        email: sanitizeExtractedEmail(parsed.email),
        phone: sanitizeExtractedPhone(parsed.phone),
        value: sanitizeExtractedValue(parsed.value)
    };

    return {
        ok: true,
        action: 'extract_lead_data',
        data
    };
}

async function handleCompressKnowledge(payload) {
    const rawText = String(payload.text || '').trim().slice(0, MAX_COMPRESS_INPUT_CHARS);
    if (!rawText) {
        const error = new Error('Proporciona el texto del documento para sintetizar.');
        error.statusCode = 400;
        throw error;
    }

    const systemInstruction = [
        'Eres un especialista en síntesis documental para la Base de Conocimiento oficial de un CRM comercial.',
        'Tu tarea es sintetizar fielmente el documento proporcionado en texto plano estructurado en español.',
        'Reglas estrictas:',
        `- Extensión máxima estricta: ${MAX_COMPRESS_OUTPUT_CHARS} caracteres en total (incluyendo espacios y saltos de línea).`,
        '- Devuelve ÚNICAMENTE texto plano estructurado con títulos breves y viñetas simples (sin bloques de código markdown, sin saludos ni explicaciones adicionales).',
        '- Conserva de forma fiel y concreta toda la información útil de la empresa presente en el texto: productos/servicios (y precios solo si aparecen), envíos/entregas, horarios/ubicación, políticas (pagos, devoluciones, garantías, citas), contactos oficiales y tono de voz/lineamientos de atención.',
        '- NUNCA inventes datos, precios, políticas, horarios, enlaces ni teléfonos que no aparezcan explícitamente en el documento original.',
        '- Si alguna sección no tiene información en el documento, omítela.'
    ].join('\n');

    const prompt = [
        'Sintetiza el siguiente documento de la empresa en texto plano estructurado de máximo 2,800 caracteres:',
        '',
        rawText
    ].join('\n');

    const compressed = await callAI({
        tier: 'smart',
        systemInstruction,
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        temperature: 0.2,
        maxOutputTokens: 900,
        expectJson: false
    });

    const summary = String(compressed || '')
        .trim()
        .replace(/^```(?:[a-z]+)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim()
        .slice(0, MAX_COMPRESS_OUTPUT_CHARS);

    return {
        ok: true,
        action: 'compress_knowledge',
        summary
    };
}

const VALID_AGENT_TONES = new Set(['cercano', 'profesional', 'juvenil']);
const VALID_AGENT_ADDRESSING = new Set(['tu', 'usted']);
const VALID_AGENT_EMOJIS = new Set(['ninguno', 'moderado', 'expresivo']);

function stripPlainMarkdown(text) {
    return String(text || '')
        .replace(/\r\n?/g, '\n')
        .replace(/^```(?:[a-z]+)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/^\s*\*\s+/gm, '- ')
        .replace(/\*\*([^*\n]+)\*\*/g, '$1')
        .replace(/__([^_\n]+)__/g, '$1')
        .replace(/`([^`\n]+)`/g, '$1')
        .replace(/\*\*/g, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function sanitizeGeneratedAgentConfig(parsed, fallbackTone, fallbackAddressing, businessName) {
    const src = parsed && typeof parsed === 'object' ? parsed : {};
    const rawKb = typeof src.knowledgeBase === 'string' ? stripPlainMarkdown(src.knowledgeBase) : '';
    const knowledgeBase = rawKb.slice(0, 2800);

    const rawPers = src.personality && typeof src.personality === 'object' ? src.personality : {};
    const toneCandidate = typeof rawPers.tone === 'string' ? rawPers.tone.trim().toLowerCase() : '';
    const tone = VALID_AGENT_TONES.has(toneCandidate)
        ? toneCandidate
        : (VALID_AGENT_TONES.has(fallbackTone) ? fallbackTone : 'cercano');

    const addrCandidate = typeof rawPers.addressing === 'string' ? rawPers.addressing.trim().toLowerCase() : '';
    const addressing = VALID_AGENT_ADDRESSING.has(addrCandidate)
        ? addrCandidate
        : (VALID_AGENT_ADDRESSING.has(fallbackAddressing) ? fallbackAddressing : 'tu');

    const emojiCandidate = typeof rawPers.emojis === 'string' ? rawPers.emojis.trim().toLowerCase() : '';
    const emojis = VALID_AGENT_EMOJIS.has(emojiCandidate) ? emojiCandidate : 'moderado';

    const brandRules = typeof rawPers.brandRules === 'string'
        ? rawPers.brandRules.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300)
        : '';

    const rawHandoff = src.handoffRequirements && typeof src.handoffRequirements === 'object'
        ? src.handoffRequirements
        : {};
    const handoffRequirements = {
        askProduct: rawHandoff.askProduct !== undefined ? Boolean(rawHandoff.askProduct) : true,
        askDetails: rawHandoff.askDetails !== undefined ? Boolean(rawHandoff.askDetails) : true,
        askContact: rawHandoff.askContact !== undefined ? Boolean(rawHandoff.askContact) : false,
        customNote: typeof rawHandoff.customNote === 'string'
            ? rawHandoff.customNote.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
            : ''
    };

    const now = Date.now();
    const rawQr = Array.isArray(src.quickReplies) ? src.quickReplies : [];
    let quickReplies = rawQr
        .map((item) => {
            if (!item || typeof item !== 'object') return null;
            const keywords = typeof item.keywords === 'string'
                ? item.keywords.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)
                : '';
            const reply = typeof item.reply === 'string'
                ? stripPlainMarkdown(item.reply).slice(0, 400)
                : '';
            if (!keywords || !reply) return null;
            return { keywords, reply };
        })
        .filter(Boolean)
        .slice(0, 5)
        .map((item, idx) => ({
            id: `qr-${now}-${idx}`,
            keywords: item.keywords,
            reply: item.reply,
            active: true
        }));

    if (quickReplies.length === 0) {
        const greet = addressing === 'usted'
            ? `¡Hola! Gracias por contactar a ${businessName}. ¿En qué podemos ayudarle hoy?`
            : `¡Hola! Gracias por escribir a ${businessName}. ¿En qué te podemos ayudar hoy?`;
        quickReplies = [
            {
                id: `qr-${now}-0`,
                keywords: 'hola, buenos días, buenas tardes, buenas noches',
                reply: greet,
                active: true
            }
        ];
    }

    return {
        knowledgeBase,
        personality: { tone, addressing, emojis, brandRules },
        handoffRequirements,
        quickReplies
    };
}

async function handleGenerateAgentConfig(payload) {
    const businessName = String(payload.businessName || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
    const industry = String(payload.industry || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
    const products = String(payload.products || '').trim().slice(0, 1800);
    const requestedTone = String(payload.tone || 'cercano').trim().toLowerCase();
    const tone = VALID_AGENT_TONES.has(requestedTone) ? requestedTone : 'cercano';
    const requestedAddressing = String(payload.addressing || 'tu').trim().toLowerCase();
    const addressing = VALID_AGENT_ADDRESSING.has(requestedAddressing) ? requestedAddressing : 'tu';
    const hoursAndCoverage = String(payload.hoursAndCoverage || '').trim().slice(0, 400);
    const handoffPolicy = String(payload.handoffPolicy || '').trim().slice(0, 400);

    if (!businessName || !industry || !products) {
        const error = new Error('Completa el nombre del negocio, giro/sector y productos o servicios principales.');
        error.statusCode = 400;
        throw error;
    }

    const systemInstruction = [
        'Eres un consultor experto en configuración de asistentes comerciales IA para CRM.',
        'A partir del cuestionario del negocio, genera la configuración completa en español para el documento agents/main.',
        'Devuelve SIEMPRE y ÚNICAMENTE un objeto JSON válido (sin texto adicional ni bloques markdown) con esta estructura exacta:',
        '{"knowledgeBase": "...", "personality": {"tone": "cercano|profesional|juvenil", "addressing": "tu|usted", "emojis": "ninguno|moderado|expresivo", "brandRules": "..."}, "handoffRequirements": {"askProduct": true, "askDetails": true, "askContact": false, "customNote": ""}, "quickReplies": [{"keywords": "palabra1, palabra2", "reply": "..."}]}',
        'Reglas estrictas:',
        '- "knowledgeBase": texto plano limpio (PROHIBIDO usar Markdown como **, *, #, `), máximo 2,500 caracteres, organizado con títulos cortos en mayúsculas y viñetas simples ("- "). Incluye ÚNICAMENTE datos proporcionados por el usuario; NUNCA inventes precios, teléfonos, direcciones ni políticas no mencionadas.',
        `- "personality": respeta tone="${tone}" y addressing="${addressing}"; elige emojis acorde al tono y redacta brandRules concisas (máx. 300 chars).`,
        '- "handoffRequirements": configura askProduct, askDetails, askContact (booleanos) y customNote (máx. 120 chars, sin saltos de línea) según las reglas de traspaso indicadas.',
        `- "quickReplies": genera entre 3 y 5 respuestas rápidas de Fase 0 (saludo, horarios/ubicación si aplica, catálogo/precios generales, etc.) con "keywords" separadas por coma y "reply" breve en texto plano coherente con el trato "${addressing}".`
    ].join('\n');

    const promptLines = [
        `Nombre del negocio: ${businessName}`,
        `Giro / sector: ${industry}`,
        `Productos, servicios y precios principales:\n${products}`,
        `Tono deseado: ${tone}`,
        `Trato al cliente: ${addressing}`
    ];
    if (hoursAndCoverage) {
        promptLines.push(`Horarios y ciudad/cobertura: ${hoursAndCoverage}`);
    }
    if (handoffPolicy) {
        promptLines.push(`Cuándo pasar a un asesor humano: ${handoffPolicy}`);
    }

    const raw = await callAI({
        primaryProvider: 'gemini',
        tier: 'smart',
        systemInstruction,
        contents: [{ role: 'user', parts: [{ text: promptLines.join('\n\n') }] }],
        temperature: 0.3,
        maxOutputTokens: 1600,
        expectJson: true,
        geminiTimeoutMs: 5500,
        groqTimeoutMs: 2500
    });

    const parsed = parseCopilotJson(raw);
    if (!parsed || typeof parsed !== 'object') {
        const error = new Error('No se pudo interpretar la configuración generada por la IA. Intenta nuevamente.');
        error.statusCode = 502;
        throw error;
    }

    const config = sanitizeGeneratedAgentConfig(parsed, tone, addressing, businessName);
    if (!config.knowledgeBase) {
        const error = new Error('La IA devolvió una Base de Conocimiento vacía. Intenta detallar un poco más tus productos.');
        error.statusCode = 502;
        throw error;
    }

    return {
        ok: true,
        action: 'generate_agent_config',
        config
    };
}

exports.handler = async (event) => {
    if (event.httpMethod === 'OPTIONS') {
        return { statusCode: 204, body: '' };
    }
    if (event.httpMethod !== 'POST') {
        return jsonResponse(405, { error: 'Método no permitido. Usa POST.' });
    }

    const token = getBearerToken(event.headers);
    if (!token) {
        return jsonResponse(401, { error: 'Token de autenticación requerido.' });
    }

    try {
        await verifyFirebaseToken(token);
    } catch (err) {
        return jsonResponse(err.statusCode || 401, { error: err.message });
    }

    if (!process.env.GROQ_API_KEY && !process.env.GEMINI_API_KEY) {
        return jsonResponse(500, { error: 'Falta configurar GROQ_API_KEY o GEMINI_API_KEY en el servidor.' });
    }

    let body;
    try {
        body = JSON.parse(event.body || '{}');
    } catch (e) {
        return jsonResponse(400, { error: 'Cuerpo JSON inválido.' });
    }

    const action = body && typeof body.action === 'string' ? body.action.trim() : '';
    const payload = body && body.payload && typeof body.payload === 'object' ? body.payload : {};

    try {
        if (action === 'suggest_reply') {
            return jsonResponse(200, await handleSuggestReply(payload));
        }
        if (action === 'summarize_lead') {
            return jsonResponse(200, await handleSummarizeLead(payload));
        }
        if (action === 'test_bot') {
            return jsonResponse(200, await handleTestBot(payload));
        }
        if (action === 'copilot_command') {
            return jsonResponse(200, await handleCopilotCommand(payload));
        }
        if (action === 'compress_knowledge') {
            return jsonResponse(200, await handleCompressKnowledge(payload));
        }
        if (action === 'extract_lead_data') {
            return jsonResponse(200, await handleExtractLeadData(payload));
        }
        if (action === 'generate_agent_config') {
            return jsonResponse(200, await handleGenerateAgentConfig(payload));
        }
        return jsonResponse(400, { error: 'Acción no soportada.' });
    } catch (err) {
        console.error(
            `[AIFunction] Error final (proveedor: ${err && err.provider ? err.provider : 'desconocido'}, HTTP ${err && err.statusCode ? err.statusCode : 500}):`,
            err && err.message ? err.message : err
        );
        return jsonResponse(err.statusCode || 500, {
            error: err && err.message ? err.message : 'Error interno procesando la IA.'
        });
    }
};