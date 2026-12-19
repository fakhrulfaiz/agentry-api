import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { runCodeStep } from '../src/workflows/code.ts'
import { isPublicAddress, runHttpStep } from '../src/workflows/http.ts'
import type { StepContext } from '../src/workflows/runner.ts'

const step = (fields: Record<string, string>, input = '', byName: Array<[string, string]> = []): StepContext => ({
  owner: ownerId('alice'), workflow: { id: 'wf', title: 'F' }, runId: 'wr', stepId: 'ws_1', node: { id: 'n', kind: 'http', at: { x: 0, y: 0 }, fields },
  input, refs: { input, byName: new Map(byName) }, signal: new AbortController().signal, setSession: async () => {}, setWaiting: async () => {},
})

let base = ''
const server = createServer((req, res) => {
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    if (req.url === '/missing') { res.writeHead(404); res.end(`no key ${String(req.headers.authorization)}`); return }
    if (req.url === '/away') { res.writeHead(302, { location: 'http://127.0.0.1/' }); res.end(); return }
    res.end(JSON.stringify({ method: req.method, url: req.url, auth: req.headers.authorization, type: req.headers['content-type'], body }))
  })
})
beforeAll(async () => { await new Promise<void>(done => server.listen(0, '127.0.0.1', done)); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
afterAll(() => { server.close() })

const deps = { secret: async (_owner: unknown, name: string) => (name === 'API' ? 'sk-secret-value' : undefined), isAllowed: () => true }

describe('isPublicAddress', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1'])('refuses %s', address => {
    expect(isPublicAddress(address)).toBe(false)
  })
  it.each(['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111'])('allows %s', address => { expect(isPublicAddress(address)).toBe(true) })
})

describe('runHttpStep', () => {
  it('fills references and Vault values once, and masks the value in what comes back', async () => {
    const result = await runHttpStep(deps, step({ method: 'POST', url: `${base}/x?q={{input}}`, headers: 'Authorization: Bearer {{secret:API}}', body: '{"t":"{{Start}}"}' }, 'a b', [['Start', '{{secret:API}}']]))
    expect(JSON.parse(result.output)).toEqual({ method: 'POST', url: '/x?q=a%20b', auth: 'Bearer ***', type: 'application/json', body: '{"t":"{{secret:API}}"}' })
  })

  it('fails on an error answer without showing the value, and does not follow a redirect', async () => {
    await expect(runHttpStep(deps, step({ method: 'GET', url: `${base}/missing`, headers: 'Authorization: {{secret:API}}' }))).rejects.toThrow(/404: no key \*\*\*/)
    await expect(runHttpStep(deps, step({ method: 'GET', url: `${base}/away` }))).rejects.toThrow(/302/)
  })

  it.each<[string, RegExp]>([
    ['http://{{input}}/x', /written out/], ['{{input}}', /must start with/], ['http://{{secret:API}}.example.com', /written out/],
  ])('refuses the address %s', async (url, message) => {
    await expect(runHttpStep(deps, step({ method: 'GET', url }, 'evil.example'))).rejects.toThrow(message)
  })

  it('refuses a private address, also by name', async () => {
    const strict = { secret: deps.secret }
    await expect(runHttpStep(strict, step({ method: 'GET', url: base }))).rejects.toThrow(/private network/)
    await expect(runHttpStep(strict, step({ method: 'GET', url: base.replace('127.0.0.1', 'localhost') }))).rejects.toThrow(/private network/)
  })

  it('names a Vault value that does not exist', async () => {
    await expect(runHttpStep(deps, step({ method: 'GET', url: base, headers: 'X: {{secret:NOPE}}' }))).rejects.toThrow(/no secret "NOPE"/)
  })
})

describe('runCodeStep', () => {
  const sandbox = vi.fn(async () => ({ code: 0, stdout: 'out\n', stderr: '' }))

  it('sends the code, the input and the earlier steps as files, never filled into the code', async () => {
    const result = await runCodeStep({ run: sandbox }, step({ language: 'python', code: 'print("{{input}}")', sandboxId: 'env_1' }, 'hi', [['Start', 'x']]))
    expect(result.output).toBe('out')
    expect(sandbox).toHaveBeenCalledWith(expect.anything(), 'env_1', { 'main.py': 'print("{{input}}")', 'input.txt': 'hi', 'steps.json': '{"Start":"x"}' }, 'python3 main.py < input.txt', expect.anything())
  })

  it('fails with the end of the error output', async () => {
    await expect(runCodeStep({ run: async () => ({ code: 1, stdout: '', stderr: 'Traceback\nNameError: x' }) }, step({ language: 'javascript', code: 'x', sandboxId: 'env_1' }))).rejects.toThrow(/exit 1.*NameError: x/s)
  })

  it('needs a sandbox', async () => {
    await expect(runCodeStep({ run: sandbox }, step({ language: 'python', code: 'x' }))).rejects.toThrow(/choose a sandbox/)
  })
})
