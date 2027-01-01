import { auth } from '@clerk/nextjs/server'
import {
  handleVisionTokenRequest,
  handleVisionTokenRevoke,
} from '@/lib/server/devuse-vision-token'

export async function POST() {
  const { userId } = await auth()
  const res = await handleVisionTokenRequest({ userId })
  return Response.json(res.body, { status: res.status })
}

export async function DELETE() {
  const { userId } = await auth()
  const res = await handleVisionTokenRevoke({ userId })
  return Response.json(res.body, { status: res.status })
}
