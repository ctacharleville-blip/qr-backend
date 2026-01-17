require('dotenv').config();
const express = require('express');
const { PrismaClient } = require('@prisma/client');
const QRCode = require('qrcode');
const crypto = require('crypto');

const app = express();
const prisma = new PrismaClient();
const PORT = process.env.PORT || 3000;
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || 'http://localhost:3000';
const ADMIN_API_KEY = process.env.ADMIN_API_KEY;

app.use(express.json());

// Public Endpoints

app.get('/health', (req, res) => {
  res.json({ status: "ok" });
});

app.get('/qr/original.png', async (req, res) => {
  try {
    const { campaignId } = req.query;
    if (!campaignId) return res.status(400).json({ error: "Missing campaignId" });

    const campaign = await prisma.campaign.findUnique({ where: { id: campaignId } });
    if (!campaign || !campaign.active) return res.status(404).json({ error: "Campaign not found or inactive" });

    // URL encoded in the QR code
    const targetUrl = `${PUBLIC_BASE_URL}/r?c=${campaignId}`;

    // Convert to PNG stream
    res.setHeader('Content-Type', 'image/png');
    await QRCode.toFileStream(res, targetUrl);
  } catch (error) {
    console.error(error);
    res.status(500).send("Error generating QR");
  }
});

app.get('/r', async (req, res) => {
  try {
    const { c: campaignId } = req.query;
    if (!campaignId) return res.status(400).send("Missing campaign ID");

    const campaign = await prisma.campaign.findUnique({ where: { id: campaignId } });
    if (!campaign || !campaign.active) return res.status(404).send("Campaign inactive or not found");

    // Generate unique token
    const token = crypto.randomBytes(24).toString('hex'); // 48 chars

    await prisma.referralToken.create({
      data: {
        token,
        campaignId,
        status: 'GENERATED'
      }
    });

    res.redirect(`${PUBLIC_BASE_URL}/redeem?token=${token}`);
  } catch (error) {
    console.error(error);
    res.status(500).send("Server Error");
  }
});

app.get('/redeem', async (req, res) => {
  try {
    const { token } = req.query;
    if (!token) return res.status(400).send("Missing token");

    // We don't necessarily validate the token status here, we just show the QR to be scanned.
    // The validation happens when the merchant scans. 
    // However, it might be nice to 404 if token doesn't exist.
    const refToken = await prisma.referralToken.findUnique({ where: { token } });
    if (!refToken) return res.status(404).send("Token not found");

    // Validation URL for the merchant
    const validateUrl = `${PUBLIC_BASE_URL}/api/qr/validate?token=${token}`;
    const qrDataUrl = await QRCode.toDataURL(validateUrl);

    const html = `
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Redeem Code</title>
        <style>
          body { font-family: sans-serif; text-align: center; padding: 20px; }
          .container { max-width: 400px; margin: 0 auto; border: 1px solid #ccc; padding: 20px; border-radius: 8px; }
          img { max-width: 100%; height: auto; margin: 20px 0; }
          h2 { color: #333; }
        </style>
      </head>
      <body>
        <div class="container">
          <h2>Présentez ce code au commerçant</h2>
          <img src="${qrDataUrl}" alt="QR Code" />
          <p>Scan pour valider</p>
        </div>
      </body>
      </html>
    `;
    res.send(html);
  } catch (error) {
    console.error(error);
    res.status(500).send("Server Error");
  }
});

// Admin Middleware
const adminAuth = (req, res, next) => {
  const apiKey = req.headers['x-api-key'];
  if (apiKey !== ADMIN_API_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
};

app.use('/api', adminAuth);

// Admin Endpoints

app.post('/api/campaigns', async (req, res) => {
  try {
    const { name, discountVal } = req.body;
    if (!name || discountVal === undefined) return res.status(400).json({ error: "Missing fields" });

    const campaign = await prisma.campaign.create({
      data: { name, discountVal: Number(discountVal) }
    });
    res.json(campaign);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server Error" });
  }
});

app.get('/api/campaigns', async (req, res) => {
  try {
    const campaigns = await prisma.campaign.findMany();
    res.json(campaigns);
  } catch (error) {
    res.status(500).json({ error: "Server Error" });
  }
});

app.post('/api/qr/validate', async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) return res.status(400).json({ valid: false, reason: "missing_token" });

    // Use transaction if needed, but simple find+update is okay if we check status.
    const refToken = await prisma.referralToken.findUnique({
      where: { token },
      include: { campaign: true }
    });

    if (!refToken) {
      return res.json({ valid: false, reason: "not_found" });
    }

    if (refToken.status === 'USED') {
      return res.json({
        valid: false,
        reason: "already_used",
        usedAt: refToken.usedAt,
        discountVal: refToken.campaign.discountVal
      });
    }

    if (!refToken.campaign.active) {
      return res.json({ valid: false, reason: "campaign_inactive" });
    }

    // Mark as USED
    const updated = await prisma.referralToken.update({
      where: { id: refToken.id },
      data: { status: 'USED', usedAt: new Date() }
    });

    res.json({
      valid: true,
      discountVal: refToken.campaign.discountVal,
      usedAt: updated.usedAt
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server Error" });
  }
});

app.get('/api/stats', async (req, res) => {
  try {
    const { campaignId } = req.query;
    if (!campaignId) return res.status(400).json({ error: "Missing campaignId" });

    const totalGenerated = await prisma.referralToken.count({
      where: { campaignId }
    });

    const totalUsed = await prisma.referralToken.count({
      where: { campaignId, status: 'USED' }
    });

    const conversionRate = totalGenerated > 0 ? (totalUsed / totalGenerated) : 0;

    res.json({
      campaignId,
      totalGenerated,
      totalUsed,
      conversionRate
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server Error" });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on ${PUBLIC_BASE_URL}`);
});
