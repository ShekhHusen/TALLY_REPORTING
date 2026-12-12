/**
 * Sign-in and user logins through Firebase Authentication.
 *
 * Passwords live only in Firebase Auth (hashed), never in Firestore.
 *   users/{auth uid}   profile: role, status, allowed tabs (firestore.rules check this)
 *   logins/{username}  { email } — which Auth login a username belongs to. Readable before
 *                      sign-in, one at a time; the address is made up and receives no mail.
 *
 * Only a server can change another person's Auth password. So when an admin sets a new
 * one, a new Auth login is made and the profile moves to it; the old login is left with
 * no profile and therefore no access.
 */
import { initializeApp, deleteApp } from 'firebase/app';
import {
    initializeAuth, inMemoryPersistence, createUserWithEmailAndPassword, deleteUser,
    signInWithEmailAndPassword, signOut, reauthenticateWithCredential, EmailAuthProvider, updatePassword,
} from 'firebase/auth';
import {
    collection, deleteField, doc, getDocFromServer, getDocs, query, where, writeBatch,
} from 'firebase/firestore';
import { app, auth, db } from '../firebase';

export const MIN_PASSWORD = 8;
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,39}$/;

export const normalizeUsername = (s) => (s || '').trim().toLowerCase();

export function usernameProblem(username) {
    return USERNAME_RE.test(normalizeUsername(username)) ? ''
        : 'Username: 3 to 40 characters, only letters, numbers, dot, dash or underscore.';
}
export const passwordProblem = (pw) => ((pw || '').length >= MIN_PASSWORD ? '' : `Password must be at least ${MIN_PASSWORD} characters.`);

/** 'password' (username login), 'google', or 'none' (made before logins moved to Firebase Auth). */
export function loginTypeOf(user) {
    if (user?.loginEmail) return 'password';
    return /^(user_|admin_uid_)/.test(user?.id || user?.uid || '') ? 'none' : 'google';
}

/** Readable message for Firebase Auth errors. */
export function authMessage(err) {
    switch (err?.code) {
        case 'auth/invalid-credential':
        case 'auth/wrong-password':
        case 'auth/user-not-found':
            return 'Invalid username or password.';
        case 'auth/too-many-requests': return 'Too many wrong attempts. Wait a few minutes and try again.';
        case 'auth/operation-not-allowed':
            return 'Username login is not enabled yet. In Firebase: Authentication → Sign-in method → enable Email/Password.';
        case 'auth/popup-closed-by-user':
        case 'auth/cancelled-popup-request': return 'Google sign-in was closed before it finished.';
        case 'auth/unauthorized-domain': return 'This web address is not allowed in Firebase Authentication → Settings → Authorized domains.';
        case 'auth/network-request-failed': return 'No internet connection.';
        case 'permission-denied': return 'Not allowed. Your account may be pending or switched off.';
        default: return err?.message || 'Something went wrong. Please try again.';
    }
}

/** The signed-in person's profile, always from the server. null = none. */
export async function loadProfile(uid) {
    const snap = await getDocFromServer(doc(db, 'users', uid));
    return snap.exists() ? { ...snap.data(), id: snap.id, uid: snap.id } : null;
}

export async function signInWithUsername(username, password) {
    const wrong = Object.assign(new Error(), { code: 'auth/invalid-credential' });
    if (usernameProblem(username)) throw wrong;
    const login = await getDocFromServer(doc(db, 'logins', normalizeUsername(username)));
    if (!login.exists()) throw wrong;
    const { user } = await signInWithEmailAndPassword(auth, login.data().email, password);
    return user;
}

/** Change the signed-in person's own password (username logins only). */
export async function changeOwnPassword(current, next) {
    const user = auth.currentUser;
    await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, current));
    await updatePassword(user, next);
}

