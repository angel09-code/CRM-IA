/* =====================================================================
   CRM INTELIGENTE — LANDING SCRIPT (index.js)
   =====================================================================
   Fase F.2.3:
   - Dropdowns accesibles en navbar (teclado + click fuera + scroll suave)
   - Modales unificados sin HTML/CSS incrustado (reusa crmUI.js para toasts)
   - AuthService desacoplado y listo para conectar Firebase Auth (Fase F.3)
   - Simulador del Compañero IA y calculadora de precios (100% XSS-safe)
   ===================================================================== */

(function () {
    'use strict';

    // =====================================================================
    // 1. CONFIGURACIÓN COMERCIAL Y UTILIDADES
    // =====================================================================
    const CONFIG = {
        salesWhatsApp: '525512345678',
        salesWhatsAppMessage: 'Hola, quiero información sobre CRM Inteligente. ¿Me pueden contactar?',
        salesEmail: 'ventas@crminteligente.com',
        salesEmailSubject: 'Solicitud de información — CRM Inteligente',
        salesEmailBody: 'Hola equipo de ventas, me gustaría conocer más sobre los planes de CRM Inteligente.',
        exchangeRates: { MXN: 1, USD: 0.054 },
        periodLabels: { '6': 'Por 6 meses', '9': 'Por 9 meses', '12': 'Por año', '24': 'Por 2 años' }
    };

    const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
    const isValidEmail = (val) => EMAIL_REGEX.test(String(val || '').trim());
    const hasMinLen = (min) => (val) => val.length >= min;
    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    const buildWhatsAppUrl = () =>
        `https://wa.me/${CONFIG.salesWhatsApp}?text=${encodeURIComponent(CONFIG.salesWhatsAppMessage)}`;

    const buildMailtoUrl = () =>
        `mailto:${CONFIG.salesEmail}?subject=${encodeURIComponent(CONFIG.salesEmailSubject)}&body=${encodeURIComponent(CONFIG.salesEmailBody)}`;

    function notify(message, type = 'info') {
        if (window.CRMUI && typeof window.CRMUI.toast === 'function') {
            window.CRMUI.toast(String(message), type);
            return;
        }
        console.warn('[Index] CRMUI no está disponible para mostrar toast:', message);
    }

    function createEl(tag, className, text) {
        const el = document.createElement(tag);
        if (className) el.className = className;
        if (text !== undefined) el.textContent = text;
        return el;
    }

    // =====================================================================
    // 2. CAPA DE AUTENTICACIÓN (FIREBASE AUTH + FIRESTORE)
    // =====================================================================
    const DEFAULT_WORKSPACE_STAGES = [
        {
            key: 'entrantes',
            title: 'PROSPECTOS ENTRANTES',
            borderClass: 'border-blue',
            trigger: '⚡ Disparador: Respuesta inmediata IA (24/7)',
            order: 0
        },
        {
            key: 'contacto',
            title: 'CONTACTO INICIAL (IA)',
            borderClass: 'border-purple',
            trigger: '🤖 Bot: Calificación de presupuesto',
            order: 1
        },
        {
            key: 'propuesta',
            title: 'PROPUESTA ENVIADA',
            borderClass: 'border-amber',
            trigger: '📩 Seguimiento automático en 24h',
            order: 2
        },
        {
            key: 'ganado',
            title: 'CIERRE GANADO',
            borderClass: 'border-green',
            trigger: '🎉 Alta automática + Facturación',
            order: 3
        }
    ];

    const FIREBASE_ERROR_MESSAGES = {
        'auth/invalid-credential': 'Correo o contraseña incorrectos. Verifica tus datos e intenta de nuevo.',
        'auth/invalid-login-credentials': 'Correo o contraseña incorrectos. Verifica tus datos e intenta de nuevo.',
        'auth/wrong-password': 'Contraseña incorrecta. Intenta de nuevo o solicita recuperación.',
        'auth/user-not-found': 'No existe una cuenta registrada con ese correo.',
        'auth/email-already-in-use': 'Este correo ya está registrado. Intenta iniciar sesión.',
        'auth/weak-password': 'La contraseña es muy débil. Usa al menos 6 caracteres.',
        'auth/invalid-email': 'El formato del correo electrónico no es válido.',
        'auth/missing-email': 'Ingresa un correo electrónico válido.',
        'auth/missing-password': 'Ingresa tu contraseña.',
        'auth/too-many-requests': 'Demasiados intentos fallidos. Espera unos minutos e intenta de nuevo.',
        'auth/network-request-failed': 'Error de red. Verifica tu conexión a internet.',
        'auth/user-disabled': 'Esta cuenta ha sido deshabilitada.',
        'auth/operation-not-allowed': 'El acceso con correo y contraseña no está habilitado en Firebase.',
        'auth/unauthorized-domain': 'Este dominio no está autorizado en Firebase Authentication.',
        'auth/internal-error': 'Error interno de Firebase Authentication. Intenta de nuevo en unos momentos.',
        'auth/quota-exceeded': 'Se excedió el límite temporal de solicitudes en Firebase. Intenta más tarde.',
        'permission-denied': 'Permisos insuficientes en Firestore. Verifica las reglas de seguridad.',
        'unavailable': 'El servicio de Firebase no está disponible temporalmente. Intenta de nuevo.'
    };

    function translateFirebaseError(err) {
        if (!err) return 'No se pudo completar la operación. Intenta de nuevo.';
        const code = typeof err.code === 'string' ? err.code.trim() : '';
        if (code && FIREBASE_ERROR_MESSAGES[code]) {
            return FIREBASE_ERROR_MESSAGES[code];
        }
        const detail = typeof err.message === 'string' ? err.message.trim() : '';
        if (code) {
            return `Error de Firebase (${code}). Verifica tus datos e intenta de nuevo.`;
        }
        if (detail) {
            return `Error al autenticar: ${detail}`;
        }
        return 'No se pudo completar la operación. Intenta de nuevo.';
    }

    function requireFirebase(needDB = false) {
        if (!window.firebaseAuth) {
            throw new Error('Firebase Auth no está inicializado. Revisa firebase-config.js.');
        }
        if (needDB && !window.firebaseDB) {
            throw new Error('Firestore no está inicializado. Revisa firebase-config.js.');
        }
    }

    const AuthService = {
        async login({ email, password }) {
            requireFirebase(false);
            try {
                const cred = await window.firebaseAuth.signInWithEmailAndPassword(email, password);
                return { ok: true, user: cred.user };
            } catch (err) {
                throw new Error(translateFirebaseError(err));
            }
        },

        async register({ name, company, email, password, inviteCode }) {
            requireFirebase(true);
            const cleanCode = String(inviteCode || '').trim().toUpperCase();
            let cred;
            try {
                cred = await window.firebaseAuth.createUserWithEmailAndPassword(email, password);
            } catch (err) {
                throw new Error(translateFirebaseError(err));
            }

            const user = cred.user;
            const uid = user.uid;
            const ts = window.firebase && window.firebase.firestore
                ? window.firebase.firestore.FieldValue.serverTimestamp()
                : Date.now();

            try {
                // Flujo A: Registro mediante Código de Empresa (invitación a equipo existente)
                if (cleanCode) {
                    const inviteRef = window.firebaseDB.collection('invites').doc(cleanCode);
                    const inviteSnap = await inviteRef.get();
                    const inviteData = inviteSnap.exists ? inviteSnap.data() : null;

                    if (!inviteData || !inviteData.workspaceId || inviteData.used === true) {
                        await user.delete().catch(() => {});
                        const invalidErr = new Error(
                            'El Código de Empresa no es válido o ya fue utilizado. Verifica con tu administrador.'
                        );
                        invalidErr.isUserMessage = true;
                        throw invalidErr;
                    }

                    const workspaceId = inviteData.workspaceId;
                    const role = (typeof inviteData.role === 'string' && inviteData.role.trim())
                        ? inviteData.role.trim()
                        : 'asesor';
                    const companyName = inviteData.workspaceName || company || 'Equipo CRM';

                    await user.updateProfile({ displayName: name }).catch(() => {});

                    // 1) Crear /users/{uid} conectado al workspaceId de la invitación
                    await window.firebaseDB.collection('users').doc(uid).set({
                        uid,
                        workspaceId,
                        name,
                        company: companyName,
                        email,
                        role,
                        inviteCode: cleanCode,
                        createdAt: ts
                    });

                    // 2) Marcar el código como usado
                    await inviteRef.update({
                        used: true,
                        usedBy: uid,
                        usedByName: name,
                        usedByEmail: email,
                        usedAt: ts
                    });

                    // 3) Registrar al integrante en la lista del equipo del workspace
                    await window.firebaseDB
                        .collection('workspaces')
                        .doc(workspaceId)
                        .collection('members')
                        .doc(uid)
                        .set({
                            uid,
                            name,
                            email,
                            role,
                            inviteCode: cleanCode,
                            joinedAt: ts,
                            updatedAt: ts
                        }, { merge: true });

                    return {
                        ok: true,
                        firstName: name.split(/\s+/)[0] || name,
                        workspaceId,
                        role,
                        joinedTeam: true
                    };
                }

                // Flujo B: Espacio de trabajo nuevo como admin (workspaceId = uid)
                const workspaceId = uid;
                const companyName = company || `Workspace de ${name}`;

                await user.updateProfile({ displayName: name }).catch(() => {});

                // 1) Crear primero /users/{uid} para que firestore.rules valide belongsToWorkspace(workspaceId)
                await window.firebaseDB.collection('users').doc(uid).set({
                    uid,
                    workspaceId,
                    name,
                    company: companyName,
                    email,
                    role: 'admin',
                    createdAt: ts
                });

                // 2) Crear /workspaces/{workspaceId}, miembro admin y etapas por defecto
                const batch = window.firebaseDB.batch();
                const wsRef = window.firebaseDB.collection('workspaces').doc(workspaceId);
                batch.set(wsRef, {
                    name: companyName,
                    ownerUid: uid,
                    createdAt: ts,
                    updatedAt: ts
                });

                batch.set(wsRef.collection('members').doc(uid), {
                    uid,
                    name,
                    email,
                    role: 'admin',
                    joinedAt: ts,
                    updatedAt: ts
                });

                DEFAULT_WORKSPACE_STAGES.forEach((stage) => {
                    batch.set(wsRef.collection('stages').doc(stage.key), stage);
                });

                await batch.commit();
                return {
                    ok: true,
                    firstName: name.split(/\s+/)[0] || name,
                    workspaceId,
                    role: 'admin',
                    joinedTeam: false
                };
            } catch (err) {
                console.error('[AuthService] Error en registro:', err);
                if (err && err.isUserMessage) {
                    throw err;
                }
                throw new Error(translateFirebaseError(err));
            }
        },

        async resetPassword(email) {
            requireFirebase(false);
            try {
                await window.firebaseAuth.sendPasswordResetEmail(email);
                return { ok: true };
            } catch (err) {
                throw new Error(translateFirebaseError(err));
            }
        },

        async submitSalesLead({ name, email, company, message }) {
            // Flujo público para visitantes sin sesión (firestore.rules bloquea escrituras anónimas)
            void email;
            void company;
            void message;
            await delay(600);
            return { ok: true, firstName: name.split(/\s+/)[0] || name };
        }
    };

    // =====================================================================
    // 3. CONSTRUCTOR UNIFICADO DE MODALES (DOM PURO, SIN XSS NI DUPLICADOS)
    // =====================================================================
    const FIELD_PRESETS = {
        name: (id, errorText = 'Escribe tu nombre completo.') => ({
            id, name: 'name', type: 'text', label: 'Nombre completo',
            placeholder: 'Ej. Ángel Gómez', autocomplete: 'name',
            errorText, validate: hasMinLen(2)
        }),
        company: (id, label = 'Nombre de tu empresa') => ({
            id, name: 'company', type: 'text', label,
            placeholder: 'Ej. Agencia Impulso', autocomplete: 'organization',
            errorText: 'Escribe el nombre de tu empresa.', validate: hasMinLen(2)
        }),
        email: (id, label = 'Correo electrónico') => ({
            id, name: 'email', type: 'email', label,
            placeholder: 'tu@empresa.com', autocomplete: 'email',
            errorText: 'Ingresa un correo válido.', validate: isValidEmail
        }),
        password: (id, { label = 'Contraseña', autocomplete = 'current-password' } = {}) => ({
            id, name: 'password', type: 'password', label,
            placeholder: '••••••••', autocomplete,
            errorText: 'La contraseña debe tener al menos 6 caracteres.', validate: hasMinLen(6)
        })
    };

    function setSubmitLoading(button, isLoading, labelText) {
        button.disabled = isLoading;
        button.replaceChildren();
        if (isLoading) button.appendChild(createEl('span', 'crm-modal-spinner'));
        button.appendChild(document.createTextNode(labelText));
    }

    function openFormModal({
        id, icon, title, subtitle, fields, submitText, loadingText,
        beforeForm, afterFields, footer, onSubmit
    }) {
        const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const overlay = createEl('div', 'crm-modal-overlay');
        const box = createEl('div', 'crm-modal-box');
        const titleId = `crm-modal-title-${id}`;

        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-modal', 'true');
        box.setAttribute('aria-labelledby', titleId);

        const closeBtn = createEl('button', 'crm-modal-close', '✕');
        closeBtn.type = 'button';
        closeBtn.setAttribute('aria-label', 'Cerrar modal');

        const header = createEl('div', 'crm-modal-header');
        const heading = createEl('h2', '', title);
        heading.id = titleId;
        header.append(createEl('div', 'crm-modal-icon', icon), heading, createEl('p', '', subtitle));
        box.append(closeBtn, header);

        let closed = false;
        function close() {
            if (closed) return;
            closed = true;
            document.removeEventListener('keydown', onKeyDown);
            overlay.classList.add('is-closing');
            setTimeout(() => {
                overlay.remove();
                if (previousFocus && document.contains(previousFocus)) previousFocus.focus();
            }, 150);
        }

        function onKeyDown(e) {
            if (e.key === 'Escape') {
                e.preventDefault();
                close();
            }
        }

        if (typeof beforeForm === 'function') beforeForm({ container: box, close });

        const fieldRefs = new Map();
        const form = createEl('form', 'crm-modal-form');
        form.id = `crm-${id}-form`;
        form.noValidate = true;

        fields.forEach((field) => {
            const wrapper = createEl('div', 'crm-modal-field');
            const label = createEl('label', '', field.label);
            label.htmlFor = field.id;

            const isTextarea = field.type === 'textarea';
            const input = document.createElement(isTextarea ? 'textarea' : 'input');
            if (isTextarea) input.rows = field.rows || 3;
            else input.type = field.type || 'text';

            input.id = field.id;
            input.name = field.name;
            if (field.placeholder) input.placeholder = field.placeholder;
            if (field.autocomplete) input.autocomplete = field.autocomplete;
            if (field.defaultValue) input.value = field.defaultValue;

            const errorEl = field.errorText ? createEl('div', 'crm-modal-error', field.errorText) : null;
            if (errorEl) {
                errorEl.id = `${field.id}-error`;
                input.setAttribute('aria-describedby', errorEl.id);
            }

            input.addEventListener('input', () => {
                input.classList.remove('crm-input-error');
                input.removeAttribute('aria-invalid');
                if (errorEl) errorEl.classList.remove('visible');
                if (formErrorEl) {
                    formErrorEl.textContent = '';
                    formErrorEl.classList.remove('visible');
                }
            });

            wrapper.append(label, input);
            if (errorEl) wrapper.appendChild(errorEl);
            form.appendChild(wrapper);
            fieldRefs.set(field.name, { config: field, input, errorEl });
        });

        if (typeof afterFields === 'function') afterFields({ form, fieldRefs, close });

        const formErrorEl = createEl('div', 'crm-modal-form-error');
        formErrorEl.setAttribute('role', 'alert');
        formErrorEl.setAttribute('aria-live', 'polite');
        form.appendChild(formErrorEl);

        const submitBtn = createEl('button', 'crm-modal-submit', submitText);
        submitBtn.type = 'submit';
        submitBtn.id = `crm-${id}-submit`;
        form.appendChild(submitBtn);
        box.appendChild(form);

        if (typeof footer === 'function') footer({ container: box, close });

        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const values = {};
            let isValid = true;
            let firstInvalid = null;

            formErrorEl.textContent = '';
            formErrorEl.classList.remove('visible');

            fieldRefs.forEach(({ config, input, errorEl }, name) => {
                const value = config.type === 'password' ? input.value : input.value.trim();
                values[name] = value;

                if (errorEl) errorEl.classList.remove('visible');
                input.classList.remove('crm-input-error');
                input.removeAttribute('aria-invalid');

                if (typeof config.validate === 'function' && !config.validate(value, values)) {
                    isValid = false;
                    input.classList.add('crm-input-error');
                    input.setAttribute('aria-invalid', 'true');
                    if (errorEl) errorEl.classList.add('visible');
                    if (!firstInvalid) firstInvalid = input;
                }
            });

            if (!isValid) {
                if (firstInvalid) firstInvalid.focus();
                return;
            }

            setSubmitLoading(submitBtn, true, loadingText);
            try {
                await onSubmit(values, { close });
            } catch (err) {
                const message = (err && err.message) || 'Ocurrió un error inesperado. Intenta de nuevo.';
                formErrorEl.textContent = message;
                formErrorEl.classList.add('visible');
                notify(message, 'error');
                setSubmitLoading(submitBtn, false, submitText);
            }
        });

        closeBtn.addEventListener('click', close);
        overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
        document.addEventListener('keydown', onKeyDown);

        overlay.appendChild(box);
        document.body.appendChild(overlay);
        setTimeout(() => {
            const firstInput = form.querySelector('input, textarea');
            if (firstInput) firstInput.focus();
        }, 60);

        return { overlay, box, close };
    }

    function openLoginModal() {
        openFormModal({
            id: 'login',
            icon: 'IA',
            title: 'Bienvenido de vuelta',
            subtitle: 'Entra a tu CRM y sigue cerrando ventas con IA.',
            submitText: 'Entrar a mi CRM →',
            loadingText: 'Entrando...',
            fields: [
                FIELD_PRESETS.email('login-email'),
                FIELD_PRESETS.password('login-password')
            ],
            afterFields: ({ form, fieldRefs }) => {
                const row = createEl('div', 'crm-modal-forgot');
                const btn = createEl('button', 'crm-link-btn', '¿Olvidaste tu contraseña?');
                btn.type = 'button';
                btn.addEventListener('click', async () => {
                    const emailInput = fieldRefs.get('email').input;
                    const email = emailInput.value.trim();
                    if (!isValidEmail(email)) {
                        notify('Primero escribe un correo válido para enviarte el enlace.', 'warning');
                        emailInput.focus();
                        return;
                    }
                    try {
                        await AuthService.resetPassword(email);
                        notify(`Si existe una cuenta con ${email}, te enviamos un enlace de recuperación.`, 'info');
                    } catch (err) {
                        notify((err && err.message) || 'No pudimos enviar el enlace de recuperación.', 'error');
                    }
                });
                row.appendChild(btn);
                form.appendChild(row);
            },
            footer: ({ container, close }) => {
                container.appendChild(createEl('div', 'crm-modal-divider', 'o'));
                const footerEl = createEl('div', 'crm-modal-footer');
                const switchBtn = createEl('button', 'crm-link-btn', 'Crear una gratis');
                switchBtn.type = 'button';
                switchBtn.addEventListener('click', () => {
                    close();
                    setTimeout(openRegisterModal, 180);
                });
                footerEl.append(document.createTextNode('¿No tienes cuenta? '), switchBtn);
                container.appendChild(footerEl);
            },
            onSubmit: async ({ email, password }, { close }) => {
                await AuthService.login({ email, password });
                close();
                notify('¡Bienvenido de vuelta! Entrando a tu CRM…', 'success');
                setTimeout(() => {
                    window.location.href = 'dashboard.html';
                }, 350);
            }
        });
    }

    function openRegisterModal(prefillCode = '') {
        const initialCode = typeof prefillCode === 'string' ? prefillCode.trim().toUpperCase() : '';
        openFormModal({
            id: 'register',
            icon: '🚀',
            title: 'Crea tu cuenta gratis',
            subtitle: '14 días de prueba. Sin tarjeta de crédito.',
            submitText: 'Crear mi cuenta gratis →',
            loadingText: 'Creando cuenta...',
            fields: [
                FIELD_PRESETS.name('reg-name'),
                Object.assign({}, FIELD_PRESETS.company('reg-company'), {
                    validate: (val) => {
                        const codeInput = document.getElementById('reg-invite-code');
                        if (codeInput && codeInput.value.trim().length > 0) return true;
                        return hasMinLen(2)(val);
                    }
                }),
                FIELD_PRESETS.email('reg-email'),
                FIELD_PRESETS.password('reg-password', {
                    label: 'Contraseña (mínimo 6 caracteres)',
                    autocomplete: 'new-password'
                }),
                {
                    id: 'reg-invite-code',
                    name: 'inviteCode',
                    type: 'text',
                    label: 'Código de Empresa (opcional, si te invitaron a un equipo)',
                    placeholder: 'Ej. CRM-4821',
                    autocomplete: 'off',
                    defaultValue: initialCode
                }
            ],
            footer: ({ container, close }) => {
                const footerEl = createEl('div', 'crm-modal-footer');
                const switchBtn = createEl('button', 'crm-link-btn', 'Iniciar sesión');
                switchBtn.type = 'button';
                switchBtn.addEventListener('click', () => {
                    close();
                    setTimeout(openLoginModal, 180);
                });
                footerEl.append(
                    document.createTextNode('Al crear tu cuenta aceptas los términos y el aviso de privacidad.'),
                    document.createElement('br'),
                    document.createTextNode('¿Ya tienes cuenta? '),
                    switchBtn
                );
                container.appendChild(footerEl);
            },
            onSubmit: async (values, { close }) => {
                const { firstName, joinedTeam } = await AuthService.register(values);
                close();
                notify(
                    joinedTeam
                        ? `¡Bienvenido al equipo, ${firstName}! Entrando a tu CRM…`
                        : `¡Cuenta creada, ${firstName}! Configurando tu CRM…`,
                    'success'
                );
                setTimeout(() => {
                    window.location.href = 'dashboard.html';
                }, 400);
            }
        });
    }

    function openSalesModal() {
        openFormModal({
            id: 'sales',
            icon: '💼',
            title: 'Hablemos de tu negocio',
            subtitle: 'Un asesor te contactará en menos de 24 horas hábiles.',
            submitText: 'Enviar mensaje →',
            loadingText: 'Enviando...',
            beforeForm: ({ container }) => {
                const waLink = createEl('a', 'crm-wa-btn');
                waLink.href = buildWhatsAppUrl();
                waLink.target = '_blank';
                waLink.rel = 'noopener noreferrer';

                const waCopy = createEl('span', 'crm-wa-copy');
                waCopy.append(
                    createEl('strong', '', 'WhatsApp directo'),
                    createEl('small', '', 'Respuesta inmediata · Lun-Vie 9AM-7PM')
                );
                waLink.append(createEl('span', 'crm-wa-icon', '💬'), waCopy, createEl('span', 'crm-wa-arrow', '→'));

                container.append(waLink, createEl('div', 'crm-modal-divider', 'o déjanos tus datos'));
            },
            fields: [
                FIELD_PRESETS.name('sales-name', 'Escribe tu nombre.'),
                FIELD_PRESETS.email('sales-email', 'Email corporativo'),
                FIELD_PRESETS.company('sales-company', 'Empresa'),
                {
                    id: 'sales-message', name: 'message', type: 'textarea', rows: 3,
                    label: '¿En qué podemos ayudarte? (opcional)',
                    placeholder: 'Cuéntanos sobre tu equipo, volumen de mensajes, etc.'
                }
            ],
            footer: ({ container }) => {
                const footerEl = createEl('div', 'crm-modal-footer');
                const mailLink = createEl('a', '', CONFIG.salesEmail);
                mailLink.href = buildMailtoUrl();
                footerEl.append(document.createTextNode('También puedes escribirnos a '), mailLink);
                container.appendChild(footerEl);
            },
            onSubmit: async (values, { close }) => {
                const { firstName } = await AuthService.submitSalesLead(values);
                close();
                notify(`¡Gracias, ${firstName}! Te contactaremos en menos de 24h hábiles.`, 'success');
            }
        });
    }

    const MODAL_ACTIONS = {
        login: openLoginModal,
        register: openRegisterModal,
        sales: openSalesModal
    };

    // =====================================================================
    // 4. DROPDOWNS ACCESIBLES DEL NAVBAR (TECLADO + CLICK FUERA + SCROLL)
    // =====================================================================
    function initNavbarDropdowns() {
        const dropdowns = Array.from(document.querySelectorAll('.nav-dropdown'));
        if (dropdowns.length === 0) return;

        const getItems = (dd) => Array.from(dd.querySelectorAll('.nav-dropdown-menu [role="menuitem"]'));

        function setOpen(dropdown, open) {
            const trigger = dropdown.querySelector('.nav-dropdown-trigger');
            const menu = dropdown.querySelector('.nav-dropdown-menu');
            if (!trigger || !menu) return;
            dropdown.classList.toggle('open', open);
            trigger.setAttribute('aria-expanded', String(open));
            menu.hidden = !open;
        }

        function closeAll(except = null) {
            dropdowns.forEach((dd) => { if (dd !== except) setOpen(dd, false); });
        }

        dropdowns.forEach((dropdown) => {
            const trigger = dropdown.querySelector('.nav-dropdown-trigger');
            const menu = dropdown.querySelector('.nav-dropdown-menu');
            if (!trigger || !menu) return;

            trigger.addEventListener('click', (e) => {
                e.stopPropagation();
                const willOpen = !dropdown.classList.contains('open');
                closeAll(dropdown);
                setOpen(dropdown, willOpen);
            });

            trigger.addEventListener('keydown', (e) => {
                const items = getItems(dropdown);
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    closeAll(dropdown);
                    setOpen(dropdown, true);
                    const target = e.key === 'ArrowDown' ? items[0] : items[items.length - 1];
                    if (target) target.focus();
                } else if (e.key === 'Escape' && dropdown.classList.contains('open')) {
                    e.preventDefault();
                    setOpen(dropdown, false);
                }
            });

            menu.addEventListener('keydown', (e) => {
                const items = getItems(dropdown);
                if (items.length === 0) return;
                const idx = items.indexOf(document.activeElement);

                if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    items[(idx + 1) % items.length].focus();
                } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    items[(idx - 1 + items.length) % items.length].focus();
                } else if (e.key === 'Home') {
                    e.preventDefault();
                    items[0].focus();
                } else if (e.key === 'End') {
                    e.preventDefault();
                    items[items.length - 1].focus();
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setOpen(dropdown, false);
                    trigger.focus();
                }
            });

            dropdown.addEventListener('focusout', (e) => {
                if (!dropdown.contains(e.relatedTarget)) setOpen(dropdown, false);
            });

            menu.addEventListener('click', (e) => {
                const item = e.target.closest('[role="menuitem"]');
                if (!item) return;

                setOpen(dropdown, false);

                const modalKey = item.getAttribute('data-modal');
                if (modalKey && MODAL_ACTIONS[modalKey]) {
                    e.preventDefault();
                    MODAL_ACTIONS[modalKey]();
                    return;
                }

                const href = item.getAttribute('href');
                if (href && href.startsWith('#')) {
                    const targetSection = document.querySelector(href);
                    if (targetSection) {
                        e.preventDefault();
                        targetSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
                        if (window.history && window.history.replaceState) {
                            window.history.replaceState(null, '', href);
                        }
                    }
                }
            });
        });

        document.addEventListener('click', (e) => {
            if (!e.target.closest('.nav-dropdown')) closeAll();
        });

        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') return;
            const openDd = dropdowns.find((dd) => dd.classList.contains('open'));
            if (openDd) {
                closeAll();
                const trigger = openDd.querySelector('.nav-dropdown-trigger');
                if (trigger) trigger.focus();
            }
        });
    }

    // =====================================================================
    // 5. SIMULADOR INTERACTIVO DEL COMPAÑERO DE IA (DATOS PUROS, XSS-SAFE)
    // =====================================================================
    const CHAT_SCENARIOS = [
        {
            date: 'Hoy',
            messages: [
                ['incoming', '23:59', 'Me interesa inscribirme en el plan empresarial.'],
                ['outgoing', '23:59', '¡Hola! ¿Podrías compartirme tu correo electrónico?'],
                ['incoming', '23:59', 'cliente@empresa.com'],
                ['outgoing', '23:59', '¡Gracias! Ya te envié la propuesta personalizada. En cuanto la revises, continuamos.']
            ]
        },
        {
            date: 'Instagram • Comentario',
            messages: [
                ['incoming', '14:12', 'Hola, ¿qué precio tiene el servicio y hacen envíos a todo el país? 🙌'],
                ['outgoing', '14:12', '¡Hola! Te acabo de enviar los detalles y el catálogo directo a tu bandeja de mensajes. 📩✨']
            ]
        },
        {
            date: 'Seguimiento Automático IA',
            messages: [
                ['outgoing', '10:00', 'Hola Carlos, noté que revisaste nuestra cotización ayer. ¿Tienes alguna duda sobre la implementación?'],
                ['incoming', '10:05', '¡Justo iba a escribirte! Sí, queremos arrancar esta semana.'],
                ['outgoing', '10:05', ['✅ ', ['strong', 'Tarea creada en CRM:'], ' Agendar llamada de cierre con Carlos.']]
            ]
        },
        {
            date: 'Copiloto de Analítica IA',
            messages: [
                ['incoming', '16:30', '¿Qué campaña nos trajo más ventas cerradas este mes?'],
                ['outgoing', '16:30', ['📊 ', ['strong', 'Reporte ROI:'], ' La campaña ', ['em', '"Promo WhatsApp Q4"'], ' generó 48 prospectos calificados y un retorno de inversión del ', ['strong', '340%'], '.']]
            ]
        },
        {
            date: 'Alerta de Prioridad Alta 🔥',
            messages: [
                ['incoming', '18:45', 'Necesitamos contratar licencias para 25 asesores hoy mismo. ¿Cómo pagamos?'],
                ['outgoing', '18:45', ['⚡ ', ['strong', 'Prospecto Caliente detectado (Puntaje 98/100):'], ' Movido automáticamente a etapa ', ['em', '"Listo para cierre"'], ' y asignado a ventas.']]
            ]
        }
    ];

    function renderChatScenario(container, scenario) {
        const fragment = document.createDocumentFragment();
        fragment.appendChild(createEl('div', 'date-pill', scenario.date));

        scenario.messages.forEach(([dir, time, content]) => {
            const bubble = createEl('div', `msg msg-${dir}`);
            const parts = Array.isArray(content) ? content : [content];
            parts.forEach((part) => {
                if (Array.isArray(part) && (part[0] === 'strong' || part[0] === 'em')) {
                    bubble.appendChild(createEl(part[0], '', part[1]));
                } else {
                    bubble.appendChild(document.createTextNode(String(part)));
                }
            });
            bubble.appendChild(createEl('span', 'msg-time', time));
            fragment.appendChild(bubble);
        });

        container.replaceChildren(fragment);
    }

    function initAICompanion() {
        const tabs = document.querySelectorAll('.tab-item');
        const chatDemoBody = document.getElementById('chat-demo-body');
        if (!chatDemoBody || tabs.length === 0) return;

        tabs.forEach((tab) => {
            tab.addEventListener('click', () => {
                const scenario = CHAT_SCENARIOS[Number(tab.getAttribute('data-demo'))];
                if (!scenario) return;
                tabs.forEach((t) => t.classList.remove('active'));
                tab.classList.add('active');
                renderChatScenario(chatDemoBody, scenario);
            });
        });
    }

    // =====================================================================
    // 6. SELECTOR DE PERIODOS DE FACTURACIÓN (MXN) Y MENÚ MÓVIL DE PORTADA
    // =====================================================================
    function initPricingCalculator() {
        const BILLING_TABLE = {
            monthly: { months: 1, discount: 0, pro: 499, enterprise: 1299 },
            '6m':    { months: 6, discount: 10, pro: 449, enterprise: 1169 },
            '12m':   { months: 12, discount: 20, pro: 399, enterprise: 1039 },
            '24m':   { months: 24, discount: 30, pro: 349, enterprise: 909 }
        };

        const buttons = Array.from(document.querySelectorAll('.billing-btn[data-billing]'));
        if (!buttons.length) {
            return { isAnnualModel: false, currentPeriod: 'monthly', currentCurrency: 'MXN' };
        }

        let currentPeriod = 'monthly';

        function applyBilling(periodKey, animate) {
            const cfg = BILLING_TABLE[periodKey] || BILLING_TABLE.monthly;
            currentPeriod = periodKey in BILLING_TABLE ? periodKey : 'monthly';

            buttons.forEach((btn) => {
                const isActive = btn.getAttribute('data-billing') === currentPeriod;
                btn.classList.toggle('active', isActive);
                btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
            });

            ['pro', 'enterprise'].forEach((planKey) => {
                const priceEl = document.querySelector(`[data-plan-price="${planKey}"]`);
                const noteEl = document.querySelector(`[data-plan-note="${planKey}"]`);
                const badgeEl = document.querySelector(`[data-plan-savings="${planKey}"]`);
                const monthlyPrice = cfg[planKey];
                const totalBilled = monthlyPrice * cfg.months;

                const updateValues = () => {
                    if (priceEl) {
                        priceEl.textContent = `$${monthlyPrice.toLocaleString('en-US')}`;
                    }
                    if (noteEl) {
                        noteEl.textContent = cfg.months === 1
                            ? 'Facturado mensualmente.'
                            : `Facturado cada ${cfg.months} meses: $${totalBilled.toLocaleString('en-US')} MXN`;
                    }
                    if (badgeEl) {
                        if (cfg.discount > 0) {
                            badgeEl.textContent = `Ahorras ${cfg.discount}%`;
                            badgeEl.hidden = false;
                        } else {
                            badgeEl.hidden = true;
                        }
                    }
                };

                if (animate && priceEl) {
                    priceEl.classList.add('is-updating');
                    setTimeout(() => {
                        updateValues();
                        priceEl.classList.remove('is-updating');
                    }, 120);
                } else {
                    updateValues();
                }
            });
        }

        buttons.forEach((btn) => {
            btn.addEventListener('click', () => {
                const nextPeriod = btn.getAttribute('data-billing');
                if (nextPeriod && nextPeriod !== currentPeriod) {
                    applyBilling(nextPeriod, true);
                }
            });
        });

        applyBilling('monthly', false);
        return { isAnnualModel: false, currentPeriod, currentCurrency: 'MXN' };
    }

    function initMobileLandingNav() {
        const toggleBtn = document.getElementById('btn-landing-menu');
        const mobileNav = document.getElementById('mobile-landing-nav');
        if (!toggleBtn || !mobileNav) return;

        const closeMenu = () => {
            mobileNav.hidden = true;
            toggleBtn.setAttribute('aria-expanded', 'false');
            toggleBtn.textContent = '☰';
        };

        toggleBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const isOpen = !mobileNav.hidden;
            if (isOpen) {
                closeMenu();
            } else {
                mobileNav.hidden = false;
                toggleBtn.setAttribute('aria-expanded', 'true');
                toggleBtn.textContent = '✕';
            }
        });

        mobileNav.querySelectorAll('a').forEach((link) => {
            link.addEventListener('click', closeMenu);
        });

        document.addEventListener('click', (e) => {
            if (!mobileNav.hidden && !mobileNav.contains(e.target) && e.target !== toggleBtn) {
                closeMenu();
            }
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !mobileNav.hidden) closeMenu();
        });
    }

    // =====================================================================
    // 7. WIDGETS FLOTANTES Y CTAs PRINCIPALES
    // =====================================================================
    function initFloatingWidgets() {
        const chatTrigger = document.getElementById('chat-trigger');
        const chatBubble = document.getElementById('chat-bubble');
        const badgeCount = document.querySelector('.badge-count');

        if (chatTrigger && chatBubble) {
            chatTrigger.addEventListener('click', () => {
                const isHidden = chatBubble.style.display === 'none';
                chatBubble.style.display = isHidden ? 'block' : 'none';
                if (badgeCount) badgeCount.style.display = 'none';
            });
        }

        const closeBannerBtn = document.getElementById('close-banner');
        const promoBanner = document.getElementById('promo-banner');
        const floatingChat = document.getElementById('floating-chat');

        if (closeBannerBtn && promoBanner) {
            closeBannerBtn.addEventListener('click', () => {
                promoBanner.style.display = 'none';
                if (floatingChat) floatingChat.style.bottom = '24px';
            });
        }
    }

    function initCTAs() {
        const bindClick = (id, fn) => {
            const el = document.getElementById(id);
            if (el) el.addEventListener('click', fn);
        };

        let currentAuthUser = (window.firebaseAuth && window.firebaseAuth.currentUser) || null;
        if (window.firebaseAuth && typeof window.firebaseAuth.onAuthStateChanged === 'function') {
            window.firebaseAuth.onAuthStateChanged((user) => {
                currentAuthUser = user || null;
            });
        }

        bindClick('btn-open-login', () => openLoginModal());
        bindClick('btn-open-register', () => openRegisterModal());
        bindClick('btn-trial', () => openRegisterModal());

        const goCrmBtn = document.getElementById('btn-go-crm');
        if (goCrmBtn) {
            goCrmBtn.addEventListener('click', (e) => {
                const signedInUser = currentAuthUser || (window.firebaseAuth && window.firebaseAuth.currentUser);
                if (!signedInUser) {
                    e.preventDefault();
                    openLoginModal();
                }
            });
        }

        document.querySelectorAll('.btn-gradient-pink, [data-open-register]').forEach((btn) => {
            btn.addEventListener('click', () => openRegisterModal());
        });

        const linkSales = document.querySelector('.link-sales');
        if (linkSales) {
            linkSales.href = buildWhatsAppUrl();
            linkSales.target = '_blank';
            linkSales.rel = 'noopener noreferrer';
            linkSales.addEventListener('click', (e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                e.preventDefault();
                openSalesModal();
            });
        }
    }

    // =====================================================================
    // 8. INICIALIZACIÓN
    // =====================================================================
    document.addEventListener('DOMContentLoaded', () => {
        initNavbarDropdowns();
        initMobileLandingNav();
        initAICompanion();
        const pricing = initPricingCalculator();
        initFloatingWidgets();
        initCTAs();

        const urlParams = new URLSearchParams(window.location.search);
        const inviteCodeParam = (urlParams.get('code') || '').trim();
        const modeParam = (urlParams.get('mode') || '').trim().toLowerCase();
        if (inviteCodeParam) {
            openRegisterModal(inviteCodeParam);
        } else if (modeParam === 'register') {
            openRegisterModal();
        } else if (modeParam === 'login') {
            openLoginModal();
        }

        console.log(
            '%c[Index] ✓ Landing listo · Dropdowns accesibles · Modelo: ' +
            (pricing.isAnnualModel ? 'ANUAL' : 'MENSUAL') +
            ' · Firebase Auth conectado',
            'color: #78716c; font-weight: bold;'
        );
    });
})();
