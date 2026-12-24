/* =====================================================================
   NETLIFY FUNCTIONS — CLIENTE IA CENTRALIZADO (GEMINI + RESPALDO GROQ)
   (_ai-client.js)
   =====================================================================
   - Proveedor principal: Google Gemini (process.env.GEMINI_API_KEY)
     · Modelo: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'
     · Optimización: thinkingConfig.thinkingBudget = 0 solo en gemini-2.5-flash (gemini-3.5-flash-lite usa minimal por defecto)
     · Timeout estricto: 3500 ms (AbortController)
   - Proveedor de respaldo: Groq OpenAI-compatible (process.env.GROQ_API_KEY)
     · Modelo: process.env.GROQ_MODEL (sin nombre fijo en código)
     · Timeout estricto: 3000 ms (AbortController)
   - Condición de salto a respaldo:
     · Solo cuando geminiOnly !== true y Gemini falla por:
       - HTTP 429, 500, 502, 503, 504
       - Timeout (AbortError)
       - Error de red en fetch (TypeError)
       - Texto vacío o JSON inválido cuando expectJson === true
     · Nunca oculta errores 400, 401 o 403 de Gemini.
     · Si falta GROQ_API_KEY o GROQ_MODEL, devuelve el error original de Gemini.
   ===================================================================== */

'use strict';

const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';

const GEMINI_TIMEOUT_MS = 3500;
const GROQ_TIMEOUT_MS = 3000;

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

function stripMarkdownCodeFences(text) {
    if (!text) return '';
    return String(text)
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
}

