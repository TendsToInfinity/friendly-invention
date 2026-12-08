import { redirect } from 'next/navigation';
import Link from 'next/link';
import { auth } from '@/auth';
import AssistantWorkspace from './workspace';

export const dynamic = 'force-dynamic';

export default async function AssistantPage() {
  const session = await auth();
  if (!session?.user?.id) redirect('/sign-in?callbackUrl=%2Fassistant');
  if (process.env.MENTORA_ASSISTANT_ENABLED !== 'true') {
    return <main className="mx-auto max-w-lg p-8"><h1 className="text-2xl font-semibold">Mentora AI</h1><p className="my-4">The assistant is currently in private preview.</p><Link href="/" className="underline">Return home</Link></main>;
  }
  return <AssistantWorkspace />;
}
