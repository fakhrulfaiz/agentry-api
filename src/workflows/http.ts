/**
 * The `http` step: one request made by this server. Only public addresses can be reached (checked
 * on the address actually connected to), redirects are not followed, and Vault values used in the
 * request are masked out of what comes back.
 */

import { lookup } from 'node:dns'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import type { OwnerId } from '../auth/authenticator.ts'
import { fill } from './refs.ts'
import type { StepContext } from './runner.ts'

const TIMEOUT_MS = 30_000
const BODY_CAP = 100_000

const v4 = new BlockList()
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) v4.addSubnet(address, prefix, 'ipv4')
const v6 = new BlockList()
for (const [address, prefix] of [['::', 128], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) v6.addSubnet(address, prefix, 'ipv6')

export function isPublicAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return !v4.check(address, 'ipv4')
  return family === 6 && !v6.check(address, 'ipv6')
}

export interface HttpStepDeps {
  /** A Vault value of the owner, or `undefined`. */
  secret(owner: OwnerId, name: string): Promise<string | undefined>
  /** For tests; public addresses by default. */
  isAllowed?(address: string): boolean
}

const PRIVATE = 'that address is on a private network'

function send(url: URL, method: string, headers: Record<string, string>, body: string | undefined, isAllowed: (address: string) => boolean, signal: AbortSignal): Promise<{ status: number; body: string }> {
  // An address written as numbers is never looked up, so it is checked here.
  const literal = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(literal) !== 0 && !isAllowed(literal)) return Promise.reject(new Error(PRIVATE))
  const guarded: LookupFunction = (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error !== null) return callback(error, '', 4)
      if (addresses.some(item => !isAllowed(item.address))) return callback(new Error(PRIVATE), '', 4)
      if (options.all === true) return (callback as unknown as (e: null, list: typeof addresses) => void)(null, addresses)
      callback(null, addresses[0]!.address, addresses[0]!.family)
    })
  }
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { method, headers, lookup: guarded, signal, agent: false }, (response) => {
      let text = ''
      response.setEncoding('utf8')
      const done = () => resolve({ status: response.statusCode ?? 0, body: text.slice(0, BODY_CAP) })
      response.on('data', (chunk: string) => {
        text += chunk
        if (text.length > BODY_CAP) { done(); response.destroy() }
      })
      response.on('end', done)
      response.on('error', reject)
    })
    request.on('error', reject)
    request.end(body)
  })
}

export async function runHttpStep(deps: HttpStepDeps, step: StepContext): Promise<{ output: string }> {
  const { fields } = step.node
  const template = String(fields.url ?? '').trim()
  const host = /^https?:\/\/([^/?#\\]*)/i.exec(template)?.[1]
  if (host === undefined) throw new Error('the address must start with http:// or https://')
  // Otherwise whoever writes the input could choose where the request, and its keys, go.
  if (host.includes('{{')) throw new Error('the host of the address must be written out, without {{ }}')
  const lines = String(fields.headers ?? '').split('\n').map(line => line.trim()).filter(Boolean)
  const body = String(fields.body ?? '')

  const secrets = new Map<string, string>()
  for (const [, name] of [template, ...lines, body].join('\n').matchAll(/\{\{\s*secret:([^{}]+?)\s*\}\}/g)) {
    const value = await deps.secret(step.owner, name!)
    if (value === undefined) throw new Error(`there is no secret "${name!}" in the Vault`)
    secrets.set(name!, value)
  }
  // One pass over what the owner wrote: a `{{secret:…}}` inside incoming data stays text.
  const refs = { input: step.refs.input, byName: new Map([...step.refs.byName, ...[...secrets].map(([name, value]) => [`secret:${name}`, value] as const)]) }
  const mask = (text: string) => [...secrets.values()].filter(value => value.length >= 4).reduce((out, value) => out.replaceAll(value, '***'), text)

  const method = String(fields.method)
  const headers: Record<string, string> = {}
  for (const line of lines) {
    const colon = line.indexOf(':')
    if (colon < 1) throw new Error(`a header line needs "Name: value": ${line}`)
    headers[line.slice(0, colon).trim()] = fill(line.slice(colon + 1).trim(), refs)
  }
  const sent = method === 'GET' || body === '' ? undefined : fill(body, refs)
  if (sent !== undefined && !Object.keys(headers).some(name => name.toLowerCase() === 'content-type') && /^\s*[[{]/.test(sent)) headers['content-type'] = 'application/json'

  const signal = AbortSignal.any([step.signal, AbortSignal.timeout(Number(fields.timeoutSeconds ?? 0) * 1000 || TIMEOUT_MS)])
  let answer: { status: number; body: string }
  try {
    answer = await send(new URL(fill(template, refs)), method, headers, sent, deps.isAllowed ?? isPublicAddress, signal)
  } catch (error: unknown) {
    throw new Error(mask(signal.aborted && !step.signal.aborted ? 'the request took too long' : `the request failed: ${error instanceof Error ? error.message : String(error)}`))
  }
  if (answer.status >= 300) throw new Error(mask(`the server answered ${String(answer.status)}: ${answer.body.slice(0, 500)}`))
  return { output: mask(answer.body) }
}
