import { createHash } from "node:crypto";
import { utils as ssh2Utils } from "ssh2";

const ALLOWED_SSH_KEY_TYPES = new Set([
  "ssh-ed25519",
  "ssh-rsa",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "sk-ssh-ed25519@openssh.com",
  "sk-ecdsa-sha2-nistp256@openssh.com",
]);

export interface ParsedSshPublicKey {
  keyType: string;
  keyData: string;
  comment: string | null;
  normalized: string;
  fingerprint: string;
}

/**
 * Validates an OpenSSH public key line using `ssh2.utils.parseKey()` and
 * computes its standard SHA256 fingerprint. Rejects private keys, malformed
 * blobs, and unsupported key types.
 */
export function parseOpenSshPublicKey(input: string): ParsedSshPublicKey | null {
  const trimmed = input.trim();
  if (!trimmed || trimmed.includes("\n") || trimmed.includes("\r")) {
    return null;
  }

  const parsed = ssh2Utils.parseKey(trimmed);
  if (parsed instanceof Error || Array.isArray(parsed) || parsed.isPrivateKey()) {
    return null;
  }

  if (!ALLOWED_SSH_KEY_TYPES.has(parsed.type)) {
    return null;
  }

  const pubBlob = parsed.getPublicSSH();
  if (!pubBlob || pubBlob.length === 0) {
    return null;
  }

  const keyData = pubBlob.toString("base64");
  const comment = parsed.comment?.trim() || null;
  const normalized = comment ? `${parsed.type} ${keyData} ${comment}` : `${parsed.type} ${keyData}`;
  const digest = createHash("sha256").update(pubBlob).digest("base64").replace(/=+$/, "");

  return {
    keyType: parsed.type,
    keyData,
    comment,
    normalized,
    fingerprint: `SHA256:${digest}`,
  };
}
