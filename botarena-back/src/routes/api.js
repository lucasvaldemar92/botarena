const express = require('express');
const authMiddleware       = require('../middleware/auth');
const rbac                 = require('../middleware/rbac');
const { sensitiveLimiter } = require('../middleware/rateLimiter');
const { validate }         = require('../middleware/validate');
const { requireChatModule } = require('../config/features');
const AuthService          = require('../services/AuthService');
const { configSchema }     = require('../schemas/configSchema');
const { knowledgeSchema }  = require('../schemas/knowledgeSchema');
const { menuSchema }       = require('../schemas/menuSchema');
const { z }                = require('zod');

// Esquemas de Validação Zod para o Catálogo
const catalogItemSchema = z.object({
    cod_pdv: z.string().nullable().optional().refine(val => !val || /^\d+$/.test(val), {
        message: "O código PDV deve conter apenas números"
    }),
    nome: z.string().min(1, "Nome é obrigatório"),
    descricao: z.string().nullable().optional(),
    preco: z.number().positive("Preço deve ser maior que zero"),
    categoria: z.string().min(1, "Categoria é obrigatória"),
    categoria_id: z.number().int().nullable().optional(),
    is_adicional: z.boolean().default(false),
    disponivel: z.boolean().default(true)
});

// Helper to calculate Haversine distance in KM
function calculateHaversineDistance(lat1, lon1, lat2, lon2) {
    const R = 6371; // Earth's radius in KM
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = 
        Math.sin(dLat/2) * Math.sin(dLat/2) +
        Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * 
        Math.sin(dLon/2) * Math.sin(dLon/2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
    return parseFloat((R * c).toFixed(2));
}

// Fallback distance based on deterministically hashing address and zip code
function getFallbackDistance(address, zipCode) {
    const str = (address + zipCode).replace(/\D/g, '');
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        hash = str.charCodeAt(i) + ((hash << 5) - hash);
    }
    const distance = 1.0 + (Math.abs(hash) % 150) / 10;
    return parseFloat(distance.toFixed(2));
}

