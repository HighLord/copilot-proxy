'use strict';

// File uploads for Copilot Chat.
//
// Copilot has no direct file upload over the Chathub WebSocket. The browser instead uploads the
// file to the user's "Microsoft Copilot Chat Files" library via Graph, then references it in the
// chat message with a `messageAnnotations` entry of type "LocalFile". This module reproduces that
// flow server-side. The Chathub chat token has no Files scope, so uploads use the M365Chat
// client's own refresh token (captured from MSAL at sign-in) to obtain a Graph/SharePoint token.

const config = require('./config');

class UploadError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'UploadError';
    this.status = status;
  }
}

// --- driveId / annotation id helpers (verified against a captured HAR) ---------------------------

// SharePoint `parentReference.driveId` values are `b!<base64url(32 or 48 bytes)>`: two or three GUIDs
// (site id, web id, and on newer tenants the list id), each encoded little-endian (first three fields
// byte-swapped). Returns { siteId, webId, listId } (listId is '' on the 2-GUID form).
function decodeDriveId(driveId) {
  const b64 = String(driveId ?? '').replace(/^b!/, '');
  let buf;
  try {
    buf = Buffer.from(b64, 'base64url');
  } catch {
    return null;
  }
  if (buf.length !== 32 && buf.length !== 48) return null;
  const guidAt = (start) => {
    const b = buf.subarray(start, start + 16);
    const d1 = Buffer.from(b.subarray(0, 4)).reverse().toString('hex');
    const d2 = Buffer.from(b.subarray(4, 6)).reverse().toString('hex');
    const d3 = Buffer.from(b.subarray(6, 8)).reverse().toString('hex');
    const d4 = b.subarray(8, 16).toString('hex');
    return `${d1}-${d2}-${d3}-${d4.slice(0, 4)}-${d4.slice(4)}`;
  };
  return { siteId: guidAt(0), webId: guidAt(16), listId: buf.length === 48 ? guidAt(32) : '' };
}

// The LocalFile annotation id is "SPO_<base64url(siteId,webId,listId)>_<itemId>".
function buildFileAnnotation({ itemId, siteId, webId, listId, name, url }) {
  const encoded = Buffer.from(`${siteId},${webId},${listId}`).toString('base64url');
  return {
    id: `SPO_${encoded}_${itemId}`,
    text: name,
    url,
    messageAnnotationType: 'LocalFile',
  };
}

// --- Graph token acquisition ---------------------------------------------------------------------

function isGraphAudience(jwt) {
  try {
    const parts = String(jwt).split('.');
    if (parts.length !== 3) return false;
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const aud = String(claims.aud ?? '').toLowerCase();
    return aud.includes('graph.microsoft.com') || aud === '00000003-0000-0000-c000-000000000000';
  } catch {
    return false;
  }
}

function tokenIsValid(rec) {
  return Boolean(
    rec && rec.graphToken
    && (rec.graphTokenExp - config.GRAPH_TOKEN_EXPIRY_SKEW_SECONDS) > Math.floor(Date.now() / 1000)
    && isGraphAudience(rec.graphToken),
  );
}