function isValidJsonPayload(text) {
    const cleaned = stripMarkdownCodeFences(text);
    if (!cleaned) return false;
    try {
        const parsed = JSON.parse(cleaned);
        return parsed !== null && typeof parsed === 'object';
    } catch (e) {
        return false;
    }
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

function isAbortError(err) {
    return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
}

function isNetworkError(err) {
    return Boolean(err && (err instanceof TypeError || err.name === 'TypeError'));
}

function buildOpenAIMessages(systemInstruction, contents, expectJson) {
    const messages = [];
    const sysText = typeof systemInstruction === 'string' ? systemInstruction.trim() : '';

    if (sysText) {
        messages.push({ role: 'system', content: sysText });
    }

    if (Array.isArray(contents)) {
        for (const item of contents) {
            if (!item || typeof item !== 'object') continue;
            const role = item.role === 'model' || item.role === 'assistant' ? 'assistant' : 'user';
            let text = '';
            if (Array.isArray(item.parts)) {
                text = item.parts
                    .map((p) => (p && typeof p.text === 'string' ? p.text : ''))
                    .join('');
            } else if (typeof item.content === 'string') {
                text = item.content;
            }
            if (text.trim()) {
                messages.push({ role, content: text.trim() });
            }
        }
    }

    // Groq exige que la palabra "JSON" aparezca en el prompt cuando response_format es json_object
    if (expectJson) {
        const hasJsonWord = messages.some((m) => /\bjson\b/i.test(m.content));
        if (!hasJsonWord) {
            const jsonReminder = 'Responde únicamente con un objeto JSON válido.';
            if (messages.length > 0 && messages[0].role === 'system') {
                messages[0].content = `${messages[0].content}\n\n${jsonReminder}`;
            } else {
                messages.unshift({ role: 'system', content: jsonReminder });
            }
        }
    }

    return messages;
}

function normalizeGeminiContents(contents) {
    if (!Array.isArray(contents)) return [];
    return contents
        .filter((item) => item && typeof item === 'object')
        .map((item) => {
            const role = item.role === 'assistant' || item.role === 'model' ? 'model' : 'user';
            if (Array.isArray(item.parts)) {
                return { role, parts: item.parts };
            }
            const text = typeof item.content === 'string' ? item.content.trim() : '';
            return { role, parts: [{ text }] };
        })
        .filter((item) => Array.isArray(item.parts) && item.parts.length > 0);
}

async function callGemini({
    systemInstruction,
    contents,
    temperature = 0.4,
    maxOutputTokens = 700,
    expectJson = false,
    timeoutMs = GEMINI_TIMEOUT_MS
}) {
    const apiKey = typeof process.env.GEMINI_API_KEY === 'string'
        ? process.env.GEMINI_API_KEY.trim()
        : '';

    if (!apiKey) {
        return {
            ok: false,
            text: '',
            provider: 'gemini',
            statusCode: 500,
            error: 'Falta configurar GEMINI_API_KEY en el servidor.',
            fallbackEligible: false
        };
    }

    const model = typeof process.env.GEMINI_MODEL === 'string' && process.env.GEMINI_MODEL.trim()
        ? process.env.GEMINI_MODEL.trim()
        : DEFAULT_GEMINI_MODEL;

    const endpoint = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;

    const generationConfig = {
        temperature,
        maxOutputTokens
    };

    if (model === 'gemini-2.5-flash') {
        generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }

    if (expectJson) {
        generationConfig.responseMimeType = 'application/json';
    }

    const requestBody = {
        contents: normalizeGeminiContents(contents),
        generationConfig
    };

    if (typeof systemInstruction === 'string' && systemInstruction.trim()) {
        requestBody.systemInstruction = {
            parts: [{ text: systemInstruction.trim() }]
        };
    }

    let res;
    try {
        res = await fetchWithTimeout(
            endpoint,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-goog-api-key': apiKey
                },
                body: JSON.stringify(requestBody)
            },
            timeoutMs
        );
    } catch (err) {
        const abort = isAbortError(err);
        const network = isNetworkError(err);
        const message = abort
            ? `Timeout de Gemini (${timeoutMs} ms)`
            : (err && err.message ? `Error de red en Gemini: ${err.message}` : 'Error de conexión con Gemini');

        return {
            ok: false,
            text: '',
            provider: 'gemini',
            statusCode: abort ? 504 : 502,
            error: message,
            fallbackEligible: abort || network,
            fallbackReason: abort ? 'timeout' : (network ? 'network_error' : 'unknown_error')
        };
    }

    const data = await res.json().catch(() => null);

    if (!res.ok) {
        const providerMsg = data && data.error && data.error.message
            ? String(data.error.message).trim()
            : `Error de Gemini (HTTP ${res.status})`;
        const isRetryable = RETRYABLE_HTTP_STATUSES.has(res.status);

        if (!isRetryable) {
            console.error(`[_ai-client] Error no recuperable de Gemini (HTTP ${res.status}): ${providerMsg}`);
        }

        return {
            ok: false,
            text: '',
            provider: 'gemini',
            statusCode: res.status,
            error: providerMsg,
            fallbackEligible: isRetryable,
            fallbackReason: isRetryable ? `http_${res.status}` : `non_retryable_http_${res.status}`
        };
    }

    const candidate = data && Array.isArray(data.candidates) ? data.candidates[0] : null;
    const parts = candidate && candidate.content && Array.isArray(candidate.content.parts)
        ? candidate.content.parts
        : [];
    const text = parts
        .map((p) => (p && typeof p.text === 'string' ? p.text : ''))
        .join('')
        .trim();

    if (!text) {
        return {
            ok: false,
            text: '',
            provider: 'gemini',
            statusCode: 502,
            error: 'Gemini devolvió una respuesta vacía.',
            fallbackEligible: true,
            fallbackReason: 'empty_response'
        };
    }

    if (expectJson && !isValidJsonPayload(text)) {
        return {
            ok: false,
            text: '',
            provider: 'gemini',
            statusCode: 502,
            error: 'Gemini devolvió un JSON inválido.',
            fallbackEligible: true,
            fallbackReason: 'invalid_json'
        };
    }

    return {
        ok: true,
        text,
        provider: 'gemini',
        model,
        statusCode: 200,
        error: null
    };
}

