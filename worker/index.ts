import { generateRoomCode, sanitizeRoomCode } from '../src/net/protocol';
import { GameRoom } from './GameRoom';

export { GameRoom };

interface AssetsFetcher {
  fetch(request: Request | string): Promise<Response>;
}

interface DurableObjectStubLike {
  fetch(request: Request | string): Promise<Response>;
}

interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

interface Env {
  ASSETS: AssetsFetcher;
  GAME_ROOMS?: DurableObjectNamespaceLike;
  /** Optional Cloudflare secret override — set in Workers Settings > Variables & Secrets to change password anytime. */
  SITE_PASSWORD?: string;
}

const HASH_SALT = 'holyboard-mancave-v1:';
const DEFAULT_PASSWORD_HASH =
  'b6439c4741b28b64f0f8c914629849cf081e199699f5e535619e047bad7b880c';
const COOKIE_NAME = 'hb_auth';
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30; // 30 days

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

function sanitizeNextPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/__')) {
    return '/';
  }
  return trimmed.slice(0, 200);
}

function escapeAttr(raw: string): string {
  return raw.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

async function getExpectedSecrets(env: Env): Promise<{ pwHash: string; sessionToken: string }> {
  const override = env.SITE_PASSWORD?.trim();
  const pwHash = override ? await sha256Hex(HASH_SALT + override) : DEFAULT_PASSWORD_HASH;
  const sessionToken = await sha256Hex(`session:${pwHash}`);
  return { pwHash, sessionToken };
}

function renderLoginHtml(nextPath = '/', errorMessage = ''): string {
  const safeNext = escapeAttr(sanitizeNextPath(nextPath));
  const errorBlock = errorMessage ? `<p class="err" role="alert">${errorMessage}</p>` : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover" />
  <meta name="theme-color" content="#100d0b" />
  <title>HolyBoard — Enter The Man Cave</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      min-height: 100%;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background:
        radial-gradient(circle at 22% 18%, rgba(255, 165, 72, 0.22), transparent 46%),
        radial-gradient(circle at 82% 76%, rgba(82, 232, 255, 0.22), transparent 48%),
        #0f0c0a;
      color: #f4efe8;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .card {
      width: 100%;
      max-width: 380px;
      background: rgba(24, 21, 19, 0.88);
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 22px;
      padding: 32px 26px 28px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.65);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
      text-align: center;
    }
    .sub {
      font-size: 11px;
      letter-spacing: 0.22em;
      text-transform: uppercase;
      color: rgba(244, 239, 232, 0.65);
      margin-bottom: 6px;
      font-weight: 700;
    }
    h1 {
      font-size: 36px;
      font-weight: 900;
      letter-spacing: 0.04em;
      line-height: 1.05;
      margin-bottom: 10px;
    }
    h1 span {
      background: linear-gradient(90deg, #5ce1ff, #ffd07b);
      -webkit-background-clip: text;
      background-clip: text;
      color: transparent;
    }
    .desc {
      font-size: 14px;
      color: rgba(244, 239, 232, 0.72);
      margin-bottom: 22px;
    }
    form { display: flex; flex-direction: column; gap: 12px; }
    input[type="password"] {
      width: 100%;
      padding: 14px 16px;
      font-size: 16px;
      border-radius: 14px;
      border: 1px solid rgba(255, 255, 255, 0.16);
      background: rgba(255, 255, 255, 0.07);
      color: #fff;
      outline: none;
      text-align: center;
      letter-spacing: 0.08em;
      transition: border-color 0.15s, background 0.15s;
    }
    input[type="password"]:focus {
      border-color: #5ce1ff;
      background: rgba(255, 255, 255, 0.11);
    }
    button {
      width: 100%;
      padding: 15px 18px;
      border: none;
      border-radius: 14px;
      font-size: 15px;
      font-weight: 800;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #0b1014;
      background: linear-gradient(90deg, #5ce1ff 0%, #f5d877 100%);
      cursor: pointer;
      box-shadow: 0 8px 24px rgba(92, 225, 255, 0.25);
      transition: transform 0.1s, filter 0.15s;
    }
    button:active { transform: scale(0.98); filter: brightness(0.95); }
    .err {
      margin-top: 4px;
      font-size: 13px;
      font-weight: 600;
      color: #ff7a7a;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="sub">3-Hole Washer Toss · 2v2</div>
    <h1>HOLY<span>BOARD</span></h1>
    <p class="desc">🍺 Private Man Cave Access</p>
    <form method="POST" action="/__auth">
      <input type="hidden" name="next" value="${safeNext}" />
      <input
        type="password"
        name="password"
        placeholder="Enter password"
        autocomplete="current-password"
        autocapitalize="none"
        autocorrect="off"
        spellcheck="false"
        required
        autofocus
      />
      <button type="submit">Enter The Man Cave</button>
      ${errorBlock}
    </form>
  </main>
</body>
</html>`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const isHttps = url.protocol === 'https:';
    const secureAttr = isHttps ? '; Secure' : '';
    const { pwHash, sessionToken } = await getExpectedSecrets(env);

    // Optional logout endpoint so the host can test the gate anytime
    if (url.pathname === '/__logout') {
      return new Response(null, {
        status: 303,
        headers: {
          Location: '/',
          'Set-Cookie': `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureAttr}`,
          'Cache-Control': 'no-store',
        },
      });
    }

    // Handle password submission (preserves ?room=CODE invite links!)
    if (url.pathname === '/__auth' && request.method === 'POST') {
      let submitted = '';
      let nextPath = '/';
      try {
        const form = await request.formData();
        submitted = String(form.get('password') ?? '').trim();
        nextPath = sanitizeNextPath(String(form.get('next') ?? '/'));
      } catch {
        submitted = '';
      }
      const submittedHash = await sha256Hex(HASH_SALT + submitted);

      if (timingSafeEqualHex(submittedHash, pwHash)) {
        return new Response(null, {
          status: 303,
          headers: {
            Location: nextPath,
            'Set-Cookie': `${COOKIE_NAME}=${sessionToken}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${COOKIE_MAX_AGE_SECONDS}${secureAttr}`,
            'Cache-Control': 'no-store',
          },
        });
      }

      return new Response(renderLoginHtml(nextPath, 'Wrong password — try again!'), {
        status: 401,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }

    // Check auth cookie
    const cookieToken = getCookie(request, COOKIE_NAME);
    const authed = Boolean(cookieToken && timingSafeEqualHex(cookieToken, sessionToken));

    if (!authed) {
      const accept = request.headers.get('Accept') || '';
      const wantsHtml =
        accept.includes('text/html') || url.pathname === '/' || url.pathname === '/index.html';

      if (wantsHtml) {
        const returnPath = sanitizeNextPath(url.pathname + url.search);
        return new Response(renderLoginHtml(returnPath), {
          status: 401,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      }

      return new Response('Unauthorized', {
        status: 401,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }

    // Authenticated Online Multiplayer Room API (Cloudflare Durable Objects)
    if (url.pathname === '/api/room/create' && request.method === 'POST') {
      if (!env.GAME_ROOMS) {
        return Response.json(
          { error: 'Online rooms are not configured on this server.' },
          { status: 503 },
        );
      }
      // Pick an unused 4-character room code (retry up to 6 times if collision)
      let code = generateRoomCode();
      for (let attempt = 0; attempt < 6; attempt++) {
        const stub = env.GAME_ROOMS.get(env.GAME_ROOMS.idFromName(code));
        const probe = await stub.fetch(`https://room.internal/status?code=${code}`);
        if (probe.status === 404) break;
        code = generateRoomCode();
      }
      return Response.json({ code });
    }

    if (url.pathname.startsWith('/api/room/')) {
      if (!env.GAME_ROOMS) {
        return new Response('Online rooms are not configured on this server.', { status: 503 });
      }
      const rawCode = url.pathname.slice('/api/room/'.length).split('/')[0] || '';
      const code = sanitizeRoomCode(rawCode);
      if (code.length < 3) {
        return Response.json({ error: 'Invalid room code.' }, { status: 400 });
      }
      const stub = env.GAME_ROOMS.get(env.GAME_ROOMS.idFromName(code));
      return stub.fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
};
