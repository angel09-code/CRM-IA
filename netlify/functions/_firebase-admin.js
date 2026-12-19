'use strict';

const { initializeApp, getApps, getApp, cert } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

const REQUIRED_ENV_VARS = [
    'FIREBASE_PROJECT_ID',
    'FIREBASE_CLIENT_EMAIL',
    'FIREBASE_PRIVATE_KEY'
];

let cachedDb = null;

function getMissingEnvVars() {
    return REQUIRED_ENV_VARS.filter((name) => {
        const val = process.env[name];
        return typeof val !== 'string' || !val.trim();
    });
}

function initFirebaseAdmin() {
    if (getApps().length > 0) {
        return getApp();
    }

    const missing = getMissingEnvVars();
    if (missing.length > 0) {
        const err = new Error(
            `Faltan variables de entorno de Firebase Admin: ${missing.join(', ')}.`
        );
        err.code = 'MISSING_FIREBASE_ENV';
        err.missing = missing;
        throw err;
    }

    const projectId = process.env.FIREBASE_PROJECT_ID.trim();
    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL.trim();
    const rawKey = process.env.FIREBASE_PRIVATE_KEY
        .trim()
        .replace(/^["']|["']$/g, '');
    const decodedKey = rawKey.includes('BEGIN PRIVATE KEY')
        ? rawKey
        : Buffer.from(rawKey, 'base64').toString('utf8');
    const privateKey = decodedKey.replace(/\\n/g, '\n');

    return initializeApp({
        credential: cert({
            projectId,
            clientEmail,
            privateKey
        })
    });
}

function getDb() {
    if (cachedDb) {
        return cachedDb;
    }
    initFirebaseAdmin();
    cachedDb = getFirestore();
    return cachedDb;
}

const exported = {
    getMissingEnvVars,
    initFirebaseAdmin,
    getDb
};

Object.defineProperty(exported, 'db', {
    enumerable: true,
    get() {
        return getDb();
    }
});

module.exports = exported;