async function callGroq({
    systemInstruction,
    contents,
    temperature = 0.4,
    maxOutputTokens = 700,
    expectJson = false,
    timeoutMs = GROQ_TIMEOUT_MS
}) {
    const apiKey = typeof process.env.GROQ_API_KEY === 'string'
        ? process.env.GROQ_API_KEY.trim()
        : '';
    const model = typeof process.env.GROQ_MODEL === 'string'
        ? process.env.GROQ_MODEL.trim()
        : '';

    if (!apiKey || !model) {
        return {
            ok: false,
            text: '',
            provider: 'groq',
            statusCode: 500,
            error: !apiKey ? 'Falta GROQ_API_KEY.' : 'Falta GROQ_MODEL.',
            unconfigured: true
        };
    }

    const messages = buildOpenAIMessages(systemInstruction, contents, expectJson);
    const body = {
        model,
        messages,
        temperature,
        max_tokens: maxOutputTokens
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
        const abort = isAbortError(err);
        return {
            ok: false,
            text: '',
            provider: 'groq',
            statusCode: abort ? 504 : 502,
            error: abort
                ? `Timeout de Groq (${timeoutMs} ms)`
                : (err && err.message ? `Error de red en Groq: ${err.message}` : 'Error de conexión con Groq')
        };
    }

    const data = await res.json().catch(() => null);

    if (!res.ok) {
        const providerMsg = data && data.error && data.error.message
            ? String(data.error.message).trim()
            : `Error de Groq (HTTP ${res.status})`;
        return {
            ok: false,
            text: '',
            provider: 'groq',
            statusCode: res.status,
            error: providerMsg
        };
    }

    const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
    const text = choice && choice.message && typeof choice.message.content === 'string'
        ? choice.message.content.trim()
        : '';

    if (!text) {
        return {
            ok: false,
            text: '',
            provider: 'groq',
            statusCode: 502,
            error: 'Groq devolvió una respuesta vacía.'
        };
    }

    return {
        ok: true,
        text,
        provider: 'groq',
        model,
        statusCode: 200,
        error: null
    };
}

async function generate({
    systemInstruction = '',
    contents = [],
    temperature = 0.4,
    maxOutputTokens = 700,
    expectJson = false,
    geminiOnly = false,
    geminiTimeoutMs = GEMINI_TIMEOUT_MS,
    groqTimeoutMs = GROQ_TIMEOUT_MS
} = {}) {
    const geminiResult = await callGemini({
        systemInstruction,
        contents,
        temperature,
        maxOutputTokens,
        expectJson,
        timeoutMs: geminiTimeoutMs
    });

    if (geminiResult.ok) {
        console.log(`[_ai-client] Proveedor respondió: gemini (${geminiResult.model})`);
        return {
            ok: true,
            text: geminiResult.text,
            provider: 'gemini',
            statusCode: 200,
            error: null
        };
    }

    if (geminiOnly || !geminiResult.fallbackEligible) {
        console.error(
            `[_ai-client] Gemini falló sin respaldo (${geminiResult.fallbackReason || 'blocked'}): ${geminiResult.error}`
        );
        return {
            ok: false,
            text: '',
            provider: 'gemini',
            statusCode: geminiResult.statusCode || 500,
            error: geminiResult.error
        };
    }

    const hasGroqKey = typeof process.env.GROQ_API_KEY === 'string' && Boolean(process.env.GROQ_API_KEY.trim());
    const hasGroqModel = typeof process.env.GROQ_MODEL === 'string' && Boolean(process.env.GROQ_MODEL.trim());

    if (!hasGroqKey || !hasGroqModel) {
        console.warn(
            `[_ai-client] Gemini falló (${geminiResult.fallbackReason}: ${geminiResult.error}), pero falta ${!hasGroqKey ? 'GROQ_API_KEY' : 'GROQ_MODEL'}; devolviendo error original de Gemini.`
        );
        return {
            ok: false,
            text: '',
            provider: 'gemini',
            statusCode: geminiResult.statusCode || 502,
            error: geminiResult.error
        };
    }

    console.warn(
        `[_ai-client] Gemini falló (${geminiResult.fallbackReason}: ${geminiResult.error}). Saltando a respaldo Groq...`
    );

    const groqResult = await callGroq({
        systemInstruction,
        contents,
        temperature,
        maxOutputTokens,
        expectJson,
        timeoutMs: groqTimeoutMs
    });

    if (groqResult.ok) {
        console.log(`[_ai-client] Proveedor respondió: groq (${groqResult.model})`);
        return {
            ok: true,
            text: groqResult.text,
            provider: 'groq',
            statusCode: 200,
            error: null
        };
    }

    console.error(`[_ai-client] Respaldo Groq también falló (HTTP ${groqResult.statusCode}): ${groqResult.error}`);
    return {
        ok: false,
        text: '',
        provider: 'groq',
        statusCode: groqResult.statusCode || 502,
        error: groqResult.error
    };
}

module.exports = {
    generate,
    GEMINI_TIMEOUT_MS,
    GROQ_TIMEOUT_MS
};
