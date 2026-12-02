// ==========================================
// 🎛️ FEATURE FLAGS (Runtime Toggles)
// ==========================================

const CHAT_PAUSED_RESPONSE = Object.freeze({
    error: 'Módulo de chat temporariamente pausado.',
    code: 'CHAT_MODULE_PAUSED'
});

/**
 * Returns true only when CHAT_MODULE_ENABLED is explicitly set to "true".
 * Default is false (temporarily paused to avoid unnecessary WhatsApp chat sync load).
 * @returns {boolean}
 */
function isChatModuleEnabled() {
    return process.env.CHAT_MODULE_ENABLED === 'true';
}

/**
 * Express middleware that blocks chat-only REST endpoints with HTTP 503
 * while the chat module is temporarily paused.
 */
function requireChatModule(req, res, next) {
    if (!isChatModuleEnabled()) {
        return res.status(503).json(CHAT_PAUSED_RESPONSE);
    }
    return next();
}

module.exports = {
    isChatModuleEnabled,
    requireChatModule,
    CHAT_PAUSED_RESPONSE
};
