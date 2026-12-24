document.addEventListener('DOMContentLoaded', () => {

    if (!window.CRMUI) {
        console.error('CRMUI no está cargado. Agrega <script src="crmUI.js"></script> en ai-agents.html');
        return;
    }

    function isAdmin() {
        if (window.CRMStore && typeof window.CRMStore.isAdmin === 'function') {
            return window.CRMStore.isAdmin();
        }
        return !(window.CRMUser && window.CRMUser.role === 'asesor');
    }

    function hasPerm(permKey) {
        if (window.CRMStore && typeof window.CRMStore.hasPermission === 'function') {
            return window.CRMStore.hasPermission(permKey);
        }
        return isAdmin();
    }

    function canManageBots() {
        return hasPerm('manage_bots');
    }

    function canManagePhase0() {
        return hasPerm('manage_phase0');
    }

    function canManageKnowledge() {
        return hasPerm('manage_knowledge');
    }

    function ensureReadOnlyBanner(sectionId, bannerId, message, isAllowed) {
        const section = document.getElementById(sectionId);
        if (!section) return;
        const existing = document.getElementById(bannerId);
        if (isAllowed) {
            if (existing) existing.remove();
            return;
        }
        if (existing) return;
        const banner = document.createElement('div');
        banner.id = bannerId;
        banner.className = 'agents-readonly-banner';
        banner.textContent = message;
        const headerRow = section.querySelector('.section-header-row');
        if (headerRow && headerRow.nextSibling) {
            section.insertBefore(banner, headerRow.nextSibling);
        } else {
            section.prepend(banner);
        }
    }

    // =====================================================================
    // 1. ESTADO DEL ASISTENTE IA (CAMPOS REALES EN /agents/main)
    // =====================================================================
    const defaultQuickReplies = [
        {
            id: 'qr-1',
            keywords: 'hola, buenos días, buenas tardes, buenas noches',
            reply: '¡Hola! 👋 Gracias por escribirnos. ¿En qué podemos ayudarte hoy?',
            active: true
        },
        {
            id: 'qr-2',
            keywords: 'horario, horarios, ubicación, dirección',
            reply: 'Nuestro horario de atención es de Lunes a Viernes de 9:00 AM a 7:00 PM. ¿Deseas que un asesor te contacte?',
            active: true
        }
    ];

    const defaultPersonality = {
        tone: 'cercano',
        addressing: 'tu',
        emojis: 'moderado',
        brandRules: ''
    };
    const PERSONALITY_MAX_CHARS = 300;
    const VALID_TONES = new Set(['cercano', 'profesional', 'juvenil']);
    const VALID_ADDRESSING = new Set(['tu', 'usted']);
    const VALID_EMOJIS = new Set(['ninguno', 'moderado', 'expresivo']);

    function normalizePersonality(raw) {
        const src = raw && typeof raw === 'object' ? raw : {};
        return {
            tone: typeof src.tone === 'string' && VALID_TONES.has(src.tone.trim())
                ? src.tone.trim()
                : defaultPersonality.tone,
            addressing: typeof src.addressing === 'string' && VALID_ADDRESSING.has(src.addressing.trim())
                ? src.addressing.trim()
                : defaultPersonality.addressing,
            emojis: typeof src.emojis === 'string' && VALID_EMOJIS.has(src.emojis.trim())
                ? src.emojis.trim()
                : defaultPersonality.emojis,
            brandRules: typeof src.brandRules === 'string'
                ? src.brandRules.trim().slice(0, PERSONALITY_MAX_CHARS)
                : ''
        };
    }

    const defaultHandoffRequirements = {
        askProduct: true,
        askDetails: true,
        askContact: false,
        customNote: ''
    };
    const HANDOFF_CUSTOM_MAX_CHARS = 120;

    function normalizeHandoffRequirements(raw) {
        const src = raw && typeof raw === 'object' ? raw : {};
        return {
            askProduct: src.askProduct !== undefined ? Boolean(src.askProduct) : defaultHandoffRequirements.askProduct,
            askDetails: src.askDetails !== undefined ? Boolean(src.askDetails) : defaultHandoffRequirements.askDetails,
            askContact: src.askContact !== undefined ? Boolean(src.askContact) : defaultHandoffRequirements.askContact,
            customNote: typeof src.customNote === 'string'
                ? src.customNote.replace(/[\r\n]+/g, ' ').trim().slice(0, HANDOFF_CUSTOM_MAX_CHARS)
                : ''
        };
    }

    function buildDefaultState() {
        return {
            toggles: { ventas: true },
            quickReplies: JSON.parse(JSON.stringify(defaultQuickReplies)),
            personality: normalizePersonality(defaultPersonality),
            handoffRequirements: normalizeHandoffRequirements(defaultHandoffRequirements),
            knowledgeBase: ''
        };
    }

    function mergeAgentsState(remote) {
        if (!remote || typeof remote !== 'object') {
            return buildDefaultState();
        }
        const merged = Object.assign({}, remote);
        merged.toggles = Object.assign(
            { ventas: true },
            remote.toggles && typeof remote.toggles === 'object' ? remote.toggles : {}
        );
        merged.quickReplies = Array.isArray(remote.quickReplies)
            ? remote.quickReplies
            : JSON.parse(JSON.stringify(defaultQuickReplies));
        merged.knowledgeBase = typeof remote.knowledgeBase === 'string'
            ? remote.knowledgeBase
            : '';
        merged.personality = normalizePersonality(remote.personality);
        merged.handoffRequirements = normalizeHandoffRequirements(remote.handoffRequirements);
        return merged;
    }

    function loadAgentsState() {
        const saved = window.CRMStore && typeof window.CRMStore.getAgentsState === 'function'
            ? window.CRMStore.getAgentsState()
            : null;
        return mergeAgentsState(saved);
    }

    let appState = loadAgentsState();
    let isPersonalityDirty = false;
    let isKbDirty = false;

    function saveAgentsState() {
        if (!canManageBots() && !canManagePhase0() && !canManageKnowledge()) {
            return Promise.resolve(null);
        }
        if (window.CRMStore && typeof window.CRMStore.saveAgentsState === 'function') {
            return window.CRMStore.saveAgentsState(appState);
        }
        return Promise.resolve(null);
    }

    // =====================================================================
    // 2. TARJETA ÚNICA DEL ASISTENTE DE PRE-VENTA IA
    // =====================================================================
    const ventasCard = document.querySelector('.agent-card[data-agent="ventas"]');
    const ventasToggle = ventasCard ? ventasCard.querySelector('.agent-toggle') : null;
    const masterBadge = document.getElementById('master-bot-badge');
    const openSandboxBtn = document.getElementById('btn-open-sandbox');
    const openAiWizardBtn = document.getElementById('btn-open-ai-wizard');

    function canUseAiWizard() {
        return isAdmin() || (canManageBots() && canManagePhase0() && canManageKnowledge());
    }

    function updateMasterBadge() {
        const isActive = !(appState.toggles && appState.toggles.ventas === false);
        if (masterBadge) {
            if (isActive) {
                masterBadge.textContent = '● Asistente Activo';
                masterBadge.classList.remove('paused');
            } else {
                masterBadge.textContent = '⏸️ Asistente Pausado';
                masterBadge.classList.add('paused');
            }
        }
    }

    function syncTogglesUI() {
        const allowed = canManageBots();
        if (ventasToggle) {
            ventasToggle.checked = !(appState.toggles && appState.toggles.ventas === false);
            ventasToggle.disabled = !allowed;
            const switchLabel = ventasToggle.closest('.mini-switch');
            if (switchLabel) {
                switchLabel.title = allowed
                    ? 'Activar o pausar Asistente IA'
                    : 'No tienes permiso para activar o pausar el Asistente IA';
            }
        }
    }

    function applyAgentsRoleUI() {
        syncTogglesUI();
        if (openSandboxBtn) {
            openSandboxBtn.hidden = false;
            openSandboxBtn.disabled = false;
        }
        if (openAiWizardBtn) {
            const allowedWizard = canUseAiWizard();
            openAiWizardBtn.hidden = !allowedWizard;
            openAiWizardBtn.disabled = !allowedWizard;
        }
    }

    if (ventasToggle) {
        ventasToggle.addEventListener('click', (e) => e.stopPropagation());
        ventasToggle.addEventListener('change', () => {
            if (!canManageBots()) {
                ventasToggle.checked = !(appState.toggles && appState.toggles.ventas === false);
                CRMUI.toast('No tienes permiso para activar o pausar el Asistente IA.', 'warning');
                return;
            }
            if (!appState.toggles || typeof appState.toggles !== 'object') {
                appState.toggles = {};
            }
            appState.toggles.ventas = ventasToggle.checked;
            updateMasterBadge();
            saveAgentsState();
            CRMUI.toast(
                ventasToggle.checked ? 'Asistente IA activado.' : 'Asistente IA pausado.',
                ventasToggle.checked ? 'success' : 'info'
            );
        });
    }

    // =====================================================================
    // 3. FASE 0: RESPUESTAS RÁPIDAS (0 CRÉDITOS)
    // =====================================================================
    const quickRepliesTbody = document.getElementById('quick-replies-tbody');
    const addQuickReplyBtn = document.getElementById('btn-add-quick-reply');
    const QUICK_REPLY_MAX_CHARS = 60;
    const GENERIC_GREETING_KEYWORDS = new Set([
        'hola',
        'buenos dias',
        'buenas tardes',
        'buenas noches',
        'buen dia',
        'hey'
    ]);

    function normalizeTextForMatch(str) {
        return String(str || '')
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .trim();
    }

    function matchQuickReply(messageText) {
        const cleanMsg = String(messageText || '').trim();
        if (!cleanMsg || cleanMsg.length > QUICK_REPLY_MAX_CHARS) return null;

        const normMsg = normalizeTextForMatch(cleanMsg);
        const wordCount = normMsg.split(/\s+/).filter(Boolean).length;
        const list = Array.isArray(appState.quickReplies) ? appState.quickReplies : [];

        for (const qr of list) {
            if (!qr || qr.active === false) continue;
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
                    reply: String(qr.reply || '').trim(),
                    matchedKeyword: rawKw
                };
            }
        }
        return null;
    }

    async function openQuickReplyDialog(existingIndex = -1) {
        if (!canManagePhase0()) {
            CRMUI.toast('No tienes permiso para editar las Respuestas Rápidas.', 'warning');
            return;
        }
        const isEdit = existingIndex >= 0 && appState.quickReplies[existingIndex];
        const current = isEdit ? appState.quickReplies[existingIndex] : { keywords: '', reply: '' };

        const result = await CRMUI.promptMulti({
            title: isEdit ? 'Editar Respuesta Rápida' : 'Nueva Respuesta Rápida (0 créditos)',
            fields: [
                {
                    id: 'keywords',
                    label: 'Palabras clave (separadas por coma)',
                    placeholder: 'Ej. hola, buenos días, horario, ubicación',
                    defaultValue: current.keywords,
                    type: 'text'
                },
                {
                    id: 'reply',
                    label: 'Respuesta automática',
                    placeholder: 'Ej. ¡Hola! Nuestro horario es de Lunes a Viernes de 9 AM a 7 PM.',
                    defaultValue: current.reply,
                    type: 'textarea'
                }
            ],
            confirmText: isEdit ? 'Guardar cambios' : 'Crear respuesta rápida'
        });

        if (!result) return;
        const keywords = String(result.keywords || '').trim();
        const reply = String(result.reply || '').trim();

        if (!keywords || !reply) {
            CRMUI.toast('Completa tanto las palabras clave como la respuesta automática.', 'warning');
            return;
        }

        if (!Array.isArray(appState.quickReplies)) appState.quickReplies = [];

        if (isEdit) {
            appState.quickReplies[existingIndex] = Object.assign({}, current, { keywords, reply });
            CRMUI.toast('Respuesta rápida actualizada.', 'success');
        } else {
            appState.quickReplies.push({
                id: `qr-${Date.now()}`,
                keywords,
                reply,
                active: true
            });
            CRMUI.toast('Respuesta rápida creada.', 'success');
        }

        saveAgentsState();
        renderQuickRepliesTable();
    }

    function renderQuickRepliesTable() {
        if (!quickRepliesTbody) return;
        const allowPhase0 = canManagePhase0();
        if (addQuickReplyBtn) addQuickReplyBtn.hidden = !allowPhase0;
        ensureReadOnlyBanner(
            'quick-replies-section',
            'qr-readonly-banner',
            '🔒 Solo lectura — No tienes permiso para editar las Respuestas Rápidas.',
            allowPhase0
        );
        quickRepliesTbody.replaceChildren();

        const list = Array.isArray(appState.quickReplies) ? appState.quickReplies : [];
        if (list.length === 0) {
            const tr = document.createElement('tr');
            const td = document.createElement('td');
            td.colSpan = 4;
            td.className = 'agents-empty-cell';
            td.textContent = 'No hay respuestas rápidas configuradas. Crea una para responder al instante sin gastar créditos.';
            tr.appendChild(td);
            quickRepliesTbody.appendChild(tr);
            return;
        }

        list.forEach((qr, idx) => {
            const tr = document.createElement('tr');

            const kwTd = document.createElement('td');
            const kwStrong = document.createElement('strong');
            kwStrong.textContent = qr.keywords || '';
            kwTd.appendChild(kwStrong);

            const replyTd = document.createElement('td');
            replyTd.textContent = qr.reply || '';

            const toggleTd = document.createElement('td');
            const switchLabel = document.createElement('label');
            switchLabel.className = 'mini-switch';
            switchLabel.title = qr.active !== false ? 'Desactivar respuesta rápida' : 'Activar respuesta rápida';
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.checked = qr.active !== false;
            checkbox.disabled = !allowPhase0;
            const slider = document.createElement('span');
            slider.className = 'slider';
            checkbox.addEventListener('change', () => {
                if (!canManagePhase0()) {
                    checkbox.checked = qr.active !== false;
                    return;
                }
                appState.quickReplies[idx].active = checkbox.checked;
                saveAgentsState();
                CRMUI.toast(
                    checkbox.checked ? 'Respuesta rápida activada.' : 'Respuesta rápida pausada.',
                    'info'
                );
            });
            switchLabel.append(checkbox, slider);
            toggleTd.appendChild(switchLabel);

            const actionsTd = document.createElement('td');
            if (allowPhase0) {
                const actionsWrap = document.createElement('div');
                actionsWrap.className = 'qr-actions';

                const editBtn = document.createElement('button');
                editBtn.type = 'button';
                editBtn.className = 'btn-edit-qr';
                editBtn.title = 'Editar respuesta rápida';
                editBtn.textContent = '✏️';
                editBtn.addEventListener('click', () => openQuickReplyDialog(idx));

                const delBtn = document.createElement('button');
                delBtn.type = 'button';
                delBtn.className = 'btn-delete-rule';
                delBtn.title = 'Eliminar respuesta rápida';
                delBtn.textContent = '🗑️';
                delBtn.addEventListener('click', async () => {
                    if (!canManagePhase0()) return;
                    const confirmed = await CRMUI.confirm({
                        title: '¿Eliminar respuesta rápida?',
                        message: 'Esta respuesta dejará de enviarse automáticamente en Fase 0.',
                        confirmText: 'Sí, eliminar',
                        cancelText: 'Cancelar',
                        danger: true
                    });
                    if (!confirmed) return;
                    appState.quickReplies.splice(idx, 1);
                    saveAgentsState();
                    renderQuickRepliesTable();
                    CRMUI.toast('Respuesta rápida eliminada.', 'info');
                });

                actionsWrap.append(editBtn, delBtn);
                actionsTd.appendChild(actionsWrap);
            } else {
                const roSpan = document.createElement('span');
                roSpan.className = 'agents-readonly-label';
                roSpan.textContent = 'Solo lectura';
                actionsTd.appendChild(roSpan);
            }

            tr.append(kwTd, replyTd, toggleTd, actionsTd);
            quickRepliesTbody.appendChild(tr);
        });
    }

    if (addQuickReplyBtn) {
        addQuickReplyBtn.addEventListener('click', () => openQuickReplyDialog(-1));
    }

    // =====================================================================
    // 4. PERSONALIDAD Y TONO DEL ASISTENTE IA
    // =====================================================================
    const personalityToneSelect = document.getElementById('agent-personality-tone');
    const personalityAddressingSelect = document.getElementById('agent-personality-addressing');
    const personalityEmojisSelect = document.getElementById('agent-personality-emojis');
    const personalityBrandRulesInput = document.getElementById('agent-personality-brand-rules');
    const personalityCharCounter = document.getElementById('personality-char-counter');
    const personalityUnsavedBadge = document.getElementById('personality-unsaved-badge');
    const personalitySaveBtn = document.getElementById('btn-save-personality');

    function getDraftPersonality() {
        return normalizePersonality({
            tone: personalityToneSelect ? personalityToneSelect.value : defaultPersonality.tone,
            addressing: personalityAddressingSelect ? personalityAddressingSelect.value : defaultPersonality.addressing,
            emojis: personalityEmojisSelect ? personalityEmojisSelect.value : defaultPersonality.emojis,
            brandRules: personalityBrandRulesInput ? personalityBrandRulesInput.value : ''
        });
    }

    function updatePersonalityDirtyState() {
        const saved = normalizePersonality(appState.personality);
        const draft = getDraftPersonality();
        isPersonalityDirty = (
            draft.tone !== saved.tone
            || draft.addressing !== saved.addressing
            || draft.emojis !== saved.emojis
            || draft.brandRules !== saved.brandRules
        );
        if (personalityUnsavedBadge) {
            personalityUnsavedBadge.hidden = !isPersonalityDirty;
        }
    }

    function updatePersonalityCounter() {
        if (!personalityBrandRulesInput || !personalityCharCounter) return;
        const len = personalityBrandRulesInput.value.length;
        personalityCharCounter.textContent = `${len} / ${PERSONALITY_MAX_CHARS} caracteres`;
    }

    function applyPersonalityRoleUI() {
        const allowBots = canManageBots();
        if (personalityToneSelect) personalityToneSelect.disabled = !allowBots;
        if (personalityAddressingSelect) personalityAddressingSelect.disabled = !allowBots;
        if (personalityEmojisSelect) personalityEmojisSelect.disabled = !allowBots;
        if (personalityBrandRulesInput) {
            personalityBrandRulesInput.readOnly = !allowBots;
        }
        if (personalitySaveBtn) {
            personalitySaveBtn.hidden = !allowBots;
            personalitySaveBtn.disabled = !allowBots;
        }
        ensureReadOnlyBanner(
            'personality-section',
            'personality-readonly-banner',
            '🔒 Solo lectura — No tienes permiso para editar la personalidad y tono del Asistente IA.',
            allowBots
        );
    }

    function renderPersonalityConfig(forceSync = false) {
        applyPersonalityRoleUI();
        const p = normalizePersonality(appState.personality);
        appState.personality = p;

        if (!isPersonalityDirty || forceSync) {
            if (personalityToneSelect) personalityToneSelect.value = p.tone;
            if (personalityAddressingSelect) personalityAddressingSelect.value = p.addressing;
            if (personalityEmojisSelect) personalityEmojisSelect.value = p.emojis;
            if (personalityBrandRulesInput) personalityBrandRulesInput.value = p.brandRules;
            isPersonalityDirty = false;
            if (personalityUnsavedBadge) personalityUnsavedBadge.hidden = true;
        }
        updatePersonalityCounter();
    }

    [personalityToneSelect, personalityAddressingSelect, personalityEmojisSelect].forEach((el) => {
        if (el) el.addEventListener('change', updatePersonalityDirtyState);
    });
    if (personalityBrandRulesInput) {
        personalityBrandRulesInput.addEventListener('input', () => {
            updatePersonalityCounter();
            updatePersonalityDirtyState();
        });
    }

    if (personalitySaveBtn) {
        personalitySaveBtn.addEventListener('click', async () => {
            if (!canManageBots()) {
                CRMUI.toast('No tienes permiso para editar la personalidad del Asistente IA.', 'warning');
                return;
            }
            const nextPersonality = getDraftPersonality();
            appState.personality = nextPersonality;
            if (personalityBrandRulesInput) {
                personalityBrandRulesInput.value = nextPersonality.brandRules;
            }
            updatePersonalityCounter();

            const originalLabel = personalitySaveBtn.textContent;
            personalitySaveBtn.disabled = true;
            personalitySaveBtn.textContent = 'Guardando…';

            try {
                await saveAgentsState();
                isPersonalityDirty = false;
                if (personalityUnsavedBadge) personalityUnsavedBadge.hidden = true;
                CRMUI.toast('Personalidad y tono guardados correctamente.', 'success');
            } catch (err) {
                CRMUI.toast('Error al guardar la personalidad en Firestore.', 'error');
            } finally {
                personalitySaveBtn.disabled = false;
                personalitySaveBtn.textContent = originalLabel;
            }
        });
    }

    // =====================================================================
    // 4C. DATOS PREVIOS AL TRASPASO A ASESOR (/agents/main.handoffRequirements)
    // =====================================================================
    const handoffReqProductCheck = document.getElementById('handoff-req-product');
    const handoffReqDetailsCheck = document.getElementById('handoff-req-details');
    const handoffReqContactCheck = document.getElementById('handoff-req-contact');
    const handoffReqCustomInput = document.getElementById('handoff-req-custom');
    const handoffReqCharCounter = document.getElementById('handoff-req-char-counter');
    const handoffReqUnsavedBadge = document.getElementById('handoff-req-unsaved-badge');
    const handoffReqSaveBtn = document.getElementById('btn-save-handoff-req');
    let isHandoffReqDirty = false;

    function getDraftHandoffRequirements() {
        return normalizeHandoffRequirements({
            askProduct: handoffReqProductCheck ? handoffReqProductCheck.checked : defaultHandoffRequirements.askProduct,
            askDetails: handoffReqDetailsCheck ? handoffReqDetailsCheck.checked : defaultHandoffRequirements.askDetails,
            askContact: handoffReqContactCheck ? handoffReqContactCheck.checked : defaultHandoffRequirements.askContact,
            customNote: handoffReqCustomInput ? handoffReqCustomInput.value : ''
        });
    }

    function updateHandoffReqCounter() {
        if (!handoffReqCustomInput || !handoffReqCharCounter) return;
        handoffReqCharCounter.textContent = `${handoffReqCustomInput.value.length} / ${HANDOFF_CUSTOM_MAX_CHARS} caracteres`;
    }

    function updateHandoffReqDirtyState() {
        const saved = normalizeHandoffRequirements(appState.handoffRequirements);
        const draft = getDraftHandoffRequirements();
        isHandoffReqDirty = (
            draft.askProduct !== saved.askProduct
            || draft.askDetails !== saved.askDetails
            || draft.askContact !== saved.askContact
            || draft.customNote !== saved.customNote
        );
        if (handoffReqUnsavedBadge) {
            handoffReqUnsavedBadge.hidden = !isHandoffReqDirty;
        }
    }

    function applyHandoffReqRoleUI() {
        const allowBots = canManageBots();
        [handoffReqProductCheck, handoffReqDetailsCheck, handoffReqContactCheck].forEach((cb) => {
            if (cb) cb.disabled = !allowBots;
        });
        if (handoffReqCustomInput) {
            handoffReqCustomInput.readOnly = !allowBots;
        }
        if (handoffReqSaveBtn) {
            handoffReqSaveBtn.hidden = !allowBots;
            handoffReqSaveBtn.disabled = !allowBots;
        }
        ensureReadOnlyBanner(
            'handoff-req-section',
            'handoff-req-readonly-banner',
            '🔒 Solo lectura — No tienes permiso para editar los datos previos al traspaso.',
            allowBots
        );
    }

    function renderHandoffRequirementsConfig(forceSync = false) {
        applyHandoffReqRoleUI();
        const req = normalizeHandoffRequirements(appState.handoffRequirements);
        appState.handoffRequirements = req;

        if (!isHandoffReqDirty || forceSync) {
            if (handoffReqProductCheck) handoffReqProductCheck.checked = req.askProduct;
            if (handoffReqDetailsCheck) handoffReqDetailsCheck.checked = req.askDetails;
            if (handoffReqContactCheck) handoffReqContactCheck.checked = req.askContact;
            if (handoffReqCustomInput) handoffReqCustomInput.value = req.customNote;
            isHandoffReqDirty = false;
            if (handoffReqUnsavedBadge) handoffReqUnsavedBadge.hidden = true;
        }
        updateHandoffReqCounter();
    }

    [handoffReqProductCheck, handoffReqDetailsCheck, handoffReqContactCheck].forEach((cb) => {
        if (cb) cb.addEventListener('change', updateHandoffReqDirtyState);
    });
    if (handoffReqCustomInput) {
        handoffReqCustomInput.addEventListener('input', () => {
            updateHandoffReqCounter();
            updateHandoffReqDirtyState();
        });
    }

    if (handoffReqSaveBtn) {
        handoffReqSaveBtn.addEventListener('click', async () => {
            if (!canManageBots()) {
                CRMUI.toast('No tienes permiso para editar los datos previos al traspaso.', 'warning');
                return;
            }
            const nextReq = getDraftHandoffRequirements();
            appState.handoffRequirements = nextReq;
            if (handoffReqCustomInput) {
                handoffReqCustomInput.value = nextReq.customNote;
            }
            updateHandoffReqCounter();

            const originalLabel = handoffReqSaveBtn.textContent;
            handoffReqSaveBtn.disabled = true;
            handoffReqSaveBtn.textContent = 'Guardando…';

            try {
                await saveAgentsState();
                isHandoffReqDirty = false;
                if (handoffReqUnsavedBadge) handoffReqUnsavedBadge.hidden = true;
                CRMUI.toast('Requisitos previos al traspaso guardados correctamente.', 'success');
            } catch (err) {
                CRMUI.toast('Error al guardar los requisitos en Firestore.', 'error');
            } finally {
                handoffReqSaveBtn.disabled = false;
                handoffReqSaveBtn.textContent = originalLabel;
            }
        });
    }

    // =====================================================================
    // 5. BASE DE CONOCIMIENTO DE LA EMPRESA (TEXTO + PDF/TXT)
    // =====================================================================
    const KB_MAX_CHARS = 3000;
    const kbTextarea = document.getElementById('kb-textarea');
    const kbCharCounter = document.getElementById('kb-char-counter');
    const kbUnsavedBadge = document.getElementById('kb-unsaved-badge');
    const kbFileInput = document.getElementById('kb-file-input');
    const kbImportBtn = document.getElementById('btn-import-kb');
    const kbSaveBtn = document.getElementById('btn-save-kb');

    if (window.pdfjsLib && window.pdfjsLib.GlobalWorkerOptions) {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc =
            'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    }

    function updateKbDirtyState() {
        if (!kbTextarea) return;
        const saved = typeof appState.knowledgeBase === 'string' ? appState.knowledgeBase.trim() : '';
        const draft = kbTextarea.value.trim();
        isKbDirty = draft !== saved;
        if (kbUnsavedBadge) {
            kbUnsavedBadge.hidden = !isKbDirty;
        }
    }

    function updateKnowledgeBaseCounter() {
        if (!kbTextarea || !kbCharCounter) return;
        if (kbTextarea.value.length > KB_MAX_CHARS) {
            kbTextarea.value = kbTextarea.value.slice(0, KB_MAX_CHARS);
        }
        const count = kbTextarea.value.length;
        kbCharCounter.textContent = `${count.toLocaleString('es-MX')} / ${KB_MAX_CHARS.toLocaleString('es-MX')} caracteres`;
        kbCharCounter.classList.toggle('near-limit', count >= 2700 && count < KB_MAX_CHARS);
        kbCharCounter.classList.toggle('at-limit', count >= KB_MAX_CHARS);
    }

    function applyKnowledgeBaseRoleUI() {
        const allowKB = canManageKnowledge();
        if (kbTextarea) {
            kbTextarea.readOnly = !allowKB;
        }
        if (kbImportBtn) kbImportBtn.hidden = !allowKB;
        if (kbSaveBtn) kbSaveBtn.hidden = !allowKB;
        ensureReadOnlyBanner(
            'knowledge-base-section',
            'kb-readonly-banner',
            '🔒 Solo lectura — No tienes permiso para editar la Base de Conocimiento.',
            allowKB
        );
    }

    function renderKnowledgeBase(forceSync = false) {
        applyKnowledgeBaseRoleUI();
        if (!kbTextarea) return;
        if (!isKbDirty || forceSync) {
            if (document.activeElement === kbTextarea && !forceSync) return;
            kbTextarea.value = typeof appState.knowledgeBase === 'string'
                ? appState.knowledgeBase.slice(0, KB_MAX_CHARS)
                : '';
            isKbDirty = false;
            if (kbUnsavedBadge) kbUnsavedBadge.hidden = true;
        }
        updateKnowledgeBaseCounter();
    }

    async function extractPdfText(file) {
        if (!window.pdfjsLib || typeof window.pdfjsLib.getDocument !== 'function') {
            throw new Error('No se pudo cargar el lector de PDF (pdf.js). Verifica tu conexión a internet.');
        }
        const arrayBuffer = await file.arrayBuffer();
        const pdfDoc = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
        const pageTexts = [];

        for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
            const page = await pdfDoc.getPage(pageNum);
            const textContent = await page.getTextContent();
            const strings = (textContent.items || [])
                .map((item) => (typeof item.str === 'string' ? item.str : ''))
                .filter(Boolean);
            const pageStr = strings.join(' ').replace(/\s+/g, ' ').trim();
            if (pageStr) pageTexts.push(pageStr);
        }

        return pageTexts.join('\n\n').trim();
    }

    if (kbTextarea) {
        kbTextarea.addEventListener('input', () => {
            updateKnowledgeBaseCounter();
            updateKbDirtyState();
        });
    }

    if (kbImportBtn && kbFileInput) {
        kbImportBtn.addEventListener('click', () => {
            if (!canManageKnowledge()) {
                CRMUI.toast('No tienes permiso para editar la Base de Conocimiento.', 'warning');
                return;
            }
            kbFileInput.click();
        });

        kbFileInput.addEventListener('change', async () => {
            const file = kbFileInput.files && kbFileInput.files[0];
            kbFileInput.value = '';
            if (!file) return;

            const fileName = String(file.name || '').toLowerCase();
            const isPdf = file.type === 'application/pdf' || fileName.endsWith('.pdf');
            const isTxt = file.type === 'text/plain' || fileName.endsWith('.txt');

            if (!isPdf && !isTxt) {
                CRMUI.toast('Formato no soportado. Selecciona un archivo .pdf o .txt.', 'warning');
                return;
            }

            const originalLabel = kbImportBtn.textContent;
            kbImportBtn.disabled = true;
            kbImportBtn.textContent = 'Leyendo archivo…';

            try {
                let extracted = isPdf
                    ? await extractPdfText(file)
                    : String(await file.text()).trim();

                if (!extracted) {
                    if (isPdf) {
                        await CRMUI.alert({
                            title: 'PDF sin texto extraíble',
                            message: 'Este archivo PDF parece ser una imagen escaneada y no contiene texto seleccionable.\n\nPor favor, sube un PDF digital con texto seleccionable, un archivo .txt, o pega la información directamente en el cuadro de texto.'
                        });
                    } else {
                        CRMUI.toast('El archivo de texto está vacío.', 'warning');
                    }
                    return;
                }

                if (extracted.length <= KB_MAX_CHARS) {
                    if (kbTextarea) {
                        kbTextarea.value = extracted;
                        updateKnowledgeBaseCounter();
                        updateKbDirtyState();
                        kbTextarea.focus();
                    }
                    CRMUI.toast(
                        'Texto importado correctamente. Revísalo y pulsa "Guardar Base de Conocimiento".',
                        'success'
                    );
                } else {
                    if (!window.AIService || typeof window.AIService.compressKnowledge !== 'function') {
                        throw new Error('El servicio de IA no está disponible para sintetizar documentos largos.');
                    }

                    kbImportBtn.textContent = 'Sintetizando documento largo con IA...';
                    if (kbTextarea) kbTextarea.disabled = true;
                    CRMUI.toast('Sintetizando documento largo con IA...', 'info');

                    const result = await window.AIService.compressKnowledge(extracted);
                    const compressed = result && typeof result.summary === 'string'
                        ? result.summary.trim().slice(0, KB_MAX_CHARS)
                        : '';

                    if (!compressed) {
                        throw new Error('La IA no devolvió un resumen válido del documento.');
                    }

                    if (kbTextarea) {
                        kbTextarea.disabled = false;
                        kbTextarea.value = compressed;
                        updateKnowledgeBaseCounter();
                        updateKbDirtyState();
                        kbTextarea.focus();
                    }

                    CRMUI.toast(
                        'Documento largo sintetizado con IA. Revísalo y pulsa "Guardar Base de Conocimiento".',
                        'success'
                    );
                }
            } catch (err) {
                await CRMUI.alert({
                    title: 'No se pudo procesar el archivo',
                    message: (err && err.message) || 'Ocurrió un error al procesar el archivo seleccionado.'
                });
            } finally {
                kbImportBtn.disabled = false;
                kbImportBtn.textContent = originalLabel;
                if (kbTextarea) kbTextarea.disabled = false;
            }
        });
    }

    if (kbSaveBtn && kbTextarea) {
        kbSaveBtn.addEventListener('click', async () => {
            if (!canManageKnowledge()) {
                CRMUI.toast('No tienes permiso para editar la Base de Conocimiento.', 'warning');
                return;
            }
            const cleanText = kbTextarea.value.trim().slice(0, KB_MAX_CHARS);
            kbTextarea.value = cleanText;
            updateKnowledgeBaseCounter();
            appState.knowledgeBase = cleanText;

            const originalLabel = kbSaveBtn.textContent;
            kbSaveBtn.disabled = true;
            kbSaveBtn.textContent = 'Guardando…';

            try {
                await saveAgentsState();
                isKbDirty = false;
                if (kbUnsavedBadge) kbUnsavedBadge.hidden = true;
                CRMUI.toast('Base de conocimiento guardada correctamente.', 'success');
            } catch (err) {
                CRMUI.toast('Error al guardar la base de conocimiento en Firestore.', 'error');
            } finally {
                kbSaveBtn.disabled = false;
                kbSaveBtn.textContent = originalLabel;
            }
        });
    }

    // =====================================================================
    // 6. SIMULADOR EN VIVO (FASE 0 + BORRADOR ACTUAL DE BASE DE CONOCIMIENTO)
    // =====================================================================
    const sandboxDrawer = document.getElementById('sandbox-drawer');
    const sandboxMessages = document.getElementById('sandbox-messages');
    const sandboxForm = document.getElementById('form-sandbox-chat');
    const sandboxInput = document.getElementById('sandbox-input');
    const sandboxTelemetry = document.getElementById('sandbox-telemetry');
    const sandboxResetBtn = document.getElementById('btn-reset-sandbox');
    const sandboxSubmitBtn = sandboxForm ? sandboxForm.querySelector('button[type="submit"]') : null;

    let sandboxHistory = [];
    let sandboxInitialized = false;

    function appendSandboxBubble(role, text, senderLabel, extraBadgeText) {
        const bubble = document.createElement('div');
        bubble.className = role === 'user' ? 'msg-bubble user-test' : 'msg-bubble ai-bot';
        if (role !== 'user' && senderLabel) {
            const tag = document.createElement('span');
            tag.className = 'msg-sender-tag';
            tag.textContent = senderLabel;
            bubble.appendChild(tag);
        }
        bubble.appendChild(document.createTextNode(text));
        if (extraBadgeText) {
            const badge = document.createElement('span');
            badge.className = 'quick-reply-badge';
            badge.textContent = extraBadgeText;
            bubble.appendChild(badge);
        }
        sandboxMessages.appendChild(bubble);
        sandboxMessages.scrollTop = sandboxMessages.scrollHeight;
        return bubble;
    }

    function updateSandboxTelemetry(intentText, interestText) {
        const intentSpan = document.createElement('span');
        intentSpan.appendChild(document.createTextNode('🎯 Intención: '));
        const intentStrong = document.createElement('strong');
        intentStrong.textContent = intentText;
        intentSpan.appendChild(intentStrong);

        const interestSpan = document.createElement('span');
        interestSpan.appendChild(document.createTextNode('📊 Interés IA: '));
        const interestStrong = document.createElement('strong');
        interestStrong.textContent = interestText;
        interestSpan.appendChild(interestStrong);

        sandboxTelemetry.replaceChildren(intentSpan, interestSpan);
    }

    function resetSandbox(force = false) {
        if (!force && sandboxInitialized) return;
        sandboxInitialized = true;
        sandboxHistory = [];
        sandboxMessages.replaceChildren();

        appendSandboxBubble(
            'bot',
            '¡Hola! 👋 Soy tu Asistente de Pre-venta IA. Escríbeme como si fueras un prospecto para probar Fase 0 y tu Base de Conocimiento actual.',
            '🤖 Asistente de Pre-venta IA'
        );
        updateSandboxTelemetry('Esperando mensaje…', '--');
    }

    if (openSandboxBtn) {
        openSandboxBtn.addEventListener('click', () => {
            resetSandbox(false);
            sandboxDrawer.hidden = false;
            sandboxInput.focus();
        });
    }

    if (sandboxResetBtn) {
        sandboxResetBtn.addEventListener('click', () => {
            resetSandbox(true);
            sandboxInput.focus();
        });
    }

    function closeSandbox() {
        sandboxDrawer.hidden = true;
    }

    document.getElementById('btn-close-sandbox').addEventListener('click', closeSandbox);
    sandboxDrawer.addEventListener('click', (e) => {
        if (e.target === sandboxDrawer) closeSandbox();
    });

    sandboxForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const text = sandboxInput.value.trim();
        if (!text) return;

        appendSandboxBubble('user', text);
        sandboxInput.value = '';

        // Paso 1: Evaluar Fase 0 (Respuestas Rápidas — 0 créditos) primero
        const quickMatch = matchQuickReply(text);
        if (quickMatch && quickMatch.reply) {
            sandboxHistory.push({ role: 'user', text });
            sandboxHistory.push({ role: 'model', text: quickMatch.reply });
            appendSandboxBubble(
                'bot',
                quickMatch.reply,
                '🤖 Asistente de Pre-venta IA',
                '⚡ Respondió Fase 0 (0 créditos)'
            );
            updateSandboxTelemetry(`Fase 0 (${quickMatch.matchedKeyword})`, '⚡ 0 créditos');
            sandboxInput.focus();
            return;
        }

        if (!window.AIService) {
            CRMUI.toast('AIService no está cargado en esta página.', 'error');
            return;
        }

        sandboxInput.disabled = true;
        if (sandboxSubmitBtn) {
            sandboxSubmitBtn.disabled = true;
            sandboxSubmitBtn.textContent = 'Pensando…';
        }

        const typingBubble = appendSandboxBubble(
            'bot',
            'Consultando Base de Conocimiento y redactando respuesta…',
            '🤖 Asistente de Pre-venta IA'
        );

        try {
            // Usar siempre el borrador actual de Base de Conocimiento y Personalidad (incluso sin guardar)
            const draftKB = kbTextarea
                ? kbTextarea.value.trim().slice(0, KB_MAX_CHARS)
                : (typeof appState.knowledgeBase === 'string' ? appState.knowledgeBase : '');
            const draftPersonality = getDraftPersonality();

            const agentConfig = {
                key: 'ventas',
                title: 'Asistente de Pre-venta IA (24/7)',
                enabled: !(appState.toggles && appState.toggles.ventas === false),
                personality: draftPersonality
            };

            const data = await window.AIService.testBot(agentConfig, sandboxHistory, text, draftKB);
            typingBubble.remove();

            sandboxHistory.push({ role: 'user', text });
            sandboxHistory.push({ role: 'model', text: data.reply });

            appendSandboxBubble('bot', data.reply, '🤖 Asistente de Pre-venta IA', '🤖 Respondió IA');
            const emoji = data.temperature === 'caliente' ? '🔥' : (data.temperature === 'frio' ? '❄️' : '⚡');
            updateSandboxTelemetry(data.intent || 'Consulta', `${emoji} ${data.score}%`);
        } catch (err) {
            typingBubble.remove();
            updateSandboxTelemetry('Error de conexión con la IA', '--');
        } finally {
            sandboxInput.disabled = false;
            if (sandboxSubmitBtn) {
                sandboxSubmitBtn.disabled = false;
                sandboxSubmitBtn.textContent = 'Probar ➤';
            }
            sandboxInput.focus();
        }
    });

    // =====================================================================
    // 6B. CUESTIONARIO DE CONFIGURACIÓN AUTOMÁTICA CON IA (2 PASOS)
    // =====================================================================
    const wizardModal = document.getElementById('ai-wizard-modal');
    const wizardSubtitle = document.getElementById('ai-wizard-subtitle');
    const wizardStep1Form = document.getElementById('ai-wizard-form-step1');
    const wizardStep2Box = document.getElementById('ai-wizard-step2');
    const wizardCloseBtn = document.getElementById('btn-close-ai-wizard');
    const wizardCancelBtn = document.getElementById('btn-cancel-ai-wizard');
    const wizardGenerateBtn = document.getElementById('btn-generate-ai-wizard');
    const wizardBackBtn = document.getElementById('btn-wizard-back');
    const wizardApplyBtn = document.getElementById('btn-wizard-apply');
    const wizardWarningEl = document.getElementById('ai-wizard-overwrite-warning');
    const wizardQrListEl = document.getElementById('wiz-preview-qr-list');

    function hasExistingAgentConfig() {
        const current = (window.CRMStore && typeof window.CRMStore.getAgentsState === 'function'
            ? window.CRMStore.getAgentsState()
            : null) || appState;
        if (!current || typeof current !== 'object') return false;
        const hasKb = typeof current.knowledgeBase === 'string' && current.knowledgeBase.trim().length > 0;
        const hasBrandRules = Boolean(current.personality && typeof current.personality.brandRules === 'string' && current.personality.brandRules.trim());
        const hasCustomHandoff = Boolean(current.handoffRequirements && typeof current.handoffRequirements.customNote === 'string' && current.handoffRequirements.customNote.trim());
        const hasQr = Array.isArray(current.quickReplies) && current.quickReplies.length > 0;
        return hasKb || hasBrandRules || hasCustomHandoff || hasQr;
    }

    function setWizardStep(step) {
        if (!wizardStep1Form || !wizardStep2Box) return;
        const isStep2 = step === 2;
        wizardStep1Form.hidden = isStep2;
        wizardStep2Box.hidden = !isStep2;
        if (wizardSubtitle) {
            wizardSubtitle.textContent = isStep2
                ? 'Paso 2 de 2 · Revisa, edita y elige qué secciones aplicar a tu asistente.'
                : 'Paso 1 de 2 · Cuéntanos sobre tu negocio para generar un borrador editable.';
        }
    }

    function openAiWizard() {
        if (!wizardModal || !canUseAiWizard()) return;
        setWizardStep(1);
        wizardModal.hidden = false;
        const firstInput = document.getElementById('wiz-business-name');
        if (firstInput) firstInput.focus();
    }

    function closeAiWizard() {
        if (!wizardModal) return;
        wizardModal.hidden = true;
    }

    function renderWizardQuickRepliesPreview(quickReplies) {
        if (!wizardQrListEl) return;
        const list = Array.isArray(quickReplies) ? quickReplies : [];
        wizardQrListEl.innerHTML = list.map((qr, idx) => `
            <div class="ai-wizard-qr-row" data-qr-idx="${idx}">
                <input type="text" class="wiz-qr-keywords" value="${CRMUI.escapeHTML(qr.keywords || '')}" placeholder="Palabras clave (separadas por coma)" maxlength="160">
                <input type="text" class="wiz-qr-reply" value="${CRMUI.escapeHTML(qr.reply || '')}" placeholder="Respuesta automática" maxlength="400">
            </div>
        `).join('');
    }

    function populateWizardPreview(config) {
        const kbEl = document.getElementById('wiz-preview-kb');
        const toneEl = document.getElementById('wiz-preview-tone');
        const addrEl = document.getElementById('wiz-preview-addressing');
        const emojiEl = document.getElementById('wiz-preview-emojis');
        const brandEl = document.getElementById('wiz-preview-brand-rules');
        const askProdEl = document.getElementById('wiz-preview-ask-product');
        const askDetEl = document.getElementById('wiz-preview-ask-details');
        const askContEl = document.getElementById('wiz-preview-ask-contact');
        const customNoteEl = document.getElementById('wiz-preview-custom-note');

        if (kbEl) kbEl.value = config.knowledgeBase || '';
        const p = normalizePersonality(config.personality);
        if (toneEl) toneEl.value = p.tone;
        if (addrEl) addrEl.value = p.addressing;
        if (emojiEl) emojiEl.value = p.emojis;
        if (brandEl) brandEl.value = p.brandRules;

        const h = normalizeHandoffRequirements(config.handoffRequirements);
        if (askProdEl) askProdEl.checked = h.askProduct;
        if (askDetEl) askDetEl.checked = h.askDetails;
        if (askContEl) askContEl.checked = h.askContact;
        if (customNoteEl) customNoteEl.value = h.customNote;

        renderWizardQuickRepliesPreview(config.quickReplies);

        ['wiz-apply-kb', 'wiz-apply-personality', 'wiz-apply-handoff', 'wiz-apply-qr'].forEach((id) => {
            const cb = document.getElementById(id);
            if (cb) cb.checked = true;
        });

        if (wizardWarningEl) {
            wizardWarningEl.hidden = !hasExistingAgentConfig();
        }
    }

    if (openAiWizardBtn) {
        openAiWizardBtn.addEventListener('click', openAiWizard);
    }
    if (wizardCloseBtn) {
        wizardCloseBtn.addEventListener('click', closeAiWizard);
    }
    if (wizardCancelBtn) {
        wizardCancelBtn.addEventListener('click', closeAiWizard);
    }
    if (wizardBackBtn) {
        wizardBackBtn.addEventListener('click', () => setWizardStep(1));
    }
    if (wizardModal) {
        wizardModal.addEventListener('click', (e) => {
            if (e.target === wizardModal) closeAiWizard();
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !wizardModal.hidden) {
                closeAiWizard();
            }
        });
    }

    if (wizardStep1Form) {
        wizardStep1Form.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!canUseAiWizard()) {
                CRMUI.toast('No tienes permisos suficientes para configurar el asistente con IA.', 'warning');
                return;
            }
            if (!window.AIService || typeof window.AIService.generateAgentConfig !== 'function') {
                CRMUI.toast('El servicio de IA no está disponible en este momento.', 'error');
                return;
            }

            const answers = {
                businessName: (document.getElementById('wiz-business-name')?.value || '').trim(),
                industry: (document.getElementById('wiz-industry')?.value || '').trim(),
                products: (document.getElementById('wiz-products')?.value || '').trim(),
                tone: document.getElementById('wiz-tone')?.value || 'cercano',
                addressing: document.getElementById('wiz-addressing')?.value || 'tu',
                hoursAndCoverage: (document.getElementById('wiz-hours-coverage')?.value || '').trim(),
                handoffPolicy: (document.getElementById('wiz-handoff-policy')?.value || '').trim()
            };

            if (!answers.businessName || !answers.industry || !answers.products) {
                CRMUI.toast('Completa los campos obligatorios marcados con *.', 'warning');
                return;
            }

            if (wizardGenerateBtn) {
                wizardGenerateBtn.disabled = true;
                wizardGenerateBtn.textContent = '✦ Generando configuración…';
            }

            try {
                const res = await window.AIService.generateAgentConfig(answers);
                if (!res || !res.config) {
                    throw new Error('La IA no devolvió una configuración válida.');
                }
                populateWizardPreview(res.config);
                setWizardStep(2);
            } catch (err) {
                console.error('[AIAgents] Error generando configuración con IA:', err);
            } finally {
                if (wizardGenerateBtn) {
                    wizardGenerateBtn.disabled = false;
                    wizardGenerateBtn.textContent = '✦ Generar borrador';
                }
            }
        });
    }

    if (wizardApplyBtn) {
        wizardApplyBtn.addEventListener('click', async () => {
            if (!canUseAiWizard()) {
                CRMUI.toast('No tienes permisos suficientes para guardar esta configuración.', 'warning');
                return;
            }

            const applyKb = Boolean(document.getElementById('wiz-apply-kb')?.checked);
            const applyPersonality = Boolean(document.getElementById('wiz-apply-personality')?.checked);
            const applyHandoff = Boolean(document.getElementById('wiz-apply-handoff')?.checked);
            const applyQr = Boolean(document.getElementById('wiz-apply-qr')?.checked);

            if (!applyKb && !applyPersonality && !applyHandoff && !applyQr) {
                CRMUI.toast('Marca al menos una sección para aplicar.', 'warning');
                return;
            }

            const currentRemote = window.CRMStore && typeof window.CRMStore.getAgentsState === 'function'
                ? window.CRMStore.getAgentsState()
                : null;
            const nextState = mergeAgentsState(currentRemote || appState);

            if (applyKb) {
                nextState.knowledgeBase = (document.getElementById('wiz-preview-kb')?.value || '').trim().slice(0, 3000);
            }

            if (applyPersonality) {
                nextState.personality = normalizePersonality({
                    tone: document.getElementById('wiz-preview-tone')?.value,
                    addressing: document.getElementById('wiz-preview-addressing')?.value,
                    emojis: document.getElementById('wiz-preview-emojis')?.value,
                    brandRules: document.getElementById('wiz-preview-brand-rules')?.value
                });
            }

            if (applyHandoff) {
                nextState.handoffRequirements = normalizeHandoffRequirements({
                    askProduct: Boolean(document.getElementById('wiz-preview-ask-product')?.checked),
                    askDetails: Boolean(document.getElementById('wiz-preview-ask-details')?.checked),
                    askContact: Boolean(document.getElementById('wiz-preview-ask-contact')?.checked),
                    customNote: document.getElementById('wiz-preview-custom-note')?.value || ''
                });
            }

            if (applyQr && wizardQrListEl) {
                const now = Date.now();
                const rows = Array.from(wizardQrListEl.querySelectorAll('.ai-wizard-qr-row'));
                const editedQr = rows
                    .map((row, idx) => {
                        const kw = (row.querySelector('.wiz-qr-keywords')?.value || '').trim();
                        const rep = (row.querySelector('.wiz-qr-reply')?.value || '').trim();
                        if (!kw || !rep) return null;
                        return {
                            id: `qr-${now}-${idx}`,
                            keywords: kw.slice(0, 160),
                            reply: rep.slice(0, 400),
                            active: true
                        };
                    })
                    .filter(Boolean)
                    .slice(0, 5);
                if (editedQr.length > 0) {
                    nextState.quickReplies = editedQr;
                }
            }

            wizardApplyBtn.disabled = true;
            wizardApplyBtn.textContent = 'Guardando…';
            try {
                if (window.CRMStore && typeof window.CRMStore.saveAgentsState === 'function') {
                    await window.CRMStore.saveAgentsState(nextState);
                }
                appState = mergeAgentsState(nextState);
                isPersonalityDirty = false;
                isKbDirty = false;
                updateMasterBadge();
                renderQuickRepliesTable();
                renderPersonalityConfig(true);
                renderHandoffRequirementsConfig(true);
                renderKnowledgeBase(true);
                closeAiWizard();
                CRMUI.toast('Configuración del asistente aplicada correctamente.', 'success');
            } catch (err) {
                console.error('[AIAgents] Error guardando configuración generada:', err);
                CRMUI.toast('No se pudo guardar la configuración. Intenta nuevamente.', 'error');
            } finally {
                wizardApplyBtn.disabled = false;
                wizardApplyBtn.textContent = '✓ Aplicar configuración';
            }
        });
    }

    // =====================================================================
    // 7. SINCRONIZACIÓN CON FIRESTORE Y MÉTRICAS REALES
    // =====================================================================
    function syncFromStore() {
        const remote = window.CRMStore && typeof window.CRMStore.getAgentsState === 'function'
            ? window.CRMStore.getAgentsState()
            : null;
        if (!remote || typeof remote !== 'object') return;

        appState = mergeAgentsState(remote);
        applyAgentsRoleUI();
        updateMasterBadge();
        renderQuickRepliesTable();
        renderPersonalityConfig(false);
        renderHandoffRequirementsConfig(false);
        renderKnowledgeBase(false);
    }

    function refreshPermissionsUI() {
        applyAgentsRoleUI();
        renderQuickRepliesTable();
        renderPersonalityConfig(false);
        renderHandoffRequirementsConfig(false);
        renderKnowledgeBase(false);
    }

    function renderAgentMetrics() {
        const hasStore = window.CRMStore && typeof window.CRMStore.getRecords === 'function';
        const isReady = hasStore && (typeof window.CRMStore.isReady !== 'function' || window.CRMStore.isReady());
        const records = hasStore ? window.CRMStore.getRecords() : [];

        const aiRepliesEl = document.getElementById('metric-ventas-ai-replies');
        const handoffsEl = document.getElementById('metric-ventas-handoffs');

        if (!isReady) {
            if (aiRepliesEl) aiRepliesEl.textContent = '🤖 —';
            if (handoffsEl) handoffsEl.textContent = '🤝 —';
            return;
        }

        const aiHandledChats = records.filter((r) =>
            Array.isArray(r.messages) && r.messages.some((m) => m && m.sender === 'bot')
        ).length;
        const pendingHandoffs = records.filter((r) => r && r.handoffStatus === 'pending').length;

        if (aiRepliesEl) {
            aiRepliesEl.textContent = `🤖 ${aiHandledChats} ${aiHandledChats === 1 ? 'conversación atendida por IA' : 'conversaciones atendidas por IA'}`;
        }
        if (handoffsEl) {
            handoffsEl.textContent = `🤝 ${pendingHandoffs} ${pendingHandoffs === 1 ? 'prospecto esperando asesor' : 'prospectos esperando asesor'}`;
        }
    }

    window.addEventListener('crm:agents-updated', syncFromStore);
    window.addEventListener('crm:updated', renderAgentMetrics);
    window.addEventListener('crm:ready', () => {
        syncFromStore();
        refreshPermissionsUI();
        renderAgentMetrics();
    });
    window.addEventListener('crm:auth-ready', refreshPermissionsUI);
    window.addEventListener('crm:roles-updated', refreshPermissionsUI);

    applyAgentsRoleUI();
    updateMasterBadge();
    renderAgentMetrics();
    renderQuickRepliesTable();
    renderPersonalityConfig(true);
    renderHandoffRequirementsConfig(true);
    renderKnowledgeBase(true);

});