// Geocode address using Nominatim (OpenStreetMap)
async function geocodeAddress(street, number, neighborhood, zipCode) {
    if (!street && !number && !neighborhood && !zipCode) {
        return null;
    }
    try {
        const queryParts = [];
        if (street) queryParts.push(street);
        if (number) queryParts.push(number);
        if (neighborhood) queryParts.push(neighborhood);
        if (zipCode) queryParts.push(zipCode);
        queryParts.push('Brasil');
        
        const query = queryParts.join(', ');
        const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(query)}`;
        
        const response = await fetch(url, {
            headers: {
                'User-Agent': 'BotArena-App/1.0'
            }
        });
        
        if (response.ok) {
            const data = await response.json();
            if (data && data.length > 0) {
                return {
                    latitude: parseFloat(data[0].lat),
                    longitude: parseFloat(data[0].lon)
                };
            }
        }
    } catch (err) {
        console.error('❌ [Geocode] Erro ao buscar coordenadas:', err.message);
    }
    return null;
}

/**
 * createApiRouter — Returns an Express Router with all API routes.
 * @param {object} deps
 * @param {Server}   deps.io              - Socket.IO server instance
 * @param {Function} deps.getClient       - Returns the WhatsApp client
 * @param {Function} deps.isClientReady   - Returns true when WA client is ready
 * @param {Function} deps.setClientReady  - Sets the WA client readiness flag
 * @param {Object}   deps.settingsRepo    - SettingsRepository instance
 * @param {Object}   deps.knowledgeRepo   - KnowledgeRepository instance
 * @param {Object}   deps.menuRepo        - MenuRepository instance
 * @param {Object}   deps.clientRepo      - ClientRepository instance
 * @param {Object}   deps.orderRepo       - OrderRepo instance
 * @returns {Router}
 */
function createApiRouter({ io, getClient, isClientReady, setClientReady, settingsRepo, knowledgeRepo, menuRepo, clientRepo, deliveryFeeRepo, deliveryRangeRepo, ragRepo, ragService, orderRepo, catalogRepo, userRepo }) {
    const router = express.Router();

    // Helper to synchronize Catalog Items into RAG Semantic Database
    async function syncCatalogItemToRAG(item) {
        if (!ragService || !ragRepo) return;
        try {
            if (item.disponivel === 0 || item.disponivel === false) {
                await ragRepo.deleteChunksBySource('catalog', item.id.toString()).catch(() => {});
                return;
            }

            let descText = '';
            const descParts = item.descricao ? item.descricao.split(' ||| ') : [];
            const cleanDesc = descParts[0] || '';
            const precoFormatado = Number(item.preco).toFixed(2);

            if (item.is_adicional === 1) {
                descText = `Adicional: ${item.nome}\nPreço: R$ ${precoFormatado}\nCategoria: ${item.categoria}\nDescrição: ${cleanDesc}`;
            } else {
                let adicionaisListStr = '';
                const meta = descParts[1] ? JSON.parse(descParts[1]) : {};
                if (meta.adicionalIds && meta.adicionalIds.length > 0) {
                    const allItems = await catalogRepo.findAll();
                    const vinculados = allItems.filter(x => x.is_adicional === 1 && (meta.adicionalIds.includes(x.id) || meta.adicionalIds.includes(String(x.id))));
                    if (vinculados.length > 0) {
                        adicionaisListStr = '\nAdicionais disponíveis:\n' + vinculados.map(a => `- ${a.nome} (+ R$ ${Number(a.preco).toFixed(2)})`).join('\n');
                    }
                }
                descText = `Produto: ${item.nome}\nPreço: R$ ${precoFormatado}\nCategoria: ${item.categoria}\nDescrição: ${cleanDesc}${adicionaisListStr}`;
            }

            const chunks = ragService.generateSemanticChunks(descText);
            await ragRepo.saveChunks('catalog', item.id.toString(), chunks);
        } catch (err) {
            console.error(`❌ [RAG Catalog Sync] Erro ao sincronizar item ${item?.id} com RAG:`, err);
        }
    }

    // ==========================================
    // 📊 STATUS ROUTE (public)
    // ==========================================
    router.get('/status', async (req, res) => {
        // // console.log('📡 [API] GET /api/status');
        try {
            const config = await settingsRepo.get();
            const isConnected = config.bot_active === true;
            // Never expose QR payload to REST — QR is socket-only
            res.json({
                connected: isConnected,
                isAuthenticated: isConnected, // Task 2: Persistent Auth State
                status:    isConnected ? 'CONNECTED' : 'WAITING_QR',
                message:   isConnected ? 'Bot Ativo e Conectado' : 'Aguardando autenticação WhatsApp'
            });
        } catch (e) {
            console.error('❌ [API] Error fetching status:', e);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    // ==========================================
    // 🐞 DEBUG / SENTRY (public)
    // ==========================================
    router.get('/debug-sentry', (req, res) => {
        // // console.log('🐞 [API] Triggering Sentry debug error...');
        throw new Error('Sentry Backend Test Error - BotArena');
    });

    // ==========================================
    // 🔐 AUTH — REAL LOGIN (public)
    // ==========================================
    router.post('/auth/login', sensitiveLimiter, async (req, res) => {
        try {
            const { email, password } = req.body;
            const result = await AuthService.login(email, password, userRepo);
            return res.json(result);
        } catch (err) {
            const isCredErr = err.code === 'INVALID_CREDENTIALS';
            const isInactive = err.code === 'ACCOUNT_INACTIVE';
            if (isCredErr || isInactive) {
                return res.status(401).json({ error: err.message, code: err.code });
            }
            console.error('❌ [API] Erro no login:', err);
            return res.status(500).json({ error: 'Erro interno no servidor.' });
        }
    });

    // ==========================================
    // 🔐 AUTH — DEV LOGIN (public, dev-only)
    // ==========================================
    router.post('/auth/dev-login', (req, res) => {
        if (process.env.NODE_ENV === 'production') {
            return res.status(404).json({ error: 'Not found' });
        }
        const { email, password } = req.body;
        
        // Permite "teste" ou "teste@exemplo.com" com senha "12345"
        const normalizedEmail = email ? email.trim().toLowerCase() : '';
        const isMockUser = normalizedEmail === 'teste' || normalizedEmail === 'teste@exemplo.com';
        const isMockPassword = password === '12345';

        if (isMockUser && isMockPassword) {
            const token = AuthService.generateMockToken();
            return res.json({ token });
        }
        
        // Se não for o usuário "teste", aceita qualquer credencial padrão do dev-login antigo para desenvolvimento
        if (!isMockUser && password) {
            const token = AuthService.generateMockToken();
            return res.json({ token });
        }

        return res.status(401).json({ error: 'Usuário ou senha inválidos.' });
    });

    // ==========================================
    // ⚙️ SETTINGS ROUTES  (🔒 Protected — basico, premium, admin)
    // ==========================================
    router.get('/config', authMiddleware, rbac(['basico', 'premium', 'admin']), async (req, res) => {
        // // console.log('📡 [API] GET /api/config');
        try {
            res.json(await settingsRepo.get());
        } catch (e) {
            console.error('❌ [API] Error fetching config:', e);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    router.post('/config', sensitiveLimiter, authMiddleware, rbac(['basico', 'premium', 'admin']), async (req, res) => {
        // // console.log('📡 [API] POST /api/config');
        try {
            const rawBody = req.body;
            let validData = {};
            
            // Validar dados padrão se existirem
            const result = configSchema.safeParse(rawBody);
            if (result.success) {
                validData = result.data;
            } else if (Object.keys(rawBody).length > 0 && !rawBody.company_coordinates && !rawBody.company_name) {
                return res.status(400).json({ error: 'Dados inválidos', details: result.error.format() });
            }

            // Interceptar novos campos da empresa e consumer
            const companyFields = [
                'company_name', 'trade_name', 'cnpj', 'base_cep', 'company_street', 
                'company_number', 'company_neighborhood', 'company_phone', 'company_email',
                'consumer_client_id', 'consumer_client_secret', 'consumer_integration_active',
                'google_analytics_id', 'google_tag_manager_id', 'google_maps_api_key', 'google_site_verification',
                'openai_api_key', 'gemini_api_key', 'openai_active', 'gemini_active'
            ];
            companyFields.forEach(f => {
                if (rawBody[f] !== undefined) validData[f] = rawBody[f];
            });

            // Interceptar company_coordinates
            if (rawBody.company_coordinates) {
                const parts = rawBody.company_coordinates.split(',');
                if (parts.length >= 2) {
                    validData.latitude = parseFloat(parts[0].trim());
                    validData.longitude = parseFloat(parts[1].trim());
                }
            }

            if (Object.keys(validData).length === 0) {
                return res.status(400).json({ error: 'Nenhum dado para atualizar.' });
            }

            await settingsRepo.update(validData);
            const updatedConfig = await settingsRepo.get();

            if (ragService) {
                await ragService.syncAddressToRag(updatedConfig).catch(e => console.error('❌ [RAG Address Sync] Erro:', e));
            }

            // // console.log('✅ [API] Config updated successfully.');
            res.json({ success: true, message: 'Config updated', config: updatedConfig });

            io.emit('config_updated', updatedConfig);
        } catch (err) {
            console.error('❌ [API] Error saving config:', err);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    // ==========================================
    // 🚪 LOGOUT ROUTE (🔒 Protected)
    // ==========================================
    router.post('/logout', sensitiveLimiter, authMiddleware, async (req, res) => {
        // // console.log('📡 [API] POST /api/logout');
        try {
            await settingsRepo.update({ bot_active: false });
            setClientReady(false);
            const client = getClient();
            if (client?.info) {
                await client.logout(); // Clears auth data natively in whatsapp-web.js
                // // console.log('🚪 [WhatsApp] Client logged out manually.');
            }
            io.emit('force_logout');
            res.json({ success: true, message: 'Logged out successfully' });
        } catch (err) {
            console.error('❌ [API] Error during logout:', err);
            // Even if the client throws, force socket UI redirect
            io.emit('force_logout');
            res.status(500).json({ error: 'Error during logout' });
        }
    });

    // ==========================================
    // 📚 KNOWLEDGE BASE ROUTES (🔒 Protected — basico, premium, admin)
    // ==========================================
    router.get('/knowledge', authMiddleware, rbac(['basico', 'premium', 'admin']), async (req, res) => {
        // // console.log('📡 [API] GET /api/knowledge');
        try {
            res.json(await knowledgeRepo.getAll());
        } catch (e) {
            console.error('❌ [API] Error fetching knowledge:', e);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    router.post('/knowledge', sensitiveLimiter, authMiddleware, rbac(['basico', 'premium', 'admin']), validate(knowledgeSchema), async (req, res) => {
        // // console.log('📡 [API] POST /api/knowledge');
        try {
            const { keyword, response, category } = req.body;
            const entry = await knowledgeRepo.add(keyword, response, category);
            
            // Ingerir dinamicamente os chunks semânticos do FAQ no RAG
            try {
                const rawText = `Pergunta/Palavra-chave: ${keyword}\nRespostas/Informações: ${response}`;
                const chunks = ragService.generateSemanticChunks(rawText);
                await ragRepo.saveChunks('faq', entry.id.toString(), chunks);
                // // console.log(`✅ [RAG Ingest] ${chunks.length} chunks saved for FAQ ID: ${entry.id}`);
            } catch (ragErr) {
                console.error(`❌ [RAG Ingest] Error ingesting FAQ RAG chunks for ID ${entry.id}:`, ragErr);
            }

            // // console.log(`✅ [API] Knowledge entry added: "${keyword}"`);
            res.json({ success: true, entry });
        } catch (e) {
            console.error('❌ [API] Error adding knowledge:', e);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    router.delete('/knowledge/:id', sensitiveLimiter, authMiddleware, rbac(['basico', 'premium', 'admin']), async (req, res) => {
        // // console.log(`📡 [API] DELETE /api/knowledge/${req.params.id}`);
        try {
            const changes = await knowledgeRepo.remove(req.params.id);
            
            // Remover dinamicamente os chunks semânticos do RAG
            try {
                await ragRepo.deleteChunksBySource('faq', req.params.id.toString());
                // // console.log(`✅ [RAG Clean] Chunks removed for FAQ ID: ${req.params.id}`);
            } catch (ragErr) {
                console.error(`❌ [RAG Clean] Error removing RAG chunks for FAQ ID ${req.params.id}:`, ragErr);
            }

            res.json({ success: true, deleted: changes });
        } catch (e) {
            console.error('❌ [API] Error deleting knowledge:', e);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    // ==========================================
    // 🍽️ DAILY MENU ROUTES (🔒 Protected)
    // ==========================================
    router.get('/menu', authMiddleware, async (req, res) => {
        // // console.log('📡 [API] GET /api/menu');
        try {
            const slot = req.query.slot || 'lunch';
            const menu = await menuRepo.getActive(slot);
            res.json(menu || { message: 'No active menu' });
        } catch (e) {
            console.error('❌ [API] Error fetching menu:', e);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    router.post('/menu', sensitiveLimiter, authMiddleware, validate(menuSchema), async (req, res) => {
        // // console.log('📡 [API] POST /api/menu');
        try {
            const { slot, extracted_text, mimetype, base64_data } = req.body;
            const menu = await menuRepo.setNewActive(extracted_text, mimetype, base64_data, slot);
            
            // Ingerir dinamicamente os chunks semânticos no RAG
            try {
                const rawText = extracted_text || '';
                const chunks = ragService.generateSemanticChunks(rawText);
                await ragRepo.saveChunks('menu_slot', slot, chunks);
                // // console.log(`✅ [RAG Ingest] ${chunks.length} chunks saved for menu slot: ${slot}`);
            } catch (ragErr) {
                console.error(`❌ [RAG Ingest] Error ingesting menu RAG chunks for ${slot}:`, ragErr);
            }

            // // console.log('✅ [API] Daily menu updated.');
            res.json({ success: true, menu });
        } catch (e) {
            console.error('❌ [API] Error adding menu:', e);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    router.delete('/menu/:id', sensitiveLimiter, authMiddleware, async (req, res) => {
        // // console.log(`📡 [API] DELETE /api/menu/${req.params.id}`);
        try {
            const changes = await menuRepo.remove(req.params.id);
            res.json({ success: true, deleted: changes });
        } catch (e) {
            console.error('❌ [API] Error deleting menu:', e);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    // ==========================================
    // 👥 CLIENTS ROUTES (🔒 Protected)
    // ==========================================
    async function syncClientToDeliveryFee(clientData) {
        const cep = clientData.cep;
        const neighborhood = clientData.neighborhood;
        const address = clientData.address;

        if (!cep || !neighborhood || !address) return;

        // Limpar CEP para validar: deve ter exatamente 8 dígitos
        const cleanCep = cep.replace(/[^\d]/g, '');
        if (cleanCep.length !== 8) return;

        // Limpar strings
        const cleanNeighborhood = neighborhood.trim();
        const cleanAddress = address.trim();

        if (cleanNeighborhood.length < 3 || cleanAddress.length < 3) return;

        // Formatar CEP para XXXXX-XXX
        const formattedCep = `${cleanCep.substring(0, 5)}-${cleanCep.substring(5)}`;

        try {
            // 1. Verificar idempotência
            const duplicate = await deliveryFeeRepo.findDuplicate(formattedCep, cleanNeighborhood, cleanAddress);
            if (duplicate) {
                console.log(`⏭️ [Sync] Endereço já cadastrado na tabela de taxas (CEP: ${formattedCep}, Bairro: ${cleanNeighborhood}, Rua: ${cleanAddress}), ignorando.`);
                return; // Trava de idempotência
            }

            // 2. É novo endereço. Vamos calcular a distância e a taxa
            let distanceKm = 0.0;
            try {
                const settings = await settingsRepo.get();
                let originCoors = null;
                if (settings.latitude !== undefined && settings.longitude !== undefined && settings.latitude !== null && settings.longitude !== null) {
                    originCoors = { latitude: parseFloat(settings.latitude), longitude: parseFloat(settings.longitude) };
                } else {
                    originCoors = await geocodeAddress(settings.company_street, settings.company_number, settings.company_neighborhood, settings.base_cep);
                }

                let destCoors = await geocodeAddress(cleanAddress, null, cleanNeighborhood, formattedCep);
                if (!destCoors) {
                    destCoors = await geocodeAddress(cleanNeighborhood, null, null, formattedCep);
                }

                if (originCoors && destCoors) {
                    distanceKm = calculateHaversineDistance(originCoors.latitude, originCoors.longitude, destCoors.latitude, destCoors.longitude);
                } else {
                    distanceKm = getFallbackDistance(cleanAddress || cleanNeighborhood, formattedCep);
                }
            } catch (err) {
                console.error('❌ [Sync Distance Calc] Erro no cálculo de distância:', err.message);
                distanceKm = getFallbackDistance(cleanAddress || cleanNeighborhood, formattedCep);
            }

            // 3. Obter taxa a partir das faixas de KM se houver faixa ativa correspondente
            let fee = 0.00;
            if (deliveryRangeRepo && distanceKm > 0) {
                try {
                    const range = await deliveryRangeRepo.findActiveRangeByDistance(distanceKm);
                    if (range) {
                        fee = range.fee;
                    }
                } catch (err) {
                    console.error('❌ [Sync Fee Calc] Erro ao buscar faixa de KM para taxa:', err.message);
                }
            }

            // 4. Inserir a nova taxa
            await deliveryFeeRepo.add({
                neighborhood: cleanNeighborhood,
                address: cleanAddress,
                zipCode: formattedCep,
                fee: fee,
                distanceKm: distanceKm
            });
            console.log(`✅ [Sync] Sincronizado novo endereço: CEP ${formattedCep}, Bairro: ${cleanNeighborhood}, Rua: ${cleanAddress}, Distância: ${distanceKm.toFixed(1)} km, Taxa: R$ ${fee.toFixed(2)}`);
        } catch (err) {
            console.error('❌ [Sync] Erro ao processar sincronismo de cliente com taxas de entrega:', err);
        }
    }

    router.get('/clients', authMiddleware, rbac(['basico', 'premium', 'admin']), async (req, res) => {
        try {
            res.json(await clientRepo.getAll());
        } catch (e) {
            console.error('❌ [API] Error fetching clients:', e);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    router.post('/clients', sensitiveLimiter, authMiddleware, rbac(['basico', 'premium', 'admin']), async (req, res) => {
        try {
            const client = await clientRepo.add(req.body);
            await syncClientToDeliveryFee(req.body);
            res.json({ success: true, client });
        } catch (e) {
            if (e.message && e.message.includes('UNIQUE')) {
                return res.status(409).json({ error: 'Telefone já cadastrado para outro cliente.' });
            }
            console.error('❌ [API] Erro ao criar cliente:', e);
            res.status(500).json({ error: 'Erro interno no servidor', message: e.message });
        }
    });

    router.put('/clients/:id', sensitiveLimiter, authMiddleware, rbac(['basico', 'premium', 'admin']), async (req, res) => {
        try {
            const changes = await clientRepo.edit(parseInt(req.params.id), req.body);
            await syncClientToDeliveryFee(req.body);
            res.json({ success: true, changes });
        } catch (e) {
            if (e.message && e.message.includes('UNIQUE')) {
                return res.status(409).json({ error: 'Telefone já cadastrado para outro cliente.' });
            }
            console.error('❌ [API] Erro ao editar cliente:', e);
            res.status(500).json({ error: 'Erro interno no servidor', message: e.message });
        }
    });

    router.delete('/clients/:id', sensitiveLimiter, authMiddleware, rbac(['basico', 'premium', 'admin']), async (req, res) => {
        try {
            const changes = await clientRepo.remove(req.params.id);
            res.json({ success: true, deleted: changes });
        } catch (e) {
            console.error('❌ [API] Error deleting client:', e);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    /**
     * POST /clients/import
     * Importação em lote de clientes a partir de dados do Excel.
     * Body: { clients: [ { name, phone, birth, cep, neighborhood, address, source } ] }
     * Retorna: { success, inserted, skipped, errors }
     */
    router.post('/clients/import', sensitiveLimiter, authMiddleware, rbac(['basico', 'premium', 'admin']), async (req, res) => {
        const { clients: rows } = req.body;

        if (!Array.isArray(rows) || rows.length === 0) {
            return res.status(400).json({ error: 'Payload inválido. Envie um array "clients".' });
        }

        const result = { inserted: 0, skipped: 0, errors: [] };

        for (const row of rows) {
            try {
                // Normaliza telefone para comparação
                const phone = (row.phone || '').replace(/[^\d+]/g, '');
                if (!phone) {
                    result.errors.push({ row, reason: 'Telefone ausente' });
                    continue;
                }

                // Verifica duplicata por telefone
                const existing = await clientRepo.findByIdentifier(phone).catch(() => null);
                if (existing) {
                    result.skipped++;
                    continue;
                }

                const payload = {
                    name:         row.name         || '',
                    phone:        phone,
                    birth:        row.birth         || null,
                    cep:          row.cep           || null,
                    neighborhood: row.neighborhood  || null,
                    address:      row.address       || null,
                    notes:        row.notes         || null,
                    source:       row.source        || 'manual'
                };

                await clientRepo.add(payload);
                await syncClientToDeliveryFee(payload).catch(() => {});
                result.inserted++;
            } catch (e) {
                if (e.message && e.message.includes('UNIQUE')) {
                    result.skipped++;
                } else {
                    result.errors.push({ row, reason: e.message });
                }
            }
        }

        console.log(`📥 [Import] ${result.inserted} inseridos, ${result.skipped} ignorados, ${result.errors.length} erros`);
        res.json({ success: true, ...result });
    });


    // 🛵 DELIVERY FEES ROUTES (🔒 Protected)
    // ==========================================
    router.get('/delivery-fees', authMiddleware, rbac(['basico', 'premium', 'admin']), async (req, res) => {
        try {
            res.json(await deliveryFeeRepo.getAll());
        } catch (e) {
            console.error('❌ [API] Error fetching delivery fees:', e);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    router.post('/delivery-fees/calculate-distance', sensitiveLimiter, authMiddleware, async (req, res) => {
        try {
            const { zipCode, neighborhood, address } = req.body;
            let formatted = null;
            if (zipCode) {
                const clean = zipCode.replace(/[^\d]/g, '');
                if (clean.length === 8) {
                    formatted = `${clean.substring(0, 5)}-${clean.substring(5)}`;
                }
            }

            const cleanNeigh = neighborhood || 'Desconhecido';
            const cleanAddr = address || null;

            let distanceKm = 0.0;
            try {
                const settings = await settingsRepo.get();
                let originCoors = null;
                if (settings.latitude !== undefined && settings.longitude !== undefined && settings.latitude !== null && settings.longitude !== null) {
                    originCoors = { latitude: parseFloat(settings.latitude), longitude: parseFloat(settings.longitude) };
                } else {
                    originCoors = await geocodeAddress(settings.company_street, settings.company_number, settings.company_neighborhood, settings.base_cep);
                }

                let destCoors = await geocodeAddress(cleanAddr, null, cleanNeigh, formatted);
                if (!destCoors && cleanNeigh !== 'Desconhecido') {
                    destCoors = await geocodeAddress(cleanNeigh, null, null, formatted);
                }

                if (originCoors && destCoors) {
                    distanceKm = calculateHaversineDistance(originCoors.latitude, originCoors.longitude, destCoors.latitude, destCoors.longitude);
                } else {
                    distanceKm = getFallbackDistance(cleanAddr || cleanNeigh, formatted || '00000-000');
                }
            } catch (err) {
                console.error('❌ [Distance Calc] Erro no cálculo:', err.message);
                distanceKm = getFallbackDistance(cleanAddr || cleanNeigh, formatted || '00000-000');
            }

            res.json({ success: true, distanceKm: parseFloat(distanceKm.toFixed(1)) });
        } catch (e) {
            console.error('❌ [API] Erro ao calcular distância prévia:', e);
            res.status(500).json({ error: 'Erro ao calcular distância' });
        }
    });

    router.post('/delivery-fees', sensitiveLimiter, authMiddleware, async (req, res) => {
        try {
            const { zipCode } = req.body;
            if (!zipCode) {
                return res.status(400).json({ error: 'CEP é obrigatório.' });
            }
            
            const clean = zipCode.replace(/[^\d]/g, '');
            if (clean.length !== 8) {
                return res.status(400).json({ error: 'CEP inválido. Deve possuir 8 dígitos.' });
            }

            const formatted = `${clean.substring(0, 5)}-${clean.substring(5)}`;
            const existing = await deliveryFeeRepo.findByZipCode(formatted);
            if (existing) {
                return res.status(409).json({ error: 'CEP já cadastrado para outra região.' });
            }

            const neighborhood = req.body.neighborhood || 'Desconhecido';
            const address = req.body.address || null;

            if (neighborhood.trim().length < 3) {
                return res.status(400).json({ error: 'Nome de rua/bairro deve ter pelo menos 3 caracteres.' });
            }

            // --- CÁLCULO DE DISTÂNCIA DA ARENA AO CLIENTE ---
            let distanceKm = 0.0;
            if (req.body.distanceKm !== undefined && req.body.distanceKm !== null && parseFloat(req.body.distanceKm) > 0) {
                distanceKm = parseFloat(req.body.distanceKm);
            } else if (req.body.distance_km !== undefined && req.body.distance_km !== null && parseFloat(req.body.distance_km) > 0) {
                distanceKm = parseFloat(req.body.distance_km);
            } else {
                try {
                    const settings = await settingsRepo.get();
                    let originCoors = null;
                    if (settings.latitude !== undefined && settings.longitude !== undefined && settings.latitude !== null && settings.longitude !== null) {
                        originCoors = { latitude: parseFloat(settings.latitude), longitude: parseFloat(settings.longitude) };
                    } else {
                        originCoors = await geocodeAddress(settings.company_street, settings.company_number, settings.company_neighborhood, settings.base_cep);
                    }

                    let destCoors = await geocodeAddress(address, null, neighborhood, formatted);
                    if (!destCoors) {
                        destCoors = await geocodeAddress(neighborhood, null, null, formatted);
                    }

                    if (originCoors && destCoors) {
                        distanceKm = calculateHaversineDistance(originCoors.latitude, originCoors.longitude, destCoors.latitude, destCoors.longitude);
                    } else {
                        distanceKm = getFallbackDistance(address || neighborhood, formatted);
                    }
                } catch (err) {
                    console.error('❌ [Distance] Erro no cálculo:', err.message);
                    distanceKm = getFallbackDistance(address || neighborhood, formatted);
                }
            }
            // ------------------------------------------------
            
            // Força/valida taxa a partir das faixas de KM se houver faixa ativa correspondente
            let autoFee = req.body.fee;
            if (deliveryRangeRepo && distanceKm > 0) {
                try {
                    const range = await deliveryRangeRepo.findActiveRangeByDistance(distanceKm);
                    if (range) {
                        // Se o operador tentou mandar uma taxa customizada diferente da faixa ativa, rejeita com erro!
                        if (req.body.fee !== undefined && req.body.fee !== null && req.body.fee !== '' && parseFloat(req.body.fee) !== range.fee) {
                            return res.status(400).json({ error: `Esta taxa é controlada automaticamente pela faixa de KM ativa (${range.min_km}km - ${range.max_km}km). O valor esperado é R$ ${range.fee.toFixed(2)}.` });
                        }
                        autoFee = range.fee;
                    }
                } catch (err) {
                    console.error('❌ [API] Erro ao buscar faixa de KM para auto-preencher taxa:', err.message);
                }
            }

            const item = await deliveryFeeRepo.add({
                ...req.body,
                zipCode: formatted,
                neighborhood,
                address,
                distanceKm,
                fee: autoFee !== undefined && autoFee !== null && autoFee !== '' ? parseFloat(autoFee) : 0
            });
            res.json({ success: true, deliveryFee: item });
        } catch (e) {
            if (e.message && e.message.includes('UNIQUE')) {
                return res.status(409).json({ error: 'CEP já cadastrado para outra região.' });
            }
            console.error('❌ [API] Erro ao criar taxa de entrega:', e);
            res.status(500).json({ error: 'Erro interno no servidor', message: e.message });
        }
    });

    router.put('/delivery-fees/:id', sensitiveLimiter, authMiddleware, async (req, res) => {
        try {
            const { zipCode, neighborhood, address, distanceKm, distance_km } = req.body;
            if (neighborhood && neighborhood.trim().length < 3) {
                return res.status(400).json({ error: 'Nome de bairro deve ter pelo menos 3 caracteres.' });
            }

            const originalFee = await deliveryFeeRepo.findById(req.params.id);
            if (!originalFee) {
                return res.status(404).json({ error: 'Taxa de entrega não encontrada.' });
            }

            let formatted = originalFee.zip_code;
            if (zipCode) {
                const clean = zipCode.replace(/[^\d]/g, '');
                if (clean.length !== 8) {
                    return res.status(400).json({ error: 'CEP inválido. Deve possuir 8 dígitos.' });
                }

                formatted = `${clean.substring(0, 5)}-${clean.substring(5)}`;
                const existing = await deliveryFeeRepo.findByZipCode(formatted);
                if (existing && existing.id !== parseInt(req.params.id)) {
                    return res.status(409).json({ error: 'CEP já cadastrado para outra região.' });
                }
                req.body.zipCode = formatted;
            }

            // Recalcula a distância se mudou o endereço ou CEP, contanto que não tenha sido enviada manualmente
            const newNeigh = neighborhood || originalFee.neighborhood;
            const newAddress = address !== undefined ? address : originalFee.address;

            if (distanceKm !== undefined || distance_km !== undefined) {
                req.body.distanceKm = distanceKm !== undefined ? parseFloat(distanceKm) : parseFloat(distance_km);
            } else if (neighborhood !== undefined || zipCode !== undefined || address !== undefined) {
                let calculatedDist = 0.0;
                try {
                    const settings = await settingsRepo.get();
                    let originCoors = null;
                    if (settings.latitude !== undefined && settings.longitude !== undefined && settings.latitude !== null && settings.longitude !== null) {
                        originCoors = { latitude: parseFloat(settings.latitude), longitude: parseFloat(settings.longitude) };
                    } else {
                        originCoors = await geocodeAddress(settings.company_street, settings.company_number, settings.company_neighborhood, settings.base_cep);
                    }

                    let destCoors = await geocodeAddress(newAddress, null, newNeigh, formatted);
                    if (!destCoors && newNeigh) {
                        destCoors = await geocodeAddress(newNeigh, null, null, formatted);
                    }

                    if (originCoors && destCoors) {
                        calculatedDist = calculateHaversineDistance(originCoors.latitude, originCoors.longitude, destCoors.latitude, destCoors.longitude);
                    } else {
                        calculatedDist = getFallbackDistance(newAddress || newNeigh, formatted);
                    }
                } catch (err) {
                    console.error('❌ [Distance] Erro no recálculo:', err.message);
                    calculatedDist = getFallbackDistance(newAddress || newNeigh, formatted);
                }
                req.body.distanceKm = calculatedDist;
            }

            // Força/valida a taxa a partir das faixas de KM se houver faixa ativa correspondente
            const finalDistance = req.body.distanceKm !== undefined ? parseFloat(req.body.distanceKm) : (originalFee.distance_km || 0);
            if (deliveryRangeRepo && finalDistance > 0) {
                try {
                    const range = await deliveryRangeRepo.findActiveRangeByDistance(finalDistance);
                    if (range) {
                        // Se o operador tentou mandar uma taxa customizada diferente da faixa ativa, rejeita com erro!
                        if (req.body.fee !== undefined && req.body.fee !== null && req.body.fee !== '' && parseFloat(req.body.fee) !== range.fee) {
                            return res.status(400).json({ error: `Esta taxa é controlada automaticamente pela faixa de KM ativa (${range.min_km}km - ${range.max_km}km). O valor esperado é R$ ${range.fee.toFixed(2)}.` });
                        }
                        req.body.fee = range.fee;
                    }
                } catch (err) {
                    console.error('❌ [API] Erro ao buscar faixa de KM para forçar taxa:', err.message);
                }
            }

            const changes = await deliveryFeeRepo.edit(parseInt(req.params.id), req.body);
            res.json({ success: true, changes });
        } catch (e) {
            if (e.message && e.message.includes('UNIQUE')) {
                return res.status(409).json({ error: 'CEP já cadastrado para outra região.' });
            }
            console.error('❌ [API] Erro ao editar taxa de entrega:', e);
            res.status(500).json({ error: 'Erro interno no servidor', message: e.message });
        }
    });

    router.delete('/delivery-fees/:id', sensitiveLimiter, authMiddleware, async (req, res) => {
        try {
            const changes = await deliveryFeeRepo.remove(req.params.id);
            res.json({ success: true, deleted: changes });
        } catch (e) {
            console.error('❌ [API] Error deleting delivery fee:', e);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    // ==========================================
    // 📏 DELIVERY RANGES ROUTES (🔒 Protected)
    // ==========================================

    router.get('/delivery-ranges', authMiddleware, async (req, res) => {
        try {
            res.json(await deliveryRangeRepo.getAll());
        } catch (e) {
            console.error('❌ [API] Error fetching delivery ranges:', e);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    router.post('/delivery-ranges', sensitiveLimiter, authMiddleware, async (req, res) => {
        try {
            const { minKm, maxKm, fee } = req.body;
            const min = parseFloat(minKm);
            const max = parseFloat(maxKm);

            if (isNaN(min) || isNaN(max) || min < 0 || max <= 0) {
                return res.status(400).json({ error: 'KM Mínimo e KM Máximo devem ser valores numéricos válidos.' });
            }
            if (min >= max) {
                return res.status(400).json({ error: 'KM Mínimo deve ser menor que KM Máximo.' });
            }

            // Validate overlap
            const overlap = await deliveryRangeRepo.findOverlap(min, max);
            if (overlap) {
                return res.status(409).json({
                    error: `Faixa sobreposta: já existe uma faixa de ${overlap.min_km} a ${overlap.max_km} km.`,
                    conflicting: overlap
                });
            }

            const item = await deliveryRangeRepo.add({
                minKm: min,
                maxKm: max,
                fee: parseFloat(fee) || 0,
                isActive: true
            });
            // Cascata: Recalcula taxas de bairros baseadas nas novas faixas de KM
            await deliveryFeeRepo.recalculateAllFees(deliveryRangeRepo).catch(e => console.error('Erro no cascateamento:', e));
            res.json({ success: true, deliveryRange: item });
        } catch (e) {
            console.error('❌ [API] Error creating delivery range:', e);
            res.status(500).json({ error: 'Erro interno no servidor', message: e.message });
        }
    });

    router.put('/delivery-ranges/:id', sensitiveLimiter, authMiddleware, async (req, res) => {
        try {
            const id = parseInt(req.params.id);
            const { minKm, maxKm, fee } = req.body;

            if (minKm !== undefined && maxKm !== undefined) {
                const min = parseFloat(minKm);
                const max = parseFloat(maxKm);

                if (isNaN(min) || isNaN(max) || min < 0 || max <= 0) {
                    return res.status(400).json({ error: 'KM Mínimo e KM Máximo devem ser valores numéricos válidos.' });
                }
                if (min >= max) {
                    return res.status(400).json({ error: 'KM Mínimo deve ser menor que KM Máximo.' });
                }

                // Validate overlap excluding current record
                const overlap = await deliveryRangeRepo.findOverlap(min, max, id);
                if (overlap) {
                    return res.status(409).json({
                        error: `Faixa sobreposta: já existe uma faixa de ${overlap.min_km} a ${overlap.max_km} km.`,
                        conflicting: overlap
                    });
                }
            }

            const changes = await deliveryRangeRepo.edit(id, req.body);
            // Cascata: Recalcula taxas de bairros baseadas nas novas faixas de KM
            await deliveryFeeRepo.recalculateAllFees(deliveryRangeRepo).catch(e => console.error('Erro no cascateamento:', e));
            res.json({ success: true, changes });
        } catch (e) {
            console.error('❌ [API] Error updating delivery range:', e);
            res.status(500).json({ error: 'Erro interno no servidor', message: e.message });
        }
    });

    router.patch('/delivery-ranges/:id/toggle', sensitiveLimiter, authMiddleware, async (req, res) => {
        try {
            const id = parseInt(req.params.id);
            const { isActive } = req.body;

            if (isActive === undefined) {
                return res.status(400).json({ error: 'Campo isActive é obrigatório.' });
            }

            const changes = await deliveryRangeRepo.toggleActive(id, isActive);
            // Cascata: Recalcula taxas de bairros baseadas nas novas faixas de KM
            await deliveryFeeRepo.recalculateAllFees(deliveryRangeRepo).catch(e => console.error('Erro no cascateamento:', e));
            res.json({ success: true, changes });
        } catch (e) {
            console.error('❌ [API] Error toggling delivery range:', e);
            res.status(500).json({ error: 'Erro interno no servidor', message: e.message });
        }
    });

    router.delete('/delivery-ranges/:id', sensitiveLimiter, authMiddleware, async (req, res) => {
        try {
            const changes = await deliveryRangeRepo.remove(req.params.id);
            // Cascata: Recalcula taxas de bairros baseadas nas novas faixas de KM
            await deliveryFeeRepo.recalculateAllFees(deliveryRangeRepo).catch(e => console.error('Erro no cascateamento:', e));
            res.json({ success: true, deleted: changes });
        } catch (e) {
            console.error('❌ [API] Error deleting delivery range:', e);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    router.post('/clients/sync', authMiddleware, async (req, res) => {
        if (!isClientReady()) {
            if (process.env.NODE_ENV === 'development') {
                // Modo teste/desenvolvimento: simula contatos
                const mockContacts = [
                    { name: 'Ana Silva', phone: '5511999998888', jid: '5511999998888@c.us', source: 'whatsapp' },
                    { name: 'Bruno Oliveira', phone: '5521988887777', jid: '5521988887777@c.us', source: 'whatsapp' },
                    { name: 'Carlos Santos', phone: '5531977776666', jid: '5531977776666@c.us', source: 'whatsapp' }
                ];
                let addedCount = 0;
                for (const contact of mockContacts) {
                    const existing = await clientRepo.findByIdentifier(contact.phone);
                    if (!existing) {
                        await clientRepo.add(contact);
                        addedCount++;
                    }
                }
                return res.json({ success: true, message: `Sincronização concluída (Modo Teste). ${addedCount} novos contatos adicionados.`, addedCount });
            }
            return res.status(503).json({ error: 'WhatsApp desconectado. Conecte o WhatsApp para sincronizar.' });
        }
        try {
            const client = getClient();
            const allContacts = await client.getContacts();
            const filtered = allContacts
                .filter(c => c.isWAContact && !c.isGroup && c.id.server === 'c.us')
                .map(c => ({
                    name: c.name || c.pushname || 'Sem nome',
                    phone: c.number || '',
                    jid: c.id._serialized,
                    source: 'whatsapp'
                }));

            let addedCount = 0;
            for (const contact of filtered) {
                const existing = await clientRepo.findByIdentifier(contact.phone);
                if (!existing) {
                    await clientRepo.add(contact);
                    addedCount++;
                }
            }

            res.json({ success: true, message: `Sincronização concluída. ${addedCount} novos contatos adicionados.`, addedCount });
        } catch (e) {
            console.error('❌ [API] Error syncing clients:', e);
            res.status(500).json({ error: 'Erro ao sincronizar contatos.' });
        }
    });

    router.post('/clients/clear-cache', authMiddleware, async (req, res) => {
        try {
            res.json({ success: true, message: 'Cache de contatos limpo com sucesso.' });
        } catch (e) {
            console.error('❌ [API] Error clearing cache:', e);
            res.status(500).json({ error: 'Erro ao limpar cache.' });
        }
    });

    // ==========================================
    // 👥 WHATSAPP CHATS & MESSAGES ROUTES (🔒 Protected)
    // ==========================================
    router.get('/chats', authMiddleware, requireChatModule, async (req, res) => {
        if (!isClientReady()) {
            return res.json([]);
        }
        try {
            const client = getClient();
            const chats = await client.getChats();
            
            const formattedChats = chats
                .filter(chat => !chat.isGroup && chat.id.server === 'c.us')
                .map(chat => {
                    let preview = '';
                    let time = '';
                    if (chat.lastMessage) {
                        preview = chat.lastMessage.body || '';
                        const date = new Date(chat.lastMessage.timestamp * 1000);
                        time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                    }
                    return {
                        id: chat.id._serialized,
                        name: chat.name || 'Sem nome',
                        unreadCount: chat.unreadCount || 0,
                        time: time || 'agora',
                        preview: preview
                    };
                });
            
            res.json(formattedChats);
        } catch (e) {
            console.error('❌ [API] Error fetching chats:', e);
            res.status(500).json({ error: 'Erro ao buscar conversas no WhatsApp.' });
        }
    });

    router.get('/chats/:jid/messages', authMiddleware, requireChatModule, async (req, res) => {
        const { jid } = req.params;
        if (!isClientReady()) {
            return res.json([]);
        }
        try {
            if (!jid || jid.startsWith('0@') || jid === '0') {
                return res.json([]);
            }

            const client = getClient();
            const chat = await client.getChatById(jid).catch(() => null);
            if (!chat) {
                return res.json([]);
            }
            
            const messages = await chat.fetchMessages({ limit: 50 }).catch(() => []);
            
            const formattedMessages = messages.map(msg => ({
                id: msg.id._serialized,
                body: msg.body || '',
                from: msg.from,
                to: msg.to,
                fromMe: msg.fromMe,
                timestamp: msg.timestamp
            }));
            
            res.json(formattedMessages);
        } catch (e) {
            console.error(`❌ [API] Error fetching messages for ${jid}:`, e);
            res.json([]);
        }
    });

    // ==========================================
    // 👥 WHATSAPP CONTACTS ROUTES (🔒 Protected)
    // ==========================================
    router.get('/contacts', authMiddleware, requireChatModule, async (req, res) => {
        // // console.log('📡 [API] GET /api/contacts');
        
        if (!isClientReady()) {
            return res.json([]);
        }

        try {
            const client = getClient();
            const allContacts = await client.getContacts();

            // Filter: WA Contacts only, No Groups, Individual server only
            const filtered = allContacts
                .filter(c => c.isWAContact && !c.isGroup && c.id.server === 'c.us')
                .map(c => ({
                    id: c.id._serialized,
                    name: c.name || c.pushname || 'Sem nome',
                    pushname: c.pushname || '',
                    number: c.number || ''
                }))
                // Sort alphabetically by name
                .sort((a, b) => a.name.localeCompare(b.name))
                // Limit to 200 to prevent frontend lag
                .slice(0, 200);

            res.json(filtered);
        } catch (e) {
            console.error('❌ [API] Error fetching contacts:', e);
            res.status(500).json({ error: 'Erro ao buscar contatos no WhatsApp.' });
        }
    });

    // ==========================================
    // 🧠 RAG STATUS ROUTE (🔒 Protected)
    // ==========================================
    router.get('/rag/status', authMiddleware, async (req, res) => {
        try {
            const rawStats = await ragRepo.getStats();
            
            // Format the statistics grouped by source_type
            const stats = {
                totalChunks: 0,
                bySource: {}
            };
            
            for (const item of rawStats) {
                stats.totalChunks += item.count;
                if (!stats.bySource[item.source_type]) {
                    stats.bySource[item.source_type] = {};
                }
                stats.bySource[item.source_type][item.source_id] = item.count;
            }
            
            res.json(stats);
        } catch (e) {
            console.error('❌ [API] Error fetching RAG stats:', e);
            res.status(500).json({ error: 'Erro interno ao buscar estatísticas de RAG.' });
        }
    });

    // ==========================================
    // 📦 ORDERS ROUTE (🔒 Protected)
    // ==========================================
    router.get('/orders', authMiddleware, async (req, res) => {
        try {
            const orders = await orderRepo.getAll();
            res.json(orders);
        } catch (e) {
            console.error('❌ [API] Error fetching orders:', e);
            res.status(500).json({ error: 'Erro interno ao buscar pedidos.' });
        }
    });

    router.post('/orders', authMiddleware, async (req, res) => {
        try {
            const result = await orderRepo.create(req.body);
            // Broadcast new order to all connected clients
            io.emit('new_order', result);
            res.status(201).json(result);
        } catch (e) {
            console.error('❌ [API] Error creating order:', e);
            res.status(500).json({ error: 'Erro interno ao criar pedido.' });
        }
    });

    router.put('/orders/:id/status', authMiddleware, async (req, res) => {
        try {
            const { status } = req.body;
            if (!['novo', 'preparo', 'entrega', 'entregue'].includes(status)) {
                return res.status(400).json({ error: 'Status inválido' });
            }
            await orderRepo.updateStatus(req.params.id, status);
            // Broadcast order status change
            io.emit('order_status_updated', { id: req.params.id, status });
            res.json({ success: true });
        } catch (e) {
            console.error('❌ [API] Error updating order status:', e);
            res.status(500).json({ error: 'Erro interno ao atualizar status do pedido.' });
        }
    });

    // ==========================================
    // 🍴 CATALOG ROUTES (Zod Validated)
    // ==========================================
    
    // GET: Listar todos os itens
    router.get('/catalog', async (req, res) => {
        try {
            const items = await catalogRepo.findAll();
            res.json(items);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // GET: Listar todas as categorias cadastradas no banco
    router.get('/catalog/categories', async (req, res) => {
        try {
            const categories = await catalogRepo.findAllCategories();
            res.json(categories);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // POST: Criar nova categoria no catálogo (Protegido)
    router.post('/catalog/categories', authMiddleware, async (req, res) => {
        try {
            const { nome } = req.body;
            if (!nome || !nome.trim()) {
                return res.status(400).json({ error: "Nome da categoria é obrigatório." });
            }
            const trimmed = nome.trim();
            const existing = await catalogRepo.findCategoryByName(trimmed);
            if (existing) {
                return res.status(409).json({ error: `A categoria "${trimmed}" já existe.` });
            }
            const newCat = await catalogRepo.createCategory(trimmed);
            res.status(201).json(newCat);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // PUT: Editar categoria (Protegido)
    router.put('/catalog/categories/:id', authMiddleware, async (req, res) => {
        try {
            const { nome } = req.body;
            if (!nome || !nome.trim()) {
                return res.status(400).json({ error: "Nome da categoria é obrigatório." });
            }
            const trimmed = nome.trim();
            const existing = await catalogRepo.findCategoryByName(trimmed);
            if (existing && existing.id !== parseInt(req.params.id, 10)) {
                return res.status(409).json({ error: `A categoria "${trimmed}" já existe.` });
            }
            const updated = await catalogRepo.updateCategory(parseInt(req.params.id, 10), trimmed);
            res.json(updated);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // DELETE: Excluir categoria (Protegido)
    router.delete('/catalog/categories/:id', authMiddleware, async (req, res) => {
        try {
            const success = await catalogRepo.deleteCategory(parseInt(req.params.id, 10));
            if (!success) return res.status(404).json({ error: "Categoria não encontrada" });
            res.json({ success: true });
        } catch (err) {
            if (err.message && err.message.includes('produtos vinculados')) {
                return res.status(400).json({ error: err.message });
            }
            res.status(500).json({ error: err.message });
        }
    });

    // GET: Listar apenas adicionais
    router.get('/catalog/adicionais', async (req, res) => {
        try {
            const adicionais = await catalogRepo.findAdicionais();
            res.json(adicionais);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // POST: Criar novo item de cardápio (Protegido)
    router.post('/catalog', authMiddleware, async (req, res) => {
        try {
            const validData = catalogItemSchema.parse(req.body);
            
            // Resolução de categoria de banco e compatibilidade com nome string
            if (validData.categoria_id) {
                const category = await catalogRepo.findCategoryById(validData.categoria_id);
                if (category) {
                    validData.categoria = category.nome;
                }
            } else if (validData.categoria) {
                const trimmed = validData.categoria.trim();
                let category = await catalogRepo.findCategoryByName(trimmed);
                if (!category) {
                    category = await catalogRepo.createCategory(trimmed);
                }
                validData.categoria_id = category.id;
                validData.categoria = category.nome;
            }

            if (validData.cod_pdv) {
                const existing = await catalogRepo.findByPdv(validData.cod_pdv);
                if (existing) {
                    return res.status(409).json({ error: `Código PDV "${validData.cod_pdv}" já cadastrado para o item "${existing.nome}".` });
                }
            }
            const newItem = await catalogRepo.create(validData);
            await syncCatalogItemToRAG(newItem);
            res.status(201).json(newItem);
        } catch (err) {
            if (err instanceof z.ZodError) return res.status(400).json({ errors: err.errors });
            res.status(500).json({ error: err.message });
        }
    });

    // PUT: Atualizar item (Protegido)
    router.put('/catalog/:id', authMiddleware, async (req, res) => {
        try {
            const validData = catalogItemSchema.parse(req.body);
            
            // Resolução de categoria de banco e compatibilidade com nome string
            if (validData.categoria_id) {
                const category = await catalogRepo.findCategoryById(validData.categoria_id);
                if (category) {
                    validData.categoria = category.nome;
                }
            } else if (validData.categoria) {
                const trimmed = validData.categoria.trim();
                let category = await catalogRepo.findCategoryByName(trimmed);
                if (!category) {
                    category = await catalogRepo.createCategory(trimmed);
                }
                validData.categoria_id = category.id;
                validData.categoria = category.nome;
            }

            if (validData.cod_pdv) {
                const existing = await catalogRepo.findByPdv(validData.cod_pdv);
                if (existing && existing.id !== parseInt(req.params.id, 10)) {
                    return res.status(409).json({ error: `Código PDV "${validData.cod_pdv}" já cadastrado para outro item ("${existing.nome}").` });
                }
            }
            const updatedItem = await catalogRepo.update(req.params.id, validData);
            if (!updatedItem) return res.status(404).json({ error: "Item não encontrado" });
            await syncCatalogItemToRAG(updatedItem);
            res.json(updatedItem);
        } catch (err) {
            if (err instanceof z.ZodError) return res.status(400).json({ errors: err.errors });
            res.status(500).json({ error: err.message });
        }
    });

    // DELETE: Remover item (Protegido)
    router.delete('/catalog/:id', authMiddleware, async (req, res) => {
        try {
            const success = await catalogRepo.delete(req.params.id);
            if (!success) return res.status(404).json({ error: "Item não encontrado" });
            await ragRepo.deleteChunksBySource('catalog', req.params.id.toString()).catch(() => {});
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // PATCH: Alternar disponibilidade rápida (Protegido)
    router.patch('/catalog/:id/toggle', authMiddleware, async (req, res) => {
        try {
            const updatedStatus = await catalogRepo.toggleDisponivel(req.params.id);
            const fullItem = await catalogRepo.findById(req.params.id);
            if (fullItem) {
                await syncCatalogItemToRAG(fullItem);
            }
            res.json(updatedStatus);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // ==========================================
    // 🧠 RAG ADDRESS INGESTION & LOOKUP ROUTES (🔒 Protected)
    // ==========================================
    
    // POST: Salvar lote de endereços importados na memória RAG (Mesclando e atualizando dados existentes)
    router.post('/rag/upload-address-batch', authMiddleware, async (req, res) => {
        try {
            const { sourceId, chunks } = req.body;
            if (!sourceId || !Array.isArray(chunks)) {
                return res.status(400).json({ error: 'Parâmetros sourceId ou chunks inválidos.' });
            }
            if (!ragRepo) {
                return res.status(503).json({ error: 'Serviço de RAG não disponível.' });
            }

            // Funções auxiliares para parse e normalização
            function parseAddressChunk(content) {
                const parts = content.split(' | ');
                const data = {};
                for (const part of parts) {
                    const colonIndex = part.indexOf(':');
                    if (colonIndex !== -1) {
                        const key = part.substring(0, colonIndex).trim().toLowerCase();
                        const val = part.substring(colonIndex + 1).trim();
                        data[key] = val;
                    }
                }
                return {
                    cep: data.cep || '',
                    bairro: data.bairro || '',
                    rua: data.rua || '',
                    coordenadas: data.coordenadas || '',
                    taxa: data.taxa || ''
                };
            }

            function normalizeStr(str) {
                if (!str) return '';
                return str.toLowerCase()
                    .normalize('NFD')
                    .replace(/[\u0300-\u036f]/g, '')
                    .replace(/[^a-z0-9]/g, '')
                    .trim();
            }

            // Recupera todos os chunks de endereços salvos atualmente para esta empresa
            const existingRows = await ragRepo.db.all(
                `SELECT id, content FROM rag_chunks WHERE company_id = ? AND source_type = 'address'`,
                [ragRepo.companyId]
            );

            // Mapeia os existentes parseados para facilitar a busca
            const parsedExisting = existingRows.map(row => ({
                id: row.id,
                content: row.content,
                parsed: parseAddressChunk(row.content)
            }));

            let newInsertCount = 0;
            let mergeCount = 0;

            await ragRepo.db.transaction(async () => {
                for (const newChunk of chunks) {
                    const newParsed = parseAddressChunk(newChunk);
                    const cleanNewCep = normalizeStr(newParsed.cep);
                    const cleanNewRua = normalizeStr(newParsed.rua);
                    const cleanNewBairro = normalizeStr(newParsed.bairro);

                    // Achar se existe o mesmo endereço
                    let match = null;
                    if (cleanNewCep && cleanNewCep.length === 8) {
                        match = parsedExisting.find(ex => normalizeStr(ex.parsed.cep) === cleanNewCep);
                    }
                    if (!match && cleanNewRua && cleanNewBairro) {
                        match = parsedExisting.find(ex => 
                            normalizeStr(ex.parsed.rua) === cleanNewRua && 
                            normalizeStr(ex.parsed.bairro) === cleanNewBairro
                        );
                    }

                    if (match) {
                        // Mescla os dados: mantém os existentes e atualiza com os novos caso falte algo
                        const merged = {
                            cep: match.parsed.cep || newParsed.cep,
                            bairro: match.parsed.bairro || newParsed.bairro,
                            rua: match.parsed.rua || newParsed.rua,
                            coordenadas: match.parsed.coordenadas || newParsed.coordenadas,
                            taxa: match.parsed.taxa || newParsed.taxa
                        };

                        // Reconstrói a string do chunk
                        const mergedParts = [];
                        if (merged.cep) mergedParts.push(`CEP: ${merged.cep}`);
                        if (merged.bairro) mergedParts.push(`Bairro: ${merged.bairro}`);
                        if (merged.rua) mergedParts.push(`Rua: ${merged.rua}`);
                        if (merged.coordenadas) mergedParts.push(`Coordenadas: ${merged.coordenadas}`);
                        if (merged.taxa) mergedParts.push(`Taxa: ${merged.taxa}`);

                        const mergedContent = mergedParts.join(' | ');

                        // Se o conteúdo de fato mudou, atualiza no banco
                        if (mergedContent !== match.content) {
                            await ragRepo.db.run(
                                `UPDATE rag_chunks SET content = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
                                [mergedContent, match.id]
                            );
                            
                            // Atualiza a nossa lista local para os próximos loops
                            match.content = mergedContent;
                            match.parsed = merged;
                            mergeCount++;
                        }
                    } else {
                        // Não encontrou correspondente: insere um novo chunk
                        // Descobre o próximo index para o source_id
                        const idxRow = await ragRepo.db.get(
                            `SELECT MAX(chunk_index) as max_idx FROM rag_chunks WHERE company_id = ? AND source_type = 'address' AND source_id = ?`,
                            [ragRepo.companyId, sourceId]
                        );
                        const nextIdx = (idxRow && idxRow.max_idx !== null) ? idxRow.max_idx + 1 : 0;

                        await ragRepo.create({
                            source_type: 'address',
                            source_id: sourceId,
                            chunk_index: nextIdx,
                            content: newChunk
                        });
                        newInsertCount++;
                    }
                }
            });

            res.json({ success: true, inserted: newInsertCount, merged: mergeCount, total: chunks.length });
        } catch (e) {
            console.error('❌ [API] Erro ao importar lote de endereços no RAG:', e);
            res.status(500).json({ error: 'Erro interno ao salvar lote de endereços.' });
        }
    });

    // GET: Buscar endereço na memória local do RAG para autocompletar e bypass de APIs de terceiros
    router.get('/rag/lookup-address', authMiddleware, async (req, res) => {
        try {
            const { query } = req.query;
            if (!query || !query.trim()) {
                return res.json({ success: false, results: [] });
            }
            if (!ragRepo) {
                return res.status(503).json({ error: 'Serviço de RAG não disponível.' });
            }

            const cleanQuery = query.replace(/\D/g, '');
            let matches = [];

            if (cleanQuery.length === 8) {
                // Se for busca direta por CEP (8 dígitos numéricos)
                const searchTerms = [
                    `${cleanQuery.substring(0, 5)}-${cleanQuery.substring(5)}`,
                    cleanQuery
                ];
                for (const term of searchTerms) {
                    const termMatches = await ragRepo.db.all(
                        `SELECT content FROM rag_chunks WHERE company_id = ? AND source_type = 'address' AND content LIKE ? ORDER BY id ASC LIMIT 10`,
                        [ragRepo.companyId, `%${term}%`]
                    );
                    matches = matches.concat(termMatches);
                }
            } else {
                // Busca inteligente por palavras-chave (tokens) para suportar abreviações (ex: R. versus Rua)
                const words = query
                    .replace(/[^a-zA-Z0-9áéíóúâêîôûãõçÁÉÍÓÚÂÊÎÔÛÃÕÇ\s-]/g, '') // Mantém hifens e acentos comuns
                    .split(/\s+/)
                    .map(w => w.trim())
                    .filter(w => {
                        const low = w.toLowerCase();
                        // Filtra termos comuns genéricos que poluem a busca
                        return w.length >= 2 && !['de', 'do', 'da', 'em', 'para', 'com', 'rua', 'avenida', 'travessa', 'alameda', 'al', 'av', 'trav'].includes(low);
                    });

                if (words.length > 0) {
                    const sqlConditions = words.map(() => "content LIKE ?").join(" AND ");
                    const sqlParams = [ragRepo.companyId, ...words.map(w => `%${w}%`)];
                    
                    const tokenMatches = await ragRepo.db.all(
                        `SELECT content FROM rag_chunks WHERE company_id = ? AND source_type = 'address' AND ${sqlConditions} ORDER BY id ASC LIMIT 10`,
                        sqlParams
                    );
                    matches = matches.concat(tokenMatches);
                }

                // Fallback: Se não achou por palavras combinadas, faz a busca pelo termo inteiro sem pontos
                if (matches.length === 0) {
                    const cleanStreetQuery = query.replace(/\./g, '').trim();
                    const fallbackMatches = await ragRepo.db.all(
                        `SELECT content FROM rag_chunks WHERE company_id = ? AND source_type = 'address' AND content LIKE ? ORDER BY id ASC LIMIT 10`,
                        [ragRepo.companyId, `%${cleanStreetQuery}%`]
                    );
                    matches = matches.concat(fallbackMatches);
                }
            }

            // Filtrar duplicados se existirem
            const uniqueContents = [...new Set(matches.map(m => m.content))];

            function parseAddressChunk(content) {
                const parts = content.split(' | ');
                const data = {};
                for (const part of parts) {
                    const colonIndex = part.indexOf(':');
                    if (colonIndex !== -1) {
                        const key = part.substring(0, colonIndex).trim().toLowerCase();
                        const val = part.substring(colonIndex + 1).trim();
                        data[key] = val;
                    }
                }
                
                let latitude = null;
                let longitude = null;
                if (data.coordenadas) {
                    const coords = data.coordenadas.split(',');
                    if (coords.length === 2) {
                        latitude = parseFloat(coords[0].trim());
                        longitude = parseFloat(coords[1].trim());
                    }
                }
                
                return {
                    cep: data.cep || '',
                    bairro: data.bairro || '',
                    rua: data.rua || '',
                    latitude,
                    longitude,
                    taxa: data.taxa ? parseFloat(data.taxa) : null
                };
            }

            const parsedResults = uniqueContents.map(parseAddressChunk);
            res.json({ success: parsedResults.length > 0, results: parsedResults });
        } catch (e) {
            console.error('❌ [API] Erro ao buscar endereço no RAG:', e);
            res.status(500).json({ error: 'Erro interno ao buscar endereço.' });
        }
    });

    // Batch Ingest inicial de itens do cardápio e endereço no RAG
    if (ragRepo && ragService) {
        (async () => {
            try {
                // Sincronizar catálogo
                if (catalogRepo) {
                    const items = await catalogRepo.findAll();
                    let syncCount = 0;
                    for (const item of items) {
                        if (item.disponivel === 1) {
                            await syncCatalogItemToRAG(item);
                            syncCount++;
                        }
                    }
                    console.log(`✅ [RAG Catalog Sync Startup] ${syncCount} itens de catálogo indexados no RAG.`);
                }
                
                // Sincronizar endereço da empresa
                if (settingsRepo) {
                    const config = await settingsRepo.get();
                    await ragService.syncAddressToRag(config);
                    console.log('✅ [RAG Address Sync Startup] Endereço da empresa sincronizado no RAG.');
                }

                // Sincronizar FAQs da Central de Ajuda
                if (knowledgeRepo) {
                    const faqs = await knowledgeRepo.getAll();
                    const faqList = (faqs || []).filter(item => item.category === 'faq');
                    let syncFaqCount = 0;
                    for (const faq of faqList) {
                        const rawText = `Pergunta/Palavra-chave: ${faq.keyword}\nRespostas/Informações: ${faq.response}`;
                        const chunks = ragService.generateSemanticChunks(rawText);
                        await ragRepo.saveChunks('faq', faq.id.toString(), chunks);
                        syncFaqCount++;
                    }
                    console.log(`✅ [RAG FAQ Sync Startup] ${syncFaqCount} FAQs da Central de Ajuda indexados no RAG.`);
                }
            } catch (err) {
                console.error('❌ [RAG Startup Sync] Falha na indexação inicial:', err);
            }
        })();
    }

    // ==========================================
    // 👤 USERS MANAGEMENT ROUTES (🔒 Admin Only)
    // ==========================================

    /**
     * GET /users — List all users (without password_hash)
     */
    router.get('/users', authMiddleware, rbac(['admin']), async (req, res) => {
        try {
            const users = await userRepo.listAll();
            res.json(users);
        } catch (e) {
            console.error('❌ [API] Error fetching users:', e);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    /**
     * POST /users — Create a new user
     * Body: { name, email, password, role }
     */
    router.post('/users', sensitiveLimiter, authMiddleware, rbac(['admin']), async (req, res) => {
        try {
            const { name, email, password, role } = req.body;

            if (!name || !email || !password || !role) {
                return res.status(400).json({ error: 'Campos obrigatórios: name, email, password, role.' });
            }

            const validRoles = ['basico', 'premium', 'admin'];
            if (!validRoles.includes(role)) {
                return res.status(400).json({ error: `Role inválido. Use: ${validRoles.join(', ')}.` });
            }

            const AuthService = require('../services/AuthService');
            const password_hash = await AuthService.hashPassword(password);

            const user = await userRepo.create({ name, email, password_hash, role });
            res.status(201).json({ success: true, user });
        } catch (e) {
            if (e.message && e.message.includes('UNIQUE')) {
                return res.status(409).json({ error: 'E-mail já cadastrado para outro usuário.' });
            }
            console.error('❌ [API] Error creating user:', e);
            res.status(500).json({ error: 'Erro interno no servidor', message: e.message });
        }
    });

    /**
     * PUT /users/:id — Update user name and/or role
     * Body: { name?, role? }
     */
    router.put('/users/:id', sensitiveLimiter, authMiddleware, rbac(['admin']), async (req, res) => {
        try {
            const id = parseInt(req.params.id);
            const { name, role } = req.body;

            if (role) {
                const validRoles = ['basico', 'premium', 'admin'];
                if (!validRoles.includes(role)) {
                    return res.status(400).json({ error: `Role inválido. Use: ${validRoles.join(', ')}.` });
                }
            }

            const changes = await userRepo.update(id, { name, role });
            if (changes === 0) {
                return res.status(404).json({ error: 'Usuário não encontrado.' });
            }
            res.json({ success: true, changes });
        } catch (e) {
            console.error('❌ [API] Error updating user:', e);
            res.status(500).json({ error: 'Erro interno no servidor', message: e.message });
        }
    });

    /**
     * PATCH /users/:id/toggle — Toggle is_active flag
     */
    router.patch('/users/:id/toggle', sensitiveLimiter, authMiddleware, rbac(['admin']), async (req, res) => {
        try {
            const id = parseInt(req.params.id);

            // Prevent admin from deactivating their own account
            if (id === req.user?.id) {
                return res.status(400).json({ error: 'Você não pode desativar a própria conta.' });
            }

            const changes = await userRepo.toggleActive(id);
            if (changes === 0) {
                return res.status(404).json({ error: 'Usuário não encontrado.' });
            }
            res.json({ success: true, changes });
        } catch (e) {
            console.error('❌ [API] Error toggling user:', e);
            res.status(500).json({ error: 'Erro interno no servidor', message: e.message });
        }
    });

    /**
     * DELETE /users/:id — Hard delete a user
     */
    router.delete('/users/:id', sensitiveLimiter, authMiddleware, rbac(['admin']), async (req, res) => {
        try {
            const id = parseInt(req.params.id);

            // Prevent self-deletion
            if (id === req.user?.id) {
                return res.status(400).json({ error: 'Você não pode excluir a própria conta.' });
            }

            const changes = await userRepo.delete(id);
            if (changes === 0) {
                return res.status(404).json({ error: 'Usuário não encontrado.' });
            }
            res.json({ success: true, deleted: changes });
        } catch (e) {
            console.error('❌ [API] Error deleting user:', e);
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });

    return router;
}

module.exports = { createApiRouter };
