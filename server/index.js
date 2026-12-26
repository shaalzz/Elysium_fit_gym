require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const path = require('path');
const { OpenAI } = require('openai');
const twilio = require('twilio');
const fs = require('fs');

// Import new modules
const leadsRouter = require('./routes/leads');
const { startScheduler } = require('./scheduler');
const leadsStore = require('./leads-store');
const emailer = require('./emailer');

const app = express();
const port = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

// Serve static files (frontend)
app.use(express.static(path.join(__dirname, '..')));

// Configuration
const SYSTEM_PROMPT_PATH = path.join(__dirname, '../config/elysiumbot_system_prompt.txt');

// Load System Prompt
let systemPrompt = "You are a helpful assistant.";
try {
    systemPrompt = fs.readFileSync(SYSTEM_PROMPT_PATH, 'utf8');
} catch (err) {
    console.error("Error reading system prompt:", err);
}

// Clients
// Clients
let openai;
if (process.env.OPENAI_API_KEY) {
    openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
} else {
    console.warn("WARNING: OPENAI_API_KEY not found. Chatbot features will be disabled.");
}

const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);

// Routes
app.use('/api/leads', leadsRouter);

// POST /whatsapp/webhook
app.post('/whatsapp/webhook', async (req, res) => {
    const incomingMsg = req.body.Body || '';
    const from = req.body.From;

    console.log(`Received WhatsApp from ${from}: ${incomingMsg}`);

    try {
        // Call OpenAI
        if (!openai) {
            console.log("OpenAI not configured. Sending default response.");
            const twiml = new twilio.twiml.MessagingResponse();
            twiml.message("I am currently under maintenance. Please try again later.");
            res.type('text/xml').send(twiml.toString());
            return;
        }

        const completion = await openai.chat.completions.create({
            model: "gpt-4o",
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: incomingMsg }
            ],
            temperature: 0.7,
        });

        const aiResponse = completion.choices[0].message.content;
        console.log(`AI Response: ${aiResponse}`);

        // Check for JSON action
        let responseText = aiResponse;
        try {
            if (aiResponse.trim().startsWith('{') && aiResponse.trim().endsWith('}')) {
                const actionData = JSON.parse(aiResponse);
                if (actionData.action === 'create_lead') {
                    // Internal call to save lead
                    const lead = {
                        id: require('uuid').v4(),
                        name: actionData.name,
                        phone: actionData.phone || from.replace('whatsapp:', ''),
                        email: actionData.email,
                        membershipType: actionData.membershipType,
                        createdAt: new Date().toISOString()
                    };

                    await leadsStore.append(lead);
                    await emailer.sendNewLeadNotification(lead);

                    responseText = `Thanks ${lead.name}! We've received your details and will be in touch shortly.`;
                }
            }
        } catch (e) {
            console.log("AI response was not a valid action JSON, sending as text.");
        }

        const twiml = new twilio.twiml.MessagingResponse();
        twiml.message(responseText);

        res.type('text/xml').send(twiml.toString());

    } catch (error) {
        console.error("Error in webhook:", error);
        const twiml = new twilio.twiml.MessagingResponse();
        twiml.message("Sorry, I'm having trouble connecting right now. Please try again later.");
        res.type('text/xml').send(twiml.toString());
    }
});

// Start Scheduler
startScheduler();

// Start Server
if (require.main === module) {
    app.listen(port, () => {
        console.log(`Server running on http://localhost:${port}`);
    });
}

module.exports = app;
