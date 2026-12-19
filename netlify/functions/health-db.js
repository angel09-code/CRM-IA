/* =====================================================================
   NETLIFY FUNCTION — PRUEBA DE CONEXIÓN A FIRESTORE (health-db.js)
   =====================================================================
   Realiza una lectura mínima en Firestore vía firebase-admin sin exponer
   datos sensibles y devuelve { ok: true, firestore: "connected" }.
   ===================================================================== */

'use strict';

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

exports.handler = async (event) => {
    if (event.httpMethod === 'OPTIONS') {
        return { statusCode: 204, body: '' };
    }

    if (event.httpMethod && event.httpMethod !== 'GET' && event.httpMethod !== 'HEAD') {
        return jsonResponse(405, {
            ok: false,
            error: 'Método no permitido. Usa GET.'
        });
    }

    const missing = firebaseAdmin.getMissingEnvVars();
    if (missing.length > 0) {
        return jsonResponse(500, {
            ok: false,
            firestore: 'disconnected',
            error: `Faltan variables de entorno de Firebase Admin: ${missing.join(', ')}.`
        });
    }

    try {
        const db = firebaseAdmin.db;
        // Lectura mínima de prueba en colección técnica sin exponer datos sensibles
        await db.collection('_healthcheck').limit(1).get();

        return jsonResponse(200, {
            ok: true,
            firestore: 'connected'
        });
    } catch (err) {
        console.error('[health-db] Error conectando con Firestore:', err);
        return jsonResponse(500, {
            ok: false,
            firestore: 'error',
            error: (err && err.message) || 'No se pudo conectar con Firestore.'
        });
    }
};
