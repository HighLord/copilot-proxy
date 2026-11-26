'use strict';

const HTTP_UNAUTHORIZED = 401;

class SessionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionError';
    this.status = HTTP_UNAUTHORIZED;
  }
}

function decodeBase64UrlJson(segment) {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

// Identifies the shape of a captured Chathub access_token without throwing:
//   - 'jwt': a conventional signed token (header.payload.signature, 3 segments). Its payload is
//     readable JSON and is what copilot.cloud.microsoft sends.
//   - 'jwe': an encrypted token (header..encrypted-key.iv.ciphertext.tag, 5 segments). Its payload
//     is ciphertext and cannot be read here; only the header (alg/enc) decodes. This is the format
//     copilot.com sends, so oid/tid/email/exp must be supplied separately for these tokens.
//   - 'unknown': neither shape — not a token this proxy can use.
// The signature is never verified either way; Copilot itself is the authority on token validity.
function inspectToken(token) {
  const parts = String(token).split('.');

  if (parts.length === 3) {
    let claims = null;
    try {
      claims = decodeBase64UrlJson(parts[1]);
    } catch {
      claims = null;
    }
    return { format: 'jwt', claims };
  }

  if (parts.length === 5) {
    let header = null;
    try {
      header = decodeBase64UrlJson(parts[0]);
    } catch {
      header = null;
    }
    return { format: 'jwe', claims: null, header };
  }

  return { format: 'unknown', claims: null };
}

// Claims are read only to build the URL and check expiry. The signature is NOT verified;
// Copilot itself is the authority on whether the token is valid.
// Only ever succeeds for a conventional JWT — callers that may also receive a copilot.com JWE
// should check inspectToken() first rather than rely on this throwing to tell the two apart.
function parseClaims(token) {
  const { format, claims, header } = inspectToken(token);
  if (format === 'jwe') {
    throw new SessionError(
      `Token is an encrypted session token (JWE: ${header?.alg ?? '?'}/${header?.enc ?? '?'}), `
      + 'not a JWT — its oid, tid, email and expiry must be supplied separately',
    );
  }
  if (format !== 'jwt' || !claims) {
    throw new SessionError(format === 'jwt' ? 'Token payload could not be decoded' : 'Token is not a JWT');
  }
  if (!claims.oid || !claims.tid || !claims.exp) {
    throw new SessionError('Token is missing oid, tid or exp claims');
  }
  return claims;
}

// The Chathub access token carries oid/tid/exp plus, usually, upn or email. Fall back to the
// address typed at sign-in when the token does not carry an email-ish claim.
function identityFromClaims(claims, fallbackEmail) {
  const email = String(claims.upn || claims.email || claims.preferred_username || fallbackEmail || '').toLowerCase();
  const name = claims.name
    || (claims.given_name && claims.family_name ? `${claims.given_name} ${claims.family_name}` : '')
    || (email ? email.split('@')[0] : '');
  return { oid: claims.oid, tid: claims.tid, exp: claims.exp, email, name };
}

module.exports = { parseClaims, identityFromClaims, inspectToken, SessionError };
