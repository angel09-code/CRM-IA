/* =====================================================================
   CRM INTELIGENTE — PROTECCIÓN DE RUTAS Y SESIÓN (auth-guard.js)
   =====================================================================
   Protege las vistas internas del CRM:
   dashboard.html, pipeline.html, chats.html, contacts.html,
   ai-agents.html, settings.html.

   Flujo:
   1. Verifica si el archivo actual es una ruta protegida.
   2. Muestra un overlay de carga mientras Firebase Auth resuelve sesión.
   3. Si no hay usuario autenticado → redirige a index.html.
   4. Si hay usuario → lee /users/{uid} (o aprovisiona workspace si falta),
      inicia CRMStore.init(workspaceId), actualiza nav.js y libera la vista.
   ===================================================================== */

(function () {
    'use strict';

    const PROTECTED_PAGES = new Set([
        'dashboard',
        'pipeline',
        'chats',
        'contacts',
        'ai-agents',
        'settings'
    ]);

    function getNormalizedPageName(pathname) {
        const segments = String(pathname || '')
            .replace(/\/+$/, '')
            .split('/')
            .filter(Boolean);
        const lastSegment = (segments.pop() || '').toLowerCase();
        return lastSegment.replace(/\.html?$/i, '');
    }

    const currentPage = getNormalizedPageName(window.location.pathname);
    if (!PROTECTED_PAGES.has(currentPage)) {
        return;
    }

    console.log(
        '[AuthGuard] Ruta protegida detectada:',
        currentPage,
        '(pathname: ' + window.location.pathname + ')'
    );

    // =================================================================
    // 1. OVERLAY DE VERIFICACIÓN (DOM PURO, SIN DESTELLO DE CONTENIDO)
    // =================================================================
    function createAuthLoader() {
        if (document.getElementById('crm-auth-loader')) {
            return document.getElementById('crm-auth-loader');
        }

        if (!document.getElementById('crm-auth-loader-styles')) {
            const style = document.createElement('style');
            style.id = 'crm-auth-loader-styles';
            style.textContent = `
                @keyframes crmAuthSpin {
                    to { transform: rotate(360deg); }
                }
            `;
            document.head.appendChild(style);
        }

        const overlay = document.createElement('div');
        overlay.id = 'crm-auth-loader';
        overlay.style.cssText = `
            position: fixed;
            inset: 0;
            z-index: 99999;
            background: var(--bg-app, #FDFCFA);
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            gap: 14px;
            font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif;
            color: var(--text-main, #1C1917);
        `;

        const spinner = document.createElement('div');
        spinner.style.cssText = `
            width: 38px;
            height: 38px;
            border: 3.5px solid var(--border, #D6D0C6);
            border-top-color: var(--border-strong, #292524);
            border-radius: 50%;
            animation: crmAuthSpin 0.75s linear infinite;
        `;

        const label = document.createElement('p');
        label.id = 'crm-auth-loader-text';
        label.textContent = 'Verificando sesión…';
        label.style.cssText = 'font-size: 0.95rem; font-weight: 700; margin: 0;';

        overlay.append(spinner, label);
        document.body.appendChild(overlay);
        return overlay;
    }

    function removeAuthLoader() {
        const loader = document.getElementById('crm-auth-loader');
        if (loader) loader.remove();
    }

    function setLoaderMessage(msg) {
        const label = document.getElementById('crm-auth-loader-text');
        if (label) label.textContent = msg;
    }

    // =================================================================
    // SESIÓN LIGERA EN sessionStorage (evita el overlay al navegar)
    // =================================================================
    const SESSION_FLAG_KEY = 'crm_session_active';

    function readSessionFlag() {
        try {
            const raw = sessionStorage.getItem(SESSION_FLAG_KEY);
            if (!raw) return null;
            const data = JSON.parse(raw);
            return data && data.uid && data.workspaceId ? data : null;
        } catch (e) {
            return null;
        }
    }

    function saveSessionFlag(profile) {
        try {
            sessionStorage.setItem(SESSION_FLAG_KEY, JSON.stringify({
                uid: profile.uid,
                email: profile.email,
                name: profile.name,
                company: profile.company,
                role: profile.role,
                workspaceId: profile.workspaceId
            }));
        } catch (e) { /* sessionStorage no disponible */ }
    }

    function clearSessionFlag() {
        try { sessionStorage.removeItem(SESSION_FLAG_KEY); } catch (e) { /* ignore */ }
    }

    const cachedSession = readSessionFlag();
    if (cachedSession) {
        // Perfil ligero disponible al instante para saludo/avatar; la verificación real sigue en segundo plano
        window.CRMUser = cachedSession;
        console.log('[AuthGuard] Flag de sesión encontrado: navegación sin overlay (verificando en segundo plano).');
    } else {
        createAuthLoader();
    }

    // =================================================================
    // 2. VERIFICAR DEPENDENCIAS FIREBASE Y STORE
    // =================================================================
    const auth = window.firebaseAuth;
    const db = window.firebaseDB;

    if (!auth || !db || !window.CRMStore) {
        console.error('[AuthGuard] Faltan firebaseAuth, firebaseDB o CRMStore.');
        createAuthLoader();
        setLoaderMessage('Error cargando Firebase. Revisa tu conexión.');
        return;
    }

    // =================================================================
    // 3. APROVISIONAR / CARGAR PERFIL DE USUARIO Y WORKSPACE
    // =================================================================
    function normalizeRole(role) {
        const clean = typeof role === 'string' ? role.trim() : '';
        return clean || 'admin';
    }

    async function syncWorkspaceMember(profile) {
        if (!profile || !profile.workspaceId || !profile.uid) return;
        const ts = window.firebase && window.firebase.firestore
            ? window.firebase.firestore.FieldValue.serverTimestamp()
            : Date.now();
        try {
            await db.collection('workspaces')
                .doc(profile.workspaceId)
                .collection('members')
                .doc(profile.uid)
                .set({
                    uid: profile.uid,
                    name: profile.name,
                    email: profile.email,
                    role: profile.role,
                    updatedAt: ts
                }, { merge: true });
        } catch (err) {
            console.warn('[AuthGuard] No se pudo sincronizar miembro del workspace:', err);
        }
    }

    async function resolveUserProfile(user) {
        const userRef = db.collection('users').doc(user.uid);
        const snap = await userRef.get();
        const existing = snap.exists ? (snap.data() || {}) : null;
        const ts = window.firebase && window.firebase.firestore
            ? window.firebase.firestore.FieldValue.serverTimestamp()
            : Date.now();

        if (existing && existing.workspaceId) {
            const profile = {
                uid: user.uid,
                email: existing.email || user.email || '',
                name: existing.name || user.displayName || (user.email ? user.email.split('@')[0] : 'Usuario'),
                company: existing.company || 'Mi Empresa',
                role: normalizeRole(existing.role),
                workspaceId: existing.workspaceId
            };
            if (!existing.role) {
                await userRef.set({ role: profile.role }, { merge: true }).catch(() => {});
            }
            await syncWorkspaceMember(profile);
            return profile;
        }

        // Usuario existente sin workspaceId o creado directamente en Firebase Console:
        // asigna su propio uid como workspaceId y rol "admin" para no perder datos.
        const fallbackName = (existing && existing.name)
            || user.displayName
            || (user.email ? user.email.split('@')[0] : 'Administrador');
        const fallbackCompany = (existing && existing.company) || 'Mi Workspace';
        const workspaceId = user.uid;

        const profile = {
            uid: user.uid,
            email: (existing && existing.email) || user.email || '',
            name: fallbackName,
            company: fallbackCompany,
            role: 'admin',
            workspaceId
        };

        await userRef.set(Object.assign({}, profile, {
            createdAt: (existing && existing.createdAt) || ts
        }), { merge: true });

        await db.collection('workspaces').doc(workspaceId).set({
            name: profile.company,
            ownerUid: user.uid,
            createdAt: ts,
            updatedAt: ts
        }, { merge: true });

        await syncWorkspaceMember(profile);
        return profile;
    }

    // =================================================================
    // 4. LISTENER DE SESIÓN
    // =================================================================
    let initializedUid = null;

    auth.onAuthStateChanged(async (user) => {
        if (!user) {
            console.warn('[AuthGuard] Sin sesión activa. Redirigiendo a index.html…');
            initializedUid = null;
            if (window.CRMStore && typeof window.CRMStore.destroy === 'function') {
                window.CRMStore.destroy();
            }
            window.CRMUser = null;
            clearSessionFlag();
            window.location.replace('index.html?mode=login');
            return;
        }

        console.log(
            '[AuthGuard] Sesión detectada:',
            user.email || user.uid,
            '(uid: ' + user.uid + ')'
        );

        if (initializedUid === user.uid) {
            removeAuthLoader();
            return;
        }

        try {
            setLoaderMessage('Cargando tu espacio de trabajo…');
            const profile = await resolveUserProfile(user);
            window.CRMUser = profile;
            initializedUid = user.uid;
            saveSessionFlag(profile);

            console.log(
                '[AuthGuard] Perfil cargado · Usuario:',
                profile.name,
                '· workspaceId:',
                profile.workspaceId
            );
            console.log('[AuthGuard] Llamando CRMStore.init(' + profile.workspaceId + ')…');

            await window.CRMStore.init(profile.workspaceId);

            if (typeof window.CRMStore.canAccessPage === 'function' && !window.CRMStore.canAccessPage(currentPage)) {
                const fallbackUrl = typeof window.CRMStore.getFirstAllowedPage === 'function'
                    ? window.CRMStore.getFirstAllowedPage()
                    : 'index.html';
                console.warn('[AuthGuard] Sin permisos para', currentPage, '→ redirigiendo a', fallbackUrl);
                window.location.replace(fallbackUrl);
                return;
            }

            if (window.CRMNav && typeof window.CRMNav.setUserProfile === 'function') {
                window.CRMNav.setUserProfile(profile);
            }
            window.dispatchEvent(new CustomEvent('crm:auth-ready', { detail: profile }));

            removeAuthLoader();
            console.log(
                '%c[AuthGuard] ✓ Sesión activa y CRMStore listo: ' + profile.email + ' · Workspace: ' + profile.workspaceId,
                'color: #10b981; font-weight: bold;'
            );
        } catch (err) {
            console.error('[AuthGuard] Error inicializando sesión:', err);
            removeAuthLoader();
            if (window.CRMUI && typeof window.CRMUI.toast === 'function') {
                window.CRMUI.toast('No se pudo cargar tu espacio de trabajo. Revisa tu conexión o permisos.', 'error');
            }
        }
    });
    window.addEventListener('crm:roles-updated', () => {
        if (window.CRMStore && window.CRMStore.isReady() && typeof window.CRMStore.canAccessPage === 'function') {
            if (!window.CRMStore.canAccessPage(currentPage)) {
                const fallbackUrl = typeof window.CRMStore.getFirstAllowedPage === 'function'
                    ? window.CRMStore.getFirstAllowedPage()
                    : 'index.html';
                window.location.replace(fallbackUrl);
            }
        }
    });
})();
