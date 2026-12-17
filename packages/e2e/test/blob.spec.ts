import type { ModuleWorkerWithMessagePortRpcParent, PlainMessagePortRpc } from '@lvce-editor/rpc'
import { expect, test as base } from '@playwright/test'
import { nodeResolve } from '@rollup/plugin-node-resolve'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { rollup } from 'rollup'

interface BlobCommandResult {
  readonly 'Blob.base64StringToBlob': Blob
  readonly 'Blob.binaryStringToBlob': Blob
  readonly 'Blob.blobToBinaryString': string
}

type InvokeBlobCommand = <Method extends keyof BlobCommandResult>(method: Method, ...params: unknown[]) => Promise<BlobCommandResult[Method]>

// Keep Blobs inside the browser so the round trip also tests structured cloning
// across the candidate worker's actual RPC boundary.
declare global {
  var invokeBlobCommand: InvokeBlobCommand
  // Unset until beforeEach has created the worker.
  var disposeBlobWorker: (() => Promise<void>) | undefined
}

interface BrowserRpc {
  readonly ModuleWorkerWithMessagePortRpcParent: typeof ModuleWorkerWithMessagePortRpcParent
  readonly PlainMessagePortRpc: typeof PlainMessagePortRpc
}

const origin = 'https://blob-worker.test'
const workerUrl = `${origin}/worker.js`
const rpcUrl = `${origin}/rpc.js`

interface Bundles {
  readonly rpc: string
  readonly worker: Buffer
}

const test = base.extend<object, { bundles: Bundles }>({
  bundles: [
    // Playwright requires an object pattern even when the fixture has no dependencies.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const worker = await readFile(new URL('../../../.tmp/dist/dist/blobWorkerMain.js', import.meta.url))
      const entry = fileURLToPath(new URL('blob-rpc.js', import.meta.url))
      const bundle = await rollup({
        external: ['ws', 'electron'],
        input: entry,
        plugins: [nodeResolve()],
        treeshake: { propertyReadSideEffects: false },
      })
      let rpc: string
      try {
        const { output } = await bundle.generate({ format: 'es', inlineDynamicImports: true })
        rpc = output[0].code
      } finally {
        await bundle.close()
      }
      await use({ rpc, worker })
    },
    { scope: 'worker' },
  ],
})

test.beforeEach(async ({ bundles, page }) => {
  await page.route(workerUrl, (route) => route.fulfill({ body: bundles.worker, contentType: 'text/javascript' }))
  await page.route(rpcUrl, (route) => route.fulfill({ body: bundles.rpc, contentType: 'text/javascript' }))
  await page.route(`${origin}/`, (route) => route.fulfill({ body: '<!doctype html><title>Blob worker test</title>', contentType: 'text/html' }))
  await page.goto(`${origin}/`)
  await page.evaluate(
    async ({ rpcUrl, workerUrl }) => {
      const { ModuleWorkerWithMessagePortRpcParent, PlainMessagePortRpc }: BrowserRpc = await import(rpcUrl)
      const { port1, port2 } = new MessageChannel()
      const rpc = await PlainMessagePortRpc.create({ commandMap: {}, messagePort: port1 })
      globalThis.disposeBlobWorker = rpc.dispose
      await ModuleWorkerWithMessagePortRpcParent.create({ commandMap: {}, port: port2, url: workerUrl })
      globalThis.invokeBlobCommand = rpc.invoke
    },
    { rpcUrl, workerUrl },
  )
})

test.afterEach(async ({ page }) => {
  await page.evaluate(() => globalThis.disposeBlobWorker?.())
})

test('base64 round trip through the built worker', async ({ page }) => {
  const text = await page.evaluate(async () => {
    const blob = await invokeBlobCommand('Blob.base64StringToBlob', 'SGVsbG8gV29ybGQ=')
    return invokeBlobCommand('Blob.blobToBinaryString', blob)
  })
  expect(text).toBe('Hello World')
})

test('base64 conversion preserves binary bytes', async ({ page }) => {
  const bytes = await page.evaluate(async () => {
    const blob = await invokeBlobCommand('Blob.base64StringToBlob', 'AP+A/w==')
    return [...new Uint8Array(await blob.arrayBuffer())]
  })
  expect(bytes).toEqual([0, 255, 128, 255])
})

test('binary string round trip preserves non-ASCII bytes, size and type', async ({ page }) => {
  const result = await page.evaluate(async () => {
    // eslint-disable-next-line e18e/prefer-string-fromcharcode
    const binaryString = String.fromCodePoint(0, 127, 128, 255)
    const blob = await invokeBlobCommand('Blob.binaryStringToBlob', binaryString, 'application/octet-stream')
    const roundTrip: string = await invokeBlobCommand('Blob.blobToBinaryString', blob)
    return {
      bytes: Array.from(roundTrip, (character) => character.codePointAt(0)),
      size: blob.size,
      type: blob.type,
    }
  })
  expect(result).toEqual({ bytes: [0, 127, 128, 255], size: 4, type: 'application/octet-stream' })
})

test('empty binary string round trips through an empty Blob', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const blob = await invokeBlobCommand('Blob.binaryStringToBlob', '', 'text/plain')
    const binaryString = await invokeBlobCommand('Blob.blobToBinaryString', blob)
    return { binaryString, size: blob.size, type: blob.type }
  })
  expect(result).toEqual({ binaryString: '', size: 0, type: 'text/plain' })
})

test('reads an independently created Blob containing every byte value', async ({ page }) => {
  const bytes = await page.evaluate(async () => {
    const source = Uint8Array.from({ length: 256 }, (_, index) => index)
    const blob = new Blob([source], { type: 'application/octet-stream' })
    const binaryString = await invokeBlobCommand('Blob.blobToBinaryString', blob)
    return Array.from(binaryString, (character) => character.codePointAt(0))
  })
  expect(bytes).toEqual(Array.from({ length: 256 }, (_, index) => index))
})

test('reports invalid base64 without disrupting other requests', async ({ page }) => {
  const [invalid, valid] = await page.evaluate(async () => {
    const [invalid, valid] = await Promise.allSettled([
      invokeBlobCommand('Blob.base64StringToBlob', '!!!invalid!!!'),
      invokeBlobCommand('Blob.blobToBinaryString', new Blob(['still usable'])),
    ])
    return [invalid.status === 'rejected' ? String(invalid.reason) : null, valid] as const
  })
  expect(invalid).toContain('Failed to convert base64 string to blob')
  expect(valid).toEqual({ status: 'fulfilled', value: 'still usable' })
  await expect(page.evaluate(() => invokeBlobCommand('Blob.blobToBinaryString', new Blob(['next request'])))).resolves.toBe('next request')
})
