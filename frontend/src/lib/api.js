// ─── Streaming helpers for the Convex HTTP action ──────────────────────────

export function getConvexSiteUrl() {
  const explicit = import.meta.env.VITE_CONVEX_SITE_URL;
  if (explicit) return explicit;
  const convexUrl = import.meta.env.VITE_CONVEX_URL || '';
  return convexUrl.replace('.convex.cloud', '.convex.site');
}

export class StreamError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

// Streaming argue — returns a ReadableStream reader
export async function streamArgue(body, token) {
  const response = await fetch(`${getConvexSiteUrl()}/api/stream/argue`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    let detail = '';
    try { detail = (await response.json()).error || ''; } catch (_) {}
    if (response.status === 429) throw new StreamError('The model is rate limited right now. Wait a moment and try again.', 429);
    if (response.status === 401) throw new StreamError('Session expired. Reload the page.', 401);
    throw new StreamError(detail || `AI request failed (${response.status})`, response.status);
  }
  return response.body.getReader();
}

// Parse SSE stream events
export async function* parseSSEStream(reader) {
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (line.startsWith('data: ')) {
        try { yield JSON.parse(line.slice(6)); } catch (_) {}
      }
    }
  }
  if (buffer.startsWith('data: ')) {
    try { yield JSON.parse(buffer.slice(6)); } catch (_) {}
  }
}

// Hide partial/complete control blocks while tokens are still arriving.
export function cleanStreamingText(text) {
  return text
    .replace(/\|\|\|[A-Z_]+\|\|\|[\s\S]*?\|\|\|END\|\|\|/g, '')  // complete blocks
    .replace(/\|\|\|[A-Z_]*(\|\|\|[\s\S]*)?$/, '')               // a block still being written
    .replace(/\|{1,2}$/, '')                                     // a delimiter still being written
    .replace(/^COUNSEL:\s*/i, '')
    .trim();
}
