const express = require('express');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const crypto = require('crypto');
const axios = require('axios');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const { Readable } = require('stream');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const { sendUploadError, checkMediaStorage } = require('./lib/mediaStorage');
const { createStorage } = require('./lib/storage');
require('dotenv').config();

// Cloudinary Configurationh
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

// Cloudinary upload (used when STORAGE_PROVIDER is not r2)
const cloudinaryUpload = (buffer, { folder = 'user_media' } = {}) => {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder, resource_type: 'auto' },
      (error, result) => {
        if (error) reject(error);
        else resolve(result);
      }
    );
    Readable.from(buffer).pipe(stream);
  });
};

// Where uploads go: Cloudflare R2 when STORAGE_PROVIDER=r2 and configured, otherwise Cloudinary
const storage = createStorage({ cloudinaryUpload });
console.log(`📦 Media storage provider: ${storage.provider}`);
// Same call shape as before: resolves { secure_url }
const uploadToCloudinary = (buffer, { mimetype, folder } = {}) => storage.upload(buffer, { mimetype, folder: folder || 'user_media' });

// Validate critical environment variables
if (!process.env.STRIPE_SECRET_KEY) {
  console.warn("⚠️ WARNING: STRIPE_SECRET_KEY is not defined in .env");
}

const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const app = express();

// --- SUBSCRIPTION CONSTANTS ---
const SUBSCRIPTION_PLAN_3_MONTH   = '3-month-sub';
const SUBSCRIPTION_STATUS_ACTIVE  = 'active_3_month';
const REQUIRED_FORMULA_PRODUCTS   = 6;
const INITIAL_SHIPMENT_COUNT      = 1;

// --- STRIPE WEBHOOK ---
// Must be registered BEFORE express.json() so that the raw body is available for
// signature verification. express.raw() captures the body as a Buffer.
app.post('/api/webhook/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!webhookSecret) {
    console.error('⚠️ STRIPE_WEBHOOK_SECRET is not configured');
    return res.status(500).json({ error: 'Webhook secret not configured' });
  }

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
  } catch (err) {
    console.error('⚠️ Webhook signature verification failed:', err.message);
    return res.status(400).json({ error: 'Webhook signature verification failed' });
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;

    try {
      const customerDetails = session.customer_details || {};
      const shippingDetails = session.shipping_details || {};

      const email = typeof customerDetails.email === 'string'
        ? customerDetails.email.toLowerCase()
        : null;

      if (!email) {
        console.warn('⚠️ checkout.session.completed received without customer email');
        return res.status(200).json({ received: true });
      }

      // Build the address object from the Stripe shipping payload
      const addr = shippingDetails.address || {};
      const shippingAddress = {
        name:        shippingDetails.name        || customerDetails.name  || null,
        phone:       customerDetails.phone                                 || null,
        line1:       addr.line1        || null,
        line2:       addr.line2        || null,
        city:        addr.city         || null,
        state:       addr.state        || null,
        postal_code: addr.postal_code  || null,
        country:     addr.country      || null,
      };

      await User.findOneAndUpdate(
        { email },
        {
          shippingAddress,
          subscriptionPlan:   SUBSCRIPTION_PLAN_3_MONTH,
          subscriptionStatus: SUBSCRIPTION_STATUS_ACTIVE,
        }
      );

      console.log(`✅ Webhook: subscription updated for ${email}`);
    } catch (dbErr) {
      console.error('❌ Webhook DB update failed:', dbErr.message);
      // Return 200 so Stripe does not retry — the error is logged for investigation
      return res.status(200).json({ received: true, warning: 'db_update_failed' });
    }
  }

  res.status(200).json({ received: true });
});

// --- SHOPIFY WEBHOOK ---
// Must be registered BEFORE express.json() so that the raw body is available for
// HMAC signature verification. express.raw() captures the body as a Buffer.
app.post('/api/webhooks/shopify/orders-create', express.raw({ type: 'application/json' }), async (req, res) => {
  const shopifySecret = process.env.SHOPIFY_WEBHOOK_SECRET;

  if (!shopifySecret) {
    console.error('⚠️ SHOPIFY_WEBHOOK_SECRET is not configured');
    return res.status(500).json({ error: 'Shopify webhook secret not configured' });
  }

  // Verify Shopify HMAC signature
  const hmacHeader = req.headers['x-shopify-hmac-sha256'];
  if (!hmacHeader) {
    return res.status(401).json({ error: 'Missing Shopify HMAC header' });
  }

  const generatedHmac = crypto
    .createHmac('sha256', shopifySecret)
    .update(req.body)
    .digest('base64');

  const hmacA = Buffer.from(generatedHmac);
  const hmacB = Buffer.from(String(hmacHeader));
  if (hmacA.length !== hmacB.length || !crypto.timingSafeEqual(hmacA, hmacB)) {
    console.error('⚠️ Shopify webhook HMAC verification failed');
    return res.status(401).json({ error: 'Shopify webhook HMAC verification failed' });
  }

  let order;
  try {
    order = JSON.parse(req.body.toString('utf8'));
  } catch (parseErr) {
    console.error('⚠️ Failed to parse Shopify order payload:', parseErr.message);
    return res.status(400).json({ error: 'Invalid JSON payload' });
  }

  // Only award points for fully paid orders
  if (order.financial_status !== 'paid') {
    return res.status(200).json({ received: true, skipped: 'order_not_paid' });
  }

  const email = typeof order.email === 'string' ? order.email.toLowerCase() : null;
  if (!email) {
    console.warn('⚠️ Shopify orders/create received without customer email');
    return res.status(200).json({ received: true, skipped: 'no_customer_email' });
  }

  try {
    const user = await User.findOne({ email });
    if (!user) {
      // Not a registered user — acknowledge and move on
      return res.status(200).json({ received: true, skipped: 'user_not_found' });
    }

    // Link the Shopify customer who placed the order to the website account with the same email
    const orderCustomerId = order.customer && order.customer.admin_graphql_api_id;
    if (orderCustomerId && user.shopifyCustomerId !== orderCustomerId) {
      await User.updateOne({ _id: user._id }, { $set: { shopifyCustomerId: orderCustomerId } });
    }

    // Validate total_price before processing
    const parsedPrice = parseFloat(order.total_price);
    if (isNaN(parsedPrice) || parsedPrice < 0) {
      console.warn(`⚠️ Shopify webhook: invalid total_price "${order.total_price}" for order ${order.id}`);
      return res.status(200).json({ received: true, warning: 'invalid_total_price' });
    }

    // Use integer arithmetic on cents to avoid floating-point precision errors
    const totalCents = Math.round(parsedPrice * 100);
    const pointsPerDollar = parseInt(process.env.SHOPIFY_POINTS_PER_DOLLAR, 10) || 100;
    const pointsToAward = Math.floor(totalCents * pointsPerDollar / 100);

    if (pointsToAward > 0) {
      // Record the order FIRST. The unique index on orderId makes this the idempotency gate:
      // a duplicate or concurrent delivery hits a duplicate-key error and awards nothing.
      try {
        await ShopifyWebhookEvent.create({ orderId: String(order.id), email, pointsAwarded: pointsToAward });
      } catch (dupErr) {
        if (dupErr.code === 11000) {
          console.warn(`⚠️ Shopify webhook: duplicate delivery for order ${order.id}, ignoring`);
          return res.status(200).json({ received: true, skipped: 'already_processed' });
        }
        throw dupErr;
      }
      try {
        await updateRankScore(user._id, pointsToAward);
      } catch (awardErr) {
        // Roll the marker back so Shopify's retry (or a manual replay) can award the points
        await ShopifyWebhookEvent.deleteOne({ orderId: String(order.id) }).catch(() => {});
        throw awardErr;
      }
      console.log(`✅ Shopify webhook: awarded ${pointsToAward} points to ${email} for order ${order.id} ($${order.total_price})`);
    }
  } catch (dbErr) {
    console.error('❌ Shopify webhook DB update failed:', dbErr.message);
    // Return 200 so Shopify does not retry — the error is logged for investigation
    return res.status(200).json({ received: true, warning: 'db_update_failed' });
  }

  res.status(200).json({ received: true });
});

// Middleware
app.set('trust proxy', 1); // Render/Vercel sit behind one proxy; needed for per-IP rate limits
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' }, contentSecurityPolicy: false }));
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

// Rate limits: tight on credential endpoints, looser across the rest of the API
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many attempts. Please wait a few minutes and try again.' } });
const writeLimiter = rateLimit({ windowMs: 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'You are doing that too quickly. Please slow down.' } });
const apiLimiter = rateLimit({ windowMs: 60 * 1000, limit: 300, standardHeaders: 'draft-7', legacyHeaders: false });
app.use('/api/login', authLimiter);
app.use('/api/signup', authLimiter);
app.use('/api/auth/forgot-password', authLimiter);
app.use('/api/auth/reset-password', authLimiter);
app.use('/api/auth/google', authLimiter);
app.use('/api/auth/apple', authLimiter);
app.use('/api/create-payment-intent', writeLimiter);
app.use('/api', (req, res, next) => (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS' ? apiLimiter(req, res, next) : writeLimiter(req, res, next)));

// CORS Configuration - Allows multiple origins
const allowedOrigins = [
    'https://themajorities.com',
    'https://community.themajorities.com',
    'https://www.themajorities.com',
    'https://majorityhairsolutions.com',
    'https://www.majorityhairsolutions.com',
    'https://themajority.com',
    'https://www.themajority.com',
    'https://themajoritysolutions.com',
    'https://themajorityfacesolution.com',
    'https://www.themajorityfacesolution.com',
    'https://themajoritiessolution.com',
    'https://www.themajoritiessolution.com',
    'https://hair-frontend-2.vercel.app',
    /^https:\/\/majority-hair-frontend-[a-z0-9-]+\.vercel\.app$/, // Regex for Vercel preview URLs
    'http://localhost:3000' // For local development
];

app.use(cors({
  origin: function (origin, callback) {
    // Allow requests with no origin (like mobile apps or curl requests)
    if (!origin) return callback(null, true);

    const isAllowed = allowedOrigins.some((pattern) => {
      return pattern instanceof RegExp ? pattern.test(origin) : pattern === origin;
    });

    if (isAllowed) return callback(null, true);
    // Refuse quietly: no CORS headers, so the browser blocks it. Passing an Error here
    // turned every request from an unknown origin into a 500 Internal Server Error.
    return callback(null, false);
  },
  credentials: true, // Required if you are sending cookies or Authorization headers
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Cookie']
}));

// File upload configuration
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 52428800 }, // 50MB
  fileFilter: (req, file, cb) => {
    const allowedMimes = ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm', 'video/quicktime'];
    if (allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type'));
    }
  }
});

// Partner applications: any image/video (the mobile app labels files by extension, e.g. image/jpg,
// image/heic — Cloudinary handles the format), 50MB each, at most 16 files
const partnerUpload = multer({
  storage: multer.memoryStorage(),
  // 10 products x 3 photos + a video, plus room for a creator photo
  limits: { fileSize: 52428800, files: 34 },
  fileFilter: (req, file, cb) => {
    if (/^(image|video)\//.test(file.mimetype)) cb(null, true);
    else cb(new Error('Only photos and videos can be attached'));
  }
});

// Avatar-specific upload: JPG/PNG only, 5MB max
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5242880 }, // 5MB
  fileFilter: (req, file, cb) => {
    const allowedMimes = ['image/jpeg', 'image/png'];
    if (allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only JPG and PNG images are allowed for profile pictures'));
    }
  }
});

// --- DATABASE ---
const MONGODB_URI = process.env.MONGODB_URI;
if (MONGODB_URI) {
  mongoose.connect(MONGODB_URI)
    .then(() => console.log("✅ Connected to MongoDB Atlas"))
    .catch(err => console.error("❌ DB Error:", err.message));
} else {
  console.error("❌ Error: MONGODB_URI is missing from environment variables.");
}

// --- RANK TIER SYSTEM (75-Million Scale) ---
// Shared ladder lives in lib/rankTiers.js (mirrors hair-frontend/src/utils/constants.js).
const {
  RANK_TIERS,
  MAX_RANK_SCORE,
  getRankTitle,
  getRankRange,
  isPolitburoOrHigher,
} = require('./lib/rankTiers');
const { findNearestPlace, parseCoordinate, isPlacesConfigured } = require('./lib/places');
const { validatePartnerApplication, publicPartnerSummary, toPublicDumaItem } = require('./lib/partners');
const { parseRating, RATING_ERROR } = require('./lib/rating');
const { fetchWholesaleProducts } = require('./lib/wholesale');
const { linkUserToShopify, isShopifyCustomerSyncConfigured } = require('./lib/shopifyCustomers');
const { rejectIfObjectionable } = require('./lib/contentFilter');
const influencerAutomation = require('./lib/influencerAutomation');
const {
  PRODUCTS: CREATOR_PRODUCTS, productUrl: creatorProductUrl, createCreatorProgram, generateCreatorCode,
  normalizeCreatorCode, normalizeEmail, cleanText, verifyPointsSignature,
} = require('./lib/creatorProgram');

// Premium Partner threshold — 900,000 points ("Supreme Lizard King"), matching the web and mobile apps
const PARTNER_PREMIUM_MIN = 900000;

// Middleware: requires the authenticated user to hold Partner Premium rank (≥ PARTNER_PREMIUM_MIN points)
const requirePartnerPremium = async (req, res, next) => {
  // Depends on authMiddleware having run first to populate req.user
  if (!req.user) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const score = req.user.rank_score || 0;
  if (score < PARTNER_PREMIUM_MIN) {
    return res.status(403).json({
      error: `Access denied. Partner Premium features require ${PARTNER_PREMIUM_MIN.toLocaleString('en-US')} points.`,
      current_score: score,
      required_score: PARTNER_PREMIUM_MIN
    });
  }
  next();
};

// --- MongoDB Models API Integration ---
const MONGODB_MODELS_API_KEY = process.env.MONGODB_MODELS_API_KEY;
const MONGODB_MODELS_BASE_URL = 'https://api.mongodb.com/app/data/v1';

if (MONGODB_MODELS_API_KEY) {
  console.log("✅ MongoDB Models API Key configured");
} else {
  console.warn("⚠️ WARNING: MONGODB_MODELS_API_KEY is not defined in environment variables");
}

// Initialize MongoDB Models API client
const mongoDBModelsClient = {
  async callModel(modelId, inputs) {
    if (!MONGODB_MODELS_API_KEY) {
      throw new Error('MongoDB Models API Key not configured');
    }
    try {
      const response = await axios.post(`${MONGODB_MODELS_BASE_URL}/models/${modelId}/infer`, 
        { inputs },
        {
          headers: {
            'Authorization': `Bearer ${MONGODB_MODELS_API_KEY}`,
            'Content-Type': 'application/json'
          }
        }
      );
      return response.data;
    } catch (error) {
      console.error('MongoDB Models API Error:', error.response?.data || error.message);
      throw new Error('Failed to call MongoDB Model: ' + error.message);
    }
  },

  // Helper: Generate hair care recommendation based on user profile
  async generateRecommendation(userProfile) {
    try {
      // This endpoint uses a model that analyzes hair type, needs, preferences
      const response = await axios.post(
        `${MONGODB_MODELS_BASE_URL}/models/hair-recommendation/infer`,
        {
          inputs: {
            hairType: userProfile.hairType || 'unspecified',
            concerns: userProfile.concerns || [],
            preferredIngredients: userProfile.preferredIngredients || [],
            budget: userProfile.budget || 'moderate'
          }
        },
        {
          headers: {
            'Authorization': `Bearer ${MONGODB_MODELS_API_KEY}`,
            'Content-Type': 'application/json'
          }
        }
      );
      return response.data;
    } catch (error) {
      console.error('Recommendation API Error:', error.message);
      throw error;
    }
  }
};

// --- SCHEMAS ---
const userSchema = new mongoose.Schema({
  email:            { type: String, required: true, unique: true },
  password:         { type: String },
  googleId:         { type: String },
  shopifyCustomerId: { type: String, default: null }, // Shopify customer GID, matched by email
  resetToken:       { type: String },
  resetTokenExpiry: { type: Date },
  rank_score:       { type: Number, default: 1 },   // BigInt-scale (up to 10,000,000)
  rank_title:       { type: String, default: 'Comrade' },
  rank_rewards_sent: { type: [String], default: [] }, // Track which ranks already rewarded
  avatarUrl: { type: String, default: null }, // Profile avatar image URL
  profilePictureUrl: { type: String, default: null }, // Profile picture URL (canonical)
  displayName: { type: String, default: "" },
  location:    { type: String, default: "" },
  avatarSlots: { type: [String], default: [null, null, null, null, null, null] },
  
  // Profile perspectives (4-box layout)
  perspective: {
    box1: { content: String, mediaUrls: [String], videoUrl: String, updatedAt: Date },
    box2: { content: String, mediaUrls: [String], videoUrl: String, updatedAt: Date },
    box3: { content: String, mediaUrls: [String], videoUrl: String, updatedAt: Date },
    box4: { content: String, mediaUrls: [String], videoUrl: String, updatedAt: Date },
  },
  
  // Social media links
  socialLinks: {
    instagram: String,
    tiktok: String,
    facebook: String,
    updatedAt: Date
  },

  // Subscription / 90-day formula tracking
  currentFormula:     { type: [String], default: [] },
  subscriptionStatus: { type: String, default: null },
  subscriptionPlan:   { type: String, default: null },
  shipmentCount:      { type: Number, default: INITIAL_SHIPMENT_COUNT },
  shippingAddress: {
    name:        String,
    phone:       String,
    line1:       String,
    line2:       String,
    city:        String,
    state:       String,
    postal_code: String,
    country:     String,
  },


  // OAuth tokens for social publishing (Share to Socials feature)
  socialTokens: {
    instagram: {
      accessToken: String,
      expiresAt: Date,
      instagramBusinessAccountId: String
    },
    tiktok: {
      accessToken: String,
      refreshToken: String,
      expiresAt: Date,
      openId: String
    },
    facebook: {
      accessToken: String,
      expiresAt: Date,
      pageOrUserId: String
    }
  },

  // App Store safety features (Sign in with Apple, blocking, Terms of Use)
  appleId: { type: String, index: true, sparse: true },
  blockedEmails: { type: [String], default: [] },
  termsAcceptedAt: { type: Date, default: null },
  termsVersion: { type: String, default: null },
  // Moderation: ejected users can't sign in, post or message (Guideline 1.2 — act on reports within 24h)
  banned: { type: Boolean, default: false, index: true },
  bannedAt: { type: Date, default: null },
  banReason: { type: String, default: null },

  // Wholesale access: granted automatically when the user submits a Brand & Retail Partners
  // application (POST /api/duma/partner). Gates GET /api/wholesale/products.
  wholesaleApproved: { type: Boolean, default: false },
  wholesaleApprovedAt: { type: Date },
  // Set when the user submits a Creator / Influencer application. Unlocks the Influencer menu item
  // and marks their later Culture posts as influencer content (Duma Influencers tab).
  influencerApplied: { type: Boolean, default: false },
  influencerAppliedAt: { type: Date },
  // Creator program: code issued by an admin (POST /api/admin/creators/code); checklist ticks
  creatorCode: { type: String, default: undefined },
  creatorCodeIssuedAt: { type: Date },
  creatorTasks: { app: { type: Boolean, default: false }, purchase: { type: Boolean, default: false } },
  // Follower discount code (e.g. SARAHSMITH5) reserved when a Creator / Influencer application is
  // submitted and sent to the Make scenario that creates it in Shopify and emails it (lib/influencerAutomation.js)
  partnerDiscountCode: { type: String, default: undefined },
  partnerDiscountCodeIssuedAt: { type: Date },
  partnerAutomation: {
    status: { type: String, default: undefined }, // 'sent' | 'failed'
    lastAttemptAt: { type: Date },
    error: { type: String },
  },

  // System / admin settings
  systemSettings: {
    adsEnabled: { type: Boolean, default: false }
  },

  // Ad earnings ledger — one entry per monetised post / profile item
  accruedAdEarnings: {
    type: [
      {
        postId:    { type: String, required: true },
        amount:    { type: mongoose.Schema.Types.Decimal128, required: true },
        recordedAt: { type: Date, default: Date.now }
      }
    ],
    default: []
  }
});
userSchema.index({ creatorCode: 1 }, { unique: true, partialFilterExpression: { creatorCode: { $type: 'string' } } });
userSchema.index({ partnerDiscountCode: 1 }, { unique: true, partialFilterExpression: { partnerDiscountCode: { $type: 'string' } } });
const User = mongoose.model('User', userSchema);

