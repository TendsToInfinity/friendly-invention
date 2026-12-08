// Server-side reliability and credential containment. Never log prompt/output text.
export class ProviderFailure extends Error {
  constructor(public readonly retryable: boolean) {
    super('AI provider unavailable');
    this.name = 'ProviderFailure';
  }
}
export class CircuitOpen extends Error {
  constructor() { super('AI provider temporarily unavailable'); this.name = 'CircuitOpen'; }
}
export class SensitiveContent extends Error {
  constructor() { super('Potential credential detected'); this.name = 'SensitiveContent'; }
}

export type Incident = 'provider_retry' | 'circuit_opened' | 'circuit_recovered' | 'prompt_blocked' | 'output_blocked' | 'history_blocked' | 'request_failed' | 'provider_failed';

export function reportIncident(event: Incident) {
  // Static event codes only. No user ids, prompts, secrets, stack traces or provider error bodies.
  console.warn(JSON.stringify({ service: 'mentora-assistant', event, time: new Date().toISOString() }));
}

const credentialPatterns = [
  /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{20,}\b/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  /\bpostgres(?:ql)?:\/\/[^\s:/]+:[^\s@]+@[^\s]+/i,
  /\b(?:ghp_|github_pat_|gho_|ghs_)[A-Za-z0-9_]{20,}\b/,
  /\b(?:AIza)[A-Za-z0-9_-]{35}\b/,
];

export function hasSensitiveContent(text: string, secrets: readonly string[] = []): boolean {
  return secrets.some(secret => secret.length >= 12 && text.includes(secret))
    || credentialPatterns.some(pattern => pattern.test(text));
}

export function configuredSecrets(): string[] {
  // This module is imported only on the server. Do not serialize these values.
  return ['OPENAI_API_KEY', 'AUTH_SECRET', 'NEXTAUTH_SECRET', 'DATABASE_URL',
    'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'AWS_SECRET_ACCESS_KEY']
    .map(name => process.env[name] || '');
}

/** Process-local circuit. Epochs prevent stale concurrent requests closing a newly opened circuit. */
export class RecoveryCircuit {
  private failures = 0;
  private openUntil = 0;
  private epoch = 0;
  private probe = false;
  constructor(
    private readonly threshold = 3,
    private readonly cooldownMs = 30000,
    private readonly now = Date.now,
    private readonly report: (event: Incident) => void = reportIncident,
  ) {}

  async run<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    const halfOpen = this.openUntil !== 0;
    if (halfOpen && (this.now() < this.openUntil || this.probe)) throw new CircuitOpen();
    if (halfOpen) this.probe = true;
    const epoch = this.epoch;
    try {
      const result = await work();
      if (epoch === this.epoch) {
        this.failures = 0;
        if (halfOpen) {
          this.openUntil = 0;
          this.probe = false;
          this.epoch++;
          this.report('circuit_recovered');
        }
      }
      return result;
    } catch (error) {
      if (epoch === this.epoch) {
        if (halfOpen) this.probe = false;
        const transient = error instanceof ProviderFailure && error.retryable;
        if (!signal.aborted && (transient || halfOpen)) {
          if (halfOpen || ++this.failures >= this.threshold) {
            this.openUntil = this.now() + this.cooldownMs;
            this.epoch++;
            this.report('circuit_opened');
          }
        }
      }
      throw error;
    }
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Retry at most once and only before provider output. Buffer the entire answer
 * before allowing it to reach the browser or database, including split secrets.
 */
export async function guardedAnswer(
  stream: () => AsyncIterable<string>,
  signal: AbortSignal,
  secrets: readonly string[],
  wait: (ms: number, signal: AbortSignal) => Promise<void> = delay,
  report: (event: Incident) => void = reportIncident,
): Promise<string> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let answer = '';
    try {
      signal.throwIfAborted();
      for await (const chunk of stream()) {
        signal.throwIfAborted();
        if (answer.length + chunk.length > 24000) throw new ProviderFailure(false);
        answer += chunk;
        if (hasSensitiveContent(answer, secrets)) throw new SensitiveContent();
      }
      signal.throwIfAborted();
      if (!answer.trim()) throw new ProviderFailure(true);
      return answer;
    } catch (error) {
      if (error instanceof SensitiveContent) { report('output_blocked'); throw error; }
      if (signal.aborted || attempt !== 0 || answer.length !== 0 ||
          !(error instanceof ProviderFailure && error.retryable)) throw error;
      report('provider_retry');
      await wait(500, signal);
    }
  }
  throw new ProviderFailure(false);
}

export const assistantCircuit = new RecoveryCircuit();
