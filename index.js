const bandwidthTracker = require('./helpers/bandwidthTracker')
const express = require('express')
const http = require('http')
const cors = require('cors')
const compression = require('compression')
const cookieParser = require('cookie-parser')
require('dotenv').config()
require('./helpers/sessionToken').sessionSecret()
const connnectDB = require("./config/db")
const router = require("./routes")
const fileCleanupScheduler = require('./helpers/fileCleanupScheduler');
const { scheduleServicePlanRenewals } = require('./cron/servicePlanRenewalCron');
const cron = require("node-cron");
const axios = require("axios");
const { initChessSocket } = require('./chess/chessSocket');
const { scheduleChessCleanup } = require('./chess/chessCleanupCron');
const { getAllowedOrigins } = require('./config/allowedOrigins');


const app = express()
const server = http.createServer(app)

// These crons write and delete real data (renewals charge wallets, file cleanup
// deletes Drive files). They must run only where that is intended — production —
// not on a developer's machine or a clone/staging run against a shared database.
// Default OFF: a missing or unset ENABLE_CRONS never starts them by accident.
// Render production sets ENABLE_CRONS=true in its own environment variables.
const cronsEnabled = process.env.ENABLE_CRONS === 'true';
// New rule engine is a separate opt-in; legacy reminder jobs remain unchanged.
if (process.env.COMMUNICATION_REMINDER_JOBS_ENABLED === 'true') {
  cron.schedule('* * * * *', () => bandwidthTracker.runWithProcess('Communication Reminders Dispatch Cron', 'cron', () => require('./helpers/communicationReminderWorker').processCommunicationReminders(new Date(), { plan: false }).catch(error => console.error('[communication reminders]', error.message))), { timezone: 'Asia/Kolkata' });
  cron.schedule('*/30 * * * *', () => bandwidthTracker.runWithProcess('Communication Reminders Planner Cron', 'cron', () => require('./helpers/communicationReminderWorker').processCommunicationReminders(new Date(), { plan: true }).catch(error => console.error('[communication reminders planner]', error.message))), { timezone: 'Asia/Kolkata' });
}
if (cronsEnabled) {
  fileCleanupScheduler.scheduleCleanup();
  scheduleServicePlanRenewals();
  require('./cron/offerPaymentReminderCron').scheduleOfferPaymentReminders();
  scheduleChessCleanup();
  console.log('File cleanup scheduler initialized');
  console.log('Service-plan renewal scheduler initialized');
} else {
  console.log('Crons disabled (ENABLE_CRONS is not "true") — skipping cleanup/renewal/chess-cleanup schedulers.');
}
// Reservation jobs have their own switch (owner decision 12): enabling them never starts the
// wallet-charging renewal crons above. Each job also checks its own feature flag.
if (process.env.OFFER_RESERVATION_JOBS_ENABLED === 'true') {
  cron.schedule('*/5 * * * *', () => bandwidthTracker.runWithProcess('Offer & Package Reservation Cron', 'cron', async () => {
    await require('./helpers/offerReservationConfirmation').drainReservationConfirmations().catch(error => console.error('[reservation confirmation]', error.message));
    await require('./helpers/reservationRepricing').reconcileDueReservations().catch(error => console.error('[reservation repricing]', error.message));
    await require('./helpers/reservationClosure').closeDueReservations().catch(error => console.error('[reservation closure]', error.message));
    await require('./helpers/reservationReminders').sendDueReminders().catch(error => console.error('[reservation reminders]', error.message));
    await require('./helpers/reservationStart').deliverStartNotices().catch(error => console.error('[reservation start notices]', error.message));
    await require('./helpers/reservationStart').alertPendingStarts().catch(error => console.error('[reservation start alerts]', error.message));
    // Package Start requests (helpers/packageStart.js); each call checks PACKAGE_START_REQUESTS_ENABLED.
    await require('./helpers/packageStart').deliverPackageStartNotices().catch(error => console.error('[package start notices]', error.message));
    await require('./helpers/packageStart').alertPendingPackageStarts().catch(error => console.error('[package start alerts]', error.message));
  }));
  console.log('Offer reservation jobs initialized');
}

// Action rules (all docs/Reminder.md §4): records actions and sends rule messages. Own switch, default off.
if (process.env.ACTION_RULES_ENABLED === 'true') {
  cron.schedule('* * * * *', () => bandwidthTracker.runWithProcess('Action Rules Dispatch Cron', 'cron', () => require('./helpers/actionRuleWorker').processActionRules(new Date(), { plan: false }).catch(error => console.error('[action rules]', error.message))));
  cron.schedule('*/30 * * * *', () => bandwidthTracker.runWithProcess('Action Rules Monthly Planner Cron', 'cron', () => require('./helpers/actionRuleWorker').planProjectedMonthlyRuns().catch(error => console.error('[action rules planner]', error.message))));
}

