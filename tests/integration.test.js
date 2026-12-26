const request = require('supertest');
const { expect } = require('chai');
const nock = require('nock');
const fs = require('fs');
const path = require('path');
const sinon = require('sinon');

// Set env to test before requiring app
process.env.NODE_ENV = 'test';
process.env.LEADS_STORAGE_PATH = path.join(__dirname, '../data/leads_test.jsonl');
process.env.OPENAI_API_KEY = 'test-key';
process.env.TWILIO_ACCOUNT_SID = 'ACtest';
process.env.TWILIO_AUTH_TOKEN = 'test-token';
process.env.GMAIL_CLIENT_ID = 'test-client-id';
process.env.GMAIL_CLIENT_SECRET = 'test-client-secret';
process.env.GMAIL_REFRESH_TOKEN = 'test-refresh-token';
process.env.GMAIL_SENDER = 'sender@gmail.test';
process.env.ADMIN_NOTIFICATION_EMAIL = 'admin@example.test';

const app = require('../server/index');

describe('ElysiumFit Automation Integration Tests', () => {
    let fetchStub;

    beforeEach(() => {
        // Clear test leads file
        if (fs.existsSync(process.env.LEADS_STORAGE_PATH)) {
            fs.unlinkSync(process.env.LEADS_STORAGE_PATH);
        }
        fetchStub = sinon.stub(global, 'fetch').callsFake((url) => {
            if (url === 'https://oauth2.googleapis.com/token') {
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    json: async () => ({
                        access_token: 'mock-access-token',
                        expires_in: 3600,
                        token_type: 'Bearer'
                    })
                });
            }
            return Promise.resolve({
                ok: true,
                status: 200,
                json: async () => ({ id: 'gmail-test-id', threadId: 'thread-test-id' })
            });
        });
    });

    afterEach(() => {
        sinon.restore();
        if (fs.existsSync(process.env.LEADS_STORAGE_PATH)) {
            fs.unlinkSync(process.env.LEADS_STORAGE_PATH);
        }
    });

    after(() => {
        nock.cleanAll();
    });

    describe('POST /api/leads', () => {
        it('should save a lead and return 200', async () => {
            const lead = {
                name: 'Test User',
                email: 'test@example.com',
                phone: '+1234567890',
                membershipType: 'premium'
            };

            const res = await request(app)
                .post('/api/leads')
                .send(lead);

            expect(res.status).to.equal(200);
            expect(res.body).to.have.property('ok', true);

            // Verify file write
            const fileContent = fs.readFileSync(process.env.LEADS_STORAGE_PATH, 'utf8');
            expect(fileContent).to.contain('Test User');
            expect(fileContent).to.contain('test@example.com');
        });

        it('should validate input', async () => {
            const res = await request(app)
                .post('/api/leads')
                .send({ phone: '123' }); // Missing name/email

            expect(res.status).to.equal(400);
        });
    });

    describe('POST /whatsapp/webhook', () => {
        it('should respond with AI text for general queries', async () => {
            // Mock OpenAI
            nock('https://api.openai.com')
                .post('/v1/chat/completions')
                .reply(200, {
                    choices: [{
                        message: { content: 'This is a test response from AI.' }
                    }]
                });

            const res = await request(app)
                .post('/whatsapp/webhook')
                .type('form')
                .send({
                    From: 'whatsapp:+1234567890',
                    Body: 'Hello'
                });

            expect(res.status).to.equal(200);
            expect(res.type).to.equal('text/xml');
            expect(res.text).to.contain('<Message>This is a test response from AI.</Message>');
        });

        it('should handle create_lead action from AI', async () => {
            // Mock OpenAI returning JSON
            const aiJson = JSON.stringify({
                action: 'create_lead',
                name: 'Jane Doe',
                phone: '+1987654321',
                email: 'jane@example.com',
                membershipType: 'Elite'
            });

            nock('https://api.openai.com')
                .post('/v1/chat/completions')
                .reply(200, {
                    choices: [{
                        message: { content: aiJson }
                    }]
                });

            const res = await request(app)
                .post('/whatsapp/webhook')
                .type('form')
                .send({
                    From: 'whatsapp:+1987654321',
                    Body: 'Sign me up as Jane Doe'
                });

            expect(res.status).to.equal(200);
            expect(res.text).to.contain("Thanks Jane Doe! We've received your details");

            // Verify lead was saved
            const fileContent = fs.readFileSync(process.env.LEADS_STORAGE_PATH, 'utf8');
            expect(fileContent).to.contain('Jane Doe');
            expect(fileContent).to.contain('Elite');
        });
    });
});
