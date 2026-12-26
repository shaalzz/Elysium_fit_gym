const request = require('supertest');
const { expect } = require('chai');
const sinon = require('sinon');
const fs = require('fs');
const path = require('path');
// Mock Env
process.env.NODE_ENV = 'test';
process.env.LEADS_STORAGE_PATH = path.join(__dirname, '../data/leads_test.jsonl');
process.env.ADMIN_API_KEY = 'test-admin-key';
process.env.ADMIN_NOTIFICATION_EMAIL = 'admin@example.test';
process.env.GMAIL_CLIENT_ID = 'test-client-id';
process.env.GMAIL_CLIENT_SECRET = 'test-client-secret';
process.env.GMAIL_REFRESH_TOKEN = 'test-refresh-token';
process.env.GMAIL_SENDER = 'sender@gmail.test';
process.env.PUBLIC_BASE_URL = 'https://elysiumfit-backend.onrender.com';

const app = require('../server/index');
const emailer = require('../server/emailer');
const leadsStore = require('../server/leads-store');
const OAUTH_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
const mockResponse = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
});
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
const parseCsvAttachment = (fetchCall) => {
    const message = decodeRawMessage(JSON.parse(fetchCall.args[1].body).raw);
    const attachment = message.match(
        /Content-Type: text\/csv; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="([^"]+)"\r\n\r\n([\s\S]*?)\r\n--ElysiumFit-Mixed-/
    );
    if (!attachment) {
        throw new Error('Gmail message did not contain the expected CSV attachment');
    }
    const csv = Buffer.from(attachment[2].replace(/\r\n/g, ''), 'base64').toString('utf8');
    return {
        filename: attachment[1],
        csv,
        rows: parseCsv(csv)
    };
};

