/** 端末の切り替え（UA・画面サイズ・タッチ）。中身は Chromium のエンジンで、各端末の見え方を真似る */
import { devices, type BrowserContextOptions } from 'playwright';
import type { AuditConfig } from './config.js';

export type DeviceChoice = 'pc' | 'iphone' | 'android';
export const DEVICES: DeviceChoice[] = ['pc', 'iphone', 'android'];
export const DEVICE_LABEL: Record<DeviceChoice, string> = { pc: 'PC', iphone: 'iPhone', android: 'Android' };
const PRESET: Record<DeviceChoice, string> = { pc: 'Desktop Chrome', iphone: 'iPhone 15', android: 'Pixel 7' };

export function contextOptionsFor(cfg: AuditConfig): BrowserContextOptions {
  const d = devices[PRESET[cfg.device]];
  const base: BrowserContextOptions = cfg.device === 'pc'
    // PCは画面サイズを設定で変えられる。UAは HeadlessChrome を含まない通常のChromeにする
    ? { userAgent: d.userAgent, viewport: cfg.viewport }
    : { userAgent: d.userAgent, viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, isMobile: d.isMobile, hasTouch: d.hasTouch };
  if (cfg.userAgent?.trim()) base.userAgent = cfg.userAgent.trim();
  return base;
}

export const isDevice = (v: unknown): v is DeviceChoice => typeof v === 'string' && (DEVICES as string[]).includes(v);
