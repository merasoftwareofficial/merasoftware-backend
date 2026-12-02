const ClientCredential = require('../models/clientCredentialModel');
const { decryptSecret } = require('./credentialCrypto');

/**
 * Formats a list of credential objects into a clean, WhatsApp/Email-friendly text block.
 * Single Source of Truth used by both direct Send/Send All and {{clientCredentials}} Smart Variable.
 */
function formatCredentialsText(items = []) {
  if (!Array.isArray(items) || items.length === 0) return '';
  return items
    .map((item, idx) => {
      const lines = [
        `${idx + 1}. *${item.platform}*`,
        `   Username: ${item.username}`,
        `   Password: ${item.password}`,
      ];
      if (item.url) lines.push(`   Login URL: ${item.url}`);
      if (item.note) lines.push(`   Note: ${item.note}`);
      return lines.join('\n');
    })
    .join('\n\n');
}

/**
 * Loads and decrypts all saved credentials (+ portal login if available) for a client,
 * returning the formatted Smart Variable string.
 */
async function resolveClientCredentialsText(client) {
  if (!client?._id) return '';
  const rows = await ClientCredential.find({ customerId: client._id })
    .sort({ updatedAt: -1 })
    .lean();

  const items = [];
  if (client.email && client.plainPassword) {
    const websiteBase = String(process.env.WEBSITE_URL || 'https://merasoftware.com').replace(/\/$/, '');
    items.push({
      platform: 'Mera Software Website',
      username: client.email,
      password: client.plainPassword,
      url: `${websiteBase}/login`,
      note: 'Sign in on merasoftware.com',
    });
  }

  for (const row of rows) {
    items.push({
      platform: row.platform,
      username: row.username,
      password: decryptSecret(row.encryptedPassword),
      url: row.url || '',
      note: row.note || '',
    });
  }

  return formatCredentialsText(items);
}

module.exports = { formatCredentialsText, resolveClientCredentialsText };
