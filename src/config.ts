import { existsSync } from 'node:fs';

/**
 * All configuration comes from the environment (.env is loaded when present).
 * Secrets have no defaults: a missing one stops startup with a message naming it.
 */
export interface AppConfig {
  port: number;
  /** Public URL the marketplaces call; Shopee signs the full callback URL. */
  publicBaseUrl: string;
  adminToken: string;
  websiteApiToken: string;
  provider: {
    /** "fake" = in-process simulator (no credentials needed), "http" = the real API. */
    mode: 'fake' | 'http';
    baseUrl: string;
    accountId: string;
    secret: string;
    webhookSecret: string;
    timeoutMs: number;
  };
  marketplaces: {
    /** "fake" = in-memory stub, "http" = real Shopee/Lazada calls. */
    mode: 'fake' | 'http';
    shopee: { baseUrl: string; partnerId: string; partnerKey: string; shopId: string; accessToken: string };
    lazada: { baseUrl: string; appKey: string; appSecret: string; accessToken: string };
  };
}

export function loadDotEnv(path = '.env'): void {
  if (existsSync(path)) process.loadEnvFile(path);
}

function req(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`Missing environment variable ${name} (see .env.example)`);
  return v;
}

function opt(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  return env[name]?.trim() || fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const providerMode = opt(env, 'PROVIDER_MODE', 'fake');
  const marketMode = opt(env, 'MARKETPLACE_MODE', 'fake');
  if (providerMode !== 'fake' && providerMode !== 'http') throw new Error(`PROVIDER_MODE must be fake|http, got ${providerMode}`);
  if (marketMode !== 'fake' && marketMode !== 'http') throw new Error(`MARKETPLACE_MODE must be fake|http, got ${marketMode}`);
  const live = (name: string) => (marketMode === 'http' ? req(env, name) : opt(env, name, ''));
  return {
    port: Number(opt(env, 'PORT', '3000')),
    publicBaseUrl: opt(env, 'PUBLIC_BASE_URL', `http://localhost:${opt(env, 'PORT', '3000')}`).replace(/\/$/, ''),
    adminToken: req(env, 'ADMIN_TOKEN'),
    websiteApiToken: req(env, 'WEBSITE_API_TOKEN'),
    provider: {
      mode: providerMode,
      baseUrl: opt(env, 'PROVIDER_BASE_URL', 'https://provider.example.com/openapi'),
      accountId: providerMode === 'http' ? req(env, 'PROVIDER_ACCOUNT_ID') : opt(env, 'PROVIDER_ACCOUNT_ID', ''),
      secret: providerMode === 'http' ? req(env, 'PROVIDER_SECRET') : opt(env, 'PROVIDER_SECRET', ''),
      webhookSecret: req(env, 'PROVIDER_WEBHOOK_SECRET'),
      timeoutMs: Number(opt(env, 'PROVIDER_TIMEOUT_MS', '10000')),
    },
    marketplaces: {
      mode: marketMode,
      shopee: {
        baseUrl: opt(env, 'SHOPEE_BASE_URL', 'https://partner.shopeemobile.com'),
        partnerId: live('SHOPEE_PARTNER_ID'),
        partnerKey: live('SHOPEE_PARTNER_KEY'),
        shopId: live('SHOPEE_SHOP_ID'),
        accessToken: live('SHOPEE_ACCESS_TOKEN'),
      },
      lazada: {
        baseUrl: opt(env, 'LAZADA_BASE_URL', 'https://api.lazada.com.my/rest'),
        appKey: live('LAZADA_APP_KEY'),
        appSecret: live('LAZADA_APP_SECRET'),
        accessToken: live('LAZADA_ACCESS_TOKEN'),
      },
    },
  };
}
