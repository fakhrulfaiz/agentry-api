/** The person's own domain for a published site: what they type, and the DNS records they add where they bought it. */

import { Resolver } from 'node:dns/promises'
import { domainToASCII } from 'node:url'
import { PublishError } from './files.ts'

/** A record to add at the company the domain is from. */
export interface DomainRecord {
  type: string
  /** What goes into the field Name or Host there: without the domain itself, `@` for the domain alone. */
  host: string
  value: string
  /** Whether it was found. */
  found: boolean
}

export interface DomainState {
  domain: string
  state: 'waiting' | 'securing' | 'live'
  records: DomainRecord[]
  /** What the host says is still wrong. */
  reason: string | null
}

export interface Dns {
  ns(name: string): Promise<string[]>
  cname(name: string): Promise<string[]>
  a(name: string): Promise<string[]>
  txt(name: string): Promise<string[]>
}

/** Nothing found, and no answer, are the same here: the record is not there yet. */
export function createDns(): Dns {
  const resolver = new Resolver({ timeout: 3000, tries: 2 })
  const none = (): string[] => []
  return {
    ns: name => resolver.resolveNs(name).catch(none),
    cname: name => resolver.resolveCname(name).catch(none),
    a: name => resolver.resolve4(name).catch(none),
    txt: name => resolver.resolveTxt(name).then(rows => rows.map(row => row.join('')), none),
  }
}

const HOSTS = ['netlify.app', 'vercel.app']

/** @throws PublishError when it is no domain a person can own. */
export function readDomain(given: string): string {
  const domain = domainToASCII(given.trim().replace(/^https?:\/\//iu, '').replace(/[/?#].*$/u, '').replace(/\.$/u, '')).toLowerCase()
  const labels = domain.split('.')
  const fine = domain.length <= 253 && labels.length >= 2 && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)) && !/^\d+$/u.test(labels.at(-1)!)
  if (!fine) throw new PublishError('Write the domain like shop.example.com.')
  if (HOSTS.some(host => domain === host || domain.endsWith(`.${host}`))) throw new PublishError('Write a domain that you own.')
  return domain
}

/** The domain that was bought, of which this is a part: the shortest one with name servers of its own (`example.co.uk`, not `co.uk`). */
export async function boughtOf(domain: string, dns: Dns): Promise<string> {
  const labels = domain.split('.')
  for (let from = 0; from <= labels.length - 2; from += 1) {
    const name = labels.slice(from).join('.')
    if ((await dns.ns(name)).length > 0) return name
  }
  return labels.slice(-2).join('.')
}

/** `shop` for `shop.example.com`, `@` for `example.com`. */
export const hostIn = (name: string, bought: string): string => name === bought ? '@' : name.endsWith(`.${bought}`) ? name.slice(0, -bought.length - 1) : name

export const plain = (name: string): string => name.toLowerCase().replace(/\.$/u, '')
