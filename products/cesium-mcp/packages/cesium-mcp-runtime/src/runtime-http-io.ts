import type { IncomingMessage } from 'node:http'

export class AssetHttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export async function readRequestBodyWithLimit(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Uint8Array> {
  const contentLength = Number(req.headers['content-length'] ?? 0)
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new AssetHttpError(413, `Request body exceeds ${maxBytes} bytes`)
  }

  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > maxBytes) {
      throw new AssetHttpError(413, `Request body exceeds ${maxBytes} bytes`)
    }
    chunks.push(buffer)
  }
  return new Uint8Array(Buffer.concat(chunks))
}

export async function readJsonRequestBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<unknown> {
  const bytes = await readRequestBodyWithLimit(req, maxBytes)
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch {
    throw new AssetHttpError(400, 'Invalid JSON')
  }
}

export async function readFetchBodyWithLimit(
  response: Response,
  maxBytes: number,
  errorMessage = `Proxy response exceeds ${maxBytes} bytes`,
): Promise<Uint8Array> {
  const contentLength = Number(response.headers.get('content-length') ?? 0)
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new AssetHttpError(502, errorMessage)
  }
  if (!response.body) return new Uint8Array()

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      throw new AssetHttpError(502, errorMessage)
    }
    chunks.push(value)
  }
  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output
}
