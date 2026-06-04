import bcrypt from 'bcryptjs'

/**
 * Password + secret comparison, compatible with the Go Master.
 *  - Passwords: bcrypt cost 14 (utils/hash.go). bcryptjs verifies Go's
 *    golang.org/x/crypto/bcrypt hashes (both are standard bcrypt). Do NOT switch
 *    algorithms — it would invalidate every existing password.
 *  - ConnectSecret / user.Token: random uuid v4, compared with timing-safe equality.
 */

const BCRYPT_COST = 14

export async function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, BCRYPT_COST)
}

export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  if (!hash) return false
  try {
    return await bcrypt.compare(plain, hash)
  } catch {
    return false
  }
}

/** Constant-time string compare for secrets/tokens. */
export function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder()
  const ab = enc.encode(a)
  const bb = enc.encode(b)
  if (ab.length !== bb.length) return false
  let diff = 0
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i]
  return diff === 0
}
