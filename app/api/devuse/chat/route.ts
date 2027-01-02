import { auth, currentUser } from '@clerk/nextjs/server'
import { handleDevuseChat } from '@/lib/server/devuse-chat'

export async function POST(req: Request) {
  const { userId } = await auth()
  const rawBody = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const user = userId ? await currentUser().catch(() => null) : null
  const userName = user?.firstName || user?.username || undefined
  const res = await handleDevuseChat({
    userId,
    rawBody: rawBody && typeof rawBody === 'object' ? { ...rawBody, userName: rawBody.userName ?? userName } : rawBody,
  })
  return Response.json(res.body, { status: res.status })
}
