import { requireUserId, unauthorized, invalidPayload } from '@/lib/api';
import { rateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { assistantIdSchema, assistantRequestSchema, MAX_TURNS, type AssistantEvent, type AssistantMessage } from '@/lib/assistant';
import { openAIProvider } from '@/server/assistant-provider';
import { deleteThread, getThread, listThreads, saveTurn } from '@/server/assistant-repository';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const json = (body: unknown, status = 200) => Response.json(body, {
  status, headers: { 'Cache-Control': 'no-store' },
});
const disabled = () => json({ error: 'Assistant private preview is disabled.' }, 503);
const missing = () => json({ error: 'Conversation not found.' }, 404);
const sameOrigin = (request: Request) => {
  const origin = request.headers.get('origin');
  return !origin || origin === new URL(request.url).origin;
};

export async function GET(request: Request) {
  const userId = await requireUserId();
  if (!userId) return unauthorized();
  if (process.env.MENTORA_ASSISTANT_ENABLED !== 'true') return disabled();
  const id = new URL(request.url).searchParams.get('id');
  if (id === null) return json({ threads: await listThreads(userId) });
  if (!assistantIdSchema.safeParse(id).success) return invalidPayload();
  const thread = await getThread(userId, id);
  return thread ? json({ id: thread.id, messages: thread.messages }) : missing();
}

export async function DELETE(request: Request) {
  const userId = await requireUserId();
  if (!userId) return unauthorized();
  if (process.env.MENTORA_ASSISTANT_ENABLED !== 'true') return disabled();
  if (!sameOrigin(request)) return json({ error: 'Invalid origin.' }, 403);
  const id = assistantIdSchema.safeParse(new URL(request.url).searchParams.get('id'));
  if (!id.success) return invalidPayload();
  return await deleteThread(userId, id.data) ? json({ ok: true }) : missing();
}

export async function POST(request: Request) {
  const userId = await requireUserId();
  if (!userId) return unauthorized();
  if (process.env.MENTORA_ASSISTANT_ENABLED !== 'true') return disabled();
  if (!sameOrigin(request)) return json({ error: 'Invalid origin.' }, 403);
  const limited = rateLimit('assistant:' + userId, 10, 60000);
  if (!limited.ok) return rateLimitResponse(limited);
  if (!process.env.OPENAI_API_KEY) return json({ error: 'AI provider is not configured.' }, 503);
  if (!request.headers.get('content-type')?.startsWith('application/json')) return invalidPayload();
  // Read a bounded body rather than trusting Content-Length or parsing arbitrary input.
  const reader = request.body?.getReader();
  if (!reader) return invalidPayload();
  const decoder = new TextDecoder();
  let raw = '';
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 24000) { await reader.cancel(); return json({ error: 'Request too large.' }, 413); }
      raw += decoder.decode(value, { stream: true });
    }
    raw += decoder.decode();
  } finally { reader.releaseLock(); }
  let payload: unknown;
  try { payload = JSON.parse(raw); } catch { return invalidPayload(); }
  const parsed = assistantRequestSchema.safeParse(payload);
  if (!parsed.success) return invalidPayload();
  const { conversationId, content } = parsed.data;
  const previous = conversationId ? await getThread(userId, conversationId) : null;
  if (conversationId && !previous) return missing();
  if ((previous?.messages.length ?? 0) >= MAX_TURNS * 2) {
    return json({ error: 'Conversation is full. Start a new chat.' }, 409);
  }
  const messages: AssistantMessage[] = [...(previous?.messages ?? []), { role: 'user', content }];
  const abort = new AbortController();
  const signal = AbortSignal.any([request.signal, abort.signal, AbortSignal.timeout(45000)]);
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (event: AssistantEvent) => {
        if (!abort.signal.aborted && !request.signal.aborted) controller.enqueue(encoder.encode(JSON.stringify(event) + '\n'));
      };
      try {
        let answer = '';
        for await (const text of openAIProvider.stream(messages, signal)) {
          if (answer.length + text.length > 24000) throw new Error('Response too large');
          answer += text;
          emit({ type: 'delta', text });
        }
        if (!answer.trim() || signal.aborted) throw new Error('Incomplete response');
        const id = await saveTurn(userId, previous, [...messages, { role: 'assistant', content: answer }]);
        if (!id) { emit({ type: 'error', message: 'Conversation changed in another tab. Reopen it and retry.' }); return; }
        emit({ type: 'done', id });
      } catch {
        emit({ type: 'error', message: 'Could not complete and save the response. Please reopen your chat and retry.' });
      } finally {
        if (!abort.signal.aborted) controller.close();
      }
    },
    cancel() { abort.abort(); },
  });
  return new Response(stream, { headers: {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
  } });
}
