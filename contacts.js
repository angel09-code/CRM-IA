document.addEventListener('DOMContentLoaded', () => {
    if (!window.CRMStore) {
        console.error('CRMStore no está cargado. Revisa contacts.html');
        return;
    }
    if (!window.CRMUI) {
        console.error('CRMUI no está cargado. Agrega <script src="crmUI.js"></script> en contacts.html');
        return;
    }

    // FASE E: alias para sanitización
    const escapeHTML = CRMUI.escapeHTML;

    let activeContactId = null;
    let currentSegment = 'all';

    const tbody = document.getElementById('contacts-tbody');
    const searchInput = document.getElementById('contact-search-input');
    const segmentButtons = document.querySelectorAll('#segment-filters .view-btn');
    const selectAllCheckbox = document.getElementById('select-all-contacts');
    const bulkActionsBar = document.getElementById('bulk-actions-bar');
    const selectedCountEl = document.getElementById('selected-count');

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
        const raw = String(channel || '').trim();
        return {
            cls: 'wa',
            label: raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : 'Canal'
        };
    }

    const stagePillClassMap = {
        'entrantes': 'blue',
        'contacto': 'purple',
        'propuesta': 'amber',
        'ganado': 'green'
    };

    function getInitials(name) {
        return (name || 'CL')
            .split(' ')
            .filter(Boolean)
            .map(part => part[0])
            .join('')
            .slice(0, 2)
            .toUpperCase();
    }

    // =====================================================================
    // 1. RENDERIZADO DE LA TABLA
    // =====================================================================
    function renderContactsTable() {
        const allRecords = CRMStore.getRecords();
        const stages = CRMStore.getStages();
        const query = searchInput.value.toLowerCase().trim();

        const countAllEl = document.getElementById('count-all');
        if (countAllEl) countAllEl.textContent = allRecords.length;

        const totalUnread = allRecords.reduce((acc, r) => acc + (r.unread || 0), 0);
        const railBadge = document.getElementById('contacts-unread-badge')
            || document.querySelector('.rail-badge');
        if (railBadge) {
            railBadge.textContent = totalUnread;
            railBadge.style.display = totalUnread > 0 ? 'flex' : 'none';
        }

        const editStageSelect = document.getElementById('edit-stage');
        if (editStageSelect) {
            // FASE E: escapeHTML en s.key y s.title
            editStageSelect.innerHTML = stages.map(s =>
                `<option value="${escapeHTML(s.key)}">${escapeHTML(s.title)}</option>`
            ).join('');
        }

        const filtered = allRecords.filter(rec => {
            const recSegment = rec.segment || (rec.stageKey === 'ganado' ? 'cliente' : 'prospecto');
            const matchesSegment = currentSegment === 'all' || recSegment === currentSegment;
            const chInfo = getChannelInfo(rec.channel);
            const searchable = [
                rec.contact,
                rec.company,
                rec.phone,
                rec.email,
                rec.channel,
                chInfo.label,
                rec.role,
                ...(rec.tags || [])
            ].join(' ').toLowerCase();
            return matchesSegment && searchable.includes(query);
        });

        tbody.innerHTML = '';

        filtered.forEach(rec => {
            const tr = document.createElement('tr');
            tr.setAttribute('data-id', rec.id);

            const chInfo = getChannelInfo(rec.channel);
            const chClass = chInfo.cls;
            const chLabel = chInfo.label;
            const pillClass = stagePillClassMap[rec.stageKey] || 'blue';
            const stageLabel = rec.stageKey === 'ganado'
                ? '✔ Cliente Activo'
                : CRMStore.getStageTitle(rec.stageKey);

            const tagsHTML = (rec.tags || [])
                .map(tag => `<span class="tag">${escapeHTML(tag)}</span>`)
                .join('');

            // FASE E: escapeHTML en contact, role, company, phone, email, channel, stageLabel
            tr.innerHTML = `
                <td class="col-check"><input type="checkbox" class="row-checkbox" data-id="${escapeHTML(String(rec.id))}"></td>
                <td>
                    <div class="contact-cell">
                        <span class="contact-avatar ${chClass}">${escapeHTML(getInitials(rec.contact))}</span>
                        <div>
                            <strong class="contact-name" style="cursor:pointer">${escapeHTML(rec.contact)}</strong>
                            <span class="contact-role">${escapeHTML(rec.role || 'Contacto')}</span>
                        </div>
                    </div>
                </td>
                <td><strong>${escapeHTML(rec.company)}</strong></td>
                <td><a href="chats.html" class="phone-link">${escapeHTML(rec.phone)}</a></td>
                <td>${escapeHTML(rec.email)}</td>
                <td><span class="channel-tag ${chClass}">${escapeHTML(chLabel)}</span></td>
                <td><span class="stage-pill ${pillClass}">${escapeHTML(stageLabel)}</span></td>
                <td><div class="table-tags">${tagsHTML}</div></td>
                <td class="col-actions">
                    <button type="button" class="btn-table-action btn-edit-contact" title="Ver ficha completa">✏️</button>
                    <a href="chats.html" class="btn-table-action" title="Abrir chat">💬</a>
                </td>
            `;

            const checkbox = tr.querySelector('.row-checkbox');
            checkbox.addEventListener('change', () => {
                tr.classList.toggle('row-selected', checkbox.checked);
                updateBulkBar();
            });

            tr.querySelector('.btn-edit-contact').addEventListener('click', () => openContactDrawer(rec.id));
            tr.querySelector('.contact-name').addEventListener('click', () => openContactDrawer(rec.id));

            tbody.appendChild(tr);
        });

        updateBulkBar();
    }

    // =====================================================================
    // 2. FILTROS Y SELECCIÓN MASIVA
    // =====================================================================
    segmentButtons.forEach(btn => {
        btn.addEventListener('click', () => {
            segmentButtons.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            currentSegment = btn.getAttribute('data-segment');
            renderContactsTable();
        });
    });

    searchInput.addEventListener('input', renderContactsTable);

    function getSelectedIds() {
        return Array.from(tbody.querySelectorAll('.row-checkbox:checked'))
            .map(cb => cb.getAttribute('data-id'))
            .filter(Boolean);
    }

    function updateBulkBar() {
        const selected = getSelectedIds();
        selectedCountEl.textContent = selected.length;
        bulkActionsBar.hidden = selected.length === 0;

        const allVisibleCheckboxes = Array.from(tbody.querySelectorAll('.row-checkbox'));
        selectAllCheckbox.checked = allVisibleCheckboxes.length > 0 &&
            allVisibleCheckboxes.every(cb => cb.checked);
    }

    selectAllCheckbox.addEventListener('change', () => {
        const checked = selectAllCheckbox.checked;
        tbody.querySelectorAll('.row-checkbox').forEach(cb => {
            cb.checked = checked;
            cb.closest('tr').classList.toggle('row-selected', checked);
        });
        updateBulkBar();
    });

    document.getElementById('btn-bulk-tag').addEventListener('click', async () => {
        const ids = getSelectedIds();
        if (ids.length === 0) return;

        const tagInput = await CRMUI.prompt({
            title: 'Agregar etiqueta',
            label: `Etiqueta para ${ids.length} contacto(s) seleccionado(s)`,
            placeholder: 'Ej. #VIP, #Anual, #Migración…',
            confirmText: 'Agregar etiqueta'
        });

        if (!tagInput) return;

        const added = CRMStore.bulkAddTag(ids, tagInput);
        renderContactsTable();

        if (added > 0) {
            CRMUI.toast(`Etiqueta aplicada a ${added} contacto(s).`, 'success');
        } else {
            CRMUI.toast('Los contactos ya tenían esa etiqueta o no se encontraron.', 'info');
        }
    });

    const bulkDeleteBtn = document.getElementById('btn-bulk-delete');
    const openContactModalBtn = document.getElementById('btn-open-contact-modal');
    const importCsvBtn = document.getElementById('btn-import-csv');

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

    function applyRolePermissions() {
        const canCreate = hasPerm('create_leads');
        const canDelete = hasPerm('delete_leads');
        if (openContactModalBtn) {
            openContactModalBtn.hidden = !canCreate;
            openContactModalBtn.disabled = !canCreate;
        }
        if (importCsvBtn) {
            importCsvBtn.hidden = !canCreate;
            importCsvBtn.disabled = !canCreate;
        }
        if (bulkDeleteBtn) {
            bulkDeleteBtn.hidden = !canDelete;
            bulkDeleteBtn.disabled = !canDelete;
        }
    }

    bulkDeleteBtn.addEventListener('click', async () => {
        if (!hasPerm('delete_leads')) {
            CRMUI.toast('No tienes permiso para eliminar contactos.', 'warning');
            return;
        }
        const ids = getSelectedIds();
        if (ids.length === 0) return;

        const confirmed = await CRMUI.confirm({
            title: `¿Eliminar ${ids.length} contacto(s)?`,
            message: 'Se eliminarán también del Embudo y del Buzón de Chats. Esta acción no se puede deshacer.',
            confirmText: `Sí, eliminar ${ids.length}`,
            cancelText: 'Cancelar',
            danger: true
        });

        if (!confirmed) return;

        const deleted = CRMStore.deleteRecords(ids);
        selectAllCheckbox.checked = false;
        renderContactsTable();
        CRMUI.toast(`${deleted} contacto(s) eliminado(s) del CRM.`, 'success');
    });

    window.addEventListener('crm:auth-ready', applyRolePermissions);
    window.addEventListener('crm:ready', applyRolePermissions);
    window.addEventListener('crm:roles-updated', applyRolePermissions);
    applyRolePermissions();

    // =====================================================================
    // 3. FICHA LATERAL DE EDICIÓN
    // =====================================================================
    const contactDrawer = document.getElementById('contact-drawer');
    const editForm = document.getElementById('form-edit-contact');

    function renderContactTasks(rec) {
        const listEl = document.getElementById('contact-tasks-list');
        if (!listEl || !rec) return;
        listEl.replaceChildren();

        const tasks = typeof CRMStore.getTasksForLead === 'function'
            ? CRMStore.getTasksForLead(rec.id)
            : [];

        if (tasks.length === 0) {
            const empty = document.createElement('li');
            empty.className = 'drawer-tasks-empty';
            empty.textContent = 'Sin tareas registradas para este contacto.';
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
                    if (updated) renderContactTasks(updated);
                }
            });

            const span = document.createElement('span');
            span.textContent = task.text;

            li.append(cb, span);
            listEl.appendChild(li);
        });
    }

    function openContactDrawer(recordId) {
        const rec = CRMStore.getRecordById(recordId);
        if (!rec) {
            console.warn('[contacts] No se encontró el registro:', recordId);
            return;
        }

        activeContactId = rec.id;

        document.getElementById('drawer-contact-id').textContent = `ID #${rec.id}`;
        document.getElementById('drawer-avatar').textContent = getInitials(rec.contact);
        document.getElementById('drawer-contact-title').textContent = rec.contact;
        document.getElementById('drawer-contact-subtitle').textContent = rec.company;

        document.getElementById('edit-name').value = rec.contact;
        document.getElementById('edit-company').value = rec.company;
        document.getElementById('edit-phone').value = rec.phone;
        document.getElementById('edit-email').value = rec.email;
        document.getElementById('edit-segment').value = rec.segment || (rec.stageKey === 'ganado' ? 'cliente' : 'prospecto');
        document.getElementById('edit-stage').value = rec.stageKey;
        document.getElementById('edit-value').value = rec.value || 0;
        document.getElementById('edit-tags').value = (rec.tags || []).join(', ');
        document.getElementById('edit-notes').value = rec.notes || '';

        renderContactTasks(rec);
        contactDrawer.hidden = false;
    }

    const contactTaskInput = document.getElementById('contact-task-input');
    const contactTaskAddBtn = document.getElementById('btn-add-contact-task');
    function handleAddContactTask() {
        if (!activeContactId || !contactTaskInput) return;
        const text = contactTaskInput.value.trim();
        if (!text) return;
        CRMStore.addTask(activeContactId, text);
        contactTaskInput.value = '';
        const updated = CRMStore.getRecordById(activeContactId);
        if (updated) renderContactTasks(updated);
        CRMUI.toast('Tarea agregada.', 'success');
    }
    if (contactTaskAddBtn) {
        contactTaskAddBtn.addEventListener('click', handleAddContactTask);
    }
    if (contactTaskInput) {
        contactTaskInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                handleAddContactTask();
            }
        });
    }

    function closeContactDrawer() {
        contactDrawer.hidden = true;
        activeContactId = null;
    }

    document.getElementById('btn-close-contact-drawer').addEventListener('click', closeContactDrawer);
    contactDrawer.addEventListener('click', (e) => {
        if (e.target === contactDrawer) closeContactDrawer();
    });

    editForm.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!activeContactId) return;

        const tagsArray = document.getElementById('edit-tags').value
            .split(',')
            .map(t => t.trim())
            .filter(Boolean)
            .map(t => t.startsWith('#') ? t : `#${t}`);

        const newStageKey = document.getElementById('edit-stage').value;
        const currentRec = CRMStore.getRecordById(activeContactId);

        if (currentRec && currentRec.stageKey !== newStageKey) {
            CRMStore.moveLeadStage(activeContactId, newStageKey);
        }

        CRMStore.updateRecord(activeContactId, {
            contact: document.getElementById('edit-name').value.trim(),
            company: document.getElementById('edit-company').value.trim(),
            phone: document.getElementById('edit-phone').value.trim(),
            email: document.getElementById('edit-email').value.trim(),
            segment: document.getElementById('edit-segment').value,
            value: parseFloat(document.getElementById('edit-value').value) || 0,
            tags: tagsArray,
            notes: document.getElementById('edit-notes').value.trim()
        });

        closeContactDrawer();
        renderContactsTable();
        CRMUI.toast('Contacto actualizado correctamente.', 'success');
    });

    // =====================================================================
    // 4. MODAL NUEVO CONTACTO Y EXPORTACIÓN CSV
    // =====================================================================
    const newContactModal = document.getElementById('modal-new-contact');
    const newContactForm = document.getElementById('form-new-contact');

    document.getElementById('btn-open-contact-modal').addEventListener('click', () => {
        if (!hasPerm('create_leads')) {
            CRMUI.toast('No tienes permiso para crear contactos.', 'warning');
            return;
        }
        newContactModal.hidden = false;
        document.getElementById('new-c-name').focus();
    });

    function closeNewContactModal() {
        newContactModal.hidden = true;
        newContactForm.reset();
    }

    document.getElementById('btn-close-contact-modal').addEventListener('click', closeNewContactModal);
    document.getElementById('btn-cancel-contact-modal').addEventListener('click', closeNewContactModal);
    newContactModal.addEventListener('click', (e) => {
        if (e.target === newContactModal) closeNewContactModal();
    });

    newContactForm.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!hasPerm('create_leads')) {
            closeNewContactModal();
            CRMUI.toast('No tienes permiso para crear contactos.', 'warning');
            return;
        }
        const segment = document.getElementById('new-c-segment').value;
        const name = document.getElementById('new-c-name').value.trim();

        CRMStore.addRecord({
            title: `Oportunidad con ${name}`,
            contact: name,
            role: document.getElementById('new-c-role').value.trim() || 'Contacto Comercial',
            company: document.getElementById('new-c-company').value.trim(),
            phone: document.getElementById('new-c-phone').value.trim(),
            email: document.getElementById('new-c-email').value.trim(),
            channel: document.getElementById('new-c-channel').value,
            segment,
            stageKey: segment === 'cliente' ? 'ganado' : 'entrantes',
            tags: segment === 'cliente' ? ['#ClienteActivo'] : ['#NuevoContacto']
        });

        closeNewContactModal();
        renderContactsTable();
        CRMUI.toast(`Contacto "${name}" creado correctamente.`, 'success');
    });

    document.getElementById('btn-export-csv').addEventListener('click', () => {
        const headers = ['ID', 'Nombre', 'Cargo', 'Empresa', 'Telefono', 'Correo', 'Canal', 'Etapa', 'Segmento', 'Etiquetas'];
        const records = CRMStore.getRecords();
        const csvLines = [headers.join(',')];

        records.forEach(rec => {
            csvLines.push([
                rec.id,
                `"${(rec.contact || '').replace(/"/g, '""')}"`,
                `"${(rec.role || '').replace(/"/g, '""')}"`,
                `"${(rec.company || '').replace(/"/g, '""')}"`,
                `"${(rec.phone || '').replace(/"/g, '""')}"`,
                `"${(rec.email || '').replace(/"/g, '""')}"`,
                getChannelInfo(rec.channel).label,
                `"${CRMStore.getStageTitle(rec.stageKey)}"`,
                rec.segment || (rec.stageKey === 'ganado' ? 'cliente' : 'prospecto'),
                `"${(rec.tags || []).join(', ')}"`
            ].join(','));
        });

        const blob = new Blob(['\uFEFF' + csvLines.join('\n')], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `contactos_crm_${new Date().toISOString().slice(0, 10)}.csv`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
        CRMUI.toast(`CSV descargado con ${records.length} contactos.`, 'success');
    });

    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (!contactDrawer.hidden) closeContactDrawer();
        if (!newContactModal.hidden) closeNewContactModal();
    });

    // =====================================================================
    // 5. IMPORTACIÓN DE CONTACTOS POR CSV (FASE H.1)
    //    - Parser propio (UTF-8, \r\n / \n, comas entre comillas)
    //    - Mapeo de columnas + validación + detección de duplicados
    //    - Todo el contenido derivado del CSV se pinta con createElement/textContent
    // =====================================================================
    const IMPORT_MAX_BYTES = 5 * 1024 * 1024;
    const IMPORT_PREVIEW_ROWS = 5;
    const IMPORT_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const VALID_CHANNELS = ['WhatsApp', 'Telegram', 'Instagram', 'Messenger', 'TikTok'];

    const IMPORT_FIELDS = [
        { key: 'contact',  label: 'Nombre',           aliases: ['nombre', 'nombrecompleto', 'name', 'fullname', 'firstname', 'primernombre', 'contacto', 'contact', 'cliente'] },
        { key: 'lastName', label: 'Apellido',         aliases: ['apellido', 'apellidos', 'lastname', 'surname', 'apellidopaterno', 'segundoapellido'] },
        { key: 'company',  label: 'Empresa',          aliases: ['empresa', 'company', 'organizacion', 'organization', 'compania', 'negocio', 'razonsocial', 'nombredelaempresa'] },
        { key: 'phone',    label: 'Teléfono',         aliases: ['telefono', 'tel', 'phone', 'celular', 'movil', 'whatsapp', 'mobile', 'numero', 'telefonowhatsapp'] },
        { key: 'email',    label: 'Correo',           aliases: ['correo', 'correoelectronico', 'email', 'mail', 'emailaddress', 'direccionemail'] },
        { key: 'channel',  label: 'Canal',            aliases: ['canal', 'channel', 'fuente', 'origen', 'source'] },
        { key: 'value',    label: 'Valor estimado',   aliases: ['valorestimado', 'valor', 'precio', 'value', 'presupuesto', 'monto', 'amount', 'budget', 'dealvalue'] },
        { key: 'stageKey', label: 'Etapa del embudo', aliases: ['etapaembudo', 'etapadelembudo', 'etapa', 'stage', 'stagekey', 'estado', 'estadoembudo', 'embudo', 'fase'] },
        { key: 'notes',    label: 'Notas',            aliases: ['notas', 'nota', 'notes', 'note', 'resumen', 'summary', 'comentarios', 'comentario', 'observaciones'] },
        { key: 'tags',     label: 'Etiquetas',        aliases: ['etiquetas', 'etiqueta', 'tags', 'tag', 'labels'] }
    ];

    const importModal = document.getElementById('modal-import-csv');
    const importStepUpload = document.getElementById('import-step-upload');
    const importStepMap = document.getElementById('import-step-map');
    const importStepDone = document.getElementById('import-step-done');
    const importDropzone = document.getElementById('import-dropzone');
    const importFileInput = document.getElementById('import-file-input');
    const importFileInfo = document.getElementById('import-file-info');
    const importPreviewWrap = document.getElementById('import-preview-wrap');
    const importSummary = document.getElementById('import-validation-summary');
    const importIssues = document.getElementById('import-issues');
    const importResult = document.getElementById('import-result');
    const btnImportBack = document.getElementById('btn-import-back');
    const btnImportCancel = document.getElementById('btn-import-cancel');
    const btnImportConfirm = document.getElementById('btn-import-confirm');

    let importState = null; // { fileName, headers, rows, mapping: string[], selects: HTMLSelectElement[] }

    function mkEl(tag, className, text) {
        const el = document.createElement(tag);
        if (className) el.className = className;
        if (text !== undefined) el.textContent = text;
        return el;
    }

    // ---------- 5.1 Parser CSV ----------
    function decodeCsvBuffer(buffer) {
        let text;
        try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
        } catch (err) {
            // Archivos de Excel antiguos (ANSI): respaldo a Windows-1252
            text = new TextDecoder('windows-1252').decode(buffer);
        }
        return text.replace(/^\uFEFF/, '');
    }

    function detectDelimiter(text) {
        const candidates = [',', ';', '\t'];
        const counts = { ',': 0, ';': 0, '\t': 0 };
        let inQuotes = false;
        for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (ch === '"') inQuotes = !inQuotes;
            else if (!inQuotes) {
                if (ch === '\n' || ch === '\r') break;
                if (counts[ch] !== undefined) counts[ch]++;
            }
        }
        return candidates.reduce((best, c) => (counts[c] > counts[best] ? c : best), ',');
    }

    function parseCSV(text, delimiter) {
        const rows = [];
        let row = [];
        let field = '';
        let inQuotes = false;

        for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (inQuotes) {
                if (ch === '"') {
                    if (text[i + 1] === '"') { field += '"'; i++; }
                    else inQuotes = false;
                } else {
                    field += ch;
                }
            } else if (ch === '"' && field === '') {
                inQuotes = true;
            } else if (ch === delimiter) {
                row.push(field);
                field = '';
            } else if (ch === '\n' || ch === '\r') {
                if (ch === '\r' && text[i + 1] === '\n') i++;
                row.push(field);
                rows.push(row);
                row = [];
                field = '';
            } else {
                field += ch;
            }
        }
        if (field !== '' || row.length > 0) {
            row.push(field);
            rows.push(row);
        }
        return rows.filter(r => r.some(cell => cell.trim() !== ''));
    }

    // ---------- 5.2 Normalización, mapeo y validación ----------
    function normalizeHeader(str) {
        return String(str || '')
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-z0-9]/g, '');
    }

    function normalizePhone(phone) {
        const digits = String(phone || '').replace(/\D/g, '');
        if (digits.length < 7) return '';
        return digits.slice(-10); // ignora lada país (+52, etc.)
    }

    function autoMapColumns(headers) {
        const used = new Set();
        return headers.map(h => {
            const norm = normalizeHeader(h);
            const field = IMPORT_FIELDS.find(f => !used.has(f.key) && f.aliases.includes(norm));
            if (!field) return '';
            used.add(field.key);
            return field.key;
        });
    }

    function normalizeChannel(value) {
        const v = String(value || '').trim().toLowerCase();
        const match = VALID_CHANNELS.find(c => c.toLowerCase() === v);
        return match || 'WhatsApp';
    }

    function parseTags(value) {
        return String(value || '')
            .split(/[,;|]/)
            .map(t => t.trim().replace(/\s+/g, ''))
            .filter(Boolean)
            .map(t => (t.startsWith('#') ? t : `#${t}`));
    }

    function parseNumericValue(raw) {
        if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : 0;
        const str = String(raw || '').trim();
        if (!str) return 0;
        const cleaned = str
            .replace(/[^0-9.,-]/g, '')
            .replace(/,(?=\d{3}(?:\D|$))/g, '')
            .replace(',', '.');
        const num = Number(cleaned);
        return Number.isFinite(num) && num > 0 ? num : 0;
    }

    function normalizeStageKey(raw) {
        const norm = String(raw || '')
            .trim()
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '');
        if (!norm) return 'entrantes';

        const stages = typeof CRMStore.getStages === 'function' ? CRMStore.getStages() : [];
        const directMatch = stages.find(s => {
            const keyNorm = String(s.key || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
            const titleNorm = String(s.title || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
            return keyNorm === norm || titleNorm === norm;
        });
        if (directMatch) return directMatch.key;

        if (norm.includes('contactado') || norm.includes('contacto')) return 'contacto';
        if (norm.includes('propuesta') || norm.includes('negociacion') || norm.includes('cotizacion')) return 'propuesta';
        if (norm.includes('ganado') || norm.includes('pagado') || norm.includes('cliente activo') || norm === 'won') return 'ganado';
        return 'entrantes';
    }

    function analyzeImport() {
        const { rows, mapping } = importState;
        const colOf = (key) => mapping.indexOf(key);
        const cell = (row, key) => {
            const idx = colOf(key);
            return idx === -1 ? '' : String(row[idx] == null ? '' : row[idx]).trim();
        };

        const existing = CRMStore.getRecords();
        const seenEmails = new Set(existing.map(r => String(r.email || '').trim().toLowerCase()).filter(Boolean));
        const seenPhones = new Set(existing.map(r => normalizePhone(r.phone)).filter(Boolean));

        const result = { valid: [], duplicates: [], errors: [] };

        rows.forEach((row, i) => {
            const rowNum = i + 2; // +1 por encabezado, +1 por base 1
            const firstName = cell(row, 'contact');
            const lastName = cell(row, 'lastName');
            const name = [firstName, lastName].filter(Boolean).join(' ').trim();
            const email = cell(row, 'email');
            const phone = cell(row, 'phone');

            if (!name) {
                result.errors.push({ rowNum, reason: 'Falta el nombre' });
                return;
            }
            if (email && !IMPORT_EMAIL_REGEX.test(email)) {
                result.errors.push({ rowNum, reason: `Correo con formato inválido (${email})` });
                return;
            }

            const emailKey = email.toLowerCase();
            const phoneKey = normalizePhone(phone);
            if ((emailKey && seenEmails.has(emailKey)) || (phoneKey && seenPhones.has(phoneKey))) {
                result.duplicates.push({ rowNum, name });
                return;
            }
            if (emailKey) seenEmails.add(emailKey);
            if (phoneKey) seenPhones.add(phoneKey);

            result.valid.push({
                contact: name,
                company: cell(row, 'company'),
                phone,
                email,
                channel: normalizeChannel(cell(row, 'channel')),
                value: parseNumericValue(cell(row, 'value')),
                notes: cell(row, 'notes'),
                stageKey: normalizeStageKey(cell(row, 'stageKey')),
                tags: parseTags(cell(row, 'tags'))
            });
        });

        return result;
    }

    // ---------- 5.3 Render del paso de mapeo ----------
    function buildFieldSelect(colIndex) {
        const select = mkEl('select', 'import-map-select');
        select.setAttribute('aria-label', `Campo del CRM para la columna ${colIndex + 1}`);

        const ignore = mkEl('option', '', 'Ignorar columna');
        ignore.value = '';
        select.appendChild(ignore);

        IMPORT_FIELDS.forEach(f => {
            const opt = mkEl('option', '', f.label);
            opt.value = f.key;
            select.appendChild(opt);
        });

        select.value = importState.mapping[colIndex];
        select.addEventListener('change', () => {
            const chosen = select.value;
            if (chosen) {
                // Un campo del CRM solo puede venir de una columna
                importState.mapping.forEach((key, idx) => {
                    if (idx !== colIndex && key === chosen) {
                        importState.mapping[idx] = '';
                        importState.selects[idx].value = '';
                    }
                });
            }
            importState.mapping[colIndex] = chosen;
            refreshImportValidation();
        });
        return select;
    }

    function renderImportPreview() {
        const { headers, rows } = importState;
        importState.selects = [];

        const table = mkEl('table', 'import-preview-table');
        const thead = mkEl('thead');
        const headRow = mkEl('tr');

        headers.forEach((h, idx) => {
            const th = mkEl('th');
            th.appendChild(mkEl('span', 'import-col-name', h.trim() || `Columna ${idx + 1}`));
            const select = buildFieldSelect(idx);
            importState.selects.push(select);
            th.appendChild(select);
            headRow.appendChild(th);
        });
        thead.appendChild(headRow);
        table.appendChild(thead);

        const tbodyEl = mkEl('tbody');
        rows.slice(0, IMPORT_PREVIEW_ROWS).forEach(row => {
            const tr = mkEl('tr');
            headers.forEach((_, idx) => {
                tr.appendChild(mkEl('td', '', row[idx] == null ? '' : String(row[idx])));
            });
            tbodyEl.appendChild(tr);
        });
        table.appendChild(tbodyEl);

        importPreviewWrap.replaceChildren(table);
    }

    function statChip(className, value, label) {
        const chip = mkEl('div', `import-stat ${className}`);
        chip.appendChild(mkEl('strong', '', String(value)));
        chip.appendChild(mkEl('span', '', label));
        return chip;
    }

    function refreshImportValidation() {
        const hasName = importState.mapping.includes('contact');
        importSummary.replaceChildren();
        importIssues.replaceChildren();

        if (!hasName) {
            importSummary.appendChild(mkEl('p', 'import-warning', 'Debes mapear al menos una columna al campo "Nombre" para continuar.'));
            importState.analysis = null;
            btnImportConfirm.disabled = true;
            return;
        }

        const analysis = analyzeImport();
        importState.analysis = analysis;

        importSummary.append(
            statChip('ok', analysis.valid.length, 'listos para importar'),
            statChip('dup', analysis.duplicates.length, 'duplicados (se saltarán)'),
            statChip('err', analysis.errors.length, 'con error (se omitirán)')
        );

        const issueLines = [
            ...analysis.errors.map(e => `Fila ${e.rowNum}: ${e.reason}`),
            ...analysis.duplicates.map(d => `Fila ${d.rowNum}: duplicado (${d.name})`)
        ];
        if (issueLines.length > 0) {
            const list = mkEl('ul', 'import-issue-list');
            issueLines.slice(0, 8).forEach(line => list.appendChild(mkEl('li', '', line)));
            if (issueLines.length > 8) {
                list.appendChild(mkEl('li', 'import-more', `… y ${issueLines.length - 8} más`));
            }
            importIssues.appendChild(list);
        }

        btnImportConfirm.disabled = analysis.valid.length === 0;
    }

    // ---------- 5.4 Navegación entre pasos ----------
    function showImportStep(step) {
        importStepUpload.hidden = step !== 'upload';
        importStepMap.hidden = step !== 'map';
        importStepDone.hidden = step !== 'done';
        btnImportBack.hidden = step !== 'map';
        btnImportConfirm.hidden = step !== 'map';
        btnImportCancel.textContent = step === 'done' ? 'Cerrar' : 'Cancelar';
    }

    function resetImportModal() {
        importState = null;
        importFileInput.value = '';
        importPreviewWrap.replaceChildren();
        importSummary.replaceChildren();
        importIssues.replaceChildren();
        importResult.replaceChildren();
        importDropzone.classList.remove('is-dragover');
        btnImportConfirm.disabled = true;
        showImportStep('upload');
    }

    function openImportModal() {
        resetImportModal();
        importModal.hidden = false;
        importDropzone.focus();
    }

    function closeImportModal() {
        importModal.hidden = true;
        resetImportModal();
    }

    // ---------- 5.5 Lectura de archivo ----------
    function handleImportFile(file) {
        if (!file) return;
        const looksLikeCsv = /\.csv$/i.test(file.name) || file.type === 'text/csv' || file.type === 'application/vnd.ms-excel';
        if (!looksLikeCsv) {
            CRMUI.toast('El archivo debe tener extensión .csv', 'warning');
            return;
        }
        if (file.size === 0) {
            CRMUI.toast('El archivo está vacío.', 'warning');
            return;
        }
        if (file.size > IMPORT_MAX_BYTES) {
            CRMUI.toast('El archivo supera el límite de 5 MB.', 'warning');
            return;
        }

        const reader = new FileReader();
        reader.onerror = () => CRMUI.toast('No se pudo leer el archivo. Intenta de nuevo.', 'error');
        reader.onload = () => {
            try {
                const text = decodeCsvBuffer(reader.result);
                const parsed = parseCSV(text, detectDelimiter(text));

                if (parsed.length < 2) {
                    CRMUI.toast('El CSV debe tener encabezados y al menos una fila de datos.', 'warning');
                    return;
                }

                const headers = parsed[0];
                const rows = parsed.slice(1);
                importState = {
                    fileName: file.name,
                    headers,
                    rows,
                    mapping: autoMapColumns(headers),
                    selects: [],
                    analysis: null
                };

                importFileInfo.textContent = `${file.name} · ${rows.length} fila(s) · ${headers.length} columna(s). Mostrando las primeras ${Math.min(IMPORT_PREVIEW_ROWS, rows.length)}.`;
                renderImportPreview();
                refreshImportValidation();
                showImportStep('map');
            } catch (err) {
                console.error('[contacts] Error procesando CSV:', err);
                CRMUI.toast('No se pudo procesar el CSV. Verifica el formato.', 'error');
            }
        };
        reader.readAsArrayBuffer(file);
    }

    // ---------- 5.6 Confirmación e inserción en lote ----------
    function renderImportResult(imported, duplicates, errors) {
        const headline = mkEl('p', 'import-result-headline',
            `${imported} importados, ${duplicates} duplicados saltados, ${errors} filas con error`);
        const chips = mkEl('div', 'import-summary');
        chips.append(
            statChip('ok', imported, 'importados'),
            statChip('dup', duplicates, 'duplicados saltados'),
            statChip('err', errors, 'filas con error')
        );
        importResult.replaceChildren(mkEl('div', 'import-result-icon', imported > 0 ? '✅' : 'ℹ️'), headline, chips);

        const errorLines = (importState.analysis ? importState.analysis.errors : [])
            .slice(0, 8)
            .map(e => `Fila ${e.rowNum}: ${e.reason}`);
        if (errorLines.length > 0) {
            const list = mkEl('ul', 'import-issue-list');
            errorLines.forEach(line => list.appendChild(mkEl('li', '', line)));
            importResult.appendChild(list);
        }
    }

    function confirmImport() {
        if (!importState || !importState.analysis) return;
        const { valid, duplicates, errors } = importState.analysis;
        if (valid.length === 0) return;

        const created = CRMStore.bulkAddRecords(valid.map(v => ({
            contact: v.contact,
            company: v.company,
            phone: v.phone,
            email: v.email,
            channel: v.channel,
            value: v.value,
            notes: v.notes,
            tags: v.tags.length > 0 ? v.tags : ['#Importado'],
            segment: v.stageKey === 'ganado' ? 'cliente' : 'prospecto',
            stageKey: v.stageKey || 'entrantes'
        })));

        renderContactsTable();
        renderImportResult(created.length, duplicates.length, errors.length);
        showImportStep('done');
        CRMUI.toast(`${created.length} importados, ${duplicates.length} duplicados saltados, ${errors.length} filas con error`,
            created.length > 0 ? 'success' : 'info');
    }

    // ---------- 5.7 Eventos ----------
    document.getElementById('btn-import-csv').addEventListener('click', () => {
        if (!hasPerm('create_leads')) {
            CRMUI.toast('No tienes permiso para importar contactos.', 'warning');
            return;
        }
        openImportModal();
    });
    document.getElementById('btn-close-import-modal').addEventListener('click', closeImportModal);
    btnImportCancel.addEventListener('click', closeImportModal);
    btnImportBack.addEventListener('click', resetImportModal);
    btnImportConfirm.addEventListener('click', confirmImport);
    importModal.addEventListener('click', (e) => {
        if (e.target === importModal) closeImportModal();
    });

    importDropzone.addEventListener('click', () => importFileInput.click());
    importDropzone.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            importFileInput.click();
        }
    });
    importFileInput.addEventListener('click', (e) => e.stopPropagation());
    importFileInput.addEventListener('change', () => handleImportFile(importFileInput.files[0]));

    ['dragenter', 'dragover'].forEach(evt => {
        importDropzone.addEventListener(evt, (e) => {
            e.preventDefault();
            importDropzone.classList.add('is-dragover');
        });
    });
    ['dragleave', 'drop'].forEach(evt => {
        importDropzone.addEventListener(evt, (e) => {
            e.preventDefault();
            importDropzone.classList.remove('is-dragover');
        });
    });
    importDropzone.addEventListener('drop', (e) => {
        const file = e.dataTransfer && e.dataTransfer.files ? e.dataTransfer.files[0] : null;
        handleImportFile(file);
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !importModal.hidden) closeImportModal();
    });

    window.addEventListener('crm:updated', () => {
        renderContactsTable();
        if (activeContactId && !contactDrawer.hidden) {
            const current = CRMStore.getRecordById(activeContactId);
            if (current) renderContactTasks(current);
        }
    });
    renderContactsTable();
});