const Order = mongoose.model('Order', new mongoose.Schema({
  userEmail:             { type: String, required: true },
  items:                 { type: Object, required: true },
  totalPrice:            { type: Number, required: true },
  status:                { type: String, default: 'Pending' },
  stripePaymentIntentId: String,
  createdAt:             { type: Date, default: Date.now }
}));

// Duma (formerly Legislature) submissions
const dumaSchema = new mongoose.Schema({
  type:       { type: String, required: true, enum: ['Culture', 'Product Recommendation', 'Partner'] },
  section:    String,
  category:   String,
  company:    String,
  product:    String,
  name:       String,
  brand:      String,   // Product Recommendation: brand name
  webLink:    String,   // Product Recommendation: product URL
  reason:     String,
  desc:       String,
  ein:        String,   // Partner: Employer Identification Number
  inventory:  { type: mongoose.Schema.Types.Mixed }, // Partner: structured inventory parameters
  contractConfirmed: { type: Boolean, default: false }, // Partner: digital contract confirmation
  partnerCategory: String, // Partner: category shown publicly (e.g. "Review Request")
  influencer: { type: Boolean, default: false }, // Shown in the Duma Influencers tab (creator applications + their posts)
  partner: { type: mongoose.Schema.Types.Mixed }, // Partner: full private application (contact, EIN, details) — never sent to the public feed
  prompt:     String,
  response:   String,
  videoUrl:   String, // Culture video URL
  perspective: String, // Culture video description/perspective
  submittedBy: String,
  submitterRank: String,
  submitterId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, // Reference to submitting user
  submitterProfilePictureUrl: String, // Denormalized for fast Culture feed lookups
  submitterSocialLinks: {              // Denormalized for fast Culture feed lookups
    instagram: String,
    tiktok: String,
    facebook: String
  },
  submitterAvatar: String, // Cloudinary URL captured from the request at submission time
  location: { type: String, default: "" },
  // Optional 1–5 star rating for reviews of a place (null = not rated). See lib/rating.js
  rating: { type: Number, min: 1, max: 5, default: null },
  submitterDisplayName: { type: String, default: "" },
  mediaUrls: { type: [String], default: [] },
  votes:      { yay: { type: Number, default: 0 }, nay: { type: Number, default: 0 }, abstain: { type: Number, default: 0 } },
  reportCount: { type: Number, default: 0 },
  hiddenByModeration: { type: Boolean, default: false }, // set by moderation / reports
  // Comments (text and/or up to 5 images), shown on the website and in the app
  comments: {
    type: [{
      author: String,            // commenter email
      authorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      authorDisplayName: String,
      text: String,
      imageUrls: { type: [String], default: [] },
      reportCount: { type: Number, default: 0 },
      hiddenByModeration: { type: Boolean, default: false },
      createdAt: { type: Date, default: Date.now },
    }],
    default: [],
  },
  // Creator program reviews (POST /api/creator/duma-submit)
  creatorReview: { type: Boolean, default: false },
  productHandle: String,
  productTitle: String,
  productUrl: String,
  createdAt:  { type: Date, default: Date.now },
  editedAt:   Date // set when the author edits the post (PUT /api/duma/:id)
});

dumaSchema.index({ section: 1, type: 1 });

const DumaItem = mongoose.model('DumaItem', dumaSchema);

// Media uploads
const Media = mongoose.model('Media', new mongoose.Schema({
  userId:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  filename:    String,
  originalName: String,
  mimetype:    String,
  size:        Number,
  storageUrl:  String,
  s3Key:       String,
  type:        { type: String, enum: ['image', 'video'] },
  duration:    Number,
  uploadedAt:  { type: Date, default: Date.now },
  expiresAt:   Date
}));

// Vote tracking — prevents double-voting
const voteSchema = new mongoose.Schema({
  userId:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  targetId: { type: mongoose.Schema.Types.ObjectId, ref: 'DumaItem', required: true },
  voteType: { type: String, enum: ['yay', 'nay', 'abstain'], required: true },
  createdAt: { type: Date, default: Date.now },
});
voteSchema.index({ userId: 1, targetId: 1 }, { unique: true });
const Vote = mongoose.model('Vote', voteSchema);

// Shopify webhook event log — prevents double point awards on redelivered webhooks
const shopifyWebhookEventSchema = new mongoose.Schema({
  orderId:      { type: String, required: true, unique: true }, // Shopify order ID (string for safety)
  email:        { type: String, required: true, index: true },
  pointsAwarded: { type: Number, required: true },
  processedAt:  { type: Date, default: Date.now }
});
const ShopifyWebhookEvent = mongoose.model('ShopifyWebhookEvent', shopifyWebhookEventSchema);

// Direct-message conversations between two users
const conversationSchema = new mongoose.Schema({
  participants:  [{ type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true }],
  lastMessage:   { type: String, default: '' },
  lastMessageAt: { type: Date, default: Date.now },
}, { timestamps: true });
conversationSchema.index({ participants: 1 });
const Conversation = mongoose.model('Conversation', conversationSchema);

const messageSchema = new mongoose.Schema({
  conversationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation', required: true },
  senderId:       { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  text:           { type: String, required: true },
  readBy:         [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  createdAt:      { type: Date, default: Date.now }
});
messageSchema.index({ conversationId: 1, createdAt: -1 });
const Message = mongoose.model('Message', messageSchema);

// User reports of objectionable content (App Store Guideline 1.2)
const REPORT_CONTENT_TYPES = ['duma', 'comment', 'marketplace', 'user', 'message'];
const reportSchema = new mongoose.Schema({
  reporterId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  reporterEmail: String,
  contentType: { type: String, enum: REPORT_CONTENT_TYPES, required: true },
  contentId: String,
  reportedUser: String,
  reason: { type: String, required: true },
  details: String,
  status: { type: String, enum: ['open', 'resolved'], default: 'open' },
  action: String,
  resolvedAt: Date,
}, { timestamps: true });
reportSchema.index({ status: 1, createdAt: -1 });
reportSchema.index({ contentType: 1, contentId: 1 });
const Report = mongoose.model('Report', reportSchema);

// Duma Marketplace listings. Buyers check out through the seller's external link, never on-platform.
const marketplaceListingSchema = new mongoose.Schema({
  title:          { type: String, required: true },
  description:    { type: String, required: true },
  imageUrl:       { type: String, default: null },
  price:          { type: Number, required: true, min: 0 },
  category:       { type: String, required: true },
  externalLink:   { type: String, required: true },
  userId:         { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  submittedBy:    String,
  submitterDisplayName: String,
  submitterRank:  String,
  boostedUntil:   { type: Date, default: null },
  reportCount:    { type: Number, default: 0 },
  hiddenByModeration: { type: Boolean, default: false },
  createdAt:      { type: Date, default: Date.now }
});
marketplaceListingSchema.index({ boostedUntil: -1, createdAt: -1 });
const MarketplaceListing = mongoose.model('MarketplaceListing', marketplaceListingSchema);

// --- HELPERS ---
if (!process.env.JWT_SECRET && process.env.NODE_ENV === 'production') {
  // Loud, not fatal: a missing secret means tokens are signed with a public default. Set JWT_SECRET now.
  console.error('🚨 SECURITY: JWT_SECRET is not set. Set it in the host environment immediately.');
}
const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-insecure-secret-do-not-use-in-production';

const generateToken = (userId, rememberMe = false) => {
  return jwt.sign({ userId }, JWT_SECRET, {
    expiresIn: rememberMe ? '30d' : '24h'
  });
};

const BANNED_MESSAGE = 'This account has been removed for breaking our Community Guidelines.';

const authMiddleware = async (req, res, next) => {
  // 1. Prefer token pre-validated by route-level middleware, if present
  let token = req.bearerToken;

  // 2. Try HttpOnly cookie next (secure path)
  if (!token) {
    token = req.cookies?.token;
  }

  // 3. Fall back to Authorization header (legacy path)
  if (!token) {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    }
  }

  if (!token) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = await User.findById(decoded.userId);
    if (!user) return res.status(401).json({ error: 'User not found' });
    if (user.banned) return res.status(403).json({ error: BANNED_MESSAGE, banned: true });
    req.user = user;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid token' });
  }
};

const requireBearerAuthorizationHeader = (req, res, next) => {
  const authHeader = req.headers.authorization;
  const bearerMatch = (authHeader || '').match(/^Bearer\s+(\S+)$/);
  if (!bearerMatch) {
    return res.status(401).json({ error: 'Authorization header with Bearer token is required' });
  }

  req.bearerToken = bearerMatch[1];
  next();
};

// Convert simple HTML into a readable plain-text alternative.
// HTML-only mail is a common spam signal, so every message gets a text part.
const htmlToText = (html = '') => String(html)
  .replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, '')
  .replace(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (m, href, label) => {
    const text = label.replace(/<[^>]+>/g, '').trim();
    return text && text !== href ? `${text}: ${href}` : href;
  })
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<\/(p|div|h[1-6]|li|tr|table)>/gi, '\n')
  .replace(/<li[^>]*>/gi, '- ')
  .replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/[ \t]+\n/g, '\n')
  .replace(/\n{3,}/g, '\n\n')
  .trim();

// Reuse one SMTP connection instead of creating a new transporter per email.
let mailTransporter = null;
const getMailTransporter = () => {
  if (!mailTransporter) {
    mailTransporter = nodemailer.createTransport({
      service: 'gmail',
      pool: true,
      auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
      }
    });
  }
  return mailTransporter;
};

// EMAIL_FROM (optional): address mail is sent from, e.g. support@themajorities.com.
// It must be EMAIL_USER itself or a verified "Send mail as" alias of it in Gmail,
// and should be on a domain with SPF, DKIM and DMARC configured.
// EMAIL_REPLY_TO (optional): where customer replies go.
const sendEmail = async (to, subject, html, text) => {
  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
    console.error("❌ Email credentials missing.");
    return;
  }
  const fromAddress = process.env.EMAIL_FROM || process.env.EMAIL_USER;
  const message = {
    from: `"Majority Hair Solutions" <${fromAddress}>`,
    to,
    subject,
    html,
    text: text || htmlToText(html)
  };
  if (process.env.EMAIL_REPLY_TO) message.replyTo = process.env.EMAIL_REPLY_TO;
  await getMailTransporter().sendMail(message);
};

const escapeResetHtml = (str = '') => String(str)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const buildPasswordResetEmail = (name, resetUrl) => {
  const firstName = (name || '').trim().split(/\s+/)[0];
  const greeting = firstName ? `Hi ${firstName},` : 'Hi,';
  const subject = 'Reset your Majority Hair Solutions password';
  const text = [
    greeting,
    '',
    'We received a request to reset the password for your Majority Hair Solutions (The Majorities) account.',
    '',
    'To choose a new password, open this link:',
    resetUrl,
    '',
    'This link expires in 1 hour. If you did not request a password reset, you can ignore this email and your password will stay the same.',
    '',
    'Majority Hair Solutions (The Majorities)',
    'Fort Worth, Texas',
    'https://themajorities.com'
  ].join('\n');
  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${subject}</title></head>
<body style="margin:0;padding:0;background:#f6f6f6;font-family:Arial,Helvetica,sans-serif;color:#222;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f6f6;padding:24px 0;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:8px;padding:32px;">
        <tr><td>
          <h1 style="font-size:20px;margin:0 0 16px;">Reset your password</h1>
          <p style="font-size:15px;line-height:1.5;margin:0 0 16px;">${escapeResetHtml(greeting)}</p>
          <p style="font-size:15px;line-height:1.5;margin:0 0 24px;">We received a request to reset the password for your Majority Hair Solutions (The Majorities) account. Click the button below to choose a new password.</p>
          <p style="margin:0 0 24px;"><a href="${resetUrl}" style="display:inline-block;background:#111111;color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:6px;font-size:15px;">Reset password</a></p>
          <p style="font-size:13px;line-height:1.5;color:#555;margin:0 0 8px;">Or copy and paste this link into your browser:</p>
          <p style="font-size:13px;line-height:1.5;word-break:break-all;margin:0 0 24px;"><a href="${resetUrl}" style="color:#555;">${resetUrl}</a></p>
          <p style="font-size:13px;line-height:1.5;color:#555;margin:0;">This link expires in 1 hour. If you did not request a password reset, you can ignore this email and your password will stay the same.</p>
        </td></tr>
      </table>
      <p style="font-size:12px;color:#888;margin:16px 0 0;">Majority Hair Solutions (The Majorities) &middot; Fort Worth, Texas &middot; <a href="https://themajorities.com" style="color:#888;">themajorities.com</a></p>
    </td></tr>
  </table>
</body>
</html>`;
  return { subject, html, text };
};

// Send rank-up reward email (once per rank)
const sendRankUpEmail = async (user, newRankTitle) => {
  if (user.rank_rewards_sent.includes(newRankTitle)) return; // Prevent double-dip

  const range = getRankRange(newRankTitle);
  const shopUrl = process.env.FRONTEND_URL || 'https://themajorities.com';

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 30px;">
      <h1 style="color: #222;">Congratulations on your promotion to <strong>${newRankTitle}</strong>! 🎊</h1>
      <p>You've reached a new level of influence at Majority Hair Solutions!</p>
      <p>Your dedication has officially earned you the rank of <strong>${newRankTitle}</strong>. 
         You are now part of the elite group within the <strong>${range}</strong> point bracket.</p>
      <p>As a reward for your contribution to the total solution, please enjoy <strong>25% OFF</strong> your next one-time order.</p>
      <p style="font-size: 18px;"><strong>Your Unique Reward Code: <span style="color: #c00;">MAJORITY25</span></strong></p>
      <a href="${shopUrl}" style="display:inline-block; background:#222; color:#fff; padding:12px 24px; border-radius:8px; text-decoration:none; font-weight:bold; margin-top:10px;">Redeem My 25% Discount</a>
      <p style="margin-top:30px; color:#666;">Keep climbing — the path to <strong>Nice and Helpful</strong> is waiting for you.</p>
    </div>
  `;

  await sendEmail(user.email, `Congratulations on your promotion to ${newRankTitle}! 🎊`, html);

  // Mark this rank as rewarded so it only triggers once
  await User.findByIdAndUpdate(user._id, {
    $addToSet: { rank_rewards_sent: newRankTitle }
  });
};

// Update a user's rank score and check for rank-up
const updateRankScore = async (userId, pointsToAdd) => {
  const user = await User.findById(userId);
  if (!user) return;

  // Compare score-derived titles so legacy stored titles don't trigger false rank-up emails
  const oldTitle = getRankTitle(user.rank_score || 1);
  const newScore = Math.min((user.rank_score || 1) + pointsToAdd, MAX_RANK_SCORE);
  const newTitle = getRankTitle(newScore);

  await User.findByIdAndUpdate(userId, {
    rank_score: newScore,
    rank_title: newTitle
  });

  // Send rank-up reward email if rank changed
  if (newTitle !== oldTitle) {
    const updatedUser = await User.findById(userId);
    await sendRankUpEmail(updatedUser, newTitle);
  }
};


// Public responses must never carry other members' email addresses.
const maskEmail = (email) => {
  const e = String(email || '');
  const at = e.indexOf('@');
  if (at < 1) return '';
  return `${e[0]}***${e.slice(at)}`;
};
// NOTE: /api/duma still returns submittedBy/comment authors as emails because the web and mobile apps
// use email as the member identifier (messaging, follow, block, profile links). Hiding it needs a
// coordinated move to user IDs in all clients first.

// --- ROUTES ---

// Allowed Duma item types for safe query filtering
const ALLOWED_DUMA_TYPES = new Set(['Product Recommendation', 'Partner', 'Culture']);

// Helper: resolve the canonical profile picture URL for a user document
const resolveProfilePictureUrl = (user) => user.profilePictureUrl || user.avatarUrl || null;

// Default social links object
const DEFAULT_SOCIAL_LINKS = { instagram: '', tiktok: '', facebook: '' };

// Health check
app.get('/', (req, res) => res.send('The Majority Backend is Live!'));

// API Health check endpoint
app.get('/api/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    message: 'Backend is running',
    database: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
  });
});

// GET /api/health/media — is Cloudinary (photo/video storage) accepting uploads?
// 200 when it is, 503 with the reason when the account is disabled, over its limits or not configured.
app.get('/api/health/media', async (req, res) => {
  const media = storage.provider === 'r2' ? await storage.health() : await checkMediaStorage(cloudinary);
  res.status(media.ok ? 200 : 503).json({ ...media, checkedAt: new Date().toISOString() });
});

// --- MongoDB Models API Endpoints ---

