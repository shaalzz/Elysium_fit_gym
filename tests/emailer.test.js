const { expect } = require('chai');
const sinon = require('sinon');

process.env.NODE_ENV = 'test';
process.env.GMAIL_CLIENT_ID = 'test-client-id';
process.env.GMAIL_CLIENT_SECRET = 'test-client-secret';
process.env.GMAIL_REFRESH_TOKEN = 'test-refresh-token';
process.env.GMAIL_SENDER = 'sender@gmail.test';
process.env.ADMIN_NOTIFICATION_EMAIL = 'admin@example.test';
process.env.PUBLIC_BASE_URL = 'https://elysiumfit-backend.onrender.com';

const emailer = require('../server/emailer');

const OAUTH_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
const response = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
});
const tokenResponse = () => response(200, {
    access_token: 'mock-access-token',
    expires_in: 3600,
    token_type: 'Bearer'
});
const successResponse = (id) => response(200, { id, threadId: 'mock-thread-id' });
const decodeRawMessage = (raw) => Buffer.from(
    raw.replace(/-/g, '+').replace(/_/g, '/'),
    'base64'
).toString('utf8');
const parseCsv = (csv) => {
    const content = csv.replace(/^\uFEFF/, '');
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let index = 0; index < content.length; index += 1) {
        const character = content[index];
        if (inQuotes) {
            if (character === '"' && content[index + 1] === '"') {
                field += '"';
                index += 1;
            } else if (character === '"') {
                inQuotes = false;
            } else {
                field += character;
            }
        } else if (character === '"' && field.length === 0) {
            inQuotes = true;
        } else if (character === ',') {
            row.push(field);
            field = '';
        } else if (character === '\r' || character === '\n') {
            if (character === '\r' && content[index + 1] === '\n') {
                index += 1;
            }
            row.push(field);
            rows.push(row);
            row = [];
            field = '';
        } else {
            field += character;
        }
    }

    if (inQuotes) {
        throw new Error('CSV ended inside a quoted field');
    }
    if (field.length > 0 || row.length > 0) {
        row.push(field);
        rows.push(row);
    }
    return rows;
};

const lead = {
    id: 'lead-uuid-1',
    name: 'Test User',
    email: 'test@example.test',
    phone: '+1234567890',
    membershipType: 'premium',
    message: 'Hello <admin>',
    createdAt: '2026-12-25T00:00:00.000Z'
};

