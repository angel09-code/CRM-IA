/* =====================================================================
   CRM INTELIGENTE — CONFIGURACIÓN DE FIREBASE (firebase-config.js)
   =====================================================================
   Inicializa Firebase SDK v10.12.2 (modo compat) vía CDN y expone:
   - window.firebaseApp
   - window.firebaseAuth
   - window.firebaseDB
   ===================================================================== */

(function () {
    'use strict';

    if (typeof window.firebase === 'undefined') {
        console.error('[Firebase] El SDK compat de Firebase no está cargado. Revisa los <script> del HTML.');
        return;
    }

    const firebaseConfig = {
        apiKey: "AIzaSyC3O9wvaoWEHBuBga0KIb6oDJERTcJT3VA",
        authDomain: "crm-inteligente-d17c1.firebaseapp.com",
        projectId: "crm-inteligente-d17c1",
        storageBucket: "crm-inteligente-d17c1.firebasestorage.app",
        messagingSenderId: "455888575500",
        appId: "1:455888575500:web:22fd3ac26ff527c2d0a229",
        measurementId: "G-VQG99S8BXW"
    };

    const app = firebase.apps.length
        ? firebase.app()
        : firebase.initializeApp(firebaseConfig);

    window.firebaseApp = app;
    window.firebaseAuth = firebase.auth();
    window.firebaseDB = firebase.firestore();

    console.log(
        '%c[Firebase] ✓ SDK compat inicializado (Auth + Firestore).',
        'color: #f59e0b; font-weight: bold;'
    );
})();
