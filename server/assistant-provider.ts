import { ProviderFailure } from '@/server/assistant-resilience';
import { contextWindow, readLines, type AssistantMessage } from '@/lib/assistant';

const SYSTEM = [
  'You are Mentora AI, a helpful general-purpose AI assistant for users including school-age students.',
  'Help with learning, writing, reasoning, coding and everyday questions. Keep responses age-appropriate.',
  'Be accurate and acknowledge uncertainty. Do not claim to browse, execute code or access files or school records.',
  'Do not request private identifiers, passwords or contact details. Do not provide unsafe instructions or sexual content to minors.',
  'For serious health, safety or personal issues, encourage appropriate trusted adult or professional support.',
  'Use clear formatting; do not claim to be a human or a licensed professional.',
].join('\n');

/** Provider boundary: other model adapters can implement the same stream contract later. */
export interface AssistantProvider {
  stream(messages: AssistantMessage[], signal: AbortSignal): AsyncIterable<string>;
}

export const openAIProvider: AssistantProvider = {
  async *stream(messages, signal) {
    const key = process.env.OPENAI_API_KEY;
    if (!key) throw new ProviderFailure(false);
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      signal,
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: process.env.MENTORA_ASSISTANT_MODEL || 'gpt-4o-mini',
        messages: [{ role: 'system', content: SYSTEM }, ...contextWindow(messages)],
        stream: true,
        max_completion_tokens: 1800,
      }),
    }).catch(() => { signal.throwIfAborted(); throw new ProviderFailure(true); });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderFailure(response.status === 429 || response.status >= 500);
    }
    let completed = false;
    for await (const line of readLines(response.body)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') { completed = true; break; }
      const event = JSON.parse(data) as {
        error?: unknown;
        choices?: { delta?: { content?: string }; finish_reason?: string | null }[];
      };
      if (event.error) throw new ProviderFailure(false);
      const choice = event.choices?.[0];
      if (choice?.finish_reason && !['stop', 'length'].includes(choice.finish_reason)) {
        throw new ProviderFailure(false);
      }
      if (typeof choice?.delta?.content === 'string') yield choice.delta.content;
      if (choice?.finish_reason === 'length') yield '\n\n[Response limit reached. Ask me to continue.]';
    }
    if (!completed) throw new ProviderFailure(true);
  },
};
