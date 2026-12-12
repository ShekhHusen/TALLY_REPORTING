import { initializeApp } from "firebase/app";
import { getFirestore, initializeFirestore, persistentLocalCache, persistentMultipleTabManager } from "firebase/firestore";
import { getAuth, GoogleAuthProvider, setPersistence, browserSessionPersistence } from "firebase/auth";


// Live project by default. To point this PC's dev server somewhere else (e.g. a test
// project), put VITE_FIREBASE_* values in .env.local (not committed). On Vercel, set them
// under Project → Settings → Environment Variables.
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || "AIzaSyCrqNgwRJ0RqZqZRJlETX7nTgwEltCO33g",
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || "tally-reporting.firebaseapp.com",
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || "tally-reporting",
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || "tally-reporting.firebasestorage.app",
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || "896448159679",
  appId: import.meta.env.VITE_FIREBASE_APP_ID || "1:896448159679:web:cbf9ccaa50fb73708a0b0a",
  measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID || "G-PXGY6S82Q2"
};

let app;
let db;
let auth;
let googleProvider;

try {
  app = initializeApp(firebaseConfig);
  // Persistent (IndexedDB) cache: lets src/utils/firestoreCache.js serve repeat reads
  // from the device instead of re-reading thousands of docs from the server (free-tier quota).
  try {
    db = initializeFirestore(app, {
      localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
    });
  } catch (cacheErr) {
    console.warn("Firestore persistent cache unavailable, using default:", cacheErr);
    db = getFirestore(app);
  }
  auth = getAuth(app);
  // Signed in until the tab is closed (as before)
  setPersistence(auth, browserSessionPersistence).catch(() => {});
  googleProvider = new GoogleAuthProvider();
} catch (error) {
  console.error("Firebase initialization failed. Are Vercel Environment Variables missing?", error);
  // Optional: you can set them to mock objects or leave them undefined
  // but showing a clear error in console is better than a silent white screen crash
}

export { db, auth, googleProvider, app };
