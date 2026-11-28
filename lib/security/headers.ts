export function contentSecurityPolicy(nonce: string, development = false): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ""}`,
    // Graph geometry and theme tokens use React style attributes.
    "style-src 'self' 'unsafe-inline'",
    `connect-src 'self'${development ? " ws: wss:" : ""}`,
    "img-src 'self' data: https:", "font-src 'self'", "worker-src 'self' blob:",
    "object-src 'none'", "base-uri 'self'", "frame-ancestors 'none'", "form-action 'self'",
    // Safari also upgrades http://localhost subresources, which breaks a local `next start`.
    // Set CSP_UPGRADE_INSECURE=false in .env.local to omit it; production keeps it by default.
    ...(!development && process.env.CSP_UPGRADE_INSECURE !== "false" ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
}
