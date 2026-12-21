import { createHash } from "node:crypto";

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
 * Validates an OpenSSH public key line and computes its SHA256 fingerprint.
 * Returns null if the format or binary wire header is invalid.
 */
export function parseOpenSshPublicKey(input: string): ParsedSshPublicKey | null {
  const trimmed = input.trim();
  if (!trimmed || trimmed.includes("\n") || trimmed.includes("\r")) {
    return null;
  }

  const parts = trimmed.split(/\s+/);
  if (parts.length < 2) {
    return null;
  }

  const [keyType, keyData, ...commentParts] = parts;
  if (!keyType || !keyData || !ALLOWED_SSH_KEY_TYPES.has(keyType)) {
    return null;
  }

  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(keyData) || keyData.length % 4 !== 0) {
    return null;
  }

  const raw = Buffer.from(keyData, "base64");
  // Re-encode check to reject non-canonical garbage
  if (raw.length < 16 || raw.toString("base64") !== keyData) {
    return null;
  }

  // OpenSSH public key blob starts with uint32 big-endian length + ASCII key type string
  const typeLen = raw.readUInt32BE(0);
  if (typeLen <= 0 || 4 + typeLen > raw.length) {
    return null;
  }
  const embeddedType = raw.subarray(4, 4 + typeLen).toString("ascii");
  if (embeddedType !== keyType) {
    return null;
  }

  const comment = commentParts.length > 0 ? commentParts.join(" ") : null;
  const normalized = comment ? `${keyType} ${keyData} ${comment}` : `${keyType} ${keyData}`;
  const digest = createHash("sha256").update(raw).digest("base64").replace(/=+$/, "");

  return {
    keyType,
    keyData,
    comment,
    normalized,
    fingerprint: `SHA256:${digest}`,
  };
}