// Health check for MongoDB Models API
app.get('/api/models/health', async (req, res) => {
  try {
    const hasKey = !!MONGODB_MODELS_API_KEY;
    res.json({
      status: hasKey ? 'configured' : 'not-configured',
      message: hasKey ? 'MongoDB Models API is ready' : 'MongoDB Models API key not configured',
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Generate personalized hair care recommendation
app.post('/api/models/recommend', authMiddleware, async (req, res) => {
  try {
    const { hairType, concerns, preferredIngredients, budget } = req.body;

    // Validate input
    if (!hairType) {
      return res.status(400).json({ error: 'Hair type is required' });
    }

    // Call MongoDB Models API
    const recommendation = await mongoDBModelsClient.generateRecommendation({
      hairType,
      concerns: concerns || [],
      preferredIngredients: preferredIngredients || [],
      budget: budget || 'moderate'
    });

    // Save recommendation to user profile (optional)
    const user = await User.findOne({ email: req.user.email });
    if (user) {
      user.lastRecommendation = {
        input: { hairType, concerns, preferredIngredients, budget },
        result: recommendation,
        timestamp: new Date()
      };
      await user.save();
    }

    res.json({
      success: true,
      recommendation: recommendation,
      userEmail: req.user.email
    });
  } catch (error) {
    console.error('Recommendation endpoint error:', error);
    res.status(500).json({ 
      error: 'Failed to generate recommendation',
      details: error.message 
    });
  }
});

// Generic MongoDB Models API call endpoint (authenticated)
app.post('/api/models/call', authMiddleware, async (req, res) => {
  try {
    const { modelId, inputs } = req.body;

    if (!modelId) {
      return res.status(400).json({ error: 'Model ID is required' });
    }

    if (!inputs) {
      return res.status(400).json({ error: 'Inputs are required' });
    }

    const result = await mongoDBModelsClient.callModel(modelId, inputs);

    res.json({
      success: true,
      modelId,
      result,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Model call error:', error);
    res.status(500).json({
      error: 'Failed to call model',
      details: error.message
    });
  }
});

// Auth: verify token and return user info including rank
app.get('/api/auth/me', authMiddleware, async (req, res) => {
  const user = req.user;
  res.json({
    email: user.email,
    rank_score: user.rank_score,
    rank_title: getRankTitle(user.rank_score || 1),
    isPolitburoOrHigher: isPolitburoOrHigher(user.rank_score || 1),
    wholesaleApproved: !!user.wholesaleApproved,
    influencerApplied: !!user.influencerApplied,
    termsAcceptedAt: user.termsAcceptedAt || null,
    termsVersion: user.termsVersion || null,
    blocked: user.blockedEmails || [],
  });
});

// POST /api/auth/google - Google OAuth Authentication (sign up OR log in)
// Accepts either { accessToken } (token flow, used by the website) or
// { code, redirectUri } (code flow; needs GOOGLE_CLIENT_SECRET on the server).
// Creates the account on first sign-in, so Gmail users can sign up with one click.
// Set GOOGLE_CLIENT_ID on the server (comma-separate if there are several web client IDs).
const GOOGLE_WEB_CLIENT_IDS = (process.env.GOOGLE_CLIENT_ID || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
if (GOOGLE_WEB_CLIENT_IDS.length === 0) {
  console.warn('WARNING: GOOGLE_CLIENT_ID is not set — Google sign-in will be rejected until it is added.');
}

app.post('/api/auth/google', async (req, res) => {
  try {
    if (GOOGLE_WEB_CLIENT_IDS.length === 0) {
      return res.status(500).json({ error: 'Google sign-in is not configured on the server yet.' });
    }
    let { accessToken, code, redirectUri } = req.body || {};

    // Code flow: exchange the authorization code for an access token
    if (!accessToken && code) {
      if (!process.env.GOOGLE_CLIENT_SECRET) {
        return res.status(500).json({ error: 'Google sign-in is not fully configured on the server (missing GOOGLE_CLIENT_SECRET).' });
      }
      const tokenRes = await axios.post('https://oauth2.googleapis.com/token', new URLSearchParams({
        code,
        client_id: GOOGLE_WEB_CLIENT_IDS[0],
        client_secret: process.env.GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }).toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 10000 });
      accessToken = tokenRes.data && tokenRes.data.access_token;
    }

    if (!accessToken) {
      return res.status(400).json({ error: 'Google access token or authorization code required' });
    }

    // Make sure the token was issued to OUR app (prevents tokens from other apps being replayed here)
    const info = await axios.get('https://oauth2.googleapis.com/tokeninfo', { params: { access_token: accessToken }, timeout: 10000 })
      .then((r) => r.data).catch(() => null);
    if (!info || !GOOGLE_WEB_CLIENT_IDS.includes(info.aud || info.azp)) {
      return res.status(401).json({ error: 'Invalid Google sign-in. Please try again.' });
    }

    const { data: profile } = await axios.get('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` }, timeout: 10000,
    });

    if (!profile || !profile.email) {
      return res.status(400).json({ error: 'Google did not share an email address. Please allow email access and try again.' });
    }
    if (profile.email_verified === false) {
      return res.status(400).json({ error: 'Your Google email address is not verified.' });
    }

    const email = profile.email.toLowerCase();
    let user = await User.findOne({ email });

    if (!user) {
      // New user: create the account from their Google profile
      const randomPassword = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
      try {
        user = await User.create({
          email,
          password: randomPassword,
          googleId: profile.sub,
          rank_title: 'Comrade',
          rank_score: 1
        });
      } catch (createErr) {
        // Two near-simultaneous requests: the other one created the user first
        if (createErr && createErr.code === 11000) user = await User.findOne({ email });
        else throw createErr;
      }
      if (!user) throw new Error('Could not create or load user');
    }
    if (user.banned) return res.status(403).json({ error: BANNED_MESSAGE, banned: true });
    if (!user.googleId) {
      // Existing email/password user: link their Google account
      user.googleId = profile.sub;
      await user.save();
    }

    linkUserToShopify(user);
    const token = generateToken(user._id, true);

    const cookieOptions = {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'Strict',
      maxAge: 30 * 24 * 3600000, // 30 days
    };
    res.cookie('token', token, cookieOptions);

    res.json({
      email: user.email,
      token,
      rank_title: getRankTitle(user.rank_score || 1),
      rank_score: user.rank_score || 1,
      _id: user._id
    });
  } catch (err) {
    const detail = (err.response && err.response.data && (err.response.data.error_description || err.response.data.error)) || err.message;
    console.error('Google auth error:', detail);
    res.status(500).json({ error: 'Google sign-in failed. Please try again.' });
  }
});

// SIGN UP
app.post('/api/signup', async (req, res) => {
  try {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email address' });
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });

    const existing = await User.findOne({ email });
    if (existing?.banned) return res.status(403).json({ error: BANNED_MESSAGE, banned: true });
    if (existing) {
      return res.status(409).json({ error: existing.googleId
        ? 'An account with this email already exists. Please use "Continue with Google" to log in.'
        : 'An account with this email already exists. Please log in instead.' });
    }

    const hashed = await bcrypt.hash(password, 12);
    const user = await User.create({
      email,
      password: hashed,
      rank_score: 1,
      rank_title: 'Comrade',
      // The sign-up form requires agreeing to the Terms of Use / EULA before the account is created
      ...(req.body?.termsAccepted ? { termsAcceptedAt: new Date(), termsVersion: String(req.body?.termsVersion || '').slice(0, 40) || null } : {}),
    });
    linkUserToShopify(user);
    const token = generateToken(user._id, false);

    const cookieOptions = {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'Strict',
      maxAge: 3600000, // 1 hour
    };
    res.cookie('token', token, cookieOptions);

    res.status(201).json({ message: 'Account created', token, email: user.email, rank_title: getRankTitle(user.rank_score || 1), rank_score: user.rank_score || 1, _id: user._id });
  } catch (err) {
    if (err && err.code === 11000) return res.status(409).json({ error: 'An account with this email already exists. Please log in instead.' });
    console.error('Signup error:', err.message);
    res.status(500).json({ error: 'Signup failed' });
  }
});

// Shopify login remains disabled until callback/origin registration is complete.
require('./lib/shopifyAuth').registerShopifyAuth(app, { User, generateToken, getRankTitle });

// LOG IN
app.post('/api/login', async (req, res) => {
  try {
    const { email, password, rememberMe } = req.body;
    const user = await User.findOne({ email: email?.toLowerCase() });

    if (!user || !user.password) return res.status(401).json({ error: 'Invalid credentials' });

    const match = await bcrypt.compare(password, user.password);
    if (!match) return res.status(401).json({ error: 'Invalid credentials' });
    if (user.banned) return res.status(403).json({ error: BANNED_MESSAGE, banned: true });

    linkUserToShopify(user);
    const token = generateToken(user._id, !!rememberMe);
    const cookieOptions = {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'Strict',
      maxAge: rememberMe ? 30 * 24 * 3600000 : 3600000,
    };
    res.cookie('token', token, cookieOptions);
    res.json({
      success: true,
      token,
      email: user.email,
      rank_title: getRankTitle(user.rank_score || 1),
      rank_score: user.rank_score || 1,
      _id: user._id
    });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// LOGOUT
app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('token', { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'Strict' });
  res.json({ success: true });
});

// FORGOT PASSWORD
app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    const user = await User.findOne({ email: email?.toLowerCase() });
    const SAFE_MSG = "If that email is registered, a reset link has been sent.";

    if (!user) return res.json({ message: SAFE_MSG });

    const rawToken = crypto.randomBytes(32).toString('hex');
    const hashedToken = crypto.createHash('sha256').update(rawToken).digest('hex');
    user.resetToken = hashedToken;
    user.resetTokenExpiry = new Date(Date.now() + 3600000); // 1 hour
    await user.save();

    const frontendUrl = process.env.FRONTEND_URL || 'https://themajorities.com';
    const resetUrl = `${frontendUrl}/reset-password/${rawToken}`;

    const resetEmail = buildPasswordResetEmail(user.name, resetUrl);
    await sendEmail(user.email, resetEmail.subject, resetEmail.html, resetEmail.text);
    res.json({ message: SAFE_MSG });
  } catch (err) {
    console.error('❌ Forgot-password email failed:', err);
    res.status(500).json({ error: 'Email failed' });
  }
});

// RESET PASSWORD
app.post('/api/auth/reset-password/:token', async (req, res) => {
  try {
    const { password } = req.body;
    const { token } = req.params;

    if (!password || password.length < 8) return res.status(400).json({ error: 'Password too short' });

    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');
    const user = await User.findOne({
      resetToken: hashedToken,
      resetTokenExpiry: { $gt: new Date() }
    });

    if (!user) return res.status(400).json({ error: 'Invalid or expired token' });

    user.password = await bcrypt.hash(password, 12);
    user.resetToken = undefined;
    user.resetTokenExpiry = undefined;
    await user.save();

    res.json({ message: 'Password updated' });
  } catch (err) {
    res.status(500).json({ error: 'Reset failed' });
  }
});

// STRIPE
app.post('/api/create-payment-intent', async (req, res) => {
  try {
    const amount = Number(req.body?.amount);
    // Amount is in cents. Reject junk and absurd values (the client still supplies the total,
    // so move pricing server-side when a catalog lookup is available).
    if (!Number.isFinite(amount) || amount < 50 || amount > 500000) {
      return res.status(400).json({ error: 'A valid amount is required' });
    }

    const paymentIntent = await stripe.paymentIntents.create({
      amount: Math.round(amount),
      currency: 'usd',
      automatic_payment_methods: { enabled: true }
    });
    res.json({ clientSecret: paymentIntent.client_secret });
  } catch (err) {
    console.error('Request failed:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// --- DUMA (LEGISLATURE) ROUTES ---

// 1. Fetch all submissions
app.get('/api/duma', async (req, res) => {
  try {
    const { type, deduplicate } = req.query;

    // Whitelist the type value to prevent NoSQL injection
    const query = (type && ALLOWED_DUMA_TYPES.has(type)) ? { type } : {};
    const items = await DumaItem.find({ ...query, hiddenByModeration: { $ne: true } }).sort({ createdAt: -1 });

    // Enrich items with up-to-date submitter profile data
    const submitterEmails = [...new Set(items.map(i => i.submittedBy).filter(Boolean))];
    const submitters = await User.find(
      { email: { $in: submitterEmails } },
            'email profilePictureUrl avatarUrl socialLinks displayName location rank_score'
    );
    const submitterMap = {};
    for (const u of submitters) {
      submitterMap[u.email] = {
        profilePictureUrl: resolveProfilePictureUrl(u),
        socialLinks: u.socialLinks || DEFAULT_SOCIAL_LINKS,
          displayName: u.displayName || "",
          location: u.location || "",
          rankScore: u.rank_score || 1
      };
    }

    const enriched = items.map(item => {
      const profile = submitterMap[item.submittedBy] || {};
      return {
        ...toPublicDumaItem(item.toObject()), // never expose partner EINs / contact details
        submitterProfilePictureUrl: profile.profilePictureUrl || item.submitterProfilePictureUrl || null,
        submitterSocialLinks: profile.socialLinks || item.submitterSocialLinks || DEFAULT_SOCIAL_LINKS,
          submitterDisplayName: profile.displayName || item.submitterDisplayName || "",
          location: item.location || profile.location || "",
          // Rank is always recomputed from the submitter's current score (single ladder in lib/rankTiers.js)
          rankScore: profile.rankScore || null,
          submitterRank: profile.rankScore
            ? getRankTitle(profile.rankScore)
            : (RANK_TIERS.some(t => t.title === item.submitterRank) ? item.submitterRank : getRankTitle(1))
      };
    });

    // Hide content from users the viewer has blocked (App Store Guideline 1.2)
    const viewerBlocked = await getViewerBlocked(req);
    if (viewerBlocked.size) {
      for (let i = enriched.length - 1; i >= 0; i--) {
        if (viewerBlocked.has(String(enriched[i].submittedBy || '').toLowerCase())) enriched.splice(i, 1);
      }
    }
    // Comments: drop ones removed by moderation and ones written by people the viewer blocked
    for (const entry of enriched) {
      entry.comments = (entry.comments || []).filter((c) =>
        !c.hiddenByModeration && !viewerBlocked.has(String(c.author || '').toLowerCase()));
    }

    // De-duplicate by submittedBy email — keep only the most recent item per user
    if (deduplicate === 'true') {
      const seen = new Set();
      const deduped = [];
      for (const item of enriched) {
        const key = item.submittedBy || null;
        if (key && !seen.has(key)) {
          seen.add(key);
          deduped.push(item);
        }
        // Items without a submitter are excluded from the deduplicated community grid
      }
      return res.json(deduped);
    }

    res.json(enriched);
  } catch (err) {
    console.error('Request failed:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// 2. Voting Logic - Accept both "voteType" and "vote" parameters
// The website and app send yes / no / abstain; older clients send yay / nay. Stored as yay / nay / abstain.
const YES_VOTE_RECEIVED_POINTS = 10;
const VOTE_ALIASES = { yes: 'yay', yay: 'yay', no: 'nay', nay: 'nay', abstain: 'abstain' };
const VOTE_LABELS = { yay: 'yes', nay: 'no', abstain: 'abstain' };
// Counts under both names, so any client version reads them correctly
const voteCounts = (votes = {}) => {
  const yay = votes.yay || 0;
  const nay = votes.nay || 0;
  const abstain = votes.abstain || 0;
  return { yay, nay, abstain, yes: yay, no: nay };
};

// GET /api/duma/votes/mine - which posts the signed-in member has voted on: { votes: { [postId]: 'yes' | 'no' | 'abstain' } }
app.get('/api/duma/votes/mine', authMiddleware, async (req, res) => {
  try {
    const votes = await Vote.find({ userId: req.user._id }).select('targetId voteType').lean();
    res.json({ votes: Object.fromEntries(votes.map((v) => [String(v.targetId), VOTE_LABELS[v.voteType] || v.voteType])) });
  } catch (err) {
    res.status(500).json({ error: 'Could not load your votes' });
  }
});

app.post('/api/duma/:id/vote', authMiddleware, async (req, res) => {
  try {
    const voteType = VOTE_ALIASES[String(req.body.voteType || req.body.vote || '').toLowerCase()];
    if (!voteType) {
      return res.status(400).json({ error: 'Vote must be "yes", "no" or "abstain"' });
    }
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ error: 'Item not found' });
    }
    if (!(await DumaItem.exists({ _id: req.params.id }))) {
      return res.status(404).json({ error: 'Item not found' });
    }

    // Prevent double-voting via unique index; throws code 11000 on duplicate
    try {
      await Vote.create({
        userId: req.user._id,
        targetId: req.params.id,
        voteType,
      });
    } catch (dupErr) {
      if (dupErr.code === 11000) {
        const existing = await Vote.findOne({ userId: req.user._id, targetId: req.params.id }).lean();
        const item = await DumaItem.findById(req.params.id).select('votes').lean();
        return res.status(409).json({
          error: 'You have already voted on this item',
          yourVote: existing ? VOTE_LABELS[existing.voteType] : undefined,
          votes: voteCounts(item && item.votes),
        });
      }
      throw dupErr;
    }

    let item;
    try {
      item = await DumaItem.findByIdAndUpdate(req.params.id, { $inc: { [`votes.${voteType}`]: 1 } }, { new: true });
    } catch (incErr) {
      await Vote.deleteOne({ userId: req.user._id, targetId: req.params.id }).catch(() => {});
      throw incErr;
    }
    if (!item) {
      await Vote.deleteOne({ userId: req.user._id, targetId: req.params.id }).catch(() => {});
      return res.status(404).json({ error: 'Item not found' });
    }

    // Award points for voting
    await updateRankScore(req.user._id, 2);

    // Post author earns +10 for every "yes" their post receives (no self-vote points)
    if (voteType === 'yay') {
      let authorId = item.submitterId;
      if (!authorId && item.submittedBy) {
        const author = await User.findOne({ email: item.submittedBy }).select('_id').lean();
        authorId = author && author._id;
      }
      if (authorId && String(authorId) !== String(req.user._id)) {
        await updateRankScore(authorId, YES_VOTE_RECEIVED_POINTS);
      }
    }

    res.json({ success: true, yourVote: VOTE_LABELS[voteType], votes: voteCounts(item.votes) });
  } catch (err) {
    console.error('Request failed:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// 3. Submit recommendation to Duma
app.post('/api/duma/recommend', requireBearerAuthorizationHeader, authMiddleware, async (req, res) => {
  try {
    const { name, brand, webLink, reason, submitterAvatar, mediaUrls } = req.body;
    if (!name || !brand || !webLink || !reason) {
      return res.status(400).json({ error: 'All fields required: name, brand, webLink, reason' });
    }
    if (rejectIfObjectionable(res, name, brand, reason)) return;
    // Optional photos/videos (Cloudinary URLs from /api/media/upload), same limits as Culture posts
    const isHttp = (v) => typeof v === 'string' && /^https?:\/\/\S+\.\S+/i.test(v.trim());
    if (mediaUrls !== undefined && (!Array.isArray(mediaUrls) || mediaUrls.length > 6 || !mediaUrls.every(isHttp))) {
      return res.status(400).json({ error: 'mediaUrls must be up to 6 http(s) URLs' });
    }

    const rankTitle = getRankTitle(req.user.rank_score || 1);
    const item = await DumaItem.create({
      type: 'Product Recommendation',
      name,
      brand,
      webLink,
      reason,
      submittedBy: req.user.email,
      submitterRank: rankTitle,
      submitterId: req.user._id,
      submitterProfilePictureUrl: resolveProfilePictureUrl(req.user),
      submitterSocialLinks: req.user.socialLinks || DEFAULT_SOCIAL_LINKS,
      submitterAvatar: submitterAvatar || resolveProfilePictureUrl(req.user),
      mediaUrls: Array.isArray(mediaUrls) ? mediaUrls.map((u) => u.trim()) : [],
    });

    await updateRankScore(req.user._id, 5);
    res.status(201).json({ message: "Your recommendation has been sent to The Majority's Duma for voting", item });
  } catch (err) {
    res.status(500).json({ error: 'Failed to submit recommendation' });
  }
});

// 4. Submit partner application to Duma
// Standard applications are available to all authenticated users.
// Premium tier requires the requirePartnerPremium middleware (≥ PARTNER_PREMIUM_MIN points).
// The web and mobile forms send multipart/form-data (fields + photos/videos); see lib/partners.js.
const parsePartnerUpload = (req, res, next) => {
  partnerUpload.any()(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'Each photo or video must be 50MB or smaller.' });
    }
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_COUNT') {
      return res.status(400).json({ error: 'Too many files attached.' });
    }
    return res.status(400).json({ error: err.message || 'Invalid upload' });
  });
};

// ── Creator / Influencer automation (Make webhook → Shopify discount → email) ──
// Reserves the creator's discount code once per account. Returns the code, or null if they
// already have one (re-applying never creates a second Shopify discount) or none could be reserved.
const reservePartnerDiscountCode = async (user, fullName) => {
  if (user.partnerDiscountCode) return null;
  const percent = influencerAutomation.discountPercent();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const code = await influencerAutomation.reserveDiscountCode(
      fullName, (c) => User.exists({ partnerDiscountCode: c }), percent,
    );
    if (!code) return null;
    try {
      const result = await User.updateOne(
        { _id: user._id, partnerDiscountCode: { $exists: false } },
        { $set: { partnerDiscountCode: code, partnerDiscountCodeIssuedAt: new Date() } },
      );
      return result.modifiedCount ? code : null;
    } catch (err) {
      if (err.code !== 11000) throw err; // another account took this code a moment ago: try the next one
    }
  }
  return null;
};

// Sends the application to Make and records the outcome on the user. Never throws.
const sendInfluencerToMake = async ({ user, application, code, item, media }) => {
  const payload = influencerAutomation.buildWebhookPayload({
    application, code, percent: influencerAutomation.discountPercent(), user, item, media,
  });
  const result = await influencerAutomation.sendToMake(payload);
  const error = result.ok ? undefined : (result.error || `HTTP ${result.status || 'error'}`);
  await User.updateOne({ _id: user._id }, {
    $set: { partnerAutomation: { status: result.ok ? 'sent' : 'failed', lastAttemptAt: new Date(), error } },
  }).catch(() => {});
  if (!result.ok) {
    console.error(`Influencer Make webhook failed for ${user.email}: ${error}`);
    if (MODERATION_EMAILS.length) {
      sendEmail(
        MODERATION_EMAILS.join(','),
        `[Partner] Influencer automation failed: ${String(application.name).slice(0, 60)}`,
        `<p>The Make webhook did not accept the Creator / Influencer application from `
          + `<strong>${escapeHtml(application.name)}</strong> (${escapeHtml(application.contactEmail)}).</p>`
          + `<p>Reserved discount code: <strong>${escapeHtml(code)}</strong><br>Error: ${escapeHtml(error)}</p>`
          + `<p>Retry with POST /api/admin/creators/discount-resend { "email": "${escapeHtml(user.email)}" }, `
          + `or create the code in Shopify by hand.</p>`,
      ).catch((e) => console.error('Automation failure email failed:', e.message));
    }
  }
  return result;
};

app.post('/api/duma/partner', requireBearerAuthorizationHeader, authMiddleware, parsePartnerUpload, async (req, res) => {
  const { error, application } = validatePartnerApplication(req.body || {});
  if (error) return res.status(400).json({ error });
  if (rejectIfObjectionable(res, application.company, publicPartnerSummary(application))) return;

  try {
    const rankScore = req.user.rank_score || 1;
    const rankTitle = getRankTitle(rankScore);

    if ((application.tier === 'Premium' || application.tier === 'Premium Partner') && rankScore < PARTNER_PREMIUM_MIN) {
      return res.status(403).json({
        error: `Premium Partner status requires ${PARTNER_PREMIUM_MIN.toLocaleString('en-US')} points.`,
        current_score: rankScore,
        required_score: PARTNER_PREMIUM_MIN
      });
    }

    // Photos/videos go to Cloudinary; keep each URL with the form field it came from
    let media = [];
    try {
      media = await Promise.all((req.files || []).map(async (file) => {
        const result = await uploadToCloudinary(file.buffer, { mimetype: file.mimetype });
        return { field: file.fieldname, url: result.secure_url, type: file.mimetype.startsWith('video') ? 'video' : 'image' };
      }));
    } catch (uploadErr) {
      return sendUploadError(res, uploadErr, 'Partner media upload');
    }

    const item = await DumaItem.create({
      type: 'Partner',
      partnerCategory: application.category,
      company: application.company,
      desc: publicPartnerSummary(application),
      mediaUrls: media.map((m) => m.url),
      partner: { ...application, media },
      contractConfirmed: true,
      influencer: application.category === 'Creator / Influencer Partners',
      submittedBy: req.user.email,
      submitterRank: rankTitle,
      submitterId: req.user._id,
      submitterProfilePictureUrl: resolveProfilePictureUrl(req.user),
      submitterSocialLinks: req.user.socialLinks || DEFAULT_SOCIAL_LINKS
    });

    await updateRankScore(req.user._id, 10);

    // Creator applications unlock the Influencer menu item; their later Culture posts go to the Influencers tab
    let influencerApplied = !!req.user.influencerApplied;
    if (application.category === 'Creator / Influencer Partners' && !influencerApplied) {
      await User.updateOne({ _id: req.user._id }, { $set: { influencerApplied: true, influencerAppliedAt: new Date() } });
      influencerApplied = true;
    }

    // Creator / Influencer applicants: reserve their follower discount code and hand off to Make,
    // which creates the code in Shopify and emails it. Runs after the response so Make can't slow it down.
    const isInfluencer = application.category === 'Creator / Influencer Partners';
    const automationOn = isInfluencer && influencerAutomation.isAutomationEnabled();
    let discountCode = null;
    if (automationOn) {
      try {
        discountCode = await reservePartnerDiscountCode(req.user, application.name);
      } catch (codeErr) {
        console.error('Influencer discount code reservation failed:', codeErr.message);
      }
      if (discountCode) {
        sendInfluencerToMake({ user: req.user, application, code: discountCode, item, media })
          .catch((e) => console.error('Influencer automation error:', e.message));
      }
    }

    // Wholesale, Distributor & Retail Partners (value 'Brand & Retail Partners') get wholesale access straight away (no manual review step)
    let wholesaleApproved = !!req.user.wholesaleApproved;
    if (application.category === 'Brand & Retail Partners' && !wholesaleApproved) {
      await User.updateOne({ _id: req.user._id }, { $set: { wholesaleApproved: true, wholesaleApprovedAt: new Date() } });
      wholesaleApproved = true;
    }

    // Wholesale, Distributor & Retail applicants get a welcome email right away
    if (application.category === 'Brand & Retail Partners' && application.contactEmail) {
      const firstName = escapeHtml(application.name.split(/\s+/)[0] || application.name);
      sendEmail(
        application.contactEmail,
        'Welcome to The Majorities Wholesale Program',
        `<p>Hi ${firstName},</p>`
          + `<p>Thank you for applying to become a Wholesale, Distributor, or Retail partner with The Majorities. `
          + `We've received your application for <strong>${escapeHtml(application.company)}</strong>.</p>`
          + `<p>Your account now has wholesale access, so you can browse wholesale pricing and place your first order at `
          + `<a href="https://themajorities.com/collections/wholesale">themajorities.com/collections/wholesale</a>.</p>`
          + `<p>Our partnerships team will review your payment and shipping preferences and reach out within 2 business days `
          + `to finalize your terms. If you have questions in the meantime, just reply to this email.</p>`
          + `<p>Welcome aboard,<br>The Majorities Team</p>`,
      ).catch((e) => console.error('Wholesale welcome email failed:', e.message));
    }

    // Creator / Influencer applicants get a welcome email right away
    if (application.category === 'Creator / Influencer Partners' && application.contactEmail) {
      const firstName = escapeHtml(application.name.split(/\s+/)[0] || application.name);
      sendEmail(
        application.contactEmail,
        'Welcome to The Majorities Creator Program',
        `<p>Hi ${firstName},</p>`
          + `<p>Thank you for applying to become a Creator / Influencer partner with The Majorities. `
          + `We've received your application for <strong>${escapeHtml(application.company)}</strong>.</p>`
          + `<p>The Influencer section is now unlocked on your account, so you can head to the Influencers page in The Duma `
          + `to get started.</p>`
          + (discountCode
            ? `<p>Your personal ${influencerAutomation.discountPercent()}% follower discount code is on its way in a separate email `
              + `in the next few minutes. Our partnerships team will also reach out within 2 business days with your creator link. `
              + `If you have questions in the meantime, just reply to this email.</p>`
            : `<p>Our partnerships team will review your application and reach out within 2 business days with your next steps, `
              + `including your creator link and discount code. If you have questions in the meantime, just reply to this email.</p>`)
          + `<p>Welcome aboard,<br>The Majorities Team</p>`,
      ).catch((e) => console.error('Creator welcome email failed:', e.message));
    }

    if (MODERATION_EMAILS.length) {
      const rows = [
        ['Category', application.category], ['Company / name', application.company],
        ['Contact', `${application.name} · ${application.contactEmail} · ${application.phoneNumber}`],
        ['EIN', application.ein || '—'], application.venue
          ? ['Venue', `${application.venue.name} · ${application.venue.address}`]
          : ['Country', `${application.countryOfOrigin} → ${application.operatingCountry}`],
        ['Website', application.website || '—'], ['Social media', application.socialMedia || application.websiteOrSocial || '—'],
        ['Address', application.address || '—'], ['Tier', application.tier],
        ...Object.entries(application.details).filter(([, v]) => v).map(([k, v]) => [k, v]),
        ['Media', media.map((m) => m.url).join('\n') || '—'], ['Submitted by', req.user.email],
      ];
      sendEmail(
        MODERATION_EMAILS.join(','),
        `[Partner] New ${application.category}: ${application.company.slice(0, 60)}`,
        rows.map(([k, v]) => `<p><strong>${escapeHtml(k)}:</strong> ${escapeHtml(v).replace(/\n/g, '<br>')}</p>`).join('')
          + `<p>Full applications: GET /api/admin/partner-applications</p>`,
      ).catch((e) => console.error('Partner application email failed:', e.message));
    }

    res.status(201).json({
      message: "Your partner application has been submitted to The Majority's Duma",
      item: toPublicDumaItem(item.toObject()),
      wholesaleApproved,
      influencerApplied,
    });
  } catch (err) {
    console.error('Partner application error:', err.message);
    res.status(500).json({ error: 'Failed to submit partner application' });
  }
});

// GET /api/wholesale/products — wholesale catalog from Shopify (product type "Wholesale").
// Only users with wholesaleApproved can read it; the Storefront token never leaves the server.
app.get('/api/wholesale/products', authMiddleware, async (req, res) => {
  if (!req.user.wholesaleApproved) {
    return res.status(403).json({ error: 'Wholesale access is granted after you submit a Brand & Retail Partners application.' });
  }
  const shopDomain = process.env.SHOPIFY_STORE_DOMAIN || 'c0bqfe-z2.myshopify.com';
  try {
    const products = await fetchWholesaleProducts({
      domain: shopDomain,
      token: process.env.SHOPIFY_STOREFRONT_TOKEN,
      apiVersion: process.env.SHOPIFY_STOREFRONT_API_VERSION || '2025-07',
    });
    res.json({ products, shopDomain });
  } catch (err) {
    console.error('Wholesale products error:', err.message);
    if (err.code === 'NOT_CONFIGURED') return res.status(503).json({ error: 'The wholesale catalog is not available yet. Please check back soon.' });
    res.status(502).json({ error: 'Could not load wholesale products right now. Please try again.' });
  }
});

// 5. Submit culture video/perspective to Duma
app.post('/api/duma/culture', authMiddleware, async (req, res) => {
  try {
    const { prompt, response, videoUrl, perspective, category, submitterAvatar, location, mediaUrls } = req.body;
    if (rejectIfObjectionable(res, prompt, response, perspective, location)) return;
    const rating = parseRating(req.body.rating);
    if (!rating.ok) return res.status(400).json({ error: RATING_ERROR });
    const isHttp = (v) => typeof v === 'string' && /^https?:\/\/\S+\.\S+/i.test(v.trim());
    if (typeof prompt !== 'string' || prompt.length > 500) return res.status(400).json({ error: 'A prompt of 500 characters or fewer is required' });
    if (response !== undefined && (typeof response !== 'string' || response.length > 10000)) return res.status(400).json({ error: 'Response must be 10,000 characters or fewer' });
    if (mediaUrls !== undefined && (!Array.isArray(mediaUrls) || mediaUrls.length > 6 || !mediaUrls.every(isHttp))) {
      return res.status(400).json({ error: 'mediaUrls must be up to 6 http(s) URLs' });
    }
    if (videoUrl && !isHttp(videoUrl)) return res.status(400).json({ error: 'videoUrl must be an http(s) URL' });
    const rankTitle = getRankTitle(req.user.rank_score || 1);
    // The +100 video bonus only counts for a video this member actually uploaded through /api/media/upload
    const isVideoSubmission = Boolean(videoUrl) &&
      Boolean(await Media.exists({ userId: req.user._id, storageUrl: videoUrl, type: 'video' }));
    // Points are capped at 10 rewarded posts per rolling 24 hours (posting itself is unaffected)
    const recentPosts = await DumaItem.countDocuments({ submitterId: req.user._id, type: 'Culture', createdAt: { $gte: new Date(Date.now() - 24 * 3600 * 1000) } });
    const pointsEligible = recentPosts < 10;

    const item = await DumaItem.create({
      type: 'Culture',
      category: category || 'Culture',
      prompt,
      response,
      videoUrl: videoUrl || null,
      perspective: perspective || response,
      submittedBy: req.user.email,
      submitterRank: rankTitle,
      submitterId: req.user._id,
      submitterProfilePictureUrl: resolveProfilePictureUrl(req.user),
      submitterSocialLinks: req.user.socialLinks || DEFAULT_SOCIAL_LINKS,
      submitterAvatar: submitterAvatar || resolveProfilePictureUrl(req.user),
      location: location || "",
      rating: rating.value,
      submitterDisplayName: req.user.displayName || req.user.email,
      mediaUrls: mediaUrls || [],
      influencer: !!req.user.influencerApplied, // creators' posts also appear in the Influencers tab
    });

    // Award +100 pts for video submissions, +1 pt for text-only
    const pointsToAward = pointsEligible ? (isVideoSubmission ? 100 : 1) : 0;
    if (pointsToAward > 0) await updateRankScore(req.user._id, pointsToAward);

    res.status(201).json({
      message: isVideoSubmission
        ? "Culture video published to the Duma! +100 points awarded."
        : "Perspective shared to the Duma! +1 point awarded.",
      item,
      pointsAwarded: pointsToAward
    });
  } catch (err) {
    console.error('Request failed:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// DELETE /api/duma/:id - Allow users to delete their own Duma posts
app.delete('/api/duma/:id', authMiddleware, async (req, res) => {
  try {
    const item = await DumaItem.findById(req.params.id);
    if (!item) {
      return res.status(404).json({ error: "Post not found" });
    }

    // Anti-tamper check: Ensure the requester owns the post
    if (item.submittedBy !== req.user.email) {
      return res.status(403).json({ error: "Unauthorized to delete this post" });
    }

    await DumaItem.findByIdAndDelete(req.params.id);
    res.json({ success: true, message: "Post deleted successfully" });
  } catch (err) {
    res.status(500).json({ error: "Server error deleting post" });
  }
});

// PUT /api/duma/:id - Allow users to edit their own Duma posts (text, media, recommendation fields)
app.put('/api/duma/:id', authMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ error: "Post not found" });
    }
    const item = await DumaItem.findById(req.params.id);
    if (!item) {
      return res.status(404).json({ error: "Post not found" });
    }

    // Anti-tamper check: Ensure the requester owns the post
    if (item.submittedBy !== req.user.email) {
      return res.status(403).json({ error: "Unauthorized to edit this post" });
    }

    const isHttpUrl = (v) => typeof v === 'string' && /^https?:\/\/\S+\.\S+/i.test(v.trim());
    const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);
    const { prompt, response, location, mediaUrls, name, brand, webLink, reason } = req.body || {};
    if (rejectIfObjectionable(res, prompt, response, location, name, brand, reason)) return;
    const update = {};

    if (item.type === 'Product Recommendation') {
      if (name !== undefined) update.name = text(name, 200);
      if (brand !== undefined) update.brand = text(brand, 200);
      if (reason !== undefined) update.reason = text(reason, 5000);
      if (webLink !== undefined) {
        if (!isHttpUrl(webLink)) return res.status(400).json({ error: 'webLink must be a full http(s) URL' });
        update.webLink = webLink.trim();
      }
      if (update.name === '' || update.brand === '' || update.reason === '') {
        return res.status(400).json({ error: 'name, brand and reason cannot be empty' });
      }
    }
    if (mediaUrls !== undefined) {
      if (!Array.isArray(mediaUrls) || mediaUrls.length > 6 || !mediaUrls.every(isHttpUrl)) {
        return res.status(400).json({ error: 'mediaUrls must be up to 6 http(s) URLs' });
      }
      update.mediaUrls = mediaUrls.map((u) => u.trim());
    }
    if (item.type !== 'Product Recommendation') {
      if (prompt !== undefined) update.prompt = text(prompt, 500);
      if (response !== undefined) {
        update.response = text(response, 10000);
        update.perspective = update.response;
      }
      if (location !== undefined) update.location = text(location, 300);
      // Optional star rating: omit to leave it unchanged, null or '' to clear it
      if (req.body.rating !== undefined) {
        const rating = parseRating(req.body.rating);
        if (!rating.ok) return res.status(400).json({ error: RATING_ERROR });
        update.rating = rating.value;
      }
    }

    if (Object.keys(update).length === 0) {
      return res.status(400).json({ error: 'Nothing to update' });
    }
    update.editedAt = new Date();

    const updated = await DumaItem.findByIdAndUpdate(req.params.id, { $set: update }, { new: true });
    res.json({ success: true, item: updated });
  } catch (err) {
    res.status(500).json({ error: "Server error editing post" });
  }
});

// ========== COMMENTS (text + up to 5 images) ==========
const commentImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5242880, files: 5 },
  fileFilter: (req, file, cb) => {
    // The app labels some photos image/jpg or image/heic — let Cloudinary convert them
    if (/^image\/(jpe?g|png|webp|heic|heif)$/i.test(file.mimetype)) cb(null, true);
    else cb(new Error('Only JPEG, PNG, WebP or HEIC images are allowed'));
  },
});
const parseCommentImages = (req, res, next) => {
  commentImageUpload.array('images', 5)(req, res, (error) => {
    if (!error) return next();
    const message = error.code === 'LIMIT_FILE_SIZE'
      ? 'Each image must be 5 MB or smaller'
      : error.code === 'LIMIT_FILE_COUNT' || error.code === 'LIMIT_UNEXPECTED_FILE'
        ? 'You can attach up to 5 images'
        : error.message || 'Invalid image';
    return res.status(400).json({ error: message });
  });
};

