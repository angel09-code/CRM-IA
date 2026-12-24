/* =====================================================================
   NETLIFY FUNCTIONS — CLIENTE IA CENTRALIZADO (GEMINI <-> GROQ)
   (_ai-client.js)
   =====================================================================
   - Proveedor por defecto: Google Gemini (primaryProvider = 'gemini')
     · Modelo: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'
     · Optimización: thinkingConfig.thinkingBudget = 0 solo en gemini-2.5-flash
       (gemini-3.5-flash-lite usa pensamiento minimal por defecto)
     · Timeout por defecto: 3500 ms (AbortController)
   - Proveedor secundario / configurable: Groq OpenAI-compatible (primaryProvider = 'groq')
     · Modelo: groqModel (parámetro opcional) || process.env.GROQ_MODEL
     · Timeout por defecto: 3000 ms (AbortController)
   - Prioridad absoluta de geminiOnly:
     · Si geminiOnly === true, fuerza primaryProvider = 'gemini' sin respaldo.
   - Condición de salto a respaldo:
     · HTTP 413, 429, 500, 502, 503, 504
     · Timeout (AbortError) o error de red en fetch (TypeError)
     · Texto vacío o JSON inválido cuando expectJson === true
     · Nunca oculta errores 400, 401 o 403 del proveedor principal.
     · Si falta la clave/modelo del respaldo, devuelve el error original del principal.
   ===================================================================== */

'use strict';

const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';

const GEMINI_TIMEOUT_MS = 3500;
const GROQ_TIMEOUT_MS = 3000;

const RETRYABLE_HTTP_STATUSES = new Set([413, 429, 500, 502, 503, 504]);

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