// Broadcast feeds the existing WhatsApp queue; this switch never enables other production crons.
if (process.env.BROADCAST_JOBS_ENABLED === 'true') {
  cron.schedule('* * * * *', () => bandwidthTracker.runWithProcess('Broadcast Dispatch Cron', 'cron', () => require('./helpers/broadcastJobs').dispatch().catch(error => console.error('[broadcast]', error.message))));
}

// Auto Reply: on with WhatsApp itself, no switch of its own; the admin's switches are in the database.
if (process.env.ENABLE_WHATSAPP === 'true') {
  cron.schedule('* * * * *', () => bandwidthTracker.runWithProcess('Auto Reply Inbox Cron', 'cron', () => require('./helpers/autoReplyJobs').processInbox().catch(error => console.error('[auto reply]', error.message))));
  cron.schedule('*/3 * * * *', () => bandwidthTracker.runWithProcess('Final Message Cron', 'cron', () => require('./helpers/finalMessageJobs').followFinalMessages().catch(error => console.error('[final message]', error.message))));
}

const allowedOrigins = getAllowedOrigins();

initChessSocket(server, allowedOrigins);

// Single source of truth for CORS so the actual-request handler and the
// preflight (OPTIONS) handler always advertise the same origins, methods,
// and headers. Any drift between the two causes browsers to reject requests
// (e.g. a missing PATCH in Access-Control-Allow-Methods).
const corsOptions = {
  origin(origin, callback) {
    if (!origin) return callback(null, true);

    const normalisedOrigin = origin.replace(/\/$/, '');
    if (allowedOrigins.includes(normalisedOrigin)) {
      return callback(null, true);
    }

    console.log('Origin not allowed by CORS:', origin);
    return callback(null, false);
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Origin", "X-Requested-With", "Content-Type", "Accept", "Authorization"],
  exposedHeaders: ['X-Upload-Timing-Id']
};

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use(compression({
  filter: (req, res) => {
    if (req.path === '/api/portal-updates' || req.path === '/api/admin/lead-updates') return false;
    return compression.filter(req, res);
  },
}));
app.use(bandwidthTracker.expressMiddleware);


app.use(require('./helpers/uploadTiming').uploadTimingMiddleware)
app.use(require('./helpers/leadTiming'))
app.use(express.json({ limit: '10mb' }))
app.use(express.urlencoded({ limit: '10mb', extended: true }))
app.use(cookieParser())

app.use("/api", require("./helpers/emailController").requestMiddleware)
app.use("/api/email-control", require("./routes/emailControl"))
app.use("/api/whatsapp-control", require("./routes/whatsappControl"))
app.use("/api/bandwidth-control", require("./routes/bandwidthControl"))
app.use("/api/broadcast", require("./routes/broadcast"))
app.use("/api/offer-targets", require("./routes/offerTargets"))
app.use("/api/auto-reply", require("./routes/autoReply"))
app.use("/api", router)

app.use('/uploads', express.static('uploads', { maxAge: '7d' }));

app.head('/ping', (req, res) => {
  console.log('HEAD Ping received at:', new Date().toISOString());
  res.status(200).end(); // No body, only headers
});


const PORT = process.env.PORT || 8080;
const KEEP_ALIVE_URL = process.env.KEEP_ALIVE_URL;

// Keep-alive only matters for a real deployment that can go idle (e.g. Render free
// tier). It does not write any data, but there is no reason to run it locally.
if (cronsEnabled) {
  cron.schedule("*/5 * * * *", () => bandwidthTracker.runWithProcess('Keep-Alive Self Ping', 'cron', async () => {
    try {
      if (KEEP_ALIVE_URL) {
        await axios.head(KEEP_ALIVE_URL);
        bandwidthTracker.recordExternal({ name: 'Keep-Alive Self Ping', category: 'cron', bytes: 256 });
        console.log(` ✅ Keep-alive request sent to ${KEEP_ALIVE_URL}`);
      } else {
        console.warn("⚠️ KEEP_ALIVE_URL is not set in .env file");
      }
    } catch (error) {
      console.error("❌ Keep-alive request failed:", error.message);
    }
  }));
}

async function startServer() {
  try {
    await connnectDB();
    console.log("Connected to DB");
    const portfolioSvc = require('./helpers/portfolioWorkerService').startPortfolioWorkerService();
    const whatsappSvc = require('./helpers/whatsappWorkerService').startWhatsappWorkerService();
    require('./helpers/uploadWorker').startUploadWorker();
    let shuttingDown = false;
    const gracefulShutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      const hardExit = setTimeout(() => process.exit(0), 10_000);
      hardExit.unref();
      server.close();
      await Promise.allSettled([whatsappSvc?.stop?.(), portfolioSvc?.stop?.()]);
      process.exit(0);
    };
    process.once('SIGTERM', gracefulShutdown);
    process.once('SIGINT', gracefulShutdown);
    server.listen(PORT, () => {
      console.log("Server is running " + PORT);
    });
  } catch (error) {
    console.error("Failed to connect to DB:", error.message);
    process.exit(1);
  }
}

startServer();
