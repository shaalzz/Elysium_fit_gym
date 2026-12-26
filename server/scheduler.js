const cron = require('node-cron');
const leadsStore = require('./leads-store');
const emailer = require('./emailer');

const CRON_EXPRESSION = process.env.SUMMARY_CRON || '0 8 * * *'; // Default 8 AM

function startScheduler() {
    console.log(`Starting daily summary scheduler with cron: ${CRON_EXPRESSION}`);

    cron.schedule(CRON_EXPRESSION, async () => {
        console.log('Running daily summary job...');
        try {
            const now = new Date();
            const yesterday = new Date(now);
            yesterday.setDate(yesterday.getDate() - 1);

            // Get leads from the last 24 hours
            // Note: In a more robust system, we might track the "last run time" in a DB
            // to ensure we don't miss leads if the server was down.
            // For this prototype, last 24h is acceptable.
            const leads = await leadsStore.getSince(yesterday.toISOString());

            if (leads.length > 0) {
                const dateStr = now.toISOString().split('T')[0];
                await emailer.sendDailySummary(leads, dateStr);
                console.log(`Daily summary accepted by Gmail API for ${dateStr} with ${leads.length} leads.`);
            } else {
                console.log('No new leads in the last 24 hours. Skipping summary.');
            }
        } catch (error) {
            console.error('Error running daily summary:', {
                code: error.code,
                status: error.status,
                providerErrorType: error.providerErrorType
            });
        }
    });
}

module.exports = { startScheduler };