// POST /api/posts/:postId/comments (multipart: text, images[]) — also /api/duma/:postId/comments
const createCommentHandler = async (req, res) => {
  try {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const files = req.files || [];
    if (text.length > 2000) return res.status(400).json({ error: 'Comments must be 2,000 characters or fewer' });
    if (!text && files.length === 0) return res.status(400).json({ error: 'A comment or image is required' });
    if (rejectIfObjectionable(res, text)) return;
    if (!mongoose.Types.ObjectId.isValid(req.params.postId)) return res.status(404).json({ error: 'Post not found' });

    const item = await DumaItem.findById(req.params.postId);
    if (!item || item.hiddenByModeration) return res.status(404).json({ error: 'Post not found' });

    // Blocking stops interaction both ways: no commenting on posts by someone who blocked you, or whom you blocked
    const authorEmail = String(item.submittedBy || '').toLowerCase();
    const me = req.user.email.toLowerCase();
    if ((req.user.blockedEmails || []).map((e) => e.toLowerCase()).includes(authorEmail)) {
      return res.status(403).json({ error: 'You have blocked this user' });
    }
    if (authorEmail && authorEmail !== me) {
      const author = await User.findOne({ email: authorEmail }, 'blockedEmails');
      if ((author?.blockedEmails || []).map((e) => e.toLowerCase()).includes(me)) {
        return res.status(403).json({ error: 'You can’t comment on this post' });
      }
    }

    let imageUrls;
    try {
      imageUrls = await Promise.all(files.map(async (file) => {
        const result = storage.provider === 'r2'
          ? await storage.upload(file.buffer, { mimetype: file.mimetype, folder: 'majority-hair/comments' })
          : await new Promise((resolve, reject) => {
              const stream = cloudinary.uploader.upload_stream(
                { resource_type: 'image', folder: 'majority-hair/comments', transformation: [{ quality: 'auto', fetch_format: 'auto' }] },
                (error, r) => { if (error) reject(error); else resolve(r); },
              );
              stream.end(file.buffer);
            });
        return result.secure_url;
      }));
    } catch (uploadErr) {
      return sendUploadError(res, uploadErr, 'Comment image upload');
    }
    item.comments.push({
      author: req.user.email,
      authorId: req.user._id,
      authorDisplayName: req.user.displayName || '',
      text,
      imageUrls,
      createdAt: new Date(),
    });
    await item.save();
    res.status(201).json({ success: true, comment: item.comments[item.comments.length - 1] });
  } catch (err) {
    console.error('Comment submission failed:', err.message);
    res.status(500).json({ error: 'Failed to post comment' });
  }
};
app.post('/api/posts/:postId/comments', authMiddleware, parseCommentImages, createCommentHandler);
app.post('/api/duma/:postId/comments', authMiddleware, parseCommentImages, createCommentHandler);

// ========== MARKETPLACE ==========
// Used by the web Duma (Economics › Marketplace) and the Sell page.
const MARKETPLACE_BOOST_COST_POINTS = 500;
const MARKETPLACE_BOOST_DURATION_MS = 24 * 60 * 60 * 1000;
const MARKETPLACE_LISTING_POINTS = 50;

const marketplaceImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5242880, files: 1 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(jpe?g|png|webp|heic|heif)$/i.test(file.mimetype)) cb(null, true);
    else cb(new Error('Only JPEG, PNG, WebP or HEIC images are allowed'));
  },
});
const parseMarketplaceImage = (req, res, next) => {
  marketplaceImageUpload.single('image')(req, res, (error) => {
    if (!error) return next();
    const message = error.code === 'LIMIT_FILE_SIZE' ? 'Image must be 5 MB or smaller' : error.message || 'Invalid image';
    return res.status(400).json({ error: message });
  });
};

// GET /api/marketplace — active boosts first (latest boost first), then newest
app.get('/api/marketplace', async (req, res) => {
  try {
    const now = new Date();
    const items = await MarketplaceListing.aggregate([
      { $match: { hiddenByModeration: { $ne: true } } },
      { $addFields: { boostPriority: { $cond: [{ $gt: ['$boostedUntil', now] }, 1, 0] } } },
      { $sort: { boostPriority: -1, boostedUntil: -1, createdAt: -1 } },
      { $project: { boostPriority: 0, userId: 0, reportCount: 0, hiddenByModeration: 0 } },
      { $limit: 500 },
    ]);
    res.json(items);
  } catch (err) {
    console.error('Marketplace feed failed:', err.message);
    res.status(500).json({ error: 'Failed to fetch marketplace listings' });
  }
});