describe('Gmail API email delivery', () => {
    let fetchStub;
    let clock;

    beforeEach(() => {
        fetchStub = sinon.stub(global, 'fetch');
    });

    afterEach(() => {
        if (clock) {
            clock.restore();
            clock = null;
        }
        sinon.restore();
    });

    it('sends lead details through Gmail API and reports API acceptance', async () => {
        fetchStub.onFirstCall().resolves(tokenResponse());
        fetchStub.onSecondCall().resolves(successResponse('gmail-message-id'));

        const result = await emailer.sendNewLeadNotification(lead, 'lead-success-1');

        expect(result).to.deep.equal({ status: 'accepted', id: 'gmail-message-id' });
        expect(fetchStub.calledTwice).to.be.true;
        const [tokenUrl, tokenOptions] = fetchStub.firstCall.args;
        expect(tokenUrl).to.equal(OAUTH_URL);
        expect(tokenOptions.method).to.equal('POST');
        expect(tokenOptions.headers['Content-Type']).to.equal('application/x-www-form-urlencoded');
        const tokenBody = new URLSearchParams(tokenOptions.body);
        expect(tokenBody.get('client_id')).to.equal(process.env.GMAIL_CLIENT_ID);
        expect(tokenBody.get('client_secret')).to.equal(process.env.GMAIL_CLIENT_SECRET);
        expect(tokenBody.get('refresh_token')).to.equal(process.env.GMAIL_REFRESH_TOKEN);
        expect(tokenBody.get('grant_type')).to.equal('refresh_token');

        const [sendUrl, sendOptions] = fetchStub.secondCall.args;
        expect(sendUrl).to.equal(GMAIL_SEND_URL);
        expect(sendOptions.method).to.equal('POST');
        expect(sendOptions.headers.Authorization).to.equal('Bearer mock-access-token');
        const message = decodeRawMessage(JSON.parse(sendOptions.body).raw);
        expect(message).to.contain('To: admin@example.test');
        expect(message).to.contain('sender@gmail.test');
        expect(message).to.contain('Content-Type: text/plain; charset=UTF-8');
        expect(message).to.contain('Content-Type: text/html; charset=UTF-8');

        const htmlBase64 = message
            .split('Content-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n')[1]
            .split('\r\n--ElysiumFit-Alternative-')[0]
            .replace(/\r\n/g, '');
        const html = Buffer.from(htmlBase64, 'base64').toString('utf8');
        expect(html).to.contain('Test User');
        expect(html).to.contain('Hello &lt;admin&gt;');
        expect(html).to.contain(process.env.PUBLIC_BASE_URL);
    });

    it('does not send if the authorized Gmail sender is missing', async () => {
        const originalSender = process.env.GMAIL_SENDER;
        delete process.env.GMAIL_SENDER;

        try {
            await emailer.sendNewLeadNotification(lead, 'missing-sender-test');
            throw new Error('Expected missing sender to reject');
        } catch (error) {
            expect(error.code).to.equal('EGMAIL_CONFIG');
        } finally {
            process.env.GMAIL_SENDER = originalSender;
        }

        expect(fetchStub.called).to.be.false;
    });

    it('surfaces an OAuth refresh failure without calling the Gmail API', async () => {
        fetchStub.resolves(response(400, { error: 'invalid_grant' }));

        try {
            await emailer.sendNewLeadNotification(lead, 'oauth-failure-test');
            throw new Error('Expected OAuth rejection');
        } catch (error) {
            expect(error.code).to.equal('EGMAIL_OAUTH_HTTP_400');
            expect(error.status).to.equal(400);
            expect(error.providerErrorType).to.equal('invalid_grant');
        }

        expect(fetchStub.calledOnce).to.be.true;
    });

    it('surfaces Gmail API authorization errors without retrying the send', async () => {
        fetchStub.onFirstCall().resolves(tokenResponse());
        fetchStub.onSecondCall().resolves(response(401, {
            error: { status: 'UNAUTHENTICATED', message: 'Sensitive provider text' }
        }));

        try {
            await emailer.sendNewLeadNotification(lead, 'gmail-401-test');
            throw new Error('Expected Gmail API rejection');
        } catch (error) {
            expect(error.code).to.equal('EGMAIL_SEND_HTTP_401');
            expect(error.status).to.equal(401);
            expect(error.providerErrorType).to.equal('UNAUTHENTICATED');
            expect(error.message).not.to.contain('Sensitive provider text');
        }

        expect(fetchStub.calledTwice).to.be.true;
    });

    it('surfaces Gmail API sender errors without retrying the send', async () => {
        fetchStub.onFirstCall().resolves(tokenResponse());
        fetchStub.onSecondCall().resolves(response(422, {
            error: { status: 'INVALID_ARGUMENT', message: 'Sensitive provider text' }
        }));

        try {
            await emailer.sendNewLeadNotification(lead, 'gmail-422-test');
            throw new Error('Expected Gmail API rejection');
        } catch (error) {
            expect(error.code).to.equal('EGMAIL_SEND_HTTP_422');
            expect(error.status).to.equal(422);
            expect(error.providerErrorType).to.equal('INVALID_ARGUMENT');
            expect(error.message).not.to.contain('Sensitive provider text');
        }

        expect(fetchStub.calledTwice).to.be.true;
    });

    it('surfaces Gmail API rate limits without retrying the send', async () => {
        fetchStub.onFirstCall().resolves(tokenResponse());
        fetchStub.onSecondCall().resolves(response(429, {
            error: { status: 'RESOURCE_EXHAUSTED' }
        }));

        try {
            await emailer.sendNewLeadNotification(lead, 'gmail-429-test');
            throw new Error('Expected Gmail API rejection');
        } catch (error) {
            expect(error.code).to.equal('EGMAIL_SEND_HTTP_429');
            expect(error.status).to.equal(429);
            expect(error.providerErrorType).to.equal('RESOURCE_EXHAUSTED');
        }

        expect(fetchStub.calledTwice).to.be.true;
    });

    it('does not retry a Gmail send after an HTTP server error', async () => {
        fetchStub.onFirstCall().resolves(tokenResponse());
        fetchStub.onSecondCall().resolves(response(503, {
            error: { status: 'UNAVAILABLE' }
        }));

        try {
            await emailer.sendNewLeadNotification(lead, 'gmail-503-test');
            throw new Error('Expected Gmail API rejection');
        } catch (error) {
            expect(error.code).to.equal('EGMAIL_SEND_HTTP_503');
            expect(error.status).to.equal(503);
        }

        expect(fetchStub.calledTwice).to.be.true;
    });

    it('bounds Gmail API request time and does not retry an uncertain send', async () => {
        clock = sinon.useFakeTimers();
        fetchStub.onFirstCall().resolves(tokenResponse());
        fetchStub.onSecondCall().callsFake((url, options) => new Promise((resolve, reject) => {
            options.signal.addEventListener('abort', () => {
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            }, { once: true });
        }));

        const pendingSend = emailer.sendNewLeadNotification(lead, 'gmail-timeout-test');
        await clock.tickAsync(10000);

        try {
            await pendingSend;
            throw new Error('Expected request timeout');
        } catch (error) {
            expect(error.code).to.equal('EGMAIL_SEND_TIMEOUT');
        }

        expect(fetchStub.calledTwice).to.be.true;
    });

    it('sends a UTF-8 Excel-friendly CSV summary and preserves every field through parsing', async () => {
        fetchStub.onFirstCall().resolves(tokenResponse());
        fetchStub.onSecondCall().resolves(successResponse('gmail-summary-id'));

        const leads = [
            {
                ...lead,
                id: 'summary-lead-1',
                name: 'D’Arcy, "Élodie"\r\n李雷',
                email: 'elodie+gym@example.test',
                phone: '+1 (555) 123-4567',
                message: 'Line 1, "quoted"\r\n\r\nLine 3 — café ☕'
            },
            {
                id: 'summary-lead-2',
                name: 'No Message',
                email: 'no-message@example.test',
                membershipType: 'essential',
                message: '',
                createdAt: '2026-12-25T01:00:00.000Z'
            },
            {
                id: 'summary-lead-3',
                name: 'Empty Phone',
                email: 'empty-phone@example.test',
                phone: '',
                membershipType: 'elite',
                createdAt: '2026-12-25T02:00:00.000Z'
            }
        ];
        const date = 'unit-test-2026-12-25';
        const result = await emailer.sendDailySummary(leads, date);

        expect(result).to.deep.equal({ status: 'accepted', id: 'gmail-summary-id' });
        expect(fetchStub.secondCall.args[0]).to.equal(GMAIL_SEND_URL);
        expect(JSON.parse(fetchStub.secondCall.args[1].body)).to.have.property('raw');
        const message = decodeRawMessage(JSON.parse(fetchStub.secondCall.args[1].body).raw);
        expect(message).to.contain('Bcc: info@elysiumfit.com');
        expect(message).to.contain('Content-Type: text/csv; charset=UTF-8');
        expect(message).to.contain('Content-Transfer-Encoding: base64');
        const attachmentMatch = message.match(
            /Content-Disposition: attachment; filename="([^"]+)"\r\n\r\n([\s\S]*?)\r\n--ElysiumFit-Mixed-/
        );
        expect(attachmentMatch).to.not.equal(null);
        expect(attachmentMatch[1]).to.equal(`leads-summary-${date}.csv`);
        const csv = Buffer.from(attachmentMatch[2].replace(/\r\n/g, ''), 'base64').toString('utf8');
        expect(csv.charCodeAt(0)).to.equal(0xFEFF);

        const parsedRows = parseCsv(csv);
        expect(parsedRows[0]).to.deep.equal([
            'id', 'name', 'email', 'phone', 'membershipType', 'message', 'createdAt'
        ]);
        expect(parsedRows[1]).to.deep.equal([
            'summary-lead-1',
            leads[0].name,
            leads[0].email,
            leads[0].phone,
            leads[0].membershipType,
            leads[0].message,
            leads[0].createdAt
        ]);
        expect(parsedRows[2]).to.deep.equal([
            'summary-lead-2',
            'No Message',
            'no-message@example.test',
            '',
            'essential',
            '',
            '2026-12-25T01:00:00.000Z'
        ]);
        expect(parsedRows[3]).to.deep.equal([
            'summary-lead-3',
            'Empty Phone',
            'empty-phone@example.test',
            '',
            'elite',
            '',
            '2026-12-25T02:00:00.000Z'
        ]);
        expect(parsedRows).to.have.lengthOf(4);
    });

    it('does not issue duplicate notifications for a repeated key during the process lifetime', async () => {
        fetchStub.onFirstCall().resolves(tokenResponse());
        fetchStub.onSecondCall().resolves(successResponse('gmail-idempotent-id'));

        const first = await emailer.sendNewLeadNotification(lead, 'duplicate-key-test');
        const second = await emailer.sendNewLeadNotification(lead, 'duplicate-key-test');

        expect(first).to.deep.equal(second);
        expect(fetchStub.calledTwice).to.be.true;
    });
});
