function initDashboard() {
    if (!window.CRMStore) {
        console.error('CRMStore no está cargado. Revisa dashboard.html');
        return;
    }

    const channelInfo = {
        whatsapp:  { class: 'wa', color: '#10b981', icon: '💬', label: 'WhatsApp' },
        telegram:  { class: 'tg', color: '#0ea5e9', icon: '✈️', label: 'Telegram' },
        instagram: { class: 'ig', color: '#ec4899', icon: '📱', label: 'Instagram' },
        messenger: { class: 'ms', color: '#3b82f6', icon: '💌', label: 'Messenger' },
        facebook:  { class: 'ms', color: '#3b82f6', icon: '💌', label: 'Messenger' },
        tiktok:    { class: 'tk', color: '#0f172a', icon: '🎵', label: 'TikTok' }
    };

    let activeScope = 'all';

    function getChannelMeta(channel) {
        const key = String(channel || '').trim().toLowerCase();
        if (channelInfo[key]) return channelInfo[key];
        return {
            class: 'tk',
            color: '#78716c',
            icon: '💬',
            label: channel ? String(channel).trim() : 'Canal'
        };
    }

    function getUnreadCount(r) {
        if (!r) return 0;
        return Math.max(Number(r.unread) || 0, Number(r.unreadCount) || 0);
    }

    function isPendingHandoff(r) {
        if (!r) return false;
        return r.handoffStatus === 'pending' || (r.aiPaused === true && getUnreadCount(r) > 0);
    }

    function getLastActivityTs(r) {
        if (!r) return 0;
        const msgs = Array.isArray(r.messages) ? r.messages : [];
        const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : null;
        return Math.max(
            Number(r.lastClientMessageAt) || 0,
            Number(r.updatedAt) || 0,
            Number(lastMsg && lastMsg.createdAt) || 0,
            Number(r.createdAt) || 0
        );
    }

    function getScopedRecords() {
        const all = CRMStore.getRecords();
        if (activeScope === 'mine') {
            const myUid = window.CRMUser && window.CRMUser.uid ? String(window.CRMUser.uid).trim() : '';
            if (!myUid) return [];
            return all.filter(r => r && r.ownerUid && String(r.ownerUid).trim() === myUid);
        }
        if (activeScope === 'unassigned') {
            return all.filter(r => !r || !r.ownerUid || String(r.ownerUid).trim() === '');
        }
        return all;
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

    function getGreeting() {
        const h = new Date().getHours();
        if (h >= 5 && h < 12) return 'Buenos días';
        if (h >= 12 && h < 20) return 'Buenas tardes';
        return 'Buenas noches';
    }

    function escapeHTML(str) {
        const div = document.createElement('div');
        div.textContent = String(str == null ? '' : str);
        return div.innerHTML;
    }

    // Criterio unificado con chats.html para puntaje y leads calientes
    function getLeadScore(r) {
        const raw = r && r.aiInterest != null ? r.aiInterest : (r ? r.score : 0);
        const num = Number(raw);
        return Number.isFinite(num) ? Math.round(num) : 0;
    }

    function isHotLead(r) {
        if (!r || r.stageKey === 'ganado' || r.stageKey === 'perdido') return false;
        const score = getLeadScore(r);
        return Boolean(r.hot) || r.aiTemperature === 'caliente' || score >= 80;
    }

    function getLeadTasks(r) {
        if (!r) return [];
        if (typeof CRMStore.getTasksForLead === 'function') {
            return CRMStore.getTasksForLead(r.id);
        }
        return (r.tasks || []).map((item, idx) => {
            if (typeof item === 'string') {
                return { id: `legacy-${r.id}-${idx}`, text: item, done: false, priority: 'normal', leadId: String(r.id), createdAt: 0 };
            }
            return {
                id: String((item && item.id) || `task-${r.id}-${idx}`),
                text: String((item && item.text) || ''),
                done: Boolean(item && item.done),
                priority: item && item.priority ? String(item.priority) : 'normal',
                leadId: String((item && item.leadId) || r.id),
                createdAt: Number((item && item.createdAt) || 0)
            };
        }).filter(t => t.text);
    }

    function bindScopeFilter() {
        const group = document.getElementById('dashboard-scope-filter');
        if (!group || group.dataset.bound === '1') return;
        group.dataset.bound = '1';
        group.addEventListener('click', (e) => {
            const btn = e.target.closest('.scope-filter-btn');
            if (!btn) return;
            const nextScope = btn.getAttribute('data-scope') || 'all';
            if (nextScope === activeScope) return;
            activeScope = nextScope;
            group.querySelectorAll('.scope-filter-btn').forEach((b) => {
                b.classList.toggle('active', b === btn);
            });
            renderAll();
        });
    }

    // =====================================================================
    // 1. BANNER DE BIENVENIDA Y CARGA OPCIONAL DE DATOS DEMO
    // =====================================================================
    function syncDemoDataButton(allRecords) {
        const actions = document.querySelector('.topbar-right') || document.querySelector('.welcome-actions');
        if (!actions) return;

        const existingBtn = document.getElementById('btn-load-demo-data');
        const isReady = (typeof CRMStore.isReady === 'function' ? CRMStore.isReady() : true) || Boolean(window.CRMUser && CRMStore.getWorkspaceId && CRMStore.getWorkspaceId());

        if (!isReady || allRecords.length > 0) {
            if (existingBtn) existingBtn.remove();
            return;
        }

        if (existingBtn) return;

        const demoBtn = document.createElement('button');
        demoBtn.type = 'button';
        demoBtn.id = 'btn-load-demo-data';
        demoBtn.className = 'btn-secondary';
        demoBtn.textContent = '✨ Cargar datos demo';
        demoBtn.addEventListener('click', async () => {
            const confirmed = window.CRMUI && typeof window.CRMUI.confirm === 'function'
                ? await window.CRMUI.confirm({
                    title: '¿Cargar datos de demostración?',
                    message: 'Se agregarán 8 prospectos de ejemplo con chats, tareas y etapas para que explores el CRM.',
                    confirmText: 'Sí, cargar demo',
                    cancelText: 'Cancelar'
                })
                : true;
            if (!confirmed) return;

            demoBtn.disabled = true;
            demoBtn.textContent = 'Cargando demo…';
            try {
                await CRMStore.loadDemoData();
                if (window.CRMUI && window.CRMUI.toast) {
                    window.CRMUI.toast('Datos de demostración cargados.', 'success');
                }
            } catch (err) {
                console.error('[Dashboard] Error cargando datos demo:', err);
                demoBtn.disabled = false;
                demoBtn.textContent = '✨ Cargar datos demo';
                if (window.CRMUI && window.CRMUI.toast) {
                    window.CRMUI.toast('No se pudieron cargar los datos demo.', 'error');
                }
            }
        });
        actions.insertBefore(demoBtn, actions.firstChild);
    }

    function renderWelcome(scopedRecords, allRecords) {
        const userName = window.CRMUser && window.CRMUser.name
            ? window.CRMUser.name.trim().split(/\s+/)[0]
            : 'Equipo';

        const greeting = document.getElementById('greeting');
        if (greeting) greeting.textContent = `${getGreeting()}, ${userName} 👋`;

        const subtitle = document.getElementById('welcome-subtitle');
        if (subtitle) {
            if (allRecords.length === 0) {
                subtitle.textContent = 'Tu espacio de trabajo está listo. Agrega un prospecto o carga datos demo para explorar.';
            } else if (activeScope === 'mine') {
                subtitle.textContent = `Mostrando tus prospectos asignados (${scopedRecords.length}).`;
            } else if (activeScope === 'unassigned') {
                subtitle.textContent = `Mostrando prospectos sin asignar (${scopedRecords.length}).`;
            } else {
                subtitle.textContent = 'Resumen operativo en tiempo real de todo el equipo.';
            }
        }

        syncDemoDataButton(allRecords);
    }

    // =====================================================================
    // 2. KPIs REALES Y EXACTOS
    // =====================================================================
    function renderKPIs(records) {
        const handoffCount = records.filter(isPendingHandoff).length;
        const openRecords = records.filter(r => r.stageKey !== 'ganado' && r.stageKey !== 'perdido');
        const openPipelineValue = openRecords.reduce((a, r) => a + (parseFloat(r.value) || 0), 0);
        const wonRecords = records.filter(r => r.stageKey === 'ganado');
        const wonValue = wonRecords.reduce((a, r) => a + (parseFloat(r.value) || 0), 0);
        const unreadChatsCount = records.filter(r => getUnreadCount(r) > 0).length;
        const pendingTasksCount = records.reduce((a, r) => a + getLeadTasks(r).filter(t => !t.done).length, 0);

        const kpis = [
            {
                label: 'Esperando asesor',
                value: handoffCount,
                delta: handoffCount > 0
                    ? '🤝 Requieren asesor ahora'
                    : 'Sin clientes esperando asesor',
                deltaType: handoffCount > 0 ? 'negative' : 'positive'
            },
            {
                label: 'Ventas en proceso',
                value: `$${openPipelineValue.toLocaleString('en-US')}`,
                delta: `${openRecords.length} ${openRecords.length === 1 ? 'prospecto activo' : 'prospectos activos'}`,
                deltaType: 'neutral'
            },
            {
                label: 'Cerrado Ganado',
                value: `$${wonValue.toLocaleString('en-US')}`,
                delta: `${wonRecords.length} ${wonRecords.length === 1 ? 'prospecto cerrado' : 'prospectos cerrados'}`,
                deltaType: wonRecords.length > 0 ? 'positive' : 'neutral'
            },
            {
                label: 'Chats sin Leer',
                value: unreadChatsCount,
                delta: pendingTasksCount > 0
                    ? `${pendingTasksCount} ${pendingTasksCount === 1 ? 'tarea pendiente' : 'tareas pendientes'}`
                    : (unreadChatsCount > 0 ? 'Conversaciones por responder' : 'Todo al día'),
                deltaType: unreadChatsCount > 0 ? 'negative' : 'positive'
            }
        ];

        const grid = document.getElementById('kpi-grid');
        if (!grid) return;
        grid.innerHTML = kpis.map(k => `
            <div class="kpi-card">
                <span class="kpi-label">${escapeHTML(k.label)}</span>
                <span class="kpi-value">${escapeHTML(String(k.value))}</span>
                <span class="kpi-delta ${k.deltaType}">${escapeHTML(k.delta)}</span>
            </div>
        `).join('');
    }

    // =====================================================================
    // 3. BARRAS DEL PIPELINE POR ETAPA
    // =====================================================================
    function renderPipelineBars(records) {
        const stages = CRMStore.getStages();

        const totals = stages.map(s => {
            const stageRecords = records.filter(r => r.stageKey === s.key);
            return {
                key: s.key,
                title: s.title,
                borderClass: s.borderClass,
                count: stageRecords.length,
                value: stageRecords.reduce((a, r) => a + (parseFloat(r.value) || 0), 0)
            };
        });

        const maxValue = Math.max(...totals.map(t => t.value), 1);

        const container = document.getElementById('pipeline-bars');
        if (!container) return;

        container.innerHTML = totals.map(t => {
            const pct = maxValue > 0 ? Math.round((t.value / maxValue) * 100) : 0;
            const isWon = t.key === 'ganado' || /ganad/i.test(t.title || '') || t.borderClass === 'border-green';
            const fillClass = isWon ? 'border-green' : 'border-stone';
            return `
                <div class="pipeline-bar-row">
                    <div class="pipeline-bar-top">
                        <span class="pipeline-bar-name">
                            ${escapeHTML(t.title)}
                            <span class="pipeline-bar-count">${t.count}</span>
                        </span>
                        <span class="pipeline-bar-value">$${t.value.toLocaleString('en-US')}</span>
                    </div>
                    <div class="pipeline-bar-track">
                        <div class="pipeline-bar-fill ${fillClass}" style="width: ${pct}%"></div>
                    </div>
                </div>
            `;
        }).join('');
    }

    // =====================================================================
    // 4. ATENCIÓN HUMANA URGENTE (HANDOFFS IA)
    // =====================================================================
    function renderHandoffs(records) {
        const pendingHandoffs = records
            .filter(r => r && r.handoffStatus === 'pending')
            .sort((a, b) => (Number(b.aiPausedAt) || getLastActivityTs(b)) - (Number(a.aiPausedAt) || getLastActivityTs(a)));

        const badge = document.getElementById('handoff-count-badge');
        if (badge) {
            badge.textContent = String(pendingHandoffs.length);
            badge.style.display = pendingHandoffs.length > 0 ? 'inline-flex' : 'none';
        }

        const container = document.getElementById('handoffs-list');
        if (!container) return;

        if (pendingHandoffs.length === 0) {
            container.innerHTML = '<div class="empty-state">Todo al día, sin clientes esperando asesor</div>';
            return;
        }

        container.innerHTML = pendingHandoffs.map(r => {
            const meta = getChannelMeta(r.channel);
            const chClass = `ch-${meta.class}`;
            const reason = (r.handoffReason && String(r.handoffReason).trim())
                || 'Cliente solicita atención con asesor humano';
            const chatUrl = `chats.html?leadId=${encodeURIComponent(String(r.id))}`;
            return `
                <div class="handoff-row">
                    <div class="handoff-info">
                        <div class="handoff-top-row">
                            <span class="handoff-name">${escapeHTML(r.contact || 'Sin nombre')}</span>
                            <span class="handoff-channel-badge ${chClass}">${meta.icon} ${escapeHTML(meta.label)}</span>
                        </div>
                        <div class="handoff-reason">${escapeHTML(reason)}</div>
                    </div>
                    <a href="${chatUrl}" class="handoff-action-btn">Atender →</a>
                </div>
            `;
        }).join('');
    }

    // =====================================================================
    // 5. LEADS CALIENTES
    // =====================================================================
    function renderHotLeads(records) {
        const hot = records
            .filter(isHotLead)
            .sort((a, b) => getLeadScore(b) - getLeadScore(a))
            .slice(0, 5);

        const container = document.getElementById('hot-leads-list');
        if (!container) return;

        if (hot.length === 0) {
            container.innerHTML = '<div class="empty-state">Aún no hay prospectos calientes detectados.</div>';
            return;
        }

        container.innerHTML = hot.map(r => {
            const score = getLeadScore(r);
            const targetUrl = `pipeline.html?leadId=${encodeURIComponent(String(r.id))}`;
            return `
                <a class="hot-lead-row" href="${targetUrl}" style="text-decoration:none;color:inherit;">
                    <div class="hot-lead-avatar">${escapeHTML(getInitials(r.contact))}</div>
                    <div class="hot-lead-info">
                        <div class="hot-lead-name">${escapeHTML(r.contact)}</div>
                        <div class="hot-lead-company">${escapeHTML(r.company)}</div>
                    </div>
                    <div class="hot-lead-value">
                        $${(parseFloat(r.value) || 0).toLocaleString('en-US')}
                        <div><span class="hot-lead-score">🔥 ${escapeHTML(String(score))}% IA</span></div>
                    </div>
                </a>
            `;
        }).join('');
    }

    // =====================================================================
    // 6. TAREAS PENDIENTES (SOLO PENDIENTES + PRIORIDAD ALTA PRIMERO)
    // =====================================================================
    function renderTasks(records) {
        const pendingTasks = [];
        records.forEach(r => {
            getLeadTasks(r).forEach(t => {
                if (t.done) return;
                pendingTasks.push({
                    id: t.id,
                    leadId: String(r.id),
                    text: t.text,
                    done: false,
                    priority: t.priority === 'high' ? 'high' : 'normal',
                    createdAt: Number(t.createdAt) || 0,
                    owner: r.contact || 'Prospecto'
                });
            });
        });

        pendingTasks.sort((a, b) => {
            const pDiff = (b.priority === 'high' ? 1 : 0) - (a.priority === 'high' ? 1 : 0);
            if (pDiff !== 0) return pDiff;
            return b.createdAt - a.createdAt;
        });

        const container = document.getElementById('tasks-list');
        if (!container) return;

        if (pendingTasks.length === 0) {
            container.innerHTML = '<div class="empty-state">No hay tareas pendientes. ¡Todo al día!</div>';
            return;
        }

        container.replaceChildren();
        pendingTasks.slice(0, 8).forEach((t) => {
            const isHigh = t.priority === 'high';
            const row = document.createElement('div');
            row.className = 'task-row' + (isHigh ? ' is-high-priority' : '');

            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.className = 'task-check-input';
            checkbox.checked = false;
            checkbox.setAttribute('aria-label', `Marcar tarea "${t.text}" como completada`);
            checkbox.addEventListener('change', () => {
                if (typeof CRMStore.toggleTask === 'function') {
                    CRMStore.toggleTask(t.leadId, t.id);
                    if (window.CRMUI && typeof window.CRMUI.toast === 'function') {
                        window.CRMUI.toast('Tarea marcada como completada.', 'success');
                    }
                }
            });

            const info = document.createElement('div');
            info.className = 'task-info';

            const textEl = document.createElement('div');
            textEl.className = 'task-text';
            textEl.textContent = t.text;

            const metaRow = document.createElement('div');
            metaRow.className = 'task-meta-row';

            const ownerLink = document.createElement('a');
            ownerLink.className = 'task-owner task-owner-link';
            ownerLink.href = `pipeline.html?leadId=${encodeURIComponent(t.leadId)}`;
            ownerLink.textContent = `→ ${t.owner}`;
            metaRow.appendChild(ownerLink);

            if (isHigh) {
                const badge = document.createElement('span');
                badge.className = 'task-priority-badge';
                badge.textContent = '⚡ Alta prioridad';
                metaRow.appendChild(badge);
            }

            info.append(textEl, metaRow);
            row.append(checkbox, info);
            container.appendChild(row);
        });
    }

    // =====================================================================
    // 7. ÚLTIMOS CHATS (ORDEN REAL POR FECHA + DEEP-LINK + TELEGRAM)
    // =====================================================================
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

    function renderRecentChats(records) {
        const withMessages = records
            .filter(r => r.messages && r.messages.length > 0)
            .sort((a, b) => getLastActivityTs(b) - getLastActivityTs(a))
            .slice(0, 5);

        const container = document.getElementById('chats-mini-list');
        if (!container) return;

        if (withMessages.length === 0) {
            container.innerHTML = '<div class="empty-state">No hay conversaciones recientes.</div>';
            return;
        }

        container.innerHTML = withMessages.map(r => {
            const lastMsg = r.messages[r.messages.length - 1];
            const meta = getChannelMeta(r.channel);
            const chClass = `ch-${meta.class}`;
            const unread = getUnreadCount(r);
            const prefix = lastMsg.sender === 'agent'
                ? 'Tú: '
                : (lastMsg.sender === 'bot' ? 'Bot: ' : '');
            const chatUrl = `chats.html?leadId=${encodeURIComponent(String(r.id))}`;
            return `
                <a href="${chatUrl}" class="mini-chat-row">
                    <div class="mini-chat-avatar ${chClass}" title="${escapeHTML(meta.label)}">
                        ${escapeHTML(getInitials(r.contact))}
                    </div>
                    <div class="mini-chat-info">
                        <div class="mini-chat-name">
                            <span>${escapeHTML(r.contact)}</span>
                            <span class="mini-chat-time">${escapeHTML(formatLocalTime(lastMsg.createdAt, lastMsg.time))}</span>
                        </div>
                        <div class="mini-chat-preview">
                            ${prefix}${escapeHTML(lastMsg.text)}
                        </div>
                    </div>
                    ${unread > 0 ? `<span class="mini-chat-unread">${unread}</span>` : ''}
                </a>
            `;
        }).join('');
    }

    // =====================================================================
    // 8. BADGE DEL RAIL
    // =====================================================================
    function updateRailBadge() {
        const totalUnread = CRMStore.getRecords().reduce((a, r) => a + getUnreadCount(r), 0);
        const railBadge = document.querySelector('.rail-badge');
        if (railBadge) {
            railBadge.textContent = totalUnread;
            railBadge.style.display = totalUnread > 0 ? 'flex' : 'none';
        }
    }

    // =====================================================================
    // 9. SKELETONS DE CARGA Y RENDER GLOBAL
    // =====================================================================
    let hasRenderedRealData = false;

    function renderSkeletons() {
        const subtitle = document.getElementById('welcome-subtitle');
        if (subtitle) subtitle.textContent = 'Sincronizando datos en tiempo real…';

        const grid = document.getElementById('kpi-grid');
        if (grid) {
            grid.innerHTML = Array.from({ length: 4 }, () => `
                <div class="kpi-card" aria-busy="true">
                    <span class="crm-skeleton" style="width: 82px; height: 11px;"></span>
                    <span class="crm-skeleton" style="width: 112px; height: 28px; margin: 2px 0;"></span>
                    <span class="crm-skeleton crm-skeleton-pill" style="width: 96px; height: 18px;"></span>
                </div>
            `).join('');
        }

        const bars = document.getElementById('pipeline-bars');
        if (bars) {
            bars.innerHTML = Array.from({ length: 4 }, (_, i) => `
                <div class="pipeline-bar-row" aria-busy="true">
                    <div class="pipeline-bar-top">
                        <span class="crm-skeleton" style="width: ${110 + (i % 2) * 30}px; height: 13px;"></span>
                        <span class="crm-skeleton" style="width: 64px; height: 13px;"></span>
                    </div>
                    <span class="crm-skeleton" style="width: 100%; height: 10px; border-radius: 8px;"></span>
                </div>
            `).join('');
        }

        const hot = document.getElementById('hot-leads-list');
        if (hot) {
            hot.innerHTML = Array.from({ length: 3 }, () => `
                <div class="hot-lead-row" aria-busy="true" style="cursor: default;">
                    <span class="crm-skeleton crm-skeleton-circle" style="width: 38px; height: 38px;"></span>
                    <div class="hot-lead-info" style="display:flex;flex-direction:column;gap:6px;">
                        <span class="crm-skeleton" style="width: 58%; height: 13px;"></span>
                        <span class="crm-skeleton" style="width: 40%; height: 11px;"></span>
                    </div>
                    <span class="crm-skeleton" style="width: 68px; height: 16px;"></span>
                </div>
            `).join('');
        }

        const handoffs = document.getElementById('handoffs-list');
        if (handoffs) {
            handoffs.innerHTML = Array.from({ length: 2 }, () => `
                <div class="handoff-row" aria-busy="true">
                    <div class="handoff-info" style="display:flex;flex-direction:column;gap:6px;">
                        <span class="crm-skeleton" style="width: 62%; height: 13px;"></span>
                        <span class="crm-skeleton" style="width: 85%; height: 11px;"></span>
                    </div>
                    <span class="crm-skeleton" style="width: 78px; height: 28px; border-radius: 8px;"></span>
                </div>
            `).join('');
        }

        const tasks = document.getElementById('tasks-list');
        if (tasks) {
            tasks.innerHTML = Array.from({ length: 3 }, () => `
                <div class="task-row" aria-busy="true">
                    <span class="crm-skeleton" style="width: 16px; height: 16px; border-radius: 4px; flex-shrink: 0;"></span>
                    <div class="task-info" style="display:flex;flex-direction:column;gap:5px;">
                        <span class="crm-skeleton" style="width: 82%; height: 12px;"></span>
                        <span class="crm-skeleton" style="width: 44%; height: 10px;"></span>
                    </div>
                </div>
            `).join('');
        }

        const chats = document.getElementById('chats-mini-list');
        if (chats) {
            chats.innerHTML = Array.from({ length: 3 }, () => `
                <div class="mini-chat-row" aria-busy="true" style="cursor: default;">
                    <span class="crm-skeleton crm-skeleton-circle" style="width: 34px; height: 34px;"></span>
                    <div class="mini-chat-info" style="display:flex;flex-direction:column;gap:5px;">
                        <span class="crm-skeleton" style="width: 55%; height: 12px;"></span>
                        <span class="crm-skeleton" style="width: 85%; height: 10px;"></span>
                    </div>
                </div>
            `).join('');
        }
    }

    function canUseCopilot() {
        if (window.CRMStore && typeof window.CRMStore.hasPermission === 'function') {
            return window.CRMStore.hasPermission('use_copilot');
        }
        return true;
    }

    function buildExecutiveSummaryPrompt() {
        const records = getScopedRecords();
        const openLeads = records.filter((r) => r && r.stageKey !== 'ganado' && r.stageKey !== 'perdido');
        const openValue = openLeads.reduce((sum, r) => sum + (parseFloat(r.value) || 0), 0);
        const handoffLeads = records.filter((r) => isPendingHandoff(r));

        const pendingTasks = [];
        records.forEach((r) => {
            getLeadTasks(r).forEach((t) => {
                if (!t.done) {
                    pendingTasks.push({
                        text: t.text,
                        priority: t.priority || 'normal',
                        contact: r.contact || 'Sin nombre'
                    });
                }
            });
        });
        const highPriorityTasks = pendingTasks.filter((t) => t.priority === 'high');

        const hottestLead = openLeads
            .slice()
            .sort((a, b) => {
                const scoreDiff = getLeadScore(b) - getLeadScore(a);
                if (scoreDiff !== 0) return scoreDiff;
                return (parseFloat(b.value) || 0) - (parseFloat(a.value) || 0);
            })[0] || null;

        const hottestLine = hottestLead
            ? `${hottestLead.contact || 'Sin nombre'} (${hottestLead.company || 'Sin empresa'}, $${(parseFloat(hottestLead.value) || 0).toLocaleString('en-US')} MXN, interés ${getLeadScore(hottestLead)}/100)`
            : 'Ninguna oportunidad abierta registrada';

        const handoffNames = handoffLeads.length > 0
            ? handoffLeads.slice(0, 5).map((r) => r.contact || 'Sin nombre').join(', ')
            : 'Ninguno';

        const topTasksText = (highPriorityTasks.length > 0 ? highPriorityTasks : pendingTasks)
            .slice(0, 3)
            .map((t) => `${t.text} (${t.contact})`)
            .join('; ');

        return [
            'Genera un resumen ejecutivo de hoy en máximo 4 viñetas breves, claras y accionables (sin proponer cambios ni editar registros), cubriendo estos 4 puntos con los datos reales actuales del CRM:',
            `1) Dinero abierto en ventas en proceso: $${openValue.toLocaleString('en-US')} MXN en ${openLeads.length} prospecto(s) abierto(s).`,
            `2) Prospectos esperando asesor: ${handoffLeads.length} (${handoffNames}).`,
            `3) Tareas prioritarias pendientes: ${highPriorityTasks.length} prioritaria(s) de ${pendingTasks.length} pendiente(s) en total${topTasksText ? ` — Ejemplos: ${topTasksText}` : ''}.`,
            `4) Oportunidad más caliente que urge cerrar hoy: ${hottestLine}.`
        ].join('\n');
    }

    let executiveBtnBound = false;
    function syncExecutiveSummaryButton() {
        const btn = document.getElementById('btn-executive-summary');
        if (!btn) return;
        const allowed = canUseCopilot();
        btn.hidden = !allowed;
        btn.style.display = allowed ? '' : 'none';

        if (!executiveBtnBound) {
            executiveBtnBound = true;
            btn.addEventListener('click', () => {
                if (!canUseCopilot()) {
                    if (window.CRMUI && typeof window.CRMUI.toast === 'function') {
                        window.CRMUI.toast('No tienes permiso para usar el Asistente IA.', 'warning');
                    }
                    return;
                }
                if (!window.CRMCopilot || typeof window.CRMCopilot.ask !== 'function') {
                    if (window.CRMUI && typeof window.CRMUI.toast === 'function') {
                        window.CRMUI.toast('El Asistente IA aún no está disponible.', 'warning');
                    }
                    return;
                }
                window.CRMCopilot.ask(buildExecutiveSummaryPrompt());
            });
        }
    }

    function renderAll() {
        bindScopeFilter();
        syncExecutiveSummaryButton();

        const storeReady = typeof CRMStore.isReady === 'function' ? CRMStore.isReady() : true;
        if (!storeReady) {
            renderSkeletons();
            return;
        }

        const allRecords = CRMStore.getRecords();
        const scopedRecords = getScopedRecords();

        renderWelcome(scopedRecords, allRecords);
        renderKPIs(scopedRecords);
        renderPipelineBars(scopedRecords);
        renderHandoffs(scopedRecords);
        renderHotLeads(scopedRecords);
        renderTasks(scopedRecords);
        renderRecentChats(scopedRecords);
        updateRailBadge();

        if (!hasRenderedRealData) {
            hasRenderedRealData = true;
            ['kpi-grid', 'pipeline-bars', 'hot-leads-list', 'handoffs-list', 'tasks-list', 'chats-mini-list'].forEach((id) => {
                const el = document.getElementById(id);
                if (el) {
                    el.classList.add('crm-loaded-fade');
                    setTimeout(() => el.classList.remove('crm-loaded-fade'), 220);
                }
            });
        }
    }

    window.addEventListener('crm:updated', renderAll);
    window.addEventListener('crm:ready', renderAll);
    window.addEventListener('crm:auth-ready', renderAll);
    window.addEventListener('crm:roles-updated', syncExecutiveSummaryButton);
    renderAll();

    console.log(
        '%c[Dashboard] ✓ Listo. KPIs, handoffs y listas cargadas.',
        'color: #78716c; font-weight: bold;'
    );
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initDashboard);
} else {
    initDashboard();
}
