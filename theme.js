/* =====================================================================
   CRM INTELIGENTE — MOTOR DE TEMA GLOBAL "PIEDRA CÁLIDA" (theme.js)
   =====================================================================
   Debe cargarse de forma SÍNCRONA dentro de <head>, ANTES de las hojas de
   estilo, para fijar data-theme en <html> antes del primer render
   (evita el parpadeo de tema incorrecto).

   - Preferencia en localStorage['crm_theme']: "system" (default) | "light" | "dark"
   - "system" se resuelve con matchMedia('(prefers-color-scheme: dark)')
     y se actualiza en tiempo real si cambia el tema del sistema operativo.
   - API pública: window.CRMTheme.{ get, set, resolve, apply }
   - Evento: 'crm:theme-changed' (detail: { preference, resolved })
   ===================================================================== */
(function () {
    'use strict';

    var STORAGE_KEY = 'crm_theme';
    var VALID = { system: true, light: true, dark: true };
    var root = document.documentElement;
    var mql = null;

    try {
        mql = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    } catch (e) {
        mql = null;
    }

    function readPreference() {
        var value = null;
        try { value = window.localStorage.getItem(STORAGE_KEY); } catch (e) { value = null; }
        return VALID[value] === true ? value : 'system';
    }

    function resolve(preference) {
        var pref = VALID[preference] === true ? preference : 'system';
        if (pref === 'system') {
            return mql && mql.matches ? 'dark' : 'light';
        }
        return pref;
    }

    function apply() {
        var preference = readPreference();
        var resolved = resolve(preference);
        if (root.getAttribute('data-theme') !== resolved) {
            root.setAttribute('data-theme', resolved);
        }
        root.setAttribute('data-theme-preference', preference);
        root.style.colorScheme = resolved;
        return { preference: preference, resolved: resolved };
    }

    function notify(state) {
        try {
            window.dispatchEvent(new CustomEvent('crm:theme-changed', { detail: state }));
        } catch (e) { /* CustomEvent no disponible */ }
    }

    function set(preference) {
        var pref = VALID[preference] === true ? preference : 'system';
        try { window.localStorage.setItem(STORAGE_KEY, pref); } catch (e) { /* almacenamiento bloqueado */ }
        var state = apply();
        notify(state);
        return state;
    }

    // Aplicación inmediata (antes de renderizar el <body>)
    apply();

    // Escucha en tiempo real los cambios del sistema operativo (solo importa en modo "system")
    function onSystemChange() {
        if (readPreference() === 'system') {
            notify(apply());
        }
    }
    if (mql) {
        if (typeof mql.addEventListener === 'function') {
            mql.addEventListener('change', onSystemChange);
        } else if (typeof mql.addListener === 'function') {
            mql.addListener(onSystemChange);
        }
    }

    // Sincroniza varias pestañas abiertas del CRM
    window.addEventListener('storage', function (e) {
        if (e.key === STORAGE_KEY || e.key === null) {
            notify(apply());
        }
    });

    window.CRMTheme = {
        key: STORAGE_KEY,
        get: readPreference,
        set: set,
        resolve: resolve,
        apply: apply
    };
})();
