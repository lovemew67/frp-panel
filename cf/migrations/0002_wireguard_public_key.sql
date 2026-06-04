-- The Go model stores only the WireGuard private key and derives the public key at
-- runtime (wgtypes.Key.PublicKey()). On Workers there's no easy raw-private→public
-- X25519 derivation, so we persist the public key (captured at create time) for the
-- mesh peer computation. See cf/src/wg/helpers.ts (generateWgKeys returns both).
ALTER TABLE wireguards ADD COLUMN public_key TEXT;
