/* =====================================================================
   CRM INTELIGENTE — STORE CENTRAL EN FIRESTORE (crmStore.js)
   =====================================================================
   Fuente única de verdad sincronizada con Cloud Firestore:
   - Estructura: /workspaces/{workspaceId}/leads, /stages, /settings, /agents
   - Mantiene caché en memoria actualizado vía onSnapshot para que todas las
     lecturas (getRecords, getStages, etc.) sigan siendo síncronas.
   - Dispara 'crm:updated' tras cambios locales optimistas o remotos.

   API pública (window.CRMStore):
   - init(workspaceId)                → inicia listeners onSnapshot
   - destroy()                        → limpia listeners y caché (logout)
   - isReady()                        → boolean si el caché inicial llegó
   - getWorkspaceId()                 → workspaceId activo | null
   - getRecords()                     → array de leads (copia)
   - getRecordById(id)                → lead | null (acepta 101 o 'c-101')
   - getStages()                      → array de etapas ordenado (copia)
   - getStageTitle(key)               → título de la etapa
   - getStageByKey(key)               → objeto de la etapa
   - getSettings()                    → objeto de configuración | null
   - getAgentsState()                 → estado de agentes IA | null
   - markChatRead(id)                 → marca como leído (unread = 0)
   - moveLeadStage(id, stageKey)      → mueve de etapa (con historial)
   - updateRecord(id, patch)          → actualiza campos (objeto o función)
   - addMessage(id, sender, text)     → agrega mensaje al chat
   - addNote(id, text)                → agrega nota interna
   - addTask(id, text)                → agrega tarea de seguimiento
   - addRecord(data)                  → crea lead nuevo en Firestore
   - bulkAddRecords(list)             → crea varios leads en lote (batches)
   - bulkAddTag(ids, tag)             → aplica etiqueta a varios leads
   - deleteRecords(ids)               → elimina varios leads
   - addStage(name)                   → crea nueva etapa del embudo
   - removeStage(key)                 → elimina etapa (si está vacía)
   - saveSettings(data)               → guarda ajustes en Firestore
   - saveAgentsState(state)           → guarda flujos/reglas IA en Firestore
   - loadDemoData()                   → carga opcionalmente los 8 leads demo
   - resetDemo()                      → borra leads y restaura datos demo
   ===================================================================== */

