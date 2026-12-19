var extensionApi;

if (typeof browser !== 'undefined') extensionApi = browser;
else if (typeof chrome !== 'undefined') extensionApi = chrome;

if (!extensionApi) throw new Error('extension API not found. Both `chrome` and `browser` are undefined.');

var WEBDAV_ENVELOPE_FORMAT = 'better-trading-webdav-backup';
var WEBDAV_ENVELOPE_VERSION = 1;
var WEBDAV_PBKDF2_ITERATIONS = 310000;

function webdavError(code, message, status) {
  var error = new Error(message || code);
  error.code = code;
  error.status = status || null;
  return error;
}

function bytesToBase64(bytes) {
  var binary = '';
  for (var i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(base64) {
  var binary = atob(base64);
  var bytes = new Uint8Array(binary.length);
  for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function sha256Hex(text) {
  var digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map(function(byte) {
      return byte.toString(16).padStart(2, '0');
    })
    .join('');
}

async function deriveWebdavKey(passphrase, salt, iterations) {
  var keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  return crypto.subtle.deriveKey(
    {name: 'PBKDF2', salt: salt, iterations: iterations, hash: 'SHA-256'},
    keyMaterial,
    {name: 'AES-GCM', length: 256},
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptWebdavSnapshot(snapshot, passphrase) {
  if (!passphrase) throw webdavError('config', 'Passphrase is required');
  var salt = crypto.getRandomValues(new Uint8Array(16));
  var iv = crypto.getRandomValues(new Uint8Array(12));
  var key = await deriveWebdavKey(passphrase, salt, WEBDAV_PBKDF2_ITERATIONS);
  var plaintext = new TextEncoder().encode(JSON.stringify(snapshot));
  var ciphertext = await crypto.subtle.encrypt({name: 'AES-GCM', iv: iv}, key, plaintext);

  return JSON.stringify({
    format: WEBDAV_ENVELOPE_FORMAT,
    version: WEBDAV_ENVELOPE_VERSION,
    encrypted: true,
    kdf: 'PBKDF2-SHA256',
    iterations: WEBDAV_PBKDF2_ITERATIONS,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    data: bytesToBase64(new Uint8Array(ciphertext)),
  });
}

async function decryptWebdavSnapshot(text, passphrase) {
  var envelope;
  try {
    envelope = JSON.parse(text);
  } catch (_error) {
    throw webdavError('format', 'Remote file is not valid JSON');
  }

  if (!envelope || envelope.format !== WEBDAV_ENVELOPE_FORMAT || envelope.encrypted !== true) {
    throw webdavError('format', 'Remote file is not a Better Trading backup');
  }

  try {
    var salt = base64ToBytes(envelope.salt);
    var iv = base64ToBytes(envelope.iv);
    var iterations = Number(envelope.iterations) || WEBDAV_PBKDF2_ITERATIONS;
    var key = await deriveWebdavKey(passphrase, salt, iterations);
    var plaintext = await crypto.subtle.decrypt({name: 'AES-GCM', iv: iv}, key, base64ToBytes(envelope.data));
    return JSON.parse(new TextDecoder().decode(plaintext));
  } catch (_error) {
    throw webdavError('decrypt', 'Wrong passphrase or corrupted backup file');
  }
}

function resolveWebdavUrls(config) {
  var base = String(config.url || '')
    .trim()
    .replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) throw webdavError('config', 'Invalid WebDAV URL');

  var remotePath = String(config.remotePath || 'better-trading/bookmarks.better-trading-backup')
    .replace(/^\/+|\/+$/g, '')
    .trim();
  var rawSegments = remotePath.split('/').filter(Boolean);
  if (!rawSegments.length) throw webdavError('config', 'Invalid remote path');
  var segments = rawSegments.map(encodeURIComponent);
  var fileUrl = base + '/' + segments.join('/');
  var folderUrls = [];

  for (var i = 0; i < segments.length - 1; i += 1) {
    folderUrls.push(base + '/' + segments.slice(0, i + 1).join('/') + '/');
  }

  return {fileUrl: fileUrl, folderUrls: folderUrls};
}

function buildWebdavAuthHeader(config) {
  var username = String(config.username || '');
  var password = String(config.password || '');
  if (!username && !password) return {};

  return {Authorization: 'Basic ' + bytesToBase64(new TextEncoder().encode(username + ':' + password))};
}

async function webdavFetch(url, options) {
  try {
    return await fetch(url, options);
  } catch (error) {
    throw webdavError('network', error && error.message ? error.message : 'Network error');
  }
}

async function webdavGet(config) {
  var urls = resolveWebdavUrls(config);
  var response = await webdavFetch(urls.fileUrl, {
    method: 'GET',
    headers: buildWebdavAuthHeader(config),
    cache: 'no-store',
  });

  if (response.status === 404) return {exists: false};
  if (response.status === 401 || response.status === 403) {
    throw webdavError('auth', 'WebDAV authentication failed', response.status);
  }
  if (!response.ok) throw webdavError('http', 'WebDAV GET failed with HTTP ' + response.status, response.status);

  var text = await response.text();
  var remoteHash = await sha256Hex(text);
  var snapshot = await decryptWebdavSnapshot(text, String(config.passphrase || ''));
  return {exists: true, snapshot: snapshot, remoteHash: remoteHash};
}

async function webdavEnsureFolders(config, folderUrls) {
  for (var i = 0; i < folderUrls.length; i += 1) {
    var response = await webdavFetch(folderUrls[i], {
      method: 'MKCOL',
      headers: buildWebdavAuthHeader(config),
    });

    if ([200, 201, 204, 405].indexOf(response.status) >= 0) continue;
    if (response.status === 401 || response.status === 403) {
      throw webdavError('auth', 'WebDAV authentication failed', response.status);
    }
    if (response.status === 409) {
      throw webdavError('folder', 'WebDAV folder could not be created', response.status);
    }
    throw webdavError('http', 'WebDAV MKCOL failed with HTTP ' + response.status, response.status);
  }
}

async function webdavPut(config, snapshot) {
  var urls = resolveWebdavUrls(config);
  var passphrase = String(config.passphrase || '');
  if (!passphrase) throw webdavError('config', 'Passphrase is required');

  await webdavEnsureFolders(config, urls.folderUrls);
  var text = await encryptWebdavSnapshot(snapshot, passphrase);
  var headers = Object.assign({}, buildWebdavAuthHeader(config), {
    'Content-Type': 'application/json; charset=utf-8',
  });
  var response = await webdavFetch(urls.fileUrl, {method: 'PUT', headers: headers, body: text});

  if (response.status === 401 || response.status === 403) {
    throw webdavError('auth', 'WebDAV authentication failed', response.status);
  }
  if (!response.ok) throw webdavError('http', 'WebDAV PUT failed with HTTP ' + response.status, response.status);

  return {remoteHash: await sha256Hex(text)};
}

async function webdavTest(config) {
  resolveWebdavUrls(config);
  var result = await webdavGet(config);
  return {exists: result.exists};
}

async function handleWebdavRequest(request) {
  var config = request.config || {};

  if (request.action === 'get') return webdavGet(config);
  if (request.action === 'put') return webdavPut(config, request.snapshot);
  if (request.action === 'test') return webdavTest(config);
  throw webdavError('config', 'Unknown WebDAV action');
}

extensionApi.runtime.onMessage.addListener(function(request, sender, sendResponse) {
  if (request.query === 'inject-mod-filtering') {
    if (!sender.tab || !sender.tab.id || !extensionApi.scripting) {
      sendResponse({ok: false});
      return;
    }

    extensionApi.scripting
      .executeScript({
        target: {tabId: sender.tab.id},
        world: 'MAIN',
        files: ['mod-filtering.js'],
      })
      .then(function() {
        sendResponse({ok: true});
      })
      .catch(function() {
        sendResponse({ok: false});
      });

    return true;
  }

  if (request.query === 'poe-ninja') {
    fetch('https://poe.ninja/api' + request.resource)
      .then(function(response) {
        return response.json();
      })
      .then(function(payload) {
        sendResponse(payload);
      })
      .catch(function(_error) {
        sendResponse(null);
      });

    return true;
  }

  if (request.query === 'webdav') {
    handleWebdavRequest(request)
      .then(function(data) {
        sendResponse({ok: true, data: data});
      })
      .catch(function(error) {
        sendResponse({
          ok: false,
          error: {
            code: error && error.code ? error.code : 'network',
            status: error && error.status ? error.status : null,
            message: error && error.message ? error.message : String(error),
          },
        });
      });

    return true;
  }
});