/** Make an Auth login without signing the admin out: a second, in-memory app instance. */
async function withNewAuthLogin(username, password, save) {
    const second = initializeApp(app.options, `new-login-${Date.now()}`);
    try {
        const secondAuth = initializeAuth(second, { persistence: inMemoryPersistence });
        // Random part: a username can be used again after its old login was replaced or removed
        const tail = crypto.randomUUID().slice(0, 8);
        const email = `${username}.${tail}@${app.options.authDomain}`;
        const { user } = await createUserWithEmailAndPassword(secondAuth, email, password);
        try {
            return await save(user.uid, email);
        } catch (e) {
            await deleteUser(user).catch(() => {}); // profile not saved → no half-made login
            throw e;
        } finally {
            await signOut(secondAuth).catch(() => {});
        }
    } finally {
        await deleteApp(second).catch(() => {});
    }
}

async function assertUsernameFree(username, exceptEmail = '') {
    const snap = await getDocFromServer(doc(db, 'logins', username));
    if (snap.exists() && snap.data().email !== exceptEmail) throw new Error(`Username "${username}" is already taken.`);
}

/** New person with a username login. @returns the saved profile */
export async function createUserWithLogin(profile, username, password) {
    const name = normalizeUsername(username);
    await assertUsernameFree(name);
    return withNewAuthLogin(name, password, async (uid, loginEmail) => {
        const data = { ...profile, id: uid, uid, customUsername: name, loginEmail };
        const batch = writeBatch(db);
        batch.set(doc(db, 'users', uid), data);
        batch.set(doc(db, 'logins', name), { email: loginEmail });
        await batch.commit();
        return data;
    });
}

/**
 * Save an edited person. With a password: they get a new login (see top of file).
 * @param {object} user  current profile (with id)
 * @param {object} patch role, status, tabs...
 * @returns the saved profile
 */
export async function saveUser(user, patch, { username = '', password = '' } = {}) {
    const type = loginTypeOf(user);
    const oldName = type === 'password' ? normalizeUsername(user.customUsername) : '';
    const name = normalizeUsername(username);

    if (password && type !== 'google') {
        await assertUsernameFree(name, user.loginEmail);
        return withNewAuthLogin(name, password, async (uid, loginEmail) => {
            const { customPassword: _removed, ...kept } = user;
            const data = { ...kept, ...patch, id: uid, uid, customUsername: name, loginEmail };
            const batch = writeBatch(db);
            batch.set(doc(db, 'users', uid), data);
            batch.delete(doc(db, 'users', user.id));
            if (oldName && oldName !== name) batch.delete(doc(db, 'logins', oldName));
            batch.set(doc(db, 'logins', name), { email: loginEmail });
            // Things assigned to this person follow them to the new id
            const links = [['employees', 'linkedUserId'], ['followUps', 'assignedToUid']];
            for (const [col, field] of links) {
                const snap = await getDocs(query(collection(db, col), where(field, '==', user.id)));
                snap.forEach(d => batch.update(d.ref, { [field]: uid }));
            }
            await batch.commit();
            return data;
        });
    }

    const batch = writeBatch(db);
    const data = { ...patch };
    if (type === 'password' && name !== oldName) {
        await assertUsernameFree(name);
        data.customUsername = name;
        batch.delete(doc(db, 'logins', oldName));
        batch.set(doc(db, 'logins', name), { email: user.loginEmail });
    }
    batch.update(doc(db, 'users', user.id), data);
    await batch.commit();
    return { ...user, ...data };
}

/** Remove a person's access. Their Auth login stays, but without a profile it opens nothing. */
export async function deleteUserProfile(user) {
    const batch = writeBatch(db);
    batch.delete(doc(db, 'users', user.id));
    if (loginTypeOf(user) === 'password') batch.delete(doc(db, 'logins', normalizeUsername(user.customUsername)));
    await batch.commit();
}

/** Passwords saved as plain text by older versions: remove them. They no longer open anything. */
export async function removeStoredPasswords(users) {
    const old = users.filter(u => 'customPassword' in u);
    if (old.length === 0) return;
    const batch = writeBatch(db);
    old.forEach(u => batch.update(doc(db, 'users', u.id), { customPassword: deleteField() }));
    await batch.commit();
}
