/**
 * WireGuard key generation + IPv4 allocation, mirroring services/wg/helper.go
 * (GenerateKeys = wgtypes/curve25519) and utils/net.go AllocateIP.
 */

function b64(u: Uint8Array): string {
  let s = ''
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i])
  return btoa(s)
}

/** X25519 keypair (base64), the WireGuard private/public key format. */
export async function generateWgKeys(): Promise<{ privateKeyBase64: string; publicKeyBase64: string }> {
  // X25519 is supported by Cloudflare Workers' WebCrypto. Cast the algorithm since
  // older @cloudflare/workers-types may not enumerate it.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const subtle = crypto.subtle as any
  const pair = (await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair
  const pubRaw = new Uint8Array((await subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer)
  const pkcs8 = new Uint8Array((await subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer)
  const privRaw = pkcs8.slice(pkcs8.length - 32) // X25519 pkcs8 ends with the 32-byte key
  return { privateKeyBase64: b64(privRaw), publicKeyBase64: b64(pubRaw) }
}

// ── IPv4 allocation ──
function ipv4ToInt(ip: string): number {
  const p = ip.split('.').map((x) => parseInt(x, 10))
  if (p.length !== 4 || p.some((n) => Number.isNaN(n) || n < 0 || n > 255)) throw new Error(`invalid ipv4: ${ip}`)
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0
}
function intToIpv4(n: number): string {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')
}

/**
 * Allocate `desired` if free & in-range, else the first free host in the CIDR
 * (excluding network + broadcast). `allocated` entries may carry a /bits suffix.
 * IPv4 only (the common case); throws for IPv6 — Phase 2.1.
 */
export function allocateIPv4(cidr: string, allocated: string[], desired = ''): string {
  const [base, bitsStr] = cidr.split('/')
  if (base.includes(':')) throw new Error('ipv6 allocation not supported yet')
  const bits = parseInt(bitsStr, 10)
  if (!(bits >= 0 && bits <= 32)) throw new Error(`invalid cidr: ${cidr}`)
  const baseInt = ipv4ToInt(base)
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
  const network = (baseInt & mask) >>> 0
  const broadcast = (network | (~mask >>> 0)) >>> 0
  const used = new Set(allocated.map((a) => a.split('/')[0]))

  if (desired) {
    const d = ipv4ToInt(desired)
    if (!used.has(desired) && d > network && d < broadcast) return desired
  }
  for (let ip = network + 1; ip < broadcast; ip++) {
    const s = intToIpv4(ip)
    if (!used.has(s)) return s
  }
  throw new Error('no available IP')
}

export function cidrBits(cidr: string): number {
  return parseInt(cidr.split('/')[1] ?? '32', 10)
}

// ── IPv6 allocation ──
function ipv6ToBigInt(ip: string): bigint {
  let head = ip
  let tail = ''
  if (ip.includes('::')) {
    const idx = ip.indexOf('::')
    head = ip.slice(0, idx)
    tail = ip.slice(idx + 2)
  }
  const headParts = head ? head.split(':').filter((s) => s !== '') : []
  const tailParts = tail ? tail.split(':').filter((s) => s !== '') : []
  const missing = 8 - headParts.length - tailParts.length
  if (missing < 0) throw new Error(`invalid ipv6: ${ip}`)
  const parts = [...headParts, ...Array(missing).fill('0'), ...tailParts]
  let v = 0n
  for (const p of parts) v = (v << 16n) | BigInt(parseInt(p || '0', 16) & 0xffff)
  return v
}
function bigIntToIpv6(v: bigint): string {
  const parts: string[] = []
  for (let i = 7; i >= 0; i--) parts.push(((v >> BigInt(i * 16)) & 0xffffn).toString(16))
  return parts.join(':')
}
const normV6 = (ip: string): string => bigIntToIpv6(ipv6ToBigInt(ip))

function allocateIPv6(cidr: string, allocated: string[], desired = ''): string {
  const [base, bitsStr] = cidr.split('/')
  const bits = parseInt(bitsStr, 10)
  if (!(bits >= 0 && bits <= 128)) throw new Error(`invalid cidr: ${cidr}`)
  const full = (1n << 128n) - 1n
  const baseInt = ipv6ToBigInt(base)
  const mask = bits === 0 ? 0n : (full << BigInt(128 - bits)) & full
  const network = baseInt & mask
  const broadcast = network | (~mask & full)
  const used = new Set(allocated.map((a) => normV6(a.split('/')[0])))
  if (desired) {
    const d = ipv6ToBigInt(desired)
    if (!used.has(bigIntToIpv6(d)) && d > network && d < broadcast) return desired
  }
  const limit = network + 100000n // bound the scan for huge prefixes
  for (let ip = network + 1n; ip < broadcast && ip < limit; ip++) {
    const s = bigIntToIpv6(ip)
    if (!used.has(s)) return s
  }
  throw new Error('no available IP')
}

/** Allocate an address from an IPv4 or IPv6 CIDR (tries `desired` first). */
export function allocateIP(cidr: string, allocated: string[], desired = ''): string {
  return cidr.split('/')[0].includes(':') ? allocateIPv6(cidr, allocated, desired) : allocateIPv4(cidr, allocated, desired)
}
