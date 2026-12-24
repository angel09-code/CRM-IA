document.addEventListener('DOMContentLoaded', () => {
    if (!window.CRMStore) {
        console.error('CRMStore no está cargado. Revisa chats.html');
        return;
    }
    if (!window.CRMUI) {
        console.error('CRMUI no está cargado. Agrega <script src="crmUI.js"></script> en chats.html');
        return;
    }

    // FASE E: alias para sanitización
    const escapeHTML = CRMUI.escapeHTML;

    let activeRecordId = null;
    const initialLeadIdParam = new URLSearchParams(window.location.search).get('leadId');
    let pendingUrlLeadId = initialLeadIdParam ? String(initialLeadIdParam).trim() : null;
    let currentChannelFilter = 'all';
    let currentOwnerFilter = 'all';
    let chatMode = 'reply';

    // Presencia en tiempo real
    const PRESENCE_HEARTBEAT_MS = 20000;
    const PRESENCE_TYPING_IDLE_MS = 3000;
    const PRESENCE_STALE_MS = 45000;
    const PRESENCE_SWEEP_MS = 10000;

    let presenceLeadId = null;
    let presenceHeartbeatTimer = null;
    let presenceSweepTimer = null;
    let presenceTypingTimer = null;
    let presenceIsTyping = false;
    let presenceUnsubscribe = null;
    let presenceEntries = [];

    const conversationsList = document.getElementById('conversations-list');
    const messagesViewport = document.getElementById('messages-viewport');
    const suggestReplyBtn = document.getElementById('btn-ai-suggest-reply');
    const messageInput = document.getElementById('chat-message-input');
    const sendBtn = document.getElementById('btn-send-chat');
    const whatsappBtn = document.getElementById('btn-send-whatsapp');
    const searchInput = document.getElementById('chat-search-input');
    const filterChips = document.querySelectorAll('#channel-filters .filter-chip');
    const ownerFilterChips = document.querySelectorAll('#owner-filters .filter-chip');
    const ctxOwnerSelect = document.getElementById('ctx-owner-select');
    const refreshSummaryBtn = document.getElementById('btn-refresh-ai-summary');
    const autofillLeadBtn = document.getElementById('btn-ai-autofill-lead');
    const autopilotToggle = document.getElementById('thread-ai-autopilot');
    const attachTemplateBtn = document.getElementById('btn-attach-template');
    const templatesPopover = document.getElementById('templates-popover');
    const templatesPopoverList = document.getElementById('templates-popover-list');
    const ctxContactChannelLabel = document.getElementById('ctx-contact-channel-label');
    const ctxPhoneInput = document.getElementById('ctx-phone');
    const ctxExtraPhoneField = document.getElementById('ctx-extra-phone-field');
    const ctxExtraPhoneInput = document.getElementById('ctx-extra-phone');

    const COMPOSER_MAX_HEIGHT = 160;

    function getUnreadCount(rec) {
        if (!rec) return 0;
        return Math.max(Number(rec.unread) || 0, Number(rec.unreadCount) || 0);
    }

    function getLastRealMessageTs(rec) {
        if (!rec) return 0;
        const realMsgs = Array.isArray(rec.messages)
            ? rec.messages.filter((m) => m && !m.isInternal && m.type !== 'note')
            : [];
        const lastRealMsg = realMsgs.length > 0 ? realMsgs[realMsgs.length - 1] : null;
        return Math.max(
            Number(rec.lastMessageAt) || 0,
            Number(rec.lastClientMessageAt) || 0,
            Number(rec.lastBotMessageAt) || 0,
            Number(lastRealMsg && lastRealMsg.createdAt) || 0,
            Number(rec.createdAt) || 0
        );
    }

    function normalizeChannelKey(channel) {
        const raw = String(channel || '').trim().toLowerCase();
        if (raw === 'telegram') return 'telegram';
        if (raw === 'instagram') return 'instagram';
        if (raw === 'facebook' || raw === 'messenger') return 'facebook';
        if (raw === 'tiktok') return 'tiktok';
        return 'whatsapp';
    }

    function cleanTelegramUsername(raw) {
        return String(raw || '').trim().replace(/^@+/, '');
    }

    function updateExternalChannelButton(rec) {
        if (!whatsappBtn) return;
        const canReply = hasPerm('reply_chats');
        whatsappBtn.classList.remove(
            'channel-whatsapp',
            'channel-telegram',
            'channel-instagram',
            'channel-facebook',
            'channel-tiktok'
        );

        if (!rec) {
            whatsappBtn.textContent = '💬 WhatsApp ↗';
            whatsappBtn.title = 'Selecciona una conversación';
            whatsappBtn.classList.add('channel-whatsapp');
            whatsappBtn.disabled = true;
            return;
        }

        const key = normalizeChannelKey(rec.channel);
        if (key === 'telegram') {
            const tgUser = cleanTelegramUsername(rec.telegramUsername);
            whatsappBtn.textContent = '✈️ Telegram ↗';
            whatsappBtn.classList.add('channel-telegram');
            if (!tgUser) {
                whatsappBtn.disabled = true;
                whatsappBtn.title = 'El cliente no tiene @usuario público en Telegram';
            } else {
                whatsappBtn.disabled = !canReply;
                whatsappBtn.title = `Abrir chat con @${tgUser} en Telegram`;
            }
            return;
        }

        if (key === 'instagram') {
            whatsappBtn.textContent = '📸 Instagram ↗';
            whatsappBtn.classList.add('channel-instagram');
            whatsappBtn.title = 'Abrir conversación en Instagram';
            whatsappBtn.disabled = !canReply;
            return;
        }

        if (key === 'facebook') {
            whatsappBtn.textContent = '📘 Facebook ↗';
            whatsappBtn.classList.add('channel-facebook');
            whatsappBtn.title = 'Abrir conversación en Facebook';
            whatsappBtn.disabled = !canReply;
            return;
        }

        if (key === 'tiktok') {
            whatsappBtn.textContent = '🎵 TikTok ↗';
            whatsappBtn.classList.add('channel-tiktok');
            whatsappBtn.title = 'Abrir mensajes en TikTok';
            whatsappBtn.disabled = !canReply;
            return;
        }

        whatsappBtn.textContent = '💬 WhatsApp ↗';
        whatsappBtn.classList.add('channel-whatsapp');
        whatsappBtn.title = 'Abrir y enviar por WhatsApp';
        whatsappBtn.disabled = !canReply;
    }

    function updateChannelContactFields(rec) {
        if (!ctxPhoneInput) return;
        if (!rec) {
            if (ctxContactChannelLabel) ctxContactChannelLabel.textContent = 'Teléfono de WhatsApp';
            ctxPhoneInput.value = '';
            if (ctxExtraPhoneField) ctxExtraPhoneField.hidden = true;
            if (ctxExtraPhoneInput) ctxExtraPhoneInput.value = '';
            return;
        }

        const key = normalizeChannelKey(rec.channel);
        const savedPhone = String(rec.phone || '').trim();

        if (key === 'telegram') {
            const tgUser = cleanTelegramUsername(rec.telegramUsername);
            const chatId = rec.telegramChatId != null ? String(rec.telegramChatId).trim() : '';
            if (ctxContactChannelLabel) ctxContactChannelLabel.textContent = 'Usuario de Telegram';
            ctxPhoneInput.value = tgUser
                ? `@${tgUser}`
                : (chatId ? `ID: ${chatId}` : 'Sin usuario');

            if (ctxExtraPhoneField && ctxExtraPhoneInput) {
                if (savedPhone) {
                    ctxExtraPhoneInput.value = savedPhone;
                    ctxExtraPhoneField.hidden = false;
                } else {
                    ctxExtraPhoneInput.value = '';
                    ctxExtraPhoneField.hidden = true;
                }
            }
            return;
        }

        const labelByChannel = {
            whatsapp: 'Teléfono de WhatsApp',
            instagram: 'Contacto de Instagram',
            facebook: 'Contacto de Facebook',
            tiktok: 'Contacto de TikTok'
        };
        if (ctxContactChannelLabel) {
            ctxContactChannelLabel.textContent = labelByChannel[key] || 'Teléfono / Contacto';
        }
        ctxPhoneInput.value = savedPhone;
        if (ctxExtraPhoneField) ctxExtraPhoneField.hidden = true;
        if (ctxExtraPhoneInput) ctxExtraPhoneInput.value = '';
    }

    function autoResizeMessageInput() {
        if (!messageInput) return;
        messageInput.style.height = 'auto';
        const nextHeight = Math.min(messageInput.scrollHeight, COMPOSER_MAX_HEIGHT);
        messageInput.style.height = `${nextHeight}px`;
        messageInput.style.overflowY = messageInput.scrollHeight > COMPOSER_MAX_HEIGHT ? 'auto' : 'hidden';
    }

    function resetMessageInputHeight() {
        if (!messageInput) return;
        messageInput.style.height = '';
        messageInput.style.overflowY = 'hidden';
    }

    function hasPerm(permKey) {
        if (window.CRMStore && typeof window.CRMStore.hasPermission === 'function') {
            return window.CRMStore.hasPermission(permKey);
        }
        return true;
    }

    function applyChatPermissions(rec) {
        const hasRec = Boolean(rec);
        const canReply = hasPerm('reply_chats');
        const canUseAI = hasPerm('use_chat_ai');
        const canToggleBot = hasPerm('toggle_bot_lead');
        const canEditLeads = hasPerm('view_leads');
        const canManageTeam = hasPerm('manage_team')
            || (window.CRMStore && typeof window.CRMStore.isAdmin === 'function' && window.CRMStore.isAdmin());

        if (messageInput) {
            messageInput.disabled = !hasRec || !canReply;
            if (!canReply) {
                messageInput.placeholder = 'No tienes permiso para responder en esta conversación.';
            }
        }
        if (sendBtn) {
            sendBtn.disabled = !hasRec || !canReply;
        }
        updateExternalChannelButton(rec);
        if (attachTemplateBtn) {
            attachTemplateBtn.disabled = !hasRec || !canReply;
        }
        const noteToggleBtn = document.getElementById('btn-toggle-chat-note');
        if (noteToggleBtn) {
            noteToggleBtn.disabled = !hasRec || !canReply;
        }

        if (refreshSummaryBtn) {
            refreshSummaryBtn.hidden = !canUseAI;
            refreshSummaryBtn.disabled = !hasRec || !canUseAI;
        }
        const suggestBtn = document.getElementById('btn-ai-suggest-reply');
        if (suggestBtn) {
            suggestBtn.hidden = !canUseAI;
            suggestBtn.disabled = !hasRec || !canUseAI;
        }

        if (autopilotToggle) {
            autopilotToggle.disabled = !hasRec || !canToggleBot;
            const labelEl = autopilotToggle.closest('.bot-switch-label');
            if (labelEl) {
                labelEl.style.opacity = (!hasRec || !canToggleBot) ? '0.6' : '';
                labelEl.style.cursor = (!hasRec || !canToggleBot) ? 'not-allowed' : '';
            }
        }

        // Permisos en ficha derecha del prospecto
        const stageSelect = document.getElementById('ctx-stage-select');
        const dealValueInput = document.getElementById('ctx-deal-value');
        const updateCtxBtn = document.getElementById('btn-update-ctx');
        const taskInputEl = document.getElementById('ctx-task-input');
        const addTaskBtn = document.getElementById('btn-add-ctx-task');
        if (stageSelect) stageSelect.disabled = !hasRec || !canEditLeads;
        if (ctxOwnerSelect) ctxOwnerSelect.disabled = !hasRec || !canEditLeads;
        if (dealValueInput) dealValueInput.disabled = !hasRec || !canEditLeads;
        if (updateCtxBtn) updateCtxBtn.disabled = !hasRec || !canEditLeads;
        if (autofillLeadBtn) {
            autofillLeadBtn.hidden = !canEditLeads;
            autofillLeadBtn.disabled = !hasRec || !canEditLeads;
        }
        if (taskInputEl) taskInputEl.disabled = !hasRec || !canEditLeads;
        if (addTaskBtn) addTaskBtn.disabled = !hasRec || !canEditLeads;
        document.querySelectorAll('#ctx-tasks-list input[type="checkbox"]').forEach((cb) => {
            cb.disabled = !hasRec || !canEditLeads;
        });

        // Ocultar enlace de gestión de plantillas si no tiene permiso manage_team
        const manageTemplatesFooter = document.querySelector('.templates-popover-footer');
        if (manageTemplatesFooter) {
            manageTemplatesFooter.hidden = !canManageTeam;
        }
    }

    const TEMPERATURE_LABELS = {
        caliente: '🔥 Caliente',
        tibio: '⚡ Tibio',
        frio: '❄️ Frío'
    };

    const channelBadgeClass = {
        whatsapp: 'wa',
        telegram: 'tg',
        instagram: 'ig',
        tiktok: 'tk',
        facebook: 'ms',
        messenger: 'ms'
    };

    const channelDisplayName = {
        whatsapp: 'WhatsApp',
        telegram: 'Telegram',
        instagram: 'Instagram',
        tiktok: 'TikTok',
        facebook: 'Facebook',
        messenger: 'Facebook'
    };

    function getChannelBadgeClass(channel) {
        return channelBadgeClass[String(channel || '').toLowerCase()] || 'wa';
    }

    function getChannelLabel(channel) {
        const raw = String(channel || '').trim();
        if (!raw) return 'CRM';
        return channelDisplayName[raw.toLowerCase()] || raw;
    }

    function formatLocalTime(createdAt, fallbackTime = '') {
        const num = Number(createdAt);
        if (Number.isFinite(num) && num > 0) {
            const d = new Date(num);
            if (!Number.isNaN(d.getTime())) {
                return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
            }
        }
        return fallbackTime ? String(fallbackTime).trim() : '';
    }

    function syncStageSelectTitle(selectEl) {
        if (!selectEl) return;
        const selected = selectEl.options && selectEl.selectedIndex >= 0
            ? selectEl.options[selectEl.selectedIndex]
            : null;
        selectEl.title = selected ? String(selected.textContent || '').trim() : '';
    }

    function formatOutgoingSignature(msg) {
        const timeStr = formatLocalTime(msg && msg.createdAt, msg && msg.time);
        const rawAuthor = msg && (msg.authorName || msg.senderName);
        let authorLabel;
        if (msg && msg.sender === 'bot') {
            authorLabel = (rawAuthor && String(rawAuthor).trim()) ? String(rawAuthor).trim() : 'Asistente IA';
        } else if (rawAuthor && String(rawAuthor).trim()) {
            authorLabel = `Respondido por ${String(rawAuthor).trim()}`;
        } else {
            authorLabel = 'Asesor';
        }
        return timeStr ? `${authorLabel} · ${timeStr}` : authorLabel;
    }

    function getLeadOwnerLabel(rec) {
        if (window.CRMStore && typeof window.CRMStore.getLeadOwnerLabel === 'function') {
            return window.CRMStore.getLeadOwnerLabel(rec);
        }
        if (!rec || !rec.ownerUid) return 'Sin asignar';
        return String(rec.ownerName || '').trim() || 'Sin asignar';
    }

    function populateOwnerSelect(selectEl, rec) {
        if (!selectEl) return;
        const members = typeof CRMStore.getMembers === 'function' ? CRMStore.getMembers() : [];
        const currentUid = rec && rec.ownerUid ? String(rec.ownerUid).trim() : '';
        const options = ['<option value="">Sin asignar</option>'];
        let hasCurrent = !currentUid;

        members.forEach((m) => {
            if (!m || !m.uid) return;
            const uid = String(m.uid);
            const label = String(m.name || m.email || uid).trim();
            if (uid === currentUid) hasCurrent = true;
            options.push(`<option value="${escapeHTML(uid)}" ${uid === currentUid ? 'selected' : ''}>${escapeHTML(label)}</option>`);
        });

        if (currentUid && !hasCurrent) {
            const fallbackLabel = String((rec && rec.ownerName) || 'Responsable').trim();
            options.push(`<option value="${escapeHTML(currentUid)}" selected>${escapeHTML(fallbackLabel)}</option>`);
        }

        selectEl.innerHTML = options.join('');
        selectEl.value = currentUid;
    }

    function getInitials(name) {
        return (name || 'CL')
            .split(' ')
            .filter(Boolean)
            .map(n => n[0])
            .join('')
            .slice(0, 2)
            .toUpperCase();
    }

    function injectInternalNoteToggle() {
        const actionsLeft = document.getElementById('composer-actions-left') || document.querySelector('.chat-composer-box');
        if (!actionsLeft || document.getElementById('btn-toggle-chat-note')) return;

        const noteBtn = document.createElement('button');
        noteBtn.type = 'button';
        noteBtn.id = 'btn-toggle-chat-note';
        noteBtn.className = 'btn-icon-tool';
        noteBtn.title = 'Alternar entre Mensaje al cliente y Nota interna privada';
        noteBtn.textContent = '📝';

        noteBtn.addEventListener('click', () => {
            chatMode = chatMode === 'reply' ? 'note' : 'reply';
            if (chatMode === 'note') {
                noteBtn.style.background = 'var(--sem-note-bg)';
                noteBtn.style.borderColor = 'var(--sem-note-border)';
                messageInput.style.background = 'var(--sem-note-bg)';
                messageInput.placeholder = 'Escribe una NOTA INTERNA (solo visible para tu equipo)...';
                sendBtn.textContent = 'Guardar Nota';
            } else {
                noteBtn.style.background = '';
                noteBtn.style.borderColor = '';
                messageInput.style.background = '';
                const rec = CRMStore.getRecordById(activeRecordId);
                messageInput.placeholder = rec ? `Escribe un mensaje para ${rec.contact}...` : 'Escribe un mensaje...';
                sendBtn.textContent = 'Enviar ➤';
            }
        });

        if (suggestReplyBtn && suggestReplyBtn.parentNode === actionsLeft) {
            actionsLeft.insertBefore(noteBtn, suggestReplyBtn);
        } else {
            actionsLeft.appendChild(noteBtn);
        }
    }

    // =====================================================================
    // 0. PRESENCIA EN TIEMPO REAL (VIENDO / ESCRIBIENDO)
    // =====================================================================
    function injectPresenceIndicator() {
        const composerBox = document.querySelector('.chat-composer-box');
        if (!composerBox || !composerBox.parentNode || document.getElementById('chat-presence-indicator')) {
            return;
        }
        const bar = document.createElement('div');
        bar.id = 'chat-presence-indicator';
        bar.className = 'chat-presence-indicator';
        bar.setAttribute('aria-live', 'polite');
        bar.hidden = true;
        composerBox.parentNode.insertBefore(bar, composerBox);
    }

    function renderPresenceIndicator() {
        const el = document.getElementById('chat-presence-indicator');
        if (!el) return;

        if (!presenceLeadId) {
            el.hidden = true;
            el.textContent = '';
            el.classList.remove('is-typing');
            return;
        }

        const myUid = window.CRMUser && window.CRMUser.uid ? String(window.CRMUser.uid) : '';
        const now = Date.now();
        const activeByUid = new Map();

        (presenceEntries || []).forEach((entry) => {
            if (!entry || !entry.uid) return;
            const uid = String(entry.uid);
            if (uid === myUid) return;
            const lastSeen = Number(entry.lastSeen || 0);
            if (!lastSeen || (now - lastSeen) > PRESENCE_STALE_MS) return;
            activeByUid.set(uid, entry);
        });

        const activeUsers = Array.from(activeByUid.values());
        const typingUsers = activeUsers.filter((u) => Boolean(u.isTyping));
        const viewingUsers = activeUsers.filter((u) => !u.isTyping);

        if (typingUsers.length > 0) {
            const names = typingUsers
                .map((u) => (u.name && String(u.name).trim()) || 'Asesor')
                .join(', ');
            el.textContent = typingUsers.length === 1
                ? `✍️ ${names} está escribiendo...`
                : `✍️ ${names} están escribiendo...`;
            el.classList.add('is-typing');
            el.hidden = false;
        } else if (viewingUsers.length > 0) {
            const names = viewingUsers
                .map((u) => (u.name && String(u.name).trim()) || 'Asesor')
                .join(', ');
            el.textContent = viewingUsers.length === 1
                ? `👀 ${names} está viendo este chat`
                : `👀 ${names} están viendo este chat`;
            el.classList.remove('is-typing');
            el.hidden = false;
        } else {
            el.hidden = true;
            el.textContent = '';
            el.classList.remove('is-typing');
        }
    }

    function setPresenceTypingState(isTyping) {
        if (!presenceLeadId) return;
        const nextState = Boolean(isTyping);
        if (presenceIsTyping === nextState) return;
        presenceIsTyping = nextState;
        if (typeof CRMStore.setPresence === 'function') {
            CRMStore.setPresence(presenceLeadId, presenceIsTyping);
        }
    }

    function stopPresence(shouldDeleteDoc = true) {
        if (presenceHeartbeatTimer) {
            clearInterval(presenceHeartbeatTimer);
            presenceHeartbeatTimer = null;
        }
        if (presenceSweepTimer) {
            clearInterval(presenceSweepTimer);
            presenceSweepTimer = null;
        }
        if (presenceTypingTimer) {
            clearTimeout(presenceTypingTimer);
            presenceTypingTimer = null;
        }
        presenceIsTyping = false;

        if (typeof presenceUnsubscribe === 'function') {
            try { presenceUnsubscribe(); } catch (e) { /* ignore */ }
            presenceUnsubscribe = null;
        }

        const prevLeadId = presenceLeadId;
        presenceLeadId = null;
        presenceEntries = [];
        renderPresenceIndicator();

        if (shouldDeleteDoc && prevLeadId && typeof CRMStore.clearPresence === 'function') {
            CRMStore.clearPresence(prevLeadId);
        }
    }

    function syncPresenceForActiveLead() {
        const nextLeadId = activeRecordId != null && activeRecordId !== ''
            ? String(activeRecordId)
            : null;
        const user = window.CRMUser;
        const canTrack = Boolean(
            nextLeadId
            && typeof CRMStore.setPresence === 'function'
            && typeof CRMStore.subscribePresence === 'function'
            && CRMStore.isReady()
            && CRMStore.getWorkspaceId()
            && user
            && user.uid
        );

        if (!canTrack) {
            if (presenceLeadId) stopPresence(true);
            return;
        }

        if (presenceLeadId === nextLeadId) return;
        if (presenceLeadId) stopPresence(true);

        presenceLeadId = nextLeadId;
        presenceIsTyping = false;
        presenceEntries = [];
        renderPresenceIndicator();

        CRMStore.setPresence(nextLeadId, false);

        presenceHeartbeatTimer = setInterval(() => {
            if (presenceLeadId) {
                CRMStore.setPresence(presenceLeadId, presenceIsTyping);
            }
        }, PRESENCE_HEARTBEAT_MS);

        presenceSweepTimer = setInterval(renderPresenceIndicator, PRESENCE_SWEEP_MS);

        presenceUnsubscribe = CRMStore.subscribePresence(nextLeadId, (docs) => {
            presenceEntries = Array.isArray(docs) ? docs : [];
            renderPresenceIndicator();
        });
    }

    // =====================================================================
    // 1. LISTA DE CONVERSACIONES (CON SKELETON INICIAL)
    // =====================================================================
    let hasRenderedChatsLoaded = false;

    function isStoreReady() {
        return typeof CRMStore.isReady === 'function' ? CRMStore.isReady() : true;
    }

    function renderChatsSkeleton() {
        conversationsList.innerHTML = Array.from({ length: 5 }, () => `
            <div class="chat-thread chat-thread-skeleton" aria-busy="true">
                <span class="crm-skeleton crm-skeleton-circle" style="width: 36px; height: 36px;"></span>
                <div class="thread-info" style="display:flex;flex-direction:column;gap:7px;padding-top:2px;">
                    <div style="display:flex;justify-content:space-between;gap:8px;">
                        <span class="crm-skeleton" style="width: 62%; height: 13px;"></span>
                        <span class="crm-skeleton" style="width: 34px; height: 11px;"></span>
                    </div>
                    <span class="crm-skeleton" style="width: 88%; height: 11px;"></span>
                    <span class="crm-skeleton crm-skeleton-pill" style="width: 58px; height: 16px;"></span>
                </div>
            </div>
        `).join('');
    }

    function renderConversationsList() {
        if (!isStoreReady()) {
            renderChatsSkeleton();
            return;
        }
        const records = CRMStore.getRecords()
            .slice()
            .sort((a, b) => getLastRealMessageTs(b) - getLastRealMessageTs(a));
        const query = searchInput.value.toLowerCase().trim();

        if (pendingUrlLeadId) {
            const targetRec = CRMStore.getRecordById(pendingUrlLeadId);
            if (targetRec) {
                activeRecordId = targetRec.id;
                pendingUrlLeadId = null;
                if (getUnreadCount(targetRec) > 0) {
                    CRMStore.markChatRead(activeRecordId);
                    return;
                }
            } else if (records.length > 0) {
                pendingUrlLeadId = null;
            }
        }

        if (!activeRecordId && records.length > 0) {
            activeRecordId = records[0].id;
            if (getUnreadCount(records[0]) > 0) {
                CRMStore.markChatRead(activeRecordId);
                return;
            }
        } else if (activeRecordId && !CRMStore.getRecordById(activeRecordId)) {
            activeRecordId = records.length > 0 ? records[0].id : null;
            if (activeRecordId) {
                const fallbackRec = CRMStore.getRecordById(activeRecordId);
                if (fallbackRec && getUnreadCount(fallbackRec) > 0) {
                    CRMStore.markChatRead(activeRecordId);
                    return;
                }
            }
        } else if (activeRecordId) {
            const activeRec = CRMStore.getRecordById(activeRecordId);
            if (activeRec && getUnreadCount(activeRec) > 0) {
                CRMStore.markChatRead(activeRecordId);
                return;
            }
        }

        const totalUnread = records.reduce(
            (acc, r) => acc + (String(r.id) === String(activeRecordId) ? 0 : getUnreadCount(r)),
            0
        );
        const globalBadge = document.getElementById('total-unread-badge');
        if (globalBadge) {
            globalBadge.textContent = totalUnread;
            globalBadge.style.display = totalUnread > 0 ? 'flex' : 'none';
        }

        conversationsList.replaceChildren();

        if (records.length === 0) {
            const emptyMsg = document.createElement('div');
            emptyMsg.className = 'chats-empty-msg';
            emptyMsg.textContent = 'Aún no hay conversaciones. Crea un prospecto o carga datos demo desde el Panel principal.';
            conversationsList.appendChild(emptyMsg);
            return;
        }

        const myUid = window.CRMUser && window.CRMUser.uid ? String(window.CRMUser.uid) : '';
        let renderedCount = 0;

        records.forEach(rec => {
            const realMsgs = Array.isArray(rec.messages)
                ? rec.messages.filter((m) => m && !m.isInternal && m.type !== 'note')
                : [];
            const lastMsg = realMsgs.length > 0
                ? realMsgs[realMsgs.length - 1]
                : { text: rec.notes || 'Sin mensajes aún', time: 'Nuevo' };

            const matchesChannel = currentChannelFilter === 'all'
                || normalizeChannelKey(rec.channel) === normalizeChannelKey(currentChannelFilter);
            const ownerUid = rec.ownerUid ? String(rec.ownerUid).trim() : '';
            const matchesOwner = currentOwnerFilter === 'all'
                || (currentOwnerFilter === 'mine' && Boolean(myUid && ownerUid === myUid))
                || (currentOwnerFilter === 'unassigned' && !ownerUid)
                || (currentOwnerFilter === 'unread' && getUnreadCount(rec) > 0)
                || (currentOwnerFilter === 'handoff' && rec.handoffStatus === 'pending');
            const searchable = `${rec.contact} ${rec.company} ${lastMsg.text} ${getLeadOwnerLabel(rec)}`.toLowerCase();
            const matchesSearch = searchable.includes(query);

            if (!matchesChannel || !matchesOwner || !matchesSearch) return;
            renderedCount += 1;

            const badgeCls = getChannelBadgeClass(rec.channel);
            const channelLabel = getChannelLabel(rec.channel);
            const isActive = String(rec.id) === String(activeRecordId);
            const unread = isActive ? 0 : getUnreadCount(rec);
            const ownerLabel = getLeadOwnerLabel(rec);
            const senderFirstName = (lastMsg.authorName || lastMsg.senderName || 'Tú').split(' ')[0];
            const handoffBadge = rec.handoffStatus === 'pending'
                ? '<span class="thread-handoff-badge">🤝 Esperando asesor</span>'
                : '';

            const article = document.createElement('article');
            article.className = 'chat-thread' + (isActive ? ' active' : '');
            // FASE E: escapeHTML en contact, time, text, channel
            article.innerHTML = `
                <div class="thread-avatar ${badgeCls}">${escapeHTML(getInitials(rec.contact))}</div>
                <div class="thread-info">
                    <div class="thread-top">
                        <strong>${escapeHTML(rec.contact)}</strong>
                        <span class="thread-time">${escapeHTML(formatLocalTime(lastMsg.createdAt, lastMsg.time) || 'Hoy')}</span>
                    </div>
                    <p class="thread-preview">${lastMsg.sender === 'agent' ? `${escapeHTML(senderFirstName)}: ` : (lastMsg.sender === 'bot' ? 'Asistente IA: ' : '')}${escapeHTML(lastMsg.text)}</p>
                    <div class="thread-meta">
                        <span class="mini-channel ${badgeCls}">${escapeHTML(channelLabel)}</span>
                        ${handoffBadge}
                        <span style="font-size:0.72rem;color:var(--text-muted, #64748b);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">👤 ${escapeHTML(ownerLabel)}</span>
                        ${unread > 0 ? `<span class="unread-dot">${unread}</span>` : ''}
                    </div>
                </div>
            `;

            article.addEventListener('click', () => {
                activeRecordId = rec.id;
                closeTemplatesPopover();
                CRMStore.markChatRead(rec.id);
                renderConversationsList();
                renderActiveConversation();
            });

            conversationsList.appendChild(article);
        });

        if (renderedCount === 0) {
            const emptyFilterMsg = document.createElement('div');
            emptyFilterMsg.className = 'chats-empty-msg';
            emptyFilterMsg.textContent = 'No hay conversaciones que coincidan con este filtro.';
            conversationsList.appendChild(emptyFilterMsg);
        }
    }

    // =====================================================================
    // 2. CONVERSACIÓN CENTRAL Y FICHA DERECHA
    // =====================================================================
    // Tarjeta de resumen: viñetas escaneables en 5 segundos (con compatibilidad para texto plano previo, DOM puro XSS-safe)
    function parseSummaryBullets(rawSummary) {
        const lines = String(rawSummary || '')
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
        if (lines.length === 0) return null;

        const bulletPattern = /^(?:[•\-*]|(\d+\.))\s+/;
        const labeledPattern = /^(?:Qué busca|Que busca|Datos clave|Siguiente paso|Objeción|Objecion|Urgencia|Presupuesto)\s*:/i;
        const hasStructuredLines = lines.some((line) => bulletPattern.test(line) || labeledPattern.test(line));
        if (!hasStructuredLines) return null;

        return lines
            .map((line) => line.replace(bulletPattern, '').trim())
            .filter(Boolean)
            .slice(0, 4);
    }

    function renderSummaryCard(rec) {
        const container = document.getElementById('ctx-ai-summary');
        if (!container) return;
        container.replaceChildren();

        let rawSummary = String(rec.aiSummary || '')
            .replace(/\\n/g, '\n')
            .replace(/\s*\n?Temperatura sugerida:.*$/is, '')
            .trim();

        // Respaldo defensivo si un lead antiguo tenía JSON crudo guardado en aiSummary
        if (rawSummary.startsWith('{') || /"summary"\s*:/.test(rawSummary)) {
            const match = rawSummary.match(/"summary"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/s);
            rawSummary = match && match[1]
                ? match[1]
                    .replace(/\\n/g, '\n')
                    .replace(/\\"/g, '"')
                    .replace(/\\\\/g, '\\')
                    .trim()
                : '';
        }

        const hasAnalysis = Boolean(rec.aiTemperature && rawSummary);

        if (!rawSummary) {
            container.textContent = rec.notes
                || 'Sin resumen generado. Pulsa "✦ Analizar" para generarlo con IA.';
            return;
        }

        const bullets = parseSummaryBullets(rawSummary);
        if (bullets && bullets.length > 0) {
            const ul = document.createElement('ul');
            ul.className = 'ai-summary-bullets';
            bullets.forEach((item) => {
                const li = document.createElement('li');
                const colonIdx = item.indexOf(':');
                if (colonIdx > 0 && colonIdx <= 36) {
                    const label = item.slice(0, colonIdx + 1).trim();
                    const rest = item.slice(colonIdx + 1).trim();
                    const strong = document.createElement('strong');
                    strong.textContent = label;
                    li.appendChild(strong);
                    if (rest) {
                        li.appendChild(document.createTextNode(` ${rest}`));
                    }
                } else {
                    li.textContent = item;
                }
                ul.appendChild(li);
            });
            container.appendChild(ul);
        } else {
            const lines = rawSummary.split(/\r?\n/);
            lines.forEach((line, idx) => {
                if (idx > 0) container.appendChild(document.createElement('br'));
                container.appendChild(document.createTextNode(line));
            });
        }

        if (hasAnalysis) {
            const label = TEMPERATURE_LABELS[rec.aiTemperature] || TEMPERATURE_LABELS.tibio;
            const footer = document.createElement('div');
            footer.className = 'ai-summary-footer';
            footer.textContent = `Nivel de interés: ${label}`;
            container.appendChild(footer);
        }
    }

    function renderActiveConversation() {
        if (!isStoreReady()) {
            const nameEl = document.getElementById('active-chat-name');
            const companyEl = document.getElementById('active-chat-company');
            const channelEl = document.getElementById('active-chat-channel');
            if (nameEl) nameEl.innerHTML = '<span class="crm-skeleton crm-skeleton-inline" style="width: 130px; height: 15px;"></span>';
            if (companyEl) companyEl.innerHTML = '<span class="crm-skeleton crm-skeleton-inline" style="width: 170px; height: 11px;"></span>';
            if (channelEl) channelEl.textContent = '…';
            messagesViewport.innerHTML = `
                <div style="display:flex;flex-direction:column;gap:12px;padding:8px 0;" aria-busy="true">
                    <span class="crm-skeleton" style="width: 48%; height: 52px; border-radius: 14px; align-self: flex-start;"></span>
                    <span class="crm-skeleton" style="width: 42%; height: 44px; border-radius: 14px; align-self: flex-end;"></span>
                    <span class="crm-skeleton" style="width: 54%; height: 58px; border-radius: 14px; align-self: flex-start;"></span>
                </div>
            `;
            applyChatPermissions(null);
            return;
        }
        syncPresenceForActiveLead();
        const rec = CRMStore.getRecordById(activeRecordId);
        if (!rec) {
            document.getElementById('active-chat-avatar').textContent = '--';
            document.getElementById('active-chat-name').textContent = 'Sin conversaciones';
            document.getElementById('active-chat-channel').textContent = 'CRM';
            document.getElementById('active-chat-company').textContent = 'Agrega un contacto o prospecto para iniciar una conversación';
            messagesViewport.replaceChildren();
            const divider = document.createElement('div');
            divider.className = 'chat-date-divider';
            divider.textContent = 'Sin mensajes en este espacio de trabajo';
            messagesViewport.appendChild(divider);
            document.getElementById('ctx-tasks-list').replaceChildren();
            document.getElementById('ctx-ai-summary').textContent = 'Sin resumen disponible.';
            messageInput.placeholder = 'Sin conversación seleccionada...';
            document.getElementById('ctx-deal-value').value = 0;
            updateChannelContactFields(null);
            const emptyStageSelect = document.getElementById('ctx-stage-select');
            emptyStageSelect.replaceChildren();
            emptyStageSelect.title = '';
            if (ctxOwnerSelect) {
                ctxOwnerSelect.innerHTML = '<option value="">Sin asignar</option>';
                ctxOwnerSelect.value = '';
            }
            const viewPipelineBtn = document.getElementById('btn-view-in-pipeline');
            if (viewPipelineBtn) viewPipelineBtn.href = 'pipeline.html';
            if (refreshSummaryBtn) refreshSummaryBtn.disabled = true;
            if (autopilotToggle) {
                autopilotToggle.checked = true;
                autopilotToggle.disabled = true;
            }
            applyChatPermissions(null);
            return;
        }

        if (refreshSummaryBtn) refreshSummaryBtn.disabled = false;
        if (autopilotToggle) {
            autopilotToggle.disabled = !hasPerm('toggle_bot_lead');
            autopilotToggle.checked = !rec.aiPaused;
        }

        const badgeCls = getChannelBadgeClass(rec.channel);
        const channelLabel = getChannelLabel(rec.channel);

        const avatarEl = document.getElementById('active-chat-avatar');
        avatarEl.textContent = getInitials(rec.contact);
        avatarEl.className = `stage-avatar ${badgeCls}`;

        document.getElementById('active-chat-name').textContent = rec.contact;
        const channelTag = document.getElementById('active-chat-channel');
        channelTag.textContent = channelLabel;
        channelTag.className = `channel-tag ${badgeCls}`;
        document.getElementById('active-chat-company').textContent = rec.company || 'Sin empresa';

        if (chatMode === 'reply') {
            messageInput.placeholder = `Escribe un mensaje para ${rec.contact}...`;
        }

        // Burbujas de mensajes y notas internas ordenadas cronológicamente por createdAt
        messagesViewport.innerHTML = `<div class="chat-date-divider">Historial Sincronizado</div>`;

        const timeline = [
            ...(rec.messages || []).map((item, originalIndex) => ({
                kind: 'message',
                item,
                createdAt: Number(item && item.createdAt) || 0,
                originalIndex
            })),
            ...(rec.history || [])
                .filter(h => h && h.type === 'note')
                .map((item, originalIndex) => ({
                    kind: 'note',
                    item,
                    createdAt: Number(item && item.createdAt) || 0,
                    originalIndex
                }))
        ].sort((a, b) => {
            if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
            if (a.kind !== b.kind) return a.kind === 'message' ? -1 : 1;
            return a.originalIndex - b.originalIndex;
        });

        timeline.forEach(entry => {
            if (entry.kind === 'note') {
                const note = entry.item;
                const noteDiv = document.createElement('div');
                noteDiv.className = 'chat-internal-note';
                const noteTime = formatLocalTime(note.createdAt, note.time);
                const noteMeta = [note.authorName, noteTime].filter(Boolean).join(' · ');
                const metaHtml = noteMeta
                    ? ` <span style="font-weight:500;opacity:0.72;font-size:0.76rem;">(${escapeHTML(noteMeta)})</span>`
                    : '';
                noteDiv.innerHTML = `<strong>📝 Nota interna${metaHtml}:</strong> ${escapeHTML(note.text)}`;
                messagesViewport.appendChild(noteDiv);
                return;
            }

            const msg = entry.item;
            if (msg.sender === 'client') {
                const bubble = document.createElement('div');
                bubble.className = 'msg-bubble incoming';
                bubble.innerHTML = `${escapeHTML(msg.text)}<span class="msg-time-stamp">${escapeHTML(formatLocalTime(msg.createdAt, msg.time))}</span>`;
                messagesViewport.appendChild(bubble);
            } else {
                const group = document.createElement('div');
                group.className = 'msg-group outgoing';

                const bubble = document.createElement('div');
                if (msg.sender === 'bot') {
                    bubble.className = 'msg-bubble ai-bot';
                    const botTag = (msg.authorName && String(msg.authorName).trim()) || 'Agente IA';
                    bubble.innerHTML = `<span class="msg-sender-tag">🤖 ${escapeHTML(botTag)}</span>${escapeHTML(msg.text)}`;
                } else {
                    bubble.className = 'msg-bubble outgoing';
                    bubble.innerHTML = `${escapeHTML(msg.text)}`;
                }

                const sig = document.createElement('span');
                sig.className = 'msg-signature';
                sig.textContent = formatOutgoingSignature(msg);

                group.append(bubble, sig);
                messagesViewport.appendChild(group);
            }
        });

        messagesViewport.scrollTop = messagesViewport.scrollHeight;

        // Aviso discreto cuando la IA está pausada o hay traspaso pendiente
        if (rec.aiPaused || rec.handoffStatus === 'pending') {
            const analyzedSincePause = (rec.aiAnalyzedAt || 0) > (rec.aiPausedAt || 0);
            const notice = document.createElement('div');
            notice.className = 'ai-paused-notice';

            const noticeText = document.createElement('span');
            if (rec.handoffStatus === 'pending') {
                const reasonText = rec.handoffReason ? ` (${rec.handoffReason})` : '';
                noticeText.textContent = analyzedSincePause
                    ? `🤝 Traspaso a asesor pendiente${reasonText} · Asistente IA pausado.`
                    : `🤝 Traspaso a asesor pendiente${reasonText} · Asistente IA pausado. ¿Quieres generar el resumen y nivel de interés?`;
            } else {
                noticeText.textContent = analyzedSincePause
                    ? 'Asistente IA pausado para este prospecto.'
                    : 'Asistente IA pausado para este prospecto. ¿Quieres generar el resumen y nivel de interés?';
            }
            notice.appendChild(noticeText);

            const noticeActions = document.createElement('div');
            noticeActions.className = 'ai-paused-notice-actions';

            if (rec.handoffStatus === 'pending') {
                const resolveBtn = document.createElement('button');
                resolveBtn.type = 'button';
                resolveBtn.className = 'ai-paused-notice-btn is-resolve';
                resolveBtn.textContent = 'Marcar atendido ✓';
                resolveBtn.addEventListener('click', () => {
                    CRMStore.updateRecord(rec.id, { handoffStatus: 'resolved' });
                    CRMUI.toast('Traspaso marcado como atendido.', 'success');
                });
                noticeActions.appendChild(resolveBtn);
            }

            if (!analyzedSincePause && hasPerm('use_chat_ai')) {
                const analyzeBtn = document.createElement('button');
                analyzeBtn.type = 'button';
                analyzeBtn.className = 'ai-paused-notice-btn';
                analyzeBtn.textContent = 'Sí, analizar';
                analyzeBtn.addEventListener('click', () => {
                    if (refreshSummaryBtn && refreshSummaryBtn.disabled) return;
                    analyzeBtn.disabled = true;
                    analyzeBtn.textContent = 'Analizando…';
                    handleSummarizeLead();
                });
                noticeActions.appendChild(analyzeBtn);
            }

            if (noticeActions.childNodes.length > 0) {
                notice.appendChild(noticeActions);
            }
            messagesViewport.appendChild(notice);
        }

        messagesViewport.scrollTop = messagesViewport.scrollHeight;

        // Selector de etapas
        const stageSelect = document.getElementById('ctx-stage-select');
        // FASE E: escapeHTML en s.key y s.title
        stageSelect.innerHTML = CRMStore.getStages().map(s =>
            `<option value="${escapeHTML(s.key)}" ${s.key === rec.stageKey ? 'selected' : ''}>${escapeHTML(s.title)}</option>`
        ).join('');
        syncStageSelectTitle(stageSelect);
        if (!stageSelect.dataset.titleBound) {
            stageSelect.dataset.titleBound = '1';
            stageSelect.addEventListener('change', () => syncStageSelectTitle(stageSelect));
        }

        // Selector de responsable
        populateOwnerSelect(ctxOwnerSelect, rec);

        const viewPipelineBtn = document.getElementById('btn-view-in-pipeline');
        if (viewPipelineBtn) {
            viewPipelineBtn.href = `pipeline.html?leadId=${encodeURIComponent(String(rec.id))}`;
        }

        document.getElementById('ctx-deal-value').value = rec.value;
        updateChannelContactFields(rec);
        renderSummaryCard(rec);

        // Tareas de seguimiento sincronizadas con Firestore (checkbox funcional)
        const tasksList = document.getElementById('ctx-tasks-list');
        tasksList.replaceChildren();
        const leadTasks = typeof CRMStore.getTasksForLead === 'function'
            ? CRMStore.getTasksForLead(rec.id)
            : [];
        leadTasks.forEach((task) => {
            const li = document.createElement('li');
            li.style.cssText = 'display:flex;align-items:flex-start;gap:8px;list-style:none;';

            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = Boolean(task.done);
            cb.style.cssText = 'margin-top:3px;cursor:pointer;flex-shrink:0;';
            cb.addEventListener('change', () => {
                if (typeof CRMStore.toggleTask === 'function') {
                    CRMStore.toggleTask(rec.id, task.id);
                }
            });

            const textWrap = document.createElement('div');
            textWrap.style.cssText = 'display:flex;flex-direction:column;gap:2px;min-width:0;';

            const span = document.createElement('span');
            span.textContent = task.text;
            if (task.done) {
                span.style.textDecoration = 'line-through';
                span.style.opacity = '0.6';
            }
            textWrap.appendChild(span);

            if (task.authorName) {
                const authorEl = document.createElement('small');
                authorEl.textContent = `Por ${task.authorName}`;
                authorEl.style.cssText = 'font-size:0.72rem;opacity:0.62;';
                textWrap.appendChild(authorEl);
            }

            li.append(cb, textWrap);
            tasksList.appendChild(li);
        });

        applyChatPermissions(rec);
    }

    // =====================================================================
    // 2B. COPILOTO IA Y RESUMEN INTELIGENTE (GEMINI REAL)
    // =====================================================================
    async function handleSuggestReply(triggerBtn) {
        if (!hasPerm('use_chat_ai')) {
            CRMUI.toast('No tienes permiso para usar las herramientas de IA en Chats.', 'warning');
            return;
        }
        if (!activeRecordId) {
            CRMUI.toast('Selecciona una conversación primero.', 'warning');
            return;
        }
        if (!window.AIService) {
            CRMUI.toast('AIService no está cargado en esta página.', 'error');
            return;
        }

        const rec = CRMStore.getRecordById(activeRecordId);
        if (!rec) return;

        const originalLabel = triggerBtn.textContent;
        triggerBtn.disabled = true;
        triggerBtn.textContent = '✦ Pensando…';

        try {
            const agentsState = typeof CRMStore.getAgentsState === 'function'
                ? CRMStore.getAgentsState()
                : null;
            const knowledgeBase = agentsState && typeof agentsState.knowledgeBase === 'string'
                ? agentsState.knowledgeBase
                : '';

            const data = await window.AIService.suggestReply(rec, rec.messages || [], knowledgeBase);
            if (data && data.reply) {
                if (chatMode === 'note') {
                    const noteBtn = document.getElementById('btn-toggle-chat-note');
                    if (noteBtn) noteBtn.click();
                }
                messageInput.value = data.reply;
                autoResizeMessageInput();
                messageInput.focus();
                CRMUI.toast('Sugerencia generada por la IA.', 'success');
            }
        } catch (err) {
            // AIService ya notifica con CRMUI.toast
        } finally {
            if (document.contains(triggerBtn)) {
                triggerBtn.disabled = false;
                triggerBtn.textContent = originalLabel;
            }
        }
    }

    async function handleSummarizeLead() {
        if (!hasPerm('use_chat_ai')) {
            CRMUI.toast('No tienes permiso para analizar prospectos con IA.', 'warning');
            return;
        }
        if (!activeRecordId) {
            CRMUI.toast('Selecciona una conversación primero.', 'warning');
            return;
        }
        if (!window.AIService) {
            CRMUI.toast('AIService no está cargado en esta página.', 'error');
            return;
        }

        const rec = CRMStore.getRecordById(activeRecordId);
        if (!rec || !refreshSummaryBtn) return;

        const originalLabel = refreshSummaryBtn.textContent;
        refreshSummaryBtn.disabled = true;
        refreshSummaryBtn.textContent = 'Analizando…';

        try {
            const data = await window.AIService.summarizeLead(rec, rec.messages || [], rec.history || []);
            const interest = Math.max(0, Math.min(100, Math.round(Number(data.score) || 0)));

            const patch = {
                aiSummary: String(data.summary || '').trim(),
                aiTemperature: data.temperature,
                aiInterest: interest,
                aiAnalyzedAt: Date.now()
            };
            if (rec.stageKey !== 'ganado') {
                patch.score = interest;
                patch.hot = Boolean(data.hot);
            }

            CRMStore.updateRecord(rec.id, patch);
            CRMUI.toast('Resumen actualizado con IA y guardado.', 'success');
        } catch (err) {
            // AIService ya notifica con CRMUI.toast
        } finally {
            if (refreshSummaryBtn) {
                refreshSummaryBtn.disabled = !activeRecordId;
                refreshSummaryBtn.textContent = originalLabel;
            }
        }
    }

    async function handleAutofillLead() {
        if (!hasPerm('view_leads')) {
            CRMUI.toast('No tienes permiso para actualizar prospectos.', 'warning');
            return;
        }
        if (!activeRecordId) {
            CRMUI.toast('Selecciona una conversación primero.', 'warning');
            return;
        }
        if (!window.AIService || typeof window.AIService.extractLeadData !== 'function') {
            CRMUI.toast('El servicio de IA no está disponible en esta página.', 'error');
            return;
        }

        const rec = CRMStore.getRecordById(activeRecordId);
        if (!rec || !autofillLeadBtn) return;

        const realMessages = Array.isArray(rec.messages)
            ? rec.messages.filter((m) => m && !m.isInternal && m.type !== 'note' && typeof m.text === 'string' && m.text.trim())
            : [];

        if (realMessages.length === 0) {
            CRMUI.toast('No se detectaron datos nuevos en la conversación', 'info');
            return;
        }

        const originalLabel = autofillLeadBtn.textContent;
        autofillLeadBtn.disabled = true;
        autofillLeadBtn.textContent = 'Detectando…';

        try {
            const response = await window.AIService.extractLeadData(rec, realMessages);
            const extracted = response && response.data && typeof response.data === 'object'
                ? response.data
                : {};

            const patch = {};
            const updatedLabels = [];

            const nextCompany = typeof extracted.company === 'string' ? extracted.company.trim() : '';
            const currentCompany = typeof rec.company === 'string' ? rec.company.trim() : '';
            if (nextCompany.length >= 2 && nextCompany.toLowerCase() !== currentCompany.toLowerCase()) {
                patch.company = nextCompany;
                updatedLabels.push('empresa');
            }

            const nextEmail = typeof extracted.email === 'string' ? extracted.email.trim().toLowerCase() : '';
            const currentEmail = typeof rec.email === 'string' ? rec.email.trim().toLowerCase() : '';
            if (nextEmail && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(nextEmail) && nextEmail !== currentEmail) {
                patch.email = nextEmail;
                updatedLabels.push('correo');
            }

            const nextPhone = typeof extracted.phone === 'string' ? extracted.phone.trim() : '';
            const nextPhoneDigits = nextPhone.replace(/\D/g, '');
            const currentPhoneDigits = String(rec.phone || '').replace(/\D/g, '');
            if (nextPhoneDigits.length >= 7 && nextPhoneDigits !== currentPhoneDigits) {
                patch.phone = nextPhone;
                updatedLabels.push('teléfono');
            }

            const nextValue = typeof extracted.value === 'number' && Number.isFinite(extracted.value) && extracted.value > 0
                ? Math.round(extracted.value * 100) / 100
                : null;
            const currentValue = Number(rec.value) || 0;
            if (nextValue !== null && nextValue !== currentValue) {
                patch.value = nextValue;
                updatedLabels.push('valor estimado');
            }

            if (updatedLabels.length === 0) {
                CRMUI.toast('No se detectaron datos nuevos en la conversación', 'info');
            } else {
                CRMStore.updateRecord(rec.id, patch);
                renderActiveConversation();
                renderConversationsList();
                CRMUI.toast(`Ficha actualizada: ${updatedLabels.join(', ')}.`, 'success');
            }
        } catch (err) {
            // AIService ya notifica con CRMUI.toast
        } finally {
            if (autofillLeadBtn) {
                autofillLeadBtn.textContent = originalLabel;
                autofillLeadBtn.disabled = !activeRecordId || !hasPerm('view_leads');
            }
        }
    }

    if (refreshSummaryBtn) {
        refreshSummaryBtn.addEventListener('click', handleSummarizeLead);
    }
    if (autofillLeadBtn) {
        autofillLeadBtn.addEventListener('click', handleAutofillLead);
    }
    if (suggestReplyBtn) {
        suggestReplyBtn.addEventListener('click', () => handleSuggestReply(suggestReplyBtn));
    }

    // =====================================================================
    // 3. ENVÍO DE MENSAJES, NOTAS Y ACCIONES
    // =====================================================================
    async function sendWhatsAppCloudInBackground(rec, text) {
        if (!rec || normalizeChannelKey(rec.channel) !== 'whatsapp') return;

        let digits = String(rec.phone || '').replace(/\D/g, '');
        if (digits.length === 10) {
            digits = `52${digits}`;
        }
        if (!digits || digits.length < 10) {
            CRMUI.toast('El mensaje se guardó en el CRM, pero no se envió externamente por falta de un teléfono válido de WhatsApp.', 'warning');
            return;
        }

        const currentUser = window.firebaseAuth && window.firebaseAuth.currentUser;
        if (!currentUser || typeof currentUser.getIdToken !== 'function') {
            CRMUI.toast('Mensaje guardado en CRM, pero falta sesión activa para enviar por WhatsApp.', 'warning');
            return;
        }

        const workspaceId = typeof CRMStore.getWorkspaceId === 'function'
            ? CRMStore.getWorkspaceId()
            : null;

        try {
            const idToken = await currentUser.getIdToken();
            const res = await fetch('/.netlify/functions/whatsapp-send', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${idToken}`
                },
                body: JSON.stringify({
                    to: digits,
                    text,
                    workspaceId
                })
            });

            const data = await res.json().catch(() => null);
            if (data && data.configured === false) {
                CRMUI.toast('El mensaje se guardó en el CRM, pero no se envió externamente por falta de conexión en WhatsApp.', 'warning');
                return;
            }
            if (!res.ok || (data && data.ok === false)) {
                const detail = (data && data.error)
                    ? String(data.error)
                    : `HTTP ${res.status}`;
                CRMUI.toast(`Mensaje guardado en CRM, pero WhatsApp devolvió un error: ${detail}`, 'warning');
            }
        } catch (err) {
            console.warn('[Chats] No se pudo contactar /.netlify/functions/whatsapp-send:', err);
            CRMUI.toast('El mensaje se guardó en el CRM, pero no se pudo enviar externamente por WhatsApp.', 'warning');
        }
    }

    async function sendTelegramInBackground(rec, text) {
        if (!rec || String(rec.channel || '').toLowerCase() !== 'telegram' || !rec.telegramChatId) return;

        const currentUser = window.firebaseAuth && window.firebaseAuth.currentUser;
        if (!currentUser || typeof currentUser.getIdToken !== 'function') {
            CRMUI.toast('Mensaje guardado en CRM, pero falta sesión activa para enviar por Telegram.', 'error');
            return;
        }

        try {
            const idToken = await currentUser.getIdToken();
            const res = await fetch('/.netlify/functions/telegram-send', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${idToken}`
                },
                body: JSON.stringify({
                    chatId: String(rec.telegramChatId),
                    text
                })
            });

            const data = await res.json().catch(() => null);
            if (!res.ok || !data || data.ok !== true) {
                const detail = (data && data.error)
                    ? String(data.error)
                    : `HTTP ${res.status}`;
                CRMUI.toast(`Error al enviar por Telegram: ${detail}`, 'error');
            }
        } catch (err) {
            console.error('[Chats] No se pudo contactar /.netlify/functions/telegram-send:', err);
            CRMUI.toast(`No se pudo enviar el mensaje por Telegram: ${(err && err.message) || 'error de red'}`, 'error');
        }
    }

    function handleSendMessage() {
        if (!hasPerm('reply_chats')) {
            CRMUI.toast('No tienes permiso para responder en los chats.', 'warning');
            return;
        }
        const text = messageInput.value.trim();
        if (!text || !activeRecordId) return;

        if (chatMode === 'note') {
            CRMStore.addNote(activeRecordId, text);
        } else {
            const currentUser = window.CRMUser || {};
            const authorName = currentUser.name || (currentUser.email ? currentUser.email.split('@')[0] : 'Asesor');
            const rec = CRMStore.getRecordById(activeRecordId);
            CRMStore.addMessage(activeRecordId, 'agent', text, {
                authorUid: currentUser.uid || null,
                authorName,
                senderName: authorName,
                senderRole: currentUser.role || 'admin'
            });
            CRMStore.markChatRead(activeRecordId);
            const statePatch = { lastMessageAt: Date.now() };
            if (rec && rec.aiPaused !== true) {
                statePatch.aiPaused = true;
                statePatch.aiPausedAt = Date.now();
            }
            if (rec && rec.handoffStatus === 'pending') {
                statePatch.handoffStatus = 'resolved';
            }
            CRMStore.updateRecord(activeRecordId, statePatch);

            const channelKey = normalizeChannelKey(rec && rec.channel);
            if (rec && channelKey === 'whatsapp') {
                sendWhatsAppCloudInBackground(rec, text);
            } else if (rec && channelKey === 'telegram') {
                if (rec.telegramChatId) {
                    sendTelegramInBackground(rec, text);
                } else {
                    CRMUI.toast('El mensaje se guardó en el CRM, pero no se envió externamente por falta de conexión en Telegram.', 'warning');
                }
            } else if (rec) {
                CRMUI.toast('El mensaje se guardó en el CRM, pero no se envió externamente por falta de conexión en este canal.', 'warning');
            }
        }

        closeTemplatesPopover();
        messageInput.value = '';
        resetMessageInputHeight();
        if (presenceTypingTimer) {
            clearTimeout(presenceTypingTimer);
            presenceTypingTimer = null;
        }
        setPresenceTypingState(false);
        renderConversationsList();
        renderActiveConversation();
    }

    sendBtn.addEventListener('click', handleSendMessage);

    function handleOpenExternalChannel() {
        if (!hasPerm('reply_chats')) {
            CRMUI.toast('No tienes permiso para responder en los chats.', 'warning');
            return;
        }
        if (!activeRecordId) {
            CRMUI.toast('Selecciona una conversación primero.', 'warning');
            return;
        }
        const rec = CRMStore.getRecordById(activeRecordId);
        if (!rec) return;

        const key = normalizeChannelKey(rec.channel);

        if (key === 'telegram') {
            const tgUser = cleanTelegramUsername(rec.telegramUsername);
            if (!tgUser) {
                CRMUI.toast('El cliente no tiene @usuario público en Telegram.', 'warning');
                return;
            }
            window.open(`https://t.me/${encodeURIComponent(tgUser)}`, '_blank', 'noopener,noreferrer');
            return;
        }

        if (key === 'instagram') {
            window.open('https://www.instagram.com/direct/inbox/', '_blank', 'noopener,noreferrer');
            return;
        }

        if (key === 'facebook') {
            window.open('https://www.facebook.com/messages/', '_blank', 'noopener,noreferrer');
            return;
        }

        if (key === 'tiktok') {
            window.open('https://www.tiktok.com/messages', '_blank', 'noopener,noreferrer');
            return;
        }

        let digits = String(rec.phone || '').replace(/\D/g, '');
        if (digits.length === 10) {
            digits = `52${digits}`;
        }
        if (!digits || digits.length < 10) {
            CRMUI.toast('Este prospecto no tiene un número de teléfono válido para WhatsApp.', 'warning');
            return;
        }

        const text = messageInput.value.trim();
        const waUrl = `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
        window.open(waUrl, '_blank', 'noopener,noreferrer');

        if (text) {
            const currentUser = window.CRMUser || {};
            const authorName = currentUser.name || (currentUser.email ? currentUser.email.split('@')[0] : 'Asesor');
            CRMStore.addMessage(activeRecordId, 'agent', text, {
                authorUid: currentUser.uid || null,
                authorName,
                senderName: authorName,
                senderRole: currentUser.role || 'admin'
            });
            CRMStore.markChatRead(activeRecordId);
            const statePatch = { lastMessageAt: Date.now() };
            if (rec && rec.aiPaused !== true) {
                statePatch.aiPaused = true;
                statePatch.aiPausedAt = Date.now();
            }
            if (rec && rec.handoffStatus === 'pending') {
                statePatch.handoffStatus = 'resolved';
            }
            CRMStore.updateRecord(activeRecordId, statePatch);

            closeTemplatesPopover();
            messageInput.value = '';
            resetMessageInputHeight();
            if (presenceTypingTimer) {
                clearTimeout(presenceTypingTimer);
                presenceTypingTimer = null;
            }
            setPresenceTypingState(false);
            renderConversationsList();
            renderActiveConversation();
        }
    }

    if (whatsappBtn) {
        whatsappBtn.addEventListener('click', handleOpenExternalChannel);
    }

    // =====================================================================
    // 3B. PLANTILLAS RÁPIDAS (/) EN COMPOSER
    // =====================================================================
    let templatesMenuOpen = false;
    let templatesMenuSource = 'button'; // 'button' | 'slash'
    let templatesFilterQuery = '';
    let templatesFilteredItems = [];
    let templatesActiveIndex = 0;

    function getWorkspaceTemplates() {
        return window.CRMStore && typeof window.CRMStore.getTemplates === 'function'
            ? window.CRMStore.getTemplates()
            : [];
    }

    function interpolateTemplateBody(body, rec) {
        const fullName = rec && rec.contact ? String(rec.contact).trim() : '';
        const firstName = fullName ? fullName.split(/\s+/)[0] : '';
        const rawCompany = rec && rec.company ? String(rec.company).trim() : '';
        const company = rawCompany && rawCompany !== 'Sin empresa' ? rawCompany : '';
        return String(body || '')
            .replace(/\{\{\s*nombre\s*\}\}/gi, firstName || 'hola')
            .replace(/\{\{\s*empresa\s*\}\}/gi, company || 'tu empresa');
    }

    function insertTemplateIntoComposer(tpl) {
        if (!tpl || !messageInput) return;
        const rec = CRMStore.getRecordById(activeRecordId);
        const text = interpolateTemplateBody(tpl.body, rec);
        const currentVal = messageInput.value;

        if (templatesMenuSource === 'slash' || !currentVal.trim() || currentVal.trim().startsWith('/')) {
            messageInput.value = text;
        } else {
            const separator = /\s$/.test(currentVal) ? '' : ' ';
            messageInput.value = `${currentVal}${separator}${text}`;
        }

        closeTemplatesPopover();
        autoResizeMessageInput();
        messageInput.focus();
        messageInput.setSelectionRange(messageInput.value.length, messageInput.value.length);
    }

    function renderTemplatesPopover(filterText = '') {
        if (!templatesPopover || !templatesPopoverList) return;
        const q = String(filterText || '').trim().toLowerCase();
        templatesFilterQuery = q;
        const all = getWorkspaceTemplates();

        templatesFilteredItems = q
            ? all.filter((tpl) => (
                String(tpl.shortcut || '').toLowerCase().includes(q)
                || String(tpl.title || '').toLowerCase().includes(q)
                || String(tpl.body || '').toLowerCase().includes(q)
            ))
            : all;

        if (templatesActiveIndex >= templatesFilteredItems.length) {
            templatesActiveIndex = 0;
        }

        templatesPopoverList.replaceChildren();

        if (templatesFilteredItems.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'templates-popover-empty';
            empty.textContent = q
                ? `No hay plantillas que coincidan con "/${q}".`
                : 'Aún no hay plantillas guardadas en este espacio de trabajo.';
            templatesPopoverList.appendChild(empty);
            return;
        }

        const rec = CRMStore.getRecordById(activeRecordId);
        templatesFilteredItems.forEach((tpl, idx) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `template-option-btn${idx === templatesActiveIndex ? ' is-active' : ''}`;
            btn.setAttribute('role', 'option');
            btn.setAttribute('aria-selected', idx === templatesActiveIndex ? 'true' : 'false');

            const top = document.createElement('div');
            top.className = 'template-option-top';

            const titleSpan = document.createElement('span');
            titleSpan.className = 'template-option-title';
            titleSpan.textContent = tpl.title;

            const shortcutSpan = document.createElement('span');
            shortcutSpan.className = 'template-option-shortcut';
            shortcutSpan.textContent = `/${tpl.shortcut}`;

            top.append(titleSpan, shortcutSpan);

            const previewSpan = document.createElement('span');
            previewSpan.className = 'template-option-preview';
            previewSpan.textContent = interpolateTemplateBody(tpl.body, rec);

            btn.append(top, previewSpan);
            btn.addEventListener('mouseenter', () => {
                templatesActiveIndex = idx;
                templatesPopoverList.querySelectorAll('.template-option-btn').forEach((el, i) => {
                    el.classList.toggle('is-active', i === idx);
                    el.setAttribute('aria-selected', i === idx ? 'true' : 'false');
                });
            });
            btn.addEventListener('mousedown', (ev) => {
                ev.preventDefault();
                insertTemplateIntoComposer(tpl);
            });

            templatesPopoverList.appendChild(btn);
        });
    }

    function openTemplatesPopover(source = 'button', filterText = '') {
        if (!templatesPopover || !activeRecordId || !hasPerm('reply_chats')) return;
        templatesMenuOpen = true;
        templatesMenuSource = source;
        templatesActiveIndex = 0;
        renderTemplatesPopover(filterText);
        templatesPopover.hidden = false;
    }

    function closeTemplatesPopover() {
        templatesMenuOpen = false;
        templatesFilterQuery = '';
        templatesFilteredItems = [];
        templatesActiveIndex = 0;
        if (templatesPopover) {
            templatesPopover.hidden = true;
        }
    }

    messageInput.addEventListener('keydown', (e) => {
        if (templatesMenuOpen) {
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                if (templatesFilteredItems.length > 0) {
                    templatesActiveIndex = (templatesActiveIndex + 1) % templatesFilteredItems.length;
                    renderTemplatesPopover(templatesFilterQuery);
                }
                return;
            }
            if (e.key === 'ArrowUp') {
                e.preventDefault();
                if (templatesFilteredItems.length > 0) {
                    templatesActiveIndex = (templatesActiveIndex - 1 + templatesFilteredItems.length) % templatesFilteredItems.length;
                    renderTemplatesPopover(templatesFilterQuery);
                }
                return;
            }
            if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
                if (templatesFilteredItems.length > 0) {
                    e.preventDefault();
                    insertTemplateIntoComposer(templatesFilteredItems[templatesActiveIndex] || templatesFilteredItems[0]);
                    return;
                }
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                closeTemplatesPopover();
                return;
            }
        }

        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            handleSendMessage();
        }
    });

    messageInput.addEventListener('input', () => {
        autoResizeMessageInput();

        const rawVal = messageInput.value;
        const slashMatch = chatMode === 'reply' ? rawVal.match(/^\/([^\s\n]*)$/) : null;
        if (slashMatch) {
            openTemplatesPopover('slash', slashMatch[1] || '');
        } else if (templatesMenuOpen && templatesMenuSource === 'slash') {
            closeTemplatesPopover();
        }

        if (!presenceLeadId) return;
        if (presenceTypingTimer) {
            clearTimeout(presenceTypingTimer);
            presenceTypingTimer = null;
        }
        if (!messageInput.value.trim()) {
            setPresenceTypingState(false);
            return;
        }
        setPresenceTypingState(true);
        presenceTypingTimer = setTimeout(() => {
            presenceTypingTimer = null;
            setPresenceTypingState(false);
        }, PRESENCE_TYPING_IDLE_MS);
    });

    if (attachTemplateBtn) {
        attachTemplateBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (!activeRecordId) {
                CRMUI.toast('Selecciona una conversación primero.', 'warning');
                return;
            }
            if (templatesMenuOpen && templatesMenuSource === 'button') {
                closeTemplatesPopover();
            } else {
                openTemplatesPopover('button', '');
            }
        });
    }

    document.addEventListener('click', (e) => {
        if (!templatesMenuOpen) return;
        if (
            templatesPopover && !templatesPopover.contains(e.target)
            && attachTemplateBtn && !attachTemplateBtn.contains(e.target)
            && e.target !== messageInput
        ) {
            closeTemplatesPopover();
        }
    });

    // Pausar / reactivar la IA para el prospecto activo
    if (autopilotToggle) {
        autopilotToggle.addEventListener('change', () => {
            if (!hasPerm('toggle_bot_lead')) {
                const current = activeRecordId ? CRMStore.getRecordById(activeRecordId) : null;
                autopilotToggle.checked = current ? !current.aiPaused : true;
                CRMUI.toast('No tienes permiso para pausar o activar el Asistente IA en este prospecto.', 'warning');
                return;
            }
            if (!activeRecordId) {
                autopilotToggle.checked = true;
                return;
            }
            const paused = !autopilotToggle.checked;
            CRMStore.updateRecord(
                activeRecordId,
                paused
                    ? { aiPaused: true, aiPausedAt: Date.now() }
                    : { aiPaused: false, handoffStatus: 'resolved' }
            );
            CRMUI.toast(
                paused ? 'Asistente IA pausado para este prospecto.' : 'Asistente IA reactivado para este prospecto.',
                paused ? 'info' : 'success'
            );
        });
    }

    filterChips.forEach(chip => {
        chip.addEventListener('click', () => {
            filterChips.forEach(c => c.classList.remove('active'));
            chip.classList.add('active');
            currentChannelFilter = chip.getAttribute('data-channel');
            renderConversationsList();
        });
    });

    ownerFilterChips.forEach(chip => {
        chip.addEventListener('click', () => {
            ownerFilterChips.forEach(c => c.classList.remove('active'));
            chip.classList.add('active');
            currentOwnerFilter = chip.getAttribute('data-owner-filter') || 'all';
            renderConversationsList();
        });
    });

    if (ctxOwnerSelect) {
        ctxOwnerSelect.addEventListener('change', () => {
            if (!hasPerm('view_leads')) {
                CRMUI.toast('No tienes permiso para editar este prospecto.', 'warning');
                return;
            }
            if (!activeRecordId || typeof CRMStore.assignLeadOwner !== 'function') return;
            const selectedUid = ctxOwnerSelect.value || null;
            const selectedName = selectedUid
                ? String((ctxOwnerSelect.options[ctxOwnerSelect.selectedIndex] && ctxOwnerSelect.options[ctxOwnerSelect.selectedIndex].textContent) || '').trim()
                : '';
            CRMStore.assignLeadOwner(activeRecordId, selectedUid, selectedName);
            renderConversationsList();
            CRMUI.toast(selectedUid ? `Prospecto asignado a ${selectedName || 'vendedor'}.` : 'Prospecto marcado como Sin asignar.', 'success');
        });
    }

    searchInput.addEventListener('input', renderConversationsList);

    document.getElementById('btn-update-ctx').addEventListener('click', () => {
        if (!hasPerm('view_leads')) {
            CRMUI.toast('No tienes permiso para actualizar prospectos.', 'warning');
            return;
        }
        if (!activeRecordId) return;
        const newStageKey = document.getElementById('ctx-stage-select').value;
        const newValue = parseFloat(document.getElementById('ctx-deal-value').value) || 0;

        const currentRec = CRMStore.getRecordById(activeRecordId);
        if (currentRec && currentRec.stageKey !== newStageKey) {
            CRMStore.moveLeadStage(activeRecordId, newStageKey);
        }
        if (ctxOwnerSelect && typeof CRMStore.assignLeadOwner === 'function') {
            const selectedUid = ctxOwnerSelect.value || null;
            const currentUid = currentRec && currentRec.ownerUid ? String(currentRec.ownerUid) : null;
            if (selectedUid !== currentUid) {
                const selectedName = selectedUid
                    ? String((ctxOwnerSelect.options[ctxOwnerSelect.selectedIndex] && ctxOwnerSelect.options[ctxOwnerSelect.selectedIndex].textContent) || '').trim()
                    : '';
                CRMStore.assignLeadOwner(activeRecordId, selectedUid, selectedName);
            }
        }
        CRMStore.updateRecord(activeRecordId, { value: newValue });

        const btn = document.getElementById('btn-update-ctx');
        const originalText = btn.textContent;
        btn.textContent = '✔ Sincronizado con Embudo';
        btn.style.background = '#10b981';
        setTimeout(() => {
            btn.textContent = originalText;
            btn.style.background = '';
        }, 1800);

        CRMUI.toast('Prospecto sincronizado con el embudo.', 'success');
        renderActiveConversation();
    });

    const taskInput = document.getElementById('ctx-task-input');
    function handleAddTask() {
        if (!hasPerm('view_leads')) {
            CRMUI.toast('No tienes permiso para agregar tareas a este prospecto.', 'warning');
            return;
        }
        const text = taskInput.value.trim();
        if (!text || !activeRecordId) return;
        CRMStore.addTask(activeRecordId, text);
        taskInput.value = '';
        renderActiveConversation();
        CRMUI.toast('Tarea agregada.', 'success');
    }

    document.getElementById('btn-add-ctx-task').addEventListener('click', handleAddTask);
    taskInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            handleAddTask();
        }
    });

    // =====================================================================
    // PANELES RETRÁCTILES EN CHATS (IZQUIERDO Y FICHA DERECHA <= 1280px)
    // =====================================================================
    function initRetractablePanels() {
        const workspace = document.querySelector('.inbox-workspace');
        const listToggleBtn = document.getElementById('btn-toggle-list-panel');
        const ctxToggleBtn = document.getElementById('btn-toggle-ctx-panel');
        const ctxCloseBtn = document.getElementById('btn-close-ctx-panel');
        const ctxBackdrop = document.getElementById('chat-ctx-backdrop');
        if (!workspace) return;

        const LIST_KEY = 'crm_chats_list_collapsed';
        const CTX_KEY = 'crm_chats_ctx_collapsed';
        const isDrawerViewport = () => window.innerWidth <= 1280;

        const readFlag = (key) => {
            try { return window.localStorage.getItem(key) === '1'; } catch (e) { return false; }
        };
        const writeFlag = (key, val) => {
            try { window.localStorage.setItem(key, val ? '1' : '0'); } catch (e) { /* ignore */ }
        };

        const syncBackdrop = () => {
            const drawerOpen = isDrawerViewport() && workspace.classList.contains('ctx-drawer-open');
            if (ctxBackdrop) ctxBackdrop.hidden = !drawerOpen;
            if (ctxToggleBtn) {
                const isOpen = isDrawerViewport()
                    ? workspace.classList.contains('ctx-drawer-open')
                    : !workspace.classList.contains('ctx-collapsed');
                ctxToggleBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
                ctxToggleBtn.classList.toggle('is-active', isOpen);
            }
            if (listToggleBtn) {
                const listOpen = !workspace.classList.contains('list-collapsed');
                listToggleBtn.setAttribute('aria-expanded', listOpen ? 'true' : 'false');
                listToggleBtn.classList.toggle('is-active', !listOpen);
            }
        };

        // Restaurar preferencia desktop inicial
        if (!isDrawerViewport()) {
            if (readFlag(LIST_KEY)) workspace.classList.add('list-collapsed');
            if (readFlag(CTX_KEY)) workspace.classList.add('ctx-collapsed');
        }
        syncBackdrop();

        if (listToggleBtn) {
            listToggleBtn.addEventListener('click', () => {
                const collapsed = workspace.classList.toggle('list-collapsed');
                if (!isDrawerViewport()) writeFlag(LIST_KEY, collapsed);
                syncBackdrop();
            });
        }

        if (ctxToggleBtn) {
            ctxToggleBtn.addEventListener('click', () => {
                if (isDrawerViewport()) {
                    workspace.classList.toggle('ctx-drawer-open');
                } else {
                    const collapsed = workspace.classList.toggle('ctx-collapsed');
                    writeFlag(CTX_KEY, collapsed);
                }
                syncBackdrop();
            });
        }

        const closeCtxPanel = () => {
            if (isDrawerViewport()) {
                workspace.classList.remove('ctx-drawer-open');
            } else {
                workspace.classList.add('ctx-collapsed');
                writeFlag(CTX_KEY, true);
            }
            syncBackdrop();
        };

        if (ctxCloseBtn) ctxCloseBtn.addEventListener('click', closeCtxPanel);
        if (ctxBackdrop) ctxBackdrop.addEventListener('click', closeCtxPanel);

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && workspace.classList.contains('ctx-drawer-open')) {
                workspace.classList.remove('ctx-drawer-open');
                syncBackdrop();
            }
        });

        window.addEventListener('resize', () => {
            if (!isDrawerViewport()) {
                workspace.classList.remove('ctx-drawer-open');
            }
            syncBackdrop();
        });
    }

    function refreshView() {
        renderConversationsList();
        renderActiveConversation();
        if (isStoreReady() && !hasRenderedChatsLoaded) {
            hasRenderedChatsLoaded = true;
            conversationsList.classList.add('crm-loaded-fade');
            setTimeout(() => conversationsList.classList.remove('crm-loaded-fade'), 220);
        }
    }

    window.addEventListener('crm:updated', refreshView);
    window.addEventListener('crm:ready', refreshView);
    window.addEventListener('crm:roles-updated', refreshView);
    window.addEventListener('crm:members-updated', refreshView);
    window.addEventListener('crm:templates-updated', () => {
        if (templatesMenuOpen) {
            renderTemplatesPopover(templatesFilterQuery);
        }
    });
    window.addEventListener('crm:auth-ready', () => {
        syncPresenceForActiveLead();
        renderActiveConversation();
    });
    window.addEventListener('beforeunload', () => {
        if (presenceLeadId && typeof CRMStore.clearPresence === 'function') {
            CRMStore.clearPresence(presenceLeadId);
        }
    });
    window.addEventListener('pagehide', () => {
        stopPresence(true);
    });

    initRetractablePanels();
    injectInternalNoteToggle();
    injectPresenceIndicator();
    refreshView();
});