import { prisma } from '@/lib/db';
import { assistantHistorySchema, type AssistantMessage } from '@/lib/assistant';

export function listThreads(userId: string) {
  return prisma.assistantThread.findMany({
    where: { userId }, orderBy: { updatedAt: 'desc' }, take: 50,
    select: { id: true, title: true, updatedAt: true },
  });
}

export async function getThread(userId: string, id: string) {
  const row = await prisma.assistantThread.findFirst({ where: { userId, id } });
  return row ? { ...row, messages: assistantHistorySchema.parse(row.messages) } : null;
}

export async function saveTurn(userId: string, previous: { id: string; version: number } | null, messages: AssistantMessage[]) {
  if (!previous) {
    const row = await prisma.assistantThread.create({
      data: { userId, title: messages[0].content.slice(0, 80), messages },
      select: { id: true },
    });
    return row.id;
  }
  // Compare-and-swap: concurrent tabs cannot overwrite each other's turns.
  const result = await prisma.assistantThread.updateMany({
    where: { id: previous.id, userId, version: previous.version },
    data: { messages, version: { increment: 1 } },
  });
  return result.count === 1 ? previous.id : null;
}

export async function deleteThread(userId: string, id: string) {
  const result = await prisma.assistantThread.deleteMany({ where: { userId, id } });
  return result.count === 1;
}
