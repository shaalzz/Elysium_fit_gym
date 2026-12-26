const fs = require('fs');
const path = require('path');

const LEADS_FILE_PATH = process.env.LEADS_STORAGE_PATH || path.join(__dirname, '../data/leads.jsonl');

// Ensure data directory exists
const dir = path.dirname(LEADS_FILE_PATH);
if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
}

class LeadsStore {
    constructor() {
        this.idempotentWriteQueue = Promise.resolve();
    }

    append(lead) {
        return new Promise((resolve, reject) => {
            const entry = JSON.stringify(lead) + '\n';
            fs.appendFile(LEADS_FILE_PATH, entry, (err) => {
                if (err) reject(err);
                else resolve(lead);
            });
        });
    }

    appendIfAbsent(lead, idempotencyKey) {
        if (!idempotencyKey) {
            return this.append(lead).then(savedLead => ({ lead: savedLead, inserted: true }));
        }

        const operation = this.idempotentWriteQueue.then(async () => {
            const storedLeads = await this.readStoredLeads();
            const existingLead = storedLeads.find(
                storedLead => storedLead._idempotencyKey === idempotencyKey
            );
            if (existingLead) {
                const { _idempotencyKey, ...savedLead } = existingLead;
                return { lead: savedLead, inserted: false };
            }

            await this.append({ ...lead, _idempotencyKey: idempotencyKey });
            return { lead, inserted: true };
        });

        this.idempotentWriteQueue = operation.then(() => undefined, () => undefined);
        return operation;
    }

    getAll() {
        return this.readStoredLeads().then(leads => leads.map(lead => {
            const { _idempotencyKey, ...publicLead } = lead;
            return publicLead;
        }));
    }

    readStoredLeads() {
        return new Promise((resolve, reject) => {
            if (!fs.existsSync(LEADS_FILE_PATH)) {
                return resolve([]);
            }

            fs.readFile(LEADS_FILE_PATH, 'utf8', (err, data) => {
                if (err) reject(err);
                else {
                    const leads = data.trim().split('\n')
                        .filter(line => line)
                        .map(line => {
                            try { return JSON.parse(line); }
                            catch (e) { return null; }
                        })
                        .filter(l => l);
                    resolve(leads);
                }
            });
        });
    }

    async getSince(date) {
        const allLeads = await this.getAll();
        const sinceTime = new Date(date).getTime();
        return allLeads.filter(lead => new Date(lead.createdAt).getTime() >= sinceTime);
    }
}

module.exports = new LeadsStore();
