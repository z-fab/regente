import path from "node:path";

const SECRET_FILES = new Set([".env", ".envrc", ".npmrc", ".netrc", ".dev.vars", ".pypirc", ".pgpass", ".git-credentials"]);

// Segredo pelo nome do arquivo ou da pasta, nunca por trecho no meio do caminho: `.env`, `.env.*`
// (menos `.env.example`), `*.pem`, `*.key`, `id_rsa*`, `credentials*`, `secrets*`...
export function isSecret(rel) {
  const base = path.basename(String(rel)).toLowerCase();
  if (SECRET_FILES.has(base)) return true;
  if (base.startsWith(".env.") && base !== ".env.example") return true;
  if (/\.(pem|key|p12|pfx)$/.test(base)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(base)) return true;
  return /^(credentials?|secrets?|client_secrets?)([._-]|$)/.test(base);
}
