import { auth, currentUser } from '@clerk/nextjs/server'
import {
  handleVoiceTokenEnd,
  handleVoiceTokenRequest,
} from '@/lib/server/devuse-voice-token'

export async function POST(req: Request) {
  const { userId } = await auth()
  const body = (await req.json().catch(() => ({}))) as {
    silenceDurationMs?: number
    resumeSessionId?: string
  }
  const user = userId ? await currentUser().catch(() => null) : null
  const userName = user?.firstName || user?.username || null
  const res = await handleVoiceTokenRequest({
    userId,
    userName,
    silenceDurationMs: body.silenceDurationMs,
    resumeSessionId: body.resumeSessionId,
  })
  return Response.json(res.body, { status: res.status })
}

export async function DELETE(req: Request) {
  const { userId } = await auth()
  const url = new URL(req.url)
  const sessionId = url.searchParams.get('sessionId')
  const res = await handleVoiceTokenEnd({ userId, sessionId })
  return Response.json(res.body, { status: res.status })
}
