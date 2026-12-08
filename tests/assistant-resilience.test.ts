import { describe, expect, it, vi } from 'vitest';
import { CircuitOpen, guardedAnswer, hasSensitiveContent, ProviderFailure, RecoveryCircuit, SensitiveContent } from '@/server/assistant-resilience';

const signal = () => new AbortController().signal;
const wait = async () => {};
const report = () => {};

describe('assistant recovery and containment', () => {
  it('detects known secrets and credential-shaped content without blocking ordinary text', () => {
    const secret = 'test-secret-example-123';
    expect(hasSensitiveContent('value: ' + secret, [secret])).toBe(true);
    expect(hasSensitiveContent('postgresql://user:example@localhost/test')).toBe(true);
    expect(hasSensitiveContent('Explain what an API key is.', [secret])).toBe(false);
  });

  it('withholds credentials split across provider chunks', async () => {
    const events = vi.fn();
    async function* chunks() { yield 'prefix test-secret-'; yield 'example-123 suffix'; }
    await expect(guardedAnswer(chunks, signal(), ['test-secret-example-123'], wait, events)).rejects.toBeInstanceOf(SensitiveContent);
    expect(events).toHaveBeenCalledWith('output_blocked');
  });

  it('retries exactly once before any output on transient failure', async () => {
    let calls = 0;
    async function* chunks() { if (++calls === 1) throw new ProviderFailure(true); yield 'recovered'; }
    expect(await guardedAnswer(chunks, signal(), [], wait, report)).toBe('recovered');
    expect(calls).toBe(2);
  });

  it('does not retry a partial answer, permanent failure, or cancellation', async () => {
    let calls = 0;
    async function* partial() { calls++; yield 'partial'; throw new ProviderFailure(true); }
    await expect(guardedAnswer(partial, signal(), [], wait, report)).rejects.toBeInstanceOf(ProviderFailure);
    async function* permanent() { calls++; throw new ProviderFailure(false); }
    await expect(guardedAnswer(permanent, signal(), [], wait, report)).rejects.toBeInstanceOf(ProviderFailure);
    const aborted = new AbortController(); aborted.abort();
    await expect(guardedAnswer(permanent, aborted.signal, [], wait, report)).rejects.toThrow();
    expect(calls).toBe(2);
  });

  it('opens the circuit, permits one recovery probe, and closes on success', async () => {
    let now = 100;
    const circuit = new RecoveryCircuit(3, 30000, () => now, report);
    const fail = async () => { throw new ProviderFailure(true); };
    for (let i = 0; i < 3; i++) await expect(circuit.run(fail, signal())).rejects.toBeInstanceOf(ProviderFailure);
    const healthy = vi.fn(async () => 'ok');
    await expect(circuit.run(healthy, signal())).rejects.toBeInstanceOf(CircuitOpen);
    expect(healthy).not.toHaveBeenCalled();
    now += 30000;
    let release!: (value: string) => void;
    const probe = circuit.run(() => new Promise<string>(resolve => { release = resolve; }), signal());
    await expect(circuit.run(healthy, signal())).rejects.toBeInstanceOf(CircuitOpen);
    release('ok');
    expect(await probe).toBe('ok');
    expect(await circuit.run(healthy, signal())).toBe('ok');
  });
  it('does not let an earlier in-flight success close a newly opened circuit', async () => {
    let now = 100;
    const circuit = new RecoveryCircuit(1, 30000, () => now, report);
    let release!: (value: string) => void;
    const old = circuit.run(() => new Promise<string>(resolve => { release = resolve; }), signal());
    await expect(circuit.run(async () => { throw new ProviderFailure(true); }, signal())).rejects.toBeInstanceOf(ProviderFailure);
    release('late response');
    await expect(old).resolves.toBe('late response');
    await expect(circuit.run(async () => 'ok', signal())).rejects.toBeInstanceOf(CircuitOpen);
    now += 30000;
    await expect(circuit.run(async () => 'ok', signal())).resolves.toBe('ok');
  });
});
