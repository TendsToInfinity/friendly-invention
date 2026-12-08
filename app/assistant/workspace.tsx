'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { readLines, MAX_PROMPT, type AssistantMessage, type AssistantEvent } from '@/lib/assistant';

type Thread = { id: string; title: string; updatedAt: string };
const prompts = ['Explain a difficult concept', 'Help me write a professional email', 'Teach me Python from scratch', 'Create a study plan for my next exam'];

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: 'no-store', ...init });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error || 'Request failed. Please retry.');
  }
  return response.json() as Promise<T>;
}

export default function AssistantWorkspace() {
  const [threads, setThreads] = useState<Thread[]>([]);
  const [id, setId] = useState<string | null>(null);
  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [sidebar, setSidebar] = useState(false);
  const [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const locked = useRef(false);

  async function refresh() {
    const result = await getJson<{ threads: Thread[] }>('/api/assistant');
    setThreads(result.threads);
  }

  useEffect(() => {
    let active = true;
    getJson<{ threads: Thread[] }>('/api/assistant')
      .then(result => { if (active) setThreads(result.threads); })
      .catch(() => { if (active) setError('Could not load chat history.'); });
    return () => { active = false; controller.current?.abort(); };
  }, []);

  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [messages]);

  async function openThread(threadId: string) {
    if (locked.current) return;
    locked.current = true;
    setLoading(true); setError('');
    try {
      const result = await getJson<{ id: string; messages: AssistantMessage[] }>('/api/assistant?id=' + encodeURIComponent(threadId));
      setId(result.id); setMessages(result.messages); setDraft(''); setSidebar(false);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not load conversation.'); }
    finally { locked.current = false; setLoading(false); }
  }

  function newChat() {
    if (locked.current) return;
    setId(null); setMessages([]); setDraft(''); setError(''); setSidebar(false);
  }

  async function removeThread(threadId: string) {
    if (locked.current || !window.confirm('Delete this conversation permanently?')) return;
    locked.current = true; setLoading(true); setError('');
    try {
      await getJson('/api/assistant?id=' + encodeURIComponent(threadId), { method: 'DELETE' });
      if (threadId === id) { setId(null); setMessages([]); setDraft(''); }
      await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : 'Delete failed.'); }
    finally { locked.current = false; setLoading(false); }
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const content = draft.trim();
    if (!content || locked.current || content.length > MAX_PROMPT) return;
    locked.current = true; setBusy(true); setError(''); setDraft('');
    const prior = messages;
    const pending: AssistantMessage[] = [...prior, { role: 'user', content }];
    setMessages([...pending, { role: 'assistant', content: '' }]);
    const abort = new AbortController();
    controller.current = abort;
    let saved = false;
    try {
      const response = await fetch('/api/assistant', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...(id ? { conversationId: id } : {}), content }), signal: abort.signal,
      });
      if (!response.ok || !response.body) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error || 'Assistant unavailable.');
      }
      let answer = '';
      for await (const line of readLines(response.body)) {
        if (!line) continue;
        const event = JSON.parse(line) as AssistantEvent;
        if (event.type === 'delta') {
          answer += event.text;
          setMessages([...pending, { role: 'assistant', content: answer }]);
        } else if (event.type === 'error') throw new Error(event.message);
        else if (event.type === 'done') { setId(event.id); saved = true; }
      }
      if (!saved) throw new Error('Connection ended before the answer was saved.');
      await refresh().catch(() => setError('Answer saved, but history could not refresh. Reload the page.'));
    } catch (e) {
      if (!saved) { setMessages(prior); setDraft(content); }
      setError(abort.signal.aborted ? 'Stopped. Reopen history to check whether the response was saved.' : e instanceof Error ? e.message : 'Request failed.');
    } finally { controller.current = null; locked.current = false; setBusy(false); }
  }

  const disabled = busy || loading;
  return (
    <main className="flex h-[100dvh] min-w-0 overflow-hidden bg-white text-slate-900">
      {sidebar && <button aria-label="Close navigation" className="fixed inset-0 z-10 bg-black/30 md:hidden" onClick={() => setSidebar(false)} />}
      <aside aria-label="Chat history" className={`fixed inset-y-0 left-0 z-20 w-72 max-w-[85vw] flex-col border-r border-slate-200 bg-slate-50 p-4 md:static md:flex ${sidebar ? 'flex' : 'hidden'}`}>
        <div className="mb-5 flex items-center justify-between"><Link href="/" className="font-bold tracking-tight">Mentora AI</Link><button className="md:hidden p-2" onClick={() => setSidebar(false)} aria-label="Close sidebar">×</button></div>
        <button disabled={disabled} onClick={newChat} className="rounded-xl bg-slate-900 px-4 py-3 text-left font-medium text-white disabled:opacity-50">+ New chat</button>
        <p className="mb-2 mt-6 text-xs font-semibold uppercase tracking-wider text-slate-500">Recent conversations</p>
        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
          {threads.map(thread => <div key={thread.id} className={`flex items-center rounded-lg ${id === thread.id ? 'bg-slate-200' : 'hover:bg-slate-100'}`}>
            <button disabled={disabled} title={thread.title} onClick={() => void openThread(thread.id)} className="min-w-0 flex-1 truncate px-3 py-2 text-left text-sm disabled:opacity-50">{thread.title}</button>
            <button disabled={disabled} onClick={() => void removeThread(thread.id)} aria-label={'Delete ' + thread.title} className="shrink-0 px-3 py-2 text-slate-500 hover:text-red-700 disabled:opacity-50">×</button>
          </div>)}
          {!threads.length && <p className="text-sm text-slate-500">No conversations yet.</p>}
        </div>
        <Link href="/dashboard" className="mt-4 rounded-lg border border-slate-200 px-3 py-2 text-sm">Student dashboard ↗</Link>
      </aside>
      <section className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
          <div className="flex items-center gap-3"><button onClick={() => setSidebar(true)} className="rounded-lg border px-3 py-2 md:hidden" aria-label="Open history">☰</button><h1 className="font-semibold">Mentora AI</h1><span className="rounded-full bg-slate-100 px-2 py-1 text-xs text-slate-600">Preview</span></div>
          <button disabled={disabled} onClick={newChat} className="rounded-lg px-2 py-2 text-sm text-slate-600 disabled:opacity-50">New chat</button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6">
          <div className="mx-auto max-w-3xl">
            {!messages.length && <div className="mx-auto mt-12 max-w-xl text-center md:mt-24"><div className="mx-auto mb-4 grid h-14 w-14 place-items-center rounded-2xl bg-indigo-600 text-2xl font-bold text-white">M</div><h2 className="text-3xl font-semibold tracking-tight">What shall we explore today?</h2><p className="mt-3 text-slate-500">Learn, create, and solve problems together.</p><div className="mt-8 grid grid-cols-1 gap-3 sm:grid-cols-2">{prompts.map(prompt => <button disabled={disabled} key={prompt} onClick={() => setDraft(prompt)} className="rounded-xl border p-4 text-left text-sm hover:bg-slate-50 disabled:opacity-50">{prompt}</button>)}</div></div>}
            {messages.map((message, index) => <article key={index} className={`mb-6 flex ${message.role === 'user' ? 'justify-end' : 'justify-start'}`}><div className={`min-w-0 max-w-[95%] rounded-2xl px-4 py-3 ${message.role === 'user' ? 'bg-slate-100 sm:max-w-[80%]' : 'w-full'}`}><p className="mb-2 text-xs font-semibold text-slate-500">{message.role === 'user' ? 'You' : 'Mentora'}</p><div className="whitespace-pre-wrap break-words leading-7 [overflow-wrap:anywhere]">{message.content || (busy ? 'Thinking…' : '')}</div></div></article>)}
            <div ref={end} />
          </div>
        </div>
        <div className="border-t border-slate-100 px-4 pb-4 pt-3">
          <div className="mx-auto max-w-3xl">
            {error && <p role="alert" className="mb-2 rounded-lg bg-red-50 p-3 text-sm text-red-800">{error}</p>}
            <form onSubmit={send} className="rounded-2xl border border-slate-300 bg-white p-3 shadow-sm">
              <textarea aria-label="Ask Mentora" value={draft} onChange={e => setDraft(e.target.value)} maxLength={MAX_PROMPT} disabled={disabled} rows={2} placeholder="Ask Mentora anything…" className="w-full resize-none bg-transparent p-1 text-base outline-none disabled:opacity-50" />
              <div className="flex items-center justify-between"><span className="text-xs text-slate-500">{draft.length}/{MAX_PROMPT}</span>{busy ? <button type="button" onClick={() => controller.current?.abort()} className="rounded-xl border px-4 py-2 text-sm">Stop</button> : <button type="submit" disabled={loading || !draft.trim()} className="rounded-xl bg-indigo-600 px-4 py-2 font-medium text-white disabled:opacity-40">Send ↑</button>}</div>
            </form>
            <p className="mt-2 text-center text-xs text-slate-500">AI can make mistakes. Avoid sharing private information. Chats are saved to your account and prompts are sent to the AI provider.</p>
          </div>
        </div>
      </section>
    </main>
  );
}
