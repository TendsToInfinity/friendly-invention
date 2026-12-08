import { z } from 'zod';

export const MAX_TURNS = 50;
export const MAX_PROMPT = 4000;
export const assistantMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().max(24000),
});
export const assistantHistorySchema = z.array(assistantMessageSchema).max(MAX_TURNS * 2);
export type AssistantMessage = z.infer<typeof assistantMessageSchema>;
export const assistantIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
export const assistantRequestSchema = z.object({
  conversationId: assistantIdSchema.optional(),
  content: z.string().trim().min(1).max(MAX_PROMPT),
}).strict();

export type AssistantEvent =
  | { type: 'delta'; text: string }
  | { type: 'done'; id: string }
  | { type: 'error'; message: string };

export function contextWindow(messages: AssistantMessage[]): AssistantMessage[] {
  let remaining = 16000;
  const selected: AssistantMessage[] = [];
  for (const message of messages.slice(-16).reverse()) {
    if (message.content.length > remaining) break;
    selected.unshift(message);
    remaining -= message.content.length;
  }
  // Do not start with an assistant response whose question was trimmed away.
  if (selected[0]?.role === 'assistant') selected.shift();
  return selected;
}

/** Read newline-delimited streams without losing split UTF-8 characters. */
export async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = pending.indexOf('\n')) >= 0) {
        yield pending.slice(0, newline).replace(/\r$/, '');
        pending = pending.slice(newline + 1);
      }
      if (pending.length > 100000) throw new Error('Stream line too long');
    }
    pending += decoder.decode();
    if (pending) yield pending.replace(/\r$/, '');
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
