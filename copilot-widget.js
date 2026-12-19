/* =====================================================================
   CRM INTELIGENTE — WIDGET FLOTANTE DE ASISTENTE IA (copilot-widget.js)
   =====================================================================
   Burbuja flotante reutilizable en las vistas principales del CRM:
   - Consulta leads, embudos y estado del CRM con IA (AIService.copilotCommand)
   - Propone cambios sobre leads con confirmación humana explícita
   - Persiste el historial privado en Firestore
     (/workspaces/{wsId}/copilotSessions/{uid}) para que cada usuario
     conserve su sesión al navegar entre páginas sin mezclarla con el equipo.
   ===================================================================== */

(function () {
    'use strict';

    const MAX_STORED_MESSAGES = 40;
    const MAX_HISTORY_TURNS = 8;
    const MAX_KB_CHARS = 3000;
    const OPEN_STATE_KEY = 'crm_copilot_widget_open';

    let isOpen = false;
    let isSending = false;
    let messages = [];
    let activeWorkspaceId = null;
    let activeSessionKey = null;
    let unsubHistory = null;

    let fabBtn = null;
    let panelEl = null;
    let messagesEl = null;
    let inputEl = null;
    let sendBtn = null;
    let newChatBtn = null;

    function nowHHMM() {
        const d = new Date();
        const hh = String(d.getHours()).padStart(2, '0');
        const mm = String(d.getMinutes()).padStart(2, '0');
        return `${hh}:${mm}`;
    }

    function normalizeText(value) {
        return String(value || '')
            .trim()
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '');
    }

    function makeMsgId() {
        return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    }

    function getCurrentUid() {
        if (window.CRMUser && window.CRMUser.uid) {
            return String(window.CRMUser.uid).trim();
        }
        if (window.firebaseAuth && window.firebaseAuth.currentUser && window.firebaseAuth.currentUser.uid) {
            return String(window.firebaseAuth.currentUser.uid).trim();
        }
        return null;
    }

    function getCopilotDocRef(wsId, uid) {
        if (!wsId || !uid || !window.firebaseDB) return null;
        return window.firebaseDB
            .collection('workspaces')
            .doc(String(wsId))
            .collection('copilotSessions')
            .doc(String(uid));
    }

    function notify(text, type) {
        if (window.CRMUI && typeof window.CRMUI.toast === 'function') {
            window.CRMUI.toast(String(text), type || 'info');
        }
    }

    // =================================================================
    // 1. PERSISTENCIA PRIVADA EN FIRESTORE POR USUARIO
    // =================================================================
    function saveMessagesToFirestore() {
        const wsId = activeWorkspaceId || (window.CRMStore && window.CRMStore.getWorkspaceId());
        const uid = getCurrentUid();
        const ref = getCopilotDocRef(wsId, uid);
        if (!ref) return Promise.resolve();

        const trimmed = messages.slice(-MAX_STORED_MESSAGES);
        return ref
            .set({
                uid: String(uid),
                messages: trimmed,
                updatedAt: Date.now()
            }, { merge: true })
            .catch((err) => {
                console.error('[CopilotWidget] Error guardando historial en Firestore:', err);
            });
    }

    function detachHistoryListener() {
        if (typeof unsubHistory === 'function') {
            try { unsubHistory(); } catch (e) { /* ignore */ }
        }
        unsubHistory = null;
    }

    function attachWorkspaceHistory() {
        const wsId = window.CRMStore && typeof window.CRMStore.getWorkspaceId === 'function'
            ? window.CRMStore.getWorkspaceId()
            : null;
        const uid = getCurrentUid();

        if (!wsId || !uid) return;
        const nextSessionKey = `${wsId}_${uid}`;
        if (nextSessionKey === activeSessionKey) return;

        detachHistoryListener();
        activeWorkspaceId = wsId;
        activeSessionKey = nextSessionKey;

        const ref = getCopilotDocRef(wsId, uid);
        if (!ref) return;

        unsubHistory = ref.onSnapshot(
            (doc) => {
                const data = doc.exists ? doc.data() : null;
                messages = data && Array.isArray(data.messages) ? data.messages.slice(-MAX_STORED_MESSAGES) : [];
                renderMessages();
            },
            (err) => {
                console.error('[CopilotWidget] Error escuchando historial:', err);
            }
        );
    }

    // =================================================================
    // 2. PREPARACIÓN DE CONTEXTO COMPACTO PARA LA IA
    // =================================================================
    function hasPerm(permKey) {
        if (window.CRMStore && typeof window.CRMStore.hasPermission === 'function') {
            return window.CRMStore.hasPermission(permKey);
        }
        return true;
    }

    function formatChannelLabel(channel) {
        const key = String(channel || '').trim().toLowerCase();
        if (key === 'telegram') return 'Telegram';
        if (key === 'whatsapp') return 'WhatsApp';
        if (key === 'instagram') return 'Instagram';
        if (key === 'messenger' || key === 'facebook') return 'Messenger';
        if (key === 'tiktok') return 'TikTok';
        return channel ? String(channel).trim() : 'Sin canal';
    }

    function getLeadScore(r) {
        const raw = r && r.aiInterest != null ? r.aiInterest : (r ? r.score : 0);
        const num = Number(raw);
        return Number.isFinite(num) ? Math.round(num) : 0;
    }

    const COPILOT_ENDPOINT = '/.netlify/functions/gemini';
    const COPILOT_FETCH_TIMEOUT_MS = 20000;

    function buildCompactLeads() {
        if (!window.CRMStore || typeof window.CRMStore.getRecords !== 'function') return [];
        const records = window.CRMStore.getRecords();
        return records.map((r) => {
            const value = parseFloat(r.value) || 0;
            const tasks = typeof window.CRMStore.getTasksForLead === 'function'
                ? window.CRMStore.getTasksForLead(r.id)
                : [];
            const pendingTasks = tasks.filter((t) => !t.done).length;
            const ownerName = typeof window.CRMStore.getLeadOwnerLabel === 'function'
                ? window.CRMStore.getLeadOwnerLabel(r)
                : (r.ownerName || 'Sin asignar');
            return {
                id: String(r.id),
                name: String(r.contact || 'Sin nombre').trim().slice(0, 80),
                company: String(r.company || '').trim().slice(0, 80),
                stageKey: String(r.stageKey || ''),
                value,
                handoffStatus: String(r.handoffStatus || ''),
                ownerName: String(ownerName || 'Sin asignar').trim().slice(0, 80),
                pendingTasks
            };
        });
    }

    async function callCopilotEndpoint(payload) {
        const auth = window.firebaseAuth;
        const user = auth && auth.currentUser;
        if (!user) {
            throw new Error('Debes iniciar sesión para usar el Asistente IA.');
        }
        const token = await user.getIdToken();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), COPILOT_FETCH_TIMEOUT_MS);

        let response;
        try {
            response = await fetch(COPILOT_ENDPOINT, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`
                },
                body: JSON.stringify({ action: 'copilot_command', payload }),
                signal: controller.signal
            });
        } catch (err) {
            if (err && err.name === 'AbortError') {
                throw new Error('La IA tardó demasiado en responder. Intenta de nuevo.');
            }
            throw new Error('Error de red al conectar con el servicio de IA.');
        } finally {
            clearTimeout(timer);
        }

        const contentType = response.headers.get('content-type') || '';
        if (!contentType.includes('application/json')) {
            throw new Error('El endpoint de IA no está disponible. Ejecuta el CRM con "npx netlify dev".');
        }

        const data = await response.json();
        if (!response.ok || !data || data.ok === false) {
            throw new Error((data && data.error) ? data.error : 'No se pudo completar la solicitud de IA.');
        }
        return data;
    }

    function buildStagesContext() {
        if (!window.CRMStore || typeof window.CRMStore.getStages !== 'function') return [];
        return window.CRMStore.getStages().map((s) => ({
            key: s.key,
            title: s.title
        }));
    }

    function getTrimmedKnowledgeBase() {
        const state = window.CRMStore && typeof window.CRMStore.getAgentsState === 'function'
            ? window.CRMStore.getAgentsState()
            : null;
        if (state && typeof state.knowledgeBase === 'string') {
            return state.knowledgeBase.trim().slice(0, MAX_KB_CHARS);
        }
        return '';
    }

    function buildRecentHistory() {
        return messages
            .slice(-MAX_HISTORY_TURNS)
            .filter((m) => m && typeof m.text === 'string' && m.text.trim())
            .map((m) => ({
                role: m.role === 'assistant' ? 'model' : 'user',
                text: m.text.trim()
            }));
    }

    // =================================================================
    // 3. APLICACIÓN REAL DE CAMBIOS EN FIRESTORE (CONFIRMACIÓN HUMANA)
    // =================================================================
    function resolveStageMatch(stageValue) {
        if (!stageValue || !window.CRMStore || typeof window.CRMStore.getStages !== 'function') {
            return null;
        }
        const target = normalizeText(stageValue);
        const stages = window.CRMStore.getStages();

        return (
            stages.find((s) => normalizeText(s.key) === target) ||
            stages.find((s) => normalizeText(s.title) === target) ||
            stages.find((s) => normalizeText(s.title).includes(target) || target.includes(normalizeText(s.key))) ||
            null
        );
    }

    function formatTag(tag) {
        const clean = String(tag || '').trim();
        if (!clean) return '';
        return clean.startsWith('#') ? clean : `#${clean}`;
    }

    function resolveTeamMember(ownerName) {
        if (!ownerName || !window.CRMStore || typeof window.CRMStore.getMembers !== 'function') {
            return null;
        }
        const target = normalizeText(ownerName);
        if (!target) return null;
        const members = window.CRMStore.getMembers();
        return (
            members.find((m) => m && normalizeText(m.name) === target) ||
            members.find((m) => m && normalizeText(m.email) === target) ||
            null
        );
    }

    function applyProposedAction(msgId) {
        const msg = messages.find((m) => m.id === msgId);
        if (!msg || !msg.proposedAction || msg.actionStatus !== 'pending') return;

        const action = msg.proposedAction;
        if (!window.CRMStore || typeof window.CRMStore.updateRecord !== 'function') {
            notify('CRMStore no está disponible en esta página.', 'error');
            return;
        }

        const existing = window.CRMStore.getRecordById(action.leadId);
        if (!existing) {
            notify(`No se encontró el prospecto "${action.leadName || action.leadId}" en el CRM.`, 'error');
            return;
        }

        const changes = action.changes && typeof action.changes === 'object' ? action.changes : {};

        // Blindaje de permisos por rol
        const needsLeadEdit = Boolean(
            changes.stage
            || (Array.isArray(changes.addTags) && changes.addTags.length)
            || (Array.isArray(changes.removeTags) && changes.removeTags.length)
            || (changes.value !== undefined && changes.value !== null)
            || changes.addTask
            || changes.resolveHandoff === true
            || changes.ownerName
        );
        const needsBotToggle = typeof changes.aiPaused === 'boolean';

        if (needsLeadEdit && !hasPerm('view_leads')) {
            notify('No tienes permiso para modificar prospectos.', 'warning');
            return;
        }
        if (needsBotToggle && !hasPerm('toggle_bot_lead')) {
            notify('No tienes permiso para pausar o reactivar el Asistente IA.', 'warning');
            return;
        }

        const matchedStage = changes.stage ? resolveStageMatch(changes.stage) : null;
        if (changes.stage && !matchedStage) {
            notify(`La etapa "${changes.stage}" no coincide con ninguna etapa del embudo.`, 'warning');
            return;
        }

        let matchedMember = null;
        if (changes.ownerName) {
            matchedMember = resolveTeamMember(changes.ownerName);
            if (!matchedMember) {
                notify(`No se encontró al miembro "${changes.ownerName}" en el equipo. No se aplicaron cambios.`, 'warning');
                return;
            }
        }

        let validatedValue = null;
        if (changes.value !== undefined && changes.value !== null && changes.value !== '') {
            const numVal = Number(changes.value);
            if (!Number.isFinite(numVal) || numVal < 0) {
                notify('El valor estimado debe ser un número mayor o igual a 0.', 'warning');
                return;
            }
            validatedValue = Math.round(numVal * 100) / 100;
        }

        // Snapshot únicamente de los valores previos de los campos que se van a modificar
        const undoSnapshot = {};
        if (matchedStage && existing.stageKey !== matchedStage.key) {
            undoSnapshot.stageKey = existing.stageKey || 'entrantes';
            undoSnapshot.segment = existing.segment || 'prospecto';
            if (matchedStage.key === 'ganado') {
                undoSnapshot.score = existing.score;
                undoSnapshot.hot = Boolean(existing.hot);
                undoSnapshot.tags = Array.isArray(existing.tags) ? existing.tags.slice() : [];
            }
        }
        if (
            (Array.isArray(changes.addTags) && changes.addTags.length)
            || (Array.isArray(changes.removeTags) && changes.removeTags.length)
        ) {
            undoSnapshot.tags = Array.isArray(existing.tags) ? existing.tags.slice() : [];
        }
        if (typeof changes.aiPaused === 'boolean') {
            undoSnapshot.aiPaused = Boolean(existing.aiPaused);
            undoSnapshot.aiPausedAt = existing.aiPausedAt != null ? existing.aiPausedAt : null;
            if (changes.aiPaused === false) {
                undoSnapshot.handoffStatus = existing.handoffStatus != null ? String(existing.handoffStatus) : '';
            }
        }
        if (validatedValue !== null) {
            undoSnapshot.value = parseFloat(existing.value) || 0;
        }
        let createdTaskInfo = null;
        if (changes.addTask) {
            const taskText = typeof changes.addTask === 'string'
                ? changes.addTask.trim()
                : String((changes.addTask.text || changes.addTask.title) || '').trim();
            const taskPriority = typeof changes.addTask === 'object' && String(changes.addTask.priority || '').toLowerCase() === 'high'
                ? 'high'
                : 'normal';
            if (taskText) {
                createdTaskInfo = {
                    id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    text: taskText.slice(0, 200),
                    priority: taskPriority
                };
                undoSnapshot.createdTask = {
                    id: createdTaskInfo.id,
                    text: createdTaskInfo.text
                };
            }
        }
        if (changes.resolveHandoff === true) {
            undoSnapshot.handoffStatus = existing.handoffStatus != null ? String(existing.handoffStatus) : '';
        }
        if (matchedMember) {
            undoSnapshot.ownerUid = existing.ownerUid ? String(existing.ownerUid) : null;
            undoSnapshot.ownerName = existing.ownerName ? String(existing.ownerName) : '';
            undoSnapshot.owner = existing.owner ? String(existing.owner) : '';
        }

        const updated = window.CRMStore.updateRecord(existing.id, (rec) => {
            if (!Array.isArray(rec.tags)) rec.tags = [];
            if (!Array.isArray(rec.history)) rec.history = [];
            if (!Array.isArray(rec.tasks)) rec.tasks = [];

            const u = window.CRMUser || {};
            const authorUid = u.uid ? String(u.uid) : null;
            const authorName = (u.name && String(u.name).trim())
                || (u.email ? String(u.email).split('@')[0] : '')
                || 'Asesor';

            if (matchedStage && rec.stageKey !== matchedStage.key) {
                const oldTitle = window.CRMStore.getStageTitle(rec.stageKey);
                rec.stageKey = matchedStage.key;
                rec.segment = matchedStage.key === 'ganado' ? 'cliente' : 'prospecto';
                if (matchedStage.key === 'ganado') {
                    rec.score = 100;
                    rec.hot = true;
                    if (!rec.tags.includes('#Pagado')) rec.tags.push('#Pagado');
                }
                rec.history.push({
                    id: `hist-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    type: 'system',
                    text: `🤖 Asistente IA movió de "${oldTitle}" a "${matchedStage.title}"`,
                    time: nowHHMM(),
                    createdAt: Date.now(),
                    authorUid,
                    authorName
                });
            }

            if (Array.isArray(changes.addTags) && changes.addTags.length) {
                changes.addTags.forEach((rawTag) => {
                    const tag = formatTag(rawTag);
                    if (!tag) return;
                    const exists = rec.tags.some((t) => normalizeText(t) === normalizeText(tag));
                    if (!exists) rec.tags.push(tag);
                });
            }

            if (Array.isArray(changes.removeTags) && changes.removeTags.length) {
                const toRemove = new Set(
                    changes.removeTags.flatMap((rawTag) => {
                        const clean = String(rawTag || '').trim();
                        if (!clean) return [];
                        const stripped = clean.replace(/^#/, '');
                        return [normalizeText(clean), normalizeText(stripped), normalizeText(`#${stripped}`)];
                    })
                );
                rec.tags = rec.tags.filter((t) => !toRemove.has(normalizeText(t)));
            }

            if (typeof changes.aiPaused === 'boolean') {
                rec.aiPaused = changes.aiPaused;
                if (changes.aiPaused) {
                    rec.aiPausedAt = Date.now();
                } else {
                    rec.handoffStatus = 'resolved';
                }
            }

            if (validatedValue !== null) {
                rec.value = validatedValue;
            }

            if (createdTaskInfo) {
                rec.tasks.push({
                    id: createdTaskInfo.id,
                    text: createdTaskInfo.text,
                    done: false,
                    leadId: String(rec.id),
                    priority: createdTaskInfo.priority,
                    createdAt: Date.now(),
                    authorUid,
                    authorName
                });
            }

            if (changes.resolveHandoff === true) {
                rec.handoffStatus = 'resolved';
            }

            if (matchedMember) {
                const resolvedName = String(matchedMember.name || matchedMember.email || matchedMember.uid).trim();
                rec.ownerUid = String(matchedMember.uid);
                rec.ownerName = resolvedName;
                rec.owner = resolvedName;
                rec.history.push({
                    id: `hist-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    type: 'system',
                    text: `👤 Responsable asignado vía Asistente IA: ${resolvedName}`,
                    time: nowHHMM(),
                    createdAt: Date.now(),
                    authorUid,
                    authorName
                });
            }

            rec.history.push({
                id: `hist-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                type: 'system',
                text: `✦ Cambio confirmado vía Asistente IA: ${action.summary || 'Actualización de prospecto'}`,
                time: nowHHMM(),
                createdAt: Date.now(),
                authorUid,
                authorName
            });

            return rec;
        });

        if (!updated) {
            notify('No se pudo actualizar el prospecto en Firestore.', 'error');
            return;
        }

        msg.undoSnapshot = undoSnapshot;
        msg.actionStatus = 'applied';
        msg.appliedAt = Date.now();
        renderMessages();
        saveMessagesToFirestore();
        notify('Cambio aplicado correctamente.', 'success');
    }

    function undoProposedAction(msgId) {
        const msg = messages.find((m) => m.id === msgId);
        if (!msg || !msg.proposedAction || msg.actionStatus !== 'applied' || !msg.undoSnapshot) return;

        const action = msg.proposedAction;
        const changes = action.changes && typeof action.changes === 'object' ? action.changes : {};
        const snap = msg.undoSnapshot;

        // Revalidar permisos por rol antes de revertir
        const needsLeadEdit = Boolean(
            Object.prototype.hasOwnProperty.call(snap, 'stageKey')
            || Object.prototype.hasOwnProperty.call(snap, 'tags')
            || Object.prototype.hasOwnProperty.call(snap, 'value')
            || Object.prototype.hasOwnProperty.call(snap, 'createdTask')
            || Object.prototype.hasOwnProperty.call(snap, 'handoffStatus')
            || Object.prototype.hasOwnProperty.call(snap, 'ownerUid')
            || changes.stage
            || changes.value !== undefined
            || changes.addTask
            || changes.resolveHandoff === true
            || changes.ownerName
        );
        const needsBotToggle = Object.prototype.hasOwnProperty.call(snap, 'aiPaused')
            || typeof changes.aiPaused === 'boolean';

        if (needsLeadEdit && !hasPerm('view_leads')) {
            notify('No tienes permiso para deshacer cambios en prospectos.', 'warning');
            return;
        }
        if (needsBotToggle && !hasPerm('toggle_bot_lead')) {
            notify('No tienes permiso para revertir el estado del Asistente IA.', 'warning');
            return;
        }

        if (!window.CRMStore || typeof window.CRMStore.updateRecord !== 'function') {
            notify('CRMStore no está disponible en esta página.', 'error');
            return;
        }

        const existing = window.CRMStore.getRecordById(action.leadId);
        if (!existing) {
            notify(`No se encontró el prospecto "${action.leadName || action.leadId}" para deshacer el cambio.`, 'error');
            return;
        }

        // Revertir únicamente los campos guardados en el snapshot (diff parcial en Firestore)
        const reverted = window.CRMStore.updateRecord(existing.id, (rec) => {
            if (!Array.isArray(rec.history)) rec.history = [];

            const u = window.CRMUser || {};
            const authorUid = u.uid ? String(u.uid) : null;
            const authorName = (u.name && String(u.name).trim())
                || (u.email ? String(u.email).split('@')[0] : '')
                || 'Asesor';

            if (Object.prototype.hasOwnProperty.call(snap, 'stageKey')) {
                rec.stageKey = snap.stageKey;
            }
            if (Object.prototype.hasOwnProperty.call(snap, 'segment')) {
                rec.segment = snap.segment;
            }
            if (Object.prototype.hasOwnProperty.call(snap, 'score')) {
                rec.score = snap.score;
            }
            if (Object.prototype.hasOwnProperty.call(snap, 'hot')) {
                rec.hot = snap.hot;
            }
            if (Object.prototype.hasOwnProperty.call(snap, 'tags')) {
                rec.tags = Array.isArray(snap.tags) ? snap.tags.slice() : [];
            }
            if (Object.prototype.hasOwnProperty.call(snap, 'aiPaused')) {
                rec.aiPaused = Boolean(snap.aiPaused);
            }
            if (Object.prototype.hasOwnProperty.call(snap, 'aiPausedAt')) {
                rec.aiPausedAt = snap.aiPausedAt;
            }
            if (Object.prototype.hasOwnProperty.call(snap, 'handoffStatus')) {
                rec.handoffStatus = snap.handoffStatus;
            }
            if (Object.prototype.hasOwnProperty.call(snap, 'value')) {
                rec.value = snap.value;
            }
            if (Object.prototype.hasOwnProperty.call(snap, 'ownerUid')) {
                rec.ownerUid = snap.ownerUid;
                rec.ownerName = snap.ownerName || '';
                rec.owner = snap.owner || '';
            }
            if (snap.createdTask && Array.isArray(rec.tasks)) {
                const targetId = snap.createdTask.id ? String(snap.createdTask.id) : '';
                const targetText = snap.createdTask.text ? String(snap.createdTask.text) : '';
                let removed = false;
                rec.tasks = rec.tasks.filter((t) => {
                    if (removed) return true;
                    if (t && typeof t === 'object' && targetId && String(t.id) === targetId) {
                        removed = true;
                        return false;
                    }
                    if (!targetId && targetText) {
                        const txt = typeof t === 'string' ? t : (t && t.text);
                        if (txt === targetText) {
                            removed = true;
                            return false;
                        }
                    }
                    return true;
                });
            }

            rec.history.push({
                id: `hist-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                type: 'system',
                text: `↺ Cambio deshecho vía Asistente IA: ${action.summary || 'Actualización de prospecto'}`,
                time: nowHHMM(),
                createdAt: Date.now(),
                authorUid,
                authorName
            });

            return rec;
        });

        if (!reverted) {
            notify('No se pudo deshacer el cambio en Firestore.', 'error');
            return;
        }

        msg.actionStatus = 'undone';
        msg.undoneAt = Date.now();
        renderMessages();
        saveMessagesToFirestore();
        notify('Cambio deshecho correctamente.', 'info');
    }

    function cancelProposedAction(msgId) {
        const msg = messages.find((m) => m.id === msgId);
        if (!msg || !msg.proposedAction || msg.actionStatus !== 'pending') return;

        msg.actionStatus = 'cancelled';
        renderMessages();
        saveMessagesToFirestore();
        notify('Propuesta de cambio cancelada.', 'info');
    }

    // =================================================================
    // 4. ENVÍO DE MENSAJE AL COPILOTO
    // =================================================================
    async function handleSend(customText) {
        if (isSending) return;
        const text = String(customText != null ? customText : (inputEl ? inputEl.value : '')).trim();
        if (!text) return;

        if (!window.firebaseAuth) {
            notify('El servicio de IA no está disponible en esta página.', 'error');
            return;
        }

        const recentHistory = buildRecentHistory();

        const userMsg = {
            id: makeMsgId(),
            role: 'user',
            text,
            time: nowHHMM(),
            createdAt: Date.now(),
            proposedAction: null,
            actionStatus: null
        };

        messages.push(userMsg);
        if (inputEl) {
            inputEl.value = '';
            inputEl.style.height = 'auto';
        }

        isSending = true;
        updateComposerState();
        renderMessages();
        saveMessagesToFirestore();

        try {
            const u = window.CRMUser || {};
            const rawRole = u.role || 'admin';
            let roleLabel = rawRole;
            if (window.CRMStore && typeof window.CRMStore.getRoleById === 'function') {
                const roleObj = window.CRMStore.getRoleById(rawRole);
                if (roleObj && roleObj.name) {
                    roleLabel = roleObj.name;
                }
            }
            const currentUser = {
                name: String(u.name || u.email || 'Usuario').trim(),
                email: String(u.email || '').trim(),
                role: String(roleLabel || rawRole).trim(),
                isOwner: Boolean(u.uid && u.workspaceId && String(u.uid) === String(u.workspaceId))
            };

            const leadsCompact = buildCompactLeads();

            const data = await callCopilotEndpoint({
                message: text,
                history: recentHistory,
                knowledgeBase: getTrimmedKnowledgeBase(),
                leadsCompact,
                stages: buildStagesContext(),
                currentUser
            });

            const proposedAction = data && data.proposedAction ? data.proposedAction : null;
            const botMsg = {
                id: makeMsgId(),
                role: 'assistant',
                text: data && data.reply ? String(data.reply) : 'Listo.',
                time: nowHHMM(),
                createdAt: Date.now(),
                proposedAction,
                actionStatus: proposedAction ? 'pending' : null
            };

            messages.push(botMsg);
            saveMessagesToFirestore();
        } catch (err) {
            const errMsg = {
                id: makeMsgId(),
                role: 'assistant',
                text: err && err.message ? `No pude procesar tu solicitud: ${err.message}` : 'Error al consultar el Asistente IA.',
                time: nowHHMM(),
                createdAt: Date.now(),
                proposedAction: null,
                actionStatus: null
            };
            messages.push(errMsg);
            saveMessagesToFirestore();
        } finally {
            isSending = false;
            updateComposerState();
            renderMessages();
        }
    }

    async function handleClearHistory() {
        if (!messages.length || isSending) return;
        const confirmed = window.CRMUI && typeof window.CRMUI.confirm === 'function'
            ? await window.CRMUI.confirm({
                title: '¿Iniciar nueva conversación?',
                message: 'Se limpiará tu historial actual con el Asistente IA para comenzar una conversación nueva.',
                confirmText: 'Nueva conversación',
                cancelText: 'Cancelar'
            })
            : true;
        if (!confirmed) return;

        messages = [];
        renderMessages();
        saveMessagesToFirestore();
        if (inputEl) inputEl.focus();
    }

    // =================================================================
    // 5. RENDERIZADO DEL WIDGET Y TARJETAS DE CONFIRMACIÓN
    // =================================================================
    function updateNewChatButtonState() {
        if (newChatBtn) {
            newChatBtn.disabled = !messages.length || isSending;
        }
    }

    function updateComposerState() {
        if (inputEl) inputEl.disabled = isSending;
        if (sendBtn) {
            sendBtn.disabled = isSending;
            sendBtn.textContent = isSending ? '...' : 'Enviar';
        }
        updateNewChatButtonState();
    }

    function buildActionCard(msg) {
        const action = msg.proposedAction;
        const status = msg.actionStatus || 'pending';

        const card = document.createElement('div');
        card.className = 'copilot-action-card';
        if (status === 'applied') card.classList.add('is-applied');
        if (status === 'cancelled') card.classList.add('is-cancelled');
        if (status === 'undone') card.classList.add('is-undone');

        const head = document.createElement('div');
        head.className = 'copilot-action-head';

        const label = document.createElement('span');
        label.className = 'copilot-action-label';
        label.textContent = status === 'applied'
            ? 'Cambio aplicado'
            : status === 'undone'
                ? 'Cambio deshecho'
                : status === 'cancelled'
                    ? 'Cambio cancelado'
                    : 'Propuesta de cambio';
        head.appendChild(label);
        card.appendChild(head);

        if (action.leadName) {
            const leadEl = document.createElement('div');
            leadEl.className = 'copilot-action-lead';
            leadEl.textContent = `Prospecto: ${action.leadName}`;
            card.appendChild(leadEl);
        }

        const summaryEl = document.createElement('div');
        summaryEl.className = 'copilot-action-summary';
        summaryEl.textContent = action.summary || 'Actualizar registro del prospecto en el CRM.';
        card.appendChild(summaryEl);

        if (status === 'applied') {
            const footerRow = document.createElement('div');
            footerRow.className = 'copilot-action-footer';

            const statusBadge = document.createElement('div');
            statusBadge.className = 'copilot-action-status applied';
            statusBadge.textContent = '✔ Cambio aplicado';
            footerRow.appendChild(statusBadge);

            if (msg.undoSnapshot) {
                const undoBtn = document.createElement('button');
                undoBtn.type = 'button';
                undoBtn.className = 'copilot-btn-undo';
                undoBtn.textContent = '↺ Deshacer';
                undoBtn.title = 'Revertir únicamente los campos modificados por esta acción';
                undoBtn.addEventListener('click', () => {
                    undoBtn.disabled = true;
                    undoProposedAction(msg.id);
                });
                footerRow.appendChild(undoBtn);
            }

            card.appendChild(footerRow);
        } else if (status === 'undone') {
            const statusBadge = document.createElement('div');
            statusBadge.className = 'copilot-action-status undone';
            statusBadge.textContent = '↺ Cambio deshecho';
            card.appendChild(statusBadge);
        } else if (status === 'cancelled') {
            const statusBadge = document.createElement('div');
            statusBadge.className = 'copilot-action-status cancelled';
            statusBadge.textContent = '✖ Cancelado';
            card.appendChild(statusBadge);
        } else {
            const btnRow = document.createElement('div');
            btnRow.className = 'copilot-action-buttons';

            const confirmBtn = document.createElement('button');
            confirmBtn.type = 'button';
            confirmBtn.className = 'copilot-btn-confirm';
            confirmBtn.textContent = 'Confirmar cambio';
            confirmBtn.addEventListener('click', () => applyProposedAction(msg.id));

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'copilot-btn-cancel';
            cancelBtn.textContent = 'Cancelar';
            cancelBtn.addEventListener('click', () => cancelProposedAction(msg.id));

            btnRow.append(confirmBtn, cancelBtn);
            card.appendChild(btnRow);
        }

        return card;
    }

    function renderMessages() {
        updateNewChatButtonState();
        if (!messagesEl) return;
        messagesEl.replaceChildren();

        if (!messages.length && !isSending) {
            const empty = document.createElement('div');
            empty.className = 'copilot-empty';

            const title = document.createElement('strong');
            title.textContent = '✦ Asistente IA del CRM';

            const desc = document.createElement('p');
            desc.textContent = 'Pregúntame sobre tus prospectos y embudos, o pídeme cambios con confirmación humana.';

            const suggestions = document.createElement('div');
            suggestions.className = 'copilot-suggestions';

            const prompts = [
                '¿Quién está esperando asesor?',
                'Resumen de ventas en proceso',
                '¿Qué tareas pendientes hay?'
            ];

            prompts.forEach((p) => {
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'copilot-suggestion-chip';
                chip.textContent = p;
                chip.addEventListener('click', () => handleSend(p));
                suggestions.appendChild(chip);
            });

            empty.append(title, desc, suggestions);
            messagesEl.appendChild(empty);
            return;
        }

        messages.forEach((msg) => {
            const wrapper = document.createElement('div');
            wrapper.className = `copilot-msg ${msg.role === 'user' ? 'user' : 'assistant'}`;

            const bubble = document.createElement('div');
            bubble.className = 'copilot-bubble';
            bubble.textContent = msg.text || '';
            wrapper.appendChild(bubble);

            if (msg.role === 'assistant' && msg.proposedAction) {
                wrapper.appendChild(buildActionCard(msg));
            }

            if (msg.time) {
                const timeEl = document.createElement('span');
                timeEl.className = 'copilot-msg-time';
                timeEl.textContent = msg.time;
                wrapper.appendChild(timeEl);
            }

            messagesEl.appendChild(wrapper);
        });

        if (isSending) {
            const typing = document.createElement('div');
            typing.className = 'copilot-typing';
            typing.textContent = 'Analizando tu CRM...';
            messagesEl.appendChild(typing);
        }

        messagesEl.scrollTop = messagesEl.scrollHeight;
    }

    function setOpen(nextOpen) {
        isOpen = Boolean(nextOpen);
        if (panelEl) panelEl.hidden = !isOpen;
        if (fabBtn) {
            fabBtn.classList.toggle('is-open', isOpen);
            fabBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        }
        try {
            sessionStorage.setItem(OPEN_STATE_KEY, isOpen ? '1' : '0');
        } catch (e) { /* ignore */ }

        if (isOpen) {
            attachWorkspaceHistory();
            renderMessages();
            if (inputEl) setTimeout(() => inputEl.focus(), 50);
        }
    }

    function mountWidget() {
        if (document.getElementById('crm-copilot-fab')) return;

        // Botón integrado en el grupo INTELIGENCIA de la barra lateral (o respaldo)
        const aiGroup = document.querySelector('.left-rail .rail-group[data-rail-group="inteligencia"]');
        const railBottom = document.querySelector('.left-rail .rail-bottom') || document.querySelector('.rail-bottom');
        const mountTarget = aiGroup || railBottom;

        fabBtn = document.createElement('button');
        fabBtn.type = 'button';
        fabBtn.id = 'crm-copilot-fab';
        fabBtn.className = mountTarget ? 'copilot-fab copilot-rail-btn' : 'copilot-fab copilot-fab-floating';
        fabBtn.title = 'Asistente IA';
        fabBtn.setAttribute('aria-label', 'Abrir Asistente IA');
        fabBtn.setAttribute('aria-expanded', 'false');

        const fabIcon = document.createElement('span');
        fabIcon.className = 'copilot-fab-icon';
        fabIcon.textContent = '✦';

        const fabText = document.createElement('span');
        fabText.className = mountTarget ? 'rail-label copilot-fab-label' : 'copilot-fab-label';
        fabText.textContent = 'Asistente IA';

        fabBtn.append(fabIcon, fabText);
        fabBtn.addEventListener('click', () => setOpen(!isOpen));

        // Panel flotante
        panelEl = document.createElement('section');
        panelEl.id = 'crm-copilot-panel';
        panelEl.className = 'copilot-panel';
        panelEl.hidden = true;
        panelEl.setAttribute('aria-label', 'Asistente IA del CRM');

        // Header
        const header = document.createElement('header');
        header.className = 'copilot-header';

        const headerInfo = document.createElement('div');
        headerInfo.className = 'copilot-header-info';

        const avatar = document.createElement('div');
        avatar.className = 'copilot-avatar';
        avatar.textContent = '✦';

        const titleWrap = document.createElement('div');
        const title = document.createElement('h3');
        title.className = 'copilot-title';
        title.textContent = 'Asistente IA';

        const subtitle = document.createElement('span');
        subtitle.className = 'copilot-subtitle';
        subtitle.textContent = 'Consultas y comandos con confirmación';

        titleWrap.append(title, subtitle);
        headerInfo.append(avatar, titleWrap);

        const headerActions = document.createElement('div');
        headerActions.className = 'copilot-header-actions';

        newChatBtn = document.createElement('button');
        newChatBtn.type = 'button';
        newChatBtn.className = 'copilot-new-chat-btn';
        newChatBtn.title = 'Iniciar nueva conversación';
        newChatBtn.setAttribute('aria-label', 'Nueva conversación');
        newChatBtn.textContent = '+ Nueva';
        newChatBtn.disabled = true;
        newChatBtn.addEventListener('click', handleClearHistory);

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'copilot-icon-btn';
        closeBtn.title = 'Cerrar asistente';
        closeBtn.setAttribute('aria-label', 'Cerrar asistente');
        closeBtn.textContent = '✕';
        closeBtn.addEventListener('click', () => setOpen(false));

        headerActions.append(newChatBtn, closeBtn);
        header.append(headerInfo, headerActions);

        // Lista de mensajes
        messagesEl = document.createElement('div');
        messagesEl.className = 'copilot-messages';
        messagesEl.setAttribute('aria-live', 'polite');

        // Composer
        const composer = document.createElement('form');
        composer.className = 'copilot-composer';
        composer.addEventListener('submit', (e) => {
            e.preventDefault();
            handleSend();
        });

        inputEl = document.createElement('textarea');
        inputEl.className = 'copilot-input';
        inputEl.rows = 1;
        inputEl.placeholder = 'Pregunta o pide un cambio (ej. "Mueve a Carlos a Propuesta")...';
        inputEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSend();
            }
        });
        inputEl.addEventListener('input', () => {
            inputEl.style.height = 'auto';
            inputEl.style.height = `${Math.min(inputEl.scrollHeight, 96)}px`;
        });

        sendBtn = document.createElement('button');
        sendBtn.type = 'submit';
        sendBtn.className = 'copilot-send-btn';
        sendBtn.textContent = 'Enviar';

        composer.append(inputEl, sendBtn);
        panelEl.append(header, messagesEl, composer);

        if (aiGroup) {
            aiGroup.appendChild(fabBtn);
            document.body.appendChild(panelEl);
        } else if (railBottom) {
            railBottom.insertBefore(fabBtn, railBottom.firstChild);
            document.body.appendChild(panelEl);
        } else {
            document.body.append(fabBtn, panelEl);
        }

        // Restaurar estado abierto si el usuario navegó entre páginas
        let wasOpen = false;
        try {
            wasOpen = sessionStorage.getItem(OPEN_STATE_KEY) === '1';
        } catch (e) { /* ignore */ }
        if (wasOpen) {
            setOpen(true);
        } else {
            renderMessages();
        }
    }

    // =================================================================
    // 6. INICIALIZACIÓN Y PERMISO use_copilot
    // =================================================================
    function canUseCopilot() {
        if (window.CRMStore && typeof window.CRMStore.hasPermission === 'function') {
            return window.CRMStore.hasPermission('use_copilot');
        }
        return true;
    }

    function syncCopilotPermissionUI() {
        const allowed = canUseCopilot();
        if (fabBtn) {
            fabBtn.hidden = !allowed;
            fabBtn.style.display = allowed ? '' : 'none';
        }
        if (!allowed && panelEl) {
            setOpen(false);
        }
        if (window.CRMNav && typeof window.CRMNav.refreshPermissions === 'function') {
            window.CRMNav.refreshPermissions();
        }
    }

    document.addEventListener('DOMContentLoaded', () => {
        mountWidget();
        syncCopilotPermissionUI();
        if (window.CRMStore && typeof window.CRMStore.isReady === 'function' && window.CRMStore.isReady()) {
            attachWorkspaceHistory();
        }
    });

    window.addEventListener('crm:ready', () => {
        syncCopilotPermissionUI();
        attachWorkspaceHistory();
    });
    window.addEventListener('crm:auth-ready', () => {
        syncCopilotPermissionUI();
        attachWorkspaceHistory();
    });
    window.addEventListener('crm:roles-updated', syncCopilotPermissionUI);
    window.addEventListener('crm:updated', () => {
        if (!activeSessionKey) attachWorkspaceHistory();
    });

    window.CRMCopilot = {
        open() {
            if (!canUseCopilot()) return false;
            if (!panelEl) mountWidget();
            setOpen(true);
            return true;
        },
        ask(promptText) {
            if (!canUseCopilot()) return false;
            if (!panelEl) mountWidget();
            setOpen(true);
            if (!isSending) {
                handleSend(promptText);
            }
            return true;
        }
    };

    window.addEventListener('beforeunload', detachHistoryListener);
})();
