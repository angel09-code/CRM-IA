/* =====================================================================
   CRM INTELIGENTE — NAVEGACIÓN UNIFICADA (nav.js)
   =====================================================================
   Propósito: unificar la navegación del rail lateral en TODAS las
   páginas internas del CRM sin necesidad de editar el HTML de cada una.

   Funcionalidad:
   1. El logo "IA" del rail → siempre lleva al dashboard interno.
   2. El botón "Inicio" → se renombra a "Dashboard" y lleva al dashboard.
   3. Agrega botón "🌐 Sitio" al final del rail → index.html.
   4. Actualiza avatar/nombre del usuario autenticado y agrega botón
      funcional "🚪 Salir" (Cerrar sesión vía Firebase Auth).
   ===================================================================== */

(function () {
    'use strict';

    const DASHBOARD_URL = 'dashboard.html';
    const LANDING_URL = 'index.html';
    const RAIL_COLLAPSE_KEY = 'crm_rail_collapsed';

    const currentFile = (window.location.pathname.split('/').pop() || '').toLowerCase();
    const isLanding = currentFile === '' || currentFile === 'index.html' || currentFile === 'index.htm';

    if (isLanding) {
        return;
    }

    function readRailCollapsed() {
        try {
            return window.localStorage.getItem(RAIL_COLLAPSE_KEY) === '1';
        } catch (e) {
            return false;
        }
    }

    function writeRailCollapsed(collapsed) {
        try {
            window.localStorage.setItem(RAIL_COLLAPSE_KEY, collapsed ? '1' : '0');
        } catch (e) { /* almacenamiento bloqueado */ }
    }

    function applyRailCollapsed(collapsed) {
        if (!document.body) return;
        const isCollapsed = Boolean(collapsed);
        document.body.classList.toggle('rail-collapsed', isCollapsed);
        const btn = document.getElementById('rail-collapse-btn');
        if (btn) {
            btn.textContent = isCollapsed ? '»' : '«';
            btn.title = isCollapsed ? 'Expandir menú lateral' : 'Colapsar menú lateral';
            btn.setAttribute('aria-label', btn.title);
            btn.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true');
        }
        hideRailTooltip();
    }

    let railTooltipEl = null;

    function ensureRailTooltip() {
        if (railTooltipEl && document.body.contains(railTooltipEl)) return railTooltipEl;
        railTooltipEl = document.createElement('div');
        railTooltipEl.id = 'rail-floating-tooltip';
        railTooltipEl.className = 'rail-floating-tooltip';
        railTooltipEl.setAttribute('role', 'tooltip');
        document.body.appendChild(railTooltipEl);
        return railTooltipEl;
    }

    function showRailTooltip(targetEl) {
        if (!document.body.classList.contains('rail-collapsed') || window.innerWidth <= 900) return;
        const innerLabel = targetEl.querySelector('.rail-label, .copilot-fab-label');
        const label = targetEl.getAttribute('data-tooltip')
            || (innerLabel ? innerLabel.textContent.trim() : '')
            || targetEl.getAttribute('title');
        if (!label) return;
        const tip = ensureRailTooltip();
        const rect = targetEl.getBoundingClientRect();
        tip.textContent = label;
        tip.style.left = `${Math.round(rect.right + 10)}px`;
        tip.style.top = `${Math.round(rect.top + rect.height / 2)}px`;
        tip.classList.add('is-visible');
    }

    function hideRailTooltip() {
        if (railTooltipEl) {
            railTooltipEl.classList.remove('is-visible');
        }
    }

    function bindRailTooltips(rail) {
        if (!rail || rail.dataset.tooltipsBound === '1') return;
        rail.dataset.tooltipsBound = '1';
        const selector = '.rail-item, .copilot-rail-btn, .rail-logo, .rail-collapse-btn, .rail-avatar';
        rail.addEventListener('mouseover', (e) => {
            const target = e.target.closest(selector);
            if (target && rail.contains(target)) {
                showRailTooltip(target);
            }
        });
        rail.addEventListener('mouseout', (e) => {
            const target = e.target.closest(selector);
            if (target && !target.contains(e.relatedTarget)) {
                hideRailTooltip();
            }
        });
        rail.addEventListener('focusin', (e) => {
            const target = e.target.closest(selector);
            if (target && rail.contains(target)) {
                showRailTooltip(target);
            }
        });
        rail.addEventListener('focusout', () => hideRailTooltip());
        rail.addEventListener('scroll', hideRailTooltip, { passive: true });
    }

    function syncRailTooltipLabels() {
        document.querySelectorAll('.left-rail .rail-item, .left-rail .copilot-rail-btn').forEach((item) => {
            const labelEl = item.querySelector('.rail-label, .copilot-fab-label');
            const labelText = labelEl ? labelEl.textContent.trim() : '';
            if (labelText) {
                item.setAttribute('data-tooltip', labelText);
                if (!item.getAttribute('title')) {
                    item.setAttribute('title', labelText);
                }
            }
        });
    }

    // Aplicar estado colapsado tan pronto exista <body>
    if (document.body) {
        applyRailCollapsed(readRailCollapsed());
    }

    // =================================================================
    // 1. INTERCEPTAR CLICKS EN LOGO Y BOTÓN "INICIO"
    // =================================================================
    document.addEventListener('click', function (e) {
        if (e.target.closest('.rail-logout-btn')) return;

        const railLink = e.target.closest('.rail-logo, .rail-item, .rail-landing-btn');
        if (!railLink) return;

        if (railLink.classList.contains('rail-logo')) {
            e.preventDefault();
            const target = window.CRMStore && typeof window.CRMStore.canAccessPage === 'function' && !window.CRMStore.canAccessPage('dashboard')
                ? window.CRMStore.getFirstAllowedPage()
                : DASHBOARD_URL;
            window.location.href = target;
            return;
        }

        if (railLink.classList.contains('rail-landing-btn')) {
            e.preventDefault();
            window.location.href = LANDING_URL;
            return;
        }

        const pageKey = resolveRailItemPageKey(railLink);
        if (pageKey && !canAccessPage(pageKey)) {
            e.preventDefault();
            const fallback = window.CRMStore && typeof window.CRMStore.getFirstAllowedPage === 'function'
                ? window.CRMStore.getFirstAllowedPage()
                : DASHBOARD_URL;
            window.location.href = fallback;
            return;
        }

        const label = railLink.querySelector('.rail-label');
        if (label) {
            const text = label.textContent.trim().toLowerCase();
            if (text === 'inicio' || text === 'dashboard' || text === 'home') {
                e.preventDefault();
                window.location.href = DASHBOARD_URL;
                return;
            }
        }
    }, true);

    function resolveRailItemPageKey(item) {
        if (!item) return null;
        const href = (item.getAttribute('href') || '').toLowerCase();
        const label = item.querySelector('.rail-label');
        const labelText = label ? label.textContent.trim().toLowerCase() : '';
        if (href.includes('dashboard') || labelText === 'inicio' || labelText === 'dashboard' || labelText === 'home' || labelText === 'panel principal') return 'dashboard';
        if (href.includes('pipeline') || labelText === 'leads' || labelText === 'prospectos') return 'pipeline';
        if (href.includes('chats') || labelText === 'chats') return 'chats';
        if (href.includes('contacts') || labelText === 'contactos') return 'contacts';
        if (href.includes('ai-agents') || labelText.includes('ia')) return 'ai-agents';
        if (href.includes('settings') || labelText === 'ajustes') return 'settings';
        return null;
    }

    function canAccessPage(pageKey) {
        if (window.CRMStore && typeof window.CRMStore.canAccessPage === 'function') {
            return window.CRMStore.canAccessPage(pageKey);
        }
        const user = window.CRMUser;
        if (!user) return true;
        if (user.uid && user.workspaceId && String(user.uid) === String(user.workspaceId)) return true;
        if (user.role === 'admin' || !user.role) return true;
        if (pageKey === 'settings') return true;
        if (pageKey === 'ai-agents') return false;
        return true;
    }

    function updateNavPermissions() {
        document.querySelectorAll('.rail-nav .rail-item').forEach((item) => {
            if (item.classList.contains('rail-landing-btn')) return;
            if (item.id === 'crm-copilot-fab') return;
            const pageKey = resolveRailItemPageKey(item);
            if (!pageKey) return;
            const allowed = canAccessPage(pageKey);
            item.hidden = !allowed;
            item.style.display = allowed ? '' : 'none';
        });

        const copilotFab = document.getElementById('crm-copilot-fab');
        if (copilotFab && window.CRMStore && typeof window.CRMStore.hasPermission === 'function') {
            const allowCopilot = window.CRMStore.hasPermission('use_copilot');
            copilotFab.hidden = !allowCopilot;
            copilotFab.style.display = allowCopilot ? '' : 'none';
        }

        // Ocultar títulos de sección cuyos elementos estén todos ocultos
        document.querySelectorAll('.rail-nav .rail-group').forEach((group) => {
            const items = Array.from(group.querySelectorAll('.rail-item, .copilot-rail-btn'));
            const anyVisible = items.some((el) => !el.hidden && el.style.display !== 'none');
            group.hidden = !anyVisible;
            group.style.display = anyVisible ? '' : 'none';
        });
    }

    // =================================================================
    // 2. HELPERS DE PERFIL Y CIERRE DE SESIÓN
    // =================================================================
    function computeInitials(name, email) {
        const source = (name || email || 'US').trim();
        const parts = source.split(/\s+/).filter(Boolean);
        if (parts.length >= 2) {
            return (parts[0][0] + parts[1][0]).toUpperCase();
        }
        return source.slice(0, 2).toUpperCase();
    }

    async function handleLogout() {
        const confirmed = window.CRMUI && typeof window.CRMUI.confirm === 'function'
            ? await window.CRMUI.confirm({
                title: '¿Cerrar sesión?',
                message: 'Tu sesión actual se cerrará y volverás a la página de inicio.',
                confirmText: 'Cerrar sesión',
                cancelText: 'Cancelar'
            })
            : true;

        if (!confirmed) return;

        try {
            if (window.CRMStore && typeof window.CRMStore.destroy === 'function') {
                window.CRMStore.destroy();
            }
            try { sessionStorage.removeItem('crm_session_active'); } catch (e) { /* ignore */ }
            if (window.firebaseAuth && typeof window.firebaseAuth.signOut === 'function') {
                await window.firebaseAuth.signOut();
            }
            window.location.replace(LANDING_URL);
        } catch (err) {
            console.error('[Nav] Error cerrando sesión:', err);
            if (window.CRMUI && typeof window.CRMUI.toast === 'function') {
                window.CRMUI.toast('No se pudo cerrar sesión. Intenta de nuevo.', 'error');
            }
        }
    }

    function ensureLogoutControls(railBottom) {
        if (!railBottom) return;

        // Limpiar estilos inline heredados del rail angosto
        railBottom.style.cssText = '';

        let userRow = railBottom.querySelector('.rail-user-row');
        if (!userRow) {
            userRow = document.createElement('div');
            userRow.className = 'rail-user-row';
            const existingAvatar = railBottom.querySelector('.rail-avatar');
            if (existingAvatar) {
                userRow.appendChild(existingAvatar);
            }
            railBottom.insertBefore(userRow, railBottom.firstChild);
        }

        if (!document.getElementById('rail-user-name')) {
            const userMeta = document.createElement('div');
            userMeta.className = 'rail-user-meta';

            const nameEl = document.createElement('span');
            nameEl.id = 'rail-user-name';
            nameEl.className = 'rail-user-name';
            nameEl.textContent = 'Usuario';

            const roleEl = document.createElement('span');
            roleEl.id = 'rail-user-role';
            roleEl.className = 'rail-user-role';
            roleEl.textContent = 'Workspace';

            userMeta.append(nameEl, roleEl);
            userRow.appendChild(userMeta);
        }

        if (!document.getElementById('rail-logout-btn')) {
            const logoutBtn = document.createElement('button');
            logoutBtn.type = 'button';
            logoutBtn.id = 'rail-logout-btn';
            logoutBtn.className = 'rail-item rail-logout-btn';
            logoutBtn.title = 'Cerrar sesión';
            logoutBtn.setAttribute('aria-label', 'Cerrar sesión');

            const iconSpan = document.createElement('span');
            iconSpan.className = 'rail-icon';
            iconSpan.textContent = '🚪';

            const labelSpan = document.createElement('span');
            labelSpan.className = 'rail-label';
            labelSpan.textContent = 'Salir';

            logoutBtn.append(iconSpan, labelSpan);
            logoutBtn.addEventListener('click', handleLogout);
            railBottom.appendChild(logoutBtn);
        }
    }

    function renderUserSection(profile) {
        const railBottom = document.querySelector('.rail-bottom');
        ensureLogoutControls(railBottom);
        updateNavPermissions();

        if (!profile) return;

        const avatarEl = document.querySelector('.rail-avatar');
        const nameEl = document.getElementById('rail-user-name');
        const roleEl = document.getElementById('rail-user-role');
        const displayName = (profile.name || profile.email || 'Usuario').trim();
        const roleTag = profile.role === 'asesor' ? 'Asesor' : (profile.role === 'admin' || !profile.role ? 'Admin' : profile.role);

        if (avatarEl) {
            avatarEl.textContent = computeInitials(profile.name, profile.email);
            avatarEl.title = profile.company
                ? `${displayName} · ${profile.company} (${roleTag})`
                : `${displayName} (${roleTag})`;
        }

        if (nameEl) {
            nameEl.textContent = displayName;
            nameEl.title = displayName;
        }

        if (roleEl) {
            roleEl.textContent = profile.company ? `${roleTag} · ${profile.company}` : roleTag;
            roleEl.title = roleEl.textContent;
        }
    }

    // =================================================================
    // BADGE REAL DE MENSAJES SIN LEER (todas las páginas por igual)
    // =================================================================
    function updateRailBadges() {
        const records = window.CRMStore && typeof window.CRMStore.getRecords === 'function'
            ? window.CRMStore.getRecords()
            : [];
        const totalUnread = records.reduce((acc, r) => acc + (Number(r.unread) || 0), 0);
        document.querySelectorAll('.rail-badge').forEach((badge) => {
            badge.textContent = String(totalUnread);
            badge.style.display = totalUnread > 0 ? 'flex' : 'none';
        });
    }

    window.addEventListener('crm:ready', () => {
        updateRailBadges();
        updateNavPermissions();
    });
    window.addEventListener('crm:updated', updateRailBadges);
    window.addEventListener('crm:roles-updated', updateNavPermissions);

    // =================================================================
    // 3. ACTUALIZAR EL DOM CUANDO ESTÉ LISTO
    // =================================================================
    function ensureMobileDrawerControls() {
        if (!document.querySelector('.left-rail')) return;

        let toggleBtn = document.getElementById('mobile-nav-toggle');
        if (!toggleBtn) {
            toggleBtn = document.createElement('button');
            toggleBtn.type = 'button';
            toggleBtn.id = 'mobile-nav-toggle';
            toggleBtn.className = 'mobile-nav-toggle';
            toggleBtn.setAttribute('aria-label', 'Abrir menú lateral');
            toggleBtn.setAttribute('aria-expanded', 'false');
            toggleBtn.textContent = '☰';
            document.body.appendChild(toggleBtn);
        }

        let backdrop = document.getElementById('mobile-nav-backdrop');
        if (!backdrop) {
            backdrop = document.createElement('div');
            backdrop.id = 'mobile-nav-backdrop';
            backdrop.className = 'mobile-nav-backdrop';
            backdrop.setAttribute('aria-hidden', 'true');
            document.body.appendChild(backdrop);
        }

        const setOpen = (open) => {
            document.body.classList.toggle('mobile-nav-open', Boolean(open));
            toggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
            toggleBtn.textContent = open ? '✕' : '☰';
        };

        if (!toggleBtn.dataset.bound) {
            toggleBtn.dataset.bound = '1';
            toggleBtn.addEventListener('click', () => {
                setOpen(!document.body.classList.contains('mobile-nav-open'));
            });
            backdrop.addEventListener('click', () => setOpen(false));
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && document.body.classList.contains('mobile-nav-open')) {
                    setOpen(false);
                }
            });
            const rail = document.querySelector('.left-rail');
            if (rail) {
                rail.addEventListener('click', (e) => {
                    if (e.target.closest('.rail-item, .copilot-rail-btn, .rail-logo')) {
                        setOpen(false);
                    }
                });
            }
        }
    }

    function upgradeRail() {
        updateRailBadges();
        ensureMobileDrawerControls();

        const logoLink = document.querySelector('.rail-logo');
        if (logoLink) {
            logoLink.setAttribute('href', DASHBOARD_URL);
            logoLink.setAttribute('title', 'Dashboard interno del CRM');
            logoLink.setAttribute('data-tooltip', 'CRM Inteligente');
            if (!logoLink.querySelector('.rail-brand-mark')) {
                const rawInitials = (logoLink.textContent || 'IA').trim() || 'IA';
                logoLink.textContent = '';

                const mark = document.createElement('span');
                mark.className = 'rail-brand-mark';
                mark.textContent = rawInitials;

                const brandText = document.createElement('span');
                brandText.className = 'rail-brand-text';
                brandText.textContent = 'CRM Inteligente';

                logoLink.append(mark, brandText);
            }

            if (!document.getElementById('rail-collapse-btn')) {
                let headerRow = logoLink.closest('.rail-header-row');
                if (!headerRow && logoLink.parentNode) {
                    headerRow = document.createElement('div');
                    headerRow.className = 'rail-header-row';
                    logoLink.parentNode.insertBefore(headerRow, logoLink);
                    headerRow.appendChild(logoLink);
                }
                if (headerRow) {
                    const collapseBtn = document.createElement('button');
                    collapseBtn.type = 'button';
                    collapseBtn.id = 'rail-collapse-btn';
                    collapseBtn.className = 'rail-collapse-btn';
                    collapseBtn.textContent = '«';
                    collapseBtn.title = 'Colapsar menú lateral';
                    collapseBtn.setAttribute('aria-label', 'Colapsar menú lateral');
                    collapseBtn.setAttribute('aria-expanded', 'true');
                    collapseBtn.addEventListener('click', (ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        const nextState = !document.body.classList.contains('rail-collapsed');
                        writeRailCollapsed(nextState);
                        applyRailCollapsed(nextState);
                    });
                    headerRow.appendChild(collapseBtn);
                }
            }
        }

        const railNav = document.querySelector('.rail-nav');
        if (railNav) {
            const navItems = Array.from(railNav.querySelectorAll('.rail-item'));
            navItems.forEach((item) => {
                const label = item.querySelector('.rail-label');
                if (!label) return;
                const text = label.textContent.trim().toLowerCase();
                if (text === 'inicio' || text === 'home' || text === 'dashboard') {
                    label.textContent = 'Panel principal';
                    item.setAttribute('href', DASHBOARD_URL);
                    item.setAttribute('title', 'Panel principal del CRM');
                }
            });

            if (!document.getElementById('rail-landing-btn')) {
                const landingBtn = document.createElement('a');
                landingBtn.id = 'rail-landing-btn';
                landingBtn.className = 'rail-item rail-landing-btn';
                landingBtn.href = LANDING_URL;
                landingBtn.title = 'Ver sitio público (landing de ventas)';

                const iconSpan = document.createElement('span');
                iconSpan.className = 'rail-icon';
                iconSpan.textContent = '🌐';

                const labelSpan = document.createElement('span');
                labelSpan.className = 'rail-label';
                labelSpan.textContent = 'Sitio';

                landingBtn.append(iconSpan, labelSpan);
                railNav.appendChild(landingBtn);
            }

            // Agrupar enlaces en OPERACIÓN / INTELIGENCIA / SISTEMA conservando los nodos originales
            if (!railNav.querySelector('.rail-group')) {
                const createGroup = (key, title) => {
                    const group = document.createElement('div');
                    group.className = 'rail-group';
                    group.setAttribute('data-rail-group', key);

                    const heading = document.createElement('div');
                    heading.className = 'rail-section-title';
                    heading.textContent = title;

                    group.appendChild(heading);
                    return group;
                };

                const opGroup = createGroup('operacion', 'OPERACIÓN');
                const aiGroup = createGroup('inteligencia', 'INTELIGENCIA');
                const sysGroup = createGroup('sistema', 'SISTEMA');

                const allItems = Array.from(railNav.querySelectorAll('.rail-item'));
                allItems.forEach((item) => {
                    if (item.classList.contains('rail-landing-btn')) {
                        sysGroup.appendChild(item);
                        return;
                    }
                    const pageKey = resolveRailItemPageKey(item);
                    if (pageKey === 'ai-agents') {
                        aiGroup.appendChild(item);
                    } else if (pageKey === 'settings') {
                        sysGroup.appendChild(item);
                    } else {
                        opGroup.appendChild(item);
                    }
                });

                // Si el botón del Asistente IA ya se montó antes, ubicarlo en INTELIGENCIA
                const existingCopilot = document.getElementById('crm-copilot-fab');
                if (existingCopilot) {
                    aiGroup.appendChild(existingCopilot);
                }

                // Ordenar SISTEMA: Ajustes antes que Sitio
                const landingEl = sysGroup.querySelector('#rail-landing-btn');
                if (landingEl) sysGroup.appendChild(landingEl);

                railNav.append(opGroup, aiGroup, sysGroup);
            }
        }

        ensureLogoutControls(document.querySelector('.rail-bottom'));
        updateNavPermissions();
        syncRailTooltipLabels();
        bindRailTooltips(document.querySelector('.left-rail'));
        applyRailCollapsed(readRailCollapsed());
        if (window.CRMUser) {
            renderUserSection(window.CRMUser);
        }
    }

    window.CRMNav = {
        setUserProfile: renderUserSection,
        refreshPermissions: updateNavPermissions
    };

    window.addEventListener('crm:auth-ready', (e) => {
        renderUserSection(e.detail);
    });

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', upgradeRail);
    } else {
        upgradeRail();
    }

    console.log(
        '%c[Nav] ✓ Navegación unificada con perfil y cierre de sesión.',
        'color: #10b981; font-weight: bold;'
    );
})();
