/**
 * Pluggable secret-at-rest protection seam.
 *
 * - In Electron Desktop mode, backed by `safeStorage` (Windows DPAPI / macOS Keychain).
 * - In plain Node CLI mode, falls back cleanly to plaintext while never sending
 *   undecryptable `enc:v1:` ciphertext strings as live credentials.
 */

export const ENCRYPTED_SECRET_PREFIX = "enc:v1:";

export interface SecretCipher {
  readonly backend: string;
  readonly available: boolean;
  encrypt(plain: string): string;
  decrypt(base64Payload: string): string;
}

export const NOOP_SECRET_CIPHER: SecretCipher = {
  backend: "plaintext",
  available: false,
  encrypt: (plain: string) => plain,
  decrypt: () => {
    throw new Error("OS secret encryption is unavailable in current runtime");
  },
};

export function isEncryptedSecret(value: string): boolean {
  return typeof value === "string" && value.startsWith(ENCRYPTED_SECRET_PREFIX);
}

export function protectSecret(value: string, cipher: SecretCipher): string {
  if (!value) return "";
  if (!cipher.available) return value;
  if (isEncryptedSecret(value)) return value;
  try {
    const payload = cipher.encrypt(value);
    return `${ENCRYPTED_SECRET_PREFIX}${payload}`;
  } catch (err) {
    console.warn(
      `[CyberStar][secretStore] 加密凭证失败（backend=${cipher.backend}），已保留原值：`,
      err instanceof Error ? err.message : String(err),
    );
    return value;
  }
}

export function unprotectSecret(
  value: string,
  cipher: SecretCipher,
): { value: string; wasEncrypted: boolean; undecryptable: boolean } {
  if (!value) {
    return { value: "", wasEncrypted: false, undecryptable: false };
  }
  if (!isEncryptedSecret(value)) {
    return { value, wasEncrypted: false, undecryptable: false };
  }
  if (!cipher.available) {
    return { value: "", wasEncrypted: true, undecryptable: true };
  }
  try {
    const payload = value.slice(ENCRYPTED_SECRET_PREFIX.length);
    const plain = cipher.decrypt(payload);
    return { value: plain, wasEncrypted: true, undecryptable: false };
  } catch (err) {
    console.warn(
      `[CyberStar][secretStore] 解密已保存凭证失败（backend=${cipher.backend}），需要重新填写：`,
      err instanceof Error ? err.message : String(err),
    );
    return { value: "", wasEncrypted: true, undecryptable: true };
  }
}
