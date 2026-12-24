document.addEventListener('DOMContentLoaded', () => {
    if (!window.CRMStore) {
        console.error('CRMStore no está cargado. Revisa pipeline.html');
        return;
    }
    if (!window.CRMUI) {
        console.error('CRMUI no está cargado. Agrega <script src="crmUI.js"></script> en pipeline.html');
        return;
    }

    // FASE E: alias para sanitización
    const escapeHTML = CRMUI.escapeHTML;

    let activeLeadId = null;
    let draggedLeadId = null;
    let isDragging = false;
    let onlyHotLeads = false;
    let onlyHandoffLeads = false;
    let currentOwnerFilter = 'all';
    let currentViewMode = 'kanban';
    let isPipelineEditMode = false;
    let stageEditDrafts = [];
    let draggedStageKey = null;
    let activeBotStageKey = null;

    const urlParams = new URLSearchParams(window.location.search);
    const initialLeadIdParam = urlParams.get('leadId');
    let pendingUrlLeadId = initialLeadIdParam ? String(initialLeadIdParam).trim() : null;
    let highlightedLeadId = pendingUrlLeadId;
    let pendingOpenNewModal = urlParams.get('new') === '1';

    const kanbanWrapper = document.querySelector('.kanban-wrapper');
    const kanbanBoard = document.getElementById('kanban-board');
    const drawerOverlay = document.getElementById('lead-drawer');
    const timelineFeed = document.getElementById('drawer-timeline');

    const channelClassMap = {
        whatsapp: { cls: 'wa', label: 'WhatsApp' },
        telegram: { cls: 'tg', label: 'Telegram' },
        instagram: { cls: 'ig', label: 'Instagram' },
        messenger: { cls: 'ms', label: 'Messenger' },
        facebook: { cls: 'ms', label: 'Messenger' },
        tiktok: { cls: 'tk', label: 'TikTok' }
    };

    function getChannelInfo(channel) {
        const key = String(channel || '').trim().toLowerCase();
        if (channelClassMap[key]) return channelClassMap[key];
        return {
            cls: 'tk',
            label: channel ? String(channel).trim() : 'Canal'
        };
    }

    function getUnreadCount(rec) {
        if (!rec) return 0;
        return Math.max(Number(rec.unread) || 0, Number(rec.unreadCount) || 0);
    }

    function getLeadScore(rec) {
        const raw = rec && rec.aiInterest != null ? rec.aiInterest : (rec ? rec.score : 0);
        const num = Number(raw);
        return Number.isFinite(num) ? Math.round(num) : 0;
    }

    function isHotLead(rec) {
        if (!rec || rec.stageKey === 'ganado' || rec.stageKey === 'perdido') return false;
        return Boolean(rec.hot) || rec.aiTemperature === 'caliente' || getLeadScore(rec) >= 80;
    }

    function getPendingTasksSummary(rec) {
        if (!rec || typeof CRMStore.getTasksForLead !== 'function') {
            return { count: 0, hasHighPriority: false };
        }
        const pending = CRMStore.getTasksForLead(rec.id).filter(t => !t.done);
        return {
            count: pending.length,
            hasHighPriority: pending.some(t => t.priority === 'high')
        };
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

    function canConfigurePipeline() {
        return isAdmin() || hasPerm('manage_team');
    }

    function applyPipelineRolePermissions() {
        const canCreate = hasPerm('create_leads');
        const openLeadModalBtn = document.getElementById('btn-open-lead-modal');
        if (openLeadModalBtn) {
            openLeadModalBtn.hidden = !canCreate;
            openLeadModalBtn.disabled = !canCreate;
        }

        const canConfig = canConfigurePipeline();
        const configPipelineBtn = document.getElementById('btn-open-pipeline-config');
        if (configPipelineBtn) {
            configPipelineBtn.hidden = !canConfig;
            configPipelineBtn.disabled = !canConfig;
        }
        const savePipelineEditBtn = document.getElementById('btn-save-pipeline-edit');
        if (savePipelineEditBtn) {
            savePipelineEditBtn.hidden = !canConfig || !isPipelineEditMode;
            savePipelineEditBtn.disabled = !canConfig;
        }
    }

    // =====================================================================
    // 1. INYECTAR CONTROLES PRÁCTICOS
    // =====================================================================
    function injectPracticalControls() {
        const drawerStageBadge = document.getElementById('drawer-stage');
        if (drawerStageBadge && !document.getElementById('drawer-stage-select')) {
            const stageWrapper = document.createElement('div');
            stageWrapper.style.marginTop = '6px';
            stageWrapper.innerHTML = `
                <label class="field-group">
                    <span>Mover a etapa del embudo</span>
                    <select id="drawer-stage-select"></select>
                </label>
            `;
            drawerStageBadge.insertAdjacentElement('afterend', stageWrapper);
        }

        const drawerHeader = document.querySelector('.drawer-left .drawer-header');
        if (drawerHeader && !document.getElementById('btn-save-drawer-top')) {
            const saveTopBtn = document.createElement('button');
            saveTopBtn.id = 'btn-save-drawer-top';
            saveTopBtn.type = 'button';
            saveTopBtn.className = 'btn-primary-crm';
            saveTopBtn.textContent = '💾 Guardar';
            saveTopBtn.title = 'Guardar cambios del prospecto';
            saveTopBtn.style.cssText = 'margin-left: 8px; font-size: 0.82rem; padding: 7px 14px;';
            saveTopBtn.addEventListener('click', () => {
                const original = document.getElementById('btn-save-drawer');
                if (original) original.click();
            });
            drawerHeader.appendChild(saveTopBtn);
        }
    }

    // =====================================================================
    // 2. RENDERIZADO UNIFICADO
    // =====================================================================
    function getLeadOwnerLabel(rec) {
        if (window.CRMStore && typeof window.CRMStore.getLeadOwnerLabel === 'function') {
            return window.CRMStore.getLeadOwnerLabel(rec);
        }
        if (!rec || !rec.ownerUid) return 'Sin asignar';
        return String(rec.ownerName || '').trim() || 'Sin asignar';
    }

    function populateDrawerOwnerSelect(rec) {
        const selectEl = document.getElementById('drawer-owner');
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

    function getFilteredRecords() {
        const query = (document.getElementById('search-leads')?.value || '').toLowerCase().trim();
        const myUid = window.CRMUser && window.CRMUser.uid ? String(window.CRMUser.uid) : '';
        return CRMStore.getRecords().filter(rec => {
            const ownerLabel = getLeadOwnerLabel(rec);
            const chInfo = getChannelInfo(rec.channel);
            const searchable = [
                rec.title,
                rec.contact,
                rec.company,
                rec.phone,
                rec.channel,
                chInfo.label,
                ownerLabel,
                ...(rec.tags || [])
            ].join(' ').toLowerCase();

            const matchesSearch = searchable.includes(query);
            const matchesHot = !onlyHotLeads || isHotLead(rec);
            const matchesHandoff = !onlyHandoffLeads || rec.handoffStatus === 'pending';
            const ownerUid = rec.ownerUid ? String(rec.ownerUid).trim() : '';
            const matchesOwner = currentOwnerFilter === 'all'
                || (currentOwnerFilter === 'mine' && Boolean(myUid && ownerUid === myUid))
                || (currentOwnerFilter === 'unassigned' && !ownerUid);
            return matchesSearch && matchesHot && matchesHandoff && matchesOwner;
        });
    }

    let hasRenderedPipelineLoaded = false;

    function renderKanbanSkeleton() {
        const globalTotalEl = document.getElementById('global-total');
        if (globalTotalEl) {
            globalTotalEl.innerHTML = '<span class="crm-skeleton crm-skeleton-inline" style="width: 72px; height: 14px;"></span>';
        }
        kanbanBoard.style.display = 'flex';
        kanbanBoard.innerHTML = Array.from({ length: 4 }, (_, colIdx) => {
            const cardCount = colIdx === 3 ? 1 : 2;
            const cardsHtml = Array.from({ length: cardCount }, () => `
                <div class="lead-card" aria-busy="true" style="cursor:default;pointer-events:none;">
                    <div class="card-top">
                        <span class="crm-skeleton crm-skeleton-pill" style="width: 68px; height: 18px;"></span>
                        <span class="crm-skeleton crm-skeleton-pill" style="width: 54px; height: 18px;"></span>
                    </div>
                    <span class="crm-skeleton" style="width: 85%; height: 14px; margin-bottom: 6px;"></span>
                    <span class="crm-skeleton" style="width: 62%; height: 11px; margin-bottom: 12px;"></span>
                    <div class="card-bottom">
                        <span class="crm-skeleton" style="width: 78px; height: 14px;"></span>
                        <span class="crm-skeleton" style="width: 54px; height: 11px;"></span>
                    </div>
                </div>
            `).join('');
            return `
                <div class="kanban-column" aria-busy="true">
                    <div class="column-header">
                        <div class="col-header-top">
                            <span class="crm-skeleton" style="width: 120px; height: 13px;"></span>
                            <span class="crm-skeleton crm-skeleton-pill" style="width: 24px; height: 18px;"></span>
                        </div>
                        <span class="crm-skeleton" style="width: 88px; height: 15px; margin-top: 6px;"></span>
                    </div>
                    <div class="column-cards">${cardsHtml}</div>
                </div>
            `;
        }).join('');
    }

    function renderPipeline() {
        const storeReady = typeof CRMStore.isReady === 'function' ? CRMStore.isReady() : true;
        if (!storeReady) {
            renderKanbanSkeleton();
            return;
        }

        const stages = CRMStore.getStages();
        const filteredRecords = getFilteredRecords();
        const globalTotalEl = document.getElementById('global-total');

        let activeTotal = 0;
        filteredRecords.forEach(r => {
            if (r.stageKey !== 'ganado' && r.stageKey !== 'perdido') {
                activeTotal += (parseFloat(r.value) || 0);
            }
        });
        if (globalTotalEl) {
            globalTotalEl.textContent = `$${activeTotal.toLocaleString('en-US')}`;
        }

        const totalUnread = CRMStore.getRecords().reduce((acc, r) => acc + getUnreadCount(r), 0);
        const railBadge = document.querySelector('.rail-badge');
        if (railBadge) {
            railBadge.textContent = totalUnread;
            railBadge.style.display = totalUnread > 0 ? 'flex' : 'none';
        }

        if (isPipelineEditMode) {
            renderPipelineEditBoard();
            return;
        }

        if (currentViewMode === 'list') {
            renderListView(stages, filteredRecords);
            return;
        }

        kanbanBoard.classList.remove('is-edit-mode');
        kanbanBoard.style.display = 'flex';
        kanbanBoard.innerHTML = '';

        const existingListView = document.getElementById('pipeline-list-view');
        if (existingListView) existingListView.remove();

        if (!hasRenderedPipelineLoaded) {
            hasRenderedPipelineLoaded = true;
            kanbanBoard.classList.add('crm-loaded-fade');
            setTimeout(() => kanbanBoard.classList.remove('crm-loaded-fade'), 220);
        }

        function getStageIndicator(stage) {
            if (!stage) return null;
            if (stage.aiMode === 'active') {
                return { cls: 'is-active', label: '⚡ IA activa' };
            }
            if (stage.aiMode === 'handoff') {
                return { cls: 'is-handoff', label: '🤝 Traspaso directo' };
            }
            if (stage.aiMode === 'paused') {
                return { cls: 'is-paused', label: '👤 Solo humano' };
            }
            if (stage.trigger && String(stage.trigger).trim()) {
                return { cls: '', label: String(stage.trigger).trim() };
            }
            return null;
        }

        stages.forEach(stage => {
            const stageRecords = filteredRecords.filter(r => r.stageKey === stage.key);
            const columnSum = stageRecords.reduce((sum, r) => sum + (parseFloat(r.value) || 0), 0);
            const indicator = getStageIndicator(stage);
            const indicatorTitle = stage.aiInstruction
                ? `Indicación IA: ${stage.aiInstruction}`
                : (indicator ? indicator.label : '');
            const indicatorHTML = indicator
                ? `<div class="stage-ai-indicator ${indicator.cls}" title="${escapeHTML(indicatorTitle)}">${escapeHTML(indicator.label)}</div>`
                : '';

            const col = document.createElement('div');
            col.className = 'kanban-column';
            col.setAttribute('data-stage', stage.key);

            const hasCustomColor = typeof stage.customColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(stage.customColor.trim());
            const headerBorderClass = hasCustomColor ? '' : (stage.borderClass || '');
            const headerBorderStyle = hasCustomColor
                ? ` style="border-top-color: ${escapeHTML(stage.customColor.trim())};"`
                : '';

            // FASE E: escapeHTML en stage.title (el usuario puede renombrar etapas)
            col.innerHTML = `
                <div class="column-header ${escapeHTML(headerBorderClass)}"${headerBorderStyle}>
                    <div class="col-header-top">
                        <h2>${escapeHTML(stage.title)}</h2>
                        <span class="lead-count">${stageRecords.length}</span>
                    </div>
                    <div class="col-header-meta">
                        <span class="column-total">$${columnSum.toLocaleString('en-US')} MXN</span>
                    </div>
                    ${indicatorHTML}
                </div>
                <div class="column-cards" id="col-${escapeHTML(stage.key)}"></div>
            `;

            const dropZone = col.querySelector('.column-cards');
            bindDropZoneEvents(dropZone);

            stageRecords.forEach(rec => {
                dropZone.appendChild(createLeadCardElement(rec));
            });

            kanbanBoard.appendChild(col);
        });

        if (isAdmin()) {
            const addStageColumn = document.createElement('div');
            addStageColumn.className = 'kanban-column add-stage-column';
            addStageColumn.innerHTML = `
                <button type="button" class="add-stage-btn" title="Agregar nueva etapa al embudo">
                    <span class="add-stage-icon">+</span>
                    <span>Nueva Etapa</span>
                </button>
            `;
            addStageColumn.querySelector('.add-stage-btn').addEventListener('click', async () => {
                const name = await CRMUI.prompt({
                    title: 'Nueva etapa del embudo',
                    label: 'Nombre de la etapa',
                    placeholder: 'Ej. Negociación, Cierre, Perdido…',
                    confirmText: 'Crear etapa'
                });
                if (!name) return;

                const result = CRMStore.addStage(name);
                if (!result) {
                    CRMUI.toast('No se pudo crear la etapa. El nombre está vacío o ya existe.', 'error');
                    return;
                }
                CRMUI.toast(`Etapa "${result.title}" creada.`, 'success');
            });
            kanbanBoard.appendChild(addStageColumn);
        }
    }

    function renderListView(stages, records) {
        kanbanBoard.style.display = 'none';
        let listContainer = document.getElementById('pipeline-list-view');
        if (!listContainer) {
            listContainer = document.createElement('div');
            listContainer.id = 'pipeline-list-view';
            kanbanWrapper.appendChild(listContainer);
        }

        const stageMap = {};
        stages.forEach(s => { stageMap[s.key] = s.title; });

        const rowsHTML = records.map(rec => {
            const chInfo = getChannelInfo(rec.channel);
            const score = getLeadScore(rec);
            const hot = isHotLead(rec);
            const unread = getUnreadCount(rec);
            const unreadLabel = unread > 9 ? '9+' : String(unread);
            const chatUrl = `chats.html?leadId=${encodeURIComponent(String(rec.id))}`;
            const handoffBadge = rec.handoffStatus === 'pending'
                ? ' <span class="card-handoff-badge">🤝 Esperando asesor</span>'
                : '';
            const unreadBadge = unread > 0
                ? `<a href="${chatUrl}" class="list-unread-badge" title="${unread} mensaje(s) sin leer — Abrir conversación">${unreadLabel}</a>`
                : '';

            return `
                <tr data-lead-id="${escapeHTML(String(rec.id))}" style="cursor: pointer;">
                    <td>
                        <strong>${escapeHTML(rec.title)}</strong>${handoffBadge}
                    </td>
                    <td>${escapeHTML(rec.contact)} • <span>${escapeHTML(rec.company)}</span></td>
                    <td><span>${escapeHTML(getLeadOwnerLabel(rec))}</span></td>
                    <td><span class="channel-tag ${chInfo.cls}">${escapeHTML(chInfo.label)}</span></td>
                    <td><strong>${escapeHTML(stageMap[rec.stageKey] || rec.stageKey)}</strong></td>
                    <td><strong>$${(parseFloat(rec.value) || 0).toLocaleString('en-US')} MXN</strong></td>
                    <td><span class="ai-score ${rec.stageKey === 'ganado' ? 'won-tag' : (hot ? 'hot' : 'warm')}">${rec.stageKey === 'ganado' ? '✔ Pagado' : `${escapeHTML(String(score))}% IA`}</span></td>
                    <td>${unreadBadge}</td>
                </tr>
            `;
        }).join('');

        listContainer.innerHTML = `
            <table style="min-width: 820px;">
                <thead>
                    <tr>
                        <th>Oportunidad</th>
                        <th>Contacto / Empresa</th>
                        <th>Responsable</th>
                        <th>Canal</th>
                        <th>Etapa</th>
                        <th>Presupuesto</th>
                        <th>Interés IA</th>
                        <th>Sin leer</th>
                    </tr>
                </thead>
                <tbody>${rowsHTML}</tbody>
            </table>
        `;

        listContainer.querySelectorAll('.list-unread-badge').forEach(link => {
            link.addEventListener('click', (e) => {
                e.stopPropagation();
            });
        });

        listContainer.querySelectorAll('tbody tr').forEach(tr => {
            tr.addEventListener('click', () => {
                openLeadDrawer(tr.getAttribute('data-lead-id'));
            });
        });
    }

    function createLeadCardElement(rec) {
        const isWon = rec.stageKey === 'ganado';
        const isHighlighted = highlightedLeadId && String(rec.id) === String(highlightedLeadId);
        const card = document.createElement('article');
        card.className = 'lead-card' + (isWon ? ' won' : '') + (isHighlighted ? ' lead-card-highlighted' : '');
        card.setAttribute('draggable', 'true');
        card.setAttribute('data-id', rec.id);

        const chInfo = getChannelInfo(rec.channel);
        const score = getLeadScore(rec);
        const hot = isHotLead(rec);
        const unread = getUnreadCount(rec);
        const unreadLabel = unread > 9 ? '9+' : String(unread);
        const chatUrl = `chats.html?leadId=${encodeURIComponent(String(rec.id))}`;
        const tasksSummary = getPendingTasksSummary(rec);

        const unreadBadgeHTML = unread > 0
            ? `<a href="${chatUrl}" class="card-unread-badge" title="${unread} mensaje(s) sin leer — Abrir conversación">${unreadLabel}</a>`
            : '';

        const scoreBadgeHTML = isWon
            ? `<span class="ai-score won-tag">✔ Pagado</span>`
            : `<span class="ai-score ${hot ? 'hot' : 'warm'}">${hot ? '🔥' : '⚡'} ${escapeHTML(String(score))}% IA</span>`;

        const signalsParts = [];
        if (rec.handoffStatus === 'pending') {
            signalsParts.push('<span class="card-handoff-badge">🤝 Esperando asesor</span>');
        }
        if (tasksSummary.count > 0) {
            const taskCls = tasksSummary.hasHighPriority ? 'card-tasks-pill is-high-priority' : 'card-tasks-pill';
            const taskIcon = tasksSummary.hasHighPriority ? '⚡' : '✅';
            signalsParts.push(`<span class="${taskCls}">${taskIcon} ${tasksSummary.count} ${tasksSummary.count === 1 ? 'tarea' : 'tareas'}</span>`);
        }
        const signalsHTML = signalsParts.length > 0
            ? `<div class="card-signals">${signalsParts.join('')}</div>`
            : '';

        const tagsHTML = (rec.tags || [])
            .map(t => `<span class="tag">${escapeHTML(t)}</span>`)
            .join('');

        const ownerLabel = getLeadOwnerLabel(rec);

        card.innerHTML = `
            ${unreadBadgeHTML}
            <div class="card-top">
                <span class="channel-tag ${chInfo.cls}">${escapeHTML(chInfo.label)}</span>
                ${scoreBadgeHTML}
            </div>
            <h3 class="lead-title">${escapeHTML(rec.title)}</h3>
            <p class="lead-company">${escapeHTML(rec.contact)} • ${escapeHTML(rec.company)}</p>
            <p class="lead-company" style="font-size:0.74rem;opacity:0.75;margin-top:2px;">👤 ${escapeHTML(ownerLabel)}</p>
            ${signalsHTML}
            ${tagsHTML ? `<div class="card-tags">${tagsHTML}</div>` : ''}
            <div class="card-bottom">
                <span class="deal-value">$${(parseFloat(rec.value) || 0).toLocaleString('en-US')} MXN</span>
                <span class="last-activity">${unread > 0 ? `💬 ${unread} sin leer` : 'Al día'}</span>
            </div>
        `;

        const unreadLink = card.querySelector('.card-unread-badge');
        if (unreadLink) {
            unreadLink.addEventListener('click', (e) => {
                e.stopPropagation();
            });
        }

        card.addEventListener('dragstart', () => {
            isDragging = true;
            draggedLeadId = rec.id;
            setTimeout(() => card.classList.add('dragging'), 0);
        });

        card.addEventListener('dragend', () => {
            card.classList.remove('dragging');
            draggedLeadId = null;
            setTimeout(() => { isDragging = false; }, 50);
        });

        card.addEventListener('click', () => {
            if (!isDragging) openLeadDrawer(rec.id);
        });

        return card;
    }

    function bindDropZoneEvents(zone) {
        zone.addEventListener('dragover', (e) => {
            e.preventDefault();
            zone.classList.add('drag-over');
        });

        zone.addEventListener('dragleave', (e) => {
            if (e.relatedTarget && zone.contains(e.relatedTarget)) {
                return;
            }
            zone.classList.remove('drag-over');
        });

        zone.addEventListener('drop', (e) => {
            e.preventDefault();
            zone.classList.remove('drag-over');
            if (!draggedLeadId) return;

            const targetStageKey = zone.closest('.kanban-column').getAttribute('data-stage');
            if (!targetStageKey) return;
            CRMStore.moveLeadStage(draggedLeadId, targetStageKey);
        });
    }

    // =====================================================================
    // 3. FICHA DEL PROSPECTO
    // =====================================================================
    function renderDrawerTimeline(rec) {
        const score = getLeadScore(rec);
        timelineFeed.innerHTML = `
            <div class="system-event">✨ Prospecto analizado por IA • Interés ${escapeHTML(String(score))}%</div>
            <div class="note-card">
                <strong>Nota principal:</strong>
                <p>${escapeHTML(rec.notes || 'Sin notas registradas.')}</p>
            </div>
        `;

        (rec.messages || []).forEach(msg => {
            if (msg.sender === 'client') {
                const incoming = document.createElement('div');
                incoming.className = 'system-event';
                incoming.style.alignSelf = 'flex-start';
                incoming.textContent = `👤 ${(rec.contact || 'Cliente').split(' ')[0]}: ${msg.text}`;
                timelineFeed.appendChild(incoming);
            } else {
                const bubble = document.createElement('div');
                bubble.className = 'chat-sent-bubble';
                bubble.textContent = msg.text;

                const timeStr = msg.time ? String(msg.time).trim() : '';
                const rawAuthor = msg.authorName || msg.senderName;
                const author = msg.sender === 'bot'
                    ? 'Asistente IA'
                    : (rawAuthor ? `Respondido por ${rawAuthor}` : 'Asesor');
                const sig = document.createElement('div');
                sig.style.cssText = 'font-size: 0.68rem; opacity: 0.78; margin-top: 4px; text-align: right;';
                sig.textContent = timeStr ? `${author} · ${timeStr}` : author;
                bubble.appendChild(sig);

                timelineFeed.appendChild(bubble);
            }
        });

        (rec.history || []).forEach(item => {
            const meta = [item.authorName, item.time].filter(Boolean).join(' · ');
            if (item.type === 'note') {
                const note = document.createElement('div');
                note.className = 'note-card';
                const metaHtml = meta
                    ? ` <span style="font-weight:500;opacity:0.72;font-size:0.76rem;">(${escapeHTML(meta)})</span>`
                    : '';
                note.innerHTML = `<strong>Nota interna${metaHtml}:</strong><p>${escapeHTML(item.text)}</p>`;
                timelineFeed.appendChild(note);
            } else if (item.type === 'system') {
                const sys = document.createElement('div');
                sys.className = 'system-event';
                sys.textContent = meta ? `${item.text} (${meta})` : item.text;
                timelineFeed.appendChild(sys);
            }
        });

        timelineFeed.scrollTop = timelineFeed.scrollHeight;
    }

    function renderDrawerTasks(rec) {
        const listEl = document.getElementById('drawer-tasks-list');
        if (!listEl || !rec) return;
        listEl.replaceChildren();

        const tasks = typeof CRMStore.getTasksForLead === 'function'
            ? CRMStore.getTasksForLead(rec.id)
            : [];

        if (tasks.length === 0) {
            const empty = document.createElement('li');
            empty.className = 'drawer-tasks-empty';
            empty.textContent = 'Sin tareas registradas para este prospecto.';
            listEl.appendChild(empty);
            return;
        }

        tasks.forEach((task) => {
            const li = document.createElement('li');
            li.className = 'drawer-task-item' + (task.done ? ' is-done' : '');

            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = Boolean(task.done);
            cb.addEventListener('change', () => {
                if (typeof CRMStore.toggleTask === 'function') {
                    CRMStore.toggleTask(rec.id, task.id);
                    const updated = CRMStore.getRecordById(rec.id);
                    if (updated) renderDrawerTasks(updated);
                }
            });

            const span = document.createElement('span');
            span.textContent = task.priority === 'high' && !task.done
                ? `⚡ ${task.text}`
                : task.text;

            if (task.authorName) {
                const authorEl = document.createElement('small');
                authorEl.textContent = ` · ${task.authorName}`;
                authorEl.style.cssText = 'font-size:0.72rem;opacity:0.62;';
                span.appendChild(authorEl);
            }

            li.append(cb, span);
            listEl.appendChild(li);
        });
    }

    function openLeadDrawer(leadId) {
        const rec = CRMStore.getRecordById(leadId);
        if (!rec) {
            console.warn('[pipeline] Prospecto no encontrado:', leadId);
            return;
        }

        activeLeadId = rec.id;
        const chInfo = getChannelInfo(rec.channel);

        document.getElementById('drawer-id').textContent = `Prospecto #${rec.id}`;
        document.getElementById('drawer-title').textContent = rec.title;
        document.getElementById('drawer-stage').textContent = CRMStore.getStageTitle(rec.stageKey);
        document.getElementById('drawer-value').value = rec.value;
        populateDrawerOwnerSelect(rec);
        document.getElementById('drawer-score').value = `${getLeadScore(rec)}%`;
        document.getElementById('drawer-contact').value = rec.contact;
        document.getElementById('drawer-company').value = rec.company;
        document.getElementById('drawer-phone').value = rec.phone;
        document.getElementById('drawer-email').value = rec.email;
        document.getElementById('drawer-channel').textContent = `Canal: ${chInfo.label}`;

        const openChatBtn = document.getElementById('btn-open-chat-drawer');
        if (openChatBtn) {
            openChatBtn.href = `chats.html?leadId=${encodeURIComponent(String(rec.id))}`;
        }

        const stageSelect = document.getElementById('drawer-stage-select');
        if (stageSelect) {
            stageSelect.innerHTML = CRMStore.getStages().map(s =>
                `<option value="${escapeHTML(s.key)}" ${s.key === rec.stageKey ? 'selected' : ''}>${escapeHTML(s.title)}</option>`
            ).join('');
        }

        renderDrawerTasks(rec);
        renderDrawerTimeline(rec);
        drawerOverlay.hidden = false;
    }

    function closeLeadDrawer() {
        drawerOverlay.hidden = true;
        activeLeadId = null;
    }

    document.getElementById('btn-close-drawer').addEventListener('click', closeLeadDrawer);
    drawerOverlay.addEventListener('click', (e) => {
        if (e.target === drawerOverlay) closeLeadDrawer();
    });

    document.addEventListener('change', (e) => {
        if (e.target && e.target.id === 'drawer-stage-select' && activeLeadId) {
            const updated = CRMStore.moveLeadStage(activeLeadId, e.target.value);
            if (updated) {
                document.getElementById('drawer-stage').textContent = CRMStore.getStageTitle(updated.stageKey);
                renderDrawerTimeline(updated);
                CRMUI.toast('Etapa actualizada.', 'success');
            }
        }
    });

    document.getElementById('btn-save-drawer').addEventListener('click', () => {
        if (!activeLeadId) return;

        const ownerSelect = document.getElementById('drawer-owner');
        const currentRec = CRMStore.getRecordById(activeLeadId);
        if (ownerSelect && typeof CRMStore.assignLeadOwner === 'function') {
            const selectedUid = ownerSelect.value || null;
            const currentUid = currentRec && currentRec.ownerUid ? String(currentRec.ownerUid) : null;
            if (selectedUid !== currentUid) {
                const selectedName = selectedUid
                    ? String((ownerSelect.options[ownerSelect.selectedIndex] && ownerSelect.options[ownerSelect.selectedIndex].textContent) || '').trim()
                    : '';
                CRMStore.assignLeadOwner(activeLeadId, selectedUid, selectedName);
            }
        }

        const updated = CRMStore.updateRecord(activeLeadId, {
            value: parseFloat(document.getElementById('drawer-value').value) || 0,
            contact: document.getElementById('drawer-contact').value.trim(),
            company: document.getElementById('drawer-company').value.trim(),
            phone: document.getElementById('drawer-phone').value.trim(),
            email: document.getElementById('drawer-email').value.trim()
        });

        if (updated) {
            renderDrawerTimeline(updated);
            CRMUI.toast('Cambios guardados.', 'success');
        }
    });

    // =====================================================================
    // 4. COMPOSITOR EXCLUSIVO DE NOTAS INTERNAS
    // =====================================================================
    const composerTextarea = document.getElementById('composer-text');

    function sendTimelineEntry() {
        const text = composerTextarea.value.trim();
        if (!text || !activeLeadId) return;

        const updated = CRMStore.addNote(activeLeadId, text);
        composerTextarea.value = '';
        if (updated) {
            renderDrawerTimeline(updated);
            CRMUI.toast('Nota interna guardada.', 'success');
        }
    }

    document.getElementById('btn-send-timeline').addEventListener('click', sendTimelineEntry);
    composerTextarea.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendTimelineEntry();
        }
    });

    // =====================================================================
    // 5. CONTROLES SUPERIORES
    // =====================================================================
    document.getElementById('search-leads').addEventListener('input', renderPipeline);

    const filterHandoffBtn = document.getElementById('btn-filter-handoff');
    if (filterHandoffBtn) {
        filterHandoffBtn.addEventListener('click', () => {
            onlyHandoffLeads = !onlyHandoffLeads;
            filterHandoffBtn.classList.toggle('active-filter', onlyHandoffLeads);
            renderPipeline();
        });
    }

    const filterAiBtn = document.getElementById('btn-filter-ai');
    filterAiBtn.addEventListener('click', () => {
        onlyHotLeads = !onlyHotLeads;
        filterAiBtn.classList.toggle('active-filter', onlyHotLeads);
        renderPipeline();
    });

    const viewBtns = document.querySelectorAll('#pipeline-view-switcher .view-btn');
    viewBtns.forEach((btn, idx) => {
        btn.addEventListener('click', () => {
            viewBtns.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            currentViewMode = idx === 1 ? 'list' : 'kanban';
            renderPipeline();
        });
    });

    const ownerFilterBtns = document.querySelectorAll('#pipeline-owner-filter .view-btn');
    ownerFilterBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
            ownerFilterBtns.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            currentOwnerFilter = btn.getAttribute('data-owner-filter') || 'all';
            renderPipeline();
        });
    });

    const modal = document.getElementById('modal-new-lead');
    const newLeadForm = document.getElementById('form-new-lead');

    function openNewLeadModal() {
        if (!hasPerm('create_leads')) {
            CRMUI.toast('No tienes permiso para crear prospectos.', 'warning');
            return;
        }
        modal.hidden = false;
        document.getElementById('input-lead-title').focus();
    }

    document.getElementById('btn-open-lead-modal').addEventListener('click', openNewLeadModal);

    function closeModal() {
        modal.hidden = true;
        newLeadForm.reset();
    }

    document.getElementById('btn-close-modal').addEventListener('click', closeModal);
    document.getElementById('btn-cancel-modal').addEventListener('click', closeModal);
    modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });

    newLeadForm.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!hasPerm('create_leads')) {
            closeModal();
            CRMUI.toast('No tienes permiso para crear prospectos.', 'warning');
            return;
        }
        CRMStore.addRecord({
            title: document.getElementById('input-lead-title').value.trim(),
            contact: document.getElementById('input-lead-contact').value.trim(),
            company: document.getElementById('input-lead-company').value.trim(),
            value: document.getElementById('input-lead-value').value,
            channel: document.getElementById('input-lead-channel').value
        });
        closeModal();
        CRMUI.toast('Prospecto creado correctamente.', 'success');
    });

    // =====================================================================
    // 5B. MODO EDICIÓN EN VIVO SOBRE EL TABLERO Y PANEL COMPACTO DE BOT
    // =====================================================================
    const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

    const openConfigBtn = document.getElementById('btn-open-pipeline-config');
    const saveEditBtn = document.getElementById('btn-save-pipeline-edit');

    const botModal = document.getElementById('modal-stage-bot');
    const botForm = document.getElementById('form-stage-bot');
    const botStageNameEl = document.getElementById('stage-bot-stage-name');
    const botAiModeSelect = document.getElementById('stage-bot-ai-mode');
    const botInstrInput = document.getElementById('stage-bot-instruction');
    const botInstrCounter = document.getElementById('stage-bot-instr-counter');
    const botAssignModeSelect = document.getElementById('stage-bot-assign-mode');
    const botAssigneesWrap = document.getElementById('stage-bot-assignees-wrap');
    const botAssigneesList = document.getElementById('stage-bot-assignees-list');
    const botAssignHint = document.getElementById('stage-bot-assign-hint');
    const closeBotBtn = document.getElementById('btn-close-stage-bot');
    const cancelBotBtn = document.getElementById('btn-cancel-stage-bot');

    function getDefaultAiModeForStage(stage) {
        if (stage && (stage.aiMode === 'active' || stage.aiMode === 'handoff' || stage.aiMode === 'paused')) {
            return stage.aiMode;
        }
        if (stage && (stage.key === 'ganado' || stage.key === 'perdido')) {
            return 'paused';
        }
        return 'active';
    }

    function normalizeDraftAutoAssign(raw) {
        const src = raw && typeof raw === 'object' ? raw : {};
        let mode = src.mode === 'assignees' ? 'assignees' : 'manual';
        let list = Array.isArray(src.assigneeUids) ? src.assigneeUids.slice() : [];
        if (src.mode === 'user' && typeof src.uid === 'string' && src.uid.trim()) {
            mode = 'assignees';
            list = [src.uid.trim()];
        }
        const cleanList = Array.from(new Set(list.map((u) => String(u || '').trim()).filter(Boolean)));
        const lastIdx = Number.isInteger(Number(src.lastAssignedIndex)) && Number(src.lastAssignedIndex) >= 0
            ? Number(src.lastAssignedIndex)
            : 0;
        if (mode === 'assignees' && cleanList.length > 0) {
            return { mode: 'assignees', assigneeUids: cleanList, lastAssignedIndex: lastIdx };
        }
        return { mode: 'manual', assigneeUids: [], lastAssignedIndex: 0 };
    }

    function buildStageEditDrafts() {
        return CRMStore.getStages().map((stage, idx) => {
            const customColor = typeof stage.customColor === 'string' && HEX_COLOR_RE.test(stage.customColor.trim())
                ? stage.customColor.trim().toLowerCase()
                : '';
            const autoAssign = normalizeDraftAutoAssign(stage.autoAssign);
            const hasBotConfig = Boolean(
                stage.aiMode
                || (stage.aiInstruction && String(stage.aiInstruction).trim())
                || (autoAssign.mode === 'assignees' && autoAssign.assigneeUids.length > 0)
            );
            return {
                key: stage.key,
                title: String(stage.title || ''),
                order: idx,
                borderClass: stage.borderClass || '',
                customColor,
                aiMode: getDefaultAiModeForStage(stage),
                aiInstruction: typeof stage.aiInstruction === 'string' ? stage.aiInstruction.slice(0, 120) : '',
                autoAssign,
                hasBotConfig
            };
        });
    }

    function getAiModeBadgeText(aiMode) {
        if (aiMode === 'handoff') return '🤝 Traspaso inmediato a asesor';
        if (aiMode === 'paused') return '👤 IA apagada (solo humano)';
        return '⚡ IA activa (responde y califica)';
    }

    function describeDraftAutoAssign(autoAssign) {
        if (!autoAssign || autoAssign.mode !== 'assignees' || !Array.isArray(autoAssign.assigneeUids) || autoAssign.assigneeUids.length === 0) {
            return 'Reparto: Manual';
        }
        const members = typeof CRMStore.getMembers === 'function' ? CRMStore.getMembers() : [];
        const byUid = new Map(members.filter((m) => m && m.uid).map((m) => [String(m.uid), String(m.name || m.email || m.uid).trim()]));
        const names = autoAssign.assigneeUids.map((uid) => byUid.get(uid) || 'Asesor');
        if (names.length === 1) {
            return `Responsable fijo: ${names[0]}`;
        }
        return `Reparto por turnos (${names.length}): ${names.join(', ')}`;
    }

    function renderPipelineEditBoard() {
        const existingListView = document.getElementById('pipeline-list-view');
        if (existingListView) existingListView.remove();

        kanbanBoard.classList.add('is-edit-mode');
        kanbanBoard.style.display = 'flex';
        kanbanBoard.replaceChildren();

        stageEditDrafts.forEach((draft, idx) => {
            draft.order = idx;

            const col = document.createElement('div');
            col.className = 'kanban-column is-editing-col';
            col.setAttribute('data-stage', draft.key);
            col.draggable = false;

            // Cabecera editable
            const header = document.createElement('div');
            header.className = `column-header col-edit-header${draft.customColor ? '' : (draft.borderClass ? ` ${draft.borderClass}` : '')}`;
            if (draft.customColor) {
                header.style.borderTopColor = draft.customColor;
            }

            const topRow = document.createElement('div');
            topRow.className = 'col-edit-top';

            const handle = document.createElement('span');
            handle.className = 'col-drag-handle';
            handle.textContent = '⠿';
            handle.title = 'Arrastra para reordenar esta etapa';
            handle.setAttribute('aria-label', 'Arrastrar para reordenar etapa');

            handle.addEventListener('mousedown', () => { col.draggable = true; });
            handle.addEventListener('mouseup', () => { col.draggable = false; });

            const titleInput = document.createElement('input');
            titleInput.type = 'text';
            titleInput.className = 'col-title-input';
            titleInput.maxLength = 80;
            titleInput.value = draft.title;
            titleInput.placeholder = 'Nombre de etapa';
            titleInput.setAttribute('aria-label', `Nombre de la etapa ${draft.key}`);
            titleInput.addEventListener('input', () => {
                draft.title = titleInput.value;
            });

            topRow.append(handle, titleInput);

            // Controles de color de borde/acento (nunca fondo de texto)
            const colorRow = document.createElement('div');
            colorRow.className = 'col-color-controls';

            const defaultColorBtn = document.createElement('button');
            defaultColorBtn.type = 'button';
            defaultColorBtn.className = `btn-color-default${!draft.customColor ? ' is-active' : ''}`;
            defaultColorBtn.textContent = 'Predeterminado';
            defaultColorBtn.title = 'Usar el color del tema';

            const colorPicker = document.createElement('input');
            colorPicker.type = 'color';
            colorPicker.className = 'col-color-picker';
            colorPicker.value = draft.customColor || '#78716c';
            colorPicker.title = 'Elegir color de borde';
            colorPicker.setAttribute('aria-label', 'Selector de color de borde');

            const hexInput = document.createElement('input');
            hexInput.type = 'text';
            hexInput.className = 'col-color-hex';
            hexInput.maxLength = 7;
            hexInput.placeholder = '#RRGGBB';
            hexInput.value = draft.customColor;
            hexInput.setAttribute('aria-label', 'Código hexadecimal de color');

            const applyHeaderColor = (hexVal) => {
                const clean = typeof hexVal === 'string' && HEX_COLOR_RE.test(hexVal.trim())
                    ? hexVal.trim().toLowerCase()
                    : '';
                draft.customColor = clean;
                if (clean) {
                    header.style.borderTopColor = clean;
                    defaultColorBtn.classList.remove('is-active');
                    colorPicker.value = clean;
                } else {
                    header.style.borderTopColor = '';
                    defaultColorBtn.classList.add('is-active');
                }
            };

            defaultColorBtn.addEventListener('click', () => {
                hexInput.value = '';
                applyHeaderColor('');
            });

            colorPicker.addEventListener('input', () => {
                const nextHex = colorPicker.value.toLowerCase();
                hexInput.value = nextHex;
                applyHeaderColor(nextHex);
            });

            hexInput.addEventListener('input', () => {
                const raw = hexInput.value.trim();
                if (!raw) {
                    applyHeaderColor('');
                    return;
                }
                const candidate = raw.startsWith('#') ? raw : `#${raw}`;
                if (HEX_COLOR_RE.test(candidate)) {
                    applyHeaderColor(candidate);
                }
            });

            hexInput.addEventListener('blur', () => {
                hexInput.value = draft.customColor;
            });

            colorRow.append(defaultColorBtn, colorPicker, hexInput);
            header.append(topRow, colorRow);

            // Cuerpo vacío (sin tarjetas): resumen de bot y botón "+ Agregar bot" / "⚙️ Editar bot"
            const body = document.createElement('div');
            body.className = 'col-edit-body';

            if (draft.hasBotConfig) {
                const summary = document.createElement('div');
                summary.className = 'stage-bot-summary';

                const headLine = document.createElement('div');
                headLine.className = 'stage-bot-summary-head';
                headLine.textContent = getAiModeBadgeText(draft.aiMode);
                summary.appendChild(headLine);

                if (draft.aiInstruction && draft.aiInstruction.trim()) {
                    const instrLine = document.createElement('div');
                    instrLine.className = 'stage-bot-summary-line';
                    instrLine.textContent = `Indicación: "${draft.aiInstruction.trim()}"`;
                    summary.appendChild(instrLine);
                }

                const assignLine = document.createElement('div');
                assignLine.className = 'stage-bot-summary-line';
                assignLine.textContent = describeDraftAutoAssign(draft.autoAssign);
                summary.appendChild(assignLine);

                body.appendChild(summary);
            } else {
                const emptyBox = document.createElement('div');
                emptyBox.className = 'stage-bot-empty';
                emptyBox.textContent = 'Sin automatización configurada en esta etapa.';
                body.appendChild(emptyBox);
            }

            const botBtn = document.createElement('button');
            botBtn.type = 'button';
            botBtn.className = 'btn-secondary btn-stage-bot';
            botBtn.textContent = draft.hasBotConfig ? '⚙️ Editar bot' : '+ Agregar bot';
            botBtn.addEventListener('click', () => openStageBotModal(draft.key));
            body.appendChild(botBtn);

            // Eventos drag-and-drop de reordenamiento de columnas
            col.addEventListener('dragstart', (e) => {
                if (!col.draggable) {
                    e.preventDefault();
                    return;
                }
                draggedStageKey = draft.key;
                if (e.dataTransfer) {
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', draft.key);
                }
                setTimeout(() => col.classList.add('col-dragging'), 0);
            });

            col.addEventListener('dragend', () => {
                col.draggable = false;
                col.classList.remove('col-dragging');
                draggedStageKey = null;
                kanbanBoard.querySelectorAll('.col-drag-over').forEach((el) => el.classList.remove('col-drag-over'));
            });

            col.addEventListener('dragover', (e) => {
                if (!draggedStageKey || draggedStageKey === draft.key) return;
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
                col.classList.add('col-drag-over');
            });

            col.addEventListener('dragleave', (e) => {
                if (e.relatedTarget && col.contains(e.relatedTarget)) return;
                col.classList.remove('col-drag-over');
            });

            col.addEventListener('drop', (e) => {
                if (!draggedStageKey || draggedStageKey === draft.key) return;
                e.preventDefault();
                col.classList.remove('col-drag-over');
                const fromIdx = stageEditDrafts.findIndex((s) => s.key === draggedStageKey);
                const toIdx = stageEditDrafts.findIndex((s) => s.key === draft.key);
                if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return;
                const [moved] = stageEditDrafts.splice(fromIdx, 1);
                stageEditDrafts.splice(toIdx, 0, moved);
                stageEditDrafts.forEach((item, i) => { item.order = i; });
                draggedStageKey = null;
                renderPipelineEditBoard();
            });

            col.append(header, body);
            kanbanBoard.appendChild(col);
        });
    }

    function enterPipelineEditMode() {
        if (!canConfigurePipeline()) {
            CRMUI.toast('No tienes permiso para configurar el embudo.', 'warning');
            return;
        }
        if (currentViewMode === 'list') {
            currentViewMode = 'kanban';
            viewBtns.forEach((b, i) => b.classList.toggle('active', i === 0));
        }
        stageEditDrafts = buildStageEditDrafts();
        isPipelineEditMode = true;
        if (openConfigBtn) {
            openConfigBtn.textContent = '✕ Salir';
            openConfigBtn.classList.add('is-exit-edit');
        }
        if (saveEditBtn) {
            saveEditBtn.hidden = false;
        }
        renderPipelineEditBoard();
    }

    function exitPipelineEditMode() {
        isPipelineEditMode = false;
        stageEditDrafts = [];
        draggedStageKey = null;
        closeStageBotModal();
        if (openConfigBtn) {
            openConfigBtn.textContent = '⚙️ Configurar embudo';
            openConfigBtn.classList.remove('is-exit-edit');
        }
        if (saveEditBtn) {
            saveEditBtn.hidden = true;
        }
        renderPipeline();
    }

    async function savePipelineEditChanges() {
        if (!canConfigurePipeline() || typeof CRMStore.updateStageConfig !== 'function') {
            CRMUI.toast('No tienes permiso para guardar la configuración del embudo.', 'warning');
            return;
        }

        for (let i = 0; i < stageEditDrafts.length; i += 1) {
            const draft = stageEditDrafts[i];
            if (!draft.title || !draft.title.trim()) {
                CRMUI.toast('Todas las etapas deben tener un nombre visible.', 'warning');
                const inputEl = kanbanBoard.querySelector(`.kanban-column[data-stage="${CSS.escape(draft.key)}"] .col-title-input`);
                if (inputEl) inputEl.focus();
                return;
            }
        }

        const originalLabel = saveEditBtn ? saveEditBtn.textContent : 'Guardar cambios';
        if (saveEditBtn) {
            saveEditBtn.disabled = true;
            saveEditBtn.textContent = 'Guardando…';
        }

        try {
            await Promise.all(
                stageEditDrafts.map((draft, idx) => CRMStore.updateStageConfig(draft.key, {
                    title: draft.title.trim(),
                    order: idx,
                    customColor: draft.customColor,
                    aiMode: draft.aiMode,
                    aiInstruction: draft.aiInstruction,
                    autoAssign: draft.autoAssign
                }))
            );
            exitPipelineEditMode();
            CRMUI.toast('Configuración del embudo guardada correctamente.', 'success');
        } catch (err) {
            console.error('[pipeline] Error guardando configuración del embudo:', err);
            CRMUI.toast((err && err.message) || 'No se pudo guardar la configuración del embudo.', 'error');
        } finally {
            if (saveEditBtn) {
                saveEditBtn.disabled = false;
                saveEditBtn.textContent = originalLabel;
            }
        }
    }

    function updateBotAssignHint() {
        if (!botAssignHint || !botAssigneesList) return;
        const checkedCount = botAssigneesList.querySelectorAll('input[type="checkbox"]:checked').length;
        if (checkedCount === 0) {
            botAssignHint.textContent = 'Selecciona al menos 1 asesor para activar la asignación automática.';
        } else if (checkedCount === 1) {
            botAssignHint.textContent = '1 asesor seleccionado: se asignará siempre a esta persona.';
        } else {
            botAssignHint.textContent = `${checkedCount} asesores seleccionados: se repartirán equitativamente por turnos.`;
        }
    }

    function syncBotAssigneesVisibility() {
        if (!botAssigneesWrap || !botAssignModeSelect) return;
        botAssigneesWrap.hidden = botAssignModeSelect.value !== 'assignees';
        updateBotAssignHint();
    }

    function openStageBotModal(stageKey) {
        if (!botModal) return;
        const draft = stageEditDrafts.find((s) => s.key === stageKey);
        if (!draft) return;

        activeBotStageKey = draft.key;
        if (botStageNameEl) {
            botStageNameEl.textContent = `Etapa: ${draft.title || draft.key}`;
        }
        if (botAiModeSelect) {
            botAiModeSelect.value = draft.aiMode || 'active';
        }
        if (botInstrInput) {
            botInstrInput.value = draft.aiInstruction || '';
        }
        if (botInstrCounter) {
            botInstrCounter.textContent = `${(draft.aiInstruction || '').length}/120`;
        }
        if (botAssignModeSelect) {
            botAssignModeSelect.value = draft.autoAssign && draft.autoAssign.mode === 'assignees'
                ? 'assignees'
                : 'manual';
        }

        if (botAssigneesList) {
            const members = typeof CRMStore.getMembers === 'function' ? CRMStore.getMembers() : [];
            const selectedSet = new Set(
                (draft.autoAssign && Array.isArray(draft.autoAssign.assigneeUids))
                    ? draft.autoAssign.assigneeUids
                    : []
            );
            botAssigneesList.replaceChildren();

            if (members.length === 0) {
                const empty = document.createElement('div');
                empty.className = 'bot-assign-hint';
                empty.textContent = 'No hay integrantes registrados en el equipo.';
                botAssigneesList.appendChild(empty);
            } else {
                members.forEach((m) => {
                    if (!m || !m.uid) return;
                    const uid = String(m.uid).trim();
                    const labelEl = document.createElement('label');
                    labelEl.className = 'bot-assignee-item';

                    const cb = document.createElement('input');
                    cb.type = 'checkbox';
                    cb.value = uid;
                    cb.checked = selectedSet.has(uid);
                    cb.addEventListener('change', updateBotAssignHint);

                    const nameSpan = document.createElement('span');
                    nameSpan.textContent = String(m.name || m.email || uid).trim();

                    labelEl.append(cb, nameSpan);
                    botAssigneesList.appendChild(labelEl);
                });
            }
        }

        syncBotAssigneesVisibility();
        botModal.hidden = false;
    }

    function closeStageBotModal() {
        activeBotStageKey = null;
        if (botModal) botModal.hidden = true;
    }

    if (openConfigBtn) {
        openConfigBtn.addEventListener('click', () => {
            if (isPipelineEditMode) {
                exitPipelineEditMode();
            } else {
                enterPipelineEditMode();
            }
        });
    }

    if (saveEditBtn) {
        saveEditBtn.addEventListener('click', savePipelineEditChanges);
    }

    if (botInstrInput && botInstrCounter) {
        botInstrInput.addEventListener('input', () => {
            botInstrCounter.textContent = `${botInstrInput.value.length}/120`;
        });
    }

    if (botAssignModeSelect) {
        botAssignModeSelect.addEventListener('change', syncBotAssigneesVisibility);
    }

    if (closeBotBtn) closeBotBtn.addEventListener('click', closeStageBotModal);
    if (cancelBotBtn) cancelBotBtn.addEventListener('click', closeStageBotModal);
    if (botModal) {
        botModal.addEventListener('click', (e) => {
            if (e.target === botModal) closeStageBotModal();
        });
    }

    if (botForm) {
        botForm.addEventListener('submit', (e) => {
            e.preventDefault();
            if (!activeBotStageKey) return;
            const draft = stageEditDrafts.find((s) => s.key === activeBotStageKey);
            if (!draft) return;

            const aiMode = botAiModeSelect ? botAiModeSelect.value : 'active';
            const aiInstruction = botInstrInput ? botInstrInput.value.trim().slice(0, 120) : '';
            const assignMode = botAssignModeSelect ? botAssignModeSelect.value : 'manual';

            let assigneeUids = [];
            if (assignMode === 'assignees' && botAssigneesList) {
                assigneeUids = Array.from(botAssigneesList.querySelectorAll('input[type="checkbox"]:checked'))
                    .map((cb) => String(cb.value || '').trim())
                    .filter(Boolean);
                if (assigneeUids.length === 0) {
                    CRMUI.toast('Selecciona al menos un asesor para el reparto automático.', 'warning');
                    return;
                }
            }

            const prevUidsKey = (draft.autoAssign && Array.isArray(draft.autoAssign.assigneeUids))
                ? draft.autoAssign.assigneeUids.join(',')
                : '';
            const nextUidsKey = assigneeUids.join(',');
            const preservedIndex = prevUidsKey === nextUidsKey && draft.autoAssign
                ? (Number(draft.autoAssign.lastAssignedIndex) || 0)
                : 0;

            draft.aiMode = aiMode;
            draft.aiInstruction = aiInstruction;
            draft.autoAssign = assignMode === 'assignees'
                ? { mode: 'assignees', assigneeUids, lastAssignedIndex: preservedIndex }
                : { mode: 'manual', assigneeUids: [], lastAssignedIndex: 0 };
            draft.hasBotConfig = true;

            closeStageBotModal();
            renderPipelineEditBoard();
        });
    }

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            if (botModal && !botModal.hidden) {
                closeStageBotModal();
                return;
            }
            if (!drawerOverlay.hidden) closeLeadDrawer();
            if (!modal.hidden) closeModal();
            if (isPipelineEditMode) exitPipelineEditMode();
        }
    });

    const drawerTaskInput = document.getElementById('drawer-task-input');
    const drawerTaskAddBtn = document.getElementById('btn-add-drawer-task');
    function handleAddDrawerTask() {
        if (!activeLeadId || !drawerTaskInput) return;
        const text = drawerTaskInput.value.trim();
        if (!text) return;
        CRMStore.addTask(activeLeadId, text);
        drawerTaskInput.value = '';
        const updated = CRMStore.getRecordById(activeLeadId);
        if (updated) renderDrawerTasks(updated);
        CRMUI.toast('Tarea agregada.', 'success');
    }
    if (drawerTaskAddBtn) {
        drawerTaskAddBtn.addEventListener('click', handleAddDrawerTask);
    }
    if (drawerTaskInput) {
        drawerTaskInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                handleAddDrawerTask();
            }
        });
    }

    function tryOpenPendingUrlLead() {
        if (!pendingUrlLeadId) return;
        const target = CRMStore.getRecordById(pendingUrlLeadId);
        if (!target) return;
        pendingUrlLeadId = null;
        highlightedLeadId = String(target.id);

        const cardEl = kanbanBoard
            ? kanbanBoard.querySelector(`.lead-card[data-id="${CSS.escape(String(target.id))}"]`)
            : null;
        if (cardEl) {
            cardEl.classList.add('lead-card-highlighted');
            cardEl.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
        }
        openLeadDrawer(target.id);
    }

    function tryOpenPendingNewModal() {
        if (!pendingOpenNewModal) return;
        const storeReady = typeof CRMStore.isReady === 'function' ? CRMStore.isReady() : true;
        if (!storeReady) return;
        pendingOpenNewModal = false;
        openNewLeadModal();
    }

    function handleStoreSync() {
        if (isPipelineEditMode) {
            return;
        }
        renderPipeline();
        if (activeLeadId && !drawerOverlay.hidden) {
            const current = CRMStore.getRecordById(activeLeadId);
            if (current) {
                renderDrawerTasks(current);
                populateDrawerOwnerSelect(current);
            }
        }
        tryOpenPendingUrlLead();
        tryOpenPendingNewModal();
    }

    window.addEventListener('crm:updated', handleStoreSync);
    window.addEventListener('crm:members-updated', handleStoreSync);
    window.addEventListener('crm:auth-ready', applyPipelineRolePermissions);
    window.addEventListener('crm:ready', () => {
        applyPipelineRolePermissions();
        handleStoreSync();
    });
    window.addEventListener('crm:roles-updated', applyPipelineRolePermissions);

    // =====================================================================
    // 5C. DESPLAZAMIENTO HORIZONTAL TIPO "MANITO" (DRAG-TO-PAN) EN EL TABLERO
    // =====================================================================
    function initBoardDragToPan() {
        if (!kanbanBoard) return;

        const INTERACTIVE_SELECTOR = [
            '.lead-card',
            'button',
            'input',
            'select',
            'textarea',
            'a',
            'label',
            '.col-drag-handle',
            '.add-stage-btn'
        ].join(', ');

        let isPanning = false;
        let startX = 0;
        let startScrollLeft = 0;

        function stopPanning() {
            if (!isPanning) return;
            isPanning = false;
            kanbanBoard.classList.remove('is-panning');
        }

        kanbanBoard.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            if (isDragging || draggedStageKey) return;
            if (e.target && e.target.closest(INTERACTIVE_SELECTOR)) return;
            if (kanbanBoard.scrollWidth <= kanbanBoard.clientWidth) return;

            isPanning = true;
            startX = e.clientX;
            startScrollLeft = kanbanBoard.scrollLeft;
            kanbanBoard.classList.add('is-panning');
            e.preventDefault();
        });

        kanbanBoard.addEventListener('mousemove', (e) => {
            if (!isPanning) return;
            e.preventDefault();
            const dx = e.clientX - startX;
            kanbanBoard.scrollLeft = startScrollLeft - dx;
        });

        kanbanBoard.addEventListener('mouseup', stopPanning);
        kanbanBoard.addEventListener('mouseleave', stopPanning);
        window.addEventListener('mouseup', stopPanning);
    }

    injectPracticalControls();
    initBoardDragToPan();
    applyPipelineRolePermissions();
    handleStoreSync();
});