// POST /api/marketplace/list (multipart: title, description, price, category, externalLink, image?)
app.post('/api/marketplace/list', authMiddleware, parseMarketplaceImage, async (req, res) => {
  try {
    const field = (name, max) => (typeof req.body?.[name] === 'string' ? req.body[name].trim().slice(0, max) : '');
    const title = field('title', 200);
    const description = field('description', 5000);
    const category = field('category', 100);
    const externalLink = field('externalLink', 2000);
    const rawPrice = req.body?.price;
    const price = Number(rawPrice);

    if (!title || !description || !category || !externalLink || rawPrice === undefined || rawPrice === '') {
      return res.status(400).json({ error: 'Title, description, price, category, and external link are required' });
    }
    if (!Number.isFinite(price) || price < 0) {
      return res.status(400).json({ error: 'Price must be a valid non-negative number' });
    }
    try {
      const parsed = new URL(externalLink);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('bad protocol');
    } catch {
      return res.status(400).json({ error: 'External link must be a valid http(s) URL' });
    }
    if (rejectIfObjectionable(res, title, description, category)) return;

    let imageUrl = null;
    if (req.file) {
      try {
        imageUrl = storage.provider === 'r2'
          ? (await storage.upload(req.file.buffer, { mimetype: req.file.mimetype, folder: 'majority-hair/marketplace' })).secure_url
          : await new Promise((resolve, reject) => {
              const stream = cloudinary.uploader.upload_stream(
                { resource_type: 'image', folder: 'majority-hair/marketplace', transformation: [{ quality: 'auto', fetch_format: 'auto' }] },
                (error, result) => { if (error) reject(error); else resolve(result.secure_url); },
              );
              stream.end(req.file.buffer);
            });
      } catch (uploadErr) {
        return sendUploadError(res, uploadErr, 'Marketplace image upload');
      }
    }

    const item = await MarketplaceListing.create({
      title,
      description,
      imageUrl,
      price: Math.round(price * 100) / 100,
      category,
      externalLink,
      userId: req.user._id,
      submittedBy: req.user.email,
      submitterDisplayName: req.user.displayName || '',
      submitterRank: getRankTitle(req.user.rank_score || 1),
    });

    await updateRankScore(req.user._id, MARKETPLACE_LISTING_POINTS);
    res.status(201).json({ success: true, item });
  } catch (err) {
    console.error('Marketplace listing failed:', err.message);
    res.status(500).json({ error: 'Failed to create listing' });
  }
});

// POST /api/marketplace/boost { listingId } — pin your own listing for 24 hours for 500 points
app.post('/api/marketplace/boost', authMiddleware, async (req, res) => {
  try {
    const listingId = req.body?.listingId || req.body?.id;
    if (!listingId || !mongoose.isValidObjectId(listingId)) {
      return res.status(400).json({ error: 'A valid listingId is required' });
    }
    const listing = await MarketplaceListing.findById(listingId);
    if (!listing || listing.hiddenByModeration) return res.status(404).json({ error: 'Listing not found' });
    if (String(listing.userId) !== String(req.user._id)) {
      return res.status(403).json({ error: 'You can only boost your own listings' });
    }
    if (listing.boostedUntil && listing.boostedUntil > new Date()) {
      return res.status(409).json({ error: 'This listing is already boosted', boostedUntil: listing.boostedUntil });
    }

    // Deduct atomically; fails when the balance is too low
    const debitedUser = await User.findOneAndUpdate(
      { _id: req.user._id, rank_score: { $gte: MARKETPLACE_BOOST_COST_POINTS } },
      { $inc: { rank_score: -MARKETPLACE_BOOST_COST_POINTS } },
      { new: true },
    );
    if (!debitedUser) {
      return res.status(402).json({ error: `Insufficient points. Boosting costs ${MARKETPLACE_BOOST_COST_POINTS} points.`, balance: req.user.rank_score || 1 });
    }
    await User.updateOne({ _id: req.user._id }, { $set: { rank_title: getRankTitle(debitedUser.rank_score) } });

    listing.boostedUntil = new Date(Date.now() + MARKETPLACE_BOOST_DURATION_MS);
    await listing.save();
    res.json({ success: true, boostedUntil: listing.boostedUntil, balance: debitedUser.rank_score, item: listing });
  } catch (err) {
    console.error('Marketplace boost failed:', err.message);
    res.status(500).json({ error: 'Failed to boost listing' });
  }
});

// GET /api/posts/:postId/comments — visible comments (hides removed ones and ones from people you blocked)
app.get('/api/posts/:postId/comments', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.postId)) return res.status(404).json({ error: 'Post not found' });
    const item = await DumaItem.findById(req.params.postId, 'comments hiddenByModeration');
    if (!item || item.hiddenByModeration) return res.status(404).json({ error: 'Post not found' });
    const blocked = await getViewerBlocked(req);
    res.json({
      comments: item.comments.filter((c) => !c.hiddenByModeration && !blocked.has(String(c.author || '').toLowerCase())),
    });
  } catch (err) {
    res.status(500).json({ error: 'Could not load comments' });
  }
});

// DELETE /api/posts/:postId/comments/:commentId — the comment's author or the post's author
app.delete('/api/posts/:postId/comments/:commentId', authMiddleware, async (req, res) => {
  try {
    const { postId, commentId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(postId) || !mongoose.Types.ObjectId.isValid(commentId)) {
      return res.status(404).json({ error: 'Comment not found' });
    }
    const item = await DumaItem.findById(postId);
    const comment = item?.comments.id(commentId);
    if (!comment) return res.status(404).json({ error: 'Comment not found' });
    const me = req.user.email.toLowerCase();
    if (String(comment.author || '').toLowerCase() !== me && String(item.submittedBy || '').toLowerCase() !== me) {
      return res.status(403).json({ error: 'Unauthorized to delete this comment' });
    }
    comment.deleteOne();
    await item.save();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Could not delete comment' });
  }
});

// GET user rank info
app.get('/api/rank', authMiddleware, async (req, res) => {
  const user = req.user;
  res.json({
    rank_score: user.rank_score || 1,
    rank_title: getRankTitle(user.rank_score || 1),
    isPolitburoOrHigher: isPolitburoOrHigher(user.rank_score || 1)
  });
});

// ========== PLACES ==========

// GET /api/places/nearby?lat=..&lng=.. - Nearest named place for location tagging (mobile auto-location).
// Logged-in only, so the Google Places key can't be used by anyone off the street.
app.get('/api/places/nearby', authMiddleware, async (req, res) => {
  const lat = parseCoordinate(req.query.lat, 90);
  const lng = parseCoordinate(req.query.lng, 180);
  if (lat === null || lng === null) {
    return res.status(400).json({ error: 'Valid lat and lng are required' });
  }
  if (!isPlacesConfigured()) {
    return res.status(503).json({ error: 'Place lookup is not configured' });
  }
  try {
    const place = await findNearestPlace(lat, lng);
    res.json({ place });
  } catch (err) {
    console.error('Places nearby lookup failed:', err.response?.data?.error?.message || err.message);
    res.status(502).json({ error: 'Place lookup failed' });
  }
});

// ========== PROFILE ENDPOINTS ==========