function resolveGroqModel(groqModel) {
    if (typeof groqModel === 'string' && groqModel.trim()) {
        return groqModel.trim();
    }
    if (typeof process.env.GROQ_MODEL === 'string' && process.env.GROQ_MODEL.trim()) {
        return process.env.GROQ_MODEL.trim();
    }
    return '';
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

function sanitizeMediaInput(media) {
    if (!media || typeof media !== 'object') return null;
    const mimeType = typeof media.mimeType === 'string' ? media.mimeType.trim() : '';
    const base64Data = typeof media.base64Data === 'string' ? media.base64Data.trim() : '';
    if (!mimeType || !base64Data) return null;
    return { mimeType, base64Data };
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
    media = null,
    temperature = 0.4,
    maxOutputTokens = 700,
    expectJson = false,
    timeoutMs = GEMINI_TIMEOUT_MS
}) {
    const apiKey = typeof process.env.GEMINI_API_KEY === 'string'
        ? process.env.GEMINI_API_KEY.trim()
        : '';

    if (!apiKey) {
        console.error('[_ai-client] Error en gemini (HTTP 500): Falta configurar GEMINI_API_KEY en el servidor.');
        return {
            ok: false,
            text: '',
            provider: 'gemini',
            statusCode: 500,
            error: 'Falta configurar GEMINI_API_KEY en el servidor.',
            fallbackEligible: false,
            fallbackReason: 'missing_api_key'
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

    const normalizedContents = normalizeGeminiContents(contents);
    const validMedia = sanitizeMediaInput(media);
    if (validMedia) {
        const inlinePart = {
            inlineData: {
                mimeType: validMedia.mimeType,
                data: validMedia.base64Data
            }
        };
        let lastUserIdx = -1;
        for (let i = normalizedContents.length - 1; i >= 0; i -= 1) {
            if (normalizedContents[i] && normalizedContents[i].role === 'user') {
                lastUserIdx = i;
                break;
            }
        }
        if (lastUserIdx !== -1) {
            normalizedContents[lastUserIdx] = {
                role: 'user',
                parts: normalizedContents[lastUserIdx].parts.concat([inlinePart])
            };
        } else {
            normalizedContents.push({
                role: 'user',
                parts: [inlinePart]
            });
        }
    }

    const requestBody = {
        contents: normalizedContents,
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
        const statusCode = abort ? 504 : 502;
        const message = abort
            ? `Timeout de Gemini (${timeoutMs} ms)`
            : (err && err.message ? `Error de red en Gemini: ${err.message}` : 'Error de conexión con Gemini');

        console.error(`[_ai-client] Error en gemini (modelo: ${model}, HTTP ${statusCode}): ${message}`);

        return {
            ok: false,
            text: '',
            provider: 'gemini',
            model,
            statusCode,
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

        console.error(`[_ai-client] Error HTTP en gemini (modelo: ${model}, HTTP ${res.status}): ${providerMsg}`);

        return {
            ok: false,
            text: '',
            provider: 'gemini',
            model,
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
        console.error(`[_ai-client] Respuesta vacía en gemini (modelo: ${model}, HTTP 502)`);
        return {
            ok: false,
            text: '',
            provider: 'gemini',
            model,
            statusCode: 502,
            error: 'Gemini devolvió una respuesta vacía.',
            fallbackEligible: true,
            fallbackReason: 'empty_response'
        };
    }

    if (expectJson && !isValidJsonPayload(text)) {
        console.error(`[_ai-client] JSON inválido en gemini (modelo: ${model}, HTTP 502)`);
        return {
            ok: false,
            text: '',
            provider: 'gemini',
            model,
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
    groqModel = '',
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
    const model = resolveGroqModel(groqModel);

    if (!apiKey || !model) {
        const message = !apiKey ? 'Falta GROQ_API_KEY.' : 'Falta GROQ_MODEL.';
        console.error(`[_ai-client] Error en groq (HTTP 500): ${message}`);
        return {
            ok: false,
            text: '',
            provider: 'groq',
            model,
            statusCode: 500,
            error: message,
            unconfigured: true,
            fallbackEligible: true,
            fallbackReason: !apiKey ? 'missing_api_key' : 'missing_model'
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
        const network = isNetworkError(err);
        const statusCode = abort ? 504 : 502;
        const message = abort
            ? `Timeout de Groq (${timeoutMs} ms)`
            : (err && err.message ? `Error de red en Groq: ${err.message}` : 'Error de conexión con Groq');

        console.error(`[_ai-client] Error en groq (modelo: ${model}, HTTP ${statusCode}): ${message}`);

        return {
            ok: false,
            text: '',
            provider: 'groq',
            model,
            statusCode,
            error: message,
            fallbackEligible: abort || network,
            fallbackReason: abort ? 'timeout' : (network ? 'network_error' : 'unknown_error')
        };
    }

    const data = await res.json().catch(() => null);

    if (!res.ok) {
        const errObj = data && data.error && typeof data.error === 'object' ? data.error : null;
        const providerMsg = errObj && errObj.message
            ? String(errObj.message).trim()
            : `Error de Groq (HTTP ${res.status})`;
        const errorCode = errObj && typeof errObj.code === 'string' ? errObj.code.trim() : '';
        const isJsonValidateFailed = res.status === 400
            && (errorCode === 'json_validate_failed' || providerMsg.includes('Failed to validate JSON'));
        const isRetryable = RETRYABLE_HTTP_STATUSES.has(res.status) || isJsonValidateFailed;

        console.error(`[_ai-client] Error HTTP en groq (modelo: ${model}, HTTP ${res.status}): ${providerMsg}`);

        if (isJsonValidateFailed && errObj && typeof errObj.failed_generation === 'string' && errObj.failed_generation.trim()) {
            console.warn(
                `[_ai-client] Groq failed_generation (modelo: ${model}): ${errObj.failed_generation.trim().slice(0, 300)}`
            );
        }

        return {
            ok: false,
            text: '',
            provider: 'groq',
            model,
            statusCode: res.status,
            error: providerMsg,
            fallbackEligible: isRetryable,
            fallbackReason: isJsonValidateFailed
                ? 'json_validate_failed'
                : (isRetryable ? `http_${res.status}` : `non_retryable_http_${res.status}`)
        };
    }

    const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
    const text = choice && choice.message && typeof choice.message.content === 'string'
        ? choice.message.content.trim()
        : '';

    if (!text) {
        console.error(`[_ai-client] Respuesta vacía en groq (modelo: ${model}, HTTP 502)`);
        return {
            ok: false,
            text: '',
            provider: 'groq',
            model,
            statusCode: 502,
            error: 'Groq devolvió una respuesta vacía.',
            fallbackEligible: true,
            fallbackReason: 'empty_response'
        };
    }

    if (expectJson && !isValidJsonPayload(text)) {
        console.error(`[_ai-client] JSON inválido en groq (modelo: ${model}, HTTP 502)`);
        return {
            ok: false,
            text: '',
            provider: 'groq',
            model,
            statusCode: 502,
            error: 'Groq devolvió un JSON inválido.',
            fallbackEligible: true,
            fallbackReason: 'invalid_json'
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
    primaryProvider = 'gemini',
    groqModel = '',
    systemInstruction = '',
    contents = [],
    media = null,
    temperature = 0.4,
    maxOutputTokens = 700,
    expectJson = false,
    geminiOnly = false,
    geminiTimeoutMs = GEMINI_TIMEOUT_MS,
    groqTimeoutMs = GROQ_TIMEOUT_MS
} = {}) {
    const validMedia = sanitizeMediaInput(media);
    // Prioridad absoluta: geminiOnly o contenido multimedia siempre fuerzan Gemini sin respaldo
    const effectiveGeminiOnly = Boolean(geminiOnly || validMedia);
    const effectivePrimary = effectiveGeminiOnly
        ? 'gemini'
        : (primaryProvider === 'groq' ? 'groq' : 'gemini');

    if (effectivePrimary === 'groq') {
        const groqResult = await callGroq({
            groqModel,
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

        if (!groqResult.fallbackEligible) {
            console.error(
                `[_ai-client] Groq falló sin respaldo (${groqResult.fallbackReason || 'blocked'}, HTTP ${groqResult.statusCode}): ${groqResult.error}`
            );
            return {
                ok: false,
                text: '',
                provider: 'groq',
                statusCode: groqResult.statusCode || 500,
                error: groqResult.error
            };
        }

        const hasGeminiKey = typeof process.env.GEMINI_API_KEY === 'string' && Boolean(process.env.GEMINI_API_KEY.trim());
        if (!hasGeminiKey) {
            console.warn(
                `[_ai-client] Groq falló (${groqResult.fallbackReason}, HTTP ${groqResult.statusCode}: ${groqResult.error}), pero falta GEMINI_API_KEY; devolviendo error original de Groq.`
            );
            return {
                ok: false,
                text: '',
                provider: 'groq',
                statusCode: groqResult.statusCode || 502,
                error: groqResult.error
            };
        }

        console.warn(
            `[_ai-client] Groq falló (${groqResult.fallbackReason}, HTTP ${groqResult.statusCode}: ${groqResult.error}). Saltando a respaldo Gemini...`
        );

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

        console.error(
            `[_ai-client] Respaldo Gemini también falló (HTTP ${geminiResult.statusCode}): ${geminiResult.error}`
        );
        return {
            ok: false,
            text: '',
            provider: 'gemini',
            statusCode: geminiResult.statusCode || 502,
            error: geminiResult.error
        };
    }

    // Flujo por defecto (o geminiOnly / multimodal): Gemini principal -> Groq respaldo
    const geminiResult = await callGemini({
        systemInstruction,
        contents,
        media: validMedia,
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

    if (effectiveGeminiOnly || !geminiResult.fallbackEligible) {
        console.error(
            `[_ai-client] Gemini falló sin respaldo (${geminiResult.fallbackReason || 'blocked'}, HTTP ${geminiResult.statusCode}): ${geminiResult.error}`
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
    const resolvedGroqModel = resolveGroqModel(groqModel);

    if (!hasGroqKey || !resolvedGroqModel) {
        console.warn(
            `[_ai-client] Gemini falló (${geminiResult.fallbackReason}, HTTP ${geminiResult.statusCode}: ${geminiResult.error}), pero falta ${!hasGroqKey ? 'GROQ_API_KEY' : 'GROQ_MODEL'}; devolviendo error original de Gemini.`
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
        `[_ai-client] Gemini falló (${geminiResult.fallbackReason}, HTTP ${geminiResult.statusCode}: ${geminiResult.error}). Saltando a respaldo Groq...`
    );

    const groqResult = await callGroq({
        groqModel: resolvedGroqModel,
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
    GROQ_TIMEOUT_MS,
    RETRYABLE_HTTP_STATUSES
};
