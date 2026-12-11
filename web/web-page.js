'use strict';

const FOUNDER_ID = 'd2aec2b075cc02d9';
const FOUNDER_FINGERPRINT =
    'e727e88f5f16e0f30d0afb427fc9bf11dec816bbd74a2ee7d10dfcc2429746d8';
const MAX_CONTENT_BYTES = 5 * 1024 * 1024;
const MAX_KEY_PROOF_BYTES = 512 * 1024;
const MAX_PAGE_PAYLOAD_BYTES = MAX_CONTENT_BYTES + 2 * MAX_KEY_PROOF_BYTES;
const encoder = new TextEncoder();

const statusNode = document.querySelector('#status');
const pageNode = document.querySelector('#page');
const titleNode = document.querySelector('#page-title');
const provenanceNode = document.querySelector('#page-provenance');
const contentNode = document.querySelector('#page-content');
const footerNode = document.querySelector('footer');

function setError(message) {
    statusNode.textContent = message;
    statusNode.classList.add('error');
    statusNode.hidden = false;
    pageNode.hidden = true;
}

function safeIdentifier(value) {
    return /^[A-Za-z0-9_-]{1,128}$/.test(value || '');
}

function toHex(buffer) {
    return Array.from(new Uint8Array(buffer))
        .map(value => value.toString(16).padStart(2, '0'))
        .join('');
}

async function sha256Text(value) {
    return toHex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

function pemToDer(pem) {
    const base64 = pem
        .replace('-----BEGIN PUBLIC KEY-----', '')
        .replace('-----END PUBLIC KEY-----', '')
        .replace(/\s/g, '');
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes.buffer;
}

function signatureBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes.buffer;
}

function lengthPrefixed(value) {
    const text = String(value);
    return `${encoder.encode(text).length}:${text}`;
}

function responseSignaturePayload(message) {
    return 'pangeanet.web-page.v2'
        + lengthPrefixed(message.requestId)
        + lengthPrefixed(message.ownerId)
        + lengthPrefixed(message.pageId)
        + lengthPrefixed(message.title)
        + lengthPrefixed(message.contentHash)
        + lengthPrefixed(message.updatedAt)
        + lengthPrefixed(message.buildTrack);
}

function originSignaturePayload(proof) {
    return 'pangeanet.web-origin.v1'
        + lengthPrefixed(proof.ownerId)
        + lengthPrefixed(proof.pageId)
        + lengthPrefixed(proof.title)
        + lengthPrefixed(proof.contentHash)
        + lengthPrefixed(proof.updatedAt);
}

