import { chromium, type Browser } from 'playwright';
import type { BrowserChoice } from './config.js';

const LABEL: Record<Exclude<BrowserChoice, 'auto'>, string> = {
  chromium: 'Chromium（Playwright同梱）',
  chrome: 'Google Chrome',
  msedge: 'Microsoft Edge',
};

/**
 * ブラウザを起動する。auto は 同梱Chromium → Chrome → Edge の順に試す。
 * Windows には Edge が標準で入っているので、追加ダウンロードなしでも動く。
 */
export async function launchBrowser(choice: BrowserChoice, headless: boolean): Promise<{ browser: Browser; label: string }> {
  const order: Exclude<BrowserChoice, 'auto'>[] = choice === 'auto' ? ['chromium', 'chrome', 'msedge'] : [choice];
  const errors: string[] = [];
  for (const c of order) {
    try {
      const browser = await chromium.launch({ headless, channel: c === 'chromium' ? undefined : c });
      return { browser, label: LABEL[c] };
    } catch (e: any) {
      errors.push(`${LABEL[c]}: ${String(e?.message ?? e).split('\n')[0]}`);
    }
  }
  throw new Error(
    'ブラウザを起動できませんでした。Google Chrome をインストールするか、`npx playwright install chromium` を実行してください。\n' + errors.join('\n'),
  );
}
