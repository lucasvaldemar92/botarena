// ==========================================
// 🧪 CHAT MODULE PAUSE UNIT TESTS (Card #8)
// ==========================================

const EventEmitter = require('events');
const { createApiRouter } = require('../../src/routes/api');
const { setupSocket } = require('../../src/socket/events');
const { setupBotHandler } = require('../../src/handlers/botHandler');
const { isChatModuleEnabled, requireChatModule } = require('../../src/config/features');

jest.mock('../../src/middleware/auth', () => (req, res, next) => {
    req.user = { id: 1, role: 'admin', companyId: 1 };
    next();
});

describe('Chat Module Pause (Feature Flag CHAT_MODULE_ENABLED)', () => {
    const originalEnv = process.env.CHAT_MODULE_ENABLED;

    afterEach(() => {
        if (originalEnv === undefined) {
            delete process.env.CHAT_MODULE_ENABLED;
        } else {
            process.env.CHAT_MODULE_ENABLED = originalEnv;
        }
        jest.clearAllMocks();
    });

    describe('isChatModuleEnabled()', () => {
        test('retorna false por padrão quando CHAT_MODULE_ENABLED não está definida', () => {
            delete process.env.CHAT_MODULE_ENABLED;
            expect(isChatModuleEnabled()).toBe(false);
        });

        test('retorna false quando CHAT_MODULE_ENABLED=false', () => {
            process.env.CHAT_MODULE_ENABLED = 'false';
            expect(isChatModuleEnabled()).toBe(false);
        });

        test('retorna true somente quando CHAT_MODULE_ENABLED=true', () => {
            process.env.CHAT_MODULE_ENABLED = 'true';
            expect(isChatModuleEnabled()).toBe(true);
        });
    });

    describe('requireChatModule middleware & REST routes', () => {
        function executeRouteStack(router, path, method, req, res) {
            const layer = router.stack.find(
                s => s.route && s.route.path === path && s.route.methods[method]
            );
            if (!layer) throw new Error(`Route ${method.toUpperCase()} ${path} not found`);

            const handlers = layer.route.stack.map(l => l.handle);
            let idx = 0;

            return new Promise((resolve, reject) => {
                const next = (err) => {
                    if (err) return reject(err);
                    const fn = handlers[idx++];
                    if (!fn) return resolve();
                    try {
                        const result = fn(req, res, next);
                        if (result && typeof result.then === 'function') {
                            result.then(() => {
                                if (idx >= handlers.length) resolve();
                            }).catch(reject);
                        } else if (res.status.mock.calls.length > 0 || res.json.mock.calls.length > 0) {
                            resolve();
                        }
                    } catch (e) {
                        reject(e);
                    }
                };
                next();
            });
        }

        function createMockRes() {
            return {
                status: jest.fn().mockReturnThis(),
                json: jest.fn().mockReturnThis()
            };
        }

        test('bloqueia GET /chats, GET /chats/:jid/messages e GET /contacts com 503 sem tocar no client WhatsApp quando pausado', async () => {
            process.env.CHAT_MODULE_ENABLED = 'false';

            const mockClient = {
                getChats: jest.fn(),
                getChatById: jest.fn(),
                getContacts: jest.fn()
            };

            const router = createApiRouter({
                getClient: () => mockClient,
                isClientReady: () => true
            });

            const resChats = createMockRes();
            await executeRouteStack(router, '/chats', 'get', { params: {} }, resChats);
            expect(resChats.status).toHaveBeenCalledWith(503);
            expect(resChats.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'CHAT_MODULE_PAUSED' }));
            expect(mockClient.getChats).not.toHaveBeenCalled();

            const resMsgs = createMockRes();
            await executeRouteStack(router, '/chats/:jid/messages', 'get', { params: { jid: '5511999999999@c.us' } }, resMsgs);
            expect(resMsgs.status).toHaveBeenCalledWith(503);
            expect(resMsgs.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'CHAT_MODULE_PAUSED' }));
            expect(mockClient.getChatById).not.toHaveBeenCalled();

            const resContacts = createMockRes();
            await executeRouteStack(router, '/contacts', 'get', { params: {} }, resContacts);
            expect(resContacts.status).toHaveBeenCalledWith(503);
            expect(resContacts.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'CHAT_MODULE_PAUSED' }));
            expect(mockClient.getContacts).not.toHaveBeenCalled();
        });

        test('permite GET /chats normalmente quando CHAT_MODULE_ENABLED=true', async () => {
            process.env.CHAT_MODULE_ENABLED = 'true';

            const mockClient = {
                getChats: jest.fn().mockResolvedValue([])
            };

            const router = createApiRouter({
                getClient: () => mockClient,
                isClientReady: () => true
            });

            const res = createMockRes();
            await executeRouteStack(router, '/chats', 'get', { params: {} }, res);
            expect(mockClient.getChats).toHaveBeenCalledTimes(1);
            expect(res.json).toHaveBeenCalledWith([]);
        });

        test('middleware requireChatModule chama next() quando ativo', () => {
            process.env.CHAT_MODULE_ENABLED = 'true';
            const next = jest.fn();
            const res = createMockRes();
            requireChatModule({}, res, next);
            expect(next).toHaveBeenCalledTimes(1);
            expect(res.status).not.toHaveBeenCalled();
        });
    });

    describe('Socket.IO chat events pause', () => {
        function createSocketHarness() {
            const ioHandlers = {};
            const socketHandlers = {};
            const io = {
                use: jest.fn(),
                on: jest.fn((event, cb) => { ioHandlers[event] = cb; }),
                emit: jest.fn()
            };
            const socket = {
                id: 'sock-1',
                user: { email: 'admin@botarena.local' },
                emit: jest.fn(),
                on: jest.fn((event, cb) => { socketHandlers[event] = cb; })
            };
            return { io, socket, ioHandlers, socketHandlers };
        }

        test('pausa send_message, send_menu_media e simulate_inbound_message mantendo bot_status ativo quando CHAT_MODULE_ENABLED=false', async () => {
            process.env.CHAT_MODULE_ENABLED = 'false';

            const { io, socket, ioHandlers, socketHandlers } = createSocketHarness();
            const mockClient = {
                sendMessage: jest.fn(),
                emit: jest.fn()
            };

            setupSocket(io, {
                getClient: () => mockClient,
                isClientReady: () => true,
                getLastQR: () => 'qr-mock',
                settingsRepo: { get: jest.fn().mockResolvedValue({ bot_active: false }) },
                menuRepo: { getLatestAsset: jest.fn() }
            });

            await ioHandlers.connection(socket);

            // bot_status e qr continuam ativos para o painel administrativo
            expect(socket.emit).toHaveBeenCalledWith('bot_status', { active: false, message: 'Bot Inativo' });
            expect(socket.emit).toHaveBeenCalledWith('qr', 'qr-mock');

            await socketHandlers.send_message({ to: '5511999999999@c.us', body: 'Oi' });
            expect(mockClient.sendMessage).not.toHaveBeenCalled();
            expect(socket.emit).toHaveBeenCalledWith('message_error', expect.objectContaining({
                code: 'CHAT_MODULE_PAUSED'
            }));

            await socketHandlers.send_menu_media({ to: '5511999999999@c.us', slot: 'lunch' });
            expect(mockClient.sendMessage).not.toHaveBeenCalled();

            await socketHandlers.simulate_inbound_message({ from: '5511999999999@c.us', body: 'Oi' });
            expect(mockClient.emit).not.toHaveBeenCalled();
        });

        test('permite send_message quando CHAT_MODULE_ENABLED=true', async () => {
            process.env.CHAT_MODULE_ENABLED = 'true';

            const { io, socket, ioHandlers, socketHandlers } = createSocketHarness();
            const mockClient = {
                sendMessage: jest.fn().mockResolvedValue(true),
                emit: jest.fn()
            };

            setupSocket(io, {
                getClient: () => mockClient,
                isClientReady: () => true,
                getLastQR: () => '',
                settingsRepo: { get: jest.fn().mockResolvedValue({ bot_active: true }) },
                menuRepo: { getLatestAsset: jest.fn() }
            });

            await ioHandlers.connection(socket);
            await socketHandlers.send_message({ to: '5511999999999@c.us', body: 'Olá cliente' });

            expect(mockClient.sendMessage).toHaveBeenCalledWith('5511999999999@c.us', 'Olá cliente');
        });
    });

    describe('botHandler io.emit(new_message) pause', () => {
        test('não emite new_message quando CHAT_MODULE_ENABLED=false, mas emite quando CHAT_MODULE_ENABLED=true', async () => {
            const client = new EventEmitter();
            const io = { emit: jest.fn() };
            const settingsRepo = { get: jest.fn().mockResolvedValue({ bot_active: false }) };

            setupBotHandler(client, io, () => true, { settingsRepo });

            const incomingMsg = {
                id: { _serialized: 'msg_1', fromMe: false },
                from: '5511999999999@c.us',
                to: 'me',
                body: 'Oi',
                fromMe: false,
                isStatus: false,
                timestamp: 1700000000
            };

            process.env.CHAT_MODULE_ENABLED = 'false';
            await client.emit('message_create', incomingMsg);
            await new Promise(r => setImmediate(r));
            expect(io.emit).not.toHaveBeenCalledWith('new_message', expect.anything());

            process.env.CHAT_MODULE_ENABLED = 'true';
            await client.emit('message_create', incomingMsg);
            await new Promise(r => setImmediate(r));
            expect(io.emit).toHaveBeenCalledWith('new_message', expect.objectContaining({
                id: 'msg_1',
                body: 'Oi'
            }));
        });
    });
});
