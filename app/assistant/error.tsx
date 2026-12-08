'use client';

import Link from 'next/link';

export default function AssistantError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <main className="mx-auto max-w-lg p-8">
    <h1 className="text-2xl font-semibold">Mentora is temporarily unavailable</h1>
    <p className="my-4">Your saved conversations are not changed by this screen. Try loading the assistant again.</p>
    <button onClick={reset} className="rounded-lg bg-indigo-600 px-4 py-2 text-white">Try again</button>
    <Link href="/" className="ml-4 underline">Return home</Link>
  </main>;
}
