document.addEventListener('DOMContentLoaded', () => {

    if (!window.CRMUI) {
        console.error('CRMUI no está cargado. Agrega <script src="crmUI.js"></script> en settings.html');
        return;
    }

    // FASE E.2: alias para sanitización
    const escapeHTML = CRMUI.escapeHTML;

    function isAdmin() {
        if (window.CRMStore && typeof window.CRMStore.isAdmin === 'function') {
            return window.CRMStore.isAdmin();
        }
        const user = window.CRMUser;
        if (user && user.uid && user.workspaceId && String(user.uid) === String(user.workspaceId)) return true;
        return Boolean(user && user.role === 'admin');
    }

    function canManageTeam() {
        if (isAdmin()) return true;
        if (window.CRMStore && typeof window.CRMStore.hasPermission === 'function') {
            return window.CRMStore.hasPermission('manage_team');
        }
        return false;
    }

    function resolveStrictAdminAccess() {
        if (window.CRMStore && typeof window.CRMStore.isReady === 'function' && window.CRMStore.isReady()) {
            return isAdmin();
        }
        const user = window.CRMUser;
        if (user && user.uid && user.workspaceId && String(user.uid) === String(user.workspaceId)) return true;
        return Boolean(user && user.role === 'admin');
    }

    function resolveManageAccess() {
        if (window.CRMStore && typeof window.CRMStore.isReady === 'function' && window.CRMStore.isReady()) {
            return canManageTeam();
        }
        return resolveStrictAdminAccess();
    }

    // =====================================================================
    // 1. NAVEGACIÓN ENTRE PESTAÑAS DEL SUBMENÚ DE CONFIGURACIÓN
    //    - "🎨 Apariencia": disponible para TODOS los usuarios.
    //    - "👥 Equipo y Llaves de Acceso": SOLO Administrador (isAdmin).
    //    - "⚡ Plantillas rápidas": Administrador o permiso manage_team.
    // =====================================================================
    const tabs = document.querySelectorAll('.settings-tab');
    const panels = document.querySelectorAll('.settings-panel');
    let userPickedTab = false;
    let lastAccessKey = null;

    function getRequestedSectionTarget() {
        try {
            const params = new URLSearchParams(window.location.search);
            const sec = String(params.get('section') || '').trim().toLowerCase();
            if (sec === 'templates' || sec === 'plantillas') return 'sec-templates';
            if (sec === 'whatsapp' || sec === 'canales') return 'sec-whatsapp';
            if (sec === 'team' || sec === 'equipo') return 'sec-team';
            if (sec === 'appearance' || sec === 'apariencia') return 'sec-appearance';
            const hash = String(window.location.hash || '').replace(/^#/, '').trim().toLowerCase();
            if (hash === 'templates' || hash === 'sec-templates') return 'sec-templates';
            if (hash === 'whatsapp' || hash === 'sec-whatsapp') return 'sec-whatsapp';
            if (hash === 'team' || hash === 'sec-team') return 'sec-team';
            if (hash === 'appearance' || hash === 'sec-appearance') return 'sec-appearance';
        } catch (e) { /* ignore */ }
        return null;
    }

    const requestedSectionTarget = getRequestedSectionTarget();

    function activateTab(targetId) {
        let target = Array.from(tabs).find((t) => t.getAttribute('data-target') === targetId && !t.hidden);
        if (!target) {
            targetId = 'sec-appearance';
            target = Array.from(tabs).find((t) => t.getAttribute('data-target') === targetId);
        }
        tabs.forEach((t) => t.classList.toggle('active', t === target));
        panels.forEach((panel) => {
            const isTarget = panel.id === targetId;
            panel.hidden = !isTarget;
            panel.classList.toggle('active', isTarget);
        });
    }

    function applyAccessMode() {
        const strictAdmin = resolveStrictAdminAccess();
        const canManage = resolveManageAccess();

        document.querySelectorAll('[data-strict-admin]').forEach((el) => {
            if (el.classList.contains('settings-panel')) {
                if (!strictAdmin) el.hidden = true;
            } else {
                el.hidden = !strictAdmin;
            }
        });

        document.querySelectorAll('[data-manage-team]').forEach((el) => {
            if (el.classList.contains('settings-panel')) {
                if (!canManage) el.hidden = true;
            } else {
                el.hidden = !canManage;
            }
        });

        const activeTab = document.querySelector('.settings-tab.active');
        const activeTarget = activeTab && !activeTab.hidden ? activeTab.getAttribute('data-target') : null;
        const accessKey = `${strictAdmin ? 1 : 0}_${canManage ? 1 : 0}`;

        if (!canManage) {
            activateTab('sec-appearance');
        } else if (lastAccessKey !== accessKey && !userPickedTab) {
            const defaultTarget = strictAdmin ? 'sec-team' : 'sec-templates';
            activateTab(requestedSectionTarget || defaultTarget);
        } else {
            activateTab(activeTarget || 'sec-appearance');
        }
        lastAccessKey = accessKey;
        return { strictAdmin, canManage };
    }

    tabs.forEach((tab) => {
        tab.addEventListener('click', () => {
            userPickedTab = true;
            activateTab(tab.getAttribute('data-target'));
        });
    });

    applyAccessMode();

    // =====================================================================
    // 3. CONSTRUCTOR DE ROLES Y PERMISOS (FIRESTORE REAL)
    // =====================================================================
    const rolesTableBody = document.getElementById('roles-table-body');
    const createRoleBtn = document.getElementById('btn-create-role');
    const roleModal = document.getElementById('modal-role-editor');
    const roleModalTitle = document.getElementById('role-modal-title');
    const roleForm = document.getElementById('form-role-editor');
    const roleEditIdInput = document.getElementById('role-edit-id');
    const roleNameInput = document.getElementById('role-name-input');
    const rolePermsGroups = document.getElementById('role-perms-groups');
    const saveRoleBtn = document.getElementById('btn-save-role');
    const closeRoleModalBtn = document.getElementById('btn-close-role-modal');
    const cancelRoleModalBtn = document.getElementById('btn-cancel-role-modal');

    function getRolesList() {
        return window.CRMStore && typeof window.CRMStore.getRoles === 'function'
            ? window.CRMStore.getRoles()
            : [];
    }

    function getPermissionGroups() {
        return window.CRMStore && typeof window.CRMStore.getPermissionDefinitions === 'function'
            ? window.CRMStore.getPermissionDefinitions()
            : [];
    }

    function getTotalPermissionCount() {
        return getPermissionGroups().reduce((acc, grp) => acc + grp.permissions.length, 0);
    }

    function countActivePermissions(role) {
        if (!role || !role.permissions) return 0;
        const groups = getPermissionGroups();
        let active = 0;
        groups.forEach((grp) => {
            grp.permissions.forEach((p) => {
                if (role.permissions[p.key]) active += 1;
            });
        });
        return active;
    }

    function formatRolePill(roleId) {
        const key = String(roleId || 'asesor').trim();
        const roleObj = window.CRMStore && typeof window.CRMStore.getRoleById === 'function'
            ? window.CRMStore.getRoleById(key)
            : null;
        if (key === 'admin') {
            return { cls: 'admin', label: (roleObj && roleObj.name) || 'Administrador' };
        }
        if (key === 'asesor') {
            return { cls: 'asesor', label: (roleObj && roleObj.name) || 'Asesor' };
        }
        return {
            cls: 'custom',
            label: (roleObj && roleObj.name) || key
        };
    }

    function renderPermissionCheckboxes(permissionsMap) {
        if (!rolePermsGroups) return;
        rolePermsGroups.replaceChildren();

        const groups = getPermissionGroups();
        groups.forEach((grp) => {
            const groupBox = document.createElement('div');
            groupBox.className = 'role-perm-group';

            const titleEl = document.createElement('div');
            titleEl.className = 'role-perm-group-title';
            titleEl.textContent = grp.label;
            groupBox.appendChild(titleEl);

            const listEl = document.createElement('div');
            listEl.className = 'role-perm-list';

            grp.permissions.forEach((perm) => {
                const label = document.createElement('label');
                label.className = 'role-perm-item';

                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.name = 'role-perm';
                cb.value = perm.key;
                cb.checked = Boolean(permissionsMap && permissionsMap[perm.key]);

                const textSpan = document.createElement('span');
                textSpan.textContent = perm.label;

                label.append(cb, textSpan);
                listEl.appendChild(label);
            });

            groupBox.appendChild(listEl);
            rolePermsGroups.appendChild(groupBox);
        });
    }

    function openRoleModal(roleId = null) {
        if (!isAdmin() || !roleModal || !roleForm) return;
        const existing = roleId && window.CRMStore && typeof window.CRMStore.getRoleById === 'function'
            ? window.CRMStore.getRoleById(roleId)
            : null;

        if (existing && (existing.id === 'admin' || existing.protected)) {
            CRMUI.toast('El rol Administrador está protegido y no se puede editar.', 'warning');
            return;
        }

        if (existing) {
            roleModalTitle.textContent = `Editar rol: ${existing.name}`;
            roleEditIdInput.value = existing.id;
            roleNameInput.value = existing.name;
            renderPermissionCheckboxes(existing.permissions);
        } else {
            roleModalTitle.textContent = 'Crear nuevo rol';
            roleEditIdInput.value = '';
            roleNameInput.value = '';
            renderPermissionCheckboxes({
                view_dashboard: true,
                view_leads: true,
                reply_chats: true
            });
        }

        roleModal.hidden = false;
        roleNameInput.focus();
    }

    function closeRoleModal() {
        if (!roleModal || !roleForm) return;
        roleModal.hidden = true;
        roleForm.reset();
        roleEditIdInput.value = '';
    }

    if (createRoleBtn) {
        createRoleBtn.addEventListener('click', () => openRoleModal(null));
    }
    if (closeRoleModalBtn) {
        closeRoleModalBtn.addEventListener('click', closeRoleModal);
    }
    if (cancelRoleModalBtn) {
        cancelRoleModalBtn.addEventListener('click', closeRoleModal);
    }
    if (roleModal) {
        roleModal.addEventListener('click', (e) => {
            if (e.target === roleModal) closeRoleModal();
        });
    }

    if (roleForm) {
        roleForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!isAdmin() || !window.CRMStore || typeof window.CRMStore.saveRole !== 'function') return;

            const name = roleNameInput.value.trim();
            if (!name) {
                CRMUI.toast('Escribe un nombre para el rol.', 'warning');
                roleNameInput.focus();
                return;
            }

            const permissions = {};
            rolePermsGroups.querySelectorAll('input[name="role-perm"]').forEach((cb) => {
                permissions[cb.value] = cb.checked;
            });

            const editId = roleEditIdInput.value.trim();
            const originalLabel = saveRoleBtn ? saveRoleBtn.textContent : 'Guardar Rol';
            if (saveRoleBtn) {
                saveRoleBtn.disabled = true;
                saveRoleBtn.textContent = 'Guardando…';
            }

            try {
                await window.CRMStore.saveRole({
                    id: editId || undefined,
                    name,
                    permissions
                });
                closeRoleModal();
                CRMUI.toast(
                    editId
                        ? `Rol "${name}" actualizado. Los cambios aplican en tiempo real.`
                        : `Rol "${name}" creado correctamente.`,
                    'success'
                );
            } catch (err) {
                console.error('[Settings] Error guardando rol:', err);
                CRMUI.toast((err && err.message) || 'No se pudo guardar el rol.', 'error');
            } finally {
                if (saveRoleBtn) {
                    saveRoleBtn.disabled = false;
                    saveRoleBtn.textContent = originalLabel;
                }
            }
        });
    }

    function renderRolesTable() {
        if (!rolesTableBody) return;
        const roles = getRolesList();
        const totalPerms = getTotalPermissionCount();
        rolesTableBody.replaceChildren();

        if (roles.length === 0) {
            const tr = document.createElement('tr');
            const td = document.createElement('td');
            td.colSpan = 3;
            td.className = 'empty-table-cell';
            td.textContent = 'No hay roles configurados.';
            tr.appendChild(td);
            rolesTableBody.appendChild(tr);
            return;
        }

        roles.forEach((role) => {
            const tr = document.createElement('tr');
            const isProtected = role.id === 'admin' || Boolean(role.protected);
            const isBuiltInAsesor = role.id === 'asesor';
            const pill = formatRolePill(role.id);
            const activeCount = countActivePermissions(role);

            const nameTd = document.createElement('td');
            const nameWrap = document.createElement('div');
            nameWrap.className = 'role-name-cell';

            const pillSpan = document.createElement('span');
            pillSpan.className = `role-pill ${pill.cls}`;
            pillSpan.textContent = role.name;
            nameWrap.appendChild(pillSpan);

            const typeTag = document.createElement('span');
            typeTag.className = `role-type-tag${isProtected ? ' protected' : ''}`;
            typeTag.textContent = isProtected
                ? 'Protegido'
                : (isBuiltInAsesor ? 'Predeterminado' : 'Personalizado');
            nameWrap.appendChild(typeTag);
            nameTd.appendChild(nameWrap);

            const countTd = document.createElement('td');
            const countSpan = document.createElement('span');
            countSpan.className = 'role-perm-count';
            countSpan.textContent = `${activeCount} / ${totalPerms} permisos activos`;
            countTd.appendChild(countSpan);

            const actionsTd = document.createElement('td');
            if (isProtected) {
                const lockedSpan = document.createElement('span');
                lockedSpan.className = 'role-locked-label';
                lockedSpan.textContent = '🔒 Acceso total fijo';
                actionsTd.appendChild(lockedSpan);
            } else {
                const actionsWrap = document.createElement('div');
                actionsWrap.className = 'invite-actions-cell';

                const editBtn = document.createElement('button');
                editBtn.type = 'button';
                editBtn.className = 'btn-copy-code';
                editBtn.textContent = '✏️ Editar';
                editBtn.addEventListener('click', () => openRoleModal(role.id));
                actionsWrap.appendChild(editBtn);

                if (!isBuiltInAsesor) {
                    const delBtn = document.createElement('button');
                    delBtn.type = 'button';
                    delBtn.className = 'btn-revoke-code';
                    delBtn.textContent = 'Eliminar';
                    delBtn.addEventListener('click', async () => {
                        if (!isAdmin()) return;
                        const confirmed = await CRMUI.confirm({
                            title: `¿Eliminar el rol "${role.name}"?`,
                            message: 'Los usuarios que tenían este rol pasarán a usar los permisos por defecto de Asesor hasta que les asignes otro rol.',
                            confirmText: 'Sí, eliminar',
                            cancelText: 'Cancelar',
                            danger: true
                        });
                        if (!confirmed) return;
                        try {
                            await window.CRMStore.deleteRole(role.id);
                            CRMUI.toast(`Rol "${role.name}" eliminado.`, 'info');
                        } catch (err) {
                            console.error('[Settings] Error eliminando rol:', err);
                            CRMUI.toast((err && err.message) || 'No se pudo eliminar el rol.', 'error');
                        }
                    });
                    actionsWrap.appendChild(delBtn);
                }

                actionsTd.appendChild(actionsWrap);
            }

            tr.append(nameTd, countTd, actionsTd);
            rolesTableBody.appendChild(tr);
        });
    }

    // =====================================================================
    // 4. EQUIPO Y LLAVES DE ACCESO (SOLO ADMIN — FIRESTORE REAL)
    // =====================================================================
    const inviteRoleSelect = document.getElementById('invite-role-select');
    const generateInviteBtn = document.getElementById('btn-generate-invite');
    const invitesTableBody = document.getElementById('invites-table-body');
    const teamTableBody = document.getElementById('team-table-body');

    let unsubInvites = null;
    let activeInvitesWorkspaceId = null;
    let latestInvites = [];

    function renderInviteRoleOptions() {
        if (!inviteRoleSelect) return;
        const roles = getRolesList();
        if (roles.length === 0) return;

        const prevValue = inviteRoleSelect.value;
        inviteRoleSelect.replaceChildren();

        roles.forEach((role) => {
            const opt = document.createElement('option');
            opt.value = role.id;
            if (role.id === 'admin') {
                opt.textContent = `${role.name} (Acceso completo al CRM)`;
            } else {
                const count = countActivePermissions(role);
                opt.textContent = `${role.name} (${count} permiso${count === 1 ? '' : 's'} activos)`;
            }
            inviteRoleSelect.appendChild(opt);
        });

        if (prevValue && roles.some((r) => r.id === prevValue)) {
            inviteRoleSelect.value = prevValue;
        } else if (roles.some((r) => r.id === 'asesor')) {
            inviteRoleSelect.value = 'asesor';
        }
    }

    function renderTeamMembers() {
        if (!teamTableBody) return;
        const wsId = window.CRMStore && typeof window.CRMStore.getWorkspaceId === 'function'
            ? window.CRMStore.getWorkspaceId()
            : (window.CRMUser && window.CRMUser.workspaceId);

        let members = window.CRMStore && typeof window.CRMStore.getMembers === 'function'
            ? window.CRMStore.getMembers()
            : [];

        if (members.length === 0 && window.CRMUser) {
            members = [{
                uid: window.CRMUser.uid,
                name: window.CRMUser.name || 'Administrador',
                email: window.CRMUser.email || '',
                role: window.CRMUser.role || 'admin'
            }];
        }

        const roles = getRolesList();
        teamTableBody.replaceChildren();

        if (members.length === 0) {
            const tr = document.createElement('tr');
            const td = document.createElement('td');
            td.colSpan = 5;
            td.className = 'empty-table-cell';
            td.textContent = 'No hay integrantes registrados en este espacio de trabajo.';
            tr.appendChild(td);
            teamTableBody.appendChild(tr);
            return;
        }

        members.forEach((m) => {
            const tr = document.createElement('tr');
            const isCurrent = window.CRMUser && m.uid === window.CRMUser.uid;
            const isWorkspaceOwner = Boolean(wsId && m.uid && String(m.uid) === String(wsId));
            const displayName = (m.name || m.email || 'Usuario') + (isCurrent ? ' (Tú)' : '');

            const nameTd = document.createElement('td');
            const nameStrong = document.createElement('strong');
            nameStrong.textContent = displayName;
            nameTd.appendChild(nameStrong);

            const emailTd = document.createElement('td');
            emailTd.textContent = m.email || '—';

            const roleTd = document.createElement('td');
            if (isWorkspaceOwner || !isAdmin()) {
                const pill = formatRolePill(isWorkspaceOwner ? 'admin' : m.role);
                const pillSpan = document.createElement('span');
                pillSpan.className = `role-pill ${pill.cls}`;
                pillSpan.textContent = isWorkspaceOwner ? 'Dueño (Administrador)' : pill.label;
                roleTd.appendChild(pillSpan);
            } else {
                const select = document.createElement('select');
                select.className = 'member-role-select';
                select.setAttribute('aria-label', `Rol de ${m.name || m.email || 'integrante'}`);

                const currentRoleId = (m.role && String(m.role).trim()) || 'asesor';
                let foundCurrent = false;

                roles.forEach((role) => {
                    const opt = document.createElement('option');
                    opt.value = role.id;
                    opt.textContent = role.name;
                    if (role.id === currentRoleId) {
                        opt.selected = true;
                        foundCurrent = true;
                    }
                    select.appendChild(opt);
                });

                if (!foundCurrent) {
                    const fallbackOpt = document.createElement('option');
                    fallbackOpt.value = currentRoleId;
                    fallbackOpt.textContent = `${currentRoleId} (eliminado)`;
                    fallbackOpt.selected = true;
                    select.appendChild(fallbackOpt);
                }

                select.addEventListener('change', async () => {
                    const newRoleId = select.value;
                    const roleObj = window.CRMStore.getRoleById(newRoleId);
                    select.disabled = true;
                    try {
                        await window.CRMStore.updateMemberRole(m.uid, newRoleId);
                        CRMUI.toast(
                            `Rol de ${m.name || m.email || 'integrante'} actualizado a "${(roleObj && roleObj.name) || newRoleId}".`,
                            'success'
                        );
                    } catch (err) {
                        console.error('[Settings] Error actualizando rol del integrante:', err);
                        select.value = currentRoleId;
                        CRMUI.toast((err && err.message) || 'No se pudo cambiar el rol en Firestore.', 'error');
                    } finally {
                        select.disabled = false;
                    }
                });

                roleTd.appendChild(select);
            }

            const statusTd = document.createElement('td');
            const statusSpan = document.createElement('span');
            statusSpan.className = 'status-dot-text active';
            statusSpan.textContent = '● Activo';
            statusTd.appendChild(statusSpan);

            const actionsTd = document.createElement('td');
            const isTargetAdmin = String(m.role || '').trim() === 'admin';
            const canRevoke = Boolean(
                m.uid
                && !isCurrent
                && !isWorkspaceOwner
                && (isAdmin() || (canManageTeam() && !isTargetAdmin))
            );

            if (canRevoke) {
                const revokeBtn = document.createElement('button');
                revokeBtn.type = 'button';
                revokeBtn.className = 'btn-revoke-code';
                revokeBtn.textContent = 'Revocar acceso';
                revokeBtn.addEventListener('click', async () => {
                    const memberName = m.name || m.email || 'este integrante';
                    const confirmed = await CRMUI.confirm({
                        title: `¿Revocar el acceso de ${memberName} a este workspace?`,
                        message: 'El integrante será eliminado del equipo y dejará de aparecer en este espacio de trabajo.',
                        confirmText: 'Sí, revocar acceso',
                        cancelText: 'Cancelar',
                        danger: true
                    });
                    if (!confirmed) return;

                    revokeBtn.disabled = true;
                    try {
                        await window.CRMStore.removeMember(m.uid);
                        CRMUI.toast(`Acceso de ${memberName} revocado correctamente.`, 'success');
                        renderTeamMembers();
                    } catch (err) {
                        console.error('[Settings] Error revocando acceso del integrante:', err);
                        revokeBtn.disabled = false;
                        CRMUI.toast((err && err.message) || 'No se pudo revocar el acceso del integrante.', 'error');
                    }
                });
                actionsTd.appendChild(revokeBtn);
            } else {
                actionsTd.textContent = '—';
            }

            tr.append(nameTd, emailTd, roleTd, statusTd, actionsTd);
            teamTableBody.appendChild(tr);
        });
    }

    function renderInvitesTable(invites) {
        if (!invitesTableBody) return;
        latestInvites = Array.isArray(invites) ? invites : [];
        invitesTableBody.replaceChildren();

        if (latestInvites.length === 0) {
            const tr = document.createElement('tr');
            const td = document.createElement('td');
            td.colSpan = 4;
            td.className = 'empty-table-cell';
            td.textContent = 'Aún no has generado códigos de empresa. Usa el botón "🔑 Generar Código" para invitar a tu equipo.';
            tr.appendChild(td);
            invitesTableBody.appendChild(tr);
            return;
        }

        latestInvites.forEach((inv) => {
            const tr = document.createElement('tr');
            const pill = formatRolePill(inv.role);
            const isUsed = Boolean(inv.used);
            const statusText = isUsed
                ? `Usado${inv.usedByName ? ' por ' + inv.usedByName : (inv.usedByEmail ? ' por ' + inv.usedByEmail : '')}`
                : '● Disponible';

            const codeTd = document.createElement('td');
            const codePill = document.createElement('span');
            codePill.className = 'invite-code-pill';
            codePill.textContent = inv.code || inv.id || '';
            codeTd.appendChild(codePill);

            const roleTd = document.createElement('td');
            const roleSpan = document.createElement('span');
            roleSpan.className = `role-pill ${pill.cls}`;
            roleSpan.textContent = pill.label;
            roleTd.appendChild(roleSpan);

            const statusTd = document.createElement('td');
            const statusSpan = document.createElement('span');
            statusSpan.className = `status-dot-text ${isUsed ? 'used' : 'active'}`;
            statusSpan.textContent = statusText;
            statusTd.appendChild(statusSpan);

            const actionsTd = document.createElement('td');
            const actionsWrap = document.createElement('div');
            actionsWrap.className = 'invite-actions-cell';

            const copyBtn = document.createElement('button');
            copyBtn.type = 'button';
            copyBtn.className = 'btn-copy-code';
            copyBtn.textContent = '📋 Copiar';
            copyBtn.addEventListener('click', async () => {
                const codeStr = inv.code || inv.id || '';
                try {
                    await navigator.clipboard.writeText(codeStr);
                    const orig = copyBtn.textContent;
                    copyBtn.textContent = '✔ Copiado';
                    setTimeout(() => { copyBtn.textContent = orig; }, 1800);
                    CRMUI.toast(`Código ${codeStr} copiado al portapapeles.`, 'success');
                } catch (err) {
                    CRMUI.toast(`Copia manualmente el código: ${codeStr}`, 'info');
                }
            });
            actionsWrap.appendChild(copyBtn);

            const copyLinkBtn = document.createElement('button');
            copyLinkBtn.type = 'button';
            copyLinkBtn.className = 'btn-copy-code';
            copyLinkBtn.textContent = '🔗 Copiar enlace';
            copyLinkBtn.addEventListener('click', async () => {
                const codeStr = inv.code || inv.id || '';
                const inviteUrl = `${window.location.origin}/index.html?code=${encodeURIComponent(codeStr)}`;
                try {
                    await navigator.clipboard.writeText(inviteUrl);
                    const orig = copyLinkBtn.textContent;
                    copyLinkBtn.textContent = '✔ Enlace copiado';
                    setTimeout(() => { copyLinkBtn.textContent = orig; }, 1800);
                    CRMUI.toast(`Enlace de invitación copiado al portapapeles.`, 'success');
                } catch (err) {
                    CRMUI.toast(`Copia manualmente el enlace: ${inviteUrl}`, 'info');
                }
            });
            actionsWrap.appendChild(copyLinkBtn);

            if (!isUsed) {
                const revokeBtn = document.createElement('button');
                revokeBtn.type = 'button';
                revokeBtn.className = 'btn-revoke-code';
                revokeBtn.textContent = 'Revocar';
                revokeBtn.addEventListener('click', async () => {
                    if (!isAdmin() || !window.firebaseDB) return;
                    const codeStr = inv.code || inv.id || '';
                    const confirmed = await CRMUI.confirm({
                        title: `¿Revocar código ${codeStr}?`,
                        message: 'Este código dejará de funcionar para nuevos registros.',
                        confirmText: 'Sí, revocar',
                        cancelText: 'Cancelar',
                        danger: true
                    });
                    if (!confirmed) return;
                    try {
                        await window.firebaseDB.collection('invites').doc(codeStr).delete();
                        CRMUI.toast(`Código ${codeStr} revocado.`, 'info');
                    } catch (err) {
                        console.error('[Settings] Error revocando código:', err);
                        CRMUI.toast('No se pudo revocar el código.', 'error');
                    }
                });
                actionsWrap.appendChild(revokeBtn);
            }

            actionsTd.appendChild(actionsWrap);
            tr.append(codeTd, roleTd, statusTd, actionsTd);
            invitesTableBody.appendChild(tr);
        });
    }

    function subscribeInvites() {
        if (!isAdmin() || !window.firebaseDB || !window.CRMStore) return;
        const wsId = window.CRMStore.getWorkspaceId();
        if (!wsId) return;
        if (activeInvitesWorkspaceId === wsId && unsubInvites) return;

        if (unsubInvites) {
            try { unsubInvites(); } catch (e) { /* ignore */ }
            unsubInvites = null;
        }
        activeInvitesWorkspaceId = wsId;

        unsubInvites = window.firebaseDB
            .collection('invites')
            .where('workspaceId', '==', wsId)
            .onSnapshot(
                (snap) => {
                    const list = snap.docs
                        .map((doc) => Object.assign({ id: doc.id }, doc.data()))
                        .sort((a, b) => {
                            const tA = a.createdAt && typeof a.createdAt.toMillis === 'function' ? a.createdAt.toMillis() : (Number(a.createdAt) || 0);
                            const tB = b.createdAt && typeof b.createdAt.toMillis === 'function' ? b.createdAt.toMillis() : (Number(b.createdAt) || 0);
                            return tB - tA;
                        });
                    renderInvitesTable(list);
                },
                (err) => {
                    console.error('[Settings] Error cargando códigos de empresa:', err);
                    renderInvitesTable([]);
                }
            );
    }

    function buildRandomCompanyCode(length = 8) {
        const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        const chars = [];
        if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
            const bytes = new Uint8Array(length);
            window.crypto.getRandomValues(bytes);
            for (let i = 0; i < length; i++) {
                chars.push(alphabet[bytes[i] % alphabet.length]);
            }
        } else {
            for (let i = 0; i < length; i++) {
                chars.push(alphabet[Math.floor(Math.random() * alphabet.length)]);
            }
        }
        return `CRM-${chars.join('')}`;
    }

    if (generateInviteBtn) {
        generateInviteBtn.addEventListener('click', async () => {
            if (!isAdmin()) {
                CRMUI.toast('Solo un administrador puede generar códigos de empresa.', 'warning');
                return;
            }
            if (!window.firebaseDB || !window.CRMStore || !window.CRMUser) {
                CRMUI.toast('Espera a que termine de cargar tu sesión.', 'warning');
                return;
            }

            const wsId = window.CRMStore.getWorkspaceId() || window.CRMUser.workspaceId;
            if (!wsId) {
                CRMUI.toast('No se encontró un espacio de trabajo activo.', 'error');
                return;
            }

            const selectedRoleId = inviteRoleSelect && inviteRoleSelect.value
                ? String(inviteRoleSelect.value).trim()
                : 'asesor';
            const roleObj = window.CRMStore.getRoleById(selectedRoleId) || window.CRMStore.getRoleById('asesor');
            const role = roleObj ? roleObj.id : 'asesor';
            const roleLabel = roleObj ? roleObj.name : role;

            const originalLabel = generateInviteBtn.textContent;
            generateInviteBtn.disabled = true;
            generateInviteBtn.textContent = 'Generando…';

            try {
                let code = '';
                for (let attempt = 0; attempt < 6; attempt++) {
                    const candidate = buildRandomCompanyCode();
                    const existing = await window.firebaseDB.collection('invites').doc(candidate).get();
                    if (!existing.exists) {
                        code = candidate;
                        break;
                    }
                }
                if (!code) {
                    code = buildRandomCompanyCode(10);
                }

                const ts = window.firebase && window.firebase.firestore
                    ? window.firebase.firestore.FieldValue.serverTimestamp()
                    : Date.now();

                await window.firebaseDB.collection('invites').doc(code).set({
                    code,
                    workspaceId: wsId,
                    workspaceName: window.CRMUser.company || 'Mi Empresa',
                    role,
                    createdBy: window.CRMUser.uid,
                    createdByName: window.CRMUser.name || window.CRMUser.email || 'Administrador',
                    createdAt: ts,
                    used: false
                });

                CRMUI.toast(`Código ${code} generado para rol ${roleLabel}.`, 'success');
                subscribeInvites();
            } catch (err) {
                console.error('[Settings] Error generando código de empresa:', err);
                CRMUI.toast('No se pudo generar el código. Verifica permisos en Firestore.', 'error');
            } finally {
                generateInviteBtn.disabled = false;
                generateInviteBtn.textContent = originalLabel;
            }
        });
    }

    function refreshRolesUI() {
        if (!resolveStrictAdminAccess()) return;
        renderRolesTable();
        renderInviteRoleOptions();
        renderTeamMembers();
        if (latestInvites.length > 0) {
            renderInvitesTable(latestInvites);
        }
    }

    // =====================================================================
    // 5B. PLANTILLAS RÁPIDAS (/workspaces/{wsId}/settings/templates)
    // =====================================================================
    const templatesTableBody = document.getElementById('templates-table-body');
    const createTemplateBtn = document.getElementById('btn-create-template');
    const templateModal = document.getElementById('modal-template-editor');
    const templateModalTitle = document.getElementById('template-modal-title');
    const templateForm = document.getElementById('form-template-editor');
    const templateEditIdInput = document.getElementById('template-edit-id');
    const templateTitleInput = document.getElementById('template-title-input');
    const templateShortcutInput = document.getElementById('template-shortcut-input');
    const templateBodyInput = document.getElementById('template-body-input');
    const templateLivePreview = document.getElementById('template-live-preview');
    const saveTemplateBtn = document.getElementById('btn-save-template');
    const closeTemplateModalBtn = document.getElementById('btn-close-template-modal');
    const cancelTemplateModalBtn = document.getElementById('btn-cancel-template-modal');

    let shortcutManuallyEdited = false;

    function updateTemplateLivePreview() {
        if (!templateLivePreview || !templateBodyInput) return;
        const raw = templateBodyInput.value;
        if (!raw.trim()) {
            templateLivePreview.textContent = 'Escribe el mensaje para ver cómo lo recibirá el cliente…';
            return;
        }
        const rendered = raw
            .replace(/\{\{\s*nombre\s*\}\}/gi, 'Ana')
            .replace(/\{\{\s*empresa\s*\}\}/gi, 'Empresa Demo');
        templateLivePreview.textContent = rendered;
    }

    function slugifyShortcut(raw) {
        return String(raw || '')
            .trim()
            .replace(/^\/+/, '')
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-z0-9_-]+/g, '')
            .slice(0, 32);
    }

    function getTemplatesList() {
        return window.CRMStore && typeof window.CRMStore.getTemplates === 'function'
            ? window.CRMStore.getTemplates()
            : [];
    }

    function openTemplateModal(tpl = null) {
        if (!canManageTeam() || !templateModal || !templateForm) return;
        shortcutManuallyEdited = Boolean(tpl);

        if (tpl) {
            templateModalTitle.textContent = `Editar plantilla: /${tpl.shortcut}`;
            templateEditIdInput.value = tpl.id || '';
            templateTitleInput.value = tpl.title || '';
            templateShortcutInput.value = tpl.shortcut || '';
            templateBodyInput.value = tpl.body || '';
        } else {
            templateModalTitle.textContent = 'Nueva plantilla rápida';
            templateEditIdInput.value = '';
            templateTitleInput.value = '';
            templateShortcutInput.value = '';
            templateBodyInput.value = '';
        }

        updateTemplateLivePreview();
        templateModal.hidden = false;
        templateTitleInput.focus();
    }

    function closeTemplateModal() {
        if (!templateModal || !templateForm) return;
        templateModal.hidden = true;
        templateForm.reset();
        templateEditIdInput.value = '';
        shortcutManuallyEdited = false;
        updateTemplateLivePreview();
    }

    if (createTemplateBtn) {
        createTemplateBtn.addEventListener('click', () => openTemplateModal(null));
    }
    if (closeTemplateModalBtn) {
        closeTemplateModalBtn.addEventListener('click', closeTemplateModal);
    }
    if (cancelTemplateModalBtn) {
        cancelTemplateModalBtn.addEventListener('click', closeTemplateModal);
    }
    if (templateModal) {
        templateModal.addEventListener('click', (e) => {
            if (e.target === templateModal) closeTemplateModal();
        });
    }

    if (templateBodyInput) {
        templateBodyInput.addEventListener('input', updateTemplateLivePreview);
    }

    if (templateTitleInput && templateShortcutInput) {
        templateTitleInput.addEventListener('input', () => {
            if (!shortcutManuallyEdited && !templateEditIdInput.value) {
                templateShortcutInput.value = slugifyShortcut(templateTitleInput.value);
            }
        });
        templateShortcutInput.addEventListener('input', () => {
            shortcutManuallyEdited = true;
            templateShortcutInput.value = slugifyShortcut(templateShortcutInput.value);
        });
    }

    document.querySelectorAll('.template-var-chip[data-template-var]').forEach((chip) => {
        chip.addEventListener('click', () => {
            if (!templateBodyInput) return;
            const variable = chip.getAttribute('data-template-var') || '';
            const start = templateBodyInput.selectionStart ?? templateBodyInput.value.length;
            const end = templateBodyInput.selectionEnd ?? templateBodyInput.value.length;
            const before = templateBodyInput.value.slice(0, start);
            const after = templateBodyInput.value.slice(end);
            templateBodyInput.value = `${before}${variable}${after}`;
            const nextPos = start + variable.length;
            updateTemplateLivePreview();
            templateBodyInput.focus();
            templateBodyInput.setSelectionRange(nextPos, nextPos);
        });
    });

    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (templateModal && !templateModal.hidden) {
            closeTemplateModal();
        } else if (roleModal && !roleModal.hidden) {
            closeRoleModal();
        }
    });

    if (templateForm) {
        templateForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!canManageTeam() || !window.CRMStore || typeof window.CRMStore.saveTemplate !== 'function') return;

            const title = templateTitleInput.value.trim();
            const shortcut = slugifyShortcut(templateShortcutInput.value);
            const body = templateBodyInput.value.trim();
            const editId = templateEditIdInput.value.trim();

            if (!title || !shortcut || !body) {
                CRMUI.toast('Completa el título, el atajo y el texto de la plantilla.', 'warning');
                return;
            }

            const existingTemplates = getTemplatesList();
            const hasDuplicate = existingTemplates.some(
                (t) => String(t.shortcut || '').trim().toLowerCase() === shortcut.toLowerCase()
                    && String(t.id || '') !== editId
            );
            if (hasDuplicate) {
                CRMUI.toast(`Ya existe una plantilla con el atajo "/${shortcut}". Elige otro atajo.`, 'warning');
                templateShortcutInput.focus();
                return;
            }

            const originalLabel = saveTemplateBtn ? saveTemplateBtn.textContent : 'Guardar Plantilla';
            if (saveTemplateBtn) {
                saveTemplateBtn.disabled = true;
                saveTemplateBtn.textContent = 'Guardando…';
            }

            try {
                await window.CRMStore.saveTemplate({
                    id: editId || undefined,
                    title,
                    shortcut,
                    body
                });
                closeTemplateModal();
                renderTemplatesTable();
                CRMUI.toast(
                    editId
                        ? `Plantilla "/${shortcut}" actualizada.`
                        : `Plantilla "/${shortcut}" creada.`,
                    'success'
                );
            } catch (err) {
                console.error('[Settings] Error guardando plantilla:', err);
                CRMUI.toast((err && err.message) || 'No se pudo guardar la plantilla.', 'error');
            } finally {
                if (saveTemplateBtn) {
                    saveTemplateBtn.disabled = false;
                    saveTemplateBtn.textContent = originalLabel;
                }
            }
        });
    }

    function renderTemplatesTable() {
        if (!templatesTableBody) return;
        const list = getTemplatesList();
        templatesTableBody.replaceChildren();

        if (list.length === 0) {
            const tr = document.createElement('tr');
            const td = document.createElement('td');
            td.colSpan = 4;
            td.className = 'empty-table-cell';
            td.textContent = 'Aún no hay plantillas rápidas. Pulsa "+ Nueva plantilla" para crear la primera.';
            tr.appendChild(td);
            templatesTableBody.appendChild(tr);
            return;
        }

        list.forEach((tpl) => {
            const tr = document.createElement('tr');

            const shortcutTd = document.createElement('td');
            const pill = document.createElement('span');
            pill.className = 'template-shortcut-pill';
            pill.textContent = `/${tpl.shortcut}`;
            shortcutTd.appendChild(pill);

            const titleTd = document.createElement('td');
            const titleStrong = document.createElement('strong');
            titleStrong.textContent = tpl.title;
            titleTd.appendChild(titleStrong);

            const bodyTd = document.createElement('td');
            const bodyPreview = document.createElement('div');
            bodyPreview.className = 'template-body-preview';
            bodyPreview.textContent = tpl.body;
            bodyPreview.title = tpl.body;
            bodyTd.appendChild(bodyPreview);

            const actionsTd = document.createElement('td');
            const actionsWrap = document.createElement('div');
            actionsWrap.className = 'invite-actions-cell';

            const editBtn = document.createElement('button');
            editBtn.type = 'button';
            editBtn.className = 'btn-copy-code';
            editBtn.textContent = '✏️ Editar';
            editBtn.addEventListener('click', () => openTemplateModal(tpl));
            actionsWrap.appendChild(editBtn);

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'btn-revoke-code';
            delBtn.textContent = 'Eliminar';
            delBtn.addEventListener('click', async () => {
                if (!canManageTeam()) return;
                const confirmed = await CRMUI.confirm({
                    title: `¿Eliminar la plantilla "/${tpl.shortcut}"?`,
                    message: 'Dejará de aparecer en el menú de plantillas rápidas del Buzón de Conversaciones.',
                    confirmText: 'Sí, eliminar',
                    cancelText: 'Cancelar',
                    danger: true
                });
                if (!confirmed) return;
                try {
                    await window.CRMStore.deleteTemplate(tpl.id);
                    renderTemplatesTable();
                    CRMUI.toast(`Plantilla "/${tpl.shortcut}" eliminada.`, 'info');
                } catch (err) {
                    console.error('[Settings] Error eliminando plantilla:', err);
                    CRMUI.toast((err && err.message) || 'No se pudo eliminar la plantilla.', 'error');
                }
            });
            actionsWrap.appendChild(delBtn);

            actionsTd.appendChild(actionsWrap);
            tr.append(shortcutTd, titleTd, bodyTd, actionsTd);
            templatesTableBody.appendChild(tr);
        });
    }

    function loadAllSettings() {
        const { strictAdmin, canManage } = applyAccessMode();
        if (strictAdmin) {
            refreshRolesUI();
            subscribeInvites();
        }
        if (canManage) {
            renderTemplatesTable();
        }
        if (strictAdmin) {
            initWhatsAppPanel();
        }
    }

    // =====================================================================
    // 5B. CONEXIÓN WHATSAPP (QR MULTI-CLIENTE EN TIEMPO REAL)
    // =====================================================================
    const waStatusPill = document.getElementById('wa-status-pill');
    const waStatusSubtitle = document.getElementById('wa-status-subtitle');
    const waQrPanel = document.getElementById('wa-qr-panel');
    const waQrImage = document.getElementById('wa-qr-image');
    const waConnectBtn = document.getElementById('btn-wa-connect');
    const waDisconnectBtn = document.getElementById('btn-wa-disconnect');
    let waSettingsUnsub = null;
    let waSubscribedWorkspaceId = null;

    function renderWhatsAppState(data) {
        if (!waStatusPill) return;
        const status = (data && data.status) ? String(data.status).toLowerCase() : 'disconnected';
        const phone = (data && data.connectedPhone) ? String(data.connectedPhone).trim() : '';
        const name = (data && data.connectedName) ? String(data.connectedName).trim() : '';
        const qrDataUrl = (data && data.qrDataUrl) ? String(data.qrDataUrl) : '';

        waStatusPill.className = 'wa-status-pill';

        if (status === 'connected' && phone) {
            waStatusPill.classList.add('connected');
            waStatusPill.textContent = `🟢 Conectado (+${phone})`;
            if (waStatusSubtitle) {
                waStatusSubtitle.textContent = name
                    ? `Vinculado como "${name}" (+${phone}). Los mensajes entrantes y tu Asistente IA están activos en tiempo real.`
                    : `Número +${phone} vinculado y respondiendo en vivo con el CRM.`;
            }
            if (waQrPanel) waQrPanel.hidden = true;
            if (waConnectBtn) {
                waConnectBtn.textContent = '🔄 Reconectar WhatsApp';
                waConnectBtn.disabled = false;
            }
            if (waDisconnectBtn) {
                waDisconnectBtn.hidden = false;
                waDisconnectBtn.disabled = false;
            }
            return;
        }

        if (status === 'qr' && qrDataUrl) {
            waStatusPill.classList.add('qr');
            waStatusPill.textContent = '📱 Escanea el código QR';
            if (waStatusSubtitle) {
                waStatusSubtitle.textContent = 'Escanea este código desde WhatsApp en tu celular (se actualiza automáticamente).';
            }
            if (waQrImage) waQrImage.src = qrDataUrl;
            if (waQrPanel) waQrPanel.hidden = false;
            if (waConnectBtn) {
                waConnectBtn.textContent = '🔄 Generar nuevo QR';
                waConnectBtn.disabled = false;
            }
            if (waDisconnectBtn) {
                waDisconnectBtn.hidden = false;
                waDisconnectBtn.disabled = false;
            }
            return;
        }

        if (status === 'starting' || status === 'reconnecting' || status === 'disconnecting') {
            waStatusPill.classList.add('pending');
            waStatusPill.textContent = status === 'disconnecting' ? '⏳ Desconectando…' : '⏳ Generando código QR…';
            if (waStatusSubtitle) {
                waStatusSubtitle.textContent = status === 'disconnecting'
                    ? 'Cerrando la sesión de WhatsApp de forma segura…'
                    : 'Solicitando conexión al puente de WhatsApp. El QR aparecerá en unos segundos…';
            }
            if (waQrPanel) waQrPanel.hidden = true;
            if (waConnectBtn) waConnectBtn.disabled = true;
            if (waDisconnectBtn) waDisconnectBtn.disabled = true;
            return;
        }

        waStatusPill.classList.add('disconnected');
        waStatusPill.textContent = '⚪ Desconectado';
        if (waStatusSubtitle) {
            waStatusSubtitle.textContent = 'Haz clic en "Conectar WhatsApp (QR)" para vincular el número de tu negocio en 10 segundos.';
        }
        if (waQrPanel) waQrPanel.hidden = true;
        if (waConnectBtn) {
            waConnectBtn.textContent = '📱 Conectar WhatsApp (QR)';
            waConnectBtn.disabled = false;
        }
        if (waDisconnectBtn) {
            waDisconnectBtn.hidden = true;
            waDisconnectBtn.disabled = false;
        }
    }

    function initWhatsAppPanel() {
        const db = window.firebaseDB || (window.firebase && window.firebase.firestore ? window.firebase.firestore() : null);
        const workspaceId = (window.CRMStore && typeof window.CRMStore.getWorkspaceId === 'function' && window.CRMStore.getWorkspaceId())
            || (window.CRMUser && window.CRMUser.workspaceId)
            || null;

        if (!db || !workspaceId) return;
        if (waSubscribedWorkspaceId === workspaceId && waSettingsUnsub) return;

        if (waSettingsUnsub) {
            try { waSettingsUnsub(); } catch (e) { /* ignore */ }
            waSettingsUnsub = null;
        }
        waSubscribedWorkspaceId = workspaceId;

        waSettingsUnsub = db
            .collection('workspaces')
            .doc(workspaceId)
            .collection('settings')
            .doc('whatsapp')
            .onSnapshot(
                (snap) => renderWhatsAppState(snap.exists ? (snap.data() || {}) : {}),
                (err) => console.warn('[Settings] Error escuchando estado de WhatsApp:', err)
            );
    }

    async function sendWhatsAppManageAction(action) {
        const currentUser = window.firebaseAuth && window.firebaseAuth.currentUser;
        if (!currentUser || typeof currentUser.getIdToken !== 'function') {
            CRMUI.toast('Necesitas sesión activa para gestionar WhatsApp.', 'error');
            return;
        }
        const workspaceId = (window.CRMStore && typeof window.CRMStore.getWorkspaceId === 'function' && window.CRMStore.getWorkspaceId())
            || (window.CRMUser && window.CRMUser.workspaceId)
            || null;

        try {
            if (waConnectBtn) waConnectBtn.disabled = true;
            if (waDisconnectBtn) waDisconnectBtn.disabled = true;

            const idToken = await currentUser.getIdToken();
            const res = await fetch('/.netlify/functions/whatsapp-manage', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${idToken}`
                },
                body: JSON.stringify({ action, workspaceId })
            });
            const data = await res.json().catch(() => null);
            if (!res.ok || !data || data.ok === false) {
                throw new Error((data && data.error) || `HTTP ${res.status}`);
            }
            CRMUI.toast(
                action === 'connect'
                    ? 'Solicitando código QR de WhatsApp…'
                    : 'Desconectando sesión de WhatsApp…',
                'info'
            );
        } catch (err) {
            CRMUI.toast(`No se pudo completar la acción: ${err.message}`, 'error');
            if (waConnectBtn) waConnectBtn.disabled = false;
            if (waDisconnectBtn) waDisconnectBtn.disabled = false;
        }
    }

    if (waConnectBtn) {
        waConnectBtn.addEventListener('click', () => sendWhatsAppManageAction('connect'));
    }
    if (waDisconnectBtn) {
        waDisconnectBtn.addEventListener('click', () => {
            if (window.confirm('¿Seguro que deseas desconectar WhatsApp de este espacio de trabajo?')) {
                sendWhatsAppManageAction('disconnect');
            }
        });
    }

    window.addEventListener('crm:roles-updated', () => {
        const { strictAdmin } = applyAccessMode();
        if (strictAdmin) refreshRolesUI();
    });
    window.addEventListener('crm:members-updated', () => {
        if (resolveStrictAdminAccess()) renderTeamMembers();
    });
    window.addEventListener('crm:templates-updated', () => {
        if (resolveManageAccess()) renderTemplatesTable();
    });
    window.addEventListener('crm:ready', loadAllSettings);
    window.addEventListener('crm:auth-ready', loadAllSettings);

    // =====================================================================
    // 6. APARIENCIA (TEMA CLARO / OSCURO / SISTEMA) — disponible para todos
    // =====================================================================
    const themeCards = Array.from(document.querySelectorAll('.theme-card[data-theme-option]'));
    const themeNote = document.getElementById('theme-current-note');
    const THEME_LABELS = { light: '☀️ Claro', dark: '🌙 Oscuro', system: '💻 Sistema (Automático)' };

    function currentThemePreference() {
        return window.CRMTheme && typeof window.CRMTheme.get === 'function' ? window.CRMTheme.get() : 'system';
    }

    function syncThemeCards() {
        const pref = currentThemePreference();
        themeCards.forEach((card) => {
            const selected = card.getAttribute('data-theme-option') === pref;
            card.setAttribute('aria-checked', selected ? 'true' : 'false');
            card.tabIndex = selected ? 0 : -1;
        });
        if (themeNote) {
            const resolved = window.CRMTheme && typeof window.CRMTheme.resolve === 'function'
                ? window.CRMTheme.resolve(pref)
                : 'light';
            themeNote.textContent = pref === 'system'
                ? `Tu dispositivo usa actualmente el tema ${resolved === 'dark' ? 'oscuro' : 'claro'}; el CRM cambiará con él automáticamente.`
                : `Tema fijo: ${THEME_LABELS[pref] || pref}.`;
        }
    }

    function selectTheme(option, announce) {
        if (!window.CRMTheme || typeof window.CRMTheme.set !== 'function') return;
        window.CRMTheme.set(option);
        syncThemeCards();
        if (announce) CRMUI.toast(`Tema ${THEME_LABELS[option] || option} aplicado.`, 'info');
    }

    themeCards.forEach((card, index) => {
        card.addEventListener('click', () => selectTheme(card.getAttribute('data-theme-option'), true));
        card.addEventListener('keydown', (e) => {
            let next = null;
            if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (index + 1) % themeCards.length;
            if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (index - 1 + themeCards.length) % themeCards.length;
            if (next === null) return;
            e.preventDefault();
            themeCards[next].focus();
            selectTheme(themeCards[next].getAttribute('data-theme-option'), false);
        });
    });

    window.addEventListener('crm:theme-changed', syncThemeCards);
    syncThemeCards();

    loadAllSettings();

});