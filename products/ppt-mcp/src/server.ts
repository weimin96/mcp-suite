import { createHash, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { ArtifactStore, artifactIdPattern, artifactKeyPattern } from './artifacts.js'
import { presentationSchema } from './presentation-schema.js'

const identity = { name: 'ppt-mcp', version: '0.2.0' }
const maxRequestBodySize = 256 * 1024
const bearerToken = /^[!-~]{1,4096}$/

function createPresentationServer(artifacts: ArtifactStore) {
  const server = new McpServer(identity)
  server.registerTool('create_presentation', {
    title: 'Create a PowerPoint presentation',
    description: 'Create an editable PPTX with one slide per item (up to 24). Keep the returned artifact ID and key to retrieve the file within ' + artifacts.retentionDescription + '.',
    inputSchema: presentationSchema,
    annotations: { destructiveHint: false, openWorldHint: false },
  }, presentation => {
    const created = artifacts.create(presentation)
    if ('error' in created) return toolError(created.error)
    return {
      content: [{ type: 'text', text: `Created ${created.info.filename}. Use get_presentation to retrieve the file.` }],
      structuredContent: { ...created.info, artifactKey: created.artifactKey },
    }
  })
  server.registerTool('get_presentation', {
    title: 'Retrieve a PowerPoint presentation',
    description: 'Retrieve the completed PPTX as a base64-encoded embedded MCP resource. Supply the artifact ID and key from create_presentation.',
    inputSchema: z.strictObject({
      artifactId: z.string().regex(artifactIdPattern),
      artifactKey: z.string().regex(artifactKeyPattern),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ artifactId, artifactKey }) => {
    const artifact = artifacts.get(artifactId, artifactKey)
    if (!artifact) return toolError('Presentation unavailable: check the artifact ID, key and expiry.')
    return {
      content: [{
        type: 'resource',
        resource: {
          uri: `pptx://artifact/${artifactId}`,
          mimeType: artifact.metadata.mimeType,
          blob: Buffer.from(artifact.bytes).toString('base64'),
        },
      }],
      structuredContent: artifact.metadata,
    }
  })
  return server
}

export function createPptMcpHandler(artifacts: ArtifactStore) {
  return createMcpHandler(() => createPresentationServer(artifacts), { legacy: 'stateless', maxRequestBodySize })
}

function toolError(message: string) {
  return { isError: true, content: [{ type: 'text' as const, text: message }] }
}

function json(response: ServerResponse, status: number, data: object, headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers })
  response.end(JSON.stringify(data))
}

function validToken(token: string): boolean {
  return bearerToken.test(token) && !token.includes(',')
}

function authorized(request: IncomingMessage, tokenHash: Buffer): boolean {
  const token = /^Bearer ([!-~]+)$/i.exec(request.headers.authorization ?? '')?.[1]
  return token !== undefined && validToken(token) && timingSafeEqual(tokenHash, createHash('sha256').update(token).digest())
}

export async function startPptServer({ host, port, token, artifactDirectory }: { host: string; port: number; token: string; artifactDirectory?: string }) {
  if (!validToken(token)) throw new Error('MCP_UPSTREAM_TOKEN must contain a valid Bearer token')
  const tokenHash = createHash('sha256').update(token).digest()
  const artifacts = new ArtifactStore(artifactDirectory)
  const mcp = createPptMcpHandler(artifacts)
  const handleMcp = toNodeHandler(mcp, { maxRequestBodySize })

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    if (request.headers.origin !== undefined) return json(response, 403, { error: 'Browser origins are forbidden' })
    if (request.url === '/health' && request.method === 'GET') return json(response, 200, { status: 'ok', ...identity })

    const artifactId = request.url?.startsWith('/artifacts/') && request.url.endsWith('.pptx')
      ? request.url.slice('/artifacts/'.length, -'.pptx'.length) : ''
    if (request.url !== '/mcp' && !artifactIdPattern.test(artifactId)) return json(response, 404, { error: 'Not found' })
    if (!authorized(request, tokenHash)) return json(response, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' })

    if (request.url === '/mcp') {
      const { authorization: _token, ...headers } = request.headers
      return handleMcp({
        headers,
        method: request.method,
        url: request.url,
        [Symbol.asyncIterator]: () => request[Symbol.asyncIterator](),
      }, response)
    }

    if (request.method !== 'GET') return json(response, 405, { error: 'Method not allowed' }, { Allow: 'GET' })
    const artifactKey = request.headers['x-ppt-artifact-key']
    const artifact = artifacts.get(artifactId, typeof artifactKey === 'string' ? artifactKey : undefined)
    if (!artifact) return json(response, 404, { error: 'Presentation unavailable' })
    response.writeHead(200, {
      'Content-Type': artifact.metadata.mimeType,
      'Content-Length': String(artifact.metadata.sizeBytes),
      'Content-Disposition': `attachment; filename="${artifact.metadata.filename}"`,
    })
    response.end(artifact.bytes)
  }

  const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, (request, response) => {
    void handle(request, response).catch(error => {
      console.error('[ppt-mcp] HTTP request failed', error instanceof Error ? error.name : '')
      if (!response.headersSent && !response.destroyed) json(response, 500, { error: 'Request failed' })
      else response.destroy()
    })
  })
  server.listen(port, host)
  try { await once(server, 'listening') } catch (error) { artifacts.close(); await mcp.close(); throw error }
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Could not determine PPT MCP listen address')
  const hostname = address.family === 'IPv6' ? `[${address.address}]` : address.address

  let closing: Promise<void> | undefined
  return {
    origin: `http://${hostname}:${address.port}`,
    close() {
      closing ??= Promise.all([
        new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
        mcp.close(),
      ]).finally(() => artifacts.close()).then(() => undefined)
      return closing
    },
  }
}
