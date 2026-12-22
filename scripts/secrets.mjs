import path from "node:path";

const SECRET_FILES = new Set([".env", ".envrc", ".npmrc", ".netrc", ".dev.vars", ".pypirc", ".pgpass", ".git-credentials"]);

// A secret by the name of the file or directory, never by a fragment in the middle of the path: `.env`,
// `.env.*` (except `.env.example`), `*.pem`, `*.key`, `id_rsa*`, `credentials*`, `secrets*`...
export function isSecret(rel) {
  const base = path.basename(String(rel)).toLowerCase();
  if (SECRET_FILES.has(base)) return true;
  if (base.startsWith(".env.") && base !== ".env.example") return true;
  if (/\.(pem|key|p12|pfx)$/.test(base)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(base)) return true;
  return /^(credentials?|secrets?|client_secrets?)([._-]|$)/.test(base);
}
