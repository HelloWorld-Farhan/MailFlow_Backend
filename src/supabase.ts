import type { AppConfig } from './config.ts';

export interface ClaimedEmailJob {
  job_id: string;
  campaign_id: string;
  sender_email: string;
  recipient_email: string;
  subject: string;
  body: string;
  encrypted_refresh_token: string;
}

/** Lightweight REST/RPC client for Supabase using dynamic SUPABASE_URL from env. */
export class SupabaseClient {
  private readonly cfg: AppConfig;
  private readonly fetchFn: typeof fetch;

  constructor(cfg: AppConfig, fetchFn?: typeof fetch) {
    this.cfg = cfg;
    // Wrap global fetch so Cloudflare Workers does not throw "Illegal invocation"
    this.fetchFn = fetchFn
      ? (input, init) => fetchFn(input, init)
      : (input, init) => fetch(input, init);
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      apikey: this.cfg.supabaseServiceKey,
      Authorization: `Bearer ${this.cfg.supabaseServiceKey}`,
      'Content-Type': 'application/json',
      ...extra,
    };
  }

  async select<T>(table: string, query: string): Promise<T[]> {
    const res = await this.fetchFn(`${this.cfg.supabaseUrl}/rest/v1/${table}?${query}`, {
      method: 'GET',
      headers: this.headers(),
    });
    if (!res.ok) {
      throw new Error(`Supabase select ${table} failed (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as T[];
  }

  async rpc<T>(fnName: string, args: Record<string, unknown>): Promise<T> {
    const res = await this.fetchFn(`${this.cfg.supabaseUrl}/rest/v1/rpc/${fnName}`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(args),
    });
    if (!res.ok) {
      throw new Error(`Supabase RPC ${fnName} failed (${res.status}): ${await res.text()}`);
    }
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async upsert(table: string, row: Record<string, unknown>, onConflict: string): Promise<void> {
    const url = `${this.cfg.supabaseUrl}/rest/v1/${table}?on_conflict=${encodeURIComponent(onConflict)}`;
    const res = await this.fetchFn(url, {
      method: 'POST',
      headers: this.headers({ Prefer: 'resolution=merge-duplicates' }),
      body: JSON.stringify(row),
    });
    if (!res.ok) {
      throw new Error(`Supabase upsert ${table} failed (${res.status}): ${await res.text()}`);
    }
  }

  async insertOne<T>(table: string, row: Record<string, unknown>): Promise<T> {
    const res = await this.fetchFn(`${this.cfg.supabaseUrl}/rest/v1/${table}`, {
      method: 'POST',
      headers: this.headers({ Prefer: 'return=representation' }),
      body: JSON.stringify(row),
    });
    if (!res.ok) {
      throw new Error(`Supabase insert ${table} failed (${res.status}): ${await res.text()}`);
    }
    const rows = (await res.json()) as T[];
    return rows[0];
  }

  async insertMany(table: string, rows: Record<string, unknown>[]): Promise<void> {
    // Insert in 250-row chunks to keep payload sizes small on Workers
    for (let i = 0; i < rows.length; i += 250) {
      const chunk = rows.slice(i, i + 250);
      const res = await this.fetchFn(`${this.cfg.supabaseUrl}/rest/v1/${table}`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(chunk),
      });
      if (!res.ok) {
        throw new Error(`Supabase batch insert ${table} failed (${res.status}): ${await res.text()}`);
      }
    }
  }

  async patch(table: string, filterQuery: string, patchData: Record<string, unknown>): Promise<void> {
    const res = await this.fetchFn(`${this.cfg.supabaseUrl}/rest/v1/${table}?${filterQuery}`, {
      method: 'PATCH',
      headers: this.headers(),
      body: JSON.stringify(patchData),
    });
    if (!res.ok) {
      throw new Error(`Supabase patch ${table} failed (${res.status}): ${await res.text()}`);
    }
  }

  async remove(table: string, filterQuery: string): Promise<void> {
    const res = await this.fetchFn(`${this.cfg.supabaseUrl}/rest/v1/${table}?${filterQuery}`, {
      method: 'DELETE',
      headers: this.headers(),
    });
    if (!res.ok) {
      throw new Error(`Supabase delete ${table} failed (${res.status}): ${await res.text()}`);
    }
  }
}