async function getGraphToken(session, { forceRefresh = false } = {}) {
  if (!forceRefresh && tokenIsValid(session)) {
    return { token: session.graphToken, expiresIn: session.graphTokenExp - Math.floor(Date.now() / 1000) };
  }
  if (!session.refreshToken) {
    throw new UploadError(
      'This session has no file-upload token. Re-capture it with the extension, or on the sign-in '
      + 'screen choose "Paste a token instead" and fill in the upload refresh token under Advanced.',
      403,
    );
  }
  const params = new URLSearchParams({
    client_id: config.UPLOAD_CLIENT_ID,
    redirect_uri: config.UPLOAD_REDIRECT_URI,
    grant_type: 'refresh_token',
    client_info: '1',
    refresh_token: session.refreshToken,
    scope: 'https://graph.microsoft.com/.default openid profile offline_access',
  });
  let res;
  try {
    res = await fetch(`${config.LOGIN_AUTHORITY}/${session.tid}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded;charset=utf-8' },
      body: params.toString(),
    });
  } catch (error) {
    throw new UploadError(`Could not reach Microsoft to get an upload token: ${error.message}`);
  }
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json())?.error_description ?? ''; } catch { /* ignore */ }
    throw new UploadError(`Microsoft refused to issue an upload token (HTTP ${res.status})${detail ? `: ${detail}` : ''}. Sign in again.`, 403);
  }
  const body = await res.json();
  if (!body.access_token) throw new UploadError('Microsoft returned no upload token. Sign in again.', 403);
  return { token: body.access_token, expiresIn: Number(body.expires_in) || 3600 };
}

// --- upload --------------------------------------------------------------------------------------

// Uploads `data` to the Copilot upload folder and returns { itemId, siteId, webId, listId, name, url, annotation }.
async function uploadFile({ session, name, data, mimeType = 'application/octet-stream' }) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const cleanName = String(name ?? 'file').replace(/[\\/:*?"<>|]/g, '_') || 'file';
  let { token } = await getGraphToken(session);
  let headers = { authorization: `Bearer ${token}` };

  // 1. Create an upload session in the Copilot uploads folder.
  const createSession = async (authHeaders) => fetch(
    `${config.GRAPH_BASE_URL}/me/drive/special/${config.UPLOAD_FOLDER_PATH}:/${encodeURIComponent(cleanName)}:/createUploadSession`,
    {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace', name: cleanName } }),
    },
  );
  let createRes;
  try {
    createRes = await createSession(headers);
    if ((createRes.status === 401 || createRes.status === 403) && session.refreshToken) {
      ({ token } = await getGraphToken(session, { forceRefresh: true }));
      headers = { authorization: `Bearer ${token}` };
      createRes = await createSession(headers);
    }
  } catch (error) {
    throw new UploadError(`Could not reach Microsoft Graph: ${error.message}`);
  }
  if (!createRes.ok) {
    throw new UploadError(`Microsoft Graph rejected the upload session (HTTP ${createRes.status}). Sign in again.`, createRes.status === 401 || createRes.status === 403 ? 403 : 502);
  }
  const { uploadUrl } = await createRes.json();
  if (!uploadUrl) throw new UploadError('Microsoft Graph returned no upload URL.');

  // 2. Put the bytes (the SharePoint uploadSession URL is pre-authenticated; do not send a Graph Bearer token).
  let putRes;
  try {
    putRes = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'content-range': `bytes 0-${buffer.length - 1}/${buffer.length}`,
        'content-type': mimeType,
        prefer: 'ExtractTextOnCommit, pacToken=N',
      },
      body: buffer,
    });
  } catch (error) {
    throw new UploadError(`Could not upload the file: ${error.message}`);
  }
  if (!putRes.ok) {
    throw new UploadError(`Uploading the file failed (HTTP ${putRes.status}).`);
  }
  const item = await putRes.json();
  const itemId = item.id;
  const siteId = item.parentReference?.siteId;
  const webUrl = item.webUrl ?? item['@microsoft.graph.downloadUrl'] ?? '';
  if (!itemId || !siteId) throw new UploadError('Microsoft returned an unexpected upload result.');
  const ids = decodeDriveId(item.parentReference?.driveId);
  const webId = ids?.webId ?? '';
  let listId = ids?.listId ?? '';

  // Older tenants encode only site+web in driveId; fall back to a list lookup for the list id.
  if (!listId && item.parentReference?.driveId) {
    try {
      const listRes = await fetch(`${config.GRAPH_BASE_URL}/drives/${encodeURIComponent(item.parentReference.driveId)}/list`, { headers });
      if (listRes.ok) listId = (await listRes.json())?.id ?? '';
    } catch { /* list id is best-effort */ }
  }

  const annotation = buildFileAnnotation({ itemId, siteId, webId, listId, name: cleanName, url: webUrl });
  return { itemId, siteId, webId, listId, name: cleanName, url: webUrl, annotation };
}

module.exports = { uploadFile, getGraphToken, buildFileAnnotation, decodeDriveId, UploadError };
