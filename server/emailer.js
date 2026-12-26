const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
const REQUEST_TIMEOUT_MS = 10000;
const NEW_LEAD_TEMPLATE_PATH = path.join(__dirname, '../config/email_templates/new_lead_notification.html');
const SUMMARY_TEMPLATE_PATH = path.join(__dirname, '../config/email_templates/daily_summary.html');
const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_IDEMPOTENCY_KEYS = 1000;

let newLeadTemplate = '';
let summaryTemplate = '';
const acceptedEmailKeys = new Map();
const inFlightEmailKeys = new Map();

try {
    newLeadTemplate = fs.readFileSync(NEW_LEAD_TEMPLATE_PATH, 'utf8');
    summaryTemplate = fs.readFileSync(SUMMARY_TEMPLATE_PATH, 'utf8');
} catch (err) {
    console.error('Error loading email templates:', err.message);
}

const createEmailError = (code, message, status, providerErrorType) => {
    const error = new Error(message);
    error.code = code;
    error.status = status;
    error.providerErrorType = providerErrorType;
    return error;
};

const escapeHtml = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const replacePlaceholders = (template, data) => {
    let result = template;
    for (const [key, value] of Object.entries(data)) {
        const regex = new RegExp(`{{${key}}}`, 'g');
        result = result.replace(regex, escapeHtml(value));
    }
    return result;
};

const safeProviderErrorType = (body) => {
    if (!body || typeof body !== 'object') {
        return undefined;
    }
    const type = typeof body.error === 'string'
        ? body.error
        : body.error && typeof body.error.status === 'string'
            ? body.error.status
            : undefined;
    return type ? type.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) : undefined;
};

const parseJsonResponse = async (response) => {
    try {
        return await response.json();
    } catch (error) {
        return null;
    }
};

const fetchWithTimeout = async (url, options, provider) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } catch (error) {
        if (controller.signal.aborted || error.name === 'AbortError') {
            throw createEmailError(`EGMAIL_${provider}_TIMEOUT`, 'Gmail API request timed out');
        }
        throw createEmailError(`EGMAIL_${provider}_NETWORK`, 'Gmail API request failed before a response was received');
    } finally {
        clearTimeout(timeout);
    }
};

const requireConfig = () => {
    const requiredValues = [
        'GMAIL_CLIENT_ID',
        'GMAIL_CLIENT_SECRET',
        'GMAIL_REFRESH_TOKEN',
        'GMAIL_SENDER',
        'ADMIN_NOTIFICATION_EMAIL'
    ];
    const missingValue = requiredValues.find(key => !process.env[key] || !process.env[key].trim());
    if (missingValue) {
        throw createEmailError('EGMAIL_CONFIG', `${missingValue} is not configured`);
    }

    const emailPattern = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
    for (const key of ['GMAIL_SENDER', 'ADMIN_NOTIFICATION_EMAIL']) {
        if (!emailPattern.test(process.env[key].trim()) || /[\r\n]/.test(process.env[key])) {
            throw createEmailError('EGMAIL_CONFIG', `${key} must be a valid email address`);
        }
    }
};

const getAccessToken = async () => {
    const body = new URLSearchParams({
        client_id: process.env.GMAIL_CLIENT_ID,
        client_secret: process.env.GMAIL_CLIENT_SECRET,
        refresh_token: process.env.GMAIL_REFRESH_TOKEN,
        grant_type: 'refresh_token'
    });
    const response = await fetchWithTimeout(OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body
    }, 'OAUTH');
    const responseBody = await parseJsonResponse(response);

    if (!response.ok) {
        throw createEmailError(
            `EGMAIL_OAUTH_HTTP_${response.status}`,
            `Google OAuth rejected the token refresh with HTTP ${response.status}`,
            response.status,
            safeProviderErrorType(responseBody)
        );
    }
    if (!responseBody || typeof responseBody.access_token !== 'string' || !responseBody.access_token) {
        throw createEmailError('EGMAIL_OAUTH_RESPONSE', 'Google OAuth returned an invalid token response', response.status);
    }

    return responseBody.access_token;
};

