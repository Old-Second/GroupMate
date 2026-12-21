/** Decodes the Base64 payload segment of a JWT string without verifying signatures. */
export function decrypt (jwtToken: string): string {
  const parts = jwtToken.split('.')
  const encodedPayload = parts[1] ?? ''
  return Buffer.from(encodedPayload, 'base64').toString('utf-8')
}
