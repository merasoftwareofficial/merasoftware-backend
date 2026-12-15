const mongoose = require("mongoose")
const bandwidthTracker = require("../helpers/bandwidthTracker")

async function connnectDB () {
    const mongoUri = process.env.MONGODB_URI;

    if (!mongoUri) {
      throw new Error("MONGODB_URI is missing in environment variables");
    }

    await mongoose.connect(mongoUri, {
      maxPoolSize: 20,
      maxIdleTimeMS: 30000,
      serverSelectionTimeoutMS: 10000,
      heartbeatFrequencyMS: 30000,
      monitorCommands: true,
    });
    bandwidthTracker.attachMongoClient(mongoose.connection.getClient());
}

module.exports = connnectDB;
