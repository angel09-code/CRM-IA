/* =====================================================================
   CRM INTELIGENTE — UTILIDADES DE UI COMPARTIDAS (crmUI.js)
   =====================================================================
   Proporciona modales, toasts y helper de escape HTML con el look & feel
   del CRM.

   API:
   - CRMUI.toast(message, type)         → notificación flotante
   - CRMUI.alert({...})                 → modal informativo
   - CRMUI.confirm({...})               → modal de confirmación
   - CRMUI.prompt({...})                → modal con 1 input
   - CRMUI.promptMulti({fields})        → modal con N inputs
   - CRMUI.escapeHTML(string)           → sanitiza texto para innerHTML
   ===================================================================== */

(function () {
    'use strict';

    // =================================================================
    // 1. ESTILOS DEL TOAST (ESQUINA SUPERIOR DERECHA — ESTILO SOBRIO)
    // =================================================================
    function ensureToastStyles() {
        if (document.getElementById('crmui-toast-styles')) return;
        const style = document.createElement('style');
        style.id = 'crmui-toast-styles';
        style.textContent = `
            .crmui-toast-container {
                position: fixed;
                top: 16px;
                right: 20px;
                z-index: 10000;
                display: flex;
                flex-direction: column;
                align-items: flex-end;
                gap: 8px;
                pointer-events: none;
                max-width: min(380px, calc(100vw - 32px));
            }
            .crmui-toast {
                pointer-events: auto;
                padding: 10px 14px;
                border-radius: 10px;
                font-size: 0.82rem;
                font-weight: 600;
                font-family: 'Plus Jakarta Sans', sans-serif;
                background: var(--surface-elevated, var(--bg-card, #ffffff));
                color: var(--text-main, #1C1917);
                border: 1px solid var(--border-default, var(--border, #D6D0C6));
                border-left: 3px solid var(--border-focus, #292524);
                box-shadow: var(--shadow-lg, 0 20px 44px rgba(28, 25, 23, 0.14));
                max-width: 100%;
                line-height: 1.4;
                animation: crmuiToastIn 200ms cubic-bezier(0.16, 1, 0.3, 1);
            }
            .crmui-toast.success { border-left-color: var(--green, #16A34A); }
            .crmui-toast.info    { border-left-color: var(--border-focus, #292524); }
            .crmui-toast.warning { border-left-color: #F59E0B; }
            .crmui-toast.error   { border-left-color: #EF4444; }
            .crmui-toast.is-leaving {
                opacity: 0;
                transform: translateY(-6px);
                transition: opacity 160ms ease-in, transform 160ms ease-in;
            }
            @keyframes crmuiToastIn {
                from { transform: translateY(-10px) scale(0.98); opacity: 0; }
                to   { transform: translateY(0) scale(1);        opacity: 1; }
            }
            @media (max-width: 768px) {
                .crmui-toast-container {
                    top: 12px;
                    left: 16px;
                    right: 16px;
                    align-items: stretch;
                    max-width: none;
                }
            }
        `;
        document.head.appendChild(style);
    }

    function ensureToastContainer() {
        let container = document.getElementById('crmui-toast-container');
        if (!container) {
            container = document.createElement('div');
            container.id = 'crmui-toast-container';
            container.className = 'crmui-toast-container';
            container.setAttribute('aria-live', 'polite');
            document.body.appendChild(container);
        }
        return container;
    }

    // =================================================================
    // 2. TOAST
    // =================================================================
    function toast(message, type = 'info') {
        ensureToastStyles();
        const container = ensureToastContainer();
        const el = document.createElement('div');
        el.className = `crmui-toast ${type}`;
        el.setAttribute('role', 'status');
        el.textContent = message;
        container.appendChild(el);
        setTimeout(() => {
            el.classList.add('is-leaving');
            setTimeout(() => el.remove(), 180);
        }, 3000);
    }

    // =================================================================
    // 3. HELPERS
    // =================================================================
    function escapeHTML(str) {
        const div = document.createElement('div');
        div.textContent = String(str == null ? '' : str);
        return div.innerHTML;
    }

    // =================================================================
    // 4. CONSTRUCTOR DE MODALES
    // =================================================================
    function buildModal({ title, bodyHTML, footerButtons, onCancel }) {
        const overlay = document.createElement('div');
        overlay.className = 'modal-overlay';
        overlay.style.cssText = `
            position: fixed;
            inset: 0;
            background: rgba(13, 18, 22, 0.55);
            backdrop-filter: blur(4px);
            display: flex;
            align-items: center;
            justify-content: center;
            z-index: 5000;
            padding: 20px;
        `;

        const box = document.createElement('div');
        box.className = 'modal-box';
        box.style.cssText = `
            background: var(--bg-white, #ffffff);
            color: var(--text-main, #1C1917);
            border: 1.5px solid var(--border, #D6D0C6);
            width: 100%;
            max-width: 480px;
            border-radius: 22px;
            padding: 28px;
            box-shadow: 0 24px 60px rgba(13, 18, 22, 0.22);
            max-height: 90vh;
            overflow-y: auto;
            animation: crmuiModalIn 0.22s ease-out;
        `;
        box.innerHTML = `
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px;">
                <h2 style="font-size: 1.35rem; font-weight: 800; color: var(--text-main, #1C1917); margin: 0;">${escapeHTML(title)}</h2>
                <button type="button" class="crmui-close-x" style="background: var(--bg-column, #F4F1EC); border: none; width: 32px; height: 32px; border-radius: 50%; font-weight: 800; cursor: pointer; color: var(--text-main, #1C1917); font-size: 0.9rem;">✕</button>
            </div>
            <div class="crmui-body">${bodyHTML}</div>
            <div class="crmui-footer" style="display: flex; justify-content: flex-end; gap: 10px; margin-top: 20px;"></div>
        `;

        if (!document.getElementById('crmui-modal-styles')) {
            const style = document.createElement('style');
            style.id = 'crmui-modal-styles';
            style.textContent = `
                @keyframes crmuiModalIn {
                    from { transform: translateY(10px) scale(0.98); opacity: 0; }
                    to   { transform: translateY(0) scale(1);       opacity: 1; }
                }
            `;
            document.head.appendChild(style);
        }

        const footer = box.querySelector('.crmui-footer');

        const closeSilently = () => {
            overlay.remove();
            document.removeEventListener('keydown', escHandler);
        };

        const cancel = () => {
            closeSilently();
            if (onCancel) onCancel();
        };

        const escHandler = (ev) => {
            if (ev.key === 'Escape') cancel();
        };
        document.addEventListener('keydown', escHandler);

        box.querySelector('.crmui-close-x').addEventListener('click', cancel);

        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) cancel();
        });

        (footerButtons || []).forEach(btn => {
            const b = document.createElement('button');
            b.type = 'button';
            b.textContent = btn.text;
            let css = `
                padding: 10px 20px;
                border-radius: 10px;
                font-weight: 700;
                cursor: pointer;
                font-size: 0.9rem;
                font-family: inherit;
            `;
            if (btn.danger) {
                css += 'background: #ef4444; color: #ffffff; border: none;';
            } else if (btn.primary) {
                css += 'background: var(--btn-primary-bg, #292524); color: var(--btn-primary-text, #FAFAF9); border: 1.5px solid var(--btn-primary-bg, #292524); border-bottom: 4px solid var(--btn-primary-edge, #0C0A09); transition: transform 0.12s ease, border-bottom-width 0.12s ease;';
            } else {
                css += 'background: var(--btn-secondary-bg, #ffffff); color: var(--btn-secondary-text, #292524); border: 1.5px solid var(--btn-secondary-border, #D6D0C6); border-bottom: 4px solid var(--btn-secondary-edge, #B8B0A4); transition: transform 0.12s ease, border-bottom-width 0.12s ease;';
            }
            b.style.cssText = css;
            if (!btn.danger) {
                const press = () => { b.style.transform = 'translateY(3px)'; b.style.borderBottomWidth = '1px'; };
                const release = () => { b.style.transform = ''; b.style.borderBottomWidth = '4px'; };
                b.addEventListener('pointerdown', press);
                ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => b.addEventListener(ev, release));
            }
            b.addEventListener('click', () => {
                btn.onClick(closeSilently);
            });
            footer.appendChild(b);
        });

        overlay.appendChild(box);
        document.body.appendChild(overlay);
        return { overlay, box, closeSilently, cancel };
    }

    // =================================================================
    // 5. ALERT
    // =================================================================
    function alertDialog({ title, message, confirmText = 'Aceptar' }) {
        return new Promise((resolve) => {
            let done = false;
            const finish = (val) => { if (!done) { done = true; resolve(val); } };

            buildModal({
                title: title || 'Aviso',
                bodyHTML: `<p style="font-size: 0.92rem; color: var(--text-main, #1C1917); line-height: 1.6; white-space: pre-wrap; margin: 0;">${escapeHTML(message || '')}</p>`,
                footerButtons: [
                    { text: confirmText, primary: true, onClick: (closeSilently) => { closeSilently(); finish(); } }
                ],
                onCancel: () => finish()
            });
        });
    }

    // =================================================================
    // 6. CONFIRM
    // =================================================================
    function confirmDialog({ title, message, confirmText = 'Confirmar', cancelText = 'Cancelar', danger = false }) {
        return new Promise((resolve) => {
            let done = false;
            const finish = (val) => { if (!done) { done = true; resolve(val); } };

            buildModal({
                title: title || '¿Confirmar?',
                bodyHTML: `<p style="font-size: 0.92rem; color: var(--text-main, #1C1917); line-height: 1.6; margin: 0;">${escapeHTML(message || '')}</p>`,
                footerButtons: [
                    { text: cancelText, primary: false, onClick: (closeSilently) => { closeSilently(); finish(false); } },
                    { text: confirmText, primary: !danger, danger: danger, onClick: (closeSilently) => { closeSilently(); finish(true); } }
                ],
                onCancel: () => finish(false)
            });
        });
    }

    // =================================================================
    // 7. PROMPT
    // =================================================================
    function promptDialog({ title, label, placeholder = '', defaultValue = '', confirmText = 'Aceptar', type = 'text' }) {
        return new Promise((resolve) => {
            let done = false;
            const finish = (val) => { if (!done) { done = true; resolve(val); } };

            const inputId = 'crmui-p-' + Math.random().toString(36).slice(2, 9);
            const bodyHTML = `
                <label style="display: flex; flex-direction: column; gap: 6px; font-size: 0.85rem; font-weight: 700; color: var(--text-main, #1C1917);">
                    ${escapeHTML(label || '')}
                    <input type="${type}" id="${inputId}" placeholder="${escapeHTML(placeholder)}" value="${escapeHTML(defaultValue)}"
                        style="padding: 11px 14px; border-radius: 10px; border: 1.5px solid var(--border, #D6D0C6); background: var(--bg-white, #ffffff); color: var(--text-main, #1C1917); font-size: 0.92rem; outline: none; font-family: inherit;">
                </label>
            `;

            const modal = buildModal({
                title: title || 'Escribe un valor',
                bodyHTML,
                footerButtons: [
                    { text: 'Cancelar', primary: false, onClick: (closeSilently) => { closeSilently(); finish(null); } },
                    { text: confirmText, primary: true, onClick: (closeSilently) => {
                        const input = document.getElementById(inputId);
                        const val = input ? input.value.trim() : '';
                        closeSilently();
                        finish(val);
                    }}
                ],
                onCancel: () => finish(null)
            });

            setTimeout(() => {
                const input = document.getElementById(inputId);
                if (input) {
                    input.focus();
                    input.addEventListener('keydown', (e) => {
                        if (e.key === 'Enter') {
                            e.preventDefault();
                            const val = input.value.trim();
                            modal.closeSilently();
                            finish(val);
                        }
                    });
                }
            }, 50);
        });
    }

    // =================================================================
    // 8. PROMPT MULTI
    // =================================================================
    function promptMulti({ title, fields, confirmText = 'Aceptar', cancelText = 'Cancelar' }) {
        return new Promise((resolve) => {
            let done = false;
            const finish = (val) => { if (!done) { done = true; resolve(val); } };

            const inputsHtml = (fields || []).map((f, i) => {
                const fieldId = 'crmui-mf-' + i;
                const inputTag = f.type === 'textarea'
                    ? `<textarea id="${fieldId}" rows="3" placeholder="${escapeHTML(f.placeholder || '')}"
                          style="padding: 11px 14px; border-radius: 10px; border: 1.5px solid var(--border, #D6D0C6); background: var(--bg-white, #ffffff); color: var(--text-main, #1C1917); font-size: 0.92rem; outline: none; font-family: inherit; resize: vertical;">${escapeHTML(f.defaultValue || '')}</textarea>`
                    : `<input type="${f.type || 'text'}" id="${fieldId}" placeholder="${escapeHTML(f.placeholder || '')}" value="${escapeHTML(f.defaultValue || '')}"
                          style="padding: 11px 14px; border-radius: 10px; border: 1.5px solid var(--border, #D6D0C6); background: var(--bg-white, #ffffff); color: var(--text-main, #1C1917); font-size: 0.92rem; outline: none; font-family: inherit;">`;
                return `
                    <label style="display: flex; flex-direction: column; gap: 6px; font-size: 0.85rem; font-weight: 700; color: var(--text-main, #1C1917); margin-bottom: 14px;">
                        ${escapeHTML(f.label || '')}
                        ${inputTag}
                    </label>
                `;
            }).join('');

            buildModal({
                title: title || 'Completa los campos',
                bodyHTML: `<div>${inputsHtml}</div>`,
                footerButtons: [
                    { text: cancelText, primary: false, onClick: (closeSilently) => { closeSilently(); finish(null); } },
                    { text: confirmText, primary: true, onClick: (closeSilently) => {
                        const result = {};
                        (fields || []).forEach((f, i) => {
                            const input = document.getElementById('crmui-mf-' + i);
                            result[f.id] = input ? input.value.trim() : '';
                        });
                        closeSilently();
                        finish(result);
                    }}
                ],
                onCancel: () => finish(null)
            });

            setTimeout(() => {
                const firstInput = document.getElementById('crmui-mf-0');
                if (firstInput) firstInput.focus();
            }, 50);
        });
    }

    // =================================================================
    // 9. EXPORTAR API PÚBLICA
    //    FASE E: ahora también exportamos escapeHTML
    // =================================================================
    window.CRMUI = {
        toast,
        alert: alertDialog,
        confirm: confirmDialog,
        prompt: promptDialog,
        promptMulti,
        escapeHTML: escapeHTML
    };

    console.log(
        '%c[CRMUI] ✓ Utilidades listas (modales + toasts + escapeHTML).',
        'color: #78716c; font-weight: bold;'
    );

})();