const encodeBase64Lines = (value) => Buffer.from(value, 'utf8')
    .toString('base64')
    .match(/.{1,76}/g)
    .join('\r\n');

const encodeHeader = (value) => `=?UTF-8?B?${Buffer.from(String(value).replace(/[\r\n]/g, ' '), 'utf8').toString('base64')}?=`;

const toBase64Url = (value) => Buffer.from(value, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');

const htmlToText = (html) => html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

const escapeCsvField = (value) => {
    const field = String(value == null ? '' : value);
    if (/[",\r\n]/.test(field)) {
        return `"${field.replace(/"/g, '""')}"`;
    }
    return field;
};

const createLeadsCsv = (leads) => {
    const headers = ['id', 'name', 'email', 'phone', 'membershipType', 'message', 'createdAt'];
    const rows = [
        headers,
        ...leads.map(lead => headers.map(header => escapeCsvField(lead[header])))
    ];
    return `\uFEFF${rows.map(row => row.join(',')).join('\r\n')}`;
};

const createLeadsCsvAttachment = (leads, filename) => ({
    filename,
    content: Buffer.from(createLeadsCsv(leads), 'utf8').toString('base64')
});

const buildMimeMessage = ({ from, to, subject, text, html, bcc, attachments = [] }) => {
    const mixedBoundary = `ElysiumFit-Mixed-${randomUUID()}`;
    const alternativeBoundary = `ElysiumFit-Alternative-${randomUUID()}`;
    const lines = [
        `From: ${encodeHeader('ElysiumFit')} <${from}>`,
        `To: ${to}`,
        ...(bcc ? [`Bcc: ${bcc}`] : []),
        `Subject: ${encodeHeader(subject)}`,
        'MIME-Version: 1.0',
        `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
        '',
        `--${mixedBoundary}`,
        `Content-Type: multipart/alternative; boundary="${alternativeBoundary}"`,
        '',
        `--${alternativeBoundary}`,
        'Content-Type: text/plain; charset=UTF-8',
        'Content-Transfer-Encoding: base64',
        '',
        encodeBase64Lines(text),
        `--${alternativeBoundary}`,
        'Content-Type: text/html; charset=UTF-8',
        'Content-Transfer-Encoding: base64',
        '',
        encodeBase64Lines(html),
        `--${alternativeBoundary}--`
    ];

    for (const attachment of attachments) {
        const filename = String(attachment.filename || 'attachment.csv').replace(/["\r\n]/g, '_');
        const content = Buffer.from(attachment.content, 'base64').toString('base64');
        const wrappedContent = content.match(/.{1,76}/g).join('\r\n');
        lines.push(
            `--${mixedBoundary}`,
            `${filename.endsWith('.csv') ? 'Content-Type: text/csv; charset=UTF-8' : 'Content-Type: application/octet-stream'}`,
            'Content-Transfer-Encoding: base64',
            `Content-Disposition: attachment; filename="${filename}"`,
            '',
            wrappedContent
        );
    }

    lines.push(`--${mixedBoundary}--`, '');
    return lines.join('\r\n');
};

const sendWithGmail = async ({ subject, text, html, attachments, bcc }) => {
    requireConfig();
    const accessToken = await getAccessToken();
    const raw = toBase64Url(buildMimeMessage({
        from: process.env.GMAIL_SENDER.trim(),
        to: process.env.ADMIN_NOTIFICATION_EMAIL.trim(),
        subject,
        text: text || htmlToText(html),
        html,
        bcc,
        attachments
    }));

    const response = await fetchWithTimeout(GMAIL_SEND_URL, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ raw })
    }, 'SEND');
    const responseBody = await parseJsonResponse(response);

    if (!response.ok) {
        throw createEmailError(
            `EGMAIL_SEND_HTTP_${response.status}`,
            `Gmail API rejected the message with HTTP ${response.status}`,
            response.status,
            safeProviderErrorType(responseBody)
        );
    }
    if (!responseBody || typeof responseBody.id !== 'string' || !responseBody.id) {
        throw createEmailError('EGMAIL_SEND_RESPONSE', 'Gmail API returned an invalid send response', response.status);
    }

    return { status: 'accepted', id: responseBody.id };
};

const sendIdempotently = async (key, email) => {
    if (!key) {
        return sendWithGmail(email);
    }

    const now = Date.now();
    for (const [cachedKey, entry] of acceptedEmailKeys) {
        if (entry.expiresAt <= now) {
            acceptedEmailKeys.delete(cachedKey);
        }
    }

    const accepted = acceptedEmailKeys.get(key);
    if (accepted) {
        return accepted.result;
    }
    if (inFlightEmailKeys.has(key)) {
        return inFlightEmailKeys.get(key);
    }

    const pending = sendWithGmail(email);
    inFlightEmailKeys.set(key, pending);
    try {
        const result = await pending;
        if (acceptedEmailKeys.size >= MAX_IDEMPOTENCY_KEYS) {
            acceptedEmailKeys.delete(acceptedEmailKeys.keys().next().value);
        }
        acceptedEmailKeys.set(key, {
            result,
            expiresAt: Date.now() + IDEMPOTENCY_WINDOW_MS
        });
        return result;
    } finally {
        inFlightEmailKeys.delete(key);
    }
};

class Emailer {
    async sendNewLeadNotification(lead, requestId, allLeads) {
        if (!newLeadTemplate.trim()) {
            throw createEmailError('ETEMPLATE', 'New lead email template is unavailable');
        }

        const adminUrl = process.env.PUBLIC_BASE_URL || 'https://elysiumfit-backend.onrender.com';
        const html = replacePlaceholders(newLeadTemplate, { ...lead, adminUrl });
        const text = `New Lead:\nName: ${lead.name}\nEmail: ${lead.email}\nPhone: ${lead.phone}\nMembership: ${lead.membershipType}\nMessage: ${lead.message}\nTime: ${lead.createdAt}`;
        const attachments = Array.isArray(allLeads)
            ? [createLeadsCsvAttachment(
                allLeads,
                `all-enquiries-${new Date(lead.createdAt).toISOString().split('T')[0]}.csv`
            )]
            : undefined;

        return sendIdempotently(`lead-notification/${requestId || lead.id}`, {
            subject: `New ElysiumFit lead — ${lead.name} — ${lead.membershipType || 'N/A'}`,
            text,
            html,
            attachments
        });
    }

    async sendDailySummary(leads, dateStr) {
        if (leads.length === 0) {
            return { status: 'skipped' };
        }
        if (!summaryTemplate.trim()) {
            throw createEmailError('ETEMPLATE', 'Daily summary email template is unavailable');
        }

        const loopRegex = /{{#each leads}}([\s\S]*?){{\/each}}/g;
        let html = summaryTemplate.replace(loopRegex, (match, content) => {
            return leads.map(lead => {
                let row = content;
                row = row.replace(/{{this.name}}/g, escapeHtml(lead.name));
                row = row.replace(/{{this.email}}/g, escapeHtml(lead.email));
                row = row.replace(/{{this.membershipType}}/g, escapeHtml(lead.membershipType));
                row = row.replace(/{{this.createdAt}}/g, escapeHtml(lead.createdAt));
                return row;
            }).join('');
        });

        const breakdown = leads.reduce((counts, lead) => {
            counts[lead.membershipType] = (counts[lead.membershipType] || 0) + 1;
            return counts;
        }, {});
        const breakdownText = Object.entries(breakdown)
            .map(([membership, count]) => `${membership}: ${count}`)
            .join(', ');
        html = replacePlaceholders(html, {
            date: dateStr,
            totalLeads: leads.length,
            breakdown: breakdownText
        });

        return sendIdempotently(`daily-summary/${dateStr}`, {
            subject: `ElysiumFit daily leads summary — ${dateStr} — ${leads.length} leads`,
            html,
            bcc: 'info@elysiumfit.com',
            attachments: [createLeadsCsvAttachment(leads, `leads-summary-${dateStr}.csv`)]
        });
    }
}

module.exports = new Emailer();