// GET /api/profile - Fetch user profile with perspectives and social links
app.get('/api/profile', authMiddleware, async (req, res) => {
  try {
    const user = req.user;
    res.json({
      email: user.email,
      rank_title: getRankTitle(user.rank_score || 1),
      rank_score: user.rank_score || 1,
      perspective: user.perspective || {
        box1: { content: "", mediaUrls: [], videoUrl: null },
        box2: { content: "", mediaUrls: [], videoUrl: null },
        box3: { content: "", mediaUrls: [], videoUrl: null },
        box4: { content: "", mediaUrls: [], videoUrl: null }
      },
      socialLinks: user.socialLinks || DEFAULT_SOCIAL_LINKS,
      avatarUrl: user.avatarUrl || null,
      profilePictureUrl: resolveProfilePictureUrl(user),
      _id: user._id,
      currentFormula:     user.currentFormula     || [],
      subscriptionStatus: user.subscriptionStatus || null,
      subscriptionPlan:   user.subscriptionPlan   || null,
      shipmentCount:      user.shipmentCount       ?? INITIAL_SHIPMENT_COUNT,
      shippingAddress:    user.shippingAddress     || null,
      systemSettings:     user.systemSettings      || { adsEnabled: false },
      displayName: user.displayName || "",
      location: user.location || "",
      avatarSlots: user.avatarSlots || [null, null, null, null, null, null],
    });
  } catch (err) {
    console.error('Request failed:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// PUT /api/profile - Update user profile perspectives
app.put('/api/profile', authMiddleware, async (req, res) => {
  try {
    const { perspective, socialLinks, avatarUrl, avatar, systemSettings, displayName, location, avatarSlots } = req.body;
    if (rejectIfObjectionable(res, displayName, location,
      ...(perspective ? Object.values(perspective).map((b) => b && b.content) : []))) return;
    const hadAvatarBefore = !!req.user.avatarUrl;
    const updateData = {};
    
    // Update perspective if provided
    if (perspective) {
      updateData.perspective = {
        box1: { ...perspective.box1, updatedAt: new Date() },
        box2: { ...perspective.box2, updatedAt: new Date() },
        box3: { ...perspective.box3, updatedAt: new Date() },
        box4: { ...perspective.box4, updatedAt: new Date() }
      };
    }
    
    // Update social links if provided (atomic $set per field)
    if (socialLinks) {
      if (socialLinks.instagram !== undefined) updateData['socialLinks.instagram'] = socialLinks.instagram;
      if (socialLinks.tiktok !== undefined) updateData['socialLinks.tiktok'] = socialLinks.tiktok;
      if (socialLinks.facebook !== undefined) updateData['socialLinks.facebook'] = socialLinks.facebook;
    }

    // Accept avatarUrl directly in profile update (also accept legacy `avatar` key from older frontend clients)
    const newAvatarUrl = avatarUrl || avatar;
    if (newAvatarUrl && typeof newAvatarUrl === 'string') {
      try {
        const parsed = new URL(newAvatarUrl);
        if (['http:', 'https:'].includes(parsed.protocol)) {
          updateData.avatarUrl = newAvatarUrl;
          updateData.profilePictureUrl = newAvatarUrl;
        }
      } catch (_) { /* ignore invalid URLs */ }
    }
    if (displayName !== undefined) updateData.displayName = displayName;
    if (location !== undefined) updateData.location = location;
    if (avatarSlots !== undefined) updateData.avatarSlots = avatarSlots;
    // Global toggle updates — only the admin account may commit these
    if (systemSettings !== undefined) {
      if (req.user.email !== 'ogwutony@gmail.com') {
        return res.status(403).json({ error: 'Forbidden: only the admin account may update system settings' });
      }
      if (typeof systemSettings.adsEnabled === 'boolean') {
        updateData['systemSettings.adsEnabled'] = systemSettings.adsEnabled;
      }
    }
    
    const user = await User.findByIdAndUpdate(req.user._id, { $set: updateData }, { new: true });
    // Award +25 points the first time a user sets an avatar (server-verified, not client-trusted)
    if (updateData.avatarUrl && !hadAvatarBefore) {
      await updateRankScore(req.user._id, 25);
    }
    res.json({ success: true, message: 'Profile updated successfully', profile: {
      perspective: user.perspective,
      socialLinks: user.socialLinks,
      avatarUrl: user.avatarUrl,
      profilePictureUrl: user.profilePictureUrl,
      systemSettings: user.systemSettings,
      displayName: user.displayName,
      location: user.location,
      avatarSlots: user.avatarSlots,
    }});
  } catch (err) {
    console.error('Request failed:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});
// GET /api/social/status - returns which social platforms the user has connected
app.get('/api/social/status', authMiddleware, async (req, res) => {
    try {
          const user = req.user;
          res.json({
                  instagram: !!(user.socialLinks && user.socialLinks.instagram),
                  tiktok: !!(user.socialLinks && user.socialLinks.tiktok),
                  facebook: !!(user.socialLinks && user.socialLinks.facebook)
          });
    } catch (err) {
          res.status(500).json({ error: 'Server error' });
    }
});

// PUT /api/profile/social-links - Update only social media links
app.put('/api/profile/social-links', authMiddleware, async (req, res) => {
  try {
    const { socialLinks } = req.body;
    
    const updatePayload = {};
    if (socialLinks.instagram !== undefined) updatePayload['socialLinks.instagram'] = socialLinks.instagram;
    if (socialLinks.tiktok !== undefined) updatePayload['socialLinks.tiktok'] = socialLinks.tiktok;
    if (socialLinks.facebook !== undefined) updatePayload['socialLinks.facebook'] = socialLinks.facebook;

    const user = await User.findByIdAndUpdate(
      req.user._id,
      { $set: updatePayload },
      { new: true }
    );
    
    res.json({ success: true, message: 'Social links updated', socialLinks: user.socialLinks });
  } catch (err) {
    console.error('Request failed:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// PUT /api/profile/avatar - Set avatar URL after a successful media upload
app.put('/api/profile/avatar', authMiddleware, async (req, res) => {
  try {
    const { avatarUrl } = req.body;
    if (!avatarUrl || typeof avatarUrl !== 'string') return res.status(400).json({ error: 'avatarUrl is required' });
    // Basic URL validation to prevent storing arbitrary values
    let parsedUrl;
    try { parsedUrl = new URL(avatarUrl); } catch (urlErr) { return res.status(400).json({ error: 'avatarUrl must be a valid URL' }); }
    if (!['https:', 'http:'].includes(parsedUrl.protocol)) return res.status(400).json({ error: 'avatarUrl must use http or https' });
    await User.findByIdAndUpdate(req.user._id, { avatarUrl, profilePictureUrl: avatarUrl });
    res.json({ success: true, avatarUrl });
  } catch (err) {
    console.error('Request failed:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// POST /api/users/upload-avatar - Upload profile picture (JPG/PNG only, 5MB max)
app.post('/api/users/upload-avatar', authMiddleware, (req, res, next) => {
  avatarUpload.single('file')(req, res, (err) => {
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'Image must be under 5MB' });
    }
    if (err) {
      return res.status(400).json({ error: err.message });
    }
    next();
  });
}, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file provided' });
    }

    let cloudinaryResult;
    try {
      cloudinaryResult = await uploadToCloudinary(req.file.buffer, { mimetype: req.file.mimetype, folder: 'majority-hair/avatars' });
    } catch (uploadErr) {
      return sendUploadError(res, uploadErr, 'Avatar upload');
    }
    const profilePictureUrl = cloudinaryResult.secure_url;

    await User.findByIdAndUpdate(req.user._id, { profilePictureUrl, avatarUrl: profilePictureUrl });

    res.json({ success: true, profilePictureUrl });
  } catch (err) {
    console.error('Avatar upload error:', err);
    res.status(500).json({ error: 'Avatar upload failed' });
  }
});

// POST /api/profile/add-points - Add points to user rank score (requires valid Stripe session)
app.post('/api/profile/add-points', authMiddleware, async (req, res) => {
  try {
    const { points, stripeSessionId } = req.body;
    if (!points || typeof points !== 'number') return res.status(400).json({ error: 'points must be a number' });

    // Validate against Stripe to prevent manual score manipulation
    if (!stripeSessionId) {
      return res.status(400).json({ error: 'stripeSessionId is required to add points' });
    }

    try {
      const session = await stripe.checkout.sessions.retrieve(stripeSessionId);
      if (session.payment_status !== 'paid') {
        return res.status(400).json({ error: 'Stripe session has not been paid' });
      }
      // Ensure the session belongs to the authenticated user
      const sessionEmail = session.customer_details?.email?.toLowerCase();
      if (sessionEmail && sessionEmail !== req.user.email.toLowerCase()) {
        return res.status(403).json({ error: 'Stripe session does not match the authenticated user' });
      }
    } catch (stripeErr) {
      console.error('Stripe session validation error:', stripeErr.message);
      return res.status(400).json({ error: 'Invalid or unverifiable Stripe session ID' });
    }

    await updateRankScore(req.user._id, points);
    const user = await User.findById(req.user._id);
    res.json({ success: true, rank_score: user.rank_score, rank_title: getRankTitle(user.rank_score || 1) });
  } catch (err) {
    console.error('Request failed:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// POST /api/profile/save-formula - Save selected product formula to user profile
app.post('/api/profile/save-formula', authMiddleware, async (req, res) => {
  try {
    const { selectedItems } = req.body;

    if (!Array.isArray(selectedItems) || selectedItems.length === 0) {
      return res.status(400).json({ error: 'selectedItems must be a non-empty array' });
    }

    // Expect exactly REQUIRED_FORMULA_PRODUCTS product IDs/names
    if (selectedItems.length !== REQUIRED_FORMULA_PRODUCTS) {
      return res.status(400).json({ error: `selectedItems must contain exactly ${REQUIRED_FORMULA_PRODUCTS} products` });
    }

    // Ensure every item is a plain string (prevents NoSQL injection via array elements)
    if (!selectedItems.every(item => typeof item === 'string' && item.trim().length > 0)) {
      return res.status(400).json({ error: 'Each item in selectedItems must be a non-empty string' });
    }

    const sanitizedItems = selectedItems.map(item => item.trim());

    const user = await User.findByIdAndUpdate(
      req.user._id,
      { currentFormula: sanitizedItems },
      { new: true }
    );

    res.json({ success: true, currentFormula: user.currentFormula });
  } catch (err) {
    console.error('Request failed:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// ========== MEDIA UPLOAD ENDPOINTS ==========

// POST /api/media/upload - Upload media file (photo or video)
app.post('/api/media/upload', authMiddleware, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file provided' });
    }
    
    const { file } = req;
    const isImage = file.mimetype.startsWith('image');
    const isVideo = file.mimetype.startsWith('video');
    
    if (!isImage && !isVideo) {
      return res.status(400).json({ error: 'Only images and videos allowed' });
    }
    
    // File size validation
    if (isImage && file.size > 5242880) { // 5MB
      return res.status(400).json({ error: 'Image must be under 5MB' });
    }
    if (isVideo && file.size > 52428800) { // 50MB
      return res.status(400).json({ error: 'Video must be under 50MB' });
    }

    let cloudinaryResult;
    try {
      cloudinaryResult = await uploadToCloudinary(file.buffer, { mimetype: file.mimetype });
    } catch (uploadErr) {
      return sendUploadError(res, uploadErr, 'Media upload');
    }
    const storageUrl = cloudinaryResult.secure_url;

    const media = await Media.create({
      userId: req.user._id,
      filename: file.originalname,
      originalName: file.originalname,
      mimetype: file.mimetype,
      size: file.size,
      type: isImage ? 'image' : 'video',
      storageUrl,
      uploadedAt: new Date()
    });
    
    // Award points for uploading
    await updateRankScore(req.user._id, 5);
    
    res.json({
      success: true,
      url: media.storageUrl,
      _id: media._id,
      filename: media.filename,
      storageUrl: media.storageUrl,
      type: media.type,
      size: media.size,
      uploadedAt: media.uploadedAt
    });
  } catch (err) {
    console.error("Upload Error:", err);
    res.status(500).json({ error: 'Your upload could not be saved. Please try again.' });
  }
});

// GET /api/media/presigned-url — generate a Cloudinary signed upload token for direct client upload
app.get('/api/media/presigned-url', authMiddleware, (req, res) => {
  if (storage.provider === 'r2') {
    return res.status(501).json({ error: 'Direct uploads are not available. Upload through POST /api/media/upload instead.' });
  }
  const { fileType, contentLength } = req.query;

  const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm', 'video/quicktime'];
  if (!fileType || !ALLOWED_TYPES.includes(fileType)) {
    return res.status(400).json({ error: 'Invalid or missing fileType' });
  }

  const maxSize = fileType.startsWith('video') ? 52428800 : 5242880;
  if (contentLength && parseInt(contentLength) > maxSize) {
    return res.status(400).json({ error: 'File too large' });
  }

  const timestamp = Math.round(Date.now() / 1000);
  const publicId = `user_media/${req.user._id}/${crypto.randomUUID()}`;
  const resourceType = fileType.startsWith('video') ? 'video' : 'image';

  const paramsToSign = `public_id=${publicId}&timestamp=${timestamp}`;
  const signature = crypto
    .createHash('sha1')
    .update(paramsToSign + process.env.CLOUDINARY_API_SECRET)
    .digest('hex');

  res.json({
    uploadUrl: `https://api.cloudinary.com/v1_1/${process.env.CLOUDINARY_CLOUD_NAME}/${resourceType}/upload`,
    fields: {
      api_key: process.env.CLOUDINARY_API_KEY,
      timestamp,
      public_id: publicId,
      signature,
    },
    publicId,
  });
});

// POST /api/media/confirm — client calls this after a direct Cloudinary upload succeeds
app.post('/api/media/confirm', authMiddleware, async (req, res) => {
  try {
    const { publicId, storageUrl, fileType, size } = req.body;
    if (!publicId || !storageUrl) {
      return res.status(400).json({ error: 'publicId and storageUrl are required' });
    }

    // Verify the asset actually exists on Cloudinary before trusting it
    const resourceType = fileType?.startsWith('video') ? 'video' : 'image';
    let cloudinaryAsset;
    try {
      cloudinaryAsset = await cloudinary.api.resource(publicId, { resource_type: resourceType });
    } catch (e) {
      const httpCode = Number(e?.http_code || e?.error?.http_code) || 0;
      if (httpCode === 404) return res.status(400).json({ error: 'Could not verify asset on Cloudinary' });
      return sendUploadError(res, e, 'Media confirm');
    }

    const media = await Media.create({
      userId: req.user._id,
      filename: publicId.split('/').pop(),
      originalName: publicId.split('/').pop(),
      mimetype: fileType,
      size: cloudinaryAsset.bytes || size,
      type: resourceType,
      storageUrl: cloudinaryAsset.secure_url,
      uploadedAt: new Date(),
    });

    await updateRankScore(req.user._id, 5);
    res.json({ success: true, media });
  } catch (err) {
    console.error('Request failed:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// DELETE /api/media/{mediaId} - Delete media file
app.delete('/api/media/:mediaId', authMiddleware, async (req, res) => {
  try {
    const media = await Media.findById(req.params.mediaId);
    if (!media) {
      return res.status(404).json({ error: 'Media not found' });
    }
    
    // Verify user owns the media
    if (media.userId.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: 'Unauthorized' });
    }
    
    // TODO: Delete from S3/Cloudinary
    await Media.deleteOne({ _id: req.params.mediaId });
    
    res.json({ success: true, message: 'Media deleted' });
  } catch (err) {
    console.error('Request failed:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// ========== PREMIUM PARTNER ENDPOINTS ==========
// All routes below require authentication AND ≥ PARTNER_PREMIUM_MIN rank points.

// GET /api/partner/premium/status — check whether the authenticated user has Partner Premium access
app.get('/api/partner/premium/status', requireBearerAuthorizationHeader, authMiddleware, requirePartnerPremium, (req, res) => {
  res.json({
    access: true,
    rank_score: req.user.rank_score,
    rank_title: getRankTitle(req.user.rank_score || 1),
    message: 'You have Partner Premium access.'
  });
});

// ========== MESSAGING ==========

// GET /api/messages/inbox - list conversation threads for the authenticated user
app.get('/api/messages/inbox', authMiddleware, async (req, res) => {
  try {
    const userId = req.user._id;
    const conversations = await Conversation.find({ participants: userId })
      .sort({ lastMessageAt: -1 })
      .populate('participants', 'displayName email avatarUrl profilePictureUrl');

    const threads = await Promise.all(conversations.map(async (conv) => {
      const otherUser = conv.participants.find(p => String(p._id) !== String(userId));
      const unreadCount = await Message.countDocuments({
        conversationId: conv._id,
        senderId: { $ne: userId },
        readBy: { $ne: userId }
      });

      return {
        id: conv._id,
        otherUserId: otherUser ? otherUser._id : null,
        otherUserName: otherUser ? (otherUser.displayName || otherUser.email) : '',
        otherUserAvatar: otherUser ? (otherUser.avatarUrl || otherUser.profilePictureUrl || null) : null,
        lastMessage: conv.lastMessage || '',
        lastMessageAt: conv.lastMessageAt,
        unreadCount
      };
    }));

    res.json(threads);
  } catch (err) {
    console.error('Request failed:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// Resolve a message-thread target (email or user id) to a User document
const resolveThreadUser = async (target) => {
  const value = String(target || '').trim().toLowerCase();
  if (!value) return null;
  if (mongoose.isValidObjectId(value)) {
    const byId = await User.findById(value);
    if (byId) return byId;
  }
  return User.findOne({ email: value });
};

// GET /api/messages/thread?with=<email or userId> - message history with one other user
app.get('/api/messages/thread', authMiddleware, async (req, res) => {
  try {
    const other = await resolveThreadUser(req.query.with);
    if (!other) return res.status(404).json({ error: 'User not found' });

    const conversation = await Conversation.findOne({
      participants: { $all: [req.user._id, other._id], $size: 2 },
    });
    if (!conversation) return res.json([]);

    const messages = await Message.find({ conversationId: conversation._id })
      .sort({ createdAt: 1 })
      .populate('senderId', 'email');

    res.json(
      messages.map((m) => ({
        id: String(m._id),
        fromUserEmail: m.senderId.email,
        toUserEmail: String(m.senderId._id) === String(req.user._id) ? other.email : req.user.email,
        text: m.text,
        createdAt: m.createdAt,
      })),
    );
  } catch (err) {
    console.error('Request failed:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// POST /api/messages  { toUserId, text } - send a direct message, creating the conversation if needed
app.post('/api/messages', authMiddleware, async (req, res) => {
  try {
    const trimmed = String(req.body?.text || '').trim();
    if (!trimmed) return res.status(400).json({ error: 'text is required' });
    if (rejectIfObjectionable(res, trimmed)) return;

    const other = await resolveThreadUser(req.body?.toUserId);
    if (!other) return res.status(404).json({ error: 'Recipient not found' });
    if (String(other._id) === String(req.user._id)) {
      return res.status(400).json({ error: 'Cannot message yourself' });
    }

    // App Store Guideline 1.2: a block must stop new messages in both directions
    const viewerBlocked = (req.user.blockedEmails || []).map((e) => e.toLowerCase());
    const otherBlocked = (other.blockedEmails || []).map((e) => e.toLowerCase());
    if (viewerBlocked.includes(other.email.toLowerCase())) {
      return res.status(403).json({ error: 'You have blocked this user' });
    }
    if (otherBlocked.includes(req.user.email.toLowerCase())) {
      return res.status(403).json({ error: 'This user is not accepting messages from you' });
    }

    let conversation = await Conversation.findOne({
      participants: { $all: [req.user._id, other._id], $size: 2 },
    });
    if (!conversation) {
      conversation = await Conversation.create({ participants: [req.user._id, other._id] });
    }

    const message = await Message.create({
      conversationId: conversation._id,
      senderId: req.user._id,
      text: trimmed,
      readBy: [req.user._id],
    });

    conversation.lastMessage = trimmed;
    conversation.lastMessageAt = message.createdAt;
    await conversation.save();

    res.status(201).json({
      id: String(message._id),
      fromUserEmail: req.user.email,
      toUserEmail: other.email,
      text: message.text,
      createdAt: message.createdAt,
    });
  } catch (err) {
    console.error('Request failed:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// ========== PUBLIC USER PROFILES ==========

// GET /api/users/:id - public profile lookup by user id
app.get('/api/users/:id', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ error: 'User not found' });
    }

    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    res.json({
      id: user._id,
      displayName: user.displayName || '',
      avatarUrl: user.avatarUrl || user.profilePictureUrl || null,
      rank: getRankTitle(user.rank_score || 1),
      followers: [],
      following: [],
      perspective: user.perspective || {
        box1: { content: "", mediaUrls: [], videoUrl: null },
        box2: { content: "", mediaUrls: [], videoUrl: null },
        box3: { content: "", mediaUrls: [], videoUrl: null },
        box4: { content: "", mediaUrls: [], videoUrl: null }
      }
    });
  } catch (err) {
    console.error('Request failed:', err.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// ========== LEADERBOARD ==========
app.get('/api/leaderboard', async (req, res) => {
  try {
    const users = await User.find({}, 'email displayName rank_score rank_title')
      .sort({ rank_score: -1 })
      .limit(50)
      .lean();
    res.json(users.map(({ email, ...u }) => ({
      ...u,
      // Masked so existing clients that print `email` don't break, without exposing the address
      email: maskEmail(email),
      displayName: u.displayName || '',
      rank_title: getRankTitle(u.rank_score || 1),
    })));
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch leaderboard' });
  }
});


// ========== SOCIAL SHARE ROUTES ==========

// --- FACEBOOK / INSTAGRAM OAUTH ---

// OAuth redirects from the browser can't carry an Authorization header, so the client
// first POSTs here (authenticated) to get a provider URL containing a short-lived signed
// `state` that identifies the user in the callback and protects against CSRF.
const signSocialState = (userId, platform) =>
  jwt.sign({ userId: String(userId), purpose: 'social-connect', platform }, JWT_SECRET, { expiresIn: '10m' });

const userIdFromSocialState = (state, platform) => {
  try {
    const d = jwt.verify(String(state || ''), JWT_SECRET);
    return d.purpose === 'social-connect' && d.platform === platform ? d.userId : null;
  } catch (_) { return null; }
};

const FACEBOOK_SCOPES = 'email,public_profile,pages_show_list,pages_manage_posts,instagram_basic,instagram_content_publish';
const TIKTOK_SCOPES = 'user.info.basic,video.upload,video.publish';

// POST /api/auth/social/:platform/connect — returns { url } to send the user to (platform: facebook | tiktok)
app.post('/api/auth/social/:platform/connect', authMiddleware, (req, res) => {
  const { platform } = req.params;
  const backend = process.env.BACKEND_URL || 'https://hair-backend-orpin.vercel.app';
  const state = signSocialState(req.user._id, platform);
  if (platform === 'facebook') {
    const redirectUri = encodeURIComponent(backend + '/api/auth/facebook/callback');
    return res.json({ url: `https://www.facebook.com/v19.0/dialog/oauth?client_id=${encodeURIComponent(process.env.META_APP_ID || '')}&redirect_uri=${redirectUri}&scope=${FACEBOOK_SCOPES}&response_type=code&state=${encodeURIComponent(state)}` });
  }
  if (platform === 'tiktok') {
    const redirectUri = encodeURIComponent(backend + '/api/auth/tiktok/callback');
    return res.json({ url: `https://www.tiktok.com/v2/auth/authorize/?client_key=${encodeURIComponent(process.env.TIKTOK_CLIENT_KEY || '')}&response_type=code&scope=${encodeURIComponent(TIKTOK_SCOPES)}&redirect_uri=${redirectUri}&state=${encodeURIComponent(state)}` });
  }
  res.status(400).json({ error: 'platform must be facebook or tiktok' });
});

// GET /api/auth/facebook/callback — exchange code for long-lived token & save
app.get('/api/auth/facebook/callback', async (req, res) => {
  try {
    const { code, state } = req.query;
    const userId = userIdFromSocialState(state, 'facebook');
    if (!userId) return res.status(401).json({ error: 'Invalid or expired state. Please retry connecting.' });
    if (!code) return res.status(400).json({ error: 'No code returned from Facebook' });

    const { META_APP_ID, META_APP_SECRET, FRONTEND_URL } = process.env;
    const redirectUri = (process.env.BACKEND_URL || 'https://hair-backend-orpin.vercel.app') + '/api/auth/facebook/callback';

    // Exchange code for short-lived token
    const tokenRes = await axios.get('https://graph.facebook.com/v19.0/oauth/access_token', {
      params: { client_id: META_APP_ID, client_secret: META_APP_SECRET, redirect_uri: redirectUri, code }
    });
    const shortToken = tokenRes.data.access_token;

    // Exchange for long-lived token (60 days)
    const longRes = await axios.get('https://graph.facebook.com/v19.0/oauth/access_token', {
      params: { grant_type: 'fb_exchange_token', client_id: META_APP_ID, client_secret: META_APP_SECRET, fb_exchange_token: shortToken }
    });
    const longToken = longRes.data.access_token;
    const expiresIn = longRes.data.expires_in || 5184000; // default 60 days

    // Get connected Facebook Page (needed for pages_manage_posts)
    let pageOrUserId = null;
    let instagramBusinessAccountId = null;
    let instagramToken = longToken;
    try {
      const pagesRes = await axios.get('https://graph.facebook.com/v19.0/me/accounts', {
        params: { access_token: longToken }
      });
      const firstPage = pagesRes.data.data && pagesRes.data.data[0];
      if (firstPage) {
        pageOrUserId = firstPage.id;
        // Try to get linked Instagram Business Account
        const igRes = await axios.get(`https://graph.facebook.com/v19.0/${firstPage.id}`, {
          params: { fields: 'instagram_business_account', access_token: firstPage.access_token }
        });
        if (igRes.data.instagram_business_account) {
          instagramBusinessAccountId = igRes.data.instagram_business_account.id;
          instagramToken = firstPage.access_token;
        }
      }
    } catch (pagesErr) {
      console.warn('Could not fetch Facebook pages:', pagesErr.message);
    }

    const expiresAt = new Date(Date.now() + expiresIn * 1000);

    await User.findByIdAndUpdate(userId, {
      'socialTokens.facebook.accessToken': longToken,
      'socialTokens.facebook.expiresAt': expiresAt,
      'socialTokens.facebook.pageOrUserId': pageOrUserId,
      'socialTokens.instagram.accessToken': instagramToken,
      'socialTokens.instagram.expiresAt': expiresAt,
      'socialTokens.instagram.instagramBusinessAccountId': instagramBusinessAccountId,
    });

    res.redirect((FRONTEND_URL || 'https://www.majorityhairsolutions.com') + '?social=connected&platform=facebook');
  } catch (err) {
    console.error('Facebook OAuth error:', err.message);
    res.redirect((process.env.FRONTEND_URL || 'https://www.majorityhairsolutions.com') + '?social=error&platform=facebook');
  }
});

// --- TIKTOK OAUTH ---

// GET /api/auth/tiktok/callback — exchange code for tokens & save
app.get('/api/auth/tiktok/callback', async (req, res) => {
  try {
    const { code, state } = req.query;
    const userId = userIdFromSocialState(state, 'tiktok');
    if (!userId) return res.status(401).json({ error: 'Invalid or expired state. Please retry connecting.' });
    if (!code) return res.status(400).json({ error: 'No code returned from TikTok' });

    const { TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET, BACKEND_URL, FRONTEND_URL } = process.env;
    const redirectUri = (BACKEND_URL || 'https://hair-backend-orpin.vercel.app') + '/api/auth/tiktok/callback';

    const tokenRes = await axios.post('https://open.tiktokapis.com/v2/oauth/token/', {
      client_key: TIKTOK_CLIENT_KEY,
      client_secret: TIKTOK_CLIENT_SECRET,
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri
    }, { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });

    const { access_token, refresh_token, expires_in, open_id } = tokenRes.data;
    const expiresAt = new Date(Date.now() + (expires_in || 86400) * 1000);

    await User.findByIdAndUpdate(userId, {
      'socialTokens.tiktok.accessToken': access_token,
      'socialTokens.tiktok.refreshToken': refresh_token,
      'socialTokens.tiktok.expiresAt': expiresAt,
      'socialTokens.tiktok.openId': open_id,
    });

    res.redirect((FRONTEND_URL || 'https://www.majorityhairsolutions.com') + '?social=connected&platform=tiktok');
  } catch (err) {
    console.error('TikTok OAuth error:', err.message);
    res.redirect((process.env.FRONTEND_URL || 'https://www.majorityhairsolutions.com') + '?social=error&platform=tiktok');
  }
});

// GET /api/auth/social-status — return which platforms user has connected
app.get('/api/auth/social-status', authMiddleware, async (req, res) => {
  const tokens = req.user.socialTokens || {};
  const now = new Date();
  res.json({
    facebook: !!(tokens.facebook && tokens.facebook.accessToken && (!tokens.facebook.expiresAt || new Date(tokens.facebook.expiresAt) > now)),
    instagram: !!(tokens.instagram && tokens.instagram.accessToken && tokens.instagram.instagramBusinessAccountId && (!tokens.instagram.expiresAt || new Date(tokens.instagram.expiresAt) > now)),
    tiktok: !!(tokens.tiktok && tokens.tiktok.accessToken && (!tokens.tiktok.expiresAt || new Date(tokens.tiktok.expiresAt) > now)),
  });
});

// POST /api/profile/share — publish a video to connected social platforms
// Body: { videoUrl?: string, imageUrl?: string (absolute public URLs), platforms: ['instagram','tiktok','facebook'], caption: string }
// Provide videoUrl (all platforms) or imageUrl (instagram/facebook only). Tokens are read server-side from the user's account.
app.post('/api/profile/share', authMiddleware, async (req, res) => {
  const { videoUrl, imageUrl, platforms, caption } = req.body;

  if ((!videoUrl && !imageUrl) || !platforms || !Array.isArray(platforms) || platforms.length === 0) {
    return res.status(400).json({ error: 'videoUrl or imageUrl, and platforms[] are required' });
  }

  // Validate media URLs are absolute http(s) URLs (must be Cloudinary or public CDN)
  for (const [name, value] of [['videoUrl', videoUrl], ['imageUrl', imageUrl]]) {
    if (!value) continue;
    let parsedUrl;
    try { parsedUrl = new URL(value); } catch (_) { return res.status(400).json({ error: `${name} must be a valid absolute URL` }); }
    if (!['https:', 'http:'].includes(parsedUrl.protocol)) {
      return res.status(400).json({ error: `${name} must use http or https` });
    }
  }

  const tokens = req.user.socialTokens || {};
  const now = new Date();
  const results = {};

  // --- INSTAGRAM ---
  if (platforms.includes('instagram')) {
    const ig = tokens.instagram || {};
    if (!ig.accessToken || !ig.instagramBusinessAccountId) {
      results.instagram = { success: false, error: 'Instagram not connected. Connect your account from your profile.' };
    } else if (ig.expiresAt && new Date(ig.expiresAt) <= now) {
      results.instagram = { success: false, error: 'Instagram token expired. Please reconnect.' };
    } else {
      try {
        // Step 1: Create media container
        const containerBody = videoUrl
          ? { video_url: videoUrl, caption: caption || '', media_type: 'REELS', share_to_feed: true, access_token: ig.accessToken }
          : { image_url: imageUrl, caption: caption || '', access_token: ig.accessToken };
        const containerRes = await axios.post(
          `https://graph.facebook.com/v19.0/${ig.instagramBusinessAccountId}/media`,
          containerBody
        );
        const containerId = containerRes.data.id;

        // Step 2: Poll for container status (up to 60s)
        let status = 'IN_PROGRESS';
        for (let i = 0; i < 12 && status === 'IN_PROGRESS'; i++) {
          await new Promise(r => setTimeout(r, 5000));
          const statusRes = await axios.get(`https://graph.facebook.com/v19.0/${containerId}`, {
            params: { fields: 'status_code', access_token: ig.accessToken }
          });
          status = statusRes.data.status_code;
        }

        if (status !== 'FINISHED') {
          results.instagram = { success: false, error: `Container not ready: ${status}` };
        } else {
          // Step 3: Publish
          const publishRes = await axios.post(
            `https://graph.facebook.com/v19.0/${ig.instagramBusinessAccountId}/media_publish`,
            { creation_id: containerId, access_token: ig.accessToken }
          );
          results.instagram = { success: true, mediaId: publishRes.data.id };
        }
      } catch (err) {
        results.instagram = { success: false, error: err.response?.data?.error?.message || err.message };
      }
    }
  }

  // --- TIKTOK ---
  if (platforms.includes('tiktok')) {
    const tt = tokens.tiktok || {};
    if (!videoUrl) {
      results.tiktok = { success: false, error: 'TikTok requires a videoUrl.' };
    } else if (!tt.accessToken || !tt.openId) {
      results.tiktok = { success: false, error: 'TikTok not connected. Connect your account from your profile.' };
    } else if (tt.expiresAt && new Date(tt.expiresAt) <= now) {
      results.tiktok = { success: false, error: 'TikTok token expired. Please reconnect.' };
    } else {
      try {
        // TikTok Video Upload: initialize upload
        const initRes = await axios.post(
          'https://open.tiktokapis.com/v2/post/publish/video/init/',
          {
            post_info: { title: caption || 'Check out this video!', privacy_level: 'PUBLIC_TO_EVERYONE', disable_duet: false, disable_stitch: false, disable_comment: false },
            source_info: { source: 'PULL_FROM_URL', video_url: videoUrl }
          },
          { headers: { 'Authorization': `Bearer ${tt.accessToken}`, 'Content-Type': 'application/json; charset=UTF-8' } }
        );
        results.tiktok = { success: true, publishId: initRes.data.data?.publish_id };
      } catch (err) {
        results.tiktok = { success: false, error: err.response?.data?.error?.message || err.message };
      }
    }
  }

  // --- FACEBOOK PAGE ---
  if (platforms.includes('facebook')) {
    const fb = tokens.facebook || {};
    if (!fb.accessToken || !fb.pageOrUserId) {
      results.facebook = { success: false, error: 'Facebook not connected. Connect your account from your profile.' };
    } else if (fb.expiresAt && new Date(fb.expiresAt) <= now) {
      results.facebook = { success: false, error: 'Facebook token expired. Please reconnect.' };
    } else {
      try {
        const fbRes = videoUrl
          ? await axios.post(
              `https://graph.facebook.com/v19.0/${fb.pageOrUserId}/videos`,
              { file_url: videoUrl, description: caption || '', published: true, access_token: fb.accessToken }
            )
          : await axios.post(
              `https://graph.facebook.com/v19.0/${fb.pageOrUserId}/photos`,
              { url: imageUrl, caption: caption || '', published: true, access_token: fb.accessToken }
            );
        results.facebook = { success: true, videoId: fbRes.data.id };
      } catch (err) {
        results.facebook = { success: false, error: err.response?.data?.error?.message || err.message };
      }
    }
  }

  const anySuccess = Object.values(results).some(r => r.success);
  res.status(anySuccess ? 200 : 422).json({ results });
});

// ═══════════════════════════════════════════════════════════════════════════
// APP STORE REVIEW REQUIREMENTS
//   • Sign in with Apple            (Guideline 4.8)
//   • In-app account deletion       (Guideline 5.1.1(v))
//   • Report / block / Terms (EULA) (Guideline 1.2 — user-generated content)
// ═══════════════════════════════════════════════════════════════════════════

const APPLE_AUDIENCES = (process.env.APPLE_BUNDLE_IDS || 'com.themajorities.app')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
let appleKeysCache = { keys: [], fetchedAt: 0 };

const getApplePublicKeyPem = async (kid) => {
  const stale = Date.now() - appleKeysCache.fetchedAt > 6 * 3600 * 1000;
  if (stale || !appleKeysCache.keys.some((k) => k.kid === kid)) {
    const { data } = await axios.get('https://appleid.apple.com/auth/keys', { timeout: 10000 });
    appleKeysCache = { keys: Array.isArray(data?.keys) ? data.keys : [], fetchedAt: Date.now() };
  }
  const jwk = appleKeysCache.keys.find((k) => k.kid === kid);
  if (!jwk) throw new Error('Apple signing key not found');
  return crypto.createPublicKey({ key: jwk, format: 'jwk' }).export({ type: 'spki', format: 'pem' });
};

const verifyAppleIdentityToken = async (identityToken) => {
  const decoded = jwt.decode(identityToken, { complete: true });
  if (!decoded?.header?.kid) throw new Error('Malformed Apple identity token');
  const pem = await getApplePublicKeyPem(decoded.header.kid);
  return jwt.verify(identityToken, pem, {
    algorithms: ['RS256'],
    issuer: 'https://appleid.apple.com',
    audience: APPLE_AUDIENCES,
  });
};

// POST /api/auth/apple/mobile — Sign in with Apple from the iOS app
app.post('/api/auth/apple/mobile', async (req, res) => {
  try {
    const { identityToken, fullName } = req.body || {};
    if (!identityToken) return res.status(400).json({ error: 'identityToken is required' });

    let payload;
    try {
      payload = await verifyAppleIdentityToken(identityToken);
    } catch (err) {
      console.warn('Apple token verification failed:', err.message);
      return res.status(401).json({ error: 'Apple sign in could not be verified. Please try again.' });
    }

    const appleId = payload.sub;
    // Only trust the email inside Apple's signed token (may be a private relay address).
    const tokenEmail = typeof payload.email === 'string' ? payload.email.toLowerCase().trim() : '';

    let user = await User.findOne({ appleId });
    if (!user && tokenEmail) {
      user = await User.findOne({ email: tokenEmail });
      if (user) {
        user.appleId = appleId;
        await user.save();
      }
    }
    if (!user) {
      const randomPassword = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
      const displayName = [fullName?.givenName, fullName?.familyName]
        .filter((part) => typeof part === 'string' && part.trim())
        .join(' ')
        .trim();
      user = await User.create({
        email: tokenEmail || `apple_${appleId}@users.themajorities.com`,
        password: randomPassword,
        appleId,
        displayName,
        rank_title: 'Comrade',
        rank_score: 1,
      });
    }
    if (user.banned) return res.status(403).json({ error: BANNED_MESSAGE, banned: true });

    linkUserToShopify(user);
    const token = generateToken(user._id, true);
    res.json({
      email: user.email,
      token,
      rank_title: getRankTitle(user.rank_score || 1),
      rank_score: user.rank_score || 1,
      _id: user._id,
    });
  } catch (err) {
    console.error('Apple sign in error:', err);
    res.status(500).json({ error: 'Apple sign in failed. Please try again.' });
  }
});

// DELETE /api/account (and /api/user/account, used by the current app build)
// Permanently deletes the signed-in user and their content.
const deleteAccountHandler = async (req, res) => {
  try {
    const user = req.user;
    const email = user.email;

    await Promise.all([
      DumaItem.deleteMany({ $or: [{ submittedBy: email }, { submitterId: user._id }] }),
      Vote.deleteMany({ userId: user._id }),
      Media.deleteMany({ userId: user._id }),
      Message.deleteMany({ senderId: user._id }),
      Conversation.deleteMany({ participants: user._id }),
      Report.deleteMany({ reporterId: user._id }),
      User.updateMany({ blockedEmails: email }, { $pull: { blockedEmails: email } }),
    ]);
    await User.deleteOne({ _id: user._id });

    res.clearCookie('token', { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'Strict' });
    console.log(`🗑️ Account deleted: ${user._id}`);
    res.json({ success: true, message: 'Your account and data have been deleted.' });
  } catch (err) {
    console.error('Account deletion error:', err);
    res.status(500).json({ error: 'Account deletion failed. Please try again.' });
  }
};
app.delete('/api/account', authMiddleware, deleteAccountHandler);
app.delete('/api/user/account', authMiddleware, deleteAccountHandler);

// Resolve a block/report target (email or user id) to a lower-case email when possible
const resolveUserEmail = async (target) => {
  const value = String(target || '').trim().toLowerCase();
  if (!value) return '';
  if (value.includes('@')) return value;
  if (mongoose.isValidObjectId(value)) {
    const found = await User.findById(value, 'email');
    if (found?.email) return found.email.toLowerCase();
  }
  return value;
};

// Optional auth: returns the viewer's blocked list without rejecting guests
const getViewerBlocked = async (req) => {
  try {
    let token = req.cookies?.token;
    const authHeader = req.headers.authorization;
    if (!token && authHeader?.startsWith('Bearer ')) token = authHeader.split(' ')[1];
    if (!token) return new Set();
    const decoded = jwt.verify(token, JWT_SECRET);
    const viewer = await User.findById(decoded.userId, 'blockedEmails');
    return new Set((viewer?.blockedEmails || []).map((e) => String(e).toLowerCase()));
  } catch {
    return new Set();
  }
};

// GET /api/users/blocked
app.get('/api/users/blocked', authMiddleware, async (req, res) => {
  res.json({ blocked: req.user.blockedEmails || [] });
});

// POST /api/users/block  { target: email | userId }
app.post('/api/users/block', authMiddleware, async (req, res) => {
  try {
    const email = await resolveUserEmail(req.body?.target || req.body?.email || req.body?.userId);
    if (!email) return res.status(400).json({ error: 'target is required' });
    if (email === req.user.email.toLowerCase()) return res.status(400).json({ error: 'You cannot block yourself' });
    await User.updateOne({ _id: req.user._id }, { $addToSet: { blockedEmails: email } });
    res.json({ success: true, blocked: email });
  } catch (err) {
    res.status(500).json({ error: 'Could not block user' });
  }
});

// POST /api/users/unblock  { target: email | userId }
app.post('/api/users/unblock', authMiddleware, async (req, res) => {
  try {
    const email = await resolveUserEmail(req.body?.target || req.body?.email || req.body?.userId);
    if (!email) return res.status(400).json({ error: 'target is required' });
    await User.updateOne({ _id: req.user._id }, { $pull: { blockedEmails: email } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Could not unblock user' });
  }
});

const REPORT_AUTOHIDE_THRESHOLD = Number(process.env.REPORT_AUTOHIDE_THRESHOLD || 3);
const MODERATION_EMAILS = (process.env.MODERATION_EMAILS || process.env.ADMIN_EMAILS || process.env.EMAIL_USER || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

// POST /api/report  { contentType, contentId, reportedUser, reason, details }
app.post('/api/report', authMiddleware, async (req, res) => {
  try {
    const { contentType, contentId, reportedUser, reason, details } = req.body || {};
    if (!REPORT_CONTENT_TYPES.includes(contentType)) return res.status(400).json({ error: 'Invalid contentType' });
    if (!reason) return res.status(400).json({ error: 'reason is required' });

    const report = await Report.create({
      reporterId: req.user._id,
      reporterEmail: req.user.email,
      contentType,
      contentId: String(contentId || '').slice(0, 200),
      reportedUser: await resolveUserEmail(reportedUser),
      reason: String(reason).slice(0, 200),
      details: String(details || '').slice(0, 2000),
    });

    // Hide a comment automatically once several different people report it (contentId = comment id)
    if (contentType === 'comment' && mongoose.isValidObjectId(contentId)) {
      const reporters = await Report.distinct('reporterId', { contentType: 'comment', contentId: String(contentId) });
      await DumaItem.updateOne(
        { 'comments._id': contentId },
        {
          $set: {
            'comments.$.reportCount': reporters.length,
            ...(reporters.length >= REPORT_AUTOHIDE_THRESHOLD ? { 'comments.$.hiddenByModeration': true } : {}),
          },
        },
      );
    }

    // Hide marketplace listings automatically once several different people report them
    if (contentType === 'marketplace' && mongoose.isValidObjectId(contentId)) {
      const reporters = await Report.distinct('reporterId', { contentType: 'marketplace', contentId: String(contentId) });
      await MarketplaceListing.updateOne(
        { _id: contentId },
        {
          $set: {
            reportCount: reporters.length,
            ...(reporters.length >= REPORT_AUTOHIDE_THRESHOLD ? { hiddenByModeration: true } : {}),
          },
        },
      );
    }

    // Hide Duma posts automatically once several different people report them
    if (contentType === 'duma' && mongoose.isValidObjectId(contentId)) {
      const reporters = await Report.distinct('reporterId', { contentType: 'duma', contentId: String(contentId) });
      await DumaItem.updateOne(
        { _id: contentId },
        {
          $set: {
            reportCount: reporters.length,
            ...(reporters.length >= REPORT_AUTOHIDE_THRESHOLD ? { hiddenByModeration: true } : {}),
          },
        },
      );
    }

    if (MODERATION_EMAILS.length) {
      sendEmail(
        MODERATION_EMAILS.join(','),
        `[Moderation] New ${contentType} report: ${String(reason).slice(0, 60)}`,
        `<p><strong>Reason:</strong> ${escapeHtml(reason)}</p>
         <p><strong>Details:</strong> ${escapeHtml(details || '—')}</p>
         <p><strong>Content:</strong> ${escapeHtml(contentType)} ${escapeHtml(contentId)}</p>
         <p><strong>Reported user:</strong> ${escapeHtml(report.reportedUser || '—')}</p>
         <p><strong>Reported by:</strong> ${escapeHtml(req.user.email)}</p>
         <p>Please review within 24 hours. Hide a post with POST /api/admin/duma/:id/hide.</p>`,
      ).catch((e) => console.error('Moderation email failed:', e.message));
    }

    res.status(201).json({ success: true, id: report._id });
  } catch (err) {
    console.error('Report error:', err);
    res.status(500).json({ error: 'Could not submit report' });
  }
});

// POST /api/duma/:id/report  { reason } — used by the current app build's Duma screen
app.post('/api/duma/:id/report', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const reason = String(req.body?.reason || 'Unspecified').slice(0, 200);
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ error: 'Invalid post id' });
    const post = await DumaItem.findById(id, 'submittedBy');
    if (!post) return res.status(404).json({ error: 'Post not found' });

    const report = await Report.create({
      reporterId: req.user._id,
      reporterEmail: req.user.email,
      contentType: 'duma',
      contentId: id,
      reportedUser: String(post.submittedBy || '').toLowerCase(),
      reason,
      details: String(req.body?.details || '').slice(0, 2000),
    });

    const reporters = await Report.distinct('reporterId', { contentType: 'duma', contentId: id });
    await DumaItem.updateOne(
      { _id: id },
      {
        $set: {
          reportCount: reporters.length,
          ...(reporters.length >= REPORT_AUTOHIDE_THRESHOLD ? { hiddenByModeration: true } : {}),
        },
      },
    );

    if (MODERATION_EMAILS.length) {
      sendEmail(
        MODERATION_EMAILS.join(','),
        `[Moderation] New Duma report: ${reason.slice(0, 60)}`,
        `<p><strong>Reason:</strong> ${escapeHtml(reason)}</p>
         <p><strong>Post:</strong> ${escapeHtml(id)}</p>
         <p><strong>Posted by:</strong> ${escapeHtml(report.reportedUser || '—')}</p>
         <p><strong>Reported by:</strong> ${escapeHtml(req.user.email)}</p>
         <p>Please review within 24 hours. Hide a post with POST /api/admin/duma/:id/hide.</p>`,
      ).catch((e) => console.error('Moderation email failed:', e.message));
    }

    res.status(201).json({ success: true, id: report._id });
  } catch (err) {
    console.error('Duma report error:', err);
    res.status(500).json({ error: 'Could not submit report' });
  }
});

// POST /api/terms/accept  { version }
app.post('/api/terms/accept', authMiddleware, async (req, res) => {
  try {
    await User.updateOne(
      { _id: req.user._id },
      { $set: { termsAcceptedAt: new Date(), termsVersion: String(req.body?.version || '').slice(0, 40) } },
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Could not save acceptance' });
  }
});

// ── Moderation admin (set ADMIN_EMAILS="you@example.com" in the environment) ──
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const requireAdmin = (req, res, next) => {
  if (!req.user || !ADMIN_EMAILS.includes(String(req.user.email).toLowerCase())) {
    return res.status(403).json({ error: 'Admins only' });
  }
  next();
};

// GET /api/admin/reports?status=open
app.get('/api/admin/reports', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const status = req.query.status === 'resolved' ? 'resolved' : 'open';
    const reports = await Report.find({ status }).sort({ createdAt: -1 }).limit(200);
    res.json(reports);
  } catch (err) {
    res.status(500).json({ error: 'Could not load reports' });
  }
});

// GET /api/admin/partner-applications?category=Review%20Request — full private applications
app.get('/api/admin/partner-applications', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const query = { type: 'Partner' };
    if (typeof req.query.category === 'string' && req.query.category) query.partnerCategory = req.query.category;
    const items = await DumaItem.find(query).sort({ createdAt: -1 }).limit(200);
    res.json(items.map((i) => ({
      id: i._id, createdAt: i.createdAt, submittedBy: i.submittedBy,
      company: i.company, partnerCategory: i.partnerCategory, application: i.partner || null, mediaUrls: i.mediaUrls,
    })));
  } catch (err) {
    res.status(500).json({ error: 'Could not load partner applications' });
  }
});

// Remove one reported item (post, comment or message)
const removeReportedContent = async (report) => {
  const id = String(report.contentId || '');
  if (!mongoose.isValidObjectId(id)) return;
  if (report.contentType === 'duma') {
    await DumaItem.updateOne({ _id: id }, { $set: { hiddenByModeration: true } });
    await setCreatorAwardsForPost(id, true); // a removed creator review loses its points
  } else if (report.contentType === 'comment') {
    await DumaItem.updateOne({ 'comments._id': id }, { $set: { 'comments.$.hiddenByModeration': true } });
  } else if (report.contentType === 'message') {
    await Message.deleteOne({ _id: id });
  }
};

// Eject a user: ban the account and remove everything they posted
const banUserByEmail = async (email, reason) => {
  const target = String(email || '').trim().toLowerCase();
  if (!target) return null;
  const user = await User.findOne({ email: target });
  await Promise.all([
    user && User.updateOne({ _id: user._id }, { $set: { banned: true, bannedAt: new Date(), banReason: String(reason || 'Community Guidelines violation').slice(0, 200) } }),
    DumaItem.updateMany({ submittedBy: target }, { $set: { hiddenByModeration: true } }),
    DumaItem.updateMany({ 'comments.author': target }, { $set: { 'comments.$[c].hiddenByModeration': true } }, { arrayFilters: [{ 'c.author': target }] }),
    user && Message.deleteMany({ senderId: user._id }),
    Report.updateMany({ reportedUser: target, status: 'open' }, { $set: { status: 'resolved', resolvedAt: new Date(), action: 'user_banned' } }),
  ].filter(Boolean));
  console.log(`⛔ User ejected: ${target}`);
  return user;
};

// POST /api/admin/reports/:id/resolve  { action: 'dismiss' | 'remove_content' | 'ban_user' | 'remove_and_ban' }
app.post('/api/admin/reports/:id/resolve', authMiddleware, requireAdmin, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const report = await Report.findById(req.params.id);
    if (!report) return res.status(404).json({ error: 'Report not found' });
    const action = String(req.body?.action || 'reviewed').slice(0, 100);
    if (action === 'remove_content' || action === 'remove_and_ban') await removeReportedContent(report);
    if ((action === 'ban_user' || action === 'remove_and_ban') && report.reportedUser) {
      await banUserByEmail(report.reportedUser, `Report ${report._id}: ${report.reason}`);
    }
    await Report.updateOne({ _id: report._id }, { $set: { status: 'resolved', resolvedAt: new Date(), action } });
    res.json({ success: true, action });
  } catch (err) {
    console.error('Resolve report error:', err);
    res.status(500).json({ error: 'Could not resolve report' });
  }
});

// POST /api/admin/users/ban  { email, reason }   |   POST /api/admin/users/unban  { email }
app.post('/api/admin/users/ban', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email) return res.status(400).json({ error: 'email is required' });
    if (email === req.user.email.toLowerCase()) return res.status(400).json({ error: 'You cannot ban yourself' });
    await banUserByEmail(email, req.body?.reason);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Could not ban user' });
  }
});
app.post('/api/admin/users/unban', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    await User.updateOne({ email }, { $set: { banned: false }, $unset: { bannedAt: 1, banReason: 1 } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Could not unban user' });
  }
});

// GET /api/admin/users/banned
app.get('/api/admin/users/banned', authMiddleware, requireAdmin, async (req, res) => {
  const users = await User.find({ banned: true }, 'email displayName bannedAt banReason').sort({ bannedAt: -1 }).limit(500);
  res.json(users);
});

// 24-hour SLA: every hour, email moderators about open reports older than 20 hours
const REPORT_SLA_REMINDER_MS = 60 * 60 * 1000;
setInterval(async () => {
  try {
    if (!MODERATION_EMAILS.length || mongoose.connection.readyState !== 1) return;
    const overdue = await Report.find({ status: 'open', createdAt: { $lt: new Date(Date.now() - 20 * 3600000) } }).limit(50);
    if (!overdue.length) return;
    await sendEmail(
      MODERATION_EMAILS.join(','),
      `[Moderation] ${overdue.length} report(s) near the 24-hour deadline`,
      `<p>These reports must be actioned within 24 hours (remove the content and ban the user if it breaks the rules):</p><ul>${
        overdue.map((r) => `<li>${escapeHtml(r.contentType)} ${escapeHtml(r.contentId)} — ${escapeHtml(r.reason)} — reported user ${escapeHtml(r.reportedUser || '—')} — ${escapeHtml(r.createdAt.toISOString())}</li>`).join('')
      }</ul><p>Review them at https://themajorities.com/admin/moderation</p>`,
    );
  } catch (e) {
    console.error('Report SLA reminder failed:', e.message);
  }
}, REPORT_SLA_REMINDER_MS).unref();

// POST /api/admin/duma/:id/hide  |  /api/admin/duma/:id/unhide
const setDumaHidden = (hidden) => async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    await DumaItem.updateOne({ _id: req.params.id }, { $set: { hiddenByModeration: hidden } });
    // Creator reviews: hiding takes the post's points back, unhiding gives them back
    const pointsChanged = await setCreatorAwardsForPost(req.params.id, hidden);
    res.json({ success: true, pointsChanged });
  } catch (err) {
    res.status(500).json({ error: 'Could not update post' });
  }
};
// POST /api/admin/shopify/sync-customers — create/link Shopify customers for website users not yet linked.
// Processes up to `limit` users per call (default 200); call again until `remaining` is 0.
app.post('/api/admin/shopify/sync-customers', authMiddleware, requireAdmin, async (req, res) => {
  if (!isShopifyCustomerSyncConfigured()) {
    return res.status(500).json({ error: 'SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET are not configured on the server.' });
  }
  try {
    const limit = Math.min(Math.max(parseInt(req.body?.limit, 10) || 200, 1), 500);
    // Apple placeholder addresses never go to Shopify, so they are left out
    const unlinked = { shopifyCustomerId: { $in: [null, ''] }, banned: { $ne: true }, email: { $not: /@users\.themajorities\.com$/i } };
    const users = await User.find(unlinked).limit(limit);
    let linked = 0;
    for (const user of users) {
      if (await linkUserToShopify(user)) linked += 1;
    }
    const remaining = await User.countDocuments(unlinked);
    res.json({ processed: users.length, linked, failed: users.length - linked, remaining });
  } catch (err) {
    console.error('Shopify customer backfill error:', err.message);
    res.status(500).json({ error: 'Shopify customer sync failed' });
  }
});

app.post('/api/admin/duma/:id/hide', authMiddleware, requireAdmin, setDumaHidden(true));
app.post('/api/admin/duma/:id/unhide', authMiddleware, requireAdmin, setDumaHidden(false));

// ============================================================
// CREATOR PROGRAM — themajorities.com/pages/influencers (Shopify theme section creator-checklist)
// Approved creators sign in with a creator code + the email on their community account. Duma
// posts become Culture posts in the Duma's Influencers tab; points go into the member's rank
// score (profile page). Rules live in lib/creatorProgram.js.
// ============================================================
const creatorAwardSchema = new mongoose.Schema({
  userId:       { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  creatorCode:  { type: String, required: true },
  productHandle: { type: String, required: true },
  platform:     { type: String, required: true }, // 'duma' or a key of PLATFORMS
  url:          { type: String, default: null },
  urlKey:       { type: String, default: null },  // duplicate-check identity of a social post
  dumaItemId:   { type: mongoose.Schema.Types.ObjectId, ref: 'DumaItem', default: null },
  points:       { type: Number, required: true }, // what was paid (after the daily cap)
  basePoints:   { type: Number, required: true }, // what the rules priced it at
  repeat:       { type: Boolean, default: false },
  revoked:      { type: Boolean, default: false }, // post hidden by moderation: points taken back
  revokedAt:    { type: Date, default: null },
  createdAt:    { type: Date, default: Date.now },
});
// The same post link can never be paid twice, by anyone
creatorAwardSchema.index({ urlKey: 1 }, { unique: true, partialFilterExpression: { urlKey: { $type: 'string' } } });
creatorAwardSchema.index({ userId: 1, productHandle: 1, platform: 1 });
creatorAwardSchema.index({ userId: 1, createdAt: -1 });
const CreatorAward = mongoose.model('CreatorAward', creatorAwardSchema);

const creatorProgram = createCreatorProgram({
  ledger: {
    count: (query) => CreatorAward.countDocuments({ ...query, revoked: { $ne: true } }),
    pointsSince: async (userId, since) => {
      const [row] = await CreatorAward.aggregate([
        { $match: { userId, createdAt: { $gte: since }, revoked: { $ne: true } } },
        { $group: { _id: null, total: { $sum: '$points' } } },
      ]);
      return row ? row.total : 0;
    },
    insert: (row) => CreatorAward.create(row),
    listForUser: (userId) => CreatorAward.find({ userId }).lean(),
  },
  // The ranking system: the member's rank score on the profile page
  awardPoints: (user, points) => updateRankScore(user._id, points),
});

// Hiding a creator's Duma post takes back the points it earned; unhiding gives them back.
// Returns the change in points (negative when taken back). Social-link awards are not affected.
const setCreatorAwardsForPost = async (dumaItemId, hidden) => {
  if (!mongoose.isValidObjectId(String(dumaItemId))) return 0;
  const rows = await CreatorAward.find({ dumaItemId, revoked: hidden ? { $ne: true } : true });
  let change = 0;
  for (const row of rows) {
    const updated = await CreatorAward.updateOne(
      { _id: row._id, revoked: hidden ? { $ne: true } : true },
      { $set: { revoked: hidden, revokedAt: hidden ? new Date() : null } },
    );
    if (!updated.modifiedCount || !row.points) continue;
    const delta = hidden ? -row.points : row.points;
    if (delta > 0) {
      await updateRankScore(row.userId, delta);
    } else {
      // Take points back without a rank-up email; the score never drops below 1
      const user = await User.findById(row.userId, 'rank_score');
      if (user) {
        const score = Math.max(1, (user.rank_score || 1) + delta);
        await User.updateOne({ _id: row.userId }, { $set: { rank_score: score, rank_title: getRankTitle(score) } });
      }
    }
    change += delta;
  }
  return change;
};

const CREATOR_CODE_ERROR = "We couldn't verify that creator code with that email. Use the email on your The Majorities community account, or contact us.";
const creatorVerifyLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false, message: { ok: false, error: 'Too many attempts. Please wait a few minutes and try again.' } });
app.use('/api/creator/verify', creatorVerifyLimiter);

// The creator behind a code + email, or null. The email must match their community account.
const findCreator = async (body = {}) => {
  const code = normalizeCreatorCode(body.code);
  const email = normalizeEmail(body.email);
  if (!code || !email) return null;
  const user = await User.findOne({ creatorCode: code });
  if (!user || user.banned || normalizeEmail(user.email) !== email) return null;
  return user;
};
const creatorFail = (res, status, error) => res.status(status).json({ ok: false, error });

// POST /api/creator/points { email, ts, sig } -> { ok, rankScore }
// Lets the Influencers page show a signed-in customer's profile points without an Affiliate code.
// The theme signs the customer's email (see verifyPointsSignature); only the score is returned.
const creatorPointsLimiter = rateLimit({ windowMs: 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false, message: { ok: false, error: 'Too many requests.' } });
app.post('/api/creator/points', creatorPointsLimiter, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const email = verifyPointsSignature(req.body || {}, process.env.CREATOR_POINTS_SECRET);
    if (!email) return creatorFail(res, 401, 'Could not verify your account.');
    const user = await User.findOne({ email }, 'rank_score banned');
    if (!user || user.banned) return creatorFail(res, 404, 'No community account uses this email.');
    res.json({ ok: true, rankScore: Math.max(1, user.rank_score || 1) });
  } catch (err) {
    console.error('Creator points failed:', err.message);
    creatorFail(res, 500, 'Something went wrong. Please try again.');
  }
});

// POST /api/creator/verify { code, email, name } -> { ok, creator: { name }, progress }
app.post('/api/creator/verify', async (req, res) => {
  try {
    const user = await findCreator(req.body);
    if (!user) return creatorFail(res, 401, CREATOR_CODE_ERROR);
    res.json({
      ok: true,
      creator: { name: user.displayName || cleanText(req.body?.name, 80) || '' },
      progress: await creatorProgram.progress(user),
    });
  } catch (err) {
    console.error('Creator verify failed:', err.message);
    creatorFail(res, 500, 'Something went wrong. Please try again.');
  }
});

// POST /api/creator/progress { code, email, task: 'app' | 'purchase', done }
app.post('/api/creator/progress', async (req, res) => {
  try {
    const user = await findCreator(req.body);
    if (!user) return creatorFail(res, 401, CREATOR_CODE_ERROR);
    const task = req.body?.task;
    if (task !== 'app' && task !== 'purchase') return creatorFail(res, 400, 'Unknown task.');
    await User.updateOne({ _id: user._id }, { $set: { [`creatorTasks.${task}`]: req.body.done === true } });
    const fresh = await User.findById(user._id);
    res.json({ ok: true, progress: await creatorProgram.progress(fresh) });
  } catch (err) {
    console.error('Creator progress failed:', err.message);
    creatorFail(res, 500, 'Something went wrong. Please try again.');
  }
});

// POST /api/creator/social-submit { code, email, product_handle, platform, url }
app.post('/api/creator/social-submit', async (req, res) => {
  try {
    const user = await findCreator(req.body);
    if (!user) return creatorFail(res, 401, CREATOR_CODE_ERROR);
    const result = await creatorProgram.submitSocial(user, {
      productHandle: String(req.body?.product_handle || ''),
      platform: String(req.body?.platform || ''),
      url: String(req.body?.url || ''),
    });
    if (result.error) return creatorFail(res, result.status, result.error);
    const fresh = await User.findById(user._id);
    res.status(201).json({
      ok: true,
      points_awarded: result.points,
      capped: result.capped,
      message: result.capped ? "Saved. You've reached today's points limit, so this post earned fewer points." : undefined,
      progress: await creatorProgram.progress(fresh),
    });
  } catch (err) {
    console.error('Creator social submit failed:', err.message);
    creatorFail(res, 500, 'Your link was not saved. Please try again.');
  }
});

// POST /api/creator/duma-submit (multipart: code, email, name, product_handle, description, photos[], video)
const CREATOR_MAX_PHOTOS = 6;
const CREATOR_PHOTO_MAX_BYTES = 10 * 1024 * 1024;
const CREATOR_VIDEO_MAX_BYTES = 100 * 1024 * 1024; // Cloudinary's standard per-video limit
const CREATOR_EXT_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', heif: 'image/heif', mp4: 'video/mp4', mov: 'video/quicktime' };
const creatorFileMime = (file) => {
  const ext = String(file.originalname || '').split('.').pop().toLowerCase();
  const declared = String(file.mimetype || '').toLowerCase().replace('image/jpg', 'image/jpeg');
  const allowed = file.fieldname === 'photos'
    ? ['image/jpeg', 'image/png', 'image/heic', 'image/heif']
    : ['video/mp4', 'video/quicktime'];
  if (allowed.includes(declared)) return declared;
  return allowed.includes(CREATOR_EXT_MIME[ext]) ? CREATOR_EXT_MIME[ext] : null;
};
const creatorUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: CREATOR_VIDEO_MAX_BYTES, files: CREATOR_MAX_PHOTOS + 1, fields: 20, fieldSize: 20000 },
  fileFilter: (req, file, cb) => {
    if (!['photos', 'video'].includes(file.fieldname)) return cb(new Error('UNEXPECTED_FIELD'));
    if (!creatorFileMime(file)) return cb(new Error(file.fieldname === 'photos' ? 'Photos must be JPG, PNG or HEIC.' : 'Videos must be MP4 or MOV.'));
    cb(null, true);
  },
});
const parseCreatorUpload = (req, res, next) => {
  creatorUpload.fields([{ name: 'photos', maxCount: CREATOR_MAX_PHOTOS }, { name: 'video', maxCount: 1 }])(req, res, (error) => {
    if (!error) return next();
    const message = error.code === 'LIMIT_FILE_SIZE' ? 'Videos must be 100 MB or smaller.'
      : error.code === 'LIMIT_FILE_COUNT' || error.code === 'LIMIT_UNEXPECTED_FILE' ? `Add up to ${CREATOR_MAX_PHOTOS} photos and one video.`
        : error.message && error.message !== 'UNEXPECTED_FIELD' ? error.message : 'Those files could not be uploaded.';
    return creatorFail(res, 400, message);
  });
};

app.post('/api/creator/duma-submit', parseCreatorUpload, async (req, res) => {
  try {
    const user = await findCreator(req.body);
    if (!user) return creatorFail(res, 401, CREATOR_CODE_ERROR);
    const productHandle = String(req.body?.product_handle || '');
    const productTitle = CREATOR_PRODUCTS[productHandle];
    if (!productTitle) return creatorFail(res, 400, 'Choose a product from the checklist.');
    const description = cleanText(req.body?.description, 2000);
    if (!description) return creatorFail(res, 400, 'Write a short description of the product.');
    if (rejectIfObjectionable(res, description, req.body?.name)) return;

    const photos = req.files?.photos || [];
    const videos = req.files?.video || [];
    if (!photos.length && !videos.length) return creatorFail(res, 400, 'Add at least one photo or a video.');
    if (photos.some((f) => f.size > CREATOR_PHOTO_MAX_BYTES)) return creatorFail(res, 400, 'Photos must be 10 MB or smaller.');
    const isHeic = (f) => /^image\/hei[cf]$/.test(creatorFileMime(f));
    if (storage.provider === 'r2' && photos.some(isHeic)) {
      return creatorFail(res, 400, 'HEIC photos are not supported right now. Please send JPG or PNG.');
    }

    const uploadOne = async (file) => {
      const mimetype = creatorFileMime(file);
      const result = await uploadToCloudinary(file.buffer, { mimetype, folder: 'creator_reviews' });
      // Browsers can't show HEIC; Cloudinary serves the same asset as JPG when asked for .jpg
      const url = isHeic(file) ? result.secure_url.replace(/\.(heic|heif)$/i, '.jpg') : result.secure_url;
      await Media.create({
        userId: user._id, filename: file.originalname, originalName: file.originalname, mimetype,
        size: file.size, type: mimetype.startsWith('video') ? 'video' : 'image', storageUrl: url, uploadedAt: new Date(),
      });
      return url;
    };
    let mediaUrls;
    let videoUrl = null;
    try {
      mediaUrls = await Promise.all(photos.map(uploadOne));
      if (videos[0]) videoUrl = await uploadOne(videos[0]);
    } catch (uploadErr) {
      return sendUploadError(res, uploadErr, 'Creator review upload');
    }

    const name = user.displayName || cleanText(req.body?.name, 80) || 'A creator';
    const item = await DumaItem.create({
      type: 'Culture',
      category: 'Culture',
      prompt: `${name} on ${productTitle}`.slice(0, 500),
      response: description,
      perspective: description,
      videoUrl,
      mediaUrls,
      submittedBy: user.email,
      submitterRank: getRankTitle(user.rank_score || 1),
      submitterId: user._id,
      submitterProfilePictureUrl: resolveProfilePictureUrl(user),
      submitterSocialLinks: user.socialLinks || DEFAULT_SOCIAL_LINKS,
      submitterAvatar: resolveProfilePictureUrl(user),
      submitterDisplayName: name,
      influencer: true,
      creatorReview: true,
      productHandle,
      productTitle,
      productUrl: creatorProductUrl(productHandle),
    });

    const result = await creatorProgram.recordDuma(user, { productHandle, dumaItemId: item._id });
    const fresh = await User.findById(user._id);
    res.status(201).json({
      ok: true,
      points_awarded: result.points,
      capped: result.capped,
      article_url: `https://community.themajorities.com/duma/${item._id}`,
      progress: await creatorProgram.progress(fresh),
    });
  } catch (err) {
    console.error('Creator Duma submit failed:', err.message);
    creatorFail(res, 500, 'Your post was not saved. Please try again.');
  }
});

// ── Creator codes (admin) ──
const escapeCreatorHtml = (s = '') => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// GET /api/admin/creators — creator applicants and code holders, with creator-program points
app.get('/api/admin/creators', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const users = await User.find({ $or: [{ influencerApplied: true }, { creatorCode: { $type: 'string' } }] },
      'email displayName creatorCode creatorCodeIssuedAt influencerAppliedAt rank_score banned partnerDiscountCode partnerAutomation').sort({ influencerAppliedAt: -1 }).limit(500).lean();
    const totals = await CreatorAward.aggregate([
      { $match: { userId: { $in: users.map((u) => u._id) }, revoked: { $ne: true } } },
      { $group: { _id: '$userId', points: { $sum: '$points' }, submissions: { $sum: 1 } } },
    ]);
    const byUser = new Map(totals.map((t) => [String(t._id), t]));
    res.json(users.map((u) => ({
      email: u.email, displayName: u.displayName || '', creatorCode: u.creatorCode || null,
      creatorCodeIssuedAt: u.creatorCodeIssuedAt || null, appliedAt: u.influencerAppliedAt || null,
      rankScore: u.rank_score || 1, banned: !!u.banned,
      partnerDiscountCode: u.partnerDiscountCode || null, partnerAutomationStatus: u.partnerAutomation?.status || null,
      creatorPoints: byUser.get(String(u._id))?.points || 0, submissions: byUser.get(String(u._id))?.submissions || 0,
    })));
  } catch (err) {
    res.status(500).json({ error: 'Could not load creators' });
  }
});

// POST /api/admin/creators/code { email, reissue } — approve a creator: issue (or reissue) their code and email it
app.post('/api/admin/creators/code', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const user = email && await User.findOne({ email });
    if (!user) return res.status(404).json({ error: 'No community account uses that email. Ask the creator to sign up first.' });
    if (user.creatorCode && req.body?.reissue !== true) return res.json({ email: user.email, creatorCode: user.creatorCode, issued: false });
    let code;
    for (let i = 0; i < 5 && !code; i += 1) {
      const candidate = generateCreatorCode();
      if (!(await User.exists({ creatorCode: candidate }))) code = candidate;
    }
    if (!code) return res.status(500).json({ error: 'Could not create a code. Try again.' });
    await User.updateOne({ _id: user._id }, { $set: { creatorCode: code, creatorCodeIssuedAt: new Date() } });
    const pageUrl = 'https://themajorities.com/pages/influencers';
    sendEmail(user.email, 'Your The Majorities creator code', `
      <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #222;">
        <h1 style="font-size: 20px;">You're approved for the creator program</h1>
        <p>Hi ${escapeCreatorHtml(user.displayName || '')}, your creator code is:</p>
        <p style="font-size: 22px; font-weight: bold; letter-spacing: 2px;">${code}</p>
        <p>Enter it with this email address (${escapeCreatorHtml(user.email)}) on the creator checklist to post reviews and earn points in your rank.</p>
        <p><a href="${pageUrl}" style="display:inline-block;background:#1f5a46;color:#fff;padding:12px 20px;border-radius:6px;text-decoration:none;">Open the creator checklist</a></p>
        <p style="color:#666;font-size:13px;">Keep this code private. It links submissions to your account.</p>
      </div>`).catch((e) => console.error('Creator code email failed:', e.message));
    res.json({ email: user.email, creatorCode: code, issued: true });
  } catch (err) {
    console.error('Creator code issue failed:', err.message);
    res.status(500).json({ error: 'Could not issue a code' });
  }
});

// POST /api/admin/creators/discount-resend { email } — re-send a creator's latest Creator / Influencer
// application to the Make scenario (e.g. after a Make outage). Reserves a code if they have none yet.
app.post('/api/admin/creators/discount-resend', authMiddleware, requireAdmin, async (req, res) => {
  try {
    if (!influencerAutomation.isAutomationEnabled()) return res.status(400).json({ error: 'MAKE_INFLUENCER_WEBHOOK_URL is not set.' });
    const email = normalizeEmail(req.body?.email);
    const user = email && await User.findOne({ email });
    if (!user) return res.status(404).json({ error: 'No community account uses that email.' });
    const item = await DumaItem.findOne({ submitterId: user._id, type: 'Partner', partnerCategory: 'Creator / Influencer Partners' })
      .sort({ _id: -1 }).lean();
    if (!item?.partner) return res.status(404).json({ error: 'That account has no Creator / Influencer application.' });
    const { media = [], ...application } = item.partner;
    const code = user.partnerDiscountCode || await reservePartnerDiscountCode(user, application.name);
    if (!code) return res.status(500).json({ error: 'Could not reserve a discount code.' });
    const result = await sendInfluencerToMake({ user, application, code, item, media });
    res.status(result.ok ? 200 : 502).json({ email: user.email, discountCode: code, sent: !!result.ok, error: result.error || null });
  } catch (err) {
    console.error('Influencer resend failed:', err.message);
    res.status(500).json({ error: 'Could not resend' });
  }
});

// POST /api/admin/creators/revoke { email } — the code stops working at once
app.post('/api/admin/creators/revoke', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const result = await User.updateOne({ email }, { $unset: { creatorCode: 1, creatorCodeIssuedAt: 1 } });
    if (!result.matchedCount) return res.status(404).json({ error: 'No community account uses that email.' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Could not revoke the code' });
  }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`🚀 Backend running on port ${PORT}`));
