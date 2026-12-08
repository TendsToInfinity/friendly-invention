import { describe, expect, it } from 'vitest';
import { assistantRequestSchema, contextWindow, readLines, type AssistantMessage } from '@/lib/assistant';

describe('general assistant input and context', () => {
  it('rejects blank prompts, oversize prompts, forged roles and malformed ids', () => {
    for (const data of [{ content: '  ' }, { content: 'x'.repeat(4001) }, { content: 'hi', role: 'system' }, { content: 'hi', conversationId: '../etc' }]) {
      expect(assistantRequestSchema.safeParse(data).success).toBe(false);
    }
    expect(assistantRequestSchema.parse({ content: ' hi ' })).toEqual({ content: 'hi' });
  });

  it('bounds context and retains the current question', () => {
    const messages: AssistantMessage[] = Array.from({ length: 21 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x'.repeat(3000) }));
    const result = contextWindow(messages);
    expect(result.reduce((n, m) => n + m.content.length, 0)).toBeLessThanOrEqual(16000);
    expect(result[0].role).toBe('user');
    expect(result.at(-1)).toBe(messages.at(-1));
  });

  it('decodes split UTF-8 and multiple stream lines', async () => {
    const bytes = new TextEncoder().encode('data: café\r\ndata: hi\nlast');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close(); },
    });
    const lines: string[] = [];
    for await (const line of readLines(stream)) lines.push(line);
    expect(lines).toEqual(['data: café', 'data: hi', 'last']);
  });
});
