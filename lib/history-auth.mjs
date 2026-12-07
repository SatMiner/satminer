export const HISTORY_DOMAIN = 'satminer.io';

export function historyChallengeText({ owner, id, issuedAt, expiresAt }) {
  return `${HISTORY_DOMAIN} requests wallet authorization for SatMiner.\n\nWallet: ${owner}\nAccess: Read SatMiner transaction activity.\nNonce: ${id}\nIssued: ${new Date(issuedAt).toISOString()}\nExpires: ${new Date(expiresAt).toISOString()}\n\nThis signature authorizes viewing activity only.`;
}
