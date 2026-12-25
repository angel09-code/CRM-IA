/* =====================================================================
   NETLIFY FUNCTION — GESTIÓN WHATSAPP POR WORKSPACE (whatsapp-manage.js)
   =====================================================================
   Método POST: requiere Authorization: Bearer <Firebase ID Token> de un
   Administrador del workspace.
   Recibe { action: 'connect' | 'disconnect', workspaceId }.
   Encola el comando en _whatsapp_bridge_commands y actualiza el estado
   visible en workspaces/{workspaceId}/settings/whatsapp.
   ===================================================================== */

'use strict';

const { getAuth } = require('firebase-admin/auth');
const firebaseAdmin = require('./_firebase-admin');

function jsonResponse(statusCode, body) {
    return {
        statusCode,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store'
        },
        body: JSON.stringify(body)
    };
}

function getBearerToken(headers) {
    if (!headers || typeof headers !== 'object') return '';
    const raw = headers.authorization || headers.Authorization || '';
    const match = String(raw).match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : '';
}

async function verifyWorkspaceAdmin(db, uid, requestedWorkspaceId) {
    const userSnap = await db.collection('users').doc(uid).get();
    const userData = userSnap.exists ? (userSnap.data() || {}) : {};
    const userWorkspaceId = typeof userData.workspaceId === 'string' ? userData.workspaceId.trim() : '';
    const workspaceId = (requestedWorkspaceId && String(requestedWorkspaceId).trim()) || userWorkspaceId || uid;

    if (!workspaceId) {
        return { ok: false, statusCode: 400, error: 'No se pudo determinar el workspace.' };
    }

    const belongs = uid === workspaceId || userWorkspaceId === workspaceId;
    if (!belongs) {
        return { ok: false, statusCode: 403, error: 'No tienes acceso a este espacio de trabajo.' };
    }

    const isAdmin = uid === workspaceId || userData.role === 'admin' || !userData.role;
    if (!isAdmin) {
        return { ok: false, statusCode: 403, error: 'Solo los administradores pueden conectar o desconectar WhatsApp.' };
    }

    return { ok: true, workspaceId };
}

exports.handler = async (event) => {
    const method = (event.httpMethod || '').toUpperCase();
    if (method === 'OPTIONS') return { statusCode: 204, body: '' };
    if (method !== 'POST') {
        return jsonResponse(405, { ok: false, error: 'Método no permitido. Usa POST.' });
    }

    const token = getBearerToken(event.headers);
    if (!token) {
        return jsonResponse(401, { ok: false, error: 'Token de autenticación requerido.' });
    }

    let decoded;
    try {
        firebaseAdmin.initFirebaseAdmin();
        decoded = await getAuth().verifyIdToken(token);
    } catch (err) {
        return jsonResponse(401, { ok: false, error: 'Token de autenticación inválido o expirado.' });
    }

    let body;
    try {
        body = JSON.parse(event.body || '{}');
    } catch (err) {
        return jsonResponse(400, { ok: false, error: 'Cuerpo JSON inválido.' });
    }

    const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
    if (action !== 'connect' && action !== 'disconnect') {
        return jsonResponse(400, { ok: false, error: 'Acción inválida. Usa "connect" o "disconnect".' });
    }

    try {
        const db = firebaseAdmin.db;
        const authCheck = await verifyWorkspaceAdmin(db, decoded.uid, body.workspaceId);
        if (!authCheck.ok) {
            return jsonResponse(authCheck.statusCode, { ok: false, error: authCheck.error });
        }

        const workspaceId = authCheck.workspaceId;
        const now = Date.now();
        const nextStatus = action === 'connect' ? 'starting' : 'disconnecting';

        await db.collection('workspaces').doc(workspaceId).collection('settings').doc('whatsapp').set({
            mode: 'qr',
            status: nextStatus,
            qrDataUrl: '',
            requestedBy: decoded.uid,
            updatedAt: now
        }, { merge: true });

        await db.collection('_whatsapp_bridge_commands').add({
            workspaceId,
            action,
            status: 'pending',
            requestedBy: decoded.uid,
            createdAt: now
        });

        return jsonResponse(200, {
            ok: true,
            workspaceId,
            action,
            status: nextStatus
        });
    } catch (err) {
        console.error('[whatsapp-manage] Error:', err);
        return jsonResponse(500, {
            ok: false,
            error: (err && err.message) || 'Error gestionando la conexión de WhatsApp.'
        });
    }
};
