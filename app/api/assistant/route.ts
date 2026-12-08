import { requireUserId, unauthorized, invalidPayload } from '@/lib/api';
import { rateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { assistantIdSchema, assistantRequestSchema, MAX_TURNS, type AssistantEvent, type AssistantMessage } from '@/lib/assistant';
import { assistantCircuit, CircuitOpen, configuredSecrets, guardedAnswer, hasSensitiveContent, ProviderFailure, reportIncident, SensitiveContent } from '@/server/assistant-resilience';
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

async function get(request: Request) {
  const userId = await requireUserId();
  if (!userId) return unauthorized();
  if (process.env.MENTORA_ASSISTANT_ENABLED !== 'true') return disabled();
  const id = new URL(request.url).searchParams.get('id');
  if (id === null) {
    const secrets = configuredSecrets();
    const threads = (await listThreads(userId)).map(thread => {
      if (!hasSensitiveContent(thread.title, secrets)) return thread;
      reportIncident('history_blocked');
      return { ...thread, title: 'Conversation withheld for review' };
    });
    return json({ threads });
  }
  if (!assistantIdSchema.safeParse(id).success) return invalidPayload();
  const thread = await getThread(userId, id);
  if (!thread) return missing();
  const secrets = configuredSecrets();
  if (thread.messages.some(message => hasSensitiveContent(message.content, secrets))) {
    reportIncident('history_blocked');
    return json({ error: 'Conversation withheld because it may contain credentials. You can delete it from history.' }, 409);
  }
  return json({ id: thread.id, messages: thread.messages });
}

async function remove(request: Request) {
  const userId = await requireUserId();
  if (!userId) return unauthorized();
  if (process.env.MENTORA_ASSISTANT_ENABLED !== 'true') return disabled();
  if (!sameOrigin(request)) return json({ error: 'Invalid origin.' }, 403);
  const id = assistantIdSchema.safeParse(new URL(request.url).searchParams.get('id'));
  if (!id.success) return invalidPayload();
  return await deleteThread(userId, id.data) ? json({ ok: true }) : missing();
}

async function post(request: Request) {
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
  const secrets = configuredSecrets();
  if (hasSensitiveContent(content, secrets)) {
    reportIncident('prompt_blocked');
    return json({ error: 'Possible credential detected. Remove it before sending.' }, 400);
  }
  const previous = conversationId ? await getThread(userId, conversationId) : null;
  if (conversationId && !previous) return missing();
  if (previous?.messages.some(message => hasSensitiveContent(message.content, secrets))) {
    reportIncident('history_blocked');
    return json({ error: 'Conversation withheld because it may contain credentials. Start a new chat.' }, 409);
  }
  if ((previous?.messages.length ?? 0) >= MAX_TURNS * 2) {
    return json({ error: 'Conversation is full. Start a new chat.' }, 409);
  }
  const messages: AssistantMessage[] = [...(previous?.messages ?? []), { role: 'user', content }];
  const abort = new AbortController();
  const clientSignal = AbortSignal.any([request.signal, abort.signal]);
  const deadline = AbortSignal.timeout(45000);
  const signal = AbortSignal.any([clientSignal, deadline]);
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (event: AssistantEvent) => {
        if (!abort.signal.aborted && !request.signal.aborted) controller.enqueue(encoder.encode(JSON.stringify(event) + '\n'));
      };
      try {
        // A complete answer is checked before either persistence or client delivery.
        const answer = await assistantCircuit.run(
          async () => {
            try {
              return await guardedAnswer(() => openAIProvider.stream(messages, signal), signal, secrets);
            } catch (error) {
              if (deadline.aborted && !clientSignal.aborted && !(error instanceof SensitiveContent)) throw new ProviderFailure(true);
              throw error;
            }
          },
          clientSignal,
        );
        signal.throwIfAborted();
        const id = await saveTurn(userId, previous, [...messages, { role: 'assistant', content: answer }]);
        if (!id) { emit({ type: 'error', message: 'Conversation changed in another tab. Reopen it and retry.' }); return; }
        emit({ type: 'delta', text: answer });
        emit({ type: 'done', id });
      } catch (error) {
        if (!clientSignal.aborted && !(error instanceof SensitiveContent) && !(error instanceof CircuitOpen)) {
          reportIncident(error instanceof ProviderFailure ? 'provider_failed' : 'request_failed');
        }
        const message = error instanceof SensitiveContent ? 'Response withheld because it may contain credentials.'
          : error instanceof CircuitOpen ? 'AI service is temporarily unavailable. Try again shortly.'
          : 'Could not complete and save the response. Please reopen your chat and retry.';
        emit({ type: 'error', message });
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

// Fail closed on DB/auth/other request failures. Never expose raw errors.
function protect(handler: (request: Request) => Promise<Response>) {
  return async (request: Request) => {
    try {
      const response = await handler(request);
      response.headers.set('Cache-Control', 'no-store, no-transform');
      return response;
    } catch {
      reportIncident('request_failed');
      return json({ error: 'Assistant temporarily unavailable. Please retry.' }, 503);
    }
  };
}
export const GET = protect(get);
export const DELETE = protect(remove);
export const POST = protect(post);
