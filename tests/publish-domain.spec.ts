/** A published site's own domain: what a person types, which records they are told to add, and when it counts as working. */

import { describe, expect, it, vi } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { boughtOf, readDomain, type Dns } from '../src/publish/domains.ts'
import { createNetlifyClient } from '../src/publish/netlify.ts'
import { PublishService } from '../src/publish/service.ts'
import type { PublishDestination, PublishedSiteRow } from '../src/publish/types.ts'
import { createVercelClient } from '../src/publish/vercel.ts'
import { MemoryStore } from './support/memory-store.ts'

const owner = ownerId('test')

/** DNS as a list of what is there, `TXT name` to values. */
function dnsOf(records: Record<string, string[]>): Dns {
  const get = (type: string) => (name: string) => Promise.resolve(records[`${type} ${name}`] ?? [])
  return { ns: get('NS'), cname: get('CNAME'), a: get('A'), txt: get('TXT') }
}

async function fixture(destination: PublishDestination, answer: (method: string, path: string, body: Record<string, unknown>) => [number, unknown]) {
  const calls: string[] = []
  const doFetch = ((url: string, init: RequestInit) => {
    const path = url.replace(/^https:\/\/[^/]+/u, '')
    const body = typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
    calls.push(`${init.method ?? 'GET'} ${path}`)
    const [status, said] = answer(init.method ?? 'GET', path, body)
    return Promise.resolve(new Response(JSON.stringify(said), { status }))
  }) as typeof fetch
  const store = new MemoryStore()
  await store.ensureOwner(owner)
  const row: PublishedSiteRow = {
    id: 'pub_1', owner, name: 'shop', destination, url: destination === 'vercel' ? 'https://shop-1.vercel.app' : 'https://shop-1.netlify.app', siteRef: 'ref-1', files: 1, sizeBytes: 1,
    createdAt: 1, updatedAt: 1, sessionId: null, appId: null, agentId: null, botId: null, domain: null, domainProof: null, domainLiveAt: null,
  }
  await store.published.put(row)
  const records: Record<string, string[]> = { 'NS example.com': ['ns1.example.net'] }
  const service = new PublishService({
    store: () => store, netlifyToken: () => Promise.resolve('fake'), vercelToken: () => Promise.resolve('fake'), dir: '/nowhere', warn: vi.fn(),
    netlify: createNetlifyClient(doFetch), vercel: createVercelClient(doFetch), dns: dnsOf(records),
  })
  return { service, store, records, calls }
}

describe('what a person types', () => {
  it('takes an address as they copy it, and refuses what they cannot own', () => {
    expect(readDomain(' https://Shop.Example.com/page ')).toBe('shop.example.com')
    for (const bad of ['shop', 'a b.com', '10.0.0.1', 'x.netlify.app', '-a.com', '']) expect(() => readDomain(bad), bad).toThrow()
  })
  it('finds the domain that was bought by its name servers', async () => {
    const dns = dnsOf({ 'NS example.co.uk': ['a'], 'NS co.uk': ['b'] })
    expect(await boughtOf('shop.example.co.uk', dns)).toBe('example.co.uk')
  })
})

describe('Netlify', () => {
  it('names both records, waits for them, and is live with its certificate', async () => {
    let secured = false
    let proof = ''
    const f = await fixture('netlify', (method, path, body) => {
      if (method === 'PATCH' && body.custom_domain === null) return [200, {}]
      if (method === 'PATCH') return f.records['TXT netlify-challenge.example.com']?.includes(String(body.txt_record_value)) === true ? [200, {}] : [422, { message: 'TXT record not found' }]
      if (path.endsWith('/ssl')) return secured ? [200, { domains: ['shop.example.com'] }] : [404, {}]
      return [200, {}]
    })
    const first = await f.service.setDomain(owner, 'pub_1', 'shop.example.com')
    proof = (await f.store.published.get(owner, 'pub_1'))!.domainProof!
    expect(first).toEqual({ domain: 'shop.example.com', state: 'waiting', reason: null, records: [
      { type: 'CNAME', host: 'shop', value: 'shop-1.netlify.app', found: false }, { type: 'TXT', host: 'netlify-challenge', value: proof, found: false },
    ] })
    f.records['TXT netlify-challenge.example.com'] = [proof]
    f.records['CNAME shop.example.com'] = ['shop-1.netlify.app']
    expect((await f.service.domain(owner, 'pub_1'))!.state).toBe('securing')
    secured = true
    expect((await f.service.domain(owner, 'pub_1'))!.state).toBe('live')
    expect(f.service.wire((await f.service.list(owner))[0]!)).toMatchObject({ domain: 'shop.example.com', domain_live: true })
    expect(await f.service.setDomain(owner, 'pub_1', null)).toBeNull()
    expect(await f.service.setDomain(ownerId('other'), 'pub_1', null)).toBeUndefined()
  })
  it('says why when both records are there and it still refuses', async () => {
    const f = await fixture('netlify', () => [422, { message: 'taken by another site' }])
    f.records['A example.com'] = ['75.2.60.5']
    expect(await f.service.setDomain(owner, 'pub_1', 'example.com')).toEqual({ domain: 'example.com', state: 'waiting', reason: 'taken by another site', records: [{ type: 'A', host: '@', value: '75.2.60.5', found: true }] })
  })
})

describe('Vercel', () => {
  it('shows the address Vercel recommends and what proves the domain', async () => {
    let done = false
    const f = await fixture('vercel', (method, path) => {
      if (path.includes('/config')) return [200, { misconfigured: !done, recommendedCNAME: [{ rank: 2, value: 'old.vercel-dns.com.' }, { rank: 1, value: 'abc.vercel-dns-017.com.' }], recommendedIPv4: [] }]
      if (method === 'POST' && path.endsWith('/domains')) return done ? [400, { error: { message: 'exists' } }] : [200, {}]
      return done ? [200, { verified: true }] : [200, { verified: false, verification: [{ type: 'TXT', domain: '_vercel.example.com', value: 'vc-1' }] }]
    })
    expect(await f.service.setDomain(owner, 'pub_1', 'shop.example.com')).toMatchObject({ state: 'waiting', records: [
      { type: 'CNAME', host: 'shop', value: 'abc.vercel-dns-017.com', found: false }, { type: 'TXT', host: '_vercel', value: 'vc-1', found: false },
    ] })
    done = true
    expect(await f.service.domain(owner, 'pub_1')).toMatchObject({ state: 'live', records: [{ found: true }] })
  })
})

it('an Agentry link has no domain of its own', async () => {
  const f = await fixture('agentry', () => [200, {}])
  await expect(f.service.setDomain(owner, 'pub_1', 'shop.example.com')).rejects.toThrow(/Netlify or Vercel/u)
})