describe('ElysiumFit Lead Workflow Tests', () => {
    let fetchStub;

    beforeEach(() => {
        // Clear test leads file
        if (fs.existsSync(process.env.LEADS_STORAGE_PATH)) {
            fs.unlinkSync(process.env.LEADS_STORAGE_PATH);
        }

        fetchStub = sinon.stub(global, 'fetch').callsFake((url) => {
            if (url === OAUTH_URL) {
                return Promise.resolve(mockResponse(200, {
                    access_token: 'mock-access-token',
                    expires_in: 3600,
                    token_type: 'Bearer'
                }));
            }
            return Promise.resolve(mockResponse(200, { id: 'gmail-test-id', threadId: 'thread-test-id' }));
        });
    });

    afterEach(() => {
        sinon.restore();
        if (fs.existsSync(process.env.LEADS_STORAGE_PATH)) {
            fs.unlinkSync(process.env.LEADS_STORAGE_PATH);
        }
    });

    describe('POST /api/leads', () => {
        it('should save a lead and send notification email', async () => {
            const lead = {
                name: 'Test User',
                email: 'test@example.com',
                phone: '+1234567890',
                membershipType: 'premium',
                message: 'Hello'
            };

            const res = await request(app)
                .post('/api/leads')
                .send(lead);

            expect(res.status).to.equal(200);
            expect(res.body).to.have.property('ok', true);
            expect(res.body).to.have.property('leadStored', true);
            expect(res.body).to.have.property('notificationStatus', 'accepted');
            expect(res.body).to.have.property('newLead');
            expect(res.body.newLead).to.have.property('name', 'Test User');
            expect(res.body.newLead).to.have.property('email', 'test@example.com');

            // Verify File Persistence
            const storedLeads = await leadsStore.getAll();
            expect(storedLeads).to.have.lengthOf(1);
            expect(storedLeads[0].name).to.equal('Test User');

            // Verify Email Sent
            expect(fetchStub.calledTwice).to.be.true;
            expect(fetchStub.firstCall.args[0]).to.equal(OAUTH_URL);
            expect(fetchStub.secondCall.args[0]).to.equal(GMAIL_SEND_URL);
            const sendOptions = fetchStub.secondCall.args[1];
            expect(sendOptions.headers.Authorization).to.equal('Bearer mock-access-token');
            const mimeMessage = decodeRawMessage(JSON.parse(sendOptions.body).raw);
            expect(mimeMessage).to.contain('To: admin@example.test');
            expect(mimeMessage).to.contain('sender@gmail.test');
            expect(mimeMessage).to.contain('Content-Type: text/html; charset=UTF-8');
        });

        it('should return 400 for invalid input', async () => {
            const res = await request(app)
                .post('/api/leads')
                .send({ email: 'test@example.com' }); // Missing name

            expect(res.status).to.equal(400);
            expect(res.body).to.have.property('field', 'name');
            expect(fetchStub.called).to.be.false;
        });

        it('should reject incomplete and malformed enquiry details', async () => {
            const invalidLeads = [
                { name: 'Test User', phone: '+1234567890', membershipType: 'premium' },
                { name: 'Test User', email: 'not-an-email', phone: '+1234567890', membershipType: 'premium' },
                { name: 'Test User', email: 'test@example.com', phone: 'abc', membershipType: 'premium' },
                { name: 'Test User', email: 'test@example.com', phone: '+1234567890', membershipType: '' }
            ];

            for (const lead of invalidLeads) {
                const res = await request(app).post('/api/leads').send(lead);
                expect(res.status).to.equal(400);
            }

            expect(await leadsStore.getAll()).to.have.lengthOf(0);
            expect(fetchStub.called).to.be.false;
        });

        it('should trim customer details before storing and emailing', async () => {
            const res = await request(app)
                .post('/api/leads')
                .send({
                    name: '  Test User  ',
                    email: '  test@example.com ',
                    phone: ' +1234567890 ',
                    membershipType: ' PREMIUM ',
                    message: '  Hello  '
                });

            expect(res.status).to.equal(200);
            expect(res.body.newLead).to.include({
                name: 'Test User',
                email: 'test@example.com',
                phone: '+1234567890',
                membershipType: 'premium',
                message: 'Hello'
            });
        });

        it('should include all stored enquiries in each new notification CSV', async () => {
            const submissions = [
                {
                    name: 'First, "Customer"',
                    email: 'first@example.com',
                    phone: '+1234567890',
                    membershipType: 'essential',
                    message: 'First line, "quoted"\r\nSecond line'
                },
                {
                    name: 'Second Élodie',
                    email: 'second@example.com',
                    phone: '+19876543210',
                    membershipType: 'premium',
                    message: 'Second enquiry'
                },
                {
                    name: 'Third 李雷',
                    email: 'third@example.com',
                    phone: '+11234567890',
                    membershipType: 'elite',
                    message: 'Third enquiry'
                }
            ];
            const storedIds = [];
            const expectedHeaders = [
                'id', 'name', 'email', 'phone', 'membershipType', 'message', 'createdAt'
            ];

            for (let index = 0; index < submissions.length; index += 1) {
                const res = await request(app)
                    .post('/api/leads')
                    .set('Idempotency-Key', `cumulative-enquiry-${index + 1}`)
                    .send(submissions[index]);

                expect(res.status).to.equal(200);
                expect(res.body).to.include({ ok: true, leadStored: true, notificationStatus: 'accepted' });
                storedIds.push(res.body.newLead.id);

                const gmailCalls = fetchStub.getCalls()
                    .filter(call => call.args[0] === GMAIL_SEND_URL);
                expect(gmailCalls).to.have.lengthOf(index + 1);
                const attachment = parseCsvAttachment(gmailCalls[index]);
                expect(attachment.filename).to.match(/^all-enquiries-\d{4}-\d{2}-\d{2}\.csv$/);
                expect(attachment.csv.charCodeAt(0)).to.equal(0xFEFF);
                expect(attachment.rows[0]).to.deep.equal(expectedHeaders);
                expect(attachment.rows).to.have.lengthOf(index + 2);
                expect(attachment.rows.slice(1).map(row => row[0])).to.deep.equal(storedIds);
                expect(attachment.rows.slice(1).map(row => row[1]))
                    .to.deep.equal(submissions.slice(0, index + 1).map(item => item.name));
            }

            const finalAttachment = parseCsvAttachment(
                fetchStub.getCalls().filter(call => call.args[0] === GMAIL_SEND_URL)[2]
            );
            expect(finalAttachment.rows[1][5]).to.equal(submissions[0].message);
            expect(finalAttachment.rows[2][1]).to.equal('Second Élodie');
            expect(finalAttachment.rows[3][1]).to.equal('Third 李雷');
            expect(await leadsStore.getAll()).to.have.lengthOf(3);
        });

        it('should avoid duplicate records and notifications for a repeated idempotency key', async () => {
            const payload = {
                name: 'Retry User',
                email: 'retry@example.com',
                phone: '+1234567890',
                membershipType: 'premium'
            };
            let firstLeadId;

            for (let attempt = 0; attempt < 2; attempt += 1) {
                const res = await request(app)
                    .post('/api/leads')
                    .set('Idempotency-Key', 'same-browser-submission')
                    .send(payload);
                expect(res.status).to.equal(200);
                if (attempt === 0) {
                    firstLeadId = res.body.newLead.id;
                } else {
                    expect(res.body.newLead.id).to.equal(firstLeadId);
                }
            }

            const gmailCalls = fetchStub.getCalls()
                .filter(call => call.args[0] === GMAIL_SEND_URL);
            expect(gmailCalls).to.have.lengthOf(1);
            const attachment = parseCsvAttachment(gmailCalls[0]);
            expect(attachment.rows).to.have.lengthOf(2);
            expect(await leadsStore.getAll()).to.have.lengthOf(1);
        });

        it('should preserve a stored lead and report notification failure', async () => {
            fetchStub.onFirstCall().resolves(mockResponse(200, {
                access_token: 'mock-access-token',
                expires_in: 3600,
                token_type: 'Bearer'
            }));
            fetchStub.onSecondCall().rejects(new Error('network unavailable'));

            const res = await request(app)
                .post('/api/leads')
                .send({
                    name: 'Stored User',
                    email: 'stored@example.com',
                    phone: '+1234567890',
                    membershipType: 'essential'
                });

            expect(res.status).to.equal(200);
            expect(res.body).to.include({ ok: true, leadStored: true, notificationStatus: 'failed' });
            expect(await leadsStore.getAll()).to.have.lengthOf(1);
            expect(fetchStub.callCount).to.equal(2);
        });
    });

    describe('Daily Summary', () => {
        it('should generate CSV and send summary email', async () => {
            // Seed data
            const lead1 = { name: 'L1', email: 'l1@t.com', membershipType: 'basic', createdAt: new Date().toISOString() };
            const lead2 = { name: 'L2', email: 'l2@t.com', membershipType: 'premium', createdAt: new Date().toISOString() };
            await leadsStore.append(lead1);
            await leadsStore.append(lead2);

            // Trigger summary manually via API (easier than mocking cron time for integration test)
            const res = await request(app)
                .post('/api/leads/resend-summary')
                .set('x-admin-key', 'test-admin-key');

            expect(res.status).to.equal(200);

            expect(fetchStub.calledTwice).to.be.true;
            const mimeMessage = decodeRawMessage(JSON.parse(fetchStub.secondCall.args[1].body).raw);
            const subjectMatch = mimeMessage.match(/^Subject: =\?UTF-8\?B\?(.+?)\?=$/m);
            expect(subjectMatch).to.not.equal(null);
            expect(Buffer.from(subjectMatch[1], 'base64').toString('utf8').toLowerCase())
                .to.contain('daily leads summary');
            expect(mimeMessage).to.contain('leads-summary-');
            const attachmentBase64 = mimeMessage
                .split(/Content-Disposition: attachment; filename="[^"]+"\r\n\r\n/)[1]
                .split('\r\n--ElysiumFit-Mixed-')[0]
                .replace(/\r\n/g, '');
            const csv = Buffer.from(attachmentBase64, 'base64').toString('utf8');
            expect(csv).to.contain('L1');
            expect(csv).to.contain('L2');
        });
    });

    describe('Admin Auth', () => {
        it('should protect export endpoint', async () => {
            const res = await request(app).get('/api/leads/export');
            expect(res.status).to.equal(401);
        });

        it('should allow access with correct key', async () => {
            const res = await request(app)
                .get('/api/leads/export')
                .set('x-admin-key', 'test-admin-key');
            expect(res.status).to.equal(200);
            expect(res.type).to.equal('text/csv');
        });
    });
});