function canonicalJson(value) {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort()
            .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

async function verifyTransactionHash(transaction) {
    if (!transaction || typeof transaction.timestamp !== 'string'
        || !Number.isFinite(Date.parse(transaction.timestamp))) return false;
    return transaction.transactionId === await sha256Text(canonicalJson({
        from: transaction.fromUserId,
        to: transaction.toUserId,
        type: transaction.transactionType,
        timestamp: transaction.timestamp,
        data: transaction.data
    }));
}

function bindingKey(binding) {
    const rotations = binding?.rotations;
    return Array.isArray(rotations) && rotations.length
        ? rotations[rotations.length - 1]?.transaction?.data?.publicKey
        : binding?.originalPublicKey;
}

async function verifyAdministratorProof(proof, administratorId, issuedAt, depth) {
    if (depth > 12 || !proof?.binding) return null;
    const key = bindingKey(proof.binding);
    if (!await verifyIdentityKey(administratorId, key, proof.binding, depth + 1)) return null;
    if (administratorId === FOUNDER_ID) return key;
    const appointment = proof.appointment;
    if (!appointment || appointment.transactionType !== 2
        || appointment.toUserId !== administratorId
        || appointment.fromUserId === administratorId
        || appointment.data?.adminId !== appointment.fromUserId
        || appointment.data?.action !== 'edit'
        || appointment.data?.updatedFields?.isPangeaNetAdmin !== true
        || Date.parse(appointment.timestamp) > issuedAt
        || !await verifyTransactionHash(appointment)) return null;
    const authorityKey = await verifyAdministratorProof(
        proof.authority, appointment.fromUserId, Date.parse(appointment.timestamp), depth + 1);
    if (!authorityKey || !await verifyRsaSignature(
        `admin_edit|${appointment.fromUserId}|${administratorId}|${appointment.transactionId}`,
        JSON.parse(appointment.signature), authorityKey)) return null;
    return key;
}

async function verifyIdentityKey(userId, publicKey, binding = null, depth = 0) {
    if (depth > 12 || typeof publicKey !== 'string' || publicKey.length > 16384) return false;
    if (userId === FOUNDER_ID) {
        const fingerprint = await crypto.subtle.digest('SHA-256', pemToDer(publicKey));
        return toHex(fingerprint) === FOUNDER_FINGERPRINT;
    }
    if (!binding) return userId === await sha256Text(publicKey);
    if (binding.version !== 1 || binding.userId !== userId
        || typeof binding.originalPublicKey !== 'string'
        || !Array.isArray(binding.rotations) || binding.rotations.length > 128
        || encoder.encode(JSON.stringify(binding)).length > MAX_KEY_PROOF_BYTES) return false;
    let key = binding.originalPublicKey;
    if (userId !== await sha256Text(key)) {
        const checkpoint = binding.founderCheckpoint;
        if (!checkpoint || checkpoint.transactionType !== 2
            || checkpoint.fromUserId !== FOUNDER_ID || checkpoint.toUserId !== userId
            || checkpoint.data?.adminId !== FOUNDER_ID || checkpoint.data?.action !== 'edit'
            || checkpoint.data?.updatedFields?.isPangeaNetAdmin !== true
            || checkpoint.data?.updatedFields?.authorityPublicKey !== key
            || !await verifyIdentityKey(FOUNDER_ID, binding.founderPublicKey)
            || !await verifyTransactionHash(checkpoint)
            || !await verifyRsaSignature(
                `admin_edit|${FOUNDER_ID}|${userId}|${checkpoint.transactionId}`,
                JSON.parse(checkpoint.signature), binding.founderPublicKey)) return false;
    }
    let previousRotation = '';
    for (const item of binding.rotations) {
        const transaction = item.transaction;
        const data = transaction?.data;
        if (!transaction || transaction.transactionType !== 40 || transaction.urgent
            || transaction.fromUserId !== userId || transaction.toUserId !== userId
            || data?.version !== 1 || data.previousPublicKey !== key
            || data.previousRotation !== previousRotation || data.publicKey === key
            || typeof data.publicKey !== 'string' || !data.encryptedCredentials
            || 'passwordHash' in data || 'passwordSalt' in data
            || !await verifyTransactionHash(transaction)) return false;
        const signatures = JSON.parse(transaction.signature);
        const payload = `pangeanet.signing-key-rotation.v1|${transaction.transactionId}`;
        if (!await verifyRsaSignature(payload, signatures.subject, data.publicKey)) return false;
        if (data.reason === 'password_change') {
            if (!await verifyRsaSignature(payload, signatures.previous, key)) return false;
        } else if (data.reason === 'password_recovery') {
            const approval = data.approval;
            const issued = Date.parse(transaction.timestamp) / 1000;
            if (!approval || approval.version !== 1 || approval.userId !== userId
                || approval.publicKey !== data.publicKey || approval.previousPublicKey !== key
                || approval.previousRotation !== previousRotation || !approval.requestId || !approval.tokenHash
                || !Number.isSafeInteger(approval.createdAt) || !Number.isSafeInteger(approval.expiresAt)
                || approval.createdAt <= 0 || issued < approval.createdAt || issued >= approval.expiresAt
                || approval.expiresAt - approval.createdAt > 86400) return false;
            const authorityKey = await verifyAdministratorProof(
                item.authority, approval.adminId, approval.createdAt * 1000 + 999, depth + 1);
            const approvalBody = { ...approval };
            delete approvalBody.signature;
            if (!authorityKey || !await verifyRsaSignature(
                `pangeanet.password-recovery.v1|${canonicalJson(approvalBody)}`,
                approval.signature, authorityKey)) return false;
        } else {
            return false;
        }
        key = data.publicKey;
        previousRotation = transaction.transactionId;
    }
    return key === publicKey;
}

async function verifyRsaSignature(payloadText, signature, publicKey) {
    if (!signature || signature.algorithm !== 'SHA256withRSA'
        || typeof signature.signature !== 'string') {
        return false;
    }
    const payload = encoder.encode(payloadText);
    if (await sha256Text(payloadText) !== signature.dataHash) {
        return false;
    }
    const key = await crypto.subtle.importKey(
        'spki',
        pemToDer(publicKey),
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify']);
    return crypto.subtle.verify(
        'RSASSA-PKCS1-v1_5',
        key,
        signatureBytes(signature.signature),
        payload);
}

async function verifyPage(message, buildTrack) {
    if (message.buildTrack !== buildTrack) return false;
    if (await sha256Text(message.content) !== message.contentHash) return false;
    if (!await verifyIdentityKey(message.hostUserId, message.publicKey, message.keyBinding)
        || !await verifyRsaSignature(
            responseSignaturePayload(message), message.signature, message.publicKey)) {
        return false;
    }
    if (!message.rehosted) return message.hostUserId === message.ownerId;
    const proof = message.originProof;
    if (!proof || proof.version !== 1 || proof.ownerId !== message.ownerId
        || proof.pageId !== message.pageId || proof.title !== message.title
        || proof.contentHash !== message.contentHash || proof.updatedAt !== message.updatedAt
        || !await verifyIdentityKey(proof.ownerId, proof.publicKey, proof.keyBinding)) {
        return false;
    }
    return verifyRsaSignature(originSignaturePayload(proof), proof.signature, proof.publicKey);
}

const pageParserPolicy = window.trustedTypes?.createPolicy(
    'pangeanet-page-parser',
    { createHTML: value => String(value) }
);

function escapeHtmlText(value) {
    return String(value)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

function looksLikeMarkdown(text) {
    return /(^|\n)\s{0,3}(#{1,6}\s+|```|>\s+|[-*+]\s+|\d+[.)]\s+)/m.test(text);
}

function renderInlineMarkdown(text) {
    let escaped = escapeHtmlText(text);
    escaped = escaped.replace(/`([^`]+)`/g, '<code>$1</code>');
    escaped = escaped.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    escaped = escaped.replace(/__([^_]+)__/g, '<strong>$1</strong>');
    escaped = escaped.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
    escaped = escaped.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g,
        '<a href="$2" rel="noopener noreferrer nofollow" target="_blank">$1</a>');
    return escaped;
}

function markdownToHtml(markdown) {
    const lines = String(markdown).replace(/\r\n?/g, '\n').split('\n');
    const output = [];
    let unordered = false;
    let ordered = false;
    let inCode = false;
    let codeLines = [];

    function closeLists() {
        if (unordered) {
            output.push('</ul>');
            unordered = false;
        }
        if (ordered) {
            output.push('</ol>');
            ordered = false;
        }
    }

    for (const line of lines) {
        if (/^\s{0,3}```/.test(line)) {
            closeLists();
            if (inCode) {
                output.push('<pre><code>' + escapeHtmlText(codeLines.join('\n')) + '</code></pre>');
                codeLines = [];
                inCode = false;
            } else {
                inCode = true;
            }
            continue;
        }
        if (inCode) {
            codeLines.push(line);
            continue;
        }
        const heading = line.match(/^(\s{0,3})(#{1,6})\s+(.+)$/);
        if (heading) {
            closeLists();
            const level = heading[2].length;
            output.push(`<h${level}>${renderInlineMarkdown(heading[3])}</h${level}>`);
            continue;
        }
        const unorderedItem = line.match(/^(\s{0,3})[-*+]\s+(.+)$/);
        if (unorderedItem) {
            if (ordered) {
                output.push('</ol>');
                ordered = false;
            }
            if (!unordered) {
                output.push('<ul>');
                unordered = true;
            }
            output.push('<li>' + renderInlineMarkdown(unorderedItem[2]) + '</li>');
            continue;
        }
        const orderedItem = line.match(/^(\s{0,3})\d+[.)]\s+(.+)$/);
        if (orderedItem) {
            if (unordered) {
                output.push('</ul>');
                unordered = false;
            }
            if (!ordered) {
                output.push('<ol>');
                ordered = true;
            }
            output.push('<li>' + renderInlineMarkdown(orderedItem[2]) + '</li>');
            continue;
        }
        if (/^\s{0,3}>\s+/.test(line)) {
            closeLists();
            output.push('<blockquote><p>' + renderInlineMarkdown(line.replace(/^\s{0,3}>\s+/, '')) + '</p></blockquote>');
            continue;
        }
        if (/^\s{0,3}((-{3,})|(_{3,})|(\*{3,}))\s*$/.test(line)) {
            closeLists();
            output.push('<hr>');
            continue;
        }
        closeLists();
        if (line.trim()) {
            output.push('<p>' + renderInlineMarkdown(line) + '</p>');
        }
    }
    closeLists();
    if (inCode) {
        output.push('<pre><code>' + escapeHtmlText(codeLines.join('\n')) + '</code></pre>');
    }
    return output.join('\n');
}

function sanitizeHtml(html, suppressedTitle) {
    const parser = new DOMParser();
    const parserInput = pageParserPolicy
        ? pageParserPolicy.createHTML(html)
        : html;
    const source = parser.parseFromString(parserInput, 'text/html');
    const fragment = document.createDocumentFragment();
    const allowedTags = new Set([
        'A', 'B', 'BLOCKQUOTE', 'BR', 'CODE', 'DIV', 'EM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
        'HR', 'I', 'IMG', 'LI', 'OL', 'P', 'PRE', 'S', 'SPAN', 'STRONG', 'TABLE', 'TBODY',
        'TD', 'TH', 'THEAD', 'TR', 'U', 'UL'
    ]);

    function appendNode(node, target) {
        if (node.nodeType === Node.TEXT_NODE) {
            target.append(document.createTextNode(node.textContent || ''));
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return;
        if (!allowedTags.has(node.tagName)) {
            for (const child of node.childNodes) appendNode(child, target);
            return;
        }
        const safe = document.createElement(node.tagName.toLowerCase());
        if (node.tagName === 'A') {
            const href = node.getAttribute('href') || '';
            if (/^(https?:|mailto:|#)/i.test(href)) {
                safe.setAttribute('href', href);
                safe.setAttribute('rel', 'noopener noreferrer nofollow');
                if (!href.startsWith('#')) safe.setAttribute('target', '_blank');
            }
        } else if (node.tagName === 'IMG') {
            const sourceUrl = node.getAttribute('src') || '';
            if (/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(sourceUrl)
                && encoder.encode(sourceUrl).length <= 2 * 1024 * 1024) {
                safe.setAttribute('src', sourceUrl);
                const alt = node.getAttribute('alt');
                if (alt) safe.setAttribute('alt', alt.slice(0, 512));
            } else {
                return;
            }
        }
        for (const child of node.childNodes) appendNode(child, safe);
        target.append(safe);
    }

    let leadingDuplicate = null;
    if (suppressedTitle) {
        for (const child of source.body.childNodes) {
            if (child.nodeType === Node.TEXT_NODE && !(child.textContent || '').trim()) continue;
            if (child.nodeType === Node.ELEMENT_NODE
                && /^H[1-6]$/.test(child.tagName)
                && (child.textContent || '').trim() === suppressedTitle.trim()) {
                leadingDuplicate = child;
            }
            break;
        }
    }
    for (const child of source.body.childNodes) {
        if (child === leadingDuplicate) continue;
        appendNode(child, fragment);
    }
    return fragment;
}

function renderPage(message) {
    titleNode.textContent = message.title || message.pageId;
    if (message.ownerId === 'local-preview') {
        provenanceNode.textContent = 'Local preview · no relay or signature verification';
        if (footerNode) {
            footerNode.textContent =
                'Local preview only — no PangeaNet host or WebRTC relay is used.';
        }
    } else {
        const servingText = message.rehosted
            ? `Re-hosted by ${message.hostUserId}`
            : `Hosted by its verified owner`;
        provenanceNode.textContent =
            `${servingText} · PangeaNet owner ${message.ownerId}`;
        if (footerNode) {
            footerNode.textContent =
                'Content is delivered from a live PangeaNet client through an encrypted WebSocket relay. '
                + 'The relay does not store the page.';
        }
    }
    let renderedContent = message.content;
    if (!/<[A-Za-z!/][^>]*>/.test(renderedContent) && looksLikeMarkdown(renderedContent)) {
        renderedContent = markdownToHtml(renderedContent);
    } else if (!/<[A-Za-z!/][^>]*>/.test(renderedContent)) {
        renderedContent = `<p>${escapeHtmlText(renderedContent)}</p>`;
    }
    contentNode.replaceChildren(sanitizeHtml(renderedContent, message.title));
    document.title = `${message.title || message.pageId} · PangeaNet`;
    statusNode.hidden = true;
    pageNode.hidden = false;
}

function decodeBase64(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
}

function configurePeerConnection(socket, requestId, iceServers, onPage, isResponseReceived,
                                 onFailure, buildTrack) {
    const peer = new RTCPeerConnection({ iceServers });
    let expectedChunks = 0;
    const chunks = [];

    peer.addEventListener('icecandidate', event => {
        if (event.candidate) {
            socket.send(JSON.stringify({
                type: 'web_rtc_candidate',
                requestId,
                candidate: event.candidate.candidate,
                mid: event.candidate.sdpMid || '0'
            }));
        }
    });
    peer.addEventListener('datachannel', event => {
        const channel = event.channel;
        channel.addEventListener('open', () => {
            socket.send(JSON.stringify({
                type: 'web_rtc_connected',
                requestId
            }));
        }, { once: true });
        channel.addEventListener('message', async channelEvent => {
            let message;
            try {
                message = JSON.parse(channelEvent.data);
            } catch {
                return;
            }
            if (message.requestId !== requestId) return;
            if (message.type === 'web_page_begin') {
                if (!Number.isInteger(message.chunks)
                    || message.chunks <= 0 || message.chunks > 128) {
                    channel.close();
                    onFailure('The page transfer was invalid.');
                    return;
                }
                expectedChunks = message.chunks;
                chunks.length = 0;
                return;
            }
            if (message.type === 'web_page_chunk') {
                if (!Number.isInteger(message.index) || message.index < 0
                    || message.index >= expectedChunks || typeof message.data !== 'string') {
                    channel.close();
                    onFailure('The page transfer was invalid.');
                    return;
                }
                chunks[message.index] = decodeBase64(message.data);
                return;
            }
            if (message.type !== 'web_page_end' || expectedChunks === 0) return;
            if (chunks.length !== expectedChunks || chunks.some(chunk => !chunk)) {
                channel.close();
                onFailure('The page transfer was incomplete.');
                return;
            }
            try {
                const payloadLength = chunks.reduce((size, chunk) => size + chunk.length, 0);
                if (payloadLength > MAX_PAGE_PAYLOAD_BYTES) throw new Error('size');
                const payload = new Uint8Array(payloadLength);
                let offset = 0;
                for (const chunk of chunks) {
                    payload.set(chunk, offset);
                    offset += chunk.length;
                }
                const pageMessage = JSON.parse(new TextDecoder().decode(payload));
                if (typeof pageMessage.content !== 'string'
                    || encoder.encode(pageMessage.content).length > MAX_CONTENT_BYTES
                    || !await verifyPage(pageMessage, buildTrack)) {
                    throw new Error('verification');
                }
                onPage(pageMessage);
                channel.close();
            } catch {
                onFailure('The direct page response did not pass host-signature verification.');
                channel.close();
            }
        });
    });
    peer.addEventListener('connectionstatechange', () => {
        if (!isResponseReceived() && peer.connectionState === 'failed') {
            onFailure('A direct P2P WebRTC connection could not be established.');
        }
    });
    return peer;
}

function connectToRelay(socketUrl, ownerId, pageId, buildTrack, onCandidateFailure) {
    const requestId = crypto.randomUUID();
    const socket = new WebSocket(socketUrl);
    let responseReceived = false;
    let candidateFailed = false;
    let peer;
    let timeout;
    const reportCandidateFailure = message => {
        if (candidateFailed || responseReceived) return;
        candidateFailed = true;
        window.clearTimeout(timeout);
        socket.close();
        peer?.close();
        onCandidateFailure(message);
    };
    const iceServers = Array.isArray(window.PANGEANET_WEB_CONFIG?.iceServers)
        ? window.PANGEANET_WEB_CONFIG.iceServers
        : [{ urls: 'stun:stun.l.google.com:19302' }];
    peer = configurePeerConnection(socket, requestId, iceServers, message => {
        if (message.ownerId !== ownerId || message.pageId !== pageId
            || message.buildTrack !== buildTrack) {
            reportCandidateFailure(
                'The direct page response did not match the requested page and build track.');
            return;
        }
        responseReceived = true;
        window.clearTimeout(timeout);
        renderPage(message);
        socket.close();
        peer.close();
    }, () => responseReceived, reportCandidateFailure, buildTrack);
    let remoteDescriptionReady = false;
    const pendingRemoteCandidates = [];
    timeout = window.setTimeout(() => {
        if (responseReceived) return;
        reportCandidateFailure('No PangeaNet host completed a direct WebRTC connection.');
    }, 45000);

    socket.addEventListener('open', () => {
        socket.send(JSON.stringify({
            type: 'web_page_request',
            requestId,
            ownerId,
            pageId,
            track: buildTrack
        }));
    });
    socket.addEventListener('message', async event => {
        let message;
        try {
            message = JSON.parse(event.data);
        } catch {
            return;
        }
        if (message.requestId !== requestId) return;
        if (message.type === 'web_page_unavailable') {
            reportCandidateFailure(message.message || 'The page is currently unavailable.');
            return;
        }
        try {
            if (message.type === 'web_rtc_offer') {
                if (typeof message.description !== 'string') return;
                await peer.setRemoteDescription({
                    type: 'offer',
                    sdp: message.description
                });
                remoteDescriptionReady = true;
                for (const candidate of pendingRemoteCandidates) {
                    await peer.addIceCandidate(candidate);
                }
                pendingRemoteCandidates.length = 0;
                const answer = await peer.createAnswer();
                await peer.setLocalDescription(answer);
                socket.send(JSON.stringify({
                    type: 'web_rtc_answer',
                    requestId,
                    description: answer.sdp,
                    descriptionType: 'answer'
                }));
            } else if (message.type === 'web_rtc_candidate') {
                if (typeof message.candidate !== 'string') return;
                const candidate = {
                    candidate: message.candidate,
                    sdpMid: message.mid || '0',
                    sdpMLineIndex: 0
                };
                if (remoteDescriptionReady) {
                    await peer.addIceCandidate(candidate);
                } else {
                    pendingRemoteCandidates.push(candidate);
                }
            }
        } catch {
            reportCandidateFailure('The WebRTC connection negotiation failed.');
        }
    });
    socket.addEventListener('error', () => reportCandidateFailure(
        'The PangeaNet relay could not complete the signaling connection.'));
    socket.addEventListener('close', () => {
        reportCandidateFailure('The PangeaNet relay closed before the page was delivered.');
    });
}

function relaySocketUrl(relay, buildTrack) {
    const address = String(relay?.address || '').trim();
    const port = Number(relay?.port || 443);
    if (String(relay?.buildTrack || '').trim().toUpperCase() !== buildTrack) return null;
    if (!address || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    const host = address.includes(':') && !address.startsWith('[')
        ? `[${address}]`
        : address;
    const url = new URL(`wss://${host}:${port}/web-relay`);
    return url.protocol === 'wss:' ? url : null;
}

async function start() {
    const params = new URLSearchParams(window.location.search);
    const previewMode = params.get('preview');
    const isLocalPreview = ['127.0.0.1', 'localhost', '[::1]', '::1']
        .includes(window.location.hostname);
    if (isLocalPreview && (previewMode === 'markdown' || previewMode === 'html')) {
        const previewTitle = params.get('title') || 'Local PangeaNet Preview';
        const previewContent = params.get('content') || (
            previewMode === 'markdown'
                ? '# Local PangeaNet Preview\n\n- Markdown item one\n- Markdown item two'
                : '<h1>Local PangeaNet Preview</h1><p>HTML preview content</p>'
        );
        renderPage({
            title: previewTitle,
            ownerId: 'local-preview',
            pageId: 'local-preview',
            rehosted: false,
            content: previewMode === 'markdown'
                ? markdownToHtml(previewContent)
                : previewContent
        });
        return;
    }
    const ownerId = params.get('owner') || '';
    const pageId = params.get('page') || '';
    const rawTrack = params.get('track') || 'RELEASE';
    const buildTrack = rawTrack.trim().toUpperCase();
    if (!safeIdentifier(ownerId) || !safeIdentifier(pageId)) {
        setError('This PangeaNet web link has invalid page identifiers.');
        return;
    }
    if (buildTrack !== 'DEBUG' && buildTrack !== 'RELEASE') {
        setError('This PangeaNet web link has an invalid build track.');
        return;
    }
    try {
        const discoveryUrl =
            new URL(window.PANGEANET_WEB_CONFIG?.discoveryUrl || '');
        if (discoveryUrl.protocol !== 'https:') {
            throw new Error('discovery');
        }
        discoveryUrl.searchParams.set('buildTrack', buildTrack);
        const response = await fetch(discoveryUrl, {
            cache: 'no-store',
            credentials: 'omit',
            referrerPolicy: 'no-referrer'
        });
        if (!response.ok) throw new Error('discovery');
        const data = await response.json();
        const candidates = Array.isArray(data.relays)
            ? data.relays.map(relay => relaySocketUrl(relay, buildTrack)).filter(Boolean)
            : [];
        if (!candidates.length) {
            setError('No PangeaNet relay client is currently online.');
            return;
        }
        let candidateIndex = 0;
        const tryNextRelay = lastFailure => {
            if (candidateIndex >= candidates.length) {
                setError(lastFailure
                    || 'None of the advertised PangeaNet relay clients could be reached.');
                return;
            }
            const candidate = candidates[candidateIndex++];
            connectToRelay(candidate, ownerId, pageId, buildTrack, tryNextRelay);
        };
        tryNextRelay();
    } catch {
        setError('The PangeaNet relay discovery service is unavailable.');
    }
}

start();
