const express = require('express');
const router = express.Router();
const { v4: uuidv4 } = require('uuid');
const leadsStore = require('../leads-store');
const emailer = require('../emailer');

// Middleware for Admin Auth
const requireAdmin = (req, res, next) => {
    const apiKey = req.headers['x-admin-key'] || req.query.key;
    if (apiKey === process.env.ADMIN_API_KEY) {
        next();
    } else {
        res.status(401).json({ error: 'Unauthorized' });
    }
};

// POST /api/leads - Create new lead
router.post('/', async (req, res) => {
    const body = req.body || {};
    const requestIdempotencyKey = req.get('Idempotency-Key');
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
    const membershipType = typeof body.membershipType === 'string' ? body.membershipType.trim().toLowerCase() : '';
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    const phoneDigits = phone.replace(/\D/g, '');

    if (!name) {
        return res.status(400).json({ error: 'Name is required', field: 'name' });
    }
    if (name.length > 120) {
        return res.status(400).json({ error: 'Name must be 120 characters or fewer', field: 'name' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
        return res.status(400).json({ error: 'Please enter a valid email address', field: 'email' });
    }
    if (!/^\+?[0-9\s().-]+$/.test(phone) || phoneDigits.length < 7 || phoneDigits.length > 15) {
        return res.status(400).json({ error: 'Please enter a valid phone number', field: 'phone' });
    }
    const validMemberships = ['essential', 'premium', 'elite'];
    if (!validMemberships.includes(membershipType)) {
        return res.status(400).json({ error: 'Please select a valid membership', field: 'membershipType' });
    }
    if (message.length > 2000) {
        return res.status(400).json({ error: 'Message must be 2000 characters or fewer', field: 'message' });
    }
    if (requestIdempotencyKey && requestIdempotencyKey.length > 230) {
        return res.status(400).json({ error: 'Idempotency key is too long', field: 'idempotencyKey' });
    }

    const lead = {
        id: uuidv4(),
        name,
        email,
        phone,
        membershipType,
        message,
        createdAt: new Date().toISOString()
    };

    try {
        const storedResult = await leadsStore.appendIfAbsent(lead, requestIdempotencyKey);
        const storedLead = storedResult.lead;

        let notificationStatus = 'accepted';
        try {
            const allLeads = await leadsStore.getAll();
            await emailer.sendNewLeadNotification(storedLead, requestIdempotencyKey, allLeads);
        } catch (emailErr) {
            notificationStatus = 'failed';
            console.error('Failed to send new lead email:', {
                code: emailErr.code,
                status: emailErr.status,
                providerErrorType: emailErr.providerErrorType
            });
        }

        res.status(200).json({
            ok: true,
            leadStored: true,
            notificationStatus,
            newLead: storedLead
        });
    } catch (error) {
        console.error('Error saving lead:', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// GET /api/leads - List leads (Admin)
router.get('/', requireAdmin, async (req, res) => {
    try {
        const leads = await leadsStore.getAll();
        res.json({ leads });
    } catch (error) {
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// GET /api/leads/export - Export CSV (Admin)
router.get('/export', requireAdmin, async (req, res) => {
    try {
        const leads = await leadsStore.getAll();
        const csvHeader = 'id,name,email,phone,membershipType,message,createdAt\n';
        const csvRows = leads.map(l =>
            `${l.id},"${l.name}","${l.email}","${l.phone}","${l.membershipType}","${(l.message || '').replace(/"/g, '""')}","${l.createdAt}"`
        ).join('\n');

        res.header('Content-Type', 'text/csv');
        res.attachment('leads.csv');
        res.send(csvHeader + csvRows);
    } catch (error) {
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// POST /api/leads/resend-summary - Trigger summary (Admin)
router.post('/resend-summary', requireAdmin, async (req, res) => {
    try {
        // Default to last 24h if no date provided
        const now = new Date();
        const yesterday = new Date(now);
        yesterday.setDate(yesterday.getDate() - 1);

        const leads = await leadsStore.getSince(yesterday.toISOString());
        const dateStr = now.toISOString().split('T')[0];

        const result = await emailer.sendDailySummary(leads, dateStr);

        res.json({
            ok: true,
            status: result.status,
            message: result.status === 'accepted'
                ? `Summary accepted by Gmail API with ${leads.length} leads.`
                : 'No leads to include in the summary.'
        });
    } catch (error) {
        console.error('Failed to resend daily summary:', {
            code: error.code,
            status: error.status,
            providerErrorType: error.providerErrorType
        });
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

module.exports = router;
