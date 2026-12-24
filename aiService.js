/* =====================================================================
   CRM INTELIGENTE — CLIENTE FRONTEND DE GEMINI (aiService.js)
   =====================================================================
   Se comunica exclusivamente con /.netlify/functions/gemini enviando el
   token JWT de Firebase Auth en Authorization: Bearer <idToken>.
   Nunca almacena ni expone la GEMINI_API_KEY en el navegador.

   API pública (window.AIService):
   - suggestReply(lead, messages)
   - summarizeLead(lead, messages, history)
   - testBot(agentConfig, history, message)
   - copilotCommand(payload)
   - compressKnowledge(text)
   - isLoading()
   ===================================================================== */

(function () {
    'use strict';

    const ENDPOINT = '/.netlify/functions/gemini';
    const MAX_KNOWLEDGE_BASE_CHARS = 3000;
    const MAX_COPILOT_KB_CHARS = 1500;
    let inFlight = 0;

    function getStoredKnowledgeBase() {
        const state = window.CRMStore && typeof window.CRMStore.getAgentsState === 'function'
            ? window.CRMStore.getAgentsState()
            : null;
        if (state && typeof state.knowledgeBase === 'string') {
            return state.knowledgeBase.trim().slice(0, MAX_KNOWLEDGE_BASE_CHARS);
        }
        return '';
    }

    function resolveKnowledgeBase(value) {
        if (typeof value === 'string') {
            return value.trim().slice(0, MAX_KNOWLEDGE_BASE_CHARS);
        }
        return getStoredKnowledgeBase();
    }

    function notify(message, type = 'error') {
        if (window.CRMUI && typeof window.CRMUI.toast === 'function') {
            window.CRMUI.toast(String(message), type);
        }
    }

    function updateLoading(delta, action) {
        inFlight = Math.max(0, inFlight + delta);
        window.dispatchEvent(new CustomEvent('crm:ai-loading', {
            detail: { loading: inFlight > 0, action }
        }));
    }

    async function getIdToken() {
        const auth = window.firebaseAuth;
        const user = auth && auth.currentUser;
        if (!user) {
            throw new Error('Debes iniciar sesión para usar las funciones de IA.');
        }
        return user.getIdToken();
    }

    function sanitizeLead(rec) {
        const r = rec && typeof rec === 'object' ? rec : {};
        const stageTitle = window.CRMStore && typeof window.CRMStore.getStageTitle === 'function'
            ? window.CRMStore.getStageTitle(r.stageKey)
            : r.stageKey;
        return {
            id: r.id || '',
            contact: r.contact || '',
            company: r.company || '',
            channel: r.channel || 'WhatsApp',
            stageKey: r.stageKey || '',
            stage: stageTitle || '',
            score: Math.round(Number(r.aiInterest != null ? r.aiInterest : r.score) || 0),
            value: Number(r.value) || 0,
            tags: Array.isArray(r.tags) ? r.tags.slice(0, 12) : [],
            notes: r.notes || ''
        };
    }

    function sanitizeMessages(messages) {
        if (!Array.isArray(messages)) return [];
        return messages.slice(-20).map((m) => ({
            sender: m && m.sender ? String(m.sender) : 'client',
            text: m && m.text ? String(m.text) : '',
            time: m && m.time ? String(m.time) : ''
        }));
    }

    function extractNotes(history) {
        if (!Array.isArray(history)) return [];
        return history
            .filter((h) => h && h.type === 'note' && h.text)
            .slice(-5)
            .map((h) => String(h.text));
    }

    async function callAction(action, payload) {
        updateLoading(1, action);
        try {
            const token = await getIdToken();
            let response;
            try {
                response = await fetch(ENDPOINT, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${token}`
                    },
                    body: JSON.stringify({ action, payload })
                });
            } catch (networkErr) {
                throw new Error('Error de red al conectar con el servicio de IA.');
            }

            const contentType = response.headers.get('content-type') || '';
            if (!contentType.includes('application/json')) {
                throw new Error('El endpoint de IA no está disponible. Ejecuta el CRM con "npx netlify dev".');
            }

            const data = await response.json();
            if (!response.ok || !data || data.ok === false) {
                const msg = (data && data.error) ? data.error : 'No se pudo completar la solicitud de IA.';
                const err = new Error(msg);
                err.status = response.status;
                throw err;
            }
            return data;
        } catch (err) {
            const toastType = err && err.status === 429 ? 'warning' : 'error';
            notify(err && err.message ? err.message : 'Error consultando la IA.', toastType);
            throw err;
        } finally {
            updateLoading(-1, action);
        }
    }

    const AIService = {
        isLoading() {
            return inFlight > 0;
        },

        suggestReply(lead, messages, knowledgeBase) {
            return callAction('suggest_reply', {
                lead: sanitizeLead(lead),
                messages: sanitizeMessages(messages),
                knowledgeBase: resolveKnowledgeBase(knowledgeBase)
            });
        },

        summarizeLead(lead, messages, history) {
            return callAction('summarize_lead', {
                lead: sanitizeLead(lead),
                messages: sanitizeMessages(messages),
                notes: extractNotes(history)
            });
        },

        testBot(agentConfig, history, message, knowledgeBase) {
            return callAction('test_bot', {
                agent: agentConfig || {},
                history: Array.isArray(history) ? history.slice(-12) : [],
                message: String(message || ''),
                knowledgeBase: resolveKnowledgeBase(knowledgeBase)
            });
        },

        copilotCommand(payload) {
            const p = payload && typeof payload === 'object' ? payload : {};
            const kb = resolveKnowledgeBase(p.knowledgeBase).slice(0, MAX_COPILOT_KB_CHARS);
            const history = Array.isArray(p.history) ? p.history.slice(-8) : [];
            const leadsCompact = Array.isArray(p.leadsCompact)
                ? p.leadsCompact.map((l) => {
                    const score = l && l.score != null ? Math.round(Number(l.score) || 0) : 0;
                    const value = l && l.value != null ? (parseFloat(l.value) || 0) : 0;
                    return {
                        id: l && l.id != null ? String(l.id) : '',
                        contact: l && l.contact ? String(l.contact) : '',
                        company: l && l.company ? String(l.company) : '',
                        stage: l && l.stage ? String(l.stage) : '',
                        score,
                        scoreLabel: `Score de interés: ${score}/100`,
                        value,
                        valueLabel: `Valor estimado: $${value.toLocaleString('en-US')} MXN`,
                        tags: Array.isArray(l && l.tags) ? l.tags.slice(0, 10) : [],
                        aiPaused: Boolean(l && l.aiPaused)
                    };
                })
                : [];
            const stages = Array.isArray(p.stages)
                ? p.stages.map((s) => ({
                    key: s && s.key ? String(s.key) : '',
                    title: s && s.title ? String(s.title) : ''
                }))
                : undefined;

            const currentUser = p.currentUser && typeof p.currentUser === 'object'
                ? {
                    name: p.currentUser.name ? String(p.currentUser.name).slice(0, 120) : '',
                    email: p.currentUser.email ? String(p.currentUser.email).slice(0, 160) : '',
                    role: p.currentUser.role ? String(p.currentUser.role).slice(0, 80) : '',
                    isOwner: Boolean(p.currentUser.isOwner)
                }
                : null;

            return callAction('copilot_command', {
                message: String(p.message || ''),
                history,
                knowledgeBase: kb,
                leadsCompact,
                stages,
                currentUser
            });
        },

        compressKnowledge(text) {
            const cleanText = String(text || '').trim().slice(0, 15000);
            return callAction('compress_knowledge', {
                text: cleanText
            });
        },

        extractLeadData(lead, messages) {
            const realMessages = Array.isArray(messages)
                ? messages.filter((m) => m && !m.isInternal && m.type !== 'note')
                : [];
            return callAction('extract_lead_data', {
                lead: sanitizeLead(lead),
                messages: sanitizeMessages(realMessages)
            });
        },

        generateAgentConfig(answers) {
            const a = answers && typeof answers === 'object' ? answers : {};
            return callAction('generate_agent_config', {
                businessName: String(a.businessName || '').trim().slice(0, 120),
                industry: String(a.industry || '').trim().slice(0, 120),
                products: String(a.products || '').trim().slice(0, 1800),
                tone: String(a.tone || 'cercano').trim(),
                addressing: String(a.addressing || 'tu').trim(),
                hoursAndCoverage: String(a.hoursAndCoverage || '').trim().slice(0, 400),
                handoffPolicy: String(a.handoffPolicy || '').trim().slice(0, 400)
            });
        }
    };

    window.AIService = AIService;

    console.log(
        '%c[AIService] ✓ Cliente Gemini listo (vía /.netlify/functions/gemini).',
        'color: #78716c; font-weight: bold;'
    );
})();