(function () {
    'use strict';

    // =================================================================
    // 1. ETAPAS POR DEFECTO DEL EMBUDO
    // =================================================================
    const DEFAULT_STAGES = [
        {
            key: 'entrantes',
            title: 'PROSPECTOS ENTRANTES',
            borderClass: 'border-blue',
            trigger: '⚡ Respuesta inmediata IA (24/7)',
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

    const VALID_STAGE_BORDER_CLASSES = new Set([
        'border-blue',
        'border-purple',
        'border-amber',
        'border-green',
        'border-rose',
        'border-slate'
    ]);
    const VALID_STAGE_AI_MODES = new Set(['active', 'handoff', 'paused']);
    const VALID_STAGE_AUTO_ASSIGN_MODES = new Set(['manual', 'assignees']);
    const STAGE_AI_INSTRUCTION_MAX_CHARS = 120;
    const HEX_COLOR_REGEX = /^#?[0-9a-fA-F]{6}$/;

    function normalizeStageCustomColor(raw) {
        if (typeof raw !== 'string') return '';
        const trimmed = raw.trim();
        if (!trimmed || !HEX_COLOR_REGEX.test(trimmed)) return '';
        return trimmed.startsWith('#') ? trimmed.toLowerCase() : `#${trimmed.toLowerCase()}`;
    }

    function normalizeStageAutoAssign(raw) {
        const src = raw && typeof raw === 'object' ? raw : {};
        let mode = typeof src.mode === 'string' ? src.mode.trim() : 'manual';
        let rawList = Array.isArray(src.assigneeUids) ? src.assigneeUids : [];

        // Compatibilidad con formato previo { mode: 'user', uid }
        if (mode === 'user' && typeof src.uid === 'string' && src.uid.trim()) {
            mode = 'assignees';
            rawList = [src.uid.trim()];
        }

        if (!VALID_STAGE_AUTO_ASSIGN_MODES.has(mode)) {
            mode = 'manual';
        }

        const seen = new Set();
        const assigneeUids = [];
        rawList.forEach((u) => {
            const clean = typeof u === 'string' ? u.trim() : '';
            if (clean && !seen.has(clean)) {
                seen.add(clean);
                assigneeUids.push(clean);
            }
        });

        const parsedIdx = Number(src.lastAssignedIndex);
        const lastAssignedIndex = Number.isInteger(parsedIdx) && parsedIdx >= 0 ? parsedIdx : 0;

        if (mode === 'assignees' && assigneeUids.length > 0) {
            return {
                mode: 'assignees',
                assigneeUids,
                lastAssignedIndex
            };
        }

        return {
            mode: 'manual',
            assigneeUids: [],
            lastAssignedIndex: 0
        };
    }

    function resolveAutoAssignee(stageKey) {
        const key = String(stageKey || '').trim();
        if (!key) return null;
        const stage = stages.find((s) => s && s.key === key);
        if (!stage || !stage.autoAssign || typeof stage.autoAssign !== 'object') {
            return null;
        }
        const cfg = normalizeStageAutoAssign(stage.autoAssign);
        if (cfg.mode !== 'assignees' || cfg.assigneeUids.length === 0) {
            return null;
        }

        const currentMembers = Array.isArray(members) ? members : [];
        if (currentMembers.length === 0) return null;

        const membersByUid = new Map();
        currentMembers.forEach((m) => {
            if (m && m.uid) {
                membersByUid.set(String(m.uid).trim(), m);
            }
        });

        const validMembers = cfg.assigneeUids
            .map((uid) => membersByUid.get(uid))
            .filter(Boolean);

        if (validMembers.length === 0) return null;

        if (validMembers.length === 1) {
            const single = validMembers[0];
            return {
                ownerUid: String(single.uid).trim(),
                ownerName: String(single.name || single.email || single.uid).trim()
            };
        }

        // Reparto equitativo por turnos (round-robin)
        const currentIndex = cfg.lastAssignedIndex % validMembers.length;
        const picked = validMembers[currentIndex];
        const nextIndex = (currentIndex + 1) % validMembers.length;

        const nextAutoAssign = {
            mode: 'assignees',
            assigneeUids: cfg.assigneeUids.slice(),
            lastAssignedIndex: nextIndex
        };
        stage.autoAssign = nextAutoAssign;

        if (hasContext()) {
            stagesCol()
                .doc(key)
                .set(cleanForFirestore({ autoAssign: nextAutoAssign }), { merge: true })
                .catch((err) => {
                    console.warn('[CRMStore] Error actualizando índice de reparto en etapa:', err);
                });
        }

        return {
            ownerUid: String(picked.uid).trim(),
            ownerName: String(picked.name || picked.email || picked.uid).trim()
        };
    }

    // =================================================================
    // 1B. CATÁLOGO DE PERMISOS Y ROLES PREDETERMINADOS
    // =================================================================
    const PERMISSION_GROUPS = [
        {
            id: 'dashboard',
            label: 'Panel principal',
            permissions: [
                { key: 'view_dashboard', label: 'Ver Panel principal' }
            ]
        },
        {
            id: 'leads',
            label: 'Prospectos y Contactos',
            permissions: [
                { key: 'view_leads', label: 'Ver y mover prospectos/contactos' },
                { key: 'create_leads', label: 'Crear prospectos/contactos' },
                { key: 'delete_leads', label: 'Eliminar prospectos/contactos' }
            ]
        },
        {
            id: 'chats',
            label: 'Conversaciones',
            permissions: [
                { key: 'reply_chats', label: 'Responder conversaciones' },
                { key: 'use_chat_ai', label: 'Usar Sugerir IA y Analizar' },
                { key: 'toggle_bot_lead', label: 'Pausar/activar IA en un prospecto' }
            ]
        },
        {
            id: 'ai',
            label: 'Asistente IA',
            permissions: [
                { key: 'manage_bots', label: 'Editar asistente IA y reglas' },
                { key: 'manage_phase0', label: 'Editar Fase 0 / Respuestas rápidas' },
                { key: 'manage_knowledge', label: 'Editar Base de Conocimiento' }
            ]
        },
        {
            id: 'admin',
            label: 'Copiloto y Administración',
            permissions: [
                { key: 'use_copilot', label: 'Usar Asistente IA lateral' },
                { key: 'manage_team', label: 'Administrar Plantillas rápidas en Ajustes' }
            ]
        }
    ];

    const ALL_PERMISSION_KEYS = PERMISSION_GROUPS.reduce((acc, grp) => {
        grp.permissions.forEach((p) => acc.push(p.key));
        return acc;
    }, []);

    function buildPermissionsMap(enabledKeys) {
        const set = new Set(enabledKeys || []);
        const map = {};
        ALL_PERMISSION_KEYS.forEach((key) => {
            map[key] = set.has(key);
        });
        return map;
    }

    const DEFAULT_ROLES = {
        admin: {
            id: 'admin',
            name: 'Administrador',
            protected: true,
            isSystem: true,
            permissions: buildPermissionsMap(ALL_PERMISSION_KEYS)
        },
        asesor: {
            id: 'asesor',
            name: 'Asesor',
            protected: false,
            isSystem: true,
            permissions: buildPermissionsMap([
                'view_dashboard',
                'view_leads',
                'create_leads',
                'reply_chats',
                'use_chat_ai',
                'toggle_bot_lead',
                'use_copilot'
            ])
        }
    };

    const DEFAULT_AGENT_PERSONALITY = {
        tone: 'cercano',
        addressing: 'tu',
        emojis: 'moderado',
        brandRules: ''
    };

    const VALID_PERSONALITY_TONES = new Set(['cercano', 'profesional', 'juvenil']);
    const VALID_PERSONALITY_ADDRESSING = new Set(['tu', 'usted']);
    const VALID_PERSONALITY_EMOJIS = new Set(['ninguno', 'moderado', 'expresivo']);
    const AGENT_BRAND_RULES_MAX_CHARS = 300;

    function normalizeAgentPersonality(raw) {
        const src = raw && typeof raw === 'object' ? raw : {};
        const tone = typeof src.tone === 'string' && VALID_PERSONALITY_TONES.has(src.tone.trim())
            ? src.tone.trim()
            : DEFAULT_AGENT_PERSONALITY.tone;
        const addressing = typeof src.addressing === 'string' && VALID_PERSONALITY_ADDRESSING.has(src.addressing.trim())
            ? src.addressing.trim()
            : DEFAULT_AGENT_PERSONALITY.addressing;
        const emojis = typeof src.emojis === 'string' && VALID_PERSONALITY_EMOJIS.has(src.emojis.trim())
            ? src.emojis.trim()
            : DEFAULT_AGENT_PERSONALITY.emojis;
        const brandRules = typeof src.brandRules === 'string'
            ? src.brandRules.trim().slice(0, AGENT_BRAND_RULES_MAX_CHARS)
            : '';
        return { tone, addressing, emojis, brandRules };
    }

    function cloneRole(role) {
        return {
            id: String(role.id),
            name: String(role.name || role.id),
            protected: Boolean(role.protected),
            isSystem: Boolean(role.isSystem),
            permissions: Object.assign({}, role.permissions || {})
        };
    }

    function normalizeRolesMap(raw) {
        const merged = {
            admin: cloneRole(DEFAULT_ROLES.admin),
            asesor: cloneRole(DEFAULT_ROLES.asesor)
        };

        const source = raw && typeof raw === 'object'
            ? (raw.roles && typeof raw.roles === 'object' ? raw.roles : raw)
            : null;

        if (source) {
            const entries = Array.isArray(source)
                ? source.map((item) => [item && item.id, item])
                : Object.entries(source);

            entries.forEach(([key, val]) => {
                if (!val || typeof val !== 'object') return;
                const roleId = String(val.id || key || '').trim();
                if (!roleId || roleId === 'updatedAt' || roleId === 'roles') return;
                if (roleId === 'admin') {
                    // El rol Administrador siempre mantiene todos los permisos y protección
                    merged.admin = cloneRole(DEFAULT_ROLES.admin);
                    return;
                }
                const perms = {};
                ALL_PERMISSION_KEYS.forEach((pKey) => {
                    perms[pKey] = Boolean(val.permissions && val.permissions[pKey]);
                });
                merged[roleId] = {
                    id: roleId,
                    name: String(val.name || roleId).trim() || roleId,
                    protected: false,
                    isSystem: roleId === 'asesor',
                    permissions: perms
                };
            });
        }

        return merged;
    }

    // =================================================================
    // 2. HELPERS INTERNOS
    // =================================================================
    function nowHHMM() {
        const d = new Date();
        const hh = String(d.getHours()).padStart(2, '0');
        const mm = String(d.getMinutes()).padStart(2, '0');
        return `${hh}:${mm}`;
    }

    function slugify(text) {
        return (text || '')
            .toString()
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '');
    }

    function normalizeId(id) {
        return String(id == null ? '' : id).replace(/^c-/, '').trim();
    }

    function getFieldValue() {
        return window.firebase && window.firebase.firestore
            ? window.firebase.firestore.FieldValue
            : null;
    }

    function isFirestoreSentinel(value) {
        if (!value || typeof value !== 'object') return false;
        const fvCtor = getFieldValue();
        if (fvCtor && value instanceof fvCtor) return true;
        if (typeof value._methodName === 'string' && typeof value.isEqual === 'function') return true;
        return false;
    }

    function getCurrentAuthorInfo() {
        const user = getActiveUser();
        const authorUid = user && user.uid ? String(user.uid) : null;
        const authorName = (user && user.name && String(user.name).trim())
            || (user && user.email ? String(user.email).split('@')[0] : '')
            || 'Asesor';
        return { authorUid, authorName };
    }

    function cleanForFirestore(value) {
        if (isFirestoreSentinel(value)) {
            return value;
        }
        if (Array.isArray(value)) {
            return value
                .filter((item) => item !== undefined)
                .map((item) => cleanForFirestore(item));
        }
        if (value && typeof value === 'object' && !(value instanceof Date)) {
            const out = {};
            Object.keys(value).forEach((key) => {
                const v = value[key];
                if (v !== undefined) {
                    out[key] = cleanForFirestore(v);
                }
            });
            return out;
        }
        return value;
    }

    function normalizeLegacyStageTitle(title) {
        if (typeof title !== 'string') return title;
        const trimmed = title.trim();
        if (trimmed === 'LEADS ENTRANTES') return 'PROSPECTOS ENTRANTES';
        if (/^leads\s+entrantes$/i.test(trimmed)) return 'Prospectos entrantes';
        return title;
    }

    function normalizeLegacyDisplayText(text) {
        if (typeof text !== 'string') return text;
        return text
            .replace(/Atender handoff IA/gi, 'Atender traspaso IA')
            .replace(/Handoff IA a humano/gi, 'Traspaso IA a humano')
            .replace(/\bhandoff IA\b/gi, 'traspaso IA')
            .replace(/Lead creado automáticamente desde Telegram/g, 'Prospecto creado automáticamente desde Telegram');
    }

    function createRecord(overrides) {
        const base = {
            id: '',
            title: 'Nuevo Prospecto',
            contact: 'Sin nombre',
            company: 'Sin empresa',
            role: 'Contacto',
            segment: 'prospecto',
            phone: '',
            email: '',
            channel: 'WhatsApp',
            stageKey: 'entrantes',
            value: 0,
            score: 50,
            hot: false,
            owner: '',
            ownerUid: null,
            ownerName: '',
            notes: '',
            aiSummary: '',
            tags: [],
            unread: 0,
            unreadCount: 0,
            messages: [],
            history: [],
            tasks: [],
            suggestions: [],
            createdAt: Date.now()
        };
        const merged = Object.assign(base, overrides || {});
        const hasUnreadCount = Boolean(overrides && overrides.unreadCount != null);
        const hasUnread = Boolean(overrides && overrides.unread != null);
        if (hasUnreadCount && !hasUnread) {
            merged.unread = Math.max(0, Number(merged.unreadCount) || 0);
            merged.unreadCount = merged.unread;
        } else if (hasUnread && !hasUnreadCount) {
            merged.unread = Math.max(0, Number(merged.unread) || 0);
            merged.unreadCount = merged.unread;
        } else {
            merged.unread = Math.max(0, Number(merged.unread) || 0);
            merged.unreadCount = Math.max(0, Number(merged.unreadCount) || 0);
        }
        if (merged.ownerUid != null && String(merged.ownerUid).trim() !== '') {
            merged.ownerUid = String(merged.ownerUid).trim();
            merged.ownerName = String(merged.ownerName || merged.owner || '').trim();
        } else {
            merged.ownerUid = null;
            merged.ownerName = '';
        }
        if (typeof merged.notes === 'string') {
            merged.notes = normalizeLegacyDisplayText(merged.notes);
        }
        if (Array.isArray(merged.tasks)) {
            merged.tasks = merged.tasks.map((t) => {
                if (typeof t === 'string') return normalizeLegacyDisplayText(t);
                if (t && typeof t === 'object' && typeof t.text === 'string') {
                    return Object.assign({}, t, { text: normalizeLegacyDisplayText(t.text) });
                }
                return t;
            });
        }
        if (Array.isArray(merged.history)) {
            merged.history = merged.history.map((h) => {
                if (h && typeof h === 'object' && typeof h.text === 'string') {
                    return Object.assign({}, h, { text: normalizeLegacyDisplayText(h.text) });
                }
                return h;
            });
        }
        return merged;
    }

    // =================================================================
    // 3. REGISTROS DE DEMOSTRACIÓN (SOLO BAJO DEMANDA)
    // =================================================================
    function getDemoRecords() {
        const baseTime = Date.now();
        return [
            createRecord({
                id: 'demo-101',
                createdAt: baseTime + 1,
                title: 'Implementación CRM 15 usuarios',
                contact: 'Carlos Mendoza',
                company: 'Grupo Logístico Sur',
                role: 'Director de Operaciones',
                segment: 'prospecto',
                phone: '+52 999 123 4567',
                email: 'cmendoza@logistica.mx',
                channel: 'WhatsApp',
                stageKey: 'entrantes',
                value: 18500,
                score: 92,
                hot: true,
                owner: 'Admin',
                notes: 'Solicitó cotización para 15 asesores con integración de WhatsApp oficial.',
                aiSummary: 'Prospecto con alta intención de compra. Busca centralizar 15 agentes en WhatsApp oficial. Se recomienda enviar propuesta corporativa hoy.',
                tags: ['#Urgente', '#15Usuarios'],
                unread: 2,
                messages: [
                    { sender: 'client', text: 'Hola, vi su anuncio. ¿Tienen integración con WhatsApp oficial?', time: '10:55' },
                    { sender: 'bot', text: '¡Hola Carlos! 👋 Sí, conectamos WhatsApp Business API oficial. ¿Cuántos asesores necesitas conectar?', time: '10:56' },
                    { sender: 'client', text: '¿Tienen integración directa con WhatsApp oficial para 15 asesores?', time: '11:08' }
                ],
                history: [
                    { type: 'system', text: '✨ Prospecto creado automáticamente desde formulario web', time: '10:50' }
                ],
                tasks: ['Verificar disponibilidad de números', 'Enviar cotización formal'],
                suggestions: [
                    { label: 'Enviar info de integración', reply: '¡Hola Carlos! Sí, conectamos WhatsApp Business API oficial para tus 15 asesores en menos de 24 horas. ¿Te agendo una demo rápida?' },
                    { label: 'Pedir correo para cotizar', reply: 'Con gusto te comparto nuestra cotización para 15 usuarios con IA incluida. ¿A qué correo te la envío?' }
                ]
            }),
            createRecord({
                id: 'demo-102',
                createdAt: baseTime + 2,
                title: 'Automatización de mensajes',
                contact: 'Sofía Ramírez',
                company: 'Clínica Dental Nova',
                role: 'Administradora',
                segment: 'prospecto',
                phone: '+52 55 8765 4321',
                email: 'contacto@dentalnova.com',
                channel: 'Instagram',
                stageKey: 'entrantes',
                value: 12000,
                score: 68,
                hot: false,
                owner: 'Admin',
                notes: 'Preguntó por agenda automática de citas desde comentarios de Instagram.',
                aiSummary: 'Interés medio. Proviene de reel sobre agendamiento automático. Recomendar demo de agenda.',
                tags: ['#Salud'],
                unread: 1,
                messages: [
                    { sender: 'client', text: 'Hola, vi su reel sobre agendar citas automáticamente por DM.', time: '10:42' },
                    { sender: 'bot', text: '¡Hola Sofía! 🙌 Sí, nuestra IA puede agendar citas directo desde Instagram DM. ¿Te comparto el catálogo de planes?', time: '10:42' }
                ],
                history: [
                    { type: 'system', text: '✨ Prospecto capturado automáticamente desde comentario de Instagram', time: '10:40' }
                ],
                tasks: ['Enviar catálogo por DM'],
                suggestions: [
                    { label: 'Enviar catálogo', reply: '¡Hola Sofía! Te acabo de enviar el catálogo de planes y el enlace para agendar una demo rápida. ¿Te queda bien mañana a las 11:00?' }
                ]
            }),
            createRecord({
                id: 'demo-103',
                createdAt: baseTime + 3,
                title: 'Consulta Plan Anual',
                contact: 'Javier Torres',
                company: 'Studio Fitness',
                role: 'Dueño / Fundador',
                segment: 'prospecto',
                phone: '+52 33 4455 6677',
                email: 'jtorres@studiofit.mx',
                channel: 'TikTok',
                stageKey: 'entrantes',
                value: 18000,
                score: 45,
                hot: false,
                owner: 'Admin',
                notes: 'Vino de campaña en TikTok Ads. Aún comparando precios.',
                aiSummary: 'Prospecto frío. Está comparando precios. Enviar comparativa de valor vs competencia.',
                tags: ['#TikTokAds'],
                unread: 0,
                messages: [
                    { sender: 'client', text: '¿Cuál es el precio del plan anual en pesos mexicanos?', time: 'Ayer' }
                ],
                history: [
                    { type: 'system', text: '✨ Prospecto capturado desde TikTok Ads', time: 'Ayer' }
                ],
                tasks: ['Enviar comparativa de valor'],
                suggestions: [
                    { label: 'Enviar precios', reply: 'Hola Javier 👋 Nuestro plan anual es de $7,000 MXN con IA incluida y usuarios ilimitados. ¿Te comparto la comparativa contra Kommo y HubSpot?' }
                ]
            }),
            createRecord({
                id: 'demo-104',
                createdAt: baseTime + 4,
                title: 'Licencia Enterprise Ilimitada',
                contact: 'Elena Ríos',
                company: 'Inmobiliaria Horizonte',
                role: 'Gerente Comercial',
                segment: 'prospecto',
                phone: '+52 81 9988 7766',
                email: 'erios@horizonte.mx',
                channel: 'WhatsApp',
                stageKey: 'contacto',
                value: 36000,
                score: 89,
                hot: true,
                owner: 'Admin',
                notes: 'Tienen 40 asesores inmobiliarios. Les interesa nuestra tarifa plana sin cobro por usuario.',
                aiSummary: 'Cuenta Enterprise en fase de decisión. Alta intención. Tienen 40 asesores y buscan tarifa plana. Enviar link de pago hoy.',
                tags: ['#Enterprise', '#Inmobiliaria'],
                unread: 1,
                messages: [
                    { sender: 'client', text: 'Ya revisamos la cotización Enterprise, queremos activar hoy.', time: '09:15' },
                    { sender: 'agent', text: '¡Excelente noticia, Elena! En un momento te envío el link de pago y activamos la cuenta.', time: '09:16' }
                ],
                history: [
                    { type: 'system', text: '✨ Prospecto movido a Contacto Inicial (IA)', time: 'Ayer' }
                ],
                tasks: ['Enviar link de pago Stripe'],
                suggestions: [
                    { label: 'Enviar link de pago', reply: 'Elena, aquí está tu link de activación Enterprise: https://pay.crminteligente.com/enterprise — en cuanto se confirme, activamos tu cuenta con 40 usuarios.' },
                    { label: 'Programar onboarding', reply: '¿Te parece bien si agendamos el onboarding con tu equipo el lunes a las 10:00 AM?' }
                ]
            }),
            createRecord({
                id: 'demo-105',
                createdAt: baseTime + 5,
                title: 'Integración API y Bots',
                contact: 'Fernando Ruiz',
                company: 'TechStore MX',
                role: 'CTO',
                segment: 'prospecto',
                phone: '+52 55 2233 4455',
                email: 'fruiz@techstore.mx',
                channel: 'Messenger',
                stageKey: 'contacto',
                value: 18000,
                score: 74,
                hot: false,
                owner: 'Admin',
                notes: 'Necesita conectar su tienda en línea con respuestas de stock en tiempo real.',
                aiSummary: 'Prospecto técnico. Requiere integración API con su e-commerce. Buena oportunidad de mejora a plan Pro.',
                tags: ['#Ecommerce'],
                unread: 0,
                messages: [
                    { sender: 'client', text: 'Necesitamos conectar nuestra tienda online con respuestas en tiempo real.', time: '08:00' },
                    { sender: 'bot', text: '¡Hola Fernando! Podemos integrar tu e-commerce vía API. ¿Qué plataforma usan actualmente?', time: '08:01' }
                ],
                history: [
                    { type: 'system', text: '✨ Prospecto creado desde Messenger Ads', time: '07:55' }
                ],
                tasks: ['Solicitar documentación técnica'],
                suggestions: [
                    { label: 'Pedir detalles técnicos', reply: 'Hola Fernando, para preparar la integración necesito saber: ¿usan Shopify, WooCommerce o custom? ¿Cuántas SKUs manejan?' }
                ]
            }),
            createRecord({
                id: 'demo-106',
                createdAt: baseTime + 6,
                title: 'Migración desde Kommo',
                contact: 'Roberto Sánchez',
                company: 'Agencia Impulso',
                role: 'CEO & Fundador',
                segment: 'prospecto',
                phone: '+52 999 554 3322',
                email: 'roberto@agenciaimpulso.com',
                channel: 'WhatsApp',
                stageKey: 'propuesta',
                value: 42000,
                score: 95,
                hot: true,
                owner: 'Admin',
                notes: 'Pagaban demasiado por licencias individuales. Listos para migrar este viernes.',
                aiSummary: 'Prospecto VIP listo para cierre. Migración programada para el viernes. Preparar incorporación intensiva.',
                tags: ['#Migración', '#VIP'],
                unread: 0,
                messages: [
                    { sender: 'client', text: 'Ya firmamos, ¿cuándo migramos?', time: 'Ayer' }
                ],
                history: [
                    { type: 'system', text: '📄 Propuesta abierta por el cliente', time: 'Ayer' },
                    { type: 'system', text: '📩 Seguimiento automático enviado', time: 'Hace 3 horas' }
                ],
                tasks: ['Confirmar fecha de migración'],
                suggestions: [
                    { label: 'Enviar plan de migración', reply: 'Roberto, te comparto el plan de migración: viernes 9:00 AM hacemos el import completo y activamos los bots a las 2:00 PM. ¿Confirmas?' }
                ]
            }),
            createRecord({
                id: 'demo-107',
                createdAt: baseTime + 7,
                title: 'Suscripción Anual Tarifa Plana',
                contact: 'Valeria Cruz',
                company: 'Academia Digital',
                role: 'Coordinadora Académica',
                segment: 'prospecto',
                phone: '+52 442 112 2334',
                email: 'vcruz@academiadigital.edu',
                channel: 'Instagram',
                stageKey: 'propuesta',
                value: 20000,
                score: 71,
                hot: false,
                owner: 'Admin',
                notes: 'Revisando contrato con el área administrativa.',
                aiSummary: 'Propuesta enviada hace 2 días. Está en revisión interna. Sugerir recordatorio suave.',
                tags: ['#Educación'],
                unread: 0,
                messages: [
                    { sender: 'client', text: 'Estoy revisando el contrato con administración, te confirmo mañana.', time: 'Ayer' }
                ],
                history: [
                    { type: 'system', text: '📩 Propuesta enviada por correo', time: 'Hace 2 días' }
                ],
                tasks: ['Hacer seguimiento mañana'],
                suggestions: [
                    { label: 'Recordatorio suave', reply: 'Hola Valeria 👋 Solo paso a saludar. ¿Cómo va la revisión del contrato con administración? Quedo pendiente.' }
                ]
            }),
            createRecord({
                id: 'demo-108',
                createdAt: baseTime + 8,
                title: 'Plan Corporativo Anual',
                contact: 'Andrés Navarro',
                company: 'Constructora Alfa',
                role: 'Director General',
                segment: 'cliente',
                phone: '+52 999 887 6655',
                email: 'anavarro@constructoraalfa.mx',
                channel: 'WhatsApp',
                stageKey: 'ganado',
                value: 30000,
                score: 100,
                hot: true,
                owner: 'Admin',
                notes: 'Transferencia confirmada. Cuenta activada con usuarios ilimitados.',
                aiSummary: 'Cliente cerrado. Cuenta Enterprise activa con usuarios ilimitados. Programar check-in a los 30 días.',
                tags: ['#Pagado'],
                unread: 0,
                messages: [
                    { sender: 'client', text: 'Transferencia realizada ✅', time: 'Hoy 08:12' },
                    { sender: 'agent', text: '¡Confirmado, Andrés! Bienvenido a CRM Inteligente. En breve recibirás tus accesos.', time: 'Hoy 08:15' }
                ],
                history: [
                    { type: 'system', text: '🎉 Prospecto movido a Cierre Ganado', time: 'Hoy 08:20' },
                    { type: 'system', text: '💳 Pago confirmado por $30,000 MXN', time: 'Hoy 08:21' }
                ],
                tasks: ['Programar check-in 30 días'],
                suggestions: []
            })
        ];
    }

    // =================================================================
    // 3B. PLANTILLAS RÁPIDAS POR DEFECTO (FALLBACK INICIAL)
    // =================================================================
    const DEFAULT_TEMPLATES = [
        {
            id: 'tpl-saludo',
            title: 'Saludo inicial',
            shortcut: 'saludo',
            body: '¡Hola {{nombre}}! Gracias por escribirnos. ¿Cómo podemos ayudarte hoy en {{empresa}}?'
        },
        {
            id: 'tpl-agenda',
            title: 'Agendar videollamada',
            shortcut: 'agenda',
            body: '¡Hola {{nombre}}! Te comparto el enlace para agendar una videollamada de 15 minutos con nuestro equipo: https://calendly.com/crm-inteligente'
        },
        {
            id: 'tpl-seguimiento',
            title: 'Seguimiento rápido',
            shortcut: 'seguimiento',
            body: 'Hola {{nombre}}, ¿pudiste revisar la información que te compartimos para {{empresa}}? Quedo atento a cualquier duda.'
        }
    ];

    function normalizeTemplateShortcut(raw) {
        return String(raw || '')
            .trim()
            .replace(/^\/+/, '')
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-z0-9_-]+/g, '')
            .slice(0, 32);
    }

    function normalizeTemplatesList(rawList) {
        if (!Array.isArray(rawList)) return [];
        const seenIds = new Set();
        const out = [];
        rawList.forEach((item, idx) => {
            if (!item || typeof item !== 'object') return;
            const title = String(item.title || '').trim().slice(0, 80);
            const body = String(item.body || '').trim().slice(0, 2000);
            if (!title || !body) return;
            let shortcut = normalizeTemplateShortcut(item.shortcut || title);
            if (!shortcut) shortcut = `plantilla${idx + 1}`;
            let id = String(item.id || '').trim();
            if (!id || seenIds.has(id)) {
                id = `tpl-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`;
            }
            seenIds.add(id);
            out.push({ id, title, shortcut, body });
        });
        return out;
    }

    // =================================================================
    // 4. ESTADO EN MEMORIA Y REFERENCIAS FIRESTORE
    // =================================================================
    let workspaceId = null;
    let records = [];
    let stages = [];
    let settings = null;
    let templates = DEFAULT_TEMPLATES.map((t) => Object.assign({}, t));
    let rolesMap = normalizeRolesMap(null);
    let agentsState = null;
    let members = [];
    let ready = false;
    let initPromise = null;
    let unsubscribers = [];
    let seededDefaultStages = false;

    function getDB() {
        return window.firebaseDB || null;
    }

    function hasContext() {
        return Boolean(workspaceId && getDB());
    }

    function wsDoc() {
        return getDB().collection('workspaces').doc(workspaceId);
    }

    function leadsCol() {
        return wsDoc().collection('leads');
    }

    function stagesCol() {
        return wsDoc().collection('stages');
    }

    function settingsDoc() {
        return wsDoc().collection('settings').doc('main');
    }

    function templatesDoc() {
        return wsDoc().collection('settings').doc('templates');
    }

    function rolesDoc() {
        return wsDoc().collection('settings').doc('roles');
    }

    function agentsDoc() {
        return wsDoc().collection('agents').doc('main');
    }

    function membersCol() {
        return wsDoc().collection('members');
    }

    function presenceCol() {
        return wsDoc().collection('presence');
    }

    function getActiveUser() {
        return window.CRMUser || null;
    }

    function getActiveRole() {
        const user = getActiveUser();
        if (!user) return 'admin';
        if (workspaceId && user.uid && String(user.uid) === String(workspaceId)) {
            return 'admin';
        }
        const raw = typeof user.role === 'string' ? user.role.trim() : '';
        return raw || 'admin';
    }

    function isOwnerUser() {
        const user = getActiveUser();
        const ws = (user && user.workspaceId) || workspaceId;
        return Boolean(user && user.uid && ws && String(user.uid) === String(ws));
    }

    function isAdminUser() {
        return isOwnerUser() || getActiveRole() === 'admin';
    }

    function checkUserPermission(permKey) {
        if (!permKey) return false;
        if (isOwnerUser() || getActiveRole() === 'admin') return true;
        const roleId = getActiveRole();
        const roleObj = rolesMap[roleId] || rolesMap.asesor || DEFAULT_ROLES.asesor;
        return Boolean(roleObj && roleObj.permissions && roleObj.permissions[permKey]);
    }

    const PAGE_PERMISSION_RULES = {
        dashboard: ['view_dashboard'],
        pipeline: ['view_leads', 'create_leads', 'delete_leads'],
        contacts: ['view_leads', 'create_leads', 'delete_leads'],
        chats: ['reply_chats', 'use_chat_ai', 'toggle_bot_lead'],
        'ai-agents': ['manage_bots', 'manage_phase0', 'manage_knowledge'],
        settings: [] // Ajustes (🎨 Apariencia) es accesible para todos; las secciones de equipo exigen manage_team dentro de settings.js
    };

    const PAGE_ORDER = [
        { key: 'dashboard', url: 'dashboard.html' },
        { key: 'pipeline', url: 'pipeline.html' },
        { key: 'chats', url: 'chats.html' },
        { key: 'contacts', url: 'contacts.html' },
        { key: 'ai-agents', url: 'ai-agents.html' },
        { key: 'settings', url: 'settings.html' }
    ];

    function canAccessPageKey(pageKey) {
        if (isOwnerUser() || getActiveRole() === 'admin') return true;
        const requiredAny = PAGE_PERMISSION_RULES[pageKey];
        if (!requiredAny || requiredAny.length === 0) return true;
        return requiredAny.some((perm) => checkUserPermission(perm));
    }

    function getFirstAllowedPageUrl() {
        for (let i = 0; i < PAGE_ORDER.length; i += 1) {
            if (canAccessPageKey(PAGE_ORDER[i].key)) {
                return PAGE_ORDER[i].url;
            }
        }
        return 'index.html';
    }

    function dispatchUpdated() {
        window.dispatchEvent(new CustomEvent('crm:updated'));
    }

    async function commitBatches(operations) {
        const db = getDB();
        if (!db || !operations.length) return;
        const CHUNK_SIZE = 450;
        for (let i = 0; i < operations.length; i += CHUNK_SIZE) {
            const batch = db.batch();
            const chunk = operations.slice(i, i + CHUNK_SIZE);
            chunk.forEach((apply) => apply(batch));
            await batch.commit();
        }
    }

    function seedDefaultStagesInFirestore() {
        const ops = DEFAULT_STAGES.map((stage) => (batch) => {
            batch.set(stagesCol().doc(stage.key), cleanForFirestore(stage));
        });
        return commitBatches(ops).catch((err) => {
            console.error('[CRMStore] Error creando etapas por defecto:', err);
        });
    }

    // =================================================================
    // 5. CICLO DE VIDA (INIT / DESTROY)
    // =================================================================
    function destroy() {
        unsubscribers.forEach((unsub) => {
            try { unsub(); } catch (e) { /* ignore */ }
        });
        unsubscribers = [];
        workspaceId = null;
        records = [];
        stages = [];
        settings = null;
        templates = DEFAULT_TEMPLATES.map((t) => Object.assign({}, t));
        rolesMap = normalizeRolesMap(null);
        agentsState = null;
        members = [];
        ready = false;
        initPromise = null;
        seededDefaultStages = false;
    }

    function init(wsId) {
        if (!wsId) {
            return Promise.reject(new Error('workspaceId requerido para iniciar CRMStore.'));
        }
        const db = getDB();
        if (!db) {
            return Promise.reject(new Error('window.firebaseDB no está disponible.'));
        }
        if (workspaceId === wsId && initPromise) {
            return initPromise;
        }
        if (workspaceId && workspaceId !== wsId) {
            destroy();
        }

        workspaceId = wsId;
        ready = false;
        records = [];
        stages = [];
        settings = null;
        templates = DEFAULT_TEMPLATES.map((t) => Object.assign({}, t));
        rolesMap = normalizeRolesMap(null);
        agentsState = null;
        members = [];
        seededDefaultStages = false;

        let pendingInitial = 5;
        let resolveInit;
        initPromise = new Promise((resolve) => {
            resolveInit = resolve;
        });

        const markOneLoaded = () => {
            if (pendingInitial <= 0) return;
            pendingInitial -= 1;
            if (pendingInitial === 0) {
                ready = true;
                window.dispatchEvent(new CustomEvent('crm:ready'));
                dispatchUpdated();
                resolveInit(true);
            }
        };

        function playHandoffAlertSound() {
            try {
                const AudioCtx = window.AudioContext || window.webkitAudioContext;
                if (!AudioCtx) return;
                const ctx = new AudioCtx();
                if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
                    ctx.resume().catch(() => {});
                }
                const now = ctx.currentTime;
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = 'sine';
                osc.frequency.setValueAtTime(587.33, now);
                osc.frequency.exponentialRampToValueAtTime(880, now + 0.14);

                gain.gain.setValueAtTime(0.0001, now);
                gain.gain.exponentialRampToValueAtTime(0.07, now + 0.03);
                gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.34);

                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.start(now);
                osc.stop(now + 0.36);
                setTimeout(() => {
                    try { ctx.close(); } catch (e) { /* ignore */ }
                }, 500);
            } catch (err) {
                // Silencioso si el navegador bloquea autoplay de audio
            }
        }

        function ensureHandoffToastStyles() {
            if (typeof document === 'undefined' || document.getElementById('crmstore-handoff-toast-styles')) return;
            const style = document.createElement('style');
            style.id = 'crmstore-handoff-toast-styles';
            style.textContent = `
                .crmstore-handoff-toast {
                    pointer-events: auto;
                    display: flex;
                    align-items: center;
                    justify-content: space-between;
                    gap: 10px;
                    padding: 11px 14px;
                    border-radius: 12px;
                    font-size: 0.83rem;
                    font-weight: 600;
                    font-family: 'Plus Jakarta Sans', sans-serif;
                    background: var(--surface-elevated, var(--bg-card, #ffffff));
                    color: var(--text-main, #1C1917);
                    border: 1px solid var(--border-default, var(--border, #D6D0C6));
                    border-left: 4px solid #F59E0B;
                    box-shadow: var(--shadow-lg, 0 20px 44px rgba(28, 25, 23, 0.16));
                    max-width: min(380px, calc(100vw - 32px));
                    line-height: 1.35;
                    cursor: pointer;
                    animation: crmHandoffToastIn 200ms cubic-bezier(0.16, 1, 0.3, 1);
                }
                .crmstore-handoff-toast-text {
                    flex: 1;
                    min-width: 0;
                }
                .crmstore-handoff-toast-btn {
                    flex-shrink: 0;
                    padding: 5px 10px;
                    border-radius: 8px;
                    border: 1px solid var(--border-default, var(--border, #D6D0C6));
                    background: var(--brand-dark, #1C1917);
                    color: var(--btn-primary-text, #ffffff);
                    font-size: 0.75rem;
                    font-weight: 700;
                    font-family: inherit;
                    text-decoration: none;
                    white-space: nowrap;
                    cursor: pointer;
                }
                .crmstore-handoff-toast-btn:hover {
                    opacity: 0.9;
                }
                .crmstore-handoff-toast-close {
                    flex-shrink: 0;
                    background: transparent;
                    border: none;
                    color: var(--text-muted, #78716C);
                    font-size: 0.85rem;
                    cursor: pointer;
                    padding: 2px 4px;
                    line-height: 1;
                }
                .crmstore-handoff-toast.is-leaving {
                    opacity: 0;
                    transform: translateY(-6px);
                    transition: opacity 160ms ease-in, transform 160ms ease-in;
                }
                @keyframes crmHandoffToastIn {
                    from { transform: translateY(-10px) scale(0.98); opacity: 0; }
                    to   { transform: translateY(0) scale(1);        opacity: 1; }
                }
            `;
            document.head.appendChild(style);
        }

        function showHandoffAlertToast(lead) {
            if (typeof document === 'undefined' || !lead) return;
            ensureHandoffToastStyles();

            let container = document.getElementById('crmui-toast-container');
            if (!container) {
                container = document.createElement('div');
                container.id = 'crmui-toast-container';
                container.className = 'crmui-toast-container';
                container.style.cssText = 'position:fixed;top:16px;right:20px;z-index:10000;display:flex;flex-direction:column;align-items:flex-end;gap:8px;pointer-events:none;max-width:min(380px,calc(100vw - 32px));';
                container.setAttribute('aria-live', 'polite');
                document.body.appendChild(container);
            }

            const contactName = (lead.contact && String(lead.contact).trim()) || 'Un prospecto';
            const targetUrl = `chats.html?leadId=${encodeURIComponent(String(lead.id))}`;

            const toastEl = document.createElement('div');
            toastEl.className = 'crmstore-handoff-toast';
            toastEl.setAttribute('role', 'alert');

            const textEl = document.createElement('span');
            textEl.className = 'crmstore-handoff-toast-text';
            textEl.textContent = `🤝 ${contactName} solicita asesor`;

            const actionLink = document.createElement('a');
            actionLink.className = 'crmstore-handoff-toast-btn';
            actionLink.href = targetUrl;
            actionLink.textContent = 'Abrir chat';
            actionLink.addEventListener('click', (e) => e.stopPropagation());

            const closeBtn = document.createElement('button');
            closeBtn.type = 'button';
            closeBtn.className = 'crmstore-handoff-toast-close';
            closeBtn.setAttribute('aria-label', 'Cerrar notificación');
            closeBtn.textContent = '✕';

            const dismiss = () => {
                if (!toastEl.parentNode) return;
                toastEl.classList.add('is-leaving');
                setTimeout(() => toastEl.remove(), 180);
            };

            closeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                dismiss();
            });

            toastEl.addEventListener('click', () => {
                window.location.href = targetUrl;
            });

            toastEl.append(textEl, actionLink, closeBtn);
            container.appendChild(toastEl);

            setTimeout(dismiss, 8000);
        }

        let leadsLoaded = false;
        let knownPendingHandoffIds = new Set();
        const unsubLeads = leadsCol().onSnapshot(
            (snap) => {
                records = snap.docs
                    .map((doc) => {
                        const data = doc.data() || {};
                        return createRecord(Object.assign({}, data, {
                            id: data.id != null && data.id !== '' ? data.id : doc.id
                        }));
                    })
                    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

                const nextPendingIds = new Set();
                const newlyPendingLeads = [];
                records.forEach((rec) => {
                    if (rec && rec.handoffStatus === 'pending') {
                        const idKey = String(rec.id);
                        nextPendingIds.add(idKey);
                        if (leadsLoaded && !knownPendingHandoffIds.has(idKey)) {
                            newlyPendingLeads.push(rec);
                        }
                    }
                });
                knownPendingHandoffIds = nextPendingIds;

                if (!leadsLoaded) {
                    leadsLoaded = true;
                    markOneLoaded();
                } else {
                    if (newlyPendingLeads.length > 0) {
                        playHandoffAlertSound();
                        newlyPendingLeads.forEach((lead) => showHandoffAlertToast(lead));
                    }
                    dispatchUpdated();
                }
            },
            (err) => {
                console.error('[CRMStore] Error escuchando leads:', err);
                if (!leadsLoaded) {
                    leadsLoaded = true;
                    markOneLoaded();
                }
            }
        );

        let stagesLoaded = false;
        const unsubStages = stagesCol().onSnapshot(
            (snap) => {
                if (snap.empty) {
                    stages = DEFAULT_STAGES.map((s) => Object.assign({}, s));
                    if (!seededDefaultStages) {
                        seededDefaultStages = true;
                        seedDefaultStagesInFirestore();
                    }
                } else {
                    stages = snap.docs
                        .map((doc) => {
                            const data = doc.data() || {};
                            return Object.assign({ key: doc.id }, data, {
                                title: normalizeLegacyStageTitle(data.title)
                            });
                        })
                        .sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
                }

                if (!stagesLoaded) {
                    stagesLoaded = true;
                    markOneLoaded();
                } else {
                    dispatchUpdated();
                }
            },
            (err) => {
                console.error('[CRMStore] Error escuchando stages:', err);
                stages = DEFAULT_STAGES.map((s) => Object.assign({}, s));
                if (!stagesLoaded) {
                    stagesLoaded = true;
                    markOneLoaded();
                }
            }
        );

        let settingsLoaded = false;
        const unsubSettings = settingsDoc().onSnapshot(
            (doc) => {
                settings = doc.exists ? doc.data() : null;
                window.dispatchEvent(new CustomEvent('crm:settings-updated'));
                if (!settingsLoaded) {
                    settingsLoaded = true;
                    markOneLoaded();
                } else {
                    dispatchUpdated();
                }
            },
            (err) => {
                console.error('[CRMStore] Error escuchando settings:', err);
                if (!settingsLoaded) {
                    settingsLoaded = true;
                    markOneLoaded();
                }
            }
        );

        let agentsLoaded = false;
        const unsubAgents = agentsDoc().onSnapshot(
            (doc) => {
                agentsState = doc.exists ? doc.data() : null;
                window.dispatchEvent(new CustomEvent('crm:agents-updated'));
                if (!agentsLoaded) {
                    agentsLoaded = true;
                    markOneLoaded();
                } else {
                    dispatchUpdated();
                }
            },
            (err) => {
                console.error('[CRMStore] Error escuchando agents:', err);
                if (!agentsLoaded) {
                    agentsLoaded = true;
                    markOneLoaded();
                }
            }
        );

        let rolesLoaded = false;
        const unsubRoles = rolesDoc().onSnapshot(
            (doc) => {
                rolesMap = normalizeRolesMap(doc.exists ? doc.data() : null);
                window.dispatchEvent(new CustomEvent('crm:roles-updated'));
                if (!rolesLoaded) {
                    rolesLoaded = true;
                    markOneLoaded();
                } else {
                    dispatchUpdated();
                }
            },
            (err) => {
                console.warn('[CRMStore] Error escuchando roles del workspace:', err);
                rolesMap = normalizeRolesMap(null);
                if (!rolesLoaded) {
                    rolesLoaded = true;
                    markOneLoaded();
                }
            }
        );

        const unsubMembers = membersCol().onSnapshot(
            (snap) => {
                members = snap.docs
                    .map((doc) => Object.assign({ uid: doc.id }, doc.data()))
                    .sort((a, b) => {
                        if (a.uid === workspaceId) return -1;
                        if (b.uid === workspaceId) return 1;
                        if (a.role !== b.role) return a.role === 'admin' ? -1 : 1;
                        return String(a.name || '').localeCompare(String(b.name || ''));
                    });
                window.dispatchEvent(new CustomEvent('crm:members-updated'));
            },
            (err) => {
                console.warn('[CRMStore] Error escuchando miembros del workspace:', err);
            }
        );

        const unsubTemplates = templatesDoc().onSnapshot(
            (doc) => {
                if (doc.exists) {
                    const data = doc.data() || {};
                    templates = normalizeTemplatesList(data.items);
                } else {
                    templates = DEFAULT_TEMPLATES.map((t) => Object.assign({}, t));
                }
                window.dispatchEvent(new CustomEvent('crm:templates-updated'));
            },
            (err) => {
                console.warn('[CRMStore] Error escuchando plantillas rápidas:', err);
            }
        );

        unsubscribers = [unsubLeads, unsubStages, unsubSettings, unsubAgents, unsubRoles, unsubMembers, unsubTemplates];
        return initPromise;
    }

    // =================================================================
    // 6. API PÚBLICA
    // =================================================================
    const CRMStore = {
        init,
        destroy,

        isReady() {
            return ready;
        },

        getWorkspaceId() {
            return workspaceId;
        },

        getCurrentUser() {
            return getActiveUser();
        },

        getUserRole() {
            return getActiveRole();
        },

        isAdmin() {
            return isAdminUser();
        },

        isOwner() {
            return isOwnerUser();
        },

        hasPermission(permKey) {
            return checkUserPermission(permKey);
        },

        canAccessPage(pageKey) {
            return canAccessPageKey(pageKey);
        },

        getFirstAllowedPage() {
            return getFirstAllowedPageUrl();
        },

        getPermissionDefinitions() {
            return PERMISSION_GROUPS.map((grp) => ({
                id: grp.id,
                label: grp.label,
                permissions: grp.permissions.map((p) => Object.assign({}, p))
            }));
        },

        getRoles() {
            const list = Object.values(rolesMap).map(cloneRole);
            return list.sort((a, b) => {
                if (a.id === 'admin') return -1;
                if (b.id === 'admin') return 1;
                if (a.id === 'asesor') return -1;
                if (b.id === 'asesor') return 1;
                return String(a.name || '').localeCompare(String(b.name || ''));
            });
        },

        getRoleById(roleId) {
            const key = String(roleId || '').trim();
            if (!key || !rolesMap[key]) return null;
            return cloneRole(rolesMap[key]);
        },

        saveRoles(nextRoles) {
            if (!isAdminUser()) {
                return Promise.reject(new Error('Solo un administrador puede modificar los roles.'));
            }
            const normalized = normalizeRolesMap(nextRoles);
            rolesMap = normalized;
            window.dispatchEvent(new CustomEvent('crm:roles-updated'));
            dispatchUpdated();

            if (!hasContext()) return Promise.resolve(this.getRoles());
            const payload = cleanForFirestore({
                roles: normalized,
                updatedAt: Date.now()
            });
            return rolesDoc()
                .set(payload)
                .then(() => this.getRoles())
                .catch((err) => {
                    console.error('[CRMStore] Error guardando roles:', err);
                    throw err;
                });
        },

        saveRole(roleInput) {
            if (!isAdminUser()) {
                return Promise.reject(new Error('Solo un administrador puede crear o editar roles.'));
            }
            const name = String((roleInput && roleInput.name) || '').trim();
            if (!name) {
                return Promise.reject(new Error('El nombre del rol es obligatorio.'));
            }
            let roleId = roleInput && roleInput.id ? String(roleInput.id).trim() : '';
            if (roleId === 'admin') {
                return Promise.reject(new Error('El rol Administrador está protegido y no se puede modificar.'));
            }
            if (!roleId) {
                const baseSlug = slugify(name).replace(/[^a-z0-9_-]/g, '') || 'rol';
                roleId = baseSlug;
                let suffix = 2;
                while (rolesMap[roleId]) {
                    roleId = `${baseSlug}-${suffix}`;
                    suffix += 1;
                }
            }

            const perms = {};
            ALL_PERMISSION_KEYS.forEach((pKey) => {
                perms[pKey] = Boolean(roleInput.permissions && roleInput.permissions[pKey]);
            });

            const nextMap = Object.assign({}, rolesMap, {
                [roleId]: {
                    id: roleId,
                    name,
                    protected: false,
                    isSystem: roleId === 'asesor',
                    permissions: perms
                }
            });

            return this.saveRoles(nextMap).then(() => this.getRoleById(roleId));
        },

        deleteRole(roleId) {
            if (!isAdminUser()) {
                return Promise.reject(new Error('Solo un administrador puede eliminar roles.'));
            }
            const key = String(roleId || '').trim();
            if (!key || key === 'admin') {
                return Promise.reject(new Error('El rol Administrador no se puede eliminar.'));
            }
            if (key === 'asesor') {
                return Promise.reject(new Error('El rol predeterminado Asesor no se puede eliminar (puedes editar sus permisos).'));
            }
            if (!rolesMap[key]) {
                return Promise.resolve(false);
            }
            const nextMap = Object.assign({}, rolesMap);
            delete nextMap[key];
            return this.saveRoles(nextMap).then(() => true);
        },

        async updateMemberRole(memberUid, newRoleId) {
            if (!isAdminUser()) {
                throw new Error('Solo un administrador puede cambiar el rol de un integrante.');
            }
            if (!hasContext()) {
                throw new Error('No hay un workspace activo.');
            }
            const uid = String(memberUid || '').trim();
            const roleId = String(newRoleId || '').trim();
            if (!uid || !roleId || !rolesMap[roleId]) {
                throw new Error('Integrante o rol inválido.');
            }
            if (uid === String(workspaceId)) {
                throw new Error('No se puede cambiar el rol del dueño del espacio de trabajo.');
            }

            const db = getDB();
            const ts = window.firebase && window.firebase.firestore
                ? window.firebase.firestore.FieldValue.serverTimestamp()
                : Date.now();

            await db.collection('users').doc(uid).set({
                role: roleId,
                updatedAt: ts
            }, { merge: true });

            await membersCol().doc(uid).set({
                uid,
                role: roleId,
                updatedAt: ts
            }, { merge: true });

            return true;
        },

        async removeMember(targetUid) {
            const isStrictAdmin = isAdminUser();
            if (!isStrictAdmin && !checkUserPermission('manage_team')) {
                throw new Error('Solo un administrador puede revocar el acceso de un integrante.');
            }
            if (!hasContext()) {
                throw new Error('No hay un workspace activo.');
            }
            const uid = String(targetUid || '').trim();
            if (!uid) {
                throw new Error('Integrante inválido.');
            }
            const activeUser = getActiveUser();
            const selfUid = String(
                (activeUser && activeUser.uid)
                || (window.CRMUser && window.CRMUser.uid)
                || (window.firebaseAuth && window.firebaseAuth.currentUser && window.firebaseAuth.currentUser.uid)
                || ''
            ).trim();
            if (selfUid && uid === selfUid) {
                throw new Error('No puedes revocar tu propio acceso.');
            }
            if (uid === String(workspaceId)) {
                throw new Error('No se puede revocar el acceso del dueño del espacio de trabajo.');
            }

            const targetMember = members.find((m) => m && String(m.uid) === uid) || null;
            if (!isStrictAdmin && targetMember && String(targetMember.role || '').trim() === 'admin') {
                throw new Error('Solo un administrador puede revocar el acceso de otro administrador.');
            }

            await membersCol().doc(uid).delete();

            members = members.filter((m) => !m || String(m.uid) !== uid);
            window.dispatchEvent(new CustomEvent('crm:members-updated'));
            dispatchUpdated();

            return true;
        },

        getMembers() {
            return members.map((m) => Object.assign({}, m));
        },

        // --- Lectura síncrona desde caché ---------------------------
        getRecords() {
            return records.slice();
        },

        getRecordById(id) {
            const cleanId = normalizeId(id);
            return records.find((r) => String(r.id) === cleanId) || null;
        },

        getStages() {
            return stages.map((s) => Object.assign({}, s));
        },

        getStageTitle(key) {
            const stage = stages.find((s) => s.key === key);
            return stage ? stage.title : key;
        },

        getStageByKey(key) {
            const stage = stages.find((s) => s.key === key);
            return stage ? Object.assign({}, stage) : null;
        },

        getSettings() {
            return settings ? JSON.parse(JSON.stringify(settings)) : null;
        },

        getAgentsState() {
            if (!agentsState) return null;
            const copy = JSON.parse(JSON.stringify(agentsState));
            copy.personality = normalizeAgentPersonality(copy.personality);
            return copy;
        },

        // --- Responsable del lead (compatibilidad hacia atrás) ------
        getLeadOwnerLabel(record) {
            if (!record || !record.ownerUid) return 'Sin asignar';
            const uid = String(record.ownerUid).trim();
            if (!uid) return 'Sin asignar';
            if (record.ownerName && String(record.ownerName).trim()) {
                return String(record.ownerName).trim();
            }
            const member = members.find((m) => String(m.uid) === uid);
            if (member) {
                return String(member.name || member.email || 'Sin asignar').trim() || 'Sin asignar';
            }
            return 'Sin asignar';
        },

        assignLeadOwner(id, ownerUid, ownerName) {
            const cleanId = normalizeId(id);
            const rec = records.find((r) => String(r.id) === cleanId);
            if (!rec) return null;

            const nextUid = ownerUid != null && String(ownerUid).trim() !== ''
                ? String(ownerUid).trim()
                : null;
            let nextName = '';
            if (nextUid) {
                const providedName = ownerName != null ? String(ownerName).trim() : '';
                if (providedName) {
                    nextName = providedName;
                } else {
                    const member = members.find((m) => String(m.uid) === nextUid);
                    nextName = member
                        ? String(member.name || member.email || '').trim()
                        : '';
                }
            }

            const prevUid = rec.ownerUid ? String(rec.ownerUid) : null;
            if (prevUid === nextUid && (rec.ownerName || '') === nextName) {
                return rec;
            }

            const { authorUid, authorName } = getCurrentAuthorInfo();
            const historyEntry = {
                id: `hist-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                type: 'system',
                text: nextUid
                    ? `👤 Responsable asignado: ${nextName || nextUid}`
                    : '👤 Responsable cambiado a Sin asignar',
                time: nowHHMM(),
                createdAt: Date.now(),
                authorUid,
                authorName
            };

            rec.ownerUid = nextUid;
            rec.ownerName = nextName;
            rec.owner = nextName;
            if (!Array.isArray(rec.history)) rec.history = [];
            rec.history.push(historyEntry);

            dispatchUpdated();

            if (hasContext()) {
                const FV = getFieldValue();
                const payload = cleanForFirestore({
                    ownerUid: nextUid,
                    ownerName: nextName,
                    owner: nextName,
                    history: FV ? FV.arrayUnion(cleanForFirestore(historyEntry)) : cleanForFirestore(rec.history)
                });
                leadsCol()
                    .doc(String(rec.id))
                    .update(payload)
                    .catch((err) => {
                        if (err && err.code === 'not-found') {
                            return leadsCol().doc(String(rec.id)).set(cleanForFirestore(rec), { merge: true });
                        }
                        console.error('[CRMStore] Error asignando responsable:', err);
                    });
            }
            return rec;
        },

        // --- Marcar chat como leído ---------------------------------
        markChatRead(id) {
            const existing = this.getRecordById(id);
            if (!existing) return null;
            const currentUnread = Number(existing.unread) || 0;
            const currentUnreadCount = Number(existing.unreadCount) || 0;
            if (currentUnread === 0 && currentUnreadCount === 0) return existing;
            return this.updateRecord(id, { unread: 0, unreadCount: 0 });
        },

        // --- Mover de etapa (actualización parcial y atómica) -------
        moveLeadStage(id, newStageKey) {
            const cleanId = normalizeId(id);
            const targetStage = stages.find((s) => s.key === newStageKey);
            if (!targetStage) return null;

            const rec = records.find((r) => String(r.id) === cleanId);
            if (!rec) return null;
            if (rec.stageKey === newStageKey) return rec;

            const oldTitle = this.getStageTitle(rec.stageKey);
            rec.stageKey = newStageKey;
            rec.segment = newStageKey === 'ganado' ? 'cliente' : 'prospecto';

            if (newStageKey === 'ganado') {
                rec.score = 100;
                rec.hot = true;
                if (!Array.isArray(rec.tags)) rec.tags = [];
                if (!rec.tags.includes('#Pagado')) rec.tags.push('#Pagado');
            }

            let autoAssigned = null;
            if (!rec.ownerUid || String(rec.ownerUid).trim() === '') {
                autoAssigned = resolveAutoAssignee(newStageKey);
                if (autoAssigned) {
                    rec.ownerUid = autoAssigned.ownerUid;
                    rec.ownerName = autoAssigned.ownerName;
                    rec.owner = autoAssigned.ownerName;
                }
            }

            const { authorUid, authorName } = getCurrentAuthorInfo();
            const historyEntry = {
                id: `hist-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                type: 'system',
                text: autoAssigned
                    ? `🔄 Movido de "${oldTitle}" a "${targetStage.title}" · Asignado automáticamente a ${autoAssigned.ownerName}`
                    : `🔄 Movido de "${oldTitle}" a "${targetStage.title}"`,
                time: nowHHMM(),
                createdAt: Date.now(),
                authorUid,
                authorName
            };
            if (!Array.isArray(rec.history)) rec.history = [];
            rec.history.push(historyEntry);

            dispatchUpdated();

            if (hasContext()) {
                const FV = getFieldValue();
                const updatePayload = {
                    stageKey: newStageKey,
                    segment: rec.segment,
                    history: FV ? FV.arrayUnion(cleanForFirestore(historyEntry)) : cleanForFirestore(rec.history)
                };
                if (newStageKey === 'ganado') {
                    updatePayload.score = 100;
                    updatePayload.hot = true;
                    updatePayload.tags = FV ? FV.arrayUnion('#Pagado') : cleanForFirestore(rec.tags);
                }
                if (autoAssigned) {
                    updatePayload.ownerUid = autoAssigned.ownerUid;
                    updatePayload.ownerName = autoAssigned.ownerName;
                    updatePayload.owner = autoAssigned.ownerName;
                }
                leadsCol()
                    .doc(String(rec.id))
                    .update(cleanForFirestore(updatePayload))
                    .catch((err) => {
                        if (err && err.code === 'not-found') {
                            return leadsCol().doc(String(rec.id)).set(cleanForFirestore(rec), { merge: true });
                        }
                        console.error('[CRMStore] Error moviendo etapa:', err);
                    });
            }
            return rec;
        },

        // --- Actualizar campos (actualización parcial / atómica) ----
        updateRecord(id, patch) {
            const cleanId = normalizeId(id);
            const idx = records.findIndex((r) => String(r.id) === cleanId);
            if (idx === -1) return null;

            const prevSnapshot = records[idx];
            let firestorePatch = null;

            if (typeof patch === 'function') {
                const prevClone = JSON.parse(JSON.stringify(prevSnapshot));
                const draft = JSON.parse(JSON.stringify(prevSnapshot));
                const result = patch(draft);
                const nextRec = result || draft;
                records[idx] = nextRec;

                const diff = {};
                const FV = getFieldValue();
                const arrayUnionKeys = new Set(['messages', 'history', 'tasks', 'tags']);
                const allKeys = new Set([...Object.keys(prevClone), ...Object.keys(nextRec)]);

                allKeys.forEach((key) => {
                    const prevVal = prevClone[key];
                    const nextVal = nextRec[key];
                    if (nextVal === undefined) return;
                    if (JSON.stringify(prevVal) === JSON.stringify(nextVal)) return;

                    if (
                        FV
                        && arrayUnionKeys.has(key)
                        && Array.isArray(prevVal)
                        && Array.isArray(nextVal)
                        && nextVal.length > prevVal.length
                        && prevVal.every((item, i) => JSON.stringify(item) === JSON.stringify(nextVal[i]))
                    ) {
                        const appended = nextVal.slice(prevVal.length).map((item) => cleanForFirestore(item));
                        diff[key] = FV.arrayUnion(...appended);
                    } else {
                        diff[key] = cleanForFirestore(nextVal);
                    }
                });
                firestorePatch = diff;
            } else if (patch && typeof patch === 'object') {
                const cleanPatch = cleanForFirestore(patch);
                records[idx] = Object.assign({}, prevSnapshot, patch);
                firestorePatch = cleanPatch;
            }

            const updated = records[idx];
            dispatchUpdated();

            if (hasContext() && firestorePatch && Object.keys(firestorePatch).length > 0) {
                leadsCol()
                    .doc(String(updated.id))
                    .update(firestorePatch)
                    .catch((err) => {
                        if (err && err.code === 'not-found') {
                            return leadsCol().doc(String(updated.id)).set(cleanForFirestore(updated), { merge: true });
                        }
                        console.error('[CRMStore] Error actualizando lead:', err);
                    });
            }
            return updated;
        },

        // --- Mensajes de chat (atómico con arrayUnion) --------------
        addMessage(id, sender, text, meta) {
            const cleanId = normalizeId(id);
            const rec = records.find((r) => String(r.id) === cleanId);
            if (!rec) return null;

            const { authorUid, authorName } = getCurrentAuthorInfo();
            const msg = {
                id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                sender,
                text,
                time: nowHHMM(),
                createdAt: Date.now()
            };
            if (sender === 'agent') {
                const resolvedName = (meta && (meta.authorName || meta.senderName))
                    || authorName
                    || 'Asesor';
                const resolvedUid = (meta && meta.authorUid) || authorUid;
                msg.senderName = resolvedName;
                msg.authorName = resolvedName;
                msg.authorUid = resolvedUid;
                msg.senderRole = (meta && meta.senderRole) || getActiveRole();
            } else if (sender === 'bot') {
                const botName = (meta && meta.senderName) || 'Bot IA';
                msg.senderName = botName;
                msg.authorName = botName;
                msg.authorUid = null;
                msg.senderRole = 'bot';
            }

            if (!Array.isArray(rec.messages)) rec.messages = [];
            rec.messages.push(msg);
            if (sender === 'client') {
                rec.unread = (Number(rec.unread) || 0) + 1;
                rec.unreadCount = (Number(rec.unreadCount) || 0) + 1;
            } else if (sender === 'agent') {
                rec.unread = 0;
                rec.unreadCount = 0;
            }

            dispatchUpdated();

            if (hasContext()) {
                const FV = getFieldValue();
                const updatePayload = {
                    messages: FV ? FV.arrayUnion(cleanForFirestore(msg)) : cleanForFirestore(rec.messages)
                };
                if (sender === 'client') {
                    updatePayload.unread = FV ? FV.increment(1) : rec.unread;
                    updatePayload.unreadCount = FV ? FV.increment(1) : rec.unreadCount;
                } else if (sender === 'agent') {
                    updatePayload.unread = 0;
                    updatePayload.unreadCount = 0;
                }
                leadsCol()
                    .doc(String(rec.id))
                    .update(cleanForFirestore(updatePayload))
                    .catch((err) => {
                        if (err && err.code === 'not-found') {
                            return leadsCol().doc(String(rec.id)).set(cleanForFirestore(rec), { merge: true });
                        }
                        console.error('[CRMStore] Error guardando mensaje:', err);
                    });
            }
            return rec;
        },

        // --- Notas internas (atómico con arrayUnion) ----------------
        addNote(id, text) {
            const cleanText = String(text || '').trim();
            if (!cleanText) return null;
            const cleanId = normalizeId(id);
            const rec = records.find((r) => String(r.id) === cleanId);
            if (!rec) return null;

            const { authorUid, authorName } = getCurrentAuthorInfo();
            const noteEntry = {
                id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                type: 'note',
                text: cleanText,
                time: nowHHMM(),
                createdAt: Date.now(),
                authorUid,
                authorName
            };

            if (!Array.isArray(rec.history)) rec.history = [];
            rec.history.push(noteEntry);
            dispatchUpdated();

            if (hasContext()) {
                const FV = getFieldValue();
                const updatePayload = {
                    history: FV ? FV.arrayUnion(cleanForFirestore(noteEntry)) : cleanForFirestore(rec.history)
                };
                leadsCol()
                    .doc(String(rec.id))
                    .update(cleanForFirestore(updatePayload))
                    .catch((err) => {
                        if (err && err.code === 'not-found') {
                            return leadsCol().doc(String(rec.id)).set(cleanForFirestore(rec), { merge: true });
                        }
                        console.error('[CRMStore] Error guardando nota:', err);
                    });
            }
            return rec;
        },

        // --- Tareas de seguimiento ----------------------------------
        getTasksForLead(id) {
            const rec = this.getRecordById(id);
            if (!rec || !Array.isArray(rec.tasks)) return [];
            const leadIdStr = String(rec.id);
            return rec.tasks
                .map((item, idx) => {
                    if (typeof item === 'string') {
                        const text = item.trim();
                        if (!text) return null;
                        return {
                            id: `legacy-${leadIdStr}-${idx}`,
                            text,
                            done: false,
                            leadId: leadIdStr,
                            priority: 'normal',
                            createdAt: 0,
                            authorUid: null,
                            authorName: ''
                        };
                    }
                    if (item && typeof item === 'object') {
                        const text = String(item.text || '').trim();
                        if (!text) return null;
                        return {
                            id: String(item.id || `task-${leadIdStr}-${idx}`),
                            text,
                            done: Boolean(item.done),
                            leadId: String(item.leadId || leadIdStr),
                            priority: item.priority ? String(item.priority) : 'normal',
                            createdAt: Number(item.createdAt || 0),
                            authorUid: item.authorUid ? String(item.authorUid) : null,
                            authorName: item.authorName ? String(item.authorName) : ''
                        };
                    }
                    return null;
                })
                .filter(Boolean);
        },

        addTask(id, text) {
            const cleanText = String(text || '').trim();
            if (!cleanText) return null;
            const cleanId = normalizeId(id);
            const rec = records.find((r) => String(r.id) === cleanId);
            if (!rec) return null;

            const { authorUid, authorName } = getCurrentAuthorInfo();
            const leadIdStr = String(rec.id);
            const taskEntry = {
                id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                text: cleanText,
                done: false,
                leadId: leadIdStr,
                createdAt: Date.now(),
                authorUid,
                authorName
            };

            if (!Array.isArray(rec.tasks)) rec.tasks = [];
            rec.tasks.push(taskEntry);
            dispatchUpdated();

            if (hasContext()) {
                const FV = getFieldValue();
                const updatePayload = {
                    tasks: FV ? FV.arrayUnion(cleanForFirestore(taskEntry)) : cleanForFirestore(rec.tasks)
                };
                leadsCol()
                    .doc(leadIdStr)
                    .update(cleanForFirestore(updatePayload))
                    .catch((err) => {
                        if (err && err.code === 'not-found') {
                            return leadsCol().doc(leadIdStr).set(cleanForFirestore(rec), { merge: true });
                        }
                        console.error('[CRMStore] Error agregando tarea:', err);
                    });
            }
            return rec;
        },

        toggleTask(id, taskIdOrIndex) {
            const cleanId = normalizeId(id);
            const rec = records.find((r) => String(r.id) === cleanId);
            if (!rec) return null;

            if (!Array.isArray(rec.tasks)) rec.tasks = [];
            const leadIdStr = String(rec.id);
            const normalized = rec.tasks
                .map((item, idx) => {
                    if (typeof item === 'string') {
                        const text = item.trim();
                        if (!text) return null;
                        return {
                            id: `legacy-${leadIdStr}-${idx}`,
                            text,
                            done: false,
                            leadId: leadIdStr,
                            priority: 'normal',
                            createdAt: 0,
                            authorUid: null,
                            authorName: ''
                        };
                    }
                    if (item && typeof item === 'object') {
                        const text = String(item.text || '').trim();
                        if (!text) return null;
                        return {
                            id: String(item.id || `task-${leadIdStr}-${idx}`),
                            text,
                            done: Boolean(item.done),
                            leadId: String(item.leadId || leadIdStr),
                            priority: item.priority ? String(item.priority) : 'normal',
                            createdAt: Number(item.createdAt || 0),
                            authorUid: item.authorUid ? String(item.authorUid) : null,
                            authorName: item.authorName ? String(item.authorName) : ''
                        };
                    }
                    return null;
                })
                .filter(Boolean);

            let targetIdx = -1;
            if (typeof taskIdOrIndex === 'number') {
                targetIdx = taskIdOrIndex;
            } else {
                const targetKey = String(taskIdOrIndex || '');
                targetIdx = normalized.findIndex((t) => String(t.id) === targetKey);
            }

            if (targetIdx >= 0 && targetIdx < normalized.length) {
                const nextDone = !normalized[targetIdx].done;
                normalized[targetIdx].done = nextDone;
                normalized[targetIdx].completedAt = nextDone ? Date.now() : null;
            }

            rec.tasks = normalized;
            dispatchUpdated();

            if (hasContext()) {
                leadsCol()
                    .doc(leadIdStr)
                    .update({ tasks: cleanForFirestore(normalized) })
                    .catch((err) => {
                        if (err && err.code === 'not-found') {
                            return leadsCol().doc(leadIdStr).set(cleanForFirestore(rec), { merge: true });
                        }
                        console.error('[CRMStore] Error actualizando tarea:', err);
                    });
            }
            return rec;
        },

        // --- Crear lead nuevo ---------------------------------------
        addRecord(data) {
            if (!hasContext()) {
                console.warn('[CRMStore] addRecord llamado sin workspace activo.');
                return null;
            }
            const docRef = leadsCol().doc();
            const { authorUid, authorName } = getCurrentAuthorInfo();
            const targetStageKey = data.stageKey || 'entrantes';
            const hasExplicitOwnerUid = data && Object.prototype.hasOwnProperty.call(data, 'ownerUid');
            let resolvedOwnerUid = hasExplicitOwnerUid
                ? (data.ownerUid ? String(data.ownerUid).trim() : null)
                : null;
            let resolvedOwnerName = resolvedOwnerUid
                ? String((data && data.ownerName) || (resolvedOwnerUid === authorUid ? authorName : '')).trim()
                : '';

            if (!resolvedOwnerUid) {
                const autoAssigned = resolveAutoAssignee(targetStageKey);
                if (autoAssigned) {
                    resolvedOwnerUid = autoAssigned.ownerUid;
                    resolvedOwnerName = autoAssigned.ownerName;
                } else if (!hasExplicitOwnerUid && authorUid) {
                    resolvedOwnerUid = authorUid;
                    resolvedOwnerName = String((data && data.ownerName) || authorName || '').trim();
                }
            }

            const newRecord = createRecord({
                id: docRef.id,
                createdAt: Date.now(),
                title: data.title || 'Nuevo Prospecto',
                contact: data.contact || 'Sin nombre',
                company: data.company || 'Sin empresa',
                role: data.role || 'Contacto',
                segment: data.segment || 'prospecto',
                phone: data.phone || '',
                email: data.email || '',
                channel: data.channel || 'WhatsApp',
                stageKey: targetStageKey,
                value: parseFloat(data.value) || 0,
                score: data.score != null ? data.score : 50,
                hot: false,
                owner: resolvedOwnerName,
                ownerUid: resolvedOwnerUid,
                ownerName: resolvedOwnerName,
                notes: data.notes || 'Prospecto creado manualmente desde el CRM.',
                aiSummary: 'Prospecto recién creado. La IA está analizando el perfil para generar recomendaciones.',
                tags: Array.isArray(data.tags) ? data.tags.slice() : [],
                history: [
                    {
                        id: `hist-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                        type: 'system',
                        text: '✨ Prospecto creado manualmente desde el CRM',
                        time: nowHHMM(),
                        createdAt: Date.now(),
                        authorUid,
                        authorName
                    }
                ]
            });

            records.push(newRecord);
            dispatchUpdated();

            docRef
                .set(cleanForFirestore(newRecord))
                .catch((err) => console.error('[CRMStore] Error creando lead en Firestore:', err));

            return newRecord;
        },

        // --- Crear varios leads en lote -----------------------------
        bulkAddRecords(list) {
            if (!Array.isArray(list) || list.length === 0) return [];
            if (!hasContext()) {
                console.warn('[CRMStore] bulkAddRecords llamado sin workspace activo.');
                return [];
            }

            const baseTime = Date.now();
            const { authorUid, authorName } = getCurrentAuthorInfo();
            const ops = [];
            const created = list.map((data, idx) => {
                const docRef = leadsCol().doc();
                const contact = String(data.contact || data.name || '').trim() || 'Sin nombre';
                const resolvedOwnerUid = data.ownerUid ? String(data.ownerUid).trim() : null;
                const resolvedOwnerName = resolvedOwnerUid
                    ? String(data.ownerName || data.owner || '').trim()
                    : '';
                const resolvedStageKey = String(data.stageKey || '').trim() || 'entrantes';
                const numericValue = Number(data.value);
                const resolvedValue = Number.isFinite(numericValue) && numericValue > 0 ? numericValue : 0;
                const resolvedNotes = String(data.notes || data.summary || '').trim();
                const resolvedSummary = String(data.aiSummary || data.summary || '').trim();
                const rec = createRecord({
                    id: docRef.id,
                    createdAt: baseTime + idx,
                    title: data.title || `Oportunidad con ${contact}`,
                    contact,
                    company: String(data.company || '').trim() || 'Sin empresa',
                    role: data.role || 'Contacto',
                    segment: data.segment || (resolvedStageKey === 'ganado' ? 'cliente' : 'prospecto'),
                    phone: String(data.phone || '').trim(),
                    email: String(data.email || '').trim(),
                    channel: data.channel || 'WhatsApp',
                    stageKey: resolvedStageKey,
                    value: resolvedValue,
                    score: data.score != null ? data.score : 50,
                    owner: resolvedOwnerName,
                    ownerUid: resolvedOwnerUid,
                    ownerName: resolvedOwnerName,
                    notes: resolvedNotes || 'Contacto importado desde CSV.',
                    aiSummary: resolvedSummary || resolvedNotes || 'Contacto importado. La IA está analizando el perfil para generar recomendaciones.',
                    tags: Array.isArray(data.tags) ? data.tags.slice() : [],
                    history: [
                        {
                            id: `hist-${baseTime + idx}-${Math.random().toString(36).slice(2, 6)}`,
                            type: 'system',
                            text: '📥 Contacto importado desde CSV',
                            time: nowHHMM(),
                            createdAt: baseTime + idx,
                            authorUid,
                            authorName
                        }
                    ]
                });
                records.push(rec);
                ops.push((batch) => batch.set(docRef, cleanForFirestore(rec)));
                return rec;
            });

            dispatchUpdated();
            commitBatches(ops).catch((err) => {
                console.error('[CRMStore] Error en importación por lote:', err);
            });
            return created;
        },

        // --- Crear etapa nueva --------------------------------------
        addStage(name) {
            const cleanName = (name || '').trim();
            if (!cleanName) return null;

            const key = slugify(cleanName);
            if (!key || stages.some((s) => s.key === key)) return null;

            const borderClasses = ['border-blue', 'border-purple', 'border-amber', 'border-green'];
            const newStage = {
                key,
                title: cleanName.toUpperCase(),
                borderClass: borderClasses[stages.length % borderClasses.length],
                trigger: '⚙️ Etapa personalizada',
                order: stages.length
            };

            stages.push(newStage);
            dispatchUpdated();

            if (hasContext()) {
                stagesCol()
                    .doc(key)
                    .set(cleanForFirestore(newStage))
                    .catch((err) => console.error('[CRMStore] Error creando etapa:', err));
            }
            return newStage;
        },

        // --- Actualizar configuración de etapa existente ------------
        updateStageConfig(stageKey, config) {
            if (!isAdminUser() && !checkUserPermission('manage_team')) {
                return Promise.reject(new Error('No tienes permiso para configurar el embudo.'));
            }
            const key = String(stageKey || '').trim();
            const idx = stages.findIndex((s) => s && s.key === key);
            if (!key || idx === -1) {
                return Promise.reject(new Error('La etapa especificada no existe en el embudo.'));
            }
            const src = config && typeof config === 'object' ? config : {};
            const patch = {};

            if (Object.prototype.hasOwnProperty.call(src, 'title')) {
                const cleanTitle = String(src.title || '').trim();
                if (!cleanTitle) {
                    return Promise.reject(new Error('El nombre de la etapa no puede estar vacío.'));
                }
                patch.title = cleanTitle.slice(0, 80);
            }

            if (Object.prototype.hasOwnProperty.call(src, 'order')) {
                const parsedOrder = Number(src.order);
                if (Number.isFinite(parsedOrder) && parsedOrder >= 0) {
                    patch.order = Math.round(parsedOrder);
                }
            }

            if (Object.prototype.hasOwnProperty.call(src, 'customColor')) {
                patch.customColor = normalizeStageCustomColor(src.customColor);
            }

            if (Object.prototype.hasOwnProperty.call(src, 'borderClass')) {
                const cleanBorder = String(src.borderClass || '').trim();
                if (VALID_STAGE_BORDER_CLASSES.has(cleanBorder)) {
                    patch.borderClass = cleanBorder;
                }
            }

            if (Object.prototype.hasOwnProperty.call(src, 'aiMode')) {
                const cleanAiMode = String(src.aiMode || '').trim();
                if (VALID_STAGE_AI_MODES.has(cleanAiMode)) {
                    patch.aiMode = cleanAiMode;
                }
            }

            if (Object.prototype.hasOwnProperty.call(src, 'aiInstruction')) {
                patch.aiInstruction = String(src.aiInstruction || '')
                    .replace(/[\r\n]+/g, ' ')
                    .trim()
                    .slice(0, STAGE_AI_INSTRUCTION_MAX_CHARS);
            }

            if (Object.prototype.hasOwnProperty.call(src, 'autoAssign')) {
                patch.autoAssign = normalizeStageAutoAssign(src.autoAssign);
            }

            if (Object.keys(patch).length === 0) {
                return Promise.resolve(Object.assign({}, stages[idx]));
            }

            const updatedStage = Object.assign({}, stages[idx], patch);
            stages[idx] = updatedStage;
            if (Object.prototype.hasOwnProperty.call(patch, 'order')) {
                stages.sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
            }
            dispatchUpdated();

            if (!hasContext()) {
                return Promise.resolve(Object.assign({}, updatedStage));
            }

            return stagesCol()
                .doc(key)
                .set(cleanForFirestore(patch), { merge: true })
                .then(() => Object.assign({}, updatedStage))
                .catch((err) => {
                    console.error('[CRMStore] Error actualizando configuración de etapa:', err);
                    throw err;
                });
        },

        // --- Eliminar etapa (solo si está vacía) --------------------
        removeStage(key) {
            if (!isAdminUser()) {
                console.warn('[CRMStore] Acción restringida: solo un administrador puede eliminar etapas.');
                return false;
            }
            const idx = stages.findIndex((s) => s.key === key);
            if (idx === -1) return false;
            if (records.some((r) => r.stageKey === key)) return false;

            stages.splice(idx, 1);
            dispatchUpdated();

            if (hasContext()) {
                stagesCol()
                    .doc(key)
                    .delete()
                    .catch((err) => console.error('[CRMStore] Error eliminando etapa:', err));
            }
            return true;
        },

        // --- Aplicar etiqueta a varios registros --------------------
        bulkAddTag(ids, tag) {
            if (!Array.isArray(ids) || ids.length === 0) return 0;
            const raw = String(tag || '').trim();
            if (!raw) return 0;
            const cleanTag = raw.startsWith('#') ? raw : `#${raw}`;

            const idSet = new Set(ids.map(normalizeId));
            const ops = [];
            let changed = 0;

            const FV = getFieldValue();
            records = records.map((rec) => {
                if (!idSet.has(String(rec.id))) return rec;
                if (!Array.isArray(rec.tags)) rec.tags = [];
                if (rec.tags.includes(cleanTag)) return rec;
                rec.tags.push(cleanTag);
                changed++;
                ops.push((batch) => {
                    batch.update(leadsCol().doc(String(rec.id)), {
                        tags: FV ? FV.arrayUnion(cleanTag) : rec.tags
                    });
                });
                return rec;
            });

            if (changed > 0) {
                dispatchUpdated();
                if (hasContext()) {
                    commitBatches(ops).catch((err) => console.error('[CRMStore] Error aplicando etiquetas:', err));
                }
            }
            return changed;
        },

        // --- Eliminar varios registros ------------------------------
        deleteRecords(ids) {
            if (!checkUserPermission('delete_leads')) {
                console.warn('[CRMStore] Acción restringida: no tienes permiso para eliminar registros.');
                return 0;
            }
            if (!Array.isArray(ids) || ids.length === 0) return 0;
            const idSet = new Set(ids.map(normalizeId));
            const toDelete = records.filter((rec) => idSet.has(String(rec.id)));
            if (toDelete.length === 0) return 0;

            records = records.filter((rec) => !idSet.has(String(rec.id)));
            dispatchUpdated();

            if (hasContext()) {
                const ops = toDelete.map((rec) => (batch) => {
                    batch.delete(leadsCol().doc(String(rec.id)));
                });
                commitBatches(ops).catch((err) => console.error('[CRMStore] Error eliminando leads:', err));
            }
            return toDelete.length;
        },

        // --- Plantillas rápidas (/workspaces/{wsId}/settings/templates) ---
        getTemplates() {
            return templates.map((t) => Object.assign({}, t));
        },

        saveTemplates(nextList) {
            if (!isAdminUser() && !checkUserPermission('manage_team')) {
                return Promise.reject(new Error('No tienes permiso para modificar las plantillas rápidas.'));
            }
            const normalized = normalizeTemplatesList(nextList);
            templates = normalized;
            window.dispatchEvent(new CustomEvent('crm:templates-updated'));
            if (!hasContext()) return Promise.resolve(this.getTemplates());
            const payload = cleanForFirestore({
                items: normalized,
                updatedAt: Date.now()
            });
            return templatesDoc()
                .set(payload)
                .then(() => this.getTemplates())
                .catch((err) => {
                    console.error('[CRMStore] Error guardando plantillas rápidas:', err);
                    throw err;
                });
        },

        saveTemplate(tplInput) {
            if (!isAdminUser() && !checkUserPermission('manage_team')) {
                return Promise.reject(new Error('No tienes permiso para guardar plantillas rápidas.'));
            }
            const title = String((tplInput && tplInput.title) || '').trim().slice(0, 80);
            const body = String((tplInput && tplInput.body) || '').trim().slice(0, 2000);
            const shortcut = normalizeTemplateShortcut((tplInput && tplInput.shortcut) || title);
            if (!title) {
                return Promise.reject(new Error('El título de la plantilla es obligatorio.'));
            }
            if (!shortcut) {
                return Promise.reject(new Error('El atajo debe contener letras o números (ej. /agenda).'));
            }
            if (!body) {
                return Promise.reject(new Error('El texto de la plantilla es obligatorio.'));
            }

            const editId = tplInput && tplInput.id ? String(tplInput.id).trim() : '';
            const current = this.getTemplates();
            const duplicateShortcut = current.find(
                (t) => t.shortcut === shortcut && String(t.id) !== editId
            );
            if (duplicateShortcut) {
                return Promise.reject(new Error(`Ya existe otra plantilla con el atajo /${shortcut}.`));
            }

            let next;
            if (editId && current.some((t) => String(t.id) === editId)) {
                next = current.map((t) => (String(t.id) === editId ? { id: editId, title, shortcut, body } : t));
            } else {
                const newId = `tpl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
                next = current.concat([{ id: newId, title, shortcut, body }]);
            }
            return this.saveTemplates(next);
        },

        deleteTemplate(tplId) {
            if (!isAdminUser() && !checkUserPermission('manage_team')) {
                return Promise.reject(new Error('No tienes permiso para eliminar plantillas rápidas.'));
            }
            const key = String(tplId || '').trim();
            if (!key) return Promise.resolve(this.getTemplates());
            const next = this.getTemplates().filter((t) => String(t.id) !== key);
            return this.saveTemplates(next);
        },

        // --- Ajustes y Agentes IA en Firestore ----------------------
        saveSettings(settingsData) {
            if (!isAdminUser() && !checkUserPermission('manage_team')) {
                return Promise.reject(new Error('No tienes permiso para modificar la configuración del CRM.'));
            }
            if (!settingsData || typeof settingsData !== 'object') return Promise.resolve(null);
            const payload = cleanForFirestore(Object.assign({}, settingsData, { updatedAt: Date.now() }));
            settings = payload;
            dispatchUpdated();
            if (!hasContext()) return Promise.resolve(payload);
            return settingsDoc()
                .set(payload, { merge: true })
                .then(() => payload)
                .catch((err) => {
                    console.error('[CRMStore] Error guardando ajustes:', err);
                    throw err;
                });
        },

        saveAgentsState(state) {
            const canSaveAgents = isAdminUser()
                || checkUserPermission('manage_bots')
                || checkUserPermission('manage_phase0')
                || checkUserPermission('manage_knowledge');
            if (!canSaveAgents) {
                console.warn('[CRMStore] Acción restringida: no tienes permiso para modificar la configuración de IA.');
                return Promise.resolve(null);
            }
            if (!state || typeof state !== 'object') return Promise.resolve(null);
            const normalizedState = Object.assign({}, state, {
                personality: normalizeAgentPersonality(state.personality),
                updatedAt: Date.now()
            });
            const payload = cleanForFirestore(normalizedState);
            agentsState = payload;
            if (!hasContext()) return Promise.resolve(payload);
            return agentsDoc()
                .set(payload, { merge: true })
                .then(() => payload)
                .catch((err) => {
                    console.error('[CRMStore] Error guardando agentes IA:', err);
                    throw err;
                });
        },

        // --- Presencia en tiempo real en Chats ----------------------
        setPresence(leadId, isTyping = false) {
            const cleanLeadId = normalizeId(leadId);
            const user = getActiveUser();
            if (!hasContext() || !cleanLeadId || !user || !user.uid) {
                return Promise.resolve(null);
            }
            const uid = String(user.uid);
            const name = (user.name && String(user.name).trim())
                || (user.email ? String(user.email).split('@')[0] : '')
                || 'Asesor';
            const docId = `${cleanLeadId}_${uid}`;
            const payload = {
                leadId: cleanLeadId,
                uid,
                name,
                isTyping: Boolean(isTyping),
                lastSeen: Date.now()
            };
            return presenceCol()
                .doc(docId)
                .set(cleanForFirestore(payload), { merge: true })
                .then(() => payload)
                .catch((err) => {
                    console.warn('[CRMStore] Error actualizando presencia:', err);
                    return null;
                });
        },

        clearPresence(leadId) {
            const cleanLeadId = normalizeId(leadId);
            const user = getActiveUser();
            if (!hasContext() || !cleanLeadId || !user || !user.uid) {
                return Promise.resolve(false);
            }
            const docId = `${cleanLeadId}_${String(user.uid)}`;
            return presenceCol()
                .doc(docId)
                .delete()
                .then(() => true)
                .catch((err) => {
                    console.warn('[CRMStore] Error limpiando presencia:', err);
                    return false;
                });
        },

        subscribePresence(leadId, onChange) {
            const cleanLeadId = normalizeId(leadId);
            if (!hasContext() || !cleanLeadId || typeof onChange !== 'function') {
                return () => {};
            }
            return presenceCol()
                .where('leadId', '==', cleanLeadId)
                .onSnapshot(
                    (snap) => {
                        const list = snap.docs.map((doc) => Object.assign({ id: doc.id }, doc.data()));
                        onChange(list);
                    },
                    (err) => {
                        console.warn('[CRMStore] Error escuchando presencia:', err);
                    }
                );
        },

        // --- Datos demo opcionales ----------------------------------
        async loadDemoData() {
            if (!hasContext()) {
                throw new Error('No hay un workspace activo para cargar datos demo.');
            }
            const demoList = getDemoRecords();
            const existingStageKeys = new Set(stages.map((s) => s.key));
            const ops = [];

            DEFAULT_STAGES.forEach((stage) => {
                if (!existingStageKeys.has(stage.key)) {
                    ops.push((batch) => batch.set(stagesCol().doc(stage.key), cleanForFirestore(stage)));
                }
            });

            demoList.forEach((rec) => {
                ops.push((batch) => batch.set(leadsCol().doc(String(rec.id)), cleanForFirestore(rec)));
            });

            await commitBatches(ops);
            return demoList.length;
        },

        async resetDemo() {
            if (!isAdminUser()) {
                throw new Error('Solo un administrador puede restaurar los datos demo.');
            }
            if (!hasContext()) {
                throw new Error('No hay un workspace activo para restaurar datos demo.');
            }
            const snap = await leadsCol().get();
            const ops = [];

            snap.docs.forEach((doc) => {
                ops.push((batch) => batch.delete(doc.ref));
            });

            DEFAULT_STAGES.forEach((stage) => {
                ops.push((batch) => batch.set(stagesCol().doc(stage.key), cleanForFirestore(stage)));
            });

            getDemoRecords().forEach((rec) => {
                ops.push((batch) => batch.set(leadsCol().doc(String(rec.id)), cleanForFirestore(rec)));
            });

            await commitBatches(ops);
        }
    };

    window.CRMStore = CRMStore;

    console.log(
        '%c[CRMStore] ✓ Modo Firestore listo (esperando autenticación).',
        'color: #10b981; font-weight: bold;'
    );
})();
