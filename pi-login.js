import { signInWithPi } from './pi-auth.js';

const messages = {
    ar: {
        loading: 'جارٍ تسجيل الدخول عبر Pi...',
        success: 'تم تسجيل الدخول عبر Pi:',
        error: 'تعذر تسجيل الدخول عبر Pi. حاول مرة أخرى.',
        notPiBrowser: 'زر Pi يخدم فقط داخل متصفح Pi Browser. افتح رابط التطبيق من داخل Pi Browser، أو سجّل الدخول بالبريد وكلمة المرور.',
        timeout: 'متصفح Pi ما جاوبش في الوقت المحدد. أغلق التطبيق وأعد فتحه من Pi Browser.',
    },
    fr: {
        loading: 'Connexion via Pi…',
        success: 'Connecté via Pi :',
        error: 'Connexion via Pi impossible. Réessayez.',
        notPiBrowser: 'Le bouton Pi fonctionne uniquement dans Pi Browser. Ouvrez le lien de l’application depuis Pi Browser, ou connectez-vous par e-mail.',
        timeout: 'Pi Browser n’a pas répondu à temps. Fermez et rouvrez l’application depuis Pi Browser.',
    },
    en: {
        loading: 'Signing in with Pi…',
        success: 'Signed in with Pi:',
        error: 'Pi sign-in failed. Please try again.',
        notPiBrowser: 'The Pi button only works inside Pi Browser. Open the app link from Pi Browser, or sign in with email and password.',
        timeout: 'Pi Browser did not respond in time. Close and reopen the app from Pi Browser.',
    },
};

// This module is bundled together with map.js, so a missing element must never
// throw at load time: that would break the whole page script.
const button = document.getElementById('login-pi-btn');
const status = document.getElementById('login-status');

if (button && status) {
    button.addEventListener('click', async () => {
        const text = messages[document.documentElement.lang] || messages.en;
        button.disabled = true;
        status.textContent = text.loading;
        status.style.color = '#FFCC00';
        try {
            const user = await signInWithPi();
            status.textContent = `${text.success} ${user.username}`;
            status.style.color = '#4CAF50';
            const sessionStatus = document.getElementById('pi-session-status');
            if (sessionStatus) sessionStatus.textContent = status.textContent;
        } catch (error) {
            const code = error && error.code;
            status.textContent = code === 'NOT_PI_BROWSER' ? text.notPiBrowser
                : code === 'INIT_TIMEOUT' || code === 'AUTH_TIMEOUT' ? text.timeout
                : text.error;
            status.style.color = '#ff4d4d';
        } finally {
            button.disabled = false;
        }
    });
}
