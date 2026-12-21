import * as crypto from 'crypto';
import * as fs from 'fs';
import type { Request, Response, NextFunction } from 'express';

// ========================================================
// BROWSER SECURITY HEADERS
// ========================================================

/** sha256 hashes of the inline <script> blocks in the built index.html, for the CSP. */
function inlineScriptHashes(indexHtmlPath: string): string[] {
  try {
    // Browsers turn \r\n and \r into \n before hashing a script, so do the same.
    const html = fs.readFileSync(indexHtmlPath, 'utf-8').replace(/\r\n?/g, '\n');
    const hashes: string[] = [];
    for (const m of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
      hashes.push(`'sha256-${crypto.createHash('sha256').update(m[1], 'utf-8').digest('base64')}'`);
    }
    return hashes;
  } catch {
    return []; // no web build (dev): the Vite dev server serves the page, not this one
  }
}

/**
 * Headers that make the browser refuse common attacks: sniffing a file as a script, framing the
 * app inside another site, and running script that did not come from this server.
 * The content policy is only sent on the web app's pages; the shop order page (/o/...) is a
 * small self-contained page with inline script and keeps its own headers.
 */
export function securityHeaders(indexHtmlPath: string) {
  const scriptHashes = inlineScriptHashes(indexHtmlPath).join(' ');
  const csp = [
    "default-src 'self'",
    `script-src 'self' ${scriptHashes}`.trim(),
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https:",
    "connect-src 'self' https:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join('; ');

  return (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), geolocation=(self), microphone=(), payment=()');
    if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    if (!req.path.startsWith('/api/') && !req.path.startsWith('/o/')) {
      res.setHeader('Content-Security-Policy', csp);
    }
    next();
  };
}

// ========================================================
// NO INTERNAL DETAILS IN ERROR RESPONSES
// ========================================================

/** Messages written for people are short sentences; these come from the database or Node. */
const INTERNAL = /prisma|invalid `|invocation|SQLITE|P\d{4}|ECONN|ENOENT|EPERM|stack|at .+\(.+:\d+:\d+\)|\n/i;

/**
 * Many routes answer `{ error: err.message }`. That is fine for messages we wrote ("Lorry not
 * found.") but database errors name tables, columns and file paths. Those are logged on the
 * server and the caller gets a plain message instead.
 */
export function hideInternalErrors(req: Request, res: Response, next: NextFunction) {
  const json = res.json.bind(res);
  res.json = (body: any) => {
    if (res.statusCode >= 400 && body && typeof body.error === 'string' && INTERNAL.test(body.error)) {
      console.error(`[API] ${req.method} ${req.path} failed (details hidden from caller):`, body.error);
      body = { ...body, error: 'Something went wrong on the server. Please try again.' };
    }
    return json(body);
  };
  next();
}

// ========================================================
// ATTEMPT LIMITER (in memory)
// ========================================================

/**
 * Counts failures per key in a time window. Used for logins and the credit-override PIN,
 * so a password or PIN cannot be guessed by trying many values.
 */
export function failureLimiter(max: number, windowMs: number) {
  const entries = new Map<string, { count: number; firstAt: number }>();

  const prune = () => {
    if (entries.size < 10_000) return;
    const now = Date.now();
    for (const [k, v] of entries) if (now - v.firstAt > windowMs) entries.delete(k);
  };

  return {
    isLocked(key: string): boolean {
      const e = entries.get(key);
      if (!e) return false;
      if (Date.now() - e.firstAt > windowMs) {
        entries.delete(key);
        return false;
      }
      return e.count >= max;
    },
    fail(key: string): void {
      const e = entries.get(key);
      if (!e || Date.now() - e.firstAt > windowMs) {
        prune();
        entries.set(key, { count: 1, firstAt: Date.now() });
      } else {
        e.count++;
      }
    },
    clear(key: string): void {
      entries.delete(key);
    }
  };
}

/** The caller's address: req.ip, which honours X-Forwarded-For only when the proxy is trusted. */
export function clientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || '?';
}
