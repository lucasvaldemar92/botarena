const { test, expect } = require('@playwright/test');

test.describe('Identidade Visual - Cor do texto "Arena" na sidebar (Card #9)', () => {
    const backendUrl = process.env.BOTARENA_URL || 'http://localhost:3000';
    const adminEmail = process.env.ADMIN_EMAIL || 'admin@botarena.local';
    const adminPassword = process.env.ADMIN_PASSWORD || 'Admin@BotArena1';

    test.beforeEach(async ({ page }) => {
        await page.goto(`${backendUrl}/index.html`);
        await page.fill('#email', adminEmail);
        await page.fill('#password', adminPassword);
        await page.click('#submit-btn');
        await expect(page).toHaveURL(/.*(dashboard|painel-administrativo).*/, { timeout: 10000 });
    });

    test('Deve exibir "Arena" em azul marinho na sidebar preservando --accent-green e link do logo', async ({ page }) => {
        const logoLink = page.locator('.sidebar__logo');
        const arenaSpan = page.locator('.sidebar__logo span');

        await expect(logoLink).toBeVisible();
        await expect(logoLink).toHaveAttribute('href', '/dashboard/whatsapp');
        await expect(arenaSpan).toBeVisible();
        await expect(arenaSpan).toHaveText('Arena');

        const styles = await page.evaluate(() => {
            const rootStyle = getComputedStyle(document.documentElement);
            const spanEl = document.querySelector('.sidebar__logo span');
            const spanStyle = getComputedStyle(spanEl);
            return {
                accentGreen: rootStyle.getPropertyValue('--accent-green').trim().toLowerCase(),
                brandArenaNavy: rootStyle.getPropertyValue('--brand-arena-navy').trim().toLowerCase(),
                backgroundImage: spanStyle.backgroundImage,
                color: spanStyle.color,
            };
        });

        // 1. Garante que --accent-green não foi alterado (sem regressão nos elementos verdes)
        expect(styles.accentGreen).toBe('#25d366');

        // 2. Garante que existe token dedicado em azul marinho
        expect(styles.brandArenaNavy).not.toBe('');

        // 3. Garante que o gradiente verde anterior foi removido e azul marinho está aplicado
        expect(styles.backgroundImage).not.toContain('rgb(37, 211, 102)');
        expect(styles.backgroundImage).not.toContain('rgb(0, 168, 132)');
        expect(styles.backgroundImage).toContain('linear-gradient');
        expect(styles.backgroundImage).toMatch(/rgb\(\s*(29|30|37|59|96),\s*(58|78|99|130|165),\s*(138|191|216|235|246|250)\s*\)/);
    });
});
